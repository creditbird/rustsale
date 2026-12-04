# RustSale v3: thiết kế giao diện (theo OpenMausBot DESIGN.md)

Nguồn: file thiết kế của dự án MausBot (OpenMausBot DESIGN.md). Tài liệu này đổi các quy tắc đó sang **NSH TSX**:
không có file cấu hình Tailwind, màu chỉ đến từ `app/theme.json`, class là chuỗi Tailwind được NSH đọc lúc chạy
(giá trị tuỳ ý như `rounded-[8px]`, `w-[340px]`, `border-l-[0.5px]` dùng được).

Hai bảng màu: **Daylight** (sáng) và **Midnight** (tối). Cùng một tên token, hai giá trị. Màn hình không bao giờ viết mã màu.

## 1. Quy tắc

1. **Một nút chính mỗi màn.** Nút chính là viên thuốc màu mực (`variant="primary"`), không phải màu nhấn. Các nút còn lại là `secondary` hoặc `ghost`. Bộ lọc dùng `Chip`, không dùng nút chính để báo "đang chọn".
2. **Hover = mực 6%, nhấn = mực 8%** (`hover:bg-ink/6 active:bg-ink/8`), đang chọn = mực 8%. Màu nhấn (`accent`) hiếm khi dùng.
3. **Bo góc:** nút viên thuốc; dòng 6; ô nhập 8; thẻ và menu 12; hộp thoại 16 (`rounded-(--radius-dialog)`); bong bóng chat 18; ô soạn tin 22.
4. **Cỡ:** chiều cao điều khiển 24/28/32/36. Chữ thân 13/18, meta 12, tiêu đề mục 15, tiêu đề hộp thoại 17, tiêu đề trang 20. Độ đậm 400/500/600.
5. **Chữ thường theo câu** ("Tạo kịch bản", không "TẠO KỊCH BẢN"). Nhãn ngắn, rõ, không viết tắt khó hiểu.
6. **Icon Lucide 16px, trần** (không nền màu, không khung). Nạp bằng `Icon`, đổi màu bằng `tint-<token>`. Icon trang trí có `importantForAccessibility="no"`.
7. **Chỉ vật nổi mới có bóng** (menu, hộp thoại, toast): `shadow-lg`. Mọi thứ khác phẳng, viền 1px `hairline`/`edge`; các vùng liền nhau gặp ở đường 0.5px (`border-r-[0.5px] border-edge`).
8. **Không thẻ trong thẻ.** Trong thẻ hoặc hộp thoại, nhóm con dùng nền `bg-inset`, không thêm viền.
9. **Vòng focus luôn thấy** (`FOCUS` trong `ui/recipes.ts`). Hộp thoại xác nhận xoá: nút **Huỷ** có `autoFocus`; nút xoá là `destructive`.
10. **Mỗi danh sách có 3 trạng thái:** đang tải (`LoadingState`), rỗng (`EmptyState` có gợi ý), lỗi (`ErrorState` có "Thử lại").
11. **Nút hành động nằm trong trang** (`Page actions`), không nhét vào thanh tiêu đề cửa sổ. Không đặt huy hiệu đếm ở đầu sidebar.
12. **Vừa cửa sổ nhỏ nhất 960x600.** Chữ dài dùng `truncate` kèm `min-w-0` ở cha; vùng cuộn dùng `min-h-0 flex-1`; hộp thoại có `max-h-full`.

## 2. Bố cục ba vùng (`app/Shell.tsx`)

| Vùng | Vai trò | Nền | Ranh giới |
|---|---|---|---|
| Sidebar | điều hướng, bản quyền | `bg-panel` | đường 0.5px bên phải |
| Vùng làm việc | màn đang mở (`Page`) | `bg-app` | |
| Bảng chi tiết | thông tin của mục đang chọn (`DetailPanel`, 340px) | `bg-panel` | đường 0.5px bên trái |

## 3. Bảng token (`app/theme.json`)

| Token | Daylight | Midnight | Dùng cho |
|---|---|---|---|
| `app` | #fcfcfc | #121212 | nền vùng làm việc, ô nhập |
| `panel` | #f5f5f5 | #0e0e0e | sidebar, bảng chi tiết |
| `card` | #efefef | #1f1f1f | thẻ |
| `raised` / `raised-hover` | #e4e4e4 / #d8d8d8 | #202020 / #2c2c2c | bề mặt nổi hơn thẻ |
| `inset` | #e9e9e9 | #1b1b1b | nhóm con trong thẻ hoặc hộp thoại |
| `control` | #e3e3e3 | #282828 | nền điều khiển |
| `menu` | #ffffff | #1f1f1f | menu, hộp thoại, toast |
| `menu-hover` / `menu-active` | mực 6% / 8% | mực 6% / 8% | dòng trong menu |
| `composer` | #ffffff | #1f1f1f | ô soạn tin |
| `ink` | #1c1c1c | #f5f5f5 | chữ chính, nút chính |
| `ink-secondary` | mực 68% | mực 66% | chữ phụ, meta |
| `ink-tertiary` | mực 65% | mực 57% | placeholder |
| `hairline` | mực 24% | #383838 | viền ô nhập |
| `edge` | mực 12% | mực 6% | viền thẻ, đường chia vùng |
| `accent` / `accent-text` / `accent-ink` | #126fd4 / #0b69cc / #ffffff | #1084fe / #7fc0ff / #ffffff | màu nhấn (hiếm) |
| `focus` | #0b6dd3 | #459ffe | vòng focus, viền ô đang gõ |
| `success` / `warning` / `danger` | #007a44 / #9c5b00 / #cd2834 | #38d591 / #ff9800 / #ff5667 | trạng thái |
| `*-ink` | #ffffff | tối, riêng success và warning | chữ trên nền trạng thái |
| `bubble-user` / `bubble-user-ink` | #1c1c1c / #fcfcfc | #5a5a5a / #f5f5f5 | bong bóng tin gửi đi |
| `qr-plate` | #ffffff | #ffffff | nền trắng riêng sau mã QR (xem ngoại lệ bên dưới) |

Độ trong suốt dùng hậu tố: `bg-ink/6`, `border-success/30`, `bg-danger/10`. Cần token mới: thêm vào **cả** `light` và `dark` trong `theme.json`, không thêm màu thô vào TSX.

Ghi chú: font hiện là Inter (Geist chưa được đóng gói trong app); đổi sau khi Nakroth duyệt.

### Ngoại lệ hợp lệ: mã QR luôn nằm trên nền trắng

Mã QR (đăng nhập Zalo, WhatsApp, thanh toán giấy phép) phải quét được bằng điện thoại ở cả hai chế độ. Camera cần chấm tối trên nền sáng và một vùng lề trống quanh mã, nên ở chế độ tối mã **không** theo `bg-app`/`bg-card`. Dùng token `qr-plate` (trắng ở cả Sáng và Tối), `p-3` hoặc `p-4` làm lề, bo 8px và viền `border-edge`:

```tsx
<Image src={qr()} class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4" />
```

Đây là ngoại lệ duy nhất của quy tắc "mọi màu theo token chủ đề", cùng loại với logo bên thứ ba (giữ nguyên màu thương hiệu). Không dùng `qr-plate` cho thứ khác.

## 4. Thư viện thành phần (`app/ui`)

| Thành phần | Dùng khi | Ghi chú |
|---|---|---|
| `Page({title, subtitle, actions})` | khung của mọi màn | tiêu đề 20px, hành động bên phải |
| `DetailPanel`, `Section` | vùng thứ ba, nhóm có tiêu đề | |
| `Button` (primary/secondary/ghost/destructive, sm/md, `icon`) | hành động | tối đa một `primary` mỗi màn |
| `IconButton({label, icon})` | hành động chỉ có icon | bắt buộc có `label` (đọc màn hình) |
| `Chip` | lọc, chọn một trong vài | không phải nút chính |
| `Tabs` (`line`/`pill`) | chuyển mục của cùng một nơi | phím mũi tên |
| `Input`, `Select`, `Checkbox` | biểu mẫu | `Input` có `masked`, `autoFocus` |
| `DataTable<T>` | bảng nhiều cột | |
| `Badge` | trạng thái ngắn | neutral/success/warning/danger/accent |
| `Modal` | hộp thoại | 420px mặc định; truyền `class` cho hộp rộng |
| `Toast` | báo kết quả | qua `notify`/`report` |
| `LoadingState`, `EmptyState`, `ErrorState`, `Skeleton` | ba trạng thái | |
| `FOCUS`, `PRESS`, `ROW`, `FIELD`, `CARD`, `POPUP` (`ui/recipes.ts`) | ghép class cho thành phần mới | |

## 5. Kiểm tra trước khi mở PR

- `git grep -nE "#[0-9a-fA-F]{3,8}\b|rgb\(|bg-(white|black)|text-(white|black)" -- app ':!app/theme.json'` không ra dòng nào.
- Không còn token cũ (`text-muted-foreground`, `bg-background`, `bg-primary`, `border-border`…).
- Mở màn ở sáng và tối, 1280x800 và 960x600, bằng `app/shots` (xem `docs/v3/phase-b-guide.md`).
