module em_main;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: Entry point of `rsale-email-worker` (100% pure Rul, 0 Rust).
// CLI contract (matches CI gate nsh-v4-core.yml):
//   --version | -V -> prints "rsale-email-worker 0.1.0\n", exits 0
//   --data-dir <abs> (or RSALE_DATA_DIR / RUSTSALE_DATA_DIR)
//   --secret-store <file|env|keyring> (or RSALE_SECRET_STORE / RUSTSALE_SECRET_STORE, default file)
//   --secrets-dir <abs> (or RSALE_SECRETS_DIR / RUSTSALE_SECRETS_DIR, default <data-dir>/secrets)
//   --stdio (accepted no-op)
//   Env: RSALE_EMAIL_CA_FILE (fallback RSALE_SMTP_CA_FILE / RUSTSALE_SMTP_CA_FILE)
// Exit codes: 0 ok, 64 usage/flag error, 74 lock IO error, 75 lock busy, 78 data-dir missing/invalid.

region mem "em.mem" 0 u8 33554432 import;
region io "em.io" 1 u8 50331648 import;
region aux "em.aux" 2 u8 65536 import;
region st "em.st" 3 i64 8192 import;
region j_src "json.src" 4 u8 4194304 import;
region j_tape "json.tape" 5 i64 4194304 import;
region j_stk "json.stack" 6 i64 256 import;
region j_out "json.out" 7 u8 4194304 import;
region b64_in "base64.in" 8 u8 67108864 import;
region b64_out "base64.out" 9 u8 67108864 import;
region tls_slots "tls.slots" 10 i64 256 import;
region tls_cipher "tls.cipher" 11 u8 1048576 import;
region tls_plain "tls.plain" 12 u8 1048576 import;
region tls_str "tls.str" 13 u8 8192 import;
region smtp_cfg "smtp.cfg" 14 u8 65536 import;
region smtp_body "smtp.body" 15 u8 25165824 import;
region smtp_tx "smtp.tx" 16 u8 52428800 import;
region smtp_rx "smtp.rx" 17 u8 65536 import;
region smtp_meta "smtp.meta" 18 i64 128 import;
region sql_h "sqlitx.handles" 19 i64 64 import;
region sql_s "sqlitx.sql" 20 u8 1048576 import;
region sql_b "sqlitx.buf" 21 u8 67108864 import;
region sql_n "sqlitx.null" 22 u8 16 import;
region sv_cfg "sv.cfg" 23 u8 16384 import;
region sv_name "sv.name" 24 u8 256 import;
region sv_val "sv.val" 25 u8 131072 import;
region sv_meta "sv.meta" 26 i64 64 import;
region sha_msg "sha256.msg" 27 u8 67108864 import;
region sha_key "sha256.key" 28 u8 65536 import;
region sha_out "sha256.out" 29 u8 4096 import;
region sha_st "sha256.state" 30 i64 256 import;
region pxy_buf "pxy.buf" 31 u8 32768 import;
region pxy_st "pxy.st" 32 i64 256 import;

import em_vault::init(0) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::configure(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_ops::init(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::handle_line(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::line_too_long(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::poll_fill(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::poll_handle(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::tick(1) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;
import em_ops::shutdown(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,sha_msg,sha_key,sha_out,sha_st,pxy_buf,pxy_st;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_flock "libc.so.6" "flock" (i, i) -> i32;
ffi c_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi c_chmod "libc.so.6" "chmod" (nul, i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_getpid "libc.so.6" "getpid" () -> i32;
ffi c_umask "libc.so.6" "umask" (i) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_exit "libc.so.6" "_exit" (i) -> void;
ffi c_prctl "libc.so.6" "prctl" (i, i, i, i, i) -> i64;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;

data F_DD str "--data-dir";
data F_SS str "--secret-store";
data F_SD str "--secrets-dir";
data F_STDIO str "--stdio";
data F_VER1 str "--version";
data F_VER2 str "-V";
data F_EQ_DD str "--data-dir=";
data F_EQ_SS str "--secret-store=";
data F_EQ_SD str "--secrets-dir=";
data ENV_DD_RS str "RSALE_DATA_DIR";
data ENV_DD str "RUSTSALE_DATA_DIR";
data ENV_SS_RS str "RSALE_SECRET_STORE";
data ENV_SS str "RUSTSALE_SECRET_STORE";
data ENV_SD_RS str "RSALE_SECRETS_DIR";
data ENV_SD str "RUSTSALE_SECRETS_DIR";
data ENV_CA_EM str "RSALE_EMAIL_CA_FILE";
data ENV_CA_SM1 str "RSALE_SMTP_CA_FILE";
data ENV_CA_SM2 str "RUSTSALE_SMTP_CA_FILE";
data V_KEYRING str "keyring";
data V_ENV str "env";
data V_FILE str "file";
data N_LOCKS str "/locks";
data N_LOCK_FILE str "/locks/email-worker.lock";
data N_DB str "/rsale.db";
data N_DB_OLD str "/rustsale.db";
data N_DB_WAL str "/rsale.db-wal";
data N_DB_OLD_WAL str "/rustsale.db-wal";
data N_DB_SHM str "/rsale.db-shm";
data N_DB_OLD_SHM str "/rustsale.db-shm";
data N_SECRETS str "/secrets";
data N_SPOOL str "/attachments-spool";
data N_HTML_SPOOL str "/email-html-spool";
data N_LOGS str "/logs";
data L_VER str "rsale-email-worker 0.1.0\n";
data L_USAGE str "rsale-email-worker: usage: rsale-email-worker --data-dir <abs> [--secret-store file|env|keyring] [--secrets-dir <abs>] [--stdio]\n";
data L_BADDIR str "rsale-email-worker: data directory is not usable\n";
data L_BUSY str "rsale-email-worker: another instance already holds locks/email-worker.lock\n";
data L_IO str "rsale-email-worker: cannot open lockfile\n";

include "em_layout.wl";

func now_ms() { return sys_clock(1) / 1000000; }

func die(code, coff, clen) {
  m_ap_cd(M_TMP1, coff, clen);
  c_write(2, @mem(M_TMP1, clen), clen);
  c_exit(code);
  return code;
}

func read_env_into(coff, clen, dst_off, dst_cap) {
  m_ap_cd(M_TMP3, coff, clen);
  mem[M_TMP3 + clen] = 0;
  let ptr = c_getenv(@mem(M_TMP3, clen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > dst_cap) { return -1; }
  c_memcpy(@aux(AUX_STR, n), ptr, n);
  let i = 0; while (i < n) { mem[dst_off + i] = aux[AUX_STR + i]; i += 1; }
  mem[dst_off + n] = 0;
  return n;
}

func parse_backend(off, len) {
  if (m_eq_cd(off, len, V_KEYRING.off, V_KEYRING.len)) { return 0; }
  if (m_eq_cd(off, len, V_ENV.off, V_ENV.len)) { return 1; }
  if (m_eq_cd(off, len, V_FILE.off, V_FILE.len)) { return 2; }
  return -1;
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

func ensure_subdir(dd_len, coff, clen) {
  let n = join_dd(M_TMP1, dd_len, coff, clen);
  c_mkdir(@mem(M_TMP1, n + 1), 0x1C0);
  c_chmod(@mem(M_TMP1, n + 1), 0x1C0);
  return 0;
}

func arg_at(i) {
  let n = sys_argv(i, mem, M_ARGV, 3901);
  if (n < 0 || n > 3900) { return -1; }
  mem[M_ARGV + n] = 0;
  return n;
}

func parse_args() {
  let argc = sys_argc();
  let dd_len = -1;
  let ss_val = -1;
  let sd_len = -1;
  let i = 0;
  while (i < argc) {
    let n = arg_at(i);
    if (n < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    if (m_eq_cd(M_ARGV, n, F_VER1.off, F_VER1.len) || m_eq_cd(M_ARGV, n, F_VER2.off, F_VER2.len)) {
      m_ap_cd(M_TMP1, L_VER.off, L_VER.len);
      c_write(1, @mem(M_TMP1, L_VER.len), L_VER.len);
      c_exit(0);
    }
    if (m_eq_cd(M_ARGV, n, F_STDIO.off, F_STDIO.len)) { i += 1; continue; }
    let kind = 0; let eq = 0;
    if (m_eq_cd(M_ARGV, n, F_DD.off, F_DD.len)) { kind = 1; }
    else if (m_eq_cd(M_ARGV, n, F_SS.off, F_SS.len)) { kind = 2; }
    else if (m_eq_cd(M_ARGV, n, F_SD.off, F_SD.len)) { kind = 3; }
    else if (m_pfx_cd(M_ARGV, n, F_EQ_DD.off, F_EQ_DD.len)) { kind = 1; eq = F_EQ_DD.len; }
    else if (m_pfx_cd(M_ARGV, n, F_EQ_SS.off, F_EQ_SS.len)) { kind = 2; eq = F_EQ_SS.len; }
    else if (m_pfx_cd(M_ARGV, n, F_EQ_SD.off, F_EQ_SD.len)) { kind = 3; eq = F_EQ_SD.len; }
    if (kind == 0) { die(64, L_USAGE.off, L_USAGE.len); }

    let vo = M_ARGV; let vl = 0;
    if (eq > 0) { vo = M_ARGV + eq; vl = n - eq; }
    else {
      i += 1;
      if (i >= argc) { die(64, L_USAGE.off, L_USAGE.len); }
      vl = arg_at(i);
      if (vl <= 0) { die(64, L_USAGE.off, L_USAGE.len); }
      vo = M_ARGV;
    }
    if (vl <= 0) { die(64, L_USAGE.off, L_USAGE.len); }
    if (kind == 1) { m_cpy(M_DATA_DIR, vo, vl); dd_len = vl; }
    else if (kind == 2) {
      ss_val = parse_backend(vo, vl);
      if (ss_val < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    } else if (kind == 3) { m_cpy(M_SECRETS_DIR, vo, vl); sd_len = vl; }
    i += 1;
  }

  // Env fallbacks
  if (dd_len < 0) { dd_len = read_env_into(ENV_DD_RS.off, ENV_DD_RS.len, M_DATA_DIR, 3900); }
  if (dd_len < 0) { dd_len = read_env_into(ENV_DD.off, ENV_DD.len, M_DATA_DIR, 3900); }
  if (dd_len <= 0 || is_abs_path(M_DATA_DIR, dd_len) == 0) { die(64, L_USAGE.off, L_USAGE.len); }
  while (dd_len > 1 && (mem[M_DATA_DIR + dd_len - 1] == 47 || mem[M_DATA_DIR + dd_len - 1] == 92)) {
    if (dd_len == 3 && mem[M_DATA_DIR + 1] == 58) { break; }
    dd_len -= 1;
  }
  mem[M_DATA_DIR + dd_len] = 0;

  if (ss_val < 0) {
    let sl = read_env_into(ENV_SS_RS.off, ENV_SS_RS.len, M_TMP1, 64);
    if (sl < 0) { sl = read_env_into(ENV_SS.off, ENV_SS.len, M_TMP1, 64); }
    if (sl > 0) {
      ss_val = parse_backend(M_TMP1, sl);
      if (ss_val < 0) { die(64, L_USAGE.off, L_USAGE.len); }
    } else {
      ss_val = 2; // default: file backend (<secrets-dir>, 0700/0600)
    }
  }

  if (sd_len < 0) { sd_len = read_env_into(ENV_SD_RS.off, ENV_SD_RS.len, M_SECRETS_DIR, 3900); }
  if (sd_len < 0) { sd_len = read_env_into(ENV_SD.off, ENV_SD.len, M_SECRETS_DIR, 3900); }
  if (sd_len <= 0) { sd_len = join_dd(M_SECRETS_DIR, dd_len, N_SECRETS.off, N_SECRETS.len); }
  while (sd_len > 1 && (mem[M_SECRETS_DIR + sd_len - 1] == 47 || mem[M_SECRETS_DIR + sd_len - 1] == 92)) {
    if (sd_len == 3 && mem[M_SECRETS_DIR + 1] == 58) { break; }
    sd_len -= 1;
  }
  mem[M_SECRETS_DIR + sd_len] = 0;

  // Optional CA file env for TLS verification (RSALE_EMAIL_CA_FILE -> RSALE_SMTP_CA_FILE -> RUSTSALE_SMTP_CA_FILE)
  let ca_l = read_env_into(ENV_CA_EM.off, ENV_CA_EM.len, M_CA_FILE, 3900);
  if (ca_l < 0) { ca_l = read_env_into(ENV_CA_SM1.off, ENV_CA_SM1.len, M_CA_FILE, 3900); }
  if (ca_l < 0) { ca_l = read_env_into(ENV_CA_SM2.off, ENV_CA_SM2.len, M_CA_FILE, 3900); }
  st[ST_CA_LEN] = ca_l > 0 ? ca_l : 0;

  st[ST_DD_LEN] = dd_len;
  st[ST_SSTORE] = ss_val;
  st[ST_SDIR_LEN] = sd_len;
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
  let cap = 520000 - fill;
  if (cap > 65536) { cap = 65536; }
  let n = sys_read(0, mem, M_JSON_REQ + fill, cap);
  if (n <= 0) { return -1; }
  let end = fill + n;
  let start = 0;
  let i = fill;
  while (i < end) {
    if (mem[M_JSON_REQ + i] == 10) {
      if (over) { em_ops::line_too_long(); over = 0; }
      else {
        let len = i - start;
        if (len > 0 && mem[M_JSON_REQ + start + len - 1] == 13) { len -= 1; }
        if (len >= LINE_MAX) { em_ops::line_too_long(); }
        else if (len > 0 && !is_blank(M_JSON_REQ + start, len)) {
          em_ops::handle_line(M_JSON_REQ + start, len);
        }
        // Wipe handled line immediately (may have contained password in email.save / email.testConnection!)
        m_zero(M_JSON_REQ + start, i - start + 1);
      }
      start = i + 1;
    }
    i += 1;
  }
  let rem = end - start;
  if (over) { rem = 0; }
  else if (rem >= LINE_MAX) { over = 1; rem = 0; }
  if (rem > 0 && start > 0) {
    m_cpy(M_JSON_REQ, M_JSON_REQ + start, rem);
    m_zero(M_JSON_REQ + rem, start < rem ? start : rem);
  }
  if (rem == 0 && over) { m_zero(M_JSON_REQ + start, end - start); }
  return (rem << 1) | over;
}

export func main() {
  c_umask(0x3F);              // 0600 files, 0700 dirs
  c_prctl(41, 1, 0, 0, 0);    // PR_SET_THP_DISABLE=41 -> keeps VmRSS well under 22 MiB
  em_vault::init();

  let dd = parse_args();
  if (has_dotdot(M_DATA_DIR, dd)) { die(78, L_BADDIR.off, L_BADDIR.len); }

  // Verify --data-dir exists and is a directory (O_RDONLY|O_DIRECTORY|O_CLOEXEC = 0x90000)
  let dfd = c_open(@mem(M_DATA_DIR, dd + 1), 0x90000, 0);
  if (dfd < 0) { die(78, L_BADDIR.off, L_BADDIR.len); }
  c_close(dfd);

  st[ST_PID] = c_getpid();
  // Ensure locks/ directory & acquire exclusive single-instance lock: locks/email-worker.lock (0600, O_NOFOLLOW)
  ensure_subdir(dd, N_LOCKS.off, N_LOCKS.len);
  let ln = join_dd(M_TMP1, dd, N_LOCK_FILE.off, N_LOCK_FILE.len);
  let lfd = c_open(@mem(M_TMP1, ln + 1), 0xA0042, 0x180); // O_RDWR|O_CREAT|O_CLOEXEC|O_NOFOLLOW, 0600
  if (lfd < 0) { die(74, L_IO.off, L_IO.len); }
  c_fchmod(lfd, 0x180);
  if (c_flock(lfd, 6) != 0) { die(75, L_BUSY.off, L_BUSY.len); }
  st[ST_LOCK_FD] = lfd;

  ensure_subdir(dd, N_LOGS.off, N_LOGS.len);
  ensure_subdir(dd, N_SPOOL.off, N_SPOOL.len);
  ensure_subdir(dd, N_HTML_SPOOL.off, N_HTML_SPOOL.len);
  if (st[ST_SSTORE] == 2) {
    c_mkdir(@mem(M_SECRETS_DIR, st[ST_SDIR_LEN] + 1), 0x1C0);
    c_chmod(@mem(M_SECRETS_DIR, st[ST_SDIR_LEN] + 1), 0x1C0);
  }
  migrate_legacy_db(dd);
  st[ST_DB_LEN] = join_dd(M_DB_PATH, dd, N_DB.off, N_DB.len);
  st[ST_SPOOL_LEN] = join_dd(M_SPOOL_DIR, dd, N_SPOOL.off, N_SPOOL.len);

  em_vault::configure(st[ST_SSTORE], M_SECRETS_DIR, st[ST_SDIR_LEN]);
  em_ops::init();

  let fill = 0; let over = 0;
  while (1) {
    // 1. RS #591: Drain any ready stdin RPC lines BEFORE running background tick work!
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
      fill = p >> 1; over = p & 1;
    }
    if (st[ST_EXIT_NOW] != 0) { break; }

    // 2. Run one bounded non-blocking tick (OAuth timeout + outbox + at most 1 IMAP chunk)
    let now = now_ms();
    let act = em_ops::tick(now);
    if (st[ST_EXIT_NOW] != 0) { break; }

    // 3. pollfd[0] = stdin (fd 0), pollfd[1..nfds-1] = active IMAP IDLE sockets + OAuth listener
    // When act == 2 (chunked IMAP sync in progress), use 0ms timeout to service stdin immediately & continue seamlessly.
    aux_st32le(AUX_POLL, 0);
    aux_st16le(AUX_POLL + 4, 1); // POLLIN
    aux_st16le(AUX_POLL + 6, 0);
    let nfds = em_ops::poll_fill();
    let tmo = 200;
    if (act == 2) { tmo = 0; }
    else if (act != 0) { tmo = 50; }
    let rc = c_poll(@aux(AUX_POLL, nfds * 8), nfds, tmo);
    if (rc > 0) {
      let rev0 = aux_ld16le(AUX_POLL + 6);
      if ((rev0 & 0x19) != 0) {
        let p = pump_stdin(fill, over);
        if (p < 0 || st[ST_EXIT_NOW] != 0) { break; }
        fill = p >> 1; over = p & 1;
      }
      if (nfds > 1) {
        em_ops::poll_handle(nfds, now_ms());
      }
    }
  }
  em_ops::shutdown();
  c_exit(0);
  return 0;
}
