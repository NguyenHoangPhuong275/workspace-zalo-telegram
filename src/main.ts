import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { EMOJI_CATEGORIES, QUICK_REACTIONS, peerPalette } from "./emoji";
import { ICONS } from "./icons";
import type {
  AuthFlowPayload,
  BridgePushEvent,
  BridgeStateResponse,
  ChatMessage,
  Conversation,
  Platform,
  PublicAccount,
  ReplyPreview,
  RuntimeStats,
  StagedAttachment,
  TypingEventPayload,
} from "./types";

type RailView = "all" | "zalo" | "telegram" | "unread";
type ConvSubFilter = "all" | "unread" | "user" | "group";

interface AddModalState {
  open: boolean;
  platform: Platform;
  zaloMethod: "qr" | "credentials";
  label: string;
  zaloCookie: string;
  zaloImei: string;
  flow: AuthFlowPayload | null;
  busy: boolean;
  error: string | null;
}

interface AppState {
  accounts: PublicAccount[];
  conversations: Conversation[];
  messagesByConv: Record<string, ChatMessage[]>;
  runtimeStats: RuntimeStats | null;
  railView: RailView;
  selectedAccountId: string | null;
  subFilter: ConvSubFilter;
  searchQuery: string;
  selectedConvId: string | null;
  loadingMessages: boolean;
  sendingMessage: boolean;
  uploadingFile: boolean;
  draftByConv: Record<string, string>;
  replyByConv: Record<string, ReplyPreview | null>;
  attachmentByConv: Record<string, StagedAttachment | null>;
  typingByConv: Record<string, { senderName: string; expiresAt: number }>;
  emojiPickerOpen: boolean;
  emojiCategory: string;
  lightboxUrl: string | null;
  showScrollFab: boolean;
  editingTags: boolean;
  tagDraft: string;
  toast: string | null;
  modal: AddModalState;
}

const state: AppState = {
  accounts: [],
  conversations: [],
  messagesByConv: {},
  runtimeStats: null,
  railView: "all",
  selectedAccountId: null,
  subFilter: "all",
  searchQuery: "",
  selectedConvId: null,
  loadingMessages: false,
  sendingMessage: false,
  uploadingFile: false,
  draftByConv: {},
  replyByConv: {},
  attachmentByConv: {},
  typingByConv: {},
  emojiPickerOpen: false,
  emojiCategory: EMOJI_CATEGORIES[0].id,
  lightboxUrl: null,
  showScrollFab: false,
  editingTags: false,
  tagDraft: "",
  toast: null,
  modal: {
    open: false,
    platform: "zalo",
    zaloMethod: "qr",
    label: "",
    zaloCookie: "",
    zaloImei: "",
    flow: null,
    busy: false,
    error: null,
  },
};

let toastTimer: number | null = null;
const typingTimers = new Map<string, number>();
const refreshedOnSyncAccounts = new Set<string>();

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
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function linkifyMessageText(raw: string): string {
  const urlRe = /(https?:\/\/[^\s<>"']+)/gi;
  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(lastIndex, match.index));
    const url = match[1];
    out += `<a class="msg-link" data-action="open-url" data-url="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
    lastIndex = match.index + url.length;
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out;
}

function initials(name: string): string {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

// Cap EVERY unread badge strictly at 99+ for both Zalo and Telegram
function formatBadge(n: number): string {
  const val = Math.max(0, Math.floor(Number(n) || 0));
  if (val > 99) return "99+";
  return String(val);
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

function isImageMedia(msg: ChatMessage): boolean {
  if (!msg.mediaUrl) return false;
  if (msg.mediaType === "Ảnh" || msg.mediaType === "Sticker") return true;
  return /\.(png|jpe?g|webp|gif)(\?|$)/i.test(msg.mediaUrl);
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
    render();
    const webAccounts = state.accounts.filter((a) => a.mode === "webview").map((a) => a.id);
    if (webAccounts.length > 0) {
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          for (const id of webAccounts) {
            invoke("ensure_account_webview", { accountId: id }).catch(() => {});
          }
        }, 100);
      });
    }
  } catch (err) {
    showToast(`Lỗi tải dữ liệu bridge: ${String(err)}`);
  }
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
  state.emojiPickerOpen = false;
  state.showScrollFab = false;
  state.loadingMessages = true;
  render({ scrollToBottom: true });

  try {
    const res = await bridgeCall<{ convId: string; messages: ChatMessage[] }>("get_messages", {
      convId,
      refresh: true,
      limit: 50,
    });
    state.messagesByConv[convId] = res.messages || [];
    const conv = state.conversations.find((c) => c.id === convId);
    if (conv?.platform === "telegram") {
      invoke("telegram_fetch_history", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        limit: 50,
      }).catch(() => {});
    }
    if (conv && conv.unreadCount > 0) {
      const readRes = await bridgeCall<{ conversation: Conversation | null }>("mark_read", { convId });
      if (readRes.conversation) upsertConversationLocal(readRes.conversation);
      if (conv.platform === "telegram") {
        invoke("telegram_mark_read", {
          accountId: conv.accountId,
          peerId: conv.peerId,
        }).catch(() => {});
      }
    }
  } catch (err) {
    showToast(`Không tải được lịch sử tin nhắn: ${String(err)}`);
  } finally {
    state.loadingMessages = false;
    render({ scrollToBottom: true });
  }
}

function scrollMessagesToBottom(smooth = false) {
  requestAnimationFrame(() => {
    const scroller = document.getElementById("messages-scroll");
    if (!scroller) return;
    if (smooth) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    state.showScrollFab = false;
    const fab = document.getElementById("scroll-bottom-fab");
    if (fab) fab.classList.remove("visible");
  });
}

async function stageFileForActiveConv(file: File) {
  const convId = state.selectedConvId;
  if (!convId || !file) return;
  if (file.size > 16 * 1024 * 1024) {
    showToast("Tệp vượt quá giới hạn 16 MB.");
    return;
  }
  state.uploadingFile = true;
  render();
  try {
    const buf = await file.arrayBuffer();
    const bytes = Array.from(new Uint8Array(buf));
    const safeName = file.name || `image_${Date.now()}.png`;
    const staged = await invoke<{ mediaKey: string; filePath: string; previewUrl: string }>("stage_upload_file", {
      filename: safeName,
      bytes,
    });
    const mimeType = file.type || "application/octet-stream";
    state.attachmentByConv[convId] = {
      mediaKey: staged.mediaKey,
      filePath: staged.filePath,
      previewUrl: staged.previewUrl,
      filename: safeName,
      mimeType,
      isImage: /^image\//i.test(mimeType) || /\.(png|jpe?g|webp|gif)$/i.test(safeName),
    };
  } catch (err) {
    showToast(`Không đính kèm được tệp: ${String(err)}`);
  } finally {
    state.uploadingFile = false;
    render();
  }
}

async function sendCurrentMessage() {
  const convId = state.selectedConvId;
  if (!convId || state.sendingMessage) return;
  const text = (state.draftByConv[convId] || "").trim();
  const attachment = state.attachmentByConv[convId] || null;
  const reply = state.replyByConv[convId] || null;
  if (!text && !attachment) return;

  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;

  state.sendingMessage = true;
  state.emojiPickerOpen = false;
  render();
  try {
    if (conv.platform === "telegram") {
      await invoke("telegram_send_message", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        text,
        replyToId: reply?.id || null,
        mediaKey: attachment?.mediaKey || null,
        filename: attachment?.filename || null,
        mimeType: attachment?.mimeType || null,
      });
      state.draftByConv[convId] = "";
      state.replyByConv[convId] = null;
      state.attachmentByConv[convId] = null;
    } else {
      const res = await bridgeCall<{ message: ChatMessage; conversation: Conversation }>("send_message", {
        convId,
        text,
        replyToId: reply?.id || null,
        filePath: attachment?.filePath || null,
        filename: attachment?.filename || null,
        previewUrl: attachment?.previewUrl || null,
      });
      state.draftByConv[convId] = "";
      state.replyByConv[convId] = null;
      state.attachmentByConv[convId] = null;
      if (res.message) appendMessageLocal(res.message);
      if (res.conversation) upsertConversationLocal(res.conversation);
    }
  } catch (err) {
    showToast(`Gửi tin thất bại: ${String(err)}`);
  } finally {
    state.sendingMessage = false;
    render({ scrollToBottom: true });
    document.getElementById("composer-input")?.focus();
  }
}

async function handleToggleReaction(msgId: string, cliMsgId: string, emoji: string, currentlySelf: boolean) {
  const convId = state.selectedConvId;
  if (!convId || !msgId || !emoji) return;
  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;

  try {
    if (conv.platform === "telegram") {
      invoke("telegram_send_reaction", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: msgId,
        emoji,
        remove: currentlySelf,
      }).catch((err) => showToast(`Không thả được cảm xúc: ${String(err)}`));
      await bridgeCall("send_reaction", {
        convId,
        msgId,
        emoji,
        remove: currentlySelf,
      });
    } else {
      await bridgeCall("send_reaction", {
        convId,
        msgId,
        cliMsgId,
        emoji,
        remove: currentlySelf,
      });
    }
  } catch (err) {
    showToast(`Thả cảm xúc thất bại: ${String(err)}`);
  }
}

function insertEmojiIntoDraft(emoji: string) {
  const convId = state.selectedConvId;
  if (!convId) return;
  const input = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  const current = state.draftByConv[convId] || "";
  if (input) {
    const start = input.selectionStart ?? current.length;
    const end = input.selectionEnd ?? current.length;
    const next = current.slice(0, start) + emoji + current.slice(end);
    state.draftByConv[convId] = next;
    input.value = next;
    const cursor = start + emoji.length;
    input.focus();
    try {
      input.setSelectionRange(cursor, cursor);
    } catch {}
    syncComposerControls(input);
  } else {
    state.draftByConv[convId] = current + emoji;
    render();
  }
}

function syncComposerControls(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(120, Math.max(34, textarea.scrollHeight))}px`;
  const convId = state.selectedConvId;
  const hasAtt = Boolean(convId && state.attachmentByConv[convId]);
  const sendBtn = document.getElementById("btn-send-msg") as HTMLButtonElement | null;
  if (sendBtn) {
    sendBtn.disabled = state.sendingMessage || (!textarea.value.trim() && !hasAtt);
  }
}

function openAddModal(platform: Platform = "zalo") {
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  render();
}

async function cancelActiveModalFlow() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    const flowId = state.modal.flow.flowId;
    try {
      const res = await bridgeCall<{ closeWebviewId?: string }>("auth_cancel", { flowId });
      if (res?.closeWebviewId) {
        invoke("close_account_webview", { accountId: res.closeWebviewId }).catch(() => {});
      }
    } catch {}
  }
}

async function closeAddModal() {
  await cancelActiveModalFlow();
  state.modal.open = false;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.error = null;
  render();
}

async function startTelegramQr() {
  await cancelActiveModalFlow();
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "telegram",
    state: "starting",
    message: "Đang yêu cầu mã QR từ máy chủ Telegram...",
  };
  render();
  try {
    const res = await bridgeCall<{ flowId: string; accountId: string }>("telegram_start_qr", {
      label: state.modal.label,
    });
    if (state.modal.flow) {
      state.modal.flow.flowId = res.flowId;
    }
    await invoke("ensure_account_webview", { accountId: res.accountId });
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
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
            showToast(
              `Đã kết nối ${payload.account.platform === "zalo" ? "Zalo" : "Telegram"}: ${payload.account.displayName}`
            );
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
        // If user already had a Telegram chat open before the background engine connected, fetch its fresh history once
        if (state.selectedConvId) {
          const activeConv = state.conversations.find((c) => c.id === state.selectedConvId);
          if (activeConv?.platform === "telegram" && !refreshedOnSyncAccounts.has(activeConv.accountId)) {
            refreshedOnSyncAccounts.add(activeConv.accountId);
            invoke("telegram_fetch_history", {
              accountId: activeConv.accountId,
              peerId: activeConv.peerId,
              limit: 50,
            }).catch(() => {});
          }
        }
        render();
      }
      break;
    }
    case "messages_updated": {
      const p = push.payload as { convId: string; messages: ChatMessage[] };
      if (p?.convId && Array.isArray(p.messages)) {
        const hadNone = !(state.messagesByConv[p.convId]?.length);
        state.messagesByConv[p.convId] = p.messages;
        state.loadingMessages = false;
        render({ scrollToBottom: state.selectedConvId === p.convId && hadNone });
      }
      break;
    }
    case "typing": {
      const p = push.payload as TypingEventPayload;
      if (!p?.convId) break;
      const prevTimer = typingTimers.get(p.convId);
      if (prevTimer) window.clearTimeout(prevTimer);
      if (p.active) {
        state.typingByConv[p.convId] = {
          senderName: p.senderName || "",
          expiresAt: Date.now() + 5000,
        };
        const t = window.setTimeout(() => {
          delete state.typingByConv[p.convId];
          typingTimers.delete(p.convId);
          render();
        }, 5000);
        typingTimers.set(p.convId, t);
      } else {
        delete state.typingByConv[p.convId];
        typingTimers.delete(p.convId);
      }
      render();
      break;
    }
    case "telegram_qr_authenticated": {
      showToast("Đã đăng nhập Telegram! Đang đồng bộ danh sách hội thoại...");
      break;
    }
    case "send_failed": {
      const p = push.payload as { error?: string };
      showToast(`Không gửi được tin: ${p?.error || "Lỗi gửi tin Telegram"}`);
      break;
    }
    case "message_new": {
      const p = push.payload as { message: ChatMessage; conversation: Conversation };
      if (p.message) {
        appendMessageLocal(p.message);
        if (state.typingByConv[p.message.convId]) {
          delete state.typingByConv[p.message.convId];
        }
      }
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          bridgeCall("mark_read", { convId: p.conversation.id }).catch(() => {});
          if (p.conversation.platform === "telegram") {
            invoke("telegram_mark_read", {
              accountId: p.conversation.accountId,
              peerId: p.conversation.peerId,
            }).catch(() => {});
          }
          p.conversation.unreadCount = 0;
        }
        upsertConversationLocal(p.conversation);
      }
      const isActiveConv = Boolean(p.message && state.selectedConvId === p.message.convId);
      render({ scrollToBottom: isActiveConv && Boolean(p.message?.isSelf) });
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

function renderAvatar(
  title: string,
  avatarUrl: string,
  platform: Platform | null,
  options: { size?: "sm" | "md" | "lg" | "default"; seed?: string; isOnline?: boolean; showBadge?: boolean } = {}
): string {
  const { size = "default", seed = title, isOnline = false, showBadge = true } = options;
  const pal = peerPalette(seed);
  const sizeClass = size === "default" ? "" : ` size-${size}`;
  const badgeSvg = platform === "zalo" ? ICONS.zaloMark : ICONS.telegramMark;
  const imgTag = avatarUrl
    ? `<img src="${escapeHtml(avatarUrl)}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;" onerror="this.remove()" />`
    : "";
  return `
    <div class="avatar${sizeClass}">
      <div class="avatar-inner" style="position:relative;background:${pal.bg}">
        <span class="avatar-initials">${escapeHtml(initials(title))}</span>
        ${imgTag}
      </div>
      ${isOnline ? `<span class="online-ring"></span>` : ""}
      ${showBadge && platform ? `<span class="channel-stamp ${platform}">${badgeSvg}</span>` : ""}
    </div>
  `;
}

function renderRail(): string {
  // Exclude muted Telegram channels/groups from active unread notification totals
  const activeConvs = state.conversations.filter((c) => !c.isMuted);
  const convUnread = activeConvs.reduce((s, c) => s + (c.unreadCount || 0), 0);
  const webviewOnlyUnread = state.accounts
    .filter((a) => a.mode === "webview" && (a.conversationCount || 0) === 0)
    .reduce((s, a) => s + (a.unreadTotal || 0), 0);
  const totalUnread = convUnread + webviewOnlyUnread;
  const zaloUnread = activeConvs
    .filter((c) => c.platform === "zalo")
    .reduce((s, c) => s + (c.unreadCount || 0), 0);
  const tgUnread =
    activeConvs
      .filter((c) => c.platform === "telegram")
      .reduce((s, c) => s + (c.unreadCount || 0), 0) + webviewOnlyUnread;
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;

  const accountCards =
    state.accounts.length === 0
      ? `
        <div class="rail-empty-box">
          <div class="rail-empty-text">Chưa có tài khoản Zalo hoặc Telegram nào được kết nối.</div>
          <div class="rail-empty-btns">
            <button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Zalo</span></button>
            <button class="btn-secondary" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Telegram</span></button>
          </div>
        </div>
      `
      : state.accounts
          .map((acc) => {
            const isActive = state.selectedAccountId === acc.id;
            return `
              <div class="account-card ${isActive ? "active" : ""}" data-action="select-account" data-account-id="${escapeHtml(acc.id)}">
                ${renderAvatar(acc.label, acc.avatar, acc.platform, { seed: acc.id, isOnline: acc.status === "online" })}
                <div class="account-meta">
                  <div class="account-name-row">
                    <span class="account-name" title="${escapeHtml(acc.displayName)}">${escapeHtml(acc.label)}</span>
                  </div>
                  <div class="account-sub" title="${escapeHtml(acc.error || statusLabel(acc.status))}">
                    ${escapeHtml(acc.error ? "Lỗi phiên" : statusLabel(acc.status))} · ${acc.conversationCount} chat
                  </div>
                </div>
                <div class="account-actions">
                  ${acc.unreadTotal > 0 ? `<span class="count-badge unread">${formatBadge(acc.unreadTotal)}</span>` : ""}
                  <button class="icon-btn" title="${acc.status === "online" ? "Đồng bộ lại" : "Kết nối lại"}" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">${ICONS.refresh}</button>
                  <button class="icon-btn danger" title="Gỡ tài khoản" data-action="remove-account" data-account-id="${escapeHtml(acc.id)}">${ICONS.close}</button>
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
          ${ICONS.plus}
          <span>Thêm tài khoản</span>
        </button>
      </div>

      <div class="rail-section-label"><span>Hộp thư chung</span></div>
      <nav class="nav-list">
        <button class="nav-item ${!state.selectedAccountId && state.railView === "all" ? "active" : ""}" data-action="set-rail-view" data-view="all">
          <span class="nav-item-left"><span class="platform-pill all">${ICONS.inbox}</span><span>Tất cả hội thoại</span></span>
          ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : `<span class="count-badge">${formatBadge(state.conversations.length)}</span>`}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "zalo" ? "active" : ""}" data-action="set-rail-view" data-view="zalo">
          <span class="nav-item-left"><span class="platform-pill zalo">${ICONS.zaloMark}</span><span>Zalo</span></span>
          ${zaloUnread > 0 ? `<span class="count-badge unread">${formatBadge(zaloUnread)}</span>` : ""}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "telegram" ? "active" : ""}" data-action="set-rail-view" data-view="telegram">
          <span class="nav-item-left"><span class="platform-pill telegram">${ICONS.telegramMark}</span><span>Telegram</span></span>
          ${tgUnread > 0 ? `<span class="count-badge unread">${formatBadge(tgUnread)}</span>` : ""}
        </button>
        <button class="nav-item ${!state.selectedAccountId && state.railView === "unread" ? "active" : ""}" data-action="set-rail-view" data-view="unread">
          <span class="nav-item-left"><span class="platform-pill all">${ICONS.unread}</span><span>Chưa đọc</span></span>
          ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : ""}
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
        <button class="icon-btn" title="Mở DevTools" data-action="open-devtools">${ICONS.devtools}</button>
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
              ? `<button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm tài khoản ngay</span></button>`
              : ""
          }
        </div>
      `
      : list
          .map((c) => {
            const acc = accountById(c.accountId);
            const isActive = state.selectedConvId === c.id;
            const typing = state.typingByConv[c.id];
            const tagsHtml = (c.tags || [])
              .map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`)
              .join("");

            const previewInner = typing
              ? `<span class="conv-typing-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
              : c.lastMessageSender && c.threadType !== "user"
                ? `<span class="conv-preview-sender">${escapeHtml(c.lastMessageSender)}: </span>${escapeHtml(c.lastMessageText || "Chưa có tin nhắn")}`
                : escapeHtml(c.lastMessageText || "Chưa có tin nhắn");

            const badgeHtml =
              c.unreadCount > 0
                ? `<span class="count-badge ${c.isMuted ? "muted" : "unread"}">${formatBadge(c.unreadCount)}</span>`
                : c.pinned
                  ? `<span class="conv-pin-icon" title="Đã ghim">${ICONS.pin}</span>`
                  : "";

            return `
              <button class="conv-item ${isActive ? "active" : ""}" data-action="select-conv" data-conv-id="${escapeHtml(c.id)}">
                ${renderAvatar(c.title, c.avatar, c.platform, { size: "lg", seed: c.peerId, isOnline: Boolean(c.isOnline) })}
                <div class="conv-body">
                  <div class="conv-top-row">
                    <span class="conv-title-wrap">
                      <span class="conv-title">${escapeHtml(c.title)}</span>
                      ${c.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
                    </span>
                    <span class="conv-time">${escapeHtml(formatShortTime(c.lastMessageAt))}</span>
                  </div>
                  <div class="conv-preview-row">
                    <span class="conv-preview">${previewInner}</span>
                    ${badgeHtml}
                  </div>
                  ${
                    tagsHtml || state.accounts.length > 1
                      ? `<div class="conv-meta-row"><span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>${tagsHtml}</div>`
                      : ""
                  }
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
        <div class="search-wrap">
          <span class="search-icon">${ICONS.search}</span>
          <input
            id="search-input"
            class="search-input"
            type="text"
            placeholder="Tìm hội thoại, tin nhắn, thẻ... (Ctrl+K)"
            value="${escapeHtml(state.searchQuery)}"
          />
        </div>
        <div class="filter-pills">
          <button class="filter-pill ${state.subFilter === "all" ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
          <button class="filter-pill ${state.subFilter === "unread" ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
          <button class="filter-pill ${state.subFilter === "user" ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
          <button class="filter-pill ${state.subFilter === "group" ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
        </div>
      </div>
      <div class="conv-list" id="conv-list">
        ${itemsHtml}
      </div>
    </section>
  `;
}

function renderMessageTicks(status: string): string {
  if (status === "seen") {
    return `<span class="tick seen" title="Đã xem">${ICONS.doubleCheck}</span>`;
  }
  if (status === "delivered") {
    return `<span class="tick" title="Đã nhận">${ICONS.doubleCheck}</span>`;
  }
  return `<span class="tick" title="Đã gửi">${ICONS.check}</span>`;
}

function renderEmojiPopover(): string {
  if (!state.emojiPickerOpen) return "";
  const activeCat = EMOJI_CATEGORIES.find((c) => c.id === state.emojiCategory) || EMOJI_CATEGORIES[0];
  return `
    <div class="emoji-popover" id="emoji-popover">
      <div class="emoji-tabs">
        ${EMOJI_CATEGORIES.map(
          (cat) => `
            <button
              class="emoji-tab ${cat.id === activeCat.id ? "active" : ""}"
              title="${escapeHtml(cat.label)}"
              data-action="select-emoji-cat"
              data-cat="${escapeHtml(cat.id)}"
            >${cat.icon}</button>
          `
        ).join("")}
      </div>
      <div class="emoji-cat-title">${escapeHtml(activeCat.label)}</div>
      <div class="emoji-grid">
        ${activeCat.items
          .map(
            (em) => `<button class="emoji-cell" data-action="insert-emoji" data-emoji="${escapeHtml(em)}">${em}</button>`
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderChatPane(): string {
  const conv = state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;

  if (!conv) {
    return `
      <main class="chat-pane">
        <div class="chat-stage">
          <div class="empty-pane">
            <div class="empty-card">
              <div class="empty-title">Quản lý chat hợp nhất Zalo &amp; Telegram</div>
              <div class="empty-desc">
                Chọn một cuộc trò chuyện ở cột bên trái để bắt đầu nhắn tin, gửi ảnh, thả cảm xúc và trả lời trực tiếp trên cả Zalo lẫn Telegram.
              </div>
              <div class="empty-actions">
                <button class="btn-primary accent-zalo" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm Zalo (QR)</span></button>
                <button class="btn-primary accent-telegram" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Thêm Telegram (QR)</span></button>
              </div>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  const acc = accountById(conv.accountId);
  const msgs = state.messagesByConv[conv.id] || [];
  const draft = state.draftByConv[conv.id] || "";
  const reply = state.replyByConv[conv.id] || null;
  const attachment = state.attachmentByConv[conv.id] || null;
  const typing = state.typingByConv[conv.id];
  const isOffline = !acc || acc.status !== "online";
  const isGroupLike = conv.threadType !== "user";

  let lastDateLabel = "";
  const msgHtml =
    state.loadingMessages && msgs.length === 0
      ? `<div class="empty-pane"><div class="empty-desc">Đang tải lịch sử tin nhắn...</div></div>`
      : msgs.length === 0
        ? `<div class="empty-pane"><div class="empty-desc">Chưa có tin nhắn cục bộ cho hội thoại này. Nhắn tin bên dưới hoặc chờ tin mới realtime.</div></div>`
        : msgs
            .map((m, idx) => {
              const prev = idx > 0 ? msgs[idx - 1] : null;
              const next = idx + 1 < msgs.length ? msgs[idx + 1] : null;

              const dateHeading = formatDateHeading(m.timestamp);
              const isNewDay = dateHeading !== lastDateLabel;
              const divider = isNewDay
                ? ((lastDateLabel = dateHeading), `<div class="date-divider">${escapeHtml(dateHeading)}</div>`)
                : "";

              const samePrev =
                !isNewDay &&
                prev &&
                prev.isSelf === m.isSelf &&
                prev.senderId === m.senderId &&
                m.timestamp - prev.timestamp < 4 * 60 * 1000;

              const nextDateHeading = next ? formatDateHeading(next.timestamp) : "";
              const sameNext =
                next &&
                nextDateHeading === dateHeading &&
                next.isSelf === m.isSelf &&
                next.senderId === m.senderId &&
                next.timestamp - m.timestamp < 4 * 60 * 1000;

              const isGroupStart = !samePrev;
              const isGroupEnd = !sameNext;

              const timeStr = new Date(m.timestamp).toLocaleTimeString("vi-VN", {
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
              });

              const showSenderName = !m.isSelf && isGroupLike && isGroupStart && m.senderName;
              const senderPal = peerPalette(m.senderId || m.senderName);
              const avatarSlot =
                !m.isSelf && isGroupLike
                  ? `<div class="msg-avatar-slot">${
                      isGroupEnd
                        ? renderAvatar(m.senderName || conv.title, m.senderAvatar || "", null, {
                            size: "sm",
                            seed: m.senderId || m.senderName,
                            showBadge: false,
                          })
                        : ""
                    }</div>`
                  : "";

              const quoteHtml =
                m.replyTo && (m.replyTo.text || m.replyTo.id)
                  ? `
                    <div class="msg-quote" data-action="jump-msg" data-msg-id="${escapeHtml(m.replyTo.id)}">
                      <span class="msg-quote-sender">${escapeHtml(m.replyTo.senderName || "Tin nhắn trước")}</span>
                      <span class="msg-quote-text">${escapeHtml(m.replyTo.text || "Xem tin nhắn gốc")}</span>
                    </div>
                  `
                  : "";

              const isSticker = m.mediaType === "Sticker" && Boolean(m.mediaUrl);
              const isPhoto = !isSticker && isImageMedia(m);

              let mediaHtml = "";
              if (isSticker && m.mediaUrl) {
                mediaHtml = `<img class="msg-sticker-img" src="${escapeHtml(m.mediaUrl)}" alt="Sticker" data-action="open-lightbox" data-url="${escapeHtml(m.mediaUrl)}" />`;
              } else if (isPhoto && m.mediaUrl) {
                mediaHtml = `
                  <div class="msg-photo-wrap">
                    <img class="msg-photo" src="${escapeHtml(m.mediaUrl)}" alt="Ảnh" loading="lazy" data-action="open-lightbox" data-url="${escapeHtml(m.mediaUrl)}" onerror="this.parentElement.remove()" />
                  </div>
                `;
              } else if (m.mediaUrl) {
                mediaHtml = `
                  <a class="msg-file-chip" data-action="open-url" data-url="${escapeHtml(m.mediaUrl)}">
                    ${ICONS.file}
                    <span>Mở ${escapeHtml(m.mediaType || "đính kèm")}</span>
                  </a>
                `;
              }

              const hidePlaceholderText =
                (isPhoto && m.text === "[Ảnh]") ||
                (isSticker && (m.text === "[Sticker]" || m.text.endsWith("[Sticker]")));
              const bodyText = hidePlaceholderText ? "" : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");

              const reactions = m.reactions || [];
              const reactionsHtml =
                reactions.length > 0
                  ? `
                    <div class="msg-reactions">
                      ${reactions
                        .map(
                          (r) => `
                            <button
                              class="reaction-pill ${r.isSelf ? "self" : ""}"
                              data-action="toggle-reaction"
                              data-msg-id="${escapeHtml(m.id)}"
                              data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}"
                              data-emoji="${escapeHtml(r.emoji)}"
                              data-is-self="${r.isSelf ? "1" : "0"}"
                            >
                              <span>${escapeHtml(r.emoji)}</span>
                              <span>${r.count}</span>
                            </button>
                          `
                        )
                        .join("")}
                    </div>
                  `
                  : "";

              const selfEmojis = new Set(reactions.filter((r) => r.isSelf).map((r) => r.emoji));
              const hoverBar = `
                <div class="msg-hover-bar">
                  ${QUICK_REACTIONS.map(
                    (em) => `
                      <button
                        class="hover-react-btn"
                        title="Thả ${em}"
                        data-action="toggle-reaction"
                        data-msg-id="${escapeHtml(m.id)}"
                        data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}"
                        data-emoji="${escapeHtml(em)}"
                        data-is-self="${selfEmojis.has(em) ? "1" : "0"}"
                      >${em}</button>
                    `
                  ).join("")}
                  <span class="hover-bar-sep"></span>
                  <button
                    class="hover-act-btn"
                    title="Trả lời"
                    data-action="start-reply"
                    data-msg-id="${escapeHtml(m.id)}"
                    data-sender="${escapeHtml(m.isSelf ? "Bạn" : m.senderName || conv.title)}"
                    data-text="${escapeHtml((m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120))}"
                  >${ICONS.reply}</button>
                  <button
                    class="hover-act-btn"
                    title="Sao chép"
                    data-action="copy-msg"
                    data-text="${escapeHtml(m.text || "")}"
                  >${ICONS.copy}</button>
                </div>
              `;

              return `
                ${divider}
                <div
                  id="msg-row-${escapeHtml(m.id)}"
                  class="msg-group-row ${m.isSelf ? "outgoing" : "incoming"} ${conv.platform} ${isGroupStart ? "group-start" : ""} ${isGroupEnd ? "group-end" : ""}"
                >
                  ${avatarSlot}
                  <div class="msg-bubble-col">
                    ${hoverBar}
                    <div class="msg-bubble ${isSticker ? "is-sticker" : ""}">
                      ${showSenderName ? `<div class="msg-sender-name" style="color:${senderPal.text}">${escapeHtml(m.senderName)}</div>` : ""}
                      ${quoteHtml}
                      ${mediaHtml}
                      ${bodyText ? `<span class="msg-text-body">${linkifyMessageText(bodyText)}</span>` : ""}
                      <span class="msg-inline-meta">
                        <span>${timeStr}</span>
                        ${m.isSelf ? renderMessageTicks(m.status) : ""}
                      </span>
                      ${reactionsHtml}
                    </div>
                  </div>
                </div>
              `;
            })
            .join("");

  const tagEditorHtml = state.editingTags
    ? `
      <input
        id="tag-input"
        class="field-input"
        style="width: 185px; height: 30px; font-size: 12px;"
        placeholder="VD: VIP, Cần xử lý"
        value="${escapeHtml(state.tagDraft)}"
      />
      <button class="btn-secondary" data-action="save-tags">Lưu thẻ</button>
      <button class="btn-secondary" data-action="cancel-tags">Hủy</button>
    `
    : `<button class="btn-secondary" data-action="edit-tags">${ICONS.tag}<span>Gắn thẻ</span></button>`;

  const subStatusHtml = typing
    ? `<span class="online-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
    : conv.isOnline
      ? `<span class="online-text">Đang hoạt động</span>`
      : `<span>${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>`;

  return `
    <main class="chat-pane">
      <header class="chat-header">
        <div class="chat-header-left">
          ${renderAvatar(conv.title, conv.avatar, conv.platform, { size: "md", seed: conv.peerId, isOnline: Boolean(conv.isOnline) })}
          <div style="min-width:0">
            <div class="chat-header-title-row">
              <span class="chat-header-title">${escapeHtml(conv.title)}</span>
              ${conv.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
            </div>
            <div class="chat-header-sub">
              ${subStatusHtml}
              <span>·</span>
              <span>${conv.platform === "zalo" ? "Zalo" : "Telegram"} (${escapeHtml(acc?.label || conv.accountId)})</span>
              ${(conv.tags || []).map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`).join("")}
            </div>
          </div>
        </div>
        <div class="chat-header-actions">
          ${tagEditorHtml}
          <button class="icon-btn" data-action="refresh-messages" title="Tải lại tin nhắn">${ICONS.refresh}</button>
        </div>
      </header>

      <div class="chat-stage">
        <div class="messages-scroll" id="messages-scroll">
          ${msgHtml}
        </div>
        <button
          id="scroll-bottom-fab"
          class="scroll-bottom-fab ${state.showScrollFab ? "visible" : ""}"
          title="Xuống tin mới nhất"
          data-action="scroll-bottom"
        >
          ${ICONS.arrowDown}
        </button>
      </div>

      <footer class="composer-wrap">
        ${renderEmojiPopover()}
        ${
          conv.canSend === false
            ? `
              <div class="notice-box" style="display:flex;align-items:center;gap:8px;justify-content:center;">
                ${ICONS.megaphone}
                <span>Kênh thông báo chỉ đọc trên Telegram — tài khoản của bạn không có quyền đăng bài vào kênh này.</span>
              </div>
            `
            : `
              ${
                isOffline && acc
                  ? `
                    <div class="composer-offline-bar">
                      <span>Tài khoản ${escapeHtml(acc.label)} đang ngoại tuyến</span>
                      <button class="link-btn" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">Kết nối lại</button>
                    </div>
                  `
                  : ""
              }
              ${
                reply
                  ? `
                    <div class="reply-strip">
                      <div class="reply-strip-info">
                        <div class="reply-strip-label">Đang trả lời ${escapeHtml(reply.senderName || "tin nhắn")}</div>
                        <div class="reply-strip-text">${escapeHtml(reply.text || "")}</div>
                      </div>
                      <button class="icon-btn" title="Hủy trả lời" data-action="cancel-reply">${ICONS.close}</button>
                    </div>
                  `
                  : ""
              }
              ${
                attachment
                  ? `
                    <div class="attachment-strip">
                      ${
                        attachment.isImage
                          ? `<img class="attachment-thumb" src="${escapeHtml(attachment.previewUrl)}" alt="" />`
                          : `<span class="icon-btn">${ICONS.file}</span>`
                      }
                      <div class="reply-strip-info">
                        <div class="reply-strip-label">${attachment.isImage ? "Ảnh đính kèm" : "Tệp đính kèm"}</div>
                        <div class="reply-strip-text">${escapeHtml(attachment.filename)}</div>
                      </div>
                      <button class="icon-btn" title="Gỡ đính kèm" data-action="clear-attachment">${ICONS.close}</button>
                    </div>
                  `
                  : ""
              }
              <input id="composer-file-input" type="file" hidden />
              <div class="composer-bar">
                <button
                  class="composer-tool-btn"
                  title="Đính kèm ảnh hoặc tệp (hoặc dán ảnh Ctrl+V)"
                  data-action="pick-file"
                  ${state.uploadingFile || state.sendingMessage ? "disabled" : ""}
                >
                  ${ICONS.paperclip}
                </button>
                <textarea
                  id="composer-input"
                  class="composer-textarea"
                  rows="1"
                  placeholder="${state.uploadingFile ? "Đang chuẩn bị tệp đính kèm..." : `Nhắn tin tới ${escapeHtml(conv.title)}...`}"
                  ${state.sendingMessage ? "disabled" : ""}
                >${escapeHtml(draft)}</textarea>
                <button
                  class="composer-tool-btn ${state.emojiPickerOpen ? "active" : ""}"
                  title="Biểu tượng cảm xúc"
                  data-action="toggle-emoji"
                >
                  ${ICONS.smile}
                </button>
                <button
                  class="btn-send-circle ${conv.platform}"
                  id="btn-send-msg"
                  title="Gửi tin nhắn (Enter)"
                  data-action="send-msg"
                  ${state.sendingMessage || (!draft.trim() && !attachment) ? "disabled" : ""}
                >
                  ${ICONS.send}
                </button>
              </div>
            `
        }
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
    bodyInner = `
      ${
        flow
          ? `
            <div class="qr-stage">
              ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Telegram QR" /></div>` : ""}
              <div class="empty-desc">${escapeHtml(flow.message || "Đang tạo mã QR Telegram...")}</div>
              ${
                flow.state === "error"
                  ? `<button class="btn-primary accent-telegram" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                  : ""
              }
            </div>
          `
          : `
            <button class="btn-primary accent-telegram" id="btn-tg-direct-qr" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>
              ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Telegram"}
            </button>
          `
      }
      <div class="notice-box">
        Mở Telegram trên điện thoại (Cài đặt &gt; Thiết bị &gt; Liên kết thiết bị) để quét mã QR. Toàn bộ hội thoại, ảnh đại diện, cảm xúc và tin nhắn realtime sẽ tự đồng bộ vào giao diện chung.
      </div>
    `;
  }

  return `
    <div class="modal-scrim" id="modal-scrim">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="Thêm tài khoản">
        <div class="modal-header">
          <span class="modal-title">Thêm tài khoản kết nối</span>
          <button class="icon-btn" data-action="close-modal" title="Đóng">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div class="platform-selector">
            <button class="platform-tab zalo ${m.platform === "zalo" ? "active" : ""}" data-action="set-modal-platform" data-platform="zalo">
              <span class="platform-pill zalo">${ICONS.zaloMark}</span>
              <div>
                <div class="platform-tab-title">Zalo</div>
                <div class="platform-tab-sub">QR / Cookie IMEI</div>
              </div>
            </button>
            <button class="platform-tab telegram ${m.platform === "telegram" ? "active" : ""}" data-action="set-modal-platform" data-platform="telegram">
              <span class="platform-pill telegram">${ICONS.telegramMark}</span>
              <div>
                <div class="platform-tab-title">Telegram</div>
                <div class="platform-tab-sub">Quét mã QR</div>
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

function renderLightbox(): string {
  if (!state.lightboxUrl) return "";
  return `
    <div class="lightbox-scrim" id="lightbox-scrim">
      <div class="lightbox-inner">
        <img class="lightbox-img" src="${escapeHtml(state.lightboxUrl)}" alt="Xem ảnh" />
        <div class="lightbox-bar">
          <button class="btn-secondary" data-action="close-lightbox">${ICONS.close}<span>Đóng (Esc)</span></button>
        </div>
      </div>
    </div>
  `;
}

function render(options: { scrollToBottom?: boolean } = {}) {
  const root = document.getElementById("app");
  if (!root) return;

  const prevConvScroll = document.getElementById("conv-list")?.scrollTop ?? 0;
  const prevMsgEl = document.getElementById("messages-scroll");
  const prevMsgScrollTop = prevMsgEl?.scrollTop ?? 0;
  const wasNearBottom = prevMsgEl
    ? prevMsgEl.scrollHeight - prevMsgEl.scrollTop - prevMsgEl.clientHeight < 96
    : true;

  const activeEl = document.activeElement as HTMLElement | null;
  const activeId = activeEl?.id || "";
  const selStart =
    activeEl && "selectionStart" in activeEl ? (activeEl as HTMLInputElement).selectionStart : null;

  root.innerHTML = `
    <div class="hub-layout">
      ${renderRail()}
      ${renderConversationColumn()}
      ${renderChatPane()}
    </div>
    ${renderModal()}
    ${renderLightbox()}
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""}
  `;

  const nextConvList = document.getElementById("conv-list");
  if (nextConvList) nextConvList.scrollTop = prevConvScroll;

  const nextMsgEl = document.getElementById("messages-scroll");
  if (nextMsgEl) {
    if (options.scrollToBottom || wasNearBottom) {
      nextMsgEl.scrollTop = nextMsgEl.scrollHeight;
      state.showScrollFab = false;
    } else {
      nextMsgEl.scrollTop = prevMsgScrollTop;
    }
    nextMsgEl.addEventListener("scroll", () => {
      const dist = nextMsgEl.scrollHeight - nextMsgEl.scrollTop - nextMsgEl.clientHeight;
      const shouldShow = dist > 220;
      if (shouldShow !== state.showScrollFab) {
        state.showScrollFab = shouldShow;
        const fab = document.getElementById("scroll-bottom-fab");
        if (fab) fab.classList.toggle("visible", shouldShow);
      }
    });
  }

  const textarea = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  if (textarea) {
    syncComposerControls(textarea);
  }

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
    const rawTarget = ev.target as HTMLElement | null;
    const target = rawTarget?.closest<HTMLElement>("[data-action]");

    // Close emoji popover when clicking outside it
    if (
      state.emojiPickerOpen &&
      !rawTarget?.closest("#emoji-popover") &&
      !rawTarget?.closest('[data-action="toggle-emoji"]')
    ) {
      state.emojiPickerOpen = false;
      render();
    }

    if (!target) {
      if (rawTarget?.id === "modal-scrim") {
        await closeAddModal();
      } else if (rawTarget?.id === "lightbox-scrim") {
        state.lightboxUrl = null;
        render();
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
        await cancelActiveModalFlow();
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
      case "tg-start-qr":
        await startTelegramQr();
        break;
      case "zalo-start-qr":
        await startZaloQr();
        break;
      case "zalo-submit-creds":
        await submitZaloCredentials();
        break;
      case "set-rail-view": {
        const view = (target.dataset.view as RailView) || "all";
        state.selectedAccountId = null;
        state.railView = view;
        render();
        break;
      }
      case "select-account": {
        const id = target.dataset.accountId || null;
        state.selectedAccountId = state.selectedAccountId === id ? null : id;
        render();
        break;
      }
      case "sync-or-reconnect": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        const acc = accountById(accountId);
        if (acc?.mode === "webview") {
          invoke("telegram_sync_account", { accountId }).catch(() => {});
          showToast(`Đang đồng bộ hội thoại ${acc.label}...`);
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
      case "toggle-reaction": {
        ev.stopPropagation();
        const msgId = target.dataset.msgId || "";
        const cliMsgId = target.dataset.cliMsgId || "";
        const emoji = target.dataset.emoji || "";
        const isSelf = target.dataset.isSelf === "1";
        await handleToggleReaction(msgId, cliMsgId, emoji, isSelf);
        break;
      }
      case "start-reply": {
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = {
          id: target.dataset.msgId || "",
          senderName: target.dataset.sender || "",
          text: target.dataset.text || "",
        };
        render();
        document.getElementById("composer-input")?.focus();
        break;
      }
      case "cancel-reply": {
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = null;
        render();
        break;
      }
      case "copy-msg": {
        const text = target.dataset.text || "";
        if (text) {
          navigator.clipboard?.writeText(text).then(
            () => showToast("Đã sao chép tin nhắn."),
            () => showToast("Không thể sao chép.")
          );
        }
        break;
      }
      case "jump-msg": {
        const msgId = target.dataset.msgId;
        if (!msgId) break;
        const row = document.getElementById(`msg-row-${msgId}`);
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.remove("msg-highlight");
          void row.offsetWidth;
          row.classList.add("msg-highlight");
        }
        break;
      }
      case "toggle-emoji": {
        state.emojiPickerOpen = !state.emojiPickerOpen;
        render();
        break;
      }
      case "select-emoji-cat": {
        state.emojiCategory = target.dataset.cat || EMOJI_CATEGORIES[0].id;
        render();
        break;
      }
      case "insert-emoji": {
        const em = target.dataset.emoji || "";
        if (em) insertEmojiIntoDraft(em);
        break;
      }
      case "pick-file": {
        const fileInput = document.getElementById("composer-file-input") as HTMLInputElement | null;
        if (fileInput) {
          fileInput.value = "";
          fileInput.click();
        }
        break;
      }
      case "clear-attachment": {
        if (state.selectedConvId) {
          state.attachmentByConv[state.selectedConvId] = null;
          render();
        }
        break;
      }
      case "open-lightbox": {
        const url = target.dataset.url;
        if (url) {
          state.lightboxUrl = url;
          render();
        }
        break;
      }
      case "close-lightbox": {
        state.lightboxUrl = null;
        render();
        break;
      }
      case "scroll-bottom":
        scrollMessagesToBottom(true);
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
        ev.preventDefault();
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

  document.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "composer-file-input" && input.files && input.files[0]) {
      await stageFileForActiveConv(input.files[0]);
    }
  });

  document.addEventListener("paste", async (ev) => {
    const el = ev.target as HTMLElement | null;
    if (el?.id !== "composer-input") return;
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "file") {
        const file = items[i].getAsFile();
        if (file) {
          ev.preventDefault();
          await stageFileForActiveConv(file);
          break;
        }
      }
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
          syncComposerControls(el as HTMLTextAreaElement);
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
    }
  });

  document.addEventListener("keydown", async (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      document.getElementById("search-input")?.focus();
      return;
    }
    if (ev.key === "Escape") {
      if (state.lightboxUrl) {
        ev.preventDefault();
        state.lightboxUrl = null;
        render();
        return;
      }
      if (state.emojiPickerOpen) {
        ev.preventDefault();
        state.emojiPickerOpen = false;
        render();
        return;
      }
      if (state.modal.open) {
        ev.preventDefault();
        await closeAddModal();
        return;
      }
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
      await startTelegramQr();
    } else if (e2e === "select_first_tg_conv") {
      state.railView = "telegram";
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Rex") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) await selectConversation(target.id);
    } else if (e2e === "select_first_zalo_conv") {
      state.railView = "zalo";
      const target =
        state.conversations.find((c) => c.platform === "zalo" && c.lastMessageAt > 0) ||
        state.conversations.find((c) => c.platform === "zalo");
      if (target) await selectConversation(target.id);
    }
  } catch {}
}

boot();
