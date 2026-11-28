# Roadmap: best-in-class clipping without the performance hit

The rule for every feature: **nothing new runs during gameplay unless it is near-free.** Heavy work (thumbnails, AI, uploads, exports) happens when a clip is saved, when the game closes, or in the UI.

## v0.2: polish the core
- [x] **Game window capture** (just the game window, no Discord popups) or the whole monitor
- [x] **Game detection**: only buffers while a game is running (zero cost on the desktop); known-games list + custom exes + fullscreen detection
- [x] **Audio device picker** for the output and mic, volume per source, and the mic mixed into game audio so it plays everywhere
- [ ] **Per-game profiles** (different quality and hotkey per game)
- [ ] **Tray icon** for the recorder: pause, clip now, open UI, quit
- [ ] **On-screen "Clip saved" toast**: a tiny layered window, no game overlay hook
- [ ] **Bookmarks hotkey**: mark a moment without saving and pick it later
- [x] **Per-app audio**: only the game, or everything except one app (Spotify), with Discord voice mixed in
- [x] Follows the Windows default device when headphones are swapped mid-game; recovers when a device is unplugged
- [ ] **AV1** on RTX 40/50, RX 7000 and Arc (needs the NVENC/AMF SDKs or a custom MP4 muxer)
- [ ] **Clip JSON sidecar**: game, map, kills, timestamps; powers search and filters
- [ ] Mute mic or desktop audio per clip in the player

## v0.3: the editor (Medal-level) — first version shipped: split/delete, per-part speed, 9:16 crop, text, volume, montage, Discord presets
- [ ] Multi-cut timeline editor: split, delete segments, merge clips into a montage
- [ ] Speed ramps and slow-mo (from 120/240 fps recordings)
- [ ] Text, emoji and kill-feed overlays, crop to 9:16 for TikTok/Shorts with auto-centre on the crosshair
- [ ] Export presets: Discord (≤10 MB / ≤50 MB), YouTube, TikTok, Twitter/X. The re-encode uses the GPU and only runs at export.
- [ ] GIF / WebP export
- [ ] Screenshot hotkey (PNG from the current frame, free)

## v0.4: more games, smarter auto-clips
- [ ] **League of Legends**: Live Client Data API (kills, multikills, objectives)
- [ ] **Dota 2**: GSI (same system as CS2)
- [ ] **Valorant / Deadlock / Fortnite**: no official event APIs. Options: lightweight kill-feed detection on a small downscaled crop, only after the clip is saved (never live), or audio cue detection.
- [ ] CS2 extras: clutches (1vX wins), ace, headshot streaks, round-winning kills, bomb plant/defuse
- [ ] **CS2 demo linking**: jump from a clip to the round in the demo (ties into EZ Demo)

## Later: sharing (EZGG cloud; needs storage, so it is on hold)
- [ ] One-click upload → short link (`clips.ezggco.com/abc123`) with an embed that previews in Discord
- [ ] Storage: Cloudflare R2 (no egress fees), and the server never re-encodes: upload the HEVC original plus a small H.264 preview made by the user's GPU
- [ ] Discord webhook / bot "post to channel"
- [ ] Profiles, likes, a public feed, team/org pages (KrakenSeas, creator partners)
- [ ] Background uploads throttled and paused while a game is running

## v1.0: platform
- [ ] Ship inside **EZ Launcher** as an installable app; share the tray and settings with EZ Suite
- [ ] Optional **full-session recording** (to disk; off by default because it is the one heavy feature)
- [ ] Auto-updater (Tauri updater)
- [ ] AI highlights: rank the day's clips after the game closes (local model or server)
- [ ] Stats pages per match, next to the clips (like Ascent)
- [ ] Code signing certificate, so Windows SmartScreen and anti-cheats trust the binaries

## Performance guardrails (keep these forever)
- Recorder CPU < 2% and zero disk writes while buffering, measured in CI on a test rig
- Frames never copied to system RAM during capture
- Encoder thread above normal priority, mux/save thread below normal priority
- Drop frames rather than stall the game; show the dropped count in the UI
- Nothing hooks or injects into game processes
