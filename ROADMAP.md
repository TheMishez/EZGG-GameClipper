# Roadmap: best-in-class clipping without the performance hit

The rule for every feature: **nothing new runs during gameplay unless it is near-free.** Heavy work (thumbnails, AI, uploads, exports) happens when a clip is saved, when the game closes, or in the UI.

Current release: **v1.0.6** (December 2026). Checked items are in the app today.

## v0.2: polish the core
- [x] **Game window capture** (just the game window, no Discord popups) or the whole monitor
- [x] **Game detection**: only buffers while a game is running (zero cost on the desktop); known-games list + custom exes + fullscreen detection
- [x] **Audio device picker** for the output and mic, volume per source, and the mic mixed into game audio so it plays everywhere
- [ ] **Per-game profiles** (different quality and hotkey per game)
- [x] **Tray icon** for the recorder: clip now, open UI, open folder, quit
- [x] **On-screen "Clip saved" toast**: a tiny layered window, no game overlay hook
- [x] **Mark hotkey**: mark a moment without saving and pick it later
- [x] **Per-app audio**: only the game, or everything except one app (Spotify), with Discord voice mixed in
- [x] Follows the Windows default device when headphones are swapped mid-game; recovers when a device is unplugged
- [x] **Sound cues** for clip saved/failed, recording, marks and mic mute (redesigned in 1.0.6), with a volume setting
- [ ] **AV1** on RTX 40/50, RX 7000 and Arc (needs the NVENC/AMF SDKs or a custom MP4 muxer). Today: HEVC, with an automatic H.264 fallback
- [x] **Clip JSON sidecar**: game, map, kills, timestamps; powers search and filters
- [x] Game and mic volume per clip in the quick editor

## v0.3: the editor (Medal-level): shipped as the Studio
- [x] Multi-cut timeline editor: split, delete segments, merge clips into a montage (plus one-click montage cut to a song)
- [x] Speed ramps and slow-mo (from 120/240 fps recordings)
- [x] Text and kill-feed overlays, crop to 9:16 for TikTok/Shorts with smart reframing
- [ ] Emoji and sticker overlays
- [x] Export presets: Discord (≤10 MB / ≤50 MB), YouTube, TikTok/Shorts/Reels. The re-encode uses the GPU and only runs at export.
- [ ] GIF / WebP export
- [ ] Screenshot hotkey (PNG from the current frame, free)
- [x] Voiceover recording, music with ducking, sound effects, effects and transitions, offline AI subtitles

## v0.4: more games, smarter auto-clips
- [ ] **League of Legends**: Live Client Data API (kills, multikills, objectives)
- [ ] **Dota 2**: GSI (same system as CS2). Today Dota 2 is detected and recorded, without auto-clips
- [ ] **Valorant / Fortnite**: no official event APIs. Options: lightweight kill-feed detection on a small downscaled crop, only after the clip is saved (never live), or audio cue detection.
- [x] **Deadlock** kill clips (beta): detects the KILL badge on a small crop of the frame
- [ ] CS2 extras: clutches (1vX wins), aces and headshot streaks as auto-clip triggers. Done: multikill-only clips, MVPs, round wins, bomb plant/defuse
- [ ] **CS2 demo linking**: jump from a clip to the round in the demo (ties into EZ Demo)

## Later: sharing (EZGG cloud; needs storage, so it is on hold)
- [ ] One-click upload → short link (`clips.ezggco.com/abc123`) with an embed that previews in Discord
- [ ] Storage: Cloudflare R2 (no egress fees), and the server never re-encodes: upload the HEVC original plus a small H.264 preview made by the user's GPU
- [x] Discord webhook "post to channel" (no cloud needed). A bot is still to do
- [ ] Profiles, likes, a public feed, team/org pages (KrakenSeas, creator partners)
- [ ] Background uploads throttled and paused while a game is running

## v1.0: platform
- [ ] Ship inside **EZ Launcher** as an installable app; share the tray and settings with EZ Suite
- [x] Optional **full-match recording** to disk (CS2 matches, and whole sessions for stream highlights; off by default because it is the one heavy feature)
- [x] Auto-updater, with What's new after each update
- [x] Highlights: picks the best moments of a stream session after it ends (from the session recording or the Twitch VOD)
- [x] Match pages next to the clips (CS2, from Game State Integration)
- [ ] Code signing certificate, so Windows SmartScreen and anti-cheats trust the binaries
- [ ] Test the crash self-restart with the app closed (needs a hidden test-only crash command)

## Performance guardrails (keep these forever)
- Recorder CPU < 2% and zero disk writes while buffering, measured in CI on a test rig
- Frames never copied to system RAM during capture
- Encoder thread above normal priority, mux/save thread below normal priority
- Drop frames rather than stall the game; show the dropped count in the UI
- Nothing hooks or injects into game processes
