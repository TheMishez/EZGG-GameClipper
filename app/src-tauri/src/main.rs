// EZGG Game Clipper - UI shell.
// The UI is optional: recording happens in ezgg-recorder.exe, so this window
// can be closed while you play and costs nothing.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::fs;
use std::io::{self, Read, Write};
use std::process::Command;
use std::sync::Mutex;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Manager;

const PIPE: &str = r"\\.\pipe\ezgg-clipper";

fn app_dir() -> PathBuf {
    PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("EZGGClipper")
}
fn settings_path() -> PathBuf {
    app_dir().join("settings.json")
}

/// Must match the defaults in recorder/src/Settings.h
fn default_settings() -> Value {
    let mut v = json!({
        "preset": "high",
        "hotkey": "Alt+F10",
        "markHotkey": "F7",
        "recordHotkey": "F9",
        "discord": { "webhook": "", "message": "" },
        "muteHotkey": "",
        "pttKey": "",
        "bufferSeconds": 60,
        "clipSeconds": 30,
        "maxBufferMB": 2048,
        "outputDir": "",
        "saveSound": true,
        "recordInputs": true,
        "startWithWindows": true,
        "recordMode": "games",
        "captureTarget": "monitor",
        "deadlockAutoClip": false,
        "extraGames": "",
        "detectFullscreen": true,
        "notGames": "",
        "video": {
            "codec": "hevc", "encoder": "auto", "rateControl": "vbr",
            "bitrateKbps": 45000, "maxBitrateKbps": 60000, "quality": 70, "speedQuality": 50,
            "fps": 60, "outputHeight": 0, "keyframeSec": 1, "monitor": 0, "captureCursor": false, "gpuPriority": 7
        },
        "audio": {
            "desktop": true, "mic": true, "bitrateKbps": 160,
            "outputDevice": "", "inputDevice": "", "micMode": "mix",
            "desktopVolume": 100, "micVolume": 100,
            "gameAudioSource": "all", "excludeApp": "spotify.exe",
            "discord": true, "discordVolume": 100,
            "micMono": false, "pushToTalk": false,
            "extraOutputs": []
        },
        "cs2": {
            "autoClipKills": true, "recordMatches": false, "matchCasual": false, "port": 37123, "secondsAfterKill": 3, "preRollSec": 8, "maxClipSec": 60,
            "events": { "kills": true, "multiOnly": false, "deaths": false, "mvps": false,
                        "plants": false, "defuses": true, "roundWins": false }
        },
        "notify": { "clipSaved": true, "recordingStarted": true, "marks": true, "overFullscreen": false, "position": "top-right" },
        "storage": { "limitGB": 0, "deleteAfterDays": 0 },
        "sounds": { "volume": 60, "clipSaved": true, "recording": true, "marks": true, "mute": true },
        "ui": { "confirmDelete": true, "seekSec": 5, "autoUpdate": true, "showInputs": true },
        "subtitles": { "model": "small", "lang": "auto" },
        "replayStorage": "ram",
        "replayDiskDir": "",
        "export": { "render": "auto" },
        "webcam": { "enabled": false, "device": "", "height": 720, "fps": 30 }
    });
    // separate so the json! macro stays under the compiler's recursion limit
    v["streamer"] = json!({
        "enabled": false, "channel": "", "liveClips": true, "command": "!clip", "commandWho": "everyone",
        "chatSpikes": true, "hypeWords": true,
        "words": "W,LUL,LOL,LMAO,KEKW,OMEGALUL,POG,POGGERS,POGCHAMP,CLIP,CLIP IT,HOLY,WTF,NO WAY,INSANE",
        "chatSens": 2, "micSpikes": false, "micSens": 2, "cooldownSec": 30, "delaySec": 6, "clipSec": 30,
        "highlights": true, "highlightMode": "smart", "vodQuality": "source", "highlightCount": 10, "keepRecording": false
    });
    v
}

fn merge(base: &mut Value, over: &Value) {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            for (k, v) in o {
                match b.get_mut(k) {
                    Some(bv) if bv.is_object() && v.is_object() => merge(bv, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, o) => *b = o.clone(),
    }
}

fn pipe_cmd(cmd: &str) -> Result<String, String> {
    let mut last_err = String::new();
    for _ in 0..10 {
        match fs::OpenOptions::new().read(true).write(true).open(PIPE) {
            Ok(mut f) => {
                f.write_all(cmd.as_bytes()).map_err(|e| e.to_string())?;
                let mut out = Vec::new();
                let mut chunk = [0u8; 65536];
                loop {
                    match f.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => out.extend_from_slice(&chunk[..n]),
                        Err(_) => break, // server disconnected = message done
                    }
                }
                return Ok(String::from_utf8_lossy(&out).into_owned());
            }
            Err(e) => {
                last_err = e.to_string();
                // no pipe at all = recorder isn't running: fail right away instead of retrying
                if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(2) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(40)); // pipe busy between clients
            }
        }
    }
    Err(format!("Recorder not running ({last_err})"))
}

fn find_recorder(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = Vec::new();
    if let Ok(r) = app.path().resource_dir() {
        c.push(r.join("ezgg-recorder.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            c.push(d.join("ezgg-recorder.exe"));
        }
    }
    // dev builds: repo/recorder/build/Release
    c.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../recorder/build/Release/ezgg-recorder.exe"),
    );
    c.into_iter().find(|p| p.exists())
}

fn spawn_recorder(app: &tauri::AppHandle) -> Result<(), String> {
    let exe = find_recorder(app).ok_or("ezgg-recorder.exe not found - build the recorder first")?;
    let mut cmd = std::process::Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Write-then-rename, so a crash or a concurrent reader (the recorder reloading settings,
/// the library reading a sidecar) never sees a half-written JSON file.
fn write_atomic(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    let tmp = PathBuf::from(tmp);
    if let Err(e) = fs::write(&tmp, data).and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
fn get_settings() -> Value {
    let mut s = default_settings();
    if let Ok(text) = fs::read_to_string(settings_path()) {
        if let Ok(v) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            merge(&mut s, &v);
        }
    }
    s
}

// pipe calls never run on the UI thread (a slow or missing recorder used to freeze the window)
#[tauri::command]
async fn save_settings(app: tauri::AppHandle, settings: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_settings_blocking(app, settings))
        .await
        .map_err(|e| e.to_string())?
}

// Input-overlay placement is supplied in each export spec and has no effect on live capture.
fn recorder_settings_changed(mut previous: Value, mut next: Value) -> bool {
    for settings in [&mut previous, &mut next] {
        if let Some(ui) = settings.get_mut("ui").and_then(Value::as_object_mut) {
            ui.remove("inputsPos");
        }
    }
    previous != next
}

fn save_settings_blocking(app: tauri::AppHandle, settings: Value) -> Result<(), String> {
    let reload = recorder_settings_changed(get_settings(), settings.clone());
    fs::create_dir_all(app_dir()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    write_atomic(&settings_path(), text.as_bytes()).map_err(|e| e.to_string())?;
    let autostart = settings
        .get("startWithWindows")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    set_autostart(&app, autostart);
    if reload {
        let _ = pipe_cmd("reload"); // recorder restarts its pipeline with the new settings
    }
    Ok(())
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn input_overlay_position_does_not_require_restarting_capture() {
        let previous = json!({"ui": {"showInputs": true}, "video": {"fps": 60}});
        let moved = json!({"ui": {"showInputs": true, "inputsPos": {"x": 0.1}}, "video": {"fps": 60}});
        let changed_fps = json!({"ui": {"showInputs": true, "inputsPos": {"x": 0.1}}, "video": {"fps": 120}});
        assert!(!recorder_settings_changed(previous.clone(), previous.clone()));
        assert!(!recorder_settings_changed(previous.clone(), moved));
        assert!(recorder_settings_changed(previous, changed_fps));
    }
}

#[cfg(windows)]
fn set_autostart(app: &tauri::AppHandle, enable: bool) {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let Ok((key, _)) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
    else {
        return;
    };
    if enable {
        if let Some(exe) = find_recorder(app) {
            let _ = key.set_value("EZGG Game Clipper", &format!("\"{}\"", exe.display()));
        }
    } else {
        let _ = key.delete_value("EZGG Game Clipper");
    }
}
#[cfg(not(windows))]
fn set_autostart(_: &tauri::AppHandle, _: bool) {}

mod studio_worker;
use studio_worker::{StagedExport, StudioExportWorker};

struct StudioExportSession {
    worker: StudioExportWorker,
    output: StagedExport,
    subtitle: Option<StagedExport>,
    cancel_deadline: Option<Instant>,
}

static STUDIO_EXPORT_WORKER: Mutex<Option<StudioExportSession>> = Mutex::new(None);

fn studio_export_command(app: &tauri::AppHandle, mut cmd: String) -> Result<String, String> {
    let starting = cmd.starts_with("export\t");
    let status_request = cmd == "export_status";
    let cancel_request = cmd == "export_cancel";
    if cmd.contains('\n') || cmd.contains('\r') ||
        !(starting || status_request || cancel_request) {
        return Err("Invalid Studio export command".into());
    }
    let mut slot = STUDIO_EXPORT_WORKER.lock().map_err(|e| e.to_string())?;
    if let Some(session) = slot.as_mut() {
        if session.worker.exited().map_err(|e| e.to_string())? {
            *slot = None;
        }
    }
    if slot.is_none() {
        if !starting {
            return Err("The Studio export worker exited. Retry the export.".into());
        }
        let exe = find_recorder(app).ok_or("Build ezgg-recorder.exe before exporting")?;
        let mut spec: Value = serde_json::from_str(&cmd["export\t".len()..])
            .map_err(|_| "Invalid Studio export settings")?;
        let srt = spec.as_object_mut().ok_or("Invalid Studio export settings")?.remove("subtitleSrt");
        let destination = spec["out"].as_str().filter(|s| !s.is_empty())
            .ok_or("Missing Studio export destination")?;
        let output = StagedExport::new(Path::new(destination))
            .map_err(|error| format!("Studio could not prepare the export destination: {error}"))?;
        let subtitle = match srt {
            Some(text) => StagedExport::stage_srt(Path::new(destination), text.as_str().ok_or("Invalid SRT content")?)
                .map_err(|error| format!("Studio could not prepare the SRT: {error}"))?,
            None => None,
        };
        spec["out"] = json!(output.temporary_file());
        cmd = format!("export\t{spec}");
        let mut process = Command::new(exe);
        process.arg("--studio-export-worker");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            process.creation_flags(BELOW_NORMAL_PRIORITY_CLASS | CREATE_NO_WINDOW);
        }
        let worker = StudioExportWorker::spawn(process)
            .map_err(|error| format!("Studio could not start the export worker: {error}"))?;
        *slot = Some(StudioExportSession { worker, output, subtitle, cancel_deadline: None });
    } else if starting {
        return Err("A Studio export worker is already running.".into());
    }

    let session = slot.as_mut().expect("worker started");
    // This limits a command reply, independent of the total render time.
    let timeout = Duration::from_secs(if starting { 30 } else { 5 });
    let reply = session.worker.request(cmd, timeout).and_then(|reply| {
        let value: Value = serde_json::from_str(&reply).map_err(io::Error::other)?;
        let field = if status_request { "running" } else { "ok" };
        let state = value[field].as_bool()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid export response"))?;
        if status_request && !state && value["error"].as_str().is_none() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing export result"));
        }
        Ok((value, state))
    });
    let (reply, grace) = match reply {
        Ok((value, true)) if cancel_request => {
            // Some codec calls can remain stuck even while the control loop still replies.
            session.cancel_deadline.get_or_insert_with(|| Instant::now() + Duration::from_secs(10));
            return Ok(value.to_string());
        }
        Ok((_, true)) if status_request &&
            session.cancel_deadline.is_some_and(|deadline| Instant::now() >= deadline) => (
                Ok(json!({"running": false, "error": "cancelled"})), Duration::ZERO,
            ),
        Ok((value, false)) if starting || status_request => (Ok(value), Duration::from_secs(2)),
        Ok((value, _)) => return Ok(value.to_string()),
        Err(error) => (Err(error), Duration::ZERO),
    };
    session.worker.stop(grace)
        .map_err(|error| format!("Could not stop the Studio export worker: {error}"))?;
    let session = slot.take().expect("worker stopped");
    let mut value = reply.map_err(|error| {
        if error.kind() == io::ErrorKind::TimedOut {
            "The Studio export worker stopped responding and was closed. Retry the export."
        } else {
            "The Studio export worker disconnected or returned an invalid reply. Retry the export."
        }
    })?;
    if status_request && value["error"].as_str() == Some("") {
        let destination = session.output.publish()
            .map_err(|error| format!("Studio could not save the completed export: {error}"))?;
        value["out"] = json!(destination);
        if let Some(subtitle) = &session.subtitle {
            match subtitle.publish() {
                Ok(path) => value["subtitleOut"] = json!(path),
                Err(error) => value["subtitleError"] = json!(error.to_string()),
            }
        }
    }
    Ok(value.to_string())
}

/// Saves a Studio voiceover take (a WAV sent as the raw request body) to <clips folder>\Voiceovers.
#[tauri::command]
async fn save_voiceover(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("no audio received".into());
    };
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" || bytes.len() > 1 << 30 {
        return Err("that isn't a WAV recording".into());
    }
    let name: String = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Voiceover")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || " -_".contains(*c))
        .take(80)
        .collect();
    let name = if name.trim().is_empty() { "Voiceover".to_string() } else { name.trim().to_string() };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let dir = PathBuf::from(output_dir_blocking()).join("Voiceovers");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut path = dir.join(format!("{name}.wav"));
        for n in 2..1000 {
            if !path.exists() {
                break;
            }
            path = dir.join(format!("{name} ({n}).wav"));
        }
        write_atomic(&path, &bytes).map_err(|e| e.to_string())?;
        Ok(path.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn studio_export(app: tauri::AppHandle, cmd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || studio_export_command(&app, cmd))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn recorder(cmd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || pipe_cmd(&cmd))
        .await
        .map_err(|e| e.to_string())?
}

// Use the real window handle so a closed or crashed player cannot leave auto-clipping paused.
#[tauri::command]
async fn clip_player_open(window: tauri::WebviewWindow, open: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let hwnd = if open { window.hwnd().map_err(|e| e.to_string())?.0 as usize } else { 0 };
        tauri::async_runtime::spawn_blocking(move || pipe_cmd(&format!("clip_player\t{hwnd}")))
            .await
            .map_err(|e| e.to_string())??;
    }
    #[cfg(not(windows))]
    let _ = (window, open);
    Ok(())
}

#[tauri::command]
fn start_recorder(app: tauri::AppHandle) -> Result<(), String> {
    spawn_recorder(&app)
}

#[tauri::command]
async fn output_dir() -> String {
    tauri::async_runtime::spawn_blocking(output_dir_blocking).await.unwrap_or_default()
}

fn output_dir_blocking() -> String {
    if let Ok(s) = pipe_cmd("status") {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            if let Some(d) = v.get("outputDir").and_then(|d| d.as_str()) {
                if !d.is_empty() {
                    return d.to_string();
                }
            }
        }
    }
    let s = get_settings();
    if let Some(d) = s.get("outputDir").and_then(|d| d.as_str()) {
        if !d.is_empty() {
            return d.to_string();
        }
    }
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_default())
        .join("Videos")
        .join("EZGG Clips")
        .display()
        .to_string()
}

#[tauri::command]
async fn list_clips(dir: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || scan_clip_folder(Path::new(&dir)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Could not read the clips folder: {e}"))
}

fn scan_clip_folder(base: &Path) -> io::Result<Vec<Value>> {
    let mut out: Vec<Value> = Vec::new();
    // recorded clips live in the folder; exports in its "Exports" subfolder (older exports sit next to the clips)
    for (folder, in_exports) in [(base.to_path_buf(), false), (base.join("Exports"), true)] {
        let entries = match fs::read_dir(folder) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.extension()
                .and_then(|x| x.to_str())
                .map(|x| x.eq_ignore_ascii_case("mp4"))
                != Some(true)
            {
                continue;
            }
            // <clip>_cam.mp4 is the webcam recorded with <clip>.mp4, not a clip of its own
            if p.file_stem().and_then(|s| s.to_str()).map_or(false, |s| s.to_lowercase().ends_with("_cam")) {
                continue;
            }
            let meta = match e.metadata() {
                Ok(m) if m.is_file() => m,
                Ok(_) => continue,
                Err(_) => continue,
            };
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let side_path = p.with_extension("json");
            let side: Value = fs::read_to_string(&side_path)
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(json!({}));
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let exported = in_exports || (!side_path.is_file() && !capture_filename(&stem));
            let thumb = app_dir()
                .join("thumbs")
                .join(format!("{}_{}.jpg", stem, meta.len()));
            let cam = cam_path(&p);
            let webcam = if cam.exists() {
                json!({ "path": cam.display().to_string(),
                        "offset": side.get("webcam").and_then(|w| w.get("offset")).cloned().unwrap_or(json!(0)) })
            } else { Value::Null };
            out.push(json!({
                "thumb": if thumb.exists() { thumb.display().to_string() } else { String::new() },
                "path": p.display().to_string(),
                "name": p.file_stem().and_then(|s| s.to_str()).unwrap_or(""),
                "size": meta.len(),
                "modified": modified,
                "game": side.get("game").cloned().unwrap_or(json!("")),
                "starred": side.get("starred").cloned().unwrap_or(json!(false)),
                "events": side.get("events").cloned().unwrap_or(json!([])),
                "webcam": webcam,
                "exported": exported
            }));
        }
    }
    out.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    Ok(out)
}

// Recover clips whose sidecars were lost or never written. Limit the fallback
// to recorder naming patterns so older Editor exports still go to Exports.
fn capture_filename(stem: &str) -> bool {
    let Some((prefix, rest)) = stem.split_once('_') else { return false };
    if prefix != "EZClip" && prefix != "EZRec" {
        return false;
    }
    let Some(timestamp) = rest.get(..19) else { return false };
    if !timestamp.bytes().enumerate().all(|(i, byte)| match i {
        4 | 7 | 13 | 16 => byte == b'-',
        10 => byte == b'_',
        _ => byte.is_ascii_digit(),
    }) {
        return false;
    }
    let suffix = &rest[19..];
    if suffix.ends_with("_edit") {
        return false;
    }
    suffix.is_empty() || ["_CS2_", "_Stream_", "_Highlight_", "_Twitch_", "_trim_"]
        .iter()
        .any(|tag| suffix.starts_with(*tag))
}

#[cfg(test)]
mod clip_library_tests {
    use super::*;

    #[test]
    fn scan_recovers_recordings_without_metadata_and_keeps_exports_separate() {
        let folder = std::env::temp_dir().join(format!("ezgg-library-{}", std::process::id()));
        fs::create_dir_all(folder.join("Exports")).unwrap();
        let files = [
            ("EZClip_2026-12-03_12-47-13_CS2_cbble_2K.mp4", false),
            ("EZRec_2026-12-03_13-00-00.mp4", false),
            ("EZClip_2026-12-03_12-47-13_CS2_cbble_2K_edit.mp4", true),
            ("Exports/EZClip_2026-12-03_12-47-13.mp4", true),
        ];
        for (name, _) in files {
            fs::write(folder.join(name), []).unwrap();
        }
        fs::write(folder.join("EZRec_2026-12-03_13-00-00_cam.mp4"), []).unwrap();
        let clips = scan_clip_folder(&folder).unwrap();
        fs::remove_dir_all(&folder).unwrap();
        assert_eq!(clips.len(), files.len());
        for (name, exported) in files {
            let file = folder.join(name);
            assert!(clips.iter().any(|c| {
                c["path"].as_str().map(Path::new) == Some(file.as_path()) && c["exported"].as_bool() == Some(exported)
            }), "unexpected classification for {name}");
        }
    }
}

/// <clip>_cam.mp4: the webcam recorded alongside <clip>.mp4
fn cam_path(clip: &std::path::Path) -> PathBuf {
    let stem = clip.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    clip.with_file_name(format!("{stem}_cam.mp4"))
}

#[tauri::command]
fn delete_clip(path: String) -> Result<(), String> {
    if !path.to_lowercase().ends_with(".mp4") {
        return Err("not a clip".into());
    }
    let clip = PathBuf::from(&path);
    // the library thumbnail is keyed by name + size, so look it up before the clip is gone
    let thumb = fs::metadata(&clip).ok().and_then(|m| {
        let stem = clip.file_stem()?.to_str()?.to_string();
        Some(app_dir().join("thumbs").join(format!("{}_{}.jpg", stem, m.len())))
    });
    fs::remove_file(&clip).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(clip.with_extension("json"));
    let _ = fs::remove_file(cam_path(&clip));
    if let Some(t) = thumb { let _ = fs::remove_file(t); }
    Ok(())
}

// ---------------- sharing ----------------
/// Puts the clip file on the clipboard, so Ctrl+V in Discord / Explorer pastes it.
#[tauri::command]
async fn copy_clip(path: String) -> Result<(), String> {
    // PowerShell takes about a second to start: never on the UI thread
    tauri::async_runtime::spawn_blocking(move || copy_clip_blocking(path))
        .await
        .map_err(|e| e.to_string())?
}

fn copy_clip_blocking(path: String) -> Result<(), String> {
    let lit = path.replace('\'', "''");
    let mut cmd = std::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        &format!("Set-Clipboard -LiteralPath '{lit}'"),
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let st = cmd.status().map_err(|e| e.to_string())?;
    if st.success() {
        Ok(())
    } else {
        Err("couldn't copy to the clipboard".into())
    }
}

fn http() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .user_agent("EZGG-Game-Clipper")
        .timeout(Duration::from_secs(180))
        .build()
        .unwrap()
}

/// Posts a clip (or just a message) to a Discord channel webhook.
#[tauri::command]
async fn send_discord(
    webhook: String,
    path: Option<String>,
    message: String,
) -> Result<(), String> {
    if !webhook.starts_with("https://discord.com/api/webhooks/")
        && !webhook.starts_with("https://discordapp.com/api/webhooks/")
    {
        return Err("That doesn't look like a Discord webhook URL".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let payload = json!({ "content": message, "username": "EZGG Clipper" }).to_string();
        let mut form = reqwest::blocking::multipart::Form::new().text("payload_json", payload);
        if let Some(p) = path {
            form = form.file("files[0]", &p).map_err(|e| e.to_string())?;
        }
        let r = http()
            .post(&webhook)
            .multipart(form)
            .send()
            .map_err(|e| e.to_string())?;
        if r.status().is_success() {
            Ok(())
        } else {
            let code = r.status();
            Err(format!(
                "Discord said {code}: {}",
                r.text()
                    .unwrap_or_default()
                    .chars()
                    .take(200)
                    .collect::<String>()
            ))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn temp_file(name: String) -> String {
    std::env::temp_dir().join(name).display().to_string()
}

// ---------------- updates (GitHub Releases) ----------------
const RELEASES: &str = "https://api.github.com/repos/TheMishez/EZGG-GameClipper/releases/latest";

fn ver(v: &str) -> Vec<u64> {
    v.trim_start_matches('v')
        .split('.')
        .map(|x| x.parse().unwrap_or(0))
        .collect()
}

#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let r: Value = http()
            .get(RELEASES)
            .send()
            .map_err(|e| e.to_string())?
            .json()
            .map_err(|e| e.to_string())?;
        let tag = r["tag_name"].as_str().unwrap_or("").to_string();
        let url = r["assets"]
            .as_array()
            .and_then(|a| {
                a.iter().find(|x| {
                    x["name"]
                        .as_str()
                        .map(|n| n.ends_with(".exe"))
                        .unwrap_or(false)
                })
            })
            .and_then(|x| x["browser_download_url"].as_str())
            .unwrap_or("")
            .to_string();
        Ok(json!({
            "current": current,
            "latest": tag.trim_start_matches('v'),
            "newer": !tag.is_empty() && !url.is_empty() && ver(&tag) > ver(&current),
            "notes": r["body"].as_str().unwrap_or(""),
            "url": url
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Downloads the new installer and runs it (it closes the recorder, installs, restarts it).
#[tauri::command]
async fn install_update(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !url
        .to_lowercase()
        .starts_with("https://github.com/themishez/ezgg-gameclipper/releases/download/")
    {
        return Err("unexpected download location".into());
    }
    let dest = std::env::temp_dir().join("EZGG-Game-Clipper-Setup.exe");
    let d2 = dest.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // streamed with a per-read stall timeout (no cap on the total time, so a slow connection
        // still finishes), checked, and only then put where it will be run
        let client = reqwest::blocking::Client::builder()
            .user_agent("EZGG-Game-Clipper")
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| e.to_string())?;
        let mut resp = client.get(&url).send().map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("download failed ({})", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let part = d2.with_extension("exe.part");
        let res = (|| -> Result<(), String> {
            let mut f = fs::File::create(&part).map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; 1 << 20];
            let mut done: u64 = 0;
            let mut head = [0u8; 2];
            loop {
                let k = resp.read(&mut buf).map_err(|e| e.to_string())?;
                if k == 0 {
                    break;
                }
                if done == 0 && k >= 2 {
                    head.copy_from_slice(&buf[..2]);
                }
                f.write_all(&buf[..k]).map_err(|e| e.to_string())?;
                done += k as u64;
            }
            f.sync_all().map_err(|e| e.to_string())?;
            if total > 0 && done != total {
                return Err("the download was cut off, try again".into());
            }
            if &head != b"MZ" {
                return Err("the download isn't an installer, try again later".into());
            }
            Ok(())
        })();
        if let Err(e) = res {
            let _ = fs::remove_file(&part);
            return Err(e);
        }
        fs::rename(&part, &d2).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    std::process::Command::new(&dest)
        .spawn()
        .map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Whole-match recordings: <clips folder>\Matches\*.mp4 + .json summary
#[tauri::command]
async fn list_matches(dir: String) -> Vec<Value> {
    // every sidecar is read in full (long matches carry MBs of inputs): off the UI thread
    tauri::async_runtime::spawn_blocking(move || list_matches_blocking(dir)).await.unwrap_or_default()
}

fn list_matches_blocking(dir: String) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mdir = PathBuf::from(&dir).join("Matches");
    if let Ok(rd) = fs::read_dir(&mdir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let video = p.with_extension("mp4");
            if !video.exists() {
                continue;
            }
            let Ok(text) = fs::read_to_string(&p) else {
                continue;
            };
            let Ok(mut v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if v.get("type").and_then(|t| t.as_str()) != Some("match") {
                continue;
            }
            // inputs can be big for long matches: loaded on demand with clip_inputs
            if let Some(o) = v.as_object_mut() {
                o.remove("inputs");
            }
            v["path"] = json!(video.display().to_string());
            v["name"] = json!(video.file_stem().and_then(|s| s.to_str()).unwrap_or(""));
            v["size"] = json!(fs::metadata(&video).map(|m| m.len()).unwrap_or(0));
            out.push(v);
        }
    }
    out.sort_by(|a, b| b["recordedAt"].as_i64().cmp(&a["recordedAt"].as_i64()));
    out
}

/// Starred clips are never removed by storage cleanup.
#[tauri::command]
fn star_clip(path: String, starred: bool) -> Result<(), String> {
    let js = PathBuf::from(&path).with_extension("json");
    let mut v: Value = fs::read_to_string(&js)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(json!({}));
    v["starred"] = json!(starred);
    let text = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    write_atomic(&js, text.as_bytes()).map_err(|e| e.to_string())
}

/// Key/mouse timeline saved next to a clip (for the input overlay), or null
#[tauri::command]
async fn clip_inputs(path: String) -> Value {
    tauri::async_runtime::spawn_blocking(move || clip_inputs_blocking(path)).await.unwrap_or(Value::Null)
}

fn clip_inputs_blocking(path: String) -> Value {
    fs::read_to_string(PathBuf::from(path).with_extension("json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("inputs").cloned())
        .unwrap_or(Value::Null)
}

/// Speech models for offline subtitles (whisper.cpp ggml files from Hugging Face)
const WHISPER_MODELS: &[(&str, &str, u64)] = &[
    ("base", "Fast", 148),
    ("small", "Balanced", 488),
    ("large-v3-turbo-q5_0", "Best", 574),
];
fn models_dir() -> PathBuf {
    app_dir().join("models")
}
static DL: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Value>>> = std::sync::OnceLock::new();
fn dl_state() -> &'static std::sync::Mutex<std::collections::HashMap<String, Value>> {
    DL.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}
#[tauri::command]
fn whisper_models() -> Vec<Value> {
    WHISPER_MODELS
        .iter()
        .map(|(name, label, mb)| {
            let p = models_dir().join(format!("ggml-{name}.bin"));
            let bytes = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            let dl = dl_state().lock().unwrap().get(*name).cloned().unwrap_or(Value::Null);
            serde_json::json!({ "name": name, "label": label, "sizeMB": mb, "present": bytes > 1_000_000, "download": dl })
        })
        .collect()
}
#[tauri::command]
async fn download_model(name: String) -> Result<(), String> {
    if !WHISPER_MODELS.iter().any(|(n, _, _)| *n == name) {
        return Err("unknown model".into());
    }
    {
        let mut st = dl_state().lock().unwrap();
        if st.get(&name).and_then(|v| v.get("running")).and_then(|v| v.as_bool()) == Some(true) {
            return Ok(());
        }
        st.insert(name.clone(), serde_json::json!({ "running": true, "done": 0, "total": 0 }));
    }
    let n2 = name.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let res = (|| -> Result<(), String> {
            fs::create_dir_all(models_dir()).map_err(|e| e.to_string())?;
            let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{n2}.bin");
            let client = reqwest::blocking::Client::builder()
                .user_agent("EZGG-Game-Clipper")
                .connect_timeout(Duration::from_secs(20))
                .build()
                .map_err(|e| e.to_string())?;
            let mut resp = client.get(&url).send().map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("download failed ({})", resp.status()));
            }
            let total = resp.content_length().unwrap_or(0);
            let part = models_dir().join(format!("ggml-{n2}.bin.part"));
            let mut f = fs::File::create(&part).map_err(|e| e.to_string())?;
            let mut buf = vec![0u8; 1 << 20];
            let mut done: u64 = 0;
            loop {
                let k = resp.read(&mut buf).map_err(|e| e.to_string())?;
                if k == 0 {
                    break;
                }
                f.write_all(&buf[..k]).map_err(|e| e.to_string())?;
                done += k as u64;
                dl_state().lock().unwrap().insert(n2.clone(), serde_json::json!({ "running": true, "done": done, "total": total }));
            }
            drop(f);
            if total > 0 && done < total {
                return Err("download was cut off".into());
            }
            fs::rename(&part, models_dir().join(format!("ggml-{n2}.bin"))).map_err(|e| e.to_string())?;
            Ok(())
        })();
        let v = match res {
            Ok(()) => serde_json::json!({ "running": false, "finished": true }),
            Err(e) => serde_json::json!({ "running": false, "error": e }),
        };
        dl_state().lock().unwrap().insert(n2, v);
    });
    Ok(())
}
#[tauri::command]
fn delete_model(name: String) -> Result<(), String> {
    if !WHISPER_MODELS.iter().any(|(n, _, _)| *n == name) {
        return Err("unknown model".into());
    }
    fs::remove_file(models_dir().join(format!("ggml-{name}.bin"))).map_err(|e| e.to_string())
}

/// Studio: pick a music / media file
#[tauri::command]
async fn pick_media(kind: String) -> Option<String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            if kind == "folder" {
                return rfd::FileDialog::new().pick_folder().map(|p| p.to_string_lossy().into_owned());
            }
            let mut d = rfd::FileDialog::new();
            d = if kind == "audio" {
                d.add_filter("Audio", &["mp3", "m4a", "aac", "wav", "wma", "flac", "mp4"])
            } else if kind == "image" {
                d.add_filter("Images", &["png", "jpg", "jpeg", "bmp", "gif", "webp"])
            } else {
                d.add_filter("Video", &["mp4", "mov", "mkv", "m4v"])
            };
            d.pick_file().map(|p| p.to_string_lossy().into_owned())
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(windows))]
    {
        let _ = kind;
        None
    }
}

/// Studio projects live in %APPDATA%\EZGGClipper\projects\<name>.json
fn projects_dir() -> PathBuf {
    app_dir().join("projects")
}
fn safe_name(n: &str) -> String {
    let s: String = n
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    if s.trim().is_empty() { "Untitled".into() } else { s.trim().to_string() }
}
#[tauri::command]
fn studio_save(name: String, project: Value) -> Result<(), String> {
    fs::create_dir_all(projects_dir()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(&project).map_err(|e| e.to_string())?;
    let target = projects_dir().join(safe_name(&name) + ".json");
    let stamp = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temp = target.with_extension(format!("json.tmp-{}-{stamp}", std::process::id()));
    let backup = target.with_extension("json.bak");

    // Write the complete new project before touching the last known-good copy.
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)
        .map_err(|e| format!("Couldn't create project save file: {e}"))?;
    if let Err(e) = file.write_all(text.as_bytes()).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Couldn't write project save file: {e}"));
    }
    drop(file);

    let had_previous = target.exists();
    if had_previous {
        let _ = fs::remove_file(&backup);
        if let Err(e) = fs::rename(&target, &backup) {
            let _ = fs::remove_file(&temp);
            return Err(format!("Couldn't protect the previous project save: {e}"));
        }
    }
    if let Err(e) = fs::rename(&temp, &target) {
        if had_previous { let _ = fs::rename(&backup, &target); }
        let _ = fs::remove_file(&temp);
        return Err(format!("Couldn't finish project save: {e}"));
    }
    if had_previous { let _ = fs::remove_file(&backup); }
    Ok(())
}
#[tauri::command]
fn studio_load(name: String) -> Value {
    let target = projects_dir().join(safe_name(&name) + ".json");
    let backup = target.with_extension("json.bak");
    // Recover the previous complete save if the app was interrupted during replacement.
    fs::read_to_string(&target).ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .or_else(|| fs::read_to_string(&backup).ok().and_then(|t| serde_json::from_str(&t).ok()))
        .unwrap_or(Value::Null)
}
#[tauri::command]
fn studio_list() -> Vec<Value> {
    // Remove abandoned atomic-save temp files left by crashes, but leave recent files
    // alone so an in-progress save is never interrupted by the Projects page.
    if let Ok(rd) = fs::read_dir(projects_dir()) {
        for entry in rd.flatten() {
            let file = entry.file_name().to_string_lossy().into_owned();
            if file.contains(".json.tmp-") {
                let stale = entry.metadata().and_then(|m| m.modified()).ok()
                    .and_then(|t| t.elapsed().ok()).map_or(false, |age| age.as_secs() > 24 * 60 * 60);
                if stale { let _ = fs::remove_file(entry.path()); }
            }
        }
    }
    let mut v: Vec<(std::time::SystemTime, String)> = fs::read_dir(projects_dir())
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let file = e.file_name().to_string_lossy().into_owned();
                    // Include backup-only projects left behind if the app was interrupted
                    // between moving the old save aside and installing the new save.
                    let name = file.strip_suffix(".json.bak")
                        .or_else(|| file.strip_suffix(".json"))?
                        .to_string();
                    let m = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                    Some((m, name))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    // The newest normal or backup file determines the listed modification time.
    let mut seen = std::collections::HashSet::new();
    v.retain(|(_, name)| seen.insert(name.clone()));
    v.into_iter()
        .map(|(m, n)| {
            let secs = m.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            // a short summary for the Projects page (first clip for the thumbnail, length, shape)
            // If the main file is missing or damaged, build the summary from the recoverable backup.
            let backup = projects_dir().join(format!("{n}.json.bak"));
            let pj: Value = fs::read_to_string(projects_dir().join(format!("{n}.json"))).ok()
                .or_else(|| fs::read_to_string(&backup).ok())
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(Value::Null);
            let clips = pj.get("clips").and_then(|c| c.as_array()).cloned().unwrap_or_default();
            let mut dur = 0.0;
            for c in &clips {
                let f = |k: &str, d: f64| c.get(k).and_then(|x| x.as_f64()).unwrap_or(d);
                let fr = f("freeze", 0.0);
                dur += if fr > 0.0 { fr } else { (f("out", 0.0) - f("in", 0.0)).max(0.0) / f("speed", 1.0).max(0.01) };
            }
            serde_json::json!({
                "name": n, "modified": secs,
                "clips": clips.len(),
                "titles": pj.get("titles").and_then(|x| x.as_array()).map_or(0, |a| a.len()),
                "music": pj.get("music").and_then(|x| x.as_array()).map_or(0, |a| a.len()),
                "duration": dur,
                "canvas": pj.get("canvas").cloned().unwrap_or(Value::Null),
                "first": clips.first().and_then(|c| c.get("src")).cloned().unwrap_or(Value::Null),
            })
        })
        .collect()
}
#[tauri::command]
fn studio_delete(name: String) -> Result<(), String> {
    let target = projects_dir().join(safe_name(&name) + ".json");
    let backup = target.with_extension("json.bak");
    let mut removed = false;
    if target.exists() {
        fs::remove_file(&target).map_err(|e| e.to_string())?;
        removed = true;
    }
    if backup.exists() {
        fs::remove_file(&backup).map_err(|e| e.to_string())?;
        removed = true;
    }
    if !removed {
        return Err("Studio project not found".into());
    }
    Ok(())
}

/// Studio templates (intro / outro / a look to reuse) live in %APPDATA%\EZGGClipper\templates\<name>.json
fn templates_dir() -> PathBuf {
    app_dir().join("templates")
}
#[tauri::command]
fn template_save(name: String, template: Value) -> Result<(), String> {
    fs::create_dir_all(templates_dir()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(&template).map_err(|e| e.to_string())?;
    fs::write(templates_dir().join(safe_name(&name) + ".json"), text).map_err(|e| e.to_string())
}
#[tauri::command]
fn template_list() -> Vec<Value> {
    let mut v: Vec<(std::time::SystemTime, String, Value)> = fs::read_dir(templates_dir())
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().extension().map_or(false, |x| x == "json"))
                .filter_map(|e| {
                    let m = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                    let data: Value = serde_json::from_str(&fs::read_to_string(e.path()).ok()?).ok()?;
                    Some((m, e.path().file_stem().unwrap_or_default().to_string_lossy().into_owned(), data))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v.into_iter()
        .map(|(m, n, data)| {
            let secs = m.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            serde_json::json!({ "name": n, "modified": secs, "data": data })
        })
        .collect()
}
#[tauri::command]
fn template_delete(name: String) -> Result<(), String> {
    fs::remove_file(templates_dir().join(safe_name(&name) + ".json")).map_err(|e| e.to_string())
}

/// true if the recorder was quit on purpose from its tray menu
#[tauri::command]
fn user_quit() -> bool {
    app_dir().join("user_quit").exists()
}

#[tauri::command]
fn read_log() -> String {
    let mut t =
        fs::read_to_string(app_dir().join("recorder.log")).unwrap_or_else(|_| "No log yet.".into());
    // after a crash/restart, the previous run's last lines explain what happened
    if let Ok(prev) = fs::read_to_string(app_dir().join("recorder.prev.log")) {
        let tail: Vec<&str> = prev.lines().collect();
        t = format!(
            "--- previous run ---\n{}\n--- this run ---\n{}",
            tail[tail.len().saturating_sub(60)..].join("\n"),
            t
        );
    }
    let lines: Vec<&str> = t.lines().collect();
    lines[lines.len().saturating_sub(400)..].join("\n")
}

/// Packs the logs, crash dumps and settings (webhook removed) into one zip in Downloads and shows it in Explorer.
#[tauri::command]
async fn export_logs(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        let home = PathBuf::from(std::env::var("USERPROFILE").unwrap_or_default());
        let mut dir = home.join("Downloads");
        if !dir.is_dir() { dir = home.join("Desktop"); }
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let out = dir.join(format!("EZGG-Clipper-logs-{stamp}.zip"));
        let f = fs::File::create(&out).map_err(|e| format!("Couldn't create the zip: {e}"))?;
        let mut z = zip::ZipWriter::new(f);
        let opt = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let mut added = 0;
        if let Ok(rd) = fs::read_dir(app_dir()) {
            for e in rd.flatten() {
                let p = e.path();
                let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
                let lower = name.to_lowercase();
                if !(lower.ends_with(".log") || lower.ends_with(".dmp") || lower.ends_with(".txt")) { continue; }
                if let Ok(bytes) = fs::read(&p) {
                    if bytes.len() > 200 * 1024 * 1024 { continue; }
                    z.start_file(name, opt).map_err(|e| e.to_string())?;
                    z.write_all(&bytes).map_err(|e| e.to_string())?;
                    added += 1;
                }
            }
        }
        // settings, minus anything private
        if let Ok(t) = fs::read_to_string(settings_path()) {
            if let Ok(mut v) = serde_json::from_str::<Value>(t.trim_start_matches('\u{feff}')) {
                if let Some(d) = v.get_mut("discord").and_then(|d| d.as_object_mut()) {
                    if d.contains_key("webhook") { d.insert("webhook".into(), Value::String("(removed)".into())); }
                }
                z.start_file("settings.json", opt).map_err(|e| e.to_string())?;
                z.write_all(serde_json::to_string_pretty(&v).unwrap_or_default().as_bytes()).map_err(|e| e.to_string())?;
            }
        }
        let info = format!(
            "EZGG Game Clipper {}\nOS: {} {}\nRecorder running: {}\n",
            app.package_info().version,
            std::env::consts::OS,
            std::env::var("OS").unwrap_or_default(),
            pipe_cmd("status").is_ok()
        );
        z.start_file("info.txt", opt).map_err(|e| e.to_string())?;
        z.write_all(info.as_bytes()).map_err(|e| e.to_string())?;
        z.finish().map_err(|e| e.to_string())?;
        if added == 0 { return Err("No logs found yet.".into()); }
        let _ = std::process::Command::new("explorer").arg(format!("/select,{}", out.display())).spawn();
        Ok(out.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// WebView2's own low-memory mode: on while the window is minimized (the browser engine trims its caches and
/// hands memory back to Windows), off again when the window comes back.
#[tauri::command]
fn low_memory(app: tauri::AppHandle, on: bool) {
    #[cfg(windows)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows::core::Interface;
            if let Ok(core) = wv.controller().CoreWebView2() {
                if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
                    let _ = c19.SetMemoryUsageTargetLevel(if on {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    });
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = (app, on);
}

/// The Studio's voiceover records from the mic through the web view. Without this, WebView2 pops its own small
/// "use your microphone?" bubble in the window corner; if that's missed or closed, the request never answers.
/// It's the app's own page asking, so allow it here (Windows' own microphone privacy switch still applies).
fn allow_microphone(app: &tauri::AppHandle) {
    #[cfg(windows)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.with_webview(|wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            };
            use webview2_com::PermissionRequestedEventHandler;
            if let Ok(core) = wv.controller().CoreWebView2() {
                let mut token = Default::default();
                let _ = core.add_PermissionRequested(
                    &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        args.PermissionKind(&mut kind)?;
                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                            args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                );
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

#[tauri::command]
fn open_path(path: String) {
    let _ = std::process::Command::new("explorer").arg(path).spawn();
}

#[tauri::command]
fn reset_settings() -> Result<(), String> {
    let _ = fs::remove_file(settings_path());
    let _ = pipe_cmd("reload");
    Ok(())
}

#[tauri::command]
fn rename_clip(path: String, name: String) -> Result<String, String> {
    let clean: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_end_matches('.').to_string();
    if clean.is_empty() {
        return Err("enter a name".into());
    }
    let p = PathBuf::from(&path);
    let np = p.with_file_name(format!("{clean}.mp4"));
    if np.exists() {
        return Err("a clip with that name already exists".into());
    }
    fs::rename(&p, &np).map_err(|e| e.to_string())?;
    let _ = fs::rename(p.with_extension("json"), np.with_extension("json"));
    let _ = fs::rename(cam_path(&p), cam_path(&np));
    // carry the library thumbnail over instead of orphaning it and re-decoding the clip
    if let (Ok(m), Some(old), Some(new)) = (
        fs::metadata(&np),
        p.file_stem().and_then(|s| s.to_str()),
        np.file_stem().and_then(|s| s.to_str()),
    ) {
        let t = app_dir().join("thumbs");
        let _ = fs::rename(t.join(format!("{old}_{}.jpg", m.len())), t.join(format!("{new}_{}.jpg", m.len())));
    }
    Ok(np.display().to_string())
}

#[tauri::command]
fn show_in_folder(path: String) {
    let _ = std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn();
}

/// Where CS2's integration file goes (None = Steam or CS2 not found).
#[cfg(windows)]
fn cs2_cfg_file() -> Option<PathBuf> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let steam: String = RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Valve\Steam").and_then(|k| k.get_value("SteamPath")).ok()?;
    let steam = PathBuf::from(steam);
    let mut libs = vec![steam.clone()];
    if let Ok(vdf) = fs::read_to_string(steam.join("steamapps").join("libraryfolders.vdf")) {
        for line in vdf.lines() {
            let l = line.trim();
            if l.starts_with("\"path\"") {
                let parts: Vec<&str> = l.split('"').collect();
                if parts.len() >= 4 { libs.push(PathBuf::from(parts[3].replace("\\\\", "\\"))); }
            }
        }
    }
    libs.into_iter()
        .map(|lib| lib.join(r"steamapps\common\Counter-Strike Global Offensive\game\csgo\cfg"))
        .find(|d| d.exists())
        .map(|d| d.join("gamestate_integration_ezgg.cfg"))
}
#[cfg(not(windows))]
fn cs2_cfg_file() -> Option<PathBuf> { None }

/// For the Matches setup card: is CS2 installed, is our file there (with this port), is CS2 running right now?
#[tauri::command]
async fn cs2_status(port: u16) -> Value {
    // runs tasklist: keep it off the window's main thread
    tauri::async_runtime::spawn_blocking(move || cs2_status_blocking(port))
        .await
        .unwrap_or_else(|_| json!({ "found": false, "installed": false, "portOk": false, "running": false }))
}

fn cs2_status_blocking(port: u16) -> Value {
    let f = cs2_cfg_file();
    let text = f.as_ref().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
    let mut running = false;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(o) = std::process::Command::new("tasklist").args(["/FI", "IMAGENAME eq cs2.exe", "/NH"]).creation_flags(0x0800_0000).output() {
            running = String::from_utf8_lossy(&o.stdout).to_lowercase().contains("cs2.exe");
        }
    }
    json!({
        "found": f.is_some(),
        "installed": !text.is_empty(),
        "portOk": text.contains(&format!("127.0.0.1:{port}")),
        "running": running,
    })
}

/// Writes CS2's Game State Integration config so CS2 tells us about your kills.
#[tauri::command]
fn install_cs2(port: u16) -> Result<String, String> {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let steam: String = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Valve\Steam")
            .and_then(|k| k.get_value("SteamPath"))
            .map_err(|_| "Steam not found")?;
        let steam = PathBuf::from(steam);
        let mut libs = vec![steam.clone()];
        if let Ok(vdf) = fs::read_to_string(steam.join("steamapps").join("libraryfolders.vdf")) {
            for line in vdf.lines() {
                let l = line.trim();
                if l.starts_with("\"path\"") {
                    let parts: Vec<&str> = l.split('"').collect();
                    if parts.len() >= 4 {
                        libs.push(PathBuf::from(parts[3].replace("\\\\", "\\")));
                    }
                }
            }
        }
        let cfg = format!(
            "\"EZGG Game Clipper\"\n{{\n  \"uri\" \"http://127.0.0.1:{port}\"\n  \"timeout\" \"1.0\"\n  \"buffer\" \"0.0\"\n  \"throttle\" \"0.1\"\n  \"heartbeat\" \"10.0\"\n  \"data\"\n  {{\n    \"provider\" \"1\"\n    \"map\" \"1\"\n    \"player_id\" \"1\"\n    \"player_state\" \"1\"\n    \"player_match_stats\" \"1\"\n    \"round\" \"1\"\n  }}\n}}\n"
        );
        let f = cs2_cfg_file().ok_or("CS2 install folder not found")?;
        let _ = libs;
        fs::write(&f, cfg).map_err(|e| e.to_string())?;
        Ok(f.display().to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = port;
        Err("Windows only".into())
    }
}

fn main() {
    tauri::Builder::default()
        // only one copy of the app: opening it again just brings the open window to the front
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        // keep the window on one screen: if it's bigger than the monitor it lands on, shrink it to fit
        .on_window_event(|w, ev| {
            if let tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. } = ev {
                // check a moment later: while maximizing, Windows reports the move before the window counts as maximized
                let w = w.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    if w.is_maximized().unwrap_or(true) || w.is_minimized().unwrap_or(true) || w.is_fullscreen().unwrap_or(true) { return; }
                    if let (Ok(Some(m)), Ok(size)) = (w.current_monitor(), w.outer_size()) {
                        let area = m.work_area();
                        let (mw, mh) = (area.size.width, area.size.height);
                        // a little bigger is normal (invisible window borders); only fix windows that really don't fit
                        if size.width > mw + 60 || size.height > mh + 60 {
                            let nw = size.width.min(mw * 9 / 10);
                            let nh = size.height.min(mh * 9 / 10);
                            let _ = w.set_size(tauri::PhysicalSize::new(nw, nh));
                            let _ = w.set_position(tauri::PhysicalPosition::new(
                                area.position.x + ((mw - nw) / 2) as i32,
                                area.position.y + ((mh - nh) / 2) as i32,
                            ));
                        }
                    }
                });
            }
        })
        .setup(|app| {
            // make sure the recorder is running whenever the UI opens
            if pipe_cmd("status").is_err() {
                let _ = spawn_recorder(app.handle());
            }
            allow_microphone(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            export_logs,
            low_memory,
            get_settings,
            save_settings,
            recorder,
            clip_player_open,
            studio_export,
            save_voiceover,
            start_recorder,
            output_dir,
            list_clips,
            delete_clip,
            rename_clip,
            show_in_folder,
            install_cs2,
            cs2_status,
            star_clip,
            pick_media,
            whisper_models,
            download_model,
            delete_model,
            studio_save,
            studio_load,
            studio_list,
            studio_delete,
            template_save,
            template_list,
            template_delete,
            read_log,
            open_path,
            reset_settings,
            list_matches,
            copy_clip,
            send_discord,
            temp_file,
            check_update,
            install_update,
            app_version,
            user_quit,
            clip_inputs
        ])
        .run(tauri::generate_context!())
        .expect("error while running EZGG Game Clipper");
}
