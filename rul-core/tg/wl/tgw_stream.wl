// RS #552: Loopback HTTP/1.1 Range streaming server for Telegram media up to 2 GiB (pure Rul, 0 Rust).
// Textually included into tgw_ops.wl right after tgw_sup.wl.
// - Lazy-binds 127.0.0.1:0 with SOCK_NONBLOCK|SOCK_CLOEXEC; 256-bit CSPRNG token (64 lowercase hex), constant-time lookup.
// - Non-blocking inside tgw_main's poll() loop: at most 1 MTProto 512 KiB fetch per tick so stdin NDJSON never blocks.
// - 6-chunk (3 MiB) LRU cache keeps VmRSS <= 25 MiB even for 600 MiB - 2 GiB files and serves moov/seeks with 0 extra RPCs.

const STRM_MAX_SZ    = 2147483648; // 2 GiB Telegram file limit
const STRM_TTL_MS       = 1800000;    // 30 min sliding TTL
const STRM_REQ_IDLE_MS  = 30000;      // 30 s timeout while reading HTTP request headers
const STRM_BODY_IDLE_MS = 300000;     // 5 min idle/pause timeout while streaming body
const STRM_ENT_N     = 16;
const STRM_ENT_SZ    = 1024;
const STRM_CONN_N    = 4;
const STRM_CONN_SZ   = 8192;
const STRM_CACHE_N   = 6;          // 6 x 512 KiB = 3 MiB LRU cache
const STRM_CMETA_SZ  = 64;
const STRM_REQ_CAP   = 4096;
const STRM_HDR_CAP   = 1024;
const STRM_SOCK_FLAGS = 0x80800;   // SOCK_NONBLOCK | SOCK_CLOEXEC
const STRM_MSG_NOSIG  = 16384;     // MSG_NOSIGNAL
const STRM_EINTR      = 4;
const STRM_EAGAIN     = 11;

// L_STRM_ST (0x01050000..0x01050FFF)
const STM_READY     = 0x01050000;
const STM_LFD       = 0x01050008;
const STM_PORT      = 0x01050010;
const STM_SEQ       = 0x01050018;
const STM_HOME_NEED = 0x01050020;
const STM_RR        = 0x01050028;
const STM_SOCKADDR  = 0x01050040;  // 32 B
const STM_OPT       = 0x01050060;  // 16 B
const STM_TMP       = 0x01050100;  // 2048 B scratch
const STM_TOK_RAW   = 0x01050900;  // 64 B CSPRNG raw bytes
const STM_LOC_TMP   = 0x01050A00;  // 512 B locator decode scratch
const STM_URL_TMP   = 0x01050C00;  // 512 B streamUrl / fileName formatting

data ST_PFX     str "/tg-stream/";
data ST_URL1    str "http://127.0.0.1:";
data ST_FN_PFX  str "tg_att_";
data ST_GET     str "GET";
data ST_HEAD    str "HEAD";
data ST_H_RANGE str "range:";
data ST_BYTES   str "bytes=";

data ST_R_200   str "HTTP/1.1 200 OK\r\nContent-Type: ";
data ST_R_206   str "HTTP/1.1 206 Partial Content\r\nContent-Type: ";
data ST_R_CR    str "\r\nContent-Range: bytes ";
data ST_R_CL    str "\r\nContent-Length: ";
data ST_R_TAIL  str "\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";

data ST_E_400   str "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
data ST_E_403   str "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
data ST_E_404   str "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
data ST_E_405   str "HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
data ST_E_416A  str "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */";
data ST_E_416B  str "\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";

data R_OK_SM_F  str ",\"ok\":{\"mode\":\"file\",\"attachmentId\":";
data R_OK_SM_S  str ",\"ok\":{\"mode\":\"stream\",\"attachmentId\":";
data R_OK_SM_U  str ",\"streamUrl\":";
data T_SM_BIG   str "Tệp vượt quá giới hạn 2 GiB của Telegram.";
data T_SM_NOSZ  str "Không xác định được dung lượng tệp Telegram để phát trực tuyến.";
data T_SM_BIND  str "Không khởi tạo được máy chủ phát trực tuyến cục bộ.";

func stm_errno() {
  zaux(0, 8);
  let p = c_errno_loc();
  if (p > 0) { c_memcpy(@aux(0, 4), p, 4); }
  let e = aux[0] | (aux[1] << 8) | (aux[2] << 16) | (aux[3] << 24);
  zaux(0, 8);
  return e;
}

func stm_next_seq() {
  let s = ld64le(STM_SEQ) + 1;
  st64le(STM_SEQ, s);
  return s;
}

func stm_lower(c) {
  if (c >= 65 && c <= 90) { return c + 32; }
  return c;
}

func stm_is_lhex(c) {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

func stm_is_alnum_l(c) {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
}

func stm_eq_ci_cd(o, n, d, dn) {
  if (n != dn) { return 0; }
  let i = 0;
  while (i < n) {
    if (stm_lower(mem[o + i]) != cd[d + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func stm_pfx_ci_cd(o, n, d, dn) {
  if (n < dn) { return 0; }
  let i = 0;
  while (i < dn) {
    if (stm_lower(mem[o + i]) != cd[d + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func stm_is_ready() {
  if (region_len(mem) < STRM_MEM_END) { return 0; }
  return ld64le(STM_READY) == 1 ? 1 : 0;
}

func stm_conn_close(c) {
  let fd = ld64le(c);
  if (fd >= 0) { c_close(fd); }
  st64le(c, -1);
  st64le(c + 8, 0);
  st64le(c + 16, -1);
  st64le(c + 24, 0);
  st64le(c + 56, 0);
  st64le(c + 64, 0);
  st64le(c + 72, 0);
  st64le(c + 88, 0);
  st64le(c + 96, 0);
  return 0;
}

func stm_has_active_conns() {
  if (stm_is_ready() == 0) { return 0; }
  let i = 0; let n = 0;
  while (i < STRM_CONN_N) {
    let c = L_STRM_CONN + i * STRM_CONN_SZ;
    if (ld64le(c) >= 0) { n += 1; }
    i += 1;
  }
  return n;
}

// Clear active stream entries & client sockets (called on sup_stop / account disconnect); keeps listener bound if open.
func stm_reset_sessions() {
  if (stm_is_ready() == 0) { return 0; }
  let i = 0;
  while (i < STRM_CONN_N) {
    stm_conn_close(L_STRM_CONN + i * STRM_CONN_SZ);
    i += 1;
  }
  i = 0;
  while (i < STRM_ENT_N) {
    st64le(L_STRM_ENT + i * STRM_ENT_SZ, 0);
    i += 1;
  }
  i = 0;
  while (i < STRM_CACHE_N) {
    st64le(L_STRM_CMETA + i * STRM_CMETA_SZ, 0);
    i += 1;
  }
  st64le(STM_HOME_NEED, 0);
  return 0;
}

func stm_shutdown() {
  if (stm_is_ready() == 0) { return 0; }
  stm_reset_sessions();
  let lfd = ld64le(STM_LFD);
  if (lfd >= 0) { c_close(lfd); st64le(STM_LFD, -1); }
  st64le(STM_PORT, 0);
  return 0;
}

// Lazy-grow tgm.mem and lazy-bind TCP listener on 127.0.0.1:0 (SOCK_NONBLOCK|SOCK_CLOEXEC). Returns port > 0 or -1.
func stm_ensure_server() {
  if (ensure_mem(STRM_MEM_END) < 0) { return -1; }
  if (ld64le(STM_READY) == 0) {
    zero(L_STRM_ST, 4096);
    zero(L_STRM_ENT, STRM_ENT_N * STRM_ENT_SZ);
    zero(L_STRM_CMETA, STRM_CACHE_N * STRM_CMETA_SZ);
    let i = 0;
    while (i < STRM_CONN_N) {
      let c = L_STRM_CONN + i * STRM_CONN_SZ;
      zero(c, 256);
      st64le(c, -1);
      st64le(c + 16, -1);
      i += 1;
    }
    st64le(STM_LFD, -1);
    st64le(STM_PORT, 0);
    st64le(STM_SEQ, 1);
    st64le(STM_READY, 1);
  }
  if (ld64le(STM_LFD) >= 0) { return ld64le(STM_PORT); }

  let fd = i32s(c_socket(2, 1 | STRM_SOCK_FLAGS, 0));
  if (fd < 0) { return -1; }
  st32le(STM_OPT, 1);
  c_setsockopt(fd, 1, 2, @mem(STM_OPT, 4), 4);   // SO_REUSEADDR

  zero(STM_SOCKADDR, 16);
  mem[STM_SOCKADDR] = 2;                        // AF_INET (LE)
  mem[STM_SOCKADDR + 4] = 127;                  // 127.0.0.1
  mem[STM_SOCKADDR + 7] = 1;
  if (i32s(c_bind(fd, @mem(STM_SOCKADDR, 16), 16)) != 0) { c_close(fd); return -1; }

  zaux(0, 32); zio(0, 16);
  io[0] = 16;
  if (i32s(c_getsockname(fd, @aux(0, 16), @io(0, 4))) != 0) { zaux(0, 32); zio(0, 16); c_close(fd); return -1; }
  let port = (aux[2] << 8) | aux[3];
  zaux(0, 32); zio(0, 16);
  if (port < 1 || port > 65535) { c_close(fd); return -1; }

  if (i32s(c_listen(fd, 8)) != 0) { c_close(fd); return -1; }
  st64le(STM_LFD, fd);
  st64le(STM_PORT, port);
  return port;
}

// Sanitize MIME type for HTTP header (strip CR/LF/control chars, max 120 B; fallback application/octet-stream).
func stm_copy_mime(src_o, src_l, dst) {
  if (src_o <= 0 || src_l <= 0) {
    return ap_cd(dst, MT_BIN.off, MT_BIN.len) - dst;
  }
  let n = 0; let i = 0;
  while (i < src_l && n < 120) {
    let c = mem[src_o + i];
    if (c >= 33 && c <= 126 && c != 59) { mem[dst + n] = c; n += 1; }
    else if (c == 59) { break; }
    i += 1;
  }
  if (n == 0) { return ap_cd(dst, MT_BIN.off, MT_BIN.len) - dst; }
  return n;
}

// Register a new stream entry in the 16-slot bounded LRU registry. Locator is in STM_LOC_TMP, mime in OB_AMIME. Returns slot index 0..15 or -1.
func stm_reg_add(att_id, fsize, loc_len, now) {
  if (rand(STM_TOK_RAW, 32, 0, 0) < 0) { return -1; }
  // Pick free / expired / oldest LRU slot
  let slot = -1;
  let best_lru = 0x7FFFFFFFFFFFFFFF;
  let i = 0;
  while (i < STRM_ENT_N) {
    let e = L_STRM_ENT + i * STRM_ENT_SZ;
    if (ld64le(e) == 0 || now >= ld64le(e + 24)) { slot = i; break; }
    let lru = ld64le(e + 32);
    if (lru < best_lru) { best_lru = lru; slot = i; }
    i += 1;
  }
  if (slot < 0) { slot = 0; }
  let e = L_STRM_ENT + slot * STRM_ENT_SZ;
  zero(e, STRM_ENT_SZ);
  st64le(e + 0, 1);
  st64le(e + 8, att_id);
  st64le(e + 16, fsize);
  st64le(e + 24, now + STRM_TTL_MS);
  st64le(e + 32, stm_next_seq());
  st64le(e + 40, loc_len);
  ap_hex(e + 128, STM_TOK_RAW, 32);
  zero(STM_TOK_RAW, 32);
  let mime_sp = ld64le(OB_AMIME);
  let mlen = stm_copy_mime(sp_off(mime_sp), sp_len(mime_sp), e + 192);
  st64le(e + 48, mlen);
  // Extension without leading dot (from sup_ext_for_mime -> strictly [a-z0-9]+)
  let ext_end = sup_ext_for_mime(e + 192, mlen, STM_TMP);
  let ext_o = STM_TMP; let ext_l = ext_end - STM_TMP;
  if (ext_l > 0 && mem[ext_o] == 46) { ext_o += 1; ext_l -= 1; }
  if (ext_l <= 0 || ext_l > 16) { ext_l = 3; mem[e + 320] = 98; mem[e + 321] = 105; mem[e + 322] = 110; }
  else { cpy(e + 320, ext_o, ext_l); }
  st64le(e + 56, ext_l);
  cpy(e + 384, STM_LOC_TMP, loc_len);
  return slot;
}

// ---- HTTP response header builders ----
func stm_set_err_hdr(c, d, dn) {
  ap_cd(c + 4352, d, dn);
  st64le(c + 64, dn);
  st64le(c + 72, 0);
  st64le(c + 96, 1);
  st64le(c + 8, 2);
  return 0;
}

func stm_set_416(c, fsize) {
  let b = c + 4352;
  let p = ap_cd(b, ST_E_416A.off, ST_E_416A.len);
  p = ap_i(p, fsize);
  p = ap_cd(p, ST_E_416B.off, ST_E_416B.len);
  st64le(c + 64, p - b);
  st64le(c + 72, 0);
  st64le(c + 96, 1);
  st64le(c + 8, 2);
  return 0;
}

// flags: bit0 = is_206, bit1 = is_head. Uses c+32 (range_start), c+40 (range_end), e+16 (fsize).
func stm_set_ok_hdr(c, e, flags) {
  let is_206 = flags & 1;
  let is_head = (flags >> 1) & 1;
  let r_start = ld64le(c + 32);
  let r_end = ld64le(c + 40);
  let fsize = ld64le(e + 16);
  let b = c + 4352;
  let p = is_206 ? ap_cd(b, ST_R_206.off, ST_R_206.len) : ap_cd(b, ST_R_200.off, ST_R_200.len);
  p = ap_mem(p, e + 192, ld64le(e + 48));
  if (is_206) {
    p = ap_cd(p, ST_R_CR.off, ST_R_CR.len);
    p = ap_i(p, r_start);
    mem[p] = 45; p += 1;
    p = ap_i(p, r_end);
    mem[p] = 47; p += 1;
    p = ap_i(p, fsize);
  }
  p = ap_cd(p, ST_R_CL.off, ST_R_CL.len);
  p = ap_i(p, is_206 ? (r_end - r_start + 1) : fsize);
  p = ap_cd(p, ST_R_TAIL.off, ST_R_TAIL.len);
  st64le(c + 64, p - b);
  st64le(c + 72, 0);
  st64le(c + 96, is_head ? 1 : 0);
  st64le(c + 8, 2);
  return 0;
}

// Parse positive/zero decimal integer up to 12 digits; returns value >= 0 or -1.
func stm_parse_u64(o, n) {
  if (n <= 0 || n > 12) { return -1; }
  let i = 0; let v = 0;
  while (i < n) {
    let ch = mem[o + i];
    if (ch < 48 || ch > 57) { return -1; }
    v = v * 10 + (ch - 48);
    i += 1;
  }
  return v;
}

// Parse HTTP Range header value `bytes=<spec>` into STM_TMP (+0 start, +8 end). Returns 1 ok / 0 invalid (416).
func stm_parse_range(vo, vl, fsize) {
  while (vl > 0 && (mem[vo] == 32 || mem[vo] == 9)) { vo += 1; vl -= 1; }
  while (vl > 0 && (mem[vo + vl - 1] == 32 || mem[vo + vl - 1] == 9)) { vl -= 1; }
  if (!stm_pfx_ci_cd(vo, vl, ST_BYTES.off, ST_BYTES.len)) { return 0; }
  let p = vo + ST_BYTES.len; let n = vl - ST_BYTES.len;
  if (n <= 0) { return 0; }
  // Reject multi-range (comma) and locate '-'
  let dash = -1; let i = 0;
  while (i < n) {
    let ch = mem[p + i];
    if (ch == 44) { return 0; }
    if (ch == 45 && dash < 0) { dash = i; }
    i += 1;
  }
  if (dash < 0) { return 0; }
  let l_len = dash;
  let r_off = p + dash + 1;
  let r_len = n - dash - 1;
  let rs = 0; let re = 0;
  if (l_len == 0) {
    // bytes=-<suffix>
    let suf = stm_parse_u64(r_off, r_len);
    if (suf <= 0) { return 0; }
    rs = suf >= fsize ? 0 : (fsize - suf);
    re = fsize - 1;
  } else if (r_len == 0) {
    // bytes=<start>-
    rs = stm_parse_u64(p, l_len);
    if (rs < 0 || rs >= fsize) { return 0; }
    re = fsize - 1;
  } else {
    // bytes=<start>-<end>
    rs = stm_parse_u64(p, l_len);
    re = stm_parse_u64(r_off, r_len);
    if (rs < 0 || re < 0 || rs >= fsize || re < rs) { return 0; }
    if (re >= fsize) { re = fsize - 1; }
  }
  st64le(STM_TMP, rs);
  st64le(STM_TMP + 8, re);
  return 1;
}

// Parse complete HTTP/1.x request in c+256..req_len once \r\n\r\n arrives.
func stm_try_parse_req(c, now) {
  let rb = c + 256;
  let rlen = ld64le(c + 56);
  // Find \r\n\r\n
  let hend = -1;
  let i = 0;
  while (i + 3 < rlen) {
    if (mem[rb + i] == 13 && mem[rb + i + 1] == 10 && mem[rb + i + 2] == 13 && mem[rb + i + 3] == 10) {
      hend = i;
      break;
    }
    i += 1;
  }
  if (hend < 0) {
    if (rlen >= STRM_REQ_CAP) { stm_set_err_hdr(c, ST_E_400.off, ST_E_400.len); }
    return 0;
  }

  // Request line: up to first \r\n
  let eol = 0;
  while (eol + 1 <= hend && !(mem[rb + eol] == 13 && mem[rb + eol + 1] == 10)) { eol += 1; }
  let sp1 = -1; let sp2 = -1;
  i = 0;
  while (i < eol) {
    if (mem[rb + i] == 32) {
      if (sp1 < 0) { sp1 = i; }
      else if (sp2 < 0) { sp2 = i; break; }
    }
    i += 1;
  }
  if (sp1 <= 0 || sp2 <= sp1 + 1) { return stm_set_err_hdr(c, ST_E_400.off, ST_E_400.len); }

  let is_head = 0;
  if (eq_cd(rb, sp1, ST_GET.off, ST_GET.len)) { is_head = 0; }
  else if (eq_cd(rb, sp1, ST_HEAD.off, ST_HEAD.len)) { is_head = 1; }
  else { return stm_set_err_hdr(c, ST_E_405.off, ST_E_405.len); }

  // Path: /tg-stream/<64-hex-token>/<att_id>.<ext>
  let po = rb + sp1 + 1;
  let pl = sp2 - sp1 - 1;
  if (pl < ST_PFX.len || !eq_cd(po, ST_PFX.len, ST_PFX.off, ST_PFX.len)) {
    return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len);
  }
  let tok_off = po + ST_PFX.len;
  // Minimum: 11 (/tg-stream/) + 64 (tok) + 1 (/) + 1 (id) + 1 (.) + 1 (ext) = 79
  if (pl < 79 || mem[tok_off + 64] != 47) {
    return stm_set_err_hdr(c, ST_E_403.off, ST_E_403.len);
  }
  i = 0;
  while (i < 64) {
    if (!stm_is_lhex(mem[tok_off + i])) { return stm_set_err_hdr(c, ST_E_403.off, ST_E_403.len); }
    i += 1;
  }
  // Parse <att_id>.<ext>
  let rem_o = tok_off + 65;
  let rem_l = (po + pl) - rem_o;
  let dot = -1;
  i = 0;
  while (i < rem_l) {
    let ch = mem[rem_o + i];
    if (ch == 47 || ch == 63 || ch == 0) { return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len); }
    if (ch == 46) {
      if (dot >= 0) { return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len); }
      dot = i;
    }
    i += 1;
  }
  if (dot <= 0 || dot >= rem_l - 1) { return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len); }
  let req_att = stm_parse_u64(rem_o, dot);
  let req_ext_o = rem_o + dot + 1;
  let req_ext_l = rem_l - dot - 1;
  if (req_att < 1 || req_ext_l < 1 || req_ext_l > 16) {
    return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len);
  }
  i = 0;
  while (i < req_ext_l) {
    if (!stm_is_alnum_l(mem[req_ext_o + i])) { return stm_set_err_hdr(c, ST_E_404.off, ST_E_404.len); }
    i += 1;
  }

  // Constant-time token lookup across all 16 slots
  let found = -1;
  i = 0;
  while (i < STRM_ENT_N) {
    let e = L_STRM_ENT + i * STRM_ENT_SZ;
    let tok_ok = ceq(tok_off, e + 128, 64);
    let act = ld64le(e) == 1 && now < ld64le(e + 24);
    let id_ok = ld64le(e + 8) == req_att;
    let elen = ld64le(e + 56);
    let ext_ok = elen == req_ext_l && ceq(req_ext_o, e + 320, req_ext_l);
    if (act && tok_ok && id_ok && ext_ok && found < 0) { found = i; }
    i += 1;
  }
  if (found < 0) { return stm_set_err_hdr(c, ST_E_403.off, ST_E_403.len); }

  let e = L_STRM_ENT + found * STRM_ENT_SZ;
  st64le(e + 24, now + STRM_TTL_MS);
  st64le(e + 32, stm_next_seq());
  let fsize = ld64le(e + 16);
  st64le(c + 16, found);
  st64le(c + 24, req_att);

  if (is_head) {
    st64le(c + 32, 0);
    st64le(c + 40, fsize - 1);
    return stm_set_ok_hdr(c, e, 2);
  }

  // Scan headers for Range: (case-insensitive)
  let has_range = 0;
  let r_vo = 0; let r_vl = 0;
  let pos = eol + 2;
  while (pos < hend) {
    let le = pos;
    while (le + 1 <= hend && !(mem[rb + le] == 13 && mem[rb + le + 1] == 10)) { le += 1; }
    let ll = le - pos;
    if (ll >= ST_H_RANGE.len && stm_pfx_ci_cd(rb + pos, ll, ST_H_RANGE.off, ST_H_RANGE.len)) {
      has_range = 1;
      r_vo = rb + pos + ST_H_RANGE.len;
      r_vl = ll - ST_H_RANGE.len;
      break;
    }
    pos = le + 2;
  }

  if (has_range == 0) {
    st64le(c + 32, 0);
    st64le(c + 40, fsize - 1);
    st64le(c + 48, 0);
    return stm_set_ok_hdr(c, e, 0);
  }
  if (stm_parse_range(r_vo, r_vl, fsize) == 0) {
    return stm_set_416(c, fsize);
  }
  let rs = ld64le(STM_TMP);
  let re = ld64le(STM_TMP + 8);
  st64le(c + 32, rs);
  st64le(c + 40, re);
  st64le(c + 48, rs);
  return stm_set_ok_hdr(c, e, 1);
}

// ---- 6-chunk (3 MiB) LRU cache ----
func stm_cache_find(att_id, chunk_off) {
  let k = 0;
  while (k < STRM_CACHE_N) {
    let m = L_STRM_CMETA + k * STRM_CMETA_SZ;
    if (ld64le(m) == 1 && ld64le(m + 8) == att_id && ld64le(m + 16) == chunk_off) {
      st64le(m + 32, stm_next_seq());
      return k;
    }
    k += 1;
  }
  return -1;
}

func stm_cache_alloc() {
  let k = 0;
  let best = 0;
  let best_lru = 0x7FFFFFFFFFFFFFFF;
  while (k < STRM_CACHE_N) {
    let m = L_STRM_CMETA + k * STRM_CMETA_SZ;
    if (ld64le(m) == 0) { return k; }
    let lru = ld64le(m + 32);
    if (lru < best_lru) { best_lru = lru; best = k; }
    k += 1;
  }
  return best;
}

// Fetch one 512 KiB aligned chunk via ap_file_chunk into the LRU cache. Returns cache slot 0..5 or < 0.
func stm_fetch_chunk(c, e, chunk_off, now) {
  if (ld64le(SUP_PH) != 1 || ld64le(SUP_APINIT) != 1) { return -1011; }
  let att_id = ld64le(e + 8);
  st64le(STM_HOME_NEED, 1);
  let cr = ap_file_chunk(e + 384, ld64le(e + 40), chunk_off, SUP_CHUNK);
  // Refresh FILE_REFERENCE_EXPIRED once per connection
  if (cr == E_RPC && ld64le(c + 88) == 0 && sup_is_fref_rpc()) {
    st64le(c + 88, 1);
    if (tgw_db_bridge::db_att_get(att_id) == 1) {
      let rr = sup_refresh_att_loc(att_id);
      if (rr > 0) {
        let nl = sup_decode_loc(ld64le(OB_ATT_LOC), STM_LOC_TMP);
        if (nl >= 24 && nl <= 280) {
          cpy(e + 384, STM_LOC_TMP, nl);
          st64le(e + 40, nl);
          cr = ap_file_chunk(e + 384, nl, chunk_off, SUP_CHUNK);
        }
      }
    }
  }
  if (cr < 0) {
    if (cr == -24 || cr == -25) {
      sup_check_rpc_fatal(cr, now);
    } else if (cr == E_RPC) {
      cl_rpc_info(L_WC, 0, 0, 0);
      let code = ld64le(L_WC); let arg = ld64le(L_WC + 8);
      if (code == 420 || msg_pfx(X_FLOOD.off, X_FLOOD.len)) {
        let secs = arg < 1 ? 1 : (arg > 86400 ? 86400 : arg);
        st64le(SUP_FLOOD, now + secs * 1000);
      } else if (msg_is(X_DUP.off, X_DUP.len)) {
        sup_check_rpc_fatal(cr, now);
      } else if (msg_is(X_UNREG.off, X_UNREG.len) || msg_is(X_REVOKED.off, X_REVOKED.len)) {
        let cur_dc = cl_dc(0, 0, 0, 0);
        if (cur_dc == 0 || cur_dc == cl_home(-1, 0, 0, 0)) { sup_check_rpc_fatal(cr, now); }
      }
    } else if (cr == -10 || cr == E_TIMEOUT || cr == -14 || cr == -19) {
      sup_sched_reconnect(now);
    }
    return cr;
  }
  let ob = ap_ob(0, 0, 0, 0);
  let n = ld64le(ob);
  if (n < 0 || n > SUP_CHUNK) { return -1; }
  let k = stm_cache_alloc();
  if (n > 0) { cpy(L_STRM_CDATA + k * SUP_CHUNK, ob + 16, n); }
  let m = L_STRM_CMETA + k * STRM_CMETA_SZ;
  st64le(m + 0, 1);
  st64le(m + 8, att_id);
  st64le(m + 16, chunk_off);
  st64le(m + 24, n);
  st64le(m + 32, stm_next_seq());
  return k;
}

// Non-blocking HTTP Range server tick. Performs at most 1 MTProto fetch per call so stdin NDJSON stays responsive.
// Returns 2 if any HTTP connection is active, 0 otherwise.
func stm_tick(now) {
  if (stm_is_ready() == 0) { return 0; }
  let lfd = ld64le(STM_LFD);
  if (lfd < 0) { return 0; }

  // 1. Accept pending client sockets while a slot is free
  let acc_guard = 0;
  while (acc_guard < STRM_CONN_N) {
    let free_c = 0;
    let i = 0;
    while (i < STRM_CONN_N) {
      let c = L_STRM_CONN + i * STRM_CONN_SZ;
      if (ld64le(c) < 0) { free_c = c; break; }
      i += 1;
    }
    if (free_c == 0) { break; }
    zaux(0, 32); zio(0, 16);
    io[0] = 16;
    let cfd = i32s(c_accept4(lfd, @aux(0, 16), @io(0, 4), STRM_SOCK_FLAGS));
    zaux(0, 32); zio(0, 16);
    if (cfd < 0) { break; }
    st32le(STM_OPT, 1);
    c_setsockopt(cfd, 6, 1, @mem(STM_OPT, 4), 4);   // TCP_NODELAY
    st64le(free_c + 0, cfd);
    st64le(free_c + 8, 1);
    st64le(free_c + 16, -1);
    st64le(free_c + 24, 0);
    st64le(free_c + 56, 0);
    st64le(free_c + 64, 0);
    st64le(free_c + 72, 0);
    st64le(free_c + 80, now);
    st64le(free_c + 88, 0);
    st64le(free_c + 96, 0);
    acc_guard += 1;
  }

  // 2. Read requests (state == 1) & enforce idle timeout
  let i = 0;
  while (i < STRM_CONN_N) {
    let c = L_STRM_CONN + i * STRM_CONN_SZ;
    let fd = ld64le(c);
    if (fd >= 0) {
      let idle_lim = ld64le(c + 8) == 1 ? STRM_REQ_IDLE_MS : STRM_BODY_IDLE_MS;
      if (now - ld64le(c + 80) > idle_lim) {
        stm_conn_close(c);
      } else if (ld64le(c + 8) == 1) {
        let rlen = ld64le(c + 56);
        let cap = STRM_REQ_CAP - rlen;
        if (cap > 0) {
          let nr = c_recv(fd, @mem(c + 256 + rlen, cap), cap, 0);
          if (nr > 0) {
            st64le(c + 56, rlen + nr);
            st64le(c + 80, now);
            stm_try_parse_req(c, now);
          } else if (nr == 0) {
            stm_conn_close(c);
          } else {
            let er = stm_errno();
            if (er != STRM_EAGAIN && er != STRM_EINTR) { stm_conn_close(c); }
          }
        }
      }
    }
    i += 1;
  }

  // 3. Flush response headers (state == 2)
  i = 0;
  while (i < STRM_CONN_N) {
    let c = L_STRM_CONN + i * STRM_CONN_SZ;
    let fd = ld64le(c);
    if (fd >= 0 && ld64le(c + 8) == 2) {
      let hlen = ld64le(c + 64);
      let hsent = ld64le(c + 72);
      while (hsent < hlen) {
        let nw = c_send(fd, @mem(c + 4352 + hsent, hlen - hsent), hlen - hsent, STRM_MSG_NOSIG);
        if (nw > 0) {
          hsent += nw;
          st64le(c + 72, hsent);
          st64le(c + 80, now);
        } else if (nw == 0) {
          stm_conn_close(c);
          break;
        } else {
          let er = stm_errno();
          if (er == STRM_EINTR) { continue; }
          if (er == STRM_EAGAIN) { break; }
          stm_conn_close(c);
          break;
        }
      }
      if (ld64le(c) >= 0 && hsent >= hlen) {
        if (ld64le(c + 96) == 1) { stm_conn_close(c); }
        else { st64le(c + 8, 3); }
      }
    }
    i += 1;
  }

  // 4. Stream body (state == 3): serve cached chunks to all ready conns, at most 1 MTProto fetch per tick
  let fetched = 0;
  let rr = ld64le(STM_RR) & 3;
  let step = 0;
  while (step < STRM_CONN_N) {
    let idx = (rr + step) & 3;
    let c = L_STRM_CONN + idx * STRM_CONN_SZ;
    let fd = ld64le(c);
    if (fd >= 0 && ld64le(c + 8) == 3) {
      let eidx = ld64le(c + 16);
      let att_id = ld64le(c + 24);
      let e = L_STRM_ENT + eidx * STRM_ENT_SZ;
      if (eidx < 0 || eidx >= STRM_ENT_N || ld64le(e) != 1 || ld64le(e + 8) != att_id) {
        stm_conn_close(c);
      } else {
        let pos = ld64le(c + 48);
        let rend = ld64le(c + 40);
        if (pos > rend) {
          stm_conn_close(c);
        } else {
          let aligned = (pos >> 19) << 19;
          let cslot = stm_cache_find(att_id, aligned);
          if (cslot < 0 && fetched == 0) {
            cslot = stm_fetch_chunk(c, e, aligned, now);
            fetched = 1;
            st64le(STM_RR, (idx + 1) & 3);
            if (cslot < 0) { stm_conn_close(c); }
          }
          if (cslot >= 0 && ld64le(c) >= 0) {
            let m = L_STRM_CMETA + cslot * STRM_CMETA_SZ;
            let dlen = ld64le(m + 24);
            let in_off = pos - aligned;
            if (in_off >= dlen) {
              stm_conn_close(c);
            } else {
              let avail = dlen - in_off;
              let want = rend - pos + 1;
              let to_send = avail < want ? avail : want;
              let cbase = L_STRM_CDATA + cslot * SUP_CHUNK;
              while (to_send > 0) {
                let slice = to_send > 65536 ? 65536 : to_send;
                let nw = c_send(fd, @mem(cbase + in_off, slice), slice, STRM_MSG_NOSIG);
                if (nw > 0) {
                  pos += nw;
                  in_off += nw;
                  to_send -= nw;
                  st64le(c + 48, pos);
                  st64le(c + 80, now);
                } else if (nw == 0) {
                  stm_conn_close(c);
                  break;
                } else {
                  let er = stm_errno();
                  if (er == STRM_EINTR) { continue; }
                  if (er == STRM_EAGAIN) { break; }
                  stm_conn_close(c);
                  break;
                }
              }
              if (ld64le(c) >= 0 && pos > rend) { stm_conn_close(c); }
            }
          }
        }
      }
    }
    step += 1;
  }

  // 5. Return to home DC & trim transient workspaces when all stream sockets finish
  let nact = stm_has_active_conns();
  if (nact == 0 && ld64le(STM_HOME_NEED) == 1) {
    st64le(STM_HOME_NEED, 0);
    if (ld64le(SUP_PH) == 1 && ld64le(SUP_APINIT) == 1) {
      ap_go_home(0, 0, 0, 0);
    }
    sup_trim_mem();
  }
  return nact > 0 ? 2 : 0;
}

// Fill L_POLL slots starting at index 1 (slot 0 is stdin, filled by tgw_main). Returns total nfds (1..7).
func stm_poll_fill(base_off) {
  let nfds = 1;
  let tfd = tg_fd();
  if (tfd >= 0) {
    let o = base_off + nfds * 8;
    st32le(o, tfd); mem[o + 4] = 1; mem[o + 5] = 0; mem[o + 6] = 0; mem[o + 7] = 0;
    nfds += 1;
  }
  if (stm_is_ready() == 0) { return nfds; }
  let lfd = ld64le(STM_LFD);
  if (lfd >= 0) {
    let o = base_off + nfds * 8;
    st32le(o, lfd); mem[o + 4] = 1; mem[o + 5] = 0; mem[o + 6] = 0; mem[o + 7] = 0;
    nfds += 1;
  }
  let i = 0;
  while (i < STRM_CONN_N && nfds < 8) {
    let c = L_STRM_CONN + i * STRM_CONN_SZ;
    let cfd = ld64le(c);
    if (cfd >= 0) {
      let st = ld64le(c + 8);
      let ev = st == 1 ? 1 : 4;   // POLLIN while reading request, POLLOUT while writing header/body
      let o = base_off + nfds * 8;
      st32le(o, cfd); mem[o + 4] = ev; mem[o + 5] = 0; mem[o + 6] = 0; mem[o + 7] = 0;
      nfds += 1;
    }
    i += 1;
  }
  return nfds;
}

// ---- NDJSON op: telegram.streamMedia({ attachmentId }) ----
func arg_stream_media(ao, al) {
  let att_id = arg_pos_int(ao, al, sp_mk(K_ATTID1.off, K_ATTID1.len), sp_mk(K_ATTID2.off, K_ATTID2.len));
  if (att_id < 1 || att_id >= 0x1000000000000) { return -1; }
  return att_id;
}

func op_stream_media(id_o, id_l, ops, asp) {
  let op_o = ops >> 32; let op_l = ops & 0xFFFFFFFF;
  let ao = asp >> 32; let al = asp & 0xFFFFFFFF;
  let att_id = arg_stream_media(ao, al);
  if (att_id < 1) { return reply_bad_args(id_o, id_l, op_o, op_l); }

  let now = now_ms();
  if (tgw_db_bridge::db_att_get(att_id) != 1) {
    return reply_domain(id_o, id_l, T_DL_NOATT.off, T_DL_NOATT.len);
  }

  // 1. Fast path: valid cached file in attachments-spool -> mode: "file"
  let cur_p = ld64le(OB_APATH);
  if (cur_p != 0 && sp_len(cur_p) > 0) {
    let po = sp_off(cur_p); let pl = sp_len(cur_p);
    let st = sup_safe_cached_file(po, pl);
    if (st == -2) { return reply_domain(id_o, id_l, T_DL_DISK.off, T_DL_DISK.len); }
    if (st >= 0) {
      let rl = ld64le(L_WC + 36856);
      let mi = ld64le(OB_AMIME);
      let fn = ld64le(OB_AFNAME);
      if (fn == 0 || sp_len(fn) <= 0) { fn = sup_basename_off(L_TMP1, rl); }
      sup_set_dl_meta(st, mi, fn);
      let rmi = ld64le(OB_DL_MIME);
      let rfn = ld64le(OB_DL_FNAME);
      let p = ap_cd(rp_begin(id_o, id_l), R_OK_SM_F.off, R_OK_SM_F.len);
      p = ap_i(p, att_id);
      p = ap_cd(p, R_OK_DL2.off, R_OK_DL2.len);
      p = ap_jstr(p, L_TMP1, rl);
      p = ap_cd(p, R_OK_DL3.off, R_OK_DL3.len);
      p = ap_jstr(p, sp_off(rmi), sp_len(rmi));
      p = ap_cd(p, R_OK_DL4.off, R_OK_DL4.len);
      p = ap_jstr(p, sp_off(rfn), sp_len(rfn));
      p = ap_cd(p, R_OK_DL5.off, R_OK_DL5.len);
      p = ap_i(p, ld64le(OB_DL_SZ));
      return rp_send(ap_cd(p, E_END2.off, E_END2.len));
    }
  }

  // 2. Stream path: require connected Telegram account
  if (ld64le(SUP_PH) == 0) { sup_boot(now); }
  if (ld64le(SUP_PH) != 1 || ld64le(SUP_APINIT) != 1) {
    return reply_domain(id_o, id_l, T_NOT_CONN.off, T_NOT_CONN.len);
  }
  // Re-load DB row if sup_boot ran (sup_boot may have touched L_OB_REC/L_OB_STR)
  if (tgw_db_bridge::db_att_get(att_id) != 1) {
    return reply_domain(id_o, id_l, T_DL_NOATT.off, T_DL_NOATT.len);
  }

  let port = stm_ensure_server();
  if (port < 1) { return reply_domain(id_o, id_l, T_SM_BIND.off, T_SM_BIND.len); }

  let fsize = ld64le(OB_ASIZE);
  let loc_len = sup_decode_loc(ld64le(OB_ATT_LOC), STM_LOC_TMP);
  if (loc_len < 0 || fsize <= 0) {
    let rr = sup_refresh_att_loc(att_id);
    if (rr > 0) {
      fsize = ld64le(OB_ASIZE);
      loc_len = sup_decode_loc(ld64le(OB_ATT_LOC), STM_LOC_TMP);
    }
  }
  if (fsize > STRM_MAX_SZ) { return reply_domain(id_o, id_l, T_SM_BIG.off, T_SM_BIG.len); }
  if (fsize <= 0) { return reply_domain(id_o, id_l, T_SM_NOSZ.off, T_SM_NOSZ.len); }
  if (loc_len < 24 || loc_len > 280) { return reply_domain(id_o, id_l, T_DL_NOLOC.off, T_DL_NOLOC.len); }

  let slot = stm_reg_add(att_id, fsize, loc_len, now_ms());
  if (slot < 0) { return reply_domain(id_o, id_l, T_SM_BIND.off, T_SM_BIND.len); }

  let e = L_STRM_ENT + slot * STRM_ENT_SZ;
  let ext_o = e + 320; let ext_l = ld64le(e + 56);

  // Build streamUrl: http://127.0.0.1:<port>/tg-stream/<64-hex-token>/<att_id>.<ext>
  let u = STM_URL_TMP;
  u = ap_cd(u, ST_URL1.off, ST_URL1.len);
  u = ap_i(u, port);
  u = ap_cd(u, ST_PFX.off, ST_PFX.len);
  u = ap_mem(u, e + 128, 64);
  mem[u] = 47; u += 1;
  u = ap_i(u, att_id);
  mem[u] = 46; u += 1;
  u = ap_mem(u, ext_o, ext_l);
  let ulen = u - STM_URL_TMP;

  // Resolve fileName (OB_AFNAME or fallback tg_att_<id>.<ext>)
  let fn = ld64le(OB_AFNAME);
  let fn_o = sp_off(fn); let fn_l = sp_len(fn);
  if (fn_o <= 0 || fn_l <= 0) {
    let fb = STM_URL_TMP + 256;
    let fp = ap_cd(fb, ST_FN_PFX.off, ST_FN_PFX.len);
    fp = ap_i(fp, att_id);
    mem[fp] = 46; fp += 1;
    fp = ap_mem(fp, ext_o, ext_l);
    fn_o = fb; fn_l = fp - fb;
  }

  let p = ap_cd(rp_begin(id_o, id_l), R_OK_SM_S.off, R_OK_SM_S.len);
  p = ap_i(p, att_id);
  p = ap_cd(p, R_OK_SM_U.off, R_OK_SM_U.len);
  p = ap_jstr(p, STM_URL_TMP, ulen);
  p = ap_cd(p, R_OK_DL3.off, R_OK_DL3.len);
  p = ap_jstr(p, e + 192, ld64le(e + 48));
  p = ap_cd(p, R_OK_DL4.off, R_OK_DL4.len);
  p = ap_jstr(p, fn_o, fn_l);
  p = ap_cd(p, R_OK_DL5.off, R_OK_DL5.len);
  p = ap_i(p, fsize);
  return rp_send(ap_cd(p, E_END2.off, E_END2.len));
}
