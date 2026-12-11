import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { peerPalette } from "./emoji";
import "./toast.css";
import { escapeHtml, getInitials } from "./utils";

interface DesktopToastPayload {
  toastId: string;
  convId: string;
  platform: string;
  accountLabel: string;
  threadType: string;
  isBot: boolean;
  title: string;
  senderName: string;
  preview: string;
  avatar: string;
  peerId: string;
  timestamp: number;
  unreadCount: number;
}

interface ToastCardState extends DesktopToastPayload {
  burstCount: number;
  leaving: boolean;
  replyOpen: boolean;
  replyDraft: string;
  sending: boolean;
  sentLabel: string;
  timerId: number | null;
}

interface ToastBootstrap {
  items: DesktopToastPayload[];
  theme: string;
}

const TOAST_WIDTH = 380;
const AUTO_DISMISS_MS = 1500;
const HOVER_RESUME_MS = 700;
const MAX_VISIBLE_TOASTS = 3;

const cards: ToastCardState[] = [];
let hoverPaused = false;
let lastSentHeight = -1;
let lastSentVisible: boolean | null = null;

const stackEl = document.getElementById("toast-stack")!;

const GROUP_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`;
const BOT_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8" y2="16"/><line x1="16" y1="16" x2="16" y2="16"/></svg>`;
const TG_DOT_SVG = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M21.4 3.6 2.8 10.8c-1.2.5-1.2 1.2-.2 1.5l4.8 1.5 11.1-7c.5-.3 1-.1.6.2l-9 8.1-.3 5c.5 0 .7-.2 1-.5l2.4-2.3 5 3.7c.9.5 1.5.2 1.8-.8L22.9 5c.4-1.3-.5-1.9-1.5-1.4z"/></svg>`;

function syncWindowBounds(focus = false) {
  if (cards.length === 0) {
    if (lastSentVisible === false && !focus) return;
    lastSentVisible = false;
    lastSentHeight = 0;
    invoke("toast_resize", { width: TOAST_WIDTH, height: 0, visible: false, focus: false }).catch(
      () => {}
    );
    return;
  }
  const rectH = Math.ceil(stackEl.getBoundingClientRect().height);
  const domH = Math.ceil(Math.max(stackEl.scrollHeight, stackEl.offsetHeight, rectH));
  // Hidden WebView2 instances can defer layout/rAF until first show; fall back to toolbar + card height so Rust shows & sizes immediately.
  const h = Math.min(480, (domH > 8 ? domH : cards.length * 94 + 38) + 4);
  if (lastSentVisible === true && lastSentHeight === h && !focus) return;
  lastSentVisible = true;
  lastSentHeight = h;
  invoke("toast_resize", {
    width: TOAST_WIDTH,
    height: h,
    visible: true,
    focus,
  }).catch(() => {});
}

function clearCardTimer(card: ToastCardState) {
  if (card.timerId !== null) {
    window.clearTimeout(card.timerId);
    card.timerId = null;
  }
}

function scheduleCardTimer(card: ToastCardState, delay = AUTO_DISMISS_MS) {
  clearCardTimer(card);
  if (hoverPaused || card.replyOpen || card.leaving) return;
  card.timerId = window.setTimeout(() => dismissCard(card.convId), delay);
}

function dismissCard(convId: string) {
  const card = cards.find((c) => c.convId === convId && !c.leaving);
  if (!card) return;
  clearCardTimer(card);
  card.leaving = true;
  renderCards();
  window.setTimeout(() => {
    const idx = cards.findIndex((c) => c.convId === convId);
    if (idx !== -1) cards.splice(idx, 1);
    if (cards.length === 0) hoverPaused = false;
    renderCards();
  }, 190);
}

function upsertCard(payload: DesktopToastPayload) {
  if (cards.length === 0) hoverPaused = false;
  const existingIdx = cards.findIndex((c) => c.convId === payload.convId);
  if (existingIdx !== -1) {
    const prev = cards[existingIdx];
    clearCardTimer(prev);
    const updated: ToastCardState = {
      ...payload,
      burstCount: prev.leaving ? 1 : prev.burstCount + 1,
      leaving: false,
      replyOpen: prev.replyOpen,
      replyDraft: prev.replyDraft,
      sending: false,
      sentLabel: "",
      timerId: null,
    };
    cards.splice(existingIdx, 1);
    cards.push(updated);
    scheduleCardTimer(updated);
  } else {
    while (cards.length >= MAX_VISIBLE_TOASTS) {
      const oldest = cards.shift();
      if (oldest) clearCardTimer(oldest);
    }
    const created: ToastCardState = {
      ...payload,
      burstCount: 1,
      leaving: false,
      replyOpen: false,
      replyDraft: "",
      sending: false,
      sentLabel: "",
      timerId: null,
    };
    cards.push(created);
    scheduleCardTimer(created);
  }
  renderCards();
}

function renderCardHtml(c: ToastCardState): string {
  const pal = peerPalette(c.peerId || c.title);
  const imgTag = c.avatar
    ? `<img src="${escapeHtml(c.avatar)}" alt="" onerror="this.remove()" />`
    : "";
  const badgeDot =
    c.platform === "zalo"
      ? `<span class="toast-platform-dot zalo">Z</span>`
      : `<span class="toast-platform-dot telegram">${TG_DOT_SVG}</span>`;
  const kindIcon = c.isBot
    ? `<span class="toast-kind-icon" title="Bot">${BOT_SVG}</span>`
    : c.threadType === "group"
      ? `<span class="toast-kind-icon" title="Nhóm">${GROUP_SVG}</span>`
      : "";
  const countBadge =
    c.burstCount > 1
      ? `<span class="toast-count-pill">+${c.burstCount} tin</span>`
      : "";
  const showSender =
    c.threadType === "group" &&
    c.senderName &&
    c.senderName.toLowerCase() !== c.title.toLowerCase();
  const previewHtml = showSender
    ? `<span class="toast-sender">${escapeHtml(c.senderName)}: </span>${escapeHtml(c.preview)}`
    : escapeHtml(c.preview);
  const metaText = c.accountLabel
    ? `${c.platform === "zalo" ? "Zalo" : "Telegram"} · ${c.accountLabel}`
    : c.platform === "zalo"
      ? "Zalo"
      : "Telegram";

  const replyBlock = c.sentLabel
    ? `<div class="toast-reply-status">${escapeHtml(c.sentLabel)}</div>`
    : c.replyOpen
      ? `
        <div class="toast-reply-box" data-stop-open="1">
          <input
            class="toast-reply-input"
            type="text"
            placeholder="Trả lời nhanh..."
            value="${escapeHtml(c.replyDraft)}"
            data-reply-conv="${escapeHtml(c.convId)}"
            ${c.sending ? "disabled" : ""}
          />
          <button
            class="toast-reply-send"
            data-action="send-reply"
            data-conv-id="${escapeHtml(c.convId)}"
            ${c.sending ? "disabled" : ""}
          >${c.sending ? "..." : "Gửi"}</button>
        </div>
      `
      : "";

  return `
    <div class="desktop-toast ${c.leaving ? "leaving" : ""} ${c.replyOpen ? "has-reply" : ""}" data-conv-id="${escapeHtml(c.convId)}">
      <div class="toast-main">
        <div class="toast-avatar-wrap">
          <div class="toast-avatar-circle" style="--av-bg:${pal.bg}">
            <span>${escapeHtml(getInitials(c.title))}</span>
            ${imgTag}
          </div>
          ${badgeDot}
        </div>
        <div class="toast-content">
          <div class="toast-top-row">
            <div class="toast-title-wrap">
              ${kindIcon}
              <span class="toast-title">${escapeHtml(c.title)}</span>
              ${countBadge}
            </div>
            <button class="toast-close-btn" data-action="dismiss" data-conv-id="${escapeHtml(c.convId)}" title="Đóng">×</button>
          </div>
          <div class="toast-preview">${previewHtml}</div>
          <div class="toast-footer">
            <span class="toast-meta">${escapeHtml(metaText)}</span>
            ${!c.replyOpen && !c.sentLabel ? `<button class="toast-reply-btn" data-action="open-reply" data-conv-id="${escapeHtml(c.convId)}">TRẢ LỜI</button>` : ""}
          </div>
        </div>
      </div>
      ${replyBlock}
      ${!c.replyOpen && !c.sentLabel && !c.leaving ? `<span class="toast-progress" data-toast-bar="${escapeHtml(c.toastId)}"></span>` : ""}
    </div>
  `;
}

const BELL_OFF_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`;

function renderToolbarHtml(): string {
  if (cards.length === 0) return "";
  return `
    <div class="toast-toolbar">
      <button class="toast-ctrl-pill muted" data-action="mute-notifications" title="Tắt thông báo nổi ngoài màn hình">${BELL_OFF_SVG}<span>Tắt thông báo</span></button>
      <button class="toast-ctrl-pill primary" data-action="dismiss-all" title="Đóng toàn bộ thông báo đang hiện">Tắt tất cả (${cards.length})</button>
    </div>
  `;
}

function renderCards(focusReplyConvId?: string) {
  stackEl.innerHTML = renderToolbarHtml() + cards.map(renderCardHtml).join("");
  const wantFocus = Boolean(focusReplyConvId);
  if (focusReplyConvId) {
    const input = stackEl.querySelector<HTMLInputElement>(
      `input[data-reply-conv="${CSS.escape(focusReplyConvId)}"]`
    );
    if (input) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }
  }
  // Synchronously notify host immediately (Chromium pauses rAF while HWND/WebView is hidden)
  syncWindowBounds(wantFocus);
  requestAnimationFrame(() => syncWindowBounds(wantFocus));
}

async function submitQuickReply(convId: string) {
  const card = cards.find((c) => c.convId === convId);
  if (!card || card.sending) return;
  const text = card.replyDraft.trim();
  if (!text) return;

  card.sending = true;
  renderCards();
  try {
    await invoke("toast_quick_reply", { convId, text });
    card.sending = false;
    card.replyOpen = false;
    card.sentLabel = "Đã gửi";
    renderCards();
    window.setTimeout(() => dismissCard(convId), 350);
  } catch (err) {
    card.sending = false;
    card.sentLabel = err instanceof Error ? err.message : "Gửi thất bại";
    renderCards();
    scheduleCardTimer(card, 3200);
  }
}

stackEl.addEventListener("mouseenter", () => {
  hoverPaused = true;
  for (const c of cards) clearCardTimer(c);
});

stackEl.addEventListener("mouseleave", () => {
  hoverPaused = false;
  for (const c of cards) {
    if (!c.replyOpen && !c.leaving) scheduleCardTimer(c, HOVER_RESUME_MS);
  }
});

function clearAllCardsLocal() {
  hoverPaused = false;
  for (const c of cards) clearCardTimer(c);
  cards.length = 0;
  renderCards();
}

stackEl.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement | null;
  if (!target) return;

  const btn = target.closest<HTMLElement>("[data-action]");
  if (btn) {
    ev.stopPropagation();
    const action = btn.dataset.action;
    const convId = btn.dataset.convId || "";
    if (action === "dismiss") {
      dismissCard(convId);
    } else if (action === "dismiss-all") {
      clearAllCardsLocal();
      invoke("toast_dismiss_all").catch(() => {});
    } else if (action === "mute-notifications") {
      clearAllCardsLocal();
      invoke("toast_disable_notifications").catch(() => {});
    } else if (action === "open-reply") {
      const card = cards.find((c) => c.convId === convId);
      if (card) {
        clearCardTimer(card);
        card.replyOpen = true;
        renderCards(convId);
        const h = Math.ceil(stackEl.getBoundingClientRect().height) + 4;
        invoke("toast_focus_reply", { width: TOAST_WIDTH, height: Math.max(120, h) }).catch(
          () => {}
        );
      }
    } else if (action === "send-reply") {
      void submitQuickReply(convId);
    }
    return;
  }

  if (target.closest("[data-stop-open]")) return;

  const cardEl = target.closest<HTMLElement>(".desktop-toast");
  const convId = cardEl?.dataset.convId;
  if (convId) {
    invoke("toast_open_chat", { convId }).catch(() => {});
  }
});

stackEl.addEventListener("input", (ev) => {
  const input = ev.target as HTMLInputElement | null;
  const convId = input?.dataset.replyConv;
  if (!input || !convId) return;
  const card = cards.find((c) => c.convId === convId);
  if (card) card.replyDraft = input.value;
});

stackEl.addEventListener("keydown", (ev) => {
  const input = (ev.target as HTMLElement | null)?.closest<HTMLInputElement>("[data-reply-conv]");
  if (!input) return;
  const convId = input.dataset.replyConv || "";
  if (ev.key === "Enter") {
    ev.preventDefault();
    void submitQuickReply(convId);
  } else if (ev.key === "Escape") {
    ev.preventDefault();
    dismissCard(convId);
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && cards.length > 0 && !(ev.target as HTMLElement | null)?.closest("[data-reply-conv]")) {
    ev.preventDefault();
    clearAllCardsLocal();
    invoke("toast_dismiss_all").catch(() => {});
  }
});

new ResizeObserver(() => syncWindowBounds()).observe(stackEl);

async function initToastWindow() {
  try {
    await listen<DesktopToastPayload>("toast:push", (ev) => {
      if (ev.payload?.convId) upsertCard(ev.payload);
    });
    await listen<string>("toast:clear-conv", (ev) => {
      if (ev.payload) dismissCard(ev.payload);
    });
    await listen("toast:clear-all", () => {
      clearAllCardsLocal();
    });
    await listen<string>("toast:theme", (ev) => {
      if (ev.payload) document.documentElement.setAttribute("data-theme", ev.payload);
    });

    const boot = await invoke<ToastBootstrap>("toast_ready");
    if (boot?.theme) {
      document.documentElement.setAttribute("data-theme", boot.theme);
    }
    for (const item of boot?.items || []) {
      upsertCard(item);
    }
  } catch (err) {
    console.error("[toast] init error:", err);
  }
}

void initToastWindow();
