import type { ChatMessage, MessageEntity } from "./types";

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const TG_HOSTS = new Set(["t.me", "telegram.me", "telegram.dog"]);
const TG_HANDLE_RE = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/;
const RESERVED_TG_HANDLES = new Set([
  "joinchat",
  "addstickers",
  "addemoji",
  "addlist",
  "share",
  "iv",
  "proxy",
  "socks",
  "login",
]);

const TOKEN_WITH_CMD_RE =
  /(https?:\/\/[^\s<>"']+|\/[a-zA-Z0-9_]{1,32}(?:@[a-zA-Z0-9_]{3,32})?|@[a-zA-Z][a-zA-Z0-9_]{3,31})/gi;
const TOKEN_PLAIN_RE =
  /(https?:\/\/[^\s<>"']+|@[a-zA-Z][a-zA-Z0-9_]{3,31})/gi;
const CMD_PREFIX_ALLOWED_RE = /[\s(\[{]/;
const MENTION_PREFIX_BLOCKED_RE = /[a-zA-Z0-9._-]/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const VIDEO_URL_RE = /\.(mp4|webm)(\?|$)/i;
const AUDIO_URL_RE = /\.(ogg|oga|mp3|m4a)(\?|$)/i;
const IMAGE_URL_RE = /\.(png|jpe?g|webp|gif)(\?|$)/i;

const EXPLICIT_ACTION_ENTITIES = new Set([
  "MessageEntityCode",
  "MessageEntityPre",
  "MessageEntityTextUrl",
  "MessageEntityUrl",
  "MessageEntityBotCommand",
  "MessageEntityMention",
]);

const NUMBER_FMT_VI = new Intl.NumberFormat("vi-VN");
const TIME_FMT_VI = new Intl.DateTimeFormat("vi-VN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const SHORT_DATE_FMT_VI = new Intl.DateTimeFormat("vi-VN", {
  day: "2-digit",
  month: "2-digit",
});
const FULL_DATE_FMT_VI = new Intl.DateTimeFormat("vi-VN", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

let cachedTodayStart = 0;
let cachedTomorrowStart = 0;
let cachedYesterdayStart = 0;
const TIME_STR_CACHE = new Map<number, string>();
const SHORT_DATE_CACHE = new Map<number, string>();
const FULL_DATE_CACHE = new Map<number, string>();
const FMT_CACHE_CAP = 512;

function getCachedMinuteTime(ts: number): string {
  const minKey = Math.floor(ts / 60_000);
  const hit = TIME_STR_CACHE.get(minKey);
  if (hit !== undefined) return hit;
  if (TIME_STR_CACHE.size >= FMT_CACHE_CAP) TIME_STR_CACHE.clear();
  const formatted = TIME_FMT_VI.format(ts);
  TIME_STR_CACHE.set(minKey, formatted);
  return formatted;
}

function getCachedDayStr(cache: Map<number, string>, fmt: Intl.DateTimeFormat, ts: number): string {
  const dayKey = Math.floor((ts - cachedTodayStart) / 86_400_000);
  const hit = cache.get(dayKey);
  if (hit !== undefined) return hit;
  if (cache.size >= FMT_CACHE_CAP) cache.clear();
  const formatted = fmt.format(ts);
  cache.set(dayKey, formatted);
  return formatted;
}

function ensureDayBounds() {
  const nowMs = Date.now();
  if (nowMs >= cachedTodayStart && nowMs < cachedTomorrowStart) return;
  const now = new Date(nowMs);
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  cachedTodayStart = new Date(y, m, d).getTime();
  cachedTomorrowStart = new Date(y, m, d + 1).getTime();
  cachedYesterdayStart = new Date(y, m, d - 1).getTime();
  SHORT_DATE_CACHE.clear();
  FULL_DATE_CACHE.clear();
}

export function escapeHtml(text: string): string {
  const str = String(text || "");
  if (!str) return "";
  return str.replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function parseTelegramDeepLink(rawUrl: string): { username: string; startParam: string } | null {
  try {
    const u = new URL(rawUrl.trim());
    if (!TG_HOSTS.has(u.hostname.toLowerCase())) return null;
    const segments = u.pathname.split("/").filter(Boolean);
    if (segments.length !== 1) return null;
    const handle = segments[0];
    if (!TG_HANDLE_RE.test(handle) || RESERVED_TG_HANDLES.has(handle.toLowerCase())) {
      return null;
    }
    const startParam = u.searchParams.get("start") || u.searchParams.get("startapp") || "";
    return { username: handle, startParam };
  } catch {
    return null;
  }
}

export function linkifyMessageText(raw: string, allowCommands = false): string {
  const tokenRe = allowCommands ? TOKEN_WITH_CMD_RE : TOKEN_PLAIN_RE;
  tokenRe.lastIndex = 0;
  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    const token = match[1];
    // Avoid matching slash inside URLs or paths like "24/7"
    if (token.startsWith("/") && match.index > 0 && !CMD_PREFIX_ALLOWED_RE.test(raw[match.index - 1])) {
      continue;
    }
    if (token.startsWith("@") && match.index > 0 && MENTION_PREFIX_BLOCKED_RE.test(raw[match.index - 1])) {
      continue;
    }
    out += escapeHtml(raw.slice(lastIndex, match.index));
    if (token.startsWith("http://") || token.startsWith("https://")) {
      const esc = escapeHtml(token);
      out += `<a class="msg-link" data-action="open-tg-link" data-url="${esc}">${esc}</a>`;
    } else if (token.startsWith("/")) {
      const esc = escapeHtml(token);
      out += `<a class="tg-cmd" data-action="run-bot-command" data-cmd="${esc}">${esc}</a>`;
    } else {
      const handle = token.slice(1);
      out += `<a class="tg-mention" data-action="open-tg-username" data-username="${escapeHtml(handle)}">${escapeHtml(token)}</a>`;
    }
    lastIndex = match.index + token.length;
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out;
}

export function renderFormattedMessageText(
  raw: string,
  entities?: MessageEntity[],
  allowCommands = false
): string {
  const text = String(raw || "");
  if (!text) return "";
  if (!Array.isArray(entities) || entities.length === 0) {
    return linkifyMessageText(text, allowCommands);
  }

  const valid = entities.filter(
    (e) =>
      e &&
      typeof e.offset === "number" &&
      typeof e.length === "number" &&
      e.length > 0 &&
      e.offset >= 0 &&
      e.offset < text.length
  );
  if (valid.length === 0) return linkifyMessageText(text, allowCommands);

  const boundsSet = new Set<number>([0, text.length]);
  for (let i = 0; i < valid.length; i++) {
    const e = valid[i];
    boundsSet.add(Math.max(0, Math.min(text.length, e.offset)));
    boundsSet.add(Math.max(0, Math.min(text.length, e.offset + e.length)));
  }
  const bounds = Array.from(boundsSet).sort((a, b) => a - b);

  let html = "";
  for (let i = 0; i < bounds.length - 1; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    if (end <= start) continue;
    const chunk = text.slice(start, end);
    const active = valid.filter((e) => e.offset <= start && e.offset + e.length >= end);
    const hasExplicitAction = active.some((e) => EXPLICIT_ACTION_ENTITIES.has(e.type));
    let inner = hasExplicitAction ? escapeHtml(chunk) : linkifyMessageText(chunk, allowCommands);

    // Apply styles innermost-first
    for (let j = 0; j < active.length; j++) {
      const e = active[j];
      switch (e.type) {
        case "MessageEntityBold":
          inner = `<strong>${inner}</strong>`;
          break;
        case "MessageEntityItalic":
          inner = `<em>${inner}</em>`;
          break;
        case "MessageEntityUnderline":
          inner = `<u>${inner}</u>`;
          break;
        case "MessageEntityStrike":
          inner = `<s>${inner}</s>`;
          break;
        case "MessageEntitySpoiler":
          inner = `<span class="tg-spoiler" data-action="reveal-spoiler" title="Bấm để xem">${inner}</span>`;
          break;
        case "MessageEntityCode": {
          const fullCode = text.slice(e.offset, e.offset + e.length);
          inner = `<code class="tg-code" data-action="copy-code" data-copy="${escapeHtml(fullCode)}" title="Bấm để sao chép">${inner}</code>`;
          break;
        }
        case "MessageEntityPre": {
          const fullPre = text.slice(e.offset, e.offset + e.length);
          inner = `<code class="tg-pre-inline" data-action="copy-code" data-copy="${escapeHtml(fullPre)}" title="Bấm để sao chép">${inner}</code>`;
          break;
        }
        case "MessageEntityTextUrl": {
          const href = e.url || "";
          if (href) {
            inner = `<a class="msg-link" data-action="open-tg-link" data-url="${escapeHtml(href)}">${inner}</a>`;
          }
          break;
        }
        case "MessageEntityUrl": {
          const fullUrl = text.slice(e.offset, e.offset + e.length);
          const href = HTTP_SCHEME_RE.test(fullUrl) ? fullUrl : `https://${fullUrl}`;
          inner = `<a class="msg-link" data-action="open-tg-link" data-url="${escapeHtml(href)}">${inner}</a>`;
          break;
        }
        case "MessageEntityBotCommand": {
          const fullCmd = text.slice(e.offset, e.offset + e.length);
          inner = `<a class="tg-cmd" data-action="run-bot-command" data-cmd="${escapeHtml(fullCmd)}">${inner}</a>`;
          break;
        }
        case "MessageEntityMention": {
          const fullMention = text.slice(e.offset, e.offset + e.length).replace(/^@+/, "");
          inner = `<a class="tg-mention" data-action="open-tg-username" data-username="${escapeHtml(fullMention)}">${inner}</a>`;
          break;
        }
        case "MessageEntityBlockquote":
          inner = `<span class="tg-blockquote">${inner}</span>`;
          break;
      }
    }

    html += inner;
  }
  return html;
}

export function getInitials(name: string): string {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "?";
  const words = trimmed.match(/[\p{L}\p{N}]+/gu);
  if (words && words.length >= 2) {
    const first = Array.from(words[0])[0] || "";
    const last = Array.from(words[words.length - 1])[0] || "";
    return (first + last).toUpperCase();
  }
  if (words && words.length === 1) {
    return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
  }
  const cleaned = trimmed.replace(/\s+/g, "");
  const cps = Array.from(cleaned).filter((cp) => cp !== "\uFE0F" && cp !== "\u200D");
  return cps[0] || "?";
}

export function formatBadge(n: number): string {
  const val = Math.max(0, Math.floor(Number(n) || 0));
  return val > 99 ? "99+" : String(val);
}

export function formatMembers(n: number): string {
  return NUMBER_FMT_VI.format(Number(n));
}

export function formatShortTime(ts: number): string {
  if (!ts) return "";
  ensureDayBounds();
  if (ts >= cachedTodayStart && ts < cachedTomorrowStart) {
    return getCachedMinuteTime(ts);
  }
  if (ts >= cachedYesterdayStart && ts < cachedTodayStart) {
    return "Hôm qua";
  }
  return getCachedDayStr(SHORT_DATE_CACHE, SHORT_DATE_FMT_VI, ts);
}

export function formatMsgTime(ts: number): string {
  if (!ts) return "";
  return getCachedMinuteTime(ts);
}

export function formatDateHeading(ts: number): string {
  ensureDayBounds();
  if (ts >= cachedTodayStart && ts < cachedTomorrowStart) return "Hôm nay";
  if (ts >= cachedYesterdayStart && ts < cachedTodayStart) return "Hôm qua";
  return getCachedDayStr(FULL_DATE_CACHE, FULL_DATE_FMT_VI, ts);
}

export function formatAccountStatus(status: string): string {
  switch (status) {
    case "online":
      return "Trực tuyến";
    case "connecting":
      return "Đang kết nối...";
    case "reconnecting":
      return "Đang nối lại...";
    case "error":
      return "Lỗi kết nối";
    default:
      return "Ngoại tuyến";
  }
}

export function isVideoUrl(url: string | null): boolean {
  return Boolean(url && VIDEO_URL_RE.test(url));
}

export function isAudioUrl(url: string | null): boolean {
  return Boolean(url && AUDIO_URL_RE.test(url));
}

export function isImageMedia(msg: ChatMessage): boolean {
  if (!msg.mediaUrl) return false;
  if (isVideoUrl(msg.mediaUrl) || isAudioUrl(msg.mediaUrl)) return false;
  if (msg.mediaType === "Ảnh" || msg.mediaType === "Sticker") return true;
  return IMAGE_URL_RE.test(msg.mediaUrl);
}

export function isTemporaryMessageId(id: string): boolean {
  const s = String(id || "");
  return s.includes(".") || s.startsWith("local_");
}

const BENIGN_ERROR_RE =
  /MESSAGE_NOT_MODIFIED|MESSAGE_ID_INVALID|MSG_ID_INVALID|CHAT_NOT_MODIFIED|USER_ALREADY_PARTICIPANT|ACTION_CANCELLED|AbortError|\bcancell?ed\b/i;

export function isBenignError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err || "");
  return BENIGN_ERROR_RE.test(raw);
}

export function cleanErrorMessage(err: unknown, fallback = "Thao tác không thành công"): string {
  let msg = err instanceof Error ? err.message : String(err || "");
  msg = msg
    .replace(/^(?:Error|InvokeError|TypeError|RPCError)\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!msg) return fallback;

  const floodMatch = msg.match(/FLOOD_WAIT_(\d+)/i);
  if (floodMatch) {
    return `Thao tác quá nhanh, vui lòng thử lại sau ${floodMatch[1]} giây.`;
  }
  if (/CHAT_WRITE_FORBIDDEN|CHAT_SEND_PLAIN_FORBIDDEN/i.test(msg)) {
    return "Không có quyền gửi tin nhắn trong hội thoại này.";
  }
  if (/CHAT_SEND_MEDIA_FORBIDDEN|CHAT_SEND_STICKERS_FORBIDDEN|CHAT_SEND_GIFS_FORBIDDEN/i.test(msg)) {
    return "Hội thoại này không cho phép gửi nội dung đa phương tiện.";
  }
  if (/CHAT_ADMIN_REQUIRED/i.test(msg)) {
    return "Cần quyền quản trị viên để thực hiện thao tác này.";
  }
  if (/MESSAGE_TOO_LONG/i.test(msg)) {
    return "Nội dung tin nhắn vượt quá độ dài cho phép.";
  }
  if (/REACTION_INVALID|REACTIONS_TOO_MANY/i.test(msg)) {
    return "Cảm xúc này không được hỗ trợ trong hội thoại hiện tại.";
  }
  if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID/i.test(msg)) {
    return "Không tìm thấy tài khoản @username này.";
  }
  if (/USER_PRIVACY_RESTRICTED/i.test(msg)) {
    return "Người dùng đang giới hạn quyền riêng tư.";
  }
  if (/PEER_ID_INVALID/i.test(msg)) {
    return "Hội thoại không còn hợp lệ hoặc chưa được đồng bộ.";
  }
  if (/Failed to fetch|NetworkError|ECONNREFUSED|ETIMEDOUT/i.test(msg)) {
    return "Mất kết nối tạm thời, vui lòng thử lại.";
  }
  if (msg.length > 140) {
    return `${msg.slice(0, 137)}...`;
  }
  return msg;
}
