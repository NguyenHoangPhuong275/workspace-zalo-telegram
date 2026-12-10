import type { ChatMessage, MessageEntity } from "./types";

export function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseTelegramDeepLink(rawUrl: string): { username: string; startParam: string } | null {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (host !== "t.me" && host !== "telegram.me" && host !== "telegram.dog") return null;
    const segments = u.pathname.split("/").filter(Boolean);
    if (segments.length !== 1) return null;
    const handle = segments[0];
    if (!/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(handle)) return null;
    if (["joinchat", "addstickers", "addemoji", "addlist", "share", "iv", "proxy", "socks", "login"].includes(handle.toLowerCase())) {
      return null;
    }
    const startParam = u.searchParams.get("start") || u.searchParams.get("startapp") || "";
    return { username: handle, startParam };
  } catch {
    return null;
  }
}

export function linkifyMessageText(raw: string, allowCommands = false): string {
  const tokenRe = allowCommands
    ? /(https?:\/\/[^\s<>"']+|\/[a-zA-Z0-9_]{1,32}(?:@[a-zA-Z0-9_]{3,32})?|@[a-zA-Z][a-zA-Z0-9_]{3,31})/gi
    : /(https?:\/\/[^\s<>"']+|@[a-zA-Z][a-zA-Z0-9_]{3,31})/gi;
  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    const token = match[1];
    // Avoid matching slash inside URLs or paths like "24/7"
    if (token.startsWith("/") && match.index > 0 && !/[\s(\[{]/.test(raw[match.index - 1])) {
      continue;
    }
    if (token.startsWith("@") && match.index > 0 && /[a-zA-Z0-9._-]/.test(raw[match.index - 1])) {
      continue;
    }
    out += escapeHtml(raw.slice(lastIndex, match.index));
    if (token.startsWith("http://") || token.startsWith("https://")) {
      out += `<a class="msg-link" data-action="open-tg-link" data-url="${escapeHtml(token)}">${escapeHtml(token)}</a>`;
    } else if (token.startsWith("/")) {
      out += `<a class="tg-cmd" data-action="run-bot-command" data-cmd="${escapeHtml(token)}">${escapeHtml(token)}</a>`;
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
  for (const e of valid) {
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
    const hasExplicitAction = active.some(
      (e) =>
        e.type === "MessageEntityCode" ||
        e.type === "MessageEntityPre" ||
        e.type === "MessageEntityTextUrl" ||
        e.type === "MessageEntityUrl" ||
        e.type === "MessageEntityBotCommand" ||
        e.type === "MessageEntityMention"
    );
    let inner = hasExplicitAction ? escapeHtml(chunk) : linkifyMessageText(chunk, allowCommands);

    // Apply styles innermost-first
    for (const e of active) {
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
          const href = /^https?:\/\//i.test(fullUrl) ? fullUrl : `https://${fullUrl}`;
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

export function initials(name: string): string {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function formatBadge(n: number): string {
  const val = Math.max(0, Math.floor(Number(n) || 0));
  return val > 99 ? "99+" : String(val);
}

export function formatMembers(n: number): string {
  return Number(n).toLocaleString("vi-VN");
}

export function formatShortTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "Hôm qua";
  }
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
}

export function formatDateHeading(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Hôm nay";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Hôm qua";
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function statusLabel(status: string): string {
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
  return Boolean(url && /\.(mp4|webm)(\?|$)/i.test(url));
}

export function isAudioUrl(url: string | null): boolean {
  return Boolean(url && /\.(ogg|oga|mp3|m4a)(\?|$)/i.test(url));
}

export function isImageMedia(msg: ChatMessage): boolean {
  if (!msg.mediaUrl) return false;
  if (isVideoUrl(msg.mediaUrl) || isAudioUrl(msg.mediaUrl)) return false;
  if (msg.mediaType === "Ảnh" || msg.mediaType === "Sticker") return true;
  return /\.(png|jpe?g|webp|gif)(\?|$)/i.test(msg.mediaUrl);
}

export function isTempLocalId(id: string): boolean {
  const s = String(id || "");
  return s.includes(".") || s.startsWith("local_");
}
