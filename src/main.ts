import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { handleBridgeEvent } from "./controllers/bridge";
import { loadInitialState } from "./controllers/conversations";
import { runE2eActionIfRequested } from "./controllers/e2e";
import { bindEvents } from "./controllers/events";
import { flushRender, mountAppShell } from "./controllers/renderer";
import { ALL_REGIONS, applyAppTheme, setRenderFlusher, state } from "./state";
import type { BridgePushEvent } from "./types";

async function bootstrapApp() {
  applyAppTheme(state.theme);
  setRenderFlusher(flushRender);
  mountAppShell();
  flushRender(ALL_REGIONS);
  bindEvents();

  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgeEvent(ev.payload);
  });
  await loadInitialState();
  await runE2eActionIfRequested();
}

bootstrapApp();
