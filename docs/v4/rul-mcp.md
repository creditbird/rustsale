# `rustsale-mcp` — Máy chủ MCP mỏng 10 công cụ thuần Rul (RS-V4 #346)

`rustsale-mcp` là máy chủ MCP (Model Context Protocol `2025-06-18`, tương thích ngược `2025-03-26` và `2024-11-05`) được viết **100% thuần Rul (`.rls`)**, biên dịch thành binary native độc lập (~101 KiB trên x86_64 Linux, chỉ liên kết `libc.so.6`, 0 dòng mã Rust, 0 phụ thuộc ngoài, không cần `bunx mcp-remote`).

## 1. Kiến trúc mô-đun (`rul-core/mcp/*.rls`)

| Mô-đun | Capability | Vai trò |
|---|---|---|
| `rul-core/mcp/mcp_http_client.rls` | `NET\|DIVERGE` | Cầu nối HTTP/1.1 tới `POST /v1/rpc` của `rustsale-daemon` (dùng `stdlib/http_client.rls` để đóng gói request và hỗ trợ đọc response dạng `Content-Length` hoặc `Transfer-Encoding: chunked` lên đến 16 MiB cho ảnh `read_attachment`). |
| `rul-core/mcp/mcp_handler.rls` | `NET\|DIVERGE` | Lõi xử lý JSON-RPC 2.0 MCP tách biệt hoàn toàn khỏi stdio/HTTP/FFI (`rul check --module` xanh). Xuất `mcp_handler::init`, `mcp_handler::check_origin`, `mcp_handler::handle_jsonrpc` để cả `rustsale-mcp` lẫn `rustsale-daemon` (#345) có thể link trực tiếp hoặc uỷ quyền `POST /mcp`. |
| `rul-core/mcp/mcp_main.rls` | `STDIO\|FS_READ\|NET\|DIVERGE\|FFI` | Điểm vào `mcp::main`: đọc env (`getenv`) và CLI argv, tải token từ file, thiết lập `SIGPIPE -> SIG_IGN`, và vận hành vòng lặp `stdio` hoặc máy chủ Streamable HTTP `POST /mcp` (+ `GET /healthz`). |

### Biên dịch

```bash
scripts/v4/build-rul-mcp.sh                    # xuất ra ~/.cache/rustsale-v4/p3/rustsale-mcp
scripts/v4/build-rul-mcp.sh /tmp/rsv4-mcp-out  # xuất ra thư mục tạm ngoài repo
RUL_TARGET=aarch64-macos scripts/v4/build-rul-mcp.sh /tmp/rsv4-mcp-mac
```

Script từ chối ghi binary vào bên trong repo, luôn chạy `rul check --module` trên cả 3 mô-đun trước khi `rul link` với `stdlib/{io,json_tape,http_client}.rls` và `rul build`.

---

## 2. Hai chế độ vận hành trong cùng 1 binary

### Chế độ 1 — `stdio` MCP (mặc định hoặc `--stdio`)

Đọc từng dòng JSON-RPC 2.0 trên `stdin`, trả từng dòng JSON-RPC 2.0 trên `stdout` (notification như `notifications/initialized` không in ra `stdout`; mọi log chẩn đoán chỉ ghi ra `stderr`). Cắm thẳng vào OpenMausBot / Claude Desktop **không cần `bunx mcp-remote`**.

```bash
rustsale-mcp --stdio \
  --api-url http://127.0.0.1:8787 \
  --token-file /path/to/client.token
```

- Không cần truyền raw token trên `argv`: ưu tiên `--token-file` → `RUSTSALE_TOKEN_FILE` → `RUSTSALE_LOCAL_API_TOKEN`.
- Địa chỉ daemon: `--api-url` → `RUSTSALE_API_URL` → mặc định `http://127.0.0.1:8787` (hỗ trợ IPv4, `localhost`, `[::1]`).

### Chế độ 2 — Streamable HTTP `POST /mcp` (`--http`)

```bash
rustsale-mcp --http --listen 127.0.0.1 --port 8788 --api-url http://127.0.0.1:8787
```

- Hỗ trợ `--port 0` để kernel cấp cổng rảnh (in dòng `rustsale-mcp listening on http://<listen>:<port>/mcp` ra `stderr`).
- `GET /healthz` trả `200 OK` (`{"ok":true,"status":"healthy","mode":"mcp-http","version":"0.1.0"}`).
- `POST /mcp` (chuẩn MCP `2025-06-18`):
  - **Kiểm tra `Origin` chặt:** nếu có header `Origin`, host phải khớp tuyệt đối `localhost`, `127.0.0.1`, hoặc `[::1]` (kèm cổng `:digits` tuỳ chọn). Mọi `Origin` khác (`https://evil.example`, `http://localhost.evil.com`, `http://localhost@evil.com`, `null`, ...) bị từ chối `403 Forbidden`.
  - **Chuyển tiếp `Authorization: Bearer <token>`:** yêu cầu bắt buộc header `Authorization: Bearer ...` (thiếu → `401 Unauthorized`) và chuyển tiếp nguyên vẹn xuống `POST /v1/rpc` của `rustsale-daemon` (kể cả probe xác thực cho `initialize`/`tools/list`/`ping` để token sai bị chặn `401` ngay, đồng thời giữ nguyên 5 scope, rate-limit `429` + `Retry-After` và `audit.jsonl` của daemon).
  - Notification (không có `id`) trả `202 Accepted` với body rỗng.
  - Đường dẫn khác `/mcp` → `404 Not Found`; method khác `POST` trên `/mcp` → `405 Method Not Allowed`.

---

## 3. Danh mục đúng 10 công cụ tuyến đầu (`tools/list` & `tools/call`)

| # | Công cụ MCP | Scope | Ánh xạ `POST /v1/rpc` | Ghi chú & ràng buộc đầu vào |
|---|---|---|---|---|
| 1 | `inbox_unread` | `inbox` | `daemon` / `daemon.inboxUnread` | `{limit?: 1..200}` |
| 2 | `read_timeline` | `timeline` | `daemon` / `daemon.readTimeline` | `{id: int, limit?: 1..200, before?: string}` |
| 3 | `read_attachment` | `timeline` | `daemon` / `daemon.readAttachment` | `{attachment_id: int}` — **trả block ảnh chuẩn MCP**: `{"content":[{"type":"image","data":"<base64>","mimeType":"<mime>"}],"isError":false}` (hỗ trợ payload tới 16 MiB). |
| 4 | `mark_read` | `read` | `daemon` / `daemon.markRead` | `{id: int}` |
| 5 | `send_message` | `send` | `daemon` / `daemon.sendMessage` | `{id: int, text: string (1..4000), replyTo?: int}` |
| 6 | `send_image` | `send` | `daemon` / `daemon.sendImage` | `{id: int, paths: string[1..20], caption?: string (<=4000)}` — kiểm tra ngay tại MCP trước khi gọi daemon: `paths` phải có `1..=20` đường dẫn tuyệt đối (bắt đầu bằng `/`), sau giải escape JSON **không chứa `..` và không chứa NUL (`\0`)**; daemon tiếp tục kiểm `RUSTSALE_ALLOWED_IMAGE_DIRS`, `O_NOFOLLOW`, 10 MiB / 24 MP. |
| 7 | `leads_search` | `read` | `worker` / `leads.page` | `{query?, status?, owner?, limit?: 1..200, cursor?}` → ánh xạ sang `{query:{search?,status?,owner?}, limit?, cursor?}` khớp `rustsale-rul-worker`. |
| 8 | `lead_upsert` | `crm_write` | `daemon` / `daemon.leadUpsert` | `{id?: int, name: string, company?, phone?, email?, address?, status?, value?, currency?, about?, category_id?: int}` |
| 9 | `deal_upsert` | `crm_write` | `daemon` / `daemon.dealUpsert` | `{id?: int, lead_id: int, title: string, value?: number, stage?, currency?, notes?}` |
| 10 | `ai_proposals` | `read` / `crm_write` / `send` | `worker` / `ai.proposals` (`list`), `ai.editProposal` (`edit`), `ai.reviewProposal` (`reject` / `approve`) | `{action?: "list"\|"approve"\|"reject"\|"edit", proposal_id?: int, status?, edited_text?: string (1..8000), limit?: 1..200}`. `approve` gửi `status:"APPROVED", decision:"approve", reviewer:"mcp"` (scope `send`); `reject` gửi `status:"REJECTED", decision:"reject", reviewer:"mcp"` (scope `crm_write`). |

---

## 4. Hướng dẫn chuyển đổi từ `rustsale-mcp-intake` (`bunx mcp-remote`) sang `rustsale-mcp`

> **Lưu ý an toàn prod:** Chỉ ghi đè `/home/arch/.local/bin/rustsale-mcp-intake` sau khi PR #345 + #346 qua QA và `rustsale-daemon` đã chạy ổn định.

### Cấu hình OpenMausBot / Claude Desktop (chế độ stdio trực tiếp)

```json
{
  "mcpServers": {
    "rustsale": {
      "command": "/usr/bin/rustsale-mcp",
      "args": [
        "--stdio",
        "--api-url", "http://127.0.0.1:8787",
        "--token-file", "/home/arch/.config/rustsale/openmausbot.token"
      ]
    }
  }
}
```

### Wrapper tương thích nếu muốn thay thế `/home/arch/.local/bin/rustsale-mcp-intake`

```bash
#!/usr/bin/env bash
set -euo pipefail
exec /usr/bin/rustsale-mcp --stdio \
  --api-url "${RUSTSALE_API_URL:-http://127.0.0.1:8787}" \
  --token-file "${RUSTSALE_TOKEN_FILE:-$HOME/.config/rustsale/intake.token}"
```

---

## 5. Kiểm thử tự động

Chạy bộ test E2E Bun/TypeScript (tự biên dịch `rustsale-mcp` + `rustsale-rul-worker` ra `/tmp/rsv4-p3-elsu-*`, dựng SQLite DB tạm, không đụng dữ liệu prod hay cổng `8787`):

```bash
bun test rul-core/mcp/tests/mcp.e2e.test.ts
```
