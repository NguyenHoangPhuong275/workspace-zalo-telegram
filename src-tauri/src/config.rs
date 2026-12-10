use std::path::{Path, PathBuf};
use url::Url;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const SHELL_WEBVIEW_LABEL: &str = "shell";
pub const RAIL_WIDTH_LOGICAL: f64 = 244.0;
pub const DEFAULT_WINDOW_WIDTH: f64 = 1240.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 760.0;
pub const MIN_WINDOW_WIDTH: f64 = 900.0;
pub const MIN_WINDOW_HEIGHT: f64 = 560.0;

pub const TELEGRAM_WEB_URL: &str = "https://web.telegram.org/a/";
const TELEGRAM_ALLOWED_DOMAINS: &[&str] = &["telegram.org", "t.me"];

pub const DATA_DIR_ENV_VAR: &str = "ZALO_TG_DATA_DIR";
pub const SIDECAR_PATH_ENV_VAR: &str = "ZALO_TG_SIDECAR_PATH";
pub const NODE_BIN_ENV_VAR: &str = "ZALO_TG_NODE_BIN";
pub const NO_AUTO_RECONNECT_ENV_VAR: &str = "ZALO_TG_NO_AUTO_RECONNECT";

pub fn resolve_base_data_dir(env_override: Option<&str>, app_local_data_dir: PathBuf) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    app_local_data_dir
}

pub fn webview_profile_dir(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("webview-ui")
}

pub fn account_webview_profile_dir(base_data_dir: &Path, account_id: &str) -> Result<PathBuf, String> {
    if !is_valid_webview_account_id(account_id) {
        return Err(format!("Mã tài khoản WebView không hợp lệ: {account_id}"));
    }
    Ok(base_data_dir.join("profiles").join(account_id))
}

pub fn is_valid_webview_account_id(account_id: &str) -> bool {
    !account_id.is_empty()
        && account_id.len() <= 48
        && account_id.starts_with("tg_web_")
        && account_id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

pub fn sidecar_data_dir(base_data_dir: &Path) -> PathBuf {
    base_data_dir.join("bridge-data")
}

fn host_matches_domain(host: &str, domain: &str) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    normalized == domain || normalized.ends_with(&format!(".{domain}"))
}

pub fn is_allowed_telegram_url(url: &Url) -> bool {
    match url.scheme() {
        "about" | "blob" | "data" => true,
        "http" | "https" => url
            .host_str()
            .map(|h| TELEGRAM_ALLOWED_DOMAINS.iter().any(|d| host_matches_domain(h, d)))
            .unwrap_or(false),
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
        }
        i += 1;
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

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(exe) = current_exe {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("sidecar").join("server.mjs"));
            for ancestor in exe_dir.ancestors().take(5) {
                candidates.push(ancestor.join("sidecar").join("server.mjs"));
            }
        }
    }
    if let Some(parent) = manifest_dir.parent() {
        candidates.push(parent.join("sidecar").join("server.mjs"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("sidecar").join("server.mjs"));
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    Err(format!(
        "Không tìm thấy tệp sidecar/server.mjs. Đã kiểm tra: {}",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

pub fn resolve_node_binary(env_override: Option<&str>) -> PathBuf {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        let default_win = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
        if default_win.is_file() {
            return default_win;
        }
        PathBuf::from("node.exe")
    }
    #[cfg(not(windows))]
    {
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
        assert!(is_allowed_telegram_url(&Url::parse("https://t.me/telegram").unwrap()));
        assert!(!is_allowed_telegram_url(&Url::parse("https://evil-telegram.org/").unwrap()));
        assert_eq!(parse_unread_from_title("Telegram"), 0);
        assert_eq!(parse_unread_from_title("(7) Telegram"), 7);
        assert_eq!(parse_unread_from_title("Telegram Web (14)"), 14);
    }

    #[test]
    fn webview_account_id_validation_prevents_path_traversal() {
        assert!(is_valid_webview_account_id("tg_web_a1b2c3d4e5"));
        assert!(!is_valid_webview_account_id("../etc/passwd"));
        assert!(!is_valid_webview_account_id("tg_web_UPPER"));
        assert!(!is_valid_webview_account_id("zalo_123"));
    }

    #[test]
    fn sidecar_script_resolves_from_manifest_parent() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let found = resolve_sidecar_script(None, None, &manifest).expect("sidecar/server.mjs must exist");
        assert!(found.ends_with(Path::new("sidecar").join("server.mjs")));
    }
}
