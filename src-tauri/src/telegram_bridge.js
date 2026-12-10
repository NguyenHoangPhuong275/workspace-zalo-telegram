(function () {
  if (location.hostname !== 'web.telegram.org') return;

  const ACCOUNT_ID = '__ACCOUNT_ID__';
  const DEBUG_ENABLED = __DEBUG_ENABLED__;
  const origPost = Worker.prototype.postMessage;

  const MAX_USERS_CACHE = 6000;
  const MAX_CHATS_CACHE = 3000;
  const MAX_STICKERS_CACHE = 160;
  const MAX_GIFS_CACHE = 80;
  const MAX_RAW_MSG_CACHE = 800;

  const usersById = new Map();
  const chatsById = new Map();
  const notifyById = new Map();
  const avatarUrlById = new Map();
  const avatarAttempted = new Set();
  const avatarQueue = [];
  const mediaAttempted = new Set();
  const mediaQueue = [];
  const stickersById = new Map();
  const gifsById = new Map();
  const rawMessagesByKey = new Map();
  const fullMediaUrlByMsgKey = new Map();
  const fullMediaAttempted = new Set();
  const libMediaAttempted = new Set();
  const libMediaQueue = [];
  const botInfoFetched = new Set();
  const pendingCalls = new Map();
  const workerWaiters = [];
  const apiReadyWaiters = [];

  let activeAvatarFetches = 0;
  let activeMediaFetches = 0;
  let activeLibFetches = 0;
  let libraryLoaded = false;
  let libraryLoading = false;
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
  let qrPollTimer = null;
  let lastQrDataUrl = '';
  let dbgUpdateCount = 0;

  function trimMap(map, maxSize) {
    while (map.size > maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  function debugLog(msg) {
    if (!DEBUG_ENABLED) return;
    try {
      fetch('http://ztsync.localhost/debug', {
        method: 'POST',
        body: String(msg),
      }).catch(function () {});
    } catch (_) {}
  }

  function pushSync(payload) {
    try {
      fetch('http://ztsync.localhost/push', {
        method: 'POST',
        body: JSON.stringify(payload),
      }).catch(function () {});
    } catch (_) {}
  }

  function safeKeyPart(raw) {
    return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  }

  function extFromMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.indexOf('png') !== -1) return 'png';
    if (m.indexOf('webp') !== -1) return 'webp';
    if (m.indexOf('gif') !== -1) return 'gif';
    if (m.indexOf('webm') !== -1) return 'webm';
    if (m.indexOf('mp4') !== -1) return 'mp4';
    if (m.indexOf('ogg') !== -1 || m.indexOf('opus') !== -1) return 'ogg';
    if (m.indexOf('mpeg') !== -1 || m.indexOf('mp3') !== -1) return 'mp3';
    if (m.indexOf('m4a') !== -1) return 'm4a';
    return 'jpg';
  }

  function isPlayableOrImageMime(mime) {
    const m = String(mime || '').toLowerCase();
    return (
      m.indexOf('image/') === 0 ||
      m.indexOf('video/mp4') === 0 ||
      m.indexOf('video/webm') === 0 ||
      m.indexOf('audio/ogg') === 0 ||
      m.indexOf('audio/mpeg') === 0 ||
      m.indexOf('audio/mp4') === 0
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
        debugLog('uploadMedia HTTP ' + res.status + ' key=' + key);
        return null;
      }
      const url = (await res.text()).trim();
      return url || ('http://ztmedia.localhost/' + key);
    } catch (err) {
      debugLog('uploadMedia err=' + String(err) + ' key=' + key);
      return null;
    }
  }

  function extractQrDataUrl() {
    const box = document.querySelector('.qr-container');
    if (!box) return null;
    const canvas = box.querySelector('canvas');
    if (canvas && canvas.width > 40) {
      try {
        return canvas.toDataURL('image/png');
      } catch (_) {}
    }
    const svg = box.querySelector('svg');
    if (svg) {
      try {
        const clone = svg.cloneNode(true);
        if (!clone.getAttribute('xmlns')) {
          clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        }
        if (!clone.getAttribute('width')) clone.setAttribute('width', '260');
        if (!clone.getAttribute('height')) clone.setAttribute('height', '260');
        const xml = new XMLSerializer().serializeToString(clone);
        if (xml && xml.length > 240) {
          return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
        }
      } catch (_) {}
    }
    return null;
  }

  function stopQrWatcher() {
    if (qrPollTimer) {
      clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
  }

  function startQrWatcher() {
    if (isSessionAuthenticated || qrPollTimer) return;
    qrPollTimer = setInterval(function () {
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

  function userDisplayName(u) {
    if (!u) return '';
    const full = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
    if (full) return full;
    if (Array.isArray(u.usernames) && u.usernames[0] && u.usernames[0].username) {
      return '@' + u.usernames[0].username;
    }
    return u.phoneNumber || String(u.id || '');
  }

  function cacheUser(u) {
    if (!u || !u.id) return;
    const id = String(u.id);
    const prev = usersById.get(id) || {};
    const merged = Object.assign({}, prev, u);
    if (prev.accessHash && (!merged.accessHash || (u.isMin && !prev.isMin))) {
      merged.accessHash = prev.accessHash;
      if (!prev.isMin) merged.isMin = false;
    }
    if (!merged.avatarPhotoId && prev.avatarPhotoId) merged.avatarPhotoId = prev.avatarPhotoId;
    if (!merged.avatarHash && prev.avatarHash) merged.avatarHash = prev.avatarHash;
    usersById.set(id, merged);
    if (merged.isSelf) selfUserId = id;
    if (usersById.size > MAX_USERS_CACHE) trimMap(usersById, MAX_USERS_CACHE);
  }

  function cacheChat(c) {
    if (!c || !c.id) return;
    const id = String(c.id);
    const prev = chatsById.get(id) || {};
    const merged = Object.assign({}, prev, c);
    if (prev.accessHash && (!merged.accessHash || (c.isMin && !prev.isMin))) {
      merged.accessHash = prev.accessHash;
      if (!prev.isMin) merged.isMin = false;
    }
    if (!merged.avatarPhotoId && prev.avatarPhotoId) merged.avatarPhotoId = prev.avatarPhotoId;
    if (!merged.avatarHash && prev.avatarHash) merged.avatarHash = prev.avatarHash;
    chatsById.set(id, merged);
    if (chatsById.size > MAX_CHATS_CACHE) trimMap(chatsById, MAX_CHATS_CACHE);
  }

  function cacheUsersAny(src) {
    if (!src || typeof src !== 'object') return;
    const list = Array.isArray(src) ? src : Object.values(src);
    for (let i = 0; i < list.length; i++) cacheUser(list[i]);
  }

  function cacheChatsAny(src) {
    if (!src || typeof src !== 'object') return;
    const list = Array.isArray(src) ? src : Object.values(src);
    for (let i = 0; i < list.length; i++) cacheChat(list[i]);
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
    const merged = Object.assign({ id: id }, c || {});
    if (!merged.accessHash && u && u.accessHash) {
      merged.accessHash = String(u.accessHash);
    }
    if (!merged.type) {
      merged.type = id.indexOf('-') === 0 ? 'chatTypeSupergroup' : 'chatTypePrivate';
    }
    return merged;
  }

  function canPostToChat(chat) {
    if (!chat) return true;
    if (chat.isForbidden || chat.isNotJoined) return false;
    const t = String(chat.type || '');
    if (t === 'chatTypeChannel') {
      return Boolean(chat.isCreator || (chat.adminRights && chat.adminRights.postMessages));
    }
    if (chat.currentUserBannedRights && chat.currentUserBannedRights.sendMessages) return false;
    if (
      chat.defaultBannedRights &&
      chat.defaultBannedRights.sendMessages &&
      !chat.isCreator &&
      !chat.adminRights
    ) {
      return false;
    }
    return true;
  }

  function extractUsername(chat, user) {
    if (chat && Array.isArray(chat.usernames) && chat.usernames[0] && chat.usernames[0].username) {
      return String(chat.usernames[0].username);
    }
    if (chat && chat.username) return String(chat.username);
    if (user && Array.isArray(user.usernames) && user.usernames[0] && user.usernames[0].username) {
      return String(user.usernames[0].username);
    }
    if (user && user.username) return String(user.username);
    return '';
  }

  function isBotPeer(user) {
    return Boolean(user && (user.type === 'userTypeBot' || user.isBot));
  }

  function isPeerMuted(peerId, chatObj) {
    const ns = notifyById.get(String(peerId)) || (chatObj && chatObj.notifySettings);
    if (!ns || typeof ns !== 'object') return false;
    if (ns.isSilent === true) return true;
    const until = Number(ns.mutedUntil || ns.muteUntil || 0);
    return until > Date.now() / 1000;
  }

  function mapThreadType(chat) {
    const t = String((chat && chat.type) || '');
    if (t.indexOf('Channel') !== -1) return 'channel';
    if (t.indexOf('Group') !== -1 || String((chat && chat.id) || '').indexOf('-') === 0) return 'group';
    return 'user';
  }

  function normalizeTelegramReactionEmoji(emoji) {
    const stripped = String(emoji || '').replace(/\uFE0F/g, '').trim();
    return stripped === '😂' ? '🤣' : stripped;
  }

  function extractReactions(rawReactions) {
    if (!rawReactions || !Array.isArray(rawReactions.results)) return [];
    const out = [];
    for (let i = 0; i < rawReactions.results.length; i++) {
      const r = rawReactions.results[i];
      if (!r || !r.reaction) continue;
      if (r.reaction.type === 'emoji' && r.reaction.emoticon) {
        out.push({
          emoji: String(r.reaction.emoticon),
          count: Math.max(1, Number(r.count || 1)),
          isSelf: r.chosenOrder !== undefined && r.chosenOrder !== null,
        });
      }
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
        mediaFetchUrl = 'photo' + String(c.photo.id) + '?size=x';
        fullMediaFetchUrl = 'photo' + String(c.photo.id);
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
          size > 0 && size <= 8 * 1024 * 1024
            ? 'document' + String(vid.id)
            : 'document' + String(vid.id) + '?size=x';
      }
    } else if (c.voice) {
      mediaType = 'Tin nhắn thoại';
      if (c.voice.id) mediaFetchUrl = 'document' + String(c.voice.id);
    } else if (c.audio) {
      mediaType = 'Âm thanh';
      const asize = Number(c.audio.size || 0);
      if (c.audio.id && asize > 0 && asize <= 8 * 1024 * 1024) {
        mediaFetchUrl = 'document' + String(c.audio.id);
      }
    } else if (c.sticker) {
      mediaType = 'Sticker';
      if (c.sticker.id && (c.sticker.isVideo || !c.sticker.isLottie)) {
        mediaFetchUrl = 'sticker' + String(c.sticker.id);
      } else if (c.sticker.id) {
        mediaFetchUrl = 'sticker' + String(c.sticker.id) + '?size=m';
      }
    } else if (c.document) {
      mediaType = 'Tệp';
      if (c.document.id && c.document.mimeType && String(c.document.mimeType).indexOf('image/') === 0) {
        mediaType = 'Ảnh';
        mediaFetchUrl = 'document' + String(c.document.id) + '?size=x';
        fullMediaFetchUrl = 'document' + String(c.document.id);
      }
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
      else if (c.poll && c.poll.summary && c.poll.summary.question) {
        const q = c.poll.summary.question;
        text = '[Bình chọn] ' + (typeof q === 'string' ? q : q.text || '');
      } else if (mediaType) text = '[' + mediaType + ']';
      else if (c.action) text = '[Thông báo hội thoại]';
    }
    return {
      text: text,
      mediaType: mediaType,
      mediaFetchUrl: mediaFetchUrl,
      fullMediaFetchUrl: fullMediaFetchUrl,
    };
  }

  function toMs(rawDate) {
    const n = Number(rawDate || 0);
    if (!n) return 0;
    return n > 1e11 ? n : n * 1000;
  }

  function extractEntities(rawEntities) {
    if (!Array.isArray(rawEntities) || rawEntities.length === 0) return [];
    const out = [];
    for (let i = 0; i < rawEntities.length && out.length < 150; i++) {
      const e = rawEntities[i];
      if (!e || !e.type || typeof e.offset !== 'number' || typeof e.length !== 'number' || e.length <= 0) {
        continue;
      }
      const item = { type: String(e.type), offset: e.offset, length: e.length };
      if (e.url) item.url = String(e.url);
      if (e.language) item.language = String(e.language);
      if (e.userId) item.userId = String(e.userId);
      out.push(item);
    }
    return out;
  }

  function extractInlineButtons(rawRows) {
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
        const type = String(act.type || b.type || 'unsupported');
        const btn = {
          text: String(b.text),
          type: type,
        };
        if (b.style && b.style.type) btn.style = String(b.style.type);
        if (act.data !== undefined && act.data !== null) btn.data = String(act.data);
        if (act.url) btn.url = String(act.url);
        if (act.copyText !== undefined) btn.copyText = String(act.copyText);
        if (act.query !== undefined) btn.query = String(act.query);
        if (act.isSamePeer) btn.isSamePeer = true;
        if (act.userId) btn.userId = String(act.userId);
        outRow.push(btn);
      }
      if (outRow.length > 0) rows.push(outRow);
    }
    return rows;
  }

  function extractKeyboardButtons(rawRows) {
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
        const btn = {
          text: String(b.text),
          type: String(act.type || b.type || 'command'),
        };
        if (b.style && b.style.type) btn.style = String(b.style.type);
        if (act.url) btn.url = String(act.url);
        outRow.push(btn);
      }
      if (outRow.length > 0) rows.push(outRow);
    }
    return rows;
  }

  function normalizeMsg(msg, isFullEdit) {
    if (!msg || msg.id === undefined || !msg.chatId) return null;
    const peerId = String(msg.chatId);
    if (msg.content && typeof msg.content === 'object') {
      rawMessagesByKey.set(peerId + ':' + String(msg.id), msg);
      if (rawMessagesByKey.size > MAX_RAW_MSG_CACHE) trimMap(rawMessagesByKey, MAX_RAW_MSG_CACHE);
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
      fullMediaUrlByMsgKey.set(peerId + ':' + String(msg.id), parsed.fullMediaFetchUrl);
      if (fullMediaUrlByMsgKey.size > MAX_RAW_MSG_CACHE) {
        trimMap(fullMediaUrlByMsgKey, MAX_RAW_MSG_CACHE);
      }
    }
    const inlineButtons = extractInlineButtons(msg.inlineButtons);
    const keyboardButtons = extractKeyboardButtons(msg.keyboardButtons);
    if (!parsed.text && !parsed.mediaType && inlineButtons.length === 0 && keyboardButtons.length === 0) {
      return null;
    }

    const rawEntities = msg.content && msg.content.text && msg.content.text.entities;
    const entities = extractEntities(rawEntities);

    let replyTo = null;
    if (msg.replyInfo && msg.replyInfo.replyToMsgId) {
      const qText =
        msg.replyInfo.quoteText && typeof msg.replyInfo.quoteText.text === 'string'
          ? msg.replyInfo.quoteText.text
          : '';
      replyTo = {
        id: String(msg.replyInfo.replyToMsgId),
        senderName: '',
        text: qText,
      };
    }

    const idStr = String(msg.id);
    const isPendingLocal = idStr.indexOf('.') !== -1;
    const out = {
      id: idStr,
      peerId: peerId,
      senderId: senderId,
      senderName: senderName,
      senderAvatar: avatarUrlById.get(senderId) || '',
      isSelf: isSelf,
      preserveIsSelf: !hasOutgoingFlag && Boolean(isFullEdit),
      isFullEdit: Boolean(isFullEdit),
      isEdited: Boolean(msg.isEdited || isFullEdit),
      text: parsed.text,
      entities: entities,
      mediaType: parsed.mediaType,
      mediaFetchUrl: parsed.mediaFetchUrl,
      inlineButtons: inlineButtons,
      keyboardButtons: keyboardButtons,
      keyboardPlaceholder: msg.keyboardPlaceholder ? String(msg.keyboardPlaceholder) : '',
      isKeyboardSingleUse: Boolean(msg.isKeyboardSingleUse),
      shouldHideKeyboardButtons: Boolean(msg.shouldHideKeyboardButtons),
      reactions: extractReactions(msg.reactions),
      replyToId: replyTo ? replyTo.id : null,
      replyTo: replyTo,
      status: isPendingLocal ? 'sending' : 'delivered',
      timestamp: toMs(msg.date) || Date.now(),
    };
    return out;
  }

  function waitForWorker(timeoutMs) {
    if (workerRef && workerApiReady) return Promise.resolve(workerRef);
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        if (workerRef) resolve(workerRef);
        else reject(new Error('Phiên Telegram đang khởi động, vui lòng thử lại sau vài giây.'));
      }, timeoutMs || 15000);
      workerWaiters.push(function () {
        clearTimeout(timer);
        resolve(workerRef);
      });
    });
  }

  function notifyWorkerReady() {
    workerApiReady = true;
    while (workerWaiters.length > 0) {
      const fn = workerWaiters.shift();
      try { fn(); } catch (_) {}
    }
  }

  function waitForApiReady(timeoutMs) {
    if (workerRef && apiFullyReady) return Promise.resolve(workerRef);
    return new Promise(function (resolve) {
      const timer = setTimeout(function () {
        resolve(workerRef);
      }, timeoutMs || 15000);
      apiReadyWaiters.push(function () {
        clearTimeout(timer);
        resolve(workerRef);
      });
    });
  }

  function notifyApiReady() {
    apiFullyReady = true;
    notifyWorkerReady();
    while (apiReadyWaiters.length > 0) {
      const fn = apiReadyWaiters.shift();
      try { fn(); } catch (_) {}
    }
  }

  async function callWorker(name, args, withCallback) {
    const w = await waitForWorker(15000);
    return new Promise(function (resolve, reject) {
      if (!w) {
        reject(new Error('Phiên Telegram chưa sẵn sàng.'));
        return;
      }
      const messageId = 'zt_' + ++callSeq + '_' + Date.now();
      const timer = setTimeout(function () {
        if (pendingCalls.has(messageId)) {
          pendingCalls.delete(messageId);
          reject(new Error('Hết thời gian chờ phản hồi từ Telegram (' + name + ').'));
        }
      }, 25000);
      pendingCalls.set(messageId, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      const payload = { type: 'callMethod', messageId: messageId, name: name, args: args };
      if (withCallback) payload.withCallback = true;
      origPost.call(w, { payloads: [payload] });
    });
  }

  async function downloadBlobFromWorker(workerUrl, fallbackMime) {
    const res = await callWorker('downloadMedia', [{ url: workerUrl, mediaFormat: 0 }]);
    if (res && res.dataBlob && res.dataBlob.size) {
      return { blob: res.dataBlob, mime: res.mimeType || res.dataBlob.type || fallbackMime };
    }
    if (typeof res === 'string' && res.indexOf('blob:') === 0) {
      const r = await fetch(res);
      const b = await r.blob();
      return { blob: b, mime: b.type || fallbackMime };
    }
    return { blob: null, mime: fallbackMime, rawUndefined: res === undefined };
  }

  function hasProfilePhoto(peerId) {
    const id = String(peerId);
    const c = chatsById.get(id);
    const u = usersById.get(id);
    return Boolean(
      (c && (c.avatarPhotoId || c.avatarHash)) ||
        (u && (u.avatarPhotoId || u.avatarHash)) ||
        id === selfUserId
    );
  }

  function queueAvatarFetch(peerId, priority) {
    const id = String(peerId || '');
    if (!id || avatarUrlById.has(id) || !hasProfilePhoto(id)) return;
    if (avatarAttempted.has(id)) {
      if (priority) {
        const idx = avatarQueue.indexOf(id);
        if (idx > 0) {
          avatarQueue.splice(idx, 1);
          avatarQueue.unshift(id);
        }
      }
      return;
    }
    avatarAttempted.add(id);
    if (priority) avatarQueue.unshift(id);
    else avatarQueue.push(id);
    drainAvatarQueue();
  }

  async function fetchOneAvatar(peerId) {
    try {
      let blob = null;
      let mime = 'image/jpeg';

      if (window.caches) {
        try {
          const cache = await window.caches.open('tt-media-avatars');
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
        avatarAttempted.delete(peerId);
        return;
      }

      if ((!blob || !blob.size) && workerRef) {
        const dl = await downloadBlobFromWorker('avatar' + peerId, mime);
        if (dl.rawUndefined && !apiFullyReady) {
          avatarAttempted.delete(peerId);
          return;
        }
        blob = dl.blob;
        mime = dl.mime;
      }

      if (!blob || !blob.size) return;
      const key = 'av_' + safeKeyPart(ACCOUNT_ID) + '_' + safeKeyPart(peerId) + '.' + extFromMime(mime);
      const url = await uploadBinaryToMediaCache(key, blob);
      if (url) {
        avatarUrlById.set(peerId, url);
        pushSync({
          kind: 'avatar_ready',
          peerId: peerId,
          isSelf: peerId === selfUserId,
          avatarUrl: url,
        });
      }
    } catch (err) {
      debugLog('fetchOneAvatar err peer=' + peerId + ' ' + String(err));
    }
  }

  function drainAvatarQueue() {
    while (activeAvatarFetches < 6 && avatarQueue.length > 0) {
      const id = avatarQueue.shift();
      activeAvatarFetches++;
      fetchOneAvatar(id).finally(function () {
        activeAvatarFetches--;
        drainAvatarQueue();
      });
    }
  }

  function queueMsgMediaFetch(peerId, msgId, mediaFetchUrl, priority) {
    if (!mediaFetchUrl || !peerId || !msgId) return;
    const dedupKey = peerId + ':' + msgId;
    if (mediaAttempted.has(dedupKey)) return;
    mediaAttempted.add(dedupKey);
    const entry = { peerId: String(peerId), msgId: String(msgId), url: String(mediaFetchUrl) };
    if (priority) mediaQueue.unshift(entry);
    else mediaQueue.push(entry);
    drainMediaQueue();
  }

  async function fetchOneMsgMedia(item) {
    try {
      if (!workerRef || !apiFullyReady) {
        mediaAttempted.delete(item.peerId + ':' + item.msgId);
        return;
      }
      let dl = await downloadBlobFromWorker(item.url, 'image/jpeg');
      if ((!dl.blob || !dl.blob.size) && item.url.indexOf('?size=x') !== -1) {
        dl = await downloadBlobFromWorker(item.url.replace('?size=x', ''), 'image/jpeg');
      }
      if (!dl.blob || !dl.blob.size || dl.blob.size > 12 * 1024 * 1024) return;
      if (!isPlayableOrImageMime(dl.mime)) return;
      const isHiResPhoto = item.url.indexOf('photo') === 0 || item.url.indexOf('?size=x') !== -1;
      const key =
        (isHiResPhoto ? 'mx_' : 'm_') +
        safeKeyPart(ACCOUNT_ID) +
        '_' +
        safeKeyPart(item.peerId) +
        '_' +
        safeKeyPart(item.msgId) +
        '.' +
        extFromMime(dl.mime);
      const url = await uploadBinaryToMediaCache(key, dl.blob);
      if (url) {
        pushSync({
          kind: 'media_ready',
          peerId: item.peerId,
          msgId: item.msgId,
          mediaUrl: url,
        });
      }
    } catch (err) {
      debugLog('fetchOneMsgMedia err url=' + item.url + ' ' + String(err));
    }
  }

  function drainMediaQueue() {
    while (activeMediaFetches < 4 && mediaQueue.length > 0) {
      const item = mediaQueue.shift();
      activeMediaFetches++;
      fetchOneMsgMedia(item).finally(function () {
        activeMediaFetches--;
        drainMediaQueue();
      });
    }
  }

  function queueLibMediaFetch(targetKind, itemId, workerUrl, priority) {
    if (!workerUrl || !itemId) return;
    const dedup = targetKind + ':' + itemId;
    if (libMediaAttempted.has(dedup)) return;
    libMediaAttempted.add(dedup);
    const entry = { targetKind: targetKind, itemId: String(itemId), url: String(workerUrl) };
    if (priority) libMediaQueue.unshift(entry);
    else libMediaQueue.push(entry);
    drainLibMediaQueue();
  }

  async function fetchOneLibMedia(item) {
    try {
      if (!workerRef || !apiFullyReady) {
        libMediaAttempted.delete(item.targetKind + ':' + item.itemId);
        return;
      }
      const dl = await downloadBlobFromWorker(item.url, 'image/webp');
      if (!dl.blob || !dl.blob.size || dl.blob.size > 8 * 1024 * 1024) return;
      if (!isPlayableOrImageMime(dl.mime)) return;
      const key =
        'lib_' + safeKeyPart(item.targetKind) + '_' + safeKeyPart(item.itemId) + '.' + extFromMime(dl.mime);
      const url = await uploadBinaryToMediaCache(key, dl.blob);
      if (url) {
        pushSync({
          kind: 'library_media_ready',
          targetKind: item.targetKind,
          itemId: item.itemId,
          mediaUrl: url,
          mimeType: dl.mime,
        });
      }
    } catch (_) {}
  }

  function drainLibMediaQueue() {
    while (activeLibFetches < 6 && libMediaQueue.length > 0) {
      const item = libMediaQueue.shift();
      activeLibFetches++;
      fetchOneLibMedia(item).finally(function () {
        activeLibFetches--;
        drainLibMediaQueue();
      });
    }
  }

  function normalizeStickerItem(st, queuePreview, priority) {
    if (!st || !st.id) return null;
    const id = String(st.id);
    stickersById.set(id, st);
    if (stickersById.size > MAX_STICKERS_CACHE) trimMap(stickersById, MAX_STICKERS_CACHE);
    const isVideo = Boolean(st.isVideo);
    const isLottie = Boolean(st.isLottie);
    if (queuePreview) {
      const wUrl = isLottie ? 'sticker' + id + '?size=m' : 'sticker' + id;
      queueLibMediaFetch('sticker', id, wUrl, priority);
    }
    return {
      id: id,
      emoji: st.emoji || '',
      isVideo: isVideo,
      isLottie: isLottie,
      width: Number(st.width || 128),
      height: Number(st.height || 128),
      thumbDataUri: (st.thumbnail && st.thumbnail.dataUri) || '',
      mediaUrl: '',
    };
  }

  function normalizeGifItem(g, queuePreview, priority) {
    if (!g || !g.id) return null;
    const id = String(g.id);
    gifsById.set(id, g);
    if (gifsById.size > MAX_GIFS_CACHE) trimMap(gifsById, MAX_GIFS_CACHE);
    if (queuePreview) {
      queueLibMediaFetch('gif', id, 'document' + id, priority);
    }
    return {
      id: id,
      width: Number(g.width || 240),
      height: Number(g.height || 180),
      duration: Number(g.duration || 0),
      thumbDataUri: (g.thumbnail && g.thumbnail.dataUri) || '',
      mediaUrl: '',
    };
  }

  async function loadTelegramLibrary(force) {
    if (!workerRef || !apiFullyReady || libraryLoading) return;
    if (libraryLoaded && !force) return;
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
        for (let i = 0; i < results[0].value.length; i++) {
          const r = results[0].value[i];
          if (!r || r.isInactive) continue;
          const em =
            r.reaction && r.reaction.type === 'emoji'
              ? normalizeTelegramReactionEmoji(r.reaction.emoticon)
              : '';
          if (!em || seen.has(em)) continue;
          seen.add(em);
          availableReactions.push({
            emoji: em,
            title: String(r.title || em),
            isPremium: Boolean(r.isPremium),
          });
        }
      }

      const savedGifs = [];
      if (results[1].status === 'fulfilled' && results[1].value && Array.isArray(results[1].value.gifs)) {
        const rawGifs = results[1].value.gifs.slice(0, 36);
        for (let i = 0; i < rawGifs.length; i++) {
          const item = normalizeGifItem(rawGifs[i], i < 20, false);
          if (item) savedGifs.push(item);
        }
      }

      const favoriteStickers = [];
      if (results[2].status === 'fulfilled' && results[2].value && Array.isArray(results[2].value.stickers)) {
        const rawFav = results[2].value.stickers.slice(0, 30);
        for (let i = 0; i < rawFav.length; i++) {
          const item = normalizeStickerItem(rawFav[i], i < 20, false);
          if (item) favoriteStickers.push(item);
        }
      }

      const recentStickers = [];
      if (results[3].status === 'fulfilled' && results[3].value && Array.isArray(results[3].value.stickers)) {
        const rawRec = results[3].value.stickers.slice(0, 30);
        for (let i = 0; i < rawRec.length; i++) {
          const item = normalizeStickerItem(rawRec[i], i < 20, false);
          if (item) recentStickers.push(item);
        }
      }

      const stickerSets = [];
      if (results[4].status === 'fulfilled' && results[4].value && Array.isArray(results[4].value.sets)) {
        const rawSets = results[4].value.sets.slice(0, 40);
        for (let i = 0; i < rawSets.length; i++) {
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
      debugLog(
        'loadLibrary OK reactions=' +
          availableReactions.length +
          ' savedGifs=' +
          savedGifs.length +
          ' favStickers=' +
          favoriteStickers.length +
          ' recentStickers=' +
          recentStickers.length +
          ' stickerSets=' +
          stickerSets.length
      );
      pushSync({
        kind: 'library_snapshot',
        availableReactions: availableReactions,
        savedGifs: savedGifs,
        favoriteStickers: favoriteStickers,
        recentStickers: recentStickers,
        stickerSets: stickerSets,
      });
    } catch (err) {
      debugLog('loadLibrary err=' + String(err));
    } finally {
      libraryLoading = false;
    }
  }

  function findUnreadForChat(resObj, chatId, chatObj) {
    if (chatObj && typeof chatObj.unreadCount === 'number') return chatObj.unreadCount;
    if (!resObj || typeof resObj !== 'object') return 0;
    const trs = resObj.threadReadStatesById && resObj.threadReadStatesById[chatId];
    if (trs && typeof trs === 'object') {
      if (typeof trs.unreadCount === 'number') return trs.unreadCount;
      if (trs['-1'] && typeof trs['-1'].unreadCount === 'number') return trs['-1'].unreadCount;
    }
    const vals = Object.values(resObj);
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) {
          const item = v[j];
          if (item && String(item.chatId || item.id) === chatId && typeof item.unreadCount === 'number') {
            return item.unreadCount;
          }
        }
      } else if (v[chatId] && typeof v[chatId].unreadCount === 'number') {
        return v[chatId].unreadCount;
      }
    }
    return 0;
  }

  function ingestNotifySettingsMap(resObj) {
    if (!resObj || typeof resObj !== 'object') return;
    const candidates = [
      resObj.notifySettingsById,
      resObj.notifyExceptionById,
      resObj.notifyExceptionsById,
    ];
    for (let i = 0; i < candidates.length; i++) {
      const map = candidates[i];
      if (map && typeof map === 'object') {
        const keys = Object.keys(map);
        for (let j = 0; j < keys.length; j++) {
          notifyById.set(String(keys[j]), map[keys[j]]);
        }
      }
    }
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function processDialogsResponse(res, isArchived, queueAvatars) {
    if (!res || !Array.isArray(res.chats)) return { count: 0, ids: [] };
    apiFullyReady = true;
    ingestNotifySettingsMap(res);
    cacheUsersAny(res.users);
    cacheChatsAny(res.chats);

    const statuses =
      res.userStatusesById && typeof res.userStatusesById === 'object' ? res.userStatusesById : {};
    const pinnedSet = new Set(Array.isArray(res.orderedPinnedIds) ? res.orderedPinnedIds.map(String) : []);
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
      const u = usersById.get(peerId);
      const title = c.title || (u ? userDisplayName(u) : peerId);
      const lm = lastMsgMap.get(peerId);
      const st = statuses[peerId];
      conversations.push({
        peerId: peerId,
        threadType: mapThreadType(c),
        title: title,
        username: extractUsername(c, u),
        isBot: isBotPeer(u),
        isArchived: Boolean(isArchived || c.folderId === 1),
        avatar: avatarUrlById.get(peerId) || '',
        lastMessageText: lm ? lm.text : '',
        lastMessageAt: lm ? lm.timestamp : 0,
        lastMessageSender: lm ? (lm.isSelf ? 'Bạn' : lm.senderName) : '',
        unreadCount: findUnreadForChat(res, peerId, c),
        pinned: !isArchived && pinnedSet.has(peerId),
        canSend: canPostToChat(c),
        isMuted: isPeerMuted(peerId, c),
        isOnline: Boolean(st && st.type === 'userStatusOnline'),
        membersCount: Number(c.membersCount || 0),
        isVerified: Boolean(c.isVerified || (u && u.isVerified)),
      });
    }

    if (queueAvatars) {
      if (selfUserId) queueAvatarFetch(selfUserId, true);
      const sortedForAvatars = conversations.slice().sort(function (a, b) {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      });
      const limitAv = Math.min(sortedForAvatars.length, 60);
      for (let i = 0; i < limitAv; i++) {
        queueAvatarFetch(sortedForAvatars[i].peerId, i < 18);
      }
    }

    const selfObj = selfUserId ? usersById.get(selfUserId) : null;
    pushSync({
      kind: 'sync_snapshot',
      selfUser: selfObj
        ? {
            id: String(selfObj.id),
            displayName: userDisplayName(selfObj),
            phone: selfObj.phoneNumber || '',
            avatar: avatarUrlById.get(String(selfObj.id)) || '',
          }
        : null,
      conversations: conversations,
      messages: normalizedMessages,
    });

    return { count: conversations.length, ids: ids };
  }

  async function paginateDialogFolder(isArchived, initialRes, maxPages) {
    let pageRes = initialRes;
    const seenOffsets = new Set();
    let totalFetched = 0;

    if (!pageRes) {
      pageRes = await callWorker('fetchChats', [{ limit: 100, archived: isArchived, withPinned: true }]);
      if (!pageRes || !Array.isArray(pageRes.chats)) return 0;
      const info = processDialogsResponse(pageRes, isArchived, !isArchived);
      totalFetched += info.count;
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

      const cursorKey = String(offsetDate) + ':' + String(offsetId || '') + ':' + String(offsetPeerId);
      if (seenOffsets.has(cursorKey)) break;
      seenOffsets.add(cursorKey);

      const offsetPeer = resolveChatForWorker(offsetPeerId);
      if (!offsetPeer) break;

      await sleepMs(140);
      pageRes = await callWorker('fetchChats', [
        {
          limit: 100,
          archived: isArchived,
          withPinned: false,
          offsetDate: offsetDate,
          offsetId: offsetId,
          offsetPeer: offsetPeer,
        },
      ]);
      if (!pageRes || !Array.isArray(pageRes.chats) || pageRes.chats.length === 0) break;
      const info = processDialogsResponse(pageRes, isArchived, page <= 2 && !isArchived);
      totalFetched += info.count;
      debugLog(
        'paginate archived=' + isArchived + ' page=' + (page + 1) +
        ' got=' + info.count + ' total=' + totalFetched + ' totalChatCount=' + (pageRes.totalChatCount || '?')
      );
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
      debugLog('fullDialogSync done extraActive=' + moreActive + ' archived=' + archivedCount);
    } catch (err) {
      debugLog('fullDialogSync err=' + String((err && err.message) || err));
    } finally {
      fullSyncInFlight = false;
    }
  }

  async function syncFromWorker(isPeriodic, force) {
    if (!workerRef) return;
    if (syncInFlight && syncInFlightPromise) return syncInFlightPromise;
    if (!force && Date.now() - lastSyncMs < 4000) return;
    syncInFlight = true;
    syncInFlightPromise = (async function () {
      try {
        const res = await callWorker('fetchChats', [{ limit: isPeriodic ? 40 : 100, withPinned: true }]);
        lastSyncMs = Date.now();
        if (!res || !Array.isArray(res.chats)) return;
        processDialogsResponse(res, false, true);

        if (!isPeriodic && (force || !fullSyncDone)) {
          // Kick off 100% pagination (all remaining active pages + all archived pages) asynchronously
          syncAllDialogsInBackground(res);
          loadChatFoldersInternal();
        }
      } catch (err) {
        debugLog('syncFromWorker err=' + String((err && err.message) || err));
      } finally {
        syncInFlight = false;
        syncInFlightPromise = null;
      }
    })();
    return syncInFlightPromise;
  }

  async function syncFromIndexedDb() {
    try {
      if (!window.indexedDB || typeof window.indexedDB.databases !== 'function') return;
      const dbs = await window.indexedDB.databases();
      if (!Array.isArray(dbs) || !dbs.some(function (d) { return d && d.name === 'tt-data'; })) return;

      const req = window.indexedDB.open('tt-data');
      req.onsuccess = function () {
        const db = req.result;
        try {
          if (!db.objectStoreNames || db.objectStoreNames.length === 0) { db.close(); return; }
          const storeName = db.objectStoreNames[0];
          const tx = db.transaction(storeName, 'readonly');
          const getReq = tx.objectStore(storeName).get('tt-global-state');
          getReq.onsuccess = function () {
            const gs = getReq.result;
            db.close();
            if (!gs || typeof gs !== 'object') return;
            if (gs.currentUserId) selfUserId = String(gs.currentUserId);

            if (gs.chats && gs.chats.notifyExceptionById) {
              const nk = Object.keys(gs.chats.notifyExceptionById);
              for (let i = 0; i < nk.length; i++) {
                notifyById.set(String(nk[i]), gs.chats.notifyExceptionById[nk[i]]);
              }
            }

            if (gs.users && gs.users.byId) cacheUsersAny(gs.users.byId);
            if (gs.chats && gs.chats.byId) cacheChatsAny(gs.chats.byId);

            const cMap = (gs.chats && gs.chats.byId) || {};
            const activeArr =
              (gs.chats && gs.chats.listIds && Array.isArray(gs.chats.listIds.active) && gs.chats.listIds.active) || [];
            const archivedArr =
              (gs.chats && gs.chats.listIds && Array.isArray(gs.chats.listIds.archived) && gs.chats.listIds.archived) || [];
            const archivedSet = new Set(archivedArr.map(String));
            const seenIds = new Set();
            const allIds = [];
            for (let i = 0; i < activeArr.length; i++) {
              const id = String(activeArr[i]);
              if (!seenIds.has(id)) { seenIds.add(id); allIds.push(id); }
            }
            for (let i = 0; i < archivedArr.length; i++) {
              const id = String(archivedArr[i]);
              if (!seenIds.has(id)) { seenIds.add(id); allIds.push(id); }
            }
            const mapKeys = Object.keys(cMap);
            for (let i = 0; i < mapKeys.length; i++) {
              const id = String(mapKeys[i]);
              if (!seenIds.has(id)) { seenIds.add(id); allIds.push(id); }
            }
            if (!allIds.length) return;

            const pinnedArr =
              (gs.chats && gs.chats.orderedPinnedIds && gs.chats.orderedPinnedIds.active) || [];
            const pinnedSet = new Set(Array.isArray(pinnedArr) ? pinnedArr.map(String) : []);
            const msgByChat = (gs.messages && gs.messages.byChatId) || {};
            const readByChat = (gs.threadReadStates && gs.threadReadStates.byId) || {};

            const conversations = [];
            const messages = [];

            for (let i = 0; i < allIds.length; i++) {
              const peerId = allIds[i];
              const c = chatsById.get(peerId);
              if (!c || c.isForbidden) continue;
              const u = usersById.get(peerId);
              const title = c.title || (u ? userDisplayName(u) : peerId);

              let latest = null;
              const bucket = msgByChat[peerId] && msgByChat[peerId].byId;
              if (bucket && typeof bucket === 'object') {
                const rawList = Object.values(bucket);
                rawList.sort(function (a, b) { return (a.date || 0) - (b.date || 0); });
                const tail = rawList.slice(-20);
                for (let j = 0; j < tail.length; j++) {
                  const nm = normalizeMsg(tail[j]);
                  if (nm) {
                    messages.push(nm);
                    if (!latest || nm.timestamp >= latest.timestamp) latest = nm;
                  }
                }
              }

              const rs = readByChat[peerId] && readByChat[peerId]['-1'];
              const unread =
                rs && typeof rs.unreadCount === 'number'
                  ? rs.unreadCount
                  : typeof c.unreadCount === 'number'
                    ? c.unreadCount
                    : 0;

              const isArch = archivedSet.has(peerId) || c.folderId === 1;
              conversations.push({
                peerId: peerId,
                threadType: mapThreadType(c),
                title: title,
                username: extractUsername(c, u),
                isBot: isBotPeer(u),
                isArchived: isArch,
                avatar: avatarUrlById.get(peerId) || '',
                lastMessageText: latest ? latest.text : '',
                lastMessageAt: latest ? latest.timestamp : 0,
                lastMessageSender: latest ? (latest.isSelf ? 'Bạn' : latest.senderName) : '',
                unreadCount: unread,
                pinned: !isArch && pinnedSet.has(peerId),
                canSend: canPostToChat(c),
                isMuted: isPeerMuted(peerId, c),
                membersCount: Number(c.membersCount || 0),
                isVerified: Boolean(c.isVerified || (u && u.isVerified)),
              });
            }

            if (conversations.length > 0 || selfUserId) {
              activateHeadlessLowMemoryMode();
              const selfObj = selfUserId ? usersById.get(selfUserId) : null;
              pushSync({
                kind: 'sync_snapshot',
                selfUser: selfObj
                  ? { id: String(selfObj.id), displayName: userDisplayName(selfObj), phone: selfObj.phoneNumber || '' }
                  : selfUserId
                    ? { id: selfUserId, displayName: '', phone: '' }
                    : null,
                conversations: conversations,
                messages: messages,
              });
            }
          };
        } catch (_) {
          try { db.close(); } catch (_) {}
        }
      };
    } catch (_) {}
  }

  function emitNormalizedMessage(raw, isFromNew, replaceLocalId, isFullEdit) {
    const nm = normalizeMsg(raw, isFullEdit);
    if (!nm) return;
    if (replaceLocalId !== undefined && replaceLocalId !== null) {
      nm.replaceLocalId = String(replaceLocalId);
    }
    const c = chatsById.get(nm.peerId);
    const u = usersById.get(nm.peerId);
    if (nm.senderId) queueAvatarFetch(nm.senderId, false);
    if (nm.mediaFetchUrl) queueMsgMediaFetch(nm.peerId, nm.id, nm.mediaFetchUrl, Boolean(isFullEdit));
    pushSync({
      kind: 'new_message',
      isFullEdit: Boolean(isFullEdit),
      incrementUnread: Boolean(isFromNew) && !nm.isSelf && !isFullEdit,
      conversation: c
        ? {
            peerId: nm.peerId,
            threadType: mapThreadType(c),
            title: c.title || (u ? userDisplayName(u) : nm.peerId),
            username: extractUsername(c, u),
            isBot: isBotPeer(u),
            isArchived: c.folderId === 1,
            avatar: avatarUrlById.get(nm.peerId) || '',
            canSend: canPostToChat(c),
            isMuted: isPeerMuted(nm.peerId, c),
            membersCount: Number(c.membersCount || 0),
            isVerified: Boolean(c.isVerified || (u && u.isVerified)),
          }
        : null,
      message: nm,
    });
  }

  function handleWorkerUpdate(upd) {
    if (!upd || typeof upd !== 'object') return;
    const t = upd['@type'];
    if (DEBUG_ENABLED && dbgUpdateCount < 35) {
      dbgUpdateCount++;
      debugLog('upd #' + dbgUpdateCount + ' @type=' + t + ' chatId=' + (upd.chatId || upd.id || ''));
    }
    switch (t) {
      case 'updateApiReady': {
        notifyApiReady();
        if (isSessionAuthenticated) {
          callWorker('updateIsOnline', [true]).catch(function () {});
          setTimeout(function () { syncFromWorker(false, true); }, 250);
          setTimeout(function () { loadTelegramLibrary(false); }, 3200);
        }
        break;
      }
      case 'updateAuthorizationState': {
        if (upd.authorizationState === 'authorizationStateWaitQrCode') {
          isSessionAuthenticated = false;
          const existingStyle = document.getElementById('zt-headless-style');
          if (existingStyle && existingStyle.parentNode) {
            existingStyle.parentNode.removeChild(existingStyle);
          }
          pushSync({ kind: 'auth_state', state: 'wait_qr' });
          startQrWatcher();
        } else if (upd.authorizationState === 'authorizationStateReady') {
          activateHeadlessLowMemoryMode();
          pushSync({ kind: 'auth_state', state: 'ready' });
          setTimeout(function () { syncFromWorker(false, true); }, 600);
        }
        break;
      }
      case 'updateCurrentUser': {
        if (upd.currentUser) {
          cacheUser(Object.assign({}, upd.currentUser, { isSelf: true }));
          queueAvatarFetch(String(upd.currentUser.id), true);
          syncFromWorker(false, false);
        }
        break;
      }
      case 'updateEntities': {
        if (upd.users) cacheUsersAny(upd.users);
        if (upd.chats) cacheChatsAny(upd.chats);
        break;
      }
      case 'updateUser': {
        if (upd.user) cacheUser(Object.assign({ id: upd.id }, upd.user));
        break;
      }
      case 'updateUsers': {
        if (upd.users) cacheUsersAny(upd.users);
        break;
      }
      case 'updateChat': {
        if (upd.chat) cacheChat(Object.assign({ id: upd.id }, upd.chat));
        break;
      }
      case 'updateChats': {
        if (upd.chats) cacheChatsAny(upd.chats);
        break;
      }
      case 'updateChatNotifySettings': {
        const pidRaw = upd.id || upd.chatId;
        const ns = upd.notifySettings || upd.settings;
        if (pidRaw && ns) {
          const pid = String(pidRaw);
          notifyById.set(pid, ns);
          pushSync({
            kind: 'mute_state',
            peerId: pid,
            isMuted: isPeerMuted(pid, chatsById.get(pid)),
          });
        }
        break;
      }
      case 'updateChatPinned': {
        if (upd.id !== undefined) {
          const pid = String(upd.id);
          const c = chatsById.get(pid);
          if (c) c.isPinned = Boolean(upd.isPinned);
          pushSync({
            kind: 'chat_pinned_updated',
            peerId: pid,
            pinned: Boolean(upd.isPinned),
          });
        }
        break;
      }
      case 'updateThreadReadState': {
        if (upd.chatId && upd.readState && (upd.threadId === undefined || upd.threadId === -1)) {
          if (typeof upd.readState.unreadCount === 'number') {
            pushSync({
              kind: 'read_state',
              peerId: String(upd.chatId),
              unreadCount: upd.readState.unreadCount,
            });
          } else if (typeof upd.readState.hasUnreadMark === 'boolean') {
            pushSync({
              kind: 'read_state',
              peerId: String(upd.chatId),
              unreadCount: upd.readState.hasUnreadMark ? 1 : 0,
            });
          }
        }
        break;
      }
      case 'updateMessage': {
        if (upd.message && (upd.isFull || upd.isFromNew || upd.message.content || upd.message.inlineButtons)) {
          const raw = Object.assign({ id: upd.id, chatId: upd.chatId }, upd.message);
          emitNormalizedMessage(raw, Boolean(upd.isFromNew), null, Boolean(upd.isFull));
        }
        break;
      }
      case 'updateChatLastMessage': {
        if (upd.lastMessage) {
          const raw = Object.assign({ chatId: upd.id }, upd.lastMessage);
          emitNormalizedMessage(raw, false, null);
        }
        break;
      }
      case 'newMessage':
      case 'updateMessageSendSucceeded': {
        const raw = upd.message || (upd.id !== undefined && upd.chatId ? upd : null);
        if (raw) {
          emitNormalizedMessage(raw, false, t === 'updateMessageSendSucceeded' ? upd.localId : null);
        }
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
        if (chatIdRaw) {
          const ts = upd.typingStatus;
          const actionType = ts && (ts.type || ts.action) ? String(ts.type || ts.action) : '';
          const active = Boolean(actionType && actionType !== 'cancel');
          const uid = String(upd.peerId || (ts && ts.userId) || chatIdRaw || '');
          if (uid && selfUserId && uid === selfUserId) break;
          const u = uid ? usersById.get(uid) : null;
          const c = chatsById.get(String(chatIdRaw));
          const senderName = u
            ? userDisplayName(u)
            : String(chatIdRaw).indexOf('-') !== 0 && c && c.title
              ? c.title
              : '';
          debugLog('typing chat=' + chatIdRaw + ' sender=' + uid + ' (' + senderName + ') type=' + actionType + ' active=' + active);
          pushSync({
            kind: 'typing',
            peerId: String(chatIdRaw),
            senderId: uid,
            senderName: senderName,
            actionType: actionType || 'typing',
            active: active,
          });
        }
        break;
      }
      case 'updateUserStatus': {
        if (upd.userId && upd.status) {
          pushSync({
            kind: 'user_status',
            peerId: String(upd.userId),
            isOnline: upd.status.type === 'userStatusOnline',
          });
        }
        break;
      }
      case 'deleteMessages': {
        if (Array.isArray(upd.ids) && upd.ids.length > 0) {
          pushSync({
            kind: 'messages_deleted',
            peerId: upd.chatId ? String(upd.chatId) : '',
            msgIds: upd.ids.map(String),
          });
        }
        break;
      }
      case 'updateMessageSendFailed':
      case 'updateScheduledMessageSendFailed': {
        pushSync({
          kind: 'send_failed',
          peerId: upd.chatId ? String(upd.chatId) : '',
          localId: upd.localId !== undefined ? String(upd.localId) : '',
          error: String(upd.error || 'Telegram từ chối gửi tin nhắn vào hội thoại này.'),
        });
        break;
      }
    }
  }

  function attachWorker(worker) {
    if (!worker || worker.__ztHooked) return;
    worker.__ztHooked = true;
    workerRef = worker;
    debugLog('attachWorker hooked! href=' + location.href);

    worker.addEventListener('message', function (ev) {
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
      setTimeout(function () { syncFromWorker(false, false); }, 1800);
      setInterval(function () {
        if (isSessionAuthenticated && workerRef) {
          callWorker('updateIsOnline', [true]).catch(function () {});
        }
      }, 50000);
      setInterval(function () {
        if (isSessionAuthenticated && workerRef) syncFromWorker(true, false);
      }, 90000);
    }
  }

  function patchInitPayload(node, depth, workerInstance) {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (node.type === 'initApi' && workerInstance) {
      attachWorker(workerInstance);
    }
    if ('isWebmSupported' in node && 'maxBufferSize' in node) {
      if (workerInstance) attachWorker(workerInstance);
      if (!node.sessionData && !node.dcId) {
        node.dcId = 5;
        startQrWatcher();
      } else if (node.sessionData) {
        activateHeadlessLowMemoryMode();
        setTimeout(function () { syncFromWorker(false, false); }, 1200);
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

  Worker.prototype.postMessage = function (message, transfer) {
    try { patchInitPayload(message, 0, this); } catch (_) {}
    return arguments.length > 1
      ? origPost.call(this, message, transfer)
      : origPost.call(this, message);
  };

  async function ensureFullChat(peerId) {
    const id = String(peerId);
    if (!workerRef || !apiFullyReady) {
      await waitForApiReady(14000);
    }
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

  function makeReplyInfo(replyToId) {
    if (!replyToId) return undefined;
    const numReply = Number(replyToId);
    return Number.isFinite(numReply) && numReply > 0
      ? { type: 'message', replyToMsgId: numReply }
      : undefined;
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
          title: title,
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
      debugLog('fetchChatFolders count=' + folders.length);
      pushSync({ kind: 'folders_ready', folders: folders });
    } catch (err) {
      debugLog('fetchChatFolders err=' + String((err && err.message) || err));
    }
  }

  async function fetchBotInfoInternal(peerId, force) {
    const id = String(peerId);
    if (!id || id.indexOf('-') === 0) return;
    if (!force && botInfoFetched.has(id)) return;
    const chat = await ensureFullChat(id);
    const u = usersById.get(id);
    if (!chat || (!isBotPeer(u) && !force)) return;
    botInfoFetched.add(id);
    try {
      const res = await callWorker('fetchFullUser', [{ id: id, accessHash: chat.accessHash || (u && u.accessHash) || '' }]);
      const bi = res && res.fullInfo && res.fullInfo.botInfo;
      if (!bi) return;
      const commands = Array.isArray(bi.commands)
        ? bi.commands
            .filter(function (c) { return c && c.command; })
            .map(function (c) {
              return { command: String(c.command), description: String(c.description || '') };
            })
        : [];
      const menuButton = bi.menuButton
        ? {
            type: String(bi.menuButton.type || 'commands'),
            text: bi.menuButton.text ? String(bi.menuButton.text) : '',
            url: bi.menuButton.url ? String(bi.menuButton.url) : '',
          }
        : { type: 'commands', text: '', url: '' };
      debugLog('botInfo peer=' + id + ' cmds=' + commands.length + ' menu=' + menuButton.type);
      pushSync({
        kind: 'bot_info_ready',
        peerId: id,
        description: String(bi.description || ''),
        commands: commands,
        menuButton: menuButton,
      });
    } catch (err) {
      botInfoFetched.delete(id);
      debugLog('fetchBotInfo err peer=' + id + ' ' + String(err));
    }
  }

  window.__ZT_TG_BRIDGE__ = {
    syncNow: function () {
      return syncFromWorker(false, true);
    },
    fetchHistory: async function (peerId, limit) {
      try {
        const id = String(peerId);
        const chat = await ensureFullChat(id);
        if (!chat) return;
        queueAvatarFetch(id, true);
        if (isBotPeer(usersById.get(id))) {
          fetchBotInfoInternal(id, false);
        }
        const res = await callWorker('fetchMessages', [{ chat: chat, threadId: -1, limit: limit || 50 }]);
        if (!res) return;
        cacheUsersAny(res.users);
        cacheChatsAny(res.chats);
        const list = [];
        if (Array.isArray(res.messages)) {
          for (let i = 0; i < res.messages.length; i++) {
            const nm = normalizeMsg(res.messages[i]);
            if (nm) list.push(nm);
          }
        }
        list.sort(function (a, b) { return a.timestamp - b.timestamp; });
        let mediaQueued = 0;
        let sendersQueued = 0;
        for (let i = list.length - 1; i >= 0; i--) {
          const item = list[i];
          if (item.senderId && sendersQueued < 25) {
            queueAvatarFetch(item.senderId, true);
            sendersQueued++;
          }
          if (item.mediaFetchUrl && mediaQueued < 16) {
            queueMsgMediaFetch(id, item.id, item.mediaFetchUrl, true);
            mediaQueued++;
          }
        }
        let inlineCount = 0;
        let kbCount = 0;
        for (let i = 0; i < list.length; i++) {
          if (list[i].inlineButtons && list[i].inlineButtons.length) inlineCount++;
          if (list[i].keyboardButtons && list[i].keyboardButtons.length) kbCount++;
        }
        debugLog('fetchHistory peer=' + id + ' count=' + list.length + ' inline=' + inlineCount + ' kb=' + kbCount);
        pushSync({ kind: 'history_batch', peerId: id, messages: list });
        // Also fetch pinned messages for this conversation asynchronously
        callWorker('fetchPinnedMessages', [{ chat: chat, threadId: -1 }])
          .then(function (pinRes) {
            if (!pinRes || !Array.isArray(pinRes.messages)) return;
            const pinned = [];
            for (let i = 0; i < pinRes.messages.length && i < 20; i++) {
              const nm = normalizeMsg(pinRes.messages[i]);
              if (nm) pinned.push(nm);
            }
            pushSync({ kind: 'pinned_messages_ready', peerId: id, messages: pinned });
          })
          .catch(function () {});
      } catch (err) {
        debugLog('fetchHistory err peer=' + peerId + ' ' + String(err));
      }
    },
    fetchOlderHistory: async function (peerId, offsetId, limit) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        const off = Number(offsetId || 0);
        const res = await callWorker('fetchMessages', [
          { chat: chat, threadId: -1, offsetId: off > 0 ? off : undefined, limit: limit || 40 },
        ]);
        if (!res) return;
        cacheUsersAny(res.users);
        cacheChatsAny(res.chats);
        const list = [];
        if (Array.isArray(res.messages)) {
          for (let i = 0; i < res.messages.length; i++) {
            const nm = normalizeMsg(res.messages[i]);
            if (nm) list.push(nm);
          }
        }
        list.sort(function (a, b) { return a.timestamp - b.timestamp; });
        let mediaQueued = 0;
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].senderId) queueAvatarFetch(list[i].senderId, false);
          if (list[i].mediaFetchUrl && mediaQueued < 12) {
            queueMsgMediaFetch(id, list[i].id, list[i].mediaFetchUrl, false);
            mediaQueued++;
          }
        }
        debugLog('fetchOlderHistory peer=' + id + ' offset=' + off + ' got=' + list.length);
        pushSync({
          kind: 'older_history_batch',
          peerId: id,
          messages: list,
          hasMore: list.length >= Math.min(20, limit || 40),
        });
      } catch (err) {
        debugLog('fetchOlderHistory err=' + String(err));
        pushSync({ kind: 'older_history_batch', peerId: id, messages: [], hasMore: false });
      }
    },
    editMessage: async function (peerId, messageId, newText) {
      const id = String(peerId);
      const numId = Number(messageId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat || !Number.isFinite(numId) || numId <= 0) {
          throw new Error('Không tìm thấy tin nhắn cần chỉnh sửa.');
        }
        const raw = rawMessagesByKey.get(id + ':' + String(messageId)) || {
          id: numId,
          chatId: id,
          date: Math.floor(Date.now() / 1000) - 60,
          content: {},
        };
        await callWorker('editMessage', [{ chat: chat, message: raw, text: String(newText || '') }]);
        pushSync({ kind: 'action_feedback', ok: true, message: 'Đã cập nhật tin nhắn.' });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không sửa được tin nhắn: ' + String((err && err.message) || err),
        });
      }
    },
    deleteMessages: async function (peerId, messageIds, shouldDeleteForAll) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        const ids = (Array.isArray(messageIds) ? messageIds : [messageIds])
          .map(Number)
          .filter(function (n) { return Number.isFinite(n) && n > 0; });
        if (ids.length === 0) return;
        await callWorker('deleteMessages', [
          { chat: chat, messageIds: ids, shouldDeleteForAll: Boolean(shouldDeleteForAll) },
        ]);
        pushSync({ kind: 'messages_deleted', peerId: id, msgIds: ids.map(String) });
        pushSync({ kind: 'action_feedback', ok: true, message: 'Đã xóa tin nhắn.' });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không xóa được tin nhắn: ' + String((err && err.message) || err),
        });
      }
    },
    forwardMessages: async function (fromPeerId, toPeerId, messageIds) {
      const fromId = String(fromPeerId);
      const toId = String(toPeerId);
      try {
        const fromChat = await ensureFullChat(fromId);
        const toChat = await ensureFullChat(toId);
        if (!fromChat || !toChat) throw new Error('Không tìm thấy hội thoại nguồn hoặc đích.');
        const rawList = [];
        const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
        for (let i = 0; i < ids.length; i++) {
          const mid = String(ids[i]);
          let raw = rawMessagesByKey.get(fromId + ':' + mid);
          if (!raw) {
            const numId = Number(mid);
            if (Number.isFinite(numId) && numId > 0) {
              const fetched = await callWorker('fetchMessage', [{ chat: fromChat, messageId: numId }]);
              if (fetched && fetched.message) raw = fetched.message;
            }
          }
          if (raw) rawList.push(raw);
        }
        if (rawList.length === 0) throw new Error('Không tìm thấy dữ liệu tin nhắn để chuyển tiếp.');
        await callWorker('forwardMessages', [
          { fromChat: fromChat, toChat: toChat, toThreadId: -1, messages: rawList },
        ]);
        pushSync({ kind: 'action_feedback', ok: true, message: 'Đã chuyển tiếp tin nhắn.' });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không chuyển tiếp được tin nhắn: ' + String((err && err.message) || err),
        });
      }
    },
    pinMessage: async function (peerId, messageId, isUnpin) {
      const id = String(peerId);
      const numId = Number(messageId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat || !Number.isFinite(numId) || numId <= 0) throw new Error('Tin nhắn không hợp lệ.');
        await callWorker('pinMessage', [
          { chat: chat, messageId: numId, isUnpin: Boolean(isUnpin), isOneSide: false, isSilent: false },
        ]);
        const pinRes = await callWorker('fetchPinnedMessages', [{ chat: chat, threadId: -1 }]);
        const pinned = [];
        if (pinRes && Array.isArray(pinRes.messages)) {
          for (let i = 0; i < pinRes.messages.length && i < 20; i++) {
            const nm = normalizeMsg(pinRes.messages[i]);
            if (nm) pinned.push(nm);
          }
        }
        pushSync({ kind: 'pinned_messages_ready', peerId: id, messages: pinned });
        pushSync({
          kind: 'action_feedback',
          ok: true,
          message: isUnpin ? 'Đã bỏ ghim tin nhắn.' : 'Đã ghim tin nhắn.',
        });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không thể ghim/bỏ ghim tin nhắn: ' + String((err && err.message) || err),
        });
      }
    },
    fetchPinnedMessages: async function (peerId) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        const pinRes = await callWorker('fetchPinnedMessages', [{ chat: chat, threadId: -1 }]);
        const pinned = [];
        if (pinRes && Array.isArray(pinRes.messages)) {
          for (let i = 0; i < pinRes.messages.length && i < 20; i++) {
            const nm = normalizeMsg(pinRes.messages[i]);
            if (nm) pinned.push(nm);
          }
        }
        pushSync({ kind: 'pinned_messages_ready', peerId: id, messages: pinned });
      } catch (_) {}
    },
    toggleChatPinned: async function (peerId, shouldBePinned) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('toggleChatPinned', [{ chat: chat, shouldBePinned: Boolean(shouldBePinned) }]);
        pushSync({ kind: 'chat_pinned_updated', peerId: id, pinned: Boolean(shouldBePinned) });
        pushSync({
          kind: 'action_feedback',
          ok: true,
          message: shouldBePinned ? 'Đã ghim hội thoại.' : 'Đã bỏ ghim hội thoại.',
        });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không thể ghim hội thoại: ' + String((err && err.message) || err),
        });
      }
    },
    setChatMuted: async function (peerId, mute) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        const mutedUntil = mute ? 2147483647 : 0;
        await callWorker('updateChatNotifySettings', [
          { chat: chat, settings: { mutedUntil: mutedUntil, shouldShowPreviews: true } },
        ]);
        notifyById.set(id, { mutedUntil: mutedUntil });
        pushSync({ kind: 'mute_state', peerId: id, isMuted: Boolean(mute) });
        pushSync({
          kind: 'action_feedback',
          ok: true,
          message: mute ? 'Đã tắt thông báo hội thoại.' : 'Đã bật thông báo hội thoại.',
        });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không thay đổi được cài đặt thông báo: ' + String((err && err.message) || err),
        });
      }
    },
    toggleChatArchived: async function (peerId, archived) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại.');
        await callWorker('toggleChatArchived', [{ chat: chat, folderId: archived ? 1 : 0 }]);
        const c = chatsById.get(id);
        if (c) c.folderId = archived ? 1 : 0;
        pushSync({ kind: 'chat_archived_updated', peerId: id, isArchived: Boolean(archived) });
        pushSync({
          kind: 'action_feedback',
          ok: true,
          message: archived ? 'Đã chuyển vào Lưu trữ.' : 'Đã bỏ lưu trữ hội thoại.',
        });
      } catch (err) {
        pushSync({
          kind: 'action_feedback',
          ok: false,
          message: 'Không thể lưu trữ hội thoại: ' + String((err && err.message) || err),
        });
      }
    },
    markChatUnread: async function (peerId, unread) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        if (unread) {
          await callWorker('toggleDialogUnread', [{ chat: chat, hasUnreadMark: true }]);
          pushSync({ kind: 'read_state', peerId: id, unreadCount: 1 });
        } else {
          await callWorker('markMessageListRead', [{ chat: chat, threadId: -1, maxId: 0 }]);
          await callWorker('toggleDialogUnread', [{ chat: chat, hasUnreadMark: false }]).catch(function () {});
          pushSync({ kind: 'read_state', peerId: id, unreadCount: 0 });
        }
      } catch (_) {}
    },
    searchMessagesInChat: async function (peerId, query, filterType) {
      const id = String(peerId);
      const q = String(query || '').trim();
      const fType = String(filterType || 'text');
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        const res = await callWorker('searchMessagesInChat', [
          { peer: chat, type: fType, query: q, threadId: -1, limit: 40 },
        ]);
        const list = [];
        if (res) {
          cacheUsersAny(res.users);
          cacheChatsAny(res.chats);
          if (Array.isArray(res.messages)) {
            for (let i = 0; i < res.messages.length; i++) {
              const nm = normalizeMsg(res.messages[i]);
              if (nm) {
                if (nm.mediaFetchUrl && i < 16) {
                  queueMsgMediaFetch(id, nm.id, nm.mediaFetchUrl, true);
                }
                list.push(nm);
              }
            }
          }
        }
        debugLog('searchMessagesInChat peer=' + id + ' type=' + fType + ' q=' + q + ' got=' + list.length);
        pushSync({
          kind: 'chat_search_messages_results',
          peerId: id,
          query: q,
          filterType: fType,
          totalCount: Number((res && res.totalCount) || list.length),
          messages: list,
        });
      } catch (err) {
        debugLog('searchMessagesInChat err=' + String(err));
        pushSync({
          kind: 'chat_search_messages_results',
          peerId: id,
          query: q,
          filterType: fType,
          totalCount: 0,
          messages: [],
        });
      }
    },
    fetchChatInfo: async function (peerId) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        const isPrivate = !id.startsWith('-');
        const u = usersById.get(id);
        const tasks = [
          isPrivate
            ? callWorker('fetchFullUser', [{ id: id, accessHash: chat.accessHash || (u && u.accessHash) || '' }])
            : callWorker('fetchFullChat', [chat]),
          callWorker('fetchPinnedMessages', [{ chat: chat, threadId: -1 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'media', query: '', threadId: -1, limit: 30 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'documents', query: '', threadId: -1, limit: 25 }]),
          callWorker('searchMessagesInChat', [{ peer: chat, type: 'links', query: '', threadId: -1, limit: 25 }]),
        ];
        const isSupergroup = id.startsWith('-100') && chat.type !== 'chatTypeChannel';
        if (isSupergroup) {
          tasks.push(callWorker('fetchMembers', [{ chat: chat, memberFilter: 'recent', offset: 0 }]));
        }
        const settled = await Promise.allSettled(tasks);
        const fullRes = settled[0].status === 'fulfilled' ? settled[0].value : null;
        if (fullRes) {
          cacheUsersAny(fullRes.users);
          cacheChatsAny(fullRes.chats);
        }
        const fullInfo = (fullRes && fullRes.fullInfo) || {};
        const about = String(fullInfo.about || (fullInfo.botInfo && fullInfo.botInfo.description) || '');
        const rawMembers =
          (settled[5] && settled[5].status === 'fulfilled' && settled[5].value && settled[5].value.members) ||
          fullInfo.members ||
          [];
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

        const extractMsgs = function (idx, queueMediaCount) {
          if (settled[idx].status !== 'fulfilled' || !settled[idx].value) return [];
          const val = settled[idx].value;
          cacheUsersAny(val.users);
          cacheChatsAny(val.chats);
          const out = [];
          const arr = Array.isArray(val.messages) ? val.messages : [];
          for (let i = 0; i < arr.length; i++) {
            const nm = normalizeMsg(arr[i]);
            if (nm) {
              if (nm.mediaFetchUrl && i < queueMediaCount) {
                queueMsgMediaFetch(id, nm.id, nm.mediaFetchUrl, true);
              }
              out.push(nm);
            }
          }
          return out;
        };

        const pinnedMessages = extractMsgs(1, 4);
        const sharedMedia = extractMsgs(2, 18);
        const sharedFiles = extractMsgs(3, 0);
        const sharedLinks = extractMsgs(4, 0);

        debugLog(
          'fetchChatInfo peer=' + id +
          ' members=' + members.length +
          ' media=' + sharedMedia.length +
          ' files=' + sharedFiles.length +
          ' links=' + sharedLinks.length +
          ' pinned=' + pinnedMessages.length
        );
        pushSync({
          kind: 'chat_info_ready',
          peerId: id,
          about: about,
          membersCount: Number(chat.membersCount || fullInfo.membersCount || members.length || 0),
          inviteLink: fullInfo.inviteLink ? String(fullInfo.inviteLink) : '',
          members: members,
          pinnedMessages: pinnedMessages,
          sharedMedia: sharedMedia,
          sharedFiles: sharedFiles,
          sharedLinks: sharedLinks,
        });
      } catch (err) {
        debugLog('fetchChatInfo err peer=' + id + ' ' + String(err));
      }
    },
    fetchChatFolders: function () {
      return loadChatFoldersInternal();
    },
    sendTyping: async function (peerId) {
      try {
        const id = String(peerId);
        const chat = resolveChatForWorker(id);
        if (!workerRef || !apiFullyReady || needsFullAccessHash(id, chat)) return;
        await callWorker('sendMessageAction', [{ peer: chat, threadId: -1, action: { type: 'typing' } }]);
      } catch (_) {}
    },
    setOnline: async function (isOnline) {
      try {
        if (!workerRef || !apiFullyReady) return;
        await callWorker('updateIsOnline', [Boolean(isOnline)]);
      } catch (_) {}
    },
    fetchFullMedia: async function (peerId, msgId) {
      const id = String(peerId);
      const mid = String(msgId);
      const cacheKey = id + ':' + mid;
      if (!id || !mid || fullMediaAttempted.has(cacheKey)) return;
      fullMediaAttempted.add(cacheKey);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) {
          fullMediaAttempted.delete(cacheKey);
          return;
        }
        let fullUrl = fullMediaUrlByMsgKey.get(cacheKey);
        if (!fullUrl) {
          const numId = Number(mid);
          if (Number.isFinite(numId) && numId > 0) {
            const fetched = await callWorker('fetchMessage', [{ chat: chat, messageId: numId }]);
            if (fetched && fetched.message) {
              const parsed = extractMsgContent(fetched.message);
              fullUrl = parsed.fullMediaFetchUrl || parsed.mediaFetchUrl;
              if (fullUrl) fullMediaUrlByMsgKey.set(cacheKey, fullUrl);
            }
          }
        }
        if (!fullUrl) return;
        const dl = await downloadBlobFromWorker(fullUrl, 'image/jpeg');
        if (!dl.blob || !dl.blob.size || dl.blob.size > 16 * 1024 * 1024) return;
        if (!isPlayableOrImageMime(dl.mime)) return;
        const key =
          'mhd_' +
          safeKeyPart(ACCOUNT_ID) +
          '_' +
          safeKeyPart(id) +
          '_' +
          safeKeyPart(mid) +
          '.' +
          extFromMime(dl.mime);
        const url = await uploadBinaryToMediaCache(key, dl.blob);
        if (url) {
          debugLog('fetchFullMedia OK peer=' + id + ' msg=' + mid + ' bytes=' + dl.blob.size);
          pushSync({ kind: 'full_media_ready', peerId: id, msgId: mid, fullMediaUrl: url });
        }
      } catch (err) {
        fullMediaAttempted.delete(cacheKey);
        debugLog('fetchFullMedia err peer=' + id + ' msg=' + mid + ' ' + String(err));
      }
    },
    fetchBotInfo: function (peerId) {
      return fetchBotInfoInternal(peerId, true);
    },
    clickInlineButton: async function (peerId, messageId, buttonType, dataOrUrl) {
      const id = String(peerId);
      const msgNum = Number(messageId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại Telegram.');
        if (buttonType === 'webView' || buttonType === 'simpleWebView') {
          const u = usersById.get(id);
          const botObj = Object.assign({ id: id, accessHash: chat.accessHash || (u && u.accessHash) || '' }, u || chat);
          let res = null;
          if (buttonType === 'simpleWebView') {
            res = await callWorker('requestSimpleWebView', [{ bot: botObj, url: String(dataOrUrl || '') }]);
          } else {
            res = await callWorker('requestWebView', [
              { peer: chat, bot: botObj, url: String(dataOrUrl || ''), isFromBotMenu: false },
            ]);
          }
          pushSync({
            kind: 'callback_answer',
            peerId: id,
            messageId: String(messageId || ''),
            url: (res && res.url) || String(dataOrUrl || ''),
            message: '',
            alert: false,
          });
          return;
        }
        if (!Number.isFinite(msgNum) || msgNum <= 0) return;
        const ans = await callWorker('answerCallbackButton', [
          {
            chatId: chat.id,
            accessHash: chat.accessHash,
            messageId: msgNum,
            data: buttonType === 'game' ? undefined : String(dataOrUrl || ''),
            isGame: buttonType === 'game',
          },
        ]);
        debugLog('callbackAnswer peer=' + id + ' msg=' + msgNum + ' res=' + JSON.stringify(ans || {}));
        pushSync({
          kind: 'callback_answer',
          peerId: id,
          messageId: String(messageId),
          message: ans && ans.message ? String(ans.message) : '',
          alert: Boolean(ans && ans.alert),
          url: ans && ans.url ? String(ans.url) : '',
        });
      } catch (err) {
        pushSync({
          kind: 'callback_answer',
          peerId: id,
          messageId: String(messageId || ''),
          message: '',
          alert: false,
          url: '',
          error: String((err && err.message) || err || 'Không thực hiện được thao tác nút bot.'),
        });
      }
    },
    openBotMenuWebView: async function (peerId, url) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy bot.');
        const u = usersById.get(id);
        const botObj = Object.assign({ id: id, accessHash: chat.accessHash || (u && u.accessHash) || '' }, u || chat);
        const res = await callWorker('requestWebView', [
          { peer: chat, bot: botObj, url: String(url || ''), isFromBotMenu: true },
        ]);
        pushSync({
          kind: 'callback_answer',
          peerId: id,
          messageId: '',
          url: (res && res.url) || String(url || ''),
          message: '',
          alert: false,
        });
      } catch (err) {
        pushSync({
          kind: 'callback_answer',
          peerId: id,
          messageId: '',
          url: String(url || ''),
          message: '',
          alert: false,
          error: String((err && err.message) || err || 'Không mở được WebApp bot.'),
        });
      }
    },
    startBot: async function (peerId, startParam) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy bot.');
        const u = usersById.get(id);
        const botObj = Object.assign({ id: id, accessHash: chat.accessHash || (u && u.accessHash) || '' }, u || chat);
        const param = String(startParam || '').trim();
        await callWorker('startBot', [{ bot: botObj, peer: chat, startParam: param }]);
        fetchBotInfoInternal(id, true);
      } catch (err) {
        // Fallback: plain /start command
        try {
          const chat = await ensureFullChat(id);
          if (chat) {
            const cmd = startParam ? '/start ' + String(startParam).trim() : '/start';
            await callWorker('sendMessage', [{ chat: chat, text: cmd }]);
          }
        } catch (err2) {
          pushSync({
            kind: 'send_failed',
            peerId: id,
            localId: '',
            error: String((err2 && err2.message) || err || 'Không khởi chạy được bot.'),
          });
        }
      }
    },
    resolveUsername: async function (username, startParam) {
      try {
        const clean = String(username || '').replace(/^@+/, '').trim();
        if (!clean) return;
        const resolved = await callWorker('getChatByUsername', [clean]);
        if (!resolved || (!resolved.chat && !resolved.user)) {
          pushSync({
            kind: 'callback_answer',
            peerId: '',
            messageId: '',
            error: 'Không tìm thấy tài khoản @' + clean + ' trên Telegram.',
          });
          return;
        }
        if (resolved.user) cacheUser(resolved.user);
        if (resolved.chat) cacheChat(resolved.chat);
        const c = resolved.chat || { id: resolved.user.id, type: 'chatTypePrivate' };
        const u = resolved.user || usersById.get(String(c.id));
        const pid = String(c.id);
        queueAvatarFetch(pid, true);
        pushSync({
          kind: 'username_resolved',
          startParam: String(startParam || ''),
          conversation: {
            peerId: pid,
            threadType: mapThreadType(c),
            title: c.title || (u ? userDisplayName(u) : '@' + clean),
            username: extractUsername(c, u) || clean,
            isBot: isBotPeer(u),
            avatar: avatarUrlById.get(pid) || '',
            canSend: canPostToChat(c),
            membersCount: Number(c.membersCount || 0),
            isVerified: Boolean(c.isVerified || (u && u.isVerified)),
          },
        });
      } catch (err) {
        pushSync({
          kind: 'callback_answer',
          peerId: '',
          messageId: '',
          error: String((err && err.message) || err || 'Không tra cứu được @username.'),
        });
      }
    },
    sendText: async function (peerId, text, replyToId, attachmentMeta) {
      const id = String(peerId);
      let createdBlobUrl = null;
      try {
        const chat = await ensureFullChat(id);
        if (!chat) throw new Error('Không tìm thấy hội thoại Telegram trong phiên hiện tại.');
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc (bạn không có quyền đăng bài vào kênh này).');
        }
        const payload = { chat: chat, text: String(text || '') };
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
        await callWorker('sendMessage', [payload], withCb);
      } catch (err) {
        pushSync({
          kind: 'send_failed',
          peerId: id,
          localId: '',
          error: String((err && err.message) || err || 'Không gửi được tin nhắn Telegram.'),
        });
      } finally {
        if (createdBlobUrl) {
          setTimeout(function () {
            try { URL.revokeObjectURL(createdBlobUrl); } catch (_) {}
          }, 15000);
        }
      }
    },
    sendReaction: async function (peerId, msgId, emoji, remove) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        if (!chat) return;
        const numId = Number(msgId);
        if (!Number.isFinite(numId) || numId <= 0 || String(msgId).indexOf('.') !== -1) return;
        const emoticon = normalizeTelegramReactionEmoji(emoji);
        const reactions = remove || !emoticon ? [] : [{ type: 'emoji', emoticon: emoticon }];
        debugLog(
          'sendReaction call peer=' + id + ' isMin=' + Boolean(chat.isMin) +
          ' hasHash=' + Boolean(chat.accessHash) + ' msg=' + numId + ' emoticon=' + emoticon
        );
        await callWorker('sendReaction', [
          { chat: chat, messageId: numId, reactions: reactions, shouldAddToRecent: true },
        ]);
        debugLog('sendReaction OK peer=' + id + ' msg=' + numId + ' emoticon=' + emoticon);
      } catch (err) {
        const errMsg = String((err && err.message) || err || 'Không thả được cảm xúc Telegram.');
        debugLog('sendReaction failed peer=' + id + ' msg=' + msgId + ' err=' + errMsg);
        pushSync({
          kind: 'reaction_failed',
          peerId: id,
          msgId: String(msgId),
          error: errMsg,
        });
      }
    },
    markRead: async function (peerId) {
      try {
        const id = String(peerId);
        const chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) return;
        await callWorker('markMessageListRead', [{ chat: chat, threadId: -1, maxId: 0 }]);
      } catch (_) {}
    },
    loadLibrary: function () {
      return loadTelegramLibrary(true);
    },
    loadStickerSet: async function (setId, accessHash) {
      try {
        const sid = String(setId || '');
        if (!sid) return;
        const res = await callWorker('fetchStickers', [
          { stickerSetInfo: { id: sid, accessHash: String(accessHash || '') } },
        ]);
        if (!res || !Array.isArray(res.stickers)) return;
        const list = [];
        for (let i = 0; i < res.stickers.length && i < 60; i++) {
          const item = normalizeStickerItem(res.stickers[i], i < 36, true);
          if (item) list.push(item);
        }
        pushSync({
          kind: 'sticker_set_loaded',
          setId: sid,
          title: (res.set && res.set.title) || '',
          stickers: list,
        });
      } catch (err) {
        debugLog('loadStickerSet err=' + String(err));
      }
    },
    searchChats: async function (query) {
      try {
        const q = String(query || '').trim();
        if (q.length < 2) {
          pushSync({ kind: 'chat_search_results', query: q, results: [] });
          return;
        }
        const cleanHandle = q.replace(/^@+/, '').trim();
        const tasks = [callWorker('searchChats', [{ query: q }])];
        const looksLikeUsername = /^[a-zA-Z0-9_]{3,32}$/.test(cleanHandle);
        if (looksLikeUsername) {
          tasks.push(callWorker('getChatByUsername', [cleanHandle]));
        }
        const settled = await Promise.allSettled(tasks);
        const ids = [];
        const globalIdSet = new Set();
        const addId = function (rawId, isGlobal) {
          if (!rawId) return;
          const sid = String(rawId);
          if (ids.indexOf(sid) === -1) ids.push(sid);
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
          const accIds = Array.isArray(sr.accountResultIds) ? sr.accountResultIds : [];
          const globIds = Array.isArray(sr.globalResultIds) ? sr.globalResultIds : [];
          for (let i = 0; i < accIds.length; i++) addId(accIds[i], false);
          for (let i = 0; i < globIds.length; i++) addId(globIds[i], true);
        }

        const results = [];
        for (let i = 0; i < ids.length && results.length < 25; i++) {
          const pid = ids[i];
          const c = chatsById.get(pid);
          const u = usersById.get(pid);
          if (!c && !u) continue;
          const title = (c && c.title) || (u ? userDisplayName(u) : pid);
          queueAvatarFetch(pid, i < 10);
          results.push({
            peerId: pid,
            threadType: mapThreadType(c || { id: pid, type: 'chatTypePrivate' }),
            title: title,
            username: extractUsername(c, u),
            isBot: isBotPeer(u),
            avatar: avatarUrlById.get(pid) || '',
            canSend: canPostToChat(c),
            membersCount: Number((c && c.membersCount) || 0),
            isVerified: Boolean((c && c.isVerified) || (u && u.isVerified)),
            isGlobal: globalIdSet.has(pid),
          });
        }
        debugLog('searchChats q=' + q + ' results=' + results.length);
        pushSync({ kind: 'chat_search_results', query: q, results: results });
      } catch (err) {
        debugLog('searchChats err=' + String(err));
        pushSync({ kind: 'chat_search_results', query: String(query || ''), results: [] });
      }
    },
    searchGifs: async function (query) {
      try {
        const q = String(query || '').trim();
        const res = await callWorker('searchGifs', [{ query: q, offset: '' }]);
        const list = [];
        if (res && Array.isArray(res.gifs)) {
          for (let i = 0; i < res.gifs.length && i < 24; i++) {
            const item = normalizeGifItem(res.gifs[i], i < 18, true);
            if (item) list.push(item);
          }
        }
        pushSync({ kind: 'gif_search_results', query: q, gifs: list });
      } catch (err) {
        debugLog('searchGifs err=' + String(err));
      }
    },
    sendSticker: async function (peerId, stickerId, replyToId) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        const sticker = stickersById.get(String(stickerId));
        if (!chat || !sticker) throw new Error('Không tìm thấy nhãn dán trong bộ nhớ phiên Telegram.');
        if (!canPostToChat(chat)) throw new Error('Kênh thông báo chỉ đọc.');
        const payload = { chat: chat, sticker: sticker };
        const replyInfo = makeReplyInfo(replyToId);
        if (replyInfo) payload.replyInfo = replyInfo;
        await callWorker('sendMessage', [payload]);
      } catch (err) {
        pushSync({
          kind: 'send_failed',
          peerId: id,
          localId: '',
          error: String((err && err.message) || err || 'Không gửi được nhãn dán Telegram.'),
        });
      }
    },
    sendGif: async function (peerId, gifId, replyToId) {
      const id = String(peerId);
      try {
        const chat = await ensureFullChat(id);
        const gif = gifsById.get(String(gifId));
        if (!chat || !gif) throw new Error('Không tìm thấy GIF trong bộ nhớ phiên Telegram.');
        if (!canPostToChat(chat)) throw new Error('Kênh thông báo chỉ đọc.');
        const payload = { chat: chat, gif: gif };
        const replyInfo = makeReplyInfo(replyToId);
        if (replyInfo) payload.replyInfo = replyInfo;
        await callWorker('sendMessage', [payload]);
      } catch (err) {
        pushSync({
          kind: 'send_failed',
          peerId: id,
          localId: '',
          error: String((err && err.message) || err || 'Không gửi được GIF Telegram.'),
        });
      }
    },
  };

  setTimeout(syncFromIndexedDb, 300);
})();
