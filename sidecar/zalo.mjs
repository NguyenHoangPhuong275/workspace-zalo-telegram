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
  isZaloRecallPayload,
  isZaloDeletePayload,
  extractZaloDeleteIds,
  zaloIconToEmoji,
} from "./zalo-codec.mjs";
import {
  errorMessage,
  formatMessagePreview,
  isTemporaryMessageId,
  normalizeEpochMs,
  setBoundedMapEntry,
  toArray,
  toNonNegNumber,
} from "./store.mjs";

export { emojiToZaloIcon, extractZaloMessagePayload, zaloIconToEmoji };

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_RAW_MESSAGES = 500;
const MAX_LAST_INCOMING_RAW = 500;
const MAX_PEER_CACHE = 4000;
const MAX_PENDING_QR_FLOWS = 20;
const TYPING_EMIT_DEBOUNCE_MS = 1500;
const TYPING_EXPIRY_MS = 6000;
const TYPING_SEND_THROTTLE_MS = 3500;
const RECONNECT_BACKOFF_MS = [5000, 15000, 30000];
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const SHARED_MEDIA_TYPES = new Set(["Ảnh", "Video", "GIF"]);
const SHARED_LINK_RE = /https?:\/\/\S+/i;

function toZaloThreadType(threadType) {
  return threadType === "group" ? ThreadType.Group : ThreadType.User;
}

function classifyUploadMediaType(fileName) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  if (ext === ".gif") return "GIF";
  if (IMAGE_EXTS.has(ext)) return "Ảnh";
  if (VIDEO_EXTS.has(ext)) return "Video";
  return "Tệp";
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
    if (!m || m.recalled) continue;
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
    this.pendingFlows = new Map(); // flowId -> { abort, cancelled }
    this.connectingByAccount = new Map(); // accountId -> Promise<PublicAccount>
    this.syncingByAccount = new Map(); // accountId -> Promise<{ synced: true }>
    this.avatarByPeer = new Map(); // `${accountId}:${peerId}` -> url
    this.nameByUid = new Map(); // `${accountId}:${uid}` -> display name
    this.rawMessages = new Map(); // `${convId}:${msgId}` -> SendMessageQuote data
    this.lastIncomingRawByConv = new Map(); // convId -> SendSeenEventMessageParams
    this.reconnectTimers = new Map(); // accountId -> { timer, attempts }
    this.disconnectedAccounts = new Set(); // accountId
    this.typingExpiryTimers = new Map(); // `${convId}::${senderId}` -> { timer, lastEmitAt }
    this.lastTypingSentAt = new Map(); // `${accountId}:${peerId}` -> epoch ms
    this.deletedIdsByAccount = new Map(); // accountId -> Set<string>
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

  _teardownListener(api) {
    const listener = api?.listener;
    if (!listener) return;
    try {
      listener.removeAllListeners?.();
    } catch {}
    try {
      // Defuse any pending zca-js internal retry setTimeout so stale sockets never resurrect
      listener.canRetry = () => false;
      listener.start = () => {};
    } catch {}
    try {
      listener.stop?.();
    } catch {}
  }

  _clearReconnectTimer(accountId) {
    const rec = this.reconnectTimers.get(accountId);
    if (rec?.timer) clearTimeout(rec.timer);
    this.reconnectTimers.delete(accountId);
  }

  _clearAccountRuntimeTimers(accountId) {
    this._clearReconnectTimer(accountId);
    this.disconnectedAccounts.delete(accountId);
    const prefix = `${accountId}:`;
    for (const [key, entry] of [...this.typingExpiryTimers.entries()]) {
      if (key.startsWith(prefix)) {
        if (entry?.timer) clearTimeout(entry.timer);
        this.typingExpiryTimers.delete(key);
      }
    }
    for (const key of [...this.lastTypingSentAt.keys()]) {
      if (key.startsWith(prefix)) this.lastTypingSentAt.delete(key);
    }
    for (const key of [...this.lastIncomingRawByConv.keys()]) {
      if (key.startsWith(prefix)) this.lastIncomingRawByConv.delete(key);
    }
  }

  _scheduleReconnect(accountId) {
    if (this.connectingByAccount.has(accountId)) return;
    const acc = this.store.getAccount(accountId);
    if (!acc || acc.platform !== "zalo" || !acc.credentials) return;
    const prev = this.reconnectTimers.get(accountId);
    const attempts = prev ? prev.attempts : 0;
    if (attempts >= RECONNECT_BACKOFF_MS.length) return;
    if (prev?.timer) clearTimeout(prev.timer);
    const delayMs = RECONNECT_BACKOFF_MS[attempts];
    const timer = setTimeout(() => {
      const current = this.reconnectTimers.get(accountId);
      if (current?.timer === timer) {
        current.timer = null;
      }
      const latestAcc = this.store.getAccount(accountId);
      if (!latestAcc || latestAcc.platform !== "zalo" || !latestAcc.credentials) {
        this._clearReconnectTimer(accountId);
        return;
      }
      if (latestAcc.status === "online" || this.connectingByAccount.has(accountId)) return;
      this.connectWithCredentials(latestAcc.id, latestAcc.credentials, latestAcc.label).catch(
        (err) => {
          this._emitAccountStatus(latestAcc.id, "error", errorMessage(err));
          this._scheduleReconnect(latestAcc.id);
        }
      );
    }, delayMs);
    timer.unref?.();
    this.reconnectTimers.set(accountId, { timer, attempts: attempts + 1 });
  }

  _purgeAccountCaches(accountId) {
    this._clearAccountRuntimeTimers(accountId);
    this.deletedIdsByAccount.delete(accountId);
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
    const existing = this.connectingByAccount.get(accountId);
    if (existing) return existing;
    const promise = (async () => {
      this._emitAccountStatus(accountId, "connecting", null);
      const api = await this._createZaloInstance().login(creds);
      return await this._finalizeApi(api, creds, label, null, accountId);
    })();
    this.connectingByAccount.set(accountId, promise);
    try {
      return await promise;
    } finally {
      if (this.connectingByAccount.get(accountId) === promise) {
        this.connectingByAccount.delete(accountId);
      }
    }
  }

  async _finalizeApi(api, credentials, label, scannedInfo, forcedAccountId = null) {
    const ownId = String(api.getOwnId());
    const ctx = typeof api.getContext === "function" ? api.getContext() : null;
    const cloudPeerId = String(ctx?.loginInfo?.send2me_id || "").trim();
    const accountId = forcedAccountId || `zalo_${ownId}`;

    if (forcedAccountId && !this.store.getAccount(forcedAccountId)) {
      this._teardownListener(api);
      throw new Error("Tài khoản Zalo đã bị gỡ trong lúc kết nối.");
    }

    const prev = this.clients.get(accountId);
    if (prev) {
      this._teardownListener(prev.api);
    }
    this._clearAccountRuntimeTimers(accountId);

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

    if (forcedAccountId && !this.store.getAccount(forcedAccountId)) {
      this._teardownListener(api);
      throw new Error("Tài khoản Zalo đã bị gỡ trong lúc kết nối.");
    }

    this._cacheAvatar(accountId, ownId, avatar);

    const pub = this.store.upsertAccount({
      id: accountId,
      platform: "zalo",
      label: label?.trim() || displayName,
      displayName,
      externalUserId: ownId,
      cloudPeerId,
      phone,
      avatar,
      status: "online",
      error: null,
      credentials: credentials || this.store.getAccount(accountId)?.credentials || null,
      lastSyncAt: Date.now(),
    });

    this.clients.set(accountId, { api, ownId, cloudPeerId });
    this._attachListener(accountId, api, ownId);
    this.emitEvent("account_updated", pub);

    this.syncAccount(accountId).catch((err) => {
      process.stderr.write(`[zalo:${accountId}] sync error: ${errorMessage(err)}\n`);
    });

    return pub;
  }

  _applyRecall(accountId, peerId, rawIds, { isBatch = false } = {}) {
    const ids = toArray(rawIds)
      .filter((v) => v !== undefined && v !== null && v !== "" && String(v) !== "0")
      .map(String);
    if (ids.length === 0) return [];

    const recalled = this.store.recallMessages(accountId, peerId, ids);
    let anyPreviewChanged = false;
    for (const entry of recalled) {
      const { convId, recalledMessages, quoteUpdatedMessages, convPreviewChanged, pinnedChanged } =
        entry;
      for (const m of recalledMessages) {
        this.rawMessages.delete(`${convId}:${String(m.id)}`);
        if (m.cliMsgId) this.rawMessages.delete(`${convId}:${String(m.cliMsgId)}`);
      }
      if (!isBatch) {
        const conv = this.store.getConversation(convId);
        for (const m of recalledMessages) {
          this.emitEvent("message_updated", { convId, message: m, conversation: conv });
        }
        for (const qm of quoteUpdatedMessages) {
          this.emitEvent("message_updated", { convId, message: qm });
        }
      }
      if (pinnedChanged) {
        this.emitEvent("pinned_messages_updated", {
          convId,
          pinned: this.store.getPinnedMessages(convId),
        });
      }
      if (convPreviewChanged) anyPreviewChanged = true;
    }
    if (!isBatch && anyPreviewChanged) {
      this._emitConversationsUpdated(accountId);
    }
    return recalled.map((r) => r.convId);
  }

  _recordDeletedIds(accountId, rawIds) {
    const clean = toArray(rawIds).map(String).filter((s) => s && s !== "0");
    if (!accountId || clean.length === 0) return [];
    let set = this.deletedIdsByAccount.get(accountId);
    if (!set) {
      set = new Set();
      this.deletedIdsByAccount.set(accountId, set);
    }
    for (const id of clean) {
      if (set.has(id)) set.delete(id);
      set.add(id);
    }
    while (set.size > 2000) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
    return clean;
  }

  _hasDeletedId(accountId, ...ids) {
    const set = this.deletedIdsByAccount.get(accountId);
    if (!set || set.size === 0) return false;
    for (const id of ids) {
      const s = id ? String(id) : "";
      if (s && s !== "0" && set.has(s)) return true;
    }
    return false;
  }

  _applyDelete(accountId, peerId, rawIds, { isBatch = false } = {}) {
    const ids = this._recordDeletedIds(accountId, rawIds);
    if (ids.length === 0) return [];
    const pinnedBeforeByConv = new Map();
    if (!isBatch) {
      const candidates = peerId
        ? [this.store.makeConvId(accountId, peerId)]
        : [...new Set(ids)]; // store checks all convs for account when peerId is falsy
      if (peerId) {
        for (const cid of candidates) {
          pinnedBeforeByConv.set(cid, this.store.getPinnedMessages(cid).length);
        }
      }
    }
    const affected = this.store.deleteMessages(accountId, peerId, ids);
    for (const affectedCid of affected) {
      for (const id of ids) {
        this.rawMessages.delete(`${affectedCid}:${id}`);
      }
      if (!isBatch) {
        this.emitEvent("messages_updated", {
          convId: affectedCid,
          messages: this.store.getMessages(affectedCid),
        });
        const nextPinned = this.store.getPinnedMessages(affectedCid);
        const prevPinnedLen = pinnedBeforeByConv.get(affectedCid);
        if (prevPinnedLen === undefined || nextPinned.length !== prevPinnedLen) {
          this.emitEvent("pinned_messages_updated", { convId: affectedCid, pinned: nextPinned });
        }
      }
    }
    if (!isBatch && affected.length > 0) {
      this._emitConversationsUpdated(accountId);
    }
    return affected;
  }

  _clearTypingTimer(convId, senderId) {
    const key = `${convId}::${String(senderId || "")}`;
    const entry = this.typingExpiryTimers.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.typingExpiryTimers.delete(key);
  }

  _attachListener(accountId, api, ownId) {
    const listener = api.listener;
    if (!listener) return;
    const isCurrentClient = () => this.clients.get(accountId)?.api === api;

    listener.on("connected", () => {
      if (!isCurrentClient()) return;
      this._clearReconnectTimer(accountId);
      const wasDisconnected = this.disconnectedAccounts.delete(accountId);
      this._emitAccountStatus(accountId, "online", null);
      if (wasDisconnected) {
        try {
          api.listener?.requestOldMessages?.(ThreadType.User);
          api.listener?.requestOldMessages?.(ThreadType.Group);
          api.listener?.requestOldReactions?.(ThreadType.User);
          api.listener?.requestOldReactions?.(ThreadType.Group);
        } catch {}
      }
    });

    listener.on("disconnected", (code) => {
      if (!isCurrentClient()) return;
      this.disconnectedAccounts.add(accountId);
      if (code === 1000 || code === 3000 || code === 3003) return;
      this._emitAccountStatus(accountId, "reconnecting", null);
    });

    listener.on("closed", (code, reason) => {
      if (!isCurrentClient()) return;
      const cleanReason = String(reason || "").trim();
      const errMsg =
        code === 1000
          ? null
          : code === 3000
            ? "Phiên Zalo bị ngắt do đăng nhập trên thiết bị/trình duyệt khác (3000)"
            : code === 3003
              ? "Phiên Zalo đã bị đăng xuất từ xa (3003)"
              : cleanReason
                ? `Đóng kết nối (${code}): ${cleanReason}`
                : `Đóng kết nối (${code})`;
      this._emitAccountStatus(accountId, "offline", errMsg);
      if (code !== 1000 && code !== 3000 && code !== 3003) {
        this._scheduleReconnect(accountId);
      }
    });

    listener.on("error", (err) => {
      if (!isCurrentClient()) return;
      process.stderr.write(`[zalo:${accountId}] listener error: ${errorMessage(err)}\n`);
    });

    const ingestMessage = (message, { incrementUnread = false, isBatch = false } = {}) => {
      try {
        if (!message || !message.data) return null;
        const data = message.data;
        const isSelf = Boolean(message.isSelf || (data.uidFrom && String(data.uidFrom) === ownId));
        const threadType = message.type === ThreadType.Group ? "group" : "user";
        const peerId = String(message.threadId || (isSelf ? data.idTo : data.uidFrom) || "");
        if (!peerId) return null;

        const convId = this.store.makeConvId(accountId, peerId);

        // Handle delete-for-me / chat.delete tombstones that Zalo emits in live/old_messages streams
        if (isZaloDeletePayload(data)) {
          const deleteIds = [
            ...extractZaloDeleteIds(data),
            data?.msgId ? String(data.msgId) : "",
            data?.realMsgId && String(data.realMsgId) !== "0" ? String(data.realMsgId) : "",
          ];
          this._applyDelete(accountId, peerId, deleteIds, { isBatch });
          return convId;
        }
        if (this._hasDeletedId(accountId, data?.msgId, data?.cliMsgId, data?.realMsgId)) {
          return null;
        }
        // Handle recalled/undo payloads that Zalo may replay inside old_messages or message streams
        if (isZaloRecallPayload(data)) {
          const recallIds = [data.content?.globalMsgId, data.content?.cliMsgId, data.realMsgId];
          this._applyRecall(accountId, peerId, recallIds, { isBatch });
          return convId;
        }

        const acc = !isBatch ? this.store.getAccount(accountId) : null;
        const prevPub = acc ? this.store.toPublicAccount(acc) : null;
        const { text, mediaType, mediaUrl, fullMediaUrl } = extractZaloMessagePayload(data);
        const normalizedTs = normalizeEpochMs(data.ts, Date.now());
        const senderId = String(data.uidFrom || (isSelf ? ownId : peerId));
        const senderName = isSelf
          ? "Bạn"
          : data.dName ||
            this.nameByUid.get(`${accountId}:${senderId}`) ||
            this.store.getConversation(convId)?.title ||
            senderId;
        if (!isSelf && senderName && senderName !== senderId) {
          this._cacheName(accountId, senderId, senderName);
        }
        const msgId = String(data.msgId || data.cliMsgId || `${normalizedTs}_${Math.random()}`);
        const cliMsgId = String(data.cliMsgId || "");
        const senderAvatar = this.avatarByPeer.get(`${accountId}:${senderId}`) || "";

        this._rememberQuoteData(convId, msgId, data);

        if (!isSelf && !isBatch && data.msgId && data.cliMsgId) {
          setBoundedMapEntry(
            this.lastIncomingRawByConv,
            convId,
            {
              msgId: String(data.msgId),
              cliMsgId: String(data.cliMsgId),
              uidFrom: senderId,
              idTo: threadType === "group" ? peerId : String(data.idTo || ownId),
              msgType: String(data.msgType || "webchat"),
              st: toNonNegNumber(data.st, 0),
              at: toNonNegNumber(data.at, 0),
              cmd: toNonNegNumber(data.cmd, 0),
              ts: data.ts ?? normalizedTs,
            },
            MAX_LAST_INCOMING_RAW
          );
        }

        let replyTo = null;
        if (data.quote && (data.quote.globalMsgId || data.quote.msgId || data.quote.cliMsgId)) {
          replyTo = {
            id: String(data.quote.globalMsgId || data.quote.msgId || data.quote.cliMsgId),
            senderName: String(data.quote.fromD || ""),
            text: typeof data.quote.msg === "string" ? data.quote.msg : "",
          };
        }

        const {
          message: savedMsg,
          conversation,
          isNew,
          changed,
          replacedLocalId,
        } = this.store.appendMessage(
          {
            id: msgId,
            cliMsgId,
            accountId,
            platform: "zalo",
            peerId,
            threadType,
            convTitle: threadType === "user" && !isSelf ? senderName : undefined,
            senderId,
            senderName,
            senderAvatar,
            isSelf,
            text,
            mediaType,
            mediaUrl,
            fullMediaUrl,
            timestamp: normalizedTs,
            replyToId: replyTo?.id || null,
            replyTo,
            status: "delivered",
          },
          { incrementUnread: incrementUnread && !isSelf, clearUnreadOnSelf: !isBatch && isSelf }
        );

        if (!isBatch) {
          if (isNew && !replacedLocalId) {
            this.emitEvent("message_new", {
              message: savedMsg,
              conversation,
              replaceLocalId: null,
            });
          } else if (changed || replacedLocalId) {
            this.emitEvent("message_updated", {
              convId,
              message: savedMsg,
              conversation,
              replaceLocalId: replacedLocalId || null,
            });
          }
          if (!isSelf) {
            this._clearTypingTimer(convId, senderId);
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
          if (acc && prevPub) {
            const nextPub = this.store.toPublicAccount(acc);
            if (
              nextPub.unreadTotal !== prevPub.unreadTotal ||
              nextPub.conversationCount !== prevPub.conversationCount
            ) {
              this.emitEvent("account_updated", nextPub);
            }
          }
        }
        return convId;
      } catch (err) {
        process.stderr.write(`[zalo:${accountId}] ingestMessage failed: ${errorMessage(err)}\n`);
        return null;
      }
    };

    const ingestReaction = (reaction, { isBatch = false } = {}) => {
      try {
        if (!reaction || !reaction.data) return null;
        const data = reaction.data;
        let content = data.content;
        if (typeof content === "string") {
          try {
            content = JSON.parse(content);
          } catch {
            return null;
          }
        }
        if (!content || typeof content !== "object") return null;

        const isSelf = Boolean(reaction.isSelf || (data.uidFrom && String(data.uidFrom) === ownId));
        const isGroup = Boolean(reaction.isGroup || reaction.type === ThreadType.Group);
        const peerId = String(
          reaction.threadId || (isGroup || isSelf ? data.idTo : data.uidFrom) || ""
        );
        if (!peerId) return null;
        const convId = this.store.makeConvId(accountId, peerId);
        const rMsgs = content.rMsg;
        if (!Array.isArray(rMsgs) || rMsgs.length === 0) return null;

        const rIcon = content.rIcon;
        const rType = content.rType;
        const isRemove =
          rIcon === Reactions.NONE || rIcon === "" || rIcon === undefined || Number(rType) === -1;
        const emoji = isRemove ? "" : zaloIconToEmoji(rIcon);
        const actorId = String(data.uidFrom || (isSelf ? ownId : peerId));

        let changedAny = false;
        for (const item of rMsgs) {
          const gId = item?.gMsgID ? String(item.gMsgID) : "";
          const cId = item?.cMsgID ? String(item.cMsgID) : "";
          const res = this.store.applyActorReaction(convId, gId, {
            emoji,
            isSelf,
            cliMsgId: cId,
            actorId,
            remove: isRemove,
            singleSelfMode: true,
          });
          if (res?.changed) {
            changedAny = true;
            if (!isBatch) {
              this.emitEvent("message_updated", { convId, message: res.message });
            }
          }
        }
        return changedAny ? convId : null;
      } catch {
        return null;
      }
    };

    listener.on("message", (message) => {
      if (!isCurrentClient()) return;
      ingestMessage(message, { incrementUnread: true, isBatch: false });
    });
    listener.on("old_messages", (messages) => {
      if (!isCurrentClient() || !Array.isArray(messages)) return;
      const affectedConvs = new Set();
      for (const m of messages) {
        const cid = ingestMessage(m, { incrementUnread: false, isBatch: true });
        if (cid) affectedConvs.add(cid);
      }
      for (const cid of affectedConvs) {
        this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
      }
      if (affectedConvs.size > 0) {
        this._emitConversationsUpdated(accountId);
      }
    });

    listener.on("reaction", (reaction) => {
      if (!isCurrentClient()) return;
      ingestReaction(reaction, { isBatch: false });
    });
    listener.on("old_reactions", (reactions) => {
      if (!isCurrentClient() || !Array.isArray(reactions)) return;
      const affectedConvs = new Set();
      for (const r of reactions) {
        const cid = ingestReaction(r, { isBatch: true });
        if (cid) affectedConvs.add(cid);
      }
      for (const cid of affectedConvs) {
        this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
      }
    });

    listener.on("typing", (typing) => {
      if (!isCurrentClient()) return;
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

        const key = `${convId}::${typerUid}`;
        const now = Date.now();
        const prevEntry = this.typingExpiryTimers.get(key);
        if (prevEntry?.timer) clearTimeout(prevEntry.timer);
        const shouldEmitActive = !prevEntry || now - prevEntry.lastEmitAt >= TYPING_EMIT_DEBOUNCE_MS;

        const timer = setTimeout(() => {
          const cur = this.typingExpiryTimers.get(key);
          if (cur?.timer === timer) this.typingExpiryTimers.delete(key);
          if (!isCurrentClient()) return;
          this.emitEvent("typing", {
            convId,
            accountId,
            peerId,
            senderId: typerUid,
            senderName: "",
            actionType: "typing",
            active: false,
          });
        }, TYPING_EXPIRY_MS);
        timer.unref?.();

        this.typingExpiryTimers.set(key, {
          timer,
          lastEmitAt: shouldEmitActive ? now : prevEntry.lastEmitAt,
        });

        if (shouldEmitActive) {
          this.emitEvent("typing", {
            convId,
            accountId,
            peerId,
            senderId: typerUid,
            senderName,
            actionType: "typing",
            active: true,
          });
        }
      } catch {}
    });

    listener.on("seen_messages", (seenList) => {
      if (!isCurrentClient()) return;
      try {
        if (!Array.isArray(seenList)) return;
        let convsChanged = false;
        let accountUnreadChanged = false;
        for (const s of seenList) {
          const isGroup = s?.type === ThreadType.Group || Array.isArray(s?.data?.seenUids);
          const peerId = String(s?.threadId || s?.data?.groupId || s?.data?.idTo || "");
          if (!peerId) continue;
          const convId = this.store.makeConvId(accountId, peerId);

          if (isGroup) {
            const seenUids = toArray(s?.data?.seenUids).map(String);
            if (seenUids.includes(ownId) || s?.isSelf) {
              const existing = this.store.getConversation(convId);
              if (existing && existing.unreadCount > 0) {
                this.store.markConversationRead(convId);
                convsChanged = true;
                accountUnreadChanged = true;
              }
            }
            if (!seenUids.some((u) => u && u !== ownId)) continue;
          }

          const upToId = s?.data?.msgId || s?.data?.realMsgId || null;
          const res = this.store.markOutgoingSeenWithIds(convId, upToId);
          if (res?.updatedIds?.length) {
            this.emitEvent("messages_read", {
              convId,
              updatedIds: res.updatedIds,
              status: "seen",
            });
          }
        }
        if (accountUnreadChanged) {
          const acc = this.store.getAccount(accountId);
          if (acc) this.emitEvent("account_updated", this.store.toPublicAccount(acc));
        }
        if (convsChanged) {
          this._emitConversationsUpdated(accountId);
        }
      } catch {}
    });

    listener.on("delivered_messages", (deliveredList) => {
      if (!isCurrentClient()) return;
      try {
        if (!Array.isArray(deliveredList)) return;
        for (const d of deliveredList) {
          const peerId = String(d?.threadId || d?.data?.groupId || d?.data?.idTo || "");
          if (!peerId) continue;
          const convId = this.store.makeConvId(accountId, peerId);
          const seenUids = toArray(d?.data?.seenUids).map(String);
          const deliveredUids = toArray(d?.data?.deliveredUids).map(String);
          const isGroup = d?.type === ThreadType.Group || Boolean(d?.data?.groupId);
          const peerSeen = Number(d?.data?.seen) === 1 || seenUids.some((u) => u && u !== ownId);

          if (peerSeen) {
            const upToId = d?.data?.msgId || d?.data?.realMsgId || null;
            const res = this.store.markOutgoingSeenWithIds(convId, upToId);
            if (res?.updatedIds?.length) {
              this.emitEvent("messages_read", {
                convId,
                updatedIds: res.updatedIds,
                status: "seen",
              });
            }
            continue;
          }

          if (isGroup && d?.isSelf && !deliveredUids.some((u) => u && u !== ownId)) continue;
          const ids = [d?.data?.msgId, d?.data?.realMsgId].filter(Boolean).map(String);
          const res = this.store.markOutgoingDelivered(convId, ids);
          if (res?.updatedIds?.length) {
            this.emitEvent("messages_read", {
              convId,
              updatedIds: res.updatedIds,
              status: "delivered",
            });
          }
        }
      } catch {}
    });

    listener.on("undo", (undo) => {
      if (!isCurrentClient()) return;
      try {
        const isGroup = Boolean(undo?.isGroup);
        const isSelf = Boolean(undo?.isSelf || (undo?.data?.uidFrom && String(undo.data.uidFrom) === ownId));
        const peerId = String(
          undo?.threadId || (isGroup || isSelf ? undo?.data?.idTo : undo?.data?.uidFrom) || ""
        );
        const ids = [
          undo?.data?.content?.globalMsgId,
          undo?.data?.content?.cliMsgId,
          undo?.data?.realMsgId,
        ];
        this._applyRecall(accountId, peerId, ids);
      } catch {}
    });

    listener.start({ retryOnClose: true });
  }

  async syncAccount(accountId) {
    const existingSync = this.syncingByAccount.get(accountId);
    if (existingSync) return existingSync;
    const promise = this._runSyncAccount(accountId);
    this.syncingByAccount.set(accountId, promise);
    try {
      return await promise;
    } finally {
      if (this.syncingByAccount.get(accountId) === promise) {
        this.syncingByAccount.delete(accountId);
      }
    }
  }

  async _runSyncAccount(accountId) {
    const client = this._requireClient(accountId, "Tài khoản Zalo chưa kết nối.");
    const { api, ownId } = client;
    const ctx = typeof api.getContext === "function" ? api.getContext() : null;
    const cloudPeerId = String(client.cloudPeerId || ctx?.loginInfo?.send2me_id || "").trim();

    if (ownId && cloudPeerId && cloudPeerId !== ownId) {
      this.store.removeEmptyConversation(this.store.makeConvId(accountId, ownId));
    }

    const targetSelfPeer = cloudPeerId || ownId;
    if (targetSelfPeer) {
      const existingSelf = this.store.getConversation(this.store.makeConvId(accountId, targetSelfPeer));
      const preservedSelfTitle =
        existingSelf?.title &&
        existingSelf.title !== targetSelfPeer &&
        /^(cloud của tôi|my documents|my cloud|truyền file)$/i.test(existingSelf.title)
          ? existingSelf.title
          : "Cloud của tôi";
      this.store.upsertConversation({
        accountId,
        platform: "zalo",
        peerId: targetSelfPeer,
        threadType: "user",
        title: preservedSelfTitle,
      });
    }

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
      const accConvs = this.store.listAccountConversations(accountId);
      if (pinsRes.status === "fulfilled" && Array.isArray(pinsRes.value?.conversations)) {
        const pinnedSet = new Set(pinsRes.value.conversations.map(String));
        for (const conv of accConvs) {
          this.store.setConversationPinned(conv.id, pinnedSet.has(conv.peerId));
        }
      }
      if (
        muteRes.status === "fulfilled" &&
        muteRes.value &&
        (Array.isArray(muteRes.value.chatEntries) || Array.isArray(muteRes.value.groupChatEntries))
      ) {
        const entries = [
          ...toArray(muteRes.value.chatEntries),
          ...toArray(muteRes.value.groupChatEntries),
        ];
        const mutedSet = new Set(entries.map((entry) => String(entry?.id || "")).filter(Boolean));
        for (const conv of accConvs) {
          this.store.setPeerMuted(accountId, conv.peerId, mutedSet.has(conv.peerId));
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
    if (filePath && !hasFile) {
      throw new Error("Tệp đính kèm không còn tồn tại trong bộ đệm, vui lòng chọn lại.");
    }
    const cleanText = String(text || "");
    if (!cleanText.trim() && !hasFile) {
      throw new Error("Nội dung tin nhắn không được để trống.");
    }
    const quote = replyToId
      ? this.rawMessages.get(`${convId}:${String(replyToId)}`) || undefined
      : undefined;

    let payload;
    if (hasFile || quote) {
      payload = { msg: cleanText };
      if (quote) payload.quote = quote;
      if (hasFile) payload.attachments = [filePath];
    } else {
      payload = cleanText;
    }

    const mediaType = hasFile ? classifyUploadMediaType(filename || filePath) : null;
    const optimisticText =
      cleanText.trim() ||
      (hasFile && mediaType === "Tệp" && filename
        ? String(filename)
        : formatMessagePreview(cleanText, mediaType));
    const localId = `local_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const optimisticTs = Date.now();
    const senderAvatar = this.avatarByPeer.get(`${accountId}:${ownId}`) || "";

    const optimistic = this.store.appendMessage(
      {
        id: localId,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: ownId,
        senderName: "Bạn",
        senderAvatar,
        isSelf: true,
        text: optimisticText,
        mediaType,
        mediaUrl: previewUrl || null,
        replyToId: replyToId ? String(replyToId) : null,
        timestamp: optimisticTs,
        status: "sending",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", {
      message: optimistic.message,
      conversation: optimistic.conversation,
      replaceLocalId: null,
    });

    let res;
    try {
      res = await api.sendMessage(payload, String(peerId), zType);
    } catch (err) {
      if (this.store.removeMessage(convId, localId)) {
        this.emitEvent("messages_updated", {
          convId,
          messages: this.store.getMessages(convId),
        });
        this._emitConversationsUpdated(accountId);
      }
      throw err;
    }

    const textMsgId = res?.message?.msgId ? String(res.message.msgId) : "";
    const attMsgId = res?.attachment?.[0]?.msgId ? String(res.attachment[0].msgId) : "";
    const confirmedTs = Date.now();

    // When zca-js splits text + non-image attachment (or quoted attachment) into 2 separate messages
    if (hasFile && textMsgId && attMsgId && textMsgId !== attMsgId) {
      const textPart = this.store.appendMessage(
        {
          id: textMsgId,
          accountId,
          platform: "zalo",
          peerId: String(peerId),
          threadType,
          senderId: ownId,
          senderName: "Bạn",
          senderAvatar,
          isSelf: true,
          text: cleanText,
          mediaType: null,
          mediaUrl: null,
          replyToId: replyToId ? String(replyToId) : null,
          timestamp: Math.min(optimisticTs, confirmedTs - 1),
          status: "sent",
        },
        { incrementUnread: false }
      );
      if (textPart.isNew) {
        this.emitEvent("message_new", {
          message: textPart.message,
          conversation: textPart.conversation,
          replaceLocalId: textPart.replacedLocalId || null,
        });
      }

      const attText =
        mediaType === "Tệp" && filename
          ? String(filename)
          : formatMessagePreview("", mediaType);
      const { message, conversation, replacedLocalId } = this.store.appendMessage(
        {
          id: attMsgId,
          replaceLocalId: localId,
          accountId,
          platform: "zalo",
          peerId: String(peerId),
          threadType,
          senderId: ownId,
          senderName: "Bạn",
          senderAvatar,
          isSelf: true,
          text: attText,
          mediaType,
          mediaUrl: previewUrl || null,
          timestamp: confirmedTs,
          status: "sent",
        },
        { incrementUnread: false }
      );
      const effectiveReplaceId = replacedLocalId || localId;
      this.emitEvent("message_updated", {
        convId,
        message,
        conversation,
        replaceLocalId: effectiveReplaceId,
      });
      return { message, conversation, replaceLocalId: effectiveReplaceId };
    }

    const msgId = textMsgId || attMsgId || localId;
    const alreadyConfirmed = msgId !== localId ? this.store.getMessage(convId, msgId) : null;
    const { message, conversation, changed, replacedLocalId } = this.store.appendMessage(
      {
        id: msgId,
        replaceLocalId: msgId !== localId ? localId : null,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: ownId,
        senderName: "Bạn",
        senderAvatar,
        isSelf: true,
        text: alreadyConfirmed?.text || optimisticText,
        mediaType: alreadyConfirmed?.mediaType || mediaType,
        mediaUrl: alreadyConfirmed?.mediaUrl || previewUrl || null,
        replyToId: replyToId ? String(replyToId) : null,
        timestamp: alreadyConfirmed?.timestamp || confirmedTs,
        status: "sent",
      },
      { incrementUnread: false }
    );
    const effectiveReplaceId = msgId !== localId ? replacedLocalId || localId : null;
    if (!alreadyConfirmed || changed || replacedLocalId) {
      this.emitEvent("message_updated", {
        convId,
        message,
        conversation,
        replaceLocalId: effectiveReplaceId,
      });
    }
    return { message, conversation, replaceLocalId: effectiveReplaceId };
  }

  async addReaction(accountId, peerId, threadType, msgId, cliMsgId, emoji, remove = false) {
    const entry = this._requireClient(accountId);
    if (isTemporaryMessageId(msgId)) {
      throw new Error("Tin nhắn đang được gửi, vui lòng thử lại sau giây lát.");
    }
    const convId = this.store.makeConvId(accountId, peerId);
    const storedMsg = this.store.getMessage(convId, msgId, cliMsgId);
    if (storedMsg?.recalled) {
      throw new Error("Không thể thả cảm xúc cho tin nhắn đã thu hồi.");
    }
    const resolvedCliMsgId = String(cliMsgId || storedMsg?.cliMsgId || msgId);
    const zType = toZaloThreadType(threadType);
    const icon = remove ? Reactions.NONE : emojiToZaloIcon(emoji);

    const optimistic = this.store.applyActorReaction(convId, msgId, {
      emoji,
      isSelf: true,
      cliMsgId: resolvedCliMsgId,
      actorId: entry.ownId,
      remove,
      singleSelfMode: true,
    });
    if (optimistic?.changed) {
      this.emitEvent("message_updated", { convId, message: optimistic.message });
    }

    try {
      await entry.api.addReaction(icon, {
        data: { msgId: String(msgId), cliMsgId: resolvedCliMsgId },
        threadId: String(peerId),
        type: zType,
      });
    } catch (err) {
      if (optimistic?.changed) {
        const rolledBack = this.store.setMessageReactions(convId, msgId, optimistic.previousReactions);
        const current = this.store.getMessage(convId, msgId, resolvedCliMsgId);
        if (rolledBack && current) {
          this.emitEvent("message_updated", { convId, message: current });
        }
      }
      throw err;
    }
    return { ok: true };
  }

  async undoOrDeleteMessage(accountId, peerId, threadType, msgId, cliMsgId, uidFrom, recall = false) {
    const convId = this.store.makeConvId(accountId, peerId);
    const sid = String(msgId || "");
    const stored = this.store.getMessage(convId, sid, cliMsgId);
    const cid = String(cliMsgId || stored?.cliMsgId || sid);
    const resolvedUidFrom = String(uidFrom || stored?.senderId || "");
    if (sid && !isTemporaryMessageId(sid)) {
      const entry = this._requireClient(accountId);
      const zType = toZaloThreadType(threadType);
      try {
        if (recall) {
          await entry.api.undo({ msgId: sid, cliMsgId: cid }, String(peerId), zType);
        } else {
          await entry.api.deleteMessage(
            {
              data: {
                msgId: sid,
                cliMsgId: cid,
                uidFrom: resolvedUidFrom || entry.ownId,
              },
              threadId: String(peerId),
              type: zType,
            },
            true
          );
        }
      } catch (err) {
        const msg = errorMessage(err, "");
        if (!/(not found|already|deleted|không tồn tại|không tìm thấy)/i.test(msg)) {
          throw err;
        }
      }
    }

    if (recall) {
      this._applyRecall(accountId, peerId, [sid, cid].filter(Boolean));
      return { ok: true, convId, recalled: true };
    }

    this._applyDelete(accountId, peerId, [msgId, cliMsgId, stored?.cliMsgId], { isBatch: false });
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
      try {
        await entry.api.removeUnreadMark(String(peerId), zType);
      } catch {}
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
    const key = `${accountId}:${String(peerId)}`;
    const now = Date.now();
    const prevAt = this.lastTypingSentAt.get(key) || 0;
    if (now - prevAt < TYPING_SEND_THROTTLE_MS) {
      return { ok: true, throttled: true };
    }
    setBoundedMapEntry(this.lastTypingSentAt, key, now, MAX_PEER_CACHE);
    try {
      await entry.api.sendTypingEvent(String(peerId), toZaloThreadType(threadType));
    } catch {}
    return { ok: true };
  }

  async markConversationSeen(accountId, peerId, threadType) {
    const entry = this.clients.get(accountId);
    if (!entry) return { ok: false };
    const convId = this.store.makeConvId(accountId, peerId);
    const lastRaw = this.lastIncomingRawByConv.get(convId);
    if (!lastRaw) return { ok: true, skipped: true };
    this.lastIncomingRawByConv.delete(convId);
    try {
      await entry.api.sendSeenEvent?.([lastRaw], toZaloThreadType(threadType));
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async fetchChatInfo(accountId, peerId, threadType) {
    const entry = this.clients.get(accountId);
    const api = entry?.api || null;
    const convId = this.store.makeConvId(accountId, peerId);
    const pid = String(peerId);
    let about = "";
    let membersCount = 0;
    const members = [];

    if (api && threadType === "group") {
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
    } else if (api) {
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
    const convId = this.store.makeConvId(accountId, peerId);
    const senderAvatar = this.avatarByPeer.get(`${accountId}:${entry.ownId}`) || "";
    const localId = `local_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;

    const optimistic = this.store.appendMessage(
      {
        id: localId,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: entry.ownId,
        senderName: "Bạn",
        senderAvatar,
        isSelf: true,
        text: "[Sticker]",
        mediaType: "Sticker",
        mediaUrl: sticker.url || null,
        timestamp: Date.now(),
        status: "sending",
      },
      { incrementUnread: false }
    );
    this.emitEvent("message_new", {
      message: optimistic.message,
      conversation: optimistic.conversation,
      replaceLocalId: null,
    });

    let res;
    try {
      res = await entry.api.sendSticker(
        {
          id: Number(sticker.id),
          cateId: Number(sticker.cateId || 0),
          type: Number(sticker.type || 0),
        },
        String(peerId),
        zType
      );
    } catch (err) {
      if (this.store.removeMessage(convId, localId)) {
        this.emitEvent("messages_updated", {
          convId,
          messages: this.store.getMessages(convId),
        });
        this._emitConversationsUpdated(accountId);
      }
      throw err;
    }

    const msgId = res?.msgId ? String(res.msgId) : localId;
    const alreadyConfirmed = msgId !== localId ? this.store.getMessage(convId, msgId) : null;
    const { message, conversation, changed, replacedLocalId } = this.store.appendMessage(
      {
        id: msgId,
        replaceLocalId: msgId !== localId ? localId : null,
        accountId,
        platform: "zalo",
        peerId: String(peerId),
        threadType,
        senderId: entry.ownId,
        senderName: "Bạn",
        senderAvatar,
        isSelf: true,
        text: "[Sticker]",
        mediaType: "Sticker",
        mediaUrl: alreadyConfirmed?.mediaUrl || sticker.url || null,
        timestamp: alreadyConfirmed?.timestamp || Date.now(),
        status: "sent",
      },
      { incrementUnread: false }
    );
    const effectiveReplaceId = msgId !== localId ? replacedLocalId || localId : null;
    if (!alreadyConfirmed || changed || replacedLocalId) {
      this.emitEvent("message_updated", {
        convId,
        message,
        conversation,
        replaceLocalId: effectiveReplaceId,
      });
    }
    return { message, conversation, replaceLocalId: effectiveReplaceId };
  }

  async disconnectAccount(accountId, { purgeCaches = false } = {}) {
    const entry = this.clients.get(accountId);
    this.clients.delete(accountId);
    this._clearAccountRuntimeTimers(accountId);
    if (entry) {
      this._teardownListener(entry.api);
    }
    if (purgeCaches) {
      this._purgeAccountCaches(accountId);
    }
  }

  compactCaches(aggressive = false) {
    const keepRaw = aggressive ? 120 : 260;
    while (this.rawMessages.size > keepRaw) {
      const oldestKey = this.rawMessages.keys().next().value;
      if (oldestKey === undefined) break;
      this.rawMessages.delete(oldestKey);
    }
    const keepMeta = aggressive ? 800 : 2000;
    while (this.avatarByPeer.size > keepMeta) {
      const k = this.avatarByPeer.keys().next().value;
      if (k === undefined) break;
      this.avatarByPeer.delete(k);
    }
    while (this.nameByUid.size > keepMeta) {
      const k = this.nameByUid.keys().next().value;
      if (k === undefined) break;
      this.nameByUid.delete(k);
    }
    const now = Date.now();
    for (const [key, lastAt] of this.lastTypingSentAt.entries()) {
      if (now - lastAt > 60_000) this.lastTypingSentAt.delete(key);
    }
  }

  async shutdown() {
    for (const flowId of [...this.pendingFlows.keys()]) this.cancelFlow(flowId);
    for (const accountId of [...this.clients.keys()]) await this.disconnectAccount(accountId);
  }
}
