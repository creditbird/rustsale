// rsale-tg-worker: shared tgm.mem layout (textually included). tg-rl owns 0x0000..0xFFFF (fixed map, docs/MODULE_ABI.md);
// the worker uses 0x00100000..0x0021FFFF and the tg client workspace (cl_init / ap_init) starts at WS = 0x00220000.
const L_DATA_DIR = 0x00100000;   // 4096 B: absolute data dir (no trailing slash)
const L_SESS_DIR = 0x00101000;   // 4096 B: <data>/telegram-sessions
const L_DB_PATH  = 0x00102000;   // 4096 B: <data>/rustsale.db
const L_TMP1     = 0x00103000;   // 4096 B: path scratch
const L_TMP2     = 0x00104000;   // 4096 B: path scratch
const L_ENV      = 0x00105000;   // 8192 B: env var + json member scratch
const L_POLL     = 0x00107000;   // 64 B pollfd array
const L_ST       = 0x00108000;   // 2 KiB: worker state words
const L_LG       = 0x00108800;   // 2 KiB: login attempt state
const L_CFG      = 0x00109000;   // 4 KiB: api_id / api_hash / device / edge override
const L_SPATH    = 0x0010A000;   // 4096 B: session path of the active login attempt / account
const L_RPL      = 0x00110000;   // 128 KiB reply / event builder
const RPL_CAP    = 0x00020000;
const L_WC       = 0x00130000;   // 64 KiB scratch (urls, text)
const L_PW       = 0x00140000;   // 1 KiB: 2FA password plaintext (zeroized right after lg_password)
const L_HINT     = 0x00140400;   // 1 KiB: password hint / email pattern
const L_REQ      = 0x00150000;   // request line buffer
const REQ_CAP    = 0x00048000;   // 288 KiB (lines >= LINE_MAX are rejected)
const LINE_MAX   = 262144;
const L_REC      = 0x00200000;   // 64 KiB ingest record work area
const WS         = 0x00220000;   // tg client workspace
