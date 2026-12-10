import { renderTypingDockHtml, syncComposerControls } from "../render/chat";
import {
  conversationById,
  formatTypingText,
  setRegionHtml,
  showToast,
  state,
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

export function jumpToMessage(msgId: string) {
  if (!msgId) return;
  const row = document.getElementById(`msg-row-${msgId}`);
  if (!row) {
    showToast("Tin nhắn nằm ngoài khung hiện tại — bấm Tải thêm tin nhắn cũ hơn.");
    return;
  }
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  triggerTransientClass(row, "msg-highlight", 1250);
}

export function focusComposerWithValue(value: string) {
  requestAnimationFrame(() => {
    const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (!ta) return;
    ta.value = value;
    ta.focus();
    syncComposerControls(ta);
  });
}

export function syncSearchBarChrome(hasValue: boolean) {
  const clearBtn = document.getElementById("btn-clear-search");
  if (clearBtn) clearBtn.style.display = hasValue ? "inline-flex" : "none";
  const kbdHint = document.getElementById("search-kbd-hint");
  if (kbdHint) kbdHint.style.display = hasValue ? "none" : "";
}

/**
 * Updates a DOM region via setRegionHtml while preserving focus and caret position
 * for active text inputs inside that region.
 */
export function renderRegionPreservingFocus(
  key: string,
  el: HTMLElement | null,
  html: string,
  allowedInputIds?: readonly string[],
  onChanged?: () => void
): boolean {
  if (!el) return false;
  const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const activeId = activeEl?.id || "";
  const shouldRestore = Boolean(
    activeId &&
      activeEl &&
      el.contains(activeEl) &&
      (!allowedInputIds || allowedInputIds.includes(activeId))
  );
  const selStart =
    shouldRestore && activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null;

  const changed = setRegionHtml(key, el, html);
  if (!changed) return false;

  onChanged?.();

  if (shouldRestore) {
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
