import { renderTypingDockHtml, syncComposerControls } from "../render/chat";
import {
  conversationById,
  formatTypingText,
  setRegionHtml,
  showToast,
  state,
  syncRegionHtmlCache,
} from "../state";
import type { TypingEventPayload } from "../types";
import { escapeHtml, formatMembers } from "../utils";
import { triggerTransientClass } from "./motion";

let pendingPrependAnchorHeight: number | null = null;
const typingTimers = new Map<string, number>();

export function getPendingPrependAnchorHeight(): number | null {
  return pendingPrependAnchorHeight;
}

export function setPendingPrependAnchorHeight(height: number | null) {
  pendingPrependAnchorHeight = height;
}

export function scrollMessagesToBottom(smooth = false) {
  requestAnimationFrame(() => {
    const scroller = document.getElementById("messages-scroll");
    if (!scroller) return;
    if (smooth) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    state.showScrollFab = false;
    document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
  });
}

export function jumpToMessage(msgId: string, silent = false): boolean {
  if (!msgId) return false;
  const row = document.getElementById(`msg-row-${msgId}`);
  if (!row) {
    if (!silent) {
      showToast("Tin nhắn nằm ngoài khung hiện tại — bấm Tải thêm tin nhắn cũ hơn.");
    }
    return false;
  }
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  triggerTransientClass(row, "msg-highlight", 1250);
  return true;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTextEditableElement(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

export function focusElementNoScroll(id: string, selectAll = false) {
  const el = document.getElementById(id);
  if (!isTextEditableElement(el) || el.disabled) return;
  el.focus({ preventScroll: true });
  if (selectAll && typeof el.select === "function") {
    try {
      el.select();
    } catch {}
  } else if (typeof el.setSelectionRange === "function") {
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {}
  }
}

export function focusComposerWithValue(value: string) {
  requestAnimationFrame(() => {
    const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (!ta || ta.disabled) return;
    ta.value = value;
    ta.focus({ preventScroll: true });
    const end = value.length;
    try {
      ta.setSelectionRange(end, end);
    } catch {}
    syncComposerControls(ta);
  });
}

export function syncSearchBarChrome(hasValue: boolean) {
  const clearBtn = document.getElementById("btn-clear-search");
  if (clearBtn) clearBtn.style.display = hasValue ? "inline-flex" : "none";
}

/**
 * Updates a DOM region via setRegionHtml while preserving focus and selection
 * ONLY for active text-editable inputs that already held focus inside that region.
 */
export function renderRegionPreservingFocus(
  key: string,
  el: HTMLElement | null,
  html: string,
  allowedInputIds?: readonly string[],
  onChanged?: () => void
): boolean {
  if (!el) return false;
  const activeEl = document.activeElement;
  const activeId = activeEl?.id || "";
  const shouldRestore = Boolean(
    activeId &&
      isTextEditableElement(activeEl) &&
      el.contains(activeEl) &&
      (!allowedInputIds || allowedInputIds.includes(activeId))
  );
  const selStart = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionStart : null;
  const selEnd = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionEnd : null;
  const selDir = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionDirection : null;

  const changed = setRegionHtml(key, el, html);
  if (!changed) return false;

  onChanged?.();

  if (shouldRestore) {
    const restored = document.getElementById(activeId);
    if (isTextEditableElement(restored) && !restored.disabled) {
      restored.focus({ preventScroll: true });
      if (selStart !== null && typeof restored.setSelectionRange === "function") {
        try {
          restored.setSelectionRange(selStart, selEnd ?? selStart, selDir || "none");
        } catch {}
      }
    }
  }
  return true;
}

export function patchTypingInPlace(convId: string) {
  const conv = conversationById(convId);
  if (!conv) return;
  const typingText = formatTypingText(state.typingByConv[convId], conv.threadType !== "user");

  // 1. Patch single conversation preview row without rebuilding #conv-list
  const prevEl = document.querySelector<HTMLElement>(
    `[data-conv-preview="${CSS.escape(convId)}"]`
  );
  if (prevEl) {
    if (typingText) {
      prevEl.innerHTML = `<span class="conv-typing-text"><span class="typing-dots sm"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`;
    } else if (conv.lastMessageSender && conv.threadType !== "user") {
      prevEl.innerHTML = `<span class="conv-preview-sender">${escapeHtml(conv.lastMessageSender)}: </span>${escapeHtml(conv.lastMessageText || "Chưa có tin nhắn")}`;
    } else {
      prevEl.textContent = conv.lastMessageText || (conv.username ? `@${conv.username}` : "Chưa có tin nhắn");
    }
  }

  // 2. If active conversation, patch typing dock bubble & chat header subtitle directly
  if (state.selectedConvId === convId) {
    const dockEl = document.getElementById("region-typing-dock");
    setRegionHtml("typingDock", dockEl, renderTypingDockHtml(conv));

    const hdrEl = document.getElementById("chat-header-typing");
    if (hdrEl) {
      if (typingText) {
        hdrEl.className = "typing-status-inline";
        hdrEl.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span>`;
      } else if (conv.isBot) {
        hdrEl.className = "";
        hdrEl.textContent = `bot${conv.username ? ` · @${conv.username}` : ""}`;
      } else if (conv.isOnline) {
        hdrEl.className = "online-text";
        hdrEl.textContent = "Đang hoạt động";
      } else if (conv.membersCount && conv.membersCount > 0) {
        hdrEl.className = "";
        hdrEl.textContent = `${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}`;
      } else {
        hdrEl.className = "";
        hdrEl.textContent =
          conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân";
      }
    }
  }
}

export function applyTypingEvent(p: TypingEventPayload) {
  if (!p?.convId) return;
  const senderKey = String(p.senderId || p.senderName || p.peerId || "peer");
  const timerKey = `${p.convId}::${senderKey}`;
  const prevTimer = typingTimers.get(timerKey);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);

  const now = Date.now();
  const list = (state.typingByConv[p.convId] || []).filter(
    (e) => e.expiresAt > now && e.senderId !== senderKey
  );

  if (p.active) {
    list.push({
      senderId: senderKey,
      senderName: p.senderName || "",
      actionType: p.actionType || "typing",
      expiresAt: now + 6000,
    });
    state.typingByConv[p.convId] = list;
    const t = window.setTimeout(() => {
      typingTimers.delete(timerKey);
      const next = (state.typingByConv[p.convId] || []).filter(
        (e) => e.senderId !== senderKey && e.expiresAt > Date.now()
      );
      if (next.length > 0) state.typingByConv[p.convId] = next;
      else delete state.typingByConv[p.convId];
      patchTypingInPlace(p.convId);
    }, 6000);
    typingTimers.set(timerKey, t);
  } else {
    if (list.length > 0) state.typingByConv[p.convId] = list;
    else delete state.typingByConv[p.convId];
    typingTimers.delete(timerKey);
  }
  patchTypingInPlace(p.convId);
}

export function clearTypingForConv(convId: string) {
  const prefix = `${convId}::`;
  for (const [key, timerId] of typingTimers) {
    if (key.startsWith(prefix)) {
      window.clearTimeout(timerId);
      typingTimers.delete(key);
    }
  }
  if (state.typingByConv[convId]) {
    delete state.typingByConv[convId];
    patchTypingInPlace(convId);
  }
}

export function pruneExpiredTypingForConv(convId: string) {
  const list = state.typingByConv[convId];
  if (!list || list.length === 0) return;
  const now = Date.now();
  const next = list.filter((e) => e.expiresAt > now);
  if (next.length === list.length) return;
  if (next.length > 0) {
    state.typingByConv[convId] = next;
  } else {
    delete state.typingByConv[convId];
    const prefix = `${convId}::`;
    for (const [key, timerId] of typingTimers) {
      if (key.startsWith(prefix)) {
        window.clearTimeout(timerId);
        typingTimers.delete(key);
      }
    }
  }
  patchTypingInPlace(convId);
}

export function clearTypingForMissingConvs(validConvIds: Set<string>) {
  for (const [key, timerId] of typingTimers) {
    const sep = key.indexOf("::");
    const cid = sep === -1 ? key : key.slice(0, sep);
    if (!validConvIds.has(cid)) {
      window.clearTimeout(timerId);
      typingTimers.delete(key);
    }
  }
  for (const cid of Object.keys(state.typingByConv)) {
    if (!validConvIds.has(cid)) {
      delete state.typingByConv[cid];
    }
  }
}

/**
 * Toggles `.active` directly on existing `.conv-item` rows so CSS selection transitions
 * and `.conv-active-bar` glide smoothly without rebuilding `#conv-list`.
 */
export function patchActiveConvSelectionInPlace(convId: string): boolean {
  const listEl = document.getElementById("conv-list");
  if (!listEl) return false;
  const target = listEl.querySelector<HTMLElement>(
    `.conv-item[data-conv-id="${CSS.escape(convId)}"]`
  );
  if (!target) return false;

  const prevActives = listEl.querySelectorAll<HTMLElement>(".conv-item.active");
  for (let i = 0; i < prevActives.length; i++) {
    if (prevActives[i] !== target) prevActives[i].classList.remove("active");
  }
  target.classList.add("active");
  syncRegionHtmlCache("convList", listEl.innerHTML);
  return true;
}
