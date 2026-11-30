// Tauri command surface. Most commands proxy one method to the Node sidecar;
// native-window actions (`open devtools`) stay in Rust.

use serde_json::{json, Value};
use tauri::WebviewWindow;

#[tauri::command]
pub fn bye_electron_health() -> Value {
    json!({ "ok": true, "runtime": "tauri-v2", "app": "expozi" })
}

#[tauri::command]
pub async fn expozi_open_devtools(window: WebviewWindow) -> Result<Value, String> {
    #[cfg(debug_assertions)]
    window.open_devtools();
    #[cfg(not(debug_assertions))]
    let _ = window;
    Ok(json!({ "ok": true }))
}

macro_rules! proxy_command {
    ($name:ident, $method:literal) => {
        #[tauri::command]
        pub async fn $name(
            state: tauri::State<'_, crate::backend::Backend>,
            payload: Option<Value>,
        ) -> Result<Value, String> {
            state
                .call($method, payload.unwrap_or(Value::Null))
                .await
        }
    };
}

proxy_command!(expozi_reader_status, "expozi:reader-status");
proxy_command!(expozi_export_report, "expozi:export-report");

proxy_command!(rag_get_status, "rag:get-status");
proxy_command!(rag_get_paths, "rag:get-paths");
proxy_command!(rag_download_model, "rag:download-model");
proxy_command!(rag_cancel_download, "rag:cancel-download");
proxy_command!(rag_import_model, "rag:import-model");
proxy_command!(rag_load_model, "rag:load-model");
proxy_command!(rag_prompt, "rag:prompt");
proxy_command!(rag_stop_prompt, "rag:stop-prompt");
proxy_command!(rag_research, "rag:research");
proxy_command!(rag_stop_research, "rag:stop-research");
proxy_command!(rag_session_memory_check, "rag:session-memory-check");
proxy_command!(rag_follow_up, "rag:follow-up");
proxy_command!(rag_report_qa, "rag:report-qa");
proxy_command!(rag_report_versions, "rag:report-versions");
proxy_command!(rag_report_extractions, "rag:report-extractions");
proxy_command!(rag_screening_set, "rag:screening-set");
proxy_command!(rag_screening_list, "rag:screening-list");
proxy_command!(rag_session_load, "rag:session-load");
proxy_command!(rag_sessions_list, "rag:sessions-list");
proxy_command!(rag_library_list, "rag:library-list");
proxy_command!(rag_library_add, "rag:library-add");
proxy_command!(rag_library_remove, "rag:library-remove");
proxy_command!(rag_set_key, "rag:set-key");
proxy_command!(rag_get_keys, "rag:get-keys");
proxy_command!(rag_delete_key, "rag:delete-key");
proxy_command!(rag_test_key, "rag:test-key");
proxy_command!(rag_get_backend, "rag:get-backend");
proxy_command!(rag_set_backend, "rag:set-backend");
