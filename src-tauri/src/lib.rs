pub mod commands;
pub mod config;
pub mod metrics;
pub mod sidecar;
pub mod webview_host;

use crate::config::{
    is_valid_webview_account_id, resolve_base_data_dir, sidecar_data_dir, DATA_DIR_ENV_VAR,
    NO_AUTO_RECONNECT_ENV_VAR,
};
use crate::sidecar::{resolve_default_paths, SidecarState};
use crate::webview_host::setup_main_window;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri::{http, Manager, RunEvent};

fn ztsync_response(status: u16, body: &'static [u8]) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "https://web.telegram.org")
        .header("Access-Control-Allow-Methods", "POST, OPTIONS")
        .header("Access-Control-Allow-Headers", "Content-Type")
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(body.to_vec())
        .unwrap_or_else(|_| http::Response::new(body.to_vec()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .register_uri_scheme_protocol("ztsync", |ctx, request| {
            if request.method() == http::Method::OPTIONS {
                return ztsync_response(204, b"");
            }
            let account_id = ctx.webview_label().to_string();
            if !is_valid_webview_account_id(&account_id) {
                return ztsync_response(403, b"forbidden");
            }
            let Ok(data) = serde_json::from_slice::<Value>(request.body()) else {
                return ztsync_response(400, b"bad_json");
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
            ztsync_response(200, b"ok")
        })
        .setup(|app| {
            let app_local = app.path().app_local_data_dir()?;
            let env_dir = std::env::var(DATA_DIR_ENV_VAR).ok();
            let base_dir = resolve_base_data_dir(env_dir.as_deref(), app_local);
            let bridge_dir = sidecar_data_dir(&base_dir);

            std::fs::create_dir_all(&bridge_dir)?;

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
            commands::activate_account_webview,
            commands::reload_account_webview,
            commands::close_account_webview,
            commands::set_overlay_open,
            commands::telegram_fetch_history,
            commands::telegram_send_message,
            commands::telegram_mark_read,
            commands::telegram_sync_account,
            commands::get_e2e_action,
            commands::get_runtime_stats,
            commands::open_external_url,
            commands::open_devtools,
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
