import fs from "node:fs";
import { Reactions } from "zca-js";

const ZALO_ICON_TO_EMOJI = {
  [Reactions.HEART]: "❤️",
  [Reactions.LIKE]: "👍",
  [Reactions.HAHA]: "😂",
  [Reactions.BIG_LAUGH]: "😂",
  [Reactions.TEARS_OF_JOY]: "😂",
  [Reactions.WOW]: "😮",
  [Reactions.SURPRISE]: "😮",
  [Reactions.CRY]: "😢",
  [Reactions.SAD]: "😢",
  [Reactions.VERY_SAD]: "😢",
  [Reactions.ANGRY]: "😠",
  [Reactions.ANGRY_FACE]: "😠",
  [Reactions.SUN]: "🔥",
  [Reactions.KISS]: "😘",
  [Reactions.OK]: "👌",
  [Reactions.LOVE_YOU]: "🥰",
  [Reactions.NONE]: "",
};

const EMOJI_TO_ZALO_ICON = {
  "❤": Reactions.HEART,
  "❤️": Reactions.HEART,
  "👍": Reactions.LIKE,
  "😂": Reactions.HAHA,
  "🤣": Reactions.HAHA,
  "😁": Reactions.HAHA,
  "😮": Reactions.WOW,
  "😢": Reactions.CRY,
  "😠": Reactions.ANGRY,
  "🔥": Reactions.SUN,
  "😘": Reactions.KISS,
  "👌": Reactions.OK,
  "🥰": Reactions.LOVE_YOU,
};

export function zaloIconToEmoji(icon) {
  if (!icon) return "";
  const raw = String(icon);
  if (raw in ZALO_ICON_TO_EMOJI) return ZALO_ICON_TO_EMOJI[raw];
  return raw.startsWith("/-") || raw.startsWith(":") ? "👍" : raw;
}

export function emojiToZaloIcon(emoji) {
  if (!emoji) return Reactions.NONE;
  const raw = String(emoji);
  const stripped = raw.replace(/\uFE0F/g, "");
  return EMOJI_TO_ZALO_ICON[raw] || EMOJI_TO_ZALO_ICON[stripped] || Reactions.HEART;
}

export function parseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return { width: 800, height: 800 };
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf.length >= 10) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  // WEBP
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return { width: 800, height: 800 };
}

export async function imageMetadataGetter(filePath) {
  const buf = await fs.promises.readFile(filePath);
  const dims = parseImageDimensions(buf);
  return {
    width: dims.width,
    height: dims.height,
    size: buf.length,
  };
}

export function extractZaloMessagePayload(data) {
  const raw = data?.content;
  if (typeof raw === "string") {
    return { text: raw, mediaType: null, mediaUrl: null, fullMediaUrl: null };
  }
  if (raw && typeof raw === "object") {
    const title = typeof raw.title === "string" ? raw.title : "";
    const desc = typeof raw.description === "string" ? raw.description : "";
    const href = typeof raw.href === "string" ? raw.href : "";
    const thumb = typeof raw.thumb === "string" ? raw.thumb : "";
    let hdFromParams = "";
    let oriFromParams = "";
    if (typeof raw.params === "string" && raw.params.trim().startsWith("{")) {
      try {
        const p = JSON.parse(raw.params);
        hdFromParams = typeof p.hd === "string" ? p.hd : typeof p.hdUrl === "string" ? p.hdUrl : "";
        oriFromParams = typeof p.ori === "string" ? p.ori : typeof p.oriUrl === "string" ? p.oriUrl : "";
      } catch {}
    } else if (raw.params && typeof raw.params === "object") {
      hdFromParams = typeof raw.params.hd === "string" ? raw.params.hd : typeof raw.params.hdUrl === "string" ? raw.params.hdUrl : "";
      oriFromParams = typeof raw.params.ori === "string" ? raw.params.ori : typeof raw.params.oriUrl === "string" ? raw.params.oriUrl : "";
    }
    const hdDirect =
      (typeof raw.hdUrl === "string" && raw.hdUrl) ||
      (typeof raw.oriUrl === "string" && raw.oriUrl) ||
      (typeof raw.normalUrl === "string" && raw.normalUrl) ||
      hdFromParams ||
      oriFromParams ||
      "";
    const bestUrl = hdDirect || href || thumb || null;
    const msgType = String(data?.msgType || raw.type || "");

    let mediaType = "attachment";
    if (msgType.includes("photo") || msgType.includes("image")) mediaType = "Ảnh";
    else if (msgType.includes("video")) mediaType = "Video";
    else if (msgType.includes("voice")) mediaType = "Tin nhắn thoại";
    else if (msgType.includes("sticker")) mediaType = "Sticker";
    else if (msgType.includes("share") || msgType.includes("file")) mediaType = "Tệp";

    const text =
      [title, desc].filter(Boolean).join(" — ") ||
      (href && mediaType === "attachment" ? href : `[${mediaType}]`);
    return {
      text,
      mediaType,
      mediaUrl: bestUrl,
      fullMediaUrl: hdDirect || href || null,
    };
  }
  return { text: "", mediaType: null, mediaUrl: null, fullMediaUrl: null };
}
