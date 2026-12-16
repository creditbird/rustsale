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
