<p align="center">
  <img src="app/src/assets/ezgg-logo.png" alt="EZGG" height="70">
</p>

<h1 align="center">EZGG Game Clipper</h1>

<p align="center">
  A lightweight game clipper and video editor for Windows from <a href="https://ezggco.com">EZGGco</a>.<br>
  Save recent gameplay with a hotkey, or turn on automatic clips and match recording for CS2.<br>
  Then cut a montage in the built-in Studio and export it for YouTube, Shorts, TikTok or Discord.
</p>

<p align="center">
  <a href="https://github.com/TheMishez/EZGG-GameClipper/releases/latest"><b>Download for Windows x64</b></a>
</p>

**EZGG Game Clipper 1.0 is available for Windows 10 and 11.** Download the x64 setup file from the latest release, or use the in-app update prompt if you already have EZGG installed. [Read the 1.0 release notes](https://github.com/TheMishez/EZGG-GameClipper/releases/tag/v1.0.0)

![Studio editor](docs/screenshots/studio-2026-12.jpg)

---

## Contents
- [Quick start](#quick-start)
- [Why it's light](#why-its-light)
- [Clip library](#clip-library)
- [Studio editor](#studio-editor)
- [Projects and exports](#projects-and-exports)
- [CS2 matches and auto-clips](#cs2-matches-and-auto-clips)
- [Setup and settings](#setup-and-settings)
- [How it's built](#how-its-built)
- [Build from source](#build-from-source)

---

## Quick start

1. Run the installer and follow the first-run setup to choose what to capture, check your mic, and set your clip key and replay length.
2. Use the clip key while playing, then open your recording in the **Clip Library**. Use the player to trim it quickly, or choose **Open in editor** for Studio.
3. In Studio, add effects, music, subtitles, or a webcam overlay. Choose a format and select **Export**.

## Why it's light

Capture uses Windows Graphics Capture and hardware encoding. The rolling replay buffer holds compressed video in memory, and saving a replay copies the existing packets into an MP4.

| | EZGG Game Clipper | Typical Electron / OBS-based clipper |
|---|---|---|
| Capture | Windows Graphics Capture, nothing injected into the game | Game hook DLL or full OBS scene compositor |
| Encode | GPU hardware encoder (NVENC / AMF / QuickSync), frames never leave VRAM | Same encoder, plus a full render pipeline |
| Replay buffer | Compressed packets in RAM; the disk stays idle until you clip | Often written to disk constantly |
| Saving a clip | Packets are copied into an MP4 with no re-encode, so it's instant and lossless | Same, or a re-encode |
| Background process | ~1% CPU, RAM ≈ buffer size, no window | 150–400 MB of Chromium running all the time |
| UI | Tauri (WebView2), only open when you want it | Always-on Electron |

---

## Clip library

![Clip library](docs/screenshots/library.jpg)

- Every clip shows its game, map and kill count (**1K–5K**, ace, MVP).
- **Search, filter and sort** by newest, oldest, biggest, most kills or name.
- **Move the mouse across a thumbnail** to skim through the clip.
- **Select** mode to star, edit or delete many clips at once.
- A **storage bar** shows how much space your clips use.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/library-menu.jpg" alt="Right-click menu"><br><b>Right-click any clip</b> to play, edit, add to Studio, star, rename, copy for Discord, send to Discord, show in folder or delete.</td>
<td width="50%"><img src="docs/screenshots/player.jpg" alt="Player with input overlay"><br><b>Player</b> with quick trim and the <b>input overlay</b> (keys, mouse and spray trail). Use Shift+← / → to jump to the previous or next clip.</td>
</tr>
</table>

---

## Studio editor

A full timeline editor in the spirit of DaVinci Resolve and Vegas, built for gaming clips.

- **Tracks:** main video, two overlay tracks (picture-in-picture or facecam), two FX tracks, text, subtitles, game, mic, music and sound effects.
- **Pro edit tools:** split, ripple trim, roll, slip, slide and blade, with snapping and undo / redo.
- **Transitions:** cross dissolve, dip to black, flash white, amber light leak, zoom punch, whip pans, pushes, slides and wipes, with easing.
- **Speed:** constant speed, speed ramps, slow motion for just a section, freeze frames and reverse. Slow-mo keeps its sound.
- **Color:** exposure, contrast, temperature, highlights, shadows, split toning and ready-made looks.
- **Effects in four groups:**
  - Look: blur, sharpen, glow, vignette, color pop.
  - Motion: shake, motion blur, zoom blur, mirror.
  - Stylize: RGB split, glitch, pixelate, posterize.
  - Retro: film grain, VHS / CRT, cinema bars.
- **FX blocks:** click a preset in the Effects library to add it at the playhead, or drag it onto either FX track. Overlap blocks to combine looks and use **Strength** for a quick adjustment. Open **Timing and blending** for ramps and Add or Mix. Add accumulates active filter amounts. Mix moves active filters toward the block’s settings in the order the blocks were added.
- **Keyframes and presets:** use the diamond next to strength, white flash, zoom or position to animate that value. Set values at two playhead positions, then choose Smooth or Steady in **Keyframes**. Save a block’s settings under **Presets** to reuse them from **My presets** on this device.
- **Area effects:** use the existing rectangular or rounded blur, pixelate and blackout masks with animated position and size. General FX blocks apply to the full shot.
- **Kill effects:** a white flash and punch-in zoom on every kill. CS2 kills are found automatically; in Valorant, Siege or any other game, press your Mark key.
- **Text and graphics:** animated titles, kill-feed style text, end cards and a karaoke highlight.
- **AI subtitles:** run on your PC (whisper.cpp) and show what you said, word by word.
- **Music:** beat detection, snap cuts to the beat, a zoom pulse on every beat, auto-ducking under your voice, and a volume line you drag right on the timeline.
- **Auto-edit:** builds a highlight reel from your kills.

### Gameplay and webcam

- Apply timeline effects to **Gameplay** or a **Webcam** overlay using the effect block’s **Apply to** menu. The 1.0 effects include Double Take, Pixel Dissolve, 8-bit Palette, and Golden Hour.
- Linked webcam overlays follow gameplay clips through moves, trims, and splits. Unlink an overlay to edit its timing independently.
- Turn on safe-zone guides in vertical projects to see where Shorts, TikTok, and Reels controls can cover overlays or text.

### Audio mixer

- Adjust Game, Mic, Music, and SFX separately. Use **Volume** on the timeline to add volume points, and adjust the full mix with **Master volume** in the Mixer.
- Preview a separately recorded mic in Studio. Enable **Audio scrubbing** in the Mixer to hear short previews as you move the playhead.
- Add a timed mute or bleep to individual audio tracks, and use the master limiter to control peaks.

<table>
<tr>
<td width="50%"><img src="docs/screenshots/studio-fx.jpg" alt="FX blocks"><br><b>Effects on part of the video:</b> drag an effect from the Effects tab onto the FX track, then drag its ends. Click it any time to change it.</td>
<td width="50%"><img src="docs/screenshots/studio-vertical.jpg" alt="Vertical edit"><br><b>9:16 for Shorts and TikTok</b> with smart vertical layouts: crop, blurred background or split screen.</td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/studio-export.jpg" alt="Export presets"><br><b>Export presets</b> for YouTube (1080p / 1440p / 4K), Shorts, TikTok, Reels, X and Discord (under 10 MB / 50 MB), plus a <b>render queue</b> to export them all at once.</td>
<td width="50%"><img src="docs/screenshots/shortcuts.jpg" alt="Keyboard shortcuts"><br><b>Keyboard shortcuts</b>: press <kbd>?</kbd> in Studio. Right-click any block for split, duplicate, copy / paste effects and more.</td>
</tr>
</table>

---

## Projects and exports

<table>
<tr>
<td width="50%"><img src="docs/screenshots/projects.jpg" alt="Projects"><br><b>Projects</b> save on their own while you edit. Open, rename, duplicate or delete them.</td>
<td width="50%"><img src="docs/screenshots/exports.jpg" alt="Exports"><br><b>Exports</b> get their own page and folder, so they don't mix with your raw clips.</td>
</tr>
</table>

---

## CS2 matches and auto-clips

![Matches](docs/screenshots/matches.jpg)

- **One-click setup.** **Set up match recording** installs the CS2 integration and turns on whole-match saving. A live check shows when CS2 is connected.
- **Auto-clips.** Every kill starts a clip. Multi-kills a few seconds apart merge into one clip, named like `EZClip_..._CS2_mirage_3K.mp4`.
- **Whole matches.** Recorded from warmup to the final scoreboard, with a round-by-round timeline, your score and the result.

CS2 auto-clipping and match recording use Valve’s official **Game State Integration**. The integration receives match events from CS2 without reading game memory or injecting code.

---

## Setup and settings

<table>
<tr>
<td width="50%"><img src="docs/screenshots/setup.jpg" alt="First-run setup"><br><b>First-run setup:</b> pick your screen, test your mic, set the clip key, then make a 4-second test clip.</td>
<td width="50%"><img src="docs/screenshots/settings.jpg" alt="Settings"><br><b>Settings</b> with search, plain-English explanations and recommended defaults.</td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/delete.jpg" alt="Delete dialog"><br>Confirm dialogs show the clip first, so you know what you're deleting.</td>
<td width="50%">

**Recording:** "ready while I'm playing" or always ready, replay length, game window or whole monitor, quality presets (Performance / High / Max / Custom), HEVC or H.264, up to 240 fps.

**Audio:** game, Discord and mic on their own tracks or mixed, record only the game, or leave out one app like Spotify. Push-to-talk and a mute key.

**Game detection:** a built-in game list, any full-screen game, your own list and a "Never a game" list.

**Also:** in-game notifications, Discord webhook sharing, storage limits with auto-cleanup, a "What's new" popup after each update, and **Send logs** for bug reports.

</td>
</tr>
</table>

---

## How it's built

```
recorder/   C++20 background recorder (ezgg-recorder.exe)
  VideoCapture   WGC monitor / window capture -> GPU BGRA->NV12 convert / scale
  VideoEncoder   Media Foundation hardware H.264 / HEVC encoder (async)
  AudioTrack     WASAPI desktop loopback, per-app capture and mic -> AAC tracks
  ReplayBuffer   RAM ring of encoded packets, trimmed by GOP
  ClipWriter     Passthrough MP4 mux + lossless trim
  Exporter       Timeline renderer for the editors: transitions, speed ramps,
                 color, effects, titles, input overlay, audio mix -> GPU encode
  Cs2Gsi         CS2 Game State Integration listener (auto-clips, matches)
  PipeServer     \\.\pipe\ezgg-clipper control channel for the UI
app/        Tauri v2 UI: library, player, Simple editor, Studio, matches, settings
```

The UI and the recorder talk through a named pipe and share `%APPDATA%\EZGGClipper\settings.json`. You can close the UI while you play. The recorder keeps running and starts with Windows. AI subtitles use a bundled `whisper-cli.exe`; you download the speech model you want in Settings.

## Build from source

Requirements:
- Windows 10 2004+ or Windows 11.
- Visual Studio 2022+ with **Desktop development with C++** and a Windows 11 SDK (10.0.22621+).
- CMake 3.24+.
- Rust (stable) and Node.js 18+.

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

Studio renders exports in a separate Windows worker at below-normal process priority. Close the export dialog to keep editing while the queue runs. Keep the app open until export finishes. Capture and export can still share GPU and memory bandwidth.

Studio releases its preview when you switch to Clips or Quick Edit, or minimize the window. Reopening Studio restores the project and playhead with playback paused. Waveform and spectrum analysis resume on demand. Active exports continue in their worker.

For Windows performance testing, record the same gameplay scene with Clips visible, with Studio playing, after returning to Clips, and after minimizing from Studio. Compare game frame times, recorder drops and app CPU/GPU usage. Repeat while exporting to measure GPU contention separately from idle Studio work.

Select your webcam on V2 or V3 to open **Webcam effects**. Presets such as Monochrome, Soft focus, Neon edge, Camera shake, and Pop in apply to that overlay. Click an active preset again to turn it off and restore the underlying adjustments and keyframes. When active presets share a setting, the one switched on most recently controls it. Use the diamond next to shake, brightness, contrast, saturation, blur, or glow to animate the underlying setting during the overlay.

Select a purple FX block and use **Apply to** to target Gameplay, a webcam, or another video overlay. You can also select the webcam and use **Add webcam FX block**. Webcam blocks use the same presets, stack order, keyframes, and Add/Mix settings as gameplay blocks. Their timing is set on the project timeline. To hide part of the webcam, select it and open **Webcam masks**. Add a blur, pixelate, or black box, then drag or resize it on the webcam. Adjust the block on the FX track to control when the mask is visible. The mask follows the overlay as it moves, scales, or rotates. Sound visualizers remain separate.

In **Effects**, use **Animated** to find keyframed presets such as Impact punch, Rack focus, Side sweep, and Signal dropout. Use **Apply to** before adding a preset to put it on gameplay or an overlay. **Enable this effect** in the block inspector lets you compare with the original and restore the effect with its settings intact.

Use **Range** above the timeline to set start and end points at the playhead. **Loop preview** repeats those seconds, and **Export selected range** renders the same portion with your export preset. The selection belongs to the current Studio session.

Select a gameplay clip and open **Vertical reframe**. **Center crosshair** sets a centered 9:16 crop. **Follow a subject** opens the full source frame so you can choose a patch to follow forward from the playhead. Studio creates editable position keyframes. Follow works best on subjects with clear edges and can lose the subject across cuts or occlusion.

The FX inspector can keyframe individual effect amounts, including glow, shake, glitch, and VHS. Animated presets such as Chromatic recoil and Tape recovery demonstrate separate intensity curves for each effect.

Open the Studio **Mixer** and choose **Monitor preview audio** to see Game, Music, SFX, and Mic levels, plus the mix before and after limiting. **Master limiter** applies a linked stereo peak ceiling to exports and monitored preview. Use **Hear without limiter** to compare.

Projects with per-effect intensity keyframes use format version 10. Projects with a disabled FX block save in format version 9. Studio saves projects with overlay masks in format version 8. Projects with active overlay preset toggles and no overlay masks save in version 7. Projects with targeted FX blocks and no active overlay presets save in version 6. Other projects save in version 5. Existing projects open with their saved settings.

Run the Studio regression suite from the repository root with `node --test tools/studio-regressions.test.cjs`.

GitHub Actions builds and tests the Windows installer. A branch named `release/vX.Y.Z` builds an installer with that version for explicit publication. Published installers are available on the [Releases page](https://github.com/TheMishez/EZGG-GameClipper/releases), which also supplies the in-app update.

- **Logs:** `%APPDATA%\EZGGClipper\recorder.log`
- **Clips:** `Videos\EZGG Clips` (exports in `Exports` inside it; you can change the folder in Settings)

HEVC clips need the free *HEVC Video Extensions* from the Microsoft Store to play inside the app.

## License

Copyright © 2026 EZGGco. All rights reserved.

You're welcome to read the code and to fork it. If you share a fork, say clearly that it's **a fork of EZGG Game Clipper by EZGGco** and link back here, keep the [LICENSE](LICENSE) file, and don't present it as the official app. See [LICENSE](LICENSE) for the full terms.
