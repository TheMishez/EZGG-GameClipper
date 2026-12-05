// EZGG Studio: voiceover recording. Talk over your video while it plays; the take lands on its
// own Voice track (A5) at the spot you started, follows the Mic bus, and the game and music dip
// under it while you talk (same curve in the preview and the export).
// Uses studio.js globals (st, stUi, stSession, stPush, stChanged, stToggle, stStop, ...).

const ST_VOICE_DUCK0 = 35;       // game + music level while you talk, in %
const ST_VOICE_THRESHOLD = -34;  // dB: quieter than this counts as a pause

// ---------------- ducking under the voiceover ----------------
function stVoiceDuckCurve() {
  if (!st) return null;
  const takes = st.music.filter((m) => m.track === "voice" && m.vol > 0 && m.dur > 0);
  const floor = (st.voiceDuck ?? ST_VOICE_DUCK0) / 100;
  if (!takes.length || floor >= 1 || !stBus("mic")) return null;
  const cached = stUi.voiceDuck;
  const now = Date.now();
  // while a take's waveform is still being read, rebuild at most once a second
  if (cached?.project === st && cached.revision === stUi.revision && (!cached.pending || now - cached.at < 1000)) return cached.curve;
  const total = stTotal();
  if (total <= 0) return null;
  const step = Math.max(0.02, total / 90000);
  const n = Math.ceil(total / step) + 1;
  const talk = new Uint8Array(n);
  const threshold = 10 ** (ST_VOICE_THRESHOLD / 20);
  let pending = false;
  for (const m of takes) {
    const a = Math.max(0, Math.floor(m.at / step)), b = Math.min(n, Math.ceil(Math.min(total, m.at + m.dur) / step));
    const p = stPeaks(m.src), e = p?.streams?.[0];
    if (!e?.length || !(p.rate > 0)) {
      // no waveform yet (or none at all): lower the game for the whole take
      if (!stUi.peaks.get(m.src)?.done) pending = true;
      talk.fill(1, a, b);
      continue;
    }
    const gain = m.vol / 100;
    for (let k = a; k < b; k++) {
      const src = m.from + (k * step - m.at);
      const v = e[clamp(Math.floor(src * p.rate), 0, e.length - 1)];
      if ((v / 255) ** 2 * gain >= threshold) talk[k] = 1;
    }
  }
  // start dipping a moment before you speak, hold through short pauses between words
  const ahead = Math.ceil(0.12 / step), hold = 0.35;
  const down = (step * 1000 * (1 - floor)) / 90, up = (step * 1000 * (1 - floor)) / 600;
  const gains = new Uint8Array(n);
  let gain = 1, holdUntil = -1, nextTalk = Infinity;
  const soon = new Uint8Array(n);
  for (let k = n - 1; k >= 0; k--) {
    if (talk[k]) nextTalk = k;
    soon[k] = nextTalk - k <= ahead ? 1 : 0;
  }
  for (let k = 0; k < n; k++) {
    if (soon[k]) holdUntil = k * step + hold;
    gains[k] = Math.round(gain * 255);
    gain = k * step <= holdUntil ? Math.max(floor, gain - down) : Math.min(1, gain + up);
  }
  const curve = { step, gains };
  stUi.voiceDuck = { project: st, revision: stUi.revision, pending, at: now, curve };
  return curve;
}
function stVoiceDuckGain(t) {
  const curve = stVoiceDuckCurve();
  if (!curve) return 1;
  const f = clamp(t / curve.step, 0, curve.gains.length - 1), i = Math.floor(f);
  const a = curve.gains[i], b = curve.gains[Math.min(i + 1, curve.gains.length - 1)];
  return (a + (b - a) * (f - i)) / 255;
}
function stVoiceDuckExport() {
  const curve = stVoiceDuckCurve();
  return curve ? { voiceDuckStep: curve.step, voiceDuckGains: Array.from(curve.gains) } : {};
}

// ---------------- inspector ----------------
function stVoiceInspector(m) {
  return panel("Voiceover · " + m.name,
    stSlider("Volume", 0, 200, 5, () => m.vol, (v) => (m.vol = v), (v) => v + "%"),
    stSlider("Game & music while you talk", 0, 100, 5, () => st.voiceDuck ?? ST_VOICE_DUCK0, (v) => (st.voiceDuck = v),
      (v) => (v >= 100 ? "not lowered" : v + "%")),
    stSlider("Fade in", 0, 5, 0.1, () => m.fadeIn, (v) => (m.fadeIn = v), (v) => v + "s"),
    stSlider("Fade out", 0, 5, 0.1, () => m.fadeOut, (v) => (m.fadeOut = v), (v) => v + "s"),
    h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(m.at)), h("span", {}, "Length"), h("b", {}, fmtT(m.dur))),
    h("div", { class: "st-row" },
      h("button", { class: "btn ghost small", onclick: () => stVoiceoverBar() }, "🎙 Record another take"),
      h("button", { class: "btn ghost small", onclick: () => invoke("show_in_folder", { path: m.src }) }, "Show file")),
    h("p", { class: "muted small" }, "Uses the Mic volume in the mixer. Drag the edges to trim it, or split it like any other block. The game and music dip only while you're actually talking."));
}

// ---------------- recording ----------------
const stVo = { ctx: null, stream: null, node: null, mute: null, chunks: [], samples: 0, recording: false, startT: 0, project: null, level: 0, raf: 0 };

async function stVoiceOpenMic(deviceId) {
  stVoiceCloseMic();
  // never wait forever: if Windows or the web view doesn't answer, say so instead of "Opening…" for good
  let timer, late = false;
  const ask = navigator.mediaDevices.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false },
  });
  ask.then((s) => late && s.getTracks().forEach((t) => t.stop()), () => {});  // answered after we gave up: let the mic go
  const stream = await Promise.race([
    ask,
    new Promise((_, no) => (timer = setTimeout(() => { late = true; no(new Error("the microphone didn't answer. Check Windows Settings → Privacy & security → Microphone, and that no other app is holding it")); }, 12000))),
  ]).finally(() => clearTimeout(timer));
  const ctx = new AudioContext({ latencyHint: "interactive" });
  await ctx.audioWorklet.addModule("studio-voice-worklet.js");
  const node = new AudioWorkletNode(ctx, "studio-voice-recorder", { numberOfOutputs: 1, outputChannelCount: [1] });
  const mute = ctx.createGain();
  mute.gain.value = 0;  // the worklet only runs while connected to the speakers: connect it, silently
  ctx.createMediaStreamSource(stream).connect(node);
  node.connect(mute).connect(ctx.destination);
  node.port.onmessage = (e) => {
    const d = e.data;
    if (d.level !== undefined) stVo.level = Math.max(d.level, stVo.level * 0.6);
    if (d.pcm && stVo.recording) { stVo.chunks.push(d.pcm); stVo.samples += d.pcm.length; }
    if (d.done) stVo.onDone?.();
  };
  Object.assign(stVo, { ctx, stream, node, mute });
}
function stVoiceCloseMic() {
  stVo.stream?.getTracks().forEach((t) => t.stop());
  stVo.node?.disconnect();
  stVo.ctx?.close().catch(() => {});
  Object.assign(stVo, { ctx: null, stream: null, node: null, mute: null, recording: false, level: 0 });
}

// 16-bit mono WAV
function stVoiceWav(chunks, samples, rate) {
  const buf = new ArrayBuffer(44 + samples * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples * 2, true);
  let o = 44;
  for (const c of chunks)
    for (let i = 0; i < c.length; i++, o += 2) v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(c[i] * 32767))), true);
  return new Uint8Array(buf);
}

async function stVoiceStart(ui) {
  if (!st?.clips.length) return toast("Add a clip to the timeline first, then talk over it.");
  if (st.trackLocks?.["music:voice"]) return toast("The Voice track is locked. Unlock it to record.");
  if (!stVo.ctx) return toast("The microphone isn't ready yet.");
  stStop();
  if (stUi.t >= stTotal() - 0.5) stSeek(0);
  // 3-2-1 so you can take a breath; the video starts on "go"
  for (const n of ["3", "2", "1"]) {
    ui.count.textContent = n;
    await new Promise((r) => setTimeout(r, 700));
    if (!ui.bar.isConnected) return;
  }
  ui.count.textContent = "";
  await stVo.ctx.resume();
  Object.assign(stVo, { chunks: [], samples: 0, recording: true, startT: stUi.t, project: st });
  stVo.node.port.postMessage("start");
  stToggle();
  ui.sync();
}

// resolves once the take is saved (or dropped)
function stVoiceStop(ui, keep = true) {
  if (!stVo.recording) return Promise.resolve();
  stVo.recording = false;
  if (stUi.playing) stStop();
  const rate = stVo.ctx.sampleRate, project = stVo.project, at = stVo.startT;
  let finished;
  const done = new Promise((r) => (finished = r));
  stVo.onDone = async () => {
    stVo.onDone = null;
    try { await save(); } finally { finished(); }
  };
  const save = async () => {
    const { chunks, samples } = stVo;
    stVo.chunks = [];
    ui.sync();
    if (!keep) return toast("Take discarded");
    if (samples < rate * 0.3) return toast("That take was too short to keep.");
    if (st !== project) return toast("The project changed while recording, so the take wasn't added.");
    ui.status.textContent = "Saving the take…";
    try {
      const d = new Date(), pad = (x) => String(x).padStart(2, "0");
      const name = `Voiceover ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
      const path = await invoke("save_voiceover", stVoiceWav(chunks, samples, rate), { headers: { "x-name": name } });
      const dur = samples / rate;
      stPush();
      const n = st.music.filter((m) => m.track === "voice").length + 1;
      const m = { id: uid(), src: path, name: "Take " + n, track: "voice", at, from: 0, srcDur: dur, dur: Math.min(dur, Math.max(0.3, stTotal() - at)), vol: 100, fadeIn: 0, fadeOut: 0 };
      st.music.push(m);
      st.voiceDuck ??= ST_VOICE_DUCK0;
      stUi.sel = { kind: "music", id: m.id };
      stChanged(true);
      ui.status.textContent = `Saved take ${n} (${fmtT(dur)}). Press ● to record another.`;
    } catch (e) {
      ui.status.textContent = "";
      toast("Couldn't save the voiceover: " + e, 6000);
    }
  };
  stVo.node.port.postMessage("stop");
  setTimeout(() => stVo.onDone?.(), 1500);  // the audio thread should answer at once; never hang on it
  return done;
}

async function stVoiceoverBar() {
  if ($("#stVoBar")) return;
  if (!navigator.mediaDevices?.getUserMedia) return toast("Recording isn't available in this version of Windows' web view.", 5000);
  const meter = h("i", {});
  const count = h("b", { class: "st-vo-count" });
  const status = h("span", { class: "muted small" }, "Use headphones, so the game sound doesn't get into your mic.");
  const time = h("span", { class: "st-vo-time" }, "");
  const devices = h("select", { class: "st-fx-category", "aria-label": "Microphone" });
  const recBtn = h("button", { class: "btn small", title: "Start recording at the playhead (the video plays while you talk)" }, "● Record");
  const bar = h("div", { class: "st-vo", id: "stVoBar", role: "dialog", "aria-label": "Record a voiceover" },
    h("div", { class: "st-row" }, h("b", {}, "🎙 Voiceover"), devices, h("span", { class: "st-vo-meter" }, meter), count, time,
      recBtn,
      h("button", { class: "btn ghost small", title: "Close", onclick: () => close() }, "✕")),
    status);
  const ui = { bar, count, status, sync: () => {
    recBtn.textContent = stVo.recording ? "■ Stop" : "● Record";
    recBtn.classList.toggle("danger", stVo.recording);
    devices.disabled = stVo.recording;
  } };
  const close = async () => {
    if (stVo.recording) await stVoiceStop(ui, true);  // keep the take you were recording
    cancelAnimationFrame(stVo.raf);
    stVoiceCloseMic();
    bar.remove();
  };
  recBtn.onclick = () => (stVo.recording ? stVoiceStop(ui, true) : stVoiceStart(ui));
  // inside the Studio, so Space (stop) and the other Studio shortcuts keep working while it's open
  ($(".studio") || document.body).append(bar);
  const open = async (id) => {
    try {
      status.textContent = "Opening the microphone…";
      await stVoiceOpenMic(id);
      status.textContent = "Ready. Move the playhead to where you want to start, then press ● Record. Space or ■ stops.";
    } catch (e) {
      status.textContent = "";
      toast(e?.name === "NotAllowedError" ? "Microphone access was blocked. Allow it for EZGG Game Clipper in Windows Settings → Privacy → Microphone." :
        "Couldn't open the microphone: " + (e?.message || e), 7000);
      close();
    }
  };
  await open(localStorage.getItem("ezgg.voiceMic") || "");
  try {
    for (const d of (await navigator.mediaDevices.enumerateDevices()).filter((x) => x.kind === "audioinput"))
      devices.append(h("option", { value: d.deviceId, selected: d.deviceId === (localStorage.getItem("ezgg.voiceMic") || "default") }, d.label || "Microphone"));
  } catch {}
  devices.onchange = () => { try { localStorage.setItem("ezgg.voiceMic", devices.value); } catch {} open(devices.value); };
  // meter + timer; the take also ends when the video reaches its end (or you press Space)
  const tick = () => {
    if (!bar.isConnected) {  // left the Studio: never keep the microphone open in the background
      stVo.recording = false;
      stVoiceCloseMic();
      return;
    }
    meter.style.width = Math.min(100, Math.round(Math.sqrt(stVo.level) * 100)) + "%";
    meter.classList.toggle("hot", stVo.level > 0.9);
    stVo.level *= 0.85;
    if (stVo.recording) {
      time.textContent = "● " + fmtT(stVo.samples / (stVo.ctx?.sampleRate || 48000));
      if (!stUi.playing || !stSession || st !== stVo.project) stVoiceStop(ui, st === stVo.project);
    } else time.textContent = "";
    stVo.raf = requestAnimationFrame(tick);
  };
  tick();
}
