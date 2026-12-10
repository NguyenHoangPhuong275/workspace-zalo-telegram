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
/// 1. Routes unauthenticated QR generation to DC5 Singapore (`zws5.web.telegram.org`).
/// 2. Extracts the QR SVG/Canvas data URL during login so the QR renders directly inside our unified Add Account modal.
/// 3. Suppresses all DOM/image/video/sticker rendering once authenticated to minimize WebView2 RAM.
/// 4. Syncs dialogs, unread counts, history, and 2-way messages into the Unified Chat Hub via `ztsync://`.
const TELEGRAM_BRIDGE_INIT_SCRIPT: &str = r#"
(function () {
  if (location.hostname !== 'web.telegram.org') return;

  const origPost = Worker.prototype.postMessage;
  const usersById = new Map();
  const chatsById = new Map();
  const pendingCalls = new Map();
  const workerWaiters = [];
  let workerRef = null;
  let workerApiReady = false;
  let selfUserId = '';
  let callSeq = 0;
  let initialWorkerSynced = false;
  let isSessionAuthenticated = false;
  let qrPollTimer = null;
  let lastQrDataUrl = '';

  function pushSync(payload) {
    try {
      fetch('http://ztsync.localhost/push', {
        method: 'POST',
        body: JSON.stringify(payload),
      }).catch(function () {});
    } catch (_) {}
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
      }).catch(function () {});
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
    if (!merged.accessHash && prev.accessHash) merged.accessHash = prev.accessHash;
    usersById.set(id, merged);
    if (merged.isSelf) selfUserId = id;
  }

  function cacheChat(c) {
    if (!c || !c.id) return;
    const id = String(c.id);
    const prev = chatsById.get(id) || {};
    const merged = Object.assign({}, prev, c);
    if (!merged.accessHash && prev.accessHash) merged.accessHash = prev.accessHash;
    chatsById.set(id, merged);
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

  function mapThreadType(chat) {
    const t = String((chat && chat.type) || '');
    if (t.indexOf('Channel') !== -1) return 'channel';
    if (t.indexOf('Group') !== -1 || String((chat && chat.id) || '').indexOf('-') === 0) return 'group';
    return 'user';
  }

  function extractMsgContent(msg) {
    const c = (msg && msg.content) || {};
    let text = '';
    if (c.text && typeof c.text.text === 'string') text = c.text.text;
    else if (typeof c.text === 'string') text = c.text;
    else if (typeof msg.text === 'string') text = msg.text;

    let mediaType = null;
    if (c.photo) mediaType = 'Ảnh';
    else if (c.video || c.videoNote) mediaType = 'Video';
    else if (c.voice || c.audio) mediaType = 'Tin nhắn thoại';
    else if (c.sticker) mediaType = 'Sticker';
    else if (c.document) mediaType = 'Tệp';
    else if (c.poll) mediaType = 'Bình chọn';
    else if (c.contact) mediaType = 'Danh bạ';
    else if (c.location || c.geoPoint) mediaType = 'Vị trí';

    if (!text) {
      if (c.sticker && c.sticker.emoji) text = c.sticker.emoji + ' [Sticker]';
      else if (c.document && c.document.fileName) text = '[Tệp] ' + c.document.fileName;
      else if (c.poll && c.poll.summary && c.poll.summary.question) {
        const q = c.poll.summary.question;
        text = '[Bình chọn] ' + (typeof q === 'string' ? q : q.text || '');
      } else if (mediaType) text = '[' + mediaType + ']';
      else if (c.action) text = '[Thông báo hội thoại]';
    }
    return { text: text, mediaType: mediaType };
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
    return {
      id: String(msg.id),
      peerId: peerId,
      senderId: senderId,
      senderName: senderName,
      isSelf: isSelf,
      text: parsed.text,
      mediaType: parsed.mediaType,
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

  async function callWorker(name, args) {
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
      }, 20000);
      pendingCalls.set(messageId, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      origPost.call(w, {
        payloads: [{ type: 'callMethod', messageId: messageId, name: name, args: args }],
      });
    });
  }

  function findUnreadForChat(resObj, chatId, chatObj) {
    if (chatObj && typeof chatObj.unreadCount === 'number') return chatObj.unreadCount;
    if (!resObj || typeof resObj !== 'object') return 0;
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

  async function syncFromWorker() {
    if (!workerRef) return;
    try {
      const res = await callWorker('fetchChats', [{ limit: 80, withPinned: true }]);
      if (!res || !Array.isArray(res.chats)) return;

      if (Array.isArray(res.users)) {
        for (let i = 0; i < res.users.length; i++) cacheUser(res.users[i]);
      }
      for (let i = 0; i < res.chats.length; i++) cacheChat(res.chats[i]);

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
        conversations.push({
          peerId: peerId,
          threadType: mapThreadType(c),
          title: title,
          lastMessageText: lm ? lm.text : '',
          lastMessageAt: lm ? lm.timestamp : 0,
          lastMessageSender: lm ? (lm.isSelf ? 'Bạn' : lm.senderName) : '',
          unreadCount: findUnreadForChat(res, peerId, c),
          pinned: pinnedSet.has(peerId),
          canSend: canPostToChat(c),
        });
      }

      const selfObj = selfUserId ? usersById.get(selfUserId) : null;
      pushSync({
        kind: 'sync_snapshot',
        selfUser: selfObj
          ? { id: String(selfObj.id), displayName: userDisplayName(selfObj), phone: selfObj.phoneNumber || '' }
          : null,
        conversations: conversations,
        messages: normalizedMessages,
      });
    } catch (_) {}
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
                lastMessageText: latest ? latest.text : '',
                lastMessageAt: latest ? latest.timestamp : 0,
                lastMessageSender: latest ? (latest.isSelf ? 'Bạn' : latest.senderName) : '',
                unreadCount: unread,
                pinned: pinnedSet.has(peerId),
                canSend: canPostToChat(c),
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

  function handleWorkerUpdate(upd) {
    if (!upd || typeof upd !== 'object') return;
    const t = upd['@type'];
    switch (t) {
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
          syncFromWorker();
        }
        break;
      }
      case 'updateUser': {
        if (upd.user) cacheUser(Object.assign({ id: upd.id }, upd.user));
        break;
      }
      case 'updateUsers': {
        if (Array.isArray(upd.users)) {
          for (let i = 0; i < upd.users.length; i++) cacheUser(upd.users[i]);
        }
        break;
      }
      case 'updateChat': {
        if (upd.chat) cacheChat(Object.assign({ id: upd.id }, upd.chat));
        break;
      }
      case 'updateChats': {
        if (Array.isArray(upd.chats)) {
          for (let i = 0; i < upd.chats.length; i++) cacheChat(upd.chats[i]);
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
      case 'newMessage':
      case 'updateMessageSendSucceeded': {
        const raw = upd.message || (upd.id !== undefined && upd.chatId ? upd : null);
        const nm = normalizeMsg(raw);
        if (nm) {
          if (t === 'updateMessageSendSucceeded' && upd.localId !== undefined) {
            nm.replaceLocalId = String(upd.localId);
          }
          const c = chatsById.get(nm.peerId);
          const u = usersById.get(nm.peerId);
          pushSync({
            kind: 'new_message',
            conversation: c
              ? {
                  peerId: nm.peerId,
                  threadType: mapThreadType(c),
                  title: c.title || (u ? userDisplayName(u) : nm.peerId),
                  canSend: canPostToChat(c),
                }
              : null,
            message: nm,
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
      setTimeout(syncFromWorker, 2200);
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
        setTimeout(syncFromWorker, 1500);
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
      return syncFromWorker();
    },
    fetchHistory: async function (peerId, limit) {
      try {
        const id = String(peerId);
        let chat = resolveChatForWorker(id);
        if (!chat || (!id.startsWith('-') && !chat.accessHash)) {
          await syncFromWorker();
          chat = resolveChatForWorker(id);
        }
        if (!chat) return;
        const res = await callWorker('fetchMessages', [{ chat: chat, threadId: -1, limit: limit || 50 }]);
        if (!res) return;
        if (Array.isArray(res.users)) {
          for (let i = 0; i < res.users.length; i++) cacheUser(res.users[i]);
        }
        const list = [];
        if (Array.isArray(res.messages)) {
          for (let i = 0; i < res.messages.length; i++) {
            const nm = normalizeMsg(res.messages[i]);
            if (nm) list.push(nm);
          }
        }
        pushSync({ kind: 'history_batch', peerId: id, messages: list });
      } catch (_) {}
    },
    sendText: async function (peerId, text) {
      const id = String(peerId);
      try {
        let chat = resolveChatForWorker(id);
        if (!chat || (!id.startsWith('-') && !chat.accessHash)) {
          await syncFromWorker();
          chat = resolveChatForWorker(id);
        }
        if (!chat) {
          throw new Error('Không tìm thấy hội thoại Telegram trong phiên hiện tại.');
        }
        if (!canPostToChat(chat)) {
          throw new Error('Kênh thông báo chỉ đọc (bạn không có quyền đăng bài vào kênh này).');
        }
        await callWorker('sendMessage', [{ chat: chat, text: String(text) }]);
      } catch (err) {
        pushSync({
          kind: 'send_failed',
          peerId: id,
          localId: '',
          error: String((err && err.message) || err || 'Không gửi được tin nhắn Telegram.'),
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
  };

  setTimeout(syncFromIndexedDb, 350);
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

    let mut builder = WebviewBuilder::new(account_id, WebviewUrl::External(tg_url))
        .background_color(Color(13, 16, 20, 255))
        .data_directory(shared_data_dir)
        .profile_identifier(profile_id)
        .initialization_script(TELEGRAM_BRIDGE_INIT_SCRIPT)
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

    // Permanently hidden 1x1 headless background engine — never displayed as a legacy web view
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
