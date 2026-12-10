# Zalo & Telegram Chat Hub

Ứng dụng desktop trên Windows (**Rust + Tauri v2 + WebView2 + Node.js Connector Sidecar**) giúp quản lý tài khoản và hội thoại của **Zalo** và **Telegram** trong cùng một cửa sổ.

## Kiến trúc & Tính năng chính

- **Giao diện 3 cột thống nhất (`src/`):**
  - **Cột 1 (Account Rail):** Quản lý đa tài khoản Zalo & Telegram, bộ lọc hộp thư chung (`Tất cả hội thoại`, `Zalo`, `Telegram`, `Chưa đọc`), trạng thái kết nối trực tiếp và đồng hồ đo RAM thời gian thực (`Private MB` / `Working Set MB`).
  - **Cột 2 (Unified Conversations):** Danh sách hội thoại **gộp chung cả Zalo và Telegram** theo thời gian thực, tìm kiếm nhanh (`Ctrl+K`), lọc theo cá nhân/nhóm/chưa đọc, gắn thẻ phân loại (`VIP`, `Kỹ thuật`...).
  - **Cột 3 (Unified Chat View):** Khung đọc lịch sử và gửi trả lời tin nhắn thống nhất cho cả hội thoại Zalo lẫn hội thoại Telegram (giống hệt nhau giữa 2 nền tảng, không tách giao diện web cũ).
- **Luồng `+ Thêm tài khoản` qua mã QR ngay trong Modal:**
  - **Zalo:** Quét mã QR trực tiếp trong modal (`zca-js`) hoặc nhập `Cookie + IMEI`, tự lưu phiên và đồng bộ bạn bè, nhóm, tin nhắn realtime qua WebSocket.
  - **Telegram:** Quét mã QR trực tiếp ngay trong modal (giống hệt Zalo, không cần nhập `API ID`, `API Hash` hay SĐT/OTP), phiên nền ẩn `1x1` tắt toàn bộ render DOM/media để tiết kiệm RAM và đồng bộ toàn bộ hội thoại & tin nhắn 2 chiều vào giao diện chung qua `ztsync://`.
- **Bảo mật, Khởi động tức thì & Tối ưu tài nguyên:**
  - **Khởi động song song không màn hình đen:** Tiến trình `node.exe` sidecar khởi chạy song song trên luồng nền trong lúc tạo WebView2, hiển thị cửa sổ ngay khi khung giao diện đã vẽ hoàn chỉnh (`0 ms` màn hình đen) và nạp phiên đồng bộ Telegram nền sau khi UI chính đã sẵn sàng.
  - **Đa profile trên chung một tiến trình WebView2 (`profile_identifier`):** Giao diện vỏ (`shell`) và toàn bộ các tài khoản Telegram WebView2 dùng chung một `data_directory` với `profile_identifier` 16-byte riêng biệt cho từng tài khoản — cô lập hoàn toàn cookie/IndexedDB/cache nhưng dùng chung duy nhất một cụm tiến trình Browser/GPU/Network của WebView2.
  - Giao tiếp giữa Rust và Node.js sidecar qua ống dẫn `stdin`/`stdout` NDJSON cục bộ (`CREATE_NO_WINDOW`, không mở cổng mạng).
  - Tauri IPC (`src-tauri/capabilities/default.json`) chỉ cấp quyền cho `"webviews": ["shell"]`; các child WebView2 bên ngoài không có quyền gọi Tauri IPC và bị giới hạn tên miền nghiêm ngặt (`telegram.org`, `t.me`).
  - Tự động dọn toàn bộ tiến trình con khi đóng ứng dụng và xóa dữ liệu profile WebView2 khi gỡ tài khoản.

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
