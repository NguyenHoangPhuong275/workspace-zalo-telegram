# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một giao diện bản địa thống nhất.

## Kiến trúc & Tính năng chính

- **Giao diện Header + 2 cột bản địa phong cách Zalo PC / Telegram Desktop (`src/`):**
  - **Header phía trên (`src/render/header.ts`):** Bộ lọc hộp thư chung (`Tất cả`, `Zalo`, `Telegram`, `Chưa đọc`) với huy hiệu thông báo giới hạn tối đa **`99+`** (loại trừ kênh/nhóm đã tắt thông báo), menu **dropdown chọn & quản lý đa tài khoản** (chọn lọc theo tài khoản, xem trạng thái trực tuyến, đồng bộ/kết nối lại, gỡ tài khoản) và nút **`+ Thêm tài khoản`** đặt ngay cạnh dropdown.
  - **Cột 1 (Unified Conversations):** Danh sách hội thoại **gộp chung cả Zalo và Telegram** theo thời gian thực (đồng bộ đầy đủ toàn bộ hội thoại Telegram kể cả kho lưu trữ & bot), ảnh đại diện tròn thật của từng liên hệ/nhóm/bot, chấm xanh trực tuyến, biểu tượng tắt tiếng (`isMuted`) + huy hiệu xám tối đa `99+`, ghim hội thoại, chỉ báo đang nhập (`Đang nhập...`), tìm kiếm nhanh (`Ctrl+K`) kết hợp tìm kiếm trực tiếp trên máy chủ Telegram (`@username`, bot, nhóm) và gắn thẻ phân loại.
  - **Cột 2 (Native Chat View):** Nền hội thoại tối có hoa văn đặc trưng (gọn sạch khi chưa chọn hội thoại), gom nhóm tin nhắn liên tiếp kèm ảnh đại diện thành viên nhóm, tên người gửi phân 7 màu, hiển thị định dạng văn bản giàu ngữ cảnh của Telegram (**in đậm**, *in nghiêng*, gạch chân/gạch ngang, spoiler bấm để mở, trích dẫn khối, `` `mã code` `` bấm để sao chép nhanh, liên kết `t.me` mở thẳng trong ứng dụng, lệnh `/command` và `@mention` bấm được), hiển thị nội tuyến ảnh, **GIF động lặp (MP4)**, **sticker tĩnh & video sticker (WebM)**, video, tin nhắn thoại (OGG) và trình xem ảnh phóng to (`Lightbox`), dấu tick gửi/nhận/đã xem, trích dẫn trả lời (`Reply`) bấm nhảy về tin gốc, thanh thả cảm xúc nhanh kèm nút **`+` mở toàn bộ 73+ cảm xúc chính thức từ Telegram**, ngăn kéo media 3 tab **`Emoji | Sticker | GIF`** đồng bộ trực tiếp bộ nhãn dán đã cài/yêu thích/gần đây và tìm kiếm GIF `@gif` trực tiếp từ máy chủ Telegram, đính kèm ảnh/tệp hoặc dán ảnh trực tiếp từ clipboard (`Ctrl+V`) trên cả Zalo và Telegram.
  - **Tương tác Telegram Bot bản địa:** Hỗ trợ đầy đủ nút bấm nội tuyến (**Inline Keyboard**: callback cập nhật menu tại chỗ theo thời gian thực qua `UpdateEditMessage`, thông báo toast/hộp thoại alert từ `BotCallbackAnswer`, mở URL/WebApp/Game, sao chép văn bản, nút có màu theo Bot API), bàn phím trả lời cố định (**Reply Keyboard** kèm nút bật/tắt bàn phím dưới ô nhập), nút **`Menu` (`/`)** liệt kê danh sách lệnh của bot (`fetchFullUser`), nút mở **Bot WebApp**, thẻ giới thiệu bot và thanh **`Bắt đầu (/start)`** cho bot mới.
- **Đồng bộ Realtime, Thư viện Tương tác & Media Cache (`ztmedia://` có hỗ trợ HTTP `Range` 206 & `ztsync://`):**
  - **Telegram Realtime & Full Library (`src-tauri/src/telegram_bridge.js`):** Móc trực tiếp vào luồng sự kiện Worker Telegram WebA (`updateMessage`, `updateChatLastMessage`, `updateMessageReactions`, `updateChatTypingStatus`, `updateUserStatus`, `updateChatNotifySettings`, `updateEntities`, `deleteMessages`) với phân trang tải đủ toàn bộ danh sách hội thoại (chính + lưu trữ), hỗ trợ đầy đủ API Bot (`answerCallbackButton`, `startBot`, `fetchFullUser`, `requestWebView`, `requestSimpleWebView`, `getChatByUsername`) và đồng bộ thư viện tương tác (`fetchAvailableReactions`, `fetchStickerSets`, `fetchRecentStickers`, `fetchFavoriteStickers`, `fetchStickers`, `fetchSavedGifs`, `searchGifs`).
  - **Telegram Avatars & Inline Media:** Tải bất đồng bộ ảnh đại diện tài khoản/hội thoại/thành viên nhóm và ảnh/sticker/GIF/video/voice nội tuyến về bộ đệm đĩa cục bộ (`bridge-data/media/`) phục vụ qua giao thức `ztmedia://`, tự động dọn dẹp theo LRU nền khi vượt ngưỡng 200 MB / 1.500 tệp (giữ nguyên avatar `av_*`).
  - **Zalo Realtime (`sidecar/zalo-adapter.mjs` via `zca-js`):** Quét mã QR hoặc `Cookie + IMEI`, lắng nghe WebSocket cho tin nhắn, thả cảm xúc (`reaction` / `old_reactions`), trạng thái đang nhập (`typing`), đã xem (`seen_messages`), thu hồi (`undo`), hỗ trợ trả lời trích dẫn, thả cảm xúc và gửi ảnh/tệp đính kèm.
- **Cấu trúc mã nguồn phân tách theo trách nhiệm:**
  - `src/`: `main.ts` (điều phối sự kiện & lifecycle), `state.ts` (trạng thái & gom render `requestAnimationFrame` theo vùng), `api.ts` (lớp gọi IPC có kiểu dữ liệu), `utils.ts`, `emoji.ts`, `icons.ts`, `types.ts`, và `src/render/` (`avatar.ts`, `header.ts`, `conversations.ts`, `chat.ts`, `media-drawer.ts`, `overlays.ts`).
  - `sidecar/`: `server.mjs` (JSON-RPC router), `store.mjs` (lưu JSON nén ghi bất đồng bộ atomic), `telegram-sync.mjs` (xử lý đồng bộ & rollback cảm xúc Telegram), `zalo-adapter.mjs` & `image-meta.mjs`.
  - `src-tauri/src/`: `lib.rs` (custom schemes `ztmedia://`/`ztsync://` & LRU cache pruner), `webview_host.rs`, `telegram_bridge.js`, `commands.rs`, `sidecar.rs`, `config.rs`.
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

# Build file thực thi release (src-tauri/target/release/zalo-telegram-desktop.exe)
pnpm tauri build --no-bundle
```

## Lưu ý sử dụng

- Kết nối Zalo cá nhân qua `zca-js` sử dụng giao thức không chính thức; nên kiểm thử trước với tài khoản phụ.
- Dữ liệu phiên đăng nhập và bộ đệm media cục bộ được lưu riêng trên máy người dùng (`%LOCALAPPDATA%\com.workspace.zalotelegram`) và đã được loại trừ khỏi Git trong `.gitignore`.
