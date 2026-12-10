import { invoke } from "@tauri-apps/api/core";

export async function bridgeCall<T = unknown>(
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  return await invoke<T>("bridge_call", { method, params });
}

export const telegramApi = {
  ensureWebview: (accountId: string) => invoke<void>("ensure_account_webview", { accountId }),
  closeWebview: (accountId: string) => invoke<void>("close_account_webview", { accountId }),
  syncAccount: (accountId: string) => invoke<void>("telegram_sync_account", { accountId }),
  fetchHistory: (accountId: string, peerId: string, limit = 50) =>
    invoke<void>("telegram_fetch_history", { accountId, peerId, limit }),
  markRead: (accountId: string, peerId: string) =>
    invoke<void>("telegram_mark_read", { accountId, peerId }),
  sendMessage: (params: {
    accountId: string;
    peerId: string;
    text: string;
    replyToId: string | null;
    mediaKey: string | null;
    filename: string | null;
    mimeType: string | null;
  }) => invoke<void>("telegram_send_message", params),
  sendReaction: (params: {
    accountId: string;
    peerId: string;
    messageId: string;
    emoji: string;
    remove: boolean;
  }) => invoke<void>("telegram_send_reaction", params),
  loadLibrary: (accountId: string) => invoke<void>("telegram_load_library", { accountId }),
  loadStickerSet: (accountId: string, setId: string, accessHash: string) =>
    invoke<void>("telegram_load_sticker_set", { accountId, setId, accessHash }),
  searchChats: (accountId: string, query: string) =>
    invoke<void>("telegram_search_chats", { accountId, query }),
  searchGifs: (accountId: string, query: string) =>
    invoke<void>("telegram_search_gifs", { accountId, query }),
  sendSticker: (accountId: string, peerId: string, stickerId: string, replyToId: string | null) =>
    invoke<void>("telegram_send_sticker", { accountId, peerId, stickerId, replyToId }),
  sendGif: (accountId: string, peerId: string, gifId: string, replyToId: string | null) =>
    invoke<void>("telegram_send_gif", { accountId, peerId, gifId, replyToId }),
  clickInlineButton: (params: {
    accountId: string;
    peerId: string;
    messageId: string;
    buttonType: string;
    dataOrUrl?: string;
  }) => invoke<void>("telegram_click_inline_button", params),
  openBotMenuWebView: (accountId: string, peerId: string, url: string) =>
    invoke<void>("telegram_open_bot_menu_webview", { accountId, peerId, url }),
  startBot: (accountId: string, peerId: string, startParam?: string) =>
    invoke<void>("telegram_start_bot", { accountId, peerId, startParam: startParam || "" }),
  fetchBotInfo: (accountId: string, peerId: string) =>
    invoke<void>("telegram_fetch_bot_info", { accountId, peerId }),
  resolveUsername: (accountId: string, username: string, startParam?: string) =>
    invoke<void>("telegram_resolve_username", {
      accountId,
      username,
      startParam: startParam || "",
    }),
  action: (accountId: string, method: string, args: unknown[] = []) =>
    invoke<void>("telegram_action", { accountId, method, args }),
  fetchOlderHistory: (accountId: string, peerId: string, offsetId: string, limit = 40) =>
    invoke<void>("telegram_action", { accountId, method: "fetchOlderHistory", args: [peerId, offsetId, limit] }),
  editMessage: (accountId: string, peerId: string, messageId: string, newText: string) =>
    invoke<void>("telegram_action", { accountId, method: "editMessage", args: [peerId, messageId, newText] }),
  deleteMessages: (accountId: string, peerId: string, messageIds: string[], deleteForAll: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "deleteMessages", args: [peerId, messageIds, deleteForAll] }),
  forwardMessages: (accountId: string, fromPeerId: string, toPeerId: string, messageIds: string[]) =>
    invoke<void>("telegram_action", { accountId, method: "forwardMessages", args: [fromPeerId, toPeerId, messageIds] }),
  pinMessage: (accountId: string, peerId: string, messageId: string, isUnpin: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "pinMessage", args: [peerId, messageId, isUnpin] }),
  fetchPinnedMessages: (accountId: string, peerId: string) =>
    invoke<void>("telegram_action", { accountId, method: "fetchPinnedMessages", args: [peerId] }),
  toggleChatPinned: (accountId: string, peerId: string, pinned: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "toggleChatPinned", args: [peerId, pinned] }),
  setChatMuted: (accountId: string, peerId: string, mute: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "setChatMuted", args: [peerId, mute] }),
  toggleChatArchived: (accountId: string, peerId: string, archived: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "toggleChatArchived", args: [peerId, archived] }),
  markChatUnread: (accountId: string, peerId: string, unread: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "markChatUnread", args: [peerId, unread] }),
  searchMessagesInChat: (accountId: string, peerId: string, query: string, filterType = "text") =>
    invoke<void>("telegram_action", { accountId, method: "searchMessagesInChat", args: [peerId, query, filterType] }),
  fetchChatInfo: (accountId: string, peerId: string) =>
    invoke<void>("telegram_action", { accountId, method: "fetchChatInfo", args: [peerId] }),
  fetchChatFolders: (accountId: string) =>
    invoke<void>("telegram_action", { accountId, method: "fetchChatFolders", args: [] }),
  sendTyping: (accountId: string, peerId: string) =>
    invoke<void>("telegram_action", { accountId, method: "sendTyping", args: [peerId] }),
  setOnline: (accountId: string, isOnline: boolean) =>
    invoke<void>("telegram_action", { accountId, method: "setOnline", args: [isOnline] }),
  fetchFullMedia: (accountId: string, peerId: string, msgId: string) =>
    invoke<void>("telegram_action", { accountId, method: "fetchFullMedia", args: [peerId, msgId] }),
};

export async function stageUploadFile(filename: string, bytes: number[]) {
  return await invoke<{ mediaKey: string; filePath: string; previewUrl: string }>(
    "stage_upload_file",
    { filename, bytes }
  );
}

export function openExternalUrl(url: string) {
  return invoke<void>("open_external_url", { url });
}

export function getE2eAction() {
  return invoke<string | null>("get_e2e_action");
}
