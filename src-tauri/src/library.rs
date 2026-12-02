//! The project library on disk:
//!
//! ```text
//! <library>/index.json                       light-weight list for the projects strip + gallery
//! <library>/projects/<id>/project.json       layers (metadata), scale, surface look, view
//! <library>/projects/<id>/layer-<id>.f32.gz  gzip'd Float32 height data, one per layer
//! <library>/projects/<id>/paint.u8.gz        surface paint
//! <library>/projects/<id>/thumb.jpg          thumbnail
//! ```
//!
//! The folder can live inside a Google Drive / Dropbox / OneDrive sync folder.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State};

use crate::settings::{self, SettingsState};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    pub id: String,
    pub title: String,
    pub created: u64,
    pub updated: u64,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub layers: u32,
}

#[derive(Default)]
pub struct LibraryState(pub Mutex<Vec<ProjectMeta>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInfo {
    dir: String,
    default_dir: String,
}

pub fn default_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .document_dir()
        .or_else(|_| app.path().app_data_dir())
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("Heightmap Painter")
}

pub fn library_dir(app: &AppHandle) -> PathBuf {
    let s = app.state::<SettingsState>();
    let s = s.0.lock().unwrap();
    s.library_dir.as_ref().map(PathBuf::from).unwrap_or_else(|| default_dir(app))
}

fn valid_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invalid id".into());
    }
    Ok(())
}

fn valid_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 96
        || name.starts_with('.')
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("invalid file name".into());
    }
    Ok(())
}

/// Atomic-ish write that copes with cloud-sync folders; retries briefly because
/// sync clients often lock a file for a moment while uploading it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut last = None;
    for attempt in 0..4 {
        match write_once(path, bytes) {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
        std::thread::sleep(std::time::Duration::from_millis(150 * (attempt + 1)));
    }
    Err(last.unwrap())
}

fn write_once(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all().ok();
    }
    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    // Some sync drives refuse to replace a file by renaming. Fall back step by step.
    let _ = fs::remove_file(path);
    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let res = fs::write(path, bytes);
    let _ = fs::remove_file(&tmp);
    res
}

fn projects_dir(dir: &Path) -> PathBuf {
    dir.join("projects")
}

pub fn load_index(dir: &Path) -> Vec<ProjectMeta> {
    match fs::read_to_string(dir.join("index.json")).ok().and_then(|s| serde_json::from_str(&s).ok()) {
        Some(v) => v,
        None => rebuild_index(dir),
    }
}

/// Rebuilds the index from the project files (e.g. after a cloud sync brought new ones).
fn rebuild_index(dir: &Path) -> Vec<ProjectMeta> {
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(projects_dir(dir)) {
        for e in rd.flatten() {
            let Ok(s) = fs::read_to_string(e.path().join("project.json")) else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) else { continue };
            let g = |k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
            out.push(ProjectMeta {
                id: v.get("id").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                title: v.get("title").and_then(|x| x.as_str()).unwrap_or("Untitled").to_string(),
                created: g("created"),
                updated: g("updated"),
                width: g("w") as u32,
                height: g("h") as u32,
                layers: v.get("layers").and_then(|x| x.as_array()).map(|a| a.len() as u32).unwrap_or(0),
            });
        }
    }
    out.retain(|m| !m.id.is_empty());
    out.sort_by_key(|m| std::cmp::Reverse(m.updated));
    out
}

fn persist_index(dir: PathBuf, entries: Vec<ProjectMeta>) {
    std::thread::spawn(move || {
        if let Ok(json) = serde_json::to_vec(&entries) {
            let _ = write_atomic(&dir.join("index.json"), &json);
        }
    });
}

#[tauri::command]
pub fn library_info(app: AppHandle) -> LibraryInfo {
    LibraryInfo { dir: library_dir(&app).to_string_lossy().into(), default_dir: default_dir(&app).to_string_lossy().into() }
}

#[tauri::command]
pub async fn list_projects(app: AppHandle, state: State<'_, LibraryState>) -> Result<Vec<ProjectMeta>, String> {
    // Pick up projects that arrived through a sync client since startup.
    let dir = library_dir(&app);
    let fresh = tauri::async_runtime::spawn_blocking(move || rebuild_index(&dir)).await.map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = fresh.clone();
    persist_index(library_dir(&app), fresh.clone());
    Ok(fresh)
}

#[tauri::command]
pub async fn load_project(app: AppHandle, id: String) -> Result<String, String> {
    valid_id(&id)?;
    fs::read_to_string(projects_dir(&library_dir(&app)).join(&id).join("project.json")).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_project(app: AppHandle, state: State<'_, LibraryState>, id: String, json: String, meta: ProjectMeta) -> Result<(), String> {
    valid_id(&id)?;
    let dir = library_dir(&app);
    let pdir = projects_dir(&dir).join(&id);
    let keep: Vec<String> = serde_json::from_str::<serde_json::Value>(&json)
        .ok()
        .and_then(|v| v.get("layers").and_then(|l| l.as_array().cloned()))
        .unwrap_or_default()
        .iter()
        .filter_map(|l| l.get("id").and_then(|x| x.as_str()).map(|s| format!("layer-{s}.f32.gz")))
        .collect();
    let p = pdir.join("project.json");
    tauri::async_runtime::spawn_blocking(move || -> std::io::Result<()> {
        write_atomic(&p, json.as_bytes())?;
        // drop data of layers that no longer exist
        if let Ok(rd) = fs::read_dir(&pdir) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n.starts_with("layer-") && n.ends_with(".f32.gz") && !keep.contains(&n) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    let snapshot = {
        let mut idx = state.0.lock().unwrap();
        idx.retain(|e| e.id != id);
        idx.insert(0, meta);
        idx.sort_by_key(|m| std::cmp::Reverse(m.updated));
        idx.clone()
    };
    persist_index(dir, snapshot);
    Ok(())
}

#[tauri::command]
pub async fn read_project_file(app: AppHandle, id: String, name: String) -> Result<Response, String> {
    valid_id(&id)?;
    valid_name(&name)?;
    let p = projects_dir(&library_dir(&app)).join(id).join(name);
    let bytes = tauri::async_runtime::spawn_blocking(move || fs::read(p)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    Ok(Response::new(bytes))
}

/// Body: raw bytes. Headers: x-id, x-name.
#[tauri::command]
pub async fn write_project_file(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let h = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let id = h("x-id").ok_or("missing x-id")?;
    let name = h("x-name").ok_or("missing x-name")?;
    valid_id(&id)?;
    valid_name(&name)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    let p = projects_dir(&library_dir(&app)).join(id).join(name);
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || write_atomic(&p, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_project(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<(), String> {
    valid_id(&id)?;
    let dir = library_dir(&app);
    let _ = fs::remove_dir_all(projects_dir(&dir).join(&id));
    let snapshot = {
        let mut idx = state.0.lock().unwrap();
        idx.retain(|e| e.id != id);
        idx.clone()
    };
    persist_index(dir, snapshot);
    Ok(())
}

#[tauri::command]
pub fn reveal_project(app: AppHandle, id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    valid_id(&id)?;
    let p = projects_dir(&library_dir(&app)).join(&id).join("project.json");
    app.opener().reveal_item_in_dir(p).map_err(|e| e.to_string())
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else if !to.exists() {
            fs::copy(e.path(), &to)?;
        }
    }
    Ok(())
}

/// Switch library folder; optionally copy existing projects over (merging).
#[tauri::command]
pub async fn set_library_dir(app: AppHandle, state: State<'_, LibraryState>, path: String, migrate: bool) -> Result<Vec<ProjectMeta>, String> {
    let old = library_dir(&app);
    let mut new = PathBuf::from(&path);
    if new.file_name().map(|n| n != "Heightmap Painter").unwrap_or(true) {
        new = new.join("Heightmap Painter");
    }
    fs::create_dir_all(projects_dir(&new)).map_err(|e| e.to_string())?;
    if migrate && old != new && projects_dir(&old).is_dir() {
        let (o, n) = (old.clone(), new.clone());
        tauri::async_runtime::spawn_blocking(move || copy_dir(&projects_dir(&o), &projects_dir(&n)))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Copying projects failed: {e}"))?;
    }
    {
        let st = app.state::<SettingsState>();
        let mut s = st.0.lock().unwrap();
        s.library_dir = Some(new.to_string_lossy().into());
        settings::save(&app, &s)?;
    }
    let n = new.clone();
    let entries = tauri::async_runtime::spawn_blocking(move || rebuild_index(&n)).await.map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = entries.clone();
    persist_index(new, entries.clone());
    Ok(entries)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog().file().blocking_pick_folder().map(|p| p.to_string())
}
