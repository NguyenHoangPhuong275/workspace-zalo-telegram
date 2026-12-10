use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use ztchat_lib::commands::telegram_action_policy;
use ztchat_lib::config::{
    browser_args_for_ui, is_allowed_telegram_url, is_safe_external_url, is_safe_media_key,
    mime_from_media_key, parse_unread_from_title, profile_id_for_account, resolve_base_data_dir,
    shared_webview_data_dir, sidecar_data_dir, SHELL_PROFILE_ID,
};
use ztchat_lib::sidecar::{resolve_launch_config, SidecarLaunchMode, SidecarManager};
use ztchat_lib::{parse_byte_range, serve_media_file};

#[test]
fn capability_grants_ipc_strictly_to_shell_webview() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let raw = std::fs::read_to_string(manifest_dir.join("capabilities/default.json"))
        .expect("default.json must exist");
    let json: Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(json["webviews"], json!(["shell"]));
    assert!(json.get("remote").is_none());

    let toast_raw = std::fs::read_to_string(manifest_dir.join("capabilities/toast.json"))
        .expect("toast.json must exist");
    let toast_json: Value = serde_json::from_str(&toast_raw).expect("valid toast JSON");
    assert_eq!(toast_json["webviews"], json!(["ztchat-toast"]));
    assert!(toast_json.get("remote").is_none());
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
    assert!(is_allowed_telegram_url(
        &url::Url::parse("https://web.telegram.org/a/").unwrap()
    ));
    assert!(is_allowed_telegram_url(
        &url::Url::parse("https://telegram.me/_websync_").unwrap()
    ));
    assert!(!is_allowed_telegram_url(
        &url::Url::parse("https://phishing.com/").unwrap()
    ));
    assert_eq!(parse_unread_from_title("(3) Telegram"), 3);

    assert!(is_safe_media_key("av_tg_web_1234abcd_999.jpg"));
    assert!(!is_safe_media_key("../secret.txt"));
    assert!(!is_safe_media_key("."));
    assert_eq!(mime_from_media_key("gif_1.mp4"), "video/mp4");
    assert_eq!(mime_from_media_key("stk_1.webm"), "video/webm");
    assert_eq!(mime_from_media_key("voice_1.ogg"), "audio/ogg");

    let base = resolve_base_data_dir(Some(r"D:\Temp\hub"), PathBuf::from(r"C:\Fallback"));
    assert_ne!(shared_webview_data_dir(&base), sidecar_data_dir(&base));
    let pid = profile_id_for_account("tg_web_0123abcd").expect("valid profile id");
    assert_ne!(pid, SHELL_PROFILE_ID);
    assert!(profile_id_for_account("../escape").is_err());
    assert!(profile_id_for_account("shell").is_err());
    assert!(is_safe_external_url("file:///C:/Windows/win.ini").is_err());
}

#[test]
fn telegram_action_allowlist_preserves_all_permitted_methods() {
    for soft in [
        "fetchOlderHistory",
        "fetchPinnedMessages",
        "searchMessagesInChat",
        "fetchChatInfo",
        "fetchChatFolders",
        "sendTyping",
        "setOnline",
        "fetchFullMedia",
    ] {
        assert_eq!(
            telegram_action_policy(soft),
            Some(false),
            "{soft} must remain allowlisted with require_webview=false"
        );
    }
    for strict in [
        "editMessage",
        "deleteMessages",
        "forwardMessages",
        "pinMessage",
        "toggleChatPinned",
        "setChatMuted",
        "toggleChatArchived",
        "markChatUnread",
    ] {
        assert_eq!(
            telegram_action_policy(strict),
            Some(true),
            "{strict} must remain allowlisted with require_webview=true"
        );
    }
    for blocked in ["", "constructor", "eval", "sendText;alert(1)", "unknown"] {
        assert_eq!(
            telegram_action_policy(blocked),
            None,
            "{blocked} must be rejected"
        );
    }
}

#[test]
fn ztmedia_range_206_and_error_cache_contracts_hold() {
    let dir = std::env::temp_dir().join(format!("zalo_tg_int_media_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let media_file = dir.join("m_video.mp4");
    std::fs::write(&media_file, b"abcdefghij0123456789").unwrap();

    assert_eq!(parse_byte_range(Some("bytes=0-3"), 20), Some((0, 3)));
    assert_eq!(parse_byte_range(Some("bytes=15-"), 20), Some((15, 19)));
    assert_eq!(parse_byte_range(Some("bytes=-5"), 20), Some((15, 19)));

    let res_206 = serve_media_file(&media_file, "video/mp4", Some("bytes=10-14"));
    assert_eq!(res_206.status(), 206);
    assert_eq!(res_206.body().as_slice(), b"01234");
    assert_eq!(res_206.headers()["content-range"], "bytes 10-14/20");
    assert_eq!(res_206.headers()["accept-ranges"], "bytes");
    assert_eq!(res_206.headers()["access-control-allow-origin"], "*");

    let res_404 = serve_media_file(&dir.join("absent.mp4"), "video/mp4", None);
    assert_eq!(res_404.status(), 404);
    assert_eq!(res_404.headers()["cache-control"], "no-store");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sidecar_bridge_rpc_roundtrip_works() {
    let (node, mode) = resolve_launch_config().expect("sidecar launch config must resolve");
    let tmp = std::env::temp_dir().join(format!("zalo_tg_int_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);

    let manager = match mode {
        SidecarLaunchMode::ScriptFile(script) => {
            SidecarManager::spawn(&node, &script, &tmp, true, None)
        }
        SidecarLaunchMode::EmbeddedEncrypted => {
            SidecarManager::spawn_embedded(&node, &tmp, true, None)
        }
    }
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
