module sgc;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #562 (Epic #561 P0): Pure-Rul google-maps-profiles/ Auto-GC & terminal profile cleanup.
// Zero-TOCTOU dirfd + O_NOFOLLOW + statx(AT_SYMLINK_NOFOLLOW) + unlinkat.
// Never follows symlinks and never touches jobs in active/paused/blocked states.
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/scraper/scraper_gc.rul`.

region buf    "sgc.buf"   0 u8  262144  export;
region aux    "sgc.aux"   1 u8  8192    export;
region sbuf   "scr.buf"     2 u8  4194304 import;
region sstate "scr.state"   3 i64 512     import;
region sqnull "sqlitx.null" 4 u8  16      import;

// POSIX libc FFI (aligned with net1.rul / scraper_supervisor.rul / sqlite_stmt.rul)
ffi c_open      "libc.so.6" "open"      (nul, i, i)         -> i32;
ffi c_openat    "libc.so.6" "openat"    (i, nul, i, i)      -> i32;
ffi c_close     "libc.so.6" "close"     (i)                 -> i32;
ffi c_statx     "libc.so.6" "statx"     (i, nul, i, i, mut) -> i32;
ffi c_unlinkat  "libc.so.6" "unlinkat"  (i, nul, i)         -> i32;
ffi c_fdopendir "libc.so.6" "fdopendir" (i)                 -> i64;
ffi c_readdir   "libc.so.6" "readdir"   (i)                 -> i64;
ffi c_closedir  "libc.so.6" "closedir"  (i)                 -> i32;
ffi c_strlen    "libc.so.6" "strlen"    (i)                 -> i64;
ffi c_memcpy    "libc.so.6" "memcpy"    (mut, i, i)         -> i64;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;

// SQLite3 FFI (aligned strictly with stdlib/sqlite_stmt.rul!)
ffi sq_open     "libsqlite3.so.0" "sqlite3_open_v2"      (nul, mut, i, ro)      -> i32;
ffi sq_close    "libsqlite3.so.0" "sqlite3_close_v2"     (i)                    -> i32;
ffi sq_busy     "libsqlite3.so.0" "sqlite3_busy_timeout" (i, i)                 -> i32;
ffi sq_exec     "libsqlite3.so.0" "sqlite3_exec"         (i, ro, i, i, mut)     -> i32;
ffi sq_prep     "libsqlite3.so.0" "sqlite3_prepare_v2"   (i, ro, i, mut, mut)   -> i32;
ffi sq_btext    "libsqlite3.so.0" "sqlite3_bind_text"    (i, i, ro, i, i)       -> i32;
ffi sq_step     "libsqlite3.so.0" "sqlite3_step"         (i)                    -> i32;
ffi sq_ctext    "libsqlite3.so.0" "sqlite3_column_text"  (i, i)                 -> i64;
ffi sq_cbytes   "libsqlite3.so.0" "sqlite3_column_bytes" (i, i)                 -> i32;
ffi sq_fin      "libsqlite3.so.0" "sqlite3_finalize"     (i)                    -> i32;

const BUF_TOTAL   = 262144;
const AUX_TOTAL   = 8192;

// State words in buf[0..255]
const ST_INIT     = 0;
const ST_SA_CNT   = 8;
const ST_SA_POS   = 16;
const ST_SA_OVF   = 24;

// Scratch areas in buf
const P_DD        = 4096;    // <dataDir>
const P_DB        = 8192;    // <dataDir>/rsale.db
const P_SQL       = 12288;
const P_BIND      = 16384;
const P_NAME      = 20480;
const P_NAME2     = 24576;
const P_TMP       = 28672;

// Hash set for active job dirs (4096 slots * 8B = 32 KiB, arena 192 KiB)
const SA_TAB      = 32768;   // 0x08000 .. 0x0FFFF
const SA_SLOTS    = 4096;
const SA_MASK     = 4095;
const SA_MAX_CNT  = 3000;
const SA_STR      = 65536;   // 0x10000 .. 0x3FFFF
const SA_STR_CAP  = 196608;

// Aux offsets
const A_STATX     = 0;
const A_DBPTR     = 256;
const A_STMT      = 264;
const A_CPY       = 512;

const O_DIR_NF    = 720896;  // O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
const AT_FDCWD    = -100;
const AT_NOFOLLOW = 256;
const AT_REMOVEDIR = 512;
const STATX_MASK  = 609;
const S_IFMT      = 61440;
const S_IFREG     = 32768;
const S_IFDIR     = 16384;
const SQLITE_OK   = 0;
const SQLITE_ROW  = 100;
const SQLITE_DONE = 101;
const SQLITE_OPEN_RO = 1;

data S_DB_SFX     str "/rsale.db";
data S_DB_OLD     str "/rustsale.db";
data S_DB_WAL     str "/rsale.db-wal";
data S_DB_OLD_WAL str "/rustsale.db-wal";
data S_DB_SHM     str "/rsale.db-shm";
data S_DB_OLD_SHM str "/rustsale.db-shm";
data S_DIR_GMAPS  str "google-maps-profiles";
data S_GMAPS_SEG  str "google-maps-profiles/";
data T_GMAPS      str "google_maps_scrape_jobs";
data S_ST_COMP    str "completed";
data S_ST_FAIL    str "failed";
data S_ST_CANC    str "cancelled";
data S_ST_PART    str "partial";

data Q_TBL_EX     str "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1;";
data Q_ACTIVE     str "SELECT id, COALESCE(profile_dir, '') FROM google_maps_scrape_jobs WHERE status IN ('running','paused','blocked','paused_requires_action','paused_limit_reached');";
data Q_BY_ID      str "SELECT status, COALESCE(profile_dir, '') FROM google_maps_scrape_jobs WHERE id = ?1 LIMIT 1;";
data Q_RO_PRAGMAS str "PRAGMA busy_timeout=5000;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-16000;PRAGMA temp_store=MEMORY;PRAGMA mmap_size=134217728;PRAGMA wal_autocheckpoint=1000;PRAGMA foreign_keys=ON;";

// ---------------- Helpers ----------------

func b_st32(off, v) {
  buf[off] = v & 255; buf[off + 1] = (v >> 8) & 255;
  buf[off + 2] = (v >> 16) & 255; buf[off + 3] = (v >> 24) & 255;
  return 0;
}
func b_st64(off, v) { b_st32(off, v); b_st32(off + 4, v >> 32); return 0; }
func b_ld32(off) { return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24); }
func b_ld64(off) { return b_ld32(off) | (b_ld32(off + 4) << 32); }
func a_ld16(off) { return aux[off] | (aux[off + 1] << 8); }
func a_ld32(off) { return aux[off] | (aux[off + 1] << 8) | (aux[off + 2] << 16) | (aux[off + 3] << 24); }
func a_ld64(off) { return a_ld32(off) | (a_ld32(off + 4) << 32); }

func put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) { buf[dst + i] = cd[soff + i]; i += 1; }
  buf[dst + slen] = 0;
  return slen;
}

func cpy_buf(dst, src, n) {
  let i = 0;
  while (i < n) { buf[dst + i] = buf[src + i]; i += 1; }
  return n;
}

func cpy_from_sbuf(dst, src, n) {
  let i = 0;
  while (i < n) { buf[dst + i] = sbuf[src + i]; i += 1; }
  buf[dst + n] = 0;
  return n;
}

func eq_buf_buf(o1, o2, n) {
  let i = 0;
  while (i < n) { if (buf[o1 + i] != buf[o2 + i]) { return 0; } i += 1; }
  return 1;
}

func eq_buf_cd(off, len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) { if (buf[off + i] != cd[soff + i]) { return 0; } i += 1; }
  return 1;
}

func is_dot_or_dotdot(off, len) {
  if (len == 1 && buf[off] == 46) { return 1; }
  if (len == 2 && buf[off] == 46 && buf[off + 1] == 46) { return 1; }
  return 0;
}

func is_valid_child_name(off, len) {
  if (len <= 0 || len > 255) { return 0; }
  if (is_dot_or_dotdot(off, len) == 1) { return 0; }
  let i = 0;
  while (i < len) {
    let c = buf[off + i];
    if (c == 0 || c == 47 || c == 92) { return 0; }
    i += 1;
  }
  return 1;
}

func find_sub_cd(off, len, soff, slen) {
  if (slen <= 0 || len < slen) { return -1; }
  let lim = len - slen;
  let i = 0;
  while (i <= lim) {
    let j = 0;
    let ok = 1;
    while (j < slen) { if (buf[off + i + j] != cd[soff + j]) { ok = 0; break; } j += 1; }
    if (ok == 1) { return i; }
    i += 1;
  }
  return -1;
}

func extract_gmaps_dir(src, len, dst) {
  // Reject any path containing NUL or ".." segment
  let i = 0;
  while (i < len) {
    if (buf[src + i] == 0) { return 0; }
    if (buf[src + i] == 46 && i + 1 < len && buf[src + i + 1] == 46) {
      let b = (i == 0 || buf[src + i - 1] == 47);
      let a = (i + 2 >= len || buf[src + i + 2] == 47);
      if (b && a) { return 0; }
    }
    i += 1;
  }
  let pos = find_sub_cd(src, len, S_GMAPS_SEG.off, S_GMAPS_SEG.len);
  if (pos < 0) { return 0; }
  let start = pos + S_GMAPS_SEG.len;
  let end = start;
  while (end < len && buf[src + end] != 47 && buf[src + end] != 92) { end += 1; }
  let dlen = end - start;
  if (is_valid_child_name(src + start, dlen) == 0) { return 0; }
  cpy_buf(dst, src + start, dlen);
  buf[dst + dlen] = 0;
  return dlen;
}

// ---------------- Active Set ----------------

func sa_clear() {
  let i = 0;
  while (i < 32768) { buf[SA_TAB + i] = 0; i += 1; }
  b_st64(ST_SA_CNT, 0); b_st64(ST_SA_POS, 0); b_st64(ST_SA_OVF, 0);
  return 0;
}

func fnv1a(off, len) {
  let h = 1469598103934665603;
  let i = 0;
  while (i < len) { h = (h ^ buf[off + i]) * 1099511628211; i += 1; }
  return h;
}

func sa_add(off, len) {
  if (len <= 0 || len > 255) { return 0; }
  let idx = fnv1a(off, len) & SA_MASK;
  let probe = 0;
  while (probe < SA_SLOTS) {
    let entry = b_ld64(SA_TAB + idx * 8);
    if (entry == 0) {
      let cnt = b_ld64(ST_SA_CNT);
      let pos = b_ld64(ST_SA_POS);
      if (cnt >= SA_MAX_CNT || pos + len > SA_STR_CAP) { b_st64(ST_SA_OVF, 1); return -1; }
      cpy_buf(SA_STR + pos, off, len);
      b_st64(SA_TAB + idx * 8, ((pos + 1) << 16) | len);
      b_st64(ST_SA_CNT, cnt + 1);
      b_st64(ST_SA_POS, pos + len);
      return 1;
    }
    let elen = entry & 65535;
    let epos = (entry >> 16) - 1;
    if (elen == len && eq_buf_buf(SA_STR + epos, off, len) == 1) { return 0; }
    idx = (idx + 1) & SA_MASK;
    probe += 1;
  }
  b_st64(ST_SA_OVF, 1);
  return -1;
}

func sa_has(off, len) {
  if (len <= 0 || len > 255) { return 0; }
  let idx = fnv1a(off, len) & SA_MASK;
  let probe = 0;
  while (probe < SA_SLOTS) {
    let entry = b_ld64(SA_TAB + idx * 8);
    if (entry == 0) { return 0; }
    let elen = entry & 65535;
    let epos = (entry >> 16) - 1;
    if (elen == len && eq_buf_buf(SA_STR + epos, off, len) == 1) { return 1; }
    idx = (idx + 1) & SA_MASK;
    probe += 1;
  }
  return 0;
}

// ---------------- SQLite RO helpers ----------------

func join_dd_buf(dst, dd_len, soff, slen) {
  cpy_from_sbuf(dst, 0, dd_len);
  let skip = 0;
  if (dd_len > 0 && slen > 0 && cd[soff] == 47) {
    let last = buf[dst + dd_len - 1];
    if (last == 47 || last == 92) { skip = 1; }
  }
  let i = skip;
  while (i < slen) { buf[dst + dd_len + i - skip] = cd[soff + i]; i += 1; }
  let tot = dd_len + slen - skip;
  buf[dst + tot] = 0;
  return tot;
}

func migrate_one_db(ol, nl) {
  if (c_statx(AT_FDCWD, @buf(P_NAME2, nl + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) == 0) { return 0; }
  if (c_statx(AT_FDCWD, @buf(P_NAME, ol + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) { return 0; }
  if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { return 0; }
  if (c_renameat2(AT_FDCWD, @buf(P_NAME, ol + 1), AT_FDCWD, @buf(P_NAME2, nl + 1), 1) == 0) { return 1; }
  return 0;
}

func migrate_legacy_db(dd_len) {
  let ol = join_dd_buf(P_NAME, dd_len, S_DB_OLD.off, S_DB_OLD.len);
  let nl = join_dd_buf(P_NAME2, dd_len, S_DB_SFX.off, S_DB_SFX.len);
  if (migrate_one_db(ol, nl) == 1) {
    ol = join_dd_buf(P_NAME, dd_len, S_DB_OLD_WAL.off, S_DB_OLD_WAL.len);
    nl = join_dd_buf(P_NAME2, dd_len, S_DB_WAL.off, S_DB_WAL.len);
    migrate_one_db(ol, nl);
    ol = join_dd_buf(P_NAME, dd_len, S_DB_OLD_SHM.off, S_DB_OLD_SHM.len);
    nl = join_dd_buf(P_NAME2, dd_len, S_DB_SHM.off, S_DB_SHM.len);
    migrate_one_db(ol, nl);
  }
  return 0;
}

func db_open_ro(dd_len) {
  migrate_legacy_db(dd_len);
  let dblen = join_dd_buf(P_DB, dd_len, S_DB_SFX.off, S_DB_SFX.len);
  if (c_statx(AT_FDCWD, @buf(P_DB, dblen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
    return 0;
  }
  if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { return 0; }
  let j = 0;
  while (j < 8) { aux[A_DBPTR + j] = 0; j += 1; }
  let rc = sq_open(@buf(P_DB, dblen + 1), @aux(A_DBPTR, 8), SQLITE_OPEN_RO, @null);
  let db = a_ld64(A_DBPTR);
  if (rc != SQLITE_OK || db == 0) {
    if (db != 0) { sq_close(db); }
    return 0;
  }
  sq_busy(db, 5000);
  put_cd(P_SQL, Q_RO_PRAGMAS.off, Q_RO_PRAGMAS.len);
  sq_exec(db, @buf(P_SQL, Q_RO_PRAGMAS.len + 1), 0, 0, @sqnull(0, 0));
  return db;
}

func db_prep(db, soff, slen) {
  put_cd(P_SQL, soff, slen);
  let i = 0;
  while (i < 8) { aux[A_STMT + i] = 0; i += 1; }
  let rc = sq_prep(db, @buf(P_SQL, slen), slen, @aux(A_STMT, 8), @sqnull(0, 0));
  if (rc != SQLITE_OK) { return 0; }
  return a_ld64(A_STMT);
}

func db_col(stmt, col, dst, cap) {
  let n = sq_cbytes(stmt, col);
  if (n <= 0) { return 0; }
  if (n > cap) { n = cap; }
  let ptr = sq_ctext(stmt, col);
  if (ptr == 0) { return 0; }
  c_memcpy(@aux(A_CPY, n), ptr, n);
  let i = 0;
  while (i < n) { buf[dst + i] = aux[A_CPY + i]; i += 1; }
  buf[dst + n] = 0;
  return n;
}

func db_has_gmaps_table(db) {
  let stmt = db_prep(db, Q_TBL_EX.off, Q_TBL_EX.len);
  if (stmt == 0) { return -1; }
  put_cd(P_BIND, T_GMAPS.off, T_GMAPS.len);
  if (sq_btext(stmt, 1, @buf(P_BIND, T_GMAPS.len), T_GMAPS.len, -1) != SQLITE_OK) {
    sq_fin(stmt);
    return -1;
  }
  let sr = sq_step(stmt);
  sq_fin(stmt);
  if (sr == SQLITE_ROW) { return 1; }
  if (sr == SQLITE_DONE) { return 0; }
  return -1;
}

// ---------------- Safe recursive directory removal ----------------

func read_dname(de, dst, cap) {
  let ptr = de + 19;
  let n = c_strlen(ptr);
  if (n <= 0 || n >= cap) { return 0; }
  c_memcpy(@aux(A_CPY, n), ptr, n);
  let i = 0;
  while (i < n) { buf[dst + i] = aux[A_CPY + i]; i += 1; }
  buf[dst + n] = 0;
  return n;
}

func rm_dir_contents(dir_fd, depth) {
  if (depth > 32) { c_close(dir_fd); return -1; }
  let dirp = c_fdopendir(dir_fd);
  if (dirp == 0) { c_close(dir_fd); return -1; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0 || is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(dir_fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    let ftype = a_ld16(A_STATX + 28) & S_IFMT;
    if (ftype == S_IFDIR) {
      let cfd = c_openat(dir_fd, @buf(P_NAME, nlen + 1), O_DIR_NF, 0);
      if (cfd >= 0) {
        rm_dir_contents(cfd, depth + 1);
        let nlen2 = read_dname(de, P_NAME, 1024);
        if (nlen2 > 0) {
          c_unlinkat(dir_fd, @buf(P_NAME, nlen2 + 1), AT_REMOVEDIR);
        }
      }
    } else {
      c_unlinkat(dir_fd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  return 0;
}

func rm_child_dir_safe(pfd, name_off, name_len) {
  if (is_valid_child_name(name_off, name_len) == 0) { return -1; }
  buf[name_off + name_len] = 0;
  if (c_statx(pfd, @buf(name_off, name_len + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
    return 0;
  }
  if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFDIR) { return -1; }
  let cfd = c_openat(pfd, @buf(name_off, name_len + 1), O_DIR_NF, 0);
  if (cfd < 0) { return -1; }
  rm_dir_contents(cfd, 1);
  return c_unlinkat(pfd, @buf(name_off, name_len + 1), AT_REMOVEDIR);
}

// ---------------- Exported Entry Points ----------------

export func init() {
  if (region_len(buf) < BUF_TOTAL) { region_new(buf, BUF_TOTAL); }
  if (region_len(aux) < AUX_TOTAL) { region_new(aux, AUX_TOTAL); }
  b_st64(ST_INIT, 1);
  return 0;
}

// Startup GC: scans <dataDir>/google-maps-profiles/* and removes every directory not owned by an active/paused/blocked job.
export func gc_orphan_profiles() {
  if (b_ld64(ST_INIT) == 0) { init(); }
  let dd_len = sstate[3];
  if (dd_len <= 1 || dd_len > 3800) { return 0; }
  migrate_legacy_db(dd_len);
  cpy_from_sbuf(P_DD, 0, dd_len);

  let dd_fd = c_open(@buf(P_DD, dd_len + 1), O_DIR_NF, 0);
  if (dd_fd < 0) { return 0; }
  put_cd(P_NAME, S_DIR_GMAPS.off, S_DIR_GMAPS.len);
  let pfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_GMAPS.len + 1), O_DIR_NF, 0);
  c_close(dd_fd);
  if (pfd < 0) { return 0; }

  let db = db_open_ro(dd_len);
  if (db == 0) { c_close(pfd); return 0; }

  sa_clear();
  let te = db_has_gmaps_table(db);
  if (te < 0) { sq_close(db); c_close(pfd); return 0; }
  if (te == 1) {
    let stmt = db_prep(db, Q_ACTIVE.off, Q_ACTIVE.len);
    if (stmt == 0) { sq_close(db); c_close(pfd); return 0; }
    let ok = 1;
    while (1) {
      let sr = sq_step(stmt);
      if (sr == SQLITE_DONE) { break; }
      if (sr != SQLITE_ROW) { ok = 0; break; }
      let idl = db_col(stmt, 0, P_TMP, 255);
      if (idl > 0) { sa_add(P_TMP, idl); }
      let pdl = db_col(stmt, 1, P_TMP, 2048);
      if (pdl > 0) {
        let segl = extract_gmaps_dir(P_TMP, pdl, P_NAME2);
        if (segl > 0) { sa_add(P_NAME2, segl); }
      }
    }
    sq_fin(stmt);
    if (ok == 0 || b_ld64(ST_SA_OVF) != 0) {
      sq_close(db);
      c_close(pfd);
      return 0;
    }
  }
  sq_close(db);

  let dirp = c_fdopendir(pfd);
  if (dirp == 0) { c_close(pfd); return 0; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0 || is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (sa_has(P_NAME, nlen) == 1) { continue; }
    if (c_statx(pfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) == S_IFDIR) {
      let cfd = c_openat(pfd, @buf(P_NAME, nlen + 1), O_DIR_NF, 0);
      if (cfd >= 0) {
        rm_dir_contents(cfd, 1);
        let nlen2 = read_dname(de, P_NAME, 1024);
        if (nlen2 > 0) {
          c_unlinkat(pfd, @buf(P_NAME, nlen2 + 1), AT_REMOVEDIR);
        }
      }
    }
  }
  c_closedir(dirp);
  return 0;
}

// Checks if job `sbuf[jid_off..jid_off+jid_len]` is in a terminal status (completed/failed/cancelled/partial);
// if so, immediately deletes its profile directory strictly inside <dataDir>/google-maps-profiles/.
export func cleanup_if_terminal(jid_off, jid_len) {
  if (b_ld64(ST_INIT) == 0) { init(); }
  let dd_len = sstate[3];
  if (dd_len <= 1 || dd_len > 3800 || jid_len <= 0 || jid_len > 255) { return 0; }
  cpy_from_sbuf(P_DD, 0, dd_len);
  cpy_from_sbuf(P_BIND, jid_off, jid_len);

  let db = db_open_ro(dd_len);
  if (db == 0) { return 0; }
  let stmt = db_prep(db, Q_BY_ID.off, Q_BY_ID.len);
  if (stmt == 0) { sq_close(db); return 0; }
  let is_term = 0;
  let dir_len = 0;
  if (sq_btext(stmt, 1, @buf(P_BIND, jid_len), jid_len, -1) == SQLITE_OK) {
    if (sq_step(stmt) == SQLITE_ROW) {
      let stl = db_col(stmt, 0, P_TMP, 64);
      if (eq_buf_cd(P_TMP, stl, S_ST_COMP.off, S_ST_COMP.len) == 1 ||
          eq_buf_cd(P_TMP, stl, S_ST_FAIL.off, S_ST_FAIL.len) == 1 ||
          eq_buf_cd(P_TMP, stl, S_ST_CANC.off, S_ST_CANC.len) == 1 ||
          eq_buf_cd(P_TMP, stl, S_ST_PART.off, S_ST_PART.len) == 1) {
        is_term = 1;
        let pdl = db_col(stmt, 1, P_TMP, 2048);
        if (pdl > 0) {
          dir_len = extract_gmaps_dir(P_TMP, pdl, P_NAME2);
        }
        if (dir_len == 0 && is_valid_child_name(P_BIND, jid_len) == 1) {
          cpy_buf(P_NAME2, P_BIND, jid_len);
          buf[P_NAME2 + jid_len] = 0;
          dir_len = jid_len;
        }
      }
    }
  }
  sq_fin(stmt);
  sq_close(db);

  if (is_term == 0 || dir_len <= 0) { return 0; }

  let dd_fd = c_open(@buf(P_DD, dd_len + 1), O_DIR_NF, 0);
  if (dd_fd < 0) { return 0; }
  put_cd(P_NAME, S_DIR_GMAPS.off, S_DIR_GMAPS.len);
  let pfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_GMAPS.len + 1), O_DIR_NF, 0);
  c_close(dd_fd);
  if (pfd < 0) { return 0; }

  rm_child_dir_safe(pfd, P_NAME2, dir_len);
  c_close(pfd);
  return 1;
}
