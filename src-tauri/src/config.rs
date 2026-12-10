use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use url::Url;

static CACHE_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const SHELL_WEBVIEW_LABEL: &str = "shell";
pub const TOAST_WINDOW_LABEL: &str = "ztchat-toast";
pub const TOAST_WEBVIEW_LABEL: &str = "ztchat-toast";
pub const DEFAULT_WINDOW_WIDTH: f64 = 1240.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 760.0;
pub const MIN_WINDOW_WIDTH: f64 = 900.0;
pub const MIN_WINDOW_HEIGHT: f64 = 560.0;

pub const TELEGRAM_WEB_URL: &str = "https://web.telegram.org/a/";
pub const ZTMEDIA_ORIGIN: &str = "http://ztmedia.localhost";
pub const MAX_MEDIA_BYTES: usize = 16 * 1024 * 1024;

const TELEGRAM_ALLOWED_DOMAINS: &[&str] = &[
    "telegram.org",
    "t.me",
    "telegram.me",
    "telegram.dog",
    "telesco.pe",
    "telegram-cdn.org",
    "cdn-telegram.org",
];

pub const SHELL_PROFILE_ID: [u8; 16] = *b"zthub_shell_ui01";

pub const APP_NAME: &str = "ZTChat";
pub const LEGACY_APP_IDENTIFIER: &str = "com.workspace.zalotelegram";

pub const DATA_DIR_ENV_VAR: &str = "ZTCHAT_DATA_DIR";
pub const LEGACY_DATA_DIR_ENV_VAR: &str = "ZALO_TG_DATA_DIR";
pub const SIDECAR_PATH_ENV_VAR: &str = "ZTCHAT_SIDECAR_PATH";
pub const LEGACY_SIDECAR_PATH_ENV_VAR: &str = "ZALO_TG_SIDECAR_PATH";
pub const NODE_BIN_ENV_VAR: &str = "ZTCHAT_NODE_BIN";
pub const LEGACY_NODE_BIN_ENV_VAR: &str = "ZALO_TG_NODE_BIN";
pub const NO_AUTO_RECONNECT_ENV_VAR: &str = "ZTCHAT_NO_AUTO_RECONNECT";
pub const LEGACY_NO_AUTO_RECONNECT_ENV_VAR: &str = "ZALO_TG_NO_AUTO_RECONNECT";
pub const DEBUG_ENV_VAR: &str = "ZTCHAT_DEBUG";
pub const LEGACY_DEBUG_ENV_VAR: &str = "ZALO_TG_DEBUG";
pub const E2E_ACTION_ENV_VAR: &str = "ZTCHAT_E2E_ACTION";
pub const LEGACY_E2E_ACTION_ENV_VAR: &str = "ZALO_TG_E2E_ACTION";

pub fn read_env_var(primary: &str, legacy: &str) -> Option<String> {
    std::env::var(primary)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            std::env::var(legacy)
                .ok()
                .filter(|v| !v.trim().is_empty())
        })
}

pub fn is_debug_enabled() -> bool {
    std::env::var_os(DEBUG_ENV_VAR).as_deref() == Some(OsStr::new("1"))
        || std::env::var_os(LEGACY_DEBUG_ENV_VAR).as_deref() == Some(OsStr::new("1"))
}

pub fn media_url_for_key(key: &str) -> String {
    format!("{ZTMEDIA_ORIGIN}/{key}")
}

/// Atomically writes media bytes into `dir/key` via a temporary file + rename so
/// concurrent `ztmedia://` readers never observe half-written or 0-byte images.
pub fn write_cached_media(dir: &Path, key: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    let file_path = dir.join(key);
    let seq = CACHE_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!(".{key}.{}.{seq}.tmp", std::process::id()));

    let write_res = match std::fs::write(&tmp_path, bytes) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            std::fs::create_dir_all(dir)?;
            std::fs::write(&tmp_path, bytes)
        }
        Err(err) => Err(err),
    };
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    if std::fs::rename(&tmp_path, &file_path).is_err() {
        // Windows can reject rename over an existing file when another handle is open;
        // fall back to direct overwrite and always clean up the temp file.
        let fallback = std::fs::write(&file_path, bytes);
        let _ = std::fs::remove_file(&tmp_path);
        fallback?;
    }
    Ok(file_path)
}

pub fn resolve_base_data_dir(env_override: Option<&str>, app_local_data_dir: PathBuf) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    migrate_legacy_data_dir_if_needed(app_local_data_dir)
}

/// Preserves existing Zalo & Telegram sessions when upgrading from the legacy
/// `com.workspace.zalotelegram` identifier to `com.ztchat.desktop`.
pub fn migrate_legacy_data_dir_if_needed(target_dir: PathBuf) -> PathBuf {
    if sidecar_data_dir(&target_dir).join("unified-store.json").is_file() {
        return target_dir;
    }
    let Some(parent) = target_dir.parent() else {
        return target_dir;
    };
    let legacy_dir = parent.join(LEGACY_APP_IDENTIFIER);
    if legacy_dir == target_dir
        || !sidecar_data_dir(&legacy_dir).join("unified-store.json").is_file()
    {
        return target_dir;
    }

    if !target_dir.exists() {
        if std::fs::rename(&legacy_dir, &target_dir).is_ok() {
            return target_dir;
        }
    } else if std::fs::read_dir(&target_dir)
        .map(|mut it| it.next().is_none())
        .unwrap_or(false)
    {
        let _ = std::fs::remove_dir(&target_dir);
        if std::fs::rename(&legacy_dir, &target_dir).is_ok() {
            return target_dir;
        }
    }
    legacy_dir
}

pub fn shared_webview_data_dir(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("webview-shared")
}

pub fn desktop_settings_path(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("desktop-settings.json")
}

pub fn wake_file_path(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("ztchat.wake")
}

fn valid_account_hex_part(account_id: &str) -> Option<&str> {
    let hex_part = account_id.strip_prefix("tg_web_")?;
    ((8..=32).contains(&hex_part.len())
        && hex_part
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(hex_part)
}

pub fn is_valid_webview_account_id(account_id: &str) -> bool {
    valid_account_hex_part(account_id).is_some()
}

pub fn profile_id_for_account(account_id: &str) -> Result<[u8; 16], String> {
    let Some(hex_part) = valid_account_hex_part(account_id) else {
        return Err(format!("Mã tài khoản WebView không hợp lệ: {account_id}"));
    };
    let mut out = [0u8; 16];
    if hex_part.len() == 32 {
        for (i, slot) in out.iter_mut().enumerate() {
            let start = i * 2;
            *slot = u8::from_str_radix(&hex_part[start..start + 2], 16)
                .map_err(|e| format!("Mã hex tài khoản không hợp lệ: {e}"))?;
        }
    } else {
        let mut h1: u64 = 0xcbf29ce484222325;
        let mut h2: u64 = 0x84222325cbf29ce4;
        for &b in hex_part.as_bytes() {
            h1 ^= u64::from(b);
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.wrapping_mul(0x100000001b3) ^ u64::from(b.rotate_left(3));
        }
        out[..8].copy_from_slice(&h1.to_le_bytes());
        out[8..].copy_from_slice(&h2.to_le_bytes());
    }
    if out == SHELL_PROFILE_ID {
        out[15] ^= 0xff;
    }
    Ok(out)
}

pub fn sidecar_data_dir(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("bridge-data")
}

pub fn media_cache_dir(base_data_dir: &Path) -> PathBuf {
    sidecar_data_dir(base_data_dir).join("media")
}

pub fn is_safe_media_key(key: &str) -> bool {
    !key.is_empty()
        && key != "."
        && key.len() <= 128
        && !key.contains("..")
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

pub fn mime_from_media_key(key: &str) -> &'static str {
    let Some((_, ext)) = key.rsplit_once('.') else {
        return "application/octet-stream";
    };
    if ext.eq_ignore_ascii_case("png") {
        "image/png"
    } else if ext.eq_ignore_ascii_case("webp") {
        "image/webp"
    } else if ext.eq_ignore_ascii_case("gif") {
        "image/gif"
    } else if ext.eq_ignore_ascii_case("svg") {
        "image/svg+xml"
    } else if ext.eq_ignore_ascii_case("mp4") {
        "video/mp4"
    } else if ext.eq_ignore_ascii_case("webm") {
        "video/webm"
    } else if ext.eq_ignore_ascii_case("ogg") || ext.eq_ignore_ascii_case("oga") {
        "audio/ogg"
    } else if ext.eq_ignore_ascii_case("mp3") {
        "audio/mpeg"
    } else if ext.eq_ignore_ascii_case("m4a") {
        "audio/mp4"
    } else if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        "image/jpeg"
    } else {
        "application/octet-stream"
    }
}

fn host_matches_domain(host: &str, domain: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').as_bytes();
    let dom = domain.as_bytes();
    if normalized.len() < dom.len() || dom.is_empty() {
        return false;
    }
    let split = normalized.len() - dom.len();
    (split == 0 || normalized[split - 1] == b'.')
        && normalized[split..].eq_ignore_ascii_case(dom)
}

pub fn is_allowed_telegram_url(url: &Url) -> bool {
    match url.scheme() {
        "about" | "blob" | "data" => true,
        "http" | "https" => url
            .host_str()
            .is_some_and(|h| TELEGRAM_ALLOWED_DOMAINS.iter().any(|d| host_matches_domain(h, d))),
        _ => false,
    }
}

pub fn parse_unread_from_title(title: &str) -> u32 {
    // Matches "(5) Telegram", "Telegram (5)", "(12) ..."
    let bytes = title.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > start && end < bytes.len() && bytes[end] == b')' {
                if let Ok(num_str) = std::str::from_utf8(&bytes[start..end]) {
                    if let Ok(n) = num_str.parse::<u32>() {
                        return n;
                    }
                }
            }
            i = if end > start { end } else { i + 1 };
        } else {
            i += 1;
        }
    }
    0
}

pub fn is_safe_external_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("URL không hợp lệ: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().unwrap_or("").is_empty() {
                Err("URL thiếu tên miền.".into())
            } else {
                Ok(parsed)
            }
        }
        other => Err(format!("Không cho phép mở giao thức ngoài: {other}")),
    }
}

pub fn resolve_sidecar_script(
    env_override: Option<&str>,
    current_exe: Option<&Path>,
    manifest_dir: &Path,
) -> Result<PathBuf, String> {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_file() {
                return Ok(candidate);
            }
            return Err(format!(
                "Không tìm thấy sidecar tại đường dẫn biến môi trường: {}",
                candidate.display()
            ));
        }
    }

    let rel = Path::new("sidecar").join("engine.mjs");
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(8);
    if let Some(exe) = current_exe {
        if let Some(exe_dir) = exe.parent() {
            for ancestor in exe_dir.ancestors().take(5) {
                candidates.push(ancestor.join(&rel));
            }
        }
    }
    if let Some(parent) = manifest_dir.parent() {
        candidates.push(parent.join(&rel));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join(&rel));
    }

    if let Some(found) = candidates.iter().find(|p| p.is_file()) {
        return Ok(found.clone());
    }

    Err(format!(
        "Không tìm thấy tệp sidecar/engine.mjs. Đã kiểm tra: {}",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

pub fn resolve_node_binary(env_override: Option<&str>, current_exe: Option<&Path>) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Some(exe_dir) = current_exe.and_then(|p| p.parent()) {
            for rel in [
                Path::new("runtime").join("node.exe"),
                Path::new("resources").join("runtime").join("node.exe"),
            ] {
                let bundled = exe_dir.join(rel);
                if bundled.is_file() {
                    return bundled;
                }
            }
        }
        let default_win = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
        if default_win.is_file() {
            return default_win;
        }
        PathBuf::from("node.exe")
    }
    #[cfg(not(windows))]
    {
        let _ = current_exe;
        PathBuf::from("node")
    }
}

pub fn browser_args_for_ui() -> &'static str {
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
     --disable-background-timer-throttling \
     --disable-renderer-backgrounding \
     --disable-backgrounding-occluded-windows"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_url_validation_allows_only_http_https() {
        assert!(is_safe_external_url("https://my.telegram.org").is_ok());
        assert!(is_safe_external_url("http://example.com/a").is_ok());
        assert!(is_safe_external_url("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(is_safe_external_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn telegram_url_guard_and_title_unread_parser_work() {
        assert!(is_allowed_telegram_url(&Url::parse("https://web.telegram.org/a/").unwrap()));
        assert!(is_allowed_telegram_url(&Url::parse("https://WEB.TELEGRAM.ORG./a/").unwrap()));
        assert!(is_allowed_telegram_url(&Url::parse("https://t.me/telegram").unwrap()));
        assert!(!is_allowed_telegram_url(&Url::parse("https://evil-telegram.org/").unwrap()));
        assert_eq!(parse_unread_from_title("Telegram"), 0);
        assert_eq!(parse_unread_from_title("(7) Telegram"), 7);
        assert_eq!(parse_unread_from_title("Telegram Web (14)"), 14);
        assert_eq!(parse_unread_from_title("((5)) Telegram"), 5);
    }

    #[test]
    fn webview_account_id_validation_and_profile_mapping_work() {
        assert!(is_valid_webview_account_id("tg_web_a1b2c3d4e5"));
        assert!(is_valid_webview_account_id("tg_web_0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_webview_account_id("../etc/passwd"));
        assert!(!is_valid_webview_account_id("tg_web_UPPER"));
        assert!(!is_valid_webview_account_id("tg_web_nonhex_zz"));
        assert!(!is_valid_webview_account_id("zalo_123"));
        assert!(!is_valid_webview_account_id("shell"));

        let pid1 = profile_id_for_account("tg_web_0123456789abcdef0123456789abcdef").unwrap();
        let pid2 = profile_id_for_account("tg_web_fedcba9876543210fedcba9876543210").unwrap();
        let pid_legacy = profile_id_for_account("tg_web_a1b2c3d4e5").unwrap();
        assert_ne!(pid1, pid2);
        assert_ne!(pid1, SHELL_PROFILE_ID);
        assert_ne!(pid_legacy, SHELL_PROFILE_ID);

        assert!(is_safe_media_key("av_tg_web_1234_-100555.jpg"));
        assert!(!is_safe_media_key("."));
        assert!(!is_safe_media_key("../secret.json"));
        assert!(!is_safe_media_key("a/b.jpg"));
        assert_eq!(mime_from_media_key("photo.webp"), "image/webp");
        assert_eq!(mime_from_media_key("PHOTO.JPG"), "image/jpeg");
        assert_eq!(mime_from_media_key("clip.mp4"), "video/mp4");
        assert_eq!(mime_from_media_key("sticker.webm"), "video/webm");
        assert_eq!(mime_from_media_key("voice.ogg"), "audio/ogg");
        assert_eq!(mime_from_media_key("noext"), "application/octet-stream");
    }

    #[test]
    fn write_cached_media_creates_directory_lazily_and_writes_bytes() {
        let dir = std::env::temp_dir()
            .join(format!("zalo_tg_cfg_test_{}", std::process::id()))
            .join("nested_media");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
        let path = write_cached_media(&dir, "m_test.bin", b"hello").expect("write should succeed");
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        assert_eq!(media_url_for_key("m_test.bin"), "http://ztmedia.localhost/m_test.bin");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn sidecar_script_resolves_from_manifest_parent() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let found = resolve_sidecar_script(None, None, &manifest).expect("sidecar/engine.mjs must exist");
        assert!(found.ends_with(Path::new("sidecar").join("engine.mjs")));
    }

    #[test]
    fn legacy_data_dir_migrates_seamlessly_when_target_is_empty() {
        let root = std::env::temp_dir().join(format!("ztchat_migrate_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join("com.ztchat.desktop");
        let legacy_store = sidecar_data_dir(&legacy).join("unified-store.json");
        std::fs::create_dir_all(legacy_store.parent().unwrap()).unwrap();
        std::fs::write(&legacy_store, r#"{"version":1}"#).unwrap();

        let resolved = migrate_legacy_data_dir_if_needed(target.clone());
        assert_eq!(resolved, target);
        assert!(sidecar_data_dir(&target).join("unified-store.json").is_file());
        assert!(!legacy.exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
