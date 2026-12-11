use crate::commands::open_url_with_os;
use crate::config::{
    browser_args_for_ui, is_allowed_telegram_url, is_debug_enabled, is_valid_webview_account_id,
    media_cache_dir, profile_id_for_account, shared_webview_data_dir, APP_NAME,
    DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT,
    MIN_WINDOW_WIDTH, SHELL_PROFILE_ID, SHELL_WEBVIEW_LABEL, TELEGRAM_WEB_URL,
};
use crate::crypto::load_telegram_bridge_script;
use crate::power::AppPowerState;
use crate::settings::DesktopSettingsState;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::{Color, WindowBuilder};
use tauri::{
    App, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, Size,
    WebviewUrl, Window, WindowEvent,
};
use url::Url;

/// Theme background matching `#0e1621` in `index.html` and `src/styles.css`.
const APP_BG_COLOR: Color = Color(14, 22, 33, 255);

pub struct WebviewHostState {
    pub base_data_dir: PathBuf,
    pub shared_webview_dir: PathBuf,
    pub media_cache_dir: PathBuf,
}

impl WebviewHostState {
    pub fn new(base_data_dir: PathBuf) -> Self {
        let shared_webview_dir = shared_webview_data_dir(&base_data_dir);
        let media_cache_dir = media_cache_dir(&base_data_dir);
        Self {
            base_data_dir,
            shared_webview_dir,
            media_cache_dir,
        }
    }
}

fn open_http_external(url: &Url) {
    if matches!(url.scheme(), "http" | "https") && !url.host_str().unwrap_or("").is_empty() {
        let _ = open_url_with_os(url.as_str());
    }
}

fn window_logical_size(window: &Window) -> Result<(f64, f64), String> {
    let phys = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let logical: LogicalSize<f64> = phys.to_logical(scale);
    Ok((logical.width.max(320.0), logical.height.max(240.0)))
}

fn shell_rect(win_w: f64, win_h: f64) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(0.0, 0.0)),
        size: Size::Logical(LogicalSize::new(win_w, win_h)),
    }
}

pub fn setup_main_window(app: &mut App, base_data_dir: PathBuf) -> Result<(), String> {
    let host_state = Arc::new(WebviewHostState::new(base_data_dir));
    std::fs::create_dir_all(&host_state.shared_webview_dir).map_err(|e| e.to_string())?;
    let shared_data_dir = host_state.shared_webview_dir.clone();
    app.manage(host_state);

    let window = WindowBuilder::new(app, MAIN_WINDOW_LABEL)
        .title(APP_NAME)
        .inner_size(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
        .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        .decorations(false)
        .shadow(true)
        .center()
        .visible(false)
        .background_color(APP_BG_COLOR)
        .build()
        .map_err(|e| e.to_string())?;

    let window_shown = Arc::new(AtomicBool::new(false));
    let shown_on_load = Arc::clone(&window_shown);
    let app_for_shell_load = app.handle().clone();
    let mut shell_builder = WebviewBuilder::new(
        SHELL_WEBVIEW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .background_color(APP_BG_COLOR)
    .data_directory(shared_data_dir)
    .profile_identifier(SHELL_PROFILE_ID)
    .on_page_load(move |_wv, payload| {
        if let PageLoadEvent::Finished = payload.event() {
            if !shown_on_load.swap(true, Ordering::AcqRel) {
                if let Some(win) = app_for_shell_load.get_window(MAIN_WINDOW_LABEL) {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        }
    });

    #[cfg(windows)]
    {
        shell_builder = shell_builder.additional_browser_args(browser_args_for_ui());
    }

    let (w, h) = window_logical_size(&window)?;
    window
        .add_child(
            shell_builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(w, h),
        )
        .map_err(|e| e.to_string())?;

    let app_handle = app.handle().clone();
    let app_fallback = app.handle().clone();
    std::thread::Builder::new()
        .name("window-show-fallback".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(650));
            if window_shown.load(Ordering::Acquire) {
                return;
            }
            let app_inner = app_fallback.clone();
            let _ = app_fallback.run_on_main_thread(move || {
                if let Some(win) = app_inner.get_window(MAIN_WINDOW_LABEL) {
                    if !win.is_visible().unwrap_or(true) {
                        let _ = win.show();
                    }
                }
            });
        })
        .ok();

    let app_events = app_handle.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            let should_tray = app_events
                .try_state::<Arc<DesktopSettingsState>>()
                .map(|s| s.close_to_tray_enabled())
                .unwrap_or(true);
            let exit_requested = app_events
                .try_state::<Arc<AppPowerState>>()
                .map(|p| p.is_exit_requested())
                .unwrap_or(false);
            if should_tray && !exit_requested {
                api.prevent_close();
                if let Some(power) = app_events.try_state::<Arc<AppPowerState>>() {
                    power.enter_tray_background(&app_events);
                }
            }
        }
        WindowEvent::Focused(focused) => {
            if let Some(power) = app_events.try_state::<Arc<AppPowerState>>() {
                power.set_main_focused(&app_events, *focused);
            }
        }
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            let _ = relayout_all(&app_events);
            if let Some(win) = app_events.get_window(MAIN_WINDOW_LABEL) {
                let maximized = win.is_maximized().unwrap_or(false);
                let _ = app_events.emit_to(SHELL_WEBVIEW_LABEL, "window:maximized", maximized);
                let minimized = win.is_minimized().unwrap_or(false);
                if let Some(power) = app_events.try_state::<Arc<AppPowerState>>() {
                    power.on_window_minimized_changed(&app_events, minimized);
                }
            }
        }
        _ => {}
    });

    Ok(())
}

pub fn relayout_all(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_window(MAIN_WINDOW_LABEL) else {
        return Ok(());
    };
    let (w, h) = window_logical_size(&window)?;

    if let Some(shell) = app.get_webview(SHELL_WEBVIEW_LABEL) {
        let _ = shell.set_bounds(shell_rect(w, h));
    }
    Ok(())
}

pub fn ensure_telegram_webview(
    app: &AppHandle,
    host: &WebviewHostState,
    account_id: &str,
) -> Result<(), String> {
    let profile_id = profile_id_for_account(account_id)?;
    if app.get_webview(account_id).is_some() {
        return Ok(());
    }

    if !host.shared_webview_dir.is_dir() {
        std::fs::create_dir_all(&host.shared_webview_dir).map_err(|e| e.to_string())?;
    }
    let window = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Không tìm thấy cửa sổ chính.".to_string())?;

    let tg_url = Url::parse(TELEGRAM_WEB_URL).map_err(|e| e.to_string())?;
    let acc_for_nav = account_id.to_string();
    let debug_flag = if is_debug_enabled() { "true" } else { "false" };
    let bridge_src = load_telegram_bridge_script()?
        .replace("__ACCOUNT_ID__", account_id)
        .replace("__DEBUG_ENABLED__", debug_flag);
    let account_json = serde_json::to_string(account_id).map_err(|e| e.to_string())?;
    let init_script = format!(
        "window.__ZT_BRIDGE_CFG__={{accountId:{account_json},debug:{debug_flag}}};\n{bridge_src}"
    );

    let mut builder = WebviewBuilder::new(account_id, WebviewUrl::External(tg_url))
        .background_color(APP_BG_COLOR)
        .data_directory(host.shared_webview_dir.clone())
        .profile_identifier(profile_id)
        .initialization_script(&init_script)
        .on_navigation(move |url| {
            if is_allowed_telegram_url(url) {
                true
            } else {
                if matches!(url.scheme(), "http" | "https") {
                    open_http_external(url);
                } else if is_debug_enabled() {
                    eprintln!("[tg-wv:{acc_for_nav}] blocked scheme {}", url.scheme());
                }
                false
            }
        })
        .on_new_window(|url, _features| {
            open_http_external(&url);
            NewWindowResponse::Deny
        });

    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(browser_args_for_ui());
    }

    // Permanently hidden 1x1 headless background protocol engine
    let wv = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|e| format!("Không thể khởi tạo phiên nền Telegram: {e}"))?;
    let _ = wv.hide();

    Ok(())
}

pub fn remove_telegram_webview(app: &AppHandle, account_id: &str) -> Result<(), String> {
    if !is_valid_webview_account_id(account_id) {
        return Ok(());
    }
    if let Some(wv) = app.get_webview(account_id) {
        let _ = wv.hide();
        let _ = wv.close();
    }
    Ok(())
}
