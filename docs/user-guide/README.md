# 🚀 RSale — Cẩm Nang Hướng Dẫn Sử Dụng Toàn Tập

> 💡 **Chào mừng bạn đến với RSale v4!**
> Hệ thống CRM & Hội thoại đa kênh native (GTK 4 / NSH `0.10.1` + thuần Rul `v1.3.1`), kết hợp **quản trị phễu bán hàng local-first**, **nhắn tin 4 kênh** (Zalo, WhatsApp, Facebook Messenger, Email), **quét Google Maps tự động**, và **tự động hoá CLI (`rsale-cli`) + MCP (`rsale-mcp`)**.

---

## 📑 Mục Lục Tài Liệu Hướng Dẫn (Dành cho Notion)

Bạn có thể sao chép toàn bộ thư mục này hoặc từng bài viết dưới đây để dán trực tiếp vào trang quản trị nội bộ trên Notion:

| STT | Phân Hệ Chức Năng | Tên File Tài Liệu | Nội Dung Trọng Tâm |
| :---: | :--- | :--- | :--- |
| **01** | **Bảng Điều Khiển Hệ Thống** | [`01_bang_dieu_khien.md`](./01_bang_dieu_khien.md) | Đo lường KPI doanh thu, phễu bán hàng, cơ hội thành công |
| **02** | **Quét Google Maps Tự Động** | [`02_quet_google_maps.md`](./02_quet_google_maps.md) | Cào dữ liệu doanh nghiệp địa phương, chống chặn IP CloakBrowser |
| **03** | **Quản Lý Khách Hàng Tiềm Năng** | [`03_khach_hang_tiem_nang.md`](./03_khach_hang_tiem_nang.md) | Quản lý Leads, bộ lọc trạng thái, nhập `.csv`/`.xlsx` và xuất `.csv` |
| **04** | **Quản Lý Danh Mục & Thẻ Tag** | [`04_quan_ly_danh_muc.md`](./04_quan_ly_danh_muc.md) | Phân nhóm ngành nghề, chiến dịch cào, quản lý tag khách |
| **05** | **Hội Thoại Đa Kênh (Omnichannel)** | [`05_hoi_thoai_da_kenh.md`](./05_hoi_thoai_da_kenh.md) | Hợp nhất tin nhắn Zalo, WhatsApp, Facebook, Email về 1 màn hình |
| **06** | **Facebook Hub** | [`06_facebook_hub.md`](./06_facebook_hub.md) | Quản lý Fanpage, lên lịch bài đăng đa định dạng, auto-comment |
| **07** | **Chiến Dịch Tiếp Cận Zalo** | [`07_tiep_can_zalo.md`](./07_tiep_can_zalo.md) | Gửi tin nhắn Zalo hàng loạt, Spintax, chống khóa tài khoản |
| **08** | **Tiếp Cận Khách Hàng WhatsApp** | [`08_tiep_can_whatsapp.md`](./08_tiep_can_whatsapp.md) | Quản lý chiến dịch WhatsApp đa tài khoản, đo lường tỉ lệ đọc |
| **09** | **Tiếp Cận Khách Hàng Email** | [`09_tiep_can_email.md`](./09_tiep_can_email.md) | Quản lý máy chủ SMTP, gửi Cold Email, cá nhân hóa biến số |
| **10** | **Quy Trình Bán Hàng (Kanban)** | [`10_quy_trinh_ban_hang.md`](./10_quy_trinh_ban_hang.md) | 5 bước chuyển đổi: Tiềm năng -> Demo -> Báo giá -> Đàm phán -> Chốt |
| **11** | **Danh Bạ Khách Hàng Đã Chốt** | [`11_danh_ba_da_chot.md`](./11_danh_ba_da_chot.md) | Lưu trữ khách hàng chuyển đổi thành công, chăm sóc tái mua |
| **12** | **Cài Đặt Hệ Thống & Bản Quyền** | [`12_cai_dat_he_thong.md`](./12_cai_dat_he_thong.md) | Kết nối 4 kênh (Zalo/WA/FB/Email), thông báo, sao lưu `.rsbak`, CLI/MCP & HWID |

---

## ⚡ Hướng Dẫn Sao Chép Vào Notion Trong 1 Bước

1. Mở trang Notion của bạn.
2. Mở file Markdown tương ứng (ví dụ: `01_bang_dieu_khien.md`).
3. Nhấn `Ctrl + A` (chọn tất cả) -> `Ctrl + C` (sao chép).
4. Nhấn `Ctrl + V` vào trang Notion. Toàn bộ Heading, Bảng, Callout, Tip và Danh sách sẽ tự động giữ nguyên cấu trúc.
5. Kéo thả file ảnh tương ứng trong thư mục `docs/user-guide/images/` vào khối hình ảnh trong Notion.

> **Screenshots policy:** Guide screenshots are generated exclusively with `app/shots/run.sh` using synthetic sample data and must never be captured from a live RSale instance.
