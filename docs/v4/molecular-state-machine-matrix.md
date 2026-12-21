# RS-V4 #354 — Ma trận State Machine cấp độ phân tử Tầng 4 (`S × E → S'`)

> **Ghi chú trạng thái hiện hành (`master`):** Các kiểm toán ở đây được lập tại mốc `#354` (2026-12-14); sau đó toàn bộ sidecar đã chuyển 100% sang thuần Rul Compact `.rul` (`#385` thay `rsale-engine` bằng `rsale-wa-worker`, `#448` chuẩn hoá 100% `.rul`, `0` dòng Rust toàn repo).

- **Nguồn:** kiểm toán độc lập của Elsu @ `origin/v4/main` 151e22e (2026-12-14); bảng dưới cập nhật trạng thái sau nhánh hợp nhất `fix/rsv4-354-molecular-state-machine`.
- **Quy tắc:** 0 dòng Rust mới (`scripts/v4/check-zero-new-rust.sh`); 100% Compact `.rul` (`scripts/v4/check-compact-rul.sh`).
- **Kiểm chứng:** `nsh test` (unit + molecular headless), `e2e/molecular/MolTier4StateMachineReal.spec.ts`, `rul-core/worker/conformance/test.sh`.

## Phần A — Kết quả xử lý từng phát hiện

| Mã | Mức | Trạng thái | Cách xử lý / chứng cứ |
|---|---|---|---|
| `[ERR-1]` | P1 | `[PASS]` | `coreError.ts`: thêm `retry requires a partial`, `has no failed email enrichment`, `changed while `, `lost a ` → `conflict` (Q-12 ScraperQueue.test.ts). |
| `[GM-1]` | P2 | `[PASS]` | Cùng `[ERR-1]`; nút thử lại gặp job khác đang chạy ⇒ `conflict` + làm mới. |
| `[WA-1]` | P1 | `[PASS]` | Tách `queued`/`draft`; `Tiếp tục` = `resume` + `start`; MolWhatsAppStateMachine.test.tsx; E2E `WA-1` (draft → paused → queued → cancelled, resume không hồi sinh `cancelled`). |
| `[WA-2]` | P1 | `[PASS]` lớp TSX · `[OPEN]` lớp Engine | Khoá `controllingId` chống bấm đúp. Race `run_campaign_worker` (Engine Rust) ngoài phạm vi: cần issue riêng. |
| `[WA-3]` | P2 | `[PASS]` lớp TSX · `[OPEN]` lớp Rul | `draft` có nút `Huỷ` (`wa-cancel-<id>`; MW-5b, E2E `WA-2`). **Phát hiện trên worker thật:** `cancelWhatsappCampaign` vẫn đè `completed`/`partial`/`failed` thành `cancelled` (UI đã ẩn nút nên không bấm tới được); cần guard trong `rul-core/src/rsale_worker.rul`. `pauseWhatsappCampaign` không đè trạng thái kết thúc (E2E `WA-3`). |
| `[WA-4]` | P3 | `[PASS]` | Câu `invalid_request` về tài khoản WhatsApp chỉ khi `start`/`resume`; `delivery_unknown` màu cảnh báo. |
| `[UC-1]` | P0/P1 | `[PASS]` (#355) | Bộ lập lịch thuần Rul `rsale-campaign-scheduler` (`rul-core/campaigns/*.rul`, WAL + `BEGIN IMMEDIATE` claim/complete, đánh giá `ALWAYS`/`IF_NOT_REPLIED`/`IF_DEAL_STAGE_IS`/`IF_INTENT_IS`, render `{{key}}`/`[key]` + spintax `{a|b}`, gửi kênh thật qua các worker thuần Rul: `sendMessage`/`startDirect`/`sendEmailOutreach`, đối soát `email_outreach_history`, tự lên lịch bước kế + `[Retry N/3]` + crash recovery) chạy nền 10s ở `app/Shell.tsx` (`app/stores/unifiedCampaignScheduler.ts`) và tick 5s + RPC `daemon.runCampaignTick` trong `rsale-daemon`; `CampaignCenterScreen.tsx` kích tick ngay khi `Chạy`/`Ghi danh` và nghe `unified-campaign-updated` tự làm mới danh sách + Modal Báo cáo. |
| `[UC-2]` | P2 | `[PASS]` | Nhãn `Đang chạy/Tạm dừng/Bản nháp`; khoá nút xoá khi `ACTIVE`/đang bận; E2E `UC-1` (DRAFT → ACTIVE → PAUSED → ACTIVE, xoá khi không active). |
| `[FB-1]` | P1 | `[PASS]` | `publishPostNow`/`cancelScheduledPost`/`updateCommentAutomation`/`deleteCommentAutomation` trả `false` ⇒ toast cảnh báo + làm mới thay cho toast xanh giả; E2E `FB-1`/`FB-2` xác nhận worker thật trả `false`. |
| `[FB-2]` `[FB-4]` `[FB-5]` | P2 | `[OPEN]` | Ngoài danh sách vá của PR này (nút `Đăng ngay` thừa, 2 bước tạo bài, `ERR_BUSY -108`). |
| `[FB-3]` | P1/P2 | `[PASS]` (#356) | Bộ thực thi thuần Rul `rsale-fb-poller` (`rul-core/facebook/*.rul`, AES-256-GCM + OpenSSL 3 TLS + SQLite `BEGIN IMMEDIATE` claim) chạy nền 30s ở `app/Shell.tsx` (`app/stores/facebookPoller.ts`) và `--loop` trong `Containerfile.headless`; nút `Quét bình luận ngay` (`fb-poll-comments-now`) trên `FacebookHubScreen.tsx` + sự kiện `facebook-comments-polled` tự refresh `commentLogs` & `pageHealth`. |
| `[AI-1]` | P2 | `[PASS]` | `review()` truyền `refresh: load`; E2E `AI-1` (lần duyệt thứ hai ⇒ `CoreError("conflict")`). |
| `[AI-2]` | P3 | `[PASS]` phần modal · `[OPEN]` chữ/đường chuyển | `saveAndApprove` tự đóng modal khi `conflict`/`not_found`. Chữ `Bản v3` và nút `APPROVED → APPLIED/PENDING` chưa đổi. |
| `[CONV-1]` | P1 | `[PASS]` | `send()` thoát sớm khi `sending()`; tránh gửi trùng. |
| `[CONV-2]` | P2 | `[PASS]` phần `refresh` · `[OPEN]` dọn tệp hết hạn | `report` nhận `refresh: refreshTimeline`. |
| `[CONV-3]` | P2 | `[OPEN]` | Badge Outbox ở `MessageBubble.tsx` chưa làm trong PR này. |
| `[QR-1]` | P1 | `[PASS]` | `zalo-qr-code` xoá `qrError`; `zalo-qr-expired` ⇒ "Mã QR cũ đã hết hạn, đang tạo mã mới…"; nhấn lại khi đang khởi tạo ⇒ mở lại hộp thoại. |
| `[QR-2]` | P3 | `[PASS]` | WhatsApp QR lỗi khởi tạo xoá chữ "Đang kết nối…". |
| `[UPD-1]` | P2 | `[PASS]` | `checkForAppUpdate` không đè `downloaded`; khoá bấm đúp `relaunchToInstallUpdate`. |
| `[LIC-1]` `[LIC-2]` | P2/P3 | `[PASS]` | Nút `Kiểm tra thanh toán` khi có đơn mà polling dừng; `disabled={licenseLoading()}` cho chọn gói/huỷ đơn. |
| Hàng đợi Google Maps (yêu cầu của Nakroth) | — | `[PASS]` | `cancelled` của job đang chờ/`paused` KHÔNG kéo job kế; chỉ kéo khi job đang `running` kết thúc (ScraperQueue.test.ts Q-16..Q-19, MQ-16, E2E `GM-4` trên engine thật). |

## Phần II — Ma trận State Machine Cấp độ Phân tử Tầng 4 (`S × E → S'`) Toàn Ứng dụng

> **Quy ước:**
> - `[PASS]` = UI ↔ Store ↔ Worker/Engine ↔ SQLite khớp hoàn toàn (sau PR #354, có test).
> - (cũ: `[LỆCH-PR354]` đã được sửa trong PR này, nay là `[PASS]`.)
> - `[BUG-MỚI]` = Lỗi mới phát hiện qua kiểm toán độc lập (chi tiết ở Phần I).
> - `[VỎ-RỖNG]` = Chỉ đổi SQLite/UI, chưa có tiến trình nền thực thi ở v4.

---

### Nhóm 1: Google Maps Scraper Jobs (`google_maps_scrape_jobs`) & Hàng đợi đa tác vụ

*(Phản ánh bảng chuẩn mục tiêu sau khi gộp PR #354, đồng thời ghi chú trạng thái trước sửa `@ 151e22e`)*

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| GM Scrape Job | *(chưa có)* | — | `Tạo job` (khoá khi `submitting \|\| installing`) | Bấm `Tạo job` (không có job nào `running`) | Engine `googleMaps.createJob` → Engine `googleMaps.resumeJob` | `queued` → `running` (`[PASS]`) |
| GM Scrape Job | *(chưa có)* | — | `Tạo job` | Bấm `Tạo job` (đang có Job khác `running`) | Engine `googleMaps.createJob` *(không gọi `resumeJob`)* | `queued` (vào hàng đợi FIFO, không báo lỗi `already active`) (`[PASS]`) |
| GM Scrape Job | `queued` | `Đang chờ` (`neutral`) · phụ: `đang chờ tới lượt` | `Chạy ngay` *(chỉ khi không có job nào `running`)*, `Tạm dừng`, `Huỷ (×)` · Ẩn `Xoá`, `Thử lại` · Khoá khi `controlling !== null` | Bấm `Tạm dừng` | Rul `googleMaps.pauseQueuedJob` *(nếu đua sang `running` → fallback Engine `googleMaps.pauseJob`)* | `paused` (atomic `WHERE status='queued'`) (`[PASS]`) |
| GM Scrape Job | `queued` | `Đang chờ` (`neutral`) | `Chạy ngay` *(khi rảnh)*, `Tạm dừng`, `Huỷ (×)` | Bấm `Chạy ngay` | Engine `googleMaps.resumeJob` | `running` (nếu có job khác vừa chạy → `conflict` + auto `refresh()`) (`[PASS]`) |
| GM Scrape Job | `queued` | `Đang chờ` (`neutral`) | `Tạm dừng`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` (`units → cancelled`) |
| GM Scrape Job | `queued` | `Đang chờ` (`neutral`) | — | Sự kiện hệ thống: Job trước vừa chuyển `completed`/`partial`/`failed`/`cancelled` | FIFO Coordinator toàn cục nghe `google-maps-scrape-job-event` → Engine `googleMaps.resumeJob(oldestQueuedId)` | `running` (tự động kéo FIFO kể cả khi đang mở tab khác) (`[PASS]`) |
| GM Scrape Job | `queued` | `Đang chờ` (`neutral`) | Ẩn `Xoá` | Gọi trực tiếp `deleteJob` (race/CLI) | Rul `googleMaps.deleteJob` | Lỗi `conflict` (`only terminal jobs can be deleted`) (`[ERR-1]`) |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) · phụ: `<STAGE_LABEL>` | `Tạm dừng`, `Huỷ (×)` · Ẩn `Tiếp tục`, `Xoá`, `Thử lại` · Khoá khi `controlling !== null` | Bấm `Tạm dừng` | Engine `googleMaps.pauseJob` | `paused` (unit `running → pending`, đóng browser) |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | `Tạm dừng`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` (đóng browser, kích hoạt FIFO nếu còn `queued`) |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Hệ thống gặp CAPTCHA / Google Consent | Engine `ScrapeJobRunner` | `paused_requires_action` (mở lại browser có cửa sổ + hiện `actionHint`) |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Hệ thống chạm hạn mức số ô (`budget_exhausted`) | Engine `ScrapeJobRunner` | `paused_limit_reached` (`coverage_truncated = 1`) |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Tắt app / sập engine / hết lease 45s | Engine `recover_startup` khi mở lại | `interrupted` |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Hết unit, 0 unit lỗi, không truncate | Engine `complete_job_if_exhausted` | `completed` → FIFO chạy job `queued` tiếp theo |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Hết unit, có `failed_units > 0` hoặc `coverage_truncated` hoặc email lỗi | Engine `complete_job_if_exhausted` / `finalize` | `partial` → FIFO chạy job `queued` tiếp theo |
| GM Scrape Job | `running` | `Đang chạy` (`neutral`) | — | Lỗi hệ thống / panic / lỗi vượt ngưỡng `FailureTolerance` | Engine `ScrapeJobRunner` | `failed` → FIFO chạy job `queued` tiếp theo |
| GM Scrape Job | `paused` | `Tạm dừng` (`warning`) | `Tiếp tục`, `Huỷ (×)` · Ẩn `Tạm dừng`, `Xoá` | Bấm `Tiếp tục` | Engine `googleMaps.resumeJob` | `running` (hoặc `conflict` nếu đang có job khác `running`) |
| GM Scrape Job | `paused` | `Tạm dừng` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` |
| GM Scrape Job | `paused_requires_action` | `Cần xử lý` (`warning`) + dòng `actionHint` | `Tiếp tục`, `Huỷ (×)` | Bấm `Tiếp tục` | Engine `googleMaps.resumeJob` → `runner.confirm_action` | Nếu trang đã `Ready` → `running`; nếu chưa xong CAPTCHA / mới mở lại browser → giữ nguyên `paused_requires_action` |
| GM Scrape Job | `paused_requires_action` | `Cần xử lý` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` |
| GM Scrape Job | `paused_limit_reached` | `Chạm giới hạn` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Tiếp tục` | Engine `googleMaps.resumeJob` | `running` (chấp nhận cắt giảm vùng) |
| GM Scrape Job | `paused_limit_reached` | `Chạm giới hạn` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` |
| GM Scrape Job | `interrupted` | `Bị gián đoạn` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Tiếp tục` | Engine `googleMaps.resumeJob` | `running` |
| GM Scrape Job | `interrupted` | `Bị gián đoạn` (`warning`) | `Tiếp tục`, `Huỷ (×)` | Bấm `Huỷ (×)` | Engine `googleMaps.cancelJob` | `cancelled` |
| GM Scrape Job | `partial` | `Một phần` (`warning`) | `Thử lại N ô lỗi` *(nếu `failed_units > 0`)*, `Thử lại tìm email`, `Xoá (trash)` · Ẩn `Tạm dừng`, `Tiếp tục`, `Huỷ` | Bấm `Thử lại N ô lỗi` | Engine `googleMapsMore.retryFailedUnits` | `queued` → `running` (hoặc `conflict` nếu có job khác đang chạy) (`[GM-1]`, `[ERR-1]`) |
| GM Scrape Job | `partial` | `Một phần` (`warning`) | `Thử lại tìm email`, `Xoá` | Bấm `Thử lại tìm email` | Engine `googleMapsMore.retryEmailEnrichment` | `running` (`stage=email_enrichment`); nếu không có email lỗi hoặc đang bận → `conflict` (`[GM-1]`, `[ERR-1]`) |
| GM Scrape Job | `partial` | `Một phần` (`warning`) | `Xoá (trash)` | Bấm `Xoá` | Rul `googleMaps.deleteJob` | *(đã xoá khỏi DB)* |
| GM Scrape Job | `failed` | `Lỗi` (`danger`) | `Thử lại N ô lỗi` *(nếu `failed_units > 0`)*, `Xoá (trash)` · Ẩn `Thử lại tìm email`, `Huỷ` | Bấm `Thử lại N ô lỗi` / `Xoá` | Engine `retryFailedUnits` / Rul `deleteJob` | `queued → running` / *(đã xoá)* |
| GM Scrape Job | `completed` | `Hoàn tất` (`success`) | Chỉ `Xoá (trash)` | Bấm `Xoá` | Rul `googleMaps.deleteJob` | *(đã xoá khỏi DB)* |
| GM Scrape Job | `cancelled` | `Đã huỷ` (`danger`) | Chỉ `Xoá (trash)` | Bấm `Xoá` | Rul `googleMaps.deleteJob` | *(đã xoá khỏi DB)* |
| GM Scrape Job | `completed`/`partial`/`failed`/`cancelled` | *(terminal)* | Ẩn `Tạm dừng`/`Tiếp tục`/`Huỷ` | Bấm đúp / gọi race `pause`/`resume`/`cancel` | Engine `pauseJob`/`resumeJob`/`cancelJob` | `cancel` trên `cancelled` idempotent trả `Ok`; còn lại lỗi `conflict` (`[ERR-1]`) |

---

### Nhóm 2: WhatsApp Outreach Campaigns (`whatsapp_outreach_campaigns`) & Recipients (`whatsapp_campaign_recipients`)

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| WA Campaign | *(tạo mới)* | — | `Tạo chiến dịch` (khoá khi `creating()`) | Bấm `Tạo chiến dịch` | Rul `campaigns.createWhatsappCampaign` → Rul `campaigns.populateWhatsappCampaignRecipients` | `draft` (người nhận hợp lệ → `pending`, không hợp lệ/suppressed → `skipped`) |
| WA Campaign | `draft` | Hiện: `draft` *(nên: `Nháp`)* (`neutral`) (`[WA-4]`) | Hiện: `Xem chi tiết`, `Bắt đầu` *(thiếu `Huỷ`, thiếu `disabled={controlling}`)* (`[WA-2]`, `[WA-3]`) | Bấm `Bắt đầu` | Engine `campaigns.startWhatsappCampaign` | `queued` → task `run_campaign_worker` đẩy `running` (nếu thiếu tài khoản → `invalid_request`) |
| WA Campaign | `draft` | `Nháp` (`neutral`) | *(Nên thêm `Huỷ`)* (`[WA-3]`) | Bấm `Huỷ` | Rul `campaigns.cancelWhatsappCampaign` | `cancelled` (mọi `pending` recipient → `skipped: campaign_cancelled`) |
| WA Campaign | `queued` | Hiện: `queued` *(nên: `Đang chờ`)* (`warning`) | **LỆCH `@151e22e`:** Hiện `Bắt đầu`, ẩn `Tạm dừng`/`Huỷ` (`[WA-1]`). **Chuẩn sau #354:** `Xem chi tiết`, `Tạm dừng`, `Huỷ` (khoá khi `controlling`) | Bấm `Tạm dừng` | Rul `campaigns.pauseWhatsappCampaign` | `paused` *(Cảnh báo race `[WA-2]`: nếu task vừa spawn chưa chạy `L824` có thể ghi đè lại `running`)* |
| WA Campaign | `queued` | `Đang chờ` (`warning`) | `Tạm dừng`, `Huỷ` | Bấm `Huỷ` | Rul `campaigns.cancelWhatsappCampaign` | `cancelled` (`pending` recipients → `skipped`) |
| WA Campaign | `queued` | `Đang chờ` (`warning`) | — | Task `run_campaign_worker` mở DB | Engine `campaign.rs:823` | `running` |
| WA Campaign | `running` | Hiện: `running` *(nên: `Đang chạy`)* (`success`) | `Xem chi tiết`, `Tạm dừng`, `Huỷ` *(cần khoá `controlling`)* (`[WA-2]`) | Bấm `Tạm dừng` | Rul `campaigns.pauseWhatsappCampaign` | `paused` trên SQLite; `run_campaign_worker` dừng ở **đầu lô kế tiếp** (`L835`), **KHÔNG dừng giữa lô đã claim** (`[WA-2]`) |
| WA Campaign | `running` | `Đang chạy` (`success`) | `Tạm dừng`, `Huỷ` | Bấm `Huỷ` | Rul `campaigns.cancelWhatsappCampaign` | `cancelled` trên SQLite (`pending → skipped`); người nhận `running` trong lô hiện tại vẫn tiếp tục gửi hết lô (`[WA-2]`) |
| WA Campaign | `running` | `Đang chạy` (`success`) | — | Hết người nhận `pending`/`running` (`active_pending_or_running == 0`) | Engine `refresh_campaign_counters` (`campaign.rs:519`) | `completed` (`completed_at = now`) |
| WA Campaign | `running` | `Đang chạy` (`success`) | — | Tắt app / khởi động lại | Engine `recover_interrupted_campaigns_all` (`campaign.rs:790`) | Reset recipients `running` (chưa có `message_id`) về `pending` *(lưu ý: chưa tự gọi `run_campaign_worker` chạy lại sau restart!)* |
| WA Campaign | `paused` | Hiện: `paused` *(nên: `Tạm dừng`)* (`warning`) | `Xem chi tiết`, `Tiếp tục`, `Huỷ` | Bấm `Tiếp tục` | **LỆCH `@151e22e`:** Rul `campaigns.resumeWhatsappCampaign` (chỉ đổi SQLite `queued`, vỏ rỗng!). **Chuẩn sau #354:** Engine `campaigns.startWhatsappCampaign` (`[WA-1]`) | `queued` → `running` (đánh thức thật `run_campaign_worker`) |
| WA Campaign | `paused` | `Tạm dừng` (`warning`) | `Tiếp tục`, `Huỷ` | Bấm `Huỷ` | Rul `campaigns.cancelWhatsappCampaign` | `cancelled` |
| WA Campaign | `completed` / `failed` / `cancelled` | `completed`/`failed`/`cancelled` (`success`/`danger`) | Chỉ `Xem chi tiết` *(ẩn mọi nút điều khiển)* | Gọi race `pause`/`cancel` trực tiếp vào worker | Rul `pauseWhatsappCampaign` / `cancelWhatsappCampaign` | **[PASS] `[WA-3]`** `cancel` hiện ghi đè `completed → cancelled` và trả `ok:true`; chuẩn phải trả lỗi `conflict`! |
| WA Recipient | `pending` | `pending` (`neutral`) | *(Chỉ xem trong DetailsModal)* | Worker claim lô (`claim_next_recipients`) | Engine `campaign.rs:385` | `running` (`attempt_count + 1`) |
| WA Recipient | `pending` | `pending` (`neutral`) | — | Chiến dịch bị `Huỷ` | Rul `cancelWhatsappCampaign` | `skipped` (`skip_reason = 'campaign_cancelled'`) |
| WA Recipient | `running` | `running` (`warning`) | — | Trúng danh sách chặn (`contact_suppression_list`) | Engine `campaign.rs:894` | `skipped` (`opt_out_suppressed`) |
| WA Recipient | `running` | `running` (`warning`) | — | Gửi thành công qua `WhatsAppClient` | Engine `campaign.rs:999` | `sent` → (`delivered` → `read` khi có biên nhận) |
| WA Recipient | `running` | `running` (`warning`) | — | Gửi thất bại (`InvalidRecipient` / `AmbiguousTimeout` / khác) | Engine `campaign.rs:1012-1017` | `blocked` (`danger`) / `delivery_unknown` *(UI đang tô `neutral`, cần sửa `[WA-4]`)* / `failed` (`danger`) |

---

### Nhóm 3: Chiến dịch đa bước Unified Campaigns (`campaigns`) & Executions (`campaign_executions`)

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| Unified Campaign | *(tạo mới)* | — | `Lưu chiến dịch` (khoá khi `saving \|\| stepsState !== "ready"`) | Bấm `Lưu chiến dịch` | Rul `campaigns.saveUnifiedCampaign` | `DRAFT` |
| Unified Campaign | `DRAFT` | `Bản nháp` (`neutral`) | `Chạy` (khoá khi `busy`), `Sửa`, `Ghi danh`, `Báo cáo`, `Xoá` | Bấm `Chạy` | Rul `campaigns.startUnifiedCampaign` → kích ngay `tickUnifiedCampaignsOnce()` (`rsale-campaign-scheduler --claim` → `rsale-engine` → `--complete`) | `ACTIVE` và thực thi ngay các `campaign_executions` đến hạn (`[PASS]` #355) |
| Unified Campaign | `DRAFT` | `Bản nháp` (`neutral`) | `Sửa`, `Ghi danh`, `Xoá` | Bấm `Ghi danh` / `Sửa` / `Xoá` | Rul `enrollLeadsIntoCampaign` / `saveUnifiedCampaign` / `deleteUnifiedCampaign` | Tạo `campaign_executions(PENDING)` (không bị claim khi còn `DRAFT`) / Cập nhật steps / Xoá chiến dịch (`[PASS]` #355) |
| Unified Campaign | `ACTIVE` | `Đang chạy` (`success`) | `Dừng` (khoá khi `busy`), `Sửa`, `Ghi danh`, `Báo cáo`, `Xoá` *(khoá khi `ACTIVE`)* | Bấm `Dừng` | Rul `campaigns.pauseUnifiedCampaign` | `PAUSED` (scheduler bỏ qua chiến dịch `PAUSED`, không claim thêm `PENDING`) (`[PASS]` #355) |
| Unified Campaign | `ACTIVE` | `Đang chạy` (`success`) | `Sửa` | Lưu sửa có xoá bước đang có lead `PENDING` | Rul `unifiedCampaignSaveImpact` → xác nhận → `saveUnifiedCampaign(..., true)` | Giữ `ACTIVE`; `campaign_executions` bước bị xoá chuyển `PENDING → CANCELLED`; bước cũ đánh dấu `retired_at` nếu còn lịch sử (`[PASS]`) |
| Unified Campaign | `ACTIVE` | `Đang chạy` (`success`) | `Ghi danh` | Xác nhận ghi danh (`count > 0`) | Rul `enrollLeadsIntoCampaign` → kích ngay `tickUnifiedCampaignsOnce()` | Tạo `campaign_executions(PENDING)` và thực thi ngay lập tức, phát `unified-campaign-updated` (`[PASS]` #355) |
| Unified Campaign | `PAUSED` | `Tạm dừng` (`warning`) | `Chạy` (khoá khi `busy`), `Sửa`, `Ghi danh`, `Báo cáo`, `Xoá` | Bấm `Chạy` | Rul `campaigns.startUnifiedCampaign` → kích ngay `tickUnifiedCampaignsOnce()` | `ACTIVE` và tiếp tục thực thi các bước `PENDING` đến hạn (`[PASS]` #355) |
| Unified Campaign | *(khác `ACTIVE`/`PAUSED`, vd `COMPLETED`)* | Nhãn gốc của core (`statusLabel`) | Hiện nút `Chạy` | — | — | Không rơi mặc định sang `"Bản nháp"` (`[PASS]`) |
| Campaign Execution | `PENDING` | *(số đếm `chờ` trong Báo cáo)* | *(cập nhật tự động qua `unified-campaign-updated`)* | Đến hạn (`scheduled_at <= now`) trên chiến dịch `ACTIVE` | Rul `rsale-campaign-scheduler --claim` (Desktop 10s / Daemon `RUSTSALE_CAMPAIGN_TICK_MS` + `daemon.runCampaignTick`) | Nếu `retired_at IS NOT NULL` → `CANCELLED`; nếu điều kiện (`IF_NOT_REPLIED` qua `lead_journey_states` + `messages` v4, `IF_DEAL_STAGE_IS`, `IF_INTENT_IS`) không thoả → `SKIPPED`; ngược lại claim nguyên tử `PENDING → RUNNING`, render `{{key}}`/`[key]` + spintax `{a\|b}` và trả lệnh gửi thật (`[PASS]` #355) |
| Campaign Execution | `RUNNING` | *(đang gửi qua `rsale-engine`)* | — | Gọi op thật (`conversationActions.sendMessage` / `conversationNetwork.startDirect` / `campaigns.sendEmailOutreach`) → `--complete` | Rul `rsale-campaign-scheduler --complete` (guard `status='RUNNING'`, đối soát `email_outreach_history='SUCCESS'` với email) | `SENT` (+ upsert `lead_journey_states`=`OUTREACH` + `activities` + chèn bước sống kế tiếp `+delay_minutes` chống trùng) / `RETRY` (`PENDING` + `[Retry N/3]` lùi `+2/+4/+8m`, quá 3 lần → `FAILED`) / `FAILED` (`[PASS]` #355) |
| Campaign Execution | `RUNNING` *(treo do crash)* | — | — | Khởi động lại (`--recover-stale-seconds 60`) | Rul `rsale-campaign-scheduler --claim --recover-stale-seconds 60` | Bước đã `retired_at` → `CANCELLED`; còn sống → `PENDING` + `[Recovered] (N/3)` (tối đa 3 lần, quá 3 lần → `FAILED`) (`[PASS]` #355) |
| Campaign Execution | `PENDING` | *(số đếm `chờ`)* | — | Người dùng xoá bước đang chờ (`confirmRemovePending=true`) | Rul `campaigns.saveUnifiedCampaign` | `CANCELLED` |

---

### Nhóm 4: Facebook Hub — Scheduled Posts, Upload Sessions, Token Lifecycle & Comment Automations

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| FB Post | *(soạn mới — Đăng ngay)* | — | `Đăng ngay` (khoá khi `submittingPost`) | Bấm `Đăng ngay` | Rul `facebook.schedulePost` (`draft`) → Rul `facebook.publishPostNow` (`queued`, `scheduled_publish_time=null`) | `draft` → `queued` *(Rủi ro `[FB-4]`: bước 2 lỗi để lại `draft` mồ côi)* |
| FB Post | *(soạn mới — Lên lịch)* | — | `Lên lịch Đăng` (khoá khi `submittingPost`) | Bấm `Lên lịch Đăng` (`diff >= 0` hoặc `diff < 0`) | Rul `facebook.schedulePost` | `diff >= 600s && <= 30d`: `queued (meta)`; `0..599s` hoặc `>30d`: `queued (local_queued)`; `diff < 0`: `overdue_prompt (local_queued)` |
| FB Post | `draft` | `Bản nháp` (`warning`) | `Đăng ngay`, `Huỷ bài viết (trash)` (khoá khi `actingPostId`) | Bấm `Đăng ngay` / `Huỷ bài viết` | Rul `facebook.publishPostNow` / `facebook.cancelScheduledPost` | `queued (meta)` / *(xoá dòng)*. Nếu trả `false` phải báo cảnh báo xung đột & refresh (`[FB-1]`) |
| FB Post | `queued` | `Hàng đợi` (`warning`) | `Đăng ngay` *(thừa khi `scheduled_publish_time === null`, `[FB-2]`)*, `Huỷ bài viết (trash)` | Bấm `Đăng ngay` | Rul `facebook.publishPostNow` | `queued` (`scheduled_publish_time=NULL`, `mode=meta`); nếu scheduler vừa đổi sang `publishing`/`published` → trả `false` (**[PASS] `[FB-1]`**: UI báo xanh giả!) |
| FB Post | `queued` | `Hàng đợi` (`warning`) | `Huỷ bài viết (trash)` | Bấm `Huỷ bài viết` → xác nhận | Rul `facebook.cancelScheduledPost` | *(xoá dòng)*; nếu scheduler vừa đổi trạng thái → trả `false` (**[PASS] `[FB-1]`**: UI báo xanh giả!) |
| FB Post | `queued` | `Hàng đợi` (`warning`) | — | Tick 30s của `facebook-scheduler` (`lib.rs:478`) | Engine `FacebookScheduler::run_promotion_cycle` | Hết hạn cửa sổ → `overdue_prompt`; token không `valid` → `failed`; bắt đầu đẩy Meta → `publishing` → `published` / `scheduled_on_meta` / `delivery_unknown` / `failed` |
| FB Post | `overdue_prompt` | `Quá hạn` (`danger`) | `Đăng ngay`, `Huỷ bài viết (trash)` | Bấm `Đăng ngay` / `Huỷ bài viết` | Rul `facebook.publishPostNow` / `facebook.cancelScheduledPost` | `queued (meta)` / *(xoá dòng)* (cần check bool trả về `[FB-1]`) |
| FB Post | `publishing` | `Đang đăng` (`warning`) | *(Ẩn cả 2 nút — chỉ xem)* | Hoàn tất upload / Meta API trả lời | Engine `facebook-scheduler` (`reconcile_upload_sessions`) | `published` / `scheduled_on_meta` / `delivery_unknown` / `failed` |
| FB Post | `scheduled_on_meta` | `Meta đã lên lịch` (`neutral`) | *(Ẩn cả 2 nút)* | Đến giờ Meta xuất bản / đối soát | Engine `facebook-scheduler` | `published` / `failed` |
| FB Post | `delivery_unknown` | `Chưa rõ kết quả` (`danger`) | *(Ẩn cả 2 nút)* | Tick 30s đối soát feed Meta | Engine `FacebookScheduler::run_reconciliation_cycle` | `published` (nếu khớp hash trên feed) hoặc `failed` |
| FB Post | `failed` | `Thất bại` (`danger`) + `error_message` | Chỉ `Đăng ngay` (thử lại) · **Ẩn `Huỷ/Xoá`** (`[FB-2]`) | Bấm `Đăng ngay` | Rul `facebook.publishPostNow` | `queued (meta)` |
| FB Post | `published` | `Đã đăng` (`success`) | *(Ẩn cả 2 nút — terminal)* | Gọi race `publishPostNow`/`cancelScheduledPost` | Rul `facebook.publishPostNow` / `cancelScheduledPost` | Trả `false` (0 dòng đổi — UI phải không báo xanh `[FB-1]`) |
| FB Upload Session | `init_pending` → `in_progress` → `finishing` | *(ẩn, nội bộ scheduler)* | — | Tick 30s `reconcile_upload_sessions` | Engine `facebook/scheduler.rs:1024-1782` | `completed` (gán `video_id`) hoặc `failed` (kéo bài `publishing → failed`) |
| FB Page Token | `valid` / `expired` / `invalid` / `revoked` / *(thiếu)* | `Token hoạt động` (`success`) / `Token hết hạn` / `Token không hợp lệ` / `Token bị thu hồi` (`danger`) / `Token thiếu / chưa xác minh` (`warning`) | Cài đặt: `Tải Page` → `Kết nối`, `Xoá` | Kết nối lại Page / Xoá Page / Graph API trả HTTP 401 hoặc Meta error code `190` khi quét bình luận | Worker `facebook.discoverPages` → `facebook.saveAccount` / Rul `facebook.deleteAccount` / Rul `rsale-fb-poller` (`fb_automations.rul`) | `valid` khi kết nối lại; `expired` tự động cập nhật khi Graph API báo 401/190 (`[PASS]` #356). Khi `deleteAccount`: xoá token, ngắt `channel_accounts`, chuyển các bài mở & upload session sang `failed` |
| FB Comment Rule | `is_enabled = true` / `false` | `Đang bật` (`success`) / `Đã tắt` (`neutral`) | `Tắt`/`Bật` (khoá `togglingRuleId`), `Sửa`, `Xoá` (khoá `deletingRuleId`), `Quét bình luận ngay` (`fb-poll-comments-now`, khoá `pollingComments`) | Bấm `Tắt`/`Bật` / `Xoá` / `Quét bình luận ngay` / Tick 30s (`startFacebookCommentPoller` hoặc `rsale-fb-poller --loop`) | Rul `facebook.updateCommentAutomation` / `deleteCommentAutomation` / Rul `rsale-fb-poller` (`--once` / `--loop`, 4 chế độ `contains`/`all`/`exact`/`regex`, loop guard, 7-day window) | Đảo `is_enabled` / *(xoá dòng)* (`[FB-1]`); khi quét: claim nguyên tử `BEGIN IMMEDIATE` + `INSERT OR IGNORE` vào `facebook_comment_logs`, phát `facebook-comments-polled` để `FacebookHubScreen` tự refresh (`[PASS]` #356) |
| FB Comment Log | `like_status` / `public_reply_status` / `private_reply_status`: `none` → `processing` → `success` / `failed` / `skipped` / `delivery_unknown` | `success` (`success`), `failed` (`danger`), `processing`/`pending`/`queued`/`delivery_unknown` (`warning`), `none`/`skipped` (`neutral`) | Nút `Quét bình luận ngay` (`fb-poll-comments-now`, single-flight chống bấm đúp) + lọc & tìm kiếm (`all`/`success`/`failed`/`skipped`) | `rsale-fb-poller` thực thi Auto-Like (`POST /{comment_id}/likes`), Public Reply (`POST /{comment_id}/comments`), Private Reply (`POST /{page_id}/messages`) | Rul `rsale-fb-poller` (ghi log + redact Bearer token, `owner_id`/`claim_deadline` giải phóng khi xong) + Rul `facebook.commentLogs` | Bước không cấu hình giữ `none`; thiếu `sender_psid` → `skipped` (`missing_sender_id`); HTTP 4xx (≠429) → `failed`; HTTP 429/5xx/timeout → `delivery_unknown` (không retry mù quáng); lặp lại comment cũ → idempotent bỏ qua (`[PASS]` #356) |

---

### Nhóm 5: Duyệt đề xuất AI (`ai_action_proposals`)

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| AI Proposal | `PENDING` | `CHỜ DUYỆT` (`warning`) | `Bằng chứng` *(nếu `lead_id !== null`)*, `Từ chối`, `Chỉnh sửa (pencil)`, `Duyệt` · Khoá khi `reviewing()` | Bấm `Duyệt` | Rul `ai.reviewProposal(id, "APPROVED", "Human Reviewer")` | `APPROVED` (chỉ ghi sổ, không tự gửi tin). Nếu đã đổi ở nơi khác → `conflict` (**[PASS] `[AI-1]`**: `review()` thiếu callback `refresh`!) |
| AI Proposal | `PENDING` | `CHỜ DUYỆT` (`warning`) | `Từ chối`, `Chỉnh sửa`, `Duyệt` | Bấm `Từ chối` | Rul `ai.reviewProposal(id, "REJECTED", "Human Reviewer")` | `REJECTED` (hoặc `conflict` — cần sửa `[AI-1]`) |
| AI Proposal | `PENDING` | `CHỜ DUYỆT` (`warning`) | `Chỉnh sửa` → Modal `Lưu & Duyệt` (khoá khi `reviewing \|\| editProblem !== null`) | Bấm `Lưu & Duyệt` (có đổi chữ) | Rul `ai.editProposal(id, content)` → Rul `ai.reviewProposal(id, "APPROVED", "Human Reviewer (Edited)")` | `APPROVED` với nội dung mới. Nếu đã đổi ở nơi khác → `conflict` (`already <S>`), **cần tự đóng modal** (`[AI-2]`) |
| AI Proposal | `APPROVED` | `ĐÃ DUYỆT` (`success`) | Chỉ `Bằng chứng` *(ẩn `Duyệt`/`Từ chối`/`Sửa`)* | Gọi qua CLI/MCP/race: `reviewProposal` sang `APPLIED` / `REJECTED` / `PENDING` | Rul `ai.reviewProposal` | Hợp lệ theo backend (`ai/commands.rs:375`); gửi lại `APPROVED` hoặc `editProposal` → `conflict` (`already APPROVED`) |
| AI Proposal | `REJECTED` | `ĐÃ TỪ CHỐI` (`danger`) | Chỉ `Bằng chứng` | Gọi qua CLI/MCP/race: `reviewProposal` sang `PENDING` | Rul `ai.reviewProposal` | `PENDING` (mở lại duyệt); gửi `APPROVED`/`REJECTED`/`APPLIED` hoặc `editProposal` → `conflict` (`already REJECTED`) |
| AI Proposal | `APPLIED` | `ĐÃ ÁP DỤNG` (`success`) | Chỉ `Bằng chứng` | Mọi lệnh `reviewProposal` / `editProposal` | Rul `ai.reviewProposal` / `ai.editProposal` | Terminal — luôn trả `conflict` (`already APPLIED; its status cannot change`) |

---

### Nhóm 6: Hội thoại Outbox, Đính kèm Spool, Import Spool & Phiên kênh QR (Zalo / WhatsApp)

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| Composer Attachment | *(chọn tệp / dán ảnh)* | — | Nút đính kèm / dán ảnh (khoá khi `pickingFiles()`) | Chọn ≤10 tệp (≤8 MiB/tệp) hoặc dán PNG | Shell `mediaSpool.ts` ghi `<dataDir>/attachment-spool/<uuid>.<ext>` → Engine `stageAttachmentPaths` → xoá bản incoming | `ready` (gắn `stagedAttachmentId`, tải thumbnail qua `readStagedImageDataUrl`). Quá 8 MiB / trống / sai định dạng → `GapError("invalid_request")` |
| Composer Attachment | `ready` | Chip tệp + ảnh thu nhỏ | Nút xoá tệp (`×`) | Bấm xoá tệp | `removing` → Engine `discardStagedAttachment` | *(xoá khỏi composer)*; nếu `not_found` (hết hạn) cũng tự dọn sạch (`[PASS]`); lỗi khác hoàn lại `ready` |
| Composer Attachment | `ready` | Chip tệp | Nút `Gửi` | Bấm `Gửi` (kèm chữ/reply/mention) | Engine `conversationActions.sendBatch` | Thành công → xoá composer (`claimed`). Nếu `stage_expired` (`-302`) / `stage_already_claimed` (`-303`) → **BUG `[CONV-2]`**: tệp hết hạn còn kẹt trong composer |
| Import Spool File | *(chọn Excel/CSV)* | — | `Chọn tệp` (khoá khi `running()`) | Chọn `.xlsx`/`.xls`/`.csv` (≤8 MiB) | Shell `importSpool.ts` ghi `<dataDir>/import-spool/<uuid>.<ext>` → Engine `importLeads.inspectFile` | `inspected` (hiển thị cột/preview); bấm Nhập → Engine `importLeads.execute`; đóng/huỷ → Engine `importLeads.discardFile` + `sweepImportSpool` lúc khởi động (`[PASS]`) |
| Outbound Message | *(soạn tin)* | — | `Gửi` *(**[PASS] `[CONV-1]`** thiếu `if (sending()) return;` trong `send()`)* | Bấm `Gửi` / `sendSticker` | Engine `conversationActions.sendMessage` hoặc `sendBatch` | `queued` → `sending` → `sent` → `delivered`/`read`; lỗi có mã chuẩn `-300..-327` (`account_disconnected`, `provider_auth`, `provider_rate_limited`, `delivery_unknown` `action:"fix"`, v.v.) |
| Outbound Message | `queued` / `sending` / `failed` / `delivery_unknown` | **BUG `[CONV-3]`:** Không hiện badge trạng thái & ẩn `errorMessage` | **BUG `[CONV-3]`:** Vẫn hiện `Thu hồi`, `Chuyển tiếp`, `Trả lời`, `Ghim`, `Cảm xúc` | Bấm `Thu hồi` / `Chuyển tiếp` | Engine `conversationNetwork.recallMessage` / `forwardMessage` | `recall_not_allowed` (`-310`) / `forward_source_missing_provider_ids` (`-319`, tin không có chữ lẫn mã trên kênh) |
| Outbound Message | `sent` / `delivered` / `read` | Không có badge lỗi (chỉ kênh + giờ) | `Trả lời`, `Cảm xúc`, `Ghim`, `Chuyển tiếp`, `Thu hồi`, `Sao chép` | Bấm `Thu hồi` → xác nhận | Engine `conversationNetwork.recallMessage` | `recalled` (ẩn nội dung, ẩn toàn bộ thanh nút tác vụ); nếu quá hạn → `recall_not_allowed` (`-310`) |
| Outbound Message | `sent` / `delivered` / `read` | *(như trên)* | `Chuyển tiếp` | Chọn đích cùng tài khoản → xác nhận | Engine `conversationNetwork.forwardMessage` (tin chữ) hoặc, với ảnh/tệp, `conversationNetwork.stageFromAttachment` + `conversationActions.sendBatch` cho từng đích (RS #525) | Tạo tin mới ở hội thoại đích; tin không phải chữ/ảnh/tệp → `forward_source_unsupported` (`-328`); không lấy được tệp gốc → `forward_media_unavailable` (`-329`); sai tài khoản → `forward_target_account_mismatch` (`-320`); quá số đích → `-321`; mơ hồ → `forward_delivery_unknown` (`-322`, không retry) |
| Outbound Message | `recalled` | *"Tin nhắn đã được thu hồi"* | Ẩn toàn bộ nút tác vụ (`!recalled()`) | — | — | Terminal (`[PASS]`) |
| Zalo QR Session | `idle` | — | `Thêm tài khoản Zalo` | Bấm `Thêm tài khoản Zalo` | Engine `zalo.startQrLogin` (timeout 10 phút) | `connecting` (`qrOpen=true`, `starting=true`, `"Đang kết nối Zalo…"`) |
| Zalo QR Session | `connecting` / `waiting` | Ảnh QR đọc từ `qr-spool` + `"Quét mã bằng ứng dụng Zalo…"` | `Đóng` | Sự kiện `zalo-qr-code` | Engine `zalo_ops/qr.rs:368` → Shell `qrPngDataUrl` | `waiting` (hiển thị QR PNG). **[PASS] `[QR-1]`** không gọi `qrError.set(null)` nên nếu trước đó từng `expired`, chữ báo lỗi đỏ vẫn dính! |
| Zalo QR Session | `waiting` | Ảnh QR | `Đóng` | Sự kiện `zalo-qr-expired` | Engine `zalo_ops/qr.rs:391` (`Continue` — tạo QR mới) | **[PASS] `[QR-1]`** UI báo lỗi chết `"Mã QR đã hết hạn. Đóng hộp thoại rồi thêm lại."` dù Engine đang tạo QR mới! |
| Zalo QR Session | `waiting` | Ảnh QR | `Đóng` | Bấm `Đóng` | `closeQr()` *(chỉ `qrOpen.set(false)`, KHÔNG huỷ op Engine)* | **[PASS] `[QR-1]`** `starting()` kẹt `true` tới 10 phút -> bấm lại `Thêm tài khoản Zalo` bị liệt! |
| Zalo QR Session | `waiting` | Ảnh QR | `Đóng` | Sự kiện `zalo-qr-scanned` | Engine `zalo_ops/qr.rs:385` | `scanned` (`"Đã quét bởi <name>. Xác nhận trên điện thoại."`) |
| Zalo QR Session | `scanned` | Trạng thái chờ xác nhận | `Đóng` | Sự kiện `zalo-qr-declined` / `zalo-qr-error` | Engine `zalo_ops/qr.rs:400, 301` (`Cancel`, xoá PNG) | `declined` / `error` (hiển thị `qrError`, `starting=false`) |
| Zalo QR Session | `scanned` | Trạng thái chờ xác nhận | `Đóng` | Sự kiện `zalo-qr-success` | Engine `zalo_ops/qr.rs:635` (lưu DB + restart supervisor + xoá PNG) | `confirmed` → đóng modal, toast xanh, `load()` danh sách tài khoản |
| WhatsApp QR Session | `idle` | — | `Thêm tài khoản WhatsApp` | Bấm `Thêm tài khoản WhatsApp` | Engine `conversationNetwork.startWhatsappQr(attemptId)` | `connecting` (`qrOpen=true`, `qrStarting=true`). Nếu throw → `error` (**[PASS] `[QR-2]`** chưa xoá `qrStatus`) |
| WhatsApp QR Session | `connecting` / `waiting` | Ảnh QR (Engine `whatsappQrPngPath` → `mediaSpool` đọc `qr-spool`) + `Mã #seq · còn Xs` | `Đóng` | Sự kiện `whatsapp-qr-code` (khớp `attemptId`) | Engine `whatsapp/login.rs:184` → `mediaBridge.whatsappQrImage` | `waiting` (cập nhật QR mới theo `sequence`, tự xoay khi hết hạn) |
| WhatsApp QR Session | `connecting` / `waiting` | Ảnh QR | `Đóng` | Bấm `Đóng` | Engine `conversationNetwork.cancelWhatsappQr(attemptId)` | `cancelled` (huỷ task & xoá `temp_<attempt>.db`) (`[PASS]`) |
| WhatsApp QR Session | `waiting` | Ảnh QR | `Đóng` | Sự kiện `whatsapp-login-success` (khớp `attemptId`) | Engine `whatsapp/login.rs:245` | `confirmed` → đóng modal, toast xanh, `load()` tài khoản |
| WhatsApp QR Session | `waiting` | Ảnh QR | `Đóng` | Sự kiện `whatsapp-login-error` (khớp `attemptId`) | Engine `whatsapp/login.rs` | `error` (`qrError` đỏ, `qrStatus=""`) |
| Channel Account (Zalo/WA) | `connected` / `disconnected` / `expired` | Zalo: 2 badge `authStatus` + `runtimeStatus`; WA: `Đã kết nối` | Zalo: `Kết nối lại` (khoá `reconnecting`), `Kiểm tra` (khoá `busy`), `Xoá`; WA: `Ngắt kết nối` | Bấm `Kết nối lại` / `Kiểm tra` / `Xoá` | Engine `zalo.reconnect` / `zalo.verifySession` / `zalo.deleteSession` / `disconnectWhatsappAccount` | Cập nhật trạng thái phiên hoặc xoá/ngắt tài khoản (`[PASS]`) |

---

### Nhóm 7: Khung vỏ Shell — Updater, License Gate & Engine Sidecar

| Thực thể | Trạng thái hiện tại (S) | Nhãn/Badge UI | Nút hiển thị / Nút khoá | Thao tác / Sự kiện (E) | Lệnh Wire (Worker/Engine/NSH) | Trạng thái đích (S') / Mã lỗi chuẩn |
|---|---|---|---|---|---|---|
| App Updater | `idle` / `up-to-date` | Settings: `"Chưa kiểm tra"` / `"Đang dùng bản mới nhất."` | `Kiểm tra cập nhật` (mở) | Bấm `Kiểm tra cập nhật` | `nsh/updater` `checkForUpdate()` | `checking` |
| App Updater | `checking` | `"Đang kiểm tra…"` | `Kiểm tra cập nhật` (khoá `updateBusy`) | `checkForUpdate()` trả kết quả | `nsh/updater` | Có bản mới → `available`; không có → `up-to-date`; lỗi → `error` |
| App Updater | `available` (`canInstall=true`) | Badge `vX.Y.Z` (`success`) | Modal: `Để sau`, `Cập nhật ngay`; Settings: `Tải và cài`, `Kiểm tra cập nhật` | Bấm `Cập nhật ngay` | `nsh/updater` `downloadUpdate(onProgress)` | `downloading` (khoá đóng modal `preventClose=true`) |
| App Updater | `available` (`canInstall=false`) | Banner cảnh báo `"Cần cập nhật thủ công"` + `releaseUrl` | Modal: `Để sau`, `Cập nhật ngay` (**khoá**) | Bấm `Để sau` | `closeUpdateModal()` | Đóng modal, giữ `available` |
| App Updater | `downloading` | Thanh tiến độ `%` + `Đã tải / Tổng` | Modal chỉ hiện `Đang cập nhật…` (**khoá**), `preventClose=true`; Settings khoá `Kiểm tra cập nhật` | Hoàn tất tải / Lỗi tải | `nsh/updater` `downloadUpdate` | `downloaded` (`100%`) / `error` (giữ `availableVersion` để bấm `Cập nhật ngay` tải lại) |
| App Updater | `downloaded` | Banner xanh `"Tải bản cập nhật thành công!"` | Modal: `Để sau`, `Khởi động lại ngay`; Settings: `Tải và cài`, `Kiểm tra cập nhật` *(chưa khoá!)* | Bấm `Khởi động lại ngay` | `nsh/updater` `installAndRestart()` | Khởi động lại app. **[PASS] `[UPD-1]`** thiếu khoá bấm đúp, và nếu lỗi chuyển sang `error` làm mất nút `Khởi động lại ngay`! |
| App Updater | `downloaded` | *(đã tải xong, user bấm `Để sau`)* | Settings: `Kiểm tra cập nhật` (**chưa khoá!**) | Bấm `Kiểm tra cập nhật` | `checkForAppUpdate()` | **[PASS] `[UPD-1]`** bị ghi đè `downloaded → checking → available` (`progress=0`), buộc tải lại từ đầu! |
| App Updater | `error` | Banner đỏ `"Cập nhật thất bại"` + `errorMessage` | Modal: `Để sau`, `Cập nhật ngay` *(khoá nếu `availableVersion === null \|\| !canInstall`)* | Bấm `Cập nhật ngay` / `Kiểm tra cập nhật` | `downloadUpdate()` / `checkForUpdate()` | `downloading` / `checking` |
| License Gate | `unconfigured` (`configured=false`) | Banner `"Chưa cấu hình máy chủ bản quyền"` | Cho phép đóng modal (`preventClose=false`); khoá `Đăng nhập`/`Đăng ký`/`Tạo đơn`; mở `Sao chép HWID`, `Kiểm tra lại` | Bấm `Kiểm tra lại` | Engine `license.refresh` | Cập nhật `LicenseSnapshot` (nếu vẫn `unconfigured`, giữ cổng tắt) |
| License Gate | `unauthenticated` (`configured=true`, `verified=false`) | Badge `"Cần kích hoạt"` (`warning`), tự nhảy tab `Tài khoản` | `preventClose=true` (ẩn nút `×`); `Đăng nhập`/`Đăng ký` (khoá khi `licenseLoading`) | Bấm `Đăng nhập` | Engine `license.signIn` | Nếu hợp lệ → `verified` (`device_registered`/`existing_device`, `preventClose=false`, nhảy tab `Trạng thái`); sai mật khẩu → `LICENSE_INVALID_CREDENTIALS` (`-232`); quá thiết bị/hết hạn → giữ `preventClose=true` |
| License Gate | `subscription_expired` / `device_limit_exceeded` / `device_blocked` | Banner cảnh báo lý do cụ thể (`invalidReasonTitle`) | `preventClose=true`; tab `Thiết bị` mở `Thu hồi` (2 bước xác nhận); tab `Nâng cấp` mở `Tạo đơn thanh toán` | Thu hồi thiết bị cũ / Thanh toán thành công | Engine `license.revokeDevice` / `license.createPayment` + event `license-changed` | `verified` (`allowed=true`, `preventClose=false`). **Ghi chú `[LIC-2]`:** `device_limit_exceeded` tự nhảy tab `upgrade` thay vì `devices` |
| License Gate | `verified` (`allowed=true`, `device_registered`/`existing_device`) | Banner xanh `"Bản quyền hợp lệ"` + gói + hạn + số thiết bị | `preventClose=false` (hiện nút `×`), `Kiểm tra lại`, `Đăng xuất`, `Thu hồi` | Bấm `Đăng xuất` | Engine `license.signOut` | `unauthenticated` (`preventClose=configured()`, nhảy tab `Tài khoản`, huỷ đơn thanh toán đang chờ) |
| License Gate | `verified` (gặp lỗi mạng khi `refresh`) | Banner đỏ `LICENSE_NETWORK_ERROR` (`-233`) | Giữ nguyên `verified=true` (`licenseEngine.ts:777`, không khoá nhầm phiên đã xác thực) | Bấm `Kiểm tra lại` | Engine `license.refresh` | Thử lại xác thực (`[PASS]`) |
| License Payment | `none` (`transaction=null`) | Danh sách gói (`PRO`, `ENTERPRISE`) | Chọn gói + `Tạo đơn thanh toán` (khoá khi `licenseLoading \|\| !licenseConfigured`) | Bấm `Tạo đơn thanh toán` | Engine `license.createPayment(plan_id)` | `pending` (`polling=true`, hiện VietQR + mã đơn + nội dung CK) |
| License Payment | `pending` (`polling=true`) | QR VietQR + `"Đang chờ xác nhận thanh toán tự động…"` | `Sao chép nội dung CK`, `Huỷ đơn & chọn gói khác` *(thiếu `disabled={licenseLoading}`, `[LIC-2]`)* | Sự kiện `license-payment-updated` (`completed` / `failed` / `canceled`) | Engine polling → event `license-payment-updated` + `license-changed` | `completed` → xoá `transaction`, hiện banner xanh, nhảy tab `Trạng thái`; `failed`/`canceled` → xoá `transaction`, hiện lỗi (trừ khi tự huỷ) |
| License Payment | `pending` (`polling=true`) | QR VietQR | Đổi gói / Bấm `Huỷ đơn & chọn gói khác` | Chọn gói khác hoặc bấm Huỷ | Engine `license.stopPaymentPolling(cancel_order=true)` | `none` (`transaction=null`, `polling=false`) |
| License Payment | `pending` (`polling=true`) | QR VietQR | Bấm `×` đóng modal (khi `preventClose=false`) | Đóng modal rồi mở lại | Engine `license.stopPaymentPolling(false)` → `openModal()` | **[PASS] `[LIC-1]`** `transaction` vẫn còn nhưng `polling=false`, UI không hiện nút `"Kiểm tra thanh toán"` để nối lại theo dõi! |
| Engine Sidecar (`SettingsScreen`) | `stopped` / `dead` | `Đã dừng` / `Không chạy được` | `Khởi động` (`engineCanStart=true`), ẩn/khoá `Dừng` | Bấm `Khởi động` | `startEngine()` → spawn `rsale-engine` | `starting` → `running` (nếu thiếu binary → `dead` + `engineProblem`) (`[PASS]`) |
| Engine Sidecar | `starting` / `running` / `backoff` | `Đang khởi động…` / `Đang chạy` / `Gặp lỗi, đang khởi động lại…` | `Dừng` (`engineCanStop=true`), khoá `Khởi động` | Bấm `Dừng` / Crash tiến trình | `stopEngine()` / Supervisor backoff | `stopping` → `stopped` / `backoff` → `running` hoặc `dead` (`[PASS]`) |
| Engine Sidecar | `stopping` | `Đang dừng…` | Khoá cả `Khởi động` và `Dừng` | Tiến trình con thoát hẳn | `EngineClient.stop()` | `stopped` (`[PASS]`) |

---
