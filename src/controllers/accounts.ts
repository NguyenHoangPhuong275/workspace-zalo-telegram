import { bridgeCall, telegramApi } from "../api";
import { soundEngine, type SoundKind, type SoundTheme } from "../sound";
import {
  accountById,
  applyAppTheme,
  scheduleRender,
  showToast,
  state,
  upsertAccountLocal,
} from "../state";
import type { AppTheme, Platform, PublicAccount, RailView } from "../types";
import { cleanErrorMessage, isBenignError } from "../utils";
import { markConversationColumnEnter, markConversationListSwitch } from "./motion";

const busyAccountActions = new Set<string>();

function resetInvalidFolderForCurrentView() {
  if (!state.selectedFolderKey.startsWith("folder:")) return;
  const parts = state.selectedFolderKey.split(":");
  const fAccId = parts[1] || "";
  if (
    state.railView === "zalo" ||
    (state.selectedAccountId && state.selectedAccountId !== fAccId) ||
    !accountById(fAccId)
  ) {
    state.selectedFolderKey = "all";
  }
}

export function openAddAccountModal(platform: Platform = "zalo") {
  const hadCtx = Boolean(state.contextMenu);
  state.accountMenuOpen = false;
  state.soundMenuOpen = false;
  state.themeMenuOpen = false;
  state.contextMenu = null;
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  scheduleRender({ header: true, modal: true, contextMenu: hadCtx });
}

export async function cancelAccountModalFlow() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    const flowId = state.modal.flow.flowId;
    try {
      const res = await bridgeCall<{ closeWebviewId?: string }>("auth_cancel", {
        flowId,
      });
      if (res?.closeWebviewId) {
        telegramApi.closeWebview(res.closeWebviewId).catch(() => {});
      }
    } catch {}
  }
}

export async function closeAddAccountModal() {
  await cancelAccountModalFlow();
  state.modal.open = false;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.error = null;
  scheduleRender({ modal: true });
}

export async function startTelegramQr() {
  if (state.modal.busy) return;
  await cancelAccountModalFlow();
  if (!state.modal.open) return;
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "telegram",
    state: "starting",
    message: "Đang yêu cầu mã QR từ máy chủ Telegram...",
  };
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ flowId: string; accountId: string }>("telegram_start_qr", {
      label: state.modal.label,
    });
    if (!state.modal.open) {
      bridgeCall("auth_cancel", { flowId: res.flowId }).catch(() => {});
      return;
    }
    if (state.modal.flow) state.modal.flow.flowId = res.flowId;
    await telegramApi.ensureWebview(res.accountId);
  } catch (err) {
    if (state.modal.open && !isBenignError(err)) {
      state.modal.error = cleanErrorMessage(err, "Không tạo được mã QR Telegram.");
      state.modal.flow = null;
    }
  } finally {
    state.modal.busy = false;
    if (state.modal.open) scheduleRender({ modal: true });
  }
}

export async function startZaloQr() {
  if (state.modal.busy) return;
  await cancelAccountModalFlow();
  if (!state.modal.open) return;
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "zalo",
    state: "starting",
    message: "Đang yêu cầu mã QR từ Zalo...",
  };
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ flowId: string }>("zalo_start_qr", { label: state.modal.label });
    if (!state.modal.open) {
      bridgeCall("auth_cancel", { flowId: res.flowId }).catch(() => {});
      return;
    }
    if (state.modal.flow && !state.modal.flow.flowId) state.modal.flow.flowId = res.flowId;
  } catch (err) {
    if (state.modal.open && !isBenignError(err)) {
      state.modal.error = cleanErrorMessage(err, "Không tạo được mã QR Zalo.");
      state.modal.flow = null;
    }
  } finally {
    state.modal.busy = false;
    if (state.modal.open) scheduleRender({ modal: true });
  }
}

export async function submitZaloCredentials() {
  if (state.modal.busy) return;
  const cookie = state.modal.zaloCookie.trim();
  const imei = state.modal.zaloImei.trim();
  if (!cookie || !imei) {
    state.modal.error = "Vui lòng nhập đầy đủ Cookie JSON và IMEI.";
    scheduleRender({ modal: true });
    return;
  }
  state.modal.busy = true;
  state.modal.error = null;
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ account: PublicAccount }>("zalo_login_credentials", {
      label: state.modal.label,
      cookie,
      imei,
    });
    if (res.account) upsertAccountLocal(res.account);
    state.modal.open = false;
    state.modal.zaloCookie = "";
    state.modal.zaloImei = "";
    scheduleRender({ header: true, modal: true });
    showToast(`Đã thêm tài khoản Zalo: ${res.account?.displayName || ""}`);
  } catch (err) {
    if (state.modal.open && !isBenignError(err)) {
      state.modal.error = cleanErrorMessage(err, "Không kết nối được tài khoản Zalo.");
    }
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

export function setSidebarCollapsed(collapsed: boolean) {
  if (state.sidebarCollapsed === collapsed) return;
  if (!collapsed) markConversationColumnEnter();
  state.sidebarCollapsed = collapsed;
  scheduleRender({ header: true });
}

export async function handleAccountAction(
  action: string,
  target: HTMLElement,
  ev: MouseEvent
): Promise<boolean> {
  switch (action) {
    case "open-add":
      openAddAccountModal((target.dataset.platform as Platform) || "zalo");
      return true;
    case "close-modal":
      await closeAddAccountModal();
      return true;
    case "set-modal-platform":
      await cancelAccountModalFlow();
      state.modal.platform = target.dataset.platform as Platform;
      state.modal.flow = null;
      state.modal.error = null;
      scheduleRender({ modal: true });
      return true;
    case "set-zalo-method":
      state.modal.zaloMethod = target.dataset.method as "qr" | "credentials";
      state.modal.error = null;
      scheduleRender({ modal: true });
      return true;
    case "tg-start-qr":
      await startTelegramQr();
      return true;
    case "zalo-start-qr":
      await startZaloQr();
      return true;
    case "zalo-submit-creds":
      await submitZaloCredentials();
      return true;
    case "toggle-account-menu": {
      const hadCtx = Boolean(state.contextMenu);
      state.contextMenu = null;
      state.accountMenuOpen = !state.accountMenuOpen;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      scheduleRender({ header: true, contextMenu: hadCtx });
      return true;
    }
    case "toggle-sound-menu": {
      const hadCtx = Boolean(state.contextMenu);
      state.contextMenu = null;
      state.soundMenuOpen = !state.soundMenuOpen;
      state.accountMenuOpen = false;
      state.themeMenuOpen = false;
      scheduleRender({ header: true, contextMenu: hadCtx });
      return true;
    }
    case "toggle-theme-menu": {
      const hadCtx = Boolean(state.contextMenu);
      state.contextMenu = null;
      state.themeMenuOpen = !state.themeMenuOpen;
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      scheduleRender({ header: true, contextMenu: hadCtx });
      return true;
    }
    case "set-theme": {
      const nextTheme = (target.dataset.theme as AppTheme) || "obsidian";
      applyAppTheme(nextTheme, true, true);
      state.themeMenuOpen = false;
      soundEngine.play("click");
      scheduleRender({ header: true });
      return true;
    }
    case "toggle-sidebar":
      setSidebarCollapsed(!state.sidebarCollapsed);
      soundEngine.play("click");
      return true;
    case "sound-toggle-enabled": {
      const cur = soundEngine.getSettings();
      const next = soundEngine.updateSettings({ enabled: !cur.enabled });
      if (next.enabled) soundEngine.play("click", true);
      scheduleRender({ header: true });
      return true;
    }
    case "sound-set-theme": {
      const theme = (target.dataset.theme as SoundTheme) || "glass";
      soundEngine.updateSettings({ theme, enabled: true });
      soundEngine.play("incoming_tg", true);
      scheduleRender({ header: true });
      return true;
    }
    case "sound-toggle-incoming": {
      const cur = soundEngine.getSettings();
      soundEngine.updateSettings({ playIncoming: !cur.playIncoming });
      scheduleRender({ header: true });
      return true;
    }
    case "sound-toggle-interactions": {
      const cur = soundEngine.getSettings();
      soundEngine.updateSettings({ playInteractions: !cur.playInteractions });
      scheduleRender({ header: true });
      return true;
    }
    case "sound-preview": {
      const kind = (target.dataset.kind as SoundKind) || "incoming_tg";
      soundEngine.play(kind, true);
      return true;
    }
    case "select-all-accounts":
      state.selectedAccountId = null;
      state.accountMenuOpen = false;
      state.convRenderLimit = 120;
      resetInvalidFolderForCurrentView();
      markConversationListSwitch();
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    case "set-rail-view": {
      const nextView = (target.dataset.view as RailView) || "all";
      const changed = state.selectedAccountId !== null || state.railView !== nextView;
      state.selectedAccountId = null;
      state.accountMenuOpen = false;
      state.convRenderLimit = 120;
      state.railView = nextView;
      if (state.railView === "zalo") {
        state.remoteSearchResults = [];
        state.remoteSearchLoading = false;
      }
      resetInvalidFolderForCurrentView();
      if (changed) markConversationListSwitch();
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    }
    case "select-account": {
      const id = target.dataset.accountId || null;
      state.selectedAccountId = state.selectedAccountId === id ? null : id;
      state.accountMenuOpen = false;
      state.convRenderLimit = 120;
      resetInvalidFolderForCurrentView();
      markConversationListSwitch();
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    }
    case "sync-or-reconnect": {
      ev.stopPropagation();
      const accountId = target.dataset.accountId;
      if (!accountId) return true;
      const opKey = `sync:${accountId}`;
      if (busyAccountActions.has(opKey)) return true;
      const acc = accountById(accountId);
      if (acc?.mode === "webview") {
        busyAccountActions.add(opKey);
        window.setTimeout(() => busyAccountActions.delete(opKey), 2500);
        telegramApi.syncAccount(accountId).catch(() => {});
        showToast(`Đang đồng bộ hội thoại ${acc.label}...`);
        return true;
      }
      busyAccountActions.add(opKey);
      try {
        if (acc?.status === "online") {
          showToast(`Đang đồng bộ ${acc.label}...`);
          await bridgeCall("account_sync", { accountId });
          showToast(`Đã đồng bộ ${acc.label}.`);
        } else {
          showToast(`Đang kết nối lại ${acc?.label || accountId}...`);
          await bridgeCall("account_reconnect", { accountId });
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        busyAccountActions.delete(opKey);
      }
      return true;
    }
    case "remove-account": {
      ev.stopPropagation();
      const accountId = target.dataset.accountId;
      if (!accountId) return true;
      const opKey = `remove:${accountId}`;
      if (busyAccountActions.has(opKey)) return true;
      busyAccountActions.add(opKey);
      try {
        await bridgeCall("account_remove", { accountId });
        showToast("Đã gỡ tài khoản.");
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Không thể gỡ tài khoản: ${cleanErrorMessage(err)}`);
        }
      } finally {
        busyAccountActions.delete(opKey);
      }
      return true;
    }
    default:
      return false;
  }
}
