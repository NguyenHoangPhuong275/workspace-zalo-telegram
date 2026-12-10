import fs from "node:fs";
import path from "node:path";

const MAX_MESSAGES_PER_CONV = 300;

export class UnifiedStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "unified-store.json");
    this.state = {
      version: 1,
      accounts: {},
      conversations: {},
      messages: {},
    };
    this._saveTimer = null;
    this._load();
  }

  _load() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        this.state.accounts = parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {};
        this.state.conversations =
          parsed.conversations && typeof parsed.conversations === "object" ? parsed.conversations : {};
        this.state.messages = parsed.messages && typeof parsed.messages === "object" ? parsed.messages : {};
        for (const acc of Object.values(this.state.accounts)) {
          acc.status = "offline";
          acc.error = null;
        }
      }
    } catch (err) {
      process.stderr.write(`[store] failed to load ${this.filePath}: ${err.message}\n`);
    }
  }

  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 150);
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      process.stderr.write(`[store] failed to save ${this.filePath}: ${err.message}\n`);
    }
  }

  upsertAccount(account) {
    const existing = this.state.accounts[account.id] || {};
    const merged = {
      ...existing,
      ...account,
      createdAt: existing.createdAt || account.createdAt || Date.now(),
    };
    this.state.accounts[merged.id] = merged;
    this.saveNow();
    return this.toPublicAccount(merged);
  }

  setAccountStatus(accountId, status, error = null) {
    const acc = this.state.accounts[accountId];
    if (!acc) return null;
    acc.status = status;
    acc.error = error;
    if (status === "online") {
      acc.lastSyncAt = Date.now();
    }
    this.scheduleSave();
    return this.toPublicAccount(acc);
  }

  getAccount(accountId) {
    return this.state.accounts[accountId] || null;
  }

  listAccountsRaw() {
    return Object.values(this.state.accounts);
  }

  listPublicAccounts() {
    return Object.values(this.state.accounts)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .map((acc) => this.toPublicAccount(acc));
  }

  toPublicAccount(acc) {
    const mode = acc.mode || "protocol";
    const convUnread = Object.values(this.state.conversations)
      .filter((c) => c.accountId === acc.id)
      .reduce((sum, c) => sum + (c.unreadCount || 0), 0);
    const conversationCount = Object.values(this.state.conversations).filter(
      (c) => c.accountId === acc.id
    ).length;
    const unreadTotal =
      mode === "webview" && conversationCount === 0
        ? Number(acc.unreadOverride || 0)
        : convUnread;

    return {
      id: acc.id,
      platform: acc.platform,
      mode,
      label: acc.label || acc.displayName || acc.id,
      displayName: acc.displayName || acc.label || acc.id,
      externalUserId: acc.externalUserId || "",
      phone: acc.phone || "",
      avatar: acc.avatar || "",
      status: acc.status || "offline",
      error: acc.error || null,
      createdAt: acc.createdAt || 0,
      lastSyncAt: acc.lastSyncAt || null,
      unreadTotal,
      conversationCount,
    };
  }

  removeAccount(accountId) {
    const existed = Boolean(this.state.accounts[accountId]);
    delete this.state.accounts[accountId];
    for (const [convId, conv] of Object.entries(this.state.conversations)) {
      if (conv.accountId === accountId) {
        delete this.state.conversations[convId];
        delete this.state.messages[convId];
      }
    }
    this.saveNow();
    return existed;
  }

  makeConvId(accountId, peerId) {
    return `${accountId}:${String(peerId)}`;
  }

  upsertConversation(conv) {
    const convId = conv.id || this.makeConvId(conv.accountId, conv.peerId);
    const existing = this.state.conversations[convId] || {};
    const merged = {
      id: convId,
      accountId: conv.accountId ?? existing.accountId,
      platform: conv.platform ?? existing.platform,
      peerId: String(conv.peerId ?? existing.peerId ?? ""),
      threadType: conv.threadType ?? existing.threadType ?? "user",
      title: conv.title || existing.title || String(conv.peerId || "Unknown"),
      avatar: conv.avatar || existing.avatar || "",
      lastMessageText: conv.lastMessageText !== undefined ? conv.lastMessageText : existing.lastMessageText || "",
      lastMessageAt: Math.max(Number(conv.lastMessageAt || 0), Number(existing.lastMessageAt || 0)),
      lastMessageSender:
        conv.lastMessageSender !== undefined ? conv.lastMessageSender : existing.lastMessageSender || "",
      unreadCount:
        conv.unreadCount !== undefined ? Math.max(0, Number(conv.unreadCount)) : existing.unreadCount || 0,
      pinned: conv.pinned !== undefined ? Boolean(conv.pinned) : Boolean(existing.pinned),
      canSend:
        conv.canSend !== undefined
          ? Boolean(conv.canSend)
          : existing.canSend !== undefined
            ? Boolean(existing.canSend)
            : true,
      tags: Array.isArray(conv.tags) ? conv.tags : existing.tags || [],
    };
    this.state.conversations[convId] = merged;
    this.scheduleSave();
    return merged;
  }

  getConversation(convId) {
    return this.state.conversations[convId] || null;
  }

  listConversations() {
    return Object.values(this.state.conversations).sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
    });
  }

  setConversationTags(convId, tags) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const normalized = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
    conv.tags = normalized;
    this.saveNow();
    return conv;
  }

  markConversationRead(convId) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    conv.unreadCount = 0;
    this.scheduleSave();
    return conv;
  }

  appendMessage(msg, { incrementUnread = false } = {}) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    if (msg.replaceLocalId) {
      const localIdx = list.findIndex((m) => String(m.id) === String(msg.replaceLocalId));
      if (localIdx !== -1 && String(msg.replaceLocalId) !== String(msg.id)) {
        list.splice(localIdx, 1);
      }
    }
    const idx = list.findIndex((m) => String(m.id) === String(msg.id));
    const normalized = {
      id: String(msg.id),
      convId,
      accountId: msg.accountId,
      platform: msg.platform,
      peerId: String(msg.peerId),
      senderId: String(msg.senderId || ""),
      senderName: msg.senderName || "",
      isSelf: Boolean(msg.isSelf),
      text: msg.text || "",
      mediaType: msg.mediaType || null,
      mediaUrl: msg.mediaUrl || null,
      timestamp: Number(msg.timestamp || Date.now()),
      replyToId: msg.replyToId ? String(msg.replyToId) : null,
      status: msg.status || "delivered",
    };

    const isNew = idx === -1;
    if (isNew) {
      list.push(normalized);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > MAX_MESSAGES_PER_CONV) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CONV);
      }
      this.state.messages[convId] = list;
    } else {
      list[idx] = { ...list[idx], ...normalized };
    }

    const existingConv = this.state.conversations[convId];
    const shouldUpdatePreview = !existingConv || normalized.timestamp >= (existingConv.lastMessageAt || 0);
    const nextUnread =
      incrementUnread && isNew && !normalized.isSelf
        ? (existingConv?.unreadCount || 0) + 1
        : existingConv?.unreadCount || 0;

    const previewText = normalized.text || (normalized.mediaType ? `[${normalized.mediaType}]` : "");
    const conv = this.upsertConversation({
      id: convId,
      accountId: normalized.accountId,
      platform: normalized.platform,
      peerId: normalized.peerId,
      threadType: existingConv?.threadType || msg.threadType || "user",
      title: existingConv?.title || msg.convTitle || normalized.senderName || normalized.peerId,
      lastMessageText: shouldUpdatePreview ? previewText : existingConv.lastMessageText,
      lastMessageAt: shouldUpdatePreview ? normalized.timestamp : existingConv.lastMessageAt,
      lastMessageSender: shouldUpdatePreview
        ? normalized.isSelf
          ? "Bạn"
          : normalized.senderName
        : existingConv.lastMessageSender,
      unreadCount: nextUnread,
    });

    this.scheduleSave();
    return { message: normalized, conversation: conv, isNew };
  }

  mergeHistoryMessage(msg) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    const idx = list.findIndex((m) => String(m.id) === String(msg.id));
    const normalized = {
      id: String(msg.id),
      convId,
      accountId: msg.accountId,
      platform: msg.platform,
      peerId: String(msg.peerId),
      senderId: String(msg.senderId || ""),
      senderName: msg.senderName || "",
      isSelf: Boolean(msg.isSelf),
      text: msg.text || "",
      mediaType: msg.mediaType || null,
      mediaUrl: msg.mediaUrl || null,
      timestamp: Number(msg.timestamp || Date.now()),
      replyToId: msg.replyToId ? String(msg.replyToId) : null,
      status: msg.status || "delivered",
    };
    if (idx === -1) {
      list.push(normalized);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > MAX_MESSAGES_PER_CONV) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CONV);
      }
      this.state.messages[convId] = list;
    } else {
      list[idx] = { ...list[idx], ...normalized };
    }
    const existingConv = this.state.conversations[convId];
    if (existingConv && normalized.timestamp >= (existingConv.lastMessageAt || 0)) {
      const previewText = normalized.text || (normalized.mediaType ? `[${normalized.mediaType}]` : "");
      if (previewText) existingConv.lastMessageText = previewText;
      existingConv.lastMessageAt = normalized.timestamp;
      existingConv.lastMessageSender = normalized.isSelf ? "Bạn" : normalized.senderName;
    }
    this.scheduleSave();
    return normalized;
  }

  removeMessage(convId, msgId) {
    if (!msgId) return false;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return false;
    const idx = list.findIndex((m) => String(m.id) === String(msgId));
    if (idx === -1) return false;
    list.splice(idx, 1);
    this.scheduleSave();
    return true;
  }

  getMessages(convId) {
    return this.state.messages[convId] || [];
  }
}
