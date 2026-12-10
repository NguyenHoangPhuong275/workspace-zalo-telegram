use crate::config::{is_safe_external_url, is_safe_media_key, media_cache_dir, profile_id_for_account};
use crate::metrics::{collect_process_tree_memory, RuntimeStats};
use crate::sidecar::SidecarState;
use crate::webview_host::{
    ensure_telegram_webview, remove_telegram_webview, WebviewHostState,
};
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let lim = limit.unwrap_or(50);
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.fetchHistory({peer_json}, {lim});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.eval(&js).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let text_json = serde_json::to_string(&trimmed).map_err(|e| e.to_string())?;
    let reply_json = serde_json::to_string(&reply_to_id).map_err(|e| e.to_string())?;
    let att_obj = match media_key {
        Some(ref key) if is_safe_media_key(key) => serde_json::json!({
            "mediaKey": key,
            "filename": filename.unwrap_or_else(|| key.clone()),
            "mimeType": mime_type.unwrap_or_else(|| "application/octet-stream".into()),
        }),
        _ => Value::Null,
    };
    let att_json = serde_json::to_string(&att_obj).map_err(|e| e.to_string())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendText({peer_json}, {text_json}, {reply_json}, {att_json});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            let wv = app_inner
                .get_webview(&account_id)
                .ok_or_else(|| "Phiên Telegram chưa khởi tạo.".to_string())?;
            wv.eval(&js).map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let msg_json = serde_json::to_string(&message_id).map_err(|e| e.to_string())?;
    let emoji_json = serde_json::to_string(&emoji).map_err(|e| e.to_string())?;
    let remove_flag = if remove.unwrap_or(false) { "true" } else { "false" };
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendReaction({peer_json}, {msg_json}, {emoji_json}, {remove_flag});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.eval(&js).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.markRead({peer_json});");
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            if let Some(wv) = app_inner.get_webview(&account_id) {
                let _ = wv.eval(&js);
            } else {
                ensure_telegram_webview(&app_inner, &host, &account_id)?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn telegram_sync_account(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                let _ = wv.eval("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.syncNow();");
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn telegram_load_library(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.eval("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.loadLibrary();")
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn telegram_load_sticker_set(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    set_id: String,
    access_hash: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    let set_json = serde_json::to_string(&set_id).map_err(|e| e.to_string())?;
    let hash_json = serde_json::to_string(&access_hash).map_err(|e| e.to_string())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.loadStickerSet({set_json}, {hash_json});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.eval(&js).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn telegram_search_gifs(
    app: AppHandle,
    host: State<'_, Arc<WebviewHostState>>,
    account_id: String,
    query: String,
) -> Result<(), String> {
    let host = Arc::clone(&host);
    let q_json = serde_json::to_string(&query).map_err(|e| e.to_string())?;
    let js = format!("window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.searchGifs({q_json});");
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            if let Some(wv) = app_inner.get_webview(&account_id) {
                wv.eval(&js).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let sticker_json = serde_json::to_string(&sticker_id).map_err(|e| e.to_string())?;
    let reply_json = serde_json::to_string(&reply_to_id).map_err(|e| e.to_string())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendSticker({peer_json}, {sticker_json}, {reply_json});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            let wv = app_inner
                .get_webview(&account_id)
                .ok_or_else(|| "Phiên Telegram chưa khởi tạo.".to_string())?;
            wv.eval(&js).map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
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
    let host = Arc::clone(&host);
    let peer_json = serde_json::to_string(&peer_id).map_err(|e| e.to_string())?;
    let gif_json = serde_json::to_string(&gif_id).map_err(|e| e.to_string())?;
    let reply_json = serde_json::to_string(&reply_to_id).map_err(|e| e.to_string())?;
    let js = format!(
        "window.__ZT_TG_BRIDGE__ && window.__ZT_TG_BRIDGE__.sendGif({peer_json}, {gif_json}, {reply_json});"
    );
    tauri::async_runtime::spawn_blocking(move || {
        let app_inner = app.clone();
        dispatch_main_thread(&app, move || {
            ensure_telegram_webview(&app_inner, &host, &account_id)?;
            let wv = app_inner
                .get_webview(&account_id)
                .ok_or_else(|| "Phiên Telegram chưa khởi tạo.".to_string())?;
            wv.eval(&js).map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_e2e_action() -> Option<String> {
    std::env::var("ZALO_TG_E2E_ACTION")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[tauri::command]
pub fn get_runtime_stats() -> RuntimeStats {
    collect_process_tree_memory(std::process::id())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let valid = is_safe_external_url(&url)?;
    open_url_with_os(valid.as_str())
}

#[tauri::command]
pub fn open_devtools(app: AppHandle) {
    if let Some(wv) = app.get_webview(crate::config::SHELL_WEBVIEW_LABEL) {
        wv.open_devtools();
    }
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
