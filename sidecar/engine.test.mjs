import test from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import vm from "node:vm";
import { ThreadType, Reactions } from "zca-js";
import {
  RECALLED_TEXT,
  UnifiedStore,
  canonicalEmoji,
  errorMessage,
  normalizeEpochMs,
  sanitizeConversationPatch,
  setBoundedMapEntry,
  toNonNegNumber,
} from "./store.mjs";
import {
  imageMetadataGetter,
  parseImageDimensions,
  isZaloDeletePayload,
  extractZaloDeleteIds,
} from "./zalo-codec.mjs";
import { TelegramSyncController } from "./telegram.mjs";
import {
  ZaloAdapter,
  extractZaloMessagePayload,
  zaloIconToEmoji,
  emojiToZaloIcon,
} from "./zalo.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zalo-tg-sidecar-test-"));
}

test("UnifiedStore persists state and never exposes credentials in public account objects", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const pubZalo = store.upsertAccount({
      id: "zalo_1001",
      platform: "zalo",
      label: "Zalo Chính",
      displayName: "Nguyễn A",
      status: "online",
      credentials: { cookie: [{ name: "zpw_sek", value: "secret" }], imei: "imei-secret", userAgent: "UA" },
    });
    assert.equal(pubZalo.id, "zalo_1001");
    assert.equal("credentials" in pubZalo, false);

    const { message, conversation } = store.appendMessage(
      {
        id: "m1",
        accountId: "zalo_1001",
        platform: "zalo",
        peerId: "peer_42",
        threadType: "user",
        convTitle: "Khách hàng B",
        senderId: "peer_42",
        senderName: "Khách hàng B",
        isSelf: false,
        text: "Chào shop",
        timestamp: 1700000001000,
      },
      { incrementUnread: true }
    );
    assert.equal(message.text, "Chào shop");
    assert.equal(conversation.unreadCount, 1);

    store.setConversationTags(conversation.id, ["VIP", "Cần xử lý", "VIP"]);
    store.saveNow();

    const reloaded = new UnifiedStore(dir);
    const accs = reloaded.listPublicAccounts();
    assert.equal(accs.length, 1);
    assert.equal(accs[0].unreadTotal, 1);
    assert.equal(accs[0].status, "offline");
    const convs = reloaded.listConversations();
    assert.equal(convs.length, 1);
    assert.deepEqual(convs[0].tags, ["VIP", "Cần xử lý"]);
    assert.equal(reloaded.getMessages(conversation.id).length, 1);

    reloaded.markConversationRead(conversation.id);
    assert.equal(reloaded.getConversation(conversation.id).unreadCount, 0);

    reloaded.removeAccount("zalo_1001");
    assert.equal(reloaded.listPublicAccounts().length, 0);
    assert.equal(reloaded.listConversations().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractZaloMessagePayload normalizes string and attachment payloads", () => {
  assert.deepEqual(extractZaloMessagePayload({ content: "Hello" }), {
    text: "Hello",
    mediaType: null,
    mediaUrl: null,
    fullMediaUrl: null,
  });
  const photo = extractZaloMessagePayload({
    msgType: "chat.photo",
    content: {
      title: "Ảnh gửi",
      description: "",
      href: "https://example.com/a.jpg",
      thumb: "https://example.com/thumb.jpg",
      params: JSON.stringify({ hd: "https://example.com/a_hd.jpg" }),
    },
  });
  assert.equal(photo.mediaType, "Ảnh");
  assert.equal(photo.mediaUrl, "https://example.com/a_hd.jpg");
  assert.equal(photo.fullMediaUrl, "https://example.com/a_hd.jpg");
  assert.equal(zaloIconToEmoji("/-heart"), "❤️");
  assert.equal(emojiToZaloIcon("👍"), "/-strong");
});

test("UnifiedStore excludes muted channels from unreadTotal and supports avatars, media, reactions, replies, and deletions", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({
      id: "tg_web_test01",
      platform: "telegram",
      mode: "webview",
      externalUserId: "9001",
      label: "Tele Test",
      status: "online",
    });

    store.upsertConversation({
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      title: "Bạn thân",
      unreadCount: 4,
      isMuted: false,
    });
    store.upsertConversation({
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "-100999",
      threadType: "channel",
      title: "Kênh bị tắt tiếng",
      unreadCount: 483000,
      isMuted: true,
    });

    // Only unmuted chats count toward active unreadTotal
    const pub = store.toPublicAccount(store.getAccount("tg_web_test01"));
    assert.equal(pub.unreadTotal, 4);

    // Append message + reply auto-resolution + avatar backfill + media + reactions + deletion
    const convId = store.makeConvId("tg_web_test01", "1001");
    store.appendMessage({
      id: "501",
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      senderId: "1001",
      senderName: "Bạn thân",
      isSelf: false,
      text: "Tin gốc",
      mediaType: "Ảnh",
      timestamp: 1700000010000,
    });
    store.appendMessage({
      id: "502",
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      senderId: "9001",
      senderName: "Bạn",
      isSelf: true,
      text: "Trả lời tin gốc",
      replyToId: "501",
      timestamp: 1700000011000,
    });

    const msgs = store.getMessages(convId);
    assert.equal(msgs[1].replyTo.id, "501");
    assert.equal(msgs[1].replyTo.text, "Tin gốc");

    const avRes = store.setPeerAvatar("tg_web_test01", "1001", "http://ztmedia.localhost/av_1001.jpg", false);
    assert.equal(avRes.convUpdated, true);
    assert.equal(store.getConversation(convId).avatar, "http://ztmedia.localhost/av_1001.jpg");
    assert.equal(store.getMessages(convId)[0].senderAvatar, "http://ztmedia.localhost/av_1001.jpg");

    store.setMessageMediaUrl(convId, "501", "http://ztmedia.localhost/m_501.jpg");
    // Re-merging history without mediaUrl must preserve cached mediaUrl
    store.mergeHistoryMessage({
      id: "501",
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      senderId: "1001",
      senderName: "Bạn thân",
      isSelf: false,
      text: "Tin gốc",
      mediaType: "Ảnh",
      timestamp: 1700000010000,
    });
    assert.equal(store.getMessages(convId)[0].mediaUrl, "http://ztmedia.localhost/m_501.jpg");

    // Normalized heart emoji (strip U+FE0F) matches ❤ cleanly and toggles on/off
    store.toggleReaction(convId, "501", "❤️", true, "", true);
    assert.deepEqual(store.getMessages(convId)[0].reactions, [{ emoji: "❤", count: 1, isSelf: true }]);
    // Switching to another emoji in singleSelfMode (Telegram non-premium) replaces previous self reaction
    store.toggleReaction(convId, "501", "🤣", true, "", true);
    assert.deepEqual(store.getMessages(convId)[0].reactions, [{ emoji: "🤣", count: 1, isSelf: true }]);
    store.toggleReaction(convId, "501", "🤣", true, "", true);
    assert.deepEqual(store.getMessages(convId)[0].reactions, []);

    // Deduplicate pending optimistic self-message when confirmed message arrives without explicit replaceLocalId
    store.appendMessage({
      id: "0.000007",
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      senderId: "9001",
      senderName: "Bạn",
      isSelf: true,
      text: "sắp out r",
      timestamp: 1700000020000,
    });
    const dedupRes = store.appendMessage({
      id: "505",
      accountId: "tg_web_test01",
      platform: "telegram",
      peerId: "1001",
      senderId: "9001",
      senderName: "Bạn",
      isSelf: true,
      text: "sắp out r",
      timestamp: 1700000021000,
    });
    assert.equal(dedupRes.replacedLocalId, "0.000007");
    assert.equal(store.getMessages(convId).filter((m) => m.text === "sắp out r").length, 1);

    const deleted = store.deleteMessages("tg_web_test01", "1001", ["502", "505"]);
    assert.deepEqual(deleted, [convId]);
    assert.equal(store.getMessages(convId).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UnifiedStore persists Telegram bot inline keyboards, reply keyboards, entities, botInfo, and full edits", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({
      id: "tg_web_bot01",
      platform: "telegram",
      mode: "webview",
      externalUserId: "9001",
      label: "Tele Bot Test",
      status: "online",
    });

    const conv = store.upsertConversation({
      accountId: "tg_web_bot01",
      platform: "telegram",
      peerId: "5550001",
      threadType: "user",
      title: "Demo Shop Bot",
      username: "demoshop_bot",
      isBot: true,
    });

    store.setBotInfo("tg_web_bot01", "5550001", {
      description: "Bot bán hàng tự động 24/7",
      commands: [
        { command: "start", description: "Mở menu chính" },
        { command: "nap", description: "Nạp tiền" },
      ],
      menuButton: { type: "commands" },
    });

    // Initial bot message with inline buttons, reply keyboard, and formatting entities
    store.appendMessage({
      id: "801",
      accountId: "tg_web_bot01",
      platform: "telegram",
      peerId: "5550001",
      senderId: "5550001",
      senderName: "Demo Shop Bot",
      isSelf: false,
      text: "Đơn hàng #DH123 đã sẵn sàng",
      entities: [
        { type: "MessageEntityBold", offset: 0, length: 8 },
        { type: "MessageEntityCode", offset: 9, length: 6 },
      ],
      inlineButtons: [
        [
          { type: "callback", text: "Mua ngay", data: "buy_1", style: "primary" },
          { type: "url", text: "Hướng dẫn", url: "https://example.com" },
        ],
      ],
      keyboardButtons: [[{ type: "command", text: "🛒 Mua hàng" }, { type: "command", text: "💰 Nạp tiền" }]],
      keyboardPlaceholder: "Chọn chức năng...",
      isKeyboardSingleUse: false,
      timestamp: 1700000100000,
    });

    // UpdateEditMessage omits isOutgoing -> preserveIsSelf must keep isSelf: false and swap inlineButtons
    const editRes = store.appendMessage({
      id: "801",
      accountId: "tg_web_bot01",
      platform: "telegram",
      peerId: "5550001",
      senderId: "5550001",
      senderName: "Demo Shop Bot",
      isSelf: true, // simulated wrong default when UpdateEditMessage lacks isOutgoing
      preserveIsSelf: true,
      isFullEdit: true,
      isEdited: true,
      text: "Đã chọn gói VIP",
      entities: [{ type: "MessageEntityBold", offset: 0, length: 15 }],
      inlineButtons: [[{ type: "callback", text: "⬅️ Quay lại", data: "back" }]],
      timestamp: 1700000100000,
    });
    assert.equal(editRes.isNew, false);
    assert.equal(editRes.message.isSelf, false);
    assert.equal(editRes.message.isEdited, true);
    assert.equal(editRes.message.text, "Đã chọn gói VIP");
    assert.equal(editRes.message.inlineButtons.length, 1);
    assert.equal(editRes.message.inlineButtons[0][0].data, "back");

    // Persistence check across store reload
    store.saveNow();
    const reloaded = new UnifiedStore(dir);
    const reloadedConv = reloaded.getConversation(conv.id);
    assert.equal(reloadedConv.isBot, true);
    assert.equal(reloadedConv.botInfo.commands.length, 2);
    assert.equal(reloadedConv.botInfo.description, "Bot bán hàng tự động 24/7");
    assert.equal(reloadedConv.activeReplyKeyboard.rows[0][0].text, "🛒 Mua hàng");
    const reloadedMsgs = reloaded.getMessages(conv.id);
    assert.equal(reloadedMsgs.length, 1);
    assert.equal(reloadedMsgs[0].inlineButtons[0][0].text, "⬅️ Quay lại");
    assert.equal(reloadedMsgs[0].entities[0].type, "MessageEntityBold");

    // Newer ReplyKeyboardHide clears activeReplyKeyboard
    reloaded.appendMessage({
      id: "802",
      accountId: "tg_web_bot01",
      platform: "telegram",
      peerId: "5550001",
      senderId: "5550001",
      senderName: "Demo Shop Bot",
      isSelf: false,
      text: "Đã ẩn bàn phím",
      shouldHideKeyboardButtons: true,
      timestamp: 1700000105000,
    });
    assert.equal(reloaded.getConversation(conv.id).activeReplyKeyboard, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sidecar JSON-RPC handles ping, Telegram QR account creation, and live Zalo QR generation + cancel", async () => {
  const dir = makeTempDir();
  const child = spawn(process.execPath, [path.resolve("sidecar/engine.mjs"), "--data-dir", dir, "--no-auto-reconnect"], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  const events = [];
  let nextId = 1;

  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.event) {
      events.push(msg);
    } else if (msg.id !== null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    }
  });

  function rpc(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async function waitForEvent(pred, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = events.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error("Timed out waiting for event");
  }

  try {
    await waitForEvent((e) => e.event === "ready", 5000);

    const pong = await rpc("ping");
    assert.equal(pong.pong, true);

    const state = await rpc("get_state");
    assert.deepEqual(state.accounts, []);
    assert.deepEqual(state.conversations, []);

    const tgWeb = await rpc("telegram_add_webview_account", { label: "Telegram QR" });
    assert.equal(tgWeb.account.platform, "telegram");
    assert.equal(tgWeb.account.mode, "webview");
    assert.match(tgWeb.account.id, /^tg_web_[0-9a-f]{32}$/);
    const tgMeta = await rpc("account_update_webview_meta", {
      accountId: tgWeb.account.id,
      status: "online",
      unreadCount: 3,
    });
    assert.equal(tgMeta.account.status, "online");
    assert.equal(tgMeta.account.unreadTotal, 3);

    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "sync_snapshot",
        selfUser: { id: "9001", displayName: "Tele User", phone: "+84909999999" },
        conversations: [
          {
            peerId: "777000",
            threadType: "user",
            title: "Telegram",
            lastMessageText: "Login code",
            lastMessageAt: 1700000005000,
            lastMessageSender: "Telegram",
            unreadCount: 2,
            pinned: true,
          },
        ],
        messages: [
          {
            id: "101",
            peerId: "777000",
            senderId: "777000",
            senderName: "Telegram",
            isSelf: false,
            text: "Login code",
            timestamp: 1700000005000,
          },
        ],
      },
    });

    const syncedState = await rpc("get_state");
    assert.equal(syncedState.conversations.length, 1);
    assert.equal(syncedState.conversations[0].platform, "telegram");
    assert.equal(syncedState.conversations[0].unreadCount, 2);
    const tgAccAfter = syncedState.accounts.find((a) => a.id === tgWeb.account.id);
    assert.equal(tgAccAfter.conversationCount, 1);
    assert.equal(tgAccAfter.unreadTotal, 2);

    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "new_message",
        message: {
          id: "102",
          peerId: "777000",
          senderId: "777000",
          senderName: "Telegram",
          isSelf: false,
          text: "New alert",
          timestamp: 1700000009000,
        },
      },
    });
    const msgsAfter = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    assert.equal(msgsAfter.messages.length, 2);

    // Optimistic local message replaced by confirmed server message ID without duplication
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "new_message",
        message: {
          id: "0.000001",
          peerId: "777000",
          senderId: "9001",
          senderName: "Bạn",
          isSelf: true,
          text: "Reply from unified hub",
          timestamp: 1700000010000,
        },
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "new_message",
        message: {
          id: "103",
          replaceLocalId: "0.000001",
          peerId: "777000",
          senderId: "9001",
          senderName: "Bạn",
          isSelf: true,
          text: "Reply from unified hub",
          timestamp: 1700000010500,
        },
      },
    });
    const msgsDedup = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    assert.equal(msgsDedup.messages.length, 3);
    assert.equal(msgsDedup.messages[2].id, "103");
    const dedupEvent = events.find((e) => e.event === "message_new" && e.payload?.message?.id === "103");
    assert.equal(dedupEvent?.payload?.replaceLocalId, "0.000001");

    // Optimistic Telegram reaction rolls back cleanly on reaction_failed
    await rpc("send_reaction", { convId: `${tgWeb.account.id}:777000`, msgId: "102", emoji: "❤️", remove: false });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "reaction_failed", peerId: "777000", msgId: "102", error: "REACTION_INVALID" },
    });
    const afterFail = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    assert.deepEqual(afterFail.messages.find((m) => m.id === "102").reactions, []);

    // Realtime avatar, media, reaction, and deletion sync events
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "avatar_ready", peerId: "777000", isSelf: false, avatarUrl: "http://ztmedia.localhost/av_777000.jpg" },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "media_ready", peerId: "777000", msgId: "102", mediaUrl: "http://ztmedia.localhost/m_102.jpg" },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "reactions_updated", peerId: "777000", msgId: "102", reactions: [{ emoji: "🔥", count: 2, isSelf: true }] },
    });
    const msgsEnriched = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    const msg102 = msgsEnriched.messages.find((m) => m.id === "102");
    assert.equal(msg102.mediaUrl, "http://ztmedia.localhost/m_102.jpg");
    assert.deepEqual(msg102.reactions, [{ emoji: "🔥", count: 2, isSelf: true }]);

    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "messages_deleted", peerId: "777000", msgIds: ["103"] },
    });
    const msgsAfterDel = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    assert.equal(msgsAfterDel.messages.length, 2);

    // Telegram interactive library sync (reactions, saved GIFs, sticker sets, and media URL backfill)
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "library_snapshot",
        availableReactions: [{ emoji: "❤", title: "Red Heart", isPremium: false }],
        savedGifs: [{ id: "gif_1", width: 240, height: 180, duration: 2 }],
        favoriteStickers: [{ id: "st_1", emoji: "🔥", isVideo: false, isLottie: false }],
        recentStickers: [],
        stickerSets: [{ id: "set_1", accessHash: "999", title: "Pepe Pack", shortName: "pepe", count: 10 }],
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "library_media_ready",
        targetKind: "gif",
        itemId: "gif_1",
        mediaUrl: "http://ztmedia.localhost/lib_gif_gif_1.mp4",
      },
    });
    const stateWithLib = await rpc("get_state");
    const lib = stateWithLib.libraries[tgWeb.account.id];
    assert.equal(lib.availableReactions.length, 1);
    assert.equal(lib.savedGifs[0].mediaUrl, "http://ztmedia.localhost/lib_gif_gif_1.mp4");
    assert.equal(lib.stickerSets[0].title, "Pepe Pack");

    // Telegram bot sync events: bot_info_ready, callback_answer, username_resolved
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "bot_info_ready",
        peerId: "777000",
        description: "Official helper",
        commands: [{ command: "start", description: "Start" }],
        menuButton: { type: "commands", text: "", url: "" },
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "callback_answer",
        peerId: "777000",
        messageId: "102",
        message: "Đã thêm vào giỏ hàng",
        alert: false,
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "username_resolved",
        conversation: {
          peerId: "777000",
          threadType: "user",
          title: "Demo Shop Bot",
          username: "demoshop_bot",
          isBot: true,
        },
        startParam: "ref_123",
      },
    });
    const cbEv = await waitForEvent((e) => e.event === "callback_answer", 3000);
    assert.equal(cbEv.payload.message, "Đã thêm vào giỏ hàng");
    const resEv = await waitForEvent((e) => e.event === "username_resolved", 3000);
    assert.equal(resEv.payload.conversation.id, `${tgWeb.account.id}:777000`);
    assert.equal(resEv.payload.startParam, "ref_123");
    const stateWithBotInfo = await rpc("get_state");
    assert.equal(stateWithBotInfo.conversations[0].botInfo.commands[0].command, "start");

    // Folders, pinned messages, quick replies, older history, and chat info sync
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "folders_ready",
        folders: [{ id: 2, title: "My Shop", emoticon: "🛒", includedChatIds: ["777000"], excludedChatIds: [], pinnedChatIds: [] }],
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "pinned_messages_ready",
        peerId: "777000",
        messages: [{ id: "102", senderName: "Telegram", text: "New alert", timestamp: 1700000009000 }],
      },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: {
        kind: "chat_archived_updated",
        peerId: "777000",
        isArchived: true,
      },
    });
    const qrSaved = await rpc("quick_replies_save", { shortcut: "stk", text: "MB Bank 999999999" });
    assert.equal(qrSaved.quickReplies.length, 1);
    assert.equal(qrSaved.quickReplies[0].shortcut, "stk");
    const stateFull = await rpc("get_state");
    assert.equal(stateFull.folders[tgWeb.account.id][0].title, "My Shop");
    assert.equal(stateFull.pinnedMessages[`${tgWeb.account.id}:777000`][0].id, "102");
    assert.equal(stateFull.conversations[0].isArchived, true);
    assert.equal(stateFull.quickReplies.length, 1);
    const qrDel = await rpc("quick_replies_delete", { id: qrSaved.quickReplies[0].id });
    assert.equal(qrDel.quickReplies.length, 0);

    // Full HD photo upgrade & rich typing payload
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "full_media_ready", peerId: "777000", msgId: "102", fullMediaUrl: "http://ztmedia.localhost/mhd_102.jpg" },
    });
    await rpc("telegram_webview_sync", {
      accountId: tgWeb.account.id,
      data: { kind: "typing", peerId: "777000", senderId: "777000", senderName: "Telegram", actionType: "uploadPhoto", active: true },
    });
    const fullEv = await waitForEvent((e) => e.event === "full_media_ready" && e.payload.msgId === "102", 3000);
    assert.equal(fullEv.payload.fullMediaUrl, "http://ztmedia.localhost/mhd_102.jpg");
    const typEv = await waitForEvent((e) => e.event === "typing" && e.payload.actionType === "uploadPhoto", 3000);
    assert.equal(typEv.payload.senderName, "Telegram");
    assert.equal(typEv.payload.active, true);
    const msgsHd = await rpc("get_messages", { convId: `${tgWeb.account.id}:777000` });
    assert.equal(msgsHd.messages.find((m) => m.id === "102").fullMediaUrl, "http://ztmedia.localhost/mhd_102.jpg");

    // Modal QR flow for Telegram promotes pending account only upon login and cleans up on cancel
    const tgQrFlow = await rpc("telegram_start_qr", { label: "TG Modal" });
    assert.match(tgQrFlow.accountId, /^tg_web_[0-9a-f]{32}$/);
    const tgCancel = await rpc("auth_cancel", { flowId: tgQrFlow.flowId });
    assert.equal(tgCancel.cancelled, true);
    assert.equal(tgCancel.closeWebviewId, tgQrFlow.accountId);

    const qrStart = await rpc("zalo_start_qr", { label: "Zalo Test" });
    assert.ok(qrStart.flowId.startsWith("zalo_qr_"));

    const qrEvent = await waitForEvent(
      (e) => e.event === "auth_flow" && e.payload.flowId === qrStart.flowId && (e.payload.state === "qr_ready" || e.payload.state === "error"),
      15000
    );
    assert.equal(qrEvent.payload.state, "qr_ready");
    assert.ok(qrEvent.payload.qrImage.startsWith("data:image/png;base64,"));

    const cancelRes = await rpc("auth_cancel", { flowId: qrStart.flowId });
    assert.equal(cancelRes.cancelled, true);

    await rpc("shutdown");
  } finally {
    rl.close();
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zalo-codec parses PNG/GIF/JPEG/WebP dimensions, streams large JPEG headers, and guards icon maps", async () => {
  // Prototype keys must never collide with icon lookup maps
  assert.equal(zaloIconToEmoji("toString"), "toString");
  assert.equal(zaloIconToEmoji("constructor"), "constructor");
  assert.equal(zaloIconToEmoji("/-unknown_code"), "👍");
  assert.equal(emojiToZaloIcon("toString"), emojiToZaloIcon("❤️"));
  assert.equal(emojiToZaloIcon("❤"), emojiToZaloIcon("❤️"));

  // PNG (320 x 240)
  const png = Buffer.alloc(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  png.writeUInt32BE(320, 16);
  png.writeUInt32BE(240, 20);
  assert.deepEqual(parseImageDimensions(png), { width: 320, height: 240 });

  // GIF (128 x 64)
  const gif = Buffer.alloc(16);
  gif.write("GIF89a", 0, "ascii");
  gif.writeUInt16LE(128, 6);
  gif.writeUInt16LE(64, 8);
  assert.deepEqual(parseImageDimensions(gif), { width: 128, height: 64 });

  // JPEG with APP1 segment + 0xFF padding bytes + SOF2 progressive marker (1920 x 1080)
  const app1PayloadLen = 12;
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe1, 0x00, app1PayloadLen + 2]),
    Buffer.alloc(app1PayloadLen, 0x41),
    Buffer.from([0xff, 0xff, 0xc2, 0x00, 0x0b, 0x08, 0x04, 0x38, 0x07, 0x80, 0x03]),
  ]);
  assert.deepEqual(parseImageDimensions(jpeg), { width: 1920, height: 1080 });

  // WebP VP8X (1024 x 768)
  const vp8x = Buffer.alloc(30);
  vp8x.write("RIFF", 0, "ascii");
  vp8x.write("WEBP", 8, "ascii");
  vp8x.write("VP8X", 12, "ascii");
  vp8x.writeUIntLE(1024 - 1, 24, 3);
  vp8x.writeUIntLE(768 - 1, 27, 3);
  assert.deepEqual(parseImageDimensions(vp8x), { width: 1024, height: 768 });

  // WebP VP8L lossless (512 x 256)
  const vp8l = Buffer.alloc(25);
  vp8l.write("RIFF", 0, "ascii");
  vp8l.write("WEBP", 8, "ascii");
  vp8l.write("VP8L", 12, "ascii");
  vp8l[20] = 0x2f;
  vp8l.writeUInt32LE((512 - 1) | ((256 - 1) << 14), 21);
  assert.deepEqual(parseImageDimensions(vp8l), { width: 512, height: 256 });

  // Fallback on tiny/corrupt buffer
  assert.deepEqual(parseImageDimensions(Buffer.from([1, 2, 3])), { width: 800, height: 800 });

  // imageMetadataGetter probes header efficiently and scans beyond 64 KiB for oversized JPEG EXIF
  const dir = makeTempDir();
  try {
    const pngPath = path.join(dir, "sample.png");
    fs.writeFileSync(pngPath, png);
    const pngMeta = await imageMetadataGetter(pngPath);
    assert.deepEqual(pngMeta, { width: 320, height: 240, size: png.length });

    // Build JPEG with two 40 KiB APP1 segments (~80 KiB before SOF0)
    const bigSeg = Buffer.concat([Buffer.from([0xff, 0xe1, 0x9c, 0x42]), Buffer.alloc(40000, 0x00)]);
    const bigJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      bigSeg,
      bigSeg,
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03]),
    ]);
    const jpegPath = path.join(dir, "big-exif.jpg");
    fs.writeFileSync(jpegPath, bigJpeg);
    const jpegMeta = await imageMetadataGetter(jpegPath);
    assert.deepEqual(jpegMeta, { width: 1280, height: 720, size: bigJpeg.length });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // extractZaloMessagePayload HD priority & malformed params resilience
  const objParams = extractZaloMessagePayload({
    msgType: "chat.video.msg",
    content: {
      title: "Clip",
      description: "HD",
      href: "https://example.com/v.mp4",
      params: { oriUrl: "https://example.com/v_ori.mp4" },
    },
  });
  assert.equal(objParams.mediaType, "Video");
  assert.equal(objParams.text, "Clip — HD");
  assert.equal(objParams.fullMediaUrl, "https://example.com/v_ori.mp4");

  const badParams = extractZaloMessagePayload({
    msgType: "chat.photo",
    content: {
      href: "https://example.com/fallback.jpg",
      thumb: "https://example.com/thumb.jpg",
      params: "{not-valid-json",
    },
  });
  assert.equal(badParams.mediaUrl, "https://example.com/fallback.jpg");
  assert.equal(badParams.fullMediaUrl, "https://example.com/fallback.jpg");
});

test("shared normalization helpers sanitize numbers, epochs, LRU maps, and partial conversation patches", () => {
  assert.equal(canonicalEmoji("❤️ "), "❤");
  assert.equal(toNonNegNumber(NaN, 7), 7);
  assert.equal(toNonNegNumber(-5, 7), 0);
  assert.equal(toNonNegNumber(0, 7), 0);
  assert.equal(toNonNegNumber("", 7), 7);
  assert.equal(toNonNegNumber("42", 0), 42);

  assert.equal(normalizeEpochMs(1700000000, 99), 1700000000000);
  assert.equal(normalizeEpochMs(1700000000123, 99), 1700000000123);
  assert.equal(normalizeEpochMs("invalid", 99), 99);

  // LRU refresh keeps recently touched entry when evicting
  const m = new Map();
  setBoundedMapEntry(m, "a", 1, 2);
  setBoundedMapEntry(m, "b", 2, 2);
  setBoundedMapEntry(m, "a", 10, 2); // refresh "a"
  setBoundedMapEntry(m, "c", 3, 2); // should evict "b", keeping "a" and "c"
  assert.deepEqual([...m.entries()], [
    ["a", 10],
    ["c", 3],
  ]);

  // Partial conversation patch omits threadType & title so existing group metadata isn't clobbered
  const partial = sanitizeConversationPatch(
    { peerId: "-100555", unreadCount: "NaN" },
    { accountId: "tg_1", platform: "telegram" }
  );
  assert.equal(partial.threadType, undefined);
  assert.equal(partial.title, undefined);
  assert.equal(partial.unreadCount, 0);
});

test("UnifiedStore maintains O(1) index invariants across eviction, multi-conv avatars, unread stats, and library media", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({ id: "acc1", platform: "telegram", mode: "webview", externalUserId: "me1" });
    store.upsertAccount({ id: "acc2", platform: "zalo", externalUserId: "me2" });

    store.upsertConversation({
      accountId: "acc1",
      platform: "telegram",
      peerId: "p1",
      title: "Peer 1",
      unreadCount: 3,
      lastMessageAt: 1000,
    });
    store.upsertConversation({
      accountId: "acc1",
      platform: "telegram",
      peerId: "grp1",
      threadType: "group",
      title: "Group 1",
      unreadCount: 5,
      lastMessageAt: 2000,
    });
    store.upsertConversation({
      accountId: "acc2",
      platform: "zalo",
      peerId: "p1",
      title: "Zalo Peer 1",
      unreadCount: 9,
      lastMessageAt: 1500,
    });

    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 8);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).conversationCount, 2);
    assert.equal(store.toPublicAccount(store.getAccount("acc2")).unreadTotal, 9);

    // Muting/archiving/unread updates keep _accountStats exact
    store.setPeerMuted("acc1", "grp1", true);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 3);
    store.setPeerMuted("acc1", "grp1", false);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 8);
    store.setConversationArchived("acc1:p1", true);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 5);
    store.setConversationArchived("acc1:p1", false);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 8);
    store.setConversationUnread("acc1:p1", 10);
    assert.equal(store.toPublicAccount(store.getAccount("acc1")).unreadTotal, 15);

    // Sorted conversation ordering across pin/unpin and top-chat timestamp advance
    assert.deepEqual(
      store.listConversations().map((c) => c.id),
      ["acc1:grp1", "acc2:p1", "acc1:p1"]
    );
    store.setConversationPinned("acc1:p1", true);
    assert.equal(store.listConversations()[0].id, "acc1:p1");
    // Advancing top conversation's lastMessageAt keeps it at index 0 cleanly
    store.upsertConversation({
      accountId: "acc1",
      platform: "telegram",
      peerId: "p1",
      lastMessageAt: 5000,
    });
    assert.equal(store.listConversations()[0].id, "acc1:p1");
    store.setConversationPinned("acc1:p1", false);
    assert.equal(store.listConversations()[0].id, "acc1:p1");

    // Out-of-order inserts + 400-message cap eviction & index cleanup
    const convId = "acc1:p1";
    for (let i = 420; i >= 1; i--) {
      store.mergeHistoryMessage(
        {
          id: `m_${i}`,
          cliMsgId: `cli_${i}`,
          accountId: "acc1",
          platform: "telegram",
          peerId: "p1",
          senderId: i % 2 === 0 ? "p1" : "me1",
          senderName: i % 2 === 0 ? "Peer 1" : "Bạn",
          isSelf: i % 2 !== 0,
          text: `msg ${i}`,
          timestamp: 10000 + i * 10,
          status: "sent",
        },
        { schedule: false }
      );
    }
    const msgs = store.getMessages(convId);
    assert.equal(msgs.length, 400);
    assert.equal(msgs[0].id, "m_21");
    assert.equal(msgs[399].id, "m_420");
    // Evicted messages must be absent from indices
    assert.equal(store.setMessageMediaUrl(convId, "m_1", "http://x/1.jpg"), null);
    assert.equal(store.removeMessage(convId, "m_20"), false);
    // Inserting an even older message into a full 400-message buffer keeps the 400 newest intact
    store.mergeHistoryMessage({
      id: "m_ancient",
      accountId: "acc1",
      platform: "telegram",
      peerId: "p1",
      senderId: "p1",
      isSelf: false,
      text: "ancient",
      timestamp: 100,
    });
    assert.equal(store.getMessages(convId).length, 400);
    assert.equal(store.getMessages(convId)[0].id, "m_21");

    // markOutgoingSeen marks all unseen self messages in O(unseen), then returns null on repeat
    const seenList = store.markOutgoingSeen(convId);
    assert.ok(seenList);
    assert.equal(seenList.filter((m) => m.isSelf && m.status !== "seen").length, 0);
    assert.equal(store.markOutgoingSeen(convId), null);

    // setPeerAvatar updates messages across DM + Group for acc1 only, not acc2
    store.appendMessage({
      id: "g_1",
      accountId: "acc1",
      platform: "telegram",
      peerId: "grp1",
      senderId: "p1",
      senderName: "Peer 1",
      isSelf: false,
      text: "hello group",
      timestamp: 20000,
    });
    store.appendMessage({
      id: "z_1",
      accountId: "acc2",
      platform: "zalo",
      peerId: "p1",
      senderId: "p1",
      senderName: "Zalo Peer 1",
      isSelf: false,
      text: "hello zalo",
      timestamp: 20000,
    });
    const avRes = store.setPeerAvatar("acc1", "p1", "http://ztmedia.localhost/p1.jpg", false);
    assert.equal(avRes.convUpdated, true);
    assert.deepEqual(avRes.updatedConvIds.sort(), ["acc1:grp1", "acc1:p1"]);
    assert.equal(store.getMessages("acc1:grp1")[0].senderAvatar, "http://ztmedia.localhost/p1.jpg");
    assert.equal(store.getMessages("acc2:p1")[0].senderAvatar, "");

    // Account-wide deletion by cliMsgId without touching other accounts
    const delAffected = store.deleteMessages("acc1", "", ["cli_420", "g_1"]);
    assert.deepEqual(delAffected.sort(), ["acc1:grp1", "acc1:p1"]);
    assert.equal(store.getMessages("acc1:grp1").length, 0);
    assert.equal(store.getMessages("acc2:p1").length, 1);

    // Library O(1) media index updates GIFs, favorite/recent stickers, sticker sets, and thumbs
    store.setTelegramLibrary("acc1", {
      savedGifs: [{ id: "g1" }],
      favoriteStickers: [{ id: "s1" }],
      recentStickers: [{ id: "s1" }],
      stickerSets: [{ id: "set1", title: "Pack" }],
    });
    store.setStickerSetStickers("acc1", "set1", [{ id: "s1" }, { id: "s2" }]);
    store.setLibraryMediaUrl("acc1", "sticker", "s1", "http://ztmedia.localhost/s1.webp");
    store.setLibraryMediaUrl("acc1", "set", "set1", "http://ztmedia.localhost/set1.webp");
    const lib = store.getAllLibraries().acc1;
    assert.equal(lib.favoriteStickers[0].mediaUrl, "http://ztmedia.localhost/s1.webp");
    assert.equal(lib.recentStickers[0].mediaUrl, "http://ztmedia.localhost/s1.webp");
    assert.equal(lib.stickersBySet.set1[0].mediaUrl, "http://ztmedia.localhost/s1.webp");
    assert.equal(lib.stickerSets[0].thumbUrl, "http://ztmedia.localhost/set1.webp");

    // Zalo quick replies merge deduplicates and caps at 100
    const batch = Array.from({ length: 110 }, (_, idx) => ({
      id: `zq_${idx}`,
      keyword: `/kw${idx}`,
      message: { title: `Reply ${idx}` },
    }));
    const mergedQr = store.mergeZaloQuickReplies(batch);
    assert.equal(mergedQr.length, 100);
    assert.equal(mergedQr[0].shortcut, "kw0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UnifiedStore persistence handles flush(), saveNow() superseding async writes, and corrupt JSON recovery", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({ id: "acc_persist", platform: "telegram", label: "Initial" });

    // Start an async write, then immediately mutate and saveNow() synchronously
    store.upsertConversation({
      accountId: "acc_persist",
      platform: "telegram",
      peerId: "1",
      title: "Before Sync",
    });
    const inFlight = store._flushAsync();
    store.upsertConversation({
      accountId: "acc_persist",
      platform: "telegram",
      peerId: "2",
      title: "After Sync",
    });
    store.saveNow();
    await inFlight;
    await store.flush();

    const reloaded = new UnifiedStore(dir);
    assert.ok(reloaded.getConversation("acc_persist:1"));
    assert.ok(reloaded.getConversation("acc_persist:2"));

    // Corrupt store file triggers backup & clean empty recovery
    fs.writeFileSync(path.join(dir, "unified-store.json"), "{corrupt-json", "utf8");
    const recovered = new UnifiedStore(dir);
    assert.deepEqual(recovered.listPublicAccounts(), []);
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith("unified-store.json.corrupt."));
    assert.equal(backups.length, 1);

    // Persistent I/O failure during flush() must terminate cleanly (return false) without spinning
    const blockerFile = path.join(dir, "not-a-directory");
    fs.writeFileSync(blockerFile, "occupied", "utf8");
    const blockedStore = new UnifiedStore(path.join(blockerFile, "nested"));
    blockedStore.scheduleSave();
    const flushedOk = await blockedStore.flush();
    assert.equal(flushedOk, false);
    assert.equal(blockedStore._saveTimer, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TelegramSyncController syncs read_state stats, older_history_batch, partial conv updates, and bounded maps", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const tg = new TelegramSyncController(store, (event, payload) => events.push({ event, payload }));

    const { account } = tg.addWebviewAccount("TG Test");
    assert.deepEqual(tg.handleWebviewSync(account.id, null), { ok: false });

    store.upsertConversation({
      accountId: account.id,
      platform: "telegram",
      peerId: "-100777",
      threadType: "group",
      title: "Dev Group",
      unreadCount: 6,
    });

    // read_state must go through store.setConversationUnread so account_updated reflects new unreadTotal
    tg.handleWebviewSync(account.id, { kind: "read_state", peerId: "-100777", unreadCount: 1 });
    const lastAccEv = [...events].reverse().find((e) => e.event === "account_updated");
    assert.equal(lastAccEv.payload.unreadTotal, 1);

    // Partial conversation object on new_message must NOT overwrite group threadType/title
    tg.handleWebviewSync(account.id, {
      kind: "new_message",
      conversation: { peerId: "-100777", lastMessageText: "Ping" },
      message: {
        id: "200",
        peerId: "-100777",
        senderId: "55",
        senderName: "Alice",
        isSelf: false,
        text: "Ping",
        timestamp: 1700000200000,
      },
    });
    const grpConv = store.getConversation(`${account.id}:-100777`);
    assert.equal(grpConv.threadType, "group");
    assert.equal(grpConv.title, "Dev Group");

    // older_history_batch merges older messages in chronological order
    tg.handleWebviewSync(account.id, {
      kind: "older_history_batch",
      peerId: "-100777",
      hasMore: true,
      messages: [
        { id: "198", senderId: "55", senderName: "Alice", isSelf: false, text: "Old 1", timestamp: 1700000100000 },
        { id: "199", senderId: "55", senderName: "Alice", isSelf: false, text: "Old 2", timestamp: 1700000150000 },
      ],
    });
    const histEv = [...events].reverse().find((e) => e.event === "messages_updated");
    assert.equal(histEv.payload.olderLoaded, true);
    assert.equal(histEv.payload.hasMoreOlder, true);
    assert.deepEqual(
      histEv.payload.messages.map((m) => m.id),
      ["198", "199", "200"]
    );

    // pendingFlows bounded to <= 20 & cleanupAccount purges account entries
    for (let i = 0; i < 25; i++) tg.startQrFlow(`Flow ${i}`);
    assert.ok(tg.pendingFlows.size <= 20);
    tg.toggleOptimisticReaction(`${account.id}:-100777`, "200", "🔥", false);
    assert.ok(tg.reactionRollbackMap.has(`${account.id}:-100777:200`));
    tg.cleanupAccount(account.id);
    assert.equal(tg.reactionRollbackMap.has(`${account.id}:-100777:200`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter resolves group typing via nameByUid, collects shared items in one pass, and purges caches", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const listener = new EventEmitter();
    listener.start = () => {};
    listener.stop = () => {};

    const accountId = "zalo_999";
    store.upsertAccount({ id: accountId, platform: "zalo", externalUserId: "999", status: "online" });
    store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId: "grp_1",
      threadType: "group",
      title: "Team Chat",
    });

    const mockApi = {
      listener,
      getGroupInfo: async () => ({
        gridInfoMap: {
          grp_1: {
            desc: "Project room",
            memberIds: ["u1", "u2"],
            totalMember: 2,
            creatorId: "u1",
            adminIds: ["u2"],
          },
        },
      }),
      getGroupMembersInfo: async () => ({
        profiles: {
          u1: { displayName: "An", avatar: "https://ex/an.jpg" },
          u2: { displayName: "Bình", avatar: "https://ex/binh.jpg" },
        },
      }),
    };
    zalo.clients.set(accountId, { api: mockApi, ownId: "999" });
    zalo._attachListener(accountId, mockApi, "999");

    // Incoming group message populates nameByUid -> typing resolves senderName accurately
    listener.emit("message", {
      type: ThreadType.Group,
      threadId: "grp_1",
      isSelf: false,
      data: {
        uidFrom: "u3",
        dName: "Minh",
        msgId: "zm_1",
        cliMsgId: "zc_1",
        ts: 1700000300,
        content: "Xin chào https://example.com/doc",
      },
    });
    listener.emit("typing", {
      type: ThreadType.Group,
      threadId: "grp_1",
      data: { gid: "grp_1", uid: "u3" },
    });
    // Unknown member falls back to "Ai đó"; own typing is ignored
    listener.emit("typing", {
      type: ThreadType.Group,
      threadId: "grp_1",
      data: { gid: "grp_1", uid: "u_unknown" },
    });
    listener.emit("typing", {
      type: ThreadType.Group,
      threadId: "grp_1",
      data: { gid: "grp_1", uid: "999" },
    });

    const typingEvents = events.filter((e) => e.event === "typing" && e.payload.active);
    assert.equal(typingEvents.length, 2);
    assert.equal(typingEvents[0].payload.senderName, "Minh");
    assert.equal(typingEvents[1].payload.senderName, "Ai đó");

    // old_messages tolerates malformed items without aborting valid messages
    listener.emit("old_messages", [
      null,
      {
        type: ThreadType.Group,
        threadId: "grp_1",
        isSelf: false,
        data: { uidFrom: "u3", dName: "Minh", msgId: "zm_2", ts: 1700000301, content: "Valid old" },
      },
    ]);
    assert.equal(store.getMessages(`${accountId}:grp_1`).length, 2);

    // Seed media/file/link messages and verify single-pass fetchChatInfo extraction + member caching
    for (let i = 0; i < 35; i++) {
      store.appendMessage({
        id: `media_${i}`,
        accountId,
        platform: "zalo",
        peerId: "grp_1",
        senderId: "u1",
        isSelf: false,
        text: i < 28 ? `Link https://example.com/${i}` : `[Ảnh]`,
        mediaType: i % 2 === 0 ? "Ảnh" : "Tệp",
        mediaUrl: i % 2 === 0 ? `https://example.com/img_${i}.jpg` : null,
        timestamp: 1700000400000 + i * 1000,
      });
    }
    const info = await zalo.fetchChatInfo(accountId, "grp_1", "group");
    assert.equal(info.about, "Project room");
    assert.equal(info.members[0].role, "Trưởng nhóm");
    assert.equal(info.members[1].role, "Phó nhóm");
    assert.equal(info.sharedMedia.length, 18);
    assert.equal(info.sharedFiles.length, 17);
    assert.equal(info.sharedLinks.length, 25);
    // Newest-first ordering preserved
    assert.ok(info.sharedLinks[0].timestamp > info.sharedLinks[24].timestamp);
    // Group members cached into nameByUid -> typing now resolves "Bình"
    listener.emit("typing", {
      type: ThreadType.Group,
      threadId: "grp_1",
      data: { gid: "grp_1", uid: "u2" },
    });
    const lastTyping = [...events].reverse().find((e) => e.event === "typing" && e.payload.active);
    assert.equal(lastTyping.payload.senderName, "Bình");

    // Cache purge on account removal cleans only the removed account
    zalo.nameByUid.set("zalo_other:u9", "Other");
    await zalo.disconnectAccount(accountId, { purgeCaches: true });
    assert.equal(zalo.nameByUid.has(`${accountId}:u3`), false);
    assert.equal(zalo.rawMessages.has(`${accountId}:grp_1:zm_1`), false);
    assert.equal(zalo.nameByUid.get("zalo_other:u9"), "Other");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("errorMessage, partial message updates, deletion preview/pin sync, and silent reaction rollback work cleanly", () => {
  assert.equal(errorMessage({ error_message: "MESSAGE_NOT_MODIFIED" }), "MESSAGE_NOT_MODIFIED");
  assert.equal(errorMessage({ error: "CHAT_WRITE_FORBIDDEN" }), "CHAT_WRITE_FORBIDDEN");
  assert.equal(errorMessage({}, "Fallback"), "Fallback");

  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const tg = new TelegramSyncController(store, (event, payload) => events.push({ event, payload }));
    const { account } = tg.addWebviewAccount("Audit TG");
    const convId = store.makeConvId(account.id, "42");

    store.appendMessage({
      id: "10",
      accountId: account.id,
      platform: "telegram",
      peerId: "42",
      senderId: "42",
      senderName: "Bot",
      isSelf: false,
      text: "Original bot text",
      timestamp: 1700001000000,
    });
    store.appendMessage({
      id: "11",
      accountId: account.id,
      platform: "telegram",
      peerId: "42",
      senderId: "42",
      senderName: "Bot",
      isSelf: false,
      text: "Latest message",
      timestamp: 1700001010000,
    });
    store.setPinnedMessages(convId, [{ id: "11", senderName: "Bot", text: "Latest message", timestamp: 1700001010000 }]);

    // Partial update (isFullEdit: false) carrying only inlineButtons with empty text preserves previous text
    store.appendMessage({
      id: "10",
      accountId: account.id,
      platform: "telegram",
      peerId: "42",
      senderId: "42",
      isSelf: false,
      isFullEdit: false,
      text: "",
      inlineButtons: [[{ type: "callback", text: "OK", data: "ok" }]],
      timestamp: 1700001000000,
    });
    assert.equal(store.getMessages(convId)[0].text, "Original bot text");
    assert.equal(store.getMessages(convId)[0].inlineButtons.length, 1);

    // Rapid double optimistic toggle preserves initial pre-optimistic rollback snapshot
    tg.toggleOptimisticReaction(convId, "10", "❤️", false);
    tg.toggleOptimisticReaction(convId, "10", "🔥", false);
    assert.deepEqual(tg.reactionRollbackMap.get(`${convId}:10`), []);

    // Silent reaction_failed rolls back cleanly WITHOUT emitting noisy reaction_failed toast event
    const beforeCount = events.filter((e) => e.event === "reaction_failed").length;
    tg.handleWebviewSync(account.id, { kind: "reaction_failed", peerId: "42", msgId: "10", silent: true });
    assert.deepEqual(store.getMessages(convId)[0].reactions, []);
    assert.equal(events.filter((e) => e.event === "reaction_failed").length, beforeCount);

    // Deleting the latest pinned message refreshes conversation preview and clears ghost pin
    tg.handleWebviewSync(account.id, { kind: "messages_deleted", peerId: "42", msgIds: ["11"] });
    assert.equal(store.getConversation(convId).lastMessageText, "Original bot text");
    assert.deepEqual(store.getPinnedMessages(convId), []);
    assert.ok(events.some((e) => e.event === "pinned_messages_updated" && e.payload.convId === convId && e.payload.pinned.length === 0));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter batches old_messages, updates unread account stats, suppresses stale listener noise, and reconciles pins/mutes", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const listener = new EventEmitter();
    listener.start = () => {};
    listener.stop = () => {
      // Simulate zca-js synchronously emitting "closed" on stop()
      listener.emit("closed", 1000, "manual");
    };

    const accountId = "zalo_777";
    store.upsertAccount({ id: accountId, platform: "zalo", externalUserId: "777", status: "online" });
    store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId: "p1",
      threadType: "user",
      title: "Peer 1",
      pinned: true,
      isMuted: true,
    });
    store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId: "p2",
      threadType: "user",
      title: "Peer 2",
      pinned: false,
      isMuted: false,
    });

    const mockApi = {
      listener,
      getAllFriends: async () => [],
      getAllGroups: async () => ({ gridVerMap: {} }),
      getPinConversations: async () => ({ conversations: ["p2"] }),
      getMute: async () => ({ chatEntries: [{ id: "p2" }], groupChatEntries: [] }),
      getQuickMessageList: async () => ({ items: [] }),
      removeUnreadMark: async () => {
        throw new Error("not marked unread");
      },
    };
    zalo.clients.set(accountId, { api: mockApi, ownId: "777" });
    zalo._attachListener(accountId, mockApi, "777");

    // Reconnect/sync reconciles both added AND removed pins/mutes
    await zalo.syncAccount(accountId);
    assert.equal(store.getConversation(`${accountId}:p1`).pinned, false);
    assert.equal(store.getConversation(`${accountId}:p1`).isMuted, false);
    assert.equal(store.getConversation(`${accountId}:p2`).pinned, true);
    assert.equal(store.getConversation(`${accountId}:p2`).isMuted, true);

    // Live incoming message emits account_updated with updated unreadTotal
    events.length = 0;
    listener.emit("message", {
      type: ThreadType.User,
      threadId: "p1",
      isSelf: false,
      data: { uidFrom: "p1", dName: "Peer 1", msgId: "m1", ts: 1700002000, content: "Hi" },
    });
    assert.ok(events.some((e) => e.event === "account_updated" && e.payload.unreadTotal === 1));

    // old_messages batches without spurious per-message message_new or typing events
    events.length = 0;
    listener.emit("old_messages", [
      {
        type: ThreadType.User,
        threadId: "p1",
        isSelf: false,
        data: { uidFrom: "p1", dName: "Peer 1", msgId: "m0", ts: 1700001999, content: "Earlier" },
      },
    ]);
    assert.equal(events.filter((e) => e.event === "message_new").length, 0);
    assert.equal(events.filter((e) => e.event === "typing").length, 0);
    assert.equal(events.filter((e) => e.event === "messages_updated").length, 1);

    // markUnread(false) tolerates benign removeUnreadMark errors and clears local unread count
    await zalo.markUnread(accountId, "p1", "user", false);
    assert.equal(store.getConversation(`${accountId}:p1`).unreadCount, 0);

    // disconnected emits clean reconnecting status with null error
    events.length = 0;
    listener.emit("disconnected", 1006, "");
    const reconnEv = events.find((e) => e.event === "account_updated");
    assert.equal(reconnEv.payload.status, "reconnecting");
    assert.equal(reconnEv.payload.error, null);

    // disconnectAccount removes listeners BEFORE stop() -> zero spurious closed/offline events
    events.length = 0;
    await zalo.disconnectAccount(accountId);
    assert.equal(events.length, 0);

    // fetchChatInfo while offline degrades gracefully using local cached messages
    const offlineInfo = await zalo.fetchChatInfo(accountId, "p1", "user");
    assert.equal(offlineInfo.convId, `${accountId}:p1`);
    assert.deepEqual(offlineInfo.members, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("telegram_bridge.js suppresses benign MTProto errors, falls back on REACTION_INVALID, and returns gracefully on fetchFullMedia", async () => {
  const src = fs
    .readFileSync(path.resolve("src-tauri/src/telegram_bridge.js"), "utf8")
    .replace("__ACCOUNT_ID__", "tg_web_0123456789abcdef")
    .replace("__DEBUG_ENABLED__", "false");

  const pushed = [];
  const workerCalls = [];
  let methodResponder = () => ({ response: {} });

  class FakeWorker {
    constructor() {
      this._listeners = [];
    }
    addEventListener(type, fn) {
      if (type === "message") this._listeners.push(fn);
    }
    emitMessage(payloads) {
      for (const fn of this._listeners) fn({ data: { payloads } });
    }
    postMessage(msg) {
      const payloads = msg?.payloads || [];
      for (const p of payloads) {
        if (p?.type === "callMethod") {
          workerCalls.push({ name: p.name, args: p.args });
          queueMicrotask(() => {
            const out = methodResponder(p.name, p.args);
            this.emitMessage([{ type: "methodResponse", messageId: p.messageId, ...out }]);
          });
        }
      }
    }
  }

  const unrefTimeout = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  };
  const unrefInterval = (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  };

  const sandbox = {
    location: { hostname: "web.telegram.org", href: "https://web.telegram.org/a/" },
    Worker: FakeWorker,
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    fetch: async (url, init) => {
      if (String(url).includes("/push") && init?.body) {
        pushed.push(JSON.parse(init.body));
      }
      return { ok: true, text: async () => "http://ztmedia.localhost/ok.jpg", blob: async () => new Blob([]) };
    },
    setTimeout: unrefTimeout,
    clearTimeout,
    setInterval: unrefInterval,
    clearInterval,
    queueMicrotask,
    URL,
    Blob,
    Promise,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Date,
    Math,
    JSON,
    Error,
    RegExp,
    ArrayBuffer,
  };
  sandbox.window = sandbox;

  vm.runInNewContext(src, sandbox);
  const bridge = sandbox.window.__ZT_TG_BRIDGE__;
  assert.ok(bridge, "bridge API must initialize");

  // Attach worker and seed a chat + mark API ready
  const worker = new FakeWorker();
  worker.postMessage({ type: "initApi", isWebmSupported: true, maxBufferSize: 1024, sessionData: { dcId: 5 } });
  worker.emitMessage([
    {
      type: "updates",
      updates: [
        { "@type": "updateApiReady" },
        { "@type": "updateChat", id: "555", chat: { id: "555", type: "chatTypePrivate", accessHash: "abc", title: "Alice" } },
      ],
    },
  ]);

  // 1. editMessage suppresses MESSAGE_NOT_MODIFIED (zero action_feedback error)
  pushed.length = 0;
  methodResponder = () => ({ error: { message: "MESSAGE_NOT_MODIFIED" } });
  await bridge.editMessage("555", "10", "same text");
  assert.equal(pushed.filter((p) => p.kind === "action_feedback").length, 0);

  // 2. deleteMessages treats MESSAGE_ID_INVALID as already deleted (emits messages_deleted, zero error feedback)
  pushed.length = 0;
  methodResponder = () => ({ error: { message: "MESSAGE_ID_INVALID" } });
  await bridge.deleteMessages("555", ["10"], true);
  assert.equal(pushed.filter((p) => p.kind === "action_feedback" && p.ok === false).length, 0);
  assert.ok(pushed.some((p) => p.kind === "messages_deleted" && p.msgIds.includes("10")));

  // 3. sendReaction retries 😮 -> 😱 on REACTION_INVALID without emitting reaction_failed
  pushed.length = 0;
  workerCalls.length = 0;
  methodResponder = (name, args) => {
    if (name === "sendReaction" && args[0]?.reactions?.[0]?.emoticon === "😮") {
      return { error: { message: "REACTION_INVALID" } };
    }
    return { response: true };
  };
  await bridge.sendReaction("555", "12", "😮", false);
  assert.equal(pushed.filter((p) => p.kind === "reaction_failed").length, 0);
  assert.equal(
    workerCalls.filter((c) => c.name === "sendReaction").map((c) => c.args[0].reactions[0].emoticon).join("->"),
    "😮->😱"
  );

  // 4. sendTyping, markRead, setOnline silently ignore worker failures
  pushed.length = 0;
  methodResponder = () => ({ error: { message: "NETWORK_ERROR" } });
  await bridge.sendTyping("555");
  await bridge.markRead("555");
  await bridge.setOnline(true);
  assert.equal(pushed.filter((p) => p.kind === "action_feedback" || p.kind === "send_failed").length, 0);

  // 5. fetchFullMedia gracefully returns null when media is unavailable/non-downloadable (zero errors)
  pushed.length = 0;
  methodResponder = () => ({ error: { message: "MEDIA_EMPTY" } });
  const hdRes = await bridge.fetchFullMedia("555", "99");
  assert.equal(hdRes, null);
  assert.equal(pushed.length, 0);

  // 6. searchGifs emits empty results on error so UI loading spinner always clears
  pushed.length = 0;
  methodResponder = () => ({ error: { message: "TIMEOUT" } });
  await bridge.searchGifs("cat");
  assert.ok(pushed.some((p) => p.kind === "gif_search_results" && p.query === "cat" && p.gifs.length === 0));
});

test("ZaloAdapter optimistic send reconciles local_* IDs, preserves preview URLs across WS races, splits file+text, and rolls back on failure", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const listener = new EventEmitter();
    listener.start = () => {};
    listener.stop = () => {};

    const accountId = "zalo_opt1";
    const peerId = "peer_1";
    const convId = `${accountId}:${peerId}`;
    store.upsertAccount({ id: accountId, platform: "zalo", externalUserId: "me_1", status: "online" });
    store.upsertConversation({ accountId, platform: "zalo", peerId, threadType: "user", title: "Khách" });
    store.appendMessage({
      id: "m_orig",
      accountId,
      platform: "zalo",
      peerId,
      senderId: peerId,
      senderName: "Khách",
      isSelf: false,
      text: "Tin gốc",
      timestamp: 1700000000000,
    });

    const sampleImg = path.join(dir, "pic.png");
    const samplePdf = path.join(dir, "baocao.pdf");
    fs.writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(samplePdf, Buffer.from("%PDF-1.4"));

    let sendImpl = async () => ({ message: { msgId: 9001 }, attachment: [] });
    let stickerImpl = async () => ({ msgId: 9050 });
    const mockApi = {
      listener,
      sendMessage: (...args) => sendImpl(...args),
      sendSticker: (...args) => stickerImpl(...args),
    };
    zalo.clients.set(accountId, { api: mockApi, ownId: "me_1" });
    zalo._attachListener(accountId, mockApi, "me_1");

    // 1. Photo send: emits optimistic local_* with previewUrl, reconciles to 9002 without losing previewUrl
    sendImpl = async () => ({ message: null, attachment: [{ msgId: 9002 }] });
    events.length = 0;
    const photoRes = await zalo.sendMessage(accountId, peerId, "user", "", {
      filePath: sampleImg,
      filename: "pic.png",
      previewUrl: "http://ztmedia.localhost/local_pic.png",
      replyToId: "m_orig",
    });
    assert.equal(photoRes.message.id, "9002");
    assert.equal(photoRes.message.mediaUrl, "http://ztmedia.localhost/local_pic.png");
    assert.equal(photoRes.message.mediaType, "Ảnh");
    assert.equal(photoRes.message.replyTo?.id, "m_orig");
    assert.ok(photoRes.replaceLocalId?.startsWith("local_"));
    assert.equal(events.filter((e) => e.event === "message_new").length, 1);
    assert.equal(events.find((e) => e.event === "message_new").payload.message.status, "sending");
    const confirmEv = events.find((e) => e.event === "message_updated" && e.payload.message.id === "9002");
    assert.ok(confirmEv);
    assert.equal(confirmEv.payload.replaceLocalId, photoRes.replaceLocalId);
    assert.equal(store.getMessages(convId).filter((m) => m.isSelf).length, 1);

    // 2. Race: WS self-echo arrives BEFORE api.sendMessage HTTP resolves -> reconciles local_*, upgrades CDN URL, late HTTP response does NOT clobber CDN URL or regress status
    events.length = 0;
    sendImpl = async () => {
      listener.emit("message", {
        type: ThreadType.User,
        threadId: peerId,
        isSelf: true,
        data: {
          uidFrom: "me_1",
          idTo: peerId,
          msgId: "9003",
          cliMsgId: "cli_9003",
          msgType: "chat.photo",
          ts: Date.now(),
          content: {
            title: "",
            href: "https://cdn.zalo/9003.jpg",
            thumb: "https://cdn.zalo/9003_t.jpg",
            params: JSON.stringify({ hd: "https://cdn.zalo/9003_hd.jpg" }),
          },
        },
      });
      return { message: null, attachment: [{ msgId: 9003 }] };
    };
    const raceRes = await zalo.sendMessage(accountId, peerId, "user", "", {
      filePath: sampleImg,
      filename: "pic.png",
      previewUrl: "http://ztmedia.localhost/local_race.png",
      replyToId: "m_orig",
    });
    assert.equal(raceRes.message.id, "9003");
    assert.equal(raceRes.message.mediaUrl, "https://cdn.zalo/9003_hd.jpg");
    assert.equal(raceRes.message.fullMediaUrl, "https://cdn.zalo/9003_hd.jpg");
    assert.equal(raceRes.message.cliMsgId, "cli_9003");
    assert.equal(raceRes.message.status, "delivered");
    assert.equal(raceRes.message.replyTo?.id, "m_orig");
    assert.equal(store.getMessages(convId).filter((m) => m.id.startsWith("local_")).length, 0);
    assert.equal(store.getMessages(convId).filter((m) => m.id === "9003").length, 1);

    // 3. Sticker send preserves sticker URL even when WS echo arrives with empty content URL
    events.length = 0;
    const stRes = await zalo.sendSticker(accountId, peerId, "user", {
      id: 77,
      cateId: 3,
      type: 1,
      url: "https://zalo-stickers/77.webp",
    });
    assert.equal(stRes.message.id, "9050");
    assert.equal(stRes.message.mediaUrl, "https://zalo-stickers/77.webp");
    listener.emit("message", {
      type: ThreadType.User,
      threadId: peerId,
      isSelf: true,
      data: {
        uidFrom: "me_1",
        idTo: peerId,
        msgId: "9050",
        cliMsgId: "cli_9050",
        msgType: "chat.sticker",
        ts: Date.now(),
        content: { id: 77, catId: 3, type: 1 },
      },
    });
    assert.equal(store.getMessage(convId, "9050").mediaUrl, "https://zalo-stickers/77.webp");
    assert.equal(store.getMessage(convId, "9050").status, "delivered");

    // 4. Split file + text response keeps both messages without duplicate local_*
    sendImpl = async () => ({ message: { msgId: 9010 }, attachment: [{ msgId: 9011 }] });
    await zalo.sendMessage(accountId, peerId, "user", "Gửi báo cáo", {
      filePath: samplePdf,
      filename: "baocao.pdf",
      previewUrl: null,
    });
    assert.equal(store.getMessage(convId, "9010").text, "Gửi báo cáo");
    assert.equal(store.getMessage(convId, "9011").mediaType, "Tệp");
    assert.equal(store.getMessage(convId, "9011").text, "baocao.pdf");
    assert.equal(store.getMessages(convId).filter((m) => m.id.startsWith("local_")).length, 0);

    // 5. Failed send rolls back optimistic local_* message cleanly
    const countBeforeFail = store.getMessages(convId).length;
    sendImpl = async () => {
      throw new Error("Network down");
    };
    await assert.rejects(() => zalo.sendMessage(accountId, peerId, "user", "Will fail"), /Network down/);
    assert.equal(store.getMessages(convId).length, countBeforeFail);
    assert.equal(store.getMessages(convId).filter((m) => m.id.startsWith("local_")).length, 0);

    await zalo.disconnectAccount(accountId, { purgeCaches: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter handles self-sent mobile sync, authentic recall/undo with quote sync, and reconnect/teardown guards", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const listener = new EventEmitter();
    let oldMsgReqCount = 0;
    let oldReactReqCount = 0;
    listener.start = () => {};
    listener.stop = () => {};
    listener.canRetry = () => true;
    listener.requestOldMessages = () => {
      oldMsgReqCount += 1;
    };
    listener.requestOldReactions = () => {
      oldReactReqCount += 1;
    };

    const accountId = "zalo_sync1";
    const peerId = "peer_2";
    const convId = `${accountId}:${peerId}`;
    store.upsertAccount({ id: accountId, platform: "zalo", externalUserId: "own_2", status: "online" });
    store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId,
      threadType: "user",
      title: "Minh",
      unreadCount: 3,
      lastMessageAt: 1700000100000,
    });

    const mockApi = {
      listener,
      undo: async () => ({ status: 0 }),
      deleteMessage: async () => ({ status: 0 }),
    };
    zalo.clients.set(accountId, { api: mockApi, ownId: "own_2" });
    zalo._attachListener(accountId, mockApi, "own_2");

    // 1. Live self-sent message from Zalo mobile clears stale unread badge without incrementing self-unread
    events.length = 0;
    listener.emit("message", {
      type: ThreadType.User,
      threadId: peerId,
      isSelf: true,
      data: {
        uidFrom: "own_2",
        idTo: peerId,
        msgId: "z_100",
        cliMsgId: "zc_100",
        msgType: "chat.photo",
        ts: 1700000200,
        content: {
          title: "Ảnh nhạy cảm",
          href: "https://cdn.zalo/secret.jpg",
          thumb: "https://cdn.zalo/secret_t.jpg",
        },
      },
    });
    assert.equal(store.getConversation(convId).unreadCount, 0);
    assert.equal(store.toPublicAccount(store.getAccount(accountId)).unreadTotal, 0);
    assert.ok(events.some((e) => e.event === "message_new" && e.payload.message.id === "z_100"));
    assert.ok(events.some((e) => e.event === "account_updated" && e.payload.unreadTotal === 0));

    // Add a reply quoting z_100, reaction on z_100, and pin z_100
    store.applyActorReaction(convId, "z_100", { emoji: "❤️", isSelf: false, actorId: peerId });
    store.setPinnedMessages(convId, [{ id: "z_100", senderName: "Bạn", text: "Ảnh nhạy cảm", timestamp: 1700000200000 }]);
    listener.emit("message", {
      type: ThreadType.User,
      threadId: peerId,
      isSelf: false,
      data: {
        uidFrom: peerId,
        idTo: "own_2",
        dName: "Minh",
        msgId: "z_101",
        cliMsgId: "zc_101",
        ts: 1700000210,
        content: "Ok nhận rồi",
        quote: { globalMsgId: "z_100", fromD: "Bạn", msg: "Ảnh nhạy cảm" },
      },
    });

    // 2. Outgoing recall updates z_100 in-place, clears media/reactions/pin, updates quote preview on z_101, and self-echo undo is idempotent
    events.length = 0;
    await zalo.undoOrDeleteMessage(accountId, peerId, "user", "z_100", "zc_100", "own_2", true);
    const recalledMsg = store.getMessage(convId, "z_100");
    assert.equal(recalledMsg.recalled, true);
    assert.equal(recalledMsg.text, RECALLED_TEXT);
    assert.equal(recalledMsg.mediaType, null);
    assert.equal(recalledMsg.mediaUrl, null);
    assert.equal(recalledMsg.fullMediaUrl, null);
    assert.deepEqual(recalledMsg.reactions, []);
    // Reply z_101 quote text updated to recalled placeholder while preserving quote link & senderName
    const replyMsg = store.getMessage(convId, "z_101");
    assert.equal(replyMsg.replyTo.id, "z_100");
    assert.equal(replyMsg.replyTo.senderName, "Bạn");
    assert.equal(replyMsg.replyTo.text, RECALLED_TEXT);
    assert.deepEqual(store.getPinnedMessages(convId), []);
    assert.ok(events.some((e) => e.event === "message_updated" && e.payload.message.id === "z_100" && e.payload.message.recalled));
    assert.ok(events.some((e) => e.event === "message_updated" && e.payload.message.id === "z_101"));
    assert.ok(events.some((e) => e.event === "pinned_messages_updated" && e.payload.pinned.length === 0));

    // Duplicate self-echo undo event emits nothing (idempotent)
    events.length = 0;
    listener.emit("undo", {
      threadId: peerId,
      isSelf: true,
      isGroup: false,
      data: { content: { globalMsgId: "z_100", cliMsgId: "zc_100", deleteMsg: 1 } },
    });
    assert.equal(events.length, 0);

    // 3. Incoming peer undo recalls z_101 (latest message) and updates conversation preview
    events.length = 0;
    listener.emit("undo", {
      threadId: peerId,
      isSelf: false,
      isGroup: false,
      data: { content: { globalMsgId: "z_101", cliMsgId: "zc_101", deleteMsg: 1 } },
    });
    assert.equal(store.getMessage(convId, "z_101").recalled, true);
    assert.equal(store.getConversation(convId).lastMessageText, RECALLED_TEXT);
    assert.ok(events.some((e) => e.event === "conversations_updated"));

    // 4. Subsequent old_messages replay of z_100 MUST NOT un-recall it; chat.undo inside old_messages recalls target
    listener.emit("message", {
      type: ThreadType.User,
      threadId: peerId,
      isSelf: false,
      data: { uidFrom: peerId, msgId: "z_102", cliMsgId: "zc_102", ts: 1700000220, content: "Will recall via old_messages" },
    });
    listener.emit("old_messages", [
      {
        type: ThreadType.User,
        threadId: peerId,
        isSelf: true,
        data: { uidFrom: "own_2", idTo: peerId, msgId: "z_100", ts: 1700000200, content: "Stale un-recalled text" },
      },
      {
        type: ThreadType.User,
        threadId: peerId,
        isSelf: false,
        data: {
          uidFrom: peerId,
          msgId: "z_undo_evt",
          msgType: "chat.undo",
          ts: 1700000225,
          content: { globalMsgId: "z_102", cliMsgId: "zc_102", deleteMsg: 1 },
        },
      },
    ]);
    assert.equal(store.getMessage(convId, "z_100").recalled, true);
    assert.equal(store.getMessage(convId, "z_100").text, RECALLED_TEXT);
    assert.equal(store.getMessage(convId, "z_102").recalled, true);
    assert.equal(store.getMessage(convId, "z_undo_evt"), null);

    // 5. Reconnect catch-up & DuplicateConnection (3000) suppression + listener teardown defuses zombie retry
    events.length = 0;
    listener.emit("disconnected", 1006, "");
    listener.emit("connected");
    assert.equal(oldMsgReqCount, 2);
    assert.equal(oldReactReqCount, 2);

    events.length = 0;
    listener.emit("disconnected", 3000, "dup");
    assert.equal(events.length, 0); // no transient reconnecting flicker on code 3000
    listener.emit("closed", 3000, "dup");
    const closedEv = events.find((e) => e.event === "account_updated");
    assert.equal(closedEv.payload.status, "offline");
    assert.match(closedEv.payload.error, /3000/);
    assert.equal(zalo.reconnectTimers.has(accountId), false);

    // Teardown defuses zca-js internal retry start()
    await zalo.disconnectAccount(accountId, { purgeCaches: true });
    assert.equal(listener.canRetry(1006), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter handles idempotent reactions (no self-echo double-toggle), JSON-string old_reactions, typing debounce, and seen/delivered sync", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const listener = new EventEmitter();
    listener.start = () => {};
    listener.stop = () => {};

    const accountId = "zalo_react1";
    const peerId = "grp_react";
    const convId = `${accountId}:${peerId}`;
    store.upsertAccount({ id: accountId, platform: "zalo", externalUserId: "me_r", status: "online" });
    store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId,
      threadType: "group",
      title: "Nhóm Dev",
      unreadCount: 2,
    });
    store.appendMessage({
      id: "rm_1",
      cliMsgId: "rc_1",
      accountId,
      platform: "zalo",
      peerId,
      senderId: "me_r",
      senderName: "Bạn",
      isSelf: true,
      text: "Hello team",
      timestamp: 1700001000000,
      status: "sent",
    });

    let reactionShouldFail = false;
    let typingCalls = 0;
    const seenPayloads = [];
    const mockApi = {
      listener,
      addReaction: async () => {
        if (reactionShouldFail) throw new Error("API error");
        return { msgIds: [1] };
      },
      sendTypingEvent: async () => {
        typingCalls += 1;
      },
      sendSeenEvent: async (msgs) => {
        seenPayloads.push(msgs);
        return { status: 0 };
      },
    };
    zalo.clients.set(accountId, { api: mockApi, ownId: "me_r" });
    zalo._attachListener(accountId, mockApi, "me_r");

    // 1. Self adds 😂/🤣 -> optimistic update -> WS self-echo with Reactions.HAHA is idempotent (NO double-toggle vanish!)
    events.length = 0;
    await zalo.addReaction(accountId, peerId, "group", "rm_1", "", "🤣", false);
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [{ emoji: "🤣", count: 1, isSelf: true }]);
    assert.equal(events.filter((e) => e.event === "message_updated").length, 1);

    events.length = 0;
    listener.emit("reaction", {
      threadId: peerId,
      isSelf: true,
      isGroup: true,
      data: {
        uidFrom: "me_r",
        idTo: peerId,
        content: { rMsg: [{ gMsgID: "rm_1", cMsgID: "rc_1" }], rIcon: Reactions.HAHA, rType: 0 },
      },
    });
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [{ emoji: "🤣", count: 1, isSelf: true }]);
    assert.equal(events.length, 0);

    // 2. Peer u1 adds 🤣 (count -> 2), u1 changes to ❤️, u2 adds ❤️ via old_reactions JSON string, u1 removes ❤️ (never touches self!)
    listener.emit("reaction", {
      threadId: peerId,
      isSelf: false,
      isGroup: true,
      data: {
        uidFrom: "u1",
        idTo: peerId,
        content: { rMsg: [{ gMsgID: "rm_1", cMsgID: "rc_1" }], rIcon: Reactions.HAHA, rType: 0 },
      },
    });
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [{ emoji: "🤣", count: 2, isSelf: true }]);

    listener.emit("reaction", {
      threadId: peerId,
      isSelf: false,
      isGroup: true,
      data: {
        uidFrom: "u1",
        idTo: peerId,
        content: { rMsg: [{ gMsgID: "rm_1", cMsgID: "rc_1" }], rIcon: Reactions.HEART, rType: 5 },
      },
    });
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [
      { emoji: "🤣", count: 1, isSelf: true },
      { emoji: "❤", count: 1, isSelf: false },
    ]);

    // old_reactions with stringified content (zca-js cmd 610/611 behavior) + duplicate replay idempotency
    const oldReactPayload = [
      {
        threadId: peerId,
        isSelf: false,
        isGroup: true,
        data: {
          uidFrom: "u2",
          idTo: peerId,
          content: JSON.stringify({ rMsg: [{ gMsgID: "rm_1", cMsgID: "rc_1" }], rIcon: Reactions.HEART, rType: 5 }),
        },
      },
    ];
    listener.emit("old_reactions", oldReactPayload);
    listener.emit("old_reactions", oldReactPayload);
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [
      { emoji: "🤣", count: 1, isSelf: true },
      { emoji: "❤", count: 2, isSelf: false },
    ]);

    // Peer u1 removes reaction -> count drops 2 -> 1, self's 🤣 untouched
    listener.emit("reaction", {
      threadId: peerId,
      isSelf: false,
      isGroup: true,
      data: {
        uidFrom: "u1",
        idTo: peerId,
        content: { rMsg: [{ gMsgID: "rm_1", cMsgID: "rc_1" }], rIcon: Reactions.NONE, rType: -1 },
      },
    });
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [
      { emoji: "🤣", count: 1, isSelf: true },
      { emoji: "❤", count: 1, isSelf: false },
    ]);

    // Failed outgoing addReaction rolls back cleanly
    reactionShouldFail = true;
    await assert.rejects(() => zalo.addReaction(accountId, peerId, "group", "rm_1", "rc_1", "👍", false), /API error/);
    assert.deepEqual(store.getMessage(convId, "rm_1").reactions, [
      { emoji: "🤣", count: 1, isSelf: true },
      { emoji: "❤", count: 1, isSelf: false },
    ]);

    // 3. Typing debounce for repeated same-sender events & outgoing sendTyping throttle
    events.length = 0;
    listener.emit("typing", { type: ThreadType.Group, threadId: peerId, data: { gid: peerId, uid: "u1" } });
    listener.emit("typing", { type: ThreadType.Group, threadId: peerId, data: { gid: peerId, uid: "u1" } });
    listener.emit("typing", { type: ThreadType.Group, threadId: peerId, data: { gid: peerId, uid: "u2" } });
    assert.equal(events.filter((e) => e.event === "typing" && e.payload.active).length, 2);

    await zalo.sendTyping(accountId, peerId, "group");
    await zalo.sendTyping(accountId, peerId, "group");
    assert.equal(typingCalls, 1);

    // 4. Group seen_messages by ONLY self clears local unread without falsely marking outgoing seen; delivered & peer seen progress status cleanly
    events.length = 0;
    listener.emit("seen_messages", [
      { type: ThreadType.Group, threadId: peerId, isSelf: true, data: { groupId: peerId, msgId: "rm_1", seenUids: ["me_r"] } },
    ]);
    assert.equal(store.getConversation(convId).unreadCount, 0);
    assert.equal(store.getMessage(convId, "rm_1").status, "sent");
    assert.equal(events.filter((e) => e.event === "messages_read").length, 0);

    listener.emit("delivered_messages", [
      { type: ThreadType.Group, threadId: peerId, isSelf: false, data: { groupId: peerId, msgId: "rm_1", deliveredUids: ["u1"], seen: 0 } },
    ]);
    assert.equal(store.getMessage(convId, "rm_1").status, "delivered");
    assert.ok(events.some((e) => e.event === "messages_read" && e.payload.status === "delivered"));

    listener.emit("seen_messages", [
      { type: ThreadType.Group, threadId: peerId, isSelf: false, data: { groupId: peerId, msgId: "rm_1", seenUids: ["u1"] } },
    ]);
    assert.equal(store.getMessage(convId, "rm_1").status, "seen");
    assert.ok(events.some((e) => e.event === "messages_read" && e.payload.status === "seen" && e.payload.updatedIds.includes("rm_1")));

    // 5. Incoming message captured -> markConversationSeen sends sendSeenEvent once
    listener.emit("message", {
      type: ThreadType.Group,
      threadId: peerId,
      isSelf: false,
      data: { uidFrom: "u1", idTo: peerId, dName: "An", msgId: "rm_2", cliMsgId: "rc_2", msgType: "webchat", ts: 1700001050, content: "Ping" },
    });
    await zalo.markConversationSeen(accountId, peerId, "group");
    await zalo.markConversationSeen(accountId, peerId, "group");
    assert.equal(seenPayloads.length, 1);
    assert.equal(seenPayloads[0][0].msgId, "rm_2");

    await zalo.disconnectAccount(accountId, { purgeCaches: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UnifiedStore supports Telegram readOutboxMaxId receipts, monotonic status, partial edit field preservation, and skips no-op saves", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({ id: "tg_rr", platform: "telegram", mode: "webview", externalUserId: "me_tg", status: "online" });
    const conv = store.upsertConversation({
      accountId: "tg_rr",
      platform: "telegram",
      peerId: "bot_1",
      title: "Shop Bot",
      isBot: true,
      readOutboxMaxId: 100,
    });
    const convId = conv.id;

    // Messages <= readOutboxMaxId auto-mark as "read"; newer stays "sent"; temp stays "sending"
    store.appendMessage({ id: "95", accountId: "tg_rr", platform: "telegram", peerId: "bot_1", senderId: "me_tg", isSelf: true, text: "Old out", status: "sent", timestamp: 1700002000000 });
    store.appendMessage({ id: "105", accountId: "tg_rr", platform: "telegram", peerId: "bot_1", senderId: "me_tg", isSelf: true, text: "New out", status: "sent", timestamp: 1700002010000 });
    store.appendMessage({ id: "106", accountId: "tg_rr", platform: "telegram", peerId: "bot_1", senderId: "bot_1", isSelf: false, text: "Bot reply", status: "delivered", timestamp: 1700002020000 });
    store.appendMessage({ id: "0.0001", accountId: "tg_rr", platform: "telegram", peerId: "bot_1", senderId: "me_tg", isSelf: true, text: "Sending...", status: "sending", timestamp: 1700002030000 });

    assert.equal(store.getMessage(convId, "95").status, "read");
    assert.equal(store.getMessage(convId, "105").status, "sent");
    assert.equal(store.getMessage(convId, "106").status, "delivered");
    assert.equal(store.getMessage(convId, "0.0001").status, "sending");

    // Advance readOutboxMaxId -> upgrades 105 to "read", ignores incoming 106 & temp 0.0001
    const readRes = store.markOutgoingReadUpTo(convId, 110);
    assert.deepEqual(readRes.updatedIds, ["105"]);
    assert.equal(store.getMessage(convId, "105").status, "read");
    assert.equal(store.getMessage(convId, "106").status, "delivered");
    assert.equal(store.getMessage(convId, "0.0001").status, "sending");
    assert.equal(store.getConversation(convId).readOutboxMaxId, 110);
    // Repeat call returns null
    assert.equal(store.markOutgoingReadUpTo(convId, 110), null);

    // Status NEVER regresses from "read" -> "sent" on edit or history merge
    store.mergeHistoryMessage({
      id: "105",
      accountId: "tg_rr",
      platform: "telegram",
      peerId: "bot_1",
      senderId: "me_tg",
      isSelf: true,
      text: "New out",
      status: "sent",
      timestamp: 1700002010000,
    });
    assert.equal(store.getMessage(convId, "105").status, "read");

    // Partial & full message update preserves media, inlineButtons, replyTo, and reactions when incoming fields are null/undefined
    store.appendMessage({
      id: "200",
      accountId: "tg_rr",
      platform: "telegram",
      peerId: "bot_1",
      senderId: "bot_1",
      senderName: "Shop Bot",
      isSelf: false,
      text: "Sản phẩm A",
      mediaType: "Ảnh",
      mediaUrl: "http://ztmedia.localhost/prod_a.jpg",
      fullMediaUrl: "http://ztmedia.localhost/prod_a_hd.jpg",
      replyTo: { id: "105", senderName: "Bạn", text: "New out" },
      reactions: [{ emoji: "🔥", count: 2, isSelf: true }],
      inlineButtons: [[{ type: "callback", text: "Chọn", data: "pick" }]],
      keyboardButtons: [[{ type: "command", text: "Menu" }]],
      keyboardPlaceholder: "Nhập lệnh...",
      oneTime: true,
      selective: true,
      timestamp: 1700002040000,
    });
    assert.equal(store.getConversation(convId).activeReplyKeyboard.oneTime, true);
    assert.equal(store.getConversation(convId).activeReplyKeyboard.selective, true);

    // Full caption edit with null media/reactions/replyTo/inlineButtons preserves all valid fields
    store.appendMessage({
      id: "200",
      accountId: "tg_rr",
      platform: "telegram",
      peerId: "bot_1",
      senderId: "bot_1",
      isSelf: false,
      isFullEdit: true,
      edited: true,
      text: "Sản phẩm A (giảm 20%)",
      mediaType: null,
      mediaUrl: null,
      fullMediaUrl: null,
      reactions: null,
      replyToId: "105",
      inlineButtons: undefined,
      timestamp: 1700002040000,
    });
    const m200 = store.getMessage(convId, "200");
    assert.equal(m200.isEdited, true);
    assert.equal(m200.text, "Sản phẩm A (giảm 20%)");
    assert.equal(m200.mediaType, "Ảnh");
    assert.equal(m200.mediaUrl, "http://ztmedia.localhost/prod_a.jpg");
    assert.equal(m200.fullMediaUrl, "http://ztmedia.localhost/prod_a_hd.jpg");
    assert.deepEqual(m200.reactions, [{ emoji: "🔥", count: 2, isSelf: true }]);
    assert.equal(m200.replyTo.text, "New out");
    assert.equal(m200.inlineButtons.length, 1);

    // inlineButtonsUpdated: true explicitly clears inlineButtons even on partial edit
    store.appendMessage({
      id: "200",
      accountId: "tg_rr",
      platform: "telegram",
      peerId: "bot_1",
      senderId: "bot_1",
      isSelf: false,
      isFullEdit: false,
      inlineButtonsUpdated: true,
      inlineButtons: [],
      timestamp: 1700002040000,
    });
    assert.deepEqual(store.getMessage(convId, "200").inlineButtons, []);

    // No-op persistence guards skip redundant _dirtyVersion bumps
    store.setBotInfo("tg_rr", "bot_1", { description: "Desc", commands: [{ command: "start", description: "Go" }] });
    store.setPinnedMessages(convId, [{ id: "200", senderName: "Shop Bot", text: "Sản phẩm A (giảm 20%)", timestamp: 1700002040000 }]);
    store.setTelegramFolders("tg_rr", [{ id: 1, title: "Work" }]);
    const dirtyBefore = store._dirtyVersion;
    store.setBotInfo("tg_rr", "bot_1", { description: "Desc", commands: [{ command: "start", description: "Go" }] });
    store.setPinnedMessages(convId, [{ id: "200", senderName: "Shop Bot", text: "Sản phẩm A (giảm 20%)", timestamp: 1700002040000 }]);
    store.setTelegramFolders("tg_rr", [{ id: 1, title: "Work" }]);
    assert.equal(store.setMessageReactions(convId, "200", [{ emoji: "🔥", count: 2, isSelf: true }]), null);
    assert.equal(store._dirtyVersion, dirtyBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TelegramSyncController integrates with UnifiedStore for read_outbox -> messages_read and message_updated edits", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const tg = new TelegramSyncController(store, (event, payload) => events.push({ event, payload }));
    const { account } = tg.addWebviewAccount("TG Contract");
    const convId = store.makeConvId(account.id, "555");

    tg.handleWebviewSync(account.id, {
      kind: "sync_snapshot",
      conversations: [{ peerId: "555", title: "Bot Shop", isBot: true, readOutboxMaxId: 10 }],
      messages: [
        { id: "10", peerId: "555", senderId: "me", isSelf: true, text: "/start", status: "sent", timestamp: 1700003000000 },
        { id: "11", peerId: "555", senderId: "me", isSelf: true, text: "Buy", status: "sent", timestamp: 1700003001000 },
        {
          id: "12",
          peerId: "555",
          senderId: "555",
          senderName: "Bot Shop",
          isSelf: false,
          text: "Item 1",
          mediaType: "Ảnh",
          mediaUrl: "http://ztmedia.localhost/item1.jpg",
          inlineButtons: [[{ type: "callback", text: "Buy", data: "b1" }]],
          timestamp: 1700003002000,
        },
      ],
    });
    assert.equal(store.getMessage(convId, "10").status, "read");
    assert.equal(store.getMessage(convId, "11").status, "sent");

    events.length = 0;
    tg.handleWebviewSync(account.id, { kind: "read_outbox", peerId: "555", readOutboxMaxId: 11 });
    assert.equal(store.getMessage(convId, "11").status, "read");
    const readEv = events.find((e) => e.event === "messages_read");
    assert.ok(readEv);
    assert.deepEqual(readEv.payload.updatedIds, ["11"]);
    assert.equal(readEv.payload.status, "read");

    events.length = 0;
    tg.handleWebviewSync(account.id, {
      kind: "message_updated",
      isFullEdit: true,
      callbackDone: true,
      message: {
        id: "12",
        peerId: "555",
        senderId: "555",
        isSelf: false,
        isFullEdit: true,
        isEdited: true,
        text: "Item 1 — Sold",
        inlineButtonsUpdated: true,
        inlineButtons: [],
        timestamp: 1700003002000,
      },
    });
    const m12 = store.getMessage(convId, "12");
    assert.equal(m12.text, "Item 1 — Sold");
    assert.equal(m12.mediaUrl, "http://ztmedia.localhost/item1.jpg");
    assert.deepEqual(m12.inlineButtons, []);
    const updEv = events.find((e) => e.event === "message_updated" && e.payload.message.id === "12");
    assert.ok(updEv);
    assert.equal(updEv.payload.callbackDone, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UnifiedStore migrates legacy v1.0.0 Telegram delivered status to sent without regressing read/Zalo, and clears stale fullMediaUrl on media swaps", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.upsertAccount({ id: "tg_leg", platform: "telegram", mode: "webview", externalUserId: "me_t", status: "online" });
    store.upsertAccount({ id: "zalo_leg", platform: "zalo", externalUserId: "me_z", status: "online" });

    const tgConv = store.upsertConversation({
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      title: "Peer TG",
      readOutboxMaxId: 50,
    });
    const zaloConv = store.upsertConversation({
      accountId: "zalo_leg",
      platform: "zalo",
      peerId: "800",
      title: "Peer Zalo",
    });

    // Seed legacy v1.0.0 Telegram self messages stored with status: "delivered"
    store.appendMessage({
      id: "60",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "me_t",
      isSelf: true,
      text: "Unread legacy TG msg",
      status: "delivered",
      timestamp: 1700004000000,
    });
    store.appendMessage({
      id: "40",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "me_t",
      isSelf: true,
      text: "Read legacy TG msg",
      status: "delivered",
      timestamp: 1700003990000,
    });
    assert.equal(store.getMessage(tgConv.id, "60").status, "delivered");
    assert.equal(store.getMessage(tgConv.id, "40").status, "read");

    // Authoritative Telegram history merge with status: "sent" migrates unread legacy "delivered" -> "sent"
    store.mergeHistoryMessage({
      id: "60",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "me_t",
      isSelf: true,
      text: "Unread legacy TG msg",
      status: "sent",
      timestamp: 1700004000000,
    });
    assert.equal(store.getMessage(tgConv.id, "60").status, "sent");

    // Already-"read" Telegram message NEVER regresses back to "sent"
    store.mergeHistoryMessage({
      id: "40",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "me_t",
      isSelf: true,
      text: "Read legacy TG msg",
      status: "sent",
      timestamp: 1700003990000,
    });
    assert.equal(store.getMessage(tgConv.id, "40").status, "read");

    // Zalo outgoing message at "delivered" STILL never regresses back to "sent"
    store.appendMessage({
      id: "z_60",
      accountId: "zalo_leg",
      platform: "zalo",
      peerId: "800",
      senderId: "me_z",
      isSelf: true,
      text: "Zalo msg",
      status: "delivered",
      timestamp: 1700004000000,
    });
    store.appendMessage({
      id: "z_60",
      accountId: "zalo_leg",
      platform: "zalo",
      peerId: "800",
      senderId: "me_z",
      isSelf: true,
      text: "Zalo msg",
      status: "sent",
      timestamp: 1700004000000,
    });
    assert.equal(store.getMessage(zaloConv.id, "z_60").status, "delivered");

    // Media swap clears stale fullMediaUrl both via setMessageMediaUrl AND via _normalizeMessage
    store.appendMessage({
      id: "70",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "700",
      isSelf: false,
      text: "Slide A",
      mediaType: "Ảnh",
      mediaUrl: "http://ztmedia.localhost/slide_a.jpg",
      fullMediaUrl: "http://ztmedia.localhost/slide_a_hd.jpg",
      timestamp: 1700004010000,
    });
    // Swapping mediaUrl via setMessageMediaUrl (e.g. bot EditMessageMedia) clears stale fullMediaUrl
    const swappedList = store.setMessageMediaUrl(tgConv.id, "70", "http://ztmedia.localhost/slide_b.jpg");
    assert.ok(swappedList);
    assert.equal(store.getMessage(tgConv.id, "70").mediaUrl, "http://ztmedia.localhost/slide_b.jpg");
    assert.equal(store.getMessage(tgConv.id, "70").fullMediaUrl, null);

    // Load HD for Slide B, then swap directly via appendMessage -> stale Slide B HD cleared
    store.setMessageFullMediaUrl(tgConv.id, "70", "http://ztmedia.localhost/slide_b_hd.jpg");
    assert.equal(store.getMessage(tgConv.id, "70").fullMediaUrl, "http://ztmedia.localhost/slide_b_hd.jpg");
    store.appendMessage({
      id: "70",
      accountId: "tg_leg",
      platform: "telegram",
      peerId: "700",
      senderId: "700",
      isSelf: false,
      isFullEdit: true,
      text: "Slide C",
      mediaType: "Ảnh",
      mediaUrl: "http://ztmedia.localhost/slide_c.jpg",
      timestamp: 1700004010000,
    });
    assert.equal(store.getMessage(tgConv.id, "70").mediaUrl, "http://ztmedia.localhost/slide_c.jpg");
    assert.equal(store.getMessage(tgConv.id, "70").fullMediaUrl, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter compactCaches trims rawMessages & stale typing tracking cleanly while keeping clients intact", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const zalo = new ZaloAdapter(store, () => {});
    for (let i = 0; i < 300; i++) {
      zalo.rawMessages.set(`z1:p1:${i}`, { msgId: String(i) });
    }
    zalo.lastTypingSentAt.set("z1:p1", Date.now() - 120_000);
    zalo.lastTypingSentAt.set("z1:p2", Date.now());

    zalo.compactCaches(true);
    assert.equal(zalo.rawMessages.size, 120);
    assert.equal(zalo.lastTypingSentAt.has("z1:p1"), false);
    assert.equal(zalo.lastTypingSentAt.has("z1:p2"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ZaloAdapter processes chat.delete tombstones without inserting [attachment] and blocks replay resurrection", async () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const zalo = new ZaloAdapter(store, (event, payload) => events.push({ event, payload }));
    const accountId = "zalo_del";
    const ownId = "1790132988300243903";
    const cloudPeerId = "374307305776891993";

    store.upsertAccount({
      id: accountId,
      platform: "zalo",
      externalUserId: ownId,
      cloudPeerId,
      displayName: "Hoàng Phương",
      status: "online",
    });
    const conv = store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId: cloudPeerId,
      threadType: "user",
      title: "Cloud của tôi",
    });

    const deletePayload = {
      msgId: "8585824677506",
      cliMsgId: "1796964405826",
      msgType: "chat.delete",
      uidFrom: ownId,
      idTo: cloudPeerId,
      content: [
        {
          type: 1,
          actionType: 0,
          uidFrom: ownId,
          uidTo: cloudPeerId,
          clientDelMsgId: 1796963290172,
          globalDelMsgId: 8585746215125,
          destId: cloudPeerId,
        },
      ],
    };

    assert.equal(isZaloDeletePayload(deletePayload), true);
    assert.deepEqual(extractZaloDeleteIds(deletePayload), ["8585746215125", "1796963290172"]);
    assert.deepEqual(extractZaloMessagePayload(deletePayload), {
      text: "",
      mediaType: null,
      mediaUrl: null,
      fullMediaUrl: null,
      deleted: true,
    });

    // Seed original message + legacy pre-fix [attachment] tombstone from disk
    store.appendMessage({
      id: "8585746215125",
      cliMsgId: "1796963290172",
      accountId,
      platform: "zalo",
      peerId: cloudPeerId,
      threadType: "user",
      senderId: ownId,
      isSelf: true,
      text: "ZTChat v1.4 Cloud Test",
      timestamp: 1796963297883,
    });
    store.appendMessage({
      id: "8585824677506",
      cliMsgId: "1796964405826",
      accountId,
      platform: "zalo",
      peerId: cloudPeerId,
      threadType: "user",
      senderId: ownId,
      isSelf: true,
      text: "[attachment]",
      mediaType: "attachment",
      timestamp: 1796964413574,
    });

    const listener = new EventEmitter();
    listener.requestOldMessages = () => {};
    listener.requestOldReactions = () => {};
    listener.start = () => {};
    listener.stop = () => {};
    const api = {
      listener,
      deleteMessage: async () => ({ status: 0 }),
    };
    zalo.clients.set(accountId, { api, ownId });
    zalo._attachListener(accountId, api, ownId);

    // 1. Live WebSocket chat.delete cleans both the deleted target and any stored tombstone
    events.length = 0;
    listener.emit("message", {
      type: ThreadType.User,
      threadId: cloudPeerId,
      isSelf: true,
      data: deletePayload,
    });
    assert.deepEqual(store.getMessages(conv.id), []);
    assert.equal(store.getConversation(conv.id).lastMessageText, "");
    assert.ok(events.some((e) => e.event === "messages_updated" && e.payload.convId === conv.id && e.payload.messages.length === 0));

    // 2. old_messages replay containing BOTH deleted message and chat.delete NEVER resurrects [attachment] or test msg
    events.length = 0;
    listener.emit("old_messages", [
      {
        type: ThreadType.User,
        threadId: cloudPeerId,
        isSelf: true,
        data: {
          msgId: "8585746215125",
          cliMsgId: "1796963290172",
          msgType: "webchat",
          uidFrom: ownId,
          idTo: cloudPeerId,
          ts: "1796963297883",
          content: "ZTChat v1.4 Cloud Test",
        },
      },
      {
        type: ThreadType.User,
        threadId: cloudPeerId,
        isSelf: true,
        data: deletePayload,
      },
    ]);
    assert.deepEqual(store.getMessages(conv.id), []);
    assert.equal(store.getConversation(conv.id).lastMessageText, "");

    // 3. Even a clean session seeing [message, chat.delete] in a single old_messages batch ends completely empty
    const dir2 = makeTempDir();
    try {
      const store2 = new UnifiedStore(dir2);
      const zalo2 = new ZaloAdapter(store2, () => {});
      store2.upsertAccount({ id: "z2", platform: "zalo", externalUserId: ownId, cloudPeerId, status: "online" });
      const conv2 = store2.upsertConversation({ accountId: "z2", platform: "zalo", peerId: cloudPeerId, threadType: "user", title: "Cloud của tôi" });
      const listener2 = new EventEmitter();
      listener2.start = () => {};
      listener2.stop = () => {};
      zalo2.clients.set("z2", { api: { listener: listener2 }, ownId });
      zalo2._attachListener("z2", { listener: listener2 }, ownId);
      listener2.emit("old_messages", [
        {
          type: ThreadType.User,
          threadId: cloudPeerId,
          isSelf: true,
          data: {
            msgId: "8585746215125",
            cliMsgId: "1796963290172",
            msgType: "webchat",
            uidFrom: ownId,
            idTo: cloudPeerId,
            ts: "1796963297883",
            content: "ZTChat v1.4 Cloud Test",
          },
        },
        {
          type: ThreadType.User,
          threadId: cloudPeerId,
          isSelf: true,
          data: deletePayload,
        },
      ]);
      assert.deepEqual(store2.getMessages(conv2.id), []);
      assert.equal(store2.getConversation(conv2.id).lastMessageText, "");
      await zalo2.disconnectAccount("z2", { purgeCaches: true });
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    await zalo.disconnectAccount(accountId, { purgeCaches: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TelegramSyncController marks uncached edits and preview-only updates as silent so desktop notifications never replay", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    const events = [];
    const tg = new TelegramSyncController(store, (event, payload) => events.push({ event, payload }));
    store.upsertAccount({ id: "tg_s", platform: "telegram", mode: "webview", status: "online" });

    // Uncached message arriving via message_updated emits message_new with silent: true
    tg.handleWebviewSync("tg_s", {
      kind: "message_updated",
      isFullEdit: true,
      conversation: { peerId: "900", title: "Shop Bot", isBot: true },
      message: { id: "7001", peerId: "900", senderId: "900", isSelf: false, text: "Updated post", timestamp: Date.now() },
    });
    const editNew = events.find((e) => e.event === "message_new" && e.payload.message.id === "7001");
    assert.ok(editNew);
    assert.equal(editNew.payload.silent, true);

    // Silent new_message (e.g. updateChatLastMessage) forwards silent: true; normal live message does not
    events.length = 0;
    tg.handleWebviewSync("tg_s", {
      kind: "new_message",
      silent: true,
      conversation: { peerId: "900", title: "Shop Bot", isBot: true },
      message: { id: "7002", peerId: "900", senderId: "900", isSelf: false, text: "Preview sync", timestamp: Date.now() },
    });
    const previewNew = events.find((e) => e.event === "message_new" && e.payload.message.id === "7002");
    assert.ok(previewNew);
    assert.equal(previewNew.payload.silent, true);

    events.length = 0;
    tg.handleWebviewSync("tg_s", {
      kind: "new_message",
      silent: false,
      conversation: { peerId: "900", title: "Shop Bot", isBot: true },
      message: { id: "7003", peerId: "900", senderId: "900", isSelf: false, text: "Real live msg", timestamp: Date.now() },
    });
    const liveNew = events.find((e) => e.event === "message_new" && e.payload.message.id === "7003");
    assert.ok(liveNew);
    assert.equal(liveNew.payload.silent, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
