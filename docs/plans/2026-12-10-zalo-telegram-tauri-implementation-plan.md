# Zalo & Telegram Unified Desktop App Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a Windows 11 desktop application using Rust and Tauri v2 (WebView2) that embeds official `https://chat.zalo.me` and `https://web.telegram.org` in a single unified window with isolated persistent profiles, continuous background keep-alive execution, automated contract/E2E verification, and Windows process-tree RAM benchmarking.

**Architecture:** A single bare native Tauri v2 window (`label = "main"`, `app.windows = []` in `tauri.conf.json`) attaches three child `Webview` instances via `Window::add_child` (`unstable` feature): `"shell"` (44 logical px top bar from `index.html`), `"zalo"` (`https://chat.zalo.me/`), and `"telegram"` (`https://web.telegram.org/`). Each child webview has an isolated WebView2 `data_directory` and Chromium keep-alive flags (`--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`), while Tauri IPC capabilities are strictly scoped to `"webviews": ["shell"]`.

**Tech Stack:** Rust (`stable-x86_64-pc-windows-msvc`), Tauri v2 (`2.x` with `unstable` + `devtools`), `windows-sys` (Win32 ToolHelp, ProcessStatus, Threading, Shell), `serde`, `serde_json`, `url`, Vite, TypeScript, `@tauri-apps/api`, `@tauri-apps/cli`, `pnpm`, PowerShell 5.1 verification scripts.

---

## Milestone 1: Toolchain Install, Project Scaffold & Pure Core Modules

### Task 1: Install Rust Toolchain (`stable-x86_64-pc-windows-msvc`)

**Files:**
- Temp download only (cleaned up after install): `%TMP%/rustup-init.exe`

**Step 1: Download and run `rustup-init.exe`**

Run in PowerShell:
```powershell
$tmp = New-Item -ItemType Directory -Force -Path "$env:LOCALAPPDATA\Temp\rustup_install"
$exe = Join-Path $tmp.FullName "rustup-init.exe"
Invoke-WebRequest -Uri "https://win.rustup.rs/x86_64" -OutFile $exe
& $exe -y --default-toolchain stable-x86_64-pc-windows-msvc
Remove-Item -Recurse -Force $tmp.FullName
```

**Step 2: Verify `rustc` and `cargo` versions**

Run:
```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
rustc --version
cargo --version
```
Expected: `rustc 1.x.y (...)` and `cargo 1.x.y (...)` exit code `0`.

---

### Task 2: Initialize Frontend & Tauri v2 Project Scaffold

**Files:**
- Create: `package.json`
- Create: `vite.config.ts`
- Create: `tsconfig.json`
- Create: `index.html`
- Create: `src-tauri/Cargo.toml`
- Create: `src-tauri/build.rs`
- Create: `src-tauri/tauri.conf.json`
- Create: `src-tauri/capabilities/default.json`
- Create: `src-tauri/icons/32x32.png`, `src-tauri/icons/128x128.png`, `src-tauri/icons/icon.ico`

**Step 1: Create `package.json`, `vite.config.ts`, `tsconfig.json`, and minimal `index.html`**

`package.json`:
```json
{
  "name": "zalo-telegram-desktop",
  "private": true,
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc && vite build",
    "tauri": "tauri"
  },
  "dependencies": {
    "@tauri-apps/api": "^2.0.0"
  },
  "devDependencies": {
    "@tauri-apps/cli": "^2.0.0",
    "typescript": "^5.7.0",
    "vite": "^6.0.0"
  }
}
```

`vite.config.ts`:
```ts
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
});
```

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2021",
    "useDefineForClassFields": true,
    "module": "ESNext",
    "lib": ["ES2021", "DOM", "DOM.Iterable"],
    "skipLibCheck": true,
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "strict": true
  },
  "include": ["src"]
}
```

**Step 2: Run `pnpm install`**

Run: `pnpm install`
Expected: `node_modules` and `pnpm-lock.yaml` created cleanly.

**Step 3: Create `src-tauri/Cargo.toml`, `src-tauri/build.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/default.json`, and valid PNG/ICO icons**

- `src-tauri/Cargo.toml`:
  - `name = "zalo-telegram-desktop"`, `[[bin]] name = "zalo-telegram-desktop"`, `[lib] name = "zalo_telegram_desktop_lib"`, `crate-type = ["staticlib", "cdylib", "rlib"]`.
  - Dependencies: `tauri = { version = "2", features = ["unstable", "devtools"] }`, `serde = { version = "1", features = ["derive"] }`, `serde_json = "1"`, `url = "2"`, `windows-sys` (`0.59` or `0.52` with `Win32_Foundation`, `Win32_System_Diagnostics_ToolHelp`, `Win32_System_ProcessStatus`, `Win32_System_Threading`, `Win32_UI_Shell`).
  - Build dependencies: `tauri-build = { version = "2", features = [] }`.
- `src-tauri/tauri.conf.json`:
  - `"productName": "Zalo Telegram Desktop"`, `"identifier": "com.workspace.zalotelegram"`.
  - `"build": { "beforeDevCommand": "pnpm dev", "devUrl": "http://localhost:5173", "beforeBuildCommand": "pnpm build", "frontendDist": "../dist" }`.
  - `"app": { "windows": [], "security": { "csp": null } }`.
  - `"bundle": { "active": true, "targets": "all", "icon": ["icons/32x32.png", "icons/128x128.png", "icons/icon.ico"] }`.
- `src-tauri/capabilities/default.json`:
  - Targets ONLY `"webviews": ["shell"]` (NO `"windows"` array) with `"permissions": ["core:default", "core:event:default"]`.

---

### Task 3: Implement `src-tauri/src/config.rs` (TDD)

**Files:**
- Create: `src-tauri/src/config.rs`

**Step 1: Write unit tests for `TabId`, official URLs, host allowlist predicates, navigation/new-window allowlists, profile dirs, and browser args**

Tests verify:
- `TabId::Zalo.official_url()` == `"https://chat.zalo.me/"`, `TabId::Telegram.official_url()` == `"https://web.telegram.org/"`.
- `is_allowed_service_host` allows `chat.zalo.me`, `id.zalo.me`, `zaloapp.com`, `zadn.vn`, `zdn.vn` for `Zalo`; allows `web.telegram.org`, `telegram.org`, `t.me` for `Telegram`; rejects `evil-zalo.me`, `zalo.me.evil.com`, `google.com`, and cross-service hosts.
- `is_allowed_navigation_url` allows `about:blank`, `blob:...`, `data:...`, and allowed service `http`/`https` hosts; rejects `file://`, `javascript:`, and external `http`/`https`.
- `is_allowed_new_window_url` allows `about:`, `blob:`, and allowed service hosts; rejects external hosts and dangerous schemes.
- `resolve_base_data_dir` prefers non-empty `ZALO_TG_DATA_DIR` override over fallback.
- `profile_dir_for` appends `profiles/shell`, `profiles/zalo`, `profiles/telegram`.
- `browser_args_for_profile` contains `--disable-background-timer-throttling`, `--disable-renderer-backgrounding`, `--disable-backgrounding-occluded-windows`, and Tauri's default disabled features (`msWebOOUI,msPdfOOUI,msSmartScreenProtection`).

**Step 2: Run test to verify failure before implementation, then implement `config.rs` and re-run `cargo test`**

Run: `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; cargo test --manifest-path src-tauri/Cargo.toml config::tests`
Expected: PASS.

---

### Task 4: Implement `src-tauri/src/layout.rs` (TDD)

**Files:**
- Create: `src-tauri/src/layout.rs`

**Step 1: Write unit tests for `compute_layout_bounds`**

Tests verify:
- Standard `1280x820` at `1.0` scale factor with `44.0` logical bar height yields `shell = (0, 0, 1280, 44)` and `content = (0, 44, 1280, 776)`.
- Fractional HiDPI scaling (`1920x1080` at `1.25` scale factor): `bar_height_px = (44.0 * 1.25).round() = 55`, `content` starts at `y = 55`, `height = 1025`.
- Minimized guard: `0x0`, `0x820`, or `1280x0` returns `None` so callers skip `set_bounds`.
- Small window where `inner_size.height < bar_height_px` clamps `bar_height_px` cleanly without underflow (`content.height == 0`).

**Step 2: Implement `compute_layout_bounds` and run `cargo test`**

Run: `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; cargo test --manifest-path src-tauri/Cargo.toml layout::tests`
Expected: PASS.

---

### Task 5: Implement `src-tauri/src/state.rs` (TDD)

**Files:**
- Create: `src-tauri/src/state.rs`

**Step 1: Write unit tests for `AppState`, `TabStatus`, `PageLoadStatus`, `AppSnapshot`**

Tests verify:
- Initial state defaults to `active_tab == TabId::Zalo`, Zalo `is_visible == true`, Telegram `is_visible == false`, both `PageLoadStatus::Loading`, `switch_count == 0`.
- `record_switch(TabId::Telegram)` sets `active_tab = Telegram`, updates `is_visible` flags, and increments `switch_count` on target tab.
- `record_page_load(tab, status, url)` updates `load_status` and `current_url`.
- `reset_tab(tab)` resets `current_url` to `official_url` and `load_status` to `PageLoadStatus::Loading`.
- `snapshot()` returns a cloned `AppSnapshot` with camelCase JSON serialization matching the IPC contract.

**Step 2: Implement `state.rs` with short-lock helper methods (never exposing guards to Tauri call sites) and run `cargo test`**

Run: `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; cargo test --manifest-path src-tauri/Cargo.toml state::tests`
Expected: PASS.

---

### Task 6: Implement `src-tauri/src/metrics.rs` (TDD)

**Files:**
- Create: `src-tauri/src/metrics.rs`

**Step 1: Write unit tests for `collect_process_tree_memory` and `build_process_tree_pids`**

Tests verify:
- Pure BFS tree helper (`collect_descendant_pids`) traverses multi-level parent->child edges accurately and handles cycles safely without infinite loops.
- Live Windows call `collect_process_tree_memory(std::process::id())` returns `main_pid == current_pid`, `process_count >= 1`, `total_private_bytes > 0`, `total_working_set_bytes > 0`, `total_private_mb > 0.0`, `total_working_set_mb > 0.0`.

**Step 2: Implement `metrics.rs` using `windows-sys` (`CreateToolhelp32Snapshot`, `Process32FirstW`/`Process32NextW`, `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)`, `K32GetProcessMemoryInfo` with `PROCESS_MEMORY_COUNTERS_EX`), surfacing any per-PID failure in `RuntimeStats.diagnostics`, and run `cargo test`**

Run: `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; cargo test --manifest-path src-tauri/Cargo.toml metrics::tests`
Expected: PASS.

---

### Task 7: Minimal `lib.rs` & `main.rs` Export Check for Milestone 1

**Files:**
- Create: `src-tauri/src/lib.rs`
- Create: `src-tauri/src/main.rs`

**Step 1: Export `pub mod config; pub mod layout; pub mod state; pub mod metrics;` and run full unit test suite**

Run: `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"; cargo test --manifest-path src-tauri/Cargo.toml`
Expected: All M1 unit tests pass with zero compilation errors.

---

## Milestone 2: Multi-WebView Manager, IPC Commands, App Wiring & Shell UI

### Task 8: Implement `src-tauri/src/webview_manager.rs`

**Files:**
- Create: `src-tauri/src/webview_manager.rs`

**Implementation Details:**
- `open_external_http_url(url: &Url) -> Result<(), String>`: validates `http`/`https`, calls Win32 `ShellExecuteW` with `"open"` verb (UTF-16 null-terminated, no `cmd /C start`).
- `setup_main_window_and_webviews(app: &tauri::App) -> Result<(), String>`:
  - Builds bare `WindowBuilder::new(app, "main")` (`1280 x 820`, min `860 x 560`, title `"Zalo & Telegram Desktop"`).
  - Resolves `base_data_dir`, creates `profiles/shell`, `profiles/zalo`, `profiles/telegram`.
  - Computes initial `LayoutBounds` from window `inner_size()` and `scale_factor()`.
  - Attaches `"shell"` (`WebviewUrl::App("index.html".into())`), `"telegram"` (`WebviewUrl::External("https://web.telegram.org/".parse())`), and `"zalo"` (`WebviewUrl::External("https://chat.zalo.me/".parse())`) without `.auto_resize()`.
  - Hides `"telegram"` after creation (or on initial load completion while `"zalo"` sits on top in z-order).
  - Wires `on_navigation`, `on_new_window`, `on_page_load`, and `window.on_window_event` (`Resized` with 0x0 minimized guard + `ScaleFactorChanged`).
  - Emits JSONL events to `ZALO_TG_STATUS_FILE` when configured.
- `switch_tab`, `reload_tab`, `reset_tab_session`, `open_tab_devtools`: obey the STA deadlock prevention rule (drop `AppState` lock before calling any Tauri/WebView2 API).
- Gated E2E driver (`--test-driver` CLI arg or `ZALO_TG_TEST_MODE=1`) executing `ZALO_TG_TEST_SCRIPT` commands (`wait_ms:<u64>`, `wait_loaded:<u64>`, `switch:zalo|telegram`, `stats`, `quit`) asynchronously via `tauri::async_runtime::spawn`.

---

### Task 9: Implement `src-tauri/src/commands.rs` and Full `lib.rs` / `main.rs`

**Files:**
- Create: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/main.rs`

**Implementation Details:**
- Expose `#[tauri::command]` endpoints: `get_app_snapshot`, `switch_tab`, `reload_tab`, `reset_tab_session`, `open_tab_devtools`, `get_runtime_stats`.
- Register `AppState` via `.manage(...)`, attach `invoke_handler`, and invoke `webview_manager::setup_main_window_and_webviews` in `.setup(...)`.

---

### Task 10: Build Shell Top Bar UI (`index.html`, `src/main.ts`, `src/styles.css`)

**Files:**
- Modify: `index.html`
- Create: `src/main.ts`
- Create: `src/styles.css`

**Implementation Details:**
- Compact `44px`-tall dark/clean top bar with Zalo (`#0068FF`) & Telegram (`#24A1DE`) tab buttons, live status dot indicators (`loading`, `loaded`, `error`), reload button, reset session button, DevTools button, and live RAM readout badge (`Private / WS MB`) polling `get_runtime_stats` and listening to `"app://state-changed"`.
- Verify `pnpm build` and `pnpm tauri build --no-bundle` succeed cleanly.

---

## Milestone 3: Integration Tests, RAM Measurement & End-to-End Windows Verification

### Task 11: Add Rust Integration Contract Tests

**Files:**
- Create: `src-tauri/tests/integration_contracts.rs`

**Verification:**
- Test host allowlist rules, navigation/new-window routing, layout bounds + DPI + minimized guard, state lifecycle transitions, and live Windows process-tree RAM collection.
- Run `cargo test --manifest-path src-tauri/Cargo.toml` and assert all unit + integration tests pass.

---

### Task 12: Add `scripts/measure_ram.ps1` and `scripts/verify_e2e.ps1`

**Files:**
- Create: `scripts/measure_ram.ps1`
- Create: `scripts/verify_e2e.ps1`

**Verification:**
- `measure_ram.ps1`: inspects main PID + descendant `msedgewebview2.exe` tree (`PrivateMemorySize64` / `WorkingSet64` or Win32 `PrivateUsage` / `WorkingSetSize`), dynamically inspects running `Zalo*` / `Telegram*` host processes if present, and compares against the caller-supplied native reference baseline (`2,258.7 MB` Private / `2,145.2 MB` Working Set).
- `verify_e2e.ps1`: builds release binary (`pnpm tauri build --no-bundle`), launches cleanly with isolated `ZALO_TG_DATA_DIR`, `--test-driver`, and `ZALO_TG_STATUS_FILE`, waits deterministically on `wait_loaded`, checks `profiles\zalo\EBWebView` & `profiles\telegram\EBWebView`, tests `Zalo -> Telegram -> Zalo` keep-alive invariants (all child WebView2 PIDs alive, zero unexpected reload events, official URLs intact), captures DPI-aware screenshots to `D:\Browser Preview\zalo_tab.png` and `D:\Browser Preview\telegram_tab.png`, verifies cold restart profile persistence, and prints the RAM benchmark comparison report.
