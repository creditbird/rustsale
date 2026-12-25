module tgw_ops;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #499 M4: NDJSON ops + Telegram login state machine of `rsale-tg-worker` (pure Rul, 0 Rust).
// Ops: ping, engine.info, conversationNetwork.{startTelegramQr,startTelegramPhone,submitTelegramCode,submitTelegramPassword,cancelTelegramLogin}.
// Login is a cooperative state machine driven by tick(): handle_line only validates and records the request, tick() performs the
// (blocking, bounded) MTProto call and emits the events. The 2FA password lives only in L_PW and is zeroized right after lg_password;
// it is never written to disk, logged or echoed. The session file is encrypted by tg-rl (AES-IGE+HMAC, 0600).
region mem "tgm.mem" 0 u8 67108864 import;
region io "tgm.io" 1 u8 67108864 import;
region aux "tgm.aux" 2 u8 4096 import;
region sql_h "sqlitx.handles" 3 i64 64 import;
region sql_s "sqlitx.sql" 4 u8 1048576 import;
region sql_b "sqlitx.buf" 5 u8 67108864 import;
region sql_n "sqlitx.null" 6 u8 16 import;
region pxy_buf "pxy.buf" 7 u8 32768 import;
region pxy_st "pxy.st" 8 i64 256 import;

import tg_crypto::rand(4) @mem,io,aux;
import tg_net::unix_now(0) @mem,io,aux;
import tg_net::net_close(0) @mem,io,aux;
import tg_net::net_fd(0) @mem,io,aux;
import tg_tl::tp_find(4) @mem,io,aux;
import tg_tl::tp_span(4) @mem,io,aux;
import tg_client::cl_init(4) @mem,io,aux;
import tg_client::cl_set(4) @mem,io,aux;
import tg_client::cl_opt(4) @mem,io,aux;
import tg_client::cl_session_open(4) @mem,io,aux;
import tg_client::cl_session_close(4) @mem,io,aux;
import tg_client::cl_save(4) @mem,io,aux;
import tg_client::cl_home(4) @mem,io,aux;
import tg_client::cl_dc(4) @mem,io,aux;
import tg_client::cl_key_set(4) @mem,io,aux;
import tg_client::cl_host_override(4) @mem,io,aux;
import tg_client::cl_connect(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_client::cl_pump(4) @mem,io,aux;
import tg_client::cl_ping(4) @mem,io,aux;
import tg_client::cl_reconnect(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_client::cl_rpc_info(4) @mem,io,aux;
import tg_api::ap_init(4) @mem,io,aux;
import tg_api::ap_ob(4) @mem,io,aux;
import tg_api::ap_peer_put(4) @mem,io,aux;
import tg_api::ap_peer_get(4) @mem,io,aux;
import tg_api::ap_catch_up(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_poll(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_ev_count(4) @mem,io,aux;
import tg_api::ap_ev_pop(4) @mem,io,aux;
import tg_api::ap_get_dialogs(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_get_messages(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_send_text(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_up_part(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_send_media(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_file_chunk(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_go_home(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_api::ap_resolve(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_login::lg_qr_step(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_login::lg_qr_url(4) @mem,io,aux;
import tg_login::lg_expires(4) @mem,io,aux;
import tg_login::lg_uid(4) @mem,io,aux;
import tg_login::lg_send_code(4) @mem,io,aux,pxy_buf,pxy_st;
import tg_login::lg_sign_in(4) @mem,io,aux;
import tg_login::lg_probe(4) @mem,io,aux;
import tg_login::lg_password(4) @mem,io,aux;
import tgw_db_bridge::emit_line(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::fs_unlink(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::fs_exists(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_close(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_login_upsert(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_pick_account(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_set_acct_status(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_disconnect_account(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_list_accounts(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_peer_put(4) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_peer_get(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ingest_peer(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ingest_dialog(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ingest_msg(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ingest_del(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ingest_read_out(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_emit_hist_inv(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_emit_acct_inv(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_emit_acct_inv_acc(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_recover(0) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_peek(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_claim(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_complete(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_retry(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_ob_fail(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_att_get(1) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_att_set_local(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_db_bridge::db_cb_trip(3) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tgw_mig::migrate(2) @mem,io,aux,sql_h,sql_s,sql_b,sql_n;
import tg_baked::api_id(0) @none;
import tg_baked::hash_len(0) @none;
import tg_baked::hash_byte(1) @none;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (ro, i, i) -> i32;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_lseek "libc.so.6" "lseek" (i, i, i) -> i64;
ffi c_write_f "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_rename "libc.so.6" "rename" (ro, ro) -> i32;
ffi c_realpath "libc.so.6" "realpath" (nul, mut) -> i64;
ffi c_readlink "libc.so.6" "readlink" (ro, mut, i) -> i64;
ffi c_fstat "libc.so.6" "fstat" (i, mut) -> i32;
ffi c_lstat "libc.so.6" "lstat" (nul, mut) -> i32;
ffi c_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi c_opendir "libc.so.6" "opendir" (nul) -> i64;
ffi c_readdir "libc.so.6" "readdir" (i) -> i64;
ffi c_closedir "libc.so.6" "closedir" (i) -> i32;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_unlinkat "libc.so.6" "unlinkat" (i, nul, i) -> i32;
ffi c_madvise "libc.so.6" "madvise" (mut, i, i) -> i32;
ffi c_socket "libc.so.6" "socket" (i, i, i) -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i) -> i32;
ffi c_bind "libc.so.6" "bind" (i, ro, i) -> i32;
ffi c_listen "libc.so.6" "listen" (i, i) -> i32;
ffi c_accept4 "libc.so.6" "accept4" (i, mut, mut, i) -> i32;
ffi c_getsockname "libc.so.6" "getsockname" (i, mut, mut) -> i32;
ffi c_send "libc.so.6" "send" (i, ro, i, i) -> i64;
ffi c_recv "libc.so.6" "recv" (i, mut, i, i) -> i64;
ffi c_errno_loc "libc.so.6" "__errno_location" () -> i64;

data R_ID0 str "{\"id\":";
data R_OK_NULL str ",\"ok\":null}";
data R_OK_PONG str ",\"ok\":\"pong\"}";
data R_OK_INFO str ",\"ok\":{\"name\":\"rsale-tg-worker\",\"version\":\"0.1.0\",\"protocol\":1}}";
data R_OK_ATT str ",\"ok\":{\"attemptId\":\"";
data R_OK_PH str "\",\"phase\":\"";
data R_OK_END str "\"}}";
data R_ERR_CODE str ",\"err\":{\"code\":";
data R_ERR_MSG str ",\"message\":";
data R_ERR_END str "}}";
data R_ERR_DOM str ",\"err\":";
data R_END str "}";
data S_NULL str "null";
data P_CONNECTING str "connecting";
data P_VERIFYING str "verifying";
data P_IDLE str "idle";

data M_INVALID str "invalid request";
data M_UNSUPPORTED str "unsupported op";
data M_LINE_LONG str "request line of 1048576 bytes or more";
data M_BAD_ID str "id must be a number, string or null (max 128 bytes)";
data M_BAD_ARGS str "invalid arguments for ";

data S_PING str "ping";
data S_INFO str "engine.info";
data S_OP_QR str "conversationNetwork.startTelegramQr";
data S_OP_PHONE str "conversationNetwork.startTelegramPhone";
data S_OP_CODE str "conversationNetwork.submitTelegramCode";
data S_OP_PWD str "conversationNetwork.submitTelegramPassword";
data S_OP_MIG str "telegram.migrateDb";
data S_OP_CANCEL str "conversationNetwork.cancelTelegramLogin";
data S_OP_DISC str "conversationNetwork.disconnectTelegramAccount";
data S_OP_ACCTS1 str "conversationNetwork.telegramAccounts";
data S_OP_ACCTS2 str "telegram.accounts";
data S_OP_SYNC str "telegram.syncNow";
data S_OP_DL str "telegram.downloadMedia";
data S_OP_DL_CN str "conversationNetwork.downloadAttachment";
data S_OP_STREAM str "telegram.streamMedia";
data S_OP_STATUS str "telegram.status";
data K_ACC1 str "channelAccountId";
data K_ACC2 str "channel_account_id";
data K_ATTID1 str "attachmentId";
data K_ATTID2 str "attachment_id";
data K_VARIANT str "variant";
data V_FULL str "full";
data V_THUMB str "thumb";
data R_OK_OBJ str ",\"ok\":";
data R_OK_DISC str ",\"ok\":{\"disconnected\":true}}";
data R_OK_SYNC1 str ",\"ok\":{\"synced\":";
data R_OK_DL1 str ",\"ok\":{\"attachmentId\":";
data R_OK_DL2 str ",\"localPath\":";
data R_OK_DL3 str ",\"mimeType\":";
data R_OK_DL4 str ",\"fileName\":";
data R_OK_DL5 str ",\"sizeBytes\":";
data R_OK_ST1 str ",\"ok\":{\"connected\":";
data R_OK_ST2 str ",\"accountId\":";
data R_OK_ST3 str ",\"userId\":";
data R_OK_ST4 str ",\"floodWaitSec\":";
data T_DISC_FAIL str "Không ngắt được kết nối tài khoản Telegram.";
data T_NOT_CONN str "Tài khoản Telegram chưa kết nối.";
data T_DL_FAIL str "Không tải được tệp đính kèm từ Telegram.";
data T_DL_NOATT str "Không tìm thấy tệp đính kèm Telegram trong cơ sở dữ liệu.";
data T_DL_NOLOC str "Thiếu thông tin vị trí tệp Telegram để tải xuống.";
data T_DL_NOTHUMB str "Tệp này không có ảnh thu nhỏ.";
data T_DL_BIG str "Tệp vượt quá giới hạn 500 MiB của RSale.";
data T_DL_TMO str "Hết thời gian chờ khi tải tệp từ Telegram. Vui lòng thử lại.";
data T_DL_DC str "Lỗi kết nối tới máy chủ dữ liệu (DC) của Telegram. Vui lòng thử lại.";
data T_DL_DCAUTH str "Không xác thực được phiên tải tệp trên máy chủ dữ liệu (DC) của Telegram. Vui lòng thử lại.";
data T_DL_FREF str "Liên kết tệp Telegram đã hết hạn và không thể làm mới. Hãy đồng bộ lại hội thoại rồi thử lại.";
data T_DL_MIG str "Lỗi chuyển máy chủ dữ liệu (DC) của Telegram khi tải tệp.";
data T_DL_DISK str "Không thể lưu tệp đính kèm vào bộ nhớ đệm cục bộ.";
data T_DL_RPC str "Telegram từ chối tải tệp: ";
data R_OK_MIG str ",\"ok\":{\"status\":\"migrated\"}}";
data R_OK_ALREADY str ",\"ok\":{\"status\":\"already\"}}";
data R_OK_NODB str ",\"ok\":{\"status\":\"no-db\"}}";
data T_MG_PATH str "Không xác định được đường dẫn cơ sở dữ liệu RSale; chưa thay đổi gì.";
data T_MG_SCHEMA str "Cơ sở dữ liệu RSale chưa đúng lược đồ mong đợi; chưa thay đổi gì. Hãy cập nhật RSale rồi thử lại.";
data T_MG_BACKUP str "Không tạo được bản sao lưu trước khi nâng cấp cơ sở dữ liệu; đã dừng và chưa thay đổi gì.";
data T_MG_CHECK str "Kiểm tra toàn vẹn sau khi nâng cấp không đạt; đã hoàn tác thay đổi lược đồ ngay trong cơ sở dữ liệu. Bản sao lưu *.pre-telegram-*.bak vẫn nằm cạnh rustsale.db.";
data T_MG_PRE str "Cơ sở dữ liệu RSale không qua được kiểm tra toàn vẹn trước khi nâng cấp; chưa thay đổi gì. Hãy sửa hoặc khôi phục cơ sở dữ liệu rồi thử lại.";
data T_MG_RESTORE str "Nâng cấp lỗi và không khôi phục tự động được. Bản sao lưu *.pre-telegram-*.bak nằm cạnh rustsale.db; hãy liên hệ quản trị viên, đừng chạy tiếp.";
data T_MG_SQL str "Không nâng cấp được cơ sở dữ liệu RSale (cơ sở dữ liệu bận hoặc bị khóa). Thử lại sau.";
data K_ID str "id";
data K_OP str "op";
data K_ARGS str "args";
data K_ATT str "attemptId";
data K_PHONE str "phone";
data K_CODE str "code";
data K_PWD str "password";

data E_QR_HEAD str "{\"event\":\"telegram-qr-code\",\"data\":{\"attemptId\":";
data E_QR_URL str ",\"url\":";
data E_QR_EXP str ",\"expiresInSec\":";
data E_QR_SEQ str ",\"sequence\":";
data E_CODE_HEAD str "{\"event\":\"telegram-code-sent\",\"data\":{\"attemptId\":";
data E_CODE_PHONE str ",\"phone\":\"";
data E_PWD_HEAD str "{\"event\":\"telegram-password-needed\",\"data\":{\"attemptId\":";
data E_PWD_HINT str ",\"hint\":";
data E_PWD_REC str ",\"hasRecovery\":";
data E_PWD_EMAIL str ",\"emailPattern\":";
data E_OK_HEAD str "{\"event\":\"telegram-login-success\",\"data\":{\"attemptId\":";
data E_OK_UID str ",\"userId\":";
data E_OK_PHONE str ",\"phoneNumber\":\"";
data E_OK_SESS str "\",\"sessionFile\":\"tg_";
data E_OK_ACC str ",\"accountId\":";
data E_OK_CHACC str ",\"channelAccountId\":";
data E_OK_EXT str ".tgs\"";
data E_ERR_HEAD str "{\"event\":\"telegram-login-error\",\"data\":{\"attemptId\":";
data E_ERR_MSG str ",\"error\":\"";
data E_ERR_REASON str "\",\"reason\":\"";
data E_ERR_FATAL str "\",\"fatal\":";
data E_FLOOD_HEAD str "{\"event\":\"telegram-flood-wait\",\"data\":{\"attemptId\":";
data E_FLOOD_SEC str ",\"seconds\":";
data E_FLOOD_UNTIL str ",\"until\":";
data E_FLOOD_SCOPE str ",\"scope\":\"";
data E_FLOOD_FATAL str "\",\"fatal\":";
data E_END2 str "}}";
data V_TRUE str "true";
data V_FALSE str "false";

// ---- person-facing texts (Vietnamese; the UI shows them as they are). No quotes / backslashes in any of them. ----
data T_NOCFG str "Chưa cấu hình Telegram (api_id/api_hash). Liên hệ quản trị viên RSale.";
data T_APIBAD str "Cấu hình api_id/api_hash của Telegram không hợp lệ. Liên hệ quản trị viên RSale.";
data T_PHONE_BAD str "Số điện thoại không hợp lệ. Nhập kèm mã quốc gia, ví dụ +84901234567.";
data T_PHONE_BAN str "Số điện thoại này bị Telegram chặn.";
data T_CODE_BAD str "Mã xác nhận không đúng. Kiểm tra lại mã trong ứng dụng Telegram.";
data T_CODE_EXP str "Mã xác nhận đã hết hạn. Hãy bắt đầu lại để nhận mã mới.";
data T_PWD_BAD str "Mật khẩu không đúng. Vui lòng thử lại.";
data T_PWD_STALE str "Telegram đã đổi thông tin mật khẩu. Vui lòng thử lại.";
data T_DUP str "Phiên Telegram này đang được dùng ở nơi khác. RSale đã dừng kết nối và không xóa phiên.";
data T_REVOKED str "Phiên Telegram đã bị thu hồi. Hãy đăng nhập lại.";
data T_NET str "Không kết nối được tới Telegram. Kiểm tra mạng, VPN hoặc tường lửa rồi thử lại.";
data T_TIMEOUT str "Telegram không phản hồi kịp. Thử lại.";
data T_TTL str "Phiên đăng nhập Telegram đã hết hạn. Hãy bắt đầu lại.";
data T_PROTO str "Lỗi giao thức khi nói chuyện với Telegram. Thử lại.";
data T_GENERIC str "Telegram từ chối yêu cầu: ";
data T_FLOOD1 str "Telegram yêu cầu chờ ";
data T_FLOOD2 str " giây trước khi thử lại.";
data T_STALE str "Phiên đăng nhập Telegram không còn hiệu lực. Hãy bắt đầu lại.";
data T_NOT_CODE str "Chưa ở bước nhập mã xác nhận.";
data T_NOT_PWD str "Chưa ở bước nhập mật khẩu hai lớp.";
data T_BUSY str "Đang xử lý yêu cầu trước. Vui lòng đợi.";
data T_ARG_CODE str "Mã xác nhận chỉ gồm chữ số.";
data T_ARG_PHONE str "Số điện thoại không hợp lệ. Nhập kèm mã quốc gia, ví dụ +84901234567.";
data T_ARG_PWD str "Mật khẩu không hợp lệ (1-256 byte).";
data T_UNSUP_ALGO str "Telegram dùng thuật toán mật khẩu mà RSale chưa hỗ trợ.";

data RS_API str "api_config";
data RS_PHONE str "phone_invalid";
data RS_BANNED str "phone_banned";
data RS_CODE str "code_invalid";
data RS_CODE_EXP str "code_expired";
data RS_PWD str "password_invalid";
data RS_DUP str "auth_key_duplicated";
data RS_REVOKED str "session_revoked";
data RS_NET str "network";
data RS_TIMEOUT str "timeout";
data RS_TTL str "expired";
data RS_PROTO str "protocol";
data RS_GENERIC str "rejected";
data SC_START str "start";
data SC_CODE str "code";
data SC_PWD str "password";
data SC_QR str "qr";

data ENV_AID str "RSALE_TG_API_ID";
data ENV_AHASH str "RSALE_TG_API_HASH";
data ENV_AID_LEGACY str "RUSTSALE_TG_API_ID";
data ENV_AHASH_LEGACY str "RUSTSALE_TG_API_HASH";
data ENV_DEV str "RUSTSALE_TG_DEVICE_MODEL";
data ENV_EHOST str "RUSTSALE_TG_EDGE_HOST";
data ENV_EPORT str "RUSTSALE_TG_EDGE_PORT";
data ENV_EKEY str "RUSTSALE_TG_EDGE_KEY";
data N_APIJSON str "/telegram-api.json";
data J_AID str "api_id";
data J_AHASH str "api_hash";
data D_MODEL str "RSale";
data D_SYSVER str "Linux";
data D_APPVER str "0.1.0";
data D_LANG str "en";
data S_TG str "/tg_";
data S_TGS str ".tgs";
data S_KEY str ".key";
data S_LOCK str ".lock";

include "tgw_prelude.wl";
include "tgw_layout.wl";
include "tgw_json.wl";

// ---- worker state words (L_ST) ----
const ST_INIT = 0x00108000;      // 1 = tg client initialised for the current attempt
const ST_PHASE = 0x00108008;
const ST_ACT = 0x00108010;
const ST_ATTLEN = 0x00108018;
const ST_DEADLINE = 0x00108020;  // monotonic ms
const ST_SEQ = 0x00108028;
const ST_QR_EXP = 0x00108030;    // unix s of the current QR token
const ST_QR_NEED = 0x00108038;
const ST_CONN = 0x00108040;      // 1 = TCP connection to a DC is up
const ST_PWLEN = 0x00108048;
const ST_CODELEN = 0x00108050;
const ST_PHLEN = 0x00108058;
const ST_FL_CODE = 0x00108060;   // flood-wait until (monotonic ms) per scope
const ST_FL_PWD = 0x00108068;
const ST_KIND = 0x00108070;      // 1 QR, 2 phone
const ST_SOPEN = 0x00108078;     // 1 = session file open
const ST_SPLEN = 0x00108080;
const ST_NEXTPING = 0x00108088;
const ST_AID = 0x00108090;
const ST_HLEN = 0x00108098;      // api_hash length (32)
const ST_EDGE = 0x001080A0;      // 1 = mock edge configured
const ST_EPORT = 0x001080A8;
const ST_EHLEN = 0x001080B0;
const LG_ATT = 0x00108800;       // attempt id (<= 128 B)
const LG_PHONE = 0x00108880;     // normalised phone, +digits (<= 24 B)
const LG_CODE = 0x001088C0;      // login code digits (<= 12 B)
const C_HASH = 0x00109000;       // api_hash (32 B)
const C_EHOST = 0x00109040;      // mock edge host (<= 120 B)
const C_EKEY = 0x001090C0;       // mock edge key blob (272 B)
const C_TXT = 0x00109200;        // cfg text scratch

const PH_IDLE = 0;
const PH_START = 1;
const PH_QR = 2;
const PH_CODE = 3;
const PH_PWD = 4;
const A_NONE = 0;
const A_START = 1;
const A_CODE = 2;
const A_PWD = 3;
const ERR_INVALID = -100;
const ERR_UNSUPPORTED = -104;
const ERR_LINE_LONG = -106;
const ERR_BAD_ID = -107;
const ERR_INTERNAL = -109;
const QR_TTL_MS = 300000;
const PHONE_TTL_MS = 900000;
const E_RPC = -20;
const E_TIMEOUT = -11;

func now_ms() { return sys_clock(1) / 1000000; }
func i32s(v) {
  let x = v & 0xFFFFFFFF;
  if (x >= 0x80000000) { return x - 0x100000000; }
  return x;
}
// Strict basename check for session filenames from DB: [A-Za-z0-9._-]+.tgs, no leading '.', no '..', no '/', '\', NUL.
func sess_fname_ok(o, n) {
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

// ======================= replies / events =======================
func rp_begin(io_, il) {
  let p = ap_cd(L_RPL, R_ID0.off, R_ID0.len);
  if (il > 0) { return ap_mem(p, io_, il); }
  return ap_cd(p, S_NULL.off, S_NULL.len);
}
func rp_send(p) { return tgw_db_bridge::emit_line(L_RPL, p - L_RPL); }
func reply_lit(io_, il, d, dn) { return rp_send(ap_cd(rp_begin(io_, il), d, dn)); }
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
// "<prefix><n><suffix>" domain error
func reply_domain_n(io_, il, n) {
  let p = ap_cd(rp_begin(io_, il), R_ERR_DOM.off, R_ERR_DOM.len);
  mem[p] = 34; p += 1;
  p = ap_cd(p, T_FLOOD1.off, T_FLOOD1.len);
  p = ap_i(p, n);
  p = ap_cd(p, T_FLOOD2.off, T_FLOOD2.len);
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_END.off, R_END.len));
}
// {"id":X,"ok":{"attemptId":"..","phase":"<phase>"}}
func reply_phase(io_, il, d, dn) {
  let p = ap_cd(rp_begin(io_, il), R_OK_ATT.off, R_OK_ATT.len);
  p = ap_mem(p, LG_ATT, ld64le(ST_ATTLEN));
  p = ap_cd(p, R_OK_PH.off, R_OK_PH.len);
  p = ap_cd(p, d, dn);
  return rp_send(ap_cd(p, R_OK_END.off, R_OK_END.len));
}
export func line_too_long() { return reply_code(0, 0, ERR_LINE_LONG, sp_mk(M_LINE_LONG.off, M_LINE_LONG.len)); }

// event head: <head literal ending with "attemptId":> + "<attempt>"
func ev_open(d, dn) {
  let p = ap_cd(L_RPL, d, dn);
  mem[p] = 34; p += 1;
  p = ap_mem(p, LG_ATT, ld64le(ST_ATTLEN));
  mem[p] = 34;
  return p + 1;
}
func ev_send(p) { return tgw_db_bridge::emit_line(L_RPL, ap_cd(p, E_END2.off, E_END2.len) - L_RPL); }

// ======================= env / config =======================
func cstr_len(o) { let n = 0; while (mem[o + n] != 0) { n += 1; } return n; }
func env_get(d, dn, dst, cap) {
  ap_cd(L_ENV, d, dn);
  mem[L_ENV + dn] = 0;
  let ptr = c_getenv(@mem(L_ENV, dn + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n < 0 || n > cap) { return -2; }
  if (n > 0) { c_memcpy(@mem(dst, n), ptr, n); }
  return n;
}
func hexv(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 97 && c <= 102) { return c - 87; }
  if (c >= 65 && c <= 70) { return c - 55; }
  return -1;
}
func is_hex_str(o, n) {
  let i = 0;
  while (i < n) { if (hexv(mem[o + i]) < 0) { return 0; } i += 1; }
  return 1;
}

// api_id / api_hash precedence:
//   1. env RSALE_TG_API_ID + RSALE_TG_API_HASH (silent compat fallback: RUSTSALE_TG_API_ID + RUSTSALE_TG_API_HASH)
//   2. <data>/telegram-api.json {"api_id":N,"api_hash":".."}
//   3. compile-time baked tg_baked::api_id() + tg_baked::hash_len()/hash_byte()
// Never logged. 0 ok / -1 missing / -2 malformed.
func cfg_from_env_pair(id_d, id_n, hash_d, hash_n) {
  let n = env_get(id_d, id_n, C_TXT, 64);
  let h = env_get(hash_d, hash_n, C_TXT + 64, 64);
  if (n == -2 || h == -2) { zero(C_TXT, 128); return -2; }
  if (n <= 0 && h <= 0) { return -1; }
  if (n > 0 && h == 32) {
    let aid = js_int(C_TXT, n);
    let ok = aid >= 1 && aid <= 2147483647 && is_hex_str(C_TXT + 64, 32);
    if (ok) {
      cpy(C_HASH, C_TXT + 64, 32);
      st64le(ST_AID, aid); st64le(ST_HLEN, 32);
      zero(C_TXT, 128);
      return 0;
    }
  }
  zero(C_TXT, 128);
  return -2;
}
func cfg_from_file() {
  let dl = cstr_len(L_DATA_DIR);
  if (dl <= 0 || dl + N_APIJSON.len + 1 > 4000) { return -1; }
  cpy(L_TMP2, L_DATA_DIR, dl);
  ap_cd(L_TMP2 + dl, N_APIJSON.off, N_APIJSON.len);
  mem[L_TMP2 + dl + N_APIJSON.len] = 0;
  let fd = c_open(@mem(L_TMP2, dl + N_APIJSON.len + 1), 0x80000, 0);
  if (fd < 0) { return -1; }
  let n = c_read(fd, @mem(L_WC, 4096), 4096);
  c_close(fd);
  if (n <= 2 || n >= 4096) { zero(L_WC, 4096); return -2; }
  let e = L_WC + n;
  let p = js_ws(L_WC, e);
  if (p >= e || mem[p] != 123) { zero(L_WC, 4096); return -2; }
  p = js_ws(p + 1, e);
  let out = L_ENV + 3200;
  let aid = -1; let hl = -1;
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { zero(L_WC, 4096); return -2; }
    if (r == 0) { break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    let vo = ld64le(out + 16); let vl = ld64le(out + 24);
    if (eq_cd(ko, kl, J_AID.off, J_AID.len)) { aid = js_int(vo, vl); }
    if (eq_cd(ko, kl, J_AHASH.off, J_AHASH.len) && vl == 34 && mem[vo] == 34 && is_hex_str(vo + 1, 32)) {
      cpy(C_HASH, vo + 1, 32); hl = 32;
    }
    p = ld64le(out + 32);
  }
  zero(L_WC, 4096);
  if (aid < 1 || aid > 2147483647 || hl != 32) { return -2; }
  st64le(ST_AID, aid); st64le(ST_HLEN, 32);
  return 0;
}
func cfg_from_baked() {
  let aid = tg_baked::api_id();
  let hl = tg_baked::hash_len();
  if (aid == 0 && hl == 0) { return -1; }
  if (aid < 1 || aid > 2147483647 || hl != 32) { return -2; }
  let i = 0;
  while (i < 32) {
    mem[C_HASH + i] = tg_baked::hash_byte(i) & 255;
    i += 1;
  }
  if (!is_hex_str(C_HASH, 32)) { zero(C_HASH, 32); return -2; }
  st64le(ST_AID, aid); st64le(ST_HLEN, 32);
  return 0;
}
func cfg_load() {
  let r = cfg_from_env_pair(ENV_AID.off, ENV_AID.len, ENV_AHASH.off, ENV_AHASH.len);
  if (r != -1) { return r; }
  r = cfg_from_env_pair(ENV_AID_LEGACY.off, ENV_AID_LEGACY.len, ENV_AHASH_LEGACY.off, ENV_AHASH_LEGACY.len);
  if (r != -1) { return r; }
  r = cfg_from_file();
  if (r != -1) { return r; }
  return cfg_from_baked();
}
// mock edge (tests only): RUSTSALE_TG_EDGE_HOST / _PORT / _KEY (544 hex chars = key272 installed for DC 1..5).
func edge_load() {
  st64le(ST_EDGE, 0);
  let hn = env_get(ENV_EHOST.off, ENV_EHOST.len, C_EHOST, 100);
  if (hn <= 0) { return 0; }
  let pn = env_get(ENV_EPORT.off, ENV_EPORT.len, C_TXT, 8);
  let port = pn > 0 ? js_int(C_TXT, pn) : -1;
  let kn = env_get(ENV_EKEY.off, ENV_EKEY.len, C_TXT + 64, 600);
  if (port < 1 || port > 65535 || kn != 544) { return -1; }
  let i = 0;
  while (i < 272) {
    let a = hexv(mem[C_TXT + 64 + i * 2]); let b = hexv(mem[C_TXT + 64 + i * 2 + 1]);
    if (a < 0 || b < 0) { return -1; }
    mem[C_EKEY + i] = (a << 4) | b;
    i += 1;
  }
  zero(C_TXT, 700);
  st64le(ST_EDGE, 1); st64le(ST_EPORT, port); st64le(ST_EHLEN, hn);
  return 0;
}
func cfg_apply() {
  cl_set(0, 0, 0, ld64le(ST_AID));
  cl_set(1, C_HASH, 32, 0);
  let n = env_get(ENV_DEV.off, ENV_DEV.len, L_WC, 100);
  if (n <= 0) { n = ap_cd(L_WC, D_MODEL.off, D_MODEL.len) - L_WC; }
  cl_set(2, L_WC, n, 0);
  n = ap_cd(L_WC + 256, D_SYSVER.off, D_SYSVER.len) - (L_WC + 256);
  cl_set(3, L_WC + 256, n, 0);
  n = ap_cd(L_WC + 512, D_APPVER.off, D_APPVER.len) - (L_WC + 512);
  cl_set(4, L_WC + 512, n, 0);
  n = ap_cd(L_WC + 768, D_LANG.off, D_LANG.len) - (L_WC + 768);
  cl_set(5, L_WC + 768, n, 0);
  cl_set(7, L_WC + 768, n, 0);
  return 0;
}

// ======================= attempt / session helpers =======================
func att_char_ok(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 95 || c == 46 || c == 58;
}
func sess_name_char(c) {
  if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 95) { return c; }
  return 95;
}
// <sessions>/tg_<attempt>.tgs -> L_SPATH (NUL-terminated). Returns the length.
func sess_path() {
  let dl = cstr_len(L_SESS_DIR);
  let p = L_SPATH;
  cpy(p, L_SESS_DIR, dl); p += dl;
  p = ap_cd(p, S_TG.off, S_TG.len);
  let al = ld64le(ST_ATTLEN);
  let i = 0;
  while (i < al) { mem[p + i] = sess_name_char(mem[LG_ATT + i]); i += 1; }
  p += al;
  p = ap_cd(p, S_TGS.off, S_TGS.len);
  mem[p] = 0;
  st64le(ST_SPLEN, p - L_SPATH);
  return p - L_SPATH;
}
func unlink_suffix(d, dn) {
  let n = ld64le(ST_SPLEN);
  cpy(L_TMP2, L_SPATH, n);
  let e = ap_cd(L_TMP2 + n, d, dn);
  tgw_db_bridge::fs_unlink(L_TMP2, e - L_TMP2);
  return 0;
}

// Ends the attempt: closes the session + connection, wipes secrets; unlinks the (never authorised) session files unless keep.
func lg_cleanup(keep) {
  if (ld64le(ST_SOPEN) == 1) { cl_session_close(0, 0, 0, 0); st64le(ST_SOPEN, 0); }
  net_close();
  st64le(ST_CONN, 0);
  zero(L_PW, 0x400); zero(L_HINT, 0x400);
  zero(LG_CODE, 16); zero(LG_PHONE, 32);
  if (!keep && ld64le(ST_SPLEN) > 0) {
    tgw_db_bridge::fs_unlink(L_SPATH, ld64le(ST_SPLEN));
    unlink_suffix(S_KEY.off, S_KEY.len);
    unlink_suffix(S_LOCK.off, S_LOCK.len);
  }
  st64le(ST_SPLEN, 0); st64le(ST_PWLEN, 0); st64le(ST_CODELEN, 0); st64le(ST_PHLEN, 0);
  st64le(ST_PHASE, PH_IDLE); st64le(ST_ACT, A_NONE); st64le(ST_INIT, 0);
  st64le(ST_FL_CODE, 0); st64le(ST_FL_PWD, 0);
  return 0;
}

// ======================= login events =======================
func emit_err(md, mn, rsp, fatal) {
  let rd = rsp >> 32; let rn = rsp & 0xFFFFFFFF;
  let p = ev_open(E_ERR_HEAD.off, E_ERR_HEAD.len);
  p = ap_cd(p, E_ERR_MSG.off, E_ERR_MSG.len);
  p = ap_cd(p, md, mn);
  p = ap_cd(p, E_ERR_REASON.off, E_ERR_REASON.len);
  p = ap_cd(p, rd, rn);
  p = ap_cd(p, E_ERR_FATAL.off, E_ERR_FATAL.len);
  if (fatal) { p = ap_cd(p, V_TRUE.off, V_TRUE.len); } else { p = ap_cd(p, V_FALSE.off, V_FALSE.len); }
  ev_send(p);
  if (fatal) { lg_cleanup(0); }
  return 0;
}
// error with the server's error message (uppercase letters, digits, '_' only) appended
func emit_err_generic(msglen) {
  let p = ev_open(E_ERR_HEAD.off, E_ERR_HEAD.len);
  p = ap_cd(p, E_ERR_MSG.off, E_ERR_MSG.len);
  p = ap_cd(p, T_GENERIC.off, T_GENERIC.len);
  let i = 0;
  while (i < msglen && i < 120) {
    let c = mem[L_WC + 24 + i];
    if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95) { mem[p] = c; p += 1; }
    i += 1;
  }
  p = ap_cd(p, E_ERR_REASON.off, E_ERR_REASON.len);
  p = ap_cd(p, RS_GENERIC.off, RS_GENERIC.len);
  p = ap_cd(p, E_ERR_FATAL.off, E_ERR_FATAL.len);
  p = ap_cd(p, V_TRUE.off, V_TRUE.len);
  ev_send(p);
  lg_cleanup(0);
  return 0;
}
func emit_flood(secs, scope_d, scope_n, fatal) {
  let until = unix_now() + secs;
  let p = ev_open(E_FLOOD_HEAD.off, E_FLOOD_HEAD.len);
  p = ap_cd(p, E_FLOOD_SEC.off, E_FLOOD_SEC.len);
  p = ap_i(p, secs);
  p = ap_cd(p, E_FLOOD_UNTIL.off, E_FLOOD_UNTIL.len);
  p = ap_i(p, until);
  p = ap_cd(p, E_FLOOD_SCOPE.off, E_FLOOD_SCOPE.len);
  p = ap_cd(p, scope_d, scope_n);
  p = ap_cd(p, E_FLOOD_FATAL.off, E_FLOOD_FATAL.len);
  if (fatal) { p = ap_cd(p, V_TRUE.off, V_TRUE.len); } else { p = ap_cd(p, V_FALSE.off, V_FALSE.len); }
  ev_send(p);
  if (fatal) { lg_cleanup(0); }
  return 0;
}
func msg_is(d, dn) { return ld64le(L_WC + 16) == dn && eq_cd(L_WC + 24, dn, d, dn); }
func msg_pfx(d, dn) { return ld64le(L_WC + 16) >= dn && eq_cd(L_WC + 24, dn, d, dn); }
data X_FLOOD str "FLOOD_";
data X_PHONE_INV str "PHONE_NUMBER_INVALID";
data X_PHONE_BAN str "PHONE_NUMBER_BANNED";
data X_PHONE_FLOOD str "PHONE_NUMBER_FLOOD";
data X_CODE_INV str "PHONE_CODE_INVALID";
data X_CODE_EMPTY str "PHONE_CODE_EMPTY";
data X_CODE_EXP str "PHONE_CODE_EXPIRED";
data X_PWD_INV str "PASSWORD_HASH_INVALID";
data X_PWD_EMPTY str "PASSWORD_EMPTY";
data X_SRP_ID str "SRP_ID_INVALID";
data X_SRP_CH str "SRP_PASSWORD_CHANGED";
data X_APIID str "API_ID_INVALID";
data X_APIPUB str "API_ID_PUBLISHED_FLOOD";
data X_DUP str "AUTH_KEY_DUPLICATED";
data X_UNREG str "AUTH_KEY_UNREGISTERED";
data X_REVOKED str "SESSION_REVOKED";
data X_FREF str "FILE_REFERENCE_";
data X_FMIG str "FILE_MIGRATE_";
data X_DCINV str "DC_ID_INVALID";

// Maps a failed tg-rl call to a person-facing event. stage: 1 start/send code, 2 sign in with code, 3 2FA password, 4 QR step.
// Wrong code / wrong password / flood waits of the code and password steps keep the attempt alive (non-fatal).
func handle_err(r, stage) {
  if (r == E_RPC) {
    cl_rpc_info(L_WC, 0, 0, 0);
    let code = ld64le(L_WC); let arg = ld64le(L_WC + 8);
    if (code == 420 || msg_pfx(X_FLOOD.off, X_FLOOD.len) || msg_pfx(X_PHONE_FLOOD.off, X_PHONE_FLOOD.len)) {
      let secs = arg;
      if (secs < 1) { secs = 1; }
      if (secs > 86400) { secs = 86400; }
      let nf = stage == 2 || stage == 3;
      if (stage == 2) { st64le(ST_FL_CODE, now_ms() + secs * 1000); }
      if (stage == 3) { st64le(ST_FL_PWD, now_ms() + secs * 1000); }
      if (stage == 2) { return emit_flood(secs, SC_CODE.off, SC_CODE.len, 0); }
      if (stage == 3) { return emit_flood(secs, SC_PWD.off, SC_PWD.len, 0); }
      if (stage == 4) { return emit_flood(secs, SC_QR.off, SC_QR.len, 1); }
      return emit_flood(secs, SC_START.off, SC_START.len, 1);
    }
    if (msg_is(X_PHONE_INV.off, X_PHONE_INV.len)) { return emit_err(T_PHONE_BAD.off, T_PHONE_BAD.len, sp_mk(RS_PHONE.off, RS_PHONE.len), 1); }
    if (msg_is(X_PHONE_BAN.off, X_PHONE_BAN.len)) { return emit_err(T_PHONE_BAN.off, T_PHONE_BAN.len, sp_mk(RS_BANNED.off, RS_BANNED.len), 1); }
    if (msg_is(X_CODE_INV.off, X_CODE_INV.len) || msg_is(X_CODE_EMPTY.off, X_CODE_EMPTY.len)) {
      return emit_err(T_CODE_BAD.off, T_CODE_BAD.len, sp_mk(RS_CODE.off, RS_CODE.len), 0);
    }
    if (msg_is(X_CODE_EXP.off, X_CODE_EXP.len)) { return emit_err(T_CODE_EXP.off, T_CODE_EXP.len, sp_mk(RS_CODE_EXP.off, RS_CODE_EXP.len), 1); }
    if (msg_is(X_PWD_INV.off, X_PWD_INV.len) || msg_is(X_PWD_EMPTY.off, X_PWD_EMPTY.len)) {
      return emit_err(T_PWD_BAD.off, T_PWD_BAD.len, sp_mk(RS_PWD.off, RS_PWD.len), 0);
    }
    if (msg_is(X_SRP_ID.off, X_SRP_ID.len) || msg_is(X_SRP_CH.off, X_SRP_CH.len)) {
      return emit_err(T_PWD_STALE.off, T_PWD_STALE.len, sp_mk(RS_PWD.off, RS_PWD.len), 0);
    }
    if (msg_is(X_APIID.off, X_APIID.len) || msg_is(X_APIPUB.off, X_APIPUB.len)) {
      return emit_err(T_APIBAD.off, T_APIBAD.len, sp_mk(RS_API.off, RS_API.len), 1);
    }
    if (msg_is(X_DUP.off, X_DUP.len)) { return emit_err(T_DUP.off, T_DUP.len, sp_mk(RS_DUP.off, RS_DUP.len), 1); }
    if (msg_is(X_UNREG.off, X_UNREG.len) || msg_is(X_REVOKED.off, X_REVOKED.len)) {
      return emit_err(T_REVOKED.off, T_REVOKED.len, sp_mk(RS_REVOKED.off, RS_REVOKED.len), 1);
    }
    return emit_err_generic(ld64le(L_WC + 16));
  }
  if (r == -10) { return emit_err(T_NET.off, T_NET.len, sp_mk(RS_NET.off, RS_NET.len), 1); }
  if (r == E_TIMEOUT) { return emit_err(T_TIMEOUT.off, T_TIMEOUT.len, sp_mk(RS_TIMEOUT.off, RS_TIMEOUT.len), 1); }
  return emit_err(T_PROTO.off, T_PROTO.len, sp_mk(RS_PROTO.off, RS_PROTO.len), 1);
}

// ======================= login transitions =======================
func on_authorized() {
  cl_save(0, 0, 0, 0);
  let uid = lg_uid(0, 0, 0, 0);
  // Build session basename "tg_<attempt>.tgs" at L_WC+12288
  let sb = L_WC + 12288;
  let sp = sb;
  mem[sp] = 116; mem[sp + 1] = 103; mem[sp + 2] = 95; sp += 3;
  let al = ld64le(ST_ATTLEN);
  let i = 0;
  while (i < al) { mem[sp + i] = sess_name_char(mem[LG_ATT + i]); i += 1; }
  sp += al;
  sp = ap_cd(sp, S_TGS.off, S_TGS.len);
  let sblen = sp - sb;
  mem[sp] = 0;

  // Persist account into rustsale.db when present (never creates a DB if absent)
  let acc_id = 0;
  let dn = ld64le(ST_DBLEN);
  if (dn > 0 && tgw_db_bridge::fs_exists(L_DB_PATH, dn) == 1) {
    tgw_db_bridge::db_close();
    let mr = tgw_mig::migrate(dn, unix_now());
    if (mr == 0 || mr == 1) {
      let phl = ld64le(ST_PHLEN);
      let ph_sp = phl > 0 ? sp_mk(LG_PHONE, phl) : 0;
      let aid = tgw_db_bridge::db_login_upsert(uid, ph_sp, ph_sp, sp_mk(sb, sblen));
      if (aid > 0) { acc_id = aid; }
    }
  }

  let p = ev_open(E_OK_HEAD.off, E_OK_HEAD.len);
  p = ap_cd(p, E_OK_UID.off, E_OK_UID.len);
  p = ap_i(p, uid);
  p = ap_cd(p, E_OK_PHONE.off, E_OK_PHONE.len);
  p = ap_mem(p, LG_PHONE, ld64le(ST_PHLEN));
  p = ap_cd(p, E_OK_SESS.off, E_OK_SESS.len);
  i = 0;
  while (i < al) { mem[p + i] = sess_name_char(mem[LG_ATT + i]); i += 1; }
  p += al;
  p = ap_cd(p, E_OK_EXT.off, E_OK_EXT.len);
  if (acc_id > 0) {
    p = ap_cd(p, E_OK_ACC.off, E_OK_ACC.len);
    p = ap_i(p, acc_id);
    p = ap_cd(p, E_OK_CHACC.off, E_OK_CHACC.len);
    p = ap_i(p, acc_id);
  }
  ev_send(p);
  lg_cleanup(1);
  if (ld64le(ST_LOGIN_ONLY) != 0) {
    tgw_db_bridge::db_close();
    st64le(ST_EXIT_NOW, 1);
  } else if (acc_id > 0) {
    tgw_db_bridge::db_emit_acct_inv_acc(acc_id);
    st64le(SUP_WANT, 1);
  }
  return 0;
}

// 2FA required: read the hint / recovery e-mail pattern from account.getPassword and ask the UI for the password.
func on_pwd_needed() {
  st64le(ST_PHASE, PH_PWD);
  st64le(ST_DEADLINE, now_ms() + PHONE_TTL_MS);
  st64le(ST_NEXTPING, now_ms() + 30000);
  let hl = 0; let el = 0; let rec = 0;
  let r = lg_probe(0, 0, 0, 0);
  if (r >= 0) {
    let h = tp_find(0, 7, 0, 0);
    if (h >= 0) {
      let sp = tp_span(h, 0, 0, 0);
      hl = sp_len(sp);
      if (hl > 255) { hl = sup_utf8_len(sp_off(sp), 255); }
      cpy(L_HINT, sp_off(sp), hl);
    }
    let em = tp_find(0, 8, 0, 0);
    if (em >= 0) {
      let sp2 = tp_span(em, 0, 0, 0);
      el = sp_len(sp2);
      if (el > 120) { el = sup_utf8_len(sp_off(sp2), 120); }
      cpy(L_HINT + 256, sp_off(sp2), el);
    }
    if (tp_find(0, 1, 0, 0) >= 0) { rec = 1; }
  }
  let p = ev_open(E_PWD_HEAD.off, E_PWD_HEAD.len);
  p = ap_cd(p, E_PWD_HINT.off, E_PWD_HINT.len);
  p = ap_jstr(p, L_HINT, hl);
  p = ap_cd(p, E_PWD_REC.off, E_PWD_REC.len);
  if (rec) { p = ap_cd(p, V_TRUE.off, V_TRUE.len); } else { p = ap_cd(p, V_FALSE.off, V_FALSE.len); }
  p = ap_cd(p, E_PWD_EMAIL.off, E_PWD_EMAIL.len);
  p = ap_jstr(p, L_HINT + 256, el);
  ev_send(p);
  return 0;
}

func emit_qr() {
  let ul = lg_qr_url(L_WC + 1024, 0, 0, 0);
  if (ul < 0) { return handle_err(ul, 4); }
  let exp = lg_expires(0, 0, 0, 0);
  st64le(ST_QR_EXP, exp);
  let left = exp - unix_now();
  if (left < 1) { left = 1; }
  let seq = ld64le(ST_SEQ) + 1;
  st64le(ST_SEQ, seq);
  let p = ev_open(E_QR_HEAD.off, E_QR_HEAD.len);
  p = ap_cd(p, E_QR_URL.off, E_QR_URL.len);
  p = ap_jstr(p, L_WC + 1024, ul);
  p = ap_cd(p, E_QR_EXP.off, E_QR_EXP.len);
  p = ap_i(p, left);
  p = ap_cd(p, E_QR_SEQ.off, E_QR_SEQ.len);
  p = ap_i(p, seq);
  ev_send(p);
  return 0;
}

// one exportLoginToken round: 1 = a (new) token to show, 3 = authorised, 4 = 2FA required
func qr_step() {
  st64le(ST_QR_NEED, 0);
  let r = lg_qr_step(15000, 0, 0, 0);
  if (r == 1) { return emit_qr(); }
  if (r == 3) { return on_authorized(); }
  if (r == 4) { return on_pwd_needed(); }
  return handle_err(r, 4);
}

func do_start() {
  let r = cfg_load();
  if (r < 0) { return emit_err(T_NOCFG.off, T_NOCFG.len, sp_mk(RS_API.off, RS_API.len), 1); }
  if (edge_load() < 0) { return emit_err(T_NOCFG.off, T_NOCFG.len, sp_mk(RS_API.off, RS_API.len), 1); }
  r = cl_init(WS, 0, 0, 0);
  if (r < 0) { return handle_err(r, 1); }
  st64le(ST_INIT, 1);
  cfg_apply();
  cl_opt(0, 0, 0, 0);   // FLOOD_WAIT always surfaces (the UI shows the countdown) instead of sleeping inside the call
  let n = sess_path();
  r = cl_session_open(sp_mk(L_SPATH, n), 0, 0, 0);
  if (r < 0) { return handle_err(r, 1); }
  st64le(ST_SOPEN, 1);
  if (ld64le(ST_EDGE) == 1) {
    let q = 1;
    while (q <= 5) { cl_key_set(q, C_EKEY, 0, 0); q += 1; }
    cl_host_override(sp_mk(C_EHOST, ld64le(ST_EHLEN)), ld64le(ST_EPORT), 0, 0);
  }
  let dc = cl_home(-1, 0, 0, 0);
  if (dc < 1 || dc > 5) { dc = 2; cl_home(2, 0, 0, 0); }
  r = cl_connect(dc, 0, 0, 0);
  if (r < 0) { return handle_err(r, 1); }
  st64le(ST_CONN, 1);
  if (ld64le(ST_KIND) == 1) {
    st64le(ST_PHASE, PH_QR);
    st64le(ST_SEQ, 0);
    st64le(ST_QR_EXP, 0);
    return qr_step();
  }
  r = lg_send_code(sp_mk(LG_PHONE, ld64le(ST_PHLEN)), 0, 0, 0);
  if (r == 3) { return on_authorized(); }
  if (r < 0) { return handle_err(r, 1); }
  st64le(ST_PHASE, PH_CODE);
  st64le(ST_NEXTPING, now_ms() + 30000);
  let p = ev_open(E_CODE_HEAD.off, E_CODE_HEAD.len);
  p = ap_cd(p, E_CODE_PHONE.off, E_CODE_PHONE.len);
  p = ap_mem(p, LG_PHONE, ld64le(ST_PHLEN));
  mem[p] = 34; p += 1;
  ev_send(p);
  return 0;
}

func do_code() {
  let r = lg_sign_in(sp_mk(LG_CODE, ld64le(ST_CODELEN)), 0, 0, 0);
  zero(LG_CODE, 16); st64le(ST_CODELEN, 0);
  if (r == 3) { return on_authorized(); }
  if (r == 4) { return on_pwd_needed(); }
  return handle_err(r, 2);
}

// auth.checkPassword (SRP). The plaintext is zeroized as soon as lg_password returns, whatever the outcome.
func do_password() {
  let n = ld64le(ST_PWLEN);
  let r = lg_password(sp_mk(L_PW, n), 0, 0, 0);
  zero(L_PW, 0x400);
  st64le(ST_PWLEN, 0);
  if (r == 3) { return on_authorized(); }
  return handle_err(r, 3);
}

// ======================= tick / lifecycle =======================
// keepalive while the person types the code / password: ping every 30 s, one reconnect attempt when the link is dead
func idle_keepalive(now) {
  if (ld64le(ST_CONN) != 1) { return 0; }
  let r = cl_pump(0, 0, 0, 0);
  if (r < 0 && r != E_TIMEOUT) { return handle_err(-10, 1); }
  if (now >= ld64le(ST_NEXTPING)) {
    st64le(ST_NEXTPING, now + 30000);
    if (cl_ping(5000, 0, 0, 0) < 0) {
      if (cl_reconnect(2, 500, 0, 0) < 0) { return handle_err(-10, 1); }
    }
  }
  return 0;
}
func qr_tick(now) {
  let r = cl_pump(0, 0, 0, 0);
  if (r < 0 && r != E_TIMEOUT) { return handle_err(-10, 4); }
  if (r == 1 || unix_now() >= ld64le(ST_QR_EXP) - 1) { return qr_step(); }
  return 0;
}
include "tgw_sup.wl";
include "tgw_stream.wl";

export func tick(now) {
  let ph = ld64le(ST_PHASE);
  if (ph == PH_IDLE) { return sup_tick(now); }
  stm_tick(now);
  if (now > ld64le(ST_DEADLINE)) { emit_err(T_TTL.off, T_TTL.len, sp_mk(RS_TTL.off, RS_TTL.len), 1); return 0; }
  let act = ld64le(ST_ACT);
  if (act != A_NONE) {
    st64le(ST_ACT, A_NONE);
    if (act == A_START) { do_start(); }
    else if (act == A_CODE) { do_code(); }
    else if (act == A_PWD) { do_password(); }
    return 1;
  }
  if (ph == PH_QR) { qr_tick(now); }
  else if (ph == PH_CODE || ph == PH_PWD) { idle_keepalive(now); }
  return 1;
}
// fd of the Telegram TCP connection (to poll), or -1
export func tg_fd() {
  if (ld64le(ST_CONN) != 1) { return -1; }
  if (ld64le(ST_PHASE) == PH_IDLE && ld64le(SUP_PH) != 1) { return -1; }
  return net_fd();
}
export func poll_fill(base_off) { return stm_poll_fill(base_off); }
export func shutdown() {
  stm_shutdown();
  if (ld64le(ST_PHASE) != PH_IDLE) { lg_cleanup(0); }
  if (ld64le(SUP_PH) != 0) { sup_stop(); }
  tgw_db_bridge::db_close();
  zero(L_PW, 0x400);
  return 0;
}
export func init() {
  zero(L_ST, 0x800);
  zero(L_SUP, 0x400);
  return 0;
}

// ======================= argument validation =======================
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

// Scans the args object. Allowed keys: attemptId(0) phone(1) code(2) password(3); each at most once, values must be JSON strings.
// Value spans (content without quotes) at L_ENV+2048+16*slot (off,len). Returns the bitmask of present keys, or -1.
func args_scan(ao, al) {
  if (ao == 0 || al < 2 || mem[ao] != 123) { return -1; }
  let e = ao + al;
  let out = L_ENV + 3072;
  let mask = 0;
  let p = js_ws(ao + 1, e);
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { return -1; }
    if (r == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    let vo = ld64le(out + 16); let vl = ld64le(out + 24);
    let slot = -1;
    if (eq_cd(ko, kl, K_ATT.off, K_ATT.len)) { slot = 0; }
    else if (eq_cd(ko, kl, K_PHONE.off, K_PHONE.len)) { slot = 1; }
    else if (eq_cd(ko, kl, K_CODE.off, K_CODE.len)) { slot = 2; }
    else if (eq_cd(ko, kl, K_PWD.off, K_PWD.len)) { slot = 3; }
    if (slot < 0 || (mask & (1 << slot)) != 0) { return -1; }
    if (vl < 2 || mem[vo] != 34 || mem[vo + vl - 1] != 34) { return -1; }
    st64le(L_ENV + 2048 + 16 * slot, vo + 1);
    st64le(L_ENV + 2048 + 16 * slot + 8, vl - 2);
    mask = mask | (1 << slot);
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e) { return -1; }
  return mask;
}
func slot_o(s) { return ld64le(L_ENV + 2048 + 16 * s); }
func slot_l(s) { return ld64le(L_ENV + 2048 + 16 * s + 8); }

// attempt id of the args -> LG_ATT / ST_ATTLEN (when set_it) ; 1 ok / 0 invalid. [A-Za-z0-9._:-]{1,128}, no "..".
func att_valid() {
  let o = slot_o(0); let n = slot_l(0);
  if (n < 1 || n > 128) { return 0; }
  let i = 0;
  while (i < n) {
    if (!att_char_ok(mem[o + i])) { return 0; }
    if (mem[o + i] == 46 && i + 1 < n && mem[o + i + 1] == 46) { return 0; }
    i += 1;
  }
  return 1;
}
func att_set() { cpy(LG_ATT, slot_o(0), slot_l(0)); st64le(ST_ATTLEN, slot_l(0)); return 0; }
func att_is_current() {
  return ld64le(ST_PHASE) != PH_IDLE && slot_l(0) == ld64le(ST_ATTLEN) && ceq(slot_o(0), LG_ATT, slot_l(0));
}
// phone -> LG_PHONE as +digits (5..15 digits); separators space - ( ) . are dropped. Returns the length or -1.
func phone_norm() {
  let o = slot_o(1); let n = slot_l(1);
  let w = 0; let digits = 0; let i = 0;
  mem[LG_PHONE] = 43; w = 1;
  while (i < n) {
    let c = mem[o + i];
    if (c >= 48 && c <= 57) {
      if (digits >= 15) { return -1; }
      mem[LG_PHONE + w] = c; w += 1; digits += 1;
    } else if (c == 43 && i == 0) {
    } else if (c == 32 || c == 45 || c == 40 || c == 41 || c == 46) {
    } else { return -1; }
    i += 1;
  }
  if (digits < 5) { return -1; }
  return w;
}
func code_norm() {
  let o = slot_o(2); let n = slot_l(2);
  let w = 0; let i = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c >= 48 && c <= 57) {
      if (w >= 10) { return -1; }
      mem[LG_CODE + w] = c; w += 1;
    } else if (c != 32 && c != 45) { return -1; }
    i += 1;
  }
  if (w < 1) { return -1; }
  return w;
}

// ======================= ops =======================
func begin_attempt(kind) {
  if (ld64le(SUP_PH) != 0) { sup_stop(); }
  if (ld64le(ST_PHASE) != PH_IDLE) { lg_cleanup(0); }
  att_set();
  st64le(ST_KIND, kind);
  st64le(ST_PHASE, PH_START);
  st64le(ST_ACT, A_START);
  st64le(ST_DEADLINE, now_ms() + (kind == 1 ? QR_TTL_MS : PHONE_TTL_MS));
  return 0;
}
func args_scan_cli(ao, al) {
  let m = -1;
  if (ao == 0 || al == 0) {
    if (ld64le(ST_CLI_ATTLEN) > 0) { m = 0; }
  } else {
    m = args_scan(ao, al);
  }
  if (m >= 0 && (m & 1) == 0 && ld64le(ST_CLI_ATTLEN) > 0) {
    st64le(L_ENV + 2048, L_CLI_ATT);
    st64le(L_ENV + 2056, ld64le(ST_CLI_ATTLEN));
    m = m | 1;
  }
  return m;
}
func op_start_qr(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let m = args_scan_cli(ao, al);
  if (m != 1 || !att_valid()) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  begin_attempt(1);
  return reply_phase(id_o, id_l, P_CONNECTING.off, P_CONNECTING.len);
}
func op_start_phone(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let m = args_scan_cli(ao, al);
  if (m != 3 || !att_valid()) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  let pl = phone_norm();
  if (pl < 0) { zero(LG_PHONE, 32); return reply_domain(id_o, id_l, T_ARG_PHONE.off, T_ARG_PHONE.len); }
  // begin_attempt may wipe LG_PHONE (cleanup of a previous attempt): keep a copy
  cpy(L_WC + 8192, LG_PHONE, pl);
  begin_attempt(2);
  cpy(LG_PHONE, L_WC + 8192, pl);
  st64le(ST_PHLEN, pl);
  return reply_phase(id_o, id_l, P_CONNECTING.off, P_CONNECTING.len);
}
func op_submit_code(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let m = args_scan_cli(ao, al);
  if (m != 5 || !att_valid()) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  if (!att_is_current()) { return reply_domain(id_o, id_l, T_STALE.off, T_STALE.len); }
  if (ld64le(ST_PHASE) != PH_CODE || ld64le(ST_ACT) != A_NONE) { return reply_domain(id_o, id_l, T_NOT_CODE.off, T_NOT_CODE.len); }
  let left = (ld64le(ST_FL_CODE) - now_ms() + 999) / 1000;
  if (left > 0) { return reply_domain_n(id_o, id_l, left); }
  let cl = code_norm();
  if (cl < 0) { zero(LG_CODE, 16); return reply_domain(id_o, id_l, T_ARG_CODE.off, T_ARG_CODE.len); }
  st64le(ST_CODELEN, cl);
  st64le(ST_ACT, A_CODE);
  return reply_phase(id_o, id_l, P_VERIFYING.off, P_VERIFYING.len);
}
func op_submit_password(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let m = args_scan_cli(ao, al);
  if (m != 9 || !att_valid()) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  if (!att_is_current()) { return reply_domain(id_o, id_l, T_STALE.off, T_STALE.len); }
  if (ld64le(ST_PHASE) != PH_PWD || ld64le(ST_ACT) != A_NONE) { return reply_domain(id_o, id_l, T_NOT_PWD.off, T_NOT_PWD.len); }
  let left = (ld64le(ST_FL_PWD) - now_ms() + 999) / 1000;
  if (left > 0) { return reply_domain_n(id_o, id_l, left); }
  let vo = slot_o(3); let vl = slot_l(3);
  zero(L_PW, 0x400);
  let n = js_unesc(vo, vl, L_PW, 256);
  // the request line must not keep the password: overwrite the JSON value in place
  let i = 0;
  while (i < vl) { mem[vo + i] = 120; i += 1; }
  if (n < 1) { zero(L_PW, 0x400); return reply_domain(id_o, id_l, T_ARG_PWD.off, T_ARG_PWD.len); }
  st64le(ST_PWLEN, n);
  st64le(ST_ACT, A_PWD);
  return reply_phase(id_o, id_l, P_VERIFYING.off, P_VERIFYING.len);
}
func op_cancel(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let m = args_scan_cli(ao, al);
  if (m != 1 || !att_valid()) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  if (att_is_current()) { lg_cleanup(0); }
  return reply_lit(id_o, id_l, R_OK_NULL.off, R_OK_NULL.len);
}

export func set_paths(sd_len, md_len, db_len) {
  st64le(ST_SDLEN, sd_len);
  st64le(ST_MDLEN, md_len);
  st64le(ST_DBLEN, db_len);
  if (ld64le(ST_LOGIN_ONLY) == 0 && db_len > 0 && tgw_db_bridge::fs_exists(L_DB_PATH, db_len) == 1) {
    st64le(SUP_WANT, 1);
  }
  return 0;
}

// Reads a single positive integer argument matching key k1 or k2. Returns value (>0) or -1.
func arg_pos_int(ao, al, k1, k2) {
  if (ao == 0 || al < 2 || mem[ao] != 123) { return -1; }
  let e = ao + al;
  let out = L_ENV + 3072;
  let p = js_ws(ao + 1, e);
  let val = -1; let seen = 0;
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { return -1; }
    if (r == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    let vo = ld64le(out + 16); let vl = ld64le(out + 24);
    let m1 = eq_cd(ko, kl, sp_off(k1), sp_len(k1));
    let m2 = eq_cd(ko, kl, sp_off(k2), sp_len(k2));
    if (!m1 && !m2) { return -1; }
    if (seen != 0) { return -1; }
    val = js_int(vo, vl);
    if (val < 1) { return -1; }
    seen = 1;
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e || seen == 0) { return -1; }
  return val;
}

func op_disconnect(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let acc = arg_pos_int(ao, al, sp_mk(K_ACC1.off, K_ACC1.len), sp_mk(K_ACC2.off, K_ACC2.len));
  if (acc < 1) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  if (ld64le(SUP_ACC) == acc) { sup_stop(); }
  let fnlen = tgw_db_bridge::db_disconnect_account(acc);
  if (fnlen < 0) { return reply_domain(id_o, id_l, T_DISC_FAIL.off, T_DISC_FAIL.len); }
  if (fnlen > 0) {
    if (!sess_fname_ok(L_TMP1, fnlen)) { return reply_domain(id_o, id_l, T_DISC_FAIL.off, T_DISC_FAIL.len); }
    let sd = ld64le(ST_SDLEN);
    if (sd > 0 && sd + 1 + fnlen < 3900) {
      cpy(L_SPATH, L_SESS_DIR, sd);
      mem[L_SPATH + sd] = 47;
      cpy(L_SPATH + sd + 1, L_TMP1, fnlen);
      st64le(ST_SPLEN, sd + 1 + fnlen);
      tgw_db_bridge::fs_unlink(L_SPATH, ld64le(ST_SPLEN));
      unlink_suffix(S_KEY.off, S_KEY.len);
      unlink_suffix(S_LOCK.off, S_LOCK.len);
      st64le(ST_SPLEN, 0);
    }
  }
  if (ld64le(ST_LOGIN_ONLY) == 0) { st64le(SUP_WANT, 1); }
  return reply_lit(id_o, id_l, R_OK_DISC.off, R_OK_DISC.len);
}

func op_accounts(id_o, id_l) {
  let p = ap_cd(rp_begin(id_o, id_l), R_OK_OBJ.off, R_OK_OBJ.len);
  let n = tgw_db_bridge::db_list_accounts(p, RPL_CAP - (p - L_RPL) - 16);
  if (n < 0) { mem[p] = 91; mem[p + 1] = 93; n = 2; }
  p += n;
  mem[p] = 125; p += 1;
  return rp_send(p);
}

func op_sync_now(id_o, id_l) {
  let now = now_ms();
  if (ld64le(SUP_PH) == 0) { sup_boot(now); }
  if (ld64le(SUP_PH) != 1) { return reply_domain(id_o, id_l, T_NOT_CONN.off, T_NOT_CONN.len); }
  let n1 = sup_sync_dialogs(1);
  if (n1 < 0) { sup_check_rpc_fatal(n1, now); }
  let n2 = ld64le(SUP_PH) == 1 ? sup_catch_up(1) : 0;
  if (n2 < 0) { sup_check_rpc_fatal(n2, now); }
  let tot = (n1 > 0 ? n1 : 0) + (n2 > 0 ? n2 : 0);
  let p = ap_cd(rp_begin(id_o, id_l), R_OK_SYNC1.off, R_OK_SYNC1.len);
  p = ap_i(p, tot);
  return rp_send(ap_cd(p, E_END2.off, E_END2.len));
}

// Parses { attachmentId|attachment_id: <pos_int>, variant?: "full"|"thumb" }.
// Writes variant flag (0=full, 1=thumb) into OB_DL_THUMB; returns att_id in [1, 2^48-1] or -1 on invalid args.
func arg_dl_media(ao, al) {
  if (ao == 0 || al < 2 || mem[ao] != 123) { return -1; }
  let e = ao + al;
  let out = L_ENV + 3072;
  let p = js_ws(ao + 1, e);
  let att_id = -1; let seen_id = 0; let seen_var = 0; let is_thumb = 0;
  while (1) {
    let r = js_next(p, e, out);
    if (r < 0) { return -1; }
    if (r == 0) { p = ld64le(out + 32); break; }
    let ko = ld64le(out); let kl = ld64le(out + 8);
    let vo = ld64le(out + 16); let vl = ld64le(out + 24);
    if (eq_cd(ko, kl, K_ATTID1.off, K_ATTID1.len) || eq_cd(ko, kl, K_ATTID2.off, K_ATTID2.len)) {
      if (seen_id != 0) { return -1; }
      att_id = js_int(vo, vl);
      if (att_id < 1 || att_id >= 0x1000000000000) { return -1; }
      seen_id = 1;
    } else if (eq_cd(ko, kl, K_VARIANT.off, K_VARIANT.len)) {
      if (seen_var != 0) { return -1; }
      if (vl < 2 || mem[vo] != 34 || mem[vo + vl - 1] != 34) { return -1; }
      let so = vo + 1; let sl = vl - 2;
      if (eq_cd(so, sl, V_FULL.off, V_FULL.len)) { is_thumb = 0; }
      else if (eq_cd(so, sl, V_THUMB.off, V_THUMB.len)) { is_thumb = 1; }
      else { return -1; }
      seen_var = 1;
    } else {
      return -1;
    }
    p = ld64le(out + 32);
  }
  if (js_ws(p, e) != e || seen_id == 0) { return -1; }
  st64le(OB_DL_THUMB, is_thumb);
  return att_id;
}

func reply_dl_rpc_generic(id_o, id_l, msglen) {
  let p = ap_cd(rp_begin(id_o, id_l), R_ERR_DOM.off, R_ERR_DOM.len);
  mem[p] = 34; p += 1;
  p = ap_cd(p, T_DL_RPC.off, T_DL_RPC.len);
  let i = 0;
  while (i < msglen && i < 96) {
    let c = mem[L_WC + 24 + i];
    if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95) { mem[p] = c; p += 1; }
    i += 1;
  }
  mem[p] = 46; p += 1;
  mem[p] = 34; p += 1;
  return rp_send(ap_cd(p, R_END.off, R_END.len));
}

func op_download_media(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let att_id = arg_dl_media(ao, al);
  if (att_id < 1) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  let is_thumb = ld64le(OB_DL_THUMB) & 1;
  if (ld64le(SUP_PH) == 0) { sup_boot(now_ms()); }
  if (ld64le(SUP_PH) != 1) { return reply_domain(id_o, id_l, T_NOT_CONN.off, T_NOT_CONN.len); }
  let plen = sup_download_media(att_id, is_thumb);
  if (plen <= 0) {
    let now = now_ms();
    if (plen == -24 || plen == -25) {
      sup_check_rpc_fatal(plen, now);
      return reply_domain(id_o, id_l, T_DUP.off, T_DUP.len);
    }
    if (plen == E_RPC) {
      cl_rpc_info(L_WC, 0, 0, 0);
      let code = ld64le(L_WC); let arg = ld64le(L_WC + 8);
      if (code == 420 || msg_pfx(X_FLOOD.off, X_FLOOD.len)) {
        let secs = arg < 1 ? 1 : (arg > 86400 ? 86400 : arg);
        st64le(SUP_FLOOD, now + secs * 1000);
        return reply_domain_n(id_o, id_l, secs);
      }
      if (msg_is(X_DUP.off, X_DUP.len)) {
        sup_check_rpc_fatal(plen, now);
        return reply_domain(id_o, id_l, T_DUP.off, T_DUP.len);
      }
      if (msg_is(X_UNREG.off, X_UNREG.len) || msg_is(X_REVOKED.off, X_REVOKED.len)) {
        let dl_dc = ld64le(OB_DL_DC);
        let home = cl_home(-1, 0, 0, 0);
        if (dl_dc == 0 || dl_dc == home) {
          sup_check_rpc_fatal(plen, now);
          return reply_domain(id_o, id_l, T_REVOKED.off, T_REVOKED.len);
        }
        return reply_domain(id_o, id_l, T_DL_DCAUTH.off, T_DL_DCAUTH.len);
      }
      if (msg_pfx(X_FREF.off, X_FREF.len)) {
        return reply_domain(id_o, id_l, T_DL_FREF.off, T_DL_FREF.len);
      }
      if (code == 303 || msg_pfx(X_FMIG.off, X_FMIG.len) || msg_is(X_DCINV.off, X_DCINV.len)) {
        return reply_domain(id_o, id_l, T_DL_MIG.off, T_DL_MIG.len);
      }
      return reply_dl_rpc_generic(id_o, id_l, ld64le(L_WC + 16));
    }
    if (plen == -1011) { return reply_domain(id_o, id_l, T_NOT_CONN.off, T_NOT_CONN.len); }
    if (plen == -1012) { return reply_domain(id_o, id_l, T_DL_NOATT.off, T_DL_NOATT.len); }
    if (plen == -1013) { return reply_domain(id_o, id_l, T_DL_NOLOC.off, T_DL_NOLOC.len); }
    if (plen == -1018) { return reply_domain(id_o, id_l, T_DL_NOTHUMB.off, T_DL_NOTHUMB.len); }
    if (plen == -1004) { return reply_domain(id_o, id_l, T_DL_BIG.off, T_DL_BIG.len); }
    if (plen == E_TIMEOUT) {
      sup_sched_reconnect(now);
      return reply_domain(id_o, id_l, T_DL_TMO.off, T_DL_TMO.len);
    }
    if (plen == -10 || plen == -14 || plen == -19) {
      sup_sched_reconnect(now);
      return reply_domain(id_o, id_l, T_DL_DC.off, T_DL_DC.len);
    }
    if (plen == -1014 || plen == -1015 || plen == -1016 || plen == -1017) {
      return reply_domain(id_o, id_l, T_DL_DISK.off, T_DL_DISK.len);
    }
    return reply_domain(id_o, id_l, T_DL_FAIL.off, T_DL_FAIL.len);
  }
  let p = ap_cd(rp_begin(id_o, id_l), R_OK_DL1.off, R_OK_DL1.len);
  p = ap_i(p, att_id);
  p = ap_cd(p, R_OK_DL2.off, R_OK_DL2.len);
  p = ap_jstr(p, L_TMP1, plen);
  let mi = ld64le(OB_DL_MIME);
  p = ap_cd(p, R_OK_DL3.off, R_OK_DL3.len);
  p = ap_jstr(p, sp_off(mi), sp_len(mi));
  let fn = ld64le(OB_DL_FNAME);
  p = ap_cd(p, R_OK_DL4.off, R_OK_DL4.len);
  p = ap_jstr(p, sp_off(fn), sp_len(fn));
  p = ap_cd(p, R_OK_DL5.off, R_OK_DL5.len);
  p = ap_i(p, ld64le(OB_DL_SZ));
  return rp_send(ap_cd(p, E_END2.off, E_END2.len));
}

func op_status(id_o, id_l) {
  let now = now_ms();
  let fl = (ld64le(SUP_FLOOD) - now + 999) / 1000;
  if (fl < 0) { fl = 0; }
  let p = ap_cd(rp_begin(id_o, id_l), R_OK_ST1.off, R_OK_ST1.len);
  if (ld64le(SUP_PH) == 1) { p = ap_cd(p, V_TRUE.off, V_TRUE.len); } else { p = ap_cd(p, V_FALSE.off, V_FALSE.len); }
  p = ap_cd(p, R_OK_ST2.off, R_OK_ST2.len);
  p = ap_i(p, ld64le(SUP_ACC));
  p = ap_cd(p, R_OK_ST3.off, R_OK_ST3.len);
  p = ap_i(p, ld64le(SUP_UID));
  p = ap_cd(p, R_OK_ST4.off, R_OK_ST4.len);
  p = ap_i(p, fl);
  return rp_send(ap_cd(p, E_END2.off, E_END2.len));
}

// telegram.migrateDb: widen the channel CHECK of 4 tables to accept 'telegram' (once; backup first; see tgw_mig.wl)
func op_migrate_db(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  if (al > 0) {
    if (al < 2 || mem[ao] != 123 || mem[ao + al - 1] != 125) { return reply_bad_args(id_o, id_l, op_o, op_l); }
    if (js_ws(ao + 1, ao + al - 1) != ao + al - 1) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  }
  let dn = ld64le(ST_DBLEN);
  if (dn <= 0 || tgw_db_bridge::fs_exists(L_DB_PATH, dn) != 1) { return reply_lit(id_o, id_l, R_OK_NODB.off, R_OK_NODB.len); }
  tgw_db_bridge::db_close();
  let rc = tgw_mig::migrate(dn, unix_now());
  if (rc == 0) { return reply_lit(id_o, id_l, R_OK_MIG.off, R_OK_MIG.len); }
  if (rc == 1) { return reply_lit(id_o, id_l, R_OK_ALREADY.off, R_OK_ALREADY.len); }
  if (rc == -91) { return reply_domain(id_o, id_l, T_MG_PATH.off, T_MG_PATH.len); }
  if (rc == -92) { return reply_domain(id_o, id_l, T_MG_BACKUP.off, T_MG_BACKUP.len); }
  if (rc == -93) { return reply_domain(id_o, id_l, T_MG_SCHEMA.off, T_MG_SCHEMA.len); }
  if (rc == -94) { return reply_domain(id_o, id_l, T_MG_CHECK.off, T_MG_CHECK.len); }
  if (rc == -96) { return reply_domain(id_o, id_l, T_MG_PRE.off, T_MG_PRE.len); }
  if (rc == -95) { return reply_domain(id_o, id_l, T_MG_RESTORE.off, T_MG_RESTORE.len); }
  return reply_domain(id_o, id_l, T_MG_SQL.off, T_MG_SQL.len);
}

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
  if (eq_cd(op_o, op_l, S_OP_QR.off, S_OP_QR.len)) { return op_start_qr(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_PHONE.off, S_OP_PHONE.len)) { return op_start_phone(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_CODE.off, S_OP_CODE.len)) { return op_submit_code(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_PWD.off, S_OP_PWD.len)) { return op_submit_password(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_CANCEL.off, S_OP_CANCEL.len)) { return op_cancel(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_MIG.off, S_OP_MIG.len)) { return op_migrate_db(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_DISC.off, S_OP_DISC.len)) { return op_disconnect(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_ACCTS1.off, S_OP_ACCTS1.len) || eq_cd(op_o, op_l, S_OP_ACCTS2.off, S_OP_ACCTS2.len)) { return op_accounts(id_o, id_l); }
  if (eq_cd(op_o, op_l, S_OP_SYNC.off, S_OP_SYNC.len)) { return op_sync_now(id_o, id_l); }
  if (eq_cd(op_o, op_l, S_OP_DL.off, S_OP_DL.len) || eq_cd(op_o, op_l, S_OP_DL_CN.off, S_OP_DL_CN.len)) { return op_download_media(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_STREAM.off, S_OP_STREAM.len)) { return op_stream_media(id_o, id_l, sp_mk(op_o, op_l), sp_mk(ar_o, ar_l)); }
  if (eq_cd(op_o, op_l, S_OP_STATUS.off, S_OP_STATUS.len)) { return op_status(id_o, id_l); }
  return reply_code(id_o, id_l, ERR_UNSUPPORTED, sp_mk(M_UNSUPPORTED.off, M_UNSUPPORTED.len));
}
