import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  Zalo,
  ThreadType,
  LoginQRCallbackEventType,
  Reactions,
  MuteAction,
  MuteDuration,
} from "zca-js";
import {
  emojiToZaloIcon,
  extractZaloMessagePayload,
  imageMetadataGetter,
  zaloIconToEmoji,
} from "./image-meta.mjs";
import {
  errorMessage,
  formatMessagePreview,
  normalizeEpochMs,
  setBoundedMapEntry,
  toArray,
  toNonNegNumber,
} from "./store.mjs";

export { emojiToZaloIcon, extractZaloMessagePayload, zaloIconToEmoji };

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_RAW_MESSAGES = 500;
const MAX_PEER_CACHE = 4000;
const MAX_PENDING_QR_FLOWS = 20;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SHARED_MEDIA_TYPES = new Set(["Ảnh", "Video", "GIF"]);
const SHARED_LINK_RE = /https?:\/\/\S+/i;

function toZaloThreadType(threadType) {
  return threadType === "group" ? ThreadType.Group : ThreadType.User;
}

function collectSharedChatItems(msgs) {
  const sharedMedia = [];
  const sharedFiles = [];
  const sharedLinks = [];
  if (!Array.isArray(msgs) || msgs.length === 0) {
    return { sharedMedia, sharedFiles, sharedLinks };
  }
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m) continue;
    if (sharedMedia.length < 30 && m.mediaUrl && SHARED_MEDIA_TYPES.has(m.mediaType)) {
      sharedMedia.push(m);
    }
    if (sharedFiles.length < 25 && m.mediaType === "Tệp") {
      sharedFiles.push(m);
    }
    if (sharedLinks.length < 25 && m.text && SHARED_LINK_RE.test(m.text)) {
      sharedLinks.push(m);
    }
    if (sharedMedia.length >= 30 && sharedFiles.length >= 25 && sharedLinks.length >= 25) {
      break;
    }
  }
  return { sharedMedia, sharedFiles, sharedLinks };
}

export class ZaloAdapter {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.clients = new Map(); // accountId -> { api, ownId }
    this.pendingFlows = new Map(); // flowId -> { abort, retry, cancelled }
    this.avatarByPeer = new Map(); // `${accountId}:${peerId}` -> url
    this.nameByUid = new Map(); // `${accountId}:${uid}` -> display name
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

  _requireClient(accountId, offlineMsg = "Tài khoản Zalo đang ngoại tuyến.") {
    const entry = this.clients.get(accountId);
    if (!entry) throw new Error(offlineMsg);
    return entry;
  }

  _cacheAvatar(accountId, peerId, avatarUrl) {
    if (!avatarUrl) return;
    setBoundedMapEntry(this.avatarByPeer, `${accountId}:${peerId}`, avatarUrl, MAX_PEER_CACHE);
  }

  _cacheName(accountId, uid, name) {
    if (!name) return;
    setBoundedMapEntry(this.nameByUid, `${accountId}:${uid}`, name, MAX_PEER_CACHE);
  }

  _purgeAccountCaches(accountId) {
    const prefix = `${accountId}:`;
    for (const map of [this.avatarByPeer, this.nameByUid, this.rawMessages]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  }

  _emitAccountStatus(accountId, status, error = null) {
    const pub = this.store.setAccountStatus(accountId, status, error);
    if (pub) this.emitEvent("account_updated", pub);
    return pub;
  }

  _emitConversationsUpdated(accountId = null) {
    const payload = { conversations: this.store.listConversations() };
    if (accountId) payload.accountId = accountId;
    this.emitEvent("conversations_updated", payload);
  }

  _rememberQuoteData(convId, msgId, data) {
    if (!convId || !msgId || !data) return;
    setBoundedMapEntry(
      this.rawMessages,
      `${convId}:${String(msgId)}`,
      {
        content: data.content,
        msgType: data.msgType,
        propertyExt: data.propertyExt,
        uidFrom: data.uidFrom,
        msgId: data.msgId,
        cliMsgId: data.cliMsgId,
        ts: data.ts,
        ttl: data.ttl ?? 0,
      },
      MAX_RAW_MESSAGES
    );
  }

  async reconnectSavedAccounts() {
    const saved = this.store.listAccountsRaw().filter((a) => a.platform === "zalo" && a.credentials);
    for (const acc of saved) {
      this.connectWithCredentials(acc.id, acc.credentials, acc.label).catch((err) => {
        this._emitAccountStatus(acc.id, "error", errorMessage(err));
      });
    }
  }

  async startQrLogin({ label = "" } = {}) {
    while (this.pendingFlows.size >= MAX_PENDING_QR_FLOWS) {
      const oldestId = this.pendingFlows.keys().next().value;
      if (!oldestId) break;
      this.cancelFlow(oldestId);
    }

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
          case LoginQRCallbackEventType.QRCodeExpired:
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_expired",
              message: "Mã QR đã hết hạn. Bấm tạo lại mã QR.",
            });
            break;
          case LoginQRCallbackEventType.QRCodeDeclined:
            this.emitEvent("auth_flow", {
              flowId,
              platform: "zalo",
              state: "qr_declined",
              message: "Đăng nhập QR đã bị từ chối trên điện thoại.",
            });
            break;
          case LoginQRCallbackEventType.GotLoginInfo:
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
        const msg = errorMessage(err);
        this.emitEvent("auth_flow", {
          flowId,
          platform: "zalo",
          state: "error",
          error: msg,
          message: `Lỗi đăng nhập Zalo: ${msg}`,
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
    const api = await this._createZaloInstance().login(creds);
    return await this._finalizeApi(api, creds, label, null);
  }

  async connectWithCredentials(accountId, creds, label = "") {
    this._emitAccountStatus(accountId, "connecting", null);
    const api = await this._createZaloInstance().login(creds);
    return await this._finalizeApi(api, creds, label, null, accountId);
  }

  async _finalizeApi(api, credentials, label, scannedInfo, forcedAccountId = null) {
    const ownId = String(api.getOwnId());
    const accountId = forcedAccountId || `zalo_${ownId}`;

    const prev = this.clients.get(accountId);
    if (prev) {
      try {
        prev.api.listener?.stop?.();
        prev.api.listener?.removeAllListeners?.();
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

    this._cacheAvatar(accountId, ownId, avatar);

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
      process.stderr.write(`[zalo:${accountId}] sync error: ${errorMessage(err)}\n`);
    });

    return pub;
  }

  _attachListener(accountId, api, ownId) {
    const listener = api.listener;
    if (!listener) return;

    listener.on("connected", () => {
      this._emitAccountStatus(accountId, "online", null);
    });

    listener.on("disconnected", (code, reason) => {
      this._emitAccountStatus(
        accountId,
        "reconnecting",
        `Ngắt kết nối (${code}): ${reason || ""}`
      );
    });

    listener.on("closed", (code, reason) => {
      this._emitAccountStatus(accountId, "offline", `Đóng kết nối (${code}): ${reason || ""}`);
    });

    listener.on("error", (err) => {
      process.stderr.write(`[zalo:${accountId}] listener error: ${errorMessage(err)}\n`);
    });

    const ingestMessage = (message, incrementUnread) => {
      try {
        if (!message || !message.data) return;
        const data = message.data;
        const threadType = message.type === ThreadType.Group ? "group" : "user";
        const peerId = String(message.threadId || (message.isSelf ? data.idTo : data.uidFrom) || "");
        if (!peerId) return;

        const convId = this.store.makeConvId(accountId, peerId);
        const { text, mediaType, mediaUrl, fullMediaUrl } = extractZaloMessagePayload(data);
        const normalizedTs = normalizeEpochMs(data.ts, Date.now());
        const senderId = String(data.uidFrom || (message.isSelf ? ownId : peerId));
        const senderName = message.isSelf
          ? "Bạn"
          : data.dName ||
            this.nameByUid.get(`${accountId}:${senderId}`) ||
            this.store.getConversation(convId)?.title ||
            senderId;
        if (!message.isSelf && senderName && senderName !== senderId) {
          this._cacheName(accountId, senderId, senderName);
        }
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
            fullMediaUrl,
            timestamp: normalizedTs,
            replyToId: replyTo?.id || null,
            replyTo,
            status: "delivered",
          },
          { incrementUnread }
        );

        this.emitEvent("message_new", { message: savedMsg, conversation });
        if (!message.isSelf) {
          this.emitEvent("typing", {
            convId,
            accountId,
            peerId,
            senderId,
            senderName: "",
            actionType: "typing",
            active: false,
          });
        }
      } catch (err) {
        process.stderr.write(`[zalo:${accountId}] ingestMessage failed: ${errorMessage(err)}\n`);
      }
    };

    const ingestReaction = (reaction) => {
      try {
        if (!reaction || !reaction.data) return;
        const peerId = String(
          reaction.threadId || reaction.data.idTo || reaction.data.uidFrom || ""
        );
        if (!peerId) return;
        const convId = this.store.makeConvId(accountId, peerId);
        const rMsgs = reaction.data.content?.rMsg;
        const emoji = zaloIconToEmoji(reaction.data.content?.rIcon);
        if (!Array.isArray(rMsgs) || rMsgs.length === 0) return;
        let updated = null;
        for (const item of rMsgs) {
          const gId = item?.gMsgID ? String(item.gMsgID) : "";
          const cId = item?.cMsgID ? String(item.cMsgID) : "";
          const res = this.store.toggleReaction(
            convId,
            gId,
            emoji,
            Boolean(reaction.isSelf),
            cId,
            false
          );
          if (res?.messages) updated = res.messages;
        }
        if (updated) this.emitEvent("messages_updated", { convId, messages: updated });
      } catch {}
    };

    listener.on("message", (message) => ingestMessage(message, true));
    listener.on("old_messages", (messages) => {
      if (!Array.isArray(messages)) return;
      for (const m of messages) ingestMessage(m, false);
      this._emitConversationsUpdated(accountId);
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
        const typerUid = String(typing?.data?.uid || peerId);
        if (typerUid === ownId) return;
        const convId = this.store.makeConvId(accountId, peerId);
        const conv = this.store.getConversation(convId);
        const isGroup = typing?.type === ThreadType.Group || Boolean(typing?.data?.gid);
        const typerConv = this.store.getConversation(this.store.makeConvId(accountId, typerUid));
        const senderName =
          this.nameByUid.get(`${accountId}:${typerUid}`) ||
          typerConv?.title ||
          (!isGroup ? conv?.title || "" : "Ai đó");
        this.emitEvent("typing", {
          convId,
          accountId,
          peerId,
          senderId: typerUid,
          senderName,
          actionType: "typing",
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
          if (updated) this.emitEvent("messages_updated", { convId, messages: updated });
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
        for (const cid of this.store.deleteMessages(accountId, peerId, ids)) {
          this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
        }
      } catch {}
    });

    listener.start({ retryOnClose: true });
  }

  async syncAccount(accountId) {
    const { api } = this._requireClient(accountId, "Tài khoản Zalo chưa kết nối.");

    try {
      const friends = await api.getAllFriends();
      if (Array.isArray(friends)) {
        for (const f of friends) {
          const peerId = String(f.userId || f.uid || "");
          if (!peerId) continue;
          const avatar = f.avatar || "";
          const name = f.displayName || f.zaloName || peerId;
          this._cacheName(accountId, peerId, name);
          if (avatar) {
            this._cacheAvatar(accountId, peerId, avatar);
            this.store.setPeerAvatar(accountId, peerId, avatar, false);
          }
          this.store.upsertConversation({
            accountId,
            platform: "zalo",
            peerId,
            threadType: "user",
            title: name,
            avatar,
          });
        }
      }
    } catch (err) {
      process.stderr.write(`[zalo:${accountId}] getAllFriends failed: ${errorMessage(err)}\n`);
    }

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
            this._cacheAvatar(accountId, gid, avatar);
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
      process.stderr.write(`[zalo:${accountId}] getAllGroups failed: ${errorMessage(err)}\n`);
    }

    try {
      const [pinsRes, muteRes, quickRes] = await Promise.allSettled([
        Promise.resolve().then(() => api.getPinConversations?.()),
        Promise.resolve().then(() => api.getMute?.()),
        Promise.resolve().then(() => api.getQuickMessageList?.()),
      ]);
      if (pinsRes.status === "fulfilled" && Array.isArray(pinsRes.value?.conversations)) {
        for (const pid of pinsRes.value.conversations) {
          const cid = this.store.makeConvId(accountId, String(pid));
          this.store.setConversationPinned(cid, true);
        }
      }
      if (muteRes.status === "fulfilled" && muteRes.value) {
        const entries = [
          ...toArray(muteRes.value.chatEntries),
          ...toArray(muteRes.value.groupChatEntries),
        ];
        for (const entry of entries) {
          if (entry?.id) this.store.setPeerMuted(accountId, String(entry.id), true);
        }
      }
      if (quickRes.status === "fulfilled" && Array.isArray(quickRes.value?.items)) {
        const merged = this.store.mergeZaloQuickReplies(quickRes.value.items);
        this.emitEvent("quick_replies_updated", { quickReplies: merged });
      }
    } catch {}

    try {
      api.listener?.requestOldMessages?.(ThreadType.User);
      api.listener?.requestOldMessages?.(ThreadType.Group);
      api.listener?.requestOldReactions?.(ThreadType.User);
      api.listener?.requestOldReactions?.(ThreadType.Group);
    } catch {}

    this._emitAccountStatus(accountId, "online", null);
    this._emitConversationsUpdated(accountId);
    return { synced: true };
  }

  async sendMessage(accountId, peerId, threadType, text, options = {}) {
    const { api, ownId } = this._requireClient(
      accountId,
      "Tài khoản Zalo đang ngoại tuyến. Hãy kết nối lại."
    );
    const zType = toZaloThreadType(threadType);
    const convId = this.store.makeConvId(accountId, peerId);

    const { replyToId = null, filePath = null, filename = null, previewUrl = null } = options || {};
    const hasFile = Boolean(filePath && fs.existsSync(filePath));
    const quote = replyToId
      ? this.rawMessages.get(`${convId}:${String(replyToId)}`) || undefined
      : undefined;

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
      mediaType = IMAGE_EXTS.has(ext) ? "Ảnh" : "Tệp";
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
        text: formatMessagePreview(String(text || ""), mediaType),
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
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    const icon = remove ? Reactions.NONE : emojiToZaloIcon(emoji);
    await entry.api.addReaction(icon, {
      data: { msgId: String(msgId), cliMsgId: String(cliMsgId || msgId) },
      threadId: String(peerId),
      type: zType,
    });
    const convId = this.store.makeConvId(accountId, peerId);
    const res = this.store.toggleReaction(convId, msgId, remove ? "" : emoji, true, cliMsgId, false);
    if (res?.messages) this.emitEvent("messages_updated", { convId, messages: res.messages });
    return { ok: true };
  }

  async undoOrDeleteMessage(accountId, peerId, threadType, msgId, cliMsgId, uidFrom, recall = false) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    const sid = String(msgId);
    const cid = String(cliMsgId || msgId);
    if (recall) {
      await entry.api.undo({ msgId: sid, cliMsgId: cid }, String(peerId), zType);
    } else {
      await entry.api.deleteMessage(
        {
          data: {
            msgId: sid,
            cliMsgId: cid,
            uidFrom: String(uidFrom || entry.ownId),
          },
          threadId: String(peerId),
          type: zType,
        },
        true
      );
    }
    const convId = this.store.makeConvId(accountId, peerId);
    for (const affectedCid of this.store.deleteMessages(
      accountId,
      peerId,
      [msgId, cliMsgId].filter(Boolean)
    )) {
      this.emitEvent("messages_updated", {
        convId: affectedCid,
        messages: this.store.getMessages(affectedCid),
      });
    }
    return { ok: true, convId };
  }

  async forwardMessage(accountId, targetPeerIds, targetThreadType, text) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(targetThreadType);
    const ids = (Array.isArray(targetPeerIds) ? targetPeerIds : [targetPeerIds])
      .map(String)
      .filter(Boolean);
    if (ids.length === 0) throw new Error("Thiếu hội thoại đích.");
    await entry.api.forwardMessage({ message: String(text || "") }, ids, zType);
    return { ok: true };
  }

  async togglePinConversation(accountId, peerId, threadType, pinned) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    await entry.api.setPinnedConversations(Boolean(pinned), String(peerId), zType);
    const convId = this.store.makeConvId(accountId, peerId);
    const conv = this.store.setConversationPinned(convId, Boolean(pinned));
    this._emitConversationsUpdated();
    return { ok: true, conversation: conv };
  }

  async setMuteConversation(accountId, peerId, threadType, mute) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    await entry.api.setMute(
      mute
        ? { action: MuteAction.MUTE, duration: MuteDuration.FOREVER }
        : { action: MuteAction.UNMUTE },
      String(peerId),
      zType
    );
    this.store.setPeerMuted(accountId, peerId, Boolean(mute));
    const acc = this.store.getAccount(accountId);
    if (acc) this.emitEvent("account_updated", this.store.toPublicAccount(acc));
    this._emitConversationsUpdated();
    return { ok: true };
  }

  async markUnread(accountId, peerId, threadType, unread) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    if (unread) {
      await entry.api.addUnreadMark(String(peerId), zType);
    } else {
      await entry.api.removeUnreadMark(String(peerId), zType);
    }
    const convId = this.store.makeConvId(accountId, peerId);
    this.store.setConversationUnread(convId, unread ? 1 : 0);
    const acc = this.store.getAccount(accountId);
    if (acc) this.emitEvent("account_updated", this.store.toPublicAccount(acc));
    this._emitConversationsUpdated();
    return { ok: true };
  }

  async sendTyping(accountId, peerId, threadType) {
    const entry = this.clients.get(accountId);
    if (!entry) return { ok: false };
    try {
      await entry.api.sendTypingEvent(String(peerId), toZaloThreadType(threadType));
    } catch {}
    return { ok: true };
  }

  async fetchChatInfo(accountId, peerId, threadType) {
    const { api } = this._requireClient(accountId);
    const convId = this.store.makeConvId(accountId, peerId);
    const pid = String(peerId);
    let about = "";
    let membersCount = 0;
    const members = [];

    if (threadType === "group") {
      try {
        const gRes = await api.getGroupInfo(pid);
        const g = gRes?.gridInfoMap?.[pid];
        if (g) {
          about = String(g.desc || "");
          const memberIds = (
            g.memberIds || toArray(g.memVerList).map((v) => String(v).split("_")[0])
          )
            .filter(Boolean)
            .slice(0, 60);
          membersCount = toNonNegNumber(g.totalMember, memberIds.length);
          const creatorId = String(g.creatorId || "");
          const adminIds = new Set(toArray(g.adminIds).map(String));
          if (memberIds.length > 0) {
            const mRes = await api.getGroupMembersInfo(memberIds);
            const profs = mRes?.profiles || {};
            for (const uid of memberIds) {
              const uidStr = String(uid);
              const p = profs[uid];
              const name = p?.displayName || p?.zaloName || uidStr;
              const avatar = p?.avatar || "";
              if (name !== uidStr) this._cacheName(accountId, uidStr, name);
              if (avatar) this._cacheAvatar(accountId, uidStr, avatar);
              members.push({
                id: uidStr,
                name,
                username: "",
                avatar,
                role:
                  uidStr === creatorId
                    ? "Trưởng nhóm"
                    : adminIds.has(uidStr)
                      ? "Phó nhóm"
                      : "",
                isBot: false,
              });
            }
          }
        }
      } catch {}
    } else {
      try {
        const uRes = await api.getUserInfo(pid);
        const prof = uRes?.changed_profiles?.[pid] || uRes?.unchanged_profiles?.[pid];
        if (prof) {
          about = [prof.status, prof.phoneNumber ? `SĐT: ${prof.phoneNumber}` : ""]
            .filter(Boolean)
            .join(" · ");
        }
      } catch {}
    }

    const { sharedMedia, sharedFiles, sharedLinks } = collectSharedChatItems(
      this.store.getMessages(convId)
    );

    const info = {
      convId,
      accountId,
      peerId: pid,
      about,
      membersCount,
      inviteLink: "",
      members,
      sharedMedia,
      sharedFiles,
      sharedLinks,
    };
    this.emitEvent("chat_info_ready", info);
    return info;
  }

  async findUserByPhone(accountId, phone) {
    const entry = this._requireClient(accountId);
    const cleanPhone = String(phone || "").replace(/[^\d+]/g, "").trim();
    if (!cleanPhone) throw new Error("Vui lòng nhập số điện thoại hợp lệ.");
    const user = await entry.api.findUser(cleanPhone);
    const uid = String(user?.uid || user?.userId || "");
    if (!uid) throw new Error("Không tìm thấy người dùng Zalo với số điện thoại này.");
    const title = user.display_name || user.zalo_name || cleanPhone;
    const avatar = user.avatar || "";
    this._cacheName(accountId, uid, title);
    this._cacheAvatar(accountId, uid, avatar);
    const conv = this.store.upsertConversation({
      accountId,
      platform: "zalo",
      peerId: uid,
      threadType: "user",
      title,
      avatar,
    });
    this._emitConversationsUpdated();
    return { conversation: conv };
  }

  async searchStickers(accountId, keyword) {
    const entry = this._requireClient(accountId);
    const q = String(keyword || "").trim() || "vui";
    const basic = await entry.api.searchSticker(q, 24);
    const ids = toArray(basic)
      .map((s) => Number(s?.sticker_id || s?.id || 0))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, 24);
    if (ids.length === 0) return { stickers: [] };
    const details = await entry.api.getStickersDetail(ids);
    const stickers = toArray(details)
      .filter((d) => d && d.id)
      .map((d) => ({
        id: Number(d.id),
        cateId: Number(d.cateId || 0),
        type: Number(d.type || 0),
        url: d.stickerWebpUrl || d.stickerUrl || d.stickerSpriteUrl || "",
      }))
      .filter((d) => d.url);
    return { stickers };
  }

  async sendSticker(accountId, peerId, threadType, sticker) {
    const entry = this._requireClient(accountId);
    const zType = toZaloThreadType(threadType);
    const res = await entry.api.sendSticker(
      {
        id: Number(sticker.id),
        cateId: Number(sticker.cateId || 0),
        type: Number(sticker.type || 0),
      },
      String(peerId),
      zType
    );
    const msgId = String(res?.msgId || `local_${Date.now()}`);
    const { message, conversation, replacedLocalId } = this.store.appendMessage(
      {
        id: msgId,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: entry.ownId,
        senderName: "Bạn",
        senderAvatar: this.avatarByPeer.get(`${accountId}:${entry.ownId}`) || "",
        isSelf: true,
        text: "[Sticker]",
        mediaType: "Sticker",
        mediaUrl: sticker.url || null,
        timestamp: Date.now(),
        status: "sent",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", { message, conversation, replaceLocalId: replacedLocalId });
    return { message, conversation };
  }

  async disconnectAccount(accountId, { purgeCaches = false } = {}) {
    const entry = this.clients.get(accountId);
    if (entry) {
      try {
        entry.api.listener?.stop?.();
        entry.api.listener?.removeAllListeners?.();
      } catch {}
      this.clients.delete(accountId);
    }
    if (purgeCaches) {
      this._purgeAccountCaches(accountId);
    }
  }

  async shutdown() {
    for (const flowId of [...this.pendingFlows.keys()]) this.cancelFlow(flowId);
    for (const accountId of [...this.clients.keys()]) await this.disconnectAccount(accountId);
  }
}
