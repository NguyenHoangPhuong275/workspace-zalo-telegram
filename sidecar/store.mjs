import fs from "node:fs";
import path from "node:path";

const MAX_MESSAGES_PER_CONV = 400;
const MAX_QUICK_REPLIES = 100;
const MAX_PINNED_MESSAGES = 20;
const MAX_TAGS_PER_CONV = 8;
const MAX_LIBRARY_MEDIA_CACHE = 4000;
const SAVE_DEBOUNCE_MS = 1200;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function canonicalEmoji(raw) {
  return String(raw || "").replace(/\uFE0F/g, "").trim();
}

export function isTemporaryMessageId(id) {
  const s = String(id || "");
  return s.includes(".") || s.startsWith("local_");
}

export function toNonNegNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n < 0 ? 0 : n;
}

export function normalizeEpochMs(ts, fallback = Date.now()) {
  if (ts === null || ts === undefined || ts === "") return fallback;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n > 1e12 ? n : n * 1000;
}

export function formatMessagePreview(text, mediaType) {
  return text || (mediaType ? `[${mediaType}]` : "");
}

export function errorMessage(err, fallback = "") {
  if (typeof err === "string") return err || fallback;
  if (err && typeof err === "object") {
    const msg = err.message || err.error_message || err.error || err.msg || err.description;
    if (typeof msg === "string" && msg) return msg;
    try {
      const serialized = JSON.stringify(err);
      if (serialized && serialized !== "{}") return serialized;
    } catch {}
    return fallback || "Lỗi không xác định.";
  }
  return err !== undefined && err !== null ? String(err) : fallback;
}

export function toArray(value) {
  return Array.isArray(value) ? value : [];
}

export function setBoundedMapEntry(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function sanitizeConversationPatch(raw, { accountId, platform, defaultCanSend } = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const peerId = String(src.peerId || "");
  return {
    accountId: accountId !== undefined ? String(accountId) : src.accountId,
    platform: platform !== undefined ? String(platform) : String(src.platform || "telegram"),
    peerId,
    threadType: src.threadType ? String(src.threadType) : undefined,
    title: src.title ? String(src.title) : undefined,
    username: src.username !== undefined ? String(src.username) : undefined,
    isBot: src.isBot !== undefined ? Boolean(src.isBot) : undefined,
    isArchived: src.isArchived !== undefined ? Boolean(src.isArchived) : undefined,
    avatar: src.avatar ? String(src.avatar) : "",
    lastMessageText: src.lastMessageText !== undefined ? String(src.lastMessageText) : undefined,
    lastMessageAt:
      src.lastMessageAt !== undefined ? toNonNegNumber(src.lastMessageAt, 0) : undefined,
    lastMessageSender:
      src.lastMessageSender !== undefined ? String(src.lastMessageSender) : undefined,
    unreadCount: src.unreadCount !== undefined ? toNonNegNumber(src.unreadCount, 0) : undefined,
    pinned: src.pinned !== undefined ? Boolean(src.pinned) : undefined,
    canSend:
      src.canSend !== undefined
        ? Boolean(src.canSend)
        : defaultCanSend !== undefined
          ? Boolean(defaultCanSend)
          : undefined,
    isMuted: src.isMuted !== undefined ? Boolean(src.isMuted) : undefined,
    isOnline: src.isOnline !== undefined ? Boolean(src.isOnline) : undefined,
    membersCount: src.membersCount !== undefined ? toNonNegNumber(src.membersCount, 0) : undefined,
    isVerified: src.isVerified !== undefined ? Boolean(src.isVerified) : undefined,
    botInfo: src.botInfo !== undefined ? src.botInfo : undefined,
    tags: Array.isArray(src.tags) ? src.tags : undefined,
  };
}

function toValidTimestamp(value, fallback) {
  if (value !== null && value !== undefined && value !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

function compareConversations(a, b) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
}

function convUnreadContribution(conv) {
  if (!conv || conv.isMuted || conv.isArchived) return 0;
  return toNonNegNumber(conv.unreadCount, 0);
}

function accountIdFromConvId(convId) {
  const sep = String(convId || "").indexOf(":");
  return sep > 0 ? convId.slice(0, sep) : "";
}

function isArraySortedByTimestamp(list) {
  for (let i = 1; i < list.length; i++) {
    if ((list[i].timestamp || 0) < (list[i - 1].timestamp || 0)) return false;
  }
  return true;
}

function upperBoundByTimestamp(list, ts) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((list[mid].timestamp || 0) <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundByTimestamp(list, ts) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((list[mid].timestamp || 0) < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findMessageSlot(list, target) {
  const ts = target.timestamp || 0;
  let i = lowerBoundByTimestamp(list, ts);
  while (i < list.length && (list[i].timestamp || 0) === ts) {
    if (list[i] === target) return i;
    i++;
  }
  return list.indexOf(target);
}

function shallowStringArrayEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeReactions(raw) {
  if (!Array.isArray(raw)) return [];
  const byEmoji = new Map();
  const out = [];
  for (const item of raw) {
    if (!item || !item.emoji) continue;
    const emoji = canonicalEmoji(item.emoji);
    if (!emoji) continue;
    const count = Math.max(1, toNonNegNumber(item.count, 1));
    const isSelf = Boolean(item.isSelf);
    const prev = byEmoji.get(emoji);
    if (prev) {
      if (count > prev.count) prev.count = count;
      if (isSelf) prev.isSelf = true;
    } else {
      const entry = { emoji, count, isSelf };
      byEmoji.set(emoji, entry);
      out.push(entry);
    }
  }
  return out;
}

function normalizeReplyTo(msg, convIndex) {
  const replyId = msg.replyTo?.id
    ? String(msg.replyTo.id)
    : msg.replyToId
      ? String(msg.replyToId)
      : null;
  if (!replyId) return null;

  let senderName = String(msg.replyTo?.senderName || "").trim();
  let text = String(msg.replyTo?.text || "").trim();

  if ((!senderName || !text) && convIndex) {
    const ref = convIndex.byId.get(replyId) || convIndex.byCliMsgId.get(replyId);
    if (ref) {
      if (!senderName) senderName = ref.isSelf ? "Bạn" : ref.senderName || "";
      if (!text) text = formatMessagePreview(ref.text, ref.mediaType);
    }
  }

  return { id: replyId, senderName, text };
}

async function renameWithRetryAsync(src, dest) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.promises.rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === 3) break;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  if (RETRYABLE_FS_CODES.has(lastErr?.code)) {
    await fs.promises.copyFile(src, dest);
    await fs.promises.unlink(src).catch(() => {});
    return;
  }
  throw lastErr;
}

function renameWithRetrySync(src, dest) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_FS_CODES.has(err?.code)) break;
    }
  }
  if (RETRYABLE_FS_CODES.has(lastErr?.code)) {
    fs.copyFileSync(src, dest);
    try {
      fs.unlinkSync(src);
    } catch {}
    return;
  }
  throw lastErr;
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
    this._writePromise = null;
    this._dirtyVersion = 0;
    this._persistedVersion = 0;
    this._saveGeneration = 0;

    // Non-serialized in-memory indices kept strictly in sync with this.state
    this._convIdsByAccount = new Map(); // accountId -> Set<convId>
    this._msgConvIdsByAccount = new Map(); // accountId -> Set<convId>
    this._accountStats = new Map(); // accountId -> { conversationCount, unreadTotal }
    this._sortedConvsCache = null; // Conversation[] | null
    this._msgIndexByConv = new Map(); // convId -> { byId, byCliMsgId, tempSelfIds }
    this._unseenSelfByConv = new Map(); // convId -> Set<Message>
    this._msgsByAccountSender = new Map(); // accountId -> Map<senderId, Set<Message>>
    this._libraryIndex = new Map(); // accountId -> Map<`${kind}:${id}`, Set<object>>

    this._load();
  }

  _clearIndices() {
    this._convIdsByAccount.clear();
    this._msgConvIdsByAccount.clear();
    this._accountStats.clear();
    this._sortedConvsCache = null;
    this._msgIndexByConv.clear();
    this._unseenSelfByConv.clear();
    this._msgsByAccountSender.clear();
    this._libraryIndex.clear();
  }

  _rebuildIndices() {
    this._clearIndices();

    for (const [convId, conv] of Object.entries(this.state.conversations)) {
      if (!conv || typeof conv !== "object") {
        delete this.state.conversations[convId];
        continue;
      }
      if (!conv.id) conv.id = convId;
      this._indexConversationAdd(conv);
    }

    for (const [convId, rawList] of Object.entries(this.state.messages)) {
      if (!Array.isArray(rawList)) {
        delete this.state.messages[convId];
        continue;
      }
      let list = rawList.filter((m) => m && typeof m === "object" && m.id !== undefined);
      if (!isArraySortedByTimestamp(list)) {
        list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      }
      if (list.length > MAX_MESSAGES_PER_CONV) {
        list = list.slice(list.length - MAX_MESSAGES_PER_CONV);
      }
      this.state.messages[convId] = list;
      const fallbackAccId = accountIdFromConvId(convId);
      for (const msg of list) {
        if (!msg.convId) msg.convId = convId;
        if (!msg.accountId && fallbackAccId) msg.accountId = fallbackAccId;
        this._indexMessage(convId, msg);
      }
    }

    for (const accountId of Object.keys(this.state.libraries)) {
      this._rebuildLibraryIndex(accountId);
    }
  }

  _ensureAccountStats(accountId) {
    let stats = this._accountStats.get(accountId);
    if (!stats) {
      stats = { conversationCount: 0, unreadTotal: 0 };
      this._accountStats.set(accountId, stats);
    }
    return stats;
  }

  _indexConversationAdd(conv) {
    const accId = conv.accountId;
    if (!accId) return;
    let convIds = this._convIdsByAccount.get(accId);
    if (!convIds) {
      convIds = new Set();
      this._convIdsByAccount.set(accId, convIds);
    }
    if (!convIds.has(conv.id)) {
      convIds.add(conv.id);
      const stats = this._ensureAccountStats(accId);
      stats.conversationCount += 1;
      stats.unreadTotal += convUnreadContribution(conv);
    }
  }

  _adjustAccountUnread(accountId, delta) {
    if (!accountId || !delta) return;
    const stats = this._ensureAccountStats(accountId);
    stats.unreadTotal = Math.max(0, stats.unreadTotal + delta);
  }

  _ensureConvMsgIndex(convId) {
    let idx = this._msgIndexByConv.get(convId);
    if (!idx) {
      idx = {
        byId: new Map(),
        byCliMsgId: new Map(),
        tempSelfIds: new Set(),
      };
      this._msgIndexByConv.set(convId, idx);
    }
    return idx;
  }

  _indexMessage(convId, msg) {
    const idx = this._ensureConvMsgIndex(convId);
    const idStr = String(msg.id);
    idx.byId.set(idStr, msg);
    if (msg.cliMsgId) idx.byCliMsgId.set(String(msg.cliMsgId), msg);
    if (msg.isSelf && isTemporaryMessageId(idStr)) idx.tempSelfIds.add(idStr);

    if (msg.isSelf && msg.status !== "seen") {
      let unseen = this._unseenSelfByConv.get(convId);
      if (!unseen) {
        unseen = new Set();
        this._unseenSelfByConv.set(convId, unseen);
      }
      unseen.add(msg);
    }

    const accId = msg.accountId || accountIdFromConvId(convId);
    if (accId) {
      let convSet = this._msgConvIdsByAccount.get(accId);
      if (!convSet) {
        convSet = new Set();
        this._msgConvIdsByAccount.set(accId, convSet);
      }
      convSet.add(convId);

      const senderId = String(msg.senderId || "");
      if (senderId) {
        let bySender = this._msgsByAccountSender.get(accId);
        if (!bySender) {
          bySender = new Map();
          this._msgsByAccountSender.set(accId, bySender);
        }
        let senderMsgs = bySender.get(senderId);
        if (!senderMsgs) {
          senderMsgs = new Set();
          bySender.set(senderId, senderMsgs);
        }
        senderMsgs.add(msg);
      }
    }
  }

  _unindexMessage(convId, msg) {
    const idx = this._msgIndexByConv.get(convId);
    const idStr = String(msg.id);
    if (idx) {
      if (idx.byId.get(idStr) === msg) idx.byId.delete(idStr);
      if (msg.cliMsgId) {
        const cliStr = String(msg.cliMsgId);
        if (idx.byCliMsgId.get(cliStr) === msg) idx.byCliMsgId.delete(cliStr);
      }
      idx.tempSelfIds.delete(idStr);
    }

    const unseen = this._unseenSelfByConv.get(convId);
    if (unseen) {
      unseen.delete(msg);
      if (unseen.size === 0) this._unseenSelfByConv.delete(convId);
    }

    const accId = msg.accountId || accountIdFromConvId(convId);
    const senderId = String(msg.senderId || "");
    if (accId && senderId) {
      const bySender = this._msgsByAccountSender.get(accId);
      const senderMsgs = bySender?.get(senderId);
      if (senderMsgs) {
        senderMsgs.delete(msg);
        if (senderMsgs.size === 0) bySender.delete(senderId);
      }
    }
  }

  _removeMessageObject(convId, list, target) {
    const pos = findMessageSlot(list, target);
    if (pos !== -1) list.splice(pos, 1);
    this._unindexMessage(convId, target);
    if (list.length === 0) {
      const accId = target.accountId || accountIdFromConvId(convId);
      this._msgConvIdsByAccount.get(accId)?.delete(convId);
    }
  }

  _insertMessageSorted(convId, list, normalized) {
    const ts = normalized.timestamp || 0;
    if (list.length >= MAX_MESSAGES_PER_CONV && ts < (list[0].timestamp || 0)) {
      return;
    }
    if (list.length === 0 || ts >= (list[list.length - 1].timestamp || 0)) {
      list.push(normalized);
    } else {
      const pos = upperBoundByTimestamp(list, ts);
      list.splice(pos, 0, normalized);
    }
    this._indexMessage(convId, normalized);

    if (list.length > MAX_MESSAGES_PER_CONV) {
      const evicted = list.splice(0, list.length - MAX_MESSAGES_PER_CONV);
      for (const oldMsg of evicted) {
        this._unindexMessage(convId, oldMsg);
      }
    }
    this.state.messages[convId] = list;
  }

  _addLibraryIndexItems(accLibIdx, kind, items) {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || item.id === undefined) continue;
      const key = `${kind}:${String(item.id)}`;
      let bucket = accLibIdx.get(key);
      if (!bucket) {
        bucket = new Set();
        accLibIdx.set(key, bucket);
      }
      bucket.add(item);
    }
  }

  _removeLibraryIndexItems(accLibIdx, kind, items) {
    if (!accLibIdx || !Array.isArray(items)) return;
    for (const item of items) {
      if (!item || item.id === undefined) continue;
      const key = `${kind}:${String(item.id)}`;
      const bucket = accLibIdx.get(key);
      if (bucket) {
        bucket.delete(item);
        if (bucket.size === 0) accLibIdx.delete(key);
      }
    }
  }

  _rebuildLibraryIndex(accountId) {
    const lib = this.state.libraries[accountId];
    if (!lib || typeof lib !== "object") {
      this._libraryIndex.delete(accountId);
      return null;
    }
    const accLibIdx = new Map();
    this._addLibraryIndexItems(accLibIdx, "gif", lib.savedGifs);
    this._addLibraryIndexItems(accLibIdx, "sticker", lib.favoriteStickers);
    this._addLibraryIndexItems(accLibIdx, "sticker", lib.recentStickers);
    for (const list of Object.values(lib.stickersBySet || {})) {
      this._addLibraryIndexItems(accLibIdx, "sticker", list);
    }
    this._addLibraryIndexItems(accLibIdx, "set", lib.stickerSets);
    this._libraryIndex.set(accountId, accLibIdx);
    return accLibIdx;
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
        for (const [accId, acc] of Object.entries(this.state.accounts)) {
          if (!acc || typeof acc !== "object") {
            delete this.state.accounts[accId];
            continue;
          }
          acc.status = "offline";
          acc.error = null;
        }
        this._rebuildIndices();
      }
    } catch (err) {
      process.stderr.write(`[store] failed to load ${this.filePath}: ${errorMessage(err)}\n`);
      try {
        if (fs.existsSync(this.filePath)) {
          const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
          fs.copyFileSync(this.filePath, backupPath);
        }
      } catch {}
      this._clearIndices();
    }
  }

  scheduleSave() {
    this._dirtyVersion += 1;
    if (this._saveTimer || this._writing) return;
    this._armSaveTimer();
  }

  _armSaveTimer() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushAsync();
    }, SAVE_DEBOUNCE_MS);
    this._saveTimer.unref?.();
  }

  async _flushAsync() {
    if (this._writing) return this._writePromise;
    if (this._dirtyVersion === this._persistedVersion) return true;

    this._writing = true;
    const writeVersion = this._dirtyVersion;
    const writeGen = this._saveGeneration;
    const tmp = `${this.filePath}.${process.pid}.${writeGen}.${writeVersion}.tmp`;

    const run = (async () => {
      let ok = false;
      try {
        await fs.promises.mkdir(this.dataDir, { recursive: true });
        const payload = JSON.stringify(this.state);
        await fs.promises.writeFile(tmp, payload, "utf8");

        // A synchronous saveNow() happened while this async write was in flight:
        // discard the stale snapshot so we never overwrite newer state.
        if (writeGen !== this._saveGeneration) {
          await fs.promises.unlink(tmp).catch(() => {});
          ok = true;
          return true;
        }

        await renameWithRetryAsync(tmp, this.filePath);
        if (writeVersion > this._persistedVersion) {
          this._persistedVersion = writeVersion;
        }
        ok = true;
        return true;
      } catch (err) {
        await fs.promises.unlink(tmp).catch(() => {});
        process.stderr.write(
          `[store] async save failed ${this.filePath}: ${errorMessage(err)}\n`
        );
        return false;
      } finally {
        this._writing = false;
        this._writePromise = null;
        const hasMorePending = ok
          ? this._dirtyVersion > this._persistedVersion
          : this._dirtyVersion > writeVersion;
        if (hasMorePending && !this._saveTimer) {
          this._armSaveTimer();
        }
      }
    })();

    this._writePromise = run;
    return run;
  }

  async flush() {
    if (this._writePromise) await this._writePromise;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    let ok = true;
    while (this._dirtyVersion > this._persistedVersion) {
      const prevPersisted = this._persistedVersion;
      const wrote = await this._flushAsync();
      if (this._saveTimer) {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
      }
      if (!wrote || this._persistedVersion === prevPersisted) {
        ok = false;
        break;
      }
    }
    return ok;
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._saveGeneration += 1;
    const writeVersion = this._dirtyVersion;
    const tmp = `${this.filePath}.${process.pid}.${this._saveGeneration}.sync.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.state), "utf8");
      renameWithRetrySync(tmp, this.filePath);
      this._persistedVersion = writeVersion;
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      process.stderr.write(`[store] failed to save ${this.filePath}: ${errorMessage(err)}\n`);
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
    this._dirtyVersion += 1;
    this.saveNow();
    return this.toPublicAccount(merged);
  }

  setAccountStatus(accountId, status, error = null) {
    const acc = this.state.accounts[accountId];
    if (!acc) return null;
    const changed = acc.status !== status || acc.error !== error;
    acc.status = status;
    acc.error = error;
    if (status === "online") {
      acc.lastSyncAt = Date.now();
    }
    if (changed || status === "online") {
      this.scheduleSave();
    }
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
    const stats = this._accountStats.get(acc.id);
    const conversationCount = stats ? stats.conversationCount : 0;
    const convUnread = stats ? stats.unreadTotal : 0;
    const unreadTotal =
      mode === "webview" && conversationCount === 0
        ? toNonNegNumber(acc.unreadOverride, 0)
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

    const convIds = this._convIdsByAccount.get(accountId);
    if (convIds) {
      for (const convId of convIds) {
        delete this.state.conversations[convId];
        delete this.state.messages[convId];
        delete this.state.pinnedMessages[convId];
        this._msgIndexByConv.delete(convId);
        this._unseenSelfByConv.delete(convId);
      }
      this._sortedConvsCache = null;
    }

    const msgConvIds = this._msgConvIdsByAccount.get(accountId);
    if (msgConvIds) {
      for (const convId of msgConvIds) {
        delete this.state.messages[convId];
        delete this.state.pinnedMessages[convId];
        this._msgIndexByConv.delete(convId);
        this._unseenSelfByConv.delete(convId);
      }
    }

    const prefix = `${accountId}:`;
    for (const cid of Object.keys(this.state.pinnedMessages)) {
      if (cid.startsWith(prefix)) delete this.state.pinnedMessages[cid];
    }

    this._convIdsByAccount.delete(accountId);
    this._msgConvIdsByAccount.delete(accountId);
    this._accountStats.delete(accountId);
    this._msgsByAccountSender.delete(accountId);
    this._libraryIndex.delete(accountId);

    this._dirtyVersion += 1;
    this.saveNow();
    return existed;
  }

  makeConvId(accountId, peerId) {
    return `${accountId}:${String(peerId)}`;
  }

  _invalidateConvSortIfNeeded(conv, prevPinned, prevLastMessageAt) {
    if (!this._sortedConvsCache) return;
    if (conv.pinned !== prevPinned) {
      this._sortedConvsCache = null;
      return;
    }
    if (conv.lastMessageAt !== prevLastMessageAt) {
      const canStayAtHead =
        this._sortedConvsCache[0] === conv && conv.lastMessageAt >= prevLastMessageAt;
      if (!canStayAtHead) this._sortedConvsCache = null;
    }
  }

  upsertConversation(conv) {
    const convId = conv.id || this.makeConvId(conv.accountId, conv.peerId);
    const existing = this.state.conversations[convId];
    const prevPinned = existing ? existing.pinned : undefined;
    const prevLastMessageAt = existing ? existing.lastMessageAt : undefined;
    const prevUnreadContrib = existing ? convUnreadContribution(existing) : 0;

    const merged = {
      id: convId,
      accountId: conv.accountId ?? existing?.accountId,
      platform: conv.platform ?? existing?.platform,
      peerId: String(conv.peerId ?? existing?.peerId ?? ""),
      threadType: conv.threadType ?? existing?.threadType ?? "user",
      title: conv.title || existing?.title || String(conv.peerId || "Unknown"),
      username: conv.username !== undefined ? String(conv.username) : existing?.username || "",
      isBot: conv.isBot !== undefined ? Boolean(conv.isBot) : Boolean(existing?.isBot),
      isArchived:
        conv.isArchived !== undefined ? Boolean(conv.isArchived) : Boolean(existing?.isArchived),
      avatar: conv.avatar || existing?.avatar || "",
      lastMessageText:
        conv.lastMessageText !== undefined ? conv.lastMessageText : existing?.lastMessageText || "",
      lastMessageAt: Math.max(
        toNonNegNumber(conv.lastMessageAt, 0),
        toNonNegNumber(existing?.lastMessageAt, 0)
      ),
      lastMessageSender:
        conv.lastMessageSender !== undefined
          ? conv.lastMessageSender
          : existing?.lastMessageSender || "",
      unreadCount:
        conv.unreadCount !== undefined
          ? toNonNegNumber(conv.unreadCount, 0)
          : toNonNegNumber(existing?.unreadCount, 0),
      pinned: conv.pinned !== undefined ? Boolean(conv.pinned) : Boolean(existing?.pinned),
      canSend:
        conv.canSend !== undefined
          ? Boolean(conv.canSend)
          : existing?.canSend !== undefined
            ? Boolean(existing.canSend)
            : true,
      isMuted: conv.isMuted !== undefined ? Boolean(conv.isMuted) : Boolean(existing?.isMuted),
      isOnline: conv.isOnline !== undefined ? Boolean(conv.isOnline) : Boolean(existing?.isOnline),
      membersCount:
        conv.membersCount !== undefined
          ? toNonNegNumber(conv.membersCount, 0)
          : toNonNegNumber(existing?.membersCount, 0),
      isVerified:
        conv.isVerified !== undefined ? Boolean(conv.isVerified) : Boolean(existing?.isVerified),
      botInfo: conv.botInfo !== undefined ? conv.botInfo : existing?.botInfo || null,
      activeReplyKeyboard:
        conv.activeReplyKeyboard !== undefined
          ? conv.activeReplyKeyboard
          : existing?.activeReplyKeyboard || null,
      replyKeyboardUpdatedAt:
        conv.replyKeyboardUpdatedAt !== undefined
          ? toNonNegNumber(conv.replyKeyboardUpdatedAt, 0)
          : toNonNegNumber(existing?.replyKeyboardUpdatedAt, 0),
      tags: Array.isArray(conv.tags) ? conv.tags : existing?.tags || [],
    };

    if (existing) {
      let changed = false;
      for (const key of Object.keys(merged)) {
        if (key === "tags") {
          if (!shallowStringArrayEqual(existing.tags, merged.tags)) {
            existing.tags = merged.tags;
            changed = true;
          }
        } else if (existing[key] !== merged[key]) {
          existing[key] = merged[key];
          changed = true;
        }
      }
      const nextUnreadContrib = convUnreadContribution(existing);
      if (nextUnreadContrib !== prevUnreadContrib) {
        this._adjustAccountUnread(existing.accountId, nextUnreadContrib - prevUnreadContrib);
      }
      this._invalidateConvSortIfNeeded(existing, prevPinned, prevLastMessageAt);
      if (changed) this.scheduleSave();
      return existing;
    }

    this.state.conversations[convId] = merged;
    this._indexConversationAdd(merged);
    this._sortedConvsCache = null;
    this.scheduleSave();
    return merged;
  }

  getConversation(convId) {
    return this.state.conversations[convId] || null;
  }

  listConversations() {
    if (!this._sortedConvsCache) {
      this._sortedConvsCache = Object.values(this.state.conversations).sort(compareConversations);
    }
    return this._sortedConvsCache.slice();
  }

  listAccountConversations(accountId) {
    const convIds = this._convIdsByAccount.get(accountId);
    if (!convIds || convIds.size === 0) return [];
    const out = [];
    for (const cid of convIds) {
      const conv = this.state.conversations[cid];
      if (conv) out.push(conv);
    }
    return out;
  }

  _refreshConvPreviewAfterRemoval(convId, list) {
    const conv = this.state.conversations[convId];
    if (!conv) return;
    const prevLastMessageAt = conv.lastMessageAt;
    if (list.length > 0) {
      const last = list[list.length - 1];
      conv.lastMessageText = formatMessagePreview(last.text, last.mediaType);
      conv.lastMessageAt = last.timestamp || conv.lastMessageAt;
      conv.lastMessageSender = last.isSelf ? "Bạn" : last.senderName || "";
    } else {
      conv.lastMessageText = "";
      conv.lastMessageSender = "";
    }
    this._invalidateConvSortIfNeeded(conv, conv.pinned, prevLastMessageAt);
  }

  setConversationTags(convId, tags) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const clean = [
      ...new Set(toArray(tags).map((t) => String(t).trim()).filter(Boolean)),
    ].slice(0, MAX_TAGS_PER_CONV);
    conv.tags = clean;
    this._dirtyVersion += 1;
    this.saveNow();
    return conv;
  }

  markConversationRead(convId) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const prevContrib = convUnreadContribution(conv);
    if (conv.unreadCount !== 0) {
      conv.unreadCount = 0;
      if (prevContrib !== 0) this._adjustAccountUnread(conv.accountId, -prevContrib);
      this.scheduleSave();
    }
    return conv;
  }

  setPeerAvatar(accountId, peerId, avatarUrl, isSelf = false) {
    if (!avatarUrl) return { accountUpdated: null, convUpdated: false, updatedConvIds: [] };
    const pid = String(peerId);
    let accountUpdated = null;
    let convUpdated = false;
    const touchedConvs = new Set();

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

    const senderMsgs = this._msgsByAccountSender.get(accountId)?.get(pid);
    if (senderMsgs) {
      for (const m of senderMsgs) {
        if (m.senderAvatar !== avatarUrl) {
          m.senderAvatar = avatarUrl;
          if (m.convId) touchedConvs.add(m.convId);
        }
      }
    }

    const updatedConvIds = [...touchedConvs];
    if (accountUpdated || convUpdated || updatedConvIds.length > 0) {
      this.scheduleSave();
    }
    return { accountUpdated, convUpdated, updatedConvIds };
  }

  setPeerOnline(accountId, peerId, isOnline) {
    const conv = this.state.conversations[this.makeConvId(accountId, peerId)];
    const next = Boolean(isOnline);
    if (!conv || Boolean(conv.isOnline) === next) return null;
    conv.isOnline = next;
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
    const next = Boolean(isMuted);
    if (!conv || Boolean(conv.isMuted) === next) return null;
    const prevContrib = convUnreadContribution(conv);
    conv.isMuted = next;
    const nextContrib = convUnreadContribution(conv);
    if (nextContrib !== prevContrib) {
      this._adjustAccountUnread(conv.accountId, nextContrib - prevContrib);
    }
    this.scheduleSave();
    return conv;
  }

  setConversationPinned(convId, pinned) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const next = Boolean(pinned);
    if (Boolean(conv.pinned) !== next) {
      conv.pinned = next;
      this._sortedConvsCache = null;
      this.scheduleSave();
    }
    return conv;
  }

  setConversationArchived(convId, isArchived) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const next = Boolean(isArchived);
    if (Boolean(conv.isArchived) !== next) {
      const prevContrib = convUnreadContribution(conv);
      conv.isArchived = next;
      const nextContrib = convUnreadContribution(conv);
      if (nextContrib !== prevContrib) {
        this._adjustAccountUnread(conv.accountId, nextContrib - prevContrib);
      }
      this.scheduleSave();
    }
    return conv;
  }

  setConversationUnread(convId, unreadCount) {
    const conv = this.state.conversations[convId];
    if (!conv) return null;
    const next = toNonNegNumber(unreadCount, 0);
    if (conv.unreadCount !== next) {
      const prevContrib = convUnreadContribution(conv);
      conv.unreadCount = next;
      const nextContrib = convUnreadContribution(conv);
      if (nextContrib !== prevContrib) {
        this._adjustAccountUnread(conv.accountId, nextContrib - prevContrib);
      }
      this.scheduleSave();
    }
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
    const clean = toArray(messages)
      .filter((m) => m && m.id !== undefined)
      .slice(0, MAX_PINNED_MESSAGES)
      .map((m) => ({
        id: String(m.id),
        senderName: String(m.senderName || (m.isSelf ? "Bạn" : "")),
        text: String(formatMessagePreview(m.text, m.mediaType)),
        timestamp: toNonNegNumber(m.timestamp, 0),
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
    this.state.quickReplies = list.slice(0, MAX_QUICK_REPLIES);
    this._dirtyVersion += 1;
    this.saveNow();
    return this.state.quickReplies;
  }

  mergeZaloQuickReplies(items) {
    if (!Array.isArray(items) || items.length === 0) return this.listQuickReplies();
    const list = this.listQuickReplies();
    const indexById = new Map();
    for (let i = 0; i < list.length; i++) {
      indexById.set(String(list[i].id), i);
    }
    let mutated = false;
    const now = Date.now();
    for (const raw of items) {
      const text = String(raw?.message?.title || raw?.text || "").trim();
      const shortcut = String(raw?.keyword || "").replace(/^\/+/, "").trim();
      if (!text) continue;
      const itemId = `zalo_qr_${String(raw.id || shortcut || text.slice(0, 16))}`;
      const record = {
        id: itemId,
        shortcut,
        title: shortcut ? `/${shortcut}` : text.slice(0, 28),
        text,
        source: "zalo",
        updatedAt: now,
      };
      const existingIdx = indexById.get(itemId);
      if (existingIdx !== undefined) {
        list[existingIdx] = record;
      } else {
        indexById.set(itemId, list.length);
        list.push(record);
      }
      mutated = true;
    }
    if (mutated) {
      this.state.quickReplies = list.slice(0, MAX_QUICK_REPLIES);
      this.scheduleSave();
    }
    return this.state.quickReplies;
  }

  deleteQuickReply(id) {
    const sid = String(id || "");
    this.state.quickReplies = this.listQuickReplies().filter((q) => String(q.id) !== sid);
    this._dirtyVersion += 1;
    this.saveNow();
    return this.state.quickReplies;
  }

  _findMessage(convId, msgId, cliMsgId = "") {
    const idx = this._msgIndexByConv.get(convId);
    if (!idx) return null;
    if (msgId) {
      const hit = idx.byId.get(String(msgId));
      if (hit) return hit;
    }
    if (cliMsgId) {
      const hit = idx.byCliMsgId.get(String(cliMsgId));
      if (hit) return hit;
    }
    return null;
  }

  setMessageMediaUrl(convId, msgId, mediaUrl) {
    if (!convId || !msgId || !mediaUrl) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId);
    if (!target || target.mediaUrl === mediaUrl) return null;
    target.mediaUrl = mediaUrl;
    this.scheduleSave();
    return list;
  }

  setMessageFullMediaUrl(convId, msgId, fullMediaUrl) {
    if (!convId || !msgId || !fullMediaUrl) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId);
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
    const target = this._findMessage(convId, msgId);
    if (!target) return null;
    target.reactions = normalizeReactions(rawReactions);
    this.scheduleSave();
    return list;
  }

  toggleReaction(convId, msgId, emoji, isSelf = true, cliMsgId = "", singleSelfMode = false) {
    if (!convId || (!msgId && !cliMsgId)) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId, cliMsgId);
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
    const unseen = this._unseenSelfByConv.get(convId);
    if (!unseen || unseen.size === 0) return null;
    let changed = false;
    for (const m of unseen) {
      if (m.isSelf && m.status !== "seen") {
        m.status = "seen";
        changed = true;
      }
    }
    this._unseenSelfByConv.delete(convId);
    if (!changed) return null;
    this.scheduleSave();
    return list;
  }

  deleteMessages(accountId, peerId, msgIds) {
    const idSet = new Set(toArray(msgIds).map(String).filter(Boolean));
    if (idSet.size === 0) return [];
    const affected = [];

    const candidates = peerId
      ? [this.makeConvId(accountId, peerId)]
      : [...(this._msgConvIdsByAccount.get(accountId) || [])];

    for (const cid of candidates) {
      const list = this.state.messages[cid];
      const convIndex = this._msgIndexByConv.get(cid);
      if (!Array.isArray(list) || list.length === 0 || !convIndex) continue;

      let hasMatch = false;
      for (const id of idSet) {
        if (convIndex.byId.has(id) || convIndex.byCliMsgId.has(id)) {
          hasMatch = true;
          break;
        }
      }
      if (!hasMatch) continue;

      const lastBefore = list[list.length - 1];
      const removedLast = Boolean(
        lastBefore &&
          (idSet.has(String(lastBefore.id)) ||
            (lastBefore.cliMsgId && idSet.has(String(lastBefore.cliMsgId))))
      );

      const next = [];
      for (const m of list) {
        if (idSet.has(String(m.id)) || (m.cliMsgId && idSet.has(String(m.cliMsgId)))) {
          this._unindexMessage(cid, m);
        } else {
          next.push(m);
        }
      }
      if (next.length !== list.length) {
        this.state.messages[cid] = next;
        if (next.length === 0) {
          this._msgConvIdsByAccount.get(accountId)?.delete(cid);
        }
        if (removedLast) {
          this._refreshConvPreviewAfterRemoval(cid, next);
        }
        const pinned = this.state.pinnedMessages[cid];
        if (Array.isArray(pinned) && pinned.length > 0) {
          const filteredPinned = pinned.filter((p) => !idSet.has(String(p.id)));
          if (filteredPinned.length !== pinned.length) {
            if (filteredPinned.length === 0) delete this.state.pinnedMessages[cid];
            else this.state.pinnedMessages[cid] = filteredPinned;
          }
        }
        affected.push(cid);
      }
    }
    if (affected.length > 0) this.scheduleSave();
    return affected;
  }

  _normalizeMessage(msg, convId, convIndex, prev) {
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
    const replyTo = normalizeReplyTo(msg, convIndex) || prev?.replyTo || null;
    const replyToId =
      replyTo?.id || (msg.replyToId ? String(msg.replyToId) : prev?.replyToId || null);
    const isSelf =
      msg.preserveIsSelf && prev !== null && prev !== undefined
        ? Boolean(prev.isSelf)
        : Boolean(msg.isSelf);
    const entities = msg.isFullEdit
      ? toArray(msg.entities)
      : Array.isArray(msg.entities) && msg.entities.length > 0
        ? msg.entities
        : prev?.entities || [];
    const inlineButtons = msg.isFullEdit
      ? toArray(msg.inlineButtons)
      : Array.isArray(msg.inlineButtons) && msg.inlineButtons.length > 0
        ? msg.inlineButtons
        : prev?.inlineButtons || [];
    const keyboardButtons = msg.isFullEdit
      ? toArray(msg.keyboardButtons)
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
      text: msg.isFullEdit
        ? msg.text !== undefined
          ? msg.text
          : ""
        : msg.text
          ? msg.text
          : prev?.text || "",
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
      timestamp: toValidTimestamp(msg.timestamp, prev?.timestamp || Date.now()),
      replyToId,
      replyTo,
      reactions,
      status: msg.status || prev?.status || "delivered",
    };
  }

  _dedupPendingSelf(convId, list, convIndex, msg, incomingId, incomingTs) {
    if (!msg.isSelf || isTemporaryMessageId(incomingId) || !convIndex) return null;

    let dup = null;
    if (msg.cliMsgId) {
      const byCli = convIndex.byCliMsgId.get(String(msg.cliMsgId));
      if (byCli && byCli.isSelf && String(byCli.id) !== incomingId) {
        dup = byCli;
      }
    }

    if (!dup && convIndex.tempSelfIds.size > 0) {
      const trimmedText = String(msg.text || "").trim();
      for (const tempId of convIndex.tempSelfIds) {
        if (tempId === incomingId) continue;
        const cand = convIndex.byId.get(tempId);
        if (
          cand &&
          cand.isSelf &&
          String(cand.text || "").trim() === trimmedText &&
          Math.abs((cand.timestamp || 0) - incomingTs) < 25000
        ) {
          dup = cand;
          break;
        }
      }
    }

    if (!dup) return null;
    const removedId = String(dup.id);
    this._removeMessageObject(convId, list, dup);
    return removedId;
  }

  _updateExistingMessage(convId, list, prev, normalized) {
    const tsChanged = prev.timestamp !== normalized.timestamp;
    const prevPos = tsChanged ? findMessageSlot(list, prev) : -1;
    this._unindexMessage(convId, prev);
    Object.assign(prev, normalized);
    if (tsChanged && prevPos !== -1) {
      list.splice(prevPos, 1);
      const pos = upperBoundByTimestamp(list, prev.timestamp || 0);
      list.splice(pos, 0, prev);
    }
    this._indexMessage(convId, prev);
    return prev;
  }

  _syncReplyKeyboardOnConv(conv, normalized) {
    if (!conv || normalized.isSelf) return;
    const msgTs = toNonNegNumber(normalized.timestamp, 0);
    const prevTs = toNonNegNumber(conv.replyKeyboardUpdatedAt, 0);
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
    const convIndex = this._msgIndexByConv.get(convId);
    let replacedLocalId = null;

    const incomingId = String(msg.id);
    if (msg.replaceLocalId) {
      const localIdStr = String(msg.replaceLocalId);
      if (localIdStr !== incomingId && convIndex) {
        const localMsg = convIndex.byId.get(localIdStr);
        if (localMsg) {
          replacedLocalId = localIdStr;
          this._removeMessageObject(convId, list, localMsg);
        }
      }
    }

    const incomingTs = toValidTimestamp(msg.timestamp, Date.now());
    const dedupedId = this._dedupPendingSelf(convId, list, convIndex, msg, incomingId, incomingTs);
    if (dedupedId) replacedLocalId = replacedLocalId || dedupedId;

    const prev = convIndex ? convIndex.byId.get(incomingId) || null : null;
    const normalized = this._normalizeMessage(msg, convId, convIndex, prev);

    const isNew = !prev;
    let storedMsg;
    if (isNew) {
      this._insertMessageSorted(convId, list, normalized);
      storedMsg = normalized;
    } else {
      storedMsg = this._updateExistingMessage(convId, list, prev, normalized);
    }

    const existingConv = this.state.conversations[convId];
    const shouldUpdatePreview =
      !existingConv || storedMsg.timestamp >= (existingConv.lastMessageAt || 0);
    const nextUnread =
      incrementUnread && isNew && !storedMsg.isSelf
        ? (existingConv?.unreadCount || 0) + 1
        : existingConv?.unreadCount || 0;

    const previewText = formatMessagePreview(storedMsg.text, storedMsg.mediaType);
    const conv = this.upsertConversation({
      id: convId,
      accountId: storedMsg.accountId,
      platform: storedMsg.platform,
      peerId: storedMsg.peerId,
      threadType: existingConv?.threadType || msg.threadType || "user",
      title: existingConv?.title || msg.convTitle || storedMsg.senderName || storedMsg.peerId,
      lastMessageText: shouldUpdatePreview ? previewText : existingConv.lastMessageText,
      lastMessageAt: shouldUpdatePreview ? storedMsg.timestamp : existingConv.lastMessageAt,
      lastMessageSender: shouldUpdatePreview
        ? storedMsg.isSelf
          ? "Bạn"
          : storedMsg.senderName
        : existingConv.lastMessageSender,
      unreadCount: nextUnread,
    });
    this._syncReplyKeyboardOnConv(conv, storedMsg);

    this.scheduleSave();
    return { message: storedMsg, conversation: conv, isNew, replacedLocalId };
  }

  mergeHistoryMessage(msg, { schedule = true } = {}) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    const convIndex = this._msgIndexByConv.get(convId);
    const incomingId = String(msg.id);
    const incomingTs = toValidTimestamp(msg.timestamp, Date.now());
    this._dedupPendingSelf(convId, list, convIndex, msg, incomingId, incomingTs);

    const prev = convIndex ? convIndex.byId.get(incomingId) || null : null;
    const normalized = this._normalizeMessage(msg, convId, convIndex, prev);

    let storedMsg;
    if (!prev) {
      this._insertMessageSorted(convId, list, normalized);
      storedMsg = normalized;
    } else {
      storedMsg = this._updateExistingMessage(convId, list, prev, normalized);
    }

    const existingConv = this.state.conversations[convId];
    if (existingConv) {
      this._syncReplyKeyboardOnConv(existingConv, storedMsg);
      if (storedMsg.timestamp >= (existingConv.lastMessageAt || 0)) {
        const prevLastMessageAt = existingConv.lastMessageAt;
        const previewText = formatMessagePreview(storedMsg.text, storedMsg.mediaType);
        if (previewText) existingConv.lastMessageText = previewText;
        existingConv.lastMessageAt = storedMsg.timestamp;
        existingConv.lastMessageSender = storedMsg.isSelf ? "Bạn" : storedMsg.senderName;
        this._invalidateConvSortIfNeeded(existingConv, existingConv.pinned, prevLastMessageAt);
      }
    }
    if (schedule) this.scheduleSave();
    return storedMsg;
  }

  removeMessage(convId, msgId) {
    if (!msgId) return false;
    const list = this.state.messages[convId];
    const convIndex = this._msgIndexByConv.get(convId);
    if (!Array.isArray(list) || !convIndex) return false;
    const target = convIndex.byId.get(String(msgId));
    if (!target) return false;
    const wasLast = list.length > 0 && list[list.length - 1] === target;
    this._removeMessageObject(convId, list, target);
    if (wasLast) {
      this._refreshConvPreviewAfterRemoval(convId, list);
    }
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
      toArray(items).map((it) => ({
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
    this._rebuildLibraryIndex(accountId);
    this.scheduleSave();
    return lib;
  }

  setStickerSetStickers(accountId, setId, stickers) {
    const lib = this._ensureLibrary(accountId);
    const cache = lib.mediaUrlByKey;
    const key = String(setId);
    const prevList = lib.stickersBySet[key];
    const nextList = toArray(stickers).map((st) => ({
      ...st,
      mediaUrl: st.mediaUrl || cache[`sticker:${st.id}`] || "",
    }));
    lib.stickersBySet[key] = nextList;

    const accLibIdx = this._libraryIndex.get(accountId);
    if (accLibIdx) {
      this._removeLibraryIndexItems(accLibIdx, "sticker", prevList);
      this._addLibraryIndexItems(accLibIdx, "sticker", nextList);
    } else {
      this._rebuildLibraryIndex(accountId);
    }

    this.scheduleSave();
    return lib;
  }

  _pruneLibraryMediaCache(lib, accLibIdx) {
    const keys = Object.keys(lib.mediaUrlByKey);
    if (keys.length <= MAX_LIBRARY_MEDIA_CACHE) return;
    let excess = keys.length - MAX_LIBRARY_MEDIA_CACHE;
    // Prefer evicting keys no longer referenced by any active library item
    for (const k of keys) {
      if (excess <= 0) return;
      if (!accLibIdx || !accLibIdx.has(k)) {
        delete lib.mediaUrlByKey[k];
        excess -= 1;
      }
    }
    if (excess > 0) {
      for (const k of Object.keys(lib.mediaUrlByKey)) {
        if (excess <= 0) break;
        delete lib.mediaUrlByKey[k];
        excess -= 1;
      }
    }
  }

  setLibraryMediaUrl(accountId, targetKind, itemId, mediaUrl) {
    if (!targetKind || !itemId || !mediaUrl) return null;
    const lib = this._ensureLibrary(accountId);
    const cacheKey = `${targetKind}:${String(itemId)}`;
    const accLibIdx = this._libraryIndex.get(accountId) || this._rebuildLibraryIndex(accountId);
    const items = accLibIdx?.get(cacheKey);

    let changed = lib.mediaUrlByKey[cacheKey] !== mediaUrl;
    lib.mediaUrlByKey[cacheKey] = mediaUrl;
    const prop = targetKind === "set" ? "thumbUrl" : "mediaUrl";
    if (items) {
      for (const item of items) {
        if (item[prop] !== mediaUrl) {
          item[prop] = mediaUrl;
          changed = true;
        }
      }
    }

    if (changed) {
      this._pruneLibraryMediaCache(lib, accLibIdx);
      this.scheduleSave();
    }
    return lib;
  }
}
