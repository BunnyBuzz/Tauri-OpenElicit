// Node sidecar bridge.
//
// Tauri owns the window and native shell integration. The existing RAG engine
// (llama.cpp, ONNX, sql.js, scrapers) runs unchanged in a Node child process.
// Requests and events are newline-delimited JSON over the child's stdin/stdout;
// stdout is reserved for protocol frames, logs go to stderr.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, Notify};

pub struct Backend {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    next_id: AtomicU64,
    ready: Arc<Notify>,
    ready_state: Arc<Mutex<Option<Result<(), String>>>>,
    started: AtomicBool,
}

impl Backend {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            ready: Arc::new(Notify::new()),
            ready_state: Arc::new(Mutex::new(None)),
            started: AtomicBool::new(false),
        }
    }

    pub fn start(&self, app: AppHandle) -> Result<(), String> {
        if self.started.swap(true, Ordering::SeqCst) {
            return Ok(());
        }

        let script = backend_script(&app)?;
        let node = node_binary(&app);
        // Electron's userData path is derived from the config directory:
        // %APPDATA%/expozi on Windows, ~/Library/Application Support/expozi on
        // macOS, ~/.config/expozi on Linux. Reuse it so an existing install's
        // models, sqlite DB and keys are picked up by the Tauri build as-is.
        let data_dir = app
            .path()
            .config_dir()
            .map_err(|e| format!("config_dir: {e}"))?
            .join("expozi");
        let rag_dir = data_dir.join("rag");
        std::fs::create_dir_all(&rag_dir).map_err(|e| format!("create {}: {e}", rag_dir.display()))?;

        let mut cmd = Command::new(&node);
        cmd.arg(&script)
            .env("EXPOZI_DATA_DIR", &data_dir)
            .env("EXPOZI_RAG_DIR", &rag_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(e) => {
                let msg = format!("spawn {} {}: {e}", node.display(), script.display());
                *self.ready_state.lock().unwrap() = Some(Err(msg.clone()));
                self.ready.notify_waiters();
                return Err(msg);
            }
        };
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        *self.stdin.lock().unwrap() = stdin;
        *self.child.lock().unwrap() = Some(child);

        if let Some(stdout) = stdout {
            let app_handle = app.clone();
            let pending = self.pending.clone();
            let ready = self.ready.clone();
            let ready_state = self.ready_state.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    let line = match line {
                        Ok(l) => l,
                        Err(_) => break,
                    };
                    if line.trim().is_empty() {
                        continue;
                    }
                    let frame: Value = match serde_json::from_str(&line) {
                        Ok(v) => v,
                        Err(_) => {
                            eprintln!("[backend] {line}");
                            continue;
                        }
                    };
                    if frame.get("__expozi").is_none() {
                        eprintln!("[backend] {line}");
                        continue;
                    }

                    if let Some(id) = frame.get("id").and_then(Value::as_u64) {
                        let tx = pending.lock().unwrap().remove(&id);
                        if let Some(tx) = tx {
                            let result = match frame.get("error") {
                                Some(err) => Err(err.as_str().unwrap_or("backend error").to_string()),
                                None => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = tx.send(result);
                        }
                        continue;
                    }

                    let event = frame.get("event").and_then(Value::as_str).unwrap_or("");
                    match event {
                        "ready" => {
                            *ready_state.lock().unwrap() = Some(Ok(()));
                            ready.notify_waiters();
                            emit_event(&app_handle, "ready", frame.get("data").cloned().unwrap_or(Value::Null));
                        }
                        "fatal" => {
                            let msg = frame
                                .get("data")
                                .and_then(Value::as_str)
                                .unwrap_or("backend failed to start")
                                .to_string();
                            *ready_state.lock().unwrap() = Some(Err(msg.clone()));
                            ready.notify_waiters();
                            eprintln!("[backend] fatal: {msg}");
                            emit_event(&app_handle, "fatal", Value::String(msg));
                        }
                        "" => {}
                        _ => emit_event(
                            &app_handle,
                            event,
                            frame.get("data").cloned().unwrap_or(Value::Null),
                        ),
                    }
                }

                eprintln!("[backend] stdout closed");
                {
                    let mut state = ready_state.lock().unwrap();
                    if state.is_none() {
                        *state = Some(Err("backend exited before becoming ready".into()));
                    }
                }
                ready.notify_waiters();
                for (_, tx) in pending.lock().unwrap().drain() {
                    let _ = tx.send(Err("backend exited".into()));
                }
            });
        }

        if let Some(stderr) = stderr {
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().flatten() {
                    eprintln!("[backend] {line}");
                }
            });
        }

        Ok(())
    }

    pub async fn wait_ready(&self) -> Result<(), String> {
        if let Some(state) = self.ready_state.lock().unwrap().clone() {
            return state;
        }
        let notified = self.ready.notified();
        if let Some(state) = self.ready_state.lock().unwrap().clone() {
            return state;
        }
        let _ = tokio::time::timeout(Duration::from_secs(60), notified).await;
        self.ready_state
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| Err("backend did not become ready".into()))
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.wait_ready().await?;

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);

        let frame = json!({ "id": id, "method": method, "params": params });
        {
            let mut guard = self.stdin.lock().unwrap();
            let stdin = guard.as_mut().ok_or_else(|| "backend is not running".to_string())?;
            writeln!(stdin, "{frame}").map_err(|e| format!("write backend: {e}"))?;
            stdin.flush().map_err(|e| format!("flush backend: {e}"))?;
        }

        // Generous: exports and research steps can legitimately run for a while.
        match tokio::time::timeout(Duration::from_secs(30 * 60), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("backend response channel closed".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("backend request timed out: {method}"))
            }
        }
    }

    pub fn shutdown(&self) {
        self.stdin.lock().unwrap().take();
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn emit_event(app: &AppHandle, event: &str, data: Value) {
    let _ = app.emit(
        "expozi-backend-event",
        json!({ "event": event, "data": data }),
    );
}

fn backend_script(app: &AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend/server.cjs");
        if dev.exists() {
            return Ok(dev);
        }
    }
    let resource = app
        .path()
        .resource_dir()
        .map_err(|e| format!("resource_dir: {e}"))?;
    let bundled = resource.join("backend/server.cjs");
    if bundled.exists() {
        Ok(bundled)
    } else {
        Err(format!("backend/server.cjs not found at {}", bundled.display()))
    }
}

fn node_binary(app: &AppHandle) -> PathBuf {
    if let Ok(path) = std::env::var("EXPOZI_NODE_BIN") {
        if !path.trim().is_empty() {
            return PathBuf::from(path);
        }
    }
    if !cfg!(debug_assertions) {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        // externalBin installs the runtime next to the app executable.
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let bundled = dir.join(name);
                if bundled.exists() {
                    return bundled;
                }
            }
        }
        if let Ok(resource) = app.path().resource_dir() {
            let bundled = resource.join("node").join(name);
            if bundled.exists() {
                return bundled;
            }
        }
    }
    PathBuf::from("node")
}
