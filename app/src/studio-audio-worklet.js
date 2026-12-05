// Linked stereo peak limiter and meter taps for the Studio preview.
class StudioAudioMonitor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "ceiling", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "master", defaultValue: 1, minValue: 0, maxValue: 2, automationRate: "k-rate" },
    ];
  }

  constructor() {
    super();
    this.gain = 1;
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.08));
    this.frames = 0;
    this.peaks = [];
  }

  process(inputs, outputs, parameters) {
    const [left, right] = outputs[0];
    const before = inputs.length, after = before + 1;
    if (this.peaks.length !== after + 1) this.peaks = Array(after + 1).fill(0);
    const ceiling = parameters.ceiling[0];
    const master = parameters.master?.[0] ?? 1;
    for (let i = 0; i < left.length; i++) {
      let sumL = 0, sumR = 0;
      for (let bus = 0; bus < inputs.length; bus++) {
        const channels = inputs[bus];
        const l = channels[0]?.[i] ?? 0, r = channels[1]?.[i] ?? l;
        this.peaks[bus] = Math.max(this.peaks[bus], Math.abs(l), Math.abs(r));
        sumL += l;
        sumR += r;
      }
      sumL *= master; sumR *= master;
      const peak = Math.max(Math.abs(sumL), Math.abs(sumR));
      if (ceiling <= 0) this.gain = 1;
      else {
        const target = peak > ceiling ? ceiling / peak : 1;
        this.gain = Math.min(target, this.gain + (1 - this.gain) * this.release);
      }
      this.peaks[before] = Math.max(this.peaks[before], peak);
      this.peaks[after] = Math.max(this.peaks[after], peak * this.gain);
      left[i] = sumL * this.gain;
      right[i] = sumR * this.gain;
    }
    this.frames += left.length;
    if (this.frames >= sampleRate / 12) {
      this.port.postMessage(this.peaks);
      this.peaks.fill(0);
      this.frames = 0;
    }
    return true;
  }
}
registerProcessor("studio-audio-monitor", StudioAudioMonitor);
