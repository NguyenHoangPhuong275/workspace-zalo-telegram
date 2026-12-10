# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một giao diện bản địa thống nhất.

## Kiến trúc & Tính năng chính

- **Giao diện 3 cột bản địa phong cách Zalo PC / Telegram Desktop (`src/`):**
  - **Cột 1 (Account Rail):** Quản lý đa tài khoản Zalo & Telegram, bộ lọc hộp thư chung (`Tất cả hội thoại`, `Zalo`, `Telegram`, `Chưa đọc`), huy hiệu thông báo giới hạn tối đa **`99+`** (loại trừ kênh/nhóm đã tắt thông báo khỏi tổng báo đỏ/xanh), bộ biểu tượng vector SVG (`src/icons.ts`), và đồng hồ đo RAM thời gian thực (`Private MB` / `Working Set MB`).
  - **Cột 2 (Unified Conversations):** Danh sách hội thoại **gộp chung cả Zalo và Telegram** theo thời gian thực với ảnh đại diện tròn thật của từng liên hệ/nhóm, chấm xanh trực tuyến, biểu tượng tắt tiếng (`isMuted`) + huy hiệu xám tối đa `99+`, ghim hội thoại, chỉ báo đang nhập (`Đang nhập...`), tìm kiếm nhanh (`Ctrl+K`) và gắn thẻ phân loại.
  - **Cột 3 (Native Chat View):** Nền hội thoại tối có hoa văn đặc trưng, gom nhóm tin nhắn liên tiếp kèm ảnh đại diện thành viên nhóm, tên người gửi phân 7 màu, hiển thị nội tuyến ảnh, **GIF động lặp (MP4)**, **sticker tĩnh & video sticker (WebM)**, video, tin nhắn thoại (OGG) và trình xem ảnh phóng to (`Lightbox`), dấu tick gửi/nhận/đã xem, trích dẫn trả lời (`Reply`) bấm nhảy về tin gốc, thanh thả cảm xúc nhanh kèm nút **`+` mở toàn bộ 73+ cảm xúc chính thức từ Telegram**, ngăn kéo media 3 tab **`Emoji | Sticker | GIF`** đồng bộ trực tiếp bộ nhãn dán đã cài/yêu thích/gần đây và tìm kiếm GIF `@gif` trực tiếp từ máy chủ Telegram, đính kèm ảnh/tệp hoặc dán ảnh trực tiếp từ clipboard (`Ctrl+V`) trên cả Zalo và Telegram.
- **Đồng bộ Realtime, Thư viện Tương tác & Media Cache (`ztmedia://` có hỗ trợ HTTP `Range` 206 & `ztsync://`):**
  - **Telegram Realtime & Full Library:** Móc trực tiếp vào luồng sự kiện Worker Telegram WebA (`updateMessage`, `updateChatLastMessage`, `updateMessageReactions`, `updateChatTypingStatus`, `updateUserStatus`, `updateChatNotifySettings`, `updateEntities`, `deleteMessages`) và đồng bộ toàn bộ thư viện tương tác (`fetchAvailableReactions`, `fetchStickerSets`, `fetchRecentStickers`, `fetchFavoriteStickers`, `fetchStickers`, `fetchSavedGifs`, `searchGifs`) về kho lưu cục bộ.
  - **Telegram Avatars & Inline Media:** Tải bất đồng bộ ảnh đại diện tài khoản/hội thoại/thành viên nhóm và ảnh/sticker nội tuyến về bộ đệm đĩa cục bộ (`bridge-data/media/`) phục vụ trực tiếp qua giao thức `ztmedia://` không mở cổng mạng.
  - **Zalo Realtime (`zca-js`):** Quét mã QR hoặc `Cookie + IMEI`, lắng nghe WebSocket cho tin nhắn, thả cảm xúc (`reaction` / `old_reactions`), trạng thái đang nhập (`typing`), đã xem (`seen_messages`), thu hồi (`undo`), hỗ trợ trả lời trích dẫn, thả cảm xúc và gửi ảnh/tệp đính kèm.
- **Bảo mật, Khởi động tức thì & Tối ưu tài nguyên:**
  - **Khởi động song song không màn hình đen:** Tiến trình `node.exe` sidecar khởi chạy song song trên luồng nền trong lúc tạo WebView2, hiển thị cửa sổ ngay khi khung giao diện đã vẽ hoàn chỉnh (`~550–670 ms`).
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
- Dữ liệu phiên đăng nhập và bộ đệm ảnh cục bộ được lưu riêng trên máy người dùng (`%LOCALAPPDATA%\com.workspace.zalotelegram`) và đã được loại trừ khỏi Git trong `.gitignore`.
