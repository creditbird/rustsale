# Hướng dẫn tích hợp PayOS Payment Webhook an toàn với Supabase

Tài liệu này hướng dẫn triển khai **PayOS Webhook** cho RSale thông qua **Supabase Edge Function (`payos-webhook`)** có xác thực chữ ký **HMAC-SHA256** theo chuẩn PayOS.

> **Lưu ý bảo mật:** Không bao giờ cấp `GRANT EXECUTE ... TO anon` trên `process_payment_webhook` hoặc `payos_webhook_receiver`. Toàn bộ các hàm xử lý thanh toán trong database chỉ được phép gọi qua `service_role` từ Edge Function sau khi đã xác thực chữ ký `PAYOS_CHECKSUM_KEY` hợp lệ.

---

## 1. Kiến trúc xác thực

1. Khách hàng tạo đơn hàng `pending` trong `public.payment_transactions` (trigger `enforce_payment_transaction_integrity` tự ép `amount`, `duration_days`, `status = 'pending'` theo `subscription_plans`).
2. Sau khi khách chuyển khoản thành công, PayOS gửi HTTP `POST` tới Edge Function:
   `https://<YOUR_SUPABASE_PROJECT_REF>.supabase.co/functions/v1/payos-webhook`
   (hoặc qua reverse proxy `https://api.example.com/functions/v1/payos-webhook`).
3. `supabase/functions/payos-webhook/index.ts`:
   - Kiểm tra đủ biến môi trường (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PAYOS_CHECKSUM_KEY`) — thiếu sẽ fail-closed `500`.
   - Chỉ chấp nhận `POST` với body `<= 1 MiB`.
   - Chuẩn hoá `payload.data` theo thứ tự khóa tăng dần (`k=v&...`, chuyển `null`/`undefined`/`"null"`/`"undefined"` thành `""`, sắp xếp đệ quy object/array) và xác thực chữ ký `payload.signature` bằng HMAC-SHA256 (64 ký tự hex, so sánh constant-time) **trước mọi xử lý** (trả `401` nếu sai).
   - Hỗ trợ test ping có chữ ký hợp lệ khi `data.orderCode` rỗng.
   - Gọi `public.process_payment_webhook` bằng `service_role` (kiểm tra `v_tx.status = 'pending'`, `p_amount >= v_tx.amount`, khoá dòng `FOR UPDATE`).
   - Trả `500` nếu RPC lỗi để PayOS tự retry.

---

## 2. Cấu hình Secrets trên Supabase

Thiết lập `PAYOS_CHECKSUM_KEY` lấy từ **PayOS Dashboard -> Kênh thanh toán -> Checksum Key**:

```bash
supabase secrets set PAYOS_CHECKSUM_KEY="<YOUR_PAYOS_CHECKSUM_KEY>"
```

(`SUPABASE_URL` và `SUPABASE_SERVICE_ROLE_KEY` được Supabase tự động cung cấp cho Edge Functions.)

---

## 3. Áp dụng Migration & Deploy Edge Function

```bash
# 1. Áp dụng migration bảo mật RLS & RPC
supabase db push

# 2. Deploy Edge Function (verify_jwt = false đã khai báo trong supabase/config.toml)
supabase functions deploy payos-webhook
```

Webhook URL của bạn sẽ là:
`https://<YOUR_SUPABASE_PROJECT_REF>.supabase.co/functions/v1/payos-webhook`

---

## 4. Cấu hình trên PayOS Dashboard

1. Đăng nhập **[PayOS Dashboard](https://payos.vn)** -> **Kênh thanh toán**.
2. Dán Webhook URL ở Bước 3 vào mục **Webhook URL** (ví dụ môi trường thử nghiệm: `https://example.com/functions/v1/payos-webhook`).
3. Nhấn **Lưu** và kiểm tra bằng nút **Test Webhook** — PayOS sẽ gửi ping có chữ ký hợp lệ và nhận `200 OK`.

---

## 5. Luồng hoạt động End-to-End

```mermaid
sequenceDiagram
    autonumber
    actor Customer as Khách hàng
    participant App as RSale App
    participant PayOS as PayOS
    participant Edge as Edge Function (payos-webhook)
    participant DB as Supabase DB

    Customer->>App: Chọn gói & tạo mã VietQR
    App->>DB: INSERT payment_transactions (trigger ép giá, duration_days, status='pending')
    DB-->>App: Trả về order_code & QR URL
    Customer->>PayOS: Quét QR & chuyển khoản
    PayOS->>Edge: POST /functions/v1/payos-webhook (kèm signature HMAC-SHA256)
    Edge->>Edge: Xác thực HMAC-SHA256 bằng PAYOS_CHECKSUM_KEY (401 nếu sai)
    Edge->>DB: service_role RPC process_payment_webhook (FOR UPDATE, kiểm tra amount >= v_tx.amount)
    DB-->>Edge: Cập nhật status='completed', paid_at=NOW(), gia hạn subscriptions
    Edge-->>PayOS: 200 OK
    App->>DB: Polling thấy status='completed' và kích hoạt gói
```

---

## 6. Khắc phục sự cố

- **Nhận `401 Invalid signature`:** Kiểm tra lại `PAYOS_CHECKSUM_KEY` trên Supabase Secrets phải khớp chính xác với Checksum Key của kênh thanh toán trên PayOS.
- **Nhận `500 Server configuration error`:** Thiếu một trong các secret bắt buộc (`PAYOS_CHECKSUM_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`).
- **Đơn hàng vẫn `pending` sau khi chuyển khoản:** Kiểm tra bảng `payment_transactions` xem số tiền khách chuyển có thấp hơn `amount` của gói hay không (`insufficient_amount`).
