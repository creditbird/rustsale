# Hướng dẫn tích hợp SePay Payment Webhook an toàn với Supabase

Tài liệu này hướng dẫn triển khai **SePay Webhook** cho RSale thông qua **Supabase Edge Function (`sepay-webhook`)** có xác thực header `Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>` bằng so sánh constant-time.

> **Lưu ý bảo mật:** Không bao giờ cấp `GRANT EXECUTE ... TO anon` trên `process_payment_webhook` hoặc `sepay_webhook_receiver`. Chỉ Edge Function `sepay-webhook` (sau khi xác thực API Key hợp lệ) mới gọi `process_payment_webhook` bằng `service_role`.

---

## 1. Kiến trúc xác thực

1. Khách hàng tạo đơn hàng `pending` trong `public.payment_transactions` (trigger `enforce_payment_transaction_integrity` tự động tra `subscription_plans` để ép `amount`, `duration_days`, `status = 'pending'`).
2. Khi tiền vào tài khoản, SePay gửi HTTP `POST` kèm header `Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>` tới:
   `https://<YOUR_SUPABASE_PROJECT_REF>.supabase.co/functions/v1/sepay-webhook`
   (hoặc qua domain trung gian `https://api.example.com/functions/v1/sepay-webhook`).
3. `supabase/functions/sepay-webhook/index.ts`:
   - Kiểm tra đủ biến môi trường (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SEPAY_WEBHOOK_API_KEY`) — thiếu sẽ fail-closed `500`.
   - Chỉ chấp nhận `POST` với body `<= 1 MiB`.
   - Xác thực header `Authorization: Apikey <SEPAY_WEBHOOK_API_KEY>` theo thời gian hằng (constant-time); trả `401` nếu thiếu hoặc sai.
   - Bỏ qua giao dịch tiền ra (`transferType === 'out'`), chỉ xử lý `transferType === 'in'` có `transferAmount > 0` hữu hạn và trích xuất `orderCode` 6–12 chữ số từ `code` / `content` / `description`.
   - Gọi `public.process_payment_webhook` bằng `service_role` (khoá dòng `FOR UPDATE`, kiểm tra `v_tx.status = 'pending'` và `p_amount >= v_tx.amount`).
   - Trả `500` nếu RPC lỗi để SePay tự retry.

---

## 2. Cấu hình Secret trên Supabase

Tạo một API Key ngẫu nhiên đủ mạnh (tối thiểu 32 ký tự) và lưu vào Supabase Secrets:

```bash
supabase secrets set SEPAY_WEBHOOK_API_KEY="<YOUR_RANDOM_SEPAY_API_KEY>"
```

(`SUPABASE_URL` và `SUPABASE_SERVICE_ROLE_KEY` được Supabase tự động cung cấp cho Edge Functions.)

---

## 3. Áp dụng Migration & Deploy Edge Function

```bash
# 1. Áp dụng migration bảo mật RLS & RPC
supabase db push

# 2. Deploy Edge Function (verify_jwt = false đã khai báo trong supabase/config.toml)
supabase functions deploy sepay-webhook
```

Webhook URL của bạn sẽ là:
`https://<YOUR_SUPABASE_PROJECT_REF>.supabase.co/functions/v1/sepay-webhook`

---

## 4. Cấu hình trên SePay Dashboard

1. Đăng nhập **[SePay Dashboard](https://my.sepay.vn)** -> **Tích hợp Webhooks** -> **Thêm Webhooks**.
2. **Gọi đến URL:** `https://<YOUR_SUPABASE_PROJECT_REF>.supabase.co/functions/v1/sepay-webhook` (ví dụ thử nghiệm: `https://example.com/functions/v1/sepay-webhook`).
3. **Kiểu chứng thực:** chọn **API Key** (SePay sẽ gửi header `Authorization: Apikey <API_KEY>`).
4. **API Key:** nhập đúng giá trị `SEPAY_WEBHOOK_API_KEY` đã cài ở Bước 2.
5. **Request Content-Type:** `application/json`.
6. **Sự kiện:** chỉ bật cho **Tiền vào** (`transferType = "in"`).
7. Nhấn **Lưu** và gửi sự kiện thử nghiệm để xác nhận phản hồi `200 OK`.

---

## 5. Khắc phục sự cố

- **Nhận `401 Unauthorized`:** Kiểm tra kiểu chứng thực trên SePay đã chọn **API Key** (`Authorization: Apikey ...`) và giá trị khớp chính xác với `SEPAY_WEBHOOK_API_KEY` (phân biệt chữ hoa/thường).
- **Nhận `400 missing_order_code`:** Nội dung chuyển khoản không chứa dãy `order_code` từ 6–12 chữ số.
- **Nhận `500 Server configuration error`:** Thiếu `SEPAY_WEBHOOK_API_KEY`, `SUPABASE_URL`, hoặc `SUPABASE_SERVICE_ROLE_KEY` trong Supabase Secrets.
