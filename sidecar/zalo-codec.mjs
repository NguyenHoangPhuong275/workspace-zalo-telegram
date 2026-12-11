import fs from "node:fs";
import { Reactions } from "zca-js";

const DEFAULT_IMAGE_DIMS = Object.freeze({ width: 800, height: 800 });
const HEADER_PROBE_BYTES = 65536;
const MAX_JPEG_SCAN_BYTES = 4 * 1024 * 1024;
export const ZALO_RECALLED_TEXT = "Tin nhắn đã được thu hồi";

const ZALO_ICON_TO_EMOJI = new Map([
  [Reactions.HEART, "❤️"],
  [Reactions.LIKE, "👍"],
  [Reactions.HAHA, "😂"],
  [Reactions.BIG_LAUGH, "😂"],
  [Reactions.TEARS_OF_JOY, "😂"],
  [Reactions.BIG_SMILE, "😁"],
  [Reactions.WOW, "😮"],
  [Reactions.SURPRISE, "😮"],
  [Reactions.CRY, "😢"],
  [Reactions.SAD, "😢"],
  [Reactions.VERY_SAD, "😢"],
  [Reactions.SAD_FACE, "😢"],
  [Reactions.SAD2, "😢"],
  [Reactions.ANGRY, "😠"],
  [Reactions.ANGRY_FACE, "😠"],
  [Reactions.SUN, "🔥"],
  [Reactions.KISS, "😘"],
  [Reactions.OK, "👌"],
  [Reactions.LOVE_YOU, "🥰"],
  [Reactions.LOVE, "😍"],
  [Reactions.BROKEN_HEART, "💔"],
  [Reactions.ROSE, "🌹"],
  [Reactions.DISLIKE, "👎"],
  [Reactions.WINK, "😉"],
  [Reactions.COOL, "😎"],
  [Reactions.SUNGLASSES, "😎"],
  [Reactions.CONFUSED, "😕"],
  [Reactions.HANDCLAP, "👏"],
  [Reactions.PRAY, "🙏"],
  [Reactions.THANKS, "🙏"],
  [Reactions.BEER, "🍻"],
  [Reactions.BIRTHDAY, "🎂"],
  [Reactions.SHIT, "💩"],
  [Reactions.BOMB, "💣"],
  [Reactions.PEACE, "✌️"],
  [Reactions.NONE, ""],
]);

const EMOJI_TO_ZALO_ICON = new Map([
  ["❤", Reactions.HEART],
  ["❤️", Reactions.HEART],
  ["👍", Reactions.LIKE],
  ["😂", Reactions.HAHA],
  ["🤣", Reactions.HAHA],
  ["😁", Reactions.HAHA],
  ["😮", Reactions.WOW],
  ["😢", Reactions.CRY],
  ["😭", Reactions.CRY],
  ["😠", Reactions.ANGRY],
  ["😡", Reactions.ANGRY],
  ["🔥", Reactions.SUN],
  ["😘", Reactions.KISS],
  ["👌", Reactions.OK],
  ["🥰", Reactions.LOVE_YOU],
  ["😍", Reactions.LOVE],
  ["💔", Reactions.BROKEN_HEART],
  ["🌹", Reactions.ROSE],
  ["👎", Reactions.DISLIKE],
  ["😉", Reactions.WINK],
  ["😎", Reactions.COOL],
  ["😕", Reactions.CONFUSED],
  ["👏", Reactions.HANDCLAP],
  ["🙏", Reactions.PRAY],
  ["🍻", Reactions.BEER],
  ["🎂", Reactions.BIRTHDAY],
  ["💩", Reactions.SHIT],
  ["💣", Reactions.BOMB],
  ["✌", Reactions.PEACE],
  ["✌️", Reactions.PEACE],
]);

export function zaloIconToEmoji(icon) {
  if (!icon) return "";
  const raw = String(icon);
  const mapped = ZALO_ICON_TO_EMOJI.get(raw);
  if (mapped !== undefined) return mapped;
  return raw.startsWith("/-") || raw.startsWith(":") ? "👍" : raw;
}

export function emojiToZaloIcon(emoji) {
  if (!emoji) return Reactions.NONE;
  const raw = String(emoji);
  const exact = EMOJI_TO_ZALO_ICON.get(raw);
  if (exact !== undefined) return exact;
  const stripped = raw.replace(/\uFE0F/g, "");
  return EMOJI_TO_ZALO_ICON.get(stripped) || Reactions.HEART;
}

function parseImageDimensionsRaw(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        break;
      }
      offset += segLen;
    }
    return null;
  }

  // WEBP (VP8X / VP8  / VP8L)
  if (
    buf.length >= 25 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  return null;
}

export function parseImageDimensions(buf) {
  return parseImageDimensionsRaw(buf) || { ...DEFAULT_IMAGE_DIMS };
}

export async function imageMetadataGetter(filePath) {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    if (size < 10) {
      return { width: DEFAULT_IMAGE_DIMS.width, height: DEFAULT_IMAGE_DIMS.height, size };
    }

    const probeLen = Math.min(size, HEADER_PROBE_BYTES);
    const probeBuf = Buffer.allocUnsafe(probeLen);
    const { bytesRead } = await fh.read(probeBuf, 0, probeLen, 0);
    const slice = bytesRead === probeLen ? probeBuf : probeBuf.subarray(0, bytesRead);
    let dims = parseImageDimensionsRaw(slice);

    // JPEG files with oversized EXIF/ICC headers may place SOF beyond 64 KiB
    if (!dims && size > HEADER_PROBE_BYTES && slice[0] === 0xff && slice[1] === 0xd8) {
      const scanLen = Math.min(size, MAX_JPEG_SCAN_BYTES);
      const fullBuf = Buffer.allocUnsafe(scanLen);
      const res = await fh.read(fullBuf, 0, scanLen, 0);
      dims = parseImageDimensionsRaw(res.bytesRead === scanLen ? fullBuf : fullBuf.subarray(0, res.bytesRead));
    }

    return {
      width: dims?.width || DEFAULT_IMAGE_DIMS.width,
      height: dims?.height || DEFAULT_IMAGE_DIMS.height,
      size,
    };
  } finally {
    await fh.close();
  }
}

function firstString(...candidates) {
  for (const val of candidates) {
    if (typeof val === "string" && val) return val;
  }
  return "";
}

function parseZaloParams(params) {
  if (!params) return null;
  if (typeof params === "object") return params;
  if (typeof params === "string") {
    const trimmed = params.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function classifyZaloMediaType(msgType) {
  const lower = String(msgType || "").toLowerCase();
  if (lower.includes("gif")) return "GIF";
  if (lower.includes("photo") || lower.includes("image")) return "Ảnh";
  if (lower.includes("video")) return "Video";
  if (lower.includes("voice")) return "Tin nhắn thoại";
  if (lower.includes("sticker")) return "Sticker";
  if (lower.includes("share") || lower.includes("file")) return "Tệp";
  return "attachment";
}

export function isZaloRecallPayload(data) {
  if (!data || typeof data !== "object") return false;
  if (String(data.msgType || "").toLowerCase() === "chat.undo") return true;
  const raw = data.content;
  return Boolean(raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "deleteMsg"));
}

export function extractZaloDeleteIds(data) {
  if (!data || typeof data !== "object") return [];
  const isDeleteType = String(data.msgType || "").toLowerCase() === "chat.delete";
  const items = Array.isArray(data.content)
    ? data.content
    : data.content && typeof data.content === "object"
      ? [data.content]
      : [];
  const ids = [];
  const pushId = (val) => {
    if (val === null || val === undefined) return;
    const s = String(val).trim();
    if (s && s !== "0") ids.push(s);
  };
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    pushId(item.globalDelMsgId);
    pushId(item.clientDelMsgId);
    if (isDeleteType) {
      pushId(item.globalMsgId);
      pushId(item.cliMsgId);
      pushId(item.msgId);
    }
  }
  return [...new Set(ids)];
}

export function isZaloDeletePayload(data) {
  if (!data || typeof data !== "object") return false;
  if (String(data.msgType || "").toLowerCase() === "chat.delete") return true;
  return extractZaloDeleteIds(data).length > 0;
}

export function extractZaloMessagePayload(data) {
  if (isZaloRecallPayload(data)) {
    return {
      text: ZALO_RECALLED_TEXT,
      mediaType: null,
      mediaUrl: null,
      fullMediaUrl: null,
      recalled: true,
    };
  }
  if (isZaloDeletePayload(data)) {
    return {
      text: "",
      mediaType: null,
      mediaUrl: null,
      fullMediaUrl: null,
      deleted: true,
    };
  }
  const raw = data?.content;
  if (typeof raw === "string") {
    return { text: raw, mediaType: null, mediaUrl: null, fullMediaUrl: null };
  }
  if (raw && typeof raw === "object") {
    const title = typeof raw.title === "string" ? raw.title : "";
    const desc = typeof raw.description === "string" ? raw.description : "";
    const href = typeof raw.href === "string" ? raw.href : "";
    const thumb = typeof raw.thumb === "string" ? raw.thumb : "";
    const paramsObj = parseZaloParams(raw.params);
    const hdDirect = firstString(
      raw.hdUrl,
      raw.oriUrl,
      raw.normalUrl,
      raw.stickerWebpUrl,
      raw.stickerUrl,
      paramsObj?.hd,
      paramsObj?.hdUrl,
      paramsObj?.ori,
      paramsObj?.oriUrl,
      paramsObj?.url
    );
    const bestUrl = hdDirect || href || thumb || null;
    const mediaType = classifyZaloMediaType(data?.msgType || raw.type || "");
    const text =
      (title && desc ? `${title} — ${desc}` : title || desc) ||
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
