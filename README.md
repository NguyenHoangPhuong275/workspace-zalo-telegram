# ZTChat

Ứng dụng desktop hợp nhất quản lý **Zalo** và **Telegram** trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Engine**).

## Kiến trúc & Tính năng chính

- **Tối ưu hiệu năng `60fps+`, biểu tượng & khung chat tràn lề (`v1.4.0` — `src/`, `sidecar/`, `src-tauri/`):**
  - **Kết xuất `60fps+` khóa GPU:** Rút ngắn thời lượng chuyển động chuẩn hệ thống, cô lập `contain: layout style` theo nhóm tin & khung cuộn, loại bỏ reflow DOM thừa khi cập nhật reaction tại chỗ (`patchSingleMessageReactionInPlace`), dùng tìm kiếm nhị phân `O(log N)` neo cuộn, cache định dạng thời gian/ma trận emoji và đẩy nền họa tiết sang layer GPU riêng.
  - **Tận dụng tối đa không gian khi thu gọn sidebar:** Khung chat & thanh soạn thảo mở rộng toàn phần theo chiều rộng thực tế khi đóng cột hội thoại (`Ctrl+\`), giữ tỷ lệ bong bóng đọc cân đối.
  - **Biểu tượng chuẩn Zalo PC / Telegram Desktop & Hội thoại cá nhân:** Đồng bộ vector biểu tượng tương tác, ảnh đại diện đặc trưng cho **`Saved Messages`** (`#2AABEE`) và **`Cloud của tôi`** (`send2me_id`, `#0068FF`), đồng thời xử lý triệt để sự kiện xóa đồng bộ Zalo (`chat.delete`) tránh tạo tin giả `[attachment]`.
  - **Thông báo nổi `1.5s` mượt không lặp & đồng bộ nền (`v1.4.1`):** Kết xuất keyed in-place trên cửa sổ toast (`src/toast.ts`, `src/toast.css`) với hiệu ứng thoát riêng `toastSlideOut` (loại bỏ lỗi rebuild `innerHTML` làm thông báo/toolbar trượt vào lại sau khi hết `1.5s`), chống chớp khung hình WebView2 khi ẩn/hiện, khử trùng lặp `toastId`, dọn toast ngay khi tắt thông báo từ khay/cài đặt và gắn cờ `silent` cho các cập nhật sửa/preview Telegram.
- **Giao diện desktop không viền 3 chủ đề (`v1.3.0` — `src/`):**
  - **Thanh tiêu đề hợp nhất (`42px`, frameless — `src/render/header.ts`, `src-tauri/src/webview_host.rs`):** Loại bỏ double-titlebar Windows bằng cửa sổ không viền kèm bóng đổ (`decorations: false`, `shadow: true`), kéo thả trực tiếp & nhấn đúp phóng to, nút thu/hiện cột hội thoại, trạng thái trực tuyến, chọn 3 chủ đề (`Obsidian Carbon`, `Midnight Slate`, `Daylight Porcelain`), cấu hình âm thanh Web Audio êm dịu (`src/sound.ts`: `sine` thuần `196–587 Hz` qua `DynamicsCompressorNode` + bộ lọc thông thấp `1150 Hz`), dropdown đa tài khoản, nút **`+ Thêm tài khoản`** và cụm nút cửa sổ (`—`, `□/❐`, `×`).
  - **Space Rail (`62px`) & Cột hội thoại (`320px`):** Nút `44px` giữ huy hiệu **`99+`** gọn trong rail, thanh chỉ báo trượt GPU (`syncSpaceRailInPlace`), tab lọc gạch chân trượt (`syncFilterPillsInPlace`), thư mục Telegram (`fetchChatFolders`) + Lưu trữ, thu gọn sidebar mượt (`Ctrl+\`) kèm nút khôi phục nhanh ngay trên tiêu đề khung chat, tìm kiếm cố định (`Ctrl+K`), ảnh đại diện thật và chỉ báo đang soạn tin theo thời gian thực.
  - **Khung hội thoại & Thanh thông tin (`308px`):** Nền họa tiết hình học dịu mắt, bong bóng chat bo `16px/6px` rõ tương phản, kết xuất tin nhắn **keyed in-place** (thêm/cập nhật từng dòng mượt không nháy ảnh/sticker/video, tự giữ đáy khung khi tải ảnh/ghim, FAB cuộn đáy kèm huy hiệu tin mới), đầy đủ định dạng Telegram, ảnh HD + **Pro Lightbox** zoom/xoay/tải bản gốc (`fetchFullMedia`), cảm xúc, trả lời/sửa/thu hồi/chuyển tiếp đa nền tảng, ghim tin nhắn `#1/20`, tìm kiếm trong hội thoại (`Ctrl+F`), **Tin nhắn nhanh (`Quick Replies`)**, ngăn kéo **`Emoji | Sticker | GIF`**, tương tác **Telegram Bot** chuẩn bản địa (gợi ý lệnh `/` nổi ngay trên ô soạn với `↑↓`/`Tab`/`Enter`/`Esc`, nút Inline Keyboard căn đồng bộ kèm hiệu ứng shimmer GPU & biểu tượng góc `↗`/WebApp/Copy/Share, Reply Keyboard trượt mượt, cập nhật `UpdateEditMessage` tức thì & dấu tích đã đọc thật `✓`/`✓✓` theo `readOutboxMaxId`), tương tác **Zalo** chuẩn Zalo PC (gửi lạc quan `local_*` khớp ID mượt không trùng bóng, thu hồi chuẩn `"Tin nhắn đã được thu hồi"` tự đồng bộ trích dẫn/ghim, cảm xúc bất biến chống nhân đôi `selfListen`, chỉ báo nhập liệu/đã nhận/đã xem thời gian thực), và thông báo toast tự động tắt sau `1.5s` đặt giữa phía trên `.chat-stage`.
- **Chế độ chạy ngầm tiết kiệm RAM & Thông báo nổi ngoài màn hình (`v1.3.0`):**
  - **Khay hệ thống Windows (`src-tauri/src/tray.rs`):** Khi đóng (`×`) sẽ tự động thu gọn xuống khay hệ thống thay vì thoát hoàn toàn; biểu tượng khay tự gắn chấm đỏ khi còn tin nhắn chưa đọc, hỗ trợ bật/tắt nhanh thu gọn khay, thông báo nổi, tiết kiệm RAM tức thì hoặc thoát hoàn toàn. Khởi chạy thêm `ZTChat.exe` tự đánh thức cửa sổ đang chạy ngầm (`src-tauri/src/power.rs`).
  - **Tiết kiệm tài nguyên khi thu gọn/ẩn (`src-tauri/src/power.rs`, `sidecar/`, `src/`):** Đưa WebView2 sang `MEMORY_USAGE_TARGET_LEVEL_LOW`, dọn DOM tin nhắn tạm & giữ bộ đệm gọn, chạy GC `--expose-gc` trên sidecar Node.js và gọi Win32 `K32EmptyWorkingSet` trên toàn bộ cây tiến trình mà vẫn duy trì kết nối realtime WebSocket/MTProto.
  - **Thông báo nổi ngoài desktop (`toast.html`, `src/toast.ts`, `src-tauri/src/notifications.rs`):** Thẻ thông báo riêng biệt luôn nổi góc dưới phải (phía trên taskbar), tự động ẩn sau **`1.5s`** kèm thanh đếm ngược `2px`, thanh công cụ **`Tắt thông báo`** / **`Tắt tất cả (N)`** và phím **`Esc`** đóng nhanh, hiển thị avatar, huy hiệu Zalo/Telegram, biểu tượng nhóm/bot, nút **`TRẢ LỜI`** nhanh hoặc bấm thẻ để mở thẳng hội thoại.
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
