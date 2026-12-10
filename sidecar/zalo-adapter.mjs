import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Zalo, ThreadType, LoginQRCallbackEventType, Reactions } from "zca-js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ZALO_ICON_TO_EMOJI = {
  [Reactions.HEART]: "❤️",
  [Reactions.LIKE]: "👍",
  [Reactions.HAHA]: "😂",
  [Reactions.BIG_LAUGH]: "😂",
  [Reactions.TEARS_OF_JOY]: "😂",
  [Reactions.WOW]: "😮",
  [Reactions.SURPRISE]: "😮",
  [Reactions.CRY]: "😢",
  [Reactions.SAD]: "😢",
  [Reactions.VERY_SAD]: "😢",
  [Reactions.ANGRY]: "😠",
  [Reactions.ANGRY_FACE]: "😠",
  [Reactions.SUN]: "🔥",
  [Reactions.KISS]: "😘",
  [Reactions.OK]: "👌",
  [Reactions.LOVE_YOU]: "🥰",
  [Reactions.NONE]: "",
};

const EMOJI_TO_ZALO_ICON = {
  "❤": Reactions.HEART,
  "❤️": Reactions.HEART,
  "👍": Reactions.LIKE,
  "😂": Reactions.HAHA,
  "🤣": Reactions.HAHA,
  "😁": Reactions.HAHA,
  "😮": Reactions.WOW,
  "😢": Reactions.CRY,
  "😠": Reactions.ANGRY,
  "🔥": Reactions.SUN,
  "😘": Reactions.KISS,
  "👌": Reactions.OK,
  "🥰": Reactions.LOVE_YOU,
};

export function zaloIconToEmoji(icon) {
  if (!icon) return "";
  const raw = String(icon);
  if (raw in ZALO_ICON_TO_EMOJI) return ZALO_ICON_TO_EMOJI[raw];
  return raw.startsWith("/-") || raw.startsWith(":") ? "👍" : raw;
}

export function emojiToZaloIcon(emoji) {
  if (!emoji) return Reactions.NONE;
  const raw = String(emoji);
  const stripped = raw.replace(/\uFE0F/g, "");
  return EMOJI_TO_ZALO_ICON[raw] || EMOJI_TO_ZALO_ICON[stripped] || Reactions.HEART;
}

function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return { width: 800, height: 800 };
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf.length >= 10) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  // WEBP
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") {
    const chunk = buf.slice(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return { width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return { width: 800, height: 800 };
}

async function imageMetadataGetter(filePath) {
  const buf = fs.readFileSync(filePath);
  const dims = parseImageDimensions(buf);
  return {
    width: dims.width,
    height: dims.height,
    size: buf.length,
  };
}

export function extractZaloMessagePayload(data) {
  const raw = data?.content;
  if (typeof raw === "string") {
    return { text: raw, mediaType: null, mediaUrl: null };
  }
  if (raw && typeof raw === "object") {
    const title = typeof raw.title === "string" ? raw.title : "";
    const desc = typeof raw.description === "string" ? raw.description : "";
    const href = typeof raw.href === "string" ? raw.href : "";
    const thumb = typeof raw.thumb === "string" ? raw.thumb : "";
    const msgType = String(data?.msgType || raw.type || "");

    let mediaType = "attachment";
    if (msgType.includes("photo") || msgType.includes("image")) mediaType = "Ảnh";
    else if (msgType.includes("video")) mediaType = "Video";
    else if (msgType.includes("voice")) mediaType = "Tin nhắn thoại";
    else if (msgType.includes("sticker")) mediaType = "Sticker";
    else if (msgType.includes("share") || msgType.includes("file")) mediaType = "Tệp";

    const text = [title, desc].filter(Boolean).join(" — ") || (href && mediaType === "attachment" ? href : `[${mediaType}]`);
    return {
      text,
      mediaType,
      mediaUrl: href || thumb || null,
    };
  }
  return { text: "", mediaType: null, mediaUrl: null };
}

export class ZaloAdapter {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.clients = new Map(); // accountId -> { api, ownId }
    this.pendingFlows = new Map(); // flowId -> { abort, retry, cancelled }
    this.avatarByPeer = new Map(); // `${accountId}:${peerId}` -> url
    this.rawMessages = new Map(); // `${convId}:${msgId}` -> SendMessageQuote data
  }

  _createZaloInstance() {
    return new Zalo({
      selfListen: true,
      logging: false,
      checkUpdate: false,
      imageMetadataGetter,
    });
  }

  _rememberQuoteData(convId, msgId, data) {
    if (!convId || !msgId || !data) return;
    const key = `${convId}:${String(msgId)}`;
    this.rawMessages.set(key, {
      content: data.content,
      msgType: data.msgType,
      propertyExt: data.propertyExt,
      uidFrom: data.uidFrom,
      msgId: data.msgId,
      cliMsgId: data.cliMsgId,
      ts: data.ts,
      ttl: data.ttl ?? 0,
    });
    if (this.rawMessages.size > 500) {
      const oldestKey = this.rawMessages.keys().next().value;
      if (oldestKey) this.rawMessages.delete(oldestKey);
    }
  }

  async reconnectSavedAccounts() {
    const saved = this.store.listAccountsRaw().filter((a) => a.platform === "zalo" && a.credentials);
    for (const acc of saved) {
      this.connectWithCredentials(acc.id, acc.credentials, acc.label).catch((err) => {
        const pub = this.store.setAccountStatus(acc.id, "error", err.message || String(err));
        if (pub) this.emitEvent("account_updated", pub);
      });
    }
  }

  async startQrLogin({ label = "" } = {}) {
    const flowId = `zalo_qr_${crypto.randomBytes(6).toString("hex")}`;
    const flow = {
      flowId,
      platform: "zalo",
      cancelled: false,
      abort: null,
      retry: null,
    };
    this.pendingFlows.set(flowId, flow);

    let capturedCredentials = null;
    let scannedInfo = null;

    const zalo = this._createZaloInstance();

    // Run QR login asynchronously so RPC returns flowId immediately
    zalo
      .loginQR({ userAgent: DEFAULT_UA, language: "vi" }, (event) => {
        if (flow.cancelled) {
          try {
            event.actions?.abort?.();
          } catch {}
          return;
        }
        if (event.actions) {
          flow.abort = () => event.actions.abort?.();
          flow.retry = () => event.actions.retry?.();
        }
        switch (event.type) {
          case LoginQRCallbackEventType.QRCodeGenerated: {
            const rawImg = event.data?.image || "";
            const qrImage = rawImg.startsWith("data:") ? rawImg : `data:image/png;base64,${rawImg}`;
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_ready",
              qrImage,
              message: "Mở Zalo trên điện thoại và quét mã QR để thêm tài khoản.",
            });
            break;
          }
          case LoginQRCallbackEventType.QRCodeScanned: {
            scannedInfo = {
              displayName: event.data?.display_name || "",
              avatar: event.data?.avatar || "",
            };
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_scanned",
              scannedUser: scannedInfo,
              message: `Đã quét QR (${scannedInfo.displayName || "Zalo"}). Xác nhận đăng nhập trên điện thoại.`,
            });
            break;
          }
          case LoginQRCallbackEventType.QRCodeExpired: {
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_expired",
              message: "Mã QR đã hết hạn. Bấm tạo lại mã QR.",
            });
            break;
          }
          case LoginQRCallbackEventType.QRCodeDeclined: {
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_declined",
              message: "Đăng nhập QR đã bị từ chối trên điện thoại.",
            });
            break;
          }
          case LoginQRCallbackEventType.GotLoginInfo: {
            capturedCredentials = {
              cookie: event.data.cookie,
              imei: event.data.imei,
              userAgent: event.data.userAgent || DEFAULT_UA,
              language: "vi",
            };
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "authenticating",
              message: "Đang thiết lập phiên và đồng bộ hội thoại Zalo...",
            });
            break;
          }
        }
      })
      .then(async (api) => {
        this.pendingFlows.delete(flowId);
        if (flow.cancelled) {
          try {
            api.listener?.stop?.();
          } catch {}
          return;
        }
        const pub = await this._finalizeApi(api, capturedCredentials, label, scannedInfo);
        this.emitEvent("auth_flow", {
          flowId,
          platform: "zalo",
          state: "success",
          account: pub,
          message: `Đã thêm tài khoản Zalo: ${pub.displayName}`,
        });
      })
      .catch((err) => {
        this.pendingFlows.delete(flowId);
        if (flow.cancelled) {
          this.emitEvent("auth_flow", {
            flowId,
            platform: "zalo",
            state: "cancelled",
            message: "Đã hủy đăng nhập Zalo.",
          });
          return;
        }
        this.emitEvent("auth_flow", {
          flowId,
          platform: "zalo",
          state: "error",
          error: err?.message || String(err),
          message: `Lỗi đăng nhập Zalo: ${err?.message || String(err)}`,
        });
      });

    return { flowId, platform: "zalo" };
  }

  retryQrFlow(flowId) {
    const flow = this.pendingFlows.get(flowId);
    if (!flow || !flow.retry) {
      throw new Error("Không tìm thấy phiên QR đang hoạt động để làm mới.");
    }
    flow.retry();
    return { flowId, retried: true };
  }

  cancelFlow(flowId) {
    const flow = this.pendingFlows.get(flowId);
    if (!flow) return false;
    flow.cancelled = true;
    try {
      flow.abort?.();
    } catch {}
    this.pendingFlows.delete(flowId);
    return true;
  }

  async loginWithCredentials({ label = "", cookie, imei, userAgent = DEFAULT_UA }) {
    let parsedCookie = cookie;
    if (typeof cookie === "string") {
      try {
        parsedCookie = JSON.parse(cookie);
      } catch {
        throw new Error("Cookie JSON không hợp lệ.");
      }
    }
    const creds = {
      cookie: parsedCookie,
      imei: String(imei || "").trim(),
      userAgent: String(userAgent || DEFAULT_UA).trim(),
      language: "vi",
    };
    if (!creds.imei || !creds.cookie) {
      throw new Error("Thiếu cookie hoặc imei.");
    }
    const zalo = this._createZaloInstance();
    const api = await zalo.login(creds);
    return await this._finalizeApi(api, creds, label, null);
  }

  async connectWithCredentials(accountId, creds, label = "") {
    const pubConnecting = this.store.setAccountStatus(accountId, "connecting", null);
    if (pubConnecting) this.emitEvent("account_updated", pubConnecting);
    const zalo = this._createZaloInstance();
    const api = await zalo.login(creds);
    return await this._finalizeApi(api, creds, label, null, accountId);
  }

  async _finalizeApi(api, credentials, label, scannedInfo, forcedAccountId = null) {
    const ownId = String(api.getOwnId());
    const accountId = forcedAccountId || `zalo_${ownId}`;

    const prev = this.clients.get(accountId);
    if (prev) {
      try {
        prev.api.listener?.stop?.();
      } catch {}
    }

    let displayName = scannedInfo?.displayName || label || `Zalo ${ownId.slice(-4)}`;
    let avatar = scannedInfo?.avatar || "";
    let phone = "";

    try {
      const info = await api.fetchAccountInfo();
      const profile = info?.profile || info;
      if (profile) {
        displayName = profile.displayName || profile.zaloName || displayName;
        avatar = profile.avatar || avatar;
        phone = profile.phoneNumber || "";
      }
    } catch {}

    if (avatar) {
      this.avatarByPeer.set(`${accountId}:${ownId}`, avatar);
    }

    const pub = this.store.upsertAccount({
      id: accountId,
      platform: "zalo",
      label: label?.trim() || displayName,
      displayName,
      externalUserId: ownId,
      phone,
      avatar,
      status: "online",
      error: null,
      credentials: credentials || this.store.getAccount(accountId)?.credentials || null,
      lastSyncAt: Date.now(),
    });

    this.clients.set(accountId, { api, ownId });
    this._attachListener(accountId, api, ownId);
    this.emitEvent("account_updated", pub);

    this.syncAccount(accountId).catch((err) => {
      process.stderr.write(`[zalo:${accountId}] sync error: ${err.message}\n`);
    });

    return pub;
  }

  _attachListener(accountId, api, ownId) {
    const listener = api.listener;
    if (!listener) return;

    listener.on("connected", () => {
      const pub = this.store.setAccountStatus(accountId, "online", null);
      if (pub) this.emitEvent("account_updated", pub);
    });

    listener.on("disconnected", (code, reason) => {
      const pub = this.store.setAccountStatus(accountId, "reconnecting", `Ngắt kết nối (${code}): ${reason || ""}`);
      if (pub) this.emitEvent("account_updated", pub);
    });

    listener.on("closed", (code, reason) => {
      const pub = this.store.setAccountStatus(accountId, "offline", `Đóng kết nối (${code}): ${reason || ""}`);
      if (pub) this.emitEvent("account_updated", pub);
    });

    listener.on("error", (err) => {
      const msg = err?.message || String(err);
      process.stderr.write(`[zalo:${accountId}] listener error: ${msg}\n`);
    });

    const ingestMessage = (message, incrementUnread) => {
      if (!message || !message.data) return;
      const data = message.data;
      const threadType = message.type === ThreadType.Group ? "group" : "user";
      const peerId = String(message.threadId || (message.isSelf ? data.idTo : data.uidFrom) || "");
      if (!peerId) return;

      const convId = this.store.makeConvId(accountId, peerId);
      const { text, mediaType, mediaUrl } = extractZaloMessagePayload(data);
      const ts = Number(data.ts || Date.now());
      const normalizedTs = ts > 1e12 ? ts : ts * 1000;
      const senderId = String(data.uidFrom || (message.isSelf ? ownId : peerId));
      const senderName = message.isSelf ? "Bạn" : data.dName || senderId;
      const msgId = String(data.msgId || data.cliMsgId || `${normalizedTs}_${Math.random()}`);
      const cliMsgId = String(data.cliMsgId || "");
      const senderAvatar = this.avatarByPeer.get(`${accountId}:${senderId}`) || "";

      this._rememberQuoteData(convId, msgId, data);

      let replyTo = null;
      if (data.quote && (data.quote.globalMsgId || data.quote.msgId || data.quote.cliMsgId)) {
        replyTo = {
          id: String(data.quote.globalMsgId || data.quote.msgId || data.quote.cliMsgId),
          senderName: String(data.quote.fromD || ""),
          text: typeof data.quote.msg === "string" ? data.quote.msg : "",
        };
      }

      const { message: savedMsg, conversation } = this.store.appendMessage(
        {
          id: msgId,
          cliMsgId,
          accountId,
          platform: "zalo",
          peerId,
          threadType,
          convTitle: threadType === "user" && !message.isSelf ? senderName : undefined,
          senderId,
          senderName,
          senderAvatar,
          isSelf: Boolean(message.isSelf),
          text,
          mediaType,
          mediaUrl,
          timestamp: normalizedTs,
          replyToId: replyTo?.id || null,
          replyTo,
          status: "delivered",
        },
        { incrementUnread }
      );

      this.emitEvent("message_new", { message: savedMsg, conversation });
    };

    const ingestReaction = (reaction) => {
      try {
        if (!reaction || !reaction.data) return;
        const peerId = String(reaction.threadId || reaction.data.idTo || reaction.data.uidFrom || "");
        if (!peerId) return;
        const convId = this.store.makeConvId(accountId, peerId);
        const rMsgs = reaction.data.content?.rMsg;
        const emoji = zaloIconToEmoji(reaction.data.content?.rIcon);
        if (!Array.isArray(rMsgs) || rMsgs.length === 0) return;
        let updated = null;
        for (const item of rMsgs) {
          const gId = item?.gMsgID ? String(item.gMsgID) : "";
          const cId = item?.cMsgID ? String(item.cMsgID) : "";
          const res = this.store.toggleReaction(convId, gId, emoji, Boolean(reaction.isSelf), cId, false);
          if (res?.messages) updated = res.messages;
        }
        if (updated) {
          this.emitEvent("messages_updated", { convId, messages: updated });
        }
      } catch {}
    };

    listener.on("message", (message) => ingestMessage(message, true));
    listener.on("old_messages", (messages) => {
      if (!Array.isArray(messages)) return;
      for (const m of messages) {
        ingestMessage(m, false);
      }
      this.emitEvent("conversations_updated", {
        accountId,
        conversations: this.store.listConversations(),
      });
    });

    listener.on("reaction", (reaction) => ingestReaction(reaction));
    listener.on("old_reactions", (reactions) => {
      if (!Array.isArray(reactions)) return;
      for (const r of reactions) ingestReaction(r);
    });

    listener.on("typing", (typing) => {
      try {
        const peerId = String(typing?.threadId || typing?.data?.gid || typing?.data?.uid || "");
        if (!peerId) return;
        const convId = this.store.makeConvId(accountId, peerId);
        const conv = this.store.getConversation(convId);
        this.emitEvent("typing", {
          convId,
          accountId,
          peerId,
          senderName: conv?.title || "",
          active: true,
        });
      } catch {}
    });

    listener.on("seen_messages", (seenList) => {
      try {
        if (!Array.isArray(seenList)) return;
        for (const s of seenList) {
          const peerId = String(s?.threadId || s?.data?.idTo || "");
          if (!peerId) continue;
          const convId = this.store.makeConvId(accountId, peerId);
          const updated = this.store.markOutgoingSeen(convId);
          if (updated) {
            this.emitEvent("messages_updated", { convId, messages: updated });
          }
        }
      } catch {}
    });

    listener.on("undo", (undo) => {
      try {
        const peerId = String(undo?.threadId || "");
        const ids = [
          undo?.data?.content?.globalMsgId,
          undo?.data?.content?.cliMsgId,
          undo?.data?.realMsgId,
        ]
          .filter(Boolean)
          .map(String);
        if (ids.length === 0) return;
        const affected = this.store.deleteMessages(accountId, peerId, ids);
        for (const cid of affected) {
          this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
        }
      } catch {}
    });

    listener.start({ retryOnClose: true });
  }

  async syncAccount(accountId) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Zalo chưa kết nối.");
    }
    const { api } = entry;

    // 1. Friends
    try {
      const friends = await api.getAllFriends();
      if (Array.isArray(friends)) {
        for (const f of friends) {
          const peerId = String(f.userId || f.uid || "");
          if (!peerId) continue;
          const avatar = f.avatar || "";
          if (avatar) {
            this.avatarByPeer.set(`${accountId}:${peerId}`, avatar);
            this.store.setPeerAvatar(accountId, peerId, avatar, false);
          }
          this.store.upsertConversation({
            accountId,
            platform: "zalo",
            peerId,
            threadType: "user",
            title: f.displayName || f.zaloName || peerId,
            avatar,
          });
        }
      }
    } catch (err) {
      process.stderr.write(`[zalo:${accountId}] getAllFriends failed: ${err.message}\n`);
    }

    // 2. Groups
    try {
      const groupsRes = await api.getAllGroups();
      const groupIds = Object.keys(groupsRes?.gridVerMap || {});
      for (let i = 0; i < groupIds.length; i += 40) {
        const chunk = groupIds.slice(i, i + 40);
        try {
          const infoRes = await api.getGroupInfo(chunk);
          const map = infoRes?.gridInfoMap || {};
          for (const gid of chunk) {
            const g = map[gid];
            const avatar = g?.avt || g?.fullAvt || "";
            if (avatar) this.avatarByPeer.set(`${accountId}:${gid}`, avatar);
            this.store.upsertConversation({
              accountId,
              platform: "zalo",
              peerId: String(gid),
              threadType: "group",
              title: g?.name || `Nhóm ${gid}`,
              avatar,
            });
          }
        } catch {
          for (const gid of chunk) {
            this.store.upsertConversation({
              accountId,
              platform: "zalo",
              peerId: String(gid),
              threadType: "group",
              title: `Nhóm ${gid}`,
            });
          }
        }
      }
    } catch (err) {
      process.stderr.write(`[zalo:${accountId}] getAllGroups failed: ${err.message}\n`);
    }

    // 3. Request recent messages & reactions via WebSocket listener
    try {
      api.listener?.requestOldMessages?.(ThreadType.User);
      api.listener?.requestOldMessages?.(ThreadType.Group);
      api.listener?.requestOldReactions?.(ThreadType.User);
      api.listener?.requestOldReactions?.(ThreadType.Group);
    } catch {}

    const pub = this.store.setAccountStatus(accountId, "online", null);
    if (pub) this.emitEvent("account_updated", pub);
    this.emitEvent("conversations_updated", {
      accountId,
      conversations: this.store.listConversations(),
    });
    return { synced: true };
  }

  async sendMessage(accountId, peerId, threadType, text, options = {}) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Zalo đang ngoại tuyến. Hãy kết nối lại.");
    }
    const { api, ownId } = entry;
    const zType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const convId = this.store.makeConvId(accountId, peerId);

    const { replyToId = null, filePath = null, filename = null, previewUrl = null } = options || {};
    const hasFile = Boolean(filePath && fs.existsSync(filePath));
    const quote = replyToId ? this.rawMessages.get(`${convId}:${String(replyToId)}`) || undefined : undefined;

    let payload;
    if (hasFile || quote) {
      payload = { msg: String(text || "") };
      if (quote) payload.quote = quote;
      if (hasFile) payload.attachments = [filePath];
    } else {
      payload = String(text || "");
    }

    const res = await api.sendMessage(payload, String(peerId), zType);
    const msgId = String(res?.message?.msgId || res?.attachment?.[0]?.msgId || `local_${Date.now()}`);

    let mediaType = null;
    if (hasFile) {
      const ext = path.extname(filename || filePath).toLowerCase();
      mediaType = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext) ? "Ảnh" : "Tệp";
    }

    const { message, conversation, replacedLocalId } = this.store.appendMessage(
      {
        id: msgId,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: ownId,
        senderName: "Bạn",
        senderAvatar: this.avatarByPeer.get(`${accountId}:${ownId}`) || "",
        isSelf: true,
        text: String(text || "") || (mediaType ? `[${mediaType}]` : ""),
        mediaType,
        mediaUrl: previewUrl || null,
        replyToId: replyToId ? String(replyToId) : null,
        timestamp: Date.now(),
        status: "sent",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", { message, conversation, replaceLocalId: replacedLocalId });
    return { message, conversation, replaceLocalId: replacedLocalId };
  }

  async addReaction(accountId, peerId, threadType, msgId, cliMsgId, emoji, remove = false) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Zalo đang ngoại tuyến.");
    }
    const { api } = entry;
    const zType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const icon = remove ? Reactions.NONE : emojiToZaloIcon(emoji);
    await api.addReaction(icon, {
      data: {
        msgId: String(msgId),
        cliMsgId: String(cliMsgId || msgId),
      },
      threadId: String(peerId),
      type: zType,
    });
    const convId = this.store.makeConvId(accountId, peerId);
    const res = this.store.toggleReaction(convId, msgId, remove ? "" : emoji, true, cliMsgId, false);
    if (res?.messages) {
      this.emitEvent("messages_updated", { convId, messages: res.messages });
    }
    return { ok: true };
  }

  async disconnectAccount(accountId) {
    const entry = this.clients.get(accountId);
    if (entry) {
      try {
        entry.api.listener?.stop?.();
      } catch {}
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
