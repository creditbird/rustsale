# ⚙️ Hướng Dẫn Sử Dụng: Cài Đặt Hệ Thống & Quản Lý Kênh Kết Nối (Settings)

> 💡 **Tổng quan:** Phân hệ **Cài Đặt Hệ Thống (Settings)** của **RSale** là nơi quản lý toàn bộ kết nối tài khoản 4 kênh (**Zalo** qua `zca-rl`, **WhatsApp** qua `wa-rl`, **Facebook Fanpage**, **Email SMTP**), cấu hình thông báo/âm thanh, kiểm tra trạng thái lắng nghe thời gian thực và quản lý bản quyền thiết bị (HWID License).

---

## 📸 Giao Diện Cài Đặt Hệ Thống

![Cài Đặt Hệ Thống RSale](./images/12_cai_dat_he_thong.png)

---

## 📌 Hướng Dẫn Thao Tác Chi Tiết

### 1. Menu Điều Hướng "Cài Đặt Hệ Thống"
* Nhấp vào mục cuối cùng trên thanh sidebar bên trái để mở bảng cấu hình hệ thống.

---

### 2. Khu Vực Quản Lý Kênh & Tài Khoản Kết Nối
* Khẩu hiệu vận hành: *"Kết nối tài khoản một lần và tái sử dụng an toàn trên Hội thoại và Tiếp cận"*.
* Đảm bảo tính bảo mật tuyệt đối nhờ cơ chế lưu trữ mã hóa Keyring Vault cục bộ trên máy tính của bạn.

---

### 3. Các Tab Kênh Kết Nối
Chuyển đổi giữa các kênh liên kết:
* **💬 Zalo:** Quản lý các tài khoản Zalo cá nhân được kết nối vào hệ thống.
* **✉️ Email:** Quản lý tài khoản gửi thư SMTP (Gmail, Outlook, Resend, Amazon SES).
* **🌐 Facebook:** Kết nối Access Token Fanpage Facebook và quản lý quyền Page.
* **📱 WhatsApp:** Quản lý kết nối tài khoản WhatsApp qua mã QR (worker thuần Rul `wa-rl`).

---

### 4. Thao Tác Thêm Tài Khoản Mới
* **Nút `+ Add Zalo account` (Kèm biểu tượng mã QR):**
  * Nhấp vào nút này để mở cửa sổ quét mã QR.
  * Mở ứng dụng Zalo trên điện thoại của bạn -> Chọn tính năng quét mã QR -> Quét mã trên màn hình máy tính -> Xác nhận đăng nhập.
  * Hệ thống sẽ tự động bắt phiên và lưu trữ phiên đăng nhập vĩnh viễn.
* **Nút `Refresh`:** Kiểm tra lại tình trạng kết nối của tất cả các tài khoản.

---

### 5. Thẻ Trạng Thái Tài Khoản & Realtime Listener
* **Thông tin tài khoản:** Avatar, Tên đại diện (Ví dụ: `Hello World`) và Mã IMEI định danh phiên kết nối.
* **Huy hiệu sức khỏe kết nối:**
  * `Authentication Valid`: Phiên đăng nhập hợp lệ, không bị hết hạn.
  * `Runtime Connected`: Đã kết nối thành công với máy chủ tin nhắn.
* **Dòng thông báo:** `✓ Realtime listener is operational`: Bộ máy lắng nghe tin nhắn đến đang hoạt động hoàn hảo, đảm bảo khi có khách nhắn tin vào Zalo điện thoại thì app máy tính sẽ nhận được ngay tức thì.
* **Nút chức năng:**
  * `Verify`: Kiểm tra lại kết nối.
  * `Delete` (Màu đỏ): Hủy liên kết tài khoản khỏi máy tính khi cần đổi tài khoản khác.

---

> [!IMPORTANT]
> **Bản quyền, Sao lưu & Tự động hoá:** Bản quyền được gắn định danh phần cứng (`HWID`, quản lý qua `rsale-license-worker`). Bạn có thể sao lưu/khôi phục dữ liệu CRM an toàn bằng tệp `.rsbak` (`rsale-cli backup` / `rsale-cli restore`) và tự động hoá toàn bộ tác vụ qua [`rsale-cli`](../v4/rul-cli.md) hoặc [`rsale-mcp`](../v4/rul-mcp.md).
