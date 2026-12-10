pub mod commands;
pub mod config;
pub mod metrics;
pub mod sidecar;
pub mod webview_host;

use crate::config::{
    resolve_base_data_dir, sidecar_data_dir, DATA_DIR_ENV_VAR, NO_AUTO_RECONNECT_ENV_VAR,
};
use crate::sidecar::{resolve_default_paths, SidecarManager};
use crate::webview_host::setup_main_window;
use std::sync::Arc;
use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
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

            let sidecar = Arc::new(
                SidecarManager::spawn(
                    &node_bin,
                    &script_path,
                    &bridge_dir,
                    no_auto,
                    Some(app.handle().clone()),
                )
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?,
            );

            app.manage(sidecar);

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
            commands::get_e2e_action,
            commands::get_runtime_stats,
            commands::open_external_url,
            commands::open_devtools,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(sidecar) = app_handle.try_state::<Arc<SidecarManager>>() {
                sidecar.shutdown();
            }
        }
    });
}
