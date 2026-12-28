module wh_db;
cap FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #732: Pure-Rul SQLite persistence layer for `rsale-webhook-worker`.
// Manages `agent_webhooks` DDL, `app_metadata['webhook_last_message_id']` watermark,
// CRUD operations, active filter cache, inbound message polling, attachment lookup, and health updates.

region mem   "wh.mem"         0 u8  4194304  import;
region io    "wh.io"          1 u8  4194304  import;
region aux   "wh.aux"         2 u8  65536    import;
region st    "wh.st"          3 i64 8192     import;
region sql_h "sqlitx.handles" 4 i64 64       import;
region sql_s "sqlitx.sql"     5 u8  1048576  import;
region sql_b "sqlitx.buf"     6 u8  67108864 import;
region sql_n "sqlitx.null"    7 u8  16       import;

import sqlitx::init(0)         @sql_h,sql_s,sql_b,sql_n;
import sqlitx::open(1)         @sql_h,sql_s,sql_n;
import sqlitx::close(0)        @sql_h;
import sqlitx::exec(1)         @sql_h,sql_s,sql_n;
import sqlitx::prepare(2)      @sql_h,sql_s,sql_n;
import sqlitx::bind_text(3)    @sql_h,sql_b;
import sqlitx::bind_int64(3)   @sql_h;
import sqlitx::bind_null(2)    @sql_h;
import sqlitx::step(1)         @sql_h;
import sqlitx::reset(1)        @sql_h;
import sqlitx::finalize(1)     @sql_h;
import sqlitx::column_text(2)  @sql_h,sql_b;
import sqlitx::column_int64(2) @sql_h;
import sqlitx::column_type(2)  @sql_h;
import sqlitx::changes(0)      @sql_h;
import sqlitx::busy_timeout(1) @sql_h;

const SQLITE_ROW  = 100;
const SQLITE_DONE = 101;
const SQLITE_NULL = 5;

data Q_PRAGMAS   str "PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA foreign_keys=ON;";
data Q_DDL_META  str "CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
data Q_DDL_WH    str "CREATE TABLE IF NOT EXISTS agent_webhooks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, client_name TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), url TEXT NOT NULL, signing_secret TEXT, channels_json TEXT NOT NULL DEFAULT '[]', account_ids_json TEXT NOT NULL DEFAULT '[]', include_groups INTEGER NOT NULL DEFAULT 0 CHECK (include_groups IN (0, 1)), conversation_ids_json TEXT NOT NULL DEFAULT '[]', sender_external_ids_json TEXT NOT NULL DEFAULT '[]', project_code TEXT NOT NULL DEFAULT '', debounce_ms INTEGER NOT NULL DEFAULT 8000, max_wait_ms INTEGER NOT NULL DEFAULT 30000, min_message_id INTEGER NOT NULL DEFAULT 0, last_status TEXT, last_http_code INTEGER, last_error_code TEXT, last_delivered_at TEXT, failure_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);";
data Q_HAS_MSGS  str "SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages' LIMIT 1;";
data Q_MAX_MSG   str "SELECT COALESCE(MAX(id), 0) FROM messages;";
data Q_GET_WM    str "SELECT value FROM app_metadata WHERE key = 'webhook_last_message_id' LIMIT 1;";
data Q_SET_WM    str "INSERT INTO app_metadata (key, value) VALUES ('webhook_last_message_id', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value;";
data Q_CNT_WH    str "SELECT COUNT(*) FROM agent_webhooks;";
data Q_INS_WH    str "INSERT INTO agent_webhooks (name, client_name, enabled, url, signing_secret, channels_json, account_ids_json, include_groups, conversation_ids_json, sender_external_ids_json, project_code, debounce_ms, max_wait_ms, min_message_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16);";
data Q_LAST_ID   str "SELECT last_insert_rowid();";
data Q_SEL_ONE   str "SELECT id, name, client_name, enabled, url, CASE WHEN signing_secret IS NOT NULL AND signing_secret <> '' THEN 1 ELSE 0 END, channels_json, account_ids_json, include_groups, conversation_ids_json, sender_external_ids_json, project_code, debounce_ms, max_wait_ms, last_status, last_http_code, last_error_code, last_delivered_at, failure_count, created_at, updated_at FROM agent_webhooks WHERE id = ?1 LIMIT 1;";
data Q_SEL_LIST  str "SELECT id, name, client_name, enabled, url, CASE WHEN signing_secret IS NOT NULL AND signing_secret <> '' THEN 1 ELSE 0 END, channels_json, account_ids_json, include_groups, conversation_ids_json, sender_external_ids_json, project_code, debounce_ms, max_wait_ms, last_status, last_http_code, last_error_code, last_delivered_at, failure_count, created_at, updated_at FROM agent_webhooks WHERE (?1 < 0 OR enabled = ?1) ORDER BY id ASC;";
data Q_DEL_WH    str "DELETE FROM agent_webhooks WHERE id = ?1;";
data Q_EXISTS_WH str "SELECT 1 FROM agent_webhooks WHERE id = ?1 LIMIT 1;";
data Q_SEL_DELIV str "SELECT url, signing_secret, project_code FROM agent_webhooks WHERE id = ?1 LIMIT 1;";
data Q_SEL_ACT   str "SELECT id, min_message_id, include_groups, debounce_ms, max_wait_ms, channels_json, account_ids_json, conversation_ids_json, sender_external_ids_json, project_code FROM agent_webhooks WHERE enabled = 1 ORDER BY id ASC LIMIT 64;";
data Q_POLL_MSGS str "SELECT m.id, m.conversation_id, c.channel_account_id, a.channel, c.kind, COALESCE(NULLIF(si.external_id,''), CASE WHEN c.kind <> 'group' THEN COALESCE(c.external_thread_id,'') ELSE '' END), COALESCE(NULLIF(si.display_name,''), NULLIF(c.title,''), ''), COALESCE(m.content_type,'text'), COALESCE(m.text_content,''), COALESCE(NULLIF(m.provider_timestamp,''), NULLIF(m.ingested_at,''), '') FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id JOIN channel_accounts a ON a.id = c.channel_account_id LEFT JOIN channel_identities si ON si.id = m.sender_identity_id WHERE m.id > ?1 AND m.direction = 'inbound' ORDER BY m.id ASC LIMIT 128;";
data Q_SEL_ATTS  str "SELECT id, COALESCE(attachment_type,'file') FROM message_attachments WHERE message_id = ?1 ORDER BY id ASC LIMIT 32;";
data Q_UPD_OK    str "UPDATE agent_webhooks SET last_status = 'ok', last_http_code = ?2, last_error_code = 'OK', last_delivered_at = ?3, failure_count = 0, updated_at = ?3 WHERE id = ?1;";
data Q_UPD_ERR   str "UPDATE agent_webhooks SET last_status = 'error', last_http_code = ?2, last_error_code = ?3, failure_count = failure_count + 1, updated_at = ?4 WHERE id = ?1;";

data Q_U_NAME    str "UPDATE agent_webhooks SET name = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_CLIENT  str "UPDATE agent_webhooks SET client_name = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_ENABLED str "UPDATE agent_webhooks SET enabled = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_URL     str "UPDATE agent_webhooks SET url = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_SECRET  str "UPDATE agent_webhooks SET signing_secret = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_CLR_SEC str "UPDATE agent_webhooks SET signing_secret = NULL, updated_at = ?2 WHERE id = ?1;";
data Q_U_CHAN    str "UPDATE agent_webhooks SET channels_json = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_ACC     str "UPDATE agent_webhooks SET account_ids_json = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_INCGRP  str "UPDATE agent_webhooks SET include_groups = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_CONV    str "UPDATE agent_webhooks SET conversation_ids_json = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_SNDR    str "UPDATE agent_webhooks SET sender_external_ids_json = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_PCODE   str "UPDATE agent_webhooks SET project_code = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_DEB     str "UPDATE agent_webhooks SET debounce_ms = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_U_MWAIT   str "UPDATE agent_webhooks SET max_wait_ms = ?2, updated_at = ?3 WHERE id = ?1;";
data Q_BEGIN     str "BEGIN IMMEDIATE;";
data Q_COMMIT    str "COMMIT;";
data Q_ROLLBACK  str "ROLLBACK;";

// JSON field snippets for WebhookRecord
data J_ID        str "{\"id\":";
data J_NAME      str ",\"name\":";
data J_CLIENT    str ",\"clientName\":";
data J_ENABLED   str ",\"enabled\":";
data J_URLM      str ",\"urlMasked\":";
data J_HSEC      str ",\"hasSigningSecret\":";
data J_CHANS     str ",\"channels\":";
data J_ACCS      str ",\"accountIds\":";
data J_INCGRP    str ",\"includeGroups\":";
data J_CONVS     str ",\"conversationIds\":";
data J_SNDRS     str ",\"senderExternalIds\":";
data J_PCODE     str ",\"projectCode\":";
data J_DEB       str ",\"debounceMs\":";
data J_MWAIT     str ",\"maxWaitMs\":";
data J_LSTAT     str ",\"lastStatus\":";
data J_LHTTP     str ",\"lastHttpCode\":";
data J_LERR      str ",\"lastErrorCode\":";
data J_LDELIV    str ",\"lastDeliveredAt\":";
data J_FCNT      str ",\"failureCount\":";
data J_CRAT      str ",\"createdAt\":";
data J_UPAT      str ",\"updatedAt\":";
data J_TRUE_S    str "true";
data J_FALSE_S   str "false";
data J_NULL_S    str "null";
data J_EMPTY_ARR str "[]";
data J_LIST_PRE  str "{\"webhooks\":[";
data J_LIST_SUF  str "]}";
data J_ONE_PRE   str "{\"webhook\":";
data J_ATT_1     str "{\"messageId\":";
data J_ATT_2     str ",\"attachmentId\":";
data J_ATT_3     str ",\"kind\":";

// Error enum strings (indices 0..10)
data E_OK        str "OK";
data E_SSRF      str "SSRF_BLOCKED";
data E_DNS       str "DNS_FAILED";
data E_CONN      str "CONNECT_FAILED";
data E_TLS       str "TLS_FAILED";
data E_TO        str "TIMEOUT";
data E_3XX       str "HTTP_3XX";
data E_4XX       str "HTTP_4XX";
data E_429       str "HTTP_429";
data E_5XX       str "HTTP_5XX";
data E_IO        str "IO_ERROR";

include "wh_layout.wl";

// ---------------- SQLite Wrappers ----------------

func sql_load_cd(coff, clen) {
  let i = 0;
  while (i < clen) { sql_s[i] = cd[coff + i]; i += 1; }
  sql_s[clen] = 0;
  return clen;
}

func sql_exec_cd(coff, clen) {
  sql_load_cd(coff, clen);
  return sqlitx::exec(clen);
}

func sql_prep_cd(slot, coff, clen) {
  sql_load_cd(coff, clen);
  return sqlitx::prepare(clen, slot);
}

func sql_bind_mem(slot, idx, moff, mlen) {
  let i = 0;
  while (i < mlen) { sql_b[i] = mem[moff + i]; i += 1; }
  return sqlitx::bind_text(slot, idx, mlen);
}

func sql_bind_cd(slot, idx, coff, clen) {
  let i = 0;
  while (i < clen) { sql_b[i] = cd[coff + i]; i += 1; }
  return sqlitx::bind_text(slot, idx, clen);
}

// Read column text into mem[dst..dst+cap). Returns len (>=0) or -1 if NULL.
func sql_col_mem(slot, col, dst, cap) {
  let n = sqlitx::column_text(slot, col);
  if (n < 0) { return -1; }
  let take = (n > cap) ? cap : n;
  let i = 0;
  while (i < take) { mem[dst + i] = sql_b[i]; i += 1; }
  if (take < cap) { mem[dst + take] = 0; }
  return take;
}

func parse_i64_mem(off, len) {
  let v = 0;
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c >= 48 && c <= 57) { v = v * 10 + (c - 48); }
    i += 1;
  }
  return v;
}

func err_code_to_mem(ec, dst) {
  if (ec == ERR_OK)             { return m_ap_cd(dst, E_OK.off, E_OK.len) - dst; }
  if (ec == ERR_SSRF_BLOCKED)   { return m_ap_cd(dst, E_SSRF.off, E_SSRF.len) - dst; }
  if (ec == ERR_DNS_FAILED)     { return m_ap_cd(dst, E_DNS.off, E_DNS.len) - dst; }
  if (ec == ERR_CONNECT_FAILED) { return m_ap_cd(dst, E_CONN.off, E_CONN.len) - dst; }
  if (ec == ERR_TLS_FAILED)     { return m_ap_cd(dst, E_TLS.off, E_TLS.len) - dst; }
  if (ec == ERR_TIMEOUT)        { return m_ap_cd(dst, E_TO.off, E_TO.len) - dst; }
  if (ec == ERR_HTTP_3XX)       { return m_ap_cd(dst, E_3XX.off, E_3XX.len) - dst; }
  if (ec == ERR_HTTP_4XX)       { return m_ap_cd(dst, E_4XX.off, E_4XX.len) - dst; }
  if (ec == ERR_HTTP_429)       { return m_ap_cd(dst, E_429.off, E_429.len) - dst; }
  if (ec == ERR_HTTP_5XX)       { return m_ap_cd(dst, E_5XX.off, E_5XX.len) - dst; }
  return m_ap_cd(dst, E_IO.off, E_IO.len) - dst;
}

func table_messages_exists() {
  if (sql_prep_cd(1, Q_HAS_MSGS.off, Q_HAS_MSGS.len) != 0) { return 0; }
  let ex = (sqlitx::step(1) == SQLITE_ROW) ? 1 : 0;
  sqlitx::finalize(1);
  return ex;
}

func current_max_message_id() {
  if (table_messages_exists() == 0) { return 0; }
  if (sql_prep_cd(1, Q_MAX_MSG.off, Q_MAX_MSG.len) != 0) { return 0; }
  let mx = 0;
  if (sqlitx::step(1) == SQLITE_ROW) { mx = sqlitx::column_int64(1, 0); }
  sqlitx::finalize(1);
  return mx;
}

export func save_watermark(wm) {
  if (st[ST_DB_OPEN] == 0) { return -1; }
  if (sql_prep_cd(1, Q_SET_WM.off, Q_SET_WM.len) != 0) { return -1; }
  let end = m_ap_i(M_TMP1, wm);
  sql_bind_mem(1, 1, M_TMP1, end - M_TMP1);
  let rc = sqlitx::step(1);
  sqlitx::finalize(1);
  if (rc == SQLITE_DONE) { st[ST_WATERMARK] = wm; return 0; }
  return -1;
}

export func init_db() {
  sqlitx::init();
  let plen = st[ST_DB_LEN];
  let i = 0;
  while (i < plen) { sql_s[i] = mem[M_DB_PATH + i]; i += 1; }
  sql_s[plen] = 0;
  if (sqlitx::open(plen) != 0) { return -1; }
  st[ST_DB_OPEN] = 1;
  sqlitx::busy_timeout(5000);
  sql_exec_cd(Q_PRAGMAS.off, Q_PRAGMAS.len);
  if (sql_exec_cd(Q_DDL_META.off, Q_DDL_META.len) != 0) { return -2; }
  if (sql_exec_cd(Q_DDL_WH.off, Q_DDL_WH.len) != 0) { return -3; }

  // Initialize webhook_last_message_id if absent (prevents cold-start replay of historical messages)
  let has_wm = 0;
  let wm = 0;
  if (sql_prep_cd(1, Q_GET_WM.off, Q_GET_WM.len) == 0) {
    if (sqlitx::step(1) == SQLITE_ROW) {
      let vl = sql_col_mem(1, 0, M_TMP1, 64);
      if (vl > 0) {
        wm = parse_i64_mem(M_TMP1, vl);
        has_wm = 1;
      }
    }
    sqlitx::finalize(1);
  }
  if (has_wm == 0) {
    wm = current_max_message_id();
    save_watermark(wm);
  } else {
    st[ST_WATERMARK] = wm;
  }
  st[ST_WH_DIRTY] = 1;
  return 0;
}

export func close_db() {
  if (st[ST_DB_OPEN] != 0) {
    sqlitx::close();
    st[ST_DB_OPEN] = 0;
  }
  return 0;
}

// ---------------- WebhookRecord JSON Serializer ----------------

func ap_raw_json_or_empty_arr(dst, slot, col) {
  let n = sql_col_mem(slot, col, M_TMP2, 4096);
  if (n >= 2 && mem[M_TMP2] == 91 && mem[M_TMP2 + n - 1] == 93) {
    return m_cpy(dst, M_TMP2, n);
  }
  return m_ap_cd(dst, J_EMPTY_ARR.off, J_EMPTY_ARR.len);
}

func ap_nullable_str(dst, slot, col) {
  if (sqlitx::column_type(slot, col) == SQLITE_NULL) {
    return m_ap_cd(dst, J_NULL_S.off, J_NULL_S.len);
  }
  let n = sql_col_mem(slot, col, M_TMP2, 512);
  if (n < 0) { return m_ap_cd(dst, J_NULL_S.off, J_NULL_S.len); }
  return m_ap_jstr(dst, M_TMP2, n);
}

// Serialize current row of statement `slot` (Q_SEL_ONE / Q_SEL_LIST columns) into mem[dst..].
// Masks URL and wipes raw URL scratch immediately; never reads raw signing_secret.
func serialize_webhook_row(slot, dst) {
  let p = m_ap_cd(dst, J_ID.off, J_ID.len);
  p = m_ap_i(p, sqlitx::column_int64(slot, 0));

  p = m_ap_cd(p, J_NAME.off, J_NAME.len);
  let l = sql_col_mem(slot, 1, M_TMP2, 256);
  p = m_ap_jstr(p, M_TMP2, l > 0 ? l : 0);

  p = m_ap_cd(p, J_CLIENT.off, J_CLIENT.len);
  l = sql_col_mem(slot, 2, M_TMP2, 256);
  p = m_ap_jstr(p, M_TMP2, l > 0 ? l : 0);

  p = m_ap_cd(p, J_ENABLED.off, J_ENABLED.len);
  let en = sqlitx::column_int64(slot, 3);
  p = (en != 0) ? m_ap_cd(p, J_TRUE_S.off, J_TRUE_S.len) : m_ap_cd(p, J_FALSE_S.off, J_FALSE_S.len);

  // urlMasked (mask immediately & wipe M_TMP1)
  p = m_ap_cd(p, J_URLM.off, J_URLM.len);
  let ul = sql_col_mem(slot, 4, M_TMP1, 2560);
  let ml = (ul > 0) ? mask_url(M_TMP1, ul, M_URL_MASK) : 0;
  m_zero(M_TMP1, ul > 0 ? ul : 0);
  p = m_ap_jstr(p, M_URL_MASK, ml);

  p = m_ap_cd(p, J_HSEC.off, J_HSEC.len);
  let hs = sqlitx::column_int64(slot, 5);
  p = (hs != 0) ? m_ap_cd(p, J_TRUE_S.off, J_TRUE_S.len) : m_ap_cd(p, J_FALSE_S.off, J_FALSE_S.len);

  p = m_ap_cd(p, J_CHANS.off, J_CHANS.len);
  p = ap_raw_json_or_empty_arr(p, slot, 6);

  p = m_ap_cd(p, J_ACCS.off, J_ACCS.len);
  p = ap_raw_json_or_empty_arr(p, slot, 7);

  p = m_ap_cd(p, J_INCGRP.off, J_INCGRP.len);
  let ig = sqlitx::column_int64(slot, 8);
  p = (ig != 0) ? m_ap_cd(p, J_TRUE_S.off, J_TRUE_S.len) : m_ap_cd(p, J_FALSE_S.off, J_FALSE_S.len);

  p = m_ap_cd(p, J_CONVS.off, J_CONVS.len);
  p = ap_raw_json_or_empty_arr(p, slot, 9);

  p = m_ap_cd(p, J_SNDRS.off, J_SNDRS.len);
  p = ap_raw_json_or_empty_arr(p, slot, 10);

  p = m_ap_cd(p, J_PCODE.off, J_PCODE.len);
  l = sql_col_mem(slot, 11, M_TMP2, 128);
  p = m_ap_jstr(p, M_TMP2, l > 0 ? l : 0);

  p = m_ap_cd(p, J_DEB.off, J_DEB.len);
  p = m_ap_i(p, sqlitx::column_int64(slot, 12));

  p = m_ap_cd(p, J_MWAIT.off, J_MWAIT.len);
  p = m_ap_i(p, sqlitx::column_int64(slot, 13));

  p = m_ap_cd(p, J_LSTAT.off, J_LSTAT.len);
  p = ap_nullable_str(p, slot, 14);

  p = m_ap_cd(p, J_LHTTP.off, J_LHTTP.len);
  if (sqlitx::column_type(slot, 15) == SQLITE_NULL) {
    p = m_ap_cd(p, J_NULL_S.off, J_NULL_S.len);
  } else {
    p = m_ap_i(p, sqlitx::column_int64(slot, 15));
  }

  p = m_ap_cd(p, J_LERR.off, J_LERR.len);
  p = ap_nullable_str(p, slot, 16);

  p = m_ap_cd(p, J_LDELIV.off, J_LDELIV.len);
  p = ap_nullable_str(p, slot, 17);

  p = m_ap_cd(p, J_FCNT.off, J_FCNT.len);
  p = m_ap_i(p, sqlitx::column_int64(slot, 18));

  p = m_ap_cd(p, J_CRAT.off, J_CRAT.len);
  l = sql_col_mem(slot, 19, M_TMP2, 64);
  p = m_ap_jstr(p, M_TMP2, l > 0 ? l : 0);

  p = m_ap_cd(p, J_UPAT.off, J_UPAT.len);
  l = sql_col_mem(slot, 20, M_TMP2, 64);
  p = m_ap_jstr(p, M_TMP2, l > 0 ? l : 0);

  mem[p] = 125; // '}'
  return p + 1;
}

// Check if canonical JSON string array at mem[arr..arr+alen) contains quoted string mem[q..q+qlen)
func json_str_arr_matches(arr, alen, q, qlen) {
  if (alen <= 2) { return 1; } // "[]" matches all
  let i = 0;
  while (i < alen) {
    if (mem[arr + i] == 34) {
      let s = i + 1;
      let e = s;
      while (e < alen && mem[arr + e] != 34) {
        if (mem[arr + e] == 92 && e + 1 < alen) { e += 2; }
        else { e += 1; }
      }
      if (e - s == qlen) {
        let eq = 1;
        let k = 0;
        while (k < qlen) {
          if (mem[arr + s + k] != mem[q + k]) { eq = 0; break; }
          k += 1;
        }
        if (eq == 1) { return 1; }
      }
      i = e + 1;
    } else {
      i += 1;
    }
  }
  return 0;
}

// ---------------- CRUD Operations ----------------

// List webhooks into M_JSON_RESP: {"webhooks":[...]}. Uses CRUD_LIST_EN (-1/0/1) & C_LIST_CH/CRUD_LIST_CH_LEN.
export func op_list() {
  if (sql_prep_cd(2, Q_SEL_LIST.off, Q_SEL_LIST.len) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, st[CRUD_LIST_EN]);
  let p = m_ap_cd(M_JSON_RESP, J_LIST_PRE.off, J_LIST_PRE.len);
  let cnt = 0;
  let fch_len = st[CRUD_LIST_CH_LEN];
  while (sqlitx::step(2) == SQLITE_ROW) {
    let keep = 1;
    if (fch_len > 0) {
      let cl = sql_col_mem(2, 6, M_TMP3, 512);
      if (cl >= 0) {
        keep = json_str_arr_matches(M_TMP3, cl, C_LIST_CH, fch_len);
      }
    }
    if (keep == 1 && (p - M_JSON_RESP) < 480000) {
      if (cnt > 0) { mem[p] = 44; p += 1; }
      p = serialize_webhook_row(2, p);
      cnt += 1;
    }
  }
  sqlitx::finalize(2);
  p = m_ap_cd(p, J_LIST_SUF.off, J_LIST_SUF.len);
  st[ST_RESP_LEN] = p - M_JSON_RESP;
  return 0;
}

func serialize_one_wrapped(wid) {
  if (sql_prep_cd(2, Q_SEL_ONE.off, Q_SEL_ONE.len) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, wid);
  if (sqlitx::step(2) != SQLITE_ROW) {
    sqlitx::finalize(2);
    return -404;
  }
  let p = m_ap_cd(M_JSON_RESP, J_ONE_PRE.off, J_ONE_PRE.len);
  p = serialize_webhook_row(2, p);
  mem[p] = 125; p += 1;
  sqlitx::finalize(2);
  st[ST_RESP_LEN] = p - M_JSON_RESP;
  return 0;
}

// Create webhook from M_CRUD / CRUD_* fields. Returns 0 (JSON in M_JSON_RESP), -409 if >=64, <0 on DB error.
export func op_create() {
  if (sql_prep_cd(2, Q_CNT_WH.off, Q_CNT_WH.len) != 0) { return -1; }
  let total = 0;
  if (sqlitx::step(2) == SQLITE_ROW) { total = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  if (total >= MAX_WEBHOOKS) { return -409; }

  let min_mid = current_max_message_id();
  let now_len = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);

  if (sql_prep_cd(2, Q_INS_WH.off, Q_INS_WH.len) != 0) { return -1; }
  sql_bind_mem(2, 1, C_NAME, st[CRUD_NAME_LEN]);
  sql_bind_mem(2, 2, C_CLIENT, st[CRUD_CLIENT_LEN]);
  sqlitx::bind_int64(2, 3, st[CRUD_ENABLED]);
  sql_bind_mem(2, 4, C_URL, st[CRUD_URL_LEN]);
  if (st[CRUD_HAS_SECRET] != 0 && st[CRUD_SECRET_LEN] > 0) {
    sql_bind_mem(2, 5, C_SECRET, st[CRUD_SECRET_LEN]);
  } else {
    sqlitx::bind_null(2, 5);
  }
  sql_bind_mem(2, 6, C_CHANNELS, st[CRUD_CHAN_LEN]);
  sql_bind_mem(2, 7, C_ACC_IDS, st[CRUD_ACC_LEN]);
  sqlitx::bind_int64(2, 8, st[CRUD_INCGRP]);
  sql_bind_mem(2, 9, C_CONV_IDS, st[CRUD_CONV_LEN]);
  sql_bind_mem(2, 10, C_SNDR_IDS, st[CRUD_SNDR_LEN]);
  sql_bind_mem(2, 11, C_PCODE, st[CRUD_PCODE_LEN]);
  sqlitx::bind_int64(2, 12, st[CRUD_DEB]);
  sqlitx::bind_int64(2, 13, st[CRUD_MWAIT]);
  sqlitx::bind_int64(2, 14, min_mid);
  sql_bind_mem(2, 15, M_TMP3, now_len);
  sql_bind_mem(2, 16, M_TMP3, now_len);

  let rc = sqlitx::step(2);
  sqlitx::finalize(2);
  // Zeroize transient secret & URL in M_CRUD + sql_b immediately
  m_zero(C_SECRET, 1536);
  m_zero(C_URL, 2560);
  if (rc != SQLITE_DONE) { return -1; }

  let wid = 0;
  if (sql_prep_cd(2, Q_LAST_ID.off, Q_LAST_ID.len) == 0) {
    if (sqlitx::step(2) == SQLITE_ROW) { wid = sqlitx::column_int64(2, 0); }
    sqlitx::finalize(2);
  }
  st[ST_CRUD_NEW_ID] = wid;
  st[ST_WH_DIRTY] = 1;
  return serialize_one_wrapped(wid);
}

func run_upd_str(qoff, qlen, moff, mlen) {
  let wid = st[CRUD_ID];
  let now_len = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);
  if (sql_prep_cd(2, qoff, qlen) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, wid);
  sql_bind_mem(2, 2, moff, mlen);
  sql_bind_mem(2, 3, M_TMP3, now_len);
  let rc = sqlitx::step(2);
  sqlitx::finalize(2);
  return (rc == SQLITE_DONE) ? 0 : -1;
}

func run_upd_i64(qoff, qlen, wid, val) {
  let now_len = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);
  if (sql_prep_cd(2, qoff, qlen) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, wid);
  sqlitx::bind_int64(2, 2, val);
  sql_bind_mem(2, 3, M_TMP3, now_len);
  let rc = sqlitx::step(2);
  sqlitx::finalize(2);
  return (rc == SQLITE_DONE) ? 0 : -1;
}

// Partial update webhook `wid` inside a single IMMEDIATE transaction.
export func op_update(wid) {
  st[CRUD_ID] = wid;
  if (sql_prep_cd(2, Q_EXISTS_WH.off, Q_EXISTS_WH.len) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, wid);
  let ex = (sqlitx::step(2) == SQLITE_ROW) ? 1 : 0;
  sqlitx::finalize(2);
  if (ex == 0) {
    m_zero(C_SECRET, 1536);
    m_zero(C_URL, 2560);
    return -404;
  }

  sql_exec_cd(Q_BEGIN.off, Q_BEGIN.len);
  let err = 0;
  if (err == 0 && st[CRUD_HAS_NAME] != 0)    { err = run_upd_str(Q_U_NAME.off, Q_U_NAME.len, C_NAME, st[CRUD_NAME_LEN]); }
  if (err == 0 && st[CRUD_HAS_CLIENT] != 0)  { err = run_upd_str(Q_U_CLIENT.off, Q_U_CLIENT.len, C_CLIENT, st[CRUD_CLIENT_LEN]); }
  if (err == 0 && st[CRUD_HAS_ENABLED] != 0) { err = run_upd_i64(Q_U_ENABLED.off, Q_U_ENABLED.len, wid, st[CRUD_ENABLED]); }
  if (err == 0 && st[CRUD_HAS_URL] != 0)     { err = run_upd_str(Q_U_URL.off, Q_U_URL.len, C_URL, st[CRUD_URL_LEN]); }
  if (err == 0 && st[CRUD_CLR_SECRET] != 0) {
    let nl = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);
    if (sql_prep_cd(2, Q_U_CLR_SEC.off, Q_U_CLR_SEC.len) == 0) {
      sqlitx::bind_int64(2, 1, wid);
      sql_bind_mem(2, 2, M_TMP3, nl);
      if (sqlitx::step(2) != SQLITE_DONE) { err = -1; }
      sqlitx::finalize(2);
    } else { err = -1; }
  } else if (err == 0 && st[CRUD_HAS_SECRET] != 0) {
    if (st[CRUD_SECRET_LEN] == 0) {
      let nl = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);
      if (sql_prep_cd(2, Q_U_CLR_SEC.off, Q_U_CLR_SEC.len) == 0) {
        sqlitx::bind_int64(2, 1, wid);
        sql_bind_mem(2, 2, M_TMP3, nl);
        if (sqlitx::step(2) != SQLITE_DONE) { err = -1; }
        sqlitx::finalize(2);
      } else { err = -1; }
    } else {
      err = run_upd_str(Q_U_SECRET.off, Q_U_SECRET.len, C_SECRET, st[CRUD_SECRET_LEN]);
    }
  }
  if (err == 0 && st[CRUD_HAS_CHAN] != 0)   { err = run_upd_str(Q_U_CHAN.off, Q_U_CHAN.len, C_CHANNELS, st[CRUD_CHAN_LEN]); }
  if (err == 0 && st[CRUD_HAS_ACC] != 0)    { err = run_upd_str(Q_U_ACC.off, Q_U_ACC.len, C_ACC_IDS, st[CRUD_ACC_LEN]); }
  if (err == 0 && st[CRUD_HAS_INCGRP] != 0) { err = run_upd_i64(Q_U_INCGRP.off, Q_U_INCGRP.len, wid, st[CRUD_INCGRP]); }
  if (err == 0 && st[CRUD_HAS_CONV] != 0)   { err = run_upd_str(Q_U_CONV.off, Q_U_CONV.len, C_CONV_IDS, st[CRUD_CONV_LEN]); }
  if (err == 0 && st[CRUD_HAS_SNDR] != 0)   { err = run_upd_str(Q_U_SNDR.off, Q_U_SNDR.len, C_SNDR_IDS, st[CRUD_SNDR_LEN]); }
  if (err == 0 && st[CRUD_HAS_PCODE] != 0)  { err = run_upd_str(Q_U_PCODE.off, Q_U_PCODE.len, C_PCODE, st[CRUD_PCODE_LEN]); }
  if (err == 0 && st[CRUD_HAS_DEB] != 0)    { err = run_upd_i64(Q_U_DEB.off, Q_U_DEB.len, wid, st[CRUD_DEB]); }
  if (err == 0 && st[CRUD_HAS_MWAIT] != 0)  { err = run_upd_i64(Q_U_MWAIT.off, Q_U_MWAIT.len, wid, st[CRUD_MWAIT]); }

  m_zero(C_SECRET, 1536);
  m_zero(C_URL, 2560);
  if (err != 0) {
    sql_exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len);
    return -1;
  }
  sql_exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  st[ST_WH_DIRTY] = 1;
  return serialize_one_wrapped(wid);
}

export func op_delete(wid) {
  if (sql_prep_cd(2, Q_DEL_WH.off, Q_DEL_WH.len) != 0) { return -1; }
  sqlitx::bind_int64(2, 1, wid);
  let rc = sqlitx::step(2);
  sqlitx::finalize(2);
  if (rc != SQLITE_DONE) { return -1; }
  let ch = sqlitx::changes();
  if (ch <= 0) { return -404; }
  st[ST_WH_DIRTY] = 1;
  return 0;
}

// ---------------- Delivery Target & Health Updates ----------------

// Load url, signing_secret into M_DELIV_STG (DS_URL, DS_SECRET) and project_code into M_TMP3.
// Returns project_code length (>=0) or -404 if webhook not found.
export func load_delivery_target(wid) {
  m_zero(DS_URL, 2560);
  m_zero(DS_SECRET, 1536);
  st[ST_DS_URL_LEN] = 0;
  st[ST_DS_SEC_LEN] = 0;
  if (sql_prep_cd(3, Q_SEL_DELIV.off, Q_SEL_DELIV.len) != 0) { return -1; }
  sqlitx::bind_int64(3, 1, wid);
  if (sqlitx::step(3) != SQLITE_ROW) {
    sqlitx::finalize(3);
    return -404;
  }
  let ul = sql_col_mem(3, 0, DS_URL, 2550);
  let sl = sql_col_mem(3, 1, DS_SECRET, 1500);
  let pl = sql_col_mem(3, 2, M_TMP3, 64);
  sqlitx::finalize(3);
  st[ST_DS_URL_LEN] = (ul > 0) ? ul : 0;
  st[ST_DS_SEC_LEN] = (sl > 0) ? sl : 0;
  return (pl > 0) ? pl : 0;
}

export func update_health(wid, ok, http_code, err_code) {
  let now_len = fmt_rfc3339(M_TMP3, sys_clock(0) / 1000000000);
  if (ok != 0) {
    if (sql_prep_cd(3, Q_UPD_OK.off, Q_UPD_OK.len) != 0) { return -1; }
    sqlitx::bind_int64(3, 1, wid);
    sqlitx::bind_int64(3, 2, http_code);
    sql_bind_mem(3, 3, M_TMP3, now_len);
    sqlitx::step(3);
    sqlitx::finalize(3);
    return 0;
  }
  if (sql_prep_cd(3, Q_UPD_ERR.off, Q_UPD_ERR.len) != 0) { return -1; }
  sqlitx::bind_int64(3, 1, wid);
  if (http_code > 0) { sqlitx::bind_int64(3, 2, http_code); }
  else { sqlitx::bind_null(3, 2); }
  let el = err_code_to_mem(err_code, M_TMP2);
  sql_bind_mem(3, 3, M_TMP2, el);
  sql_bind_mem(3, 4, M_TMP3, now_len);
  sqlitx::step(3);
  sqlitx::finalize(3);
  return 0;
}

// ---------------- Active Webhook Filter Cache ----------------

export func refresh_active_webhooks() {
  let cnt = 0;
  if (sql_prep_cd(4, Q_SEL_ACT.off, Q_SEL_ACT.len) != 0) { return -1; }
  while (cnt < MAX_WEBHOOKS && sqlitx::step(4) == SQLITE_ROW) {
    let mb = WH_META_BASE + cnt * WH_META_STRIDE;
    let cb = M_WH_CACHE + cnt * WC_STRIDE;
    st[mb + 0] = sqlitx::column_int64(4, 0); // id
    st[mb + 1] = sqlitx::column_int64(4, 1); // min_message_id
    st[mb + 2] = sqlitx::column_int64(4, 2); // include_groups
    st[mb + 3] = sqlitx::column_int64(4, 3); // debounce_ms
    st[mb + 4] = sqlitx::column_int64(4, 4); // max_wait_ms
    let l5 = sql_col_mem(4, 5, cb + WC_CHAN, 250);
    let l6 = sql_col_mem(4, 6, cb + WC_ACC, 1020);
    let l7 = sql_col_mem(4, 7, cb + WC_CONV, 1020);
    let l8 = sql_col_mem(4, 8, cb + WC_SNDR, 1660);
    let l9 = sql_col_mem(4, 9, cb + WC_PCODE, 64);
    st[mb + 5] = (l5 > 0) ? l5 : 0;
    st[mb + 6] = (l6 > 0) ? l6 : 0;
    st[mb + 7] = (l7 > 0) ? l7 : 0;
    st[mb + 8] = (l8 > 0) ? l8 : 0;
    st[mb + 9] = (l9 > 0) ? l9 : 0;
    cnt += 1;
  }
  sqlitx::finalize(4);
  st[ST_WH_COUNT] = cnt;
  st[ST_WH_DIRTY] = 0;
  return cnt;
}

// ---------------- Inbound Message Polling & Attachments ----------------

// Prepare inbound message poll statement on slot 5 for m.id > watermark. Returns 0 if ready, -1 if no messages table.
export func poll_msgs_begin() {
  if (table_messages_exists() == 0) { return -1; }
  if (sql_prep_cd(5, Q_POLL_MSGS.off, Q_POLL_MSGS.len) != 0) { return -1; }
  sqlitx::bind_int64(5, 1, st[ST_WATERMARK]);
  return 0;
}

// Step slot 5 to next inbound message. Populates M_MSG_ROW & ST_MR_*. Returns 1 if row loaded, 0 if done.
export func poll_msgs_next() {
  if (sqlitx::step(5) != SQLITE_ROW) {
    sqlitx::finalize(5);
    return 0;
  }
  st[ST_MR_ID]      = sqlitx::column_int64(5, 0);
  st[ST_MR_CONV_ID] = sqlitx::column_int64(5, 1);
  st[ST_MR_ACC_ID]  = sqlitx::column_int64(5, 2);
  let cl = sql_col_mem(5, 3, MR_CHAN, 30);
  let kl = sql_col_mem(5, 4, MR_KIND, 30);
  let sl = sql_col_mem(5, 5, MR_SUID, 250);
  let nl = sql_col_mem(5, 6, MR_SNAME, 500);
  let ctl = sql_col_mem(5, 7, MR_CTYPE, 60);
  let tl = sql_col_mem(5, 8, MR_TEXT, 8000);
  let tsl = sql_col_mem(5, 9, MR_TS, 60);

  st[ST_MR_CHAN_LEN]  = (cl > 0) ? cl : 0;
  st[ST_MR_SUID_LEN]  = (sl > 0) ? sl : 0;
  st[ST_MR_SNAME_LEN] = (nl > 0) ? nl : 0;
  st[ST_MR_CTYPE_LEN] = (ctl > 0) ? ctl : 0;
  st[ST_MR_TEXT_LEN]  = (tl > 0) ? tl : 0;
  st[ST_MR_TS_LEN]    = (tsl > 0) ? tsl : 0;
  // isGroup iff kind == "group" (g=103 r=114 o=111 u=117 p=112)
  let is_g = (kl == 5 && mem[MR_KIND] == 103 && mem[MR_KIND + 1] == 114 && mem[MR_KIND + 2] == 111 && mem[MR_KIND + 3] == 117 && mem[MR_KIND + 4] == 112) ? 1 : 0;
  st[ST_MR_IS_GRP] = is_g;
  return 1;
}

// Append JSON attachment objects for `msg_id` directly into mem[dst..dst_max).
// Uses ST_ATT_CNT to know whether to emit a leading comma. Returns new dst offset.
export func append_msg_attachments(msg_id, dst, dst_max) {
  if (sql_prep_cd(6, Q_SEL_ATTS.off, Q_SEL_ATTS.len) != 0) { return dst; }
  sqlitx::bind_int64(6, 1, msg_id);
  let p = dst;
  while (sqlitx::step(6) == SQLITE_ROW) {
    if (p + 160 >= dst_max) { break; }
    let aid = sqlitx::column_int64(6, 0);
    let kl = sql_col_mem(6, 1, M_TMP2, 64);
    if (st[ST_ATT_CNT] > 0) { mem[p] = 44; p += 1; }
    p = m_ap_cd(p, J_ATT_1.off, J_ATT_1.len);
    p = m_ap_i(p, msg_id);
    p = m_ap_cd(p, J_ATT_2.off, J_ATT_2.len);
    p = m_ap_i(p, aid);
    p = m_ap_cd(p, J_ATT_3.off, J_ATT_3.len);
    p = m_ap_jstr(p, M_TMP2, kl > 0 ? kl : 0);
    mem[p] = 125; p += 1;
    st[ST_ATT_CNT] += 1;
  }
  sqlitx::finalize(6);
  return p;
}
