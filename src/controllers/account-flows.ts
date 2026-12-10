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
import { markConvColumnEnter } from "./motion";

export function openAddModal(platform: Platform = "zalo") {
  state.accountMenuOpen = false;
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  scheduleRender({ header: true, modal: true });
}

export async function cancelActiveModalFlow() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    try {
      const res = await bridgeCall<{ closeWebviewId?: string }>("auth_cancel", {
        flowId: state.modal.flow.flowId,
      });
      if (res?.closeWebviewId) {
        telegramApi.closeWebview(res.closeWebviewId).catch(() => {});
      }
    } catch {}
  }
}

export async function closeAddModal() {
  await cancelActiveModalFlow();
  state.modal.open = false;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.error = null;
  scheduleRender({ modal: true });
}

export async function startTelegramQr() {
  await cancelActiveModalFlow();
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
    if (state.modal.flow) state.modal.flow.flowId = res.flowId;
    await telegramApi.ensureWebview(res.accountId);
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

export async function startZaloQr() {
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
    if (state.modal.flow && !state.modal.flow.flowId) state.modal.flow.flowId = res.flowId;
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

export async function submitZaloCredentials() {
  state.modal.busy = true;
  state.modal.error = null;
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ account: PublicAccount }>("zalo_login_credentials", {
      label: state.modal.label,
      cookie: state.modal.zaloCookie,
      imei: state.modal.zaloImei,
    });
    if (res.account) upsertAccountLocal(res.account);
    state.modal.open = false;
    state.modal.zaloCookie = "";
    state.modal.zaloImei = "";
    scheduleRender({ header: true, modal: true });
    showToast(`Đã thêm tài khoản Zalo: ${res.account?.displayName || ""}`);
  } catch (err) {
    state.modal.error = String(err);
    scheduleRender({ modal: true });
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

export function setSidebarCollapsed(collapsed: boolean) {
  if (state.sidebarCollapsed === collapsed) return;
  if (!collapsed) markConvColumnEnter();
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
      openAddModal((target.dataset.platform as Platform) || "zalo");
      return true;
    case "close-modal":
      await closeAddModal();
      return true;
    case "set-modal-platform":
      await cancelActiveModalFlow();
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
    case "toggle-account-menu":
      state.accountMenuOpen = !state.accountMenuOpen;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      scheduleRender({ header: true });
      return true;
    case "toggle-sound-menu":
      state.soundMenuOpen = !state.soundMenuOpen;
      state.accountMenuOpen = false;
      state.themeMenuOpen = false;
      scheduleRender({ header: true });
      return true;
    case "toggle-theme-menu":
      state.themeMenuOpen = !state.themeMenuOpen;
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      scheduleRender({ header: true });
      return true;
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
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    case "set-rail-view":
      state.selectedAccountId = null;
      state.accountMenuOpen = false;
      state.convRenderLimit = 120;
      state.railView = (target.dataset.view as RailView) || "all";
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    case "select-account": {
      const id = target.dataset.accountId || null;
      state.selectedAccountId = state.selectedAccountId === id ? null : id;
      state.accountMenuOpen = false;
      state.convRenderLimit = 120;
      scheduleRender({ header: true, convHeader: true, convList: true });
      return true;
    }
    case "sync-or-reconnect": {
      ev.stopPropagation();
      const accountId = target.dataset.accountId;
      if (!accountId) return true;
      const acc = accountById(accountId);
      if (acc?.mode === "webview") {
        telegramApi.syncAccount(accountId).catch(() => {});
        showToast(`Đang đồng bộ hội thoại ${acc.label}...`);
        return true;
      }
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
        showToast(`Thất bại: ${String(err)}`);
      }
      return true;
    }
    case "remove-account": {
      ev.stopPropagation();
      const accountId = target.dataset.accountId;
      if (!accountId) return true;
      try {
        await bridgeCall("account_remove", { accountId });
        showToast("Đã gỡ tài khoản.");
      } catch (err) {
        showToast(`Không thể gỡ tài khoản: ${String(err)}`);
      }
      return true;
    }
    default:
      return false;
  }
}
