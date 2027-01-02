module tgw_main;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #499 M4: entry point of `rsale-tg-worker` (pure Rul Telegram worker, 0 Rust). Same CLI contract as rsale-wa-worker:
//   rsale-tg-worker --data-dir <abs path> [--secret-store <v>] [--secrets-dir <dir>]   (env fallback RUSTSALE_DATA_DIR)
// Exit codes: 0 ok, 64 usage, 74 IO, 75 lock busy, 78 data dir unusable, 70 internal. NDJSON over stdin/stdout (see tgw_ops.wl);
// stdin EOF => clean shutdown (login attempt cancelled, never-authorised session files removed).
region mem "tgm.mem" 0 u8 67108864 import;
region io "tgm.io" 1 u8 67108864 import;
region aux "tgm.aux" 2 u8 4096 import;
region sql_h "sqlitx.handles" 3 i64 64 import;
region sql_s "sqlitx.sql" 4 u8 1048576 import;
region sql_b "sqlitx.buf" 5 u8 67108864 import;
region sql_n "sqlitx.null" 6 u8 16 import;
region pxy_buf "pxy.buf" 7 u8 32768 import;
region pxy_st "pxy.st" 8 i64 256 import;

import tg_crypto::init(0) @mem,io,aux;
import tg_net::net_init(0) @mem,io,aux;
import tgw_ops::init(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::set_paths(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::handle_line(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::line_too_long(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::tick(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::poll_fill(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import tgw_ops::shutdown(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (ro, i, i) -> i32;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_flock "libc.so.6" "flock" (i, i) -> i32;
ffi c_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi c_chmod "libc.so.6" "chmod" (nul, i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_getpid "libc.so.6" "getpid" () -> i32;
ffi c_umask "libc.so.6" "umask" (i) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
// SysExit clamps to 0..=63, so the engine-compatible codes 64/74/75/78 need libc _exit.
ffi c_exit "libc.so.6" "_exit" (i) -> i64;
// RS #454 T3 / RS #499: PR_SET_THP_DISABLE=41 keeps the sparse mem/io regions from being backed by 2 MiB zero huge pages (THP=always).
ffi c_prctl "libc.so.6" "prctl" (i, i, i, i, i) -> i64;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;

data F_DD str "--data-dir";
data F_SS str "--secret-store";
data F_SD str "--secrets-dir";
data F_STDIO str "--stdio";
data F_VER1 str "--version";
data F_VER2 str "-V";
data F_ACC str "--account-id";
data F_LOGIN str "--login-only";
data F_ATT str "--attempt-id";
data F_EQ_DD str "--data-dir=";
data F_EQ_SS str "--secret-store=";
data F_EQ_SD str "--secrets-dir=";
data F_EQ_ACC str "--account-id=";
data F_EQ_ATT str "--attempt-id=";
data ENV_DD_RS str "RSALE_DATA_DIR";
data ENV_DD str "RUSTSALE_DATA_DIR";
data N_LOCK str "/tg-worker.lock";
data N_LOCKS str "/locks";
data N_LOCK_PFX str "/locks/tg-";
data N_LOCK_EXT str ".lock";
data N_SESS str "/telegram-sessions";
data N_DB str "/rsale.db";
data N_DB_OLD str "/rustsale.db";
data N_DB_WAL str "/rsale.db-wal";
data N_DB_OLD_WAL str "/rustsale.db-wal";
data N_DB_SHM str "/rsale.db-shm";
data N_DB_OLD_SHM str "/rustsale.db-shm";
data N_LOGS str "/logs";
data N_SPOOL str "/attachments-spool";
data N_THUMBS str "/thumbs";
data N_LEGACY str "com.rustsale.crm";
data N_LEGACY_V4 str "com.rustsale.crm.v4";
data N_DOTDOT str "..";
data L_VER str "rsale-tg-worker 0.1.0\n";
data L_USAGE str "rsale-tg-worker: usage: rsale-tg-worker --data-dir <absolute path> [--account-id <N> | --login-only] [--attempt-id <id>] [--secret-store <v>] [--secrets-dir <dir>]\n";
data L_BADDIR str "rsale-tg-worker: data directory is not usable\n";
data L_BUSY str "rsale-tg-worker: another instance already holds lockfile\n";
data L_IO str "rsale-tg-worker: cannot open lockfile\n";
data L_INT str "rsale-tg-worker: internal error\n";

include "tgw_prelude.wl";
include "tgw_layout.wl";
include "tgw_json.wl";

const A_BUF = 0x001F0000;     // argv scratch (4 KiB), inside the grown region
const A_MAX = 3900;

func i32s(v) {
  let x = v & 0xFFFFFFFF;
  if (x >= 0x80000000) { return x - 0x100000000; }
  return x;
}
func now_ms() { return sys_clock(1) / 1000000; }

func pfx(o, n, d, dn) {
  if (n < dn) { return 0; }
  let i = 0;
  while (i < dn) { if (mem[o + i] != cd[d + i]) { return 0; } i += 1; }
  return 1;
}
func die(code, d, dn) {
  let i = 0;
  while (i < dn) { mem[L_TMP1 + i] = cd[d + i]; i += 1; }
  c_write(2, @mem(L_TMP1, dn), dn);
  c_exit(code);
  return code;
}
// path + literal suffix -> NUL-terminated at dst; returns total length. Avoids // or \/ when base ends with / or \.
func join(dst, bn, d, dn) {
  cpy(dst, L_DATA_DIR, bn);
  let skip = 0;
  if (bn > 0 && dn > 0 && cd[d] == 47) {
    let last = mem[L_DATA_DIR + bn - 1];
    if (last == 47 || last == 92) { skip = 1; }
  }
  let i = skip;
  while (i < dn) { mem[dst + bn + i - skip] = cd[d + i]; i += 1; }
  let tot = bn + dn - skip;
  mem[dst + tot] = 0;
  return tot;
}
func is_abs_path(o, n) {
  if (n >= 1 && mem[o] == 47) { return 1; }
  if (n >= 2 && mem[o] == 92 && mem[o + 1] == 92) { return 1; }
  if (n >= 3) {
    let c0 = mem[o];
    let is_drv = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
    if (is_drv && mem[o + 1] == 58 && (mem[o + 2] == 47 || mem[o + 2] == 92)) { return 1; }
  }
  return 0;
}
func migrate_one(ol, nl) {
  if (i32s(c_statx(-100, @mem(L_TMP2, nl + 1), 256, 1, @aux(0, 256))) == 0) { return 0; }
  if (i32s(c_statx(-100, @mem(L_TMP1, ol + 1), 256, 1, @aux(0, 256))) != 0) { return 0; }
  let mode = (aux[28] | (aux[29] << 8)) & 61440;
  if (mode != 32768) { return 0; }
  if (i32s(c_renameat2(-100, @mem(L_TMP1, ol + 1), -100, @mem(L_TMP2, nl + 1), 1)) == 0) { return 1; }
  return 0;
}
func migrate_legacy_db(dd) {
  let ol = join(L_TMP1, dd, N_DB_OLD.off, N_DB_OLD.len);
  let nl = join(L_TMP2, dd, N_DB.off, N_DB.len);
  if (migrate_one(ol, nl) == 1) {
    ol = join(L_TMP1, dd, N_DB_OLD_WAL.off, N_DB_OLD_WAL.len);
    nl = join(L_TMP2, dd, N_DB_WAL.off, N_DB_WAL.len);
    migrate_one(ol, nl);
    ol = join(L_TMP1, dd, N_DB_OLD_SHM.off, N_DB_OLD_SHM.len);
    nl = join(L_TMP2, dd, N_DB_SHM.off, N_DB_SHM.len);
    migrate_one(ol, nl);
  }
  return 0;
}
func find_lit(o, n, d, dn) {
  let i = 0;
  while (i + dn <= n) {
    let j = 0; let ok = 1;
    while (j < dn) { if (mem[o + i + j] != cd[d + j]) { ok = 0; break; } j += 1; }
    if (ok) { return i; }
    i += 1;
  }
  return -1;
}
// ".." as a whole path component (handles both / and \).
func has_dotdot(o, n) {
  let i = 0;
  while (i + 1 < n) {
    if (mem[o + i] == 46 && mem[o + i + 1] == 46) {
      let before = i == 0 || mem[o + i - 1] == 47 || mem[o + i - 1] == 92;
      let after = i + 2 >= n || mem[o + i + 2] == 47 || mem[o + i + 2] == 92;
      if (before && after) { return 1; }
    }
    i += 1;
  }
  return 0;
}

// Strict positive decimal integer (> 0, <= 15 digits); returns value or -1.
func parse_pos_int(o, n) {
  if (n <= 0 || n > 15) { return -1; }
  let v = 0; let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { return -1; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  if (v <= 0) { return -1; }
  return v;
}
// Safe attempt id: [A-Za-z0-9._-]{1,64}, no "..".
func valid_attempt_id(o, n) {
  if (n <= 0 || n > 64) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    let ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 46 || c == 95 || c == 45;
    if (!ok) { return 0; }
    if (c == 46 && i + 1 < n && mem[o + i + 1] == 46) { return 0; }
    i += 1;
  }
  return 1;
}
// ---------- argv ----------
func arg_at(i) {
  let n = sys_argv(i, mem, A_BUF, A_MAX + 1);
  if (n < 0 || n > A_MAX) { return -1; }
  mem[A_BUF + n] = 0;
  return n;
}
// On success the data dir is stored at L_DATA_DIR and its length returned. Exits 64 on usage errors.
func parse_args() {
  zero(ST_PIN_ACC, 256);
  let argc = sys_argc();
  let dd = -1;
  let i = 0;
  while (i < argc) {
    let n = arg_at(i);
    if (n < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    if ((n == F_VER1.len && pfx(A_BUF, n, F_VER1.off, F_VER1.len)) || (n == F_VER2.len && pfx(A_BUF, n, F_VER2.off, F_VER2.len))) {
      let j = 0;
      while (j < L_VER.len) { mem[L_TMP1 + j] = cd[L_VER.off + j]; j += 1; }
      c_write(1, @mem(L_TMP1, L_VER.len), L_VER.len);
      c_exit(0);
    }
    if (n == F_STDIO.len && pfx(A_BUF, n, F_STDIO.off, F_STDIO.len)) { i += 1; continue; }
    if (n == F_LOGIN.len && pfx(A_BUF, n, F_LOGIN.off, F_LOGIN.len)) { st64le(ST_LOGIN_ONLY, 1); i += 1; continue; }
    let kind = 0; let eq = 0;
    if (n == F_DD.len && pfx(A_BUF, n, F_DD.off, F_DD.len)) { kind = 1; }
    else if (n == F_SS.len && pfx(A_BUF, n, F_SS.off, F_SS.len)) { kind = 2; }
    else if (n == F_SD.len && pfx(A_BUF, n, F_SD.off, F_SD.len)) { kind = 3; }
    else if (n == F_ACC.len && pfx(A_BUF, n, F_ACC.off, F_ACC.len)) { kind = 4; }
    else if (n == F_ATT.len && pfx(A_BUF, n, F_ATT.off, F_ATT.len)) { kind = 5; }
    else if (pfx(A_BUF, n, F_EQ_DD.off, F_EQ_DD.len)) { kind = 1; eq = F_EQ_DD.len; }
    else if (pfx(A_BUF, n, F_EQ_SS.off, F_EQ_SS.len)) { kind = 2; eq = F_EQ_SS.len; }
    else if (pfx(A_BUF, n, F_EQ_SD.off, F_EQ_SD.len)) { kind = 3; eq = F_EQ_SD.len; }
    else if (pfx(A_BUF, n, F_EQ_ACC.off, F_EQ_ACC.len)) { kind = 4; eq = F_EQ_ACC.len; }
    else if (pfx(A_BUF, n, F_EQ_ATT.off, F_EQ_ATT.len)) { kind = 5; eq = F_EQ_ATT.len; }
    if (kind == 0) { die(64, L_USAGE.off, L_USAGE.len); }
    let vl = 0; let vo = A_BUF;
    if (eq > 0) {
      vl = n - eq;
      vo = A_BUF + eq;
    } else {
      i += 1;
      if (i >= argc) { die(64, L_USAGE.off, L_USAGE.len); }
      vl = arg_at(i);
      if (vl < 0) { die(64, L_USAGE.off, L_USAGE.len); }
      vo = A_BUF;
    }
    if (kind == 1) { cpy(L_DATA_DIR, vo, vl); dd = vl; }
    else if (kind == 4) {
      let acc = parse_pos_int(vo, vl);
      if (acc <= 0) { die(64, L_USAGE.off, L_USAGE.len); }
      st64le(ST_PIN_ACC, acc);
    } else if (kind == 5) {
      if (!valid_attempt_id(vo, vl)) { die(64, L_USAGE.off, L_USAGE.len); }
      cpy(L_CLI_ATT, vo, vl);
      mem[L_CLI_ATT + vl] = 0;
      st64le(ST_CLI_ATTLEN, vl);
    }
    i += 1;
  }
  if (ld64le(ST_PIN_ACC) > 0 && ld64le(ST_LOGIN_ONLY) != 0) { die(64, L_USAGE.off, L_USAGE.len); }
  if (dd < 0) {
    ap_cd(L_ENV, ENV_DD_RS.off, ENV_DD_RS.len);
    mem[L_ENV + ENV_DD_RS.len] = 0;
    let ptr = c_getenv(@mem(L_ENV, ENV_DD_RS.len + 1));
    if (ptr == 0) {
      ap_cd(L_ENV, ENV_DD.off, ENV_DD.len);
      mem[L_ENV + ENV_DD.len] = 0;
      ptr = c_getenv(@mem(L_ENV, ENV_DD.len + 1));
    }
    if (ptr != 0) {
      let en = c_strlen(ptr);
      if (en > 0 && en <= A_MAX) { c_memcpy(@mem(L_DATA_DIR, en), ptr, en); dd = en; }
    }
  }
  if (dd <= 0) { die(64, L_USAGE.off, L_USAGE.len); }
  if (!is_abs_path(L_DATA_DIR, dd)) { die(64, L_USAGE.off, L_USAGE.len); }
  while (dd > 1 && (mem[L_DATA_DIR + dd - 1] == 47 || mem[L_DATA_DIR + dd - 1] == 92)) {
    if (dd == 3 && mem[L_DATA_DIR + 1] == 58) { break; }
    dd -= 1;
  }
  return dd;
}
// mkdir one level (ignore EEXIST) + chmod 0700.
func ensure_dir(dd, d, dn) {
  let n = join(L_TMP1, dd, d, dn);
  c_mkdir(@mem(L_TMP1, n + 1), 0x1C0);
  c_chmod(@mem(L_TMP1, n + 1), 0x1C0);
  return 0;
}
func is_blank(o, n) {
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c != 32 && c != 9 && c != 13 && c != 10) { return 0; }
    i += 1;
  }
  return 1;
}

// ---------- main loop ----------
// returns: new state packed (fill<<1 | over), or -1 on EOF/error
func pump_stdin(fill, over) {
  let cap = REQ_CAP - fill;
  if (cap > 65536) { cap = 65536; }
  let n = sys_read(0, mem, L_REQ + fill, cap);
  if (n <= 0) { return -1; }
  let end = fill + n;
  let start = 0;
  let i = fill;
  while (i < end) {
    if (mem[L_REQ + i] == 10) {
      if (over) { tgw_ops::line_too_long(); over = 0; }
      else {
        let len = i - start;
        if (len > 0 && mem[L_REQ + start + len - 1] == 13) { len -= 1; }
        if (len >= LINE_MAX) { tgw_ops::line_too_long(); }
        else if (len > 0 && !is_blank(L_REQ + start, len)) { tgw_ops::handle_line(L_REQ + start, len); }
        // lines never stay in the buffer after handling (a 2FA password was already overwritten by its op)
        zero(L_REQ + start, i - start);
      }
      start = i + 1;
    }
    i += 1;
  }
  let rem = end - start;
  if (over) { rem = 0; }
  else if (rem >= LINE_MAX) { over = 1; rem = 0; }
  if (rem > 0 && start > 0) { cpy(L_REQ, L_REQ + start, rem); zero(L_REQ + rem, start < rem ? start : rem); }
  if (rem == 0 && over) { zero(L_REQ + start, end - start); }
  return (rem << 1) | over;
}

export func main() {
  c_umask(0x3F);   // new files 0600, dirs 0700
  c_prctl(41, 1, 0, 0, 0);
  tg_crypto::init();
  tg_net::net_init();
  if (ensure_mem(0x220000) < 0) { die(70, L_INT.off, L_INT.len); }
  let dd = parse_args();
  if (find_lit(L_DATA_DIR, dd, N_DOTDOT.off, N_DOTDOT.len) >= 0 && has_dotdot(L_DATA_DIR, dd)) { die(78, L_BADDIR.off, L_BADDIR.len); }
  let lg = find_lit(L_DATA_DIR, dd, N_LEGACY.off, N_LEGACY.len);
  if (lg >= 0 && find_lit(L_DATA_DIR, dd, N_LEGACY_V4.off, N_LEGACY_V4.len) != lg) { die(78, L_BADDIR.off, L_BADDIR.len); }

  // data dir must exist and be a directory (O_RDONLY|O_DIRECTORY|O_CLOEXEC)
  mem[L_DATA_DIR + dd] = 0;
  let dfd = i32s(c_open(@mem(L_DATA_DIR, dd + 1), 0x90000, 0));
  if (dfd < 0) { die(78, L_BADDIR.off, L_BADDIR.len); }
  c_close(dfd);

  st64le(ST_PID, i32s(c_getpid()));
  st64le(ST_DDLEN, dd);
  let pin = ld64le(ST_PIN_ACC);
  let lo = ld64le(ST_LOGIN_ONLY);
  // RS #569 lock isolation: --login-only acquires NO lock; --account-id N locks <data>/locks/tg-<N>.lock; legacy locks <data>/tg-worker.lock.
  if (lo == 0) {
    let ln = 0;
    if (pin > 0) {
      ensure_dir(dd, N_LOCKS.off, N_LOCKS.len);
      cpy(L_TMP1, L_DATA_DIR, dd);
      let lp = ap_cd(L_TMP1 + dd, N_LOCK_PFX.off, N_LOCK_PFX.len);
      lp = ap_i(lp, pin);
      lp = ap_cd(lp, N_LOCK_EXT.off, N_LOCK_EXT.len);
      mem[lp] = 0;
      ln = lp - L_TMP1;
    } else {
      ln = join(L_TMP1, dd, N_LOCK.off, N_LOCK.len);
    }
    let lfd = i32s(c_open(@mem(L_TMP1, ln + 1), 0xA0042, 0x180));   // O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW, 0600
    if (lfd < 0) { die(74, L_IO.off, L_IO.len); }
    c_fchmod(lfd, 0x180);
    if (i32s(c_flock(lfd, 6)) != 0) { die(75, L_BUSY.off, L_BUSY.len); }
  }

  // harden + layout
  c_chmod(@mem(L_DATA_DIR, dd + 1), 0x1C0);
  ensure_dir(dd, N_LOGS.off, N_LOGS.len);
  ensure_dir(dd, N_SESS.off, N_SESS.len);
  ensure_dir(dd, N_SPOOL.off, N_SPOOL.len);
  ensure_dir(dd, N_THUMBS.off, N_THUMBS.len);
  migrate_legacy_db(dd);
  let sd_len = join(L_SESS_DIR, dd, N_SESS.off, N_SESS.len);
  let md_len = join(L_MEDIA_DIR, dd, N_SPOOL.off, N_SPOOL.len);
  mem[L_DATA_DIR + dd] = 0;
  tgw_ops::init();
  tgw_ops::set_paths(sd_len, md_len, join(L_DB_PATH, dd, N_DB.off, N_DB.len));

  let fill = 0; let over = 0; let active = 0;
  while (1) {
    active = tgw_ops::tick(now_ms());
    if (ld64le(ST_EXIT_NOW) != 0) { break; }
    st32le(L_POLL, 0); mem[L_POLL + 4] = 1; mem[L_POLL + 5] = 0; mem[L_POLL + 6] = 0; mem[L_POLL + 7] = 0;
    let nfds = tgw_ops::poll_fill(L_POLL);
    let tmo = active == 2 ? 10 : (active ? 50 : 200);
    let rc = i32s(c_poll(@mem(L_POLL, 64), nfds, tmo));
    if (rc > 0 && (mem[L_POLL + 6] & 0x19) != 0) {
      let st = pump_stdin(fill, over);
      if (st < 0 || ld64le(ST_EXIT_NOW) != 0) { break; }
      fill = st >> 1; over = st & 1;
    }
  }
  tgw_ops::shutdown();
  c_exit(0);
  return 0;
}
