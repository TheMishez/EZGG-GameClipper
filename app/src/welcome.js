// ---------------- first-run setup ----------------
// four quick steps for new users: screen, mic, clip key, a test clip. Skippable; reopen from the About page.
function showWelcome() {
  if ($("#welcome")) return;
  let step = 0, testDone = false;
  const steps = [
    { title: "Which screen do you play on?", sub: "The clipper records this monitor while a game is open." },
    { title: "Your microphone", sub: "Clips can include your voice. Say something: the bars should move." },
    { title: "Your clip key", sub: "Press it in game to save what just happened." },
    { title: "Make a test clip", sub: "Records 4 seconds of your screen and mic so you can check it all works." },
  ];
  const body = h("div", { class: "wl-body" });
  const dots = h("div", { class: "wl-dots" });
  const back = h("button", { class: "btn ghost", onclick: () => go2(step - 1) }, "Back");
  const next = h("button", { class: "btn", onclick: () => (step < steps.length - 1 ? go2(step + 1) : finish()) }, "Next");
  const title = h("h2", {}), sub = h("p", { class: "muted" });
  const box = h("div", { class: "wl-modal" },
    h("div", { class: "wl-top" }, h("img", { src: "assets/ezgg-logo.png", alt: "EZGG", height: 26 }), h("span", { class: "wl-tag" }, "CLIPPER SETUP"),
      h("span", { class: "spacer" }), h("button", { class: "linkbtn small", onclick: finish }, "Skip setup")),
    dots, title, sub, body,
    h("div", { class: "wl-nav" }, back, h("span", { class: "spacer" }), next));
  const bg = h("div", { class: "wl-bg", id: "welcome" }, box);
  document.body.append(bg);

  function finish() {
    stopMeter();
    set("ui.welcomed", true);
    changed("ui.welcomed");
    bg.remove();
    renderPage();
  }
  function go2(n) {
    step = clamp(n, 0, steps.length - 1);
    stopMeter();
    title.textContent = steps[step].title;
    sub.textContent = steps[step].sub;
    dots.innerHTML = "";
    steps.forEach((_, i) => dots.append(h("i", { class: i === step ? "on" : i < step ? "done" : "" })));
    back.style.visibility = step ? "visible" : "hidden";
    next.textContent = step === steps.length - 1 ? (testDone ? "Finish" : "Finish without testing") : "Next";
    body.innerHTML = "";
    [stepScreen, stepMic, stepKey, stepTest][step]();
  }

  function stepScreen() {
    body.append(monitorPicker(),
      h("p", { class: "muted small" }, "Tip: you can switch to recording just the game window (no Discord pop-ups) later in Recording."));
  }
  function stepMic() {
    const onRow = h("label", { class: "wl-toggle" },
      h("span", {}, h("b", {}, "Record my voice"), h("small", { class: "muted" }, "Your mic goes into clips with the game sound.")),
      h("span", { class: "toggle" }, h("input", { type: "checkbox", checked: !!get("audio.mic"), onchange: (e) => { set("audio.mic", e.target.checked); changed("audio.mic"); dev.style.opacity = e.target.checked ? 1 : 0.4; } }), h("i")));
    const dev = h("div", { class: "wl-dev" }, control({ k: "audio.inputDevice", type: "device", flow: "inputs", meter: true }), h("p", { class: "muted small", id: "meterNote" }, "Say something: the bars should move."));
    dev.style.opacity = get("audio.mic") ? 1 : 0.4;
    body.append(onRow, dev);
    rec("devices").then((d) => {
      devices = d;
      if (step !== 1) return;
      const fresh = control({ k: "audio.inputDevice", type: "device", flow: "inputs", meter: true });
      dev.firstChild.replaceWith(fresh);
      startMeter();
    }).catch(() => {});
    startMeter();
  }
  function stepKey() {
    body.append(
      h("div", { class: "wl-key" }, h("b", {}, "Save a clip"), hotkeyInput({ k: "hotkey" }, (v) => { set("hotkey", v); changed("hotkey"); updateChips(); })),
      h("div", { class: "wl-key" }, h("b", {}, "Clip length"), control({ k: "clipSeconds", type: "select", options: [[15, "Last 15 seconds"], [30, "Last 30 seconds"], [60, "Last minute"], [120, "Last 2 minutes"]] })),
      h("p", { class: "muted small" }, "Click the key box, then press the key (or combo) you want. Pick one your games don't use. Alt+F10 works well."));
  }
  function stepTest() {
    const out = h("div", { class: "wl-test" });
    const btn = h("button", { class: "btn wl-big", onclick: run }, "● Record a 4-second test");
    body.append(btn, out);
    async function run() {
      btn.disabled = true;
      out.innerHTML = "";
      try {
        if (!(await ensureRecorder())) throw "The recorder couldn't start.";
        clips = await invoke("list_clips", { dir: outDir }).catch(() => clips);
        const before = new Set(clips.map((c) => c.path));
        await rec("record");
        for (let s = 4; s > 0; s--) { btn.textContent = `Recording… ${s}  (say something!)`; await waitMs(1000); }
        await rec("record");
        btn.textContent = "Saving…";
        let clip = null;
        for (let i = 0; i < 10 && !clip; i++) {
          await waitMs(700);
          clips = await invoke("list_clips", { dir: outDir }).catch(() => clips);
          clip = clips.filter((c) => !before.has(c.path)).sort((a, b) => b.modified - a.modified)[0];
        }
        if (!clip) throw "The test clip didn't show up. Check the Logs page.";
        testDone = true;
        next.textContent = "Finish";
        out.append(h("video", { src: convertFileSrc(clip.path), controls: true, autoplay: true }),
          h("p", { class: "ok" }, "✓ It works! Check you can hear yourself. This test is in your Clip library (delete it any time)."));
        btn.textContent = "Record another test";
      } catch (e) {
        out.append(h("p", { style: "color:var(--danger)" }, "✕ " + e), h("p", { class: "muted small" }, "You can finish anyway and look at Logs → Send logs if it keeps happening."));
        btn.textContent = "Try again";
      }
      btn.disabled = false;
    }
  }
  go2(0);
}
