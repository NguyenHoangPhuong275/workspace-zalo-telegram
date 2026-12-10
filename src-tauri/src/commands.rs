use crate::config::{is_safe_external_url, is_safe_media_key, media_cache_dir, profile_id_for_account};
use crate::sidecar::SidecarState;
use crate::webview_host::{ensure_telegram_webview, remove_telegram_webview, WebviewHostState};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpload {
    pub media_key: String,
    pub file_path: String,
    pub preview_url: String,
}

#[tauri::command]
pub async fn bridge_call(
    sidecar: State<'_, Arc<SidecarState>>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let state = Arc::clone(&sidecar);
    let payload = params.unwrap_or(Value::Object(Default::default()));
    tauri::async_runtime::spawn_blocking(move || {
        let mgr = state.get(Duration::from_secs(15))?;
        mgr.call(&method, payload, Duration::from_secs(30))
    })
    .await
    .map_err(|e| format!("Lỗi tác vụ IPC: {e}"))?
}

fn dispatch_main_thread<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

async fn eval_in_telegram_webview(
    app: AppHandle,
    host: Arc<WebviewHostState>,
    account_id: String,
    js: String,
    require_webview: bool,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            match app_inner.get_webview(&account_id) {
                Some(wv) => wv.eval(&js).map_err(|e| e.to_string()),
                None if require_webview => Err("Phiên Telegram chưa khởi tạo.".into()),
                None => Ok(()),
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn json_arg<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ensure_account_webview(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reload_account_webview(app: AppHandle, account_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.reload().map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn close_account_webview(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    let profile_id = profile_id_for_account(&account_id).ok();
    let app_for_close = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app_for_close.clone();
        dispatch_main_thread(&app_for_close, move || {
            remove_telegram_webview(&app_inner, &host, &account_id)
        })?;
        if profile_id.is_some() {
            std::thread::sleep(Duration::from_millis(300));
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;

    #[cfg(any(target_vendor = "apple", windows))]
    if let Some(pid) = profile_id {
        let _ = app.remove_profile(pid).await;
    }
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
    let peer = json_arg(&peer_id)?;
    let lim = limit.unwrap_or(50);
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.fetchHistory({peer}, {lim});");
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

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
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() && media_key.is_none() {
        return Err("Nội dung tin nhắn không được để trống.".into());
    }
    let peer = json_arg(&peer_id)?;
    let body = json_arg(&trimmed)?;
    let reply = json_arg(&reply_to_id)?;
    let att_obj = match media_key {
        Some(ref key) if is_safe_media_key(key) => serde_json::json!({
            "mediaKey": key,
            "filename": filename.unwrap_or_else(|| key.clone()),
            "mimeType": mime_type.unwrap_or_else(|| "application/octet-stream".into()),
        }),
        _ => Value::Null,
    };
    let att = json_arg(&att_obj)?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendText({peer}, {body}, {reply}, {att});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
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
    let peer = json_arg(&peer_id)?;
    let msg = json_arg(&message_id)?;
    let em = json_arg(&emoji)?;
    let remove_flag = if remove.unwrap_or(false) { "true" } else { "false" };
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendReaction({peer}, {msg}, {em}, {remove_flag});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn stage_upload_file(
    host: State<'_, Arc<WebviewHostState>>,
    filename: String,
    bytes: Vec<u8>,
) -> Result<StagedUpload, String> {
    if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 {
        return Err("Kích thước tệp đính kèm không hợp lệ (tối đa 16 MB).".into());
    }
    let ext = filename
        .rsplit('.')
        .next()
        .filter(|e| e.len() <= 8 && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_else(|| "bin".into());
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let media_key = format!("up_{stamp}_{}.{ext}", bytes.len());
    if !is_safe_media_key(&media_key) {
        return Err("Tên tệp không hợp lệ.".into());
    }
    let dir = media_cache_dir(&host.base_data_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file_path = dir.join(&media_key);
    std::fs::write(&file_path, &bytes).map_err(|e| e.to_string())?;
    Ok(StagedUpload {
        preview_url: format!("http://ztmedia.localhost/{media_key}"),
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
    let peer = json_arg(&peer_id)?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.markRead({peer});");
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_sync_account(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let js = "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.syncNow();".to_string();
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_load_library(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let js = "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.loadLibrary();".to_string();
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
    let set = json_arg(&set_id)?;
    let hash = json_arg(&access_hash)?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.loadStickerSet({set}, {hash});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_search_chats(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    query: String,
) -> Result<(), String> {
    let q = json_arg(&query)?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.searchChats({q});");
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_search_gifs(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    query: String,
) -> Result<(), String> {
    let q = json_arg(&query)?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.searchGifs({q});");
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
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
    let peer = json_arg(&peer_id)?;
    let sticker = json_arg(&sticker_id)?;
    let reply = json_arg(&reply_to_id)?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendSticker({peer}, {sticker}, {reply});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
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
    let peer = json_arg(&peer_id)?;
    let gif = json_arg(&gif_id)?;
    let reply = json_arg(&reply_to_id)?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendGif({peer}, {gif}, {reply});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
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
    let peer = json_arg(&peer_id)?;
    let msg = json_arg(&message_id)?;
    let btype = json_arg(&button_type)?;
    let payload = json_arg(&data_or_url.unwrap_or_default())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.clickInlineButton({peer}, {msg}, {btype}, {payload});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
}

#[tauri::command]
pub async fn telegram_open_bot_menu_webview(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    url: String,
) -> Result<(), String> {
    let peer = json_arg(&peer_id)?;
    let u = json_arg(&url)?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.openBotMenuWebView({peer}, {u});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
}

#[tauri::command]
pub async fn telegram_start_bot(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
    start_param: Option<String>,
) -> Result<(), String> {
    let peer = json_arg(&peer_id)?;
    let param = json_arg(&start_param.unwrap_or_default())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.startBot({peer}, {param});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, true).await
}

#[tauri::command]
pub async fn telegram_fetch_bot_info(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    peer_id: String,
) -> Result<(), String> {
    let peer = json_arg(&peer_id)?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.fetchBotInfo({peer});");
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_resolve_username(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    username: String,
    start_param: Option<String>,
) -> Result<(), String> {
    let user = json_arg(&username)?;
    let param = json_arg(&start_param.unwrap_or_default())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.resolveUsername({user}, {param});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, false).await
}

#[tauri::command]
pub async fn telegram_action(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    method: String,
    args: Option<Vec<Value>>,
) -> Result<(), String> {
    let ensure_started = match method.as_str() {
        "fetchOlderHistory"
        | "fetchPinnedMessages"
        | "searchMessagesInChat"
        | "fetchChatInfo"
        | "fetchChatFolders"
        | "sendTyping"
        | "setOnline"
        | "fetchFullMedia" => false,
        "editMessage"
        | "deleteMessages"
        | "forwardMessages"
        | "pinMessage"
        | "toggleChatPinned"
        | "setChatMuted"
        | "toggleChatArchived"
        | "markChatUnread" => true,
        _ => return Err(format!("Phương thức Telegram không được phép: {method}")),
    };
    let mut encoded_args = Vec::new();
    for item in args.unwrap_or_default() {
        encoded_args.push(json_arg(&item)?);
    }
    let joined = encoded_args.join(", ");
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.{method}({joined});"
    );
    eval_in_telegram_webview(app, Arc::clone(&host), account_id, js, ensure_started).await
}

#[tauri::command]
pub fn get_e2e_action() -> Option<String> {
    std::env::var("ZALO_TG_E2E_ACTION")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let valid = is_safe_external_url(&url)?;
    open_url_with_os(valid.as_str())
}

#[cfg(windows)]
pub fn open_url_with_os(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = OsStr::new(url).encode_wide().chain(Some(0)).collect();

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        Err(format!("Không mở được liên kết ngoài (Win32 code {})", result as isize))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn open_url_with_os(_url: &str) -> Result<(), String> {
    Err("Chỉ hỗ trợ mở liên kết ngoài trên Windows.".into())
}
