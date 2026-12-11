import { peerPalette } from "../emoji";
import { ICONS } from "../icons";
import type { Conversation, Platform, PublicAccount } from "../types";
import { escapeHtml, getInitials } from "../utils";

export type SpecialSelfAvatarKind = "saved" | "zcloud";

export interface AvatarOptions {
  size?: "xs" | "sm" | "md" | "lg" | "default";
  seed?: string;
  isOnline?: boolean;
  showBadge?: boolean;
  specialKind?: SpecialSelfAvatarKind | null;
}

export function detectSpecialSelfKind(
  conv: Conversation,
  account?: PublicAccount
): SpecialSelfAvatarKind | null {
  const title = (conv.title || "").trim();
  const isSelfPeer = Boolean(
    (account?.externalUserId && conv.peerId === account.externalUserId) ||
      (account?.cloudPeerId && conv.peerId === account.cloudPeerId)
  );
  if (conv.platform === "telegram") {
    if (isSelfPeer || /^saved messages$/i.test(title)) return "saved";
    return null;
  }
  if (isSelfPeer || /^(cloud của tôi|my documents|my cloud|truyền file)$/i.test(title)) {
    return "zcloud";
  }
  return null;
}

export function renderAvatarHtml(
  title: string,
  avatarUrl: string,
  platform: Platform | null,
  options: AvatarOptions = {}
): string {
  const {
    size = "default",
    seed = title,
    isOnline = false,
    showBadge = true,
    specialKind = null,
  } = options;
  const pal = peerPalette(seed);
  const sizeClass = size === "default" ? "" : ` size-${size}`;
  const badgeSvg = platform === "zalo" ? ICONS.zaloMark : ICONS.telegramMark;

  let innerHtml: string;
  let innerClass = "avatar-inner";
  let styleAttr = `--avatar-bg:${pal.bg}`;
  if (specialKind === "saved") {
    innerClass += " special-saved";
    styleAttr = "";
    innerHtml = `<span class="avatar-special-glyph">${ICONS.savedBookmark}</span>`;
  } else if (specialKind === "zcloud") {
    innerClass += " special-zcloud";
    styleAttr = "";
    innerHtml = `<span class="avatar-special-glyph">${ICONS.zaloCloud}</span>`;
  } else {
    const imgTag = avatarUrl
      ? `<img class="avatar-img" src="${escapeHtml(avatarUrl)}" alt="" decoding="async" onerror="this.remove()" />`
      : "";
    innerHtml = `<span class="avatar-initials">${escapeHtml(getInitials(title))}</span>${imgTag}`;
  }

  return `
    <div class="avatar${sizeClass}">
      <div class="${innerClass}"${styleAttr ? ` style="${styleAttr}"` : ""}>
        ${innerHtml}
      </div>
      ${isOnline ? `<span class="online-ring"></span>` : ""}
      ${showBadge && platform ? `<span class="channel-stamp ${platform}">${badgeSvg}</span>` : ""}
    </div>
  `;
}
