use crate::config::{
    MAIN_WINDOW_LABEL, SHELL_WEBVIEW_LABEL, TOAST_WEBVIEW_LABEL, TOAST_WINDOW_LABEL,
};
use crate::crypto::generate_hex_token_32;
use crate::sidecar::SidecarState;
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundModeEvent {
    pub background: bool,
    pub tray_hidden: bool,
}

pub struct AppPowerState {
    in_background_tray: AtomicBool,
    is_main_minimized: AtomicBool,
    is_main_focused: AtomicBool,
    user_requested_quit: AtomicBool,
    trim_gen: AtomicU64,
    wake_file: PathBuf,
}

impl AppPowerState {
    pub fn new(wake_file: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            in_background_tray: AtomicBool::new(false),
            is_main_minimized: AtomicBool::new(false),
            is_main_focused: AtomicBool::new(true),
            user_requested_quit: AtomicBool::new(false),
            trim_gen: AtomicU64::new(0),
            wake_file,
        })
    }

    pub fn is_exit_requested(&self) -> bool {
        self.user_requested_quit.load(Ordering::Acquire)
    }

    pub fn request_full_exit(&self) {
        self.user_requested_quit.store(true, Ordering::Release);
        let _ = std::fs::remove_file(&self.wake_file);
    }

    pub fn is_tray_hidden(&self) -> bool {
        self.in_background_tray.load(Ordering::Acquire)
    }

    pub fn is_main_actively_focused(&self) -> bool {
        !self.in_background_tray.load(Ordering::Acquire)
            && !self.is_main_minimized.load(Ordering::Acquire)
            && self.is_main_focused.load(Ordering::Acquire)
    }

    pub fn set_main_focused(&self, app: &AppHandle, focused: bool) {
        self.is_main_focused.store(focused, Ordering::Release);
        if focused && !self.in_background_tray.load(Ordering::Acquire) {
            self.trim_gen.fetch_add(1, Ordering::AcqRel);
            set_shell_and_toast_memory_normal(app);
        }
    }

    pub fn enter_tray_background(&self, app: &AppHandle) {
        let was_tray = self.in_background_tray.swap(true, Ordering::AcqRel);
        self.is_main_focused.store(false, Ordering::Release);
        let gen = self.trim_gen.fetch_add(1, Ordering::AcqRel) + 1;

        if let Some(win) = app.get_window(MAIN_WINDOW_LABEL) {
            let _ = win.set_skip_taskbar(true);
            let _ = win.hide();
        }
        let _ = app.emit_to(
            SHELL_WEBVIEW_LABEL,
            "app:background-mode",
            BackgroundModeEvent {
                background: true,
                tray_hidden: true,
            },
        );
        if !was_tray {
            self.schedule_background_compaction(app.clone(), gen, true);
        }
    }

    pub fn on_window_minimized_changed(&self, app: &AppHandle, minimized: bool) {
        let prev = self.is_main_minimized.swap(minimized, Ordering::AcqRel);
        if prev == minimized {
            return;
        }
        if minimized {
            self.is_main_focused.store(false, Ordering::Release);
            let gen = self.trim_gen.fetch_add(1, Ordering::AcqRel) + 1;
            let _ = app.emit_to(
                SHELL_WEBVIEW_LABEL,
                "app:background-mode",
                BackgroundModeEvent {
                    background: true,
                    tray_hidden: false,
                },
            );
            self.schedule_background_compaction(app.clone(), gen, false);
        } else if !self.in_background_tray.load(Ordering::Acquire) {
            self.trim_gen.fetch_add(1, Ordering::AcqRel);
            set_shell_and_toast_memory_normal(app);
            let _ = app.emit_to(
                SHELL_WEBVIEW_LABEL,
                "app:background-mode",
                BackgroundModeEvent {
                    background: false,
                    tray_hidden: false,
                },
            );
        }
    }

    pub fn restore_from_tray(&self, app: &AppHandle) {
        let was_bg = self.in_background_tray.swap(false, Ordering::AcqRel);
        let was_min = self.is_main_minimized.swap(false, Ordering::AcqRel);
        self.is_main_focused.store(true, Ordering::Release);
        self.trim_gen.fetch_add(1, Ordering::AcqRel);

        let app_clone = app.clone();
        let _ = app.run_on_main_thread(move || {
            set_shell_and_toast_memory_normal(&app_clone);
            if let Some(win) = app_clone.get_window(MAIN_WINDOW_LABEL) {
                let _ = win.set_skip_taskbar(false);
                if was_min || win.is_minimized().unwrap_or(false) {
                    let _ = win.unminimize();
                }
                let _ = win.show();
                let _ = win.set_focus();
            }
            if let Some(shell) = app_clone.get_webview(SHELL_WEBVIEW_LABEL) {
                let _ = shell.set_focus();
            }
            if was_bg || was_min {
                let _ = app_clone.emit_to(
                    SHELL_WEBVIEW_LABEL,
                    "app:background-mode",
                    BackgroundModeEvent {
                        background: false,
                        tray_hidden: false,
                    },
                );
            }
        });
    }

    pub fn force_trim_now(&self, app: &AppHandle) {
        let gen = self.trim_gen.load(Ordering::Acquire);
        self.schedule_background_compaction(app.clone(), gen, true);
    }

    fn schedule_background_compaction(&self, app: AppHandle, expected_gen: u64, aggressive: bool) {
        let state_handle = app.try_state::<Arc<AppPowerState>>().map(|s| Arc::clone(&s));
        std::thread::Builder::new()
            .name("ztchat-power-trim".into())
            .spawn(move || {
                // Allow frontend DOM cleanup (180ms) before asking V8/WebView2 to release caches.
                std::thread::sleep(Duration::from_millis(if aggressive { 220 } else { 700 }));
                if let Some(ref ps) = state_handle {
                    if ps.trim_gen.load(Ordering::Acquire) != expected_gen {
                        return;
                    }
                }

                if let Some(sidecar) = app.try_state::<Arc<SidecarState>>() {
                    if let Ok(mgr) = sidecar.get(Duration::from_secs(2)) {
                        let _ = mgr.call("compact_memory", json!({ "aggressive": aggressive }), Duration::from_secs(5));
                    }
                }

                let app_for_wv = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let toast_visible = app_for_wv
                        .get_webview_window(TOAST_WINDOW_LABEL)
                        .and_then(|w| w.is_visible().ok())
                        .unwrap_or(false);
                    for (label, webview) in app_for_wv.webviews() {
                        if label == TOAST_WEBVIEW_LABEL && toast_visible {
                            continue;
                        }
                        if label == SHELL_WEBVIEW_LABEL
                            || label == TOAST_WEBVIEW_LABEL
                            || aggressive
                        {
                            set_webview_memory_low(&webview, true);
                        }
                    }
                });

                std::thread::sleep(Duration::from_millis(160));
                if let Some(ref ps) = state_handle {
                    if ps.trim_gen.load(Ordering::Acquire) != expected_gen {
                        return;
                    }
                }
                trim_process_tree_working_set();

                // Second delayed OS working-set trim to catch deferred Chromium Blink/V8 sweep pages.
                if aggressive {
                    std::thread::sleep(Duration::from_secs(6));
                    if let Some(ref ps) = state_handle {
                        if ps.trim_gen.load(Ordering::Acquire) != expected_gen
                            || !ps.in_background_tray.load(Ordering::Acquire)
                        {
                            return;
                        }
                    }
                    trim_process_tree_working_set();
                }
            })
            .ok();
    }
}

pub fn set_webview_memory_low(webview: &tauri::Webview, low: bool) {
    #[cfg(windows)]
    {
        let _ = webview.with_webview(move |pw| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;

            if let Ok(core) = unsafe { pw.controller().CoreWebView2() } {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let level = if low {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                    } else {
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                    };
                    unsafe {
                        let _ = wv19.SetMemoryUsageTargetLevel(level);
                    }
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, low);
    }
}

/// Synchronizes the WebView2 controller visibility flag (`ICoreWebView2Controller::SetIsVisible`)
/// so windows shown via Win32 `SW_SHOWNOACTIVATE` / `SetWindowPos` immediately paint frames.
pub fn set_webview_visible(webview: &tauri::Webview, visible: bool) {
    #[cfg(windows)]
    {
        let _ = webview.with_webview(move |pw| unsafe {
            let _ = pw.controller().SetIsVisible(visible);
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, visible);
    }
}

fn set_shell_and_toast_memory_normal(app: &AppHandle) {
    if let Some(shell) = app.get_webview(SHELL_WEBVIEW_LABEL) {
        set_webview_memory_low(&shell, false);
    }
    for (label, wv) in app.webviews() {
        if label.starts_with("tg_web_") {
            set_webview_memory_low(&wv, false);
        }
    }
}

/// Releases cold working-set pages across the entire ZTChat process tree
/// (`ZTChat.exe`, `node.exe`, `msedgewebview2.exe`) using Win32 `K32EmptyWorkingSet`.
pub fn trim_process_tree_working_set() -> usize {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::ProcessStatus::K32EmptyWorkingSet;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
        };

        let root_pid = std::process::id();
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap == INVALID_HANDLE_VALUE {
            return 0;
        }

        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        if unsafe { Process32FirstW(snap, &mut entry) } != 0 {
            loop {
                if entry.th32ProcessID != entry.th32ParentProcessID {
                    children
                        .entry(entry.th32ParentProcessID)
                        .or_default()
                        .push(entry.th32ProcessID);
                }
                if unsafe { Process32NextW(snap, &mut entry) } == 0 {
                    break;
                }
            }
        }
        unsafe { CloseHandle(snap) };

        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        visited.insert(root_pid);
        queue.push_back(root_pid);
        let mut trimmed = 0usize;

        while let Some(pid) = queue.pop_front() {
            let h = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA,
                    0,
                    pid,
                )
            };
            if !h.is_null() {
                let ok = unsafe { K32EmptyWorkingSet(h) } != 0;
                unsafe { CloseHandle(h) };
                if ok {
                    trimmed += 1;
                }
            }
            if let Some(kids) = children.get(&pid) {
                for &kid in kids {
                    if visited.insert(kid) {
                        queue.push_back(kid);
                    }
                }
            }
        }
        trimmed
    }
    #[cfg(not(windows))]
    {
        0
    }
}

pub enum WakeBindOutcome {
    ExistingWoken,
    Bound(TcpListener, String),
    BindUnavailable,
}

/// Tries to notify an already-running ZTChat instance via its local wake file.
/// Returns `ExistingWoken` only when a live running instance replied `"OK"`;
/// otherwise binds a new loopback wake listener.
pub fn try_wake_existing_or_bind(wake_file: &Path) -> WakeBindOutcome {
    if let Ok(raw) = std::fs::read_to_string(wake_file) {
        let trimmed = raw.trim();
        if let Some((port_s, token)) = trimmed.split_once(':') {
            if let Ok(port) = port_s.parse::<u16>() {
                let addr: std::net::SocketAddr = ([127, 0, 0, 1], port).into();
                if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
                    if stream
                        .write_all(format!("{token}:SHOW\n").as_bytes())
                        .is_ok()
                    {
                        let _ = stream.flush();
                        let mut resp = String::new();
                        let mut reader = BufReader::new(&stream);
                        if reader.read_line(&mut resp).is_ok() && resp.trim() == "OK" {
                            return WakeBindOutcome::ExistingWoken;
                        }
                    }
                }
            }
        }
    }

    let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
        return WakeBindOutcome::BindUnavailable;
    };
    let Ok(addr) = listener.local_addr() else {
        return WakeBindOutcome::BindUnavailable;
    };
    let port = addr.port();
    let token = generate_hex_token_32();
    if let Some(parent) = wake_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(wake_file, format!("{port}:{token}\n"));
    WakeBindOutcome::Bound(listener, token)
}

pub fn spawn_wake_server(listener: TcpListener, expected_token: String, app: AppHandle) {
    std::thread::Builder::new()
        .name("ztchat-wake-listener".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                let mut line = String::new();
                let mut reader = BufReader::new(&stream);
                if reader.read_line(&mut line).is_ok() {
                    let trimmed = line.trim();
                    if let Some((tok, cmd)) = trimmed.split_once(':') {
                        if crate::crypto::constant_time_eq(tok.as_bytes(), expected_token.as_bytes())
                            && cmd == "SHOW"
                        {
                            let mut s = stream;
                            let _ = s.write_all(b"OK\n");
                            let _ = s.flush();
                            if let Some(power) = app.try_state::<Arc<AppPowerState>>() {
                                power.restore_from_tray(&app);
                            }
                        }
                    }
                }
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_process_tree_trims_current_process_cleanly() {
        let count = trim_process_tree_working_set();
        #[cfg(windows)]
        assert!(count >= 1, "expected at least current process to be trimmed");
        #[cfg(not(windows))]
        assert_eq!(count, 0);
    }

    #[test]
    fn single_instance_wake_roundtrip_wakes_running_listener() {
        let dir = std::env::temp_dir().join(format!("ztchat_wake_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let wake = dir.join("ztchat.wake");

        let (listener, token) = match try_wake_existing_or_bind(&wake) {
            WakeBindOutcome::Bound(l, t) => (l, t),
            other => panic!("first instance must bind wake port, got {}", matches!(other, WakeBindOutcome::ExistingWoken)),
        };
        let port = listener.local_addr().unwrap().port();
        assert!(port > 0);
        assert!(wake.is_file());

        // Spawn dummy acceptor matching wake protocol
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            assert_eq!(line.trim(), format!("{token}:SHOW"));
            stream.write_all(b"OK\n").unwrap();
        });

        assert!(matches!(
            try_wake_existing_or_bind(&wake),
            WakeBindOutcome::ExistingWoken
        ));
        handle.join().unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }
}
