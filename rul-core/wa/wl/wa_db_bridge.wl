module wa_db_bridge;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #385 M4a step (a): rustsale.db bridge for the pure-Rul WhatsApp worker.
// Regions: 0 new (wam.mem + sqlitx.* of the wa-rl stack). rustsale.db schema is owned by rustsale-rul-worker
// (58 tables): this module NEVER creates tables. It only (1) patches empty capabilities_json,
// (2) enforces Gate 0 B1 (legacy session store -> re-scan QR), (3) writes NDJSON lines to stdout.
region mem "wam.mem" 0 u8 67108864 import;
region io "wam.io" 1 u8 67108864 import;
region aux "wam.aux" 2 u8 4096 import;
region sql_h "sqlitx.handles" 3 i64 64 import;
region sql_s "sqlitx.sql" 4 u8 1048576 import;
region sql_b "sqlitx.buf" 5 u8 67108864 import;
region sql_n "sqlitx.null" 6 u8 16 import;

import wa_crypto::init(0) @mem,io,aux;
import wa_crypto::ensure(1) @mem,io,aux;
import wa_store::store_init(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_open(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_close(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import sqlitx::open(1) @sql_h,sql_s,sql_n;
import sqlitx::close(0) @sql_h;
import sqlitx::exec(1) @sql_h,sql_s,sql_n;
import sqlitx::wal_enable(0) @sql_h,sql_s,sql_n;
import sqlitx::prepare(2) @sql_h,sql_s,sql_n;
import sqlitx::bind_text(3) @sql_h,sql_b;
import sqlitx::bind_int64(3) @sql_h;
import sqlitx::step(1) @sql_h;
import sqlitx::finalize(1) @sql_h;
import sqlitx::column_text(2) @sql_h,sql_b;
import sqlitx::column_int64(2) @sql_h;
import sqlitx::busy_timeout(1) @sql_h;

ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;

// ---- static SQL (all values bound; no interpolation) ----
data Q_BEGIN str "BEGIN IMMEDIATE;";
data Q_COMMIT str "COMMIT;";
data Q_ROLLBACK str "ROLLBACK;";
data Q_ACCTS str "SELECT ca.id, ca.provider_account_key, ws.session_db_filename FROM channel_accounts ca JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id WHERE ca.channel = 'whatsapp' AND ca.enabled = 1 AND ws.is_valid = 1 ORDER BY ca.id LIMIT 64;";
data Q_CAPS str "UPDATE channel_accounts SET capabilities_json = ?1 WHERE channel = 'whatsapp' AND (capabilities_json IS NULL OR capabilities_json = '' OR capabilities_json = '{}');";
data Q_REAUTH_CA str "UPDATE channel_accounts SET connection_status = 'disconnected', last_error = ?1 WHERE id = ?2;";
data Q_REAUTH_WS str "UPDATE whatsapp_sessions SET is_valid = 0, last_error = 'legacy_store_v1_reauth_required' WHERE channel_account_id = ?1;";

// Gate 0 B1 user-facing message (UTF-8, kept verbatim from the decision record).
data M_REAUTH str "Cần quét lại mã QR 1 lần sau khi nâng cấp hệ thống (toàn bộ tin nhắn & khách hàng được giữ nguyên).";
// ConversationCapabilities::whatsapp() serialized (serde camelCase, struct order).
data J_CAPS str "{\"maxTextLength\":65536,\"maxAttachmentsPerBatch\":30,\"maxFileSizeBytes\":104857600,\"supportedImageTypes\":[\"image/jpeg\",\"image/png\",\"image/webp\",\"image/gif\"],\"supportedVideoTypes\":[\"video/mp4\",\"video/3gpp\",\"video/quicktime\"],\"supportedAudioTypes\":[\"audio/ogg\",\"audio/mp3\",\"audio/aac\",\"audio/m4a\",\"audio/opus\"],\"supportedDocTypes\":[\"application/vnd.openxmlformats-officedocument.wordprocessingml.document\",\"application/msword\",\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\",\"application/vnd.ms-excel\",\"application/vnd.openxmlformats-officedocument.presentationml.presentation\",\"application/vnd.ms-powerpoint\",\"application/pdf\",\"text/plain\",\"text/csv\",\"application/rtf\",\"text/rtf\",\"application/json\",\"application/xml\",\"text/xml\",\"application/zip\",\"application/x-zip-compressed\",\"application/vnd.rar\",\"application/x-rar\",\"application/x-rar-compressed\",\"application/x-7z-compressed\",\"application/x-tar\",\"application/gzip\",\"application/octet-stream\"],\"supportsStickers\":true,\"supportsQuoteReply\":true,\"supportsRecall\":true,\"recallWindowSeconds\":172800,\"supportsReactions\":true,\"reactions\":{\"read\":true,\"write\":true,\"supported\":[\"heart\",\"like\",\"haha\",\"wow\",\"cry\",\"angry\"]},\"forward\":{\"enabled\":true,\"maxTargets\":5},\"mentions\":{\"enabled\":true,\"maxPerMessage\":50,\"supportsAllMention\":false},\"quickTemplates\":{\"enabled\":true,\"maxTemplates\":500}}";
data E_INV_HEAD str "{\"event\":\"conversation-invalidated\",\"data\":{\"conversationId\":0,\"channel\":\"whatsapp\",\"reason\":\"account_status\"}}";
data S_DB_EXT str ".db";
data S_WAL str "-wal";
data S_SHM str "-shm";

include "prelude.wl";
include "wa_layout.wl";

const WADB_ERR_STATE = -80;
const WADB_ERR_PATH = -81;
const WADB_ERR_SQL = -82;
const WADB_ERR_IO = -83;
const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;

func cd2mem(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = cd[o + i]; i += 1; } return 0; }
func cd2sql(o, n) { let i = 0; while (i < n) { sql_s[i] = cd[o + i]; i += 1; } return n; }
func cd2sqlb(o, n) { let i = 0; while (i < n) { sql_b[i] = cd[o + i]; i += 1; } return n; }
func sqlb_wipe(n) { let i = 0; while (i < n) { sql_b[i] = 0; i += 1; } return 0; }

// ---- stdout NDJSON ----
// Writes mem[off..off+len) followed by '\n' (byte at off+len is overwritten). 0 ok / WADB_ERR_IO.
export func emit_line(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return WADB_ERR_IO; }
  mem[off + len] = 10;
  let tot = len + 1;
  let done = 0;
  while (done < tot) {
    let w = c_write(1, @mem(off + done, tot - done), tot - done);
    if (w <= 0) { return WADB_ERR_IO; }
    done += w;
  }
  return 0;
}

// ---- paths ----
// NUL-terminated copy of mem[src..src+n) into mem[dst..dst+n] (dst needs n+1 bytes).
func path_z(dst, src, n) { cpy(dst, src, n); mem[dst + n] = 0; return 0; }

func path_ok(off, n) {
  if (n <= 0 || n >= 4000) { return 0; }
  let i = 0;
  while (i < n) { if (mem[off + i] == 0) { return 0; } i += 1; }
  return 1;
}

// A session filename must be a plain basename: no '/', no "..", no NUL, <= 255 B, ends with ".db".
func fname_ok(off, n) {
  if (n < 4 || n > 255) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[off + i];
    if (c == 0 || c == 47 || c == 92) { return 0; }
    if (i + 1 < n && c == 46 && mem[off + i + 1] == 46) { return 0; }
    i += 1;
  }
  if (mem[off + n - 3] != 46 || mem[off + n - 2] != 100 || mem[off + n - 1] != 98) { return 0; }
  if (mem[off] == 46) { return 0; }
  return 1;
}

func file_exists(p, n) {
  path_z(L_TMP2, p, n);
  return c_access(@mem(L_TMP2, n + 1), 0) == 0;
}

func unlink_path(p, n) {
  path_z(L_TMP2, p, n);
  c_unlink(@mem(L_TMP2, n + 1));
  return 0;
}

// ---- lifecycle ----
// Main writes dirs at L_DATA_DIR/L_SESS_DIR/L_DB_PATH, then calls set_paths(dd_len, sd_len, db_len).
export func init() {
  if (region_len(mem) < 0x10000) { wa_crypto::init(); }
  if (wa_crypto::ensure(WB_END) < 0) { return WADB_ERR_STATE; }
  if (wa_store::store_init(0, 0) < 0) { return WADB_ERR_STATE; }
  st64le(ST_DD_LEN, 0); st64le(ST_SD_LEN, 0); st64le(ST_DB_LEN, 0);
  st64le(ST_DB_OPEN, 0); st64le(ST_REAUTH, 0);
  st64le(ST_INIT, 1);
  return 0;
}

export func set_paths(dd_len, sd_len, db_len, z) {
  if (ld64le(ST_INIT) != 1) { return WADB_ERR_STATE; }
  if (!path_ok(L_DATA_DIR, dd_len) || !path_ok(L_SESS_DIR, sd_len) || !path_ok(L_DB_PATH, db_len)) { return WADB_ERR_PATH; }
  st64le(ST_DD_LEN, dd_len); st64le(ST_SD_LEN, sd_len); st64le(ST_DB_LEN, db_len);
  return 0;
}

// Opens rustsale.db: WAL + busy_timeout=5000. Never creates schema.
export func db_open() {
  if (ld64le(ST_INIT) != 1 || ld64le(ST_DB_LEN) <= 0) { return WADB_ERR_STATE; }
  if (ld64le(ST_DB_OPEN) != 0) { return 0; }
  let n = ld64le(ST_DB_LEN);
  let i = 0;
  while (i < n) { sql_s[i] = mem[L_DB_PATH + i]; i += 1; }
  let rc = sqlitx::open(n);
  if (rc != SQLITE_OK) { return WADB_ERR_SQL; }
  sqlitx::busy_timeout(5000);
  if (sqlitx::wal_enable() != SQLITE_OK) { sqlitx::close(); return WADB_ERR_SQL; }
  st64le(ST_DB_OPEN, 1);
  return 0;
}

export func db_close() {
  if (ld64le(ST_DB_OPEN) != 0) { sqlitx::close(); }
  st64le(ST_DB_OPEN, 0);
  return 0;
}

func exec_cd(o, n) { cd2sql(o, n); return sqlitx::exec(n) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
func prep_cd(o, n, slot) { cd2sql(o, n); return sqlitx::prepare(n, slot) == SQLITE_OK ? 0 : WADB_ERR_SQL; }

// Boot patch (supervisor.rs:654-709 parity): fill empty/'{}' capabilities_json of WhatsApp accounts.
export func patch_capabilities() {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_CAPS.off, Q_CAPS.len, 1);
  if (r >= 0) {
    cd2sqlb(J_CAPS.off, J_CAPS.len);
    r = sqlitx::bind_text(1, 1, J_CAPS.len) == SQLITE_OK ? 0 : WADB_ERR_SQL;
    sqlb_wipe(J_CAPS.len);
  }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  return exec_cd(Q_COMMIT.off, Q_COMMIT.len);
}

// ---- Gate 0 B1 ----
// Read enabled+valid WhatsApp accounts into L_ACCT rows; returns row count (0..64) or <0.
func load_accounts() {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (prep_cd(Q_ACCTS.off, Q_ACCTS.len, 1) < 0) { return WADB_ERR_SQL; }
  let n = 0;
  while (n < ACCT_MAX) {
    let sr = sqlitx::step(1);
    if (sr != SQLITE_ROW) { break; }
    let row = L_ACCT + n * ACCT_ROW;
    st64le(row, sqlitx::column_int64(1, 0));
    let kl = sqlitx::column_text(1, 1);
    if (kl < 0 || kl > 200) { kl = 0; }
    cpy_sqlb(row + 280, kl);
    st64le(row + 272, kl);
    let fl = sqlitx::column_text(1, 2);
    if (fl < 0 || fl > 255) { fl = 0; }
    cpy_sqlb(row + 16, fl);
    st64le(row + 8, fl);
    n += 1;
  }
  sqlitx::finalize(1);
  return n;
}

func cpy_sqlb(dst, n) { let i = 0; while (i < n) { mem[dst + i] = sql_b[i]; i += 1; } sqlb_wipe(n); return 0; }

// Builds <sessions dir>/<fn> into L_TMP1; returns its length.
func session_path(fn_off, fn_len) {
  let sd = ld64le(ST_SD_LEN);
  if (sd + 1 + fn_len > 3900) { return 0; }
  cpy(L_TMP1, L_SESS_DIR, sd);
  mem[L_TMP1 + sd] = 47;
  cpy(L_TMP1 + sd + 1, fn_off, fn_len);
  return sd + 1 + fn_len;
}

func append_str(dst, o, n) { cd2mem(dst, o, n); return dst + n; }

// Delete session_<key>.db + -wal + -shm and flip DB state; emits conversation-invalidated. 0 ok / <0.
func reauth_account(acct_id, fn_off, fn_len) {
  let pl = session_path(fn_off, fn_len);
  unlink_path(L_TMP1, pl);
  append_str(L_TMP1 + pl, S_WAL.off, S_WAL.len); unlink_path(L_TMP1, pl + 4);
  append_str(L_TMP1 + pl, S_SHM.off, S_SHM.len); unlink_path(L_TMP1, pl + 4);

  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_REAUTH_CA.off, Q_REAUTH_CA.len, 1);
  if (r >= 0) {
    cd2sqlb(M_REAUTH.off, M_REAUTH.len);
    r = sqlitx::bind_text(1, 1, M_REAUTH.len) == SQLITE_OK ? 0 : WADB_ERR_SQL;
    sqlb_wipe(M_REAUTH.len);
  }
  if (r >= 0) { r = sqlitx::bind_int64(1, 2, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r >= 0) { r = prep_cd(Q_REAUTH_WS.off, Q_REAUTH_WS.len, 2); }
  if (r >= 0) { r = sqlitx::bind_int64(2, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { return WADB_ERR_SQL; }

  let el = E_INV_HEAD.len;
  cd2mem(L_EVT, E_INV_HEAD.off, el);
  emit_line(L_EVT, el);
  return 0;
}

// Boot-time legacy-store check for every enabled+valid WhatsApp account.
// Returns the number of accounts moved to re-auth (>=0) or <0 on a hard error.
export func boot_check_sessions() {
  if (ld64le(ST_INIT) != 1 || ld64le(ST_SD_LEN) <= 0) { return WADB_ERR_STATE; }
  let n = load_accounts();
  db_close();
  if (n < 0) { return n; }
  let moved = 0;
  let i = 0;
  while (i < n) {
    let row = L_ACCT + i * ACCT_ROW;
    let id = ld64le(row);
    let fl = ld64le(row + 8);
    if (fname_ok(row + 16, fl)) {
      let pl = session_path(row + 16, fl);
      // Never let store_open create a fresh DB for a missing file.
      if (pl > 0 && file_exists(L_TMP1, pl)) {
        path_z(L_TMP2, L_TMP1, pl);
        let rc = wa_store::store_open(sp_mk(L_TMP2, pl), 0);
        wa_store::store_close();
        if (rc == -40) {
          if (reauth_account(id, row + 16, fl) == 0) { moved += 1; }
        }
      }
    }
    i += 1;
  }
  db_close();
  st64le(ST_REAUTH, moved);
  return moved;
}
