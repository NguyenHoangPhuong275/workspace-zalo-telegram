import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { UnifiedStore } from "./store.mjs";
import { extractZaloMessagePayload } from "./zalo-adapter.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zalo-tg-sidecar-test-"));
}

test("UnifiedStore persists state and never exposes credentials in public account objects", () => {
  const dir = makeTempDir();
  try {
    const store = new UnifiedStore(dir);
    store.setTelegramConfig(123456, "abcdef1234567890");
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

    // Reload from disk
    const reloaded = new UnifiedStore(dir);
    assert.equal(reloaded.getPublicTelegramConfig().configured, true);
    assert.equal(reloaded.getPublicTelegramConfig().apiId, 123456);
    const accs = reloaded.listPublicAccounts();
    assert.equal(accs.length, 1);
    assert.equal(accs[0].unreadTotal, 1);
    assert.equal(accs[0].status, "offline"); // cold start resets to offline until reconnected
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
  });
  const photo = extractZaloMessagePayload({
    msgType: "chat.photo",
    content: { title: "Ảnh gửi", description: "", href: "https://example.com/a.jpg", thumb: "" },
  });
  assert.equal(photo.mediaType, "Ảnh");
  assert.equal(photo.mediaUrl, "https://example.com/a.jpg");
});

test("sidecar JSON-RPC handles ping, state, telegram config, and live Zalo QR generation + cancel", async () => {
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
    assert.equal(state.telegramConfig.configured, false);

    const cfgRes = await rpc("telegram_save_api_config", { apiId: 999999, apiHash: "0123456789abcdef0123456789abcdef" });
    assert.equal(cfgRes.telegramConfig.configured, true);

    // 1-click Telegram WebView account creation & unread badge metadata update
    const tgWeb = await rpc("telegram_add_webview_account", { label: "Telegram Nhanh" });
    assert.equal(tgWeb.account.platform, "telegram");
    assert.equal(tgWeb.account.mode, "webview");
    assert.equal(tgWeb.account.label, "Telegram Nhanh");
    const tgMeta = await rpc("account_update_webview_meta", {
      accountId: tgWeb.account.id,
      status: "online",
      unreadCount: 4,
    });
    assert.equal(tgMeta.account.status, "online");
    assert.equal(tgMeta.account.unreadTotal, 4);

    // Live Zalo QR generation via zca-js
    const qrStart = await rpc("zalo_start_qr", { label: "Zalo Test" });
    assert.ok(qrStart.flowId.startsWith("zalo_qr_"));

    const qrEvent = await waitForEvent(
      (e) => e.event === "auth_flow" && e.payload.flowId === qrStart.flowId && (e.payload.state === "qr_ready" || e.payload.state === "error"),
      15000
    );
    assert.equal(qrEvent.payload.state, "qr_ready", `Expected qr_ready, got: ${JSON.stringify(qrEvent.payload)}`);
    assert.ok(qrEvent.payload.qrImage.startsWith("data:image/png;base64,"));
    assert.ok(qrEvent.payload.qrImage.length > 500);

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
