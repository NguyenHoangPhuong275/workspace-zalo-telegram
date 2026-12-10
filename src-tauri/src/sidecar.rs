use crate::config::SHELL_WEBVIEW_LABEL;
use crate::crypto::{
    constant_time_eq, generate_hex_token_32, load_embedded_engine_bundle, zeroize_bytes,
};
use crate::notifications::NotificationCoordinator;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_RETAINED_STDOUT_BUF: usize = 1024 * 1024;
const SHRUNK_STDOUT_BUF: usize = 64 * 1024;
const MAX_RETAINED_STDERR_BUF: usize = 64 * 1024;

const IN_MEMORY_ENGINE_LOADER: &str = concat!(
    "const n=require('node:net'),M=require('node:module');",
    "const p=Number(process.env.ZTCHAT_BOOT_PORT),t=String(process.env.ZTCHAT_BOOT_TOKEN||'');",
    "delete process.env.ZTCHAT_BOOT_PORT;delete process.env.ZTCHAT_BOOT_TOKEN;",
    "const c=[],s=n.connect(p,'127.0.0.1',()=>{s.write(t+'\\n')});",
    "s.on('data',d=>c.push(d));",
    "s.on('end',()=>{const m=new M('ztchat-engine.cjs');m.filename='ztchat-engine.cjs';m.paths=[];",
    "m._compile(Buffer.concat(c).toString('utf8'),'ztchat-engine.cjs')});",
    "s.on('error',e=>{process.stderr.write('[boot] '+e.message+'\\n');process.exit(1)});"
);

#[derive(Debug, Clone)]
pub enum SidecarLaunchMode {
    ScriptFile(PathBuf),
    EmbeddedEncrypted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgePushEvent {
    pub event: String,
    pub payload: Value,
}

#[derive(Serialize)]
struct RpcRequest<'a> {
    id: u64,
    method: &'a str,
    params: Value,
}

type PendingMap = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>;

pub struct SidecarManager {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: PendingMap,
    next_id: AtomicU64,
    shutdown_started: AtomicBool,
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
        cmd.arg("--expose-gc")
            .arg(script_path)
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

        let child = cmd.spawn().map_err(|e| {
            format!(
                "Không khởi chạy được Node.js sidecar ({} {}): {e}",
                node_bin.display(),
                script_path.display()
            )
        })?;
        Self::attach_child(child, app_handle)
    }

    pub fn spawn_embedded(
        node_bin: &Path,
        data_dir: &Path,
        no_auto_reconnect: bool,
        app_handle: Option<AppHandle>,
    ) -> Result<Self, String> {
        let payload = load_embedded_engine_bundle()?
            .ok_or_else(|| "Bản build này không chứa engine nhúng đã mã hóa.".to_string())?;
        Self::spawn_memory_payload(node_bin, payload, data_dir, no_auto_reconnect, app_handle)
    }

    /// Streams decrypted sidecar code directly into Node.js V8 memory over a one-time
    /// authenticated loopback socket so zero plaintext JS files are ever written to disk.
    pub fn spawn_memory_payload(
        node_bin: &Path,
        mut payload: Vec<u8>,
        data_dir: &Path,
        no_auto_reconnect: bool,
        app_handle: Option<AppHandle>,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(data_dir)
            .map_err(|e| format!("Không thể tạo thư mục dữ liệu sidecar: {e}"))?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Không mở được cổng khởi tạo nội bộ: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Không đọc được địa chỉ cổng nội bộ: {e}"))?
            .port();
        let token = generate_hex_token_32();
        let expected_token = token.clone();

        std::thread::Builder::new()
            .name("sidecar-boot-ipc".into())
            .spawn(move || {
                if let Ok((mut stream, _)) = listener.accept() {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
                    let mut auth_line = String::new();
                    let mut limited = (&mut stream).take(256);
                    let mut reader = BufReader::new(&mut limited);
                    if reader.read_line(&mut auth_line).is_ok() {
                        let got = auth_line.trim_end_matches(['\r', '\n']);
                        if constant_time_eq(got.as_bytes(), expected_token.as_bytes()) {
                            let _ = stream.write_all(&payload);
                            let _ = stream.flush();
                        }
                    }
                    let _ = stream.shutdown(Shutdown::Both);
                }
                zeroize_bytes(&mut payload);
            })
            .map_err(|e| format!("Không tạo được luồng nạp bộ nhớ sidecar: {e}"))?;

        let mut cmd = Command::new(node_bin);
        cmd.arg("--expose-gc")
            .arg("-e")
            .arg(IN_MEMORY_ENGINE_LOADER)
            .arg("--")
            .arg("--data-dir")
            .arg(data_dir)
            .env("ZTCHAT_BOOT_PORT", port.to_string())
            .env("ZTCHAT_BOOT_TOKEN", &token)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if no_auto_reconnect {
            cmd.arg("--no-auto-reconnect");
        }

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd.spawn().map_err(|e| {
            format!(
                "Không khởi chạy được runtime sidecar ({}): {e}",
                node_bin.display()
            )
        })?;
        Self::attach_child(child, app_handle)
    }

    fn attach_child(mut child: Child, app_handle: Option<AppHandle>) -> Result<Self, String> {

        let sidecar_pid = child.id();
        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Không mở được stdin cho sidecar".to_string());
        };
        let Some(stdout) = child.stdout.take() else {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            return Err("Không mở được stdout cho sidecar".to_string());
        };
        let stderr = child.stderr.take();

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);

        // Drain stderr so the OS pipe buffer never blocks the child process
        if let Some(err_stream) = stderr {
            std::thread::Builder::new()
                .name("sidecar-stderr".into())
                .spawn(move || {
                    let mut reader = BufReader::new(err_stream);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap_or(0) > 0 {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            eprintln!("[sidecar] {trimmed}");
                        }
                        line.clear();
                        if line.capacity() > MAX_RETAINED_STDERR_BUF {
                            line.shrink_to(4096);
                        }
                    }
                })
                .ok();
        }

        // Read NDJSON responses and push events from stdout without deep-cloning payloads
        let stdout_thread = std::thread::Builder::new()
            .name("sidecar-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        match serde_json::from_str::<Value>(trimmed) {
                            Ok(Value::Object(mut obj)) => {
                                if let Some(Value::String(event)) = obj.remove("event") {
                                    if let Some(ref handle) = app_handle {
                                        let payload = obj.remove("payload").unwrap_or(Value::Null);
                                        if let Some(notif) =
                                            handle.try_state::<Arc<NotificationCoordinator>>()
                                        {
                                            notif.ingest_sidecar_event(handle, &event, &payload);
                                        }
                                        let push = BridgePushEvent { event, payload };
                                        let _ = handle.emit_to(SHELL_WEBVIEW_LABEL, "bridge:event", push);
                                    }
                                } else if let Some(id) = obj.get("id").and_then(Value::as_u64) {
                                    let tx = pending_reader
                                        .lock()
                                        .ok()
                                        .and_then(|mut map| map.remove(&id));
                                    if let Some(tx) = tx {
                                        let ok =
                                            obj.get("ok").and_then(Value::as_bool).unwrap_or(false);
                                        let res = if ok {
                                            Ok(obj.remove("result").unwrap_or(Value::Null))
                                        } else {
                                            let err = match obj.remove("error") {
                                                Some(Value::String(s)) => s,
                                                _ => "Lỗi không xác định từ sidecar".to_string(),
                                            };
                                            Err(err)
                                        };
                                        let _ = tx.send(res);
                                    }
                                }
                            }
                            Ok(_) => {}
                            Err(_) => {
                                eprintln!("[sidecar-non-json] {trimmed}");
                            }
                        }
                    }
                    line.clear();
                    if line.capacity() > MAX_RETAINED_STDOUT_BUF {
                        line.shrink_to(SHRUNK_STDOUT_BUF);
                    }
                }

                // Sidecar stdout closed — fail any remaining waiters immediately
                if let Ok(mut map) = pending_reader.lock() {
                    for (_, tx) in map.drain() {
                        let _ = tx.send(Err("Tiến trình sidecar đã dừng kết nối.".into()));
                    }
                }
            });

        if let Err(e) = stdout_thread {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Không thể tạo luồng đọc sidecar: {e}"));
        }

        Ok(Self {
            child: Mutex::new(Some(child)),
            stdin: Mutex::new(Some(stdin)),
            pending,
            next_id: AtomicU64::new(1),
            shutdown_started: AtomicBool::new(false),
            sidecar_pid,
        })
    }

    pub fn pid(&self) -> u32 {
        self.sidecar_pid
    }

    pub fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut line = serde_json::to_vec(&RpcRequest { id, method, params })
            .map_err(|e| e.to_string())?;
        line.push(b'\n');

        let (tx, rx) = mpsc::channel();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| "Sidecar pending lock poisoned".to_string())?;
            map.insert(id, tx);
        }

        let write_result = {
            let mut guard = self
                .stdin
                .lock()
                .map_err(|_| "Sidecar stdin lock poisoned".to_string())?;
            if let Some(ref mut stdin) = *guard {
                stdin
                    .write_all(&line)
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
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err(format!(
                    "Hết thời gian chờ phản hồi từ sidecar cho lệnh '{method}'."
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err("Tiến trình sidecar đã dừng kết nối.".into())
            }
        }
    }

    pub fn shutdown(&self) {
        if self.shutdown_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.call("shutdown", json!({}), Duration::from_millis(800));
        if let Ok(mut guard) = self.stdin.lock() {
            *guard = None;
        }
        let child = self.child.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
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
        mode: SidecarLaunchMode,
        data_dir: PathBuf,
        no_auto_reconnect: bool,
        app_handle: Option<AppHandle>,
    ) -> Arc<Self> {
        let state = Arc::new(Self {
            slot: Mutex::new(None),
            cvar: Condvar::new(),
        });
        let state_bg = Arc::clone(&state);
        let spawned = std::thread::Builder::new()
            .name("sidecar-boot".into())
            .spawn(move || {
                let res = match mode {
                    SidecarLaunchMode::ScriptFile(script_path) => SidecarManager::spawn(
                        &node_bin,
                        &script_path,
                        &data_dir,
                        no_auto_reconnect,
                        app_handle,
                    ),
                    SidecarLaunchMode::EmbeddedEncrypted => SidecarManager::spawn_embedded(
                        &node_bin,
                        &data_dir,
                        no_auto_reconnect,
                        app_handle,
                    ),
                }
                .map(Arc::new);
                if let Ok(mut guard) = state_bg.slot.lock() {
                    *guard = Some(res);
                    state_bg.cvar.notify_all();
                }
            });
        if let Err(err) = spawned {
            if let Ok(mut guard) = state.slot.lock() {
                *guard = Some(Err(format!("Không thể tạo luồng khởi tạo sidecar: {err}")));
                state.cvar.notify_all();
            }
        }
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
        let mgr = self.slot.lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .and_then(|res| res.as_ref().ok().map(Arc::clone))
        });
        if let Some(mgr) = mgr {
            mgr.shutdown();
        }
    }
}

pub fn resolve_default_paths() -> Result<(PathBuf, PathBuf), String> {
    #[cfg(all(feature = "protected", not(test)))]
    let manifest = PathBuf::new();
    #[cfg(any(not(feature = "protected"), test))]
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));

    let exe = std::env::current_exe().ok();
    let script_env = crate::config::read_env_var(
        crate::config::SIDECAR_PATH_ENV_VAR,
        crate::config::LEGACY_SIDECAR_PATH_ENV_VAR,
    );
    let script = crate::config::resolve_sidecar_script(
        script_env.as_deref(),
        exe.as_deref(),
        &manifest,
    )?;
    let node_env = crate::config::read_env_var(
        crate::config::NODE_BIN_ENV_VAR,
        crate::config::LEGACY_NODE_BIN_ENV_VAR,
    );
    let node = crate::config::resolve_node_binary(node_env.as_deref(), exe.as_deref());
    Ok((node, script))
}

pub fn resolve_launch_config() -> Result<(PathBuf, SidecarLaunchMode), String> {
    let exe = std::env::current_exe().ok();
    let node_env = crate::config::read_env_var(
        crate::config::NODE_BIN_ENV_VAR,
        crate::config::LEGACY_NODE_BIN_ENV_VAR,
    );
    let node = crate::config::resolve_node_binary(node_env.as_deref(), exe.as_deref());
    let script_env = crate::config::read_env_var(
        crate::config::SIDECAR_PATH_ENV_VAR,
        crate::config::LEGACY_SIDECAR_PATH_ENV_VAR,
    );
    #[cfg(feature = "protected")]
    {
        if let Some(raw) = script_env {
            let p = PathBuf::from(raw.trim());
            if p.is_file() {
                return Ok((node, SidecarLaunchMode::ScriptFile(p)));
            }
            return Err(format!(
                "Không tìm thấy sidecar tại đường dẫn biến môi trường: {}",
                p.display()
            ));
        }
        Ok((node, SidecarLaunchMode::EmbeddedEncrypted))
    }
    #[cfg(not(feature = "protected"))]
    {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let script = crate::config::resolve_sidecar_script(
            script_env.as_deref(),
            exe.as_deref(),
            &manifest,
        )?;
        Ok((node, SidecarLaunchMode::ScriptFile(script)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_spawns_responds_to_ping_and_shuts_down_cleanly() {
        let (node, script) = resolve_default_paths().expect("node and sidecar paths must resolve");
        let tmp =
            std::env::temp_dir().join(format!("zalo_tg_rust_sidecar_test_{}", std::process::id()));
        let manager = SidecarManager::spawn(&node, &script, &tmp, true, None)
            .expect("sidecar should spawn");
        assert!(manager.pid() > 0);

        let pong = manager
            .call("ping", json!({}), Duration::from_secs(5))
            .expect("ping should succeed");
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

        let state = manager
            .call("get_state", json!({}), Duration::from_secs(5))
            .expect("get_state should succeed");
        assert!(state.get("accounts").and_then(Value::as_array).is_some());

        // Shutdown must be cleanly idempotent (second call + Drop are no-ops)
        manager.shutdown();
        manager.shutdown();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn memory_payload_loader_executes_sidecar_code_without_disk_script() {
        let (node, _) = resolve_default_paths().expect("node path must resolve");
        let tmp =
            std::env::temp_dir().join(format!("ztchat_mem_sidecar_test_{}", std::process::id()));
        let mini_rpc = br#"
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'ping') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pong: true, argv: process.argv } }) + '\n');
  } else if (req.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\n');
    process.exit(0);
  }
});
"#;
        let manager = SidecarManager::spawn_memory_payload(&node, mini_rpc.to_vec(), &tmp, true, None)
            .expect("memory sidecar should spawn");
        let pong = manager
            .call("ping", json!({}), Duration::from_secs(5))
            .expect("memory ping should succeed");
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));
        let argv = pong.get("argv").and_then(Value::as_array).unwrap();
        assert!(argv.iter().any(|v| v.as_str() == Some("--data-dir")));
        assert!(argv.iter().any(|v| v.as_str() == Some("--no-auto-reconnect")));

        manager.shutdown();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(feature = "protected")]
    #[test]
    fn protected_embedded_engine_and_bridge_decrypt_and_run_in_memory() {
        let bridge = crate::crypto::load_telegram_bridge_script()
            .expect("protected telegram bridge must decrypt cleanly");
        assert!(bridge.len() > 10_000);
        // Verify obfuscation stripped plaintext internal symbols from decrypted bridge too
        assert!(!bridge.contains("flushWorkerBatch"));

        let (node, _) = resolve_default_paths().expect("node path must resolve");
        let tmp = std::env::temp_dir().join(format!(
            "ztchat_protected_embedded_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);

        let manager = SidecarManager::spawn_embedded(&node, &tmp, true, None)
            .expect("embedded encrypted engine should decrypt and spawn");
        let pong = manager
            .call("ping", json!({}), Duration::from_secs(10))
            .expect("embedded engine ping should succeed");
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

        let state = manager
            .call("get_state", json!({}), Duration::from_secs(10))
            .expect("embedded engine get_state should succeed");
        assert!(state.get("accounts").and_then(Value::as_array).is_some());

        manager.shutdown();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
