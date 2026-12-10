import { telegramApi } from "../api";
import { syncComposerControls } from "../render/chat";
import { soundEngine } from "../sound";
import { activeConversation, scheduleRender, state } from "../state";
import { closeAddModal, handleAccountAction, setSidebarCollapsed } from "./account-flows";
import {
  handleConvAction,
  handleGlobalSearchInput,
  handleSubmitNewChat,
  scheduleInChatSearch,
} from "./conv-actions";
import { jumpToMessage } from "./dom-helpers";
import {
  bindLightboxInteractions,
  closeLightbox,
  consumeLightboxDragSuppress,
  handleLightboxAction,
  navigateLightbox,
  resetLightboxView,
  zoomLightbox,
} from "./lightbox";
import { handleMediaAction, scheduleGifSearch, scheduleZaloStickerSearch } from "./media";
import {
  handleMessageAction,
  notifyComposerTyping,
  sendCurrentMessage,
  stageFileForActiveConv,
} from "./message-actions";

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
  if (state.inChatSearchOpen) {
    state.inChatSearchOpen = false;
    state.inChatSearchQuery = "";
    state.inChatSearchResults = [];
    scheduleRender({ chatHeader: true });
    return true;
  }
  if (state.selectedConvId && state.editingMsgByConv[state.selectedConvId]) {
    state.editingMsgByConv[state.selectedConvId] = null;
    state.draftByConv[state.selectedConvId] = "";
    scheduleRender({ composer: true });
    return true;
  }
  if (state.mediaDrawerOpen) {
    state.mediaDrawerOpen = false;
    scheduleRender({ mediaDrawer: true, composer: true });
    return true;
  }
  if (state.modal.open) {
    await closeAddModal();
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

export function bindEvents() {
  bindLightboxInteractions();

  document.addEventListener("contextmenu", (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const msgEl = rawTarget?.closest<HTMLElement>("[data-ctx-msg-id]");
    if (msgEl && msgEl.dataset.ctxConvId && msgEl.dataset.ctxMsgId) {
      ev.preventDefault();
      state.contextMenu = {
        kind: "message",
        x: ev.clientX,
        y: ev.clientY,
        convId: msgEl.dataset.ctxConvId,
        msgId: msgEl.dataset.ctxMsgId,
      };
      scheduleRender({ contextMenu: true });
      return;
    }
    const convEl = rawTarget?.closest<HTMLElement>(".conv-item[data-conv-id]");
    if (convEl && convEl.dataset.convId) {
      ev.preventDefault();
      state.contextMenu = {
        kind: "conversation",
        x: ev.clientX,
        y: ev.clientY,
        convId: convEl.dataset.convId,
      };
      scheduleRender({ contextMenu: true });
    }
  });

  window.addEventListener("focus", () => {
    for (let i = 0; i < state.accounts.length; i++) {
      const acc = state.accounts[i];
      if (acc.platform === "telegram" && acc.status === "online") {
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

    if (await handleAccountAction(action, target, ev)) return;
    if (await handleConvAction(action, target)) return;
    if (await handleMessageAction(action, target, ev)) return;
    if (await handleMediaAction(action, target)) return;
    await handleLightboxAction(action, target);
  });

  document.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "composer-file-input" && input.files?.[0]) {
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
    if (el) handleInputEvent(el);
  });

  document.addEventListener("keydown", async (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (state.sidebarCollapsed) setSidebarCollapsed(false);
      document.getElementById("search-input")?.focus();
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
      requestAnimationFrame(() => document.getElementById("inchat-search-input")?.focus());
      return;
    }
    if (state.lightbox.open) {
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
    }
    if (ev.key === "Escape") {
      if (await handleEscapeKey()) {
        ev.preventDefault();
        return;
      }
    }
    const el = ev.target as HTMLElement | null;
    if (el?.id === "composer-input" && ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      await sendCurrentMessage();
    } else if (el?.id === "new-chat-query-input" && ev.key === "Enter") {
      ev.preventDefault();
      await handleSubmitNewChat();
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
