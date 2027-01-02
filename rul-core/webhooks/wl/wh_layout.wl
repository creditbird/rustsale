// RS #732: Shared memory layout, constants, and byte/string/JSON utilities for `rsale-webhook-worker`.
// Included by rul-core/webhooks/wl/*.wl modules (compiled via wlc.ts to pure Compact .rul).
//
// Region budget (20/64 total across entire linked binary):
//   json.*   (4)  sha256.* (4)  tls.* (4)  sqlitx.* (4)
//   wh.mem   (u8:plain, initial 2 MiB, max 4 MiB)
//   wh.io    (u8:plain, initial 2 MiB, max 4 MiB)
//   wh.aux   (u8:plain, 64 KiB fixed scratch for ptr_mut FFI outputs)
//   wh.st    (i64:plain, 8192 words = 64 KiB)

const WH_MEM_INIT = 2097152;
const WH_MEM_MAX  = 4194304;
const WH_IO_INIT  = 2097152;
const WH_IO_MAX   = 4194304;
const WH_AUX_MAX  = 65536;
const WH_ST_MAX   = 8192;

// ---------------- wh.mem offsets (within 2 MiB initial) ----------------
const M_DATA_DIR   = 0x000000; // 4 KiB: --data-dir (NUL-terminated)
const M_DB_PATH    = 0x001000; // 4 KiB: <data_dir>/rsale.db
const M_AUDIT_PATH = 0x002000; // 4 KiB: <data_dir>/audit.jsonl
const M_CA_FILE    = 0x003000; // 4 KiB: RSALE_WEBHOOK_CA_FILE (optional)
const M_ARGV       = 0x004000; // 4 KiB: argv scratch
const M_TMP1       = 0x005000; // 16 KiB: general temp 1
const M_TMP2       = 0x009000; // 16 KiB: general temp 2
const M_TMP3       = 0x00D000; // 16 KiB: general temp 3
const M_TMP4       = 0x011000; // 16 KiB: general temp 4
const M_URL_MASK   = 0x015000; // 16 KiB: urlMasked build scratch
const M_REQ_ID     = 0x019000; // 4 KiB: raw JSON id token for NDJSON reply
const M_CRUD       = 0x01D000; // 16 KiB: create/update parsed field buffers
const M_JSON_REQ   = 0x021000; // 256 KiB: stdin NDJSON line accumulator
const M_JSON_RESP  = 0x061000; // 512 KiB: stdout NDJSON response builder
const M_MSG_ROW    = 0x0E1000; // 64 KiB: polled message row fields
const M_DELIV_STG  = 0x0F1000; // 64 KiB: transient delivery staging (url/secret/deliv_id/body)
const M_WH_CACHE   = 0x101000; // 256 KiB: 64 active webhooks * 4096 B (filters only, 0 url/secret)
const M_HTTP_SCR   = 0x141000; // 64 KiB: HTTP URL parser / host / port / path / headers scratch

const LINE_MAX = 250000;

// Sub-offsets inside M_CRUD (0x01D000..0x020FFF, 16 KiB)
const C_NAME     = 0x01D000; // 256 B
const C_CLIENT   = 0x01D100; // 256 B
const C_URL      = 0x01D200; // 2560 B
const C_SECRET   = 0x01DC00; // 1536 B (ALWAYS zeroized!)
const C_CHANNELS = 0x01E200; // 512 B
const C_ACC_IDS  = 0x01E400; // 1024 B
const C_CONV_IDS = 0x01E800; // 1024 B
const C_SNDR_IDS = 0x01EC00; // 2048 B
const C_PCODE    = 0x01F400; // 128 B
const C_LIST_CH  = 0x01F480; // 64 B

// Sub-offsets inside M_MSG_ROW (0x0E1000..0x0F0FFF)
const MR_CHAN  = 0x0E1000; // 32 B
const MR_KIND  = 0x0E1020; // 32 B
const MR_SUID  = 0x0E1040; // 256 B
const MR_SNAME = 0x0E1140; // 512 B
const MR_CTYPE = 0x0E1340; // 64 B
const MR_TS    = 0x0E1380; // 64 B
const MR_TEXT  = 0x0E1400; // 8192 B

// Sub-offsets inside M_DELIV_STG (0x0F1000..0x100FFF, 64 KiB)
const DS_URL    = 0x0F1000; // 2560 B (NUL-terminated)
const DS_SECRET = 0x0F1A00; // 1536 B (ALWAYS zeroized after use!)
const DS_DID    = 0x0F2000; // 128 B (X-RSale-Delivery value)
const DS_BODY   = 0x0F2080; // 56 KiB (JSON POST body)
const DS_BODY_CAP = 57344;

// Sub-offsets inside M_WH_CACHE slot (4096 B per slot)
const WC_STRIDE = 4096;
const WC_CHAN   = 0;    // 256 B
const WC_ACC    = 256;  // 1024 B
const WC_CONV   = 1280; // 1024 B
const WC_SNDR   = 2304; // 1664 B
const WC_PCODE  = 3968; // 128 B

// Sub-offsets inside M_HTTP_SCR (0x141000..0x150FFF)
const HS_HOST    = 0x141000; // 512 B (NUL-terminated)
const HS_PORT_S  = 0x141200; // 16 B (NUL-terminated)
const HS_PATH    = 0x141220; // 2560 B (path + query)
const HS_SIG     = 0x141C20; // 128 B (sha256=<64hex>)
const HS_HOSTHDR = 0x141CA0; // 640 B (Host header value)

// ---------------- wh.io offsets (within 2 MiB initial) ----------------
const IO_BATCH_BASE  = 0x000000; // 128 * 8192 = 1 MiB
const IO_BATCH_STRIDE = 8192;
const B_TEXT    = 0;    // 4096 B (UTF-8 safe <= 4000 B)
const B_CHAN    = 4096; // 32 B
const B_SUID    = 4128; // 256 B
const B_SNAME   = 4384; // 512 B
const B_TS      = 4896; // 64 B
const B_PCODE   = 4960; // 64 B
const B_MSG_IDS = 5024; // 50 * 8 = 400 B

const IO_RETRY_BASE   = 0x100000; // 32 * 16384 = 512 KiB
const IO_RETRY_STRIDE = 16384;
const R_DID  = 0;   // 128 B
const R_BODY = 128; // 16256 B
const R_BODY_CAP = 16256;

const IO_HTTP_TX    = 0x180000; // 128 KiB
const IO_HTTP_TX_CAP = 131072;
const IO_HTTP_RX    = 0x1A0000; // 64 KiB
const IO_HTTP_RX_CAP = 65536;
const IO_CHILD_BASE = 0x1B0000; // 4 * 16384 = 64 KiB (stores DID + BODY of in-flight children)
const IO_CHILD_STRIDE = 16384;

// ---------------- wh.aux offsets (64 KiB) ----------------
const AUX_POLL   = 0x0000; // 128 B (up to 16 struct pollfd)
const AUX_PIPE   = 0x0080; // 64 B (pipe2 fds[2], wstatus, child result 24B)
const AUX_NET    = 0x0100; // 512 B (hints 48, ai 48, sa 128, tv 16, opt 16, errno 8)
const AUX_HINTS  = 0x0100; // 48 B
const AUX_AI     = 0x0130; // 48 B
const AUX_SA     = 0x0160; // 128 B
const AUX_TV     = 0x01E0; // 16 B
const AUX_OPT    = 0x01F0; // 16 B
const AUX_STR    = 0x0200; // 4096 B
const AUX_IPBIN  = 0x1200; // 32 B
const AUX_SIGSET = 0x1220; // 128 B
const AUX_TPOLL  = 0x12A0; // 16 B (non-blocking webhooks.test pollfd; isolated from AUX_POLL)
const AUX_STAT   = 0x1300; // 256 B (struct statx scratch for atomic legacy DB migration)

// ---------------- wh.st indices (0..8191) ----------------
const ST_INIT          = 0;
const ST_DD_LEN        = 1;
const ST_DB_LEN        = 2;
const ST_AUDIT_LEN     = 3;
const ST_CA_LEN        = 4;
const ST_LOCK_FD       = 5;
const ST_DB_OPEN       = 6;
const ST_EXIT_NOW      = 7;
const ST_POLL_MS       = 8;
const ST_TIMEOUT_MS    = 9;
const ST_RETRY_CNT     = 10;
const ST_RETRY_D0      = 11;
const ST_RETRY_D1      = 12;
const ST_RETRY_D2      = 13;
const ST_WATERMARK     = 14;
const ST_DELIV_SEQ     = 15;
const ST_NOW_MS        = 16;
const ST_LAST_DB_MS    = 17;
const ST_REQ_ID_LEN    = 18;
const ST_RESP_LEN      = 19;
const ST_WH_COUNT      = 20;
const ST_WH_DIRTY      = 21;
const ST_HTTP_CODE     = 22;
const ST_HTTP_ERR      = 23;
const ST_HTTP_LAT_MS   = 24;
const ST_URL_IS_HTTPS  = 25;
const ST_URL_HOST_LEN  = 26;
const ST_URL_PORT      = 27;
const ST_URL_PORT_SLEN = 28;
const ST_URL_PATH_LEN  = 29;
const ST_URL_IS_V6     = 30;
const ST_TLS_CTX       = 31;
const ST_DS_URL_LEN    = 32;
const ST_DS_SEC_LEN    = 33;
const ST_DS_DID_LEN    = 34;
const ST_DS_BODY_LEN   = 35;
const ST_MR_ID         = 36;
const ST_MR_CONV_ID    = 37;
const ST_MR_ACC_ID     = 38;
const ST_MR_IS_GRP     = 39;
const ST_MR_CHAN_LEN   = 40;
const ST_MR_SUID_LEN   = 41;
const ST_MR_SNAME_LEN  = 42;
const ST_MR_CTYPE_LEN  = 43;
const ST_MR_TS_LEN     = 44;
const ST_MR_TEXT_LEN   = 45;
const ST_CRUD_NEW_ID   = 46;
const ST_ATT_CNT       = 47;

// CRUD parsed fields (st[128..199])
const CRUD_ID          = 128;
const CRUD_HAS_NAME    = 129;
const CRUD_NAME_LEN    = 130;
const CRUD_HAS_CLIENT  = 131;
const CRUD_CLIENT_LEN  = 132;
const CRUD_HAS_ENABLED = 133;
const CRUD_ENABLED     = 134;
const CRUD_HAS_URL     = 135;
const CRUD_URL_LEN     = 136;
const CRUD_HAS_SECRET  = 137;
const CRUD_SECRET_LEN  = 138;
const CRUD_CLR_SECRET  = 139;
const CRUD_HAS_CHAN    = 140;
const CRUD_CHAN_LEN    = 141;
const CRUD_HAS_ACC     = 142;
const CRUD_ACC_LEN     = 143;
const CRUD_HAS_INCGRP  = 144;
const CRUD_INCGRP      = 145;
const CRUD_HAS_CONV    = 146;
const CRUD_CONV_LEN    = 147;
const CRUD_HAS_SNDR    = 148;
const CRUD_SNDR_LEN    = 149;
const CRUD_HAS_PCODE   = 150;
const CRUD_PCODE_LEN   = 151;
const CRUD_HAS_DEB     = 152;
const CRUD_DEB         = 153;
const CRUD_HAS_MWAIT   = 154;
const CRUD_MWAIT       = 155;
const CRUD_LIST_EN     = 156; // -1=all, 0=disabled, 1=enabled
const CRUD_LIST_CH_LEN = 157;

// Active webhook cache table: 64 * 12 = 768 words [256..1023]
const MAX_WEBHOOKS  = 64;
const WH_META_BASE  = 256;
const WH_META_STRIDE = 12;
// +0 id, +1 min_msg_id, +2 inc_grp, +3 debounce_ms, +4 max_wait_ms,
// +5 ch_len, +6 acc_len, +7 conv_len, +8 sndr_len, +9 pcode_len

// Debounce batch table: 128 * 16 = 2048 words [1024..3071]
const MAX_BATCHES    = 128;
const MAX_BATCH_MSGS = 50;
const BATCH_META_BASE   = 1024;
const BATCH_META_STRIDE = 16;
// +0 used, +1 wid, +2 cid, +3 acc_id, +4 is_grp, +5 msg_cnt, +6 first_ms, +7 last_ms,
// +8 debounce_ms, +9 max_wait_ms, +10 text_len, +11 ch_len, +12 suid_len, +13 sname_len, +14 ts_len, +15 pcode_len

// Active delivery children: 4 * 16 = 64 words [3072..3135]
const MAX_CHILDREN = 4;
const CHILD_BASE   = 3072;
const CHILD_STRIDE = 16;
// +0 used, +1 pid, +2 pipe_rd, +3 wid, +4 attempt, +5 started_ms, +6 body_len, +7 did_len

// Retry queue: 32 * 16 = 512 words [3200..3711]
const MAX_RETRIES  = 32;
const RETRY_BASE   = 3200;
const RETRY_STRIDE = 16;
// +0 used, +1 wid, +2 attempt, +3 due_ms, +4 body_len, +5 did_len

// Scratch i64 slots for FFI out pointers [4000..4063]
const ST_AI_PTR   = 4000;
const ST_IP_W0    = 4002;
const ST_IP_W1    = 4003;
const ST_SOCK_LEN = 4004;

// Error code enum IDs (must match 11 fixed enum strings!)
const ERR_OK             = 0;
const ERR_SSRF_BLOCKED   = 1;
const ERR_DNS_FAILED     = 2;
const ERR_CONNECT_FAILED = 3;
const ERR_TLS_FAILED     = 4;
const ERR_TIMEOUT        = 5;
const ERR_HTTP_3XX       = 6;
const ERR_HTTP_4XX       = 7;
const ERR_HTTP_429       = 8;
const ERR_HTTP_5XX       = 9;
const ERR_IO_ERROR       = 10;

// JSON node kinds
const J_NULL   = 1;
const J_FALSE  = 2;
const J_TRUE   = 3;
const J_NUMBER = 4;
const J_STRING = 5;
const J_ARRAY  = 6;
const J_OBJECT = 7;

// ---------------- Basic Memory & String Helpers ----------------

func wh_now_ms() { return sys_clock(1) / 1000000; }
func wh_wall_ms() { return sys_clock(0) / 1000000; }

func m_zero(off, n) {
  let i = 0;
  while (i < n) { mem[off + i] = 0; i += 1; }
  return 0;
}

func m_cpy(dst, src, n) {
  let i = 0;
  while (i < n) { mem[dst + i] = mem[src + i]; i += 1; }
  return dst + n;
}

func m_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { mem[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func to_lo(c) { return (c >= 65 && c <= 90) ? (c + 32) : c; }

func m_eq_cd(off, len, coff, clen) {
  if (len != clen) { return 0; }
  let i = 0;
  while (i < len) {
    if (mem[off + i] != cd[coff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func m_eq_cd_ci(off, len, coff, clen) {
  if (len != clen) { return 0; }
  let i = 0;
  while (i < len) {
    if (to_lo(mem[off + i]) != to_lo(cd[coff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func m_pfx_cd(off, len, coff, clen) {
  if (len < clen) { return 0; }
  let i = 0;
  while (i < clen) {
    if (mem[off + i] != cd[coff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func m_pfx_cd_ci(off, len, coff, clen) {
  if (len < clen) { return 0; }
  let i = 0;
  while (i < clen) {
    if (to_lo(mem[off + i]) != to_lo(cd[coff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func m_ends_cd_ci(off, len, coff, clen) {
  if (len < clen) { return 0; }
  let b = off + len - clen;
  let i = 0;
  while (i < clen) {
    if (to_lo(mem[b + i]) != to_lo(cd[coff + i])) { return 0; }
    i += 1;
  }
  return 1;
}

func m_ap_i(dst, v) {
  let p = dst;
  let n = v;
  if (n < 0) {
    mem[p] = 45;
    p += 1;
    n = 0 - n;
  }
  if (n == 0) {
    mem[p] = 48;
    return p + 1;
  }
  let s = p;
  while (n > 0) {
    mem[p] = 48 + (n % 10);
    n = n / 10;
    p += 1;
  }
  let l = s;
  let r = p - 1;
  while (l < r) {
    let t = mem[l];
    mem[l] = mem[r];
    mem[r] = t;
    l += 1;
    r -= 1;
  }
  return p;
}

func hex_dig(v) { return (v < 10) ? (48 + v) : (87 + v); }

// Append JSON-escaped quoted string from mem[src..src+slen) into mem[dst..].
func m_ap_jstr(dst, src, slen) {
  let p = dst;
  mem[p] = 34; p += 1;
  let i = 0;
  while (i < slen) {
    let c = mem[src + i];
    if (c == 34) { mem[p] = 92; mem[p + 1] = 34; p += 2; }
    else if (c == 92) { mem[p] = 92; mem[p + 1] = 92; p += 2; }
    else if (c == 10) { mem[p] = 92; mem[p + 1] = 110; p += 2; }
    else if (c == 13) { mem[p] = 92; mem[p + 1] = 114; p += 2; }
    else if (c == 9)  { mem[p] = 92; mem[p + 1] = 116; p += 2; }
    else if (c == 8)  { mem[p] = 92; mem[p + 1] = 98; p += 2; }
    else if (c == 12) { mem[p] = 92; mem[p + 1] = 102; p += 2; }
    else if (c < 32) {
      mem[p] = 92; mem[p + 1] = 117; mem[p + 2] = 48; mem[p + 3] = 48;
      mem[p + 4] = hex_dig((c >> 4) & 15);
      mem[p + 5] = hex_dig(c & 15);
      p += 6;
    } else {
      mem[p] = c; p += 1;
    }
    i += 1;
  }
  mem[p] = 34;
  return p + 1;
}

// Append JSON-escaped quoted string from io[src..src+slen) into mem[dst..].
func m_ap_jstr_io(dst, src, slen) {
  let p = dst;
  mem[p] = 34; p += 1;
  let i = 0;
  while (i < slen) {
    let c = io[src + i];
    if (c == 34) { mem[p] = 92; mem[p + 1] = 34; p += 2; }
    else if (c == 92) { mem[p] = 92; mem[p + 1] = 92; p += 2; }
    else if (c == 10) { mem[p] = 92; mem[p + 1] = 110; p += 2; }
    else if (c == 13) { mem[p] = 92; mem[p + 1] = 114; p += 2; }
    else if (c == 9)  { mem[p] = 92; mem[p + 1] = 116; p += 2; }
    else if (c == 8)  { mem[p] = 92; mem[p + 1] = 98; p += 2; }
    else if (c == 12) { mem[p] = 92; mem[p + 1] = 102; p += 2; }
    else if (c < 32) {
      mem[p] = 92; mem[p + 1] = 117; mem[p + 2] = 48; mem[p + 3] = 48;
      mem[p + 4] = hex_dig((c >> 4) & 15);
      mem[p + 5] = hex_dig(c & 15);
      p += 6;
    } else {
      mem[p] = c; p += 1;
    }
    i += 1;
  }
  mem[p] = 34;
  return p + 1;
}

func aux_zero(off, n) {
  let i = 0;
  while (i < n) { aux[off + i] = 0; i += 1; }
  return 0;
}

func aux_st16le(off, v) {
  aux[off]     = v & 255;
  aux[off + 1] = (v >> 8) & 255;
  return 0;
}

func aux_st32le(off, v) {
  aux[off]     = v & 255;
  aux[off + 1] = (v >> 8) & 255;
  aux[off + 2] = (v >> 16) & 255;
  aux[off + 3] = (v >> 24) & 255;
  return 0;
}

func aux_st64le(off, v) {
  aux_st32le(off, v);
  aux_st32le(off + 4, v >> 32);
  return 0;
}

func aux_ld16le(off) { return aux[off] | (aux[off + 1] << 8); }

func aux_ld32le(off) {
  return aux[off] | (aux[off + 1] << 8) | (aux[off + 2] << 16) | (aux[off + 3] << 24);
}

func aux_ld32s(off) {
  let v = aux_ld32le(off);
  return (v >= 0x80000000) ? (v - 0x100000000) : v;
}

func aux_ld64le(off) { return aux_ld32le(off) | (aux_ld32le(off + 4) << 32); }

func io_st64le(off, v) {
  io[off]     = v & 255;
  io[off + 1] = (v >> 8) & 255;
  io[off + 2] = (v >> 16) & 255;
  io[off + 3] = (v >> 24) & 255;
  io[off + 4] = (v >> 32) & 255;
  io[off + 5] = (v >> 40) & 255;
  io[off + 6] = (v >> 48) & 255;
  io[off + 7] = (v >> 56) & 255;
  return 0;
}

func io_ld64le(off) {
  let lo = io[off] | (io[off + 1] << 8) | (io[off + 2] << 16) | (io[off + 3] << 24);
  let hi = io[off + 4] | (io[off + 5] << 8) | (io[off + 6] << 16) | (io[off + 7] << 24);
  return lo | (hi << 32);
}

// Compute safe UTF-8 truncation length <= max_len on io[off..off+len).
// Always trims any incomplete trailing multi-byte UTF-8 sequence (even when len == max_len).
func utf8_safe_len_io(off, len, max_len) {
  let n = (len > max_len) ? max_len : len;
  if (n <= 0) { return 0; }
  // Walk back over up to 3 trailing continuation bytes (10xxxxxx)
  let s = n - 1;
  let cont = 0;
  while (s > 0 && cont < 3 && (io[off + s] & 0xC0) == 0x80) {
    s -= 1;
    cont += 1;
  }
  let lead = io[off + s];
  let expected = 1;
  if (lead < 0x80) { expected = 1; }
  else if ((lead & 0xE0) == 0xC0) { expected = 2; }
  else if ((lead & 0xF0) == 0xE0) { expected = 3; }
  else if ((lead & 0xF8) == 0xF0) { expected = 4; }
  else { return s; } // orphan continuation byte
  if ((n - s) < expected) { return s; }
  return n;
}

// Format Unix epoch seconds into RFC3339 UTC "YYYY-MM-DDTHH:MM:SSZ" (20 bytes) at mem[dst..dst+20).
// Howard Hinnant civil-from-days algorithm (pure integer, zero libc tz dependency).
func fmt_rfc3339(dst, epoch_sec) {
  let secs = epoch_sec;
  if (secs < 0) { secs = 0; }
  let sod = secs % 86400;
  let z = (secs / 86400) + 719468;
  let era = (z >= 0 ? z : (z - 146096)) / 146097;
  let doe = z - era * 146097;
  let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  let y = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) { y += 1; }
  let hh = sod / 3600;
  let mm = (sod % 3600) / 60;
  let ss = sod % 60;

  mem[dst + 0]  = 48 + ((y / 1000) % 10);
  mem[dst + 1]  = 48 + ((y / 100) % 10);
  mem[dst + 2]  = 48 + ((y / 10) % 10);
  mem[dst + 3]  = 48 + (y % 10);
  mem[dst + 4]  = 45; // '-'
  mem[dst + 5]  = 48 + ((m / 10) % 10);
  mem[dst + 6]  = 48 + (m % 10);
  mem[dst + 7]  = 45; // '-'
  mem[dst + 8]  = 48 + ((d / 10) % 10);
  mem[dst + 9]  = 48 + (d % 10);
  mem[dst + 10] = 84; // 'T'
  mem[dst + 11] = 48 + ((hh / 10) % 10);
  mem[dst + 12] = 48 + (hh % 10);
  mem[dst + 13] = 58; // ':'
  mem[dst + 14] = 48 + ((mm / 10) % 10);
  mem[dst + 15] = 48 + (mm % 10);
  mem[dst + 16] = 58; // ':'
  mem[dst + 17] = 48 + ((ss / 10) % 10);
  mem[dst + 18] = 48 + (ss % 10);
  mem[dst + 19] = 90; // 'Z'
  return 20;
}

// Mask webhook URL from mem[src..src+slen) into mem[dst..].
// Rule: <scheme>://<host>[:<port>] + "/" if path is empty or "/" with no query/fragment;
// otherwise keep at most first segment (only if 1..16 chars) + "/…" (UTF-8 E2 80 A6).
// Never exposes path tokens beyond segment 1 or any query string.
func mask_url(src, slen, dst) {
  let i = 0;
  let scheme_end = -1;
  while (i + 2 < slen) {
    if (mem[src + i] == 58 && mem[src + i + 1] == 47 && mem[src + i + 2] == 47) {
      scheme_end = i + 3;
      break;
    }
    i += 1;
  }
  if (scheme_end < 0) { return 0; }
  // Find end of authority (first '/', '?', or '#')
  let auth_end = scheme_end;
  while (auth_end < slen) {
    let c = mem[src + auth_end];
    if (c == 47 || c == 63 || c == 35) { break; }
    auth_end += 1;
  }
  // Copy <scheme>://<host>[:<port>] (strip userinfo if any somehow present)
  let p = m_cpy(dst, src, auth_end);
  if (auth_end >= slen) {
    mem[p] = 47;
    return (p + 1) - dst;
  }
  // Check if remaining is strictly "/" with no query/fragment
  if (auth_end + 1 == slen && mem[src + auth_end] == 47) {
    mem[p] = 47;
    return (p + 1) - dst;
  }
  // Check first path segment (if starts with '/')
  if (mem[src + auth_end] == 47) {
    let seg_start = auth_end + 1;
    let seg_end = seg_start;
    while (seg_end < slen) {
      let c = mem[src + seg_end];
      if (c == 47 || c == 63 || c == 35) { break; }
      seg_end += 1;
    }
    let seg_len = seg_end - seg_start;
    if (seg_len >= 1 && seg_len <= 16) {
      mem[p] = 47; p += 1;
      p = m_cpy(p, src + seg_start, seg_len);
    }
  }
  // Append "/…" (0x2F 0xE2 0x80 0xA6)
  mem[p] = 47;
  mem[p + 1] = 0xE2;
  mem[p + 2] = 0x80;
  mem[p + 3] = 0xA6;
  return (p + 4) - dst;
}
