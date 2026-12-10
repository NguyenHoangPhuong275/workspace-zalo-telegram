// Redirect accidental console output to stderr so stdout remains pure NDJSON
const writeErr = (...args) => {
  try {
    process.stderr.write(
      args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\n"
    );
  } catch {}
};
console.log = writeErr;
console.info = writeErr;
console.warn = writeErr;
console.debug = writeErr;

import readline from "node:readline";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { UnifiedStore } from "./store.mjs";
import { ZaloAdapter } from "./zalo-adapter.mjs";

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return fallback;
}

const dataDir = parseArg("--data-dir", path.join(os.tmpdir(), "zalo-telegram-hub-data"));
const noAutoReconnect = process.argv.includes("--no-auto-reconnect");

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function emitEvent(event, payload) {
  sendJson({ event, payload });
}

const store = new UnifiedStore(dataDir);
const zalo = new ZaloAdapter(store, emitEvent);
// Pending unauthenticated Telegram QR flows: flowId (= accountId) -> { accountId, rawLabel }
const pendingTelegramFlows = new Map();
// Optimistic reaction rollback snapshots: `${convId}:${msgId}` -> previous reactions array
const reactionRollbackMap = new Map();

function promotePendingTelegramAccount(accountId) {
  if (store.getAccount(accountId)) {
    return store.getAccount(accountId);
  }
  const pending = pendingTelegramFlows.get(accountId);
  if (!pending) return null;
  pendingTelegramFlows.delete(accountId);

  const existingCount = store
    .listAccountsRaw()
    .filter((a) => a.platform === "telegram").length;
  const rawLabel = String(pending.rawLabel || "").trim();
  const label = rawLabel || (existingCount === 0 ? "Telegram" : `Telegram #${existingCount + 1}`);
  store.upsertAccount({
    id: accountId,
    platform: "telegram",
    mode: "webview",
    customLabel: Boolean(rawLabel),
    label,
    displayName: label,
    status: "online",
    unreadOverride: 0,
  });
  const acc = store.getAccount(accountId);
  if (acc) {
    emitEvent("auth_flow", {
      flowId: accountId,
      platform: "telegram",
      state: "success",
      account: store.toPublicAccount(acc),
      message: "Đã đăng nhập Telegram thành công.",
    });
  }
  return acc;
}

async function dispatch(method, params = {}) {
  switch (method) {
    case "ping":
      return { pong: true, pid: process.pid, dataDir };

    case "get_state":
      return {
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
        libraries: store.getAllLibraries(),
      };

    case "get_messages": {
      const convId = String(params.convId || "");
      return { convId, messages: store.getMessages(convId) };
    }

    case "send_message": {
      const convId = String(params.convId || "");
      const text = String(params.text || "").trim();
      const filePath = params.filePath ? String(params.filePath) : null;
      const filename = params.filename ? String(params.filename) : null;
      const previewUrl = params.previewUrl ? String(params.previewUrl) : null;
      const replyToId = params.replyToId ? String(params.replyToId) : null;

      if (!text && !filePath) {
        throw new Error("Nội dung tin nhắn không được để trống.");
      }
      const conv = store.getConversation(convId);
      if (!conv) throw new Error("Không tìm thấy cuộc trò chuyện.");
      if (conv.platform === "zalo") {
        return await zalo.sendMessage(conv.accountId, conv.peerId, conv.threadType, text, {
          replyToId,
          filePath,
          filename,
          previewUrl,
        });
      }
      throw new Error(`Hội thoại thuộc phiên WebView trực tiếp: ${conv.platform}`);
    }

    case "send_reaction": {
      const convId = String(params.convId || "");
      const msgId = String(params.msgId || "");
      const cliMsgId = String(params.cliMsgId || "");
      const emoji = String(params.emoji || "");
      const remove = Boolean(params.remove);
      const conv = store.getConversation(convId);
      if (!conv) throw new Error("Không tìm thấy cuộc trò chuyện.");
      if (conv.platform === "zalo") {
        return await zalo.addReaction(
          conv.accountId,
          conv.peerId,
          conv.threadType,
          msgId,
          cliMsgId,
          emoji,
          remove
        );
      }
      // Optimistic local toggle for Telegram (server updateMessageReactions confirms right after)
      const res = store.toggleReaction(convId, msgId, remove ? "" : emoji, true, "", true);
      if (res?.messages) {
        reactionRollbackMap.set(`${convId}:${msgId}`, res.previousReactions);
        if (reactionRollbackMap.size > 100) {
          const oldest = reactionRollbackMap.keys().next().value;
          if (oldest) reactionRollbackMap.delete(oldest);
        }
        emitEvent("messages_updated", { convId, messages: res.messages });
      }
      return { ok: true };
    }

    case "mark_read": {
      const convId = String(params.convId || "");
      const conv = store.markConversationRead(convId);
      if (conv) {
        const acc = store.getAccount(conv.accountId);
        if (acc) emitEvent("account_updated", store.toPublicAccount(acc));
      }
      return { conversation: conv };
    }

    case "set_conversation_tags": {
      const convId = String(params.convId || "");
      const tags = Array.isArray(params.tags) ? params.tags : [];
      const conv = store.setConversationTags(convId, tags);
      if (!conv) throw new Error("Không tìm thấy cuộc trò chuyện.");
      return { conversation: conv };
    }

    case "zalo_start_qr":
      return await zalo.startQrLogin({ label: params.label || "" });

    case "zalo_retry_qr":
      return zalo.retryQrFlow(String(params.flowId || ""));

    case "zalo_login_credentials": {
      const account = await zalo.loginWithCredentials({
        label: params.label || "",
        cookie: params.cookie,
        imei: params.imei,
        userAgent: params.userAgent,
      });
      return { account };
    }

    case "telegram_start_qr": {
      const accountId = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
      const rawLabel = String(params.label || "").trim();
      pendingTelegramFlows.set(accountId, { accountId, rawLabel, createdAt: Date.now() });
      return { flowId: accountId, accountId };
    }

    case "telegram_add_webview_account": {
      const id = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
      const existingCount = store
        .listAccountsRaw()
        .filter((a) => a.platform === "telegram").length;
      const rawLabel = String(params.label || "").trim();
      const label = rawLabel || (existingCount === 0 ? "Telegram" : `Telegram #${existingCount + 1}`);
      const account = store.upsertAccount({
        id,
        platform: "telegram",
        mode: "webview",
        customLabel: Boolean(rawLabel),
        label,
        displayName: label,
        status: "connecting",
        unreadOverride: 0,
      });
      emitEvent("account_updated", account);
      return { account };
    }

    case "telegram_webview_sync": {
      const accountId = String(params.accountId || "");
      const data = params.data && typeof params.data === "object" ? params.data : {};

      if (data.kind === "qr_ready") {
        if (pendingTelegramFlows.has(accountId) && data.qrImage) {
          emitEvent("auth_flow", {
            flowId: accountId,
            platform: "telegram",
            state: "qr_ready",
            qrImage: String(data.qrImage),
            message:
              "Mở Telegram trên điện thoại (Cài đặt > Thiết bị > Liên kết thiết bị) và quét mã QR.",
          });
        }
        return { ok: true };
      }

      let acc = store.getAccount(accountId);
      if (!acc && pendingTelegramFlows.has(accountId)) {
        if (
          (data.kind === "auth_state" && data.state === "ready") ||
          (data.kind === "sync_snapshot" &&
            (data.selfUser || (Array.isArray(data.conversations) && data.conversations.length > 0)))
        ) {
          acc = promotePendingTelegramAccount(accountId);
        } else {
          return { ok: true };
        }
      }
      if (!acc || acc.platform !== "telegram") return { ok: false };

      switch (data.kind) {
        case "auth_state": {
          if (data.state === "wait_qr") {
            acc.status = "connecting";
            store.scheduleSave();
            emitEvent("account_updated", store.toPublicAccount(acc));
          } else if (data.state === "ready") {
            acc.status = "online";
            acc.error = null;
            acc.lastSyncAt = Date.now();
            store.scheduleSave();
            emitEvent("account_updated", store.toPublicAccount(acc));
            emitEvent("telegram_qr_authenticated", { accountId });
          }
          return { ok: true };
        }

        case "sync_snapshot": {
          if (data.selfUser && typeof data.selfUser === "object") {
            if (data.selfUser.displayName) {
              acc.displayName = String(data.selfUser.displayName);
              if (!acc.customLabel && (acc.label === "Telegram" || /^Telegram #\d+$/.test(acc.label || ""))) {
                acc.label = acc.displayName;
              }
            }
            if (data.selfUser.id) acc.externalUserId = String(data.selfUser.id);
            if (data.selfUser.phone) acc.phone = String(data.selfUser.phone);
            if (data.selfUser.avatar) acc.avatar = String(data.selfUser.avatar);
          }
          acc.status = "online";
          acc.error = null;
          acc.lastSyncAt = Date.now();

          if (Array.isArray(data.conversations)) {
            for (const c of data.conversations) {
              if (!c || !c.peerId) continue;
              store.upsertConversation({
                accountId,
                platform: "telegram",
                peerId: String(c.peerId),
                threadType: c.threadType || "user",
                title: c.title || String(c.peerId),
                avatar: c.avatar || "",
                lastMessageText: c.lastMessageText !== undefined ? String(c.lastMessageText) : undefined,
                lastMessageAt: Number(c.lastMessageAt || 0),
                lastMessageSender: c.lastMessageSender !== undefined ? String(c.lastMessageSender) : undefined,
                unreadCount: c.unreadCount !== undefined ? Number(c.unreadCount) : undefined,
                pinned: c.pinned !== undefined ? Boolean(c.pinned) : undefined,
                canSend: c.canSend !== undefined ? Boolean(c.canSend) : undefined,
                isMuted: c.isMuted !== undefined ? Boolean(c.isMuted) : undefined,
                isOnline: c.isOnline !== undefined ? Boolean(c.isOnline) : undefined,
                membersCount: c.membersCount !== undefined ? Number(c.membersCount) : undefined,
                isVerified: c.isVerified !== undefined ? Boolean(c.isVerified) : undefined,
              });
            }
          }

          if (Array.isArray(data.messages)) {
            for (const m of data.messages) {
              if (!m || !m.peerId || m.id === undefined) continue;
              store.mergeHistoryMessage({
                ...m,
                accountId,
                platform: "telegram",
                peerId: String(m.peerId),
              });
            }
          }

          store.scheduleSave();
          emitEvent("account_updated", store.toPublicAccount(acc));
          emitEvent("conversations_updated", { conversations: store.listConversations() });
          return { ok: true };
        }

        case "history_batch": {
          const peerId = String(data.peerId || "");
          if (!peerId) return { ok: false };
          const convId = store.makeConvId(accountId, peerId);
          if (Array.isArray(data.messages)) {
            for (const m of data.messages) {
              if (!m || m.id === undefined) continue;
              store.mergeHistoryMessage({
                ...m,
                convId,
                accountId,
                platform: "telegram",
                peerId,
              });
            }
          }
          store.scheduleSave();
          emitEvent("messages_updated", { convId, messages: store.getMessages(convId) });
          emitEvent("conversations_updated", { conversations: store.listConversations() });
          return { ok: true };
        }

        case "new_message": {
          const prevPub = store.toPublicAccount(acc);
          if (data.conversation && data.conversation.peerId) {
            store.upsertConversation({
              ...data.conversation,
              accountId,
              platform: "telegram",
              peerId: String(data.conversation.peerId),
            });
          }
          if (data.message && data.message.peerId && data.message.id !== undefined) {
            const shouldInc =
              data.incrementUnread !== undefined
                ? Boolean(data.incrementUnread)
                : !data.message.isSelf;
            const { message, conversation, replacedLocalId } = store.appendMessage(
              {
                ...data.message,
                accountId,
                platform: "telegram",
                peerId: String(data.message.peerId),
              },
              { incrementUnread: shouldInc }
            );
            emitEvent("message_new", {
              message,
              conversation,
              replaceLocalId: replacedLocalId || data.message.replaceLocalId || null,
            });
            const nextPub = store.toPublicAccount(acc);
            if (
              nextPub.unreadTotal !== prevPub.unreadTotal ||
              nextPub.conversationCount !== prevPub.conversationCount ||
              nextPub.status !== prevPub.status
            ) {
              emitEvent("account_updated", nextPub);
            }
          }
          return { ok: true };
        }

        case "avatar_ready": {
          const peerId = String(data.peerId || "");
          const avatarUrl = String(data.avatarUrl || "");
          if (!peerId || !avatarUrl) return { ok: false };
          const res = store.setPeerAvatar(accountId, peerId, avatarUrl, Boolean(data.isSelf));
          if (res.accountUpdated) {
            emitEvent("account_updated", res.accountUpdated);
          }
          if (res.convUpdated) {
            emitEvent("conversations_updated", { conversations: store.listConversations() });
          }
          for (const cid of res.updatedConvIds) {
            emitEvent("messages_updated", { convId: cid, messages: store.getMessages(cid) });
          }
          return { ok: true };
        }

        case "media_ready": {
          const peerId = String(data.peerId || "");
          const msgId = String(data.msgId || "");
          const mediaUrl = String(data.mediaUrl || "");
          if (!peerId || !msgId || !mediaUrl) return { ok: false };
          const convId = store.makeConvId(accountId, peerId);
          const updated = store.setMessageMediaUrl(convId, msgId, mediaUrl);
          if (updated) {
            emitEvent("messages_updated", { convId, messages: updated });
          }
          return { ok: true };
        }

        case "reactions_updated": {
          const peerId = String(data.peerId || "");
          const msgId = String(data.msgId || "");
          if (!peerId || !msgId) return { ok: false };
          const convId = store.makeConvId(accountId, peerId);
          reactionRollbackMap.delete(`${convId}:${msgId}`);
          const updated = store.setMessageReactions(convId, msgId, data.reactions || []);
          if (updated) {
            emitEvent("messages_updated", { convId, messages: updated });
          }
          return { ok: true };
        }

        case "reaction_failed": {
          const peerId = String(data.peerId || "");
          const msgId = String(data.msgId || "");
          const convId = peerId ? store.makeConvId(accountId, peerId) : "";
          const key = `${convId}:${msgId}`;
          if (convId && msgId && reactionRollbackMap.has(key)) {
            const prev = reactionRollbackMap.get(key);
            reactionRollbackMap.delete(key);
            const updated = store.setMessageReactions(convId, msgId, prev || []);
            if (updated) {
              emitEvent("messages_updated", { convId, messages: updated });
            }
          }
          emitEvent("reaction_failed", {
            accountId,
            peerId,
            convId,
            msgId,
            error: String(data.error || "Không thả được cảm xúc Telegram."),
          });
          return { ok: true };
        }

        case "library_snapshot": {
          const library = store.setTelegramLibrary(accountId, data);
          emitEvent("library_updated", { accountId, library });
          return { ok: true };
        }

        case "sticker_set_loaded": {
          const setId = String(data.setId || "");
          if (!setId) return { ok: false };
          const library = store.setStickerSetStickers(accountId, setId, data.stickers || []);
          emitEvent("library_updated", { accountId, library });
          return { ok: true };
        }

        case "library_media_ready": {
          const targetKind = String(data.targetKind || "");
          const itemId = String(data.itemId || "");
          const mediaUrl = String(data.mediaUrl || "");
          if (!targetKind || !itemId || !mediaUrl) return { ok: false };
          store.setLibraryMediaUrl(accountId, targetKind, itemId, mediaUrl);
          emitEvent("library_media_ready", {
            accountId,
            targetKind,
            itemId,
            mediaUrl,
          });
          return { ok: true };
        }

        case "gif_search_results": {
          emitEvent("gif_search_results", {
            accountId,
            query: String(data.query || ""),
            gifs: Array.isArray(data.gifs) ? data.gifs : [],
          });
          return { ok: true };
        }

        case "typing": {
          const peerId = String(data.peerId || "");
          if (!peerId) return { ok: false };
          const convId = store.makeConvId(accountId, peerId);
          emitEvent("typing", {
            convId,
            accountId,
            peerId,
            senderName: String(data.senderName || ""),
            active: Boolean(data.active),
          });
          return { ok: true };
        }

        case "user_status": {
          const peerId = String(data.peerId || "");
          if (!peerId) return { ok: false };
          const updated = store.setPeerOnline(accountId, peerId, Boolean(data.isOnline));
          if (updated) {
            emitEvent("conversations_updated", { conversations: store.listConversations() });
          }
          return { ok: true };
        }

        case "mute_state": {
          const peerId = String(data.peerId || "");
          if (!peerId) return { ok: false };
          const updated = store.setPeerMuted(accountId, peerId, Boolean(data.isMuted));
          if (updated) {
            emitEvent("conversations_updated", { conversations: store.listConversations() });
            emitEvent("account_updated", store.toPublicAccount(acc));
          }
          return { ok: true };
        }

        case "messages_deleted": {
          const peerId = String(data.peerId || "");
          const msgIds = Array.isArray(data.msgIds) ? data.msgIds : [];
          const affected = store.deleteMessages(accountId, peerId, msgIds);
          for (const cid of affected) {
            emitEvent("messages_updated", { convId: cid, messages: store.getMessages(cid) });
          }
          return { ok: true };
        }

        case "read_state": {
          const peerId = String(data.peerId || "");
          const convId = store.makeConvId(accountId, peerId);
          const conv = store.getConversation(convId);
          if (conv) {
            conv.unreadCount = Math.max(0, Number(data.unreadCount || 0));
            store.scheduleSave();
            emitEvent("conversations_updated", { conversations: store.listConversations() });
            emitEvent("account_updated", store.toPublicAccount(acc));
          }
          return { ok: true };
        }

        case "send_failed": {
          const peerId = String(data.peerId || "");
          const convId = peerId ? store.makeConvId(accountId, peerId) : "";
          const localId = String(data.localId || "");
          if (convId && localId && store.removeMessage(convId, localId)) {
            emitEvent("messages_updated", { convId, messages: store.getMessages(convId) });
          }
          emitEvent("send_failed", {
            accountId,
            peerId,
            convId,
            error: String(data.error || "Không gửi được tin nhắn Telegram."),
          });
          return { ok: true };
        }

        default:
          return { ok: false };
      }
    }

    case "account_update_webview_meta": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (!acc || acc.mode !== "webview") return { account: null };
      const prevPub = store.toPublicAccount(acc);
      if (params.status) acc.status = String(params.status);
      if (params.unreadCount !== undefined) {
        acc.unreadOverride = Math.max(0, Number(params.unreadCount) || 0);
      }
      if (acc.status === "online") acc.lastSyncAt = Date.now();
      const pub = store.toPublicAccount(acc);
      const changed =
        pub.status !== prevPub.status ||
        pub.unreadTotal !== prevPub.unreadTotal ||
        pub.conversationCount !== prevPub.conversationCount;
      if (changed) {
        store.scheduleSave();
        emitEvent("account_updated", pub);
      }
      return { account: pub };
    }

    case "auth_cancel": {
      const flowId = String(params.flowId || "");
      if (pendingTelegramFlows.has(flowId)) {
        pendingTelegramFlows.delete(flowId);
        return { flowId, cancelled: true, closeWebviewId: flowId };
      }
      const cancelled = zalo.cancelFlow(flowId);
      return { flowId, cancelled };
    }

    case "account_sync": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (!acc) throw new Error("Không tìm thấy tài khoản.");
      if (acc.platform === "zalo") return await zalo.syncAccount(accountId);
      return { synced: true };
    }

    case "account_reconnect": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (!acc) throw new Error("Không tìm thấy tài khoản.");
      if (acc.platform === "zalo") {
        if (!acc.credentials) throw new Error("Thiếu thông tin phiên Zalo đã lưu.");
        const account = await zalo.connectWithCredentials(accountId, acc.credentials, acc.label);
        return { account };
      }
      return { account: store.toPublicAccount(acc) };
    }

    case "account_remove": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (acc?.platform === "zalo") await zalo.disconnectAccount(accountId);
      const removed = store.removeAccount(accountId);
      emitEvent("account_removed", {
        accountId,
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
      });
      return { removed };
    }

    case "shutdown": {
      await zalo.shutdown();
      store.saveNow();
      setTimeout(() => process.exit(0), 30);
      return { ok: true };
    }

    default:
      throw new Error(`Phương thức không tồn tại: ${method}`);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    sendJson({ id: null, ok: false, error: `Invalid JSON: ${err.message}` });
    return;
  }

  const id = req.id ?? null;
  try {
    const result = await dispatch(req.method, req.params || {});
    sendJson({ id, ok: true, result });
  } catch (err) {
    sendJson({ id, ok: false, error: err?.message || String(err) });
  }
});

rl.on("close", async () => {
  await zalo.shutdown();
  store.saveNow();
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[sidecar] uncaughtException: ${err?.stack || err}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[sidecar] unhandledRejection: ${err?.stack || err}\n`);
});

emitEvent("ready", { pid: process.pid, dataDir });
if (!noAutoReconnect) {
  zalo.reconnectSavedAccounts();
}
