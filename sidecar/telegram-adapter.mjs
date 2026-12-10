import crypto from "node:crypto";
import { createRequire } from "node:module";
import QRCode from "qrcode";

const require = createRequire(import.meta.url);
const { TelegramClient, sessions } = require("telegram");
const { NewMessage } = require("telegram/events");
const { Logger, LogLevel } = require("telegram/extensions/Logger");

const { StringSession } = sessions;

function detectTelegramMediaType(msg) {
  if (!msg?.media) return null;
  if (msg.photo) return "Ảnh";
  if (msg.video) return "Video";
  if (msg.voice) return "Tin nhắn thoại";
  if (msg.sticker) return "Sticker";
  if (msg.gif) return "GIF";
  if (msg.document) return "Tệp";
  if (msg.webPreview) return "Liên kết";
  if (msg.poll) return "Bình chọn";
  return "Media";
}

function formatTelegramSenderName(sender, fallbackId) {
  if (!sender) return fallbackId ? String(fallbackId) : "";
  const first = sender.firstName || "";
  const last = sender.lastName || "";
  const full = `${first} ${last}`.trim();
  if (full) return full;
  if (sender.title) return sender.title;
  if (sender.username) return `@${sender.username}`;
  return fallbackId ? String(fallbackId) : "";
}

function getPeerIdFromMessage(msg) {
  if (msg.chatId !== undefined && msg.chatId !== null) {
    return msg.chatId.toString();
  }
  const peer = msg.peerId;
  if (!peer) return "";
  if (peer.userId !== undefined) return peer.userId.toString();
  if (peer.chatId !== undefined) return `-${peer.chatId.toString()}`;
  if (peer.channelId !== undefined) return `-100${peer.channelId.toString()}`;
  return "";
}

export class TelegramAdapter {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.clients = new Map(); // accountId -> { client, ownId, peerMap: Map<peerId, inputEntity> }
    this.pendingFlows = new Map(); // flowId -> { client, cancelled, waiters }
  }

  _resolveApiCreds(apiId, apiHash) {
    const saved = this.store.getTelegramConfig();
    const resolvedId = Number(apiId || saved.apiId || 0);
    const resolvedHash = String(apiHash || saved.apiHash || "").trim();
    if (!Number.isInteger(resolvedId) || resolvedId <= 0 || !resolvedHash) {
      throw new Error("Cần nhập Telegram API ID và API Hash (lấy tại my.telegram.org) trước khi thêm tài khoản.");
    }
    this.store.setTelegramConfig(resolvedId, resolvedHash);
    return { apiId: resolvedId, apiHash: resolvedHash };
  }

  _createClient(sessionString, apiId, apiHash) {
    const silentLogger = new Logger(LogLevel.NONE);
    return new TelegramClient(new StringSession(sessionString || ""), apiId, apiHash, {
      connectionRetries: 5,
      baseLogger: silentLogger,
    });
  }

  async reconnectSavedAccounts() {
    const saved = this.store.listAccountsRaw().filter((a) => a.platform === "telegram" && a.credentials?.sessionString);
    for (const acc of saved) {
      this.connectSavedAccount(acc.id).catch((err) => {
        const pub = this.store.setAccountStatus(acc.id, "error", err.message || String(err));
        if (pub) this.emitEvent("account_updated", pub);
      });
    }
  }

  async connectSavedAccount(accountId) {
    const acc = this.store.getAccount(accountId);
    if (!acc || !acc.credentials?.sessionString) {
      throw new Error("Không tìm thấy phiên đăng nhập Telegram đã lưu.");
    }
    const { apiId, apiHash, sessionString } = acc.credentials;
    const pubConnecting = this.store.setAccountStatus(accountId, "connecting", null);
    if (pubConnecting) this.emitEvent("account_updated", pubConnecting);

    const client = this._createClient(sessionString, Number(apiId), String(apiHash));
    await client.connect();
    const authorized = await client.checkAuthorization();
    if (!authorized) {
      await client.disconnect();
      throw new Error("Phiên Telegram đã hết hạn. Vui lòng đăng nhập lại.");
    }
    return await this._finalizeClient(client, { apiId: Number(apiId), apiHash: String(apiHash) }, acc.label, accountId);
  }

  _createWaiter(flow, kind) {
    return new Promise((resolve, reject) => {
      flow.waiters[kind] = { resolve, reject };
    });
  }

  async startQrLogin({ label = "", apiId, apiHash } = {}) {
    const creds = this._resolveApiCreds(apiId, apiHash);
    const flowId = `tg_qr_${crypto.randomBytes(6).toString("hex")}`;
    const client = this._createClient("", creds.apiId, creds.apiHash);
    const flow = {
      flowId,
      platform: "telegram",
      client,
      cancelled: false,
      waiters: {},
    };
    this.pendingFlows.set(flowId, flow);

    (async () => {
      try {
        await client.connect();
        await client.signInUserWithQrCode(creds, {
          qrCode: async ({ token, expires }) => {
            if (flow.cancelled) {
              throw new Error("AUTH_USER_CANCEL");
            }
            const loginUrl = `tg://login?token=${Buffer.from(token).toString("base64url")}`;
            const qrImage = await QRCode.toDataURL(loginUrl, {
              width: 260,
              margin: 2,
              color: { dark: "#0D1014", light: "#FFFFFF" },
            });
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "qr_ready",
              qrImage,
              expiresAt: Number(expires || 0) * 1000,
              message: "Mở Telegram trên điện thoại → Settings → Devices → Link Desktop Device để quét mã QR.",
            });
          },
          password: async (hint) => {
            if (flow.cancelled) throw new Error("AUTH_USER_CANCEL");
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "need_password",
              passwordHint: hint || "",
              message: hint
                ? `Tài khoản bật xác thực 2 bước (Gợi ý: ${hint}). Nhập mật khẩu 2FA.`
                : "Tài khoản bật xác thực 2 bước. Nhập mật khẩu 2FA.",
            });
            return await this._createWaiter(flow, "password");
          },
          onError: async (err) => {
            const msg = err?.message || String(err);
            if (msg === "AUTH_USER_CANCEL" || flow.cancelled) return true;
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "error",
              error: msg,
              message: `Lỗi xác thực Telegram: ${msg}`,
            });
            return true;
          },
        });

        this.pendingFlows.delete(flowId);
        if (flow.cancelled) {
          await client.disconnect().catch(() => {});
          return;
        }
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "authenticating",
          message: "Đăng nhập thành công. Đang đồng bộ hội thoại Telegram...",
        });
        const pub = await this._finalizeClient(client, creds, label);
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "success",
          account: pub,
          message: `Đã thêm tài khoản Telegram: ${pub.displayName}`,
        });
      } catch (err) {
        this.pendingFlows.delete(flowId);
        await client.disconnect().catch(() => {});
        const msg = err?.message || String(err);
        if (flow.cancelled || msg === "AUTH_USER_CANCEL") {
          this.emitEvent("auth_flow", {
            flowId,
            platform: "telegram",
            state: "cancelled",
            message: "Đã hủy đăng nhập Telegram.",
          });
          return;
        }
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "error",
          error: msg,
          message: `Lỗi đăng nhập Telegram: ${msg}`,
        });
      }
    })();

    return { flowId, platform: "telegram" };
  }

  async startPhoneLogin({ label = "", phoneNumber, apiId, apiHash } = {}) {
    const phone = String(phoneNumber || "").trim();
    if (!phone) {
      throw new Error("Vui lòng nhập số điện thoại Telegram (ví dụ: +84901234567).");
    }
    const creds = this._resolveApiCreds(apiId, apiHash);
    const flowId = `tg_phone_${crypto.randomBytes(6).toString("hex")}`;
    const client = this._createClient("", creds.apiId, creds.apiHash);
    const flow = {
      flowId,
      platform: "telegram",
      client,
      cancelled: false,
      waiters: {},
    };
    this.pendingFlows.set(flowId, flow);

    (async () => {
      try {
        await client.connect();
        await client.signInUser(creds, {
          phoneNumber: async () => phone,
          phoneCode: async (isCodeViaApp) => {
            if (flow.cancelled) throw new Error("AUTH_USER_CANCEL");
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "need_code",
              isCodeViaApp: Boolean(isCodeViaApp),
              message: isCodeViaApp
                ? "Mã OTP đã được gửi vào ứng dụng Telegram của bạn. Nhập mã OTP bên dưới."
                : "Mã OTP đã được gửi qua SMS. Nhập mã OTP bên dưới.",
            });
            return await this._createWaiter(flow, "code");
          },
          password: async (hint) => {
            if (flow.cancelled) throw new Error("AUTH_USER_CANCEL");
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "need_password",
              passwordHint: hint || "",
              message: hint
                ? `Tài khoản bật xác thực 2 bước (Gợi ý: ${hint}). Nhập mật khẩu 2FA.`
                : "Tài khoản bật xác thực 2 bước. Nhập mật khẩu 2FA.",
            });
            return await this._createWaiter(flow, "password");
          },
          onError: async (err) => {
            const msg = err?.message || String(err);
            if (msg === "AUTH_USER_CANCEL" || flow.cancelled) return true;
            this.emitEvent("auth_flow", {
              flowId,
              platform: "telegram",
              state: "error",
              error: msg,
              message: `Lỗi xác thực Telegram: ${msg}`,
            });
            return true;
          },
        });

        this.pendingFlows.delete(flowId);
        if (flow.cancelled) {
          await client.disconnect().catch(() => {});
          return;
        }
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "authenticating",
          message: "Đăng nhập thành công. Đang đồng bộ hội thoại Telegram...",
        });
        const pub = await this._finalizeClient(client, creds, label);
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "success",
          account: pub,
          message: `Đã thêm tài khoản Telegram: ${pub.displayName}`,
        });
      } catch (err) {
        this.pendingFlows.delete(flowId);
        await client.disconnect().catch(() => {});
        const msg = err?.message || String(err);
        if (flow.cancelled || msg === "AUTH_USER_CANCEL") {
          this.emitEvent("auth_flow", {
            flowId,
            platform: "telegram",
            state: "cancelled",
            message: "Đã hủy đăng nhập Telegram.",
          });
          return;
        }
        this.emitEvent("auth_flow", {
          flowId,
          platform: "telegram",
          state: "error",
          error: msg,
          message: `Lỗi đăng nhập Telegram: ${msg}`,
        });
      }
    })();

    return { flowId, platform: "telegram" };
  }

  submitAuthInput(flowId, { code, password } = {}) {
    const flow = this.pendingFlows.get(flowId);
    if (!flow) {
      throw new Error("Không tìm thấy phiên đăng nhập Telegram đang chờ nhập liệu.");
    }
    if (code !== undefined && flow.waiters.code) {
      const w = flow.waiters.code;
      delete flow.waiters.code;
      w.resolve(String(code).trim());
      return { accepted: "code" };
    }
    if (password !== undefined && flow.waiters.password) {
      const w = flow.waiters.password;
      delete flow.waiters.password;
      w.resolve(String(password));
      return { accepted: "password" };
    }
    throw new Error("Phiên đăng nhập hiện không chờ loại mã này.");
  }

  cancelFlow(flowId) {
    const flow = this.pendingFlows.get(flowId);
    if (!flow) return false;
    flow.cancelled = true;
    for (const key of Object.keys(flow.waiters)) {
      flow.waiters[key]?.reject?.(new Error("AUTH_USER_CANCEL"));
      delete flow.waiters[key];
    }
    flow.client?.disconnect?.().catch(() => {});
    this.pendingFlows.delete(flowId);
    return true;
  }

  async _finalizeClient(client, creds, label, forcedAccountId = null) {
    const me = await client.getMe();
    const ownId = me?.id ? me.id.toString() : crypto.randomBytes(4).toString("hex");
    const accountId = forcedAccountId || `tg_${ownId}`;

    const prev = this.clients.get(accountId);
    if (prev && prev.client !== client) {
      await prev.client.disconnect().catch(() => {});
    }

    const displayName = formatTelegramSenderName(me, ownId) || label || `Telegram ${ownId}`;
    const phone = me?.phone ? `+${me.phone}` : "";
    const sessionString = client.session.save();

    const pub = this.store.upsertAccount({
      id: accountId,
      platform: "telegram",
      label: label?.trim() || displayName,
      displayName,
      externalUserId: ownId,
      phone,
      avatar: "",
      status: "online",
      error: null,
      credentials: {
        apiId: creds.apiId,
        apiHash: creds.apiHash,
        sessionString,
      },
      lastSyncAt: Date.now(),
    });

    const entry = { client, ownId, peerMap: new Map() };
    this.clients.set(accountId, entry);
    this._attachListener(accountId, entry);
    this.emitEvent("account_updated", pub);

    this.syncAccount(accountId).catch((err) => {
      process.stderr.write(`[tg:${accountId}] sync error: ${err.message}\n`);
    });

    return pub;
  }

  _attachListener(accountId, entry) {
    const { client, ownId } = entry;
    client.addEventHandler(async (event) => {
      try {
        const msg = event.message;
        if (!msg) return;
        const peerId = getPeerIdFromMessage(msg);
        if (!peerId) return;

        let sender = null;
        let chat = null;
        try {
          sender = await msg.getSender();
        } catch {}
        try {
          chat = await msg.getChat();
        } catch {}

        const isSelf = Boolean(msg.out);
        const senderId = msg.senderId ? msg.senderId.toString() : isSelf ? ownId : peerId;
        const senderName = isSelf ? "Bạn" : formatTelegramSenderName(sender, senderId);
        const convTitle = chat?.title || formatTelegramSenderName(chat, peerId) || senderName || peerId;
        const threadType = event.isChannel ? "channel" : event.isGroup ? "group" : "user";
        const mediaType = detectTelegramMediaType(msg);
        const text = msg.message || msg.text || (mediaType ? `[${mediaType}]` : "");
        const timestamp = Number(msg.date || Math.floor(Date.now() / 1000)) * 1000;

        if (msg.inputChat) {
          entry.peerMap.set(peerId, msg.inputChat);
        }

        const { message: savedMsg, conversation } = this.store.appendMessage(
          {
            id: String(msg.id),
            accountId,
            platform: "telegram",
            peerId,
            threadType,
            convTitle,
            senderId,
            senderName,
            isSelf,
            text,
            mediaType,
            timestamp,
            replyToId: msg.replyToMsgId ? String(msg.replyToMsgId) : null,
            status: "delivered",
          },
          { incrementUnread: !isSelf }
        );

        this.emitEvent("message_new", { message: savedMsg, conversation });
      } catch (err) {
        process.stderr.write(`[tg:${accountId}] NewMessage handler error: ${err.message}\n`);
      }
    }, new NewMessage({}));
  }

  async syncAccount(accountId) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Telegram chưa kết nối.");
    }
    const { client, peerMap } = entry;
    const dialogs = await client.getDialogs({ limit: 80 });

    for (const d of dialogs) {
      if (!d.id) continue;
      const peerId = d.id.toString();
      if (d.inputEntity) {
        peerMap.set(peerId, d.inputEntity);
      }
      const threadType = d.isChannel && !d.isGroup ? "channel" : d.isGroup ? "group" : "user";
      const lastMsg = d.message;
      const mediaType = detectTelegramMediaType(lastMsg);
      const lastText = lastMsg?.message || (mediaType ? `[${mediaType}]` : "");
      const lastAt = Number(d.date || lastMsg?.date || 0) * 1000;

      this.store.upsertConversation({
        accountId,
        platform: "telegram",
        peerId,
        threadType,
        title: d.title || d.name || peerId,
        lastMessageText: lastText,
        lastMessageAt: lastAt,
        unreadCount: Number(d.unreadCount || 0),
        pinned: Boolean(d.pinned),
      });
    }

    const pub = this.store.setAccountStatus(accountId, "online", null);
    if (pub) this.emitEvent("account_updated", pub);
    this.emitEvent("conversations_updated", {
      accountId,
      conversations: this.store.listConversations(),
    });
    return { synced: true, count: dialogs.length };
  }

  async _resolveEntity(entry, peerId) {
    if (entry.peerMap.has(String(peerId))) {
      return entry.peerMap.get(String(peerId));
    }
    try {
      const entity = await entry.client.getInputEntity(peerId);
      entry.peerMap.set(String(peerId), entity);
      return entity;
    } catch {
      return peerId;
    }
  }

  async fetchHistory(accountId, peerId, limit = 50) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      return this.store.getMessages(this.store.makeConvId(accountId, peerId));
    }
    const entity = await this._resolveEntity(entry, peerId);
    const rawMsgs = await entry.client.getMessages(entity, { limit });
    const convId = this.store.makeConvId(accountId, peerId);
    const normalized = [];

    for (const m of rawMsgs) {
      if (!m || !m.id) continue;
      let senderName = m.out ? "Bạn" : "";
      if (!m.out) {
        try {
          const s = await m.getSender();
          senderName = formatTelegramSenderName(s, m.senderId);
        } catch {
          senderName = m.senderId ? m.senderId.toString() : "";
        }
      }
      const mediaType = detectTelegramMediaType(m);
      normalized.push({
        id: String(m.id),
        convId,
        accountId,
        platform: "telegram",
        peerId: String(peerId),
        senderId: m.senderId ? m.senderId.toString() : m.out ? entry.ownId : String(peerId),
        senderName,
        isSelf: Boolean(m.out),
        text: m.message || m.text || (mediaType ? `[${mediaType}]` : ""),
        mediaType,
        mediaUrl: null,
        timestamp: Number(m.date || 0) * 1000,
        replyToId: m.replyToMsgId ? String(m.replyToMsgId) : null,
        status: "delivered",
      });
    }

    return this.store.replaceMessages(convId, normalized);
  }

  async sendMessage(accountId, peerId, text) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Telegram đang ngoại tuyến. Hãy kết nối lại.");
    }
    const entity = await this._resolveEntity(entry, peerId);
    const sent = await entry.client.sendMessage(entity, { message: text });
    const msgId = String(sent?.id || `local_${Date.now()}`);
    const timestamp = sent?.date ? Number(sent.date) * 1000 : Date.now();
    const { message, conversation } = this.store.appendMessage(
      {
        id: msgId,
        accountId,
        platform: "telegram",
        peerId: String(peerId),
        senderId: entry.ownId,
        senderName: "Bạn",
        isSelf: true,
        text,
        timestamp,
        status: "sent",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", { message, conversation });
    return { message, conversation };
  }

  async markRead(accountId, peerId) {
    const entry = this.clients.get(accountId);
    if (entry) {
      try {
        const entity = await this._resolveEntity(entry, peerId);
        await entry.client.markAsRead(entity);
      } catch {}
    }
  }

  async disconnectAccount(accountId) {
    const entry = this.clients.get(accountId);
    if (entry) {
      await entry.client.disconnect().catch(() => {});
      this.clients.delete(accountId);
    }
  }

  async shutdown() {
    for (const flowId of [...this.pendingFlows.keys()]) {
      this.cancelFlow(flowId);
    }
    for (const accountId of [...this.clients.keys()]) {
      await this.disconnectAccount(accountId);
    }
  }
}
