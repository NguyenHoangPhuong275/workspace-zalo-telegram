import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { handleBridgePush } from "./controllers/bridge-events";
import { loadInitialState } from "./controllers/conv-actions";
import { runE2eActionIfRequested } from "./controllers/e2e-hooks";
import { bindEvents } from "./controllers/events";
import { flushRender, mountAppShell } from "./controllers/render-pipeline";
import { ALL_REGIONS, applyAppTheme, setRenderFlusher, state } from "./state";
import type { BridgePushEvent } from "./types";

async function boot() {
  applyAppTheme(state.theme);
  setRenderFlusher(flushRender);
  mountAppShell();
  flushRender(ALL_REGIONS);
  bindEvents();

  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgePush(ev.payload);
  });
  await loadInitialState();
  await runE2eActionIfRequested();
}

boot();
