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

import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { UnifiedStore } from "./store.mjs";
import { TelegramSyncController } from "./telegram-sync.mjs";
import { ZaloAdapter } from "./zalo-adapter.mjs";

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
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
const telegram = new TelegramSyncController(store, emitEvent);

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
      return telegram.toggleOptimisticReaction(convId, msgId, emoji, remove);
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

    case "upsert_conversation": {
      const accountId = String(params.accountId || "");
      const peerId = String(params.peerId || "");
      if (!accountId || !peerId) throw new Error("Thiếu accountId hoặc peerId.");
      const conv = store.upsertConversation({
        accountId,
        platform: String(params.platform || "telegram"),
        peerId,
        threadType: String(params.threadType || "user"),
        title: String(params.title || peerId),
        username: params.username !== undefined ? String(params.username) : undefined,
        isBot: params.isBot !== undefined ? Boolean(params.isBot) : undefined,
        isArchived: params.isArchived !== undefined ? Boolean(params.isArchived) : undefined,
        avatar: String(params.avatar || ""),
        canSend: params.canSend !== undefined ? Boolean(params.canSend) : true,
        membersCount: params.membersCount !== undefined ? Number(params.membersCount) : undefined,
        isVerified: params.isVerified !== undefined ? Boolean(params.isVerified) : undefined,
      });
      emitEvent("conversations_updated", { conversations: store.listConversations() });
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

    case "shutdown":
      await zalo.shutdown();
      store.saveNow();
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
