# Runbook: build & deploy RustSale CRM (prod)

Sự cố 04/12/2026: hai bản build trong worktree mới thiếu `.env`, nên `vite build` rơi về
fallback `https://xyzcompany.supabase.co` trong `src/lib/services/supabaseClient.ts`.

## Build
```
heavy-job <bot> "RS: build <sha>" -- scripts/build-crm-release.sh <worktree>
```
Script copy `.env` vào worktree bằng `install -m 600` (không có lúc nào quyền 644) và **fail** nếu: thiếu dòng hoặc giá trị
`VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY`, URL là `xyzcompany` hoặc không đúng dạng `^https://[a-z0-9]+\.supabase\.co$`, bundle client không chứa host Supabase thật, hoặc bundle còn `xyzcompany.supabase.co`.
Tham số `[env-file]` phải là **đường dẫn tuyệt đối** (mặc định `/home/arch/Project/test/RustSale_v2/.env`); script tự
đổi sang `realpath` trước khi `cd` vào worktree, nhưng đừng dựa vào đó khi chạy qua `heavy-job` (thư mục hiện tại khác).
Chỉ sau khi bundle đạt mới đóng binary Tauri. Không in secret ra log.
(Không thể grep trong binary: asset web được nén; kiểm trên `build/`.)

## Swap
1. Outbox rỗng: `select count(*) from message_outbox_jobs where status not in ('completed','failed','cancelled','dead')` = 0.
2. Backup: `sqlite3 rustsale.db ".backup '<dir>/rustsale.db'"` + integrity_check, lưu binary đang chạy.
3. `cp new ~/.local/bin/rustsale-crm.tmp && mv -f` (nguyên tử), `systemctl --user stop rustsale-crm-prod.service`, rồi
   `systemd-run --user --unit=rustsale-crm-prod --setenv=DISPLAY=:0.0 --setenv=NO_AT_BRIDGE=1 --setenv=GTK_A11Y=none ~/.local/bin/rustsale-crm --autostart`.
4. Smoke: cổng 8787 lên (~1–2 phút), `/mcp` không token = 401, `tools/list` và `inbox_unread` có token trả 200, outbox không đổi.
