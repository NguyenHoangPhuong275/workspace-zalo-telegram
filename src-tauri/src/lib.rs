pub mod commands;
pub mod config;
pub mod crypto;
pub mod notifications;
pub mod power;
pub mod settings;
pub mod sidecar;
pub mod tray;
pub mod webview_host;

use crate::config::{
    is_debug_enabled, is_safe_media_key, is_valid_webview_account_id, media_cache_dir,
    media_url_for_key, mime_from_media_key, read_env_var, resolve_base_data_dir, sidecar_data_dir,
    wake_file_path, write_cached_media, DATA_DIR_ENV_VAR, E2E_ACTION_ENV_VAR,
    LEGACY_DATA_DIR_ENV_VAR, LEGACY_E2E_ACTION_ENV_VAR, LEGACY_NO_AUTO_RECONNECT_ENV_VAR,
    MAX_MEDIA_BYTES, NO_AUTO_RECONNECT_ENV_VAR,
};
use crate::notifications::NotificationCoordinator;
use crate::power::{spawn_wake_server, try_wake_existing_or_bind, AppPowerState, WakeBindOutcome};
use crate::settings::DesktopSettingsState;
use crate::sidecar::{resolve_launch_config, SidecarState};
use crate::tray::TrayController;
use crate::webview_host::{setup_main_window, WebviewHostState};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tauri::{http, Manager, RunEvent, UriSchemeContext};

const MEDIA_CACHE_LIMIT_BYTES: u64 = 200 * 1024 * 1024;
const MEDIA_CACHE_TARGET_BYTES: u64 = 160 * 1024 * 1024;
const MEDIA_CACHE_LIMIT_FILES: usize = 1500;
const MEDIA_CACHE_TARGET_FILES: usize = 1200;

fn ztsync_response(
    status: u16,
    body: Vec<u8>,
    content_type: &'static str,
) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "https://web.telegram.org")
        .header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        .header("Access-Control-Allow-Headers", "Content-Type")
        .header("Content-Type", content_type)
        .body(body)
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

fn ztmedia_builder(status: u16, content_type: &'static str) -> http::response::Builder {
    let cache_control = if status == 200 || status == 206 {
        "public, max-age=604800"
    } else {
        "no-store"
    };
    http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", cache_control)
        .header("Content-Type", content_type)
}

fn ztmedia_response(
    status: u16,
    body: Vec<u8>,
    content_type: &'static str,
) -> http::Response<Vec<u8>> {
    let len = body.len();
    ztmedia_builder(status, content_type)
        .header("Content-Length", len)
        .body(body)
        .unwrap_or_else(|_| http::Response::new(Vec::new()))
}

/// Parses a single HTTP `Range: bytes=...` spec against `total` bytes into an
/// inclusive `(start, end)` range. Supports `start-end`, open-ended `start-`,
/// and suffix `-len` ranges.
pub fn parse_byte_range(range_header: Option<&str>, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let raw = range_header?.trim().strip_prefix("bytes=")?;
    if raw.contains(',') {
        return None;
    }
    let (start_s, end_s) = raw.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        let suffix = end_s.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        return Some((total.saturating_sub(suffix), total - 1));
    }

    let start = start_s.parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    (end >= start).then_some((start, end))
}

/// Serves a cached media file with zero-copy Range 206 seeking so partial video/audio
/// requests only read the requested byte window from disk.
pub fn serve_media_file(
    path: &Path,
    content_type: &'static str,
    range_header: Option<&str>,
) -> http::Response<Vec<u8>> {
    let Ok(mut file) = File::open(path) else {
        return ztmedia_response(404, b"not_found".to_vec(), "text/plain");
    };
    let Ok(meta) = file.metadata() else {
        return ztmedia_response(404, b"not_found".to_vec(), "text/plain");
    };
    if !meta.is_file() {
        return ztmedia_response(404, b"not_found".to_vec(), "text/plain");
    }

    let total = meta.len();
    if total == 0 {
        return ztmedia_response(404, b"not_found".to_vec(), "text/plain");
    }
    if let Some((start, end)) = parse_byte_range(range_header, total) {
        let want = end - start + 1;
        if let Ok(want_usize) = usize::try_from(want) {
            if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
                return ztmedia_response(500, b"read_failed".to_vec(), "text/plain");
            }
            let mut buf = Vec::with_capacity(want_usize);
            if file.take(want).read_to_end(&mut buf).is_err() {
                return ztmedia_response(500, b"read_failed".to_vec(), "text/plain");
            }
            if buf.is_empty() {
                return ztmedia_response(404, b"not_found".to_vec(), "text/plain");
            }
            let actual_end = start + buf.len() as u64 - 1;
            let len = buf.len();
            return ztmedia_builder(206, content_type)
                .header("Content-Range", format!("bytes {start}-{actual_end}/{total}"))
                .header("Content-Length", len)
                .body(buf)
                .unwrap_or_else(|_| http::Response::new(Vec::new()));
        }
    }

    let mut buf = Vec::with_capacity(usize::try_from(total).unwrap_or(0));
    if file.read_to_end(&mut buf).is_err() {
        return ztmedia_response(500, b"read_failed".to_vec(), "text/plain");
    }
    ztmedia_response(200, buf, content_type)
}

fn handle_ztmedia_request<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    if request.method() == http::Method::OPTIONS {
        return ztmedia_response(204, Vec::new(), "text/plain");
    }
    let key = request.uri().path().trim_start_matches('/');
    if !is_safe_media_key(key) {
        return ztmedia_response(400, b"invalid_key".to_vec(), "text/plain");
    }
    let Some(host) = ctx.app_handle().try_state::<Arc<WebviewHostState>>() else {
        return ztmedia_response(503, b"not_ready".to_vec(), "text/plain");
    };
    let path = host.media_cache_dir.join(key);
    let range_hdr = request.headers().get("range").and_then(|v| v.to_str().ok());
    serve_media_file(&path, mime_from_media_key(key), range_hdr)
}

fn handle_ztsync_request<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    if request.method() == http::Method::OPTIONS {
        return ztsync_response(204, Vec::new(), "text/plain");
    }
    let account_id = ctx.webview_label();
    if !is_valid_webview_account_id(account_id) {
        return ztsync_response(403, b"forbidden".to_vec(), "text/plain");
    }

    let req_path = request.uri().path();
    if req_path == "/debug" {
        if is_debug_enabled() {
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
        if request.method() == http::Method::GET {
            let file_path = host.media_cache_dir.join(key);
            return match std::fs::read(&file_path) {
                Ok(bytes) => ztsync_response(200, bytes, mime_from_media_key(key)),
                Err(_) => ztsync_response(404, b"not_found".to_vec(), "text/plain"),
            };
        }
        let body = request.body();
        if body.is_empty() || body.len() > MAX_MEDIA_BYTES {
            return ztsync_response(413, b"invalid_size".to_vec(), "text/plain");
        }
        return match write_cached_media(&host.media_cache_dir, key, body) {
            Ok(_) => ztsync_response(
                200,
                media_url_for_key(key).into_bytes(),
                "text/plain; charset=utf-8",
            ),
            Err(_) => ztsync_response(500, b"write_failed".to_vec(), "text/plain"),
        };
    }

    let Ok(data) = serde_json::from_slice::<Value>(request.body()) else {
        return ztsync_response(400, b"bad_json".to_vec(), "text/plain");
    };
    if let Some(sidecar) = ctx.app_handle().try_state::<Arc<SidecarState>>() {
        let sidecar = Arc::clone(&sidecar);
        let account_id = account_id.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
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
        });
    }
    ztsync_response(200, b"ok".to_vec(), "text/plain; charset=utf-8")
}

fn prune_media_cache_with_limits(
    dir: &Path,
    limit_bytes: u64,
    target_bytes: u64,
    limit_files: usize,
    target_files: usize,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut evictable: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name_bytes = name.as_encoded_bytes();
        if name_bytes.ends_with(b".tmp") {
            let _ = std::fs::remove_file(entry.path());
            continue;
        }
        let size = meta.len();
        total_bytes = total_bytes.saturating_add(size);
        if !name_bytes.starts_with(b"av_") {
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            evictable.push((entry.path(), size, modified));
        }
    }

    if total_bytes <= limit_bytes && evictable.len() <= limit_files {
        return;
    }

    evictable.sort_unstable_by_key(|(_, _, mtime)| *mtime);
    let mut remaining_files = evictable.len();
    for (path, size, _) in evictable {
        if total_bytes <= target_bytes && remaining_files <= target_files {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_bytes = total_bytes.saturating_sub(size);
            remaining_files = remaining_files.saturating_sub(1);
        }
    }
}

/// Evicts oldest non-avatar cache files (`m_*`, `lib_*`, `up_*`) when media cache
/// exceeds size or file-count caps. Preserves `av_*` avatar files.
pub fn prune_media_cache(dir: &Path) {
    prune_media_cache_with_limits(
        dir,
        MEDIA_CACHE_LIMIT_BYTES,
        MEDIA_CACHE_TARGET_BYTES,
        MEDIA_CACHE_LIMIT_FILES,
        MEDIA_CACHE_TARGET_FILES,
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("ztmedia", handle_ztmedia_request)
        .register_uri_scheme_protocol("ztsync", handle_ztsync_request)
        .setup(|app| {
            let app_local = app.path().app_local_data_dir()?;
            let env_dir = read_env_var(DATA_DIR_ENV_VAR, LEGACY_DATA_DIR_ENV_VAR);
            let e2e_active = read_env_var(E2E_ACTION_ENV_VAR, LEGACY_E2E_ACTION_ENV_VAR).is_some();
            let base_dir = resolve_base_data_dir(env_dir.as_deref(), app_local);
            let wake_path = wake_file_path(&base_dir);

            let wake_binding = if env_dir.is_none() && !e2e_active {
                match try_wake_existing_or_bind(&wake_path) {
                    WakeBindOutcome::ExistingWoken => {
                        std::process::exit(0);
                    }
                    WakeBindOutcome::Bound(listener, token) => Some((listener, token)),
                    WakeBindOutcome::BindUnavailable => None,
                }
            } else {
                None
            };

            let bridge_dir = sidecar_data_dir(&base_dir);
            let media_dir = media_cache_dir(&base_dir);

            std::fs::create_dir_all(&media_dir)?;

            // Prune stale media cache in background without blocking startup
            std::thread::Builder::new()
                .name("media-cache-prune".into())
                .spawn(move || prune_media_cache(&media_dir))
                .ok();

            let settings_state = Arc::new(DesktopSettingsState::load_or_default(&base_dir));
            let initial_settings = settings_state.get();
            app.manage(settings_state);

            let power_state = AppPowerState::new(wake_path);
            app.manage(power_state);

            let notif_state = NotificationCoordinator::new();
            app.manage(notif_state);

            if let Ok(tray) = TrayController::install(app.handle(), &initial_settings) {
                app.manage(tray);
            }

            if let Some((listener, token)) = wake_binding {
                spawn_wake_server(listener, token, app.handle().clone());
            }

            let (node_bin, launch_mode) = resolve_launch_config()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::NotFound, e))?;
            let no_auto = read_env_var(NO_AUTO_RECONNECT_ENV_VAR, LEGACY_NO_AUTO_RECONNECT_ENV_VAR)
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);

            // Spawn Node.js sidecar on a background OS thread in parallel with WebView2 setup
            let sidecar_state = SidecarState::spawn_in_background(
                node_bin,
                launch_mode,
                bridge_dir,
                no_auto,
                Some(app.handle().clone()),
            );
            app.manage(sidecar_state);

            setup_main_window(app, base_dir).map_err(std::io::Error::other)?;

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
            commands::get_desktop_settings,
            commands::update_desktop_settings,
            commands::hide_to_tray,
            commands::restore_from_tray,
            commands::update_active_ui_state,
            commands::toast_ready,
            commands::toast_resize,
            commands::toast_focus_reply,
            commands::toast_open_chat,
            commands::toast_quick_reply,
            commands::toast_dismiss_all,
            commands::toast_disable_notifications,
            commands::window_start_drag,
            commands::window_minimize,
            commands::window_toggle_maximize,
            commands::window_is_maximized,
            commands::window_close,
            commands::trigger_e2e_desktop_toast,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(power) = app_handle.try_state::<Arc<AppPowerState>>() {
                power.request_full_exit();
            }
            if let Some(tray) = app_handle.try_state::<Arc<TrayController>>() {
                tray.shutdown();
            }
            if let Some(sidecar) = app_handle.try_state::<Arc<SidecarState>>() {
                sidecar.shutdown_if_ready();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_byte_range_handles_bounded_open_suffix_and_invalid_ranges() {
        assert_eq!(parse_byte_range(Some("bytes=0-9"), 100), Some((0, 9)));
        assert_eq!(parse_byte_range(Some("bytes=50-"), 100), Some((50, 99)));
        assert_eq!(parse_byte_range(Some("bytes=90-500"), 100), Some((90, 99)));
        assert_eq!(parse_byte_range(Some("bytes=-20"), 100), Some((80, 99)));
        assert_eq!(parse_byte_range(Some("bytes=-500"), 100), Some((0, 99)));
        assert_eq!(parse_byte_range(Some("bytes=100-110"), 100), None);
        assert_eq!(parse_byte_range(Some("bytes=10-5"), 100), None);
        assert_eq!(parse_byte_range(Some("bytes=0-1, 2-3"), 100), None);
        assert_eq!(parse_byte_range(Some("bytes=0-abc"), 100), None);
        assert_eq!(parse_byte_range(Some("bytes=0-1"), 0), None);
        assert_eq!(parse_byte_range(None, 100), None);
    }

    #[test]
    fn serve_media_file_supports_200_206_range_and_404_no_store() {
        let dir = std::env::temp_dir().join(format!("zalo_tg_media_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("clip.mp4");
        std::fs::write(&file, b"0123456789abcdef").unwrap();

        let full = serve_media_file(&file, "video/mp4", None);
        assert_eq!(full.status(), 200);
        assert_eq!(full.body().as_slice(), b"0123456789abcdef");
        assert_eq!(full.headers()["cache-control"], "public, max-age=604800");
        assert_eq!(full.headers()["content-length"], "16");

        let partial = serve_media_file(&file, "video/mp4", Some("bytes=4-9"));
        assert_eq!(partial.status(), 206);
        assert_eq!(partial.body().as_slice(), b"456789");
        assert_eq!(partial.headers()["content-range"], "bytes 4-9/16");
        assert_eq!(partial.headers()["content-length"], "6");
        assert_eq!(partial.headers()["cache-control"], "public, max-age=604800");

        let missing = serve_media_file(&dir.join("missing.mp4"), "video/mp4", None);
        assert_eq!(missing.status(), 404);
        assert_eq!(missing.headers()["cache-control"], "no-store");

        let empty_file = dir.join("empty.jpg");
        std::fs::write(&empty_file, b"").unwrap();
        let empty_res = serve_media_file(&empty_file, "image/jpeg", None);
        assert_eq!(empty_res.status(), 404);
        assert_eq!(empty_res.headers()["cache-control"], "no-store");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_media_cache_evicts_non_avatars_and_preserves_avatars() {
        let dir = std::env::temp_dir().join(format!("zalo_tg_prune_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let av = dir.join("av_user1.jpg");
        let m1 = dir.join("m_1.bin");
        let m2 = dir.join("m_2.bin");
        let m3 = dir.join("m_3.bin");
        std::fs::write(&av, vec![1u8; 50]).unwrap();
        std::fs::write(&m1, vec![2u8; 40]).unwrap();
        std::fs::write(&m2, vec![3u8; 40]).unwrap();
        std::fs::write(&m3, vec![4u8; 40]).unwrap();

        prune_media_cache_with_limits(&dir, 100, 90, 2, 1);

        assert!(av.exists(), "avatar files must never be evicted");
        let remaining_media = [&m1, &m2, &m3].iter().filter(|p| p.exists()).count();
        assert_eq!(remaining_media, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
