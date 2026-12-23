module em_mime;
cap FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3: Pure-Rul RFC 5322 / RFC 2047 / MIME Parser, HTML-to-text, Base64/QP decoder,
// SHA-256 deduplicated attachment spooler (O_NOFOLLOW, <= 25 MiB, relative path attachments-spool/<sha>.<ext>),
// and outbound multipart/mixed MIME builder into smtp.body.

region mem "em.mem" 0 u8 33554432 import;
region io "em.io" 1 u8 50331648 import;
region aux "em.aux" 2 u8 65536 import;
region st "em.st" 3 i64 8192 import;
region sha_msg "sha256.msg" 4 u8 67108864 import;
region sha_key "sha256.key" 5 u8 65536 import;
region sha_out "sha256.out" 6 u8 4096 import;
region sha_st "sha256.state" 7 i64 256 import;
region smtp_cfg "smtp.cfg" 8 u8 65536 import;
region smtp_body "smtp.body" 9 u8 25165824 import;
region smtp_meta "smtp.meta" 10 i64 128 import;

import sha256::init(0) @sha_msg,sha_key,sha_out,sha_st;
import sha256::digest_hex(3) @sha_msg,sha_out,sha_st;
import smtp::set_content_type(2) @smtp_meta;

ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_fstat "libc.so.6" "fstat" (i, mut) -> i32;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_getrandom "libc.so.6" "getrandom" (mut, i, i) -> i64;

data K_FROM str "from";
data K_TO str "to";
data K_CC str "cc";
data K_REPLY_TO str "reply-to";
data K_SUBJECT str "subject";
data K_MSG_ID str "message-id";
data K_IN_REPLY_TO str "in-reply-to";
data K_REFERENCES str "references";
data K_DATE str "date";
data K_CTYPE str "content-type";
data K_CTE str "content-transfer-encoding";
data K_CDISP str "content-disposition";
data K_RE str "re:";
data K_FWD str "fwd:";
data K_FW str "fw:";
data K_BASE64 str "base64";
data K_QP str "quoted-printable";
data K_MULTIPART str "multipart/";
data K_TEXT_PLAIN str "text/plain";
data K_TEXT_HTML str "text/html";
data K_BOUNDARY str "boundary=";
data K_FILENAME str "filename=";
data K_NAME str "name=";
data K_ATTACHMENT str "attachment";
data K_SPOOL_REL str "attachments-spool/";
data K_BIN_EXT str "bin";
data K_IMG_PFX str "image/";
data K_VID_PFX str "video/";
data K_AUD_PFX str "audio/";
data K_TYPE_IMAGE str "image";
data K_TYPE_VIDEO str "video";
data K_TYPE_AUDIO str "audio";
data K_TYPE_FILE str "file";
data K_DEF_MIME str "application/octet-stream";
data K_DEF_FNAME str "attachment.bin";
data K_HEX str "0123456789abcdef";
data K_B64_ALPHA str "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
data K_MP_CT_PFX str "multipart/mixed; boundary=\"----=_RSaleEmail_";
data K_MP_BND_PFX str "----=_RSaleEmail_";
data K_MP_TXT_HDR str "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n";
data K_MP_ATT_1 str "Content-Type: ";
data K_MP_ATT_2 str "; name=\"";
data K_MP_ATT_3 str "\"\r\nContent-Disposition: attachment; filename=\"";
data K_MP_ATT_4 str "\"\r\nContent-Transfer-Encoding: base64\r\n\r\n";
data K_STYLE str "style";
data K_SCRIPT str "script";
data K_BR str "br";
data K_AMP str "amp;";
data K_LT str "lt;";
data K_GT str "gt;";
data K_QUOT str "quot;";
data K_NBSP str "nbsp;";
data K_APOS str "#39;";

include "em_layout.wl";

// Header buffer scratch inside M_MIME_HDRS (128 KiB):
//   [0x12F000 .. 0x147000) parsed header storage (allocated linearly)
//   [0x147000 .. 0x14F000) temp header line / boundary scratch (32 KiB)
const MH_CUR = 0x12F000;
const MH_LIM = 0x147000;
const MH_LINE = 0x147000;      // 16 KiB unfolded header line scratch
const MH_TMP = 0x14B000;       // 16 KiB small scratch (boundary0, boundary1, filenames)
const MH_BND0 = 0x14B000;      // 256 B top-level boundary
const MH_BND1 = 0x14B100;      // 256 B nested boundary
const MH_CT0 = 0x14B200;       // 512 B top-level Content-Type
const MH_CT1 = 0x14B400;       // 512 B part Content-Type
const MH_CD1 = 0x14B600;       // 512 B part Content-Disposition
const MH_FN1 = 0x14B800;       // 512 B part filename
const MH_FN2 = 0x14BA00;       // 512 B decoded filename
const MH_HTML_TMP = 0x14BC00;  // 13 KiB unused, we use M_DYNAMIC for large decode buffers

// State words inside em.st[80..120) for internal MIME parser cursors
const MS_HDR_POS = 80;
const MS_HAS_PLAIN = 81;
const MS_HAS_HTML = 82;
const MS_TOP_CTE = 83;
const MS_TOP_CT_LEN = 84;
const MS_TOP_IS_MP = 85;
const MS_TOP_BND_LEN = 86;
const MS_TOP_IS_HTML = 87;

export func init() {
  sha256::init();
  return 0;
}

func hdr_alloc(n) {
  let p = st[MS_HDR_POS];
  if (n < 0 || p + n + 1 > MH_LIM) { return 0; }
  st[MS_HDR_POS] = p + n + 1;
  return p;
}

func att_alloc(n) {
  let p = st[PM_ATT_STR_POS];
  if (n < 0 || p + n + 1 > M_MIME_ATTS + 131072) { return 0; }
  st[PM_ATT_STR_POS] = p + n + 1;
  return p;
}

func hex_val(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 65 && c <= 70) { return c - 55; }
  if (c >= 97 && c <= 102) { return c - 87; }
  return -1;
}

func b64_val(c) {
  if (c >= 65 && c <= 90) { return c - 65; }
  if (c >= 97 && c <= 122) { return c - 71; }
  if (c >= 48 && c <= 57) { return c + 4; }
  if (c == 43) { return 62; }
  if (c == 47) { return 63; }
  return -1;
}

// Decodes base64 bytes from io[io_off..io_off+io_len) into mem[dst_off..dst_off+dst_cap), ignoring whitespace.
func b64_dec_io_to_mem(io_off, io_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let q0 = 0; let q1 = 0; let q2 = 0; let q3 = 0;
  let qn = 0;
  let pad = 0;
  while (i < io_len) {
    let c = io[io_off + i];
    i += 1;
    if (c == 32 || c == 9 || c == 10 || c == 13) { continue; }
    if (c == 61) {
      if (qn == 2) { q2 = 0; qn = 3; pad += 1; }
      else if (qn == 3) { q3 = 0; qn = 4; pad += 1; }
      else { break; }
    } else {
      let v = b64_val(c);
      if (v < 0) { continue; }
      if (qn == 0) { q0 = v; }
      else if (qn == 1) { q1 = v; }
      else if (qn == 2) { q2 = v; }
      else { q3 = v; }
      qn += 1;
    }
    if (qn == 4) {
      if (op + 1 <= dst_cap) { mem[dst_off + op] = ((q0 << 2) | (q1 >> 4)) & 255; op += 1; }
      if (pad < 2 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q1 << 4) | (q2 >> 2)) & 255; op += 1; }
      if (pad < 1 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q2 << 6) | q3) & 255; op += 1; }
      qn = 0;
      if (pad > 0 || op >= dst_cap) { break; }
    }
  }
  return op;
}

// Decodes base64 bytes from mem[src_off..src_off+src_len) into mem[dst_off..dst_off+dst_cap).
func b64_dec_mem_to_mem(src_off, src_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let q0 = 0; let q1 = 0; let q2 = 0; let q3 = 0;
  let qn = 0;
  let pad = 0;
  while (i < src_len) {
    let c = mem[src_off + i];
    i += 1;
    if (c == 32 || c == 9 || c == 10 || c == 13) { continue; }
    if (c == 61) {
      if (qn == 2) { q2 = 0; qn = 3; pad += 1; }
      else if (qn == 3) { q3 = 0; qn = 4; pad += 1; }
      else { break; }
    } else {
      let v = b64_val(c);
      if (v < 0) { continue; }
      if (qn == 0) { q0 = v; }
      else if (qn == 1) { q1 = v; }
      else if (qn == 2) { q2 = v; }
      else { q3 = v; }
      qn += 1;
    }
    if (qn == 4) {
      if (op + 1 <= dst_cap) { mem[dst_off + op] = ((q0 << 2) | (q1 >> 4)) & 255; op += 1; }
      if (pad < 2 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q1 << 4) | (q2 >> 2)) & 255; op += 1; }
      if (pad < 1 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q2 << 6) | q3) & 255; op += 1; }
      qn = 0;
      if (pad > 0 || op >= dst_cap) { break; }
    }
  }
  return op;
}

// Decodes Quoted-Printable from io[io_off..io_off+io_len) into mem[dst_off..dst_off+dst_cap).
func qp_dec_io_to_mem(io_off, io_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  while (i < io_len && op < dst_cap) {
    let c = io[io_off + i];
    if (c == 61 && i + 1 < io_len) {
      let n1 = io[io_off + i + 1];
      if (n1 == 13 && i + 2 < io_len && io[io_off + i + 2] == 10) {
        i += 3;
        continue;
      }
      if (n1 == 10) {
        i += 2;
        continue;
      }
      if (i + 2 < io_len) {
        let h1 = hex_val(n1);
        let h2 = hex_val(io[io_off + i + 2]);
        if (h1 >= 0 && h2 >= 0) {
          mem[dst_off + op] = (h1 << 4) | h2;
          op += 1;
          i += 3;
          continue;
        }
      }
    }
    mem[dst_off + op] = c;
    op += 1;
    i += 1;
  }
  return op;
}

// RFC 2047 decoder: decodes =?charset?B|Q?text?= in mem[src_off..src_off+src_len) -> mem[dst_off..dst_off+dst_cap).
export func decode_rfc2047(src_off, src_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let prev_ew = 0;
  while (i < src_len && op < dst_cap) {
    // Skip whitespace between adjacent encoded-words
    if (prev_ew && (mem[src_off + i] == 32 || mem[src_off + i] == 9)) {
      let ws_end = i;
      while (ws_end < src_len && (mem[src_off + ws_end] == 32 || mem[src_off + ws_end] == 9)) { ws_end += 1; }
      if (ws_end + 1 < src_len && mem[src_off + ws_end] == 61 && mem[src_off + ws_end + 1] == 63) {
        i = ws_end;
      }
    }
    if (i + 7 < src_len && mem[src_off + i] == 61 && mem[src_off + i + 1] == 63) {
      // Find charset end '?'
      let q1 = i + 2;
      while (q1 < src_len && mem[src_off + q1] != 63 && q1 - (i + 2) < 32) { q1 += 1; }
      if (q1 + 2 < src_len && mem[src_off + q1] == 63 && mem[src_off + q1 + 2] == 63) {
        let enc = to_lo(mem[src_off + q1 + 1]);
        let pay_st = q1 + 3;
        let pay_en = pay_st;
        while (pay_en + 1 < src_len && !(mem[src_off + pay_en] == 63 && mem[src_off + pay_en + 1] == 61)) {
          pay_en += 1;
        }
        if (pay_en + 1 < src_len && mem[src_off + pay_en] == 63 && mem[src_off + pay_en + 1] == 61 && (enc == 98 || enc == 113)) {
          if (enc == 98) {
            let dl = b64_dec_mem_to_mem(src_off + pay_st, pay_en - pay_st, dst_off + op, dst_cap - op);
            op += dl;
          } else {
            let k = pay_st;
            while (k < pay_en && op < dst_cap) {
              let ch = mem[src_off + k];
              if (ch == 95) { mem[dst_off + op] = 32; op += 1; k += 1; }
              else if (ch == 61 && k + 2 < pay_en) {
                let h1 = hex_val(mem[src_off + k + 1]);
                let h2 = hex_val(mem[src_off + k + 2]);
                if (h1 >= 0 && h2 >= 0) { mem[dst_off + op] = (h1 << 4) | h2; op += 1; k += 3; }
                else { mem[dst_off + op] = ch; op += 1; k += 1; }
              } else { mem[dst_off + op] = ch; op += 1; k += 1; }
            }
          }
          i = pay_en + 2;
          prev_ew = 1;
          continue;
        }
      }
    }
    mem[dst_off + op] = mem[src_off + i];
    op += 1;
    i += 1;
    prev_ew = 0;
  }
  return op;
}

// Strips leading Re:/Fwd:/Fw: prefixes (case-insensitive, repeated) and outer whitespace.
export func normalize_subject(src_off, src_len, dst_off, dst_cap) {
  let st_i = 0;
  let en_i = src_len;
  while (st_i < en_i && (mem[src_off + st_i] <= 32)) { st_i += 1; }
  while (en_i > st_i && (mem[src_off + en_i - 1] <= 32)) { en_i -= 1; }
  let changed = 1;
  while (changed) {
    changed = 0;
    let rem = en_i - st_i;
    if (rem >= 3 && m_eq_ci_cd(src_off + st_i, 3, K_RE.off, K_RE.len)) {
      st_i += 3; changed = 1;
    } else if (rem >= 4 && m_eq_ci_cd(src_off + st_i, 4, K_FWD.off, K_FWD.len)) {
      st_i += 4; changed = 1;
    } else if (rem >= 3 && m_eq_ci_cd(src_off + st_i, 3, K_FW.off, K_FW.len)) {
      st_i += 3; changed = 1;
    }
    while (st_i < en_i && (mem[src_off + st_i] == 32 || mem[src_off + st_i] == 9)) { st_i += 1; }
  }
  let n = en_i - st_i;
  if (n > dst_cap) { n = dst_cap; }
  m_cpy(dst_off, src_off + st_i, n);
  return n;
}

// Case-insensitive substring search in mem[off..off+len) for cd[coff..coff+clen).
func m_find_ci_cd(off, len, coff, clen) {
  let i = 0;
  while (i + clen <= len) {
    if (m_eq_ci_cd(off + i, clen, coff, clen)) { return i; }
    i += 1;
  }
  return -1;
}

// Extract parameter value (e.g., boundary=, filename=, name=) from header span h_sp for param p_sp into mem[dst..dst+cap).
func extract_param(h_sp, p_sp, dst, cap) {
  let hoff = sp_off(h_sp); let hlen = sp_len(h_sp);
  let pname_off = sp_off(p_sp); let pname_len = sp_len(p_sp);
  let pos = m_find_ci_cd(hoff, hlen, pname_off, pname_len);
  if (pos < 0) { return 0; }
  let i = pos + pname_len;
  while (i < hlen && (mem[hoff + i] == 32 || mem[hoff + i] == 9)) { i += 1; }
  let quoted = 0;
  if (i < hlen && mem[hoff + i] == 34) { quoted = 1; i += 1; }
  let op = 0;
  while (i < hlen && op < cap) {
    let c = mem[hoff + i];
    if (quoted) {
      if (c == 34) { break; }
      if (c == 92 && i + 1 < hlen) { i += 1; c = mem[hoff + i]; }
    } else {
      if (c == 59 || c == 32 || c == 9 || c == 13 || c == 10) { break; }
    }
    mem[dst + op] = c;
    op += 1;
    i += 1;
  }
  return op;
}

// Extracts bare lowercase email address and optional display name from From header in mem[hoff..hoff+hlen).
func parse_from_addr(hoff, hlen) {
  let lt = -1;
  let gt = -1;
  let i = 0;
  while (i < hlen) {
    if (mem[hoff + i] == 60) { lt = i; }
    else if (mem[hoff + i] == 62 && lt >= 0) { gt = i; break; }
    i += 1;
  }
  let e_st = 0; let e_en = hlen;
  let n_st = 0; let n_en = 0;
  if (lt >= 0 && gt > lt) {
    e_st = lt + 1; e_en = gt;
    n_st = 0; n_en = lt;
  }
  while (e_st < e_en && mem[hoff + e_st] <= 32) { e_st += 1; }
  while (e_en > e_st && mem[hoff + e_en - 1] <= 32) { e_en -= 1; }
  let elen = e_en - e_st;
  if (elen > 320) { elen = 320; }
  let ep = hdr_alloc(elen);
  if (ep > 0) {
    i = 0;
    while (i < elen) { mem[ep + i] = to_lo(mem[hoff + e_st + i]); i += 1; }
    mem[ep + elen] = 0;
    st[PM_FROM_EMAIL] = sp_mk(ep, elen);
  }
  while (n_st < n_en && (mem[hoff + n_st] <= 32 || mem[hoff + n_st] == 34)) { n_st += 1; }
  while (n_en > n_st && (mem[hoff + n_en - 1] <= 32 || mem[hoff + n_en - 1] == 34)) { n_en -= 1; }
  if (n_en > n_st) {
    let dl = decode_rfc2047(hoff + n_st, n_en - n_st, M_TMP2, 512);
    let np = hdr_alloc(dl);
    if (np > 0) {
      m_cpy(np, M_TMP2, dl);
      mem[np + dl] = 0;
      st[PM_FROM_NAME] = sp_mk(np, dl);
    }
  }
  return 0;
}

// Cleans HTML text in mem[src..src+slen) into mem[dst..dst+dcap).
func strip_html_mem(src, slen, dst, dcap) {
  let i = 0;
  let op = 0;
  let in_skip = 0;
  while (i < slen && op < dcap) {
    let c = mem[src + i];
    if (c == 60) {
      // Tag
      let is_close = (i + 1 < slen && mem[src + i + 1] == 47) ? 1 : 0;
      let t_st = i + 1 + is_close;
      let t_en = t_st;
      while (t_en < slen && ((mem[src + t_en] >= 65 && mem[src + t_en] <= 90) || (mem[src + t_en] >= 97 && mem[src + t_en] <= 122))) { t_en += 1; }
      let tlen = t_en - t_st;
      if (m_eq_ci_cd(src + t_st, tlen, K_STYLE.off, K_STYLE.len) || m_eq_ci_cd(src + t_st, tlen, K_SCRIPT.off, K_SCRIPT.len)) {
        in_skip = is_close ? 0 : 1;
      } else if (!in_skip && (m_eq_ci_cd(src + t_st, tlen, K_BR.off, K_BR.len) || (is_close && tlen == 1 && to_lo(mem[src + t_st]) == 112))) {
        if (op > 0 && mem[dst + op - 1] != 10) { mem[dst + op] = 10; op += 1; }
      }
      while (i < slen && mem[src + i] != 62) { i += 1; }
      if (i < slen) { i += 1; }
      continue;
    }
    if (in_skip) { i += 1; continue; }
    if (c == 38 && i + 3 < slen) {
      if (m_eq_ci_cd(src + i + 1, 4, K_AMP.off, K_AMP.len)) { mem[dst + op] = 38; op += 1; i += 5; continue; }
      if (m_eq_ci_cd(src + i + 1, 3, K_LT.off, K_LT.len)) { mem[dst + op] = 60; op += 1; i += 4; continue; }
      if (m_eq_ci_cd(src + i + 1, 3, K_GT.off, K_GT.len)) { mem[dst + op] = 62; op += 1; i += 4; continue; }
      if (i + 5 < slen && m_eq_ci_cd(src + i + 1, 5, K_QUOT.off, K_QUOT.len)) { mem[dst + op] = 34; op += 1; i += 6; continue; }
      if (i + 5 < slen && m_eq_ci_cd(src + i + 1, 5, K_NBSP.off, K_NBSP.len)) { mem[dst + op] = 32; op += 1; i += 6; continue; }
      if (i + 4 < slen && m_eq_ci_cd(src + i + 1, 4, K_APOS.off, K_APOS.len)) { mem[dst + op] = 39; op += 1; i += 5; continue; }
    }
    if (c != 13) { mem[dst + op] = c; op += 1; }
    i += 1;
  }
  // Trim trailing whitespace
  while (op > 0 && mem[dst + op - 1] <= 32) { op -= 1; }
  return op;
}

// Writes decoded attachment bytes mem[data_off..data_off+data_len) to <data_dir>/attachments-spool/<sha256>.<ext>
// using O_CREAT|O_WRONLY|O_EXCL|O_NOFOLLOW|O_CLOEXEC (0600) for SHA-256 deduplication!
func spool_attachment(data_off, data_len, fn_off, fn_len) {
  let idx = st[PM_ATT_COUNT];
  if (idx >= PM_MAX_ATTS || data_len <= 0 || data_len > MAX_ATT_BYTES) { return -1; }
  // Ensure sha256.msg can hold data_len
  let cur_s = region_len(sha_msg);
  if (cur_s < data_len) { region_grow(sha_msg, data_len - cur_s); }
  let i = 0;
  while (i < data_len) { sha_msg[i] = mem[data_off + i]; i += 1; }
  if (sha256::digest_hex(0, data_len, 0) != 64) { return -2; }

  // Copy 64-char sha256 hex into att string pool
  let sha_p = att_alloc(64);
  if (sha_p == 0) { return -3; }
  i = 0;
  while (i < 64) { mem[sha_p + i] = sha_out[i]; i += 1; }
  mem[sha_p + 64] = 0;

  // Sanitize filename (strip path separators & control chars)
  let dfn_len = decode_rfc2047(fn_off, fn_len, MH_FN2, 240);
  if (dfn_len <= 0) {
    dfn_len = K_DEF_FNAME.len;
    m_ap_cd(MH_FN2, K_DEF_FNAME.off, K_DEF_FNAME.len);
  }
  let fn_p = att_alloc(dfn_len);
  if (fn_p == 0) { return -3; }
  let fnp_len = 0;
  i = 0;
  while (i < dfn_len) {
    let c = mem[MH_FN2 + i];
    if (c == 47 || c == 92 || c < 32) { c = 95; }
    mem[fn_p + fnp_len] = c;
    fnp_len += 1;
    i += 1;
  }
  mem[fn_p + fnp_len] = 0;

  // Extract safe extension from filename (last '.' with 1..8 alnum chars)
  let ext_off = 0;
  let ext_len = 0;
  let dot = -1;
  i = fnp_len - 1;
  while (i >= 0) {
    if (mem[fn_p + i] == 46) { dot = i; break; }
    i -= 1;
  }
  if (dot >= 0 && fnp_len - dot - 1 >= 1 && fnp_len - dot - 1 <= 8) {
    let ok = 1;
    let k = dot + 1;
    while (k < fnp_len) {
      let c = to_lo(mem[fn_p + k]);
      if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) { ok = 0; break; }
      mem[M_TMP2 + (k - dot - 1)] = c;
      k += 1;
    }
    if (ok) { ext_off = M_TMP2; ext_len = fnp_len - dot - 1; }
  }
  if (ext_len == 0) {
    m_ap_cd(M_TMP2, K_BIN_EXT.off, K_BIN_EXT.len);
    ext_off = M_TMP2; ext_len = K_BIN_EXT.len;
  }

  // Build relative path: attachments-spool/<sha256>.<ext>
  let rel_len = K_SPOOL_REL.len + 64 + 1 + ext_len;
  let rel_p = att_alloc(rel_len);
  if (rel_p == 0) { return -3; }
  let rp = m_ap_cd(rel_p, K_SPOOL_REL.off, K_SPOOL_REL.len);
  rp = m_cpy(rp, sha_p, 64);
  mem[rp] = 46; rp += 1;
  rp = m_cpy(rp, ext_off, ext_len);
  mem[rp] = 0;

  // Build absolute path in aux[AUX_STR..] for O_NOFOLLOW write (disjoint from mem[data_off]!)
  let dd_len = st[ST_DD_LEN];
  let ap = AUX_STR;
  i = 0;
  while (i < dd_len) { aux[ap + i] = mem[M_DATA_DIR + i]; i += 1; }
  ap += dd_len;
  aux[ap] = 47; ap += 1;
  i = 0;
  while (i < rel_len) { aux[ap + i] = mem[rel_p + i]; i += 1; }
  ap += rel_len;
  aux[ap] = 0;
  let abs_len = ap - AUX_STR;

  // Atomic exclusive create (0xA00C1 = O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC, 0600 = 0x180).
  // N2: If open fails, ONLY treat as SHA-256 dedup hit when statx(AT_SYMLINK_NOFOLLOW) confirms S_IFREG!
  let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA00C1, 0x180);
  if (fd >= 0) {
    c_fchmod(fd, 0x180);
    let sent = 0;
    while (sent < data_len) {
      let chunk = data_len - sent;
      if (chunk > 65536) { chunk = 65536; }
      let w = c_write(fd, @mem(data_off + sent, chunk), chunk);
      if (w <= 0) { break; }
      sent += w;
    }
    c_close(fd);
    if (sent != data_len) { return -4; }
  } else {
    // Copy path to mem[M_TMP2..] so nul path and mut statx buffer live in disjoint regions.
    let k = 0;
    while (k <= abs_len) { mem[M_TMP2 + k] = aux[AUX_STR + k]; k += 1; }
    aux_zero(AUX_STAT, 256);
    // AT_FDCWD=-100, AT_SYMLINK_NOFOLLOW=0x100 (256), STATX_TYPE|STATX_SIZE=0x201 (513)
    if (c_statx(-100, @mem(M_TMP2, abs_len + 1), 256, 513, @aux(AUX_STAT, 256)) != 0) {
      return -4;
    }
    let stx_mode = aux_ld16le(AUX_STAT + 28);
    if ((stx_mode & 0xF000) != 0x8000) {
      return -5;
    }
  }

  // Copy mime type (strip parameters after ';')
  let ct_len = 0;
  while (ct_len < 128 && mem[MH_CT1 + ct_len] != 0 && mem[MH_CT1 + ct_len] != 59 && mem[MH_CT1 + ct_len] > 32) {
    ct_len += 1;
  }
  let mime_p = 0;
  if (ct_len > 0) {
    mime_p = att_alloc(ct_len);
    i = 0;
    while (i < ct_len) { mem[mime_p + i] = to_lo(mem[MH_CT1 + i]); i += 1; }
    mem[mime_p + ct_len] = 0;
  } else {
    ct_len = K_DEF_MIME.len;
    mime_p = att_alloc(ct_len);
    m_ap_cd(mime_p, K_DEF_MIME.off, ct_len);
    mem[mime_p + ct_len] = 0;
  }

  // Determine attachment_type
  let t_off = K_TYPE_FILE.off; let t_len = K_TYPE_FILE.len;
  if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_IMG_PFX.off, K_IMG_PFX.len)) { t_off = K_TYPE_IMAGE.off; t_len = K_TYPE_IMAGE.len; }
  else if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_VID_PFX.off, K_VID_PFX.len)) { t_off = K_TYPE_VIDEO.off; t_len = K_TYPE_VIDEO.len; }
  else if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_AUD_PFX.off, K_AUD_PFX.len)) { t_off = K_TYPE_AUDIO.off; t_len = K_TYPE_AUDIO.len; }
  let type_p = att_alloc(t_len);
  m_ap_cd(type_p, t_off, t_len);
  mem[type_p + t_len] = 0;

  let slot = PM_ATT_BASE + idx * PM_ATT_STRIDE;
  st[slot + 0] = sp_mk(fn_p, fnp_len);
  st[slot + 1] = sp_mk(mime_p, ct_len);
  st[slot + 2] = sp_mk(type_p, t_len);
  st[slot + 3] = sp_mk(rel_p, rel_len);
  st[slot + 4] = data_len;
  st[slot + 5] = sp_mk(sha_p, 64);
  st[PM_ATT_COUNT] = idx + 1;
  return 0;
}

// Helper: find end of headers (blank line \r\n\r\n or \n\n) inside io[st_off..en_off). Returns body start offset in io.
func find_body_start(st_off, en_off) {
  let i = st_off;
  while (i < en_off) {
    if (i + 3 < en_off && io[i] == 13 && io[i + 1] == 10 && io[i + 2] == 13 && io[i + 3] == 10) { return i + 4; }
    if (i + 1 < en_off && io[i] == 10 && io[i + 1] == 10) { return i + 2; }
    i += 1;
  }
  return en_off;
}

// Parses CTE value in mem[voff..voff+vlen): 0=raw, 1=base64, 2=qp
func parse_cte(voff, vlen) {
  if (m_find_ci_cd(voff, vlen, K_BASE64.off, K_BASE64.len) >= 0) { return 1; }
  if (m_find_ci_cd(voff, vlen, K_QP.off, K_QP.len) >= 0) { return 2; }
  return 0;
}

// Processes a single leaf MIME part: headers in io[p_st..b_st), body in io[b_st..p_en).
// If nested multipart (depth == 0), recurses once into parse_multipart_parts.
func handle_mime_part(p_st, p_en, depth) {
  let b_st = find_body_start(p_st, p_en);
  let ct_len = 0;
  let cd_len = 0;
  let cte = 0;
  mem[MH_CT1] = 0;
  mem[MH_CD1] = 0;

  // Walk unfolded header lines in io[p_st..b_st)
  let pos = p_st;
  while (pos < b_st) {
    let ln = 0;
    while (pos < b_st) {
      let c = io[pos];
      pos += 1;
      if (c == 13) { continue; }
      if (c == 10) {
        if (pos < b_st && (io[pos] == 32 || io[pos] == 9)) {
          if (ln < 4090) { mem[MH_LINE + ln] = 32; ln += 1; }
          continue;
        }
        break;
      }
      if (ln < 4090) { mem[MH_LINE + ln] = c; ln += 1; }
    }
    if (ln == 0) { break; }
    let colon = 0;
    while (colon < ln && mem[MH_LINE + colon] != 58) { colon += 1; }
    if (colon >= ln) { continue; }
    let vst = colon + 1;
    while (vst < ln && (mem[MH_LINE + vst] == 32 || mem[MH_LINE + vst] == 9)) { vst += 1; }
    let vlen = ln - vst;
    if (m_eq_ci_cd(MH_LINE, colon, K_CTYPE.off, K_CTYPE.len)) {
      ct_len = vlen < 500 ? vlen : 500;
      m_cpy(MH_CT1, MH_LINE + vst, ct_len);
      mem[MH_CT1 + ct_len] = 0;
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTE.off, K_CTE.len)) {
      cte = parse_cte(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CDISP.off, K_CDISP.len)) {
      cd_len = vlen < 500 ? vlen : 500;
      m_cpy(MH_CD1, MH_LINE + vst, cd_len);
      mem[MH_CD1 + cd_len] = 0;
    }
  }

  let body_len = p_en - b_st;
  if (body_len <= 0) { return 0; }

  // Nested multipart? (depth == 0 -> recurse once with MH_BND1)
  if (depth == 0 && ct_len >= 10 && m_find_ci_cd(MH_CT1, ct_len, K_MULTIPART.off, K_MULTIPART.len) >= 0) {
    let bl = extract_param(sp_mk(MH_CT1, ct_len), sp_mk(K_BOUNDARY.off, K_BOUNDARY.len), MH_BND1, 200);
    if (bl > 0) {
      parse_multipart_body(b_st, p_en, sp_mk(MH_BND1, bl), 1);
      return 0;
    }
  }

  // Check if attachment: Content-Disposition has "attachment" OR filename=/name= present
  let fn_len = 0;
  if (cd_len > 0) { fn_len = extract_param(sp_mk(MH_CD1, cd_len), sp_mk(K_FILENAME.off, K_FILENAME.len), MH_FN1, 240); }
  if (fn_len == 0 && ct_len > 0) { fn_len = extract_param(sp_mk(MH_CT1, ct_len), sp_mk(K_NAME.off, K_NAME.len), MH_FN1, 240); }
  let is_att = 0;
  if (cd_len > 0 && m_find_ci_cd(MH_CD1, cd_len, K_ATTACHMENT.off, K_ATTACHMENT.len) >= 0) { is_att = 1; }
  let is_plain = (ct_len == 0 || m_find_ci_cd(MH_CT1, ct_len, K_TEXT_PLAIN.off, K_TEXT_PLAIN.len) >= 0) ? 1 : 0;
  let is_html = (ct_len > 0 && m_find_ci_cd(MH_CT1, ct_len, K_TEXT_HTML.off, K_TEXT_HTML.len) >= 0) ? 1 : 0;
  if (fn_len > 0 && !is_plain && !is_html) { is_att = 1; }

  if (is_att) {
    // B4: Strictly reject inbound attachments > MAX_ATT_BYTES (25 MiB = 26214400) across all 3 decode
    // branches (Base64, Quoted-Printable, raw 7bit/8bit/binary) — never write a truncated spool file or DB row!
    if (cte == 0) {
      if (body_len > MAX_ATT_BYTES) { return 0; }
      if (em_ensure_mem(M_DYNAMIC + body_len + 64) < 0) { return -1; }
      let k = 0;
      while (k < body_len) { mem[M_DYNAMIC + k] = io[b_st + k]; k += 1; }
      if (body_len > 0) { spool_attachment(M_DYNAMIC, body_len, MH_FN1, fn_len); }
      return 0;
    }
    let probe_cap = MAX_ATT_BYTES + 1;
    let est = body_len < probe_cap ? body_len : probe_cap;
    if (em_ensure_mem(M_DYNAMIC + est + 64) < 0) { return -1; }
    let dlen = 0;
    if (cte == 1) { dlen = b64_dec_io_to_mem(b_st, body_len, M_DYNAMIC, probe_cap); }
    else { dlen = qp_dec_io_to_mem(b_st, body_len, M_DYNAMIC, probe_cap); }
    if (dlen > MAX_ATT_BYTES) { return 0; }
    if (dlen > 0) { spool_attachment(M_DYNAMIC, dlen, MH_FN1, fn_len); }
    return 0;
  }

  // Decode text part
  let cap = 500000;
  if (is_plain && st[MS_HAS_PLAIN] == 0) {
    let dl = 0;
    if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
    else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
    else {
      dl = body_len < cap ? body_len : cap;
      let k = 0;
      while (k < dl) { mem[M_MIME_TEXT + k] = io[b_st + k]; k += 1; }
    }
    while (dl > 0 && (mem[M_MIME_TEXT + dl - 1] == 10 || mem[M_MIME_TEXT + dl - 1] == 13)) { dl -= 1; }
    st[PM_BODY_OFF] = M_MIME_TEXT;
    st[PM_BODY_LEN] = dl;
    st[MS_HAS_PLAIN] = 1;
  } else if (is_html && st[MS_HAS_PLAIN] == 0 && st[MS_HAS_HTML] == 0) {
    if (em_ensure_mem(M_DYNAMIC + cap + 64) == 0) {
      let dl = 0;
      if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_DYNAMIC, cap); }
      else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_DYNAMIC, cap); }
      else {
        dl = body_len < cap ? body_len : cap;
        let k = 0;
        while (k < dl) { mem[M_DYNAMIC + k] = io[b_st + k]; k += 1; }
      }
      let cl = strip_html_mem(M_DYNAMIC, dl, M_MIME_TEXT, cap);
      st[PM_BODY_OFF] = M_MIME_TEXT;
      st[PM_BODY_LEN] = cl;
      st[MS_HAS_HTML] = 1;
    }
  }
  return 0;
}

// Finds "--<boundary>" starting at or after pos in io[pos..en_off). Returns index of "--" or -1.
func find_boundary_io(pos, en_off, bnd_off, bnd_len) {
  let need = bnd_len + 2;
  let i = pos;
  while (i + need <= en_off) {
    if (io[i] == 45 && io[i + 1] == 45) {
      let ok = 1;
      let j = 0;
      while (j < bnd_len) {
        if (io[i + 2 + j] != mem[bnd_off + j]) { ok = 0; break; }
        j += 1;
      }
      if (ok) { return i; }
    }
    i += 1;
  }
  return -1;
}

func parse_multipart_body(b_st, p_en, bnd_sp, depth) {
  let bnd_off = sp_off(bnd_sp); let bnd_len = sp_len(bnd_sp);
  let cur = find_boundary_io(b_st, p_en, bnd_off, bnd_len);
  let parts = 0;
  while (cur >= 0 && parts < 32) {
    let after = cur + 2 + bnd_len;
    if (after + 1 < p_en && io[after] == 45 && io[after + 1] == 45) { break; }
    // Skip to end of boundary line
    while (after < p_en && io[after] != 10) { after += 1; }
    if (after < p_en && io[after] == 10) { after += 1; }
    let nxt = find_boundary_io(after, p_en, bnd_off, bnd_len);
    if (nxt < 0) { break; }
    // Trim trailing CRLF before boundary
    let part_end = nxt;
    if (part_end > after && io[part_end - 1] == 10) { part_end -= 1; }
    if (part_end > after && io[part_end - 1] == 13) { part_end -= 1; }
    handle_mime_part(after, part_end, depth);
    cur = nxt;
    parts += 1;
  }
  return 0;
}

func store_hdr_span(slot, src, len) {
  if (len <= 0) { return 0; }
  let n = len < 2048 ? len : 2048;
  let p = hdr_alloc(n);
  if (p == 0) { return 0; }
  m_cpy(p, src, n);
  mem[p + n] = 0;
  st[slot] = sp_mk(p, n);
  return 0;
}

// Main entry: parses raw RFC 5322 email stored at io[raw_off..raw_off+raw_len).
export func parse_raw_email(raw_off, raw_len) {
  st[MS_HDR_POS] = MH_CUR;
  st[PM_ATT_STR_POS] = M_MIME_ATTS;
  st[PM_ATT_COUNT] = 0;
  st[MS_HAS_PLAIN] = 0;
  st[MS_HAS_HTML] = 0;
  st[MS_TOP_CTE] = 0;
  st[MS_TOP_CT_LEN] = 0;
  st[MS_TOP_IS_MP] = 0;
  st[MS_TOP_BND_LEN] = 0;
  st[MS_TOP_IS_HTML] = 0;
  st[PM_FROM_EMAIL] = 0;
  st[PM_FROM_NAME] = 0;
  st[PM_TO] = 0;
  st[PM_CC] = 0;
  st[PM_REPLY_TO] = 0;
  st[PM_SUBJECT] = 0;
  st[PM_NORM_SUBJ] = 0;
  st[PM_MSG_ID] = 0;
  st[PM_IN_REPLY_TO] = 0;
  st[PM_REFERENCES] = 0;
  st[PM_DATE] = 0;
  st[PM_BODY_OFF] = M_MIME_TEXT;
  st[PM_BODY_LEN] = 0;

  let en = raw_off + raw_len;
  let b_st = find_body_start(raw_off, en);

  // Parse top-level unfolded headers
  let pos = raw_off;
  while (pos < b_st) {
    let ln = 0;
    while (pos < b_st) {
      let c = io[pos];
      pos += 1;
      if (c == 13) { continue; }
      if (c == 10) {
        if (pos < b_st && (io[pos] == 32 || io[pos] == 9)) {
          if (ln < 8190) { mem[MH_LINE + ln] = 32; ln += 1; }
          continue;
        }
        break;
      }
      if (ln < 8190) { mem[MH_LINE + ln] = c; ln += 1; }
    }
    if (ln == 0) { break; }
    let colon = 0;
    while (colon < ln && mem[MH_LINE + colon] != 58) { colon += 1; }
    if (colon >= ln) { continue; }
    let vst = colon + 1;
    while (vst < ln && (mem[MH_LINE + vst] == 32 || mem[MH_LINE + vst] == 9)) { vst += 1; }
    let vlen = ln - vst;
    while (vlen > 0 && mem[MH_LINE + vst + vlen - 1] <= 32) { vlen -= 1; }
    if (m_eq_ci_cd(MH_LINE, colon, K_FROM.off, K_FROM.len)) {
      parse_from_addr(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_TO.off, K_TO.len)) {
      store_hdr_span(PM_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CC.off, K_CC.len)) {
      store_hdr_span(PM_CC, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_REPLY_TO.off, K_REPLY_TO.len)) {
      store_hdr_span(PM_REPLY_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_SUBJECT.off, K_SUBJECT.len)) {
      let dl = decode_rfc2047(MH_LINE + vst, vlen, M_TMP2, 2048);
      store_hdr_span(PM_SUBJECT, M_TMP2, dl);
      let nl = normalize_subject(M_TMP2, dl, M_TMP3, 2048);
      store_hdr_span(PM_NORM_SUBJ, M_TMP3, nl);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_MSG_ID.off, K_MSG_ID.len)) {
      store_hdr_span(PM_MSG_ID, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_IN_REPLY_TO.off, K_IN_REPLY_TO.len)) {
      store_hdr_span(PM_IN_REPLY_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_REFERENCES.off, K_REFERENCES.len)) {
      store_hdr_span(PM_REFERENCES, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_DATE.off, K_DATE.len)) {
      store_hdr_span(PM_DATE, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTYPE.off, K_CTYPE.len)) {
      let cl = vlen < 500 ? vlen : 500;
      m_cpy(MH_CT0, MH_LINE + vst, cl);
      mem[MH_CT0 + cl] = 0;
      st[MS_TOP_CT_LEN] = cl;
      if (m_find_ci_cd(MH_CT0, cl, K_MULTIPART.off, K_MULTIPART.len) >= 0) {
        st[MS_TOP_IS_MP] = 1;
        st[MS_TOP_BND_LEN] = extract_param(sp_mk(MH_CT0, cl), sp_mk(K_BOUNDARY.off, K_BOUNDARY.len), MH_BND0, 200);
      } else if (m_find_ci_cd(MH_CT0, cl, K_TEXT_HTML.off, K_TEXT_HTML.len) >= 0) {
        st[MS_TOP_IS_HTML] = 1;
      }
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTE.off, K_CTE.len)) {
      st[MS_TOP_CTE] = parse_cte(MH_LINE + vst, vlen);
    }
  }

  // Body decoding
  if (st[MS_TOP_IS_MP] == 1 && st[MS_TOP_BND_LEN] > 0) {
    parse_multipart_body(b_st, en, sp_mk(MH_BND0, st[MS_TOP_BND_LEN]), 0);
  } else {
    let body_len = en - b_st;
    if (body_len > 0) {
      let cap = 500000;
      let cte = st[MS_TOP_CTE];
      if (st[MS_TOP_IS_HTML] == 1) {
        if (em_ensure_mem(M_DYNAMIC + cap + 64) == 0) {
          let dl = 0;
          if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_DYNAMIC, cap); }
          else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_DYNAMIC, cap); }
          else {
            dl = body_len < cap ? body_len : cap;
            let k = 0;
            while (k < dl) { mem[M_DYNAMIC + k] = io[b_st + k]; k += 1; }
          }
          let cl = strip_html_mem(M_DYNAMIC, dl, M_MIME_TEXT, cap);
          st[PM_BODY_OFF] = M_MIME_TEXT;
          st[PM_BODY_LEN] = cl;
        }
      } else {
        let dl = 0;
        if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
        else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
        else {
          dl = body_len < cap ? body_len : cap;
          let k = 0;
          while (k < dl) { mem[M_MIME_TEXT + k] = io[b_st + k]; k += 1; }
        }
        while (dl > 0 && (mem[M_MIME_TEXT + dl - 1] == 10 || mem[M_MIME_TEXT + dl - 1] == 13)) { dl -= 1; }
        st[PM_BODY_OFF] = M_MIME_TEXT;
        st[PM_BODY_LEN] = dl;
      }
    }
  }
  return 0;
}

// Helper for outbound multipart/mixed attachment building into smtp.body (O_NOFOLLOW, <= 25 MiB).
// Reads attachment metadata from OB_ATT_PATH_SP, OB_ATT_FNAME_SP, OB_ATT_MIME_SP in em.st.
// Returns total smtp.body length (>0) on success, or <0 on error.
export func build_multipart_outbound(text_off, text_len) {
  let p_sp = st[OB_ATT_PATH_SP];
  let p_off = sp_off(p_sp);
  let p_len = sp_len(p_sp);
  if (p_len <= 0 || p_len > 3500) { return -1; }

  // Reject path traversal ".."
  let i = 0;
  while (i + 1 < p_len) {
    if (mem[p_off + i] == 46 && mem[p_off + i + 1] == 46) { return -2; }
    i += 1;
  }

  // Resolve into aux[AUX_STR..]: supports relative "attachments-spool/<file>" or "<data_dir>/attachments-spool/<file>"
  let ap = AUX_STR;
  if (mem[p_off] == 47) {
    // Must start with <data_dir>/attachments-spool/
    let dd_len = st[ST_DD_LEN];
    if (p_len <= dd_len + 1 + K_SPOOL_REL.len) { return -3; }
    i = 0;
    while (i < dd_len) { if (mem[p_off + i] != mem[M_DATA_DIR + i]) { return -3; } i += 1; }
    if (mem[p_off + dd_len] != 47) { return -3; }
    if (!m_pfx_cd(p_off + dd_len + 1, p_len - dd_len - 1, K_SPOOL_REL.off, K_SPOOL_REL.len)) { return -3; }
    i = 0;
    while (i < p_len) { aux[ap + i] = mem[p_off + i]; i += 1; }
    ap += p_len;
  } else {
    if (!m_pfx_cd(p_off, p_len, K_SPOOL_REL.off, K_SPOOL_REL.len)) { return -3; }
    let dd_len = st[ST_DD_LEN];
    i = 0;
    while (i < dd_len) { aux[ap + i] = mem[M_DATA_DIR + i]; i += 1; }
    ap += dd_len;
    aux[ap] = 47; ap += 1;
    i = 0;
    while (i < p_len) { aux[ap + i] = mem[p_off + i]; i += 1; }
    ap += p_len;
  }
  aux[ap] = 0;
  let abs_len = ap - AUX_STR;

  // Open with O_RDONLY|O_NOFOLLOW|O_CLOEXEC (0xA0000)
  let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA0000, 0);
  if (fd < 0) { return -4; }
  if (c_fstat(fd, @aux(AUX_STAT, 144)) != 0) { c_close(fd); return -5; }
  let mode = aux_ld32le(AUX_STAT + 24);
  if ((mode & 0xF000) != 0x8000) { c_close(fd); return -5; }
  let fsize = aux_ld64le(AUX_STAT + 48);
  if (fsize < 0 || fsize > MAX_ATT_BYTES) { c_close(fd); return -6; }

  // Read file into mem[M_DYNAMIC..]
  if (em_ensure_mem(M_DYNAMIC + fsize + 64) < 0) { c_close(fd); return -7; }
  let got = 0;
  while (got < fsize) {
    let rem = fsize - got;
    if (rem > 65536) { rem = 65536; }
    let r = c_read(fd, @mem(M_DYNAMIC + got, rem), rem);
    if (r <= 0) { break; }
    got += r;
  }
  c_close(fd);
  if (got != fsize) { return -8; }

  // Generate 16-hex random boundary suffix in aux[AUX_CRYPTO..AUX_CRYPTO+8)
  c_getrandom(@aux(AUX_CRYPTO, 8), 8, 0);
  let bnd_off = 40000;
  let bp = bnd_off;
  // Write Content-Type: multipart/mixed; boundary="----=_RSaleEmail_<16hex>" at smtp.cfg[40000..]
  i = 0;
  while (i < K_MP_CT_PFX.len) { smtp_cfg[bp + i] = cd[K_MP_CT_PFX.off + i]; i += 1; }
  bp += K_MP_CT_PFX.len;
  i = 0;
  while (i < 8) {
    let b = aux[AUX_CRYPTO + i];
    smtp_cfg[bp] = cd[K_HEX.off + ((b >> 4) & 15)];
    smtp_cfg[bp + 1] = cd[K_HEX.off + (b & 15)];
    bp += 2;
    i += 1;
  }
  smtp_cfg[bp] = 34; bp += 1;
  smtp::set_content_type(bnd_off, bp - bnd_off);

  // Boundary token sits inside smtp_cfg[bnd_off + 27 .. bp - 1) (length = K_MP_BND_PFX.len + 16)
  let btok_off = bnd_off + 27;
  let btok_len = K_MP_BND_PFX.len + 16;

  // Ensure smtp.body can hold text + headers + base64(fsize) * 1.4
  let est = text_len + ((fsize / 3 + 2) * 4) + ((fsize / 57 + 4) * 2) + 2048;
  if (est > 25165824) { return -9; }
  let bcur = region_len(smtp_body);
  if (bcur < est) { region_grow(smtp_body, est - bcur); }

  let pos = 0;
  // --<boundary>\r\n + text/plain header + text + \r\n
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
  i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
  smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
  i = 0; while (i < K_MP_TXT_HDR.len) { smtp_body[pos + i] = cd[K_MP_TXT_HDR.off + i]; i += 1; } pos += K_MP_TXT_HDR.len;
  i = 0; while (i < text_len) { smtp_body[pos + i] = mem[text_off + i]; i += 1; } pos += text_len;
  smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;

  // --<boundary>\r\n + attachment headers
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
  i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
  smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
  i = 0; while (i < K_MP_ATT_1.len) { smtp_body[pos + i] = cd[K_MP_ATT_1.off + i]; i += 1; } pos += K_MP_ATT_1.len;
  let m_sp = st[OB_ATT_MIME_SP];
  if (sp_len(m_sp) > 0) {
    let mo = sp_off(m_sp); let ml = sp_len(m_sp);
    i = 0; while (i < ml) { smtp_body[pos + i] = mem[mo + i]; i += 1; } pos += ml;
  } else {
    i = 0; while (i < K_DEF_MIME.len) { smtp_body[pos + i] = cd[K_DEF_MIME.off + i]; i += 1; } pos += K_DEF_MIME.len;
  }
  i = 0; while (i < K_MP_ATT_2.len) { smtp_body[pos + i] = cd[K_MP_ATT_2.off + i]; i += 1; } pos += K_MP_ATT_2.len;
  let f_sp = st[OB_ATT_FNAME_SP];
  let fo = sp_off(f_sp); let fl = sp_len(f_sp);
  if (fl > 0) {
    i = 0; while (i < fl) { let c = mem[fo + i]; smtp_body[pos + i] = (c == 34 || c == 13 || c == 10) ? 95 : c; i += 1; } pos += fl;
  } else {
    i = 0; while (i < K_DEF_FNAME.len) { smtp_body[pos + i] = cd[K_DEF_FNAME.off + i]; i += 1; } pos += K_DEF_FNAME.len;
  }
  i = 0; while (i < K_MP_ATT_3.len) { smtp_body[pos + i] = cd[K_MP_ATT_3.off + i]; i += 1; } pos += K_MP_ATT_3.len;
  if (fl > 0) {
    i = 0; while (i < fl) { let c = mem[fo + i]; smtp_body[pos + i] = (c == 34 || c == 13 || c == 10) ? 95 : c; i += 1; } pos += fl;
  } else {
    i = 0; while (i < K_DEF_FNAME.len) { smtp_body[pos + i] = cd[K_DEF_FNAME.off + i]; i += 1; } pos += K_DEF_FNAME.len;
  }
  i = 0; while (i < K_MP_ATT_4.len) { smtp_body[pos + i] = cd[K_MP_ATT_4.off + i]; i += 1; } pos += K_MP_ATT_4.len;

  // Base64 encode M_DYNAMIC[0..fsize) into smtp_body with 76-char CRLF line wrapping
  let si = 0;
  let col = 0;
  while (si < fsize) {
    let b0 = mem[M_DYNAMIC + si];
    let b1 = (si + 1 < fsize) ? mem[M_DYNAMIC + si + 1] : 0;
    let b2 = (si + 2 < fsize) ? mem[M_DYNAMIC + si + 2] : 0;
    let rem = fsize - si;
    smtp_body[pos] = cd[K_B64_ALPHA.off + ((b0 >> 2) & 63)];
    smtp_body[pos + 1] = cd[K_B64_ALPHA.off + (((b0 & 3) << 4) | ((b1 >> 4) & 15))];
    smtp_body[pos + 2] = rem >= 2 ? cd[K_B64_ALPHA.off + (((b1 & 15) << 2) | ((b2 >> 6) & 3))] : 61;
    smtp_body[pos + 3] = rem >= 3 ? cd[K_B64_ALPHA.off + (b2 & 63)] : 61;
    pos += 4;
    col += 4;
    if (col >= 76) {
      smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
      col = 0;
    }
    si += 3;
  }
  if (col > 0) { smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2; }

  // Closing boundary: --<boundary>--\r\n
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
  i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; smtp_body[pos + 2] = 13; smtp_body[pos + 3] = 10; pos += 4;
  return pos;
}
