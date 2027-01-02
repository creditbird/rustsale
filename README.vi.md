<p align="center">
  <img src="packaging/linux/rsale.png" width="112" height="112" alt="RSale">
</p>

<h1 align="center">RSale</h1>

<p align="center">
  CRM bán hàng đa kênh native, hội thoại local-first và máy chủ tự động hoá headless.<br>
  Xây dựng bằng NSH <code>0.10.1</code> TSX và thuần Rul <code>v1.3.1</code> Compact <code>.rul</code> — không Electron, không Rust.
</p>

<p align="center">
  <a href="docs/README.md">Tài liệu</a> ·
  <a href="docs/user-guide/README.md">Hướng dẫn sử dụng</a> ·
  <a href="docs/v4/rul-cli.md">CLI</a> ·
  <a href="docs/v4/rul-mcp.md">MCP</a> ·
  <a href="packaging/container/README.md">Headless</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NSH-0.10.1_GTK4-2563eb.svg" alt="NSH 0.10.1">
  <img src="https://img.shields.io/badge/Rul-v1.3.1_Compact_.rul-0f766e.svg" alt="Rul v1.3.1 Compact .rul">
  <img src="https://img.shields.io/badge/Linux-Desktop_%26_Headless_Podman-334155.svg" alt="Linux Desktop & Headless Podman">
  <img src="https://img.shields.io/badge/Automation-CLI--First_%2B_Thin_MCP-7c3aed.svg" alt="CLI-First + Thin MCP">
  <img src="https://img.shields.io/badge/Rust-0_dòng-16a34a.svg" alt="0 Rust">
  <a href="LICENSE"><img src="https://img.shields.io/badge/Giấy_phép-AGPL--3.0_%2B_Commercial-b91c1c.svg" alt="Giấy phép: AGPL-3.0 + Commercial"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>Tiếng Việt</strong>
</p>

---

## Giới thiệu

RSale là nền tảng CRM bán hàng và hội thoại đa kênh lưu trữ cục bộ (local-first), thiết kế để chạy mượt native trên desktop và siêu nhẹ khi vận hành 24/7 trên máy chủ headless.

Ứng dụng Linux desktop dựng giao diện native bằng **GTK 4 / NSH `0.10.1`** với TypeScript/TSX thuần (`app/`, 0 dòng Rust). Toàn bộ worker nền, daemon, CLI và máy chủ MCP được biên dịch từ **Rul `v1.3.1` Compact `.rul`** (`rul-core/`, 0 Rust, 0 thư viện GUI).

## Tính năng cốt lõi

| Phân hệ | Có sẵn trong RSale v4 |
|---|---|
| **Hội thoại đa kênh (4 nền tảng)** | Hợp nhất tin nhắn **Zalo** (`zca-rl` thuần Rul), **WhatsApp** (`wa-rl` thuần Rul), **Facebook Messenger** và **Email** — trả lời, cảm xúc, ghim, thu hồi, chuyển tiếp, `@mentions`, thẻ liên kết, dán ảnh từ clipboard và gửi tệp/ảnh đa kênh. |
| **UI Native GTK 4 / NSH `0.10.1`** | Chuyển động gọn `150ms` (trần `<= 200ms`, tôn trọng `reduceMotion()`), hiệu ứng kính mờ kiểu iOS (`backdropFilter <= 16px`, tuyệt đối không đặt glass lên dòng `<List>`), tích hợp sẵn âm báo tin nhắn. |
| **SQLite Local-First & Nhẹ RAM** | Cơ sở dữ liệu SQLite WAL tách biệt theo người dùng (`<data-dir>/users/<user_id>/rsale.db` trên Linux `~/.local/share/rsale`, macOS `~/Library/Application Support/rsale`, Windows `%LOCALAPPDATA%\rsale`, tự động di trú an toàn từ `rustsale.db` → `rsale.db`), `rsale-zalo-worker` ~12–13 MiB RSS (tắt THP + cắt scratch), `rsale-media-worker` ~18 MiB RSS với bộ đệm thumbnail cục bộ `<= 320px` (`thumbs/`). |
| **Quét Google Maps & CRM** | Quét Google Maps headless (`cloak-runtime`), quản lý Leads/Danh mục/Danh bạ/Phễu bán hàng Kanban, chiến dịch đa bước, mẫu phản hồi nhanh & mẫu tiếp cận, nhập/xuất `.csv`/`.xlsx`, sao lưu/khôi phục `.rsbak`. |
| **CLI-First + Thin MCP** | `rsale-cli` phủ 100% tính năng (25 nhóm lệnh, `--json --compact --fields ... --limit 20`), `rsale-mcp` mỏng đúng 16 công cụ (~1.211 token cl100k) và AI Skill [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md) (~680 token). |

## Bắt đầu nhanh

### 1. Cài đặt Desktop Linux

| Bản phân phối | Gói cài đặt | Ghi chú |
|---|---|---|
| Ubuntu 24.04 / Debian 13 | `rsale_<ver>_amd64.deb` | Build trong container đúng distro (`packaging/linux/build-deb-container.sh`) |
| Arch Linux / CachyOS | `rsale-<ver>-x86_64.pkg.tar.zst` | Build qua `PKGBUILD` (`packaging/linux/build-arch-container.sh`) |
| Fedora | `rsale-*.rpm` | Spec tại `packaging/linux/rsale.spec` |

Các gói desktop cài vào `/opt/rsale/` và lưu dữ liệu tại `~/.local/share/rsale` (app id `com.rsale.crm`):

- **Mở GUI:** `/usr/bin/rsale` (launcher, bọc `/opt/rsale/RSale` kèm giới hạn arena glibc)
- **Dùng CLI:** `/usr/bin/rsale-cli` (symlink tương thích cũ: `/usr/bin/rustsale`, `/usr/bin/rustsale-cli`)
- **Dùng MCP:** `/usr/bin/rsale-mcp` (symlink tương thích cũ: `/usr/bin/rustsale-mcp`)

Xem chi tiết đóng gói và kiểm tra gói tại [`packaging/linux/README.md`](packaging/linux/README.md).

### 2. Máy chủ Headless (Podman Quadlet)

Chạy 24/7 trên VPS Linux với **0 gói GTK4 / WebKitGTK / X11 / Wayland** (`debian:13-slim`, rootless UID 1000, chỉ lắng nghe loopback `127.0.0.1:8787`). Trong container headless (không có GUI), `/usr/bin/rsale` trỏ thẳng tới `rsale-cli`.

```bash
# Build image từ thư mục chứa 17 binary headless Linux x86_64
podman build --format docker \
  -f packaging/container/Containerfile.headless \
  -t localhost/rsale-headless:0.1.0-71 \
  /duong/dan/toi/17-binaries

# Cài và khởi chạy dịch vụ systemd Quadlet (rootless)
mkdir -p -m 0700 ~/.local/share/rustsale-headless ~/.config/rustsale-headless ~/.config/containers/systemd
install -m 0600 /dev/null ~/.config/rustsale-headless/env
cp packaging/container/rsale-headless.container ~/.config/containers/systemd/
systemctl --user daemon-reload
systemctl --user enable --now rsale-headless.service

# Tạo Bearer token theo phạm vi quyền (chỉ in 1 lần, lưu SHA-256)
podman exec rsale-headless rsale token create \
  --data-dir /data --name agent --scopes inbox,timeline,read,crm_write,send
```

Xem [`packaging/container/README.md`](packaging/container/README.md) để cấu hình kho bí mật (`env` / `file`), sao lưu và vận hành.

### 3. Tự động hoá CLI-First & Thin MCP

Dùng trực tiếp `rsale-cli` trong terminal, script hoặc AI agent với các cờ tiết kiệm token (`--compact`, `--fields`, `--limit`, mặc định `20`, bắt buộc `>= 1`):

```bash
export RSALE_URL=http://127.0.0.1:8787
export RSALE_TOKEN_FILE=~/.config/rsale/agent.token   # hoặc RSALE_TOKEN (tự fallback RUSTSALE_*)

rsale-cli status
rsale-cli --json --compact --fields id,name,status --limit 20 leads list
rsale-cli --json --compact inbox unread
rsale-cli --help                                      # 1.367 B (~400 token), 25 nhóm lệnh
```

Cài đặt cho AI client bằng một lệnh (token lưu `0600`, không in ra màn hình; preset `readonly` | `crm` mặc định | `full`):

```bash
rsale-cli agent setup --install-skills --register-mcp auto
rsale-cli agent status
rsale-cli agent print-config --client codex   # chỉ in cấu hình, không ghi file
```

Biến môi trường bổ sung cho từng lệnh (cờ CLI luôn ưu tiên hơn env): `RSALE_SMTP_PASSWORD` (`smtp create`) và `RSALE_FB_TOKEN` (`facebook pages`).

Kết nối **`rsale-mcp` mỏng 16 công cụ** (~1.211 token cl100k) trực tiếp qua stdio — không cần `mcp-remote` — và nạp thêm [`skills/rsale-cli/SKILL.md`](skills/rsale-cli/SKILL.md) (~680 token) để AI dùng đầy đủ mọi lệnh CLI:

```json
{
  "mcpServers": {
    "rsale": {
      "command": "/usr/bin/rsale-mcp",
      "args": ["--stdio", "--api-url", "http://127.0.0.1:8787", "--token-file", "/duong/dan/agent.token"]
    }
  }
}
```

## Kiến trúc

RSale tách biệt hoàn toàn UI, các worker nghiệp vụ và trình tự động hoá trình duyệt qua tiến trình hệ điều hành độc lập, giao tiếp bằng NDJSON qua stdio (`docs/v4/WORKER_PROTOCOL.md`) và HTTP loopback (`127.0.0.1:8787`):

```text
app/  (NSH 0.10.1 TSX thuần, 0 dòng Rust)
  │
  ├── stdio NDJSON ──▶ rul-core/ (12 binary thuần Rul v1.3.1 Compact .rul, 0 thư viện GUI)
  │                      • rsale-rul-worker          SQLite WAL CRM, hộp thư/timeline, AI rules
  │                      • rsale-daemon              HTTP loopback /healthz, /v1/rpc, /mcp & giám sát
  │                      • rsale-cli / rsale-mcp        CLI 25 nhóm lệnh + MCP mỏng 16 công cụ
  │                      • rsale-zalo-worker         Zalo worker thuần Rul (zca-rl)
  │                      • rsale-wa-worker           Sidecar WhatsApp mỏng thuần Rul (wa-rl)
  │                      • rsale-media-worker        Spool, thumbnail <=320px, QR PNG, outbox FB/Email/WA
  │                      • rsale-scraper-worker      Quét Google Maps/danh mục + chống SSRF NET-1
  │                      • rsale-util-worker         HWID, nhập .csv/.xlsx, kiểm tra SMTP & gửi email
  │                      • rsale-license-worker      Secret vault + xác thực đăng nhập Google qua Supabase nướng lúc build
  │                      • rsale-fb-poller           Bộ quét tự động trả lời bình luận Facebook
  │                      • rsale-campaign-scheduler  Bộ lập lịch chiến dịch đa bước
  │
  └── gọi scraper ───▶ sidecars/cloak-runtime (sidecar Chromium headless cho Google Maps)
```

## Phát triển & Mục lục tài liệu

- **Công cụ yêu cầu:** Rul `v1.3.1` (`rul` + `RUL_STDLIB_DIR`), NSH `v0.10.1` (`nsh`), Bun `1.3.11` (`bun`).
- **Nguyên tắc bắt buộc:** **0 dòng Rust** toàn repo (`0` file `.rs`, `Cargo.toml`, `Cargo.lock`) và **100% Compact `.rul`** (`rul-core/**/*.rul`, trừ `rul-core/vendor/stdlib/`).

```bash
# Kiểm tra kiểu, build và chạy test headless cho Desktop TSX
(cd app && nsh check && nsh build && nsh test -j 2)

# Biên dịch các binary thuần Rul ra thư mục ngoài repo
scripts/v4/build-rul-worker.sh /tmp/rsale-bin
scripts/v4/build-rul-cli.sh /tmp/rsale-bin
scripts/v4/build-rul-mcp.sh /tmp/rsale-bin
scripts/v4/build-rul-daemon.sh /tmp/rsale-bin

# Kiểm tra cổng 0 Rust, Compact .rul, cấu hình/quyền và E2E
scripts/v4/check-zero-new-rust.sh origin/master
scripts/v4/check-compact-rul.sh
bun test scripts/v4/build-config scripts/v4/nsh-capabilities
bun test rul-core/cli rul-core/mcp/tests rul-core/daemon/tests
```

### Danh mục tài liệu

| Tài liệu | Nội dung chính |
|---|---|
| [docs/README.md](docs/README.md) | Mục lục tài liệu đầy đủ & ranh giới lưu trữ cũ |
| [docs/v4/ARCHITECTURE.md](docs/v4/ARCHITECTURE.md) | Kiến trúc 3 tầng, benchmark RAM/hiệu năng, bảo mật và CI |
| [docs/v4/rul-cli.md](docs/v4/rul-cli.md) | `rsale-cli` 25 nhóm lệnh, `--fields`/`--compact`/`--limit`, thứ tự biến env |
| [docs/v4/rul-mcp.md](docs/v4/rul-mcp.md) | `rsale-mcp` mỏng 16 công cụ (`--stdio` & `--http`, MCP `2025-06-18`) |
| [docs/v4/rul-daemon.md](docs/v4/rul-daemon.md) | `rsale-daemon` `/healthz`, `/v1/rpc`, `/mcp`, phạm vi quyền, rate limit |
| [docs/local-api.md](docs/local-api.md) | Đặc tả Local API HTTP/RPC, 5 scope quyền, quy tắc gửi ảnh và audit |
| [docs/v4/WORKER_PROTOCOL.md](docs/v4/WORKER_PROTOCOL.md) | Giao thức NDJSON stdio, nhóm op, bảng handle, giới hạn và idempotency |
| [rul-core/README.md](rul-core/README.md) | Cấu trúc thuần Rul `v1.3.1` Compact `.rul`, giới hạn region, script build |
| [packaging/linux/README.md](packaging/linux/README.md) | Đóng gói `.deb` / Arch / `.rpm` & chốt kiểm Supabase lúc build |
| [packaging/container/README.md](packaging/container/README.md) | Triển khai máy chủ headless bằng Podman Quadlet rootless |
| [docs/user-guide/README.md](docs/user-guide/README.md) | Cẩm nang hướng dẫn sử dụng chi tiết 12 màn hình |
| [skills/rsale-cli/SKILL.md](skills/rsale-cli/SKILL.md) | Skill gọn (~680 token) hướng dẫn AI agent dùng `rsale-cli` |

## Giấy phép, Phiên bản & Thương hiệu

RSale áp dụng mô hình cấp phép kép gồm **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** và **[Giấy phép Thương mại CreditBird](COMMERCIAL-LICENSE.md)**:

- **Mã nguồn mở / Tự biên dịch (Miễn phí — AGPL-3.0):** Tự tải mã nguồn, biên dịch và sử dụng miễn phí. Bản tự build không cấu hình Supabase xác thực (dùng `RUSTSALE_DEV_BUILD=1` khi tự đóng gói) sẽ tự tắt cổng đăng nhập Google lúc khởi động.
- **Bản cài đặt chính thức đóng gói sẵn (Miễn phí — Đăng nhập Google):** Gói cài sẵn 1-click (`.deb`, `.rpm`, Arch `.pkg.tar.zst`) do CreditBird phát hành hoàn toàn **miễn phí**, chỉ cần đăng nhập bằng tài khoản Google (tự phục vụ, hỗ trợ cộng đồng qua GitHub Issues/Discussions, không kèm hỗ trợ 1-1).
- **Giấy phép Thương mại / Doanh nghiệp:** Dành cho nhu cầu sửa mã đóng nguồn, đổi thương hiệu (white-label) hoặc chạy dịch vụ SaaS mà không muốn áp dụng nghĩa vụ công khai mã nguồn AGPL-3.0. Xem chi tiết tại [`COMMERCIAL-LICENSE.md`](COMMERCIAL-LICENSE.md), [`CONTRIBUTING.md`](CONTRIBUTING.md) hoặc liên hệ tại [creditbirdtech.com](https://creditbirdtech.com).
- **Thương hiệu:** Tên gọi và logo **RSale** cùng **CreditBird** thuộc quyền sở hữu của Công ty TNHH Công nghệ CreditBird, không nằm trong phạm vi cấp phép mã nguồn AGPL-3.0.

## Lưu trữ bản v3 cũ

Mã nguồn v3 đã ngừng phát triển được giữ nguyên vẹn trên nhánh/tag chỉ-đọc `archive/v3-master-2026-12-16` / `archive/v3-master`. Tài liệu lịch sử v2/Tauri, v3 và các mốc chuyển đổi v4 đã hoàn tất được gom tại [`docs/archive/`](docs/archive/README.md).
