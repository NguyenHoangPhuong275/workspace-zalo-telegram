import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";
import JavaScriptObfuscator from "javascript-obfuscator";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST_ASSETS = path.join(ROOT, "dist", "assets");
const PROTECTED_DIR = path.join(ROOT, "src-tauri", "gen", "protected");
const BRIDGE_SRC = path.join(ROOT, "src-tauri", "src", "telegram_bridge.js");
const ENGINE_ENTRY = path.join(ROOT, "sidecar", "engine.mjs");

const BROWSER_OBFUSCATION_OPTS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.3,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 10,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayCallsTransformThreshold: 0.5,
  stringArrayEncoding: ["rc4"],
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 1,
  stringArrayWrappersType: "variable",
  stringArrayThreshold: 0.75,
  target: "browser",
  unicodeEscapeSequence: false,
};

const NODE_OBFUSCATION_OPTS = {
  ...BROWSER_OBFUSCATION_OPTS,
  controlFlowFlatteningThreshold: 0.25,
  target: "node",
};

function encryptAes256Gcm(plaintextBuf) {
  const key = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const shareA = crypto.randomBytes(32);
  const shareB = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    shareB[i] = key[i] ^ shareA[i];
  }

  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = Buffer.concat([encrypted, authTag]);

  // Verify roundtrip before emitting artifacts
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(authTag);
  const check = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  if (!check.equals(plaintextBuf)) {
    throw new Error("AES-256-GCM self-check failed");
  }

  key.fill(0);
  return { payload, shareA, shareB, nonce };
}

function formatRustByteArray(buf) {
  const parts = [];
  for (let i = 0; i < buf.length; i++) {
    parts.push(`0x${buf[i].toString(16).padStart(2, "0")}`);
  }
  return `[${parts.join(", ")}]`;
}

function sha256Short(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

async function main() {
  const startedAt = Date.now();
  console.log("[protect] 1/4 Building TypeScript + Vite frontend...");
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(pnpmCmd, ["build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  console.log("[protect] 2/4 Obfuscating frontend bundles (dist/assets/*.js)...");
  const jsFiles = fs
    .readdirSync(DIST_ASSETS)
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join(DIST_ASSETS, f));

  for (const file of jsFiles) {
    const raw = fs.readFileSync(file, "utf8");
    const obf = JavaScriptObfuscator.obfuscate(raw, BROWSER_OBFUSCATION_OPTS).getObfuscatedCode();
    fs.writeFileSync(file, obf, "utf8");
    console.log(
      `  -> ${path.basename(file)}: ${(raw.length / 1024).toFixed(1)} KB -> ${(obf.length / 1024).toFixed(1)} KB (RC4 obfuscated)`
    );
  }

  fs.mkdirSync(PROTECTED_DIR, { recursive: true });

  console.log("[protect] 3/4 Obfuscating & encrypting Telegram bridge (AES-256-GCM)...");
  const bridgeRaw = fs
    .readFileSync(BRIDGE_SRC, "utf8")
    .replaceAll("'__ACCOUNT_ID__'", "''")
    .replaceAll("__DEBUG_ENABLED__", "false");
  const bridgeMin = await esbuild.transform(bridgeRaw, {
    loader: "js",
    minify: true,
    target: "es2021",
  });
  const bridgeObf = JavaScriptObfuscator.obfuscate(
    bridgeMin.code,
    BROWSER_OBFUSCATION_OPTS
  ).getObfuscatedCode();
  const bridgeEnc = encryptAes256Gcm(Buffer.from(bridgeObf, "utf8"));
  fs.writeFileSync(path.join(PROTECTED_DIR, "telegram_bridge.enc"), bridgeEnc.payload);
  console.log(
    `  -> telegram_bridge.enc: ${(bridgeEnc.payload.length / 1024).toFixed(1)} KB (sha256:${sha256Short(bridgeEnc.payload)})`
  );

  console.log("[protect] 4/4 Bundling, obfuscating & encrypting sidecar engine (AES-256-GCM)...");
  const engineBundle = await esbuild.build({
    entryPoints: [ENGINE_ENTRY],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    target: "node22",
    minify: true,
    external: ["bufferutil", "utf-8-validate"],
  });
  const engineCode = engineBundle.outputFiles[0].text;
  const engineObf = JavaScriptObfuscator.obfuscate(
    engineCode,
    NODE_OBFUSCATION_OPTS
  ).getObfuscatedCode();
  const engineEnc = encryptAes256Gcm(Buffer.from(engineObf, "utf8"));
  fs.writeFileSync(path.join(PROTECTED_DIR, "engine.enc"), engineEnc.payload);
  console.log(
    `  -> engine.enc: ${(engineCode.length / 1024).toFixed(1)} KB bundle -> ${(engineEnc.payload.length / 1024).toFixed(1)} KB encrypted (sha256:${sha256Short(engineEnc.payload)})`
  );

  const keysRs = `// Auto-generated per build by scripts/build-protected.mjs — DO NOT COMMIT
pub const ENGINE_KEY_A: [u8; 32] = ${formatRustByteArray(engineEnc.shareA)};
pub const ENGINE_KEY_B: [u8; 32] = ${formatRustByteArray(engineEnc.shareB)};
pub const ENGINE_NONCE: [u8; 12] = ${formatRustByteArray(engineEnc.nonce)};

pub const BRIDGE_KEY_A: [u8; 32] = ${formatRustByteArray(bridgeEnc.shareA)};
pub const BRIDGE_KEY_B: [u8; 32] = ${formatRustByteArray(bridgeEnc.shareB)};
pub const BRIDGE_NONCE: [u8; 12] = ${formatRustByteArray(bridgeEnc.nonce)};
`;
  fs.writeFileSync(path.join(PROTECTED_DIR, "keys.rs"), keysRs, "utf8");

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[protect] Done in ${elapsed}s.`);
}

main().catch((err) => {
  console.error("[protect] FAILED:", err);
  process.exit(1);
});
