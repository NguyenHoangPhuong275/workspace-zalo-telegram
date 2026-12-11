import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { desktopApi, type DesktopSettings } from "./api";
import { handleBridgeEvent } from "./controllers/bridge";
import { loadInitialState, selectConversation } from "./controllers/conversations";
import { runE2eActionIfRequested } from "./controllers/e2e";
import { bindEvents } from "./controllers/events";
import {
  flushRender,
  mountAppShell,
  resumeDomFromBackground,
  suspendDomForBackground,
} from "./controllers/renderer";
import { ALL_REGIONS, applyAppTheme, scheduleRender, setRenderFlusher, state } from "./state";
import type { BridgePushEvent } from "./types";

async function bootstrapApp() {
  applyAppTheme(state.theme);
  setRenderFlusher(flushRender);
  mountAppShell();
  flushRender(ALL_REGIONS);
  bindEvents();

  desktopApi
    .getSettings()
    .then((cfg) => {
      state.closeToTray = cfg.closeToTray;
      state.desktopNotifications = cfg.desktopNotifications;
      scheduleRender({ header: true });
    })
    .catch(() => {});

  desktopApi
    .windowIsMaximized()
    .then((max) => {
      if (state.isMaximized !== max) {
        state.isMaximized = max;
        scheduleRender({ header: true });
      }
    })
    .catch(() => {});

  await listen<boolean>("window:maximized", (ev) => {
    const next = Boolean(ev.payload);
    if (state.isMaximized !== next) {
      state.isMaximized = next;
      scheduleRender({ header: true });
    }
  });

  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgeEvent(ev.payload);
  });
  await listen<{ background: boolean; trayHidden: boolean }>("app:background-mode", (ev) => {
    if (ev.payload?.background) {
      suspendDomForBackground(Boolean(ev.payload.trayHidden));
    } else {
      resumeDomFromBackground();
    }
  });
  await listen<DesktopSettings>("desktop-settings-updated", (ev) => {
    if (ev.payload) {
      state.closeToTray = ev.payload.closeToTray;
      state.desktopNotifications = ev.payload.desktopNotifications;
      scheduleRender({ header: true });
    }
  });
  await listen<string>("toast:open-conversation", (ev) => {
    if (ev.payload) {
      void selectConversation(ev.payload);
    }
  });

  await loadInitialState();
  await runE2eActionIfRequested();
}

bootstrapApp();
