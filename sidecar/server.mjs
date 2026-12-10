// Redirect all accidental console.log/info/warn to stderr so stdout stays 100% pure JSON-RPC NDJSON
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
import { TelegramAdapter } from "./telegram-adapter.mjs";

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
const telegram = new TelegramAdapter(store, emitEvent);

async function dispatch(method, params = {}) {
  switch (method) {
    case "ping":
      return { pong: true, pid: process.pid, dataDir };

    case "get_state":
      return {
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
        telegramConfig: store.getPublicTelegramConfig(),
      };

    case "get_messages": {
      const convId = String(params.convId || "");
      const conv = store.getConversation(convId);
      if (!conv) return { convId, messages: [] };
      if (conv.platform === "telegram" && params.refresh !== false) {
        try {
          const messages = await telegram.fetchHistory(conv.accountId, conv.peerId, params.limit || 50);
          return { convId, messages };
        } catch (err) {
          process.stderr.write(`[bridge] telegram fetchHistory failed: ${err.message}\n`);
        }
      }
      return { convId, messages: store.getMessages(convId) };
    }

    case "send_message": {
      const convId = String(params.convId || "");
      const text = String(params.text || "").trim();
      if (!text) throw new Error("Nội dung tin nhắn không được để trống.");
      const conv = store.getConversation(convId);
      if (!conv) throw new Error("Không tìm thấy cuộc trò chuyện.");
      if (conv.platform === "zalo") {
        return await zalo.sendMessage(conv.accountId, conv.peerId, conv.threadType, text);
      }
      if (conv.platform === "telegram") {
        return await telegram.sendMessage(conv.accountId, conv.peerId, text);
      }
      throw new Error(`Nền tảng không hỗ trợ: ${conv.platform}`);
    }

    case "mark_read": {
      const convId = String(params.convId || "");
      const conv = store.markConversationRead(convId);
      if (conv && conv.platform === "telegram") {
        await telegram.markRead(conv.accountId, conv.peerId);
      }
      if (conv) {
        const pub = store.toPublicAccount(store.getAccount(conv.accountId));
        emitEvent("account_updated", pub);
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

    case "telegram_add_webview_account": {
      const id = `tg_web_${crypto.randomBytes(5).toString("hex")}`;
      const existingWebCount = store
        .listAccountsRaw()
        .filter((a) => a.platform === "telegram").length;
      const rawLabel = String(params.label || "").trim();
      const label = rawLabel || (existingWebCount === 0 ? "Telegram" : `Telegram #${existingWebCount + 1}`);
      const account = store.upsertAccount({
        id,
        platform: "telegram",
        mode: "webview",
        label,
        displayName: label,
        status: "connecting",
        unreadOverride: 0,
      });
      emitEvent("account_updated", account);
      return { account };
    }

    case "account_update_webview_meta": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (!acc || acc.mode !== "webview") return { account: null };
      if (params.status) acc.status = String(params.status);
      if (params.unreadCount !== undefined) acc.unreadOverride = Math.max(0, Number(params.unreadCount) || 0);
      if (acc.status === "online") acc.lastSyncAt = Date.now();
      store.scheduleSave();
      const pub = store.toPublicAccount(acc);
      emitEvent("account_updated", pub);
      return { account: pub };
    }

    case "telegram_save_api_config": {
      const apiId = Number(params.apiId);
      const apiHash = String(params.apiHash || "").trim();
      if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
        throw new Error("API ID phải là số nguyên dương và API Hash không được rỗng.");
      }
      return { telegramConfig: store.setTelegramConfig(apiId, apiHash) };
    }

    case "telegram_start_qr":
      return await telegram.startQrLogin({
        label: params.label || "",
        apiId: params.apiId,
        apiHash: params.apiHash,
      });

    case "telegram_start_phone":
      return await telegram.startPhoneLogin({
        label: params.label || "",
        phoneNumber: params.phoneNumber,
        apiId: params.apiId,
        apiHash: params.apiHash,
      });

    case "auth_submit_input":
      return telegram.submitAuthInput(String(params.flowId || ""), {
        code: params.code,
        password: params.password,
      });

    case "auth_cancel": {
      const flowId = String(params.flowId || "");
      const cancelled = zalo.cancelFlow(flowId) || telegram.cancelFlow(flowId);
      return { flowId, cancelled };
    }

    case "account_sync": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (!acc) throw new Error("Không tìm thấy tài khoản.");
      if (acc.platform === "zalo") return await zalo.syncAccount(accountId);
      if (acc.platform === "telegram") return await telegram.syncAccount(accountId);
      throw new Error(`Nền tảng không hỗ trợ: ${acc.platform}`);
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
      if (acc.platform === "telegram") {
        const account = await telegram.connectSavedAccount(accountId);
        return { account };
      }
      throw new Error(`Nền tảng không hỗ trợ: ${acc.platform}`);
    }

    case "account_remove": {
      const accountId = String(params.accountId || "");
      const acc = store.getAccount(accountId);
      if (acc?.platform === "zalo") await zalo.disconnectAccount(accountId);
      if (acc?.platform === "telegram") await telegram.disconnectAccount(accountId);
      const removed = store.removeAccount(accountId);
      emitEvent("account_removed", {
        accountId,
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
      });
      return { removed };
    }

    case "shutdown": {
      await Promise.allSettled([zalo.shutdown(), telegram.shutdown()]);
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
  await Promise.allSettled([zalo.shutdown(), telegram.shutdown()]);
  store.saveNow();
  process.exit(0);
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[sidecar] uncaughtException: ${err?.stack || err}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[sidecar] unhandledRejection: ${err?.stack || err}\n`);
});

// Announce readiness immediately, then reconnect saved accounts asynchronously
emitEvent("ready", { pid: process.pid, dataDir });
if (!noAutoReconnect) {
  zalo.reconnectSavedAccounts();
  telegram.reconnectSavedAccounts();
}
