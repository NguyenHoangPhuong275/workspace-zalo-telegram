import { ICONS } from "../icons";
import {
  renderChatHeaderHtml,
  renderComposerHtml,
  renderMessagesHtml,
  renderTypingDockHtml,
  syncComposerControls,
} from "../render/chat";
import { renderContextMenuHtml } from "../render/context-menu";
import {
  renderConversationListHtml,
  syncFilterPillsInPlace,
} from "../render/conversations";
import { renderHeaderBrandHtml, renderHeaderRightHtml, syncSpaceRailInPlace } from "../render/header";
import { renderInfoDrawerHtml } from "../render/info-drawer";
import { renderMediaDrawerHtml } from "../render/media-drawer";
import { renderLightboxHtml, renderModalHtml } from "../render/overlays";
import {
  activeConversation,
  clearRegionHtml,
  filteredConversations,
  pauseToastTimer,
  resumeToastTimer,
  scheduleRender,
  setRegionHtml,
  state,
} from "../state";
import type { RenderFlags } from "../types";
import { escapeHtml } from "../utils";
import { loadOlderHistoryForActiveConv } from "./conv-actions";
import {
  getPendingPrependAnchorHeight,
  renderRegionPreservingFocus,
  scrollMessagesToBottom,
  setPendingPrependAnchorHeight,
} from "./dom-helpers";
import { syncLightboxImageDims } from "./lightbox";
import { stageFileForActiveConv } from "./message-actions";
import {
  consumeConvColumnEnter,
  consumeConvListFilterSwitch,
  consumeInfoDrawerEnter,
  consumeMessageEnters,
  consumeStageSwitch,
  pulseChangedSpaceBadges,
  triggerTransientClass,
} from "./motion";

const CHAT_HEADER_FOCUS_IDS = ["inchat-search-input", "tag-input"] as const;
const COMPOSER_FOCUS_IDS = [
  "composer-input",
  "qr-filter-input",
  "qr-shortcut-input",
  "qr-text-input",
] as const;
const MEDIA_DRAWER_FOCUS_IDS = ["gif-search-input", "zalo-sticker-search-input"] as const;
const MODAL_FOCUS_IDS = [
  "forward-search-input",
  "new-chat-query-input",
  "input-account-label",
  "input-zalo-cookie",
  "input-zalo-imei",
] as const;

let infoDrawerCloseTimer: number | null = null;

function inferToastTone(msg: string): "success" | "error" | "warn" | "info" {
  const lower = msg.toLowerCase();
  if (
    lower.includes("thất bại") ||
    lower.includes("lỗi") ||
    lower.startsWith("không ")
  ) {
    return "error";
  }
  if (lower.includes("ngoại tuyến") || lower.includes("vui lòng") || lower.includes("cảnh báo")) {
    return "warn";
  }
  if (lower.startsWith("đã ") || lower.includes("thành công")) {
    return "success";
  }
  return "info";
}

export function mountAppShell() {
  const root = document.getElementById("app");
  if (!root) return;
  root.innerHTML = `
    <div class="hub-shell">
      <header class="app-header">
        <div class="header-left" id="region-header-brand"></div>
        <div class="header-right" id="region-header-right"></div>
      </header>
      <div class="hub-body" id="hub-body">
        <aside class="space-rail" id="region-rail"></aside>
        <section class="conv-column" id="conv-column">
          <div class="conv-column-inner">
            <div class="conv-header">
              <div class="conv-search-bar">
                <div class="conv-search-wrap">
                  <span class="search-icon">${ICONS.search}</span>
                  <input
                    id="search-input"
                    class="conv-search-input"
                    type="text"
                    placeholder="Tìm hội thoại, @username..."
                    autocomplete="off"
                    spellcheck="false"
                  />
                  <button
                    id="btn-clear-search"
                    class="search-clear-btn"
                    style="display:none;"
                    title="Xóa tìm kiếm"
                    data-action="clear-search"
                  >${ICONS.close}</button>
                </div>
                <button
                  class="icon-btn conv-compose-btn"
                  title="Cuộc trò chuyện mới (SĐT Zalo / @username Telegram)"
                  data-action="open-new-chat"
                >${ICONS.compose}</button>
              </div>
              <div class="filter-pills" id="region-filter-pills"></div>
            </div>
            <div class="conv-list" id="conv-list"></div>
          </div>
        </section>
        <main class="chat-pane" id="chat-pane">
          <header class="chat-header" id="region-chat-header" style="display:none;"></header>
          <div class="chat-stage">
            <div class="messages-scroll" id="messages-scroll"></div>
            <div class="typing-dock" id="region-typing-dock"></div>
            <button id="scroll-bottom-fab" class="scroll-bottom-fab" title="Xuống tin mới nhất" data-action="scroll-bottom">${ICONS.arrowDown}</button>
          </div>
          <footer class="composer-wrap" id="region-composer-wrap" style="display:none;">
            <div id="region-media-drawer"></div>
            <div id="region-composer" style="display:flex;flex-direction:column;gap:6px;"></div>
          </footer>
          <div class="chat-drop-overlay" id="chat-drop-overlay">
            <div class="chat-drop-card">
              ${ICONS.paperclip}
              <span>Thả ảnh hoặc tệp để gửi ngay</span>
            </div>
          </div>
        </main>
        <aside class="info-drawer" id="region-info-drawer">
          <div class="info-drawer-inner" id="region-info-drawer-inner"></div>
        </aside>
      </div>
    </div>
    <div id="region-context-menu"></div>
    <div id="region-modal"></div>
    <div id="region-lightbox"></div>
    <div id="region-toast"></div>
  `;

  const toastHost = document.getElementById("region-toast");
  toastHost?.addEventListener("mouseenter", pauseToastTimer);
  toastHost?.addEventListener("mouseleave", resumeToastTimer);

  // Passive, rAF-throttled scroll handlers to avoid layout thrashing on fast wheel/trackpad scroll
  const convList = document.getElementById("conv-list");
  let convScrollRaf: number | null = null;
  convList?.addEventListener(
    "scroll",
    () => {
      if (state.contextMenu) {
        state.contextMenu = null;
        scheduleRender({ contextMenu: true });
      }
      if (convScrollRaf !== null) return;
      convScrollRaf = requestAnimationFrame(() => {
        convScrollRaf = null;
        const nearBottom = convList.scrollHeight - convList.scrollTop - convList.clientHeight < 420;
        if (nearBottom && !state.searchQuery.trim() && state.convRenderLimit < state.conversations.length) {
          state.convRenderLimit += 120;
          scheduleRender({ convList: true });
        }
      });
    },
    { passive: true }
  );

  const scroller = document.getElementById("messages-scroll");
  let msgScrollRaf: number | null = null;
  scroller?.addEventListener(
    "scroll",
    () => {
      if (state.contextMenu) {
        state.contextMenu = null;
        scheduleRender({ contextMenu: true });
      }
      if (msgScrollRaf !== null) return;
      msgScrollRaf = requestAnimationFrame(() => {
        msgScrollRaf = null;
        const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        const shouldShow = dist > 220;
        if (shouldShow !== state.showScrollFab) {
          state.showScrollFab = shouldShow;
          document.getElementById("scroll-bottom-fab")?.classList.toggle("visible", shouldShow);
        }
        if (scroller.scrollTop < 48 && state.selectedConvId) {
          loadOlderHistoryForActiveConv();
        }
      });
    },
    { passive: true }
  );

  const chatPane = document.getElementById("chat-pane");
  let dragDepth = 0;
  const resetDropOverlay = () => {
    dragDepth = 0;
    document.getElementById("chat-drop-overlay")?.classList.remove("visible");
  };
  chatPane?.addEventListener("dragenter", (ev) => {
    if (!activeConversation() || !ev.dataTransfer?.types?.includes("Files")) return;
    ev.preventDefault();
    dragDepth++;
    document.getElementById("chat-drop-overlay")?.classList.add("visible");
  });
  chatPane?.addEventListener("dragover", (ev) => {
    if (!activeConversation() || !ev.dataTransfer?.types?.includes("Files")) return;
    ev.preventDefault();
  });
  chatPane?.addEventListener("dragleave", (ev) => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || ev.relatedTarget === null) resetDropOverlay();
  });
  chatPane?.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    resetDropOverlay();
    const file = ev.dataTransfer?.files?.[0];
    if (file) await stageFileForActiveConv(file);
  });
  window.addEventListener("dragend", resetDropOverlay);
  window.addEventListener("blur", resetDropOverlay);
}

export function flushRender(flags: RenderFlags) {
  const activeConv = activeConversation();

  if (flags.header) {
    setRegionHtml("headerBrand", document.getElementById("region-header-brand"), renderHeaderBrandHtml());
    setRegionHtml("headerRight", document.getElementById("region-header-right"), renderHeaderRightHtml());
    const railEl = document.getElementById("region-rail");
    if (syncSpaceRailInPlace(railEl)) {
      pulseChangedSpaceBadges(railEl);
    }
    consumeConvColumnEnter();
    document.getElementById("hub-body")?.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  }

  if (flags.convHeader) {
    syncFilterPillsInPlace(document.getElementById("region-filter-pills"));
  }

  if (flags.convList) {
    const convListEl = document.getElementById("conv-list");
    const filterSwitched = consumeConvListFilterSwitch();
    if (convListEl) {
      const prevTop = filterSwitched ? 0 : convListEl.scrollTop;
      const filtered = filteredConversations();
      if (setRegionHtml("convList", convListEl, renderConversationListHtml(filtered))) {
        convListEl.scrollTop = prevTop;
        if (filterSwitched) {
          triggerTransientClass(convListEl, "conv-list-enter", 240);
        }
      }
    }
  }

  if (flags.chatHeader) {
    setRegionHtml("typingDock", document.getElementById("region-typing-dock"), renderTypingDockHtml(activeConv));
    const headerEl = document.getElementById("region-chat-header");
    if (headerEl) {
      if (activeConv) {
        headerEl.style.display = "flex";
        renderRegionPreservingFocus(
          "chatHeader",
          headerEl,
          renderChatHeaderHtml(activeConv),
          CHAT_HEADER_FOCUS_IDS
        );
      } else {
        headerEl.style.display = "none";
        clearRegionHtml("chatHeader", headerEl);
      }
    }
  }

  if (flags.chatMessages) {
    const msgEl = document.getElementById("messages-scroll");
    if (msgEl) {
      const prevScrollTop = msgEl.scrollTop;
      const wasNearBottom = msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight < 100;
      const changed = setRegionHtml("chatMessages", msgEl, renderMessagesHtml(activeConv));
      const stageSwitched = consumeStageSwitch();
      const enterMsgIds = consumeMessageEnters();

      if (changed) {
        const prependHeight = getPendingPrependAnchorHeight();
        if (prependHeight !== null) {
          const delta = msgEl.scrollHeight - prependHeight;
          msgEl.scrollTop = Math.max(0, prevScrollTop + delta);
          setPendingPrependAnchorHeight(null);
        } else if (flags.scrollToBottom || wasNearBottom) {
          msgEl.scrollTop = msgEl.scrollHeight;
          state.showScrollFab = false;
          document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
        } else {
          msgEl.scrollTop = prevScrollTop;
        }

        if (stageSwitched) {
          triggerTransientClass(msgEl, "chat-stage-enter", 260);
        } else if (enterMsgIds.length > 0) {
          for (let i = 0; i < enterMsgIds.length; i++) {
            const row = document.getElementById(`msg-row-${enterMsgIds[i]}`);
            if (row) triggerTransientClass(row, "msg-enter", 300);
          }
        }
      } else if (flags.scrollToBottom) {
        msgEl.scrollTop = msgEl.scrollHeight;
        state.showScrollFab = false;
        document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
      }
    }
  } else if (flags.scrollToBottom) {
    scrollMessagesToBottom(false);
  }

  const wrapEl = document.getElementById("region-composer-wrap");
  if (wrapEl) wrapEl.style.display = activeConv ? "flex" : "none";

  if (flags.composer) {
    const compEl = document.getElementById("region-composer");
    if (compEl) {
      if (activeConv) {
        const prevQrShortcut = state.quickReplyAdding
          ? (document.getElementById("qr-shortcut-input") as HTMLInputElement | null)?.value ?? ""
          : "";
        const prevQrText = state.quickReplyAdding
          ? (document.getElementById("qr-text-input") as HTMLTextAreaElement | null)?.value ?? ""
          : "";
        renderRegionPreservingFocus(
          "composer",
          compEl,
          renderComposerHtml(activeConv),
          COMPOSER_FOCUS_IDS,
          () => {
            const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
            if (ta) syncComposerControls(ta);
            if (state.quickReplyAdding) {
              const sc = document.getElementById("qr-shortcut-input") as HTMLInputElement | null;
              if (sc && !sc.value && prevQrShortcut) sc.value = prevQrShortcut;
              const tx = document.getElementById("qr-text-input") as HTMLTextAreaElement | null;
              if (tx && !tx.value && prevQrText) tx.value = prevQrText;
            }
          }
        );
      } else {
        clearRegionHtml("composer", compEl);
      }
    }
  }

  if (flags.mediaDrawer) {
    renderRegionPreservingFocus(
      "mediaDrawer",
      document.getElementById("region-media-drawer"),
      renderMediaDrawerHtml(),
      MEDIA_DRAWER_FOCUS_IDS
    );
  }

  if (flags.modal) {
    renderRegionPreservingFocus(
      "modal",
      document.getElementById("region-modal"),
      renderModalHtml(),
      MODAL_FOCUS_IDS
    );
  }

  if (flags.infoDrawer) {
    const infoInner = document.getElementById("region-info-drawer-inner");
    const bodyEl = document.getElementById("hub-body");
    const show = Boolean(state.infoDrawerOpen && activeConv);
    consumeInfoDrawerEnter();
    if (infoDrawerCloseTimer !== null) {
      window.clearTimeout(infoDrawerCloseTimer);
      infoDrawerCloseTimer = null;
    }
    bodyEl?.classList.toggle("with-info-drawer", show);
    if (infoInner) {
      if (show) {
        setRegionHtml("infoDrawer", infoInner, renderInfoDrawerHtml(activeConv));
      } else {
        infoDrawerCloseTimer = window.setTimeout(() => {
          infoDrawerCloseTimer = null;
          if (!state.infoDrawerOpen || !activeConversation()) {
            clearRegionHtml("infoDrawer", document.getElementById("region-info-drawer-inner"));
          }
        }, 280);
      }
    }
  }

  if (flags.contextMenu) {
    setRegionHtml("contextMenu", document.getElementById("region-context-menu"), renderContextMenuHtml());
  }

  if (flags.lightbox) {
    const lbEl = document.getElementById("region-lightbox");
    if (setRegionHtml("lightbox", lbEl, renderLightboxHtml())) {
      syncLightboxImageDims();
    }
  }

  if (flags.toast) {
    const toastHtml = state.toast
      ? `
        <div class="toast tone-${inferToastTone(state.toast)}${state.toastLeaving ? " toast-leaving" : ""}" role="status" aria-live="polite">
          <span class="toast-dot" aria-hidden="true"></span>
          <span class="toast-text">${escapeHtml(state.toast)}</span>
          <button class="toast-close" title="Đóng" aria-label="Đóng thông báo" data-action="dismiss-toast">${ICONS.close}</button>
        </div>
      `
      : "";
    setRegionHtml("toast", document.getElementById("region-toast"), toastHtml);
  }
}
