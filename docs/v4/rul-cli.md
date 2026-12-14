# rustsale-cli (pure Rul) — RS-V4 #347 / Epic #343 Phase 3

`rustsale-cli` là một binary Rul duy nhất (**0 dòng Rust mới, 0 thư viện ngoài**). Nó nói chuyện với `rustsale-daemon` qua
Local API (`GET /healthz`, `POST /v1/rpc` + Bearer) theo hợp đồng Phase 3.

## Build

```sh
scripts/v4/build-rul-cli.sh [OUT_DIR]     # mặc định ~/.cache/rustsale-v4/cli -> in ra đường dẫn rustsale-cli
scripts/v4/rulgen/regen-cli.sh            # (chỉ khi sửa *.rsl) sinh lại *.rls
scripts/v4/rulgen/regen-cli.sh --check    # exit 1 nếu .rls cũ so với .rsl
bun test rul-core/cli/rustsale_cli.test.ts
```

Cần `rul` (`RUL_BIN`, mặc định `~/.cargo/bin/rul`). `RUL_TARGET=aarch64-macos|x86_64-windows|…` để build chéo.
Cấm OUT_DIR nằm trong repo. Thứ tự link: `cli_http, sha256_hex, qr_ascii, cli_token, cli_commands, cli_help, cli_main`.

Các `.rls` là file commit sẵn. `cli_http/sha256_hex/qr_ascii/cli_token/cli_main` sinh từ `.rsl` bằng
`scripts/v4/rulgen/rsl.ts` (bộ sinh viết bằng TypeScript, chạy bằng bun). `cli_commands.rls`, `cli_help.rls` viết tay (Lữ Bố).

## Giao diện

Mặc định xuất JSON một dòng. Exit: `0` ok, `1` lỗi runtime/API, `2` sai cách dùng. `--help` cấp đỉnh ≤20 dòng, từng nhóm ≤15 dòng.
Nhóm: `serve status token auth inbox chat leads categories contacts deals campaigns templates outreach maps ai`.

Cờ/biến môi trường chung:

| Cờ | Biến môi trường | Mặc định |
|---|---|---|
| `--api-url` | `RUSTSALE_API_URL` | `http://127.0.0.1:8787` |
| `--data-dir` | `RUSTSALE_DATA_DIR` | (bắt buộc cho `token`/token mặc định) |
| `--token-file` | `RUSTSALE_TOKEN_FILE`, rồi `RUSTSALE_LOCAL_API_TOKEN`, rồi `<data-dir>/cli.token` | — |

`--json` chấp nhận (mặc định đã là JSON); `--pretty`/`--raw` được chấp nhận nhưng **chưa có tác dụng** (no-op).
Giới hạn: chỉ `http://`, host là IPv4 literal hoặc `localhost` (daemon bind loopback); `https://` trả lỗi.

### serve
`rustsale serve [--data-dir … --secret-store … --secrets-dir … --port … --worker-bin … --engine-bin …]` `exec` sang
`rustsale-daemon` (thứ tự tìm: `$RUSTSALE_DAEMON_BIN` → cùng thư mục với `/proc/self/exe` → `/opt/rustsale-v4/rustsale-daemon`).
Giá trị chứa dấu `'` bị từ chối (exit 2) vì lệnh dựng qua `/bin/sh -c exec`.

### status
`{"ok":…,"health":<GET /healthz>,"daemon":<daemon.status>}`. Exit 1 nếu một trong hai lỗi.

### token create|list|revoke
Quản lý file client của Local API: `$RUSTSALE_LOCAL_API_CLIENTS_FILE`, nếu không có thì `<data-dir>/local-api-clients.json`
(`[{"name","sha256","scopes":[…],"disabled":false}]`, sha256 của token thô `rs_<64 hex>`).

- `token create --name N --scopes a,b` (scope hợp lệ: `inbox,timeline,read,crm_write,send`; tên `[A-Za-z0-9_.@-]{1,64}`) —
  in token **một lần duy nhất**. Token = 32 byte `/dev/urandom`. Ghi nguyên tử (`<file>.tmp` rồi `rename`), file `0600`, thư mục `0700`.
- `token list` — không bao giờ in token hay sha256.
- `token revoke --name N [--purge]` — mặc định đặt `disabled:true`, `--purge` xoá hẳn.
- Lỗi: `EXISTS`, `NOT_FOUND`, `BAD_REGISTRY`, `IO_ERROR`, `TOO_LARGE`, `RNG_FAILED` (exit 1); sai tên/scope (exit 2).

### auth status | zalo-qr | whatsapp-qr
`auth status` = `daemon.status`. Hai lệnh QR chạy engine op dài (`zalo.startQrLogin`, `conversationNetwork.startWhatsappQr`, `target:"engine"`)
vốn chặn đến khi đăng nhập xong, nên CLI: lấy `latest_seq` làm mốc → bắn op bằng `rpc_fire` (giữ socket mở) → poll
`daemon.events` mỗi 500 ms (`--wait-sec`, mặc định 60, 1–600) → khi có sự kiện `zalo-qr-code`/`whatsapp-qr-code` thì tự vẽ QR.
Kết quả: `{"ok":true,"channel","qr_raw","qr_url","qr_path","ascii_qr"}`; `--ascii` in thêm QR ra stderr. Sự kiện `*-error` → `QR_FAILED`,
quá hạn → `QR_TIMEOUT`. WhatsApp nhận `--attempt-id` (mặc định `cli-<16 hex>`).

### inbox … ai
Do `cli_commands::run(gid)` (gid 4..14) xử lý, dựng payload `POST /v1/rpc` rồi gọi `cli_http`.

## Mô-đun

| Module | Vai trò |
|---|---|
| `cli_http` | argv/env, cấu hình, HTTP/1.1 client tối giản, trợ giúp JSON. Export: `argc arg init group_ix sub_arg flag flag_nth has_flag env_get data_dir req_int req_str val_int error_json rpc rpc_fire close_fd set_resp_len healthz resp_is_ok resp_len emit usage jfind jfind_from jstr jskip` |
| `sha256_hex` | SHA-256 (+ 32 byte urandom, hex) |
| `qr_ascii` | bộ mã hoá QR (byte mode, mức L, version 1–10, ≤271 byte) + vẽ nửa-ô |
| `cli_token` | `token` |
| `cli_help`, `cli_commands` | help phân tầng + 11 nhóm nghiệp vụ (Lữ Bố) |
| `cli_main` | điểm vào: phân nhóm, `serve`, `status`, `auth` |

Vùng nhớ chia sẻ của `cli_http`: `key val req resp out argb argo env hdr sa url tok cfg __g` (+ `ddir` nếu gọi `data_dir`).
Nơi nhập `cli_http::{rpc,flag,req_str,emit,resp_len}` phải khai đúng bộ 14 vùng trên (`RUL-E046`: footprint khớp tuyệt đối),
**không** kèm `ddir`.

## Gotcha khi viết Rul (đã gặp khi làm #347)

- Mã thoát tiến trình chỉ do `sys_exit(code)`; giá trị `main` trả về bị ghi ra 8 byte lạ.
- Mỗi module có biến `global` tự sinh `__ginit`; `main` của module điểm vào phải gọi `__ginit` **của chính nó** (bộ sinh đã sửa để không
  nhầm với `__ginit` của module import — trước đó `__g` của `cli_main` không được cấp phát và ghi global gây `BOUNDS_OOB` (71)).
- Một FFI call chỉ được lease mỗi vùng một lần: `nul`/`ro` và `mut` phải ở hai vùng khác nhau; độ dài `nul` gồm cả NUL cuối.
- `rul check` thư viện cần `--module`. `extern func m::f(n) uses r : u8 : size` — phải có dấu cách quanh `:`.
- Hàm tối đa 4 tham số.
