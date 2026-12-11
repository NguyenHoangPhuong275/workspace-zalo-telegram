(function () {
  if (location.hostname !== 'web.telegram.org') return;

  const __CFG = window.__ZT_BRIDGE_CFG__ || null;
  const ACCOUNT_ID = (__CFG && __CFG.accountId) || '__ACCOUNT_ID__';
  const DEBUG_ENABLED = __CFG ? Boolean(__CFG.debug) : Boolean(__DEBUG_ENABLED__);
  const origPost = Worker.prototype.postMessage;

  const LIMITS = {
    USERS: 6000,
    CHATS: 3000,
    NOTIFY: 3000,
    AVATAR_URLS: 4000,
    AVATAR_ATTEMPTED: 6000,
    MEDIA_ATTEMPTED: 4000,
    LIB_ATTEMPTED: 2000,
    STICKERS: 160,
    GIFS: 80,
    RAW_MSGS: 800,
    FULL_MEDIA_URLS: 800,
    FULL_MEDIA_UPLOADED: 500,
    FULL_MEDIA_FAILED: 1000,
    BOT_INFO: 500,
    TYPING_TRACK: 200,
    DEFERRED_AVATARS: 200,
    RPC_BATCH: 24,
    INLINE_MEDIA_BYTES: 12 * 1024 * 1024,
    FULL_MEDIA_BYTES: 16 * 1024 * 1024,
    LIB_MEDIA_BYTES: 8 * 1024 * 1024,
  };

  const SAFE_ACCOUNT_ID = safeKeyPart(ACCOUNT_ID);
  const scheduleMicrotask =
    typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => Promise.resolve().then(fn);

  const usersById = new Map();
  const chatsById = new Map();
  const notifyById = new Map();
  const avatarUrlById = new Map();
  const stickersById = new Map();
  const gifsById = new Map();
  const rawMessagesByKey = new Map();
  const mediaFetchUrlByMsgKey = new Map();
  const uploadedMediaUrlBySrcKey = new Map();
  const swappedMediaMsgKeys = new Set();
  const fullMediaUrlByMsgKey = new Map();
  const fullMediaUploadedByKey = new Map();
  const fullMediaInFlight = new Set();
  const fullMediaPermanentFail = new Set();
  const readOutboxMaxIdByChat = new Map();
  const botInfoFetched = new Set();
  const botInfoInFlight = new Set();
  const historyFetchInFlight = new Map();
  const pendingCallbackMsgKeys = new Map();
  const recentSendFailByPeer = new Map();
  const lastTypingSenderByChat = new Map();
  const deferredAvatarIds = new Set();
  const pendingCalls = new Map();
  const workerWaiters = [];
  const apiReadyWaiters = [];

  let outboundBatch = [];
  let outboundBatchWorker = null;
  let outboundBatchScheduled = false;
  let avatarCachePromise = null;

  let libraryLoaded = false;
  let libraryLoading = false;
  let libraryLoadTimer = null;
  let startupSyncTimer = null;
  let workerRef = null;
  let workerApiReady = false;
  let apiFullyReady = false;
  let selfUserId = '';
  let callSeq = 0;
  let initialWorkerSynced = false;
  let syncInFlight = false;
  let syncInFlightPromise = null;
  let fullSyncInFlight = false;
  let fullSyncDone = false;
  let lastSyncMs = 0;
  let isSessionAuthenticated = false;
  let desiredOnlineState = true;
  let lastOnlineSentMs = 0;
  let lastOnlineSentValue = null;
  let qrPollTimer = null;
  let lastQrDataUrl = '';
  let dbgUpdateCount = 0;

  /* ── Bounded Cache & Core Utilities ───────────────────────────────────── */

  function setBoundedMap(map, key, val, maxSize, protectedKey) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size <= maxSize) return;
    let guard = map.size;
    while (map.size > maxSize && guard-- > 0) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      if (protectedKey && oldestKey === protectedKey) {
        const keepVal = map.get(oldestKey);
        map.delete(oldestKey);
        map.set(oldestKey, keepVal);
        continue;
      }
      map.delete(oldestKey);
    }
  }

  function addBoundedSet(set, key, maxSize) {
    if (set.has(key)) set.delete(key);
    set.add(key);
    while (set.size > maxSize) {
      const oldestKey = set.keys().next().value;
      if (oldestKey === undefined) break;
      set.delete(oldestKey);
    }
  }

  function errorText(err, fallback) {
    if (typeof err === 'string') return err || String(fallback || '');
    if (err && typeof err === 'object') {
      const msg = err.message || err.error_message || err.error || err.msg || err.description;
      if (typeof msg === 'string' && msg) return msg;
      try {
        const serialized = JSON.stringify(err);
        if (serialized && serialized !== '{}') return serialized;
      } catch (_) {}
      return String(fallback || '');
    }
    return err !== undefined && err !== null ? String(err) : String(fallback || '');
  }

  function parseTelegramMsgId(raw) {
    if (raw === undefined || raw === null) return 0;
    const s = String(raw).trim();
    if (!s || s.includes('.')) return 0;
    const n = Number(s);
    return Number.isInteger(n) && n > 0 ? n : 0;
  }

  const PERMANENT_MEDIA_ERR_RE =
    /(LOCATION_INVALID|FILE_ID_INVALID|MEDIA_EMPTY|MSG_ID_INVALID|MESSAGE_ID_INVALID|CHANNEL_INVALID|PEER_ID_INVALID|WEBPAGE_MEDIA_EMPTY)/i;

  function isPermanentMediaError(err) {
    return PERMANENT_MEDIA_ERR_RE.test(errorText(err, ''));
  }

  function humanizeTelegramError(err, fallback) {
    const raw = errorText(err, '');
    if (!raw) return String(fallback || 'Đã xảy ra lỗi Telegram.');
    if (/CHAT_WRITE_FORBIDDEN|CHAT_RESTRICTED|CHANNEL_PUBLIC_GROUP_NA/i.test(raw)) {
      return 'Bạn không có quyền gửi tin nhắn vào hội thoại này.';
    }
    if (/USER_IS_BLOCKED|YOU_BLOCKED_USER/i.test(raw)) {
      return 'Không thể gửi tin vì cuộc trò chuyện đang bị chặn.';
    }
    if (/PEER_FLOOD/i.test(raw)) {
      return 'Telegram đang tạm giới hạn gửi tin nhắn cho tài khoản lạ.';
    }
    if (/SLOWMODE_WAIT/i.test(raw)) {
      return 'Nhóm đang bật chế độ gửi chậm, vui lòng thử lại sau giây lát.';
    }
    if (/FLOOD_WAIT/i.test(raw)) {
      return 'Thao tác quá nhanh, vui lòng thử lại sau vài giây.';
    }
    if (/MESSAGE_TOO_LONG/i.test(raw)) {
      return 'Nội dung tin nhắn vượt quá giới hạn độ dài của Telegram.';
    }
    if (/MESSAGE_EDIT_TIME_EXPIRED/i.test(raw)) {
      return 'Tin nhắn đã quá thời hạn cho phép chỉnh sửa.';
    }
    if (/MESSAGE_AUTHOR_REQUIRED|CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN/i.test(raw)) {
      return 'Bạn không có quyền thực hiện thao tác này.';
    }
    if (/MESSAGE_ID_INVALID|MSG_ID_INVALID/i.test(raw)) {
      return 'Tin nhắn không còn tồn tại.';
    }
    if (/CHAT_FORWARDS_RESTRICTED/i.test(raw)) {
      return 'Hội thoại nguồn không cho phép chuyển tiếp tin nhắn này.';
    }
    if (/PINNED_DIALOGS_TOO_MUCH/i.test(raw)) {
      return 'Đã đạt giới hạn số hội thoại được ghim trên Telegram.';
    }
    if (/CHAT_SEND_.*FORBIDDEN/i.test(raw)) {
      return 'Hội thoại này không cho phép gửi loại nội dung này.';
    }
    if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID/i.test(raw)) {
      return 'Không tìm thấy tài khoản Telegram với username này.';
    }
    if (/REACTION_INVALID|REACTIONS_UNAVAILABLE|REACTION_EMPTY/i.test(raw)) {
      return 'Hội thoại này không hỗ trợ cảm xúc này.';
    }
    return raw;
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function debugLog(msg) {
    if (!DEBUG_ENABLED) return;
    try {
      fetch('http://ztsync.localhost/debug', { method: 'POST', body: String(msg) }).catch(() => {});
    } catch (_) {}
  }

  function pushSync(payload) {
    try {
      fetch('http://ztsync.localhost/push', { method: 'POST', body: JSON.stringify(payload) }).catch(() => {});
    } catch (_) {}
  }

  function pushActionFeedback(ok, message) {
    pushSync({ kind: 'action_feedback', ok: Boolean(ok), message: String(message || '') });
  }

  function pushSendFailed(peerId, error, localId) {
    const pid = String(peerId || '');
    const lid = localId !== undefined && localId !== null ? String(localId) : '';
    const now = Date.now();
    if (!lid && pid) {
      const prevTs = recentSendFailByPeer.get(pid) || 0;
      if (now - prevTs < 900) return;
    }
    if (pid) setBoundedMap(recentSendFailByPeer, pid, now, 64, null);
    pushSync({
      kind: 'send_failed',
      peerId: pid,
      localId: lid,
      error: String(error || ''),
    });
  }

  function pushCallbackAnswer(peerId, messageId, fields) {
    const f = fields && typeof fields === 'object' ? fields : {};
    const msgText = f.message !== undefined && f.message !== null ? f.message : f.text;
    const payload = {
      kind: 'callback_answer',
      peerId: String(peerId || ''),
      messageId: String(messageId || ''),
      message: msgText ? String(msgText) : '',
      alert: Boolean(f.alert || f.showAlert),
      url: f.url ? String(f.url) : '',
      callbackDone: true,
    };
    if (f.error) payload.error = String(f.error);
    pushSync(payload);
  }

  function safeKeyPart(raw) {
    return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  }

  function extFromMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('png')) return 'png';
    if (m.includes('webp')) return 'webp';
    if (m.includes('gif')) return 'gif';
    if (m.includes('webm')) return 'webm';
    if (m.includes('audio/mp4') || m.includes('m4a')) return 'm4a';
    if (m.includes('mp4')) return 'mp4';
    if (m.includes('ogg') || m.includes('opus')) return 'ogg';
    if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
    return 'jpg';
  }

  function isPlayableOrImageMime(mime) {
    const m = String(mime || '').toLowerCase();
    return (
      m.startsWith('image/') ||
      m.startsWith('video/mp4') ||
      m.startsWith('video/webm') ||
      m.startsWith('audio/ogg') ||
      m.startsWith('audio/mpeg') ||
      m.startsWith('audio/mp4')
    );
  }

  async function uploadBinaryToMediaCache(key, blob) {
    try {
      if (!blob || !blob.size) return null;
      const ab = await blob.arrayBuffer();
      const res = await fetch('http://ztsync.localhost/media/' + key, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: ab,
      });
      if (!res.ok) {
        if (DEBUG_ENABLED) debugLog(`uploadMedia HTTP ${res.status} key=${key}`);
        return null;
      }
      const url = (await res.text()).trim();
      return url || 'http://ztmedia.localhost/' + key;
    } catch (err) {
      if (DEBUG_ENABLED) debugLog(`uploadMedia err=${err} key=${key}`);
      return null;
    }
  }

  /* ── QR Watcher & Headless Low-Memory Mode ────────────────────────────── */

  function extractQrDataUrl() {
    const box = document.querySelector('.qr-container');
    if (!box) return null;
    const canvas = box.querySelector('canvas');
    if (canvas && canvas.width > 40) {
      try { return canvas.toDataURL('image/png'); } catch (_) {}
    }
    const svg = box.querySelector('svg');
    if (svg) {
      try {
        const clone = svg.cloneNode(true);
        if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        if (!clone.getAttribute('width')) clone.setAttribute('width', '260');
        if (!clone.getAttribute('height')) clone.setAttribute('height', '260');
        const xml = new XMLSerializer().serializeToString(clone);
        if (xml && xml.length > 240) return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      } catch (_) {}
    }
    return null;
  }

  function stopQrWatcher() {
    if (!qrPollTimer) return;
    clearInterval(qrPollTimer);
    qrPollTimer = null;
  }

  function startQrWatcher() {
    if (isSessionAuthenticated || qrPollTimer) return;
    qrPollTimer = setInterval(() => {
      if (isSessionAuthenticated) {
        stopQrWatcher();
        return;
      }
      const dataUrl = extractQrDataUrl();
      if (dataUrl && dataUrl !== lastQrDataUrl) {
        lastQrDataUrl = dataUrl;
        pushSync({ kind: 'qr_ready', qrImage: dataUrl });
      }
    }, 400);
  }

  function activateHeadlessLowMemoryMode() {
    isSessionAuthenticated = true;
    stopQrWatcher();
    try {
      if (!document.getElementById('zt-headless-style')) {
        const st = document.createElement('style');
        st.id = 'zt-headless-style';
        st.textContent =
          '*, *::before, *::after { animation: none !important; transition: none !important; } ' +
          '#root, img, video, audio, canvas, svg { display: none !important; }';
        (document.head || document.documentElement).appendChild(st);
      }
      const mediaEls = document.querySelectorAll('video, audio');
      for (let i = 0; i < mediaEls.length; i++) {
        try {
          mediaEls[i].pause();
          mediaEls[i].removeAttribute('src');
        } catch (_) {}
      }
    } catch (_) {}
  }

  /* ── Entity & Message Normalization ───────────────────────────────────── */

  function getEntityUsername(entity) {
    if (!entity) return '';
    if (Array.isArray(entity.usernames) && entity.usernames[0] && entity.usernames[0].username) {
      return String(entity.usernames[0].username);
    }
    return entity.username ? String(entity.username) : '';
  }

  function extractUsername(chat, user) {
    return getEntityUsername(chat) || getEntityUsername(user);
  }

  function userDisplayName(u) {
    if (!u) return '';
    const first = u.firstName || '';
    const last = u.lastName || '';
    const full = (first && last ? first + ' ' + last : first || last).trim();
    if (full) return full;
    const uname = getEntityUsername(u);
    if (uname) return '@' + uname;
    return u.phoneNumber || String(u.id || '');
  }

  function cacheEntity(map, maxSize, entity, protectedKey) {
    if (!entity || !entity.id) return null;
    const id = String(entity.id);
    const prev = map.get(id);
    const merged = prev ? Object.assign({}, prev, entity) : Object.assign({}, entity);
    if (prev) {
      if (prev.accessHash && (!merged.accessHash || (entity.isMin && !prev.isMin))) {
        merged.accessHash = prev.accessHash;
        if (!prev.isMin) merged.isMin = false;
      }
      if (!merged.avatarPhotoId && prev.avatarPhotoId) merged.avatarPhotoId = prev.avatarPhotoId;
      if (!merged.avatarHash && prev.avatarHash) merged.avatarHash = prev.avatarHash;
    }
    setBoundedMap(map, id, merged, maxSize, protectedKey);
    return merged;
  }

  function cacheUser(u) {
    const merged = cacheEntity(usersById, LIMITS.USERS, u, selfUserId);
    if (merged && merged.isSelf) selfUserId = String(merged.id);
  }

  function cacheChat(c) {
    return cacheEntity(chatsById, LIMITS.CHATS, c, null);
  }

  function cacheEntitiesAny(src, fn) {
    if (!src || typeof src !== 'object') return;
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) fn(src[i]);
    } else {
      const keys = Object.keys(src);
      for (let i = 0; i < keys.length; i++) fn(src[keys[i]]);
    }
  }

  function cacheResponseEntities(res) {
    if (!res || typeof res !== 'object') return;
    if (res.users) cacheEntitiesAny(res.users, cacheUser);
    if (res.chats) cacheEntitiesAny(res.chats, cacheChat);
  }

  function ingestNotifyMap(map) {
    if (!map || typeof map !== 'object') return;
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length; i++) {
      setBoundedMap(notifyById, String(keys[i]), map[keys[i]], LIMITS.NOTIFY, null);
    }
  }

  function ingestNotifySettingsMap(resObj) {
    if (!resObj || typeof resObj !== 'object') return;
    ingestNotifyMap(resObj.notifySettingsById);
    ingestNotifyMap(resObj.notifyExceptionById);
    ingestNotifyMap(resObj.notifyExceptionsById);
  }

  function needsFullAccessHash(id, chat) {
    if (!chat) return true;
    const requiresHash = !id.startsWith('-') || id.startsWith('-100');
    return requiresHash && (!chat.accessHash || Boolean(chat.isMin));
  }

  function resolveChatForWorker(peerId) {
    const id = String(peerId);
    const c = chatsById.get(id);
    const u = usersById.get(id);
    if (!c && !u) return null;
    const merged = Object.assign({ id }, c || {});
    if (!merged.accessHash && u && u.accessHash) merged.accessHash = String(u.accessHash);
    if (!merged.type) merged.type = id.startsWith('-') ? 'chatTypeSupergroup' : 'chatTypePrivate';
    return merged;
  }

  function buildBotPeerObject(id, chat) {
    const u = usersById.get(id);
    const accessHash = chat.accessHash || (u && u.accessHash) || '';
    const botObj = Object.assign({ id, accessHash }, u || chat);
    if (!botObj.accessHash && accessHash) botObj.accessHash = accessHash;
    return botObj;
  }

  function canPostToChat(chat) {
    if (!chat) return true;
    if (chat.isForbidden || chat.isNotJoined) return false;
    if (String(chat.type || '') === 'chatTypeChannel') {
      return Boolean(chat.isCreator || (chat.adminRights && chat.adminRights.postMessages));
    }
    if (chat.currentUserBannedRights && chat.currentUserBannedRights.sendMessages) return false;
    if (chat.defaultBannedRights && chat.defaultBannedRights.sendMessages && !chat.isCreator && !chat.adminRights) {
      return false;
    }
    return true;
  }

  function isBotPeer(user) {
    return Boolean(user && (user.type === 'userTypeBot' || user.isBot));
  }

  function isPeerMuted(peerId, chatObj) {
    const ns = notifyById.get(String(peerId)) || (chatObj && chatObj.notifySettings);
    if (!ns || typeof ns !== 'object') return false;
    if (ns.isSilent === true) return true;
    return Number(ns.mutedUntil || ns.muteUntil || 0) > Date.now() / 1000;
  }

  function mapThreadType(chat) {
    const t = String((chat && chat.type) || '');
    if (t.includes('Channel')) return 'channel';
    if (t.includes('Group') || String((chat && chat.id) || '').startsWith('-')) return 'group';
    return 'user';
  }

  function buildConversationBase(peerId, c, u, fallbackTitle) {
    const isSavedSelf = Boolean(selfUserId && String(peerId) === String(selfUserId));
    return {
      peerId,
      threadType: mapThreadType(c || { id: peerId, type: 'chatTypePrivate' }),
      title: isSavedSelf ? 'Saved Messages' : (c && c.title) || (u ? userDisplayName(u) : fallbackTitle || peerId),
      username: extractUsername(c, u),
      isBot: isBotPeer(u),
      avatar: avatarUrlById.get(peerId) || '',
      canSend: canPostToChat(c),
      membersCount: Number((c && c.membersCount) || 0),
      isVerified: Boolean((c && c.isVerified) || (u && u.isVerified)),
    };
  }

  function recordReadOutbox(peerId, rawMaxId) {
    const pid = String(peerId || '');
    const maxId = parseTelegramMsgId(rawMaxId);
    if (!pid || maxId <= 0) return false;
    const prev = readOutboxMaxIdByChat.get(pid) || 0;
    if (maxId <= prev) return false;
    setBoundedMap(readOutboxMaxIdByChat, pid, maxId, LIMITS.CHATS, null);
    return true;
  }

  function extractThreadReadSlot(trsById, peerId) {
    if (!trsById || typeof trsById !== 'object') return null;
    const trs = trsById[peerId];
    if (!trs || typeof trs !== 'object') return null;
    if (
      typeof trs.unreadCount === 'number' ||
      typeof trs.hasUnreadMark === 'boolean' ||
      trs.lastReadOutboxMessageId !== undefined ||
      trs.readOutboxMaxId !== undefined ||
      trs.outboxReadMaxId !== undefined
    ) {
      return trs;
    }
    const mainSlot = trs['-1'];
    return mainSlot && typeof mainSlot === 'object' ? mainSlot : null;
  }

  function extractReadOutboxId(slot, chatObj) {
    return parseTelegramMsgId(
      (slot && (slot.lastReadOutboxMessageId || slot.readOutboxMaxId || slot.outboxReadMaxId)) ||
        (chatObj && (chatObj.lastReadOutboxMessageId || chatObj.readOutboxMaxId || chatObj.outboxReadMaxId)) ||
        0
    );
  }

  function ingestReadStates(resObj) {
    if (!resObj || typeof resObj !== 'object') return;
    const trsById = resObj.threadReadStatesById;
    if (trsById && typeof trsById === 'object') {
      const keys = Object.keys(trsById);
      for (let i = 0; i < keys.length; i++) {
        const pid = String(keys[i]);
        const slot = extractThreadReadSlot(trsById, pid);
        if (slot) recordReadOutbox(pid, extractReadOutboxId(slot, null));
      }
    }
    if (Array.isArray(resObj.chats)) {
      for (let i = 0; i < resObj.chats.length; i++) {
        const c = resObj.chats[i];
        if (c && c.id) recordReadOutbox(String(c.id), extractReadOutboxId(null, c));
      }
    }
    if (resObj.readOutboxMaxId !== undefined && resObj.chatId) {
      recordReadOutbox(String(resObj.chatId), resObj.readOutboxMaxId);
    }
  }

  function buildDialogConversation(peerId, c, u, opts) {
    const lm = opts.lastMsg;
    const conv = buildConversationBase(peerId, c, u);
    conv.isArchived = opts.isArchived;
    conv.lastMessageText = lm ? lm.text : '';
    conv.lastMessageAt = lm ? lm.timestamp : 0;
    conv.lastMessageSender = lm ? (lm.isSelf ? 'Bạn' : lm.senderName) : '';
    conv.unreadCount = opts.unreadCount;
    conv.pinned = opts.pinned;
    conv.isMuted = isPeerMuted(peerId, c);
    if (opts.isOnline !== undefined) conv.isOnline = opts.isOnline;
    const outboxMax = readOutboxMaxIdByChat.get(peerId) || 0;
    if (outboxMax > 0) conv.readOutboxMaxId = outboxMax;
    if (opts.botInfo) conv.botInfo = opts.botInfo;
    return conv;
  }

  function buildSelfUserPayload(allowIdOnly) {
    const selfObj = selfUserId ? usersById.get(selfUserId) : null;
    if (selfObj) {
      const sid = String(selfObj.id);
      return {
        id: sid,
        displayName: userDisplayName(selfObj),
        phone: selfObj.phoneNumber || '',
        avatar: avatarUrlById.get(sid) || '',
      };
    }
    if (allowIdOnly && selfUserId) {
      return { id: selfUserId, displayName: '', phone: '', avatar: avatarUrlById.get(selfUserId) || '' };
    }
    return null;
  }

  const REACTION_FALLBACK_MAP = {
    '😮': '😱',
    '😠': '😡',
    '😂': '🤣',
    '😊': '😁',
    '😍': '🥰',
  };

  function normalizeTelegramReactionEmoji(emoji) {
    const stripped = String(emoji || '').replace(/\uFE0F/g, '').trim();
    return stripped === '😂' ? '🤣' : stripped;
  }

  function extractReactions(rawReactions) {
    if (!rawReactions || !Array.isArray(rawReactions.results)) return [];
    const out = [];
    for (let i = 0; i < rawReactions.results.length; i++) {
      const r = rawReactions.results[i];
      if (!r || !r.reaction || r.reaction.type !== 'emoji' || !r.reaction.emoticon) continue;
      out.push({
        emoji: String(r.reaction.emoticon),
        count: Math.max(1, Number(r.count || 1)),
        isSelf: Boolean(r.isChosen || (r.chosenOrder !== undefined && r.chosenOrder !== null)),
      });
    }
    return out;
  }

  function extractMsgContent(msg) {
    const c = (msg && msg.content) || {};
    let text = '';
    if (c.text && typeof c.text.text === 'string') text = c.text.text;
    else if (typeof c.text === 'string') text = c.text;
    else if (typeof msg.text === 'string') text = msg.text;

    let mediaType = null;
    let mediaFetchUrl = null;
    let fullMediaFetchUrl = null;
    if (c.photo) {
      mediaType = 'Ảnh';
      if (c.photo.id) {
        const pid = String(c.photo.id);
        mediaFetchUrl = 'photo' + pid + '?size=x';
        fullMediaFetchUrl = 'photo' + pid;
      }
    } else if (c.video && c.video.isGif) {
      mediaType = 'GIF';
      if (c.video.id) mediaFetchUrl = 'document' + String(c.video.id);
    } else if (c.video || c.videoNote) {
      mediaType = 'Video';
      const vid = c.video || c.videoNote;
      if (vid && vid.id) {
        const size = Number(vid.size || 0);
        mediaFetchUrl =
          size > 0 && size <= LIMITS.LIB_MEDIA_BYTES
            ? 'document' + String(vid.id)
            : 'document' + String(vid.id) + '?size=x';
      }
    } else if (c.voice) {
      mediaType = 'Tin nhắn thoại';
      if (c.voice.id) mediaFetchUrl = 'document' + String(c.voice.id);
    } else if (c.audio) {
      mediaType = 'Âm thanh';
      const asize = Number(c.audio.size || 0);
      if (c.audio.id && asize > 0 && asize <= LIMITS.LIB_MEDIA_BYTES) {
        mediaFetchUrl = 'document' + String(c.audio.id);
      }
    } else if (c.sticker) {
      mediaType = 'Sticker';
      if (c.sticker.id) {
        const sid = String(c.sticker.id);
        mediaFetchUrl = c.sticker.isVideo || !c.sticker.isLottie ? 'sticker' + sid : 'sticker' + sid + '?size=m';
      }
    } else if (c.document) {
      mediaType = 'Tệp';
      if (c.document.id && c.document.mimeType && String(c.document.mimeType).startsWith('image/')) {
        mediaType = 'Ảnh';
        const did = String(c.document.id);
        mediaFetchUrl = 'document' + did + '?size=x';
        fullMediaFetchUrl = 'document' + did;
      }
    } else if (c.game) {
      mediaType = c.game.photo && c.game.photo.id ? 'Ảnh' : 'Trò chơi';
      if (c.game.photo && c.game.photo.id) {
        const gpid = String(c.game.photo.id);
        mediaFetchUrl = 'photo' + gpid + '?size=x';
        fullMediaFetchUrl = 'photo' + gpid;
      }
    } else if (c.invoice) {
      mediaType = 'Hóa đơn';
    } else if (c.poll) {
      mediaType = 'Bình chọn';
    } else if (c.contact) {
      mediaType = 'Danh bạ';
    } else if (c.location || c.geoPoint) {
      mediaType = 'Vị trí';
    }

    if (!text) {
      if (c.sticker && c.sticker.emoji) text = c.sticker.emoji + ' [Sticker]';
      else if (c.document && c.document.fileName) text = '[Tệp] ' + c.document.fileName;
      else if (c.game && c.game.title) text = '[Trò chơi] ' + String(c.game.title);
      else if (c.invoice && c.invoice.title) text = '[Hóa đơn] ' + String(c.invoice.title);
      else if (c.poll && c.poll.summary && c.poll.summary.question) {
        const q = c.poll.summary.question;
        text = '[Bình chọn] ' + (typeof q === 'string' ? q : q.text || '');
      } else if (mediaType) text = '[' + mediaType + ']';
      else if (c.action) text = '[Thông báo hội thoại]';
    }
    return { text, mediaType, mediaFetchUrl, fullMediaFetchUrl };
  }

  function toMs(rawDate) {
    const n = Number(rawDate || 0);
    return !n ? 0 : n > 1e11 ? n : n * 1000;
  }

  function extractEntities(rawEntities) {
    if (!Array.isArray(rawEntities) || rawEntities.length === 0) return [];
    const out = [];
    for (let i = 0; i < rawEntities.length && out.length < 150; i++) {
      const e = rawEntities[i];
      if (!e || !e.type || typeof e.offset !== 'number' || typeof e.length !== 'number' || e.length <= 0) continue;
      const item = { type: String(e.type), offset: e.offset, length: e.length };
      if (e.url) item.url = String(e.url);
      if (e.language) item.language = String(e.language);
      if (e.userId) item.userId = String(e.userId);
      out.push(item);
    }
    return out;
  }

  const BUTTON_TYPE_ALIASES = {
    keyboardbuttoncallback: 'callback',
    callback: 'callback',
    keyboardbuttonurl: 'url',
    url: 'url',
    keyboardbuttonurlauth: 'urlAuth',
    urlauth: 'urlAuth',
    keyboardbuttonwebview: 'webView',
    webview: 'webView',
    keyboardbuttonsimplewebview: 'simpleWebView',
    simplewebview: 'simpleWebView',
    keyboardbuttoncopy: 'copy',
    copy: 'copy',
    keyboardbuttonswitchinline: 'switchBotInline',
    switchbotinline: 'switchBotInline',
    switchinline: 'switchBotInline',
    keyboardbuttongame: 'game',
    game: 'game',
    keyboardbuttonbuy: 'buy',
    buy: 'buy',
    keyboardbuttonuserprofile: 'userProfile',
    userprofile: 'userProfile',
    keyboardbutton: 'command',
    command: 'command',
    keyboardbuttonrequestphone: 'requestPhone',
    requestphone: 'requestPhone',
    keyboardbuttonrequestgeolocation: 'requestLocation',
    requestlocation: 'requestLocation',
    keyboardbuttonrequestpoll: 'requestPoll',
    requestpoll: 'requestPoll',
    keyboardbuttonrequestpeer: 'requestPeer',
    requestpeer: 'requestPeer',
    receipt: 'receipt',
    disabled: 'disabled',
    unsupported: 'unsupported',
  };

  function normalizeButtonType(rawType, isInline) {
    const fallback = isInline ? 'unsupported' : 'command';
    if (!rawType) return fallback;
    const s = String(rawType).trim();
    const key = s.toLowerCase().replace(/[^a-z]/g, '');
    return BUTTON_TYPE_ALIASES[key] || s || fallback;
  }

  function normalizeButtonStyleName(raw) {
    if (!raw) return '';
    const s = String(raw).trim().toLowerCase();
    if (s === 'primary' || s === 'bg_primary' || s === 'blue' || s === 'accent') return 'primary';
    if (s === 'destructive' || s === 'danger' || s === 'bg_danger' || s === 'red') return 'destructive';
    if (s === 'success' || s === 'bg_success' || s === 'green') return 'success';
    return s;
  }

  function extractButtonStyle(b, act) {
    const st = (b && b.style) || (act && act.style) || null;
    if (typeof st === 'string') return normalizeButtonStyleName(st);
    if (st && typeof st === 'object') {
      if (st.type) return normalizeButtonStyleName(st.type);
      if (st.bgPrimary || st.bg_primary) return 'primary';
      if (st.bgDanger || st.bg_danger || st.bgDestructive) return 'destructive';
      if (st.bgSuccess || st.bg_success) return 'success';
      if (st.color) return normalizeButtonStyleName(st.color);
    }
    const directColor = (b && b.color) || (act && act.color);
    return directColor ? normalizeButtonStyleName(directColor) : '';
  }

  function extractButtonRows(rawRows, isInline) {
    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
    const rows = [];
    for (let r = 0; r < rawRows.length; r++) {
      const row = rawRows[r];
      if (!Array.isArray(row) || row.length === 0) continue;
      const outRow = [];
      for (let c = 0; c < row.length; c++) {
        const b = row[c];
        if (!b || !b.text) continue;
        const act = (b.action && typeof b.action === 'object' ? b.action : b) || {};
        const btnType = normalizeButtonType(act.type || b.type || b.className, isInline);
        const btn = { text: String(b.text), type: btnType };
        const style = extractButtonStyle(b, act);
        if (style) btn.style = style;
        const urlVal =
          act.url !== undefined && act.url !== null
            ? act.url
            : btnType === 'url' || btnType === 'urlAuth' || btnType === 'webView' || btnType === 'simpleWebView'
              ? act.value
              : undefined;
        if (urlVal) btn.url = String(urlVal);
        if (isInline) {
          const dataVal = act.data !== undefined && act.data !== null ? act.data : btnType === 'callback' ? act.value : undefined;
          if (dataVal !== undefined && dataVal !== null) btn.data = String(dataVal);
          const copyVal =
            act.copyText !== undefined
              ? act.copyText
              : act.copy_text !== undefined
                ? act.copy_text
                : btnType === 'copy'
                  ? act.value
                  : undefined;
          if (copyVal !== undefined && copyVal !== null) btn.copyText = String(copyVal);
          const queryVal = act.query !== undefined ? act.query : btnType === 'switchBotInline' ? act.value : undefined;
          if (queryVal !== undefined && queryVal !== null) btn.query = String(queryVal);
          if (act.isSamePeer || act.samePeer) btn.isSamePeer = true;
          const uid = act.userId || act.user_id;
          if (uid) btn.userId = String(uid);
          const buttonId = act.buttonId || act.button_id;
          if (buttonId !== undefined && buttonId !== null) btn.buttonId = Number(buttonId);
        }
        outRow.push(btn);
      }
      if (outRow.length > 0) rows.push(outRow);
    }
    return rows;
  }

  function normalizeMsg(msg, isFullEdit, isEditUpdate, inlineButtonsUpdated) {
    if (!msg || msg.id === undefined || !msg.chatId) return null;
    const peerId = String(msg.chatId);
    const idStr = String(msg.id);
    const cacheKey = peerId + ':' + idStr;
    if (msg.content && typeof msg.content === 'object') {
      setBoundedMap(rawMessagesByKey, cacheKey, msg, LIMITS.RAW_MSGS, null);
    }
    const hasOutgoingFlag = msg.isOutgoing !== undefined;
    const isSelf = hasOutgoingFlag
      ? Boolean(msg.isOutgoing)
      : Boolean(selfUserId && msg.senderId && String(msg.senderId) === selfUserId);
    const senderId = String(msg.senderId || (isSelf ? selfUserId : peerId));
    const u = usersById.get(senderId);
    const chat = chatsById.get(peerId);
    const senderName = isSelf ? 'Bạn' : u ? userDisplayName(u) : (chat && chat.title) || senderId;
    const parsed = extractMsgContent(msg);
    if (parsed.fullMediaFetchUrl) {
      setBoundedMap(fullMediaUrlByMsgKey, cacheKey, parsed.fullMediaFetchUrl, LIMITS.FULL_MEDIA_URLS, null);
    }
    const rm = msg.replyMarkup && typeof msg.replyMarkup === 'object' ? msg.replyMarkup : null;
    const rawInline = msg.inlineButtons !== undefined ? msg.inlineButtons : rm && rm.inlineButtons;
    const rawKeyboard = msg.keyboardButtons !== undefined ? msg.keyboardButtons : rm && rm.keyboardButtons;
    const inlineButtons = extractButtonRows(rawInline, true);
    const keyboardButtons = extractButtonRows(rawKeyboard, false);
    const shouldHideKeyboardButtons = Boolean(
      msg.shouldHideKeyboardButtons || (rm && rm.type === 'replyKeyboardHide')
    );
    const keyboardPlaceholder = String(msg.keyboardPlaceholder || (rm && rm.placeholder) || '');
    const isKeyboardSingleUse = Boolean(
      msg.isKeyboardSingleUse || (rm && (rm.singleUse || rm.isSingleUse || rm.oneTime))
    );
    const isKeyboardSelective = Boolean(
      msg.isKeyboardSelective || (rm && (rm.selective || rm.isSelective))
    );
    if (
      !parsed.text &&
      !parsed.mediaType &&
      inlineButtons.length === 0 &&
      keyboardButtons.length === 0 &&
      !shouldHideKeyboardButtons &&
      !inlineButtonsUpdated
    ) {
      return null;
    }

    const entities = extractEntities(msg.content && msg.content.text && msg.content.text.entities);
    let replyTo = null;
    if (msg.replyInfo && msg.replyInfo.replyToMsgId) {
      const replyId = String(msg.replyInfo.replyToMsgId);
      let replySender = '';
      let replyText =
        msg.replyInfo.quoteText && typeof msg.replyInfo.quoteText.text === 'string'
          ? msg.replyInfo.quoteText.text
          : '';
      if (!replySender || !replyText) {
        const refRaw = rawMessagesByKey.get(peerId + ':' + replyId);
        if (refRaw) {
          if (!replySender) {
            const refSelf =
              refRaw.isOutgoing !== undefined
                ? Boolean(refRaw.isOutgoing)
                : Boolean(selfUserId && refRaw.senderId && String(refRaw.senderId) === selfUserId);
            const refSid = String(refRaw.senderId || (refSelf ? selfUserId : peerId));
            const refU = usersById.get(refSid);
            replySender = refSelf ? 'Bạn' : refU ? userDisplayName(refU) : (chat && chat.title) || '';
          }
          if (!replyText) {
            const refParsed = extractMsgContent(refRaw);
            replyText = refParsed.text || (refParsed.mediaType ? '[' + refParsed.mediaType + ']' : '');
          }
        }
      }
      replyTo = { id: replyId, senderName: replySender, text: replyText };
    }

    const numId = parseTelegramMsgId(idStr);
    const preserveIsSelf = !hasOutgoingFlag && Boolean(isFullEdit || isEditUpdate);
    let status;
    if (idStr.includes('.')) {
      status = 'sending';
    } else if (!preserveIsSelf) {
      if (isSelf) {
        const outboxMax = readOutboxMaxIdByChat.get(peerId) || 0;
        status = outboxMax > 0 && numId > 0 && numId <= outboxMax ? 'read' : 'sent';
      } else {
        status = 'delivered';
      }
    }

    const parsedTs = toMs(msg.date);
    const out = {
      id: idStr,
      peerId,
      senderId,
      senderName,
      senderAvatar: avatarUrlById.get(senderId) || '',
      isSelf,
      preserveIsSelf,
      isFullEdit: Boolean(isFullEdit),
      isEdited: Boolean(msg.isEdited || msg.editDate || isFullEdit),
      text: parsed.text,
      entities,
      mediaType: parsed.mediaType,
      mediaFetchUrl: parsed.mediaFetchUrl,
      inlineButtons,
      keyboardButtons,
      keyboardPlaceholder,
      isKeyboardSingleUse,
      isKeyboardSelective,
      shouldHideKeyboardButtons,
      replyToId: replyTo ? replyTo.id : null,
      replyTo,
      timestamp: parsedTs > 0 ? parsedTs : isEditUpdate ? 0 : Date.now(),
    };
    if (inlineButtonsUpdated) out.inlineButtonsUpdated = true;
    if (msg.reactions !== undefined) out.reactions = extractReactions(msg.reactions);
    if (status !== undefined) out.status = status;
    return out;
  }

  function normalizeMessageList(rawMessages, maxCount) {
    const out = [];
    if (!Array.isArray(rawMessages)) return out;
    const limit = maxCount > 0 ? Math.min(rawMessages.length, maxCount) : rawMessages.length;
    for (let i = 0; i < limit; i++) {
      const nm = normalizeMsg(rawMessages[i]);
      if (nm) out.push(nm);
    }
    return out;
  }

  function processHistoryMessages(peerId, res, maxMedia, maxSenders, priority) {
    cacheResponseEntities(res);
    ingestReadStates(res);
    const list = normalizeMessageList(res.messages, 0);
    list.sort((a, b) => a.timestamp - b.timestamp || (Number(a.id) || 0) - (Number(b.id) || 0));
    let mediaQueued = 0;
    let sendersQueued = 0;
    const seenSenders = new Set();
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (item.senderId && (!maxSenders || sendersQueued < maxSenders) && !seenSenders.has(item.senderId)) {
        seenSenders.add(item.senderId);
        if (!avatarUrlById.has(item.senderId)) {
          queueAvatarFetch(item.senderId, priority);
          sendersQueued++;
        }
      }
      if (item.mediaFetchUrl && mediaQueued < maxMedia) {
        queueMsgMediaFetch(peerId, item.id, item.mediaFetchUrl, priority);
        mediaQueued++;
      }
    }
    return list;
  }

  function makeReplyInfo(replyToId) {
    const numReply = parseTelegramMsgId(replyToId);
    return numReply > 0 ? { type: 'message', replyToMsgId: numReply } : undefined;
  }

  function evictDeletedMessageCaches(peerId, msgIds) {
    if (!peerId || !Array.isArray(msgIds) || msgIds.length === 0) return;
    const prefix = String(peerId) + ':';
    for (let i = 0; i < msgIds.length; i++) {
      const key = prefix + String(msgIds[i]);
      const prevMediaUrl = mediaFetchUrlByMsgKey.get(key);
      if (prevMediaUrl) uploadedMediaUrlBySrcKey.delete(key + ':' + prevMediaUrl);
      rawMessagesByKey.delete(key);
      mediaFetchUrlByMsgKey.delete(key);
      swappedMediaMsgKeys.delete(key);
      fullMediaUrlByMsgKey.delete(key);
      fullMediaUploadedByKey.delete(key);
      fullMediaPermanentFail.delete(key);
      pendingCallbackMsgKeys.delete(key);
    }
  }

  /* ── Worker Lifecycle & Microtask-Batched RPC ─────────────────────────── */

  function addReadyWaiter(list, timeoutMs, onTimeout) {
    return new Promise((resolve, reject) => {
      let settled = false;
      function wake() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(workerRef);
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = list.indexOf(wake);
        if (idx !== -1) list.splice(idx, 1);
        onTimeout(resolve, reject);
      }, timeoutMs || 15000);
      list.push(wake);
    });
  }

  function flushWaiters(list) {
    while (list.length > 0) {
      const fn = list.shift();
      try { fn(); } catch (_) {}
    }
  }

  function waitForWorker(timeoutMs) {
    if (workerRef && workerApiReady) return Promise.resolve(workerRef);
    return addReadyWaiter(workerWaiters, timeoutMs, (resolve, reject) => {
      if (workerRef) resolve(workerRef);
      else reject(new Error('Phiên Telegram đang khởi động, vui lòng thử lại sau vài giây.'));
    });
  }

  function notifyWorkerReady() {
    workerApiReady = true;
    flushWaiters(workerWaiters);
  }

  function waitForApiReady(timeoutMs) {
    if (workerRef && apiFullyReady) return Promise.resolve(workerRef);
    return addReadyWaiter(apiReadyWaiters, timeoutMs, (resolve) => resolve(workerRef));
  }

  function notifyApiReady() {
    apiFullyReady = true;
    notifyWorkerReady();
    flushWaiters(apiReadyWaiters);
    flushDeferredAvatars();
    msgMediaFetchQueue.drain();
    libMediaFetchQueue.drain();
  }

  function rejectPendingCall(messageId, err) {
    const entry = pendingCalls.get(messageId);
    if (!entry) return;
    pendingCalls.delete(messageId);
    entry.reject(err);
  }

  function flushWorkerBatch() {
    outboundBatchScheduled = false;
    if (outboundBatch.length === 0) {
      outboundBatchWorker = null;
      return;
    }
    const targetWorker = outboundBatchWorker;
    const batch = outboundBatch;
    outboundBatch = [];
    outboundBatchWorker = null;
    if (!targetWorker) {
      const err = new Error('Phiên Telegram chưa sẵn sàng.');
      for (let i = 0; i < batch.length; i++) rejectPendingCall(batch[i].messageId, err);
      return;
    }
    try {
      origPost.call(targetWorker, { payloads: batch });
    } catch (batchErr) {
      if (batch.length === 1) {
        rejectPendingCall(batch[0].messageId, batchErr);
        return;
      }
      for (let i = 0; i < batch.length; i++) {
        try {
          origPost.call(targetWorker, { payloads: [batch[i]] });
        } catch (singleErr) {
          rejectPendingCall(batch[i].messageId, singleErr);
        }
      }
    }
  }

  function dispatchWorkerCall(w, name, args, withCallback, immediate) {
    return new Promise((resolve, reject) => {
      if (!w) {
        reject(new Error('Phiên Telegram chưa sẵn sàng.'));
        return;
      }
      const messageId = 'zt_' + ++callSeq + '_' + Date.now();
      const timer = setTimeout(() => {
        if (pendingCalls.has(messageId)) {
          pendingCalls.delete(messageId);
          reject(new Error('Hết thời gian chờ phản hồi từ Telegram (' + name + ').'));
        }
      }, 25000);
      pendingCalls.set(messageId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      const payload = { type: 'callMethod', messageId, name, args };
      if (withCallback) payload.withCallback = true;

      if (immediate) {
        try {
          origPost.call(w, { payloads: [payload] });
        } catch (err) {
          rejectPendingCall(messageId, err);
        }
        return;
      }

      if (outboundBatchWorker && outboundBatchWorker !== w && outboundBatch.length > 0) {
        flushWorkerBatch();
      }
      outboundBatchWorker = w;
      outboundBatch.push(payload);
      if (outboundBatch.length >= LIMITS.RPC_BATCH) {
        flushWorkerBatch();
      } else if (!outboundBatchScheduled) {
        outboundBatchScheduled = true;
        scheduleMicrotask(flushWorkerBatch);
      }
    });
  }

  function callWorker(name, args, withCallback, immediate) {
    if (workerRef && workerApiReady) return dispatchWorkerCall(workerRef, name, args, withCallback, immediate);
    return waitForWorker(15000).then((w) => dispatchWorkerCall(w, name, args, withCallback, immediate));
  }

  function reportOnlineStatus(isOnline, force) {
    const nextOnline = Boolean(isOnline);
    desiredOnlineState = nextOnline;
    if (!workerRef || !apiFullyReady) return Promise.resolve();
    const now = Date.now();
    if (!force && lastOnlineSentValue === nextOnline && now - lastOnlineSentMs < 10000) {
      return Promise.resolve();
    }
    lastOnlineSentValue = nextOnline;
    lastOnlineSentMs = now;
    return callWorker('updateIsOnline', [nextOnline]).catch(() => {});
  }

  async function downloadBlobFromWorker(workerUrl, fallbackMime) {
    const res = await callWorker('downloadMedia', [{ url: workerUrl, mediaFormat: 0 }]);
    if (res && res.dataBlob && res.dataBlob.size) {
      return { blob: res.dataBlob, mime: res.mimeType || res.dataBlob.type || fallbackMime };
    }
    if (typeof res === 'string' && res.startsWith('blob:')) {
      try {
        const r = await fetch(res);
        if (!r.ok) return { blob: null, mime: fallbackMime, rawUndefined: false };
        const b = await r.blob();
        return { blob: b, mime: b.type || fallbackMime };
      } catch (_) {
        return { blob: null, mime: fallbackMime, rawUndefined: false };
      }
    }
    return { blob: null, mime: fallbackMime, rawUndefined: res === undefined };
  }

  async function safeDownloadBlobFromWorker(workerUrl, fallbackMime) {
    try {
      return await downloadBlobFromWorker(workerUrl, fallbackMime);
    } catch (err) {
      return {
        blob: null,
        mime: fallbackMime,
        rawUndefined: false,
        permanentError: isPermanentMediaError(err),
      };
    }
  }

  /* ── Unified Priority Fetch Queues ────────────────────────────────────── */

  function createFetchQueue(opts) {
    const { concurrency, maxAttempted, workerFn } = opts;
    const maxQueueSize = opts.maxQueueSize || 300;
    const requiresApiReady = Boolean(opts.requiresApiReady);
    const attempted = new Set();
    const highPending = new Map();
    const lowPending = new Map();
    let activeCount = 0;

    function trimOverflow(q) {
      while (q.size > maxQueueSize) {
        const oldestKey = q.keys().next().value;
        if (oldestKey === undefined) break;
        q.delete(oldestKey);
        attempted.delete(oldestKey);
      }
    }

    function enqueue(key, item, priority) {
      if (!key) return;
      if (attempted.has(key)) {
        if (priority && lowPending.has(key)) {
          const existing = lowPending.get(key);
          lowPending.delete(key);
          highPending.set(key, item !== undefined ? item : existing);
          trimOverflow(highPending);
          drain();
        }
        return;
      }
      addBoundedSet(attempted, key, maxAttempted);
      const target = priority ? highPending : lowPending;
      target.set(key, item);
      trimOverflow(target);
      drain();
    }

    function unmark(key) {
      attempted.delete(key);
      highPending.delete(key);
      lowPending.delete(key);
    }

    function drain() {
      if (requiresApiReady && (!workerRef || !apiFullyReady)) return;
      while (activeCount < concurrency && (highPending.size > 0 || lowPending.size > 0)) {
        const src = highPending.size > 0 ? highPending : lowPending;
        const firstKey = src.keys().next().value;
        if (firstKey === undefined) break;
        const item = src.get(firstKey);
        src.delete(firstKey);
        activeCount++;
        Promise.resolve(workerFn(item, firstKey))
          .catch(() => attempted.delete(firstKey))
          .finally(() => {
            activeCount--;
            drain();
          });
      }
    }

    return { enqueue, unmark, drain };
  }

  function hasProfilePhoto(peerId) {
    const id = String(peerId);
    const c = chatsById.get(id);
    const u = usersById.get(id);
    return Boolean((c && (c.avatarPhotoId || c.avatarHash)) || (u && (u.avatarPhotoId || u.avatarHash)) || id === selfUserId);
  }

  function getAvatarCache() {
    if (!window.caches) return Promise.resolve(null);
    if (!avatarCachePromise) {
      avatarCachePromise = window.caches.open('tt-media-avatars').catch(() => {
        avatarCachePromise = null;
        return null;
      });
    }
    return avatarCachePromise;
  }

  async function fetchOneAvatar(peerId) {
    try {
      let blob = null;
      let mime = 'image/jpeg';
      const cache = await getAvatarCache();
      if (cache) {
        try {
          const hit =
            (await cache.match('avatar' + peerId)) ||
            (await cache.match('https://web.telegram.org/a/avatar' + peerId));
          if (hit) {
            blob = await hit.blob();
            mime = blob.type || mime;
          }
        } catch (_) {}
      }

      if ((!blob || !blob.size) && (!workerRef || !apiFullyReady)) {
        avatarFetchQueue.unmark(peerId);
        addBoundedSet(deferredAvatarIds, peerId, LIMITS.DEFERRED_AVATARS);
        return;
      }

      if ((!blob || !blob.size) && workerRef) {
        const dl = await downloadBlobFromWorker('avatar' + peerId, mime);
        if (dl.rawUndefined && !apiFullyReady) {
          avatarFetchQueue.unmark(peerId);
          addBoundedSet(deferredAvatarIds, peerId, LIMITS.DEFERRED_AVATARS);
          return;
        }
        blob = dl.blob;
        mime = dl.mime;
      }

      if (!blob || !blob.size) return;
      const key = `av_${SAFE_ACCOUNT_ID}_${safeKeyPart(peerId)}.${extFromMime(mime)}`;
      const url = await uploadBinaryToMediaCache(key, blob);
      if (url) {
        setBoundedMap(avatarUrlById, peerId, url, LIMITS.AVATAR_URLS, selfUserId);
        pushSync({ kind: 'avatar_ready', peerId, isSelf: peerId === selfUserId, avatarUrl: url });
      } else {
        avatarFetchQueue.unmark(peerId);
      }
    } catch (err) {
      if (!isPermanentMediaError(err)) avatarFetchQueue.unmark(peerId);
      if (DEBUG_ENABLED) debugLog(`fetchOneAvatar err peer=${peerId} ${err}`);
    }
  }

  async function fetchOneMsgMedia(item, dedupKey) {
    try {
      if (!workerRef || !apiFullyReady) {
        msgMediaFetchQueue.unmark(dedupKey);
        return;
      }
      const baseKey = item.peerId + ':' + item.msgId;
      let dl = await downloadBlobFromWorker(item.url, 'image/jpeg');
      if ((!dl.blob || !dl.blob.size) && item.url.includes('?size=x')) {
        dl = await downloadBlobFromWorker(item.url.replace('?size=x', ''), 'image/jpeg');
      }
      if (!dl.blob || !dl.blob.size) {
        if (dl.rawUndefined) msgMediaFetchQueue.unmark(dedupKey);
        return;
      }
      if (dl.blob.size > LIMITS.INLINE_MEDIA_BYTES || !isPlayableOrImageMime(dl.mime)) return;
      const prefix = item.url.startsWith('photo') || item.url.includes('?size=x') ? 'mx_' : 'm_';
      const tagPart = item.mediaTag ? '_' + item.mediaTag : '';
      const key = `${prefix}${SAFE_ACCOUNT_ID}_${safeKeyPart(item.peerId)}_${safeKeyPart(item.msgId)}${tagPart}.${extFromMime(dl.mime)}`;
      const url = await uploadBinaryToMediaCache(key, dl.blob);
      if (url) {
        setBoundedMap(uploadedMediaUrlBySrcKey, baseKey + ':' + item.url, url, LIMITS.FULL_MEDIA_URLS, null);
        // Guard against slow earlier downloads overwriting a newer EditMessageMedia swap
        if (mediaFetchUrlByMsgKey.get(baseKey) === item.url) {
          pushSync({ kind: 'media_ready', peerId: item.peerId, msgId: item.msgId, mediaUrl: url });
        }
      } else {
        msgMediaFetchQueue.unmark(dedupKey);
      }
    } catch (err) {
      if (!isPermanentMediaError(err)) msgMediaFetchQueue.unmark(dedupKey);
      if (DEBUG_ENABLED) debugLog(`fetchOneMsgMedia err url=${item.url} ${err}`);
    }
  }

  async function fetchOneLibMedia(item, dedupKey) {
    try {
      if (!workerRef || !apiFullyReady) {
        libMediaFetchQueue.unmark(dedupKey);
        return;
      }
      const dl = await downloadBlobFromWorker(item.url, 'image/webp');
      if (!dl.blob || !dl.blob.size) {
        if (dl.rawUndefined) libMediaFetchQueue.unmark(dedupKey);
        return;
      }
      if (dl.blob.size > LIMITS.LIB_MEDIA_BYTES || !isPlayableOrImageMime(dl.mime)) return;
      const key = `lib_${safeKeyPart(item.targetKind)}_${safeKeyPart(item.itemId)}.${extFromMime(dl.mime)}`;
      const url = await uploadBinaryToMediaCache(key, dl.blob);
      if (url) {
        pushSync({
          kind: 'library_media_ready',
          targetKind: item.targetKind,
          itemId: item.itemId,
          mediaUrl: url,
          mimeType: dl.mime,
        });
      } else {
        libMediaFetchQueue.unmark(dedupKey);
      }
    } catch (err) {
      if (!isPermanentMediaError(err)) libMediaFetchQueue.unmark(dedupKey);
    }
  }

  const avatarFetchQueue = createFetchQueue({
    concurrency: 6,
    maxAttempted: LIMITS.AVATAR_ATTEMPTED,
    maxQueueSize: 400,
    requiresApiReady: false,
    workerFn: fetchOneAvatar,
  });

  const msgMediaFetchQueue = createFetchQueue({
    concurrency: 4,
    maxAttempted: LIMITS.MEDIA_ATTEMPTED,
    maxQueueSize: 250,
    requiresApiReady: true,
    workerFn: fetchOneMsgMedia,
  });

  const libMediaFetchQueue = createFetchQueue({
    concurrency: 6,
    maxAttempted: LIMITS.LIB_ATTEMPTED,
    maxQueueSize: 200,
    requiresApiReady: true,
    workerFn: fetchOneLibMedia,
  });

  function queueAvatarFetch(peerId, priority) {
    const id = String(peerId || '');
    if (!id || avatarUrlById.has(id) || !hasProfilePhoto(id)) return;
    avatarFetchQueue.enqueue(id, id, Boolean(priority));
  }

  function flushDeferredAvatars() {
    if (deferredAvatarIds.size === 0) return;
    const ids = Array.from(deferredAvatarIds);
    deferredAvatarIds.clear();
    for (let i = 0; i < ids.length; i++) queueAvatarFetch(ids[i], ids[i] === selfUserId);
  }

  function makeMediaTag(mediaFetchUrl) {
    const base = String(mediaFetchUrl || '').split('?')[0];
    return safeKeyPart(base).slice(-14) || 'v2';
  }

  function queueMsgMediaFetch(peerId, msgId, mediaFetchUrl, priority) {
    if (!mediaFetchUrl || !peerId || !msgId) return;
    const pid = String(peerId);
    const mid = String(msgId);
    const urlStr = String(mediaFetchUrl);
    const baseKey = pid + ':' + mid;
    const prevUrl = mediaFetchUrlByMsgKey.get(baseKey);
    const isSwap = Boolean(prevUrl && prevUrl !== urlStr);
    if (isSwap) {
      addBoundedSet(swappedMediaMsgKeys, baseKey, LIMITS.RAW_MSGS);
      fullMediaUploadedByKey.delete(baseKey);
      fullMediaPermanentFail.delete(baseKey);
    }
    setBoundedMap(mediaFetchUrlByMsgKey, baseKey, urlStr, LIMITS.RAW_MSGS, null);
    const cachedUrl = uploadedMediaUrlBySrcKey.get(baseKey + ':' + urlStr);
    if (cachedUrl) {
      if (isSwap) {
        pushSync({ kind: 'media_ready', peerId: pid, msgId: mid, mediaUrl: cachedUrl });
      }
      return;
    }
    const useTag = isSwap || swappedMediaMsgKeys.has(baseKey);
    const mediaTag = useTag ? makeMediaTag(urlStr) : '';
    const dedupKey = mediaTag ? baseKey + ':' + mediaTag : baseKey;
    if (isSwap) {
      msgMediaFetchQueue.unmark(dedupKey);
    }
    msgMediaFetchQueue.enqueue(
      dedupKey,
      { peerId: pid, msgId: mid, url: urlStr, mediaTag },
      Boolean(priority || isSwap)
    );
  }

  function queueLibMediaFetch(targetKind, itemId, workerUrl, priority) {
    if (!workerUrl || !itemId) return;
    const sid = String(itemId);
    libMediaFetchQueue.enqueue(targetKind + ':' + sid, { targetKind, itemId: sid, url: String(workerUrl) }, Boolean(priority));
  }

  /* ── Telegram Library Loader ──────────────────────────────────────────── */

  function normalizeStickerItem(st, queuePreview, priority) {
    if (!st || !st.id) return null;
    const id = String(st.id);
    setBoundedMap(stickersById, id, st, LIMITS.STICKERS, null);
    const isVideo = Boolean(st.isVideo);
    const isLottie = Boolean(st.isLottie);
    if (queuePreview) queueLibMediaFetch('sticker', id, isLottie ? 'sticker' + id + '?size=m' : 'sticker' + id, priority);
    return {
      id,
      emoji: st.emoji || '',
      isVideo,
      isLottie,
      width: Number(st.width || 128),
      height: Number(st.height || 128),
      thumbDataUri: (st.thumbnail && st.thumbnail.dataUri) || '',
      mediaUrl: '',
    };
  }

  function normalizeGifItem(g, queuePreview, priority) {
    if (!g || !g.id) return null;
    const id = String(g.id);
    setBoundedMap(gifsById, id, g, LIMITS.GIFS, null);
    if (queuePreview) queueLibMediaFetch('gif', id, 'document' + id, priority);
    return {
      id,
      width: Number(g.width || 240),
      height: Number(g.height || 180),
      duration: Number(g.duration || 0),
      thumbDataUri: (g.thumbnail && g.thumbnail.dataUri) || '',
      mediaUrl: '',
    };
  }

  function collectStickerSlice(settledEntry, maxItems, previewCount) {
    const out = [];
    if (settledEntry.status !== 'fulfilled' || !settledEntry.value || !Array.isArray(settledEntry.value.stickers)) {
      return out;
    }
    const raw = settledEntry.value.stickers;
    const limit = Math.min(raw.length, maxItems);
    for (let i = 0; i < limit; i++) {
      const item = normalizeStickerItem(raw[i], i < previewCount, false);
      if (item) out.push(item);
    }
    return out;
  }

  async function loadTelegramLibrary(force) {
    if (!workerRef || !apiFullyReady || libraryLoading || (libraryLoaded && !force)) return;
    libraryLoading = true;
    try {
      const results = await Promise.allSettled([
        callWorker('fetchAvailableReactions', []),
        callWorker('fetchSavedGifs', [{ hash: '' }]),
        callWorker('fetchFavoriteStickers', [{ hash: '' }]),
        callWorker('fetchRecentStickers', [{ hash: '' }]),
        callWorker('fetchStickerSets', [{ hash: '' }]),
      ]);

      const availableReactions = [];
      if (results[0].status === 'fulfilled' && Array.isArray(results[0].value)) {
        const seen = new Set();
        const rawReacts = results[0].value;
        for (let i = 0; i < rawReacts.length; i++) {
          const r = rawReacts[i];
          if (!r || r.isInactive) continue;
          const em = r.reaction && r.reaction.type === 'emoji' ? normalizeTelegramReactionEmoji(r.reaction.emoticon) : '';
          if (!em || seen.has(em)) continue;
          seen.add(em);
          availableReactions.push({ emoji: em, title: String(r.title || em), isPremium: Boolean(r.isPremium) });
        }
      }

      const savedGifs = [];
      if (results[1].status === 'fulfilled' && results[1].value && Array.isArray(results[1].value.gifs)) {
        const rawGifs = results[1].value.gifs;
        const limitG = Math.min(rawGifs.length, 36);
        for (let i = 0; i < limitG; i++) {
          const item = normalizeGifItem(rawGifs[i], i < 20, false);
          if (item) savedGifs.push(item);
        }
      }

      const favoriteStickers = collectStickerSlice(results[2], 30, 20);
      const recentStickers = collectStickerSlice(results[3], 30, 20);

      const stickerSets = [];
      if (results[4].status === 'fulfilled' && results[4].value && Array.isArray(results[4].value.sets)) {
        const rawSets = results[4].value.sets;
        const limitS = Math.min(rawSets.length, 40);
        for (let i = 0; i < limitS; i++) {
          const s = rawSets[i];
          if (!s || !s.id || s.isArchived || s.isEmoji) continue;
          const sid = String(s.id);
          if (i < 16 && (s.hasStaticThumb || s.hasVideoThumb || s.hasThumbnail)) {
            queueLibMediaFetch('set', sid, 'stickerSet' + sid + (s.hasStaticThumb ? '?size=s' : ''), false);
          }
          stickerSets.push({
            id: sid,
            accessHash: String(s.accessHash || ''),
            title: String(s.title || s.shortName || 'Bộ nhãn dán'),
            shortName: String(s.shortName || ''),
            count: Number(s.count || 0),
            thumbDataUri: (s.thumbnail && s.thumbnail.dataUri) || '',
            thumbUrl: '',
          });
        }
      }

      libraryLoaded = true;
      if (DEBUG_ENABLED) {
        debugLog(
          `loadLibrary OK reactions=${availableReactions.length} savedGifs=${savedGifs.length} favStickers=${favoriteStickers.length} recentStickers=${recentStickers.length} stickerSets=${stickerSets.length}`
        );
      }
      pushSync({
        kind: 'library_snapshot',
        availableReactions,
        savedGifs,
        favoriteStickers,
        recentStickers,
        stickerSets,
      });
    } catch (err) {
      if (DEBUG_ENABLED) debugLog(`loadLibrary err=${err}`);
    } finally {
      libraryLoading = false;
    }
  }

  /* ── Dialog Sync, Pagination & IndexedDB Bootstrap ────────────────────── */

  function buildUnreadIndex(resObj) {
    const byId = new Map();
    if (!resObj || typeof resObj !== 'object') return byId;
    const keys = Object.keys(resObj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'users' || k === 'messages' || k === 'threadReadStatesById') continue;
      const v = resObj[k];
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) {
          const item = v[j];
          if (item && typeof item.unreadCount === 'number') {
            const cid = String(item.chatId || item.id || '');
            if (cid && !byId.has(cid)) byId.set(cid, item.unreadCount);
          }
        }
      } else {
        const subKeys = Object.keys(v);
        for (let j = 0; j < subKeys.length; j++) {
          const sk = subKeys[j];
          if (v[sk] && typeof v[sk].unreadCount === 'number' && !byId.has(sk)) {
            byId.set(sk, v[sk].unreadCount);
          }
        }
      }
    }
    const trsById = resObj.threadReadStatesById;
    if (trsById && typeof trsById === 'object') {
      const tKeys = Object.keys(trsById);
      for (let i = 0; i < tKeys.length; i++) {
        const cid = tKeys[i];
        const slot = extractThreadReadSlot(trsById, cid);
        if (!slot) continue;
        const baseCount = typeof slot.unreadCount === 'number' ? slot.unreadCount : 0;
        const effective = Math.max(baseCount, slot.hasUnreadMark ? 1 : 0);
        if (typeof slot.unreadCount === 'number' || slot.hasUnreadMark === true) {
          byId.set(cid, effective);
        }
      }
    }
    return byId;
  }

  function processDialogsResponse(res, isArchived, queueAvatars) {
    if (!res || !Array.isArray(res.chats)) return { count: 0, ids: [] };
    if (!apiFullyReady) notifyApiReady();
    ingestNotifySettingsMap(res);
    cacheResponseEntities(res);
    ingestReadStates(res);

    const statuses = res.userStatusesById && typeof res.userStatusesById === 'object' ? res.userStatusesById : {};
    const pinnedSet = new Set(Array.isArray(res.orderedPinnedIds) ? res.orderedPinnedIds.map(String) : []);
    const unreadIndex = buildUnreadIndex(res);
    const lastMsgMap = new Map();
    const normalizedMessages = [];

    if (Array.isArray(res.messages)) {
      for (let i = 0; i < res.messages.length; i++) {
        const nm = normalizeMsg(res.messages[i]);
        if (!nm) continue;
        normalizedMessages.push(nm);
        const prev = lastMsgMap.get(nm.peerId);
        if (!prev || nm.timestamp >= prev.timestamp) lastMsgMap.set(nm.peerId, nm);
      }
    }

    const conversations = [];
    const ids = [];
    for (let i = 0; i < res.chats.length; i++) {
      const c = res.chats[i];
      if (!c || !c.id || c.isForbidden) continue;
      const peerId = String(c.id);
      ids.push(peerId);
      const st = statuses[peerId];
      conversations.push(
        buildDialogConversation(peerId, c, usersById.get(peerId), {
          lastMsg: lastMsgMap.get(peerId),
          isArchived: Boolean(isArchived || c.folderId === 1),
          unreadCount: typeof c.unreadCount === 'number' ? c.unreadCount : unreadIndex.get(peerId) || 0,
          pinned: !isArchived && pinnedSet.has(peerId),
          isOnline: Boolean(st && st.type === 'userStatusOnline'),
        })
      );
    }

    if (queueAvatars) {
      if (selfUserId) queueAvatarFetch(selfUserId, true);
      const sortedForAvatars = conversations
        .slice()
        .sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : (b.lastMessageAt || 0) - (a.lastMessageAt || 0)));
      const limitAv = Math.min(sortedForAvatars.length, 60);
      for (let i = 0; i < limitAv; i++) queueAvatarFetch(sortedForAvatars[i].peerId, i < 18);
    }

    pushSync({
      kind: 'sync_snapshot',
      selfUser: buildSelfUserPayload(false),
      conversations,
      messages: normalizedMessages,
    });
    return { count: conversations.length, ids };
  }

  async function paginateDialogFolder(isArchived, initialRes, maxPages) {
    let pageRes = initialRes;
    const seenOffsets = new Set();
    let totalFetched = 0;

    if (!pageRes) {
      pageRes = await callWorker('fetchChats', [{ limit: 100, archived: isArchived, withPinned: true }]);
      if (!pageRes || !Array.isArray(pageRes.chats)) return 0;
      totalFetched += processDialogsResponse(pageRes, isArchived, !isArchived).count;
    }

    for (let page = 1; page < maxPages; page++) {
      if (!pageRes || pageRes.isLastPage) break;
      let offsetDate = pageRes.nextOffsetDate;
      const offsetId = pageRes.nextOffsetId || 0;
      const offsetPeerId =
        pageRes.nextOffsetPeerId ||
        (pageRes.chats && pageRes.chats.length > 0 ? String(pageRes.chats[pageRes.chats.length - 1].id) : '');
      if (!offsetDate && Array.isArray(pageRes.messages) && pageRes.messages.length > 0) {
        let minDate = Infinity;
        for (let m = 0; m < pageRes.messages.length; m++) {
          const d = Number(pageRes.messages[m] && pageRes.messages[m].date);
          if (d > 0 && d < minDate) minDate = d;
        }
        if (minDate < Infinity) offsetDate = minDate;
      }
      if (!offsetDate || !offsetPeerId) break;

      const cursorKey = `${offsetDate}:${offsetId || ''}:${offsetPeerId}`;
      if (seenOffsets.has(cursorKey)) break;
      seenOffsets.add(cursorKey);

      const offsetPeer = resolveChatForWorker(offsetPeerId);
      if (!offsetPeer) break;

      await sleepMs(140);
      pageRes = await callWorker('fetchChats', [
        { limit: 100, archived: isArchived, withPinned: false, offsetDate, offsetId, offsetPeer },
      ]);
      if (!pageRes || !Array.isArray(pageRes.chats) || pageRes.chats.length === 0) break;
      const info = processDialogsResponse(pageRes, isArchived, page <= 2 && !isArchived);
      totalFetched += info.count;
      if (DEBUG_ENABLED) {
        debugLog(
          `paginate archived=${isArchived} page=${page + 1} got=${info.count} total=${totalFetched} totalChatCount=${pageRes.totalChatCount || '?'}`
        );
      }
    }
    return totalFetched;
  }

  async function syncAllDialogsInBackground(firstActiveRes) {
    if (fullSyncInFlight) return;
    fullSyncInFlight = true;
    try {
      const moreActive = await paginateDialogFolder(false, firstActiveRes, 25);
      await sleepMs(180);
      const archivedCount = await paginateDialogFolder(true, null, 15);
      fullSyncDone = true;
      if (DEBUG_ENABLED) debugLog(`fullDialogSync done extraActive=${moreActive} archived=${archivedCount}`);
    } catch (err) {
      if (DEBUG_ENABLED) debugLog(`fullDialogSync err=${errorText(err)}`);
    } finally {
      fullSyncInFlight = false;
    }
  }

  async function syncFromWorker(isPeriodic, force) {
    if (!workerRef) return;
    if (syncInFlight && syncInFlightPromise) return syncInFlightPromise;
    if (!force && Date.now() - lastSyncMs < 4000) return;
    syncInFlight = true;
    syncInFlightPromise = (async () => {
      try {
        const res = await callWorker('fetchChats', [{ limit: isPeriodic ? 40 : 100, withPinned: true }]);
        lastSyncMs = Date.now();
        if (!res || !Array.isArray(res.chats)) return;
        processDialogsResponse(res, false, true);
        if (!isPeriodic && (force || !fullSyncDone)) {
          syncAllDialogsInBackground(res);
          loadChatFoldersInternal();
        }
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`syncFromWorker err=${errorText(err)}`);
      } finally {
        syncInFlight = false;
        syncInFlightPromise = null;
      }
    })();
    return syncInFlightPromise;
  }

  function scheduleStartupSync(delayMs, force) {
    if (startupSyncTimer) {
      if (!force) return;
      clearTimeout(startupSyncTimer);
    }
    startupSyncTimer = setTimeout(() => {
      startupSyncTimer = null;
      syncFromWorker(false, Boolean(force && lastSyncMs === 0));
    }, Math.max(0, Number(delayMs) || 0));
  }

  function scheduleLibraryLoad(delayMs) {
    if (libraryLoaded || libraryLoading || libraryLoadTimer) return;
    libraryLoadTimer = setTimeout(() => {
      libraryLoadTimer = null;
      loadTelegramLibrary(false);
    }, Math.max(0, Number(delayMs) || 0));
  }

  function appendUniqueIds(target, seen, list) {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const id = String(list[i]);
      if (!seen.has(id)) {
        seen.add(id);
        target.push(id);
      }
    }
  }

  async function syncFromIndexedDb() {
    try {
      if (!window.indexedDB || typeof window.indexedDB.databases !== 'function') return;
      const dbs = await window.indexedDB.databases();
      if (!Array.isArray(dbs) || !dbs.some((d) => d && d.name === 'tt-data')) return;

      const req = window.indexedDB.open('tt-data');
      req.onsuccess = () => {
        const db = req.result;
        try {
          if (!db.objectStoreNames || db.objectStoreNames.length === 0) {
            db.close();
            return;
          }
          const storeName = db.objectStoreNames[0];
          const getReq = db.transaction(storeName, 'readonly').objectStore(storeName).get('tt-global-state');
          getReq.onerror = () => { try { db.close(); } catch (_) {} };
          getReq.onsuccess = () => {
            const gs = getReq.result;
            db.close();
            if (!gs || typeof gs !== 'object') return;
            if (gs.currentUserId) selfUserId = String(gs.currentUserId);
            if (gs.chats && gs.chats.notifyExceptionById) ingestNotifyMap(gs.chats.notifyExceptionById);
            if (gs.users && gs.users.byId) cacheEntitiesAny(gs.users.byId, cacheUser);
            if (gs.chats && gs.chats.byId) cacheEntitiesAny(gs.chats.byId, cacheChat);

            const cMap = (gs.chats && gs.chats.byId) || {};
            const activeArr = (gs.chats && gs.chats.listIds && Array.isArray(gs.chats.listIds.active) && gs.chats.listIds.active) || [];
            const archivedArr = (gs.chats && gs.chats.listIds && Array.isArray(gs.chats.listIds.archived) && gs.chats.listIds.archived) || [];
            const archivedSet = new Set(archivedArr.map(String));
            const seenIds = new Set();
            const allIds = [];
            appendUniqueIds(allIds, seenIds, activeArr);
            appendUniqueIds(allIds, seenIds, archivedArr);
            appendUniqueIds(allIds, seenIds, Object.keys(cMap));
            if (!allIds.length) return;

            const pinnedArr = (gs.chats && gs.chats.orderedPinnedIds && gs.chats.orderedPinnedIds.active) || [];
            const pinnedSet = new Set(Array.isArray(pinnedArr) ? pinnedArr.map(String) : []);
            const msgByChat = (gs.messages && gs.messages.byChatId) || {};
            const readByChat = (gs.threadReadStates && gs.threadReadStates.byId) || {};
            const fullUsersById = (gs.users && gs.users.fullInfoById) || {};
            const conversations = [];
            const messages = [];

            for (let i = 0; i < allIds.length; i++) {
              const peerId = allIds[i];
              const c = chatsById.get(peerId);
              if (!c || c.isForbidden) continue;
              const rs = extractThreadReadSlot(readByChat, peerId);
              recordReadOutbox(peerId, extractReadOutboxId(rs, c));
              let latest = null;
              const bucket = msgByChat[peerId] && msgByChat[peerId].byId;
              if (bucket && typeof bucket === 'object') {
                const rawList = Object.values(bucket);
                rawList.sort((a, b) => (a.date || 0) - (b.date || 0) || (Number(a.id) || 0) - (Number(b.id) || 0));
                for (let j = Math.max(0, rawList.length - 20); j < rawList.length; j++) {
                  const nm = normalizeMsg(rawList[j]);
                  if (nm) {
                    messages.push(nm);
                    if (!latest || nm.timestamp >= latest.timestamp) latest = nm;
                  }
                }
              }
              const baseUnread =
                rs && typeof rs.unreadCount === 'number'
                  ? rs.unreadCount
                  : typeof c.unreadCount === 'number'
                    ? c.unreadCount
                    : 0;
              const unread = Math.max(baseUnread, rs && rs.hasUnreadMark ? 1 : 0);
              const isArch = archivedSet.has(peerId) || c.folderId === 1;
              const cachedBotInfo = normalizeBotInfo(fullUsersById[peerId] && fullUsersById[peerId].botInfo);
              conversations.push(
                buildDialogConversation(peerId, c, usersById.get(peerId), {
                  lastMsg: latest,
                  isArchived: isArch,
                  unreadCount: unread,
                  pinned: !isArch && pinnedSet.has(peerId),
                  botInfo: cachedBotInfo,
                })
              );
            }

            if (conversations.length > 0 || selfUserId) {
              activateHeadlessLowMemoryMode();
              pushSync({
                kind: 'sync_snapshot',
                selfUser: buildSelfUserPayload(true),
                conversations,
                messages,
              });
            }
          };
        } catch (_) {
          try { db.close(); } catch (_) {}
        }
      };
    } catch (_) {}
  }

  /* ── Typing Status Parsing & Realtime Worker Updates ──────────────────── */

  const TYPING_ACTION_RULES = [
    ['uploadphoto', 'uploadPhoto'],
    ['uploadvideo', 'uploadVideo'],
    ['recordvideo', 'recordVideo'],
    ['recordround', 'recordVideo'],
    ['recordaudio', 'recordAudio'],
    ['recordvoice', 'recordAudio'],
    ['uploadaudio', 'uploadAudio'],
    ['uploadvoice', 'uploadAudio'],
    ['uploadfile', 'uploadFile'],
    ['uploaddocument', 'uploadFile'],
    ['choosesticker', 'chooseSticker'],
  ];

  function parseTypingAction(rawStatus) {
    if (!rawStatus) return { actionType: 'typing', active: false };
    let raw = rawStatus.type || rawStatus.action || rawStatus._ || '';
    if (raw && typeof raw === 'object') raw = raw.type || raw._ || raw.action || '';
    const norm = String(raw || '').trim().toLowerCase().replace(/_/g, '');
    if (!norm || norm.includes('cancel')) return { actionType: 'typing', active: false };
    for (let i = 0; i < TYPING_ACTION_RULES.length; i++) {
      if (norm.includes(TYPING_ACTION_RULES[i][0])) {
        return { actionType: TYPING_ACTION_RULES[i][1], active: true };
      }
    }
    return { actionType: 'typing', active: true };
  }

  function buildMessageConversationPatch(peerId) {
    const c = chatsById.get(peerId);
    if (!c) return null;
    const u = usersById.get(peerId);
    const conversation = buildConversationBase(peerId, c, u);
    conversation.isArchived = c.folderId === 1;
    conversation.isMuted = isPeerMuted(peerId, c);
    const outboxMax = readOutboxMaxIdByChat.get(peerId) || 0;
    if (outboxMax > 0) conversation.readOutboxMaxId = outboxMax;
    return conversation;
  }

  function isCallbackPending(cacheKey) {
    const startedAt = pendingCallbackMsgKeys.get(cacheKey);
    if (!startedAt) return false;
    if (Date.now() - startedAt > 15000) {
      pendingCallbackMsgKeys.delete(cacheKey);
      return false;
    }
    return true;
  }

  function emitNormalizedMessage(raw, isFromNew, replaceLocalId, isFullEdit, silent) {
    const nm = normalizeMsg(raw, isFullEdit, false, false);
    if (!nm) return;
    if (replaceLocalId !== undefined && replaceLocalId !== null) {
      const localStr = String(replaceLocalId);
      nm.replaceLocalId = localStr;
      if (localStr !== nm.id) evictDeletedMessageCaches(nm.peerId, [localStr]);
    }
    if (!nm.isSelf && !isFullEdit && lastTypingSenderByChat.get(nm.peerId) === nm.senderId) {
      lastTypingSenderByChat.delete(nm.peerId);
    }
    if (nm.senderId) queueAvatarFetch(nm.senderId, false);
    pushSync({
      kind: 'new_message',
      isFullEdit: Boolean(isFullEdit),
      silent: Boolean(silent),
      incrementUnread: Boolean(isFromNew) && !nm.isSelf && !isFullEdit,
      conversation: buildMessageConversationPatch(nm.peerId),
      message: nm,
    });
    if (nm.mediaFetchUrl) queueMsgMediaFetch(nm.peerId, nm.id, nm.mediaFetchUrl, true);
  }

  function emitEditedMessage(raw, isFullEdit, inlineButtonsUpdated, callbackDone) {
    const nm = normalizeMsg(raw, isFullEdit, true, inlineButtonsUpdated);
    if (!nm) return;
    if (nm.senderId) queueAvatarFetch(nm.senderId, false);
    pushSync({
      kind: 'message_updated',
      peerId: nm.peerId,
      isFullEdit: Boolean(isFullEdit),
      callbackDone: Boolean(callbackDone),
      conversation: buildMessageConversationPatch(nm.peerId),
      message: nm,
    });
    if (nm.mediaFetchUrl) queueMsgMediaFetch(nm.peerId, nm.id, nm.mediaFetchUrl, true);
  }

  function handleWorkerUpdate(upd) {
    if (!upd || typeof upd !== 'object') return;
    const t = upd['@type'];
    if (DEBUG_ENABLED && dbgUpdateCount < 35) {
      dbgUpdateCount++;
      debugLog(`upd #${dbgUpdateCount} @type=${t} chatId=${upd.chatId || upd.id || ''}`);
    }
    switch (t) {
      case 'updateApiReady': {
        notifyApiReady();
        if (isSessionAuthenticated) {
          reportOnlineStatus(true, true);
          scheduleStartupSync(250, true);
          scheduleLibraryLoad(3200);
        }
        break;
      }
      case 'updateAuthorizationState': {
        if (upd.authorizationState === 'authorizationStateWaitQrCode') {
          isSessionAuthenticated = false;
          lastQrDataUrl = '';
          const existingStyle = document.getElementById('zt-headless-style');
          if (existingStyle && existingStyle.parentNode) existingStyle.parentNode.removeChild(existingStyle);
          pushSync({ kind: 'auth_state', state: 'wait_qr' });
          startQrWatcher();
        } else if (upd.authorizationState === 'authorizationStateReady') {
          activateHeadlessLowMemoryMode();
          pushSync({ kind: 'auth_state', state: 'ready' });
          if (apiFullyReady) {
            reportOnlineStatus(true, true);
            scheduleLibraryLoad(3200);
          }
          scheduleStartupSync(450, true);
        }
        break;
      }
      case 'updateCurrentUser': {
        if (upd.currentUser) {
          cacheUser(Object.assign({}, upd.currentUser, { isSelf: true }));
          queueAvatarFetch(String(upd.currentUser.id), true);
          scheduleStartupSync(300, false);
        }
        break;
      }
      case 'updateEntities':
        cacheResponseEntities(upd);
        break;
      case 'updateUser':
        if (upd.user) cacheUser(Object.assign({ id: upd.id }, upd.user));
        break;
      case 'updateUsers':
        if (upd.users) cacheEntitiesAny(upd.users, cacheUser);
        break;
      case 'updateUserFullInfo': {
        if (upd.id && upd.fullInfo && upd.fullInfo.botInfo) {
          emitBotInfo(String(upd.id), upd.fullInfo.botInfo, false);
        }
        break;
      }
      case 'updateBotCommands': {
        const botId = String(upd.botId || '');
        if (botId && Array.isArray(upd.commands) && (!upd.chatId || String(upd.chatId) === botId)) {
          emitBotInfo(botId, { commands: upd.commands }, true);
        }
        break;
      }
      case 'updateChat': {
        if (upd.chat) {
          const cid = String(upd.id || upd.chat.id || '');
          const prevChat = cid ? chatsById.get(cid) : null;
          const merged = cacheChat(Object.assign({ id: upd.id }, upd.chat));
          if (merged && prevChat && typeof upd.chat.folderId === 'number' && prevChat.folderId !== merged.folderId) {
            pushSync({ kind: 'chat_archived_updated', peerId: String(merged.id), isArchived: merged.folderId === 1 });
          }
          if (cid) {
            const outboxMax = extractReadOutboxId(null, upd.chat);
            if (outboxMax > 0 && recordReadOutbox(cid, outboxMax)) {
              pushSync({ kind: 'read_outbox', peerId: cid, readOutboxMaxId: outboxMax });
            }
          }
        }
        break;
      }
      case 'updateChats':
        if (upd.chats) cacheEntitiesAny(upd.chats, cacheChat);
        break;
      case 'updateChatNotifySettings': {
        const pidRaw = upd.id || upd.chatId;
        const ns = upd.notifySettings || upd.settings;
        if (pidRaw && ns) {
          const pid = String(pidRaw);
          setBoundedMap(notifyById, pid, ns, LIMITS.NOTIFY, null);
          pushSync({ kind: 'mute_state', peerId: pid, isMuted: isPeerMuted(pid, chatsById.get(pid)) });
        }
        break;
      }
      case 'updateChatPinned': {
        if (upd.id !== undefined) {
          const pid = String(upd.id);
          const c = chatsById.get(pid);
          if (c) c.isPinned = Boolean(upd.isPinned);
          pushSync({ kind: 'chat_pinned_updated', peerId: pid, pinned: Boolean(upd.isPinned) });
        }
        break;
      }
      case 'updateChatReadOutbox': {
        const pid = String(upd.chatId || upd.id || '');
        const outboxMax = parseTelegramMsgId(upd.maxId || upd.lastReadOutboxMessageId || upd.readOutboxMaxId);
        if (pid && outboxMax > 0 && recordReadOutbox(pid, outboxMax)) {
          pushSync({ kind: 'read_outbox', peerId: pid, readOutboxMaxId: outboxMax });
        }
        break;
      }
      case 'updateThreadReadState': {
        if (upd.chatId && upd.readState && (upd.threadId === undefined || upd.threadId === -1)) {
          const pid = String(upd.chatId);
          const rs = upd.readState;
          const hasCount = typeof rs.unreadCount === 'number';
          const hasMark = typeof rs.hasUnreadMark === 'boolean';
          const outboxMax = extractReadOutboxId(rs, null);
          const outboxAdvanced = outboxMax > 0 && recordReadOutbox(pid, outboxMax);
          if (hasCount || hasMark) {
            const effective = hasCount
              ? Math.max(rs.unreadCount, rs.hasUnreadMark ? 1 : 0)
              : rs.hasUnreadMark
                ? 1
                : 0;
            const payload = { kind: 'read_state', peerId: pid, unreadCount: effective };
            if (outboxAdvanced) payload.readOutboxMaxId = outboxMax;
            pushSync(payload);
          } else if (outboxAdvanced) {
            pushSync({ kind: 'read_outbox', peerId: pid, readOutboxMaxId: outboxMax });
          }
        }
        break;
      }
      case 'updateMessage': {
        if (!upd.message || upd.id === undefined || !upd.chatId) break;
        const chatId = String(upd.chatId);
        const msgId = String(upd.id);
        const cacheKey = chatId + ':' + msgId;
        const m = upd.message;
        const hasContent = Boolean(m.content);
        const hasReplyMarkup = Object.prototype.hasOwnProperty.call(m, 'replyMarkup');
        const hasInlineProp =
          Object.prototype.hasOwnProperty.call(m, 'inlineButtons') ||
          Boolean(
            hasReplyMarkup &&
              m.replyMarkup &&
              Object.prototype.hasOwnProperty.call(m.replyMarkup, 'inlineButtons')
          );
        const hasKbProp =
          Object.prototype.hasOwnProperty.call(m, 'keyboardButtons') ||
          Boolean(m.shouldHideKeyboardButtons) ||
          Boolean(
            hasReplyMarkup &&
              m.replyMarkup &&
              (Object.prototype.hasOwnProperty.call(m.replyMarkup, 'keyboardButtons') ||
                m.replyMarkup.type === 'replyKeyboardHide')
          );

        if (!upd.isFull && !upd.isFromNew && !hasContent && !hasInlineProp && !hasKbProp && !hasReplyMarkup) {
          if (m.reactions) {
            pushSync({
              kind: 'reactions_updated',
              peerId: chatId,
              msgId,
              reactions: extractReactions(m.reactions),
            });
          }
          break;
        }

        const prevRaw = rawMessagesByKey.get(cacheKey) || null;
        let mergedRaw;
        if (upd.isFull) {
          mergedRaw = Object.assign({ id: upd.id, chatId: upd.chatId }, m);
          if (prevRaw) {
            if (mergedRaw.isOutgoing === undefined && prevRaw.isOutgoing !== undefined) {
              mergedRaw.isOutgoing = prevRaw.isOutgoing;
            }
            if (!mergedRaw.date && prevRaw.date) mergedRaw.date = prevRaw.date;
            if (!mergedRaw.senderId && prevRaw.senderId) mergedRaw.senderId = prevRaw.senderId;
            if (mergedRaw.replyInfo === undefined && prevRaw.replyInfo !== undefined) {
              mergedRaw.replyInfo = prevRaw.replyInfo;
            }
          }
        } else {
          mergedRaw = prevRaw
            ? Object.assign({}, prevRaw, m, { id: upd.id, chatId: upd.chatId })
            : Object.assign({ id: upd.id, chatId: upd.chatId }, m);
          if (hasReplyMarkup && !Object.prototype.hasOwnProperty.call(m, 'inlineButtons')) {
            mergedRaw.inlineButtons =
              m.replyMarkup && m.replyMarkup.inlineButtons !== undefined
                ? m.replyMarkup.inlineButtons
                : undefined;
          }
          if (hasReplyMarkup && !Object.prototype.hasOwnProperty.call(m, 'keyboardButtons')) {
            mergedRaw.keyboardButtons =
              m.replyMarkup && m.replyMarkup.keyboardButtons !== undefined
                ? m.replyMarkup.keyboardButtons
                : undefined;
          }
        }

        if (upd.isFromNew) {
          emitNormalizedMessage(mergedRaw, true, null, false);
        } else {
          const callbackDone = isCallbackPending(cacheKey);
          if (callbackDone) pendingCallbackMsgKeys.delete(cacheKey);
          emitEditedMessage(mergedRaw, Boolean(upd.isFull), hasInlineProp || hasReplyMarkup, callbackDone);
        }
        break;
      }
      case 'updateChatLastMessage': {
        if (upd.lastMessage) {
          emitNormalizedMessage(Object.assign({ chatId: upd.id }, upd.lastMessage), false, null, false, true);
        }
        break;
      }
      case 'newMessage':
      case 'updateMessageSendSucceeded': {
        const raw = upd.message
          ? Object.assign({ chatId: upd.chatId }, upd.message)
          : upd.id !== undefined && upd.chatId
            ? upd
            : null;
        if (raw) emitNormalizedMessage(raw, false, t === 'updateMessageSendSucceeded' ? upd.localId : null);
        break;
      }
      case 'updateMessageReactions': {
        if (upd.chatId && upd.id !== undefined && upd.reactions) {
          pushSync({
            kind: 'reactions_updated',
            peerId: String(upd.chatId),
            msgId: String(upd.id),
            reactions: extractReactions(upd.reactions),
          });
        }
        break;
      }
      case 'updateChatTypingStatus': {
        const chatIdRaw = upd.id || upd.chatId;
        if (!chatIdRaw) break;
        const chatId = String(chatIdRaw);
        const ts = upd.typingStatus;
        const parsed = parseTypingAction(ts || (upd.action ? upd : null));
        const explicitUid = (ts && (ts.userId || ts.peerId)) || upd.peerId || upd.userId;
        const uid = explicitUid
          ? String(explicitUid)
          : parsed.active
            ? chatId
            : lastTypingSenderByChat.get(chatId) || chatId;
        if (uid && selfUserId && uid === selfUserId) break;
        if (parsed.active) setBoundedMap(lastTypingSenderByChat, chatId, uid, LIMITS.TYPING_TRACK, null);
        else lastTypingSenderByChat.delete(chatId);
        const u = uid ? usersById.get(uid) : null;
        const c = chatsById.get(chatId);
        const senderChat = !u && uid && uid !== chatId ? chatsById.get(uid) : null;
        const senderName = u
          ? userDisplayName(u)
          : senderChat && senderChat.title
            ? senderChat.title
            : !chatId.startsWith('-') && c && c.title
              ? c.title
              : '';
        if (DEBUG_ENABLED) {
          debugLog(`typing chat=${chatId} sender=${uid} (${senderName}) type=${parsed.actionType} active=${parsed.active}`);
        }
        pushSync({
          kind: 'typing',
          peerId: chatId,
          senderId: uid,
          senderName,
          actionType: parsed.actionType,
          active: parsed.active,
        });
        break;
      }
      case 'updateUserStatus': {
        if (upd.userId && upd.status) {
          pushSync({ kind: 'user_status', peerId: String(upd.userId), isOnline: upd.status.type === 'userStatusOnline' });
        }
        break;
      }
      case 'deleteMessages': {
        if (Array.isArray(upd.ids) && upd.ids.length > 0) {
          const delPeer = upd.chatId ? String(upd.chatId) : '';
          const delIds = upd.ids.map(String);
          evictDeletedMessageCaches(delPeer, delIds);
          pushSync({ kind: 'messages_deleted', peerId: delPeer, msgIds: delIds });
        }
        break;
      }
      case 'updateMessageSendFailed':
      case 'updateScheduledMessageSendFailed': {
        pushSendFailed(
          upd.chatId ? String(upd.chatId) : '',
          humanizeTelegramError(upd.error, 'Telegram từ chối gửi tin nhắn vào hội thoại này.'),
          upd.localId !== undefined ? String(upd.localId) : ''
        );
        break;
      }
    }
  }

  function attachWorker(worker) {
    if (!worker || worker.__ztHooked) return;
    worker.__ztHooked = true;
    workerRef = worker;
    if (DEBUG_ENABLED) debugLog(`attachWorker hooked! href=${location.href}`);

    worker.addEventListener('message', (ev) => {
      const payloads = ev && ev.data && ev.data.payloads;
      if (!Array.isArray(payloads)) return;
      for (let i = 0; i < payloads.length; i++) {
        const p = payloads[i];
        if (!p) continue;
        if (p.type === 'methodResponse') {
          if (!workerApiReady) notifyWorkerReady();
          if (p.messageId && pendingCalls.has(p.messageId)) {
            const entry = pendingCalls.get(p.messageId);
            pendingCalls.delete(p.messageId);
            if (p.error) entry.reject(p.error);
            else entry.resolve(p.response);
          }
        } else if (p.type === 'updates' && Array.isArray(p.updates)) {
          if (!workerApiReady) notifyWorkerReady();
          for (let j = 0; j < p.updates.length; j++) handleWorkerUpdate(p.updates[j]);
        }
      }
    });

    if (!initialWorkerSynced) {
      initialWorkerSynced = true;
      scheduleStartupSync(1500, false);
      setInterval(() => {
        if (isSessionAuthenticated && workerRef && apiFullyReady && desiredOnlineState) reportOnlineStatus(true, false);
      }, 50000);
      setInterval(() => {
        if (isSessionAuthenticated && workerRef && apiFullyReady) syncFromWorker(true, false);
      }, 90000);
    }
  }

  function isSkippableObject(node) {
    return (
      !node ||
      typeof node !== 'object' ||
      ArrayBuffer.isView(node) ||
      node instanceof ArrayBuffer ||
      (typeof Blob !== 'undefined' && node instanceof Blob)
    );
  }

  function patchInitPayload(node, depth, workerInstance) {
    if (depth > 5 || isSkippableObject(node)) return;
    if (node.type === 'initApi' && workerInstance) attachWorker(workerInstance);
    if ('isWebmSupported' in node && 'maxBufferSize' in node) {
      if (workerInstance) attachWorker(workerInstance);
      if (!node.sessionData && !node.dcId) {
        node.dcId = 5;
        startQrWatcher();
      } else if (node.sessionData) {
        activateHeadlessLowMemoryMode();
        scheduleStartupSync(1200, false);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) patchInitPayload(node[i], depth + 1, workerInstance);
    } else {
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) patchInitPayload(node[keys[i]], depth + 1, workerInstance);
    }
  }

  function mayContainInitApi(message) {
    if (isSkippableObject(message)) return false;
    if (message.type === 'initApi' || 'isWebmSupported' in message) return true;
    if (Array.isArray(message.payloads)) {
      for (let i = 0; i < message.payloads.length; i++) {
        const p = message.payloads[i];
        if (p && (p.type === 'initApi' || 'isWebmSupported' in p)) return true;
      }
    }
    return false;
  }

  Worker.prototype.postMessage = function (message, transfer) {
    if (!this.__ztHooked || mayContainInitApi(message)) {
      try { patchInitPayload(message, 0, this); } catch (_) {}
    }
    return arguments.length > 1 ? origPost.call(this, message, transfer) : origPost.call(this, message);
  };

  /* ── Shared Action Helpers ────────────────────────────────────────────── */

  async function ensureFullChat(peerId) {
    const id = String(peerId);
    if (!workerRef || !apiFullyReady) await waitForApiReady(14000);
    if (!workerRef) return null;
    let chat = resolveChatForWorker(id);
    if (needsFullAccessHash(id, chat)) {
      await (syncInFlightPromise || syncFromWorker(false, true));
      chat = resolveChatForWorker(id);
    }
    if (needsFullAccessHash(id, chat) && fullSyncInFlight) {
      const deadline = Date.now() + 6000;
      while (fullSyncInFlight && Date.now() < deadline) {
        await sleepMs(250);
        chat = resolveChatForWorker(id);
        if (!needsFullAccessHash(id, chat)) break;
      }
    }
    return chat;
  }

  async function syncPinnedMessagesForChat(peerId, chat) {
    const pinRes = await callWorker('fetchPinnedMessages', [{ chat, threadId: -1 }]);
    if (!pinRes) return;
    cacheResponseEntities(pinRes);
    pushSync({ kind: 'pinned_messages_ready', peerId, messages: normalizeMessageList(pinRes.messages, 20) });
  }

  async function loadChatFoldersInternal() {
    try {
      if (!workerRef || !apiFullyReady) await waitForApiReady(14000);
      if (!workerRef) return;
      const res = await callWorker('fetchChatFolders', []);
      if (!res || !res.byId) return;
      const ordered = Array.isArray(res.orderedIds) ? res.orderedIds : Object.keys(res.byId).map(Number);
      const folders = [];
      for (let i = 0; i < ordered.length; i++) {
        const fid = ordered[i];
        if (!fid || fid === 0) continue;
        const f = res.byId[fid] || res.byId[String(fid)];
        if (!f) continue;
        const rawTitle = f.title;
        const title =
          typeof rawTitle === 'string'
            ? rawTitle
            : rawTitle && typeof rawTitle.text === 'string'
              ? rawTitle.text
              : 'Thư mục #' + fid;
        folders.push({
          id: Number(f.id || fid),
          title,
          emoticon: f.emoticon ? String(f.emoticon) : '',
          includedChatIds: Array.isArray(f.includedChatIds) ? f.includedChatIds.map(String) : [],
          excludedChatIds: Array.isArray(f.excludedChatIds) ? f.excludedChatIds.map(String) : [],
          pinnedChatIds: Array.isArray(f.pinnedChatIds) ? f.pinnedChatIds.map(String) : [],
          contacts: Boolean(f.contacts),
          nonContacts: Boolean(f.nonContacts),
          groups: Boolean(f.groups),
          channels: Boolean(f.channels),
          bots: Boolean(f.bots),
          excludeMuted: Boolean(f.excludeMuted),
          excludeRead: Boolean(f.excludeRead),
          excludeArchived: Boolean(f.excludeArchived),
        });
      }
      if (DEBUG_ENABLED) debugLog(`fetchChatFolders count=${folders.length}`);
      pushSync({ kind: 'folders_ready', folders });
    } catch (err) {
      if (DEBUG_ENABLED) debugLog(`fetchChatFolders err=${errorText(err)}`);
    }
  }

  function normalizeBotInfo(bi) {
    if (!bi || typeof bi !== 'object') return null;
    const rawCmds = Array.isArray(bi.commands) ? bi.commands : [];
    const commands = [];
    for (let i = 0; i < rawCmds.length; i++) {
      const c = rawCmds[i];
      if (!c || !c.command) continue;
      const cmd = String(c.command).replace(/^\/+/, '').trim();
      if (!cmd) continue;
      commands.push({ command: cmd, description: String(c.description || '') });
    }
    const rawMb = bi.menuButton;
    const menuButton =
      rawMb && typeof rawMb === 'object'
        ? {
            type: String(rawMb.type || (rawMb.url ? 'webApp' : 'commands')),
            text: rawMb.text ? String(rawMb.text) : '',
            url: rawMb.url ? String(rawMb.url) : '',
          }
        : { type: 'commands', text: '', url: '' };
    return {
      description: String(bi.description || ''),
      commands,
      menuButton,
    };
  }

  function emitBotInfo(peerId, rawBotInfo, onlyCommands) {
    const id = String(peerId || '');
    if (!id || id.startsWith('-')) return;
    const info = normalizeBotInfo(rawBotInfo);
    if (!info) return;
    addBoundedSet(botInfoFetched, id, LIMITS.BOT_INFO);
    if (DEBUG_ENABLED) {
      debugLog(`botInfo peer=${id} cmds=${info.commands.length} menu=${info.menuButton.type} onlyCmds=${Boolean(onlyCommands)}`);
    }
    pushSync({
      kind: 'bot_info_ready',
      peerId: id,
      onlyCommands: Boolean(onlyCommands),
      description: info.description,
      commands: info.commands,
      menuButton: info.menuButton,
    });
  }

  async function fetchBotInfoInternal(peerId, force) {
    const id = String(peerId);
    if (!id || id.startsWith('-') || botInfoInFlight.has(id) || (!force && botInfoFetched.has(id))) return;
    const chat = await ensureFullChat(id);
    const u = usersById.get(id);
    if (!chat || (!isBotPeer(u) && !force)) return;
    botInfoInFlight.add(id);
    try {
      const res = await callWorker(
        'fetchFullUser',
        [{ id, accessHash: chat.accessHash || (u && u.accessHash) || '' }],
        false,
        true
      );
      if (!res) return;
      if (res.user) cacheUser(res.user);
      const bi = (res.fullInfo && res.fullInfo.botInfo) || res.botInfo || null;
      if (bi) {
        emitBotInfo(id, bi, false);
      } else if (isBotPeer(res.user || usersById.get(id))) {
        emitBotInfo(id, { description: (res.fullInfo && res.fullInfo.bio) || '', commands: [] }, false);
      } else {
        addBoundedSet(botInfoFetched, id, LIMITS.BOT_INFO);
      }
    } catch (err) {
      botInfoFetched.delete(id);
      if (DEBUG_ENABLED) debugLog(`fetchBotInfo err peer=${id} ${err}`);
    } finally {
      botInfoInFlight.delete(id);
    }
  }

  async function hydrateFullMediaUrl(chat, cacheKey, numId) {
    if (!Number.isInteger(numId) || numId <= 0) return null;
    try {
      const fetched = await callWorker('fetchMessage', [{ chat, messageId: numId }]);
      if (!fetched || !fetched.message) return null;
      setBoundedMap(rawMessagesByKey, cacheKey, fetched.message, LIMITS.RAW_MSGS, null);
      const parsed = extractMsgContent(fetched.message);
      const url = parsed.fullMediaFetchUrl || parsed.mediaFetchUrl || null;
      if (url) setBoundedMap(fullMediaUrlByMsgKey, cacheKey, url, LIMITS.FULL_MEDIA_URLS, null);
      return url;
    } catch (err) {
      if (DEBUG_ENABLED) debugLog(`hydrateFullMediaUrl err key=${cacheKey} ${errorText(err)}`);
      return null;
    }
  }

  async function sendCachedMediaAttachment(peerId, cacheMap, itemId, fieldName, replyToId, notFoundMsg, failMsg) {
    const id = String(peerId);
    try {
      const chat = await ensureFullChat(id);
      const item = cacheMap.get(String(itemId));
      if (!chat || !item) throw new Error(notFoundMsg);
      if (!canPostToChat(chat)) throw new Error('Kênh thông báo chỉ đọc.');
      const payload = { chat, [fieldName]: item };
      const replyInfo = makeReplyInfo(replyToId);
      if (replyInfo) payload.replyInfo = replyInfo;
      await callWorker('sendMessage', [payload], false, true);
    } catch (err) {
      pushSendFailed(id, humanizeTelegramError(err, failMsg), '');
    }
  }

  /* ── Public Bridge API (window.__ZT_TG_BRIDGE__) ──────────────────────── */

  window.__ZT_TG_BRIDGE__ = {
    syncNow: () => syncFromWorker(false, true),

    fetchHistory: (peerId, limit) => {
      const id = String(peerId || '');
      if (!id) return Promise.resolve();
      const existing = historyFetchInFlight.get(id);
      if (existing) return existing;
      const run = (async () => {
        try {
          const chat = await ensureFullChat(id);
          if (!chat) return;
          queueAvatarFetch(id, true);
          if (isBotPeer(usersById.get(id))) fetchBotInfoInternal(id, false);
          const msgPromise = callWorker('fetchMessages', [{ chat, threadId: -1, limit: limit || 50 }], false, true);
          syncPinnedMessagesForChat(id, chat).catch(() => {});
          const res = await msgPromise;
          if (!res) return;
          const list = processHistoryMessages(id, res, 16, 25, true);
          if (isBotPeer(usersById.get(id)) && !botInfoFetched.has(id)) {
            fetchBotInfoInternal(id, false);
          }
          if (DEBUG_ENABLED) {
            let inlineCount = 0;
            let kbCount = 0;
            for (let i = 0; i < list.length; i++) {
              if (list[i].inlineButtons.length) inlineCount++;
              if (list[i].keyboardButtons.length) kbCount++;
            }
            debugLog(`fetchHistory peer=${id} count=${list.length} inline=${inlineCount} kb=${kbCount}`);
          }
          pushSync({ kind: 'history_batch', peerId: id, messages: list });
        } catch (err) {
          if (DEBUG_ENABLED) debugLog(`fetchHistory err peer=${id} ${err}`);
        } finally {
          if (historyFetchInFlight.get(id) === run) historyFetchInFlight.delete(id);
        }
      })();
      historyFetchInFlight.set(id, run);
      return run;
    },

    fetchOlderHistory: async (peerId, offsetId, limit) => {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) {
          pushSync({ kind: 'older_history_batch', peerId: id, messages: [], hasMore: false });
          return;
        }
        const off = parseTelegramMsgId(offsetId);
        const res = await callWorker('fetchMessages', [
          { chat, threadId: -1, offsetId: off > 0 ? off : undefined, limit: limit || 40 },
        ]);
        if (!res) {
          pushSync({ kind: 'older_history_batch', peerId: id, messages: [], hasMore: false });
          return;
        }
        const list = processHistoryMessages(id, res, 12, 0, false);
        if (DEBUG_ENABLED) debugLog(`fetchOlderHistory peer=${id} offset=${off} got=${list.length}`);
        pushSync({
          kind: 'older_history_batch',
          peerId: id,
          messages: list,
          hasMore: list.length >= Math.min(20, limit || 40),
        });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`fetchOlderHistory err=${err}`);
        pushSync({ kind: 'older_history_batch', peerId: id, messages: [], hasMore: false });
      }
    },

    editMessage: async (peerId, messageId, newText) => {
      const id = String(peerId);
      const numId = parseTelegramMsgId(messageId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat || !numId) {
          throw new Error('Không tìm thấy tin nhắn cần chỉnh sửa.');
        }
        const raw = rawMessagesByKey.get(`${id}:${messageId}`) || {
          id: numId,
          chatId: id,
          date: Math.floor(Date.now() / 1000) - 60,
          content: {},
        };
        await callWorker('editMessage', [{ chat, message: raw, text: String(newText || '') }], false, true);
        pushActionFeedback(true, 'Đã cập nhật tin nhắn.');
      } catch (err) {
        const rawErr = errorText(err, '');
        if (/MESSAGE_NOT_MODIFIED/i.test(rawErr)) {
          if (DEBUG_ENABLED) debugLog(`editMessage benign MESSAGE_NOT_MODIFIED peer=${id} msg=${messageId}`);
          return;
        }
        pushActionFeedback(false, 'Không sửa được tin nhắn: ' + humanizeTelegramError(err));
      }
    },

    deleteMessages: async (peerId, messageIds, shouldDeleteForAll) => {
      const id = String(peerId);
      const rawList = (Array.isArray(messageIds) ? messageIds : [messageIds]).map(String).filter(Boolean);
      const ids = [];
      const localOnlyIds = [];
      for (let i = 0; i < rawList.length; i++) {
        const parsed = parseTelegramMsgId(rawList[i]);
        if (parsed > 0) ids.push(parsed);
        else localOnlyIds.push(rawList[i]);
      }
      if (ids.length === 0) {
        if (localOnlyIds.length > 0) {
          evictDeletedMessageCaches(id, localOnlyIds);
          pushSync({ kind: 'messages_deleted', peerId: id, msgIds: localOnlyIds });
        }
        return;
      }
      const strIds = ids.map(String).concat(localOnlyIds);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('deleteMessages', [{ chat, messageIds: ids, shouldDeleteForAll: Boolean(shouldDeleteForAll) }], false, true);
        evictDeletedMessageCaches(id, strIds);
        pushSync({ kind: 'messages_deleted', peerId: id, msgIds: strIds });
        pushActionFeedback(true, 'Đã xóa tin nhắn.');
      } catch (err) {
        const rawErr = errorText(err, '');
        if (/MESSAGE_ID_INVALID|MSG_ID_INVALID/i.test(rawErr)) {
          if (DEBUG_ENABLED) debugLog(`deleteMessages benign already-deleted peer=${id} ids=${strIds.join(',')}`);
          evictDeletedMessageCaches(id, strIds);
          pushSync({ kind: 'messages_deleted', peerId: id, msgIds: strIds });
          return;
        }
        pushActionFeedback(false, 'Không xóa được tin nhắn: ' + humanizeTelegramError(err));
      }
    },

    forwardMessages: async (fromPeerId, toPeerId, messageIds) => {
      const fromId = String(fromPeerId);
      const toId = String(toPeerId);
      try {
        const [fromChat, toChat] = await Promise.all([ensureFullChat(fromId), ensureFullChat(toId)]);
        if (!fromChat || !toChat) throw new Error('Không tìm thấy hội thoại nguồn hoặc đích.');
        const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
        const slots = await Promise.all(
          ids.map(async (rawId) => {
            const mid = String(rawId);
            const cached = rawMessagesByKey.get(`${fromId}:${mid}`);
            if (cached) return cached;
            const numId = parseTelegramMsgId(mid);
            if (numId > 0) {
              try {
                const fetched = await callWorker('fetchMessage', [{ chat: fromChat, messageId: numId }]);
                if (fetched && fetched.message) return fetched.message;
              } catch (_) {}
            }
            return null;
          })
        );
        const rawList = slots.filter(Boolean);
        if (rawList.length === 0) throw new Error('Không tìm thấy dữ liệu tin nhắn để chuyển tiếp.');
        await callWorker('forwardMessages', [{ fromChat, toChat, toThreadId: -1, messages: rawList }], false, true);
        pushActionFeedback(true, 'Đã chuyển tiếp tin nhắn.');
      } catch (err) {
        pushActionFeedback(false, 'Không chuyển tiếp được tin nhắn: ' + humanizeTelegramError(err));
      }
    },

    pinMessage: async (peerId, messageId, isUnpin) => {
      const id = String(peerId);
      const numId = parseTelegramMsgId(messageId);
      let chat = null;
      try {
        chat = await ensureFullChat(id);
        if (!chat || !numId) throw new Error('Tin nhắn không hợp lệ.');
        await callWorker(
          'pinMessage',
          [{ chat, messageId: numId, isUnpin: Boolean(isUnpin), isOneSide: false, isSilent: false }],
          false,
          true
        );
        syncPinnedMessagesForChat(id, chat).catch(() => {});
        pushActionFeedback(true, isUnpin ? 'Đã bỏ ghim tin nhắn.' : 'Đã ghim tin nhắn.');
      } catch (err) {
        const rawErr = errorText(err, '');
        if (/MESSAGE_NOT_MODIFIED/i.test(rawErr)) {
          if (chat) syncPinnedMessagesForChat(id, chat).catch(() => {});
          return;
        }
        pushActionFeedback(false, 'Không thể ghim/bỏ ghim tin nhắn: ' + humanizeTelegramError(err));
      }
    },

    fetchPinnedMessages: async (peerId) => {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (chat) await syncPinnedMessagesForChat(id, chat);
      } catch (_) {}
    },

    toggleChatPinned: async (peerId, shouldBePinned) => {
      const id = String(peerId);
      const nextPinned = Boolean(shouldBePinned);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('toggleChatPinned', [{ chat, shouldBePinned: nextPinned }]);
        const c = chatsById.get(id);
        if (c) c.isPinned = nextPinned;
        pushSync({ kind: 'chat_pinned_updated', peerId: id, pinned: nextPinned });
        pushActionFeedback(true, nextPinned ? 'Đã ghim hội thoại.' : 'Đã bỏ ghim hội thoại.');
      } catch (err) {
        if (/NOT_MODIFIED/i.test(errorText(err, ''))) {
          const c = chatsById.get(id);
          if (c) c.isPinned = nextPinned;
          pushSync({ kind: 'chat_pinned_updated', peerId: id, pinned: nextPinned });
          return;
        }
        pushActionFeedback(false, 'Không thể ghim hội thoại: ' + humanizeTelegramError(err));
      }
    },

    setChatMuted: async (peerId, mute) => {
      const id = String(peerId);
      const nextMute = Boolean(mute);
      const mutedUntil = nextMute ? 2147483647 : 0;
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('updateChatNotifySettings', [
          { chat, settings: { mutedUntil, shouldShowPreviews: true } },
        ]);
        setBoundedMap(notifyById, id, { mutedUntil }, LIMITS.NOTIFY, null);
        pushSync({ kind: 'mute_state', peerId: id, isMuted: nextMute });
        pushActionFeedback(true, nextMute ? 'Đã tắt thông báo hội thoại.' : 'Đã bật thông báo hội thoại.');
      } catch (err) {
        if (/NOT_MODIFIED/i.test(errorText(err, ''))) {
          setBoundedMap(notifyById, id, { mutedUntil }, LIMITS.NOTIFY, null);
          pushSync({ kind: 'mute_state', peerId: id, isMuted: nextMute });
          return;
        }
        pushActionFeedback(false, 'Không thay đổi được cài đặt thông báo: ' + humanizeTelegramError(err));
      }
    },

    toggleChatArchived: async (peerId, archived) => {
      const id = String(peerId);
      const nextArchived = Boolean(archived);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('toggleChatArchived', [{ chat, folderId: nextArchived ? 1 : 0 }]);
        const c = chatsById.get(id);
        if (c) c.folderId = nextArchived ? 1 : 0;
        pushSync({ kind: 'chat_archived_updated', peerId: id, isArchived: nextArchived });
        pushActionFeedback(true, nextArchived ? 'Đã chuyển vào Lưu trữ.' : 'Đã bỏ lưu trữ hội thoại.');
      } catch (err) {
        if (/NOT_MODIFIED/i.test(errorText(err, ''))) {
          const c = chatsById.get(id);
          if (c) c.folderId = nextArchived ? 1 : 0;
          pushSync({ kind: 'chat_archived_updated', peerId: id, isArchived: nextArchived });
          return;
        }
        pushActionFeedback(false, 'Không thể lưu trữ hội thoại: ' + humanizeTelegramError(err));
      }
    },

    markChatUnread: async (peerId, unread) => {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        if (unread) {
          await callWorker('toggleDialogUnread', [{ chat, hasUnreadMark: true }]);
          pushSync({ kind: 'read_state', peerId: id, unreadCount: 1 });
        } else {
          await callWorker('markMessageListRead', [{ chat, threadId: -1, maxId: 0 }]).catch(() => {});
          await callWorker('toggleDialogUnread', [{ chat, hasUnreadMark: false }]).catch(() => {});
          pushSync({ kind: 'read_state', peerId: id, unreadCount: 0 });
        }
      } catch (_) {}
    },

    searchMessagesInChat: async (peerId, query, filterType) => {
      const id = String(peerId);
      const q = String(query || '').trim();
      const fType = String(filterType || 'text');
      try {
        const chat = await ensureFullChat(id);
        if (!chat) {
          pushSync({ kind: 'chat_search_messages_results', peerId: id, query: q, filterType: fType, totalCount: 0, messages: [] });
          return;
        }
        const res = await callWorker('searchMessagesInChat', [
          { peer: chat, type: fType, query: q, threadId: -1, limit: 40 },
        ]);
        let list = [];
        if (res) {
          cacheResponseEntities(res);
          list = normalizeMessageList(res.messages, 0);
          for (let i = 0; i < list.length && i < 16; i++) {
            if (list[i].mediaFetchUrl) queueMsgMediaFetch(id, list[i].id, list[i].mediaFetchUrl, true);
          }
        }
        if (DEBUG_ENABLED) debugLog(`searchMessagesInChat peer=${id} type=${fType} q=${q} got=${list.length}`);
        pushSync({
          kind: 'chat_search_messages_results',
          peerId: id,
          query: q,
          filterType: fType,
          totalCount: Number((res && res.totalCount) || list.length),
          messages: list,
        });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`searchMessagesInChat err=${err}`);
        pushSync({ kind: 'chat_search_messages_results', peerId: id, query: q, filterType: fType, totalCount: 0, messages: [] });
      }
    },

    fetchChatInfo: async (peerId) => {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) {
          pushSync({
            kind: 'chat_info_ready',
            peerId: id,
            about: '',
            membersCount: 0,
            inviteLink: '',
            members: [],
            sharedMedia: [],
            sharedFiles: [],
            sharedLinks: [],
          });
          return;
        }
        const isPrivate = !id.startsWith('-');
        const u = usersById.get(id);
        const tasks = [
          isPrivate
            ? callWorker('fetchFullUser', [{ id, accessHash: chat.accessHash || (u && u.accessHash) || '' }])
            : callWorker('fetchFullChat', [chat]),
          callWorker('fetchPinnedMessages', [{ chat, threadId: -1 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'media', query: '', threadId: -1, limit: 30 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'documents', query: '', threadId: -1, limit: 25 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'links', query: '', threadId: -1, limit: 25 }]),
        ];
        if (id.startsWith('-100') && chat.type !== 'chatTypeChannel') {
          tasks.push(callWorker('fetchMembers', [{ chat, memberFilter: 'recent', offset: 0 }]));
        }
        const settled = await Promise.allSettled(tasks);
        const fullRes = settled[0].status === 'fulfilled' ? settled[0].value : null;
        if (fullRes) cacheResponseEntities(fullRes);
        const membersRes = settled[5] && settled[5].status === 'fulfilled' ? settled[5].value : null;
        if (membersRes) cacheResponseEntities(membersRes);

        const fullInfo = (fullRes && fullRes.fullInfo) || {};
        if (isPrivate && fullInfo.botInfo) emitBotInfo(id, fullInfo.botInfo, false);
        const about = String(fullInfo.about || (fullInfo.botInfo && fullInfo.botInfo.description) || '');
        const rawMembers = (membersRes && membersRes.members) || fullInfo.members || [];
        const members = [];
        for (let i = 0; i < rawMembers.length && members.length < 80; i++) {
          const m = rawMembers[i];
          const uid = String((m && (m.userId || m.id)) || '');
          if (!uid) continue;
          const mu = usersById.get(uid);
          queueAvatarFetch(uid, i < 15);
          members.push({
            id: uid,
            name: mu ? userDisplayName(mu) : uid,
            username: extractUsername(null, mu),
            avatar: avatarUrlById.get(uid) || '',
            role: m.isOwner ? 'Chủ nhóm' : m.isAdmin ? 'Quản trị viên' : '',
            isBot: isBotPeer(mu),
          });
        }

        const extractMsgs = (idx, queueMediaCount) => {
          if (settled[idx].status !== 'fulfilled' || !settled[idx].value) return [];
          const val = settled[idx].value;
          cacheResponseEntities(val);
          const out = normalizeMessageList(val.messages, 0);
          for (let i = 0; i < out.length && i < queueMediaCount; i++) {
            if (out[i].mediaFetchUrl) queueMsgMediaFetch(id, out[i].id, out[i].mediaFetchUrl, true);
          }
          return out;
        };

        const pinnedMessages = extractMsgs(1, 4);
        const sharedMedia = extractMsgs(2, 18);
        const sharedFiles = extractMsgs(3, 0);
        const sharedLinks = extractMsgs(4, 0);

        if (DEBUG_ENABLED) {
          debugLog(
            `fetchChatInfo peer=${id} members=${members.length} media=${sharedMedia.length} files=${sharedFiles.length} links=${sharedLinks.length} pinned=${pinnedMessages.length}`
          );
        }
        pushSync({
          kind: 'chat_info_ready',
          peerId: id,
          about,
          membersCount: Number(chat.membersCount || fullInfo.membersCount || members.length || 0),
          inviteLink: fullInfo.inviteLink ? String(fullInfo.inviteLink) : '',
          members,
          pinnedMessages,
          sharedMedia,
          sharedFiles,
          sharedLinks,
        });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`fetchChatInfo err peer=${id} ${err}`);
        pushSync({
          kind: 'chat_info_ready',
          peerId: id,
          about: '',
          membersCount: 0,
          inviteLink: '',
          members: [],
          sharedMedia: [],
          sharedFiles: [],
          sharedLinks: [],
        });
      }
    },

    fetchChatFolders: () => loadChatFoldersInternal(),

    sendTyping: async (peerId) => {
      try {
        const id = String(peerId);
        if (!id || (selfUserId && id === selfUserId)) return;
        const chat = resolveChatForWorker(id);
        if (!workerRef || !apiFullyReady || needsFullAccessHash(id, chat) || !canPostToChat(chat)) return;
        await callWorker('sendMessageAction', [{ peer: chat, threadId: -1, action: { type: 'typing' } }], false, true);
      } catch (_) {}
    },

    setOnline: (isOnline) => reportOnlineStatus(isOnline, false),

    fetchFullMedia: async (peerId, msgId) => {
      const id = String(peerId || '');
      const mid = String(msgId || '');
      const numId = parseTelegramMsgId(mid);
      if (!id || !numId) return null;
      const cacheKey = `${id}:${mid}`;

      const existingUrl = fullMediaUploadedByKey.get(cacheKey);
      if (existingUrl) {
        pushSync({ kind: 'full_media_ready', peerId: id, msgId: mid, fullMediaUrl: existingUrl });
        return existingUrl;
      }
      if (fullMediaInFlight.has(cacheKey) || fullMediaPermanentFail.has(cacheKey)) return null;
      fullMediaInFlight.add(cacheKey);

      try {
        const chat = await ensureFullChat(id);
        if (!chat) return null;

        let fullUrl = fullMediaUrlByMsgKey.get(cacheKey) || null;
        if (!fullUrl) {
          const cachedRaw = rawMessagesByKey.get(cacheKey);
          if (cachedRaw) {
            const parsedRaw = extractMsgContent(cachedRaw);
            fullUrl = parsedRaw.fullMediaFetchUrl || parsedRaw.mediaFetchUrl || null;
            if (fullUrl) setBoundedMap(fullMediaUrlByMsgKey, cacheKey, fullUrl, LIMITS.FULL_MEDIA_URLS, null);
          }
        }

        let hydrated = false;
        if (!fullUrl) {
          fullUrl = await hydrateFullMediaUrl(chat, cacheKey, numId);
          hydrated = true;
        }
        if (!fullUrl) {
          addBoundedSet(fullMediaPermanentFail, cacheKey, LIMITS.FULL_MEDIA_FAILED);
          return null;
        }

        let dl = await safeDownloadBlobFromWorker(fullUrl, 'image/jpeg');
        if ((!dl.blob || !dl.blob.size) && !hydrated) {
          const refreshedUrl = await hydrateFullMediaUrl(chat, cacheKey, numId);
          hydrated = true;
          if (refreshedUrl) fullUrl = refreshedUrl;
          if (fullUrl) dl = await safeDownloadBlobFromWorker(fullUrl, 'image/jpeg');
        }
        if ((!dl.blob || !dl.blob.size) && fullUrl.includes('?size=x')) {
          dl = await safeDownloadBlobFromWorker(fullUrl.replace('?size=x', ''), 'image/jpeg');
        } else if ((!dl.blob || !dl.blob.size) && fullUrl.startsWith('photo') && !fullUrl.includes('?')) {
          dl = await safeDownloadBlobFromWorker(fullUrl + '?size=x', 'image/jpeg');
        }
        if (!dl.blob || !dl.blob.size) {
          if (dl.permanentError || (!dl.rawUndefined && hydrated)) {
            addBoundedSet(fullMediaPermanentFail, cacheKey, LIMITS.FULL_MEDIA_FAILED);
          }
          return null;
        }
        if (dl.blob.size > LIMITS.FULL_MEDIA_BYTES || !isPlayableOrImageMime(dl.mime)) {
          addBoundedSet(fullMediaPermanentFail, cacheKey, LIMITS.FULL_MEDIA_FAILED);
          return null;
        }

        const key = `mhd_${SAFE_ACCOUNT_ID}_${safeKeyPart(id)}_${safeKeyPart(mid)}.${extFromMime(dl.mime)}`;
        const url = await uploadBinaryToMediaCache(key, dl.blob);
        if (url) {
          setBoundedMap(fullMediaUploadedByKey, cacheKey, url, LIMITS.FULL_MEDIA_UPLOADED, null);
          if (DEBUG_ENABLED) debugLog(`fetchFullMedia OK peer=${id} msg=${mid} bytes=${dl.blob.size}`);
          pushSync({ kind: 'full_media_ready', peerId: id, msgId: mid, fullMediaUrl: url });
          return url;
        }
        return null;
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`fetchFullMedia err peer=${id} msg=${mid} ${errorText(err)}`);
        return null;
      } finally {
        fullMediaInFlight.delete(cacheKey);
      }
    },

    fetchBotInfo: (peerId) => fetchBotInfoInternal(peerId, true),

    clickInlineButton: async (peerId, messageId, buttonType, dataOrUrl) => {
      const id = String(peerId);
      const mid = String(messageId || '');
      const msgNum = parseTelegramMsgId(mid);
      const cacheKey = id + ':' + mid;
      if (mid) setBoundedMap(pendingCallbackMsgKeys, cacheKey, Date.now(), 64, null);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại Telegram.');
        if (buttonType === 'webView' || buttonType === 'simpleWebView') {
          let botPeerId = id;
          if (id.startsWith('-') && mid) {
            const cachedRaw = rawMessagesByKey.get(cacheKey);
            if (cachedRaw && cachedRaw.senderId && !String(cachedRaw.senderId).startsWith('-')) {
              botPeerId = String(cachedRaw.senderId);
            }
          }
          const botObj = buildBotPeerObject(botPeerId, chat);
          const res =
            buttonType === 'simpleWebView'
              ? await callWorker('requestSimpleWebView', [{ bot: botObj, url: String(dataOrUrl || '') }], false, true)
              : await callWorker(
                  'requestWebView',
                  [{ peer: chat, bot: botObj, url: String(dataOrUrl || ''), isFromBotMenu: false }],
                  false,
                  true
                );
          pushCallbackAnswer(id, mid, { url: (res && res.url) || String(dataOrUrl || '') });
          return;
        }
        if (!msgNum) {
          pushCallbackAnswer(id, mid, {});
          return;
        }
        const ans = await callWorker(
          'answerCallbackButton',
          [
            {
              chatId: chat.id,
              accessHash: chat.accessHash,
              messageId: msgNum,
              data: buttonType === 'game' ? undefined : String(dataOrUrl || ''),
              isGame: buttonType === 'game',
            },
          ],
          false,
          true
        );
        if (DEBUG_ENABLED) debugLog(`callbackAnswer peer=${id} msg=${msgNum} res=${JSON.stringify(ans || {})}`);
        pushCallbackAnswer(id, mid, ans || {});
      } catch (err) {
        const rawErr = errorText(err, '');
        if (/BOT_RESPONSE_TIMEOUT|MESSAGE_NOT_MODIFIED/i.test(rawErr)) {
          if (DEBUG_ENABLED) debugLog(`callbackAnswer benign peer=${id} msg=${msgNum} err=${rawErr}`);
          pushCallbackAnswer(id, mid, {});
          return;
        }
        const errText = /QUERY_ID_INVALID/i.test(rawErr)
          ? 'Nút thao tác này đã hết hạn.'
          : humanizeTelegramError(err, 'Không thực hiện được thao tác nút bot.');
        pushCallbackAnswer(id, mid, { error: errText });
      } finally {
        pendingCallbackMsgKeys.delete(cacheKey);
      }
    },

    openBotMenuWebView: async (peerId, url) => {
      const id = String(peerId);
      const fallbackUrl = String(url || '').trim();
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy bot.');
        const res = await callWorker(
          'requestWebView',
          [{ peer: chat, bot: buildBotPeerObject(id, chat), url: fallbackUrl, isFromBotMenu: true }],
          false,
          true
        );
        pushCallbackAnswer(id, '', { url: (res && res.url) || fallbackUrl });
      } catch (err) {
        if (fallbackUrl) {
          if (DEBUG_ENABLED) debugLog(`openBotMenuWebView fallback peer=${id} err=${errorText(err)}`);
          pushCallbackAnswer(id, '', { url: fallbackUrl });
          return;
        }
        pushCallbackAnswer(id, '', { error: humanizeTelegramError(err, 'Không mở được WebApp bot.') });
      }
    },

    startBot: async (peerId, startParam) => {
      const id = String(peerId);
      let chat = null;
      try {
        chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy bot.');
        await callWorker(
          'startBot',
          [{ bot: buildBotPeerObject(id, chat), peer: chat, startParam: String(startParam || '').trim() }],
          false,
          true
        );
        fetchBotInfoInternal(id, true);
      } catch (err) {
        try {
          const fallbackChat = chat || (await ensureFullChat(id));
          if (fallbackChat) {
            const cmd = startParam ? '/start ' + String(startParam).trim() : '/start';
            await callWorker('sendMessage', [{ chat: fallbackChat, text: cmd }], false, true);
          }
        } catch (err2) {
          pushSendFailed(id, humanizeTelegramError(err2, humanizeTelegramError(err, 'Không khởi chạy được bot.')), '');
        }
      }
    },

    resolveUsername: async (username, startParam) => {
      try {
        const clean = String(username || '').replace(/^@+/, '').trim();
        if (!clean) return;
        if (!workerRef || !apiFullyReady) await waitForApiReady(14000);
        const resolved = await callWorker('getChatByUsername', [clean], false, true);
        if (!resolved || (!resolved.chat && !resolved.user)) {
          pushCallbackAnswer('', '', { error: `Không tìm thấy tài khoản @${clean} trên Telegram.` });
          return;
        }
        if (resolved.user) cacheUser(resolved.user);
        if (resolved.chat) cacheChat(resolved.chat);
        const c = resolved.chat || { id: resolved.user.id, type: 'chatTypePrivate' };
        const u = resolved.user || usersById.get(String(c.id));
        const pid = String(c.id);
        queueAvatarFetch(pid, true);
        if (isBotPeer(u)) fetchBotInfoInternal(pid, false);
        const conv = buildConversationBase(pid, c, u, '@' + clean);
        if (!conv.username) conv.username = clean;
        pushSync({ kind: 'username_resolved', startParam: String(startParam || ''), conversation: conv });
      } catch (err) {
        const clean = String(username || '').replace(/^@+/, '').trim();
        const rawErr = errorText(err, '');
        const msg = /USERNAME_NOT_OCCUPIED|USERNAME_INVALID/i.test(rawErr)
          ? `Không tìm thấy tài khoản @${clean} trên Telegram.`
          : humanizeTelegramError(err, 'Không tra cứu được @username.');
        pushCallbackAnswer('', '', { error: msg });
      }
    },

    sendText: async (peerId, text, replyToId, attachmentMeta) => {
      const id = String(peerId);
      let createdBlobUrl = null;
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại Telegram trong phiên hiện tại.');
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc (bạn không có quyền đăng bài vào kênh này).');
        }
        const payload = { chat, text: String(text || '') };
        const replyInfo = makeReplyInfo(replyToId);
        if (replyInfo) payload.replyInfo = replyInfo;
        let withCb = false;
        if (attachmentMeta && attachmentMeta.mediaKey) {
          const resp = await fetch('http://ztsync.localhost/media/' + attachmentMeta.mediaKey);
          if (!resp.ok) throw new Error('Không đọc được tệp đính kèm cục bộ.');
          const blob = await resp.blob();
          const mime = attachmentMeta.mimeType || blob.type || 'application/octet-stream';
          const isImage = /^image\/(png|jpeg|jpg|webp)$/i.test(mime);
          createdBlobUrl = URL.createObjectURL(blob);
          payload.attachment = {
            blobUrl: createdBlobUrl,
            filename: attachmentMeta.filename || attachmentMeta.mediaKey,
            mimeType: mime,
            size: blob.size,
            quick: isImage ? { width: 1200, height: 1200 } : undefined,
            shouldSendAsFile: !isImage,
          };
          withCb = true;
        }
        await callWorker('sendMessage', [payload], withCb, true);
      } catch (err) {
        pushSendFailed(id, humanizeTelegramError(err, 'Không gửi được tin nhắn Telegram.'), '');
      } finally {
        if (createdBlobUrl) {
          setTimeout(() => { try { URL.revokeObjectURL(createdBlobUrl); } catch (_) {} }, 15000);
        }
      }
    },

    sendReaction: async (peerId, msgId, emoji, remove) => {
      const id = String(peerId);
      const mid = String(msgId || '');
      const numId = parseTelegramMsgId(mid);
      const emoticon = normalizeTelegramReactionEmoji(emoji);
      const isRemoving = Boolean(remove) || !emoticon;
      let chat = null;
      try {
        chat = await ensureFullChat(id);
        if (!chat || !numId) {
          pushSync({ kind: 'reaction_failed', peerId: id, msgId: mid, silent: true });
          return;
        }
        const reactions = isRemoving ? [] : [{ type: 'emoji', emoticon }];
        if (DEBUG_ENABLED) {
          debugLog(`sendReaction call peer=${id} isMin=${Boolean(chat.isMin)} hasHash=${Boolean(chat.accessHash)} msg=${numId} emoticon=${emoticon}`);
        }
        await callWorker('sendReaction', [{ chat, messageId: numId, reactions, shouldAddToRecent: true }], false, true);
        if (DEBUG_ENABLED) debugLog(`sendReaction OK peer=${id} msg=${numId} emoticon=${emoticon}`);
      } catch (err) {
        const rawErr = errorText(err, '');
        if (/MESSAGE_NOT_MODIFIED/i.test(rawErr) || (isRemoving && /REACTION_EMPTY/i.test(rawErr))) {
          if (DEBUG_ENABLED) debugLog(`sendReaction benign peer=${id} msg=${mid} err=${rawErr}`);
          return;
        }
        if (!isRemoving && chat && numId && /REACTION_INVALID/i.test(rawErr)) {
          const fallbackEmoticon = REACTION_FALLBACK_MAP[emoticon];
          if (fallbackEmoticon && fallbackEmoticon !== emoticon) {
            try {
              await callWorker(
                'sendReaction',
                [{ chat, messageId: numId, reactions: [{ type: 'emoji', emoticon: fallbackEmoticon }], shouldAddToRecent: true }],
                false,
                true
              );
              if (DEBUG_ENABLED) debugLog(`sendReaction fallback OK peer=${id} msg=${numId} ${emoticon}->${fallbackEmoticon}`);
              return;
            } catch (fallbackErr) {
              err = fallbackErr;
            }
          }
        }
        const finalRaw = errorText(err, '');
        if (/MESSAGE_ID_INVALID|MSG_ID_INVALID/i.test(finalRaw)) {
          pushSync({ kind: 'reaction_failed', peerId: id, msgId: mid, silent: true });
          return;
        }
        const errMsg = humanizeTelegramError(err, 'Không thả được cảm xúc Telegram.');
        if (DEBUG_ENABLED) debugLog(`sendReaction failed peer=${id} msg=${mid} err=${finalRaw}`);
        pushSync({ kind: 'reaction_failed', peerId: id, msgId: mid, error: errMsg });
      }
    },

    markRead: async (peerId) => {
      try {
        const id = String(peerId);
        if (!workerRef || !apiFullyReady) return;
        const chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) return;
        await callWorker('markMessageListRead', [{ chat, threadId: -1, maxId: 0 }]);
      } catch (_) {}
    },

    loadLibrary: () => loadTelegramLibrary(true),

    loadStickerSet: async (setId, accessHash) => {
      try {
        const sid = String(setId || '');
        if (!sid) return;
        const res = await callWorker('fetchStickers', [
          { stickerSetInfo: { id: sid, accessHash: String(accessHash || '') } },
        ]);
        if (!res || !Array.isArray(res.stickers)) return;
        const list = [];
        const limit = Math.min(res.stickers.length, 60);
        for (let i = 0; i < limit; i++) {
          const item = normalizeStickerItem(res.stickers[i], i < 36, true);
          if (item) list.push(item);
        }
        pushSync({ kind: 'sticker_set_loaded', setId: sid, title: (res.set && res.set.title) || '', stickers: list });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`loadStickerSet err=${err}`);
      }
    },

    searchChats: async (query) => {
      try {
        const q = String(query || '').trim();
        if (q.length < 2) {
          pushSync({ kind: 'chat_search_results', query: q, results: [] });
          return;
        }
        const cleanHandle = q.replace(/^@+/, '').trim();
        const tasks = [callWorker('searchChats', [{ query: q }])];
        if (/^[a-zA-Z0-9_]{3,32}$/.test(cleanHandle)) tasks.push(callWorker('getChatByUsername', [cleanHandle]));
        const settled = await Promise.allSettled(tasks);
        const ids = [];
        const seenIds = new Set();
        const globalIdSet = new Set();
        const addId = (rawId, isGlobal) => {
          if (!rawId) return;
          const sid = String(rawId);
          if (!seenIds.has(sid)) {
            seenIds.add(sid);
            ids.push(sid);
          }
          if (isGlobal) globalIdSet.add(sid);
        };

        if (settled[1] && settled[1].status === 'fulfilled' && settled[1].value) {
          const resolved = settled[1].value;
          if (resolved.user) cacheUser(resolved.user);
          if (resolved.chat) {
            cacheChat(resolved.chat);
            addId(resolved.chat.id, false);
          } else if (resolved.user) {
            addId(resolved.user.id, false);
          }
        }

        if (settled[0] && settled[0].status === 'fulfilled' && settled[0].value) {
          const sr = settled[0].value;
          cacheResponseEntities(sr);
          const accIds = Array.isArray(sr.accountResultIds) ? sr.accountResultIds : [];
          const globIds = Array.isArray(sr.globalResultIds) ? sr.globalResultIds : [];
          for (let i = 0; i < accIds.length; i++) addId(accIds[i], false);
          for (let i = 0; i < globIds.length; i++) addId(globIds[i], true);
        }

        if (
          selfUserId &&
          /saved|save\s*doc|đã\s*lưu/i.test(q) &&
          !seenIds.has(String(selfUserId))
        ) {
          addId(String(selfUserId), false);
        }

        const results = [];
        for (let i = 0; i < ids.length && results.length < 25; i++) {
          const pid = ids[i];
          const c = chatsById.get(pid);
          const u = usersById.get(pid);
          if (!c && !u) continue;
          queueAvatarFetch(pid, i < 10);
          const item = buildConversationBase(pid, c, u);
          item.isGlobal = globalIdSet.has(pid);
          results.push(item);
        }
        if (DEBUG_ENABLED) debugLog(`searchChats q=${q} results=${results.length}`);
        pushSync({ kind: 'chat_search_results', query: q, results });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`searchChats err=${err}`);
        pushSync({ kind: 'chat_search_results', query: String(query || ''), results: [] });
      }
    },

    searchGifs: async (query) => {
      const q = String(query || '').trim();
      try {
        const res = await callWorker('searchGifs', [{ query: q, offset: '' }]);
        const list = [];
        if (res && Array.isArray(res.gifs)) {
          const limit = Math.min(res.gifs.length, 24);
          for (let i = 0; i < limit; i++) {
            const item = normalizeGifItem(res.gifs[i], i < 18, true);
            if (item) list.push(item);
          }
        }
        pushSync({ kind: 'gif_search_results', query: q, gifs: list });
      } catch (err) {
        if (DEBUG_ENABLED) debugLog(`searchGifs err=${err}`);
        pushSync({ kind: 'gif_search_results', query: q, gifs: [] });
      }
    },

    sendSticker: (peerId, stickerId, replyToId) =>
      sendCachedMediaAttachment(
        peerId,
        stickersById,
        stickerId,
        'sticker',
        replyToId,
        'Không tìm thấy nhãn dán trong bộ nhớ phiên Telegram.',
        'Không gửi được nhãn dán Telegram.'
      ),

    sendGif: (peerId, gifId, replyToId) =>
      sendCachedMediaAttachment(
        peerId,
        gifsById,
        gifId,
        'gif',
        replyToId,
        'Không tìm thấy GIF trong bộ nhớ phiên Telegram.',
        'Không gửi được GIF Telegram.'
      ),
  };

  setTimeout(syncFromIndexedDb, 300);
})();
