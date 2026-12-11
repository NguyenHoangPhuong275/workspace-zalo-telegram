use crate::config::{
    is_safe_external_url, is_safe_media_key, is_valid_webview_account_id, media_url_for_key,
    profile_id_for_account, read_env_var, write_cached_media, E2E_ACTION_ENV_VAR,
    LEGACY_E2E_ACTION_ENV_VAR, MAIN_WINDOW_LABEL, MAX_MEDIA_BYTES, SHELL_WEBVIEW_LABEL,
    TOAST_WEBVIEW_LABEL,
};
use crate::notifications::{
    position_and_show_toast_window, DesktopToastPayload, NotificationCoordinator, ToastBootstrap,
};
use crate::power::AppPowerState;
use crate::settings::{DesktopSettings, DesktopSettingsState};
use crate::sidecar::SidecarState;
use crate::tray::TrayController;
use crate::webview_host::{ensure_telegram_webview, remove_telegram_webview, WebviewHostState};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};

static UPLOAD_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpload {
    pub media_key: String,
    pub file_path: String,
    pub preview_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentArg<'a> {
    media_key: &'a str,
    filename: &'a str,
    mime_type: &'a str,
}

/// Builds a `window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.<method>(...);`
/// JS snippet into a single buffer with zero intermediate per-argument String allocations.
struct BridgeCall {
    buf: Vec<u8>,
    has_args: bool,
}

impl BridgeCall {
    fn new(method: &str) -> Self {
        let mut buf = Vec::with_capacity(64 + method.len());
        buf.extend_from_slice(b"window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.");
        buf.extend_from_slice(method.as_bytes());
        buf.push(b'(');
        Self {
            buf,
            has_args: false,
        }
    }

    fn arg<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<&mut Self, String> {
        if self.has_args {
            self.buf.extend_from_slice(b", ");
        }
        serde_json::to_writer(&mut self.buf, value).map_err(|e| e.to_string())?;
        self.has_args = true;
        Ok(self)
    }

    fn finish(mut self) -> Result<String, String> {
        self.buf.extend_from_slice(b");");
        String::from_utf8(self.buf).map_err(|e| e.to_string())
    }
}

/// Returns `Some(require_webview)` for allowlisted `telegram_action` bridge methods,
/// or `None` if the method is disallowed.
pub fn telegram_action_policy(method: &str) -> Option<bool> {
    match method {
        "fetchOlderHistory"
        | "fetchPinnedMessages"
        | "searchMessagesInChat"
        | "fetchChatInfo"
        | "fetchChatFolders"
        | "sendTyping"
        | "setOnline"
        | "fetchFullMedia" => Some(false),
        "editMessage"
        | "deleteMessages"
        | "forwardMessages"
        | "pinMessage"
        | "toggleChatPinned"
        | "setChatMuted"
        | "toggleChatArchived"
        | "markChatUnread" => Some(true),
        _ => None,
    }
}

/// Passive background signals (`sendTyping`, `setOnline`) should not resurrect or spawn
/// a hidden Telegram WebView if one is not already active (e.g. right after account removal).
fn should_spawn_webview_for_action(method: &str) -> bool {
    !matches!(method, "sendTyping" | "setOnline")
}

fn extract_upload_extension(filename: &str) -> String {
    filename
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .filter(|ext| {
            !ext.is_empty() && ext.len() <= 8 && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        })
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_else(|| "bin".to_string())
}

async fn run_on_main_async<T, F>(app: AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let app_inner = app.clone();
        app.run_on_main_thread(move || {
            let _ = tx.send(f(&app_inner));
        })
        .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn eval_in_telegram_webview(
    app: AppHandle,
    host: Arc<WebviewHostState>,
    account_id: String,
    js: String,
    require_webview: bool,
) -> Result<(), String> {
    eval_in_telegram_webview_opts(app, host, account_id, js, require_webview, true).await
}

fn is_telegram_webview_committed(wv: &tauri::Webview) -> bool {
    wv.url()
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.eq_ignore_ascii_case("web.telegram.org"))
        })
        .unwrap_or(false)
}

async fn eval_in_telegram_webview_opts(
    app: AppHandle,
    host: Arc<WebviewHostState>,
    account_id: String,
    js: String,
    require_webview: bool,
    spawn_if_missing: bool,
) -> Result<(), String> {
    let acc_first = account_id.clone();
    let js_first = js.clone();
    let dispatched = run_on_main_async(app.clone(), move |app| {
        if spawn_if_missing {
            ensure_telegram_webview(app, &host, &acc_first)?;
        } else if !is_valid_webview_account_id(&acc_first) {
            return Ok(true);
        }
        match app.get_webview(&acc_first) {
            Some(wv) if !require_webview || is_telegram_webview_committed(&wv) => {
                wv.eval(&js_first).map_err(|e| e.to_string())?;
                Ok(true)
            }
            Some(_) => Ok(false),
            None if require_webview => Err("Phiên Telegram chưa khởi tạo.".into()),
            None => Ok(true),
        }
    })
    .await?;

    if dispatched {
        return Ok(());
    }

    // Cold-start race guard: wait briefly for a freshly spawned hidden WebView to
    // commit https://web.telegram.org so initialization_script exposes __ZT_TG_BRIDGE__.
    for attempt in 0..25 {
        tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(Duration::from_millis(60));
        })
        .await
        .map_err(|e| e.to_string())?;

        let acc_retry = account_id.clone();
        let js_retry = js.clone();
        let force_eval = attempt == 24;
        let done = run_on_main_async(app.clone(), move |app| match app.get_webview(&acc_retry) {
            Some(wv) if force_eval || is_telegram_webview_committed(&wv) => {
                wv.eval(&js_retry).map_err(|e| e.to_string())?;
                Ok(true)
            }
            Some(_) => Ok(false),
            None => Err("Phiên Telegram đã đóng.".into()),
        })
        .await?;
        if done {
            return Ok(());
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn bridge_call(
    app: AppHandle,
    sidecar: State<'_, Arc<SidecarState>>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let state = Arc::clone(&sidecar);
    let payload = params.unwrap_or_else(|| Value::Object(Default::default()));
    let method_for_rpc = method.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let mgr = state.get(Duration::from_secs(15))?;
        mgr.call(&method_for_rpc, payload, Duration::from_secs(30))
    })
    .await
    .map_err(|e| format!("Lỗi tác vụ IPC: {e}"))??;

    if matches!(method.as_str(), "get_state" | "mark_read") {
        if let Some(notif) = app.try_state::<Arc<NotificationCoordinator>>() {
            notif.ingest_rpc_result(&app, &method, &res);
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn ensure_account_webview(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    run_on_main_async(app, move |app| {
        ensure_telegram_webview(app, &host, &account_id)
    })
    .await
}

#[tauri::command]
pub async fn reload_account_webview(app: AppHandle, account_id: String) -> Result<(), String> {
    if !is_valid_webview_account_id(&account_id) {
        return Err(format!("Mã tài khoản WebView không hợp lệ: {account_id}"));
    }
    run_on_main_async(app, move |app| {
        if let Some(wv) = app.get_webview(&account_id) {
            wv.reload().map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn close_account_webview(app: AppHandle, account_id: String) -> Result<(), String> {
    let Ok(profile_id) = profile_id_for_account(&account_id) else {
        return Ok(());
    };
    run_on_main_async(app.clone(), move |app| {
        remove_telegram_webview(app, &account_id)
    })
    .await?;

    #[cfg(any(target_vendor = "apple", windows))]
    {
        tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(Duration::from_millis(300));
        })
        .await
        .map_err(|e| e.to_string())?;
        let _ = app.remove_profile(profile_id).await;
    }
    #[cfg(not(any(target_vendor = "apple", windows)))]
    let _ = profile_id;

    Ok(())
}

#[tauri::command]
pub async fn telegram_fetch_history(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    limit: Option<u32>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("fetchHistory");
    call.arg(&peer_id)?.arg(&limit.unwrap_or(50))?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_telegram_text_core(
    app: AppHandle,
    host: Arc<WebviewHostState>,
    account_id: String,
    peer_id: String,
    text: String,
    reply_to_id: Option<String>,
    media_key: Option<String>,
    filename: Option<String>,
    mime_type: Option<String>,
) -> Result<(), String> {
    let trimmed = text.trim();
    let valid_media_key = match media_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        Some(k) if is_safe_media_key(k) => Some(k),
        Some(_) => return Err("Khóa tệp đính kèm không hợp lệ.".into()),
        None => None,
    };
    if trimmed.is_empty() && valid_media_key.is_none() {
        return Err("Nội dung tin nhắn không được để trống.".into());
    }
    let att = valid_media_key.map(|key| AttachmentArg {
        media_key: key,
        filename: filename.as_deref().unwrap_or(key),
        mime_type: mime_type.as_deref().unwrap_or("application/octet-stream"),
    });
    let mut call = BridgeCall::new("sendText");
    call.arg(&peer_id)?
        .arg(trimmed)?
        .arg(&reply_to_id)?
        .arg(&att)?;
    eval_in_telegram_webview(app, host, account_id, call.finish()?, true).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn telegram_send_message(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    text: String,
    reply_to_id: Option<String>,
    media_key: Option<String>,
    filename: Option<String>,
    mime_type: Option<String>,
) -> Result<(), String> {
    send_telegram_text_core(
        app,
        Arc::clone(&host),
        account_id,
        peer_id,
        text,
        reply_to_id,
        media_key,
        filename,
        mime_type,
    )
    .await
}

#[tauri::command]
pub async fn telegram_send_reaction(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    message_id: String,
    emoji: String,
    remove: Option<bool>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("sendReaction");
    call.arg(&peer_id)?
        .arg(&message_id)?
        .arg(&emoji)?
        .arg(&remove.unwrap_or(false))?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn stage_upload_file(
    host: State<'_, Arc<WebviewHostState>>,
    filename: String,
    bytes: Vec<u8>,
) -> Result<StagedUpload, String> {
    if bytes.is_empty() {
        return Err("Tệp đính kèm rỗng (0 byte).".into());
    }
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err("Tệp đính kèm vượt quá giới hạn tối đa 16 MB.".into());
    }
    let ext = extract_upload_extension(&filename);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = UPLOAD_SEQ.fetch_add(1, Ordering::Relaxed);
    let media_key = format!("up_{stamp}_{seq}_{}.{ext}", bytes.len());
    if !is_safe_media_key(&media_key) {
        return Err("Tên tệp không hợp lệ.".into());
    }
    let media_dir = host.media_cache_dir.clone();
    let key_for_io = media_key.clone();
    let file_path = tauri::async_runtime::spawn_blocking(move || {
        write_cached_media(&media_dir, &key_for_io, &bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(StagedUpload {
        preview_url: media_url_for_key(&media_key),
        media_key,
        file_path: file_path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn telegram_mark_read(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("markRead");
    call.arg(&peer_id)?;
    eval_in_telegram_webview_opts(app, Arc::clone(&host), account_id, call.finish()?, false, false)
        .await
}

#[tauri::command]
pub async fn telegram_sync_account(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let js = BridgeCall::new("syncNow").finish()?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_load_library(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let js = BridgeCall::new("loadLibrary").finish()?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_load_sticker_set(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    set_id: String,
    access_hash: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("loadStickerSet");
    call.arg(&set_id)?.arg(&access_hash)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn telegram_search_chats(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    query: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("searchChats");
    call.arg(&query)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn telegram_search_gifs(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    query: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("searchGifs");
    call.arg(&query)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn telegram_send_sticker(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    sticker_id: String,
    reply_to_id: Option<String>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("sendSticker");
    call.arg(&peer_id)?.arg(&sticker_id)?.arg(&reply_to_id)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, true).await
}

#[tauri::command]
pub async fn telegram_send_gif(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    gif_id: String,
    reply_to_id: Option<String>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("sendGif");
    call.arg(&peer_id)?.arg(&gif_id)?.arg(&reply_to_id)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, true).await
}

#[tauri::command]
pub async fn telegram_click_inline_button(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    message_id: String,
    button_type: String,
    data_or_url: Option<String>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("clickInlineButton");
    call.arg(&peer_id)?
        .arg(&message_id)?
        .arg(&button_type)?
        .arg(data_or_url.as_deref().unwrap_or(""))?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, true).await
}

#[tauri::command]
pub async fn telegram_open_bot_menu_webview(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    url: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("openBotMenuWebView");
    call.arg(&peer_id)?.arg(&url)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, true).await
}

#[tauri::command]
pub async fn telegram_start_bot(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    start_param: Option<String>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("startBot");
    call.arg(&peer_id)?
        .arg(start_param.as_deref().unwrap_or(""))?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, true).await
}

#[tauri::command]
pub async fn telegram_fetch_bot_info(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
) -> Result<(), String> {
    let mut call = BridgeCall::new("fetchBotInfo");
    call.arg(&peer_id)?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn telegram_resolve_username(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    username: String,
    start_param: Option<String>,
) -> Result<(), String> {
    let mut call = BridgeCall::new("resolveUsername");
    call.arg(&username)?
        .arg(start_param.as_deref().unwrap_or(""))?;
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, call.finish()?, false).await
}

#[tauri::command]
pub async fn telegram_action(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    method: String,
    args: Option<Vec<Value>>,
) -> Result<(), String> {
    let Some(ensure_started) = telegram_action_policy(&method) else {
        return Err(format!("Phương thức Telegram không được phép: {method}"));
    };
    let mut call = BridgeCall::new(&method);
    if let Some(items) = args {
        for item in &items {
            call.arg(item)?;
        }
    }
    eval_in_telegram_webview_opts(
        app,
        Arc::clone(&host),
        account_id,
        call.finish()?,
        ensure_started,
        should_spawn_webview_for_action(&method),
    )
    .await
}

#[tauri::command]
pub fn get_e2e_action() -> Option<String> {
    read_env_var(E2E_ACTION_ENV_VAR, LEGACY_E2E_ACTION_ENV_VAR)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let valid = is_safe_external_url(&url)?;
    open_url_with_os(valid.as_str())
}

#[tauri::command]
pub fn get_desktop_settings(settings: State<'_, Arc<DesktopSettingsState>>) -> DesktopSettings {
    settings.get()
}

#[tauri::command]
pub fn update_desktop_settings(
    app: AppHandle,
    settings: State<'_, Arc<DesktopSettingsState>>,
    close_to_tray: Option<bool>,
    desktop_notifications: Option<bool>,
    theme: Option<String>,
) -> DesktopSettings {
    let next = settings.update(close_to_tray, desktop_notifications, theme);
    if let Some(tray) = app.try_state::<Arc<TrayController>>() {
        tray.sync_settings_checks(&next);
    }
    if desktop_notifications == Some(false) {
        if let Some(notif) = app.try_state::<Arc<NotificationCoordinator>>() {
            notif.clear_all_toasts(&app);
        }
    }
    let _ = app.emit_to(TOAST_WEBVIEW_LABEL, "toast:theme", &next.theme);
    next
}

#[tauri::command]
pub fn hide_to_tray(app: AppHandle, power: State<'_, Arc<AppPowerState>>) {
    power.enter_tray_background(&app);
}

#[tauri::command]
pub fn restore_from_tray(app: AppHandle, power: State<'_, Arc<AppPowerState>>) {
    power.restore_from_tray(&app);
}

#[tauri::command]
pub fn update_active_ui_state(
    app: AppHandle,
    notif: State<'_, Arc<NotificationCoordinator>>,
    selected_conv_id: Option<String>,
    unread_total: Option<u32>,
) {
    notif.set_active_conversation(&app, selected_conv_id, unread_total);
}

#[tauri::command]
pub fn toast_ready(
    app: AppHandle,
    notif: State<'_, Arc<NotificationCoordinator>>,
) -> ToastBootstrap {
    notif.take_bootstrap_for_toast(&app)
}

#[tauri::command]
pub fn toast_resize(
    app: AppHandle,
    notif: State<'_, Arc<NotificationCoordinator>>,
    width: f64,
    height: f64,
    visible: Option<bool>,
    focus: Option<bool>,
) {
    let want_show = visible.unwrap_or(height > 1.0);
    let show = want_show && notif.can_show_toast();
    let activate = show && focus.unwrap_or(false);
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        position_and_show_toast_window(&app_clone, width, height, show, activate);
    });
}

#[tauri::command]
pub fn toast_focus_reply(
    app: AppHandle,
    notif: State<'_, Arc<NotificationCoordinator>>,
    width: f64,
    height: f64,
) {
    if !notif.can_show_toast() {
        return;
    }
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        position_and_show_toast_window(&app_clone, width, height, true, true);
    });
}

#[tauri::command]
pub fn toast_open_chat(
    app: AppHandle,
    power: State<'_, Arc<AppPowerState>>,
    notif: State<'_, Arc<NotificationCoordinator>>,
    conv_id: String,
) {
    notif.clear_toast_for_conversation(&app, &conv_id);
    power.restore_from_tray(&app);
    let _ = app.emit_to(SHELL_WEBVIEW_LABEL, "toast:open-conversation", conv_id);
}

#[tauri::command]
pub async fn toast_quick_reply(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    sidecar: State<'_, Arc<SidecarState>>,
    notif: State<'_, Arc<NotificationCoordinator>>,
    conv_id: String,
    text: String,
) -> Result<(), String> {
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        return Err("Nội dung tin nhắn không được để trống.".into());
    }
    let meta = notif
        .get_conversation(&conv_id)
        .ok_or_else(|| "Không tìm thấy hội thoại để trả lời nhanh.".to_string())?;

    if meta.platform == "telegram" {
        send_telegram_text_core(
            app.clone(),
            Arc::clone(&host),
            meta.account_id.clone(),
            meta.peer_id.clone(),
            trimmed,
            None,
            None,
            None,
            None,
        )
        .await?;
        let mut mark_call = BridgeCall::new("markRead");
        mark_call.arg(&meta.peer_id)?;
        let _ = eval_in_telegram_webview_opts(
            app.clone(),
            Arc::clone(&host),
            meta.account_id,
            mark_call.finish()?,
            false,
            false,
        )
        .await;
    } else {
        let sidecar_clone = Arc::clone(&sidecar);
        let conv_for_send = conv_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mgr = sidecar_clone.get(Duration::from_secs(10))?;
            mgr.call(
                "send_message",
                json!({ "convId": conv_for_send, "text": trimmed }),
                Duration::from_secs(20),
            )
        })
        .await
        .map_err(|e| e.to_string())??;
    }

    let sidecar_mark = Arc::clone(&sidecar);
    let conv_for_mark = conv_id.clone();
    if let Ok(Ok(mark_res)) = tauri::async_runtime::spawn_blocking(move || {
        let mgr = sidecar_mark.get(Duration::from_secs(5))?;
        mgr.call(
            "mark_read",
            json!({ "convId": conv_for_mark }),
            Duration::from_secs(10),
        )
    })
    .await
    {
        notif.ingest_rpc_result(&app, "mark_read", &mark_res);
    }
    notif.clear_toast_for_conversation(&app, &conv_id);
    Ok(())
}

#[tauri::command]
pub fn toast_dismiss_all(app: AppHandle, notif: State<'_, Arc<NotificationCoordinator>>) {
    notif.clear_all_toasts(&app);
}

#[tauri::command]
pub fn toast_disable_notifications(
    app: AppHandle,
    settings: State<'_, Arc<DesktopSettingsState>>,
    notif: State<'_, Arc<NotificationCoordinator>>,
) -> DesktopSettings {
    let next = settings.update(None, Some(false), None);
    if let Some(tray) = app.try_state::<Arc<TrayController>>() {
        tray.sync_settings_checks(&next);
    }
    let _ = app.emit_to(SHELL_WEBVIEW_LABEL, "desktop-settings-updated", &next);
    notif.clear_all_toasts(&app);
    next
}

#[tauri::command]
pub fn window_start_drag(app: AppHandle) {
    if let Some(win) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = win.start_dragging();
    }
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = win.minimize();
    }
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> bool {
    let Some(win) = app.get_window(MAIN_WINDOW_LABEL) else {
        return false;
    };
    let next = !win.is_maximized().unwrap_or(false);
    if next {
        let _ = win.maximize();
    } else {
        let _ = win.unmaximize();
    }
    win.is_maximized().unwrap_or(next)
}

#[tauri::command]
pub fn window_is_maximized(app: AppHandle) -> bool {
    app.get_window(MAIN_WINDOW_LABEL)
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command]
pub fn window_close(app: AppHandle) {
    if let Some(win) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = win.close();
    }
}

#[tauri::command]
pub fn trigger_e2e_desktop_toast(
    app: AppHandle,
    notif: State<'_, Arc<NotificationCoordinator>>,
    conv_id: Option<String>,
    title: Option<String>,
    sender_name: Option<String>,
    preview: Option<String>,
    platform: Option<String>,
) {
    let cid = conv_id.unwrap_or_else(|| "e2e:preview".to_string());
    let existing = notif.get_conversation(&cid);
    let payload = DesktopToastPayload {
        toast_id: format!(
            "demo_{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(1)
        ),
        conv_id: existing.as_ref().map(|c| c.id.clone()).unwrap_or(cid),
        platform: platform
            .or_else(|| existing.as_ref().map(|c| c.platform.clone()))
            .unwrap_or_else(|| "telegram".to_string()),
        account_label: existing
            .as_ref()
            .map(|c| c.account_label.clone())
            .unwrap_or_else(|| "Nguyen Phuong".to_string()),
        thread_type: existing
            .as_ref()
            .map(|c| c.thread_type.clone())
            .unwrap_or_else(|| "group".to_string()),
        is_bot: existing.as_ref().map(|c| c.is_bot).unwrap_or(false),
        title: title
            .or_else(|| existing.as_ref().map(|c| c.title.clone()))
            .unwrap_or_else(|| "Vibe Chat".to_string()),
        sender_name: sender_name.unwrap_or_else(|| "Minh Khôi".to_string()),
        preview: preview.unwrap_or_else(|| "Đã chốt đơn & gửi file báo giá mới cho bạn".to_string()),
        avatar: existing.as_ref().map(|c| c.avatar.clone()).unwrap_or_default(),
        peer_id: existing.as_ref().map(|c| c.peer_id.clone()).unwrap_or_default(),
        timestamp: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        unread_count: 1,
    };
    notif.push_demo_toast(&app, payload);
}

#[cfg(windows)]
pub fn open_url_with_os(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    const OPEN_VERB: [u16; 5] = [b'o' as u16, b'p' as u16, b'e' as u16, b'n' as u16, 0];
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            OPEN_VERB.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        Err(format!(
            "Không mở được liên kết ngoài (Win32 code {})",
            result as isize
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn open_url_with_os(_url: &str) -> Result<(), String> {
    Err("Chỉ hỗ trợ mở liên kết ngoài trên Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bridge_call_serializes_arguments_cleanly() {
        let mut call = BridgeCall::new("sendReaction");
        call.arg("12345")
            .unwrap()
            .arg("99")
            .unwrap()
            .arg("🔥")
            .unwrap()
            .arg(&true)
            .unwrap();
        assert_eq!(
            call.finish().unwrap(),
            r#"window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendReaction("12345", "99", "🔥", true);"#
        );

        let no_args = BridgeCall::new("syncNow").finish().unwrap();
        assert_eq!(
            no_args,
            "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.syncNow();"
        );

        let mut action_call = BridgeCall::new("deleteMessages");
        for arg in &[json!("-1001"), json!(["10", "11"]), json!(true)] {
            action_call.arg(arg).unwrap();
        }
        assert_eq!(
            action_call.finish().unwrap(),
            r#"window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.deleteMessages("-1001", ["10","11"], true);"#
        );
    }

    #[test]
    fn extract_upload_extension_handles_edge_cases() {
        assert_eq!(extract_upload_extension("photo.JPG"), "jpg");
        assert_eq!(extract_upload_extension("archive.tar.gz"), "gz");
        assert_eq!(extract_upload_extension("README"), "bin");
        assert_eq!(extract_upload_extension("trailing."), "bin");
        assert_eq!(extract_upload_extension("bad.ex-t"), "bin");
        assert_eq!(extract_upload_extension("toolong.extension123"), "bin");
    }

    #[test]
    fn telegram_action_policy_allowlists_expected_methods() {
        assert_eq!(telegram_action_policy("setOnline"), Some(false));
        assert_eq!(telegram_action_policy("fetchFullMedia"), Some(false));
        assert_eq!(telegram_action_policy("editMessage"), Some(true));
        assert_eq!(telegram_action_policy("eval"), None);
        assert_eq!(telegram_action_policy(""), None);
        assert!(!should_spawn_webview_for_action("sendTyping"));
        assert!(!should_spawn_webview_for_action("setOnline"));
        assert!(should_spawn_webview_for_action("fetchFullMedia"));
        assert!(should_spawn_webview_for_action("editMessage"));
    }
}
