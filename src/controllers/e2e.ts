import { desktopApi, getE2eAction } from "../api";
import { ALL_REGIONS, applyAppTheme, scheduleRender, showToast, state } from "../state";
import type { AppTheme } from "../types";
import { isImageMedia } from "../utils";
import { openAddAccountModal, startTelegramQr } from "./accounts";
import { fetchChatInfo, selectConversation } from "./conversations";
import { patchTypingInPlace } from "./dom";
import { openLightbox } from "./lightbox";
import { openMediaDrawer, triggerGifSearch } from "./media";

export async function runE2eActionIfRequested() {
  try {
    const e2e = await getE2eAction();
    if (!e2e) return;

    if (e2e === "open_account_dropdown") {
      state.accountMenuOpen = true;
      scheduleRender({ header: true });
    } else if (e2e === "open_tg_modal") {
      openAddAccountModal("telegram");
    } else if (e2e === "open_tg_direct_qr") {
      openAddAccountModal("telegram");
      await startTelegramQr();
    } else if (
      e2e === "select_first_tg_conv" ||
      e2e === "open_tg_sticker_drawer" ||
      e2e === "open_tg_gif_drawer"
    ) {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Rex") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        if (e2e === "open_tg_sticker_drawer") {
          window.setTimeout(() => openMediaDrawer("sticker"), 5500);
        } else if (e2e === "open_tg_gif_drawer") {
          window.setTimeout(() => {
            openMediaDrawer("gif");
            triggerGifSearch("cat");
          }, 5500);
        }
      }
    } else if (e2e === "select_first_bot_conv") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("Fujisan")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("HMAI")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot);
      if (target) await selectConversation(target.id);
    } else if (e2e.startsWith("select_peer:")) {
      const targetPeer = e2e.slice("select_peer:".length).trim();
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target = state.conversations.find(
        (c) => c.platform === "telegram" && c.peerId === targetPeer
      );
      if (target) await selectConversation(target.id);
    } else if (e2e === "open_bot_menu") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("Fujisan")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.botMenuOpen = true;
          scheduleRender({ composer: true });
        }, 7000);
      }
    } else if (e2e === "verify_features_info") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.threadType === "group");
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.infoDrawerOpen = true;
          state.infoDrawerTab = "members";
          fetchChatInfo(target);
          scheduleRender({ chatHeader: true, infoDrawer: true });
        }, 4500);
      }
    } else if (e2e === "verify_features_quick") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.inChatSearchOpen = true;
          state.quickReplyOpen = true;
          scheduleRender({ chatHeader: true, composer: true });
        }, 4500);
      }
    } else if (e2e === "verify_lightbox_hd") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.threadType === "group");
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          const msgs = state.messagesByConv[target.id] || [];
          const photoMsg =
            [...msgs].reverse().find((m) => m.mediaUrl && m.mediaType !== "Sticker" && isImageMedia(m)) ||
            [...msgs].reverse().find((m) => m.mediaUrl && isImageMedia(m));
          if (photoMsg?.mediaUrl) {
            openLightbox(photoMsg.fullMediaUrl || photoMsg.mediaUrl, target.id, photoMsg.id);
          }
        }, 4200);
      }
    } else if (e2e === "verify_typing_sound") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.soundMenuOpen = true;
          state.typingByConv[target.id] = [
            { senderId: "demo_1", senderName: "Gau Sama", actionType: "typing", expiresAt: Date.now() + 20000 },
          ];
          scheduleRender({ header: true });
          patchTypingInPlace(target.id);
        }, 3800);
      }
    } else if (
      e2e === "verify_redesign_obsidian" ||
      e2e === "verify_redesign_daylight" ||
      e2e === "verify_redesign_midnight"
    ) {
      const targetTheme: AppTheme =
        e2e === "verify_redesign_daylight"
          ? "daylight"
          : e2e === "verify_redesign_midnight"
            ? "midnight"
            : "obsidian";
      applyAppTheme(targetTheme, false);
      state.railView = "all";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false) ||
        state.conversations[0];
      if (target) {
        await selectConversation(target.id);
        if (e2e === "verify_redesign_obsidian") {
          window.setTimeout(() => {
            state.infoDrawerOpen = true;
            state.infoDrawerTab = "members";
            fetchChatInfo(target);
            state.typingByConv[target.id] = [
              { senderId: "demo_1", senderName: "Gau Sama", actionType: "typing", expiresAt: Date.now() + 25000 },
            ];
            scheduleRender({ chatHeader: true, infoDrawer: true });
            patchTypingInPlace(target.id);
          }, 4200);
        } else if (e2e === "verify_redesign_daylight") {
          window.setTimeout(() => {
            state.themeMenuOpen = true;
            scheduleRender({ header: true });
          }, 3800);
        }
      }
    } else if (e2e === "verify_toast_sidebar") {
      applyAppTheme("obsidian", false);
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          showToast("Đã đồng bộ hội thoại Telegram thành công.");
        }, 5600);
      }
    } else if (e2e === "verify_tray_toast") {
      applyAppTheme("obsidian", false);
      state.railView = "all";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const tgTarget =
        state.conversations.find((c) => c.platform === "telegram" && c.threadType === "group") ||
        state.conversations.find((c) => c.platform === "telegram");
      const zaloTarget = state.conversations.find((c) => c.platform === "zalo" && c.lastMessageAt > 0);
      if (tgTarget) await selectConversation(tgTarget.id);
      window.setTimeout(() => {
        desktopApi
          .triggerE2eDesktopToast({
            convId: tgTarget?.id || "e2e:tg",
            title: tgTarget?.title || "Qwanbai Zic Zac Shop",
            senderName: "Minh Khôi",
            preview: "Đã bán hết GPT Plus & Gmail 2FA, nhắn mình check đơn nha!",
            platform: "telegram",
          })
          .catch(() => {});
        if (zaloTarget) {
          desktopApi
            .triggerE2eDesktopToast({
              convId: zaloTarget.id,
              title: zaloTarget.title,
              senderName: zaloTarget.lastMessageSender || zaloTarget.title,
              preview: "Alo bạn check Zalo giúp mình lịch triển khai 14h chiều nhé.",
              platform: "zalo",
            })
            .catch(() => {});
        }
      }, 4200);
    } else if (e2e === "verify_redesign_empty") {
      applyAppTheme("obsidian", false);
      state.selectedConvId = null;
      scheduleRender(ALL_REGIONS);
    } else if (e2e === "select_first_zalo_conv") {
      state.railView = "zalo";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "zalo" && c.lastMessageAt > 0) ||
        state.conversations.find((c) => c.platform === "zalo");
      if (target) await selectConversation(target.id);
    }
  } catch {}
}
