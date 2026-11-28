# EZGG Game Clipper

A lightweight game clipper for Windows from EZGGco. Press a hotkey to save the last 30 seconds as a lossless MP4. CS2 kills are clipped automatically.

**Built to cost you no FPS:**

| | EZGG Game Clipper | Typical Electron / OBS-based clipper |
|---|---|---|
| Capture | Windows Graphics Capture, nothing injected into the game | Game hook DLL or full OBS scene compositor |
| Encode | GPU hardware encoder (NVENC / AMF / QuickSync), frames never leave VRAM | Same encoder, plus a full render pipeline |
| Replay buffer | Compressed packets in RAM; the disk stays idle until you clip | Often written to disk constantly |
| Saving a clip | Packets are copied into an MP4 with no re-encode, so it's instant and lossless | Same, or a re-encode |
| Background process | ~1% CPU, RAM ≈ buffer size, no window | 150–400 MB of Chromium running all the time |
| UI | Tauri (WebView2), only open when you want it | Always-on Electron |

## How it's built

```
recorder/   C++20 background recorder (ezgg-recorder.exe)
  VideoCapture   WGC monitor capture -> GPU BGRA->NV12 convert/scale
  VideoEncoder   Media Foundation hardware H.264/HEVC encoder (async)
  AudioTrack     WASAPI desktop loopback + mic -> AAC, separate tracks
  ReplayBuffer   RAM ring of encoded packets, trimmed by GOP
  ClipWriter     Passthrough MP4 mux + lossless trim
  Cs2Gsi         CS2 Game State Integration listener (auto kill clips)
  PipeServer     \\.\pipe\ezgg-clipper control channel for the UI
app/        Tauri v2 UI: clip library, player, trimmer, settings
```

The UI and the recorder talk through a named pipe and share `%APPDATA%\EZGGClipper\settings.json`. You can close the UI while you play. The recorder keeps running and starts with Windows.

### Pipe commands
`status` · `devices` · `save` · `reload` · `quit` · `trim\t<in>\t<out>\t<startSec>\t<endSec>`

## Build (Windows 10 2004+ / Windows 11)

Prerequisites:
- Visual Studio 2022 or newer with **Desktop development with C++** and a **Windows 11 SDK (10.0.22621+)**
- CMake 3.24+
- Rust (stable) and Node.js 18+

```powershell
# 1) Recorder
cd recorder
cmake -B build -A x64
cmake --build build --config Release
# -> recorder\build\Release\ezgg-recorder.exe

# 2) App
cd ..\app
npm install
npm run dev        # dev window; starts the recorder automatically
npm run build      # NSIS installer, bundles ezgg-recorder.exe
```

Logs: `%APPDATA%\EZGGClipper\recorder.log`
Clips: `Videos\EZGG Clips` (changeable in Settings)

## Settings

**Basic:** quality preset (Performance / High / Max / Custom), hotkey, clip length, replay buffer length, when to record (only while gaming / always), what to capture (game window / whole monitor), save sound, start with Windows, output folder, and CS2 auto-clips.

**Audio:** record everything, only the game (with Discord voice mixed back in), or everything except one app like Spotify. Choose which output device and which mic to record, set the volume of each (0–200%), and choose whether the mic is mixed into the game audio (the default, so it plays in every player and on Discord) or kept as a separate track for editing.

**Advanced:** codec (HEVC/H.264), encoder vendor, rate control (VBR / CBR / constant quality), bitrate and max bitrate, quality, encoder speed/quality preset, FPS (30–240), output resolution, keyframe interval, monitor, cursor capture, audio bitrate, RAM cap, and CS2 port and timing.

Clip quality: the recommended "High" preset is HEVC at 45–60 Mbps VBR, native resolution, 60 fps, and a keyframe every 1 s, so cuts are frame-accurate within a second.

## Clip editor

Open any clip → **Open in editor** (or **Editor** in the sidebar).
- Split (C) and delete parts, change the speed of each part (0.25×–2×), and add more clips to make a montage
- Crop to 9:16, 1:1 or 16:9 (drag the box), add a title, and change game and mic volume
- Export presets: Original quality, Discord under 10 MB, Discord Nitro under 50 MB, YouTube, and TikTok/Shorts
- If you only cut one clip, export is **lossless and instant**. Anything else is re-encoded to H.264 on the GPU, only when you export.
- HEVC clips need the free *HEVC Video Extensions* (Microsoft Store) to play in the app and to re-encode.

## CS2 auto-clips

1. Settings → **Set up CS2 integration**. This writes `gamestate_integration_ezgg.cfg` into your CS2 `cfg` folder.
2. Restart CS2.
3. Every kill starts a clip. Multi-kills within a few seconds merge into one clip, named like `EZClip_..._CS2_mirage_3K.mp4`.

This uses Valve's official Game State Integration, which is the same API HUD and stat tools use. Nothing reads game memory.

## Automatic builds

Every push builds on a Windows runner (GitHub Actions → **Build (Windows)**). Download `ezgg-recorder.exe` and the installer from the run's **Artifacts**.

## Status

This is v0.1, the core pipeline. It has not been compiled or tested on Windows yet, so expect a first round of fixes on the first real build. See [ROADMAP.md](ROADMAP.md) for what comes next.
