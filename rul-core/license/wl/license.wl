module lic;
cap NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #738: Pure-Rul Google-only License/Auth Engine (`rul-core/license/wl/license.wl`).
// - 5 clean `license.*` ops: status, refresh, signOut, signInWithGoogle, cancelGoogleSignIn.
// - Google OAuth 2.0 PKCE S256 via `lic_oauth.wl` + Supabase GoTrue (`/auth/v1/token`, `/auth/v1/user`, `/auth/v1/logout`).
// - Checks `banned_until` (ISO-8601 UTC > current UTC time) on both PKCE exchange and live refresh.
// - Preserves offline grace (`reason: "offline_grace"`) on transient network/5xx errors without revoking vault session.
// - Strict 401/403 & ban revocation (`sv::delete("license_session")` + zeroize + `license-changed` event).
// - Zero Rust, zero GUI libraries, zero payment/membership/HWID/email-password code or strings.
// - Exported regions (4): lic.cfg (23), lic.state (24), lic.io (25), lic.meta (26).

region b64_in "base64.in" 0 u8 67108864 import;
region b64_out "base64.out" 1 u8 67108864 import;
region j_src "json.src" 2 u8 4194304 import;
region j_tape "json.tape" 3 i64 4194304 import;
region j_stk "json.stack" 4 i64 256 import;
region j_out "json.out" 5 u8 4194304 import;
region tls_slots "tls.slots" 6 i64 256 import;
region tls_cipher "tls.cipher" 7 u8 1048576 import;
region tls_plain "tls.plain" 8 u8 1048576 import;
region tls_str "tls.str" 9 u8 8192 import;
region httpc_tx "httpc.tx" 10 u8 68157440 import;
region httpc_rx "httpc.rx" 11 u8 68157440 import;
region httpc_body "httpc.body" 12 u8 67108864 import;
region httpc_scratch "httpc.scratch" 13 u8 65536 import;
region httpc_meta "httpc.meta" 14 i64 64 import;
region sha_msg "sha256.msg" 15 u8 67108864 import;
region sha_key "sha256.key" 16 u8 65536 import;
region sha_out "sha256.out" 17 u8 4096 import;
region sha_st "sha256.state" 18 i64 256 import;
region sv_cfg "sv.cfg" 19 u8 16384 import;
region sv_name "sv.name" 20 u8 256 import;
region sv_val "sv.val" 21 u8 131072 import;
region sv_meta "sv.meta" 22 i64 64 import;
region lcfg "lic.cfg" 23 u8 32768 export;
region lstate "lic.state" 24 u8 655360 export;
region lio "lic.io" 25 u8 1048576 export;
region lmeta "lic.meta" 26 i64 256 export;

import base64::init(0) @b64_in,b64_out;
import base64::decode_url(3) @b64_in,b64_out;
import json::init(0) @j_src,j_tape,j_stk,j_out;
import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::read_i64(1) @j_src,j_tape;
import json::unescape_str(2) @j_src,j_tape,j_out;
import json::last_status(0) @j_tape;
import tls::init(0) @tls_slots,tls_cipher,tls_plain,tls_str;
import tls::ctx_client_new(1) @tls_slots;
import tls::ctx_free(1) @tls_slots;
import tls::session_new(4) @tls_slots,tls_str;
import tls::feed_ciphertext(3) @tls_slots,tls_cipher;
import tls::drain_ciphertext(3) @tls_slots,tls_cipher;
import tls::handshake_step(1) @tls_slots;
import tls::write_plain(3) @tls_slots,tls_plain;
import tls::read_plain(3) @tls_slots,tls_plain;
import tls::shutdown(1) @tls_slots;
import tls::session_free(1) @tls_slots;
import httpc::init(0) @httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta;
import httpc::span(2) @none;
import httpc::req_begin(3) @httpc_tx,httpc_scratch,httpc_meta;
import httpc::req_add_header(4) @httpc_tx,httpc_scratch,httpc_meta;
import httpc::req_finish(3) @httpc_tx,httpc_body,httpc_meta;
import httpc::resp_reset(0) @httpc_meta;
import httpc::resp_parse(2) @httpc_rx,httpc_body,httpc_meta;
import httpc::resp_status(0) @httpc_meta;
import httpc::resp_body_len(0) @httpc_meta;
import httpc::set_max_body(1) @httpc_meta;
import sha256::init(0) @sha_msg,sha_key,sha_out,sha_st;
import sv::init(0) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::get(1) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::set(2) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::delete(1) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::zero(0) @sv_cfg,sv_name,sv_val,sv_meta;
import baked::url_len(0) @none;
import baked::url_byte(1) @none;
import baked::key_len(0) @none;
import baked::key_byte(1) @none;
import lic_oauth::init(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::shutdown(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::abort_silent(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::listen_fd(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::next_wait_ms(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::start(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::cancel(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::check_timeout(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::accept_and_prepare(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;
import lic_oauth::finish_exchange(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;

ffi c_getaddrinfo "libc.so.6" "getaddrinfo" (nul, nul, ro, mut) -> i32;
ffi c_freeaddrinfo "libc.so.6" "freeaddrinfo" (i) -> void;
ffi c_socket "libc.so.6" "socket" (i, i, i) -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i) -> i32;
ffi c_connect "libc.so.6" "connect" (i, ro, i) -> i32;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_chmod "libc.so.6" "chmod" (nul, i) -> i32;
ffi c_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi c_rename "libc.so.6" "rename" (nul, nul) -> i32;
ffi c_renameat2 "libc.so.6" "renameat2" (i, nul, i, nul, i) -> i32;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;
ffi c_readlink "libc.so.6" "readlink" (nul, mut, i) -> i64;
ffi c_opendir "libc.so.6" "opendir" (nul) -> i64;
ffi c_readdir "libc.so.6" "readdir" (i) -> i64;
ffi c_closedir "libc.so.6" "closedir" (i) -> i32;

// Environment variable names (RSALE_* prioritized, RUSTSALE_* backward-compatible fallback)
data E_BASE_RS str "RSALE_LICENSE_BASE_URL";
data E_BASE_LG str "RUSTSALE_LICENSE_BASE_URL";
data E_URL_RS str "RSALE_SUPABASE_URL";
data E_URL_LG str "RUSTSALE_SUPABASE_URL";
data E_KEY_RS str "RSALE_SUPABASE_ANON_KEY";
data E_KEY_LG str "RUSTSALE_SUPABASE_ANON_KEY";

// URL & config validation literals
data S_HTTPS str "https://";
data S_HTTP str "http://";
data S_443 str "443";
data S_80 str "80";
data S_LOOP_IP str "127.0.0.1";
data S_LOCALHOST str "localhost";
data S_SB_PUB str "sb_publishable_";
data S_SB_SEC str "sb_secret_";
data S_PH_1 str "your-project-ref";
data S_PH_2 str "your_supabase";
data S_PH_3 str "xyzcompany";
data S_ROLE str "role";
data S_ANON str "anon";
data S_HEX_LO str "0123456789abcdef";

// Secret store key
data S_SESS_KEY str "license_session";

// HTTP headers & Supabase GoTrue endpoints
data H_APIKEY str "apikey";
data H_AUTH str "Authorization";
data H_BEARER str "Bearer ";
data H_ACCEPT str "Accept";
data H_APPJSON str "application/json";
data H_CTYPE str "Content-Type";
data P_REFRESH str "/auth/v1/token?grant_type=refresh_token";
data P_USER str "/auth/v1/user";
data P_LOGOUT str "/auth/v1/logout";

// Verification reasons
data R_UNCFG str "unconfigured";
data R_UNAUTH str "unauthenticated";
data R_AUTHED str "authenticated";
data R_OFFLINE str "offline_grace";

// JSON field names
data K_ID str "id";
data K_EMAIL str "email";
data K_REFRESH str "refresh";
data K_AT str "access_token";
data K_RT str "refresh_token";
data K_EXP_AT str "expires_at";
data K_EXP_IN str "expires_in";
data K_USER str "user";
data K_BANNED str "banned_until";

// JSON literals & fragments
data J_TRUE str "true";
data J_FALSE str "false";
data J_NULL str "null";

data F_SNAP_1 str "{\"configured\":";
data F_SNAP_2 str ",\"authenticated\":";
data F_SNAP_3 str ",\"verified\":";
data F_SNAP_4 str ",\"user\":";
data F_SNAP_5 str ",\"verification\":{\"allowed\":";
data F_SNAP_6 str ",\"reason\":";

data F_EV_1 str "{\"event\":\"license-changed\",\"data\":{\"configured\":";
data F_EV_REASON str ",\"reason\":";

data F_USER_1 str "{\"id\":";
data F_USER_2 str ",\"email\":";

data F_SESS_1 str "{\"access_token\":";
data F_SESS_2 str ",\"refresh_token\":";
data F_SESS_3 str ",\"expires_at\":";
data F_SESS_4 str ",\"user\":{\"id\":";

data F_RT_BODY str "{\"refresh_token\":";

// Error messages
data ERR_STATUS_RO str "license.status is read-only; call license.refresh for server verification";
data ERR_UNSUP str "unsupported op";
data ERR_INVALID_UID str "INVALID_USER_ID";
data ERR_UNAUTHED str "LICENSE_UNAUTHENTICATED";
data ERR_INVALID_WS str "INVALID_USER_WORKSPACE";

// RS #740: Per-user workspace preparation & one-time legacy migration literals
data K_USER_ID str "user_id";
data F_WS_1 str "{\"user_id\":";
data F_WS_2 str ",\"data_dir\":";
data F_WS_3 str ",\"migrated\":";
data P_USERS str "users";
data P_MARKER str ".legacy-migrated";
data P_MARKER_TMP str ".legacy-migrated.tmp";
data P_RSALE_DB str "rsale.db";
data P_RSALE_WAL str "rsale.db-wal";
data P_RSALE_SHM str "rsale.db-shm";
data P_OLD_DB str "rustsale.db";
data P_OLD_WAL str "rustsale.db-wal";
data P_OLD_SHM str "rustsale.db-shm";
data P_SECRETS str "secrets";
data P_LIC_SESS_PFX str "license_session";
data P_U_WA str "whatsapp-sessions";
data P_U_TG str "telegram-sessions";
data P_U_ZALO str "zalo";
data P_U_CLIENTS str "local-api-clients.json";
data P_U_AUDIT str "audit.jsonl";
data P_U_AIMG str "allowed-images";
data P_U_AMEDIA str "allowed-media";
data P_U_ASPOOL1 str "attachment-spool";
data P_U_ASPOOL2 str "attachments-spool";
data P_U_EHTML str "email-html-spool";
data P_U_QR str "qr-spool";
data P_U_IMP str "import-spool";
data P_U_BAK str "backup-spool";
data P_U_THUMBS str "thumbs";
data P_U_EXPORTS str "exports";
data P_U_OCACHE str "open-cache";
data P_U_ADMINCAT str "administrative-catalog";

// lic.cfg offsets (32768 B; CFG_URL/CFG_HTTP_PATH/CFG_HTTP_BODY shared with lic_oauth.wl)
const CFG_URL = 0;          // 2048 B
const CFG_HOST = 2048;      // 512 B
const CFG_PORT = 2560;      // 32 B
const CFG_PFX = 2592;       // 1024 B
const CFG_KEY = 3616;       // 2048 B
const CFG_GAI_HINTS = 6688; // 56 B
const CFG_GAI_CUR = 6744;   // 48 B
const CFG_SOCKADDR = 6792;  // 128 B
const CFG_TIMEVAL = 6920;   // 16 B
const CFG_ENV_NAME = 7000;  // 128 B
const CFG_HTTP_PATH = 8192; // 8192 B
const CFG_HTTP_BODY = 16384;// 16384 B

// lic.state offsets (655360 B; lic_oauth.wl owns 524288..655360)
const ST_AT = 0;            // 73728 B
const ST_RT = 73728;        // 16384 B
const ST_UID = 90112;       // 256 B
const ST_EMAIL = 90368;     // 512 B
const ST_REASON = 90880;    // 128 B
const ST_DDIR = 91136;      // 4096 B (baseDataDir)
const ST_WS_USERS = 95232;  // 4096 B (<baseDataDir>/users)
const ST_WS_UDIR = 99328;   // 4096 B (<baseDataDir>/users/<uuid>)
const ST_WS_SRC = 103424;   // 4096 B (migration src path)
const ST_WS_DST = 107520;   // 4096 B (migration dst path)
const ST_WS_TMP = 111616;   // 4096 B (marker/readlink/dirent scratch)
const ST_WS_DNAME = 115712; // 1024 B (dirent name copy)
const ST_WS_SDIR1 = 116736; // 4096 B (<baseDataDir>/secrets)
const ST_WS_SDIR2 = 120832; // 4096 B (<userDir>/secrets)
const ST_LAST_EV = 241088;  // 8192 B
const ST_EV_Q0 = 249280;    // 65536 B
const ST_EV_Q1 = 314816;    // 65536 B
const ST_PERSIST = 380352;  // 90000 B (session JSON / temp unescape)
const ST_SAVED_PATH = 471040; // 8192 B
const ST_SAVED_BODY = 479232; // 16384 B
const ST_GAI_RES = 495616;  // 16 B
const ST_BANNED = 495632;   // 128 B
const ST_NUM_BUF = 495760;  // 64 B
const ST_TMP_UID = 496000;  // 256 B
const ST_TMP_EMAIL = 496256;// 512 B

// lic.io offsets (1048576 B; shared with lic_oauth.wl and license_main.wl)
const IO_ARGS = 0;
const IO_RESP = 524288;
const IO_EV = 786432;

// lic.meta indices (256 i64; 1, 4, 70, 71, 160..171 shared with lic_oauth.wl)
const M_INITED = 0;
const M_CONFIGURED = 1;
const M_IS_HTTPS = 2;
const M_IS_LOOP = 3;
const M_URL_LEN = 4;
const M_HOST_LEN = 5;
const M_PORT_LEN = 6;
const M_PFX_LEN = 7;
const M_KEY_LEN = 8;
const M_TLS_CTX_VER = 9;
const M_TLS_CTX_NOVER = 10;
const M_PORT_DEF = 17;
const M_VERIFIED = 20;
const M_SESS_LOADED = 21;
const M_HAS_SESSION = 22;
const M_AT_LEN = 23;
const M_RT_LEN = 24;
const M_EXPIRES_AT = 25;
const M_UID_LEN = 26;
const M_EMAIL_LEN = 27;
const M_VER_ALLOWED = 30;
const M_VER_REASON_LEN = 31;
const M_LAST_EV_LEN = 62;
const M_EV_QCOUNT = 65;
const M_EV_QLEN0 = 66;
const M_EV_QLEN1 = 67;
const M_OUT_LEN = 70;
const M_ERR_CODE = 71;
const M_HTTP_STATUS = 72;
const M_HTTP_BLEN = 73;
const M_DDIR_LEN = 140;
const M_DDIR_SEP = 141;

// OAuth shared meta indices (written by lic_oauth.wl)
const OA_EXCH_PLEN = 169;
const OA_EXCH_BLEN = 170;
const OA_EV_LEN = 171;

// JSON node kinds
const J_TRUE_KIND = 3;
const J_NUMBER = 4;
const J_STRING = 5;
const J_OBJECT = 7;

func now_unix_sec() {
  return sys_clock(0) / 1000000000;
}

func cfg_zero(off, len) {
  let i = 0;
  while (i < len) { lcfg[off + i] = 0; i += 1; }
  return 0;
}

func st_zero(off, len) {
  let i = 0;
  while (i < len) { lstate[off + i] = 0; i += 1; }
  return 0;
}

func jsrc_zero(len) {
  let i = 0;
  while (i < len) { j_src[i] = 0; i += 1; }
  return 0;
}

func jout_zero(len) {
  let i = 0;
  while (i < len) { j_out[i] = 0; i += 1; }
  return 0;
}

func io_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { lio[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func st_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { lstate[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func cfg_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { lcfg[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func st_ap_i64(dst, val) {
  let p = dst;
  let v = val;
  if (v < 0) { lstate[p] = 45; p += 1; v = 0 - v; }
  if (v == 0) { lstate[p] = 48; return p + 1; }
  let cnt = 0;
  while (v > 0) {
    lstate[ST_NUM_BUF + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    lstate[p] = lstate[ST_NUM_BUF + k];
    p += 1;
    k -= 1;
  }
  return p;
}

func io_ap_jstr_st(dst, src, len) {
  let p = dst;
  lio[p] = 34; p += 1;
  let i = 0;
  while (i < len) {
    let c = lstate[src + i];
    if (c == 34 || c == 92) {
      lio[p] = 92; lio[p + 1] = c; p += 2;
    } else if (c == 10) {
      lio[p] = 92; lio[p + 1] = 110; p += 2;
    } else if (c == 13) {
      lio[p] = 92; lio[p + 1] = 114; p += 2;
    } else if (c == 9) {
      lio[p] = 92; lio[p + 1] = 116; p += 2;
    } else if (c < 32) {
      lio[p] = 92; lio[p + 1] = 117; lio[p + 2] = 48; lio[p + 3] = 48;
      lio[p + 4] = cd[S_HEX_LO.off + ((c >> 4) & 15)];
      lio[p + 5] = cd[S_HEX_LO.off + (c & 15)];
      p += 6;
    } else {
      lio[p] = c; p += 1;
    }
    i += 1;
  }
  lio[p] = 34; p += 1;
  return p;
}

func st_ap_jstr_st(dst, src, len) {
  let p = dst;
  lstate[p] = 34; p += 1;
  let i = 0;
  while (i < len) {
    let c = lstate[src + i];
    if (c == 34 || c == 92) {
      lstate[p] = 92; lstate[p + 1] = c; p += 2;
    } else if (c == 10) {
      lstate[p] = 92; lstate[p + 1] = 110; p += 2;
    } else if (c == 13) {
      lstate[p] = 92; lstate[p + 1] = 114; p += 2;
    } else if (c == 9) {
      lstate[p] = 92; lstate[p + 1] = 116; p += 2;
    } else if (c < 32) {
      lstate[p] = 92; lstate[p + 1] = 117; lstate[p + 2] = 48; lstate[p + 3] = 48;
      lstate[p + 4] = cd[S_HEX_LO.off + ((c >> 4) & 15)];
      lstate[p + 5] = cd[S_HEX_LO.off + (c & 15)];
      p += 6;
    } else {
      lstate[p] = c; p += 1;
    }
    i += 1;
  }
  lstate[p] = 34; p += 1;
  return p;
}

func cfg_ap_jstr_st(dst, src, len) {
  let p = dst;
  lcfg[p] = 34; p += 1;
  let i = 0;
  while (i < len) {
    let c = lstate[src + i];
    if (c == 34 || c == 92) {
      lcfg[p] = 92; lcfg[p + 1] = c; p += 2;
    } else if (c == 10) {
      lcfg[p] = 92; lcfg[p + 1] = 110; p += 2;
    } else if (c == 13) {
      lcfg[p] = 92; lcfg[p + 1] = 114; p += 2;
    } else if (c == 9) {
      lcfg[p] = 92; lcfg[p + 1] = 116; p += 2;
    } else if (c < 32) {
      lcfg[p] = 92; lcfg[p + 1] = 117; lcfg[p + 2] = 48; lcfg[p + 3] = 48;
      lcfg[p + 4] = cd[S_HEX_LO.off + ((c >> 4) & 15)];
      lcfg[p + 5] = cd[S_HEX_LO.off + (c & 15)];
      p += 6;
    } else {
      lcfg[p] = c; p += 1;
    }
    i += 1;
  }
  lcfg[p] = 34; p += 1;
  return p;
}

func cfg_eq_cd(off, ln, koff, klen) {
  if (ln != klen) { return 0; }
  let i = 0;
  while (i < ln) {
    if (lcfg[off + i] != cd[koff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func cfg_starts_cd(off, ln, koff, klen) {
  if (ln < klen) { return 0; }
  return cfg_eq_cd(off, klen, koff, klen);
}

func cfg_contains_cd(off, ln, koff, klen) {
  if (klen == 0) { return 1; }
  if (ln < klen) { return 0; }
  let lim = ln - klen;
  let i = 0;
  while (i <= lim) {
    if (cfg_eq_cd(off + i, klen, koff, klen) == 1) { return 1; }
    i += 1;
  }
  return 0;
}

func jout_eq_cd(off, ln, koff, klen) {
  if (ln != klen) { return 0; }
  let i = 0;
  while (i < ln) {
    if (j_out[off + i] != cd[koff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func st_eq_st(a_off, a_len, b_off, b_len) {
  if (a_len != b_len) { return 0; }
  let i = 0;
  while (i < a_len) {
    if (lstate[a_off + i] != lstate[b_off + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func json_find_key_cd(oidx, koff, klen) {
  let i = 0;
  while (i < klen) { j_out[i] = cd[koff + i]; i += 1; }
  return json::obj_find_key(oidx, 0, klen);
}

// Reads JSON string value of key `koff/klen` from object `oidx` into lstate[doff..doff+cap).
// Returns length (>= 0) on success, or -1 if missing, non-string, or exceeds cap.
func json_get_str_to_st(oidx, koff_len, doff, cap) {
  let koff = (koff_len >> 32) & 4294967295;
  let klen = koff_len & 4294967295;
  let idx = json_find_key_cd(oidx, koff, klen);
  if (idx < 0 || json::node_kind(idx) != J_STRING) { return -1; }
  let n = json::unescape_str(idx, 1024);
  if (n < 0 || n > cap) {
    if (n > 0) {
      let lim = n > 65536 ? 65536 : n;
      let z = 0;
      while (z < lim) { j_out[1024 + z] = 0; z += 1; }
    }
    return -1;
  }
  let i = 0;
  while (i < n) {
    lstate[doff + i] = j_out[1024 + i];
    j_out[1024 + i] = 0;
    i += 1;
  }
  return n;
}

func set_err(code, koff, klen) {
  lmeta[M_ERR_CODE] = code;
  io_ap_cd(IO_RESP, koff, klen);
  lmeta[M_OUT_LEN] = klen;
  return -1;
}

func getenv_to_cfg(koff, klen, doff, cap) {
  cfg_ap_cd(CFG_ENV_NAME, koff, klen);
  lcfg[CFG_ENV_NAME + klen] = 0;
  let ptr = c_getenv(@lcfg(CFG_ENV_NAME, klen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > cap) { return -1; }
  c_memcpy(@lcfg(doff, n), ptr, n);
  return n;
}

// Reads two consecutive ASCII decimal digits at lstate[off..off+2). Returns 0..99 or -1.
func parse_2dig_st(off) {
  let d0 = lstate[off] - 48;
  let d1 = lstate[off + 1] - 48;
  if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9) { return -1; }
  return d0 * 10 + d1;
}

// Parses ISO-8601 UTC / offset timestamp from lstate[off..off+ln) -> returns 1 if strictly > now_unix_sec(), else 0.
// Accepts formats like: "2099-01-01T00:00:00Z", "2027-02-01T12:34:56.789Z", "2027-02-01T12:34:56+00:00", "2027-02-01 12:34:56+07:00".
func is_iso_future_st(off, ln) {
  if (ln < 19) { return 0; }
  if (lstate[off + 4] != 45 || lstate[off + 7] != 45) { return 0; }
  let sep = lstate[off + 10];
  if (sep != 84 && sep != 116 && sep != 32) { return 0; }
  if (lstate[off + 13] != 58 || lstate[off + 16] != 58) { return 0; }

  let yhi = parse_2dig_st(off);
  let ylo = parse_2dig_st(off + 2);
  let mo = parse_2dig_st(off + 5);
  let da = parse_2dig_st(off + 8);
  let hh = parse_2dig_st(off + 11);
  let mi = parse_2dig_st(off + 14);
  let ss = parse_2dig_st(off + 17);
  if (yhi < 0 || ylo < 0 || mo < 1 || mo > 12 || da < 1 || da > 31) { return 0; }
  if (hh < 0 || hh > 23 || mi < 0 || mi > 59 || ss < 0 || ss > 60) { return 0; }

  let y = yhi * 100 + ylo;
  let pos = 19;
  let has_frac_nz = 0;
  if (pos < ln && lstate[off + pos] == 46) {
    pos += 1;
    while (pos < ln && lstate[off + pos] >= 48 && lstate[off + pos] <= 57) {
      if (lstate[off + pos] != 48) { has_frac_nz = 1; }
      pos += 1;
    }
  }

  let tz_delta = 0;
  if (pos < ln) {
    let tc = lstate[off + pos];
    if (tc == 43 || tc == 45) {
      pos += 1;
      if (pos + 2 > ln) { return 0; }
      let tzh = parse_2dig_st(off + pos);
      pos += 2;
      if (pos < ln && lstate[off + pos] == 58) { pos += 1; }
      let tzm = 0;
      if (pos + 2 <= ln) {
        tzm = parse_2dig_st(off + pos);
      }
      if (tzh < 0 || tzh > 23 || tzm < 0 || tzm > 59) { return 0; }
      let off_sec = (tzh * 60 + tzm) * 60;
      tz_delta = tc == 43 ? (0 - off_sec) : off_sec;
    } else if (tc != 90 && tc != 122) {
      return 0;
    }
  }

  // Howard Hinnant civil-to-days since 1970-01-01
  let cy = y;
  if (mo <= 2) { cy -= 1; }
  let era = (cy >= 0 ? cy : cy - 399) / 400;
  let yoe = cy - era * 400;
  let mp = mo > 2 ? mo - 3 : mo + 9;
  let doy = (153 * mp + 2) / 5 + da - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  let days = era * 146097 + doe - 719468;

  let ts = days * 86400 + hh * 3600 + mi * 60 + ss + tz_delta;
  let now = now_unix_sec();
  if (ts > now) { return 1; }
  if (ts == now && has_frac_nz == 1) { return 1; }
  return 0;
}

// Checks whether JSON object `oidx` contains a non-empty `banned_until` string in the future.
func is_banned_in_obj(oidx) {
  let k_ban = (K_BANNED.off << 32) | K_BANNED.len;
  let bl = json_get_str_to_st(oidx, k_ban, ST_BANNED, 120);
  if (bl <= 0) { return 0; }
  let res = is_iso_future_st(ST_BANNED, bl);
  st_zero(ST_BANNED, bl);
  return res;
}

func validate_anon_key_cfg(off, ln, is_loop) {
  if (ln <= 0) { return 0; }
  if (cfg_contains_cd(off, ln, S_SB_SEC.off, S_SB_SEC.len) == 1) { return 0; }
  if (cfg_contains_cd(off, ln, S_PH_1.off, S_PH_1.len) == 1) { return 0; }
  if (cfg_contains_cd(off, ln, S_PH_2.off, S_PH_2.len) == 1) { return 0; }
  if (cfg_contains_cd(off, ln, S_PH_3.off, S_PH_3.len) == 1) { return 0; }
  let i = 0;
  while (i < ln) {
    let c = lcfg[off + i];
    if (c <= 32 || c == 34 || c == 39 || c == 35) { return 0; }
    i += 1;
  }
  if (is_loop == 1) { return 1; }
  if (ln > 15 && cfg_starts_cd(off, ln, S_SB_PUB.off, S_SB_PUB.len) == 1) { return 1; }

  // Must be 3-part JWT with payload.role == "anon"
  let d1 = -1;
  let d2 = -1;
  let dcnt = 0;
  let j = 0;
  while (j < ln) {
    if (lcfg[off + j] == 46) {
      if (dcnt == 0) { d1 = j; }
      if (dcnt == 1) { d2 = j; }
      dcnt += 1;
    }
    j += 1;
  }
  if (dcnt != 2 || d1 <= 0 || d2 - d1 <= 1 || d2 + 1 >= ln) { return 0; }
  let plen = d2 - d1 - 1;
  let k = 0;
  while (k < plen) { b64_in[k] = lcfg[off + d1 + 1 + k]; k += 1; }
  let dec = base64::decode_url(0, plen, 0);
  if (dec <= 0) { return 0; }
  k = 0;
  while (k < dec) { j_src[k] = b64_out[k]; k += 1; }
  let nc = json::parse(dec);
  let ok = 0;
  if (nc > 0 && json::node_kind(0) == J_OBJECT) {
    let ridx = json_find_key_cd(0, S_ROLE.off, S_ROLE.len);
    if (ridx >= 0 && json::node_kind(ridx) == J_STRING) {
      let rl = json::unescape_str(ridx, 1024);
      if (jout_eq_cd(1024, rl, S_ANON.off, S_ANON.len) == 1) { ok = 1; }
    }
  }
  jsrc_zero(dec);
  return ok;
}

func load_supabase_config() {
  lmeta[M_CONFIGURED] = 0;

  // URL precedence: RSALE_LICENSE_BASE_URL -> RUSTSALE_LICENSE_BASE_URL -> RSALE_SUPABASE_URL -> RUSTSALE_SUPABASE_URL -> baked
  let ulen = getenv_to_cfg(E_BASE_RS.off, E_BASE_RS.len, CFG_URL, 2000);
  if (ulen <= 0) { ulen = getenv_to_cfg(E_BASE_LG.off, E_BASE_LG.len, CFG_URL, 2000); }
  if (ulen <= 0) { ulen = getenv_to_cfg(E_URL_RS.off, E_URL_RS.len, CFG_URL, 2000); }
  if (ulen <= 0) { ulen = getenv_to_cfg(E_URL_LG.off, E_URL_LG.len, CFG_URL, 2000); }
  if (ulen <= 0) {
    let bl = baked::url_len();
    if (bl > 0 && bl <= 2000) {
      let bi = 0;
      while (bi < bl) { lcfg[CFG_URL + bi] = baked::url_byte(bi); bi += 1; }
      ulen = bl;
    }
  }
  if (ulen <= 0) { return 0; }

  // Trim leading whitespace and trailing whitespace/slashes
  let s = 0;
  let e = ulen;
  while (s < e && lcfg[CFG_URL + s] <= 32) { s += 1; }
  while (e > s && (lcfg[CFG_URL + e - 1] <= 32 || lcfg[CFG_URL + e - 1] == 47)) { e -= 1; }
  let tlen = e - s;
  if (tlen <= 0) { return 0; }
  if (s > 0) {
    let k = 0;
    while (k < tlen) { lcfg[CFG_URL + k] = lcfg[CFG_URL + s + k]; k += 1; }
  }
  if (cfg_contains_cd(CFG_URL, tlen, S_PH_1.off, S_PH_1.len) == 1) { return 0; }
  if (cfg_contains_cd(CFG_URL, tlen, S_PH_2.off, S_PH_2.len) == 1) { return 0; }
  if (cfg_contains_cd(CFG_URL, tlen, S_PH_3.off, S_PH_3.len) == 1) { return 0; }
  let ci = 0;
  while (ci < tlen) {
    if (lcfg[CFG_URL + ci] <= 32) { return 0; }
    ci += 1;
  }

  let is_https = 0;
  let auth_off = 0;
  if (cfg_starts_cd(CFG_URL, tlen, S_HTTPS.off, S_HTTPS.len) == 1) {
    is_https = 1; auth_off = 8;
  } else if (cfg_starts_cd(CFG_URL, tlen, S_HTTP.off, S_HTTP.len) == 1) {
    is_https = 0; auth_off = 7;
  } else {
    return 0;
  }

  let auth_end = tlen;
  let colon = -1;
  let p = auth_off;
  while (p < tlen) {
    let c = lcfg[CFG_URL + p];
    if (c == 47) { auth_end = p; break; }
    if (c == 64) { return 0; }
    if (c == 58) { colon = p; }
    p += 1;
  }
  let host_end = colon >= 0 ? colon : auth_end;
  let hlen = host_end - auth_off;
  if (hlen <= 0 || hlen > 500) { return 0; }
  let i = 0;
  while (i < hlen) { lcfg[CFG_HOST + i] = lcfg[CFG_URL + auth_off + i]; i += 1; }
  lcfg[CFG_HOST + hlen] = 0;

  let port_def = 1;
  let plen = 0;
  if (colon >= 0) {
    plen = auth_end - colon - 1;
    if (plen <= 0 || plen > 5) { return 0; }
    i = 0;
    while (i < plen) { lcfg[CFG_PORT + i] = lcfg[CFG_URL + colon + 1 + i]; i += 1; }
    lcfg[CFG_PORT + plen] = 0;
    port_def = 0;
  } else if (is_https == 1) {
    cfg_ap_cd(CFG_PORT, S_443.off, S_443.len);
    plen = 3;
    lcfg[CFG_PORT + plen] = 0;
  } else {
    cfg_ap_cd(CFG_PORT, S_80.off, S_80.len);
    plen = 2;
    lcfg[CFG_PORT + plen] = 0;
  }

  let pfx_len = tlen - auth_end;
  if (pfx_len > 1000) { return 0; }
  if (pfx_len > 0) {
    i = 0;
    while (i < pfx_len) { lcfg[CFG_PFX + i] = lcfg[CFG_URL + auth_end + i]; i += 1; }
  }

  let is_loop = 0;
  if (cfg_eq_cd(CFG_HOST, hlen, S_LOOP_IP.off, S_LOOP_IP.len) == 1 ||
      cfg_eq_cd(CFG_HOST, hlen, S_LOCALHOST.off, S_LOCALHOST.len) == 1) {
    is_loop = 1;
  }
  if (is_https == 0 && is_loop == 0) { return 0; }

  // Key precedence: RSALE_SUPABASE_ANON_KEY -> RUSTSALE_SUPABASE_ANON_KEY -> baked
  let klen = getenv_to_cfg(E_KEY_RS.off, E_KEY_RS.len, CFG_KEY, 2000);
  if (klen <= 0) { klen = getenv_to_cfg(E_KEY_LG.off, E_KEY_LG.len, CFG_KEY, 2000); }
  if (klen <= 0) {
    let bkl = baked::key_len();
    if (bkl > 0 && bkl <= 2000) {
      let bi = 0;
      while (bi < bkl) { lcfg[CFG_KEY + bi] = baked::key_byte(bi); bi += 1; }
      klen = bkl;
    }
  }
  if (klen <= 0) { return 0; }

  let ks = 0;
  let ke = klen;
  while (ks < ke && lcfg[CFG_KEY + ks] <= 32) { ks += 1; }
  while (ke > ks && lcfg[CFG_KEY + ke - 1] <= 32) { ke -= 1; }
  klen = ke - ks;
  if (ks > 0 && klen > 0) {
    i = 0;
    while (i < klen) { lcfg[CFG_KEY + i] = lcfg[CFG_KEY + ks + i]; i += 1; }
  }
  if (validate_anon_key_cfg(CFG_KEY, klen, is_loop) != 1) {
    cfg_zero(CFG_KEY, 2048);
    return 0;
  }

  lmeta[M_CONFIGURED] = 1;
  lmeta[M_IS_HTTPS] = is_https;
  lmeta[M_IS_LOOP] = is_loop;
  lmeta[M_URL_LEN] = tlen;
  lmeta[M_HOST_LEN] = hlen;
  lmeta[M_PORT_LEN] = plen;
  lmeta[M_PFX_LEN] = pfx_len;
  lmeta[M_KEY_LEN] = klen;
  lmeta[M_PORT_DEF] = port_def;
  return 1;
}

func cfg_ld32le(off) {
  return lcfg[off] | (lcfg[off + 1] << 8) | (lcfg[off + 2] << 16) | (lcfg[off + 3] << 24);
}

func cfg_ld64le(off) {
  let lo = cfg_ld32le(off);
  let hi = cfg_ld32le(off + 4);
  return lo | (hi << 32);
}

func st_ld64le(off) {
  let lo = lstate[off] | (lstate[off + 1] << 8) | (lstate[off + 2] << 16) | (lstate[off + 3] << 24);
  let hi = lstate[off + 4] | (lstate[off + 5] << 8) | (lstate[off + 6] << 16) | (lstate[off + 7] << 24);
  return lo | (hi << 32);
}

func cfg_st32le(off, v) {
  lcfg[off] = v & 255;
  lcfg[off + 1] = (v >> 8) & 255;
  lcfg[off + 2] = (v >> 16) & 255;
  lcfg[off + 3] = (v >> 24) & 255;
  return 0;
}

func tcp_connect(tsec) {
  cfg_zero(CFG_GAI_HINTS, 56);
  cfg_st32le(CFG_GAI_HINTS + 8, 1); // ai_socktype = SOCK_STREAM
  let hlen = lmeta[M_HOST_LEN];
  let plen = lmeta[M_PORT_LEN];
  let rc = c_getaddrinfo(@lcfg(CFG_HOST, hlen + 1), @lcfg(CFG_PORT, plen + 1), @lcfg(CFG_GAI_HINTS, 48), @lstate(ST_GAI_RES, 8));
  if (rc != 0) { return -1; }
  let head = st_ld64le(ST_GAI_RES);
  if (head == 0) { return -1; }

  cfg_zero(CFG_TIMEVAL, 16);
  cfg_st32le(CFG_TIMEVAL, tsec);

  let cur = head;
  let fd = -1;
  while (cur != 0) {
    c_memcpy(@lcfg(CFG_GAI_CUR, 48), cur, 48);
    let ai_fam = cfg_ld32le(CFG_GAI_CUR + 4);
    let ai_type = cfg_ld32le(CFG_GAI_CUR + 8);
    let ai_proto = cfg_ld32le(CFG_GAI_CUR + 12);
    let ai_alen = cfg_ld32le(CFG_GAI_CUR + 16);
    let ai_addr = cfg_ld64le(CFG_GAI_CUR + 24);
    let ai_next = cfg_ld64le(CFG_GAI_CUR + 40);
    if (ai_alen > 0 && ai_alen <= 128 && ai_addr != 0) {
      let s = c_socket(ai_fam, ai_type, ai_proto);
      if (s >= 0) {
        c_setsockopt(s, 1, 20, @lcfg(CFG_TIMEVAL, 16), 16); // SO_RCVTIMEO
        c_setsockopt(s, 1, 21, @lcfg(CFG_TIMEVAL, 16), 16); // SO_SNDTIMEO
        c_memcpy(@lcfg(CFG_SOCKADDR, ai_alen), ai_addr, ai_alen);
        if (c_connect(s, @lcfg(CFG_SOCKADDR, ai_alen), ai_alen) == 0) {
          fd = s;
          break;
        }
        c_close(s);
      }
    }
    cur = ai_next;
  }
  c_freeaddrinfo(head);
  return fd;
}

func sock_write_all_hc(fd, off, ln) {
  let sent = 0;
  while (sent < ln) {
    let rem = ln - sent;
    let n = c_write(fd, @httpc_tx(off + sent, rem), rem);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func tls_flush_out(fd, sess) {
  while (1) {
    let n = tls::drain_ciphertext(sess, 0, 65536);
    if (n < 0) { return -1; }
    if (n == 0) { break; }
    let sent = 0;
    while (sent < n) {
      let rem = n - sent;
      let w = c_write(fd, @tls_cipher(sent, rem), rem);
      if (w <= 0) { return -1; }
      sent += w;
    }
  }
  return 0;
}

func hc_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { httpc_scratch[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func zero_httpc_tx(len) {
  let i = 0;
  while (i < len) { httpc_tx[i] = 0; i += 1; }
  return 0;
}

// meth: 1=GET, 2=POST; flags bit0: 1=use user access_token Bearer (else anon_key), bit2: 4=short timeout (5s else 15s)
func http_send(meth, plen, blen, flags) {
  lmeta[M_HTTP_STATUS] = 0;
  lmeta[M_HTTP_BLEN] = 0;
  if (lmeta[M_CONFIGURED] != 1) { return -1; }
  if (plen < 1 || plen > 8000) { return -1; }
  if (lcfg[CFG_HTTP_PATH] != 47) { return -1; }
  if (plen >= 2 && lcfg[CFG_HTTP_PATH + 1] == 47) { return -1; }
  let pi = 0;
  while (pi < plen) {
    let c = lcfg[CFG_HTTP_PATH + pi];
    if (c == 10 || c == 13) { return -1; }
    pi += 1;
  }

  let pfx_len = lmeta[M_PFX_LEN];
  let i = 0;
  while (i < pfx_len) { httpc_scratch[i] = lcfg[CFG_PFX + i]; i += 1; }
  i = 0;
  while (i < plen) { httpc_scratch[pfx_len + i] = lcfg[CFG_HTTP_PATH + i]; i += 1; }
  let full_plen = pfx_len + plen;

  let hlen = lmeta[M_HOST_LEN];
  i = 0;
  while (i < hlen) { httpc_scratch[16384 + i] = lcfg[CFG_HOST + i]; i += 1; }
  let hval_len = hlen;
  if (lmeta[M_PORT_DEF] == 0) {
    httpc_scratch[16384 + hval_len] = 58;
    hval_len += 1;
    let port_len = lmeta[M_PORT_LEN];
    i = 0;
    while (i < port_len) { httpc_scratch[16384 + hval_len + i] = lcfg[CFG_PORT + i]; i += 1; }
    hval_len += port_len;
  }

  if (httpc::req_begin(meth, httpc::span(0, full_plen), httpc::span(16384, hval_len)) < 0) {
    return -1;
  }

  // apikey header
  let klen = lmeta[M_KEY_LEN];
  hc_ap_cd(24576, H_APIKEY.off, H_APIKEY.len);
  i = 0;
  while (i < klen) { httpc_scratch[24832 + i] = lcfg[CFG_KEY + i]; i += 1; }
  httpc::req_add_header(24576, H_APIKEY.len, 24832, klen);

  // Authorization: Bearer <access_token | anon_key>
  hc_ap_cd(24576, H_AUTH.off, H_AUTH.len);
  hc_ap_cd(24832, H_BEARER.off, H_BEARER.len);
  let bt_len = 0;
  if ((flags & 1) != 0) {
    let at_len = lmeta[M_AT_LEN];
    i = 0;
    while (i < at_len) { httpc_scratch[24839 + i] = lstate[ST_AT + i]; i += 1; }
    bt_len = 7 + at_len;
  } else {
    i = 0;
    while (i < klen) { httpc_scratch[24839 + i] = lcfg[CFG_KEY + i]; i += 1; }
    bt_len = 7 + klen;
  }
  httpc::req_add_header(24576, H_AUTH.len, 24832, bt_len);
  i = 0;
  while (i < bt_len) { httpc_scratch[24832 + i] = 0; i += 1; }

  // Accept: application/json
  hc_ap_cd(24576, H_ACCEPT.off, H_ACCEPT.len);
  hc_ap_cd(24832, H_APPJSON.off, H_APPJSON.len);
  httpc::req_add_header(24576, H_ACCEPT.len, 24832, H_APPJSON.len);

  if (blen > 0) {
    hc_ap_cd(24576, H_CTYPE.off, H_CTYPE.len);
    hc_ap_cd(24832, H_APPJSON.off, H_APPJSON.len);
    httpc::req_add_header(24576, H_CTYPE.len, 24832, H_APPJSON.len);
    i = 0;
    while (i < blen) { httpc_body[i] = lcfg[CFG_HTTP_BODY + i]; i += 1; }
  }

  let req_len = httpc::req_finish(0, blen, 0);
  if (blen > 0) {
    cfg_zero(CFG_HTTP_BODY, blen);
    i = 0;
    while (i < blen) { httpc_body[i] = 0; i += 1; }
  }
  if (req_len <= 0) { return -1; }

  let tsec = (flags & 4) != 0 ? 5 : 15;
  let fd = tcp_connect(tsec);
  if (fd < 0) {
    zero_httpc_tx(req_len);
    return -1;
  }

  httpc::resp_reset();
  let rx_len = 0;
  let ok = 0;

  if (lmeta[M_IS_HTTPS] == 0) {
    let wr = sock_write_all_hc(fd, 0, req_len);
    zero_httpc_tx(req_len);
    if (wr == 0) {
      while (rx_len < 1100000) {
        let rcap = 1100000 - rx_len;
        if (rcap > 32768) { rcap = 32768; }
        let nr = c_read(fd, @httpc_rx(rx_len, rcap), rcap);
        if (nr < 0) { break; }
        if (nr == 0) {
          if (httpc::resp_status() > 0) { ok = 1; }
          break;
        }
        rx_len += nr;
        let pr = httpc::resp_parse(rx_len, 0);
        if (pr > 0) { ok = 1; break; }
        if (pr < 0) { break; }
      }
    }
  } else {
    let ctx = lmeta[M_IS_LOOP] == 1 ? lmeta[M_TLS_CTX_NOVER] : lmeta[M_TLS_CTX_VER];
    i = 0;
    while (i < hlen) { tls_str[i] = lcfg[CFG_HOST + i]; i += 1; }
    let sess = tls::session_new(ctx, 0, 0, hlen);
    if (sess >= 0) {
      let hs_ok = 0;
      while (1) {
        let hs = tls::handshake_step(sess);
        if (tls_flush_out(fd, sess) < 0) { break; }
        if (hs == 1) { hs_ok = 1; break; }
        if (hs < 0) { break; }
        let nr = c_read(fd, @tls_cipher(0, 16384), 16384);
        if (nr <= 0) { break; }
        if (tls::feed_ciphertext(sess, 0, nr) < 0) { break; }
      }
      let tx_ok = 0;
      if (hs_ok == 1) {
        let tx_pos = 0;
        tx_ok = 1;
        while (tx_pos < req_len) {
          let chk = req_len - tx_pos;
          if (chk > 16384) { chk = 16384; }
          i = 0;
          while (i < chk) { tls_plain[i] = httpc_tx[tx_pos + i]; i += 1; }
          let wn = tls::write_plain(sess, 0, chk);
          i = 0;
          while (i < chk) { tls_plain[i] = 0; i += 1; }
          if (wn <= 0) { tx_ok = 0; break; }
          if (tls_flush_out(fd, sess) < 0) { tx_ok = 0; break; }
          tx_pos += wn;
        }
      }
      zero_httpc_tx(req_len);
      if (tx_ok == 1) {
        while (rx_len < 1100000) {
          let stop_outer = 0;
          while (1) {
            let np = tls::read_plain(sess, 0, 32768);
            if (np > 0) {
              if (rx_len + np > 1100000) {
                i = 0; while (i < np) { tls_plain[i] = 0; i += 1; }
                stop_outer = 1;
                break;
              }
              i = 0;
              while (i < np) { httpc_rx[rx_len + i] = tls_plain[i]; tls_plain[i] = 0; i += 1; }
              rx_len += np;
              let pr = httpc::resp_parse(rx_len, 0);
              if (pr > 0) { ok = 1; stop_outer = 1; break; }
              if (pr < 0) { stop_outer = 1; break; }
            } else if (np == -1) {
              if (httpc::resp_status() > 0) { ok = 1; }
              stop_outer = 1;
              break;
            } else if (np < -1) {
              stop_outer = 1;
              break;
            } else {
              break;
            }
          }
          if (stop_outer == 1) { break; }
          let nr = c_read(fd, @tls_cipher(0, 16384), 16384);
          if (nr <= 0) {
            if (httpc::resp_status() > 0) { ok = 1; }
            break;
          }
          if (tls::feed_ciphertext(sess, 0, nr) < 0) { break; }
        }
      }
      tls::shutdown(sess);
      tls::session_free(sess);
    } else {
      zero_httpc_tx(req_len);
    }
  }

  c_close(fd);
  if (ok != 1) { return -1; }
  let status = httpc::resp_status();
  if (status >= 300 && status < 400) { return -1; }
  let rblen = httpc::resp_body_len();
  if (rblen > 1048576) { return -1; }
  lmeta[M_HTTP_STATUS] = status;
  lmeta[M_HTTP_BLEN] = rblen;
  return status;
}

func queue_event_from_io(off, ln) {
  let i = 0;
  if (lmeta[M_EV_QCOUNT] == 0) {
    while (i < ln) { lstate[ST_EV_Q0 + i] = lio[off + i]; i += 1; }
    lmeta[M_EV_QLEN0] = ln;
    lmeta[M_EV_QCOUNT] = 1;
  } else {
    while (i < ln) { lstate[ST_EV_Q1 + i] = lio[off + i]; i += 1; }
    lmeta[M_EV_QLEN1] = ln;
    lmeta[M_EV_QCOUNT] = 2;
  }
  return 0;
}

func set_ver(allowed, koff, klen) {
  lmeta[M_VER_ALLOWED] = allowed;
  let authed = lmeta[M_HAS_SESSION] == 1 ? 1 : 0;
  lmeta[M_VERIFIED] = (authed == 1 && allowed == 1) ? 1 : 0;
  st_ap_cd(ST_REASON, koff, klen);
  lmeta[M_VER_REASON_LEN] = klen;
  return 0;
}

func io_ap_bool(p, flag) {
  if (flag == 1) { return io_ap_cd(p, J_TRUE.off, J_TRUE.len); }
  return io_ap_cd(p, J_FALSE.off, J_FALSE.len);
}

func io_ap_user_or_null(p) {
  if (lmeta[M_HAS_SESSION] == 1) {
    p = io_ap_cd(p, F_USER_1.off, F_USER_1.len);
    p = io_ap_jstr_st(p, ST_UID, lmeta[M_UID_LEN]);
    p = io_ap_cd(p, F_USER_2.off, F_USER_2.len);
    p = io_ap_jstr_st(p, ST_EMAIL, lmeta[M_EMAIL_LEN]);
    lio[p] = 125; p += 1;
    return p;
  }
  return io_ap_cd(p, J_NULL.off, J_NULL.len);
}

// Emits {"event":"license-changed","data":{"configured":...,"authenticated":...,"verified":...,"reason":...,"user":...|null}}\n
func emit_license_changed_if_changed() {
  let authed = lmeta[M_HAS_SESSION] == 1 ? 1 : 0;
  let verified = (authed == 1 && lmeta[M_VER_ALLOWED] == 1) ? 1 : 0;
  lmeta[M_VERIFIED] = verified;

  let p = io_ap_cd(IO_EV, F_EV_1.off, F_EV_1.len);
  p = io_ap_bool(p, lmeta[M_CONFIGURED]);
  p = io_ap_cd(p, F_SNAP_2.off, F_SNAP_2.len);
  p = io_ap_bool(p, authed);
  p = io_ap_cd(p, F_SNAP_3.off, F_SNAP_3.len);
  p = io_ap_bool(p, verified);
  p = io_ap_cd(p, F_EV_REASON.off, F_EV_REASON.len);
  p = io_ap_jstr_st(p, ST_REASON, lmeta[M_VER_REASON_LEN]);
  p = io_ap_cd(p, F_SNAP_4.off, F_SNAP_4.len);
  p = io_ap_user_or_null(p);
  lio[p] = 125; lio[p + 1] = 125; lio[p + 2] = 10; p += 3;

  let ln = p - IO_EV;
  let same = 0;
  if (ln == lmeta[M_LAST_EV_LEN]) {
    same = 1;
    let i = 0;
    while (i < ln) {
      if (lio[IO_EV + i] != lstate[ST_LAST_EV + i]) { same = 0; break; }
      i += 1;
    }
  }
  if (same == 0) {
    if (ln <= 8000) {
      let i = 0;
      while (i < ln) { lstate[ST_LAST_EV + i] = lio[IO_EV + i]; i += 1; }
      lmeta[M_LAST_EV_LEN] = ln;
    }
    queue_event_from_io(IO_EV, ln);
  }
  return 0;
}

// Writes {"configured":...,"authenticated":...,"verified":...,"user":...|null,"verification":{"allowed":...,"reason":...}}
func write_snapshot_to_io() {
  let authed = lmeta[M_HAS_SESSION] == 1 ? 1 : 0;
  let allowed = lmeta[M_VER_ALLOWED] == 1 ? 1 : 0;
  let verified = (authed == 1 && allowed == 1) ? 1 : 0;
  lmeta[M_VERIFIED] = verified;

  let p = io_ap_cd(IO_RESP, F_SNAP_1.off, F_SNAP_1.len);
  p = io_ap_bool(p, lmeta[M_CONFIGURED]);
  p = io_ap_cd(p, F_SNAP_2.off, F_SNAP_2.len);
  p = io_ap_bool(p, authed);
  p = io_ap_cd(p, F_SNAP_3.off, F_SNAP_3.len);
  p = io_ap_bool(p, verified);
  p = io_ap_cd(p, F_SNAP_4.off, F_SNAP_4.len);
  p = io_ap_user_or_null(p);
  p = io_ap_cd(p, F_SNAP_5.off, F_SNAP_5.len);
  p = io_ap_bool(p, allowed);
  p = io_ap_cd(p, F_SNAP_6.off, F_SNAP_6.len);
  p = io_ap_jstr_st(p, ST_REASON, lmeta[M_VER_REASON_LEN]);
  lio[p] = 125; lio[p + 1] = 125; p += 2;

  let ln = p - IO_RESP;
  lmeta[M_OUT_LEN] = ln;
  return ln;
}

func sv_put_key() {
  let i = 0;
  while (i < S_SESS_KEY.len) { sv_name[i] = cd[S_SESS_KEY.off + i]; i += 1; }
  return S_SESS_KEY.len;
}

func load_session_if_needed() {
  if (lmeta[M_SESS_LOADED] == 1) { return lmeta[M_HAS_SESSION]; }
  lmeta[M_SESS_LOADED] = 1;
  lmeta[M_HAS_SESSION] = 0;

  let klen = sv_put_key();
  let slen = sv::get(klen);
  if (slen <= 0) {
    sv::zero();
    return 0;
  }
  let i = 0;
  while (i < slen) { j_src[i] = sv_val[i]; i += 1; }
  sv::zero();

  let nc = json::parse(slen);
  if (nc <= 0 || json::node_kind(0) != J_OBJECT) {
    jsrc_zero(slen);
    return 0;
  }

  let k_at = (K_AT.off << 32) | K_AT.len;
  let k_rt = (K_RT.off << 32) | K_RT.len;
  let k_id = (K_ID.off << 32) | K_ID.len;
  let k_em = (K_EMAIL.off << 32) | K_EMAIL.len;

  let at_l = json_get_str_to_st(0, k_at, ST_AT, 70000);
  let rt_l = json_get_str_to_st(0, k_rt, ST_RT, 16000);
  let uid_l = -1;
  let em_l = -1;
  let uidx = json_find_key_cd(0, K_USER.off, K_USER.len);
  if (uidx >= 0 && json::node_kind(uidx) == J_OBJECT) {
    uid_l = json_get_str_to_st(uidx, k_id, ST_UID, 250);
    em_l = json_get_str_to_st(uidx, k_em, ST_EMAIL, 500);
  }

  let exp_at = -1;
  let eidx = json_find_key_cd(0, K_EXP_AT.off, K_EXP_AT.len);
  if (eidx >= 0 && json::node_kind(eidx) == J_NUMBER) {
    let ev = json::read_i64(eidx);
    if (json::last_status() == 0) { exp_at = ev; }
  }
  jsrc_zero(slen);

  if (at_l <= 0 || uid_l <= 0) {
    st_zero(ST_AT, 90880);
    return 0;
  }
  lmeta[M_AT_LEN] = at_l;
  lmeta[M_RT_LEN] = rt_l > 0 ? rt_l : 0;
  lmeta[M_EXPIRES_AT] = exp_at;
  lmeta[M_UID_LEN] = uid_l;
  lmeta[M_EMAIL_LEN] = em_l > 0 ? em_l : 0;
  lmeta[M_HAS_SESSION] = 1;
  return 1;
}

func persist_session() {
  let p = st_ap_cd(ST_PERSIST, F_SESS_1.off, F_SESS_1.len);
  p = st_ap_jstr_st(p, ST_AT, lmeta[M_AT_LEN]);
  if (lmeta[M_RT_LEN] > 0) {
    p = st_ap_cd(p, F_SESS_2.off, F_SESS_2.len);
    p = st_ap_jstr_st(p, ST_RT, lmeta[M_RT_LEN]);
  }
  if (lmeta[M_EXPIRES_AT] >= 0) {
    p = st_ap_cd(p, F_SESS_3.off, F_SESS_3.len);
    p = st_ap_i64(p, lmeta[M_EXPIRES_AT]);
  }
  p = st_ap_cd(p, F_SESS_4.off, F_SESS_4.len);
  p = st_ap_jstr_st(p, ST_UID, lmeta[M_UID_LEN]);
  p = st_ap_cd(p, F_USER_2.off, F_USER_2.len);
  p = st_ap_jstr_st(p, ST_EMAIL, lmeta[M_EMAIL_LEN]);
  lstate[p] = 125; lstate[p + 1] = 125; p += 2;

  let ln = p - ST_PERSIST;
  if (ln > 90000) {
    st_zero(ST_PERSIST, ln);
    return -1;
  }
  let klen = sv_put_key();
  let i = 0;
  while (i < ln) {
    sv_val[i] = lstate[ST_PERSIST + i];
    lstate[ST_PERSIST + i] = 0;
    i += 1;
  }
  let rc = sv::set(klen, ln);
  sv::zero();
  if (rc == 0 || rc == -5) { return 0; }
  return -1;
}

func handle_session_revoked() {
  st_zero(ST_AT, 90880);
  lmeta[M_HAS_SESSION] = 0;
  lmeta[M_SESS_LOADED] = 1;
  lmeta[M_AT_LEN] = 0;
  lmeta[M_RT_LEN] = 0;
  lmeta[M_EXPIRES_AT] = -1;
  lmeta[M_UID_LEN] = 0;
  lmeta[M_EMAIL_LEN] = 0;
  if (lmeta[M_CONFIGURED] == 1) {
    set_ver(0, R_UNAUTH.off, R_UNAUTH.len);
  } else {
    set_ver(0, R_UNCFG.off, R_UNCFG.len);
  }
  let klen = sv_put_key();
  sv::delete(klen);
  sv::zero();
  emit_license_changed_if_changed();
  return 0;
}

// Returns 0 on success, -1 on revoked (400/401/403 or missing token), -2 on transient error.
func refresh_access_token() {
  let rt_len = lmeta[M_RT_LEN];
  if (rt_len <= 0) {
    handle_session_revoked();
    return -1;
  }
  let bp = cfg_ap_cd(CFG_HTTP_BODY, F_RT_BODY.off, F_RT_BODY.len);
  bp = cfg_ap_jstr_st(bp, ST_RT, rt_len);
  lcfg[bp] = 125; bp += 1;
  let blen = bp - CFG_HTTP_BODY;

  cfg_ap_cd(CFG_HTTP_PATH, P_REFRESH.off, P_REFRESH.len);
  let status = http_send(2, P_REFRESH.len, blen, 0);
  if (status < 0) { return -2; }
  if (status == 400 || status == 401 || status == 403) {
    handle_session_revoked();
    return -1;
  }
  if (status < 200 || status >= 300) { return -2; }

  let rblen = lmeta[M_HTTP_BLEN];
  if (rblen <= 0 || rblen > 524288) { return -2; }
  let i = 0;
  while (i < rblen) {
    j_src[i] = httpc_body[i];
    httpc_body[i] = 0;
    i += 1;
  }

  let nc = json::parse(rblen);
  if (nc <= 0 || json::node_kind(0) != J_OBJECT) {
    jsrc_zero(rblen);
    return -2;
  }

  let k_at = (K_AT.off << 32) | K_AT.len;
  let k_rt = (K_RT.off << 32) | K_RT.len;
  let new_at = json_get_str_to_st(0, k_at, ST_PERSIST, 70000);
  if (new_at <= 0) {
    jsrc_zero(rblen);
    handle_session_revoked();
    return -1;
  }
  i = 0;
  while (i < new_at) { lstate[ST_AT + i] = lstate[ST_PERSIST + i]; lstate[ST_PERSIST + i] = 0; i += 1; }
  lmeta[M_AT_LEN] = new_at;

  let new_rt = json_get_str_to_st(0, k_rt, ST_PERSIST, 16000);
  if (new_rt > 0) {
    i = 0;
    while (i < new_rt) { lstate[ST_RT + i] = lstate[ST_PERSIST + i]; lstate[ST_PERSIST + i] = 0; i += 1; }
    lmeta[M_RT_LEN] = new_rt;
  }

  let ea = -1;
  let eai = json_find_key_cd(0, K_EXP_AT.off, K_EXP_AT.len);
  if (eai >= 0 && json::node_kind(eai) == J_NUMBER) {
    let ev = json::read_i64(eai);
    if (json::last_status() == 0 && ev > 0) { ea = ev; }
  }
  if (ea < 0) {
    let eii = json_find_key_cd(0, K_EXP_IN.off, K_EXP_IN.len);
    if (eii >= 0 && json::node_kind(eii) == J_NUMBER) {
      let ev = json::read_i64(eii);
      if (json::last_status() == 0 && ev > 0) { ea = now_unix_sec() + ev; }
    }
  }
  lmeta[M_EXPIRES_AT] = ea;
  jsrc_zero(rblen);
  persist_session();
  return 0;
}

func ensure_fresh_session() {
  if (load_session_if_needed() != 1) { return -1; }
  let exp_at = lmeta[M_EXPIRES_AT];
  let rt_len = lmeta[M_RT_LEN];
  if (exp_at >= 0 && rt_len > 0) {
    if (exp_at <= now_unix_sec() + 60) {
      let rc = refresh_access_token();
      if (rc == -1) { return -1; }
    }
  }
  return 0;
}

// Sends an authenticated request with proactive refresh + single 401 retry.
// Returns HTTP status (>0), -1 if session revoked/missing, -2 on transient network error.
func authed_request(meth, plen, blen, eflags) {
  let i = 0;
  while (i < plen) { lstate[ST_SAVED_PATH + i] = lcfg[CFG_HTTP_PATH + i]; i += 1; }
  if (blen > 0) {
    i = 0;
    while (i < blen) { lstate[ST_SAVED_BODY + i] = lcfg[CFG_HTTP_BODY + i]; i += 1; }
  }

  let fr = ensure_fresh_session();
  if (fr < 0) {
    if (blen > 0) { st_zero(ST_SAVED_BODY, blen); }
    return fr;
  }

  i = 0;
  while (i < plen) { lcfg[CFG_HTTP_PATH + i] = lstate[ST_SAVED_PATH + i]; i += 1; }
  if (blen > 0) {
    i = 0;
    while (i < blen) { lcfg[CFG_HTTP_BODY + i] = lstate[ST_SAVED_BODY + i]; i += 1; }
  }

  let st = http_send(meth, plen, blen, eflags | 1);
  if (st < 0) {
    if (blen > 0) { st_zero(ST_SAVED_BODY, blen); }
    return -2;
  }
  if (st != 401) {
    if (blen > 0) { st_zero(ST_SAVED_BODY, blen); }
    return st;
  }

  let rrc = refresh_access_token();
  if (rrc < 0) {
    if (blen > 0) { st_zero(ST_SAVED_BODY, blen); }
    return rrc;
  }

  i = 0;
  while (i < plen) { lcfg[CFG_HTTP_PATH + i] = lstate[ST_SAVED_PATH + i]; i += 1; }
  if (blen > 0) {
    i = 0;
    while (i < blen) { lcfg[CFG_HTTP_BODY + i] = lstate[ST_SAVED_BODY + i]; i += 1; }
    st_zero(ST_SAVED_BODY, blen);
  }

  let st2 = http_send(meth, plen, blen, eflags | 1);
  if (st2 < 0) { return -2; }
  if (st2 == 401 || st2 == 403) {
    handle_session_revoked();
    return -1;
  }
  return st2;
}

func apply_offline_grace(emit_ev) {
  set_ver(1, R_OFFLINE.off, R_OFFLINE.len);
  if (emit_ev == 1) { emit_license_changed_if_changed(); }
  return 0;
}

func refresh_verification(emit_ev) {
  if (lmeta[M_CONFIGURED] != 1) {
    lmeta[M_HAS_SESSION] = 0;
    set_ver(0, R_UNCFG.off, R_UNCFG.len);
    return 0;
  }
  if (load_session_if_needed() != 1) {
    set_ver(0, R_UNAUTH.off, R_UNAUTH.len);
    if (emit_ev == 1) { emit_license_changed_if_changed(); }
    return 0;
  }

  cfg_ap_cd(CFG_HTTP_PATH, P_USER.off, P_USER.len);
  let status = authed_request(1, P_USER.len, 0, 0);
  if (status == -1) { return 0; }
  if (status == -2) {
    apply_offline_grace(emit_ev);
    return 0;
  }
  if (status == 401 || status == 403) {
    handle_session_revoked();
    return 0;
  }
  if (status < 200 || status >= 300) {
    apply_offline_grace(emit_ev);
    return 0;
  }

  let rblen = lmeta[M_HTTP_BLEN];
  if (rblen <= 0 || rblen > 524288) {
    apply_offline_grace(emit_ev);
    return 0;
  }
  let i = 0;
  while (i < rblen) {
    j_src[i] = httpc_body[i];
    httpc_body[i] = 0;
    i += 1;
  }

  let nc = json::parse(rblen);
  if (nc <= 0 || json::node_kind(0) != J_OBJECT) {
    jsrc_zero(rblen);
    apply_offline_grace(emit_ev);
    return 0;
  }

  if (is_banned_in_obj(0) == 1) {
    jsrc_zero(rblen);
    handle_session_revoked();
    return 0;
  }

  let k_id = (K_ID.off << 32) | K_ID.len;
  let k_em = (K_EMAIL.off << 32) | K_EMAIL.len;
  let dirty = 0;
  let ul = json_get_str_to_st(0, k_id, ST_TMP_UID, 250);
  if (ul > 0) {
    if (st_eq_st(ST_UID, lmeta[M_UID_LEN], ST_TMP_UID, ul) == 0) {
      i = 0;
      while (i < ul) { lstate[ST_UID + i] = lstate[ST_TMP_UID + i]; i += 1; }
      lmeta[M_UID_LEN] = ul;
      dirty = 1;
    }
    st_zero(ST_TMP_UID, ul);
  }
  let el = json_get_str_to_st(0, k_em, ST_TMP_EMAIL, 500);
  if (el > 0) {
    if (st_eq_st(ST_EMAIL, lmeta[M_EMAIL_LEN], ST_TMP_EMAIL, el) == 0) {
      i = 0;
      while (i < el) { lstate[ST_EMAIL + i] = lstate[ST_TMP_EMAIL + i]; i += 1; }
      lmeta[M_EMAIL_LEN] = el;
      dirty = 1;
    }
    st_zero(ST_TMP_EMAIL, el);
  }
  jsrc_zero(rblen);

  if (dirty == 1) {
    persist_session();
  }
  set_ver(1, R_AUTHED.off, R_AUTHED.len);
  if (emit_ev == 1) { emit_license_changed_if_changed(); }
  return 0;
}

// Op 1: license.status (read-only cached; rejects { refresh: true })
func op_status(alen) {
  if (alen > 0) {
    let i = 0;
    while (i < alen) { j_src[i] = lio[IO_ARGS + i]; i += 1; }
    let nc = json::parse(alen);
    let bad = 0;
    if (nc > 0 && json::node_kind(0) == J_OBJECT) {
      let ridx = json_find_key_cd(0, K_REFRESH.off, K_REFRESH.len);
      if (ridx >= 0 && json::node_kind(ridx) == J_TRUE_KIND) { bad = 1; }
    }
    jsrc_zero(alen);
    if (bad == 1) {
      return set_err(-100, ERR_STATUS_RO.off, ERR_STATUS_RO.len);
    }
  }
  if (lmeta[M_CONFIGURED] == 1 && lmeta[M_SESS_LOADED] == 0) {
    if (load_session_if_needed() == 1) {
      set_ver(1, R_AUTHED.off, R_AUTHED.len);
    } else {
      set_ver(0, R_UNAUTH.off, R_UNAUTH.len);
    }
  }
  return write_snapshot_to_io();
}

// Op 2: license.refresh
func op_refresh() {
  refresh_verification(1);
  return write_snapshot_to_io();
}

// Op 3: license.signOut
func op_sign_out() {
  lic_oauth::abort_silent();
  let has = load_session_if_needed();
  if (lmeta[M_CONFIGURED] == 1 && has == 1) {
    cfg_ap_cd(CFG_HTTP_PATH, P_LOGOUT.off, P_LOGOUT.len);
    http_send(2, P_LOGOUT.len, 0, 1);
  }
  handle_session_revoked();
  return write_snapshot_to_io();
}

// ---------------- RS #740: Per-user workspace preparation & one-time legacy migration ----------------

func ws_is_canonical_uuid_st(off, ln) {
  if (ln != 36) { return 0; }
  let i = 0;
  while (i < 36) {
    let c = lstate[off + i];
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (c != 45) { return 0; }
    } else {
      let is_dig = c >= 48 && c <= 57;
      let is_lohex = c >= 97 && c <= 102;
      if (!is_dig && !is_lohex) { return 0; }
    }
    i += 1;
  }
  return 1;
}

func ws_is_symlink(off, ln) {
  lstate[off + ln] = 0;
  let r = c_readlink(@lstate(off, ln + 1), @lcfg(CFG_ENV_NAME, 16), 16);
  return r >= 0 ? 1 : 0;
}

func ws_exists_any(off, ln) {
  if (ws_is_symlink(off, ln) == 1) { return 1; }
  lstate[off + ln] = 0;
  return c_access(@lstate(off, ln + 1), 0) == 0 ? 1 : 0;
}

func ws_is_dir_non_symlink(off, ln) {
  if (ws_is_symlink(off, ln) == 1) { return 0; }
  lstate[off + ln] = 0;
  let dp = c_opendir(@lstate(off, ln + 1));
  if (dp == 0) { return 0; }
  c_closedir(dp);
  return 1;
}

func ws_is_reg_non_symlink(off, ln) {
  if (ws_is_symlink(off, ln) == 1) { return 0; }
  lstate[off + ln] = 0;
  if (c_access(@lstate(off, ln + 1), 0) != 0) { return 0; }
  if (ws_is_dir_non_symlink(off, ln) == 1) { return 0; }
  return 1;
}

func ws_join_cd(dst, base_off, base_len, coff_len) {
  let coff = (coff_len >> 32) & 4294967295;
  let clen = coff_len & 4294967295;
  let sep = lmeta[M_DDIR_SEP];
  let i = 0;
  while (i < base_len) { lstate[dst + i] = lstate[base_off + i]; i += 1; }
  let p = dst + base_len;
  if (base_len > 0 && lstate[p - 1] != 47 && lstate[p - 1] != 92) {
    lstate[p] = sep;
    p += 1;
  }
  i = 0;
  while (i < clen) { lstate[p + i] = cd[coff + i]; i += 1; }
  p += clen;
  lstate[p] = 0;
  return p - dst;
}

func ws_join_st(dst, base_off, base_len, name_off_len) {
  let noff = (name_off_len >> 32) & 4294967295;
  let nlen = name_off_len & 4294967295;
  let sep = lmeta[M_DDIR_SEP];
  let i = 0;
  while (i < base_len) { lstate[dst + i] = lstate[base_off + i]; i += 1; }
  let p = dst + base_len;
  if (base_len > 0 && lstate[p - 1] != 47 && lstate[p - 1] != 92) {
    lstate[p] = sep;
    p += 1;
  }
  i = 0;
  while (i < nlen) { lstate[p + i] = lstate[noff + i]; i += 1; }
  p += nlen;
  lstate[p] = 0;
  return p - dst;
}

func ws_ensure_dir_0700(off, ln) {
  if (ws_is_symlink(off, ln) == 1) { return -1; }
  if (ws_exists_any(off, ln) == 1) {
    return ws_is_dir_non_symlink(off, ln) == 1 ? 0 : -1;
  }
  lstate[off + ln] = 0;
  c_mkdir(@lstate(off, ln + 1), 448);
  c_chmod(@lstate(off, ln + 1), 448);
  return ws_is_dir_non_symlink(off, ln) == 1 ? 0 : -1;
}

func ws_move_reg_no_clobber(dd_len, udir_len, src_cd, dst_cd) {
  let slen = ws_join_cd(ST_WS_SRC, ST_DDIR, dd_len, src_cd);
  if (ws_is_reg_non_symlink(ST_WS_SRC, slen) != 1) { return 0; }
  let dlen = ws_join_cd(ST_WS_DST, ST_WS_UDIR, udir_len, dst_cd);
  if (ws_exists_any(ST_WS_DST, dlen) == 1) { return 0; }
  if (c_renameat2(-100, @lstate(ST_WS_SRC, slen + 1), -100, @lstate(ST_WS_DST, dlen + 1), 1) == 0) {
    return 1;
  }
  if (ws_exists_any(ST_WS_DST, dlen) == 1) { return 0; }
  return -1;
}

func ws_move_item_no_clobber(dd_len, udir_len, item_cd) {
  let slen = ws_join_cd(ST_WS_SRC, ST_DDIR, dd_len, item_cd);
  if (ws_is_symlink(ST_WS_SRC, slen) == 1) { return 0; }
  if (c_access(@lstate(ST_WS_SRC, slen + 1), 0) != 0) { return 0; }
  let dlen = ws_join_cd(ST_WS_DST, ST_WS_UDIR, udir_len, item_cd);
  if (ws_exists_any(ST_WS_DST, dlen) == 1) { return 0; }
  c_renameat2(-100, @lstate(ST_WS_SRC, slen + 1), -100, @lstate(ST_WS_DST, dlen + 1), 1);
  return 0;
}

func ws_starts_with_lic_sess(off, ln) {
  if (ln < P_LIC_SESS_PFX.len) { return 0; }
  let i = 0;
  while (i < P_LIC_SESS_PFX.len) {
    if (lstate[off + i] != cd[P_LIC_SESS_PFX.off + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func ws_migrate_channel_secrets(dd_len, udir_len) {
  let c_sec = (P_SECRETS.off << 32) | P_SECRETS.len;
  let sd1 = ws_join_cd(ST_WS_SDIR1, ST_DDIR, dd_len, c_sec);
  if (ws_is_dir_non_symlink(ST_WS_SDIR1, sd1) != 1) { return 0; }

  let sd2 = ws_join_cd(ST_WS_SDIR2, ST_WS_UDIR, udir_len, c_sec);
  let dp = c_opendir(@lstate(ST_WS_SDIR1, sd1 + 1));
  if (dp == 0) { return 0; }

  let made_dst = 0;
  while (1) {
    let de = c_readdir(dp);
    if (de == 0) { break; }
    let nptr = de + 19;
    let nlen = c_strlen(nptr);
    if (nlen <= 0 || nlen >= 512) { continue; }
    c_memcpy(@lstate(ST_WS_DNAME, nlen), nptr, nlen);
    lstate[ST_WS_DNAME + nlen] = 0;
    // Skip "." and ".."
    if (nlen == 1 && lstate[ST_WS_DNAME] == 46) { continue; }
    if (nlen == 2 && lstate[ST_WS_DNAME] == 46 && lstate[ST_WS_DNAME + 1] == 46) { continue; }
    // STRICTLY keep license_session* at root secrets/
    if (ws_starts_with_lic_sess(ST_WS_DNAME, nlen) == 1) { continue; }

    let np = (ST_WS_DNAME << 32) | nlen;
    let slen = ws_join_st(ST_WS_SRC, ST_WS_SDIR1, sd1, np);
    if (ws_is_symlink(ST_WS_SRC, slen) == 1) { continue; }
    if (made_dst == 0) {
      if (ws_ensure_dir_0700(ST_WS_SDIR2, sd2) != 0) { break; }
      made_dst = 1;
    }
    let dlen = ws_join_st(ST_WS_DST, ST_WS_SDIR2, sd2, np);
    if (ws_exists_any(ST_WS_DST, dlen) == 1) { continue; }
    c_renameat2(-100, @lstate(ST_WS_SRC, slen + 1), -100, @lstate(ST_WS_DST, dlen + 1), 1);
  }
  c_closedir(dp);
  return 0;
}

func ws_write_marker_atomic(users_len) {
  let c_tmp = (P_MARKER_TMP.off << 32) | P_MARKER_TMP.len;
  let c_mk = (P_MARKER.off << 32) | P_MARKER.len;
  let tlen = ws_join_cd(ST_WS_SRC, ST_WS_USERS, users_len, c_tmp);
  let mlen = ws_join_cd(ST_WS_DST, ST_WS_USERS, users_len, c_mk);
  if (ws_is_symlink(ST_WS_SRC, tlen) == 1) {
    c_unlink(@lstate(ST_WS_SRC, tlen + 1));
  }
  let fd = c_open(@lstate(ST_WS_SRC, tlen + 1), 577, 384);
  if (fd < 0) { return -1; }
  // Write "<uuid>\n" into marker
  let i = 0;
  while (i < 36) { lstate[ST_WS_TMP + i] = lstate[ST_TMP_UID + i]; i += 1; }
  lstate[ST_WS_TMP + 36] = 10;
  let w = c_write(fd, @lstate(ST_WS_TMP, 37), 37);
  c_close(fd);
  c_chmod(@lstate(ST_WS_SRC, tlen + 1), 384);
  if (w != 37) {
    c_unlink(@lstate(ST_WS_SRC, tlen + 1));
    return -1;
  }
  if (c_rename(@lstate(ST_WS_SRC, tlen + 1), @lstate(ST_WS_DST, mlen + 1)) != 0) {
    c_unlink(@lstate(ST_WS_SRC, tlen + 1));
    return -1;
  }
  return 0;
}

// Op 6: license.prepareUserWorkspace({ user_id: "<lowercase-uuid>" })
func op_prepare_user_workspace(alen) {
  // 1. Parse and strictly validate args.user_id as canonical 36-char lowercase UUID
  if (alen <= 0 || alen > 65536) {
    return set_err(-100, ERR_INVALID_UID.off, ERR_INVALID_UID.len);
  }
  let i = 0;
  while (i < alen) { j_src[i] = lio[IO_ARGS + i]; i += 1; }
  let nc = json::parse(alen);
  let uid_l = -1;
  if (nc > 0 && json::node_kind(0) == J_OBJECT) {
    let k_uid = (K_USER_ID.off << 32) | K_USER_ID.len;
    uid_l = json_get_str_to_st(0, k_uid, ST_TMP_UID, 250);
  }
  jsrc_zero(alen);
  if (uid_l != 36 || ws_is_canonical_uuid_st(ST_TMP_UID, uid_l) != 1) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-100, ERR_INVALID_UID.off, ERR_INVALID_UID.len);
  }

  // 2. Require authenticated session matching exact ST_UID
  if (lmeta[M_CONFIGURED] == 1 && lmeta[M_SESS_LOADED] == 0) {
    load_session_if_needed();
  }
  if (lmeta[M_HAS_SESSION] != 1 || st_eq_st(ST_UID, lmeta[M_UID_LEN], ST_TMP_UID, 36) != 1) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-231, ERR_UNAUTHED.off, ERR_UNAUTHED.len);
  }

  // 3. Validate baseDataDir and ensure non-symlink 0700 users/ and users/<user_id>/
  let dd_len = lmeta[M_DDIR_LEN];
  if (dd_len <= 0 || dd_len > 3800) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
  }
  if (ws_exists_any(ST_DDIR, dd_len) == 0) {
    lstate[ST_DDIR + dd_len] = 0;
    c_mkdir(@lstate(ST_DDIR, dd_len + 1), 448);
  }

  let c_users = (P_USERS.off << 32) | P_USERS.len;
  let users_len = ws_join_cd(ST_WS_USERS, ST_DDIR, dd_len, c_users);
  if (ws_ensure_dir_0700(ST_WS_USERS, users_len) != 0) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
  }

  let p_uid = (ST_TMP_UID << 32) | 36;
  let udir_len = ws_join_st(ST_WS_UDIR, ST_WS_USERS, users_len, p_uid);
  if (ws_ensure_dir_0700(ST_WS_UDIR, udir_len) != 0) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
  }

  // 4. One-time legacy migration guarded by <baseDataDir>/users/.legacy-migrated
  let migrated = 0;
  let c_mk = (P_MARKER.off << 32) | P_MARKER.len;
  let mlen = ws_join_cd(ST_WS_SRC, ST_WS_USERS, users_len, c_mk);
  if (ws_is_symlink(ST_WS_SRC, mlen) == 1) {
    st_zero(ST_TMP_UID, 256);
    return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
  }
  if (c_access(@lstate(ST_WS_SRC, mlen + 1), 0) != 0) {
    let c_rdb = (P_RSALE_DB.off << 32) | P_RSALE_DB.len;
    let c_rwal = (P_RSALE_WAL.off << 32) | P_RSALE_WAL.len;
    let c_rshm = (P_RSALE_SHM.off << 32) | P_RSALE_SHM.len;
    let c_odb = (P_OLD_DB.off << 32) | P_OLD_DB.len;
    let c_owal = (P_OLD_WAL.off << 32) | P_OLD_WAL.len;
    let c_oshm = (P_OLD_SHM.off << 32) | P_OLD_SHM.len;

    let rl = ws_join_cd(ST_WS_SRC, ST_DDIR, dd_len, c_rdb);
    let has_rsale = ws_is_reg_non_symlink(ST_WS_SRC, rl);
    let ol = ws_join_cd(ST_WS_SRC, ST_DDIR, dd_len, c_odb);
    let has_old = ws_is_reg_non_symlink(ST_WS_SRC, ol);

    if (has_rsale == 1 || has_old == 1) {
      let db_rc = 0;
      if (has_rsale == 1) {
        db_rc = ws_move_reg_no_clobber(dd_len, udir_len, c_rdb, c_rdb);
      } else {
        db_rc = ws_move_reg_no_clobber(dd_len, udir_len, c_odb, c_rdb);
      }
      if (db_rc < 0) {
        st_zero(ST_TMP_UID, 256);
        return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
      }
      if (db_rc == 1) {
        if (has_rsale == 1) {
          ws_move_reg_no_clobber(dd_len, udir_len, c_rwal, c_rwal);
          ws_move_reg_no_clobber(dd_len, udir_len, c_rshm, c_rshm);
        } else {
          ws_move_reg_no_clobber(dd_len, udir_len, c_owal, c_rwal);
          ws_move_reg_no_clobber(dd_len, udir_len, c_oshm, c_rshm);
        }

        // Move allowlisted root user items (skip symlinks, never overwrite existing destination)
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_WA.off << 32) | P_U_WA.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_TG.off << 32) | P_U_TG.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_ZALO.off << 32) | P_U_ZALO.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_CLIENTS.off << 32) | P_U_CLIENTS.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_AUDIT.off << 32) | P_U_AUDIT.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_AIMG.off << 32) | P_U_AIMG.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_AMEDIA.off << 32) | P_U_AMEDIA.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_ASPOOL1.off << 32) | P_U_ASPOOL1.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_ASPOOL2.off << 32) | P_U_ASPOOL2.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_EHTML.off << 32) | P_U_EHTML.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_QR.off << 32) | P_U_QR.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_IMP.off << 32) | P_U_IMP.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_BAK.off << 32) | P_U_BAK.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_THUMBS.off << 32) | P_U_THUMBS.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_EXPORTS.off << 32) | P_U_EXPORTS.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_OCACHE.off << 32) | P_U_OCACHE.len);
        ws_move_item_no_clobber(dd_len, udir_len, (P_U_ADMINCAT.off << 32) | P_U_ADMINCAT.len);

        // Move channel secrets into <userDir>/secrets/ (0700), keeping license_session* at root
        ws_migrate_channel_secrets(dd_len, udir_len);
        migrated = 1;
      }
    }

    // Write one-time marker atomically (0600) even on fresh installs
    if (ws_write_marker_atomic(users_len) != 0) {
      st_zero(ST_TMP_UID, 256);
      return set_err(-100, ERR_INVALID_WS.off, ERR_INVALID_WS.len);
    }
  }

  // 5. Format response: {"user_id":"<uuid>","data_dir":"<userDir>","migrated":true|false}
  let p = io_ap_cd(IO_RESP, F_WS_1.off, F_WS_1.len);
  p = io_ap_jstr_st(p, ST_TMP_UID, 36);
  p = io_ap_cd(p, F_WS_2.off, F_WS_2.len);
  p = io_ap_jstr_st(p, ST_WS_UDIR, udir_len);
  p = io_ap_cd(p, F_WS_3.off, F_WS_3.len);
  p = io_ap_bool(p, migrated);
  lio[p] = 125; p += 1;

  st_zero(ST_TMP_UID, 256);
  let out_len = p - IO_RESP;
  lmeta[M_OUT_LEN] = out_len;
  return out_len;
}

export func set_data_dir(dlen) {
  let ln = dlen;
  if (ln <= 0 || ln > 3800) {
    lmeta[M_DDIR_LEN] = 0;
    lmeta[M_DDIR_SEP] = 47;
    return 0;
  }
  let sep = 47;
  let i = 0;
  while (i < ln) {
    let c = lio[i];
    lstate[ST_DDIR + i] = c;
    if (c == 92) { sep = 92; }
    i += 1;
  }
  while (ln > 1 && (lstate[ST_DDIR + ln - 1] == 47 || lstate[ST_DDIR + ln - 1] == 92)) {
    if (ln == 3 && lstate[ST_DDIR + 1] == 58) { break; }
    ln -= 1;
  }
  lstate[ST_DDIR + ln] = 0;
  lmeta[M_DDIR_LEN] = ln;
  lmeta[M_DDIR_SEP] = sep;
  return ln;
}

export func init() {
  if (region_len(lcfg) < 32768) { region_new(lcfg, 32768); }
  if (region_len(lstate) < 655360) { region_new(lstate, 655360); }
  if (region_len(lio) < 1048576) { region_new(lio, 1048576); }
  if (region_len(lmeta) < 256) { region_new(lmeta, 256); }

  base64::init();
  json::init();
  tls::init();
  httpc::init();
  httpc::set_max_body(1048576);
  sha256::init();

  if (region_len(b64_in) < 8192) { region_new(b64_in, 8192); }
  if (region_len(b64_out) < 8192) { region_new(b64_out, 8192); }
  if (region_len(j_src) < 524288) { region_new(j_src, 524288); }
  if (region_len(j_out) < 131072) { region_new(j_out, 131072); }
  if (region_len(tls_cipher) < 65536) { region_new(tls_cipher, 65536); }
  if (region_len(tls_plain) < 65536) { region_new(tls_plain, 65536); }
  if (region_len(tls_str) < 8192) { region_new(tls_str, 8192); }
  if (region_len(httpc_tx) < 131072) { region_new(httpc_tx, 131072); }
  if (region_len(httpc_rx) < 1150000) { region_new(httpc_rx, 1150000); }
  if (region_len(httpc_body) < 1150000) { region_new(httpc_body, 1150000); }
  if (region_len(httpc_scratch) < 65536) { region_new(httpc_scratch, 65536); }
  if (region_len(sha_msg) < 4096) { region_new(sha_msg, 4096); }

  if (sv_meta[5] != 1) { sv::init(); }

  lmeta[M_TLS_CTX_VER] = tls::ctx_client_new(1);
  lmeta[M_TLS_CTX_NOVER] = tls::ctx_client_new(0);

  let cfg_ok = load_supabase_config();
  lmeta[M_VERIFIED] = 0;
  lmeta[M_SESS_LOADED] = 0;
  lmeta[M_HAS_SESSION] = 0;
  lmeta[M_AT_LEN] = 0;
  lmeta[M_RT_LEN] = 0;
  lmeta[M_EXPIRES_AT] = -1;
  lmeta[M_UID_LEN] = 0;
  lmeta[M_EMAIL_LEN] = 0;
  lmeta[M_LAST_EV_LEN] = 0;
  lmeta[M_EV_QCOUNT] = 0;
  lmeta[M_DDIR_LEN] = 0;
  lmeta[M_DDIR_SEP] = 47;

  if (cfg_ok == 1) {
    set_ver(0, R_UNAUTH.off, R_UNAUTH.len);
  } else {
    set_ver(0, R_UNCFG.off, R_UNCFG.len);
  }
  lic_oauth::init();
  lmeta[M_INITED] = 1;
  return 0;
}

export func dispatch_op(op, alen) {
  if (op == 1) { return op_status(alen); }
  if (op == 2) { return op_refresh(); }
  if (op == 3) { return op_sign_out(); }
  if (op == 4) { return lic_oauth::start(alen); }
  if (op == 5) {
    let r = lic_oauth::cancel();
    let evl = lmeta[OA_EV_LEN];
    if (evl > 0) { queue_event_from_io(IO_EV, evl); }
    return r;
  }
  if (op == 6) { return op_prepare_user_workspace(alen); }
  return set_err(-104, ERR_UNSUP.off, ERR_UNSUP.len);
}

export func poll_tick(now_ms) {
  let evl = lic_oauth::check_timeout(now_ms);
  if (evl > 0) { queue_event_from_io(IO_EV, evl); }
  return lmeta[M_EV_QCOUNT];
}

export func next_poll_wait_ms(now_ms) {
  return lic_oauth::next_wait_ms(now_ms);
}

export func pop_event(doff) {
  let qcnt = lmeta[M_EV_QCOUNT];
  if (qcnt <= 0) { return 0; }
  let ln = lmeta[M_EV_QLEN0];
  let i = 0;
  while (i < ln) { lio[doff + i] = lstate[ST_EV_Q0 + i]; i += 1; }
  if (qcnt >= 2) {
    let ln1 = lmeta[M_EV_QLEN1];
    i = 0;
    while (i < ln1) { lstate[ST_EV_Q0 + i] = lstate[ST_EV_Q1 + i]; i += 1; }
    lmeta[M_EV_QLEN0] = ln1;
    lmeta[M_EV_QCOUNT] = 1;
  } else {
    lmeta[M_EV_QCOUNT] = 0;
  }
  return ln;
}

export func shutdown() {
  lic_oauth::shutdown();
  st_zero(ST_AT, 90880);
  cfg_zero(CFG_KEY, 2048);
  cfg_zero(CFG_HTTP_BODY, 16384);
  sv::zero();
  if (lmeta[M_TLS_CTX_VER] >= 0) { tls::ctx_free(lmeta[M_TLS_CTX_VER]); lmeta[M_TLS_CTX_VER] = -1; }
  if (lmeta[M_TLS_CTX_NOVER] >= 0) { tls::ctx_free(lmeta[M_TLS_CTX_NOVER]); lmeta[M_TLS_CTX_NOVER] = -1; }
  return 0;
}

// Per-call cleanup for stateless RLFX calls: frees TLS contexts and zeroes secret RAM without closing active OAuth listen_fd.
export func cleanup_call() {
  st_zero(ST_AT, 90880);
  cfg_zero(CFG_KEY, 2048);
  cfg_zero(CFG_HTTP_BODY, 16384);
  sv::zero();
  if (lmeta[M_TLS_CTX_VER] >= 0) { tls::ctx_free(lmeta[M_TLS_CTX_VER]); lmeta[M_TLS_CTX_VER] = -1; }
  if (lmeta[M_TLS_CTX_NOVER] >= 0) { tls::ctx_free(lmeta[M_TLS_CTX_NOVER]); lmeta[M_TLS_CTX_NOVER] = -1; }
  return 0;
}

export func oauth_listen_fd() {
  return lic_oauth::listen_fd();
}

export func oauth_on_readable() {
  let rc = lic_oauth::accept_and_prepare();
  if (rc == 0) { return 0; }
  if (rc < 0) {
    let evl = lmeta[OA_EV_LEN];
    if (evl > 0) { queue_event_from_io(IO_EV, evl); }
    return lmeta[M_EV_QCOUNT];
  }

  let plen = lmeta[OA_EXCH_PLEN];
  let blen = lmeta[OA_EXCH_BLEN];
  let status = http_send(2, plen, blen, 0);
  zero_httpc_tx(4096);

  let ok = 0;
  let rblen = lmeta[M_HTTP_BLEN];
  let rfit = rblen > 0 && rblen <= 524288;
  if (status == 200 && rfit) {
    let i = 0;
    while (i < rblen) { j_src[i] = httpc_body[i]; httpc_body[i] = 0; i += 1; }
    let nc = json::parse(rblen);
    if (nc > 0 && json::node_kind(0) == J_OBJECT) {
      let ati = json_find_key_cd(0, K_AT.off, K_AT.len);
      let uidx = json_find_key_cd(0, K_USER.off, K_USER.len);
      if (ati >= 0 && uidx >= 0 && json::node_kind(ati) == J_STRING && json::node_kind(uidx) == J_OBJECT) {
        let banned = is_banned_in_obj(uidx);
        if (banned == 0) {
          let uidi = json_find_key_cd(uidx, K_ID.off, K_ID.len);
          if (uidi >= 0 && json::node_kind(uidi) == J_STRING) {
            let k_at = (K_AT.off << 32) | K_AT.len;
            let k_rt = (K_RT.off << 32) | K_RT.len;
            let k_id = (K_ID.off << 32) | K_ID.len;
            let k_em = (K_EMAIL.off << 32) | K_EMAIL.len;

            let atl = json_get_str_to_st(0, k_at, ST_AT, 70000);
            let rtl = json_get_str_to_st(0, k_rt, ST_RT, 16000);
            let uidl = json_get_str_to_st(uidx, k_id, ST_UID, 250);
            let eml = json_get_str_to_st(uidx, k_em, ST_EMAIL, 500);
            if (eml < 0) { eml = 0; }

            let ea = -1;
            let eai = json_find_key_cd(0, K_EXP_AT.off, K_EXP_AT.len);
            if (eai >= 0 && json::node_kind(eai) == J_NUMBER) {
              let ev = json::read_i64(eai);
              if (json::last_status() == 0 && ev > 0) { ea = ev; }
            }
            if (ea < 0) {
              let eii = json_find_key_cd(0, K_EXP_IN.off, K_EXP_IN.len);
              if (eii >= 0 && json::node_kind(eii) == J_NUMBER) {
                let ev = json::read_i64(eii);
                if (json::last_status() == 0 && ev > 0) { ea = now_unix_sec() + ev; }
              }
            }

            if (atl > 0 && uidl > 0) {
              lmeta[M_AT_LEN] = atl;
              lmeta[M_RT_LEN] = rtl > 0 ? rtl : 0;
              lmeta[M_EXPIRES_AT] = ea;
              lmeta[M_UID_LEN] = uidl;
              lmeta[M_EMAIL_LEN] = eml;
              if (persist_session() == 0) {
                ok = 1;
              }
            }
            if (ok == 0) {
              st_zero(ST_AT, 90880);
              lmeta[M_HAS_SESSION] = 0;
              lmeta[M_AT_LEN] = 0;
              lmeta[M_RT_LEN] = 0;
              lmeta[M_EXPIRES_AT] = -1;
              lmeta[M_UID_LEN] = 0;
              lmeta[M_EMAIL_LEN] = 0;
            }
          }
        }
      }
    }
    jsrc_zero(rblen);
    jout_zero(8192);
  } else if (rfit) {
    let i = 0;
    while (i < rblen) { httpc_body[i] = 0; i += 1; }
  }

  if (ok == 1) {
    lmeta[M_HAS_SESSION] = 1;
    lmeta[M_SESS_LOADED] = 1;
    lmeta[M_LAST_EV_LEN] = 0;
    set_ver(1, R_AUTHED.off, R_AUTHED.len);
    emit_license_changed_if_changed();
    let evl = lic_oauth::finish_exchange(1);
    queue_event_from_io(IO_EV, evl);
  } else {
    let evl = lic_oauth::finish_exchange(0);
    queue_event_from_io(IO_EV, evl);
  }
  return lmeta[M_EV_QCOUNT];
}
