// Redirect accidental console output to stderr so stdout remains pure NDJSON
function formatLogArg(arg) {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

const writeErr = (...args) => {
  try {
    process.stderr.write(`${args.map(formatLogArg).join(" ")}\n`);
  } catch {}
};
console.log = writeErr;
console.info = writeErr;
console.warn = writeErr;
console.debug = writeErr;

import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { UnifiedStore, errorMessage, sanitizeConversationPatch } from "./store.mjs";
import { TelegramSyncController } from "./telegram.mjs";
import { ZaloAdapter } from "./zalo.mjs";

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const dataDir = parseArg("--data-dir", path.join(os.tmpdir(), "ztchat-data"));
const noAutoReconnect = process.argv.includes("--no-auto-reconnect");

function writeStdoutJson(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch (err) {
    process.stderr.write(`[sidecar] stdout write failed: ${errorMessage(err)}\n`);
  }
}

function emitBridgeEvent(event, payload) {
  writeStdoutJson({ event, payload });
}

const store = new UnifiedStore(dataDir);
const zalo = new ZaloAdapter(store, emitBridgeEvent);
const telegram = new TelegramSyncController(store, emitBridgeEvent);

let shutdownPromise = null;
function shutdownEngineOnce() {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      try {
        await zalo.shutdown();
      } catch (err) {
        process.stderr.write(`[sidecar] zalo shutdown error: ${errorMessage(err)}\n`);
      }
      store.saveNow();
    })();
  }
  return shutdownPromise;
}

function requireConversation(convId, errMsg = "Không tìm thấy cuộc trò chuyện.") {
  const conv = store.getConversation(String(convId || ""));
  if (!conv) throw new Error(errMsg);
  return conv;
}

function requireZaloConversation(convId, errMsg = "Không tìm thấy hội thoại Zalo.") {
  const conv = store.getConversation(String(convId || ""));
  if (!conv || conv.platform !== "zalo") throw new Error(errMsg);
  return conv;
}

function requireAccount(accountId) {
  const acc = store.getAccount(String(accountId || ""));
  if (!acc) throw new Error("Không tìm thấy tài khoản.");
  return acc;
}

async function dispatchRpcMethod(method, params = {}) {
  switch (method) {
    case "ping":
      return { pong: true, pid: process.pid, dataDir };

    case "get_state":
      return {
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
        libraries: store.getAllLibraries(),
        folders: store.getAllFolders(),
        pinnedMessages: store.getAllPinnedMessages(),
        quickReplies: store.listQuickReplies(),
      };

    case "get_messages": {
      const convId = String(params.convId || "");
      return { convId, messages: store.getMessages(convId) };
    }

    case "send_message": {
      const text = String(params.text || "").trim();
      const filePath = params.filePath ? String(params.filePath) : null;
      const filename = params.filename ? String(params.filename) : null;
      const previewUrl = params.previewUrl ? String(params.previewUrl) : null;
      const replyToId = params.replyToId ? String(params.replyToId) : null;

      if (!text && !filePath) {
        throw new Error("Nội dung tin nhắn không được để trống.");
      }
      const conv = requireConversation(params.convId);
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
      const conv = requireConversation(convId);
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
      return telegram.toggleOptimisticReaction(convId, msgId, emoji, remove);
    }

    case "mark_read": {
      const convId = String(params.convId || "");
      const hadUnread = (store.getConversation(convId)?.unreadCount || 0) > 0;
      const conv = store.markConversationRead(convId);
      if (conv) {
        if (hadUnread) {
          const acc = store.getAccount(conv.accountId);
          if (acc) emitBridgeEvent("account_updated", store.toPublicAccount(acc));
        }
        if (conv.platform === "zalo") {
          zalo.markConversationSeen(conv.accountId, conv.peerId, conv.threadType).catch(() => {});
        }
      }
      return { conversation: conv };
    }

    case "upsert_conversation": {
      const accountId = String(params.accountId || "");
      const peerId = String(params.peerId || "");
      if (!accountId || !peerId) throw new Error("Thiếu accountId hoặc peerId.");
      const conv = store.upsertConversation(
        sanitizeConversationPatch(params, {
          accountId,
          platform: String(params.platform || "telegram"),
          defaultCanSend: true,
        })
      );
      emitBridgeEvent("conversations_updated", { conversations: store.listConversations() });
      return { conversation: conv };
    }

    case "set_conversation_tags": {
      const convId = String(params.convId || "");
      const tags = Array.isArray(params.tags) ? params.tags : [];
      const conv = store.setConversationTags(convId, tags);
      if (!conv) throw new Error("Không tìm thấy cuộc trò chuyện.");
      return { conversation: conv };
    }

    case "quick_replies_save": {
      const quickReplies = store.upsertQuickReply({
        id: params.id,
        shortcut: params.shortcut,
        title: params.title,
        text: params.text,
        source: params.source || "local",
      });
      emitBridgeEvent("quick_replies_updated", { quickReplies });
      return { quickReplies };
    }

    case "quick_replies_delete": {
      const quickReplies = store.deleteQuickReply(params.id);
      emitBridgeEvent("quick_replies_updated", { quickReplies });
      return { quickReplies };
    }

    case "zalo_undo_or_delete": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.undoOrDeleteMessage(
        conv.accountId,
        conv.peerId,
        conv.threadType,
        params.msgId,
        params.cliMsgId,
        params.uidFrom,
        Boolean(params.recall)
      );
    }

    case "zalo_forward_message": {
      const conv = requireZaloConversation(params.targetConvId, "Không tìm thấy hội thoại đích Zalo.");
      return await zalo.forwardMessage(conv.accountId, [conv.peerId], conv.threadType, params.text);
    }

    case "zalo_toggle_pin": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.togglePinConversation(
        conv.accountId,
        conv.peerId,
        conv.threadType,
        Boolean(params.pinned)
      );
    }

    case "zalo_set_mute": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.setMuteConversation(
        conv.accountId,
        conv.peerId,
        conv.threadType,
        Boolean(params.mute)
      );
    }

    case "zalo_mark_unread": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.markUnread(
        conv.accountId,
        conv.peerId,
        conv.threadType,
        Boolean(params.unread)
      );
    }

    case "zalo_send_typing": {
      const conv = store.getConversation(String(params.convId || ""));
      if (!conv || conv.platform !== "zalo") return { ok: false };
      return await zalo.sendTyping(conv.accountId, conv.peerId, conv.threadType);
    }

    case "zalo_fetch_chat_info": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.fetchChatInfo(conv.accountId, conv.peerId, conv.threadType);
    }

    case "zalo_find_user":
      return await zalo.findUserByPhone(String(params.accountId || ""), String(params.phone || ""));

    case "zalo_search_stickers":
      return await zalo.searchStickers(
        String(params.accountId || ""),
        String(params.keyword || "")
      );

    case "zalo_send_sticker": {
      const conv = requireZaloConversation(params.convId);
      return await zalo.sendSticker(
        conv.accountId,
        conv.peerId,
        conv.threadType,
        params.sticker || {}
      );
    }

    case "conv_set_pinned_messages": {
      const convId = String(params.convId || "");
      const pinned = store.setPinnedMessages(convId, params.messages || []);
      emitBridgeEvent("pinned_messages_updated", { convId, pinned });
      return { pinned };
    }

    case "zalo_start_qr":
      return await zalo.startQrLogin({ label: params.label || "" });

    case "zalo_login_credentials": {
      const account = await zalo.loginWithCredentials({
        label: params.label || "",
        cookie: params.cookie,
        imei: params.imei,
        userAgent: params.userAgent,
      });
      return { account };
    }

    case "telegram_start_qr":
      return telegram.startQrFlow(params.label || "");

    case "telegram_add_webview_account":
      return telegram.addWebviewAccount(params.label || "");

    case "telegram_webview_sync":
      return telegram.handleWebviewSync(
        String(params.accountId || ""),
        params.data && typeof params.data === "object" ? params.data : {}
      );

    case "account_update_webview_meta":
      return telegram.updateWebviewMeta(String(params.accountId || ""), params);

    case "auth_cancel": {
      const flowId = String(params.flowId || "");
      const tgCancel = telegram.cancelFlow(flowId);
      if (tgCancel) return tgCancel;
      return { flowId, cancelled: zalo.cancelFlow(flowId) };
    }

    case "account_sync": {
      const acc = requireAccount(params.accountId);
      if (acc.platform === "zalo") return await zalo.syncAccount(acc.id);
      return { synced: true };
    }

    case "account_reconnect": {
      const acc = requireAccount(params.accountId);
      if (acc.platform === "zalo") {
        if (!acc.credentials) throw new Error("Thiếu thông tin phiên Zalo đã lưu.");
        const account = await zalo.connectWithCredentials(acc.id, acc.credentials, acc.label);
        return { account };
      }
      return { account: store.toPublicAccount(acc) };
    }

    case "account_remove": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (acc?.platform === "zalo") {
        await zalo.disconnectAccount(accountId, { purgeCaches: true });
      }
      telegram.cleanupAccount(accountId);
      const removed = store.removeAccount(accountId);
      emitBridgeEvent("account_removed", {
        accountId,
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
      });
      return { removed };
    }

    case "compact_memory": {
      const aggressive = Boolean(params.aggressive);
      try {
        zalo.compactCaches(aggressive);
        await store.flush();
        if (typeof global.gc === "function") {
          global.gc();
          if (aggressive) global.gc();
        }
      } catch {}
      const mem = process.memoryUsage();
      return {
        ok: true,
        heapUsedMB: Math.round((mem.heapUsed / 1048576) * 10) / 10,
        rssMB: Math.round((mem.rss / 1048576) * 10) / 10,
      };
    }

    case "shutdown":
      await shutdownEngineOnce();
      setTimeout(() => process.exit(0), 30);
      return { ok: true };

    default:
      throw new Error(`Phương thức không tồn tại: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    writeStdoutJson({ id: null, ok: false, error: `Invalid JSON: ${errorMessage(err)}` });
    return;
  }

  if (!req || typeof req !== "object" || Array.isArray(req)) {
    writeStdoutJson({ id: null, ok: false, error: "Invalid RPC request object" });
    return;
  }

  const id = req.id ?? null;
  const params =
    req.params && typeof req.params === "object" && !Array.isArray(req.params) ? req.params : {};
  try {
    const result = await dispatchRpcMethod(req.method, params);
    writeStdoutJson({ id, ok: true, result });
  } catch (err) {
    writeStdoutJson({ id, ok: false, error: errorMessage(err) });
  }
});

rl.on("close", async () => {
  await shutdownEngineOnce();
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[sidecar] uncaughtException: ${err?.stack || err}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[sidecar] unhandledRejection: ${err?.stack || err}\n`);
});

emitBridgeEvent("ready", { pid: process.pid, dataDir });
if (!noAutoReconnect) {
  zalo.reconnectSavedAccounts();
}
