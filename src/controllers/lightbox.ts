import { openExternalUrl, telegramApi } from "../api";
import { renderLightboxHtml } from "../render/overlays";
import {
  conversationById,
  scheduleRender,
  showToast,
  state,
  syncRegionHtmlCache,
} from "../state";
import type { LightboxItem } from "../types";
import { isImageMedia } from "../utils";

let panRafId: number | null = null;
let hdLoadTimer: number | null = null;
let lbInteractionsBound = false;
let suppressScrimClickUntil = 0;

function clearHdLoadTimer() {
  if (hdLoadTimer !== null) {
    window.clearTimeout(hdLoadTimer);
    hdLoadTimer = null;
  }
}

function cancelPanRaf() {
  if (panRafId !== null) {
    cancelAnimationFrame(panRafId);
    panRafId = null;
  }
}

export function consumeLightboxDragSuppress(): boolean {
  if (suppressScrimClickUntil > 0 && Date.now() <= suppressScrimClickUntil) {
    suppressScrimClickUntil = 0;
    return true;
  }
  suppressScrimClickUntil = 0;
  return false;
}

export function applyLightboxTransformInPlace() {
  const lb = state.lightbox;
  const img = document.getElementById("lightbox-img") as HTMLImageElement | null;
  if (img) {
    img.style.transform = `translate3d(${lb.panX}px, ${lb.panY}px, 0) scale(${lb.zoom}) rotate(${lb.rotation}deg)`;
  }
  const zoomPill = document.querySelector<HTMLElement>(".lb-zoom-pill");
  if (zoomPill) zoomPill.textContent = `${Math.round(lb.zoom * 100)}%`;
  const stage = document.getElementById("lightbox-stage");
  if (stage) stage.classList.toggle("pannable", lb.zoom > 1);
}

function schedulePanTransform() {
  if (panRafId !== null) return;
  panRafId = requestAnimationFrame(() => {
    panRafId = null;
    applyLightboxTransformInPlace();
  });
}

export function syncLightboxImageDims() {
  const img = document.getElementById("lightbox-img") as HTMLImageElement | null;
  if (!img) return;
  const updateDims = () => {
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      state.lightbox.naturalWidth = img.naturalWidth;
      state.lightbox.naturalHeight = img.naturalHeight;
      const badge = document.querySelector<HTMLElement>(".lightbox-hd-badge");
      if (badge && !badge.classList.contains("loading")) {
        const isHd = badge.classList.contains("ready");
        badge.textContent = isHd
          ? `HD · ${img.naturalWidth}×${img.naturalHeight}`
          : `${img.naturalWidth}×${img.naturalHeight}`;
      }
    }
  };
  if (img.complete) updateDims();
  else img.addEventListener("load", updateDims, { once: true });
}

export function requestHdForCurrentLightboxItem() {
  clearHdLoadTimer();
  const lb = state.lightbox;
  if (!lb.open || lb.items.length === 0) return;
  const cur = lb.items[lb.index];
  if (!cur) return;
  const hasHd = Boolean(cur.fullUrl && cur.fullUrl !== cur.url) || cur.url.includes("/mhd_");
  if (cur.platform === "telegram" && cur.msgId && !cur.msgId.includes(".") && !hasHd) {
    lb.loadingHd = true;
    scheduleRender({ lightbox: true });
    const reqConvId = cur.convId;
    const reqMsgId = cur.msgId;
    hdLoadTimer = window.setTimeout(() => {
      hdLoadTimer = null;
      const active = state.lightbox.items[state.lightbox.index];
      if (state.lightbox.open && state.lightbox.loadingHd && active?.convId === reqConvId && active?.msgId === reqMsgId) {
        state.lightbox.loadingHd = false;
        scheduleRender({ lightbox: true });
      }
    }, 12000);
    telegramApi.fetchFullMedia(cur.accountId, cur.peerId, cur.msgId).catch(() => {
      clearHdLoadTimer();
      if (state.lightbox.open) {
        state.lightbox.loadingHd = false;
        scheduleRender({ lightbox: true });
      }
    });
  } else {
    lb.loadingHd = false;
  }
}

/**
 * Patches newly arrived HD media URL into the open lightbox in place without
 * destroying the scrim or losing the user's current zoom/pan/rotation.
 */
export function handleLightboxFullMediaReady(convId: string, msgId: string, fullMediaUrl: string) {
  const lb = state.lightbox;
  if (!lb.open) return;

  let hitCurrent = false;
  for (let i = 0; i < lb.items.length; i++) {
    if (lb.items[i].convId === convId && lb.items[i].msgId === msgId) {
      lb.items[i].fullUrl = fullMediaUrl;
      if (i === lb.index) hitCurrent = true;
    }
  }
  if (!hitCurrent) return;
  clearHdLoadTimer();

  const img = document.getElementById("lightbox-img") as HTMLImageElement | null;
  if (!img) {
    lb.loadingHd = false;
    scheduleRender({ lightbox: true });
    return;
  }

  const preloader = new Image();
  preloader.onload = () => {
    const cur = state.lightbox.items[state.lightbox.index];
    if (!state.lightbox.open || !cur || cur.convId !== convId || cur.msgId !== msgId) return;
    state.lightbox.loadingHd = false;
    state.lightbox.naturalWidth = preloader.naturalWidth || state.lightbox.naturalWidth;
    state.lightbox.naturalHeight = preloader.naturalHeight || state.lightbox.naturalHeight;

    const liveImg = document.getElementById("lightbox-img") as HTMLImageElement | null;
    if (liveImg) {
      liveImg.src = fullMediaUrl;
      const badge = document.querySelector<HTMLElement>(".lightbox-hd-badge");
      if (badge) {
        badge.classList.remove("loading");
        badge.classList.add("ready");
        const w = state.lightbox.naturalWidth;
        const h = state.lightbox.naturalHeight;
        badge.textContent = w > 0 && h > 0 ? `HD · ${w}×${h}` : "HD";
        syncRegionHtmlCache("lightbox", renderLightboxHtml());
      } else {
        scheduleRender({ lightbox: true });
      }
    } else {
      scheduleRender({ lightbox: true });
    }
  };
  preloader.onerror = () => {
    if (!state.lightbox.open) return;
    state.lightbox.loadingHd = false;
    scheduleRender({ lightbox: true });
  };
  preloader.src = fullMediaUrl;
}

export function openLightbox(url: string, convId?: string, msgId?: string) {
  // Blur any focused background input so keypresses while viewing media never leak to composer/search
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
  const hadCtx = Boolean(state.contextMenu);
  state.accountMenuOpen = false;
  state.soundMenuOpen = false;
  state.themeMenuOpen = false;
  state.contextMenu = null;

  const cid = convId || state.selectedConvId || "";
  const conv = cid ? conversationById(cid) : undefined;
  const items: LightboxItem[] = [];
  const seenMsg = new Set<string>();

  if (conv) {
    const combined = [
      ...(state.messagesByConv[conv.id] || []),
      ...(state.chatInfoByConv[conv.id]?.sharedMedia || []),
    ].sort((a, b) => a.timestamp - b.timestamp);

    for (let i = 0; i < combined.length; i++) {
      const m = combined[i];
      if (!m.mediaUrl || seenMsg.has(m.id)) continue;
      if (!isImageMedia(m) || (m.mediaType === "Sticker" && m.id !== msgId)) continue;
      seenMsg.add(m.id);
      items.push({
        convId: conv.id,
        msgId: m.id,
        url: m.mediaUrl,
        fullUrl: m.fullMediaUrl || "",
        senderName: m.isSelf ? "Bạn" : m.senderName || conv.title,
        caption: m.text || "",
        timestamp: m.timestamp,
        platform: conv.platform,
        accountId: conv.accountId,
        peerId: conv.peerId,
      });
    }
  }

  let idx = msgId ? items.findIndex((it) => it.msgId === msgId) : -1;
  if (idx === -1) idx = items.findIndex((it) => it.url === url || it.fullUrl === url);
  if (idx === -1) {
    items.push({
      convId: cid,
      msgId: msgId || "",
      url,
      fullUrl: "",
      senderName: conv?.title || "Ảnh",
      caption: "",
      timestamp: 0,
      platform: conv?.platform || "telegram",
      accountId: conv?.accountId || "",
      peerId: conv?.peerId || "",
    });
    idx = items.length - 1;
  }

  state.lightbox = {
    open: true,
    items,
    index: idx,
    zoom: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    loadingHd: false,
    naturalWidth: 0,
    naturalHeight: 0,
  };
  requestHdForCurrentLightboxItem();
  scheduleRender({ lightbox: true, header: hadHeaderMenus, contextMenu: hadCtx });
}

export function closeLightbox() {
  cancelPanRaf();
  clearHdLoadTimer();
  state.lightbox.open = false;
  state.lightbox.items = [];
  state.lightbox.zoom = 1;
  state.lightbox.rotation = 0;
  state.lightbox.panX = 0;
  state.lightbox.panY = 0;
  state.lightbox.loadingHd = false;
  scheduleRender({ lightbox: true });
}

export function navigateLightbox(delta: number) {
  const lb = state.lightbox;
  if (!lb.open || lb.items.length <= 1) return;
  const next = Math.max(0, Math.min(lb.items.length - 1, lb.index + delta));
  if (next === lb.index) return;
  cancelPanRaf();
  clearHdLoadTimer();
  lb.index = next;
  lb.zoom = 1;
  lb.rotation = 0;
  lb.panX = 0;
  lb.panY = 0;
  lb.naturalWidth = 0;
  lb.naturalHeight = 0;
  requestHdForCurrentLightboxItem();
  scheduleRender({ lightbox: true });
}

export function zoomLightbox(nextZoom: number) {
  const lb = state.lightbox;
  if (!lb.open) return;
  lb.zoom = Math.max(0.25, Math.min(4.5, Math.round(nextZoom * 100) / 100));
  if (lb.zoom <= 1) {
    lb.panX = 0;
    lb.panY = 0;
  }
  applyLightboxTransformInPlace();
}

export function resetLightboxView() {
  state.lightbox.rotation = 0;
  zoomLightbox(1);
}

export function rotateLightbox() {
  state.lightbox.rotation = (state.lightbox.rotation + 90) % 360;
  applyLightboxTransformInPlace();
}

export async function downloadCurrentLightboxImage() {
  const lb = state.lightbox;
  const cur = lb.items[lb.index];
  const src = cur ? cur.fullUrl || cur.url : "";
  if (!src) return;
  try {
    const resp = await fetch(src);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const mime = blob.type.toLowerCase();
    const ext = mime.includes("png")
      ? "png"
      : mime.includes("webp")
        ? "webp"
        : mime.includes("gif")
          ? "gif"
          : "jpg";
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = `photo_${cur.msgId || Date.now()}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    showToast("Đã lưu ảnh về máy.");
  } catch {
    openExternalUrl(src).catch(() => showToast("Không tải được ảnh."));
  }
}

/**
 * Binds wheel zoom, double-click zoom, and drag-to-pan scoped to #region-lightbox
 * so Chromium's compositor-threaded scrolling on #messages-scroll and #conv-list
 * is never blocked by a document-level non-passive wheel listener.
 */
export function bindLightboxInteractions() {
  if (lbInteractionsBound) return;
  const lbHost = document.getElementById("region-lightbox");
  if (!lbHost) return;
  lbInteractionsBound = true;

  lbHost.addEventListener(
    "wheel",
    (ev) => {
      if (!state.lightbox.open) return;
      ev.preventDefault();
      if (ev.deltaY === 0) return;
      const absY = Math.abs(ev.deltaY);
      const step = absY < 40 ? Math.max(0.06, absY * 0.008) : 0.25;
      const delta = ev.deltaY < 0 ? step : -step;
      zoomLightbox(state.lightbox.zoom + delta);
    },
    { passive: false }
  );

  lbHost.addEventListener("dblclick", (ev) => {
    if (!state.lightbox.open) return;
    const raw = ev.target as HTMLElement | null;
    if (raw?.id === "lightbox-img" || raw?.id === "lightbox-stage") {
      zoomLightbox(state.lightbox.zoom > 1.05 ? 1 : 2.2);
    }
  });

  lbHost.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || !state.lightbox.open || state.lightbox.zoom <= 1) return;
    const raw = ev.target as HTMLElement | null;
    if (raw?.id !== "lightbox-img" && raw?.id !== "lightbox-stage") return;
    ev.preventDefault();

    const dragStartX = ev.clientX;
    const dragStartY = ev.clientY;
    const startPanX = state.lightbox.panX;
    const startPanY = state.lightbox.panY;
    let dragged = false;
    const stage = document.getElementById("lightbox-stage");
    stage?.classList.add("dragging");

    const onMove = (moveEv: MouseEvent) => {
      if (!state.lightbox.open || state.lightbox.zoom <= 1) {
        cleanupDrag();
        return;
      }
      const dx = moveEv.clientX - dragStartX;
      const dy = moveEv.clientY - dragStartY;
      if (!dragged && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
        dragged = true;
      }
      state.lightbox.panX = startPanX + dx;
      state.lightbox.panY = startPanY + dy;
      schedulePanTransform();
    };

    const cleanupDrag = () => {
      if (dragged) {
        suppressScrimClickUntil = Date.now() + 300;
      }
      document.getElementById("lightbox-stage")?.classList.remove("dragging");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", cleanupDrag);
      window.removeEventListener("blur", cleanupDrag);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", cleanupDrag);
    window.addEventListener("blur", cleanupDrag);
  });
}

export async function handleLightboxAction(action: string, target: HTMLElement): Promise<boolean> {
  switch (action) {
    case "open-lightbox":
      if (target.dataset.url) {
        openLightbox(target.dataset.url, target.dataset.convId, target.dataset.msgId);
      }
      return true;
    case "close-lightbox":
      closeLightbox();
      return true;
    case "lb-prev":
      navigateLightbox(-1);
      return true;
    case "lb-next":
      navigateLightbox(1);
      return true;
    case "lb-zoom-in":
      zoomLightbox(state.lightbox.zoom + 0.35);
      return true;
    case "lb-zoom-out":
      zoomLightbox(state.lightbox.zoom - 0.35);
      return true;
    case "lb-zoom-reset":
      resetLightboxView();
      return true;
    case "lb-rotate":
      rotateLightbox();
      return true;
    case "lb-download":
      await downloadCurrentLightboxImage();
      return true;
    default:
      return false;
  }
}
