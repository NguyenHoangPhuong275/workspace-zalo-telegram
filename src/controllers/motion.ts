interface ActiveAnimationCleanup {
  timer: number;
  rafId: number | null;
  onEnd: (ev: AnimationEvent) => void;
}

const activeAnimations = new WeakMap<HTMLElement, Map<string, ActiveAnimationCleanup>>();

let pendingStageEnter = false;
let pendingInfoDrawerEnter = false;
let pendingConvColumnEnter = false;
let pendingConvListSwitch = false;
const pendingMsgEnters = new Set<string>();

let railBadgesInitialized = false;
const prevSpaceBadges: Record<string, string> = {};

/**
 * Adds a transient CSS animation class without forcing a synchronous layout reflow.
 * Automatically cleans up on animationend or after fallbackMs.
 */
export function triggerTransientClass(
  el: HTMLElement | null,
  className: string,
  fallbackMs: number
) {
  if (!el) return;

  let map = activeAnimations.get(el);
  if (!map) {
    map = new Map();
    activeAnimations.set(el, map);
  }

  const prev = map.get(className);
  if (prev) {
    if (prev.rafId !== null) cancelAnimationFrame(prev.rafId);
    window.clearTimeout(prev.timer);
    el.removeEventListener("animationend", prev.onEnd);
    map.delete(className);
  }

  el.classList.remove(className);

  const cleanup = () => {
    const entry = map?.get(className);
    if (!entry) return;
    if (entry.rafId !== null) cancelAnimationFrame(entry.rafId);
    window.clearTimeout(entry.timer);
    el.removeEventListener("animationend", entry.onEnd);
    el.classList.remove(className);
    map?.delete(className);
  };

  const onEnd = (ev: AnimationEvent) => {
    if (ev.target === el) cleanup();
  };

  const entry: ActiveAnimationCleanup = {
    rafId: null,
    timer: window.setTimeout(cleanup, fallbackMs),
    onEnd,
  };
  map.set(className, entry);

  entry.rafId = requestAnimationFrame(() => {
    entry.rafId = null;
    if (map?.get(className) !== entry) return;
    el.addEventListener("animationend", onEnd);
    el.classList.add(className);
  });
}

export function markStageSwitch() {
  pendingStageEnter = true;
}

export function consumeStageSwitch(): boolean {
  if (!pendingStageEnter) return false;
  pendingStageEnter = false;
  return true;
}

export function markInfoDrawerEnter() {
  pendingInfoDrawerEnter = true;
}

export function consumeInfoDrawerEnter(): boolean {
  if (!pendingInfoDrawerEnter) return false;
  pendingInfoDrawerEnter = false;
  return true;
}

export function markConversationColumnEnter() {
  pendingConvColumnEnter = true;
}

export function consumeConversationColumnEnter(): boolean {
  if (!pendingConvColumnEnter) return false;
  pendingConvColumnEnter = false;
  return true;
}

export function markConversationListSwitch() {
  pendingConvListSwitch = true;
}

export function consumeConversationListSwitch(): boolean {
  if (!pendingConvListSwitch) return false;
  pendingConvListSwitch = false;
  return true;
}

export function markMessageEnter(msgId: string) {
  if (!msgId) return;
  if (pendingMsgEnters.size > 24) pendingMsgEnters.clear();
  pendingMsgEnters.add(msgId);
}

export function consumeMessageEnters(): string[] {
  if (pendingMsgEnters.size === 0) return [];
  const ids = Array.from(pendingMsgEnters);
  pendingMsgEnters.clear();
  return ids;
}

export function pulseChangedSpaceBadges(railEl: HTMLElement | null) {
  if (!railEl) return;
  const buttons = railEl.querySelectorAll<HTMLElement>(".space-btn[data-view]");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const view = btn.dataset.view || "";
    if (!view) continue;
    const badge = btn.querySelector<HTMLElement>(".space-badge");
    const nextVal = badge?.textContent?.trim() || "";
    const prevVal = prevSpaceBadges[view] || "";
    prevSpaceBadges[view] = nextVal;
    if (railBadgesInitialized && badge && nextVal && nextVal !== prevVal) {
      triggerTransientClass(badge, "badge-pulse", 420);
    }
  }
  if (buttons.length > 0) {
    railBadgesInitialized = true;
  }
}
