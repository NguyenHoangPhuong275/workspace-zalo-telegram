use crate::config::desktop_settings_path;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub close_to_tray: bool,
    pub desktop_notifications: bool,
    pub theme: String,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            desktop_notifications: true,
            theme: "obsidian".to_string(),
        }
    }
}

pub fn normalize_theme_name(raw: &str) -> String {
    match raw.trim() {
        "midnight" => "midnight".to_string(),
        "daylight" => "daylight".to_string(),
        _ => "obsidian".to_string(),
    }
}

pub struct DesktopSettingsState {
    path: PathBuf,
    inner: Mutex<DesktopSettings>,
}

impl DesktopSettingsState {
    pub fn load_or_default(base_data_dir: &std::path::Path) -> Self {
        let path = desktop_settings_path(base_data_dir);
        let loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DesktopSettings>(&raw).ok())
            .map(|mut s| {
                s.theme = normalize_theme_name(&s.theme);
                s
            })
            .unwrap_or_default();
        Self {
            path,
            inner: Mutex::new(loaded),
        }
    }

    pub fn get(&self) -> DesktopSettings {
        self.inner
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn close_to_tray_enabled(&self) -> bool {
        self.inner.lock().map(|g| g.close_to_tray).unwrap_or(true)
    }

    pub fn desktop_notifications_enabled(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.desktop_notifications)
            .unwrap_or(true)
    }

    pub fn update(
        &self,
        close_to_tray: Option<bool>,
        desktop_notifications: Option<bool>,
        theme: Option<String>,
    ) -> DesktopSettings {
        let next = {
            let Ok(mut guard) = self.inner.lock() else {
                return DesktopSettings::default();
            };
            if let Some(v) = close_to_tray {
                guard.close_to_tray = v;
            }
            if let Some(v) = desktop_notifications {
                guard.desktop_notifications = v;
            }
            if let Some(t) = theme {
                guard.theme = normalize_theme_name(&t);
            }
            guard.clone()
        };
        if let Ok(json) = serde_json::to_string_pretty(&next) {
            if let Some(parent) = self.path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let tmp = self.path.with_extension("json.tmp");
            if std::fs::write(&tmp, &json).is_ok() && std::fs::rename(&tmp, &self.path).is_err() {
                let _ = std::fs::write(&self.path, &json);
                let _ = std::fs::remove_file(&tmp);
            }
        }
        next
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_settings_persist_and_normalize_theme() {
        let dir = std::env::temp_dir().join(format!("ztchat_settings_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let state = DesktopSettingsState::load_or_default(&dir);
        assert_eq!(state.get(), DesktopSettings::default());

        let updated = state.update(Some(false), Some(true), Some("daylight".into()));
        assert!(!updated.close_to_tray);
        assert!(updated.desktop_notifications);
        assert_eq!(updated.theme, "daylight");

        let reloaded = DesktopSettingsState::load_or_default(&dir);
        assert_eq!(reloaded.get(), updated);

        let sanitized = state.update(None, None, Some("unknown-theme".into()));
        assert_eq!(sanitized.theme, "obsidian");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
