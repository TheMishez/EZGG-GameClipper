# Studio Windows regression checklist

Test the exact studio-v1 commit or GitHub Actions installer named in the test record. Use a disposable project and copies of media. Use a separate Windows profile or VM for installer checks when a working Clipper installation must stay available.

## 1. Transitions and editing

- Import two H.264/AAC clips with visibly different pictures and sounds. Add a one-second cross dissolve at the cut. The timeline should shorten by one second, and the preview should show both clips in the overlap.
- Switch to Dip to black. Verify the picture reaches black at the midpoint. Check Cross, Dip, and Cut audio modes with headphones or with the exported waveform. Cross blends both sources, Dip drops both toward silence at the midpoint, and Cut switches at the midpoint.
- Try a transition longer than half the shorter clip. The preview and export should use the shortened overlap. Verify a plain cut after removing the transition.
- Trim or split a clip near the cut, undo and redo, then save and reopen. Verify the intended transition, cut, duration, and selected audio mode.
- Export the same project through CPU and GPU. Compare the output duration to the preview within one frame. Inspect frames and listen on either side of the overlap.

## 2. Markers, zoom, and effects

- On an empty project, open Markers. On a populated timeline, add two markers, drag one, and use Alt+Up/Down and Enter/Space on a focused marker to jump. Verify the displayed marker time and playhead.
- Double-click a marker. Check the initial focus, Tab and Shift+Tab wrapping, Escape, Cancel, Save, Delete, and the returned keyboard focus. Undo the deletion, save, and reopen the project to verify persistence.
- Place a title or effect beyond the video end at about five minutes. Fit Timeline should show the last block. Select a later block, then blocks on multiple tracks. Zoom to Selection should show their edges clear of the pinned labels.
- Apply Hit shake to an FX track. Check a point inside and outside the effect in preview and export. Reopen the project and verify the effect and timing persisted.

## 3. Sync and export

- Repeat the flash-and-tone sync check with H.264 files with and without B-frames. Use two independently trimmed ranges and check pulses on both sides of the cut on CPU and GPU. Verify real gameplay separately with a known visual/audio sync cue where available.
- Repeat with delayed audio, both from a container edit and from silence in the audio itself. Also test separate game and mic tracks, mute each in turn, and verify the other track keeps its timing. Check reverse playback within one frame.
- Export a landscape and a vertical preset. Verify the output dimensions, video and audio playback, reported frame-rate limit, and appearance in Exports. Run more than one job through the queue and check the resulting files.

## 4. Installer, subtitles, and capture

- Retrieve the Windows installer from the successful GitHub Actions run for the intended commit. Install and launch it in the test profile. Verify the expected version, working recorder connection, and bundled subtitle helper. Test an upgrade in the test profile and verify projects reopen. Keep any production installation separate.
- With the subtitle helper installed, use Settings to download a speech model. Transcribe a short clip with clear speech, play the result, adjust one subtitle, and export. Verify the speech and caption timing and that the exported subtitle is visible.
- With capture enabled in the test profile, launch a supported game, save a replay, and open it in the clip library and Studio. Check video, game audio, and mic as configured. Stop capture and verify the test recorder returns to idle.

## Recording results

For each run, record the commit, installer build number if used, Windows version, GPU, media format, render mode, steps, expected result, actual result, and pass/fail/blocked. Keep gameplay files local unless their owner explicitly approves sharing. The Node checks cover timeline calculations and export settings; this checklist covers Windows behavior.
