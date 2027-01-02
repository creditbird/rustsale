module wh_main;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #732: Entry point of `rsale-webhook-worker` (100% pure Rul, 0 Rust, 20/64 regions).
// CLI contract:
//   --version | -V  -> prints "rsale-webhook-worker 0.1.0\n", exits 0
//   --help    | -h  -> prints usage, exits 0
//   --data-dir <abs> (or RSALE_DATA_DIR / RUSTSALE_DATA_DIR)
//   --stdio         (accepted no-op)
// Lockfile: <data-dir>/webhook-worker.lock (O_CLOEXEC|O_NOFOLLOW, 0600, flock LOCK_EX|LOCK_NB).
// Exit codes: 0 ok, 2 missing/invalid --data-dir or usage error, 75 lock contention.

region mem        "wh.mem"         0  u8  4194304  import;
region io         "wh.io"          1  u8  4194304  import;
region aux        "wh.aux"         2  u8  65536    import;
region st         "wh.st"          3  i64 8192     import;
region j_src      "json.src"       4  u8  4194304  import;
region j_tape     "json.tape"      5  i64 4194304  import;
region j_stk      "json.stack"     6  i64 256      import;
region j_out      "json.out"       7  u8  4194304  import;
region sql_h      "sqlitx.handles" 8  i64 64       import;
region sql_s      "sqlitx.sql"     9  u8  1048576  import;
region sql_b      "sqlitx.buf"     10 u8  67108864 import;
region sql_n      "sqlitx.null"    11 u8  16       import;
region tls_slots  "tls.slots"      12 i64 256      import;
region tls_cipher "tls.cipher"     13 u8  1048576  import;
region tls_plain  "tls.plain"      14 u8  1048576  import;
region tls_str    "tls.str"        15 u8  8192     import;
region sha_msg    "sha256.msg"     16 u8  67108864 import;
region sha_key    "sha256.key"     17 u8  65536    import;
region sha_out    "sha256.out"     18 u8  4096     import;
region sha_st     "sha256.state"   19 i64 256      import;

import wh_http::init(0)      @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::init(0)       @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::handle_line(2)@mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::line_too_long(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::poll_fill(0)  @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::poll_handle(1)@mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::tick(0)       @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::next_poll_ms(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_ops::shutdown(0)   @mem,io,aux,st,j_src,j_tape,j_stk,j_out,sql_h,sql_s,sql_b,sql_n,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;

ffi c_getenv  "libc.so.6" "getenv"      (nul)          -> i64;
ffi c_strlen  "libc.so.6" "strlen"      (i)            -> i64;
ffi c_memcpy  "libc.so.6" "memcpy"      (mut, i, i)    -> i64;
ffi c_open    "libc.so.6" "open"        (nul, i, i)    -> i32;
ffi c_close   "libc.so.6" "close"       (i)            -> i32;
ffi c_flock   "libc.so.6" "flock"       (i, i)         -> i32;
ffi c_fchmod  "libc.so.6" "fchmod"      (i, i)         -> i32;
ffi c_umask   "libc.so.6" "umask"       (i)            -> i32;
ffi c_poll    "libc.so.6" "poll"        (mut, i, i)    -> i32;
ffi c_write   "libc.so.6" "write"       (i, ro, i)     -> i64;
ffi c_exit    "libc.so.6" "_exit"       (i)            -> void;
ffi c_prctl   "libc.so.6" "prctl"       (i, i, i, i, i)-> i64;
ffi c_sigmask "libc.so.6" "sigprocmask" (i, ro, i)     -> i32;
ffi c_statx   "libc.so.6" "statx"       (i, nul, i, i, mut) -> i32;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;

data F_DD      str "--data-dir";
data F_EQ_DD   str "--data-dir=";
data F_STDIO   str "--stdio";
data F_VER1    str "--version";
data F_VER2    str "-V";
data F_HELP1   str "--help";
data F_HELP2   str "-h";
data ENV_DD_RS str "RSALE_DATA_DIR";
data ENV_DD_LG str "RUSTSALE_DATA_DIR";
data ENV_POLL  str "RSALE_WEBHOOK_POLL_MS";
data ENV_TMO   str "RSALE_WEBHOOK_TIMEOUT_MS";
data ENV_RET   str "RSALE_WEBHOOK_RETRY_DELAYS_MS";
data ENV_CA    str "RSALE_WEBHOOK_CA_FILE";
data N_LOCK    str "/webhook-worker.lock";
data N_DB      str "/rsale.db";
data N_DB_OLD  str "/rustsale.db";
data N_DB_WAL  str "/rsale.db-wal";
data N_DB_OLD_WAL str "/rustsale.db-wal";
data N_DB_SHM  str "/rsale.db-shm";
data N_DB_OLD_SHM str "/rustsale.db-shm";
data N_AUDIT   str "/audit.jsonl";
data L_VER     str "rsale-webhook-worker 0.1.0\n";
data L_HELP    str "rsale-webhook-worker 0.1.0 (pure Rul outbound webhook sidecar)\nUsage:\n  rsale-webhook-worker --data-dir <abs_path> [--stdio]\n  rsale-webhook-worker --version | --help\n";
data L_BADDIR  str "rsale-webhook-worker: missing or invalid --data-dir\n";
data L_BUSY    str "rsale-webhook-worker: another instance already holds webhook-worker.lock\n";
data L_DBERR   str "rsale-webhook-worker: failed to initialize database\n";

include "wh_layout.wl";

func die(code, coff, clen) {
  m_ap_cd(M_TMP1, coff, clen);
  c_write(2, @mem(M_TMP1, clen), clen);
  c_exit(code);
  return code;
}

func read_env(coff, clen, dst, cap) {
  m_ap_cd(M_TMP3, coff, clen);
  mem[M_TMP3 + clen] = 0;
  let ptr = c_getenv(@mem(M_TMP3, clen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > cap) { return -1; }
  c_memcpy(@aux(AUX_STR, n), ptr, n);
  let i = 0; while (i < n) { mem[dst + i] = aux[AUX_STR + i]; i += 1; }
  mem[dst + n] = 0;
  return n;
}

func parse_u64_mem(off, len) {
  if (len <= 0) { return -1; }
  let v = 0;
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c < 48 || c > 57) { return -1; }
    v = v * 10 + (c - 48);
    if (v > 10000000) { return 10000000; }
    i += 1;
  }
  return v;
}

func parse_retry_delays(off, len) {
  let cnt = 0;
  let i = 0;
  while (i < len && cnt < 3) {
    while (i < len && (mem[off + i] == 32 || mem[off + i] == 44)) { i += 1; }
    if (i >= len) { break; }
    let s = i;
    while (i < len && mem[off + i] != 44 && mem[off + i] != 32) { i += 1; }
    let v = parse_u64_mem(off + s, i - s);
    if (v >= 0) {
      if (v > 60000) { v = 60000; }
      st[ST_RETRY_D0 + cnt] = v;
      cnt += 1;
    }
  }
  st[ST_RETRY_CNT] = cnt;
  return cnt;
}

func has_dotdot(off, len) {
  let i = 0;
  while (i + 1 < len) {
    if (mem[off + i] == 46 && mem[off + i + 1] == 46) {
      let bef = (i == 0 || mem[off + i - 1] == 47 || mem[off + i - 1] == 92);
      let aft = (i + 2 >= len || mem[off + i + 2] == 47 || mem[off + i + 2] == 92);
      if (bef && aft) { return 1; }
    }
    i += 1;
  }
  return 0;
}

func is_abs_path(off, len) {
  if (len >= 1 && mem[off] == 47) { return 1; }
  if (len >= 2 && mem[off] == 92 && mem[off + 1] == 92) { return 1; }
  if (len >= 3) {
    let c0 = mem[off];
    let is_drv = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
    if (is_drv && mem[off + 1] == 58 && (mem[off + 2] == 47 || mem[off + 2] == 92)) { return 1; }
  }
  return 0;
}

func join_dd(dst, dd_len, coff, clen) {
  m_cpy(dst, M_DATA_DIR, dd_len);
  let skip = 0;
  if (dd_len > 0 && clen > 0 && cd[coff] == 47) {
    let last = mem[M_DATA_DIR + dd_len - 1];
    if (last == 47 || last == 92) { skip = 1; }
  }
  m_ap_cd(dst + dd_len, coff + skip, clen - skip);
  let tot = dd_len + clen - skip;
  mem[dst + tot] = 0;
  return tot;
}

func migrate_one(ol, nl) {
  if (c_statx(-100, @mem(M_TMP2, nl + 1), 256, 1, @aux(AUX_STAT, 256)) == 0) { return 0; }
  if (c_statx(-100, @mem(M_TMP1, ol + 1), 256, 1, @aux(AUX_STAT, 256)) != 0) { return 0; }
  let mode = (aux[AUX_STAT + 28] | (aux[AUX_STAT + 29] << 8)) & 61440;
  if (mode != 32768) { return 0; }
  if (c_renameat2(-100, @mem(M_TMP1, ol + 1), -100, @mem(M_TMP2, nl + 1), 1) == 0) { return 1; }
  return 0;
}

func migrate_legacy_db(dd_len) {
  let ol = join_dd(M_TMP1, dd_len, N_DB_OLD.off, N_DB_OLD.len);
  let nl = join_dd(M_TMP2, dd_len, N_DB.off, N_DB.len);
  if (migrate_one(ol, nl) == 1) {
    ol = join_dd(M_TMP1, dd_len, N_DB_OLD_WAL.off, N_DB_OLD_WAL.len);
    nl = join_dd(M_TMP2, dd_len, N_DB_WAL.off, N_DB_WAL.len);
    migrate_one(ol, nl);
    ol = join_dd(M_TMP1, dd_len, N_DB_OLD_SHM.off, N_DB_OLD_SHM.len);
    nl = join_dd(M_TMP2, dd_len, N_DB_SHM.off, N_DB_SHM.len);
    migrate_one(ol, nl);
  }
  return 0;
}

func arg_at(i) {
  let n = sys_argv(i, mem, M_ARGV, 3901);
  if (n < 0 || n > 3900) { return -1; }
  mem[M_ARGV + n] = 0;
  return n;
}

func parse_args_and_env() {
  let argc = sys_argc();
  let dd_len = -1;
  let i = 0;
  while (i < argc) {
    let n = arg_at(i);
    if (n < 0) { die(2, L_BADDIR.off, L_BADDIR.len); }
    if (m_eq_cd(M_ARGV, n, F_VER1.off, F_VER1.len) || m_eq_cd(M_ARGV, n, F_VER2.off, F_VER2.len)) {
      m_ap_cd(M_TMP1, L_VER.off, L_VER.len);
      c_write(1, @mem(M_TMP1, L_VER.len), L_VER.len);
      c_exit(0);
    }
    if (m_eq_cd(M_ARGV, n, F_HELP1.off, F_HELP1.len) || m_eq_cd(M_ARGV, n, F_HELP2.off, F_HELP2.len)) {
      m_ap_cd(M_TMP1, L_HELP.off, L_HELP.len);
      c_write(1, @mem(M_TMP1, L_HELP.len), L_HELP.len);
      c_exit(0);
    }
    if (m_eq_cd(M_ARGV, n, F_STDIO.off, F_STDIO.len)) { i += 1; continue; }
    if (m_eq_cd(M_ARGV, n, F_DD.off, F_DD.len)) {
      i += 1;
      if (i >= argc) { die(2, L_BADDIR.off, L_BADDIR.len); }
      let vl = arg_at(i);
      if (vl <= 0) { die(2, L_BADDIR.off, L_BADDIR.len); }
      m_cpy(M_DATA_DIR, M_ARGV, vl);
      dd_len = vl;
      i += 1;
      continue;
    }
    if (m_pfx_cd(M_ARGV, n, F_EQ_DD.off, F_EQ_DD.len)) {
      let vl = n - F_EQ_DD.len;
      if (vl <= 0) { die(2, L_BADDIR.off, L_BADDIR.len); }
      m_cpy(M_DATA_DIR, M_ARGV + F_EQ_DD.len, vl);
      dd_len = vl;
      i += 1;
      continue;
    }
    die(2, L_BADDIR.off, L_BADDIR.len);
  }

  if (dd_len < 0) { dd_len = read_env(ENV_DD_RS.off, ENV_DD_RS.len, M_DATA_DIR, 3900); }
  if (dd_len < 0) { dd_len = read_env(ENV_DD_LG.off, ENV_DD_LG.len, M_DATA_DIR, 3900); }
  if (dd_len <= 0 || is_abs_path(M_DATA_DIR, dd_len) == 0 || has_dotdot(M_DATA_DIR, dd_len) != 0) {
    die(2, L_BADDIR.off, L_BADDIR.len);
  }
  while (dd_len > 1 && (mem[M_DATA_DIR + dd_len - 1] == 47 || mem[M_DATA_DIR + dd_len - 1] == 92)) {
    if (dd_len == 3 && mem[M_DATA_DIR + 1] == 58) { break; }
    dd_len -= 1;
  }
  mem[M_DATA_DIR + dd_len] = 0;
  st[ST_DD_LEN] = dd_len;

  // Optional poll interval (clamp 50..5000, default 250)
  let pl = read_env(ENV_POLL.off, ENV_POLL.len, M_TMP1, 32);
  if (pl > 0) {
    let pv = parse_u64_mem(M_TMP1, pl);
    if (pv >= 0) {
      if (pv < 50) { pv = 50; }
      if (pv > 5000) { pv = 5000; }
      st[ST_POLL_MS] = pv;
    }
  }
  // Optional HTTP timeout (clamp 200..30000, default 10000)
  let tl = read_env(ENV_TMO.off, ENV_TMO.len, M_TMP1, 32);
  if (tl > 0) {
    let tv = parse_u64_mem(M_TMP1, tl);
    if (tv >= 0) {
      if (tv < 200) { tv = 200; }
      if (tv > 30000) { tv = 30000; }
      st[ST_TIMEOUT_MS] = tv;
    }
  }
  // Optional retry delays CSV (default 2000,8000)
  let rl = read_env(ENV_RET.off, ENV_RET.len, M_TMP1, 64);
  if (rl >= 0) {
    parse_retry_delays(M_TMP1, rl);
  }
  // Optional custom CA file
  let cal = read_env(ENV_CA.off, ENV_CA.len, M_CA_FILE, 3900);
  st[ST_CA_LEN] = (cal > 0) ? cal : 0;

  return dd_len;
}

func is_blank(off, len) {
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c != 32 && c != 9 && c != 13 && c != 10) { return 0; }
    i += 1;
  }
  return 1;
}

func pump_stdin(fill, over) {
  let cap = 256000 - fill;
  if (cap > 65536) { cap = 65536; }
  let n = sys_read(0, mem, M_JSON_REQ + fill, cap);
  if (n <= 0) { return -1; }
  let end = fill + n;
  let start = 0;
  let i = fill;
  while (i < end) {
    if (mem[M_JSON_REQ + i] == 10) {
      if (over != 0) { wh_ops::line_too_long(); over = 0; }
      else {
        let len = i - start;
        if (len > 0 && mem[M_JSON_REQ + start + len - 1] == 13) { len -= 1; }
        if (len >= LINE_MAX) { wh_ops::line_too_long(); }
        else if (len > 0 && is_blank(M_JSON_REQ + start, len) == 0) {
          wh_ops::handle_line(M_JSON_REQ + start, len);
        }
        m_zero(M_JSON_REQ + start, i - start + 1);
      }
      start = i + 1;
    }
    i += 1;
  }
  let rem = end - start;
  if (over != 0) { rem = 0; }
  else if (rem >= LINE_MAX) { over = 1; rem = 0; }
  if (rem > 0 && start > 0) {
    m_cpy(M_JSON_REQ, M_JSON_REQ + start, rem);
    m_zero(M_JSON_REQ + rem, start < rem ? start : rem);
  }
  if (rem == 0 && over != 0) { m_zero(M_JSON_REQ + start, end - start); }
  return (rem << 1) | over;
}

export func main() {
  c_umask(0x3F);             // 0600 files, 0700 dirs
  c_prctl(41, 1, 0, 0, 0);   // PR_SET_THP_DISABLE -> keeps VmRSS < 20 MiB
  wh_http::init();

  // Block SIGPIPE (signal 13 -> bit 12 = 1 << 12 = 4096) so broken pipes never kill worker
  aux_zero(AUX_SIGSET, 128);
  aux_st64le(AUX_SIGSET, 4096);
  c_sigmask(0, @aux(AUX_SIGSET, 128), 0); // SIG_BLOCK = 0

  let dd = parse_args_and_env();

  // Verify --data-dir exists and is a directory (O_RDONLY|O_DIRECTORY|O_CLOEXEC = 0x90000)
  let dfd = c_open(@mem(M_DATA_DIR, dd + 1), 0x90000, 0);
  if (dfd < 0) { die(2, L_BADDIR.off, L_BADDIR.len); }
  c_close(dfd);

  // Acquire exclusive lock: <data_dir>/webhook-worker.lock (O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW = 0xA0042, 0600)
  let ln = join_dd(M_TMP1, dd, N_LOCK.off, N_LOCK.len);
  let lfd = c_open(@mem(M_TMP1, ln + 1), 0xA0042, 0x180);
  if (lfd < 0) { die(2, L_BADDIR.off, L_BADDIR.len); }
  c_fchmod(lfd, 0x180);
  if (c_flock(lfd, 6) != 0) { die(75, L_BUSY.off, L_BUSY.len); } // LOCK_EX|LOCK_NB = 6
  st[ST_LOCK_FD] = lfd;

  migrate_legacy_db(dd);
  st[ST_DB_LEN] = join_dd(M_DB_PATH, dd, N_DB.off, N_DB.len);
  st[ST_AUDIT_LEN] = join_dd(M_AUDIT_PATH, dd, N_AUDIT.off, N_AUDIT.len);

  if (wh_ops::init() != 0) { die(1, L_DBERR.off, L_DBERR.len); }

  let fill = 0;
  let over = 0;
  while (1) {
    // 1. Drain any ready stdin RPC lines immediately (non-blocking poll timeout=0)
    while (1) {
      aux_st32le(AUX_POLL, 0);
      aux_st16le(AUX_POLL + 4, 1); // POLLIN
      aux_st16le(AUX_POLL + 6, 0);
      let sp = c_poll(@aux(AUX_POLL, 8), 1, 0);
      if (sp <= 0) { break; }
      let rev0 = aux_ld16le(AUX_POLL + 6);
      if ((rev0 & 0x19) == 0) { break; }
      let p = pump_stdin(fill, over);
      if (p < 0 || st[ST_EXIT_NOW] != 0) { st[ST_EXIT_NOW] = 1; break; }
      fill = p >> 1;
      over = p & 1;
    }
    if (st[ST_EXIT_NOW] != 0) { break; }

    // 2. Run bounded background tick (DB poll + debounce flush + retry dispatch)
    wh_ops::tick();

    // 3. Wait on stdin + active delivery child result pipes
    aux_st32le(AUX_POLL, 0);
    aux_st16le(AUX_POLL + 4, 1);
    aux_st16le(AUX_POLL + 6, 0);
    let nfds = wh_ops::poll_fill();
    let tmo = wh_ops::next_poll_ms();
    let pr = c_poll(@aux(AUX_POLL, nfds * 8), nfds, tmo);
    if (pr > 0) {
      let rev0 = aux_ld16le(AUX_POLL + 6);
      if ((rev0 & 0x19) != 0) {
        let p = pump_stdin(fill, over);
        if (p < 0 || st[ST_EXIT_NOW] != 0) { st[ST_EXIT_NOW] = 1; break; }
        fill = p >> 1;
        over = p & 1;
      }
      if (nfds > 1) {
        wh_ops::poll_handle(nfds);
      }
    }
  }

  wh_ops::shutdown();
  c_exit(0);
  return 0;
}
