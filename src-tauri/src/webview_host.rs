use crate::commands::open_url_with_os;
use crate::config::{
    browser_args_for_ui, is_allowed_telegram_url, parse_unread_from_title,
    profile_id_for_account, shared_webview_data_dir, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, SHELL_PROFILE_ID,
    SHELL_WEBVIEW_LABEL, TELEGRAM_WEB_URL,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::{Color, WindowBuilder};
use tauri::{
    App, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, Size,
    WebviewUrl, Window, WindowEvent,
};
use url::Url;

/// Headless background protocol bridge for Telegram WebA:
/// 1. Routes unauthenticated QR generation to DC5 Singapore (`zws5.web.telegram.org`) and pushes QR into our Modal.
/// 2. Hooks ALL real-time Telegram WebA worker updates (`updateMessage`, `updateChatLastMessage`,
///    `updateMessageReactions`, `updateChatTypingStatus`, `updateUserStatus`, `deleteMessages`, `updateThreadReadState`).
/// 3. Fetches real Telegram avatars + inline chat photos/stickers and stores raw binaries via `ztsync://media/*` -> `ztmedia://`.
/// 4. Exposes `window.__ZT_TG_BRIDGE__` (`fetchHistory`, `sendText` with reply & attachment, `sendReaction`, `markRead`, `syncNow`).
const TELEGRAM_BRIDGE_INIT_SCRIPT: &str = r#"
(function () {
  if (location.hostname !== 'web.telegram.org') return;

  const ACCOUNT_ID = '__ACCOUNT_ID__';
  const origPost = Worker.prototype.postMessage;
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
  const libMediaAttempted = new Set();
  const libMediaQueue = [];
  const pendingCalls = new Map();
  const workerWaiters = [];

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
  let lastSyncMs = 0;
  let isSessionAuthenticated = false;
  let qrPollTimer = null;
  let lastQrDataUrl = '';

  function debugLog(msg) {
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
  }

  function needsFullAccessHash(id, chat) {
    if (!chat) return true;
    const requiresHash = !id.startsWith('-') || id.startsWith('-100');
    return requiresHash && (!chat.accessHash || Boolean(chat.isMin));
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
    if (chat.isForbidden || chat.isRestricted || chat.isNotJoined) return false;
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

  function isPeerMuted(peerId, chatObj) {
    const ns = notifyById.get(String(peerId)) || (chatObj && chatObj.notifySettings);
    if (!ns || typeof ns !== 'object') return false;
    if (ns.isSilent === true) return true;
    const until = Number(ns.mutedUntil || ns.muteUntil || 0);
    if (until > Date.now() / 1000) return true;
    return false;
  }

  function mapThreadType(chat) {
    const t = String((chat && chat.type) || '');
    if (t.indexOf('Channel') !== -1) return 'channel';
    if (t.indexOf('Group') !== -1 || String((chat && chat.id) || '').indexOf('-') === 0) return 'group';
    return 'user';
  }

  function normalizeTelegramReactionEmoji(emoji) {
    const stripped = String(emoji || '').replace(/\uFE0F/g, '').trim();
    if (stripped === '😂') return '🤣';
    return stripped;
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
    if (c.photo) {
      mediaType = 'Ảnh';
      if (c.photo.id) mediaFetchUrl = 'photo' + String(c.photo.id) + '?size=m';
    } else if (c.video && c.video.isGif) {
      mediaType = 'GIF';
      if (c.video.id) mediaFetchUrl = 'document' + String(c.video.id);
    } else if (c.video || c.videoNote) {
      mediaType = 'Video';
      const vid = c.video || c.videoNote;
      if (vid && vid.id) {
        const size = Number(vid.size || 0);
        mediaFetchUrl = size > 0 && size <= 5 * 1024 * 1024
          ? 'document' + String(vid.id)
          : 'document' + String(vid.id) + '?size=m';
      }
    } else if (c.voice) {
      mediaType = 'Tin nhắn thoại';
      if (c.voice.id) mediaFetchUrl = 'document' + String(c.voice.id);
    } else if (c.audio) {
      mediaType = 'Âm thanh';
      const asize = Number(c.audio.size || 0);
      if (c.audio.id && asize > 0 && asize <= 5 * 1024 * 1024) {
        mediaFetchUrl = 'document' + String(c.audio.id);
      }
    } else if (c.sticker) {
      mediaType = 'Sticker';
      if (c.sticker.id && c.sticker.isVideo) {
        mediaFetchUrl = 'sticker' + String(c.sticker.id);
      } else if (c.sticker.id && !c.sticker.isLottie) {
        mediaFetchUrl = 'sticker' + String(c.sticker.id);
      } else if (c.sticker.id) {
        mediaFetchUrl = 'sticker' + String(c.sticker.id) + '?size=m';
      }
    } else if (c.document) {
      mediaType = 'Tệp';
      if (c.document.id && c.document.mimeType && String(c.document.mimeType).indexOf('image/') === 0) {
        mediaFetchUrl = 'document' + String(c.document.id) + '?size=m';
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
    return { text: text, mediaType: mediaType, mediaFetchUrl: mediaFetchUrl };
  }

  function toMs(rawDate) {
    const n = Number(rawDate || 0);
    if (!n) return 0;
    return n > 1e11 ? n : n * 1000;
  }

  function normalizeMsg(msg) {
    if (!msg || msg.id === undefined || !msg.chatId) return null;
    const peerId = String(msg.chatId);
    const isSelf = Boolean(msg.isOutgoing);
    const senderId = String(msg.senderId || (isSelf ? selfUserId : peerId));
    const u = usersById.get(senderId);
    const chat = chatsById.get(peerId);
    const senderName = isSelf ? 'Bạn' : (u ? userDisplayName(u) : ((chat && chat.title) || senderId));
    const parsed = extractMsgContent(msg);
    if (!parsed.text && !parsed.mediaType) return null;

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

    const reactions = extractReactions(msg.reactions);
    const idStr = String(msg.id);
    const isPendingLocal = idStr.indexOf('.') !== -1;
    return {
      id: idStr,
      peerId: peerId,
      senderId: senderId,
      senderName: senderName,
      senderAvatar: avatarUrlById.get(senderId) || '',
      isSelf: isSelf,
      text: parsed.text,
      mediaType: parsed.mediaType,
      mediaFetchUrl: parsed.mediaFetchUrl,
      reactions: reactions,
      replyToId: replyTo ? replyTo.id : null,
      replyTo: replyTo,
      status: isPendingLocal ? 'sending' : 'delivered',
      timestamp: toMs(msg.date) || Date.now(),
    };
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

  async function callWorker(name, args, withCallback) {
    const w = await waitForWorker(15000);
    return new Promise(function (resolve, reject) {
      if (!w) {
        reject(new Error('Phiên Telegram chưa sẵn sàng.'));
        return;
      }
      const messageId = 'zt_' + (++callSeq) + '_' + Date.now();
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
    if (!id || avatarUrlById.has(id)) return;
    if (!hasProfilePhoto(id)) return;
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

      // Fast path: check Telegram WebA CacheStorage (`tt-media-avatars`)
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
        const res = await callWorker('downloadMedia', [{ url: 'avatar' + peerId, mediaFormat: 0 }]);
        if (res && res.dataBlob && res.dataBlob.size) {
          blob = res.dataBlob;
          mime = res.mimeType || blob.type || mime;
        } else if (typeof res === 'string' && res.indexOf('blob:') === 0) {
          const r = await fetch(res);
          blob = await r.blob();
          mime = blob.type || mime;
        } else if (res === undefined && !apiFullyReady) {
          avatarAttempted.delete(peerId);
          return;
        }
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
      const res = await callWorker('downloadMedia', [{ url: item.url, mediaFormat: 0 }]);
      let blob = null;
      let mime = 'image/jpeg';
      if (res && res.dataBlob && res.dataBlob.size) {
        blob = res.dataBlob;
        mime = res.mimeType || blob.type || mime;
      } else if (typeof res === 'string' && res.indexOf('blob:') === 0) {
        const r = await fetch(res);
        blob = await r.blob();
        mime = blob.type || mime;
      } else {
        debugLog('msgMedia unexpected url=' + item.url + ' type=' + typeof res + ' keys=' + (res && typeof res === 'object' ? Object.keys(res).join(',') : String(res)));
      }
      if (!blob || !blob.size || blob.size > 10 * 1024 * 1024) return;
      if (!isPlayableOrImageMime(mime)) return;
      const key =
        'm_' +
        safeKeyPart(ACCOUNT_ID) +
        '_' +
        safeKeyPart(item.peerId) +
        '_' +
        safeKeyPart(item.msgId) +
        '.' +
        extFromMime(mime);
      const url = await uploadBinaryToMediaCache(key, blob);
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
      const res = await callWorker('downloadMedia', [{ url: item.url, mediaFormat: 0 }]);
      let blob = null;
      let mime = 'image/webp';
      if (res && res.dataBlob && res.dataBlob.size) {
        blob = res.dataBlob;
        mime = res.mimeType || blob.type || mime;
      } else if (typeof res === 'string' && res.indexOf('blob:') === 0) {
        const r = await fetch(res);
        blob = await r.blob();
        mime = blob.type || mime;
      }
      if (!blob || !blob.size || blob.size > 8 * 1024 * 1024) return;
      if (!isPlayableOrImageMime(mime)) return;
      const key =
        'lib_' +
        safeKeyPart(item.targetKind) +
        '_' +
        safeKeyPart(item.itemId) +
        '.' +
        extFromMime(mime);
      const url = await uploadBinaryToMediaCache(key, blob);
      if (url) {
        pushSync({
          kind: 'library_media_ready',
          targetKind: item.targetKind,
          itemId: item.itemId,
          mediaUrl: url,
          mimeType: mime,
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
    const isVideo = Boolean(st.isVideo);
    const isLottie = Boolean(st.isLottie);
    if (queuePreview) {
      const wUrl = isLottie ? ('sticker' + id + '?size=m') : ('sticker' + id);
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
    if (!workerRef || !apiFullyReady) return;
    if (libraryLoading) return;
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
          const em = r.reaction && r.reaction.type === 'emoji' ? normalizeTelegramReactionEmoji(r.reaction.emoticon) : '';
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
        'loadLibrary OK reactions=' + availableReactions.length +
        ' savedGifs=' + savedGifs.length +
        ' favStickers=' + favoriteStickers.length +
        ' recentStickers=' + recentStickers.length +
        ' stickerSets=' + stickerSets.length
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

  async function syncFromWorker(isPeriodic, force) {
    if (!workerRef) return;
    if (syncInFlight) return;
    if (!force && Date.now() - lastSyncMs < 3500) return;
    syncInFlight = true;
    try {
      const res = await callWorker('fetchChats', [{ limit: isPeriodic ? 40 : 85, withPinned: true }]);
      lastSyncMs = Date.now();
      if (!res || !Array.isArray(res.chats)) return;
      apiFullyReady = true;

      ingestNotifySettingsMap(res);
      cacheUsersAny(res.users);
      cacheChatsAny(res.chats);

      const statuses = (res.userStatusesById && typeof res.userStatusesById === 'object') ? res.userStatusesById : {};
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
      for (let i = 0; i < res.chats.length; i++) {
        const c = res.chats[i];
        if (!c || !c.id || c.isForbidden || c.isRestricted) continue;
        const peerId = String(c.id);
        const u = usersById.get(peerId);
        const title = c.title || (u ? userDisplayName(u) : peerId);
        const lm = lastMsgMap.get(peerId);
        const st = statuses[peerId];
        conversations.push({
          peerId: peerId,
          threadType: mapThreadType(c),
          title: title,
          avatar: avatarUrlById.get(peerId) || '',
          lastMessageText: lm ? lm.text : '',
          lastMessageAt: lm ? lm.timestamp : 0,
          lastMessageSender: lm ? (lm.isSelf ? 'Bạn' : lm.senderName) : '',
          unreadCount: findUnreadForChat(res, peerId, c),
          pinned: pinnedSet.has(peerId),
          canSend: canPostToChat(c),
          isMuted: isPeerMuted(peerId, c),
          isOnline: Boolean(st && st.type === 'userStatusOnline'),
          membersCount: Number(c.membersCount || 0),
          isVerified: Boolean(c.isVerified || (u && u.isVerified)),
        });
      }

      // Queue avatars in visible sidebar order: own profile first, then pinned & newest dialogs!
      if (selfUserId) queueAvatarFetch(selfUserId, true);
      const sortedForAvatars = conversations.slice().sort(function (a, b) {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      });
      for (let i = 0; i < sortedForAvatars.length; i++) {
        queueAvatarFetch(sortedForAvatars[i].peerId, i < 18);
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
    } catch (err) {
      debugLog('syncFromWorker err=' + String((err && err.message) || err));
    } finally {
      syncInFlight = false;
    }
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

            const uMap = (gs.users && gs.users.byId) || {};
            const uKeys = Object.keys(uMap);
            for (let i = 0; i < uKeys.length; i++) cacheUser(uMap[uKeys[i]]);

            const cMap = (gs.chats && gs.chats.byId) || {};
            const cKeys = Object.keys(cMap);
            for (let i = 0; i < cKeys.length; i++) cacheChat(cMap[cKeys[i]]);

            const activeIds =
              (gs.chats && gs.chats.listIds && Array.isArray(gs.chats.listIds.active) && gs.chats.listIds.active) ||
              cKeys;
            if (!activeIds.length) return;

            const pinnedArr =
              (gs.chats && gs.chats.orderedPinnedIds && gs.chats.orderedPinnedIds.active) || [];
            const pinnedSet = new Set(Array.isArray(pinnedArr) ? pinnedArr.map(String) : []);
            const msgByChat = (gs.messages && gs.messages.byChatId) || {};
            const readByChat = (gs.threadReadStates && gs.threadReadStates.byId) || {};

            const conversations = [];
            const messages = [];

            for (let i = 0; i < activeIds.length && conversations.length < 80; i++) {
              const peerId = String(activeIds[i]);
              const c = chatsById.get(peerId);
              if (!c || c.isForbidden || c.isRestricted) continue;
              const u = usersById.get(peerId);
              const title = c.title || (u ? userDisplayName(u) : peerId);

              let latest = null;
              const bucket = msgByChat[peerId] && msgByChat[peerId].byId;
              if (bucket && typeof bucket === 'object') {
                const rawList = Object.values(bucket);
                rawList.sort(function (a, b) { return (a.date || 0) - (b.date || 0); });
                const tail = rawList.slice(-30);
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

              conversations.push({
                peerId: peerId,
                threadType: mapThreadType(c),
                title: title,
                avatar: avatarUrlById.get(peerId) || '',
                lastMessageText: latest ? latest.text : '',
                lastMessageAt: latest ? latest.timestamp : 0,
                lastMessageSender: latest ? (latest.isSelf ? 'Bạn' : latest.senderName) : '',
                unreadCount: unread,
                pinned: pinnedSet.has(peerId),
                canSend: canPostToChat(c),
                isMuted: isPeerMuted(peerId, c),
              });
              if (i < 40) queueAvatarFetch(peerId);
            }

            if (conversations.length > 0 || selfUserId) {
              activateHeadlessLowMemoryMode();
              if (selfUserId) queueAvatarFetch(selfUserId);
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

  function emitNormalizedMessage(raw, isFromNew, replaceLocalId) {
    const nm = normalizeMsg(raw);
    if (!nm) return;
    if (replaceLocalId !== undefined && replaceLocalId !== null) {
      nm.replaceLocalId = String(replaceLocalId);
    }
    const c = chatsById.get(nm.peerId);
    const u = usersById.get(nm.peerId);
    if (nm.senderId) queueAvatarFetch(nm.senderId);
    if (nm.mediaFetchUrl) queueMsgMediaFetch(nm.peerId, nm.id, nm.mediaFetchUrl);
    pushSync({
      kind: 'new_message',
      incrementUnread: Boolean(isFromNew) && !nm.isSelf,
      conversation: c
        ? {
            peerId: nm.peerId,
            threadType: mapThreadType(c),
            title: c.title || (u ? userDisplayName(u) : nm.peerId),
            avatar: avatarUrlById.get(nm.peerId) || '',
            canSend: canPostToChat(c),
            isMuted: isPeerMuted(nm.peerId, c),
          }
        : null,
      message: nm,
    });
  }

  let dbgUpdateCount = 0;
  function handleWorkerUpdate(upd) {
    if (!upd || typeof upd !== 'object') return;
    const t = upd['@type'];
    if (dbgUpdateCount < 35) {
      dbgUpdateCount++;
      debugLog('upd #' + dbgUpdateCount + ' @type=' + t + ' chatId=' + (upd.chatId || upd.id || ''));
    }
    switch (t) {
      case 'updateApiReady': {
        apiFullyReady = true;
        notifyWorkerReady();
        if (isSessionAuthenticated) {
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
          setTimeout(syncFromWorker, 600);
        }
        break;
      }
      case 'updateCurrentUser': {
        if (upd.currentUser) {
          cacheUser(Object.assign({}, upd.currentUser, { isSelf: true }));
          queueAvatarFetch(String(upd.currentUser.id));
          syncFromWorker(false);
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
        if (upd.id && upd.notifySettings) {
          const pid = String(upd.id);
          notifyById.set(pid, upd.notifySettings);
          pushSync({
            kind: 'mute_state',
            peerId: pid,
            isMuted: isPeerMuted(pid, chatsById.get(pid)),
          });
        }
        break;
      }
      case 'updateThreadReadState': {
        if (upd.chatId && upd.readState && typeof upd.readState.unreadCount === 'number') {
          if (upd.threadId === undefined || upd.threadId === -1) {
            pushSync({
              kind: 'read_state',
              peerId: String(upd.chatId),
              unreadCount: upd.readState.unreadCount,
            });
          }
        }
        break;
      }
      case 'updateMessage': {
        // Real-time incoming private, group, and channel messages arrive as updateMessage!
        if (upd.message && (upd.isFull || upd.isFromNew || upd.message.content)) {
          const raw = Object.assign({ id: upd.id, chatId: upd.chatId }, upd.message);
          emitNormalizedMessage(raw, Boolean(upd.isFromNew), null);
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
          emitNormalizedMessage(
            raw,
            false,
            t === 'updateMessageSendSucceeded' ? upd.localId : null
          );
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
        if (upd.id) {
          const ts = upd.typingStatus;
          const uid = ts && ts.userId ? String(ts.userId) : '';
          const u = uid ? usersById.get(uid) : null;
          pushSync({
            kind: 'typing',
            peerId: String(upd.id),
            senderName: u ? userDisplayName(u) : '',
            active: Boolean(ts && ts.action),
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
      setTimeout(function () { syncFromWorker(false); }, 1800);
      setInterval(function () {
        if (isSessionAuthenticated && workerRef) syncFromWorker(true);
      }, 25000);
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
        setTimeout(function () { syncFromWorker(false); }, 1200);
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

  window.__ZT_TG_BRIDGE__ = {
    syncNow: function () {
      return syncFromWorker(false, true);
    },
    fetchHistory: async function (peerId, limit) {
      try {
        const id = String(peerId);
        let chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) {
          await syncFromWorker(false, true);
          chat = resolveChatForWorker(id);
        }
        if (!chat) return;
        queueAvatarFetch(id, true);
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
        pushSync({ kind: 'history_batch', peerId: id, messages: list });
      } catch (err) {
        debugLog('fetchHistory err peer=' + peerId + ' ' + String(err));
      }
    },
    sendText: async function (peerId, text, replyToId, attachmentMeta) {
      const id = String(peerId);
      try {
        let chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) {
          await syncFromWorker(false, true);
          chat = resolveChatForWorker(id);
        }
        if (!chat) {
          throw new Error('Không tìm thấy hội thoại Telegram trong phiên hiện tại.');
        }
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc (bạn không có quyền đăng bài vào kênh này).');
        }
        const payload = { chat: chat, text: String(text || '') };
        if (replyToId) {
          const numReply = Number(replyToId);
          if (Number.isFinite(numReply) && numReply > 0) {
            payload.replyInfo = { type: 'message', replyToMsgId: numReply };
          }
        }
        let withCb = false;
        if (attachmentMeta && attachmentMeta.mediaKey) {
          const resp = await fetch('http://ztsync.localhost/media/' + attachmentMeta.mediaKey);
          if (!resp.ok) throw new Error('Không đọc được tệp đính kèm cục bộ.');
          const blob = await resp.blob();
          const mime = attachmentMeta.mimeType || blob.type || 'application/octet-stream';
          const isImage = /^image\/(png|jpeg|jpg|webp)$/i.test(mime);
          const blobUrl = URL.createObjectURL(blob);
          payload.attachment = {
            blobUrl: blobUrl,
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
      }
    },
    sendReaction: async function (peerId, msgId, emoji, remove) {
      const id = String(peerId);
      try {
        let chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) {
          await syncFromWorker(false, true);
          chat = resolveChatForWorker(id);
        }
        if (!chat) return;
        const numId = Number(msgId);
        if (!Number.isFinite(numId) || numId <= 0 || String(msgId).indexOf('.') !== -1) return;
        const emoticon = normalizeTelegramReactionEmoji(emoji);
        const reactions = remove || !emoticon ? [] : [{ type: 'emoji', emoticon: emoticon }];
        debugLog('sendReaction call peer=' + id + ' isMin=' + Boolean(chat.isMin) + ' hasHash=' + Boolean(chat.accessHash) + ' msg=' + numId + ' emoticon=' + emoticon + ' remove=' + Boolean(remove));
        await callWorker('sendReaction', [
          { chat: chat, messageId: numId, reactions: reactions, shouldAddToRecent: true },
        ]);
        debugLog('sendReaction OK peer=' + id + ' msg=' + numId + ' emoticon=' + emoticon);
      } catch (err) {
        const errMsg = String((err && err.message) || err || 'Không thả được cảm xúc Telegram.');
        debugLog('sendReaction failed peer=' + id + ' msg=' + msgId + ' emoji=' + emoji + ' err=' + errMsg);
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
        let chat = resolveChatForWorker(id);
        if (!chat || (!id.startsWith('-') && !chat.accessHash)) return;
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
        pushSync({
          kind: 'gif_search_results',
          query: q,
          gifs: list,
        });
      } catch (err) {
        debugLog('searchGifs err=' + String(err));
      }
    },
    sendSticker: async function (peerId, stickerId, replyToId) {
      const id = String(peerId);
      try {
        let chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) {
          await syncFromWorker(false, true);
          chat = resolveChatForWorker(id);
        }
        const sticker = stickersById.get(String(stickerId));
        if (!chat || !sticker) {
          throw new Error('Không tìm thấy nhãn dán trong bộ nhớ phiên Telegram.');
        }
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc.');
        }
        const payload = { chat: chat, sticker: sticker };
        if (replyToId) {
          const numReply = Number(replyToId);
          if (Number.isFinite(numReply) && numReply > 0) {
            payload.replyInfo = { type: 'message', replyToMsgId: numReply };
          }
        }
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
        let chat = resolveChatForWorker(id);
        if (needsFullAccessHash(id, chat)) {
          await syncFromWorker(false, true);
          chat = resolveChatForWorker(id);
        }
        const gif = gifsById.get(String(gifId));
        if (!chat || !gif) {
          throw new Error('Không tìm thấy GIF trong bộ nhớ phiên Telegram.');
        }
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc.');
        }
        const payload = { chat: chat, gif: gif };
        if (replyToId) {
          const numReply = Number(replyToId);
          if (Number.isFinite(numReply) && numReply > 0) {
            payload.replyInfo = { type: 'message', replyToMsgId: numReply };
          }
        }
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
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedWebviewEvent {
    pub account_id: String,
    pub status: Option<String>,
    pub unread_count: Option<u32>,
    pub title: Option<String>,
}

pub struct WebviewHostState {
    pub base_data_dir: PathBuf,
    pub spawned: Mutex<HashSet<String>>,
}

impl WebviewHostState {
    pub fn new(base_data_dir: PathBuf) -> Self {
        Self {
            base_data_dir,
            spawned: Mutex::new(HashSet::new()),
        }
    }
}

fn window_logical_size(window: &Window) -> Result<(f64, f64), String> {
    let phys = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let logical: LogicalSize<f64> = phys.to_logical(scale);
    Ok((logical.width.max(320.0), logical.height.max(240.0)))
}

fn shell_rect(win_w: f64, win_h: f64) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(0.0, 0.0)),
        size: Size::Logical(LogicalSize::new(win_w, win_h)),
    }
}

pub fn setup_main_window(app: &mut App, base_data_dir: PathBuf) -> Result<(), String> {
    let shared_data_dir = shared_webview_data_dir(&base_data_dir);
    std::fs::create_dir_all(&shared_data_dir).map_err(|e| e.to_string())?;

    let host_state = Arc::new(WebviewHostState::new(base_data_dir));
    app.manage(Arc::clone(&host_state));

    let window = WindowBuilder::new(app, MAIN_WINDOW_LABEL)
        .title("Zalo & Telegram Chat Hub")
        .inner_size(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
        .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        .center()
        .visible(false)
        .background_color(Color(13, 16, 20, 255))
        .build()
        .map_err(|e| e.to_string())?;

    let app_for_shell_load = app.handle().clone();
    let mut shell_builder = WebviewBuilder::new(
        SHELL_WEBVIEW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .background_color(Color(13, 16, 20, 255))
    .data_directory(shared_data_dir)
    .profile_identifier(SHELL_PROFILE_ID)
    .on_page_load(move |_wv, payload| {
        if let PageLoadEvent::Finished = payload.event() {
            if let Some(win) = app_for_shell_load.get_window(MAIN_WINDOW_LABEL) {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
    });

    #[cfg(windows)]
    {
        shell_builder = shell_builder.additional_browser_args(browser_args_for_ui());
    }

    let (w, h) = window_logical_size(&window)?;
    window
        .add_child(
            shell_builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(w, h),
        )
        .map_err(|e| e.to_string())?;

    let app_handle = app.handle().clone();
    let app_fallback = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(650));
        let _ = app_fallback.run_on_main_thread({
            let app_inner = app_fallback.clone();
            move || {
                if let Some(win) = app_inner.get_window(MAIN_WINDOW_LABEL) {
                    if !win.is_visible().unwrap_or(true) {
                        let _ = win.show();
                    }
                }
            }
        });
    });

    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            let _ = relayout_all(&app_handle);
        }
        _ => {}
    });

    Ok(())
}

pub fn relayout_all(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_window(MAIN_WINDOW_LABEL) else {
        return Ok(());
    };
    let (w, h) = window_logical_size(&window)?;

    if let Some(shell) = app.get_webview(SHELL_WEBVIEW_LABEL) {
        let _ = shell.set_bounds(shell_rect(w, h));
    }
    Ok(())
}

pub fn ensure_telegram_webview(
    app: &AppHandle,
    host: &Arc<WebviewHostState>,
    account_id: &str,
) -> Result<(), String> {
    let profile_id = profile_id_for_account(account_id)?;
    if app.get_webview(account_id).is_some() {
        if let Ok(mut set) = host.spawned.lock() {
            set.insert(account_id.to_string());
        }
        return Ok(());
    }

    let shared_data_dir = shared_webview_data_dir(&host.base_data_dir);
    std::fs::create_dir_all(&shared_data_dir).map_err(|e| e.to_string())?;
    let window = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Không tìm thấy cửa sổ chính.".to_string())?;

    let tg_url = Url::parse(TELEGRAM_WEB_URL).map_err(|e| e.to_string())?;
    let acc_for_nav = account_id.to_string();
    let acc_for_load = account_id.to_string();
    let acc_for_title = account_id.to_string();
    let app_for_load = app.clone();
    let app_for_title = app.clone();
    let init_script = TELEGRAM_BRIDGE_INIT_SCRIPT.replace("__ACCOUNT_ID__", account_id);

    let mut builder = WebviewBuilder::new(account_id, WebviewUrl::External(tg_url))
        .background_color(Color(13, 16, 20, 255))
        .data_directory(shared_data_dir)
        .profile_identifier(profile_id)
        .initialization_script(&init_script)
        .on_navigation(move |url| {
            if is_allowed_telegram_url(url) {
                true
            } else {
                if matches!(url.scheme(), "http" | "https") {
                    let _ = open_url_with_os(url.as_str());
                } else {
                    eprintln!("[tg-wv:{acc_for_nav}] blocked scheme {}", url.scheme());
                }
                false
            }
        })
        .on_new_window(|url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = open_url_with_os(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |_wv, payload| {
            if let PageLoadEvent::Finished = payload.event() {
                let _ = app_for_load.emit(
                    "webview:event",
                    EmbeddedWebviewEvent {
                        account_id: acc_for_load.clone(),
                        status: Some("online".into()),
                        unread_count: None,
                        title: None,
                    },
                );
            }
        })
        .on_document_title_changed(move |_wv, title| {
            let unread = parse_unread_from_title(&title);
            let _ = app_for_title.emit(
                "webview:event",
                EmbeddedWebviewEvent {
                    account_id: acc_for_title.clone(),
                    status: Some("online".into()),
                    unread_count: Some(unread),
                    title: Some(title),
                },
            );
        });

    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(browser_args_for_ui());
    }

    // Permanently hidden 1x1 headless background protocol engine
    let wv = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|e| format!("Không thể khởi tạo phiên nền Telegram: {e}"))?;
    let _ = wv.hide();

    if let Ok(mut set) = host.spawned.lock() {
        set.insert(account_id.to_string());
    }
    Ok(())
}

pub fn remove_telegram_webview(
    app: &AppHandle,
    host: &Arc<WebviewHostState>,
    account_id: &str,
) -> Result<(), String> {
    if let Ok(mut set) = host.spawned.lock() {
        set.remove(account_id);
    }
    if let Some(wv) = app.get_webview(account_id) {
        let _ = wv.hide();
        let _ = wv.close();
    }
    Ok(())
}
