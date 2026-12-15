# Pha 3 (`#343` — Headless Daemon, Pure-Rul MCP 10 Tools, Pure-Rul CLI 15 Groups & Rootless Container) — Molecular E2E Inventory Matrix

- **Real-Binary Molecular Suite (`0` Rust mới, `100%` TypeScript/Bun):** `e2e/molecular/p3/MolPhase3Real.spec.ts`
  - **Chạy chế độ tự phát hiện (trên nhánh lẻ hoặc tích hợp từng phần):**
    ```sh
    bun test e2e/molecular/p3/MolPhase3Real.spec.ts
    ```
  - **Chạy cổng khóa sổ toàn bộ Pha 3 (bắt buộc đủ 100% binary `#344` + `#345` + `#346` + `#347` + `#348`, thiếu bất kỳ thành phần nào là FAIL ngay):**
    ```sh
    MOL_P3_REQUIRE_ALL=1 MOL_P3_PODMAN=1 bun test e2e/molecular/p3/MolPhase3Real.spec.ts
    ```
  - **Chỉ định thư mục binary đã biên dịch ngoài repo (tuỳ chọn):**
    ```sh
    MOL_P3_BIN_DIR=/tmp/rsv4-p3-staged bun test e2e/molecular/p3/MolPhase3Real.spec.ts
    ```
- **Bảo vệ Prod & Cô lập Tuyệt đối (`assertP3Sandbox`):**
  - Mọi tiến trình con, SQLite DB, spool ảnh, `local-api-clients.json`, `audit.jsonl` và volume Podman chỉ được ghi dưới `/tmp/rsv4-p3-mol-*` (`0700`/`0600`), dùng cổng loopback ephemeral (`!= 8787`).
  - Cấm tuyệt đối chạm `/home/arch/.local/share/rustsale-v4`, không nối OS D-Bus keyring (`DBUS_SESSION_BUS_ADDRESS=""`, `--secret-store file --secrets-dir <sandbox>/secrets`), không dùng `pkill`/`killall` (chỉ thu hồi đúng PID con do harness tự spawn).
  - Kiểm chứng `mtimeMs` của `~/.local/share/rustsale-v4` trước và sau ca chạy không đổi `0 ms`.

---

## 1. Ma trận Kiểm thử Phân tử Toàn cảnh Pha 3 (Component → Molecule → Wire Contract → Physical State → Security / Perf Gate → Status)

### Tầng A — `#344` (`PR #349`) Xoá sạch `local_api` Rust & Cổng chặn `Zero-New-Rust`

| Phân tử / Ràng buộc | Hợp đồng kỹ thuật | Kiểm chứng trạng thái vật lý | Security / CI Gate | Spec Test | Trạng thái hiện tại |
|---|---|---|---|---|---|
| **Xoá `local_api/` bên Rust** | `crates/rustsale-core/src/local_api/**` bị xoá 100%; gỡ `CoreConfig::local_api_port`, `local_api::server::spawn`, `DEV_LOCAL_API_PORT` | `existsSync("crates/rustsale-core/src/local_api") === false`; `0` HTTP/MCP server còn trong crate Rust | Xoá bề mặt tấn công Axum/Rust cũ | `P3-A1` | **PASS trên PR #349 (`41ac619`)** |
| **Gỡ `axum` khỏi prod `[dependencies]`** | `crates/rustsale-core/Cargo.toml` không còn `axum` trong `[dependencies]` (chỉ giữ ở `[dev-dependencies]` cho test webhook) | Parse TOML `[dependencies]` xác nhận `0` `axum` | Giảm dependency runtime | `P3-A1` | **PASS trên PR #349 (`41ac619`)** |
| **Bảo toàn NDJSON `rustsale-engine`** | Giữ nguyên `outbox_ops`, `media_spool`, `zalo_ops`, `whatsapp_ops` qua stdio NDJSON | `rustsale-engine` phản hồi `ping` / `media_spool` / `outbox_ops` bình thường | Không gãy desktop NSH & daemon | `P3-A2` | **PASS trên PR #349 (`41ac619`)** |
| **Guard `check-zero-new-rust.sh` & CI `paths:`** | Chặn 100% file `.rs` mới (kể cả `git mv` rename), sửa `rul-core/conversations/src/**/*.rs`, thêm crate vào `Cargo.toml` (kể cả `[dependencies] # comment` inline); CI `paths:` phủ `**/*.rs` & `**/Cargo.toml` | Chạy `scripts/v4/check-zero-new-rust.sh` + quét `.github/workflows/nsh-v4-*.yml` | **CHẶN B1 & B2 trên PR #349** (lọt `paths:` ngoài `crates/` và lọt `[dependencies] # comment` / `git mv`) | `P3-A3` | **CHẶN (`B1`, `B2` ở PR #349)** |

---

### Tầng B — `#345` `rustsale-daemon` (Unified Pure-Rul Local API Daemon + Process Supervisor)

| Phân tử / Endpoint / Op | Hợp đồng Wire (`HTTP/1.1` ↔ `NDJSON`) | Tác động vật lý (SQLite / Spool / Process / Audit) | Cổng Security & P99 | Spec Test | Trạng thái hiện tại |
|---|---|---|---|---|---|
| **ELF Thuần Rul & Cờ CLI** | `scripts/v4/build-rul-daemon.sh` -> ELF64 chỉ link `libc.so.6`; nhận `--data-dir`, `--port`, `--secret-store`, `--secrets-dir`, `--worker-bin`, `--engine-bin` | `readelf -d` chỉ có `libc.so.6`; `<data-dir>` ép mode `0700`; từ chối DB v2/v3 không tương thích | `0` Rust mới, `0` crate ngoài | `P3-B1` | Khung sẵn sàng (chờ `#345`) |
| **Giám sát tiến trình con & `GET /healthz`** | Spawn & multiplex `rustsale-rul-worker` (`db.open` handle `h`) + `rustsale-engine`; `GET /healthz` trả `{ok, status, version, worker, engine, uptime_ms}` | `SIGKILL` `rustsale-rul-worker` con -> daemon tự respawn, mở lại handle `h`, RPC kế tiếp `200 OK` | Chống treo mồ côi FD / zombie | `P3-B2` | Khung sẵn sàng (chờ `#345`) |
| **Xác thực Bearer SHA-256 & Hot-reload `mtime`** | Đọc `<data-dir>/local-api-clients.json` (`sha256`, `scopes`, `disabled`), so khớp constant-time, tự reload khi `mtime` đổi | Thu hồi token (`disabled: true`) -> hiệu lực tức thì không cần restart daemon | `401 UNAUTHORIZED` khi thiếu/sai/disabled token | `P3-B3` | Khung sẵn sàng (chờ `#345`) |
| **RBAC 5 Scope, Default-Deny & Rate-limit** | 5 scope: `inbox`, `timeline`, `read`, `crm_write`, `send`; chặn `db.open`/`db.close`/`shutdown` từ ngoài; cửa sổ trượt rate-limit | Ghi dòng `allowed: false` vào `<data-dir>/audit.jsonl` (`0600`, `O_NOFOLLOW`, `0` lộ Bearer token/body) | `403 FORBIDDEN` (`required_scope`), `429 RATE_LIMITED` + `Retry-After` | `P3-B4` | Khung sẵn sàng (chờ `#345`) |
| **10 `daemon.*` Composite Ops & `worker`/`engine` Passthrough** | `daemon.{status,events,inboxUnread,readTimeline,readAttachment,markRead,sendMessage,sendImage,leadUpsert,dealUpsert}` + forward `target: "worker"\|"engine"` | Đọc/ghi thật trên `rustsale.db` + `<data-dir>/allowed-images` (`O_NOFOLLOW`, magic bytes PNG/JPEG/WEBP/GIF, trần `10 MiB` / `24 MP` -> `413`) | Chặn symlink escape, `../`, NUL, MIME giả; P99 RPC `< 25 ms` | `P3-B5` | Khung sẵn sàng (chờ `#345`) |

---

### Tầng C — `#346` (`PR #351`) `rustsale-mcp` (Pure-Rul 10-Tool MCP Server: Stdio & Streamable HTTP)

| Phân tử / Tool / Transport | Hợp đồng Wire (`JSON-RPC 2.0` MCP `2025-06-18`) | Tác động vật lý (SQLite / File / Memory / FD) | Cổng Security & P99 | Spec Test | Trạng thái hiện tại |
|---|---|---|---|---|---|
| **ELF Thuần Rul & Cờ Transport** | `scripts/v4/build-rul-mcp.sh` -> ELF64 (`~101 KiB`) chỉ link `libc.so.6`; `--stdio` (mặc định) và `--http` (`--listen`, `--port`, `--api-url`, `--token-file`) | `readelf -d` chỉ `NEEDED: [libc.so.6]`; `/proc/<pid>/cmdline` chứa `0` Bearer token thô | `0` lộ secret qua `ps`/`argv` | `P3-C1` | **PASS trên PR #351 (`3b3ac44`)** |
| **Mode 1: Stdio MCP (`stdin`/`stdout`)** | `initialize`, `notifications/initialized` (`0` byte stdout), `ping`, `tools/list` (đúng 10 tool); log chỉ ra `stderr` | Đọc token từ `--token-file` / `RUSTSALE_TOKEN_FILE`; `0` nhiễu stdout làm gãy JSON-RPC | Trần dòng `512 KiB` (`-32700`, không crash) | `P3-C2` | **PASS trên PR #351 (`3b3ac44`)** |
| **Mode 2: Streamable HTTP (`POST /mcp` + `GET /healthz`)** | Thương lượng `2025-06-18`, `2025-03-26`, `2024-11-05`; notification trả `202 Accepted` rỗng; path khác `404`, method khác `405` | Chuyển tiếp Bearer header của từng HTTP client sang `POST /v1/rpc` (stateless multi-client) | `401` thiếu/sai Bearer; `403` `Origin` lạ / duplicate `Origin` smuggling; `413` `> 512 KiB` | `P3-C3`, `P3-C5` | **PASS trên PR #351 (`3b3ac44`)** |
| **Tool 1–3: `inbox_unread`, `read_timeline`, `read_attachment`** | `daemon.inboxUnread`, `daemon.readTimeline`, `daemon.readAttachment` -> MCP `{type:"image", data, mimeType}` + `{type:"text"}` | Đọc SQLite thật + ảnh PNG thật `> 640 KiB` (`759.827 B`), giải mã Base64 khớp **100% SHA-256** gốc; chịu tải stream `~11 MiB` | Scope `inbox` / `timeline`; `403` khi vượt quyền | `P3-C2`, `P3-C3` | **PASS trên PR #351 (`3b3ac44`)** |
| **Tool 4–6: `mark_read`, `send_message`, `send_image`** | `daemon.markRead`, `daemon.sendMessage`, `daemon.sendImage` | Cập nhật `messages.status='read'` trong SQLite; ghi hàng đợi gửi tin/ảnh | Scope `send`; chặn sớm `../`, `\u002e\u002e`, relative path, `\u0000`, `[]`, `> 20` ảnh (`0` request lọt tới daemon) | `P3-C2`, `P3-C5` | **PASS trên PR #351 (`3b3ac44`)** |
| **Tool 7–10: `leads_search`, `lead_upsert`, `deal_upsert`, `ai_proposals`** | `worker/leads.page`, `daemon.leadUpsert`, `daemon.dealUpsert`, `worker/ai.proposals\|approveProposal\|rejectProposal` | Tìm lead không dấu tiếng Việt, tạo/sửa lead + gán category, tạo/chuyển stage deal `WON`, duyệt/từ chối AI proposal (`reviewed_by='mcp'`) trên SQLite thật | Scope `read` / `crm_write` / `send` (approve proposal bắt buộc `send`); `429` + `Retry-After` | `P3-C2`, `P3-C3`, `P3-C5` | **PASS trên PR #351 (`3b3ac44`)** |
| **Hiệu năng P99 & Không rò FD** | 50 lượt gọi `leads_search` liên tiếp qua `rustsale-rul-worker` SQLite thật trên cả `--stdio` và `--http` | `/proc/<pid>/fd` giữ nguyên (`3 -> 3` stdio, `4 -> 4` HTTP sau 100+ request + 10 half-open TCP abort) | Mục tiêu P99 `< 50 ms` (**Đo thật PR #351: Stdio P99 `1,51 ms`, HTTP P99 `1,38 ms`**) | `P3-C6` | **PASS trên PR #351 (`3b3ac44`)** |

---

### Tầng D — `#347` (`PR #352`) `rustsale-cli` (Pure-Rul CLI: 15 Nhóm Lệnh + Pure-Rul ASCII QR)

| Phân tử / Nhóm lệnh | Hợp đồng CLI & Wire (`POST /v1/rpc`) | Tác động vật lý (File / SQLite / Stdout / Stderr) | Cổng Security & Token-Budget | Spec Test | Trạng thái hiện tại |
|---|---|---|---|---|---|
| **ELF Thuần Rul & Tiered `--help`** | `scripts/v4/build-rul-cli.sh` -> ELF64 chỉ link `libc.so.6`; `--help` gốc `<= 20` dòng, `<group> --help` (15 nhóm) `<= 15` dòng; sai cú pháp exit `2` | `0` thư viện ngoài; output mặc định JSON 1 dòng trên `stdout` | Tiết kiệm context LLM, chống treo TUI | `P3-D1` | Khung sẵn sàng (PR #352 mở) |
| **Nhóm 1–3: `serve`, `status`, `token`** | `serve` exec `rustsale-daemon`; `status` gộp `/healthz` + `daemon.status`; `token create\|list\|revoke [--purge]` | Ghi nguyên tử `local-api-clients.json` (`0600`) trong thư mục `0700` với `sha256(rs_<64 hex>)`; `token list` không lộ token hay `sha256` | `serve` chặn dấu `'` (chống shell injection, exit `2`); RNG từ `/dev/urandom` | `P3-D2` | Khung sẵn sàng (PR #352 mở) |
| **Nhóm 4: `auth` (`status`, `zalo-qr`, `whatsapp-qr`)** | Bắn `zalo.startQrLogin` / `conversationNetwork.startWhatsappQr` + poll `daemon.events`, mã hoá QR thuần Rul (`qr_ascii.rls`) | Trả JSON `{ok, channel, qr_raw, ascii_qr}` và khi có `--ascii` vẽ nửa-ô Unicode (`▀`/`▄`/`█`) ra `stderr` | Timeout sạch (`QR_TIMEOUT`, exit `1`), không cần crate QR Rust/C | `P3-D3` | Khung sẵn sàng (PR #352 mở) |
| **Nhóm 5–6: `inbox` & `chat`** | `inbox list\|unread`; `chat timeline\|read\|send\|send-image` | Truy vấn & cập nhật hội thoại/tin nhắn thật trong `rustsale.db` | Kiểm scope `inbox`/`timeline`/`send` | `P3-D4` | Khung sẵn sàng (PR #352 mở) |
| **Nhóm 7–10: `leads`, `categories`, `contacts`, `deals`** | Đủ CRUD `leads`, `categories` (`assign`/`unassign`), `contacts` (`link`/`unlink`), `deals` (`update-stage`) | Đối chiếu trực tiếp dòng tạo/sửa/xoá trong SQLite `rustsale.db` | Kiểm scope `read`/`crm_write`, exit `1` khi thiếu quyền | `P3-D5` | Khung sẵn sàng (PR #352 mở) |
| **Nhóm 11–15: `campaigns`, `templates`, `outreach`, `maps`, `ai`** | `campaigns list\|whatsapp-list`, `templates create\|list\|quick-create\|quick-list`, `outreach leads\|templates`, `maps jobs\|provinces\|countries`, `ai proposals\|edit\|approve\|reject\|evidence` | Thay đổi trạng thái thật trên bảng `templates`, `quick_templates`, `ai_action_proposals` trong SQLite | Đồng bộ 100% schema với `rustsale-rul-worker` | `P3-D6` | Khung sẵn sàng (PR #352 mở) |

---

### Tầng E — `#348` (`PR #350`) `Containerfile.headless` (Rootless Podman + Gói Linux `0.1.0-4`)

| Phân tử / Gói đóng gói | Hợp đồng Hạ tầng & Bảo mật | Kiểm chứng trạng thái vật lý | Security / Size Gate | Spec Test | Trạng thái hiện tại |
|---|---|---|---|---|---|
| **Hợp đồng tĩnh `Containerfile.headless` & Quadlet** | Base `debian:13-slim`, `USER 1000:1000`, `umask 0077`, `tini` PID 1, `HEALTHCHECK /healthz`, đủ 6 binary ở `/opt/rustsale-v4/*` + symlink `/usr/bin/{rustsale,rustsale-daemon,rustsale-mcp,rustsale-rul-worker}` | Quét `Containerfile.headless`, `rustsale-headless.container`, `packaging/linux/common.sh`: `0` gói `libgtk-4`/`webkit2gtk`/`xorg`, có `chromium` headless | Rootless non-root, `NoNewPrivileges=true` trên Quadlet | `P3-E1` | Khung sẵn sàng (PR #350 mở) |
| **Podman Rootless Build & Runtime E2E (`MOL_P3_PODMAN=1`)** | `podman build` + `podman run --userns=keep-id -p 127.0.0.1:<ephemeral>:8787 -v <sandbox>/podman-data:/data:Z` | `ldd` cả 6 binary trong container `0` missing / `0` GTK4-WebKit-X11; `/healthz` `200 OK`; `podman exec rustsale token create` tạo file `0600` trong `/data` (`0700`); gọi `rustsale leads list` & `/mcp` xuyên container thành công | Cô lập hoàn toàn khỏi `~/.local/share/rustsale-v4`, tự xoá container + image tạm khi xong | `P3-E2` | Khung sẵn sàng (bật qua `MOL_P3_PODMAN=1`) |
