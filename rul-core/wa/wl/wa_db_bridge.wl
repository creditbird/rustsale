module wa_db_bridge;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #385 M4a step (a): rustsale.db bridge for the pure-Rul WhatsApp worker.
// Regions: 0 new (wam.mem + sqlitx.* of the wa-rl stack). rustsale.db schema is owned by rustsale-rul-worker
// (58 tables): this module NEVER creates tables. It only (1) patches empty capabilities_json,
// (2) enforces Gate 0 B1 (legacy session store -> re-scan QR), (3) writes NDJSON lines to stdout.
region mem "wam.mem" 0 u8 167772160 import;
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
import sqlitx::bind_null(2) @sql_h;

ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;
ffi c_rename "libc.so.6" "rename" (nul, nul) -> i32;

// ---- static SQL (all values bound; no interpolation) ----
data Q_BEGIN str "BEGIN IMMEDIATE;";
data Q_COMMIT str "COMMIT;";
data Q_ROLLBACK str "ROLLBACK;";
data Q_ACCTS str "SELECT ca.id, ca.provider_account_key, ws.session_db_filename FROM channel_accounts ca JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id WHERE ca.channel = 'whatsapp' AND ca.enabled = 1 AND ws.is_valid = 1 ORDER BY ca.id LIMIT 64;";
data Q_ACCTS_ACC str "SELECT ca.id, ca.provider_account_key, ws.session_db_filename FROM channel_accounts ca JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id WHERE ca.id = ?1 AND ca.channel = 'whatsapp' AND ca.enabled = 1 AND ws.is_valid = 1 LIMIT 1;";
data Q_CAPS str "UPDATE channel_accounts SET capabilities_json = ?1 WHERE channel = 'whatsapp' AND (capabilities_json IS NULL OR capabilities_json = '' OR capabilities_json = '{}');";
data Q_REAUTH_CA str "UPDATE channel_accounts SET connection_status = 'disconnected', last_error = ?1 WHERE id = ?2;";
data Q_REAUTH_WS str "UPDATE whatsapp_sessions SET is_valid = 0, last_error = 'legacy_store_v1_reauth_required' WHERE channel_account_id = ?1;";

// Gate 0 B1 user-facing message (UTF-8, kept verbatim from the decision record).
data M_REAUTH hex "43e1baa76e207175c3a974206ce1baa169206dc3a32051522031206ce1baa76e20736175206b6869206ec3a26e672063e1baa5702068e1bb87207468e1bb916e672028746fc3a06e2062e1bb992074696e206e68e1baaf6e2026206b68c3a163682068c3a06e6720c491c6b0e1bba363206769e1bbaf206e677579c3aa6e292e";
// ConversationCapabilities::whatsapp() serialized (serde camelCase, struct order).
data J_CAPS str "{\"maxTextLength\":65536,\"maxAttachmentsPerBatch\":30,\"maxFileSizeBytes\":104857600,\"supportedImageTypes\":[\"image/jpeg\",\"image/png\",\"image/webp\",\"image/gif\"],\"supportedVideoTypes\":[\"video/mp4\",\"video/3gpp\",\"video/quicktime\"],\"supportedAudioTypes\":[\"audio/ogg\",\"audio/mp3\",\"audio/aac\",\"audio/m4a\",\"audio/opus\"],\"supportedDocTypes\":[\"application/vnd.openxmlformats-officedocument.wordprocessingml.document\",\"application/msword\",\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\",\"application/vnd.ms-excel\",\"application/vnd.openxmlformats-officedocument.presentationml.presentation\",\"application/vnd.ms-powerpoint\",\"application/pdf\",\"text/plain\",\"text/csv\",\"application/rtf\",\"text/rtf\",\"application/json\",\"application/xml\",\"text/xml\",\"application/zip\",\"application/x-zip-compressed\",\"application/vnd.rar\",\"application/x-rar\",\"application/x-rar-compressed\",\"application/x-7z-compressed\",\"application/x-tar\",\"application/gzip\",\"application/octet-stream\"],\"supportsStickers\":true,\"supportsQuoteReply\":true,\"supportsRecall\":true,\"recallWindowSeconds\":172800,\"supportsReactions\":true,\"reactions\":{\"read\":true,\"write\":true,\"supported\":[\"heart\",\"like\",\"haha\",\"wow\",\"cry\",\"angry\"]},\"forward\":{\"enabled\":true,\"maxTargets\":5},\"mentions\":{\"enabled\":true,\"maxPerMessage\":50,\"supportsAllMention\":false},\"quickTemplates\":{\"enabled\":true,\"maxTemplates\":500}}";
data E_INV_HEAD str "{\"event\":\"conversation-invalidated\",\"data\":{\"conversationId\":0,\"channel\":\"whatsapp\",\"reason\":\"account_status\"}}";
data Q_UPS_CA str "INSERT INTO channel_accounts (channel, provider_account_key, display_name, avatar_url, enabled, connection_status, last_connected_at, last_error, capabilities_json, created_at, updated_at) VALUES ('whatsapp', ?1, ?2, NULL, 1, 'connected', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL, ?3, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel, provider_account_key) DO UPDATE SET display_name = COALESCE(excluded.display_name, channel_accounts.display_name), enabled = 1, connection_status = 'connected', last_connected_at = excluded.last_connected_at, last_error = NULL, capabilities_json = ?3, updated_at = excluded.updated_at;";
data Q_SEL_CA str "SELECT id FROM channel_accounts WHERE channel = 'whatsapp' AND provider_account_key = ?1;";
data Q_UPS_WS str "INSERT INTO whatsapp_sessions (channel_account_id, account_key, phone_number, lid, push_name, avatar_url, session_db_filename, is_valid, last_connected_at, last_error, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id) DO UPDATE SET account_key = excluded.account_key, phone_number = excluded.phone_number, lid = COALESCE(excluded.lid, whatsapp_sessions.lid), push_name = COALESCE(excluded.push_name, whatsapp_sessions.push_name), session_db_filename = excluded.session_db_filename, is_valid = 1, last_connected_at = excluded.last_connected_at, last_error = NULL, updated_at = excluded.updated_at;";
data Q_SEL_FN str "SELECT session_db_filename FROM whatsapp_sessions WHERE channel_account_id = ?1;";
data Q_DIS_CA str "UPDATE channel_accounts SET connection_status = 'disconnected', enabled = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'whatsapp';";
data Q_DIS_WS str "UPDATE whatsapp_sessions SET is_valid = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel_account_id = ?1;";
data Q_PICK str "SELECT ca.id, ws.session_db_filename FROM channel_accounts ca JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id WHERE ca.channel = 'whatsapp' AND ca.enabled = 1 AND ca.connection_status IN ('connected','synced') AND ws.is_valid = 1 ORDER BY ca.id DESC LIMIT 1;";
data Q_PICK_ACC str "SELECT ca.id, ws.session_db_filename FROM channel_accounts ca JOIN whatsapp_sessions ws ON ws.channel_account_id = ca.id WHERE ca.id = ?1 AND ca.channel = 'whatsapp' AND ca.enabled = 1 AND ca.connection_status IN ('connected','synced') AND ws.is_valid = 1 LIMIT 1;";
data Q_LO_CA str "UPDATE channel_accounts SET connection_status = 'disconnected', last_error = 'logged_out', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'whatsapp';";
data Q_LO_WS str "UPDATE whatsapp_sessions SET is_valid = 0, last_error = 'logged_out', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel_account_id = ?1;";
data S_DB_EXT str ".db";
data S_WAL str "-wal";
data S_SHM str "-shm";

include "prelude.wl";
include "wa_layout.wl";
include "wa_json.wl";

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

// Opens rustsale.db: busy_timeout=5000 + full RS #563 8-PRAGMA batch (via sqlitx::wal_enable). Never creates schema.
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
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0) {
    if (prep_cd(Q_ACCTS_ACC.off, Q_ACCTS_ACC.len, 1) < 0) { return WADB_ERR_SQL; }
    if (sqlitx::bind_int64(1, 1, pin) != SQLITE_OK) { sqlitx::finalize(1); return WADB_ERR_SQL; }
  } else {
    if (prep_cd(Q_ACCTS.off, Q_ACCTS.len, 1) < 0) { return WADB_ERR_SQL; }
  }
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

  ing_emit_inv_acc(0, acct_id, XO_R_ACCT.off, XO_R_ACCT.len);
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
          db_close();   // sqlitx has a single connection: release rustsale.db before the next store_open
        }
      }
    }
    i += 1;
  }
  db_close();
  st64le(ST_REAUTH, moved);
  return moved;
}

// ======================= step (b): login upsert / disconnect / fs helpers =======================

// Bind text span (mem off,len) to slot/idx via sqlitx.buf; len 0 -> NULL. 0 ok / WADB_ERR_SQL.
func bind_span(slot, idx, off, len) {
  if (len <= 0) { return sqlitx::bind_null(slot, idx) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (len > 60000) { return WADB_ERR_SQL; }
  let i = 0;
  while (i < len) { sql_b[i] = mem[off + i]; i += 1; }
  let rc = sqlitx::bind_text(slot, idx, len);
  sqlb_wipe(len);
  return rc == SQLITE_OK ? 0 : WADB_ERR_SQL;
}

// rec (L_REC): +0 key span, +8 phone span, +16 lid span, +24 push span, +32 session filename span (offset<<32|len).
// Upserts channel_accounts + whatsapp_sessions in one BEGIN IMMEDIATE (login.rs:482-545 parity). Returns account id / <0.
export func db_login_upsert(rec) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let ks = ld64le(rec); let ps = ld64le(rec + 8); let ls = ld64le(rec + 16);
  let ns = ld64le(rec + 24); let fs = ld64le(rec + 32);
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_UPS_CA.off, Q_UPS_CA.len, 1);
  if (r >= 0) { r = bind_span(1, 1, sp_off(ks), sp_len(ks)); }
  if (r >= 0) { r = bind_span(1, 2, sp_off(ns), sp_len(ns)); }
  if (r >= 0) {
    cd2sqlb(J_CAPS.off, J_CAPS.len);
    r = sqlitx::bind_text(1, 3, J_CAPS.len) == SQLITE_OK ? 0 : WADB_ERR_SQL;
    sqlb_wipe(J_CAPS.len);
  }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  let id = 0 - 1;
  if (r >= 0) { r = prep_cd(Q_SEL_CA.off, Q_SEL_CA.len, 2); }
  if (r >= 0) { r = bind_span(2, 1, sp_off(ks), sp_len(ks)); }
  if (r >= 0) {
    if (sqlitx::step(2) == SQLITE_ROW) { id = sqlitx::column_int64(2, 0); } else { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(2);
  if (r >= 0) { r = prep_cd(Q_UPS_WS.off, Q_UPS_WS.len, 3); }
  if (r >= 0) { r = sqlitx::bind_int64(3, 1, id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = bind_span(3, 2, sp_off(ks), sp_len(ks)); }
  if (r >= 0) { r = bind_span(3, 3, sp_off(ps), sp_len(ps)); }
  if (r >= 0) { r = bind_span(3, 4, sp_off(ls), sp_len(ls)); }
  if (r >= 0) { r = bind_span(3, 5, sp_off(ns), sp_len(ns)); }
  if (r >= 0) { r = bind_span(3, 6, sp_off(fs), sp_len(fs)); }
  if (r >= 0) { r = sqlitx::step(3) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(3);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { return WADB_ERR_SQL; }
  return id;
}

// supervisor.disconnect_account parity: delete session db (+wal/shm), enabled=0 + disconnected, is_valid=0. 0 / <0.
export func db_disconnect_account(acct_id) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let fl = 0;
  let r = prep_cd(Q_SEL_FN.off, Q_SEL_FN.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) {
    if (sqlitx::step(1) == SQLITE_ROW) {
      fl = sqlitx::column_text(1, 0);
      if (fl < 0 || fl > 255) { fl = 0; }
      cpy_sqlb(L_TMP2 + 2048, fl);
    }
  }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  r = prep_cd(Q_DIS_CA.off, Q_DIS_CA.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r >= 0) { r = prep_cd(Q_DIS_WS.off, Q_DIS_WS.len, 2); }
  if (r >= 0) { r = sqlitx::bind_int64(2, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  ax_purge_rows(acct_id);
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { return WADB_ERR_SQL; }
  if (fl > 0 && fname_ok(L_TMP2 + 2048, fl)) {
    let pl = session_path(L_TMP2 + 2048, fl);
    if (pl > 0) { unlink_family(L_TMP1, pl); }
  }
  return 0;
}

// Delete <path>, <path>-wal, <path>-shm. Path bytes at p (copied to L_TMP2 scratch internally).
// Caller must not pass p inside L_TMP2[0..4096).
export func unlink_family(p, n) {
  if (n <= 0 || n > 1000) { return WADB_ERR_PATH; }
  unlink_path(p, n);
  cpy(L_TMP2 + 3000, p, n);
  append_str(L_TMP2 + 3000 + n, S_WAL.off, S_WAL.len);
  unlink_path(L_TMP2 + 3000, n + 4);
  append_str(L_TMP2 + 3000 + n, S_SHM.off, S_SHM.len);
  unlink_path(L_TMP2 + 3000, n + 4);
  return 0;
}

export func fs_exists(p, n) {
  if (n <= 0 || n > 3900) { return 0; }
  return file_exists(p, n);
}

// rename(a, b) for two plain paths of lengths an/bn stored at L_TMP1 and L_TMP2+? : both passed as spans.
export func fs_rename(a_span, b_span) {
  let ao = sp_off(a_span); let al = sp_len(a_span);
  let bo = sp_off(b_span); let bl = sp_len(b_span);
  if (!path_ok(ao, al) || !path_ok(bo, bl)) { return WADB_ERR_PATH; }
  path_z(L_TMP2 + 1024, ao, al);
  path_z(L_TMP2 + 2048, bo, bl);
  if (al > 1000 || bl > 1000) { return WADB_ERR_PATH; }
  return c_rename(@mem(L_TMP2 + 1024, al + 1), @mem(L_TMP2 + 2048, bl + 1)) == 0 ? 0 : WADB_ERR_IO;
}

// ======================= step 3: persistent supervisor =======================
// First enabled WhatsApp account with a valid session and connection_status connected|synced (newest id first).
// out (wam.mem): +0 account id, +8 filename length, +16 filename bytes (<= 255). Returns account id, 0 when none, <0 on error.
export func db_pick_account(out) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0) {
    if (prep_cd(Q_PICK_ACC.off, Q_PICK_ACC.len, 1) < 0) { return WADB_ERR_SQL; }
    if (sqlitx::bind_int64(1, 1, pin) != SQLITE_OK) { sqlitx::finalize(1); return WADB_ERR_SQL; }
  } else {
    if (prep_cd(Q_PICK.off, Q_PICK.len, 1) < 0) { return WADB_ERR_SQL; }
  }
  let id = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    let fl = 0;
    id = sqlitx::column_int64(1, 0);
    fl = sqlitx::column_text(1, 1);
    if (fl < 0 || fl > 255) { fl = 0; }
    cpy_sqlb(out + 16, fl);
    st64le(out, id);
    st64le(out + 8, fl);
    if (fl == 0) { id = 0; }
  }
  sqlitx::finalize(1);
  return id;
}

// 401 logged_out: connection_status='disconnected' (enabled stays 1), whatsapp_sessions.is_valid=0, conversation-invalidated.
export func db_logged_out(acct_id) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = prep_cd(Q_LO_CA.off, Q_LO_CA.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r >= 0) { r = prep_cd(Q_LO_WS.off, Q_LO_WS.len, 2); }
  if (r >= 0) { r = sqlitx::bind_int64(2, 1, acct_id) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(2);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  ax_purge_rows(acct_id);
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { return WADB_ERR_SQL; }
  ing_emit_inv_acc(0, acct_id, XO_R_ACCT.off, XO_R_ACCT.len);
  return 0;
}

include "wa_ingest.wl";
include "wa_outdb.wl";
include "wa_campdb.wl";
include "wa_avdb.wl";
include "wa_astdb.wl";
include "wa_meddb.wl";
include "wa_retdb.wl";
