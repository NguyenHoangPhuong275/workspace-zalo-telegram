import fs from "node:fs";
import path from "node:path";

const MAX_MESSAGES_PER_CONV = 400;
const MAX_QUICK_REPLIES = 100;
const MAX_PINNED_MESSAGES = 20;
const MAX_TAGS_PER_CONV = 8;
const MAX_LIBRARY_MEDIA_CACHE = 4000;
const SAVE_DEBOUNCE_MS = 1200;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const STATUS_RANK = Object.freeze({
  sending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  seen: 3,
});
const MEDIA_PLACEHOLDER_RE = /^\[(Ảnh|Video|GIF|Tệp|Sticker|Tin nhắn thoại|attachment)\]$/;
export const RECALLED_TEXT = "Tin nhắn đã được thu hồi";

export function canonicalEmoji(raw) {
  const s = String(raw || "").replace(/\uFE0F/g, "").trim();
  return s === "😂" ? "🤣" : s;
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
    readOutboxMaxId:
      src.readOutboxMaxId !== undefined && src.readOutboxMaxId !== null
        ? toNonNegNumber(src.readOutboxMaxId, 0)
        : undefined,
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

function reactionsEqual(a, b) {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    if (
      listA[i].emoji !== listB[i].emoji ||
      listA[i].count !== listB[i].count ||
      Boolean(listA[i].isSelf) !== Boolean(listB[i].isSelf)
    ) {
      return false;
    }
  }
  return true;
}

function jsonValueEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function messageFieldsEqual(prev, next) {
  for (const key of Object.keys(next)) {
    const pv = prev[key];
    const nv = next[key];
    if (pv === nv) continue;
    if (key === "reactions") {
      if (!reactionsEqual(pv, nv)) return false;
      continue;
    }
    if (typeof pv === "object" && typeof nv === "object" && pv !== null && nv !== null) {
      if (!jsonValueEqual(pv, nv)) return false;
      continue;
    }
    return false;
  }
  return true;
}

function isMediaPlaceholderText(text) {
  const s = String(text || "").trim();
  return !s || MEDIA_PLACEHOLDER_RE.test(s);
}

function resolveMessageStatus(
  incomingStatus,
  prevStatus,
  isSelf,
  isTemp,
  readOutboxMaxId,
  msgId,
  platform = ""
) {
  let next = incomingStatus || prevStatus || (isTemp ? "sending" : "delivered");
  if (isSelf && prevStatus && incomingStatus) {
    // v1.0.0 -> v1.1.0 upgrade: legacy Telegram outgoing messages were stored as "delivered",
    // whereas Telegram only uses sending / sent / read. Allow authoritative "sent" to replace
    // legacy "delivered" on Telegram without ever regressing "read" or "seen".
    const allowLegacyTelegramDeliveredToSent =
      platform === "telegram" && prevStatus === "delivered" && incomingStatus === "sent";
    if (!allowLegacyTelegramDeliveredToSent) {
      const prevRank = STATUS_RANK[prevStatus] ?? -1;
      const nextRank = STATUS_RANK[incomingStatus] ?? -1;
      if (prevRank > nextRank) {
        next = prevStatus;
      }
    }
  }
  if (isSelf && !isTemp && readOutboxMaxId > 0) {
    const numId = Number(msgId);
    if (Number.isFinite(numId) && numId > 0 && numId <= readOutboxMaxId && next !== "seen") {
      next = "read";
    }
  }
  return next;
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
    this._actorReactionsByMsg = new Map(); // `${convId}:${msgId}` -> Map<actorKey, canonicalEmoji>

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
    this._actorReactionsByMsg.clear();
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

    if (msg.isSelf && msg.status !== "seen" && msg.status !== "read") {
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
    this._actorReactionsByMsg.delete(`${convId}:${idStr}`);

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
    const prevSyncAt = acc.lastSyncAt || 0;
    acc.status = status;
    acc.error = error;
    let syncAdvanced = false;
    if (status === "online") {
      const now = Date.now();
      acc.lastSyncAt = now;
      syncAdvanced = now - prevSyncAt > 30_000;
    }
    if (changed || syncAdvanced) {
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
      cloudPeerId: acc.cloudPeerId || "",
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
    for (const key of [...this._actorReactionsByMsg.keys()]) {
      if (key.startsWith(prefix)) this._actorReactionsByMsg.delete(key);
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
      readOutboxMaxId: Math.max(
        toNonNegNumber(conv.readOutboxMaxId, 0),
        toNonNegNumber(existing?.readOutboxMaxId, 0)
      ),
      tags: Array.isArray(conv.tags) ? conv.tags : existing?.tags || [],
    };

    if (existing) {
      const prevReadOutboxMaxId = toNonNegNumber(existing.readOutboxMaxId, 0);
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
      if (
        existing.readOutboxMaxId > prevReadOutboxMaxId &&
        this._unseenSelfByConv.get(convId)?.size > 0
      ) {
        this.markOutgoingReadUpTo(convId, existing.readOutboxMaxId);
      }
      if (changed) this.scheduleSave();
      return existing;
    }

    this.state.conversations[convId] = merged;
    this._indexConversationAdd(merged);
    this._sortedConvsCache = null;
    if (merged.readOutboxMaxId > 0 && this._unseenSelfByConv.get(convId)?.size > 0) {
      this.markOutgoingReadUpTo(convId, merged.readOutboxMaxId);
    }
    this.scheduleSave();
    return merged;
  }

  getConversation(convId) {
    return this.state.conversations[convId] || null;
  }

  removeEmptyConversation(convId) {
    const existing = this.state.conversations[convId];
    if (!existing) return false;
    if ((this.state.messages[convId] || []).length > 0) return false;
    delete this.state.conversations[convId];
    delete this.state.messages[convId];
    this._sortedConvsCache = null;
    const convIds = this._convIdsByAccount.get(existing.accountId);
    if (convIds && convIds.delete(convId)) {
      const stats = this._ensureAccountStats(existing.accountId);
      stats.conversationCount = Math.max(0, stats.conversationCount - 1);
      stats.unreadTotal = Math.max(0, stats.unreadTotal - convUnreadContribution(existing));
    }
    this.scheduleSave();
    return true;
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
    if (shallowStringArrayEqual(conv.tags, clean)) return conv;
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
    if (conv.isBot === true && jsonValueEqual(conv.botInfo, botInfo)) return conv;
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
    const next = Array.isArray(folders) ? folders : [];
    if (jsonValueEqual(this.state.folders[accountId], next)) {
      return this.state.folders[accountId] || next;
    }
    this.state.folders[accountId] = next;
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
    const prev = this.state.pinnedMessages[convId];
    if (clean.length === 0) {
      if (!prev || prev.length === 0) return clean;
      delete this.state.pinnedMessages[convId];
    } else {
      if (jsonValueEqual(prev, clean)) return clean;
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
    const prev = this.listQuickReplies();
    const next = prev.filter((q) => String(q.id) !== sid);
    if (next.length === prev.length) return prev;
    this.state.quickReplies = next;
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

  getMessage(convId, msgId, cliMsgId = "") {
    return this._findMessage(convId, msgId, cliMsgId);
  }

  setMessageMediaUrl(convId, msgId, mediaUrl) {
    if (!convId || !msgId || !mediaUrl) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId);
    if (!target || target.mediaUrl === mediaUrl) return null;
    const hadDifferentUrl = Boolean(target.mediaUrl && target.mediaUrl !== mediaUrl);
    target.mediaUrl = mediaUrl;
    if (hadDifferentUrl && target.fullMediaUrl && target.fullMediaUrl !== mediaUrl) {
      target.fullMediaUrl = null;
    }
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
    const next = normalizeReactions(rawReactions);
    this._actorReactionsByMsg.delete(`${convId}:${String(target.id)}`);
    if (reactionsEqual(target.reactions, next)) return null;
    target.reactions = next;
    this.scheduleSave();
    return list;
  }

  applyActorReaction(
    convId,
    msgId,
    { emoji = "", isSelf = true, cliMsgId = "", actorId = "", remove = false, singleSelfMode = true } = {}
  ) {
    if (!convId || (!msgId && !cliMsgId)) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId, cliMsgId);
    if (!target || target.recalled) return null;

    const prevSnapshot = Array.isArray(target.reactions)
      ? target.reactions.map((r) => ({ ...r }))
      : [];
    const reactions = prevSnapshot.map((r) => ({ ...r }));
    const canon = remove ? "" : canonicalEmoji(emoji);
    const msgKey = `${convId}:${String(target.id)}`;
    let actorMap = this._actorReactionsByMsg.get(msgKey);
    if (!actorMap) {
      actorMap = new Map();
      this._actorReactionsByMsg.set(msgKey, actorMap);
    }
    const actorKey = actorId ? String(actorId) : isSelf ? "__self__" : "__peer__";
    let prevEmoji = actorMap.get(actorKey) || "";
    if (!prevEmoji && isSelf) {
      const existingSelf = reactions.find((r) => r.isSelf);
      if (existingSelf) prevEmoji = canonicalEmoji(existingSelf.emoji);
    }

    const decrementEntry = (targetEmoji, clearSelfFlag) => {
      const idx = reactions.findIndex((r) => canonicalEmoji(r.emoji) === targetEmoji);
      if (idx === -1) return;
      const entry = reactions[idx];
      if (clearSelfFlag) {
        if (!entry.isSelf) return;
        entry.isSelf = false;
        entry.count -= 1;
      } else {
        const minCount = entry.isSelf ? 1 : 0;
        if (entry.count > minCount) entry.count -= 1;
      }
      if (entry.count <= 0) reactions.splice(idx, 1);
    };

    if (!canon) {
      if (isSelf) {
        for (let i = reactions.length - 1; i >= 0; i--) {
          if (reactions[i].isSelf) {
            reactions[i].count -= 1;
            reactions[i].isSelf = false;
            if (reactions[i].count <= 0) reactions.splice(i, 1);
          }
        }
        actorMap.delete(actorKey);
      } else if (prevEmoji) {
        decrementEntry(prevEmoji, false);
        actorMap.delete(actorKey);
      } else {
        // Fallback after restart when prior peer emoji wasn't tracked in memory:
        // only decrement a peer-only reaction if unambiguous; never touch self reactions.
        const peerCandidates = reactions.filter((r) => r.count > (r.isSelf ? 1 : 0));
        if (peerCandidates.length === 1) {
          decrementEntry(canonicalEmoji(peerCandidates[0].emoji), false);
        }
      }
    } else {
      const hasMatchingSelf =
        isSelf && reactions.some((r) => canonicalEmoji(r.emoji) === canon && r.isSelf);
      if (prevEmoji === canon && (!isSelf || hasMatchingSelf)) {
        actorMap.set(actorKey, canon);
        return { messages: list, message: target, previousReactions: prevSnapshot, changed: false };
      }

      if (prevEmoji && prevEmoji !== canon) {
        decrementEntry(prevEmoji, isSelf);
      }
      if (isSelf && singleSelfMode) {
        for (let i = reactions.length - 1; i >= 0; i--) {
          if (reactions[i].isSelf && canonicalEmoji(reactions[i].emoji) !== canon) {
            reactions[i].count -= 1;
            reactions[i].isSelf = false;
            if (reactions[i].count <= 0) reactions.splice(i, 1);
          }
        }
      }

      const existing = reactions.find((r) => canonicalEmoji(r.emoji) === canon);
      if (existing) {
        if (isSelf) {
          if (!existing.isSelf) {
            existing.count += 1;
            existing.isSelf = true;
          }
        } else {
          existing.count += 1;
        }
      } else {
        reactions.push({ emoji: canon, count: 1, isSelf: Boolean(isSelf) });
      }
      actorMap.set(actorKey, canon);
    }

    if (actorMap.size === 0) this._actorReactionsByMsg.delete(msgKey);
    const changed = !reactionsEqual(prevSnapshot, reactions);
    if (changed) {
      target.reactions = reactions;
      this.scheduleSave();
    }
    return { messages: list, message: target, previousReactions: prevSnapshot, changed };
  }

  toggleReaction(convId, msgId, emoji, isSelf = true, cliMsgId = "", singleSelfMode = false) {
    if (!convId || (!msgId && !cliMsgId)) return null;
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const target = this._findMessage(convId, msgId, cliMsgId);
    if (!target || target.recalled) return null;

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
      return { messages: list, message: target, previousReactions: prevSnapshot };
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
    return { messages: list, message: target, previousReactions: prevSnapshot };
  }

  markOutgoingReadUpTo(convId, readOutboxMaxId) {
    const maxId = toNonNegNumber(readOutboxMaxId, 0);
    if (!convId || maxId <= 0) return null;
    const conv = this.state.conversations[convId];
    let convUpdated = false;
    if (conv && maxId > toNonNegNumber(conv.readOutboxMaxId, 0)) {
      conv.readOutboxMaxId = maxId;
      convUpdated = true;
    }
    const list = this.state.messages[convId];
    const unseen = this._unseenSelfByConv.get(convId);
    const updatedIds = [];
    if (Array.isArray(list) && unseen && unseen.size > 0) {
      for (const m of [...unseen]) {
        if (!m.isSelf || isTemporaryMessageId(m.id)) continue;
        const numId = Number(m.id);
        if (Number.isFinite(numId) && numId > 0 && numId <= maxId) {
          if (m.status !== "read" && m.status !== "seen") {
            m.status = "read";
            updatedIds.push(String(m.id));
          }
          unseen.delete(m);
        }
      }
      if (unseen.size === 0) this._unseenSelfByConv.delete(convId);
    }
    if (updatedIds.length > 0 || convUpdated) {
      this.scheduleSave();
    }
    if (updatedIds.length === 0) return null;
    return { messages: list, updatedIds };
  }

  markOutgoingSeenWithIds(convId, upToMsgId = null) {
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const unseen = this._unseenSelfByConv.get(convId);
    if (!unseen || unseen.size === 0) return null;

    let cutoffTs = Infinity;
    if (upToMsgId) {
      const cutoffMsg = this._findMessage(convId, upToMsgId, upToMsgId);
      if (cutoffMsg && Number.isFinite(cutoffMsg.timestamp)) {
        cutoffTs = cutoffMsg.timestamp;
      }
    }

    const updatedIds = [];
    for (const m of [...unseen]) {
      if (!m.isSelf || isTemporaryMessageId(m.id) || m.status === "sending") continue;
      if ((m.timestamp || 0) <= cutoffTs) {
        if (m.status !== "seen" && m.status !== "read") {
          m.status = "seen";
          updatedIds.push(String(m.id));
        }
        unseen.delete(m);
      }
    }
    if (unseen.size === 0) this._unseenSelfByConv.delete(convId);
    if (updatedIds.length === 0) return null;
    this.scheduleSave();
    return { messages: list, updatedIds };
  }

  markOutgoingSeen(convId, upToMsgId = null) {
    const res = this.markOutgoingSeenWithIds(convId, upToMsgId);
    return res ? res.messages : null;
  }

  markOutgoingDelivered(convId, msgIds = []) {
    const list = this.state.messages[convId];
    if (!Array.isArray(list)) return null;
    const unseen = this._unseenSelfByConv.get(convId);
    if (!unseen || unseen.size === 0) return null;

    const idSet = new Set(toArray(msgIds).map(String).filter(Boolean));
    const updatedIds = [];
    for (const m of unseen) {
      if (!m.isSelf || isTemporaryMessageId(m.id) || m.status !== "sent") continue;
      if (
        idSet.size === 0 ||
        idSet.has(String(m.id)) ||
        (m.cliMsgId && idSet.has(String(m.cliMsgId)))
      ) {
        m.status = "delivered";
        updatedIds.push(String(m.id));
      }
    }
    if (updatedIds.length === 0) return null;
    this.scheduleSave();
    return { messages: list, updatedIds };
  }

  recallMessages(accountId, peerId, msgIds) {
    const idSet = new Set(toArray(msgIds).map(String).filter((s) => s && s !== "0"));
    if (idSet.size === 0) return [];
    const results = [];

    const candidates = peerId
      ? [this.makeConvId(accountId, peerId)]
      : [...(this._msgConvIdsByAccount.get(accountId) || [])];

    for (const cid of candidates) {
      const list = this.state.messages[cid];
      const convIndex = this._msgIndexByConv.get(cid);
      if (!Array.isArray(list) || list.length === 0 || !convIndex) continue;

      const matched = new Set();
      for (const id of idSet) {
        const byId = convIndex.byId.get(id);
        if (byId) matched.add(byId);
        const byCli = convIndex.byCliMsgId.get(id);
        if (byCli) matched.add(byCli);
      }
      if (matched.size === 0) continue;

      const recalledMessages = [];
      const recalledRefIds = new Set();
      for (const m of matched) {
        recalledRefIds.add(String(m.id));
        if (m.cliMsgId) recalledRefIds.add(String(m.cliMsgId));
        const alreadyClean =
          Boolean(m.recalled) &&
          m.text === RECALLED_TEXT &&
          !m.mediaType &&
          !m.mediaUrl &&
          !m.fullMediaUrl &&
          (!Array.isArray(m.reactions) || m.reactions.length === 0);
        if (alreadyClean) continue;

        m.recalled = true;
        m.text = RECALLED_TEXT;
        m.mediaType = null;
        m.mediaUrl = null;
        m.fullMediaUrl = null;
        m.reactions = [];
        m.entities = [];
        m.inlineButtons = [];
        m.isEdited = false;
        this._actorReactionsByMsg.delete(`${cid}:${String(m.id)}`);
        recalledMessages.push(m);
      }

      const quoteUpdatedMessages = [];
      if (recalledRefIds.size > 0) {
        for (const other of list) {
          if (other.recalled) continue;
          const refId = String(other.replyTo?.id || other.replyToId || "");
          if (refId && recalledRefIds.has(refId)) {
            if ((other.replyTo?.text || "") !== RECALLED_TEXT) {
              other.replyTo = {
                id: other.replyTo?.id || refId,
                senderName: other.replyTo?.senderName || "",
                text: RECALLED_TEXT,
              };
              quoteUpdatedMessages.push(other);
            }
          }
        }
      }

      let convPreviewChanged = false;
      const conv = this.state.conversations[cid];
      const lastMsg = list[list.length - 1];
      if (conv && lastMsg && matched.has(lastMsg) && conv.lastMessageText !== RECALLED_TEXT) {
        conv.lastMessageText = RECALLED_TEXT;
        convPreviewChanged = true;
      }

      let pinnedChanged = false;
      const pinned = this.state.pinnedMessages[cid];
      if (Array.isArray(pinned) && pinned.length > 0) {
        const filteredPinned = pinned.filter((p) => !recalledRefIds.has(String(p.id)));
        if (filteredPinned.length !== pinned.length) {
          if (filteredPinned.length === 0) delete this.state.pinnedMessages[cid];
          else this.state.pinnedMessages[cid] = filteredPinned;
          pinnedChanged = true;
        }
      }

      if (
        recalledMessages.length > 0 ||
        quoteUpdatedMessages.length > 0 ||
        convPreviewChanged ||
        pinnedChanged
      ) {
        results.push({
          convId: cid,
          recalledMessages,
          quoteUpdatedMessages,
          convPreviewChanged,
          pinnedChanged,
        });
      }
    }

    if (results.length > 0) this.scheduleSave();
    return results;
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
    const idStr = String(msg.id);
    const isTemp = isTemporaryMessageId(idStr);
    const recalled = Boolean(msg.recalled || prev?.recalled);
    const senderAvatar = msg.senderAvatar || prev?.senderAvatar || "";
    const clearMedia = recalled || Boolean(msg.clearMedia);
    const mediaSwapped = Boolean(
      !clearMedia && msg.mediaUrl && prev?.mediaUrl && msg.mediaUrl !== prev.mediaUrl
    );
    const mediaType = clearMedia ? null : msg.mediaType || prev?.mediaType || null;
    const mediaUrl = clearMedia ? null : msg.mediaUrl || prev?.mediaUrl || null;
    const fullMediaUrl = clearMedia
      ? null
      : msg.fullMediaUrl || (mediaSwapped ? null : prev?.fullMediaUrl || null);
    const reactions = recalled
      ? []
      : Array.isArray(msg.reactions) && (msg.reactions.length > 0 || msg.replaceReactions)
        ? normalizeReactions(msg.reactions)
        : prev?.reactions || [];

    const incomingReply = normalizeReplyTo(msg, convIndex);
    let replyTo = incomingReply || prev?.replyTo || null;
    if (incomingReply && prev?.replyTo && incomingReply.id === prev.replyTo.id) {
      replyTo = {
        id: incomingReply.id,
        senderName: incomingReply.senderName || prev.replyTo.senderName || "",
        text: incomingReply.text || prev.replyTo.text || "",
      };
    }
    const replyToId =
      replyTo?.id || (msg.replyToId ? String(msg.replyToId) : prev?.replyToId || null);

    const isSelf =
      msg.preserveIsSelf && prev !== null && prev !== undefined
        ? Boolean(prev.isSelf)
        : Boolean(msg.isSelf);

    const entities = recalled
      ? []
      : msg.isFullEdit
        ? Array.isArray(msg.entities)
          ? msg.entities
          : prev?.entities || []
        : Array.isArray(msg.entities) && msg.entities.length > 0
          ? msg.entities
          : prev?.entities || [];

    const incomingInline =
      msg.inlineButtons !== undefined ? msg.inlineButtons : msg.inlineKeyboard;
    const inlineButtons = recalled
      ? []
      : msg.inlineButtonsUpdated
        ? Array.isArray(incomingInline)
          ? incomingInline
          : []
        : msg.isFullEdit
          ? Array.isArray(incomingInline)
            ? incomingInline
            : prev?.inlineButtons || []
          : Array.isArray(incomingInline) && incomingInline.length > 0
            ? incomingInline
            : prev?.inlineButtons || [];

    const keyboardButtons = msg.isFullEdit
      ? Array.isArray(msg.keyboardButtons)
        ? msg.keyboardButtons
        : prev?.keyboardButtons || []
      : Array.isArray(msg.keyboardButtons) && msg.keyboardButtons.length > 0
        ? msg.keyboardButtons
        : prev?.keyboardButtons || [];

    const rawSingleUse =
      msg.isKeyboardSingleUse !== undefined && msg.isKeyboardSingleUse !== null
        ? msg.isKeyboardSingleUse
        : msg.oneTime;
    const rawSelective =
      msg.isKeyboardSelective !== undefined && msg.isKeyboardSelective !== null
        ? msg.isKeyboardSelective
        : msg.selective;

    const convReadOutboxMaxId = toNonNegNumber(
      this.state.conversations[convId]?.readOutboxMaxId,
      0
    );
    const platform = msg.platform ?? prev?.platform ?? "";
    const status = resolveMessageStatus(
      msg.status,
      prev?.status,
      isSelf,
      isTemp,
      convReadOutboxMaxId,
      idStr,
      platform
    );

    const text = recalled
      ? RECALLED_TEXT
      : msg.isFullEdit
        ? msg.text !== undefined && msg.text !== null
          ? String(msg.text)
          : prev?.text || ""
        : msg.text
          ? String(msg.text)
          : prev?.text || "";

    return {
      id: idStr,
      cliMsgId: msg.cliMsgId ? String(msg.cliMsgId) : prev?.cliMsgId || "",
      convId,
      accountId: msg.accountId ?? prev?.accountId,
      platform: msg.platform ?? prev?.platform,
      peerId: String(msg.peerId ?? prev?.peerId ?? ""),
      senderId: String(msg.senderId || prev?.senderId || ""),
      senderName: isSelf ? "Bạn" : msg.senderName || prev?.senderName || "",
      senderAvatar,
      isSelf,
      isEdited: recalled ? false : Boolean(msg.isEdited || msg.edited || prev?.isEdited),
      recalled,
      text,
      entities,
      mediaType,
      mediaUrl,
      fullMediaUrl,
      inlineButtons,
      keyboardButtons,
      keyboardPlaceholder:
        msg.keyboardPlaceholder !== undefined && msg.keyboardPlaceholder !== null
          ? String(msg.keyboardPlaceholder)
          : prev?.keyboardPlaceholder || "",
      isKeyboardSingleUse:
        rawSingleUse !== undefined && rawSingleUse !== null
          ? Boolean(rawSingleUse)
          : Boolean(prev?.isKeyboardSingleUse),
      isKeyboardSelective:
        rawSelective !== undefined && rawSelective !== null
          ? Boolean(rawSelective)
          : Boolean(prev?.isKeyboardSelective),
      shouldHideKeyboardButtons:
        msg.shouldHideKeyboardButtons !== undefined && msg.shouldHideKeyboardButtons !== null
          ? Boolean(msg.shouldHideKeyboardButtons)
          : Boolean(prev?.shouldHideKeyboardButtons),
      timestamp: toValidTimestamp(msg.timestamp, prev?.timestamp || Date.now()),
      replyToId,
      replyTo,
      reactions,
      status,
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
      const incomingMedia = msg.mediaType || null;
      for (const tempId of convIndex.tempSelfIds) {
        if (tempId === incomingId) continue;
        const cand = convIndex.byId.get(tempId);
        if (!cand || !cand.isSelf) continue;
        if (Math.abs((cand.timestamp || 0) - incomingTs) >= 30000) continue;

        const candText = String(cand.text || "").trim();
        const candMedia = cand.mediaType || null;
        const exactTextMatch =
          candText === trimmedText && (!candMedia || candMedia === incomingMedia);
        const mediaMatch =
          Boolean(candMedia) &&
          candMedia === incomingMedia &&
          (candText === trimmedText ||
            isMediaPlaceholderText(candText) ||
            isMediaPlaceholderText(trimmedText) ||
            (candMedia === "Tệp" &&
              Boolean(candText) &&
              Boolean(trimmedText) &&
              (candText.includes(trimmedText) || trimmedText.includes(candText))));

        if (exactTextMatch || mediaMatch) {
          dup = cand;
          break;
        }
      }
    }

    if (!dup) return null;
    const removedId = String(dup.id);
    this._removeMessageObject(convId, list, dup);
    return { id: removedId, message: dup };
  }

  _updateExistingMessage(convId, list, prev, normalized) {
    if (messageFieldsEqual(prev, normalized)) {
      return { message: prev, changed: false };
    }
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
    return { message: prev, changed: true };
  }

  _syncReplyKeyboardOnConv(conv, normalized) {
    if (!conv || normalized.isSelf) return false;
    const msgTs = toNonNegNumber(normalized.timestamp, 0);
    const prevTs = toNonNegNumber(conv.replyKeyboardUpdatedAt, 0);
    if (msgTs < prevTs) return false;
    if (normalized.shouldHideKeyboardButtons) {
      const changed = conv.activeReplyKeyboard !== null || conv.replyKeyboardUpdatedAt !== msgTs;
      conv.activeReplyKeyboard = null;
      conv.replyKeyboardUpdatedAt = msgTs;
      return changed;
    }
    if (Array.isArray(normalized.keyboardButtons) && normalized.keyboardButtons.length > 0) {
      const nextKb = {
        rows: normalized.keyboardButtons,
        placeholder: normalized.keyboardPlaceholder || "",
        singleUse: Boolean(normalized.isKeyboardSingleUse),
        oneTime: Boolean(normalized.isKeyboardSingleUse),
        selective: Boolean(normalized.isKeyboardSelective),
        sourceMsgId: String(normalized.id),
      };
      const changed =
        !jsonValueEqual(conv.activeReplyKeyboard, nextKb) || conv.replyKeyboardUpdatedAt !== msgTs;
      conv.activeReplyKeyboard = nextKb;
      conv.replyKeyboardUpdatedAt = msgTs;
      return changed;
    }
    return false;
  }

  appendMessage(msg, { incrementUnread = false, clearUnreadOnSelf = false } = {}) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    const convIndex = this._msgIndexByConv.get(convId);
    let replacedLocalId = null;
    let replacedLocalMsg = null;

    const incomingId = String(msg.id);
    if (msg.replaceLocalId) {
      const localIdStr = String(msg.replaceLocalId);
      if (localIdStr !== incomingId && convIndex) {
        const localMsg = convIndex.byId.get(localIdStr);
        if (localMsg) {
          replacedLocalId = localIdStr;
          replacedLocalMsg = localMsg;
          this._removeMessageObject(convId, list, localMsg);
        }
      }
    }

    const incomingTs = toValidTimestamp(msg.timestamp, Date.now());
    const deduped = this._dedupPendingSelf(convId, list, convIndex, msg, incomingId, incomingTs);
    if (deduped) {
      if (!replacedLocalId) replacedLocalId = deduped.id;
      if (!replacedLocalMsg) replacedLocalMsg = deduped.message;
    }

    const prev = convIndex ? convIndex.byId.get(incomingId) || null : null;
    const mergeBase = prev || replacedLocalMsg;
    const normalized = this._normalizeMessage(msg, convId, convIndex, mergeBase);

    const isNew = !prev;
    let storedMsg;
    let changed = true;
    if (isNew) {
      this._insertMessageSorted(convId, list, normalized);
      storedMsg = normalized;
    } else {
      const res = this._updateExistingMessage(convId, list, prev, normalized);
      storedMsg = res.message;
      changed = res.changed;
    }

    const existingConv = this.state.conversations[convId];
    const shouldUpdatePreview =
      !existingConv || storedMsg.timestamp >= (existingConv.lastMessageAt || 0);
    let nextUnread = existingConv?.unreadCount || 0;
    if (incrementUnread && isNew && !storedMsg.isSelf) {
      nextUnread = (existingConv?.unreadCount || 0) + 1;
    } else if (clearUnreadOnSelf && storedMsg.isSelf && nextUnread > 0 && shouldUpdatePreview) {
      nextUnread = 0;
    }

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
    const kbChanged = this._syncReplyKeyboardOnConv(conv, storedMsg);

    if (isNew || changed || replacedLocalId || kbChanged) {
      this.scheduleSave();
    }
    return { message: storedMsg, conversation: conv, isNew, changed, replacedLocalId };
  }

  mergeHistoryMessage(msg, { schedule = true } = {}) {
    const convId = msg.convId || this.makeConvId(msg.accountId, msg.peerId);
    const list = this.state.messages[convId] || [];
    const convIndex = this._msgIndexByConv.get(convId);
    const incomingId = String(msg.id);
    const incomingTs = toValidTimestamp(msg.timestamp, Date.now());
    const deduped = this._dedupPendingSelf(convId, list, convIndex, msg, incomingId, incomingTs);

    const prev = convIndex ? convIndex.byId.get(incomingId) || null : null;
    const normalized = this._normalizeMessage(msg, convId, convIndex, prev || deduped?.message || null);

    let storedMsg;
    let changed = true;
    if (!prev) {
      this._insertMessageSorted(convId, list, normalized);
      storedMsg = normalized;
    } else {
      const res = this._updateExistingMessage(convId, list, prev, normalized);
      storedMsg = res.message;
      changed = res.changed;
    }

    const existingConv = this.state.conversations[convId];
    let convChanged = false;
    if (existingConv) {
      if (this._syncReplyKeyboardOnConv(existingConv, storedMsg)) convChanged = true;
      if (storedMsg.timestamp >= (existingConv.lastMessageAt || 0)) {
        const prevLastMessageAt = existingConv.lastMessageAt;
        const previewText = formatMessagePreview(storedMsg.text, storedMsg.mediaType);
        const nextSender = storedMsg.isSelf ? "Bạn" : storedMsg.senderName;
        if (previewText && existingConv.lastMessageText !== previewText) {
          existingConv.lastMessageText = previewText;
          convChanged = true;
        }
        if (existingConv.lastMessageAt !== storedMsg.timestamp) {
          existingConv.lastMessageAt = storedMsg.timestamp;
          convChanged = true;
        }
        if (existingConv.lastMessageSender !== nextSender) {
          existingConv.lastMessageSender = nextSender;
          convChanged = true;
        }
        this._invalidateConvSortIfNeeded(existingConv, existingConv.pinned, prevLastMessageAt);
      }
    }
    if (schedule && (!prev || changed || deduped || convChanged)) this.scheduleSave();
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
