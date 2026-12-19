# RSale v4 Headless Server Container (`Containerfile.headless`)

Image container gọn nhẹ cho máy chủ VPS headless (chạy **Podman rootless**, **0 GTK4 / 0 WebKitGTK / 0 X11 server / 0 Wayland compositor**, **0 Rust**), gom đủ bộ **13 binary headless** của RSale v4 (12 binary thuần Rul `v1.3.1` Compact `.rul` + `cloak-runtime`) trong `/opt/rustsale-v4/`:

| Đường dẫn trong container | Vai trò | Symlink `/usr/bin` |
|---|---|---|
| `/opt/rustsale-v4/rustsale-daemon` | HTTP control plane (`127.0.0.1:8787`, `/healthz`, `/v1/rpc`, `/mcp`, rate limit, `audit.jsonl`, lịch chiến dịch nền 5s + `daemon.runCampaignTick`) | `/usr/bin/rustsale-daemon` |
| `/opt/rustsale-v4/rsale-mcp` | MCP mỏng 10 công cụ thuần Rul (stdio + Streamable HTTP; env `RSALE_*`, fallback `RUSTSALE_*`) | `/usr/bin/rsale-mcp`, compat `/usr/bin/rustsale-mcp` |
| `/opt/rustsale-v4/rsale-cli` | CLI JSON-first 22 nhóm lệnh (`--fields`/`--compact`/`--limit`) + `.rsbak` backup/restore + QR ASCII thuần Rul | `/usr/bin/rsale-cli`, `/usr/bin/rsale`, compat `/usr/bin/rustsale`, `/usr/bin/rustsale-cli` |
| `/opt/rustsale-v4/rustsale-fb-poller` | Facebook Comment Automation poller thuần Rul (`--once` / `--loop`, AES-256-GCM + TLS) | `/usr/bin/rustsale-fb-poller` |
| `/opt/rustsale-v4/rustsale-campaign-scheduler` | Unified Multi-Step Campaign Scheduler thuần Rul (`--claim` / `--complete`, SQLite WAL) | `/usr/bin/rustsale-campaign-scheduler` |
| `/opt/rustsale-v4/rustsale-zalo-worker` | Zalo worker thuần Rul (`zca-rl` + SQLite + OpenSSL 3 + zlib, NDJSON `--stdio`) | `/usr/bin/rustsale-zalo-worker` |
| `/opt/rustsale-v4/rustsale-license-worker` | License & Supabase auth worker thuần Rul (NDJSON `--stdio`) | `/usr/bin/rustsale-license-worker` |
| `/opt/rustsale-v4/rustsale-util-worker` | Utility/SMTP/XLSX/CSV worker thuần Rul (NDJSON `--stdio`) | `/usr/bin/rustsale-util-worker` |
| `/opt/rustsale-v4/rustsale-scraper-worker` | Google Maps & catalog scraper worker thuần Rul (NDJSON `--stdio`) | `/usr/bin/rustsale-scraper-worker` |
| `/opt/rustsale-v4/rustsale-media-worker` | Media spool, bộ đệm thumbnail `<= 320px` (~18 MiB RSS), QR PNG & outbox worker thuần Rul (NDJSON `--stdio`) | `/usr/bin/rustsale-media-worker` |
| `/opt/rustsale-v4/rustsale-rul-worker` | SQLite/CRM worker thuần Rul (`libsqlite3.so.0`) | `/usr/bin/rustsale-rul-worker` |
| `/opt/rustsale-v4/rustsale-wa-worker` | WhatsApp worker thuần Rul (`wa-rl`, 5 ops + giám sát phiên nền, 0 Rust) | `/usr/bin/rustsale-wa-worker` |
| `/opt/rustsale-v4/cloak-runtime` | Trình điều khiển Google Maps headless dùng `/usr/bin/chromium` | *(gọi theo đường dẫn tuyệt đối)* |

## 1. Chuẩn bị thư mục binary và build image

Base image mặc định là `debian:13-slim` (GLIBC 2.41, OpenSSL 3 `libssl3`, `zlib1g`, `libgdk-pixbuf-2.0-0`, gói `chromium` Debian thuần không cần Snap). Cả 12 binary thuần Rul (`rustsale-daemon`, `rsale-mcp`, `rsale-cli`, `rustsale-fb-poller`, `rustsale-campaign-scheduler`, `rustsale-zalo-worker`, `rustsale-license-worker`, `rustsale-util-worker`, `rustsale-scraper-worker`, `rustsale-media-worker`, `rustsale-rul-worker`, `rustsale-wa-worker`) và `cloak-runtime` (có thể tách từ gói `rustsale-v4_0.1.0-32_amd64.deb` build cho `debian:13`) đều tương thích trực tiếp với Debian 13 (0 Rust).

```bash
# Ví dụ gom 13 binary vào một thư mục tạm ngoài repo:
STAGE="$(mktemp -d /tmp/rsv4-headless-stage.XXXXXX)"
# Copy hoặc giải nén từ gói debian-13 .deb (/opt/rustsale-v4/*) vào $STAGE:
#   rustsale-daemon, rsale-mcp, rsale-cli, rustsale-fb-poller,
#   rustsale-campaign-scheduler, rustsale-zalo-worker, rustsale-license-worker,
#   rustsale-util-worker, rustsale-scraper-worker, rustsale-media-worker,
#   rustsale-rul-worker, rustsale-wa-worker, cloak-runtime

podman build \
  --format docker \
  -f packaging/container/Containerfile.headless \
  -t localhost/rustsale-headless:0.1.0-32 \
  "$STAGE"

rm -rf "$STAGE"
```

Trong lúc build, `Containerfile.headless` tự chạy 2 cổng kiểm cứng (fail ngay nếu vi phạm):
1. `dpkg-query` & `dpkg -l`: khẳng định **0 gói** `libgtk-4*`, `webkitgtk*`, `xserver-xorg*`, `xvfb`, `xwayland`, `weston`...
2. `ELF` + `ldd`: khẳng định đủ 13 binary hợp lệ, không thiếu shared library (`not found`) và không link `libgtk-4`/`libwebkit`/`libX11`.

## 2. Chạy thử thủ công (Podman rootless)

```bash
mkdir -p -m 0700 /tmp/rsv4-headless-data

podman run -d --name rustsale-headless-test \
  --userns=keep-id \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m \
  --shm-size=512m \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  -p 127.0.0.1:18787:8787 \
  -v /tmp/rsv4-headless-data:/data:Z \
  -e RUSTSALE_SECRET_STORE=env \
  localhost/rustsale-headless:0.1.0-32

# Kiểm tra healthz từ host (chỉ mở loopback)
curl -fsS http://127.0.0.1:18787/healthz
```

### Chế độ secret store (`env` vs `file`)
- Mặc định: `RUSTSALE_SECRET_STORE=env` (truyền secret qua `--env-file` quyền `0600`).
- Chuyển sang lưu file trong `/data/secrets` (`0700`/`0600`):
  - Qua biến môi trường: `-e RUSTSALE_SECRET_STORE=file`
  - Hoặc qua `CMD` args: `podman run ... localhost/rustsale-headless:0.1.0-32 --secret-store file --port 8787`

## 3. Triển khai trên VPS bằng systemd Quadlet (rootless)

Mẫu Quadlet ở [rustsale-headless.container](./rustsale-headless.container) mặc định chỉ bind `127.0.0.1:8787:8787` (không mở cổng ra internet; nếu cần truy cập từ xa hãy đi qua reverse proxy TLS / Cloudflare Tunnel / SSH tunnel).

```bash
# 1. Tạo thư mục dữ liệu riêng (0700) và file env bí mật (0600)
mkdir -p -m 0700 ~/.local/share/rustsale-headless ~/.config/rustsale-headless ~/.config/containers/systemd
install -m 0600 /dev/null ~/.config/rustsale-headless/env

# 2. Cài file Quadlet và bật dịch vụ user
cp packaging/container/rustsale-headless.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user enable --now rustsale-headless.service

# 3. Kiểm tra trạng thái & log
systemctl --user status rustsale-headless.service
podman healthcheck run rustsale-headless
journalctl --user -u rustsale-headless.service -n 50 --no-pager
```

> Lưu ý vận hành:
> - Trên VPS có thể bật `loginctl enable-linger "$USER"` để service rootless tự chạy sau reboot mà không cần đăng nhập phiên interactive.
> - `rustsale-daemon` chỉ bind `127.0.0.1:8787` trong container; `entrypoint.sh` tự mở cầu nối `socat` nội bộ từ IP interface của container (`pasta`/`slirp4netns`) vào `127.0.0.1:8787` để `-p 127.0.0.1:8787:8787` từ host hoạt động an toàn (vẫn chỉ lộ loopback trên host; đặt `RUSTSALE_CONTAINER_BIND_BRIDGE=0` nếu muốn tắt).

## 4. Khởi tạo token CLI & chạy MCP từ container

Trong container headless (không có GUI), `/usr/bin/rsale` trỏ trực tiếp tới `rsale-cli` (các symlink tương thích `rustsale`, `rustsale-cli`, `rustsale-mcp` vẫn hoạt động).

```bash
# Tạo Bearer token lần đầu (chỉ in token thô 1 lần, tự lưu SHA-256 vào /data/local-api-clients.json quyền 0600)
podman exec rustsale-headless rsale token create \
  --data-dir /data \
  --name agent \
  --scopes inbox,timeline,read,crm_write,send

# Kiểm tra trạng thái hệ thống & truy vấn gọn tiết kiệm token
podman exec rustsale-headless rsale status
podman exec -e RSALE_TOKEN="$TOKEN" rustsale-headless \
  rsale --json --compact --fields id,name,status --limit 20 leads list

# Chạy MCP mỏng 10 công cụ qua stdio (không cần bunx mcp-remote)
podman exec -i \
  -e RSALE_URL=http://127.0.0.1:8787 \
  -e RSALE_TOKEN="$TOKEN" \
  rustsale-headless rsale-mcp --stdio
```

> Biến môi trường ưu tiên `RSALE_*` (`RSALE_URL`, `RSALE_TOKEN`, `RSALE_TOKEN_FILE`, `RSALE_DATA_DIR`, `RSALE_MCP_PORT`, `RSALE_SMTP_PASSWORD`, `RSALE_FB_TOKEN`) và tự động fallback sang `RUSTSALE_*`.

## 5. Sao lưu & vệ sinh dung lượng

- Toàn bộ trạng thái nằm trong volume `/data` (`rustsale.db`, `local-api-clients.json`, `audit.jsonl`, `secrets/`, `allowed-images/`, `attachment-spool/`, `thumbs/`). Dùng `podman exec rustsale-headless rsale backup --db /data/rustsale.db` để tạo bản sao `.rsbak` an toàn (chế độ chỉ đọc, tự lọc bỏ session/token/mật khẩu, quyền `0600`), hoặc `sqlite3 ... ".backup ..."`.
- Kiểm tra dung lượng đĩa và dọn ảnh cũ sau khi nâng phiên bản: `df -h /` và `podman image prune -f`.
