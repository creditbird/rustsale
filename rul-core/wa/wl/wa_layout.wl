// RS #385 M4a: shared wam.mem layout for the WhatsApp worker modules (textually included).
// wa-rl owns 0x0000..0x4FFF (secret/state windows) and the arenas 0x00100000..0x003FFFFF
// (signal 0x100000, store 0x1C0000, ws 0x200000, pair 0x300000). The worker uses 0x00400000..0x004FFFFF.
const WB = 0x00400000;
const WB_END = 0x00700000;

const L_DATA_DIR = 0x00400000;   // 4096 B: absolute data dir (no trailing slash)
const L_SESS_DIR = 0x00401000;   // 4096 B: <data>/whatsapp-sessions
const L_DB_PATH  = 0x00402000;   // 4096 B: <data>/rustsale.db
const L_TMP1     = 0x00403000;   // 4096 B: path scratch
const L_TMP2     = 0x00404000;   // 4096 B: path scratch
const L_ST       = 0x00405000;   // 256 B: i64 state words
const ST_DD_LEN  = 0x00405000;
const ST_SD_LEN  = 0x00405008;
const ST_DB_LEN  = 0x00405010;
const ST_INIT    = 0x00405018;
const ST_DB_OPEN = 0x00405020;
const ST_REAUTH  = 0x00405028;   // accounts re-auth'd at boot
const L_ACCT     = 0x00406000;   // 64 rows x 512 B (id, fnlen, fn[256], keylen, key[200])
const ACCT_ROW   = 512;
const ACCT_MAX   = 64;
const L_EVT      = 0x00410000;   // 64 KiB NDJSON event builder
const EVT_CAP    = 0x00010000;
const L_SQLT     = 0x00420000;   // 64 KiB SQL text staging

// ---- M4a step (b)/(c) additions (all inside WB..WB_END) ----
const L_REC      = 0x00430000;   // 256 B: login upsert record (5 spans: key, phone, lid, push, fname)
const L_LG       = 0x00431000;   // 4 KiB: login state machine + key material
const L_LGP      = 0x00432000;   // 4 KiB: temp session db path of the active login attempt
const L_PR       = 0x00440000;   // 64 KiB: PairResult blob
const L_WA       = 0x00450000;   // 64 KiB work buffer A (rx tape)
const L_WB       = 0x00460000;   // 64 KiB work buffer B (tx tape / device blob)
const L_WC       = 0x00470000;   // 64 KiB work buffer C (qr text)
const L_WE       = 0x00480000;   // 64 KiB work buffer E (client payload)
const L_RPL      = 0x00490000;   // 64 KiB reply / event builder
const RPL_CAP    = 0x00010000;
const L_ENV      = 0x004A0000;   // 4 KiB env var scratch
const L_POLL     = 0x004A1000;   // 64 B pollfd array
const L_REQ      = 0x00500000;   // request line buffer (1 MiB + 64 KiB)
const REQ_CAP    = 0x00110000;

// ---- M4a step 4: messaging layer (inside L_REQ end .. WB_END) ----
const M_SESS     = 0x00610000;   // 256 KiB signal session / sender-key blob (in)
const M_SESS2    = 0x00650000;   // 256 KiB signal session / sender-key blob (out)
const M_SESS_CAP = 0x00040000;
const M_PT       = 0x00690000;   // 64 KiB decrypted (padded) payload
const M_PT2      = 0x006A0000;   // 64 KiB unpadded Message protobuf
const M_PT_CAP   = 0x00010000;
const M_META     = 0x006B0000;   // 256 B PreKeySignalMessage metadata
const M_PRM      = 0x006B0100;   // 384 B Signal session init params
const M_G        = 0x006B0300;   // 256 B message-layer globals
const G_SP       = 0x006B0300;   // M_STR bump pointer
const G_ERR      = 0x006B0308;   // sticky error flag
const M_CUR      = 0x006B0400;   // 4 x 64 B protobuf cursors
const M_SC       = 0x006B0500;   // 256 B scan state (spans of the current Message layer)
const M_ROLE     = 0x006B0600;   // 16 x 8 B media field roles
const M_REC      = 0x006B1000;   // 0x200 B normalized inbound record (see R_*)
const M_STR      = 0x006C0000;   // 256 KiB per-message string arena
const M_STR_END  = 0x00700000;

// inbound record (u64 slots; strings are spans, 0 = absent)
const RC_ACC = 0x006B1000;    // int channel_account_id
const RC_CHAT = 0x006B1008;   // span normalized chat jid
const RC_GRP = 0x006B1010;    // int 1 group
const RC_SENDER = 0x006B1018; // span normalized sender jid
const RC_PHONE = 0x006B1020;  // span digits (7..15) or 0
const RC_PMID = 0x006B1028;   // span provider message id
const RC_NAME = 0x006B1030;   // span push name
const RC_TS = 0x006B1038;     // int unix seconds
const RC_KIND = 0x006B1040;   // int 0 text, 1 media, 2 reaction, 3 revoke, 4 receipt, -1 none
const RC_TEXT = 0x006B1048;
const RC_QID = 0x006B1050;
const RC_QPART = 0x006B1058;
const RC_ATYPE = 0x006B1060;
const RC_CTYPE = 0x006B1068;
const RC_MIME = 0x006B1070;
const RC_FNAME = 0x006B1078;
const RC_SIZE = 0x006B1080;   // int
const RC_URL = 0x006B1088;
const RC_THUMB = 0x006B1090;
const RC_META = 0x006B1098;
const RC_EMOJI = 0x006B10A0;
const RC_TGT = 0x006B10A8;
const RC_RCPT = 0x006B10B0;
const RC_END = 0x006B10C0;
