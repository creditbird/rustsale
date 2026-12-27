module wa_domain_ops;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #385 M4a step (b): domain ops of the pure-Rul WhatsApp worker (replaces rustsale-engine's 5 WA ops).
//   ping, engine.info, campaigns.startWhatsappCampaign, conversationNetwork.{startWhatsappQr,cancelWhatsappQr,
//   whatsappQrImage,disconnectWhatsappAccount}.
// The QR login runs as a cooperative state machine driven by tick(): connect (TLS+WS+Noise_XX, registration payload) ->
// pair-device (QR events, rotating) -> pair-success (ADV verified + signed) -> 515 -> login reconnect -> persist.
// Region budget: 0 new regions (reuses the wa-rl stack: wam.* + base64 + tls + ws + sqlitx).
region mem "wam.mem" 0 u8 167772160 import;
region io "wam.io" 1 u8 67108864 import;
region aux "wam.aux" 2 u8 4096 import;
region b64_in "base64.in" 3 u8 67108864 import;
region b64_out "base64.out" 4 u8 67108864 import;
region tls_slots "tls.slots" 5 i64 256 import;
region tls_cipher "tls.cipher" 6 u8 1048576 import;
region tls_plain "tls.plain" 7 u8 1048576 import;
region tls_str "tls.str" 8 u8 8192 import;
region ws_rx "ws.rx" 9 u8 67108880 import;
region ws_tx "ws.tx" 10 u8 67108880 import;
region ws_pay "ws.payload" 11 u8 67108864 import;
region ws_meta "ws.meta" 12 i64 16 import;
region sql_h "sqlitx.handles" 13 i64 64 import;
region sql_s "sqlitx.sql" 14 u8 1048576 import;
region sql_b "sqlitx.buf" 15 u8 67108864 import;
region sql_n "sqlitx.null" 16 u8 16 import;
region pxy_buf "pxy.buf" 17 u8 32768 import;
region pxy_st "pxy.st" 18 i64 256 import;

import pxy::init(0) @pxy_buf,pxy_st;
import pxy::has_env_proxy(0) @pxy_buf,pxy_st;
import pxy::set_target(3) @pxy_buf,pxy_st;
import pxy::dial_env(1) @pxy_buf,pxy_st;

import wa_crypto::rand(4) @mem,io,aux;
import wa_crypto::x25519_pub(4) @mem,io,aux;
import wa_crypto::xeddsa_sign(4) @mem,io,aux;

import wa_ws::ws_init(2) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_set_endpoint(4) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_set_tls_options(4) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_connect(4) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta,pxy_buf,pxy_st;
import wa_ws::ws_send_node(1) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_poll_step(3) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_disconnect(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_set_big(3) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_tape_off(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_drop_take(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_drop_err(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_drop_len(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_get_fd(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_last_event(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;
import wa_ws::ws_last_stream_error(0) @mem,io,aux,b64_in,b64_out,tls_slots,tls_cipher,tls_plain,tls_str,ws_rx,ws_tx,ws_pay,ws_meta;

// linked tls.rul (outbound Media CDN client session, parallel to the wa_ws WSS session; scratch regions are call-local)
import tls::ctx_client_new(1) @tls_slots;
import tls::ctx_load_ca_file(3) @tls_slots,tls_str;
import tls::ctx_free(1) @tls_slots;
import tls::session_new(4) @tls_slots,tls_str;
import tls::feed_ciphertext(3) @tls_slots,tls_cipher;
import tls::drain_ciphertext(3) @tls_slots,tls_cipher;
import tls::handshake_step(1) @tls_slots;
import tls::write_plain(3) @tls_slots,tls_plain;
import tls::read_plain(3) @tls_slots,tls_plain;
import tls::shutdown(1) @tls_slots;
import tls::session_free(1) @tls_slots;

import wa_pair::pair_init(2) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_set_keys(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_set_ttls(2) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_set_app_version(3) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_build_reg_payload(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_build_login_payload(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_handle_pair_device(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_ack_len(0) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_poll_qr(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_handle_pair_success(4) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_cancel(0) @mem,io,aux,b64_in,b64_out;
import wa_pair::pair_zero_secrets(0) @mem,io,aux,b64_in,b64_out;

import wa_store::store_open(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_close(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_device_save(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_device_load(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_prekey_put(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_identity_put(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_identity_get(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_session_get(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_session_put(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_proto::pbw_init(4) @mem,io,aux;
import wa_proto::pbw_u(3) @mem,io,aux;
import wa_proto::pbw_bytes(4) @mem,io,aux;
import wa_proto::pbw_pos(1) @mem,io,aux;
import wa_crypto::sha256(4) @mem,io,aux;
import wa_crypto::sha512(4) @mem,io,aux;
import wa_crypto::hmac_sha256(4) @mem,io,aux;
import wa_crypto::hkdf(4) @mem,io,aux;
import wa_crypto::aes_cbc_encrypt(4) @mem,io,aux;
import wa_crypto::aes_cbc_decrypt(4) @mem,io,aux;
import wa_crypto::zlib_inflate(4) @mem,io,aux;
import wa_crypto::ensure(1) @mem,io,aux;
import wa_signal::sig_alice_init(4) @mem,io,aux;
import wa_signal::sig_encrypt(4) @mem,io,aux;
import wa_signal::sig_wa_pad(4) @mem,io,aux;
import wa_db_bridge::db_ob_peek(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_claim(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_complete(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_retry(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_fail(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_auth_invalid(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_cb_trip(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_recover(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ob_attempts(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_camp_start(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_camp_step(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_camp_recover(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_rx_set(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_av_pick(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_av_store(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_av_mark(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_ver(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_begin(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_prev(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_put(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_del(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_finish(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_apply(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_snap_clear(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ax_owner(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_session_del(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_prekey_get(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_prekey_del(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_sender_key_get(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_sender_key_put(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_app_state_key_put(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_store::store_app_state_key_get(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_signal::sig_init(2) @mem,io,aux;
import wa_signal::sig_parse_prekey(4) @mem,io,aux;
import wa_signal::sig_bob_init(4) @mem,io,aux;
import wa_signal::sig_decrypt(4) @mem,io,aux;
import wa_signal::sig_group_process_skdm(4) @mem,io,aux;
import wa_signal::sig_group_decrypt(4) @mem,io,aux;
import wa_signal::sig_group_create(4) @mem,io,aux;
import wa_signal::sig_group_encrypt(4) @mem,io,aux;
import wa_signal::sig_wa_unpad(4) @mem,io,aux;
import wa_signal::sig_last_sess_len(0) @mem,io,aux;
import wa_proto::pb_init(4) @mem,io,aux;
import wa_proto::pb_next(4) @mem,io,aux;
import wa_db_bridge::db_ingest_msg(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_ingest_receipt(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_hist_commit(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_hist_abort(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_hist_invalidate(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import sqlitx::exec(1) @sql_h,sql_s,sql_n;

import wa_db_bridge::emit_line(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_login_upsert(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_pick_account(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_logged_out(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_media_get(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_media_set(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_rr_load(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_close(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::db_disconnect_account(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::unlink_family(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::fs_exists(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import wa_db_bridge::fs_rename(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;

// ---- literals ----
data S_PING str "ping";
data S_INFO str "engine.info";
data S_OP_CAMP str "campaigns.startWhatsappCampaign";
data S_OP_START str "conversationNetwork.startWhatsappQr";
data S_OP_CANCEL str "conversationNetwork.cancelWhatsappQr";
data S_OP_IMG str "conversationNetwork.whatsappQrImage";
data S_OP_DISC str "conversationNetwork.disconnectWhatsappAccount";
data S_OP_REACT str "conversationNetwork.setReaction";
data K_ID str "id";
data K_OP str "op";
data K_ARGS str "args";
data K_ATT1 str "attempt_id";
data K_ATT2 str "attemptId";
data K_CAMP1 str "campaign_id";
data K_CAMP2 str "campaignId";
data K_QR1 str "qr_raw";
data K_QR2 str "qrRaw";
data K_QR3 str "qr_code";
data K_QR4 str "qrCode";
data K_ACC1 str "channel_account_id";
data K_ACC2 str "channelAccountId";


// RS #432: conversationNetwork.setReaction argument keys, reaction codes -> emoji (UTF-8) and reply fragments
data K_RX_MID1 str "messageId";
data K_RX_MID2 str "message_id";
data K_RX_R1 str "reaction";
data K_RX_R2 str "reactionIcon";
data K_RX_R3 str "reaction_icon";
data K_RX_R4 str "icon";
data K_RX_R5 str "emoji";
data K_RX_ACT str "active";
data K_RX_CM1 str "clientMutationId";
data K_RX_CM2 str "client_mutation_id";
data K_RX_TRUE str "true";
data K_RX_FALSE str "false";
data RC_HEART str "heart";
data RC_LIKE str "like";
data RC_HAHA str "haha";
data RC_WOW str "wow";
data RC_CRY str "cry";
data RC_ANGRY str "angry";
data RC_THANKS str "thanks";
data RE_HEART hex "e29da4efb88f";
data RE_LIKE hex "f09f918d";
data RE_HAHA hex "f09f9882";
data RE_WOW hex "f09f98ae";
data RE_CRY hex "f09f98a2";
data RE_ANGRY hex "f09f98a1";
data RE_THANKS hex "f09f998f";
data M_RX_BAD str "invalid arguments for conversationNetwork.setReaction";
data M_RX_NF str "message not found";
data M_RX_SYS str "message cannot be reacted to";
data M_RX_NOPM str "message has no provider message id yet";
data M_RX_GRP str "reactions in group chats are not supported";
data M_RX_FULL str "too many reactions waiting to be sent";
data M_RX_DB str "database error";
data R_RX_OK1 str ",\"ok\":{";
data R_RX_CM str "\"clientMutationId\":\"";
data R_RX_MID str "\",\"messageId\":";
data R_RX_RC str ",\"reaction\":\"";
data R_RX_ACT str "\",\"requestedActive\":";
data R_RX_ST str ",\"status\":\"succeeded\",\"reactions\":";
data R_RX_EMP str "[]";
data R_RX_END str "}}";

data R_ID0 str "{\"id\":";
data R_OK_NULL str ",\"ok\":null}";
data R_OK_PONG str ",\"ok\":\"pong\"}";
data R_OK_INFO str ",\"ok\":{\"name\":\"rsale-wa-worker\",\"version\":\"0.1.0\",\"protocol\":1}}";
data R_OK_QR str ",\"ok\":{\"qr_code\":";
data R_QR_END str ",\"format\":\"raw\"}}";
data R_ERR_CODE str ",\"err\":{\"code\":";
data R_ERR_MSG str ",\"message\":";
data R_ERR_END str "}}";
data R_ERR_DOM str ",\"err\":";
data R_END str "}";
data S_NULL str "null";

data M_INVALID str "invalid request";
data M_UNSUPPORTED str "unsupported op";
data M_LINE_LONG str "request line of 1048576 bytes or more";
data M_BAD_ID str "id must be a number, string or null (max 128 bytes)";
data M_BAD_ARGS str "invalid arguments for ";
data M_CAMP_NOSTART str "Campaign cannot be started (unknown, already finished, or no assigned account)";
data M_CAMP_DBERR str "Campaign database error";
data M_STORE_FAIL str "failed to create the temporary WhatsApp session store";
data M_DISC_FAIL str "failed to disconnect the WhatsApp account";
data M_NOT_READY str "worker data directory is not initialised";

data E_QR_HEAD str "{\"event\":\"whatsapp-qr-code\",\"data\":{\"attemptId\":";
data E_QR_RAW str ",\"qrRaw\":";
data E_QR_EXP str ",\"expiresInSec\":";
data E_QR_SEQ str ",\"sequence\":";
data E_OK_HEAD str "{\"event\":\"whatsapp-login-success\",\"data\":{\"attemptId\":";
data E_OK_ACC str ",\"accountId\":";
data E_OK_CHACC str ",\"channelAccountId\":";
data E_OK_KEY str ",\"accountKey\":";
data E_OK_PHONE str ",\"phoneNumber\":";
data E_OK_LID str ",\"lid\":";
data E_ERR_HEAD str "{\"event\":\"whatsapp-login-error\",\"data\":{\"attemptId\":";
data E_ERR_ERR str ",\"error\":";
data E_INV_P1 str "{\"event\":\"conversation-invalidated\",\"data\":{\"conversationId\":0,\"channelAccountId\":";
data E_INV_P2 str ",\"channel\":\"whatsapp\",\"reason\":\"account_status\"}}";

data T_EXPIRED str "QR code was not scanned in time";
data T_CONNECT str "connection to WhatsApp failed";
data T_PAIR str "pairing was rejected";
data T_QR_EXH str "all QR codes expired";
data T_CLOSED str "connection closed during pairing";
data T_STREAM str "WhatsApp từ chối kết nối (mã lỗi từ máy chủ). Nếu mã là 405 hoặc 501, hãy cập nhật RSale.";
data T_RELOGIN str "login after pairing failed";
data T_FINAL str "could not save the linked account";
data T_ENV str "WSS endpoint override is only allowed for a loopback host";
data T_KEYS str "could not generate device keys";
data T_WSERR str "WhatsApp connection error";
// RS #462: the person-facing reasons of a failed connect, one per stage (Vietnamese; the UI shows them as they are).
data T_DNS str "Không tìm thấy máy chủ WhatsApp (lỗi DNS). Kiểm tra mạng, DNS hoặc VPN rồi thử lại.";
data T_TCP str "Không kết nối được tới máy chủ WhatsApp. Kiểm tra mạng, VPN hoặc tường lửa rồi thử lại.";
data T_TLS str "Kết nối bảo mật (TLS) tới WhatsApp thất bại. Kiểm tra giờ hệ thống, chứng chỉ CA hoặc proxy/VPN.";
data T_HSK str "Bắt tay với máy chủ WhatsApp thất bại. Thử lại sau ít phút.";
data T_REJECT str "Máy chủ WhatsApp đóng kết nối ngay sau bắt tay, thường do phiên bản WhatsApp của RSale đã cũ. Hãy cập nhật RSale.";
data T_LOST str "Mất kết nối tới WhatsApp giữa chừng. Thử lại.";
data T_BADENV str "Cấu hình kết nối WhatsApp không hợp lệ.";
data ENV_REV str "RUSTSALE_WA_CLIENT_REV";
data T_NOJID str "pairing result has no phone number";

data S_TEMP str "temp_";
data S_SESSION str "session_";
data S_DBX str ".db";
data S_WA_ str "wa_";
data S_HOST str "web.whatsapp.com";
data S_443 str "443";
data S_CKPT str "PRAGMA wal_checkpoint(TRUNCATE);";
data S_LOCAL1 str "127.0.0.1";
data S_LOCAL2 str "localhost";
data S_LOCAL3 str "::1";
data ENV_HOST str "RUSTSALE_WA_WS_HOST";
data ENV_PORT str "RUSTSALE_WA_WS_PORT";
data ENV_CA str "RUSTSALE_WA_WS_CA";
data ENV_ROOT str "RUSTSALE_WA_WS_ROOT_KEY";
data ENV_INSEC str "RUSTSALE_WA_WS_INSECURE_LOOPBACK";
data ENV_TTL1 str "RUSTSALE_WA_QR_TTL_MS";
data ENV_ROT str "RUSTSALE_WA_QR_ROTATE_MS";
data ENV_HOST2 str "RUSTSALE_WA_EDGE_HOST";
data ENV_PORT2 str "RUSTSALE_WA_EDGE_PORT";
data ENV_CA2 str "RUSTSALE_WA_CA_CERT";
data ENV_ROOT2 str "RUSTSALE_WA_NOISE_ROOT_PUB";

include "prelude.wl";
include "wa_layout.wl";
include "wa_json.wl";
include "wa_tape.wl";
include "wa_sup.wl";
include "wa_msg.wl";
include "wa_outbox.wl";
include "wa_hist.wl";
include "wa_dlog.wl";
include "wa_avatar.wl";
include "wa_grp.wl";
include "wa_rev.wl";
include "wa_off.wl";
include "wa_astate.wl";
include "wa_astate_ks.wl";
include "wa_astate_sync.wl";
include "wa_media_dl.wl";
include "wa_retry.wl";

// ---- login state (L_LG) ----
// WhatsApp Web client revision announced to the server (tertiary of 2.3000.x). WhatsApp retires old revisions, so keep it close to
// the live web.whatsapp.com one (RS #462); RUSTSALE_WA_CLIENT_REV overrides it without a rebuild.
const WA_REV = 1060065557;
const LG_PHASE = 0x00431000;     // 0 idle, 1 connect pending, 2 await pair-device, 3 QR active, 4 await 515
const LG_ATTLEN = 0x00431008;
const LG_ATT = 0x00431010;       // attempt id (<= 128 B)
const LG_SEQ = 0x004310A0;
const LG_DEADLINE = 0x004310A8;  // monotonic ms
const LG_TMPLEN = 0x004310B0;
const LG_TTL1 = 0x004310B8;
const LG_TTL2 = 0x004310C0;
const K_NOISE = 0x00431400;
const K_ID_PRIV = 0x00431420;
const K_ADV = 0x00431440;
const K_SKP = 0x00431460;
const K_SKPUB = 0x00431480;
const K_SKSIG = 0x004314A0;      // 64 B
const K_IDPUB = 0x004314E0;
const K_CFG = 0x00431500;        // RegPayloadCfg 256 B
const K_END = 0x00431600;

const ERR_INVALID = -100;
const ERR_UNSUPPORTED = -104;
const ERR_LINE_LONG = -106;
const ERR_BAD_ID = -107;
const ERR_INTERNAL = -109;
const PH_IDLE = 0;
const PH_CONNECT = 1;
const PH_PAIRDEV = 2;
const PH_QR = 3;
const PH_515 = 4;
const LOGIN_TTL_MS = 180000;

func now_ms() { return sys_clock(1) / 1000000; }
func now_s() { return sys_clock(0) / 1000000000; }

// ======================= replies =======================
func rp_begin(io_, il) {
  let p = ap_cd(L_RPL, R_ID0.off, R_ID0.len);
  if (il > 0) { return ap_mem(p, io_, il); }
  return ap_cd(p, S_NULL.off, S_NULL.len);
}
func rp_send(p) { return wa_db_bridge::emit_line(L_RPL, p - L_RPL); }
func reply_lit(io_, il, d, dn) { return rp_send(ap_cd(rp_begin(io_, il), d, dn)); }
func reply_null(io_, il) { return reply_lit(io_, il, R_OK_NULL.off, R_OK_NULL.len); }
func reply_code(io_, il, code, msg) {
  let p = ap_cd(rp_begin(io_, il), R_ERR_CODE.off, R_ERR_CODE.len);
  p = ap_i(p, code);
  p = ap_cd(p, R_ERR_MSG.off, R_ERR_MSG.len);
  mem[p] = 34; p += 1;
  p = ap_cd(p, sp_off(msg), sp_len(msg));
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_ERR_END.off, R_ERR_END.len));
}
func reply_bad_args(io_, il, op_o, op_l) {
  let p = ap_cd(rp_begin(io_, il), R_ERR_CODE.off, R_ERR_CODE.len);
  p = ap_i(p, ERR_INVALID);
  p = ap_cd(p, R_ERR_MSG.off, R_ERR_MSG.len);
  mem[p] = 34; p += 1;
  p = ap_cd(p, M_BAD_ARGS.off, M_BAD_ARGS.len);
  p = ap_mem(p, op_o, op_l);
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_ERR_END.off, R_ERR_END.len));
}
func reply_domain(io_, il, d, dn) {
  let p = ap_cd(rp_begin(io_, il), R_ERR_DOM.off, R_ERR_DOM.len);
  mem[p] = 34; p += 1;
  p = ap_cd(p, d, dn);
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_END.off, R_END.len));
}

// Reply for an oversized line (main calls this; id is unknown -> null).
export func line_too_long() { return reply_code(0, 0, ERR_LINE_LONG, sp_mk(M_LINE_LONG.off, M_LINE_LONG.len)); }

// ======================= env helpers =======================
// Copies env var (name from data) into dst (cap bytes). Returns length, or -1 when unset / too long.
func env_get(d, dn, dst, cap) {
  ap_cd(L_ENV, d, dn);
  mem[L_ENV + dn] = 0;
  let ptr = c_getenv(@mem(L_ENV, dn + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n < 0 || n > cap) { return -1; }
  if (n > 0) { c_memcpy(@mem(dst, n), ptr, n); }
  return n;
}

func hexv(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 97 && c <= 102) { return c - 87; }
  if (c >= 65 && c <= 70) { return c - 55; }
  return -1;
}

// ======================= argument validation =======================
func ws_char(c) { return c == 32 || c == 9 || c == 10 || c == 13; }

// Returns the single value span (off<<32|len) of the allowed key (1..4 aliases), or -1.
// mode: 1 attempt id, 2 campaign id, 3 qr raw, 4 channel account id.
func args_one(ao, al, mode) {
  if (ao == 0 || al < 2 || mem[ao] != 123) { return -1; }
  let e = ao + al;
  let out = L_ENV + 3072;
  let p = js_ws(ao + 1, e);
  let found = -1;
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { return -1; }
    if (r == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    let ok = 0;
    if (mode == 1) { ok = eq_cd(ko, kl, K_ATT1.off, K_ATT1.len) || eq_cd(ko, kl, K_ATT2.off, K_ATT2.len); }
    if (mode == 2) { ok = eq_cd(ko, kl, K_CAMP1.off, K_CAMP1.len) || eq_cd(ko, kl, K_CAMP2.off, K_CAMP2.len); }
    if (mode == 3) {
      ok = eq_cd(ko, kl, K_QR1.off, K_QR1.len) || eq_cd(ko, kl, K_QR2.off, K_QR2.len)
        || eq_cd(ko, kl, K_QR3.off, K_QR3.len) || eq_cd(ko, kl, K_QR4.off, K_QR4.len);
    }
    if (mode == 4) { ok = eq_cd(ko, kl, K_ACC1.off, K_ACC1.len) || eq_cd(ko, kl, K_ACC2.off, K_ACC2.len); }
    if (mode == 5) { ok = eq_cd(ko, kl, K_MW1.off, K_MW1.len) || eq_cd(ko, kl, K_MW2.off, K_MW2.len); }
    if (!ok || found >= 0) { return -1; }   // unknown field (deny_unknown_fields) or duplicate alias
    found = sp_mk(ld64le(out + 16), ld64le(out + 24));
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e || found < 0) { return -1; }
  return found;
}

// Validated JSON string content (trimmed), as a span, or -1. maxlen bytes; strict => path-component rules.
func str_content(vsp, maxlen, strict) {
  let vo = sp_off(vsp); let vl = sp_len(vsp);
  if (vl < 2 || mem[vo] != 34 || mem[vo + vl - 1] != 34) { return -1; }
  let s = vo + 1; let e = vo + vl - 1;
  // trim ASCII whitespace, including the JSON escapes \t \n \r (a value of only escaped whitespace is empty)
  while (s < e) {
    if (ws_char(mem[s])) { s += 1; }
    else if (mem[s] == 92 && s + 1 < e && (mem[s + 1] == 116 || mem[s + 1] == 110 || mem[s + 1] == 114)) { s += 2; }
    else { break; }
  }
  while (e > s) {
    if (ws_char(mem[e - 1])) { e -= 1; }
    else if (e - s >= 2 && mem[e - 2] == 92 && (mem[e - 1] == 116 || mem[e - 1] == 110 || mem[e - 1] == 114) && (e - s < 3 || mem[e - 3] != 92)) { e -= 2; }
    else { break; }
  }
  let n = e - s;
  if (n <= 0 || n > maxlen) { return -1; }
  let i = 0;
  while (i < n) {
    let c = mem[s + i];
    if (c < 32 || c == 127) { return -1; }
    if (strict) {
      if (c == 92 || c == 47 || c == 34) { return -1; }
      if (c == 46 && i + 1 < n && mem[s + i + 1] == 46) { return -1; }
    }
    i += 1;
  }
  return sp_mk(s, n);
}

func id_value(vsp) {
  let v = js_int(sp_off(vsp), sp_len(vsp));
  if (v < 1 || v > 9007199254740992) { return -1; }
  return v;
}

// ======================= login state machine =======================
func lg_zero_keys() { zero(K_NOISE, K_END - K_NOISE); return 0; }

// temp session db path for attempt (att_o, att_l) at dst: "<sessions>/temp_<id with / \\ . -> _>.db". Returns length or 0.
func temp_path(att_o, att_l, dst) {
  let sd = ld64le(ST_SD_LEN);
  if (sd <= 0 || sd + 1 + 5 + att_l + 3 > 1000) { return 0; }
  cpy(dst, L_SESS_DIR, sd);
  mem[dst + sd] = 47;
  let p = ap_cd(dst + sd + 1, S_TEMP.off, S_TEMP.len);
  let i = 0;
  while (i < att_l) {
    let c = mem[att_o + i];
    if (c == 47 || c == 92 || c == 46) { c = 95; }
    mem[p + i] = c;
    i += 1;
  }
  p = ap_cd(p + att_l, S_DBX.off, S_DBX.len);
  return p - dst;
}

func lg_cleanup(remove_temp) {
  wa_pair::pair_cancel();
  wa_pair::pair_zero_secrets();
  wa_ws::ws_disconnect();
  lg_zero_keys();
  let tl = ld64le(LG_TMPLEN);
  if (remove_temp && tl > 0) { wa_db_bridge::unlink_family(L_LGP, tl); }
  st64le(LG_TMPLEN, 0);
  st64le(LG_ATTLEN, 0);
  st64le(LG_PHASE, PH_IDLE);
  st64le(SUP_WANT, ld64le(ST_LOGIN_ONLY) == 0 ? 1 : 0);
  return 0;
}

func ev_head(d, dn) {
  let p = ap_cd(L_RPL, d, dn);
  return ap_jstr(p, LG_ATT, ld64le(LG_ATTLEN));
}

// B5: whatsapp-login-error {attemptId,error}. Text = literal (+ " (code N)" when code != 0 -> pass withcode=1).
func lg_fail(d, dn, code, withcode) {
  let p = ev_head(E_ERR_HEAD.off, E_ERR_HEAD.len);
  p = ap_cd(p, E_ERR_ERR.off, E_ERR_ERR.len);
  let t = L_WC;
  let q = ap_cd(t, d, dn);
  if (withcode) {
    mem[q] = 32; mem[q + 1] = 40; q += 2;
    q = ap_i(q, code);
    mem[q] = 41; q += 1;
  }
  p = ap_jstr(p, t, q - t);
  p = ap_cd(p, R_ERR_END.off, R_ERR_END.len);
  wa_db_bridge::emit_line(L_RPL, p - L_RPL);
  lg_cleanup(1);
  return 0;
}

// RS #462: a failed connect/poll -> one distinct Vietnamese reason + the raw code. stage 0 = ws_connect, 1 = before the first
// pair-device push (the server closing here means it refused this client), 2 = later.
// Codes: -62 DNS, -60 TCP, -61 TLS, -70/-1000 bad local config, -64 peer closed, other = handshake step failure.
func lg_net_fail(code, stage) {
  if (code == -62) { return lg_fail(T_DNS.off, T_DNS.len, code, 1); }
  if (code == -60) { return lg_fail(T_TCP.off, T_TCP.len, code, 1); }
  if (code == -61) { return lg_fail(T_TLS.off, T_TLS.len, code, 1); }
  if (code == -70 || code == -1000) { return lg_fail(T_BADENV.off, T_BADENV.len, code, 1); }
  if (code == -64 && stage < 2) { return lg_fail(T_REJECT.off, T_REJECT.len, code, 1); }
  if (code == -64) { return lg_fail(T_LOST.off, T_LOST.len, code, 1); }
  if (stage == 0) { return lg_fail(T_HSK.off, T_HSK.len, code, 1); }
  return lg_fail(T_LOST.off, T_LOST.len, code, 1);
}

func emit_qr(qlen, expires) {
  let p = ev_head(E_QR_HEAD.off, E_QR_HEAD.len);
  p = ap_cd(p, E_QR_RAW.off, E_QR_RAW.len);
  p = ap_jstr(p, L_WC, qlen);
  p = ap_cd(p, E_QR_EXP.off, E_QR_EXP.len);
  p = ap_i(p, expires);
  p = ap_cd(p, E_QR_SEQ.off, E_QR_SEQ.len);
  p = ap_i(p, ld64le(LG_SEQ));
  p = ap_cd(p, R_ERR_END.off, R_ERR_END.len);
  return wa_db_bridge::emit_line(L_RPL, p - L_RPL);
}

func is_loopback(o, n) {
  return eq_cd(o, n, S_LOCAL1.off, S_LOCAL1.len) || eq_cd(o, n, S_LOCAL2.off, S_LOCAL2.len) || eq_cd(o, n, S_LOCAL3.off, S_LOCAL3.len);
}

// Generates device keys and the RegPayloadCfg. 0 ok / <0.
func lg_keys() {
  if (wa_crypto::rand(K_NOISE, 32, 0, 0) < 0) { return -1; }
  if (wa_crypto::rand(K_ID_PRIV, 32, 0, 0) < 0) { return -1; }
  if (wa_crypto::rand(K_ADV, 32, 0, 0) < 0) { return -1; }
  if (wa_crypto::rand(K_SKP, 32, 0, 0) < 0) { return -1; }
  if (wa_crypto::x25519_pub(K_ID_PRIV, K_IDPUB, 0, 0) < 0) { return -1; }
  if (wa_crypto::x25519_pub(K_SKP, K_SKPUB, 0, 0) < 0) { return -1; }
  mem[L_WB] = 5;
  cpy(L_WB + 1, K_SKPUB, 32);
  if (wa_crypto::rand(L_WB + 64, 64, 0, 0) < 0) { return -1; }
  if (wa_crypto::xeddsa_sign(K_ID_PRIV, sp_mk(L_WB, 33), L_WB + 64, K_SKSIG) < 0) { return -1; }
  zero(L_WB, 128);
  zero(K_CFG, 256);
  if (wa_crypto::rand(L_WB, 4, 0, 0) < 0) { return -1; }
  st32le(K_CFG, (ld32le(L_WB) & 0x3FFF) + 1);
  zero(L_WB, 8);
  st32le(K_CFG + 4, 1);
  cpy(K_CFG + 0x20, K_IDPUB, 32);
  cpy(K_CFG + 0x40, K_SKPUB, 32);
  cpy(K_CFG + 0x60, K_SKSIG, 64);
  return 0;
}

// RS #465: big rx window (wire frame / plaintext / inflate 2 MiB each, tape 4 MiB). Only configured here: wa_ws grows mem the first time an
// oversize frame arrives, so the idle worker pays nothing. Without it an oversize frame is dropped (GS-E413) and the link is kept.
func rx_setup() {
  if (wa_ws::ws_set_big(RX_BIG, RX_BIG_TAPE, RX_BIG_BUF) < 0) { return 0 - 1; }
  return 0;
}

// Endpoint + TLS options (loopback-only env overrides for tests). 0 ok, -1000 invalid env, else a wa_ws error code.
func ep_setup() {
  wa_ws::ws_init(0, 0);
  rx_setup();
  wa_pair::pair_init(0, 0);
  let rv = WA_REV;
  let erv = env_get(ENV_REV.off, ENV_REV.len, L_WC + 1100, 12);
  if (erv > 0) {
    let t = js_int(L_WC + 1100, erv);
    if (t >= 1000000000 && t <= 4294967295) { rv = t; }   // RS #467: a uint32 tertiary; out of range -> keep the built-in revision
  } else {
    // RS #481: no explicit revision: take the one the web client currently runs when it is newer than the built-in one (cached, never fatal)
    let fr = rv_resolve(now_ms());
    if (fr > rv) { rv = fr; }
  }
  wa_pair::pair_set_app_version(2, 3000, rv);
  let host = L_WC; let port = L_WC + 256; let ca = L_WC + 512; let root = L_WC + 800;
  let hl = ap_cd(host, S_HOST.off, S_HOST.len) - host;
  let pl = ap_cd(port, S_443.off, S_443.len) - port;
  let cl = 0; let flags = 0; let rootp = 0;
  let eh = env_get(ENV_HOST.off, ENV_HOST.len, host, 200);
  if (eh <= 0) { eh = env_get(ENV_HOST2.off, ENV_HOST2.len, host, 200); }
  if (eh > 0) {
    hl = eh;
    if (!is_loopback(host, hl)) { return -1000; }
    let ep = env_get(ENV_PORT.off, ENV_PORT.len, port, 8);
    if (ep <= 0) { ep = env_get(ENV_PORT2.off, ENV_PORT2.len, port, 8); }
    if (ep > 0) { pl = ep; }
    let ec = env_get(ENV_CA.off, ENV_CA.len, ca, 250);
    if (ec <= 0) { ec = env_get(ENV_CA2.off, ENV_CA2.len, ca, 250); }
    if (ec > 0) { cl = ec; }
    let ei = env_get(ENV_INSEC.off, ENV_INSEC.len, L_WC + 900, 4);
    if (ei == 1 && mem[L_WC + 900] == 49) { flags = 1; }
    let er = env_get(ENV_ROOT.off, ENV_ROOT.len, L_WC + 1000, 64);
    if (er <= 0) { er = env_get(ENV_ROOT2.off, ENV_ROOT2.len, L_WC + 1000, 64); }
    if (er == 64) {
      let i = 0; let bad = 0;
      while (i < 32) {
        let hi = hexv(mem[L_WC + 1000 + 2 * i]); let lo = hexv(mem[L_WC + 1001 + 2 * i]);
        if (hi < 0 || lo < 0) { bad = 1; }
        mem[root + i] = (hi << 4) | lo;
        i += 1;
      }
      if (bad) { return -1000; }
      rootp = root;
    }
    let et = env_get(ENV_TTL1.off, ENV_TTL1.len, L_WC + 1100, 9);
    if (et > 0) {
      let t = js_int(L_WC + 1100, et);
      if (t >= 50) { st64le(LG_TTL1, t); }
    }
    let er2 = env_get(ENV_ROT.off, ENV_ROT.len, L_WC + 1100, 9);
    if (er2 > 0) {
      let t = js_int(L_WC + 1100, er2);
      if (t >= 50) { st64le(LG_TTL2, t); }
    }
  }
  let r = wa_ws::ws_set_endpoint(sp_mk(host, hl), sp_mk(port, pl), sp_mk(0, 0), sp_mk(0, 0));
  if (r < 0) { return r; }
  r = wa_ws::ws_set_tls_options(sp_mk(ca, cl), flags, rootp, now_s());
  if (r < 0) { return r; }
  return 0;
}

// phase 1: endpoint, keys, registration payload, connect.
func lg_connect() {
  let e = ep_setup();
  if (e == -1000) { return lg_fail(T_ENV.off, T_ENV.len, 0, 0); }
  if (e < 0) { return lg_net_fail(e, 0); }
  let r = 0;
  if (lg_keys() < 0) { return lg_fail(T_KEYS.off, T_KEYS.len, 0, 0); }
  r = wa_pair::pair_set_keys(K_NOISE, K_ID_PRIV, K_ADV, 0);
  if (r < 0) { return lg_fail(T_KEYS.off, T_KEYS.len, r, 1); }
  let t1 = ld64le(LG_TTL1);
  if (t1 <= 0) { t1 = 60000; }
  let t2 = ld64le(LG_TTL2);
  if (t2 <= 0) { t2 = t1 > 20000 ? 20000 : t1; }
  wa_pair::pair_set_ttls(t1, t2);
  let n = wa_pair::pair_build_reg_payload(K_CFG, L_WE, 32768, 0);
  if (n < 0) { return lg_fail(T_CONNECT.off, T_CONNECT.len, n, 1); }
  r = wa_ws::ws_connect(0, K_NOISE, sp_mk(L_WE, n), 10000);
  zero(L_WE, n);
  if (r < 0) { return lg_net_fail(r, 0); }
  st64le(LG_PHASE, PH_PAIRDEV);
  return 0;
}

// user digits of a JID span ("84901234567:3@s.whatsapp.net") -> length (<= 20) of the leading digit run.
func jid_digits(o, n) {
  let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { break; }
    i += 1;
  }
  return i;
}

// After pair-success + 515: reconnect in login mode, persist the linked device, move temp -> session db, upsert rows.
func lg_finish() {
  wa_ws::ws_disconnect();
  let dev_id = ld32le(L_PR + 8);
  let jid = ld64le(L_PR + 0x18);
  let jo = L_PR + sp_off(jid); let jl = sp_len(jid);
  let dl = jid_digits(jo, jl);
  if (jl <= 0 || dl < 5 || dl > 20) { return lg_fail(T_NOJID.off, T_NOJID.len, 0, 0); }
  let user = 0; let i = 0;
  while (i < dl && i < 18) { user = user * 10 + (mem[jo + i] - 48); i += 1; }
  let pl = wa_pair::pair_build_login_payload(user, dev_id, 1, sp_mk(L_WE, 32768));
  if (pl < 0) { return lg_fail(T_RELOGIN.off, T_RELOGIN.len, pl, 1); }
  let r = wa_ws::ws_connect(0, K_NOISE, sp_mk(L_WE, pl), 10000);
  zero(L_WE, pl);
  if (r < 0) { return lg_fail(T_RELOGIN.off, T_RELOGIN.len, r, 1); }

  // Device record (own format v1; secrets stay inside the 0600 session db).
  let b = L_WB;
  zero(b, 2048);
  st32le(b, 0x41575352); st32le(b + 4, 1);
  st32le(b + 8, ld32le(K_CFG)); st32le(b + 12, ld32le(K_CFG + 4));
  cpy(b + 16, K_NOISE, 32); cpy(b + 48, K_ID_PRIV, 32); cpy(b + 80, K_IDPUB, 32); cpy(b + 112, K_ADV, 32);
  cpy(b + 144, K_SKP, 32); cpy(b + 176, K_SKPUB, 32); cpy(b + 208, K_SKSIG, 64);
  let prl = ld32le(L_PR + 0x14);
  if (prl <= 0 || prl > 30000) { return lg_fail(T_FINAL.off, T_FINAL.len, -1, 1); }
  st32le(b + 272, prl);
  cpy(b + 276, L_PR, prl);
  let blen = 276 + prl;

  let tl = ld64le(LG_TMPLEN);
  r = wa_store::store_open(sp_mk(L_LGP, tl), 0);
  if (r < 0) { return lg_fail(T_FINAL.off, T_FINAL.len, r, 1); }
  r = wa_store::store_device_save(sp_mk(b, blen));
  if (r >= 0) {
    let k = 0;
    while (k < S_CKPT.len) { sql_s[k] = cd[S_CKPT.off + k]; k += 1; }
    sqlitx::exec(S_CKPT.len);
  }
  wa_store::store_close();
  zero(b, blen);
  if (r < 0) { return lg_fail(T_FINAL.off, T_FINAL.len, r, 1); }

  // account key / filenames in L_WC: key @+0, phone @+64, lid @+128, fname @+256, final path @+512
  let key = L_WC; let phone = L_WC + 64; let lidb = L_WC + 128; let fnb = L_WC + 256; let fin = L_WC + 512;
  let kl = ap_cd(key, S_WA_.off, S_WA_.len) - key;
  cpy(key + kl, jo, dl); kl += dl;
  cpy(phone, jo, dl);
  let lidl = 0;
  let lid = ld64le(L_PR + 0x20);
  if (sp_len(lid) > 0 && sp_len(lid) < 100) { lidl = jid_digits(L_PR + sp_off(lid), sp_len(lid)); cpy(lidb, L_PR + sp_off(lid), lidl); }
  let lidv = pr_lid();   // read before pair_zero_secrets (RS #465)
  let fl = ap_cd(fnb, S_SESSION.off, S_SESSION.len) - fnb;
  cpy(fnb + fl, key, kl); fl += kl;
  fl = ap_cd(fnb + fl, S_DBX.off, S_DBX.len) - fnb;
  let sd = ld64le(ST_SD_LEN);
  if (sd + 1 + fl > 900) { return lg_fail(T_FINAL.off, T_FINAL.len, -2, 1); }
  cpy(fin, L_SESS_DIR, sd); mem[fin + sd] = 47; cpy(fin + sd + 1, fnb, fl);
  let finl = sd + 1 + fl;
  r = wa_db_bridge::fs_rename(sp_mk(L_LGP, tl), sp_mk(fin, finl));
  if (r < 0) { return lg_fail(T_FINAL.off, T_FINAL.len, r, 1); }
  wa_db_bridge::unlink_family(L_LGP, tl);

  st64le(L_REC, sp_mk(key, kl));
  st64le(L_REC + 8, sp_mk(phone, dl));
  st64le(L_REC + 16, sp_mk(lidb, lidl));
  st64le(L_REC + 24, sp_mk(0, 0));
  st64le(L_REC + 32, sp_mk(fnb, fl));
  let acc = wa_db_bridge::db_login_upsert(L_REC);
  if (acc < 0) {
    wa_db_bridge::unlink_family(fin, finl);
    return lg_fail(T_FINAL.off, T_FINAL.len, acc, 1);
  }
  // rustsale.db is released at once: the supervisor / logged_out path reopens it on demand (no SQLITE_BUSY for readers)
  wa_db_bridge::db_close();
  // whatsapp-login-success {attemptId,accountId,channelAccountId,accountKey,phoneNumber,lid?} is BUILT now (L_WC/LG_ATT still intact)
  // and EMITTED only after the prekeys are out; nothing between touches L_RPL.
  let p = ev_head(E_OK_HEAD.off, E_OK_HEAD.len);
  p = ap_cd(p, E_OK_ACC.off, E_OK_ACC.len);
  p = ap_i(p, acc);
  p = ap_cd(p, E_OK_CHACC.off, E_OK_CHACC.len);
  p = ap_i(p, acc);
  p = ap_cd(p, E_OK_KEY.off, E_OK_KEY.len);
  p = ap_jstr(p, key, kl);
  p = ap_cd(p, E_OK_PHONE.off, E_OK_PHONE.len);
  p = ap_jstr(p, phone, dl);
  if (lidl > 0) {
    p = ap_cd(p, E_OK_LID.off, E_OK_LID.len);
    p = ap_jstr(p, lidb, lidl);
  }
  p = ap_cd(p, R_ERR_END.off, R_ERR_END.len);
  let evl = p - L_RPL;
  // hand the live login-mode connection and the device keys over to the supervisor (no disconnect, keys stay in K_*)
  wa_pair::pair_cancel();
  wa_pair::pair_zero_secrets();
  st64le(LG_TMPLEN, 0);
  st64le(LG_ATTLEN, 0);
  st64le(LG_PHASE, PH_IDLE);
  st64le(SUP_ACC, acc);
  st64le(ST_CUR_ACC, acc);
  st64le(SUP_USER, user);
  st64le(SUP_DEV, dev_id);
  st64le(SUP_LID, lidv);
  cpy(SUP_FN, fnb, fl);
  st64le(SUP_FNL, fl);
  st64le(SUP_BO, 0);
  st64le(SUP_UPL, 0);
  st64le(SUP_WANT, 0);
  st64le(SUP_PH, 1);
  let lo = ld64le(ST_LOGIN_ONLY);
  if (lo == 0) {
    dl_online();
    of_online(now_ms());
  }
  // prekeys go out BEFORE login-success so a <stream:error 401/> that follows the login is still readable if the send fails
  let ur = sup_upload_prekeys();
  let gone = 0;
  if (ur < 0) { gone = sup_upl_failed(); } else { st64le(SUP_UPL, 1); }
  // RS #483: leave passive mode after the prekeys (node_io.rs:1139), same as sup_go_online (skip in --login-only so messages stay queued for the account worker)
  if (lo == 0 && ur >= 0 && of_send_active(now_ms()) < 0) { ur = -1; }
  wa_db_bridge::emit_line(L_RPL, evl);
  if (gone == 1) { sup_logged_out(); }
  else if (lo != 0) {
    sup_stop();
    wa_db_bridge::db_close();
    st64le(ST_EXIT_NOW, 1);
  } else if (ur < 0) { wa_ws::ws_disconnect(); sup_backoff(now_ms()); }
  return 0;
}

// Drives the login state machine one step. Returns 1 while a login is active (caller should poll with a short timeout).
func lg_tick(now) {
  let ph = ld64le(LG_PHASE);
  if (ph == PH_IDLE) { return 0; }
  if (now > ld64le(LG_DEADLINE)) { lg_fail(T_EXPIRED.off, T_EXPIRED.len, 0, 0); return 0; }
  if (ph == PH_CONNECT) { lg_connect(); return ld64le(LG_PHASE) != PH_IDLE; }
  let n = wa_ws::ws_poll_step(5, L_WA, 32768);   // timeout must be >0: ws_poll_step only reads the socket when time remains
  if (n < 0) { lg_net_fail(n, ph == PH_PAIRDEV ? 1 : 2); return 0; }
  if (ph == PH_QR) {
    let ql = wa_pair::pair_poll_qr(0, L_WC, 1024, 0);
    if (ql > 0) { st64le(LG_SEQ, ld64le(LG_SEQ) + 1); emit_qr(ql, 20); }
    if (ql < 0 && ql != -68) { lg_fail(T_PAIR.off, T_PAIR.len, ql, 1); return 0; }
    if (ql == -68) { lg_fail(T_QR_EXH.off, T_QR_EXH.len, 0, 0); return 0; }
  }
  let ev = wa_ws::ws_last_event();
  if (n == 0) {
    if (ev == 6 && ph == PH_PAIRDEV) { lg_fail(T_REJECT.off, T_REJECT.len, 0, 0); return 0; }
    if (ev == 6) { lg_fail(T_CLOSED.off, T_CLOSED.len, 0, 0); return 0; }
    return 1;
  }
  if (ev == 2) {
    let sc = wa_ws::ws_last_stream_error();
    if (ph == PH_515 && sc == 515) { lg_finish(); return ld64le(LG_PHASE) != PH_IDLE; }
    lg_fail(T_STREAM.off, T_STREAM.len, sc, 1);
    return 0;
  }
  if (ph == PH_PAIRDEV) {
    let ql = wa_pair::pair_handle_pair_device(sp_mk(L_WA, n), sp_mk(L_WB, 4096), sp_mk(L_WC, 1024), 0);
    if (ql == -67) { return 1; }
    if (ql < 0) { lg_fail(T_PAIR.off, T_PAIR.len, ql, 1); return 0; }
    let al = wa_pair::pair_ack_len();
    if (al > 0) {
      let sr = wa_ws::ws_send_node(sp_mk(L_WB, al));
      if (sr < 0) { lg_fail(T_WSERR.off, T_WSERR.len, sr, 1); return 0; }
    }
    st64le(LG_SEQ, 1);
    let t1 = ld64le(LG_TTL1);
    emit_qr(ql, t1 > 0 ? t1 / 1000 : 60);
    st64le(LG_PHASE, PH_QR);
    return 1;
  }
  if (ph == PH_QR) {
    let rl = wa_pair::pair_handle_pair_success(sp_mk(L_WA, n), sp_mk(L_WB, 32768), L_PR, 65536);
    if (rl == -67) {
      // a fresh <pair-device> push while the QR is active: ack it and publish the new QR (sequence++)
      let q2 = wa_pair::pair_handle_pair_device(sp_mk(L_WA, n), sp_mk(L_WB, 4096), sp_mk(L_WC, 1024), 0);
      if (q2 > 0) {
        let al2 = wa_pair::pair_ack_len();
        if (al2 > 0) { wa_ws::ws_send_node(sp_mk(L_WB, al2)); }
        st64le(LG_SEQ, ld64le(LG_SEQ) + 1);
        let t1b = ld64le(LG_TTL1);
        emit_qr(q2, t1b > 0 ? t1b / 1000 : 60);
      }
      return 1;
    }
    if (rl < 0) { lg_fail(T_PAIR.off, T_PAIR.len, rl, 1); return 0; }
    let sr = wa_ws::ws_send_node(sp_mk(L_WB, rl));
    if (sr < 0) { lg_fail(T_WSERR.off, T_WSERR.len, sr, 1); return 0; }
    st64le(LG_PHASE, PH_515);
    return 1;
  }
  return 1;
}

export func tick(now) {
  if (ld64le(LG_PHASE) != PH_IDLE) { return lg_tick(now); }
  return sup_tick(now);
}

// fd of the active WhatsApp socket, or -1 (main polls it together with stdin).
export func ws_fd() {
  if (ld64le(LG_PHASE) >= PH_PAIRDEV) { return wa_ws::ws_get_fd(); }
  if (ld64le(SUP_PH) == 1) { return wa_ws::ws_get_fd(); }
  return -1;
}

// stdin EOF / shutdown: cancel the QR attempt (deletes temp db), release the socket.
export func shutdown() {
  if (ld64le(LG_PHASE) != PH_IDLE) { lg_cleanup(1); }
  if (ld64le(SUP_PH) != 0) { sup_stop(); }
  return 0;
}

export func init() {
  zero(LG_PHASE, 0x400);
  st64le(SUP_WANT, ld64le(ST_LOGIN_ONLY) == 0 ? 1 : 0);
  lg_zero_keys();
  wa_ws::ws_init(0, 0);
  rx_setup();
  wa_pair::pair_init(0, 0);
  wa_signal::sig_init(0, 0);
  return 0;
}

// ======================= ops =======================
func op_start_qr(io_, il, att_o, att_l) {
  if (ld64le(ST_SD_LEN) <= 0) { return reply_domain(io_, il, M_NOT_READY.off, M_NOT_READY.len); }
  let ph = ld64le(LG_PHASE);
  if (ph != PH_IDLE) {
    let same = ld64le(LG_ATTLEN) == att_l;
    let i = 0;
    while (same && i < att_l) { if (mem[LG_ATT + i] != mem[att_o + i]) { same = 0; } i += 1; }
    if (same) { return reply_null(io_, il); }
    lg_cleanup(1);
  }
  let tl = temp_path(att_o, att_l, L_LGP);
  if (tl <= 0) { return reply_code(io_, il, ERR_INVALID, sp_mk(M_BAD_ARGS.off, M_BAD_ARGS.len)); }
  sup_suspend(ld64le(ST_LOGIN_ONLY) == 0 ? 1 : 0);   // wa_ws is a single connection: the persistent session pauses while a QR login runs
  wa_db_bridge::unlink_family(L_LGP, tl);
  let r = wa_store::store_open(sp_mk(L_LGP, tl), 0);
  if (r < 0) { return reply_domain(io_, il, M_STORE_FAIL.off, M_STORE_FAIL.len); }
  wa_store::store_close();
  st64le(LG_TMPLEN, tl);
  st64le(LG_ATTLEN, att_l);
  cpy(LG_ATT, att_o, att_l);
  st64le(LG_SEQ, 0);
  st64le(LG_TTL1, 0);
  st64le(LG_TTL2, 0);
  st64le(LG_DEADLINE, now_ms() + LOGIN_TTL_MS);
  st64le(LG_PHASE, PH_CONNECT);
  return reply_null(io_, il);
}

func op_cancel_qr(io_, il, att_o, att_l) {
  if (ld64le(LG_PHASE) != PH_IDLE && ld64le(LG_ATTLEN) == att_l) {
    let same = 1; let i = 0;
    while (same && i < att_l) { if (mem[LG_ATT + i] != mem[att_o + i]) { same = 0; } i += 1; }
    if (same) { lg_cleanup(1); }
  }
  // idempotent: always remove temp_<id>.db(+wal/shm), even without an active attempt
  let tl = temp_path(att_o, att_l, L_WB);
  if (tl > 0) { wa_db_bridge::unlink_family(L_WB, tl); }
  return reply_null(io_, il);
}

func op_qr_image(io_, il, c_o, c_l) {
  let p = ap_cd(rp_begin(io_, il), R_OK_QR.off, R_OK_QR.len);
  mem[p] = 34; p += 1;
  p = ap_mem(p, c_o, c_l);
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_QR_END.off, R_QR_END.len));
}

func op_disconnect(io_, il, acct) {
  if (acct == ld64le(SUP_ACC) && ld64le(SUP_PH) != 0) { sup_suspend(ld64le(ST_LOGIN_ONLY) == 0 ? 1 : 0); }
  let r = wa_db_bridge::db_disconnect_account(acct);
  if (r < 0) { return reply_domain(io_, il, M_DISC_FAIL.off, M_DISC_FAIL.len); }
  reply_null(io_, il);
  let p = ap_cd(L_RPL, E_INV_P1.off, E_INV_P1.len);
  p = ap_i(p, acct);
  p = ap_cd(p, E_INV_P2.off, E_INV_P2.len);
  return wa_db_bridge::emit_line(L_RPL, p - L_RPL);
}

// Full-byte check of the request "id" token before it is echoed into the NDJSON reply: exactly `null`, a JSON integer
// (-?(0|[1-9][0-9]*)) or a JSON string without control bytes and with valid escapes. Anything else -> 0 (never echoed).
func id_valid(o, l) {
  if (l > 128) { return 0; }
  let c = mem[o];
  if (eq_cd(o, l, S_NULL.off, S_NULL.len)) { return 1; }
  if (c == 34) {
    if (l < 2 || mem[o + l - 1] != 34) { return 0; }
    let i = o + 1; let e = o + l - 1;
    while (i < e) {
      let b = mem[i];
      if (b < 32 || b == 34) { return 0; }
      if (b == 92) {
        i += 1;
        if (i >= e) { return 0; }
        let x = mem[i];
        if (x == 117) {
          if (i + 4 >= e) { return 0; }
          let k = 1;
          while (k <= 4) {
            let h = mem[i + k];
            if (!((h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102))) { return 0; }
            k += 1;
          }
          i += 4;
        } else if (!(x == 34 || x == 92 || x == 47 || x == 98 || x == 102 || x == 110 || x == 114 || x == 116)) { return 0; }
      }
      i += 1;
    }
    return 1;
  }
  let j = o; let e2 = o + l;
  if (c == 45) { j += 1; }
  if (j >= e2) { return 0; }
  if (mem[j] == 48) { return j + 1 == e2; }
  if (mem[j] < 49 || mem[j] > 57) { return 0; }
  while (j < e2) {
    if (mem[j] < 48 || mem[j] > 57) { return 0; }
    j += 1;
  }
  return 1;
}


// ======================= RS #432: conversationNetwork.setReaction =======================
// reaction code (heart|like|haha|wow|cry|angry|thanks) or an emoji kept as is -> UTF-8 emoji at dst. Returns its length.
func rx_emoji(co, cl, dst) {
  if (eq_cd(co, cl, RC_HEART.off, RC_HEART.len)) { return ap_cd(dst, RE_HEART.off, RE_HEART.len) - dst; }
  if (eq_cd(co, cl, RC_LIKE.off, RC_LIKE.len)) { return ap_cd(dst, RE_LIKE.off, RE_LIKE.len) - dst; }
  if (eq_cd(co, cl, RC_HAHA.off, RC_HAHA.len)) { return ap_cd(dst, RE_HAHA.off, RE_HAHA.len) - dst; }
  if (eq_cd(co, cl, RC_WOW.off, RC_WOW.len)) { return ap_cd(dst, RE_WOW.off, RE_WOW.len) - dst; }
  if (eq_cd(co, cl, RC_CRY.off, RC_CRY.len)) { return ap_cd(dst, RE_CRY.off, RE_CRY.len) - dst; }
  if (eq_cd(co, cl, RC_ANGRY.off, RC_ANGRY.len)) { return ap_cd(dst, RE_ANGRY.off, RE_ANGRY.len) - dst; }
  if (eq_cd(co, cl, RC_THANKS.off, RC_THANKS.len)) { return ap_cd(dst, RE_THANKS.off, RE_THANKS.len) - dst; }
  cpy(dst, co, cl);
  return cl;
}

func rx_bad(id_o, id_l) { return reply_code(id_o, id_l, ERR_INVALID, sp_mk(M_RX_BAD.off, M_RX_BAD.len)); }

// args {messageId, reaction, active?, clientMutationId?} (+ snake_case aliases). The reaction is written to message_reactions and queued
// for sending (1:1 chats); the reply carries the aggregated reactions of the message like the Zalo worker.
func op_react(id_o, id_l, ao, al) {
  if (ao == 0 || al < 2 || mem[ao] != 123) { return rx_bad(id_o, id_l); }
  let e = ao + al;
  let out = L_ENV + 3500;
  let p = js_ws(ao + 1, e);
  let mid = 0 - 1; let rc = 0; let act = 1; let cm = 0;
  while (1) {
    let jr = js_next(p, e, out);
    if (jr < 0) { return rx_bad(id_o, id_l); }
    if (jr == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8); let vo = ld64le(out + 16); let vl = ld64le(out + 24);
    if (eq_cd(ko, kl, K_RX_MID1.off, K_RX_MID1.len) || eq_cd(ko, kl, K_RX_MID2.off, K_RX_MID2.len)) {
      let v = 0 - 1;
      if (vl >= 3 && mem[vo] == 34 && mem[vo + vl - 1] == 34) { v = js_int(vo + 1, vl - 2); } else { v = js_int(vo, vl); }
      if (mid >= 0 || v < 1 || v > 9007199254740992) { return rx_bad(id_o, id_l); }
      mid = v;
    } else if (eq_cd(ko, kl, K_RX_R1.off, K_RX_R1.len) || eq_cd(ko, kl, K_RX_R2.off, K_RX_R2.len) || eq_cd(ko, kl, K_RX_R3.off, K_RX_R3.len)
        || eq_cd(ko, kl, K_RX_R4.off, K_RX_R4.len) || eq_cd(ko, kl, K_RX_R5.off, K_RX_R5.len)) {
      if (rc != 0) { return rx_bad(id_o, id_l); }
      let c1 = str_content(sp_mk(vo, vl), 31, 1);
      if (c1 < 0 && vl != 2) { return rx_bad(id_o, id_l); }
      if (c1 >= 0) { rc = c1; }
    } else if (eq_cd(ko, kl, K_RX_ACT.off, K_RX_ACT.len)) {
      if (eq_cd(vo, vl, K_RX_TRUE.off, K_RX_TRUE.len)) { act = 1; }
      else if (eq_cd(vo, vl, K_RX_FALSE.off, K_RX_FALSE.len)) { act = 0; }
      else { return rx_bad(id_o, id_l); }
    } else if (eq_cd(ko, kl, K_RX_CM1.off, K_RX_CM1.len) || eq_cd(ko, kl, K_RX_CM2.off, K_RX_CM2.len)) {
      let c2 = str_content(sp_mk(vo, vl), 128, 1);
      if (c2 >= 0) { cm = c2; }
    }
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e || mid < 0) { return rx_bad(id_o, id_l); }
  if (act != 0 && rc == 0) { return rx_bad(id_o, id_l); }
  let eb = L_ENV + 3600;
  let el = 0;
  if (act != 0) { el = rx_emoji(sp_off(rc), sp_len(rc), eb); }
  let sl = rx_alloc();
  if (sl == 0) { return reply_domain(id_o, id_l, M_RX_FULL.off, M_RX_FULL.len); }
  st64le(RX_ACC, ld64le(SUP_ACC));
  let dr = wa_db_bridge::db_rx_set(mid, act, sl, sp_mk(eb, el));
  wa_db_bridge::db_close();
  zero(eb, 64);
  if (dr != 1) {
    rx_free(sl);
    if (dr == 0) { return reply_domain(id_o, id_l, M_RX_NF.off, M_RX_NF.len); }
    if (dr == 0 - 2) { return reply_domain(id_o, id_l, M_RX_SYS.off, M_RX_SYS.len); }
    if (dr == 0 - 3) { return reply_domain(id_o, id_l, M_RX_NOPM.off, M_RX_NOPM.len); }
    if (dr == 0 - 4) { return reply_domain(id_o, id_l, M_RX_GRP.off, M_RX_GRP.len); }
    return reply_domain(id_o, id_l, M_RX_DB.off, M_RX_DB.len);
  }
  st64le(sl + 24, now_s() * 1000);
  st64le(sl, 1);
  let q = ap_cd(rp_begin(id_o, id_l), R_RX_OK1.off, R_RX_OK1.len);
  if (cm != 0) {
    q = ap_cd(q, R_RX_CM.off, R_RX_CM.len);
    q = ap_mem(q, sp_off(cm), sp_len(cm));
    q = ap_cd(q, R_RX_MID.off, R_RX_MID.len);
  } else {
    q = ap_cd(q, R_RX_MID.off + 2, R_RX_MID.len - 2);
  }
  q = ap_i(q, mid);
  q = ap_cd(q, R_RX_RC.off, R_RX_RC.len);
  if (rc != 0) { q = ap_mem(q, sp_off(rc), sp_len(rc)); }
  q = ap_cd(q, R_RX_ACT.off, R_RX_ACT.len);
  if (act != 0) { q = ap_cd(q, K_RX_TRUE.off, K_RX_TRUE.len); } else { q = ap_cd(q, K_RX_FALSE.off, K_RX_FALSE.len); }
  q = ap_cd(q, R_RX_ST.off, R_RX_ST.len);
  let jl = ld64le(RX_OUTL);
  if (jl > 0) { q = ap_mem(q, RX_OUT, jl); } else { q = ap_cd(q, R_RX_EMP.off, R_RX_EMP.len); }
  q = ap_cd(q, R_RX_END.off, R_RX_END.len);
  return rp_send(q);
}

// Handles one request line mem[off..off+len) (no trailing newline). Always writes exactly one reply line. Returns 0.
export func handle_line(off, len) {
  if (len > 524288) { return reply_code(0, 0, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len)); }
  let e = off + len;
  let p = js_ws(off, e);
  if (p >= e || mem[p] != 123) { return reply_code(0, 0, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len)); }
  p = js_ws(p + 1, e);
  let out = L_ENV + 3200;
  let id_o = 0; let id_l = 0; let op_o = 0; let op_l = 0; let ar_o = 0; let ar_l = 0; let have_op = 0;
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { return reply_code(0, 0, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len)); }
    if (r == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    if (eq_cd(ko, kl, K_ID.off, K_ID.len)) { id_o = ld64le(out + 16); id_l = ld64le(out + 24); }
    if (eq_cd(ko, kl, K_OP.off, K_OP.len)) { op_o = ld64le(out + 16); op_l = ld64le(out + 24); have_op = 1; }
    if (eq_cd(ko, kl, K_ARGS.off, K_ARGS.len)) { ar_o = ld64le(out + 16); ar_l = ld64le(out + 24); }
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e) { return reply_code(0, 0, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len)); }
  if (id_l > 0) {
    if (!id_valid(id_o, id_l)) { return reply_code(0, 0, ERR_BAD_ID, sp_mk(M_BAD_ID.off, M_BAD_ID.len)); }
  }
  if (!have_op || op_l < 2 || mem[op_o] != 34 || mem[op_o + op_l - 1] != 34) {
    return reply_code(id_o, id_l, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len));
  }
  op_o += 1; op_l -= 2;
  if (ar_l > 0 && mem[ar_o] != 123) { return reply_code(id_o, id_l, ERR_INVALID, sp_mk(M_INVALID.off, M_INVALID.len)); }

  if (eq_cd(op_o, op_l, S_PING.off, S_PING.len)) { return reply_lit(id_o, id_l, R_OK_PONG.off, R_OK_PONG.len); }
  if (eq_cd(op_o, op_l, S_INFO.off, S_INFO.len)) { return reply_lit(id_o, id_l, R_OK_INFO.off, R_OK_INFO.len); }

  if (eq_cd(op_o, op_l, S_OP_START.off, S_OP_START.len) || eq_cd(op_o, op_l, S_OP_CANCEL.off, S_OP_CANCEL.len)) {
    let empty_ar = 0;
    if (ar_l == 0) { empty_ar = 1; }
    else if (ar_l >= 2 && js_ws(ar_o + 1, ar_o + ar_l - 1) == ar_o + ar_l - 1) { empty_ar = 1; }
    let c = 0 - 1;
    if (empty_ar && ld64le(ST_CLI_ATTLEN) > 0) {
      c = sp_mk(L_CLI_ATT, ld64le(ST_CLI_ATTLEN));
    } else {
      let v = args_one(ar_o, ar_l, 1);
      c = v < 0 ? -1 : str_content(v, 128, 1);
    }
    if (c < 0) { return reply_bad_args(id_o, id_l, op_o, op_l); }
    if (eq_cd(op_o, op_l, S_OP_START.off, S_OP_START.len)) { return op_start_qr(id_o, id_l, sp_off(c), sp_len(c)); }
    return op_cancel_qr(id_o, id_l, sp_off(c), sp_len(c));
  }
  if (eq_cd(op_o, op_l, S_OP_IMG.off, S_OP_IMG.len)) {
    let v = args_one(ar_o, ar_l, 3);
    let c = v < 0 ? -1 : str_content(v, 2331, 0);
    if (c < 0) { return reply_bad_args(id_o, id_l, op_o, op_l); }
    return op_qr_image(id_o, id_l, sp_off(c), sp_len(c));
  }
  if (eq_cd(op_o, op_l, S_OP_WMEDIA.off, S_OP_WMEDIA.len)) { return op_wa_media(id_o, id_l, sp_mk(ar_o, ar_l), sp_mk(op_o, op_l)); }
  if (eq_cd(op_o, op_l, S_OP_DISC.off, S_OP_DISC.len)) {
    let v = args_one(ar_o, ar_l, 4);
    let a = v < 0 ? -1 : id_value(v);
    if (a < 0) { return reply_bad_args(id_o, id_l, op_o, op_l); }
    return op_disconnect(id_o, id_l, a);
  }
  if (eq_cd(op_o, op_l, S_OP_CAMP.off, S_OP_CAMP.len)) {
    let v = args_one(ar_o, ar_l, 2);
    let a = v < 0 ? -1 : id_value(v);
    if (a < 0) { return reply_bad_args(id_o, id_l, op_o, op_l); }
    let cr = wa_db_bridge::db_camp_start(a);
    wa_db_bridge::db_close();
    if (cr < 0) { return reply_domain(id_o, id_l, M_CAMP_DBERR.off, M_CAMP_DBERR.len); }
    if (cr == 0) { return reply_domain(id_o, id_l, M_CAMP_NOSTART.off, M_CAMP_NOSTART.len); }
    st64le(CP_NEXT, 0);
    return reply_null(id_o, id_l);
  }
  if (eq_cd(op_o, op_l, S_OP_REACT.off, S_OP_REACT.len)) { return op_react(id_o, id_l, ar_o, ar_l); }
  return reply_code(id_o, id_l, ERR_UNSUPPORTED, sp_mk(M_UNSUPPORTED.off, M_UNSUPPORTED.len));
}
