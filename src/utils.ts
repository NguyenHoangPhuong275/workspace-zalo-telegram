import type { ChatMessage } from "./types";

export function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function linkifyMessageText(raw: string): string {
  const urlRe = /(https?:\/\/[^\s<>"']+)/gi;
  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(lastIndex, match.index));
    const url = match[1];
    out += `<a class="msg-link" data-action="open-url" data-url="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
    lastIndex = match.index + url.length;
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out;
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
