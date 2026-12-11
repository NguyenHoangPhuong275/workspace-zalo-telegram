import { bridgeCall, openExternalUrl, stageUploadFile, telegramApi } from "../api";
import { canonicalReactionEmoji } from "../emoji";
import {
  getActiveReplyKeyboard,
  patchSingleMessageReactionInPlace,
  registerMessageIdRename,
  syncComposerControls,
} from "../render/chat";
import { soundEngine } from "../sound";
import {
  activeConversation,
  activeTelegramAccountId,
  appendMessageLocal,
  conversationById,
  scheduleRender,
  showToast,
  state,
  upsertConversationLocal,
} from "../state";
import type { ChatMessage, Conversation, QuickReplyItem } from "../types";
import { cleanErrorMessage, isBenignError, isTemporaryMessageId, parseTelegramDeepLink } from "../utils";
import {
  focusComposerWithValue,
  focusElementNoScroll,
  jumpToMessage,
  toggleReplyKeyboardInPlace,
} from "./dom";
import { cancelMediaSearchTimers, ensureLibraryRequested } from "./media";
import { markConversationReadNow } from "./conversations";
import { markMessageEnter, triggerTransientClass } from "./motion";

let inlineBtnTimer: number | null = null;
let lastSentTypingAt = 0;
let lastSentTypingConvId = "";
let sendingQuickText = false;
let pendingQuickReplyOp = false;
const pendingReactions = new Set<string>();
const pendingMsgOps = new Set<string>();

function clearInlineBtnDomShimmer() {
  const loadingBtns = document.querySelectorAll<HTMLElement>(".tg-inline-btn.is-loading");
  for (let i = 0; i < loadingBtns.length; i++) {
    loadingBtns[i].classList.remove("is-loading");
  }
}

function setPendingInlineButtonInPlace(
  key: string,
  msgId: string,
  rowIdx: number,
  colIdx: number,
  btnEl?: HTMLElement | null
) {
  clearInlineBtnDomShimmer();
  state.pendingInlineBtnKey = key;
  const targetBtn =
    btnEl?.closest<HTMLElement>(".tg-inline-btn") ||
    document.querySelector<HTMLElement>(
      `#msg-row-${CSS.escape(msgId)} .tg-inline-btn[data-row="${rowIdx}"][data-col="${colIdx}"]`
    );
  if (targetBtn) {
    targetBtn.classList.add("is-loading");
  }
}

export function clearPendingInlineButton(onlyMsgId?: string) {
  if (onlyMsgId && state.pendingInlineBtnKey && !state.pendingInlineBtnKey.startsWith(`${onlyMsgId}:`)) {
    return;
  }
  if (inlineBtnTimer !== null) {
    window.clearTimeout(inlineBtnTimer);
    inlineBtnTimer = null;
  }
  state.pendingInlineBtnKey = null;
  clearInlineBtnDomShimmer();
}

export function resetTypingThrottle() {
  lastSentTypingAt = 0;
  lastSentTypingConvId = "";
}

export function notifyComposerTyping(rawValue: string) {
  const conv = activeConversation();
  if (!conv) return;
  const now = Date.now();
  if (!rawValue.trim()) return;
  if (conv.id === lastSentTypingConvId && now - lastSentTypingAt <= 4000) return;
  lastSentTypingAt = now;
  lastSentTypingConvId = conv.id;
  if (conv.platform === "telegram") {
    telegramApi.sendTyping(conv.accountId, conv.peerId).catch(() => {});
  } else if (conv.platform === "zalo") {
    bridgeCall("zalo_send_typing", { convId: conv.id }).catch(() => {});
  }
}

export async function sendQuickText(text: string) {
  const conv = activeConversation();
  const trimmed = text.trim();
  if (!conv || !trimmed || sendingQuickText) return;
  sendingQuickText = true;
  try {
    if (conv.platform === "telegram") {
      await telegramApi.sendMessage({
        accountId: conv.accountId,
        peerId: conv.peerId,
        text: trimmed,
        replyToId: null,
        mediaKey: null,
        filename: null,
        mimeType: null,
      });
    } else {
      const res = await bridgeCall<{
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string;
      }>("send_message", { convId: conv.id, text: trimmed });
      if (res.message) {
        if (res.replaceLocalId) registerMessageIdRename(res.replaceLocalId, res.message.id);
        const appRes = appendMessageLocal(res.message, res.replaceLocalId);
        if (appRes.replacedId) registerMessageIdRename(appRes.replacedId, res.message.id);
        if (appRes.isNew) markMessageEnter(res.message.id);
      }
      if (res.conversation) upsertConversationLocal(res.conversation);
      scheduleRender({ convList: true, chatMessages: true, scrollToBottom: true });
    }
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Gửi lệnh thất bại: ${cleanErrorMessage(err)}`);
    }
  } finally {
    sendingQuickText = false;
  }
}

export function handleTelegramLinkOrUrl(url: string) {
  const trimmed = String(url || "").trim();
  if (!trimmed) return;
  const tgDeep = parseTelegramDeepLink(trimmed);
  const tgAccId = activeTelegramAccountId();
  if (tgDeep && tgAccId) {
    showToast(`Đang mở @${tgDeep.username}...`);
    telegramApi.resolveUsername(tgAccId, tgDeep.username, tgDeep.startParam).catch((err) => {
      if (!isBenignError(err)) {
        showToast(`Không mở được @${tgDeep.username}: ${cleanErrorMessage(err)}`);
      }
    });
    return;
  }
  openExternalUrl(trimmed).catch((err) => {
    if (!isBenignError(err)) {
      showToast(`Không mở được liên kết: ${cleanErrorMessage(err)}`);
    }
  });
}

export async function handleClickInlineButton(
  msgId: string,
  rowIdx: number,
  colIdx: number,
  btnEl?: HTMLElement | null
) {
  const conv = activeConversation();
  if (!conv || conv.platform !== "telegram") return;
  const msgs = state.messagesByConv[conv.id] || [];
  const msg = msgs.find((m) => m.id === msgId);
  const inlineRows = msg?.inlineButtons || msg?.inlineKeyboard;
  const btn = inlineRows?.[rowIdx]?.[colIdx];
  if (!btn || btn.type === "disabled") return;

  if (btn.type === "url" || btn.type === "urlAuth") {
    soundEngine.play("click");
    if (btn.url) handleTelegramLinkOrUrl(btn.url);
    return;
  }

  if (btn.type === "copy" || btn.type === "copyText") {
    soundEngine.play("click");
    const val = btn.copyText || btn.text;
    navigator.clipboard?.writeText(val).then(
      () => showToast(`Đã sao chép: ${val.slice(0, 60)}`, { kind: "bot" }),
      () => showToast("Không thể sao chép.")
    );
    return;
  }

  if (btn.type === "switchBotInline" || btn.type === "switchInline" || btn.type === "switchInlineCurrent") {
    soundEngine.play("click");
    const handle = conv.username ? `@${conv.username} ` : "";
    const prefill = `${handle}${btn.query || ""}`;
    state.draftByConv[conv.id] = prefill;
    state.slashMenuDismissedDraft = null;
    scheduleRender({ composer: true, slashPopup: true });
    focusComposerWithValue(prefill);
    return;
  }

  if (btn.type === "userProfile") {
    soundEngine.play("click");
    if (btn.url) {
      handleTelegramLinkOrUrl(btn.url);
    } else if (btn.userId) {
      showToast(`ID người dùng Telegram: ${btn.userId}`, { kind: "bot" });
    }
    return;
  }

  if (
    btn.type === "callback" ||
    btn.type === "game" ||
    btn.type === "buy" ||
    btn.type === "webView" ||
    btn.type === "simpleWebView" ||
    btn.type === "webApp"
  ) {
    const key = `${msgId}:${rowIdx}:${colIdx}`;
    if (state.pendingInlineBtnKey === key) return;
    soundEngine.play("click");
    setPendingInlineButtonInPlace(key, msgId, rowIdx, colIdx, btnEl);
    if (inlineBtnTimer !== null) window.clearTimeout(inlineBtnTimer);
    inlineBtnTimer = window.setTimeout(() => {
      inlineBtnTimer = null;
      if (state.pendingInlineBtnKey === key) {
        clearPendingInlineButton();
      }
    }, 6000);
    try {
      const isWebView = btn.type === "webView" || btn.type === "simpleWebView" || btn.type === "webApp";
      await telegramApi.clickInlineButton({
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: msgId,
        buttonType: btn.type === "webApp" ? "webView" : btn.type,
        dataOrUrl: isWebView ? btn.url || "" : btn.data || "",
      });
    } catch (err) {
      clearPendingInlineButton();
      if (!isBenignError(err)) {
        showToast(`Thao tác nút thất bại: ${cleanErrorMessage(err)}`);
      }
    }
    return;
  }
}

export async function handleClickReplyKeyboard(rowIdx: number, colIdx: number) {
  const conv = activeConversation();
  if (!conv) return;
  const kb = getActiveReplyKeyboard(conv.id);
  const btn = kb?.rows?.[rowIdx]?.[colIdx];
  if (!btn) return;
  soundEngine.play("click");
  if (kb.singleUse || kb.oneTime) {
    state.replyKeyboardCollapsedByConv[conv.id] = true;
    if (!toggleReplyKeyboardInPlace(true)) {
      scheduleRender({ composer: true });
    }
  }
  if ((btn.type === "simpleWebView" || btn.type === "webApp") && btn.url && conv.platform === "telegram") {
    try {
      await telegramApi.clickInlineButton({
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: kb.sourceMsgId,
        buttonType: "simpleWebView",
        dataOrUrl: btn.url,
      });
    } catch (err) {
      if (!isBenignError(err)) {
        showToast(`Không mở được WebApp: ${cleanErrorMessage(err)}`);
      }
    }
    return;
  }
  await sendQuickText(btn.text);
}

export async function stageAttachment(file: File) {
  const convId = state.selectedConvId;
  if (!convId || !file || state.uploadingFile) return;
  if (file.size > 16 * 1024 * 1024) {
    showToast("Tệp vượt quá giới hạn 16 MB.");
    return;
  }
  state.uploadingFile = true;
  scheduleRender({ composer: true });
  try {
    const buf = await file.arrayBuffer();
    const safeName = file.name || `image_${Date.now()}.png`;
    const staged = await stageUploadFile(safeName, Array.from(new Uint8Array(buf)));
    const mimeType = file.type || "application/octet-stream";
    state.attachmentByConv[convId] = {
      ...staged,
      filename: safeName,
      mimeType,
      isImage: /^image\//i.test(mimeType) || /\.(png|jpe?g|webp|gif)$/i.test(safeName),
    };
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Không đính kèm được tệp: ${cleanErrorMessage(err)}`);
    }
  } finally {
    state.uploadingFile = false;
    scheduleRender({ composer: true });
  }
}

export async function sendCurrentMessage() {
  const conv = activeConversation();
  if (!conv || state.sendingMessage) return;
  const convId = conv.id;
  const text = (state.draftByConv[convId] || "").trim();
  const editing = state.editingMsgByConv[convId] || null;

  if (editing) {
    if (!text) {
      showToast("Nội dung chỉnh sửa không được để trống.");
      return;
    }
    state.editingMsgByConv[convId] = null;
    state.draftByConv[convId] = "";
    const taEdit = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (taEdit) {
      taEdit.value = "";
      syncComposerControls(taEdit);
    }
    scheduleRender({ composer: true });
    if (text === editing.text.trim()) {
      return;
    }
    try {
      await telegramApi.editMessage(conv.accountId, conv.peerId, editing.id, text);
    } catch (err) {
      if (!isBenignError(err)) {
        showToast(`Không sửa được tin nhắn: ${cleanErrorMessage(err)}`);
      }
    }
    return;
  }

  const attachment = state.attachmentByConv[convId] || null;
  const reply = state.replyByConv[convId] || null;
  if (!text && !attachment) return;
  if (conv.unreadCount > 0) {
    markConversationReadNow(conv);
  }

  const hadChrome = Boolean(reply || attachment);
  const hadDrawer = state.mediaDrawerOpen;
  state.sendingMessage = true;
  state.mediaDrawerOpen = false;
  state.slashMenuIndex = 0;
  state.slashMenuDismissedDraft = null;
  if (hadDrawer) cancelMediaSearchTimers();
  state.draftByConv[convId] = "";
  state.replyByConv[convId] = null;
  state.attachmentByConv[convId] = null;

  const sendBtn = document.getElementById("btn-send-msg");
  if (sendBtn) triggerTransientClass(sendBtn, "send-pulse", 220);

  const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  if (ta) {
    ta.value = "";
    syncComposerControls(ta);
  }
  scheduleRender({
    composer: hadChrome,
    slashPopup: true,
    mediaDrawer: hadDrawer,
  });

  let sentOk = false;
  try {
    if (conv.platform === "telegram") {
      await telegramApi.sendMessage({
        accountId: conv.accountId,
        peerId: conv.peerId,
        text,
        replyToId: reply?.id || null,
        mediaKey: attachment?.mediaKey || null,
        filename: attachment?.filename || null,
        mimeType: attachment?.mimeType || null,
      });
      sentOk = true;
      soundEngine.play(attachment ? "media" : "send");
    } else {
      const res = await bridgeCall<{
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string;
      }>("send_message", {
        convId,
        text,
        replyToId: reply?.id || null,
        filePath: attachment?.filePath || null,
        filename: attachment?.filename || null,
        previewUrl: attachment?.previewUrl || null,
      });
      sentOk = true;
      if (res.message) {
        if (res.replaceLocalId) registerMessageIdRename(res.replaceLocalId, res.message.id);
        const appRes = appendMessageLocal(res.message, res.replaceLocalId);
        if (appRes.replacedId) registerMessageIdRename(appRes.replacedId, res.message.id);
        if (appRes.isNew) markMessageEnter(res.message.id);
      }
      if (res.conversation) upsertConversationLocal(res.conversation);
      soundEngine.play(attachment ? "media" : "send");
      scheduleRender({ convList: true, chatMessages: true, scrollToBottom: true });
    }
  } catch (err) {
    state.draftByConv[convId] = text;
    if (reply) state.replyByConv[convId] = reply;
    if (attachment) state.attachmentByConv[convId] = attachment;
    if (state.selectedConvId === convId) {
      const taRestore = document.getElementById("composer-input") as HTMLTextAreaElement | null;
      if (taRestore) {
        taRestore.value = text;
        syncComposerControls(taRestore);
      }
    }
    scheduleRender({ composer: true });
    if (!isBenignError(err)) {
      showToast(`Gửi tin thất bại: ${cleanErrorMessage(err)}`);
    }
  } finally {
    state.sendingMessage = false;
    const taAfter = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (taAfter) syncComposerControls(taAfter);
    if (sentOk && state.selectedConvId === convId) {
      scheduleRender({ scrollToBottom: true });
    }
  }
}

export async function handleToggleReaction(
  msgId: string,
  cliMsgId: string,
  emoji: string,
  currentlySelf: boolean,
  sourceEl?: HTMLElement | null
) {
  const conv = activeConversation();
  if (!conv || !msgId || !emoji) return;
  if (isTemporaryMessageId(msgId)) return;

  const canon = canonicalReactionEmoji(emoji);
  const lockKey = `${conv.id}:${msgId}:${canon}`;
  if (pendingReactions.has(lockKey)) return;
  pendingReactions.add(lockKey);

  if (sourceEl) {
    triggerTransientClass(sourceEl, "reaction-pop", 190);
  }
  if (state.expandedReactionMsgId) {
    const prevExpandedId = state.expandedReactionMsgId;
    state.expandedReactionMsgId = null;
    if (!patchSingleMessageReactionInPlace(conv, prevExpandedId, triggerTransientClass)) {
      scheduleRender({ chatMessages: true });
    }
  }

  soundEngine.play(currentlySelf ? "reaction_remove" : "reaction_add");
  try {
    if (conv.platform === "telegram") {
      await bridgeCall("send_reaction", { convId: conv.id, msgId, emoji: canon, remove: currentlySelf });
      telegramApi
        .sendReaction({
          accountId: conv.accountId,
          peerId: conv.peerId,
          messageId: msgId,
          emoji: canon,
          remove: currentlySelf,
        })
        .catch((err) => {
          if (!isBenignError(err)) {
            showToast(`Không thả được cảm xúc: ${cleanErrorMessage(err)}`);
          }
        });
    } else {
      await bridgeCall("send_reaction", {
        convId: conv.id,
        msgId,
        cliMsgId,
        emoji: canon,
        remove: currentlySelf,
      });
    }
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Thả cảm xúc thất bại: ${cleanErrorMessage(err)}`);
    }
  } finally {
    window.setTimeout(() => pendingReactions.delete(lockKey), 240);
  }
}

export async function handleConfirmForward() {
  const fm = state.forwardModal;
  if (!fm.open || fm.selectedConvIds.length === 0 || fm.sending) return;
  const srcConv = conversationById(fm.sourceConvId);
  const srcMsg = (state.messagesByConv[fm.sourceConvId] || []).find((m) => m.id === fm.msgId);
  const textBody = fm.text || srcMsg?.text || "";
  const totalSelected = fm.selectedConvIds.length;
  state.forwardModal.sending = true;
  scheduleRender({ modal: true });

  let okCount = 0;
  let nativeTgForwardCount = 0;
  for (const targetId of fm.selectedConvIds) {
    const target = conversationById(targetId);
    if (!target) continue;
    try {
      if (
        srcConv?.platform === "telegram" &&
        target.platform === "telegram" &&
        srcConv.accountId === target.accountId &&
        !fm.msgId.includes(".")
      ) {
        await telegramApi.forwardMessages(srcConv.accountId, srcConv.peerId, target.peerId, [fm.msgId]);
        nativeTgForwardCount++;
      } else if (target.platform === "telegram") {
        if (!textBody) continue;
        await telegramApi.sendMessage({
          accountId: target.accountId,
          peerId: target.peerId,
          text: textBody,
          replyToId: null,
          mediaKey: null,
          filename: null,
          mimeType: null,
        });
      } else {
        if (!textBody) continue;
        await bridgeCall("zalo_forward_message", { targetConvId: target.id, text: textBody });
      }
      okCount++;
    } catch {}
  }

  state.forwardModal = {
    open: false,
    sourceConvId: "",
    msgId: "",
    text: "",
    search: "",
    selectedConvIds: [],
    sending: false,
  };
  scheduleRender({ modal: true });
  if (okCount === 0) {
    showToast("Không chuyển tiếp được tin nhắn.");
  } else if (!(totalSelected === 1 && nativeTgForwardCount === 1)) {
    showToast(`Đã chuyển tiếp tới ${okCount} hội thoại.`);
  }
}

export async function handleMessageAction(
  action: string,
  target: HTMLElement,
  ev: MouseEvent
): Promise<boolean> {
  switch (action) {
    case "send-msg":
      await sendCurrentMessage();
      return true;
    case "toggle-reaction":
      ev.stopPropagation();
      await handleToggleReaction(
        target.dataset.msgId || "",
        target.dataset.cliMsgId || "",
        target.dataset.emoji || "",
        target.dataset.isSelf === "1",
        target
      );
      return true;
    case "toggle-more-reactions": {
      ev.stopPropagation();
      const msgId = target.dataset.msgId || "";
      const prevExpanded = state.expandedReactionMsgId;
      state.expandedReactionMsgId = prevExpanded === msgId ? null : msgId;
      ensureLibraryRequested(activeTelegramAccountId(), false);
      const conv = activeConversation();
      const patchId = state.expandedReactionMsgId || prevExpanded || msgId;
      if (!conv || !patchId || !patchSingleMessageReactionInPlace(conv, patchId, triggerTransientClass)) {
        scheduleRender({ chatMessages: true });
      }
      return true;
    }
    case "start-reply":
      if (!state.selectedConvId) return true;
      state.replyByConv[state.selectedConvId] = {
        id: target.dataset.msgId || "",
        senderName: target.dataset.sender || "",
        text: target.dataset.text || "",
      };
      scheduleRender({ composer: true });
      requestAnimationFrame(() => focusElementNoScroll("composer-input"));
      return true;
    case "cancel-reply":
      if (!state.selectedConvId) return true;
      state.replyByConv[state.selectedConvId] = null;
      scheduleRender({ composer: true });
      return true;
    case "copy-msg":
      if (target.dataset.text) {
        navigator.clipboard?.writeText(target.dataset.text).then(
          () => showToast("Đã sao chép tin nhắn."),
          () => showToast("Không thể sao chép.")
        );
      }
      return true;
    case "jump-msg":
      if (target.dataset.msgId) jumpToMessage(target.dataset.msgId);
      return true;
    case "pick-file": {
      const fileInput = document.getElementById("composer-file-input") as HTMLInputElement | null;
      if (fileInput) {
        fileInput.value = "";
        fileInput.click();
      }
      return true;
    }
    case "clear-attachment":
      if (state.selectedConvId) {
        state.attachmentByConv[state.selectedConvId] = null;
        scheduleRender({ composer: true });
      }
      return true;
    case "open-url":
    case "open-tg-link":
      ev.preventDefault();
      if (target.dataset.url) handleTelegramLinkOrUrl(target.dataset.url);
      return true;
    case "open-tg-username": {
      ev.preventDefault();
      const handle = target.dataset.username || "";
      const tgAccId = activeTelegramAccountId();
      if (handle && tgAccId) {
        showToast(`Đang mở @${handle}...`);
        telegramApi.resolveUsername(tgAccId, handle).catch((err) => {
          if (!isBenignError(err)) {
            showToast(`Không mở được @${handle}: ${cleanErrorMessage(err)}`);
          }
        });
      }
      return true;
    }
    case "copy-code": {
      ev.stopPropagation();
      const val = target.dataset.copy || target.textContent || "";
      if (val) {
        navigator.clipboard?.writeText(val).then(
          () => showToast(`Đã sao chép: ${val.slice(0, 60)}`),
          () => showToast("Không thể sao chép.")
        );
      }
      return true;
    }
    case "reveal-spoiler":
      target.classList.toggle("revealed");
      return true;
    case "click-inline-btn": {
      ev.stopPropagation();
      const msgId = target.dataset.msgId || "";
      const rowIdx = Number(target.dataset.row || 0);
      const colIdx = Number(target.dataset.col || 0);
      if (msgId) await handleClickInlineButton(msgId, rowIdx, colIdx, target);
      return true;
    }
    case "click-reply-kb": {
      const rowIdx = Number(target.dataset.row || 0);
      const colIdx = Number(target.dataset.col || 0);
      await handleClickReplyKeyboard(rowIdx, colIdx);
      return true;
    }
    case "toggle-reply-kb": {
      if (!state.selectedConvId) return true;
      const nextCollapsed = !Boolean(state.replyKeyboardCollapsedByConv[state.selectedConvId]);
      state.replyKeyboardCollapsedByConv[state.selectedConvId] = nextCollapsed;
      if (!toggleReplyKeyboardInPlace(nextCollapsed)) {
        scheduleRender({ composer: true });
      }
      return true;
    }
    case "toggle-bot-menu": {
      const opening = !state.botMenuOpen;
      const hadDrawer = state.mediaDrawerOpen;
      state.botMenuOpen = opening;
      if (opening) {
        state.quickReplyOpen = false;
        state.quickReplyAdding = false;
        if (hadDrawer) {
          state.mediaDrawerOpen = false;
          cancelMediaSearchTimers();
        }
      }
      const conv = activeConversation();
      if (opening && conv?.platform === "telegram" && !conv.botInfo) {
        telegramApi.fetchBotInfo(conv.accountId, conv.peerId).catch(() => {});
      }
      scheduleRender({ composer: true, slashPopup: true, mediaDrawer: opening && hadDrawer });
      return true;
    }
    case "select-slash-cmd": {
      ev.preventDefault();
      const cmd = target.dataset.cmd || "";
      const convId = state.selectedConvId;
      state.slashMenuIndex = 0;
      state.slashMenuDismissedDraft = null;
      if (convId) {
        state.draftByConv[convId] = "";
        const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
        if (ta) {
          ta.value = "";
          syncComposerControls(ta);
        }
      }
      scheduleRender({ slashPopup: true });
      if (cmd) {
        soundEngine.play("send");
        await sendQuickText(cmd);
      }
      return true;
    }
    case "run-bot-command": {
      ev.preventDefault();
      const cmd = target.dataset.cmd || "";
      state.botMenuOpen = false;
      scheduleRender({ composer: true, slashPopup: true });
      if (cmd) await sendQuickText(cmd);
      return true;
    }
    case "open-bot-webapp": {
      const conv = activeConversation();
      const url = target.dataset.url || "";
      if (conv?.platform === "telegram" && url) {
        showToast("Đang mở ứng dụng Bot...");
        telegramApi.openBotMenuWebView(conv.accountId, conv.peerId, url).catch((err) => {
          if (!isBenignError(err)) {
            showToast(`Không mở được WebApp: ${cleanErrorMessage(err)}`);
          }
        });
      }
      return true;
    }
    case "start-bot": {
      const conv = activeConversation();
      if (conv?.platform === "telegram") {
        try {
          await telegramApi.startBot(conv.accountId, conv.peerId);
          showToast(`Đã gửi lệnh /start tới ${conv.title}.`);
        } catch (err) {
          if (!isBenignError(err)) {
            showToast(`Không khởi chạy được bot: ${cleanErrorMessage(err)}`);
          }
        }
      }
      return true;
    }
    case "close-bot-alert":
      state.botAlert = null;
      scheduleRender({ modal: true });
      return true;
    case "open-msg-menu": {
      ev.stopPropagation();
      const cid = target.dataset.convId || state.selectedConvId || "";
      const mid = target.dataset.msgId || "";
      if (!cid || !mid) return true;
      const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
      const prevReactPopId = state.expandedReactionMsgId;
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      state.expandedReactionMsgId = null;
      const convForPop = prevReactPopId ? activeConversation() : undefined;
      const patchedPop =
        Boolean(prevReactPopId && convForPop) &&
        patchSingleMessageReactionInPlace(convForPop!, prevReactPopId!, triggerTransientClass);
      const rect = target.getBoundingClientRect();
      state.contextMenu = {
        kind: "message",
        x: Math.max(8, rect.left - 140),
        y: rect.bottom + 6,
        convId: cid,
        msgId: mid,
      };
      scheduleRender({
        contextMenu: true,
        header: hadHeaderMenus,
        chatMessages: Boolean(prevReactPopId && !patchedPop),
      });
      return true;
    }
    case "start-edit-msg": {
      state.contextMenu = null;
      const conv = activeConversation();
      const mid = target.dataset.msgId || "";
      if (!conv || !mid) return true;
      const msg = (state.messagesByConv[conv.id] || []).find((m) => m.id === mid);
      if (!msg) return true;
      state.replyByConv[conv.id] = null;
      state.editingMsgByConv[conv.id] = { id: msg.id, text: msg.text || "" };
      state.draftByConv[conv.id] = msg.text || "";
      scheduleRender({ composer: true, contextMenu: true });
      focusComposerWithValue(msg.text || "");
      return true;
    }
    case "cancel-edit-msg":
      if (!state.selectedConvId) return true;
      state.editingMsgByConv[state.selectedConvId] = null;
      state.draftByConv[state.selectedConvId] = "";
      {
        const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
        if (ta) {
          ta.value = "";
          syncComposerControls(ta);
        }
      }
      scheduleRender({ composer: true });
      return true;
    case "pin-msg":
    case "unpin-msg": {
      state.contextMenu = null;
      const conv = activeConversation();
      const mid = target.dataset.msgId || "";
      const isUnpin = action === "unpin-msg";
      if (!conv || !mid) return true;
      const opKey = `${action}:${conv.id}:${mid}`;
      if (pendingMsgOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingMsgOps.add(opKey);
      scheduleRender({ contextMenu: true });
      try {
        if (conv.platform === "telegram") {
          await telegramApi.pinMessage(conv.accountId, conv.peerId, mid, isUnpin);
        } else {
          const existing = state.pinnedByConv[conv.id] || [];
          let next = existing;
          if (isUnpin) {
            next = existing.filter((p) => p.id !== mid);
          } else {
            const msg = (state.messagesByConv[conv.id] || []).find((m) => m.id === mid);
            if (msg) {
              next = [
                {
                  id: msg.id,
                  senderName: msg.isSelf ? "Bạn" : msg.senderName || conv.title,
                  text: msg.text || (msg.mediaType ? `[${msg.mediaType}]` : ""),
                  timestamp: msg.timestamp,
                },
                ...existing.filter((p) => p.id !== mid),
              ];
            }
          }
          await bridgeCall("conv_set_pinned_messages", { convId: conv.id, messages: next });
          showToast(isUnpin ? "Đã bỏ ghim tin nhắn." : "Đã ghim tin nhắn.");
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Không thể ${isUnpin ? "bỏ ghim" : "ghim"} tin nhắn: ${cleanErrorMessage(err)}`);
        }
      } finally {
        window.setTimeout(() => pendingMsgOps.delete(opKey), 300);
      }
      return true;
    }
    case "delete-msg": {
      state.contextMenu = null;
      const conv = activeConversation();
      const mid = target.dataset.msgId || "";
      const cliId = target.dataset.cliMsgId || "";
      const senderId = target.dataset.senderId || "";
      const forAll = target.dataset.forAll === "1";
      if (!conv || !mid) return true;
      const opKey = `delete:${conv.id}:${mid}`;
      if (pendingMsgOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingMsgOps.add(opKey);
      scheduleRender({ contextMenu: true });
      try {
        if (conv.platform === "telegram") {
          await telegramApi.deleteMessages(conv.accountId, conv.peerId, [mid], forAll);
        } else {
          await bridgeCall("zalo_undo_or_delete", {
            convId: conv.id,
            msgId: mid,
            cliMsgId: cliId,
            uidFrom: senderId,
            recall: forAll,
          });
          showToast(forAll ? "Đã thu hồi tin nhắn Zalo." : "Đã xóa tin nhắn phía bạn.");
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Xóa tin nhắn thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        window.setTimeout(() => pendingMsgOps.delete(opKey), 300);
      }
      return true;
    }
    case "open-forward": {
      const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const mid = target.dataset.msgId || "";
      const msg = (state.messagesByConv[cid] || []).find((m) => m.id === mid);
      if (!cid || !mid || !msg) return true;
      state.forwardModal = {
        open: true,
        sourceConvId: cid,
        msgId: mid,
        text: msg.text || (msg.mediaType ? `[${msg.mediaType}]` : ""),
        search: "",
        selectedConvIds: [],
        sending: false,
      };
      scheduleRender({ modal: true, contextMenu: true, header: hadHeaderMenus });
      requestAnimationFrame(() => focusElementNoScroll("forward-search-input"));
      return true;
    }
    case "close-forward":
      state.forwardModal.open = false;
      scheduleRender({ modal: true });
      return true;
    case "toggle-forward-target": {
      const cid = target.dataset.convId || "";
      if (!cid) return true;
      const list = state.forwardModal.selectedConvIds;
      const idx = list.indexOf(cid);
      if (idx === -1) list.push(cid);
      else list.splice(idx, 1);
      scheduleRender({ modal: true });
      return true;
    }
    case "confirm-forward":
      await handleConfirmForward();
      return true;
    case "toggle-quick-reply": {
      const opening = !state.quickReplyOpen;
      const hadDrawer = state.mediaDrawerOpen;
      state.quickReplyOpen = opening;
      state.quickReplyAdding = false;
      state.botMenuOpen = false;
      if (opening && hadDrawer) {
        state.mediaDrawerOpen = false;
        cancelMediaSearchTimers();
      }
      scheduleRender({ composer: true, mediaDrawer: opening && hadDrawer });
      return true;
    }
    case "toggle-add-quick-reply":
      state.quickReplyAdding = !state.quickReplyAdding;
      scheduleRender({ composer: true });
      if (state.quickReplyAdding) {
        requestAnimationFrame(() => focusElementNoScroll("qr-shortcut-input"));
      }
      return true;
    case "save-quick-reply": {
      if (pendingQuickReplyOp) return true;
      const scEl = document.getElementById("qr-shortcut-input") as HTMLInputElement | null;
      const txEl = document.getElementById("qr-text-input") as HTMLTextAreaElement | null;
      const shortcut = (scEl?.value || "").trim();
      const text = (txEl?.value || "").trim();
      if (!text) {
        showToast("Vui lòng nhập nội dung tin nhắn mẫu.");
        return true;
      }
      pendingQuickReplyOp = true;
      try {
        const res = await bridgeCall<{ quickReplies: QuickReplyItem[] }>("quick_replies_save", {
          shortcut,
          text,
        });
        state.quickReplies = res.quickReplies || [];
        state.quickReplyAdding = false;
        scheduleRender({ composer: true });
        showToast("Đã lưu mẫu tin nhắn nhanh.");
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Lưu mẫu thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        pendingQuickReplyOp = false;
      }
      return true;
    }
    case "use-quick-reply": {
      const qrId = target.dataset.qrId || "";
      const item = state.quickReplies.find((q) => q.id === qrId);
      const convId = state.selectedConvId;
      if (!item || !convId) return true;
      state.quickReplyOpen = false;
      const prev = state.draftByConv[convId] || "";
      const next = prev ? `${prev}\n${item.text}` : item.text;
      state.draftByConv[convId] = next;
      scheduleRender({ composer: true });
      focusComposerWithValue(next);
      return true;
    }
    case "delete-quick-reply": {
      if (pendingQuickReplyOp) return true;
      const qrId = target.dataset.qrId || "";
      if (!qrId) return true;
      pendingQuickReplyOp = true;
      try {
        const res = await bridgeCall<{ quickReplies: QuickReplyItem[] }>("quick_replies_delete", { id: qrId });
        state.quickReplies = res.quickReplies || [];
        scheduleRender({ composer: true });
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Không xóa được mẫu: ${cleanErrorMessage(err)}`);
        }
      } finally {
        pendingQuickReplyOp = false;
      }
      return true;
    }
    default:
      return false;
  }
}
