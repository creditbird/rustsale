module em_ops;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: NDJSON RPC Dispatcher, Outbound SMTP Pump (with zeroize & 4-form password redaction),
// and Multi-Account Non-Blocking IMAP Supervisor (poll() + IDLE + 45s fallback).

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

import json::init(0) @j_src,j_tape,j_stk,j_out;
import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::node_off(1) @j_tape;
import json::node_len(1) @j_tape;
import json::node_size(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::arr_get(2) @j_tape;
import json::read_i64(1) @j_src,j_tape;
import json::unescape_str(2) @j_src,j_tape,j_out;
import base64::encode(3) @b64_in,b64_out;
import smtp::init(0) @tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta;
import smtp::reset(0) @tls_plain,b64_in,b64_out,smtp_cfg,smtp_tx,smtp_meta;
import smtp::set_server(4) @smtp_meta;
import smtp::set_ca_file(2) @smtp_meta;
import smtp::set_timeout(1) @smtp_meta;
import smtp::set_auth_mode(1) @smtp_meta;
import smtp::set_auth(4) @smtp_meta;
import smtp::set_envelope(4) @smtp_meta;
import smtp::set_message(4) @smtp_meta;
import smtp::set_from_name(2) @smtp_meta;
import smtp::set_cc(2) @smtp_meta;
import smtp::set_threading(4) @smtp_meta;
import smtp::set_references(2) @smtp_meta;
import smtp::zero_secrets(0) @tls_plain,b64_in,b64_out,smtp_cfg,smtp_tx,smtp_meta;
import smtp::send(0) @tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta;
import smtp::test_auth(0) @tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,smtp_cfg,smtp_body,smtp_tx,smtp_rx,smtp_meta;
import smtp::last_reply_code(0) @smtp_meta;
import smtp::set_external_fd(1) @smtp_meta;
import em_vault::load_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::load_proxy_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_mime::init(0) @mem,io,aux,st,sha_msg,sha_key,sha_out,sha_st,smtp_cfg,smtp_body,smtp_meta;
import em_mime::parse_raw_email(2) @mem,io,aux,st,sha_msg,sha_key,sha_out,sha_st,smtp_cfg,smtp_body,smtp_meta;
import em_mime::build_multipart_outbound(2) @mem,io,aux,st,sha_msg,sha_key,sha_out,sha_st,smtp_cfg,smtp_body,smtp_meta;
import em_imap::init(0) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::dial_tcp(3) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_close(1) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_connect(3) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_login(3) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_auth_xoauth2(3) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_select(2) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_uid_search(2) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_uid_fetch(2) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_idle_start(1) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_idle_done(1) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_idle_check(1) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::slot_logout(1) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::test_connection(4) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_imap::test_connection_xoauth2(4) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;
import em_oauth::init(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::start_oauth(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::cancel_oauth(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::handle_callback(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::check_timeout(1) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::store_current_tokens(1) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::ensure_access_token(4) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::format_epoch_iso(2) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::wipe_all(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_oauth::shutdown(0) @mem,io,aux,st,j_src,j_tape,j_stk,j_out,b64_in,b64_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,sv_cfg,sv_name,sv_val,sv_meta,pxy_buf,pxy_st;
import em_db::init_and_migrate(0) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::db_close(0) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::list_accounts(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::load_account_cfg(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::save_account(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::delete_account(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::list_imap_accounts(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::get_imap_cursor(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::update_imap_cursor(3) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::set_account_status(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::ingest_inbound(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::needs_html_v2_backfill(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::mark_html_v2_backfilled(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::recover_outbox(0) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::claim_outbox(0) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::complete_outbox(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::fail_outbox(2) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::op_start_direct_db(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::op_enqueue_msg_db(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::op_download_attachment_db(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::upsert_oauth_account(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::open_circuit_breaker(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::clear_circuit_breaker(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::get_now_clock(2) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::resolve_email_account_id(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::get_daily_counters(3) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::bump_daily_counters(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::find_sticky_account_for_lead(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::has_prior_conv_for_lead(2) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::load_email_template(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::load_lead_row(1) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;
import em_db::record_outreach_result(4) @mem,io,aux,st,sql_h,sql_s,sql_b,sql_n,sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_key,sha_out,sha_st,tls_slots,tls_cipher,tls_plain,tls_str,pxy_buf,pxy_st;

ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_time "libc.so.6" "time" (i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;

// Op names & JSON keys
data K_ID str "id";
data K_OP str "op";
data K_ARGS str "args";
data K_PARAMS str "params";
data OP_PING str "ping";
data OP_INFO str "engine.info";
data OP_EM_LIST str "email.list";
data OP_EM_SAVE str "email.save";
data OP_EM_DEL str "email.delete";
data OP_EM_TEST str "email.testConnection";
data OP_EM_SYNC str "email.syncNow";
data OP_EM_OA_START str "email.startOAuth";
data OP_EM_OA_CANCEL str "email.cancelOAuth";
data OP_OUTR_EMAIL str "campaigns.sendEmailOutreach";
data OP_START_DIRECT str "conversationNetwork.startDirect";
data OP_SEND_MSG str "conversationActions.sendMessage";
data OP_SEND_BATCH str "conversationActions.sendBatch";
data OP_DL_ATT str "conversationNetwork.downloadAttachment";

// Argument keys (camelCase & snake_case)
data AK_INC_DIS str "includeDisabled";
data AK_INC_DIS_S str "include_disabled";
data AK_CAID str "channelAccountId";
data AK_CAID_S str "channel_account_id";
data AK_ACC_ID str "accountId";
data AK_ACC_ID_S str "account_id";
data AK_BF_HTML str "backfillHtml";
data AK_BF_HTML_S str "backfill_html";
data AK_BF_LIM str "backfillLimit";
data AK_BF_LIM_S str "backfill_limit";
data AK_NAME str "name";
data AK_LABEL str "label";
data AK_COLOR str "colorTag";
data AK_COLOR_S str "color_tag";
data AK_AUTH str "authType";
data AK_AUTH_S str "auth_type";
data AK_FEMAIL str "fromEmail";
data AK_FEMAIL_S str "from_email";
data AK_FNAME str "fromName";
data AK_FNAME_S str "from_name";
data AK_SHOST str "smtpHost";
data AK_SHOST_S str "smtp_host";
data AK_SPORT str "smtpPort";
data AK_SPORT_S str "smtp_port";
data AK_SSEC str "smtpSecurity";
data AK_SSEC_S str "smtp_security";
data AK_SUSER str "smtpUsername";
data AK_SUSER_S str "smtp_username";
data AK_PASS str "password";
data AK_IEN str "imapEnabled";
data AK_IEN_S str "imap_enabled";
data AK_IHOST str "imapHost";
data AK_IHOST_S str "imap_host";
data AK_IPORT str "imapPort";
data AK_IPORT_S str "imap_port";
data AK_ISEC str "imapSecurity";
data AK_ISEC_S str "imap_security";
data AK_IUSER str "imapUsername";
data AK_IUSER_S str "imap_username";
data AK_FOLDERS str "syncFolders";
data AK_FOLDERS_S str "sync_folders";
data AK_SIG str "signatureText";
data AK_SIG_S str "signature_text";
data AK_CONV_ID str "conversationId";
data AK_CONV_ID_S str "conversation_id";
data AK_TEXT str "text";
data AK_BODY str "body";
data AK_SUBJ str "subject";
data AK_CC str "cc";
data AK_TO str "to";
data AK_EMAIL str "email";
data AK_PHONE_EXT str "phoneOrExternalId";
data AK_PHONE_EXT_S str "phone_or_external_id";
data AK_DNAME str "displayName";
data AK_DNAME_S str "display_name";
data AK_INIT_MSG str "initialMessage";
data AK_INIT_MSG_S str "initial_message";
data AK_RTO str "replyToMessageId";
data AK_RTO_S str "reply_to_message_id";
data AK_ATT_ID str "attachmentId";
data AK_ATT_ID_S str "attachment_id";
data AK_STAGED str "stagedAttachmentId";
data AK_STAGED_S str "staged_attachment_id";
data AK_STAGED_IDS str "stagedAttachmentIds";
data AK_STAGED_IDS_S str "staged_attachment_ids";
data AK_NO_THREAD str "disableThreading";
data AK_NO_THREAD_S str "disable_threading";
data AK_IS_FWD str "isForward";
data AK_IS_FWD_S str "is_forward";
data AK_TARGET str "target";
data AK_PARTS str "parts";
data AK_ITEMS str "items";
data AK_PEER_EMAIL str "peerEmail";
data AK_CBID str "clientBatchId";
data AK_CBID_S str "client_batch_id";
data AK_PROV str "provider";
data AK_ATTEMPT str "attemptId";
data AK_ATTEMPT_S str "attempt_id";
data AK_PROXY str "proxyUrl";
data AK_PROXY_S str "proxy_url";
data AK_ACC_IDS str "accountIds";
data AK_ACC_IDS_S str "account_ids";
data AK_SMTP_ID str "smtpId";
data AK_SMTP_ID_S str "smtp_id";
data AK_STRAT str "strategy";
data AK_TPL_ID str "templateId";
data AK_TPL_ID_S str "template_id";
data AK_LEAD_IDS str "leadIds";
data AK_LEAD_IDS_S str "lead_ids";
data V_GOOGLE str "google";
data V_MS str "microsoft";
data V_STICKY str "sticky";
data V_MASKED_PXY str "***@";
data V_CB_OPEN1 str "\"circuit_open\":true";
data V_CB_OPEN2 str "\"circuitOpen\":true";
data V_CB_OPEN3 str "\"circuit_state\":\"open\"";
data V_CB_ST1 str "circuit_state";
data V_CB_ST2 str "circuitState";
data V_OPEN str "open";
data V_CD1 str "cooldown_until";
data V_CD2 str "cooldownUntil";
data V_DLIM1 str "daily_limit";
data V_DLIM2 str "dailyCap";
data V_CLIM1 str "cold_daily_limit";
data V_CLIM2 str "coldDailyCap";
data V_QH_ST str "quiet_start_hour";
data V_QH_EN str "quiet_end_hour";
data V_QHS1 str "quietHoursStart";
data V_QHS2 str "quiet_hours_start";
data V_QHE1 str "quietHoursEnd";
data V_QHE2 str "quiet_hours_end";
data V_PXY_HTTP str "http://";
data V_PXY_HTTPS str "https://";
data V_PXY_S5 str "socks5://";
data V_PXY_S5H str "socks5h://";
data M_ERR_BAD_PROXY str "Proxy URL không hợp lệ";
data V_PH_NAME str "{{name}}";
data V_PH_COMP str "{{company}}";
data V_PH_EMAIL str "{{email}}";
data V_PH_PHONE str "{{phone}}";

// Responses, events & Vietnamese messages
data R_ID_PRE str "{\"id\":";
data R_OK_MID str ",\"ok\":";
data R_ERR_MID str ",\"err\":{\"code\":";
data R_ERR_MSG str ",\"message\":";
data R_END_ERR str "}}\n";
data R_END_OK str "}\n";
data R_PONG str "{\"pong\":true}";
data R_INFO str "{\"name\":\"rsale-email-worker\",\"version\":\"0.1.0\",\"channel\":\"email\"}";
data R_NULL str "null";
data R_TRUE str "true";
data R_FALSE str "false";
data R_REDACTED str "<redacted>";
data R_RE_PFX str "Re: ";
data R_SIG_SEP str "\r\n\r\n-- \r\n";
data R_MID_1 str "<rsale.";
data R_MID_AT str "@";
data R_MID_DEF str "rsale.local";
data R_EV_DELTA_1 str "{\"event\":\"conversation-message-delta\",\"data\":{\"conversationId\":";
data R_EV_DELTA_2 str ",\"messageId\":";
data R_EV_DELTA_3 str ",\"channelAccountId\":";
data R_EV_DELTA_4 str ",\"channel\":\"email\"}}\n";

data R_SYNC_1 str "{\"ok\":true,\"syncedAccounts\":";
data R_SYNC_2 str ",\"fetchedMessages\":";
data R_SYNC_3 str ",\"backfilledMessages\":";

data R_TC_1 str "{\"ok\":";
data R_TC_SMTP str ",\"smtp\":{\"ok\":";
data R_TC_RC str ",\"replyCode\":";
data R_TC_MSG str ",\"message\":";
data R_TC_IMAP str "},\"imap\":{\"ok\":";
data R_TC_SKIP str ",\"skipped\":true";
data R_TC_MBOX str ",\"mailboxCount\":";
data R_TC_END str "},\"message\":";

data R_SD_1 str "{\"id\":";
data R_SD_MID str ",\"messageId\":";
data R_SD_2 str ",\"conversationId\":";
data R_SD_3 str ",\"channelAccountId\":";
data R_SD_4 str ",\"channel\":\"email\",\"status\":";
data R_SD_SENT str "\"sent\"}";
data R_SD_QUEUED str "\"queued\"}";
data R_SD_CREATED str "\"created\"}";
data R_SD_FAILED_1 str "\"failed\",\"error\":";

data R_BAT_1 str "{\"batchId\":";
data R_BAT_2 str ",\"clientBatchId\":";
data R_BAT_3 str ",\"messages\":[";

data R_CJ_1 str "{\"subject\":";
data R_CJ_2 str ",\"cc\":";
data R_CJ_3 str ",\"from\":";
data R_CJ_4 str ",\"to\":";
data R_CJ_5 str ",\"replyTo\":\"\",\"messageId\":";
data R_CJ_6 str ",\"inReplyTo\":";
data R_CJ_7 str ",\"references\":";
data R_CJ_NO_THREAD str ",\"disableThreading\":true";

// Vietnamese & diagnostic messages
data M_SMTP_OK str "Kết nối và xác thực SMTP thành công";
data M_SMTP_AUTH str "Xác thực SMTP thất bại (sai tên đăng nhập hoặc mật khẩu)";
data M_SMTP_TLS str "Lỗi bắt tay TLS/STARTTLS máy chủ SMTP";
data M_SMTP_CONN str "Không thể kết nối tới máy chủ SMTP";
data M_SMTP_TO str "Quá thời gian kết nối máy chủ SMTP";
data M_SMTP_ERR str "Lỗi kết nối SMTP";
data M_ATT_ERR str "Tệp đính kèm không hợp lệ hoặc vượt quá giới hạn";
data M_IMAP_OK str "Kết nối, đăng nhập IMAP và mở INBOX thành công";
data M_IMAP_SKIP str "Chưa bật đồng bộ IMAP";
data M_IMAP_AUTH str "Đăng nhập IMAP thất bại (sai tài khoản hoặc mật khẩu)";
data M_IMAP_TLS str "Lỗi bắt tay TLS/STARTTLS máy chủ IMAP";
data M_IMAP_CONN str "Không thể kết nối tới máy chủ IMAP";
data M_IMAP_SEL str "Không thể mở thư mục INBOX trên máy chủ IMAP";
data M_IMAP_ERR str "Lỗi kết nối IMAP";
data M_TC_ALL_OK str "Kiểm tra kết nối Email thành công";
data M_TC_FAIL str "Kiểm tra kết nối Email thất bại";
data M_ERR_JSON str "invalid NDJSON request";
data M_ERR_LONG str "request line exceeds limit";
data M_ERR_UNSUP str "unsupported op";
data M_ERR_ARGS str "invalid arguments";
data M_ERR_NOT_FOUND str "email account not found";
data M_ERR_DB str "database error";
data M_ERR_INJ str "invalid email/host/header value";
data M_APP_PW str "app_password";
data M_OA_G str "oauth2_google";
data M_OA_M str "oauth2_microsoft";
data M_SEC_NONE str "NONE";
data M_SEC_TLS str "TLS";
data M_INBOX str "INBOX";

// Wave 4 OAuth2 & Outreach responses/events/errors
data R_ERR_STR_MID str ",\"err\":{\"code\":";
data R_OA_NOTCFG_CODE str "\"OAUTH_NOT_CONFIGURED\"";
data R_OA_NOTCFG_MSG str "Chưa cấu hình OAuth Client ID cho Google/Microsoft 365. Vui lòng thiết lập RSALE_GOOGLE_OAUTH_CLIENT_ID / RSALE_MS_OAUTH_CLIENT_ID (hoặc <dataDir>/email-oauth.json), hoặc dùng Mật khẩu ứng dụng (App Password).";
data R_OA_EXPIRED_CODE str "oauth_expired";
data R_OA_EXPIRED_VI str "Phiên đăng nhập Google/Microsoft 365 đã hết hạn — vui lòng đăng nhập lại";
data R_CB_AUTH_CODE str "smtp_auth_failed";
data R_CB_AUTH_VI str "Xác thực SMTP/XOAUTH2 thất bại — tạm khóa gửi tài khoản này";
data R_CB_RATE_CODE str "smtp_rate_limited";
data R_CB_RATE_VI str "Máy chủ Email giới hạn tốc độ gửi (421/450/451) — tạm khóa tài khoản này";
data R_OA_RES1 str "{\"attemptId\":";
data R_OA_RES2 str ",\"provider\":";
data R_OA_RES3 str ",\"authUrl\":";
data R_OA_RES4 str ",\"redirectUri\":";
data R_OA_RES5 str ",\"expiresInSecs\":180}";
data R_OA_CANC_T str "{\"cancelled\":true}";
data R_OA_CANC_F str "{\"cancelled\":false}";
data R_EV_OA1 str "{\"event\":\"email-oauth-status\",\"data\":{\"attemptId\":";
data R_EV_OA2 str ",\"provider\":";
data R_EV_OA3 str ",\"status\":";
data R_EV_OA_CAID str ",\"channelAccountId\":";
data R_EV_OA_EM str ",\"email\":";
data R_EV_OA_MSG str ",\"message\":";
data R_EV_OA_END str "}}\n";
data S_ST_SUCC str "success";
data S_ST_CANC str "cancelled";
data S_ST_ERR str "error";
data S_ST_TMO str "timeout";
data R_EV_CB1 str "{\"event\":\"outreach-circuit-breaker\",\"data\":{\"channelAccountId\":";
data R_EV_CB2 str ",\"channel\":\"email\",\"reasonCode\":";
data R_EV_CB3 str ",\"reason\":";
data R_EV_CB3V str ",\"reasonVi\":";
data R_EV_CB3M str ",\"message\":";
data R_EV_CB4 str ",\"replyCode\":";
data R_EV_OP1 str "{\"event\":\"email-outreach-progress\",\"data\":{\"progress\":";
data R_EV_OP2 str ",\"status\":\"running\",\"message\":";
data R_EV_OL1 str "{\"event\":\"email-outreach-log\",\"data\":{\"message\":";
data R_EV_OC1 str "{\"event\":\"email-outreach-complete\",\"data\":{\"total_sent\":";
data R_EV_OC2 str ",\"message\":";
data R_OR_RES1 str "{\"totalSent\":";
data R_OR_RES2 str ",\"totalFailed\":";
data R_OR_RES3 str ",\"totalSkipped\":";
data R_OR_RES4 str ",\"stoppedSafe\":";
data R_OR_RES5 str ",\"circuitBrokenAccountIds\":[";
data R_OR_SENT_LOG str "Đã gửi email outreach tới ";
data R_OR_FAIL_LOG str "Gửi email outreach thất bại tới ";
data R_OR_SKIP_LOG str "Bỏ qua lead không có email hợp lệ";
data R_OR_STOP_LOG str "Dừng an toàn: không còn tài khoản Email khỏe hoặc đã chạm hạn mức ngày";
data R_OR_DONE_LOG str "Hoàn tất chiến dịch email outreach";
data R_OR_NO_EMAIL str "No valid email address";

include "em_layout.wl";

const J_NULL = 1;
const J_FALSE = 2;
const J_TRUE = 3;
const J_NUMBER = 4;
const J_STRING = 5;
const J_ARRAY = 6;
const J_OBJECT = 7;

const ST_IMAP_HOST_SP = 40;
const ST_IMAP_PROXY_SP = 42;
const ST_ING_CID = 48;
const ST_ING_MID = 49;
const ST_ARG_CC_SP = 50;
const ST_ARG_DNAME_SP = 51;
const ST_ARG_SUBJ_SP = 52;
const ST_ARG_ATT_SP = 53;
const ST_ARG_BATCH_SP = 54;
const ST_ARG_BIDX = 55;
const ST_OUT_CONV_ID = 56;
const ST_OUT_MSG_ID = 57;
const ST_OUT_ACC_ID = 58;
const ST_REQ_ID_OFF = 60;
const ST_REQ_ID_LEN = 61;
const ST_TARGET_ERR_LEN = 62;

// Active IMAP account list temp array in em.st[4800..4832)
const ST_ACTIVE_ACCS = 4800;

func slot_base(s) { return IMAP_SLOT_BASE + s * IMAP_SLOT_STRIDE; }

func write_stdout(off, len) {
  let done = 0;
  while (done < len) {
    let w = c_write(1, @mem(off + done, len - done), len - done);
    if (w <= 0) { return -1; }
    done += w;
  }
  return 0;
}

func emit_delta(cid, mid, acc_id) {
  let p = m_ap_cd(M_TMP3, R_EV_DELTA_1.off, R_EV_DELTA_1.len);
  p = m_ap_i(p, cid);
  p = m_ap_cd(p, R_EV_DELTA_2.off, R_EV_DELTA_2.len);
  p = m_ap_i(p, mid);
  p = m_ap_cd(p, R_EV_DELTA_3.off, R_EV_DELTA_3.len);
  p = m_ap_i(p, acc_id);
  p = m_ap_cd(p, R_EV_DELTA_4.off, R_EV_DELTA_4.len);
  write_stdout(M_TMP3, p - M_TMP3);
  return 0;
}

func send_ok_raw(body_off, body_len) {
  let out = M_TMP1;
  // Use M_JSON_RESP+256000 for final framing if body is in M_JSON_RESP
  let dst = M_JSON_RESP + 260000;
  let p = m_ap_cd(dst, R_ID_PRE.off, R_ID_PRE.len);
  let idl = st[ST_REQ_ID_LEN];
  if (idl > 0) { p = m_cpy(p, st[ST_REQ_ID_OFF], idl); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_OK_MID.off, R_OK_MID.len);
  p = m_cpy(p, body_off, body_len);
  p = m_ap_cd(p, R_END_OK.off, R_END_OK.len);
  write_stdout(dst, p - dst);
  return 0;
}

func send_err_cd(code, coff, clen) {
  let dst = M_JSON_RESP + 260000;
  let p = m_ap_cd(dst, R_ID_PRE.off, R_ID_PRE.len);
  let idl = st[ST_REQ_ID_LEN];
  if (idl > 0) { p = m_cpy(p, st[ST_REQ_ID_OFF], idl); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_ERR_MID.off, R_ERR_MID.len);
  p = m_ap_i(p, code);
  p = m_ap_cd(p, R_ERR_MSG.off, R_ERR_MSG.len);
  m_ap_cd(M_TMP3, coff, clen);
  p = m_ap_jstr(p, M_TMP3, clen);
  p = m_ap_cd(p, R_END_ERR.off, R_END_ERR.len);
  write_stdout(dst, p - dst);
  return 0;
}

func send_err_str_code(code_coff, code_clen, msg_coff, msg_clen) {
  let dst = M_JSON_RESP + 260000;
  let p = m_ap_cd(dst, R_ID_PRE.off, R_ID_PRE.len);
  let idl = st[ST_REQ_ID_LEN];
  if (idl > 0) { p = m_cpy(p, st[ST_REQ_ID_OFF], idl); }
  else { p = m_ap_cd(p, R_NULL.off, R_NULL.len); }
  p = m_ap_cd(p, R_ERR_STR_MID.off, R_ERR_STR_MID.len);
  p = m_ap_cd(p, code_coff, code_clen);
  p = m_ap_cd(p, R_ERR_MSG.off, R_ERR_MSG.len);
  m_ap_cd(M_TMP3, msg_coff, msg_clen);
  p = m_ap_jstr(p, M_TMP3, msg_clen);
  p = m_ap_cd(p, R_END_ERR.off, R_END_ERR.len);
  write_stdout(dst, p - dst);
  return 0;
}

func emit_oauth_status(st_sp, acc_id, em_sp, msg_sp) {
  let st_coff = sp_off(st_sp); let st_clen = sp_len(st_sp);
  let em_off = sp_off(em_sp); let em_len = sp_len(em_sp);
  let msg_off = sp_off(msg_sp); let msg_len = sp_len(msg_sp);
  let dst = M_JSON_RESP + 300000;
  let p = m_ap_cd(dst, R_EV_OA1.off, R_EV_OA1.len);
  p = m_ap_jstr(p, MO_ATTEMPT, st[OA_ATTEMPT_LEN]);
  p = m_ap_cd(p, R_EV_OA2.off, R_EV_OA2.len);
  if (st[OA_PROVIDER] == 1) { m_ap_cd(M_TMP3, M_OA_G.off, M_OA_G.len); p = m_ap_jstr(p, M_TMP3, M_OA_G.len); }
  else { m_ap_cd(M_TMP3, M_OA_M.off, M_OA_M.len); p = m_ap_jstr(p, M_TMP3, M_OA_M.len); }
  p = m_ap_cd(p, R_EV_OA3.off, R_EV_OA3.len);
  m_ap_cd(M_TMP3, st_coff, st_clen);
  p = m_ap_jstr(p, M_TMP3, st_clen);
  if (acc_id > 0) {
    p = m_ap_cd(p, R_EV_OA_CAID.off, R_EV_OA_CAID.len);
    p = m_ap_i(p, acc_id);
  }
  if (em_len > 0) {
    p = m_ap_cd(p, R_EV_OA_EM.off, R_EV_OA_EM.len);
    p = m_ap_jstr(p, em_off, em_len);
  }
  if (msg_len > 0) {
    p = m_ap_cd(p, R_EV_OA_MSG.off, R_EV_OA_MSG.len);
    p = m_ap_jstr(p, msg_off, msg_len);
  }
  p = m_ap_cd(p, R_EV_OA_END.off, R_EV_OA_END.len);
  write_stdout(dst, p - dst);
  return 0;
}

func emit_cb_event(acc_id, rc_sp, rvi_sp, reply_code) {
  let dst = M_JSON_RESP + 300000;
  let p = m_ap_cd(dst, R_EV_CB1.off, R_EV_CB1.len);
  p = m_ap_i(p, acc_id);
  p = m_ap_cd(p, R_EV_CB2.off, R_EV_CB2.len);
  p = m_ap_jstr(p, sp_off(rc_sp), sp_len(rc_sp));
  p = m_ap_cd(p, R_EV_CB3.off, R_EV_CB3.len);
  p = m_ap_jstr(p, sp_off(rvi_sp), sp_len(rvi_sp));
  p = m_ap_cd(p, R_EV_CB3V.off, R_EV_CB3V.len);
  p = m_ap_jstr(p, sp_off(rvi_sp), sp_len(rvi_sp));
  p = m_ap_cd(p, R_EV_CB3M.off, R_EV_CB3M.len);
  p = m_ap_jstr(p, sp_off(rvi_sp), sp_len(rvi_sp));
  if (reply_code > 0) {
    p = m_ap_cd(p, R_EV_CB4.off, R_EV_CB4.len);
    p = m_ap_i(p, reply_code);
  }
  p = m_ap_cd(p, R_EV_OA_END.off, R_EV_OA_END.len);
  write_stdout(dst, p - dst);
  return 0;
}

func detect_oauth_prov(at_sp) {
  let o = sp_off(at_sp); let l = sp_len(at_sp);
  if (m_eq_cd(o, l, M_OA_G.off, M_OA_G.len)) { return 1; }
  if (m_eq_cd(o, l, M_OA_M.off, M_OA_M.len)) { return 2; }
  return 0;
}

func mem_contains_cd(off, len, coff, clen) {
  if (clen <= 0 || len < clen) { return 0; }
  let i = 0;
  while (i + clen <= len) {
    if (m_eq_cd(off + i, clen, coff, clen)) { return 1; }
    i += 1;
  }
  return 0;
}

// Resolves per-account proxy_url into M_PROXY (decrypting proxy_acc_<id> from vault if masked with "***@").
// Compatible with BOTH daemon_w4.wl vault payload ("user:pass" spliced into "scheme://***@host:port")
// and full-URL vault payloads ("scheme://user:pass@host:port").
func resolve_account_proxy(acc_id, proxy_sp) {
  m_zero(M_PROXY, 4096);
  let po = sp_off(proxy_sp); let pl = sp_len(proxy_sp);
  if (pl <= 0 || pl > 1024) { return 0; }
  // Find "://***@" inside proxy_url
  let astart = -1;
  let i = 0;
  while (i + 2 < pl) {
    if (mem[po + i] == 58 && mem[po + i + 1] == 47 && mem[po + i + 2] == 47) {
      astart = i + 3;
      break;
    }
    i += 1;
  }
  if (astart >= 0 && astart + 4 <= pl && mem[po + astart] == 42 && mem[po + astart + 1] == 42 && mem[po + astart + 2] == 42 && mem[po + astart + 3] == 64) {
    let dl = em_vault::load_proxy_secret(acc_id, M_PROXY + 2048, 1024);
    if (dl <= 0) {
      m_zero(M_PROXY + 2048, 1024);
      return 0;
    }
    // Check if decrypted vault secret is already a full URL (contains "://")
    let has_scheme = 0;
    let k = 0;
    while (k + 2 < dl) {
      if (mem[M_PROXY + 2048 + k] == 58 && mem[M_PROXY + 2048 + k + 1] == 47 && mem[M_PROXY + 2048 + k + 2] == 47) {
        has_scheme = 1;
        break;
      }
      k += 1;
    }
    let out_len = 0;
    if (has_scheme == 1) {
      m_cpy(M_PROXY, M_PROXY + 2048, dl);
      out_len = dl;
    } else {
      let suf_off = po + astart + 3; // starts at '@'
      let suf_len = pl - (astart + 3);
      if (astart + dl + suf_len <= 1024) {
        m_cpy(M_PROXY, po, astart);
        m_cpy(M_PROXY + astart, M_PROXY + 2048, dl);
        m_cpy(M_PROXY + astart + dl, suf_off, suf_len);
        out_len = astart + dl + suf_len;
      }
    }
    m_zero(M_PROXY + 2048, 1024);
    return out_len;
  }
  m_cpy(M_PROXY, po, pl);
  return pl;
}

// Loads either app_password or auto-refreshed OAuth2 access_token into M_PASS.
// On OAuth2 refresh failure (-201), opens Circuit Breaker in DB & emits outreach-circuit-breaker event!
func load_account_auth_secret(acc_id, auth_prov, pxy_len) {
  if (auth_prov == 0) {
    let pl = em_vault::load_secret(acc_id, M_PASS, 4000);
    return pl < 0 ? 0 : pl;
  }
  let tl = em_oauth::ensure_access_token(acc_id, auth_prov, sp_mk(M_PROXY, pxy_len), sp_mk(M_PASS, 4000));
  if (tl > 0) { return tl; }
  if (tl == -201) {
    m_ap_cd(M_TMP2, R_OA_EXPIRED_CODE.off, R_OA_EXPIRED_CODE.len);
    m_ap_cd(M_TMP2 + 64, R_OA_EXPIRED_VI.off, R_OA_EXPIRED_VI.len);
    let rc_sp = sp_mk(M_TMP2, R_OA_EXPIRED_CODE.len);
    let vi_sp = sp_mk(M_TMP2 + 64, R_OA_EXPIRED_VI.len);
    em_db::open_circuit_breaker(acc_id, rc_sp, vi_sp, 401);
    emit_cb_event(acc_id, rc_sp, vi_sp, 401);
  }
  return tl;
}

// ---------------- JSON tape lookup helpers ----------------

func j_find(obj, coff, clen) {
  if (obj < 0) { return -1; }
  let i = 0;
  while (i < clen) { j_out[i] = cd[coff + i]; i += 1; }
  return json::obj_find_key(obj, 0, clen);
}

func j_find2(obj, c1_sp, c2_sp) {
  let idx = j_find(obj, sp_off(c1_sp), sp_len(c1_sp));
  if (idx >= 0) { return idx; }
  return j_find(obj, sp_off(c2_sp), sp_len(c2_sp));
}

func j_get_str(idx, dst, cap) {
  if (idx < 0 || json::node_kind(idx) != J_STRING) { return -1; }
  let n = json::unescape_str(idx, 0);
  if (n < 0 || n > cap) { return -1; }
  let i = 0;
  while (i < n) { mem[dst + i] = j_out[i]; i += 1; }
  mem[dst + n] = 0;
  return n;
}

func j_get_i64(idx, def_val) {
  if (idx < 0 || json::node_kind(idx) != J_NUMBER) { return def_val; }
  return json::read_i64(idx);
}

func j_get_bool(idx, def_val) {
  if (idx < 0) { return def_val; }
  let k = json::node_kind(idx);
  if (k == J_TRUE) { return 1; }
  if (k == J_FALSE) { return 0; }
  if (k == J_NUMBER) { return json::read_i64(idx) != 0 ? 1 : 0; }
  return def_val;
}

func j_get_no_thread(obj) {
  let idx = j_find2(obj, sp_mk(AK_NO_THREAD.off, AK_NO_THREAD.len), sp_mk(AK_NO_THREAD_S.off, AK_NO_THREAD_S.len));
  if (idx >= 0 && json::node_kind(idx) != J_NULL) {
    return j_get_bool(idx, 0) != 0 ? 1 : 0;
  }
  let idx2 = j_find2(obj, sp_mk(AK_IS_FWD.off, AK_IS_FWD.len), sp_mk(AK_IS_FWD_S.off, AK_IS_FWD_S.len));
  if (idx2 >= 0 && json::node_kind(idx2) != J_NULL) {
    return j_get_bool(idx2, 0) != 0 ? 1 : 0;
  }
  return 0;
}

func mem_eq_mem(a, b, len) {
  let i = 0;
  while (i < len) {
    if (mem[a + i] != mem[b + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func is_all_ws(off, len) {
  let i = 0;
  while (i < len) {
    if (mem[off + i] > 32) { return 0; }
    i += 1;
  }
  return 1;
}

// Parses `stagedAttachmentIds`/`staged_attachment_ids` (0..16 string array) and backward-compatible
// `stagedAttachmentId`/`staged_attachment_id` into ST_ARG_ATT_COUNT, ST_ARG_ATTS_BASE[0..15], and ST_ARG_ATT_SP.
// Deduplicates preserving order. Rejects (>16 elements, non-string/empty/CR/LF/NUL/overflow) with -1 BEFORE DB.
func parse_staged_att_args(obj, sp, sp_end) {
  st[ST_ARG_ATT_COUNT] = 0;
  st[ST_ARG_ATT_SP] = 0;
  let zi = 0;
  while (zi < ST_ARG_ATTS_MAX) { st[ST_ARG_ATTS_BASE + zi] = 0; zi += 1; }
  let out_cnt = 0;

  let ids_idx = j_find2(obj, sp_mk(AK_STAGED_IDS.off, AK_STAGED_IDS.len), sp_mk(AK_STAGED_IDS_S.off, AK_STAGED_IDS_S.len));
  if (ids_idx >= 0 && json::node_kind(ids_idx) != J_NULL) {
    if (json::node_kind(ids_idx) != J_ARRAY) { return -1; }
    let cnt = json::node_size(ids_idx);
    if (cnt > ST_ARG_ATTS_MAX) { return -1; }
    let i = 0;
    while (i < cnt) {
      let elem = json::arr_get(ids_idx, i);
      if (elem < 0 || json::node_kind(elem) != J_STRING) { return -1; }
      let el = j_get_str(elem, M_TMP2, 256);
      if (el <= 0 || has_crlf_or_nul(M_TMP2, el) || is_all_ws(M_TMP2, el)) { return -1; }
      let dup = 0;
      let k = 0;
      while (k < out_cnt) {
        let prev = st[ST_ARG_ATTS_BASE + k];
        if (sp_len(prev) == el && mem_eq_mem(sp_off(prev), M_TMP2, el)) { dup = 1; break; }
        k += 1;
      }
      if (!dup) {
        if (out_cnt >= ST_ARG_ATTS_MAX || sp + el + 1 > sp_end) { return -1; }
        m_cpy(sp, M_TMP2, el);
        mem[sp + el] = 0;
        st[ST_ARG_ATTS_BASE + out_cnt] = sp_mk(sp, el);
        sp += el + 1;
        out_cnt += 1;
      }
      i += 1;
    }
  }

  let att_idx = j_find2(obj, sp_mk(AK_STAGED.off, AK_STAGED.len), sp_mk(AK_STAGED_S.off, AK_STAGED_S.len));
  if (att_idx >= 0 && json::node_kind(att_idx) != J_NULL) {
    if (json::node_kind(att_idx) != J_STRING) { return -1; }
    let al = j_get_str(att_idx, M_TMP2, 256);
    if (al < 0 || has_crlf_or_nul(M_TMP2, al)) { return -1; }
    if (al > 0) {
      if (is_all_ws(M_TMP2, al)) { return -1; }
      let dup = 0;
      let k = 0;
      while (k < out_cnt) {
        let prev = st[ST_ARG_ATTS_BASE + k];
        if (sp_len(prev) == al && mem_eq_mem(sp_off(prev), M_TMP2, al)) { dup = 1; break; }
        k += 1;
      }
      if (!dup) {
        if (out_cnt >= ST_ARG_ATTS_MAX || sp + al + 1 > sp_end) { return -1; }
        m_cpy(sp, M_TMP2, al);
        mem[sp + al] = 0;
        st[ST_ARG_ATTS_BASE + out_cnt] = sp_mk(sp, al);
        sp += al + 1;
        out_cnt += 1;
      }
    }
  }

  st[ST_ARG_ATT_COUNT] = out_cnt;
  st[ST_ARG_ATT_SP] = out_cnt > 0 ? st[ST_ARG_ATTS_BASE] : 0;
  return sp;
}

func parse_sec_mem(off, len) {
  if (len == 4 && m_eq_ci_cd(off, 4, M_SEC_NONE.off, M_SEC_NONE.len)) { return 2; }
  if (len == 3 && (to_lo(mem[off]) == 116 || to_lo(mem[off]) == 115)) { return 1; }
  if (len == 7 && to_lo(mem[off]) == 115 && to_lo(mem[off + 1]) == 115) { return 1; }
  return 0;
}

func has_crlf_or_nul(off, len) {
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c == 0 || c == 10 || c == 13) { return 1; }
    i += 1;
  }
  return 0;
}

func valid_host(off, len) {
  if (len <= 0 || len > 255) { return 0; }
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c <= 32 || c == 127) { return 0; }
    i += 1;
  }
  return 1;
}

func valid_email(off, len) {
  if (len < 3 || len > 320) { return 0; }
  let at = 0;
  let at_pos = -1;
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c <= 32 || c == 44 || c == 59 || c == 60 || c == 62 || c == 127) { return 0; }
    if (c == 64) { at += 1; at_pos = i; }
    i += 1;
  }
  return (at == 1 && at_pos > 0 && at_pos + 1 < len) ? 1 : 0;
}

func append_cc_addr(dst, op, cap, src_sp) {
  let src = sp_off(src_sp);
  let slen = sp_len(src_sp);
  if (has_crlf_or_nul(src, slen)) { return -1; }
  let st_i = 0;
  let en_i = slen;
  while (st_i < en_i && (mem[src + st_i] == 32 || mem[src + st_i] == 9)) { st_i += 1; }
  while (en_i > st_i && (mem[src + en_i - 1] == 32 || mem[src + en_i - 1] == 9)) { en_i -= 1; }
  let alen = en_i - st_i;
  if (!valid_email(src + st_i, alen)) { return -1; }
  let need = alen + (op > 0 ? 2 : 0);
  if (op + need > cap) { return -1; }
  if (op > 0) {
    mem[dst + op] = 44;
    mem[dst + op + 1] = 32;
    op += 2;
  }
  m_cpy(dst + op, src + st_i, alen);
  return op + alen;
}

// B2/B3: Accepts J_STRING (comma-separated) or J_ARRAY of J_STRINGs for `cc`.
// Validates every email (no CR/LF/NUL/</>, valid address) and writes ", "-joined CSV into mem[dst..dst+cap).
// Returns >=0 length (0 if absent/null/empty) or -1 on invalid type/format/overflow.
func j_get_cc_csv(idx, dst, cap) {
  if (idx < 0) { mem[dst] = 0; return 0; }
  let k = json::node_kind(idx);
  if (k == J_NULL) { mem[dst] = 0; return 0; }
  if (k == J_STRING) {
    let raw_l = j_get_str(idx, M_TMP2, 1024);
    if (raw_l < 0 || has_crlf_or_nul(M_TMP2, raw_l)) { return -1; }
    let s0 = 0; let e0 = raw_l;
    while (s0 < e0 && (mem[M_TMP2 + s0] == 32 || mem[M_TMP2 + s0] == 9)) { s0 += 1; }
    while (e0 > s0 && (mem[M_TMP2 + e0 - 1] == 32 || mem[M_TMP2 + e0 - 1] == 9)) { e0 -= 1; }
    if (s0 >= e0) { mem[dst] = 0; return 0; }
    let op = 0;
    let i = s0;
    let seg_st = s0;
    while (i <= e0) {
      if (i == e0 || mem[M_TMP2 + i] == 44) {
        op = append_cc_addr(dst, op, cap, sp_mk(M_TMP2 + seg_st, i - seg_st));
        if (op < 0) { return -1; }
        seg_st = i + 1;
      }
      i += 1;
    }
    mem[dst + op] = 0;
    return op;
  }
  if (k == J_ARRAY) {
    let cnt = json::node_size(idx);
    if (cnt == 0) { mem[dst] = 0; return 0; }
    if (cnt > 64) { return -1; }
    let op = 0;
    let i = 0;
    while (i < cnt) {
      let elem = json::arr_get(idx, i);
      if (elem < 0 || json::node_kind(elem) != J_STRING) { return -1; }
      let el = j_get_str(elem, M_TMP2, 320);
      if (el <= 0) { return -1; }
      op = append_cc_addr(dst, op, cap, sp_mk(M_TMP2, el));
      if (op < 0) { return -1; }
      i += 1;
    }
    mem[dst + op] = 0;
    return op;
  }
  return -1;
}

// ---------------- Password 4-form redaction & zeroize ----------------

func build_redact_needles(uoff, ulen, poff, plen) {
  st[ST_RED_N0] = 0; st[ST_RED_N1] = 0; st[ST_RED_N2] = 0; st[ST_RED_N3] = 0;
  if (plen <= 0 || plen > 1024) { return 0; }
  // N0 = raw password
  m_cpy(M_REDACT, poff, plen);
  st[ST_RED_N0] = plen;
  // N1 = base64(pass)
  let i = 0; while (i < plen) { b64_in[i] = mem[poff + i]; i += 1; }
  let l1 = base64::encode(0, plen, 0);
  if (l1 > 0 && l1 <= 2048) {
    i = 0; while (i < l1) { mem[M_REDACT + 2048 + i] = b64_out[i]; i += 1; }
    st[ST_RED_N1] = l1;
  }
  // N2 = base64(\0user\0pass)
  if (ulen + plen + 2 <= 2048) {
    b64_in[0] = 0;
    i = 0; while (i < ulen) { b64_in[1 + i] = mem[uoff + i]; i += 1; }
    b64_in[1 + ulen] = 0;
    i = 0; while (i < plen) { b64_in[2 + ulen + i] = mem[poff + i]; i += 1; }
    let l2 = base64::encode(0, ulen + plen + 2, 0);
    if (l2 > 0 && l2 <= 4096) {
      i = 0; while (i < l2) { mem[M_REDACT + 4096 + i] = b64_out[i]; i += 1; }
      st[ST_RED_N2] = l2;
    }
  }
  // N3 = base64(user\0user\0pass)
  if (ulen * 2 + plen + 2 <= 2048) {
    i = 0; while (i < ulen) { b64_in[i] = mem[uoff + i]; i += 1; }
    b64_in[ulen] = 0;
    i = 0; while (i < ulen) { b64_in[ulen + 1 + i] = mem[uoff + i]; i += 1; }
    b64_in[ulen * 2 + 1] = 0;
    i = 0; while (i < plen) { b64_in[ulen * 2 + 2 + i] = mem[poff + i]; i += 1; }
    let l3 = base64::encode(0, ulen * 2 + plen + 2, 0);
    if (l3 > 0 && l3 <= 4096) {
      i = 0; while (i < l3) { mem[M_REDACT + 8192 + i] = b64_out[i]; i += 1; }
      st[ST_RED_N3] = l3;
    }
  }
  // Immediately wipe b64_in/b64_out
  i = 0; while (i < 4096) { b64_in[i] = 0; b64_out[i] = 0; i += 1; }
  return 0;
}

func redact_one(src, slen, noff, nlen) {
  if (nlen <= 0 || slen < nlen) { return slen; }
  let i = 0; let op = 0;
  while (i < slen && op < 15000) {
    let matched = 0;
    if (i + nlen <= slen) {
      let ok = 1; let k = 0;
      while (k < nlen) { if (mem[src + i + k] != mem[noff + k]) { ok = 0; break; } k += 1; }
      matched = ok;
    }
    if (matched) {
      let k = 0; while (k < R_REDACTED.len && op < 15000) { mem[M_ERR_TMP + op] = cd[R_REDACTED.off + k]; op += 1; k += 1; }
      i += nlen;
    } else {
      mem[M_ERR_TMP + op] = mem[src + i]; op += 1; i += 1;
    }
  }
  m_cpy(src, M_ERR_TMP, op);
  return op;
}

func redact_err_buf(len) {
  len = redact_one(M_ERR, len, M_REDACT + 8192, st[ST_RED_N3]);
  len = redact_one(M_ERR, len, M_REDACT + 4096, st[ST_RED_N2]);
  len = redact_one(M_ERR, len, M_REDACT + 2048, st[ST_RED_N1]);
  len = redact_one(M_ERR, len, M_REDACT, st[ST_RED_N0]);
  return len;
}

func zero_all_secrets() {
  smtp::zero_secrets();
  em_oauth::wipe_all();
  m_zero(M_PASS, 4096);
  m_zero(M_PROXY, 4096);
  m_zero(M_REDACT, 16384);
  st[ST_RED_N0] = 0; st[ST_RED_N1] = 0; st[ST_RED_N2] = 0; st[ST_RED_N3] = 0;
  st[ST_IMAP_PROXY_SP] = 0;
  return 0;
}

// ---------------- Outbound SMTP Pump ----------------

func smtp_copy_cfg(dst_off, src_off, len) {
  let i = 0;
  while (i < len) { smtp_cfg[dst_off + i] = mem[src_off + i]; i += 1; }
  return len;
}

// Sends one claimed outbox job via stdlib/smtp.rul, updates DB, emits delta, wipes secrets.
func send_claimed_job() {
  let acc_id = st[OB_ACC_ID];
  st[ST_ERR_LEN] = 0;
  if (em_db::load_account_cfg(acc_id) < 0) {
    m_ap_cd(M_ERR, M_ERR_NOT_FOUND.off, M_ERR_NOT_FOUND.len);
    st[ST_ERR_LEN] = M_ERR_NOT_FOUND.len;
    em_db::fail_outbox(M_ERR, M_ERR_NOT_FOUND.len);
    return -1;
  }
  let auth_prov = detect_oauth_prov(st[CFG_AUTH_TYPE_SP]);
  let pxy_len = resolve_account_proxy(acc_id, st[CFG_PROXY_SP]);
  let pass_len = load_account_auth_secret(acc_id, auth_prov, pxy_len);
  if (pass_len < 0) {
    m_ap_cd(M_ERR, R_OA_EXPIRED_VI.off, R_OA_EXPIRED_VI.len);
    st[ST_ERR_LEN] = R_OA_EXPIRED_VI.len;
    zero_all_secrets();
    em_db::fail_outbox(M_ERR, R_OA_EXPIRED_VI.len);
    return pass_len;
  }

  let u_sp = st[CFG_USER_SP];
  if (sp_len(u_sp) <= 0) { u_sp = st[CFG_FROM_EMAIL_SP]; }
  build_redact_needles(sp_off(u_sp), sp_len(u_sp), M_PASS, pass_len);

  smtp::reset();
  let h_sp = st[CFG_HOST_SP];
  let fe_sp = st[CFG_FROM_EMAIL_SP];
  let fn_sp = st[CFG_FROM_NAME_SP];
  let to_sp = st[OB_TO_SP];
  let sub_sp = st[OB_SUBJ_SP];
  let cc_sp = st[OB_CC_SP];
  let irt_sp = st[OB_IRT_SP];
  let ref_sp = st[OB_REFS_SP];
  let sig_sp = st[CFG_SIG_SP];
  let txt_sp = st[OB_TEXT_SP];

  // Populate smtp.cfg slices:
  //   0: host, 512: user, 1536: from, 2048: to, 2560: ca, 6656: subj,
  //   11000: from_name, 12000: cc, 15000: msg_id, 16000: irt, 17000: refs, 24000: pass/access_token (up to 4096 B)
  smtp_copy_cfg(0, sp_off(h_sp), sp_len(h_sp));
  smtp_copy_cfg(512, sp_off(u_sp), sp_len(u_sp));
  smtp_copy_cfg(24000, M_PASS, pass_len);
  smtp_copy_cfg(1536, sp_off(fe_sp), sp_len(fe_sp));
  smtp_copy_cfg(2048, sp_off(to_sp), sp_len(to_sp));
  let ca_l = st[ST_CA_LEN];
  if (ca_l > 0) { smtp_copy_cfg(2560, M_CA_FILE, ca_l); }

  // Subject: prepend "Re: " when replying (irt_sp non-empty) and not already starting with "Re:"
  let sub_o = sp_off(sub_sp); let sub_l = sp_len(sub_sp);
  let fsub_l = 0;
  if (sp_len(irt_sp) > 0 && !(sub_l >= 3 && m_eq_ci_cd(sub_o, 3, R_RE_PFX.off, 3))) {
    let k = 0; while (k < R_RE_PFX.len) { smtp_cfg[6656 + k] = cd[R_RE_PFX.off + k]; k += 1; }
    fsub_l = R_RE_PFX.len;
  }
  let k = 0;
  while (k < sub_l && fsub_l + k < 4000) { smtp_cfg[6656 + fsub_l + k] = mem[sub_o + k]; k += 1; }
  fsub_l += k;

  // Build unique Message-ID: <rsale.<acc_id>.<msg_id>.<now_ms>@<from_domain>>
  let mp = m_ap_cd(M_TMP2, R_MID_1.off, R_MID_1.len);
  mp = m_ap_i(mp, acc_id); mem[mp] = 46; mp += 1;
  mp = m_ap_i(mp, st[OB_MSG_ID]); mem[mp] = 46; mp += 1;
  mp = m_ap_i(mp, st[ST_NOW_MS]);
  mp = m_ap_cd(mp, R_MID_AT.off, R_MID_AT.len);
  // Extract domain from from_email
  let at_p = -1;
  let fe_o = sp_off(fe_sp); let fe_l = sp_len(fe_sp);
  let i = 0; while (i < fe_l) { if (mem[fe_o + i] == 64) { at_p = i; break; } i += 1; }
  if (at_p >= 0 && at_p + 1 < fe_l) { mp = m_cpy(mp, fe_o + at_p + 1, fe_l - at_p - 1); }
  else { mp = m_ap_cd(mp, R_MID_DEF.off, R_MID_DEF.len); }
  mem[mp] = 62; mp += 1;
  let mid_l = mp - M_TMP2;
  smtp_copy_cfg(15000, M_TMP2, mid_l);

  if (sp_len(fn_sp) > 0) {
    smtp_copy_cfg(11000, sp_off(fn_sp), sp_len(fn_sp));
    smtp::set_from_name(11000, sp_len(fn_sp));
  }
  if (sp_len(cc_sp) > 0) {
    smtp_copy_cfg(12000, sp_off(cc_sp), sp_len(cc_sp));
    smtp::set_cc(12000, sp_len(cc_sp));
  }
  let irt_l = sp_len(irt_sp);
  if (irt_l > 0) { smtp_copy_cfg(16000, sp_off(irt_sp), irt_l); }
  smtp::set_threading(15000, mid_l, 16000, irt_l);
  if (sp_len(ref_sp) > 0) {
    smtp_copy_cfg(17000, sp_off(ref_sp), sp_len(ref_sp));
    smtp::set_references(17000, sp_len(ref_sp));
  }

  // Assemble body text + optional signature_text into M_MIME_TEXT (already has OB_TEXT_SP at M_MIME_TEXT)
  let body_l = sp_len(txt_sp);
  if (sp_len(sig_sp) > 0 && body_l + sp_len(sig_sp) + 16 < 500000) {
    let bp = m_ap_cd(M_MIME_TEXT + body_l, R_SIG_SEP.off, R_SIG_SEP.len);
    bp = m_cpy(bp, sp_off(sig_sp), sp_len(sig_sp));
    body_l = bp - M_MIME_TEXT;
  }

  // Copy body into smtp.body (or build multipart/mixed if attachment present!)
  let wire_body_l = body_l;
  if (st[OB_HAS_ATT] == 1) {
    wire_body_l = em_mime::build_multipart_outbound(M_MIME_TEXT, body_l);
    if (wire_body_l < 0) {
      zero_all_secrets();
      m_ap_cd(M_ERR, M_ATT_ERR.off, M_ATT_ERR.len);
      st[ST_ERR_LEN] = M_ATT_ERR.len;
      em_db::fail_outbox(M_ERR, M_ATT_ERR.len);
      return -2;
    }
  } else {
    let cur_b = region_len(smtp_body);
    if (cur_b < body_l) { region_grow(smtp_body, body_l - cur_b); }
    i = 0; while (i < body_l) { smtp_body[i] = mem[M_MIME_TEXT + i]; i += 1; }
  }

  smtp::set_server(0, sp_len(h_sp), st[CFG_SMTP_PORT], st[CFG_SMTP_SEC]);
  if (ca_l > 0) { smtp::set_ca_file(2560, ca_l); }
  smtp::set_timeout(15000);
  if (auth_prov > 0) {
    smtp::set_auth_mode(4); // SMTP_AUTH_XOAUTH2
  } else {
    smtp::set_auth_mode((sp_len(u_sp) == 0 && pass_len == 0) ? 3 : 0);
  }
  smtp::set_auth(512, sp_len(u_sp), 24000, pass_len);
  smtp::set_envelope(1536, sp_len(fe_sp), 2048, sp_len(to_sp));
  smtp::set_message(6656, fsub_l, wire_body_l, 0);

  if (pxy_len > 0) {
    let pfd = em_imap::dial_tcp(h_sp, st[CFG_SMTP_PORT], sp_mk(M_PROXY, pxy_len));
    if (pfd < 0) {
      zero_all_secrets();
      m_ap_cd(M_ERR, M_SMTP_CONN.off, M_SMTP_CONN.len);
      st[ST_ERR_LEN] = M_SMTP_CONN.len;
      em_db::fail_outbox(M_ERR, M_SMTP_CONN.len);
      em_db::set_account_status(acc_id, 0, M_ERR, M_SMTP_CONN.len);
      return -4;
    }
    smtp::set_external_fd(pfd);
  }

  let rc = smtp::send();
  let rx_l = smtp_meta[8];
  if (rc == 0) {
    // Build updated content_json with real Message-ID in M_TMP3
    let cp = m_ap_cd(M_TMP3, R_CJ_1.off, R_CJ_1.len);
    // Copy final subject back to M_TMP1 for JSON escaping
    i = 0; while (i < fsub_l) { mem[M_TMP1 + i] = smtp_cfg[6656 + i]; i += 1; }
    cp = m_ap_jstr(cp, M_TMP1, fsub_l);
    cp = m_ap_cd(cp, R_CJ_2.off, R_CJ_2.len); cp = m_ap_jstr(cp, sp_off(cc_sp), sp_len(cc_sp));
    cp = m_ap_cd(cp, R_CJ_3.off, R_CJ_3.len); cp = m_ap_jstr(cp, fe_o, fe_l);
    cp = m_ap_cd(cp, R_CJ_4.off, R_CJ_4.len); cp = m_ap_jstr(cp, sp_off(to_sp), sp_len(to_sp));
    cp = m_ap_cd(cp, R_CJ_5.off, R_CJ_5.len); cp = m_ap_jstr(cp, M_TMP2, mid_l);
    cp = m_ap_cd(cp, R_CJ_6.off, R_CJ_6.len); cp = m_ap_jstr(cp, sp_off(irt_sp), irt_l);
    cp = m_ap_cd(cp, R_CJ_7.off, R_CJ_7.len); cp = m_ap_jstr(cp, sp_off(ref_sp), sp_len(ref_sp));
    if (st[OB_NO_THREAD] != 0) {
      cp = m_ap_cd(cp, R_CJ_NO_THREAD.off, R_CJ_NO_THREAD.len);
    }
    mem[cp] = 125; cp += 1;

    zero_all_secrets();
    em_db::complete_outbox(M_TMP2, mid_l, M_TMP3, cp - M_TMP3);
    em_db::set_account_status(acc_id, 1, 0, 0);
    emit_delta(st[OB_CONV_ID], st[OB_MSG_ID], acc_id);
    return 0;
  }

  // Error path: copy SMTP reply, REDACT ALL 4 PASSWORD VARIANTS before storing/logging!
  let ep = 0;
  if (rc == -11) { ep = m_ap_cd(M_ERR, M_SMTP_AUTH.off, M_SMTP_AUTH.len) - M_ERR; }
  else if (rc == -9 || rc == -10 || rc == -8) { ep = m_ap_cd(M_ERR, M_SMTP_TLS.off, M_SMTP_TLS.len) - M_ERR; }
  else if (rc == -6) { ep = m_ap_cd(M_ERR, M_SMTP_TO.off, M_SMTP_TO.len) - M_ERR; }
  else if (rc == -3 || rc == -4) { ep = m_ap_cd(M_ERR, M_SMTP_CONN.off, M_SMTP_CONN.len) - M_ERR; }
  else { ep = m_ap_cd(M_ERR, M_SMTP_ERR.off, M_SMTP_ERR.len) - M_ERR; }
  if (rx_l > 0) {
    mem[M_ERR + ep] = 58; mem[M_ERR + ep + 1] = 32; ep += 2;
    let cp_l = rx_l < 512 ? rx_l : 512;
    i = 0; while (i < cp_l) { mem[M_ERR + ep + i] = smtp_rx[i]; i += 1; }
    ep += cp_l;
  }
  ep = redact_err_buf(ep);
  st[ST_ERR_LEN] = ep;
  zero_all_secrets();
  em_db::fail_outbox(M_ERR, ep);
  em_db::set_account_status(acc_id, 0, M_ERR, ep);
  return rc;
}

// Pumps up to 8 pending outbox jobs.
// When target_mid > 0, returns target's actual delivery state: 1=sent, -1=failed (redacted error in M_JSON_RESP+240000), 0=queued.
// When target_mid == 0, returns count of processed jobs.
func pump_outbox_for(target_mid) {
  let did = 0;
  let guard = 0;
  let t_state = 0;
  st[ST_TARGET_ERR_LEN] = 0;
  while (guard < 8) {
    let cl = em_db::claim_outbox();
    if (cl <= 0) { break; }
    let cur_mid = st[OB_MSG_ID];
    let rc = send_claimed_job();
    if (target_mid > 0 && cur_mid == target_mid) {
      if (rc == 0) {
        t_state = 1;
      } else {
        t_state = -1;
        let el = st[ST_ERR_LEN];
        if (el > 4096) { el = 4096; }
        if (el > 0) { m_cpy(M_JSON_RESP + 240000, M_ERR, el); }
        st[ST_TARGET_ERR_LEN] = el;
      }
    }
    did += 1;
    guard += 1;
  }
  if (target_mid > 0) { return t_state; }
  return did;
}

func pump_outbox() {
  return pump_outbox_for(0);
}

func append_send_status(p, send_st) {
  if (send_st == 1) {
    return m_ap_cd(p, R_SD_SENT.off, R_SD_SENT.len);
  }
  if (send_st < 0) {
    p = m_ap_cd(p, R_SD_FAILED_1.off, R_SD_FAILED_1.len);
    let el = st[ST_TARGET_ERR_LEN];
    if (el > 0) {
      p = m_ap_jstr(p, M_JSON_RESP + 240000, el);
    } else {
      m_ap_cd(M_TMP3, M_SMTP_ERR.off, M_SMTP_ERR.len);
      p = m_ap_jstr(p, M_TMP3, M_SMTP_ERR.len);
    }
    mem[p] = 125; p += 1;
    return p;
  }
  return m_ap_cd(p, R_SD_QUEUED.off, R_SD_QUEUED.len);
}

// ---------------- IMAP Multi-Account Sync & IDLE ----------------

func find_imap_slot(acc_id) {
  let s = 0;
  while (s < 15) {
    let b = slot_base(s);
    if (st[b + 0] == 1 && st[b + 1] == acc_id) { return s; }
    s += 1;
  }
  return -1;
}

func alloc_imap_slot(acc_id) {
  let ex = find_imap_slot(acc_id);
  if (ex >= 0) { return ex; }
  let s = 0;
  while (s < 15) {
    let b = slot_base(s);
    if (st[b + 0] == 0) {
      let j = 0; while (j < IMAP_SLOT_STRIDE) { st[b + j] = 0; j += 1; }
      st[b + 0] = 1;
      st[b + 1] = acc_id;
      st[b + 2] = -1;
      st[b + 3] = -1;
      st[b + 4] = -1;
      return s;
    }
    s += 1;
  }
  return -1;
}

// RS #591: Non-blocking check whether stdin (fd 0) has pending RPC data or EOF/HUP/ERR.
func stdin_has_pending() {
  aux_st32le(AUX_STDIN_POLL, 0);
  aux_st16le(AUX_STDIN_POLL + 4, 1); // POLLIN
  aux_st16le(AUX_STDIN_POLL + 6, 0);
  let rc = c_poll(@aux(AUX_STDIN_POLL, 8), 1, 0);
  if (rc > 0) {
    let rev = aux_ld16le(AUX_STDIN_POLL + 6);
    if ((rev & 0x19) != 0) { return 1; }
  }
  return 0;
}

func reset_slot_sync(s) {
  let b = slot_base(s);
  let j = SS_STAGE;
  while (j <= SS_AUTO_BF) { st[b + j] = 0; j += 1; }
  if (st[ST_UIDLIST_SLOT] == s) { st[ST_UIDLIST_SLOT] = -1; }
  return 0;
}

// Persists IMAP cursor progress for INBOX whenever max_uid or UIDVALIDITY advanced.
func checkpoint_slot_cursor(s, acc_id) {
  let b = slot_base(s);
  if (st[b + SS_IS_INBOX] == 0) { return 0; }
  let srv_uv = st[b + SS_SRV_UV];
  let db_uv = st[b + SS_DB_UV];
  let db_uid = st[b + SS_DB_UID];
  let max_uid = st[b + SS_MAX_UID];
  if (max_uid > db_uid || (srv_uv > 0 && srv_uv != db_uv)) {
    let eff_uv = srv_uv > 0 ? srv_uv : db_uv;
    em_db::update_imap_cursor(acc_id, eff_uv, max_uid);
    st[b + SS_DB_UV] = eff_uv;
    st[b + SS_DB_UID] = max_uid;
  }
  return 0;
}

// Returns packed span of the target_idx-th folder from sync_folders_json (or INBOX for target_idx==0 if none), or 0 if past end.
func find_nth_folder(f_sp, target_idx) {
  let fo = sp_off(f_sp); let fl = sp_len(f_sp);
  let cur = 0;
  let i = 0;
  while (i < fl) {
    if (mem[fo + i] == 34) {
      let st_i = i + 1;
      i += 1;
      while (i < fl && mem[fo + i] != 34) { i += 1; }
      let fn_l = i - st_i;
      if (fn_l > 0 && fn_l < 128) {
        if (cur == target_idx) {
          m_cpy(M_TMP1, fo + st_i, fn_l);
          return sp_mk(M_TMP1, fn_l);
        }
        cur += 1;
      }
    }
    i += 1;
  }
  if (cur == 0 && target_idx == 0) {
    m_ap_cd(M_TMP1, M_INBOX.off, M_INBOX.len);
    return sp_mk(M_TMP1, M_INBOX.len);
  }
  return 0;
}

// Opens folder_sp on slot s, executes UID SEARCH into M_UID_LIST, and prepares chunked fetch state (SS_STAGE=2).
// When resume_after_uid > 0 (re-populating M_UID_LIST after another slot overwrote it), skips UIDs <= resume_after_uid.
func begin_slot_folder(s, acc_id, folder_sp, resume_after_uid) {
  let b = slot_base(s);
  let is_inbox = m_eq_ci_cd(sp_off(folder_sp), sp_len(folder_sp), M_INBOX.off, M_INBOX.len);
  let rc = em_imap::slot_select(s, folder_sp);
  if (rc < 0) { return rc; }
  let srv_uv = st[ST_IMAP_UIDVAL];
  em_db::get_imap_cursor(acc_id);
  let db_uv = st[ST_IMAP_UIDVAL];
  let db_uid = st[ST_IMAP_LAST_UID];
  let bf_mode = st[b + SS_BF_MODE];

  let min_uid = 1;
  if (bf_mode == 0 && is_inbox) {
    if (srv_uv > 0 && db_uv == srv_uv && db_uid > 0) { min_uid = db_uid + 1; }
  }
  if (resume_after_uid > 0 && bf_mode == 0 && resume_after_uid + 1 > min_uid) {
    min_uid = resume_after_uid + 1;
  }

  let n_uids = em_imap::slot_uid_search(s, min_uid);
  if (n_uids < 0) { return n_uids; }
  st[ST_UIDLIST_SLOT] = s;

  let start_i = 0;
  if (bf_mode == 1) {
    let lim = st[b + SS_BF_LIMIT];
    if (lim <= 0) { lim = 200; }
    if (lim > 5000) { lim = 5000; }
    if (n_uids > lim) { start_i = n_uids - lim; }
    // Ensure we never skip brand-new UIDs above db_uid even if > lim new messages arrived
    if (is_inbox && srv_uv > 0 && db_uv == srv_uv && db_uid > 0) {
      while (start_i > 0 && uid_list_get(start_i - 1) > db_uid) { start_i -= 1; }
    }
  }
  if (resume_after_uid > 0) {
    while (start_i < n_uids && uid_list_get(start_i) <= resume_after_uid) { start_i += 1; }
  }

  let max_uid = db_uid;
  if (is_inbox && srv_uv > 0 && db_uv != srv_uv) { max_uid = 0; }
  if (resume_after_uid > 0 && st[b + SS_MAX_UID] > max_uid) {
    max_uid = st[b + SS_MAX_UID];
  }

  st[b + SS_IS_INBOX] = is_inbox;
  st[b + SS_SRV_UV] = srv_uv;
  st[b + SS_DB_UV] = db_uv;
  st[b + SS_DB_UID] = db_uid;
  st[b + SS_MAX_UID] = max_uid;
  st[b + SS_UID_IDX] = start_i;
  st[b + SS_N_UIDS] = n_uids;
  if (resume_after_uid <= 0) { st[b + SS_LAST_UID] = 0; }
  st[b + SS_STAGE] = 2;
  return 0;
}

// Connects & authenticates IMAP slot s if currently disconnected. Returns 0 on success, <0 on error.
func ensure_slot_connected(s, acc_id, now) {
  let b = slot_base(s);
  if (st[b + 6] == 2) {
    if (em_imap::slot_idle_done(s) < 0) { em_imap::slot_close(s); }
  }
  if (st[b + 2] >= 0) { return 0; }

  let auth_prov = detect_oauth_prov(st[CFG_AUTH_TYPE_SP]);
  let pxy_len = resolve_account_proxy(acc_id, st[CFG_PROXY_SP]);
  st[ST_IMAP_PROXY_SP] = pxy_len > 0 ? sp_mk(M_PROXY, pxy_len) : 0;
  let ih_sp = st[CFG_IMAP_HOST_SP];
  st[ST_IMAP_HOST_SP] = ih_sp;
  let rc = em_imap::slot_connect(s, st[CFG_IMAP_PORT] > 0 ? st[CFG_IMAP_PORT] : 993, st[CFG_IMAP_SEC]);
  if (rc < 0) {
    zero_all_secrets();
    st[b + 9] = now + 15000;
    st[b + 6] = 3;
    m_ap_cd(M_ERR, M_IMAP_CONN.off, M_IMAP_CONN.len);
    em_db::set_account_status(acc_id, 0, M_ERR, M_IMAP_CONN.len);
    return rc;
  }
  let u_sp = st[CFG_IMAP_USER_SP];
  if (sp_len(u_sp) <= 0) { u_sp = st[CFG_USER_SP]; }
  if (sp_len(u_sp) <= 0) { u_sp = st[CFG_FROM_EMAIL_SP]; }
  let pass_len = load_account_auth_secret(acc_id, auth_prov, pxy_len);
  if (pass_len < 0) {
    zero_all_secrets();
    em_imap::slot_close(s);
    st[b + 9] = now + 60000;
    st[b + 6] = 3;
    return pass_len;
  }
  build_redact_needles(sp_off(u_sp), sp_len(u_sp), M_PASS, pass_len);
  let lrc = auth_prov > 0
    ? em_imap::slot_auth_xoauth2(s, u_sp, sp_mk(M_PASS, pass_len))
    : em_imap::slot_login(s, u_sp, sp_mk(M_PASS, pass_len));
  if (lrc < 0) {
    let el = st[ST_ERR_LEN] > 0 ? redact_err_buf(st[ST_ERR_LEN]) : 0;
    if (el <= 0) { m_ap_cd(M_ERR, M_IMAP_AUTH.off, M_IMAP_AUTH.len); el = M_IMAP_AUTH.len; }
    zero_all_secrets();
    em_imap::slot_close(s);
    st[b + 9] = now + 30000;
    st[b + 6] = 3;
    em_db::set_account_status(acc_id, 0, M_ERR, el);
    return lrc;
  }
  zero_all_secrets();
  return 0;
}

// Advances stateful chunked IMAP sync for acc_id by at most max_batch messages.
// Checks non-blocking c_poll(stdin, 0) before every UID FETCH and yields immediately when check_stdin != 0.
// Checkpoints last_uid to SQLite after every batch and before any yield/error.
// Returns number of newly ingested messages (>=0) or <0 on IO/auth error.
// Caller checks st[slot_base(s) + SS_STAGE] != 0 to know whether more batches remain.
func step_account_sync(acc_id, now, max_batch, check_stdin) {
  let s = alloc_imap_slot(acc_id);
  if (s < 0) { return -1; }
  let b = slot_base(s);

  // If starting a fresh sync pass (SS_STAGE == 0), load config, connect, and initialize state.
  if (st[b + SS_STAGE] == 0) {
    if (check_stdin && stdin_has_pending()) { return 0; }
    if (em_db::load_account_cfg(acc_id) < 0) { em_imap::slot_close(s); st[b + 0] = 0; return -1; }
    if (st[CFG_IMAP_EN] == 0 || sp_len(st[CFG_IMAP_HOST_SP]) <= 0) { em_imap::slot_close(s); st[b + 0] = 0; return 0; }
    let crc = ensure_slot_connected(s, acc_id, now);
    if (crc < 0) { return crc; }
    st[b + SS_STAGE] = 1;
    st[b + SS_FOLDER_IDX] = 0;
    st[b + SS_BF_MODE] = st[ST_BF_MODE];
    st[b + SS_BF_LIMIT] = st[ST_BF_LIMIT];
    st[b + SS_AUTO_BF] = 0;
    st[b + SS_LAST_UID] = 0;
  } else if (st[b + 2] < 0) {
    // Disconnected mid-sync: clean reset and backoff before retry
    reset_slot_sync(s);
    st[b + 6] = 3;
    st[b + 9] = now + 5000;
    return -1;
  }

  let fetched = 0;
  let batch_done = 0;
  let guard = 0;
  while (st[b + SS_STAGE] != 0 && guard < 64) {
    guard += 1;
    if (check_stdin && stdin_has_pending()) {
      if (st[b + SS_STAGE] == 2) { checkpoint_slot_cursor(s, acc_id); }
      return fetched;
    }

    if (st[b + SS_STAGE] == 1) {
      if (em_db::load_account_cfg(acc_id) < 0 || st[CFG_IMAP_EN] == 0) {
        em_imap::slot_close(s);
        return fetched;
      }
      let f_sp = find_nth_folder(st[CFG_FOLDERS_SP], st[b + SS_FOLDER_IDX]);
      if (f_sp == 0) {
        // Finished all folders in this pass; check if one-time automatic HTML v2 backfill is needed
        if (st[b + SS_BF_MODE] == 0 && st[b + SS_AUTO_BF] == 0 && em_db::needs_html_v2_backfill(acc_id) == 1) {
          st[b + SS_BF_MODE] = 1;
          st[b + SS_BF_LIMIT] = 200;
          st[b + SS_AUTO_BF] = 1;
          st[b + SS_FOLDER_IDX] = 0;
          st[b + SS_STAGE] = 1;
          st[b + SS_LAST_UID] = 0;
          if (batch_done >= max_batch) { return fetched; }
          continue;
        }
        if (st[b + SS_BF_MODE] == 1) {
          em_db::mark_html_v2_backfilled(acc_id);
        }
        reset_slot_sync(s);
        em_db::set_account_status(acc_id, 1, 0, 0);
        st[b + 7] = now;
        // Re-enter IDLE on INBOX if server supports it
        if (st[b + 14] == 1) {
          m_ap_cd(M_TMP1, M_INBOX.off, M_INBOX.len);
          if (em_imap::slot_select(s, sp_mk(M_TMP1, M_INBOX.len)) == 0) {
            if (em_imap::slot_idle_start(s) == 1) { st[b + 8] = now; }
          }
        }
        return fetched;
      }
      // If batch budget already exhausted, yield before opening the next folder
      if (batch_done >= max_batch) { return fetched; }
      let brc = begin_slot_folder(s, acc_id, f_sp, 0);
      if (brc < 0) {
        em_imap::slot_close(s);
        st[b + 9] = now + 15000;
        st[b + 6] = 3;
        return brc;
      }
    }

    if (st[b + SS_STAGE] == 2) {
      // Rebuild M_UID_LIST cleanly if another slot used it while we were yielded
      if (st[ST_UIDLIST_SLOT] != s) {
        if (em_db::load_account_cfg(acc_id) < 0 || st[CFG_IMAP_EN] == 0) {
          em_imap::slot_close(s);
          return fetched;
        }
        let rf_sp = find_nth_folder(st[CFG_FOLDERS_SP], st[b + SS_FOLDER_IDX]);
        if (rf_sp == 0) {
          st[b + SS_STAGE] = 1;
          continue;
        }
        let rrc = begin_slot_folder(s, acc_id, rf_sp, st[b + SS_LAST_UID]);
        if (rrc < 0) {
          em_imap::slot_close(s);
          st[b + 9] = now + 15000;
          st[b + 6] = 3;
          return rrc;
        }
      }

      let n_uids = st[b + SS_N_UIDS];
      while (st[b + SS_UID_IDX] < n_uids && batch_done < max_batch) {
        // Non-blocking stdin check BEFORE every UID FETCH -> yields in <100ms for RPC!
        if (check_stdin && stdin_has_pending()) {
          checkpoint_slot_cursor(s, acc_id);
          return fetched;
        }
        let uid = uid_list_get(st[b + SS_UID_IDX]);
        let raw_len = em_imap::slot_uid_fetch(s, uid);
        if (raw_len < 0) {
          checkpoint_slot_cursor(s, acc_id);
          em_imap::slot_close(s);
          st[b + 9] = now + 15000;
          st[b + 6] = 3;
          return raw_len;
        }
        if (raw_len > 0) {
          em_mime::parse_raw_email(IO_RAW_EMAIL, raw_len);
          let ing = em_db::ingest_inbound(acc_id);
          if (ing == 1) {
            emit_delta(st[ST_ING_CID], st[ST_ING_MID], acc_id);
            fetched += 1;
          } else if (ing == 2) {
            st[ST_BACKFILLED_MSGS] = st[ST_BACKFILLED_MSGS] + 1;
          }
        }
        if (uid > st[b + SS_MAX_UID]) { st[b + SS_MAX_UID] = uid; }
        st[b + SS_LAST_UID] = uid;
        st[b + SS_UID_IDX] = st[b + SS_UID_IDX] + 1;
        batch_done += 1;
      }

      // Checkpoint last_uid after every batch so crash/restart never loses progress!
      checkpoint_slot_cursor(s, acc_id);

      if (st[b + SS_UID_IDX] >= n_uids) {
        st[b + SS_FOLDER_IDX] = st[b + SS_FOLDER_IDX] + 1;
        st[b + SS_STAGE] = 1;
        st[b + SS_LAST_UID] = 0;
        // Loop back to finalize immediately if no more folders remain (or yield if more folders & budget full)
      } else {
        // Batch budget reached with more UIDs left in this folder -> yield to event loop!
        return fetched;
      }
    }
  }
  return fetched;
}

func slot_needs_sync(s, now) {
  let b = slot_base(s);
  if (st[b + 0] != 1) { return 0; }
  if (st[b + SS_STAGE] != 0) { return 1; }
  if (st[b + 6] == 0) { return 1; }
  if (st[b + 6] == 3) { return now >= st[b + 9] ? 1 : 0; }
  if (now - st[b + 7] >= 45000) { return 1; }
  return 0;
}

// ---------------- RPC Handlers ----------------

func parse_account_args(args, is_test) {
  let sp = M_TEST_CFG;
  st[CFG_ID] = j_get_i64(j_find(args, K_ID.off, K_ID.len), 0);
  if (st[CFG_ID] <= 0) {
    st[CFG_ID] = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0);
  }
  // If editing/testing existing id, preload DB values first so omitted fields keep DB defaults!
  if (st[CFG_ID] > 0) {
    if (em_db::load_account_cfg(st[CFG_ID]) == 0) { sp = st[CFG_STR_POS]; }
  } else {
    st[CFG_SMTP_PORT] = 587;
    st[CFG_SMTP_SEC] = 0;
    st[CFG_IMAP_EN] = 0;
    st[CFG_IMAP_PORT] = 993;
    st[CFG_IMAP_SEC] = 1;
    st[CFG_HOST_SP] = 0; st[CFG_USER_SP] = 0; st[CFG_FROM_EMAIL_SP] = 0; st[CFG_FROM_NAME_SP] = 0;
    st[CFG_IMAP_HOST_SP] = 0; st[CFG_IMAP_USER_SP] = 0; st[CFG_NAME_SP] = 0; st[CFG_LABEL_SP] = 0;
    st[CFG_COLOR_SP] = 0; st[CFG_AUTH_TYPE_SP] = 0; st[CFG_FOLDERS_SP] = 0; st[CFG_SIG_SP] = 0;
  }
  st[CFG_HAS_PASS_ARG] = 0;

  let n = j_get_str(j_find(args, AK_NAME.off, AK_NAME.len), sp, 256);
  if (n >= 0) { st[CFG_NAME_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find(args, AK_LABEL.off, AK_LABEL.len), sp, 256);
  if (n >= 0) { st[CFG_LABEL_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_COLOR.off, AK_COLOR.len), sp_mk(AK_COLOR_S.off, AK_COLOR_S.len)), sp, 64);
  if (n >= 0) { st[CFG_COLOR_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_AUTH.off, AK_AUTH.len), sp_mk(AK_AUTH_S.off, AK_AUTH_S.len)), sp, 64);
  if (n >= 0) { st[CFG_AUTH_TYPE_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_FEMAIL.off, AK_FEMAIL.len), sp_mk(AK_FEMAIL_S.off, AK_FEMAIL_S.len)), sp, 320);
  if (n >= 0) { st[CFG_FROM_EMAIL_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_FNAME.off, AK_FNAME.len), sp_mk(AK_FNAME_S.off, AK_FNAME_S.len)), sp, 256);
  if (n >= 0) { st[CFG_FROM_NAME_SP] = sp_mk(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_SHOST.off, AK_SHOST.len), sp_mk(AK_SHOST_S.off, AK_SHOST_S.len)), sp, 256);
  if (n >= 0) { st[CFG_HOST_SP] = sp_mk(sp, n); sp += n + 1; }

  let p_idx = j_find2(args, sp_mk(AK_SPORT.off, AK_SPORT.len), sp_mk(AK_SPORT_S.off, AK_SPORT_S.len));
  if (p_idx >= 0) { st[CFG_SMTP_PORT] = j_get_i64(p_idx, -1); }

  n = j_get_str(j_find2(args, sp_mk(AK_SSEC.off, AK_SSEC.len), sp_mk(AK_SSEC_S.off, AK_SSEC_S.len)), sp, 32);
  if (n > 0) { st[CFG_SMTP_SEC] = parse_sec_mem(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_SUSER.off, AK_SUSER.len), sp_mk(AK_SUSER_S.off, AK_SUSER_S.len)), sp, 256);
  if (n >= 0) { st[CFG_USER_SP] = sp_mk(sp, n); sp += n + 1; }

  let ie_idx = j_find2(args, sp_mk(AK_IEN.off, AK_IEN.len), sp_mk(AK_IEN_S.off, AK_IEN_S.len));
  if (ie_idx >= 0) { st[CFG_IMAP_EN] = j_get_bool(ie_idx, 0); }

  n = j_get_str(j_find2(args, sp_mk(AK_IHOST.off, AK_IHOST.len), sp_mk(AK_IHOST_S.off, AK_IHOST_S.len)), sp, 256);
  if (n >= 0) { st[CFG_IMAP_HOST_SP] = sp_mk(sp, n); sp += n + 1; }

  let ip_idx = j_find2(args, sp_mk(AK_IPORT.off, AK_IPORT.len), sp_mk(AK_IPORT_S.off, AK_IPORT_S.len));
  if (ip_idx >= 0) { st[CFG_IMAP_PORT] = j_get_i64(ip_idx, -1); }

  n = j_get_str(j_find2(args, sp_mk(AK_ISEC.off, AK_ISEC.len), sp_mk(AK_ISEC_S.off, AK_ISEC_S.len)), sp, 32);
  if (n > 0) { st[CFG_IMAP_SEC] = parse_sec_mem(sp, n); sp += n + 1; }

  n = j_get_str(j_find2(args, sp_mk(AK_IUSER.off, AK_IUSER.len), sp_mk(AK_IUSER_S.off, AK_IUSER_S.len)), sp, 256);
  if (n >= 0) { st[CFG_IMAP_USER_SP] = sp_mk(sp, n); sp += n + 1; }

  let sf_idx = j_find2(args, sp_mk(AK_FOLDERS.off, AK_FOLDERS.len), sp_mk(AK_FOLDERS_S.off, AK_FOLDERS_S.len));
  if (sf_idx >= 0) {
    let sk = json::node_kind(sf_idx);
    if (sk == J_ARRAY) {
      let ro = json::node_off(sf_idx);
      let rl = json::node_len(sf_idx);
      if (rl > 0 && rl < 1000) {
        let i = 0; while (i < rl) { mem[sp + i] = j_src[ro + i]; i += 1; }
        st[CFG_FOLDERS_SP] = sp_mk(sp, rl); sp += rl + 1;
      }
    } else if (sk == J_STRING) {
      n = j_get_str(sf_idx, sp, 1000);
      if (n > 0) { st[CFG_FOLDERS_SP] = sp_mk(sp, n); sp += n + 1; }
    }
  }

  n = j_get_str(j_find2(args, sp_mk(AK_SIG.off, AK_SIG.len), sp_mk(AK_SIG_S.off, AK_SIG_S.len)), sp, 2048);
  if (n >= 0) { st[CFG_SIG_SP] = sp_mk(sp, n); sp += n + 1; }

  // Password goes strictly into M_PASS
  let pw_len = 0;
  let pw_idx = j_find(args, AK_PASS.off, AK_PASS.len);
  if (pw_idx >= 0 && json::node_kind(pw_idx) == J_STRING) {
    let pl = j_get_str(pw_idx, M_PASS, 2048);
    if (pl >= 0) { pw_len = pl; st[CFG_HAS_PASS_ARG] = 1; }
  }
  st[CFG_STR_POS] = sp;
  return pw_len;
}

func handle_email_save(args) {
  let pw_len = parse_account_args(args, 0);
  // Strict validation
  let fe_sp = st[CFG_FROM_EMAIL_SP];
  let h_sp = st[CFG_HOST_SP];
  if (!valid_email(sp_off(fe_sp), sp_len(fe_sp)) || !valid_host(sp_off(h_sp), sp_len(h_sp))) {
    zero_all_secrets(); send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0;
  }
  if (st[CFG_SMTP_PORT] < 1 || st[CFG_SMTP_PORT] > 65535) {
    zero_all_secrets(); send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0;
  }
  if (has_crlf_or_nul(sp_off(st[CFG_FROM_NAME_SP]), sp_len(st[CFG_FROM_NAME_SP])) || has_crlf_or_nul(sp_off(st[CFG_USER_SP]), sp_len(st[CFG_USER_SP])) || has_crlf_or_nul(M_PASS, pw_len)) {
    zero_all_secrets(); send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0;
  }
  if (st[CFG_IMAP_EN] == 1 && sp_len(st[CFG_IMAP_HOST_SP]) > 0) {
    if (!valid_host(sp_off(st[CFG_IMAP_HOST_SP]), sp_len(st[CFG_IMAP_HOST_SP])) || st[CFG_IMAP_PORT] < 1 || st[CFG_IMAP_PORT] > 65535) {
      zero_all_secrets(); send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0;
    }
  }
  let at_sp = st[CFG_AUTH_TYPE_SP];
  if (sp_len(at_sp) > 0) {
    let ok_at = m_eq_cd(sp_off(at_sp), sp_len(at_sp), M_APP_PW.off, M_APP_PW.len)
             || m_eq_cd(sp_off(at_sp), sp_len(at_sp), M_OA_G.off, M_OA_G.len)
             || m_eq_cd(sp_off(at_sp), sp_len(at_sp), M_OA_M.off, M_OA_M.len);
    if (!ok_at) { zero_all_secrets(); send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  }

  let r = em_db::save_account(pw_len);
  zero_all_secrets();
  if (r < 0) { send_err_cd(-105, M_ERR_DB.off, M_ERR_DB.len); return 0; }
  // Force reconnect if account was already open on an IMAP slot
  if (st[CFG_ID] > 0) {
    let sl = find_imap_slot(st[CFG_ID]);
    if (sl >= 0) { em_imap::slot_close(sl); }
  }
  send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
  return 0;
}

func handle_email_test(args) {
  let pw_len = parse_account_args(args, 1);
  let auth_prov = detect_oauth_prov(st[CFG_AUTH_TYPE_SP]);
  let pxy_len = st[CFG_ID] > 0 ? resolve_account_proxy(st[CFG_ID], st[CFG_PROXY_SP]) : 0;
  if (pw_len == 0 && st[CFG_ID] > 0) {
    let vl = load_account_auth_secret(st[CFG_ID], auth_prov, pxy_len);
    if (vl > 0) { pw_len = vl; }
    else if (vl < 0) {
      zero_all_secrets();
      send_err_cd(-105, R_OA_EXPIRED_VI.off, R_OA_EXPIRED_VI.len);
      return 0;
    }
  }
  let h_sp = st[CFG_HOST_SP];
  let u_sp = st[CFG_USER_SP];
  if (sp_len(u_sp) <= 0) { u_sp = st[CFG_FROM_EMAIL_SP]; }
  if (!valid_host(sp_off(h_sp), sp_len(h_sp)) || st[CFG_SMTP_PORT] < 1 || st[CFG_SMTP_PORT] > 65535) {
    zero_all_secrets(); send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0;
  }

  build_redact_needles(sp_off(u_sp), sp_len(u_sp), M_PASS, pw_len);

  // 1. REAL SMTP check (TCP + optional Proxy + TLS/STARTTLS + EHLO + AUTH/XOAUTH2)
  smtp::reset();
  smtp_copy_cfg(0, sp_off(h_sp), sp_len(h_sp));
  smtp_copy_cfg(512, sp_off(u_sp), sp_len(u_sp));
  smtp_copy_cfg(24000, M_PASS, pw_len);
  let ca_l = st[ST_CA_LEN];
  if (ca_l > 0) { smtp_copy_cfg(2560, M_CA_FILE, ca_l); smtp::set_ca_file(2560, ca_l); }
  smtp::set_server(0, sp_len(h_sp), st[CFG_SMTP_PORT], st[CFG_SMTP_SEC]);
  smtp::set_timeout(12000);
  if (auth_prov > 0) { smtp::set_auth_mode(4); }
  else { smtp::set_auth_mode((sp_len(u_sp) == 0 && pw_len == 0) ? 3 : 0); }
  smtp::set_auth(512, sp_len(u_sp), 24000, pw_len);

  let s_rc = 0;
  if (pxy_len > 0) {
    let pfd = em_imap::dial_tcp(h_sp, st[CFG_SMTP_PORT], sp_mk(M_PROXY, pxy_len));
    if (pfd < 0) { s_rc = -4; }
    else { smtp::set_external_fd(pfd); s_rc = smtp::test_auth(); }
  } else {
    s_rc = smtp::test_auth();
  }
  let s_code = smtp::last_reply_code();
  let s_rx_l = smtp_meta[8];
  let s_ok = s_rc == 0 ? 1 : 0;
  let sm_len = 0;
  if (s_ok) {
    sm_len = m_ap_cd(M_ERR, M_SMTP_OK.off, M_SMTP_OK.len) - M_ERR;
  } else {
    if (s_rc == -11) { sm_len = m_ap_cd(M_ERR, M_SMTP_AUTH.off, M_SMTP_AUTH.len) - M_ERR; }
    else if (s_rc == -9 || s_rc == -10 || s_rc == -8) { sm_len = m_ap_cd(M_ERR, M_SMTP_TLS.off, M_SMTP_TLS.len) - M_ERR; }
    else if (s_rc == -6) { sm_len = m_ap_cd(M_ERR, M_SMTP_TO.off, M_SMTP_TO.len) - M_ERR; }
    else if (s_rc == -3 || s_rc == -4) { sm_len = m_ap_cd(M_ERR, M_SMTP_CONN.off, M_SMTP_CONN.len) - M_ERR; }
    else { sm_len = m_ap_cd(M_ERR, M_SMTP_ERR.off, M_SMTP_ERR.len) - M_ERR; }
    if (s_rx_l > 0) {
      mem[M_ERR + sm_len] = 58; mem[M_ERR + sm_len + 1] = 32; sm_len += 2;
      let cp = s_rx_l < 256 ? s_rx_l : 256;
      let i = 0; while (i < cp) { mem[M_ERR + sm_len + i] = smtp_rx[i]; i += 1; }
      sm_len += cp;
    }
    sm_len = redact_err_buf(sm_len);
  }
  // Save SMTP message into M_ERR_TMP + 8192 (disjoint from M_TMP1 used by em_imap DNS)
  m_cpy(M_ERR_TMP + 8192, M_ERR, sm_len);

  // 2. REAL IMAP check (if imapEnabled or imapHost provided)
  let ih_sp = st[CFG_IMAP_HOST_SP];
  let do_imap = (st[CFG_IMAP_EN] == 1 || sp_len(ih_sp) > 0) ? 1 : 0;
  let i_ok = 1;
  let i_skip = 1;
  let i_mbox = 0;
  let im_len = 0;
  if (do_imap) {
    i_skip = 0;
    if (!valid_host(sp_off(ih_sp), sp_len(ih_sp)) || st[CFG_IMAP_PORT] < 1 || st[CFG_IMAP_PORT] > 65535) {
      i_ok = 0;
      im_len = m_ap_cd(M_ERR, M_IMAP_CONN.off, M_IMAP_CONN.len) - M_ERR;
    } else {
      let iu_sp = st[CFG_IMAP_USER_SP];
      if (sp_len(iu_sp) <= 0) { iu_sp = u_sp; }
      if (sp_len(iu_sp) <= 0) { iu_sp = st[CFG_FROM_EMAIL_SP]; }
      st[ST_IMAP_HOST_SP] = ih_sp;
      st[ST_IMAP_PROXY_SP] = pxy_len > 0 ? sp_mk(M_PROXY, pxy_len) : 0;
      st[ST_ERR_LEN] = 0;
      let i_rc = auth_prov > 0
        ? em_imap::test_connection_xoauth2(st[CFG_IMAP_PORT], st[CFG_IMAP_SEC], iu_sp, sp_mk(M_PASS, pw_len))
        : em_imap::test_connection(st[CFG_IMAP_PORT], st[CFG_IMAP_SEC], iu_sp, sp_mk(M_PASS, pw_len));
      if (i_rc == 0) {
        i_ok = 1;
        i_mbox = st[ST_IMAP_MBOX_CNT];
        im_len = m_ap_cd(M_ERR, M_IMAP_OK.off, M_IMAP_OK.len) - M_ERR;
      } else {
        i_ok = 0;
        let pre_o = M_IMAP_ERR.off; let pre_l = M_IMAP_ERR.len;
        if (i_rc == -7) { pre_o = M_IMAP_AUTH.off; pre_l = M_IMAP_AUTH.len; }
        else if (i_rc == -3) { pre_o = M_IMAP_TLS.off; pre_l = M_IMAP_TLS.len; }
        else if (i_rc == -1 || i_rc == -2) { pre_o = M_IMAP_CONN.off; pre_l = M_IMAP_CONN.len; }
        else if (i_rc == -8) { pre_o = M_IMAP_SEL.off; pre_l = M_IMAP_SEL.len; }
        let raw_el = st[ST_ERR_LEN];
        if (raw_el > 0) {
          // Move raw server reply to M_TMP2, prepend Vietnamese summary, then redact
          m_cpy(M_TMP2, M_ERR, raw_el);
          let p = m_ap_cd(M_ERR, pre_o, pre_l);
          mem[p] = 58; mem[p + 1] = 32; p += 2;
          p = m_cpy(p, M_TMP2, raw_el < 256 ? raw_el : 256);
          im_len = redact_err_buf(p - M_ERR);
        } else {
          im_len = m_ap_cd(M_ERR, pre_o, pre_l) - M_ERR;
        }
      }
    }
  } else {
    im_len = m_ap_cd(M_ERR, M_IMAP_SKIP.off, M_IMAP_SKIP.len) - M_ERR;
  }

  // Zeroize ALL secrets immediately!
  zero_all_secrets();

  let all_ok = (s_ok && i_ok) ? 1 : 0;
  let p = m_ap_cd(M_JSON_RESP, R_TC_1.off, R_TC_1.len);
  p = all_ok ? m_ap_cd(p, R_TRUE.off, R_TRUE.len) : m_ap_cd(p, R_FALSE.off, R_FALSE.len);
  p = m_ap_cd(p, R_TC_SMTP.off, R_TC_SMTP.len);
  p = s_ok ? m_ap_cd(p, R_TRUE.off, R_TRUE.len) : m_ap_cd(p, R_FALSE.off, R_FALSE.len);
  if (s_code > 0) { p = m_ap_cd(p, R_TC_RC.off, R_TC_RC.len); p = m_ap_i(p, s_code); }
  p = m_ap_cd(p, R_TC_MSG.off, R_TC_MSG.len);
  p = m_ap_jstr(p, M_ERR_TMP + 8192, sm_len);
  p = m_ap_cd(p, R_TC_IMAP.off, R_TC_IMAP.len);
  p = i_ok ? m_ap_cd(p, R_TRUE.off, R_TRUE.len) : m_ap_cd(p, R_FALSE.off, R_FALSE.len);
  if (i_skip) { p = m_ap_cd(p, R_TC_SKIP.off, R_TC_SKIP.len); }
  else if (i_ok) { p = m_ap_cd(p, R_TC_MBOX.off, R_TC_MBOX.len); p = m_ap_i(p, i_mbox); }
  p = m_ap_cd(p, R_TC_MSG.off, R_TC_MSG.len);
  p = m_ap_jstr(p, M_ERR, im_len);
  p = m_ap_cd(p, R_TC_END.off, R_TC_END.len);
  if (all_ok) {
    m_ap_cd(M_TMP2, M_TC_ALL_OK.off, M_TC_ALL_OK.len);
    p = m_ap_jstr(p, M_TMP2, M_TC_ALL_OK.len);
  } else if (!s_ok) {
    p = m_ap_jstr(p, M_ERR_TMP + 8192, sm_len);
  } else {
    p = m_ap_jstr(p, M_ERR, im_len);
  }
  mem[p] = 125; p += 1;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_email_sync_now(args) {
  let req_acc = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0);
  if (req_acc <= 0) { req_acc = j_get_i64(j_find2(args, sp_mk(AK_ACC_ID.off, AK_ACC_ID.len), sp_mk(AK_ACC_ID_S.off, AK_ACC_ID_S.len)), 0); }
  if (req_acc <= 0) { req_acc = j_get_i64(j_find(args, K_ID.off, K_ID.len), 0); }
  let bf_html = j_get_bool(j_find2(args, sp_mk(AK_BF_HTML.off, AK_BF_HTML.len), sp_mk(AK_BF_HTML_S.off, AK_BF_HTML_S.len)), 0);
  let bf_lim = j_get_i64(j_find2(args, sp_mk(AK_BF_LIM.off, AK_BF_LIM.len), sp_mk(AK_BF_LIM_S.off, AK_BF_LIM_S.len)), bf_html ? 200 : 0);
  if (bf_html) {
    if (bf_lim <= 0) { bf_lim = 200; }
    if (bf_lim > 5000) { bf_lim = 5000; }
  } else {
    bf_lim = 0;
  }

  st[ST_BACKFILLED_MSGS] = 0;
  st[ST_BF_MODE] = bf_html;
  st[ST_BF_LIMIT] = bf_lim;

  let synced = 0;
  let fetched = 0;
  let now = st[ST_NOW_MS];
  if (req_acc > 0) {
    let sl = find_imap_slot(req_acc);
    if (sl >= 0 && bf_html == 1 && st[slot_base(sl) + SS_STAGE] != 0 && st[slot_base(sl) + SS_BF_MODE] == 0) {
      checkpoint_slot_cursor(sl, req_acc);
      reset_slot_sync(sl);
    }
    let r = step_account_sync(req_acc, now, IMAP_SYNC_BATCH, 0);
    if (r >= 0) { synced = 1; fetched = r; }
  } else {
    let cnt = em_db::list_imap_accounts(ST_ACTIVE_ACCS);
    let i = 0;
    while (i < cnt) {
      let aid = st[ST_ACTIVE_ACCS + i];
      let sl = find_imap_slot(aid);
      if (sl >= 0 && bf_html == 1 && st[slot_base(sl) + SS_STAGE] != 0 && st[slot_base(sl) + SS_BF_MODE] == 0) {
        checkpoint_slot_cursor(sl, aid);
        reset_slot_sync(sl);
      }
      let r = step_account_sync(aid, now, IMAP_SYNC_BATCH, 0);
      if (r >= 0) { synced += 1; fetched += r; }
      if (stdin_has_pending()) { break; }
      i += 1;
    }
  }
  st[ST_BF_MODE] = 0;
  st[ST_BF_LIMIT] = 0;
  let backfilled = st[ST_BACKFILLED_MSGS];

  let p = m_ap_cd(M_JSON_RESP, R_SYNC_1.off, R_SYNC_1.len);
  p = m_ap_i(p, synced);
  p = m_ap_cd(p, R_SYNC_2.off, R_SYNC_2.len);
  p = m_ap_i(p, fetched);
  p = m_ap_cd(p, R_SYNC_3.off, R_SYNC_3.len);
  p = m_ap_i(p, backfilled);
  mem[p] = 125; p += 1;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_start_direct(args) {
  let acc_id = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0);
  let sp = M_TEST_CFG + 8192;
  let to_idx = j_find2(args, sp_mk(AK_PHONE_EXT.off, AK_PHONE_EXT.len), sp_mk(AK_PHONE_EXT_S.off, AK_PHONE_EXT_S.len));
  if (to_idx < 0) { to_idx = j_find2(args, sp_mk(AK_TO.off, AK_TO.len), sp_mk(AK_EMAIL.off, AK_EMAIL.len)); }
  if (to_idx < 0) { to_idx = j_find2(args, sp_mk(AK_PEER_EMAIL.off, AK_PEER_EMAIL.len), sp_mk(AK_TARGET.off, AK_TARGET.len)); }
  let to_l = j_get_str(to_idx, sp, 320);
  if (to_l <= 0 || has_crlf_or_nul(sp, to_l) || !valid_email(sp, to_l)) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  let to_sp = sp_mk(sp, to_l); sp += to_l + 1;

  let sub_idx = j_find(args, AK_SUBJ.off, AK_SUBJ.len);
  let sub_l = 0;
  if (sub_idx >= 0 && json::node_kind(sub_idx) != J_NULL) {
    sub_l = j_get_str(sub_idx, sp, 1024);
    if (sub_l < 0 || has_crlf_or_nul(sp, sub_l)) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  }
  let sub_sp = sub_l > 0 ? sp_mk(sp, sub_l) : 0; if (sub_l > 0) { sp += sub_l + 1; }

  let cc_l = j_get_cc_csv(j_find(args, AK_CC.off, AK_CC.len), sp, 1024);
  if (cc_l < 0) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  st[ST_ARG_CC_SP] = cc_l > 0 ? sp_mk(sp, cc_l) : 0; if (cc_l > 0) { sp += cc_l + 1; }

  let dn_idx = j_find2(args, sp_mk(AK_DNAME.off, AK_DNAME.len), sp_mk(AK_DNAME_S.off, AK_DNAME_S.len));
  let dn_l = 0;
  if (dn_idx >= 0 && json::node_kind(dn_idx) != J_NULL) {
    dn_l = j_get_str(dn_idx, sp, 256);
    if (dn_l < 0 || has_crlf_or_nul(sp, dn_l)) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  }
  st[ST_ARG_DNAME_SP] = dn_l > 0 ? sp_mk(sp, dn_l) : 0; if (dn_l > 0) { sp += dn_l + 1; }

  st[ST_ARG_NO_THREAD] = j_get_no_thread(args);
  sp = parse_staged_att_args(args, sp, M_TEST_CFG + 16384);
  if (sp < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }

  let tx_idx = j_find2(args, sp_mk(AK_INIT_MSG.off, AK_INIT_MSG.len), sp_mk(AK_INIT_MSG_S.off, AK_INIT_MSG_S.len));
  if (tx_idx < 0) { tx_idx = j_find2(args, sp_mk(AK_TEXT.off, AK_TEXT.len), sp_mk(AK_BODY.off, AK_BODY.len)); }
  let tx_l = j_get_str(tx_idx, M_MIME_TEXT, 400000);
  let tx_sp = tx_l > 0 ? sp_mk(M_MIME_TEXT, tx_l) : 0;

  let rc = em_db::op_start_direct_db(acc_id, to_sp, sub_sp, tx_sp);
  if (rc < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  let cid = st[ST_OUT_CONV_ID];
  let mid = st[ST_OUT_MSG_ID];
  let aid = st[ST_OUT_ACC_ID];
  let send_st = 0;
  if (mid > 0) { send_st = pump_outbox_for(mid); }

  let p = m_ap_cd(M_JSON_RESP, R_SD_1.off, R_SD_1.len);
  p = m_ap_i(p, mid);
  p = m_ap_cd(p, R_SD_MID.off, R_SD_MID.len);
  p = m_ap_i(p, mid);
  p = m_ap_cd(p, R_SD_2.off, R_SD_2.len);
  p = m_ap_i(p, cid);
  p = m_ap_cd(p, R_SD_3.off, R_SD_3.len);
  p = m_ap_i(p, aid);
  p = m_ap_cd(p, R_SD_4.off, R_SD_4.len);
  if (mid == 0) { p = m_ap_cd(p, R_SD_CREATED.off, R_SD_CREATED.len); }
  else { p = append_send_status(p, send_st); }
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_send_message(args) {
  let cid = j_get_i64(j_find2(args, sp_mk(AK_CONV_ID.off, AK_CONV_ID.len), sp_mk(AK_CONV_ID_S.off, AK_CONV_ID_S.len)), 0);
  if (cid <= 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  let req_acc = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0);
  let rto = j_get_i64(j_find2(args, sp_mk(AK_RTO.off, AK_RTO.len), sp_mk(AK_RTO_S.off, AK_RTO_S.len)), 0);

  let sp = M_TEST_CFG + 8192;
  let sub_idx = j_find(args, AK_SUBJ.off, AK_SUBJ.len);
  let sub_l = 0;
  if (sub_idx >= 0 && json::node_kind(sub_idx) != J_NULL) {
    sub_l = j_get_str(sub_idx, sp, 1024);
    if (sub_l < 0 || has_crlf_or_nul(sp, sub_l)) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  }
  st[ST_ARG_SUBJ_SP] = sub_l > 0 ? sp_mk(sp, sub_l) : 0; if (sub_l > 0) { sp += sub_l + 1; }

  let cc_l = j_get_cc_csv(j_find(args, AK_CC.off, AK_CC.len), sp, 1024);
  if (cc_l < 0) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  st[ST_ARG_CC_SP] = cc_l > 0 ? sp_mk(sp, cc_l) : 0; if (cc_l > 0) { sp += cc_l + 1; }

  st[ST_ARG_NO_THREAD] = j_get_no_thread(args);
  sp = parse_staged_att_args(args, sp, M_TEST_CFG + 16384);
  if (sp < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  st[ST_ARG_BATCH_SP] = 0; st[ST_ARG_BIDX] = 0;

  let tx_idx = j_find2(args, sp_mk(AK_TEXT.off, AK_TEXT.len), sp_mk(AK_BODY.off, AK_BODY.len));
  let tx_l = j_get_str(tx_idx, M_MIME_TEXT, 400000);
  if (tx_l < 0) { tx_l = 0; }

  let rc = em_db::op_enqueue_msg_db(cid, sp_mk(M_MIME_TEXT, tx_l), rto, req_acc);
  if (rc < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  let mid = st[ST_OUT_MSG_ID];
  let aid = st[ST_OUT_ACC_ID];
  let send_st = pump_outbox_for(mid);

  let p = m_ap_cd(M_JSON_RESP, R_SD_1.off, R_SD_1.len);
  p = m_ap_i(p, mid);
  p = m_ap_cd(p, R_SD_MID.off, R_SD_MID.len);
  p = m_ap_i(p, mid);
  p = m_ap_cd(p, R_SD_2.off, R_SD_2.len);
  p = m_ap_i(p, cid);
  p = m_ap_cd(p, R_SD_3.off, R_SD_3.len);
  p = m_ap_i(p, aid);
  p = m_ap_cd(p, R_SD_4.off, R_SD_4.len);
  p = append_send_status(p, send_st);
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_send_batch(args) {
  let cid = j_get_i64(j_find2(args, sp_mk(AK_CONV_ID.off, AK_CONV_ID.len), sp_mk(AK_CONV_ID_S.off, AK_CONV_ID_S.len)), 0);
  let parts = j_find2(args, sp_mk(AK_PARTS.off, AK_PARTS.len), sp_mk(AK_ITEMS.off, AK_ITEMS.len));
  if (cid <= 0 || parts < 0 || json::node_kind(parts) != J_ARRAY) {
    send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0;
  }
  let req_acc = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0);
  let rto = j_get_i64(j_find2(args, sp_mk(AK_RTO.off, AK_RTO.len), sp_mk(AK_RTO_S.off, AK_RTO_S.len)), 0);

  let sp = M_TEST_CFG + 8192;
  let sub_idx = j_find(args, AK_SUBJ.off, AK_SUBJ.len);
  let sub_l = 0;
  if (sub_idx >= 0 && json::node_kind(sub_idx) != J_NULL) {
    sub_l = j_get_str(sub_idx, sp, 1024);
    if (sub_l < 0 || has_crlf_or_nul(sp, sub_l)) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  }
  st[ST_ARG_SUBJ_SP] = sub_l > 0 ? sp_mk(sp, sub_l) : 0; if (sub_l > 0) { sp += sub_l + 1; }

  let cc_l = j_get_cc_csv(j_find(args, AK_CC.off, AK_CC.len), sp, 1024);
  if (cc_l < 0) { send_err_cd(-100, M_ERR_INJ.off, M_ERR_INJ.len); return 0; }
  st[ST_ARG_CC_SP] = cc_l > 0 ? sp_mk(sp, cc_l) : 0; if (cc_l > 0) { sp += cc_l + 1; }

  let cb_l = j_get_str(j_find2(args, sp_mk(AK_CBID.off, AK_CBID.len), sp_mk(AK_CBID_S.off, AK_CBID_S.len)), sp, 128);
  let cb_sp = cb_l > 0 ? sp_mk(sp, cb_l) : 0; if (cb_l > 0) { sp += cb_l + 1; }
  st[ST_ARG_BATCH_SP] = cb_sp;

  let top_no_thread = j_get_no_thread(args);
  let pcnt = json::node_size(parts);
  let resp_p = m_ap_cd(M_JSON_RESP, R_BAT_1.off, R_BAT_1.len);
  resp_p = m_ap_jstr(resp_p, sp_off(cb_sp), sp_len(cb_sp));
  resp_p = m_ap_cd(resp_p, R_BAT_2.off, R_BAT_2.len);
  resp_p = m_ap_jstr(resp_p, sp_off(cb_sp), sp_len(cb_sp));
  resp_p = m_ap_cd(resp_p, R_BAT_3.off, R_BAT_3.len);

  let i = 0;
  let first = 1;
  while (i < pcnt && i < 16) {
    let elem = json::arr_get(parts, i);
    if (elem >= 0 && json::node_kind(elem) == J_OBJECT) {
      let tx_l = j_get_str(j_find2(elem, sp_mk(AK_TEXT.off, AK_TEXT.len), sp_mk(AK_BODY.off, AK_BODY.len)), M_MIME_TEXT, 400000);
      if (tx_l < 0) { tx_l = 0; }
      let p_nt = top_no_thread;
      if (!p_nt) { p_nt = j_get_no_thread(elem); }
      st[ST_ARG_NO_THREAD] = p_nt;
      let att_sp_end = parse_staged_att_args(elem, sp, M_TEST_CFG + 16384);
      st[ST_ARG_BIDX] = i;
      if (att_sp_end >= 0 && em_db::op_enqueue_msg_db(cid, sp_mk(M_MIME_TEXT, tx_l), rto, req_acc) == 0) {
        let mid = st[ST_OUT_MSG_ID];
        let aid = st[ST_OUT_ACC_ID];
        let send_st = pump_outbox_for(mid);
        if (!first) { mem[resp_p] = 44; resp_p += 1; }
        first = 0;
        resp_p = m_ap_cd(resp_p, R_SD_1.off, R_SD_1.len);
        resp_p = m_ap_i(resp_p, mid);
        resp_p = m_ap_cd(resp_p, R_SD_MID.off, R_SD_MID.len);
        resp_p = m_ap_i(resp_p, mid);
        resp_p = m_ap_cd(resp_p, R_SD_2.off, R_SD_2.len);
        resp_p = m_ap_i(resp_p, cid);
        resp_p = m_ap_cd(resp_p, R_SD_3.off, R_SD_3.len);
        resp_p = m_ap_i(resp_p, aid);
        resp_p = m_ap_cd(resp_p, R_SD_4.off, R_SD_4.len);
        resp_p = append_send_status(resp_p, send_st);
      }
    }
    i += 1;
  }
  mem[resp_p] = 93; mem[resp_p + 1] = 125; resp_p += 2;
  send_ok_raw(M_JSON_RESP, resp_p - M_JSON_RESP);
  return 0;
}

// ---------------- Wave 4: OAuth2 PKCE RPC Handlers ----------------

// Validates proxyUrl: must start with http://|https://|socks5://|socks5h://,
// contain only printable non-whitespace ASCII (33..126), and have non-empty host (and non-empty userinfo if '@' present).
func validate_proxy_url(off, len) {
  if (len <= 0 || len > 500) { return 0; }
  let s_end = 0;
  if (len > V_PXY_S5H.len && m_eq_ci_cd(off, V_PXY_S5H.len, V_PXY_S5H.off, V_PXY_S5H.len)) { s_end = V_PXY_S5H.len; }
  else if (len > V_PXY_S5.len && m_eq_ci_cd(off, V_PXY_S5.len, V_PXY_S5.off, V_PXY_S5.len)) { s_end = V_PXY_S5.len; }
  else if (len > V_PXY_HTTPS.len && m_eq_ci_cd(off, V_PXY_HTTPS.len, V_PXY_HTTPS.off, V_PXY_HTTPS.len)) { s_end = V_PXY_HTTPS.len; }
  else if (len > V_PXY_HTTP.len && m_eq_ci_cd(off, V_PXY_HTTP.len, V_PXY_HTTP.off, V_PXY_HTTP.len)) { s_end = V_PXY_HTTP.len; }
  else { return 0; }

  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c <= 32 || c >= 127) { return 0; }
    i += 1;
  }

  let auth_end = len;
  i = s_end;
  while (i < len) {
    if (mem[off + i] == 47) { auth_end = i; break; }
    i += 1;
  }
  let at = -1;
  i = s_end;
  while (i < auth_end) {
    if (mem[off + i] == 64) { at = i; }
    i += 1;
  }
  let h_st = s_end;
  if (at >= 0) {
    if (at == s_end) { return 0; } // empty userinfo before '@'
    h_st = at + 1;
  }
  if (auth_end <= h_st) { return 0; } // empty host
  if (mem[off + h_st] == 58) { return 0; } // leading ':' with empty host
  return 1;
}

func handle_email_start_oauth(args) {
  let p_idx = j_find(args, AK_PROV.off, AK_PROV.len);
  let pl = j_get_str(p_idx, M_TMP1, 64);
  if (pl <= 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
  let prov = 0;
  if (m_eq_ci_cd(M_TMP1, pl, V_GOOGLE.off, V_GOOGLE.len) || m_eq_ci_cd(M_TMP1, pl, M_OA_G.off, M_OA_G.len)) { prov = 1; }
  else if (m_eq_ci_cd(M_TMP1, pl, V_MS.off, V_MS.len) || m_eq_ci_cd(M_TMP1, pl, M_OA_M.off, M_OA_M.len)) { prov = 2; }
  if (prov == 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }

  let ll = j_get_str(j_find(args, AK_LABEL.off, AK_LABEL.len), MO_LABEL, 256);
  st[OA_LABEL_LEN] = ll > 0 ? ll : 0;
  let cl = j_get_str(j_find2(args, sp_mk(AK_COLOR.off, AK_COLOR.len), sp_mk(AK_COLOR_S.off, AK_COLOR_S.len)), MO_COLOR, 64);
  st[OA_COLOR_LEN] = cl > 0 ? cl : 0;
  m_zero(MO_PROXY, 512);
  let pxl = j_get_str(j_find2(args, sp_mk(AK_PROXY.off, AK_PROXY.len), sp_mk(AK_PROXY_S.off, AK_PROXY_S.len)), MO_PROXY, 500);
  if (pxl > 0) {
    if (!validate_proxy_url(MO_PROXY, pxl)) {
      m_zero(MO_PROXY, 512);
      st[OA_PROXY_LEN] = 0;
      send_err_cd(-100, M_ERR_BAD_PROXY.off, M_ERR_BAD_PROXY.len);
      return 0;
    }
    st[OA_PROXY_LEN] = pxl;
  } else {
    st[OA_PROXY_LEN] = 0;
  }

  let rc = em_oauth::start_oauth(prov, st[ST_NOW_MS]);
  if (rc == -200) {
    m_zero(MO_PROXY, 512);
    st[OA_PROXY_LEN] = 0;
    send_err_str_code(R_OA_NOTCFG_CODE.off, R_OA_NOTCFG_CODE.len, R_OA_NOTCFG_MSG.off, R_OA_NOTCFG_MSG.len);
    return 0;
  }
  if (rc < 0) {
    m_zero(MO_PROXY, 512);
    st[OA_PROXY_LEN] = 0;
    send_err_cd(-105, M_ERR_DB.off, M_ERR_DB.len);
    return 0;
  }

  let p = m_ap_cd(M_JSON_RESP, R_OA_RES1.off, R_OA_RES1.len);
  p = m_ap_jstr(p, MO_ATTEMPT, st[OA_ATTEMPT_LEN]);
  p = m_ap_cd(p, R_OA_RES2.off, R_OA_RES2.len);
  if (prov == 1) { m_ap_cd(M_TMP2, M_OA_G.off, M_OA_G.len); p = m_ap_jstr(p, M_TMP2, M_OA_G.len); }
  else { m_ap_cd(M_TMP2, M_OA_M.off, M_OA_M.len); p = m_ap_jstr(p, M_TMP2, M_OA_M.len); }
  p = m_ap_cd(p, R_OA_RES3.off, R_OA_RES3.len);
  p = m_ap_jstr(p, MO_URL, st[OA_URL_LEN]);
  p = m_ap_cd(p, R_OA_RES4.off, R_OA_RES4.len);
  p = m_ap_jstr(p, MO_REDIR, st[OA_REDIR_LEN]);
  p = m_ap_cd(p, R_OA_RES5.off, R_OA_RES5.len);
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

func handle_email_cancel_oauth(args) {
  let al = 0;
  if (args >= 0) {
    let n = j_get_str(j_find2(args, sp_mk(AK_ATTEMPT.off, AK_ATTEMPT.len), sp_mk(AK_ATTEMPT_S.off, AK_ATTEMPT_S.len)), M_TMP1, 128);
    if (n > 0) { al = n; }
  }
  let cancelled = em_oauth::cancel_oauth(M_TMP1, al);
  if (cancelled) {
    emit_oauth_status(sp_mk(S_ST_CANC.off, S_ST_CANC.len), 0, 0, 0);
    m_ap_cd(M_JSON_RESP, R_OA_CANC_T.off, R_OA_CANC_T.len);
    send_ok_raw(M_JSON_RESP, R_OA_CANC_T.len);
  } else {
    m_ap_cd(M_JSON_RESP, R_OA_CANC_F.off, R_OA_CANC_F.len);
    send_ok_raw(M_JSON_RESP, R_OA_CANC_F.len);
  }
  return 0;
}

// ---------------- Wave 4: Multi-Account Email Outreach (Round-Robin / Sticky / Quota / Circuit Breaker) ----------------

func extract_flat_json_i64(j_sp, k_sp, def_v) {
  let joff = sp_off(j_sp); let jlen = sp_len(j_sp);
  let koff = sp_off(k_sp); let klen = sp_len(k_sp);
  let i = 0;
  while (i + klen + 3 < jlen) {
    if (mem[joff + i] == 34 && m_eq_cd(joff + i + 1, klen, koff, klen) && mem[joff + i + 1 + klen] == 34) {
      let k = i + 2 + klen;
      while (k < jlen && (mem[joff + k] == 32 || mem[joff + k] == 58)) { k += 1; }
      if (k < jlen && mem[joff + k] >= 48 && mem[joff + k] <= 57) {
        let v = 0;
        while (k < jlen && mem[joff + k] >= 48 && mem[joff + k] <= 57) {
          v = v * 10 + (mem[joff + k] - 48);
          k += 1;
        }
        return v;
      }
    }
    i += 1;
  }
  return def_v;
}

func outreach_emit_log(moff, mlen) {
  let dst = M_JSON_RESP + 300000;
  let p = m_ap_cd(dst, R_EV_OL1.off, R_EV_OL1.len);
  p = m_ap_jstr(p, moff, mlen);
  p = m_ap_cd(p, R_EV_OA_END.off, R_EV_OA_END.len);
  write_stdout(dst, p - dst);
  return 0;
}

func outreach_emit_prog(pct, moff, mlen) {
  let dst = M_JSON_RESP + 300000;
  let p = m_ap_cd(dst, R_EV_OP1.off, R_EV_OP1.len);
  p = m_ap_i(p, pct);
  p = m_ap_cd(p, R_EV_OP2.off, R_EV_OP2.len);
  p = m_ap_jstr(p, moff, mlen);
  p = m_ap_cd(p, R_EV_OA_END.off, R_EV_OA_END.len);
  write_stdout(dst, p - dst);
  return 0;
}

func outreach_emit_complete(sent, moff, mlen) {
  let dst = M_JSON_RESP + 300000;
  let p = m_ap_cd(dst, R_EV_OC1.off, R_EV_OC1.len);
  p = m_ap_i(p, sent);
  p = m_ap_cd(p, R_EV_OC2.off, R_EV_OC2.len);
  p = m_ap_jstr(p, moff, mlen);
  p = m_ap_cd(p, R_EV_OA_END.off, R_EV_OA_END.len);
  write_stdout(dst, p - dst);
  return 0;
}

// Interpolates {{name}}, {{company}}, {{email}}, {{phone}} from src_off/src_len into dst_off/dst_cap.
func interp_outreach(src_off, src_len, dst_off, dst_cap) {
  let i = 0; let op = 0;
  while (i < src_len && op < dst_cap) {
    if (mem[src_off + i] == 123 && i + 7 < src_len && mem[src_off + i + 1] == 123) {
      let rem = src_len - i;
      if (rem >= V_PH_NAME.len && m_eq_cd(src_off + i, V_PH_NAME.len, V_PH_NAME.off, V_PH_NAME.len)) {
        let sp = st[OR_LEAD_NAME_SP]; let l = sp_len(sp);
        if (op + l <= dst_cap) { m_cpy(dst_off + op, sp_off(sp), l); op += l; }
        i += V_PH_NAME.len; continue;
      }
      if (rem >= V_PH_COMP.len && m_eq_cd(src_off + i, V_PH_COMP.len, V_PH_COMP.off, V_PH_COMP.len)) {
        let sp = st[OR_LEAD_COMP_SP]; let l = sp_len(sp);
        if (op + l <= dst_cap) { m_cpy(dst_off + op, sp_off(sp), l); op += l; }
        i += V_PH_COMP.len; continue;
      }
      if (rem >= V_PH_EMAIL.len && m_eq_cd(src_off + i, V_PH_EMAIL.len, V_PH_EMAIL.off, V_PH_EMAIL.len)) {
        let sp = st[OR_LEAD_EMAIL_SP]; let l = sp_len(sp);
        if (op + l <= dst_cap) { m_cpy(dst_off + op, sp_off(sp), l); op += l; }
        i += V_PH_EMAIL.len; continue;
      }
      if (rem >= V_PH_PHONE.len && m_eq_cd(src_off + i, V_PH_PHONE.len, V_PH_PHONE.off, V_PH_PHONE.len)) {
        let sp = st[OR_LEAD_PHONE_SP]; let l = sp_len(sp);
        if (op + l <= dst_cap) { m_cpy(dst_off + op, sp_off(sp), l); op += l; }
        i += V_PH_PHONE.len; continue;
      }
    }
    mem[dst_off + op] = mem[src_off + i];
    op += 1; i += 1;
  }
  return op;
}

func extract_flat_json_str(j_sp, k_sp, dst_sp) {
  let joff = sp_off(j_sp); let jlen = sp_len(j_sp);
  let koff = sp_off(k_sp); let klen = sp_len(k_sp);
  let doff = sp_off(dst_sp); let dcap = sp_len(dst_sp);
  let i = 0;
  while (i + klen + 3 < jlen) {
    if (mem[joff + i] == 34 && m_eq_cd(joff + i + 1, klen, koff, klen) && mem[joff + i + 1 + klen] == 34) {
      let k = i + 2 + klen;
      while (k < jlen && (mem[joff + k] == 32 || mem[joff + k] == 9 || mem[joff + k] == 58)) { k += 1; }
      if (k < jlen && mem[joff + k] == 34) {
        k += 1;
        let op = 0;
        while (k < jlen && mem[joff + k] != 34) {
          let c = mem[joff + k];
          if (c == 92 && k + 1 < jlen) { k += 1; c = mem[joff + k]; }
          if (op < dcap) { mem[doff + op] = c; op += 1; }
          k += 1;
        }
        return op;
      }
      return -1; // key found but value is null / non-string
    }
    i += 1;
  }
  return -1;
}

func parse_hhmm_mins(off, len) {
  if (len != 5 || mem[off + 2] != 58) { return -1; }
  let h0 = mem[off + 0] - 48; let h1 = mem[off + 1] - 48;
  let m0 = mem[off + 3] - 48; let m1 = mem[off + 4] - 48;
  if (h0 < 0 || h0 > 9 || h1 < 0 || h1 > 9 || m0 < 0 || m0 > 9 || m1 < 0 || m1 > 9) { return -1; }
  let hh = h0 * 10 + h1;
  let mm = m0 * 10 + m1;
  if (hh > 23 || mm > 59) { return -1; }
  return hh * 60 + mm;
}

func cmp_mem_lex(a_sp, b_sp) {
  let ao = sp_off(a_sp); let al = sp_len(a_sp);
  let bo = sp_off(b_sp); let bl = sp_len(b_sp);
  let n = al < bl ? al : bl;
  let i = 0;
  while (i < n) {
    let ca = mem[ao + i];
    let cb = mem[bo + i];
    if (ca != cb) { return ca < cb ? -1 : 1; }
    i += 1;
  }
  if (al == bl) { return 0; }
  return al < bl ? -1 : 1;
}

// Checks if candidate account `acc_id` is enabled, unpaused, healthy (circuit closed or cooldown expired),
// outside quiet hours ("HH:MM" localtime with fallback to legacy integer UTC hours) & within daily caps.
func is_outreach_acc_eligible(acc_id, is_cold, day_sp, utc_hour) {
  let day_off = sp_off(day_sp); let day_len = sp_len(day_sp);
  if (em_db::load_account_cfg(acc_id) < 0) { return 0; }
  if (st[CFG_ENABLED] == 0 || st[CFG_PAUSED] != 0) { return 0; }

  // Fetch SQLite clock: M_TMP1 = UTC ISO now (~24B), M_TMP1+64 = localtime "HH:MM" (5B)
  let clk = em_db::get_now_clock(M_TMP1, M_TMP1 + 64);
  let now_iso_l = sp_off(clk);
  let now_hm_l = sp_len(clk);

  // 1. Check circuit breaker in health_json with cooldown_until auto-recovery
  let hsp = st[CFG_HEALTH_SP];
  let cb_open = 0;
  let csl = extract_flat_json_str(hsp, sp_mk(V_CB_ST1.off, V_CB_ST1.len), sp_mk(M_TMP1 + 96, 16));
  if (csl < 0) { csl = extract_flat_json_str(hsp, sp_mk(V_CB_ST2.off, V_CB_ST2.len), sp_mk(M_TMP1 + 96, 16)); }
  if (csl > 0 && m_eq_ci_cd(M_TMP1 + 96, csl, V_OPEN.off, V_OPEN.len)) { cb_open = 1; }
  else if (mem_contains_cd(sp_off(hsp), sp_len(hsp), V_CB_OPEN1.off, V_CB_OPEN1.len) || mem_contains_cd(sp_off(hsp), sp_len(hsp), V_CB_OPEN2.off, V_CB_OPEN2.len) || mem_contains_cd(sp_off(hsp), sp_len(hsp), V_CB_OPEN3.off, V_CB_OPEN3.len)) {
    cb_open = 1;
  }
  if (cb_open == 1) {
    let cdl = extract_flat_json_str(hsp, sp_mk(V_CD1.off, V_CD1.len), sp_mk(M_TMP1 + 128, 48));
    if (cdl < 0) { cdl = extract_flat_json_str(hsp, sp_mk(V_CD2.off, V_CD2.len), sp_mk(M_TMP1 + 128, 48)); }
    // If cooldown_until is null/missing/unparseable OR still in the future -> stay blocked!
    // If cooldown_until <= now_utc_iso -> expired cooldown -> AUTO-RECOVER!
    if (cdl < 10 || now_iso_l < 10) { return 0; }
    if (cmp_mem_lex(sp_mk(M_TMP1 + 128, cdl), sp_mk(M_TMP1, now_iso_l)) > 0) { return 0; }
  }

  // 2. Parse rate_policy_json
  let rsp = st[CFG_RATE_SP];
  let dlim = extract_flat_json_i64(rsp, sp_mk(V_DLIM1.off, V_DLIM1.len), 0);
  if (dlim <= 0) { dlim = extract_flat_json_i64(rsp, sp_mk(V_DLIM2.off, V_DLIM2.len), 0); }
  let clim = extract_flat_json_i64(rsp, sp_mk(V_CLIM1.off, V_CLIM1.len), 0);
  if (clim <= 0) { clim = extract_flat_json_i64(rsp, sp_mk(V_CLIM2.off, V_CLIM2.len), 0); }

  // 2a. Prefer "HH:MM" localtime quietHoursStart/quietHoursEnd (or snake_case), synced with daemon_w4.wl & campaign_sched.rul
  let qsl = extract_flat_json_str(rsp, sp_mk(V_QHS1.off, V_QHS1.len), sp_mk(M_TMP1 + 192, 16));
  if (qsl < 0) { qsl = extract_flat_json_str(rsp, sp_mk(V_QHS2.off, V_QHS2.len), sp_mk(M_TMP1 + 192, 16)); }
  let qel = extract_flat_json_str(rsp, sp_mk(V_QHE1.off, V_QHE1.len), sp_mk(M_TMP1 + 208, 16));
  if (qel < 0) { qel = extract_flat_json_str(rsp, sp_mk(V_QHE2.off, V_QHE2.len), sp_mk(M_TMP1 + 208, 16)); }
  let qs_m = parse_hhmm_mins(M_TMP1 + 192, qsl);
  let qe_m = parse_hhmm_mins(M_TMP1 + 208, qel);
  if (qs_m >= 0 && qe_m >= 0 && qs_m != qe_m) {
    let now_m = parse_hhmm_mins(M_TMP1 + 64, now_hm_l);
    if (now_m >= 0) {
      if (qs_m < qe_m) {
        if (now_m >= qs_m && (now_m < qe_m || (qe_m == 1439 && now_m == 1439))) { return 0; }
      } else {
        if (now_m >= qs_m || now_m < qe_m) { return 0; }
      }
    }
  } else {
    // 2b. Legacy integer quiet_start_hour / quiet_end_hour (UTC) fallback
    let qst = extract_flat_json_i64(rsp, sp_mk(V_QH_ST.off, V_QH_ST.len), -1);
    let qen = extract_flat_json_i64(rsp, sp_mk(V_QH_EN.off, V_QH_EN.len), -1);
    if (qst >= 0 && qen >= 0 && qst != qen) {
      if (qst < qen) {
        if (utc_hour >= qst && utc_hour < qen) { return 0; }
      } else {
        if (utc_hour >= qst || utc_hour < qen) { return 0; }
      }
    }
  }

  if (dlim > 0 || (is_cold && clim > 0)) {
    em_db::get_daily_counters(acc_id, day_off, day_len);
    if (dlim > 0 && st[OR_DAY_OUT] >= dlim) { return 0; }
    if (is_cold && clim > 0 && st[OR_DAY_COLD] >= clim) { return 0; }
  }
  return 1;
}

// Sends one outreach email using already-loaded CFG_* account config.
// Returns 0 on success, negative SMTP/OAuth error on failure (sets smtp::last_reply_code() & redacted M_ERR).
func send_one_outreach_email(acc_id, to_sp, subj_sp, body_sp) {
  let auth_prov = detect_oauth_prov(st[CFG_AUTH_TYPE_SP]);
  let pxy_len = resolve_account_proxy(acc_id, st[CFG_PROXY_SP]);
  let pass_len = load_account_auth_secret(acc_id, auth_prov, pxy_len);
  if (pass_len < 0) {
    m_ap_cd(M_ERR, R_OA_EXPIRED_VI.off, R_OA_EXPIRED_VI.len);
    st[ST_ERR_LEN] = R_OA_EXPIRED_VI.len;
    zero_all_secrets();
    return pass_len;
  }

  let h_sp = st[CFG_HOST_SP];
  let u_sp = st[CFG_USER_SP];
  let fe_sp = st[CFG_FROM_EMAIL_SP];
  let fn_sp = st[CFG_FROM_NAME_SP];
  if (sp_len(u_sp) <= 0) { u_sp = fe_sp; }
  build_redact_needles(sp_off(u_sp), sp_len(u_sp), M_PASS, pass_len);

  smtp::reset();
  smtp_copy_cfg(0, sp_off(h_sp), sp_len(h_sp));
  smtp_copy_cfg(512, sp_off(u_sp), sp_len(u_sp));
  smtp_copy_cfg(24000, M_PASS, pass_len);
  smtp_copy_cfg(1536, sp_off(fe_sp), sp_len(fe_sp));
  smtp_copy_cfg(2048, sp_off(to_sp), sp_len(to_sp));
  let ca_l = st[ST_CA_LEN];
  if (ca_l > 0) { smtp_copy_cfg(2560, M_CA_FILE, ca_l); smtp::set_ca_file(2560, ca_l); }
  smtp_copy_cfg(6656, sp_off(subj_sp), sp_len(subj_sp));
  if (sp_len(fn_sp) > 0) {
    smtp_copy_cfg(11000, sp_off(fn_sp), sp_len(fn_sp));
    smtp::set_from_name(11000, sp_len(fn_sp));
  }

  let blen = sp_len(body_sp);
  let boff = sp_off(body_sp);
  let cur_b = region_len(smtp_body);
  if (cur_b < blen) { region_grow(smtp_body, blen - cur_b); }
  let i = 0; while (i < blen) { smtp_body[i] = mem[boff + i]; i += 1; }

  smtp::set_server(0, sp_len(h_sp), st[CFG_SMTP_PORT], st[CFG_SMTP_SEC]);
  smtp::set_timeout(15000);
  if (auth_prov > 0) { smtp::set_auth_mode(4); }
  else { smtp::set_auth_mode((sp_len(u_sp) == 0 && pass_len == 0) ? 3 : 0); }
  smtp::set_auth(512, sp_len(u_sp), 24000, pass_len);
  smtp::set_envelope(1536, sp_len(fe_sp), 2048, sp_len(to_sp));
  smtp::set_message(6656, sp_len(subj_sp), blen, 1);

  if (pxy_len > 0) {
    let pfd = em_imap::dial_tcp(h_sp, st[CFG_SMTP_PORT], sp_mk(M_PROXY, pxy_len));
    if (pfd < 0) {
      zero_all_secrets();
      m_ap_cd(M_ERR, M_SMTP_CONN.off, M_SMTP_CONN.len);
      st[ST_ERR_LEN] = M_SMTP_CONN.len;
      return -4;
    }
    smtp::set_external_fd(pfd);
  }

  let rc = smtp::send();
  let rx_l = smtp_meta[8];
  if (rc == 0) {
    zero_all_secrets();
    return 0;
  }
  let ep = 0;
  if (rc == -11) { ep = m_ap_cd(M_ERR, M_SMTP_AUTH.off, M_SMTP_AUTH.len) - M_ERR; }
  else if (rc == -9 || rc == -10 || rc == -8) { ep = m_ap_cd(M_ERR, M_SMTP_TLS.off, M_SMTP_TLS.len) - M_ERR; }
  else if (rc == -6) { ep = m_ap_cd(M_ERR, M_SMTP_TO.off, M_SMTP_TO.len) - M_ERR; }
  else if (rc == -3 || rc == -4) { ep = m_ap_cd(M_ERR, M_SMTP_CONN.off, M_SMTP_CONN.len) - M_ERR; }
  else { ep = m_ap_cd(M_ERR, M_SMTP_ERR.off, M_SMTP_ERR.len) - M_ERR; }
  if (rx_l > 0) {
    mem[M_ERR + ep] = 58; mem[M_ERR + ep + 1] = 32; ep += 2;
    let cp_l = rx_l < 512 ? rx_l : 512;
    i = 0; while (i < cp_l) { mem[M_ERR + ep + i] = smtp_rx[i]; i += 1; }
    ep += cp_l;
  }
  ep = redact_err_buf(ep);
  st[ST_ERR_LEN] = ep;
  zero_all_secrets();
  return rc;
}

func handle_send_email_outreach(args) {
  let tpl_id = j_get_i64(j_find2(args, sp_mk(AK_TPL_ID.off, AK_TPL_ID.len), sp_mk(AK_TPL_ID_S.off, AK_TPL_ID_S.len)), 0);
  if (tpl_id <= 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }

  // Resolve candidate accounts: accountIds[] OR legacy single smtpId
  let acc_cnt = 0;
  let aids_idx = j_find2(args, sp_mk(AK_ACC_IDS.off, AK_ACC_IDS.len), sp_mk(AK_ACC_IDS_S.off, AK_ACC_IDS_S.len));
  if (aids_idx >= 0 && json::node_kind(aids_idx) == J_ARRAY) {
    let n = json::node_size(aids_idx);
    let i = 0;
    while (i < n && acc_cnt < 32) {
      let elem = json::arr_get(aids_idx, i);
      let raw_id = j_get_i64(elem, 0);
      if (raw_id > 0) {
        let resolved = em_db::resolve_email_account_id(raw_id);
        if (resolved > 0) {
          // Deduplicate
          let dup = 0; let j = 0;
          while (j < acc_cnt) { if (st[OR_ACC_IDS + j] == resolved) { dup = 1; break; } j += 1; }
          if (!dup) {
            st[OR_ACC_IDS + acc_cnt] = resolved;
            st[OR_ACC_BAD + acc_cnt] = 0;
            st[OR_ACC_CB + acc_cnt] = 0;
            acc_cnt += 1;
          }
        }
      }
      i += 1;
    }
  }
  if (acc_cnt == 0) {
    let sid = j_get_i64(j_find2(args, sp_mk(AK_SMTP_ID.off, AK_SMTP_ID.len), sp_mk(AK_SMTP_ID_S.off, AK_SMTP_ID_S.len)), 0);
    if (sid > 0) {
      let resolved = em_db::resolve_email_account_id(sid);
      if (resolved > 0) {
        st[OR_ACC_IDS] = resolved;
        st[OR_ACC_BAD] = 0;
        st[OR_ACC_CB] = 0;
        acc_cnt = 1;
      }
    }
  }
  if (acc_cnt == 0) { send_err_cd(-104, M_ERR_NOT_FOUND.off, M_ERR_NOT_FOUND.len); return 0; }
  st[OR_ACC_CNT] = acc_cnt;

  // Strategy: "sticky" -> 1, default "round_robin" -> 0
  let strat = 0;
  let sl = j_get_str(j_find(args, AK_STRAT.off, AK_STRAT.len), M_TMP1, 32);
  if (sl > 0 && m_eq_ci_cd(M_TMP1, sl, V_STICKY.off, V_STICKY.len)) { strat = 1; }
  st[OR_STRATEGY] = strat;

  // Lead IDs
  let lids_idx = j_find2(args, sp_mk(AK_LEAD_IDS.off, AK_LEAD_IDS.len), sp_mk(AK_LEAD_IDS_S.off, AK_LEAD_IDS_S.len));
  if (lids_idx < 0 || json::node_kind(lids_idx) != J_ARRAY) {
    send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0;
  }
  let lcnt = json::node_size(lids_idx);
  if (lcnt > 512) { lcnt = 512; }
  let i = 0;
  while (i < lcnt) {
    st[OR_LEAD_IDS + i] = j_get_i64(json::arr_get(lids_idx, i), 0);
    i += 1;
  }
  st[OR_LEAD_CNT] = lcnt;
  st[OR_RR_CURSOR] = 0;

  if (em_db::load_email_template(tpl_id) < 0) {
    send_err_cd(-104, M_ERR_NOT_FOUND.off, M_ERR_NOT_FOUND.len); return 0;
  }

  let total_sent = 0;
  let total_failed = 0;
  let total_skipped = 0;
  let stopped_safe = 0;

  let li = 0;
  while (li < lcnt) {
    let lead_id = st[OR_LEAD_IDS + li];
    let now_s = c_time(0);
    let iso_l = em_oauth::format_epoch_iso(now_s, M_OUTREACH + 7168); // YYYY-MM-DDTHH:MM:SSZ (day_utc = first 10 bytes!)
    let day_sp = sp_mk(M_OUTREACH + 7168, 10);
    let iso_sp = sp_mk(M_OUTREACH + 7168, iso_l);
    st[OR_ISO_SP] = iso_sp;
    let utc_hour = (now_s / 3600) % 24;

    if (lead_id <= 0 || em_db::load_lead_row(lead_id) < 0) {
      total_skipped += 1;
      li += 1;
      continue;
    }

    let em_sp = st[OR_LEAD_EMAIL_SP];
    if (!valid_email(sp_off(em_sp), sp_len(em_sp))) {
      m_ap_cd(M_TMP2, R_OR_NO_EMAIL.off, R_OR_NO_EMAIL.len);
      let pk_skip = (tpl_id & 0xFFFFFF) | ((st[OR_ACC_IDS] & 0xFFFFFF) << 24) | (2 << 48);
      em_db::record_outreach_result(lead_id, pk_skip, sp_mk(M_TMP2, R_OR_NO_EMAIL.len), 0);
      m_ap_cd(M_TMP2, R_OR_SKIP_LOG.off, R_OR_SKIP_LOG.len);
      outreach_emit_log(M_TMP2, R_OR_SKIP_LOG.len);
      total_skipped += 1;
      li += 1;
      continue;
    }

    // Interpolate subject (M_OUTREACH + 8192, cap 4096) & body (M_MIME_TEXT + 210000, cap 250000)
    let isub_l = interp_outreach(sp_off(st[OR_TPL_SUBJ_SP]), sp_len(st[OR_TPL_SUBJ_SP]), M_OUTREACH + 8192, 4096);
    let ibod_l = interp_outreach(sp_off(st[OR_TPL_CONT_SP]), sp_len(st[OR_TPL_CONT_SP]), M_MIME_TEXT + 210000, 250000);
    let sub_sp = sp_mk(M_OUTREACH + 8192, isub_l);
    let bod_sp = sp_mk(M_MIME_TEXT + 210000, ibod_l);

    // Sticky preference lookup (only if strategy == sticky)
    let sticky_acc = strat == 1 ? em_db::find_sticky_account_for_lead(lead_id) : 0;

    // Attempt delivery with automatic Circuit Breaker failover across healthy accounts!
    let delivered = 0;
    let attempts = 0;
    let no_acc = 0;
    while (!delivered && attempts < acc_cnt) {
      let chosen_idx = -1;
      // 1. Try sticky account on first attempt if in candidate pool & eligible
      if (attempts == 0 && sticky_acc > 0) {
        let j = 0;
        while (j < acc_cnt) {
          if (st[OR_ACC_IDS + j] == sticky_acc && st[OR_ACC_BAD + j] == 0) {
            let is_cold = em_db::has_prior_conv_for_lead(sticky_acc, lead_id) ? 0 : 1;
            if (is_outreach_acc_eligible(sticky_acc, is_cold, day_sp, utc_hour)) {
              chosen_idx = j;
            }
            break;
          }
          j += 1;
        }
      }
      // 2. Round-robin scan across remaining healthy accounts
      if (chosen_idx < 0) {
        let off = 0;
        while (off < acc_cnt) {
          let j = (st[OR_RR_CURSOR] + off) % acc_cnt;
          if (st[OR_ACC_BAD + j] == 0) {
            let cand_id = st[OR_ACC_IDS + j];
            let is_cold = em_db::has_prior_conv_for_lead(cand_id, lead_id) ? 0 : 1;
            if (is_outreach_acc_eligible(cand_id, is_cold, day_sp, utc_hour)) {
              chosen_idx = j;
              st[OR_RR_CURSOR] = (j + 1) % acc_cnt;
              break;
            } else {
              st[OR_ACC_BAD + j] = 1;
            }
          }
          off += 1;
        }
      }

      if (chosen_idx < 0) {
        no_acc = 1;
        break;
      }

      let acc_id = st[OR_ACC_IDS + chosen_idx];
      let is_cold = em_db::has_prior_conv_for_lead(acc_id, lead_id) ? 0 : 1;
      // load_account_cfg was already called by is_outreach_acc_eligible, reload to be 100% sure
      em_db::load_account_cfg(acc_id);
      let leg_smtp = st[CFG_LEGACY_SMTP_ID] > 0 ? st[CFG_LEGACY_SMTP_ID] : acc_id;

      let src = send_one_outreach_email(acc_id, em_sp, sub_sp, bod_sp);
      let rep_code = smtp::last_reply_code();
      if (src == 0) {
        em_db::bump_daily_counters(acc_id, day_sp, 1 | ((is_cold ? 1 : 0) << 1), iso_sp);
        let lp = m_ap_cd(M_TMP2, R_OR_SENT_LOG.off, R_OR_SENT_LOG.len);
        lp = m_cpy(lp, sp_off(em_sp), sp_len(em_sp));
        let pk_ok = (tpl_id & 0xFFFFFF) | ((leg_smtp & 0xFFFFFF) << 24) | (1 << 48);
        em_db::record_outreach_result(lead_id, pk_ok, 0, sp_mk(M_TMP2, lp - M_TMP2));
        em_db::clear_circuit_breaker(acc_id);
        outreach_emit_log(M_TMP2, lp - M_TMP2);
        total_sent += 1;
        delivered = 1;
      } else {
        em_db::bump_daily_counters(acc_id, day_sp, (is_cold ? 1 : 0) << 1, iso_sp);
        let is_cb = (src == -11 || src == -201 || rep_code == 535 || rep_code == 421 || rep_code == 450 || rep_code == 451 || rep_code == 454) ? 1 : 0;
        if (is_cb) {
          st[OR_ACC_BAD + chosen_idx] = 1;
          st[OR_ACC_CB + chosen_idx] = 1;
          if (src != -201) {
            let is_auth = (src == -11 || rep_code == 535) ? 1 : 0;
            let rc_o = is_auth ? R_CB_AUTH_CODE.off : R_CB_RATE_CODE.off;
            let rc_l = is_auth ? R_CB_AUTH_CODE.len : R_CB_RATE_CODE.len;
            let vi_o = is_auth ? R_CB_AUTH_VI.off : R_CB_RATE_VI.off;
            let vi_l = is_auth ? R_CB_AUTH_VI.len : R_CB_RATE_VI.len;
            m_ap_cd(M_TMP2, rc_o, rc_l);
            m_ap_cd(M_TMP2 + 64, vi_o, vi_l);
            let rc_sp = sp_mk(M_TMP2, rc_l);
            let vi_sp = sp_mk(M_TMP2 + 64, vi_l);
            em_db::open_circuit_breaker(acc_id, rc_sp, vi_sp, rep_code);
            emit_cb_event(acc_id, rc_sp, vi_sp, rep_code);
          }
          // Failover: continue loop to retry this same lead on another healthy account!
          attempts += 1;
          continue;
        }
        // Non-CB failure: record FAILED and move to next lead
        let lp = m_ap_cd(M_TMP2, R_OR_FAIL_LOG.off, R_OR_FAIL_LOG.len);
        lp = m_cpy(lp, sp_off(em_sp), sp_len(em_sp));
        let pk_fl = (tpl_id & 0xFFFFFF) | ((leg_smtp & 0xFFFFFF) << 24);
        em_db::record_outreach_result(lead_id, pk_fl, sp_mk(M_ERR, st[ST_ERR_LEN]), sp_mk(M_TMP2, lp - M_TMP2));
        outreach_emit_log(M_TMP2, lp - M_TMP2);
        total_failed += 1;
        break;
      }
      attempts += 1;
    }

    if (!delivered && no_acc) {
      stopped_safe = 1;
      m_ap_cd(M_TMP2, R_OR_STOP_LOG.off, R_OR_STOP_LOG.len);
      outreach_emit_log(M_TMP2, R_OR_STOP_LOG.len);
      break;
    }
    let pct = lcnt > 0 ? (((li + 1) * 100) / lcnt) : 100;
    m_ap_cd(M_TMP2, R_OR_DONE_LOG.off, R_OR_DONE_LOG.len);
    outreach_emit_prog(pct, M_TMP2, R_OR_DONE_LOG.len);
    li += 1;
  }

  m_ap_cd(M_TMP2, R_OR_DONE_LOG.off, R_OR_DONE_LOG.len);
  outreach_emit_complete(total_sent, M_TMP2, R_OR_DONE_LOG.len);

  let p = m_ap_cd(M_JSON_RESP, R_OR_RES1.off, R_OR_RES1.len);
  p = m_ap_i(p, total_sent);
  p = m_ap_cd(p, R_OR_RES2.off, R_OR_RES2.len);
  p = m_ap_i(p, total_failed);
  p = m_ap_cd(p, R_OR_RES3.off, R_OR_RES3.len);
  p = m_ap_i(p, total_skipped);
  p = m_ap_cd(p, R_OR_RES4.off, R_OR_RES4.len);
  p = stopped_safe ? m_ap_cd(p, R_TRUE.off, R_TRUE.len) : m_ap_cd(p, R_FALSE.off, R_FALSE.len);
  p = m_ap_cd(p, R_OR_RES5.off, R_OR_RES5.len);
  let first_cb = 1;
  let j = 0;
  while (j < acc_cnt) {
    if (st[OR_ACC_CB + j] == 1) {
      if (!first_cb) { mem[p] = 44; p += 1; }
      first_cb = 0;
      p = m_ap_i(p, st[OR_ACC_IDS + j]);
    }
    j += 1;
  }
  mem[p] = 93; mem[p + 1] = 125; p += 2;
  send_ok_raw(M_JSON_RESP, p - M_JSON_RESP);
  return 0;
}

// ---------------- Public lifecycle & NDJSON dispatch ----------------

export func init() {
  json::init();
  smtp::init();
  em_mime::init();
  em_imap::init();
  em_oauth::init();
  em_db::init_and_migrate();
  em_db::recover_outbox();
  st[ST_LAST_IMAP_SCAN_MS] = -2000;
  st[ST_SYNC_RR_SLOT] = 0;
  return 0;
}

export func line_too_long() {
  st[ST_REQ_ID_LEN] = 0;
  send_err_cd(-100, M_ERR_LONG.off, M_ERR_LONG.len);
  return 0;
}

export func handle_line(off, len) {
  st[ST_NOW_MS] = sys_clock(1) / 1000000;
  st[ST_REQ_ID_LEN] = 0;
  // Ensure json.src holds line
  let cur_js = region_len(j_src);
  if (cur_js < len + 16) { region_grow(j_src, (len + 16) - cur_js); }
  let i = 0;
  while (i < len) { j_src[i] = mem[off + i]; i += 1; }
  let nc = json::parse(len);
  if (nc < 1 || json::node_kind(0) != J_OBJECT) {
    send_err_cd(-100, M_ERR_JSON.off, M_ERR_JSON.len);
    return 0;
  }

  // B1: Extract JSON id token properly (J_STRING inner slice must be wrapped in quotes; J_NUMBER raw; else null)
  let id_idx = j_find(0, K_ID.off, K_ID.len);
  if (id_idx >= 0) {
    let ikind = json::node_kind(id_idx);
    let ioff = json::node_off(id_idx);
    let ilen = json::node_len(id_idx);
    let idst = M_JSON_RESP + 250000;
    if (ikind == J_STRING && ilen >= 0 && ilen <= 126) {
      mem[idst] = 34;
      i = 0; while (i < ilen) { mem[idst + 1 + i] = j_src[ioff + i]; i += 1; }
      mem[idst + 1 + ilen] = 34;
      st[ST_REQ_ID_OFF] = idst;
      st[ST_REQ_ID_LEN] = ilen + 2;
    } else if (ikind == J_NUMBER && ilen > 0 && ilen <= 128) {
      i = 0; while (i < ilen) { mem[idst + i] = j_src[ioff + i]; i += 1; }
      st[ST_REQ_ID_OFF] = idst;
      st[ST_REQ_ID_LEN] = ilen;
    }
  }

  let op_idx = j_find(0, K_OP.off, K_OP.len);
  let op_l = j_get_str(op_idx, M_TMP1, 128);
  if (op_l <= 0) {
    send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len);
    return 0;
  }
  let args = j_find(0, K_ARGS.off, K_ARGS.len);
  if (args < 0) { args = j_find(0, K_PARAMS.off, K_PARAMS.len); }
  if (args >= 0 && json::node_kind(args) != J_OBJECT) { args = -1; }

  if (m_eq_cd(M_TMP1, op_l, OP_PING.off, OP_PING.len)) {
    m_ap_cd(M_JSON_RESP, R_PONG.off, R_PONG.len);
    send_ok_raw(M_JSON_RESP, R_PONG.len);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_INFO.off, OP_INFO.len)) {
    m_ap_cd(M_JSON_RESP, R_INFO.off, R_INFO.len);
    send_ok_raw(M_JSON_RESP, R_INFO.len);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_LIST.off, OP_EM_LIST.len)) {
    let inc = j_get_bool(j_find2(args, sp_mk(AK_INC_DIS.off, AK_INC_DIS.len), sp_mk(AK_INC_DIS_S.off, AK_INC_DIS_S.len)), 0);
    if (em_db::list_accounts(inc) < 0) { send_err_cd(-105, M_ERR_DB.off, M_ERR_DB.len); return 0; }
    send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_SAVE.off, OP_EM_SAVE.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_email_save(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_DEL.off, OP_EM_DEL.len)) {
    let did = j_get_i64(j_find(args, K_ID.off, K_ID.len), 0);
    if (did <= 0) { did = j_get_i64(j_find2(args, sp_mk(AK_CAID.off, AK_CAID.len), sp_mk(AK_CAID_S.off, AK_CAID_S.len)), 0); }
    if (did <= 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    let sl = find_imap_slot(did);
    if (sl >= 0) { em_imap::slot_logout(sl); st[slot_base(sl)] = 0; }
    if (em_db::delete_account(did) < 0) { send_err_cd(-104, M_ERR_NOT_FOUND.off, M_ERR_NOT_FOUND.len); return 0; }
    send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_TEST.off, OP_EM_TEST.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_email_test(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_SYNC.off, OP_EM_SYNC.len)) {
    handle_email_sync_now(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_OA_START.off, OP_EM_OA_START.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_email_start_oauth(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_EM_OA_CANCEL.off, OP_EM_OA_CANCEL.len)) {
    handle_email_cancel_oauth(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_OUTR_EMAIL.off, OP_OUTR_EMAIL.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_send_email_outreach(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_START_DIRECT.off, OP_START_DIRECT.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_start_direct(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_SEND_MSG.off, OP_SEND_MSG.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_send_message(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_SEND_BATCH.off, OP_SEND_BATCH.len)) {
    if (args < 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    handle_send_batch(args);
    return 0;
  }
  if (m_eq_cd(M_TMP1, op_l, OP_DL_ATT.off, OP_DL_ATT.len)) {
    let aid = j_get_i64(j_find2(args, sp_mk(AK_ATT_ID.off, AK_ATT_ID.len), sp_mk(AK_ATT_ID_S.off, AK_ATT_ID_S.len)), 0);
    if (aid <= 0) { aid = j_get_i64(j_find(args, K_ID.off, K_ID.len), 0); }
    if (aid <= 0) { send_err_cd(-100, M_ERR_ARGS.off, M_ERR_ARGS.len); return 0; }
    if (em_db::op_download_attachment_db(aid) < 0) { send_err_cd(-104, M_ERR_NOT_FOUND.off, M_ERR_NOT_FOUND.len); return 0; }
    send_ok_raw(M_JSON_RESP, st[ST_RESP_LEN]);
    return 0;
  }
  send_err_cd(-102, M_ERR_UNSUP.off, M_ERR_UNSUP.len);
  return 0;
}

// Fills struct pollfd array starting at aux[AUX_POLL+8..] for all active IMAP IDLE sockets + OAuth2 loopback listener.
// Entry 0 (aux[AUX_POLL..+8)) is stdin (fd 0). Returns total nfds (1..17).
export func poll_fill() {
  let nfds = 1;
  let s = 0;
  while (s < 15) {
    let b = slot_base(s);
    if (st[b + 0] == 1 && st[b + 6] == 2 && st[b + 2] >= 0) {
      let po = AUX_POLL + nfds * 8;
      aux_st32le(po, st[b + 2]);
      aux_st16le(po + 4, 1); // POLLIN
      aux_st16le(po + 6, 0);
      st[4900 + nfds] = s;
      nfds += 1;
    }
    s += 1;
  }
  if (st[OA_ACTIVE] == 1 && st[OA_LISTEN_FD] >= 0) {
    let po = AUX_POLL + nfds * 8;
    aux_st32le(po, st[OA_LISTEN_FD]);
    aux_st16le(po + 4, 1); // POLLIN
    aux_st16le(po + 6, 0);
    st[4900 + nfds] = -2; // sentinel for OAuth2 callback listener
    nfds += 1;
  }
  return nfds;
}

// Handles poll revents on IMAP sockets and OAuth2 loopback listener (indices 1..nfds-1).
export func poll_handle(nfds, now) {
  st[ST_NOW_MS] = now;
  let i = 1;
  while (i < nfds) {
    let rev = aux_ld16le(AUX_POLL + i * 8 + 6);
    if ((rev & 0x19) != 0) {
      let s = st[4900 + i];
      if (s == -2) {
        let cb = em_oauth::handle_callback();
        if (cb == 1) {
          let acc_id = em_db::upsert_oauth_account(st[OA_PROVIDER]);
          m_zero(MO_PROXY, 512);
          st[OA_PROXY_LEN] = 0;
          if (acc_id > 0 && em_oauth::store_current_tokens(acc_id) == 0) {
            emit_oauth_status(sp_mk(S_ST_SUCC.off, S_ST_SUCC.len), acc_id, sp_mk(MO_EMAIL, st[OA_EMAIL_LEN]), 0);
          } else {
            em_oauth::wipe_all();
            m_ap_cd(M_ERR, M_ERR_DB.off, M_ERR_DB.len);
            emit_oauth_status(sp_mk(S_ST_ERR.off, S_ST_ERR.len), 0, 0, sp_mk(M_ERR, M_ERR_DB.len));
          }
        } else if (cb < 0) {
          emit_oauth_status(sp_mk(S_ST_ERR.off, S_ST_ERR.len), 0, 0, sp_mk(M_ERR, st[ST_ERR_LEN]));
        }
      } else {
        let b = slot_base(s);
        let acc_id = st[b + 1];
        let chk = em_imap::slot_idle_check(s);
        if (chk == 1) {
          if (stdin_has_pending()) {
            // Defer actual fetches until stdin RPC is served; tick() will immediately resume!
            st[b + SS_STAGE] = 1;
            st[b + SS_FOLDER_IDX] = 0;
            st[b + SS_BF_MODE] = 0;
            st[b + SS_BF_LIMIT] = 0;
            st[b + SS_AUTO_BF] = 0;
            st[b + SS_LAST_UID] = 0;
          } else {
            step_account_sync(acc_id, now, IMAP_SYNC_BATCH, 1);
          }
        }
        else if (chk < 0) { st[b + 9] = now + 5000; st[b + 6] = 3; }
      }
    }
    i += 1;
  }
  return 0;
}

// Periodic non-blocking tick: OAuth2 listener timeout + outbox jobs + IMAP reconcile.
export func tick(now) {
  st[ST_NOW_MS] = now;
  let active = 0;

  // 0. OAuth2 loopback listener timeout check (180s)
  if (em_oauth::check_timeout(now) == 1) {
    emit_oauth_status(sp_mk(S_ST_TMO.off, S_ST_TMO.len), 0, 0, 0);
  }
  if (st[OA_ACTIVE] == 1) { active = 1; }

  // 1. Outbound SMTP outbox pump every 250ms
  if (now - st[ST_LAST_OB_MS] >= 250) {
    st[ST_LAST_OB_MS] = now;
    if (pump_outbox() > 0) { active = 1; }
  }

  // 2. Reconcile active IMAP account slots every 1500ms (pure DB/slot bookkeeping, zero network IO)
  if (now - st[ST_LAST_IMAP_SCAN_MS] >= 1500) {
    st[ST_LAST_IMAP_SCAN_MS] = now;
    let cnt = em_db::list_imap_accounts(ST_ACTIVE_ACCS);

    // Close any slot whose account is no longer active/unpaused
    let s = 0;
    while (s < 15) {
      let b = slot_base(s);
      if (st[b + 0] == 1) {
        let aid = st[b + 1];
        let keep = 0;
        let k = 0;
        while (k < cnt) { if (st[ST_ACTIVE_ACCS + k] == aid) { keep = 1; break; } k += 1; }
        if (!keep) {
          em_imap::slot_logout(s);
          st[b + 0] = 0;
        }
      }
      s += 1;
    }

    // Ensure every active IMAP account has a slot allocated
    let i = 0;
    while (i < cnt) {
      alloc_imap_slot(st[ST_ACTIVE_ACCS + i]);
      i += 1;
    }
  }

  // 3. Advance at most ONE IMAP slot by one small chunk (IMAP_SYNC_BATCH) per tick, yielding immediately on stdin!
  if (!stdin_has_pending()) {
    let rr = st[ST_SYNC_RR_SLOT];
    let step = 0;
    while (step < 15) {
      let s = (rr + step) % 15;
      if (slot_needs_sync(s, now)) {
        let aid = st[slot_base(s) + 1];
        st[ST_SYNC_RR_SLOT] = (s + 1) % 15;
        step_account_sync(aid, now, IMAP_SYNC_BATCH, 1);
        active = 1;
        break;
      }
      step += 1;
    }
  }

  // Return 2 if any slot still has pending IMAP sync work so em_main polls stdin with 0ms timeout & resumes immediately
  let cs = 0;
  while (cs < 15) {
    if (slot_needs_sync(cs, now)) { return 2; }
    cs += 1;
  }
  return active;
}

export func shutdown() {
  em_oauth::shutdown();
  let s = 0;
  while (s < 15) {
    let b = slot_base(s);
    if (st[b + 0] == 1) { em_imap::slot_logout(s); st[b + 0] = 0; }
    s += 1;
  }
  zero_all_secrets();
  em_db::db_close();
  return 0;
}
