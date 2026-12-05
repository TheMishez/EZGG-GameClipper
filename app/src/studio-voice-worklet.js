// Voiceover capture for the Studio: hands the microphone's samples (mono) to the page while
// recording, plus a level for the meter. Runs on the audio thread, so recording never stutters
// when the page is busy drawing the preview.
class StudioVoiceRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.buf = new Float32Array(4800);
    this.n = 0;
    this.peak = 0;
    this.frames = 0;
    this.port.onmessage = (e) => {
      if (e.data === "start") { this.on = true; this.n = 0; }
      else if (e.data === "stop") { this.flush(); this.on = false; this.port.postMessage({ done: true }); }
    };
  }

  flush() {
    if (!this.n) return;
    const out = this.buf.slice(0, this.n);
    this.port.postMessage({ pcm: out }, [out.buffer]);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0];
    const l = ch?.[0], r = ch?.[1];
    if (l) {
      for (let i = 0; i < l.length; i++) {
        const v = r ? (l[i] + r[i]) / 2 : l[i];
        this.peak = Math.max(this.peak, Math.abs(v));
        if (this.on) {
          this.buf[this.n++] = v;
          if (this.n === this.buf.length) this.flush();
        }
      }
    }
    this.frames += l?.length || 128;
    if (this.frames >= sampleRate / 20) {
      this.port.postMessage({ level: this.peak });
      this.peak = 0;
      this.frames = 0;
    }
    return true;
  }
}
registerProcessor("studio-voice-recorder", StudioVoiceRecorder);
