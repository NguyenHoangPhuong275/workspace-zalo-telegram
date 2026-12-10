import { peerPalette } from "../emoji";
import { ICONS } from "../icons";
import type { Platform } from "../types";
import { escapeHtml, initials } from "../utils";

export interface AvatarOptions {
  size?: "xs" | "sm" | "md" | "lg" | "default";
  seed?: string;
  isOnline?: boolean;
  showBadge?: boolean;
}

export function renderAvatar(
  title: string,
  avatarUrl: string,
  platform: Platform | null,
  options: AvatarOptions = {}
): string {
  const { size = "default", seed = title, isOnline = false, showBadge = true } = options;
  const pal = peerPalette(seed);
  const sizeClass = size === "default" ? "" : ` size-${size}`;
  const badgeSvg = platform === "zalo" ? ICONS.zaloMark : ICONS.telegramMark;
  const imgTag = avatarUrl
    ? `<img src="${escapeHtml(avatarUrl)}" alt="" decoding="async" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;" onerror="this.remove()" />`
    : "";
  return `
    <div class="avatar${sizeClass}">
      <div class="avatar-inner" style="position:relative;background:${pal.bg}">
        <span class="avatar-initials">${escapeHtml(initials(title))}</span>
        ${imgTag}
      </div>
      ${isOnline ? `<span class="online-ring"></span>` : ""}
      ${showBadge && platform ? `<span class="channel-stamp ${platform}">${badgeSvg}</span>` : ""}
    </div>
  `;
}
