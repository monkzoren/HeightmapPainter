mod files;
mod library;
mod settings;
mod unreal;

use std::sync::Mutex;
use tauri::{AppHandle, Manager};

use settings::SettingsState;

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Front-end errors end up in the terminal / log for diagnostics.
#[tauri::command]
fn js_log(level: String, msg: String) {
    eprintln!("[webview {level}] {msg}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(files::FileState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            app.manage(SettingsState(Mutex::new(settings::load(&handle))));
            let dir = library::library_dir(&handle);
            let _ = std::fs::create_dir_all(dir.join("projects"));
            app.manage(library::LibraryState(Mutex::new(library::load_index(&dir))));

            // Safety net: the UI shows the window after its first paint; if that
            // never happens (script error), still show it rather than stay invisible.
            let h = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(4000));
                if let Some(w) = h.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            js_log,
            library::library_info,
            library::list_projects,
            library::load_project,
            library::save_project,
            library::read_project_file,
            library::write_project_file,
            library::delete_project,
            library::reveal_project,
            library::set_library_dir,
            library::pick_folder,
            files::open_file_dialog,
            files::read_picked_file,
            files::save_file_dialog,
            files::pick_export_folder,
            files::write_file,
            files::reveal_path,
            unreal::unreal_request,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Heightmap Painter");
}
