"""Synthesizes the EZGG Game Clipper sound cues (original, no samples).
   python tools/make_sounds.py   (needs numpy)

Each cue is built from FM bell / mallet voices and filtered-noise transients, given a
little stereo width and a short room reverb, then loudness-matched so every cue sits at
the same level, peak-limited and dithered to 16-bit 48 kHz stereo WAV. The same files
are embedded in the recorder (recorder/res/sounds) and played by the app's Preview
buttons (app/src/assets/sounds)."""
import numpy as np, wave, os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SR = 48000
N = lambda n: 440 * 2 ** ((n - 69) / 12)  # midi -> Hz


def _t(dur):
    return np.arange(int(SR * dur)) / SR


def env(dur, attack=0.002, tau=0.3):
    t = _t(dur)
    a = np.clip(t / attack, 0, 1)
    return a * a * (3 - 2 * a) * np.exp(-t / tau)  # smoothstep attack, exponential decay


def spectral(sig, fn):
    """Zero-phase filter: multiplies the spectrum by fn(freqs)."""
    n = len(sig)
    m = 1 << (n - 1).bit_length()
    f = np.fft.rfftfreq(m, 1 / SR)
    return np.fft.irfft(np.fft.rfft(sig, m) * fn(f), m)[:n]


lowpass = lambda fc, order=2: (lambda f: 1 / np.sqrt(1 + (f / fc) ** (2 * order)))
highpass = lambda fc, order=2: (lambda f: 1 / np.sqrt(1 + (fc / np.maximum(f, 1e-3)) ** (2 * order)))


def stereo(fn, detune_cents=5):
    """Renders a mono voice twice, slightly detuned left/right, for width without phasing."""
    k = 2 ** (detune_cents / 1200)
    return np.stack([fn(1 / k), fn(k)])


def bell(freq, dur, amp=1.0, ratio=3.5, index=1.6, index_tau=0.06, tau=0.35, attack=0.0015, detune=4, overtone=0.18):
    """Glassy FM bell: the modulation index decays faster than the tone, so it starts bright
    and settles into a pure ringing note."""
    def voice(k):
        f = freq * k
        t = _t(dur)
        mod = index * np.exp(-t / index_tau) * np.sin(2 * np.pi * f * ratio * t)
        s = np.sin(2 * np.pi * f * t + mod) * env(dur, attack, tau)
        s += overtone * np.sin(2 * np.pi * 2.0 * f * t) * env(dur, attack, tau * 0.4)
        return s
    return amp * stereo(voice, detune)


def mallet(freq, dur, amp=1.0, tau=0.22, detune=3, wood=0.5):
    """Warm marimba-like mallet: fundamental plus the bar's 4x partial, which dies quickly."""
    def voice(k):
        f = freq * k
        t = _t(dur)
        mod = 1.2 * np.exp(-t / 0.012) * np.sin(2 * np.pi * f * 4 * t)
        s = np.sin(2 * np.pi * f * t + mod) * env(dur, 0.002, tau)
        s += wood * 0.35 * np.sin(2 * np.pi * f * 3.93 * t) * env(dur, 0.001, tau * 0.12)
        return s
    return amp * stereo(voice, detune)


def soft_square(freq, dur, amp=1.0, tau=0.2, droop=0.0, cutoff=1800):
    """Muted, rounded buzz for the error cue (band-limited, low-passed, no harsh edges)."""
    def voice(k):
        t = _t(dur)
        f = freq * k * (1 - droop * t / dur)
        ph = 2 * np.pi * np.cumsum(f) / SR
        s = sum(np.sin(h * ph) / h for h in (1, 3, 5, 7))
        return spectral(s * env(dur, 0.004, tau), lowpass(cutoff, 2))
    return amp * stereo(voice, 6)


def shutter(amp=1.0, seed=7):
    """Two-blade camera shutter: bright filtered-noise ticks over a short low thump."""
    rng = np.random.default_rng(seed)
    out = np.zeros(int(SR * 0.09))
    for off, a in ((0.0, 1.0), (0.038, 0.55)):
        n = rng.standard_normal(int(SR * 0.03))
        n = spectral(n, lambda f: highpass(1800, 2)(f) * lowpass(7500, 2)(f))
        n *= np.exp(-np.arange(len(n)) / (SR * 0.0035))
        i = int(SR * off)
        out[i:i + len(n)] += a * n / np.max(np.abs(n))
    t = _t(0.045)
    thump = np.sin(2 * np.pi * np.cumsum(np.linspace(190, 70, len(t))) / SR) * np.exp(-t / 0.012)
    out[:len(thump)] += 0.45 * thump
    return amp * np.stack([out, np.roll(out, 9)])  # 0.2 ms offset: a touch of width


def tick(freq=5200, amp=1.0, seed=3):
    rng = np.random.default_rng(seed)
    n = rng.standard_normal(int(SR * 0.02))
    n = spectral(n, lambda f: highpass(freq * 0.6, 2)(f) * lowpass(freq * 1.6, 2)(f))
    n *= np.exp(-np.arange(len(n)) / (SR * 0.002))
    n /= np.max(np.abs(n))
    return amp * np.stack([n, n])


def seq(*parts):
    """parts: (offset_seconds, stereo signal)"""
    end = max(o + s.shape[1] / SR for o, s in parts)
    out = np.zeros((2, int(SR * end) + 1))
    for o, s in parts:
        i = int(SR * o)
        out[:, i:i + s.shape[1]] += s
    return out


def room(sig, wet=0.16, decay=0.22, predelay=0.011, tone=6000, seed=11):
    """Short, soft room: decorrelated noise impulse responses per channel."""
    rng = np.random.default_rng(seed)
    n = int(SR * decay * 3.5)
    t = np.arange(n) / SR
    tail = np.zeros((2, sig.shape[1] + n + int(SR * predelay)))
    for ch in range(2):
        ir = rng.standard_normal(n) * np.exp(-t / decay)
        ir = spectral(ir, lowpass(tone, 1))
        ir /= np.sqrt(np.sum(ir ** 2))
        m = 1 << (sig.shape[1] + n).bit_length()
        r = np.fft.irfft(np.fft.rfft(sig[ch], m) * np.fft.rfft(ir, m), m)[:sig.shape[1] + n]
        i = int(SR * predelay)
        tail[ch, i:i + len(r)] = r
    out = tail * wet
    out[:, :sig.shape[1]] += sig * (1 - wet * 0.5)
    return out


TARGET_RMS = 10 ** (-13 / 20)  # loudness of the first 250 ms, so short and long cues match
CEILING = 10 ** (-1 / 20)       # true-ish peak ceiling: -1 dBFS


def save(name, sig, gain_db=0.0):
    sig = room(sig)
    sig = np.stack([spectral(c, highpass(110, 2)) for c in sig])  # no rumble on small speakers
    head = sig[:, :int(SR * 0.25)]
    sig *= TARGET_RMS / max(1e-9, np.sqrt(np.mean(head ** 2))) * 10 ** (gain_db / 20)
    peak = np.max(np.abs(sig))
    if peak > CEILING * 0.8:  # soft knee limiter instead of clipping
        knee = CEILING * 0.8
        over = np.abs(sig) > knee
        sig[over] = np.sign(sig[over]) * (knee + (CEILING - knee) * np.tanh((np.abs(sig[over]) - knee) / (CEILING - knee)))
    # trim the tail once it is inaudible (below -50 dBFS), then fade
    level = np.max(np.abs(sig), axis=0)
    end = min(sig.shape[1], np.nonzero(level > 10 ** (-50 / 20))[0][-1] + int(SR * 0.02))
    sig = sig[:, :end]
    sig[:, :48] *= np.linspace(0, 1, 48)
    fade = int(SR * 0.03)
    sig[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    rng = np.random.default_rng(1)
    dither = (rng.random(sig.shape) - rng.random(sig.shape)) / 32768  # TPDF, 1 LSB
    pcm = np.clip(np.round((sig + dither) * 32767), -32768, 32767).astype("<i2")
    data = pcm.T.reshape(-1).tobytes()  # interleaved L R
    for d in ("recorder/res/sounds", "app/src/assets/sounds"):
        p = os.path.join(ROOT, d, name + ".wav")
        with wave.open(p, "wb") as w:
            w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(data)
    print(f"{name:12s} {sig.shape[1] / SR:.2f}s  peak {20 * np.log10(np.max(np.abs(sig))):.1f} dBFS")


# clip saved: camera shutter, then a bright rising "got it" bell pair (E6 -> B6, with a high shimmer)
save("clip_saved", seq(
    (0.000, shutter(0.9)),
    (0.055, bell(N(88), 0.7, 0.55, tau=0.22)),
    (0.130, bell(N(95), 0.9, 0.6, tau=0.32)),
    (0.130, bell(N(100), 0.6, 0.12, ratio=2.0, tau=0.18)),
))
# clip failed: two soft, muted notes falling a tritone, the second sagging slightly
save("clip_failed", seq(
    (0.00, soft_square(N(58), 0.26, 0.7, tau=0.11)),
    (0.15, soft_square(N(52), 0.42, 0.75, tau=0.17, droop=0.03)),
), gain_db=-1.5)
# recording started: warm rising mallet arpeggio (E5 G#5 B5) capped with a bell on E6
save("rec_start", seq(
    (0.00, mallet(N(76), 0.35, 0.7)),
    (0.07, mallet(N(80), 0.35, 0.7)),
    (0.14, mallet(N(83), 0.45, 0.75, tau=0.28)),
    (0.21, bell(N(88), 0.7, 0.3, ratio=2.0, index=0.8, tau=0.3)),
))
# recording stopped: the same voices falling back down (B5 -> E5)
save("rec_stop", seq(
    (0.00, mallet(N(83), 0.3, 0.7)),
    (0.09, mallet(N(76), 0.5, 0.8, tau=0.3)),
    (0.09, bell(N(64), 0.5, 0.15, ratio=2.0, index=0.5, tau=0.25)),
))
# mark: a quick glassy "tink" with a tiny tick on top, short so it never gets in the way
save("mark", seq(
    (0.000, tick(6000, 0.25)),
    (0.000, bell(N(96), 0.35, 0.6, ratio=3.5, index=1.2, tau=0.09)),
    (0.055, bell(N(103), 0.35, 0.35, ratio=3.5, index=0.9, tau=0.08)),
), gain_db=-2)
# mic muted / unmuted: a soft two-note "switch" (down = off, up = on)
save("mute", seq(
    (0.00, tick(3200, 0.2)),
    (0.00, mallet(N(67), 0.18, 0.7, tau=0.06)),
    (0.075, mallet(N(60), 0.28, 0.75, tau=0.1)),
), gain_db=-2)
save("unmute", seq(
    (0.00, tick(3200, 0.2)),
    (0.00, mallet(N(60), 0.18, 0.7, tau=0.06)),
    (0.075, mallet(N(67), 0.28, 0.75, tau=0.1)),
), gain_db=-2)
print("sounds written")
