export type SoundTheme = "glass" | "crisp" | "minimal";

export type SoundKind =
  | "incoming_active"
  | "incoming_tg"
  | "incoming_zalo"
  | "send"
  | "reaction_add"
  | "reaction_remove"
  | "click"
  | "media"
  | "alert";

export interface SoundSettings {
  enabled: boolean;
  volume: number; // 0..1
  theme: SoundTheme;
  playIncoming: boolean;
  playInteractions: boolean;
}

const STORAGE_KEY = "ztchat_sound_v1";
const LEGACY_STORAGE_KEY = "zt_sound_settings_v1";

const DEFAULT_SETTINGS: SoundSettings = {
  enabled: true,
  volume: 0.65,
  theme: "glass",
  playIncoming: true,
  playInteractions: true,
};

function loadSettings(): SoundSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const p = JSON.parse(raw);
    return {
      enabled: p.enabled !== undefined ? Boolean(p.enabled) : true,
      volume: typeof p.volume === "number" ? Math.max(0, Math.min(1, p.volume)) : 0.65,
      theme: p.theme === "crisp" || p.theme === "minimal" ? p.theme : "glass",
      playIncoming: p.playIncoming !== undefined ? Boolean(p.playIncoming) : true,
      playInteractions: p.playInteractions !== undefined ? Boolean(p.playInteractions) : true,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

class SoundEngine {
  private ctx: AudioContext | null = null;
  private settings: SoundSettings = loadSettings();
  private lastIncomingAt = 0;

  getSettings(): SoundSettings {
    return { ...this.settings };
  }

  updateSettings(patch: Partial<SoundSettings>): SoundSettings {
    this.settings = { ...this.settings, ...patch };
    if (typeof this.settings.volume === "number") {
      this.settings.volume = Math.max(0, Math.min(1, this.settings.volume));
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {}
    return this.getSettings();
  }

  unlock() {
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx) {
      this.ctx = new Ctor();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private tone(
    ctx: AudioContext,
    startOffset: number,
    freqStart: number,
    freqEnd: number,
    duration: number,
    gainPeak: number,
    wave: OscillatorType = "sine",
    lpFreq = 4200
  ) {
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = wave;
    osc.frequency.setValueAtTime(freqStart, now);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + duration * 0.85);
    }

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(lpFreq, now);
    filter.Q.setValueAtTime(0.8, now);

    const vol = Math.max(0.0001, gainPeak * this.settings.volume);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + Math.min(0.012, duration * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);

    osc.onended = () => {
      osc.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  play(kind: SoundKind, forcePreview = false) {
    if (!forcePreview) {
      if (!this.settings.enabled || this.settings.volume <= 0.01) return;
      const isIncoming =
        kind === "incoming_active" || kind === "incoming_tg" || kind === "incoming_zalo";
      if (isIncoming && !this.settings.playIncoming) return;
      if (!isIncoming && kind !== "alert" && !this.settings.playInteractions) return;
      if (isIncoming) {
        const nowMs = Date.now();
        if (nowMs - this.lastIncomingAt < 220) return;
        this.lastIncomingAt = nowMs;
      }
    }

    const ctx = this.ensureContext();
    if (!ctx) return;
    if (!forcePreview && ctx.state === "suspended" && (kind === "incoming_active" || kind === "incoming_tg" || kind === "incoming_zalo")) {
      return;
    }

    const theme = this.settings.theme;
    const pitchMul = theme === "crisp" ? 1.12 : theme === "minimal" ? 0.88 : 1.0;
    const gainMul = theme === "minimal" ? 0.62 : 1.0;

    switch (kind) {
      case "incoming_active": {
        // Warm soft droplet pop (non-intrusive for currently open chat)
        this.tone(ctx, 0, 520 * pitchMul, 660 * pitchMul, 0.11, 0.14 * gainMul, "sine", 2600);
        this.tone(ctx, 0.015, 1040 * pitchMul, 1180 * pitchMul, 0.08, 0.05 * gainMul, "triangle", 3200);
        break;
      }
      case "incoming_tg": {
        // Signature crystalline 2-note Telegram Glass chime (E5 -> B5)
        this.tone(ctx, 0, 659.25 * pitchMul, 659.25 * pitchMul, 0.18, 0.18 * gainMul, "sine", 3600);
        this.tone(ctx, 0, 1318.5 * pitchMul, 1318.5 * pitchMul, 0.12, 0.045 * gainMul, "triangle", 4000);
        this.tone(ctx, 0.085, 987.77 * pitchMul, 987.77 * pitchMul, 0.24, 0.16 * gainMul, "sine", 3800);
        this.tone(ctx, 0.085, 1975.5 * pitchMul, 1975.5 * pitchMul, 0.16, 0.035 * gainMul, "sine", 4200);
        break;
      }
      case "incoming_zalo": {
        // Distinct bright 2-note Zalo-style chime (G5 -> C6)
        this.tone(ctx, 0, 783.99 * pitchMul, 783.99 * pitchMul, 0.15, 0.18 * gainMul, "triangle", 3800);
        this.tone(ctx, 0.075, 1046.5 * pitchMul, 1046.5 * pitchMul, 0.22, 0.18 * gainMul, "sine", 4200);
        this.tone(ctx, 0.075, 2093 * pitchMul, 2093 * pitchMul, 0.12, 0.03 * gainMul, "sine", 4500);
        break;
      }
      case "send": {
        // Crisp upward air-pop like Telegram/Zalo sent swoosh
        this.tone(ctx, 0, 340 * pitchMul, 620 * pitchMul, 0.085, 0.11 * gainMul, "sine", 2400);
        this.tone(ctx, 0.02, 720 * pitchMul, 920 * pitchMul, 0.055, 0.04 * gainMul, "triangle", 3000);
        break;
      }
      case "reaction_add": {
        // Playful upward bubble pop
        this.tone(ctx, 0, 440 * pitchMul, 880 * pitchMul, 0.09, 0.12 * gainMul, "sine", 3200);
        this.tone(ctx, 0.045, 980 * pitchMul, 1240 * pitchMul, 0.075, 0.06 * gainMul, "sine", 3600);
        break;
      }
      case "reaction_remove": {
        // Gentle soft downward tap
        this.tone(ctx, 0, 620 * pitchMul, 360 * pitchMul, 0.08, 0.08 * gainMul, "sine", 2200);
        break;
      }
      case "click": {
        // Subtle tactile UI click for bot inline/reply buttons
        this.tone(ctx, 0, 780 * pitchMul, 520 * pitchMul, 0.045, 0.08 * gainMul, "triangle", 2600);
        break;
      }
      case "media": {
        // Light airy chord for stickers/GIFs/files
        this.tone(ctx, 0, 587.33 * pitchMul, 740 * pitchMul, 0.12, 0.1 * gainMul, "sine", 3200);
        this.tone(ctx, 0.04, 880 * pitchMul, 1174.66 * pitchMul, 0.14, 0.07 * gainMul, "sine", 3600);
        break;
      }
      case "alert": {
        // Warm double notification pulse for bot alerts / errors
        this.tone(ctx, 0, 523.25 * pitchMul, 493.88 * pitchMul, 0.14, 0.15 * gainMul, "triangle", 2600);
        this.tone(ctx, 0.13, 659.25 * pitchMul, 659.25 * pitchMul, 0.18, 0.13 * gainMul, "sine", 2800);
        break;
      }
    }
  }
}

export const soundEngine = new SoundEngine();
