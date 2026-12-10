# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một cửa sổ.

## Kiến trúc & Tính năng chính

- **Giao diện 3 cột thống nhất (`src/`):**
  - **Cột 1 (Account Rail):** Quản lý đa tài khoản Zalo & Telegram, bộ lọc hộp thư chung (`Tất cả hội thoại`, `Zalo`, `Telegram`, `Chưa đọc`), trạng thái kết nối trực tiếp và đồng hồ đo RAM thời gian thực (`Private MB` / `Working Set MB`).
  - **Cột 2 (Unified Conversations):** Danh sách hội thoại gộp chung theo thời gian thực, tìm kiếm nhanh (`Ctrl+K`), lọc theo cá nhân/nhóm/chưa đọc, gắn thẻ phân loại (`VIP`, `Kỹ thuật`...).
  - **Cột 3 (Workspace / Chat View):** Khung đọc và trả lời tin nhắn thống nhất, hoặc khung phiên Telegram Web cô lập theo từng tài khoản.
- **Luồng `+ Thêm tài khoản` linh hoạt:**
  - **Zalo:** Quét mã QR trực tiếp (`zca-js`) hoặc nhập `Cookie + IMEI`, tự lưu phiên và đồng bộ bạn bè, nhóm, tin nhắn realtime qua WebSocket.
  - **Telegram (3 chế độ):**
    1. **Quét mã QR nhanh (mặc định):** Mở trực tiếp mã QR chính thức của Telegram trong vùng WebView2 cô lập (`profiles/tg_web_*`), **không cần nhập `API ID` hay `API Hash`**, tự đồng bộ số tin chưa đọc lên thanh tài khoản.
    2. **MTProto QR:** Đăng nhập QR qua giao thức MTProto (`telegram` / GramJS) để gộp từng hội thoại vào Cột 2.
    3. **SĐT + OTP (+ 2FA):** Đăng nhập MTProto bằng số điện thoại.
- **Bảo mật & Tối ưu tài nguyên:**
  - Giao tiếp giữa Rust và Node.js sidecar qua ống dẫn `stdin`/`stdout` NDJSON cục bộ (`CREATE_NO_WINDOW`, không mở cổng mạng).
  - Tauri IPC (`src-tauri/capabilities/default.json`) chỉ cấp quyền cho `"webviews": ["shell"]`; các child WebView2 bên ngoài không có quyền gọi Tauri IPC và bị giới hạn tên miền nghiêm ngặt.
  - Tự động dọn toàn bộ tiến trình con khi đóng ứng dụng.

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
- Dữ liệu phiên đăng nhập cục bộ được lưu riêng trên máy người dùng (`%LOCALAPPDATA%\com.workspace.zalotelegram`) và đã được loại trừ khỏi Git trong `.gitignore`.
