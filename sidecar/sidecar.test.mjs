import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { UnifiedStore } from "./store.mjs";
import { extractZaloMessagePayload, zaloIconToEmoji, emojiToZaloIcon } from "./zalo-adapter.mjs";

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
  const child = spawn(process.execPath, [path.resolve("sidecar/server.mjs"), "--data-dir", dir, "--no-auto-reconnect"], {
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
