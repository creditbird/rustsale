// RS #571 Wave 3: Shared memory layout, state slots, and byte/string utilities for `rsale-email-worker`.
// Included by all rul-core/email/wl/*.wl modules (compiled via wlc.ts to pure Compact .rul).
//
// Region budget (31/64 total across entire linked binary):
//   em.mem  (u8:plain, initial 2 MiB, grows on demand up to 32 MiB)
//   em.io   (u8:plain, initial 512 KiB, grows on demand up to 48 MiB)
//   em.aux  (u8:plain, 64 KiB fixed scratch for ptr_mut FFI outputs, stat, pollfd, GCM tags)
//   em.st   (i64:plain, 8192 words = 64 KiB state & IMAP multi-account slot table)

const EM_MEM_MAX = 33554432;
const EM_IO_MAX = 50331648;
const EM_AUX_MAX = 65536;
const EM_ST_MAX = 8192;

// ---------------- em.mem layout (initial 2 MiB = 0x200000) ----------------
const M_DATA_DIR = 0x000000;       // 4 KiB: --data-dir (NUL-terminated)
const M_SECRETS_DIR = 0x001000;    // 4 KiB: --secrets-dir (NUL-terminated)
const M_DB_PATH = 0x002000;        // 4 KiB: <data_dir>/rustsale.db
const M_SPOOL_DIR = 0x003000;      // 4 KiB: <data_dir>/attachments-spool
const M_CA_FILE = 0x004000;        // 4 KiB: RSALE_EMAIL_CA_FILE / RUSTSALE_SMTP_CA_FILE
const M_ARGV = 0x005000;           // 4 KiB: argv scratch
const M_TMP1 = 0x006000;           // 16 KiB: general temp 1
const M_TMP2 = 0x00A000;           // 16 KiB: general temp 2
const M_TMP3 = 0x00E000;           // 16 KiB: general temp 3
const M_PASS = 0x012000;           // 4 KiB: transient plaintext password (ALWAYS wiped after use!)
const M_REDACT = 0x013000;         // 16 KiB: 4 redaction needles (raw, b64, plain0, plain1)
const M_ERR = 0x017000;            // 16 KiB: error message scratch
const M_ERR_TMP = 0x01B000;        // 16 KiB: redaction swap buffer
const M_VAULT_SCR = 0x01F000;      // 16 KiB: vault key/nonce/aad/ct scratch (ALWAYS wiped!)
const M_TEST_CFG = 0x023000;       // 16 KiB: transient config for email.testConnection / email.save
const M_OUTBOX = 0x027000;         // 32 KiB: claimed outbox job strings
const M_JSON_REQ = 0x02F000;       // 512 KiB: NDJSON stdin accumulator (up to 512 KiB per line)
const M_JSON_RESP = 0x0AF000;      // 512 KiB: NDJSON stdout response/event builder
const M_MIME_HDRS = 0x12F000;      // 128 KiB: parsed inbound email headers (From/To/Cc/Subj/MsgId/IRT/Refs/etc)
const M_MIME_TEXT = 0x14F000;      // 512 KiB: parsed inbound plain/cleaned text body
const M_MIME_ATTS = 0x1CF000;      // 128 KiB: parsed inbound attachment metadata strings (up to 32 atts/inline)
const M_OAUTH = 0x1EF000;          // 34 KiB: Wave 4 OAuth2 PKCE state, config & token buffers (zeroized!)
const M_PROXY = 0x1F7800;          // 4 KiB: Wave 4 transient per-account proxy URL/secret (zeroized!)
const M_OUTREACH = 0x1F8800;       // 30 KiB: Wave 4 multi-account email outreach scratch
const M_UID_LIST = 0x200000;       // 64 KiB: IMAP UID list (up to 8192 i64 UIDs, LE)
const M_DYNAMIC = 0x210000;        // Remaining space up to 32 MiB (dynamic decode/HTML sanitize scratch)

const LINE_MAX = 500000;
const MAX_ATT_BYTES = 26214400;    // 25 MiB strict attachment limit
const MAX_HTML_BYTES = 2097152;    // 2 MiB strict HTML spool limit
const IMAP_UID_MAX = 8192;

// ---------------- em.io layout (initial 512 KiB = 0x80000) ----------------
const IO_IMAP_TX = 0x000000;       // 32 KiB: IMAP outbound command scratch
const IO_IMAP_RX = 0x008000;       // 64 KiB: IMAP line/response read scratch
const IO_IMAP_SLOT_BASE = 0x018000;// 16 slots * 8 KiB = 128 KiB per-slot IMAP read buffer
const IO_IMAP_SLOT_SZ = 8192;
const IO_RAW_EMAIL = 0x040000;     // Raw fetched email buffer (grows on demand up to 30 MiB!)

// ---------------- em.aux layout (64 KiB fixed scratch for ptr_mut FFI) ----------------
const AUX_POLL = 0x0000;           // 512 B: struct pollfd[32]
const AUX_STDIN_POLL = 0x01E0;     // 8 B (tail of AUX_POLL): non-blocking stdin pollfd for chunked IMAP yield
const AUX_STAT = 0x0200;           // 256 B: struct stat
const AUX_TM = 0x0300;             // 128 B: struct tm + time_t
const AUX_NET = 0x0400;            // 2 KiB: getaddrinfo hints/res/sockaddr/timeval
const AUX_CRYPTO = 0x0C00;         // 8 KiB: OpenSSL GCM ptr_mut outputs (outlen, tag, ciphertext/plaintext)
const AUX_STR = 0x2C00;            // 16 KiB: small path / env / NUL-terminated strings

// ---------------- em.st layout (i64 words, 0..8191) ----------------
const ST_INIT = 0;
const ST_DD_LEN = 1;
const ST_SDIR_LEN = 2;
const ST_SSTORE = 3;               // 0=keyring, 1=env, 2=file
const ST_DB_LEN = 4;
const ST_SPOOL_LEN = 5;
const ST_CA_LEN = 6;
const ST_DB_OPEN = 7;
const ST_SQL_INIT = 8;
const ST_EXIT_NOW = 9;
const ST_PID = 10;
const ST_LOCK_FD = 11;
const ST_NOW_MS = 12;
const ST_LAST_OB_MS = 13;
const ST_LAST_IMAP_SCAN_MS = 14;
const ST_ERR_CODE = 15;
const ST_ERR_LEN = 16;
const ST_RESP_LEN = 17;
const ST_VAULT_MK_OK = 18;
const ST_SYNCED_ACCS = 19;
const ST_FETCHED_MSGS = 20;
const ST_IMAP_MBOX_CNT = 21;
const ST_IMAP_UIDVAL = 22;
const ST_IMAP_LAST_UID = 23;
const ST_IMAP_TAG = 24;
const ST_MSG_SEQ = 25;
const ST_BACKFILLED_MSGS = 26;
const ST_BF_MODE = 27;             // 0=normal sync, 1=explicit backfillHtml
const ST_BF_LIMIT = 28;            // backfill UID limit (1..5000)
const ST_UIDLIST_SLOT = 29;        // IMAP slot index currently owning M_UID_LIST (-1 = none)
const ST_SYNC_RR_SLOT = 30;        // Round-robin cursor (0..14) for fair chunked IMAP sync

// Parsed inbound MIME metadata spans: packed (off | (len << 32))
const PM_FROM_EMAIL = 64;
const PM_FROM_NAME = 65;
const PM_TO = 66;
const PM_CC = 67;
const PM_REPLY_TO = 68;
const PM_SUBJECT = 69;
const PM_NORM_SUBJ = 70;
const PM_MSG_ID = 71;
const PM_IN_REPLY_TO = 72;
const PM_REFERENCES = 73;
const PM_DATE = 74;
const PM_BODY_OFF = 75;
const PM_BODY_LEN = 76;
const PM_ATT_COUNT = 77;
const PM_ATT_STR_POS = 78;
// RS #580 v2 parsed email metadata in em.st[96..112)
const PM_DATE_ISO = 96;            // span: ISO-8601 UTC YYYY-MM-DDTHH:MM:SS.000Z (or 0)
const PM_HTML_PATH = 97;           // span: "email-html-spool/<64hex>.html" (or 0)
const PM_HAS_HTML = 98;            // 0/1
const PM_IS_RICH_HTML = 99;        // 0/1
const PM_HAS_REMOTE_IMG = 100;     // 0/1
const PM_LIST_UNSUB = 101;         // span: first https:// or mailto: URL from List-Unsubscribe (or 0)
const PM_AUTH_SUMMARY = 102;       // span: "spf=...; dkim=...; dmarc=..." (or 0)
const PM_HTML_VERSION = 103;       // 2
// RS #609: Outbound forward/no-threading & multi-attachment (0..16) argument slots in em.st[112..130)
const ST_ARG_NO_THREAD = 112;      // 0/1: disable In-Reply-To, References & auto "Re: "
const ST_ARG_ATT_COUNT = 113;      // 0..16: number of staged attachment IDs
const ST_ARG_ATTS_MAX = 16;
const ST_ARG_ATTS_BASE = 114;      // 16 words [114..130): stagedAttachmentId spans (slot 0 mirrored to ST_ARG_ATT_SP)
// Per-attachment/inline parsed descriptors: up to 32 slots, 8 i64 words each at em.st[560..816)
//   +0: fname_sp, +1: mime_sp, +2: type_sp, +3: relpath_sp, +4: size_bytes, +5: sha_sp,
//   +6: inline_cid_sp, +7: is_inline (0/1)
const PM_ATT_BASE = 560;
const PM_ATT_STRIDE = 8;
const PM_MAX_ATTS = 32;

// Claimed outbox job descriptors in em.st[256..320)
const OB_JOB_SP = 256;
const OB_MSG_ID = 257;
const OB_CONV_ID = 258;
const OB_ACC_ID = 259;
const OB_TO_SP = 260;
const OB_SUBJ_SP = 261;
const OB_CC_SP = 262;
const OB_IRT_SP = 263;
const OB_REFS_SP = 264;
const OB_TEXT_SP = 265;
const OB_BATCH_SP = 266;
const OB_ATTEMPT = 267;
const OB_HAS_ATT = 268;
const OB_ATT_PATH_SP = 269;
const OB_ATT_FNAME_SP = 270;
const OB_ATT_MIME_SP = 271;
const OB_STR_POS = 272;
const OB_ATT_COUNT = 273;          // 0..16: number of attachments on claimed outbox job (-1 on overflow)
const OB_NO_THREAD = 274;          // 0/1: disableThreading persisted from content_json
const OB_ATTS_MAX = 16;
const OB_ATTS_STRIDE = 3;          // +0: path_sp, +1: fname_sp, +2: mime_sp
const OB_ATTS_BASE = 400;          // 16 * 3 = 48 words [400..448) (slot 0 mirrored to OB_ATT_PATH_SP/FNAME/MIME)
// Temp staged attachment validation descriptors in em.st[820..900): 16 * 5 = 80 words
//   +0: mtype_sp, +1: mime_sp, +2: fname_sp, +3: path_sp, +4: size_bytes
const ST_STG_BASE = 820;
const ST_STG_STRIDE = 5;

// Test/Save account config fields in em.st[320..400)
const CFG_ID = 320;
const CFG_SMTP_PORT = 321;
const CFG_SMTP_SEC = 322;          // 0=STARTTLS, 1=TLS, 2=NONE
const CFG_IMAP_EN = 323;
const CFG_IMAP_PORT = 324;
const CFG_IMAP_SEC = 325;          // 0=STARTTLS, 1=TLS, 2=NONE
const CFG_HOST_SP = 326;
const CFG_USER_SP = 327;
const CFG_PASS_SP = 328;
const CFG_FROM_EMAIL_SP = 329;
const CFG_FROM_NAME_SP = 330;
const CFG_IMAP_HOST_SP = 331;
const CFG_IMAP_USER_SP = 332;
const CFG_NAME_SP = 333;
const CFG_LABEL_SP = 334;
const CFG_COLOR_SP = 335;
const CFG_AUTH_TYPE_SP = 336;
const CFG_FOLDERS_SP = 337;
const CFG_SIG_SP = 338;
const CFG_HAS_PASS_ARG = 339;
const CFG_STR_POS = 340;
const CFG_IS_DEFAULT = 341;
const CFG_PROXY_SP = 342;
const CFG_RATE_SP = 343;
const CFG_HEALTH_SP = 344;
const CFG_LEGACY_SMTP_ID = 345;
const CFG_ENABLED = 346;
const CFG_PAUSED = 347;

// Wave 4 OAuth2 state slots in em.st[1024..1088)
const OA_ACTIVE = 1024;            // 0=idle, 1=listening for callback
const OA_PROVIDER = 1025;          // 1=oauth2_google, 2=oauth2_microsoft
const OA_LISTEN_FD = 1026;         // >=0 loopback TCP listener fd
const OA_PORT = 1027;              // ephemeral port bound on 127.0.0.1
const OA_EXPIRES_MS = 1028;        // monotonic deadline (start + 180000ms)
const OA_ATTEMPT_LEN = 1029;
const OA_STATE_LEN = 1030;
const OA_VERIFIER_LEN = 1031;
const OA_CHALLENGE_LEN = 1032;
const OA_REDIR_LEN = 1033;
const OA_LABEL_LEN = 1034;
const OA_COLOR_LEN = 1035;
const OA_PROXY_LEN = 1036;
const OA_CID_LEN = 1037;
const OA_CSEC_LEN = 1038;
const OA_AURL_LEN = 1039;
const OA_TURL_LEN = 1040;
const OA_TENANT_LEN = 1041;
const OA_EMAIL_LEN = 1042;
const OA_NAME_LEN = 1043;
const OA_CODE_LEN = 1044;
const OA_ACCESS_LEN = 1045;
const OA_REFRESH_LEN = 1046;
const OA_TOK_EXPIRES_AT = 1047;    // epoch seconds
const OA_URL_LEN = 1048;
const OA_LAST_ERR_CODE = 1049;
const OA_LAST_ACC_ID = 1050;
const OA_PEEK_HAS_TOK = 1051;
const OA_PEEK_EXP_AT = 1052;
const OA_SMTP_EXT_FD = 1053;

// Wave 4 OAuth2 sub-buffer offsets inside M_OAUTH (0x1EF000..0x1F7000)
const MO_ATTEMPT = 0x1EF000;       // 128 B
const MO_STATE = 0x1EF080;         // 128 B
const MO_VERIFIER = 0x1EF100;      // 256 B
const MO_CHALLENGE = 0x1EF200;     // 256 B
const MO_REDIR = 0x1EF300;         // 256 B
const MO_LABEL = 0x1EF400;         // 512 B
const MO_COLOR = 0x1EF600;         // 128 B
const MO_PROXY = 0x1EF680;         // 512 B
const MO_CID = 0x1EF880;           // 512 B
const MO_CSEC = 0x1EFA80;          // 512 B
const MO_AURL = 0x1EFC80;          // 512 B
const MO_TURL = 0x1EFE80;          // 512 B
const MO_TENANT = 0x1F0080;        // 256 B
const MO_EMAIL = 0x1F0180;         // 512 B
const MO_NAME = 0x1F0380;          // 256 B
const MO_CODE = 0x1F0480;          // 1024 B
const MO_URL = 0x1F0880;           // 2048 B
const MO_VAULT_JSON = 0x1F1080;    // 8192 B (ALWAYS wiped!)
const MO_ACCESS = 0x1F3080;        // 4096 B (ALWAYS wiped!)
const MO_REFRESH = 0x1F4080;       // 4096 B (ALWAYS wiped!)
const MO_HTTP = 0x1F5080;          // 8192 B (ALWAYS wiped!)

// Wave 4 Multi-Account Email Outreach tables in em.st[3072..4000)
const OR_ACC_CNT = 3072;
const OR_LEAD_CNT = 3073;
const OR_STRATEGY = 3074;          // 0=round_robin, 1=sticky
const OR_TPL_ID = 3075;
const OR_RR_CURSOR = 3076;
const OR_TPL_NAME_SP = 3077;
const OR_TPL_SUBJ_SP = 3078;
const OR_TPL_CONT_SP = 3079;
const OR_LEAD_NAME_SP = 3080;
const OR_LEAD_COMP_SP = 3081;
const OR_LEAD_EMAIL_SP = 3082;
const OR_LEAD_PHONE_SP = 3083;
const OR_DAY_OUT = 3084;
const OR_DAY_COLD = 3085;
const OR_DAY_FAIL = 3086;
const OR_ISO_SP = 3087;
const OR_ACC_IDS = 3100;           // up to 32 account IDs
const OR_ACC_BAD = 3140;           // up to 32 flags (1 = circuit broken / capped / disabled)
const OR_ACC_CB = 3180;            // up to 32 flags (1 = circuit broken during this run)
const OR_LEAD_IDS = 3220;          // up to 512 lead IDs

// Multi-account IMAP slot table in em.st[2048..2560): 16 slots * 32 words
const IMAP_MAX_SLOTS = 16;
const IMAP_SLOT_BASE = 2048;
const IMAP_SLOT_STRIDE = 32;
// Per-slot fields:
//   +0: active (0/1)
//   +1: acc_id
//   +2: fd (-1 if closed)
//   +3: tls_ctx (-1)
//   +4: tls_sess (-1)
//   +5: tls_active (0/1)
//   +6: state (0=disconnected, 1=connected, 2=in_idle, 3=backoff)
//   +7: last_sync_ms
//   +8: idle_since_ms
//   +9: backoff_until_ms
//   +10: rx_pos
//   +11: rx_end
//   +12: uidvalidity
//   +13: last_uid
//   +14: has_idle_cap (0/1)
//   +15: err_count
//   +16..+28: RS #591 stateful chunked IMAP sync state (zeroed on slot_close/reset):
//   +16: SS_STAGE (0=idle, 1=open next folder, 2=fetching UIDs in current folder)
//   +17: SS_FOLDER_IDX (0-based folder index in sync_folders_json)
//   +18: SS_IS_INBOX (0/1)
//   +19: SS_SRV_UV (server UIDVALIDITY)
//   +20: SS_DB_UV (last checkpointed DB UIDVALIDITY)
//   +21: SS_DB_UID (last checkpointed DB last_uid)
//   +22: SS_MAX_UID (highest UID seen in current folder)
//   +23: SS_UID_IDX (next index in M_UID_LIST)
//   +24: SS_N_UIDS (total UIDs in M_UID_LIST)
//   +25: SS_BF_MODE (0=normal incremental, 1=HTML v2 backfill)
//   +26: SS_BF_LIMIT (backfill limit 1..5000)
//   +27: SS_LAST_UID (last UID fetched in current folder, for M_UID_LIST rebuild if evicted)
//   +28: SS_AUTO_BF (1 if running one-time auto HTML v2 backfill pass)
const SS_STAGE      = 16;
const SS_FOLDER_IDX = 17;
const SS_IS_INBOX   = 18;
const SS_SRV_UV     = 19;
const SS_DB_UV      = 20;
const SS_DB_UID     = 21;
const SS_MAX_UID    = 22;
const SS_UID_IDX    = 23;
const SS_N_UIDS     = 24;
const SS_BF_MODE    = 25;
const SS_BF_LIMIT   = 26;
const SS_LAST_UID   = 27;
const SS_AUTO_BF    = 28;
const IMAP_SYNC_BATCH = 8;         // max emails fetched per non-blocking chunk

// Redaction needle lengths in em.st[512..520)
const ST_RED_N0 = 512;
const ST_RED_N1 = 513;
const ST_RED_N2 = 514;
const ST_RED_N3 = 515;

// Span helpers: pack (off | (len << 32))
func sp_mk(o, l) { return (o & 0xFFFFFFFF) | ((l & 0xFFFFFFFF) << 32); }
func sp_off(s) { return s & 0xFFFFFFFF; }
func sp_len(s) { return (s >> 32) & 0xFFFFFFFF; }

func em_ensure_mem(need) {
  if (need > EM_MEM_MAX) { return -1; }
  let cur = region_len(mem);
  if (cur < need) {
    let d = need - cur;
    if (d < 262144) { d = 262144; }
    if (cur + d > EM_MEM_MAX) { d = EM_MEM_MAX - cur; }
    region_grow(mem, d);
  }
  return 0;
}

func em_ensure_io(need) {
  if (need > EM_IO_MAX) { return -1; }
  let cur = region_len(io);
  if (cur < need) {
    let d = need - cur;
    if (d < 262144) { d = 262144; }
    if (cur + d > EM_IO_MAX) { d = EM_IO_MAX - cur; }
    region_grow(io, d);
  }
  return 0;
}

func m_cpy(dst, src, n) {
  let i = 0;
  while (i < n) { mem[dst + i] = mem[src + i]; i += 1; }
  return dst + n;
}

func m_zero(off, n) {
  let i = 0;
  while (i < n) { mem[off + i] = 0; i += 1; }
  return 0;
}

func aux_zero(off, n) {
  let i = 0;
  while (i < n) { aux[off + i] = 0; i += 1; }
  return 0;
}

func m_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { mem[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func to_lo(c) {
  if (c >= 65 && c <= 90) { return c + 32; }
  return c;
}

func to_hi(c) {
  if (c >= 97 && c <= 122) { return c - 32; }
  return c;
}

func m_eq_cd(off, len, coff, clen) {
  if (len != clen) { return 0; }
  let i = 0;
  while (i < len) {
    if (mem[off + i] != cd[coff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func m_eq_ci_cd(off, len, coff, clen) {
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

func m_ap_i(dst, val) {
  if (val == 0) { mem[dst] = 48; return dst + 1; }
  let v = val;
  if (v < 0) { mem[dst] = 45; dst += 1; v = -v; }
  let n = 0;
  let t = v;
  while (t > 0) { n += 1; t = t / 10; }
  let i = n;
  t = v;
  while (i > 0) {
    i -= 1;
    mem[dst + i] = 48 + (t % 10);
    t = t / 10;
  }
  return dst + n;
}

func m_ap_jstr(dst, src, len) {
  mem[dst] = 34; dst += 1;
  let i = 0;
  while (i < len) {
    let c = mem[src + i];
    if (c == 34 || c == 92) {
      mem[dst] = 92; mem[dst + 1] = c; dst += 2;
    } else if (c == 10) {
      mem[dst] = 92; mem[dst + 1] = 110; dst += 2;
    } else if (c == 13) {
      mem[dst] = 92; mem[dst + 1] = 114; dst += 2;
    } else if (c == 9) {
      mem[dst] = 92; mem[dst + 1] = 116; dst += 2;
    } else if (c < 32) {
      mem[dst] = 92; mem[dst + 1] = 117; mem[dst + 2] = 48; mem[dst + 3] = 48;
      let hi = (c >> 4) & 15;
      let lo = c & 15;
      mem[dst + 4] = hi < 10 ? (48 + hi) : (87 + hi);
      mem[dst + 5] = lo < 10 ? (48 + lo) : (87 + lo);
      dst += 6;
    } else {
      mem[dst] = c; dst += 1;
    }
    i += 1;
  }
  mem[dst] = 34; dst += 1;
  return dst;
}

func aux_st16le(off, v) {
  aux[off] = v & 255;
  aux[off + 1] = (v >> 8) & 255;
  return 0;
}

func aux_st32le(off, v) {
  aux[off] = v & 255;
  aux[off + 1] = (v >> 8) & 255;
  aux[off + 2] = (v >> 16) & 255;
  aux[off + 3] = (v >> 24) & 255;
  return 0;
}

func aux_ld16le(off) {
  return aux[off] | (aux[off + 1] << 8);
}

func aux_ld32le(off) {
  return aux[off] | (aux[off + 1] << 8) | (aux[off + 2] << 16) | (aux[off + 3] << 24);
}

func aux_ld64le(off) {
  return aux_ld32le(off) | (aux_ld32le(off + 4) << 32);
}

func m_st64le(off, v) {
  let i = 0;
  while (i < 8) {
    mem[off + i] = (v >> (i * 8)) & 255;
    i += 1;
  }
  return 0;
}

func m_ld32le(off) {
  return mem[off] | (mem[off + 1] << 8) | (mem[off + 2] << 16) | (mem[off + 3] << 24);
}

func m_ld64le(off) {
  return m_ld32le(off) | (m_ld32le(off + 4) << 32);
}

func uid_list_set(idx, val) {
  return m_st64le(M_UID_LIST + idx * 8, val);
}

func uid_list_get(idx) {
  return m_ld64le(M_UID_LIST + idx * 8);
}

// ---------------- RS #657: stored text is always valid UTF-8 ----------------
const UTF_CUT = 8;
const UTF_SCR = 0x618000;      // above em_mime HTML_MEM_NEED: transcoding scratch for large text

// Charset modes: 0 = undeclared/us-ascii, 1 = utf-8 or unsupported, 2 = latin-1/windows-1252, 3 = windows-1258,
// 4 = ISO-8859-15.
// Adding UTF_CUT says the input was cut at a length cap, so an unfinished last character is dropped.

// Length of the UTF-8 sequence at mem[p] (p < en): 1..4 = complete, 0 = invalid, -1 = valid so far but unfinished.
func utf8_seq(p, en) {
  let c = mem[p];
  if (c < 0x80) { return 1; }
  if (c < 0xC2 || c > 0xF4) { return 0; }
  let n = c < 0xE0 ? 2 : (c < 0xF0 ? 3 : 4);
  let lo = 0x80; let hi = 0xBF;
  if (c == 0xE0) { lo = 0xA0; }
  if (c == 0xED) { hi = 0x9F; }
  if (c == 0xF0) { lo = 0x90; }
  if (c == 0xF4) { hi = 0x8F; }
  let k = 1;
  while (k < n) {
    if (p + k >= en) { return -1; }
    let d = mem[p + k];
    if (d < lo || d > hi) { return 0; }
    lo = 0x80; hi = 0xBF;
    k += 1;
  }
  return n;
}

// 1 = valid UTF-8; 2 = valid multi-byte text with an unfinished last character; 0 = anything else.
func utf8_scan(off, len) {
  let i = 0;
  let multi = 0;
  while (i < len) {
    let n = utf8_seq(off + i, off + len);
    if (n == -1 && multi) { return 2; }
    if (n <= 0) { return 0; }
    if (n > 1) { multi = 1; }
    i += n;
  }
  return 1;
}

// Code point of byte b (>= 0x80) in windows-1252 (mode 0/2), windows-1258 (mode 3)
// or ISO-8859-15 (mode 4).
func cp125x(b, mode) {
  if (mode == 3) {
    if (b == 0x8A || b == 0x8E || b == 0x9A || b == 0x9E) { return 0xFFFD; }
    if (b == 0xC3) { return 0x102; }
    if (b == 0xCC) { return 0x300; }
    if (b == 0xD0) { return 0x110; }
    if (b == 0xD2) { return 0x309; }
    if (b == 0xD5) { return 0x1A0; }
    if (b == 0xDD) { return 0x1AF; }
    if (b == 0xDE) { return 0x303; }
    if (b == 0xE3) { return 0x103; }
    if (b == 0xEC) { return 0x301; }
    if (b == 0xF0) { return 0x111; }
    if (b == 0xF2) { return 0x323; }
    if (b == 0xF5) { return 0x1A1; }
    if (b == 0xFD) { return 0x1B0; }
    if (b == 0xFE) { return 0x20AB; }
  }
  if (mode == 4) {
    if (b == 0xA4) { return 0x20AC; }
    if (b == 0xA6) { return 0x160; }
    if (b == 0xA8) { return 0x161; }
    if (b == 0xB4) { return 0x17D; }
    if (b == 0xB8) { return 0x17E; }
    if (b == 0xBC) { return 0x152; }
    if (b == 0xBD) { return 0x153; }
    if (b == 0xBE) { return 0x178; }
  }
  if (b >= 0xA0) { return b; }
  if (b == 0x80) { return 0x20AC; }
  if (b == 0x82) { return 0x201A; }
  if (b == 0x83) { return 0x192; }
  if (b == 0x84) { return 0x201E; }
  if (b == 0x85) { return 0x2026; }
  if (b == 0x86) { return 0x2020; }
  if (b == 0x87) { return 0x2021; }
  if (b == 0x88) { return 0x2C6; }
  if (b == 0x89) { return 0x2030; }
  if (b == 0x8A) { return 0x160; }
  if (b == 0x8B) { return 0x2039; }
  if (b == 0x8C) { return 0x152; }
  if (b == 0x8E) { return 0x17D; }
  if (b == 0x91) { return 0x2018; }
  if (b == 0x92) { return 0x2019; }
  if (b == 0x93) { return 0x201C; }
  if (b == 0x94) { return 0x201D; }
  if (b == 0x95) { return 0x2022; }
  if (b == 0x96) { return 0x2013; }
  if (b == 0x97) { return 0x2014; }
  if (b == 0x98) { return 0x2DC; }
  if (b == 0x99) { return 0x2122; }
  if (b == 0x9A) { return 0x161; }
  if (b == 0x9B) { return 0x203A; }
  if (b == 0x9C) { return 0x153; }
  if (b == 0x9E) { return 0x17E; }
  if (b == 0x9F) { return 0x178; }
  return 0xFFFD;
}

// Writes mem[src..src+len) as valid UTF-8 into the span out_sp = dst | (cap << 32), no overlap.
// Never writes part of a character.
func utf8_fix(src, len, out_sp, cs) {
  let dst = sp_off(out_sp); let cap = sp_len(out_sp);
  let cut = cs >= UTF_CUT ? 1 : 0;
  let mode = cs >= UTF_CUT ? cs - UTF_CUT : cs;
  let scan = utf8_scan(src, len);
  let keep = (scan != 0) ? 1 : 0;
  let i = 0;
  let op = 0;
  while (i < len) {
    let n = utf8_seq(src + i, src + len);
    // An unfinished tail is dropped from real UTF-8, and from undeclared/utf-8 text that was cut.
    if (n == -1 && (scan == 2 || mode == 1 || (mode == 0 && cut))) { break; }
    if (n > 0 && (keep || mode <= 1)) {
      if (op + n > cap) { break; }
      m_cpy(dst + op, src + i, n);
      op += n;
      i += n;
      continue;
    }
    let cp = mode == 1 ? 0xFFFD : cp125x(mem[src + i], mode);
    if (mem[src + i] < 0x80) { cp = mem[src + i]; }
    let w = cp < 0x80 ? 1 : (cp < 0x800 ? 2 : 3);
    if (op + w > cap) { break; }
    if (w == 1) {
      mem[dst + op] = cp;
    } else if (w == 2) {
      mem[dst + op] = 0xC0 | (cp >> 6);
      mem[dst + op + 1] = 0x80 | (cp & 0x3F);
    } else {
      mem[dst + op] = 0xE0 | (cp >> 12);
      mem[dst + op + 1] = 0x80 | ((cp >> 6) & 0x3F);
      mem[dst + op + 2] = 0x80 | (cp & 0x3F);
    }
    op += w;
    i += 1;
  }
  return op;
}

// Last check before a text value is bound to SQLite: returns the span to bind (span = off | len << 32).
func utf8_gate(off, len) {
  if (len <= 0 || utf8_scan(off, len) == 1) { return off | (len << 32); }
  if (em_ensure_mem(UTF_SCR + len * 3) < 0) { return off; }
  let n = utf8_fix(off, len, sp_mk(UTF_SCR, len * 3), 0);
  return UTF_SCR | (n << 32);
}
