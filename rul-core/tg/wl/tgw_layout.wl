// rsale-tg-worker: shared tgm.mem layout (textually included). tg-rl owns 0x0000..0xFFFF (fixed map, docs/MODULE_ABI.md);
// the worker uses 0x00100000..0x0021FFFF, tg_client workspace starts at WS = 0x00220000 (+0x8F0000 -> 0x00B10000),
// and tg_api workspace starts at WS_API = 0x00B10000 (+0x540000 -> 0x01050000, ~16.3 MiB total, keeping RSS < 20 MiB).
const L_DATA_DIR = 0x00100000;   // 4096 B: absolute data dir (no trailing slash)
const L_SESS_DIR = 0x00101000;   // 4096 B: <data>/telegram-sessions
const L_DB_PATH  = 0x00102000;   // 4096 B: <data>/rustsale.db
const L_TMP1     = 0x00103000;   // 4096 B: path scratch
const L_TMP2     = 0x00104000;   // 4096 B: path scratch
const L_ENV      = 0x00105000;   // 8192 B: env var + json member scratch
const L_POLL     = 0x00107000;   // 64 B pollfd array
const L_MEDIA_DIR = 0x00107100;  // 3840 B: <data>/attachments-spool (shared with Zalo/WA/Messenger & media-worker)
const L_ST       = 0x00108000;   // 2 KiB: worker state words
const L_LG       = 0x00108800;   // 2 KiB: login attempt state
const L_CFG      = 0x00109000;   // 4 KiB: api_id / api_hash / device / edge override
const L_SPATH    = 0x0010A000;   // 4096 B: session path of the active login attempt / account
const L_SUP      = 0x0010B000;   // 4096 B: supervisor state words + active session filename
const L_OB_REC   = 0x0010C000;   // 512 B: claimed outbox job record words
const L_OB_STR   = 0x0010C200;   // 15.5 KiB: claimed outbox job string arena (..0x0010FFFF)
const L_OB_STR_END = 0x0010FFF0;
const L_RPL      = 0x00110000;   // 128 KiB reply / event builder
const RPL_CAP    = 0x00020000;
const L_WC       = 0x00130000;   // 64 KiB scratch (urls, text)
const L_PW       = 0x00140000;   // 1 KiB: 2FA password plaintext (zeroized right after lg_password)
const L_HINT     = 0x00140400;   // 1 KiB: password hint / email pattern
const L_IN_REC   = 0x00140800;   // 512 B: normalized inbound record words
const L_IN_STR   = 0x00140A00;   // 61.5 KiB: inbound string arena (..0x0014FFFF)
const L_IN_STR_END = 0x0014FFF0;
const L_REQ      = 0x00150000;   // request line buffer
const REQ_CAP    = 0x00048000;   // 288 KiB (lines >= LINE_MAX are rejected)
const LINE_MAX   = 262144;
const L_EVT      = 0x001A0000;   // 128 KiB outbound NDJSON event builder (separate from L_RPL)
const EVT_CAP    = 0x00020000;
const L_SQL_TMP  = 0x001C0000;   // 64 KiB scratch for SQL/media metadata formatting
const L_REC      = 0x00200000;   // 64 KiB tg_api record scratch (ap_ev_pop / descriptor)
const L_FBUF     = 0x00210000;   // 64 KiB media chunk upload/download buffer (65536 B divides 524288)
const WS         = 0x00220000;   // tg_client workspace (size 0x8F0000 -> 0x00B10000)
const WS_API     = 0x00B10000;   // tg_api workspace (size 0x540000 -> 0x01050000)
const L_STRM_ST    = 0x01050000; // 4 KiB: HTTP Range loopback server state
const L_STRM_ENT   = 0x01051000; // 16 KiB: 16 stream registry entries x 1024 B
const L_STRM_CONN  = 0x01055000; // 32 KiB: 4 concurrent HTTP client slots x 8192 B
const L_STRM_CMETA = 0x0105D000; // 4 KiB: 6 LRU chunk cache descriptors x 64 B
const L_STRM_CDATA = 0x01060000; // 3 MiB: 6 x 512 KiB chunk cache (..0x0135FFFF)
const STRM_MEM_END = 0x01360000; // total tgm.mem extent once streaming is active
const L_UPBUF      = 0x01360000; // RS #727: 512 KiB big-file upload chunk buffer (..0x013DFFFF, lazy-grown + madvise-trimmed)
const UP_MEM_END   = 0x013E0000; // total tgm.mem extent once 512 KiB upload buffer is active

// ---- shared DB / path / supervisor state words ----
const ST_DBLEN   = 0x00108108;   // length of the path at L_DB_PATH (0 = none)
const ST_SQLINIT = 0x00108110;   // 1 once sqlitx::init ran
const ST_DBOPEN  = 0x00108118;   // 1 while rustsale.db is open in tgw_db_bridge
const ST_MDLEN   = 0x00108120;   // length of <data>/attachments-spool
const ST_SDLEN   = 0x00108128;   // length of <data>/telegram-sessions

// ---- supervisor slots (L_SUP) ----
const SUP_PH     = 0x0010B000;   // 0 idle, 1 online, 2 reconnect_wait
const SUP_ACC    = 0x0010B008;   // channel_accounts.id
const SUP_UID    = 0x0010B010;   // Telegram self user id
const SUP_NEXT   = 0x0010B018;   // reconnect deadline (monotonic ms)
const SUP_BO     = 0x0010B020;   // reconnect backoff ms (1000..60000)
const SUP_PING   = 0x0010B028;   // next keepalive ping (monotonic ms)
const SUP_OBNEXT = 0x0010B030;   // next outbox poll (monotonic ms)
const SUP_FLOOD  = 0x0010B038;   // account-wide FLOOD_WAIT deadline (monotonic ms)
const SUP_WANT   = 0x0010B040;   // 1 = auto-pick enabled account on next idle tick
const SUP_APINIT = 0x0010B048;   // 1 = ap_init ran
const SUP_FNLEN  = 0x0010B050;   // active session filename length
const SUP_RESYNC = 0x0010B058;   // 1 = resync dialogs on next tick
const SUP_FN     = 0x0010B100;   // active session filename (<= 256 B)

// ---- RS #569 multi-account CLI/runtime & diagnostic log state (outside L_ST/L_SUP zeroed prefixes) ----
const ST_PIN_ACC    = 0x0010B400; // >0 when --account-id <N> is passed
const ST_LOGIN_ONLY = 0x0010B408; // 1 when --login-only is passed
const ST_EXIT_NOW   = 0x0010B410; // 1 when --login-only completed login and should exit 0
const ST_CLI_ATTLEN = 0x0010B418; // length of --attempt-id (0 if absent)
const ST_PID        = 0x0010B420; // getpid() for outbox jitter
const ST_DDLEN      = 0x0010B428; // length of L_DATA_DIR
const DL_INIT       = 0x0010B430; // 0 uninit, 1 ready, 2 disabled
const DL_FD         = 0x0010B438; // active diagnostic log fd
const DL_MAX        = 0x0010B440; // max log file bytes
const DL_SIZE       = 0x0010B448; // current log file bytes
const DL_PL         = 0x0010B450; // length of active log path
const L_CLI_ATT     = 0x0010B480; // 128 B: --attempt-id value
const L_DLP         = 0x0010B500; // 1024 B: active log path
const L_DLP1        = 0x0010B900; // 1024 B: rotated .1 log path
const L_DLG         = 0x0010BD00; // 768 B: diagnostic log line builder

// ---- inbound record slots (L_IN_REC) ----
const IN_ACC     = 0x00140800;   // channel_account_id
const IN_DID     = 0x00140808;   // signed dialog_id
const IN_KIND    = 0x00140810;   // 0=direct, 1=group, 2=newsletter
const IN_MID     = 0x00140818;   // telegram message_id
const IN_FROM    = 0x00140820;   // sender user_id
const IN_DATE    = 0x00140828;   // unix timestamp (s)
const IN_FLAGS   = 0x00140830;   // 1=out, 2=edited, 4=reserved, 8=muted, 16=archived(folder_id=1)
const IN_RTO     = 0x00140838;   // reply_to telegram msg_id
const IN_EDATE   = 0x00140840;   // edit_date unix s
const IN_MKIND   = 0x00140848;   // tg_api media_kind (0..15)
const IN_SIZE    = 0x00140850;   // media size_bytes
const IN_W       = 0x00140858;   // width
const IN_H       = 0x00140860;   // height
const IN_DUR     = 0x00140868;   // duration s
const IN_MUTE    = 0x00140870;   // mute_until unix s
const IN_HASH    = 0x00140878;   // peer access_hash
const IN_PKIND   = 0x00140880;   // peer kind (1 user 2 bot 3 group 4 supergroup 5 channel)
const IN_SP      = 0x00140888;   // string arena bump pointer
const IN_CHAT    = 0x00140890;   // span: external_thread_id
const IN_SENDER  = 0x00140898;   // span: sender external_id
const IN_NAME    = 0x001408A0;   // span: sender/peer display_name
const IN_USER    = 0x001408A8;   // span: username
const IN_PHONE   = 0x001408B0;   // span: phone digits
const IN_PMID    = 0x001408B8;   // span: provider_message_id
const IN_QID     = 0x001408C0;   // span: reply_to provider_message_id
const IN_TEXT    = 0x001408C8;   // span: text_content
const IN_CTYPE   = 0x001408D0;   // span: content_type
const IN_ATYPE   = 0x001408D8;   // span: attachment_type
const IN_MIME    = 0x001408E0;   // span: mime_type
const IN_FNAME   = 0x001408E8;   // span: file_name
const IN_LPATH   = 0x001408F0;   // span: local_path
const IN_META    = 0x001408F8;   // span: attachment metadata_json
const IN_EMOJI   = 0x00140900;   // span: reaction emoji
const IN_TITLE   = 0x00140908;   // span: conversation title
const IN_OUT_CID = 0x00140910;   // output: db conversation_id
const IN_OUT_MID = 0x00140918;   // output: db message_id

// ---- outbox claimed record slots (L_OB_REC) ----
const OB_ACC     = 0x0010C000;   // channel_account_id
const OB_MID     = 0x0010C008;   // db message_id
const OB_CID     = 0x0010C010;   // db conversation_id
const OB_ATTEMPT = 0x0010C018;   // attempt_count (after increment)
const OB_HASATT  = 0x0010C020;   // 1 if message_attachments row found
const OB_ASIZE   = 0x0010C028;   // attachment size_bytes
const OB_RTO_ID  = 0x0010C030;   // reply_to telegram provider_message_id (i64, 0 = none)
const OB_SP      = 0x0010C038;   // arena bump pointer
const OB_JOB     = 0x0010C040;   // span: job id
const OB_THREAD  = 0x0010C048;   // span: external_thread_id
const OB_KIND    = 0x0010C050;   // span: conversation kind
const OB_CTYPE   = 0x0010C058;   // span: content_type
const OB_TEXT    = 0x0010C060;   // span: text_content
const OB_BATCH   = 0x0010C068;   // span: send_batch_id
const OB_ATYPE   = 0x0010C070;   // span: attachment_type
const OB_AMIME   = 0x0010C078;   // span: mime_type
const OB_AFNAME  = 0x0010C080;   // span: file_name
const OB_APATH   = 0x0010C088;   // span: local_path
const OB_ATT_LOC = 0x0010C090;   // span: attachment tg_locator hex (for downloadMedia)
const OB_ATT_ID  = 0x0010C098;   // attachment id (for downloadMedia)
const OB_ATT_TLOC = 0x0010C0A0;  // span: attachment tg_thumb_locator hex (for downloadMedia variant=thumb)
const OB_ATT_DID  = 0x0010C0A8;  // span: conversation external_thread_id (for FILE_REFERENCE_EXPIRED refresh)
const OB_ATT_PMID = 0x0010C0B0;  // span: message provider_message_id (for FILE_REFERENCE_EXPIRED refresh)
const OB_DL_SZ    = 0x0010C0B8;  // output: downloaded/cached file sizeBytes
const OB_DL_MIME  = 0x0010C0C0;  // output: mem span of resolved mimeType
const OB_DL_FNAME = 0x0010C0C8;  // output: mem span of resolved fileName
const OB_DL_DC    = 0x0010C0D0;  // target DC attempted by downloadMedia (for foreign-DC 401 distinction)
const OB_DL_THUMB = 0x0010C0D8;  // parsed variant flag (0=full, 1=thumb) from arg_dl_media
