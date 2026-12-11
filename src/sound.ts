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
  volume: 0.45,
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
      volume: typeof p.volume === "number" ? Math.max(0, Math.min(1, p.volume)) : 0.45,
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
  private masterSink: AudioNode | null = null;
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

  private ensureContext(): { ctx: AudioContext; sink: AudioNode } | null {
    if (typeof window === "undefined") return null;
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx) {
      const ctx = new Ctor();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-18, ctx.currentTime);
      compressor.knee.setValueAtTime(14, ctx.currentTime);
      compressor.ratio.setValueAtTime(3.2, ctx.currentTime);
      compressor.attack.setValueAtTime(0.012, ctx.currentTime);
      compressor.release.setValueAtTime(0.16, ctx.currentTime);

      // Gentle master warmth filter prevents shrill overtones > 1.15 kHz on laptop speakers
      const warmMasterFilter = ctx.createBiquadFilter();
      warmMasterFilter.type = "lowpass";
      warmMasterFilter.frequency.setValueAtTime(1150, ctx.currentTime);
      warmMasterFilter.Q.setValueAtTime(0.45, ctx.currentTime);

      compressor.connect(warmMasterFilter);
      warmMasterFilter.connect(ctx.destination);

      this.ctx = ctx;
      this.masterSink = compressor;
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.masterSink ? { ctx: this.ctx, sink: this.masterSink } : null;
  }

  private tone(
    ctx: AudioContext,
    sink: AudioNode,
    startOffset: number,
    freqStart: number,
    freqEnd: number,
    duration: number,
    gainPeak: number,
    lpFreq = 920
  ) {
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(freqStart, now);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(50, freqEnd), now + duration * 0.85);
    }

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(lpFreq, now);
    filter.Q.setValueAtTime(0.55, now);

    const vol = Math.max(0.0001, gainPeak * this.settings.volume);
    const attack = Math.min(0.022, Math.max(0.01, duration * 0.24));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(sink);

    osc.onended = () => {
      osc.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
    osc.start(now);
    osc.stop(now + duration + 0.025);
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
        if (nowMs - this.lastIncomingAt < 240) return;
        this.lastIncomingAt = nowMs;
      }
    }

    const audio = this.ensureContext();
    if (!audio) return;
    const { ctx, sink } = audio;
    if (
      !forcePreview &&
      ctx.state === "suspended" &&
      (kind === "incoming_active" || kind === "incoming_tg" || kind === "incoming_zalo")
    ) {
      return;
    }

    const theme = this.settings.theme;
    const pitchMul = theme === "crisp" ? 1.05 : theme === "minimal" ? 0.86 : 1.0;
    const gainMul = theme === "minimal" ? 0.6 : theme === "crisp" ? 0.92 : 1.0;

    switch (kind) {
      case "incoming_active": {
        // Muted soft felt droplet for active open thread
        this.tone(ctx, sink, 0, 320 * pitchMul, 400 * pitchMul, 0.095, 0.065 * gainMul, 820);
        break;
      }
      case "incoming_tg": {
        // Velvety warm two-note marimba (G4 -> C5) with subtle sub-octave body
        this.tone(ctx, sink, 0, 392.0 * pitchMul, 392.0 * pitchMul, 0.14, 0.08 * gainMul, 940);
        this.tone(ctx, sink, 0, 196.0 * pitchMul, 196.0 * pitchMul, 0.11, 0.022 * gainMul, 600);
        this.tone(ctx, sink, 0.08, 523.25 * pitchMul, 523.25 * pitchMul, 0.19, 0.075 * gainMul, 980);
        break;
      }
      case "incoming_zalo": {
        // Warm rounded two-note chime (A4 -> D5) free of high-frequency glare
        this.tone(ctx, sink, 0, 440.0 * pitchMul, 440.0 * pitchMul, 0.13, 0.075 * gainMul, 980);
        this.tone(ctx, sink, 0, 220.0 * pitchMul, 220.0 * pitchMul, 0.1, 0.02 * gainMul, 620);
        this.tone(ctx, sink, 0.075, 587.33 * pitchMul, 587.33 * pitchMul, 0.18, 0.07 * gainMul, 1040);
        break;
      }
      case "send": {
        // Soft low air-thump on send
        this.tone(ctx, sink, 0, 215 * pitchMul, 305 * pitchMul, 0.07, 0.045 * gainMul, 680);
        break;
      }
      case "reaction_add": {
        // Gentle muted bubble upward tap
        this.tone(ctx, sink, 0, 320 * pitchMul, 440 * pitchMul, 0.085, 0.045 * gainMul, 760);
        break;
      }
      case "reaction_remove": {
        // Quiet downward tap
        this.tone(ctx, sink, 0, 350 * pitchMul, 240 * pitchMul, 0.065, 0.032 * gainMul, 640);
        break;
      }
      case "click": {
        // Ultra-subtle matte click for UI & bot buttons
        this.tone(ctx, sink, 0, 285 * pitchMul, 200 * pitchMul, 0.038, 0.028 * gainMul, 580);
        break;
      }
      case "media": {
        // Warm soft dyad for stickers/GIFs/files
        this.tone(ctx, sink, 0, 349.23 * pitchMul, 392 * pitchMul, 0.1, 0.045 * gainMul, 840);
        this.tone(ctx, sink, 0.045, 440 * pitchMul, 523.25 * pitchMul, 0.12, 0.04 * gainMul, 900);
        break;
      }
      case "alert": {
        // Calm warm double pulse for alerts
        this.tone(ctx, sink, 0, 392 * pitchMul, 370 * pitchMul, 0.12, 0.06 * gainMul, 860);
        this.tone(ctx, sink, 0.11, 493.88 * pitchMul, 493.88 * pitchMul, 0.15, 0.055 * gainMul, 920);
        break;
      }
    }
  }
}

export const soundEngine = new SoundEngine();
