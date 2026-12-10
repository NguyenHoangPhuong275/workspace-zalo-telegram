use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use zalo_telegram_desktop_lib::config::{
    browser_args_for_ui, is_allowed_telegram_url, is_safe_external_url, is_safe_media_key,
    mime_from_media_key, parse_unread_from_title, profile_id_for_account, resolve_base_data_dir,
    shared_webview_data_dir, sidecar_data_dir, SHELL_PROFILE_ID,
};
use zalo_telegram_desktop_lib::sidecar::{resolve_default_paths, SidecarManager};

#[test]
fn capability_grants_ipc_strictly_to_shell_webview() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let raw = std::fs::read_to_string(manifest_dir.join("capabilities/default.json"))
        .expect("default.json must exist");
    let json: Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(json["webviews"], json!(["shell"]));
    assert!(json.get("remote").is_none());
}

#[test]
fn browser_args_preserve_wry_defaults_and_disable_throttling() {
    let args = browser_args_for_ui();
    assert!(args.contains("msWebOOUI,msPdfOOUI,msSmartScreenProtection"));
    assert!(args.contains("--disable-background-timer-throttling"));
    assert!(args.contains("--disable-renderer-backgrounding"));
    assert!(args.contains("--disable-backgrounding-occluded-windows"));
}

#[test]
fn telegram_webview_security_and_media_contracts_work() {
    assert!(is_allowed_telegram_url(&url::Url::parse("https://web.telegram.org/a/").unwrap()));
    assert!(is_allowed_telegram_url(&url::Url::parse("https://telegram.me/_websync_").unwrap()));
    assert!(!is_allowed_telegram_url(&url::Url::parse("https://phishing.com/").unwrap()));
    assert_eq!(parse_unread_from_title("(3) Telegram"), 3);

    assert!(is_safe_media_key("av_tg_web_1234abcd_999.jpg"));
    assert!(!is_safe_media_key("../secret.txt"));
    assert_eq!(mime_from_media_key("gif_1.mp4"), "video/mp4");
    assert_eq!(mime_from_media_key("stk_1.webm"), "video/webm");
    assert_eq!(mime_from_media_key("voice_1.ogg"), "audio/ogg");

    let base = resolve_base_data_dir(Some(r"D:\Temp\hub"), PathBuf::from(r"C:\Fallback"));
    assert_ne!(shared_webview_data_dir(&base), sidecar_data_dir(&base));
    let pid = profile_id_for_account("tg_web_0123abcd").expect("valid profile id");
    assert_ne!(pid, SHELL_PROFILE_ID);
    assert!(profile_id_for_account("../escape").is_err());
    assert!(is_safe_external_url("file:///C:/Windows/win.ini").is_err());
}

#[test]
fn sidecar_bridge_rpc_roundtrip_works() {
    let (node, script) = resolve_default_paths().expect("sidecar paths must resolve");
    let tmp = std::env::temp_dir().join(format!("zalo_tg_int_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);

    let manager = SidecarManager::spawn(&node, &script, &tmp, true, None)
        .expect("sidecar should spawn");

    let pong = manager
        .call("ping", json!({}), Duration::from_secs(5))
        .expect("ping failed");
    assert_eq!(pong["pong"], json!(true));

    let tg_web = manager
        .call(
            "telegram_add_webview_account",
            json!({ "label": "Tele 1" }),
            Duration::from_secs(5),
        )
        .expect("telegram_add_webview_account failed");
    assert_eq!(tg_web["account"]["mode"], json!("webview"));

    manager.shutdown();
    let _ = std::fs::remove_dir_all(&tmp);
}
