import crypto from "node:crypto";

const MAX_ROLLBACK_ENTRIES = 100;

export class TelegramSyncController {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    // Pending unauthenticated Telegram QR flows: flowId (= accountId) -> { accountId, rawLabel, createdAt }
    this.pendingFlows = new Map();
    // Optimistic reaction rollback snapshots: `${convId}:${msgId}` -> previous reactions array
    this.reactionRollbackMap = new Map();
  }

  startQrFlow(label = "") {
    const accountId = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
    const rawLabel = String(label || "").trim();
    this.pendingFlows.set(accountId, { accountId, rawLabel, createdAt: Date.now() });
    return { flowId: accountId, accountId };
  }

  cancelFlow(flowId) {
    if (!this.pendingFlows.has(flowId)) return null;
    this.pendingFlows.delete(flowId);
    return { flowId, cancelled: true, closeWebviewId: flowId };
  }

  addWebviewAccount(label = "") {
    const id = `tg_web_${crypto.randomBytes(16).toString("hex")}`;
    const existingCount = this.store
      .listAccountsRaw()
      .filter((a) => a.platform === "telegram").length;
    const rawLabel = String(label || "").trim();
    const resolvedLabel =
      rawLabel || (existingCount === 0 ? "Telegram" : `Telegram #${existingCount + 1}`);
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
      this.reactionRollbackMap.set(`${convId}:${msgId}`, res.previousReactions);
      if (this.reactionRollbackMap.size > MAX_ROLLBACK_ENTRIES) {
        const oldest = this.reactionRollbackMap.keys().next().value;
        if (oldest) this.reactionRollbackMap.delete(oldest);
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
      acc.unreadOverride = Math.max(0, Number(params.unreadCount) || 0);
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

    const existingCount = this.store
      .listAccountsRaw()
      .filter((a) => a.platform === "telegram").length;
    const rawLabel = String(pending.rawLabel || "").trim();
    const label = rawLabel || (existingCount === 0 ? "Telegram" : `Telegram #${existingCount + 1}`);
    this.store.upsertAccount({
      id: accountId,
      platform: "telegram",
      mode: "webview",
      customLabel: Boolean(rawLabel),
      label,
      displayName: label,
      status: "online",
      unreadOverride: 0,
    });
    const acc = this.store.getAccount(accountId);
    if (acc) {
      this.emitEvent("auth_flow", {
        flowId: accountId,
        platform: "telegram",
        state: "success",
        account: this.store.toPublicAccount(acc),
        message: "Đã đăng nhập Telegram thành công.",
      });
    }
    return acc;
  }

  handleWebviewSync(accountId, data = {}) {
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
        const peerId = String(data.peerId || "");
        const msgId = String(data.msgId || "");
        const fullMediaUrl = String(data.fullMediaUrl || "");
        if (!peerId || !msgId || !fullMediaUrl) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        this.store.setMessageFullMediaUrl(convId, msgId, fullMediaUrl);
        this.emitEvent("full_media_ready", { convId, msgId, fullMediaUrl });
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
          gifs: Array.isArray(data.gifs) ? data.gifs : [],
        });
        return { ok: true };
      case "chat_search_results":
        this.emitEvent("chat_search_results", {
          accountId,
          query: String(data.query || ""),
          results: Array.isArray(data.results) ? data.results : [],
        });
        return { ok: true };
      case "bot_info_ready": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const conv = this.store.setBotInfo(accountId, peerId, {
          description: String(data.description || ""),
          commands: Array.isArray(data.commands) ? data.commands : [],
          menuButton: data.menuButton || { type: "commands", text: "", url: "" },
        });
        if (conv) {
          this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
        }
        return { ok: true };
      }
      case "folders_ready": {
        const folders = this.store.setTelegramFolders(accountId, data.folders || []);
        this.emitEvent("folders_updated", { accountId, folders });
        return { ok: true };
      }
      case "pinned_messages_ready": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        const pinned = this.store.setPinnedMessages(convId, data.messages || []);
        this.emitEvent("pinned_messages_updated", { convId, pinned });
        return { ok: true };
      }
      case "older_history_batch": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        if (Array.isArray(data.messages)) {
          for (const m of data.messages) {
            if (!m || m.id === undefined) continue;
            this.store.mergeHistoryMessage({
              ...m,
              convId,
              accountId,
              platform: "telegram",
              peerId,
            });
          }
        }
        this.store.scheduleSave();
        this.emitEvent("messages_updated", {
          convId,
          messages: this.store.getMessages(convId),
          olderLoaded: true,
          hasMoreOlder: Boolean(data.hasMore),
        });
        return { ok: true };
      }
      case "chat_pinned_updated": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        this.store.setConversationPinned(convId, Boolean(data.pinned));
        this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
        return { ok: true };
      }
      case "chat_archived_updated": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        this.store.setConversationArchived(convId, Boolean(data.isArchived));
        this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
        return { ok: true };
      }
      case "chat_search_messages_results": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        this.emitEvent("chat_search_messages_results", {
          convId,
          query: String(data.query || ""),
          filterType: String(data.filterType || "text"),
          totalCount: Number(data.totalCount || 0),
          messages: Array.isArray(data.messages) ? data.messages : [],
        });
        return { ok: true };
      }
      case "chat_info_ready": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        const convId = this.store.makeConvId(accountId, peerId);
        if (Array.isArray(data.pinnedMessages)) {
          const pinned = this.store.setPinnedMessages(convId, data.pinnedMessages);
          this.emitEvent("pinned_messages_updated", { convId, pinned });
        }
        this.emitEvent("chat_info_ready", {
          convId,
          accountId,
          peerId,
          about: String(data.about || ""),
          membersCount: Number(data.membersCount || 0),
          inviteLink: String(data.inviteLink || ""),
          members: Array.isArray(data.members) ? data.members : [],
          sharedMedia: Array.isArray(data.sharedMedia) ? data.sharedMedia : [],
          sharedFiles: Array.isArray(data.sharedFiles) ? data.sharedFiles : [],
          sharedLinks: Array.isArray(data.sharedLinks) ? data.sharedLinks : [],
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
        const conv = this.store.upsertConversation({
          accountId,
          platform: "telegram",
          peerId: String(c.peerId),
          threadType: c.threadType || "user",
          title: c.title || String(c.peerId),
          username: c.username || "",
          isBot: Boolean(c.isBot),
          avatar: c.avatar || "",
          canSend: c.canSend !== undefined ? Boolean(c.canSend) : true,
          membersCount: Number(c.membersCount || 0),
          isVerified: Boolean(c.isVerified),
        });
        this.emitEvent("username_resolved", {
          accountId,
          conversation: conv,
          startParam: String(data.startParam || ""),
        });
        return { ok: true };
      }
      case "typing": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        this.emitEvent("typing", {
          convId: this.store.makeConvId(accountId, peerId),
          accountId,
          peerId,
          senderId: String(data.senderId || ""),
          senderName: String(data.senderName || ""),
          actionType: String(data.actionType || "typing"),
          active: Boolean(data.active),
        });
        return { ok: true };
      }
      case "user_status": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        if (this.store.setPeerOnline(accountId, peerId, Boolean(data.isOnline))) {
          this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
        }
        return { ok: true };
      }
      case "mute_state": {
        const peerId = String(data.peerId || "");
        if (!peerId) return { ok: false };
        if (this.store.setPeerMuted(accountId, peerId, Boolean(data.isMuted))) {
          this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
          this.emitEvent("account_updated", this.store.toPublicAccount(acc));
        }
        return { ok: true };
      }
      case "messages_deleted": {
        const peerId = String(data.peerId || "");
        const msgIds = Array.isArray(data.msgIds) ? data.msgIds : [];
        for (const cid of this.store.deleteMessages(accountId, peerId, msgIds)) {
          this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
        }
        return { ok: true };
      }
      case "read_state": {
        const peerId = String(data.peerId || "");
        const conv = this.store.getConversation(this.store.makeConvId(accountId, peerId));
        if (conv) {
          conv.unreadCount = Math.max(0, Number(data.unreadCount || 0));
          this.store.scheduleSave();
          this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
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
        if (!acc.customLabel && (acc.label === "Telegram" || /^Telegram #\d+$/.test(acc.label || ""))) {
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
        this.store.upsertConversation({
          accountId,
          platform: "telegram",
          peerId: String(c.peerId),
          threadType: c.threadType || "user",
          title: c.title || String(c.peerId),
          username: c.username !== undefined ? String(c.username) : undefined,
          isBot: c.isBot !== undefined ? Boolean(c.isBot) : undefined,
          isArchived: c.isArchived !== undefined ? Boolean(c.isArchived) : undefined,
          avatar: c.avatar || "",
          lastMessageText: c.lastMessageText !== undefined ? String(c.lastMessageText) : undefined,
          lastMessageAt: Number(c.lastMessageAt || 0),
          lastMessageSender:
            c.lastMessageSender !== undefined ? String(c.lastMessageSender) : undefined,
          unreadCount: c.unreadCount !== undefined ? Number(c.unreadCount) : undefined,
          pinned: c.pinned !== undefined ? Boolean(c.pinned) : undefined,
          canSend: c.canSend !== undefined ? Boolean(c.canSend) : undefined,
          isMuted: c.isMuted !== undefined ? Boolean(c.isMuted) : undefined,
          isOnline: c.isOnline !== undefined ? Boolean(c.isOnline) : undefined,
          membersCount: c.membersCount !== undefined ? Number(c.membersCount) : undefined,
          isVerified: c.isVerified !== undefined ? Boolean(c.isVerified) : undefined,
        });
      }
    }

    if (Array.isArray(data.messages)) {
      for (const m of data.messages) {
        if (!m || !m.peerId || m.id === undefined) continue;
        this.store.mergeHistoryMessage({
          ...m,
          accountId,
          platform: "telegram",
          peerId: String(m.peerId),
        });
      }
    }

    this.store.scheduleSave();
    this.emitEvent("account_updated", this.store.toPublicAccount(acc));
    this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
    return { ok: true };
  }

  _onHistoryBatch(accountId, data) {
    const peerId = String(data.peerId || "");
    if (!peerId) return { ok: false };
    const convId = this.store.makeConvId(accountId, peerId);
    if (Array.isArray(data.messages)) {
      for (const m of data.messages) {
        if (!m || m.id === undefined) continue;
        this.store.mergeHistoryMessage({
          ...m,
          convId,
          accountId,
          platform: "telegram",
          peerId,
        });
      }
    }
    this.store.scheduleSave();
    this.emitEvent("messages_updated", { convId, messages: this.store.getMessages(convId) });
    this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
    return { ok: true };
  }

  _onNewMessage(accountId, acc, data) {
    const prevPub = this.store.toPublicAccount(acc);
    if (data.conversation && data.conversation.peerId) {
      this.store.upsertConversation({
        ...data.conversation,
        accountId,
        platform: "telegram",
        peerId: String(data.conversation.peerId),
      });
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
    if (res.convUpdated) {
      this.emitEvent("conversations_updated", { conversations: this.store.listConversations() });
    }
    for (const cid of res.updatedConvIds) {
      this.emitEvent("messages_updated", { convId: cid, messages: this.store.getMessages(cid) });
    }
    return { ok: true };
  }

  _onMediaReady(accountId, data) {
    const peerId = String(data.peerId || "");
    const msgId = String(data.msgId || "");
    const mediaUrl = String(data.mediaUrl || "");
    if (!peerId || !msgId || !mediaUrl) return { ok: false };
    const convId = this.store.makeConvId(accountId, peerId);
    const updated = this.store.setMessageMediaUrl(convId, msgId, mediaUrl);
    if (updated) this.emitEvent("messages_updated", { convId, messages: updated });
    return { ok: true };
  }

  _onReactionsUpdated(accountId, data) {
    const peerId = String(data.peerId || "");
    const msgId = String(data.msgId || "");
    if (!peerId || !msgId) return { ok: false };
    const convId = this.store.makeConvId(accountId, peerId);
    this.reactionRollbackMap.delete(`${convId}:${msgId}`);
    const updated = this.store.setMessageReactions(convId, msgId, data.reactions || []);
    if (updated) this.emitEvent("messages_updated", { convId, messages: updated });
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
