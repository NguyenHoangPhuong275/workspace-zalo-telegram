import { ICONS } from "../icons";
import { accountById, state } from "../state";
import type { ChatInfoData, ChatMessage, Conversation, InfoDrawerTab, PinnedMessageItem } from "../types";
import { escapeHtml, formatMembers, formatShortTime, isImageMedia, isVideoUrl } from "../utils";
import { detectSpecialSelfKind, renderAvatarHtml } from "./avatar";

function extractUrlsFromText(text: string): string[] {
  const matches = String(text || "").match(/https?:\/\/[^\s<>"']+/gi);
  return matches ? [...new Set(matches)] : [];
}

function collectLocalShared(msgs: ChatMessage[]) {
  const media: ChatMessage[] = [];
  const files: ChatMessage[] = [];
  const links: ChatMessage[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.mediaUrl && (m.mediaType === "Ảnh" || m.mediaType === "Video" || m.mediaType === "GIF" || isImageMedia(m))) {
      media.push(m);
    } else if (m.mediaType === "Tệp") {
      files.push(m);
    }
    if (/https?:\/\/\S+/i.test(m.text || "")) {
      links.push(m);
    }
  }
  return { media, files, links };
}

function renderMembersTab(conv: Conversation, members: ChatInfoData["members"], isLoading: boolean): string {
  if (isLoading) return `<div class="drawer-empty">Đang tải thông tin chi tiết...</div>`;
  if (members.length === 0) return `<div class="drawer-empty">Không có danh sách thành viên công khai.</div>`;
  return `<div class="info-member-list">${members
    .map(
      (m) => `
        <button class="info-member-row" data-action="${m.username ? "open-tg-username" : "copy-code"}" data-username="${escapeHtml(m.username)}" data-copy="${escapeHtml(m.name)}">
          ${renderAvatarHtml(m.name, m.avatar, conv.platform, { size: "sm", seed: m.id, showBadge: false })}
          <div class="info-member-meta">
            <div class="info-member-name">${escapeHtml(m.name)}${m.isBot ? ` <span class="bot-badge">BOT</span>` : ""}</div>
            <div class="info-member-sub">${m.username ? `@${escapeHtml(m.username)}` : `ID: ${escapeHtml(m.id)}`}</div>
          </div>
          ${m.role ? `<span class="info-role-pill">${escapeHtml(m.role)}</span>` : ""}
        </button>
      `
    )
    .join("")}</div>`;
}

function renderMediaTab(conv: Conversation, mediaList: ChatMessage[]): string {
  const withUrl = mediaList.filter((m) => Boolean(m.mediaUrl));
  if (withUrl.length === 0) return `<div class="drawer-empty">Chưa có ảnh hoặc video được chia sẻ.</div>`;
  return `<div class="info-media-grid">${withUrl
    .slice(0, 36)
    .map((m) => {
      const url = m.mediaUrl || "";
      if (isVideoUrl(url)) {
        return `<button class="info-media-tile" data-action="jump-msg" data-msg-id="${escapeHtml(m.id)}" title="Nhảy tới tin nhắn"><video src="${escapeHtml(url)}" muted playsinline></video><span class="info-tile-tag">VID</span></button>`;
      }
      return `<button class="info-media-tile" data-action="open-lightbox" data-url="${escapeHtml(m.fullMediaUrl || url)}" data-conv-id="${escapeHtml(conv.id)}" data-msg-id="${escapeHtml(m.id)}" title="Xem ảnh HD"><img src="${escapeHtml(url)}" alt="" loading="lazy" /></button>`;
    })
    .join("")}</div>`;
}

function renderFilesTab(filesList: ChatMessage[]): string {
  if (filesList.length === 0) return `<div class="drawer-empty">Chưa có tệp đính kèm nào.</div>`;
  return `<div class="info-list">${filesList
    .slice(0, 30)
    .map(
      (m) => `
        <button class="info-list-row" data-action="jump-msg" data-msg-id="${escapeHtml(m.id)}">
          <span class="info-list-icon">${ICONS.file}</span>
          <div class="info-list-meta">
            <div class="info-list-title">${escapeHtml(m.text || "[Tệp đính kèm]")}</div>
            <div class="info-list-sub">${escapeHtml(m.senderName || "")} · ${formatShortTime(m.timestamp)}</div>
          </div>
        </button>
      `
    )
    .join("")}</div>`;
}

function renderLinksTab(linksList: ChatMessage[]): string {
  const flatLinks: { url: string; msgId: string; ts: number }[] = [];
  for (const m of linksList) {
    for (const url of extractUrlsFromText(m.text || "")) {
      flatLinks.push({ url, msgId: m.id, ts: m.timestamp });
    }
  }
  if (flatLinks.length === 0) return `<div class="drawer-empty">Chưa có liên kết nào trong hội thoại.</div>`;
  return `<div class="info-list">${flatLinks
    .slice(0, 35)
    .map(
      (item) => `
        <button class="info-list-row" data-action="open-tg-link" data-url="${escapeHtml(item.url)}" title="${escapeHtml(item.url)}">
          <span class="info-list-icon">${ICONS.link}</span>
          <div class="info-list-meta">
            <div class="info-list-title">${escapeHtml(item.url.replace(/^https?:\/\//i, ""))}</div>
            <div class="info-list-sub">${formatShortTime(item.ts)}</div>
          </div>
        </button>
      `
    )
    .join("")}</div>`;
}

function renderPinnedTab(conv: Conversation, pinned: PinnedMessageItem[]): string {
  if (pinned.length === 0) return `<div class="drawer-empty">Chưa có tin nhắn đã ghim.</div>`;
  return `<div class="info-list">${pinned
    .map(
      (p) => `
        <div class="info-list-row info-pin-row">
          <button class="info-pin-jump" data-action="jump-msg" data-msg-id="${escapeHtml(p.id)}">
            <span class="info-list-icon">${ICONS.pin}</span>
            <div class="info-list-meta">
              <div class="info-list-title">${escapeHtml(p.text || "[Tin nhắn]")}</div>
              <div class="info-list-sub">${escapeHtml(p.senderName || "Tin ghim")} · ${formatShortTime(p.timestamp)}</div>
            </div>
          </button>
          ${
            conv.platform === "telegram"
              ? `<button class="icon-btn" title="Bỏ ghim" data-action="unpin-msg" data-msg-id="${escapeHtml(p.id)}">${ICONS.close}</button>`
              : ""
          }
        </div>
      `
    )
    .join("")}</div>`;
}

export function renderInfoDrawerHtml(conv: Conversation | undefined): string {
  if (!state.infoDrawerOpen || !conv) return "";
  const acc = accountById(conv.accountId);
  const info = state.chatInfoByConv[conv.id];
  const localShared = collectLocalShared(state.messagesByConv[conv.id] || []);
  const pinned = state.pinnedByConv[conv.id] || [];

  const members = info?.members || [];
  const mediaList = info && info.sharedMedia.length > 0 ? info.sharedMedia : localShared.media;
  const filesList = info && info.sharedFiles.length > 0 ? info.sharedFiles : localShared.files;
  const linksList = info && info.sharedLinks.length > 0 ? info.sharedLinks : localShared.links;
  const about = info?.about || conv.botInfo?.description || "";
  const isGroup = conv.threadType === "group" || conv.threadType === "channel";

  const tabs: { id: InfoDrawerTab; label: string; count: number }[] = [
    ...(isGroup ? [{ id: "members" as const, label: "Thành viên", count: members.length || conv.membersCount || 0 }] : []),
    { id: "media", label: "Ảnh", count: mediaList.length },
    { id: "files", label: "Tệp", count: filesList.length },
    { id: "links", label: "Link", count: linksList.length },
    { id: "pinned", label: "Ghim", count: pinned.length },
  ];

  const activeTab: InfoDrawerTab = tabs.some((t) => t.id === state.infoDrawerTab)
    ? state.infoDrawerTab
    : tabs[0]?.id || "media";

  let tabBody = "";
  if (activeTab === "members") {
    tabBody = renderMembersTab(conv, members, state.loadingChatInfo && !info);
  } else if (activeTab === "media") {
    tabBody = renderMediaTab(conv, mediaList);
  } else if (activeTab === "files") {
    tabBody = renderFilesTab(filesList);
  } else if (activeTab === "links") {
    tabBody = renderLinksTab(linksList);
  } else {
    tabBody = renderPinnedTab(conv, pinned);
  }

  const safeConvId = escapeHtml(conv.id);
  return `
    <div class="info-drawer-head">
      <span class="info-drawer-heading">Thông tin hội thoại</span>
      <button class="icon-btn" title="Đóng" data-action="toggle-info-drawer">${ICONS.close}</button>
    </div>
    <div class="info-drawer-scroll">
      <div class="info-profile-card">
        ${renderAvatarHtml(conv.title, conv.avatar, conv.platform, { size: "lg", seed: conv.peerId, isOnline: Boolean(conv.isOnline), specialKind: detectSpecialSelfKind(conv, acc) })}
        <div class="info-profile-name">
          <span>${escapeHtml(conv.title)}</span>
          ${conv.isVerified ? `<span class="verified-icon">${conv.platform === "zalo" ? ICONS.verifiedZalo : ICONS.verified}</span>` : ""}
          ${conv.isBot ? `<span class="bot-badge">BOT</span>` : ""}
        </div>
        <div class="info-profile-sub">
          ${conv.username ? `<button class="link-btn" data-action="copy-code" data-copy="@${escapeHtml(conv.username)}">@${escapeHtml(conv.username)}</button> · ` : ""}
          <span>${conv.platform === "zalo" ? "Zalo" : "Telegram"}${acc ? ` (${escapeHtml(acc.label)})` : ""}</span>
          ${conv.membersCount ? ` · ${formatMembers(conv.membersCount)} thành viên` : ""}
        </div>
        ${about ? `<div class="info-about-box">${escapeHtml(about)}</div>` : ""}
        ${
          info?.inviteLink
            ? `<button class="info-invite-chip" data-action="copy-code" data-copy="${escapeHtml(info.inviteLink)}" title="Bấm sao chép liên kết mời">${ICONS.link}<span>${escapeHtml(info.inviteLink)}</span></button>`
            : ""
        }
        <div class="info-quick-actions">
          <button class="info-act-pill ${conv.isMuted ? "active" : ""}" data-action="conv-toggle-mute" data-conv-id="${safeConvId}">
            ${conv.isMuted ? ICONS.muted : ICONS.bell}
            <span>${conv.isMuted ? "Bật TB" : "Tắt TB"}</span>
          </button>
          <button class="info-act-pill ${conv.pinned ? "active" : ""}" data-action="conv-toggle-pin" data-conv-id="${safeConvId}">
            ${ICONS.pin}
            <span>${conv.pinned ? "Bỏ ghim" : "Ghim"}</span>
          </button>
          <button class="info-act-pill" data-action="toggle-inchat-search">
            ${ICONS.search}
            <span>Tìm tin</span>
          </button>
          ${
            conv.platform === "telegram"
              ? `<button class="info-act-pill ${conv.isArchived ? "active" : ""}" data-action="conv-toggle-archive" data-conv-id="${safeConvId}">${ICONS.archive}<span>${conv.isArchived ? "Bỏ lưu trữ" : "Lưu trữ"}</span></button>`
              : `<button class="info-act-pill" data-action="edit-tags">${ICONS.tag}<span>Gắn thẻ</span></button>`
          }
        </div>
      </div>

      <div class="info-tabs">
        ${tabs
          .map(
            (t) => `
              <button class="info-tab-btn ${activeTab === t.id ? "active" : ""}" data-action="set-info-tab" data-tab="${t.id}">
                <span>${t.label}</span>
                ${t.count > 0 ? `<span class="info-tab-count">${t.count > 99 ? "99+" : t.count}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>

      <div class="info-tab-body">${tabBody}</div>
    </div>
  `;
}
