use crate::notifications::NotificationCoordinator;
use crate::power::AppPowerState;
use crate::settings::{DesktopSettings, DesktopSettingsState};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

const TRAY_ID: &str = "ztchat-tray";
const MENU_OPEN: &str = "tray_open";
const MENU_UNREAD: &str = "tray_unread";
const MENU_CLOSE_TO_TRAY: &str = "tray_close_to_tray";
const MENU_DESKTOP_TOAST: &str = "tray_desktop_toast";
const MENU_HIDE: &str = "tray_hide";
const MENU_QUIT: &str = "tray_quit";

/// Composites an anti-aliased red circular unread dot with a dark hairline rim
/// onto the bottom-left corner of an RGBA tray icon (matching Telegram Desktop tray style).
pub fn compose_unread_badge_rgba(base_rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let mut out = base_rgba.to_vec();
    if width < 8 || height < 8 || out.len() != (width as usize) * (height as usize) * 4 {
        return out;
    }

    let w = width as f32;
    let h = height as f32;
    let cx = w * 0.24;
    let cy = h * 0.76;
    let dot_r = (w * 0.185).max(3.0);
    let rim_r = dot_r + (w * 0.048).max(1.0);

    for y in 0..height {
        for x in 0..width {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist > rim_r + 0.75 {
                continue;
            }
            let idx = ((y * width + x) * 4) as usize;
            let cov = (rim_r + 0.5 - dist).clamp(0.0, 1.0);
            let dot_cov = (dot_r + 0.5 - dist).clamp(0.0, 1.0);

            // Blend dark rim (#0b1018) over icon, then bright red dot (#ef4444) over rim
            let bg_r = out[idx] as f32;
            let bg_g = out[idx + 1] as f32;
            let bg_b = out[idx + 2] as f32;
            let bg_a = out[idx + 3] as f32;

            let rim_r_c = bg_r * (1.0 - cov) + 11.0 * cov;
            let rim_g_c = bg_g * (1.0 - cov) + 16.0 * cov;
            let rim_b_c = bg_b * (1.0 - cov) + 24.0 * cov;
            let rim_a_c = (bg_a * (1.0 - cov) + 255.0 * cov).clamp(0.0, 255.0);

            out[idx] = (rim_r_c * (1.0 - dot_cov) + 239.0 * dot_cov).round() as u8;
            out[idx + 1] = (rim_g_c * (1.0 - dot_cov) + 68.0 * dot_cov).round() as u8;
            out[idx + 2] = (rim_b_c * (1.0 - dot_cov) + 68.0 * dot_cov).round() as u8;
            out[idx + 3] = (rim_a_c * (1.0 - dot_cov) + 255.0 * dot_cov)
                .clamp(0.0, 255.0)
                .round() as u8;
        }
    }
    out
}

fn format_unread_status(unread: u32) -> String {
    if unread == 0 {
        "Không có tin nhắn chưa đọc".to_string()
    } else if unread > 99 {
        "99+ tin nhắn chưa đọc".to_string()
    } else {
        format!("{unread} tin nhắn chưa đọc")
    }
}

pub struct TrayController {
    tray: Mutex<Option<TrayIcon<Wry>>>,
    base_icon: Image<'static>,
    unread_icon: Image<'static>,
    unread_item: MenuItem<Wry>,
    close_to_tray_item: CheckMenuItem<Wry>,
    desktop_toast_item: CheckMenuItem<Wry>,
    has_badge: AtomicBool,
    last_unread: AtomicU32,
}

impl TrayController {
    pub fn install(app: &AppHandle, settings: &DesktopSettings) -> Result<Arc<Self>, String> {
        let base_icon = if let Some(icon) = app.default_window_icon() {
            Image::new_owned(icon.rgba().to_vec(), icon.width(), icon.height())
        } else {
            Image::new_owned(vec![0u8; 32 * 32 * 4], 32, 32)
        };
        let badge_rgba =
            compose_unread_badge_rgba(base_icon.rgba(), base_icon.width(), base_icon.height());
        let unread_icon = Image::new_owned(badge_rgba, base_icon.width(), base_icon.height());

        let open_item = MenuItem::with_id(app, MENU_OPEN, "Mở ZTChat", true, None::<&str>)
            .map_err(|e| e.to_string())?;
        let unread_item = MenuItem::with_id(
            app,
            MENU_UNREAD,
            format_unread_status(0),
            false,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
        let close_to_tray_item = CheckMenuItem::with_id(
            app,
            MENU_CLOSE_TO_TRAY,
            "Thu gọn xuống khay khi đóng (×)",
            true,
            settings.close_to_tray,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        let desktop_toast_item = CheckMenuItem::with_id(
            app,
            MENU_DESKTOP_TOAST,
            "Thông báo nổi ngoài màn hình",
            true,
            settings.desktop_notifications,
            None::<&str>,
        )
        .map_err(|e| e.to_string())?;
        let hide_item =
            MenuItem::with_id(app, MENU_HIDE, "Chạy ngầm tiết kiệm RAM ngay", true, None::<&str>)
                .map_err(|e| e.to_string())?;
        let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
        let quit_item = MenuItem::with_id(app, MENU_QUIT, "Thoát hoàn toàn ZTChat", true, None::<&str>)
            .map_err(|e| e.to_string())?;

        let menu = Menu::with_items(
            app,
            &[
                &open_item,
                &unread_item,
                &sep1,
                &close_to_tray_item,
                &desktop_toast_item,
                &hide_item,
                &sep2,
                &quit_item,
            ],
        )
        .map_err(|e| e.to_string())?;

        let tray_icon = TrayIconBuilder::with_id(TRAY_ID)
            .icon(base_icon.clone())
            .tooltip("ZTChat — Đang kết nối ngầm")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_tray_icon_event(|tray, event| {
                let restore = matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    }
                );
                if restore {
                    let app = tray.app_handle().clone();
                    if let Some(power) = app.try_state::<Arc<AppPowerState>>() {
                        power.restore_from_tray(&app);
                    }
                }
            })
            .on_menu_event(|app, event| {
                handle_tray_menu_event(app, event.id().as_ref());
            })
            .build(app)
            .map_err(|e| e.to_string())?;

        Ok(Arc::new(Self {
            tray: Mutex::new(Some(tray_icon)),
            base_icon,
            unread_icon,
            unread_item,
            close_to_tray_item,
            desktop_toast_item,
            has_badge: AtomicBool::new(false),
            last_unread: AtomicU32::new(0),
        }))
    }

    pub fn update_unread(&self, unread: u32) {
        let prev = self.last_unread.swap(unread, Ordering::AcqRel);
        let want_badge = unread > 0;
        let prev_badge = self.has_badge.swap(want_badge, Ordering::AcqRel);

        if prev != unread {
            let _ = self.unread_item.set_text(format_unread_status(unread));
        }

        if let Ok(guard) = self.tray.lock() {
            if let Some(ref tray) = *guard {
                if prev_badge != want_badge {
                    let next_icon = if want_badge {
                        self.unread_icon.clone()
                    } else {
                        self.base_icon.clone()
                    };
                    let _ = tray.set_icon(Some(next_icon));
                }
                if prev != unread {
                    let tip = if unread == 0 {
                        "ZTChat".to_string()
                    } else if unread > 99 {
                        "ZTChat — 99+ tin nhắn chưa đọc".to_string()
                    } else {
                        format!("ZTChat — {unread} tin nhắn chưa đọc")
                    };
                    let _ = tray.set_tooltip(Some(tip));
                }
            }
        }
    }

    pub fn sync_settings_checks(&self, settings: &DesktopSettings) {
        let _ = self.close_to_tray_item.set_checked(settings.close_to_tray);
        let _ = self
            .desktop_toast_item
            .set_checked(settings.desktop_notifications);
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.tray.lock() {
            *guard = None;
        }
    }
}

fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    match id {
        MENU_OPEN => {
            if let Some(power) = app.try_state::<Arc<AppPowerState>>() {
                power.restore_from_tray(app);
            }
        }
        MENU_HIDE => {
            if let Some(power) = app.try_state::<Arc<AppPowerState>>() {
                power.enter_tray_background(app);
            }
        }
        MENU_CLOSE_TO_TRAY => {
            if let Some(settings) = app.try_state::<Arc<DesktopSettingsState>>() {
                let cur = settings.close_to_tray_enabled();
                let next = settings.update(Some(!cur), None, None);
                if let Some(tray) = app.try_state::<Arc<TrayController>>() {
                    tray.sync_settings_checks(&next);
                }
                if !next.desktop_notifications {
                    if let Some(notif) = app.try_state::<Arc<NotificationCoordinator>>() {
                        notif.clear_all_toasts(app);
                    }
                }
                let _ = app.emit("desktop-settings-updated", next);
            }
        }
        MENU_DESKTOP_TOAST => {
            if let Some(settings) = app.try_state::<Arc<DesktopSettingsState>>() {
                let cur = settings.desktop_notifications_enabled();
                let next = settings.update(None, Some(!cur), None);
                if let Some(tray) = app.try_state::<Arc<TrayController>>() {
                    tray.sync_settings_checks(&next);
                }
                if !next.desktop_notifications {
                    if let Some(notif) = app.try_state::<Arc<NotificationCoordinator>>() {
                        notif.clear_all_toasts(app);
                    }
                }
                let _ = app.emit("desktop-settings-updated", next);
            }
        }
        MENU_QUIT => {
            if let Some(power) = app.try_state::<Arc<AppPowerState>>() {
                power.request_full_exit();
            }
            if let Some(tray) = app.try_state::<Arc<TrayController>>() {
                tray.shutdown();
            }
            app.exit(0);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_tray_badge_composites_red_dot_in_bottom_left_without_corrupting_other_corners() {
        let mut rgba = vec![0u8; 32 * 32 * 4];
        // Seed bright blue background across entire square
        for px in rgba.as_chunks_mut::<4>().0 {
            px[0] = 16;
            px[1] = 104;
            px[2] = 240;
            px[3] = 255;
        }

        let badged = compose_unread_badge_rgba(&rgba, 32, 32);
        assert_eq!(badged.len(), rgba.len());

        // Center of badge (cx=7.68, cy=24.32) -> pixel (7, 24) must be solid red
        let dot_idx = (24 * 32 + 7) * 4;
        assert!(badged[dot_idx] > 220, "expected red R channel");
        assert!(badged[dot_idx + 1] < 90, "expected low G channel");
        assert!(badged[dot_idx + 2] < 90, "expected low B channel");
        assert_eq!(badged[dot_idx + 3], 255);

        // Top-right corner (28, 3) must remain untouched blue
        let tr_idx = (3 * 32 + 28) * 4;
        assert_eq!(&badged[tr_idx..tr_idx + 4], &[16, 104, 240, 255]);
    }
}
