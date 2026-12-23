module em_oauth;
cap NET|FS_READ|CLOCK|FFI|DIVERGE;

// RS #572 Wave 4 (Track 2): Pure-Rul Email OAuth2 PKCE S256 + Loopback Callback + Auto-Refresh.
// Zero new regions (reuses em.mem/em.io/em.aux/em.st + json/base64/sha256/tls/em_vault).
// - Supports Google Workspace / Gmail & Microsoft 365 (Entra ID) OAuth2 Authorization Code + PKCE S256.
// - Fail-closed with OAUTH_NOT_CONFIGURED when Client ID is absent (env or <dataDir>/email-oauth.json).
// - Constant-time state validation (CSRF defense), encrypted AES-256-GCM vault storage, auto-refresh
//   at (expires_at - 120s), and immediate zeroize of all tokens/verifiers/client secrets.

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
region sha_msg "sha256.msg" 10 u8 67108864 import;
region sha_key "sha256.key" 11 u8 65536 import;
region sha_out "sha256.out" 12 u8 4096 import;
region sha_st "sha256.state" 13 i64 256 import;
region tls_slots "tls.slots" 14 i64 256 import;
region tls_cipher "tls.cipher" 15 u8 1048576 import;
region tls_plain "tls.plain" 16 u8 1048576 import;
region tls_str "tls.str" 17 u8 8192 import;
region sv_cfg "sv.cfg" 18 u8 16384 import;
region sv_name "sv.name" 19 u8 256 import;
region sv_val "sv.val" 20 u8 131072 import;
region sv_meta "sv.meta" 21 i64 64 import;
region pxy_buf "pxy.buf" 22 u8 32768 import;
region pxy_st "pxy.st" 23 i64 256 import;

import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::read_i64(1) @j_src,j_tape;
import json::unescape_str(2) @j_src,j_tape,j_out;
import base64::encode(3) @b64_in,b64_out;
import base64::decode(3) @b64_in,b64_out;
import sha256::digest(3) @sha_msg,sha_out,sha_st;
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
import em_vault::store_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_vault::load_secret(3) @sv_cfg,sv_name,sv_val,sv_meta,b64_in,b64_out,mem,io,aux,st;
import em_imap::dial_tcp(3) @mem,io,aux,st,tls_slots,tls_cipher,tls_plain,tls_str,b64_in,b64_out,pxy_buf,pxy_st;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_getrandom "libc.so.6" "getrandom" (mut, i, i) -> i64;
ffi c_time "libc.so.6" "time" (i) -> i64;
ffi c_gmtime_r "libc.so.6" "gmtime_r" (ro, mut) -> i64;
ffi c_socket "libc.so.6" "socket" (i, i, i) -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i) -> i32;
ffi c_bind "libc.so.6" "bind" (i, ro, i) -> i32;
ffi c_listen "libc.so.6" "listen" (i, i) -> i32;
ffi c_getsockname "libc.so.6" "getsockname" (i, mut, mut) -> i32;
ffi c_accept "libc.so.6" "accept" (i, mut, mut) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_send "libc.so.6" "send" (i, ro, i, i) -> i64;
ffi c_recv "libc.so.6" "recv" (i, mut, i, i) -> i64;
ffi c_fcntl "libc.so.6" "fcntl" (i, i, i) -> i32;
ffi c_fork "libc.so.6" "fork" () -> i32;
ffi c_dup2 "libc.so.6" "dup2" (i, i) -> i32;
ffi c_execlp "libc.so.6" "execlp" (nul, nul, nul, i) -> i32;
ffi c_waitpid "libc.so.6" "waitpid" (i, mut, i) -> i32;
ffi c_exit "libc.so.6" "_exit" (i) -> void;

// Env var names
data E_G_CID str "RSALE_GOOGLE_OAUTH_CLIENT_ID";
data E_G_CSEC str "RSALE_GOOGLE_OAUTH_CLIENT_SECRET";
data E_G_TURL str "RSALE_OAUTH_GOOGLE_TOKEN_URL";
data E_G_AURL str "RSALE_OAUTH_GOOGLE_AUTH_URL";
data E_M_CID str "RSALE_MS_OAUTH_CLIENT_ID";
data E_M_CSEC str "RSALE_MS_OAUTH_CLIENT_SECRET";
data E_M_TEN str "RSALE_MS_OAUTH_TENANT";
data E_M_TURL str "RSALE_OAUTH_MS_TOKEN_URL";
data E_M_AURL str "RSALE_OAUTH_MS_AUTH_URL";
data E_NO_BRW str "RSALE_OAUTH_NO_BROWSER";
data F_CFG_JSON str "/email-oauth.json";

// JSON keys
data K_GOOGLE str "google";
data K_MS str "microsoft";
data K_CID str "client_id";
data K_CSEC str "client_secret";
data K_AURL str "auth_url";
data K_TURL str "token_url";
data K_TENANT str "tenant";
data K_COMMON str "common";
data K_ATOK str "access_token";
data K_RTOK str "refresh_token";
data K_EXPIN str "expires_in";
data K_EXPAT str "expires_at";
data K_IDTOK str "id_token";
data K_EMAIL str "email";
data K_PREF_USER str "preferred_username";
data K_UPN str "upn";
data K_NAME str "name";

// Default OAuth2 endpoints & scopes
data U_G_AUTH str "https://accounts.google.com/o/oauth2/v2/auth";
data U_G_TOK str "https://oauth2.googleapis.com/token";
data U_G_SCOPE str "https://mail.google.com/ email profile";
data U_M_PRE str "https://login.microsoftonline.com/";
data U_M_AUTH_SUF str "/oauth2/v2.0/authorize";
data U_M_TOK_SUF str "/oauth2/v2.0/token";
data U_M_SCOPE str "offline_access https://outlook.office.com/SMTP.Send https://outlook.office.com/IMAP.AccessAsUser.All openid email profile";

// Auth URL query parts
data Q_CID str "?client_id=";
data Q_REDIR str "&redirect_uri=";
data Q_RESP_CODE str "&response_type=code&scope=";
data Q_G_EXTRA str "&access_type=offline&prompt=consent";
data Q_PKCE str "&code_challenge_method=S256&code_challenge=";
data Q_STATE str "&state=";
data P_REDIR_PRE str "http://127.0.0.1:";
data P_REDIR_SUF str "/oauth2/callback";
data P_ATT_PFX str "oa-";
data P_CB_PATH str "GET /oauth2/callback";
data P_HTTPS str "https://";
data P_HTTP str "http://";
data P_XDG str "xdg-open";
data P_DEVNULL str "/dev/null";
data P_HEX str "0123456789abcdef";
data P_HEX_UP str "0123456789ABCDEF";

// Form body builders
data F_GRANT_CODE str "grant_type=authorization_code&code=";
data F_GRANT_REF str "grant_type=refresh_token&refresh_token=";
data F_REDIR str "&redirect_uri=";
data F_CID str "&client_id=";
data F_CSEC str "&client_secret=";
data F_VERIF str "&code_verifier=";

// HTTP client / server strings
data H_POST str "POST ";
data H_H11 str " HTTP/1.1\r\nHost: ";
data H_CT str "\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ";
data H_CLOSE str "\r\nConnection: close\r\n\r\n";
data H_200_HTML str "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<!doctype html><html><meta charset=utf-8><body style='font-family:sans-serif;padding:32px;text-align:center'><h2>Đăng nhập Email thành công!</h2><p>Bạn có thể đóng tab này và quay lại ứng dụng RSale.</p></body></html>";
data H_400_STATE str "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<!doctype html><html><meta charset=utf-8><body style='font-family:sans-serif;padding:32px;text-align:center'><h2>Lỗi bảo mật (state không khớp)</h2><p>Yêu cầu xác thực không hợp lệ. Vui lòng thử lại từ ứng dụng RSale.</p></body></html>";
data H_400_DENY str "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<!doctype html><html><meta charset=utf-8><body style='font-family:sans-serif;padding:32px;text-align:center'><h2>Đăng nhập bị hủy hoặc thất bại</h2><p>Vui lòng quay lại ứng dụng RSale để thử lại.</p></body></html>";
data H_502_FAIL str "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<!doctype html><html><meta charset=utf-8><body style='font-family:sans-serif;padding:32px;text-align:center'><h2>Không thể đổi mã xác thực OAuth2</h2><p>Vui lòng kiểm tra cấu hình OAuth2 và thử lại từ RSale.</p></body></html>";
data H_404 str "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

// Vault JSON serialization
data VJ_1 str "{\"access_token\":";
data VJ_2 str ",\"refresh_token\":";
data VJ_3 str ",\"expires_at\":";

// Callback query parameter keys
data PK_CODE str "code";
data PK_STATE str "state";
data PK_ERROR str "error";

// Error messages
data ERR_EXCH str "Đổi mã xác thực OAuth2 thất bại";
data ERR_DENIED str "Người dùng từ chối cấp quyền OAuth2";
data ERR_NO_EMAIL str "Không đọc được địa chỉ email từ phản hồi OAuth2";
data ERR_CHUNKED str "transfer-encoding: chunked";

include "em_layout.wl";

const J_NUMBER = 4;
const J_STRING = 5;
const J_OBJECT = 7;

// Temporary HTTP response body span in em.st[1060..1062)
const OA_HTTP_BODY_OFF = 1060;
const OA_HTTP_BODY_LEN = 1061;
const OA_TMP_EXPIN = 1062;

func read_env(coff, clen, dst, cap) {
  m_ap_cd(M_TMP3, coff, clen);
  mem[M_TMP3 + clen] = 0;
  let ptr = c_getenv(@mem(M_TMP3, clen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > cap) { return -1; }
  c_memcpy(@aux(AUX_STR, n), ptr, n);
  let i = 0;
  while (i < n) { mem[dst + i] = aux[AUX_STR + i]; i += 1; }
  mem[dst + n] = 0;
  return n;
}

func fill_rand_aux(off, len) {
  let got = 0;
  while (got < len) {
    let r = c_getrandom(@aux(off + got, len - got), len - got, 0);
    if (r <= 0) { return -1; }
    got += r;
  }
  return 0;
}

func j_find_k(obj, coff, clen) {
  if (obj < 0) { return -1; }
  let i = 0;
  while (i < clen) { j_out[i] = cd[coff + i]; i += 1; }
  return json::obj_find_key(obj, 0, clen);
}

func j_str_to_mem(idx, dst, cap) {
  if (idx < 0 || json::node_kind(idx) != J_STRING) { return -1; }
  let n = json::unescape_str(idx, 0);
  if (n < 0 || n > cap) { return -1; }
  let i = 0;
  while (i < n) { mem[dst + i] = j_out[i]; i += 1; }
  mem[dst + n] = 0;
  return n;
}

func wipe_b64_js(n) {
  let i = 0;
  let l1 = region_len(b64_in); if (n < l1) { l1 = n; }
  while (i < l1) { b64_in[i] = 0; i += 1; }
  i = 0;
  let l2 = region_len(b64_out); if (n < l2) { l2 = n; }
  while (i < l2) { b64_out[i] = 0; i += 1; }
  i = 0;
  let l3 = region_len(j_src); if (n < l3) { l3 = n; }
  while (i < l3) { j_src[i] = 0; i += 1; }
  i = 0;
  let l4 = region_len(j_out); if (n < l4) { l4 = n; }
  while (i < l4) { j_out[i] = 0; i += 1; }
  return 0;
}

export func wipe_all() {
  m_zero(MO_CSEC, 512);
  m_zero(MO_CODE, 1024);
  m_zero(MO_PROXY, 512);
  m_zero(MO_VAULT_JSON, 8192);
  m_zero(MO_ACCESS, 4096);
  m_zero(MO_REFRESH, 4096);
  m_zero(MO_HTTP, 8192);
  st[OA_ACCESS_LEN] = 0;
  st[OA_REFRESH_LEN] = 0;
  st[OA_CODE_LEN] = 0;
  st[OA_CSEC_LEN] = 0;
  st[OA_PROXY_LEN] = 0;
  wipe_b64_js(8192);
  return 0;
}

func close_listener_and_clear_attempt(wipe_proxy) {
  if (st[OA_LISTEN_FD] >= 0) {
    c_close(st[OA_LISTEN_FD]);
    st[OA_LISTEN_FD] = -1;
  }
  st[OA_ACTIVE] = 0;
  st[OA_PORT] = 0;
  st[OA_EXPIRES_MS] = 0;
  m_zero(MO_STATE, 128);
  m_zero(MO_VERIFIER, 256);
  m_zero(MO_CHALLENGE, 256);
  st[OA_STATE_LEN] = 0;
  st[OA_VERIFIER_LEN] = 0;
  st[OA_CHALLENGE_LEN] = 0;
  if (wipe_proxy != 0) {
    m_zero(MO_PROXY, 512);
    st[OA_PROXY_LEN] = 0;
  }
  return 0;
}

export func init() {
  st[OA_ACTIVE] = 0;
  st[OA_PROVIDER] = 0;
  st[OA_LISTEN_FD] = -1;
  st[OA_PORT] = 0;
  st[OA_EXPIRES_MS] = 0;
  st[OA_SMTP_EXT_FD] = -1;
  return 0;
}

export func shutdown() {
  close_listener_and_clear_attempt(1);
  wipe_all();
  return 0;
}

// Constant-time equality on mem[a..a+alen) vs mem[b..b+blen)
func ct_eq_mem(a, alen, b, blen) {
  if (alen != blen || alen <= 0) { return 0; }
  let diff = 0;
  let i = 0;
  while (i < alen) {
    diff = diff | (mem[a + i] ^ mem[b + i]);
    i += 1;
  }
  return diff == 0 ? 1 : 0;
}

// Appends percent-encoded bytes from mem[src..src+len) into mem[dst..].
func url_encode_append(dst, src, len) {
  let p = dst;
  let i = 0;
  while (i < len) {
    let c = mem[src + i];
    let unres = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 95 || c == 46 || c == 126;
    if (unres) {
      mem[p] = c; p += 1;
    } else {
      mem[p] = 37;
      mem[p + 1] = cd[P_HEX_UP.off + ((c >> 4) & 15)];
      mem[p + 2] = cd[P_HEX_UP.off + (c & 15)];
      p += 3;
    }
    i += 1;
  }
  return p;
}

func hex_val(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 65 && c <= 70) { return c - 55; }
  if (c >= 97 && c <= 102) { return c - 87; }
  return -1;
}

func url_decode_to_mem(src, slen, dst, cap) {
  let i = 0; let op = 0;
  while (i < slen && op < cap) {
    let c = mem[src + i];
    if (c == 43) { mem[dst + op] = 32; op += 1; i += 1; }
    else if (c == 37 && i + 2 < slen) {
      let hi = hex_val(mem[src + i + 1]);
      let lo = hex_val(mem[src + i + 2]);
      if (hi >= 0 && lo >= 0) {
        mem[dst + op] = (hi << 4) | lo; op += 1; i += 3;
      } else {
        mem[dst + op] = c; op += 1; i += 1;
      }
    } else {
      mem[dst + op] = c; op += 1; i += 1;
    }
  }
  mem[dst + op] = 0;
  return op;
}

// Base64URL encode (no padding) of bytes in b64_in[0..in_len) -> mem[dst..]
func b64url_from_b64in(in_len, dst) {
  let bl = base64::encode(0, in_len, 0);
  if (bl <= 0) { return -1; }
  let op = 0;
  let i = 0;
  while (i < bl) {
    let c = b64_out[i];
    if (c == 61) { break; }
    if (c == 43) { c = 45; }
    else if (c == 47) { c = 95; }
    mem[dst + op] = c;
    op += 1;
    i += 1;
  }
  i = 0; while (i < in_len + 8) { b64_in[i] = 0; i += 1; }
  i = 0; while (i < bl + 8) { b64_out[i] = 0; i += 1; }
  return op;
}

// Loads OAuth2 config for prov (1=google, 2=microsoft) from <dataDir>/email-oauth.json + env overrides.
// Returns 0 on success, -200 if client_id missing (fail-closed!).
func load_oauth_cfg(prov) {
  st[OA_CID_LEN] = 0;
  st[OA_CSEC_LEN] = 0;
  st[OA_AURL_LEN] = 0;
  st[OA_TURL_LEN] = 0;
  m_ap_cd(MO_TENANT, K_COMMON.off, K_COMMON.len);
  st[OA_TENANT_LEN] = K_COMMON.len;

  // 1. Optional <dataDir>/email-oauth.json
  let dd = st[ST_DD_LEN];
  if (dd > 0 && dd + F_CFG_JSON.len < 3900) {
    m_cpy(M_TMP1, M_DATA_DIR, dd);
    m_ap_cd(M_TMP1 + dd, F_CFG_JSON.off, F_CFG_JSON.len);
    let plen = dd + F_CFG_JSON.len;
    mem[M_TMP1 + plen] = 0;
    // O_RDONLY | O_CLOEXEC | O_NOFOLLOW = 0xA0000
    let fd = c_open(@mem(M_TMP1, plen + 1), 0xA0000, 0);
    if (fd >= 0) {
      let tot = 0;
      while (tot < 8000) {
        let r = c_read(fd, @aux(AUX_STR, 4096), 4096);
        if (r <= 0) { break; }
        let take = tot + r <= 8000 ? r : (8000 - tot);
        let i = 0; while (i < take) { j_src[tot + i] = aux[AUX_STR + i]; aux[AUX_STR + i] = 0; i += 1; }
        tot += take;
      }
      c_close(fd);
      if (tot > 2) {
        let nc = json::parse(tot);
        if (nc >= 1 && json::node_kind(0) == J_OBJECT) {
          let sub = prov == 1 ? j_find_k(0, K_GOOGLE.off, K_GOOGLE.len) : j_find_k(0, K_MS.off, K_MS.len);
          if (sub >= 0 && json::node_kind(sub) == J_OBJECT) {
            let n = j_str_to_mem(j_find_k(sub, K_CID.off, K_CID.len), MO_CID, 500);
            if (n > 0) { st[OA_CID_LEN] = n; }
            n = j_str_to_mem(j_find_k(sub, K_CSEC.off, K_CSEC.len), MO_CSEC, 500);
            if (n > 0) { st[OA_CSEC_LEN] = n; }
            n = j_str_to_mem(j_find_k(sub, K_AURL.off, K_AURL.len), MO_AURL, 500);
            if (n > 0) { st[OA_AURL_LEN] = n; }
            n = j_str_to_mem(j_find_k(sub, K_TURL.off, K_TURL.len), MO_TURL, 500);
            if (n > 0) { st[OA_TURL_LEN] = n; }
            n = j_str_to_mem(j_find_k(sub, K_TENANT.off, K_TENANT.len), MO_TENANT, 200);
            if (n > 0) { st[OA_TENANT_LEN] = n; }
          }
        }
        wipe_b64_js(tot + 64);
      }
    }
  }

  // 2. Env overrides
  if (prov == 1) {
    let n = read_env(E_G_CID.off, E_G_CID.len, MO_CID, 500);
    if (n > 0) { st[OA_CID_LEN] = n; }
    n = read_env(E_G_CSEC.off, E_G_CSEC.len, MO_CSEC, 500);
    if (n > 0) { st[OA_CSEC_LEN] = n; }
    n = read_env(E_G_AURL.off, E_G_AURL.len, MO_AURL, 500);
    if (n > 0) { st[OA_AURL_LEN] = n; }
    n = read_env(E_G_TURL.off, E_G_TURL.len, MO_TURL, 500);
    if (n > 0) { st[OA_TURL_LEN] = n; }
    if (st[OA_AURL_LEN] <= 0) {
      m_ap_cd(MO_AURL, U_G_AUTH.off, U_G_AUTH.len);
      st[OA_AURL_LEN] = U_G_AUTH.len;
    }
    if (st[OA_TURL_LEN] <= 0) {
      m_ap_cd(MO_TURL, U_G_TOK.off, U_G_TOK.len);
      st[OA_TURL_LEN] = U_G_TOK.len;
    }
  } else {
    let n = read_env(E_M_CID.off, E_M_CID.len, MO_CID, 500);
    if (n > 0) { st[OA_CID_LEN] = n; }
    n = read_env(E_M_CSEC.off, E_M_CSEC.len, MO_CSEC, 500);
    if (n > 0) { st[OA_CSEC_LEN] = n; }
    n = read_env(E_M_TEN.off, E_M_TEN.len, MO_TENANT, 200);
    if (n > 0) { st[OA_TENANT_LEN] = n; }
    n = read_env(E_M_AURL.off, E_M_AURL.len, MO_AURL, 500);
    if (n > 0) { st[OA_AURL_LEN] = n; }
    n = read_env(E_M_TURL.off, E_M_TURL.len, MO_TURL, 500);
    if (n > 0) { st[OA_TURL_LEN] = n; }
    if (st[OA_AURL_LEN] <= 0) {
      let p = m_ap_cd(MO_AURL, U_M_PRE.off, U_M_PRE.len);
      p = m_cpy(p, MO_TENANT, st[OA_TENANT_LEN]);
      p = m_ap_cd(p, U_M_AUTH_SUF.off, U_M_AUTH_SUF.len);
      st[OA_AURL_LEN] = p - MO_AURL;
    }
    if (st[OA_TURL_LEN] <= 0) {
      let p = m_ap_cd(MO_TURL, U_M_PRE.off, U_M_PRE.len);
      p = m_cpy(p, MO_TENANT, st[OA_TENANT_LEN]);
      p = m_ap_cd(p, U_M_TOK_SUF.off, U_M_TOK_SUF.len);
      st[OA_TURL_LEN] = p - MO_TURL;
    }
  }

  if (st[OA_CID_LEN] <= 0) {
    m_zero(MO_CSEC, 512);
    st[OA_CSEC_LEN] = 0;
    return -200;
  }
  return 0;
}

// Detached browser open via double-fork + execlp("xdg-open", "xdg-open", url, NULL).
// Skipped when RSALE_OAUTH_NO_BROWSER == "1".
func try_open_browser(url_off, url_len) {
  let nb = read_env(E_NO_BRW.off, E_NO_BRW.len, M_TMP1, 32);
  if (nb == 1 && mem[M_TMP1] == 49) { return 0; }
  mem[url_off + url_len] = 0;
  m_ap_cd(M_TMP2, P_XDG.off, P_XDG.len); mem[M_TMP2 + P_XDG.len] = 0;
  m_ap_cd(M_TMP2 + 32, P_DEVNULL.off, P_DEVNULL.len); mem[M_TMP2 + 32 + P_DEVNULL.len] = 0;
  let pid = c_fork();
  if (pid < 0) { return -1; }
  if (pid == 0) {
    let pid2 = c_fork();
    if (pid2 == 0) {
      let nfd = c_open(@mem(M_TMP2 + 32, P_DEVNULL.len + 1), 2, 0);
      if (nfd >= 0) {
        c_dup2(nfd, 0); c_dup2(nfd, 1); c_dup2(nfd, 2);
        if (nfd > 2) { c_close(nfd); }
      }
      c_execlp(@mem(M_TMP2, P_XDG.len + 1), @mem(M_TMP2, P_XDG.len + 1), @mem(url_off, url_len + 1), 0);
      c_exit(127);
    }
    c_exit(0);
  }
  c_waitpid(pid, @aux(AUX_CRYPTO, 8), 0);
  return 0;
}

// Starts OAuth2 PKCE S256 flow + binds 127.0.0.1:0 loopback callback listener (180s timeout).
// Caller populates MO_LABEL/OA_LABEL_LEN, MO_COLOR/OA_COLOR_LEN, MO_PROXY/OA_PROXY_LEN before calling.
export func start_oauth(prov, now_ms) {
  if (prov != 1 && prov != 2) { m_zero(MO_PROXY, 512); st[OA_PROXY_LEN] = 0; return -1; }
  let cfg_rc = load_oauth_cfg(prov);
  if (cfg_rc < 0) { m_zero(MO_PROXY, 512); st[OA_PROXY_LEN] = 0; return cfg_rc; }

  // Close any prior active attempt cleanly (keep new attempt's MO_PROXY just populated by caller)
  close_listener_and_clear_attempt(0);

  // Generate attemptId ("oa-" + 16 hex), state (32 hex), code_verifier (43 Base64URL chars from 32 random bytes)
  if (fill_rand_aux(AUX_CRYPTO, 64) < 0) { close_listener_and_clear_attempt(1); return -2; }

  // attemptId: 8 random bytes -> 16 hex
  let p = m_ap_cd(MO_ATTEMPT, P_ATT_PFX.off, P_ATT_PFX.len);
  let i = 0;
  while (i < 8) {
    let b = aux[AUX_CRYPTO + i];
    mem[p] = cd[P_HEX.off + ((b >> 4) & 15)];
    mem[p + 1] = cd[P_HEX.off + (b & 15)];
    p += 2; i += 1;
  }
  st[OA_ATTEMPT_LEN] = p - MO_ATTEMPT;

  // state: 16 random bytes -> 32 hex
  p = MO_STATE;
  i = 8;
  while (i < 24) {
    let b = aux[AUX_CRYPTO + i];
    mem[p] = cd[P_HEX.off + ((b >> 4) & 15)];
    mem[p + 1] = cd[P_HEX.off + (b & 15)];
    p += 2; i += 1;
  }
  st[OA_STATE_LEN] = 32;

  // code_verifier: 32 random bytes -> 43 Base64URL chars
  i = 0;
  while (i < 32) { b64_in[i] = aux[AUX_CRYPTO + 24 + i]; i += 1; }
  aux_zero(AUX_CRYPTO, 64);
  let vlen = b64url_from_b64in(32, MO_VERIFIER);
  if (vlen < 43) { close_listener_and_clear_attempt(1); return -3; }
  st[OA_VERIFIER_LEN] = vlen;

  // code_challenge = BASE64URL(SHA256(code_verifier))
  i = 0;
  while (i < vlen) { sha_msg[i] = mem[MO_VERIFIER + i]; i += 1; }
  let dlen = sha256::digest(0, vlen, 0);
  i = 0; while (i < vlen) { sha_msg[i] = 0; i += 1; }
  if (dlen != 32) { close_listener_and_clear_attempt(1); return -4; }
  i = 0; while (i < 32) { b64_in[i] = sha_out[i]; sha_out[i] = 0; i += 1; }
  let clen = b64url_from_b64in(32, MO_CHALLENGE);
  if (clen <= 0) { close_listener_and_clear_attempt(1); return -5; }
  st[OA_CHALLENGE_LEN] = clen;

  // Bind 127.0.0.1:0 loopback TCP listener (SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC = 1 | 2048 | 524288 = 526337)
  let lfd = c_socket(2, 526337, 0);
  if (lfd < 0) { close_listener_and_clear_attempt(1); return -6; }
  m_zero(M_TMP1, 32);
  mem[M_TMP1] = 1;
  c_setsockopt(lfd, 1, 2, @mem(M_TMP1, 4), 4); // SO_REUSEADDR=2
  // sockaddr_in: AF_INET=2, port=0, addr=127.0.0.1
  m_zero(M_TMP1 + 16, 16);
  mem[M_TMP1 + 16] = 2;
  mem[M_TMP1 + 20] = 127; mem[M_TMP1 + 23] = 1;
  if (c_bind(lfd, @mem(M_TMP1 + 16, 16), 16) != 0) {
    c_close(lfd); close_listener_and_clear_attempt(1); return -7;
  }
  if (c_listen(lfd, 4) != 0) {
    c_close(lfd); close_listener_and_clear_attempt(1); return -8;
  }
  aux_zero(AUX_CRYPTO, 32);
  m_st64le(M_TMP1, 16);
  if (c_getsockname(lfd, @aux(AUX_CRYPTO, 16), @mem(M_TMP1, 4)) != 0) {
    c_close(lfd); close_listener_and_clear_attempt(1); return -9;
  }
  let port = (aux[AUX_CRYPTO + 2] << 8) | aux[AUX_CRYPTO + 3];
  if (port <= 0) { c_close(lfd); close_listener_and_clear_attempt(1); return -10; }

  st[OA_LISTEN_FD] = lfd;
  st[OA_PORT] = port;
  st[OA_PROVIDER] = prov;
  st[OA_ACTIVE] = 1;
  st[OA_EXPIRES_MS] = now_ms + 180000;

  // Build redirect_uri = "http://127.0.0.1:<port>/oauth2/callback"
  p = m_ap_cd(MO_REDIR, P_REDIR_PRE.off, P_REDIR_PRE.len);
  p = m_ap_i(p, port);
  p = m_ap_cd(p, P_REDIR_SUF.off, P_REDIR_SUF.len);
  st[OA_REDIR_LEN] = p - MO_REDIR;

  // Build full authUrl in MO_URL
  p = m_cpy(MO_URL, MO_AURL, st[OA_AURL_LEN]);
  p = m_ap_cd(p, Q_CID.off, Q_CID.len);
  p = url_encode_append(p, MO_CID, st[OA_CID_LEN]);
  p = m_ap_cd(p, Q_REDIR.off, Q_REDIR.len);
  p = url_encode_append(p, MO_REDIR, st[OA_REDIR_LEN]);
  p = m_ap_cd(p, Q_RESP_CODE.off, Q_RESP_CODE.len);
  if (prov == 1) {
    m_ap_cd(M_TMP2, U_G_SCOPE.off, U_G_SCOPE.len);
    p = url_encode_append(p, M_TMP2, U_G_SCOPE.len);
    p = m_ap_cd(p, Q_G_EXTRA.off, Q_G_EXTRA.len);
  } else {
    m_ap_cd(M_TMP2, U_M_SCOPE.off, U_M_SCOPE.len);
    p = url_encode_append(p, M_TMP2, U_M_SCOPE.len);
  }
  p = m_ap_cd(p, Q_PKCE.off, Q_PKCE.len);
  p = m_cpy(p, MO_CHALLENGE, st[OA_CHALLENGE_LEN]);
  p = m_ap_cd(p, Q_STATE.off, Q_STATE.len);
  p = m_cpy(p, MO_STATE, st[OA_STATE_LEN]);
  st[OA_URL_LEN] = p - MO_URL;

  try_open_browser(MO_URL, st[OA_URL_LEN]);
  return 0;
}

export func cancel_oauth(att_off, att_len) {
  if (st[OA_ACTIVE] == 0) { return 0; }
  if (att_len > 0 && !ct_eq_mem(att_off, att_len, MO_ATTEMPT, st[OA_ATTEMPT_LEN])) {
    return 0;
  }
  close_listener_and_clear_attempt(1);
  wipe_all();
  return 1;
}

export func check_timeout(now_ms) {
  if (st[OA_ACTIVE] == 0) { return 0; }
  if (now_ms >= st[OA_EXPIRES_MS]) {
    close_listener_and_clear_attempt(1);
    wipe_all();
    return 1;
  }
  return 0;
}

// ---------------- Minimal HTTPS/HTTP POST client (TLS 1.2/1.3 + RSALE_EMAIL_CA_FILE + Proxy) ----------------

func poll_sock(fd, ev, tms) {
  aux_st32le(AUX_CRYPTO + 128, fd);
  aux_st16le(AUX_CRYPTO + 132, ev);
  aux_st16le(AUX_CRYPTO + 134, 0);
  let r = c_poll(@aux(AUX_CRYPTO + 128, 8), 1, tms);
  if (r <= 0) { return r; }
  let rev = aux_ld16le(AUX_CRYPTO + 134);
  if ((rev & 40) != 0 && (rev & ev) == 0) { return -1; }
  return 1;
}

func sock_send_all_mem(fd, off, len) {
  let sent = 0;
  while (sent < len) {
    if (poll_sock(fd, 4, 15000) <= 0) { return -1; }
    let n = c_send(fd, @mem(off + sent, len - sent), len - sent, 16384);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func tls_flush_oa(fd, sess) {
  let steps = 0;
  let total = 0;
  while (steps < 256) {
    let n = tls::drain_ciphertext(sess, 0, 16384);
    if (n < 0) { return -1; }
    if (n == 0) { return total; }
    let i = 0; while (i < n) { mem[M_TMP3 + i] = tls_cipher[i]; i += 1; }
    if (sock_send_all_mem(fd, M_TMP3, n) < 0) { return -1; }
    total += n;
    steps += 1;
  }
  return -1;
}

func tls_feed_oa(fd, sess, tms) {
  if (poll_sock(fd, 1, tms) <= 0) { return -1; }
  let n = c_recv(fd, @aux(AUX_STR, 4096), 4096, 0);
  if (n <= 0) { return n; }
  let i = 0; while (i < n) { tls_cipher[i] = aux[AUX_STR + i]; i += 1; }
  if (tls::feed_ciphertext(sess, 0, n) < 0) { return -1; }
  return n;
}

// Sends HTTP(S) POST application/x-www-form-urlencoded to url_off/url_len with body at body_off/body_len.
// Stores response body in MO_HTTP[OA_HTTP_BODY_OFF .. +OA_HTTP_BODY_LEN]. Returns HTTP status code or <0.
func http_post_form(url_sp, body_sp, pxy_sp) {
  let url_off = sp_off(url_sp); let url_len = sp_len(url_sp);
  let body_off = sp_off(body_sp); let body_len = sp_len(body_sp);
  let pxy_off = sp_off(pxy_sp); let pxy_len = sp_len(pxy_sp);
  let is_tls = 1;
  let p = 0;
  if (url_len > P_HTTPS.len && m_eq_ci_cd(url_off, P_HTTPS.len, P_HTTPS.off, P_HTTPS.len)) {
    is_tls = 1; p = P_HTTPS.len;
  } else if (url_len > P_HTTP.len && m_eq_ci_cd(url_off, P_HTTP.len, P_HTTP.off, P_HTTP.len)) {
    is_tls = 0; p = P_HTTP.len;
  } else {
    return -10;
  }

  // Split host[:port] and /path
  let slash = p;
  while (slash < url_len && mem[url_off + slash] != 47) { slash += 1; }
  let col = -1;
  let k = slash - 1;
  while (k >= p) { if (mem[url_off + k] == 58) { col = k; break; } k -= 1; }
  let h_off = url_off + p;
  let h_len = col > p ? (col - p) : (slash - p);
  let port = is_tls ? 443 : 80;
  if (col > p) {
    let pv = 0;
    let i = col + 1;
    while (i < slash && mem[url_off + i] >= 48 && mem[url_off + i] <= 57) {
      pv = pv * 10 + (mem[url_off + i] - 48);
      i += 1;
    }
    if (pv > 0 && pv <= 65535) { port = pv; }
  }
  if (h_len <= 0 || h_len > 255) { return -11; }

  // Copy host to M_ERR_TMP + 12288 (disjoint from MN_HOST/M_TMP1, M_TMP2, M_TMP3 used by dial_tcp & tls_flush_oa)
  let host_buf = M_ERR_TMP + 12288;
  m_cpy(host_buf, h_off, h_len);

  // Build full HTTP request in MO_HTTP (up to 7 KiB)
  let req = MO_HTTP;
  req = m_ap_cd(req, H_POST.off, H_POST.len);
  if (slash < url_len) {
    req = m_cpy(req, url_off + slash, url_len - slash);
  } else {
    mem[req] = 47; req += 1;
  }
  req = m_ap_cd(req, H_H11.off, H_H11.len);
  req = m_cpy(req, host_buf, h_len);
  if ((is_tls && port != 443) || (!is_tls && port != 80)) {
    mem[req] = 58; req += 1;
    req = m_ap_i(req, port);
  }
  req = m_ap_cd(req, H_CT.off, H_CT.len);
  req = m_ap_i(req, body_len);
  req = m_ap_cd(req, H_CLOSE.off, H_CLOSE.len);
  if (req - MO_HTTP + body_len > 8100) { m_zero(MO_HTTP, 8192); return -12; }
  req = m_cpy(req, body_off, body_len);
  let req_len = req - MO_HTTP;

  let fd = em_imap::dial_tcp(sp_mk(host_buf, h_len), port, sp_mk(pxy_off, pxy_len));
  if (fd < 0) { m_zero(MO_HTTP, 8192); return -13; }

  let ctx = -1;
  let sess = -1;
  let resp_len = 0;
  let ok = 1;

  if (is_tls) {
    ctx = tls::ctx_client_new(1);
    if (ctx < 0) { ok = 0; }
    if (ok && st[ST_CA_LEN] > 0 && st[ST_CA_LEN] < 4000) {
      let i = 0; while (i < st[ST_CA_LEN]) { tls_str[i] = mem[M_CA_FILE + i]; i += 1; }
      if (tls::ctx_load_ca_file(ctx, 0, st[ST_CA_LEN]) < 0) { ok = 0; }
    }
    if (ok) {
      let i = 0; while (i < h_len) { tls_str[i] = mem[host_buf + i]; i += 1; }
      sess = tls::session_new(ctx, 0, 0, h_len);
      if (sess < 0) { ok = 0; }
    }
    if (ok) {
      let steps = 0;
      let hs_done = 0;
      while (steps < 256) {
        let hs = tls::handshake_step(sess);
        let fl = tls_flush_oa(fd, sess);
        if (fl < 0) { ok = 0; break; }
        if (hs == 1) { hs_done = 1; break; }
        if (hs == 0) {
          if (fl == 0) {
            if (tls_feed_oa(fd, sess, 15000) <= 0) { ok = 0; break; }
          }
        } else { ok = 0; break; }
        steps += 1;
      }
      if (!hs_done) { ok = 0; }
      if (ok && tls_slots[2] != 0) { ok = 0; } // X509_V_OK
    }
    // Send request over TLS & immediately wipe request + tls_plain
    if (ok) {
      let sent = 0;
      while (sent < req_len) {
        let chunk = req_len - sent;
        if (chunk > 4096) { chunk = 4096; }
        let i = 0; while (i < chunk) { tls_plain[i] = mem[MO_HTTP + sent + i]; i += 1; }
        let wn = tls::write_plain(sess, 0, chunk);
        i = 0; while (i < chunk) { tls_plain[i] = 0; i += 1; }
        if (wn <= 0) { ok = 0; break; }
        if (tls_flush_oa(fd, sess) < 0) { ok = 0; break; }
        sent += wn;
      }
    }
    m_zero(MO_HTTP, 8192);
    // Read response into MO_HTTP
    if (ok) {
      let steps = 0;
      while (steps < 128 && resp_len < 8100) {
        let rn = tls::read_plain(sess, 0, 8100 - resp_len);
        if (rn > 0) {
          let i = 0; while (i < rn) { mem[MO_HTTP + resp_len + i] = tls_plain[i]; tls_plain[i] = 0; i += 1; }
          resp_len += rn;
        } else if (rn == -1) {
          break; // clean TLS EOF
        } else if (rn == 0) {
          tls_flush_oa(fd, sess);
          let fd_r = tls_feed_oa(fd, sess, 10000);
          if (fd_r <= 0) { break; }
        } else {
          break;
        }
        steps += 1;
      }
    }
    if (sess >= 0) { tls::shutdown(sess); tls_flush_oa(fd, sess); tls::session_free(sess); }
    if (ctx >= 0) { tls::ctx_free(ctx); }
  } else {
    if (sock_send_all_mem(fd, MO_HTTP, req_len) < 0) { ok = 0; }
    m_zero(MO_HTTP, 8192);
    if (ok) {
      while (resp_len < 8100) {
        if (poll_sock(fd, 1, 10000) <= 0) { break; }
        let n = c_recv(fd, @aux(AUX_STR, 4096), 4096, 0);
        if (n <= 0) { break; }
        let take = resp_len + n <= 8100 ? n : (8100 - resp_len);
        let i = 0; while (i < take) { mem[MO_HTTP + resp_len + i] = aux[AUX_STR + i]; aux[AUX_STR + i] = 0; i += 1; }
        resp_len += take;
      }
    }
  }
  c_close(fd);
  if (!ok || resp_len < 12) { m_zero(MO_HTTP, 8192); return -14; }

  // Parse HTTP status code (e.g. "HTTP/1.1 200 OK")
  let sp = 0;
  while (sp < resp_len && mem[MO_HTTP + sp] != 32) { sp += 1; }
  while (sp < resp_len && mem[MO_HTTP + sp] == 32) { sp += 1; }
  let code = 0;
  let d = 0;
  while (d < 3 && sp + d < resp_len && mem[MO_HTTP + sp + d] >= 48 && mem[MO_HTTP + sp + d] <= 57) {
    code = code * 10 + (mem[MO_HTTP + sp + d] - 48);
    d += 1;
  }

  // Locate body after \r\n\r\n
  let sep = -1;
  let i = 0;
  while (i + 3 < resp_len) {
    if (mem[MO_HTTP + i] == 13 && mem[MO_HTTP + i + 1] == 10 && mem[MO_HTTP + i + 2] == 13 && mem[MO_HTTP + i + 3] == 10) {
      sep = i + 4; break;
    }
    i += 1;
  }
  if (sep < 0) { m_zero(MO_HTTP, 8192); return -15; }
  let boff = MO_HTTP + sep;
  let blen = resp_len - sep;

  // Handle simple chunked transfer encoding if first byte is not '{' and header had "chunked"
  if (blen > 4 && mem[boff] != 123) {
    let cs = 0;
    while (cs < blen && mem[boff + cs] != 10) { cs += 1; }
    if (cs + 1 < blen && mem[boff + cs + 1] == 123) {
      boff = boff + cs + 1;
      blen = blen - (cs + 1);
      // Trim trailing chunked footer after last '}'
      while (blen > 0 && mem[boff + blen - 1] != 125) { blen -= 1; }
    }
  }
  st[OA_HTTP_BODY_OFF] = boff;
  st[OA_HTTP_BODY_LEN] = blen;
  return code;
}

// Extracts email (and optional display name) from a JWT id_token at mem[tok_off..tok_off+tok_len).
func extract_email_from_jwt(tok_off, tok_len) {
  let d1 = -1; let d2 = -1;
  let i = 0;
  while (i < tok_len) {
    if (mem[tok_off + i] == 46) {
      if (d1 < 0) { d1 = i; } else { d2 = i; break; }
    }
    i += 1;
  }
  if (d1 < 0 || d2 <= d1 + 1) { return 0; }
  let plen = d2 - d1 - 1;
  if (plen <= 0 || plen > 4000) { return 0; }
  // Base64URL -> standard Base64 with '=' padding into b64_in
  i = 0;
  while (i < plen) {
    let c = mem[tok_off + d1 + 1 + i];
    if (c == 45) { c = 43; }
    else if (c == 95) { c = 47; }
    b64_in[i] = c;
    i += 1;
  }
  let pad_len = plen;
  while ((pad_len & 3) != 0) { b64_in[pad_len] = 61; pad_len += 1; }
  let dl = base64::decode(0, pad_len, 0);
  i = 0; while (i < pad_len) { b64_in[i] = 0; i += 1; }
  if (dl <= 2 || dl > 4096) {
    i = 0; while (i < 4096) { b64_out[i] = 0; i += 1; }
    return 0;
  }
  i = 0; while (i < dl) { j_src[i] = b64_out[i]; b64_out[i] = 0; i += 1; }
  let nc = json::parse(dl);
  let found = 0;
  if (nc >= 1 && json::node_kind(0) == J_OBJECT) {
    let el = j_str_to_mem(j_find_k(0, K_EMAIL.off, K_EMAIL.len), MO_EMAIL, 320);
    if (el <= 0) { el = j_str_to_mem(j_find_k(0, K_PREF_USER.off, K_PREF_USER.len), MO_EMAIL, 320); }
    if (el <= 0) { el = j_str_to_mem(j_find_k(0, K_UPN.off, K_UPN.len), MO_EMAIL, 320); }
    if (el > 0) { st[OA_EMAIL_LEN] = el; found = 1; }
    let nl = j_str_to_mem(j_find_k(0, K_NAME.off, K_NAME.len), MO_NAME, 250);
    if (nl > 0) { st[OA_NAME_LEN] = nl; }
  }
  wipe_b64_js(dl + 64);
  return found;
}

// Parses OAuth2 token JSON body into MO_ACCESS, MO_REFRESH, OA_TOK_EXPIRES_AT, and optional MO_EMAIL/MO_NAME.
// If keep_old_refresh!=0 and response omits refresh_token, preserves existing MO_REFRESH.
func parse_token_response(boff, blen, keep_old_refresh) {
  if (blen <= 2 || blen > 8100) { return -1; }
  let i = 0;
  while (i < blen) { j_src[i] = mem[boff + i]; i += 1; }
  let nc = json::parse(blen);
  if (nc < 1 || json::node_kind(0) != J_OBJECT) { wipe_b64_js(blen + 64); return -2; }

  let al = j_str_to_mem(j_find_k(0, K_ATOK.off, K_ATOK.len), MO_ACCESS, 4000);
  if (al <= 0) { wipe_b64_js(blen + 64); return -3; }
  st[OA_ACCESS_LEN] = al;

  let rl = j_str_to_mem(j_find_k(0, K_RTOK.off, K_RTOK.len), M_TMP2, 4000);
  if (rl > 0) {
    m_cpy(MO_REFRESH, M_TMP2, rl);
    m_zero(M_TMP2, rl);
    st[OA_REFRESH_LEN] = rl;
  } else if (!keep_old_refresh) {
    st[OA_REFRESH_LEN] = 0;
  }

  let exp_idx = j_find_k(0, K_EXPIN.off, K_EXPIN.len);
  let exp_in = 3600;
  if (exp_idx >= 0 && json::node_kind(exp_idx) == J_NUMBER) {
    let v = json::read_i64(exp_idx);
    if (v > 0) { exp_in = v; }
  }
  st[OA_TOK_EXPIRES_AT] = c_time(0) + exp_in;

  // Extract email directly or from id_token JWT
  if (!keep_old_refresh) {
    st[OA_EMAIL_LEN] = 0;
    st[OA_NAME_LEN] = 0;
    let el = j_str_to_mem(j_find_k(0, K_EMAIL.off, K_EMAIL.len), MO_EMAIL, 320);
    if (el > 0) { st[OA_EMAIL_LEN] = el; }
    let nl = j_str_to_mem(j_find_k(0, K_NAME.off, K_NAME.len), MO_NAME, 250);
    if (nl > 0) { st[OA_NAME_LEN] = nl; }
    let idl = j_str_to_mem(j_find_k(0, K_IDTOK.off, K_IDTOK.len), M_TMP2, 4096);
    wipe_b64_js(blen + 64);
    if (st[OA_EMAIL_LEN] <= 0 && idl > 0) {
      extract_email_from_jwt(M_TMP2, idl);
    }
    if (idl > 0) { m_zero(M_TMP2, idl); }
  } else {
    wipe_b64_js(blen + 64);
  }
  return 0;
}

// Extracts query parameter `koff/klen` from query string mem[qoff..qoff+qlen) into dst/cap (URL-decoded).
func extract_query_param(q_sp, k_sp, dst_sp) {
  let qoff = sp_off(q_sp); let qlen = sp_len(q_sp);
  let koff = sp_off(k_sp); let klen = sp_len(k_sp);
  let dst = sp_off(dst_sp); let cap = sp_len(dst_sp);
  let i = 0;
  while (i < qlen) {
    let ks = i;
    while (i < qlen && mem[qoff + i] != 61 && mem[qoff + i] != 38) { i += 1; }
    let kl = i - ks;
    let vs = i;
    let vl = 0;
    if (i < qlen && mem[qoff + i] == 61) {
      i += 1; vs = i;
      while (i < qlen && mem[qoff + i] != 38) { i += 1; }
      vl = i - vs;
    }
    if (i < qlen && mem[qoff + i] == 38) { i += 1; }
    if (kl == klen && m_eq_cd(qoff + ks, kl, koff, klen)) {
      return url_decode_to_mem(qoff + vs, vl, dst, cap);
    }
  }
  return -1;
}

func send_http_cd(cfd, coff, clen) {
  m_ap_cd(M_TMP3, coff, clen);
  sock_send_all_mem(cfd, M_TMP3, clen);
  return 0;
}

// Called when poll() sees POLLIN on st[OA_LISTEN_FD].
// Returns: 0 = ignored/bad state (listener stays open!), 1 = exchanged OK (caller saves DB + vault), -1 = error.
export func handle_callback() {
  let lfd = st[OA_LISTEN_FD];
  if (lfd < 0 || st[OA_ACTIVE] == 0) { return 0; }
  m_st64le(M_TMP1, 16);
  let cfd = c_accept(lfd, @aux(AUX_CRYPTO, 16), @mem(M_TMP1, 4));
  if (cfd < 0) { return 0; }

  // Read HTTP request (up to 4 KiB)
  let rlen = 0;
  if (poll_sock(cfd, 1, 5000) > 0) {
    let n = c_recv(cfd, @aux(AUX_STR, 4096), 4096, 0);
    if (n > 0) {
      let i = 0; while (i < n) { mem[MO_HTTP + i] = aux[AUX_STR + i]; aux[AUX_STR + i] = 0; i += 1; }
      rlen = n;
    }
  }
  if (rlen < P_CB_PATH.len || !m_pfx_cd(MO_HTTP, rlen, P_CB_PATH.off, P_CB_PATH.len)) {
    send_http_cd(cfd, H_404.off, H_404.len);
    c_close(cfd);
    m_zero(MO_HTTP, rlen);
    return 0;
  }

  // Extract query string between '?' and ' ' / '\r'
  let qst = P_CB_PATH.len;
  while (qst < rlen && mem[MO_HTTP + qst] != 63 && mem[MO_HTTP + qst] != 32 && mem[MO_HTTP + qst] != 13) { qst += 1; }
  let qen = qst;
  if (qst < rlen && mem[MO_HTTP + qst] == 63) {
    qst += 1;
    qen = qst;
    while (qen < rlen && mem[MO_HTTP + qen] != 32 && mem[MO_HTTP + qen] != 13 && mem[MO_HTTP + qen] != 10) { qen += 1; }
  }
  let qlen = qen - qst;

  // Validate state in CONSTANT TIME (CSRF defense)!
  let got_st_l = extract_query_param(sp_mk(MO_HTTP + qst, qlen), sp_mk(PK_STATE.off, PK_STATE.len), sp_mk(M_TMP1, 128));
  if (!ct_eq_mem(M_TMP1, got_st_l, MO_STATE, st[OA_STATE_LEN])) {
    send_http_cd(cfd, H_400_STATE.off, H_400_STATE.len);
    c_close(cfd);
    m_zero(M_TMP1, 128);
    m_zero(MO_HTTP, rlen);
    return 0; // Keep listener open; refuse forged callback!
  }
  m_zero(M_TMP1, 128);

  // Check for OAuth error parameter
  let err_l = extract_query_param(sp_mk(MO_HTTP + qst, qlen), sp_mk(PK_ERROR.off, PK_ERROR.len), sp_mk(M_TMP1, 256));
  if (err_l > 0) {
    send_http_cd(cfd, H_400_DENY.off, H_400_DENY.len);
    c_close(cfd);
    m_ap_cd(M_ERR, ERR_DENIED.off, ERR_DENIED.len);
    st[ST_ERR_LEN] = ERR_DENIED.len;
    close_listener_and_clear_attempt(1);
    wipe_all();
    return -1;
  }

  let code_l = extract_query_param(sp_mk(MO_HTTP + qst, qlen), sp_mk(PK_CODE.off, PK_CODE.len), sp_mk(MO_CODE, 1000));
  m_zero(MO_HTTP, rlen);
  if (code_l <= 0) {
    send_http_cd(cfd, H_400_DENY.off, H_400_DENY.len);
    c_close(cfd);
    m_ap_cd(M_ERR, ERR_EXCH.off, ERR_EXCH.len);
    st[ST_ERR_LEN] = ERR_EXCH.len;
    close_listener_and_clear_attempt(1);
    wipe_all();
    return -1;
  }
  st[OA_CODE_LEN] = code_l;

  // Build form POST body in MO_VAULT_JSON (8 KiB transient buffer)
  let bp = m_ap_cd(MO_VAULT_JSON, F_GRANT_CODE.off, F_GRANT_CODE.len);
  bp = url_encode_append(bp, MO_CODE, code_l);
  bp = m_ap_cd(bp, F_REDIR.off, F_REDIR.len);
  bp = url_encode_append(bp, MO_REDIR, st[OA_REDIR_LEN]);
  bp = m_ap_cd(bp, F_CID.off, F_CID.len);
  bp = url_encode_append(bp, MO_CID, st[OA_CID_LEN]);
  bp = m_ap_cd(bp, F_VERIF.off, F_VERIF.len);
  bp = url_encode_append(bp, MO_VERIFIER, st[OA_VERIFIER_LEN]);
  if (st[OA_CSEC_LEN] > 0) {
    bp = m_ap_cd(bp, F_CSEC.off, F_CSEC.len);
    bp = url_encode_append(bp, MO_CSEC, st[OA_CSEC_LEN]);
  }
  let blen = bp - MO_VAULT_JSON;

  let hcode = http_post_form(sp_mk(MO_TURL, st[OA_TURL_LEN]), sp_mk(MO_VAULT_JSON, blen), sp_mk(MO_PROXY, st[OA_PROXY_LEN]));
  m_zero(MO_VAULT_JSON, blen + 16);
  m_zero(MO_CODE, 1024);
  st[OA_CODE_LEN] = 0;

  if (hcode != 200) {
    send_http_cd(cfd, H_502_FAIL.off, H_502_FAIL.len);
    c_close(cfd);
    m_ap_cd(M_ERR, ERR_EXCH.off, ERR_EXCH.len);
    st[ST_ERR_LEN] = ERR_EXCH.len;
    close_listener_and_clear_attempt(1);
    wipe_all();
    return -1;
  }

  let prc = parse_token_response(st[OA_HTTP_BODY_OFF], st[OA_HTTP_BODY_LEN], 0);
  m_zero(MO_HTTP, 8192);
  if (prc < 0 || st[OA_EMAIL_LEN] <= 0) {
    send_http_cd(cfd, H_502_FAIL.off, H_502_FAIL.len);
    c_close(cfd);
    if (st[OA_EMAIL_LEN] <= 0) {
      m_ap_cd(M_ERR, ERR_NO_EMAIL.off, ERR_NO_EMAIL.len);
      st[ST_ERR_LEN] = ERR_NO_EMAIL.len;
    } else {
      m_ap_cd(M_ERR, ERR_EXCH.off, ERR_EXCH.len);
      st[ST_ERR_LEN] = ERR_EXCH.len;
    }
    close_listener_and_clear_attempt(1);
    wipe_all();
    return -1;
  }

  send_http_cd(cfd, H_200_HTML.off, H_200_HTML.len);
  c_close(cfd);
  // Keep MO_PROXY just for immediate upsert_oauth_account() which encrypts & zeroizes it right away!
  close_listener_and_clear_attempt(0);
  return 1;
}

// Serializes MO_ACCESS + MO_REFRESH + OA_TOK_EXPIRES_AT into encrypted secret_vault under email_acc_<acc_id>,
// then zeroizes all plaintext buffers.
export func store_current_tokens(acc_id) {
  let p = m_ap_cd(MO_VAULT_JSON, VJ_1.off, VJ_1.len);
  p = m_ap_jstr(p, MO_ACCESS, st[OA_ACCESS_LEN]);
  p = m_ap_cd(p, VJ_2.off, VJ_2.len);
  p = m_ap_jstr(p, MO_REFRESH, st[OA_REFRESH_LEN]);
  p = m_ap_cd(p, VJ_3.off, VJ_3.len);
  p = m_ap_i(p, st[OA_TOK_EXPIRES_AT]);
  mem[p] = 125; p += 1;
  let jlen = p - MO_VAULT_JSON;
  let sr = em_vault::store_secret(acc_id, MO_VAULT_JSON, jlen);
  wipe_all();
  return sr;
}

// Loads OAuth2 access_token for acc_id (prov: 1=google, 2=microsoft) into mem[dst_off..dst_off+dst_cap).
// Auto-refreshes if now >= expires_at - 120s, persists updated encrypted token JSON, and wipes all scratch.
// Returns token length (>0), or -201 if expired/refresh failed, or -200 if OAuth config missing.
export func ensure_access_token(acc_id, prov, pxy_sp, dst_sp) {
  let dst_off = sp_off(dst_sp); let dst_cap = sp_len(dst_sp);
  let vl = em_vault::load_secret(acc_id, MO_VAULT_JSON, 8192);
  if (vl <= 2) { wipe_all(); return -201; }

  let i = 0; while (i < vl) { j_src[i] = mem[MO_VAULT_JSON + i]; i += 1; }
  m_zero(MO_VAULT_JSON, vl);
  let nc = json::parse(vl);
  if (nc < 1 || json::node_kind(0) != J_OBJECT) { wipe_all(); return -201; }

  let al = j_str_to_mem(j_find_k(0, K_ATOK.off, K_ATOK.len), MO_ACCESS, 4000);
  let rl = j_str_to_mem(j_find_k(0, K_RTOK.off, K_RTOK.len), MO_REFRESH, 4000);
  let exp_at = 0;
  let ei = j_find_k(0, K_EXPAT.off, K_EXPAT.len);
  if (ei >= 0 && json::node_kind(ei) == J_NUMBER) { exp_at = json::read_i64(ei); }
  wipe_b64_js(vl + 64);

  if (al < 0) { al = 0; }
  if (rl < 0) { rl = 0; }
  st[OA_ACCESS_LEN] = al;
  st[OA_REFRESH_LEN] = rl;
  st[OA_TOK_EXPIRES_AT] = exp_at;

  let now_s = c_time(0);
  // Fresh token: now < expires_at - 120
  if (al > 0 && exp_at > 0 && now_s < exp_at - 120) {
    if (al > dst_cap) { wipe_all(); return -202; }
    m_cpy(dst_off, MO_ACCESS, al);
    wipe_all();
    return al;
  }

  // Needs refresh!
  if (rl <= 0) { wipe_all(); return -201; }
  let cfg_rc = load_oauth_cfg(prov);
  if (cfg_rc < 0) { wipe_all(); return cfg_rc; }

  let bp = m_ap_cd(MO_VAULT_JSON, F_GRANT_REF.off, F_GRANT_REF.len);
  bp = url_encode_append(bp, MO_REFRESH, rl);
  bp = m_ap_cd(bp, F_CID.off, F_CID.len);
  bp = url_encode_append(bp, MO_CID, st[OA_CID_LEN]);
  if (st[OA_CSEC_LEN] > 0) {
    bp = m_ap_cd(bp, F_CSEC.off, F_CSEC.len);
    bp = url_encode_append(bp, MO_CSEC, st[OA_CSEC_LEN]);
  }
  let blen = bp - MO_VAULT_JSON;

  let hcode = http_post_form(sp_mk(MO_TURL, st[OA_TURL_LEN]), sp_mk(MO_VAULT_JSON, blen), pxy_sp);
  m_zero(MO_VAULT_JSON, blen + 16);
  if (hcode != 200) {
    wipe_all();
    return -201;
  }

  let prc = parse_token_response(st[OA_HTTP_BODY_OFF], st[OA_HTTP_BODY_LEN], 1);
  m_zero(MO_HTTP, 8192);
  if (prc < 0 || st[OA_ACCESS_LEN] <= 0 || st[OA_ACCESS_LEN] > dst_cap) {
    wipe_all();
    return -201;
  }

  let out_len = st[OA_ACCESS_LEN];
  m_cpy(dst_off, MO_ACCESS, out_len);
  // Persist refreshed tokens encrypted in vault (also calls wipe_all())
  let sr = store_current_tokens(acc_id);
  if (sr < 0) { m_zero(dst_off, out_len); return -201; }
  return out_len;
}

// Peeks ONLY non-secret token metadata (has_token, expires_at) from vault for email.list, wiping all secrets immediately!
export func peek_expiry(acc_id) {
  st[OA_PEEK_HAS_TOK] = 0;
  st[OA_PEEK_EXP_AT] = 0;
  let vl = em_vault::load_secret(acc_id, MO_VAULT_JSON, 8192);
  if (vl <= 2) { m_zero(MO_VAULT_JSON, 256); return 0; }
  let i = 0; while (i < vl) { j_src[i] = mem[MO_VAULT_JSON + i]; i += 1; }
  m_zero(MO_VAULT_JSON, vl);
  let nc = json::parse(vl);
  if (nc >= 1 && json::node_kind(0) == J_OBJECT) {
    let ai = j_find_k(0, K_ATOK.off, K_ATOK.len);
    let ri = j_find_k(0, K_RTOK.off, K_RTOK.len);
    if ((ai >= 0 && json::node_kind(ai) == J_STRING) || (ri >= 0 && json::node_kind(ri) == J_STRING)) {
      st[OA_PEEK_HAS_TOK] = 1;
    }
    let ei = j_find_k(0, K_EXPAT.off, K_EXPAT.len);
    if (ei >= 0 && json::node_kind(ei) == J_NUMBER) {
      st[OA_PEEK_EXP_AT] = json::read_i64(ei);
    }
  }
  wipe_b64_js(vl + 64);
  return st[OA_PEEK_HAS_TOK];
}

// Formats Unix epoch seconds into YYYY-MM-DDTHH:MM:SSZ (20 bytes) at mem[dst_off..].
export func format_epoch_iso(epoch_sec, dst_off) {
  if (epoch_sec <= 0) { return 0; }
  m_st64le(M_TMP3, epoch_sec);
  c_gmtime_r(@mem(M_TMP3, 8), @aux(AUX_TM, 64));
  let sec = aux_ld32le(AUX_TM + 0);
  let min = aux_ld32le(AUX_TM + 4);
  let hr = aux_ld32le(AUX_TM + 8);
  let mday = aux_ld32le(AUX_TM + 12);
  let mon = aux_ld32le(AUX_TM + 16) + 1;
  let yr = aux_ld32le(AUX_TM + 20) + 1900;
  mem[dst_off + 0] = 48 + (yr / 1000);
  mem[dst_off + 1] = 48 + ((yr / 100) % 10);
  mem[dst_off + 2] = 48 + ((yr / 10) % 10);
  mem[dst_off + 3] = 48 + (yr % 10);
  mem[dst_off + 4] = 45;
  mem[dst_off + 5] = 48 + (mon / 10);
  mem[dst_off + 6] = 48 + (mon % 10);
  mem[dst_off + 7] = 45;
  mem[dst_off + 8] = 48 + (mday / 10);
  mem[dst_off + 9] = 48 + (mday % 10);
  mem[dst_off + 10] = 84;
  mem[dst_off + 11] = 48 + (hr / 10);
  mem[dst_off + 12] = 48 + (hr % 10);
  mem[dst_off + 13] = 58;
  mem[dst_off + 14] = 48 + (min / 10);
  mem[dst_off + 15] = 48 + (min % 10);
  mem[dst_off + 16] = 58;
  mem[dst_off + 17] = 48 + (sec / 10);
  mem[dst_off + 18] = 48 + (sec % 10);
  mem[dst_off + 19] = 90;
  return 20;
}
