import { ICONS } from "../icons";
import {
  reconcileChatMessages,
  renderChatHeaderHtml,
  renderComposerHtml,
  renderSlashPopupHtml,
  renderTypingDockHtml,
  resetMessageReconciler,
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
  compactFrontendMemory,
  filteredConversations,
  scheduleRender,
  setRegionHtml,
  state,
} from "../state";
import type { RenderFlags } from "../types";
import { escapeHtml } from "../utils";
import { loadOlderHistory } from "./conversations";
import {
  getPrependAnchorHeight,
  noteUserScrollUpIntent,
  pinMessagesToBottomNow,
  renderRegionPreservingFocus,
  scrollMessagesToBottom,
  setPrependAnchorHeight,
  syncObservedScrollTop,
  syncScrollFabInPlace,
  syncSidebarCollapsedInPlace,
} from "./dom";
import { syncLightboxImageDimensions } from "./lightbox";
import { stageAttachment } from "./messages";
import {
  consumeConversationListSwitch,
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
            <div id="region-toast"></div>
            <div class="messages-scroll" id="messages-scroll"></div>
            <div class="typing-dock" id="region-typing-dock"></div>
            <button id="scroll-bottom-fab" class="scroll-bottom-fab" title="Xuống tin mới nhất" data-action="scroll-bottom">
              <span class="scroll-fab-badge is-empty" id="scroll-fab-badge"></span>
              ${ICONS.arrowDown}
            </button>
          </div>
          <footer class="composer-wrap" id="region-composer-wrap" style="display:none;">
            <div id="region-media-drawer"></div>
            <div id="region-slash-popup"></div>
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
  `;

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
  let stickRaf: number | null = null;
  const scheduleStickBottom = () => {
    if (!scroller || !state.stickToBottom || getPrependAnchorHeight() !== null) return;
    if (stickRaf !== null) return;
    stickRaf = requestAnimationFrame(() => {
      stickRaf = null;
      if (state.stickToBottom && getPrependAnchorHeight() === null) {
        pinMessagesToBottomNow(scroller);
      }
    });
  };

  scroller?.addEventListener(
    "wheel",
    (ev) => {
      if (ev.deltaY < 0) noteUserScrollUpIntent();
    },
    { passive: true }
  );

  // Re-stick to bottom when async images/videos load or container shrinks (pinned banner, composer, drawer)
  scroller?.addEventListener(
    "load",
    (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === "IMG" || target.tagName === "VIDEO")) {
        scheduleStickBottom();
      }
    },
    true
  );
  scroller?.addEventListener(
    "loadedmetadata",
    () => {
      scheduleStickBottom();
    },
    true
  );
  if (scroller && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      scheduleStickBottom();
    });
    ro.observe(scroller);
  }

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
        syncObservedScrollTop(scroller);
        if (scroller.scrollTop < 48 && state.selectedConvId) {
          loadOlderHistory();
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
    if (file) await stageAttachment(file);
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
    syncSidebarCollapsedInPlace(state.sidebarCollapsed, false);
  }

  if (flags.convHeader) {
    syncFilterPillsInPlace(document.getElementById("region-filter-pills"));
  }

  if (flags.convList) {
    const convListEl = document.getElementById("conv-list");
    const filterSwitched = consumeConversationListSwitch();
    if (convListEl) {
      const prevTop = filterSwitched ? 0 : convListEl.scrollTop;
      const filtered = filteredConversations();
      if (setRegionHtml("convList", convListEl, renderConversationListHtml(filtered))) {
        convListEl.scrollTop = prevTop;
        if (filterSwitched) {
          triggerTransientClass(convListEl, "conv-list-enter", 170);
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

  if (flags.chatMessages && !state.bgSuspendedDom) {
    const msgEl = document.getElementById("messages-scroll");
    if (msgEl) {
      const prevScrollTop = msgEl.scrollTop;
      const distBefore = msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight;
      const wasNearBottom = distBefore < 110;
      const stageSwitched = consumeStageSwitch();
      const enterMsgIds = consumeMessageEnters();
      const prependHeight = getPrependAnchorHeight();
      const shouldStick =
        prependHeight === null && (Boolean(flags.scrollToBottom) || state.stickToBottom || wasNearBottom);

      // Anchor first visible row before in-place patches so edits above viewport never jump scroll
      let anchorRowId = "";
      let anchorBeforeTop = 0;
      if (!shouldStick && !stageSwitched && prependHeight === null) {
        const containerTop = msgEl.getBoundingClientRect().top;
        const rows = msgEl.querySelectorAll<HTMLElement>(".msg-group-row[data-msg-id]");
        let lo = 0;
        let hi = rows.length - 1;
        let hitIdx = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const rect = rows[mid].getBoundingClientRect();
          if (rect.bottom > containerTop) {
            hitIdx = mid;
            anchorBeforeTop = rect.top;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        if (hitIdx !== -1) {
          anchorRowId = rows[hitIdx].id;
        }
      }

      const res = reconcileChatMessages(msgEl, activeConv, {
        forceFull: stageSwitched || prependHeight !== null,
        onAnimate: triggerTransientClass,
        enterMsgIds,
      });

      if (res.mode === "full") {
        if (prependHeight !== null) {
          const delta = msgEl.scrollHeight - prependHeight;
          msgEl.scrollTop = Math.max(0, prevScrollTop + delta);
          state.stickToBottom = false;
          setPrependAnchorHeight(null);
        } else if (shouldStick) {
          pinMessagesToBottomNow(msgEl);
        } else {
          msgEl.scrollTop = prevScrollTop;
        }
        if (stageSwitched) {
          triggerTransientClass(msgEl, "chat-stage-enter", 190);
        }
      } else if (res.mode === "append") {
        if (shouldStick || res.appendedSelf) {
          pinMessagesToBottomNow(msgEl);
        } else {
          msgEl.scrollTop = prevScrollTop;
          if (res.appendedIncomingCount > 0) {
            state.scrollFabUnreadCount += res.appendedIncomingCount;
            state.showScrollFab = true;
            syncScrollFabInPlace(true);
          }
        }
      } else if (res.mode === "patch") {
        if (shouldStick) {
          pinMessagesToBottomNow(msgEl);
        } else if (anchorRowId) {
          const anchorAfter = document.getElementById(anchorRowId);
          if (anchorAfter) {
            const deltaY = anchorAfter.getBoundingClientRect().top - anchorBeforeTop;
            if (Math.abs(deltaY) > 0.5) {
              msgEl.scrollTop = Math.max(0, prevScrollTop + deltaY);
            }
          } else {
            msgEl.scrollTop = prevScrollTop;
          }
        } else {
          msgEl.scrollTop = prevScrollTop;
        }
      } else if (flags.scrollToBottom || state.stickToBottom) {
        pinMessagesToBottomNow(msgEl);
      }
    }
  } else if (flags.scrollToBottom) {
    scrollMessagesToBottom(false);
  }

  const wrapEl = document.getElementById("region-composer-wrap");
  if (wrapEl) wrapEl.style.display = activeConv ? "flex" : "none";

  if (flags.slashPopup || flags.composer) {
    const slashEl = document.getElementById("region-slash-popup");
    if (slashEl) {
      if (activeConv) {
        setRegionHtml("slashPopup", slashEl, renderSlashPopupHtml(activeConv));
      } else {
        clearRegionHtml("slashPopup", slashEl);
      }
    }
  }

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
    const wasOpen = Boolean(bodyEl?.classList.contains("with-info-drawer"));
    if (infoDrawerCloseTimer !== null) {
      window.clearTimeout(infoDrawerCloseTimer);
      infoDrawerCloseTimer = null;
    }
    if (bodyEl && wasOpen !== show) {
      bodyEl.classList.remove("info-drawer-opening", "info-drawer-closing");
      bodyEl.classList.toggle("with-info-drawer", show);
      bodyEl.classList.add(show ? "info-drawer-opening" : "info-drawer-closing");
    }
    if (infoInner) {
      if (show) {
        setRegionHtml("infoDrawer", infoInner, renderInfoDrawerHtml(activeConv));
        if (wasOpen !== show) {
          infoDrawerCloseTimer = window.setTimeout(() => {
            infoDrawerCloseTimer = null;
            bodyEl?.classList.remove("info-drawer-opening");
          }, 135);
        }
      } else {
        infoDrawerCloseTimer = window.setTimeout(() => {
          infoDrawerCloseTimer = null;
          bodyEl?.classList.remove("info-drawer-opening", "info-drawer-closing");
          if (!state.infoDrawerOpen || !activeConversation()) {
            clearRegionHtml("infoDrawer", document.getElementById("region-info-drawer-inner"));
          }
        }, 135);
      }
    }
  }

  if (flags.contextMenu) {
    setRegionHtml("contextMenu", document.getElementById("region-context-menu"), renderContextMenuHtml());
  }

  if (flags.lightbox) {
    const lbEl = document.getElementById("region-lightbox");
    if (setRegionHtml("lightbox", lbEl, renderLightboxHtml())) {
      syncLightboxImageDimensions();
    }
  }

  if (flags.toast) {
    const toastWrap = document.getElementById("region-toast");
    if (!state.toast) {
      clearRegionHtml("toast", toastWrap);
    } else if (state.toastLeaving) {
      const existingToast = toastWrap?.firstElementChild as HTMLElement | null;
      if (existingToast && existingToast.classList.contains("toast")) {
        existingToast.classList.add("toast-leaving");
      } else {
        clearRegionHtml("toast", toastWrap);
      }
    } else {
      const isBotToast = state.toastKind === "bot";
      const tone = isBotToast ? "bot" : inferToastTone(state.toast);
      const leadHtml = isBotToast
        ? `<span class="toast-bot-badge" aria-hidden="true">${ICONS.telegramMark}</span>`
        : `<span class="toast-dot" aria-hidden="true"></span>`;
      const toastHtml = `
        <div class="toast tone-${tone}" data-toast-seq="${state.toastSeq}" role="status" aria-live="polite">
          ${leadHtml}
          <span class="toast-text">${escapeHtml(state.toast)}</span>
          <button class="toast-close" title="Đóng" aria-label="Đóng thông báo" data-action="dismiss-toast">${ICONS.close}</button>
        </div>
      `;
      setRegionHtml("toast", toastWrap, toastHtml);
    }
  }
}

export function suspendDomForBackground(trayHidden: boolean) {
  document.documentElement.classList.add("app-backgrounded");
  document.querySelectorAll<HTMLMediaElement>("video, audio").forEach((m) => {
    try {
      m.pause();
    } catch {}
  });
  compactFrontendMemory(trayHidden);
  clearRegionHtml("mediaDrawer", document.getElementById("region-media-drawer"));
  clearRegionHtml("contextMenu", document.getElementById("region-context-menu"));
  if (trayHidden) {
    state.bgSuspendedDom = true;
    const msgEl = document.getElementById("messages-scroll");
    if (msgEl) {
      resetMessageReconciler();
      msgEl.innerHTML = "";
    }
    if (!state.infoDrawerOpen) {
      clearRegionHtml("infoDrawer", document.getElementById("region-info-drawer-inner"));
    }
  }
}

export function resumeDomFromBackground() {
  document.documentElement.classList.remove("app-backgrounded");
  const wasSuspended = state.bgSuspendedDom;
  state.bgSuspendedDom = false;
  scheduleRender({
    header: true,
    convHeader: true,
    convList: true,
    chatHeader: true,
    chatMessages: true,
    composer: true,
    scrollToBottom: wasSuspended && state.stickToBottom,
  });
}
