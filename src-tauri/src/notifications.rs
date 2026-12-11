use crate::config::{
    browser_args_for_ui, SHELL_PROFILE_ID, TOAST_WEBVIEW_LABEL, TOAST_WINDOW_LABEL,
};
use crate::power::{set_webview_memory_low, set_webview_visible, AppPowerState};
use crate::settings::DesktopSettingsState;
use crate::tray::TrayController;
use crate::webview_host::WebviewHostState;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::window::Color;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const MAX_SEEN_TOAST_KEYS: usize = 256;
const MAX_BUFFERED_TOASTS: usize = 3;
const FRESH_MESSAGE_WINDOW_MS: i64 = 120_000;
const TOAST_WINDOW_WIDTH: f64 = 380.0;
const TOAST_DEFAULT_HEIGHT: f64 = 112.0;

#[derive(Debug, Clone)]
pub struct ConvMeta {
    pub id: String,
    pub account_id: String,
    pub account_label: String,
    pub platform: String,
    pub peer_id: String,
    pub thread_type: String,
    pub title: String,
    pub avatar: String,
    pub is_bot: bool,
    pub is_muted: bool,
    pub is_archived: bool,
    pub unread_count: u32,
}

#[derive(Debug, Clone)]
pub struct AccountMeta {
    pub id: String,
    pub platform: String,
    pub label: String,
    pub mode: String,
    pub unread_total: u32,
    pub conversation_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopToastPayload {
    pub toast_id: String,
    pub conv_id: String,
    pub platform: String,
    pub account_label: String,
    pub thread_type: String,
    pub is_bot: bool,
    pub title: String,
    pub sender_name: String,
    pub preview: String,
    pub avatar: String,
    pub peer_id: String,
    pub timestamp: i64,
    pub unread_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastBootstrap {
    pub items: Vec<DesktopToastPayload>,
    pub theme: String,
}

#[derive(Default)]
struct TrackerInner {
    accounts: HashMap<String, AccountMeta>,
    conversations: HashMap<String, ConvMeta>,
    active_conv_id: Option<String>,
    seen_keys: HashSet<String>,
    seen_order: VecDeque<String>,
    toast_created: bool,
    toast_ready: bool,
    pending_items: Vec<DesktopToastPayload>,
}

#[derive(Default)]
pub struct NotificationCoordinator {
    inner: Mutex<TrackerInner>,
    creating_toast: AtomicBool,
    allow_show: AtomicBool,
}

impl NotificationCoordinator {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(TrackerInner::default()),
            creating_toast: AtomicBool::new(false),
            allow_show: AtomicBool::new(false),
        })
    }

    pub fn can_show_toast(&self) -> bool {
        self.allow_show.load(Ordering::Acquire)
    }

    pub fn get_conversation(&self, conv_id: &str) -> Option<ConvMeta> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.conversations.get(conv_id).cloned())
    }

    pub fn set_active_conversation(&self, app: &AppHandle, conv_id: Option<String>, unread_override: Option<u32>) {
        let next_unread = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.active_conv_id = conv_id.clone();
            if let Some(ref cid) = conv_id {
                if let Some(conv) = guard.conversations.get_mut(cid) {
                    conv.unread_count = 0;
                }
            }
            unread_override.unwrap_or_else(|| compute_total_unread(&guard))
        };
        sync_tray_unread(app, next_unread);
        if let Some(cid) = conv_id {
            self.clear_toast_for_conversation(app, &cid);
        }
    }

    pub fn ingest_rpc_result(&self, app: &AppHandle, method: &str, result: &Value) {
        let unread_opt = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            match method {
                "get_state" => {
                    if let Some(accs) = result.get("accounts").and_then(Value::as_array) {
                        guard.accounts.clear();
                        for a in accs {
                            if let Some(meta) = parse_account_meta(a) {
                                guard.accounts.insert(meta.id.clone(), meta);
                            }
                        }
                    }
                    if let Some(convs) = result.get("conversations").and_then(Value::as_array) {
                        guard.conversations.clear();
                        for c in convs {
                            if let Some(meta) = parse_conv_meta(c, &guard.accounts, None) {
                                guard.conversations.insert(meta.id.clone(), meta);
                            }
                        }
                    }
                    Some(compute_total_unread(&guard))
                }
                "mark_read" => {
                    if let Some(conv) = result.get("conversation") {
                        let existing = conv
                            .get("id")
                            .and_then(Value::as_str)
                            .and_then(|id| guard.conversations.get(id));
                        if let Some(meta) = parse_conv_meta(conv, &guard.accounts, existing) {
                            guard.conversations.insert(meta.id.clone(), meta);
                        }
                    }
                    Some(compute_total_unread(&guard))
                }
                _ => None,
            }
        };
        if let Some(unread) = unread_opt {
            sync_tray_unread(app, unread);
        }
    }

    pub fn ingest_sidecar_event(&self, app: &AppHandle, event: &str, payload: &Value) {
        match event {
            "account_updated" => {
                let unread = {
                    let Ok(mut guard) = self.inner.lock() else {
                        return;
                    };
                    if let Some(meta) = parse_account_meta(payload) {
                        let lbl = meta.label.clone();
                        let aid = meta.id.clone();
                        guard.accounts.insert(aid.clone(), meta);
                        for conv in guard.conversations.values_mut() {
                            if conv.account_id == aid {
                                conv.account_label = lbl.clone();
                            }
                        }
                    }
                    compute_total_unread(&guard)
                };
                sync_tray_unread(app, unread);
            }
            "account_removed" => {
                let unread = {
                    let Ok(mut guard) = self.inner.lock() else {
                        return;
                    };
                    if let Some(aid) = payload.get("accountId").and_then(Value::as_str) {
                        guard.accounts.remove(aid);
                    }
                    if let Some(accs) = payload.get("accounts").and_then(Value::as_array) {
                        guard.accounts.clear();
                        for a in accs {
                            if let Some(meta) = parse_account_meta(a) {
                                guard.accounts.insert(meta.id.clone(), meta);
                            }
                        }
                    }
                    if let Some(convs) = payload.get("conversations").and_then(Value::as_array) {
                        guard.conversations.clear();
                        for c in convs {
                            if let Some(meta) = parse_conv_meta(c, &guard.accounts, None) {
                                guard.conversations.insert(meta.id.clone(), meta);
                            }
                        }
                    }
                    compute_total_unread(&guard)
                };
                sync_tray_unread(app, unread);
            }
            "conversations_updated" => {
                let unread = {
                    let Ok(mut guard) = self.inner.lock() else {
                        return;
                    };
                    if let Some(convs) = payload.get("conversations").and_then(Value::as_array) {
                        let prev_map = std::mem::take(&mut guard.conversations);
                        for c in convs {
                            let existing = c
                                .get("id")
                                .and_then(Value::as_str)
                                .and_then(|id| prev_map.get(id));
                            if let Some(mut meta) = parse_conv_meta(c, &guard.accounts, existing) {
                                if guard.active_conv_id.as_deref() == Some(meta.id.as_str()) {
                                    meta.unread_count = 0;
                                }
                                guard.conversations.insert(meta.id.clone(), meta);
                            }
                        }
                    }
                    compute_total_unread(&guard)
                };
                sync_tray_unread(app, unread);
            }
            "message_new" => {
                self.handle_message_new(app, payload, false);
            }
            _ => {}
        }
    }

    pub fn push_demo_toast(&self, app: &AppHandle, payload: DesktopToastPayload) {
        self.enqueue_toast(app, payload);
    }

    fn handle_message_new(&self, app: &AppHandle, payload: &Value, bypass_focus: bool) {
        let (toast_item_opt, unread) = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if let Some(conv_val) = payload.get("conversation") {
                let existing = conv_val
                    .get("id")
                    .and_then(Value::as_str)
                    .and_then(|id| guard.conversations.get(id));
                if let Some(mut meta) = parse_conv_meta(conv_val, &guard.accounts, existing) {
                    let is_active_open = guard.active_conv_id.as_deref() == Some(meta.id.as_str())
                        && app
                            .try_state::<Arc<AppPowerState>>()
                            .map(|p| p.is_main_actively_focused())
                            .unwrap_or(false);
                    if is_active_open {
                        meta.unread_count = 0;
                    }
                    guard.conversations.insert(meta.id.clone(), meta);
                }
            }
            let total_unread = compute_total_unread(&guard);
            let candidate = build_toast_candidate(app, &mut guard, payload, bypass_focus);
            (candidate, total_unread)
        };

        sync_tray_unread(app, unread);

        if let Some(toast) = toast_item_opt {
            self.enqueue_toast(app, toast);
        }
    }

    fn enqueue_toast(&self, app: &AppHandle, item: DesktopToastPayload) {
        self.allow_show.store(true, Ordering::Release);
        let should_emit_now = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if guard.toast_ready && app.get_webview_window(TOAST_WINDOW_LABEL).is_some() {
                true
            } else {
                guard.pending_items.retain(|it| it.conv_id != item.conv_id);
                guard.pending_items.push(item.clone());
                if guard.pending_items.len() > MAX_BUFFERED_TOASTS {
                    let drain = guard.pending_items.len() - MAX_BUFFERED_TOASTS;
                    guard.pending_items.drain(0..drain);
                }
                false
            }
        };

        if should_emit_now {
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(wv) = app_clone.get_webview(TOAST_WEBVIEW_LABEL) {
                    // Wake WebView2 controller BEFORE pushing toast so CSS animations and JS timers
                    // start in lockstep instead of stalling behind a hidden/throttled frame clock.
                    set_webview_visible(&wv, true);
                    set_webview_memory_low(&wv, false);
                }
                let _ = app_clone.emit_to(TOAST_WEBVIEW_LABEL, "toast:push", item);
            });
            return;
        }

        if !self.creating_toast.swap(true, Ordering::AcqRel) {
            let app_clone = app.clone();
            // Spawn outside the main event loop callback so WebView2's STA pump does not deadlock `RunOnMainThread`.
            let spawned = std::thread::Builder::new()
                .name("ztchat-toast-init".into())
                .spawn(move || {
                    let _ = ensure_toast_window(&app_clone);
                    if let Some(notif) = app_clone.try_state::<Arc<NotificationCoordinator>>() {
                        notif.creating_toast.store(false, Ordering::Release);
                    }
                });
            if spawned.is_err() {
                self.creating_toast.store(false, Ordering::Release);
            }
        }
    }

    pub fn take_bootstrap_for_toast(&self, app: &AppHandle) -> ToastBootstrap {
        let theme = app
            .try_state::<Arc<DesktopSettingsState>>()
            .map(|s| s.get().theme)
            .unwrap_or_else(|| "obsidian".to_string());
        let Ok(mut guard) = self.inner.lock() else {
            return ToastBootstrap {
                items: Vec::new(),
                theme,
            };
        };
        guard.toast_ready = true;
        guard.toast_created = true;
        let items = std::mem::take(&mut guard.pending_items);
        if !items.is_empty() {
            self.allow_show.store(true, Ordering::Release);
            let app_clone = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(wv) = app_clone.get_webview(TOAST_WEBVIEW_LABEL) {
                    set_webview_visible(&wv, true);
                    set_webview_memory_low(&wv, false);
                }
            });
        }
        ToastBootstrap { items, theme }
    }

    pub fn clear_toast_for_conversation(&self, app: &AppHandle, conv_id: &str) {
        let emit_clear = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.pending_items.retain(|it| it.conv_id != conv_id);
            guard.toast_ready
        };
        if emit_clear {
            let _ = app.emit_to(TOAST_WEBVIEW_LABEL, "toast:clear-conv", conv_id.to_string());
        }
    }

    pub fn clear_all_toasts(&self, app: &AppHandle) {
        self.allow_show.store(false, Ordering::Release);
        let emit_clear = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.pending_items.clear();
            guard.toast_ready
        };
        if emit_clear {
            let _ = app.emit_to(TOAST_WEBVIEW_LABEL, "toast:clear-all", ());
        }
        hide_toast_window(app);
    }
}

fn sync_tray_unread(app: &AppHandle, unread: u32) {
    if let Some(tray) = app.try_state::<Arc<TrayController>>() {
        tray.update_unread(unread);
    }
}

fn compute_total_unread(guard: &TrackerInner) -> u32 {
    let mut sum = 0u32;
    for conv in guard.conversations.values() {
        if conv.is_muted || conv.is_archived {
            continue;
        }
        sum = sum.saturating_add(conv.unread_count);
    }
    for acc in guard.accounts.values() {
        if acc.mode == "webview" && acc.conversation_count == 0 && acc.unread_total > 0 {
            sum = sum.saturating_add(acc.unread_total);
        }
    }
    sum
}

fn parse_account_meta(v: &Value) -> Option<AccountMeta> {
    let id = v.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    Some(AccountMeta {
        id,
        platform: v
            .get("platform")
            .and_then(Value::as_str)
            .unwrap_or("telegram")
            .to_string(),
        label: v
            .get("label")
            .and_then(Value::as_str)
            .or_else(|| v.get("displayName").and_then(Value::as_str))
            .unwrap_or("")
            .to_string(),
        mode: v
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        unread_total: v.get("unreadTotal").and_then(Value::as_u64).unwrap_or(0) as u32,
        conversation_count: v
            .get("conversationCount")
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32,
    })
}

fn parse_conv_meta(
    v: &Value,
    accounts: &HashMap<String, AccountMeta>,
    existing: Option<&ConvMeta>,
) -> Option<ConvMeta> {
    let id = v.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let account_id = v
        .get("accountId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| existing.map(|e| e.account_id.clone()))
        .unwrap_or_default();
    let account_label = accounts
        .get(&account_id)
        .map(|a| a.label.clone())
        .or_else(|| existing.map(|e| e.account_label.clone()))
        .unwrap_or_default();
    Some(ConvMeta {
        id,
        account_id,
        account_label,
        platform: v
            .get("platform")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.map(|e| e.platform.clone()))
            .unwrap_or_else(|| "telegram".to_string()),
        peer_id: v
            .get("peerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.map(|e| e.peer_id.clone()))
            .unwrap_or_default(),
        thread_type: v
            .get("threadType")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.map(|e| e.thread_type.clone()))
            .unwrap_or_else(|| "user".to_string()),
        title: v
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.map(|e| e.title.clone()))
            .unwrap_or_else(|| "Hội thoại mới".to_string()),
        avatar: v
            .get("avatar")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| existing.map(|e| e.avatar.clone()))
            .unwrap_or_default(),
        is_bot: v
            .get("isBot")
            .and_then(Value::as_bool)
            .or_else(|| existing.map(|e| e.is_bot))
            .unwrap_or(false),
        is_muted: v
            .get("isMuted")
            .and_then(Value::as_bool)
            .or_else(|| existing.map(|e| e.is_muted))
            .unwrap_or(false),
        is_archived: v
            .get("isArchived")
            .and_then(Value::as_bool)
            .or_else(|| existing.map(|e| e.is_archived))
            .unwrap_or(false),
        unread_count: v
            .get("unreadCount")
            .and_then(Value::as_u64)
            .map(|n| n as u32)
            .or_else(|| existing.map(|e| e.unread_count))
            .unwrap_or(0),
    })
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn build_message_preview(msg: &Value) -> String {
    let text = msg
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !text.is_empty() {
        return text.chars().take(160).collect();
    }
    match msg.get("mediaType").and_then(Value::as_str).unwrap_or("") {
        "Ảnh" => "Đã gửi một ảnh".to_string(),
        "Video" => "Đã gửi một video".to_string(),
        "Sticker" => "Đã gửi nhãn dán".to_string(),
        "GIF" => "Đã gửi ảnh GIF".to_string(),
        "Tệp" => "Đã gửi một tệp".to_string(),
        "Âm thanh" | "Voice" => "Đã gửi tin nhắn thoại".to_string(),
        other if !other.is_empty() => format!("[{other}]"),
        _ => "Tin nhắn mới".to_string(),
    }
}

fn build_toast_candidate(
    app: &AppHandle,
    guard: &mut TrackerInner,
    payload: &Value,
    bypass_focus: bool,
) -> Option<DesktopToastPayload> {
    if !bypass_focus {
        let notify_enabled = app
            .try_state::<Arc<DesktopSettingsState>>()
            .map(|s| s.desktop_notifications_enabled())
            .unwrap_or(true);
        if !notify_enabled {
            return None;
        }
        let main_focused = app
            .try_state::<Arc<AppPowerState>>()
            .map(|p| p.is_main_actively_focused())
            .unwrap_or(false);
        if main_focused {
            return None;
        }
    }

    build_toast_candidate_from_guard(guard, payload, now_epoch_ms(), bypass_focus)
}

fn build_toast_candidate_from_guard(
    guard: &mut TrackerInner,
    payload: &Value,
    now_ms: i64,
    bypass_focus: bool,
) -> Option<DesktopToastPayload> {
    if !bypass_focus
        && (payload.get("silent").and_then(Value::as_bool).unwrap_or(false)
            || payload
                .get("replaceLocalId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()))
    {
        return None;
    }

    let msg = payload.get("message")?;
    if msg.get("isSelf").and_then(Value::as_bool).unwrap_or(false)
        || msg.get("isEdited").and_then(Value::as_bool).unwrap_or(false)
        || msg.get("recalled").and_then(Value::as_bool).unwrap_or(false)
    {
        return None;
    }

    let msg_id = match msg.get("id") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => return None,
    };
    if msg_id.is_empty() || msg_id.starts_with("local_") || msg_id.contains('.') {
        return None;
    }

    let conv_id = msg
        .get("convId")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .get("conversation")
                .and_then(|c| c.get("id"))
                .and_then(Value::as_str)
        })?
        .to_string();
    if conv_id.is_empty() {
        return None;
    }

    let ts = msg
        .get("timestamp")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if !bypass_focus && ts > 0 && now_ms.saturating_sub(ts) > FRESH_MESSAGE_WINDOW_MS {
        return None;
    }

    let conv_meta = guard.conversations.get(&conv_id).cloned();
    if !bypass_focus {
        let payload_muted = payload
            .get("conversation")
            .and_then(|c| c.get("isMuted"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let payload_archived = payload
            .get("conversation")
            .and_then(|c| c.get("isArchived"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if payload_muted || payload_archived {
            return None;
        }
        if let Some(ref cm) = conv_meta {
            if cm.is_muted || cm.is_archived {
                return None;
            }
        }
    }

    let dedup_key = format!("{conv_id}:{msg_id}");
    if guard.seen_keys.contains(&dedup_key) {
        return None;
    }
    if guard.seen_order.len() >= MAX_SEEN_TOAST_KEYS {
        if let Some(old) = guard.seen_order.pop_front() {
            guard.seen_keys.remove(&old);
        }
    }
    guard.seen_keys.insert(dedup_key.clone());
    guard.seen_order.push_back(dedup_key);

    let title = conv_meta
        .as_ref()
        .map(|c| c.title.clone())
        .or_else(|| {
            payload
                .get("conversation")
                .and_then(|c| c.get("title"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "ZTChat".to_string());

    let avatar = conv_meta
        .as_ref()
        .map(|c| c.avatar.clone())
        .filter(|a| !a.is_empty())
        .or_else(|| {
            msg.get("senderAvatar")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();

    let platform = conv_meta
        .as_ref()
        .map(|c| c.platform.clone())
        .or_else(|| {
            msg.get("platform")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "telegram".to_string());

    let thread_type = conv_meta
        .as_ref()
        .map(|c| c.thread_type.clone())
        .unwrap_or_else(|| "user".to_string());

    let sender_name = msg
        .get("senderName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    Some(DesktopToastPayload {
        toast_id: format!("{conv_id}:{msg_id}"),
        conv_id,
        platform,
        account_label: conv_meta
            .as_ref()
            .map(|c| c.account_label.clone())
            .unwrap_or_default(),
        thread_type,
        is_bot: conv_meta.as_ref().map(|c| c.is_bot).unwrap_or(false),
        title,
        sender_name,
        preview: build_message_preview(msg),
        avatar,
        peer_id: conv_meta
            .as_ref()
            .map(|c| c.peer_id.clone())
            .unwrap_or_default(),
        timestamp: if ts > 0 { ts } else { now_epoch_ms() },
        unread_count: conv_meta.as_ref().map(|c| c.unread_count.max(1)).unwrap_or(1),
    })
}

fn ensure_toast_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window(TOAST_WINDOW_LABEL).is_some() {
        return Ok(());
    }
    let host = app
        .try_state::<Arc<WebviewHostState>>()
        .ok_or_else(|| "WebviewHostState chưa khởi tạo.".to_string())?;

    let mut builder = WebviewWindowBuilder::new(
        app,
        TOAST_WINDOW_LABEL,
        WebviewUrl::App("toast.html".into()),
    )
    .title("ZTChat Thông báo")
    .inner_size(TOAST_WINDOW_WIDTH, TOAST_DEFAULT_HEIGHT)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(false)
    .visible(false)
    .shadow(false)
    .background_color(Color(0, 0, 0, 0))
    .data_directory(host.shared_webview_dir.clone())
    .profile_identifier(SHELL_PROFILE_ID);

    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(browser_args_for_ui());
    }

    let _win = builder
        .build()
        .map_err(|e| format!("Không thể tạo cửa sổ thông báo: {e}"))?;

    if let Some(notif) = app.try_state::<Arc<NotificationCoordinator>>() {
        if let Ok(mut guard) = notif.inner.lock() {
            guard.toast_created = true;
        }
    }
    Ok(())
}

fn hide_and_sleep_toast_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(TOAST_WINDOW_LABEL) {
        // Explicit Win32 SW_HIDE ensures hiding works even when the window was shown via SW_SHOWNOACTIVATE.
        #[cfg(windows)]
        if let Ok(raw_hwnd) = win.hwnd() {
            use windows_sys::Win32::Foundation::HWND;
            use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
            let hwnd: HWND = raw_hwnd.0 as HWND;
            unsafe {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
        let _ = win.hide();
    }
    if let Some(wv) = app.get_webview(TOAST_WEBVIEW_LABEL) {
        set_webview_visible(&wv, false);
        set_webview_memory_low(&wv, true);
    }
}

pub fn hide_toast_window(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        hide_and_sleep_toast_window(&app_clone);
    });
}

/// Positions the floating toast window cleanly above the Windows taskbar in the
/// bottom-right corner without stealing keyboard focus (unless `activate_focus` is true).
pub fn position_and_show_toast_window(
    app: &AppHandle,
    logical_width: f64,
    logical_height: f64,
    show: bool,
    activate_focus: bool,
) {
    let Some(win) = app.get_webview_window(TOAST_WINDOW_LABEL) else {
        return;
    };
    if !show || logical_height <= 1.0 {
        hide_and_sleep_toast_window(app);
        return;
    }

    let scale = win.scale_factor().unwrap_or(1.0).max(0.5);
    let phys_w = (logical_width.max(240.0) * scale).round() as i32;
    let phys_h = (logical_height.max(48.0) * scale).round() as i32;
    let margin = (14.0 * scale).round() as i32;

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{HWND, RECT};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, SystemParametersInfoW, HWND_TOPMOST, SPI_GETWORKAREA,
            SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
        };

        let mut work = RECT {
            left: 0,
            top: 0,
            right: 1280,
            bottom: 720,
        };
        unsafe {
            let _ = SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                (&mut work as *mut RECT).cast(),
                0,
            );
        }
        let x = (work.right - phys_w - margin).max(work.left + margin);
        let y = (work.bottom - phys_h - margin).max(work.top + margin);
        let flags = if activate_focus {
            SWP_SHOWWINDOW | SWP_NOOWNERZORDER
        } else {
            SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW
        };

        if let Ok(raw_hwnd) = win.hwnd() {
            let hwnd: HWND = raw_hwnd.0 as HWND;
            if let Some(wv) = app.get_webview(TOAST_WEBVIEW_LABEL) {
                set_webview_visible(&wv, true);
                set_webview_memory_low(&wv, false);
            }
            unsafe {
                let _ = SetWindowPos(hwnd, HWND_TOPMOST, x, y, phys_w, phys_h, flags);
                if !activate_focus {
                    let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                }
            }
            if activate_focus {
                let _ = win.set_focus();
                if let Some(wv) = app.get_webview(TOAST_WEBVIEW_LABEL) {
                    let _ = wv.set_focus();
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (phys_w, phys_h, margin, activate_focus);
        let _ = win.show();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compute_total_unread_excludes_muted_and_archived_and_counts_webview_fallback() {
        let mut guard = TrackerInner::default();
        guard.accounts.insert(
            "z1".into(),
            AccountMeta {
                id: "z1".into(),
                platform: "zalo".into(),
                label: "Zalo".into(),
                mode: "".into(),
                unread_total: 10,
                conversation_count: 1,
            },
        );
        guard.accounts.insert(
            "tg_empty".into(),
            AccountMeta {
                id: "tg_empty".into(),
                platform: "telegram".into(),
                label: "TG Empty".into(),
                mode: "webview".into(),
                unread_total: 4,
                conversation_count: 0,
            },
        );
        guard.conversations.insert(
            "z1:u1".into(),
            ConvMeta {
                id: "z1:u1".into(),
                account_id: "z1".into(),
                account_label: "Zalo".into(),
                platform: "zalo".into(),
                peer_id: "u1".into(),
                thread_type: "user".into(),
                title: "A".into(),
                avatar: "".into(),
                is_bot: false,
                is_muted: false,
                is_archived: false,
                unread_count: 3,
            },
        );
        guard.conversations.insert(
            "z1:muted".into(),
            ConvMeta {
                id: "z1:muted".into(),
                account_id: "z1".into(),
                account_label: "Zalo".into(),
                platform: "zalo".into(),
                peer_id: "muted".into(),
                thread_type: "group".into(),
                title: "Muted".into(),
                avatar: "".into(),
                is_bot: false,
                is_muted: true,
                is_archived: false,
                unread_count: 99,
            },
        );
        guard.conversations.insert(
            "z1:arch".into(),
            ConvMeta {
                id: "z1:arch".into(),
                account_id: "z1".into(),
                account_label: "Zalo".into(),
                platform: "zalo".into(),
                peer_id: "arch".into(),
                thread_type: "user".into(),
                title: "Arch".into(),
                avatar: "".into(),
                is_bot: false,
                is_muted: false,
                is_archived: true,
                unread_count: 50,
            },
        );

        assert_eq!(compute_total_unread(&guard), 7);
    }

    #[test]
    fn build_message_preview_handles_text_and_media_fallbacks() {
        assert_eq!(build_message_preview(&json!({ "text": "  Xin chào  " })), "Xin chào");
        assert_eq!(build_message_preview(&json!({ "mediaType": "Ảnh" })), "Đã gửi một ảnh");
        assert_eq!(build_message_preview(&json!({ "mediaType": "Sticker" })), "Đã gửi nhãn dán");
        assert_eq!(build_message_preview(&json!({})), "Tin nhắn mới");
    }

    #[test]
    fn parse_conv_meta_preserves_existing_flags_on_partial_patch() {
        let mut accounts = HashMap::new();
        accounts.insert(
            "tg1".into(),
            AccountMeta {
                id: "tg1".into(),
                platform: "telegram".into(),
                label: "Main TG".into(),
                mode: "webview".into(),
                unread_total: 0,
                conversation_count: 1,
            },
        );
        let existing = ConvMeta {
            id: "tg1:100".into(),
            account_id: "tg1".into(),
            account_label: "Main TG".into(),
            platform: "telegram".into(),
            peer_id: "100".into(),
            thread_type: "group".into(),
            title: "Muted Group".into(),
            avatar: "http://ztmedia.localhost/av_100.jpg".into(),
            is_bot: false,
            is_muted: true,
            is_archived: true,
            unread_count: 5,
        };
        let partial = json!({ "id": "tg1:100", "unreadCount": 6 });
        let merged = parse_conv_meta(&partial, &accounts, Some(&existing)).unwrap();
        assert!(merged.is_muted);
        assert!(merged.is_archived);
        assert_eq!(merged.title, "Muted Group");
        assert_eq!(merged.avatar, "http://ztmedia.localhost/av_100.jpg");
        assert_eq!(merged.unread_count, 6);
    }

    #[test]
    fn toast_candidate_dedups_and_blocks_silent_edited_replayed_and_muted_payloads() {
        let mut guard = TrackerInner::default();
        let now_ms = 1_796_970_000_000i64;
        guard.conversations.insert(
            "tg1:200".into(),
            ConvMeta {
                id: "tg1:200".into(),
                account_id: "tg1".into(),
                account_label: "TG".into(),
                platform: "telegram".into(),
                peer_id: "200".into(),
                thread_type: "user".into(),
                title: "Alice".into(),
                avatar: "".into(),
                is_bot: false,
                is_muted: false,
                is_archived: false,
                unread_count: 1,
            },
        );

        // Silent update (e.g. edit or updateChatLastMessage) must never toast
        let silent_payload = json!({
            "silent": true,
            "message": { "id": "501", "convId": "tg1:200", "isSelf": false, "text": "Edited", "timestamp": now_ms }
        });
        assert!(build_toast_candidate_from_guard(&mut guard, &silent_payload, now_ms, false).is_none());

        // Optimistic ID replacement must never toast
        let replace_payload = json!({
            "replaceLocalId": "local_1",
            "message": { "id": "502", "convId": "tg1:200", "isSelf": false, "text": "Replaced", "timestamp": now_ms }
        });
        assert!(build_toast_candidate_from_guard(&mut guard, &replace_payload, now_ms, false).is_none());

        // Muted conversation in payload must never toast
        let muted_payload = json!({
            "conversation": { "id": "tg1:201", "isMuted": true },
            "message": { "id": "503", "convId": "tg1:201", "isSelf": false, "text": "Muted", "timestamp": now_ms }
        });
        assert!(build_toast_candidate_from_guard(&mut guard, &muted_payload, now_ms, false).is_none());

        // Valid fresh message produces exactly one toast; replaying same id is deduplicated
        let fresh_payload = json!({
            "message": { "id": "504", "convId": "tg1:200", "isSelf": false, "text": "Hello", "timestamp": now_ms - 500 }
        });
        let first = build_toast_candidate_from_guard(&mut guard, &fresh_payload, now_ms, false);
        assert!(first.is_some());
        assert_eq!(first.unwrap().toast_id, "tg1:200:504");
        assert!(build_toast_candidate_from_guard(&mut guard, &fresh_payload, now_ms, false).is_none());
    }
}
