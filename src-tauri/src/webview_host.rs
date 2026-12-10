use crate::commands::open_url_with_os;
use crate::config::{
    browser_args_for_ui, is_allowed_telegram_url, parse_unread_from_title,
    profile_id_for_account, shared_webview_data_dir, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, RAIL_WIDTH_LOGICAL, SHELL_PROFILE_ID,
    SHELL_WEBVIEW_LABEL, TELEGRAM_WEB_URL,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::{Color, WindowBuilder};
use tauri::{
    App, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, Size,
    WebviewUrl, Window, WindowEvent,
};
use url::Url;

pub const EMBED_TOP_BAR_HEIGHT_LOGICAL: f64 = 46.0;

/// Routes unauthenticated Telegram WebA QR generation directly to Telegram's
/// Asia-Pacific DC5 (Singapore, `zws5.web.telegram.org`, ~190ms RTT from Vietnam)
/// instead of defaulting to DC2 Europe (~6,900ms handshake latency).
/// Logged-in sessions (`node.sessionData` present) are never modified.
const TELEGRAM_ASIA_DC_INIT_SCRIPT: &str = r#"
(function () {
  if (location.hostname !== 'web.telegram.org') return;
  const origPost = Worker.prototype.postMessage;
  function patchInitPayload(node, depth) {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if ('isWebmSupported' in node && 'maxBufferSize' in node) {
      if (!node.sessionData && !node.dcId) {
        node.dcId = 5;
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) patchInitPayload(node[i], depth + 1);
    } else {
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) patchInitPayload(node[keys[i]], depth + 1);
    }
  }
  Worker.prototype.postMessage = function (message, transfer) {
    try { patchInitPayload(message, 0); } catch (_) {}
    return arguments.length > 1
      ? origPost.call(this, message, transfer)
      : origPost.call(this, message);
  };
})();
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedWebviewEvent {
    pub account_id: String,
    pub status: Option<String>,
    pub unread_count: Option<u32>,
    pub title: Option<String>,
}

pub struct WebviewHostState {
    pub base_data_dir: PathBuf,
    pub spawned: Mutex<HashSet<String>>,
    pub active_account_id: Mutex<Option<String>>,
    pub overlay_open: Mutex<bool>,
}

impl WebviewHostState {
    pub fn new(base_data_dir: PathBuf) -> Self {
        Self {
            base_data_dir,
            spawned: Mutex::new(HashSet::new()),
            active_account_id: Mutex::new(None),
            overlay_open: Mutex::new(false),
        }
    }
}

fn window_logical_size(window: &Window) -> Result<(f64, f64), String> {
    let phys = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let logical: LogicalSize<f64> = phys.to_logical(scale);
    Ok((logical.width.max(320.0), logical.height.max(240.0)))
}

fn embedded_rect(win_w: f64, win_h: f64) -> Rect {
    let w = (win_w - RAIL_WIDTH_LOGICAL).max(200.0);
    let h = (win_h - EMBED_TOP_BAR_HEIGHT_LOGICAL).max(180.0);
    Rect {
        position: Position::Logical(LogicalPosition::new(
            RAIL_WIDTH_LOGICAL,
            EMBED_TOP_BAR_HEIGHT_LOGICAL,
        )),
        size: Size::Logical(LogicalSize::new(w, h)),
    }
}

fn shell_rect(win_w: f64, win_h: f64) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(0.0, 0.0)),
        size: Size::Logical(LogicalSize::new(win_w, win_h)),
    }
}

pub fn setup_main_window(app: &mut App, base_data_dir: PathBuf) -> Result<(), String> {
    let shared_data_dir = shared_webview_data_dir(&base_data_dir);
    std::fs::create_dir_all(&shared_data_dir).map_err(|e| e.to_string())?;

    let host_state = Arc::new(WebviewHostState::new(base_data_dir));
    app.manage(Arc::clone(&host_state));

    let window = WindowBuilder::new(app, MAIN_WINDOW_LABEL)
        .title("Zalo & Telegram Chat Hub")
        .inner_size(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
        .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        .center()
        .background_color(Color(13, 16, 20, 255))
        .build()
        .map_err(|e| e.to_string())?;

    let mut shell_builder = WebviewBuilder::new(
        SHELL_WEBVIEW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .background_color(Color(13, 16, 20, 255))
    .data_directory(shared_data_dir)
    .profile_identifier(SHELL_PROFILE_ID);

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
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            let _ = relayout_all(&app_handle);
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

    let Some(host) = app.try_state::<Arc<WebviewHostState>>() else {
        return Ok(());
    };
    let ids: Vec<String> = host
        .spawned
        .lock()
        .map(|s| s.iter().cloned().collect())
        .unwrap_or_default();

    let rect = embedded_rect(w, h);
    for id in ids {
        if let Some(wv) = app.get_webview(&id) {
            let _ = wv.set_bounds(rect);
        }
    }
    Ok(())
}

pub fn ensure_telegram_webview(
    app: &AppHandle,
    host: &Arc<WebviewHostState>,
    account_id: &str,
) -> Result<(), String> {
    let profile_id = profile_id_for_account(account_id)?;
    if app.get_webview(account_id).is_some() {
        if let Ok(mut set) = host.spawned.lock() {
            set.insert(account_id.to_string());
        }
        return Ok(());
    }

    let shared_data_dir = shared_webview_data_dir(&host.base_data_dir);
    std::fs::create_dir_all(&shared_data_dir).map_err(|e| e.to_string())?;
    let window = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Không tìm thấy cửa sổ chính.".to_string())?;

    let tg_url = Url::parse(TELEGRAM_WEB_URL).map_err(|e| e.to_string())?;
    let acc_for_nav = account_id.to_string();
    let acc_for_load = account_id.to_string();
    let acc_for_title = account_id.to_string();
    let app_for_load = app.clone();
    let app_for_title = app.clone();

    let mut builder = WebviewBuilder::new(account_id, WebviewUrl::External(tg_url))
        .background_color(Color(13, 16, 20, 255))
        .data_directory(shared_data_dir)
        .profile_identifier(profile_id)
        .initialization_script(TELEGRAM_ASIA_DC_INIT_SCRIPT)
        .on_navigation(move |url| {
            if is_allowed_telegram_url(url) {
                true
            } else {
                if matches!(url.scheme(), "http" | "https") {
                    let _ = open_url_with_os(url.as_str());
                } else {
                    eprintln!("[tg-wv:{acc_for_nav}] blocked scheme {}", url.scheme());
                }
                false
            }
        })
        .on_new_window(|url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = open_url_with_os(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |_wv, payload| {
            if let PageLoadEvent::Finished = payload.event() {
                let _ = app_for_load.emit(
                    "webview:event",
                    EmbeddedWebviewEvent {
                        account_id: acc_for_load.clone(),
                        status: Some("online".into()),
                        unread_count: None,
                        title: None,
                    },
                );
            }
        })
        .on_document_title_changed(move |_wv, title| {
            let unread = parse_unread_from_title(&title);
            let _ = app_for_title.emit(
                "webview:event",
                EmbeddedWebviewEvent {
                    account_id: acc_for_title.clone(),
                    status: Some("online".into()),
                    unread_count: Some(unread),
                    title: Some(title),
                },
            );
        });

    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(browser_args_for_ui());
    }

    let (w, h) = window_logical_size(&window)?;
    let eb = embedded_rect(w, h);
    let wv = window
        .add_child(
            builder,
            LogicalPosition::new(RAIL_WIDTH_LOGICAL, EMBED_TOP_BAR_HEIGHT_LOGICAL),
            match eb.size {
                Size::Logical(ls) => ls,
                _ => LogicalSize::new((w - RAIL_WIDTH_LOGICAL).max(200.0), (h - EMBED_TOP_BAR_HEIGHT_LOGICAL).max(180.0)),
            },
        )
        .map_err(|e| format!("Không thể tạo khung Telegram WebView2: {e}"))?;

    let overlay = host.overlay_open.lock().map(|g| *g).unwrap_or(false);
    let is_active = host
        .active_account_id
        .lock()
        .map(|g| g.as_deref() == Some(account_id))
        .unwrap_or(false);

    if !overlay && is_active {
        let _ = wv.show();
        let _ = wv.set_focus();
    } else {
        let _ = wv.hide();
    }

    if let Ok(mut set) = host.spawned.lock() {
        set.insert(account_id.to_string());
    }
    sync_visibility(app, host)
}

pub fn sync_visibility(app: &AppHandle, host: &Arc<WebviewHostState>) -> Result<(), String> {
    let overlay = host.overlay_open.lock().map(|g| *g).unwrap_or(false);
    let active = host
        .active_account_id
        .lock()
        .map(|g| g.clone())
        .unwrap_or(None);
    let ids: Vec<String> = host
        .spawned
        .lock()
        .map(|s| s.iter().cloned().collect())
        .unwrap_or_default();

    let win_dims = app
        .get_window(MAIN_WINDOW_LABEL)
        .and_then(|win| window_logical_size(&win).ok());

    for id in ids {
        let Some(wv) = app.get_webview(&id) else {
            continue;
        };
        let should_show = !overlay && active.as_deref() == Some(id.as_str());
        if should_show {
            if let Some((w, h)) = win_dims {
                let _ = wv.set_bounds(embedded_rect(w, h));
            }
            let _ = wv.show();
            let _ = wv.set_focus();
        } else {
            let _ = wv.hide();
        }
    }
    Ok(())
}

pub fn remove_telegram_webview(
    app: &AppHandle,
    host: &Arc<WebviewHostState>,
    account_id: &str,
) -> Result<(), String> {
    if let Ok(mut active) = host.active_account_id.lock() {
        if active.as_deref() == Some(account_id) {
            *active = None;
        }
    }
    if let Ok(mut set) = host.spawned.lock() {
        set.remove(account_id);
    }
    if let Some(wv) = app.get_webview(account_id) {
        let _ = wv.hide();
        let _ = wv.close();
    }
    Ok(())
}
