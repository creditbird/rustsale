# RFC: Kiến trúc & UI/UX Đăng nhập Đa tài khoản (Multi-Account) cho RSale

- **Dự án:** RSale (`creditbird/rustsale` — NSH `v0.10.1` pure TSX + Rul `v1.3.1` Compact `.rul`, **0 Rust**)
- **Ngày lập:** 2026-12-22
- **Phạm vi nền tảng:** Zalo, WhatsApp, Telegram, Email (SMTP + IMAP 2 chiều), đồng bộ hiển thị chung với Facebook Pages
- **Mục tiêu:** Cho phép đăng nhập, vận hành đồng thời và quản lý an toàn nhiều tài khoản trên mỗi nền tảng trong cùng một ứng dụng RSale (cả Desktop lẫn Headless Server / CLI / MCP), **không phá vỡ dữ liệu hiện có** và **không gửi nhầm tài khoản**.

---

## 1. Khảo sát hiện trạng từ mã nguồn thực tế (Ground Truth)

### 1.1. Những gì đã sẵn sàng (~85% tầng dữ liệu)
- `channel_accounts`: đã có khóa duy nhất `UNIQUE(channel, provider_account_key)` cho cả 5 kênh (`zalo`, `whatsapp`, `messenger`, `email`, `telegram`).
- `channel_conversations`: đã có `UNIQUE(channel_account_id, external_thread_id, kind)` — cùng một khách hàng nhắn vào 2 tài khoản khác nhau sẽ tự tách thành 2 hội thoại độc lập và vẫn có thể gộp dưới 1 `lead_id` qua `channel_identities`.
- `message_outbox_jobs`: đã có cột `channel_account_id` để định tuyến từng tin nhắn gửi ra.
- Kho phiên vật lý đã tách sẵn: `zalo_sessions` (khóa `imei` + `channel_account_id`), `whatsapp_sessions` (`channel_account_id` + file `session_<key>.db`), `telegram-sessions/*.tgs`, `smtp_servers` (nhiều dòng), `facebook_page_tokens` (đã chạy multi-page).
- Giao diện `InboxItem.replyTargets` đã mang theo `{ conversationId, channelAccountId, channel, accountDisplayName }`.

### 1.2. 4 nút cổ chai gốc đang chặn Multi-Account
1. **Worker đơn kết nối toàn cục + file lock đơn kênh:**
   - `rsale-zalo-worker`: 1 `zcactx` + 1 `zcaws` toàn cục + 1 `zalo-worker.lock`.
   - `rsale-wa-worker`: `wa_sup.wl` giữ 1 `wa_ws` toàn cục (`db_pick_account` lấy `LIMIT 1`) + 1 `engine.lock`.
   - `rsale-tg-worker`: `tgw_db.wl::db_pick_account` lấy `LIMIT 1` + 1 `tg-worker.lock`.
   - `rsale-daemon`: bảng child slot cố định 1 tiến trình/kênh (`wa`, `zalo`, `tg`), định tuyến RPC theo tên kênh thay vì `channel_account_id`.
   - Các worker claim `message_outbox_jobs` theo `channel` thay vì theo `channel_account_id` nên sẽ tranh job nếu chạy nhiều tiến trình cùng kênh.
2. **Email bị tách khỏi kiến trúc `channel_accounts` & mới chỉ gửi 1 chiều:**
   - `smtp_servers` nằm rời ngoài `channel_accounts` (`campaign_sched` đang lấy `ORDER BY id ASC LIMIT 1`).
   - Chưa có chiều nhận IMAP để hội thoại Email vào Inbox hợp nhất như Zalo/WA/TG.
   - Mật khẩu SMTP chưa đi qua kho bí mật mã hóa thống nhất (`secret_vault`) và chưa hỗ trợ OAuth2 (Gmail/M365).
3. **Thiếu tín hiệu phân biệt tài khoản trên UI (rủi ro gửi nhầm nick):**
   - `ComposerBox` hiện hiển thị nhãn chọn kênh theo `channelDisplayLabel(t.channel)` → khi khách có 2 hội thoại trên 2 nick Zalo sẽ hiện `[Zalo] [Zalo]` giống hệt nhau.
   - `InboxFilterBar` mới lọc theo nền tảng, chưa lọc theo từng tài khoản cụ thể.
   - Dòng hội thoại ở cột Inbox chỉ có icon góc nền tảng (`ChannelCorner`), không phân biệt được nick nào khi nền tảng có `>= 2` tài khoản.
   - `SettingsScreen` tách 5 kiểu card, 5 kiểu trạng thái, chưa có biệt danh, màu định danh, nút Tạm dừng/Tiếp tục, tài khoản mặc định, hay cấu hình Proxy/Quota chống khóa.
4. **Ràng buộc vật lý & Anti-Ban:**
   - Các thư viện thuần Rul (`zca-rl`, `wa-rl`, `tg-rl`) dùng static regions toàn cục và giới hạn `<= 64 region_decl`.
   - Chạy nhiều tài khoản bán hàng/outbound cần cô lập dấu vết (Proxy, Device Fingerprint, Daily Cap, Circuit Breaker khi gặp `FloodWait` hoặc `401`).

---

## 2. Quyết định Kiến trúc cốt lõi (First Principles)

### 2.1. Tại sao chọn `Process-per-Account Pool` (Zalo / WA / TG) + `Single Multi-Account Worker` (Email)?

| Tiêu chí | Phương án A: Nhồi N tài khoản vào 1 process worker | Phương án B (Đề xuất): `Process-per-Account Pool` cho Zalo/WA/TG + 1 `rsale-email-worker` |
|---|---|---|
| Tác động tới `zca-rl`, `wa-rl`, `tg-rl` | Phải viết lại toàn bộ lõi state/crypto/WS (rủi ro cực cao, chậm tiến độ) | **0% sửa lõi protocol** — chỉ thêm `--account-id <N>`, `--login-only`, lock riêng, lọc outbox theo `channel_account_id` |
| Chi phí RAM thực tế (Rul v1.3.1, THP off) | Thấp hơn chút nhưng chạm trần `<= 64 regions` | ~12–13 MiB/Zalo, ~18–21 MiB/WA, ~16–18 MiB/TG → **10 tài khoản chỉ ~160–190 MiB RAM** (nhẹ hơn 1 tab Zalo Web!) |
| Cô lập lỗi (Fault Isolation) | 1 acc treo/sync 4s/crash kéo đơ toàn bộ acc khác | **Cô lập 100%:** acc #2 FloodWait/rớt mạng/tải HistorySync không ảnh hưởng acc #1 |
| Cô lập Anti-Ban (Proxy / Fingerprint) | Rất khó tách socket/env trong 1 process | Gắn `RSALE_PROXY_URL` & fingerprint riêng qua env của từng micro-worker |
| Thêm/đăng nhập acc mới | Có thể ngắt kết nối acc đang chạy | **0 downtime:** chạy worker `--login-only` độc lập, login xong bàn giao `accountId` sang pool |

### 2.2. Sơ đồ kiến trúc tổng thể

```text
+-----------------------------------------------------------------------------+
| Layer 1 — RSale Desktop UI (NSH v0.10.1 TSX)  /  rsale-cli  /  rsale-mcp    |
|  - Accounts Hub thống nhất (biệt danh, màu, pause/resume, proxy, quota)     |
|  - Inbox 2 cấp lọc (Nền tảng -> Tài khoản) + Sticky-Reply chống gửi nhầm    |
+-------------------------------------+---------------------------------------+
                                      | NDJSON / Unix Socket / Loopback :8787
                                      v
+-----------------------------------------------------------------------------+
| Layer 2 — rsale-daemon (Dynamic Account Supervisor & Router, thuần Rul)     |
|  - Bảng pool động cố định slot (mặc định tối đa 32 tài khoản chạy đồng thời)|
|  - Map: channel_account_id -> child_slot (PID, pipe_tx, pipe_rx, state)     |
|  - Ephemeral Login Spawner: --login-only --attempt-id <id> (0 downtime)     |
|  - Router: định tuyến theo channelAccountId hoặc tra nhanh từ conv/msg/att  |
|  - Event Multiplexer: gắn channelAccountId vào mọi push event               |
+------+--------------------+--------------------+--------------------+-------+
       |                    |                    |                    |
       v                    v                    v                    v
 [Zalo Pool]          [WhatsApp Pool]     [Telegram Pool]      [Email Worker]
 zalo-worker          wa-worker           tg-worker            rsale-email-worker
  --account-id 2       --account-id 3      --account-id 5       (1 process, N acc)
  --account-id 8       --account-id 9      --account-id 11      - SMTP Outbox Pool
  (lock riêng,         (session_<k>.db,    (*.tgs riêng,        - IMAP4rev1 TLS
   proxy riêng,         lock riêng,         lock riêng,           IDLE/Poll Sync
   outbox riêng)        outbox riêng)       outbox riêng)       - Threading MIME
```

### 2.3. Hợp đồng vận hành của Micro-Worker & Ephemeral Login
1. **Cờ CLI thống nhất cho `rsale-zalo-worker`, `rsale-wa-worker`, `rsale-tg-worker`:**
   - `--account-id <N>`: khóa file `locks/<ch>-<N>.lock` (`O_NOFOLLOW`, `0600`), chỉ nạp phiên của tài khoản `N`, chỉ claim `message_outbox_jobs WHERE channel_account_id = N`, gắn `channelAccountId: N` vào mọi sự kiện đẩy ra.
   - `--login-only --attempt-id <id>`: không khóa file tài khoản nào đang chạy; chỉ thực hiện luồng đăng nhập (QR / SĐT + OTP + 2FA), ghi phiên mới vào DB + file phiên, phát sự kiện `*-login-success` kèm `channelAccountId`, rồi thoát sạch.
   - *Tương thích ngược:* Khi không truyền `--account-id` (bản test cũ), worker giữ hành vi chọn tài khoản gần nhất như trước.
2. **Xử lý trùng tài khoản khi quét lại QR (Re-auth):**
   - `channel_accounts` đã có `UNIQUE(channel, provider_account_key)`.
   - Nếu worker `--login-only` phát hiện `provider_account_key` trùng với tài khoản `id = X` đã tồn tại:
     - Ghi đè session/token mới, giữ nguyên `id = X` và toàn bộ `channel_conversations` / `messages` / `leads`.
     - `rsale-daemon` gửi tín hiệu dừng êm worker cũ của `id = X` (nếu đang sống) và spawn lại worker với session mới.
3. **Chế độ ngủ đông (Pause/Hibernate) cho người dùng nhiều tài khoản:**
   - Khi người dùng bấm **Tạm dừng** một tài khoản (`paused_at` khác NULL): `rsale-daemon` dừng tiến trình worker của tài khoản đó → **0 MiB RAM**, không tự reconnect, nhưng giữ nguyên phiên đã đăng nhập để bấm **Tiếp tục** là online lại sau < 1 giây.

### 2.4. Kiến trúc Email Đa Tài Khoản 2 chiều (`rsale-email-worker`)
- **Hợp nhất dữ liệu:**
  - Mỗi hộp thư Email có 1 dòng chuẩn trong `channel_accounts(channel='email', provider_account_key='email:<lower_email>')`.
  - Bảng mới `email_accounts` (khóa chính `channel_account_id REFERENCES channel_accounts(id)`):
    - `smtp_host`, `smtp_port`, `smtp_security` (`STARTTLS`|`TLS`|`NONE`), `smtp_username`, `from_name`, `from_email`, `signature_html`
    - `imap_enabled` (`0|1`), `imap_host`, `imap_port`, `imap_security`, `imap_username`, `sync_folders_json` (mặc định `["INBOX","Sent"]`), `last_uidvalidity`, `last_uid`
    - `auth_type` (`app_password`|`oauth2_google`|`oauth2_microsoft`), `secret_ref` (lưu mật khẩu/refresh token đã mã hóa trong `secret_vault`, không lưu plaintext)
    - `legacy_smtp_server_id` (để tự động migrate 1:1 từ `smtp_servers` hiện có, giữ nguyên 100% các chiến dịch Email cũ).
- **Nhận & ghép luồng Email (`email_thread`):**
  - `rsale-email-worker` (thuần Rul) mở vòng lặp `poll()` quản lý đồng thời nhiều tài khoản `imap_enabled = 1` (IMAP4rev1 over TLS: `LOGIN`/`XOAUTH2`, `SELECT`, `UID FETCH`, `IDLE` + fallback poll 45s).
  - Ghép luồng bằng chuẩn RFC 5322 (`In-Reply-To` / `References` khớp `messages.provider_message_id` → fallback theo `(channel_account_id, peer_email, normalized_subject)`).
  - Tệp đính kèm giải mã Base64/QP ghi thẳng xuống `attachments-spool/` theo đúng giới hạn an toàn (`O_NOFOLLOW`, `<= 25 MiB`, không đi qua QuickJS).
- **Gửi Email trả lời trực tiếp từ Inbox & Outbound:**
  - Gửi qua `stdlib/smtp.rul`, tự chèn `Message-ID`, `In-Reply-To`, `References`, `Subject: Re: ...`, và `smtp::zero_secrets()` sau mỗi lượt gửi.

---

## 3. Thay đổi Schema SQLite (Nhẹ, Tương thích ngược 100%)

```sql
-- 1. Mở rộng metadata & kiểm soát vận hành trên channel_accounts
ALTER TABLE channel_accounts ADD COLUMN label TEXT;
ALTER TABLE channel_accounts ADD COLUMN color_tag TEXT NOT NULL DEFAULT 'slate';
ALTER TABLE channel_accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1));
ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT;
ALTER TABLE channel_accounts ADD COLUMN proxy_url TEXT;
ALTER TABLE channel_accounts ADD COLUMN rate_policy_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE channel_accounts ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}';

-- Chỉ cho phép tối đa 1 tài khoản mặc định cho mỗi nền tảng
CREATE UNIQUE INDEX idx_channel_accounts_default_per_channel
ON channel_accounts(channel)
WHERE is_default = 1 AND enabled = 1;

-- 2. Hồ sơ mở rộng 1:1 cho Email đa tài khoản (SMTP + IMAP)
CREATE TABLE email_accounts (
    channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT,
    legacy_smtp_server_id INTEGER UNIQUE,
    auth_type TEXT NOT NULL DEFAULT 'app_password' CHECK (auth_type IN ('app_password', 'oauth2_google', 'oauth2_microsoft')),
    from_email TEXT NOT NULL,
    from_name TEXT NOT NULL DEFAULT '',
    smtp_host TEXT NOT NULL,
    smtp_port INTEGER NOT NULL DEFAULT 587,
    smtp_security TEXT NOT NULL DEFAULT 'STARTTLS',
    smtp_username TEXT NOT NULL DEFAULT '',
    imap_enabled INTEGER NOT NULL DEFAULT 0 CHECK (imap_enabled IN (0, 1)),
    imap_host TEXT,
    imap_port INTEGER DEFAULT 993,
    imap_security TEXT DEFAULT 'TLS',
    imap_username TEXT,
    sync_folders_json TEXT NOT NULL DEFAULT '["INBOX"]',
    last_uidvalidity INTEGER,
    last_uid INTEGER DEFAULT 0,
    signature_text TEXT DEFAULT '',
    secret_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 3. Bộ đếm chống khóa theo ngày (bền vững qua restart)
CREATE TABLE account_daily_counters (
    channel_account_id INTEGER NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
    day_utc TEXT NOT NULL,
    outbound_count INTEGER NOT NULL DEFAULT 0,
    cold_outbound_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    last_sent_at TEXT,
    PRIMARY KEY (channel_account_id, day_utc)
);
```

---

## 4. Thiết kế UI/UX chuẩn OpenMausBot (NSH v0.10.1 GTK4)

### 4.1. Nguyên tắc vàng: Progressive Disclosure (Không làm rối người dùng 1 nick)
- **Khi 1 nền tảng chỉ có 1 tài khoản:** Inbox, dòng hội thoại, tiêu đề chat và Composer giữ nguyên hình thức gọn nhẹ như hiện tại.
- **Khi có `>= 2` tài khoản trên một nền tảng:** Tự động kích hoạt nhãn định danh siêu gọn (chấm màu semantic token + biệt danh rút gọn), bộ lọc 2 cấp và cảnh báo chống gửi nhầm.
- **Tuân thủ tuyệt đối hệ thống thiết kế RSale / OpenMausBot:**
  - Dùng 100% semantic tokens (`bg-panel`, `bg-inset`, `border-edge`, `border-hairline`, `text-ink`, `text-ink-secondary`, `accent/success/warning/danger/telegram/messenger`) — 0 raw hex.
  - Không bao giờ gắn `ring-focus` lên `Input`/`Textarea`/`Select.Trigger`/`Composer`.
  - Mọi phần tử bấm được đều có `cursor-pointer disabled:cursor-default`; nút icon Lucide `stroke-width="1.9"` kèm `<Tooltip>`.
  - Dùng `<Popover>`, `<Select>`, `<Menu>`, `<Tabs>`, `<Switch>` của `nsh/base`; motion `150ms` tôn trọng `reduceMotion()`; **0 per-row signal & 0 glass** bên trong hàng của `<List>`.

### 4.2. Màn hình 1: `Cài đặt → Tài khoản kênh` (Unified Accounts Hub)
- **Header + Tabs lọc nhanh:** `Tất cả (N)` · `Zalo` · `WhatsApp` · `Telegram` · `Email` · `Facebook` + nút Primary CTA `+ Thêm tài khoản` (mở `<Menu>` chọn nền tảng khi ở tab `Tất cả`, hoặc mở thẳng hộp thoại thêm khi đang ở tab riêng).
- **Thẻ tài khoản thống nhất (`AccountCard`):**
  ```text
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ [Avatar 36px + góc icon kênh]  ● Zalo · Sales 01           [Mặc định]   │
  │                                Nguyễn Văn A · +84 912... · Proxy SG     │
  │                                [● Đang chạy]  Hôm nay: 18/50 tin        │
  │                                        [Tạm dừng] [Kiểm tra] [⋯ Menu]   │
  └─────────────────────────────────────────────────────────────────────────┘
  ```
  - Trạng thái rõ ràng, không mâu thuẫn: `Đang chạy` (xanh), `Đang kết nối` (vàng), `Tạm dừng` (xám), `Cần đăng nhập lại` (đỏ/vàng — đẩy nút `Quét lại QR` / `Kết nối lại` thành nút chính nổi bật ngay trên thẻ).
  - **`⋯ Menu` (`nsh/base` Menu):**
    1. Đổi biệt danh & màu định danh (6 chấm màu semantic token)
    2. Đặt làm tài khoản mặc định
    3. Cài đặt gửi & an toàn (Proxy per-account, Giới hạn tin lạnh/ngày, Giờ nghỉ, Chữ ký Email / Đồng bộ IMAP)
    4. Kết nối lại / Quét lại mã QR
    5. Đăng xuất & Gỡ tài khoản (hộp thoại xác nhận luôn nhắc: *100% lịch sử hội thoại & khách hàng được giữ nguyên*)
- **Luồng Thêm tài khoản gọn theo từng nền tảng:**
  - **Zalo / WhatsApp:** Quét QR (đếm ngược + tự làm mới) → Bước chốt nhanh *Biệt danh + Màu định danh* (có giá trị mặc định lấy từ tên hiển thị/SĐT để 1 bấm `Hoàn tất`).
  - **Telegram:** Giữ nguyên luồng QR / SĐT + OTP / 2FA (`masked`, xóa sạch RAM sau khi gửi) / đếm ngược `FloodWait` của `TelegramAccounts.tsx` + thêm đặt *Biệt danh & Màu*.
  - **Email:** Chọn Preset 1 chạm (`Gmail / Google Workspace`, `Outlook / Microsoft 365`, `Zoho Mail`, `Custom SMTP/IMAP`) → tự điền host/port/TLS → gạt `<Switch>` bật `"Nhận email vào Hộp thư (IMAP)"` → nút `"Kiểm tra kết nối (SMTP & IMAP)"` → `Lưu`.

### 4.3. Màn hình 2: Hộp thư hợp nhất (`ConversationScreen`)
1. **Bộ lọc 2 cấp trong nút `list-filter` hiện có (`InboxChannelFilter`):**
   - Không tạo thêm thanh công cụ chiếm chỗ! Mở `<Popover>` lọc hiện có theo cấu trúc 2 cấp:
     - Nền tảng có 1 tài khoản → 1 dòng checkbox gọn như hiện tại.
     - Nền tảng có `>= 2` tài khoản → dòng cha (tick bật/tắt cả nền tảng) + các dòng con thụt lề 20px (`[✓] ● Sales 01  (3)`).
   - Trạng thái lọc lưu `selectedAccountIds` ở cấp màn hình (không tạo signal trong dòng `<List>`), lọc thẳng xuống SQLite & realtime stream.
2. **Dòng hội thoại trong `<List>`:**
   - Chỉ khi nền tảng có `>= 2` tài khoản: hiển thị thêm 1 pill nhỏ gọn `16px` (`● Sales 01`) cạnh metadata dòng phụ.
3. **Header hội thoại gộp Lead:**
   - Các nút bật/tắt đa lựa chọn ở header hiển thị rõ tài khoản khi cùng nền tảng có nhiều hội thoại (`Zalo · Cá nhân (24)`, `Zalo · Sales 01 (6)`, `WA · UAE (11)`), phân biệt rõ **Active (màu đặc)** vs **Disabled (xám chìm)**.
4. **Thanh nhập tin nhắn (`ComposerBox`) — Cơ chế chống gửi nhầm 2 lớp:**
   - **Lớp 1 (Nhận diện rõ):** Khi chọn kênh gửi trên Composer, hiển thị `[Icon kênh] ● Biệt danh` thay vì chỉ `[Zalo] [Zalo]`. Nếu có `> 3` đích gửi trên cùng một Lead, tự gom vào `<Select>` gọn gàng.
   - **Lớp 2 (Sticky-Reply Guard):** Mặc định luôn khóa vào **đúng tài khoản vừa nhận tin gần nhất từ khách**. Nếu người dùng tự chuyển sang tài khoản khác, hiển thị 1 dòng nhắc mảnh màu `warning` ngay phía trên ô nhập: *"Khách vừa nhắn vào Zalo · Cá nhân — bạn đang gửi từ Zalo · Sales 01"*.
   - **Hỗ trợ Email ngay trong Composer:** Khi đích gửi là `email`, tự mở thêm 1 dòng gọn phía trên cho `Tiêu đề (Subject)` (tự điền `Re: ...` khi trả lời luồng cũ) và nút toggle `CC`.
5. **Hộp thoại `Tin nhắn mới` (`NewChatDialog`):**
   - Chuyển danh sách tài khoản sang `<Select>` nhóm theo nền tảng (kèm chấm màu + trạng thái `Đang chạy / Tạm dừng`), mặc định chọn tài khoản `is_default = 1` đang online. Hỗ trợ mở chat mới cho cả Zalo, WhatsApp, Telegram và Email (kèm tiêu đề).

### 4.4. Màn hình 3: Chiến dịch Outbound & Anti-Ban Rotation
- Áp dụng đồng nhất cho `OutreachScreen` (Zalo), `WhatsAppOutreachScreen` (đã có `assigned_account_ids_json`), `EmailOutreachScreen` (nâng cấp từ chọn 1 SMTP → chọn nhiều tài khoản Email) và `CampaignCenterScreen`:
  - Checkbox chọn **nhiều tài khoản gửi** kèm hiển thị quota còn lại hôm nay (`18/50`).
  - Chọn chiến lược phân phối:
    1. **Xoay vòng đều (Round-Robin)** giữa các tài khoản khỏe.
    2. **Ưu tiên đúng nick cũ (Sticky Affinity)** nếu Lead đã từng có hội thoại trước đó.
  - **Circuit Breaker tự động:** Nếu 1 tài khoản gặp `FloodWait`, `401 logged_out`, `error_code=122/block`, hoặc chạm hạn mức ngày → tự động loại khỏi vòng xoay và dồn sang tài khoản khỏe còn lại (ghi rõ nhật ký nguyên nhân).

---

## 5. Tương thích CLI (`rsale-cli`), MCP (`rsale-mcp`) & Headless Server

### 5.1. `rsale-cli` (CLI-First — đầy đủ 100% quản trị đa tài khoản)
- **Nhóm lệnh mới `rsale-cli accounts`:**
  - `accounts list [--channel zalo|whatsapp|telegram|email|messenger] [--status active|paused|disconnected]`
  - `accounts pause --id <N>` / `accounts resume --id <N>`
  - `accounts set-default --id <N>`
  - `accounts set-label --id <N> --label <name> [--color <token>]`
  - `accounts set-proxy --id <N> --proxy <url|none>` (Wave 4)
  - `accounts health [--id <N>]` (trả trạng thái kết nối, quota hôm nay, `FloodWait`, lỗi gần nhất)
- **Mở rộng nhóm `auth`:**
  - `auth zalo-qr`, `auth whatsapp-qr`, `auth telegram-qr`: chạy qua worker `--login-only` (0 downtime với các tài khoản đang chạy).
  - Thêm `auth telegram-phone --phone <+...> [--attempt-id <id>]`, `auth telegram-code --attempt-id <id> --code <otp>`, `auth telegram-password --attempt-id <id>` (đọc mật khẩu từ `RSALE_TG_PASSWORD` env hoặc stdin, không để lộ vào argv/log).
- **Mở rộng `inbox`, `chat`, `smtp`/`email`, `outreach`:**
  - `inbox list` & `inbox unread`: thêm cờ `--channel <ch>` và `--account-id <N>`.
  - `chat start` & `chat send`: giữ `--channel-account-id <N>`, bổ sung hỗ trợ `--channel email --subject <str>` và chọn mặc định tài khoản `is_default = 1` nếu không truyền `--channel-account-id`.
  - `email` (alias tương thích `smtp`): `email list|create|update|test|delete` hỗ trợ cả cấu hình SMTP + IMAP (`--imap-enabled`, `--imap-host`, `--imap-port`, `--imap-security`), lưu mật khẩu qua `secret_vault`.
  - `outreach`: hỗ trợ `--account-ids <csv>` và `--strategy round_robin|sticky` cho Zalo, WhatsApp, Email (thay vì 1 `--smtp-id` đơn lẻ), Telegram.
- Cập nhật đồng bộ `skills/rsale-cli/SKILL.md` và `docs/v4/rul-cli.md`.

### 5.2. `rsale-mcp` (Thin 10-Tool MCP — giữ nguyên ~990 tokens)
- Giữ nguyên đúng **10 tools front-line** để không làm phình ngữ cảnh AI Agent.
- **`inbox_unread`:**
  - Thêm tham số lọc tùy chọn `account_id?: integer` và `channel?: string`.
  - Trả thêm `account_id` và `account_label` trên mỗi phần tử hội thoại chưa đọc để AI nhận biết chính xác tin đến từ tài khoản nào.
- **`send_message` / `send_image` / `read_timeline` / `mark_read`:** Tiếp tục nhận `id` là `conversation_id` — vì mỗi `conversation_id` gắn cố định 1 `channel_account_id`, AI Agent tự động trả lời đúng 100% tài khoản khách đã nhắn.
- Cập nhật đồng bộ `docs/v4/rul-mcp.md`.

---

## 6. Lộ trình triển khai cuốn chiếu (4 Wave — Pareto 80/20)

| Wave | Nội dung triển khai | Giá trị bàn giao ngay | Tiêu chuẩn nghiệm thu (QA) |
|---|---|---|---|
| **Wave 1: Pool Lõi cho Zalo, WA, TG** | - Migration mở rộng `channel_accounts` + `account_daily_counters`.<br>- Thêm `--account-id <N>`, `--login-only`, lock riêng, outbox lọc theo `channel_account_id` cho 3 worker `zalo`, `wa`, `tg`.<br>- Nâng cấp `rsale-daemon` thành Dynamic Account Pool (`<= 32` slot) + định tuyến RPC/event theo `channelAccountId`. | Chạy song song thật nhiều tài khoản Zalo, WhatsApp, Telegram; thêm acc không rớt acc cũ; cô lập crash hoàn toàn. | Chạy đồng thời `>= 2` acc/kênh trên mock & live; đo RAM `< 22 MiB`/worker; 0 tranh chấp outbox; 0 Rust; CI xanh 100%. |
| **Wave 2: UI/UX Đa Tài Khoản + CLI/MCP** | - Unified Accounts Hub trong `SettingsScreen` (biệt danh, màu, Pause/Resume, mặc định).<br>- Bộ lọc 2 cấp trong `InboxFilterBar`.<br>- Pill định danh + Sticky-Reply chống gửi nhầm trong `ComposerBox`, `ConversationScreen`, `NewChatDialog`.<br>- Cập nhật `rsale-cli` & `rsale-mcp`. | Trải nghiệm quản lý & trả lời đa nick mượt, không nhầm nick; Daylight & Midnight sạch đẹp. | `nsh check` + `nsh test --trace` (0 per-row signal, 0 ring-focus trên input); kiểm thử trực quan GTK4 thật Daylight/Midnight. |
| **Wave 3: Email 2 chiều Đa Tài Khoản** | - Bảng `email_accounts` + tự động migrate từ `smtp_servers` + lưu secret qua `secret_vault`.<br>- Xây `rsale-email-worker` thuần Rul (SMTP + IMAP4rev1 TLS + MIME/threading).<br>- Preset nhà cung cấp + bật/tắt IMAP trong Settings + hỗ trợ Subject/CC trong Inbox & Composer. | Nhiều tài khoản Email nhận/gửi 2 chiều ngay trong Inbox hợp nhất như Zalo/WA/TG. | Gửi/nhận 2 chiều giữa 2 hộp thư thật, ghép đúng thread `In-Reply-To`, 0 rò rỉ mật khẩu trong log/DB. |
| **Wave 4: Anti-Ban Pro, Rotation & OAuth2** | - Proxy per-account (SOCKS5/HTTP) cho Zalo/WA/TG.<br>- Round-Robin / Sticky Affinity + Circuit Breaker cho chiến dịch đa tài khoản.<br>- Email OAuth2 (Google Workspace / Microsoft 365). | Vận hành Growth Outbound quy mô lớn an toàn chống khóa nick. | Test failover khi 1 nick `FloodWait`/`401` tự đẩy sang nick khỏe; verify proxy tách IP riêng từng worker. |

---

## 7. Rủi ro kỹ thuật & Biện pháp phòng ngừa

1. **Giới hạn `<= 64 region_decl` của Rul v1.3.1 trong `rsale-daemon`:**
   - *Rủi ro:* Thêm bảng quản lý nhiều slot có thể làm tăng số region nếu thiết kế rời rạc.
   - *Phòng ngừa:* Dồn toàn bộ metadata pool (32 slot × struct cố định) vào chung 1 region `dch.meta` (hiện `rsale-daemon` mới dùng `38/64` regions, rất dư dả).
2. **SQLite WAL write contention khi nhiều worker cùng ghi `rustsale.db`:**
   - *Phòng ngừa:* Tất cả worker đều đã bật `journal_mode=WAL` + `busy_timeout=5000` + `BEGIN IMMEDIATE` ngắn (< 20ms). Bổ sung jitter 100–300ms cho chu kỳ poll outbox giữa các worker để tránh thức dậy cùng lúc.
3. **Zalo đá phiên khi login nhiều acc trên cùng IP hoặc mở trùng Web/PC:**
   - *Phòng ngừa:* Mỗi tài khoản Zalo sinh `imei` và `user_agent` riêng ổn định, cảnh báo người dùng nếu đăng nhập > 3 acc cùng IP không có proxy, và hỗ trợ gắn Proxy per-account ở Wave 4.
4. **Rò rỉ mật khẩu Email / Token:**
   - *Phòng ngừa:* Bắt buộc chuyển toàn bộ mật khẩu/token sang `secret_vault` mã hóa (`0600`, `O_NOFOLLOW`), giữ nguyên `smtp::zero_secrets()` và cơ chế ẩn secret khỏi mọi log/lỗi.
