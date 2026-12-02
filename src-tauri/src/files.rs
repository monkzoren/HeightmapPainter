//! Opening and writing files the user chose. The front end can only read a
//! path that came out of an Open dialog, and only write a path that came out
//! of a Save dialog or lies directly inside a folder picked for exports.

use serde::Deserialize;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::library::write_atomic;

#[derive(Default)]
pub struct FileState {
    readable: Mutex<Vec<PathBuf>>,
    writable: Mutex<Vec<PathBuf>>,
    export_dirs: Mutex<Vec<PathBuf>>,
}

#[derive(Deserialize)]
pub struct Filter {
    name: String,
    extensions: Vec<String>,
}

#[tauri::command]
pub async fn open_file_dialog(app: AppHandle, state: State<'_, FileState>, filters: Vec<Filter>) -> Result<Option<String>, String> {
    let mut d = app.dialog().file();
    for f in &filters {
        let exts: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        d = d.add_filter(&f.name, &exts);
    }
    let Some(fp) = d.blocking_pick_file() else { return Ok(None) };
    let p = fp.into_path().map_err(|e| e.to_string())?;
    state.readable.lock().unwrap().push(p.clone());
    Ok(Some(p.to_string_lossy().into()))
}

#[tauri::command]
pub async fn read_picked_file(state: State<'_, FileState>, path: String) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    if !state.readable.lock().unwrap().contains(&p) {
        return Err("path not approved".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || fs::read(p)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn save_file_dialog(app: AppHandle, state: State<'_, FileState>, default_name: String, filters: Vec<Filter>) -> Result<Option<String>, String> {
    let mut d = app.dialog().file().set_file_name(&default_name);
    for f in &filters {
        let exts: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
        d = d.add_filter(&f.name, &exts);
    }
    let Some(fp) = d.blocking_save_file() else { return Ok(None) };
    let p = fp.into_path().map_err(|e| e.to_string())?;
    state.writable.lock().unwrap().push(p.clone());
    Ok(Some(p.to_string_lossy().into()))
}

#[tauri::command]
pub async fn pick_export_folder(app: AppHandle, state: State<'_, FileState>) -> Result<Option<String>, String> {
    let Some(fp) = app.dialog().file().blocking_pick_folder() else { return Ok(None) };
    let p = fp.into_path().map_err(|e| e.to_string())?;
    state.export_dirs.lock().unwrap().push(p.clone());
    Ok(Some(p.to_string_lossy().into()))
}

/// Body: raw file bytes. Header: x-path (percent-encoded).
#[tauri::command]
pub async fn write_file(state: State<'_, FileState>, request: Request<'_>) -> Result<(), String> {
    let path = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .map(|s| PathBuf::from(percent_decode(s)))
        .ok_or("missing x-path")?;
    let ok = state.writable.lock().unwrap().contains(&path) || {
        let name_ok = path
            .file_name()
            .map(|n| {
                let n = n.to_string_lossy();
                !n.starts_with('.') && !n.contains(['/', '\\'])
            })
            .unwrap_or(false);
        let parent = path.parent().map(PathBuf::from);
        name_ok && parent.map(|p| state.export_dirs.lock().unwrap().contains(&p)).unwrap_or(false)
    };
    if !ok {
        return Err("path not approved".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || write_atomic(&path, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reveal_path(app: AppHandle, state: State<'_, FileState>, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = PathBuf::from(&path);
    let known = state.writable.lock().unwrap().contains(&p)
        || p.parent().map(|d| state.export_dirs.lock().unwrap().iter().any(|x| x == d)).unwrap_or(false);
    if !known {
        return Err("path not approved".into());
    }
    app.opener().reveal_item_in_dir(p).map_err(|e| e.to_string())
}

/// Header values must be ASCII, so the front end percent-encodes paths.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into()
}

#[cfg(test)]
mod tests {
    use super::percent_decode;

    #[test]
    fn decodes_paths() {
        assert_eq!(percent_decode("C%3A%5CUsers%5Cme%5Cmap.png"), "C:\\Users\\me\\map.png");
        assert_eq!(percent_decode("%2Fhome%2Fme%2F%C3%A9t%C3%A9.r16"), "/home/me/été.r16");
        assert_eq!(percent_decode("plain"), "plain");
    }
}
