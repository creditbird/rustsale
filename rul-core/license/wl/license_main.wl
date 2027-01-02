module license_worker;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #738: Pure-Rul License/Auth Worker Main Entry (`rul-core/license/wl/license_main.wl`).
// Standalone NDJSON stdio worker (`rsale-license-worker`):
//   - CLI flags: --data-dir, --secret-store <keyring|env|file>, --secrets-dir, --stdio, --version, --help
//   - NDJSON protocol: `ping`, `worker.info`, `engine.info`, and 5 `license.*` ops:
//     `license.status`, `license.refresh`, `license.signOut`, `license.signInWithGoogle`, `license.cancelGoogleSignIn`.
//   - Non-blocking `poll()` on stdin + loopback OAuth callback fd; emits `license-changed` & `license-google-auth`.
//   - Zero Rust; 30 total regions (<= 64); zero GUI libraries; zeroizes stdin/secrets after use.

region b64_in "base64.in" 0 u8 67108864 import;
region b64_out "base64.out" 1 u8 67108864 import;
region j_src "json.src" 2 u8 4194304 import;
region j_tape "json.tape" 3 i64 4194304 import;
region j_stk "json.stack" 4 i64 256 import;
region j_out "json.out" 5 u8 4194304 import;
region tls_slots "tls.slots" 6 i64 256 import;
region tls_cipher "tls.cipher" 7 u8 1048576 import;
region tls_plain "tls.plain" 8 u8 1048576 import;
region tls_str "tls.str" 9 u8 8192 import;
region httpc_tx "httpc.tx" 10 u8 68157440 import;
region httpc_rx "httpc.rx" 11 u8 68157440 import;
region httpc_body "httpc.body" 12 u8 67108864 import;
region httpc_scratch "httpc.scratch" 13 u8 65536 import;
region httpc_meta "httpc.meta" 14 i64 64 import;
region sha_msg "sha256.msg" 15 u8 67108864 import;
region sha_key "sha256.key" 16 u8 65536 import;
region sha_out "sha256.out" 17 u8 4096 import;
region sha_st "sha256.state" 18 i64 256 import;
region sv_cfg "sv.cfg" 19 u8 16384 import;
region sv_name "sv.name" 20 u8 256 import;
region sv_val "sv.val" 21 u8 131072 import;
region sv_meta "sv.meta" 22 i64 64 import;
region lcfg "lic.cfg" 23 u8 32768 import;
region lstate "lic.state" 24 u8 655360 import;
region lio "lic.io" 25 u8 1048576 import;
region lmeta "lic.meta" 26 i64 256 import;
region lm_in "lm.in" 27 u8 1114112 export;
region lm_out "lm.out" 28 u8 1048576 export;
region lm_meta "lm.meta" 29 i64 64 export;

import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::node_off(1) @j_tape;
import json::node_len(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::unescape_str(2) @j_src,j_tape,j_out;
import sv::init(0) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::configure(3) @sv_cfg,sv_name,sv_val,sv_meta;
import lic::init(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::set_data_dir(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::dispatch_op(2) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::poll_tick(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::next_poll_wait_ms(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::pop_event(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::shutdown(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::oauth_listen_fd(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::oauth_on_readable(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;

ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_exit "libc.so.6" "_exit" (i) -> void;
ffi c_dlsym "libc.so.6" "dlsym" (i, nul) -> i64;
ffi c_memchr "libc.so.6" "memchr" (mut, i, i) -> i64;
ffi c_fa_init "libc.so.6" "posix_spawn_file_actions_init" (mut) -> i32;
ffi c_fa_destroy "libc.so.6" "posix_spawn_file_actions_destroy" (mut) -> i32;
ffi c_fa_addopen "libc.so.6" "posix_spawn_file_actions_addopen" (mut, i, nul, i, i) -> i32;
ffi c_fa_addclosefrom "libc.so.6" "posix_spawn_file_actions_addclosefrom_np" (mut, i) -> i32;
ffi c_attr_init "libc.so.6" "posix_spawnattr_init" (mut) -> i32;
ffi c_attr_destroy "libc.so.6" "posix_spawnattr_destroy" (mut) -> i32;
ffi c_attr_setflags "libc.so.6" "posix_spawnattr_setflags" (mut, i) -> i32;
ffi c_spawnp "libc.so.6" "posix_spawnp" (mut, nul, ro, ro, ro, i) -> i32;
ffi c_waitpid "libc.so.6" "waitpid" (i, mut, i) -> i32;

// CLI browser launcher strings (posix_spawnp + POSIX_SPAWN_SETSID, 0 fork)
data E_NO_BRW str "RSALE_OAUTH_NO_BROWSER";
data P_DEVNULL str "/dev/null";
data P_ENVIRON str "environ";
data P_XDG str "xdg-open";
data P_OPEN str "open";
data P_EXPLORER str "explorer.exe";

// CLI output strings
data S_VER str "rsale-license-worker 0.1.0\n";
data S_HELP str "rsale-license-worker 0.1.0 (pure Rul license worker)\nUsage:\n  rsale-license-worker [--stdio] [--data-dir <dir>] [--secret-store keyring|env|file] [--secrets-dir <dir>]\n  rsale-license-worker --version\n";
data S_BAD_SS str "rsale-license-worker: unknown --secret-store (use keyring, env, or file)\n";
data S_BAD_DD str "rsale-license-worker: invalid --data-dir (must be an absolute local path without '..' or UNC prefix)\n";

// CLI flags
data F_VER str "--version";
data F_V str "-V";
data F_HELP str "--help";
data F_H str "-h";
data F_DD str "--data-dir";
data F_DD_EQ str "--data-dir=";
data F_SS str "--secret-store";
data F_SS_EQ str "--secret-store=";
data F_SD str "--secrets-dir";
data F_SD_EQ str "--secrets-dir=";

// Environment variables (RSALE_* prioritized, RUSTSALE_* backward-compatible fallback)
data E_DD_RS str "RSALE_DATA_DIR";
data E_DD_LG str "RUSTSALE_DATA_DIR";
data E_SS_RS str "RSALE_SECRET_STORE";
data E_SS_LG str "RUSTSALE_SECRET_STORE";
data E_SD_RS str "RSALE_SECRETS_DIR";
data E_SD_LG str "RUSTSALE_SECRETS_DIR";

// Secret store backend names & suffix
data V_KEYRING str "keyring";
data V_ENV str "env";
data V_FILE str "file";
data S_SECRETS_NAME str "secrets";

// JSON request keys & literals
data K_ID str "id";
data K_OP str "op";
data K_ARGS str "args";
data S_NULL str "null";

// System ops + 6 license.* ops
data OP_PING str "ping";
data OP_WINFO str "worker.info";
data OP_EINFO str "engine.info";
data OP_STATUS str "license.status";
data OP_REFRESH str "license.refresh";
data OP_SIGNOUT str "license.signOut";
data OP_GOOGLE_IN str "license.signInWithGoogle";
data OP_GOOGLE_CANC str "license.cancelGoogleSignIn";
data OP_PREP_WS str "license.prepareUserWorkspace";

// NDJSON response fragments
data R_ID_PFX str "{\"id\":";
data R_OK_PFX str ",\"ok\":";
data R_PONG str ",\"ok\":\"pong\"}\n";
data R_INFO str ",\"ok\":{\"name\":\"rsale-license-worker\",\"version\":\"0.1.0\",\"protocol\":1,\"pureRul\":true}}\n";
data R_ERR_1 str ",\"err\":{\"code\":";
data R_ERR_2 str ",\"message\":\"";
data R_ERR_3 str "\"}}\n";

// Error messages
data ERR_INVAL str "invalid request";
data ERR_UNSUP str "unsupported op";
data ERR_TOO_LONG str "request line of 1048576 bytes or more";
data ERR_BAD_ID str "id must be a number, string or null (max 128 bytes)";

// lm.in buffer layout (1114112 B)
const IN_BUF = 0;         // 1048576 B stdin line buffer
const IN_ARGV = 1048576;  // 4096 B argv scratch
const IN_DDIR = 1052672;  // 4096 B data-dir
const IN_SDIR = 1056768;  // 4096 B secrets-dir
const IN_SSTORE = 1060864;// 256 B secret-store value
const IN_ENV = 1061120;   // 256 B env var name scratch
const IN_ID = 1080000;    // 256 B raw JSON id
const IN_OP = 1080256;    // 256 B unescaped op name
const IN_NUM = 1090000;   // 64 B decimal formatting scratch
const IN_SPAWN = 1090560; // 8192 B posix_spawnp scratch (strings, argv, pid, envp, url)
const OUT_SPAWN = 1040000;// 1024 B file_actions/attr/devnull scratch in lm_out (distinct region)

const OA_URL_LEN = 168;
const ST_URL = 525056;

// lm.meta indices (64 i64)
const LM_FILL = 0;
const LM_EOF = 1;
const LM_OVER = 2;
const LM_DDIR_LEN = 3;
const LM_SDIR_LEN = 4;
const LM_SSTORE = 5;
const LM_POLLFD0 = 8;
const LM_POLLFD1 = 9;

// Shared lic.io / lic.meta offsets
const IO_RESP = 524288;
const M_OUT_LEN = 70;
const M_ERR_CODE = 71;

// JSON node kinds
const J_NULL = 1;
const J_NUMBER = 4;
const J_STRING = 5;
const J_OBJECT = 7;

func mono_ms() {
  return sys_clock(1) / 1000000;
}

func write_all(fd, off, ln) {
  let sent = 0;
  while (sent < ln) {
    let rem = ln - sent;
    let n = c_write(fd, @lm_out(off + sent, rem), rem);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return sent;
}

func out_ap_cd(dst, koff, klen) {
  let i = 0;
  while (i < klen) { lm_out[dst + i] = cd[koff + i]; i += 1; }
  return dst + klen;
}

func out_ap_in(dst, soff, slen) {
  let i = 0;
  while (i < slen) { lm_out[dst + i] = lm_in[soff + i]; i += 1; }
  return dst + slen;
}

func out_ap_i64(dst, val) {
  let p = dst;
  let v = val;
  if (v < 0) { lm_out[p] = 45; p += 1; v = 0 - v; }
  if (v == 0) { lm_out[p] = 48; return p + 1; }
  let cnt = 0;
  while (v > 0) {
    lm_in[IN_NUM + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    lm_out[p] = lm_in[IN_NUM + k];
    p += 1;
    k -= 1;
  }
  return p;
}

func eq_in_cd(off, ln, koff, klen) {
  if (ln != klen) { return 0; }
  let i = 0;
  while (i < ln) {
    if (lm_in[off + i] != cd[koff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func sw_in_cd(off, ln, koff, klen) {
  if (ln < klen) { return 0; }
  return eq_in_cd(off, klen, koff, klen);
}

func getenv_to_in(koff, klen, doff, cap) {
  let i = 0;
  while (i < klen) { lm_in[IN_ENV + i] = cd[koff + i]; i += 1; }
  lm_in[IN_ENV + klen] = 0;
  let ptr = c_getenv(@lm_in(IN_ENV, klen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > cap) { return -1; }
  c_memcpy(@lm_in(doff, n), ptr, n);
  return n;
}

func parse_backend_in(off, ln) {
  if (eq_in_cd(off, ln, V_KEYRING.off, V_KEYRING.len) == 1) { return 0; }
  if (eq_in_cd(off, ln, V_ENV.off, V_ENV.len) == 1) { return 1; }
  if (eq_in_cd(off, ln, V_FILE.off, V_FILE.len) == 1) { return 2; }
  return -1;
}

func send_err_cd(id_len, code, koff, klen) {
  let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, id_len);
  p = out_ap_cd(p, R_ERR_1.off, R_ERR_1.len);
  p = out_ap_i64(p, code);
  p = out_ap_cd(p, R_ERR_2.off, R_ERR_2.len);
  p = out_ap_cd(p, koff, klen);
  p = out_ap_cd(p, R_ERR_3.off, R_ERR_3.len);
  write_all(1, 0, p);
  return 0;
}

func send_err_lic(id_len, code, mlen) {
  let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, id_len);
  p = out_ap_cd(p, R_ERR_1.off, R_ERR_1.len);
  p = out_ap_i64(p, code);
  p = out_ap_cd(p, R_ERR_2.off, R_ERR_2.len);
  let i = 0;
  while (i < mlen) { lm_out[p + i] = lio[IO_RESP + i]; i += 1; }
  p += mlen;
  p = out_ap_cd(p, R_ERR_3.off, R_ERR_3.len);
  write_all(1, 0, p);
  return 0;
}

func flush_events() {
  while (1) {
    let n = lic::pop_event(0);
    if (n <= 0) { break; }
    let i = 0;
    while (i < n) { lm_out[i] = lio[i]; i += 1; }
    write_all(1, 0, n);
  }
  return 0;
}

func find_key_root(koff, klen) {
  let i = 0;
  while (i < klen) { j_out[i] = cd[koff + i]; i += 1; }
  return json::obj_find_key(0, 0, klen);
}

func jsrc_zero(ln) {
  let i = 0;
  while (i < ln) { j_src[i] = 0; i += 1; }
  return 0;
}

func put_u64le_in(off, v) {
  lm_in[off] = v & 255;
  lm_in[off + 1] = (v >> 8) & 255;
  lm_in[off + 2] = (v >> 16) & 255;
  lm_in[off + 3] = (v >> 24) & 255;
  lm_in[off + 4] = (v >> 32) & 255;
  lm_in[off + 5] = (v >> 40) & 255;
  lm_in[off + 6] = (v >> 48) & 255;
  lm_in[off + 7] = (v >> 56) & 255;
  return 0;
}

func spawn_browser_prog(prog_off, prog_len, url_len) {
  // Layout in lm_in[IN_SPAWN..]:
  //   +0: "/dev/null\0" (10B), +16: "environ\0" (8B), +32: prog\0 (32B), +64: argv[3] (24B), +128: url\0 (<=4096B)
  // Layout in lm_out[OUT_SPAWN..]:
  //   +0: "/dev/null\0" (10B), +32: pid (4B), +40: envp (8B), +64: file_actions (256B), +320: spawnattr (384B)
  let i = 0;
  while (i < P_DEVNULL.len) { lm_in[IN_SPAWN + i] = cd[P_DEVNULL.off + i]; lm_out[OUT_SPAWN + i] = cd[P_DEVNULL.off + i]; i += 1; }
  lm_in[IN_SPAWN + P_DEVNULL.len] = 0;
  lm_out[OUT_SPAWN + P_DEVNULL.len] = 0;
  i = 0;
  while (i < P_ENVIRON.len) { lm_in[IN_SPAWN + 16 + i] = cd[P_ENVIRON.off + i]; i += 1; }
  lm_in[IN_SPAWN + 16 + P_ENVIRON.len] = 0;
  i = 0;
  while (i < prog_len) { lm_in[IN_SPAWN + 32 + i] = cd[prog_off + i]; i += 1; }
  lm_in[IN_SPAWN + 32 + prog_len] = 0;
  i = 0;
  while (i < url_len) { lm_in[IN_SPAWN + 128 + i] = lstate[ST_URL + i]; i += 1; }
  lm_in[IN_SPAWN + 128 + url_len] = 0;

  let base = c_memchr(@lm_in(IN_SPAWN, 16), 47, 16);
  if (base == 0) { return -1; }
  put_u64le_in(IN_SPAWN + 64, base + 32);
  put_u64le_in(IN_SPAWN + 72, base + 128);
  put_u64le_in(IN_SPAWN + 80, 0);

  let envp = 0;
  let sym = c_dlsym(0, @lm_in(IN_SPAWN + 16, P_ENVIRON.len + 1));
  if (sym != 0) {
    c_memcpy(@lm_out(OUT_SPAWN + 40, 8), sym, 8);
    envp = lm_out[OUT_SPAWN + 40]
      | (lm_out[OUT_SPAWN + 41] << 8)
      | (lm_out[OUT_SPAWN + 42] << 16)
      | (lm_out[OUT_SPAWN + 43] << 24)
      | (lm_out[OUT_SPAWN + 44] << 32)
      | (lm_out[OUT_SPAWN + 45] << 40)
      | (lm_out[OUT_SPAWN + 46] << 48)
      | (lm_out[OUT_SPAWN + 47] << 56);
  }

  lm_out[OUT_SPAWN + 32] = 0; lm_out[OUT_SPAWN + 33] = 0; lm_out[OUT_SPAWN + 34] = 0; lm_out[OUT_SPAWN + 35] = 0;

  i = 0; while (i < 640) { lio[i] = 0; i += 1; }
  if (c_fa_init(@lio(0, 256)) != 0) { return -1; }
  c_fa_addopen(@lio(0, 256), 0, @lm_in(IN_SPAWN, P_DEVNULL.len + 1), 0, 0);
  c_fa_addopen(@lio(0, 256), 1, @lm_in(IN_SPAWN, P_DEVNULL.len + 1), 1, 0);
  c_fa_addopen(@lio(0, 256), 2, @lm_in(IN_SPAWN, P_DEVNULL.len + 1), 1, 0);
  c_fa_addclosefrom(@lio(0, 256), 3);
  if (c_attr_init(@lio(256, 384)) != 0) {
    c_fa_destroy(@lio(0, 256));
    return -1;
  }
  c_attr_setflags(@lio(256, 384), 128); // POSIX_SPAWN_SETSID
  let rc = c_spawnp(@lm_out(OUT_SPAWN + 32, 4), @lm_in(IN_SPAWN + 32, prog_len + 1), @lio(0, 256), @lio(256, 384), @lm_in(IN_SPAWN + 64, 24), envp);
  c_attr_destroy(@lio(256, 384));
  c_fa_destroy(@lio(0, 256));
  i = 0; while (i < 640) { lio[i] = 0; i += 1; }
  return rc;
}

func try_open_browser_cli() {
  let n = getenv_to_in(E_NO_BRW.off, E_NO_BRW.len, IN_SPAWN, 16);
  if (n == 1 && lm_in[IN_SPAWN] == 49) { return 0; }
  let ulen = lmeta[OA_URL_LEN];
  if (ulen <= 0 || ulen > 4000) { return 0; }
  if (spawn_browser_prog(P_XDG.off, P_XDG.len, ulen) == 0) { return 0; }
  if (spawn_browser_prog(P_OPEN.off, P_OPEN.len, ulen) == 0) { return 0; }
  spawn_browser_prog(P_EXPLORER.off, P_EXPLORER.len, ulen);
  return 0;
}

func handle_line(rlen) {
  let ln = rlen;
  if (ln > 0 && lm_in[ln - 1] == 13) { ln -= 1; }
  if (ln <= 0) { return 0; }

  // Default id = "null"
  let i = 0;
  while (i < S_NULL.len) { lm_in[IN_ID + i] = cd[S_NULL.off + i]; i += 1; }
  let id_len = S_NULL.len;

  if (ln > 524288) {
    send_err_cd(id_len, -100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }

  i = 0;
  while (i < ln) { j_src[i] = lm_in[i]; i += 1; }
  let nc = json::parse(ln);
  if (nc <= 0 || json::node_kind(0) != J_OBJECT) {
    jsrc_zero(ln);
    send_err_cd(id_len, -100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }

  // Validate optional id (string/number/null, max 128 bytes)
  let id_idx = find_key_root(K_ID.off, K_ID.len);
  if (id_idx >= 0) {
    let ik = json::node_kind(id_idx);
    if (ik == J_STRING) {
      let soff = json::node_off(id_idx) - 1;
      let slen = json::node_len(id_idx) + 2;
      if (soff < 0 || slen > 128) {
        jsrc_zero(ln);
        send_err_cd(4, -107, ERR_BAD_ID.off, ERR_BAD_ID.len);
        return 0;
      }
      i = 0;
      while (i < slen) { lm_in[IN_ID + i] = j_src[soff + i]; i += 1; }
      id_len = slen;
    } else if (ik == J_NUMBER || ik == J_NULL) {
      let soff = json::node_off(id_idx);
      let slen = json::node_len(id_idx);
      if (slen > 128) {
        jsrc_zero(ln);
        send_err_cd(4, -107, ERR_BAD_ID.off, ERR_BAD_ID.len);
        return 0;
      }
      i = 0;
      while (i < slen) { lm_in[IN_ID + i] = j_src[soff + i]; i += 1; }
      id_len = slen;
    } else {
      jsrc_zero(ln);
      send_err_cd(4, -107, ERR_BAD_ID.off, ERR_BAD_ID.len);
      return 0;
    }
  }

  // Validate required op (string, 1..128 bytes)
  let op_idx = find_key_root(K_OP.off, K_OP.len);
  if (op_idx < 0 || json::node_kind(op_idx) != J_STRING) {
    jsrc_zero(ln);
    send_err_cd(id_len, -100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }
  let op_len = json::unescape_str(op_idx, 1024);
  if (op_len <= 0 || op_len > 128) {
    jsrc_zero(ln);
    send_err_cd(id_len, -100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }
  i = 0;
  while (i < op_len) { lm_in[IN_OP + i] = j_out[1024 + i]; i += 1; }

  // Validate optional args (must be JSON object if present)
  let alen = 0;
  let args_idx = find_key_root(K_ARGS.off, K_ARGS.len);
  if (args_idx >= 0) {
    if (json::node_kind(args_idx) != J_OBJECT) {
      jsrc_zero(ln);
      send_err_cd(id_len, -100, ERR_INVAL.off, ERR_INVAL.len);
      return 0;
    }
    let aoff = json::node_off(args_idx);
    alen = json::node_len(args_idx);
    i = 0;
    while (i < alen) { lio[i] = j_src[aoff + i]; i += 1; }
  }
  jsrc_zero(ln);

  // Built-in system ops
  if (eq_in_cd(IN_OP, op_len, OP_PING.off, OP_PING.len) == 1) {
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, id_len);
    p = out_ap_cd(p, R_PONG.off, R_PONG.len);
    write_all(1, 0, p);
    return 0;
  }
  if (eq_in_cd(IN_OP, op_len, OP_WINFO.off, OP_WINFO.len) == 1 ||
      eq_in_cd(IN_OP, op_len, OP_EINFO.off, OP_EINFO.len) == 1) {
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, id_len);
    p = out_ap_cd(p, R_INFO.off, R_INFO.len);
    write_all(1, 0, p);
    return 0;
  }

  // Dispatch strictly 6 license.* ops
  let opc = 0;
  if (eq_in_cd(IN_OP, op_len, OP_STATUS.off, OP_STATUS.len) == 1) { opc = 1; }
  else if (eq_in_cd(IN_OP, op_len, OP_REFRESH.off, OP_REFRESH.len) == 1) { opc = 2; }
  else if (eq_in_cd(IN_OP, op_len, OP_SIGNOUT.off, OP_SIGNOUT.len) == 1) { opc = 3; }
  else if (eq_in_cd(IN_OP, op_len, OP_GOOGLE_IN.off, OP_GOOGLE_IN.len) == 1) { opc = 4; }
  else if (eq_in_cd(IN_OP, op_len, OP_GOOGLE_CANC.off, OP_GOOGLE_CANC.len) == 1) { opc = 5; }
  else if (eq_in_cd(IN_OP, op_len, OP_PREP_WS.off, OP_PREP_WS.len) == 1) { opc = 6; }

  if (opc == 0) {
    i = 0; while (i < alen) { lio[i] = 0; i += 1; }
    send_err_cd(id_len, -104, ERR_UNSUP.off, ERR_UNSUP.len);
    return 0;
  }

  let rc = lic::dispatch_op(opc, alen);
  i = 0; while (i < alen) { lio[i] = 0; i += 1; }

  if (rc < 0) {
    send_err_lic(id_len, lmeta[M_ERR_CODE], lmeta[M_OUT_LEN]);
  } else {
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, id_len);
    p = out_ap_cd(p, R_OK_PFX.off, R_OK_PFX.len);
    i = 0;
    while (i < rc) { lm_out[p + i] = lio[IO_RESP + i]; i += 1; }
    p += rc;
    lm_out[p] = 125; lm_out[p + 1] = 10; p += 2;
    write_all(1, 0, p);
    if (opc == 4) {
      try_open_browser_cli();
    }
  }
  flush_events();
  return 0;
}

func fail_bad_ss() {
  out_ap_cd(0, S_BAD_SS.off, S_BAD_SS.len);
  write_all(2, 0, S_BAD_SS.len);
  c_exit(64);
  return 0;
}

func fail_bad_dd() {
  out_ap_cd(0, S_BAD_DD.off, S_BAD_DD.len);
  write_all(2, 0, S_BAD_DD.len);
  c_exit(64);
  return 0;
}

func has_dotdot_in(off, ln) {
  let i = 0;
  while (i + 1 < ln) {
    if (lm_in[off + i] == 46 && lm_in[off + i + 1] == 46) {
      let bef = (i == 0 || lm_in[off + i - 1] == 47 || lm_in[off + i - 1] == 92);
      let aft = (i + 2 >= ln || lm_in[off + i + 2] == 47 || lm_in[off + i + 2] == 92);
      if (bef && aft) { return 1; }
    }
    i += 1;
  }
  return 0;
}

func is_valid_data_dir_in(off, ln) {
  if (ln <= 0 || ln > 3800) { return 0; }
  // Reject UNC paths (\\server\share and //server/share)
  if (ln >= 2 && lm_in[off] == 92 && lm_in[off + 1] == 92) { return 0; }
  if (ln >= 2 && lm_in[off] == 47 && lm_in[off + 1] == 47) { return 0; }
  // Reject any `..` traversal segment (../, ..\, /.., \.., ..)
  if (has_dotdot_in(off, ln) == 1) { return 0; }
  // Accept POSIX absolute (/...) or Windows drive-letter (X:\... / X:/...)
  if (lm_in[off] == 47) { return 1; }
  if (ln >= 3) {
    let c0 = lm_in[off];
    let is_drv = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
    if (is_drv && lm_in[off + 1] == 58 && (lm_in[off + 2] == 47 || lm_in[off + 2] == 92)) { return 1; }
  }
  return 0;
}

func parse_cli_and_env() {
  let argc = sys_argc();
  let ai = 0;
  while (ai < argc) {
    let al = sys_argv(ai, lm_in, IN_ARGV, 4000);
    if (eq_in_cd(IN_ARGV, al, F_VER.off, F_VER.len) == 1 ||
        eq_in_cd(IN_ARGV, al, F_V.off, F_V.len) == 1) {
      out_ap_cd(0, S_VER.off, S_VER.len);
      write_all(1, 0, S_VER.len);
      sys_exit(0);
    }
    if (eq_in_cd(IN_ARGV, al, F_HELP.off, F_HELP.len) == 1 ||
        eq_in_cd(IN_ARGV, al, F_H.off, F_H.len) == 1) {
      out_ap_cd(0, S_HELP.off, S_HELP.len);
      write_all(1, 0, S_HELP.len);
      sys_exit(0);
    }
    if (eq_in_cd(IN_ARGV, al, F_DD.off, F_DD.len) == 1) {
      ai += 1;
      if (ai >= argc) { fail_bad_dd(); }
      let vl = sys_argv(ai, lm_in, IN_DDIR, 4000);
      if (is_valid_data_dir_in(IN_DDIR, vl) != 1) { fail_bad_dd(); }
      lm_meta[LM_DDIR_LEN] = vl;
    } else if (sw_in_cd(IN_ARGV, al, F_DD_EQ.off, F_DD_EQ.len) == 1) {
      let vl = al - F_DD_EQ.len;
      let k = 0;
      while (k < vl) { lm_in[IN_DDIR + k] = lm_in[IN_ARGV + F_DD_EQ.len + k]; k += 1; }
      if (is_valid_data_dir_in(IN_DDIR, vl) != 1) { fail_bad_dd(); }
      lm_meta[LM_DDIR_LEN] = vl;
    } else if (eq_in_cd(IN_ARGV, al, F_SS.off, F_SS.len) == 1) {
      ai += 1;
      if (ai < argc) {
        let vl = sys_argv(ai, lm_in, IN_SSTORE, 128);
        let b = parse_backend_in(IN_SSTORE, vl);
        if (b < 0) { fail_bad_ss(); }
        lm_meta[LM_SSTORE] = b;
      }
    } else if (sw_in_cd(IN_ARGV, al, F_SS_EQ.off, F_SS_EQ.len) == 1) {
      let vl = al - F_SS_EQ.len;
      let b = parse_backend_in(IN_ARGV + F_SS_EQ.len, vl);
      if (b < 0) { fail_bad_ss(); }
      lm_meta[LM_SSTORE] = b;
    } else if (eq_in_cd(IN_ARGV, al, F_SD.off, F_SD.len) == 1) {
      ai += 1;
      if (ai < argc) {
        lm_meta[LM_SDIR_LEN] = sys_argv(ai, lm_in, IN_SDIR, 4000);
      }
    } else if (sw_in_cd(IN_ARGV, al, F_SD_EQ.off, F_SD_EQ.len) == 1) {
      let vl = al - F_SD_EQ.len;
      let k = 0;
      while (k < vl) { lm_in[IN_SDIR + k] = lm_in[IN_ARGV + F_SD_EQ.len + k]; k += 1; }
      lm_meta[LM_SDIR_LEN] = vl;
    }
    ai += 1;
  }

  // Env fallbacks: RSALE_* prioritized, RUSTSALE_* legacy fallback
  if (lm_meta[LM_DDIR_LEN] <= 0) {
    let n = getenv_to_in(E_DD_RS.off, E_DD_RS.len, IN_DDIR, 3900);
    if (n <= 0) { n = getenv_to_in(E_DD_LG.off, E_DD_LG.len, IN_DDIR, 3900); }
    if (n > 0) {
      if (is_valid_data_dir_in(IN_DDIR, n) != 1) { fail_bad_dd(); }
      lm_meta[LM_DDIR_LEN] = n;
    }
  }
  if (lm_meta[LM_SSTORE] < 0) {
    let n = getenv_to_in(E_SS_RS.off, E_SS_RS.len, IN_SSTORE, 128);
    if (n <= 0) { n = getenv_to_in(E_SS_LG.off, E_SS_LG.len, IN_SSTORE, 128); }
    if (n > 0) {
      let b = parse_backend_in(IN_SSTORE, n);
      if (b < 0) { fail_bad_ss(); }
      lm_meta[LM_SSTORE] = b;
    } else {
      lm_meta[LM_SSTORE] = 0; // default: keyring
    }
  }
  if (lm_meta[LM_SDIR_LEN] <= 0) {
    let n = getenv_to_in(E_SD_RS.off, E_SD_RS.len, IN_SDIR, 3900);
    if (n <= 0) { n = getenv_to_in(E_SD_LG.off, E_SD_LG.len, IN_SDIR, 3900); }
    if (n > 0) {
      lm_meta[LM_SDIR_LEN] = n;
    } else if (lm_meta[LM_DDIR_LEN] > 0) {
      let dl = lm_meta[LM_DDIR_LEN];
      let sep = 47;
      let si = 0;
      while (si < dl) {
        if (lm_in[IN_DDIR + si] == 92) { sep = 92; break; }
        si += 1;
      }
      while (dl > 1 && (lm_in[IN_DDIR + dl - 1] == 47 || lm_in[IN_DDIR + dl - 1] == 92)) {
        if (dl == 3 && lm_in[IN_DDIR + 1] == 58) { break; }
        dl -= 1;
      }
      let k = 0;
      while (k < dl) { lm_in[IN_SDIR + k] = lm_in[IN_DDIR + k]; k += 1; }
      let pos = dl;
      if (pos > 0 && lm_in[IN_SDIR + pos - 1] != 47 && lm_in[IN_SDIR + pos - 1] != 92) {
        lm_in[IN_SDIR + pos] = sep;
        pos += 1;
      }
      k = 0;
      while (k < S_SECRETS_NAME.len) { lm_in[IN_SDIR + pos + k] = cd[S_SECRETS_NAME.off + k]; k += 1; }
      lm_meta[LM_SDIR_LEN] = pos + S_SECRETS_NAME.len;
    }
  }
  return 0;
}

func pump_stdin_once() {
  let fill = lm_meta[LM_FILL];
  let rem_cap = 1048576 - fill;
  if (rem_cap <= 0) { return 0; }
  let rcap = rem_cap > 65536 ? 65536 : rem_cap;
  let n = c_read(0, @lm_in(fill, rcap), rcap);
  if (n <= 0) {
    lm_meta[LM_EOF] = 1;
    return 0;
  }
  lm_meta[LM_FILL] = fill + n;

  while (1) {
    let cur_fill = lm_meta[LM_FILL];
    let nl = -1;
    let si = 0;
    while (si < cur_fill) {
      if (lm_in[si] == 10) { nl = si; break; }
      si += 1;
    }
    if (nl < 0) {
      if (cur_fill >= 1048576) {
        if (lm_meta[LM_OVER] == 0) {
          let i = 0;
          while (i < S_NULL.len) { lm_in[IN_ID + i] = cd[S_NULL.off + i]; i += 1; }
          send_err_cd(S_NULL.len, -106, ERR_TOO_LONG.off, ERR_TOO_LONG.len);
          lm_meta[LM_OVER] = 1;
        }
        lm_meta[LM_FILL] = 0;
      }
      break;
    }
    if (lm_meta[LM_OVER] == 1) {
      lm_meta[LM_OVER] = 0;
    } else {
      handle_line(nl);
    }
    let consumed = nl + 1;
    let left = lm_meta[LM_FILL] - consumed;
    let sh = 0;
    while (sh < left) { lm_in[sh] = lm_in[consumed + sh]; sh += 1; }
    let z = 0;
    while (z < consumed) { lm_in[left + z] = 0; z += 1; }
    lm_meta[LM_FILL] = left;
  }
  return 0;
}

export func main() {
  if (region_len(lm_in) < 1114112) { region_new(lm_in, 1114112); }
  if (region_len(lm_out) < 1048576) { region_new(lm_out, 1048576); }
  if (region_len(lm_meta) < 64) { region_new(lm_meta, 64); }

  lm_meta[LM_FILL] = 0;
  lm_meta[LM_EOF] = 0;
  lm_meta[LM_OVER] = 0;
  lm_meta[LM_DDIR_LEN] = 0;
  lm_meta[LM_SDIR_LEN] = 0;
  lm_meta[LM_SSTORE] = -1;

  parse_cli_and_env();

  sv::init();
  let sdir_len = lm_meta[LM_SDIR_LEN];
  if (sdir_len > 0) {
    let i = 0;
    while (i < sdir_len) { sv_cfg[i] = lm_in[IN_SDIR + i]; i += 1; }
  }
  sv::configure(lm_meta[LM_SSTORE], sdir_len, 0);
  lic::init();
  let ddir_len = lm_meta[LM_DDIR_LEN];
  if (ddir_len > 0) {
    let i = 0;
    while (i < ddir_len) { lio[i] = lm_in[IN_DDIR + i]; i += 1; }
    lic::set_data_dir(ddir_len);
    i = 0;
    while (i < ddir_len) { lio[i] = 0; i += 1; }
  }

  while (lm_meta[LM_EOF] == 0) {
    lm_meta[LM_POLLFD0] = 4294967296; // fd=0, events=POLLIN (1 << 32)
    let nfds = 1;
    let lfd = lic::oauth_listen_fd();
    if (lfd >= 0) {
      lm_meta[LM_POLLFD1] = lfd | 4294967296;
      nfds = 2;
    }
    let wait_ms = lic::next_poll_wait_ms(mono_ms());
    let prc = c_poll(@lm_meta(LM_POLLFD0, nfds), nfds, wait_ms);
    if (prc > 0) {
      let rev0 = lm_meta[LM_POLLFD0] >> 48;
      if (rev0 > 0) {
        pump_stdin_once();
      }
      if (nfds == 2 && lm_meta[LM_EOF] == 0) {
        let rev1 = lm_meta[LM_POLLFD1] >> 48;
        if (rev1 > 0) {
          if (lic::oauth_on_readable() > 0) {
            flush_events();
          }
        }
      }
    }
    if (lm_meta[LM_EOF] == 0) {
      if (lic::poll_tick(mono_ms()) > 0) {
        flush_events();
      }
      // Non-blocking reap of any detached browser helper (WNOHANG=1)
      c_waitpid(-1, @lm_out(OUT_SPAWN + 32, 4), 1);
    }
  }

  lic::shutdown();
  sys_exit(0);
  return 0;
}
