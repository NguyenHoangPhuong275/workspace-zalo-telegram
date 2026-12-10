import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import type {
  AuthFlowPayload,
  BridgePushEvent,
  BridgeStateResponse,
  ChatMessage,
  Conversation,
  Platform,
  PublicAccount,
  RuntimeStats,
  TelegramConfigPublic,
} from "./types";

type RailView = "all" | "zalo" | "telegram" | "unread";
type ConvSubFilter = "all" | "unread" | "user" | "group";

interface AddModalState {
  open: boolean;
  platform: Platform;
  zaloMethod: "qr" | "credentials";
  telegramMethod: "web_qr" | "mtproto_qr" | "phone";
  label: string;
  zaloCookie: string;
  zaloImei: string;
  tgApiId: string;
  tgApiHash: string;
  tgPhone: string;
  tgCode: string;
  tgPassword: string;
  flow: AuthFlowPayload | null;
  busy: boolean;
  error: string | null;
}

interface AppState {
  accounts: PublicAccount[];
  conversations: Conversation[];
  messagesByConv: Record<string, ChatMessage[]>;
  telegramConfig: TelegramConfigPublic;
  runtimeStats: RuntimeStats | null;
  railView: RailView;
  selectedAccountId: string | null;
  activeWebviewAccountId: string | null;
  subFilter: ConvSubFilter;
  searchQuery: string;
  selectedConvId: string | null;
  loadingMessages: boolean;
  sendingMessage: boolean;
  draftByConv: Record<string, string>;
  editingTags: boolean;
  tagDraft: string;
  toast: string | null;
  modal: AddModalState;
}

const state: AppState = {
  accounts: [],
  conversations: [],
  messagesByConv: {},
  telegramConfig: { configured: false, apiId: null, apiHashPreview: "" },
  runtimeStats: null,
  railView: "all",
  selectedAccountId: null,
  activeWebviewAccountId: null,
  subFilter: "all",
  searchQuery: "",
  selectedConvId: null,
  loadingMessages: false,
  sendingMessage: false,
  draftByConv: {},
  editingTags: false,
  tagDraft: "",
  toast: null,
  modal: {
    open: false,
    platform: "zalo",
    zaloMethod: "qr",
    telegramMethod: "web_qr",
    label: "",
    zaloCookie: "",
    zaloImei: "",
    tgApiId: "",
    tgApiHash: "",
    tgPhone: "",
    tgCode: "",
    tgPassword: "",
    flow: null,
    busy: false,
    error: null,
  },
};

let toastTimer: number | null = null;

function showToast(msg: string) {
  state.toast = msg;
  render();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 3200);
}

async function bridgeCall<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return await invoke<T>("bridge_call", { method, params });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatShortTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "Hôm qua";
  }
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
}

function formatDateHeading(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Hôm nay";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Hôm qua";
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function accountById(id: string): PublicAccount | undefined {
  return state.accounts.find((a) => a.id === id);
}

function statusLabel(status: string): string {
  switch (status) {
    case "online":
      return "Trực tuyến";
    case "connecting":
      return "Đang kết nối...";
    case "reconnecting":
      return "Đang nối lại...";
    case "error":
      return "Lỗi kết nối";
    default:
      return "Ngoại tuyến";
  }
}

function filteredConversations(): Conversation[] {
  const q = state.searchQuery.trim().toLowerCase();
  return state.conversations.filter((c) => {
    if (state.selectedAccountId && c.accountId !== state.selectedAccountId) return false;
    if (state.railView === "zalo" && c.platform !== "zalo") return false;
    if (state.railView === "telegram" && c.platform !== "telegram") return false;
    if (state.railView === "unread" && c.unreadCount <= 0) return false;

    if (state.subFilter === "unread" && c.unreadCount <= 0) return false;
    if (state.subFilter === "user" && c.threadType !== "user") return false;
    if (state.subFilter === "group" && c.threadType === "user") return false;

    if (q) {
      const acc = accountById(c.accountId);
      const hay = [c.title, c.lastMessageText, c.lastMessageSender, acc?.label || "", ...(c.tags || [])]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function upsertAccountLocal(acc: PublicAccount) {
  const idx = state.accounts.findIndex((a) => a.id === acc.id);
  if (idx === -1) state.accounts.push(acc);
  else state.accounts[idx] = acc;
}

function upsertConversationLocal(conv: Conversation) {
  const idx = state.conversations.findIndex((c) => c.id === conv.id);
  if (idx === -1) state.conversations.push(conv);
  else state.conversations[idx] = conv;
  state.conversations.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
  });
}

function appendMessageLocal(msg: ChatMessage) {
  const list = state.messagesByConv[msg.convId] || [];
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx === -1) {
    list.push(msg);
    list.sort((a, b) => a.timestamp - b.timestamp);
  } else {
    list[idx] = msg;
  }
  state.messagesByConv[msg.convId] = list;
}

async function loadInitialState() {
  try {
    const res = await bridgeCall<BridgeStateResponse>("get_state");
    state.accounts = res.accounts || [];
    state.conversations = res.conversations || [];
    state.telegramConfig = res.telegramConfig || { configured: false, apiId: null, apiHashPreview: "" };
    if (state.telegramConfig.apiId && !state.modal.tgApiId) {
      state.modal.tgApiId = String(state.telegramConfig.apiId);
    }
    // Pre-initialize saved embedded Telegram WebView sessions in the background
    for (const acc of state.accounts) {
      if (acc.mode === "webview") {
        invoke("ensure_account_webview", { accountId: acc.id }).catch(() => {});
      }
    }
    render();
  } catch (err) {
    showToast(`Lỗi tải dữ liệu bridge: ${String(err)}`);
  }
}

async function setActiveEmbeddedAccount(accountId: string | null) {
  state.activeWebviewAccountId = accountId;
  try {
    await invoke("activate_account_webview", { accountId });
  } catch (err) {
    showToast(`Không mở được khung Telegram: ${String(err)}`);
  }
  render();
}

async function pollRuntimeStats() {
  try {
    state.runtimeStats = await invoke<RuntimeStats>("get_runtime_stats");
    const el = document.getElementById("telemetry-box");
    if (el && state.runtimeStats) {
      el.innerHTML = renderTelemetryInner(state.runtimeStats);
    }
  } catch {}
}

async function selectConversation(convId: string) {
  state.selectedConvId = convId;
  state.editingTags = false;
  state.loadingMessages = true;
  render();

  try {
    const res = await bridgeCall<{ convId: string; messages: ChatMessage[] }>("get_messages", {
      convId,
      refresh: true,
      limit: 50,
    });
    state.messagesByConv[convId] = res.messages || [];
    const conv = state.conversations.find((c) => c.id === convId);
    if (conv && conv.unreadCount > 0) {
      const readRes = await bridgeCall<{ conversation: Conversation | null }>("mark_read", { convId });
      if (readRes.conversation) upsertConversationLocal(readRes.conversation);
    }
  } catch (err) {
    showToast(`Không tải được lịch sử tin nhắn: ${String(err)}`);
  } finally {
    state.loadingMessages = false;
    render();
    scrollMessagesToBottom();
  }
}

function scrollMessagesToBottom() {
  requestAnimationFrame(() => {
    const scroller = document.getElementById("messages-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
}

async function sendCurrentMessage() {
  const convId = state.selectedConvId;
  if (!convId || state.sendingMessage) return;
  const text = (state.draftByConv[convId] || "").trim();
  if (!text) return;

  state.sendingMessage = true;
  render();
  try {
    const res = await bridgeCall<{ message: ChatMessage; conversation: Conversation }>("send_message", {
      convId,
      text,
    });
    state.draftByConv[convId] = "";
    if (res.message) appendMessageLocal(res.message);
    if (res.conversation) upsertConversationLocal(res.conversation);
  } catch (err) {
    showToast(`Gửi tin thất bại: ${String(err)}`);
  } finally {
    state.sendingMessage = false;
    render();
    scrollMessagesToBottom();
  }
}

function openAddModal(platform: Platform = "zalo") {
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.tgCode = "";
  state.modal.tgPassword = "";
  if (state.telegramConfig.apiId && !state.modal.tgApiId) {
    state.modal.tgApiId = String(state.telegramConfig.apiId);
  }
  invoke("set_overlay_open", { open: true }).catch(() => {});
  render();
}

async function closeAddModal() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    try {
      await bridgeCall("auth_cancel", { flowId: state.modal.flow.flowId });
    } catch {}
  }
  state.modal.open = false;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.error = null;
  invoke("set_overlay_open", { open: false }).catch(() => {});
  render();
}

async function addTelegramDirectQrAccount() {
  state.modal.busy = true;
  state.modal.error = null;
  render();
  try {
    const res = await bridgeCall<{ account: PublicAccount }>("telegram_add_webview_account", {
      label: state.modal.label,
    });
    const acc = res.account;
    if (acc) {
      upsertAccountLocal(acc);
      state.modal.open = false;
      state.modal.label = "";
      state.selectedAccountId = acc.id;
      await invoke("set_overlay_open", { open: false }).catch(() => {});
      await setActiveEmbeddedAccount(acc.id);
      showToast(`Quét mã QR Telegram để đăng nhập vào ${acc.label}.`);
    }
  } catch (err) {
    state.modal.error = String(err);
  } finally {
    state.modal.busy = false;
    render();
  }
}

async function startZaloQr() {
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = { flowId: "", platform: "zalo", state: "starting", message: "Đang yêu cầu mã QR từ Zalo..." };
  render();
  try {
    const res = await bridgeCall<{ flowId: string }>("zalo_start_qr", { label: state.modal.label });
    if (state.modal.flow && !state.modal.flow.flowId) {
      state.modal.flow.flowId = res.flowId;
    }
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    render();
  }
}

async function submitZaloCredentials() {
  state.modal.busy = true;
  state.modal.error = null;
  render();
  try {
    const res = await bridgeCall<{ account: PublicAccount }>("zalo_login_credentials", {
      label: state.modal.label,
      cookie: state.modal.zaloCookie,
      imei: state.modal.zaloImei,
    });
    if (res.account) upsertAccountLocal(res.account);
    state.modal.open = false;
    state.modal.zaloCookie = "";
    state.modal.zaloImei = "";
    showToast(`Đã thêm tài khoản Zalo: ${res.account?.displayName || ""}`);
  } catch (err) {
    state.modal.error = String(err);
  } finally {
    state.modal.busy = false;
    render();
  }
}

async function startTelegramQr() {
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "telegram",
    state: "starting",
    message: "Đang kết nối MTProto và tạo mã QR Telegram...",
  };
  render();
  try {
    const res = await bridgeCall<{ flowId: string }>("telegram_start_qr", {
      label: state.modal.label,
      apiId: state.modal.tgApiId ? Number(state.modal.tgApiId) : undefined,
      apiHash: state.modal.tgApiHash || undefined,
    });
    if (state.modal.flow && !state.modal.flow.flowId) {
      state.modal.flow.flowId = res.flowId;
    }
    const st = await bridgeCall<BridgeStateResponse>("get_state");
    state.telegramConfig = st.telegramConfig;
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    render();
  }
}

async function startTelegramPhone() {
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "telegram",
    state: "starting",
    message: "Đang gửi yêu cầu mã OTP tới Telegram...",
  };
  render();
  try {
    const res = await bridgeCall<{ flowId: string }>("telegram_start_phone", {
      label: state.modal.label,
      phoneNumber: state.modal.tgPhone,
      apiId: state.modal.tgApiId ? Number(state.modal.tgApiId) : undefined,
      apiHash: state.modal.tgApiHash || undefined,
    });
    if (state.modal.flow && !state.modal.flow.flowId) {
      state.modal.flow.flowId = res.flowId;
    }
    const st = await bridgeCall<BridgeStateResponse>("get_state");
    state.telegramConfig = st.telegramConfig;
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    render();
  }
}

async function submitTelegramInput(kind: "code" | "password") {
  if (!state.modal.flow?.flowId) return;
  state.modal.busy = true;
  state.modal.error = null;
  render();
  try {
    await bridgeCall("auth_submit_input", {
      flowId: state.modal.flow.flowId,
      ...(kind === "code" ? { code: state.modal.tgCode } : { password: state.modal.tgPassword }),
    });
    if (kind === "code") state.modal.tgCode = "";
    if (kind === "password") state.modal.tgPassword = "";
  } catch (err) {
    state.modal.error = String(err);
  } finally {
    state.modal.busy = false;
    render();
  }
}

function handleBridgePush(push: BridgePushEvent) {
  switch (push.event) {
    case "auth_flow": {
      const payload = push.payload as AuthFlowPayload;
      if (state.modal.open) {
        if (!state.modal.flow?.flowId || state.modal.flow.flowId === payload.flowId) {
          state.modal.flow = payload;
          if (payload.state === "error") {
            state.modal.error = payload.error || payload.message || "Lỗi xác thực.";
          }
          if (payload.state === "success" && payload.account) {
            upsertAccountLocal(payload.account);
            state.modal.open = false;
            state.modal.flow = null;
            state.modal.label = "";
            invoke("set_overlay_open", { open: false }).catch(() => {});
            showToast(`Đã kết nối ${payload.account.platform === "zalo" ? "Zalo" : "Telegram"}: ${payload.account.displayName}`);
          }
          render();
        }
      }
      break;
    }
    case "account_updated": {
      const acc = push.payload as PublicAccount;
      if (acc?.id) {
        upsertAccountLocal(acc);
        render();
      }
      break;
    }
    case "account_removed": {
      const p = push.payload as { accountId: string; accounts: PublicAccount[]; conversations: Conversation[] };
      state.accounts = p.accounts || [];
      state.conversations = p.conversations || [];
      if (state.selectedAccountId === p.accountId) state.selectedAccountId = null;
      if (state.activeWebviewAccountId === p.accountId) {
        state.activeWebviewAccountId = null;
      }
      invoke("close_account_webview", { accountId: p.accountId }).catch(() => {});
      if (state.selectedConvId && !state.conversations.some((c) => c.id === state.selectedConvId)) {
        state.selectedConvId = null;
      }
      render();
      break;
    }
    case "conversations_updated": {
      const p = push.payload as { conversations: Conversation[] };
      if (Array.isArray(p.conversations)) {
        state.conversations = p.conversations;
        render();
      }
      break;
    }
    case "message_new": {
      const p = push.payload as { message: ChatMessage; conversation: Conversation };
      if (p.message) appendMessageLocal(p.message);
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          bridgeCall("mark_read", { convId: p.conversation.id }).catch(() => {});
          p.conversation.unreadCount = 0;
        }
        upsertConversationLocal(p.conversation);
      }
      render();
      if (p.message && state.selectedConvId === p.message.convId) {
        scrollMessagesToBottom();
      }
      break;
    }
  }
}

function renderTelemetryInner(stats: RuntimeStats | null): string {
  if (!stats) {
    return `<span class="telemetry-main">RAM: đang đo...</span><span class="telemetry-sub">App + WebView2 + Sidecar</span>`;
  }
  return `
    <span class="telemetry-main">RAM: ${stats.totalPrivateMb.toFixed(1)} MB Priv</span>
    <span class="telemetry-sub">${stats.totalWorkingSetMb.toFixed(1)} MB WS · ${stats.processCount} tiến trình</span>
  `;
}

function renderAvatar(title: string, avatarUrl: string, platform: Platform): string {
  const stamp = platform === "zalo" ? "Z" : "T";
  const inner = avatarUrl
    ? `<img src="${escapeHtml(avatarUrl)}" alt="" />`
    : `<span>${escapeHtml(initials(title))}</span>`;
  return `
    <div class="avatar">
      ${inner}
      <span class="channel-stamp ${platform}">${stamp}</span>
    </div>
  `;
}

function renderRail(): string {
  const convUnread = state.conversations.reduce((s, c) => s + (c.unreadCount || 0), 0);
  const webviewUnread = state.accounts
    .filter((a) => a.mode === "webview")
    .reduce((s, a) => s + (a.unreadTotal || 0), 0);
  const totalUnread = convUnread + webviewUnread;
  const zaloUnread = state.conversations
    .filter((c) => c.platform === "zalo")
    .reduce((s, c) => s + (c.unreadCount || 0), 0);
  const tgUnread =
    state.conversations
      .filter((c) => c.platform === "telegram")
      .reduce((s, c) => s + (c.unreadCount || 0), 0) + webviewUnread;
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;

  const accountCards =
    state.accounts.length === 0
      ? `
        <div class="rail-empty-box">
          <div class="rail-empty-text">Chưa có tài khoản Zalo hoặc Telegram nào được kết nối.</div>
          <div class="rail-empty-btns">
            <button class="btn-secondary" data-action="open-add" data-platform="zalo">+ Zalo</button>
            <button class="btn-secondary" data-action="open-add" data-platform="telegram">+ Telegram</button>
          </div>
        </div>
      `
      : state.accounts
          .map((acc) => {
            const isActive = state.selectedAccountId === acc.id;
            return `
              <div class="account-card ${isActive ? "active" : ""}" data-action="select-account" data-account-id="${escapeHtml(acc.id)}">
                ${renderAvatar(acc.label, acc.avatar, acc.platform)}
                <div class="account-meta">
                  <div class="account-name-row">
                    <span class="dot ${acc.status}"></span>
                    <span class="account-name" title="${escapeHtml(acc.displayName)}">${escapeHtml(acc.label)}</span>
                  </div>
                  <div class="account-sub" title="${escapeHtml(acc.error || statusLabel(acc.status))}">
                    ${escapeHtml(acc.error ? "Lỗi phiên" : statusLabel(acc.status))} · ${acc.mode === "webview" ? "QR trực tiếp" : `${acc.conversationCount} chat`}
                  </div>
                </div>
                <div class="account-actions">
                  ${acc.unreadTotal > 0 ? `<span class="count-badge unread">${acc.unreadTotal}</span>` : ""}
                  <button class="icon-btn" title="${acc.status === "online" ? "Đồng bộ lại" : "Kết nối lại"}" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">↻</button>
                  <button class="icon-btn danger" title="Gỡ tài khoản" data-action="remove-account" data-account-id="${escapeHtml(acc.id)}">×</button>
                </div>
              </div>
            `;
          })
          .join("");

  return `
    <aside class="account-rail">
      <div class="rail-header">
        <div class="brand-cluster">
          <div class="brand-mark">ZT</div>
          <div>
            <div class="brand-title">Chat Hub</div>
            <div class="brand-sub">
              <span class="dot ${onlineCount > 0 ? "online" : "offline"}"></span>
              <span>${onlineCount}/${state.accounts.length} trực tuyến</span>
            </div>
          </div>
        </div>
      </div>

      <div class="rail-cta-wrap">
        <button class="btn-primary" id="btn-add-account" data-action="open-add" data-platform="zalo">
          <span>＋</span>
          <span>Thêm tài khoản</span>
        </button>
      </div>

      <div class="rail-section-label"><span>Hộp thư chung</span></div>
      <nav class="nav-list">
        <button class="nav-item ${!state.selectedAccountId && state.railView === "all" ? "active" : ""}" data-action="set-rail-view" data-view="all">
          <span class="nav-item-left"><span class="platform-pill all">*</span><span>Tất cả hội thoại</span></span>
          ${totalUnread > 0 ? `<span class="count-badge unread">${totalUnread}</span>` : `<span class="count-badge">${state.conversations.length}</span>`}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "zalo" ? "active" : ""}" data-action="set-rail-view" data-view="zalo">
          <span class="nav-item-left"><span class="platform-pill zalo">Z</span><span>Zalo</span></span>
          ${zaloUnread > 0 ? `<span class="count-badge unread">${zaloUnread}</span>` : ""}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "telegram" ? "active" : ""}" data-action="set-rail-view" data-view="telegram">
          <span class="nav-item-left"><span class="platform-pill telegram">T</span><span>Telegram</span></span>
          ${tgUnread > 0 ? `<span class="count-badge unread">${tgUnread}</span>` : ""}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "unread" ? "active" : ""}" data-action="set-rail-view" data-view="unread">
          <span class="nav-item-left"><span class="platform-pill all">!</span><span>Chưa đọc</span></span>
          ${totalUnread > 0 ? `<span class="count-badge unread">${totalUnread}</span>` : ""}
        </button>
      </nav>

      <div class="rail-section-label">
        <span>Tài khoản (${state.accounts.length})</span>
      </div>
      <div class="accounts-scroll">
        ${accountCards}
      </div>

      <div class="telemetry-footer">
        <div class="telemetry-metrics" id="telemetry-box">
          ${renderTelemetryInner(state.runtimeStats)}
        </div>
        <button class="icon-btn" title="Mở DevTools" data-action="open-devtools">⚙</button>
      </div>
    </aside>
  `;
}

function renderConversationColumn(): string {
  const list = filteredConversations();
  const activeAcc = state.selectedAccountId ? accountById(state.selectedAccountId) : null;
  const heading = activeAcc
    ? activeAcc.label
    : state.railView === "zalo"
      ? "Hội thoại Zalo"
      : state.railView === "telegram"
        ? "Hội thoại Telegram"
        : state.railView === "unread"
          ? "Tin chưa đọc"
          : "Tất cả hội thoại";

  const itemsHtml =
    list.length === 0
      ? `
        <div class="empty-pane">
          <div class="empty-desc">
            ${
              state.accounts.length === 0
                ? "Thêm tài khoản Zalo hoặc Telegram để đồng bộ danh sách hội thoại vào đây."
                : "Không có cuộc trò chuyện nào khớp bộ lọc hiện tại."
            }
          </div>
          ${
            state.accounts.length === 0
              ? `<button class="btn-secondary" data-action="open-add" data-platform="zalo">＋ Thêm tài khoản ngay</button>`
              : ""
          }
        </div>
      `
      : list
          .map((c) => {
            const acc = accountById(c.accountId);
            const isActive = state.selectedConvId === c.id;
            const tagsHtml = (c.tags || [])
              .map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`)
              .join("");
            return `
              <button class="conv-item ${isActive ? "active" : ""}" data-action="select-conv" data-conv-id="${escapeHtml(c.id)}">
                ${renderAvatar(c.title, c.avatar, c.platform)}
                <div class="conv-body">
                  <div class="conv-top-row">
                    <span class="conv-title">${escapeHtml(c.title)}</span>
                    <span class="conv-time">${escapeHtml(formatShortTime(c.lastMessageAt))}</span>
                  </div>
                  <div class="conv-preview-row">
                    <span class="conv-preview">${escapeHtml(c.lastMessageText || "Chưa có tin nhắn")}</span>
                    ${c.unreadCount > 0 ? `<span class="count-badge unread">${c.unreadCount}</span>` : ""}
                  </div>
                  <div class="conv-meta-row">
                    <span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>
                    ${tagsHtml}
                  </div>
                </div>
              </button>
            `;
          })
          .join("");

  return `
    <section class="conv-column">
      <div class="conv-header">
        <div class="conv-header-top">
          <span class="conv-heading">${escapeHtml(heading)}</span>
          <span class="conv-count-label">${list.length}</span>
        </div>
        <input
          id="search-input"
          class="search-input"
          type="text"
          placeholder="Tìm hội thoại, tin nhắn, thẻ... (Ctrl+K)"
          value="${escapeHtml(state.searchQuery)}"
        />
        <div class="filter-pills">
          <button class="filter-pill ${state.subFilter === "all" ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
          <button class="filter-pill ${state.subFilter === "unread" ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
          <button class="filter-pill ${state.subFilter === "user" ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
          <button class="filter-pill ${state.subFilter === "group" ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
        </div>
      </div>
      <div class="conv-list">
        ${itemsHtml}
      </div>
    </section>
  `;
}

function renderChatPane(): string {
  const conv = state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;

  if (!conv) {
    return `
      <main class="chat-pane">
        <div class="empty-pane">
          <div class="empty-card">
            <div class="empty-title">Quản lý chat hợp nhất Zalo &amp; Telegram</div>
            <div class="empty-desc">
              Kết nối tài khoản Zalo (QR hoặc Cookie/IMEI) và Telegram (QR hoặc SĐT + OTP qua MTProto) để gom toàn bộ hội thoại về một giao diện chat duy nhất.
            </div>
            <div class="empty-actions">
              <button class="btn-primary accent-zalo" data-action="open-add" data-platform="zalo">＋ Thêm Zalo (QR)</button>
              <button class="btn-primary accent-telegram" data-action="open-add" data-platform="telegram">＋ Thêm Telegram</button>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  const acc = accountById(conv.accountId);
  const msgs = state.messagesByConv[conv.id] || [];
  const draft = state.draftByConv[conv.id] || "";
  const isOffline = !acc || acc.status !== "online";

  let lastDateLabel = "";
  const msgHtml =
    state.loadingMessages && msgs.length === 0
      ? `<div class="empty-pane"><div class="empty-desc">Đang tải lịch sử tin nhắn...</div></div>`
      : msgs.length === 0
        ? `<div class="empty-pane"><div class="empty-desc">Chưa có tin nhắn cục bộ cho hội thoại này. Nhắn tin bên dưới hoặc chờ tin mới realtime.</div></div>`
        : msgs
            .map((m) => {
              const dateHeading = formatDateHeading(m.timestamp);
              const divider =
                dateHeading !== lastDateLabel
                  ? ((lastDateLabel = dateHeading), `<div class="date-divider">${escapeHtml(dateHeading)}</div>`)
                  : "";
              const timeStr = new Date(m.timestamp).toLocaleTimeString("vi-VN", {
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              });
              const showSender = !m.isSelf && conv.threadType !== "user" && m.senderName;
              const mediaLink = m.mediaUrl
                ? `<a class="msg-media-link" data-action="open-url" data-url="${escapeHtml(m.mediaUrl)}">Mở đính kèm (${escapeHtml(m.mediaType || "link")})</a>`
                : "";
              return `
                ${divider}
                <div class="msg-row ${m.isSelf ? "outgoing" : "incoming"} ${conv.platform}">
                  ${showSender ? `<div class="msg-sender">${escapeHtml(m.senderName)}</div>` : ""}
                  <div class="msg-bubble">${escapeHtml(m.text || (m.mediaType ? `[${m.mediaType}]` : ""))}${mediaLink}</div>
                  <div class="msg-meta"><span>${timeStr}</span></div>
                </div>
              `;
            })
            .join("");

  const tagEditorHtml = state.editingTags
    ? `
      <input
        id="tag-input"
        class="field-input"
        style="width: 190px; height: 30px; font-size: 11.5px;"
        placeholder="VD: VIP, Cần xử lý"
        value="${escapeHtml(state.tagDraft)}"
      />
      <button class="btn-secondary" data-action="save-tags">Lưu thẻ</button>
      <button class="btn-secondary" data-action="cancel-tags">Hủy</button>
    `
    : `<button class="btn-secondary" data-action="edit-tags">＋ Gắn thẻ</button>`;

  return `
    <main class="chat-pane">
      <header class="chat-header">
        <div class="chat-header-left">
          ${renderAvatar(conv.title, conv.avatar, conv.platform)}
          <div style="min-width:0">
            <div class="chat-header-title">${escapeHtml(conv.title)}</div>
            <div class="chat-header-sub">
              <span>${conv.platform === "zalo" ? "Zalo" : "Telegram"}</span>
              <span>·</span>
              <span>${escapeHtml(acc?.label || conv.accountId)}</span>
              <span>·</span>
              <span>${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>
              ${(conv.tags || []).map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`).join("")}
            </div>
          </div>
        </div>
        <div class="chat-header-actions">
          ${tagEditorHtml}
          <button class="btn-secondary" data-action="refresh-messages" title="Tải lại tin nhắn">↻</button>
        </div>
      </header>

      <div class="messages-scroll" id="messages-scroll">
        ${msgHtml}
      </div>

      <footer class="composer-wrap">
        <div class="composer-context">
          <span>
            Đang trả lời qua <strong>${conv.platform === "zalo" ? "Zalo" : "Telegram"} · ${escapeHtml(acc?.label || "")}</strong>
          </span>
          ${
            isOffline && acc
              ? `<button class="link-btn" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">Tài khoản đang ngoại tuyến — Kết nối lại</button>`
              : `<span>Enter gửi · Shift+Enter xuống dòng</span>`
          }
        </div>
        <div class="composer-box">
          <textarea
            id="composer-input"
            class="composer-textarea"
            rows="1"
            placeholder="Nhập tin nhắn gửi tới ${escapeHtml(conv.title)}..."
            ${state.sendingMessage ? "disabled" : ""}
          >${escapeHtml(draft)}</textarea>
          <button
            class="btn-send ${conv.platform}"
            id="btn-send-msg"
            data-action="send-msg"
            ${state.sendingMessage || !draft.trim() ? "disabled" : ""}
          >
            ${state.sendingMessage ? "Đang gửi..." : "Gửi"}
          </button>
        </div>
      </footer>
    </main>
  `;
}

function renderModal(): string {
  if (!state.modal.open) return "";
  const m = state.modal;
  const flow = m.flow;

  let bodyInner = "";
  if (m.platform === "zalo") {
    const qrContent =
      m.zaloMethod === "qr"
        ? `
          ${
            flow
              ? `
                <div class="qr-stage">
                  ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Zalo QR" /></div>` : ""}
                  <div class="empty-desc">${escapeHtml(flow.message || "Đang xử lý...")}</div>
                  ${
                    flow.state === "qr_expired" || flow.state === "qr_declined" || flow.state === "error"
                      ? `<button class="btn-primary accent-zalo" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                      : ""
                  }
                </div>
              `
              : `
                <button class="btn-primary accent-zalo" id="btn-zalo-gen-qr" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>
                  ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Zalo"}
                </button>
              `
          }
          <div class="notice-box warn">
            Lưu ý kỹ thuật: Kết nối Zalo cá nhân qua giao thức không chính thức (<code>zca-js</code>). Nên kiểm thử trước với tài khoản phụ.
          </div>
        `
        : `
          <div class="field-group">
            <label class="field-label">Cookie JSON (mảng cookie từ phiên Zalo Web)</label>
            <textarea id="input-zalo-cookie" class="field-textarea" placeholder='[{"name":"zpw_sek","value":"...","domain":".zalo.me"}]'>${escapeHtml(m.zaloCookie)}</textarea>
          </div>
          <div class="field-group">
            <label class="field-label">IMEI</label>
            <input id="input-zalo-imei" class="field-input" type="text" placeholder="Nhập chuỗi IMEI phiên Zalo" value="${escapeHtml(m.zaloImei)}" />
          </div>
          <button class="btn-primary accent-zalo" data-action="zalo-submit-creds" ${m.busy ? "disabled" : ""}>
            ${m.busy ? "Đang kết nối..." : "Kết nối tài khoản Zalo"}
          </button>
        `;

    bodyInner = `
      <div class="method-tabs">
        <button class="method-tab ${m.zaloMethod === "qr" ? "active" : ""}" data-action="set-zalo-method" data-method="qr">Quét mã QR</button>
        <button class="method-tab ${m.zaloMethod === "credentials" ? "active" : ""}" data-action="set-zalo-method" data-method="credentials">Cookie + IMEI</button>
      </div>
      ${qrContent}
    `;
  } else {
    let stepContent = "";
    if (m.telegramMethod === "web_qr") {
      stepContent = `
        <div class="notice-box">
          Mở trực tiếp mã QR đăng nhập chính thức của Telegram (không cần nhập <code>API ID</code> hay <code>API Hash</code>). Phiên đăng nhập của từng tài khoản được lưu độc lập.
        </div>
        <button class="btn-primary accent-telegram" id="btn-tg-direct-qr" data-action="tg-add-direct-qr" ${m.busy ? "disabled" : ""}>
          ${m.busy ? "Đang mở khung mã QR..." : "Mở mã QR đăng nhập Telegram ngay"}
        </button>
      `;
    } else {
      const apiConfigSection = `
        <div class="field-group">
          <div class="field-label">
            <span>Cấu hình Telegram MTProto API (nhập 1 lần)</span>
            <button class="link-btn" data-action="open-url" data-url="https://my.telegram.org/apps">Lấy tại my.telegram.org ↗</button>
          </div>
          <div class="field-row">
            <input id="input-tg-api-id" class="field-input" type="text" placeholder="API ID (số)" value="${escapeHtml(m.tgApiId)}" />
            <input id="input-tg-api-hash" class="field-input" type="password" placeholder="${state.telegramConfig.configured ? `Đã lưu (${state.telegramConfig.apiHashPreview})` : "API Hash"}" value="${escapeHtml(m.tgApiHash)}" />
          </div>
        </div>
      `;

      if (flow && flow.state === "need_code") {
        stepContent = `
          ${apiConfigSection}
          <div class="notice-box">${escapeHtml(flow.message || "Nhập mã OTP Telegram")}</div>
          <div class="field-group">
            <label class="field-label">Mã OTP Telegram</label>
            <input id="input-tg-code" class="field-input" type="text" placeholder="VD: 12345" value="${escapeHtml(m.tgCode)}" />
          </div>
          <button class="btn-primary accent-telegram" data-action="tg-submit-code" ${m.busy ? "disabled" : ""}>Xác nhận mã OTP</button>
        `;
      } else if (flow && flow.state === "need_password") {
        stepContent = `
          ${apiConfigSection}
          <div class="notice-box">${escapeHtml(flow.message || "Nhập mật khẩu xác thực 2 bước (2FA)")}</div>
          <div class="field-group">
            <label class="field-label">Mật khẩu 2FA Telegram</label>
            <input id="input-tg-password" class="field-input" type="password" placeholder="Nhập mật khẩu 2FA" value="${escapeHtml(m.tgPassword)}" />
          </div>
          <button class="btn-primary accent-telegram" data-action="tg-submit-password" ${m.busy ? "disabled" : ""}>Xác nhận 2FA</button>
        `;
      } else if (m.telegramMethod === "mtproto_qr") {
        stepContent = `
          ${apiConfigSection}
          ${
            flow
              ? `
                <div class="qr-stage">
                  ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Telegram QR" /></div>` : ""}
                  <div class="empty-desc">${escapeHtml(flow.message || "Đang tạo mã QR Telegram...")}</div>
                  ${flow.state === "error" ? `<button class="btn-primary accent-telegram" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>Thử lại QR</button>` : ""}
                </div>
              `
              : `
                <button class="btn-primary accent-telegram" id="btn-tg-gen-qr" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>
                  ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR qua MTProto"}
                </button>
              `
          }
        `;
      } else {
        stepContent = `
          ${apiConfigSection}
          <div class="field-group">
            <label class="field-label">Số điện thoại (kèm mã quốc gia)</label>
            <input id="input-tg-phone" class="field-input" type="text" placeholder="+84901234567" value="${escapeHtml(m.tgPhone)}" />
          </div>
          <button class="btn-primary accent-telegram" data-action="tg-start-phone" ${m.busy ? "disabled" : ""}>
            ${m.busy ? "Đang gửi mã OTP..." : "Gửi mã OTP Telegram"}
          </button>
        `;
      }
    }

    bodyInner = `
      <div class="method-tabs">
        <button class="method-tab ${m.telegramMethod === "web_qr" ? "active" : ""}" data-action="set-tg-method" data-method="web_qr">Quét mã QR nhanh</button>
        <button class="method-tab ${m.telegramMethod === "mtproto_qr" ? "active" : ""}" data-action="set-tg-method" data-method="mtproto_qr">MTProto QR</button>
        <button class="method-tab ${m.telegramMethod === "phone" ? "active" : ""}" data-action="set-tg-method" data-method="phone">SĐT + OTP</button>
      </div>
      ${stepContent}
    `;
  }

  return `
    <div class="modal-scrim" id="modal-scrim">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="Thêm tài khoản">
        <div class="modal-header">
          <span class="modal-title">Thêm tài khoản kết nối</span>
          <button class="icon-btn" data-action="close-modal" title="Đóng">×</button>
        </div>
        <div class="modal-body">
          <div class="platform-selector">
            <button class="platform-tab zalo ${m.platform === "zalo" ? "active" : ""}" data-action="set-modal-platform" data-platform="zalo">
              <span class="platform-pill zalo">Z</span>
              <div>
                <div class="platform-tab-title">Zalo</div>
                <div class="platform-tab-sub">QR / Cookie IMEI</div>
              </div>
            </button>
            <button class="platform-tab telegram ${m.platform === "telegram" ? "active" : ""}" data-action="set-modal-platform" data-platform="telegram">
              <span class="platform-pill telegram">T</span>
              <div>
                <div class="platform-tab-title">Telegram</div>
                <div class="platform-tab-sub">Quét QR ngay / SĐT</div>
              </div>
            </button>
          </div>

          <div class="field-group">
            <label class="field-label">Tên gợi nhớ tài khoản (tuỳ chọn)</label>
            <input id="input-account-label" class="field-input" type="text" placeholder="VD: ${m.platform === "zalo" ? "Zalo Công việc" : "Telegram Cá nhân"}" value="${escapeHtml(m.label)}" />
          </div>

          ${bodyInner}
          ${m.error ? `<div class="notice-box error">${escapeHtml(m.error)}</div>` : ""}
        </div>
      </div>
    </div>
  `;
}

function renderEmbeddedTelegramWorkspace(acc: PublicAccount): string {
  return `
    <section class="embed-workspace">
      <header class="embed-topbar">
        <div class="chat-header-left">
          <span class="platform-pill telegram">T</span>
          <span class="chat-header-title">${escapeHtml(acc.label)}</span>
          <span class="chat-header-sub">
            <span class="dot ${acc.status}"></span>
            <span>${escapeHtml(statusLabel(acc.status))} · Phiên Telegram QR trực tiếp</span>
          </span>
        </div>
        <div class="chat-header-actions">
          <button class="btn-secondary" data-action="reload-webview" data-account-id="${escapeHtml(acc.id)}">↻ Tải lại</button>
          <button class="btn-secondary" data-action="exit-webview">← Hộp thư chung</button>
        </div>
      </header>
      <div class="embed-stage-placeholder">Đang nạp giao diện Telegram chính thức...</div>
    </section>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const activeEl = document.activeElement as HTMLElement | null;
  const activeId = activeEl?.id || "";
  const selStart = activeEl && "selectionStart" in activeEl ? (activeEl as HTMLInputElement).selectionStart : null;

  const activeWebAcc = state.activeWebviewAccountId ? accountById(state.activeWebviewAccountId) : undefined;
  const rightContent = activeWebAcc
    ? renderEmbeddedTelegramWorkspace(activeWebAcc)
    : `${renderConversationColumn()}${renderChatPane()}`;

  root.innerHTML = `
    <div class="hub-layout ${activeWebAcc ? "embedded-mode" : ""}">
      ${renderRail()}
      ${rightContent}
    </div>
    ${renderModal()}
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
  `;

  if (activeId) {
    const restored = document.getElementById(activeId) as HTMLInputElement | HTMLTextAreaElement | null;
    if (restored) {
      restored.focus();
      if (selStart !== null && typeof restored.setSelectionRange === "function") {
        try {
          restored.setSelectionRange(selStart, selStart);
        } catch {}
      }
    }
  }
}

function bindEvents() {
  document.addEventListener("click", async (ev) => {
    const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
    if (!target) {
      if ((ev.target as HTMLElement | null)?.id === "modal-scrim") {
        await closeAddModal();
      }
      return;
    }

    const action = target.dataset.action;
    switch (action) {
      case "open-add":
        openAddModal((target.dataset.platform as Platform) || "zalo");
        break;
      case "close-modal":
        await closeAddModal();
        break;
      case "set-modal-platform": {
        const nextPlatform = target.dataset.platform as Platform;
        if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
          bridgeCall("auth_cancel", { flowId: state.modal.flow.flowId }).catch(() => {});
        }
        state.modal.platform = nextPlatform;
        state.modal.flow = null;
        state.modal.error = null;
        render();
        break;
      }
      case "set-zalo-method":
        state.modal.zaloMethod = target.dataset.method as "qr" | "credentials";
        state.modal.error = null;
        render();
        break;
      case "set-tg-method":
        state.modal.telegramMethod = target.dataset.method as "web_qr" | "mtproto_qr" | "phone";
        state.modal.error = null;
        render();
        break;
      case "tg-add-direct-qr":
        await addTelegramDirectQrAccount();
        break;
      case "zalo-start-qr":
        await startZaloQr();
        break;
      case "zalo-submit-creds":
        await submitZaloCredentials();
        break;
      case "tg-start-qr":
        await startTelegramQr();
        break;
      case "tg-start-phone":
        await startTelegramPhone();
        break;
      case "tg-submit-code":
        await submitTelegramInput("code");
        break;
      case "tg-submit-password":
        await submitTelegramInput("password");
        break;
      case "set-rail-view": {
        const view = (target.dataset.view as RailView) || "all";
        state.selectedAccountId = null;
        state.railView = view;
        if (view === "telegram") {
          const hasProtoTg = state.conversations.some((c) => c.platform === "telegram");
          const firstWebTg = state.accounts.find((a) => a.platform === "telegram" && a.mode === "webview");
          if (!hasProtoTg && firstWebTg) {
            state.selectedAccountId = firstWebTg.id;
            await setActiveEmbeddedAccount(firstWebTg.id);
            break;
          }
        }
        await setActiveEmbeddedAccount(null);
        break;
      }
      case "select-account": {
        const id = target.dataset.accountId || null;
        const acc = id ? accountById(id) : undefined;
        if (acc?.mode === "webview") {
          if (state.activeWebviewAccountId === acc.id) {
            state.selectedAccountId = null;
            await setActiveEmbeddedAccount(null);
          } else {
            state.selectedAccountId = acc.id;
            await setActiveEmbeddedAccount(acc.id);
          }
        } else {
          state.selectedAccountId = state.selectedAccountId === id ? null : id;
          await setActiveEmbeddedAccount(null);
        }
        break;
      }
      case "reload-webview": {
        const accountId = target.dataset.accountId;
        if (accountId) {
          invoke("reload_account_webview", { accountId }).catch(() => {});
        }
        break;
      }
      case "exit-webview": {
        state.selectedAccountId = null;
        await setActiveEmbeddedAccount(null);
        break;
      }
      case "sync-or-reconnect": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        const acc = accountById(accountId);
        if (acc?.mode === "webview") {
          invoke("reload_account_webview", { accountId }).catch(() => {});
          showToast(`Đang tải lại ${acc.label}...`);
          break;
        }
        try {
          if (acc?.status === "online") {
            showToast(`Đang đồng bộ ${acc.label}...`);
            await bridgeCall("account_sync", { accountId });
            showToast(`Đã đồng bộ ${acc.label}.`);
          } else {
            showToast(`Đang kết nối lại ${acc?.label || accountId}...`);
            await bridgeCall("account_reconnect", { accountId });
          }
        } catch (err) {
          showToast(`Thất bại: ${String(err)}`);
        }
        break;
      }
      case "remove-account": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        try {
          await bridgeCall("account_remove", { accountId });
          showToast("Đã gỡ tài khoản.");
        } catch (err) {
          showToast(`Không thể gỡ tài khoản: ${String(err)}`);
        }
        break;
      }
      case "set-subfilter":
        state.subFilter = (target.dataset.filter as ConvSubFilter) || "all";
        render();
        break;
      case "select-conv": {
        const convId = target.dataset.convId;
        if (convId) await selectConversation(convId);
        break;
      }
      case "refresh-messages":
        if (state.selectedConvId) await selectConversation(state.selectedConvId);
        break;
      case "send-msg":
        await sendCurrentMessage();
        break;
      case "edit-tags": {
        const conv = state.conversations.find((c) => c.id === state.selectedConvId);
        state.editingTags = true;
        state.tagDraft = (conv?.tags || []).join(", ");
        render();
        break;
      }
      case "cancel-tags":
        state.editingTags = false;
        render();
        break;
      case "save-tags": {
        if (!state.selectedConvId) break;
        const tags = state.tagDraft
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        try {
          const res = await bridgeCall<{ conversation: Conversation }>("set_conversation_tags", {
            convId: state.selectedConvId,
            tags,
          });
          if (res.conversation) upsertConversationLocal(res.conversation);
          state.editingTags = false;
          render();
        } catch (err) {
          showToast(`Lỗi lưu thẻ: ${String(err)}`);
        }
        break;
      }
      case "open-url": {
        const url = target.dataset.url;
        if (url) {
          invoke("open_external_url", { url }).catch((err) => showToast(`Không mở được link: ${String(err)}`));
        }
        break;
      }
      case "open-devtools":
        invoke("open_devtools").catch(() => {});
        break;
    }
  });

  document.addEventListener("input", (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) return;
    switch (el.id) {
      case "search-input":
        state.searchQuery = el.value;
        render();
        break;
      case "composer-input":
        if (state.selectedConvId) {
          state.draftByConv[state.selectedConvId] = el.value;
          const sendBtn = document.getElementById("btn-send-msg") as HTMLButtonElement | null;
          if (sendBtn) sendBtn.disabled = state.sendingMessage || !el.value.trim();
        }
        break;
      case "tag-input":
        state.tagDraft = el.value;
        break;
      case "input-account-label":
        state.modal.label = el.value;
        break;
      case "input-zalo-cookie":
        state.modal.zaloCookie = el.value;
        break;
      case "input-zalo-imei":
        state.modal.zaloImei = el.value;
        break;
      case "input-tg-api-id":
        state.modal.tgApiId = el.value;
        break;
      case "input-tg-api-hash":
        state.modal.tgApiHash = el.value;
        break;
      case "input-tg-phone":
        state.modal.tgPhone = el.value;
        break;
      case "input-tg-code":
        state.modal.tgCode = el.value;
        break;
      case "input-tg-password":
        state.modal.tgPassword = el.value;
        break;
    }
  });

  document.addEventListener("keydown", async (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      document.getElementById("search-input")?.focus();
      return;
    }
    if (ev.key === "Escape" && state.modal.open) {
      ev.preventDefault();
      await closeAddModal();
      return;
    }
    const el = ev.target as HTMLElement | null;
    if (el?.id === "composer-input" && ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      await sendCurrentMessage();
    }
  });
}

async function boot() {
  render();
  bindEvents();
  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgePush(ev.payload);
  });
  await listen<{ accountId: string; status?: string; unreadCount?: number }>("webview:event", (ev) => {
    const p = ev.payload;
    if (!p?.accountId) return;
    bridgeCall("account_update_webview_meta", {
      accountId: p.accountId,
      status: p.status,
      unreadCount: p.unreadCount,
    }).catch(() => {});
  });
  await loadInitialState();
  await pollRuntimeStats();
  window.setInterval(pollRuntimeStats, 3000);

  try {
    const e2e = await invoke<string | null>("get_e2e_action");
    if (e2e === "open_tg_modal") {
      openAddModal("telegram");
    } else if (e2e === "open_tg_direct_qr") {
      openAddModal("telegram");
      await addTelegramDirectQrAccount();
    }
  } catch {}
}

boot();
