use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgePushEvent {
    pub event: String,
    pub payload: Value,
}

type PendingMap = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>;

pub struct SidecarManager {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: PendingMap,
    next_id: AtomicU64,
    sidecar_pid: u32,
}

impl SidecarManager {
    pub fn spawn(
        node_bin: &Path,
        script_path: &Path,
        data_dir: &Path,
        no_auto_reconnect: bool,
        app_handle: Option<AppHandle>,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir)
            .map_err(|e| format!("Không thể tạo thư mục dữ liệu sidecar: {e}"))?;

        let mut cmd = Command::new(node_bin);
        cmd.arg(script_path)
            .arg("--data-dir")
            .arg(data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if no_auto_reconnect {
            cmd.arg("--no-auto-reconnect");
        }

        if let Some(work_dir) = script_path.parent().and_then(|p| p.parent()) {
            cmd.current_dir(work_dir);
        }

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Không khởi chạy được Node.js sidecar ({} {}): {e}",
                node_bin.display(),
                script_path.display()
            )
        })?;

        let sidecar_pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Không mở được stdin cho sidecar".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Không mở được stdout cho sidecar".to_string())?;
        let stderr = child.stderr.take();

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);

        // Drain stderr so the OS pipe buffer never blocks the child process
        if let Some(err_stream) = stderr {
            std::thread::Builder::new()
                .name("sidecar-stderr".into())
                .spawn(move || {
                    let reader = BufReader::new(err_stream);
                    for line in reader.lines().map_while(Result::ok) {
                        if !line.trim().is_empty() {
                            eprintln!("[sidecar] {line}");
                        }
                    }
                })
                .ok();
        }

        // Read NDJSON responses and push events from stdout
        std::thread::Builder::new()
            .name("sidecar-stdout".into())
            .spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                        eprintln!("[sidecar-non-json] {trimmed}");
                        continue;
                    };

                    if let Some(event_name) = val.get("event").and_then(Value::as_str) {
                        if let Some(ref handle) = app_handle {
                            let push = BridgePushEvent {
                                event: event_name.to_string(),
                                payload: val.get("payload").cloned().unwrap_or(Value::Null),
                            };
                            let _ = handle.emit("bridge:event", push);
                        }
                        continue;
                    }

                    if let Some(id) = val.get("id").and_then(Value::as_u64) {
                        let tx = pending_reader
                            .lock()
                            .ok()
                            .and_then(|mut map| map.remove(&id));
                        if let Some(tx) = tx {
                            let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
                            let res = if ok {
                                Ok(val.get("result").cloned().unwrap_or(Value::Null))
                            } else {
                                Err(val
                                    .get("error")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Lỗi không xác định từ sidecar")
                                    .to_string())
                            };
                            let _ = tx.send(res);
                        }
                    }
                }

                // Sidecar stdout closed — fail any remaining waiters immediately
                if let Ok(mut map) = pending_reader.lock() {
                    for (_, tx) in map.drain() {
                        let _ = tx.send(Err("Tiến trình sidecar đã dừng kết nối.".into()));
                    }
                }
            })
            .map_err(|e| format!("Không thể tạo luồng đọc sidecar: {e}"))?;

        Ok(Self {
            child: Mutex::new(Some(child)),
            stdin: Mutex::new(Some(stdin)),
            pending,
            next_id: AtomicU64::new(1),
            sidecar_pid,
        })
    }

    pub fn pid(&self) -> u32 {
        self.sidecar_pid
    }

    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();

        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| "Sidecar pending lock poisoned".to_string())?;
            map.insert(id, tx);
        }

        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        line.push('\n');

        let write_result = {
            let mut guard = self
                .stdin
                .lock()
                .map_err(|_| "Sidecar stdin lock poisoned".to_string())?;
            if let Some(ref mut stdin) = *guard {
                stdin
                    .write_all(line.as_bytes())
                    .and_then(|_| stdin.flush())
                    .map_err(|e| format!("Lỗi ghi lệnh tới sidecar: {e}"))
            } else {
                Err("Sidecar đã đóng.".into())
            }
        };

        if let Err(err) = write_result {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            return Err(err);
        }

        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err(format!("Hết thời gian chờ phản hồi từ sidecar cho lệnh '{method}'."))
            }
        }
    }

    pub fn shutdown(&self) {
        let _ = self.call("shutdown", json!({}), Duration::from_millis(800));
        if let Ok(mut guard) = self.stdin.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.child.lock() {
            if let Some(ref mut child) = *guard {
                let _ = child.kill();
                let _ = child.wait();
            }
            *guard = None;
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub struct SidecarState {
    slot: Mutex<Option<Result<Arc<SidecarManager>, String>>>,
    cvar: Condvar,
}

impl SidecarState {
    pub fn spawn_in_background(
        node_bin: PathBuf,
        script_path: PathBuf,
        data_dir: PathBuf,
        no_auto_reconnect: bool,
        app_handle: Option<AppHandle>,
    ) -> Arc<Self> {
        let state = Arc::new(Self {
            slot: Mutex::new(None),
            cvar: Condvar::new(),
        });
        let state_bg = Arc::clone(&state);
        std::thread::Builder::new()
            .name("sidecar-boot".into())
            .spawn(move || {
                let res = SidecarManager::spawn(
                    &node_bin,
                    &script_path,
                    &data_dir,
                    no_auto_reconnect,
                    app_handle,
                )
                .map(Arc::new);
                if let Ok(mut guard) = state_bg.slot.lock() {
                    *guard = Some(res);
                    state_bg.cvar.notify_all();
                }
            })
            .ok();
        state
    }

    pub fn get(&self, timeout: Duration) -> Result<Arc<SidecarManager>, String> {
        let deadline = Instant::now() + timeout;
        let mut guard = self
            .slot
            .lock()
            .map_err(|_| "Sidecar state lock poisoned".to_string())?;
        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                return Err("Hết thời gian chờ khởi tạo tiến trình sidecar.".into());
            }
            let (next_guard, wait_res) = self
                .cvar
                .wait_timeout(guard, deadline - now)
                .map_err(|_| "Sidecar condvar poisoned".to_string())?;
            guard = next_guard;
            if wait_res.timed_out() && guard.is_none() {
                return Err("Hết thời gian chờ khởi tạo tiến trình sidecar.".into());
            }
        }
        match guard.as_ref() {
            Some(Ok(mgr)) => Ok(Arc::clone(mgr)),
            Some(Err(err)) => Err(err.clone()),
            None => Err("Sidecar chưa sẵn sàng.".into()),
        }
    }

    pub fn shutdown_if_ready(&self) {
        if let Ok(guard) = self.slot.lock() {
            if let Some(Ok(ref mgr)) = *guard {
                mgr.shutdown();
            }
        }
    }
}

pub fn resolve_default_paths() -> Result<(PathBuf, PathBuf), String> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let exe = std::env::current_exe().ok();
    let script = crate::config::resolve_sidecar_script(
        std::env::var(crate::config::SIDECAR_PATH_ENV_VAR).ok().as_deref(),
        exe.as_deref(),
        &manifest,
    )?;
    let node = crate::config::resolve_node_binary(
        std::env::var(crate::config::NODE_BIN_ENV_VAR).ok().as_deref(),
    );
    Ok((node, script))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_spawns_responds_to_ping_and_shuts_down_cleanly() {
        let (node, script) = resolve_default_paths().expect("node and sidecar paths must resolve");
        let tmp = std::env::temp_dir().join(format!("zalo_tg_rust_sidecar_test_{}", std::process::id()));
        let manager = SidecarManager::spawn(&node, &script, &tmp, true, None)
            .expect("sidecar should spawn");

        let pong = manager
            .call("ping", json!({}), Duration::from_secs(5))
            .expect("ping should succeed");
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

        let state = manager
            .call("get_state", json!({}), Duration::from_secs(5))
            .expect("get_state should succeed");
        assert!(state.get("accounts").and_then(Value::as_array).is_some());

        manager.shutdown();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
