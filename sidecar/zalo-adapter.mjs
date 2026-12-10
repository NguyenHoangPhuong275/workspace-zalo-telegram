import crypto from "node:crypto";
import { Zalo, ThreadType, LoginQRCallbackEventType } from "zca-js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

    const text = [title, desc].filter(Boolean).join(" — ") || (href ? href : `[${mediaType}]`);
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

    const zalo = new Zalo({
      selfListen: true,
      logging: false,
      checkUpdate: false,
    });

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
    const zalo = new Zalo({ selfListen: true, logging: false, checkUpdate: false });
    const api = await zalo.login(creds);
    return await this._finalizeApi(api, creds, label, null);
  }

  async connectWithCredentials(accountId, creds, label = "") {
    const pubConnecting = this.store.setAccountStatus(accountId, "connecting", null);
    if (pubConnecting) this.emitEvent("account_updated", pubConnecting);
    const zalo = new Zalo({ selfListen: true, logging: false, checkUpdate: false });
    const api = await zalo.login(creds);
    return await this._finalizeApi(api, creds, label, null, accountId);
  }

  async _finalizeApi(api, credentials, label, scannedInfo, forcedAccountId = null) {
    const ownId = String(api.getOwnId());
    const accountId = forcedAccountId || `zalo_${ownId}`;

    // Close existing listener if reconnecting same account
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

    // Sync friends, groups and recent messages asynchronously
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

      const { text, mediaType, mediaUrl } = extractZaloMessagePayload(data);
      const ts = Number(data.ts || Date.now());
      const normalizedTs = ts > 1e12 ? ts : ts * 1000;
      const senderId = String(data.uidFrom || (message.isSelf ? ownId : peerId));
      const senderName = message.isSelf ? "Bạn" : data.dName || senderId;

      const { message: savedMsg, conversation } = this.store.appendMessage(
        {
          id: String(data.msgId || data.cliMsgId || `${normalizedTs}_${Math.random()}`),
          accountId,
          platform: "zalo",
          peerId,
          threadType,
          convTitle: threadType === "user" && !message.isSelf ? senderName : undefined,
          senderId,
          senderName,
          isSelf: Boolean(message.isSelf),
          text,
          mediaType,
          mediaUrl,
          timestamp: normalizedTs,
          replyToId: data.quote?.globalMsgId ? String(data.quote.globalMsgId) : null,
          status: "delivered",
        },
        { incrementUnread }
      );

      this.emitEvent("message_new", { message: savedMsg, conversation });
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
          this.store.upsertConversation({
            accountId,
            platform: "zalo",
            peerId,
            threadType: "user",
            title: f.displayName || f.zaloName || peerId,
            avatar: f.avatar || "",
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
            this.store.upsertConversation({
              accountId,
              platform: "zalo",
              peerId: String(gid),
              threadType: "group",
              title: g?.name || `Nhóm ${gid}`,
              avatar: g?.avt || g?.fullAvt || "",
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

    // 3. Request recent messages via WebSocket listener
    try {
      api.listener?.requestOldMessages?.(ThreadType.User);
      api.listener?.requestOldMessages?.(ThreadType.Group);
    } catch {}

    const pub = this.store.setAccountStatus(accountId, "online", null);
    if (pub) this.emitEvent("account_updated", pub);
    this.emitEvent("conversations_updated", {
      accountId,
      conversations: this.store.listConversations(),
    });
    return { synced: true };
  }

  async sendMessage(accountId, peerId, threadType, text) {
    const entry = this.clients.get(accountId);
    if (!entry) {
      throw new Error("Tài khoản Zalo đang ngoại tuyến. Hãy kết nối lại.");
    }
    const { api, ownId } = entry;
    const zType = threadType === "group" ? ThreadType.Group : ThreadType.User;
    const res = await api.sendMessage(text, String(peerId), zType);
    const msgId = String(res?.message?.msgId || `local_${Date.now()}`);
    const { message, conversation } = this.store.appendMessage(
      {
        id: msgId,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: ownId,
        senderName: "Bạn",
        isSelf: true,
        text,
        timestamp: Date.now(),
        status: "sent",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", { message, conversation });
    return { message, conversation };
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
