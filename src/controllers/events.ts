import { telegramApi } from "../api";
import { syncComposerControls } from "../render/chat";
import { soundEngine } from "../sound";
import { activeConversation, dismissToast, scheduleRender, state } from "../state";
import {
  closeAddModal,
  handleAccountAction,
  setSidebarCollapsed,
  submitZaloCredentials,
} from "./account-flows";
import {
  cancelInChatSearchTimer,
  clearGlobalSearch,
  handleConvAction,
  handleGlobalSearchInput,
  handleSubmitNewChat,
  saveActiveTags,
  scheduleInChatSearch,
} from "./conv-actions";
import { focusElementNoScroll, jumpToMessage } from "./dom-helpers";
import {
  bindLightboxInteractions,
  closeLightbox,
  consumeLightboxDragSuppress,
  handleLightboxAction,
  navigateLightbox,
  resetLightboxView,
  zoomLightbox,
} from "./lightbox";
import {
  cancelMediaSearchTimers,
  handleMediaAction,
  scheduleGifSearch,
  scheduleZaloStickerSearch,
} from "./media";
import {
  handleMessageAction,
  notifyComposerTyping,
  sendCurrentMessage,
  stageFileForActiveConv,
} from "./message-actions";

const lastOnlinePingByAccount = new Map<string, number>();

function hasBlockingModalOpen(): boolean {
  return Boolean(
    state.botAlert || state.forwardModal.open || state.newChatModal.open || state.modal.open
  );
}

function dismissPopoversOnOutsideClick(rawTarget: HTMLElement | null) {
  if (
    state.contextMenu &&
    !rawTarget?.closest("#ctx-menu") &&
    !rawTarget?.closest('[data-action="open-msg-menu"]')
  ) {
    state.contextMenu = null;
    scheduleRender({ contextMenu: true });
  }

  if (state.accountMenuOpen && !rawTarget?.closest("#account-dropdown-wrap")) {
    state.accountMenuOpen = false;
    scheduleRender({ header: true });
  }

  if (state.soundMenuOpen && !rawTarget?.closest("#sound-dropdown-wrap")) {
    state.soundMenuOpen = false;
    scheduleRender({ header: true });
  }

  if (state.themeMenuOpen && !rawTarget?.closest("#theme-dropdown-wrap")) {
    state.themeMenuOpen = false;
    scheduleRender({ header: true });
  }

  if (
    state.botMenuOpen &&
    !rawTarget?.closest("#bot-cmd-popover") &&
    !rawTarget?.closest('[data-action="toggle-bot-menu"]')
  ) {
    state.botMenuOpen = false;
    scheduleRender({ composer: true });
  }

  if (
    state.quickReplyOpen &&
    !rawTarget?.closest("#quick-reply-popover") &&
    !rawTarget?.closest('[data-action="toggle-quick-reply"]')
  ) {
    state.quickReplyOpen = false;
    state.quickReplyAdding = false;
    scheduleRender({ composer: true });
  }

  if (
    state.mediaDrawerOpen &&
    !rawTarget?.closest("#media-drawer") &&
    !rawTarget?.closest('[data-action="open-drawer"]')
  ) {
    state.mediaDrawerOpen = false;
    cancelMediaSearchTimers();
    scheduleRender({ mediaDrawer: true, composer: true });
  }

  if (
    state.expandedReactionMsgId &&
    !rawTarget?.closest("#reaction-more-popover") &&
    !rawTarget?.closest('[data-action="toggle-more-reactions"]')
  ) {
    state.expandedReactionMsgId = null;
    scheduleRender({ chatMessages: true });
  }
}

async function handleScrimClick(rawTarget: HTMLElement | null) {
  switch (rawTarget?.id) {
    case "modal-scrim":
      await closeAddModal();
      break;
    case "forward-scrim":
      state.forwardModal.open = false;
      scheduleRender({ modal: true });
      break;
    case "new-chat-scrim":
      state.newChatModal.open = false;
      scheduleRender({ modal: true });
      break;
    case "bot-alert-scrim":
      state.botAlert = null;
      scheduleRender({ modal: true });
      break;
    case "lightbox-scrim":
    case "lightbox-stage":
      if (consumeLightboxDragSuppress()) break;
      closeLightbox();
      break;
  }
}

async function handleEscapeKey(): Promise<boolean> {
  if (state.contextMenu) {
    state.contextMenu = null;
    scheduleRender({ contextMenu: true });
    return true;
  }
  if (state.lightbox.open) {
    closeLightbox();
    return true;
  }
  if (state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen) {
    state.accountMenuOpen = false;
    state.soundMenuOpen = false;
    state.themeMenuOpen = false;
    scheduleRender({ header: true });
    return true;
  }
  if (state.expandedReactionMsgId) {
    state.expandedReactionMsgId = null;
    scheduleRender({ chatMessages: true });
    return true;
  }
  if (state.botAlert) {
    state.botAlert = null;
    scheduleRender({ modal: true });
    return true;
  }
  if (state.forwardModal.open) {
    state.forwardModal.open = false;
    scheduleRender({ modal: true });
    return true;
  }
  if (state.newChatModal.open) {
    state.newChatModal.open = false;
    scheduleRender({ modal: true });
    return true;
  }
  if (state.modal.open) {
    await closeAddModal();
    return true;
  }
  if (state.quickReplyOpen) {
    state.quickReplyOpen = false;
    state.quickReplyAdding = false;
    scheduleRender({ composer: true });
    return true;
  }
  if (state.botMenuOpen) {
    state.botMenuOpen = false;
    scheduleRender({ composer: true });
    return true;
  }
  if (state.mediaDrawerOpen) {
    state.mediaDrawerOpen = false;
    cancelMediaSearchTimers();
    scheduleRender({ mediaDrawer: true, composer: true });
    return true;
  }
  if (state.editingTags) {
    state.editingTags = false;
    scheduleRender({ chatHeader: true });
    return true;
  }
  if (state.inChatSearchOpen) {
    cancelInChatSearchTimer();
    state.inChatSearchOpen = false;
    state.inChatSearchQuery = "";
    state.inChatSearchResults = [];
    state.inChatSearchIndex = 0;
    state.inChatSearchLoading = false;
    scheduleRender({ chatHeader: true });
    return true;
  }
  if (state.selectedConvId && state.editingMsgByConv[state.selectedConvId]) {
    state.editingMsgByConv[state.selectedConvId] = null;
    state.draftByConv[state.selectedConvId] = "";
    const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (ta) {
      ta.value = "";
      syncComposerControls(ta);
    }
    scheduleRender({ composer: true });
    return true;
  }
  if (state.selectedConvId && state.replyByConv[state.selectedConvId]) {
    state.replyByConv[state.selectedConvId] = null;
    scheduleRender({ composer: true });
    return true;
  }
  const activeEl = document.activeElement as HTMLElement | null;
  if (activeEl?.id === "search-input") {
    if (state.searchQuery) {
      clearGlobalSearch(false);
    } else {
      activeEl.blur();
    }
    return true;
  }
  return false;
}

function handleInputEvent(el: HTMLInputElement | HTMLTextAreaElement) {
  switch (el.id) {
    case "search-input":
      handleGlobalSearchInput(el.value);
      break;
    case "gif-search-input":
      scheduleGifSearch(el.value);
      break;
    case "zalo-sticker-search-input":
      scheduleZaloStickerSearch(el.value);
      break;
    case "inchat-search-input":
      scheduleInChatSearch(el.value);
      break;
    case "qr-filter-input":
      state.quickReplyFilter = el.value;
      scheduleRender({ composer: true });
      break;
    case "forward-search-input":
      state.forwardModal.search = el.value;
      scheduleRender({ modal: true });
      break;
    case "new-chat-query-input":
      state.newChatModal.query = el.value;
      break;
    case "sound-volume-slider": {
      const pct = Math.max(0, Math.min(100, Number(el.value || 0)));
      soundEngine.updateSettings({ volume: pct / 100, enabled: pct > 0 });
      const lbl = document.getElementById("sound-vol-label");
      if (lbl) lbl.textContent = `${pct}%`;
      break;
    }
    case "composer-input":
      if (state.selectedConvId) {
        state.draftByConv[state.selectedConvId] = el.value;
        syncComposerControls(el as HTMLTextAreaElement);
        notifyComposerTyping(el.value);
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
}

function blurPointerClickedControl(target: HTMLElement, ev: MouseEvent) {
  // Only blur after real pointer clicks (ev.detail > 0), preserving keyboard Tab/Enter focus navigation
  if (ev.detail === 0) return;
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === document.body) return;
  const tag = active.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (active === target || target.contains(active)) {
    active.blur();
  }
}

export function bindEvents() {
  bindLightboxInteractions();

  const unlockAudio = () => soundEngine.unlock();
  document.addEventListener("pointerdown", unlockAudio, { once: true, passive: true });
  document.addEventListener("keydown", unlockAudio, { once: true, passive: true });

  window.addEventListener("resize", () => {
    if (state.contextMenu) {
      state.contextMenu = null;
      scheduleRender({ contextMenu: true });
    }
  });

  document.addEventListener("contextmenu", (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const msgEl = rawTarget?.closest<HTMLElement>("[data-ctx-msg-id]");
    if (msgEl && msgEl.dataset.ctxConvId && msgEl.dataset.ctxMsgId) {
      ev.preventDefault();
      const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
      const hadReactPop = Boolean(state.expandedReactionMsgId);
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      state.expandedReactionMsgId = null;
      state.contextMenu = {
        kind: "message",
        x: ev.clientX,
        y: ev.clientY,
        convId: msgEl.dataset.ctxConvId,
        msgId: msgEl.dataset.ctxMsgId,
      };
      scheduleRender({ contextMenu: true, header: hadHeaderMenus, chatMessages: hadReactPop });
      return;
    }
    const convEl = rawTarget?.closest<HTMLElement>(".conv-item[data-conv-id]");
    if (convEl && convEl.dataset.convId) {
      ev.preventDefault();
      const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      state.contextMenu = {
        kind: "conversation",
        x: ev.clientX,
        y: ev.clientY,
        convId: convEl.dataset.convId,
      };
      scheduleRender({ contextMenu: true, header: hadHeaderMenus });
    }
  });

  window.addEventListener("focus", () => {
    if (document.visibilityState !== "visible") return;
    const now = Date.now();
    for (let i = 0; i < state.accounts.length; i++) {
      const acc = state.accounts[i];
      if (acc.platform === "telegram" && acc.status === "online") {
        const lastPing = lastOnlinePingByAccount.get(acc.id) || 0;
        if (now - lastPing < 30_000) continue;
        lastOnlinePingByAccount.set(acc.id, now);
        telegramApi.setOnline(acc.id, true).catch(() => {});
      }
    }
  });

  document.addEventListener("click", async (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const target = rawTarget?.closest<HTMLElement>("[data-action]");

    dismissPopoversOnOutsideClick(rawTarget);

    if (!target) {
      await handleScrimClick(rawTarget);
      return;
    }

    const action = target.dataset.action || "";
    if (!action) return;

    try {
      if (action === "dismiss-toast") {
        dismissToast();
        return;
      }
      if (await handleAccountAction(action, target, ev)) return;
      if (await handleConvAction(action, target)) return;
      if (await handleMessageAction(action, target, ev)) return;
      if (await handleMediaAction(action, target)) return;
      await handleLightboxAction(action, target);
    } finally {
      blurPointerClickedControl(target, ev);
    }
  });

  document.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "composer-file-input" && input.files?.[0]) {
      await stageFileForActiveConv(input.files[0]);
    } else if (input?.id === "sound-volume-slider") {
      scheduleRender({ header: true });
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
    if (el) handleInputEvent(el);
  });

  document.addEventListener("keydown", async (ev) => {
    if (state.lightbox.open) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeLightbox();
        return;
      }
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        navigateLightbox(-1);
        return;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        navigateLightbox(1);
        return;
      }
      if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        zoomLightbox(state.lightbox.zoom + 0.35);
        return;
      }
      if (ev.key === "-") {
        ev.preventDefault();
        zoomLightbox(state.lightbox.zoom - 0.35);
        return;
      }
      if (ev.key === "0") {
        ev.preventDefault();
        resetLightboxView();
        return;
      }
      return;
    }

    if (ev.key === "Escape") {
      if (await handleEscapeKey()) {
        ev.preventDefault();
        return;
      }
    }

    if (state.botAlert && ev.key === "Enter") {
      ev.preventDefault();
      state.botAlert = null;
      scheduleRender({ modal: true });
      return;
    }

    if (!hasBlockingModalOpen()) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
        ev.preventDefault();
        if (state.sidebarCollapsed) {
          setSidebarCollapsed(false);
          requestAnimationFrame(() => focusElementNoScroll("search-input", true));
        } else {
          focusElementNoScroll("search-input", true);
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "\\") {
        ev.preventDefault();
        setSidebarCollapsed(!state.sidebarCollapsed);
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f" && activeConversation()) {
        ev.preventDefault();
        state.inChatSearchOpen = true;
        scheduleRender({ chatHeader: true });
        requestAnimationFrame(() => {
          if (state.inChatSearchOpen) focusElementNoScroll("inchat-search-input", true);
        });
        return;
      }
    }

    if (ev.isComposing || ev.keyCode === 229) return;

    const el = ev.target as HTMLElement | null;
    if (el?.id === "composer-input" && ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      await sendCurrentMessage();
    } else if (el?.id === "new-chat-query-input" && ev.key === "Enter") {
      ev.preventDefault();
      await handleSubmitNewChat();
    } else if (el?.id === "tag-input" && ev.key === "Enter") {
      ev.preventDefault();
      await saveActiveTags();
    } else if (el?.id === "input-zalo-imei" && ev.key === "Enter") {
      ev.preventDefault();
      await submitZaloCredentials();
    } else if (el?.id === "qr-shortcut-input" && ev.key === "Enter") {
      ev.preventDefault();
      focusElementNoScroll("qr-text-input");
    } else if (el?.id === "inchat-search-input" && ev.key === "Enter") {
      ev.preventDefault();
      if (state.inChatSearchResults.length > 0) {
        state.inChatSearchIndex =
          (state.inChatSearchIndex + (ev.shiftKey ? -1 : 1) + state.inChatSearchResults.length) %
          state.inChatSearchResults.length;
        jumpToMessage(state.inChatSearchResults[state.inChatSearchIndex].id);
        scheduleRender({ chatHeader: true });
      }
    }
  });
}
