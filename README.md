# ZTChat

Ứng dụng desktop hợp nhất quản lý **Zalo** và **Telegram** trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Engine**).

## Kiến trúc & Tính năng chính

- **Giao diện desktop bản địa 3 chủ đề (`src/`):**
  - **Thanh tiêu đề (`40px` — `src/render/header.ts`):** Biểu tượng ứng dụng **ZTChat** (`src/assets/app-icon.png`), trạng thái trực tuyến, chọn 3 chủ đề (`Obsidian Carbon`, `Midnight Slate`, `Daylight Porcelain`), cấu hình âm thanh Web Audio (`src/sound.ts`), dropdown quản lý đa tài khoản và nút **`+ Thêm tài khoản`**.
  - **Space Rail (`56px`) & Cột hội thoại (`312px`):** Thanh chỉ báo trượt GPU (`syncSpaceRailInPlace`), tab lọc gạch chân trượt (`syncFilterPillsInPlace`), thư mục Telegram (`fetchChatFolders`) + Lưu trữ, thu gọn sidebar mượt (`Ctrl+\`), tìm kiếm cố định (`Ctrl+K`), huy hiệu tối đa **`99+`**, ảnh đại diện thật và chỉ báo đang soạn tin theo thời gian thực.
  - **Khung hội thoại & Thanh thông tin (`308px`):** Kết xuất tin nhắn **keyed in-place** (thêm/cập nhật từng dòng mượt không nháy ảnh/sticker/video, tự giữ đáy khung khi tải ảnh/ghim, FAB cuộn đáy kèm huy hiệu tin mới), đầy đủ định dạng Telegram, ảnh HD + **Pro Lightbox** zoom/xoay/tải bản gốc (`fetchFullMedia`), cảm xúc, trả lời/sửa/thu hồi/chuyển tiếp đa nền tảng, ghim tin nhắn, tìm kiếm trong hội thoại (`Ctrl+F`), **Tin nhắn nhanh (`Quick Replies`)**, ngăn kéo **`Emoji | Sticker | GIF`**, tương tác **Telegram Bot** chuẩn bản địa (gợi ý lệnh `/` nổi ngay trên ô soạn với `↑↓`/`Tab`/`Enter`/`Esc`, nút Inline Keyboard căn đồng bộ kèm hiệu ứng shimmer GPU & biểu tượng góc `↗`/WebApp/Copy/Share, Reply Keyboard trượt mượt, cập nhật `UpdateEditMessage` tức thì & dấu tích đã đọc thật `✓`/`✓✓` theo `readOutboxMaxId`), tương tác **Zalo** chuẩn Zalo PC (gửi lạc quan `local_*` khớp ID mượt không trùng bóng, thu hồi chuẩn `"Tin nhắn đã được thu hồi"` tự đồng bộ trích dẫn/ghim, cảm xúc bất biến chống nhân đôi `selfListen`, chỉ báo nhập liệu/đã nhận/đã xem thời gian thực), và thông báo toast góc trên bên phải không che khung soạn tin.
- **Chế độ chạy ngầm tiết kiệm RAM & Thông báo nổi ngoài màn hình (`v1.2.0`):**
  - **Khay hệ thống Windows (`src-tauri/src/tray.rs`):** Khi đóng (`×`) sẽ tự động thu gọn xuống khay hệ thống thay vì thoát hoàn toàn; biểu tượng khay tự gắn chấm đỏ khi còn tin nhắn chưa đọc, hỗ trợ bật/tắt nhanh thu gọn khay, thông báo nổi, tiết kiệm RAM tức thì hoặc thoát hoàn toàn. Khởi chạy thêm `ZTChat.exe` tự đánh thức cửa sổ đang chạy ngầm (`src-tauri/src/power.rs`).
  - **Tiết kiệm tài nguyên khi thu gọn/ẩn (`src-tauri/src/power.rs`, `sidecar/`, `src/`):** Đưa WebView2 sang `MEMORY_USAGE_TARGET_LEVEL_LOW`, dọn DOM tin nhắn tạm & giữ bộ đệm gọn, chạy GC `--expose-gc` trên sidecar Node.js và gọi Win32 `K32EmptyWorkingSet` trên toàn bộ cây tiến trình mà vẫn duy trì kết nối realtime WebSocket/MTProto.
  - **Thông báo nổi ngoài desktop (`toast.html`, `src/toast.ts`, `src-tauri/src/notifications.rs`):** Thẻ thông báo riêng biệt luôn nổi trên màn hình góc dưới phải (phía trên taskbar), hiển thị avatar, huy hiệu Zalo/Telegram, biểu tượng nhóm/bot, nút **`TRẢ LỜI`** nhanh ngay trên toast hoặc bấm thẻ để mở thẳng hội thoại.
- **Cấu trúc mã nguồn chuẩn hóa:**
  - `src/`: `main.ts`, `state.ts`, `api.ts`, `sound.ts`, `emoji.ts`, `icons.ts`, `types.ts`, `utils.ts`, `styles.css`, `toast.ts`, `toast.css`, `assets/app-icon.png`.
  - `src/controllers/`: `accounts.ts`, `bridge.ts`, `conversations.ts`, `dom.ts`, `e2e.ts`, `events.ts`, `lightbox.ts`, `media.ts`, `messages.ts`, `motion.ts`, `renderer.ts`.
  - `src/render/`: `avatar.ts`, `chat.ts`, `context-menu.ts`, `conversations.ts`, `header.ts`, `info-drawer.ts`, `media-drawer.ts`, `overlays.ts`.
  - `sidecar/`: `engine.mjs` (JSON-RPC router), `store.mjs` (`UnifiedStore`), `zalo.mjs` (`ZaloAdapter`), `zalo-codec.mjs`, `telegram.mjs` (`TelegramSyncController`), `engine.test.mjs`.
  - `src-tauri/src/`: `main.rs`, `lib.rs` (`ztmedia://` Range 206 & `ztsync://`), `commands.rs`, `config.rs`, `crypto.rs` (giải mã **AES-256-GCM** & tái tạo khóa XOR trong RAM), `notifications.rs`, `power.rs`, `settings.rs`, `sidecar.rs`, `tray.rs`, `webview_host.rs`, `telegram_bridge.js`.
- **Bảo vệ & Mã hóa bản đóng gói (`scripts/build-protected.mjs`, `scripts/package-release.ps1`):**
  - Mã hóa làm rối frontend JS (`javascript-obfuscator` với mã hóa chuỗi RC4, không xuất sourcemap).
  - Đóng gói gọn toàn bộ sidecar + `zca-js` thành 1 bundle duy nhất (`esbuild`), làm rối và mã hóa **AES-256-GCM** (`engine.enc` + `telegram_bridge.enc`) nhúng trực tiếp vào `ZTChat.exe`, giải mã chỉ trong RAM (không ghi tệp JS thuần ra ổ đĩa).
  - Biên dịch Rust với LTO đầy đủ, loại bỏ symbol (`strip = true`), xóa đường dẫn cục bộ (`--remap-path-prefix`), đóng gói bộ cài **NSIS Windows `.exe`** (nén LZMA) kèm bản **Portable** và mã băm `SHA256SUMS.txt`.

## Yêu cầu môi trường (Windows 10/11)

- **Node.js** `>= 20` và **pnpm** `>= 9`
- **Rust** (`stable-x86_64-pc-windows-msvc`) + **Visual Studio C++ Build Tools**
- **Microsoft Edge WebView2 Runtime**

## Lệnh phát triển, kiểm thử & đóng gói

```powershell
# Cài đặt phụ thuộc & chạy phát triển
pnpm install
pnpm tauri dev

# Chạy toàn bộ unit/integration test (Sidecar + Rust)
pnpm test

# Đóng gói bản Release đã mã hóa (Installer NSIS + Portable trong release/)
pnpm package
```
