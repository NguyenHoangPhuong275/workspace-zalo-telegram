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
