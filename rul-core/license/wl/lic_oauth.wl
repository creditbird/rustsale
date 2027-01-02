module lic_oauth;
cap NET|FS_READ|CLOCK|FFI|DIVERGE;

// RS #735: Pure-Rul Google OAuth PKCE S256 + Loopback Callback for `rsale-license-worker`.
// Zero new regions (reuses base64, json, sha256, lic.cfg, lic.state[524288..655360), lic.io, lic.meta[120..135]).
// - Generates 32-byte CSPRNG code_verifier (43-char Base64URL no-pad) & S256 code_challenge.
// - Binds non-blocking SOCK_CLOEXEC TCP loopback 127.0.0.1:0 -> http://127.0.0.1:<port>/callback.
// - Builds Supabase GoTrue authorize URL with lowercase `code_challenge_method=s256`.
// - Detached browser launch via double-fork + execlp("xdg-open") (skipped when RSALE_OAUTH_NO_BROWSER=1).
// - Handles non-/callback requests with 404 (keeping listener open), single-use /callback,
//   timeout, cancel, immediate zeroization of verifier/code/request buffers, and UTF-8 HTML responses
//   with Cache-Control: no-store & X-Content-Type-Options: nosniff.

region b64_in "base64.in" 0 u8 67108864 import;
region b64_out "base64.out" 1 u8 67108864 import;
region j_src "json.src" 2 u8 4194304 import;
region j_tape "json.tape" 3 i64 4194304 import;
region j_stk "json.stack" 4 i64 256 import;
region j_out "json.out" 5 u8 4194304 import;
region sha_msg "sha256.msg" 6 u8 67108864 import;
region sha_out "sha256.out" 7 u8 4096 import;
region sha_st "sha256.state" 8 i64 256 import;
region lcfg "lic.cfg" 9 u8 32768 import;
region lstate "lic.state" 10 u8 655360 import;
region lio "lic.io" 11 u8 1048576 import;
region lmeta "lic.meta" 12 i64 256 import;

import base64::encode_url(4) @b64_in,b64_out;
import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::read_i64(1) @j_src,j_tape;
import json::last_status(0) @j_tape;
import sha256::digest(3) @sha_msg,sha_out,sha_st;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_getrandom "libc.so.6" "getrandom" (mut, i, i) -> i64;
ffi c_socket "libc.so.6" "socket" (i, i, i) -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i) -> i32;
ffi c_bind "libc.so.6" "bind" (i, ro, i) -> i32;
ffi c_listen "libc.so.6" "listen" (i, i) -> i32;
ffi c_getsockname "libc.so.6" "getsockname" (i, mut, mut) -> i32;
ffi c_accept "libc.so.6" "accept" (i, mut, mut) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_send "libc.so.6" "send" (i, ro, i, i) -> i64;
ffi c_recv "libc.so.6" "recv" (i, mut, i, i) -> i64;
ffi c_fork "libc.so.6" "fork" () -> i32;
ffi c_dup2 "libc.so.6" "dup2" (i, i) -> i32;
ffi c_execlp "libc.so.6" "execlp" (nul, nul, nul, i) -> i32;
ffi c_waitpid "libc.so.6" "waitpid" (i, mut, i) -> i32;
ffi c_exit "libc.so.6" "_exit" (i) -> void;

// Static strings
data E_NO_BRW str "RSALE_OAUTH_NO_BROWSER";
data P_XDG str "xdg-open";
data P_OPEN str "open";
data P_EXPLORER str "explorer.exe";
data P_DEVNULL str "/dev/null";
data P_HEX_UP str "0123456789ABCDEF";
data P_HEX_LO str "0123456789abcdef";

data K_TIMEOUT_MS str "timeout_ms";
data PK_CODE str "code";
data PK_ERROR str "error";

data P_REDIR_PRE str "http://127.0.0.1:";
data P_REDIR_SUF str "/callback";
data P_AUTH_PATH str "/auth/v1/authorize?provider=google&redirect_to=";
data P_AUTH_CHAL str "&code_challenge=";
data P_AUTH_METH str "&code_challenge_method=s256";
data P_TOKEN_PATH str "/auth/v1/token?grant_type=pkce";
data P_CB_PFX str "GET /callback";

// Exchange JSON body fragments
data B_PKCE_1 str "{\"auth_code\":";
data B_PKCE_2 str ",\"code_verifier\":";

// Op response JSON fragments
data R_PEND_1 str "{\"pending\":true,\"auth_url\":";
data R_PEND_2 str ",\"redirect_to\":";
data R_PEND_3 str ",\"expires_in_ms\":";
data R_CANC_T str "{\"canceled\":true}";
data R_CANC_F str "{\"canceled\":false}";

// Error messages
data ERR_UNCFG str "LICENSE_UNCONFIGURED";
data ERR_INVAL str "invalid request";
data ERR_OAUTH_START str "LICENSE_OAUTH_START_FAILED";

// Unsolicited NDJSON events (each ends with \n)
data EV_COMPLETED str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"completed\"}}\n";
data EV_CANCELED str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"canceled\"}}\n";
data EV_TIMEOUT str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"timeout\",\"code\":\"LICENSE_OAUTH_TIMEOUT\"}}\n";
data EV_DENIED str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"error\",\"code\":\"LICENSE_OAUTH_DENIED\"}}\n";
data EV_INVAL_CB str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"error\",\"code\":\"LICENSE_OAUTH_INVALID_CALLBACK\"}}\n";
data EV_EXCH_FAIL str "{\"event\":\"license-google-auth\",\"data\":{\"status\":\"error\",\"code\":\"LICENSE_OAUTH_EXCHANGE_FAILED\"}}\n";

// Loopback HTTP responses (UTF-8 HTML + Cache-Control: no-store + X-Content-Type-Options: nosniff + Connection: close)
data H_404 str "HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
data H_200_OK str "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n<!doctype html><html lang=\"vi\"><meta charset=\"utf-8\"><body style=\"font-family:sans-serif;padding:32px;text-align:center\"><h2>Đăng nhập RSale thành công!</h2><p>Bạn có thể đóng tab này và quay lại ứng dụng RSale.</p></body></html>";
data H_400_DENY str "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n<!doctype html><html lang=\"vi\"><meta charset=\"utf-8\"><body style=\"font-family:sans-serif;padding:32px;text-align:center\"><h2>Đăng nhập Google đã bị hủy</h2><p>Bạn có thể đóng tab này và quay lại ứng dụng RSale để thử lại.</p></body></html>";
data H_400_INVAL str "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n<!doctype html><html lang=\"vi\"><meta charset=\"utf-8\"><body style=\"font-family:sans-serif;padding:32px;text-align:center\"><h2>Phản hồi đăng nhập không hợp lệ</h2><p>Thiếu mã xác thực từ Google. Vui lòng đóng tab này và thử lại trong RSale.</p></body></html>";
data H_502_FAIL str "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n<!doctype html><html lang=\"vi\"><meta charset=\"utf-8\"><body style=\"font-family:sans-serif;padding:32px;text-align:center\"><h2>Không thể hoàn tất đăng nhập Google</h2><p>Đã xảy ra lỗi khi đổi mã xác thực. Vui lòng đóng tab này và thử lại từ RSale.</p></body></html>";

// Existing lic.meta indices (from license.rul)
const M_CONFIGURED = 1;
const M_URL_LEN = 4;
const M_OUT_LEN = 70;
const M_ERR_CODE = 71;

// New lic.meta indices (160..175 — completely unused by license.rul which uses 0..99 and 100..123 for plan cache)
const OA_ACTIVE = 160;
const OA_LISTEN_FD = 161;
const OA_CLIENT_FD = 162;
const OA_PORT = 163;
const OA_DEADLINE_MS = 164;
const OA_VERIFIER_LEN = 165;
const OA_CHALLENGE_LEN = 166;
const OA_REDIR_LEN = 167;
const OA_URL_LEN = 168;
const OA_EXCH_PLEN = 169;
const OA_EXCH_BLEN = 170;
const OA_EV_LEN = 171;

// Dedicated slice in lic.state[524288..655360) (license.rul uses 0..505792)
const ST_VERIFIER = 524288;   // 256 B
const ST_CHALLENGE = 524544;  // 256 B
const ST_REDIR = 524800;      // 256 B
const ST_URL = 525056;        // 4096 B
const ST_HTTP_RX = 529152;    // 8192 B
const ST_CODE = 537344;       // 2048 B
const ST_TMP1 = 539392;       // 1024 B
const ST_TMP2 = 540416;       // 1024 B
const ST_TMP3 = 541440;       // 1024 B

// lic.io offsets (matching license.rul)
const IO_RESP = 524288;
const IO_EV = 786432;

// lic.cfg offsets (matching license.rul)
const CFG_URL = 0;
const CFG_HTTP_PATH = 8192;
const CFG_HTTP_BODY = 16384;

const J_NUMBER = 4;
const J_OBJECT = 7;

func st_zero(off, len) {
  let i = 0;
  while (i < len) { lstate[off + i] = 0; i += 1; }
  return 0;
}

func st_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { lstate[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func st_cpy(dst, src, len) {
  let i = 0;
  while (i < len) { lstate[dst + i] = lstate[src + i]; i += 1; }
  return dst + len;
}

func io_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { lio[dst + i] = cd[coff + i]; i += 1; }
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
    lstate[ST_TMP3 + 512 + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    lstate[p] = lstate[ST_TMP3 + 512 + k];
    p += 1;
    k -= 1;
  }
  return p;
}

func io_ap_i64(dst, val) {
  let p = dst;
  let v = val;
  if (v < 0) { lio[p] = 45; p += 1; v = 0 - v; }
  if (v == 0) { lio[p] = 48; return p + 1; }
  let cnt = 0;
  while (v > 0) {
    lstate[ST_TMP3 + 512 + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    lio[p] = lstate[ST_TMP3 + 512 + k];
    p += 1;
    k -= 1;
  }
  return p;
}

// Appends JSON-escaped string from lstate[src..src+len) into lio[dst..] (including surrounding quotes).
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
      lio[p + 4] = cd[P_HEX_LO.off + ((c >> 4) & 15)];
      lio[p + 5] = cd[P_HEX_LO.off + (c & 15)];
      p += 6;
    } else {
      lio[p] = c; p += 1;
    }
    i += 1;
  }
  lio[p] = 34; p += 1;
  return p;
}

// Appends JSON-escaped string from lstate[src..src+len) into lcfg[dst..] (including surrounding quotes).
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
      lcfg[p + 4] = cd[P_HEX_LO.off + ((c >> 4) & 15)];
      lcfg[p + 5] = cd[P_HEX_LO.off + (c & 15)];
      p += 6;
    } else {
      lcfg[p] = c; p += 1;
    }
    i += 1;
  }
  lcfg[p] = 34; p += 1;
  return p;
}

func url_encode_st(dst, src, len) {
  let p = dst;
  let i = 0;
  while (i < len) {
    let c = lstate[src + i];
    let unres = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 95 || c == 46 || c == 126;
    if (unres) {
      lstate[p] = c; p += 1;
    } else {
      lstate[p] = 37;
      lstate[p + 1] = cd[P_HEX_UP.off + ((c >> 4) & 15)];
      lstate[p + 2] = cd[P_HEX_UP.off + (c & 15)];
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

func url_decode_st(src, slen, dst, cap) {
  let i = 0;
  let op = 0;
  while (i < slen && op < cap) {
    let c = lstate[src + i];
    if (c == 43) {
      lstate[dst + op] = 32; op += 1; i += 1;
    } else if (c == 37 && i + 2 < slen) {
      let hi = hex_val(lstate[src + i + 1]);
      let lo = hex_val(lstate[src + i + 2]);
      if (hi >= 0 && lo >= 0) {
        lstate[dst + op] = (hi << 4) | lo; op += 1; i += 3;
      } else {
        lstate[dst + op] = c; op += 1; i += 1;
      }
    } else {
      lstate[dst + op] = c; op += 1; i += 1;
    }
  }
  lstate[dst + op] = 0;
  return op;
}

func st_eq_cd(off, len, coff, clen) {
  if (len != clen) { return 0; }
  let i = 0;
  while (i < len) {
    if (lstate[off + i] != cd[coff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func st_pfx_cd(off, len, coff, clen) {
  if (len < clen) { return 0; }
  return st_eq_cd(off, clen, coff, clen);
}

func st_put_u16le(off, v) {
  lstate[off] = v & 255;
  lstate[off + 1] = (v >> 8) & 255;
  return 0;
}

func st_put_u32le(off, v) {
  lstate[off] = v & 255;
  lstate[off + 1] = (v >> 8) & 255;
  lstate[off + 2] = (v >> 16) & 255;
  lstate[off + 3] = (v >> 24) & 255;
  return 0;
}

func st_get_u16le(off) {
  return lstate[off] | (lstate[off + 1] << 8);
}

func set_err_cd(code, coff, clen) {
  lmeta[M_ERR_CODE] = code;
  io_ap_cd(IO_RESP, coff, clen);
  lmeta[M_OUT_LEN] = clen;
  return -1;
}

func write_ev_cd(coff, clen) {
  io_ap_cd(IO_EV, coff, clen);
  lmeta[OA_EV_LEN] = clen;
  return clen;
}

func poll_sock(fd, ev, tms) {
  st_put_u32le(ST_TMP1, fd);
  st_put_u16le(ST_TMP1 + 4, ev);
  st_put_u16le(ST_TMP1 + 6, 0);
  let r = c_poll(@lstate(ST_TMP1, 8), 1, tms);
  if (r <= 0) { return r; }
  let rev = st_get_u16le(ST_TMP1 + 6);
  if ((rev & 40) != 0 && (rev & ev) == 0) { return -1; }
  return 1;
}

func send_all_cd(cfd, coff, clen) {
  st_ap_cd(ST_TMP2, coff, clen);
  let sent = 0;
  while (sent < clen) {
    if (poll_sock(cfd, 4, 5000) <= 0) { return -1; }
    let n = c_send(cfd, @lstate(ST_TMP2 + sent, clen - sent), clen - sent, 16384);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func read_env_flag_one(coff, clen) {
  st_ap_cd(ST_TMP1, coff, clen);
  lstate[ST_TMP1 + clen] = 0;
  let ptr = c_getenv(@lstate(ST_TMP1, clen + 1));
  if (ptr == 0) { return 0; }
  let n = c_strlen(ptr);
  if (n != 1) { return 0; }
  c_memcpy(@lstate(ST_TMP2, 1), ptr, 1);
  return lstate[ST_TMP2] == 49 ? 1 : 0;
}

func try_open_browser(url_off, url_len, lfd) {
  if (read_env_flag_one(E_NO_BRW.off, E_NO_BRW.len) == 1) { return 0; }
  lstate[url_off + url_len] = 0;
  st_ap_cd(ST_TMP1, P_XDG.off, P_XDG.len);
  lstate[ST_TMP1 + P_XDG.len] = 0;
  st_ap_cd(ST_TMP1 + 32, P_DEVNULL.off, P_DEVNULL.len);
  lstate[ST_TMP1 + 32 + P_DEVNULL.len] = 0;
  st_ap_cd(ST_TMP1 + 64, P_OPEN.off, P_OPEN.len);
  lstate[ST_TMP1 + 64 + P_OPEN.len] = 0;
  st_ap_cd(ST_TMP1 + 96, P_EXPLORER.off, P_EXPLORER.len);
  lstate[ST_TMP1 + 96 + P_EXPLORER.len] = 0;
  let pid = c_fork();
  if (pid < 0) { return -1; }
  if (pid == 0) {
    let pid2 = c_fork();
    if (pid2 == 0) {
      if (lfd >= 0) { c_close(lfd); }
      let nfd = c_open(@lstate(ST_TMP1 + 32, P_DEVNULL.len + 1), 2, 0);
      if (nfd >= 0) {
        c_dup2(nfd, 0);
        c_dup2(nfd, 1);
        c_dup2(nfd, 2);
        if (nfd > 2) { c_close(nfd); }
      }
      // Cross-platform browser opener: Linux (xdg-open) -> macOS (open) -> Windows/WSL (explorer.exe).
      c_execlp(@lstate(ST_TMP1, P_XDG.len + 1), @lstate(ST_TMP1, P_XDG.len + 1), @lstate(url_off, url_len + 1), 0);
      c_execlp(@lstate(ST_TMP1 + 64, P_OPEN.len + 1), @lstate(ST_TMP1 + 64, P_OPEN.len + 1), @lstate(url_off, url_len + 1), 0);
      c_execlp(@lstate(ST_TMP1 + 96, P_EXPLORER.len + 1), @lstate(ST_TMP1 + 96, P_EXPLORER.len + 1), @lstate(url_off, url_len + 1), 0);
      c_exit(127);
    }
    c_exit(0);
  }
  c_waitpid(pid, @lstate(ST_TMP3, 8), 0);
  return 0;
}

func fill_rand_st(off, len) {
  let got = 0;
  while (got < len) {
    let r = c_getrandom(@lstate(off + got, len - got), len - got, 0);
    if (r <= 0) { return -1; }
    got += r;
  }
  return 0;
}

func close_and_wipe_internal() {
  if (lmeta[OA_LISTEN_FD] > 2) {
    c_close(lmeta[OA_LISTEN_FD]);
  }
  lmeta[OA_LISTEN_FD] = -1;
  if (lmeta[OA_CLIENT_FD] > 2) {
    c_close(lmeta[OA_CLIENT_FD]);
  }
  lmeta[OA_CLIENT_FD] = -1;
  lmeta[OA_ACTIVE] = 0;
  lmeta[OA_PORT] = 0;
  lmeta[OA_DEADLINE_MS] = 0;
  lmeta[OA_VERIFIER_LEN] = 0;
  lmeta[OA_CHALLENGE_LEN] = 0;
  lmeta[OA_REDIR_LEN] = 0;
  lmeta[OA_URL_LEN] = 0;
  lmeta[OA_EXCH_PLEN] = 0;
  lmeta[OA_EXCH_BLEN] = 0;
  st_zero(ST_VERIFIER, 256);
  st_zero(ST_CHALLENGE, 256);
  st_zero(ST_REDIR, 256);
  st_zero(ST_URL, 4096);
  st_zero(ST_HTTP_RX, 4096);
  st_zero(ST_CODE, 2048);
  st_zero(ST_TMP1, 1024);
  st_zero(ST_TMP2, 1024);
  st_zero(ST_TMP3, 1024);
  return 0;
}

export func init() {
  lmeta[OA_ACTIVE] = 0;
  lmeta[OA_LISTEN_FD] = -1;
  lmeta[OA_CLIENT_FD] = -1;
  lmeta[OA_PORT] = 0;
  lmeta[OA_DEADLINE_MS] = 0;
  lmeta[OA_VERIFIER_LEN] = 0;
  lmeta[OA_CHALLENGE_LEN] = 0;
  lmeta[OA_REDIR_LEN] = 0;
  lmeta[OA_URL_LEN] = 0;
  lmeta[OA_EXCH_PLEN] = 0;
  lmeta[OA_EXCH_BLEN] = 0;
  lmeta[OA_EV_LEN] = 0;
  return 0;
}

export func shutdown() {
  close_and_wipe_internal();
  return 0;
}

// Silent abort (used before license.signOut)
export func abort_silent() {
  if (lmeta[OA_ACTIVE] != 0 || lmeta[OA_LISTEN_FD] >= 0 || lmeta[OA_CLIENT_FD] >= 0) {
    close_and_wipe_internal();
  }
  return 0;
}

export func listen_fd() {
  if (lmeta[OA_ACTIVE] == 0) { return -1; }
  return lmeta[OA_LISTEN_FD];
}

export func next_wait_ms(now_ms) {
  if (lmeta[OA_ACTIVE] == 0) { return 200; }
  let rem = lmeta[OA_DEADLINE_MS] - now_ms;
  if (rem <= 0) { return 0; }
  if (rem > 100) { return 100; }
  return rem;
}

// Op: license.signInWithGoogle({ timeout_ms?: number })
// Writes JSON result to lic.io[IO_RESP..] and returns length (>0), or -1 on error (with M_ERR_CODE/M_OUT_LEN set).
export func start(alen) {
  // 1. Fail-closed if Supabase is not configured
  if (lmeta[M_CONFIGURED] != 1) {
    return set_err_cd(-230, ERR_UNCFG.off, ERR_UNCFG.len);
  }

  // 2. Parse optional timeout_ms (default 180000, clamped to 500..300000)
  let timeout_ms = 180000;
  if (alen > 0) {
    let i = 0;
    while (i < alen) { j_src[i] = lio[i]; i += 1; }
    let nc = json::parse(alen);
    if (nc < 1 || json::node_kind(0) != J_OBJECT) {
      i = 0; while (i < alen) { j_src[i] = 0; i += 1; }
      return set_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
    }
    i = 0; while (i < K_TIMEOUT_MS.len) { j_out[i] = cd[K_TIMEOUT_MS.off + i]; i += 1; }
    let tidx = json::obj_find_key(0, 0, K_TIMEOUT_MS.len);
    if (tidx >= 0) {
      if (json::node_kind(tidx) != J_NUMBER) {
        i = 0; while (i < alen) { j_src[i] = 0; i += 1; }
        return set_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
      }
      let tv = json::read_i64(tidx);
      let st_rc = json::last_status();
      if (st_rc != 0 || tv <= 0) {
        i = 0; while (i < alen) { j_src[i] = 0; i += 1; }
        return set_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
      }
      if (tv < 500) { tv = 500; }
      if (tv > 300000) { tv = 300000; }
      timeout_ms = tv;
    }
    i = 0; while (i < alen) { j_src[i] = 0; i += 1; }
  }

  // 3. Close any previous pending session & zeroize old code_verifier
  close_and_wipe_internal();

  // 4. Generate 32-byte CSPRNG -> 43-char Base64URL (no padding) code_verifier
  if (fill_rand_st(ST_TMP2, 32) < 0) {
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  let i = 0;
  while (i < 32) { b64_in[i] = lstate[ST_TMP2 + i]; lstate[ST_TMP2 + i] = 0; i += 1; }
  let vlen = base64::encode_url(0, 32, 0, 0);
  i = 0; while (i < 32) { b64_in[i] = 0; i += 1; }
  if (vlen != 43) {
    i = 0; while (i < 64) { b64_out[i] = 0; i += 1; }
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  i = 0; while (i < vlen) { lstate[ST_VERIFIER + i] = b64_out[i]; b64_out[i] = 0; i += 1; }
  lmeta[OA_VERIFIER_LEN] = vlen;

  // 5. code_challenge = BASE64URL_NOPAD(SHA256(code_verifier))
  i = 0; while (i < vlen) { sha_msg[i] = lstate[ST_VERIFIER + i]; i += 1; }
  let dlen = sha256::digest(0, vlen, 0);
  i = 0; while (i < vlen) { sha_msg[i] = 0; i += 1; }
  if (dlen != 32) {
    i = 0; while (i < 32) { sha_out[i] = 0; i += 1; }
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  i = 0; while (i < 32) { b64_in[i] = sha_out[i]; sha_out[i] = 0; i += 1; }
  let clen = base64::encode_url(0, 32, 0, 0);
  i = 0; while (i < 32) { b64_in[i] = 0; i += 1; }
  if (clen != 43) {
    i = 0; while (i < 64) { b64_out[i] = 0; i += 1; }
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  i = 0; while (i < clen) { lstate[ST_CHALLENGE + i] = b64_out[i]; b64_out[i] = 0; i += 1; }
  lmeta[OA_CHALLENGE_LEN] = clen;

  // 6. Bind loopback TCP non-blocking CLOEXEC socket 127.0.0.1:0
  // AF_INET=2, SOCK_STREAM|SOCK_NONBLOCK|SOCK_CLOEXEC = 1 | 2048 | 524288 = 526337
  let lfd = c_socket(2, 526337, 0);
  if (lfd < 0) {
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  st_zero(ST_TMP1, 32);
  lstate[ST_TMP1] = 1;
  c_setsockopt(lfd, 1, 2, @lstate(ST_TMP1, 4), 4); // SO_REUSEADDR
  st_zero(ST_TMP1 + 16, 16);
  lstate[ST_TMP1 + 16] = 2; // AF_INET
  lstate[ST_TMP1 + 20] = 127;
  lstate[ST_TMP1 + 23] = 1; // 127.0.0.1, port=0
  if (c_bind(lfd, @lstate(ST_TMP1 + 16, 16), 16) != 0) {
    c_close(lfd);
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  if (c_listen(lfd, 4) != 0) {
    c_close(lfd);
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  st_zero(ST_TMP2, 16);
  // Use lio[IO_EV..+4] as socklen_t (distinct region from lstate)
  lio[IO_EV] = 16; lio[IO_EV + 1] = 0; lio[IO_EV + 2] = 0; lio[IO_EV + 3] = 0;
  if (c_getsockname(lfd, @lstate(ST_TMP2, 16), @lio(IO_EV, 4)) != 0) {
    c_close(lfd);
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }
  let port = (lstate[ST_TMP2 + 2] << 8) | lstate[ST_TMP2 + 3];
  if (port <= 0) {
    c_close(lfd);
    close_and_wipe_internal();
    return set_err_cd(-233, ERR_OAUTH_START.off, ERR_OAUTH_START.len);
  }

  let now_ms = sys_clock(1) / 1000000;
  lmeta[OA_LISTEN_FD] = lfd;
  lmeta[OA_PORT] = port;
  lmeta[OA_ACTIVE] = 1;
  lmeta[OA_DEADLINE_MS] = now_ms + timeout_ms;

  // 7. Build redirect_to = "http://127.0.0.1:<port>/callback"
  let p = st_ap_cd(ST_REDIR, P_REDIR_PRE.off, P_REDIR_PRE.len);
  p = st_ap_i64(p, port);
  p = st_ap_cd(p, P_REDIR_SUF.off, P_REDIR_SUF.len);
  let rlen = p - ST_REDIR;
  lmeta[OA_REDIR_LEN] = rlen;

  // 8. Build auth_url = "{SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=<urlenc>&code_challenge=<chal>&code_challenge_method=s256"
  let ulen = lmeta[M_URL_LEN];
  p = ST_URL;
  i = 0; while (i < ulen) { lstate[p + i] = lcfg[CFG_URL + i]; i += 1; }
  p += ulen;
  p = st_ap_cd(p, P_AUTH_PATH.off, P_AUTH_PATH.len);
  p = url_encode_st(p, ST_REDIR, rlen);
  p = st_ap_cd(p, P_AUTH_CHAL.off, P_AUTH_CHAL.len);
  p = st_cpy(p, ST_CHALLENGE, clen);
  p = st_ap_cd(p, P_AUTH_METH.off, P_AUTH_METH.len);
  let aulen = p - ST_URL;
  lmeta[OA_URL_LEN] = aulen;

  // 9. Launch browser (non-blocking double-fork; skipped if RSALE_OAUTH_NO_BROWSER=1)
  try_open_browser(ST_URL, aulen, lfd);

  // 10. Format immediate NDJSON ok payload in lio[IO_RESP..]
  let op = io_ap_cd(IO_RESP, R_PEND_1.off, R_PEND_1.len);
  op = io_ap_jstr_st(op, ST_URL, aulen);
  op = io_ap_cd(op, R_PEND_2.off, R_PEND_2.len);
  op = io_ap_jstr_st(op, ST_REDIR, rlen);
  op = io_ap_cd(op, R_PEND_3.off, R_PEND_3.len);
  op = io_ap_i64(op, timeout_ms);
  lio[op] = 125; op += 1;
  let out_len = op - IO_RESP;
  lmeta[M_OUT_LEN] = out_len;
  return out_len;
}

// Op: license.cancelGoogleSignIn({})
// Writes {"canceled":true|false} to lic.io[IO_RESP..].
// If canceled==true, also writes canceled event into lic.io[IO_EV..] and sets lmeta[OA_EV_LEN] > 0.
export func cancel() {
  lmeta[OA_EV_LEN] = 0;
  if (lmeta[OA_ACTIVE] != 0) {
    close_and_wipe_internal();
    write_ev_cd(EV_CANCELED.off, EV_CANCELED.len);
    io_ap_cd(IO_RESP, R_CANC_T.off, R_CANC_T.len);
    lmeta[M_OUT_LEN] = R_CANC_T.len;
    return R_CANC_T.len;
  }
  io_ap_cd(IO_RESP, R_CANC_F.off, R_CANC_F.len);
  lmeta[M_OUT_LEN] = R_CANC_F.len;
  return R_CANC_F.len;
}

// Checks timeout against monotonic now_ms.
// If timed out: closes listener, zeroizes verifier, writes timeout event to lic.io[IO_EV..], returns event len (>0).
// Else returns 0.
export func check_timeout(now_ms) {
  lmeta[OA_EV_LEN] = 0;
  if (lmeta[OA_ACTIVE] == 0) { return 0; }
  if (now_ms >= lmeta[OA_DEADLINE_MS]) {
    close_and_wipe_internal();
    return write_ev_cd(EV_TIMEOUT.off, EV_TIMEOUT.len);
  }
  return 0;
}

func extract_query_param(qoff, qlen, k_off_len_packed, dst_cap_packed) {
  let koff = (k_off_len_packed >> 32) & 4294967295;
  let klen = k_off_len_packed & 4294967295;
  let dst = (dst_cap_packed >> 32) & 4294967295;
  let cap = dst_cap_packed & 4294967295;
  let i = 0;
  while (i < qlen) {
    let ks = i;
    while (i < qlen && lstate[qoff + i] != 61 && lstate[qoff + i] != 38) { i += 1; }
    let kl = i - ks;
    let vs = i;
    let vl = 0;
    if (i < qlen && lstate[qoff + i] == 61) {
      i += 1;
      vs = i;
      while (i < qlen && lstate[qoff + i] != 38) { i += 1; }
      vl = i - vs;
    }
    if (i < qlen && lstate[qoff + i] == 38) { i += 1; }
    if (kl == klen && st_eq_cd(qoff + ks, kl, koff, klen)) {
      return url_decode_st(qoff + vs, vl, dst, cap);
    }
  }
  return -1;
}

func has_crlf_crlf(off, len) {
  let i = 0;
  while (i + 3 < len) {
    if (lstate[off + i] == 13 && lstate[off + i + 1] == 10 && lstate[off + i + 2] == 13 && lstate[off + i + 3] == 10) {
      return 1;
    }
    i += 1;
  }
  return 0;
}

// Called when poll() sees POLLIN on oauth_listen_fd.
// Returns:
//   0  -> non-/callback request (404 sent, client closed, listener KEPT open) or spurious EAGAIN
//  -1  -> terminal error callback (400 HTML sent, client & listener closed, verifier zeroized,
//         event written to lic.io[IO_EV..] with len in lmeta[OA_EV_LEN])
//   1  -> valid `code` received! Listener closed (single-use), client fd kept in lmeta[OA_CLIENT_FD],
//         path written to lic.cfg[CFG_HTTP_PATH..] (len in lmeta[OA_EXCH_PLEN]),
//         JSON body {"auth_code":...,"code_verifier":...} written to lic.cfg[CFG_HTTP_BODY..] (len in lmeta[OA_EXCH_BLEN]),
//         verifier & code & rx buffers immediately zeroized in lic.state.
//         Caller MUST run http_send(2, plen, blen, 0), process session, and call finish_exchange(ok).
export func accept_and_prepare() {
  lmeta[OA_EV_LEN] = 0;
  let lfd = lmeta[OA_LISTEN_FD];
  if (lfd < 0 || lmeta[OA_ACTIVE] == 0) { return 0; }

  st_zero(ST_TMP2, 16);
  lio[IO_EV] = 16; lio[IO_EV + 1] = 0; lio[IO_EV + 2] = 0; lio[IO_EV + 3] = 0;
  let cfd = c_accept(lfd, @lstate(ST_TMP2, 16), @lio(IO_EV, 4));
  if (cfd < 0) { return 0; }

  // Read HTTP request bounded to 4096 bytes with short non-blocking poll timeout
  let rlen = 0;
  let tries = 0;
  while (rlen < 4096 && tries < 16) {
    if (poll_sock(cfd, 1, rlen == 0 ? 3000 : 200) <= 0) { break; }
    let n = c_recv(cfd, @lstate(ST_HTTP_RX + rlen, 4096 - rlen), 4096 - rlen, 0);
    if (n <= 0) { break; }
    rlen += n;
    if (has_crlf_crlf(ST_HTTP_RX, rlen) == 1) { break; }
    tries += 1;
  }

  // Must strictly match "GET /callback?" or "GET /callback "
  let is_cb = 0;
  if (rlen > P_CB_PFX.len && st_pfx_cd(ST_HTTP_RX, rlen, P_CB_PFX.off, P_CB_PFX.len) == 1) {
    let next_c = lstate[ST_HTTP_RX + P_CB_PFX.len];
    if (next_c == 63 || next_c == 32) { is_cb = 1; }
  }
  if (is_cb == 0) {
    send_all_cd(cfd, H_404.off, H_404.len);
    c_close(cfd);
    st_zero(ST_HTTP_RX, rlen);
    return 0; // Keep listener open!
  }

  // Extract query string
  let qst = P_CB_PFX.len;
  let qlen = 0;
  if (lstate[ST_HTTP_RX + qst] == 63) {
    qst += 1;
    let qen = qst;
    while (qen < rlen && lstate[ST_HTTP_RX + qen] != 32 && lstate[ST_HTTP_RX + qen] != 13 && lstate[ST_HTTP_RX + qen] != 10) {
      qen += 1;
    }
    qlen = qen - qst;
  }

  // 1. Check `error` param (never echo raw error_description!)
  let k_err = (PK_ERROR.off << 32) | PK_ERROR.len;
  let d_err = (ST_TMP1 << 32) | 256;
  let err_l = extract_query_param(ST_HTTP_RX + qst, qlen, k_err, d_err);
  if (err_l > 0) {
    send_all_cd(cfd, H_400_DENY.off, H_400_DENY.len);
    c_close(cfd);
    close_and_wipe_internal();
    write_ev_cd(EV_DENIED.off, EV_DENIED.len);
    return -1;
  }

  // 2. Check `code` param
  let k_code = (PK_CODE.off << 32) | PK_CODE.len;
  let d_code = (ST_CODE << 32) | 2000;
  let code_l = extract_query_param(ST_HTTP_RX + qst, qlen, k_code, d_code);
  st_zero(ST_HTTP_RX, rlen);
  if (code_l <= 0) {
    send_all_cd(cfd, H_400_INVAL.off, H_400_INVAL.len);
    c_close(cfd);
    close_and_wipe_internal();
    write_ev_cd(EV_INVAL_CB.off, EV_INVAL_CB.len);
    return -1;
  }

  // 3. Valid code: close listener IMMEDIATELY (single-use!), prepare PKCE token exchange request
  c_close(lfd);
  lmeta[OA_LISTEN_FD] = -1;
  lmeta[OA_ACTIVE] = 0;
  lmeta[OA_PORT] = 0;
  lmeta[OA_DEADLINE_MS] = 0;
  lmeta[OA_CLIENT_FD] = cfd;

  // Path: /auth/v1/token?grant_type=pkce -> lic.cfg[CFG_HTTP_PATH..]
  cfg_ap_cd(CFG_HTTP_PATH, P_TOKEN_PATH.off, P_TOKEN_PATH.len);
  lmeta[OA_EXCH_PLEN] = P_TOKEN_PATH.len;

  // JSON body: {"auth_code":"<escaped>","code_verifier":"<verifier>"} -> lic.cfg[CFG_HTTP_BODY..]
  let bp = cfg_ap_cd(CFG_HTTP_BODY, B_PKCE_1.off, B_PKCE_1.len);
  bp = cfg_ap_jstr_st(bp, ST_CODE, code_l);
  bp = cfg_ap_cd(bp, B_PKCE_2.off, B_PKCE_2.len);
  bp = cfg_ap_jstr_st(bp, ST_VERIFIER, lmeta[OA_VERIFIER_LEN]);
  lcfg[bp] = 125; bp += 1;
  lmeta[OA_EXCH_BLEN] = bp - CFG_HTTP_BODY;

  // Zeroize code & code_verifier in lic.state immediately!
  st_zero(ST_CODE, 2048);
  st_zero(ST_VERIFIER, 256);
  st_zero(ST_CHALLENGE, 256);
  lmeta[OA_VERIFIER_LEN] = 0;
  lmeta[OA_CHALLENGE_LEN] = 0;
  return 1;
}

// Called by license.wl after PKCE exchange + banned_until check + session save.
// ok == 1 -> send 200 UTF-8 HTML, close cfd, write completed event to lic.io[IO_EV..].
// ok == 0 -> send 502 UTF-8 HTML, close cfd, write exchange-failed event to lic.io[IO_EV..].
// Returns event length (>0).
export func finish_exchange(ok) {
  // Defense-in-depth wipe of HTTP body buffer (clamped to full 16 KiB CFG_HTTP_BODY capacity)
  let blen = lmeta[OA_EXCH_BLEN];
  if (blen > 0) {
    let wlen = blen > 16384 ? 16384 : blen;
    let i = 0;
    while (i < wlen) { lcfg[CFG_HTTP_BODY + i] = 0; i += 1; }
  }
  lmeta[OA_EXCH_PLEN] = 0;
  lmeta[OA_EXCH_BLEN] = 0;

  let cfd = lmeta[OA_CLIENT_FD];
  if (cfd >= 0) {
    if (ok == 1) {
      send_all_cd(cfd, H_200_OK.off, H_200_OK.len);
    } else {
      send_all_cd(cfd, H_502_FAIL.off, H_502_FAIL.len);
    }
    c_close(cfd);
    lmeta[OA_CLIENT_FD] = -1;
  }
  st_zero(ST_TMP1, 1024);
  st_zero(ST_TMP2, 1024);
  st_zero(ST_TMP3, 1024);

  if (ok == 1) {
    return write_ev_cd(EV_COMPLETED.off, EV_COMPLETED.len);
  }
  return write_ev_cd(EV_EXCH_FAIL.off, EV_EXCH_FAIL.len);
}
