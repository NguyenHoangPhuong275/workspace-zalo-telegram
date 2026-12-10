pub mod commands;
pub mod config;
pub mod sidecar;
pub mod webview_host;

use crate::config::{
    is_safe_media_key, is_valid_webview_account_id, media_cache_dir, mime_from_media_key,
    resolve_base_data_dir, sidecar_data_dir, DATA_DIR_ENV_VAR, NO_AUTO_RECONNECT_ENV_VAR,
};
use crate::sidecar::{resolve_default_paths, SidecarState};
use crate::webview_host::{setup_main_window, WebviewHostState};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{http, Manager, RunEvent};

const MAX_MEDIA_BYTES: usize = 16 * 1024 * 1024;
const MEDIA_CACHE_LIMIT_BYTES: u64 = 200 * 1024 * 1024;
const MEDIA_CACHE_TARGET_BYTES: u64 = 160 * 1024 * 1024;
const MEDIA_CACHE_LIMIT_FILES: usize = 1500;
const MEDIA_CACHE_TARGET_FILES: usize = 1200;

fn ztsync_response(status: u16, body: Vec<u8>, content_type: &'static str) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "https://web.telegram.org")
        .header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        .header("Access-Control-Allow-Headers", "Content-Type")
        .header("Content-Type", content_type)
        .body(body)
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

fn ztmedia_response(status: u16, body: Vec<u8>, content_type: &'static str) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "public, max-age=604800")
        .header("Content-Type", content_type)
        .body(body)
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

fn serve_media_bytes(
    bytes: Vec<u8>,
    content_type: &'static str,
    range_header: Option<&str>,
) -> http::Response<Vec<u8>> {
    let total = bytes.len();
    if let Some(raw) = range_header.and_then(|s| s.strip_prefix("bytes=")) {
        if let Some((start_s, end_s)) = raw.split_once('-') {
            if let Ok(start) = start_s.trim().parse::<usize>() {
                if start < total {
                    let end = end_s
                        .trim()
                        .parse::<usize>()
                        .ok()
                        .map(|e| e.min(total - 1))
                        .unwrap_or(total - 1);
                    if end >= start {
                        let slice = bytes[start..=end].to_vec();
                        return http::Response::builder()
                            .status(206)
                            .header("Access-Control-Allow-Origin", "*")
                            .header("Accept-Ranges", "bytes")
                            .header("Cache-Control", "public, max-age=604800")
                            .header("Content-Type", content_type)
                            .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                            .header("Content-Length", slice.len().to_string())
                            .body(slice)
                            .unwrap_or_else(|_| http::Response::new(Vec::new()));
                    }
                }
            }
        }
    }
    ztmedia_response(200, bytes, content_type)
}

/// Evicts oldest non-avatar cache files (`m_*`, `lib_*`, `up_*`) when media cache
/// exceeds size or file-count caps. Preserves `av_*` avatar files.
pub fn prune_media_cache(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut evictable: Vec<(std::path::PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let size = meta.len();
        total_bytes = total_bytes.saturating_add(size);
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with("av_") {
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            evictable.push((entry.path(), size, modified));
        }
    }

    if total_bytes <= MEDIA_CACHE_LIMIT_BYTES && evictable.len() <= MEDIA_CACHE_LIMIT_FILES {
        return;
    }

    evictable.sort_by_key(|(_, _, mtime)| *mtime);
    let mut remaining_files = evictable.len();
    for (path, size, _) in evictable {
        if total_bytes <= MEDIA_CACHE_TARGET_BYTES && remaining_files <= MEDIA_CACHE_TARGET_FILES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
            remaining_files = remaining_files.saturating_sub(1);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("ztmedia", |ctx, request| {
            let key = request.uri().path().trim_start_matches('/');
            if !is_safe_media_key(key) {
                return ztmedia_response(400, b"invalid_key".to_vec(), "text/plain");
            }
            let Some(host) = ctx.app_handle().try_state::<Arc<WebviewHostState>>() else {
                return ztmedia_response(503, b"not_ready".to_vec(), "text/plain");
            };
            let path = media_cache_dir(&host.base_data_dir).join(key);
            let range_hdr = request.headers().get("range").and_then(|v| v.to_str().ok());
            match std::fs::read(&path) {
                Ok(bytes) => serve_media_bytes(bytes, mime_from_media_key(key), range_hdr),
                Err(_) => ztmedia_response(404, b"not_found".to_vec(), "text/plain"),
            }
        })
        .register_uri_scheme_protocol("ztsync", |ctx, request| {
            if request.method() == http::Method::OPTIONS {
                return ztsync_response(204, Vec::new(), "text/plain");
            }
            let account_id = ctx.webview_label().to_string();
            if !is_valid_webview_account_id(&account_id) {
                return ztsync_response(403, b"forbidden".to_vec(), "text/plain");
            }

            let req_path = request.uri().path().to_string();
            if req_path == "/debug" {
                if std::env::var("ZALO_TG_DEBUG").ok().as_deref() == Some("1") {
                    let msg = String::from_utf8_lossy(request.body());
                    eprintln!("[tg-bridge:{account_id}] {msg}");
                }
                return ztsync_response(200, b"ok".to_vec(), "text/plain");
            }
            if let Some(key) = req_path.strip_prefix("/media/") {
                if !is_safe_media_key(key) {
                    return ztsync_response(400, b"invalid_key".to_vec(), "text/plain");
                }
                let Some(host) = ctx.app_handle().try_state::<Arc<WebviewHostState>>() else {
                    return ztsync_response(503, b"not_ready".to_vec(), "text/plain");
                };
                let dir = media_cache_dir(&host.base_data_dir);
                let file_path = dir.join(key);
                if request.method() == http::Method::GET {
                    return match std::fs::read(&file_path) {
                        Ok(bytes) => ztsync_response(200, bytes, mime_from_media_key(key)),
                        Err(_) => ztsync_response(404, b"not_found".to_vec(), "text/plain"),
                    };
                }
                let body = request.body();
                if body.is_empty() || body.len() > MAX_MEDIA_BYTES {
                    return ztsync_response(413, b"invalid_size".to_vec(), "text/plain");
                }
                if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&file_path, body).is_ok() {
                    let url = format!("http://ztmedia.localhost/{key}");
                    return ztsync_response(200, url.into_bytes(), "text/plain; charset=utf-8");
                }
                return ztsync_response(500, b"write_failed".to_vec(), "text/plain");
            }

            let Ok(data) = serde_json::from_slice::<Value>(request.body()) else {
                return ztsync_response(400, b"bad_json".to_vec(), "text/plain");
            };
            let app_handle = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(sidecar) = app_handle.try_state::<Arc<SidecarState>>() {
                    if let Ok(mgr) = sidecar.get(Duration::from_secs(15)) {
                        let _ = mgr.call(
                            "telegram_webview_sync",
                            json!({
                                "accountId": account_id,
                                "data": data,
                            }),
                            Duration::from_secs(15),
                        );
                    }
                }
            });
            ztsync_response(200, b"ok".to_vec(), "text/plain; charset=utf-8")
        })
        .setup(|app| {
            let app_local = app.path().app_local_data_dir()?;
            let env_dir = std::env::var(DATA_DIR_ENV_VAR).ok();
            let base_dir = resolve_base_data_dir(env_dir.as_deref(), app_local);
            let bridge_dir = sidecar_data_dir(&base_dir);
            let media_dir = media_cache_dir(&base_dir);

            std::fs::create_dir_all(&bridge_dir)?;

            // Prune stale media cache in background without blocking startup
            std::thread::Builder::new()
                .name("media-cache-prune".into())
                .spawn(move || prune_media_cache(&media_dir))
                .ok();

            let (node_bin, script_path) = resolve_default_paths()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e))?;
            let no_auto = std::env::var(NO_AUTO_RECONNECT_ENV_VAR)
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);

            // Spawn Node.js sidecar on a background OS thread in parallel with WebView2 setup
            let sidecar_state = SidecarState::spawn_in_background(
                node_bin,
                script_path,
                bridge_dir,
                no_auto,
                Some(app.handle().clone()),
            );
            app.manage(sidecar_state);

            setup_main_window(app, base_dir)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::bridge_call,
            commands::ensure_account_webview,
            commands::reload_account_webview,
            commands::close_account_webview,
            commands::telegram_fetch_history,
            commands::telegram_send_message,
            commands::telegram_send_reaction,
            commands::telegram_mark_read,
            commands::telegram_sync_account,
            commands::telegram_load_library,
            commands::telegram_load_sticker_set,
            commands::telegram_search_chats,
            commands::telegram_search_gifs,
            commands::telegram_send_sticker,
            commands::telegram_send_gif,
            commands::telegram_click_inline_button,
            commands::telegram_open_bot_menu_webview,
            commands::telegram_start_bot,
            commands::telegram_fetch_bot_info,
            commands::telegram_resolve_username,
            commands::telegram_action,
            commands::stage_upload_file,
            commands::get_e2e_action,
            commands::open_external_url,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(sidecar) = app_handle.try_state::<Arc<SidecarState>>() {
                sidecar.shutdown_if_ready();
            }
        }
    });
}
