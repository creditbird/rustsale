module wh_http;
cap NET|CLOCK|FFI|DIVERGE;

// RS #732: Pure-Rul HTTP/1.1 + OpenSSL 3 TLS webhook delivery client with strict SSRF guard,
// anti-DNS-rebinding (single getaddrinfo -> check all IPs -> connect directly to checked sockaddr),
// zero redirect following (3xx -> HTTP_3XX), and HMAC-SHA256 signing.

region mem        "wh.mem"       0  u8  4194304  export;
region io         "wh.io"        1  u8  4194304  export;
region aux        "wh.aux"       2  u8  65536    export;
region st         "wh.st"        3  i64 8192     export;
region tls_slots  "tls.slots"    4  i64 256      import;
region tls_cipher "tls.cipher"   5  u8  1048576  import;
region tls_plain  "tls.plain"    6  u8  1048576  import;
region tls_str    "tls.str"      7  u8  8192     import;
region sha_msg    "sha256.msg"   8  u8  67108864 import;
region sha_key    "sha256.key"   9  u8  65536    import;
region sha_out    "sha256.out"   10 u8  4096     import;
region sha_st     "sha256.state" 11 i64 256      import;

import tls::init(0)             @tls_slots,tls_cipher,tls_plain,tls_str;
import tls::ctx_client_new(1)   @tls_slots;
import tls::ctx_load_ca_file(3) @tls_slots,tls_str;
import tls::ctx_free(1)         @tls_slots;
import tls::session_new(4)      @tls_slots,tls_str;
import tls::feed_ciphertext(3)  @tls_slots,tls_cipher;
import tls::drain_ciphertext(3) @tls_slots,tls_cipher;
import tls::handshake_step(1)   @tls_slots;
import tls::write_plain(3)      @tls_slots,tls_plain;
import tls::read_plain(3)       @tls_slots,tls_plain;
import tls::shutdown(1)         @tls_slots;
import tls::session_free(1)     @tls_slots;
import sha256::init(0)          @sha_msg,sha_key,sha_out,sha_st;
import sha256::hmac_hex(4)      @sha_msg,sha_key,sha_out,sha_st;

ffi c_gai      "libc.so.6" "getaddrinfo"      (nul, nul, ro, mut) -> i32;
ffi c_freeai   "libc.so.6" "freeaddrinfo"     (i)                 -> void;
ffi c_socket   "libc.so.6" "socket"           (i, i, i)           -> i32;
ffi c_connect  "libc.so.6" "connect"          (i, ro, i)          -> i32;
ffi c_setsock  "libc.so.6" "setsockopt"       (i, i, i, ro, i)    -> i32;
ffi c_getsock  "libc.so.6" "getsockopt"       (i, i, i, mut, mut) -> i32;
ffi c_fcntl    "libc.so.6" "fcntl"            (i, i, i)           -> i32;
ffi c_poll     "libc.so.6" "poll"             (mut, i, i)         -> i32;
ffi c_send     "libc.so.6" "send"             (i, ro, i, i)       -> i64;
ffi c_recv     "libc.so.6" "recv"             (i, mut, i, i)      -> i64;
ffi c_close    "libc.so.6" "close"            (i)                 -> i32;
ffi c_memcpy   "libc.so.6" "memcpy"           (mut, i, i)         -> i64;
ffi c_errno    "libc.so.6" "__errno_location" ()                  -> i64;
ffi c_inetpton "libc.so.6" "inet_pton"        (i, nul, mut)       -> i32;

const AF_INET      = 2;
const AF_INET6     = 10;
const SOCK_STREAM  = 1;
const SOCK_CLOEXEC = 524288;
const IPPROTO_TCP  = 6;
const SOL_SOCKET   = 1;
const SO_ERROR     = 4;
const SO_RCVTIMEO  = 20;
const SO_SNDTIMEO  = 21;
const F_GETFL      = 3;
const F_SETFL      = 4;
const O_NONBLOCK   = 2048;
const POLLIN       = 1;
const POLLOUT      = 4;
const MSG_NOSIGNAL = 16384;
const EINPROGRESS  = 115;
const EINTR        = 4;
const EAGAIN       = 11;

data S_HTTPS        str "https://";
data S_HTTP         str "http://";
data S_LOCALHOST    str "localhost";
data S_DOT_LOC      str ".localhost";
data S_DOT_LOCAL    str ".local";
data S_DOT_INTERNAL str ".internal";
data S_LO4          str "127.0.0.1";
data S_LO6          str "::1";
data S_POST         str "POST ";
data S_HTTP11       str " HTTP/1.1\r\nHost: ";
data S_HDR_STD      str "\r\nUser-Agent: RSale-Webhook/0.1.0\r\nContent-Type: application/json\r\nX-RSale-Event: message.inbound\r\nX-RSale-Delivery: ";
data S_HDR_SIG      str "\r\nX-RSale-Signature-256: sha256=";
data S_HDR_CL       str "\r\nConnection: close\r\nContent-Length: ";
data S_CRLFCRLF     str "\r\n\r\n";
data S_HTTP_PFX     str "HTTP/1.";

include "wh_layout.wl";

export func init() {
  if (region_len(st) > 0 && st[ST_INIT] != 0) { return 0; }
  region_new(mem, WH_MEM_INIT);
  region_new(io, WH_IO_INIT);
  region_new(aux, WH_AUX_MAX);
  region_new(st, WH_ST_MAX);
  tls::init();
  sha256::init();
  if (region_len(sha_key) < 2048) { region_grow(sha_key, 2048 - region_len(sha_key)); }
  if (region_len(sha_msg) < 65536) { region_grow(sha_msg, 65536 - region_len(sha_msg)); }
  st[ST_TLS_CTX] = -1;
  st[ST_LOCK_FD] = -1;
  st[ST_POLL_MS] = 250;
  st[ST_TIMEOUT_MS] = 10000;
  st[ST_RETRY_CNT] = 2;
  st[ST_RETRY_D0] = 2000;
  st[ST_RETRY_D1] = 8000;
  st[ST_RETRY_D2] = 0;
  st[ST_INIT] = 1;
  return 0;
}

func get_errno() {
  let ep = c_errno();
  if (ep == 0) { return 0; }
  c_memcpy(@aux(AUX_OPT + 8, 4), ep, 4);
  return aux_ld32s(AUX_OPT + 8);
}

// ---------------- Strict SSRF Classification ----------------

// Non-public IPv4 ranges blocked for https://
// Blocks: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.168/16, 198.18/15, 224/4, 240/4
func is_nonpublic_v4(a, b, c, d) {
  if (a == 0) { return 1; }
  if (a == 10) { return 1; }
  if (a == 100 && b >= 64 && b <= 127) { return 1; }
  if (a == 127) { return 1; }
  if (a == 169 && b == 254) { return 1; }
  if (a == 172 && b >= 16 && b <= 31) { return 1; }
  if (a == 192 && b == 0 && c == 0) { return 1; }
  if (a == 192 && b == 168) { return 1; }
  if (a == 198 && (b == 18 || b == 19)) { return 1; }
  if (a >= 224) { return 1; }
  return 0;
}

func is_loopback_v4(a, b, c, d) {
  return (a == 127) ? 1 : 0;
}

func is_nonpublic_v6(off) {
  // Check IPv4-mapped ::ffff:0:0/96
  let z10 = 1;
  let k = 0;
  while (k < 10) {
    if (aux[off + k] != 0) { z10 = 0; }
    k += 1;
  }
  if (z10 == 1 && aux[off + 10] == 255 && aux[off + 11] == 255) {
    return is_nonpublic_v4(aux[off + 12], aux[off + 13], aux[off + 14], aux[off + 15]);
  }
  // ::/96 (covers ::/128, ::1/128, and deprecated IPv4-compatible IPv6 such as ::127.0.0.1)
  if (z10 == 1 && aux[off + 10] == 0 && aux[off + 11] == 0) { return 1; }
  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (aux[off] == 0 && aux[off + 1] == 100 && aux[off + 2] == 255 && aux[off + 3] == 155) {
    if (aux[off + 4] == 0 && aux[off + 5] == 1) { return 1; }
    let z8 = 1;
    k = 4;
    while (k < 12) {
      if (aux[off + k] != 0) { z8 = 0; }
      k += 1;
    }
    if (z8 == 1) { return 1; }
  }
  let h0 = aux[off];
  let h1 = aux[off + 1];
  if ((h0 & 254) == 252) { return 1; }              // fc00::/7
  if (h0 == 254 && (h1 & 192) == 128) { return 1; } // fe80::/10
  if (h0 == 254 && (h1 & 192) == 192) { return 1; } // fec0::/10 (deprecated site-local)
  if (h0 == 255) { return 1; }                      // ff00::/8
  return 0;
}

func is_loopback_v6(off) {
  let z15 = 1;
  let k = 0;
  while (k < 15) {
    if (aux[off + k] != 0) { z15 = 0; }
    k += 1;
  }
  if (z15 == 1 && aux[off + 15] == 1) { return 1; }
  // Also allow IPv4-mapped ::ffff:127.0.0.0/8 for loopback http://
  let z10 = 1;
  k = 0;
  while (k < 10) {
    if (aux[off + k] != 0) { z10 = 0; }
    k += 1;
  }
  if (z10 == 1 && aux[off + 10] == 255 && aux[off + 11] == 255 && aux[off + 12] == 127) { return 1; }
  return 0;
}

// Check sockaddr in aux[AUX_SA..] for allowed target IP.
// If is_https == 0 (http://): MUST be loopback (127.0.0.0/8 or ::1).
// If is_https == 1 (https://): MUST be public unicast.
// Returns 1 if ALLOWED, 0 if SSRF_BLOCKED.
func sockaddr_allowed(fam, is_https) {
  if (fam == AF_INET) {
    let a = aux[AUX_SA + 4];
    let b = aux[AUX_SA + 5];
    let c = aux[AUX_SA + 6];
    let d = aux[AUX_SA + 7];
    if (is_https == 0) { return is_loopback_v4(a, b, c, d); }
    return (is_nonpublic_v4(a, b, c, d) == 0) ? 1 : 0;
  }
  if (fam == AF_INET6) {
    if (is_https == 0) { return is_loopback_v6(AUX_SA + 8); }
    return (is_nonpublic_v6(AUX_SA + 8) == 0) ? 1 : 0;
  }
  return 0;
}

func is_bad_host_char(c) {
  if (c <= 32 || c >= 127) { return 1; }
  if (c == 47 || c == 63 || c == 35 || c == 64 || c == 92 || c == 91 || c == 93 || c == 37) { return 1; }
  return 0;
}

// Detect obfuscated numeric/octal/hex IPv4 hostnames (e.g. "2130706433", "0x7f000001", "0177.0.0.1", "127.1")
// without falsely rejecting legitimate hex-letter domains like "cafe.de".
func is_weird_numeric_host(hoff, hlen) {
  let i = 0;
  let only_dd = 1;
  let all_hex_lbl = 1;
  let has_hex_pfx = 0;
  let at_lbl = 1;
  while (i < hlen) {
    let c = mem[hoff + i];
    if (c == 46) {
      at_lbl = 1;
    } else {
      let is_d = (c >= 48 && c <= 57);
      if (!is_d) { only_dd = 0; }
      if (at_lbl == 1 && c == 48 && i + 1 < hlen) {
        let nx = mem[hoff + i + 1];
        if (nx == 120 || nx == 88) {
          has_hex_pfx = 1;
          i += 2;
          at_lbl = 0;
          continue;
        }
      }
      at_lbl = 0;
      let is_h = is_d || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
      if (!is_h) { all_hex_lbl = 0; }
    }
    i += 1;
  }
  // All decimal digits & dots (no DNS TLD is all-numeric: catches 2130706433, 0177.0.0.1, 127.1)
  if (only_dd == 1) { return 1; }
  // Any 0x/0X label combined with only hex/digit labels (catches 0x7f000001, 0x7f.0.0.1)
  if (has_hex_pfx == 1 && all_hex_lbl == 1) { return 1; }
  return 0;
}

// Parse & statically SSRF-validate URL at mem[uoff..uoff+ulen).
// Populates HS_HOST, HS_PORT_S, HS_PATH, HS_HOSTHDR, ST_URL_*.
// Returns 0 if valid & SSRF-allowed, -1 if invalid/SSRF-blocked.
export func parse_and_validate_url(uoff, ulen) {
  if (ulen <= 0 || ulen > 2048) { return -1; }
  let i = 0;
  while (i < ulen) {
    let c = mem[uoff + i];
    if (c <= 32 || c >= 127) { return -1; }
    i += 1;
  }

  let is_https = 0;
  let pfx = 0;
  let def_port = 80;
  if (m_pfx_cd_ci(uoff, ulen, S_HTTPS.off, S_HTTPS.len) == 1) {
    is_https = 1;
    pfx = 8;
    def_port = 443;
  } else if (m_pfx_cd_ci(uoff, ulen, S_HTTP.off, S_HTTP.len) == 1) {
    is_https = 0;
    pfx = 7;
    def_port = 80;
  } else {
    return -1;
  }

  // Authority ends at '/', '?', or '#'
  let auth_end = pfx;
  while (auth_end < ulen) {
    let c = mem[uoff + auth_end];
    if (c == 47 || c == 63 || c == 35) { break; }
    auth_end += 1;
  }
  if (auth_end <= pfx) { return -1; }

  // Reject userinfo ('@' anywhere in authority)
  i = pfx;
  while (i < auth_end) {
    if (mem[uoff + i] == 64) { return -1; }
    i += 1;
  }

  // Parse host and optional :port
  let h_start = pfx;
  let h_end = auth_end;
  let port = def_port;
  let is_v6 = 0;
  if (mem[uoff + pfx] == 91) {
    // Bracketed IPv6
    is_v6 = 1;
    let rb = -1;
    i = pfx + 1;
    while (i < auth_end) {
      if (mem[uoff + i] == 93) { rb = i; break; }
      i += 1;
    }
    if (rb <= pfx + 1) { return -1; }
    h_start = pfx + 1;
    h_end = rb;
    if (rb + 1 < auth_end) {
      if (mem[uoff + rb + 1] != 58 || rb + 2 >= auth_end) { return -1; }
      let pv = 0;
      i = rb + 2;
      while (i < auth_end) {
        let d = mem[uoff + i];
        if (d < 48 || d > 57) { return -1; }
        pv = pv * 10 + (d - 48);
        if (pv > 65535) { return -1; }
        i += 1;
      }
      if (pv < 1) { return -1; }
      port = pv;
    }
  } else {
    let col = -1;
    i = pfx;
    while (i < auth_end) {
      if (mem[uoff + i] == 58) { col = i; break; }
      i += 1;
    }
    if (col >= pfx) {
      h_end = col;
      if (col + 1 >= auth_end) { return -1; }
      let pv = 0;
      i = col + 1;
      while (i < auth_end) {
        let d = mem[uoff + i];
        if (d < 48 || d > 57) { return -1; }
        pv = pv * 10 + (d - 48);
        if (pv > 65535) { return -1; }
        i += 1;
      }
      if (pv < 1) { return -1; }
      port = pv;
    }
  }

  let hlen = h_end - h_start;
  if (hlen <= 0 || hlen > 255) { return -1; }
  i = 0;
  while (i < hlen) {
    let ch = mem[uoff + h_start + i];
    if (is_bad_host_char(ch) == 1) { return -1; }
    if (is_v6 == 0 && ch == 58) { return -1; }
    i += 1;
  }

  m_cpy(HS_HOST, uoff + h_start, hlen);
  mem[HS_HOST + hlen] = 0;

  // Validate IPv6 syntax if bracketed
  if (is_v6 == 1) {
    st[ST_IP_W0] = 0; st[ST_IP_W1] = 0;
    if (c_inetpton(AF_INET6, @mem(HS_HOST, hlen + 1), @st(ST_IP_W0, 2)) != 1) { return -1; }
  }

  // Host policy check (ignoring trailing dot for hostname suffix checks)
  let hchk = hlen;
  while (hchk > 0 && mem[HS_HOST + hchk - 1] == 46) { hchk -= 1; }
  if (hchk <= 0) { return -1; }

  if (is_https == 0) {
    // http:// strictly ONLY 127.0.0.1, localhost, or [::1]
    let ok_lb = 0;
    if (is_v6 == 1 && m_eq_cd_ci(HS_HOST, hlen, S_LO6.off, S_LO6.len) == 1) { ok_lb = 1; }
    else if (is_v6 == 0 && m_eq_cd_ci(HS_HOST, hchk, S_LO4.off, S_LO4.len) == 1) { ok_lb = 1; }
    else if (is_v6 == 0 && m_eq_cd_ci(HS_HOST, hchk, S_LOCALHOST.off, S_LOCALHOST.len) == 1) { ok_lb = 1; }
    if (ok_lb == 0) { return -1; }
  } else {
    // https:// block localhost, *.localhost, *.local, *.internal, and non-public IP literals
    if (m_eq_cd_ci(HS_HOST, hchk, S_LOCALHOST.off, S_LOCALHOST.len) == 1) { return -1; }
    if (m_ends_cd_ci(HS_HOST, hchk, S_DOT_LOC.off, S_DOT_LOC.len) == 1) { return -1; }
    if (m_ends_cd_ci(HS_HOST, hchk, S_DOT_LOCAL.off, S_DOT_LOCAL.len) == 1) { return -1; }
    if (m_ends_cd_ci(HS_HOST, hchk, S_DOT_INTERNAL.off, S_DOT_INTERNAL.len) == 1) { return -1; }
    if (is_v6 == 1) {
      aux_st64le(AUX_IPBIN, st[ST_IP_W0]);
      aux_st64le(AUX_IPBIN + 8, st[ST_IP_W1]);
      if (is_nonpublic_v6(AUX_IPBIN) == 1) { return -1; }
    } else {
      st[ST_IP_W0] = 0; st[ST_IP_W1] = 0;
      let r4 = c_inetpton(AF_INET, @mem(HS_HOST, hlen + 1), @st(ST_IP_W0, 2));
      if (r4 == 1) {
        aux_st64le(AUX_IPBIN, st[ST_IP_W0]);
        if (is_nonpublic_v4(aux[AUX_IPBIN], aux[AUX_IPBIN + 1], aux[AUX_IPBIN + 2], aux[AUX_IPBIN + 3]) == 1) { return -1; }
      } else {
        // Also check unbracketed IPv6 just in case, and block obfuscated numeric/octal/hex IPv4
        if (is_weird_numeric_host(HS_HOST, hchk) == 1) { return -1; }
      }
    }
  }

  // Extract request target path+query (strip #fragment)
  let path_end = ulen;
  i = auth_end;
  while (i < ulen) {
    if (mem[uoff + i] == 35) { path_end = i; break; }
    i += 1;
  }
  let plen = 0;
  if (auth_end >= path_end) {
    mem[HS_PATH] = 47;
    plen = 1;
  } else if (mem[uoff + auth_end] == 63) {
    mem[HS_PATH] = 47;
    let ql = path_end - auth_end;
    m_cpy(HS_PATH + 1, uoff + auth_end, ql);
    plen = 1 + ql;
  } else {
    plen = path_end - auth_end;
    m_cpy(HS_PATH, uoff + auth_end, plen);
  }
  mem[HS_PATH + plen] = 0;

  let pe = m_ap_i(HS_PORT_S, port);
  mem[pe] = 0;

  // Build Host header value
  let hp = HS_HOSTHDR;
  if (is_v6 == 1) { mem[hp] = 91; hp += 1; }
  hp = m_cpy(hp, HS_HOST, hlen);
  if (is_v6 == 1) { mem[hp] = 93; hp += 1; }
  let need_port = (is_https == 1 && port != 443) || (is_https == 0 && port != 80);
  if (need_port) {
    mem[hp] = 58; hp += 1;
    hp = m_ap_i(hp, port);
  }
  mem[hp] = 0;

  st[ST_URL_IS_HTTPS] = is_https;
  st[ST_URL_HOST_LEN] = hlen;
  st[ST_URL_PORT] = port;
  st[ST_URL_PORT_SLEN] = pe - HS_PORT_S;
  st[ST_URL_PATH_LEN] = plen;
  st[ST_URL_IS_V6] = is_v6;
  return 0;
}

// ---------------- Socket Helpers ----------------

func poll_one(fd, events, timeout_ms) {
  if (timeout_ms < 1) { timeout_ms = 1; }
  aux_st32le(AUX_POLL, fd);
  aux_st16le(AUX_POLL + 4, events);
  aux_st16le(AUX_POLL + 6, 0);
  let r = c_poll(@aux(AUX_POLL, 8), 1, timeout_ms);
  if (r < 0) { return -1; }
  if (r == 0) { return 0; }
  return aux_ld16le(AUX_POLL + 6);
}

// Single getaddrinfo() -> check EVERY returned IP (fail closed if ANY IP is forbidden) ->
// connect() directly to the checked sockaddr (zero DNS rebinding!).
// Returns connected fd (>= 0) or negative (-ERR_SSRF_BLOCKED, -ERR_DNS_FAILED, -ERR_CONNECT_FAILED, -ERR_TIMEOUT).
func connect_checked(is_https, deadline_ms) {
  let hlen = st[ST_URL_HOST_LEN];
  let plen = st[ST_URL_PORT_SLEN];
  aux_zero(AUX_HINTS, 48);
  aux_st32le(AUX_HINTS + 8, SOCK_STREAM);
  aux_st32le(AUX_HINTS + 12, IPPROTO_TCP);
  st[ST_AI_PTR] = 0;

  let rc = c_gai(@mem(HS_HOST, hlen + 1), @mem(HS_PORT_S, plen + 1), @aux(AUX_HINTS, 48), @st(ST_AI_PTR, 1));
  let ai = st[ST_AI_PTR];
  if (rc != 0 || ai == 0) {
    if (ai != 0) { c_freeai(ai); st[ST_AI_PTR] = 0; }
    return 0 - ERR_DNS_FAILED;
  }

  // Pass 1: Verify EVERY resolved address satisfies SSRF rules!
  // If ANY resolved IP violates policy (e.g. mixed public+private DNS or localhost resolving non-loopback), fail closed with SSRF_BLOCKED!
  let cur = ai;
  let valid_cnt = 0;
  let tries = 0;
  while (cur != 0 && tries < 16) {
    c_memcpy(@aux(AUX_AI, 48), cur, 48);
    let fam = aux_ld32le(AUX_AI + 4);
    let alen = aux_ld32le(AUX_AI + 16);
    let aptr = aux_ld64le(AUX_AI + 24);
    let nx = aux_ld64le(AUX_AI + 40);
    if ((fam == AF_INET || fam == AF_INET6) && alen > 0 && alen <= 128 && aptr != 0) {
      c_memcpy(@aux(AUX_SA, alen), aptr, alen);
      if (sockaddr_allowed(fam, is_https) == 0) {
        c_freeai(ai);
        st[ST_AI_PTR] = 0;
        return 0 - ERR_SSRF_BLOCKED;
      }
      valid_cnt += 1;
    }
    cur = nx;
    tries += 1;
  }
  if (valid_cnt == 0) {
    c_freeai(ai);
    st[ST_AI_PTR] = 0;
    return 0 - ERR_DNS_FAILED;
  }

  // Pass 2: Connect directly to the already-validated addrinfo list (no second DNS lookup!).
  cur = ai;
  tries = 0;
  let fd = -1;
  let timed_out = 0;
  while (cur != 0 && tries < 8 && fd < 0) {
    c_memcpy(@aux(AUX_AI, 48), cur, 48);
    let fam = aux_ld32le(AUX_AI + 4);
    let stype = aux_ld32le(AUX_AI + 8);
    let proto = aux_ld32le(AUX_AI + 12);
    let alen = aux_ld32le(AUX_AI + 16);
    let aptr = aux_ld64le(AUX_AI + 24);
    let nx = aux_ld64le(AUX_AI + 40);
    if ((fam == AF_INET || fam == AF_INET6) && alen > 0 && alen <= 128 && aptr != 0) {
      c_memcpy(@aux(AUX_SA, alen), aptr, alen);
      let rem = deadline_ms - wh_now_ms();
      if (rem <= 0) { timed_out = 1; break; }
      let sfd = c_socket(fam, stype | SOCK_CLOEXEC, proto);
      if (sfd >= 0) {
        let fl = c_fcntl(sfd, F_GETFL, 0);
        if (fl >= 0) { c_fcntl(sfd, F_SETFL, fl | O_NONBLOCK); }
        let cr = c_connect(sfd, @aux(AUX_SA, alen), alen);
        let ok = 0;
        if (cr == 0) { ok = 1; }
        else if (get_errno() == EINPROGRESS) {
          let pr = poll_one(sfd, POLLOUT, rem);
          if (pr == 0) { timed_out = 1; }
          else if (pr > 0 && (pr & 56) == 0) {
            aux_st32le(AUX_OPT, 0);
            st[ST_SOCK_LEN] = 4;
            let gr = c_getsock(sfd, SOL_SOCKET, SO_ERROR, @aux(AUX_OPT, 4), @st(ST_SOCK_LEN, 1));
            if (gr == 0 && aux_ld32le(AUX_OPT) == 0) { ok = 1; }
          }
        }
        if (ok == 1) {
          if (fl >= 0) { c_fcntl(sfd, F_SETFL, fl); }
          let tms = st[ST_TIMEOUT_MS];
          if (tms < 200) { tms = 10000; }
          aux_st64le(AUX_TV, tms / 1000);
          aux_st64le(AUX_TV + 8, (tms % 1000) * 1000);
          c_setsock(sfd, SOL_SOCKET, SO_RCVTIMEO, @aux(AUX_TV, 16), 16);
          c_setsock(sfd, SOL_SOCKET, SO_SNDTIMEO, @aux(AUX_TV, 16), 16);
          fd = sfd;
        } else {
          c_close(sfd);
        }
      }
    }
    cur = nx;
    tries += 1;
  }
  c_freeai(ai);
  st[ST_AI_PTR] = 0;
  if (fd >= 0) { return fd; }
  if (timed_out == 1) { return 0 - ERR_TIMEOUT; }
  return 0 - ERR_CONNECT_FAILED;
}

func send_raw_io(fd, off, len, deadline_ms) {
  let sent = 0;
  while (sent < len) {
    let rem = deadline_ms - wh_now_ms();
    if (rem <= 0) { return 0 - ERR_TIMEOUT; }
    let pr = poll_one(fd, POLLOUT, rem);
    if (pr == 0) { return 0 - ERR_TIMEOUT; }
    if (pr < 0) {
      if (get_errno() == EINTR) { continue; }
      return 0 - ERR_IO_ERROR;
    }
    if ((pr & 56) != 0) { return 0 - ERR_IO_ERROR; }
    let w = c_send(fd, @io(off + sent, len - sent), len - sent, MSG_NOSIGNAL);
    if (w > 0) { sent += w; }
    else {
      let er = get_errno();
      if (er == EINTR || er == EAGAIN) { continue; }
      return 0 - ERR_IO_ERROR;
    }
  }
  return 0;
}

func send_raw_tls_cipher(fd, len, deadline_ms) {
  let sent = 0;
  while (sent < len) {
    let rem = deadline_ms - wh_now_ms();
    if (rem <= 0) { return 0 - ERR_TIMEOUT; }
    let pr = poll_one(fd, POLLOUT, rem);
    if (pr == 0) { return 0 - ERR_TIMEOUT; }
    if (pr < 0) {
      if (get_errno() == EINTR) { continue; }
      return 0 - ERR_TLS_FAILED;
    }
    if ((pr & 56) != 0) { return 0 - ERR_TLS_FAILED; }
    let w = c_send(fd, @tls_cipher(sent, len - sent), len - sent, MSG_NOSIGNAL);
    if (w > 0) { sent += w; }
    else {
      let er = get_errno();
      if (er == EINTR || er == EAGAIN) { continue; }
      return 0 - ERR_TLS_FAILED;
    }
  }
  return 0;
}

func tls_flush_wbio(fd, sess, deadline_ms) {
  while (1) {
    let n = tls::drain_ciphertext(sess, 0, 32768);
    if (n <= 0) { return 0; }
    let sr = send_raw_tls_cipher(fd, n, deadline_ms);
    if (sr < 0) { return sr; }
  }
  return 0;
}

func tls_feed_from_fd(fd, sess, deadline_ms) {
  let rem = deadline_ms - wh_now_ms();
  if (rem <= 0) { return 0 - ERR_TIMEOUT; }
  let pr = poll_one(fd, POLLIN, rem);
  if (pr == 0) { return 0 - ERR_TIMEOUT; }
  if (pr < 0) {
    if (get_errno() == EINTR) { return 1; }
    return 0 - ERR_TLS_FAILED;
  }
  let r = c_recv(fd, @tls_cipher(0, 32768), 32768, 0);
  if (r <= 0) { return 0; }
  let fed = tls::feed_ciphertext(sess, 0, r);
  return (fed > 0) ? fed : (0 - ERR_TLS_FAILED);
}

func ensure_tls_ctx() {
  if (st[ST_TLS_CTX] >= 0) { return st[ST_TLS_CTX]; }
  let ctx = tls::ctx_client_new(1); // SSL_VERIFY_PEER=1 + default verify paths
  if (ctx < 0) { return -1; }
  let ca_len = st[ST_CA_LEN];
  if (ca_len > 0 && ca_len < 4090) {
    let i = 0;
    while (i < ca_len) { tls_str[i] = mem[M_CA_FILE + i]; i += 1; }
    tls::ctx_load_ca_file(ctx, 0, ca_len);
  }
  st[ST_TLS_CTX] = ctx;
  return ctx;
}

// Parse HTTP status code from io[IO_HTTP_RX..IO_HTTP_RX+rx_len). Returns 100..599 or -1.
func parse_http_status(rx_len) {
  if (rx_len < 12) { return -1; }
  // Match "HTTP/1." or "HTTP/2"
  if (io[IO_HTTP_RX] != 72 || io[IO_HTTP_RX + 1] != 84 || io[IO_HTTP_RX + 2] != 84 || io[IO_HTTP_RX + 3] != 80 || io[IO_HTTP_RX + 4] != 47) { return -1; }
  let i = 5;
  while (i < rx_len && io[IO_HTTP_RX + i] != 32) { i += 1; }
  while (i < rx_len && io[IO_HTTP_RX + i] == 32) { i += 1; }
  if (i + 3 > rx_len) { return -1; }
  let d0 = io[IO_HTTP_RX + i];
  let d1 = io[IO_HTTP_RX + i + 1];
  let d2 = io[IO_HTTP_RX + i + 2];
  if (d0 < 48 || d0 > 57 || d1 < 48 || d1 > 57 || d2 < 48 || d2 > 57) { return -1; }
  return (d0 - 48) * 100 + (d1 - 48) * 10 + (d2 - 48);
}

func has_hdr_end(rx_len) {
  let i = 0;
  while (i + 3 < rx_len) {
    if (io[IO_HTTP_RX + i] == 13 && io[IO_HTTP_RX + i + 1] == 10 && io[IO_HTTP_RX + i + 2] == 13 && io[IO_HTTP_RX + i + 3] == 10) { return 1; }
    i += 1;
  }
  return 0;
}

func build_http_request() {
  let body_len = st[ST_DS_BODY_LEN];
  let sec_len = st[ST_DS_SEC_LEN];
  let did_len = st[ST_DS_DID_LEN];
  let plen = st[ST_URL_PATH_LEN];

  // Compute HMAC-SHA256 if signing_secret present, then wipe sha_key immediately!
  let has_sig = 0;
  if (sec_len > 0 && sec_len <= 1024 && body_len <= DS_BODY_CAP) {
    if (region_len(sha_key) < sec_len) { region_grow(sha_key, sec_len - region_len(sha_key)); }
    if (region_len(sha_msg) < body_len) { region_grow(sha_msg, body_len - region_len(sha_msg)); }
    let i = 0;
    while (i < sec_len) { sha_key[i] = mem[DS_SECRET + i]; i += 1; }
    i = 0;
    while (i < body_len) { sha_msg[i] = mem[DS_BODY + i]; i += 1; }
    let hl = sha256::hmac_hex(0, sec_len, 0, body_len);
    // Wipe secret key immediately
    i = 0; while (i < sec_len) { sha_key[i] = 0; i += 1; }
    if (hl == 64) {
      i = 0; while (i < 64) { mem[HS_SIG + i] = sha_out[i]; i += 1; }
      has_sig = 1;
    }
  }

  // Assemble HTTP/1.1 POST request in io[IO_HTTP_TX..]
  let p = IO_HTTP_TX;
  let k = 0;
  while (k < S_POST.len) { io[p] = cd[S_POST.off + k]; p += 1; k += 1; }
  k = 0;
  while (k < plen) { io[p] = mem[HS_PATH + k]; p += 1; k += 1; }
  k = 0;
  while (k < S_HTTP11.len) { io[p] = cd[S_HTTP11.off + k]; p += 1; k += 1; }
  // Host header
  k = 0;
  while (mem[HS_HOSTHDR + k] != 0 && k < 600) { io[p] = mem[HS_HOSTHDR + k]; p += 1; k += 1; }
  // Standard headers + X-RSale-Delivery
  k = 0;
  while (k < S_HDR_STD.len) { io[p] = cd[S_HDR_STD.off + k]; p += 1; k += 1; }
  k = 0;
  while (k < did_len) { io[p] = mem[DS_DID + k]; p += 1; k += 1; }
  // Optional X-RSale-Signature-256
  if (has_sig == 1) {
    k = 0;
    while (k < S_HDR_SIG.len) { io[p] = cd[S_HDR_SIG.off + k]; p += 1; k += 1; }
    k = 0;
    while (k < 64) { io[p] = mem[HS_SIG + k]; p += 1; k += 1; }
  }
  // Connection: close + Content-Length
  k = 0;
  while (k < S_HDR_CL.len) { io[p] = cd[S_HDR_CL.off + k]; p += 1; k += 1; }
  let cl_end = m_ap_i(M_TMP4, body_len);
  let cl_len = cl_end - M_TMP4;
  k = 0;
  while (k < cl_len) { io[p] = mem[M_TMP4 + k]; p += 1; k += 1; }
  k = 0;
  while (k < S_CRLFCRLF.len) { io[p] = cd[S_CRLFCRLF.off + k]; p += 1; k += 1; }
  // Body
  k = 0;
  while (k < body_len) { io[p] = mem[DS_BODY + k]; p += 1; k += 1; }
  return p - IO_HTTP_TX;
}

func do_plain_exchange(fd, tx_len, deadline_ms) {
  let sr = send_raw_io(fd, IO_HTTP_TX, tx_len, deadline_ms);
  if (sr < 0) { return sr; }
  let rx = 0;
  while (rx < 4096) {
    let rem = deadline_ms - wh_now_ms();
    if (rem <= 0) { return (rx > 0 && has_hdr_end(rx) == 1) ? rx : (0 - ERR_TIMEOUT); }
    let pr = poll_one(fd, POLLIN, rem);
    if (pr == 0) { return (rx > 0 && has_hdr_end(rx) == 1) ? rx : (0 - ERR_TIMEOUT); }
    if (pr < 0) {
      if (get_errno() == EINTR) { continue; }
      return (rx > 0) ? rx : (0 - ERR_IO_ERROR);
    }
    let r = c_recv(fd, @io(IO_HTTP_RX + rx, 4096 - rx), 4096 - rx, 0);
    if (r > 0) {
      rx += r;
      if (has_hdr_end(rx) == 1) { break; }
    } else if (r == 0) {
      break;
    } else {
      let er = get_errno();
      if (er == EINTR || er == EAGAIN) { continue; }
      return (rx > 0) ? rx : (0 - ERR_IO_ERROR);
    }
  }
  return rx;
}

func do_tls_exchange(fd, tx_len, deadline_ms) {
  let ctx = ensure_tls_ctx();
  if (ctx < 0) { return 0 - ERR_TLS_FAILED; }
  let hlen = st[ST_URL_HOST_LEN];
  let i = 0;
  while (i < hlen) { tls_str[i] = mem[HS_HOST + i]; i += 1; }
  let sess = tls::session_new(ctx, 0, 0, hlen);
  if (sess < 0) { return 0 - ERR_TLS_FAILED; }

  // TLS Handshake loop
  let hs_ok = 0;
  let hs_err = ERR_TLS_FAILED;
  let steps = 0;
  while (steps < 256) {
    let hr = tls::handshake_step(sess);
    let fr = tls_flush_wbio(fd, sess, deadline_ms);
    if (fr < 0) { hs_err = 0 - fr; break; }
    if (hr == 1) { hs_ok = 1; break; }
    if (hr < 0) { hs_err = ERR_TLS_FAILED; break; }
    let rd = tls_feed_from_fd(fd, sess, deadline_ms);
    if (rd < 0) { hs_err = 0 - rd; break; }
    if (rd == 0) { hs_err = ERR_TLS_FAILED; break; }
    steps += 1;
  }
  if (hs_ok == 0) {
    tls::session_free(sess);
    return 0 - hs_err;
  }

  // Write HTTP request over TLS
  let off = 0;
  while (off < tx_len) {
    let chunk = tx_len - off;
    if (chunk > 16384) { chunk = 16384; }
    i = 0;
    while (i < chunk) { tls_plain[i] = io[IO_HTTP_TX + off + i]; i += 1; }
    let w = tls::write_plain(sess, 0, chunk);
    let fr = tls_flush_wbio(fd, sess, deadline_ms);
    if (fr < 0) { tls::session_free(sess); return fr; }
    if (w > 0) { off += w; }
    else if (w == 0) {
      let rd = tls_feed_from_fd(fd, sess, deadline_ms);
      if (rd <= 0) { tls::session_free(sess); return (rd < 0) ? rd : (0 - ERR_TLS_FAILED); }
    } else {
      tls::session_free(sess);
      return 0 - ERR_TLS_FAILED;
    }
  }

  // Read HTTP response headers over TLS
  let rx = 0;
  let rd_err = 0;
  while (rx < 4096) {
    let n = tls::read_plain(sess, 0, 4096 - rx);
    if (n > 0) {
      i = 0;
      while (i < n) { io[IO_HTTP_RX + rx + i] = tls_plain[i]; i += 1; }
      rx += n;
      if (has_hdr_end(rx) == 1) { break; }
      continue;
    }
    if (n == -1) { break; } // clean EOF
    if (n < -1) { rd_err = ERR_TLS_FAILED; break; }
    let fr = tls_flush_wbio(fd, sess, deadline_ms);
    if (fr < 0) { rd_err = 0 - fr; break; }
    let fed = tls_feed_from_fd(fd, sess, deadline_ms);
    if (fed < 0) { rd_err = 0 - fed; break; }
    if (fed == 0) { break; }
  }

  tls::shutdown(sess);
  tls::session_free(sess);
  if (rx > 0) { return rx; }
  if (rd_err != 0) { return 0 - rd_err; }
  return 0 - ERR_IO_ERROR;
}

// Execute 1 HTTP/HTTPS POST delivery using M_DELIV_STG (DS_URL, DS_SECRET, DS_DID, DS_BODY).
// Sets ST_HTTP_CODE (0 if no HTTP response), ST_HTTP_ERR (ERR_*), ST_HTTP_LAT_MS.
// Always returns ST_HTTP_ERR (0 = ERR_OK).
export func deliver_staged(timeout_ms) {
  let t0 = wh_now_ms();
  st[ST_HTTP_CODE] = 0;
  st[ST_HTTP_ERR] = ERR_IO_ERROR;
  st[ST_HTTP_LAT_MS] = 0;

  let ulen = st[ST_DS_URL_LEN];
  if (parse_and_validate_url(DS_URL, ulen) != 0) {
    st[ST_HTTP_ERR] = ERR_SSRF_BLOCKED;
    st[ST_HTTP_LAT_MS] = wh_now_ms() - t0;
    return ERR_SSRF_BLOCKED;
  }

  let is_https = st[ST_URL_IS_HTTPS];
  let deadline_ms = t0 + timeout_ms;
  let fd = connect_checked(is_https, deadline_ms);
  if (fd < 0) {
    let ec = 0 - fd;
    st[ST_HTTP_ERR] = ec;
    st[ST_HTTP_LAT_MS] = wh_now_ms() - t0;
    return ec;
  }

  let tx_len = build_http_request();
  let rx = (is_https == 1) ? do_tls_exchange(fd, tx_len, deadline_ms) : do_plain_exchange(fd, tx_len, deadline_ms);
  c_close(fd);

  // Wipe signature scratch
  m_zero(HS_SIG, 128);

  st[ST_HTTP_LAT_MS] = wh_now_ms() - t0;
  if (rx < 0) {
    let ec = 0 - rx;
    st[ST_HTTP_ERR] = ec;
    return ec;
  }

  let code = parse_http_status(rx);
  if (code < 100) {
    st[ST_HTTP_ERR] = ERR_IO_ERROR;
    return ERR_IO_ERROR;
  }
  st[ST_HTTP_CODE] = code;
  if (code >= 200 && code <= 299) {
    st[ST_HTTP_ERR] = ERR_OK;
    return ERR_OK;
  }
  if (code >= 300 && code <= 399) {
    st[ST_HTTP_ERR] = ERR_HTTP_3XX;
    return ERR_HTTP_3XX;
  }
  if (code == 429) {
    st[ST_HTTP_ERR] = ERR_HTTP_429;
    return ERR_HTTP_429;
  }
  if (code >= 400 && code <= 499) {
    st[ST_HTTP_ERR] = ERR_HTTP_4XX;
    return ERR_HTTP_4XX;
  }
  st[ST_HTTP_ERR] = ERR_HTTP_5XX;
  return ERR_HTTP_5XX;
}
