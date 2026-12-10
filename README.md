# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một giao diện bản địa thống nhất.

## Kiến trúc & Tính năng chính

- **Giao diện Header + 2/3 cột bản địa phong cách Zalo PC / Telegram Desktop (`src/`):**
  - **Header phía trên (`src/render/header.ts`):** Bộ lọc hộp thư chung (`Tất cả`, `Zalo`, `Telegram`, `Chưa đọc`) với huy hiệu thông báo giới hạn tối đa **`99+`** (loại trừ kênh/nhóm đã tắt thông báo), nút **Hiệu ứng âm thanh (`src/sound.ts`)** mở menu tùy chỉnh trực tiếp (bật/tắt, thanh âm lượng, 3 phong cách âm thanh tổng hợp Web Audio API: `Telegram Glass`, `Zalo Crisp`, `Êm dịu`, tách nhóm âm tin nhắn đến vs âm gửi/cảm xúc/nút Bot, nút nghe thử tức thì), menu **dropdown chọn & quản lý đa tài khoản** (chọn lọc theo tài khoản, xem trạng thái trực tuyến, đồng bộ/kết nối lại, gỡ tài khoản) và nút **`+ Thêm tài khoản`** đặt ngay cạnh dropdown.
  - **Cột 1 (Unified Conversations):** Danh sách hội thoại **gộp chung cả Zalo và Telegram** theo thời gian thực (đồng bộ đầy đủ toàn bộ hội thoại Telegram kể cả kho lưu trữ & bot), **dải thư mục Telegram (`fetchChatFolders`) + Lưu trữ**, nút **tạo hội thoại mới (`✎`)** tra cứu nhanh SĐT Zalo (`findUser`) hoặc `@username` Telegram, **menu chuột phải trên hội thoại** (Ghim/Bỏ ghim, Tắt/Bật thông báo, Đánh dấu chưa đọc/đã đọc, Lưu trữ, Thông tin hội thoại), ảnh đại diện tròn thật, chấm xanh trực tuyến, chỉ báo đang soạn tin 3 chấm động (cập nhật tại chỗ không dựng lại danh sách), tìm kiếm nhanh (`Ctrl+K`) kết hợp tìm kiếm máy chủ Telegram và gắn thẻ phân loại.
  - **Cột 2 (Native Chat View):** Nền hội thoại tối có hoa văn đặc trưng, **thanh tin nhắn đã ghim (`Pinned Banner`)** bấm chuyển giữa các tin ghim, **tìm kiếm trong hội thoại (`Ctrl+F`)** kết hợp tìm trực tiếp trên máy chủ Telegram, **tự động tải thêm tin nhắn cũ** khi cuộn lên đầu, **menu chuột phải / nút `⋯` trên tin nhắn** (Trả lời, **Chỉnh sửa tin nhắn đã gửi**, **Chuyển tiếp đa hội thoại** kể cả chéo Zalo ↔ Telegram, Ghim/Bỏ ghim, Sao chép, **Thu hồi / Xóa cho mọi người / Xóa phía tôi**), định dạng văn bản Telegram đầy đủ (**in đậm**, *in nghiêng*, gạch chân/gạch ngang, spoiler, trích dẫn khối, `` `code` `` bấm sao chép, liên kết `t.me`, `/command`, `@mention`), hiển thị nội tuyến ảnh nét cao (`800px` Telegram `?size=x` & ảnh gốc HD Zalo `hdUrl`/`oriUrl`), GIF/sticker tĩnh & video/video/voice, **Trình xem ảnh HD toàn màn hình (`Pro Lightbox`)** tự tải bản gốc Full HD (`fetchFullMedia`), phóng to/thu nhỏ (`25%–450%` bằng cuộn chuột, bấm đúp hoặc nút), kéo di chuyển ảnh, xoay 90°, duyệt ảnh trước/sau (`←`/`→`), hiển thị độ phân giải thực và tải ảnh xuống, **bong bóng trạng thái đang soạn tin/gửi ảnh/ghi âm theo thời gian thực** cho cả Zalo (nhận diện đúng tên thành viên nhóm) và Telegram (`updateChatTypingStatus` + duy trì trực tuyến `updateIsOnline`), thả 73+ cảm xúc, **Tin nhắn nhanh (`⚡ Quick Replies`)** dùng chung Zalo & Telegram (tự đồng bộ từ Zalo `getQuickMessageList`), ngăn kéo **`Emoji | Sticker (Telegram + Zalo) | GIF`**, kéo-thả tệp (`Drag & Drop`), dán ảnh (`Ctrl+V`) và gửi trạng thái đang nhập (`typing`).
  - **Cột 3 trượt bên phải (`src/render/info-drawer.ts`):** Thanh thông tin chi tiết hội thoại gồm hồ sơ, mô tả/bio, liên kết mời, nút thao tác nhanh (Tắt/Bật TB, Ghim, Tìm, Lưu trữ) và 5 tab **`Thành viên | Ảnh/Video | Tệp | Liên kết | Tin ghim`**.
  - **Tương tác Telegram Bot bản địa:** Hỗ trợ đầy đủ **Inline Keyboard** (callback cập nhật tại chỗ qua `UpdateEditMessage`, toast/alert `BotCallbackAnswer`, mở URL/WebApp/Game, sao chép, nút có màu Bot API), **Reply Keyboard** cố định kèm nút bật/tắt, nút **`Menu` (`/`)** liệt kê lệnh bot (`fetchFullUser`), nút **Bot WebApp**, thẻ giới thiệu bot và **`Bắt đầu (/start)`**.
- **Đồng bộ Realtime, Thư viện Tương tác & Media Cache (`ztmedia://` có hỗ trợ HTTP `Range` 206 & `ztsync://`):**
  - **Telegram Realtime & Full API (`src-tauri/src/telegram_bridge.js`):** Móc trực tiếp Worker Telegram WebA (`updateMessage`, `updateChatLastMessage`, `updateMessageReactions`, `updateChatTypingStatus`, `updateUserStatus`, `updateChatNotifySettings`, `updateChatPinned`, `updateEntities`, `deleteMessages`) với đầy đủ API hội thoại/tin nhắn (`editMessage`, `deleteMessages`, `forwardMessages`, `pinMessage`, `fetchPinnedMessages`, `toggleChatPinned`, `updateChatNotifySettings`, `toggleChatArchived`, `toggleDialogUnread`, `searchMessagesInChat`, `fetchChatFolders`, `fetchFullChat`, `fetchFullUser`, `fetchMembers`, `sendMessageAction`), API Bot (`answerCallbackButton`, `startBot`, `requestWebView`, `requestSimpleWebView`, `getChatByUsername`) và thư viện tương tác (`fetchAvailableReactions`, `fetchStickerSets`, `fetchRecentStickers`, `fetchFavoriteStickers`, `fetchStickers`, `fetchSavedGifs`, `searchGifs`).
  - **Telegram Avatars & Inline Media:** Tải bất đồng bộ ảnh đại diện tài khoản/hội thoại/thành viên nhóm và ảnh/sticker/GIF/video/voice nội tuyến về bộ đệm đĩa cục bộ (`bridge-data/media/`) phục vụ qua giao thức `ztmedia://`, tự động dọn dẹp theo LRU nền khi vượt ngưỡng 200 MB / 1.500 tệp (giữ nguyên avatar `av_*`).
  - **Zalo Realtime (`sidecar/zalo-adapter.mjs` via `zca-js`):** Quét mã QR hoặc `Cookie + IMEI`, lắng nghe WebSocket realtime và hỗ trợ đầy đủ thu hồi (`undo`), xóa (`deleteMessage`), chuyển tiếp (`forwardMessage`), ghim (`setPinnedConversations`), tắt tiếng (`setMute`), đánh dấu chưa đọc (`addUnreadMark`/`removeUnreadMark`), thông tin người dùng/nhóm & thành viên (`getUserInfo`/`getGroupInfo`/`getGroupMembersInfo`), tìm theo SĐT (`findUser`), đồng bộ tin nhắn nhanh (`getQuickMessageList`), tìm & gửi sticker Zalo (`searchSticker`/`getStickersDetail`/`sendSticker`), thả cảm xúc, trả lời trích dẫn, gửi trạng thái đang nhập và gửi ảnh/tệp đính kèm.
- **Cấu trúc mã nguồn phân tách theo trách nhiệm:**
  - `src/`: `main.ts` (điều phối sự kiện, Pro Lightbox & lifecycle tối ưu throttle/patch tại chỗ), `state.ts` (trạng thái & gom render `requestAnimationFrame` theo vùng), `sound.ts` (bộ tổng hợp âm thanh Web Audio API đa chủ đề), `api.ts` (lớp gọi IPC có kiểu dữ liệu), `utils.ts`, `emoji.ts`, `icons.ts`, `types.ts`, và `src/render/` (`avatar.ts`, `header.ts`, `conversations.ts`, `chat.ts`, `info-drawer.ts`, `context-menu.ts`, `media-drawer.ts`, `overlays.ts`).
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

# Build file thực thi release gọn gàng (src-tauri/target/release/zalo-telegram-hub.exe)
pnpm tauri build --no-bundle
```

## Lưu ý sử dụng

- Kết nối Zalo cá nhân qua `zca-js` sử dụng giao thức không chính thức; nên kiểm thử trước với tài khoản phụ.
- Dữ liệu phiên đăng nhập và bộ đệm media cục bộ được lưu riêng trên máy người dùng (`%LOCALAPPDATA%\com.workspace.zalotelegram`) và đã được loại trừ khỏi Git trong `.gitignore`.
