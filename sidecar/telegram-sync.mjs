import crypto from "node:crypto";
import {
  sanitizeConversationPatch,
  setBoundedMapEntry,
  toArray,
  toNonNegNumber,
} from "./store.mjs";

const MAX_ROLLBACK_ENTRIES = 100;
const MAX_PENDING_FLOWS = 20;
const PENDING_FLOW_TTL_MS = 30 * 60 * 1000;

export class TelegramSyncController {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    // Pending unauthenticated Telegram QR flows: flowId (= accountId) -> { accountId, rawLabel, createdAt }
    this.pendingFlows = new Map();
    // Optimistic reaction rollback snapshots: `${convId}:${msgId}` -> previous reactions array
    this.reactionRollbackMap = new Map();
  }

  _prunePendingFlows(now = Date.now()) {
    for (const [flowId, flow] of this.pendingFlows) {
      if (now - flow.createdAt > PENDING_FLOW_TTL_MS) {
        this.pendingFlows.delete(flowId);
      }
    }
    while (this.pendingFlows.size > MAX_PENDING_FLOWS) {
      const oldestKey = this.pendingFlows.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingFlows.delete(oldestKey);
    }
  }

  _resolveTelegramLabel(label) {
    const existingCount = this.store
      .listAccountsRaw()
      .filter((a) => a.platform === "telegram").length;
    const rawLabel = String(label || "").trim();
    const resolvedLabel =
      rawLabel || (existingCount === 0 ? "Telegram" : `Telegram #${existingCount + 1}`);
    return { rawLabel, resolvedLabel };
  }

  _requirePeerConv(accountId, rawPeerId) {
    const peerId = String(rawPeerId || "");
    if (!peerId) return null;
    return { peerId, convId: this.store.makeConvId(accountId, peerId) };
  }

  _emitConversationsUpdated() {
    this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
  }

  _mergeHistoryBatch(accountId, messages, forcedPeerId = "", forcedConvId = "") {
    if (!Array.isArray(messages) || messages.length === 0) return 0;
    let count = 0;
    for (const m of messages) {
      if (!m || m.id === undefined) continue;
      const peerId = forcedPeerId || String(m.peerId || "");
      if (!peerId) continue;
      this.store.mergeHistoryMessage(
        {
          ...m,
          ...(forcedConvId ? { convId: forcedConvId } : {}),
          accountId,
          platform: "telegram",
          peerId,
        },
        { schedule: false }
      );
      count += 1;
    }
    return count;
  }

  cleanupAccount(accountId) {
    if (!accountId) return;
    this.pendingFlows.delete(accountId);
    const prefix = `${accountId}:`;
    for (const key of [...this.reactionRollbackMap.keys()]) {
      if (key.startsWith(prefix)) this.reactionRollbackMap.delete(key);
    }
  }

  startQrFlow(label = "") {
    const now = Date.now();
    this._prunePendingFlows(now);
    const accountId = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
    const rawLabel = String(label || "").trim();
    setBoundedMapEntry(
      this.pendingFlows,
      accountId,
      { accountId, rawLabel, createdAt: now },
      MAX_PENDING_FLOWS
    );
    return { flowId: accountId, accountId };
  }

  cancelFlow(flowId) {
    if (!this.pendingFlows.has(flowId)) return null;
    this.pendingFlows.delete(flowId);
    return { flowId, cancelled: true, closeWebviewId: flowId };
  }

  addWebviewAccount(label = "") {
    const id = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
    const { rawLabel, resolvedLabel } = this._resolveTelegramLabel(label);
    const account = this.store.upsertAccount({
      id,
      platform: "telegram",
      mode: "webview",
      customLabel: Boolean(rawLabel),
      label: resolvedLabel,
      displayName: resolvedLabel,
      status: "connecting",
      unreadOverride: 0,
    });
    this.emitEvent("account_updated", account);
    return { account };
  }

  toggleOptimisticReaction(convId, msgId, emoji, remove) {
    const res = this.store.toggleReaction(convId, msgId, remove ? "" : emoji, true, "", true);
    if (res?.messages) {
      const key = `${convId}:${msgId}`;
      if (!this.reactionRollbackMap.has(key)) {
        setBoundedMapEntry(
          this.reactionRollbackMap,
          key,
          res.previousReactions,
          MAX_ROLLBACK_ENTRIES
        );
      }
      this.emitEvent("messages_updated", { convId, messages: res.messages });
    }
    return { ok: true };
  }

  updateWebviewMeta(accountId, params = {}) {
    const acc = this.store.getAccount(accountId);
    if (!acc || acc.mode !== "webview") return { account: null };
    const prevPub = this.store.toPublicAccount(acc);
    if (params.status) acc.status = String(params.status);
    if (params.unreadCount !== undefined) {
      acc.unreadOverride = toNonNegNumber(params.unreadCount, 0);
    }
    if (acc.status === "online") acc.lastSyncAt = Date.now();
    const pub = this.store.toPublicAccount(acc);
    const changed =
      pub.status !== prevPub.status ||
      pub.unreadTotal !== prevPub.unreadTotal ||
      pub.conversationCount !== prevPub.conversationCount;
    if (changed) {
      this.store.scheduleSave();
      this.emitEvent("account_updated", pub);
    }
    return { account: pub };
  }

  _promotePendingAccount(accountId) {
    const existing = this.store.getAccount(accountId);
    if (existing) return existing;
    const pending = this.pendingFlows.get(accountId);
    if (!pending) return null;
    this.pendingFlows.delete(accountId);

    const { rawLabel, resolvedLabel } = this._resolveTelegramLabel(pending.rawLabel);
    const pub = this.store.upsertAccount({
      id: accountId,
      platform: "telegram",
      mode: "webview",
      customLabel: Boolean(rawLabel),
      label: resolvedLabel,
      displayName: resolvedLabel,
      status: "online",
      unreadOverride: 0,
    });
    const acc = this.store.getAccount(accountId);
    if (acc) {
      this.emitEvent("auth_flow", {
        flowId: accountId,
        platform: "telegram",
        state: "success",
        account: pub,
        message: "Đã đăng nhập Telegram thành công.",
      });
    }
    return acc;
  }

  handleWebviewSync(accountId, data = {}) {
    if (!data || typeof data !== "object") return { ok: false };

    if (data.kind === "qr_ready") {
      if (this.pendingFlows.has(accountId) && data.qrImage) {
        this.emitEvent("auth_flow", {
          flowId: accountId,
          platform: "telegram",
          state: "qr_ready",
          qrImage: String(data.qrImage),
          message:
            "Mở Telegram trên điện thoại (Cài đặt > Thiết bị > Liên kết thiết bị) và quét mã QR.",
        });
      }
      return { ok: true };
    }

    let acc = this.store.getAccount(accountId);
    if (!acc && this.pendingFlows.has(accountId)) {
      const canPromote =
        (data.kind === "auth_state" && data.state === "ready") ||
        (data.kind === "sync_snapshot" &&
          (data.selfUser || (Array.isArray(data.conversations) && data.conversations.length > 0)));
      if (!canPromote) return { ok: true };
      acc = this._promotePendingAccount(accountId);
    }
    if (!acc || acc.platform !== "telegram") return { ok: false };

    switch (data.kind) {
      case "auth_state":
        return this._onAuthState(accountId, acc, data);
      case "sync_snapshot":
        return this._onSyncSnapshot(accountId, acc, data);
      case "history_batch":
        return this._onHistoryBatch(accountId, data);
      case "new_message":
        return this._onNewMessage(accountId, acc, data);
      case "avatar_ready":
        return this._onAvatarReady(accountId, data);
      case "media_ready":
        return this._onMediaReady(accountId, data);
      case "full_media_ready": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        const msgId = String(data.msgId || "");
        const fullMediaUrl = String(data.fullMediaUrl || "");
        if (!ref || !msgId || !fullMediaUrl) return { ok: false };
        this.store.setMessageFullMediaUrl(ref.convId, msgId, fullMediaUrl);
        this.emitEvent("full_media_ready", { convId: ref.convId, msgId, fullMediaUrl });
        return { ok: true };
      }
      case "reactions_updated":
        return this._onReactionsUpdated(accountId, data);
      case "reaction_failed":
        return this._onReactionFailed(accountId, data);
      case "library_snapshot": {
        const library = this.store.setTelegramLibrary(accountId, data);
        this.emitEvent("library_updated", { accountId, library });
        return { ok: true };
      }
      case "sticker_set_loaded": {
        const setId = String(data.setId || "");
        if (!setId) return { ok: false };
        const library = this.store.setStickerSetStickers(accountId, setId, data.stickers || []);
        this.emitEvent("library_updated", { accountId, library });
        return { ok: true };
      }
      case "library_media_ready": {
        const targetKind = String(data.targetKind || "");
        const itemId = String(data.itemId || "");
        const mediaUrl = String(data.mediaUrl || "");
        if (!targetKind || !itemId || !mediaUrl) return { ok: false };
        this.store.setLibraryMediaUrl(accountId, targetKind, itemId, mediaUrl);
        this.emitEvent("library_media_ready", { accountId, targetKind, itemId, mediaUrl });
        return { ok: true };
      }
      case "gif_search_results":
        this.emitEvent("gif_search_results", {
          accountId,
          query: String(data.query || ""),
          gifs: toArray(data.gifs),
        });
        return { ok: true };
      case "chat_search_results":
        this.emitEvent("chat_search_results", {
          accountId,
          query: String(data.query || ""),
          results: toArray(data.results),
        });
        return { ok: true };
      case "bot_info_ready": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        const conv = this.store.setBotInfo(accountId, ref.peerId, {
          description: String(data.description || ""),
          commands: toArray(data.commands),
          menuButton: data.menuButton || { type: "commands", text: "", url: "" },
        });
        if (conv) this._emitConversationsUpdated();
        return { ok: true };
      }
      case "folders_ready": {
        const folders = this.store.setTelegramFolders(accountId, data.folders || []);
        this.emitEvent("folders_updated", { accountId, folders });
        return { ok: true };
      }
      case "pinned_messages_ready": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        const pinned = this.store.setPinnedMessages(ref.convId, data.messages || []);
        this.emitEvent("pinned_messages_updated", { convId: ref.convId, pinned });
        return { ok: true };
      }
      case "older_history_batch": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        if (this._mergeHistoryBatch(accountId, data.messages, ref.peerId, ref.convId) > 0) {
          this.store.scheduleSave();
        }
        this.emitEvent("messages_updated", {
          convId: ref.convId,
          messages: this.store.getMessages(ref.convId),
          olderLoaded: true,
          hasMoreOlder: Boolean(data.hasMore),
        });
        return { ok: true };
      }
      case "chat_pinned_updated": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        this.store.setConversationPinned(ref.convId, Boolean(data.pinned));
        this._emitConversationsUpdated();
        return { ok: true };
      }
      case "chat_archived_updated": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        this.store.setConversationArchived(ref.convId, Boolean(data.isArchived));
        this._emitConversationsUpdated();
        return { ok: true };
      }
      case "chat_search_messages_results": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        this.emitEvent("chat_search_messages_results", {
          convId: ref.convId,
          query: String(data.query || ""),
          filterType: String(data.filterType || "text"),
          totalCount: toNonNegNumber(data.totalCount, 0),
          messages: toArray(data.messages),
        });
        return { ok: true };
      }
      case "chat_info_ready": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        if (Array.isArray(data.pinnedMessages)) {
          const pinned = this.store.setPinnedMessages(ref.convId, data.pinnedMessages);
          this.emitEvent("pinned_messages_updated", { convId: ref.convId, pinned });
        }
        this.emitEvent("chat_info_ready", {
          convId: ref.convId,
          accountId,
          peerId: ref.peerId,
          about: String(data.about || ""),
          membersCount: toNonNegNumber(data.membersCount, 0),
          inviteLink: String(data.inviteLink || ""),
          members: toArray(data.members),
          sharedMedia: toArray(data.sharedMedia),
          sharedFiles: toArray(data.sharedFiles),
          sharedLinks: toArray(data.sharedLinks),
        });
        return { ok: true };
      }
      case "action_feedback": {
        this.emitEvent("action_feedback", {
          ok: Boolean(data.ok),
          message: String(data.message || ""),
        });
        return { ok: true };
      }
      case "callback_answer": {
        const peerId = String(data.peerId || "");
        const convId = peerId ? this.store.makeConvId(accountId, peerId) : "";
        this.emitEvent("callback_answer", {
          accountId,
          peerId,
          convId,
          messageId: String(data.messageId || ""),
          message: String(data.message || ""),
          alert: Boolean(data.alert),
          url: String(data.url || ""),
          error: data.error ? String(data.error) : "",
        });
        return { ok: true };
      }
      case "username_resolved": {
        const c = data.conversation;
        if (!c || !c.peerId) return { ok: false };
        const conv = this.store.upsertConversation(
          sanitizeConversationPatch(c, {
            accountId,
            platform: "telegram",
            defaultCanSend: true,
          })
        );
        this.emitEvent("username_resolved", {
          accountId,
          conversation: conv,
          startParam: String(data.startParam || ""),
        });
        return { ok: true };
      }
      case "typing": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        this.emitEvent("typing", {
          convId: ref.convId,
          accountId,
          peerId: ref.peerId,
          senderId: String(data.senderId || ""),
          senderName: String(data.senderName || ""),
          actionType: String(data.actionType || "typing"),
          active: Boolean(data.active),
        });
        return { ok: true };
      }
      case "user_status": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        if (this.store.setPeerOnline(accountId, ref.peerId, Boolean(data.isOnline))) {
          this._emitConversationsUpdated();
        }
        return { ok: true };
      }
      case "mute_state": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: false };
        if (this.store.setPeerMuted(accountId, ref.peerId, Boolean(data.isMuted))) {
          this._emitConversationsUpdated();
          this.emitEvent("account_updated", this.store.toPublicAccount(acc));
        }
        return { ok: true };
      }
      case "messages_deleted": {
        const peerId = String(data.peerId || "");
        const msgIds = toArray(data.msgIds);
        const pinnedLenBefore = new Map();
        const checkIds = peerId
          ? [this.store.makeConvId(accountId, peerId)]
          : this.store.listAccountConversations(accountId).map((c) => c.id);
        for (const cid of checkIds) {
          pinnedLenBefore.set(cid, this.store.getPinnedMessages(cid).length);
        }
        const affected = this.store.deleteMessages(accountId, peerId, msgIds);
        for (const cid of affected) {
          this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
          const nextPinned = this.store.getPinnedMessages(cid);
          if ((pinnedLenBefore.get(cid) || 0) !== nextPinned.length) {
            this.emitEvent("pinned_messages_updated", { convId: cid, pinned: nextPinned });
          }
        }
        if (affected.length > 0) {
          this._emitConversationsUpdated();
        }
        return { ok: true };
      }
      case "read_state": {
        const ref = this._requirePeerConv(accountId, data.peerId);
        if (!ref) return { ok: true };
        const conv = this.store.setConversationUnread(ref.convId, data.unreadCount);
        if (conv) {
          this._emitConversationsUpdated();
          this.emitEvent("account_updated", this.store.toPublicAccount(acc));
        }
        return { ok: true };
      }
      case "send_failed": {
        const peerId = String(data.peerId || "");
        const convId = peerId ? this.store.makeConvId(accountId, peerId) : "";
        const localId = String(data.localId || "");
        if (convId && localId && this.store.removeMessage(convId, localId)) {
          this.emitEvent("messages_updated", { convId, messages: this.store.getMessages(convId) });
          this._emitConversationsUpdated();
        }
        this.emitEvent("send_failed", {
          accountId,
          peerId,
          convId,
          error: String(data.error || "Không gửi được tin nhắn Telegram."),
        });
        return { ok: true };
      }
      default:
        return { ok: false };
    }
  }

  _onAuthState(accountId, acc, data) {
    if (data.state === "wait_qr") {
      acc.status = "connecting";
      this.store.scheduleSave();
      this.emitEvent("account_updated", this.store.toPublicAccount(acc));
    } else if (data.state === "ready") {
      acc.status = "online";
      acc.error = null;
      acc.lastSyncAt = Date.now();
      this.store.scheduleSave();
      this.emitEvent("account_updated", this.store.toPublicAccount(acc));
      this.emitEvent("telegram_qr_authenticated", { accountId });
    }
    return { ok: true };
  }

  _onSyncSnapshot(accountId, acc, data) {
    if (data.selfUser && typeof data.selfUser === "object") {
      if (data.selfUser.displayName) {
        acc.displayName = String(data.selfUser.displayName);
        if (
          !acc.customLabel &&
          (acc.label === "Telegram" || /^Telegram #\d+$/.test(acc.label || ""))
        ) {
          acc.label = acc.displayName;
        }
      }
      if (data.selfUser.id) acc.externalUserId = String(data.selfUser.id);
      if (data.selfUser.phone) acc.phone = String(data.selfUser.phone);
      if (data.selfUser.avatar) acc.avatar = String(data.selfUser.avatar);
    }
    acc.status = "online";
    acc.error = null;
    acc.lastSyncAt = Date.now();

    if (Array.isArray(data.conversations)) {
      for (const c of data.conversations) {
        if (!c || !c.peerId) continue;
        this.store.upsertConversation(
          sanitizeConversationPatch(c, { accountId, platform: "telegram" })
        );
      }
    }

    this._mergeHistoryBatch(accountId, data.messages);

    this.store.scheduleSave();
    this.emitEvent("account_updated", this.store.toPublicAccount(acc));
    this._emitConversationsUpdated();
    return { ok: true };
  }

  _onHistoryBatch(accountId, data) {
    const ref = this._requirePeerConv(accountId, data.peerId);
    if (!ref) return { ok: false };
    this._mergeHistoryBatch(accountId, data.messages, ref.peerId, ref.convId);
    this.store.scheduleSave();
    this.emitEvent("messages_updated", {
      convId: ref.convId,
      messages: this.store.getMessages(ref.convId),
    });
    this._emitConversationsUpdated();
    return { ok: true };
  }

  _onNewMessage(accountId, acc, data) {
    const prevPub = this.store.toPublicAccount(acc);
    if (data.conversation && data.conversation.peerId) {
      this.store.upsertConversation(
        sanitizeConversationPatch(data.conversation, { accountId, platform: "telegram" })
      );
    }
    if (data.message && data.message.peerId && data.message.id !== undefined) {
      const shouldInc =
        data.incrementUnread !== undefined
          ? Boolean(data.incrementUnread)
          : !data.message.isSelf;
      const { message, conversation, isNew, replacedLocalId } = this.store.appendMessage(
        {
          ...data.message,
          accountId,
          platform: "telegram",
          peerId: String(data.message.peerId),
        },
        { incrementUnread: shouldInc }
      );
      if (data.isFullEdit || !isNew) {
        this.emitEvent("messages_updated", {
          convId: message.convId,
          messages: this.store.getMessages(message.convId),
        });
      }
      this.emitEvent("message_new", {
        message,
        conversation,
        replaceLocalId: replacedLocalId || data.message.replaceLocalId || null,
      });
      const nextPub = this.store.toPublicAccount(acc);
      if (
        nextPub.unreadTotal !== prevPub.unreadTotal ||
        nextPub.conversationCount !== prevPub.conversationCount ||
        nextPub.status !== prevPub.status
      ) {
        this.emitEvent("account_updated", nextPub);
      }
    }
    return { ok: true };
  }

  _onAvatarReady(accountId, data) {
    const peerId = String(data.peerId || "");
    const avatarUrl = String(data.avatarUrl || "");
    if (!peerId || !avatarUrl) return { ok: false };
    const res = this.store.setPeerAvatar(accountId, peerId, avatarUrl, Boolean(data.isSelf));
    if (res.accountUpdated) this.emitEvent("account_updated", res.accountUpdated);
    if (res.convUpdated) this._emitConversationsUpdated();
    for (const cid of res.updatedConvIds) {
      this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
    }
    return { ok: true };
  }

  _onMediaReady(accountId, data) {
    const ref = this._requirePeerConv(accountId, data.peerId);
    const msgId = String(data.msgId || "");
    const mediaUrl = String(data.mediaUrl || "");
    if (!ref || !msgId || !mediaUrl) return { ok: false };
    const updated = this.store.setMessageMediaUrl(ref.convId, msgId, mediaUrl);
    if (updated) this.emitEvent("messages_updated", { convId: ref.convId, messages: updated });
    return { ok: true };
  }

  _onReactionsUpdated(accountId, data) {
    const ref = this._requirePeerConv(accountId, data.peerId);
    const msgId = String(data.msgId || "");
    if (!ref || !msgId) return { ok: false };
    this.reactionRollbackMap.delete(`${ref.convId}:${msgId}`);
    const updated = this.store.setMessageReactions(ref.convId, msgId, data.reactions || []);
    if (updated) this.emitEvent("messages_updated", { convId: ref.convId, messages: updated });
    return { ok: true };
  }

  _onReactionFailed(accountId, data) {
    const peerId = String(data.peerId || "");
    const msgId = String(data.msgId || "");
    const convId = peerId ? this.store.makeConvId(accountId, peerId) : "";
    const key = `${convId}:${msgId}`;
    if (convId && msgId && this.reactionRollbackMap.has(key)) {
      const prev = this.reactionRollbackMap.get(key);
      this.reactionRollbackMap.delete(key);
      const updated = this.store.setMessageReactions(convId, msgId, prev || []);
      if (updated) this.emitEvent("messages_updated", { convId, messages: updated });
    }
    if (data.silent) {
      return { ok: true };
    }
    this.emitEvent("reaction_failed", {
      accountId,
      peerId,
      convId,
      msgId,
      error: String(data.error || "Không thả được cảm xúc Telegram."),
    });
    return { ok: true };
  }
}
