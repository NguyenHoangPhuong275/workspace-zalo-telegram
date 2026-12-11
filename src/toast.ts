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
  instanceId: number;
  el: HTMLDivElement;
  renderedAvatar: string;
  burstCount: number;
  leaving: boolean;
  replyOpen: boolean;
  replyDraft: string;
  sending: boolean;
  sentLabel: string;
  timerId: number | null;
  removeTimerId: number | null;
  enterTimerId: number | null;
}

interface ToastBootstrap {
  items: DesktopToastPayload[];
  theme: string;
}

const TOAST_WIDTH = 380;
const AUTO_DISMISS_MS = 1500;
const EXIT_ANIM_MS = 175;
const ENTER_ANIM_CLEANUP_MS = 210;
const MAX_VISIBLE_TOASTS = 3;
const MAX_SEEN_TOAST_IDS = 128;

const cards: ToastCardState[] = [];
const seenToastIds = new Set<string>();
const seenToastOrder: string[] = [];

let nextInstanceId = 1;
let toolbarEl: HTMLDivElement | null = null;
let toolbarEnterTimerId: number | null = null;
let lastSentHeight = -1;
let lastSentVisible: boolean | null = null;
let boundsRafId: number | null = null;
let hideAfterEmptyRafId: number | null = null;
let hideAfterEmptyTimerId: number | null = null;

const stackEl = document.getElementById("toast-stack")!;

const GROUP_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12.25 5.5C12.73 5.5 13.17 5.71 13.5 6.09C13.81 6.58 13.96 7.14 13.94 7.72C13.99 8.46 13.8 9.19 13.39 9.81C13.1 10.17 12.69 10.34 12.25 10.34C11.81 10.34 11.4 10.17 11.11 9.81C10.7 9.19 10.51 8.46 10.56 7.72C10.54 7.14 10.69 6.58 11 6.09C11.33 5.71 11.77 5.5 12.25 5.5zM12.25 4C11.29 4 10.42 4.44 9.78 5.22C9.29 5.96 9.04 6.83 9.06 7.72C9.01 8.79 9.32 9.85 9.94 10.72C10.52 11.43 11.35 11.81 12.25 11.81C13.15 11.81 13.98 11.43 14.56 10.72C15.18 9.85 15.49 8.79 15.44 7.72C15.46 6.83 15.21 5.96 14.72 5.22C14.08 4.44 13.21 4 12.25 4zM20.85 13.01C21.13 12.44 21.27 11.8 21.25 11.16C21.26 10.51 21.08 9.87 20.73 9.33C20.28 8.74 19.62 8.44 18.92 8.44C18.22 8.44 17.56 8.74 17.11 9.33C16.76 9.87 16.58 10.51 16.59 11.16C16.55 11.95 16.79 12.73 17.25 13.37C17.68 13.93 18.29 14.17 19.02 14.17C20.67 14.17 22.02 15.17 22.02 16.48H18.62C17.6 14.48 15.05 12.76 12.19 12.82C9.33 12.76 6.78 14.48 5.76 16.48H2.5C2.5 15.21 3.85 14.17 5.5 14.17C6.23 14.17 6.84 13.93 7.25 13.37C7.71 12.73 7.93 11.95 7.89 11.16C7.9 10.51 7.72 9.87 7.37 9.33C6.92 8.74 6.26 8.44 5.56 8.44C4.86 8.44 4.2 8.74 3.75 9.33C3.4 9.88 3.23 10.51 3.25 11.16C3.23 11.8 3.37 12.44 3.65 13.01C2.02 13.56 1 14.95 1 16.49C1.01 17.34 1.71 17.98 2.53 17.98H5.32C5.28 19.01 5.95 19.75 6.74 19.75H17.6C18.39 19.75 19.06 19.01 19.01 17.98H22.01C22.84 17.98 23.54 17.32 23.53 16.48C23.49 14.94 22.48 13.56 20.85 13.01zM6.8 18.27C6.89 16.08 9.26 14.32 12.15 14.32C15.04 14.32 17.41 16.07 17.51 18.27H6.8z"/></svg>`;
const BOT_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8" y2="16"/><line x1="16" y1="16" x2="16" y2="16"/></svg>`;
const TG_DOT_SVG = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M20.665 3.717l-17.73 6.837c-1.21.486-1.203 1.161-.222 1.462l4.552 1.42 10.532-6.645c.498-.303.953-.14.579.192l-8.533 7.701-.314 4.692c.46 0 .663-.211.921-.46l2.211-2.15 4.599 3.397c.848.467 1.457.227 1.668-.785l3.019-14.228c.309-1.239-.473-1.8-1.282-1.434z"/></svg>`;
const ZALO_DOT_SVG = `<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M5.55 6.59V3.75H18.83V4.15C18.83 4.91 18.73 5.53 18.24 6.25L18.18 6.32C18.07 6.44 17.82 6.72 17.7 6.88L9.17 17.59H18.83V19.11C18.83 19.74 18.32 20.25 17.69 20.25H5.17V19.53C5.17 18.66 5.39 18.27 5.67 17.86L14.76 6.59H5.55Z"/></svg>`;
const BELL_OFF_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M21.49 2.47C21.78 2.76 21.78 3.24 21.49 3.53L18.03 6.99C18.21 7.55 18.34 8.15 18.46 8.85C18.71 10.57 19.3 11.97 20.19 13.24L21.94 15.57C22.6 16.84 21.83 18.53 20.17 19.07C19.48 19.3 18.5 19.44 17.23 19.53L15.71 19.6C15.08 21.04 13.63 22.06 12.01 22.06C10.28 22.06 8.82 21.09 8.26 19.6L5.6 19.42L3.64 21.39C3.34 21.68 2.87 21.68 2.57 21.39C2.28 21.1 2.28 20.62 2.57 20.32L20.43 2.47C20.72 2.18 21.2 2.18 21.49 2.47zM13.94 19.63H9.98C10.42 20.21 11.15 20.56 12.01 20.56C12.76 20.56 13.46 20.19 13.94 19.63zM12 2.02C14.14 2.02 15.72 2.85 16.81 4.36C17.06 4.69 16.98 5.16 16.65 5.41C16.31 5.65 15.84 5.58 15.6 5.24C14.78 4.11 13.66 3.52 12 3.52C10.33 3.52 9.18 4.12 8.35 5.25C7.71 6.13 7.29 7.32 7.09 8.59C6.74 11.02 6.06 12.62 5.04 14.1L3.39 16.26C3.28 16.48 3.32 16.82 3.52 17.11C3.85 17.52 3.85 17.99 3.54 18.27C3.23 18.54 2.76 18.52 2.48 18.21C1.85 17.49 1.67 16.52 1.98 15.75L3.81 13.24C4.63 12.05 5.2 10.77 5.48 9.23C5.74 7.24 6.2 5.79 6.96 4.63C8.24 2.85 9.84 2.02 12 2.02zM16.81 8.21L6.98 18.04C9.5 18.14 14.5 18.14 17.06 18.04C18.94 17.84 19.38 17.75 19.7 17.65C20.51 17.38 20.83 16.69 20.61 16.27L18.96 14.1C17.95 12.64 17.27 11.04 16.98 9.09C16.92 8.77 16.87 8.49 16.81 8.21z"/></svg>`;

function recordSeenToastId(toastId: string): boolean {
  if (!toastId) return true;
  if (seenToastIds.has(toastId)) return false;
  seenToastIds.add(toastId);
  seenToastOrder.push(toastId);
  while (seenToastOrder.length > MAX_SEEN_TOAST_IDS) {
    const oldest = seenToastOrder.shift();
    if (oldest) seenToastIds.delete(oldest);
  }
  return true;
}

function cancelPendingHide() {
  if (hideAfterEmptyRafId !== null) {
    cancelAnimationFrame(hideAfterEmptyRafId);
    hideAfterEmptyRafId = null;
  }
  if (hideAfterEmptyTimerId !== null) {
    window.clearTimeout(hideAfterEmptyTimerId);
    hideAfterEmptyTimerId = null;
  }
}

function cancelPendingBoundsRaf() {
  if (boundsRafId !== null) {
    cancelAnimationFrame(boundsRafId);
    boundsRafId = null;
  }
}

function hideWindowNow() {
  cancelPendingHide();
  cancelPendingBoundsRaf();
  if (cards.length > 0) return;
  if (lastSentVisible === false) return;
  lastSentVisible = false;
  lastSentHeight = 0;
  invoke("toast_resize", { width: TOAST_WIDTH, height: 0, visible: false, focus: false }).catch(
    () => {}
  );
}

/**
 * Lets WebView2 commit one transparent empty frame before Win32 `SW_HIDE`, preventing
 * any stale swapchain frame of a dismissed card from flashing on the next notification.
 */
function scheduleHideAfterEmptyPaint() {
  cancelPendingHide();
  cancelPendingBoundsRaf();
  if (cards.length > 0) return;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    hideWindowNow();
  };
  hideAfterEmptyRafId = requestAnimationFrame(() => {
    hideAfterEmptyRafId = null;
    finish();
  });
  hideAfterEmptyTimerId = window.setTimeout(finish, 28);
}

function syncWindowBounds(focus = false) {
  if (cards.length === 0) {
    scheduleHideAfterEmptyPaint();
    return;
  }
  // Never re-show an already hidden window if every remaining card is on its way out.
  const hasActiveCard = cards.some((c) => !c.leaving);
  if (!hasActiveCard && lastSentVisible !== true && !focus) {
    return;
  }
  cancelPendingHide();
  const rectH = Math.ceil(stackEl.getBoundingClientRect().height);
  const domH = Math.ceil(Math.max(stackEl.scrollHeight, stackEl.offsetHeight, rectH));
  // Fallback sizing if layout hasn't settled on first paint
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

function scheduleBoundsSync(focus = false) {
  syncWindowBounds(focus);
  cancelPendingBoundsRaf();
  boundsRafId = requestAnimationFrame(() => {
    boundsRafId = null;
    if (cards.length > 0) {
      syncWindowBounds(focus);
    }
  });
}

function clearCardTimers(card: ToastCardState) {
  if (card.timerId !== null) {
    window.clearTimeout(card.timerId);
    card.timerId = null;
  }
  if (card.removeTimerId !== null) {
    window.clearTimeout(card.removeTimerId);
    card.removeTimerId = null;
  }
  if (card.enterTimerId !== null) {
    window.clearTimeout(card.enterTimerId);
    card.enterTimerId = null;
  }
}

function clearDismissTimer(card: ToastCardState) {
  if (card.timerId !== null) {
    window.clearTimeout(card.timerId);
    card.timerId = null;
  }
}

function scheduleCardTimer(card: ToastCardState, delay = AUTO_DISMISS_MS) {
  clearDismissTimer(card);
  if (card.replyOpen || card.leaving) return;
  const targetInstanceId = card.instanceId;
  card.timerId = window.setTimeout(() => {
    card.timerId = null;
    const current = cards.find((c) => c.instanceId === targetInstanceId);
    if (current) dismissCardInstance(current);
  }, delay);
}

function clearToolbarEnterTimer() {
  if (toolbarEnterTimerId !== null) {
    window.clearTimeout(toolbarEnterTimerId);
    toolbarEnterTimerId = null;
  }
}

function syncToolbarInPlace() {
  if (cards.length === 0) {
    clearToolbarEnterTimer();
    if (toolbarEl) {
      toolbarEl.remove();
      toolbarEl = null;
    }
    return;
  }

  const activeCount = cards.reduce((acc, c) => acc + (c.leaving ? 0 : 1), 0);

  if (!toolbarEl) {
    toolbarEl = document.createElement("div");
    toolbarEl.className = "toast-toolbar toast-enter";
    toolbarEl.innerHTML = `
      <button class="toast-ctrl-pill muted" data-action="mute-notifications" title="Tắt thông báo nổi ngoài màn hình">${BELL_OFF_SVG}<span>Tắt thông báo</span></button>
      <button class="toast-ctrl-pill primary" data-action="dismiss-all" title="Đóng toàn bộ thông báo đang hiện"></button>
    `;
    stackEl.prepend(toolbarEl);
    const createdEl = toolbarEl;
    createdEl.addEventListener(
      "animationend",
      (ev) => {
        if (ev.animationName === "toastSlideIn") {
          createdEl.classList.remove("toast-enter");
        }
      },
      { once: true }
    );
    clearToolbarEnterTimer();
    toolbarEnterTimerId = window.setTimeout(() => {
      toolbarEnterTimerId = null;
      createdEl.classList.remove("toast-enter");
    }, ENTER_ANIM_CLEANUP_MS);
  }

  const dismissAllBtn = toolbarEl.querySelector<HTMLButtonElement>('[data-action="dismiss-all"]');
  if (dismissAllBtn && activeCount > 0) {
    const label = `Tắt tất cả (${activeCount})`;
    if (dismissAllBtn.textContent !== label) {
      dismissAllBtn.textContent = label;
    }
  }

  if (activeCount === 0) {
    toolbarEl.classList.remove("toast-enter");
    toolbarEl.classList.add("leaving");
  } else {
    toolbarEl.classList.remove("leaving");
  }
}

function formatMetaText(c: ToastCardState): string {
  const plat = c.platform === "zalo" ? "Zalo" : "Telegram";
  return c.accountLabel ? `${plat} · ${c.accountLabel}` : plat;
}

function formatPreviewHtml(c: ToastCardState): string {
  const showSender =
    c.threadType === "group" &&
    c.senderName &&
    c.senderName.toLowerCase() !== c.title.toLowerCase();
  return showSender
    ? `<span class="toast-sender">${escapeHtml(c.senderName)}: </span>${escapeHtml(c.preview)}`
    : escapeHtml(c.preview);
}

function mountProgressBar(card: ToastCardState) {
  const existing = card.el.querySelector(".toast-progress");
  if (existing) existing.remove();
  if (card.replyOpen || card.sentLabel || card.leaving) return;
  const bar = document.createElement("span");
  bar.className = "toast-progress";
  bar.dataset.toastBar = card.toastId;
  card.el.appendChild(bar);
}

function syncCardReplySlot(card: ToastCardState, focusInput = false) {
  card.el.classList.toggle("has-reply", card.replyOpen);

  const replyBtn = card.el.querySelector<HTMLButtonElement>('[data-action="open-reply"]');
  if (replyBtn) {
    replyBtn.style.display = !card.replyOpen && !card.sentLabel ? "" : "none";
  }

  const slot = card.el.querySelector<HTMLDivElement>(".toast-reply-slot");
  if (!slot) return;

  if (card.sentLabel) {
    slot.innerHTML = `<div class="toast-reply-status">${escapeHtml(card.sentLabel)}</div>`;
    return;
  }

  if (card.replyOpen) {
    let input = slot.querySelector<HTMLInputElement>(".toast-reply-input");
    let sendBtn = slot.querySelector<HTMLButtonElement>(".toast-reply-send");
    if (!input || !sendBtn) {
      slot.innerHTML = `
        <div class="toast-reply-box" data-stop-open="1">
          <input
            class="toast-reply-input"
            type="text"
            placeholder="Trả lời nhanh..."
            value="${escapeHtml(card.replyDraft)}"
            data-reply-conv="${escapeHtml(card.convId)}"
          />
          <button
            class="toast-reply-send"
            data-action="send-reply"
            data-conv-id="${escapeHtml(card.convId)}"
          >Gửi</button>
        </div>
      `;
      input = slot.querySelector<HTMLInputElement>(".toast-reply-input");
      sendBtn = slot.querySelector<HTMLButtonElement>(".toast-reply-send");
    }
    if (input) {
      input.disabled = card.sending;
      if (focusInput) {
        input.focus();
        const len = input.value.length;
        input.setSelectionRange(len, len);
      }
    }
    if (sendBtn) {
      sendBtn.disabled = card.sending;
      sendBtn.textContent = card.sending ? "..." : "Gửi";
    }
  } else {
    slot.innerHTML = "";
  }
}

function syncCardAvatar(card: ToastCardState) {
  const circle = card.el.querySelector<HTMLDivElement>(".toast-avatar-circle");
  if (!circle) return;
  const pal = peerPalette(card.peerId || card.title);
  circle.style.setProperty("--av-bg", pal.bg);

  const initialsEl = circle.querySelector<HTMLSpanElement>(".toast-initials");
  if (initialsEl) {
    const nextInit = getInitials(card.title);
    if (initialsEl.textContent !== nextInit) initialsEl.textContent = nextInit;
  }

  if (card.renderedAvatar === card.avatar) return;
  card.renderedAvatar = card.avatar;
  const oldImg = circle.querySelector("img");
  if (!card.avatar) {
    oldImg?.remove();
    return;
  }
  if (oldImg) {
    oldImg.src = card.avatar;
  } else {
    const img = document.createElement("img");
    img.src = card.avatar;
    img.alt = "";
    img.onerror = () => img.remove();
    circle.appendChild(img);
  }
}

function patchCardContentInPlace(card: ToastCardState) {
  card.el.dataset.convId = card.convId;

  syncCardAvatar(card);

  const dotEl = card.el.querySelector<HTMLSpanElement>(".toast-platform-dot");
  if (dotEl) {
    const wantCls = `toast-platform-dot ${card.platform === "zalo" ? "zalo" : "telegram"}`;
    if (dotEl.className !== wantCls) {
      dotEl.className = wantCls;
      dotEl.innerHTML = card.platform === "zalo" ? ZALO_DOT_SVG : TG_DOT_SVG;
    }
  }

  const kindSlot = card.el.querySelector<HTMLSpanElement>(".toast-kind-slot");
  if (kindSlot) {
    const kindHtml = card.isBot
      ? `<span class="toast-kind-icon" title="Bot">${BOT_SVG}</span>`
      : card.threadType === "group"
        ? `<span class="toast-kind-icon" title="Nhóm">${GROUP_SVG}</span>`
        : "";
    if (kindSlot.innerHTML !== kindHtml) kindSlot.innerHTML = kindHtml;
  }

  const titleEl = card.el.querySelector<HTMLSpanElement>(".toast-title");
  if (titleEl && titleEl.textContent !== card.title) {
    titleEl.textContent = card.title;
  }

  const countSlot = card.el.querySelector<HTMLSpanElement>(".toast-count-slot");
  if (countSlot) {
    const badgeHtml =
      card.burstCount > 1 ? `<span class="toast-count-pill">+${card.burstCount} tin</span>` : "";
    if (countSlot.innerHTML !== badgeHtml) countSlot.innerHTML = badgeHtml;
  }

  const previewEl = card.el.querySelector<HTMLDivElement>(".toast-preview");
  if (previewEl) {
    previewEl.innerHTML = formatPreviewHtml(card);
  }

  const metaEl = card.el.querySelector<HTMLSpanElement>(".toast-meta");
  if (metaEl) {
    const metaText = formatMetaText(card);
    if (metaEl.textContent !== metaText) metaEl.textContent = metaText;
  }

  syncCardReplySlot(card, false);
}

function createCardElement(convId: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "desktop-toast toast-enter";
  el.dataset.convId = convId;
  el.innerHTML = `
    <div class="toast-main">
      <div class="toast-avatar-wrap">
        <div class="toast-avatar-circle">
          <span class="toast-initials"></span>
        </div>
        <span class="toast-platform-dot"></span>
      </div>
      <div class="toast-content">
        <div class="toast-top-row">
          <div class="toast-title-wrap">
            <span class="toast-kind-slot"></span>
            <span class="toast-title"></span>
            <span class="toast-count-slot"></span>
          </div>
          <button class="toast-close-btn" data-action="dismiss" data-conv-id="${escapeHtml(convId)}" title="Đóng">×</button>
        </div>
        <div class="toast-preview"></div>
        <div class="toast-footer">
          <span class="toast-meta"></span>
          <button class="toast-reply-btn" data-action="open-reply" data-conv-id="${escapeHtml(convId)}">TRẢ LỜI</button>
        </div>
      </div>
    </div>
    <div class="toast-reply-slot"></div>
  `;
  return el;
}

function armEnterCleanup(card: ToastCardState) {
  if (card.enterTimerId !== null) {
    window.clearTimeout(card.enterTimerId);
    card.enterTimerId = null;
  }
  const el = card.el;
  const onEnd = (ev: AnimationEvent) => {
    if (ev.animationName === "toastSlideIn") {
      el.classList.remove("toast-enter");
    }
  };
  el.addEventListener("animationend", onEnd, { once: true });
  card.enterTimerId = window.setTimeout(() => {
    card.enterTimerId = null;
    el.removeEventListener("animationend", onEnd);
    el.classList.remove("toast-enter");
  }, ENTER_ANIM_CLEANUP_MS);
}

function dismissCardInstance(card: ToastCardState) {
  if (card.leaving) return;
  clearDismissTimer(card);
  if (card.removeTimerId !== null) {
    window.clearTimeout(card.removeTimerId);
    card.removeTimerId = null;
  }
  if (card.enterTimerId !== null) {
    window.clearTimeout(card.enterTimerId);
    card.enterTimerId = null;
  }

  card.leaving = true;
  card.el.classList.remove("toast-enter");
  const bar = card.el.querySelector(".toast-progress");
  bar?.remove();
  card.el.classList.add("leaving");

  syncToolbarInPlace();

  const targetInstanceId = card.instanceId;
  card.removeTimerId = window.setTimeout(() => {
    card.removeTimerId = null;
    const idx = cards.findIndex((c) => c.instanceId === targetInstanceId);
    if (idx === -1) return;
    const removed = cards[idx];
    clearCardTimers(removed);
    removed.el.remove();
    cards.splice(idx, 1);
    syncToolbarInPlace();
    if (cards.length === 0) {
      scheduleHideAfterEmptyPaint();
    } else {
      scheduleBoundsSync(false);
    }
  }, EXIT_ANIM_MS);
}

function dismissCard(convId: string) {
  const card = cards.find((c) => c.convId === convId && !c.leaving);
  if (card) dismissCardInstance(card);
}

function upsertCard(payload: DesktopToastPayload) {
  if (!recordSeenToastId(payload.toastId)) return;
  cancelPendingHide();

  const existingIdx = cards.findIndex((c) => c.convId === payload.convId);
  if (existingIdx !== -1) {
    const prev = cards[existingIdx];
    const wasLeaving = prev.leaving;
    clearCardTimers(prev);

    prev.toastId = payload.toastId;
    prev.platform = payload.platform;
    prev.accountLabel = payload.accountLabel;
    prev.threadType = payload.threadType;
    prev.isBot = payload.isBot;
    prev.title = payload.title;
    prev.senderName = payload.senderName;
    prev.preview = payload.preview;
    prev.avatar = payload.avatar;
    prev.peerId = payload.peerId;
    prev.timestamp = payload.timestamp;
    prev.unreadCount = payload.unreadCount;
    prev.burstCount = wasLeaving ? 1 : prev.burstCount + 1;
    prev.leaving = false;
    prev.sending = false;
    prev.sentLabel = "";

    prev.el.classList.remove("leaving");
    if (wasLeaving) {
      prev.el.classList.add("toast-enter");
      armEnterCleanup(prev);
    }

    patchCardContentInPlace(prev);
    mountProgressBar(prev);

    // Keep most recently updated card at the bottom of the stack cleanly without recreating DOM
    if (existingIdx !== cards.length - 1) {
      cards.splice(existingIdx, 1);
      cards.push(prev);
      stackEl.appendChild(prev.el);
    }

    syncToolbarInPlace();
    scheduleCardTimer(prev);
    scheduleBoundsSync(false);
    return;
  }

  while (cards.length >= MAX_VISIBLE_TOASTS) {
    const oldest = cards.shift();
    if (oldest) {
      clearCardTimers(oldest);
      oldest.el.remove();
    }
  }

  const el = createCardElement(payload.convId);
  const created: ToastCardState = {
    ...payload,
    instanceId: nextInstanceId++,
    el,
    renderedAvatar: "",
    burstCount: 1,
    leaving: false,
    replyOpen: false,
    replyDraft: "",
    sending: false,
    sentLabel: "",
    timerId: null,
    removeTimerId: null,
    enterTimerId: null,
  };
  cards.push(created);

  syncToolbarInPlace();
  patchCardContentInPlace(created);
  mountProgressBar(created);
  stackEl.appendChild(created.el);
  armEnterCleanup(created);
  scheduleCardTimer(created);
  scheduleBoundsSync(false);
}

async function submitQuickReply(convId: string) {
  const card = cards.find((c) => c.convId === convId && !c.leaving);
  if (!card || card.sending) return;
  const text = card.replyDraft.trim();
  if (!text) return;

  card.sending = true;
  syncCardReplySlot(card, false);
  scheduleBoundsSync(false);
  try {
    await invoke("toast_quick_reply", { convId, text });
    card.sending = false;
    card.replyOpen = false;
    card.sentLabel = "Đã gửi";
    syncCardReplySlot(card, false);
    scheduleBoundsSync(false);
    scheduleCardTimer(card, 350);
  } catch (err) {
    card.sending = false;
    card.sentLabel = err instanceof Error ? err.message : "Gửi thất bại";
    syncCardReplySlot(card, false);
    scheduleBoundsSync(false);
    scheduleCardTimer(card, 3200);
  }
}

function clearAllCardsLocal() {
  cancelPendingHide();
  cancelPendingBoundsRaf();
  clearToolbarEnterTimer();
  for (const c of cards) {
    clearCardTimers(c);
    c.el.remove();
  }
  cards.length = 0;
  if (toolbarEl) {
    toolbarEl.remove();
    toolbarEl = null;
  }
  hideWindowNow();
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
      const card = cards.find((c) => c.convId === convId && !c.leaving);
      if (card) {
        clearDismissTimer(card);
        card.replyOpen = true;
        card.el.querySelector(".toast-progress")?.remove();
        syncCardReplySlot(card, true);
        scheduleBoundsSync(true);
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
  if (
    ev.key === "Escape" &&
    cards.length > 0 &&
    !(ev.target as HTMLElement | null)?.closest("[data-reply-conv]")
  ) {
    ev.preventDefault();
    clearAllCardsLocal();
    invoke("toast_dismiss_all").catch(() => {});
  }
});

new ResizeObserver(() => {
  if (cards.length > 0) {
    syncWindowBounds(false);
  }
}).observe(stackEl);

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
