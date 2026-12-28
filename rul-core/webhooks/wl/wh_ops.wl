module wh_ops;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #732: NDJSON RPC dispatcher, multi-channel filter & debounce batcher,
// non-blocking fork/pipe2 delivery supervisor (MAX_CONCURRENT_DELIVERIES=4),
// selective exponential retry queue, and 0600 O_NOFOLLOW audit.jsonl writer.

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

import json::init(0)         @j_src,j_tape,j_stk,j_out;
import json::parse(1)        @j_src,j_tape,j_stk;
import json::node_kind(1)    @j_tape;
import json::node_off(1)     @j_tape;
import json::node_len(1)     @j_tape;
import json::node_size(1)    @j_tape;
import json::node_next(1)    @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::arr_get(2)      @j_tape;
import json::read_i64(1)     @j_src,j_tape;
import json::unescape_str(2) @j_src,j_tape,j_out;

import wh_http::parse_and_validate_url(2) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;
import wh_http::deliver_staged(1)         @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,sha_msg,sha_key,sha_out,sha_st;

import wh_db::init_db(0)                 @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::close_db(0)                @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::save_watermark(1)          @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::op_list(0)                 @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::op_create(0)               @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::op_update(1)               @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::op_delete(1)               @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::load_delivery_target(1)    @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::update_health(4)           @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::refresh_active_webhooks(0) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::poll_msgs_begin(0)         @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::poll_msgs_next(0)          @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;
import wh_db::append_msg_attachments(3)  @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n;

ffi c_write   "libc.so.6" "write"   (i, ro, i)  -> i64;
ffi c_read    "libc.so.6" "read"    (i, mut, i) -> i64;
ffi c_open    "libc.so.6" "open"    (nul, i, i) -> i32;
ffi c_close   "libc.so.6" "close"   (i)         -> i32;
ffi c_fchmod  "libc.so.6" "fchmod"  (i, i)      -> i32;
ffi c_pipe2   "libc.so.6" "pipe2"   (mut, i)    -> i32;
ffi c_fork    "libc.so.6" "fork"    ()          -> i32;
ffi c_waitpid "libc.so.6" "waitpid" (i, mut, i) -> i32;
ffi c_kill    "libc.so.6" "kill"    (i, i)      -> i32;
ffi c_exit    "libc.so.6" "_exit"   (i)         -> void;
ffi c_poll    "libc.so.6" "poll"    (mut, i, i) -> i32;

const O_CLOEXEC  = 524288;
const O_NOFOLLOW = 131072;
const O_AUDIT    = 656449; // O_WRONLY(1) | O_CREAT(64) | O_APPEND(1024) | O_NOFOLLOW(131072) | O_CLOEXEC(524288)
const WNOHANG    = 1;

// JSON keys & ops
data K_ID           str "id";
data K_OP           str "op";
data K_ARGS         str "args";
data K_PARAMS       str "params";
data OP_PING        str "ping";
data OP_INFO        str "engine.info";
data OP_WH_LIST     str "webhooks.list";
data OP_WH_CREATE   str "webhooks.create";
data OP_WH_UPDATE   str "webhooks.update";
data OP_WH_DELETE   str "webhooks.delete";
data OP_WH_TEST     str "webhooks.test";

data AK_NAME        str "name";
data AK_CLIENT      str "clientName";
data AK_CLIENT_S    str "client_name";
data AK_ENABLED     str "enabled";
data AK_URL         str "url";
data AK_SECRET      str "signingSecret";
data AK_SECRET_S    str "signing_secret";
data AK_CLR_SEC     str "clearSigningSecret";
data AK_CLR_SEC_S   str "clear_signing_secret";
data AK_CHANNELS    str "channels";
data AK_CHANNEL     str "channel";
data AK_ACC_IDS     str "accountIds";
data AK_ACC_IDS_S   str "account_ids";
data AK_INC_GRP     str "includeGroups";
data AK_INC_GRP_S   str "include_groups";
data AK_CONV_IDS    str "conversationIds";
data AK_CONV_IDS_S  str "conversation_ids";
data AK_SNDR_IDS    str "senderExternalIds";
data AK_SNDR_IDS_S  str "sender_external_ids";
data AK_PCODE       str "projectCode";
data AK_PCODE_S     str "project_code";
data AK_DEB         str "debounceMs";
data AK_DEB_S       str "debounce_ms";
data AK_MWAIT       str "maxWaitMs";
data AK_MWAIT_S     str "max_wait_ms";

// Valid channel names
data CH_ZALO        str "zalo";
data CH_WA          str "whatsapp";
data CH_TG          str "telegram";
data CH_EMAIL       str "email";
data CH_MSG         str "messenger";

// Reply framing
data R_PRE          str "{\"id\":";
data R_NULL         str "null";
data R_OK_MID       str ",\"ok\":";
data R_ERR_1        str ",\"err\":{\"code\":";
data R_ERR_2        str ",\"errorCode\":";
data R_ERR_3        str ",\"message\":";
data R_ERR_END      str "}}\n";
data R_PONG         str "\"pong\"";
data R_INFO         str "{\"name\":\"rsale-webhook-worker\",\"version\":\"0.1.0\"}";
data R_DEL_1        str "{\"deleted\":true,\"id\":";
data R_TEST_1       str "{\"ok\":";
data R_TEST_2       str ",\"id\":";
data R_TEST_3       str ",\"status\":";
data R_TEST_4       str ",\"httpCode\":";
data R_TEST_5       str ",\"errorCode\":";
data R_TEST_6       str ",\"latencyMs\":";
data R_TEST_PEND    str ",\"pending\":true";
data S_TRUE         str "true";
data S_FALSE        str "false";
data S_OK_L         str "\"ok\"";
data S_ERR_L        str "\"error\"";
data S_PEND_L       str "\"pending\"";

// Error codes & messages
data EC_BAD_JSON    str "INVALID_JSON";
data EC_BAD_ARGS    str "INVALID_ARGS";
data EC_SSRF        str "SSRF_BLOCKED";
data EC_NOT_FOUND   str "NOT_FOUND";
data EC_LIMIT       str "LIMIT_EXCEEDED";
data EC_UNSUP       str "UNSUPPORTED_OP";
data EC_DB          str "DB_ERROR";
data EM_BAD_JSON    str "invalid NDJSON request";
data EM_TOO_LONG    str "request line exceeds limit";
data EM_BAD_ARGS    str "invalid arguments";
data EM_SSRF        str "webhook URL rejected by SSRF policy";
data EM_NOT_FOUND   str "webhook not found";
data EM_LIMIT       str "maximum of 64 webhooks reached";
data EM_UNSUP       str "unsupported op";
data EM_DB          str "database error";

// Outbound payload JSON snippets
data P_1            str "{\"event\":\"message.inbound\",\"channel\":";
data P_2            str ",\"accountId\":";
data P_3            str ",\"channelAccountId\":";
data P_4            str ",\"conversationId\":";
data P_5            str ",\"senderUid\":";
data P_6            str ",\"senderName\":";
data P_7            str ",\"text\":";
data P_8            str ",\"ts\":";
data P_9            str ",\"isGroup\":";
data P_10           str ",\"messageCount\":";
data P_11           str ",\"attachments\":[";
data P_12           str "],\"test\":";
data P_PC           str ",\"projectCode\":";
data P_DELIV_PFX    str "whd-";
data P_TEST_CH      str "zalo";
data P_TEST_SUID    str "rsale-test";
data P_TEST_SNAME   str "RSale Webhook Test";
data P_TEST_TEXT    str "RSale webhook test event";
data P_PH_IMG       str "[image]";
data P_PH_VID       str "[video]";
data P_PH_AUD       str "[audio]";
data P_PH_FILE      str "[file]";
data P_PH_STK       str "[sticker]";
data P_PH_MSG       str "[message]";
data CT_IMG         str "image";
data CT_VID         str "video";
data CT_AUD         str "audio";
data CT_FILE        str "file";
data CT_STK         str "sticker";

// Audit log snippets
data AU_1           str "{\"ts_ms\":";
data AU_2           str ",\"client\":\"webhook-worker\",\"scope\":\"webhooks\",\"op\":\"webhook.deliver\",\"status\":\"error\",\"target\":\"webhook:";
data AU_3           str "\"}\n";

// Fixed error enum names
data E_OK           str "OK";
data E_SSRF         str "SSRF_BLOCKED";
data E_DNS          str "DNS_FAILED";
data E_CONN         str "CONNECT_FAILED";
data E_TLS          str "TLS_FAILED";
data E_TO           str "TIMEOUT";
data E_3XX          str "HTTP_3XX";
data E_4XX          str "HTTP_4XX";
data E_429          str "HTTP_429";
data E_5XX          str "HTTP_5XX";
data E_IO           str "IO_ERROR";
data E_BUSY         str "BUSY";

include "wh_layout.wl";

export func init() {
  json::init();
  return wh_db::init_db();
}

func err_enum_to_mem(ec, dst) {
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

func write_stdout(off, len) {
  let done = 0;
  while (done < len) {
    let w = c_write(1, @mem(off + done, len - done), len - done);
    if (w <= 0) { return -1; }
    done += w;
  }
  return 0;
}

func send_ok_raw(body_off, body_len) {
  // Build header in M_TMP4, write header + body + '\n'
  let p = m_ap_cd(M_TMP4, R_PRE.off, R_PRE.len);
  let il = st[ST_REQ_ID_LEN];
  if (il > 0) { p = m_cpy(p, M_REQ_ID, il); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_OK_MID.off, R_OK_MID.len);
  write_stdout(M_TMP4, p - M_TMP4);
  if (body_len > 0) { write_stdout(body_off, body_len); }
  mem[M_TMP4] = 125;
  mem[M_TMP4 + 1] = 10;
  write_stdout(M_TMP4, 2);
  return 0;
}

func send_err(ecoff, eclen, moff, mlen) {
  let code = st[ST_CRUD_NEW_ID];
  let p = m_ap_cd(M_TMP4, R_PRE.off, R_PRE.len);
  let il = st[ST_REQ_ID_LEN];
  if (il > 0) { p = m_cpy(p, M_REQ_ID, il); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_ERR_1.off, R_ERR_1.len);
  p = m_ap_i(p, code);
  p = m_ap_cd(p, R_ERR_2.off, R_ERR_2.len);
  mem[p] = 34; p += 1;
  p = m_ap_cd(p, ecoff, eclen);
  mem[p] = 34; p += 1;
  p = m_ap_cd(p, R_ERR_3.off, R_ERR_3.len);
  mem[p] = 34; p += 1;
  p = m_ap_cd(p, moff, mlen);
  mem[p] = 34; p += 1;
  p = m_ap_cd(p, R_ERR_END.off, R_ERR_END.len);
  write_stdout(M_TMP4, p - M_TMP4);
  return 0;
}

func err_bad_args()  { st[ST_CRUD_NEW_ID] = -100; return send_err(EC_BAD_ARGS.off, EC_BAD_ARGS.len, EM_BAD_ARGS.off, EM_BAD_ARGS.len); }
func err_bad_json()  { st[ST_CRUD_NEW_ID] = -100; return send_err(EC_BAD_JSON.off, EC_BAD_JSON.len, EM_BAD_JSON.off, EM_BAD_JSON.len); }
func err_ssrf()      { st[ST_CRUD_NEW_ID] = -100; return send_err(EC_SSRF.off, EC_SSRF.len, EM_SSRF.off, EM_SSRF.len); }
func err_limit()     { st[ST_CRUD_NEW_ID] = -100; return send_err(EC_LIMIT.off, EC_LIMIT.len, EM_LIMIT.off, EM_LIMIT.len); }
func err_not_found() { st[ST_CRUD_NEW_ID] = -104; return send_err(EC_NOT_FOUND.off, EC_NOT_FOUND.len, EM_NOT_FOUND.off, EM_NOT_FOUND.len); }
func err_unsup()     { st[ST_CRUD_NEW_ID] = -102; return send_err(EC_UNSUP.off, EC_UNSUP.len, EM_UNSUP.off, EM_UNSUP.len); }
func err_db()        { st[ST_CRUD_NEW_ID] = -105; return send_err(EC_DB.off, EC_DB.len, EM_DB.off, EM_DB.len); }

export func line_too_long() {
  st[ST_REQ_ID_LEN] = 0;
  st[ST_CRUD_NEW_ID] = -100;
  return send_err(EC_BAD_ARGS.off, EC_BAD_ARGS.len, EM_TOO_LONG.off, EM_TOO_LONG.len);
}

// ---------------- JSON Helpers ----------------

func j_find(obj, coff, clen) {
  if (obj < 0) { return -1; }
  let i = 0;
  while (i < clen) { j_out[i] = cd[coff + i]; i += 1; }
  return json::obj_find_key(obj, 0, clen);
}

// Return the LAST occurrence of key in a JSON object so daemon-appended trusted fields (clientName)
// always override any duplicate key supplied earlier by an untrusted caller.
func j_find_last(obj, coff, clen) {
  if (obj < 0 || json::node_kind(obj) != J_OBJECT) { return -1; }
  let end = json::node_next(obj);
  let cur = obj + 1;
  let found = -1;
  while (cur < end && cur + 1 < end) {
    let val = cur + 1;
    let kl = json::unescape_str(cur, 0);
    if (kl == clen) {
      let eq = 1;
      let i = 0;
      while (i < clen) {
        if (j_out[i] != cd[coff + i]) { eq = 0; break; }
        i += 1;
      }
      if (eq == 1) { found = val; }
    }
    let nx = json::node_next(val);
    if (nx <= cur) { break; }
    cur = nx;
  }
  return found;
}

func j_find2(obj, c1o, c1l, c2o) {
  let idx = j_find(obj, c1o, c1l);
  if (idx >= 0) { return idx; }
  return -1;
}

func j_get_str(idx, dst, cap) {
  if (idx < 0 || json::node_kind(idx) != J_STRING) { return -1; }
  let n = json::unescape_str(idx, 0);
  if (n < 0 || n > cap) { return -1; }
  let i = 0;
  while (i < n) { mem[dst + i] = j_out[i]; i += 1; }
  if (n < cap) { mem[dst + n] = 0; }
  return n;
}

// Returns 0 or 1, or -1 if invalid type (accepts bool or int 0/1)
func j_get_bool_strict(idx) {
  if (idx < 0) { return -2; }
  let k = json::node_kind(idx);
  if (k == J_TRUE) { return 1; }
  if (k == J_FALSE) { return 0; }
  if (k == J_NUMBER) {
    let v = json::read_i64(idx);
    if (v == 0) { return 0; }
    if (v == 1) { return 1; }
  }
  return -1;
}

func has_ctrl(off, len) {
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c < 32 || c == 127) { return 1; }
    i += 1;
  }
  return 0;
}

func is_valid_channel(off, len) {
  if (m_eq_cd(off, len, CH_ZALO.off, CH_ZALO.len))  { return 1; }
  if (m_eq_cd(off, len, CH_WA.off, CH_WA.len))      { return 1; }
  if (m_eq_cd(off, len, CH_TG.off, CH_TG.len))      { return 1; }
  if (m_eq_cd(off, len, CH_EMAIL.off, CH_EMAIL.len)){ return 1; }
  if (m_eq_cd(off, len, CH_MSG.off, CH_MSG.len))    { return 1; }
  return 0;
}

// Parse JSON array of valid channel names into canonical JSON array at mem[dst..dst+cap). Returns len or -1.
func parse_channels_arr(idx, dst, cap) {
  if (json::node_kind(idx) != J_ARRAY) { return -1; }
  let cnt = json::node_size(idx);
  if (cnt < 0 || cnt > 16) { return -1; }
  let p = dst;
  mem[p] = 91; p += 1;
  let i = 0;
  while (i < cnt) {
    let el = json::arr_get(idx, i);
    let sl = j_get_str(el, M_TMP2, 32);
    if (sl <= 0 || is_valid_channel(M_TMP2, sl) == 0) { return -1; }
    if (i > 0) { mem[p] = 44; p += 1; }
    if ((p - dst) + sl + 4 >= cap) { return -1; }
    p = m_ap_jstr(p, M_TMP2, sl);
    i += 1;
  }
  mem[p] = 93; p += 1;
  return p - dst;
}

// Parse JSON array of positive int64s into canonical JSON array at mem[dst..dst+cap). Returns len or -1.
func parse_pos_int_arr(idx, dst, cap) {
  if (json::node_kind(idx) != J_ARRAY) { return -1; }
  let cnt = json::node_size(idx);
  if (cnt < 0 || cnt > 64) { return -1; }
  let p = dst;
  mem[p] = 91; p += 1;
  let i = 0;
  while (i < cnt) {
    let el = json::arr_get(idx, i);
    if (el < 0 || json::node_kind(el) != J_NUMBER) { return -1; }
    let v = json::read_i64(el);
    if (v <= 0) { return -1; }
    if (i > 0) { mem[p] = 44; p += 1; }
    if ((p - dst) + 24 >= cap) { return -1; }
    p = m_ap_i(p, v);
    i += 1;
  }
  mem[p] = 93; p += 1;
  return p - dst;
}

// Parse JSON array of non-empty strings (senderExternalIds) into canonical JSON array at mem[dst..dst+cap).
func parse_str_arr(idx, dst, cap) {
  if (json::node_kind(idx) != J_ARRAY) { return -1; }
  let cnt = json::node_size(idx);
  if (cnt < 0 || cnt > 64) { return -1; }
  let p = dst;
  mem[p] = 91; p += 1;
  let i = 0;
  while (i < cnt) {
    let el = json::arr_get(idx, i);
    let sl = j_get_str(el, M_TMP2, 128);
    if (sl <= 0 || has_ctrl(M_TMP2, sl) != 0) { return -1; }
    if (i > 0) { mem[p] = 44; p += 1; }
    if ((p - dst) + sl * 2 + 4 >= cap) { return -1; }
    p = m_ap_jstr(p, M_TMP2, sl);
    i += 1;
  }
  mem[p] = 93; p += 1;
  return p - dst;
}

// ---------------- CRUD Field Parsing ----------------

func reset_crud(is_create) {
  m_zero(C_SECRET, 1536);
  m_zero(C_URL, 2560);
  let i = CRUD_ID;
  while (i <= CRUD_LIST_CH_LEN) { st[i] = 0; i += 1; }
  if (is_create != 0) {
    st[CRUD_ENABLED] = 1;
    st[CRUD_INCGRP] = 0;
    st[CRUD_DEB] = 8000;
    st[CRUD_MWAIT] = 30000;
    mem[C_CHANNELS] = 91; mem[C_CHANNELS + 1] = 93; st[CRUD_CHAN_LEN] = 2;
    mem[C_ACC_IDS]  = 91; mem[C_ACC_IDS + 1]  = 93; st[CRUD_ACC_LEN]  = 2;
    mem[C_CONV_IDS] = 91; mem[C_CONV_IDS + 1] = 93; st[CRUD_CONV_LEN] = 2;
    mem[C_SNDR_IDS] = 91; mem[C_SNDR_IDS + 1] = 93; st[CRUD_SNDR_LEN] = 2;
  }
  return 0;
}

// Parse fields for create (is_create=1) or update (is_create=0).
// Returns 0 ok, -1 invalid args, -2 SSRF blocked.
func parse_crud_fields(args, is_create) {
  reset_crud(is_create);
  // name
  let x = j_find(args, AK_NAME.off, AK_NAME.len);
  if (x >= 0) {
    let l = j_get_str(x, C_NAME, 128);
    if (l < 1 || l > 120 || has_ctrl(C_NAME, l) != 0) { return -1; }
    st[CRUD_HAS_NAME] = 1;
    st[CRUD_NAME_LEN] = l;
  } else if (is_create != 0) { return -1; }

  // url
  x = j_find(args, AK_URL.off, AK_URL.len);
  if (x >= 0) {
    if (json::node_kind(x) != J_STRING) { return -1; }
    let l = j_get_str(x, C_URL, 2050);
    if (l <= 0) { return -2; }
    if (wh_http::parse_and_validate_url(C_URL, l) != 0) { return -2; }
    st[CRUD_HAS_URL] = 1;
    st[CRUD_URL_LEN] = l;
  } else if (is_create != 0) { return -1; }

  // clientName / client_name (immutable after create; take last clientName so daemon-injected authenticated identity cannot be spoofed)
  if (is_create != 0) {
    x = j_find_last(args, AK_CLIENT.off, AK_CLIENT.len);
    if (x < 0) { x = j_find_last(args, AK_CLIENT_S.off, AK_CLIENT_S.len); }
    if (x >= 0) {
      if (json::node_kind(x) == J_NULL) { st[CRUD_HAS_CLIENT] = 1; st[CRUD_CLIENT_LEN] = 0; }
      else {
        let l = j_get_str(x, C_CLIENT, 128);
        if (l < 0 || l > 120 || has_ctrl(C_CLIENT, l) != 0) { return -1; }
        st[CRUD_HAS_CLIENT] = 1;
        st[CRUD_CLIENT_LEN] = l;
      }
    }
  }

  // enabled
  x = j_find(args, AK_ENABLED.off, AK_ENABLED.len);
  if (x >= 0) {
    let b = j_get_bool_strict(x);
    if (b < 0) { return -1; }
    st[CRUD_HAS_ENABLED] = 1;
    st[CRUD_ENABLED] = b;
  }

  // clearSigningSecret / clear_signing_secret
  x = j_find(args, AK_CLR_SEC.off, AK_CLR_SEC.len);
  if (x < 0) { x = j_find(args, AK_CLR_SEC_S.off, AK_CLR_SEC_S.len); }
  if (x >= 0) {
    let b = j_get_bool_strict(x);
    if (b < 0) { return -1; }
    if (b == 1) { st[CRUD_CLR_SECRET] = 1; }
  }

  // signingSecret / signing_secret
  x = j_find(args, AK_SECRET.off, AK_SECRET.len);
  if (x < 0) { x = j_find(args, AK_SECRET_S.off, AK_SECRET_S.len); }
  if (x >= 0) {
    if (json::node_kind(x) == J_NULL) {
      st[CRUD_CLR_SECRET] = 1;
    } else {
      let l = j_get_str(x, C_SECRET, 1024);
      if (l < 0 || l > 1024) { return -1; }
      st[CRUD_HAS_SECRET] = 1;
      st[CRUD_SECRET_LEN] = l;
    }
  }

  // channels
  x = j_find(args, AK_CHANNELS.off, AK_CHANNELS.len);
  if (x >= 0) {
    let l = parse_channels_arr(x, C_CHANNELS, 500);
    if (l < 0) { return -1; }
    st[CRUD_HAS_CHAN] = 1;
    st[CRUD_CHAN_LEN] = l;
  }

  // accountIds / account_ids
  x = j_find(args, AK_ACC_IDS.off, AK_ACC_IDS.len);
  if (x < 0) { x = j_find(args, AK_ACC_IDS_S.off, AK_ACC_IDS_S.len); }
  if (x >= 0) {
    let l = parse_pos_int_arr(x, C_ACC_IDS, 1000);
    if (l < 0) { return -1; }
    st[CRUD_HAS_ACC] = 1;
    st[CRUD_ACC_LEN] = l;
  }

  // includeGroups / include_groups
  x = j_find(args, AK_INC_GRP.off, AK_INC_GRP.len);
  if (x < 0) { x = j_find(args, AK_INC_GRP_S.off, AK_INC_GRP_S.len); }
  if (x >= 0) {
    let b = j_get_bool_strict(x);
    if (b < 0) { return -1; }
    st[CRUD_HAS_INCGRP] = 1;
    st[CRUD_INCGRP] = b;
  }

  // conversationIds / conversation_ids
  x = j_find(args, AK_CONV_IDS.off, AK_CONV_IDS.len);
  if (x < 0) { x = j_find(args, AK_CONV_IDS_S.off, AK_CONV_IDS_S.len); }
  if (x >= 0) {
    let l = parse_pos_int_arr(x, C_CONV_IDS, 1000);
    if (l < 0) { return -1; }
    st[CRUD_HAS_CONV] = 1;
    st[CRUD_CONV_LEN] = l;
  }

  // senderExternalIds / sender_external_ids
  x = j_find(args, AK_SNDR_IDS.off, AK_SNDR_IDS.len);
  if (x < 0) { x = j_find(args, AK_SNDR_IDS_S.off, AK_SNDR_IDS_S.len); }
  if (x >= 0) {
    let l = parse_str_arr(x, C_SNDR_IDS, 2000);
    if (l < 0) { return -1; }
    st[CRUD_HAS_SNDR] = 1;
    st[CRUD_SNDR_LEN] = l;
  }

  // projectCode / project_code
  x = j_find(args, AK_PCODE.off, AK_PCODE.len);
  if (x < 0) { x = j_find(args, AK_PCODE_S.off, AK_PCODE_S.len); }
  if (x >= 0) {
    if (json::node_kind(x) == J_NULL) { st[CRUD_HAS_PCODE] = 1; st[CRUD_PCODE_LEN] = 0; }
    else {
      let l = j_get_str(x, C_PCODE, 64);
      if (l < 0 || l > 32 || has_ctrl(C_PCODE, l) != 0) { return -1; }
      st[CRUD_HAS_PCODE] = 1;
      st[CRUD_PCODE_LEN] = l;
    }
  }

  // debounceMs / debounce_ms (0..120000)
  x = j_find(args, AK_DEB.off, AK_DEB.len);
  if (x < 0) { x = j_find(args, AK_DEB_S.off, AK_DEB_S.len); }
  if (x >= 0) {
    if (json::node_kind(x) != J_NUMBER) { return -1; }
    let v = json::read_i64(x);
    if (v < 0 || v > 120000) { return -1; }
    st[CRUD_HAS_DEB] = 1;
    st[CRUD_DEB] = v;
  }

  // maxWaitMs / max_wait_ms (0..180000)
  x = j_find(args, AK_MWAIT.off, AK_MWAIT.len);
  if (x < 0) { x = j_find(args, AK_MWAIT_S.off, AK_MWAIT_S.len); }
  if (x >= 0) {
    if (json::node_kind(x) != J_NUMBER) { return -1; }
    let v = json::read_i64(x);
    if (v < 0 || v > 180000) { return -1; }
    st[CRUD_HAS_MWAIT] = 1;
    st[CRUD_MWAIT] = v;
  }

  return 0;
}

// ---------------- Batch & Retry Queue Management ----------------

func drop_batches_and_retries_for(wid) {
  let b = 0;
  while (b < MAX_BATCHES) {
    let mb = BATCH_META_BASE + b * BATCH_META_STRIDE;
    if (st[mb] != 0 && st[mb + 1] == wid) { st[mb] = 0; }
    b += 1;
  }
  let r = 0;
  while (r < MAX_RETRIES) {
    let rb = RETRY_BASE + r * RETRY_STRIDE;
    if (st[rb] != 0 && st[rb + 1] == wid) { st[rb] = 0; }
    r += 1;
  }
  return 0;
}

func make_delivery_id(wid, dst) {
  st[ST_DELIV_SEQ] += 1;
  let p = m_ap_cd(dst, P_DELIV_PFX.off, P_DELIV_PFX.len);
  p = m_ap_i(p, wid);
  mem[p] = 45; p += 1;
  p = m_ap_i(p, wh_wall_ms());
  mem[p] = 45; p += 1;
  p = m_ap_i(p, st[ST_DELIV_SEQ]);
  return p - dst;
}

// Append audit.jsonl line (0600, O_NOFOLLOW) on final delivery failure. Zero URL/secret/body.
func write_audit_failure(wid, err_code) {
  let p = m_ap_cd(M_TMP4, AU_1.off, AU_1.len);
  p = m_ap_i(p, wh_wall_ms());
  p = m_ap_cd(p, AU_2.off, AU_2.len);
  p = m_ap_i(p, wid);
  mem[p] = 58; p += 1;
  let el = err_enum_to_mem(err_code, p);
  p += el;
  p = m_ap_cd(p, AU_3.off, AU_3.len);

  let alen = st[ST_AUDIT_LEN];
  let fd = c_open(@mem(M_AUDIT_PATH, alen + 1), O_AUDIT, 0x180);
  if (fd < 0) { return -1; }
  c_fchmod(fd, 0x180);
  let total = p - M_TMP4;
  let sent = 0;
  while (sent < total) {
    let w = c_write(fd, @mem(M_TMP4 + sent, total - sent), total - sent);
    if (w <= 0) { break; }
    sent += w;
  }
  c_close(fd);
  return 0;
}

func is_retryable_err(ec) {
  if (ec == ERR_DNS_FAILED)     { return 1; }
  if (ec == ERR_CONNECT_FAILED) { return 1; }
  if (ec == ERR_TLS_FAILED)     { return 1; }
  if (ec == ERR_TIMEOUT)        { return 1; }
  if (ec == ERR_IO_ERROR)       { return 1; }
  if (ec == ERR_HTTP_429)       { return 1; }
  if (ec == ERR_HTTP_5XX)       { return 1; }
  return 0;
}

func find_free_child_slot() {
  let s = 0;
  while (s < MAX_CHILDREN) {
    if (st[CHILD_BASE + s * CHILD_STRIDE] == 0) { return s; }
    s += 1;
  }
  return -1;
}

func enqueue_retry(wid, next_att, cslot) {
  let r = 0;
  let slot = -1;
  while (r < MAX_RETRIES) {
    if (st[RETRY_BASE + r * RETRY_STRIDE] == 0) { slot = r; break; }
    r += 1;
  }
  if (slot < 0) { return -1; }
  let cb = CHILD_BASE + cslot * CHILD_STRIDE;
  let body_len = st[cb + 6];
  let did_len = st[cb + 7];
  let delay = 2000;
  let idx = next_att - 1;
  if (idx == 0) { delay = st[ST_RETRY_D0]; }
  else if (idx == 1) { delay = st[ST_RETRY_D1]; }
  else if (idx == 2) { delay = st[ST_RETRY_D2]; }

  let rb = RETRY_BASE + slot * RETRY_STRIDE;
  st[rb + 0] = 1;
  st[rb + 1] = wid;
  st[rb + 2] = next_att;
  st[rb + 3] = wh_now_ms() + delay;
  st[rb + 4] = body_len;
  st[rb + 5] = did_len;

  let src_io = IO_CHILD_BASE + cslot * IO_CHILD_STRIDE;
  let dst_io = IO_RETRY_BASE + slot * IO_RETRY_STRIDE;
  let i = 0;
  while (i < did_len) { io[dst_io + R_DID + i] = io[src_io + R_DID + i]; i += 1; }
  i = 0;
  while (i < body_len && i < R_BODY_CAP) { io[dst_io + R_BODY + i] = io[src_io + R_BODY + i]; i += 1; }
  return 0;
}

// Fork non-blocking child using already-staged DS_URL / DS_SECRET / DS_DID / DS_BODY.
// Returns child slot index (>= 0) on success or -1 if busy / fork error. Always wipes DS_SECRET & DS_URL in parent.
func spawn_staged_child(wid, attempt) {
  let cslot = find_free_child_slot();
  if (cslot < 0) {
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    return -1;
  }

  // Save DID + body into IO_CHILD_BASE[cslot] for potential retries (attempt >= 0)
  let did_len = st[ST_DS_DID_LEN];
  let body_len = st[ST_DS_BODY_LEN];
  let save_bl = (attempt >= 0) ? ((body_len < R_BODY_CAP) ? body_len : R_BODY_CAP) : 0;
  if (attempt >= 0) {
    let c_io = IO_CHILD_BASE + cslot * IO_CHILD_STRIDE;
    let i = 0;
    while (i < did_len && i < 128) { io[c_io + R_DID + i] = mem[DS_DID + i]; i += 1; }
    i = 0;
    while (i < save_bl) { io[c_io + R_BODY + i] = mem[DS_BODY + i]; i += 1; }
  }

  if (c_pipe2(@aux(AUX_PIPE, 8), O_CLOEXEC) != 0) {
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    return -1;
  }
  let rfd = aux_ld32s(AUX_PIPE);
  let wfd = aux_ld32s(AUX_PIPE + 4);

  let pid = c_fork();
  if (pid < 0) {
    c_close(rfd);
    c_close(wfd);
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    return -1;
  }
  if (pid == 0) {
    // Child process: close inherited parent FDs (lock FD, stdin/stdout, other pipes)
    c_close(rfd);
    c_close(0);
    c_close(1);
    if (st[ST_LOCK_FD] >= 0) { c_close(st[ST_LOCK_FD]); }
    let s = 0;
    while (s < MAX_CHILDREN) {
      let cb = CHILD_BASE + s * CHILD_STRIDE;
      if (st[cb] != 0 && st[cb + 2] >= 0) { c_close(st[cb + 2]); }
      s += 1;
    }
    wh_http::deliver_staged(st[ST_TIMEOUT_MS]);
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    aux_st64le(AUX_PIPE + 16, st[ST_HTTP_ERR]);
    aux_st64le(AUX_PIPE + 24, st[ST_HTTP_CODE]);
    aux_st64le(AUX_PIPE + 32, st[ST_HTTP_LAT_MS]);
    c_write(wfd, @aux(AUX_PIPE + 16, 24), 24);
    c_close(wfd);
    c_exit(0);
    return 0;
  }

  // Parent: close write end, wipe secret/URL immediately, record slot
  c_close(wfd);
  m_zero(DS_SECRET, 1536);
  m_zero(DS_URL, 2560);
  let cb = CHILD_BASE + cslot * CHILD_STRIDE;
  st[cb + 0] = 1;
  st[cb + 1] = pid;
  st[cb + 2] = rfd;
  st[cb + 3] = wid;
  st[cb + 4] = attempt;
  st[cb + 5] = wh_now_ms();
  st[cb + 6] = save_bl;
  st[cb + 7] = did_len;
  return cslot;
}

// Fork non-blocking child to deliver staged payload in DS_DID / DS_BODY.
// Caller must have copied DID to DS_DID (len ST_DS_DID_LEN) and JSON body to DS_BODY (len ST_DS_BODY_LEN).
func spawn_delivery_child(wid, attempt) {
  if (find_free_child_slot() < 0) { return -1; }
  let pl = wh_db::load_delivery_target(wid);
  if (pl < 0) {
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    return 0; // webhook deleted; drop quietly
  }
  let cslot = spawn_staged_child(wid, attempt);
  return (cslot >= 0) ? 0 : -1;
}

func finish_child_slot(s) {
  let cb = CHILD_BASE + s * CHILD_STRIDE;
  if (st[cb] == 0) { return 0; }
  let pid = st[cb + 1];
  let rfd = st[cb + 2];
  let wid = st[cb + 3];
  let att = st[cb + 4];
  let bl  = st[cb + 6];
  let dl  = st[cb + 7];

  let got = 0;
  while (got < 24) {
    let n = c_read(rfd, @aux(AUX_PIPE + 16 + got, 24 - got), 24 - got);
    if (n <= 0) { break; }
    got += n;
  }
  c_close(rfd);
  c_waitpid(pid, @aux(AUX_PIPE + 8, 4), 0);
  st[cb] = 0;
  st[cb + 1] = 0;
  st[cb + 2] = -1;

  let ec = ERR_IO_ERROR;
  let hc = 0;
  if (got == 24) {
    ec = aux_ld64le(AUX_PIPE + 16);
    hc = aux_ld64le(AUX_PIPE + 24);
  }
  let ok = (ec == ERR_OK) ? 1 : 0;
  wh_db::update_health(wid, ok, hc, ec);

  if (ok == 0) {
    if (att >= 0 && is_retryable_err(ec) != 0 && att < st[ST_RETRY_CNT] && bl > 0 && bl <= R_BODY_CAP) {
      if (enqueue_retry(wid, att + 1, s) != 0) {
        write_audit_failure(wid, ec);
      }
    } else {
      write_audit_failure(wid, ec);
    }
  }
  return 0;
}

export func reap_zombies() {
  while (1) {
    let p = c_waitpid(-1, @aux(AUX_PIPE + 8, 4), WNOHANG);
    if (p <= 0) { break; }
  }
  return 0;
}

// Fill aux[AUX_POLL+8..] with active child pipe_rd FDs. Returns total nfds (1 + active children).
export func poll_fill() {
  let nfds = 1;
  let s = 0;
  while (s < MAX_CHILDREN) {
    let cb = CHILD_BASE + s * CHILD_STRIDE;
    if (st[cb] != 0 && st[cb + 2] >= 0) {
      let off = AUX_POLL + nfds * 8;
      aux_st32le(off, st[cb + 2]);
      aux_st16le(off + 4, 1); // POLLIN
      aux_st16le(off + 6, 0);
      nfds += 1;
    }
    s += 1;
  }
  return nfds;
}

// Handle ready child pipe FDs from poll().
export func poll_handle(nfds) {
  let idx = 1;
  while (idx < nfds) {
    let off = AUX_POLL + idx * 8;
    let fd = aux_ld32s(off);
    let rev = aux_ld16le(off + 6);
    if ((rev & 0x19) != 0) { // POLLIN | POLLERR | POLLHUP
      let s = 0;
      while (s < MAX_CHILDREN) {
        let cb = CHILD_BASE + s * CHILD_STRIDE;
        if (st[cb] != 0 && st[cb + 2] == fd) {
          finish_child_slot(s);
          break;
        }
        s += 1;
      }
    }
    idx += 1;
  }
  reap_zombies();
  return 0;
}

// ---------------- Batch Flushing & Message Matching ----------------

func flush_batch(b) {
  let mb = BATCH_META_BASE + b * BATCH_META_STRIDE;
  if (st[mb] == 0) { return 0; }
  if (find_free_child_slot() < 0) { return -1; }

  let wid     = st[mb + 1];
  let cid     = st[mb + 2];
  let acc_id  = st[mb + 3];
  let is_grp  = st[mb + 4];
  let mcnt    = st[mb + 5];
  let tlen    = st[mb + 10];
  let chlen   = st[mb + 11];
  let suidlen = st[mb + 12];
  let snamlen = st[mb + 13];
  let tslen   = st[mb + 14];
  let pclen   = st[mb + 15];
  let bi      = IO_BATCH_BASE + b * IO_BATCH_STRIDE;

  // Build JSON body in DS_BODY
  let p = m_ap_cd(DS_BODY, P_1.off, P_1.len);
  p = m_ap_jstr_io(p, bi + B_CHAN, chlen);
  p = m_ap_cd(p, P_2.off, P_2.len);
  p = m_ap_i(p, acc_id);
  p = m_ap_cd(p, P_3.off, P_3.len);
  p = m_ap_i(p, acc_id);
  p = m_ap_cd(p, P_4.off, P_4.len);
  p = m_ap_i(p, cid);
  p = m_ap_cd(p, P_5.off, P_5.len);
  p = m_ap_jstr_io(p, bi + B_SUID, suidlen);
  p = m_ap_cd(p, P_6.off, P_6.len);
  p = m_ap_jstr_io(p, bi + B_SNAME, snamlen);
  p = m_ap_cd(p, P_7.off, P_7.len);
  let safe_tl = utf8_safe_len_io(bi + B_TEXT, tlen, 4000);
  p = m_ap_jstr_io(p, bi + B_TEXT, safe_tl);
  p = m_ap_cd(p, P_8.off, P_8.len);
  if (tslen > 0) {
    p = m_ap_jstr_io(p, bi + B_TS, tslen);
  } else {
    let nl = fmt_rfc3339(M_TMP2, sys_clock(0) / 1000000000);
    p = m_ap_jstr(p, M_TMP2, nl);
  }
  p = m_ap_cd(p, P_9.off, P_9.len);
  p = (is_grp != 0) ? m_ap_cd(p, S_TRUE.off, S_TRUE.len) : m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  p = m_ap_cd(p, P_10.off, P_10.len);
  p = m_ap_i(p, mcnt);
  p = m_ap_cd(p, P_11.off, P_11.len);

  // Query message_attachments at flush time ordered by (message_id ASC, id ASC)
  st[ST_ATT_CNT] = 0;
  let k = 0;
  while (k < mcnt) {
    let mid = io_ld64le(bi + B_MSG_IDS + k * 8);
    p = wh_db::append_msg_attachments(mid, p, DS_BODY + DS_BODY_CAP - 256);
    k += 1;
  }

  p = m_ap_cd(p, P_12.off, P_12.len);
  p = m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  if (pclen > 0) {
    p = m_ap_cd(p, P_PC.off, P_PC.len);
    p = m_ap_jstr_io(p, bi + B_PCODE, pclen);
  }
  mem[p] = 125; p += 1;

  st[ST_DS_BODY_LEN] = p - DS_BODY;
  st[ST_DS_DID_LEN] = make_delivery_id(wid, DS_DID);
  st[mb] = 0; // release batch slot before spawning

  return spawn_delivery_child(wid, 0);
}

// Match JSON string array mem[arr..arr+alen) against target mem[q..q+qlen)
func cache_str_arr_matches(arr, alen, q, qlen) {
  if (alen <= 2) { return 1; }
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

// Match JSON int array mem[arr..arr+alen) against positive int `val`
func cache_int_arr_matches(arr, alen, val) {
  if (alen <= 2) { return 1; }
  let i = 0;
  while (i < alen) {
    let c = mem[arr + i];
    if (c >= 48 && c <= 57) {
      let v = 0;
      while (i < alen && mem[arr + i] >= 48 && mem[arr + i] <= 57) {
        v = v * 10 + (mem[arr + i] - 48);
        i += 1;
      }
      if (v == val) { return 1; }
    } else {
      i += 1;
    }
  }
  return 0;
}

func append_msg_text_to_batch(bi, cur_len) {
  let tl = st[ST_MR_TEXT_LEN];
  let p = cur_len;
  // Determine piece in M_TMP2 (either MR_TEXT or media placeholder)
  let src = MR_TEXT;
  let slen = tl;
  if (slen <= 0) {
    let ctl = st[ST_MR_CTYPE_LEN];
    src = M_TMP2;
    if (m_eq_cd_ci(MR_CTYPE, ctl, CT_IMG.off, CT_IMG.len))       { slen = m_ap_cd(M_TMP2, P_PH_IMG.off, P_PH_IMG.len) - M_TMP2; }
    else if (m_eq_cd_ci(MR_CTYPE, ctl, CT_VID.off, CT_VID.len))  { slen = m_ap_cd(M_TMP2, P_PH_VID.off, P_PH_VID.len) - M_TMP2; }
    else if (m_eq_cd_ci(MR_CTYPE, ctl, CT_AUD.off, CT_AUD.len))  { slen = m_ap_cd(M_TMP2, P_PH_AUD.off, P_PH_AUD.len) - M_TMP2; }
    else if (m_eq_cd_ci(MR_CTYPE, ctl, CT_FILE.off, CT_FILE.len)){ slen = m_ap_cd(M_TMP2, P_PH_FILE.off, P_PH_FILE.len) - M_TMP2; }
    else if (m_eq_cd_ci(MR_CTYPE, ctl, CT_STK.off, CT_STK.len))  { slen = m_ap_cd(M_TMP2, P_PH_STK.off, P_PH_STK.len) - M_TMP2; }
    else if (ctl > 0 && ctl <= 32) {
      mem[M_TMP2] = 91;
      let e = m_cpy(M_TMP2 + 1, MR_CTYPE, ctl);
      mem[e] = 93;
      slen = (e + 1) - M_TMP2;
    } else {
      slen = m_ap_cd(M_TMP2, P_PH_MSG.off, P_PH_MSG.len) - M_TMP2;
    }
  }
  if (p > 0 && p < 4000) {
    io[bi + B_TEXT + p] = 10; // '\n'
    p += 1;
  }
  let rem = 4000 - p;
  if (rem > 0) {
    let take = (slen < rem) ? slen : rem;
    let i = 0;
    while (i < take) { io[bi + B_TEXT + p + i] = mem[src + i]; i += 1; }
    p += take;
    p = utf8_safe_len_io(bi + B_TEXT, p, 4000);
  }
  return p;
}

func enqueue_message_for_webhook(wslot) {
  let wb = WH_META_BASE + wslot * WH_META_STRIDE;
  let wid = st[wb + 0];
  let cid = st[ST_MR_CONV_ID];
  let now = wh_now_ms();

  // Look for existing batch for (wid, cid)
  let slot = -1;
  let free_slot = -1;
  let oldest_slot = -1;
  let oldest_ms = 0;
  let b = 0;
  while (b < MAX_BATCHES) {
    let mb = BATCH_META_BASE + b * BATCH_META_STRIDE;
    if (st[mb] != 0) {
      if (st[mb + 1] == wid && st[mb + 2] == cid) { slot = b; break; }
      if (oldest_slot < 0 || st[mb + 6] < oldest_ms) { oldest_slot = b; oldest_ms = st[mb + 6]; }
    } else if (free_slot < 0) {
      free_slot = b;
    }
    b += 1;
  }

  if (slot < 0) {
    if (free_slot < 0) {
      // At 128-batch cap: flush oldest batch to make room
      if (oldest_slot >= 0) {
        flush_batch(oldest_slot);
        if (st[BATCH_META_BASE + oldest_slot * BATCH_META_STRIDE] == 0) { free_slot = oldest_slot; }
      }
      if (free_slot < 0) { return 0; }
    }
    slot = free_slot;
    let mb = BATCH_META_BASE + slot * BATCH_META_STRIDE;
    let bi = IO_BATCH_BASE + slot * IO_BATCH_STRIDE;
    st[mb + 0] = 1;
    st[mb + 1] = wid;
    st[mb + 2] = cid;
    st[mb + 3] = st[ST_MR_ACC_ID];
    st[mb + 4] = st[ST_MR_IS_GRP];
    st[mb + 5] = 0;
    st[mb + 6] = now;
    st[mb + 7] = now;
    st[mb + 8] = st[wb + 3]; // debounce_ms
    st[mb + 9] = st[wb + 4]; // max_wait_ms
    st[mb + 10] = 0;
    let chlen = st[ST_MR_CHAN_LEN];
    let i = 0; while (i < chlen && i < 30) { io[bi + B_CHAN + i] = mem[MR_CHAN + i]; i += 1; }
    st[mb + 11] = i;
    let suidlen = st[ST_MR_SUID_LEN];
    i = 0; while (i < suidlen && i < 250) { io[bi + B_SUID + i] = mem[MR_SUID + i]; i += 1; }
    st[mb + 12] = i;
    let snamlen = st[ST_MR_SNAME_LEN];
    i = 0; while (i < snamlen && i < 500) { io[bi + B_SNAME + i] = mem[MR_SNAME + i]; i += 1; }
    st[mb + 13] = i;
    let tslen = st[ST_MR_TS_LEN];
    i = 0; while (i < tslen && i < 60) { io[bi + B_TS + i] = mem[MR_TS + i]; i += 1; }
    st[mb + 14] = i;
    let pclen = st[wb + 9];
    let cb = M_WH_CACHE + wslot * WC_STRIDE;
    i = 0; while (i < pclen && i < 60) { io[bi + B_PCODE + i] = mem[cb + WC_PCODE + i]; i += 1; }
    st[mb + 15] = i;
  }

  let mb = BATCH_META_BASE + slot * BATCH_META_STRIDE;
  let bi = IO_BATCH_BASE + slot * IO_BATCH_STRIDE;
  let cnt = st[mb + 5];
  if (cnt < MAX_BATCH_MSGS) {
    io_st64le(bi + B_MSG_IDS + cnt * 8, st[ST_MR_ID]);
    st[mb + 5] = cnt + 1;
  }
  st[mb + 7] = now;
  st[mb + 10] = append_msg_text_to_batch(bi, st[mb + 10]);

  // Update ts to latest message timestamp if present
  let tslen = st[ST_MR_TS_LEN];
  if (tslen > 0) {
    let i = 0; while (i < tslen && i < 60) { io[bi + B_TS + i] = mem[MR_TS + i]; i += 1; }
    st[mb + 14] = i;
  }
  // Fill senderUid / senderName if previously empty
  if (st[mb + 12] == 0 && st[ST_MR_SUID_LEN] > 0) {
    let sl = st[ST_MR_SUID_LEN];
    let i = 0; while (i < sl && i < 250) { io[bi + B_SUID + i] = mem[MR_SUID + i]; i += 1; }
    st[mb + 12] = i;
  }
  if (st[mb + 13] == 0 && st[ST_MR_SNAME_LEN] > 0) {
    let nl = st[ST_MR_SNAME_LEN];
    let i = 0; while (i < nl && i < 500) { io[bi + B_SNAME + i] = mem[MR_SNAME + i]; i += 1; }
    st[mb + 13] = i;
  }

  // If hit 50 messages or debounce_ms == 0, flush right away if a child slot is free
  if (st[mb + 5] >= MAX_BATCH_MSGS || st[mb + 8] == 0) {
    flush_batch(slot);
  }
  return 0;
}

func match_and_enqueue_current_msg() {
  let mid    = st[ST_MR_ID];
  let cid    = st[ST_MR_CONV_ID];
  let acc_id = st[ST_MR_ACC_ID];
  let is_grp = st[ST_MR_IS_GRP];
  let ch_len = st[ST_MR_CHAN_LEN];
  let su_len = st[ST_MR_SUID_LEN];

  let w = 0;
  let wcnt = st[ST_WH_COUNT];
  while (w < wcnt) {
    let wb = WH_META_BASE + w * WH_META_STRIDE;
    let cb = M_WH_CACHE + w * WC_STRIDE;
    let ok = 1;
    if (mid <= st[wb + 1]) { ok = 0; } // min_message_id guard
    if (ok != 0 && is_grp != 0 && st[wb + 2] == 0) { ok = 0; } // include_groups guard
    if (ok != 0 && cache_str_arr_matches(cb + WC_CHAN, st[wb + 5], MR_CHAN, ch_len) == 0) { ok = 0; }
    if (ok != 0 && cache_int_arr_matches(cb + WC_ACC, st[wb + 6], acc_id) == 0) { ok = 0; }
    if (ok != 0 && cache_int_arr_matches(cb + WC_CONV, st[wb + 7], cid) == 0) { ok = 0; }
    if (ok != 0 && cache_str_arr_matches(cb + WC_SNDR, st[wb + 8], MR_SUID, su_len) == 0) { ok = 0; }
    if (ok != 0) { enqueue_message_for_webhook(w); }
    w += 1;
  }
  return 0;
}

func flush_due_batches(now) {
  let b = 0;
  while (b < MAX_BATCHES) {
    let mb = BATCH_META_BASE + b * BATCH_META_STRIDE;
    if (st[mb] != 0) {
      let mcnt = st[mb + 5];
      let first_ms = st[mb + 6];
      let last_ms = st[mb + 7];
      let deb = st[mb + 8];
      let mwait = st[mb + 9];
      let due = 0;
      if (mcnt >= MAX_BATCH_MSGS || deb == 0) { due = 1; }
      else if ((now - last_ms) >= deb) { due = 1; }
      else if (mwait > 0 && (now - first_ms) >= mwait) { due = 1; }
      if (due != 0) {
        if (flush_batch(b) < 0) { break; } // all 4 child slots busy
      }
    }
    b += 1;
  }
  return 0;
}

func flush_due_retries(now) {
  let r = 0;
  while (r < MAX_RETRIES) {
    let rb = RETRY_BASE + r * RETRY_STRIDE;
    if (st[rb] != 0 && now >= st[rb + 3]) {
      if (find_free_child_slot() < 0) { break; }
      let wid = st[rb + 1];
      let att = st[rb + 2];
      let bl  = st[rb + 4];
      let dl  = st[rb + 5];
      let rio = IO_RETRY_BASE + r * IO_RETRY_STRIDE;
      let i = 0; while (i < dl && i < 128) { mem[DS_DID + i] = io[rio + R_DID + i]; i += 1; }
      st[ST_DS_DID_LEN] = i;
      i = 0; while (i < bl && i < R_BODY_CAP) { mem[DS_BODY + i] = io[rio + R_BODY + i]; i += 1; }
      st[ST_DS_BODY_LEN] = i;
      st[rb] = 0;
      spawn_delivery_child(wid, att);
    }
    r += 1;
  }
  return 0;
}

export func tick() {
  let now = wh_now_ms();
  st[ST_NOW_MS] = now;
  reap_zombies();

  if (st[ST_WH_DIRTY] != 0) {
    wh_db::refresh_active_webhooks();
  }

  // Poll SQLite for new inbound messages every ST_POLL_MS
  if (st[ST_LAST_DB_MS] == 0 || (now - st[ST_LAST_DB_MS]) >= st[ST_POLL_MS]) {
    st[ST_LAST_DB_MS] = now;
    if (wh_db::poll_msgs_begin() == 0) {
      let max_seen = st[ST_WATERMARK];
      while (wh_db::poll_msgs_next() == 1) {
        if (st[ST_MR_ID] > max_seen) { max_seen = st[ST_MR_ID]; }
        if (st[ST_WH_COUNT] > 0) { match_and_enqueue_current_msg(); }
      }
      if (max_seen > st[ST_WATERMARK]) {
        wh_db::save_watermark(max_seen);
      }
    }
  }

  flush_due_batches(now);
  flush_due_retries(now);
  return 0;
}

export func next_poll_ms() {
  let now = wh_now_ms();
  let best = st[ST_POLL_MS];
  if (best < 50) { best = 50; }
  if (st[ST_LAST_DB_MS] > 0) {
    let rem_db = (st[ST_LAST_DB_MS] + st[ST_POLL_MS]) - now;
    if (rem_db < 1) { rem_db = 1; }
    if (rem_db < best) { best = rem_db; }
  }
  let has_slot = (find_free_child_slot() >= 0) ? 1 : 0;
  let b = 0;
  while (b < MAX_BATCHES) {
    let mb = BATCH_META_BASE + b * BATCH_META_STRIDE;
    if (st[mb] != 0) {
      let d1 = (st[mb + 7] + st[mb + 8]) - now;
      let d2 = (st[mb + 9] > 0) ? ((st[mb + 6] + st[mb + 9]) - now) : d1;
      let d = (d2 < d1) ? d2 : d1;
      if (st[mb + 5] >= MAX_BATCH_MSGS || st[mb + 8] == 0) { d = 0; }
      if (d <= 0) {
        if (has_slot != 0) { return 1; }
      } else if (d < best) {
        best = d;
      }
    }
    b += 1;
  }
  let r = 0;
  while (r < MAX_RETRIES) {
    let rb = RETRY_BASE + r * RETRY_STRIDE;
    if (st[rb] != 0) {
      let d = st[rb + 3] - now;
      if (d <= 0) {
        if (has_slot != 0) { return 1; }
      } else if (d < best) {
        best = d;
      }
    }
    r += 1;
  }
  return best;
}

// ---------------- RPC Handlers ----------------

func handle_wh_list(args) {
  st[CRUD_LIST_EN] = -1;
  st[CRUD_LIST_CH_LEN] = 0;
  if (args >= 0) {
    let x = j_find(args, AK_ENABLED.off, AK_ENABLED.len);
    if (x >= 0 && json::node_kind(x) != J_NULL) {
      let b = j_get_bool_strict(x);
      if (b < 0) { err_bad_args(); return 0; }
      st[CRUD_LIST_EN] = b;
    }
    x = j_find(args, AK_CHANNEL.off, AK_CHANNEL.len);
    if (x >= 0 && json::node_kind(x) != J_NULL) {
      let l = j_get_str(x, C_LIST_CH, 32);
      if (l <= 0 || is_valid_channel(C_LIST_CH, l) == 0) {
        err_bad_args();
        return 0;
      }
      st[CRUD_LIST_CH_LEN] = l;
    }
  }
  if (wh_db::op_list() < 0) {
    err_db();
    return 0;
  }
  send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
  return 0;
}

func handle_wh_create(args) {
  if (args < 0) { err_bad_args(); return 0; }
  let pr = parse_crud_fields(args, 1);
  if (pr == -2) {
    m_zero(C_SECRET, 1536); m_zero(C_URL, 2560);
    err_ssrf();
    return 0;
  }
  if (pr < 0) {
    m_zero(C_SECRET, 1536); m_zero(C_URL, 2560);
    err_bad_args();
    return 0;
  }
  let rc = wh_db::op_create();
  if (rc == -409) { err_limit(); return 0; }
  if (rc < 0)     { err_db(); return 0; }
  send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
  return 0;
}

func handle_wh_update(args) {
  if (args < 0) { err_bad_args(); return 0; }
  let id_idx = j_find(args, K_ID.off, K_ID.len);
  if (id_idx < 0 || json::node_kind(id_idx) != J_NUMBER) {
    err_bad_args();
    return 0;
  }
  let wid = json::read_i64(id_idx);
  if (wid <= 0) { err_bad_args(); return 0; }

  let pr = parse_crud_fields(args, 0);
  if (pr == -2) {
    m_zero(C_SECRET, 1536); m_zero(C_URL, 2560);
    err_ssrf();
    return 0;
  }
  if (pr < 0) {
    m_zero(C_SECRET, 1536); m_zero(C_URL, 2560);
    err_bad_args();
    return 0;
  }
  let rc = wh_db::op_update(wid);
  if (rc == -404) { err_not_found(); return 0; }
  if (rc < 0)     { err_db(); return 0; }
  if (st[CRUD_HAS_ENABLED] != 0 && st[CRUD_ENABLED] == 0) {
    drop_batches_and_retries_for(wid);
  }
  send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
  return 0;
}

func handle_wh_delete(args) {
  if (args < 0) { err_bad_args(); return 0; }
  let id_idx = j_find(args, K_ID.off, K_ID.len);
  if (id_idx < 0 || json::node_kind(id_idx) != J_NUMBER) {
    err_bad_args();
    return 0;
  }
  let wid = json::read_i64(id_idx);
  if (wid <= 0) { err_bad_args(); return 0; }

  drop_batches_and_retries_for(wid);
  let rc = wh_db::op_delete(wid);
  if (rc == -404) { err_not_found(); return 0; }
  if (rc < 0)     { err_db(); return 0; }
  let p = m_ap_cd(M_JSON_RESP, R_DEL_1.off, R_DEL_1.len);
  p = m_ap_i(p, wid);
  mem[p] = 125; p += 1;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func send_wh_test_done(wid, hc, ec, lat) {
  // Reply: {"ok":bool,"id":wid,"status":"ok"|"error","httpCode":int|null,"errorCode":"...","latencyMs":int}
  let is_ok = (ec == ERR_OK) ? 1 : 0;
  let p = m_ap_cd(M_JSON_RESP, R_TEST_1.off, R_TEST_1.len);
  p = (is_ok != 0) ? m_ap_cd(p, S_TRUE.off, S_TRUE.len) : m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  p = m_ap_cd(p, R_TEST_2.off, R_TEST_2.len);
  p = m_ap_i(p, wid);
  p = m_ap_cd(p, R_TEST_3.off, R_TEST_3.len);
  p = (is_ok != 0) ? m_ap_cd(p, S_OK_L.off, S_OK_L.len) : m_ap_cd(p, S_ERR_L.off, S_ERR_L.len);
  p = m_ap_cd(p, R_TEST_4.off, R_TEST_4.len);
  if (hc > 0) { p = m_ap_i(p, hc); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_TEST_5.off, R_TEST_5.len);
  mem[p] = 34; p += 1;
  if (ec == -2) { p = m_ap_cd(p, E_BUSY.off, E_BUSY.len); }
  else { p += err_enum_to_mem(ec, p); }
  mem[p] = 34; p += 1;
  p = m_ap_cd(p, R_TEST_6.off, R_TEST_6.len);
  p = m_ap_i(p, lat);
  mem[p] = 125; p += 1;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func send_wh_test_pending(wid, elapsed) {
  // Reply: {"ok":true,"id":wid,"status":"pending","pending":true,"httpCode":null,"errorCode":null,"latencyMs":elapsed}
  let p = m_ap_cd(M_JSON_RESP, R_TEST_1.off, R_TEST_1.len);
  p = m_ap_cd(p, S_TRUE.off, S_TRUE.len);
  p = m_ap_cd(p, R_TEST_2.off, R_TEST_2.len);
  p = m_ap_i(p, wid);
  p = m_ap_cd(p, R_TEST_3.off, R_TEST_3.len);
  p = m_ap_cd(p, S_PEND_L.off, S_PEND_L.len);
  p = m_ap_cd(p, R_TEST_PEND.off, R_TEST_PEND.len);
  p = m_ap_cd(p, R_TEST_4.off, R_TEST_4.len);
  p = m_ap_cd(p, R_NULL.off, R_NULL.len);
  p = m_ap_cd(p, R_TEST_5.off, R_TEST_5.len);
  p = m_ap_cd(p, R_NULL.off, R_NULL.len);
  p = m_ap_cd(p, R_TEST_6.off, R_TEST_6.len);
  p = m_ap_i(p, elapsed);
  mem[p] = 125; p += 1;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_wh_test(args) {
  if (args < 0) { err_bad_args(); return 0; }
  let id_idx = j_find(args, K_ID.off, K_ID.len);
  if (id_idx < 0 || json::node_kind(id_idx) != J_NUMBER) {
    err_bad_args();
    return 0;
  }
  let wid = json::read_i64(id_idx);
  if (wid <= 0) { err_bad_args(); return 0; }

  let pclen = wh_db::load_delivery_target(wid);
  if (pclen == -404) { err_not_found(); return 0; }
  if (pclen < 0)     { err_db(); return 0; }

  // Static SSRF check immediately (<1ms) before spawning child
  if (wh_http::parse_and_validate_url(DS_URL, st[ST_DS_URL_LEN]) != 0) {
    m_zero(DS_SECRET, 1536);
    m_zero(DS_URL, 2560);
    wh_db::update_health(wid, 0, 0, ERR_SSRF_BLOCKED);
    send_wh_test_done(wid, 0, ERR_SSRF_BLOCKED, 0);
    return 0;
  }

  // Build test payload in DS_BODY
  let p = m_ap_cd(DS_BODY, P_1.off, P_1.len);
  mem[p] = 34; p += 1; p = m_ap_cd(p, P_TEST_CH.off, P_TEST_CH.len); mem[p] = 34; p += 1;
  p = m_ap_cd(p, P_2.off, P_2.len); p = m_ap_i(p, 0);
  p = m_ap_cd(p, P_3.off, P_3.len); p = m_ap_i(p, 0);
  p = m_ap_cd(p, P_4.off, P_4.len); p = m_ap_i(p, 0);
  p = m_ap_cd(p, P_5.off, P_5.len);
  mem[p] = 34; p += 1; p = m_ap_cd(p, P_TEST_SUID.off, P_TEST_SUID.len); mem[p] = 34; p += 1;
  p = m_ap_cd(p, P_6.off, P_6.len);
  mem[p] = 34; p += 1; p = m_ap_cd(p, P_TEST_SNAME.off, P_TEST_SNAME.len); mem[p] = 34; p += 1;
  p = m_ap_cd(p, P_7.off, P_7.len);
  mem[p] = 34; p += 1; p = m_ap_cd(p, P_TEST_TEXT.off, P_TEST_TEXT.len); mem[p] = 34; p += 1;
  p = m_ap_cd(p, P_8.off, P_8.len);
  let tsl = fmt_rfc3339(M_TMP2, sys_clock(0) / 1000000000);
  p = m_ap_jstr(p, M_TMP2, tsl);
  p = m_ap_cd(p, P_9.off, P_9.len); p = m_ap_cd(p, S_FALSE.off, S_FALSE.len);
  p = m_ap_cd(p, P_10.off, P_10.len); p = m_ap_i(p, 1);
  p = m_ap_cd(p, P_11.off, P_11.len);
  p = m_ap_cd(p, P_12.off, P_12.len); p = m_ap_cd(p, S_TRUE.off, S_TRUE.len);
  if (pclen > 0) {
    p = m_ap_cd(p, P_PC.off, P_PC.len);
    p = m_ap_jstr(p, M_TMP3, pclen);
  }
  mem[p] = 125; p += 1;

  st[ST_DS_BODY_LEN] = p - DS_BODY;
  st[ST_DS_DID_LEN] = make_delivery_id(wid, DS_DID);

  // Fork non-blocking delivery child (attempt == -1 -> 0 retries in finish_child_slot)
  let t0 = wh_now_ms();
  let cslot = spawn_staged_child(wid, -1);
  if (cslot < 0) {
    send_wh_test_done(wid, 0, -2, 0);
    return 0;
  }

  let cb = CHILD_BASE + cslot * CHILD_STRIDE;
  let pid = st[cb + 1];
  let rfd = st[cb + 2];

  // Wait up to 25 ms on isolated AUX_TPOLL so fast local targets return synchronously
  // while slow/blackhole targets return pending immediately without blocking /healthz.
  let ready = 0;
  while (1) {
    let rem = 25 - (wh_now_ms() - t0);
    if (rem <= 0) { break; }
    aux_st32le(AUX_TPOLL, rfd);
    aux_st16le(AUX_TPOLL + 4, 1); // POLLIN
    aux_st16le(AUX_TPOLL + 6, 0);
    let pr = c_poll(@aux(AUX_TPOLL, 8), 1, rem);
    if (pr > 0) {
      let rev = aux_ld16le(AUX_TPOLL + 6);
      if ((rev & 0x19) != 0) { ready = 1; break; }
    } else if (pr == 0) {
      break;
    }
  }

  if (ready == 0) {
    let elapsed = wh_now_ms() - t0;
    if (elapsed < 0) { elapsed = 0; }
    send_wh_test_pending(wid, elapsed);
    return 0;
  }

  let got = 0;
  while (got < 24) {
    let n = c_read(rfd, @aux(AUX_PIPE + 16 + got, 24 - got), 24 - got);
    if (n <= 0) { break; }
    got += n;
  }
  c_close(rfd);
  c_waitpid(pid, @aux(AUX_PIPE + 8, 4), 0);
  st[cb] = 0;
  st[cb + 1] = 0;
  st[cb + 2] = -1;

  let ec = ERR_IO_ERROR;
  let hc = 0;
  let lat = wh_now_ms() - t0;
  if (got == 24) {
    ec = aux_ld64le(AUX_PIPE + 16);
    hc = aux_ld64le(AUX_PIPE + 24);
    lat = aux_ld64le(AUX_PIPE + 32);
  }
  let is_ok = (ec == ERR_OK) ? 1 : 0;
  wh_db::update_health(wid, is_ok, hc, ec);
  send_wh_test_done(wid, hc, ec, lat);
  return 0;
}

export func handle_line(off, len) {
  st[ST_NOW_MS] = wh_now_ms();
  st[ST_REQ_ID_LEN] = 0;

  let cur_js = region_len(j_src);
  if (cur_js < len + 16) { region_grow(j_src, (len + 16) - cur_js); }
  let i = 0;
  while (i < len) { j_src[i] = mem[off + i]; i += 1; }
  let nc = json::parse(len);
  if (nc < 1 || json::node_kind(0) != J_OBJECT) {
    err_bad_json();
    return 0;
  }

  // Preserve exact JSON `id` token (string or number)
  let id_idx = j_find(0, K_ID.off, K_ID.len);
  if (id_idx >= 0) {
    let ikind = json::node_kind(id_idx);
    let ioff = json::node_off(id_idx);
    let ilen = json::node_len(id_idx);
    if (ikind == J_STRING && ilen >= 0 && ilen <= 250) {
      mem[M_REQ_ID] = 34;
      i = 0; while (i < ilen) { mem[M_REQ_ID + 1 + i] = j_src[ioff + i]; i += 1; }
      mem[M_REQ_ID + 1 + ilen] = 34;
      st[ST_REQ_ID_LEN] = ilen + 2;
    } else if (ikind == J_NUMBER && ilen > 0 && ilen <= 64) {
      i = 0; while (i < ilen) { mem[M_REQ_ID + i] = j_src[ioff + i]; i += 1; }
      st[ST_REQ_ID_LEN] = ilen;
    }
  }

  let op_idx = j_find(0, K_OP.off, K_OP.len);
  let op_l = j_get_str(op_idx, M_TMP1, 128);
  if (op_l <= 0) {
    err_bad_args();
    return 0;
  }

  let args = j_find(0, K_ARGS.off, K_ARGS.len);
  if (args < 0) { args = j_find(0, K_PARAMS.off, K_PARAMS.len); }
  if (args >= 0 && json::node_kind(args) != J_OBJECT) { args = -1; }

  if (m_eq_cd(M_TMP1, op_l, OP_PING.off, OP_PING.len)) {
    m_ap_cd(M_JSON_RESP, R_PONG.off, R_PONG.len);
    send_ok_raw(M_JSON_RESP, R_PONG.len);
  } else if (m_eq_cd(M_TMP1, op_l, OP_INFO.off, OP_INFO.len)) {
    m_ap_cd(M_JSON_RESP, R_INFO.off, R_INFO.len);
    send_ok_raw(M_JSON_RESP, R_INFO.len);
  } else if (m_eq_cd(M_TMP1, op_l, OP_WH_LIST.off, OP_WH_LIST.len)) {
    handle_wh_list(args);
  } else if (m_eq_cd(M_TMP1, op_l, OP_WH_CREATE.off, OP_WH_CREATE.len)) {
    handle_wh_create(args);
  } else if (m_eq_cd(M_TMP1, op_l, OP_WH_UPDATE.off, OP_WH_UPDATE.len)) {
    handle_wh_update(args);
  } else if (m_eq_cd(M_TMP1, op_l, OP_WH_DELETE.off, OP_WH_DELETE.len)) {
    handle_wh_delete(args);
  } else if (m_eq_cd(M_TMP1, op_l, OP_WH_TEST.off, OP_WH_TEST.len)) {
    handle_wh_test(args);
  } else {
    err_unsup();
  }

  // Wipe parsed JSON input (may contain signingSecret)
  i = 0; while (i < len) { j_src[i] = 0; i += 1; }
  return 0;
}

export func shutdown() {
  // Cleanly terminate and reap all active delivery children
  let s = 0;
  while (s < MAX_CHILDREN) {
    let cb = CHILD_BASE + s * CHILD_STRIDE;
    if (st[cb] != 0) {
      let pid = st[cb + 1];
      let rfd = st[cb + 2];
      if (rfd >= 0) { c_close(rfd); }
      if (pid > 0) {
        c_kill(pid, 15); // SIGTERM
        c_waitpid(pid, @aux(AUX_PIPE + 8, 4), 0);
      }
      st[cb] = 0;
    }
    s += 1;
  }
  reap_zombies();
  wh_db::close_db();
  return 0;
}
