module tgw_mig;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #499 M4: one-shot schema relaxation so that rustsale.db accepts channel = 'telegram'.
// Four tables carry a CHECK (channel IN (...)) without it: channel_accounts, channel_identities, conversation_deltas,
// contact_suppression_list. SQLite cannot ALTER a CHECK, so this uses the documented writable_schema procedure
// (https://www.sqlite.org/lang_altertable.html#otheralter): it only WIDENS the CHECK text, the on-disk format and every row stay as they are.
// Safety (owner decision 2026-12-20): (1) VACUUM INTO <db>.pre-telegram-<unix>.bak first (0600 through umask 077; a failed backup stops
// everything), (2) one BEGIN IMMEDIATE transaction: edit sqlite_schema, bump schema_version, writable_schema OFF, COMMIT,
// (3) integrity_check + quick_check afterwards, failure => restore the backup and report, (4) idempotent: nothing to do when every
// table already lists 'telegram', and the table sums of the schema text must grow by exactly 12 bytes per changed table.
// This module never creates tables.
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
import sqlitx::step(1) @sql_h;
import sqlitx::finalize(1) @sql_h;
import sqlitx::column_text(2) @sql_h,sql_b;
import sqlitx::column_int64(2) @sql_h;
import sqlitx::busy_timeout(1) @sql_h;

ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_rename "libc.so.6" "rename" (ro, ro) -> i64;

data Q_BEGIN str "BEGIN IMMEDIATE;";
data Q_COMMIT str "COMMIT;";
data Q_ROLLBACK str "ROLLBACK;";
data Q_REQ str "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('channel_accounts', 'channel_identities', 'conversation_deltas');";
data Q_NEED str "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('channel_accounts', 'channel_identities', 'conversation_deltas', 'contact_suppression_list') AND sql NOT LIKE '%''telegram''%';";
data Q_SUM str "SELECT COALESCE(SUM(length(sql)), 0) FROM sqlite_schema WHERE type = 'table' AND name IN ('channel_accounts', 'channel_identities', 'conversation_deltas', 'contact_suppression_list');";
data Q_ROWS str "SELECT (SELECT COUNT(*) FROM channel_accounts) + (SELECT COUNT(*) FROM channel_identities) + (SELECT COUNT(*) FROM conversation_deltas);";
data Q_SV str "PRAGMA schema_version;";
data Q_WS_ON str "PRAGMA writable_schema = ON;";
data Q_WS_OFF str "PRAGMA writable_schema = OFF;";
data Q_UPD str "UPDATE sqlite_schema SET sql = CASE name WHEN 'contact_suppression_list' THEN REPLACE(sql, '''email'', ''messenger'')', '''email'', ''messenger'', ''telegram'')') ELSE REPLACE(sql, '''messenger'', ''email'')', '''messenger'', ''email'', ''telegram'')') END WHERE type = 'table' AND name IN ('channel_accounts', 'channel_identities', 'conversation_deltas', 'contact_suppression_list') AND sql NOT LIKE '%''telegram''%';";
data Q_MARK str "INSERT INTO app_metadata (key, value) VALUES ('telegram_channel_check_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1';";
data Q_IC str "PRAGMA integrity_check;";
data Q_QC str "PRAGMA quick_check;";
data S_VAC1 str "VACUUM INTO '";
data S_VAC2 str "';";
data S_BAK str ".pre-telegram-";
data S_BAKX str ".bak";
data S_WAL str "-wal";
data S_SHM str "-shm";
data S_SVSET str "PRAGMA schema_version = ";

include "tgw_prelude.wl";
include "tgw_layout.wl";

const MG_OK = 0;
const MG_ALREADY = 1;
const MG_ERR_SQL = -90;
const MG_ERR_PATH = -91;
const MG_ERR_BACKUP = -92;
const MG_ERR_SCHEMA = -93;
const MG_ERR_CHECK = -94;
const MG_ERR_RESTORE = -95;
const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const ST_SQLINIT = 0x00108110;   // 1 once sqlitx::init ran (allocates the sqlitx.* regions)
const ST_BAKLEN = 0x00108100;    // length of the backup path written to L_TMP1 by migrate()

func cd2sql(o, n) { let i = 0; while (i < n) { sql_s[i] = cd[o + i]; i += 1; } return n; }
func exec_cd(o, n) { cd2sql(o, n); return sqlitx::exec(n) == SQLITE_OK ? 0 : MG_ERR_SQL; }
func prep_cd(o, n) { cd2sql(o, n); return sqlitx::prepare(n, 1) == SQLITE_OK ? 0 : MG_ERR_SQL; }
func mem2sql(dst, src, n) { let i = 0; while (i < n) { sql_s[dst + i] = mem[src + i]; i += 1; } return dst + n; }
func cd2sql_at(dst, o, n) { let i = 0; while (i < n) { sql_s[dst + i] = cd[o + i]; i += 1; } return dst + n; }

// one integer from a single-row query; -1 on any error
func scalar(o, n) {
  if (prep_cd(o, n) < 0) { return -1; }
  let v = -1;
  if (sqlitx::step(1) == SQLITE_ROW) { v = sqlitx::column_int64(1, 0); }
  sqlitx::finalize(1);
  return v;
}

// writes the decimal of v (>= 0) at sql_s[at..), returns the new end
func dec_sql(at, v) {
  if (v == 0) { sql_s[at] = 48; return at + 1; }
  let n = 0; let t = v;
  while (t > 0) { n += 1; t = t / 10; }
  let i = n; t = v;
  while (i > 0) { i -= 1; sql_s[at + i] = 48 + (t % 10); t = t / 10; }
  return at + n;
}
func dec_mem(at, v) {
  if (v == 0) { mem[at] = 48; return at + 1; }
  let n = 0; let t = v;
  while (t > 0) { n += 1; t = t / 10; }
  let i = n; t = v;
  while (i > 0) { i -= 1; mem[at + i] = 48 + (t % 10); t = t / 10; }
  return at + n;
}
func cd2mem_at(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = cd[o + i]; i += 1; } return dst + n; }

// PRAGMA integrity_check / quick_check must answer exactly "ok"
func pragma_ok(o, n) {
  if (prep_cd(o, n) < 0) { return 0; }
  let ok = 0;
  if (sqlitx::step(1) == SQLITE_ROW) {
    let l = sqlitx::column_text(1, 0);
    if (l == 2 && sql_b[0] == 111 && sql_b[1] == 107) { ok = 1; }
  }
  sqlitx::finalize(1);
  return ok;
}

func path_z(dst, src, n) { cpy(dst, src, n); mem[dst + n] = 0; return 0; }

func db_open_rw(n) {
  let i = 0;
  while (i < n) { sql_s[i] = mem[L_DB_PATH + i]; i += 1; }
  if (sqlitx::open(n) != SQLITE_OK) { return MG_ERR_SQL; }
  sqlitx::busy_timeout(5000);
  if (sqlitx::wal_enable() != SQLITE_OK) { sqlitx::close(); return MG_ERR_SQL; }
  return 0;
}

// Puts "<db>.pre-telegram-<now>.bak" at L_TMP1; returns its length (0 when the db path is unusable: empty, NUL, a quote or too long).
func bak_path(n, now) {
  if (n <= 0 || n > 3800) { return 0; }
  let i = 0;
  while (i < n) {
    let c = mem[L_DB_PATH + i];
    if (c == 0 || c == 39) { return 0; }
    i += 1;
  }
  cpy(L_TMP1, L_DB_PATH, n);
  let p = cd2mem_at(L_TMP1 + n, S_BAK.off, S_BAK.len);
  p = dec_mem(p, now);
  p = cd2mem_at(p, S_BAKX.off, S_BAKX.len);
  return p - L_TMP1;
}

// rename <bak> over <db> after dropping -wal/-shm (connection closed by the caller). 0 ok / MG_ERR_RESTORE
func restore_backup(n, bl) {
  cpy(L_TMP2, L_DB_PATH, n);
  let p = cd2mem_at(L_TMP2 + n, S_WAL.off, S_WAL.len); mem[p] = 0;
  c_unlink(@mem(L_TMP2, p - L_TMP2 + 1));
  p = cd2mem_at(L_TMP2 + n, S_SHM.off, S_SHM.len); mem[p] = 0;
  c_unlink(@mem(L_TMP2, p - L_TMP2 + 1));
  path_z(L_TMP2, L_DB_PATH, n);
  mem[L_TMP1 + bl] = 0;
  if ((c_rename(@mem(L_TMP1, bl + 1), @mem(L_TMP2, n + 1)) & 0xFFFFFFFF) != 0) { return MG_ERR_RESTORE; }
  return 0;
}

// db_len = length of the path at L_DB_PATH. Returns MG_OK (migrated; backup path at L_TMP1, length in ST_BAKLEN),
// MG_ALREADY (nothing to do, no backup made) or a negative MG_ERR_*.
export func migrate(db_len, now) {
  st64le(ST_BAKLEN, 0);
  if (ld64le(ST_SQLINIT) == 0) { sqlitx::init(); st64le(ST_SQLINIT, 1); }
  if (db_len <= 0 || db_len > 3800) { return MG_ERR_PATH; }
  let rc = db_open_rw(db_len);
  if (rc < 0) { return rc; }
  if (scalar(Q_REQ.off, Q_REQ.len) != 3) { sqlitx::close(); return MG_ERR_SCHEMA; }
  let need = scalar(Q_NEED.off, Q_NEED.len);
  if (need < 0) { sqlitx::close(); return MG_ERR_SQL; }
  if (need == 0) { sqlitx::close(); return MG_ALREADY; }

  // 1. backup first; no backup => no migration
  let bl = bak_path(db_len, now);
  if (bl <= 0) { sqlitx::close(); return MG_ERR_PATH; }
  let q = cd2sql_at(0, S_VAC1.off, S_VAC1.len);
  q = mem2sql(q, L_TMP1, bl);
  q = cd2sql_at(q, S_VAC2.off, S_VAC2.len);
  if (sqlitx::exec(q) != SQLITE_OK) { sqlitx::close(); return MG_ERR_BACKUP; }
  st64le(ST_BAKLEN, bl);

  // 2. one transaction
  let sum0 = scalar(Q_SUM.off, Q_SUM.len);
  let rows0 = scalar(Q_ROWS.off, Q_ROWS.len);
  let sv = scalar(Q_SV.off, Q_SV.len);
  if (sum0 < 0 || rows0 < 0 || sv < 0) { sqlitx::close(); return MG_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { sqlitx::close(); return MG_ERR_SQL; }
  let r = exec_cd(Q_WS_ON.off, Q_WS_ON.len);
  if (r >= 0) { r = exec_cd(Q_UPD.off, Q_UPD.len); }
  if (r >= 0) {
    // exactly one ", 'telegram'" (12 bytes) per changed table, nothing left to change, rows untouched
    if (scalar(Q_NEED.off, Q_NEED.len) != 0) { r = MG_ERR_SCHEMA; }
    else if (scalar(Q_SUM.off, Q_SUM.len) != sum0 + 12 * need) { r = MG_ERR_SCHEMA; }
    else if (scalar(Q_ROWS.off, Q_ROWS.len) != rows0) { r = MG_ERR_SCHEMA; }
  }
  if (r >= 0) {
    let p = cd2sql_at(0, S_SVSET.off, S_SVSET.len);
    p = dec_sql(p, sv + 1);
    sql_s[p] = 59;
    r = sqlitx::exec(p + 1) == SQLITE_OK ? 0 : MG_ERR_SQL;
  }
  if (r >= 0) { r = exec_cd(Q_WS_OFF.off, Q_WS_OFF.len); }
  if (r >= 0) { r = exec_cd(Q_MARK.off, Q_MARK.len); }
  if (r < 0) {
    exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len);
    exec_cd(Q_WS_OFF.off, Q_WS_OFF.len);
    sqlitx::close();
    return r;
  }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) {
    exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len);
    sqlitx::close();
    return MG_ERR_SQL;
  }

  // 3. verify, restore on failure
  let good = pragma_ok(Q_IC.off, Q_IC.len);
  if (good == 1) { good = pragma_ok(Q_QC.off, Q_QC.len); }
  if (good == 1) { if (scalar(Q_NEED.off, Q_NEED.len) != 0) { good = 0; } }
  sqlitx::close();
  if (good == 0) {
    if (restore_backup(db_len, bl) < 0) { return MG_ERR_RESTORE; }
    return MG_ERR_CHECK;
  }
  return MG_OK;
}
