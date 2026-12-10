# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một giao diện bản địa thống nhất.

## Kiến trúc & Tính năng chính

- **Giao diện không gian nổi hiện đại (`Spatial Inset Deck`) với 3 chủ đề sáng/tối (`src/`):**
  - **Thanh lệnh trên cùng (`Unified Command Header` — `src/render/header.ts`):** Logo `ZT` + trạng thái trực tuyến, **ô tìm kiếm toàn cục ở giữa (`Ctrl+K`)** luôn cố định (không mất tiêu điểm khi có tin nhắn realtime), bộ chuyển đổi **3 chủ đề giao diện (`Obsidian Carbon`, `Midnight Slate`, `Daylight Porcelain`)** lưu tự động qua `localStorage`, nút **Hiệu ứng âm thanh (`src/sound.ts`)** (bật/tắt, âm lượng, 3 phong cách Web Audio API `Telegram Glass` / `Zalo Crisp` / `Êm dịu`, nghe thử tức thì), menu **dropdown chọn & quản lý đa tài khoản** và nút **`+ Thêm tài khoản`** đặt ngay cạnh dropdown.
  - **Thanh không gian dọc ngoài cùng bên trái (`Space Rail` `66px`):** Chuyển nhanh giữa `Tất cả`, `Zalo`, `Telegram`, `Chưa đọc` với thanh chỉ báo phát sáng theo màu nền tảng và huy hiệu giới hạn tối đa **`99+`** (loại trừ kênh/nhóm đã tắt thông báo), kèm nút tạo hội thoại mới (`✎`) và nút **Chế độ tập trung / Thu gọn danh sách hội thoại (`Ctrl+\`)**.
  - **Thẻ danh sách hội thoại nổi (`322px`, bo góc `14px`):** Gộp chung Zalo & Telegram theo thời gian thực (đồng bộ đầy đủ cả kho lưu trữ & bot), bộ lọc dạng thanh phân đoạn (`Tất cả | Chưa đọc | Cá nhân | Nhóm`), **dải thư mục Telegram (`fetchChatFolders`) + Lưu trữ**, thanh chỉ báo màu nền tảng cho hội thoại đang chọn, **menu chuột phải** (Ghim, Tắt/Bật TB, Đánh dấu chưa đọc/đã đọc, Lưu trữ, Thông tin), ảnh đại diện tròn thật, chấm xanh trực tuyến và chỉ báo đang soạn tin 3 chấm động cập nhật tại chỗ.
  - **Thẻ khung hội thoại trung tâm nổi (`Chat Canvas`, bo góc `14px`):** Nền chấm siêu mịn kiến trúc, tiêu đề kính mờ (`backdrop-filter: blur`), cột đọc tin nhắn căn giữa tối ưu (`max-width: 820px`), **thanh nhập tin dạng đảo nổi (`Floating Command Island`)** phát sáng viền theo nền tảng Zalo/Telegram khi nhập, **thanh tin nhắn đã ghim (`Pinned Banner`)**, **tìm kiếm trong hội thoại (`Ctrl+F`)**, tự động tải tin nhắn cũ khi cuộn lên đầu, **menu chuột phải / nút `⋯` trên tin nhắn** (Trả lời, Chỉnh sửa, Chuyển tiếp đa hội thoại kể cả Zalo ↔ Telegram, Ghim/Bỏ ghim, Sao chép, Thu hồi/Xóa), định dạng văn bản Telegram đầy đủ (in đậm/nghiêng/spoiler/trích dẫn/`code` bấm sao chép/liên kết `t.me`/`/command`/`@mention`), hiển thị ảnh nét cao (`800px` Telegram `?size=x` & HD Zalo), **Trình xem ảnh HD toàn màn hình (`Pro Lightbox`)** tự tải bản gốc Full HD (`fetchFullMedia`), phóng to/thu nhỏ (`25%–450%`), kéo di chuyển, xoay 90°, duyệt ảnh (`←`/`→`), hiển thị độ phân giải thực và tải xuống, **bong bóng trạng thái đang soạn tin/gửi ảnh/ghi âm theo thời gian thực** cho cả Zalo và Telegram, thả 73+ cảm xúc, **Tin nhắn nhanh (`⚡ Quick Replies`)**, ngăn kéo **`Emoji | Sticker | GIF`**, kéo-thả tệp và dán ảnh (`Ctrl+V`).
  - **Thẻ thanh thông tin trượt bên phải (`316px`, bo góc `14px` — `src/render/info-drawer.ts`):** Hồ sơ, mô tả/bio, liên kết mời, 4 nút thao tác nhanh và 5 tab **`Thành viên | Ảnh | Tệp | Link | Ghim`**.
  - **Tương tác Telegram Bot bản địa:** Hỗ trợ đầy đủ **Inline Keyboard** (callback cập nhật tại chỗ qua `UpdateEditMessage`, toast/alert `BotCallbackAnswer`, mở URL/WebApp/Game, sao chép, nút có màu Bot API), **Reply Keyboard** cố định kèm nút bật/tắt, nút **`Menu` (`/`)** liệt kê lệnh bot (`fetchFullUser`), nút **Bot WebApp**, thẻ giới thiệu bot và **`Bắt đầu (/start)`**.
  - **Hệ thống chuyển động 60fps tối ưu GPU (`src/styles.css` & `src/controllers/motion.ts`):** 22 `@keyframes` thuần `transform`/`opacity`/`filter`/`scale` không gây layout thrashing (chuyển hội thoại mượt, hiệu ứng tin nhắn mới, vòng sáng nhảy tới tin trích dẫn, phản hồi nút/cảm xúc dạng lò xo, popover mở theo đúng gốc tọa độ, chuyển màu chủ đề mượt) kèm hỗ trợ đầy đủ `@media (prefers-reduced-motion: reduce)`.
- **Đồng bộ Realtime, Thư viện Tương tác & Media Cache (`ztmedia://` Range 206 zero-copy & `ztsync://`):**
  - **Telegram Realtime & Full API (`src-tauri/src/telegram_bridge.js`):** Móc trực tiếp Worker Telegram WebA với **gom batch RPC theo microtask (`flushWorkerBatch`)**, **hàng đợi tải ưu tiên kép (`createFetchQueue`)**, **bộ nhớ đệm LRU có giới hạn kích thước** tránh phình RAM, chuẩn hóa trạng thái đang soạn tin/trực tuyến (`updateChatTypingStatus` + `updateIsOnline`), tự tải ảnh HD (`?size=x` → `mx_` & `fetchFullMedia` → `mhd_`) và đầy đủ API hội thoại/tin nhắn/Bot/thư viện tương tác.
  - **Telegram Avatars & Inline Media:** Tải bất đồng bộ ảnh đại diện tài khoản/hội thoại/thành viên nhóm và ảnh/sticker/GIF/video/voice nội tuyến về bộ đệm đĩa cục bộ (`bridge-data/media/`) phục vụ qua giao thức `ztmedia://` (**đọc đúng lát cắt byte trực tiếp từ đĩa cho HTTP `Range` 206**, `Cache-Control: no-store` cho lỗi 4xx/5xx), tự động dọn dẹp theo LRU nền khi vượt ngưỡng 200 MB / 1.500 tệp (giữ nguyên avatar `av_*`).
  - **Zalo Realtime (`sidecar/zalo-adapter.mjs` via `zca-js`):** Quét mã QR hoặc `Cookie + IMEI`, lắng nghe WebSocket realtime và hỗ trợ đầy đủ thu hồi (`undo`), xóa (`deleteMessage`), chuyển tiếp (`forwardMessage`), ghim (`setPinnedConversations`), tắt tiếng (`setMute`), đánh dấu chưa đọc (`addUnreadMark`/`removeUnreadMark`), thông tin người dùng/nhóm & thành viên (`getUserInfo`/`getGroupInfo`/`getGroupMembersInfo`), tìm theo SĐT (`findUser`), đồng bộ tin nhắn nhanh (`getQuickMessageList`), tìm & gửi sticker Zalo (`searchSticker`/`getStickersDetail`/`sendSticker`), thả cảm xúc, trả lời trích dẫn, gửi trạng thái đang nhập và gửi ảnh/tệp đính kèm.
- **Cấu trúc mã nguồn phân tách theo trách nhiệm:**
  - `src/`: `main.ts` (điểm khởi tạo gọn nhẹ), `src/controllers/` (**11 bộ điều khiển độc lập không vòng lặp phụ thuộc**: `account-flows.ts`, `bridge-events.ts`, `conv-actions.ts`, `dom-helpers.ts`, `e2e-hooks.ts`, `events.ts`, `lightbox.ts`, `media.ts`, `message-actions.ts`, `motion.ts`, `render-pipeline.ts`), `state.ts` (trạng thái, chỉ mục `Map` O(1) & gom render `requestAnimationFrame` theo vùng), `sound.ts` (bộ tổng hợp âm thanh Web Audio API đa chủ đề), `api.ts` (lớp gọi IPC có kiểu dữ liệu), `utils.ts`, `emoji.ts`, `icons.ts`, `types.ts`, `styles.css` và `src/render/` (`avatar.ts`, `header.ts`, `conversations.ts`, `chat.ts`, `info-drawer.ts`, `context-menu.ts`, `media-drawer.ts`, `overlays.ts`).
  - `sidecar/`: `server.mjs` (JSON-RPC router), `store.mjs` (**chỉ mục trong bộ nhớ O(1)** cho tài khoản/hội thoại/tin nhắn/thư viện, tìm kiếm nhị phân theo mốc thời gian và lưu JSON atomic chống ghi đè có sao lưu khôi phục), `telegram-sync.mjs` (xử lý đồng bộ & rollback cảm xúc Telegram), `zalo-adapter.mjs` & `image-meta.mjs` (đọc nhanh 64 KiB header ảnh PNG/GIF/JPEG/WebP).
  - `src-tauri/src/`: `lib.rs` (custom schemes `ztmedia://` zero-copy Range 206 / `ztsync://` & LRU cache pruner), `webview_host.rs`, `telegram_bridge.js`, `commands.rs` (`BridgeCall` một bộ đệm & allowlist 16 lệnh), `sidecar.rs` (NDJSON tái sử dụng buffer, tắt tiến trình idempotent), `config.rs`.
- **Bảo mật, Khởi động tức thì & Tối ưu tài nguyên:**
  - **Khởi động song song không màn hình đen:** Tiến trình `node.exe` sidecar khởi chạy song song trên luồng nền trong lúc tạo WebView2, hiển thị cửa sổ ngay khi khung giao diện đã vẽ hoàn chỉnh.
  - **Đa profile trên chung một tiến trình WebView2 (`profile_identifier`):** Cô lập hoàn toàn cookie/IndexedDB/cache giữa các tài khoản nhưng dùng chung cụm tiến trình Browser/GPU/Network của WebView2; phiên nền Telegram `1x1` tắt toàn bộ render DOM/media sau khi đăng nhập.
  - Tauri IPC (`src-tauri/capabilities/default.json`) chỉ cấp quyền cho `"webviews": ["shell"]`; các child WebView2 bên ngoài không có quyền gọi Tauri IPC và bị giới hạn tên miền nghiêm ngặt (`telegram.org`, `t.me`).

## Yêu cầu môi trường (Windows 10/11)

- **Node.js** `>= 20` và **pnpm** `>= 9`
- **Rust** (`rustup`, toolchain `stable-x86_64-pc-windows-msvc`) + **Visual Studio C++ Build Tools**
- **Microsoft Edge WebView2 Runtime** (có sẵn trên Windows 11)

## Cài đặt & Chạy phát triển

```powershell
pnpm install
pnpm tauri dev
```

## Kiểm thử & Build bản Release

```powershell
# Chạy unit/integration test cho Node.js sidecar
pnpm test:sidecar

# Chạy unit/integration test cho lõi Rust
pnpm test:rust

# Build file thực thi release gọn gàng (src-tauri/target/release/zalo-telegram-hub.exe)
pnpm tauri build --no-bundle
```

## Lưu ý sử dụng

- Kết nối Zalo cá nhân qua `zca-js` sử dụng giao thức không chính thức; nên kiểm thử trước với tài khoản phụ.
- Dữ liệu phiên đăng nhập và bộ đệm media cục bộ được lưu riêng trên máy người dùng (`%LOCALAPPDATA%\com.workspace.zalotelegram`) và đã được loại trừ khỏi Git trong `.gitignore`.
