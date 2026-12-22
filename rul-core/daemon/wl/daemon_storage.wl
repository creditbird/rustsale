module dstore;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #562 (Epic #561 P0): Pure-Rul storage GC, orphan cleanup, LRU media cap,
// scraper profile orphan GC, tg_thumb_* migration to thumbs/, and secondary cache TTL.
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/daemon/daemon_storage.rul`.

region meta  "dch.meta"    0 i64 128     import;
region paths "dch.paths"   1 u8  45056   import;
region buf   "dstore.buf"  2 u8  4194304 export;
region aux   "dstore.aux"  3 u8  16384   export;

// POSIX libc FFI (all arity <= 6, zero-TOCTOU dirfd + O_NOFOLLOW)
ffi c_open      "libc.so.6" "open"      (nul, i, i)          -> i32;
ffi c_openat    "libc.so.6" "openat"    (i, nul, i, i)       -> i32;
ffi c_close     "libc.so.6" "close"     (i)                  -> i32;
ffi c_statx     "libc.so.6" "statx"     (i, nul, i, i, mut)  -> i32;
ffi c_unlinkat  "libc.so.6" "unlinkat"  (i, nul, i)          -> i32;
ffi c_renameat  "libc.so.6" "renameat"  (i, nul, i, nul)     -> i32;
ffi c_mkdirat   "libc.so.6" "mkdirat"   (i, nul, i)          -> i32;
ffi c_fdopendir "libc.so.6" "fdopendir" (i)                  -> i64;
ffi c_readdir   "libc.so.6" "readdir"   (i)                  -> i64;
ffi c_closedir  "libc.so.6" "closedir"  (i)                  -> i32;
ffi c_getenv    "libc.so.6" "getenv"    (nul)                -> i64;
ffi c_strlen    "libc.so.6" "strlen"    (i)                  -> i64;
ffi c_memcpy    "libc.so.6" "memcpy"    (mut, i, i)          -> i64;
ffi c_time      "libc.so.6" "time"      (i)                  -> i64;
ffi c_statvfs   "libc.so.6" "statvfs"   (nul, mut)           -> i32;

// SQLite3 FFI (already linked into rsale-daemon via daemon_children.rul / campaign_sched.rul)
ffi sq_open     "libsqlite3.so.0" "sqlite3_open_v2"      (nul, mut, i, i)       -> i32;
ffi sq_close    "libsqlite3.so.0" "sqlite3_close_v2"     (i)                    -> i32;
ffi sq_busy     "libsqlite3.so.0" "sqlite3_busy_timeout" (i, i)                 -> i32;
ffi sq_exec     "libsqlite3.so.0" "sqlite3_exec"         (i, nul, i, i, i)      -> i32;
ffi sq_prep     "libsqlite3.so.0" "sqlite3_prepare_v2"   (i, ro, i, mut, i)     -> i32;
ffi sq_btext    "libsqlite3.so.0" "sqlite3_bind_text"    (i, i, ro, i, i)       -> i32;
ffi sq_bi64     "libsqlite3.so.0" "sqlite3_bind_int64"   (i, i, i)              -> i32;
ffi sq_step     "libsqlite3.so.0" "sqlite3_step"         (i)                    -> i32;
ffi sq_ctext    "libsqlite3.so.0" "sqlite3_column_text"  (i, i)                 -> i64;
ffi sq_cbytes   "libsqlite3.so.0" "sqlite3_column_bytes" (i, i)                 -> i32;
ffi sq_ci64     "libsqlite3.so.0" "sqlite3_column_int64" (i, i)                 -> i64;
ffi sq_changes  "libsqlite3.so.0" "sqlite3_changes"      (i)                    -> i32;
ffi sq_fin      "libsqlite3.so.0" "sqlite3_finalize"     (i)                    -> i32;

// ---------------- Memory Layout of dstore.buf (4 MiB) ----------------
const BUF_TOTAL      = 4194304;
const AUX_TOTAL      = 16384;

// State words in buf[0..4095] (8-byte aligned)
const ST_INIT        = 0;
const ST_LAST_GC     = 8;
const ST_INTERVAL    = 16;
const ST_INFLIGHT    = 24;
const ST_OC_TTL      = 32;
const ST_EXP_TTL     = 40;
const ST_BAK_TTL     = 48;
const ST_LOG_TTL     = 56;
const ST_TH_MAX      = 64;
const ST_DISABLED    = 72;
const ST_DB          = 80;
const ST_DD_LEN      = 88;
const ST_SA_CNT      = 96;
const ST_SA_POS      = 104;
const ST_SA_OVF      = 112;
const ST_SB_CNT      = 120;
const ST_SB_POS      = 128;
const ST_SB_OVF      = 136;
const ST_FL_CNT      = 144;
const ST_FL_POS      = 152;
const ST_FL_BYTES    = 160;
const ST_FL_TOTAL    = 168;
const ST_NOW         = 176;
const ST_LAST_MAINT  = 184;
const ST_MAINT_INT   = 192;
const ST_DLT_HOURS   = 200;
const ST_DLT_ROWS    = 208;
const ST_DLT_GUARD   = 216;
const ST_RAW_DAYS    = 224;
const ST_MAINT_DIS   = 232;
const ST_DB_SIZE     = 240;

// Scratch buffers in buf
const P_DB           = 4096;    // 4 KiB: <dataDir>/rustsale.db
const P_DD           = 8192;    // 4 KiB: <dataDir> NUL-terminated
const P_SQL          = 12288;   // 4 KiB: SQL text
const P_BIND1        = 16384;   // 4 KiB: bind param 1
const P_BIND2        = 20480;   // 4 KiB: bind param 2
const P_BIND3        = 24576;   // 4 KiB: bind param 3
const P_NAME         = 28672;   // 4 KiB: dirent name / path scratch
const P_NAME2        = 32768;   // 4 KiB: secondary name scratch
const P_ENV          = 36864;   // 4 KiB: env name scratch
const P_TMP          = 40960;   // 4 KiB: general text scratch

// Hash Set A (32768 slots * 8B = 256 KiB, arena 1 MiB)
const SA_TAB         = 65536;    // 0x010000 .. 0x04FFFF
const SA_SLOTS       = 32768;
const SA_MASK        = 32767;
const SA_MAX_CNT     = 24000;
const SA_STR         = 327680;   // 0x050000 .. 0x14FFFF
const SA_STR_CAP     = 1048576;

// Hash Set B (32768 slots * 8B = 256 KiB, arena 1 MiB)
const SB_TAB         = 1376256;  // 0x150000 .. 0x18FFFF
const SB_SLOTS       = 32768;
const SB_MASK        = 32767;
const SB_MAX_CNT     = 24000;
const SB_STR         = 1638400;  // 0x190000 .. 0x28FFFF
const SB_STR_CAP     = 1048576;

// File List for LRU sorting (16384 entries * 32B = 512 KiB, name arena 960 KiB)
const FL_TAB         = 2686976;  // 0x290000 .. 0x30FFFF
const FL_MAX_CNT     = 16384;
const FL_STR         = 3211264;  // 0x310000 .. 0x3FFFFF
const FL_STR_CAP     = 983040;

// Aux scratch offsets (in aux 16 KiB)
const A_STATX        = 0;        // 256 B struct statx
const A_DBPTR        = 256;      // 8 B sqlite3*
const A_STMT         = 264;      // 8 B sqlite3_stmt*
const A_STATVFS      = 288;      // 128 B struct statvfs (sizeof=112 on Linux)
const A_CPY          = 512;      // 8 KiB copy scratch for memcpy from C pointers

// Linux x86_64/aarch64 constants (verified on host)
const O_DIR_NF       = 720896;   // O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC (0xB0000)
const AT_FDCWD       = -100;
const AT_NOFOLLOW    = 256;      // 0x100
const AT_REMOVEDIR   = 512;      // 0x200
const STATX_MASK     = 609;      // STATX_TYPE | STATX_SIZE | STATX_ATIME | STATX_MTIME (0x261)
const S_IFMT         = 61440;    // 0xF000
const S_IFREG        = 32768;    // 0x8000
const S_IFDIR        = 16384;    // 0x4000
const S_IFLNK        = 40960;    // 0xA000
const SQLITE_OK      = 0;
const SQLITE_ROW     = 100;
const SQLITE_DONE    = 101;
const SQLITE_OPEN_RW = 2;
const DEFAULT_MEDIA_CAP = 1073741824; // 1 GiB
const THUMBS_MAX_BYTES  = 33554432;   // 32 MiB

// ---------------- String Constants ----------------
data S_DB_SFX       str "/rustsale.db";
data S_DIR_GMAPS    str "google-maps-profiles";
data S_DIR_SPOOL    str "attachments-spool";
data S_DIR_THUMBS   str "thumbs";
data S_DIR_OC       str "open-cache";
data S_DIR_EXPORTS  str "exports";
data S_DIR_LOGS     str "logs";
data S_SPOOL_PFX    str "attachments-spool/";
data S_GMAPS_SEG    str "google-maps-profiles/";
data S_TG_TH_PFX    str "tg_thumb_";
data S_PRE_MID      str ".pre-";
data S_BAK_SFX      str ".bak";
data S_JSONL_DOT    str ".jsonl.";

// Env var names (RSALE_* primary, RUSTSALE_* compat fallback)
data E_RS_INFLIGHT  str "RSALE_GC_INFLIGHT_SEC";
data E_RU_INFLIGHT  str "RUSTSALE_GC_INFLIGHT_SEC";
data E_RS_INTERVAL  str "RSALE_GC_INTERVAL_SEC";
data E_RU_INTERVAL  str "RUSTSALE_GC_INTERVAL_SEC";
data E_RS_OC_TTL    str "RSALE_GC_OPEN_CACHE_TTL_SEC";
data E_RU_OC_TTL    str "RUSTSALE_GC_OPEN_CACHE_TTL_SEC";
data E_RS_EXP_TTL   str "RSALE_GC_EXPORTS_TTL_SEC";
data E_RU_EXP_TTL   str "RUSTSALE_GC_EXPORTS_TTL_SEC";
data E_RS_BAK_TTL   str "RSALE_GC_PREBAK_TTL_SEC";
data E_RU_BAK_TTL   str "RUSTSALE_GC_PREBAK_TTL_SEC";
data E_RS_LOG_TTL   str "RSALE_GC_LOGS_TTL_SEC";
data E_RU_LOG_TTL   str "RUSTSALE_GC_LOGS_TTL_SEC";
data E_RS_TH_MAX    str "RSALE_GC_THUMBS_MAX_FILES";
data E_RU_TH_MAX    str "RUSTSALE_GC_THUMBS_MAX_FILES";
data E_RS_DISABLED  str "RSALE_GC_DISABLED";
data E_RU_DISABLED  str "RUSTSALE_GC_DISABLED";
data E_RS_MAINT_INT str "RSALE_MAINT_INTERVAL_SEC";
data E_RU_MAINT_INT str "RUSTSALE_MAINT_INTERVAL_SEC";
data E_RS_MAINT_DIS str "RSALE_MAINT_DISABLED";
data E_RU_MAINT_DIS str "RUSTSALE_MAINT_DISABLED";
data E_RS_DLT_HOURS str "RSALE_DELTAS_KEEP_HOURS";
data E_RU_DLT_HOURS str "RUSTSALE_DELTAS_KEEP_HOURS";
data E_RS_DLT_ROWS  str "RSALE_DELTAS_KEEP_ROWS";
data E_RU_DLT_ROWS  str "RUSTSALE_DELTAS_KEEP_ROWS";
data E_RS_DLT_GUARD str "RSALE_DELTAS_GUARD_SEC";
data E_RU_DLT_GUARD str "RUSTSALE_DELTAS_GUARD_SEC";
data E_RS_RAW_DAYS  str "RSALE_RAW_PAYLOAD_TTL_DAYS";
data E_RU_RAW_DAYS  str "RUSTSALE_RAW_PAYLOAD_TTL_DAYS";

// Table names
data T_GMAPS        str "google_maps_scrape_jobs";
data T_MA           str "message_attachments";
data T_CSA          str "conversation_staged_attachments";
data T_META         str "app_metadata";
data T_DELTAS       str "conversation_deltas";
data T_MESSAGES     str "messages";

// SQL queries
data Q_PRAGMAS      str "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-16000;PRAGMA temp_store=MEMORY;PRAGMA mmap_size=134217728;PRAGMA wal_autocheckpoint=1000;PRAGMA foreign_keys=ON;";
data Q_GET_AV       str "PRAGMA auto_vacuum;";
data Q_SET_AV_INC   str "PRAGMA auto_vacuum = INCREMENTAL;";
data Q_VACUUM       str "VACUUM;";
data Q_WAL_TRUNC    str "PRAGMA wal_checkpoint(TRUNCATE);";
data Q_INC_VAC      str "PRAGMA incremental_vacuum(200);";
data Q_OPTIMIZE     str "PRAGMA optimize;";
data Q_META_AV      str "SELECT value FROM app_metadata WHERE key = 'storage.auto_vacuum_migrated' LIMIT 1;";
data Q_SET_META_AV  str "INSERT INTO app_metadata (key, value) VALUES ('storage.auto_vacuum_migrated', '1') ON CONFLICT(key) DO UPDATE SET value = '1';";
data Q_DLT_CUTOFF   str "SELECT sequence FROM conversation_deltas ORDER BY sequence DESC LIMIT 1 OFFSET ?1;";
data Q_DLT_PRUNE    str "DELETE FROM conversation_deltas WHERE sequence IN (SELECT sequence FROM conversation_deltas WHERE created_at_ms < ?1 AND created_at_ms < ?2 AND sequence < ?3 ORDER BY sequence ASC LIMIT 5000);";
data Q_RAW_EXPIRE   str "UPDATE messages SET raw_payload_json = NULL WHERE id IN (SELECT id FROM messages WHERE raw_payload_json IS NOT NULL AND COALESCE(NULLIF(TRIM(ingested_at), ''), NULLIF(TRIM(provider_timestamp), '')) IS NOT NULL AND julianday(COALESCE(NULLIF(TRIM(ingested_at), ''), provider_timestamp)) < julianday('now', '-' || ?1 || ' days') AND COALESCE(LOWER(TRIM(content_type)), '') != 'unsupported' AND NULLIF(TRIM(COALESCE(error_code, '')), '') IS NULL AND COALESCE(LOWER(TRIM(status)), '') != 'failed' ORDER BY id ASC LIMIT 1000);";
data Q_NORM_MA_V4   str "UPDATE message_attachments SET local_path = 'attachments-spool/' || substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31) WHERE instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') > 0 AND instr(TRIM(local_path), '..') = 0 AND length(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31)) > 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31), '/') = 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31), char(92)) = 0 AND substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31) != '.';";
data Q_NORM_MA_RS   str "UPDATE message_attachments SET local_path = 'attachments-spool/' || substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25) WHERE instr(TRIM(local_path), '/rsale/attachments-spool/') > 0 AND instr(TRIM(local_path), '..') = 0 AND length(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25)) > 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25), '/') = 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25), char(92)) = 0 AND substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25) != '.';";
data Q_NORM_CSA_V4  str "UPDATE conversation_staged_attachments SET local_path = 'attachments-spool/' || substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31) WHERE instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') > 0 AND instr(TRIM(local_path), '..') = 0 AND length(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31)) > 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31), '/') = 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31), char(92)) = 0 AND substr(TRIM(local_path), instr(TRIM(local_path), '/rustsale-v4/attachments-spool/') + 31) != '.';";
data Q_NORM_CSA_RS  str "UPDATE conversation_staged_attachments SET local_path = 'attachments-spool/' || substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25) WHERE instr(TRIM(local_path), '/rsale/attachments-spool/') > 0 AND instr(TRIM(local_path), '..') = 0 AND length(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25)) > 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25), '/') = 0 AND instr(substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25), char(92)) = 0 AND substr(TRIM(local_path), instr(TRIM(local_path), '/rsale/attachments-spool/') + 25) != '.';";
data Q_TBL_EXISTS   str "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1 LIMIT 1;";
data Q_GMAPS_ACT    str "SELECT id, COALESCE(profile_dir, '') FROM google_maps_scrape_jobs WHERE status IN ('running','paused','blocked','paused_requires_action','paused_limit_reached');";
data Q_MA_PATHS     str "SELECT local_path FROM message_attachments WHERE local_path IS NOT NULL AND TRIM(local_path) != '';";
data Q_CSA_PATHS    str "SELECT local_path FROM conversation_staged_attachments WHERE local_path IS NOT NULL AND TRIM(local_path) != '' UNION SELECT thumbnail_path FROM conversation_staged_attachments WHERE thumbnail_path IS NOT NULL AND TRIM(thumbnail_path) != '';";
data Q_MA_NONEVICT  str "SELECT local_path FROM message_attachments WHERE local_path IS NOT NULL AND TRIM(local_path) != '' AND NOT (((LOWER(TRIM(COALESCE(remote_url, ''))) LIKE 'http://%' OR LOWER(TRIM(COALESCE(remote_url, ''))) LIKE 'https://%') AND LOWER(TRIM(COALESCE(remote_url, ''))) NOT LIKE '%whatsapp.net%') OR (json_valid(COALESCE(metadata_json, '')) AND NULLIF(TRIM(COALESCE(json_extract(metadata_json, '$.tg_locator'), '')), '') IS NOT NULL) OR (json_valid(COALESCE(metadata_json, '')) AND NULLIF(TRIM(COALESCE(json_extract(metadata_json, '$.media_key'), '')), '') IS NOT NULL AND NULLIF(TRIM(COALESCE(json_extract(metadata_json, '$.direct_path'), '')), '') IS NOT NULL));";
data Q_META_LIMIT   str "SELECT TRIM(value) FROM app_metadata WHERE key = 'storage.media_cache_limit_bytes' LIMIT 1;";
data Q_BEGIN_IMM    str "BEGIN IMMEDIATE;";
data Q_COMMIT       str "COMMIT;";
data Q_ROLLBACK     str "ROLLBACK;";
data Q_EVICT_UPD    str "UPDATE message_attachments SET local_path = NULL WHERE TRIM(local_path) = ?1 OR TRIM(local_path) = ?2 OR (length(TRIM(local_path)) >= ?3 AND substr(TRIM(local_path), -?3) = ?4);";

// ---------------- Low-level memory helpers ----------------

func b_st32(off, v) {
  buf[off]     = v & 255;
  buf[off + 1] = (v >> 8) & 255;
  buf[off + 2] = (v >> 16) & 255;
  buf[off + 3] = (v >> 24) & 255;
  return 0;
}

func b_st64(off, v) {
  b_st32(off, v);
  b_st32(off + 4, v >> 32);
  return 0;
}

func b_ld32(off) {
  return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
}

func b_ld64(off) {
  let lo = b_ld32(off);
  let hi = b_ld32(off + 4);
  return lo | (hi << 32);
}

func a_ld16(off) {
  return aux[off] | (aux[off + 1] << 8);
}

func a_ld32(off) {
  return aux[off] | (aux[off + 1] << 8) | (aux[off + 2] << 16) | (aux[off + 3] << 24);
}

func a_ld64(off) {
  let lo = a_ld32(off);
  let hi = a_ld32(off + 4);
  return lo | (hi << 32);
}

func put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) {
    buf[dst + i] = cd[soff + i];
    i += 1;
  }
  buf[dst + slen] = 0;
  return slen;
}

func put_paths(dst, poff, n) {
  let i = 0;
  while (i < n) {
    buf[dst + i] = paths[poff + i];
    i += 1;
  }
  return dst + n;
}

func cpy_buf(dst, src, n) {
  let i = 0;
  while (i < n) {
    buf[dst + i] = buf[src + i];
    i += 1;
  }
  return n;
}

func eq_buf_buf(o1, o2, n) {
  let i = 0;
  while (i < n) {
    if (buf[o1 + i] != buf[o2 + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func starts_with_cd(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (buf[off + i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func ends_with_cd(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let base = off + (len - slen);
  let i = 0;
  while (i < slen) {
    if (buf[base + i] != cd[soff + i]) { return 0; }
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
    while (j < slen) {
      if (buf[off + i + j] != cd[soff + j]) { ok = 0; break; }
      j += 1;
    }
    if (ok == 1) { return i; }
    i += 1;
  }
  return -1;
}

func is_dot_or_dotdot(off, len) {
  if (len == 1 && buf[off] == 46) { return 1; }
  if (len == 2 && buf[off] == 46 && buf[off + 1] == 46) { return 1; }
  return 0;
}

func parse_u64_buf(off, len) {
  if (len <= 0 || len > 19) { return -1; }
  let v = 0;
  let i = 0;
  while (i < len) {
    let c = buf[off + i];
    if (c < 48 || c > 57) { return -1; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  return v;
}

func read_env_one(soff, slen) {
  put_cd(P_ENV, soff, slen);
  let ptr = c_getenv(@buf(P_ENV, slen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > 64) { return -1; }
  c_memcpy(@aux(A_CPY, n), ptr, n);
  let i = 0;
  while (i < n) { buf[P_TMP + i] = aux[A_CPY + i]; i += 1; }
  return parse_u64_buf(P_TMP, n);
}

func read_env_u64(rs_off, rs_len, ru_off, ru_len) {
  let v = read_env_one(rs_off, rs_len);
  if (v >= 0) { return v; }
  return read_env_one(ru_off, ru_len);
}

func load_env_config() {
  let v = read_env_u64(E_RS_INFLIGHT.off, E_RS_INFLIGHT.len, E_RU_INFLIGHT.off, E_RU_INFLIGHT.len);
  b_st64(ST_INFLIGHT, v >= 0 ? v : 600);

  v = read_env_u64(E_RS_INTERVAL.off, E_RS_INTERVAL.len, E_RU_INTERVAL.off, E_RU_INTERVAL.len);
  b_st64(ST_INTERVAL, v > 0 ? v : 86400);

  v = read_env_u64(E_RS_OC_TTL.off, E_RS_OC_TTL.len, E_RU_OC_TTL.off, E_RU_OC_TTL.len);
  b_st64(ST_OC_TTL, v >= 0 ? v : 86400);

  v = read_env_u64(E_RS_EXP_TTL.off, E_RS_EXP_TTL.len, E_RU_EXP_TTL.off, E_RU_EXP_TTL.len);
  b_st64(ST_EXP_TTL, v >= 0 ? v : 604800);

  v = read_env_u64(E_RS_BAK_TTL.off, E_RS_BAK_TTL.len, E_RU_BAK_TTL.off, E_RU_BAK_TTL.len);
  b_st64(ST_BAK_TTL, v >= 0 ? v : 604800);

  v = read_env_u64(E_RS_LOG_TTL.off, E_RS_LOG_TTL.len, E_RU_LOG_TTL.off, E_RU_LOG_TTL.len);
  b_st64(ST_LOG_TTL, v >= 0 ? v : 604800);

  v = read_env_u64(E_RS_TH_MAX.off, E_RS_TH_MAX.len, E_RU_TH_MAX.off, E_RU_TH_MAX.len);
  b_st64(ST_TH_MAX, v >= 0 ? v : 500);

  v = read_env_u64(E_RS_DISABLED.off, E_RS_DISABLED.len, E_RU_DISABLED.off, E_RU_DISABLED.len);
  b_st64(ST_DISABLED, v == 1 ? 1 : 0);

  v = read_env_u64(E_RS_MAINT_INT.off, E_RS_MAINT_INT.len, E_RU_MAINT_INT.off, E_RU_MAINT_INT.len);
  b_st64(ST_MAINT_INT, v > 0 ? v : 21600);

  v = read_env_u64(E_RS_MAINT_DIS.off, E_RS_MAINT_DIS.len, E_RU_MAINT_DIS.off, E_RU_MAINT_DIS.len);
  b_st64(ST_MAINT_DIS, v == 1 ? 1 : 0);

  v = read_env_u64(E_RS_DLT_HOURS.off, E_RS_DLT_HOURS.len, E_RU_DLT_HOURS.off, E_RU_DLT_HOURS.len);
  b_st64(ST_DLT_HOURS, v >= 0 ? v : 72);

  v = read_env_u64(E_RS_DLT_ROWS.off, E_RS_DLT_ROWS.len, E_RU_DLT_ROWS.off, E_RU_DLT_ROWS.len);
  b_st64(ST_DLT_ROWS, v >= 0 ? v : 3000);

  v = read_env_u64(E_RS_DLT_GUARD.off, E_RS_DLT_GUARD.len, E_RU_DLT_GUARD.off, E_RU_DLT_GUARD.len);
  b_st64(ST_DLT_GUARD, v >= 0 ? v : 300);

  v = read_env_u64(E_RS_RAW_DAYS.off, E_RS_RAW_DAYS.len, E_RU_RAW_DAYS.off, E_RU_RAW_DAYS.len);
  b_st64(ST_RAW_DAYS, v >= 0 ? v : 14);
  return 0;
}

// ---------------- Hash Sets (Set A = 0, Set B = 1) ----------------

func set_clear(which) {
  let tab = which == 0 ? SA_TAB : SB_TAB;
  let i = 0;
  while (i < 262144) {
    buf[tab + i] = 0;
    i += 1;
  }
  if (which == 0) {
    b_st64(ST_SA_CNT, 0);
    b_st64(ST_SA_POS, 0);
    b_st64(ST_SA_OVF, 0);
  } else {
    b_st64(ST_SB_CNT, 0);
    b_st64(ST_SB_POS, 0);
    b_st64(ST_SB_OVF, 0);
  }
  return 0;
}

func fnv1a_buf(off, len) {
  let h = 1469598103934665603;
  let i = 0;
  while (i < len) {
    h = (h ^ buf[off + i]) * 1099511628211;
    i += 1;
  }
  return h;
}

func set_add(which, off, len) {
  if (len <= 0 || len > 512) { return 0; }
  let tab = which == 0 ? SA_TAB : SB_TAB;
  let arena = which == 0 ? SA_STR : SB_STR;
  let cnt_slot = which == 0 ? ST_SA_CNT : ST_SB_CNT;
  let pos_slot = which == 0 ? ST_SA_POS : ST_SB_POS;
  let ovf_slot = which == 0 ? ST_SA_OVF : ST_SB_OVF;
  let idx = fnv1a_buf(off, len) & SA_MASK;
  let probe = 0;
  while (probe < SA_SLOTS) {
    let entry = b_ld64(tab + idx * 8);
    if (entry == 0) {
      let cnt = b_ld64(cnt_slot);
      let pos = b_ld64(pos_slot);
      if (cnt >= SA_MAX_CNT || pos + len > SA_STR_CAP) {
        b_st64(ovf_slot, 1);
        return -1;
      }
      cpy_buf(arena + pos, off, len);
      b_st64(tab + idx * 8, ((pos + 1) << 16) | len);
      b_st64(cnt_slot, cnt + 1);
      b_st64(pos_slot, pos + len);
      return 1;
    }
    let elen = entry & 65535;
    let epos = (entry >> 16) - 1;
    if (elen == len && eq_buf_buf(arena + epos, off, len) == 1) {
      return 0;
    }
    idx = (idx + 1) & SA_MASK;
    probe += 1;
  }
  b_st64(ovf_slot, 1);
  return -1;
}

func set_has(which, off, len) {
  if (len <= 0 || len > 512) { return 0; }
  let tab = which == 0 ? SA_TAB : SB_TAB;
  let arena = which == 0 ? SA_STR : SB_STR;
  let idx = fnv1a_buf(off, len) & SA_MASK;
  let probe = 0;
  while (probe < SA_SLOTS) {
    let entry = b_ld64(tab + idx * 8);
    if (entry == 0) { return 0; }
    let elen = entry & 65535;
    let epos = (entry >> 16) - 1;
    if (elen == len && eq_buf_buf(arena + epos, off, len) == 1) {
      return 1;
    }
    idx = (idx + 1) & SA_MASK;
    probe += 1;
  }
  return 0;
}

// ---------------- Basename & Profile-Segment Extractors ----------------

// Extracts trimmed basename from buf[src..src+len) into buf[dst..). Returns len or 0.
func extract_basename(src, len, dst) {
  let s = 0;
  let e = len;
  while (s < e && buf[src + s] <= 32) { s += 1; }
  while (e > s && buf[src + e - 1] <= 32) { e -= 1; }
  if (e <= s) { return 0; }
  let last = -1;
  let i = s;
  while (i < e) {
    let c = buf[src + i];
    if (c == 47 || c == 92) { last = i; }
    i += 1;
  }
  let start = last >= 0 ? (last + 1) : s;
  let blen = e - start;
  if (blen <= 0 || blen > 512) { return 0; }
  if (is_dot_or_dotdot(src + start, blen) == 1) { return 0; }
  cpy_buf(dst, src + start, blen);
  return blen;
}

// Extracts the immediate child folder after "google-maps-profiles/" into buf[dst..). Returns len or 0.
func extract_gmaps_dir(src, len, dst) {
  let pos = find_sub_cd(src, len, S_GMAPS_SEG.off, S_GMAPS_SEG.len);
  if (pos < 0) { return 0; }
  let start = pos + S_GMAPS_SEG.len;
  let end = start;
  while (end < len && buf[src + end] != 47 && buf[src + end] != 92) { end += 1; }
  let dlen = end - start;
  if (dlen <= 0 || dlen > 255) { return 0; }
  if (is_dot_or_dotdot(src + start, dlen) == 1) { return 0; }
  cpy_buf(dst, src + start, dlen);
  return dlen;
}

// ---------------- SQLite helpers ----------------

func db_open_rw(dd_len) {
  let p = put_paths(P_DB, 0, dd_len);
  let i = 0;
  while (i < S_DB_SFX.len) {
    buf[p + i] = cd[S_DB_SFX.off + i];
    i += 1;
  }
  let dblen = (p - P_DB) + S_DB_SFX.len;
  buf[P_DB + dblen] = 0;
  // Only open if rustsale.db already exists as a regular file (do not create an empty DB!)
  if (c_statx(AT_FDCWD, @buf(P_DB, dblen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
    return 0;
  }
  if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) {
    return 0;
  }
  b_st64(ST_DB_SIZE, a_ld64(A_STATX + 40));
  aux[A_DBPTR] = 0; aux[A_DBPTR + 1] = 0; aux[A_DBPTR + 2] = 0; aux[A_DBPTR + 3] = 0;
  aux[A_DBPTR + 4] = 0; aux[A_DBPTR + 5] = 0; aux[A_DBPTR + 6] = 0; aux[A_DBPTR + 7] = 0;
  let rc = sq_open(@buf(P_DB, dblen + 1), @aux(A_DBPTR, 8), SQLITE_OPEN_RW, 0);
  let db = a_ld64(A_DBPTR);
  if (rc != SQLITE_OK || db == 0) {
    if (db != 0) { sq_close(db); }
    return -1;
  }
  sq_busy(db, 5000);
  db_exec_cd(db, Q_PRAGMAS.off, Q_PRAGMAS.len);
  b_st64(ST_DB, db);
  return 1;
}

func db_close_if_open() {
  let db = b_ld64(ST_DB);
  if (db != 0) {
    sq_close(db);
    b_st64(ST_DB, 0);
  }
  return 0;
}

func db_prep_cd(db, soff, slen) {
  put_cd(P_SQL, soff, slen);
  let i = 0;
  while (i < 8) { aux[A_STMT + i] = 0; i += 1; }
  let rc = sq_prep(db, @buf(P_SQL, slen), slen, @aux(A_STMT, 8), 0);
  if (rc != SQLITE_OK) { return 0; }
  return a_ld64(A_STMT);
}

func db_col_to_buf(stmt, col, dst, cap) {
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

// Returns: 1 if table exists, 0 if not, -1 on SQLite error.
func db_table_exists(db, toff, tlen) {
  let stmt = db_prep_cd(db, Q_TBL_EXISTS.off, Q_TBL_EXISTS.len);
  if (stmt == 0) { return -1; }
  put_cd(P_BIND1, toff, tlen);
  if (sq_btext(stmt, 1, @buf(P_BIND1, tlen), tlen, -1) != SQLITE_OK) {
    sq_fin(stmt);
    return -1;
  }
  let sr = sq_step(stmt);
  sq_fin(stmt);
  if (sr == SQLITE_ROW) { return 1; }
  if (sr == SQLITE_DONE) { return 0; }
  return -1;
}

func db_exec_cd(db, soff, slen) {
  put_cd(P_SQL, soff, slen);
  return sq_exec(db, @buf(P_SQL, slen + 1), 0, 0, 0);
}

// ---------------- Dirent helper ----------------

// Reads dirent->d_name (offset 19 on Linux x86_64/aarch64) into buf[dst..). Returns len or 0.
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

// ---------------- Safe recursive rm -rf (O_NOFOLLOW + unlinkat, depth <= 32) ----------------

// Recursively removes directory entry `name` (buf[P_NAME..P_NAME+nlen]) inside parent_fd.
// Never follows symlinks: symlinks inside an orphan directory are unlinked directly (target untouched).
func rm_dir_contents(dir_fd, depth) {
  if (depth > 32) { c_close(dir_fd); return -1; }
  let dirp = c_fdopendir(dir_fd);
  if (dirp == 0) {
    c_close(dir_fd);
    return -1;
  }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(dir_fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    let ftype = a_ld16(A_STATX + 28) & S_IFMT;
    if (ftype == S_IFDIR) {
      let cfd = c_openat(dir_fd, @buf(P_NAME, nlen + 1), O_DIR_NF, 0);
      if (cfd >= 0) {
        // Save name into local stack? Wait: P_NAME will be overwritten by recursion!
        // Re-read name from `de` AFTER recursion (dirent pointer stays valid until next readdir/closedir? NO! Save name in P_TMP or re-copy from de! Actually `de` is per-DIR* buffer so each nested fdopendir has its own DIR* buffer!)
        rm_dir_contents(cfd, depth + 1);
        // Re-read name from THIS dirp's `de` (safe because nested call used a separate DIR*!)
        let nlen2 = read_dname(de, P_NAME, 1024);
        if (nlen2 > 0) {
          c_unlinkat(dir_fd, @buf(P_NAME, nlen2 + 1), AT_REMOVEDIR);
        }
      }
    } else {
      // Regular file, symlink, fifo, etc. — unlink ONLY the entry itself, never follow symlink!
      c_unlinkat(dir_fd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  return 0;
}

// ---------------- 1. Google Maps Profiles Orphan GC ----------------

func gc_scraper_profiles(dd_fd, db) {
  put_cd(P_NAME, S_DIR_GMAPS.off, S_DIR_GMAPS.len);
  let pfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_GMAPS.len + 1), O_DIR_NF, 0);
  if (pfd < 0) { return 0; }

  set_clear(0);
  if (db != 0) {
    let te = db_table_exists(db, T_GMAPS.off, T_GMAPS.len);
    if (te < 0) { c_close(pfd); return -1; }
    if (te == 1) {
      let stmt = db_prep_cd(db, Q_GMAPS_ACT.off, Q_GMAPS_ACT.len);
      if (stmt == 0) { c_close(pfd); return -1; }
      let ok = 1;
      while (1) {
        let sr = sq_step(stmt);
        if (sr == SQLITE_DONE) { break; }
        if (sr != SQLITE_ROW) { ok = 0; break; }
        let idl = db_col_to_buf(stmt, 0, P_TMP, 512);
        if (idl > 0) { set_add(0, P_TMP, idl); }
        let pdl = db_col_to_buf(stmt, 1, P_TMP, 2048);
        if (pdl > 0) {
          let seg_l = extract_gmaps_dir(P_TMP, pdl, P_NAME2);
          if (seg_l > 0) { set_add(0, P_NAME2, seg_l); }
        }
      }
      sq_fin(stmt);
      if (ok == 0 || b_ld64(ST_SA_OVF) != 0) {
        c_close(pfd);
        return -1;
      }
    }
  } else {
    // No DB yet — fail safe, don't delete profiles without checking DB
    c_close(pfd);
    return 0;
  }

  let dirp = c_fdopendir(pfd);
  if (dirp == 0) { c_close(pfd); return -1; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (set_has(0, P_NAME, nlen) == 1) { continue; }
    if (c_statx(pfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    let ftype = a_ld16(A_STATX + 28) & S_IFMT;
    // Only recursively delete real directories (NEVER follow symlinks!)
    if (ftype == S_IFDIR) {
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

// ---------------- 2. Legacy attachments-spool/tg_thumb_* -> thumbs/ ----------------

func migrate_legacy_tg_thumbs(dd_fd) {
  put_cd(P_NAME, S_DIR_SPOOL.off, S_DIR_SPOOL.len);
  let sfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_SPOOL.len + 1), O_DIR_NF, 0);
  if (sfd < 0) { return 0; }

  put_cd(P_NAME2, S_DIR_THUMBS.off, S_DIR_THUMBS.len);
  c_mkdirat(dd_fd, @buf(P_NAME2, S_DIR_THUMBS.len + 1), 448);
  let tfd = c_openat(dd_fd, @buf(P_NAME2, S_DIR_THUMBS.len + 1), O_DIR_NF, 0);

  let dirp = c_fdopendir(sfd);
  if (dirp == 0) {
    c_close(sfd);
    if (tfd >= 0) { c_close(tfd); }
    return 0;
  }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= S_TG_TH_PFX.len) { continue; }
    if (starts_with_cd(P_NAME, nlen, S_TG_TH_PFX.off, S_TG_TH_PFX.len) == 0) { continue; }
    if (c_statx(sfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let moved = 0;
    if (tfd >= 0) {
      // Only move if destination in thumbs/ is not a symlink
      let dst_rc = c_statx(tfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256));
      if (dst_rc != 0 || (a_ld16(A_STATX + 28) & S_IFMT) == S_IFREG) {
        if (c_renameat(sfd, @buf(P_NAME, nlen + 1), tfd, @buf(P_NAME, nlen + 1)) == 0) {
          moved = 1;
        }
      }
    }
    if (moved == 0) {
      c_unlinkat(sfd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  if (tfd >= 0) { c_close(tfd); }
  return 0;
}

// ---------------- File List + Shellsort (oldest mtime first) ----------------

func fl_clear() {
  b_st64(ST_FL_CNT, 0);
  b_st64(ST_FL_POS, 0);
  b_st64(ST_FL_BYTES, 0);
  b_st64(ST_FL_TOTAL, 0);
  return 0;
}

func fl_add(name_off, name_len, size, mtime_s) {
  let mtime_ns = a_ld32(A_STATX + 120);
  let cnt = b_ld64(ST_FL_CNT);
  let pos = b_ld64(ST_FL_POS);
  if (cnt >= FL_MAX_CNT || pos + name_len + 1 > FL_STR_CAP) { return -1; }
  cpy_buf(FL_STR + pos, name_off, name_len);
  buf[FL_STR + pos + name_len] = 0;
  let e = FL_TAB + cnt * 32;
  b_st64(e + 0, mtime_s);
  b_st64(e + 8, mtime_ns);
  b_st64(e + 16, size);
  b_st64(e + 24, (pos << 16) | name_len);
  b_st64(ST_FL_CNT, cnt + 1);
  b_st64(ST_FL_POS, pos + name_len + 1);
  return 0;
}

// Returns 1 if entry a is newer than entry b (so a > b in ascending mtime order).
func fl_gt(ia, ib) {
  let ea = FL_TAB + ia * 32;
  let eb = FL_TAB + ib * 32;
  let sa = b_ld64(ea);
  let sb = b_ld64(eb);
  if (sa > sb) { return 1; }
  if (sa < sb) { return 0; }
  let na = b_ld64(ea + 8);
  let nb = b_ld64(eb + 8);
  return na > nb ? 1 : 0;
}

func fl_sort() {
  let n = b_ld64(ST_FL_CNT);
  if (n <= 1) { return 0; }
  let gap = n / 2;
  while (gap > 0) {
    let i = gap;
    while (i < n) {
      let ei = FL_TAB + i * 32;
      let t0 = b_ld64(ei + 0);
      let t1 = b_ld64(ei + 8);
      let t2 = b_ld64(ei + 16);
      let t3 = b_ld64(ei + 24);
      let j = i;
      while (j >= gap) {
        let ep = FL_TAB + (j - gap) * 32;
        let ps = b_ld64(ep + 0);
        let pn = b_ld64(ep + 8);
        let greater = 0;
        if (ps > t0) { greater = 1; }
        else if (ps == t0 && pn > t1) { greater = 1; }
        if (greater == 0) { break; }
        let ej = FL_TAB + j * 32;
        b_st64(ej + 0, ps);
        b_st64(ej + 8, pn);
        b_st64(ej + 16, b_ld64(ep + 16));
        b_st64(ej + 24, b_ld64(ep + 24));
        j -= gap;
      }
      let ej2 = FL_TAB + j * 32;
      b_st64(ej2 + 0, t0);
      b_st64(ej2 + 8, t1);
      b_st64(ej2 + 16, t2);
      b_st64(ej2 + 24, t3);
      i += 1;
    }
    gap = gap / 2;
  }
  return 0;
}

// ---------------- 3 & 4. attachments-spool Orphan GC + LRU Cap ----------------

// Loads basenames from a single-column SQL query into hash set `which`. Returns 0 ok, -1 err.
func load_paths_into_set(db, soff, slen, which) {
  let stmt = db_prep_cd(db, soff, slen);
  if (stmt == 0) { return -1; }
  let ok = 1;
  while (1) {
    let sr = sq_step(stmt);
    if (sr == SQLITE_DONE) { break; }
    if (sr != SQLITE_ROW) { ok = 0; break; }
    let n = db_col_to_buf(stmt, 0, P_TMP, 2048);
    if (n > 0) {
      let bl = extract_basename(P_TMP, n, P_NAME2);
      if (bl > 0) {
        if (set_add(which, P_NAME2, bl) < 0) { ok = 0; break; }
      }
    }
  }
  sq_fin(stmt);
  return ok == 1 ? 0 : -1;
}

func read_media_cache_limit(db) {
  let te = db_table_exists(db, T_META.off, T_META.len);
  if (te != 1) { return DEFAULT_MEDIA_CAP; }
  let stmt = db_prep_cd(db, Q_META_LIMIT.off, Q_META_LIMIT.len);
  if (stmt == 0) { return DEFAULT_MEDIA_CAP; }
  let sr = sq_step(stmt);
  let res = DEFAULT_MEDIA_CAP;
  if (sr == SQLITE_ROW) {
    let n = db_col_to_buf(stmt, 0, P_TMP, 64);
    let s = 0;
    while (s < n && buf[P_TMP + s] <= 32) { s += 1; }
    while (n > s && buf[P_TMP + n - 1] <= 32) { n -= 1; }
    if (n > s) {
      let parsed = parse_u64_buf(P_TMP + s, n - s);
      if (parsed == 0 || parsed >= 1024) {
        res = parsed;
      }
    }
  }
  sq_fin(stmt);
  return res;
}

// Updates message_attachments SET local_path = NULL for basename at buf[name_off..name_off+name_len) in a SQLite txn.
// Returns 0 on COMMIT success, -1 on error (never unlink on error!).
func db_nullify_local_path(db, name_off, name_len) {
  if (db_exec_cd(db, Q_BEGIN_IMM.off, Q_BEGIN_IMM.len) != SQLITE_OK) { return -1; }
  let stmt = db_prep_cd(db, Q_EVICT_UPD.off, Q_EVICT_UPD.len);
  if (stmt == 0) {
    db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
    return -1;
  }
  // ?1 = name
  cpy_buf(P_BIND1, name_off, name_len);
  buf[P_BIND1 + name_len] = 0;
  // ?2 = "attachments-spool/" + name
  let p2 = 0;
  while (p2 < S_SPOOL_PFX.len) { buf[P_BIND2 + p2] = cd[S_SPOOL_PFX.off + p2]; p2 += 1; }
  cpy_buf(P_BIND2 + p2, name_off, name_len);
  let len2 = p2 + name_len;
  buf[P_BIND2 + len2] = 0;
  // ?4 = "/" + name (len3 = name_len + 1)
  buf[P_BIND3] = 47;
  cpy_buf(P_BIND3 + 1, name_off, name_len);
  let len3 = name_len + 1;
  buf[P_BIND3 + len3] = 0;

  let ok = 1;
  if (sq_btext(stmt, 1, @buf(P_BIND1, name_len), name_len, -1) != SQLITE_OK) { ok = 0; }
  if (ok == 1 && sq_btext(stmt, 2, @buf(P_BIND2, len2), len2, -1) != SQLITE_OK) { ok = 0; }
  if (ok == 1 && sq_bi64(stmt, 3, len3) != SQLITE_OK) { ok = 0; }
  if (ok == 1 && sq_btext(stmt, 4, @buf(P_BIND3, len3), len3, -1) != SQLITE_OK) { ok = 0; }
  if (ok == 1 && sq_step(stmt) != SQLITE_DONE) { ok = 0; }
  sq_fin(stmt);
  if (ok == 0) {
    db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
    return -1;
  }
  if (db_exec_cd(db, Q_COMMIT.off, Q_COMMIT.len) != SQLITE_OK) {
    db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
    return -1;
  }
  return 0;
}

func gc_and_lru_spool(dd_fd, db) {
  if (db == 0) { return 0; }
  let ma_te = db_table_exists(db, T_MA.off, T_MA.len);
  if (ma_te != 1) { return 0; }
  let csa_te = db_table_exists(db, T_CSA.off, T_CSA.len);
  if (csa_te < 0) { return -1; }

  put_cd(P_NAME, S_DIR_SPOOL.off, S_DIR_SPOOL.len);
  let sfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_SPOOL.len + 1), O_DIR_NF, 0);
  if (sfd < 0) { return 0; }

  // Set A = all basenames referenced in message_attachments
  // Set B = all basenames in conversation_staged_attachments (NEVER orphan-GC, NEVER LRU-evict)
  //         PLUS all basenames referenced by any non-redownloadable message_attachments row (NEVER LRU-evict)
  set_clear(0);
  set_clear(1);
  if (load_paths_into_set(db, Q_MA_PATHS.off, Q_MA_PATHS.len, 0) < 0) {
    c_close(sfd);
    return -1;
  }
  if (csa_te == 1) {
    if (load_paths_into_set(db, Q_CSA_PATHS.off, Q_CSA_PATHS.len, 1) < 0) {
      c_close(sfd);
      return -1;
    }
  }
  if (b_ld64(ST_SA_OVF) != 0 || b_ld64(ST_SB_OVF) != 0) {
    c_close(sfd);
    return -1;
  }

  // Pass 1: Orphan GC (skip files referenced in Set A OR Set B, skip symlinks/non-regular, skip < inflight_sec)
  let now = b_ld64(ST_NOW);
  let inflight = b_ld64(ST_INFLIGHT);
  let dirp = c_fdopendir(sfd);
  if (dirp == 0) { c_close(sfd); return -1; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(sfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    if (set_has(0, P_NAME, nlen) == 1 || set_has(1, P_NAME, nlen) == 1) { continue; }
    let mtime_s = a_ld64(A_STATX + 112);
    if (inflight > 0 && (now - mtime_s) < inflight) { continue; }
    c_unlinkat(sfd, @buf(P_NAME, nlen + 1), 0);
  }
  c_closedir(dirp);

  // Pass 2: LRU Media Cache Cap
  let cap_bytes = read_media_cache_limit(db);
  if (cap_bytes == 0) { return 0; }

  // Add non-redownloadable message_attachments basenames to Set B (already holds staged attachments!)
  if (load_paths_into_set(db, Q_MA_NONEVICT.off, Q_MA_NONEVICT.len, 1) < 0 || b_ld64(ST_SB_OVF) != 0) {
    return -1;
  }

  // Re-open attachments-spool (O_NOFOLLOW) to measure total bytes & collect evictable files
  put_cd(P_NAME, S_DIR_SPOOL.off, S_DIR_SPOOL.len);
  let sfd2 = c_openat(dd_fd, @buf(P_NAME, S_DIR_SPOOL.len + 1), O_DIR_NF, 0);
  if (sfd2 < 0) { return 0; }
  fl_clear();
  let total_bytes = 0;
  let dirp2 = c_fdopendir(sfd2);
  if (dirp2 == 0) { c_close(sfd2); return -1; }
  while (1) {
    let de = c_readdir(dirp2);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(sfd2, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let fsize = a_ld64(A_STATX + 40);
    let mtime_s = a_ld64(A_STATX + 112);
    total_bytes += fsize;
    // Evictable ONLY if: referenced in message_attachments (Set A) AND NOT in Set B (not staged, no local-only row)
    if (set_has(0, P_NAME, nlen) == 1 && set_has(1, P_NAME, nlen) == 0) {
      fl_add(P_NAME, nlen, fsize, mtime_s);
    }
  }
  c_closedir(dirp2);

  if (total_bytes <= cap_bytes) { return 0; }
  fl_sort();

  // Re-open spool fd for unlinkat (O_NOFOLLOW)
  put_cd(P_NAME, S_DIR_SPOOL.off, S_DIR_SPOOL.len);
  let sfd3 = c_openat(dd_fd, @buf(P_NAME, S_DIR_SPOOL.len + 1), O_DIR_NF, 0);
  if (sfd3 < 0) { return 0; }

  let ev_cnt = b_ld64(ST_FL_CNT);
  let idx = 0;
  while (idx < ev_cnt && total_bytes > cap_bytes) {
    let e = FL_TAB + idx * 32;
    let fsize = b_ld64(e + 16);
    let packed = b_ld64(e + 24);
    let noff = FL_STR + (packed >> 16);
    let nlen = packed & 65535;
    // Re-check regular file (not symlink) before DB update
    if (c_statx(sfd3, @buf(noff, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) == 0) {
      if ((a_ld16(A_STATX + 28) & S_IFMT) == S_IFREG) {
        // SAFETY INVARIANT: UPDATE message_attachments SET local_path = NULL FIRST, THEN unlinkat!
        if (db_nullify_local_path(db, noff, nlen) == 0) {
          if (c_unlinkat(sfd3, @buf(noff, nlen + 1), 0) == 0) {
            total_bytes -= fsize;
          }
        }
      }
    }
    idx += 1;
  }
  c_close(sfd3);
  return 0;
}

// ---------------- 5. thumbs/ 500-file LRU Cap ----------------

func gc_thumbs_lru(dd_fd) {
  put_cd(P_NAME, S_DIR_THUMBS.off, S_DIR_THUMBS.len);
  let tfd = c_openat(dd_fd, @buf(P_NAME, S_DIR_THUMBS.len + 1), O_DIR_NF, 0);
  if (tfd < 0) { return 0; }
  let max_files = b_ld64(ST_TH_MAX);
  fl_clear();
  let total_bytes = 0;
  let total_files = 0;
  let dirp = c_fdopendir(tfd);
  if (dirp == 0) { c_close(tfd); return 0; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(tfd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let fsize = a_ld64(A_STATX + 40);
    let mtime_s = a_ld64(A_STATX + 112);
    total_files += 1;
    total_bytes += fsize;
    fl_add(P_NAME, nlen, fsize, mtime_s);
  }
  c_closedir(dirp);

  if (total_files <= max_files && total_bytes <= THUMBS_MAX_BYTES) { return 0; }
  fl_sort();

  put_cd(P_NAME, S_DIR_THUMBS.off, S_DIR_THUMBS.len);
  let tfd2 = c_openat(dd_fd, @buf(P_NAME, S_DIR_THUMBS.len + 1), O_DIR_NF, 0);
  if (tfd2 < 0) { return 0; }
  let cnt = b_ld64(ST_FL_CNT);
  let idx = 0;
  while (idx < cnt && (total_files > max_files || total_bytes > THUMBS_MAX_BYTES)) {
    let e = FL_TAB + idx * 32;
    let fsize = b_ld64(e + 16);
    let packed = b_ld64(e + 24);
    let noff = FL_STR + (packed >> 16);
    let nlen = packed & 65535;
    if (c_unlinkat(tfd2, @buf(noff, nlen + 1), 0) == 0) {
      total_files -= 1;
      total_bytes -= fsize;
    }
    idx += 1;
  }
  c_close(tfd2);
  return 0;
}

// ---------------- 6. Secondary Cache TTL Cleanup ----------------

// Recursively sweeps regular files older than ttl_sec inside dir_fd (O_NOFOLLOW), removing empty child dirs.
func gc_dir_ttl_rec(dir_fd, ttl_sec, depth) {
  if (depth > 16) { c_close(dir_fd); return 1; }
  let now = b_ld64(ST_NOW);
  let dirp = c_fdopendir(dir_fd);
  if (dirp == 0) { c_close(dir_fd); return 0; }
  let remaining = 0;
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(dir_fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      remaining += 1;
      continue;
    }
    let ftype = a_ld16(A_STATX + 28) & S_IFMT;
    if (ftype == S_IFREG) {
      let mtime_s = a_ld64(A_STATX + 112);
      if ((now - mtime_s) > ttl_sec) {
        if (c_unlinkat(dir_fd, @buf(P_NAME, nlen + 1), 0) != 0) { remaining += 1; }
      } else {
        remaining += 1;
      }
    } else if (ftype == S_IFDIR) {
      let cfd = c_openat(dir_fd, @buf(P_NAME, nlen + 1), O_DIR_NF, 0);
      if (cfd >= 0) {
        let child_rem = gc_dir_ttl_rec(cfd, ttl_sec, depth + 1);
        if (child_rem == 0) {
          let nlen2 = read_dname(de, P_NAME, 1024);
          if (nlen2 > 0) {
            if (c_unlinkat(dir_fd, @buf(P_NAME, nlen2 + 1), AT_REMOVEDIR) != 0) { remaining += 1; }
          }
        } else {
          remaining += 1;
        }
      } else {
        remaining += 1;
      }
    } else {
      // Symlink or special file: NEVER follow, leave untouched
      remaining += 1;
    }
  }
  c_closedir(dirp);
  return remaining;
}

func gc_open_cache_ttl(dd_fd) {
  put_cd(P_NAME, S_DIR_OC.off, S_DIR_OC.len);
  let fd = c_openat(dd_fd, @buf(P_NAME, S_DIR_OC.len + 1), O_DIR_NF, 0);
  if (fd < 0) { return 0; }
  gc_dir_ttl_rec(fd, b_ld64(ST_OC_TTL), 0);
  return 0;
}

func gc_exports_ttl(dd_fd) {
  put_cd(P_NAME, S_DIR_EXPORTS.off, S_DIR_EXPORTS.len);
  let fd = c_openat(dd_fd, @buf(P_NAME, S_DIR_EXPORTS.len + 1), O_DIR_NF, 0);
  if (fd < 0) { return 0; }
  let now = b_ld64(ST_NOW);
  let ttl = b_ld64(ST_EXP_TTL);
  let dirp = c_fdopendir(fd);
  if (dirp == 0) { c_close(fd); return 0; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= 0) { continue; }
    if (is_dot_or_dotdot(P_NAME, nlen) == 1) { continue; }
    if (c_statx(fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let mtime_s = a_ld64(A_STATX + 112);
    if ((now - mtime_s) > ttl) {
      c_unlinkat(fd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  return 0;
}

// *.pre-*.bak at <dataDir>/ root: delete files older than TTL (7d), always keeping any < 7d (incl. newest).
func gc_prebak_ttl(dd_len) {
  let fd = c_open(@buf(P_DD, dd_len + 1), O_DIR_NF, 0);
  if (fd < 0) { return 0; }
  let now = b_ld64(ST_NOW);
  let ttl = b_ld64(ST_BAK_TTL);
  let dirp = c_fdopendir(fd);
  if (dirp == 0) { c_close(fd); return 0; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen < 10) { continue; }
    if (ends_with_cd(P_NAME, nlen, S_BAK_SFX.off, S_BAK_SFX.len) == 0) { continue; }
    let pre_pos = find_sub_cd(P_NAME, nlen, S_PRE_MID.off, S_PRE_MID.len);
    if (pre_pos <= 0 || pre_pos + S_PRE_MID.len >= nlen - S_BAK_SFX.len) { continue; }
    if (c_statx(fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let mtime_s = a_ld64(A_STATX + 112);
    if ((now - mtime_s) > ttl) {
      c_unlinkat(fd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  return 0;
}

// logs/*.jsonl.* (rotated logs only; never touches active *.jsonl or audit.jsonl)
func gc_logs_ttl(dd_fd) {
  put_cd(P_NAME, S_DIR_LOGS.off, S_DIR_LOGS.len);
  let fd = c_openat(dd_fd, @buf(P_NAME, S_DIR_LOGS.len + 1), O_DIR_NF, 0);
  if (fd < 0) { return 0; }
  let now = b_ld64(ST_NOW);
  let ttl = b_ld64(ST_LOG_TTL);
  let dirp = c_fdopendir(fd);
  if (dirp == 0) { c_close(fd); return 0; }
  while (1) {
    let de = c_readdir(dirp);
    if (de == 0) { break; }
    let nlen = read_dname(de, P_NAME, 1024);
    if (nlen <= S_JSONL_DOT.len + 1) { continue; }
    let pos = find_sub_cd(P_NAME, nlen, S_JSONL_DOT.off, S_JSONL_DOT.len);
    // Must have non-empty prefix before ".jsonl." AND non-empty suffix after ".jsonl."
    if (pos <= 0 || pos + S_JSONL_DOT.len >= nlen) { continue; }
    if (c_statx(fd, @buf(P_NAME, nlen + 1), AT_NOFOLLOW, STATX_MASK, @aux(A_STATX, 256)) != 0) {
      continue;
    }
    if ((a_ld16(A_STATX + 28) & S_IFMT) != S_IFREG) { continue; }
    let mtime_s = a_ld64(A_STATX + 112);
    if ((now - mtime_s) > ttl) {
      c_unlinkat(fd, @buf(P_NAME, nlen + 1), 0);
    }
  }
  c_closedir(dirp);
  return 0;
}

// ---------------- P1 (#563) DB Migrations & Maintenance ----------------

func db_query_i64_cd(db, soff, slen) {
  let stmt = db_prep_cd(db, soff, slen);
  if (stmt == 0) { return -1; }
  let res = -1;
  if (sq_step(stmt) == SQLITE_ROW) {
    res = sq_ci64(stmt, 0);
  }
  sq_fin(stmt);
  return res;
}

// 5. Idempotent normalization of legacy absolute /rustsale-v4/attachments-spool/<f> and
//    /rsale/attachments-spool/<f> local_path values -> attachments-spool/<f>.
func normalize_local_paths(db) {
  if (db_table_exists(db, T_MA.off, T_MA.len) == 1) {
    if (db_exec_cd(db, Q_BEGIN_IMM.off, Q_BEGIN_IMM.len) == SQLITE_OK) {
      let r1 = db_exec_cd(db, Q_NORM_MA_V4.off, Q_NORM_MA_V4.len);
      let r2 = db_exec_cd(db, Q_NORM_MA_RS.off, Q_NORM_MA_RS.len);
      if (r1 == SQLITE_OK && r2 == SQLITE_OK) {
        db_exec_cd(db, Q_COMMIT.off, Q_COMMIT.len);
      } else {
        db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      }
    }
  }
  if (db_table_exists(db, T_CSA.off, T_CSA.len) == 1) {
    if (db_exec_cd(db, Q_BEGIN_IMM.off, Q_BEGIN_IMM.len) == SQLITE_OK) {
      let r1 = db_exec_cd(db, Q_NORM_CSA_V4.off, Q_NORM_CSA_V4.len);
      let r2 = db_exec_cd(db, Q_NORM_CSA_RS.off, Q_NORM_CSA_RS.len);
      if (r1 == SQLITE_OK && r2 == SQLITE_OK) {
        db_exec_cd(db, Q_COMMIT.off, Q_COMMIT.len);
      } else {
        db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      }
    }
  }
  return 0;
}

// 4a. One-time safe migration to PRAGMA auto_vacuum = INCREMENTAL (2), guarded by
//     app_metadata['storage.auto_vacuum_migrated'] = '1' and statvfs free > 3x DB size.
//     Must run at daemon startup BEFORE spawning any child workers (zero lock contention).
func migrate_auto_vacuum(dd_len, db) {
  let has_meta = db_table_exists(db, T_META.off, T_META.len);
  if (has_meta == 1) {
    let stmt = db_prep_cd(db, Q_META_AV.off, Q_META_AV.len);
    if (stmt != 0) {
      let done = 0;
      if (sq_step(stmt) == SQLITE_ROW) {
        let n = db_col_to_buf(stmt, 0, P_TMP, 16);
        if (n == 1 && buf[P_TMP] == 49) { done = 1; }
      }
      sq_fin(stmt);
      if (done == 1) { return 0; }
    }
  }

  let av = db_query_i64_cd(db, Q_GET_AV.off, Q_GET_AV.len);
  if (av == 2) {
    if (has_meta == 1) {
      db_exec_cd(db, Q_SET_META_AV.off, Q_SET_META_AV.len);
    }
    return 0;
  }
  if (av < 0) { return -1; }

  // Require free filesystem space > 3 * db_size before running VACUUM
  let i = 0;
  while (i < 128) { aux[A_STATVFS + i] = 0; i += 1; }
  if (c_statvfs(@buf(P_DD, dd_len + 1), @aux(A_STATVFS, 128)) != 0) {
    return -1;
  }
  let frsize = a_ld64(A_STATVFS + 8);
  let bavail = a_ld64(A_STATVFS + 32);
  let db_size = b_ld64(ST_DB_SIZE);
  if (frsize <= 0) { return -1; }
  let need_blocks = ((db_size * 3) / frsize) + 1;
  if (bavail <= need_blocks) { return -1; }

  if (db_exec_cd(db, Q_SET_AV_INC.off, Q_SET_AV_INC.len) != SQLITE_OK) { return -1; }
  if (db_exec_cd(db, Q_VACUUM.off, Q_VACUUM.len) != SQLITE_OK) { return -1; }
  let av2 = db_query_i64_cd(db, Q_GET_AV.off, Q_GET_AV.len);
  if (av2 == 2 && has_meta == 1) {
    db_exec_cd(db, Q_SET_META_AV.off, Q_SET_META_AV.len);
  }
  return av2 == 2 ? 0 : -1;
}

// 2. Prune conversation_deltas: keep <= keep_hours (72h) OR newest keep_rows (3000),
//    and ALWAYS protect newest guard_sec (300s / 5m) even under bursts > keep_rows.
func prune_conversation_deltas(db) {
  if (db_table_exists(db, T_DELTAS.off, T_DELTAS.len) != 1) { return 0; }
  let now_ms = c_time(0) * 1000;
  let keep_hours = b_ld64(ST_DLT_HOURS);
  let keep_rows = b_ld64(ST_DLT_ROWS);
  let guard_sec = b_ld64(ST_DLT_GUARD);
  let cutoff_guard_ms = now_ms - (guard_sec * 1000);
  let cutoff_age_ms = now_ms - (keep_hours * 3600000);

  let cutoff_seq = 9223372036854775807;
  if (keep_rows > 0) {
    let cs = db_prep_cd(db, Q_DLT_CUTOFF.off, Q_DLT_CUTOFF.len);
    if (cs == 0) { return -1; }
    if (sq_bi64(cs, 1, keep_rows - 1) != SQLITE_OK) {
      sq_fin(cs);
      return -1;
    }
    let sr = sq_step(cs);
    if (sr != SQLITE_ROW) {
      // Total rows <= keep_rows: delete nothing!
      sq_fin(cs);
      return 0;
    }
    cutoff_seq = sq_ci64(cs, 0);
    sq_fin(cs);
  }

  // Delete in bounded 5000-row batches so writers are never blocked long
  let iter = 0;
  while (iter < 200) {
    if (db_exec_cd(db, Q_BEGIN_IMM.off, Q_BEGIN_IMM.len) != SQLITE_OK) { break; }
    let stmt = db_prep_cd(db, Q_DLT_PRUNE.off, Q_DLT_PRUNE.len);
    if (stmt == 0) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    let ok = 1;
    if (sq_bi64(stmt, 1, cutoff_guard_ms) != SQLITE_OK) { ok = 0; }
    if (ok == 1 && sq_bi64(stmt, 2, cutoff_age_ms) != SQLITE_OK) { ok = 0; }
    if (ok == 1 && sq_bi64(stmt, 3, cutoff_seq) != SQLITE_OK) { ok = 0; }
    if (ok == 1 && sq_step(stmt) != SQLITE_DONE) { ok = 0; }
    sq_fin(stmt);
    if (ok == 0) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    let ch = sq_changes(db);
    if (db_exec_cd(db, Q_COMMIT.off, Q_COMMIT.len) != SQLITE_OK) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    if (ch <= 0) { break; }
    iter += 1;
  }
  return 0;
}

// 3. Expire messages.raw_payload_json older than RSALE_RAW_PAYLOAD_TTL_DAYS (default 14d),
//    preserving content_type='unsupported', non-empty error_code, and status='failed'.
func expire_raw_payload_json(db) {
  if (db_table_exists(db, T_MESSAGES.off, T_MESSAGES.len) != 1) { return 0; }
  let ttl_days = b_ld64(ST_RAW_DAYS);
  let iter = 0;
  while (iter < 500) {
    if (db_exec_cd(db, Q_BEGIN_IMM.off, Q_BEGIN_IMM.len) != SQLITE_OK) { break; }
    let stmt = db_prep_cd(db, Q_RAW_EXPIRE.off, Q_RAW_EXPIRE.len);
    if (stmt == 0) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    let ok = 1;
    if (sq_bi64(stmt, 1, ttl_days) != SQLITE_OK) { ok = 0; }
    if (ok == 1 && sq_step(stmt) != SQLITE_DONE) { ok = 0; }
    sq_fin(stmt);
    if (ok == 0) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    let ch = sq_changes(db);
    if (db_exec_cd(db, Q_COMMIT.off, Q_COMMIT.len) != SQLITE_OK) {
      db_exec_cd(db, Q_ROLLBACK.off, Q_ROLLBACK.len);
      break;
    }
    if (ch <= 0) { break; }
    iter += 1;
  }
  return 0;
}

func run_wal_vac_opt(db) {
  db_exec_cd(db, Q_WAL_TRUNC.off, Q_WAL_TRUNC.len);
  db_exec_cd(db, Q_INC_VAC.off, Q_INC_VAC.len);
  db_exec_cd(db, Q_OPTIMIZE.off, Q_OPTIMIZE.len);
  return 0;
}

// ---------------- Exported Lifecycle Entry Points ----------------

export func init() {
  if (region_len(buf) < BUF_TOTAL) { region_new(buf, BUF_TOTAL); }
  if (region_len(aux) < AUX_TOTAL) { region_new(aux, AUX_TOTAL); }
  load_env_config();
  b_st64(ST_INIT, 1);
  b_st64(ST_LAST_GC, 0);
  b_st64(ST_LAST_MAINT, 0);
  b_st64(ST_DB, 0);
  return 0;
}

// RS #563: Startup DB maintenance — runs AFTER daemon.lock and BEFORE spawning children!
// Deliberately independent of RSALE_GC_DISABLED (which only disables P0 filesystem GC).
export func startup_db_maint(dd_len) {
  if (b_ld64(ST_INIT) == 0) { init(); }
  let now = c_time(0);
  b_st64(ST_NOW, now);
  b_st64(ST_LAST_MAINT, now);
  if (b_ld64(ST_MAINT_DIS) == 1) { return 0; }
  if (dd_len <= 1 || dd_len > 3800) { return -1; }

  let p = put_paths(P_DD, 0, dd_len);
  buf[p] = 0;
  b_st64(ST_DD_LEN, dd_len);

  let db_rc = db_open_rw(dd_len);
  if (db_rc != 1) { return 0; }
  let db = b_ld64(ST_DB);

  normalize_local_paths(db);
  migrate_auto_vacuum(dd_len, db);
  prune_conversation_deltas(db);
  expire_raw_payload_json(db);
  run_wal_vac_opt(db);

  db_close_if_open();
  return 0;
}

export func run_gc(dd_len) {
  if (b_ld64(ST_INIT) == 0) { init(); }
  if (b_ld64(ST_DISABLED) == 1) { return 0; }
  if (dd_len <= 1 || dd_len > 3800) { return -1; }

  let p = put_paths(P_DD, 0, dd_len);
  buf[p] = 0;
  b_st64(ST_DD_LEN, dd_len);
  let now = c_time(0);
  b_st64(ST_NOW, now);
  b_st64(ST_LAST_GC, now);

  let dd_fd = c_open(@buf(P_DD, dd_len + 1), O_DIR_NF, 0);
  if (dd_fd < 0) { return -1; }

  let db_rc = db_open_rw(dd_len);
  let db = db_rc == 1 ? b_ld64(ST_DB) : 0;

  // 1. google-maps-profiles orphan GC
  if (db != 0) { gc_scraper_profiles(dd_fd, db); }

  // 2. Migrate legacy attachments-spool/tg_thumb_* -> thumbs/
  migrate_legacy_tg_thumbs(dd_fd);

  // 3 & 4. attachments-spool orphan GC + LRU media cache cap
  if (db != 0) { gc_and_lru_spool(dd_fd, db); }

  db_close_if_open();

  // 5. thumbs/ 500-file LRU cap
  gc_thumbs_lru(dd_fd);

  // 6. Secondary cache TTL cleanup
  gc_open_cache_ttl(dd_fd);
  gc_exports_ttl(dd_fd);
  gc_prebak_ttl(dd_len);
  gc_logs_ttl(dd_fd);

  c_close(dd_fd);
  return 0;
}

export func periodic_tick() {
  if (b_ld64(ST_INIT) == 0) { return 0; }
  let dd_len = meta[20];
  if (dd_len <= 1 || dd_len > 3800) { return 0; }
  let now = c_time(0);
  let did = 0;

  // P0 periodic filesystem GC (default 24h, gated by RSALE_GC_DISABLED)
  if (b_ld64(ST_DISABLED) == 0) {
    let last_gc = b_ld64(ST_LAST_GC);
    let gc_int = b_ld64(ST_INTERVAL);
    if (last_gc == 0 || (now - last_gc) >= gc_int) {
      run_gc(dd_len);
      did = 1;
    }
  }

  // P1 periodic DB maintenance (default 6h, gated by RSALE_MAINT_DISABLED only)
  if (b_ld64(ST_MAINT_DIS) == 0) {
    let last_m = b_ld64(ST_LAST_MAINT);
    let m_int = b_ld64(ST_MAINT_INT);
    if (last_m == 0 || (now - last_m) >= m_int) {
      b_st64(ST_LAST_MAINT, now);
      let p = put_paths(P_DD, 0, dd_len);
      buf[p] = 0;
      b_st64(ST_DD_LEN, dd_len);
      if (db_open_rw(dd_len) == 1) {
        let db = b_ld64(ST_DB);
        prune_conversation_deltas(db);
        expire_raw_payload_json(db);
        run_wal_vac_opt(db);
        db_close_if_open();
      }
      did = 1;
    }
  }
  return did;
}

// RS #563: Graceful shutdown DB maintenance — runs AFTER all child workers have exited!
export func shutdown_maintenance() {
  if (b_ld64(ST_INIT) == 0 || b_ld64(ST_MAINT_DIS) == 1) { return 0; }
  let dd_len = meta[20];
  if (dd_len <= 1 || dd_len > 3800) { return 0; }
  let p = put_paths(P_DD, 0, dd_len);
  buf[p] = 0;
  b_st64(ST_DD_LEN, dd_len);
  if (db_open_rw(dd_len) == 1) {
    let db = b_ld64(ST_DB);
    run_wal_vac_opt(db);
    db_close_if_open();
  }
  return 0;
}
