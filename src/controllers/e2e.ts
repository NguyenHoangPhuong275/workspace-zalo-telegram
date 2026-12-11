import { bridgeCall, desktopApi, getE2eAction, telegramApi } from "../api";
import { patchSingleMessageReactionInPlace, syncComposerControls } from "../render/chat";
import {
  ALL_REGIONS,
  applyAppTheme,
  appendMessageLocal,
  scheduleRender,
  showToast,
  state,
  upsertConversationLocal,
} from "../state";
import type { AppTheme, Conversation } from "../types";
import { isImageMedia } from "../utils";
import { openAddAccountModal, setSidebarCollapsed, startTelegramQr } from "./accounts";
import { fetchChatInfo, selectConversation } from "./conversations";
import { patchTypingInPlace } from "./dom";
import { openLightbox } from "./lightbox";
import { openMediaDrawer, triggerGifSearch } from "./media";
import { handleToggleReaction } from "./messages";
import { markMessageEnter, triggerTransientClass } from "./motion";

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
          window.setTimeout(() => {
            desktopApi
              .triggerE2eDesktopToast({
                convId: zaloTarget.id,
                title: zaloTarget.title,
                senderName: zaloTarget.lastMessageSender || zaloTarget.title,
                preview: "Alo bạn check Zalo giúp mình lịch triển khai 14h chiều nhé.",
                platform: "zalo",
              })
              .catch(() => {});
          }, 650);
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
    } else if (e2e === "benchmark_fps") {
      applyAppTheme("obsidian", false);
      const target =
        state.conversations.find(
          (c) => (state.messagesByConv[c.id]?.length || 0) >= 20 && c.canSend !== false
        ) ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false) ||
        state.conversations[0];
      if (target) {
        await selectConversation(target.id);
      }
      window.setTimeout(async () => {
        const waitFrame = () => new Promise<number>((r) => requestAnimationFrame(r));
        const active = state.conversations.find((c) => c.id === state.selectedConvId);
        const scroller = document.getElementById("messages-scroll");
        const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
        const deltas: number[] = [];

        const calcStats = (arr: number[]) => {
          const s = [...arr].sort((a, b) => a - b);
          const sum = arr.reduce((acc, v) => acc + v, 0);
          const avg = arr.length > 0 ? sum / arr.length : 0;
          return {
            frames: arr.length,
            avgFps: avg > 0 ? Math.round((1000 / avg) * 10) / 10 : 0,
            avgMs: Math.round(avg * 100) / 100,
            p50Ms: Math.round((s[Math.floor(s.length * 0.5)] || 0) * 100) / 100,
            p95Ms: Math.round((s[Math.floor(s.length * 0.95)] || 0) * 100) / 100,
            maxMs: Math.round((s[s.length - 1] || 0) * 100) / 100,
            gt17: arr.filter((d) => d > 17.5).length,
            gt25: arr.filter((d) => d > 25).length,
          };
        };

        const deltasPhase1: number[] = [];
        const deltasPhase2: number[] = [];
        const deltasPhase3: number[] = [];
        const runInto = async (
          bucket: number[],
          steps: number,
          onStep: (stepIdx: number) => void
        ) => {
          let prevT = await waitFrame();
          for (let i = 0; i < steps; i++) {
            onStep(i);
            const curT = await waitFrame();
            const d = curT - prevT;
            deltas.push(d);
            bucket.push(d);
            prevT = curT;
          }
        };

        // Phase 1: Reaction popover + pill toggles on last message (30 frames)
        if (active) {
          const msgs = state.messagesByConv[active.id] || [];
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg) {
            await runInto(deltasPhase1, 30, (i) => {
              state.expandedReactionMsgId = i % 2 === 0 ? lastMsg.id : null;
              patchSingleMessageReactionInPlace(active, lastMsg.id, triggerTransientClass);
            });
            state.expandedReactionMsgId = null;
            patchSingleMessageReactionInPlace(active, lastMsg.id, triggerTransientClass);
          }
        }

        // Phase 2: Composer multiline resize + message append burst (24 frames)
        if (active && ta) {
          await runInto(deltasPhase2, 24, (i) => {
            if (i % 4 === 0) {
              const lines = "line\n".repeat((i % 5) + 1) + "fps test";
              ta.value = lines;
              syncComposerControls(ta);
            } else if (i % 6 === 3) {
              const synthId = `bench_local_${i}`;
              appendMessageLocal({
                id: synthId,
                convId: active.id,
                accountId: active.accountId,
                platform: active.platform,
                peerId: active.peerId,
                senderId: "self",
                senderName: "Bạn",
                text: `Benchmark frame ${i}`,
                timestamp: Date.now(),
                isSelf: true,
                status: "read",
                mediaType: null,
                mediaUrl: null,
                fullMediaUrl: null,
                replyToId: null,
                replyTo: null,
                reactions: [],
              });
              markMessageEnter(synthId);
              scheduleRender({ chatMessages: true, scrollToBottom: true });
            }
          });
          ta.value = "";
          syncComposerControls(ta);
        }

        // Phase 3: Smooth message scroll sweep + sidebar collapse/expand (48 frames)
        if (scroller) {
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          await runInto(deltasPhase3, 48, (i) => {
            const p = i < 24 ? i / 24 : 1 - (i - 24) / 24;
            scroller.scrollTop = Math.round(maxScroll * p);
            if (i === 12) setSidebarCollapsed(true);
            if (i === 36) setSidebarCollapsed(false);
          });
          scroller.scrollTop = scroller.scrollHeight;
        }

        const summary = {
          overall: calcStats(deltas),
          reactPopover: calcStats(deltasPhase1),
          composerSend: calcStats(deltasPhase2),
          scrollSidebar: calcStats(deltasPhase3),
        };
        const json = JSON.stringify(summary);
        document.title = `ZTChat BENCH_FPS:${json}`;
        const hud = document.createElement("div");
        hud.id = "bench-fps-hud";
        hud.style.cssText =
          "position:fixed;top:64px;right:24px;z-index:9999;padding:12px 16px;border-radius:10px;background:#0d131d;border:1px solid #2b9ae8;color:#eef2f8;font:12.5px/1.55 monospace;box-shadow:0 8px 24px rgba(0,0,0,0.45);white-space:pre;";
        hud.textContent =
          `BENCHMARK 60FPS+ VERIFICATION\n` +
          `Overall : ${summary.overall.avgFps} fps | avg ${summary.overall.avgMs}ms | p50 ${summary.overall.p50Ms}ms | p95 ${summary.overall.p95Ms}ms | max ${summary.overall.maxMs}ms | >17.5ms:${summary.overall.gt17}/${summary.overall.frames}\n` +
          `React   : ${summary.reactPopover.avgFps} fps | p50 ${summary.reactPopover.p50Ms}ms | p95 ${summary.reactPopover.p95Ms}ms | max ${summary.reactPopover.maxMs}ms\n` +
          `Composer: ${summary.composerSend.avgFps} fps | p50 ${summary.composerSend.p50Ms}ms | p95 ${summary.composerSend.p95Ms}ms | max ${summary.composerSend.maxMs}ms\n` +
          `Scroll  : ${summary.scrollSidebar.avgFps} fps | p50 ${summary.scrollSidebar.p50Ms}ms | p95 ${summary.scrollSidebar.p95Ms}ms | max ${summary.scrollSidebar.maxMs}ms`;
        document.body.appendChild(hud);
      }, 4500);
    } else if (e2e === "select_saved_messages" || e2e === "select_zalo_cloud") {
      const wantPlatform = e2e === "select_saved_messages" ? "telegram" : "zalo";
      state.railView = wantPlatform;
      scheduleRender({ header: true, convHeader: true, convList: true });
      let firedSearch = false;
      const trySelect = async (attempt: number) => {
        const acc = state.accounts.find((a) => a.platform === wantPlatform && a.externalUserId);
        const matchSelf = (c: (typeof state.conversations)[number]) =>
          c.platform === wantPlatform &&
          ((acc?.cloudPeerId && c.peerId === acc.cloudPeerId) ||
            (acc?.externalUserId && c.peerId === acc.externalUserId) ||
            (wantPlatform === "telegram"
              ? /^saved messages$/i.test(c.title)
              : /^(cloud của tôi|my documents|my cloud|truyền file)$/i.test(c.title)));
        const target = state.conversations.find(matchSelf);
        if (target && (acc?.status === "online" || attempt >= 18)) {
          await selectConversation(target.id);
          return;
        }
        if (wantPlatform === "telegram" && acc?.status === "online" && !target && !firedSearch) {
          firedSearch = true;
          try {
            const res = await bridgeCall<{ conversation: Conversation }>("upsert_conversation", {
              accountId: acc.id,
              platform: "telegram",
              peerId: acc.externalUserId,
              threadType: "user",
              title: "Saved Messages",
              canSend: true,
            });
            if (res.conversation) {
              upsertConversationLocal(res.conversation);
              await selectConversation(res.conversation.id);
              return;
            }
          } catch {}
          telegramApi.searchChats(acc.id, "Saved Messages").catch(() => {});
        }
        if (attempt < 24) {
          window.setTimeout(() => void trySelect(attempt + 1), 500);
        }
      };
      void trySelect(0);
    }
  } catch {}
}
