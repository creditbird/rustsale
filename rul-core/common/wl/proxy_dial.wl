module pxy;
cap NET|CLOCK|FFI|DIVERGE;

// RS #572 Wave 4 Track 1: Shared Pure-Rul Proxy Dialer
// Supports: Direct TCP, HTTP CONNECT (Basic auth + percent-decode), SOCKS5 / SOCKS5H (RFC 1928 + RFC 1929).
// Mandatory SSRF protection (IPv4 + IPv6 + IPv4-mapped IPv6 + localhost, literal & post-getaddrinfo)
// unless RSALE_ALLOW_LOOPBACK_PROXY=1 (or allow_loopback=1).
// Zeroizes all credentials & handshake buffers on every exit path.
// Strictly 2 regions (pxy.buf u8 32768, pxy.st i64 256), 0 external imports.

region buf "pxy.buf" 0 u8  32768 export;
region st  "pxy.st"  1 i64 256   export;

ffi c_gai      "libc.so.6" "getaddrinfo"      (nul, nul, ro, mut)   -> i32;
ffi c_freeai   "libc.so.6" "freeaddrinfo"     (i)                   -> void;
ffi c_socket   "libc.so.6" "socket"           (i, i, i)             -> i32;
ffi c_connect  "libc.so.6" "connect"          (i, ro, i)            -> i32;
ffi c_setsock  "libc.so.6" "setsockopt"       (i, i, i, ro, i)      -> i32;
ffi c_getsock  "libc.so.6" "getsockopt"       (i, i, i, mut, mut)   -> i32;
ffi c_fcntl    "libc.so.6" "fcntl"            (i, i, i)             -> i32;
ffi c_poll     "libc.so.6" "poll"             (mut, i, i)           -> i32;
ffi c_send     "libc.so.6" "send"             (i, ro, i, i)         -> i64;
ffi c_recv     "libc.so.6" "recv"             (i, mut, i, i)        -> i64;
ffi c_close    "libc.so.6" "close"            (i)                   -> i32;
ffi c_getenv   "libc.so.6" "getenv"           (nul)                 -> i64;
ffi c_strlen   "libc.so.6" "strlen"           (i)                   -> i64;
ffi c_memcpy   "libc.so.6" "memcpy"           (mut, i, i)           -> i64;
ffi c_errno    "libc.so.6" "__errno_location" ()                    -> i64;
ffi c_inetpton "libc.so.6" "inet_pton"        (i, nul, mut)         -> i32;

// Error codes returned by dial_env / dial_explicit / last_err_code
const PXY_OK                = 0;
const PXY_ERR_BAD_URL       = -1;
const PXY_ERR_SSRF          = -2;
const PXY_ERR_DNS           = -3;
const PXY_ERR_CONNECT       = -4;
const PXY_ERR_AUTH          = -5;
const PXY_ERR_HANDSHAKE     = -6;
const PXY_ERR_TIMEOUT       = -7;

// st[] indices
const ST_INIT       = 0;
const ST_THOST_LEN  = 1;
const ST_TPORT      = 2;
const ST_PURL_LEN   = 3;
const ST_LAST_ERR   = 4;
const ST_SCHEME     = 5;  // 0=direct, 1=http, 2=socks5, 3=socks5h
const ST_PHOST_LEN  = 6;
const ST_PPORT      = 7;
const ST_USER_LEN   = 8;
const ST_PASS_LEN   = 9;
const ST_TIMEOUT_MS = 10;
const ST_AI_PTR     = 11;
const ST_HAS_CREDS  = 12;
const ST_DEADLINE   = 13;
const ST_TPORT_SLEN = 14;
const ST_PPORT_SLEN = 15;

// buf[] layout (32768 B total; 0x0000..0x0FFF is caller staging area)
const BUF_TOTAL  = 32768;
const P_THOST    = 0x1000; // 1024 B target host (NUL-terminated)
const P_TPORT_S  = 0x1400; // 64 B target port decimal string
const P_PURL     = 0x1440; // 1024 B proxy URL (sensitive)
const P_PHOST    = 0x1840; // 1024 B proxy host (NUL-terminated)
const P_PPORT_S  = 0x1C40; // 64 B proxy port decimal string
const P_USER     = 0x1C80; // 512 B decoded username (sensitive)
const P_PASS     = 0x1E80; // 512 B decoded password (sensitive)
const P_B64_IN   = 0x2080; // 1024 B "user:pass" (sensitive)
const P_B64_OUT  = 0x2480; // 1024 B base64(user:pass) (sensitive)
const P_HINTS    = 0x2880; // 48 B struct addrinfo hints
const P_AI       = 0x28B0; // 48 B struct addrinfo copy
const P_SA       = 0x28E0; // 128 B struct sockaddr copy
const P_POLL     = 0x2960; // 16 B struct pollfd
const P_TV       = 0x2970; // 16 B struct timeval
const P_OPT      = 0x2980; // 16 B optval / optlen / errno
const P_IPBIN    = 0x2990; // 32 B inet_pton output (4B IPv4 or 16B IPv6)
const P_ENVNAME  = 0x29B0; // 64 B env name NUL-terminated
const P_ENVVAL   = 0x29F0; // 1024 B env value scratch (sensitive)
const P_IO       = 0x3000; // 8192 B handshake TX/RX buffer (sensitive)

// Linux constants
const AF_INET        = 2;
const AF_INET6       = 10;
const SOCK_STREAM    = 1;
const SOCK_CLOEXEC   = 524288;
const IPPROTO_TCP    = 6;
const SOL_SOCKET     = 1;
const SO_ERROR       = 4;
const SO_RCVTIMEO    = 20;
const SO_SNDTIMEO    = 21;
const F_GETFL        = 3;
const F_SETFL        = 4;
const O_NONBLOCK     = 2048;
const POLLIN         = 1;
const POLLOUT        = 4;
const MSG_PEEK       = 2;
const MSG_NOSIGNAL   = 16384;
const EINPROGRESS    = 115;
const EINTR          = 4;
const EAGAIN         = 11;

data S_ENV_PROXY       str "RSALE_PROXY_URL";
data S_ENV_PROXY_LEG   str "RUSTSALE_PROXY_URL";
data S_ENV_ALLOW_LB    str "RSALE_ALLOW_LOOPBACK_PROXY";
data S_ENV_ALLOW_LB_LG str "RUSTSALE_ALLOW_LOOPBACK_PROXY";
data S_SCH_HTTP        str "http://";
data S_SCH_SOCKS5      str "socks5://";
data S_SCH_SOCKS5H     str "socks5h://";
data S_LOCALHOST       str "localhost";
data S_DOT_LOCALHOST   str ".localhost";
data S_DOT_LOCAL       str ".local";
data S_DOT_INTERNAL    str ".internal";
data S_CONNECT         str "CONNECT ";
data S_HTTP11_HOST     str " HTTP/1.1\r\nHost: ";
data S_PROXY_AUTH      str "\r\nProxy-Authorization: Basic ";
data S_CRLFCRLF        str "\r\n\r\n";
data S_HTTP_PFX        str "HTTP/1.";
data S_B64             str "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// ---------------- Helpers ----------------

func now_ms() { return sys_clock(1) / 1000000; }

func b_zero(off, n) {
  let i = 0;
  while (i < n) { buf[off + i] = 0; i += 1; }
  return 0;
}

func b_cpy(dst, src, n) {
  let i = 0;
  while (i < n) { buf[dst + i] = buf[src + i]; i += 1; }
  return dst + n;
}

func b_put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) { buf[dst + i] = cd[soff + i]; i += 1; }
  return dst + slen;
}

func b_st32le(off, v) {
  buf[off]     = v & 255;
  buf[off + 1] = (v >> 8) & 255;
  buf[off + 2] = (v >> 16) & 255;
  buf[off + 3] = (v >> 24) & 255;
  return 0;
}

func b_st64le(off, v) {
  b_st32le(off, v);
  b_st32le(off + 4, v >> 32);
  return 0;
}

func b_ld16le(off) { return buf[off] | (buf[off + 1] << 8); }

func b_ld32le(off) {
  return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
}

func b_ld32s(off) {
  let v = b_ld32le(off);
  return (v >= 0x80000000) ? (v - 0x100000000) : v;
}

func b_ld64le(off) { return b_ld32le(off) | (b_ld32le(off + 4) << 32); }

func to_lower(c) { return (c >= 65 && c <= 90) ? (c + 32) : c; }

func b_eq_cd_ci(off, len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < len) {
    if (to_lower(buf[off + i]) != to_lower(cd[soff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func b_starts_cd_ci(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (to_lower(buf[off + i]) != to_lower(cd[soff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func b_ends_cd_ci(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let base = off + len - slen;
  let i = 0;
  while (i < slen) {
    if (to_lower(buf[base + i]) != to_lower(cd[soff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func b_put_u64(dst, v) {
  if (v == 0) { buf[dst] = 48; return dst + 1; }
  let p = dst;
  let n = v;
  let s = dst;
  while (n > 0) {
    buf[p] = 48 + (n % 10);
    n = n / 10;
    p += 1;
  }
  let l = s;
  let r = p - 1;
  while (l < r) {
    let t = buf[l];
    buf[l] = buf[r];
    buf[r] = t;
    l += 1;
    r -= 1;
  }
  return p;
}

func hex_val(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 65 && c <= 70) { return c - 55; }
  if (c >= 97 && c <= 102) { return c - 87; }
  return -1;
}

func get_errno() {
  let ep = c_errno();
  if (ep == 0) { return 0; }
  c_memcpy(@buf(P_OPT + 8, 4), ep, 4);
  return b_ld32s(P_OPT + 8);
}

// Read env var (name from cd[soff..soff+slen)) into buf[dst..dst+cap). Returns len or -1 if unset.
func read_env_cd(soff, slen, dst, cap) {
  b_put_cd(P_ENVNAME, soff, slen);
  buf[P_ENVNAME + slen] = 0;
  let p = c_getenv(@buf(P_ENVNAME, slen + 1));
  if (p == 0) { return -1; }
  let n = c_strlen(p);
  if (n < 0) { return -1; }
  if (n > cap) { return -2; }
  if (n > 0) { c_memcpy(@buf(dst, n), p, n); }
  return n;
}

func env_allows_loopback() {
  let n = read_env_cd(S_ENV_ALLOW_LB.off, S_ENV_ALLOW_LB.len, P_ENVVAL, 32);
  if (n < 0) {
    n = read_env_cd(S_ENV_ALLOW_LB_LG.off, S_ENV_ALLOW_LB_LG.len, P_ENVVAL, 32);
  }
  let ok = (n == 1 && buf[P_ENVVAL] == 49) ? 1 : 0;
  b_zero(P_ENVVAL, 32);
  return ok;
}

// Percent-decode buf[src..src+slen) into buf[dst..dst+dcap). Returns decoded len or -1 on error.
func pct_decode(src, slen, dst, dcap) {
  let i = 0;
  let o = 0;
  while (i < slen) {
    if (o >= dcap) { return -1; }
    let c = buf[src + i];
    if (c == 37) {
      if (i + 2 >= slen) { return -1; }
      let hi = hex_val(buf[src + i + 1]);
      let lo = hex_val(buf[src + i + 2]);
      if (hi < 0 || lo < 0) { return -1; }
      buf[dst + o] = (hi << 4) | lo;
      o += 1;
      i += 3;
    } else {
      buf[dst + o] = c;
      o += 1;
      i += 1;
    }
  }
  return o;
}

// Base64-encode buf[src..src+slen) into buf[dst..]. Returns encoded length.
func b64_encode(src, slen, dst) {
  let i = 0;
  let o = 0;
  while (i < slen) {
    let b0 = buf[src + i];
    let b1 = (i + 1 < slen) ? buf[src + i + 1] : 0;
    let b2 = (i + 2 < slen) ? buf[src + i + 2] : 0;
    let triple = (b0 << 16) | (b1 << 8) | b2;
    buf[dst + o]     = cd[S_B64.off + ((triple >> 18) & 63)];
    buf[dst + o + 1] = cd[S_B64.off + ((triple >> 12) & 63)];
    buf[dst + o + 2] = (i + 1 < slen) ? cd[S_B64.off + ((triple >> 6) & 63)] : 61;
    buf[dst + o + 3] = (i + 2 < slen) ? cd[S_B64.off + (triple & 63)] : 61;
    o += 4;
    i += 3;
  }
  return o;
}

// ---------------- SSRF Checks ----------------

func is_private_v4(a, b, c, d) {
  if (a == 0) { return 1; }                       // 0.0.0.0/8
  if (a == 10) { return 1; }                      // 10.0.0.0/8
  if (a == 100 && b >= 64 && b <= 127) { return 1; } // 100.64.0.0/10 CGNAT
  if (a == 127) { return 1; }                     // 127.0.0.0/8 loopback
  if (a == 169 && b == 254) { return 1; }         // 169.254.0.0/16 link-local / cloud metadata
  if (a == 172 && b >= 16 && b <= 31) { return 1; } // 172.16.0.0/12
  if (a == 192 && b == 168) { return 1; }         // 192.168.0.0/16
  if (a >= 224) { return 1; }                     // multicast & reserved
  return 0;
}

func is_private_v6_bytes(off) {
  // Check IPv4-mapped ::ffff:a.b.c.d (10 zero bytes + ff ff + 4 bytes)
  let z10 = 1;
  let k = 0;
  while (k < 10) {
    if (buf[off + k] != 0) { z10 = 0; }
    k += 1;
  }
  if (z10 == 1 && buf[off + 10] == 255 && buf[off + 11] == 255) {
    return is_private_v4(buf[off + 12], buf[off + 13], buf[off + 14], buf[off + 15]);
  }
  // Check :: (unspecified) and ::1 (loopback)
  let z15 = 1;
  k = 0;
  while (k < 15) {
    if (buf[off + k] != 0) { z15 = 0; }
    k += 1;
  }
  if (z15 == 1 && buf[off + 15] <= 1) { return 1; }
  let h0 = buf[off];
  let h1 = buf[off + 1];
  if ((h0 & 254) == 252) { return 1; }            // fc00::/7 ULA
  if (h0 == 254 && (h1 & 192) == 128) { return 1; } // fe80::/10 link-local
  if (h0 == 255) { return 1; }                    // ff00::/8 multicast
  return 0;
}

func sockaddr_is_private(fam) {
  if (fam == AF_INET) {
    return is_private_v4(buf[P_SA + 4], buf[P_SA + 5], buf[P_SA + 6], buf[P_SA + 7]);
  }
  if (fam == AF_INET6) {
    return is_private_v6_bytes(P_SA + 8);
  }
  return 1;
}

func st_ipbin_to_buf() {
  let w0 = st[200];
  let w1 = st[201];
  b_st64le(P_IPBIN, w0);
  b_st64le(P_IPBIN + 8, w1);
  return 0;
}

// Check if NUL-terminated host at buf[hoff..hoff+hlen) is a forbidden local/private literal or localhost name.
// Returns 1 if blocked by SSRF, 0 if allowed (or needs DNS check).
func host_literal_ssrf_blocked(hoff, hlen) {
  if (hlen <= 0) { return 1; }
  if (b_eq_cd_ci(hoff, hlen, S_LOCALHOST.off, S_LOCALHOST.len) == 1) { return 1; }
  if (b_ends_cd_ci(hoff, hlen, S_DOT_LOCALHOST.off, S_DOT_LOCALHOST.len) == 1) { return 1; }
  if (b_ends_cd_ci(hoff, hlen, S_DOT_LOCAL.off, S_DOT_LOCAL.len) == 1) { return 1; }
  if (b_ends_cd_ci(hoff, hlen, S_DOT_INTERNAL.off, S_DOT_INTERNAL.len) == 1) { return 1; }
  // Test IPv4 literal via inet_pton(AF_INET) into disjoint region st[200..201]
  st[200] = 0; st[201] = 0;
  let r4 = c_inetpton(AF_INET, @buf(hoff, hlen + 1), @st(200, 2));
  if (r4 == 1) {
    st_ipbin_to_buf();
    return is_private_v4(buf[P_IPBIN], buf[P_IPBIN + 1], buf[P_IPBIN + 2], buf[P_IPBIN + 3]);
  }
  // Test IPv6 literal via inet_pton(AF_INET6) into disjoint region st[200..201]
  st[200] = 0; st[201] = 0;
  let r6 = c_inetpton(AF_INET6, @buf(hoff, hlen + 1), @st(200, 2));
  if (r6 == 1) {
    st_ipbin_to_buf();
    return is_private_v6_bytes(P_IPBIN);
  }
  return 0;
}

// Check if host at buf[hoff..hoff+hlen) resolves locally to ANY private/loopback IP (used for DNS SSRF guard).
// Returns: 1 = blocked (resolved to private IP), 0 = safe or unresolvable (remote proxy DNS may handle it).
func host_dns_ssrf_blocked(hoff, hlen) {
  b_zero(P_HINTS, 48);
  b_st32le(P_HINTS + 8, SOCK_STREAM);
  b_st32le(P_HINTS + 12, IPPROTO_TCP);
  st[ST_AI_PTR] = 0;
  let rc = c_gai(@buf(hoff, hlen + 1), @buf(P_TPORT_S, st[ST_TPORT_SLEN] + 1), @buf(P_HINTS, 48), @st(ST_AI_PTR, 1));
  let ai = st[ST_AI_PTR];
  if (rc != 0 || ai == 0) {
    if (ai != 0) { c_freeai(ai); st[ST_AI_PTR] = 0; }
    return 0;
  }
  let cur = ai;
  let blocked = 0;
  let tries = 0;
  while (cur != 0 && tries < 16) {
    c_memcpy(@buf(P_AI, 48), cur, 48);
    let fam = b_ld32le(P_AI + 4);
    let alen = b_ld32le(P_AI + 16);
    let aptr = b_ld64le(P_AI + 24);
    let nx = b_ld64le(P_AI + 40);
    if ((fam == AF_INET || fam == AF_INET6) && alen > 0 && alen <= 128 && aptr != 0) {
      c_memcpy(@buf(P_SA, alen), aptr, alen);
      if (sockaddr_is_private(fam) == 1) {
        blocked = 1;
        break;
      }
    }
    cur = nx;
    tries += 1;
  }
  c_freeai(ai);
  st[ST_AI_PTR] = 0;
  return blocked;
}

// ---------------- URL Parsing ----------------

func is_bad_host_char(c) {
  if (c <= 32 || c >= 127) { return 1; }
  if (c == 47 || c == 63 || c == 35 || c == 64 || c == 92 || c == 91 || c == 93 || c == 37) { return 1; }
  return 0;
}

// Parse proxy URL in buf[P_PURL..P_PURL+ulen).
// Populates ST_SCHEME, P_PHOST/ST_PHOST_LEN, ST_PPORT, P_USER/ST_USER_LEN, P_PASS/ST_PASS_LEN, ST_HAS_CREDS.
// Returns 0 on success, PXY_ERR_BAD_URL on invalid URL.
func parse_proxy_url(ulen) {
  st[ST_SCHEME] = 0;
  st[ST_PHOST_LEN] = 0;
  st[ST_PPORT] = 0;
  st[ST_USER_LEN] = 0;
  st[ST_PASS_LEN] = 0;
  st[ST_HAS_CREDS] = 0;
  if (ulen <= 0) { return 0; }
  if (ulen > 1000) { return PXY_ERR_BAD_URL; }

  // Reject whitespace/control/non-ASCII chars in raw proxy URL
  let i = 0;
  while (i < ulen) {
    let c = buf[P_PURL + i];
    if (c <= 32 || c >= 127) { return PXY_ERR_BAD_URL; }
    i += 1;
  }

  let pfx = 0;
  let def_port = 0;
  if (b_starts_cd_ci(P_PURL, ulen, S_SCH_HTTP.off, S_SCH_HTTP.len) == 1) {
    st[ST_SCHEME] = 1;
    pfx = 7;
    def_port = 8080;
  } else if (b_starts_cd_ci(P_PURL, ulen, S_SCH_SOCKS5.off, S_SCH_SOCKS5.len) == 1) {
    st[ST_SCHEME] = 2;
    pfx = 9;
    def_port = 1080;
  } else if (b_starts_cd_ci(P_PURL, ulen, S_SCH_SOCKS5H.off, S_SCH_SOCKS5H.len) == 1) {
    st[ST_SCHEME] = 3;
    pfx = 10;
    def_port = 1080;
  } else {
    return PXY_ERR_BAD_URL;
  }

  // Authority ends at '/', '?', '#' or end of string
  let auth_end = pfx;
  while (auth_end < ulen) {
    let c = buf[P_PURL + auth_end];
    if (c == 47 || c == 63 || c == 35) { break; }
    auth_end += 1;
  }
  if (auth_end <= pfx) { return PXY_ERR_BAD_URL; }

  // Find last '@' inside authority (userinfo@hostport)
  let at_pos = -1;
  i = pfx;
  while (i < auth_end) {
    if (buf[P_PURL + i] == 64) { at_pos = i; }
    i += 1;
  }

  let hp_start = pfx;
  if (at_pos >= pfx) {
    st[ST_HAS_CREDS] = 1;
    hp_start = at_pos + 1;
    // Split userinfo at first ':'
    let col = -1;
    i = pfx;
    while (i < at_pos) {
      if (buf[P_PURL + i] == 58) { col = i; break; }
      i += 1;
    }
    if (col >= pfx) {
      let ul = pct_decode(P_PURL + pfx, col - pfx, P_USER, 500);
      let pl = pct_decode(P_PURL + col + 1, at_pos - (col + 1), P_PASS, 500);
      if (ul < 0 || pl < 0) { return PXY_ERR_BAD_URL; }
      i = 0;
      while (i < ul) {
        let cu = buf[P_USER + i];
        if (cu <= 32 || cu >= 127) { return PXY_ERR_BAD_URL; }
        i += 1;
      }
      i = 0;
      while (i < pl) {
        let cp = buf[P_PASS + i];
        if (cp <= 32 || cp >= 127) { return PXY_ERR_BAD_URL; }
        i += 1;
      }
      st[ST_USER_LEN] = ul;
      st[ST_PASS_LEN] = pl;
    } else {
      let ul = pct_decode(P_PURL + pfx, at_pos - pfx, P_USER, 500);
      if (ul < 0) { return PXY_ERR_BAD_URL; }
      i = 0;
      while (i < ul) {
        let cu = buf[P_USER + i];
        if (cu <= 32 || cu >= 127) { return PXY_ERR_BAD_URL; }
        i += 1;
      }
      st[ST_USER_LEN] = ul;
      st[ST_PASS_LEN] = 0;
    }
  }

  if (hp_start >= auth_end) { return PXY_ERR_BAD_URL; }

  // Parse host[:port] (IPv6 bracketed [addr]:port or host:port)
  let h_start = hp_start;
  let h_end = auth_end;
  let port = def_port;
  if (buf[P_PURL + hp_start] == 91) {
    // Bracketed IPv6
    let rb = -1;
    i = hp_start + 1;
    while (i < auth_end) {
      if (buf[P_PURL + i] == 93) { rb = i; break; }
      i += 1;
    }
    if (rb <= hp_start + 1) { return PXY_ERR_BAD_URL; }
    h_start = hp_start + 1;
    h_end = rb;
    if (rb + 1 < auth_end) {
      if (buf[P_PURL + rb + 1] != 58 || rb + 2 >= auth_end) { return PXY_ERR_BAD_URL; }
      let pv = 0;
      i = rb + 2;
      while (i < auth_end) {
        let d = buf[P_PURL + i];
        if (d < 48 || d > 57) { return PXY_ERR_BAD_URL; }
        pv = pv * 10 + (d - 48);
        if (pv > 65535) { return PXY_ERR_BAD_URL; }
        i += 1;
      }
      if (pv < 1) { return PXY_ERR_BAD_URL; }
      port = pv;
    }
  } else {
    // Non-bracketed host[:port]
    let col = -1;
    i = hp_start;
    while (i < auth_end) {
      if (buf[P_PURL + i] == 58) { col = i; break; }
      i += 1;
    }
    if (col >= hp_start) {
      h_end = col;
      if (col + 1 >= auth_end) { return PXY_ERR_BAD_URL; }
      let pv = 0;
      i = col + 1;
      while (i < auth_end) {
        let d = buf[P_PURL + i];
        if (d < 48 || d > 57) { return PXY_ERR_BAD_URL; }
        pv = pv * 10 + (d - 48);
        if (pv > 65535) { return PXY_ERR_BAD_URL; }
        i += 1;
      }
      if (pv < 1) { return PXY_ERR_BAD_URL; }
      port = pv;
    }
  }

  let hlen = h_end - h_start;
  if (hlen <= 0 || hlen > 512) { return PXY_ERR_BAD_URL; }
  let ph_has_colon = 0;
  i = 0;
  while (i < hlen) {
    let ch = buf[P_PURL + h_start + i];
    if (is_bad_host_char(ch) == 1) { return PXY_ERR_BAD_URL; }
    if (ch == 58) { ph_has_colon = 1; }
    i += 1;
  }
  b_cpy(P_PHOST, P_PURL + h_start, hlen);
  buf[P_PHOST + hlen] = 0;
  if (ph_has_colon == 1) {
    st[200] = 0; st[201] = 0;
    if (c_inetpton(AF_INET6, @buf(P_PHOST, hlen + 1), @st(200, 2)) != 1) {
      b_zero(P_PHOST, hlen + 1);
      return PXY_ERR_BAD_URL;
    }
  }
  st[ST_PHOST_LEN] = hlen;
  st[ST_PPORT] = port;
  let pe = b_put_u64(P_PPORT_S, port);
  buf[pe] = 0;
  st[ST_PPORT_SLEN] = pe - P_PPORT_S;
  return 0;
}

// ---------------- Socket I/O with Poll Timeout ----------------

func poll_fd(fd, events, timeout_ms) {
  if (timeout_ms < 1) { timeout_ms = 1; }
  b_st32le(P_POLL, fd);
  buf[P_POLL + 4] = events & 255;
  buf[P_POLL + 5] = (events >> 8) & 255;
  buf[P_POLL + 6] = 0;
  buf[P_POLL + 7] = 0;
  let r = c_poll(@buf(P_POLL, 8), 1, timeout_ms);
  if (r < 0) { return -1; }
  if (r == 0) { return 0; }
  return b_ld16le(P_POLL + 6);
}

func send_all(fd, off, len, deadline_ms) {
  let sent = 0;
  while (sent < len) {
    let rem_ms = deadline_ms - now_ms();
    if (rem_ms <= 0) { return PXY_ERR_TIMEOUT; }
    let w = c_send(fd, @buf(off + sent, len - sent), len - sent, MSG_NOSIGNAL);
    if (w > 0) {
      sent += w;
    } else {
      let er = get_errno();
      if (er == EINTR) { continue; }
      if (er == EAGAIN) {
        let pr = poll_fd(fd, POLLOUT, rem_ms);
        if (pr == 0) { return PXY_ERR_TIMEOUT; }
        if (pr < 0 || (pr & 56) != 0) { return PXY_ERR_HANDSHAKE; }
        continue;
      }
      return PXY_ERR_HANDSHAKE;
    }
  }
  return 0;
}

func recv_exact(fd, off, len, deadline_ms) {
  let got = 0;
  while (got < len) {
    let rem_ms = deadline_ms - now_ms();
    if (rem_ms <= 0) { return PXY_ERR_TIMEOUT; }
    let pr = poll_fd(fd, POLLIN, rem_ms);
    if (pr == 0) { return PXY_ERR_TIMEOUT; }
    if (pr < 0) {
      if (get_errno() == EINTR) { continue; }
      return PXY_ERR_HANDSHAKE;
    }
    let r = c_recv(fd, @buf(off + got, len - got), len - got, 0);
    if (r > 0) {
      got += r;
    } else if (r == 0) {
      return PXY_ERR_HANDSHAKE;
    } else {
      let er = get_errno();
      if (er == EINTR || er == EAGAIN) { continue; }
      return PXY_ERR_HANDSHAKE;
    }
  }
  return 0;
}

// Connect TCP to host at buf[hoff..hoff+hlen) (NUL-terminated) and port string at buf[poff..] (NUL-terminated).
// Enforces SSRF check on every resolved IP unless allow_lb == 1.
// Returns connected blocking fd (>=0, with SO_RCVTIMEO/SO_SNDTIMEO set) or negative PXY_ERR_*.
func tcp_connect_host(hoff, hlen, poff, allow_lb) {
  let deadline_ms = st[ST_DEADLINE];
  if (allow_lb == 0 && host_literal_ssrf_blocked(hoff, hlen) == 1) {
    return PXY_ERR_SSRF;
  }
  b_zero(P_HINTS, 48);
  b_st32le(P_HINTS + 8, SOCK_STREAM);
  b_st32le(P_HINTS + 12, IPPROTO_TCP);
  st[ST_AI_PTR] = 0;
  let plen = 0;
  while (plen < 15 && buf[poff + plen] != 0) { plen += 1; }
  let rc = c_gai(@buf(hoff, hlen + 1), @buf(poff, plen + 1), @buf(P_HINTS, 48), @st(ST_AI_PTR, 1));
  let ai = st[ST_AI_PTR];
  if (rc != 0 || ai == 0) {
    if (ai != 0) { c_freeai(ai); st[ST_AI_PTR] = 0; }
    return PXY_ERR_DNS;
  }

  let cur = ai;
  let fd = -1;
  let ssrf_hit = 0;
  let timed_out = 0;
  let tried_any = 0;
  let tries = 0;

  while (cur != 0 && tries < 8 && fd < 0) {
    c_memcpy(@buf(P_AI, 48), cur, 48);
    let fam = b_ld32le(P_AI + 4);
    let stype = b_ld32le(P_AI + 8);
    let proto = b_ld32le(P_AI + 12);
    let alen = b_ld32le(P_AI + 16);
    let aptr = b_ld64le(P_AI + 24);
    let nx = b_ld64le(P_AI + 40);

    if ((fam == AF_INET || fam == AF_INET6) && alen > 0 && alen <= 128 && aptr != 0) {
      c_memcpy(@buf(P_SA, alen), aptr, alen);
      if (allow_lb == 0 && sockaddr_is_private(fam) == 1) {
        ssrf_hit = 1;
      } else {
        tried_any = 1;
        let rem_ms = deadline_ms - now_ms();
        if (rem_ms <= 0) {
          timed_out = 1;
          break;
        }
        let sfd = c_socket(fam, stype | SOCK_CLOEXEC, proto);
        if (sfd >= 0) {
          // Set non-blocking for timed connect
          let fl = c_fcntl(sfd, F_GETFL, 0);
          if (fl >= 0) { c_fcntl(sfd, F_SETFL, fl | O_NONBLOCK); }
          let cr = c_connect(sfd, @buf(P_SA, alen), alen);
          let ok = 0;
          if (cr == 0) {
            ok = 1;
          } else {
            let er = get_errno();
            if (er == EINPROGRESS) {
              let pr = poll_fd(sfd, POLLOUT, rem_ms);
              if (pr == 0) {
                timed_out = 1;
              } else if (pr > 0 && (pr & 56) == 0) {
                b_st32le(P_OPT, 0);
                st[204] = 4;
                let gr = c_getsock(sfd, SOL_SOCKET, SO_ERROR, @buf(P_OPT, 4), @st(204, 1));
                if (gr == 0 && b_ld32le(P_OPT) == 0) { ok = 1; }
              }
            }
          }
          if (ok == 1) {
            // Restore blocking mode & apply SO_RCVTIMEO / SO_SNDTIMEO
            if (fl >= 0) { c_fcntl(sfd, F_SETFL, fl); }
            let tms = st[ST_TIMEOUT_MS];
            if (tms < 1000) { tms = 10000; }
            b_st64le(P_TV, tms / 1000);
            b_st64le(P_TV + 8, (tms % 1000) * 1000);
            c_setsock(sfd, SOL_SOCKET, SO_RCVTIMEO, @buf(P_TV, 16), 16);
            c_setsock(sfd, SOL_SOCKET, SO_SNDTIMEO, @buf(P_TV, 16), 16);
            fd = sfd;
          } else {
            c_close(sfd);
          }
        }
      }
    }
    cur = nx;
    tries += 1;
  }

  c_freeai(ai);
  st[ST_AI_PTR] = 0;
  if (fd >= 0) { return fd; }
  if (ssrf_hit == 1 && tried_any == 0) { return PXY_ERR_SSRF; }
  if (timed_out == 1) { return PXY_ERR_TIMEOUT; }
  return PXY_ERR_CONNECT;
}

// ---------------- HTTP CONNECT Handshake ----------------

func handshake_http_connect(fd, deadline_ms) {
  let thlen = st[ST_THOST_LEN];
  let tport = st[ST_TPORT];
  let is_v6 = 0;
  let i = 0;
  while (i < thlen) {
    if (buf[P_THOST + i] == 58) { is_v6 = 1; break; }
    i += 1;
  }

  let p = P_IO;
  p = b_put_cd(p, S_CONNECT.off, S_CONNECT.len);
  if (is_v6 == 1) { buf[p] = 91; p += 1; }
  p = b_cpy(p, P_THOST, thlen);
  if (is_v6 == 1) { buf[p] = 93; p += 1; }
  buf[p] = 58; p += 1;
  p = b_put_u64(p, tport);
  p = b_put_cd(p, S_HTTP11_HOST.off, S_HTTP11_HOST.len);
  if (is_v6 == 1) { buf[p] = 91; p += 1; }
  p = b_cpy(p, P_THOST, thlen);
  if (is_v6 == 1) { buf[p] = 93; p += 1; }
  buf[p] = 58; p += 1;
  p = b_put_u64(p, tport);

  if (st[ST_HAS_CREDS] == 1) {
    let ul = st[ST_USER_LEN];
    let pl = st[ST_PASS_LEN];
    let cp = P_B64_IN;
    cp = b_cpy(cp, P_USER, ul);
    buf[cp] = 58; cp += 1;
    cp = b_cpy(cp, P_PASS, pl);
    let b64_len = b64_encode(P_B64_IN, cp - P_B64_IN, P_B64_OUT);
    p = b_put_cd(p, S_PROXY_AUTH.off, S_PROXY_AUTH.len);
    p = b_cpy(p, P_B64_OUT, b64_len);
  }
  p = b_put_cd(p, S_CRLFCRLF.off, S_CRLFCRLF.len);

  let sr = send_all(fd, P_IO, p - P_IO, deadline_ms);
  // Immediately wipe request buffer containing Proxy-Authorization
  b_zero(P_IO, p - P_IO);
  b_zero(P_B64_IN, 2048);
  if (sr < 0) { return sr; }

  // Read HTTP response headers cleanly using MSG_PEEK so we NEVER consume tunneled payload bytes!
  let total = 0;
  let hdr_end = -1;
  while (hdr_end < 0) {
    if (total >= 4096) { return PXY_ERR_HANDSHAKE; }
    let rem_ms = deadline_ms - now_ms();
    if (rem_ms <= 0) { return PXY_ERR_TIMEOUT; }
    let pr = poll_fd(fd, POLLIN, rem_ms);
    if (pr == 0) { return PXY_ERR_TIMEOUT; }
    if (pr < 0) {
      if (get_errno() == EINTR) { continue; }
      return PXY_ERR_HANDSHAKE;
    }
    let pk = c_recv(fd, @buf(P_IO + total, 4096 - total), 4096 - total, MSG_PEEK);
    if (pk <= 0) {
      if (pk < 0 && (get_errno() == EINTR || get_errno() == EAGAIN)) { continue; }
      return PXY_ERR_HANDSHAKE;
    }
    let scan_end = total + pk;
    let s = (total >= 3) ? (total - 3) : 0;
    while (s + 3 < scan_end) {
      if (buf[P_IO + s] == 13 && buf[P_IO + s + 1] == 10 && buf[P_IO + s + 2] == 13 && buf[P_IO + s + 3] == 10) {
        hdr_end = s + 4;
        break;
      }
      s += 1;
    }
    let to_consume = (hdr_end >= 0) ? (hdr_end - total) : pk;
    let rr = recv_exact(fd, P_IO + total, to_consume, deadline_ms);
    if (rr < 0) { return rr; }
    total += to_consume;
  }

  // Parse status line: "HTTP/1.x NNN"
  if (total < 12) { return PXY_ERR_HANDSHAKE; }
  if (b_starts_cd_ci(P_IO, total, S_HTTP_PFX.off, S_HTTP_PFX.len) == 0) {
    return PXY_ERR_HANDSHAKE;
  }
  let sp = 0;
  while (sp < total && buf[P_IO + sp] != 32 && buf[P_IO + sp] != 13) { sp += 1; }
  while (sp < total && buf[P_IO + sp] == 32) { sp += 1; }
  if (sp + 3 > total) { return PXY_ERR_HANDSHAKE; }
  let d0 = buf[P_IO + sp] - 48;
  let d1 = buf[P_IO + sp + 1] - 48;
  let d2 = buf[P_IO + sp + 2] - 48;
  if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9) {
    return PXY_ERR_HANDSHAKE;
  }
  let code = d0 * 100 + d1 * 10 + d2;
  if (code == 200) { return 0; }
  if (code == 407) { return PXY_ERR_AUTH; }
  return PXY_ERR_HANDSHAKE;
}

// ---------------- SOCKS5 / SOCKS5H Handshake (RFC 1928 + RFC 1929) ----------------

func handshake_socks5(fd, deadline_ms) {
  let has_creds = st[ST_HAS_CREDS];
  // 1. Greeting
  buf[P_IO] = 5;
  let glen = 3;
  if (has_creds == 1) {
    buf[P_IO + 1] = 2;
    buf[P_IO + 2] = 0;
    buf[P_IO + 3] = 2;
    glen = 4;
  } else {
    buf[P_IO + 1] = 1;
    buf[P_IO + 2] = 0;
    glen = 3;
  }
  let r = send_all(fd, P_IO, glen, deadline_ms);
  if (r < 0) { return r; }
  r = recv_exact(fd, P_IO, 2, deadline_ms);
  if (r < 0) { return r; }
  let ver = buf[P_IO];
  let method = buf[P_IO + 1];
  if (ver != 5) { return PXY_ERR_HANDSHAKE; }
  if (method == 255) { return PXY_ERR_AUTH; }

  // 2. Optional RFC 1929 username/password sub-negotiation
  if (method == 2) {
    let ul = st[ST_USER_LEN];
    let pl = st[ST_PASS_LEN];
    if (has_creds == 0 || ul > 255 || pl > 255) { return PXY_ERR_AUTH; }
    let p = P_IO;
    buf[p] = 1; p += 1;
    buf[p] = ul & 255; p += 1;
    p = b_cpy(p, P_USER, ul);
    buf[p] = pl & 255; p += 1;
    p = b_cpy(p, P_PASS, pl);
    let alen = p - P_IO;
    r = send_all(fd, P_IO, alen, deadline_ms);
    b_zero(P_IO, alen);
    if (r < 0) { return r; }
    r = recv_exact(fd, P_IO, 2, deadline_ms);
    if (r < 0) { return r; }
    if (buf[P_IO] != 1 || buf[P_IO + 1] != 0) { return PXY_ERR_AUTH; }
  } else if (method != 0) {
    return PXY_ERR_HANDSHAKE;
  }

  // 3. CONNECT request: [0x05, 0x01, 0x00, ATYP, DST.ADDR, DST.PORT(BE)]
  let thlen = st[ST_THOST_LEN];
  let tport = st[ST_TPORT];
  let p = P_IO;
  buf[p] = 5; p += 1;
  buf[p] = 1; p += 1;
  buf[p] = 0; p += 1;

  st[200] = 0; st[201] = 0;
  if (c_inetpton(AF_INET, @buf(P_THOST, thlen + 1), @st(200, 2)) == 1) {
    st_ipbin_to_buf();
    buf[p] = 1; p += 1;
    p = b_cpy(p, P_IPBIN, 4);
  } else if (c_inetpton(AF_INET6, @buf(P_THOST, thlen + 1), @st(200, 2)) == 1) {
    st_ipbin_to_buf();
    buf[p] = 4; p += 1;
    p = b_cpy(p, P_IPBIN, 16);
  } else {
    if (thlen > 255) { return PXY_ERR_BAD_URL; }
    buf[p] = 3; p += 1;
    buf[p] = thlen & 255; p += 1;
    p = b_cpy(p, P_THOST, thlen);
  }
  buf[p] = (tport >> 8) & 255; p += 1;
  buf[p] = tport & 255; p += 1;

  r = send_all(fd, P_IO, p - P_IO, deadline_ms);
  if (r < 0) { return r; }

  // 4. CONNECT reply header [VER, REP, RSV, ATYP]
  r = recv_exact(fd, P_IO, 4, deadline_ms);
  if (r < 0) { return r; }
  if (buf[P_IO] != 5) { return PXY_ERR_HANDSHAKE; }
  let rep = buf[P_IO + 1];
  let atyp = buf[P_IO + 3];
  if (rep != 0) { return PXY_ERR_HANDSHAKE; }

  // Drain BND.ADDR + BND.PORT cleanly
  if (atyp == 1) {
    r = recv_exact(fd, P_IO, 6, deadline_ms);
    if (r < 0) { return r; }
  } else if (atyp == 4) {
    r = recv_exact(fd, P_IO, 18, deadline_ms);
    if (r < 0) { return r; }
  } else if (atyp == 3) {
    r = recv_exact(fd, P_IO, 1, deadline_ms);
    if (r < 0) { return r; }
    let dlen = buf[P_IO];
    r = recv_exact(fd, P_IO, dlen + 2, deadline_ms);
    if (r < 0) { return r; }
  } else {
    return PXY_ERR_HANDSHAKE;
  }
  return 0;
}

// ---------------- Core Dial Driver ----------------

func dial_core(allow_loopback) {
  let eff_lb = (allow_loopback != 0 || env_allows_loopback() == 1) ? 1 : 0;
  let thlen = st[ST_THOST_LEN];
  let tport = st[ST_TPORT];
  if (thlen <= 0 || tport < 1 || tport > 65535) {
    st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
    zero_secrets();
    return PXY_ERR_BAD_URL;
  }

  let tms = st[ST_TIMEOUT_MS];
  if (tms < 1000) { tms = 10000; }
  let deadline_ms = now_ms() + tms;
  st[ST_DEADLINE] = deadline_ms;

  let purl_len = st[ST_PURL_LEN];
  if (purl_len == 0) {
    // Direct TCP connect
    let fd = tcp_connect_host(P_THOST, thlen, P_TPORT_S, eff_lb);
    zero_secrets();
    if (fd < 0) {
      st[ST_LAST_ERR] = fd;
      return fd;
    }
    st[ST_LAST_ERR] = PXY_OK;
    return fd;
  }

  // Parse proxy URL
  let pr = parse_proxy_url(purl_len);
  if (pr < 0) {
    st[ST_LAST_ERR] = pr;
    zero_secrets();
    return pr;
  }

  // SSRF check on target host before opening proxy tunnel (unless allow_loopback)
  if (eff_lb == 0) {
    if (host_literal_ssrf_blocked(P_THOST, thlen) == 1) {
      st[ST_LAST_ERR] = PXY_ERR_SSRF;
      zero_secrets();
      return PXY_ERR_SSRF;
    }
    if (host_dns_ssrf_blocked(P_THOST, thlen) == 1) {
      st[ST_LAST_ERR] = PXY_ERR_SSRF;
      zero_secrets();
      return PXY_ERR_SSRF;
    }
  }

  // TCP connect to proxy server (with SSRF check on proxy host & resolved IPs)
  let fd = tcp_connect_host(P_PHOST, st[ST_PHOST_LEN], P_PPORT_S, eff_lb);
  if (fd < 0) {
    st[ST_LAST_ERR] = fd;
    zero_secrets();
    return fd;
  }

  let hr = PXY_ERR_BAD_URL;
  let sch = st[ST_SCHEME];
  if (sch == 1) {
    hr = handshake_http_connect(fd, deadline_ms);
  } else if (sch == 2 || sch == 3) {
    hr = handshake_socks5(fd, deadline_ms);
  }

  // Always zeroize secrets right after handshake regardless of outcome!
  zero_secrets();

  if (hr < 0) {
    c_close(fd);
    st[ST_LAST_ERR] = hr;
    return hr;
  }
  st[ST_LAST_ERR] = PXY_OK;
  return fd;
}

// ---------------- Exported Public API ----------------

export func init() {
  if (region_len(buf) < BUF_TOTAL) { region_new(buf, BUF_TOTAL); }
  if (region_len(st) < 256) { region_new(st, 256); }
  if (st[ST_INIT] == 0) {
    st[ST_INIT] = 1;
    st[ST_TIMEOUT_MS] = 10000;
    st[ST_THOST_LEN] = 0;
    st[ST_TPORT] = 0;
    st[ST_PURL_LEN] = 0;
    st[ST_LAST_ERR] = 0;
  }
  return 0;
}

export func zero_secrets() {
  b_zero(0, 4096);
  b_zero(P_PURL, 1024);
  b_zero(P_USER, 512);
  b_zero(P_PASS, 512);
  b_zero(P_B64_IN, 2048);
  b_zero(P_ENVVAL, 1024);
  b_zero(P_IO, 8192);
  st[ST_PURL_LEN] = 0;
  st[ST_USER_LEN] = 0;
  st[ST_PASS_LEN] = 0;
  st[ST_HAS_CREDS] = 0;
  return 0;
}

export func has_env_proxy() {
  init();
  let n = read_env_cd(S_ENV_PROXY.off, S_ENV_PROXY.len, P_ENVVAL, 1000);
  if (n <= 0) {
    n = read_env_cd(S_ENV_PROXY_LEG.off, S_ENV_PROXY_LEG.len, P_ENVVAL, 1000);
  }
  b_zero(P_ENVVAL, 1024);
  return (n > 0) ? 1 : 0;
}

export func set_target(off, len, port) {
  init();
  if (off < 0 || len <= 0 || len > 512 || off + len > 4096 || port < 1 || port > 65535) {
    st[ST_THOST_LEN] = 0;
    st[ST_TPORT] = 0;
    st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
    return PXY_ERR_BAD_URL;
  }
  // Strip optional brackets around IPv6 target literal
  let s = off;
  let n = len;
  if (n >= 2 && buf[s] == 91 && buf[s + n - 1] == 93) {
    s += 1;
    n -= 2;
  }
  if (n <= 0) {
    st[ST_THOST_LEN] = 0;
    st[ST_TPORT] = 0;
    st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
    return PXY_ERR_BAD_URL;
  }
  // B1 CRLF/HTTP Request Smuggling guard: reject control/whitespace/non-ASCII/URI-delimiter bytes
  let has_colon = 0;
  let i = 0;
  while (i < n) {
    let c = buf[s + i];
    if (is_bad_host_char(c) == 1) {
      st[ST_THOST_LEN] = 0;
      st[ST_TPORT] = 0;
      st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
      return PXY_ERR_BAD_URL;
    }
    if (c == 58) { has_colon = 1; }
    i += 1;
  }
  b_cpy(P_THOST, s, n);
  buf[P_THOST + n] = 0;
  if (has_colon == 1) {
    // Only valid IPv6 literals may contain ':' (rejects "example.com:443" etc.)
    st[200] = 0; st[201] = 0;
    if (c_inetpton(AF_INET6, @buf(P_THOST, n + 1), @st(200, 2)) != 1) {
      b_zero(P_THOST, n + 1);
      st[ST_THOST_LEN] = 0;
      st[ST_TPORT] = 0;
      st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
      return PXY_ERR_BAD_URL;
    }
  }
  st[ST_THOST_LEN] = n;
  st[ST_TPORT] = port;
  let pe = b_put_u64(P_TPORT_S, port);
  buf[pe] = 0;
  st[ST_TPORT_SLEN] = pe - P_TPORT_S;
  return 0;
}

export func set_proxy(off, len) {
  init();
  b_zero(P_PURL, 1024);
  if (len == 0) {
    st[ST_PURL_LEN] = 0;
    return 0;
  }
  if (off < 0 || len < 0 || len > 1000 || off + len > 4096) {
    st[ST_PURL_LEN] = 0;
    st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
    return PXY_ERR_BAD_URL;
  }
  b_cpy(P_PURL, off, len);
  buf[P_PURL + len] = 0;
  st[ST_PURL_LEN] = len;
  return 0;
}

export func dial_explicit(allow_loopback) {
  init();
  return dial_core(allow_loopback);
}

export func dial_env(allow_loopback) {
  init();
  b_zero(P_PURL, 1024);
  st[ST_PURL_LEN] = 0;
  let n = read_env_cd(S_ENV_PROXY.off, S_ENV_PROXY.len, P_PURL, 1000);
  if (n <= 0) {
    n = read_env_cd(S_ENV_PROXY_LEG.off, S_ENV_PROXY_LEG.len, P_PURL, 1000);
  }
  if (n == -2) {
    st[ST_LAST_ERR] = PXY_ERR_BAD_URL;
    zero_secrets();
    return PXY_ERR_BAD_URL;
  }
  if (n > 0) {
    buf[P_PURL + n] = 0;
    st[ST_PURL_LEN] = n;
  }
  return dial_core(allow_loopback);
}

export func last_err_code() {
  init();
  return st[ST_LAST_ERR];
}
