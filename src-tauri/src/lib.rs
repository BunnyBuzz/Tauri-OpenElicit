mod backend;
mod commands;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Must be registered first: a second launch focuses the existing window.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(backend::Backend::new())
        .setup(|app| {
            let state = app.state::<backend::Backend>();
            if let Err(err) = state.start(app.handle().clone()) {
                eprintln!("[backend] start failed: {err}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::bye_electron_health,
            commands::expozi_open_devtools,
            commands::expozi_reader_status,
            commands::expozi_export_report,
            commands::rag_get_status,
            commands::rag_get_paths,
            commands::rag_download_model,
            commands::rag_cancel_download,
            commands::rag_import_model,
            commands::rag_load_model,
            commands::rag_prompt,
            commands::rag_stop_prompt,
            commands::rag_research,
            commands::rag_stop_research,
            commands::rag_session_memory_check,
            commands::rag_follow_up,
            commands::rag_report_qa,
            commands::rag_report_versions,
            commands::rag_report_extractions,
            commands::rag_screening_set,
            commands::rag_screening_list,
            commands::rag_session_load,
            commands::rag_sessions_list,
            commands::rag_library_list,
            commands::rag_library_add,
            commands::rag_library_remove,
            commands::rag_set_key,
            commands::rag_get_keys,
            commands::rag_delete_key,
            commands::rag_test_key,
            commands::rag_get_backend,
            commands::rag_set_backend,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<backend::Backend>() {
                state.shutdown();
            }
        }
    });
}
