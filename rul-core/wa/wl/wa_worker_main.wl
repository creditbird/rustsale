module wa_worker;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #385 M4a step (c): entry point of `rsale-wa-worker` (pure Rul, replaces the still-Rust legacy engine).
// Same CLI contract as the engine:   rsale-wa-worker --data-dir <abs path> [--secret-store <v>] [--secrets-dir <dir>]
//   env fallback RUSTSALE_DATA_DIR (flag wins; empty ignored). Exit codes: 0 ok, 64 usage, 74 IO, 75 lock busy, 78 data dir unusable.
//   NDJSON over stdin/stdout (see wa_domain_ops.wl); stdin EOF => clean shutdown (QR attempt cancelled, temp db removed).
region mem "wam.mem" 0 u8 167772160 import;
region io "wam.io" 1 u8 67108864 import;
region aux "wam.aux" 2 u8 4096 import;
region b64_in "base64.in" 3 u8 67108864 import;
region b64_out "base64.out" 4 u8 67108864 import;
region tls_slots "tls.slots" 5 i64 256 import;
region tls_cipher "tls.cipher" 6 u8 1048576 import;
region tls_plain "tls.plain" 7 u8 1048576 import;
region tls_str "tls.str" 8 u8 8192 import;
region ws_rx "ws.rx" 9 u8 67108880 import;
region ws_tx "ws.tx" 10 u8 67108880 import;
region ws_pay "ws.payload" 11 u8 67108864 import;
region ws_meta "ws.meta" 12 i64 16 import;
region sql_h "sqlitx.handles" 13 i64 64 import;
region sql_s "sqlitx.sql" 14 u8 1048576 import;
region sql_b "sqlitx.buf" 15 u8 67108864 import;
region sql_n "sqlitx.null" 16 u8 16 import;
region pxy_buf "pxy.buf" 17 u8 32768 import;
region pxy_st "pxy.st" 18 i64 256 import;

import wa_db_bridge::init(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::set_paths(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::patch_capabilities(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::boot_check_sessions(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_close(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::fs_exists(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;

import wa_domain_ops::init(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import wa_domain_ops::handle_line(2) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import wa_domain_ops::line_too_long(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import wa_domain_ops::tick(1) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import wa_domain_ops::ws_fd(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;
import wa_domain_ops::shutdown(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,sql_h,sql_s,sql_b,sql_n,pxy_buf,pxy_st;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_flock "libc.so.6" "flock" (i, i) -> i32;
ffi c_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi c_chmod "libc.so.6" "chmod" (nul, i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_getpid "libc.so.6" "getpid" () -> i64;
ffi c_prctl "libc.so.6" "prctl" (i, i, i, i, i) -> i64;
ffi c_umask "libc.so.6" "umask" (i) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_opendir "libc.so.6" "opendir" (nul) -> i64;
ffi c_readdir "libc.so.6" "readdir" (i) -> i64;
ffi c_closedir "libc.so.6" "closedir" (i) -> i32;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_kill "libc.so.6" "kill" (i, i) -> i32;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;
// SysExit clamps to 0..=63 (ISA trap codes are 70..76), so the engine-compatible codes 64/74/75/78 need libc _exit.
ffi c_exit "libc.so.6" "_exit" (i) -> i64;

data F_DD str "--data-dir";
data F_SS str "--secret-store";
data F_SD str "--secrets-dir";
data F_ACC str "--account-id";
data F_LO str "--login-only";
data F_ATT str "--attempt-id";
data F_EQ_DD str "--data-dir=";
data F_EQ_SS str "--secret-store=";
data F_EQ_SD str "--secrets-dir=";
data F_EQ_ACC str "--account-id=";
data F_EQ_ATT str "--attempt-id=";
data ENV_RSALE_DD str "RSALE_DATA_DIR";
data ENV_DD str "RUSTSALE_DATA_DIR";
data ENV_ZALO str "RUSTSALE_ZALO_WEBHOOK_URL";
data N_LOCK str "/engine.lock";
data N_LOCKS str "/locks";
data N_LOCK_PFX str "/locks/wa-";
data N_LOCK_SFX str ".lock";
data N_SESS str "/whatsapp-sessions";
data N_LOGS str "/logs";
data N_SPOOL str "/attachments-spool";
data N_ENC_PFX str ".wa-enc-";
data N_ENC_SFX str ".tmp";
data N_DB str "/rsale.db";
data N_DB_OLD str "/rustsale.db";
data N_DB_WAL str "/rsale.db-wal";
data N_DB_OLD_WAL str "/rustsale.db-wal";
data N_DB_SHM str "/rsale.db-shm";
data N_DB_OLD_SHM str "/rustsale.db-shm";
data N_LEGACY str "com.rustsale.crm";
data N_LEGACY_V4 str "com.rustsale.crm.v4";
data N_DOTDOT str "..";
data L_USAGE str "rsale-wa-worker: usage: rsale-wa-worker --data-dir <absolute path> [--secret-store <v>] [--secrets-dir <dir>]\n";
data L_BADDIR str "rsale-wa-worker: data directory is not usable\n";
data L_BUSY str "rsale-wa-worker: another instance already holds engine.lock\n";
data L_IO str "rsale-wa-worker: cannot open engine.lock\n";
data L_BOOT str "rsale-wa-worker: boot step failed (non-fatal)\n";

include "prelude.wl";
include "wa_layout.wl";
include "wa_json.wl";

const A_BUF = 0x00501000;     // argv scratch (4 KiB)
const A_MAX = 3900;

func i32s(v) {
  let x = v & 0xFFFFFFFF;
  if (x >= 0x80000000) { return x - 0x100000000; }
  return x;
}
func now_ms() { return sys_clock(1) / 1000000; }
func elog(d, dn) {
  let i = 0;
  while (i < dn) { mem[L_TMP1 + i] = cd[d + i]; i += 1; }
  c_write(2, @mem(L_TMP1, dn), dn);
  return 0;
}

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

// Check if path at mem[o..o+n) is absolute (POSIX /... or Windows X:\... / X:/... / \\...).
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

// Atomic no-clobber migration of one regular file (old at L_TMP1[0..ol], new at L_TMP2[0..nl]).
// Refuses symlinks (statx AT_SYMLINK_NOFOLLOW + S_IFREG) and never overwrites existing target.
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

// substring search of literal in mem[o..o+n). Returns index or -1.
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

// ---------- argv ----------
// Reads argv[i] into A_BUF; returns length, or -1 when too long.
func arg_at(i) {
  let n = sys_argv(i, mem, A_BUF, A_MAX + 1);
  if (n < 0 || n > A_MAX) { return -1; }
  mem[A_BUF + n] = 0;
  return n;
}

// RS #569: strict positive integer parser (1..9007199254740992, ASCII digits only)
func parse_pos_int(o, n) {
  if (n < 1 || n > 16) { return 0 - 1; }
  let v = 0; let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { return 0 - 1; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  if (v < 1 || v > 9007199254740992) { return 0 - 1; }
  return v;
}

// RS #569: attempt-id validator [A-Za-z0-9._-]{1,64}, no ".."
func valid_att_id(o, n) {
  if (n < 1 || n > 64) { return 0; }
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

// Parses flags. On success the data dir is stored at L_DATA_DIR and its length returned. Exits 64 on usage errors.
func parse_args() {
  let argc = sys_argc();
  let dd = -1;
  let pin_acc = 0;
  let login_only = 0;
  let cli_attlen = 0;
  let i = 0;
  while (i < argc) {
    let n = arg_at(i);
    if (n < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    if (n == F_LO.len && pfx(A_BUF, n, F_LO.off, F_LO.len)) {
      login_only = 1;
      i += 1;
      continue;
    }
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
    let vo = A_BUF; let vl = 0;
    if (eq > 0) {
      vo = A_BUF + eq;
      vl = n - eq;
    } else {
      i += 1;
      if (i >= argc) { die(64, L_USAGE.off, L_USAGE.len); }
      vl = arg_at(i);
      if (vl < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    }
    if (kind == 1) { cpy(L_DATA_DIR, vo, vl); dd = vl; }
    else if (kind == 4) {
      let av = parse_pos_int(vo, vl);
      if (av < 1) { die(64, L_USAGE.off, L_USAGE.len); }
      pin_acc = av;
    } else if (kind == 5) {
      if (!valid_att_id(vo, vl)) { die(64, L_USAGE.off, L_USAGE.len); }
      cpy(L_CLI_ATT, vo, vl);
      cli_attlen = vl;
    }
    i += 1;
  }
  if (login_only != 0 && pin_acc > 0) { die(64, L_USAGE.off, L_USAGE.len); }
  st64le(ST_PIN_ACC, pin_acc);
  st64le(ST_LOGIN_ONLY, login_only);
  st64le(ST_CLI_ATTLEN, cli_attlen);
  st64le(ST_EXIT_NOW, 0);
  if (dd < 0) {
    ap_cd(L_ENV, ENV_RSALE_DD.off, ENV_RSALE_DD.len);
    mem[L_ENV + ENV_RSALE_DD.len] = 0;
    let ptr0 = c_getenv(@mem(L_ENV, ENV_RSALE_DD.len + 1));
    if (ptr0 != 0) {
      let en0 = c_strlen(ptr0);
      if (en0 > 0 && en0 <= A_MAX) { c_memcpy(@mem(L_DATA_DIR, en0), ptr0, en0); dd = en0; }
    }
  }
  if (dd < 0) {
    ap_cd(L_ENV, ENV_DD.off, ENV_DD.len);
    mem[L_ENV + ENV_DD.len] = 0;
    let ptr = c_getenv(@mem(L_ENV, ENV_DD.len + 1));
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

func chk_env_webhook() {
  ap_cd(L_ENV, ENV_ZALO.off, ENV_ZALO.len);
  mem[L_ENV + ENV_ZALO.len] = 0;
  let ptr = c_getenv(@mem(L_ENV, ENV_ZALO.len + 1));
  if (ptr != 0 && c_strlen(ptr) > 0) { die(78, L_BADDIR.off, L_BADDIR.len); }
  return 0;
}

// mkdir -p one level (ignore EEXIST) + chmod 0700.
func ensure_dir(dd, d, dn) {
  let n = join(L_TMP1, dd, d, dn);
  c_mkdir(@mem(L_TMP1, n + 1), 0x1C0);
  c_chmod(@mem(L_TMP1, n + 1), 0x1C0);
  return 0;
}

// RS #727: remove orphan .wa-enc-*.tmp encrypted upload scratch files in <dataDir>/attachments-spool on startup.
// Skips files belonging to another live worker PID (multi-account safety).
func clean_orphan_wa_enc(dd) {
  let dl = join(L_TMP1, dd, N_SPOOL.off, N_SPOOL.len);
  let dp = c_opendir(@mem(L_TMP1, dl + 1));
  if (dp == 0) { return 0; }
  let my_pid = ld64le(ST_PID);
  while (1) {
    let ent = c_readdir(dp);
    if (ent == 0) { break; }
    let nlen = c_strlen(ent + 19);
    if (nlen < N_ENC_PFX.len + N_ENC_SFX.len || nlen > 128) { continue; }
    c_memcpy(@mem(L_TMP2, nlen), ent + 19, nlen);
    mem[L_TMP2 + nlen] = 0;
    if (!pfx(L_TMP2, nlen, N_ENC_PFX.off, N_ENC_PFX.len)) { continue; }
    if (!pfx(L_TMP2 + nlen - N_ENC_SFX.len, N_ENC_SFX.len, N_ENC_SFX.off, N_ENC_SFX.len)) { continue; }
    // Parse <pid> between ".wa-enc-" and "-" if present; skip if another live process owns it.
    let p = N_ENC_PFX.len;
    let fpid = 0; let dg = 0;
    while (p < nlen && mem[L_TMP2 + p] >= 48 && mem[L_TMP2 + p] <= 57 && dg < 10) {
      fpid = fpid * 10 + (mem[L_TMP2 + p] - 48);
      p += 1; dg += 1;
    }
    if (dg > 0 && p < nlen && mem[L_TMP2 + p] == 45 && fpid > 0 && fpid != my_pid) {
      if (i32s(c_kill(fpid, 0)) == 0) { continue; }
    }
    if (dl + 1 + nlen < 4095) {
      mem[L_TMP1 + dl] = 47;
      cpy(L_TMP1 + dl + 1, L_TMP2, nlen);
      mem[L_TMP1 + dl + 1 + nlen] = 0;
      c_unlink(@mem(L_TMP1, dl + 1 + nlen + 1));
      mem[L_TMP1 + dl] = 0;
    }
  }
  c_closedir(dp);
  return 0;
}

// whitespace-only lines are ignored (no reply), like the engine's NDJSON reader.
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
func pump_stdin(fill, over) {
  // returns: new state packed (fill<<1 | over), or -1 on EOF/error
  let cap = REQ_CAP - fill;
  if (cap > 65536) { cap = 65536; }
  let n = sys_read(0, mem, L_REQ + fill, cap);
  if (n <= 0) { return -1; }
  let end = fill + n;
  let start = 0;
  let i = fill;
  while (i < end) {
    if (mem[L_REQ + i] == 10) {
      if (over) { wa_domain_ops::line_too_long(); over = 0; }
      else {
        let len = i - start;
        if (len > 0 && mem[L_REQ + start + len - 1] == 13) { len -= 1; }
        if (len >= 1048576) { wa_domain_ops::line_too_long(); }
        else if (len > 0 && !is_blank(L_REQ + start, len)) { wa_domain_ops::handle_line(L_REQ + start, len); }
      }
      start = i + 1;
    }
    i += 1;
  }
  let rem = end - start;
  if (over) { rem = 0; }
  else if (rem >= 1048576) { over = 1; rem = 0; }
  if (rem > 0 && start > 0) { cpy(L_REQ, L_REQ + start, rem); }
  return (rem << 1) | over;
}

export func main() {
  c_umask(0x3F);   // new files 0600, dirs 0700
  c_prctl(41, 1, 0, 0, 0);   // PR_SET_THP_DISABLE keeps sparse regions off 2 MiB zero huge pages
  if (wa_db_bridge::init() < 0) { return 70; }   // grows wam.mem to WB_END before anything touches it
  st64le(ST_PID, c_getpid());
  let dd = parse_args();
  chk_env_webhook();
  if (find_lit(L_DATA_DIR, dd, N_DOTDOT.off, N_DOTDOT.len) >= 0 && has_dotdot(L_DATA_DIR, dd)) { die(78, L_BADDIR.off, L_BADDIR.len); }
  let lg = find_lit(L_DATA_DIR, dd, N_LEGACY.off, N_LEGACY.len);
  if (lg >= 0 && find_lit(L_DATA_DIR, dd, N_LEGACY_V4.off, N_LEGACY_V4.len) != lg) { die(78, L_BADDIR.off, L_BADDIR.len); }

  // data dir must exist and be a directory (O_RDONLY|O_DIRECTORY|O_CLOEXEC)
  mem[L_DATA_DIR + dd] = 0;
  let dfd = i32s(c_open(@mem(L_DATA_DIR, dd + 1), 0x90000, 0));
  if (dfd < 0) { die(78, L_BADDIR.off, L_BADDIR.len); }
  c_close(dfd);

  // RS #569: lock handling:
  // - --login-only: acquire NO lock (zero impact on running accounts)
  // - --account-id N: <data>/locks/wa-<N>.lock (O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW, 0600)
  // - legacy: <data>/engine.lock (kept for process lifetime)
  let login_only = ld64le(ST_LOGIN_ONLY);
  let pin_acc = ld64le(ST_PIN_ACC);
  if (login_only == 0) {
    if (pin_acc > 0) {
      ensure_dir(dd, N_LOCKS.off, N_LOCKS.len);
      cpy(L_TMP1, L_DATA_DIR, dd);
      let lp = ap_cd(L_TMP1 + dd, N_LOCK_PFX.off, N_LOCK_PFX.len);
      lp = ap_i(lp, pin_acc);
      lp = ap_cd(lp, N_LOCK_SFX.off, N_LOCK_SFX.len);
      mem[lp] = 0;
      let ln = lp - L_TMP1;
      let lfd = i32s(c_open(@mem(L_TMP1, ln + 1), 0xA0042, 0x180));   // O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW, 0600
      if (lfd < 0) { die(74, L_IO.off, L_IO.len); }
      c_fchmod(lfd, 0x180);
      if (i32s(c_flock(lfd, 6)) != 0) { die(75, L_BUSY.off, L_BUSY.len); }
    } else {
      let ln = join(L_TMP1, dd, N_LOCK.off, N_LOCK.len);
      let lfd = i32s(c_open(@mem(L_TMP1, ln + 1), 0x80042, 0x180));   // O_RDWR|O_CREAT|O_CLOEXEC, 0600
      if (lfd < 0) { die(74, L_IO.off, L_IO.len); }
      if (i32s(c_flock(lfd, 6)) != 0) { die(75, L_BUSY.off, L_BUSY.len); }
    }
  }

  // harden + layout
  c_chmod(@mem(L_DATA_DIR, dd + 1), 0x1C0);
  ensure_dir(dd, N_LOGS.off, N_LOGS.len);
  ensure_dir(dd, N_SESS.off, N_SESS.len);
  ensure_dir(dd, N_SPOOL.off, N_SPOOL.len);
  clean_orphan_wa_enc(dd);
  migrate_legacy_db(dd);
  let sd = join(L_SESS_DIR, dd, N_SESS.off, N_SESS.len);
  let dbl = join(L_DB_PATH, dd, N_DB.off, N_DB.len);
  mem[L_DATA_DIR + dd] = 0;

  if (wa_db_bridge::set_paths(dd, sd, dbl, 0) < 0) { die(78, L_BADDIR.off, L_BADDIR.len); }
  wa_domain_ops::init();

  // boot: only when rsale.db already exists and not in --login-only mode
  if (login_only == 0 && wa_db_bridge::fs_exists(L_DB_PATH, dbl)) {
    if (wa_db_bridge::patch_capabilities() < 0) { elog(L_BOOT.off, L_BOOT.len); }
    if (wa_db_bridge::boot_check_sessions() < 0) { elog(L_BOOT.off, L_BOOT.len); }
    wa_db_bridge::db_close();
  }

  let fill = 0; let over = 0; let active = 0;
  while (1) {
    active = wa_domain_ops::tick(now_ms());
    if (ld64le(ST_EXIT_NOW) != 0) { break; }
    st32le(L_POLL, 0); mem[L_POLL + 4] = 1; mem[L_POLL + 5] = 0; mem[L_POLL + 6] = 0; mem[L_POLL + 7] = 0;
    let nfds = 1;
    let wfd = wa_domain_ops::ws_fd();
    if (wfd >= 0) {
      st32le(L_POLL + 8, wfd); mem[L_POLL + 12] = 1; mem[L_POLL + 13] = 0; mem[L_POLL + 14] = 0; mem[L_POLL + 15] = 0;
      nfds = 2;
    }
    let rc = i32s(c_poll(@mem(L_POLL, 16), nfds, active ? 50 : 200));
    if (rc > 0 && (mem[L_POLL + 6] & 0x19) != 0) {
      let st = pump_stdin(fill, over);
      if (st < 0) { break; }
      fill = st >> 1; over = st & 1;
    }
  }
  wa_domain_ops::shutdown();
  wa_db_bridge::db_close();
  c_exit(0);
  return 0;
}
