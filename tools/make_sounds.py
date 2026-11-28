"""Synthesizes the EZGG Game Clipper sound cues (original, no samples).
   python tools/make_sounds.py   (needs numpy)"""
import numpy as np, wave, os, shutil

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SR = 48000


def tone(freq, dur, amp=0.5, decay=8.0, harm=(1, 0.35, 0.12), attack=0.004):
    t = np.arange(int(SR * dur)) / SR
    w = sum(a * np.sin(2 * np.pi * freq * (i + 1) * t) for i, a in enumerate(harm))
    env = np.minimum(1, t / attack) * np.exp(-decay * t)
    return amp * w * env


def noise_click(dur=0.025, amp=0.35):
    n = np.random.default_rng(7).standard_normal(int(SR * dur))
    return amp * n * np.exp(-np.arange(len(n)) / (SR * 0.004))


def seq(*parts):
    """parts: (offset_seconds, signal)"""
    end = max(o + len(s) / SR for o, s in parts)
    out = np.zeros(int(SR * end) + 1)
    for o, s in parts:
        i = int(SR * o)
        out[i:i + len(s)] += s
    return out


def save(name, sig):
    sig = sig / max(1e-9, np.max(np.abs(sig))) * 0.8  # normalize, leave headroom
    fade = int(SR * 0.01)
    sig[-fade:] *= np.linspace(1, 0, fade)
    pcm = (sig * 32767).astype("<i2")
    for d in ("recorder/res/sounds", "app/src/assets/sounds"):
        p = os.path.join(ROOT, d, name + ".wav")
        with wave.open(p, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())


N = lambda n: 440 * 2 ** ((n - 69) / 12)  # midi -> Hz

# clip saved: shutter click + bright two-note "got it" chime
save("clip_saved", seq((0, noise_click()), (0.03, tone(N(88), 0.35, decay=10)), (0.11, tone(N(93), 0.5, decay=7))))
# clip failed: low descending buzz
save("clip_failed", seq((0, tone(N(57), 0.22, decay=9, harm=(1, .5, .4, .3))), (0.17, tone(N(52), 0.35, decay=7, harm=(1, .5, .4, .3)))))
# recording started: soft rising arpeggio
save("rec_start", seq((0, tone(N(76), 0.3, 0.4, 9)), (0.08, tone(N(80), 0.3, 0.4, 9)), (0.16, tone(N(83), 0.45, 0.45, 6))))
# recording stopped: two notes down
save("rec_stop", seq((0, tone(N(83), 0.25, 0.4, 10)), (0.1, tone(N(76), 0.4, 0.4, 7))))
# mark: quick high pluck
save("mark", seq((0, tone(N(96), 0.18, 0.5, 22, harm=(1, 0.2))), (0.06, tone(N(103), 0.2, 0.3, 22, harm=(1,)))))
# mic muted / unmuted
save("mute", seq((0, tone(N(67), 0.12, 0.5, 18)), (0.09, tone(N(60), 0.2, 0.5, 14))))
save("unmute", seq((0, tone(N(60), 0.12, 0.5, 18)), (0.09, tone(N(67), 0.2, 0.5, 14))))
print("sounds written")
