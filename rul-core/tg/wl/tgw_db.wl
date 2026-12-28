module tgw_db_bridge;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #499 M4: stdout + rustsale.db bridge of the pure-Rul Telegram worker (rsale-tg-worker).
// Owns all SQLite access for Telegram accounts, checkpoints/peer hashes, inbound sync (tgw_ingest.wl), and outbox (tgw_outdb.wl).
// NEVER creates permanent tables (schema is owned by rsale-rul-worker; CHECK widening is handled by tgw_mig.wl).
region mem "tgm.mem" 0 u8 67108864 import;
region io "tgm.io" 1 u8 67108864 import;
region aux "tgm.aux" 2 u8 4096 import;
region sql_h "sqlitx.handles" 3 i64 64 import;
region sql_s "sqlitx.sql" 4 u8 1048576 import;
region sql_b "sqlitx.buf" 5 u8 67108864 import;
region sql_n "sqlitx.null" 6 u8 16 import;

import sqlitx::init(0) @sql_h,sql_s,sql_b,sql_n;
import sqlitx::open(1) @sql_h,sql_s,sql_n;
import sqlitx::close(0) @sql_h;
import sqlitx::exec(1) @sql_h,sql_s,sql_n;
import sqlitx::wal_enable(0) @sql_h,sql_s,sql_n;
import sqlitx::prepare(2) @sql_h,sql_s,sql_n;
import sqlitx::bind_text(3) @sql_h,sql_b;
import sqlitx::bind_int64(3) @sql_h;
import sqlitx::bind_null(2) @sql_h;
import sqlitx::step(1) @sql_h;
import sqlitx::finalize(1) @sql_h;
import sqlitx::column_text(2) @sql_h,sql_b;
import sqlitx::column_int64(2) @sql_h;
import sqlitx::busy_timeout(1) @sql_h;

ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;

data Q_BEGIN str "BEGIN IMMEDIATE;";
data Q_COMMIT str "COMMIT;";
data Q_ROLLBACK str "ROLLBACK;";
// RS #563: All 8 standard SQLite PRAGMAs (busy_timeout=5000, WAL, synchronous=NORMAL,
// cache_size=-16000, temp_store=MEMORY, mmap_size=134217728, wal_autocheckpoint=1000,
// foreign_keys=ON) are applied atomically by sqlitx::wal_enable().
data J_TG_CAPS str "{\"maxTextLength\":4096,\"maxAttachmentsPerBatch\":10,\"maxFileSizeBytes\":2097152000,\"supportedImageTypes\":[\"image/jpeg\",\"image/png\",\"image/webp\",\"image/gif\"],\"supportedVideoTypes\":[\"video/mp4\",\"video/quicktime\"],\"supportedAudioTypes\":[\"audio/ogg\",\"audio/mpeg\",\"audio/mp4\",\"audio/aac\"],\"supportedDocTypes\":[\"application/pdf\",\"text/plain\",\"text/csv\",\"application/zip\",\"application/octet-stream\"],\"supportsStickers\":true,\"supportsQuoteReply\":true,\"supportsRecall\":true,\"recallWindowSeconds\":0,\"supportsReactions\":true,\"reactions\":{\"read\":true,\"write\":true,\"supported\":[\"heart\",\"like\",\"haha\",\"wow\",\"cry\",\"angry\"]},\"forward\":{\"enabled\":true,\"maxTargets\":5},\"mentions\":{\"enabled\":true,\"maxPerMessage\":50,\"supportsAllMention\":false},\"quickTemplates\":{\"enabled\":true,\"maxTemplates\":500}}";
data Q_UPS_CA str "INSERT INTO channel_accounts (channel, provider_account_key, display_name, avatar_url, enabled, connection_status, last_connected_at, last_error, capabilities_json, self_external_id, created_at, updated_at) VALUES ('telegram', ?1, ?2, NULL, 1, 'connected', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL, ?3, ?4, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel, provider_account_key) DO UPDATE SET display_name = COALESCE(NULLIF(excluded.display_name, ''), channel_accounts.display_name), enabled = 1, connection_status = 'connected', last_connected_at = excluded.last_connected_at, last_error = NULL, capabilities_json = ?3, self_external_id = COALESCE(NULLIF(excluded.self_external_id, ''), channel_accounts.self_external_id), updated_at = excluded.updated_at;";
data Q_SEL_CA str "SELECT id FROM channel_accounts WHERE channel = 'telegram' AND provider_account_key = ?1 LIMIT 1;";
data Q_UPS_CP str "INSERT INTO channel_sync_checkpoints (channel_account_id, scope, cursor, last_success_at, updated_at) VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(channel_account_id, scope) DO UPDATE SET cursor = excluded.cursor, last_success_at = excluded.last_success_at, updated_at = excluded.updated_at;";
data Q_SEL_CP str "SELECT cursor FROM channel_sync_checkpoints WHERE channel_account_id = ?1 AND scope = ?2 LIMIT 1;";
data Q_DEL_CP str "DELETE FROM channel_sync_checkpoints WHERE channel_account_id = ?1 AND scope = ?2;";
data Q_PICK str "SELECT ca.id, COALESCE(CAST(ca.self_external_id AS INTEGER), 0), cp.cursor FROM channel_accounts ca JOIN channel_sync_checkpoints cp ON cp.channel_account_id = ca.id AND cp.scope = 'telegram_session' WHERE ca.channel = 'telegram' AND ca.enabled = 1 AND ca.connection_status IN ('connected', 'synced') AND cp.cursor IS NOT NULL AND cp.cursor <> '' ORDER BY ca.id DESC LIMIT 1;";
data Q_PICK_ACC str "SELECT ca.id, COALESCE(CAST(ca.self_external_id AS INTEGER), 0), cp.cursor FROM channel_accounts ca JOIN channel_sync_checkpoints cp ON cp.channel_account_id = ca.id AND cp.scope = 'telegram_session' WHERE ca.id = ?1 AND ca.channel = 'telegram' AND ca.enabled = 1 AND ca.connection_status IN ('connected', 'synced') AND cp.cursor IS NOT NULL AND cp.cursor <> '' LIMIT 1;";
data Q_SET_CONN str "UPDATE channel_accounts SET connection_status = 'connected', last_connected_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'telegram';";
data Q_SET_DISC str "UPDATE channel_accounts SET connection_status = 'disconnected', enabled = 0, last_error = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'telegram';";
data Q_SET_INV str "UPDATE channel_accounts SET connection_status = 'invalid', last_error = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1 AND channel = 'telegram';";
data Q_LIST_ACCTS str "SELECT COALESCE(json_group_array(json(j)), '[]') FROM (SELECT json_object('id', ca.id, 'provider_account_key', ca.provider_account_key, 'display_name', ca.display_name, 'phone_number', (SELECT cp.cursor FROM channel_sync_checkpoints cp WHERE cp.channel_account_id = ca.id AND cp.scope = 'telegram_phone' LIMIT 1), 'connection_status', ca.connection_status, 'self_external_id', ca.self_external_id) AS j FROM channel_accounts ca WHERE ca.channel = 'telegram' AND ca.enabled = 1 AND ca.connection_status IN ('connected', 'synced') ORDER BY ca.id ASC);";
data S_CP_SESS str "telegram_session";
data S_CP_PHONE str "telegram_phone";
data S_CP_PEER str "peer:";
data S_TG_PFX str "tg_";
data S_TG_NAME str "Telegram";

include "tgw_prelude.wl";
include "tgw_layout.wl";
include "tgw_json.wl";

const TGDB_ERR_IO = -10;
const TGDB_ERR_SQL = -82;
const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;

func cd2sql(o, n) { let i = 0; while (i < n) { sql_s[i] = cd[o + i]; i += 1; } return n; }
func cd2sqlb(o, n) { let i = 0; while (i < n) { sql_b[i] = cd[o + i]; i += 1; } return n; }
func mem2sqlb(o, n) { let i = 0; while (i < n) { sql_b[i] = mem[o + i]; i += 1; } return n; }
func sqlb_wipe(n) { let i = 0; while (i < n) { sql_b[i] = 0; i += 1; } return 0; }
func cpy_sqlb(dst, n) { let i = 0; while (i < n) { mem[dst + i] = sql_b[i]; i += 1; } sqlb_wipe(n); return 0; }
func exec_cd(o, n) { cd2sql(o, n); return sqlitx::exec(n) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
func prep_cd(o, n, slot) { cd2sql(o, n); return sqlitx::prepare(n, slot) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }

func bind_span(slot, idx, off, len) {
  if (off == 0 || len <= 0) { return sqlitx::bind_null(slot, idx) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
  mem2sqlb(off, len);
  let r = sqlitx::bind_text(slot, idx, len) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  sqlb_wipe(len);
  return r;
}

// ---- stdout NDJSON ----
// Writes mem[off..off+len) followed by '\n' (byte at off+len is overwritten). 0 ok / TGDB_ERR_IO.
export func emit_line(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return TGDB_ERR_IO; }
  mem[off + len] = 10;
  let tot = len + 1;
  let done = 0;
  while (done < tot) {
    let w = c_write(1, @mem(off + done, tot - done), tot - done);
    if (w <= 0) { return TGDB_ERR_IO; }
    done += w;
  }
  return 0;
}

// 1 when the NUL-terminated path at mem[off..off+len] exists.
export func fs_exists(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return 0; }
  mem[off + len] = 0;
  return c_access(@mem(off, len + 1), 0) == 0 ? 1 : 0;
}

// unlink the NUL-terminated path at mem[off..off+len]; 0 ok / -1.
export func fs_unlink(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return -1; }
  mem[off + len] = 0;
  return c_unlink(@mem(off, len + 1)) == 0 ? 0 : -1;
}

// ---- SQLite connection lifecycle (never creates rustsale.db) ----
export func db_open() {
  if (ld64le(ST_DBOPEN) != 0) { return 0; }
  let n = ld64le(ST_DBLEN);
  if (n <= 0 || n > 3800) { return TGDB_ERR_SQL; }
  if (fs_exists(L_DB_PATH, n) != 1) { return TGDB_ERR_SQL; }
  if (ld64le(ST_SQLINIT) == 0) { sqlitx::init(); st64le(ST_SQLINIT, 1); }
  let i = 0;
  while (i < n) { sql_s[i] = mem[L_DB_PATH + i]; i += 1; }
  if (sqlitx::open(n) != SQLITE_OK) { return TGDB_ERR_SQL; }
  sqlitx::busy_timeout(5000);
  if (sqlitx::wal_enable() != SQLITE_OK) { sqlitx::close(); return TGDB_ERR_SQL; }
  st64le(ST_DBOPEN, 1);
  return 0;
}

export func db_close() {
  if (ld64le(ST_DBOPEN) != 0) { sqlitx::close(); }
  st64le(ST_DBOPEN, 0);
  return 0;
}

func cp_set(acc, sc_sp, cur_sp) {
  if (prep_cd(Q_UPS_CP.off, Q_UPS_CP.len, 2) < 0) { return TGDB_ERR_SQL; }
  let r = sqlitx::bind_int64(2, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
  if (r >= 0) { r = bind_span(2, 2, sp_off(sc_sp), sp_len(sc_sp)); }
  if (r >= 0) { r = bind_span(2, 3, sp_off(cur_sp), sp_len(cur_sp)); }
  if (r >= 0) { r = sqlitx::step(2) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(2);
  return r;
}

// Upserts channel_accounts + telegram_session (+ optional telegram_phone) after Telegram login.
// Returns account_id (> 0) or < 0.
export func db_login_upsert(uid, phone_sp, name_sp, sess_sp) {
  if (uid <= 0) { return TGDB_ERR_SQL; }
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  // key = "tg_<uid>" at L_SQL_TMP, uid_str = "<uid>" at L_SQL_TMP+64, dname at L_SQL_TMP+128
  let kp = ap_cd(L_SQL_TMP, S_TG_PFX.off, S_TG_PFX.len);
  kp = ap_i(kp, uid);
  let klen = kp - L_SQL_TMP;
  let up = ap_i(L_SQL_TMP + 64, uid);
  let ulen = up - (L_SQL_TMP + 64);
  let dno = sp_off(name_sp); let dnl = sp_len(name_sp);
  if (dnl <= 0) { dno = sp_off(phone_sp); dnl = sp_len(phone_sp); }
  if (dnl <= 0) {
    let dp = ap_cd(L_SQL_TMP + 128, S_TG_NAME.off, S_TG_NAME.len);
    mem[dp] = 32; dp += 1;
    dp = ap_i(dp, uid);
    dno = L_SQL_TMP + 128; dnl = dp - dno;
  }

  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let r = prep_cd(Q_UPS_CA.off, Q_UPS_CA.len, 1);
  if (r >= 0) { r = bind_span(1, 1, L_SQL_TMP, klen); }
  if (r >= 0) { r = bind_span(1, 2, dno, dnl); }
  if (r >= 0) {
    cd2sqlb(J_TG_CAPS.off, J_TG_CAPS.len);
    r = sqlitx::bind_text(1, 3, J_TG_CAPS.len) == SQLITE_OK ? 0 : TGDB_ERR_SQL;
    sqlb_wipe(J_TG_CAPS.len);
  }
  if (r >= 0) { r = bind_span(1, 4, L_SQL_TMP + 64, ulen); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(1);

  let aid = -1;
  if (r >= 0) {
    r = prep_cd(Q_SEL_CA.off, Q_SEL_CA.len, 1);
    if (r >= 0) { r = bind_span(1, 1, L_SQL_TMP, klen); }
    if (r >= 0 && sqlitx::step(1) == SQLITE_ROW) { aid = sqlitx::column_int64(1, 0); }
    sqlitx::finalize(1);
    if (aid <= 0) { r = TGDB_ERR_SQL; }
  }
  if (r >= 0 && sp_len(sess_sp) > 0) {
    let sc = L_SQL_TMP + 256;
    let scl = ap_cd(sc, S_CP_SESS.off, S_CP_SESS.len) - sc;
    r = cp_set(aid, sp_mk(sc, scl), sess_sp);
  }
  if (r >= 0 && sp_len(phone_sp) > 0) {
    let sc = L_SQL_TMP + 256;
    let scl = ap_cd(sc, S_CP_PHONE.off, S_CP_PHONE.len) - sc;
    r = cp_set(aid, sp_mk(sc, scl), phone_sp);
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return aid;
}

func sess_fname_ok_mem(o, n) {
  if (n < 5 || n > 200) { return 0; }
  if (mem[o] == 46) { return 0; }
  if (mem[o + n - 4] != 46 || mem[o + n - 3] != 116 || mem[o + n - 2] != 103 || mem[o + n - 1] != 115) { return 0; }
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

// Picks the eligible Telegram account (strictly ca.id = ST_PIN_ACC when --account-id N is set, else newest).
// Fills SUP_ACC, SUP_UID, SUP_FN, SUP_FNLEN. 1 found / 0 none / <0 err.
export func db_pick_account() {
  if (db_open() < 0) { return 0; }
  let pin = ld64le(ST_PIN_ACC);
  if (pin > 0) {
    if (prep_cd(Q_PICK_ACC.off, Q_PICK_ACC.len, 1) < 0) { return TGDB_ERR_SQL; }
    if (sqlitx::bind_int64(1, 1, pin) != SQLITE_OK) { sqlitx::finalize(1); return TGDB_ERR_SQL; }
  } else {
    if (prep_cd(Q_PICK.off, Q_PICK.len, 1) < 0) { return TGDB_ERR_SQL; }
  }
  let found = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    let aid = sqlitx::column_int64(1, 0);
    let uid = sqlitx::column_int64(1, 1);
    let fl = sqlitx::column_text(1, 2);
    if (aid > 0 && fl > 0 && fl <= 200) {
      cpy_sqlb(SUP_FN, fl);
      mem[SUP_FN + fl] = 0;
      if (sess_fname_ok_mem(SUP_FN, fl)) {
        st64le(SUP_ACC, aid);
        st64le(SUP_UID, uid);
        st64le(SUP_FNLEN, fl);
        found = 1;
      } else {
        zero(SUP_FN, fl);
        st64le(SUP_FNLEN, 0);
      }
    } else if (fl > 0) { sqlb_wipe(fl); }
  }
  sqlitx::finalize(1);
  return found;
}

// status_kind: 0 connected, 1 disconnected (enabled=0), 2 invalid (auth revoked/duplicated)
export func db_set_acct_status(acc, status_kind, err_sp) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let r = 0;
  if (status_kind == 0) {
    r = prep_cd(Q_SET_CONN.off, Q_SET_CONN.len, 1);
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
  } else if (status_kind == 1) {
    r = prep_cd(Q_SET_DISC.off, Q_SET_DISC.len, 1);
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
    if (r >= 0) { r = bind_span(1, 2, sp_off(err_sp), sp_len(err_sp)); }
  } else {
    r = prep_cd(Q_SET_INV.off, Q_SET_INV.len, 1);
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
    if (r >= 0) { r = bind_span(1, 2, sp_off(err_sp), sp_len(err_sp)); }
  }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  tg_emit_inv_acc(0, acc, XT_R_ACCT.off, XT_R_ACCT.len);
  return 0;
}

// Disconnects `acc`: reads telegram_session filename into L_TMP1 (returns len >= 0, or <0 on error), clears checkpoint, sets disconnected.
// Rejects any unsafe cursor (path traversal, slashes, NUL, non-.tgs) before modifying the DB or returning a filename.
export func db_disconnect_account(acc) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  let sc = L_SQL_TMP + 256;
  let scl = ap_cd(sc, S_CP_SESS.off, S_CP_SESS.len) - sc;
  let fnlen = 0;
  let bad_cursor = 0;
  if (prep_cd(Q_SEL_CP.off, Q_SEL_CP.len, 1) >= 0) {
    sqlitx::bind_int64(1, 1, acc);
    bind_span(1, 2, sc, scl);
    if (sqlitx::step(1) == SQLITE_ROW) {
      let n = sqlitx::column_text(1, 0);
      if (n > 0 && n <= 200) {
        cpy_sqlb(L_TMP1, n); mem[L_TMP1 + n] = 0;
        if (sess_fname_ok_mem(L_TMP1, n)) { fnlen = n; }
        else { zero(L_TMP1, n); bad_cursor = 1; }
      } else if (n > 0) {
        sqlb_wipe(n);
        bad_cursor = 1;
      }
    }
    sqlitx::finalize(1);
  }
  if (bad_cursor != 0) { return -2; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let r = prep_cd(Q_SET_DISC.off, Q_SET_DISC.len, 1);
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::bind_null(1, 2) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r >= 0) {
    r = prep_cd(Q_DEL_CP.off, Q_DEL_CP.len, 1);
    if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : TGDB_ERR_SQL; }
    if (r >= 0) { r = bind_span(1, 2, sc, scl); }
    if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : TGDB_ERR_SQL; }
    sqlitx::finalize(1);
  }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  tg_emit_inv_acc(0, acc, XT_R_ACCT.off, XT_R_ACCT.len);
  return fnlen;
}

// Writes JSON array of enabled connected/synced Telegram accounts into mem[out_off..). Returns byte length (>= 2) or < 0.
export func db_list_accounts(out_off, cap) {
  if (db_open() < 0) { mem[out_off] = 91; mem[out_off + 1] = 93; return 2; }
  if (prep_cd(Q_LIST_ACCTS.off, Q_LIST_ACCTS.len, 1) < 0) { return TGDB_ERR_SQL; }
  let n = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    n = sqlitx::column_text(1, 0);
    if (n > 0 && n <= cap) { cpy_sqlb(out_off, n); }
    else { if (n > 0) { sqlb_wipe(n); } n = -1; }
  }
  sqlitx::finalize(1);
  if (n < 2) { mem[out_off] = 91; mem[out_off + 1] = 93; return 2; }
  return n;
}

// Peer access_hash cache in channel_sync_checkpoints: scope="peer:<did>", cursor="<hash>:<kind>".
export func db_peer_put(acc, did, hash, kind) {
  if (db_open() < 0) { return TGDB_ERR_SQL; }
  let sc = L_SQL_TMP + 512;
  let sp = ap_cd(sc, S_CP_PEER.off, S_CP_PEER.len);
  sp = ap_i(sp, did);
  let cv = L_SQL_TMP + 640;
  let cp = ap_i(cv, hash);
  mem[cp] = 58; cp += 1;
  cp = ap_i(cp, kind);
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return TGDB_ERR_SQL; }
  let r = cp_set(acc, sp_mk(sc, sp - sc), sp_mk(cv, cp - cv));
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return TGDB_ERR_SQL; }
  return 0;
}

func parse_i64_mem(o, n) {
  if (n <= 0) { return 0; }
  let neg = 0; let i = 0;
  if (mem[o] == 45) { neg = 1; i = 1; }
  let v = 0;
  while (i < n && mem[o + i] >= 48 && mem[o + i] <= 57) {
    v = v * 10 + (mem[o + i] - 48);
    i += 1;
  }
  return neg ? (0 - v) : v;
}

// Reads peer:<did> -> writes [hash(i64), kind(i64)] at out_off. Returns 1 found / 0 missing.
export func db_peer_get(acc, did, out_off) {
  if (db_open() < 0) { return 0; }
  let sc = L_SQL_TMP + 512;
  let sp = ap_cd(sc, S_CP_PEER.off, S_CP_PEER.len);
  sp = ap_i(sp, did);
  if (prep_cd(Q_SEL_CP.off, Q_SEL_CP.len, 1) < 0) { return 0; }
  sqlitx::bind_int64(1, 1, acc);
  bind_span(1, 2, sc, sp - sc);
  let found = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    let n = sqlitx::column_text(1, 0);
    if (n > 0 && n < 120) {
      let buf = L_SQL_TMP + 640;
      cpy_sqlb(buf, n);
      let col = -1; let i = 0;
      while (i < n) { if (mem[buf + i] == 58) { col = i; break; } i += 1; }
      if (col > 0 && col + 1 < n) {
        st64le(out_off, parse_i64_mem(buf, col));
        st64le(out_off + 8, parse_i64_mem(buf + col + 1, n - col - 1));
        found = 1;
      }
    } else if (n > 0) { sqlb_wipe(n); }
  }
  sqlitx::finalize(1);
  return found;
}

include "tgw_ingest.wl";
include "tgw_outdb.wl";
