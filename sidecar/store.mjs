import fs from "node:fs";
import path from "node:path";

const MAX_MESSAGES_PER_CONV = 400;
const SAVE_DEBOUNCE_MS = 1200;

function canonicalEmoji(raw) {
  return String(raw || "").replace(/\uFE0F/g, "").trim();
}

function isTempLocalId(id) {
  const s = String(id || "");
  return s.includes(".") || s.startsWith("local_");
}

function normalizeReactions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || !item.emoji) continue;
    const emoji = canonicalEmoji(item.emoji);
    if (!emoji) continue;
    const prev = out.find((r) => r.emoji === emoji);
    if (prev) {
      prev.count = Math.max(prev.count, Math.max(1, Number(item.count || 1)));
      prev.isSelf = prev.isSelf || Boolean(item.isSelf);
    } else {
      out.push({
        emoji,
        count: Math.max(1, Number(item.count || 1)),
        isSelf: Boolean(item.isSelf),
      });
    }
  }
  return out;
}

function normalizeReplyTo(msg, existingList) {
  const replyId = msg.replyTo?.id
    ? String(msg.replyTo.id)
    : msg.replyToId
      ? String(msg.replyToId)
      : null;
  if (!replyId) return null;

  let senderName = String(msg.replyTo?.senderName || "").trim();
  let text = String(msg.replyTo?.text || "").trim();

  if ((!senderName || !text) && Array.isArray(existingList)) {
    const ref = existingList.find(
      (m) => String(m.id) === replyId || (m.cliMsgId && String(m.cliMsgId) === replyId)
    );
    if (ref) {
      if (!senderName) senderName = ref.isSelf ? "Bạn" : ref.senderName || "";
      if (!text) text = ref.text || (ref.mediaType ? `[${ref.mediaType}]` : "");
    }
  }

  return { id: replyId, senderName, text };
}

export class UnifiedStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "unified-store.json");
    this.state = {
      version: 4,
      accounts: {},
      conversations: {},
      messages: {},
      libraries: {},
      folders: {},
      pinnedMessages: {},
      quickReplies: [],
    };
    this._saveTimer = null;
    this._writing = false;
    this._pendingWrite = false;
    this._load();
  }

  _load() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        this.state.accounts =
          parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {};
        this.state.conversations =
          parsed.conversations && typeof parsed.conversations === "object"
            ? parsed.conversations
            : {};
        this.state.messages =
          parsed.messages && typeof parsed.messages === "object" ? parsed.messages : {};
        this.state.libraries =
          parsed.libraries && typeof parsed.libraries === "object" ? parsed.libraries : {};
        this.state.folders =
          parsed.folders && typeof parsed.folders === "object" ? parsed.folders : {};
        this.state.pinnedMessages =
          parsed.pinnedMessages && typeof parsed.pinnedMessages === "object"
            ? parsed.pinnedMessages
            : {};
        this.state.quickReplies = Array.isArray(parsed.quickReplies) ? parsed.quickReplies : [];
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
      this._flushAsync();
    }, SAVE_DEBOUNCE_MS);
  }

  async _flushAsync() {
    if (this._writing) {
      this._pendingWrite = true;
      return;
    }
    this._writing = true;
    try {
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      const payload = JSON.stringify(this.state);
      await fs.promises.writeFile(tmp, payload, "utf8");
      await fs.promises.rename(tmp, this.filePath);
    } catch (err) {
      process.stderr.write(`[store] async save failed ${this.filePath}: ${err.message}\n`);
    } finally {
      this._writing = false;
      if (this._pendingWrite) {
        this._pendingWrite = false;
        this._flushAsync();
      }
    }
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._pendingWrite = false;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.filePath}.sync.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), "utf8");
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
      avatar: account.avatar || existing.avatar || "",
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
    let convUnread = 0;
    let conversationCount = 0;
    for (const c of Object.values(this.state.conversations)) {
      if (c.accountId !== acc.id) continue;
      conversationCount++;
      if (!c.isMuted && !c.isArchived) convUnread += c.unreadCount || 0;
    }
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
    delete this.state.libraries[accountId];
    delete this.state.folders[accountId];
    for (const [convId, conv] of Object.entries(this.state.conversations)) {
      if (conv.accountId === accountId) {
        delete this.state.conversations[convId];
        delete this.state.messages[convId];
        delete this.state.pinnedMessages[convId];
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
      username: conv.username !== undefined ? String(conv.username) : existing.username || "",
      isBot: conv.isBot !== undefined ? Boolean(conv.isBot) : Boolean(existing.isBot),
      isArchived:
        conv.isArchived !== undefined ? Boolean(conv.isArchived) : Boolean(existing.isArchived),
      avatar: conv.avatar || existing.avatar || "",
      lastMessageText:
        conv.lastMessageText !== undefined ? conv.lastMessageText : existing.lastMessageText || "",
      lastMessageAt: Math.max(Number(conv.lastMessageAt || 0), Number(existing.lastMessageAt || 0)),
      lastMessageSender:
        conv.lastMessageSender !== undefined
          ? conv.lastMessageSender
          : existing.lastMessageSender || "",
      unreadCount:
        conv.unreadCount !== undefined
          ? Math.max(0, Number(conv.unreadCount))
          : existing.unreadCount || 0,
      pinned: conv.pinned !== undefined ? Boolean(conv.pinned) : Boolean(existing.pinned),
      canSend:
        conv.canSend !== undefined
          ? Boolean(conv.canSend)
          : existing.canSend !== undefined
            ? Boolean(existing.canSend)
            : true,
      isMuted: conv.isMuted !== undefined ? Boolean(conv.isMuted) : Boolean(existing.isMuted),
      isOnline: conv.isOnline !== undefined ? Boolean(conv.isOnline) : Boolean(existing.isOnline),
      membersCount:
        conv.membersCount !== undefined
          ? Math.max(0, Number(conv.membersCount))
          : Number(existing.membersCount || 0),
      isVerified:
        conv.isVerified !== undefined ? Boolean(conv.isVerified) : Boolean(existing.isVerified),
      botInfo: conv.botInfo !== undefined ? conv.botInfo : existing.botInfo || null,
      activeReplyKeyboard:
        conv.activeReplyKeyboard !== undefined
          ? conv.activeReplyKeyboard
          : existing.activeReplyKeyboard || null,
      replyKeyboardUpdatedAt:
        conv.replyKeyboardUpdatedAt !== undefined
          ? Number(conv.replyKeyboardUpdatedAt || 0)
          : Number(existing.replyKeyboardUpdatedAt || 0),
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
    conv.tags = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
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

  setPeerAvatar(accountId, peerId, avatarUrl, isSelf = false) {
    if (!avatarUrl) return { accountUpdated: null, convUpdated: false, updatedConvIds: [] };
    const pid = String(peerId);
    let accountUpdated = null;
    let convUpdated = false;
    const updatedConvIds = [];

    const acc = this.state.accounts[accountId];
    if (acc && (isSelf || (acc.externalUserId && String(acc.externalUserId) === pid))) {
      if (acc.avatar !== avatarUrl) {
        acc.avatar = avatarUrl;
        accountUpdated = this.toPublicAccount(acc);
      }
    }

    const convId = this.makeConvId(accountId, pid);
    const conv = this.state.conversations[convId];
    if (conv && conv.avatar !== avatarUrl) {
      conv.avatar = avatarUrl;
      convUpdated = true;
    }

    const prefix = `${accountId}:`;
    for (const [cid, list] of Object.entries(this.state.messages)) {
      if (!cid.startsWith(prefix) || !Array.isArray(list)) continue;
      let touched = false;
      for (const m of list) {
        if (String(m.senderId) === pid && m.senderAvatar !== avatarUrl) {
          m.senderAvatar = avatarUrl;
          touched = true;
        }
      }
      if (touched) updatedConvIds.push(cid);
    }

    if (accountUpdated || convUpdated || updatedConvIds.length > 0) {
      this.scheduleSave();
    }
    return { accountUpdated, convUpdated, updatedConvIds };
  }

  setPeerOnline(accountId, peerId, isOnline) {
    const conv = this.state.conversations[this.makeConvId(accountId, peerId)];
    if (!conv || Boolean(conv.isOnline) === Boolean(isOnline)) return null;
    conv.isOnline = Boolean(isOnline);
    this.scheduleSave();
    return conv;
  }

  setBotInfo(accountId, peerId, botInfo) {
    const conv = this.state.conversations[this.makeConvId(accountId, peerId)];
    if (!conv) return null;
    conv.botInfo = botInfo;
    conv.isBot = true;
    this.scheduleSave();
    return conv;
  }

  setPeerMuted(accountId, peerId, isMuted) {
    const conv = this.state.conversations[this.makeConvId(accountId, peerId)];
    if (!conv || Boolean(conv.isMuted) === Boolean(isMuted)) return null;
    conv.isMuted = Boolean(isMuted);
    this.scheduleSave();
    return conv;
  }

  setConversationPinned(convId, pinned) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    conv.pinned = Boolean(pinned);
    this.scheduleSave();
    return conv;
  }

  setConversationArchived(convId, isArchived) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    conv.isArchived = Boolean(isArchived);
    this.scheduleSave();
    return conv;
  }

  setConversationUnread(convId, unreadCount) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    conv.unreadCount = Math.max(0, Number(unreadCount || 0));
    this.scheduleSave();
    return conv;
  }

  setTelegramFolders(accountId, folders) {
    this.state.folders[accountId] = Array.isArray(folders) ? folders : [];
    this.scheduleSave();
    return this.state.folders[accountId];
  }

  getAllFolders() {
    return this.state.folders || {};
  }

  setPinnedMessages(convId, messages) {
    const clean = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.id !== undefined)
      .slice(0, 20)
      .map((m) => ({
        id: String(m.id),
        senderName: String(m.senderName || (m.isSelf ? "Bạn" : "")),
        text: String(m.text || (m.mediaType ? `[${m.mediaType}]` : "")),
        timestamp: Number(m.timestamp || 0),
      }));
    if (clean.length === 0) {
      delete this.state.pinnedMessages[convId];
    } else {
      this.state.pinnedMessages[convId] = clean;
    }
    this.scheduleSave();
    return clean;
  }

  getPinnedMessages(convId) {
    return this.state.pinnedMessages[convId] || [];
  }

  getAllPinnedMessages() {
    return this.state.pinnedMessages || {};
  }

  listQuickReplies() {
    return Array.isArray(this.state.quickReplies) ? this.state.quickReplies : [];
  }

  upsertQuickReply({ id, shortcut, title, text, source = "local" }) {
    const list = this.listQuickReplies();
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("Nội dung tin nhắn nhanh không được để trống.");
    const cleanShortcut = String(shortcut || "")
      .replace(/^\/+/, "")
      .trim()
      .slice(0, 32);
    const cleanTitle = String(title || cleanShortcut || cleanText.slice(0, 32)).trim();
    const itemId = id ? String(id) : `qr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const idx = list.findIndex((q) => String(q.id) === itemId);
    const record = {
      id: itemId,
      shortcut: cleanShortcut,
      title: cleanTitle,
      text: cleanText,
      source: String(source || "local"),
      updatedAt: Date.now(),
    };
    if (idx !== -1) list[idx] = record;
    else list.unshift(record);
    this.state.quickReplies = list.slice(0, 100);
    this.saveNow();
    return this.state.quickReplies;
  }

  mergeZaloQuickReplies(items) {
    if (!Array.isArray(items) || items.length === 0) return this.listQuickReplies();
    const list = this.listQuickReplies();
    for (const raw of items) {
      const text = String(raw?.message?.title || raw?.text || "").trim();
      const shortcut = String(raw?.keyword || "").replace(/^\/+/, "").trim();
      if (!text) continue;
      const itemId = `zalo_qr_${String(raw.id || shortcut || text.slice(0, 16))}`;
      const idx = list.findIndex((q) => String(q.id) === itemId);
      const record = {
        id: itemId,
        shortcut,
        title: shortcut ? `/${shortcut}` : text.slice(0, 28),
        text,
        source: "zalo",
        updatedAt: Date.now(),
      };
      if (idx !== -1) list[idx] = record;
      else list.push(record);
    }
    this.state.quickReplies = list.slice(0, 100);
    this.scheduleSave();
    return this.state.quickReplies;
  }

  deleteQuickReply(id) {
    const sid = String(id || "");
    this.state.quickReplies = this.listQuickReplies().filter((q) => String(q.id) !== sid);
    this.saveNow();
    return this.state.quickReplies;
  }

  setMessageMediaUrl(convId, msgId, mediaUrl) {
    if (!convId || !msgId || !mediaUrl) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = list.find((m) => String(m.id) === String(msgId));
    if (!target || target.mediaUrl === mediaUrl) return null;
    target.mediaUrl = mediaUrl;
    this.scheduleSave();
    return list;
  }

  setMessageFullMediaUrl(convId, msgId, fullMediaUrl) {
    if (!convId || !msgId || !fullMediaUrl) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = list.find((m) => String(m.id) === String(msgId));
    if (!target || target.fullMediaUrl === fullMediaUrl) return null;
    target.fullMediaUrl = fullMediaUrl;
    if (!target.mediaUrl) target.mediaUrl = fullMediaUrl;
    this.scheduleSave();
    return list;
  }

  setMessageReactions(convId, msgId, rawReactions) {
    if (!convId || !msgId) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = list.find((m) => String(m.id) === String(msgId));
    if (!target) return null;
    target.reactions = normalizeReactions(rawReactions);
    this.scheduleSave();
    return list;
  }

  toggleReaction(convId, msgId, emoji, isSelf = true, cliMsgId = "", singleSelfMode = false) {
    if (!convId || (!msgId && !cliMsgId)) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = list.find(
      (m) =>
        (msgId && String(m.id) === String(msgId)) ||
        (cliMsgId && m.cliMsgId && String(m.cliMsgId) === String(cliMsgId))
    );
    if (!target) return null;

    const prevSnapshot = Array.isArray(target.reactions)
      ? target.reactions.map((r) => ({ ...r }))
      : [];
    const reactions = prevSnapshot.map((r) => ({ ...r }));
    const canon = canonicalEmoji(emoji);

    if (!canon) {
      for (let i = reactions.length - 1; i >= 0; i--) {
        if (reactions[i].isSelf) {
          reactions[i].count -= 1;
          reactions[i].isSelf = false;
          if (reactions[i].count <= 0) reactions.splice(i, 1);
        }
      }
      target.reactions = reactions;
      this.scheduleSave();
      return { messages: list, previousReactions: prevSnapshot };
    }

    const existing = reactions.find((r) => canonicalEmoji(r.emoji) === canon);
    if (isSelf) {
      if (existing && existing.isSelf) {
        existing.count -= 1;
        existing.isSelf = false;
        if (existing.count <= 0) reactions.splice(reactions.indexOf(existing), 1);
      } else {
        if (singleSelfMode) {
          for (let i = reactions.length - 1; i >= 0; i--) {
            if (reactions[i].isSelf && canonicalEmoji(reactions[i].emoji) !== canon) {
              reactions[i].count -= 1;
              reactions[i].isSelf = false;
              if (reactions[i].count <= 0) reactions.splice(i, 1);
            }
          }
        }
        if (existing) {
          existing.count += 1;
          existing.isSelf = true;
        } else {
          reactions.push({ emoji: canon, count: 1, isSelf: true });
        }
      }
    } else if (existing) {
      existing.count += 1;
    } else {
      reactions.push({ emoji: canon, count: 1, isSelf: false });
    }

    target.reactions = reactions;
    this.scheduleSave();
    return { messages: list, previousReactions: prevSnapshot };
  }

  markOutgoingSeen(convId) {
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    let changed = false;
    for (const m of list) {
      if (m.isSelf && m.status !== "seen") {
        m.status = "seen";
        changed = true;
      }
    }
    if (!changed) return null;
    this.scheduleSave();
    return list;
  }

  deleteMessages(accountId, peerId, msgIds) {
    const idSet = new Set((msgIds || []).map(String));
    if (idSet.size === 0) return [];
    const affected = [];

    const candidates = peerId
      ? [this.makeConvId(accountId, peerId)]
      : Object.keys(this.state.messages).filter((cid) => cid.startsWith(`${accountId}:`));

    for (const cid of candidates) {
      const list = this.state.messages[cid];
      if (!Array.isArray(list) || list.length === 0) continue;
      const next = list.filter(
        (m) => !idSet.has(String(m.id)) && (!m.cliMsgId || !idSet.has(String(m.cliMsgId)))
      );
      if (next.length !== list.length) {
        this.state.messages[cid] = next;
        affected.push(cid);
      }
    }
    if (affected.length > 0) this.scheduleSave();
    return affected;
  }

  _normalizeMessage(msg, convId, list, prev) {
    const senderAvatar = msg.senderAvatar || prev?.senderAvatar || "";
    const mediaUrl =
      msg.isFullEdit && msg.mediaUrl === undefined && !msg.mediaType
        ? null
        : msg.mediaUrl || prev?.mediaUrl || null;
    const fullMediaUrl =
      msg.isFullEdit && msg.fullMediaUrl === undefined && !msg.mediaType
        ? null
        : msg.fullMediaUrl || prev?.fullMediaUrl || null;
    const reactions =
      msg.reactions !== undefined ? normalizeReactions(msg.reactions) : prev?.reactions || [];
    const replyTo = normalizeReplyTo(msg, list) || prev?.replyTo || null;
    const replyToId =
      replyTo?.id || (msg.replyToId ? String(msg.replyToId) : prev?.replyToId || null);
    const isSelf =
      msg.preserveIsSelf && prev !== null && prev !== undefined
        ? Boolean(prev.isSelf)
        : Boolean(msg.isSelf);
    const entities = msg.isFullEdit
      ? Array.isArray(msg.entities)
        ? msg.entities
        : []
      : Array.isArray(msg.entities) && msg.entities.length > 0
        ? msg.entities
        : prev?.entities || [];
    const inlineButtons = msg.isFullEdit
      ? Array.isArray(msg.inlineButtons)
        ? msg.inlineButtons
        : []
      : Array.isArray(msg.inlineButtons) && msg.inlineButtons.length > 0
        ? msg.inlineButtons
        : prev?.inlineButtons || [];
    const keyboardButtons = msg.isFullEdit
      ? Array.isArray(msg.keyboardButtons)
        ? msg.keyboardButtons
        : []
      : Array.isArray(msg.keyboardButtons) && msg.keyboardButtons.length > 0
        ? msg.keyboardButtons
        : prev?.keyboardButtons || [];

    return {
      id: String(msg.id),
      cliMsgId: msg.cliMsgId ? String(msg.cliMsgId) : prev?.cliMsgId || "",
      convId,
      accountId: msg.accountId,
      platform: msg.platform,
      peerId: String(msg.peerId),
      senderId: String(msg.senderId || prev?.senderId || ""),
      senderName: isSelf ? "Bạn" : msg.senderName || prev?.senderName || "",
      senderAvatar,
      isSelf,
      isEdited: Boolean(msg.isEdited || prev?.isEdited),
      text: msg.text !== undefined ? msg.text : prev?.text || "",
      entities,
      mediaType: msg.mediaType !== undefined ? msg.mediaType : prev?.mediaType || null,
      mediaUrl,
      fullMediaUrl,
      inlineButtons,
      keyboardButtons,
      keyboardPlaceholder:
        msg.keyboardPlaceholder !== undefined
          ? String(msg.keyboardPlaceholder || "")
          : prev?.keyboardPlaceholder || "",
      isKeyboardSingleUse:
        msg.isKeyboardSingleUse !== undefined
          ? Boolean(msg.isKeyboardSingleUse)
          : Boolean(prev?.isKeyboardSingleUse),
      shouldHideKeyboardButtons:
        msg.shouldHideKeyboardButtons !== undefined
          ? Boolean(msg.shouldHideKeyboardButtons)
          : Boolean(prev?.shouldHideKeyboardButtons),
      timestamp: Number(msg.timestamp || prev?.timestamp || Date.now()),
      replyToId,
      replyTo,
      reactions,
      status: msg.status || prev?.status || "delivered",
    };
  }

  _dedupPendingSelf(list, msg, incomingId, incomingTs) {
    if (!msg.isSelf || isTempLocalId(incomingId)) return null;
    const dupIdx = list.findIndex(
      (m) =>
        m.isSelf &&
        String(m.id) !== incomingId &&
        ((msg.cliMsgId && m.cliMsgId && String(m.cliMsgId) === String(msg.cliMsgId)) ||
          (isTempLocalId(m.id) &&
            String(m.text || "").trim() === String(msg.text || "").trim() &&
            Math.abs((m.timestamp || 0) - incomingTs) < 25000))
    );
    if (dupIdx === -1) return null;
    const removedId = String(list[dupIdx].id);
    list.splice(dupIdx, 1);
    return removedId;
  }

  _syncReplyKeyboardOnConv(conv, normalized) {
    if (!conv || normalized.isSelf) return;
    const msgTs = Number(normalized.timestamp || 0);
    const prevTs = Number(conv.replyKeyboardUpdatedAt || 0);
    if (msgTs < prevTs) return;
    if (normalized.shouldHideKeyboardButtons) {
      conv.activeReplyKeyboard = null;
      conv.replyKeyboardUpdatedAt = msgTs;
    } else if (Array.isArray(normalized.keyboardButtons) && normalized.keyboardButtons.length > 0) {
      conv.activeReplyKeyboard = {
        rows: normalized.keyboardButtons,
        placeholder: normalized.keyboardPlaceholder || "",
        singleUse: Boolean(normalized.isKeyboardSingleUse),
        sourceMsgId: String(normalized.id),
      };
      conv.replyKeyboardUpdatedAt = msgTs;
    }
  }

  appendMessage(msg, { incrementUnread = false } = {}) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    let replacedLocalId = null;

    if (msg.replaceLocalId) {
      const localIdx = list.findIndex((m) => String(m.id) === String(msg.replaceLocalId));
      if (localIdx !== -1 && String(msg.replaceLocalId) !== String(msg.id)) {
        replacedLocalId = String(msg.replaceLocalId);
        list.splice(localIdx, 1);
      }
    }

    const incomingId = String(msg.id);
    const incomingTs = Number(msg.timestamp || Date.now());
    const dedupedId = this._dedupPendingSelf(list, msg, incomingId, incomingTs);
    if (dedupedId) replacedLocalId = replacedLocalId || dedupedId;

    const idx = list.findIndex((m) => String(m.id) === incomingId);
    const prev = idx !== -1 ? list[idx] : null;
    const normalized = this._normalizeMessage(msg, convId, list, prev);

    const isNew = idx === -1;
    if (isNew) {
      list.push(normalized);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > MAX_MESSAGES_PER_CONV) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CONV);
      }
      this.state.messages[convId] = list;
    } else {
      list[idx] = { ...prev, ...normalized };
    }

    const existingConv = this.state.conversations[convId];
    const shouldUpdatePreview =
      !existingConv || normalized.timestamp >= (existingConv.lastMessageAt || 0);
    const nextUnread =
      incrementUnread && isNew && !normalized.isSelf
        ? (existingConv?.unreadCount || 0) + 1
        : existingConv?.unreadCount || 0;

    const previewText =
      normalized.text || (normalized.mediaType ? `[${normalized.mediaType}]` : "");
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
    this._syncReplyKeyboardOnConv(conv, normalized);

    this.scheduleSave();
    return { message: normalized, conversation: conv, isNew, replacedLocalId };
  }

  mergeHistoryMessage(msg) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    const incomingId = String(msg.id);
    const incomingTs = Number(msg.timestamp || Date.now());
    this._dedupPendingSelf(list, msg, incomingId, incomingTs);

    const idx = list.findIndex((m) => String(m.id) === incomingId);
    const prev = idx !== -1 ? list[idx] : null;
    const normalized = this._normalizeMessage(msg, convId, list, prev);

    if (idx === -1) {
      list.push(normalized);
      list.sort((a, b) => a.timestamp - b.timestamp);
      if (list.length > MAX_MESSAGES_PER_CONV) {
        list.splice(0, list.length - MAX_MESSAGES_PER_CONV);
      }
      this.state.messages[convId] = list;
    } else {
      list[idx] = { ...prev, ...normalized };
    }
    const existingConv = this.state.conversations[convId];
    if (existingConv) {
      this._syncReplyKeyboardOnConv(existingConv, normalized);
      if (normalized.timestamp >= (existingConv.lastMessageAt || 0)) {
        const previewText =
          normalized.text || (normalized.mediaType ? `[${normalized.mediaType}]` : "");
        if (previewText) existingConv.lastMessageText = previewText;
        existingConv.lastMessageAt = normalized.timestamp;
        existingConv.lastMessageSender = normalized.isSelf ? "Bạn" : normalized.senderName;
      }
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

  _ensureLibrary(accountId) {
    if (!this.state.libraries[accountId]) {
      this.state.libraries[accountId] = {
        availableReactions: [],
        savedGifs: [],
        favoriteStickers: [],
        recentStickers: [],
        stickerSets: [],
        stickersBySet: {},
        mediaUrlByKey: {},
      };
    }
    const lib = this.state.libraries[accountId];
    if (!lib.stickersBySet) lib.stickersBySet = {};
    if (!lib.mediaUrlByKey) lib.mediaUrlByKey = {};
    return lib;
  }

  getAllLibraries() {
    return this.state.libraries || {};
  }

  setTelegramLibrary(accountId, data) {
    const lib = this._ensureLibrary(accountId);
    const cache = lib.mediaUrlByKey;
    const withCachedMedia = (items, kind) =>
      (Array.isArray(items) ? items : []).map((it) => ({
        ...it,
        mediaUrl: it.mediaUrl || cache[`${kind}:${it.id}`] || "",
      }));

    if (Array.isArray(data.availableReactions) && data.availableReactions.length > 0) {
      lib.availableReactions = data.availableReactions;
    }
    if (Array.isArray(data.savedGifs)) {
      lib.savedGifs = withCachedMedia(data.savedGifs, "gif");
    }
    if (Array.isArray(data.favoriteStickers)) {
      lib.favoriteStickers = withCachedMedia(data.favoriteStickers, "sticker");
    }
    if (Array.isArray(data.recentStickers)) {
      lib.recentStickers = withCachedMedia(data.recentStickers, "sticker");
    }
    if (Array.isArray(data.stickerSets)) {
      lib.stickerSets = data.stickerSets.map((s) => ({
        ...s,
        thumbUrl: s.thumbUrl || cache[`set:${s.id}`] || "",
      }));
    }
    this.scheduleSave();
    return lib;
  }

  setStickerSetStickers(accountId, setId, stickers) {
    const lib = this._ensureLibrary(accountId);
    const cache = lib.mediaUrlByKey;
    lib.stickersBySet[String(setId)] = (Array.isArray(stickers) ? stickers : []).map((st) => ({
      ...st,
      mediaUrl: st.mediaUrl || cache[`sticker:${st.id}`] || "",
    }));
    this.scheduleSave();
    return lib;
  }

  setLibraryMediaUrl(accountId, targetKind, itemId, mediaUrl) {
    if (!targetKind || !itemId || !mediaUrl) return null;
    const lib = this._ensureLibrary(accountId);
    lib.mediaUrlByKey[`${targetKind}:${String(itemId)}`] = mediaUrl;
    const pid = String(itemId);

    if (targetKind === "gif") {
      for (const g of lib.savedGifs || []) if (String(g.id) === pid) g.mediaUrl = mediaUrl;
    } else if (targetKind === "sticker") {
      for (const st of lib.favoriteStickers || []) if (String(st.id) === pid) st.mediaUrl = mediaUrl;
      for (const st of lib.recentStickers || []) if (String(st.id) === pid) st.mediaUrl = mediaUrl;
      for (const list of Object.values(lib.stickersBySet || {})) {
        for (const st of list) if (String(st.id) === pid) st.mediaUrl = mediaUrl;
      }
    } else if (targetKind === "set") {
      for (const s of lib.stickerSets || []) if (String(s.id) === pid) s.thumbUrl = mediaUrl;
    }
    this.scheduleSave();
    return lib;
  }
}
