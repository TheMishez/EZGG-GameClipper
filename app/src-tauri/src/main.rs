// EZGG Game Clipper - UI shell.
// The UI is optional: recording happens in ezgg-recorder.exe, so this window
// can be closed while you play and costs nothing.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::{Duration, UNIX_EPOCH};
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
    json!({
        "preset": "high",
        "hotkey": "Alt+F10",
        "markHotkey": "F7",
        "muteHotkey": "",
        "pttKey": "",
        "bufferSeconds": 60,
        "clipSeconds": 30,
        "maxBufferMB": 2048,
        "outputDir": "",
        "saveSound": true,
        "startWithWindows": true,
        "recordMode": "games",
        "captureTarget": "monitor",
        "extraGames": "",
        "detectFullscreen": true,
        "video": {
            "codec": "hevc", "encoder": "auto", "rateControl": "vbr",
            "bitrateKbps": 45000, "maxBitrateKbps": 60000, "quality": 70, "speedQuality": 50,
            "fps": 60, "outputHeight": 0, "keyframeSec": 1, "monitor": 0, "captureCursor": false
        },
        "audio": {
            "desktop": true, "mic": false, "bitrateKbps": 160,
            "outputDevice": "", "inputDevice": "", "micMode": "mix",
            "desktopVolume": 100, "micVolume": 100,
            "gameAudioSource": "all", "excludeApp": "spotify.exe",
            "discord": true, "discordVolume": 100,
            "micMono": false, "pushToTalk": false,
            "extraOutputs": []
        },
        "cs2": {
            "autoClipKills": true, "recordMatches": true, "matchCasual": false, "port": 37123, "secondsAfterKill": 3, "preRollSec": 8, "maxClipSec": 60,
            "events": { "kills": true, "multiOnly": false, "deaths": false, "mvps": false,
                        "plants": false, "defuses": true, "roundWins": false }
        },
        "notify": { "clipSaved": true, "recordingStarted": true, "marks": true, "position": "top-right" },
        "storage": { "limitGB": 0, "deleteAfterDays": 0 },
        "sounds": { "volume": 60, "clipSaved": true, "recording": true, "marks": true, "mute": true },
        "ui": { "confirmDelete": true, "seekSec": 5 }
    })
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

#[tauri::command]
fn save_settings(app: tauri::AppHandle, settings: Value) -> Result<(), String> {
    fs::create_dir_all(app_dir()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(settings_path(), text).map_err(|e| e.to_string())?;
    let autostart = settings
        .get("startWithWindows")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    set_autostart(&app, autostart);
    let _ = pipe_cmd("reload"); // recorder restarts its pipeline with the new settings
    Ok(())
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

#[tauri::command]
fn recorder(cmd: String) -> Result<String, String> {
    pipe_cmd(&cmd)
}

#[tauri::command]
fn start_recorder(app: tauri::AppHandle) -> Result<(), String> {
    spawn_recorder(&app)
}

#[tauri::command]
fn output_dir() -> String {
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
fn list_clips(dir: String) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension()
                .and_then(|x| x.to_str())
                .map(|x| x.eq_ignore_ascii_case("mp4"))
                != Some(true)
            {
                continue;
            }
            let meta = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let side: Value = fs::read_to_string(p.with_extension("json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(json!({}));
            out.push(json!({
                "path": p.display().to_string(),
                "name": p.file_stem().and_then(|s| s.to_str()).unwrap_or(""),
                "size": meta.len(),
                "modified": modified,
                "game": side.get("game").cloned().unwrap_or(json!("")),
                "starred": side.get("starred").cloned().unwrap_or(json!(false)),
                "events": side.get("events").cloned().unwrap_or(json!([]))
            }));
        }
    }
    out.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    out
}

#[tauri::command]
fn delete_clip(path: String) -> Result<(), String> {
    if !path.to_lowercase().ends_with(".mp4") {
        return Err("not a clip".into());
    }
    let _ = fs::remove_file(PathBuf::from(&path).with_extension("json"));
    fs::remove_file(path).map_err(|e| e.to_string())
}

/// Whole-match recordings: <clips folder>\Matches\*.mp4 + .json summary
#[tauri::command]
fn list_matches(dir: String) -> Vec<Value> {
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
    fs::write(js, serde_json::to_string_pretty(&v).unwrap()).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_log() -> String {
    let t =
        fs::read_to_string(app_dir().join("recorder.log")).unwrap_or_else(|_| "No log yet.".into());
    let lines: Vec<&str> = t.lines().collect();
    lines[lines.len().saturating_sub(400)..].join("\n")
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
    let p = PathBuf::from(&path);
    let np = p.with_file_name(format!("{}.mp4", clean.trim()));
    if np.exists() {
        return Err("a clip with that name already exists".into());
    }
    fs::rename(&p, &np).map_err(|e| e.to_string())?;
    let _ = fs::rename(p.with_extension("json"), np.with_extension("json"));
    Ok(np.display().to_string())
}

#[tauri::command]
fn show_in_folder(path: String) {
    let _ = std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn();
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
        for lib in libs {
            let dir = lib.join(r"steamapps\common\Counter-Strike Global Offensive\game\csgo\cfg");
            if dir.exists() {
                let f = dir.join("gamestate_integration_ezgg.cfg");
                fs::write(&f, cfg).map_err(|e| e.to_string())?;
                return Ok(f.display().to_string());
            }
        }
        Err("CS2 install folder not found".into())
    }
    #[cfg(not(windows))]
    {
        let _ = port;
        Err("Windows only".into())
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // make sure the recorder is running whenever the UI opens
            if pipe_cmd("status").is_err() {
                let _ = spawn_recorder(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            recorder,
            start_recorder,
            output_dir,
            list_clips,
            delete_clip,
            rename_clip,
            show_in_folder,
            install_cs2,
            star_clip,
            read_log,
            open_path,
            reset_settings,
            list_matches
        ])
        .run(tauri::generate_context!())
        .expect("error while running EZGG Game Clipper");
}
