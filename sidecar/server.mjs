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

async function dispatch(method, params = {}) {
  switch (method) {
    case "ping":
      return { pong: true, pid: process.pid, dataDir };

    case "get_state":
      return {
        accounts: store.listPublicAccounts(),
        conversations: store.listConversations(),
      };

    case "get_messages": {
      const convId = String(params.convId || "");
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
      throw new Error(`Hội thoại thuộc phiên WebView trực tiếp: ${conv.platform}`);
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

    case "telegram_add_webview_account": {
      // 16 random bytes (32 hex chars) maps 1:1 to a 16-byte WebView2 profile_identifier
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
      if (params.unreadCount !== undefined) {
        acc.unreadOverride = Math.max(0, Number(params.unreadCount) || 0);
      }
      if (acc.status === "online") acc.lastSyncAt = Date.now();
      store.scheduleSave();
      const pub = store.toPublicAccount(acc);
      emitEvent("account_updated", pub);
      return { account: pub };
    }

    case "auth_cancel": {
      const flowId = String(params.flowId || "");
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
