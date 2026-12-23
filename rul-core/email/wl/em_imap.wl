module em_imap;
cap NET|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: Pure-Rul IMAP4rev1 Client over stdlib/tls.rul (TLS 993, STARTTLS 143, plain loopback).
// Supports SSL_VERIFY_PEER + SNI + RSALE_EMAIL_CA_FILE, LOGIN (+ XOAUTH2 scaffold), SELECT, UID SEARCH,
// UID FETCH (exact RFC 3501 literal {N} streaming into em.io), IDLE non-blocking multi-socket, and LOGOUT.
// Slots 0..14: persistent multi-account sync/IDLE connections; Slot 15: transient email.testConnection probe.

region mem "em.mem" 0 u8 33554432 import;
region io "em.io" 1 u8 50331648 import;
region aux "em.aux" 2 u8 65536 import;
region st "em.st" 3 i64 8192 import;
region tls_slots "tls.slots" 4 i64 256 import;
region tls_cipher "tls.cipher" 5 u8 1048576 import;
region tls_plain "tls.plain" 6 u8 1048576 import;
region tls_str "tls.str" 7 u8 8192 import;
region b64_in "base64.in" 8 u8 67108864 import;
region b64_out "base64.out" 9 u8 67108864 import;
region pxy_buf "pxy.buf" 10 u8 32768 import;
region pxy_st "pxy.st" 11 i64 256 import;

import tls::init(0) @tls_slots,tls_cipher,tls_plain,tls_str;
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
import base64::encode(3) @b64_in,b64_out;
import pxy::init(0) @pxy_buf,pxy_st;
import pxy::set_target(3) @pxy_buf,pxy_st;
import pxy::set_proxy(2) @pxy_buf,pxy_st;
import pxy::dial_explicit(1) @pxy_buf,pxy_st;
import pxy::last_err_code(0) @pxy_buf,pxy_st;
import pxy::zero_secrets(0) @pxy_buf,pxy_st;

ffi c_gai "libc.so.6" "getaddrinfo" (nul, nul, ro, mut) -> i32;
ffi c_freeai "libc.so.6" "freeaddrinfo" (i) -> void;
ffi c_socket "libc.so.6" "socket" (i, i, i) -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i) -> i32;
ffi c_connect "libc.so.6" "connect" (i, ro, i) -> i32;
ffi c_poll "libc.so.6" "poll" (mut, i, i) -> i32;
ffi c_send "libc.so.6" "send" (i, ro, i, i) -> i64;
ffi c_recv "libc.so.6" "recv" (i, mut, i, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;

data K_CAP str " CAPABILITY\r\n";
data K_STARTTLS str " STARTTLS\r\n";
data K_LOGIN str " LOGIN \"";
data K_QSPQ str "\" \"";
data K_QCRLF str "\"\r\n";
data K_XOAUTH2 str " AUTHENTICATE XOAUTH2 ";
data K_SELECT str " SELECT \"";
data K_UID_SEARCH_ALL str " UID SEARCH ALL\r\n";
data K_UID_SEARCH_RNG str " UID SEARCH UID ";
data K_COLON_STAR str ":*\r\n";
data K_UID_FETCH1 str " UID FETCH ";
data K_UID_FETCH2 str " (UID FLAGS BODY.PEEK[])\r\n";
data K_IDLE str " IDLE\r\n";
data K_DONE str "DONE\r\n";
data K_LOGOUT str " LOGOUT\r\n";
data K_CRLF str "\r\n";
data K_OK str "OK";
data K_NO str "NO";
data K_BAD str "BAD";
data K_EXISTS str "EXISTS";
data K_UIDVAL str "UIDVALIDITY ";
data K_SEARCH str "* SEARCH";
data K_CAP_IDLE str "IDLE";
data K_PXY_SOCKS5 str "socks5://";
data K_PXY_SOCKS5H str "socks5h://";
data K_PXY_HTTP str "http://";
data K_PXY_HTTPS str "https://";
data K_HTTP_CONN1 str "CONNECT ";
data K_HTTP_CONN2 str " HTTP/1.1\r\nHost: ";
data K_HTTP_PAUTH str "\r\nProxy-Authorization: Basic ";
data K_HTTP_END str "\r\n\r\n";
data K_HTTP_200 str " 200";
data K_XO_USER str "user=";
data K_XO_AUTH str "\x01auth=Bearer ";
data K_XO_END str "\x01\x01";

include "em_layout.wl";

// Aux layout inside AUX_NET (0x0400..0x0C00):
const AN_HINTS = 0x0400;   // 64 B addrinfo hints (ro in mem? wait: c_gai takes ro hints + mut res!)
const AN_RES = 0x0480;     // 8 B addrinfo* out
const AN_CUR = 0x0490;     // 64 B copied addrinfo struct
const AN_SADDR = 0x04E0;   // 128 B sockaddr
const AN_PFD = 0x0580;     // 16 B pollfd
const AN_PORT = 0x05A0;    // 16 B port NUL str
const AN_TV = 0x05C0;      // 16 B timeval
// Mem scratch for c_gai nul host + ro hints (disjoint from aux[AN_RES]!)
const MN_HOST = 0x006000;  // M_TMP1: host NUL str
const MN_PORT = 0x006200;  // port NUL str
const MN_HINTS = 0x006220; // 48 B addrinfo hints
const MN_SADDR = 0x006260; // 128 B sockaddr
const MN_TV = 0x006300;    // 16 B timeval

const IMAP_ERR_DNS = -1;
const IMAP_ERR_CONNECT = -2;
const IMAP_ERR_TLS = -3;
const IMAP_ERR_IO = -4;
const IMAP_ERR_TIMEOUT = -5;
const IMAP_ERR_PROTO = -6;
const IMAP_ERR_AUTH = -7;
const IMAP_ERR_SELECT = -8;
const IMAP_ERR_OVERFLOW = -9;

// IMAP UID list stored in em.mem[M_UID_LIST..] (up to IMAP_UID_MAX = 8192 newest UIDs, 64 KiB)
// Transient host span for slot_connect passed via st[ST_IMAP_HOST_SP]
const ST_IMAP_HOST_SP = 40;
// Last tag stored at mem[M_TMP3..M_TMP3+16), length in st[ST_IMAP_TAG_LEN]
const ST_IMAP_TAG_LEN = 41;
// Optional transient proxy span for slot_connect passed via st[ST_IMAP_PROXY_SP] (0 = direct)
const ST_IMAP_PROXY_SP = 42;

func slot_base(s) { return IMAP_SLOT_BASE + s * IMAP_SLOT_STRIDE; }
func slot_rx_base(s) { return IO_IMAP_SLOT_BASE + s * IO_IMAP_SLOT_SZ; }

export func init() {
  tls::init();
  let s = 0;
  while (s < IMAP_MAX_SLOTS) {
    let b = slot_base(s);
    let j = 0;
    while (j < IMAP_SLOT_STRIDE) { st[b + j] = 0; j += 1; }
    st[b + 2] = -1;
    st[b + 3] = -1;
    st[b + 4] = -1;
    s += 1;
  }
  st[ST_IMAP_TAG] = 0;
  st[ST_UIDLIST_SLOT] = -1;
  return 0;
}

func poll_fd_rw(fd, events, tms) {
  aux_st32le(AN_PFD, fd);
  aux_st16le(AN_PFD + 4, events);
  aux_st16le(AN_PFD + 6, 0);
  let rc = c_poll(@aux(AN_PFD, 8), 1, tms);
  if (rc == 0) { return 0; }
  if (rc < 0) { return IMAP_ERR_IO; }
  let rev = aux_ld16le(AN_PFD + 6);
  if ((rev & 40) != 0 && (rev & events) == 0) { return IMAP_ERR_IO; }
  return 1;
}

func raw_send_all(fd, io_off, len, tms) {
  let sent = 0;
  while (sent < len) {
    let pr = poll_fd_rw(fd, 4, tms);
    if (pr == 0) { return IMAP_ERR_TIMEOUT; }
    if (pr < 0) { return IMAP_ERR_IO; }
    let n = c_send(fd, @io(io_off + sent, len - sent), len - sent, 16384);
    if (n <= 0) { return IMAP_ERR_IO; }
    sent += n;
  }
  return 0;
}

func tls_flush_out(fd, sess, tms) {
  let steps = 0;
  let total = 0;
  while (steps < 256) {
    let n = tls::drain_ciphertext(sess, 0, 65536);
    if (n < 0) { return IMAP_ERR_TLS; }
    if (n == 0) { return total; }
    let i = 0;
    while (i < n) { io[IO_IMAP_RX + i] = tls_cipher[i]; i += 1; }
    let rc = raw_send_all(fd, IO_IMAP_RX, n, tms);
    if (rc < 0) { return rc; }
    total += n;
    steps += 1;
  }
  return IMAP_ERR_IO;
}

func tls_feed_in(fd, sess, tms) {
  let pr = poll_fd_rw(fd, 1, tms);
  if (pr == 0) { return IMAP_ERR_TIMEOUT; }
  if (pr < 0) { return IMAP_ERR_IO; }
  let n = c_recv(fd, @aux(AUX_CRYPTO, 8192), 8192, 0);
  if (n <= 0) { return IMAP_ERR_IO; }
  let i = 0;
  while (i < n) { tls_cipher[i] = aux[AUX_CRYPTO + i]; i += 1; }
  let f = tls::feed_ciphertext(sess, 0, n);
  if (f < 0) { return IMAP_ERR_TLS; }
  return n;
}

export func slot_close(s) {
  if (s < 0 || s >= IMAP_MAX_SLOTS) { return 0; }
  let b = slot_base(s);
  let fd = st[b + 2];
  let ctx = st[b + 3];
  let sess = st[b + 4];
  if (sess >= 0) {
    tls::shutdown(sess);
    if (fd >= 0) { tls_flush_out(fd, sess, 500); }
    tls::session_free(sess);
    st[b + 4] = -1;
  }
  if (ctx >= 0) {
    tls::ctx_free(ctx);
    st[b + 3] = -1;
  }
  if (fd >= 0) {
    c_close(fd);
    st[b + 2] = -1;
  }
  st[b + 5] = 0;
  st[b + 6] = 0;
  st[b + 10] = 0;
  st[b + 11] = 0;
  let k = SS_STAGE;
  while (k <= SS_AUTO_BF) { st[b + k] = 0; k += 1; }
  if (st[ST_UIDLIST_SLOT] == s) { st[ST_UIDLIST_SLOT] = -1; }
  return 0;
}

func tls_upgrade_slot(s, hoff, hlen) {
  let b = slot_base(s);
  let fd = st[b + 2];
  let ctx = tls::ctx_client_new(1);
  if (ctx < 0) { return IMAP_ERR_TLS; }
  let ca_len = st[ST_CA_LEN];
  if (ca_len > 0 && ca_len < 4000) {
    let i = 0;
    while (i < ca_len) { tls_str[i] = mem[M_CA_FILE + i]; i += 1; }
    if (tls::ctx_load_ca_file(ctx, 0, ca_len) < 0) {
      tls::ctx_free(ctx);
      return IMAP_ERR_TLS;
    }
  }
  let i = 0;
  while (i < hlen) { tls_str[i] = mem[hoff + i]; i += 1; }
  let sess = tls::session_new(ctx, 0, 0, hlen);
  if (sess < 0) { tls::ctx_free(ctx); return IMAP_ERR_TLS; }
  st[b + 3] = ctx;
  st[b + 4] = sess;

  let steps = 0;
  while (steps < 256) {
    let hs = tls::handshake_step(sess);
    let fl = tls_flush_out(fd, sess, 15000);
    if (fl < 0) { return fl; }
    if (hs == 1) {
      st[b + 5] = 1;
      st[b + 10] = 0;
      st[b + 11] = 0;
      return 0;
    }
    if (hs == 0) {
      if (fl == 0) {
        let rd = tls_feed_in(fd, sess, 15000);
        if (rd < 0) { return rd; }
      }
    } else {
      return IMAP_ERR_TLS;
    }
    steps += 1;
  }
  return IMAP_ERR_TLS;
}

// Writes io[tx_off..tx_off+tx_len) to slot (TLS or plaintext). If is_secret!=0, wipes tls_plain & io[tx_off..] immediately!
func slot_write_all(s, tx_off, tx_len, is_secret) {
  let b = slot_base(s);
  let fd = st[b + 2];
  if (fd < 0) { return IMAP_ERR_IO; }
  if (st[b + 5] == 0) {
    let rc = raw_send_all(fd, tx_off, tx_len, 15000);
    if (is_secret) {
      let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; }
    }
    return rc;
  }
  let sess = st[b + 4];
  let sent = 0;
  while (sent < tx_len) {
    let chunk = tx_len - sent;
    if (chunk > 16384) { chunk = 16384; }
    let i = 0;
    while (i < chunk) { tls_plain[i] = io[tx_off + sent + i]; i += 1; }
    let wn = tls::write_plain(sess, 0, chunk);
    if (is_secret) {
      i = 0; while (i < chunk) { tls_plain[i] = 0; i += 1; }
    }
    if (wn > 0) {
      let fl = tls_flush_out(fd, sess, 15000);
      if (fl < 0) {
        if (is_secret) { let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; } }
        return fl;
      }
      sent += wn;
    } else if (wn == 0) {
      let fl = tls_flush_out(fd, sess, 15000);
      if (fl < 0) {
        if (is_secret) { let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; } }
        return fl;
      }
      if (fl == 0) {
        let rd = tls_feed_in(fd, sess, 15000);
        if (rd < 0) {
          if (is_secret) { let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; } }
          return rd;
        }
      }
    } else {
      if (is_secret) { let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; } }
      return IMAP_ERR_TLS;
    }
  }
  if (is_secret) {
    let k = 0; while (k < tx_len) { io[tx_off + k] = 0; k += 1; }
  }
  return 0;
}

// Refills slot's rx buffer io[slot_rx_base(s)..+8192). Returns >0 bytes read, 0 on timeout if tms==0, or <0 error.
func slot_rx_refill(s, tms) {
  let b = slot_base(s);
  let fd = st[b + 2];
  let rbase = slot_rx_base(s);
  if (fd < 0) { return IMAP_ERR_IO; }
  if (st[b + 5] == 0) {
    let pr = poll_fd_rw(fd, 1, tms);
    if (pr <= 0) { return pr == 0 ? (tms == 0 ? 0 : IMAP_ERR_TIMEOUT) : IMAP_ERR_IO; }
    let n = c_recv(fd, @aux(AUX_CRYPTO, 4096), 4096, 0);
    if (n <= 0) { return IMAP_ERR_IO; }
    let i = 0;
    while (i < n) { io[rbase + i] = aux[AUX_CRYPTO + i]; i += 1; }
    st[b + 10] = 0;
    st[b + 11] = n;
    return n;
  }
  let sess = st[b + 4];
  let steps = 0;
  while (steps < 64) {
    let rn = tls::read_plain(sess, 0, 4096);
    if (rn > 0) {
      let i = 0;
      while (i < rn) { io[rbase + i] = tls_plain[i]; i += 1; }
      st[b + 10] = 0;
      st[b + 11] = rn;
      return rn;
    }
    if (rn == 0) {
      let fl = tls_flush_out(fd, sess, tms > 0 ? tms : 1000);
      if (fl < 0) { return fl; }
      let pr = poll_fd_rw(fd, 1, tms);
      if (pr == 0) { return tms == 0 ? 0 : IMAP_ERR_TIMEOUT; }
      if (pr < 0) { return IMAP_ERR_IO; }
      let n = c_recv(fd, @aux(AUX_CRYPTO, 4096), 4096, 0);
      if (n <= 0) { return IMAP_ERR_IO; }
      let i = 0;
      while (i < n) { tls_cipher[i] = aux[AUX_CRYPTO + i]; i += 1; }
      if (tls::feed_ciphertext(sess, 0, n) < 0) { return IMAP_ERR_TLS; }
    } else {
      return IMAP_ERR_IO;
    }
    steps += 1;
  }
  return IMAP_ERR_IO;
}

// Reads one CRLF-terminated line into mem[dst..dst+cap) (without trailing CR/LF). Returns len >= 0 or <0.
func slot_read_line(s, dst, cap, tms) {
  let b = slot_base(s);
  let rbase = slot_rx_base(s);
  let op = 0;
  while (1) {
    let rp = st[b + 10];
    let re = st[b + 11];
    while (rp < re) {
      let c = io[rbase + rp];
      rp += 1;
      if (c == 10) {
        st[b + 10] = rp;
        if (op > 0 && mem[dst + op - 1] == 13) { op -= 1; }
        mem[dst + op] = 0;
        return op;
      }
      if (op < cap) { mem[dst + op] = c; op += 1; }
    }
    st[b + 10] = rp;
    let rf = slot_rx_refill(s, tms);
    if (rf <= 0) { return rf < 0 ? rf : IMAP_ERR_TIMEOUT; }
  }
  return IMAP_ERR_IO;
}

// Reads exactly `want` raw bytes from slot into io[dst_io_off..dst_io_off+want). Returns 0 or <0.
func slot_read_exact_io(s, dst_io_off, want, tms) {
  if (em_ensure_io(dst_io_off + want + 16) < 0) { return IMAP_ERR_OVERFLOW; }
  let b = slot_base(s);
  let rbase = slot_rx_base(s);
  let got = 0;
  while (got < want) {
    let rp = st[b + 10];
    let re = st[b + 11];
    while (rp < re && got < want) {
      io[dst_io_off + got] = io[rbase + rp];
      rp += 1;
      got += 1;
    }
    st[b + 10] = rp;
    if (got < want) {
      let rf = slot_rx_refill(s, tms);
      if (rf <= 0) { return rf < 0 ? rf : IMAP_ERR_TIMEOUT; }
    }
  }
  return 0;
}

// Formats next IMAP command tag "A<seq>" into mem[M_TMP3..] and io[IO_IMAP_TX..]. Returns tag length.
func next_tag() {
  let seq = st[ST_IMAP_TAG] + 1;
  st[ST_IMAP_TAG] = seq;
  mem[M_TMP3] = 65;
  let p = m_ap_i(M_TMP3 + 1, seq);
  let tl = p - M_TMP3;
  st[ST_IMAP_TAG_LEN] = tl;
  let i = 0;
  while (i < tl) { io[IO_IMAP_TX + i] = mem[M_TMP3 + i]; i += 1; }
  return tl;
}

func io_ap_cd(pos, coff, clen) {
  let i = 0;
  while (i < clen) { io[pos + i] = cd[coff + i]; i += 1; }
  return pos + clen;
}

// Appends IMAP quoted-string escaped bytes from mem[soff..soff+slen) to io[pos..].
func io_ap_qstr(pos, soff, slen) {
  let i = 0;
  while (i < slen) {
    let c = mem[soff + i];
    if (c == 34 || c == 92) { io[pos] = 92; pos += 1; }
    if (c != 13 && c != 10 && c != 0) { io[pos] = c; pos += 1; }
    i += 1;
  }
  return pos;
}

// Checks if line in mem[off..off+len) starts with current tag + ' '.
// Returns: 0=untagged/other, 1=tagged OK, -1=tagged NO/BAD.
func check_tagged_line(off, len) {
  let tl = st[ST_IMAP_TAG_LEN];
  if (len <= tl + 1) { return 0; }
  let i = 0;
  while (i < tl) { if (mem[off + i] != mem[M_TMP3 + i]) { return 0; } i += 1; }
  if (mem[off + tl] != 32) { return 0; }
  let st_i = tl + 1;
  if (len - st_i >= 2 && m_eq_ci_cd(off + st_i, 2, K_OK.off, K_OK.len)) { return 1; }
  // Save failure text in M_ERR
  let el = len < 500 ? len : 500;
  m_cpy(M_ERR, off, el);
  st[ST_ERR_LEN] = el;
  return -1;
}

func m_find_ci_at(off, len, coff, clen) {
  let i = 0;
  while (i + clen <= len) {
    if (m_eq_ci_cd(off + i, clen, coff, clen)) { return i; }
    i += 1;
  }
  return -1;
}

func parse_u64_mem(off, len) {
  let i = 0;
  let v = 0;
  let any = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c < 48 || c > 57) { break; }
    v = v * 10 + (c - 48);
    any = 1;
    i += 1;
  }
  return any ? v : -1;
}

func tcp_connect_host(hoff, hlen, port) {
  if (hlen <= 0 || hlen > 255 || port < 1 || port > 65535) { return IMAP_ERR_DNS; }
  m_cpy(MN_HOST, hoff, hlen);
  mem[MN_HOST + hlen] = 0;
  let pe = m_ap_i(MN_PORT, port);
  mem[pe] = 0;
  let plen = pe - MN_PORT;
  m_zero(MN_HINTS, 48);
  // ai_socktype = SOCK_STREAM (1) at offset 8
  mem[MN_HINTS + 8] = 1;
  aux_zero(AN_RES, 8);
  let gr = c_gai(@mem(MN_HOST, hlen + 1), @mem(MN_PORT, plen + 1), @mem(MN_HINTS, 48), @aux(AN_RES, 8));
  if (gr != 0) { return IMAP_ERR_DNS; }
  let head = aux_ld64le(AN_RES);
  if (head == 0) { return IMAP_ERR_DNS; }

  let cur = head;
  let fd = -1;
  while (cur != 0) {
    c_memcpy(@aux(AN_CUR, 48), cur, 48);
    let fam = aux_ld32le(AN_CUR + 4);
    let stype = aux_ld32le(AN_CUR + 8);
    let proto = aux_ld32le(AN_CUR + 12);
    let alen = aux_ld32le(AN_CUR + 16);
    let aptr = aux_ld64le(AN_CUR + 24);
    let nxt = aux_ld64le(AN_CUR + 40);
    if (alen > 0 && alen <= 128 && aptr != 0) {
      let sfd = c_socket(fam, stype, proto);
      if (sfd >= 0) {
        m_zero(MN_TV, 16);
        m_st64le(MN_TV, 15);
        c_setsockopt(sfd, 1, 20, @mem(MN_TV, 16), 16);
        c_setsockopt(sfd, 1, 21, @mem(MN_TV, 16), 16);
        c_memcpy(@aux(AN_SADDR, alen), aptr, alen);
        let k = 0; while (k < alen) { mem[MN_SADDR + k] = aux[AN_SADDR + k]; k += 1; }
        if (c_connect(sfd, @mem(MN_SADDR, alen), alen) == 0) {
          fd = sfd;
          break;
        }
        c_close(sfd);
      }
    }
    cur = nxt;
  }
  c_freeai(head);
  if (fd < 0) { return IMAP_ERR_CONNECT; }
  return fd;
}

func raw_recv_exact(fd, io_off, want, tms) {
  let got = 0;
  while (got < want) {
    let pr = poll_fd_rw(fd, 1, tms);
    if (pr <= 0) { return pr == 0 ? IMAP_ERR_TIMEOUT : IMAP_ERR_IO; }
    let rem = want - got;
    let chunk = rem < 4096 ? rem : 4096;
    let n = c_recv(fd, @aux(AUX_CRYPTO, chunk), chunk, 0);
    if (n <= 0) { return IMAP_ERR_IO; }
    let i = 0;
    while (i < n) { io[io_off + got + i] = aux[AUX_CRYPTO + i]; i += 1; }
    got += n;
  }
  return 0;
}

func has_ctl_bytes(off, len) {
  let i = 0;
  while (i < len) {
    let c = mem[off + i];
    if (c < 32 || c == 127) { return 1; }
    i += 1;
  }
  return 0;
}

// Wave 4 shared TCP + Proxy dialer via rul-core/common/proxy_dial.rul (SSRF-hardened:
// direct | SOCKS5/SOCKS5H RFC 1928/1929 | HTTP CONNECT + percent-decode + secret zeroize).
// Used by IMAP, SMTP (via smtp::set_external_fd), and OAuth2 HTTPS token exchange/refresh.
export func dial_tcp(host_sp, port, pxy_sp) {
  let hoff = sp_off(host_sp); let hlen = sp_len(host_sp);
  let pxy_off = sp_off(pxy_sp); let pxy_len = sp_len(pxy_sp);
  if (hlen <= 0 || hlen > 255 || port < 1 || port > 65535 || has_ctl_bytes(hoff, hlen)) {
    return IMAP_ERR_DNS;
  }
  if (pxy_len <= 0) {
    return tcp_connect_host(hoff, hlen, port);
  }
  if (pxy_len > 1024 || has_ctl_bytes(pxy_off, pxy_len)) {
    return IMAP_ERR_CONNECT;
  }

  pxy::init();
  let i = 0;
  while (i < hlen) { pxy_buf[i] = mem[hoff + i]; i += 1; }
  pxy::set_target(0, hlen, port);
  i = 0;
  while (i < pxy_len) { pxy_buf[512 + i] = mem[pxy_off + i]; i += 1; }
  pxy::set_proxy(512, pxy_len);

  let fd = pxy::dial_explicit(0);
  let ec = pxy::last_err_code();
  pxy::zero_secrets();
  if (fd >= 0) { return fd; }
  if (ec == -5) { return IMAP_ERR_AUTH; }
  if (ec == -7) { return IMAP_ERR_TIMEOUT; }
  return IMAP_ERR_CONNECT;
}

// Connects slot s to host (sp in st[ST_IMAP_HOST_SP]), port, sec_mode (0=STARTTLS, 1=TLS, 2=NONE).
// Uses optional proxy span st[ST_IMAP_PROXY_SP] when non-zero.
export func slot_connect(s, port, sec_mode) {
  slot_close(s);
  let hsp = st[ST_IMAP_HOST_SP];
  let hoff = sp_off(hsp);
  let hlen = sp_len(hsp);
  let psp = st[ST_IMAP_PROXY_SP];
  let fd = dial_tcp(sp_mk(hoff, hlen), port, psp);
  if (fd < 0) { return fd; }
  let b = slot_base(s);
  st[b + 2] = fd;
  st[b + 5] = 0;
  st[b + 10] = 0;
  st[b + 11] = 0;
  st[b + 14] = 0;

  // Implicit TLS (993)
  if (sec_mode == 1) {
    let tr = tls_upgrade_slot(s, hoff, hlen);
    if (tr < 0) { slot_close(s); return tr; }
  }

  // Read greeting (* OK ...)
  let ln = slot_read_line(s, M_TMP2, 4096, 15000);
  if (ln <= 0) { slot_close(s); return IMAP_ERR_PROTO; }
  if (mem[M_TMP2] != 42) { slot_close(s); return IMAP_ERR_PROTO; }

  // STARTTLS (143)
  if (sec_mode == 0) {
    let tp = next_tag();
    tp = io_ap_cd(IO_IMAP_TX + tp, K_STARTTLS.off, K_STARTTLS.len) - IO_IMAP_TX;
    if (slot_write_all(s, IO_IMAP_TX, tp, 0) < 0) { slot_close(s); return IMAP_ERR_IO; }
    let ok = 0;
    let lines = 0;
    while (lines < 32) {
      let l = slot_read_line(s, M_TMP2, 4096, 15000);
      if (l < 0) { slot_close(s); return l; }
      let tr = check_tagged_line(M_TMP2, l);
      if (tr == 1) { ok = 1; break; }
      if (tr < 0) { slot_close(s); return IMAP_ERR_TLS; }
      lines += 1;
    }
    if (ok == 0) { slot_close(s); return IMAP_ERR_TLS; }
    let ur = tls_upgrade_slot(s, hoff, hlen);
    if (ur < 0) { slot_close(s); return ur; }
  }

  // CAPABILITY check (detect IDLE support)
  let tp = next_tag();
  tp = io_ap_cd(IO_IMAP_TX + tp, K_CAP.off, K_CAP.len) - IO_IMAP_TX;
  if (slot_write_all(s, IO_IMAP_TX, tp, 0) < 0) { slot_close(s); return IMAP_ERR_IO; }
  let lines = 0;
  while (lines < 32) {
    let l = slot_read_line(s, M_TMP2, 4096, 15000);
    if (l < 0) { slot_close(s); return l; }
    if (m_find_ci_at(M_TMP2, l, K_CAP_IDLE.off, K_CAP_IDLE.len) >= 0) { st[b + 14] = 1; }
    let tr = check_tagged_line(M_TMP2, l);
    if (tr == 1) { break; }
    if (tr < 0) { break; }
    lines += 1;
  }
  st[b + 6] = 1;
  return 0;
}

export func slot_login(s, user_sp, pass_sp) {
  let uoff = sp_off(user_sp); let ulen = sp_len(user_sp);
  let poff = sp_off(pass_sp); let plen = sp_len(pass_sp);
  let tp = next_tag();
  let p = io_ap_cd(IO_IMAP_TX + tp, K_LOGIN.off, K_LOGIN.len);
  p = io_ap_qstr(p, uoff, ulen);
  p = io_ap_cd(p, K_QSPQ.off, K_QSPQ.len);
  p = io_ap_qstr(p, poff, plen);
  p = io_ap_cd(p, K_QCRLF.off, K_QCRLF.len);
  let rc = slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 1);
  if (rc < 0) { return rc; }
  let lines = 0;
  while (lines < 32) {
    let l = slot_read_line(s, M_TMP2, 4096, 15000);
    if (l < 0) { return l; }
    let tr = check_tagged_line(M_TMP2, l);
    if (tr == 1) { return 0; }
    if (tr < 0) { return IMAP_ERR_AUTH; }
    lines += 1;
  }
  return IMAP_ERR_AUTH;
}

// Wave 4 OAuth2: AUTHENTICATE XOAUTH2 <base64(user=<email>\x01auth=Bearer <token>\x01\x01)>
// Handles RFC 7628 / Google / M365 "+ <err>" continuation challenge cleanly and zeroizes token immediately!
export func slot_auth_xoauth2(s, user_sp, tok_sp) {
  let uoff = sp_off(user_sp); let ulen = sp_len(user_sp);
  let toff = sp_off(tok_sp); let tlen = sp_len(tok_sp);
  if (ulen <= 0 || tlen <= 0 || ulen + tlen + 20 > 8192) { return IMAP_ERR_AUTH; }
  let raw_p = 0;
  let i = 0;
  while (i < K_XO_USER.len) { b64_in[raw_p] = cd[K_XO_USER.off + i]; raw_p += 1; i += 1; }
  i = 0;
  while (i < ulen) { b64_in[raw_p] = mem[uoff + i]; raw_p += 1; i += 1; }
  i = 0;
  while (i < K_XO_AUTH.len) { b64_in[raw_p] = cd[K_XO_AUTH.off + i]; raw_p += 1; i += 1; }
  i = 0;
  while (i < tlen) { b64_in[raw_p] = mem[toff + i]; raw_p += 1; i += 1; }
  i = 0;
  while (i < K_XO_END.len) { b64_in[raw_p] = cd[K_XO_END.off + i]; raw_p += 1; i += 1; }

  let blen = base64::encode(0, raw_p, 0);
  // Immediately wipe raw token from b64_in
  i = 0; while (i < raw_p) { b64_in[i] = 0; i += 1; }
  if (blen <= 0 || blen > 12288) {
    i = 0; while (i < 12288) { b64_out[i] = 0; i += 1; }
    return IMAP_ERR_AUTH;
  }

  let tp = next_tag();
  let p = io_ap_cd(IO_IMAP_TX + tp, K_XOAUTH2.off, K_XOAUTH2.len);
  i = 0;
  while (i < blen) { io[p + i] = b64_out[i]; b64_out[i] = 0; i += 1; }
  p += blen;
  p = io_ap_cd(p, K_CRLF.off, K_CRLF.len);
  let rc = slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 1);
  if (rc < 0) { return rc; }

  let lines = 0;
  while (lines < 32) {
    let l = slot_read_line(s, M_TMP2, 4096, 15000);
    if (l < 0) { return l; }
    // Handle "+ " SASL error challenge: send empty CRLF then read tagged NO/BAD!
    if (l > 0 && mem[M_TMP2] == 43) {
      let cp = io_ap_cd(IO_IMAP_TX, K_CRLF.off, K_CRLF.len);
      if (slot_write_all(s, IO_IMAP_TX, cp - IO_IMAP_TX, 0) < 0) { return IMAP_ERR_AUTH; }
      lines += 1;
      continue;
    }
    let tr = check_tagged_line(M_TMP2, l);
    if (tr == 1) { return 0; }
    if (tr < 0) { return IMAP_ERR_AUTH; }
    lines += 1;
  }
  return IMAP_ERR_AUTH;
}

export func slot_select(s, folder_sp) {
  let foff = sp_off(folder_sp); let flen = sp_len(folder_sp);
  st[ST_IMAP_MBOX_CNT] = 0;
  st[ST_IMAP_UIDVAL] = 0;
  let tp = next_tag();
  let p = io_ap_cd(IO_IMAP_TX + tp, K_SELECT.off, K_SELECT.len);
  p = io_ap_qstr(p, foff, flen);
  p = io_ap_cd(p, K_QCRLF.off, K_QCRLF.len);
  if (slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0) < 0) { return IMAP_ERR_IO; }
  let lines = 0;
  while (lines < 128) {
    let l = slot_read_line(s, M_TMP2, 4096, 15000);
    if (l < 0) { return l; }
    // Parse "* <N> EXISTS"
    if (l > 4 && mem[M_TMP2] == 42 && mem[M_TMP2 + 1] == 32) {
      let ep = m_find_ci_at(M_TMP2, l, K_EXISTS.off, K_EXISTS.len);
      if (ep > 2) {
        let cnt = parse_u64_mem(M_TMP2 + 2, ep - 2);
        if (cnt >= 0) { st[ST_IMAP_MBOX_CNT] = cnt; }
      }
      let up = m_find_ci_at(M_TMP2, l, K_UIDVAL.off, K_UIDVAL.len);
      if (up >= 0) {
        let uv = parse_u64_mem(M_TMP2 + up + K_UIDVAL.len, l - (up + K_UIDVAL.len));
        if (uv > 0) { st[ST_IMAP_UIDVAL] = uv; }
      }
    }
    let tr = check_tagged_line(M_TMP2, l);
    if (tr == 1) { return 0; }
    if (tr < 0) { return IMAP_ERR_SELECT; }
    lines += 1;
  }
  return IMAP_ERR_SELECT;
}

// Searches UIDs >= min_uid into em.mem[M_UID_LIST..] (streaming parser: handles 5000+ / arbitrarily long
// `* SEARCH ...` lines with zero truncation, keeping up to IMAP_UID_MAX=8192 newest UIDs in chronological order).
// Returns count (0..IMAP_UID_MAX) or <0 on error.
export func slot_uid_search(s, min_uid) {
  if (em_ensure_mem(M_UID_LIST + IMAP_UID_MAX * 8 + 64) < 0) { return IMAP_ERR_OVERFLOW; }
  let tp = next_tag();
  let p = IO_IMAP_TX + tp;
  if (min_uid <= 1) {
    p = io_ap_cd(p, K_UID_SEARCH_ALL.off, K_UID_SEARCH_ALL.len);
  } else {
    p = io_ap_cd(p, K_UID_SEARCH_RNG.off, K_UID_SEARCH_RNG.len);
    let np = m_ap_i(M_TMP1, min_uid);
    let nl = np - M_TMP1;
    let i = 0; while (i < nl) { io[p + i] = mem[M_TMP1 + i]; i += 1; } p += nl;
    p = io_ap_cd(p, K_COLON_STAR.off, K_COLON_STAR.len);
  }
  if (slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0) < 0) { return IMAP_ERR_IO; }

  let b = slot_base(s);
  let rbase = slot_rx_base(s);
  let total_seen = 0;
  let lines = 0;
  while (lines < 256) {
    // Stream line: capture first 4096 bytes into M_TMP2, and once prefix matches "* SEARCH",
    // stream ALL UIDs directly from rx buffer until LF with zero line-length truncation!
    let op = 0;
    let is_search = 0;
    let cur_v = 0;
    let has_dig = 0;
    let line_done = 0;
    while (!line_done) {
      let rp = st[b + 10];
      let re = st[b + 11];
      while (rp < re) {
        let c = io[rbase + rp];
        rp += 1;
        if (c == 10) {
          st[b + 10] = rp;
          if (is_search && has_dig && cur_v >= min_uid) {
            uid_list_set(total_seen % IMAP_UID_MAX, cur_v);
            total_seen += 1;
          }
          if (!is_search && op > 0 && mem[M_TMP2 + op - 1] == 13) { op -= 1; }
          mem[M_TMP2 + op] = 0;
          line_done = 1;
          break;
        }
        if (is_search) {
          if (c >= 48 && c <= 57) {
            cur_v = cur_v * 10 + (c - 48);
            has_dig = 1;
          } else if (has_dig) {
            if (cur_v >= min_uid) {
              uid_list_set(total_seen % IMAP_UID_MAX, cur_v);
              total_seen += 1;
            }
            cur_v = 0;
            has_dig = 0;
          }
        } else {
          if (op < 4096) { mem[M_TMP2 + op] = c; op += 1; }
          if (op == K_SEARCH.len && m_eq_ci_cd(M_TMP2, K_SEARCH.len, K_SEARCH.off, K_SEARCH.len)) {
            is_search = 1;
            cur_v = 0;
            has_dig = 0;
          }
        }
      }
      if (!line_done) {
        st[b + 10] = rp;
        let rf = slot_rx_refill(s, 15000);
        if (rf <= 0) { return rf < 0 ? rf : IMAP_ERR_TIMEOUT; }
      }
    }
    if (!is_search) {
      let tr = check_tagged_line(M_TMP2, op);
      if (tr == 1) { break; }
      if (tr < 0) { return IMAP_ERR_PROTO; }
    }
    lines += 1;
  }

  // Linearize ring buffer if mailbox had > IMAP_UID_MAX UIDs so uid_list_get(0..cnt-1) is oldest->newest of newest 8192
  if (total_seen <= IMAP_UID_MAX) { return total_seen; }
  if (em_ensure_mem(M_DYNAMIC + IMAP_UID_MAX * 8 + 64) < 0) { return IMAP_ERR_OVERFLOW; }
  let head = total_seen % IMAP_UID_MAX;
  let tail_n = IMAP_UID_MAX - head;
  m_cpy(M_DYNAMIC, M_UID_LIST + head * 8, tail_n * 8);
  if (head > 0) {
    m_cpy(M_DYNAMIC + tail_n * 8, M_UID_LIST, head * 8);
  }
  m_cpy(M_UID_LIST, M_DYNAMIC, IMAP_UID_MAX * 8);
  return IMAP_UID_MAX;
}

// Fetches raw RFC 5322 message for `uid` into io[IO_RAW_EMAIL..]. Returns byte len (>0) or <0.
export func slot_uid_fetch(s, uid) {
  let tp = next_tag();
  let p = io_ap_cd(IO_IMAP_TX + tp, K_UID_FETCH1.off, K_UID_FETCH1.len);
  let np = m_ap_i(M_TMP1, uid);
  let nl = np - M_TMP1;
  let i = 0; while (i < nl) { io[p + i] = mem[M_TMP1 + i]; i += 1; } p += nl;
  p = io_ap_cd(p, K_UID_FETCH2.off, K_UID_FETCH2.len);
  if (slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0) < 0) { return IMAP_ERR_IO; }

  let raw_len = -1;
  let lines = 0;
  while (lines < 128) {
    let l = slot_read_line(s, M_TMP2, 8192, 20000);
    if (l < 0) { return l; }
    // Check for literal size "{<N>}" at end of line!
    if (l >= 3 && mem[M_TMP2 + l - 1] == 125) {
      let lb = l - 2;
      while (lb >= 0 && mem[M_TMP2 + lb] >= 48 && mem[M_TMP2 + lb] <= 57) { lb -= 1; }
      if (lb >= 0 && mem[M_TMP2 + lb] == 123) {
        let lit_n = parse_u64_mem(M_TMP2 + lb + 1, l - lb - 2);
        if (lit_n > 0 && lit_n <= 45000000) {
          let rr = slot_read_exact_io(s, IO_RAW_EMAIL, lit_n, 30000);
          if (rr < 0) { return rr; }
          raw_len = lit_n;
          // Read remainder of FETCH response line (typically ")\r\n")
          slot_read_line(s, M_TMP2, 4096, 15000);
          lines += 1;
          continue;
        }
      }
    }
    let tr = check_tagged_line(M_TMP2, l);
    if (tr == 1) { return raw_len; }
    if (tr < 0) { return IMAP_ERR_PROTO; }
    lines += 1;
  }
  return raw_len;
}

export func slot_idle_start(s) {
  let b = slot_base(s);
  if (st[b + 14] == 0) { return 0; }
  let tp = next_tag();
  let p = io_ap_cd(IO_IMAP_TX + tp, K_IDLE.off, K_IDLE.len);
  if (slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0) < 0) { return IMAP_ERR_IO; }
  let l = slot_read_line(s, M_TMP2, 1024, 5000);
  if (l > 0 && mem[M_TMP2] == 43) {
    st[b + 6] = 2;
    return 1;
  }
  return 0;
}

export func slot_idle_done(s) {
  let b = slot_base(s);
  if (st[b + 6] != 2) { return 0; }
  let p = io_ap_cd(IO_IMAP_TX, K_DONE.off, K_DONE.len);
  if (slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0) < 0) { slot_close(s); return IMAP_ERR_IO; }
  let lines = 0;
  while (lines < 32) {
    let l = slot_read_line(s, M_TMP2, 1024, 5000);
    if (l < 0) { slot_close(s); return l; }
    // Any line starting with A<digits> OK/NO/BAD ends IDLE
    if (l > 3 && mem[M_TMP2] == 65) {
      let sp = 1;
      while (sp < l && mem[M_TMP2 + sp] >= 48 && mem[M_TMP2 + sp] <= 57) { sp += 1; }
      if (sp > 1 && sp < l && mem[M_TMP2 + sp] == 32) { break; }
    }
    lines += 1;
  }
  st[b + 6] = 1;
  return 0;
}

// Non-blocking check on an IDLE slot whose fd had POLLIN: returns 1 if server pushed update, 0 if none, <0 on error.
export func slot_idle_check(s) {
  let b = slot_base(s);
  if (st[b + 6] != 2) { return 0; }
  let rf = slot_rx_refill(s, 0);
  if (rf < 0) { slot_close(s); return -1; }
  if (rf == 0) { return 0; }
  // Exit IDLE cleanly so caller can immediately UID SEARCH/FETCH
  if (slot_idle_done(s) < 0) { return -1; }
  return 1;
}

export func slot_logout(s) {
  let b = slot_base(s);
  if (st[b + 2] >= 0) {
    if (st[b + 6] == 2) { slot_idle_done(s); }
    let tp = next_tag();
    let p = io_ap_cd(IO_IMAP_TX + tp, K_LOGOUT.off, K_LOGOUT.len);
    slot_write_all(s, IO_IMAP_TX, p - IO_IMAP_TX, 0);
    slot_read_line(s, M_TMP2, 1024, 2000);
  }
  slot_close(s);
  return 0;
}

// Dedicated probe on slot 15: TCP + TLS/STARTTLS + LOGIN (or XOAUTH2) + SELECT INBOX + LOGOUT.
export func test_connection(port, sec_mode, user_sp, pass_sp) {
  let s = 15;
  let rc = slot_connect(s, port, sec_mode);
  if (rc < 0) { return rc; }
  rc = slot_login(s, user_sp, pass_sp);
  if (rc < 0) { slot_close(s); return rc; }
  // SELECT "INBOX"
  mem[M_TMP1] = 73; mem[M_TMP1 + 1] = 78; mem[M_TMP1 + 2] = 66; mem[M_TMP1 + 3] = 79; mem[M_TMP1 + 4] = 88;
  rc = slot_select(s, sp_mk(M_TMP1, 5));
  if (rc < 0) { slot_close(s); return rc; }
  slot_logout(s);
  return 0;
}

export func test_connection_xoauth2(port, sec_mode, user_sp, tok_sp) {
  let s = 15;
  let rc = slot_connect(s, port, sec_mode);
  if (rc < 0) { return rc; }
  rc = slot_auth_xoauth2(s, user_sp, tok_sp);
  if (rc < 0) { slot_close(s); return rc; }
  mem[M_TMP1] = 73; mem[M_TMP1 + 1] = 78; mem[M_TMP1 + 2] = 66; mem[M_TMP1 + 3] = 79; mem[M_TMP1 + 4] = 88;
  rc = slot_select(s, sp_mk(M_TMP1, 5));
  if (rc < 0) { slot_close(s); return rc; }
  slot_logout(s);
  return 0;
}
