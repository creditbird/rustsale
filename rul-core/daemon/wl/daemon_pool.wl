module dpool;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #569 (Epic #568 — Wave 1 Track 2):
// Dynamic Account Pool (MAX_ACTIVE_ACCOUNTS = 32), Idempotent SQLite Schema Migration,
// 6 Account Management RPCs (accounts.list/updateMeta/setDefault/pause/resume/health),
// Ephemeral Login Spawner (--login-only --attempt-id), Smart RPC Router (Priority 1..5),
// Multi-FD Event Multiplexer & Bounded Exponential-Backoff Crash Recovery.
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/daemon/daemon_pool.rul` (100% Compact .rul, 0 Rust).

region jsrc  "json.src"     0 u8  4194304  import;
region jtape "json.tape"    1 i64 4194304  import;
region jstk  "json.stack"   2 i64 256      import;
region jout  "json.out"     3 u8  4194304  import;
region meta  "dch.meta"     4 i64 128      import;
region paths "dch.paths"    5 u8  45056    import;
region tx    "dch.tx"       6 u8  524288   import;
region rx    "dch.rx"       7 u8  10485760 import;
region ev    "dch.ev"       8 u8  262144   import;
region evm   "dch.ev_meta"  9 i64 512      import;
region pm    "dpool.meta"  10 i64 1024     export;
region pb    "dpool.buf"   11 u8  6553600  export;
region pxy_buf "pxy.buf"   12 u8  32768    import;
region pxy_st  "pxy.st"    13 i64 256      import;
region sv_cfg  "sv.cfg"    14 u8  16384    import;
region sv_name "sv.name"   15 u8  256      import;
region sv_val  "sv.val"    16 u8  131072   import;
region sv_meta "sv.meta"   17 i64 64       import;

import json::parse(1)              @jsrc,jtape,jstk;
import json::node_kind(1)          @jtape;
import json::node_off(1)           @jtape;
import json::node_len(1)           @jtape;
import json::node_size(1)          @jtape;
import json::arr_get(2)            @jtape;
import json::obj_find_key(3)       @jsrc,jtape,jout;
import json::read_i64(1)           @jsrc,jtape;
import json::last_status(0)        @jtape;
import json::unescape_str(2)       @jsrc,jtape,jout;
import dch::worker_call(3)         @meta,paths,tx,rx;
import dch::sidecar_call(3)        @meta,paths,tx,rx,ev,evm;
import dch::stop_child(1)          @meta,paths;
import dch::drain_sidecars_all(0)  @meta,paths,rx,ev,evm;
import pxy::init(0)                @pxy_buf,pxy_st;
import pxy::zero_secrets(0)        @pxy_buf,pxy_st;
import pxy::set_target(3)          @pxy_buf,pxy_st;
import pxy::set_proxy(2)           @pxy_buf,pxy_st;
import pxy::dial_explicit(1)       @pxy_buf,pxy_st;
import pxy::last_err_code(0)       @pxy_buf,pxy_st;
import sv::init(0)                 @sv_cfg,sv_name,sv_val,sv_meta;
import sv::configure(3)            @sv_cfg,sv_name,sv_val,sv_meta;
import sv::zero(0)                 @sv_cfg,sv_name,sv_val,sv_meta;
import sv::get(1)                  @sv_cfg,sv_name,sv_val,sv_meta;
import sv::set(2)                  @sv_cfg,sv_name,sv_val,sv_meta;
import sv::delete(1)               @sv_cfg,sv_name,sv_val,sv_meta;

ffi c_pipe2      "libc.so.6"      "pipe2"                (mut, i)              -> i32;
ffi c_fork       "libc.so.6"      "fork"                 ()                    -> i32;
ffi c_dup2       "libc.so.6"      "dup2"                 (i, i)                -> i32;
ffi c_close      "libc.so.6"      "close"                (i)                   -> i32;
ffi c_execv      "libc.so.6"      "execv"                (nul, ro)             -> i32;
ffi c_strdup     "libc.so.6"      "strdup"               (nul)                 -> i64;
ffi c_setenv     "libc.so.6"      "setenv"               (nul, nul, i)         -> i32;
ffi c_exit       "libc.so.6"      "_exit"                (i)                   -> void;
ffi c_wait4      "libc.so.6"      "wait4"                (i, mut, i, i)        -> i32;
ffi c_kill       "libc.so.6"      "kill"                 (i, i)                -> i32;
ffi c_read       "libc.so.6"      "read"                 (i, mut, i)           -> i64;
ffi c_write      "libc.so.6"      "write"                (i, ro, i)            -> i64;
ffi c_poll       "libc.so.6"      "poll"                 (mut, i, i)           -> i32;
ffi c_access     "libc.so.6"      "access"               (nul, i)              -> i32;
ffi c_memcpy     "libc.so.6"      "memcpy"               (mut, i, i)           -> i64;

ffi sql_open     "libsqlite3.so.0" "sqlite3_open_v2"     (nul, mut, i, i)      -> i32;
ffi sql_close    "libsqlite3.so.0" "sqlite3_close_v2"    (i)                   -> i32;
ffi sql_busy     "libsqlite3.so.0" "sqlite3_busy_timeout" (i, i)               -> i32;
ffi sql_exec     "libsqlite3.so.0" "sqlite3_exec"        (i, nul, i, i, i)     -> i32;
ffi sql_prep     "libsqlite3.so.0" "sqlite3_prepare_v2"  (i, ro, i, mut, i)    -> i32;
ffi sql_bind_i64 "libsqlite3.so.0" "sqlite3_bind_int64"  (i, i, i)             -> i32;
ffi sql_bind_txt "libsqlite3.so.0" "sqlite3_bind_text"   (i, i, ro, i, i)      -> i32;
ffi sql_bind_nul "libsqlite3.so.0" "sqlite3_bind_null"   (i, i)                -> i32;
ffi sql_step     "libsqlite3.so.0" "sqlite3_step"        (i)                   -> i32;
ffi sql_col_type "libsqlite3.so.0" "sqlite3_column_type" (i, i)                -> i32;
ffi sql_col_i64  "libsqlite3.so.0" "sqlite3_column_int64" (i, i)               -> i64;
ffi sql_col_txt  "libsqlite3.so.0" "sqlite3_column_text" (i, i)                -> i64;
ffi sql_col_len  "libsqlite3.so.0" "sqlite3_column_bytes" (i, i)               -> i32;
ffi sql_fin      "libsqlite3.so.0" "sqlite3_finalize"    (i)                   -> i32;
ffi c_getrandom  "libc.so.6"       "getrandom"           (mut, i, i)           -> i64;
ffi evp_new      "libcrypto.so.3"  "EVP_CIPHER_CTX_new"  ()                    -> i64;
ffi evp_free     "libcrypto.so.3"  "EVP_CIPHER_CTX_free" (i)                   -> void;
ffi evp_gcm      "libcrypto.so.3"  "EVP_aes_256_gcm"     ()                    -> i64;
ffi evp_enc_init "libcrypto.so.3"  "EVP_EncryptInit_ex"  (i, i, i, ro, ro)     -> i32;
ffi evp_enc_upd  "libcrypto.so.3"  "EVP_EncryptUpdate"   (i, mut, mut, ro, i)  -> i32;
ffi evp_enc_fin  "libcrypto.so.3"  "EVP_EncryptFinal_ex" (i, mut, mut)         -> i32;
ffi evp_dec_init "libcrypto.so.3"  "EVP_DecryptInit_ex"  (i, i, i, ro, ro)     -> i32;
ffi evp_dec_upd  "libcrypto.so.3"  "EVP_DecryptUpdate"   (i, mut, mut, ro, i)  -> i32;
ffi evp_dec_fin  "libcrypto.so.3"  "EVP_DecryptFinal_ex" (i, mut, mut)         -> i32;
ffi evp_ctrl     "libcrypto.so.3"  "EVP_CIPHER_CTX_ctrl" (i, i, i, mut)        -> i32;

// ---------------- Constants & Layout ----------------

const MAX_SLOTS       = 32;
const SLOT_STRIDE     = 16;
const MAX_EPH         = 8;
const EPH_BASE        = 512;   // pm[512 .. 639]

// Pool slot fields (offset from s * 16):
//  0: used (0/1)
//  1: ch (1=wa, 2=zalo, 3=tg)
//  2: account_id (DB id > 0, or 0 for legacy fallback)
//  3: pid (>0 alive)
//  4: fd_in
//  5: fd_out
//  6: state (0=stopped, 1=running, 2=paused, 3=recovering, 4=dead)
//  7: restart_count
//  8: backoff_until_ms
//  9: last_start_ms
// 10: window_start_ms
// 11: rx_fill
// 12: rpc_seq
// 13: user_stopped (1=intentionally stopped/paused, 0=should stay running)
// 14: legacy_mode (1=spawned without --account-id)
// 15: was_started

// Ephemeral slot fields (offset from EPH_BASE + e * 16):
//  0: used (0/1)
//  1: ch (1=wa, 2=zalo, 3=tg)
//  2: pid
//  3: fd_in
//  4: fd_out
//  5: rx_fill
//  6: rpc_seq
//  7: started_ms
//  8: att_len (string stored at PB_EPH_ATT + e * 128)
//  9: pending_reauth_hint

// Global pm indices (640..1023)
const PM_INIT         = 640;
const PM_MIGRATED     = 641;
const PM_ATT_SEQ      = 642;
const PM_BIN_MODE_1   = 643; // 0=unknown, 1=multi-account capable, 2=legacy (exited 64 on --account-id)
const PM_BIN_MODE_2   = 644;
const PM_BIN_MODE_3   = 645;
const PM_EMAIL_BIN_LEN   = 650; // RS #571 Wave 3: rsale-email-worker binary path length in pb[PB_EMAIL_BIN..]
const PM_EMAIL_BIN_AVAIL = 651; // 0/1 executable available
const PM_EMAIL_USER_STOP = 652; // 0/1 intentionally stopped via daemon.stopChannel
const PM_RESP_LEN     = 700;
const PM_RESP_CODE    = 701;
const PM_RESP_HTTP    = 702;
const PM_LAST_EV_CH   = 703;
const PM_LAST_EV_AID  = 704;
const PM_TMP_CH       = 705;
const PM_TMP_AID      = 706;
const PM_TMP_LABEL    = 710; // updateMeta flags: 710=has_label, 711=is_null, 712=off, 713=len
const PM_TMP_COLOR    = 714; // 714=has_color, 715=off, 716=len
const PM_TMP_PROXY    = 717; // 717=has_proxy, 718=is_null, 719=off, 720=len
const PM_TMP_RATE     = 721; // 721=has_rate, 722=off, 723=len

// pb (6,553,600 bytes) layout:
const PB_TOTAL        = 6553600;
const PB_SLOT_CAP     = 131072; // 128 KiB per slot
const PB_POOL_RX      = 0;      // 32 * 131072 = 4,194,304 (0x000000 .. 0x400000)
const PB_EPH_RX       = 4194304;// 8  * 131072 = 1,048,576 (0x400000 .. 0x500000)
const PB_EPH_ATT      = 5242880;// 8  * 128    = 1,024     (0x500000 .. 0x500400)
const PB_ARGV_PTRS    = 5243904;// 32 * 8      = 256 (8-byte aligned)
const PB_ARGV_STR     = 5244160;// 16,384 B for argv C-strings
const PB_SQL_SCR      = 5260544;// 16,384 B for SQL strings & bindings
const PB_MISC         = 5276928;// 16,384 B for pipe fds, pollfd, wstatus, db/stmt ptrs, tmp strings
const PB_EV_SCR       = 5293312;// 262,144 B for event formatting / channelAccountId injection
const PB_LINE_SCR     = 5555456;// 262,144 B for line extraction
const PB_RESP         = 5817600;// 720,000 B for accounts.* JSON response body
const PB_RESP_MAX     = 720000;
const PB_EMAIL_BIN    = 6549504;// 4,096 B at tail of pb (6549504..6553600) for rsale-email-worker path

// Sub-offsets inside PB_MISC (5276928..5293311):
const M_PIPE1         = 5276928; // 8 B
const M_PIPE2         = 5276936; // 8 B
const M_POLL          = 5276944; // 16 B
const M_WSTAT         = 5276960; // 8 B
const M_DBPTR         = 5276968; // 8 B
const M_STMTPTR       = 5276976; // 8 B
const M_ENV_K         = 5276992; // 64 B
const M_ENV_V         = 5277056; // 576 B
const M_TMP1          = 5277632; // 4096 B
const M_TMP2          = 5281728; // 4096 B
const M_TMP3          = 5285824; // 4096 B
const M_TMP4          = 5289920; // 3072 B

// Recovery constants: bounded exponential backoff (max 5 restarts in 5-min sliding window)
const MAX_RESTARTS_WIN = 5;
const RESTART_WIN_MS   = 300000;
const BASE_BACKOFF_MS  = 200;
const MAX_BACKOFF_MS   = 8000;

// SQLite constants
const SQLITE_OPEN_RO   = 1;
const SQLITE_OPEN_RW   = 2;
const SQLITE_ROW       = 100;
const SQLITE_DONE      = 101;
const SQLITE_NULL      = 5;
const O_CLOEXEC        = 524288;

// ---------------- Data Strings ----------------

data S_PRAGMA_WAL     str "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;";
data S_PRAGMA_TINFO   str "PRAGMA table_info(channel_accounts);";
data S_COL_LABEL      str "label";
data S_COL_COLOR      str "color_tag";
data S_COL_DEFAULT    str "is_default";
data S_COL_PAUSED     str "paused_at";
data S_COL_PROXY      str "proxy_url";
data S_COL_RATE       str "rate_policy_json";
data S_COL_HEALTH     str "health_json";

data S_ALT_LABEL      str "ALTER TABLE channel_accounts ADD COLUMN label TEXT;";
data S_ALT_COLOR      str "ALTER TABLE channel_accounts ADD COLUMN color_tag TEXT NOT NULL DEFAULT 'slate';";
data S_ALT_DEFAULT    str "ALTER TABLE channel_accounts ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1));";
data S_ALT_PAUSED     str "ALTER TABLE channel_accounts ADD COLUMN paused_at TEXT;";
data S_ALT_PROXY      str "ALTER TABLE channel_accounts ADD COLUMN proxy_url TEXT;";
data S_ALT_RATE       str "ALTER TABLE channel_accounts ADD COLUMN rate_policy_json TEXT NOT NULL DEFAULT '{}';";
data S_ALT_HEALTH     str "ALTER TABLE channel_accounts ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}';";
data S_CREATE_IDX_DEF str "CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_accounts_default_per_channel ON channel_accounts(channel) WHERE is_default = 1 AND enabled = 1;";
data S_CREATE_DAILY   str "CREATE TABLE IF NOT EXISTS account_daily_counters (channel_account_id INTEGER NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE, day_utc TEXT NOT NULL, outbound_count INTEGER NOT NULL DEFAULT 0, cold_outbound_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, last_sent_at TEXT, PRIMARY KEY (channel_account_id, day_utc));";
data S_CREATE_EMAIL   str "CREATE TABLE IF NOT EXISTS email_accounts (channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT, legacy_smtp_server_id INTEGER UNIQUE, auth_type TEXT NOT NULL DEFAULT 'app_password' CHECK (auth_type IN ('app_password', 'oauth2_google', 'oauth2_microsoft')), from_email TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL DEFAULT 587, smtp_security TEXT NOT NULL DEFAULT 'STARTTLS', smtp_username TEXT NOT NULL DEFAULT '', imap_enabled INTEGER NOT NULL DEFAULT 0 CHECK (imap_enabled IN (0, 1)), imap_host TEXT, imap_port INTEGER DEFAULT 993, imap_security TEXT DEFAULT 'TLS', imap_username TEXT, sync_folders_json TEXT NOT NULL DEFAULT '[\"INBOX\"]', last_uidvalidity INTEGER, last_uid INTEGER DEFAULT 0, signature_text TEXT DEFAULT '', secret_ref TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);";

data S_SQL_BOOT       str "SELECT id, channel FROM channel_accounts WHERE enabled = 1 AND paused_at IS NULL AND channel IN ('zalo','whatsapp','telegram') ORDER BY id ASC LIMIT 32";
data S_SQL_BOOT_CH    str "SELECT id FROM channel_accounts WHERE enabled = 1 AND paused_at IS NULL AND channel = ? ORDER BY id ASC LIMIT 32";
data S_SQL_HAS_CH     str "SELECT 1 FROM channel_accounts WHERE channel = ? AND enabled = 1 AND paused_at IS NULL LIMIT 1";
data S_SQL_ACC_BY_ID  str "SELECT channel, enabled, paused_at, proxy_url FROM channel_accounts WHERE id = ? LIMIT 1";
data S_SQL_CONV_ACC   str "SELECT a.id, a.channel FROM channel_conversations c JOIN channel_accounts a ON a.id = c.channel_account_id WHERE c.id = ? LIMIT 1";
data S_SQL_MSG_ACC    str "SELECT a.id, a.channel FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id JOIN channel_accounts a ON a.id = c.channel_account_id WHERE m.id = ? LIMIT 1";
data S_SQL_ATT_ACC    str "SELECT a.id, a.channel FROM message_attachments ma JOIN messages m ON m.id = ma.message_id JOIN channel_conversations c ON c.id = m.conversation_id JOIN channel_accounts a ON a.id = c.channel_account_id WHERE ma.id = ? LIMIT 1";
data S_SQL_DEF_ACC    str "SELECT id FROM channel_accounts WHERE channel = ? AND enabled = 1 AND paused_at IS NULL ORDER BY is_default DESC, id ASC LIMIT 1";
data S_SQL_IS_PAUSED  str "SELECT CASE WHEN paused_at IS NOT NULL OR enabled = 0 THEN 1 ELSE 0 END FROM channel_accounts WHERE id = ? LIMIT 1";

data S_SQL_LIST_ALL   str "SELECT ca.id, ca.channel, ca.provider_account_key, COALESCE(ca.display_name,''), ca.label, COALESCE(ca.color_tag,'slate'), COALESCE(ca.is_default,0), COALESCE(ca.enabled,0), ca.paused_at, ca.proxy_url, COALESCE(ca.rate_policy_json,'{}'), COALESCE(ca.health_json,'{}'), COALESCE(ca.connection_status,'disconnected'), COALESCE(dc.outbound_count,0), COALESCE(dc.cold_outbound_count,0), COALESCE(dc.failed_count,0), dc.last_sent_at FROM channel_accounts ca LEFT JOIN account_daily_counters dc ON dc.channel_account_id = ca.id AND dc.day_utc = strftime('%Y-%m-%d','now') WHERE (?1 = '' OR ca.channel = ?1) AND (?2 = 1 OR ca.enabled = 1) AND (?3 = 0 OR ca.id = ?3) ORDER BY ca.channel ASC, ca.is_default DESC, ca.id ASC";

data S_SQL_BEGIN_IMM  str "BEGIN IMMEDIATE;";
data S_SQL_COMMIT     str "COMMIT;";
data S_SQL_ROLLBACK   str "ROLLBACK;";
data S_SQL_CLR_DEF    str "UPDATE channel_accounts SET is_default = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE channel = ? AND is_default = 1";
data S_SQL_SET_DEF    str "UPDATE channel_accounts SET is_default = 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_PAUSE      str "UPDATE channel_accounts SET paused_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_RESUME     str "UPDATE channel_accounts SET paused_at = NULL, health_json = '{}', last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_UPD_LABEL  str "UPDATE channel_accounts SET label = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_UPD_COLOR  str "UPDATE channel_accounts SET color_tag = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_UPD_PROXY  str "UPDATE channel_accounts SET proxy_url = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";
data S_SQL_UPD_RATE   str "UPDATE channel_accounts SET rate_policy_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?";

// CLI flags & env
data S_FLG_DATADIR    str "--data-dir";
data S_FLG_ACCID      str "--account-id";
data S_FLG_LOGIN      str "--login-only";
data S_FLG_ATTID      str "--attempt-id";
data S_ENV_PROXY      str "RSALE_PROXY_URL";
data S_ATT_PFX        str "att-";

// Channel names
data S_CH_WA          str "whatsapp";
data S_CH_ZALO        str "zalo";
data S_CH_TG          str "telegram";
data S_CH_EMAIL       str "email";
data S_CH_MSG         str "messenger";

// Status filter values (accounts.list --status) & connection status
data S_ST_ACTIVE      str "active";
data S_ST_PAUSED      str "paused";
data S_ST_DISCONN     str "disconnected";
data S_CONN_CONNECTED str "connected";
data S_KIND_NEWS      str "newsletter";

// SQLite query for daemon.inboxUnread & filtered conversations.inboxTop (filters BEFORE LIMIT), in two stages (RS #629):
// `page` reads only what filtering and ordering need; the display columns are then read for the returned rows.
// Split so that, with no channel/account filter, CROSS makes SQLite walk conversations in table order instead
// of jumping around the table through the per-account index. With a filter that index is the faster path.
data S_SQL_INBOX_HEAD str "WITH page AS MATERIALIZED (SELECT cc.id AS conv_id, COALESCE(cc.is_pinned, 0) AS is_pinned, CASE WHEN cc.is_pinned = 1 THEN NULLIF(TRIM(cc.pinned_at),'') ELSE NULL END AS pinned_at, COALESCE((SELECT COALESCE(m.provider_timestamp, m.ingested_at) FROM messages m WHERE m.conversation_id = cc.id ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1), NULLIF(TRIM(cc.last_message_at),'')) AS shown_at, COALESCE(cc.created_at,'') AS created_at FROM channel_conversations cc ";
data S_SQL_INBOX_CROSS str "CROSS ";
data S_SQL_INBOX_TAIL str "JOIN channel_accounts ca ON ca.id = cc.channel_account_id WHERE COALESCE(cc.status,'active') != 'archived' AND (?1 = '' OR ca.channel = ?1) AND (?2 = 0 OR cc.channel_account_id = ?2) AND (?3 = 0 OR COALESCE(cc.is_manual_unread, 0) != 0 OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound' AND (m.status < 'read' OR m.status > 'read') AND m.ingested_at > COALESCE((SELECT MAX(mo.ingested_at) FROM messages mo WHERE mo.conversation_id = cc.id AND mo.direction = 'outbound'), ''))) ORDER BY is_pinned DESC, pinned_at DESC, shown_at DESC, created_at DESC, conv_id DESC LIMIT ?4), base AS (SELECT cc.id AS conv_id, cc.channel_account_id AS acc_id, ca.channel AS ch, COALESCE(NULLIF(ca.label,''), NULLIF(ca.display_name,''), ca.provider_account_key) AS acc_label, COALESCE(ca.display_name,'') AS acc_dname, cc.kind AS kind, COALESCE(NULLIF(TRIM(cc.title),''), (SELECT l.name FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id JOIN leads l ON l.id = ci.lead_id WHERE cp.conversation_id = cc.id AND NULLIF(TRIM(l.name),'') IS NOT NULL ORDER BY cp.identity_id ASC LIMIT 1), (SELECT ci.display_name FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = cc.id AND NULLIF(TRIM(ci.display_name),'') IS NOT NULL ORDER BY cp.identity_id ASC LIMIT 1), cc.external_thread_id, '') AS title, COALESCE(NULLIF(TRIM(cc.avatar_url),''), (SELECT NULLIF(TRIM(ci.avatar_url),'') FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = cc.id AND NULLIF(TRIM(ci.avatar_url),'') IS NOT NULL ORDER BY cp.identity_id ASC LIMIT 1)) AS avatar_url, (SELECT ci.lead_id FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = cc.id AND ci.lead_id IS NOT NULL ORDER BY cp.identity_id ASC LIMIT 1) AS lead_id, (SELECT ci.id FROM conversation_participants cp JOIN channel_identities ci ON ci.id = cp.identity_id WHERE cp.conversation_id = cc.id ORDER BY cp.identity_id ASC LIMIT 1) AS identity_id, (SELECT m.text_content FROM messages m WHERE m.conversation_id = cc.id ORDER BY COALESCE(m.provider_timestamp, m.ingested_at) DESC, m.id DESC LIMIT 1) AS last_preview, p.shown_at AS shown_at, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id) AS msg_cnt, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound' AND (m.status < 'read' OR m.status > 'read') AND m.ingested_at > COALESCE((SELECT MAX(mo.ingested_at) FROM messages mo WHERE mo.conversation_id = cc.id AND mo.direction = 'outbound'), '')) AS raw_unread, COALESCE(cc.is_manual_unread, 0) AS manual_unread, COALESCE(cc.is_pinned, 0) AS is_pinned, CASE WHEN cc.is_pinned = 1 THEN NULLIF(TRIM(cc.pinned_at),'') ELSE NULL END AS pinned_at, COALESCE(cc.is_muted, 0) AS is_muted, cc.muted_until AS muted_until, COALESCE(cc.created_at,'') AS created_at FROM page p JOIN channel_conversations cc ON cc.id = p.conv_id JOIN channel_accounts ca ON ca.id = cc.channel_account_id) SELECT conv_id, acc_id, ch, acc_label, acc_dname, kind, title, avatar_url, lead_id, identity_id, last_preview, shown_at, msg_cnt, CASE WHEN raw_unread > 0 THEN raw_unread WHEN manual_unread != 0 THEN 1 ELSE 0 END AS unread_cnt, is_pinned, pinned_at, is_muted, muted_until FROM base ORDER BY is_pinned DESC, COALESCE(pinned_at,'') DESC, (shown_at IS NULL) ASC, COALESCE(shown_at,'') DESC, created_at DESC, conv_id DESC";

// Allowed color_tag tokens
data S_C_SLATE        str "slate";
data S_C_BLUE         str "blue";
data S_C_EMERALD      str "emerald";
data S_C_AMBER        str "amber";
data S_C_ROSE         str "rose";
data S_C_VIOLET       str "violet";
data S_C_CYAN         str "cyan";
data S_C_INDIGO       str "indigo";

// Allowed proxy prefixes
data S_P_HTTP         str "http://";
data S_P_HTTPS        str "https://";
data S_P_SOCKS5       str "socks5://";
data S_P_SOCKS5H      str "socks5h://";

// Ops
data OP_ACC_LIST      str "accounts.list";
data OP_ACC_UPD       str "accounts.updateMeta";
data OP_ACC_DEF       str "accounts.setDefault";
data OP_ACC_PAUSE     str "accounts.pause";
data OP_ACC_RESUME    str "accounts.resume";
data OP_ACC_HEALTH    str "accounts.health";

// Login ops
data OP_ZL_QR         str "zalo.startQrLogin";
data OP_WA_QR         str "conversationNetwork.startWhatsappQr";
data OP_WA_CQR        str "conversationNetwork.cancelWhatsappQr";
data OP_TG_QR         str "conversationNetwork.startTelegramQr";
data OP_TG_PHONE      str "conversationNetwork.startTelegramPhone";
data OP_TG_CODE       str "conversationNetwork.submitTelegramCode";
data OP_TG_PASS       str "conversationNetwork.submitTelegramPassword";
data OP_TG_CANCEL     str "conversationNetwork.cancelTelegramLogin";

// Sidecar & channel op matchers
data OP_PFX_LIC       str "license.";
data OP_PFX_UTIL      str "util.";
data OP_PFX_IMP       str "importLeads.";
data OP_SMTP_TEST     str "templates.testSmtpConnection";
data OP_EMAIL_OUT     str "campaigns.sendEmailOutreach";
data OP_FB_DISC       str "facebook.discoverPages";
data OP_FB_SAVE       str "facebook.saveAccount";
data OP_CAT_LOAD      str "catalog.loadCountry";
data OP_PFX_GM        str "googleMaps.";
data OP_PFX_GMM       str "googleMapsMore.";
data OP_MED_INFO      str "media.info";
data OP_MED_STAGE     str "conversationNetwork.stageAttachmentPaths";
data OP_MED_DISC      str "conversationNetwork.discardStagedAttachment";
data OP_MED_SINFO     str "conversationNetwork.stagedAttachmentInfo";
data OP_MED_WAQRP     str "conversationNetwork.whatsappQrPngPath";
data OP_MED_IGRP      str "conversationNetwork.importGroupMembers";
data OP_MED_REACT     str "conversationActions.messageReactions";
data OP_CN_DL         str "conversationNetwork.downloadAttachment";
data OP_CA_SEND       str "conversationActions.sendMessage";
data OP_CA_BATCH      str "conversationActions.sendBatch";
data OP_CN_DIRECT     str "conversationNetwork.startDirect";
data OP_CN_FWD        str "conversationNetwork.forwardMessage";
data OP_PFX_ZALO      str "zalo.";
data OP_ZL_OUTR       str "campaigns.startZaloOutreach";
data OP_ZL_STKS       str "conversationNetwork.searchStickers";
data OP_ZL_STKD       str "conversationNetwork.stickerDetail";
data OP_ZL_RECALL     str "conversationNetwork.recallMessage";
data OP_ZL_REACT      str "conversationNetwork.setReaction";
data OP_ZL_DEEP       str "conversationNetwork.deepScanGroupMembers";
data OP_ZL_HIST       str "conversationNetwork.syncZaloGroupHistory";
data OP_ZL_FRND       str "conversationNetwork.sendZaloFriendRequest";
data OP_PFX_TG        str "telegram.";
data OP_PFX_EMAIL     str "email.";
data OP_EMAIL_LIST    str "email.list";
data OP_TG_DISC       str "conversationNetwork.disconnectTelegramAccount";
data OP_TG_ACCS       str "conversationNetwork.telegramAccounts";
data OP_TG_DLM        str "telegram.downloadMedia";
data OP_WA_DLM        str "conversationNetwork.downloadWhatsappMedia";
data OP_PING          str "ping";
data OP_ENG_INFO      str "engine.info";

// JSON keys
data K_ID             str "id";
data K_ACC_ID         str "accountId";
data K_ACC_ID_S       str "account_id";
data K_CAID           str "channelAccountId";
data K_CAID_S         str "channel_account_id";
data K_CH             str "channel";
data K_INC_DIS        str "includeDisabled";
data K_INC_DIS_S      str "include_disabled";
data K_LABEL          str "label";
data K_COLOR          str "colorTag";
data K_COLOR_S        str "color_tag";
data K_PROXY          str "proxyUrl";
data K_PROXY_S        str "proxy_url";
data K_RATE           str "ratePolicyJson";
data K_RATE_S         str "rate_policy_json";
data K_CONV_ID        str "conversationId";
data K_CONV_ID_S      str "conversation_id";
data K_TCONVS         str "targetConversationIds";
data K_TCONVS_S       str "target_conversation_ids";
data K_MSG_ID         str "messageId";
data K_MSG_ID_S       str "message_id";
data K_SMSG_ID        str "sourceMessageId";
data K_SMSG_ID_S      str "source_message_id";
data K_ATT_ID         str "attachmentId";
data K_ATT_ID_S       str "attachment_id";
data K_ATMT_ID        str "attemptId";
data K_ATMT_ID_S      str "attempt_id";
data K_EVENT          str "event";
data K_DATA           str "data";
data K_OK             str "ok";
data K_STATUS         str "status";
data K_LIMIT          str "limit";

data P_EV_QUOT        str "\"event\":";
data P_ID_QUOT        str "\"id\":";
data P_LOGIN_SFX      str "-login-success";
data P_LOGIN_EX       str "login-success";
data P_CAID_PAT       str "\"channelAccountId\":";
data P_CAID_SPAT      str "\"channel_account_id\":";
data P_CH_ZALO_JSON   str "\"channel\":\"zalo\"";

// JSON formatting pieces
data J_REQ_1          str "{\"id\":";
data J_REQ_2          str ",\"op\":\"";
data J_REQ_3          str "\",\"args\":";
data J_EMPTY_OBJ      str "{}";
data J_NULL           str "null";
data J_TRUE           str "true";
data J_FALSE          str "false";
data J_HEX            str "0123456789abcdef";

data J_EV_ASC_1       str "{\"event\":\"account-status-changed\",\"data\":{\"channelAccountId\":";
data J_EV_ASC_2       str ",\"channel\":\"";
data J_EV_ASC_3       str "\",\"status\":\"";
data J_EV_ASC_4       str "\",\"workerRunning\":";
data J_EV_ASC_5       str ",\"workerPid\":";
data J_EV_ASC_6       str ",\"pausedAt\":";
data J_EV_ASC_7       str "}}";
data J_CAID_INJ       str ",\"channelAccountId\":";

data J_ST_RUNNING     str "running";
data J_ST_PAUSED      str "paused";
data J_ST_RECOVER     str "recovering";
data J_ST_STOPPED     str "stopped";
data J_ST_DEAD        str "dead";

// Account JSON keys
data J_A_ID           str "{\"id\":";
data J_A_CH           str ",\"channel\":\"";
data J_A_PKEY         str "\",\"providerAccountKey\":\"";
data J_A_DNAME        str "\",\"displayName\":\"";
data J_A_LABEL        str "\",\"label\":";
data J_A_COLOR        str ",\"colorTag\":\"";
data J_A_DEF          str "\",\"isDefault\":";
data J_A_EN           str ",\"enabled\":";
data J_A_PAUSED       str ",\"pausedAt\":";
data J_A_PROXY        str ",\"proxyUrl\":";
data J_A_RATE         str ",\"ratePolicyJson\":\"";
data J_A_HEALTH       str "\",\"healthJson\":\"";
data J_A_CONN         str "\",\"connectionStatus\":\"";
data J_A_WRUN         str "\",\"workerRunning\":";
data J_A_WPID         str ",\"workerPid\":";
data J_A_TOUT         str ",\"todayOutbound\":";
data J_A_TCOLD        str ",\"todayColdOutbound\":";
data J_A_TFAIL        str ",\"todayFailed\":";
data J_A_STATUS       str ",\"status\":\"";

data J_H_HDR1         str "{\"poolMax\":32,\"activeCount\":";
data J_H_HDR2         str ",\"ephemeralCount\":";
data J_H_HDR3         str ",\"accounts\":[";
data J_H_CAID         str ",\"channelAccountId\":";
data J_H_STATE        str ",\"state\":\"";
data J_H_PID          str ",\"pid\":";
data J_H_RCNT         str ",\"restartCount\":";
data J_H_BOFF         str ",\"backoffUntilMs\":";
data J_H_LSENT        str ",\"lastSentAt\":";

// Error messages
data E_BAD_REQ        str "invalid request";
data E_BAD_ID         str "missing or invalid account id";
data E_NOT_FOUND      str "account not found";
data E_BAD_COLOR      str "invalid colorTag (allowed: slate, blue, emerald, amber, rose, violet, cyan, indigo)";
data E_BAD_PROXY      str "invalid proxyUrl";
data E_BAD_RATE       str "ratePolicyJson must be a valid JSON object";
data E_DISABLED       str "account is disabled";
data E_DB_ERR         str "database error";
data E_UNSUP          str "unsupported accounts operation";
data E_BAD_STATUS     str "invalid status (allowed: active, paused, disconnected)";
data E_BAD_CH         str "invalid channel (allowed: zalo, whatsapp, telegram, email, messenger)";
data E_BAD_LIMIT      str "invalid limit (must be integer 1..200)";

// Inbox query JSON pieces
data J_INB_HDR        str "{\"items\":[";
data J_INB_FTR        str "],\"total\":";
data J_INB_KEY        str ",\"key\":\"conversation:";
data J_INB_CID        str "\",\"conversationId\":";
data J_INB_KIND       str ",\"kind\":\"";
data J_INB_ACCID      str "\",\"account_id\":";
data J_INB_ACCLBL     str ",\"account_label\":\"";
data J_INB_TITLE      str "\",\"title\":\"";
data J_INB_AVATAR     str "\",\"avatarUrl\":";
data J_INB_LEAD       str ",\"leadId\":";
data J_INB_IDENT      str ",\"identityId\":";
data J_INB_PREV       str ",\"lastMessagePreview\":";
data J_INB_LMAT       str ",\"lastMessageAt\":";
data J_INB_UCNT       str ",\"unreadCount\":";
data J_INB_CHS1       str ",\"channels\":[{\"channel\":\"";
data J_INB_CHS2       str "\",\"messageCount\":";
data J_INB_CHS3       str ",\"unreadCount\":";
data J_INB_RT_EMPTY   str "}],\"replyTargets\":[]";
data J_INB_RT1        str "}],\"replyTargets\":[{\"conversationId\":";
data J_INB_RT2        str ",\"channelAccountId\":";
data J_INB_RT3        str ",\"channel\":\"";
data J_INB_RT4        str "\",\"accountDisplayName\":\"";
data J_INB_RT5        str "\",\"accountLabel\":\"";
data J_INB_RT6        str "\",\"conversationKind\":\"";
data J_INB_RT7        str "\",\"lastMessageAt\":";
data J_INB_RT8        str "}]";
data J_INB_PIN        str ",\"isPinned\":";
data J_INB_PINAT      str ",\"pinnedAt\":";
data J_INB_MUTE       str ",\"isMuted\":";
data J_INB_MUTEAT     str ",\"mutedUntil\":";

// ---------------- Low-level Helpers ----------------

func now_ms() { return sys_clock(1) / 1000000; }

func st16le(off, v) {
  pb[off]     = v & 255;
  pb[off + 1] = (v >> 8) & 255;
  return 0;
}

func st32le(off, v) {
  pb[off]     = v & 255;
  pb[off + 1] = (v >> 8) & 255;
  pb[off + 2] = (v >> 16) & 255;
  pb[off + 3] = (v >> 24) & 255;
  return 0;
}

func st64le(off, v) {
  st32le(off, v & 4294967295);
  st32le(off + 4, (v >> 32) & 4294967295);
  return 0;
}

func ld16le(off) {
  return pb[off] | (pb[off + 1] << 8);
}

func ld32le(off) {
  return pb[off] | (pb[off + 1] << 8) | (pb[off + 2] << 16) | (pb[off + 3] << 24);
}

func ld32s(off) {
  let x = ld32le(off);
  if (x >= 2147483648) { return x - 4294967296; }
  return x;
}

func ld64le(off) {
  let lo = ld32le(off);
  let hi = ld32le(off + 4);
  return lo | (hi << 32);
}

func put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) { pb[dst + i] = cd[soff + i]; i += 1; }
  return dst + slen;
}

func put_pb(dst, src, n) {
  let i = 0;
  while (i < n) { pb[dst + i] = pb[src + i]; i += 1; }
  return dst + n;
}

func put_paths(dst, poff, n) {
  let i = 0;
  while (i < n) { pb[dst + i] = paths[poff + i]; i += 1; }
  return dst + n;
}

func put_i64(dst, v) {
  let p = dst;
  if (v < 0) {
    pb[p] = 45;
    p += 1;
    v = 0 - v;
  }
  if (v == 0) {
    pb[p] = 48;
    return p + 1;
  }
  let start = p;
  while (v > 0) {
    pb[p] = 48 + (v % 10);
    p += 1;
    v = v / 10;
  }
  let l = start;
  let r = p - 1;
  while (l < r) {
    let t = pb[l];
    pb[l] = pb[r];
    pb[r] = t;
    l += 1;
    r -= 1;
  }
  return p;
}

func put_json_esc_pb(dst, src, n) {
  let p = dst;
  let i = 0;
  while (i < n) {
    if (p + 8 >= PB_TOTAL) { break; }
    let c = pb[src + i];
    if (c == 34 || c == 92) {
      pb[p] = 92; pb[p + 1] = c; p += 2;
    } else if (c == 10) {
      pb[p] = 92; pb[p + 1] = 110; p += 2;
    } else if (c == 13) {
      pb[p] = 92; pb[p + 1] = 114; p += 2;
    } else if (c == 9) {
      pb[p] = 92; pb[p + 1] = 116; p += 2;
    } else if (c < 32) {
      pb[p] = 92; pb[p + 1] = 117; pb[p + 2] = 48; pb[p + 3] = 48;
      pb[p + 4] = cd[J_HEX.off + ((c >> 4) & 15)];
      pb[p + 5] = cd[J_HEX.off + (c & 15)];
      p += 6;
    } else {
      pb[p] = c; p += 1;
    }
    i += 1;
  }
  return p;
}

func pb_eq_cd(off, len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (pb[off + i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func pb_starts_cd(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (pb[off + i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func pb_ends_cd(off, len, soff, slen) {
  if (len < slen) { return 0; }
  let start = off + len - slen;
  let i = 0;
  while (i < slen) {
    if (pb[start + i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func tx_eq_cd(len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (tx[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func tx_starts_cd(len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (tx[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func jout_eq_cd(len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (jout[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func find_key(node, soff, slen) {
  let i = 0;
  while (i < slen) { jout[i] = cd[soff + i]; i += 1; }
  return json::obj_find_key(node, 0, slen);
}

func ensure_jsrc(need) {
  let cur = region_len(jsrc);
  if (cur < need) {
    let diff = need - cur;
    if (diff < 65536) { diff = 65536; }
    region_grow(jsrc, diff);
  }
  return 0;
}

func write_all_pb(fd, off, len) {
  let sent = 0;
  while (sent < len) {
    let n = c_write(fd, @pb(off + sent, len - sent), len - sent);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func write_all_tx(fd, off, len) {
  let sent = 0;
  while (sent < len) {
    let n = c_write(fd, @tx(off + sent, len - sent), len - sent);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func sleep_ms(ms) {
  c_poll(@pb(M_POLL, 8), 0, ms);
  return 0;
}

func ch_from_pb(off, len) {
  if (pb_eq_cd(off, len, S_CH_WA.off, S_CH_WA.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_CH_ZALO.off, S_CH_ZALO.len) == 1) { return 2; }
  if (pb_eq_cd(off, len, S_CH_TG.off, S_CH_TG.len) == 1) { return 3; }
  if (pb_eq_cd(off, len, S_CH_EMAIL.off, S_CH_EMAIL.len) == 1) { return 4; }
  return 0;
}

func put_ch_name(dst, ch) {
  if (ch == 1) { return put_cd(dst, S_CH_WA.off, S_CH_WA.len); }
  if (ch == 2) { return put_cd(dst, S_CH_ZALO.off, S_CH_ZALO.len); }
  if (ch == 4) { return put_cd(dst, S_CH_EMAIL.off, S_CH_EMAIL.len); }
  return put_cd(dst, S_CH_TG.off, S_CH_TG.len);
}

func ch_bin_avail(ch) {
  if (ch == 1) { return meta[13]; }
  if (ch == 2) { return meta[55]; }
  if (ch == 3) { return meta[103]; }
  if (ch == 4) { return pm[PM_EMAIL_BIN_AVAIL]; }
  return 0;
}

func ch_user_stopped(ch) {
  if (ch == 1) { return meta[112]; }
  if (ch == 2) { return meta[113]; }
  if (ch == 3) { return meta[114]; }
  if (ch == 4) { return pm[PM_EMAIL_USER_STOP]; }
  return 0;
}

export func refresh_email_bin_avail() {
  let blen = pm[PM_EMAIL_BIN_LEN];
  if (blen <= 0 || blen > 3900) {
    pm[PM_EMAIL_BIN_AVAIL] = 0;
    return 0;
  }
  pb[PB_EMAIL_BIN + blen] = 0;
  if (c_access(@pb(PB_EMAIL_BIN, blen + 1), 1) == 0) {
    pm[PM_EMAIL_BIN_AVAIL] = 1;
    return 1;
  }
  pm[PM_EMAIL_BIN_AVAIL] = 0;
  return 0;
}

func has_active_email_in_db() {
  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return 0; }
  let st = prep_cd_sql(db, S_SQL_HAS_CH.off, S_SQL_HAS_CH.len);
  let has = 0;
  if (st != 0) {
    let ce = put_cd(M_TMP1, S_CH_EMAIL.off, S_CH_EMAIL.len);
    sql_bind_txt(st, 1, @pb(M_TMP1, ce - M_TMP1), ce - M_TMP1, -1);
    if (sql_step(st) == SQLITE_ROW) { has = 1; }
    sql_fin(st);
  }
  sql_close(db);
  return has;
}

func ch_bin_off(ch) {
  if (ch == 1) { return 8192; }
  if (ch == 2) { return 20480; }
  return 40960;
}

func ch_bin_len(ch) {
  if (ch == 1) { return meta[22]; }
  if (ch == 2) { return meta[54]; }
  if (ch == 4) { return pm[PM_EMAIL_BIN_LEN]; }
  return meta[102];
}

func get_bin_mode(ch) {
  if (ch == 1) { return pm[PM_BIN_MODE_1]; }
  if (ch == 2) { return pm[PM_BIN_MODE_2]; }
  if (ch == 3) { return pm[PM_BIN_MODE_3]; }
  return 0;
}

func set_bin_mode(ch, v) {
  if (ch == 1) { pm[PM_BIN_MODE_1] = v; }
  else if (ch == 2) { pm[PM_BIN_MODE_2] = v; }
  else if (ch == 3) { pm[PM_BIN_MODE_3] = v; }
  return 0;
}

// ---------------- SQLite Helpers ----------------

func jout_ld32le(off) {
  return jout[off] | (jout[off + 1] << 8) | (jout[off + 2] << 16) | (jout[off + 3] << 24);
}

func jout_ld64le(off) {
  let lo = jout_ld32le(off);
  let hi = jout_ld32le(off + 4);
  return lo | (hi << 32);
}

func open_db(flags) {
  let dblen = meta[33];
  if (dblen <= 0 || dblen > 2000) { return 0; }
  let p = put_paths(PB_SQL_SCR, 17408, dblen);
  pb[p] = 0;
  let k = 0; while (k < 8) { jout[k] = 0; k += 1; }
  let rc = sql_open(@pb(PB_SQL_SCR, dblen + 1), @jout(0, 8), flags, 0);
  let db = jout_ld64le(0);
  if (rc != 0 || db == 0) {
    if (db != 0) { sql_close(db); }
    return 0;
  }
  sql_busy(db, 5000);
  return db;
}

func exec_cd_sql(db, soff, slen) {
  put_cd(PB_SQL_SCR, soff, slen);
  // NUL is included in slen for exec strings, ensure trailing NUL anyway
  pb[PB_SQL_SCR + slen] = 0;
  return sql_exec(db, @pb(PB_SQL_SCR, slen + 1), 0, 0, 0);
}

func prep_cd_sql(db, soff, slen) {
  put_cd(PB_SQL_SCR, soff, slen);
  return prep_scr_sql(db, slen);
}

// Prepare the slen bytes of SQL already at PB_SQL_SCR.
func prep_scr_sql(db, slen) {
  let k = 0; while (k < 8) { jout[k] = 0; k += 1; }
  let rc = sql_prep(db, @pb(PB_SQL_SCR, slen), slen, @jout(0, 8), 0);
  let st = jout_ld64le(0);
  if (rc != 0 || st == 0) { return 0; }
  return st;
}

func read_col_str(stmt, col, dst, max_len) {
  let ct = sql_col_type(stmt, col);
  if (ct == SQLITE_NULL) { return -1; }
  let ptr = sql_col_txt(stmt, col);
  let n = sql_col_len(stmt, col);
  if (ptr == 0 || n < 0) { return 0; }
  let cut = n > max_len ? 1 : 0;
  if (cut == 1) { n = max_len; }
  if (n > 0) { c_memcpy(@pb(dst, n), ptr, n); }
  // RS #650: a byte limit can split a character. Find the last lead byte and drop its character when incomplete.
  if (cut == 1 && n > 0) {
    let i = n - 1;
    while (i > 0 && i > n - 4 && (pb[dst + i] & 192) == 128) { i -= 1; }
    let lead = pb[dst + i];
    let need = lead >= 240 ? 4 : (lead >= 224 ? 3 : (lead >= 192 ? 2 : 1));
    if (i + need > n) { n = i; }
  }
  pb[dst + n] = 0;
  return n;
}

// ---------------- Event Bus Delivery ----------------

func push_event_pb(off, len) {
  if (len <= 0 || len >= 262000) { return 0; }
  // 1. Store into 256-slot event ring (ev / evm)
  let clamp = len > 1024 ? 1024 : len;
  let seq = meta[26] + 1;
  let head = meta[27];
  let dst = head * 1024;
  let i = 0;
  while (i < clamp) { ev[dst + i] = pb[off + i]; i += 1; }
  evm[head * 2] = seq;
  evm[head * 2 + 1] = clamp;
  meta[26] = seq;
  meta[27] = (head + 1) % 256;

  // 2. Push to desktop stdout / unix client
  let is_dm = meta[104] == 1 ? 1 : 0;
  let ufd = meta[124];
  if (is_dm == 1 || ufd >= 0) {
    let prev = pb[off + len];
    pb[off + len] = 10;
    if (is_dm == 1) {
      write_all_pb(1, off, len + 1);
    }
    if (ufd >= 0) {
      if (write_all_pb(ufd, off, len + 1) < 0) {
        meta[110] = 1;
      }
    }
    pb[off + len] = prev;
  }
  return seq;
}

// st_pack = (ch << 8) | st_code; paused_len > 0 reads ISO timestamp from M_TMP3[0..paused_len]
func emit_account_status(aid, st_pack, pid, paused_len) {
  let ch = (st_pack >> 8) & 15;
  let st_code = st_pack & 255;
  let p = PB_EV_SCR;
  p = put_cd(p, J_EV_ASC_1.off, J_EV_ASC_1.len);
  p = put_i64(p, aid);
  p = put_cd(p, J_EV_ASC_2.off, J_EV_ASC_2.len);
  p = put_ch_name(p, ch);
  p = put_cd(p, J_EV_ASC_3.off, J_EV_ASC_3.len);
  if (st_code == 1) { p = put_cd(p, J_ST_RUNNING.off, J_ST_RUNNING.len); }
  else if (st_code == 2) { p = put_cd(p, J_ST_PAUSED.off, J_ST_PAUSED.len); }
  else if (st_code == 3) { p = put_cd(p, J_ST_RECOVER.off, J_ST_RECOVER.len); }
  else if (st_code == 4) { p = put_cd(p, J_ST_DEAD.off, J_ST_DEAD.len); }
  else { p = put_cd(p, J_ST_STOPPED.off, J_ST_STOPPED.len); }
  p = put_cd(p, J_EV_ASC_4.off, J_EV_ASC_4.len);
  if (pid > 0 && st_code == 1) { p = put_cd(p, J_TRUE.off, J_TRUE.len); }
  else { p = put_cd(p, J_FALSE.off, J_FALSE.len); }
  p = put_cd(p, J_EV_ASC_5.off, J_EV_ASC_5.len);
  p = put_i64(p, pid > 0 ? pid : 0);
  p = put_cd(p, J_EV_ASC_6.off, J_EV_ASC_6.len);
  if (paused_len > 0) {
    pb[p] = 34; p += 1;
    p = put_json_esc_pb(p, M_TMP3, paused_len);
    pb[p] = 34; p += 1;
  } else {
    p = put_cd(p, J_NULL.off, J_NULL.len);
  }
  p = put_cd(p, J_EV_ASC_7.off, J_EV_ASC_7.len);
  push_event_pb(PB_EV_SCR, p - PB_EV_SCR);
  return 0;
}

// Forward a worker event line in PB_LINE_SCR[0..len], injecting ,"channelAccountId":<aid> if aid > 0 and missing.
func forward_worker_event(len, aid) {
  if (len <= 0 || len >= 260000) { return 0; }
  if (aid <= 0) {
    return push_event_pb(PB_LINE_SCR, len);
  }
  // Check if channelAccountId or channel_account_id already present
  if (pb_find_cd(PB_LINE_SCR, len, P_CAID_PAT.off, P_CAID_PAT.len) >= 0 ||
      pb_find_cd(PB_LINE_SCR, len, P_CAID_SPAT.off, P_CAID_SPAT.len) >= 0) {
    return push_event_pb(PB_LINE_SCR, len);
  }
  // Inject before final '}'
  let end = len - 1;
  while (end >= 0 && (pb[PB_LINE_SCR + end] == 32 || pb[PB_LINE_SCR + end] == 13 || pb[PB_LINE_SCR + end] == 9)) {
    end -= 1;
  }
  if (end <= 1 || pb[PB_LINE_SCR + end] != 125) {
    return push_event_pb(PB_LINE_SCR, len);
  }
  let p = PB_EV_SCR;
  p = put_pb(p, PB_LINE_SCR, end);
  p = put_cd(p, J_CAID_INJ.off, J_CAID_INJ.len);
  p = put_i64(p, aid);
  pb[p] = 125; p += 1;
  return push_event_pb(PB_EV_SCR, p - PB_EV_SCR);
}

func pb_find_cd(base, len, soff, slen) {
  if (len < slen) { return -1; }
  let lim = len - slen + 1;
  let i = 0;
  while (i < lim) {
    let ok = 1;
    let j = 0;
    while (j < slen) {
      if (pb[base + i + j] != cd[soff + j]) { ok = 0; break; }
      j += 1;
    }
    if (ok == 1) { return i + slen; }
    i += 1;
  }
  return -1;
}

func pb_parse_uint(base, pos, len) {
  let i = pos;
  while (i < len) {
    let c = pb[base + i];
    if (c == 32 || c == 9 || c == 34 || c == 91 || c == 10 || c == 13) { i += 1; }
    else { break; }
  }
  let v = 0;
  let dig = 0;
  while (i < len) {
    let c = pb[base + i];
    if (c >= 48 && c <= 57) {
      v = v * 10 + (c - 48);
      dig += 1;
      i += 1;
    } else {
      break;
    }
  }
  if (dig == 0) { return -1; }
  return v;
}

// ---------------- Init ----------------

export func init() {
  region_new(pm, 1024);
  region_new(pb, PB_TOTAL);
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    pm[b + 0] = 0;
    pm[b + 3] = 0;
    pm[b + 4] = -1;
    pm[b + 5] = -1;
    pm[b + 6] = 0;
    pm[b + 12] = 10;
    s += 1;
  }
  let e = 0;
  while (e < MAX_EPH) {
    let eb = EPH_BASE + e * SLOT_STRIDE;
    pm[eb + 0] = 0;
    pm[eb + 2] = 0;
    pm[eb + 3] = -1;
    pm[eb + 4] = -1;
    pm[eb + 6] = 10;
    e += 1;
  }
  pm[PM_INIT] = 1;
  pm[PM_ATT_SEQ] = 1;
  return 0;
}

// ---------------- 1. Idempotent SQLite Schema Migration ----------------

export func migrate_db() {
  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return -1; }
  exec_cd_sql(db, S_PRAGMA_WAL.off, S_PRAGMA_WAL.len);

  // Inspect existing columns of channel_accounts via PRAGMA table_info
  let cols_mask = 0;
  let table_exists = 0;
  let st = prep_cd_sql(db, S_PRAGMA_TINFO.off, S_PRAGMA_TINFO.len);
  if (st != 0) {
    while (sql_step(st) == SQLITE_ROW) {
      table_exists = 1;
      let n = read_col_str(st, 1, M_TMP1, 128);
      if (n > 0) {
        if (pb_eq_cd(M_TMP1, n, S_COL_LABEL.off, S_COL_LABEL.len) == 1) { cols_mask |= 1; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_COLOR.off, S_COL_COLOR.len) == 1) { cols_mask |= 2; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_DEFAULT.off, S_COL_DEFAULT.len) == 1) { cols_mask |= 4; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_PAUSED.off, S_COL_PAUSED.len) == 1) { cols_mask |= 8; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_PROXY.off, S_COL_PROXY.len) == 1) { cols_mask |= 16; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_RATE.off, S_COL_RATE.len) == 1) { cols_mask |= 32; }
        else if (pb_eq_cd(M_TMP1, n, S_COL_HEALTH.off, S_COL_HEALTH.len) == 1) { cols_mask |= 64; }
      }
    }
    sql_fin(st);
  }

  if (table_exists == 1) {
    if ((cols_mask & 1) == 0)  { exec_cd_sql(db, S_ALT_LABEL.off, S_ALT_LABEL.len); }
    if ((cols_mask & 2) == 0)  { exec_cd_sql(db, S_ALT_COLOR.off, S_ALT_COLOR.len); }
    if ((cols_mask & 4) == 0)  { exec_cd_sql(db, S_ALT_DEFAULT.off, S_ALT_DEFAULT.len); }
    if ((cols_mask & 8) == 0)  { exec_cd_sql(db, S_ALT_PAUSED.off, S_ALT_PAUSED.len); }
    if ((cols_mask & 16) == 0) { exec_cd_sql(db, S_ALT_PROXY.off, S_ALT_PROXY.len); }
    if ((cols_mask & 32) == 0) { exec_cd_sql(db, S_ALT_RATE.off, S_ALT_RATE.len); }
    if ((cols_mask & 64) == 0) { exec_cd_sql(db, S_ALT_HEALTH.off, S_ALT_HEALTH.len); }
    exec_cd_sql(db, S_CREATE_IDX_DEF.off, S_CREATE_IDX_DEF.len);
    exec_cd_sql(db, S_CREATE_DAILY.off, S_CREATE_DAILY.len);
    exec_cd_sql(db, S_CREATE_EMAIL.off, S_CREATE_EMAIL.len);
    migrate_wa_campaigns_w4(db);
    pm[PM_MIGRATED] = 1;
  }
  sql_close(db);
  return table_exists;
}

// ---------------- Process Spawning & Cleanup ----------------

// Reap/terminate a process cleanly (SIGTERM -> poll up to 1500ms -> SIGKILL fallback) and close fds.
func terminate_proc(pid, fd_in, fd_out) {
  if (fd_in >= 0) { c_close(fd_in); }
  if (fd_out >= 0) { c_close(fd_out); }
  if (pid <= 0) { return 0; }
  c_kill(pid, 15);
  let i = 0;
  let reaped = 0;
  while (i < 75) {
    st32le(M_WSTAT, 0);
    let wr = c_wait4(pid, @pb(M_WSTAT, 4), 1, 0);
    if (wr != 0) { reaped = 1; break; }
    sleep_ms(20);
    i += 1;
  }
  if (reaped == 0) {
    c_kill(pid, 9);
    c_wait4(pid, @pb(M_WSTAT, 4), 0, 0);
  }
  return 0;
}

func read_proxy_for_account(aid) {
  if (aid <= 0) { return 0; }
  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return 0; }
  let st = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  let plen = 0;
  if (st != 0) {
    sql_bind_i64(st, 1, aid);
    if (sql_step(st) == SQLITE_ROW) {
      let n = read_col_str(st, 3, M_TMP3, 512);
      if (n > 0) {
        plen = proxy_unmask_for_account(aid, M_TMP3, n, M_ENV_V);
        pb_zero(M_TMP3, 512);
      }
    }
    sql_fin(st);
  }
  sql_close(db);
  return plen;
}

// Spawn child worker process with arbitrary argv via fork + strdup + execv.
// mode: 0 = legacy (no --account-id), 1 = --account-id <aid>, 2 = --login-only --attempt-id <att>
// Returns pid (>0) and stores parent fd_in/fd_out in M_TMP1 (st32le +0, +4); or <= 0 on failure.
func spawn_worker_raw(ch, mode, aid, att_slot) {
  let blen = ch_bin_len(ch);
  if (blen <= 0 || blen > 3900) { return -1; }
  let boff = ch_bin_off(ch);
  let ddlen = meta[20];
  if (ddlen <= 0 || ddlen > 3900) { return -1; }

  // Read optional proxy_url before fork (never call SQLite after fork)
  let proxy_len = 0;
  if (mode == 1 && aid > 0) {
    proxy_len = read_proxy_for_account(aid);
  }

  // Build NUL-terminated strings in PB_ARGV_STR and record (off, len) in M_TMP2 (i32 pairs)
  let sp = PB_ARGV_STR;
  let argc = 0;

  // argv[0] = bin path
  let a0 = sp;
  if (ch == 4) {
    sp = put_pb(sp, PB_EMAIL_BIN, blen); pb[sp] = 0; sp += 1;
  } else {
    sp = put_paths(sp, boff, blen); pb[sp] = 0; sp += 1;
  }
  st32le(M_TMP2 + argc * 8, a0); st32le(M_TMP2 + argc * 8 + 4, blen); argc += 1;

  // argv[1..2] = "--data-dir", <dataDir>
  let a1 = sp;
  sp = put_cd(sp, S_FLG_DATADIR.off, S_FLG_DATADIR.len); pb[sp] = 0; sp += 1;
  st32le(M_TMP2 + argc * 8, a1); st32le(M_TMP2 + argc * 8 + 4, S_FLG_DATADIR.len); argc += 1;

  let a2 = sp;
  sp = put_paths(sp, 0, ddlen); pb[sp] = 0; sp += 1;
  st32le(M_TMP2 + argc * 8, a2); st32le(M_TMP2 + argc * 8 + 4, ddlen); argc += 1;

  // Optional --secret-store=<v>
  let sslen = meta[23];
  if (sslen > 0 && sslen < 512) {
    let a3 = sp;
    sp = put_paths(sp, 14336, sslen); pb[sp] = 0; sp += 1;
    st32le(M_TMP2 + argc * 8, a3); st32le(M_TMP2 + argc * 8 + 4, sslen); argc += 1;
  }

  // Optional --secrets-dir=<dir>
  let sdlen = meta[24];
  if (sdlen > 0 && sdlen < 2000) {
    let a4 = sp;
    sp = put_paths(sp, 15360, sdlen); pb[sp] = 0; sp += 1;
    st32le(M_TMP2 + argc * 8, a4); st32le(M_TMP2 + argc * 8 + 4, sdlen); argc += 1;
  }

  if (mode == 1 && aid > 0) {
    let f1 = sp;
    sp = put_cd(sp, S_FLG_ACCID.off, S_FLG_ACCID.len); pb[sp] = 0; sp += 1;
    st32le(M_TMP2 + argc * 8, f1); st32le(M_TMP2 + argc * 8 + 4, S_FLG_ACCID.len); argc += 1;

    let v1 = sp;
    let v1e = put_i64(sp, aid); pb[v1e] = 0;
    st32le(M_TMP2 + argc * 8, v1); st32le(M_TMP2 + argc * 8 + 4, v1e - v1); argc += 1;
    sp = v1e + 1;
  } else if (mode == 2) {
    let f2 = sp;
    sp = put_cd(sp, S_FLG_LOGIN.off, S_FLG_LOGIN.len); pb[sp] = 0; sp += 1;
    st32le(M_TMP2 + argc * 8, f2); st32le(M_TMP2 + argc * 8 + 4, S_FLG_LOGIN.len); argc += 1;

    let att_len = pm[EPH_BASE + att_slot * SLOT_STRIDE + 8];
    if (att_len > 0 && att_len < 120) {
      let f3 = sp;
      sp = put_cd(sp, S_FLG_ATTID.off, S_FLG_ATTID.len); pb[sp] = 0; sp += 1;
      st32le(M_TMP2 + argc * 8, f3); st32le(M_TMP2 + argc * 8 + 4, S_FLG_ATTID.len); argc += 1;

      let v3 = sp;
      let att_off = PB_EPH_ATT + att_slot * 128;
      sp = put_pb(sp, att_off, att_len); pb[sp] = 0; sp += 1;
      st32le(M_TMP2 + argc * 8, v3); st32le(M_TMP2 + argc * 8 + 4, att_len); argc += 1;
    }
  }

  // Create O_CLOEXEC pipes so sibling workers never inherit each other's FDs
  if (c_pipe2(@pb(M_PIPE1, 8), O_CLOEXEC) < 0) { return -1; }
  if (c_pipe2(@pb(M_PIPE2, 8), O_CLOEXEC) < 0) {
    c_close(ld32s(M_PIPE1));
    c_close(ld32s(M_PIPE1 + 4));
    return -1;
  }
  let in_r  = ld32s(M_PIPE1);
  let in_w  = ld32s(M_PIPE1 + 4);
  let out_r = ld32s(M_PIPE2);
  let out_w = ld32s(M_PIPE2 + 4);

  let pid = c_fork();
  if (pid < 0) {
    pb_zero(M_ENV_V, 576);
    c_close(in_r); c_close(in_w); c_close(out_r); c_close(out_w);
    return -1;
  }
  if (pid == 0) {
    c_dup2(in_r, 0);
    c_dup2(out_w, 1);
    c_close(in_r); c_close(in_w); c_close(out_r); c_close(out_w);

    if (proxy_len > 0) {
      let kp = put_cd(M_ENV_K, S_ENV_PROXY.off, S_ENV_PROXY.len);
      pb[kp] = 0;
      pb[M_ENV_V + proxy_len] = 0;
      c_setenv(@pb(M_ENV_K, S_ENV_PROXY.len + 1), @pb(M_ENV_V, proxy_len + 1), 1);
      pb_zero(M_ENV_V, 576);
    }

    let k = 0;
    while (k < argc) {
      let ao = ld32le(M_TMP2 + k * 8);
      let al = ld32le(M_TMP2 + k * 8 + 4);
      let ptr = c_strdup(@pb(ao, al + 1));
      st64le(PB_ARGV_PTRS + k * 8, ptr);
      k += 1;
    }
    st64le(PB_ARGV_PTRS + argc * 8, 0);
    c_execv(@pb(a0, blen + 1), @pb(PB_ARGV_PTRS, (argc + 1) * 8));
    c_exit(127);
  }

  // Parent: immediately zeroize decrypted proxy credential buffer after fork
  pb_zero(M_ENV_V, 576);
  c_close(in_r);
  c_close(out_w);
  st32le(M_TMP1, in_w);
  st32le(M_TMP1 + 4, out_r);
  return pid;
}

// ---------------- Pool Slot Management ----------------

func find_slot_by_account(aid) {
  if (aid <= 0) { return -1; }
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1 && pm[b + 2] == aid) { return s; }
    s += 1;
  }
  return -1;
}

func find_legacy_slot(ch) {
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1 && pm[b + 1] == ch && pm[b + 2] == 0) { return s; }
    s += 1;
  }
  return -1;
}

func find_any_running_slot(ch) {
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1 && pm[b + 1] == ch && pm[b + 3] > 0 && pm[b + 6] == 1) { return s; }
    s += 1;
  }
  return -1;
}

func alloc_pool_slot(ch, aid) {
  let ex = aid > 0 ? find_slot_by_account(aid) : find_legacy_slot(ch);
  if (ex >= 0) { return ex; }
  // First look for completely unused slot
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 0) {
      pm[b + 0] = 1;
      pm[b + 1] = ch;
      pm[b + 2] = aid;
      pm[b + 3] = 0;
      pm[b + 4] = -1;
      pm[b + 5] = -1;
      pm[b + 6] = 0;
      pm[b + 7] = 0;
      pm[b + 8] = 0;
      pm[b + 9] = 0;
      pm[b + 10] = 0;
      pm[b + 11] = 0;
      pm[b + 12] = 10;
      pm[b + 13] = 0;
      pm[b + 14] = 0;
      pm[b + 15] = 0;
      return s;
    }
    s += 1;
  }
  // Recycle a stopped/paused slot if pool is full
  s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 3] <= 0 && (pm[b + 6] == 0 || pm[b + 6] == 2 || pm[b + 6] == 4)) {
      pm[b + 0] = 1;
      pm[b + 1] = ch;
      pm[b + 2] = aid;
      pm[b + 3] = 0;
      pm[b + 4] = -1;
      pm[b + 5] = -1;
      pm[b + 6] = 0;
      pm[b + 7] = 0;
      pm[b + 8] = 0;
      pm[b + 9] = 0;
      pm[b + 10] = 0;
      pm[b + 11] = 0;
      pm[b + 12] = 10;
      pm[b + 13] = 0;
      pm[b + 14] = 0;
      pm[b + 15] = 0;
      return s;
    }
    s += 1;
  }
  return -1;
}

func stop_pool_slot(s, new_state, mark_user_stop) {
  let b = s * SLOT_STRIDE;
  let pid = pm[b + 3];
  let fi  = pm[b + 4];
  let fo  = pm[b + 5];
  pm[b + 3] = 0;
  pm[b + 4] = -1;
  pm[b + 5] = -1;
  pm[b + 11] = 0;
  pm[b + 6] = new_state;
  if (mark_user_stop == 1) {
    pm[b + 13] = 1;
    pm[b + 7] = 0;
    pm[b + 8] = 0;
  }
  terminate_proc(pid, fi, fo);
  return 0;
}

// Spawn worker into allocated pool slot s. Handles automatic exit-64 fallback for legacy pre-Wave-1 binaries.
func spawn_pool_slot(s) {
  let b = s * SLOT_STRIDE;
  let ch = pm[b + 1];
  let aid = pm[b + 2];
  if (ch_bin_avail(ch) == 0) { return 0; }
  if (ch_user_stopped(ch) == 1) { return 0; }

  // Already alive?
  let cur_pid = pm[b + 3];
  if (cur_pid > 0) {
    st32le(M_WSTAT, 0);
    let wr = c_wait4(cur_pid, @pb(M_WSTAT, 4), 1, 0);
    if (wr == 0) { return 1; }
    stop_pool_slot(s, 0, 0);
  }

  let bmode = get_bin_mode(ch);
  let use_aid = (aid > 0 && bmode != 2) ? 1 : 0;

  // If binary is legacy (mode 2), ensure we don't spawn a duplicate process for the same channel
  if (use_aid == 0) {
    let existing = find_any_running_slot(ch);
    if (existing >= 0 && existing != s) {
      return 0;
    }
  }

  let pid = spawn_worker_raw(ch, use_aid, aid, 0);
  if (pid <= 0) { return 0; }
  let fi = ld32s(M_TMP1);
  let fo = ld32s(M_TMP1 + 4);

  // First time spawning this channel binary with --account-id: quick check for exit code 64 (unknown flag)
  // or 75 (single-lock legacy binary colliding with existing legacy slot)
  if (use_aid == 1 && bmode == 0) {
    st32le(M_POLL, fo); st16le(M_POLL + 4, 1); st16le(M_POLL + 6, 0);
    let prc = c_poll(@pb(M_POLL, 8), 1, 50);
    let rev = prc > 0 ? ld16le(M_POLL + 6) : 0;
    if ((rev & 24) != 0) {
      // Pipe closed immediately -> check exit status
      st32le(M_WSTAT, 0);
      let wr = c_wait4(pid, @pb(M_WSTAT, 4), 0, 0);
      let wst = ld32le(M_WSTAT);
      let ex_code = (wst >> 8) & 255;
      let is_legacy_exit = (wr == pid && (wst & 127) == 0 && (ex_code == 64 || (ex_code == 75 && find_legacy_slot(ch) >= 0))) ? 1 : 0;
      if (is_legacy_exit == 1) {
        c_close(fi);
        c_close(fo);
        set_bin_mode(ch, 2);
        // Fallback: if a running slot for ch already exists, caller will route to it
        if (find_any_running_slot(ch) >= 0) {
          pm[b + 0] = 0;
          return 0;
        }
        let pid2 = spawn_worker_raw(ch, 0, 0, 0);
        if (pid2 <= 0) { return 0; }
        pm[b + 3] = pid2;
        pm[b + 4] = ld32s(M_TMP1);
        pm[b + 5] = ld32s(M_TMP1 + 4);
        pm[b + 6] = 1;
        pm[b + 9] = now_ms();
        pm[b + 11] = 0;
        pm[b + 13] = 0;
        pm[b + 14] = 1;
        pm[b + 15] = 1;
        return 1;
      }
      // Crashed with non-legacy error
      c_close(fi);
      c_close(fo);
      return 0;
    }
    // Still alive after 50ms (or produced stdout) -> supports --account-id!
    set_bin_mode(ch, 1);
  }

  pm[b + 3] = pid;
  pm[b + 4] = fi;
  pm[b + 5] = fo;
  pm[b + 6] = 1;
  pm[b + 9] = now_ms();
  pm[b + 11] = 0;
  pm[b + 13] = 0;
  pm[b + 14] = use_aid == 1 ? 0 : 1;
  pm[b + 15] = 1;
  return 1;
}

// Handle unexpected death of pool slot s: reap, close FDs, schedule bounded exponential backoff.
func handle_slot_exit(s) {
  let b = s * SLOT_STRIDE;
  let pid = pm[b + 3];
  let fi  = pm[b + 4];
  let fo  = pm[b + 5];
  let ch  = pm[b + 1];
  let aid = pm[b + 2];
  let ustop = pm[b + 13];

  if (fi >= 0) { c_close(fi); }
  if (fo >= 0) { c_close(fo); }
  if (pid > 0) {
    st32le(M_WSTAT, 0);
    c_wait4(pid, @pb(M_WSTAT, 4), 1, 0);
    // If still not reaped (e.g. closed stdout before exiting), terminate cleanly
    st32le(M_WSTAT, 0);
    if (c_wait4(pid, @pb(M_WSTAT, 4), 1, 0) == 0) {
      terminate_proc(pid, -1, -1);
    }
  }
  pm[b + 3] = 0;
  pm[b + 4] = -1;
  pm[b + 5] = -1;
  pm[b + 11] = 0;

  if (ustop == 1 || ch_user_stopped(ch) == 1) {
    if (pm[b + 6] != 2) { pm[b + 6] = 0; }
    return 0;
  }

  // Unexpected crash -> bounded exponential backoff
  let now = now_ms();
  let wstart = pm[b + 10];
  let rcnt = pm[b + 7];
  if (wstart == 0 || (now - wstart) > RESTART_WIN_MS) {
    pm[b + 10] = now;
    rcnt = 0;
  }
  if (rcnt < MAX_RESTARTS_WIN) {
    rcnt += 1;
    pm[b + 7] = rcnt;
    let delay = BASE_BACKOFF_MS << (rcnt - 1);
    if (delay > MAX_BACKOFF_MS) { delay = MAX_BACKOFF_MS; }
    pm[b + 8] = now + delay;
    pm[b + 6] = 3; // recovering
    if (aid > 0) { emit_account_status(aid, (ch << 8) | 3, 0, 0); }
  } else {
    pm[b + 6] = 4; // dead (budget exhausted)
    pm[b + 8] = 0;
    if (aid > 0) { emit_account_status(aid, (ch << 8) | 4, 0, 0); }
  }
  return 0;
}

// ---------------- Boot Pool & Channel Lifecycle ----------------

export func boot_pool() {
  // Query enabled non-paused accounts in DB (ORDER BY id ASC LIMIT 32)
  let cnt_wa = 0;
  let cnt_zl = 0;
  let cnt_tg = 0;

  let db = open_db(SQLITE_OPEN_RO);
  if (db != 0) {
    let st = prep_cd_sql(db, S_SQL_BOOT.off, S_SQL_BOOT.len);
    if (st != 0) {
      // Collect up to 32 (id, ch) pairs into M_TMP3 before closing DB & spawning
      let nacc = 0;
      while (nacc < MAX_SLOTS && sql_step(st) == SQLITE_ROW) {
        let aid = sql_col_i64(st, 0);
        let clen = read_col_str(st, 1, M_TMP1, 32);
        let ch = ch_from_pb(M_TMP1, clen);
        if (aid > 0 && ch > 0) {
          st64le(M_TMP3 + nacc * 16, aid);
          st64le(M_TMP3 + nacc * 16 + 8, ch);
          nacc += 1;
        }
      }
      sql_fin(st);
      sql_close(db);

      let i = 0;
      while (i < nacc) {
        let aid = ld64le(M_TMP3 + i * 16);
        let ch  = ld64le(M_TMP3 + i * 16 + 8);
        if (ch == 1) { cnt_wa += 1; }
        else if (ch == 2) { cnt_zl += 1; }
        else if (ch == 3) { cnt_tg += 1; }
        if (ch_bin_avail(ch) == 1 && ch_user_stopped(ch) == 0) {
          let s = alloc_pool_slot(ch, aid);
          if (s >= 0) {
            spawn_pool_slot(s);
          }
        }
        i += 1;
      }
    } else {
      sql_close(db);
    }
  }

  // Backward-compatible legacy boot when DB has 0 enabled non-paused accounts for a channel:
  // 1. Standalone (meta[104] == 0): eager WA legacy slot (keeps /healthz & daemon.e2e.test.ts compat)
  if (cnt_wa == 0 && meta[104] == 0 && meta[13] == 1 && meta[112] == 0) {
    let s = alloc_pool_slot(1, 0);
    if (s >= 0) { spawn_pool_slot(s); }
  }
  // 2. Desktop (meta[104] == 1): eager Zalo legacy slot (keeps daemon_desktop_536 compat)
  if (cnt_zl == 0 && meta[104] == 1 && meta[55] == 1 && meta[113] == 0) {
    let s = alloc_pool_slot(2, 0);
    if (s >= 0) { spawn_pool_slot(s); }
  }
  // 3. RS #571 Wave 3: auto-start 1 multi-account rsale-email-worker if DB has >= 1 active email account
  if (pm[PM_EMAIL_BIN_AVAIL] == 1 && pm[PM_EMAIL_USER_STOP] == 0 && has_active_email_in_db() == 1) {
    let es = alloc_pool_slot(4, 0);
    if (es >= 0) { spawn_pool_slot(es); }
  }
  return 0;
}

export func start_channel(ch) {
  if (ch == 1) { meta[112] = 0; }
  else if (ch == 2) { meta[113] = 0; }
  else if (ch == 3) { meta[114] = 0; }
  else if (ch == 4) {
    pm[PM_EMAIL_USER_STOP] = 0;
    if (ch_bin_avail(4) == 0) { return 0; }
    let es = alloc_pool_slot(4, 0);
    if (es < 0) { return 0; }
    pm[es * SLOT_STRIDE + 13] = 0;
    pm[es * SLOT_STRIDE + 7] = 0;
    pm[es * SLOT_STRIDE + 8] = 0;
    return spawn_pool_slot(es);
  }
  else { return 0; }

  if (ch_bin_avail(ch) == 0) { return 0; }

  // Spawn all enabled non-paused DB accounts for ch
  let spawned = 0;
  let db = open_db(SQLITE_OPEN_RO);
  if (db != 0) {
    let st = prep_cd_sql(db, S_SQL_BOOT_CH.off, S_SQL_BOOT_CH.len);
    if (st != 0) {
      let cend = put_ch_name(M_TMP1, ch);
      sql_bind_txt(st, 1, @pb(M_TMP1, cend - M_TMP1), cend - M_TMP1, -1);
      let nacc = 0;
      while (nacc < MAX_SLOTS && sql_step(st) == SQLITE_ROW) {
        let aid = sql_col_i64(st, 0);
        if (aid > 0) {
          st64le(M_TMP3 + nacc * 8, aid);
          nacc += 1;
        }
      }
      sql_fin(st);
      sql_close(db);

      let i = 0;
      while (i < nacc) {
        let aid = ld64le(M_TMP3 + i * 8);
        let s = alloc_pool_slot(ch, aid);
        if (s >= 0) {
          pm[s * SLOT_STRIDE + 13] = 0;
          pm[s * SLOT_STRIDE + 7] = 0;
          pm[s * SLOT_STRIDE + 8] = 0;
          if (spawn_pool_slot(s) == 1) { spawned += 1; }
        }
        i += 1;
      }
    } else {
      sql_close(db);
    }
  }

  // Fallback legacy slot when DB has 0 enabled non-paused accounts for ch
  if (spawned == 0) {
    let s = alloc_pool_slot(ch, 0);
    if (s >= 0) {
      pm[s * SLOT_STRIDE + 13] = 0;
      pm[s * SLOT_STRIDE + 7] = 0;
      pm[s * SLOT_STRIDE + 8] = 0;
      if (spawn_pool_slot(s) == 1) { spawned += 1; }
    }
  }
  return spawned > 0 ? 1 : 0;
}

export func stop_channel(ch) {
  if (ch == 1) { meta[112] = 1; meta[121] = 0; }
  else if (ch == 2) { meta[113] = 1; meta[122] = 0; }
  else if (ch == 3) { meta[114] = 1; meta[123] = 0; }
  else if (ch == 4) { pm[PM_EMAIL_USER_STOP] = 1; }
  else { return 0; }

  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1 && pm[b + 1] == ch) {
      stop_pool_slot(s, 0, 1);
      pm[b + 15] = 0;
    }
    s += 1;
  }
  // Also stop any ephemeral logins for this channel
  let e = 0;
  while (e < MAX_EPH) {
    let eb = EPH_BASE + e * SLOT_STRIDE;
    if (pm[eb + 0] == 1 && pm[eb + 1] == ch) {
      stop_eph_slot(e);
    }
    e += 1;
  }
  return 0;
}

// Returns aggregate state for daemon-channel-state & daemon.info: 0=stopped, 1=running, 2=dead
export func channel_state(ch) {
  let any_run = 0;
  let any_dead = 0;
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1 && pm[b + 1] == ch) {
      let pid = pm[b + 3];
      if (pid > 0) {
        st32le(M_WSTAT, 0);
        let wr = c_wait4(pid, @pb(M_WSTAT, 4), 1, 0);
        if (wr == 0) {
          any_run = 1;
        } else {
          handle_slot_exit(s);
          if (pm[b + 6] == 3 || pm[b + 6] == 4) { any_dead = 1; }
        }
      } else if (pm[b + 6] == 3 || pm[b + 6] == 4) {
        any_dead = 1;
      }
    }
    s += 1;
  }
  if (any_run == 1) { return 1; }
  if (ch_user_stopped(ch) == 0 && any_dead == 1) { return 2; }
  return 0;
}

export func shutdown_all() {
  let e = 0;
  while (e < MAX_EPH) {
    if (pm[EPH_BASE + e * SLOT_STRIDE + 0] == 1) {
      stop_eph_slot(e);
    }
    e += 1;
  }
  let s = 0;
  while (s < MAX_SLOTS) {
    if (pm[s * SLOT_STRIDE + 0] == 1) {
      stop_pool_slot(s, 0, 1);
      pm[s * SLOT_STRIDE + 0] = 0;
    }
    s += 1;
  }
  return 0;
}

// ---------------- Ephemeral Login Spawner ----------------

func stop_eph_slot(e) {
  let eb = EPH_BASE + e * SLOT_STRIDE;
  let pid = pm[eb + 2];
  let fi  = pm[eb + 3];
  let fo  = pm[eb + 4];
  pm[eb + 0] = 0;
  pm[eb + 2] = 0;
  pm[eb + 3] = -1;
  pm[eb + 4] = -1;
  pm[eb + 5] = 0;
  pm[eb + 8] = 0;
  terminate_proc(pid, fi, fo);
  return 0;
}

func alloc_eph_slot(ch, att_off, att_len) {
  let e = 0;
  let free_e = -1;
  let oldest_e = 0;
  let oldest_ms = 9223372036854775807;
  while (e < MAX_EPH) {
    let eb = EPH_BASE + e * SLOT_STRIDE;
    if (pm[eb + 0] == 0) { free_e = e; break; }
    if (pm[eb + 7] < oldest_ms) { oldest_ms = pm[eb + 7]; oldest_e = e; }
    e += 1;
  }
  if (free_e < 0) {
    stop_eph_slot(oldest_e);
    free_e = oldest_e;
  }
  let eb = EPH_BASE + free_e * SLOT_STRIDE;
  pm[eb + 0] = 1;
  pm[eb + 1] = ch;
  pm[eb + 2] = 0;
  pm[eb + 3] = -1;
  pm[eb + 4] = -1;
  pm[eb + 5] = 0;
  pm[eb + 6] = 10;
  pm[eb + 7] = now_ms();
  let clen = att_len > 120 ? 120 : att_len;
  let dst = PB_EPH_ATT + free_e * 128;
  put_pb(dst, att_off, clen);
  pb[dst + clen] = 0;
  pm[eb + 8] = clen;
  return free_e;
}

func find_eph_slot(ch, att_off, att_len) {
  // 1. Exact attemptId match if provided
  if (att_len > 0) {
    let e = 0;
    while (e < MAX_EPH) {
      let eb = EPH_BASE + e * SLOT_STRIDE;
      if (pm[eb + 0] == 1 && pm[eb + 1] == ch && pm[eb + 2] > 0 && pm[eb + 8] == att_len) {
        let aoff = PB_EPH_ATT + e * 128;
        let eq = 1;
        let i = 0;
        while (i < att_len) {
          if (pb[aoff + i] != pb[att_off + i]) { eq = 0; break; }
          i += 1;
        }
        if (eq == 1) { return e; }
      }
      e += 1;
    }
  }
  // 2. Fallback: newest active ephemeral slot for channel ch
  let best = -1;
  let best_ms = -1;
  let e = 0;
  while (e < MAX_EPH) {
    let eb = EPH_BASE + e * SLOT_STRIDE;
    if (pm[eb + 0] == 1 && pm[eb + 1] == ch && pm[eb + 2] > 0) {
      if (pm[eb + 7] > best_ms) { best_ms = pm[eb + 7]; best = e; }
    }
    e += 1;
  }
  return best;
}

// Called when an ephemeral worker emits a *-login-success event with channelAccountId = aid (>0).
func activate_logged_in_account(ch, aid, eph_idx) {
  if (aid <= 0) { return 0; }
  // Cleanly stop ephemeral worker first (give it up to 150ms to exit on its own, else terminate)
  if (eph_idx >= 0) {
    let eb = EPH_BASE + eph_idx * SLOT_STRIDE;
    let epid = pm[eb + 2];
    if (epid > 0) {
      let w = 0;
      while (w < 10) {
        st32le(M_WSTAT, 0);
        if (c_wait4(epid, @pb(M_WSTAT, 4), 1, 0) != 0) { pm[eb + 2] = 0; break; }
        sleep_ms(15);
        w += 1;
      }
    }
    stop_eph_slot(eph_idx);
  }

  // If channel was globally stopped, clear stop flag so newly logged in account runs
  if (ch == 1) { meta[112] = 0; }
  else if (ch == 2) { meta[113] = 0; }
  else if (ch == 3) { meta[114] = 0; }

  // Check if slot already exists for aid (re-auth!)
  let s = find_slot_by_account(aid);
  if (s >= 0) {
    stop_pool_slot(s, 0, 0);
    pm[s * SLOT_STRIDE + 1] = ch;
    pm[s * SLOT_STRIDE + 13] = 0;
    pm[s * SLOT_STRIDE + 7] = 0;
    pm[s * SLOT_STRIDE + 8] = 0;
    if (spawn_pool_slot(s) == 1) {
      emit_account_status(aid, (ch << 8) | 1, pm[s * SLOT_STRIDE + 3], 0);
    }
    return 1;
  }

  // Also stop any idle legacy (aid == 0) slot on same channel before activating real account slot
  let leg = find_legacy_slot(ch);
  if (leg >= 0) {
    stop_pool_slot(leg, 0, 0);
    pm[leg * SLOT_STRIDE + 0] = 0;
  }

  let ns = alloc_pool_slot(ch, aid);
  if (ns >= 0) {
    pm[ns * SLOT_STRIDE + 13] = 0;
    pm[ns * SLOT_STRIDE + 7] = 0;
    pm[ns * SLOT_STRIDE + 8] = 0;
    if (spawn_pool_slot(ns) == 1) {
      emit_account_status(aid, (ch << 8) | 1, pm[ns * SLOT_STRIDE + 3], 0);
    }
    return 1;
  }
  return 0;
}

// Inspect event line in PB_LINE_SCR[0..len] from ephemeral slot e for *-login-success.
// Returns channelAccountId (>0) if login-success detected, 0 otherwise.
func check_eph_login_success(len) {
  if (len <= 0 || len > 131072) { return 0; }
  ensure_jsrc(len);
  let i = 0;
  while (i < len) { jsrc[i] = pb[PB_LINE_SCR + i]; i += 1; }
  if (json::parse(len) <= 0 || json::node_kind(0) != 7) { return 0; }
  let evn = find_key(0, K_EVENT.off, K_EVENT.len);
  if (evn < 0 || json::node_kind(evn) != 5) { return 0; }
  let elen = json::unescape_str(evn, 0);
  if (elen <= 0 || elen > 128) { return 0; }
  i = 0;
  while (i < elen) { pb[M_TMP1 + i] = jout[i]; i += 1; }
  if (pb_ends_cd(M_TMP1, elen, P_LOGIN_SFX.off, P_LOGIN_SFX.len) == 0 &&
      pb_eq_cd(M_TMP1, elen, P_LOGIN_EX.off, P_LOGIN_EX.len) == 0) {
    return 0;
  }
  // Extract channelAccountId from top-level or data object
  let aid = extract_aid_from_node(0);
  if (aid <= 0) {
    let dn = find_key(0, K_DATA.off, K_DATA.len);
    if (dn >= 0 && json::node_kind(dn) == 7) {
      aid = extract_aid_from_node(dn);
    }
  }
  return aid > 0 ? aid : 0;
}

func extract_aid_from_node(node) {
  let n = find_key(node, K_CAID.off, K_CAID.len);
  if (n >= 0 && json::node_kind(n) == 4) { return json::read_i64(n); }
  n = find_key(node, K_CAID_S.off, K_CAID_S.len);
  if (n >= 0 && json::node_kind(n) == 4) { return json::read_i64(n); }
  n = find_key(node, K_ACC_ID.off, K_ACC_ID.len);
  if (n >= 0 && json::node_kind(n) == 4) { return json::read_i64(n); }
  n = find_key(node, K_ACC_ID_S.off, K_ACC_ID_S.len);
  if (n >= 0 && json::node_kind(n) == 4) { return json::read_i64(n); }
  n = find_key(node, K_ID.off, K_ID.len);
  if (n >= 0 && json::node_kind(n) == 4) { return json::read_i64(n); }
  return 0;
}

// ---------------- NDJSON Line Reader for Pool & Ephemeral Slots ----------------

// Read one NDJSON line from fd using buffer pb[rx_base..rx_base+PB_SLOT_CAP] and fill at pm[fill_idx].
// Copies the line (without '\n') into PB_LINE_SCR and returns line length (>0), 0 on timeout/empty, -1 on EOF/error.
func read_slot_line(fd, rx_base, fill_idx, timeout_ms) {
  let deadline = now_ms() + (timeout_ms > 0 ? timeout_ms : 60000);
  while (1) {
    let fill = pm[fill_idx];
    let nl = -1;
    let i = 0;
    while (i < fill) {
      if (pb[rx_base + i] == 10) { nl = i; break; }
      i += 1;
    }
    if (nl >= 0) {
      let llen = nl;
      if (llen > 0 && pb[rx_base + llen - 1] == 13) { llen -= 1; }
      put_pb(PB_LINE_SCR, rx_base, llen);
      let rem = fill - (nl + 1);
      if (rem > 0) {
        let k = 0;
        while (k < rem) { pb[rx_base + k] = pb[rx_base + nl + 1 + k]; k += 1; }
      }
      pm[fill_idx] = rem;
      return llen;
    }
    if (fill >= PB_SLOT_CAP) {
      pm[fill_idx] = 0;
      return -1;
    }
    let rem_ms = deadline - now_ms();
    if (timeout_ms == 0) { rem_ms = 0; }
    else if (rem_ms <= 0) { return 0; }

    st32le(M_POLL, fd); st16le(M_POLL + 4, 1); st16le(M_POLL + 6, 0);
    let prc = c_poll(@pb(M_POLL, 8), 1, rem_ms);
    if (prc <= 0) { return 0; }
    let rev = ld16le(M_POLL + 6);
    if ((rev & 25) == 0) { return 0; }
    let avail = PB_SLOT_CAP - fill;
    if (avail > 65536) { avail = 65536; }
    let n = c_read(fd, @pb(rx_base + fill, avail), avail);
    if (n <= 0) { return -1; }
    pm[fill_idx] = fill + n;
  }
  return -1;
}

// Classify worker NDJSON line in PB_LINE_SCR[0..llen] using top-level JSON keys.
// Returns: 2 = push event (top-level "event" present), 1 = RPC reply matching expected_seq (top-level numeric "id" == expected_seq and no "event"), 0 = other/invalid.
func classify_worker_line(llen, expected_seq) {
  if (llen <= 0 || llen > PB_SLOT_CAP) { return 0; }
  ensure_jsrc(llen);
  let i = 0;
  while (i < llen) { jsrc[i] = pb[PB_LINE_SCR + i]; i += 1; }
  if (json::parse(llen) <= 0 || json::node_kind(0) != 7) { return 0; }
  // Top-level "event" ALWAYS wins (prevents nested "id":N inside message payload from hijacking RPC reply)
  let evn = find_key(0, K_EVENT.off, K_EVENT.len);
  if (evn >= 0) { return 2; }
  if (expected_seq >= 0) {
    let idn = find_key(0, K_ID.off, K_ID.len);
    if (idn >= 0 && json::node_kind(idn) == 4) {
      if (json::read_i64(idn) == expected_seq) { return 1; }
    }
  }
  return 0;
}

// Non-blocking drain of all ready lines from pool slot s.
export func drain_pool_slot(s) {
  if (s < 0 || s >= MAX_SLOTS) { return 0; }
  let b = s * SLOT_STRIDE;
  if (pm[b + 0] != 1) { return 0; }
  let fo = pm[b + 5];
  if (fo < 0) { return 0; }
  let aid = pm[b + 2];
  let rx_base = PB_POOL_RX + s * PB_SLOT_CAP;
  let cnt = 0;
  while (cnt < 64) {
    let llen = read_slot_line(fo, rx_base, b + 11, 0);
    if (llen < 0) {
      handle_slot_exit(s);
      break;
    }
    if (llen == 0) { break; }
    if (classify_worker_line(llen, -1) == 2) {
      forward_worker_event(llen, aid);
      cnt += 1;
    }
  }
  return cnt;
}

// Non-blocking drain of all ready lines from ephemeral slot e.
export func drain_eph_slot(e) {
  if (e < 0 || e >= MAX_EPH) { return 0; }
  let eb = EPH_BASE + e * SLOT_STRIDE;
  if (pm[eb + 0] != 1) { return 0; }
  let fo = pm[eb + 4];
  if (fo < 0) { return 0; }
  let ch = pm[eb + 1];
  let rx_base = PB_EPH_RX + e * PB_SLOT_CAP;
  let cnt = 0;
  while (cnt < 64) {
    let llen = read_slot_line(fo, rx_base, eb + 5, 0);
    if (llen < 0) {
      stop_eph_slot(e);
      break;
    }
    if (llen == 0) { break; }
    if (classify_worker_line(llen, -1) == 2) {
      push_event_pb(PB_LINE_SCR, llen);
      cnt += 1;
      let logged_aid = check_eph_login_success(llen);
      if (logged_aid > 0) {
        activate_logged_in_account(ch, logged_aid, e);
        break;
      }
    }
  }
  return cnt;
}

export func drain_all_events() {
  let total = dch::drain_sidecars_all();
  let s = 0;
  while (s < MAX_SLOTS) {
    if (pm[s * SLOT_STRIDE + 0] == 1 && pm[s * SLOT_STRIDE + 5] >= 0) {
      total += drain_pool_slot(s);
    }
    s += 1;
  }
  let e = 0;
  while (e < MAX_EPH) {
    if (pm[EPH_BASE + e * SLOT_STRIDE + 0] == 1 && pm[EPH_BASE + e * SLOT_STRIDE + 4] >= 0) {
      total += drain_eph_slot(e);
    }
    e += 1;
  }
  return total;
}

export func get_pool_fd(s) {
  if (s < 0 || s >= MAX_SLOTS) { return -1; }
  let b = s * SLOT_STRIDE;
  if (pm[b + 0] != 1) { return -1; }
  return pm[b + 5];
}

export func get_eph_fd(e) {
  if (e < 0 || e >= MAX_EPH) { return -1; }
  let eb = EPH_BASE + e * SLOT_STRIDE;
  if (pm[eb + 0] != 1) { return -1; }
  return pm[eb + 4];
}

// Supervision tick: reap dead slots & fire bounded crash recovery when backoff expires.
// Returns 1 if any slot is currently in recovering state (caller should keep poll wait <= 100ms).
export func tick_supervision() {
  let now = now_ms();
  let any_rec = 0;
  let s = 0;
  while (s < MAX_SLOTS) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 0] == 1) {
      let pid = pm[b + 3];
      if (pid > 0) {
        st32le(M_WSTAT, 0);
        let wr = c_wait4(pid, @pb(M_WSTAT, 4), 1, 0);
        if (wr != 0) {
          handle_slot_exit(s);
        }
      }
      if (pm[b + 6] == 3) {
        let ch = pm[b + 1];
        let aid = pm[b + 2];
        if (ch_user_stopped(ch) == 1 || pm[b + 13] == 1) {
          pm[b + 6] = 0;
        } else if (now >= pm[b + 8]) {
          if (spawn_pool_slot(s) == 1) {
            if (aid > 0) { emit_account_status(aid, (ch << 8) | 1, pm[b + 3], 0); }
          } else {
            handle_slot_exit(s);
          }
        } else {
          any_rec = 1;
        }
      }
    }
    s += 1;
  }

  // Reap exited ephemeral slots (or expire stale ones after 10 min)
  let e = 0;
  while (e < MAX_EPH) {
    let eb = EPH_BASE + e * SLOT_STRIDE;
    if (pm[eb + 0] == 1) {
      let pid = pm[eb + 2];
      if (pid > 0) {
        st32le(M_WSTAT, 0);
        let wr = c_wait4(pid, @pb(M_WSTAT, 4), 1, 0);
        if (wr != 0) {
          // Drain remaining buffered stdout before closing
          drain_eph_slot(e);
          if (pm[eb + 0] == 1) { stop_eph_slot(e); }
        } else if (now - pm[eb + 7] > 600000) {
          stop_eph_slot(e);
        }
      }
    }
    e += 1;
  }
  return any_rec;
}

// ---------------- Sync RPC Call to Pool / Ephemeral Slot ----------------

// Format NDJSON request into tx[262144..] from tx[0..op_len] and tx[256..256+args_len].
// Returns total wire length.
func build_rpc_wire(seq, op_len, args_len) {
  let p = 262144;
  let i = 0;
  while (i < J_REQ_1.len) { tx[p] = cd[J_REQ_1.off + i]; p += 1; i += 1; }

  // write seq decimal
  let v = seq;
  if (v == 0) { tx[p] = 48; p += 1; }
  else {
    let st = p;
    while (v > 0) { tx[p] = 48 + (v % 10); p += 1; v = v / 10; }
    let l = st; let r = p - 1;
    while (l < r) { let t = tx[l]; tx[l] = tx[r]; tx[r] = t; l += 1; r -= 1; }
  }

  i = 0;
  while (i < J_REQ_2.len) { tx[p] = cd[J_REQ_2.off + i]; p += 1; i += 1; }
  i = 0;
  while (i < op_len) { tx[p] = tx[i]; p += 1; i += 1; }
  i = 0;
  while (i < J_REQ_3.len) { tx[p] = cd[J_REQ_3.off + i]; p += 1; i += 1; }
  if (args_len > 0) {
    i = 0;
    while (i < args_len) { tx[p] = tx[256 + i]; p += 1; i += 1; }
  } else {
    tx[p] = 123; tx[p + 1] = 125; p += 2;
  }
  tx[p] = 125; tx[p + 1] = 10; p += 2;
  return p - 262144;
}

func is_long_media_op(op_len) {
  if (tx_eq_cd(op_len, OP_CN_DL.off, OP_CN_DL.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_TG_DLM.off, OP_TG_DLM.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_WA_DLM.off, OP_WA_DLM.len) == 1) { return 1; }
  return 0;
}

// RS #591: Fast read/metadata RPCs use a short protective timeout (8s instead of 60s)
// so a slow/stalled worker cannot freeze the daemon event loop (accounts.list, /healthz).
// Heavy/network ops (email.testConnection, email.sendMessage, email.syncNow, OAuth) keep 60s.
func is_fast_meta_op(op_len) {
  if (tx_eq_cd(op_len, OP_EMAIL_LIST.off, OP_EMAIL_LIST.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_PING.off, OP_PING.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ENG_INFO.off, OP_ENG_INFO.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_TG_ACCS.off, OP_TG_ACCS.len) == 1) { return 1; }
  return 0;
}

// Send RPC (tx[0..op_len], tx[256..256+args_len]) to pool slot s.
// Copies response JSON into rx[0..rlen] and sets meta[25] = rlen. Returns rlen (>0) or <=0 on error.
func call_pool_slot(s, op_len, args_len) {
  let b = s * SLOT_STRIDE;
  if (spawn_pool_slot(s) != 1) { return -1; }
  let fi = pm[b + 4];
  let fo = pm[b + 5];
  let aid = pm[b + 2];
  let seq = pm[b + 12];
  pm[b + 12] = seq + 1;

  let wlen = build_rpc_wire(seq, op_len, args_len);
  if (write_all_tx(fi, 262144, wlen) < 0) {
    handle_slot_exit(s);
    return -2;
  }

  let tmo = meta[111];
  if (tmo <= 0) {
    tmo = is_fast_meta_op(op_len) == 1 ? 8000 : 60000;
  } else if (is_fast_meta_op(op_len) == 1 && tmo > 8000) {
    tmo = 8000;
  }
  if (is_long_media_op(op_len) == 1 && tmo < 180000) { tmo = 180000; }

  let rx_base = PB_POOL_RX + s * PB_SLOT_CAP;
  let deadline = now_ms() + tmo;
  while (1) {
    let rem = deadline - now_ms();
    if (rem <= 0) { return -3; }
    let llen = read_slot_line(fo, rx_base, b + 11, rem);
    if (llen < 0) {
      handle_slot_exit(s);
      return -3;
    }
    if (llen == 0) { return -3; }
    let kind = classify_worker_line(llen, seq);
    if (kind == 2) {
      forward_worker_event(llen, aid);
    } else if (kind == 1) {
      let i = 0;
      while (i < llen) { rx[i] = pb[PB_LINE_SCR + i]; i += 1; }
      meta[25] = llen;
      return llen;
    }
  }
  return -3;
}

// Send RPC to ephemeral slot e. Returns reply length in rx[0..rlen] or <=0 on error.
func call_eph_slot(e, op_len, args_len) {
  let eb = EPH_BASE + e * SLOT_STRIDE;
  let fi = pm[eb + 3];
  let fo = pm[eb + 4];
  let ch = pm[eb + 1];
  if (fi < 0 || fo < 0) { return -1; }
  let seq = pm[eb + 6];
  pm[eb + 6] = seq + 1;

  let wlen = build_rpc_wire(seq, op_len, args_len);
  if (write_all_tx(fi, 262144, wlen) < 0) {
    stop_eph_slot(e);
    return -2;
  }

  let tmo = meta[111];
  if (tmo <= 0) { tmo = 60000; }
  let rx_base = PB_EPH_RX + e * PB_SLOT_CAP;
  let deadline = now_ms() + tmo;
  let pending_aid = 0;
  while (1) {
    let rem = deadline - now_ms();
    if (rem <= 0) {
      if (pending_aid > 0) {
        activate_logged_in_account(ch, pending_aid, e);
        let s = put_cd(PB_LINE_SCR, J_REQ_1.off, J_REQ_1.len);
        s = put_i64(s, seq);
        pb[s] = 44; s += 1; pb[s] = 34; s += 1; pb[s] = 111; s += 1; pb[s] = 107; s += 1;
        pb[s] = 34; s += 1; pb[s] = 58; s += 1;
        s = put_cd(s, J_NULL.off, J_NULL.len);
        pb[s] = 125; s += 1;
        let slen = s - PB_LINE_SCR;
        let k = 0;
        while (k < slen) { rx[k] = pb[PB_LINE_SCR + k]; k += 1; }
        meta[25] = slen;
        return slen;
      }
      return -3;
    }
    let llen = read_slot_line(fo, rx_base, eb + 5, rem);
    if (llen < 0) {
      if (pending_aid > 0) {
        activate_logged_in_account(ch, pending_aid, e);
        let s = put_cd(PB_LINE_SCR, J_REQ_1.off, J_REQ_1.len);
        s = put_i64(s, seq);
        pb[s] = 44; s += 1; pb[s] = 34; s += 1; pb[s] = 111; s += 1; pb[s] = 107; s += 1;
        pb[s] = 34; s += 1; pb[s] = 58; s += 1;
        s = put_cd(s, J_NULL.off, J_NULL.len);
        pb[s] = 125; s += 1;
        let slen = s - PB_LINE_SCR;
        let k = 0;
        while (k < slen) { rx[k] = pb[PB_LINE_SCR + k]; k += 1; }
        meta[25] = slen;
        return slen;
      }
      stop_eph_slot(e);
      return -3;
    }
    if (llen == 0) { return -3; }
    let kind = classify_worker_line(llen, seq);
    if (kind == 2) {
      push_event_pb(PB_LINE_SCR, llen);
      let logged_aid = check_eph_login_success(llen);
      if (logged_aid > 0) {
        pending_aid = logged_aid;
      }
    } else if (kind == 1) {
      let i = 0;
      while (i < llen) { rx[i] = pb[PB_LINE_SCR + i]; i += 1; }
      meta[25] = llen;
      // If reply includes attemptId in ok object, sync it onto ephemeral slot
      sync_eph_attempt_from_reply(e, llen);
      if (pending_aid > 0) {
        activate_logged_in_account(ch, pending_aid, e);
      }
      return llen;
    }
  }
  return -3;
}

func sync_eph_attempt_from_reply(e, rlen) {
  if (rlen <= 0 || rlen > 65536) { return 0; }
  ensure_jsrc(rlen);
  let i = 0;
  while (i < rlen) { jsrc[i] = rx[i]; i += 1; }
  if (json::parse(rlen) <= 0 || json::node_kind(0) != 7) { return 0; }
  let okn = find_key(0, K_OK.off, K_OK.len);
  if (okn < 0 || json::node_kind(okn) != 7) { return 0; }
  let an = find_key(okn, K_ATMT_ID.off, K_ATMT_ID.len);
  if (an < 0) { an = find_key(okn, K_ATMT_ID_S.off, K_ATMT_ID_S.len); }
  if (an >= 0 && json::node_kind(an) == 5) {
    let al = json::unescape_str(an, 0);
    if (al > 0 && al < 120) {
      let dst = PB_EPH_ATT + e * 128;
      let k = 0;
      while (k < al) { pb[dst + k] = jout[k]; k += 1; }
      pb[dst + al] = 0;
      pm[EPH_BASE + e * SLOT_STRIDE + 8] = al;
    }
  }
  return 0;
}

// ---------------- Smart RPC Router (Priority 1..5) ----------------

func tx_find_cd(args_len, soff, slen) {
  if (args_len < slen) { return -1; }
  let lim = args_len - slen + 1;
  let i = 0;
  while (i < lim) {
    let ok = 1;
    let j = 0;
    while (j < slen) {
      if (tx[256 + i + j] != cd[soff + j]) { ok = 0; break; }
      j += 1;
    }
    if (ok == 1) { return 256 + i + slen; }
    i += 1;
  }
  return -1;
}

func tx_extract_str_key(args_len, soff, slen, dst) {
  if (args_len <= 0 || args_len > 260000) { return 0; }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) { return 0; }
  let kn = find_key(0, soff, slen);
  if (kn < 0 || json::node_kind(kn) != 5) { return 0; }
  let ul = json::unescape_str(kn, 0);
  if (ul <= 0) { return 0; }
  if (ul > 110) { ul = 110; }
  i = 0;
  while (i < ul) { pb[dst + i] = jout[i]; i += 1; }
  pb[dst + ul] = 0;
  return ul;
}

func tx_extract_i64_key(args_len, soff, slen) {
  if (args_len <= 0 || args_len > 260000) { return -1; }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) { return -1; }
  let kn = find_key(0, soff, slen);
  if (kn < 0) { return -1; }
  let kk = json::node_kind(kn);
  if (kk == 4) { return json::read_i64(kn); }
  if (kk == 6) {
    // Array (e.g. targetConversationIds): parse first uint inside slice
    let ao = json::node_off(kn);
    let al = json::node_len(kn);
    if (al > 0 && al < 4096) {
      let k = 0;
      while (k < al) { pb[M_TMP1 + k] = jsrc[ao + k]; k += 1; }
      return pb_parse_uint(M_TMP1, 0, al);
    }
  }
  return -1;
}

// Query readonly SQLite for account (id, channel) by SQL returning (id, channel) or (channel) for acc_id.
// Stores result into pm[PM_TMP_CH] and pm[PM_TMP_AID]. Returns 1 if found, 0 otherwise.
func resolve_via_sql(mode, key_id) {
  if (key_id <= 0) { return 0; }
  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return 0; }
  let st = 0;
  if (mode == 1) { st = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len); }
  else if (mode == 2) { st = prep_cd_sql(db, S_SQL_CONV_ACC.off, S_SQL_CONV_ACC.len); }
  else if (mode == 3) { st = prep_cd_sql(db, S_SQL_MSG_ACC.off, S_SQL_MSG_ACC.len); }
  else { st = prep_cd_sql(db, S_SQL_ATT_ACC.off, S_SQL_ATT_ACC.len); }

  let ok = 0;
  if (st != 0) {
    sql_bind_i64(st, 1, key_id);
    if (sql_step(st) == SQLITE_ROW) {
      if (mode == 1) {
        let cl = read_col_str(st, 0, M_TMP1, 32);
        let ch = ch_from_pb(M_TMP1, cl);
        if (ch > 0) {
          pm[PM_TMP_CH] = ch;
          pm[PM_TMP_AID] = key_id;
          ok = 1;
        }
      } else {
        let aid = sql_col_i64(st, 0);
        let cl = read_col_str(st, 1, M_TMP1, 32);
        let ch = ch_from_pb(M_TMP1, cl);
        if (aid > 0 && ch > 0) {
          pm[PM_TMP_CH] = ch;
          pm[PM_TMP_AID] = aid;
          ok = 1;
        }
      }
    }
    sql_fin(st);
  }
  sql_close(db);
  return ok;
}

// Priority 1..4 resolution from args in tx[256..256+args_len].
// Sets pm[PM_TMP_CH] and pm[PM_TMP_AID]. Returns 1 if resolved, 0 if not.
func resolve_args_priority_1_4(args_len) {
  pm[PM_TMP_CH] = 0;
  pm[PM_TMP_AID] = 0;
  if (args_len <= 0) { return 0; }

  // Priority 1: channelAccountId / channel_account_id / accountId / account_id
  let aid = tx_extract_i64_key(args_len, K_CAID.off, K_CAID.len);
  if (aid <= 0) { aid = tx_extract_i64_key(args_len, K_CAID_S.off, K_CAID_S.len); }
  if (aid <= 0) { aid = tx_extract_i64_key(args_len, K_ACC_ID.off, K_ACC_ID.len); }
  if (aid <= 0) { aid = tx_extract_i64_key(args_len, K_ACC_ID_S.off, K_ACC_ID_S.len); }
  if (aid > 0) {
    if (resolve_via_sql(1, aid) == 1) { return 1; }
    // Account id provided even if not in DB yet -> keep aid so caller with forced_ch can use it
    pm[PM_TMP_AID] = aid;
    return 1;
  }

  // Priority 2: conversationId / conversation_id / targetConversationIds / target_conversation_ids
  let cid = tx_extract_i64_key(args_len, K_CONV_ID.off, K_CONV_ID.len);
  if (cid <= 0) { cid = tx_extract_i64_key(args_len, K_CONV_ID_S.off, K_CONV_ID_S.len); }
  if (cid <= 0) { cid = tx_extract_i64_key(args_len, K_TCONVS.off, K_TCONVS.len); }
  if (cid <= 0) { cid = tx_extract_i64_key(args_len, K_TCONVS_S.off, K_TCONVS_S.len); }
  if (cid > 0 && resolve_via_sql(2, cid) == 1) { return 1; }

  // Priority 3: messageId / message_id / sourceMessageId / source_message_id
  let mid = tx_extract_i64_key(args_len, K_MSG_ID.off, K_MSG_ID.len);
  if (mid <= 0) { mid = tx_extract_i64_key(args_len, K_MSG_ID_S.off, K_MSG_ID_S.len); }
  if (mid <= 0) { mid = tx_extract_i64_key(args_len, K_SMSG_ID.off, K_SMSG_ID.len); }
  if (mid <= 0) { mid = tx_extract_i64_key(args_len, K_SMSG_ID_S.off, K_SMSG_ID_S.len); }
  if (mid > 0 && resolve_via_sql(3, mid) == 1) { return 1; }

  // Priority 4: attachmentId / attachment_id
  let attid = tx_extract_i64_key(args_len, K_ATT_ID.off, K_ATT_ID.len);
  if (attid <= 0) { attid = tx_extract_i64_key(args_len, K_ATT_ID_S.off, K_ATT_ID_S.len); }
  if (attid > 0 && resolve_via_sql(4, attid) == 1) { return 1; }

  return 0;
}

// Priority 5: fallback to default (is_default=1) or first active account of channel ch.
func resolve_default_account(ch) {
  let db = open_db(SQLITE_OPEN_RO);
  let aid = 0;
  if (db != 0) {
    let st = prep_cd_sql(db, S_SQL_DEF_ACC.off, S_SQL_DEF_ACC.len);
    if (st != 0) {
      let ce = put_ch_name(M_TMP1, ch);
      sql_bind_txt(st, 1, @pb(M_TMP1, ce - M_TMP1), ce - M_TMP1, -1);
      if (sql_step(st) == SQLITE_ROW) {
        aid = sql_col_i64(st, 0);
      }
      sql_fin(st);
    }
    sql_close(db);
  }
  if (aid > 0) { return aid; }
  let s = find_any_running_slot(ch);
  if (s >= 0) { return pm[s * SLOT_STRIDE + 2]; }
  return 0;
}

func is_account_paused_in_db(aid) {
  if (aid <= 0) { return 0; }
  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return 0; }
  let st = prep_cd_sql(db, S_SQL_IS_PAUSED.off, S_SQL_IS_PAUSED.len);
  let res = 0;
  if (st != 0) {
    sql_bind_i64(st, 1, aid);
    if (sql_step(st) == SQLITE_ROW) {
      res = sql_col_i64(st, 0);
    }
    sql_fin(st);
  }
  sql_close(db);
  return res;
}

// Classify login op: returns 0 (not login), or packed (ch << 4) | kind (1=start, 2=cont, 3=cancel).
func classify_login_op(op_len) {
  if (tx_eq_cd(op_len, OP_ZL_QR.off, OP_ZL_QR.len) == 1)       { return (2 << 4) | 1; }
  if (tx_eq_cd(op_len, OP_WA_QR.off, OP_WA_QR.len) == 1)       { return (1 << 4) | 1; }
  if (tx_eq_cd(op_len, OP_WA_CQR.off, OP_WA_CQR.len) == 1)     { return (1 << 4) | 3; }
  if (tx_eq_cd(op_len, OP_TG_QR.off, OP_TG_QR.len) == 1)       { return (3 << 4) | 1; }
  if (tx_eq_cd(op_len, OP_TG_PHONE.off, OP_TG_PHONE.len) == 1) { return (3 << 4) | 1; }
  if (tx_eq_cd(op_len, OP_TG_CODE.off, OP_TG_CODE.len) == 1)   { return (3 << 4) | 2; }
  if (tx_eq_cd(op_len, OP_TG_PASS.off, OP_TG_PASS.len) == 1)   { return (3 << 4) | 2; }
  if (tx_eq_cd(op_len, OP_TG_CANCEL.off, OP_TG_CANCEL.len) == 1) { return (3 << 4) | 3; }
  return 0;
}

// Validate attemptId: len 1..64, [A-Za-z0-9._-], no "..", no leading '.' or '-', no trailing '.'.
func is_valid_attempt_id(off, len) {
  if (len < 1 || len > 64) { return 0; }
  let c0 = pb[off];
  if (c0 == 46 || c0 == 45) { return 0; }
  if (pb[off + len - 1] == 46) { return 0; }
  let i = 0;
  while (i < len) {
    let c = pb[off + i];
    let ok = ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 46 || c == 95 || c == 45) ? 1 : 0;
    if (ok == 0) { return 0; }
    if (c == 46 && i + 1 < len && pb[off + i + 1] == 46) { return 0; }
    i += 1;
  }
  return 1;
}

// Extract and validate optional attemptId / attempt_id from args in tx[256..256+args_len].
// Returns: 0 if omitted, >0 (valid len written to dst) if valid, -100 if present and invalid.
func extract_attempt_id_checked(args_len, dst) {
  if (args_len <= 0 || args_len > 260000) { return 0; }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) { return 0; }
  let kn = find_key(0, K_ATMT_ID.off, K_ATMT_ID.len);
  if (kn < 0) { kn = find_key(0, K_ATMT_ID_S.off, K_ATMT_ID_S.len); }
  if (kn < 0) { return 0; }
  if (json::node_kind(kn) != 5) { return -100; }
  let ul = json::unescape_str(kn, 0);
  if (ul < 1 || ul > 64) { return -100; }
  i = 0;
  while (i < ul) { pb[dst + i] = jout[i]; i += 1; }
  pb[dst + ul] = 0;
  if (is_valid_attempt_id(dst, ul) == 0) { return -100; }
  return ul;
}

func handle_login_op(lcls, op_len, args_len) {
  let ch = (lcls >> 4) & 15;
  let kind = lcls & 15;

  // B1: Strictly validate attemptId BEFORE spawning any worker or mutating bin_mode!
  let att_len = extract_attempt_id_checked(args_len, M_TMP4);
  if (att_len == -100) { return -100; }

  if (ch_bin_avail(ch) == 0) { return -1; }

  // Legacy binary fallback: route to regular pool slot if binary is known legacy (mode == 2)
  if (get_bin_mode(ch) == 2) {
    return route_to_pool(ch, 0, op_len, args_len);
  }

  if (kind == 1) {
    // Start login: spawn fresh ephemeral worker (--login-only --attempt-id <id>), 0 downtime!
    if (att_len == 0) {
      let seq = pm[PM_ATT_SEQ];
      pm[PM_ATT_SEQ] = seq + 1;
      let p = put_cd(M_TMP4, S_ATT_PFX.off, S_ATT_PFX.len);
      p = put_i64(p, seq);
      pb[p] = 45; p += 1;
      p = put_i64(p, now_ms());
      pb[p] = 0;
      att_len = p - M_TMP4;
    }
    let e = alloc_eph_slot(ch, M_TMP4, att_len);
    let pid = spawn_worker_raw(ch, 2, 0, e);
    if (pid <= 0) {
      stop_eph_slot(e);
      return -1;
    }
    let fi = ld32s(M_TMP1);
    let fo = ld32s(M_TMP1 + 4);

    // Quick check if legacy binary exited 64 on --login-only
    if (get_bin_mode(ch) == 0) {
      st32le(M_POLL, fo); st16le(M_POLL + 4, 1); st16le(M_POLL + 6, 0);
      let prc = c_poll(@pb(M_POLL, 8), 1, 25);
      let rev = prc > 0 ? ld16le(M_POLL + 6) : 0;
      if ((rev & 24) != 0) {
        st32le(M_WSTAT, 0);
        let wr = c_wait4(pid, @pb(M_WSTAT, 4), 0, 0);
        let wst = ld32le(M_WSTAT);
        if (wr == pid && (wst & 127) == 0 && ((wst >> 8) & 255) == 64) {
          c_close(fi); c_close(fo);
          pm[EPH_BASE + e * SLOT_STRIDE + 0] = 0;
          set_bin_mode(ch, 2);
          return route_to_pool(ch, 0, op_len, args_len);
        }
        c_close(fi); c_close(fo);
        pm[EPH_BASE + e * SLOT_STRIDE + 0] = 0;
        return -1;
      }
      set_bin_mode(ch, 1);
    }

    let eb = EPH_BASE + e * SLOT_STRIDE;
    pm[eb + 2] = pid;
    pm[eb + 3] = fi;
    pm[eb + 4] = fo;
    pm[eb + 5] = 0;
    return call_eph_slot(e, op_len, args_len);
  }

  // Continuation (code/password) or Cancel
  let e = find_eph_slot(ch, M_TMP4, att_len);
  if (e < 0) {
    // No active ephemeral login (e.g. legacy cancelWhatsappQr on idle daemon) -> fallback to pool
    return route_to_pool(ch, 0, op_len, args_len);
  }
  let rlen = call_eph_slot(e, op_len, args_len);
  if (kind == 3) {
    // Cancel completed -> reap ephemeral worker cleanly
    if (pm[EPH_BASE + e * SLOT_STRIDE + 0] == 1) {
      stop_eph_slot(e);
    }
  }
  return rlen;
}

// Route RPC to specific (ch, aid) pool slot (or fallback to Priority 5 if aid <= 0).
func route_to_pool(ch, aid, op_len, args_len) {
  if (ch == 4) {
    let is_em_op = tx_starts_cd(op_len, OP_PFX_EMAIL.off, OP_PFX_EMAIL.len);
    if (is_em_op == 1) {
      pm[PM_EMAIL_USER_STOP] = 0;
      if (pm[PM_EMAIL_BIN_AVAIL] == 0) { refresh_email_bin_avail(); }
    }
    if (ch_bin_avail(4) == 0) { return -1; }
    if (is_em_op == 0 && ch_user_stopped(4) == 1) { return -1; }
    if (is_em_op == 0 && aid > 0 && is_account_paused_in_db(aid) == 1) { return -1; }
    let es = alloc_pool_slot(4, 0);
    if (es < 0) { return -1; }
    if (is_em_op == 1) {
      pm[es * SLOT_STRIDE + 13] = 0;
      pm[es * SLOT_STRIDE + 7] = 0;
      pm[es * SLOT_STRIDE + 8] = 0;
    }
    return call_pool_slot(es, op_len, args_len);
  }
  if (ch_bin_avail(ch) == 0) { return -1; }
  if (ch_user_stopped(ch) == 1) { return -1; }

  let target_aid = aid;
  if (target_aid <= 0) {
    target_aid = resolve_default_account(ch);
  }

  // Never auto-spawn a paused/disabled account
  if (target_aid > 0 && is_account_paused_in_db(target_aid) == 1) {
    return -1;
  }

  let s = target_aid > 0 ? find_slot_by_account(target_aid) : find_any_running_slot(ch);
  if (s < 0 && target_aid > 0) {
    // If daemon booted with 0 accounts (legacy aid==0 slot running) and DB was seeded out-of-band,
    // reuse the running legacy slot cleanly without triggering single-lock contention.
    let leg = find_legacy_slot(ch);
    if (leg >= 0 && pm[leg * SLOT_STRIDE + 3] > 0 && pm[leg * SLOT_STRIDE + 6] == 1) {
      s = leg;
    }
  }
  if (s < 0) {
    if (get_bin_mode(ch) == 2) {
      // Legacy binary: reuse running slot for ch if any
      s = find_any_running_slot(ch);
    }
    if (s < 0) {
      s = alloc_pool_slot(ch, target_aid);
    }
  }
  if (s < 0) { return -1; }
  let rlen = call_pool_slot(s, op_len, args_len);
  if (rlen <= 0 && get_bin_mode(ch) == 2) {
    // Just discovered binary is legacy (exited 64/75) -> route to already-running legacy slot
    let ls = find_any_running_slot(ch);
    if (ls >= 0 && ls != s) {
      return call_pool_slot(ls, op_len, args_len);
    }
  }
  return rlen;
}

// Direct channel call (used when caller passes explicit target: "wa" | "zalo" | "tg").
export func channel_call(ch, op_len, args_len) {
  let lcls = classify_login_op(op_len);
  if (lcls != 0) {
    return handle_login_op(lcls, op_len, args_len);
  }
  if (ch == 2 && tx_eq_cd(op_len, OP_ZL_OUTR.off, OP_ZL_OUTR.len) == 1) {
    return op_zalo_outreach_orchestrate(op_len, args_len);
  }
  let aid = 0;
  if (resolve_args_priority_1_4(args_len) == 1) {
    if (pm[PM_TMP_CH] == 0 || pm[PM_TMP_CH] == ch) {
      aid = pm[PM_TMP_AID];
    }
  }
  return route_to_pool(ch, aid, op_len, args_len);
}

func classify_non_channel_sidecar(op_len) {
  if (tx_starts_cd(op_len, OP_PFX_LIC.off, OP_PFX_LIC.len) == 1) { return 3; }
  if (tx_starts_cd(op_len, OP_PFX_UTIL.off, OP_PFX_UTIL.len) == 1) { return 4; }
  if (tx_starts_cd(op_len, OP_PFX_IMP.off, OP_PFX_IMP.len) == 1) { return 4; }
  if (tx_eq_cd(op_len, OP_SMTP_TEST.off, OP_SMTP_TEST.len) == 1) { return 4; }
  if (tx_eq_cd(op_len, OP_EMAIL_OUT.off, OP_EMAIL_OUT.len) == 1) { return 4; }
  if (tx_eq_cd(op_len, OP_FB_DISC.off, OP_FB_DISC.len) == 1) { return 5; }
  if (tx_eq_cd(op_len, OP_FB_SAVE.off, OP_FB_SAVE.len) == 1) { return 5; }
  if (tx_eq_cd(op_len, OP_CAT_LOAD.off, OP_CAT_LOAD.len) == 1) { return 5; }
  if (tx_starts_cd(op_len, OP_PFX_GM.off, OP_PFX_GM.len) == 1) { return 5; }
  if (tx_starts_cd(op_len, OP_PFX_GMM.off, OP_PFX_GMM.len) == 1) { return 5; }
  if (tx_eq_cd(op_len, OP_MED_INFO.off, OP_MED_INFO.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_STAGE.off, OP_MED_STAGE.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_DISC.off, OP_MED_DISC.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_SINFO.off, OP_MED_SINFO.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_WAQRP.off, OP_MED_WAQRP.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_IGRP.off, OP_MED_IGRP.len) == 1) { return 6; }
  if (tx_eq_cd(op_len, OP_MED_REACT.off, OP_MED_REACT.len) == 1) { return 6; }
  return 0;
}

func is_zalo_only_op(op_len) {
  if (tx_starts_cd(op_len, OP_PFX_ZALO.off, OP_PFX_ZALO.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_OUTR.off, OP_ZL_OUTR.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_STKS.off, OP_ZL_STKS.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_STKD.off, OP_ZL_STKD.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_RECALL.off, OP_ZL_RECALL.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_REACT.off, OP_ZL_REACT.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_DEEP.off, OP_ZL_DEEP.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_HIST.off, OP_ZL_HIST.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_ZL_FRND.off, OP_ZL_FRND.len) == 1) { return 1; }
  return 0;
}

func is_tg_only_op(op_len) {
  if (tx_starts_cd(op_len, OP_PFX_TG.off, OP_PFX_TG.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_TG_DISC.off, OP_TG_DISC.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_TG_ACCS.off, OP_TG_ACCS.len) == 1) { return 1; }
  return 0;
}

func is_send_or_dl_op(op_len) {
  if (tx_eq_cd(op_len, OP_CA_SEND.off, OP_CA_SEND.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_CA_BATCH.off, OP_CA_BATCH.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_CN_DIRECT.off, OP_CN_DIRECT.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_CN_FWD.off, OP_CN_FWD.len) == 1) { return 1; }
  if (tx_eq_cd(op_len, OP_CN_DL.off, OP_CN_DL.len) == 1) { return 2; }
  return 0;
}

func tx_args_has_email_channel(args_len) {
  let cl = tx_extract_str_key(args_len, K_CH.off, K_CH.len, M_TMP1);
  if (cl > 0 && pb_eq_cd(M_TMP1, cl, S_CH_EMAIL.off, S_CH_EMAIL.len) == 1) { return 1; }
  return 0;
}

// Smart RPC Router (replaces dch::engine_call for HTTP /v1/rpc & untargeted Desktop NDJSON).
export func smart_call(op_len, args_len) {
  // 1. Ephemeral login ops
  let lcls = classify_login_op(op_len);
  if (lcls != 0) {
    return handle_login_op(lcls, op_len, args_len);
  }

  // 1.5. RS #571 Wave 3 + RS #572 Wave 4: email.* ops (including startOAuth/cancelOAuth) -> rsale-email-worker
  if (tx_starts_cd(op_len, OP_PFX_EMAIL.off, OP_PFX_EMAIL.len) == 1) {
    return route_to_pool(4, 0, op_len, args_len);
  }

  // 1.6. RS #572 Wave 4: campaigns.sendEmailOutreach prefers rsale-email-worker when available (fallback util-worker)
  if (tx_eq_cd(op_len, OP_EMAIL_OUT.off, OP_EMAIL_OUT.len) == 1) {
    if (pm[PM_EMAIL_BIN_AVAIL] == 0) { refresh_email_bin_avail(); }
    if (ch_bin_avail(4) == 1) {
      return route_to_pool(4, 0, op_len, args_len);
    }
  }

  // 1.7. RS #572 Wave 4: campaigns.startZaloOutreach multi-account rotation + circuit breaker
  if (tx_eq_cd(op_len, OP_ZL_OUTR.off, OP_ZL_OUTR.len) == 1) {
    return op_zalo_outreach_orchestrate(op_len, args_len);
  }

  // 2. Non-channel sidecars (license=3, util=4, scraper=5, media-staging=6)
  let sc = classify_non_channel_sidecar(op_len);
  if (sc >= 3) {
    let av_idx = 64 + (sc - 3) * 8 + 7;
    if (meta[av_idx] == 1) {
      return dch::sidecar_call(sc, op_len, args_len);
    }
  }

  // 3. Resolve target (ch, aid) via Priority 1..4
  let resolved = resolve_args_priority_1_4(args_len);
  let rch = pm[PM_TMP_CH];
  let raid = pm[PM_TMP_AID];

  // 4. Send / forward / downloadAttachment ops
  let sd = is_send_or_dl_op(op_len);
  if (sd == 2) {
    // conversationNetwork.downloadAttachment
    if (rch == 3 && meta[103] == 1) {
      return route_to_pool(3, raid, op_len, args_len);
    }
    if ((rch == 4 || tx_args_has_email_channel(args_len) == 1) && ch_bin_avail(4) == 1) {
      return route_to_pool(4, rch == 4 ? raid : 0, op_len, args_len);
    }
    if (meta[95] == 1) {
      return dch::sidecar_call(6, op_len, args_len);
    }
    if (rch > 0) {
      return route_to_pool(rch, raid, op_len, args_len);
    }
    return route_to_pool(1, 0, op_len, args_len);
  }
  if (sd == 1) {
    // sendMessage / sendBatch / startDirect / forwardMessage
    if (rch == 2 || tx_find_cd(args_len, P_CH_ZALO_JSON.off, P_CH_ZALO_JSON.len) >= 0) {
      return route_to_pool(2, rch == 2 ? raid : 0, op_len, args_len);
    }
    if (rch == 4 || tx_args_has_email_channel(args_len) == 1) {
      return route_to_pool(4, rch == 4 ? raid : 0, op_len, args_len);
    }
    if (meta[95] == 1) {
      return dch::sidecar_call(6, op_len, args_len);
    }
    if (rch > 0) {
      return route_to_pool(rch, raid, op_len, args_len);
    }
    return route_to_pool(1, 0, op_len, args_len);
  }

  // 5. Channel-specific ops
  if (is_zalo_only_op(op_len) == 1) {
    return route_to_pool(2, (rch == 2 || rch == 0) ? raid : 0, op_len, args_len);
  }
  if (is_tg_only_op(op_len) == 1) {
    return route_to_pool(3, (rch == 3 || rch == 0) ? raid : 0, op_len, args_len);
  }

  // 6. Resolved channel or default WA
  if (resolved == 1 && rch > 0) {
    return route_to_pool(rch, raid, op_len, args_len);
  }
  return route_to_pool(1, (rch == 0 ? raid : 0), op_len, args_len);
}

// Health probe compatible with /healthz & daemon.status (bit 0 = worker, bit 1 = wa/engine, bit 2 = lazy desktop WA).
export func health_probe() {
  let prev_tmo = meta[111];
  meta[111] = 2000;
  let mask = 0;

  // Ping rsale-rul-worker
  let i = 0;
  while (i < OP_PING.len) { tx[i] = cd[OP_PING.off + i]; i += 1; }
  if (dch::worker_call(OP_PING.len, 0, 0) > 0) {
    mask |= 1;
  }

  // Check WA pool: in --desktop mode with no running WA slot (lazy cold-boot), do NOT respawn WA
  let wa_slot = find_any_running_slot(1);
  if (meta[104] == 1 && wa_slot < 0) {
    if (meta[112] == 0) {
      // Never started & not user-stopped -> lazy healthy
      let any_was = 0;
      let s = 0;
      while (s < MAX_SLOTS) {
        if (pm[s * SLOT_STRIDE + 0] == 1 && pm[s * SLOT_STRIDE + 1] == 1 && pm[s * SLOT_STRIDE + 15] == 1) {
          any_was = 1;
        }
        s += 1;
      }
      if (any_was == 0) { mask |= 4; }
    }
  } else {
    i = 0;
    while (i < OP_ENG_INFO.len) { tx[i] = cd[OP_ENG_INFO.off + i]; i += 1; }
    if (wa_slot >= 0) {
      if (call_pool_slot(wa_slot, OP_ENG_INFO.len, 0) > 0) { mask |= 2; }
    } else if (route_to_pool(1, 0, OP_ENG_INFO.len, 0) > 0) {
      mask |= 2;
    }
  }

  meta[111] = prev_tmo;
  return mask;
}

// ---------------- 6 Accounts Management RPCs ----------------

func set_acc_err(http_st, rpc_code, soff, slen) {
  put_cd(PB_RESP, soff, slen);
  pm[PM_RESP_LEN] = slen;
  pm[PM_RESP_CODE] = rpc_code;
  pm[PM_RESP_HTTP] = http_st;
  return http_st;
}

func is_valid_color(off, len) {
  if (pb_eq_cd(off, len, S_C_SLATE.off, S_C_SLATE.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_BLUE.off, S_C_BLUE.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_EMERALD.off, S_C_EMERALD.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_AMBER.off, S_C_AMBER.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_ROSE.off, S_C_ROSE.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_VIOLET.off, S_C_VIOLET.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_CYAN.off, S_C_CYAN.len) == 1) { return 1; }
  if (pb_eq_cd(off, len, S_C_INDIGO.off, S_C_INDIGO.len) == 1) { return 1; }
  return 0;
}

func is_valid_proxy(off, len) {
  if (len <= 0 || len > 512) { return 0; }
  let pfx_len = 0;
  if (pb_starts_cd(off, len, S_P_HTTP.off, S_P_HTTP.len) == 1) { pfx_len = 7; }
  else if (pb_starts_cd(off, len, S_P_HTTPS.off, S_P_HTTPS.len) == 1) { pfx_len = 8; }
  else if (pb_starts_cd(off, len, S_P_SOCKS5.off, S_P_SOCKS5.len) == 1) { pfx_len = 9; }
  else if (pb_starts_cd(off, len, S_P_SOCKS5H.off, S_P_SOCKS5H.len) == 1) { pfx_len = 10; }
  if (pfx_len == 0) { return 0; }
  let i = 0;
  while (i < len) {
    let c = pb[off + i];
    if (c < 33 || c == 127) { return 0; }
    i += 1;
  }
  // N1: Require a non-empty host in authority (after "://" and after last '@' if userinfo present)
  let auth_end = pfx_len;
  while (auth_end < len) {
    let c = pb[off + auth_end];
    if (c == 47 || c == 63 || c == 35) { break; }
    auth_end += 1;
  }
  if (auth_end <= pfx_len) { return 0; }
  let at_pos = -1;
  let j = pfx_len;
  while (j < auth_end) {
    if (pb[off + j] == 64) { at_pos = j; }
    j += 1;
  }
  let host_start = at_pos >= pfx_len ? (at_pos + 1) : pfx_len;
  if (host_start >= auth_end) { return 0; }
  let hc0 = pb[off + host_start];
  if (hc0 == 58) { return 0; } // empty host before ':port'
  if (hc0 == 91) {
    // IPv6 literal [addr]: require closing ']' with at least 1 char inside
    let k = host_start + 1;
    let found_rb = 0;
    while (k < auth_end) {
      if (pb[off + k] == 93) {
        if (k > host_start + 1) { found_rb = 1; }
        break;
      }
      k += 1;
    }
    if (found_rb == 0) { return 0; }
  }
  return 1;
}

// B3: Mask userinfo in proxyUrl authority (scheme://user:pass@host -> scheme://***@host) for RPC output.
func append_masked_proxy_url(p, stmt, col) {
  let n = read_col_str(stmt, col, M_TMP1, 2048);
  if (n < 0) { return put_cd(p, J_NULL.off, J_NULL.len); }
  // Find "://"
  let auth_start = -1;
  let i = 0;
  while (i + 2 < n) {
    if (pb[M_TMP1 + i] == 58 && pb[M_TMP1 + i + 1] == 47 && pb[M_TMP1 + i + 2] == 47) {
      auth_start = i + 3;
      break;
    }
    i += 1;
  }
  let at_pos = -1;
  if (auth_start >= 0) {
    let auth_end = auth_start;
    while (auth_end < n) {
      let c = pb[M_TMP1 + auth_end];
      if (c == 47 || c == 63 || c == 35) { break; }
      auth_end += 1;
    }
    let j = auth_start;
    while (j < auth_end) {
      if (pb[M_TMP1 + j] == 64) { at_pos = j; }
      j += 1;
    }
  }
  pb[p] = 34; p += 1;
  if (auth_start >= 0 && at_pos >= auth_start) {
    p = put_json_esc_pb(p, M_TMP1, auth_start);
    pb[p] = 42; pb[p + 1] = 42; pb[p + 2] = 42; pb[p + 3] = 64; p += 4;
    p = put_json_esc_pb(p, M_TMP1 + at_pos + 1, n - (at_pos + 1));
  } else {
    p = put_json_esc_pb(p, M_TMP1, n);
  }
  pb[p] = 34; p += 1;
  return p;
}

func append_nullable_json_str(p, stmt, col) {
  let n = read_col_str(stmt, col, M_TMP1, 2048);
  if (n < 0) { return put_cd(p, J_NULL.off, J_NULL.len); }
  pb[p] = 34; p += 1;
  p = put_json_esc_pb(p, M_TMP1, n);
  pb[p] = 34; p += 1;
  return p;
}

func append_json_str_col(p, stmt, col) {
  let n = read_col_str(stmt, col, M_TMP1, 4096);
  if (n < 0) { n = 0; }
  return put_json_esc_pb(p, M_TMP1, n);
}

func find_slot_for_row(aid, is_email, enabled, has_paused) {
  if (is_email == 1) {
    if (enabled == 1 && has_paused == 0) { return find_legacy_slot(4); }
    return -1;
  }
  return find_slot_by_account(aid);
}

func append_state_str_for_row(p, s, enabled, has_paused) {
  if (has_paused == 1) { return put_cd(p, J_ST_PAUSED.off, J_ST_PAUSED.len); }
  if (enabled == 0) { return put_cd(p, J_ST_STOPPED.off, J_ST_STOPPED.len); }
  if (s >= 0) {
    let st = pm[s * SLOT_STRIDE + 6];
    let pid = pm[s * SLOT_STRIDE + 3];
    if (st == 1 && pid > 0) { return put_cd(p, J_ST_RUNNING.off, J_ST_RUNNING.len); }
    if (st == 2) { return put_cd(p, J_ST_PAUSED.off, J_ST_PAUSED.len); }
    if (st == 3) { return put_cd(p, J_ST_RECOVER.off, J_ST_RECOVER.len); }
    if (st == 4) { return put_cd(p, J_ST_DEAD.off, J_ST_DEAD.len); }
  }
  return put_cd(p, J_ST_STOPPED.off, J_ST_STOPPED.len);
}

// Serialize one row from S_SQL_LIST_ALL into pb[p..]. Returns new p.
// mode == 0: accounts.list/single item; mode == 1: accounts.health item.
func format_account_row(p, stmt, mode) {
  let aid      = sql_col_i64(stmt, 0);
  let is_def   = sql_col_i64(stmt, 6);
  let enabled  = sql_col_i64(stmt, 7);
  let t_out    = sql_col_i64(stmt, 13);
  let t_cold   = sql_col_i64(stmt, 14);
  let t_fail   = sql_col_i64(stmt, 15);
  let has_pau  = sql_col_type(stmt, 8) != SQLITE_NULL ? 1 : 0;
  let rchl     = read_col_str(stmt, 1, M_TMP1, 32);
  let is_email = pb_eq_cd(M_TMP1, rchl, S_CH_EMAIL.off, S_CH_EMAIL.len);

  let s = find_slot_for_row(aid, is_email, enabled, has_pau);
  let wrun = 0;
  let wpid = 0;
  let rcnt = 0;
  let boff = 0;
  if (s >= 0) {
    let b = s * SLOT_STRIDE;
    if (pm[b + 3] > 0 && pm[b + 6] == 1) { wrun = 1; wpid = pm[b + 3]; }
    rcnt = pm[b + 7];
    boff = pm[b + 8];
  }

  p = put_cd(p, J_A_ID.off, J_A_ID.len);
  p = put_i64(p, aid);
  if (mode == 1) {
    p = put_cd(p, J_H_CAID.off, J_H_CAID.len);
    p = put_i64(p, aid);
  }
  p = put_cd(p, J_A_CH.off, J_A_CH.len);
  p = append_json_str_col(p, stmt, 1);
  p = put_cd(p, J_A_PKEY.off, J_A_PKEY.len);
  p = append_json_str_col(p, stmt, 2);
  p = put_cd(p, J_A_DNAME.off, J_A_DNAME.len);
  p = append_json_str_col(p, stmt, 3);
  p = put_cd(p, J_A_LABEL.off, J_A_LABEL.len);
  p = append_nullable_json_str(p, stmt, 4);
  p = put_cd(p, J_A_COLOR.off, J_A_COLOR.len);
  p = append_json_str_col(p, stmt, 5);
  p = put_cd(p, J_A_DEF.off, J_A_DEF.len);
  p = put_cd(p, is_def == 1 ? J_TRUE.off : J_FALSE.off, is_def == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_A_EN.off, J_A_EN.len);
  p = put_cd(p, enabled == 1 ? J_TRUE.off : J_FALSE.off, enabled == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_A_PAUSED.off, J_A_PAUSED.len);
  p = append_nullable_json_str(p, stmt, 8);
  p = put_cd(p, J_A_PROXY.off, J_A_PROXY.len);
  p = append_masked_proxy_url(p, stmt, 9);
  p = put_cd(p, J_A_RATE.off, J_A_RATE.len);
  p = append_json_str_col(p, stmt, 10);
  p = put_cd(p, J_A_HEALTH.off, J_A_HEALTH.len);
  p = append_json_str_col(p, stmt, 11);
  p = put_cd(p, J_A_CONN.off, J_A_CONN.len);
  p = append_json_str_col(p, stmt, 12);
  p = put_cd(p, J_A_WRUN.off, J_A_WRUN.len);
  p = put_cd(p, wrun == 1 ? J_TRUE.off : J_FALSE.off, wrun == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_A_WPID.off, J_A_WPID.len);
  p = put_i64(p, wpid);
  p = put_cd(p, J_A_TOUT.off, J_A_TOUT.len);
  p = put_i64(p, t_out);
  p = put_cd(p, J_A_TCOLD.off, J_A_TCOLD.len);
  p = put_i64(p, t_cold);
  p = put_cd(p, J_A_TFAIL.off, J_A_TFAIL.len);
  p = put_i64(p, t_fail);
  p = put_cd(p, J_A_STATUS.off, J_A_STATUS.len);
  p = append_state_str_for_row(p, s, enabled, has_pau);
  pb[p] = 34; p += 1;

  if (mode == 1) {
    p = put_cd(p, J_H_STATE.off, J_H_STATE.len);
    p = append_state_str_for_row(p, s, enabled, has_pau);
    pb[p] = 34; p += 1;
    p = put_cd(p, J_H_PID.off, J_H_PID.len);
    p = put_i64(p, wpid);
    p = put_cd(p, J_H_RCNT.off, J_H_RCNT.len);
    p = put_i64(p, rcnt);
    p = put_cd(p, J_H_BOFF.off, J_H_BOFF.len);
    p = put_i64(p, boff);
    p = put_cd(p, J_H_LSENT.off, J_H_LSENT.len);
    p = append_nullable_json_str(p, stmt, 16);
  }
  let hl_cb = read_col_str(stmt, 11, Z_HEALTH_OFF, 2048);
  p = append_circuit_fields(p, Z_HEALTH_OFF, hl_cb > 0 ? hl_cb : 0);
  pb[p] = 125; p += 1;
  return p;
}

func serialize_single_account(db, aid) {
  let st = prep_cd_sql(db, S_SQL_LIST_ALL.off, S_SQL_LIST_ALL.len);
  if (st == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  pb[M_TMP2] = 0;
  sql_bind_txt(st, 1, @pb(M_TMP2, 1), 0, -1);
  sql_bind_i64(st, 2, 1);
  sql_bind_i64(st, 3, aid);
  let rc = sql_step(st);
  if (rc != SQLITE_ROW) {
    sql_fin(st);
    return set_acc_err(404, -100, E_NOT_FOUND.off, E_NOT_FOUND.len);
  }
  let end = format_account_row(PB_RESP, st, 0);
  sql_fin(st);
  pm[PM_RESP_LEN] = end - PB_RESP;
  pm[PM_RESP_CODE] = 0;
  pm[PM_RESP_HTTP] = 200;
  return 200;
}

func op_accounts_list(args_len) {
  tick_supervision();
  let ch_len = 0;
  let inc_dis = 0;
  let status_filter = 0; // 0=all, 1=active, 2=paused, 3=disconnected
  if (args_len > 0) {
    ensure_jsrc(args_len);
    let i = 0;
    while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
    if (json::parse(args_len) > 0 && json::node_kind(0) == 7) {
      let cn = find_key(0, K_CH.off, K_CH.len);
      if (cn >= 0) {
        let ck = json::node_kind(cn);
        if (ck != 1) {
          if (ck != 5) { return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len); }
          let cl = json::unescape_str(cn, 0);
          if (is_valid_channel_jout(cl) == 0) {
            return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len);
          }
          i = 0;
          while (i < cl) { pb[M_TMP2 + i] = jout[i]; i += 1; }
          ch_len = cl;
        }
      }
      let dn = find_key(0, K_INC_DIS.off, K_INC_DIS.len);
      if (dn < 0) { dn = find_key(0, K_INC_DIS_S.off, K_INC_DIS_S.len); }
      if (dn >= 0 && json::node_kind(dn) == 3) { inc_dis = 1; }
      let sn = find_key(0, K_STATUS.off, K_STATUS.len);
      if (sn >= 0) {
        let sk = json::node_kind(sn);
        if (sk == 1) {
          status_filter = 0;
        } else if (sk != 5) {
          return set_acc_err(400, -100, E_BAD_STATUS.off, E_BAD_STATUS.len);
        } else {
          let sl = json::unescape_str(sn, 0);
          if (jout_eq_cd(sl, S_ST_ACTIVE.off, S_ST_ACTIVE.len) == 1) { status_filter = 1; }
          else if (jout_eq_cd(sl, S_ST_PAUSED.off, S_ST_PAUSED.len) == 1) { status_filter = 2; }
          else if (jout_eq_cd(sl, S_ST_DISCONN.off, S_ST_DISCONN.len) == 1) { status_filter = 3; }
          else { return set_acc_err(400, -100, E_BAD_STATUS.off, E_BAD_STATUS.len); }
        }
      }
    }
  }
  pb[M_TMP2 + ch_len] = 0;

  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  let st = prep_cd_sql(db, S_SQL_LIST_ALL.off, S_SQL_LIST_ALL.len);
  if (st == 0) { sql_close(db); return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }

  sql_bind_txt(st, 1, @pb(M_TMP2, ch_len + 1), ch_len, -1);
  sql_bind_i64(st, 2, inc_dis);
  sql_bind_i64(st, 3, 0);

  let p = PB_RESP;
  pb[p] = 91; p += 1; // '['
  let first = 1;
  while (sql_step(st) == SQLITE_ROW) {
    if (p + 8192 >= PB_RESP + PB_RESP_MAX) { break; }
    if (status_filter != 0) {
      let row_aid = sql_col_i64(st, 0);
      let row_en  = sql_col_i64(st, 7);
      let row_pau = sql_col_type(st, 8) != SQLITE_NULL ? 1 : 0;
      let rchl2   = read_col_str(st, 1, M_TMP3, 32);
      let row_em  = pb_eq_cd(M_TMP3, rchl2, S_CH_EMAIL.off, S_CH_EMAIL.len);
      let rs = find_slot_for_row(row_aid, row_em, row_en, row_pau);
      let row_wrun = 0;
      if (rs >= 0 && pm[rs * SLOT_STRIDE + 3] > 0 && pm[rs * SLOT_STRIDE + 6] == 1) { row_wrun = 1; }
      let rclen = read_col_str(st, 12, M_TMP3, 64);
      let row_conn = pb_eq_cd(M_TMP3, rclen, S_CONN_CONNECTED.off, S_CONN_CONNECTED.len);
      let row_act = (row_pau == 0 && row_en == 1 && (row_wrun == 1 || row_conn == 1)) ? 1 : 0;
      let keep = 0;
      if (status_filter == 1 && row_act == 1) { keep = 1; }
      else if (status_filter == 2 && row_pau == 1) { keep = 1; }
      else if (status_filter == 3 && row_pau == 0 && row_act == 0) { keep = 1; }
      if (keep == 0) { continue; }
    }
    if (first == 0) { pb[p] = 44; p += 1; }
    first = 0;
    p = format_account_row(p, st, 0);
  }
  pb[p] = 93; p += 1; // ']'
  sql_fin(st);
  sql_close(db);
  pm[PM_RESP_LEN] = p - PB_RESP;
  pm[PM_RESP_CODE] = 0;
  pm[PM_RESP_HTTP] = 200;
  return 200;
}

// Validate one optional positive integer id key on node 0 strictly:
// Returns: 0 = key absent, >0 = valid integer >= 1, -1 = key present with <= 0 or non-integer (including null/string/float/bool).
func parse_present_aid_key(soff, slen) {
  let n = find_key(0, soff, slen);
  if (n < 0) { return 0; }
  if (json::node_kind(n) != 4) { return -1; }
  let v = json::read_i64(n);
  if (json::last_status() != 0 || v <= 0) { return -1; }
  return v;
}

func op_accounts_health(args_len) {
  tick_supervision();
  let ch_len = 0;
  let filter_id = 0;
  if (args_len > 0) {
    ensure_jsrc(args_len);
    let i = 0;
    while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
    if (json::parse(args_len) > 0 && json::node_kind(0) == 7) {
      let cn = find_key(0, K_CH.off, K_CH.len);
      if (cn >= 0) {
        let ck = json::node_kind(cn);
        if (ck != 1) {
          if (ck != 5) { return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len); }
          let cl = json::unescape_str(cn, 0);
          if (is_valid_channel_jout(cl) == 0) {
            return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len);
          }
          i = 0;
          while (i < cl) { pb[M_TMP2 + i] = jout[i]; i += 1; }
          ch_len = cl;
        }
      }
      let h0 = parse_present_aid_key(K_ID.off, K_ID.len);
      if (h0 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      let h1 = parse_present_aid_key(K_ACC_ID.off, K_ACC_ID.len);
      if (h1 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      let h2 = parse_present_aid_key(K_ACC_ID_S.off, K_ACC_ID_S.len);
      if (h2 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      let h3 = parse_present_aid_key(K_CAID.off, K_CAID.len);
      if (h3 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      let h4 = parse_present_aid_key(K_CAID_S.off, K_CAID_S.len);
      if (h4 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      if (h0 > 0) { filter_id = h0; }
      if (h1 > 0) {
        if (filter_id > 0 && filter_id != h1) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
        filter_id = h1;
      }
      if (h2 > 0) {
        if (filter_id > 0 && filter_id != h2) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
        filter_id = h2;
      }
      if (h3 > 0) {
        if (filter_id > 0 && filter_id != h3) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
        filter_id = h3;
      }
      if (h4 > 0) {
        if (filter_id > 0 && filter_id != h4) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
        filter_id = h4;
      }
    }
  }
  pb[M_TMP2 + ch_len] = 0;

  let active = 0;
  let s = 0;
  while (s < MAX_SLOTS) {
    if (pm[s * SLOT_STRIDE + 0] == 1 && pm[s * SLOT_STRIDE + 3] > 0 && pm[s * SLOT_STRIDE + 6] == 1) {
      active += 1;
    }
    s += 1;
  }
  let eph = 0;
  let e = 0;
  while (e < MAX_EPH) {
    if (pm[EPH_BASE + e * SLOT_STRIDE + 0] == 1 && pm[EPH_BASE + e * SLOT_STRIDE + 2] > 0) {
      eph += 1;
    }
    e += 1;
  }

  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  let st = prep_cd_sql(db, S_SQL_LIST_ALL.off, S_SQL_LIST_ALL.len);
  if (st == 0) { sql_close(db); return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }

  sql_bind_txt(st, 1, @pb(M_TMP2, ch_len + 1), ch_len, -1);
  sql_bind_i64(st, 2, 1);
  sql_bind_i64(st, 3, filter_id);

  let p = PB_RESP;
  p = put_cd(p, J_H_HDR1.off, J_H_HDR1.len);
  p = put_i64(p, active);
  p = put_cd(p, J_H_HDR2.off, J_H_HDR2.len);
  p = put_i64(p, eph);
  p = put_cd(p, J_H_HDR3.off, J_H_HDR3.len);
  let first = 1;
  while (sql_step(st) == SQLITE_ROW) {
    if (p + 8192 >= PB_RESP + PB_RESP_MAX) { break; }
    if (first == 0) { pb[p] = 44; p += 1; }
    first = 0;
    p = format_account_row(p, st, 1);
  }
  pb[p] = 93; pb[p + 1] = 125; p += 2; // ']}'
  sql_fin(st);
  sql_close(db);
  pm[PM_RESP_LEN] = p - PB_RESP;
  pm[PM_RESP_CODE] = 0;
  pm[PM_RESP_HTTP] = 200;
  return 200;
}

func op_accounts_update_meta(args_len) {
  if (args_len <= 0 || args_len > 260000) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
    return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
  }
  let aid = extract_aid_from_node(0);
  if (aid <= 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }

  pm[PM_TMP_LABEL] = 0;
  pm[PM_TMP_COLOR] = 0;
  pm[PM_TMP_PROXY] = 0;
  pm[PM_TMP_RATE]  = 0;

  let store_p = PB_EV_SCR; // borrow PB_EV_SCR (262 KiB) safely to hold validated strings

  // 1. label (string <= 128 or null)
  let ln = find_key(0, K_LABEL.off, K_LABEL.len);
  if (ln >= 0) {
    let lk = json::node_kind(ln);
    if (lk == 1) {
      pm[PM_TMP_LABEL] = 1; pm[PM_TMP_LABEL + 1] = 1;
    } else if (lk == 5) {
      let ll = json::unescape_str(ln, 0);
      if (ll < 0 || ll > 128) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
      i = 0;
      while (i < ll) {
        let lc = jout[i];
        if (lc < 32 || lc == 127) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
        pb[store_p + i] = lc;
        i += 1;
      }
      pb[store_p + ll] = 0;
      pm[PM_TMP_LABEL] = 1; pm[PM_TMP_LABEL + 1] = 0;
      pm[PM_TMP_LABEL + 2] = store_p; pm[PM_TMP_LABEL + 3] = ll;
      store_p += ll + 1;
    } else {
      return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
    }
  }

  // 2. colorTag / color_tag (must be in allowlist)
  let cn = find_key(0, K_COLOR.off, K_COLOR.len);
  if (cn < 0) { cn = find_key(0, K_COLOR_S.off, K_COLOR_S.len); }
  if (cn >= 0) {
    if (json::node_kind(cn) != 5) { return set_acc_err(400, -100, E_BAD_COLOR.off, E_BAD_COLOR.len); }
    let cl = json::unescape_str(cn, 0);
    if (cl <= 0 || cl > 32) { return set_acc_err(400, -100, E_BAD_COLOR.off, E_BAD_COLOR.len); }
    i = 0; while (i < cl) { pb[store_p + i] = jout[i]; i += 1; }
    pb[store_p + cl] = 0;
    if (is_valid_color(store_p, cl) == 0) {
      return set_acc_err(400, -100, E_BAD_COLOR.off, E_BAD_COLOR.len);
    }
    pm[PM_TMP_COLOR] = 1; pm[PM_TMP_COLOR + 1] = store_p; pm[PM_TMP_COLOR + 2] = cl;
    store_p += cl + 1;
  }

  // 3. proxyUrl / proxy_url (string matching scheme or null / "")
  let pn = find_key(0, K_PROXY.off, K_PROXY.len);
  if (pn < 0) { pn = find_key(0, K_PROXY_S.off, K_PROXY_S.len); }
  if (pn >= 0) {
    let pk = json::node_kind(pn);
    if (pk == 1) {
      pm[PM_TMP_PROXY] = 1; pm[PM_TMP_PROXY + 1] = 1;
    } else if (pk == 5) {
      let pl = json::unescape_str(pn, 0);
      if (pl == 0) {
        pm[PM_TMP_PROXY] = 1; pm[PM_TMP_PROXY + 1] = 1;
      } else {
        if (pl < 0 || pl > 512) { return set_acc_err(400, -100, E_BAD_PROXY.off, E_BAD_PROXY.len); }
        i = 0; while (i < pl) { pb[store_p + i] = jout[i]; i += 1; }
        pb[store_p + pl] = 0;
        if (is_valid_proxy(store_p, pl) == 0) {
          return set_acc_err(400, -100, E_BAD_PROXY.off, E_BAD_PROXY.len);
        }
        pm[PM_TMP_PROXY] = 1; pm[PM_TMP_PROXY + 1] = 0;
        pm[PM_TMP_PROXY + 2] = store_p; pm[PM_TMP_PROXY + 3] = pl;
        store_p += pl + 1;
      }
    } else {
      return set_acc_err(400, -100, E_BAD_PROXY.off, E_BAD_PROXY.len);
    }
  }

  // 4. ratePolicyJson / rate_policy_json (must be valid JSON object)
  let rn = find_key(0, K_RATE.off, K_RATE.len);
  if (rn < 0) { rn = find_key(0, K_RATE_S.off, K_RATE_S.len); }
  if (rn >= 0) {
    let rk = json::node_kind(rn);
    let rlen = 0;
    if (rk == 7) {
      let ro = json::node_off(rn);
      let rl = json::node_len(rn);
      if (rl <= 0 || rl > 16384) { return set_acc_err(400, -100, E_BAD_RATE.off, E_BAD_RATE.len); }
      i = 0; while (i < rl) { pb[store_p + i] = jsrc[ro + i]; i += 1; }
      rlen = rl;
    } else if (rk == 5) {
      let rl = json::unescape_str(rn, 0);
      if (rl <= 0 || rl > 16384) { return set_acc_err(400, -100, E_BAD_RATE.off, E_BAD_RATE.len); }
      i = 0; while (i < rl) { pb[store_p + i] = jout[i]; i += 1; }
      rlen = rl;
    } else {
      return set_acc_err(400, -100, E_BAD_RATE.off, E_BAD_RATE.len);
    }
    // Validate JSON object by parsing it
    ensure_jsrc(rlen);
    i = 0; while (i < rlen) { jsrc[i] = pb[store_p + i]; i += 1; }
    if (json::parse(rlen) <= 0 || json::node_kind(0) != 7) {
      return set_acc_err(400, -100, E_BAD_RATE.off, E_BAD_RATE.len);
    }
    pb[store_p + rlen] = 0;
    pm[PM_TMP_RATE] = 1; pm[PM_TMP_RATE + 1] = store_p; pm[PM_TMP_RATE + 2] = rlen;
    store_p += rlen + 1;
  }

  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  exec_cd_sql(db, W4_PRAGMA_SD.off, W4_PRAGMA_SD.len);
  exec_cd_sql(db, S_SQL_BEGIN_IMM.off, S_SQL_BEGIN_IMM.len);

  // Verify account exists & read channel/enabled/paused_at for proxy restart decision
  let chk = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  let exists = 0;
  let acc_ch = 0;
  let acc_en = 0;
  let acc_paused = 0;
  if (chk != 0) {
    sql_bind_i64(chk, 1, aid);
    if (sql_step(chk) == SQLITE_ROW) {
      exists = 1;
      let acl = read_col_str(chk, 0, M_TMP2, 32);
      acc_ch = ch_from_pb(M_TMP2, acl);
      acc_en = sql_col_i64(chk, 1);
      acc_paused = sql_col_type(chk, 2) != SQLITE_NULL ? 1 : 0;
    }
    sql_fin(chk);
  }
  if (exists == 0) {
    if (pm[PM_TMP_PROXY] == 1 && pm[PM_TMP_PROXY + 1] == 0) {
      pb_zero(pm[PM_TMP_PROXY + 2], pm[PM_TMP_PROXY + 3] + 1);
    }
    exec_cd_sql(db, S_SQL_ROLLBACK.off, S_SQL_ROLLBACK.len);
    sql_close(db);
    return set_acc_err(404, -100, E_NOT_FOUND.off, E_NOT_FOUND.len);
  }

  if (pm[PM_TMP_LABEL] == 1) {
    let st = prep_cd_sql(db, S_SQL_UPD_LABEL.off, S_SQL_UPD_LABEL.len);
    if (st != 0) {
      if (pm[PM_TMP_LABEL + 1] == 1) { sql_bind_nul(st, 1); }
      else { sql_bind_txt(st, 1, @pb(pm[PM_TMP_LABEL + 2], pm[PM_TMP_LABEL + 3] + 1), pm[PM_TMP_LABEL + 3], -1); }
      sql_bind_i64(st, 2, aid);
      sql_step(st);
      sql_fin(st);
    }
  }
  if (pm[PM_TMP_COLOR] == 1) {
    let st = prep_cd_sql(db, S_SQL_UPD_COLOR.off, S_SQL_UPD_COLOR.len);
    if (st != 0) {
      sql_bind_txt(st, 1, @pb(pm[PM_TMP_COLOR + 1], pm[PM_TMP_COLOR + 2] + 1), pm[PM_TMP_COLOR + 2], -1);
      sql_bind_i64(st, 2, aid);
      sql_step(st);
      sql_fin(st);
    }
  }
  if (pm[PM_TMP_PROXY] == 1) {
    let st = prep_cd_sql(db, S_SQL_UPD_PROXY.off, S_SQL_UPD_PROXY.len);
    if (st != 0) {
      if (pm[PM_TMP_PROXY + 1] == 1) {
        proxy_vault_delete(aid);
        sql_bind_nul(st, 1);
      } else {
        let po = pm[PM_TMP_PROXY + 2];
        let pl = pm[PM_TMP_PROXY + 3];
        let astart = proxy_find_auth_start(po, pl);
        let at = proxy_find_at(po, pl);
        if (astart >= 0 && at > astart) {
          let ulen = at - astart;
          let is_already_masked = (ulen == 3 && pb[po + astart] == 42 && pb[po + astart + 1] == 42 && pb[po + astart + 2] == 42) ? 1 : 0;
          let vrc = 0;
          if (is_already_masked == 0) {
            // Encrypt user:pass in vault, store ONLY masked scheme://***@host:port in SQLite!
            put_pb(M_TMP4, po + astart, ulen);
            vrc = proxy_vault_store(aid, M_TMP4, ulen);
          }
          let mlen = proxy_mask_into(po, pl, M_TMP3);
          pb[M_TMP3 + mlen] = 0;
          // Wipe raw URL from pb, jsrc, jout, tx immediately
          pb_zero(po, pl + 1);
          i = 0; while (i < args_len) { jsrc[i] = 0; tx[256 + i] = 0; i += 1; }
          i = 0; while (i < 1024) { jout[i] = 0; i += 1; }
          if (vrc < 0) {
            sql_fin(st);
            exec_cd_sql(db, S_SQL_ROLLBACK.off, S_SQL_ROLLBACK.len);
            sql_close(db);
            return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len);
          }
          sql_bind_txt(st, 1, @pb(M_TMP3, mlen + 1), mlen, -1);
        } else {
          proxy_vault_delete(aid);
          sql_bind_txt(st, 1, @pb(po, pl + 1), pl, -1);
        }
      }
      sql_bind_i64(st, 2, aid);
      sql_step(st);
      sql_fin(st);
    }
  }
  if (pm[PM_TMP_RATE] == 1) {
    let st = prep_cd_sql(db, S_SQL_UPD_RATE.off, S_SQL_UPD_RATE.len);
    if (st != 0) {
      sql_bind_txt(st, 1, @pb(pm[PM_TMP_RATE + 1], pm[PM_TMP_RATE + 2] + 1), pm[PM_TMP_RATE + 2], -1);
      sql_bind_i64(st, 2, aid);
      sql_step(st);
      sql_fin(st);
    }
  }

  exec_cd_sql(db, S_SQL_COMMIT.off, S_SQL_COMMIT.len);
  sql_close(db);

  // RS #572: If proxyUrl changed/cleared on an active running worker (WA/Zalo/TG), restart that slot cleanly
  if (pm[PM_TMP_PROXY] == 1 && acc_en == 1 && acc_paused == 0 && (acc_ch == 1 || acc_ch == 2 || acc_ch == 3)) {
    let s = find_slot_by_account(aid);
    if (s >= 0 && pm[s * SLOT_STRIDE + 3] > 0) {
      stop_pool_slot(s, 0, 0);
      if (spawn_pool_slot(s) == 1) {
        emit_account_status(aid, (acc_ch << 8) | 1, pm[s * SLOT_STRIDE + 3], 0);
      }
    }
  }

  let db2 = open_db(SQLITE_OPEN_RO);
  let r = 500;
  if (db2 != 0) {
    r = serialize_single_account(db2, aid);
    sql_close(db2);
  } else {
    r = set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len);
  }
  return r;
}

func op_accounts_set_default(args_len) {
  if (args_len <= 0 || args_len > 260000) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
    return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
  }
  let aid = extract_aid_from_node(0);
  if (aid <= 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }

  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  if (exec_cd_sql(db, S_SQL_BEGIN_IMM.off, S_SQL_BEGIN_IMM.len) != 0) {
    sql_close(db);
    return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len);
  }

  let st = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  if (st == 0) {
    exec_cd_sql(db, S_SQL_ROLLBACK.off, S_SQL_ROLLBACK.len);
    sql_close(db);
    return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len);
  }
  sql_bind_i64(st, 1, aid);
  if (sql_step(st) != SQLITE_ROW) {
    sql_fin(st);
    exec_cd_sql(db, S_SQL_ROLLBACK.off, S_SQL_ROLLBACK.len);
    sql_close(db);
    return set_acc_err(404, -100, E_NOT_FOUND.off, E_NOT_FOUND.len);
  }
  let clen = read_col_str(st, 0, M_TMP2, 32);
  let enabled = sql_col_i64(st, 1);
  sql_fin(st);

  if (enabled != 1) {
    exec_cd_sql(db, S_SQL_ROLLBACK.off, S_SQL_ROLLBACK.len);
    sql_close(db);
    return set_acc_err(400, -100, E_DISABLED.off, E_DISABLED.len);
  }

  let s1 = prep_cd_sql(db, S_SQL_CLR_DEF.off, S_SQL_CLR_DEF.len);
  if (s1 != 0) {
    sql_bind_txt(s1, 1, @pb(M_TMP2, clen + 1), clen, -1);
    sql_step(s1);
    sql_fin(s1);
  }
  let s2 = prep_cd_sql(db, S_SQL_SET_DEF.off, S_SQL_SET_DEF.len);
  if (s2 != 0) {
    sql_bind_i64(s2, 1, aid);
    sql_step(s2);
    sql_fin(s2);
  }
  exec_cd_sql(db, S_SQL_COMMIT.off, S_SQL_COMMIT.len);
  let r = serialize_single_account(db, aid);
  sql_close(db);
  return r;
}

func op_accounts_pause(args_len) {
  if (args_len <= 0 || args_len > 260000) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
    return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
  }
  let aid = extract_aid_from_node(0);
  if (aid <= 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }

  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  let st = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  if (st == 0) { sql_close(db); return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  sql_bind_i64(st, 1, aid);
  if (sql_step(st) != SQLITE_ROW) {
    sql_fin(st); sql_close(db);
    return set_acc_err(404, -100, E_NOT_FOUND.off, E_NOT_FOUND.len);
  }
  let clen = read_col_str(st, 0, M_TMP2, 32);
  let ch = ch_from_pb(M_TMP2, clen);
  sql_fin(st);

  let up = prep_cd_sql(db, S_SQL_PAUSE.off, S_SQL_PAUSE.len);
  if (up != 0) {
    sql_bind_i64(up, 1, aid);
    sql_step(up);
    sql_fin(up);
  }

  // Read back paused_at timestamp for event
  let plen = 0;
  let st2 = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  if (st2 != 0) {
    sql_bind_i64(st2, 1, aid);
    if (sql_step(st2) == SQLITE_ROW) {
      let n = read_col_str(st2, 2, M_TMP3, 64);
      if (n > 0) { plen = n; }
    }
    sql_fin(st2);
  }

  // Stop worker cleanly (SIGTERM -> waitpid -> SIGKILL fallback, 0 zombie, 0 FD leak)
  if (ch == 4) {
    // Email uses a single multi-account worker: stop it ONLY when 0 active email accounts remain
    let em_rem = 0;
    let st_em = prep_cd_sql(db, S_SQL_HAS_CH.off, S_SQL_HAS_CH.len);
    if (st_em != 0) {
      let ce = put_cd(M_TMP1, S_CH_EMAIL.off, S_CH_EMAIL.len);
      sql_bind_txt(st_em, 1, @pb(M_TMP1, ce - M_TMP1), ce - M_TMP1, -1);
      if (sql_step(st_em) == SQLITE_ROW) { em_rem = 1; }
      sql_fin(st_em);
    }
    if (em_rem == 0) {
      let es = find_legacy_slot(4);
      if (es >= 0) {
        stop_pool_slot(es, 0, 1);
      }
    }
  } else {
    let s = find_slot_by_account(aid);
    if (s >= 0) {
      stop_pool_slot(s, 2, 1);
    }
  }

  let r = serialize_single_account(db, aid);
  sql_close(db);

  if (ch > 0) {
    emit_account_status(aid, (ch << 8) | 2, 0, plen);
  }
  return r;
}

func op_accounts_resume(args_len) {
  if (args_len <= 0 || args_len > 260000) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
  ensure_jsrc(args_len);
  let i = 0;
  while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
  if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
    return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
  }
  let aid = extract_aid_from_node(0);
  if (aid <= 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }

  let db = open_db(SQLITE_OPEN_RW);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  let st = prep_cd_sql(db, S_SQL_ACC_BY_ID.off, S_SQL_ACC_BY_ID.len);
  if (st == 0) { sql_close(db); return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  sql_bind_i64(st, 1, aid);
  if (sql_step(st) != SQLITE_ROW) {
    sql_fin(st); sql_close(db);
    return set_acc_err(404, -100, E_NOT_FOUND.off, E_NOT_FOUND.len);
  }
  let clen = read_col_str(st, 0, M_TMP2, 32);
  let enabled = sql_col_i64(st, 1);
  let ch = ch_from_pb(M_TMP2, clen);
  sql_fin(st);

  if (enabled != 1) {
    sql_close(db);
    return set_acc_err(400, -100, E_DISABLED.off, E_DISABLED.len);
  }

  let up = prep_cd_sql(db, S_SQL_RESUME.off, S_SQL_RESUME.len);
  if (up != 0) {
    sql_bind_i64(up, 1, aid);
    sql_step(up);
    sql_fin(up);
  }
  sql_close(db);

  // Spawn worker immediately (< 1s)
  let pid = 0;
  let st_code = 0;
  if (ch == 4) {
    pm[PM_EMAIL_USER_STOP] = 0;
    if (pm[PM_EMAIL_BIN_AVAIL] == 0) { refresh_email_bin_avail(); }
    if (ch_bin_avail(4) == 1) {
      let es = alloc_pool_slot(4, 0);
      if (es >= 0) {
        pm[es * SLOT_STRIDE + 13] = 0;
        pm[es * SLOT_STRIDE + 7] = 0;
        pm[es * SLOT_STRIDE + 8] = 0;
        if (spawn_pool_slot(es) == 1) {
          pid = pm[es * SLOT_STRIDE + 3];
          st_code = 1;
        }
      }
    }
  } else if (ch > 0 && ch_bin_avail(ch) == 1) {
    if (ch == 1) { meta[112] = 0; }
    else if (ch == 2) { meta[113] = 0; }
    else if (ch == 3) { meta[114] = 0; }
    let s = alloc_pool_slot(ch, aid);
    if (s >= 0) {
      pm[s * SLOT_STRIDE + 13] = 0;
      pm[s * SLOT_STRIDE + 7] = 0;
      pm[s * SLOT_STRIDE + 8] = 0;
      if (spawn_pool_slot(s) == 1) {
        pid = pm[s * SLOT_STRIDE + 3];
        st_code = 1;
      }
    }
  }

  let db2 = open_db(SQLITE_OPEN_RO);
  let r = 500;
  if (db2 != 0) {
    r = serialize_single_account(db2, aid);
    sql_close(db2);
  } else {
    r = set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len);
  }

  if (ch > 0) {
    emit_account_status(aid, (ch << 8) | st_code, pid, 0);
  }
  return r;
}

// Classify accounts.* op -> required HTTP Bearer scope bitmask (0 = not an accounts.* op, 5 = read|inbox, 8 = crm_write).
export func accounts_op_scope(op_len) {
  if (tx_eq_cd(op_len, OP_ACC_LIST.off, OP_ACC_LIST.len) == 1)       { return 5; }
  if (tx_eq_cd(op_len, OP_ACC_HEALTH.off, OP_ACC_HEALTH.len) == 1)   { return 5; }
  if (tx_eq_cd(op_len, OP_ACC_UPD.off, OP_ACC_UPD.len) == 1)         { return 8; }
  if (tx_eq_cd(op_len, OP_ACC_DEF.off, OP_ACC_DEF.len) == 1)         { return 8; }
  if (tx_eq_cd(op_len, OP_ACC_PAUSE.off, OP_ACC_PAUSE.len) == 1)     { return 8; }
  if (tx_eq_cd(op_len, OP_ACC_RESUME.off, OP_ACC_RESUME.len) == 1)   { return 8; }
  if (tx_eq_cd(op_len, OP_ACC_TESTPXY.off, OP_ACC_TESTPXY.len) == 1) { return 8; }
  return 0;
}

// Execute accounts.* RPC. Input: tx[0..op_len], tx[256..256+args_len].
// Output: pb[PB_RESP .. PB_RESP + pm[PM_RESP_LEN]], pm[PM_RESP_HTTP], pm[PM_RESP_CODE].
export func handle_accounts_rpc(op_len, args_len) {
  if (pm[PM_MIGRATED] == 0) { migrate_db(); }
  if (tx_eq_cd(op_len, OP_ACC_LIST.off, OP_ACC_LIST.len) == 1)       { return op_accounts_list(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_HEALTH.off, OP_ACC_HEALTH.len) == 1)   { return op_accounts_health(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_UPD.off, OP_ACC_UPD.len) == 1)         { return op_accounts_update_meta(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_DEF.off, OP_ACC_DEF.len) == 1)         { return op_accounts_set_default(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_PAUSE.off, OP_ACC_PAUSE.len) == 1)     { return op_accounts_pause(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_RESUME.off, OP_ACC_RESUME.len) == 1)   { return op_accounts_resume(args_len); }
  if (tx_eq_cd(op_len, OP_ACC_TESTPXY.off, OP_ACC_TESTPXY.len) == 1) { return op_accounts_test_proxy(args_len); }
  return set_acc_err(400, -104, E_UNSUP.off, E_UNSUP.len);
}

include "daemon_w4.wl";

// ---------------- Wave 2: daemon.inboxUnread & Filtered conversations.inboxTop ----------------

func is_valid_channel_jout(len) {
  if (jout_eq_cd(len, S_CH_ZALO.off, S_CH_ZALO.len) == 1) { return 1; }
  if (jout_eq_cd(len, S_CH_WA.off, S_CH_WA.len) == 1) { return 1; }
  if (jout_eq_cd(len, S_CH_TG.off, S_CH_TG.len) == 1) { return 1; }
  if (jout_eq_cd(len, S_CH_EMAIL.off, S_CH_EMAIL.len) == 1) { return 1; }
  if (jout_eq_cd(len, S_CH_MSG.off, S_CH_MSG.len) == 1) { return 1; }
  return 0;
}

// Validate one optional positive integer account_id key on node 0.
// Returns: 0 = absent/null, >0 = valid positive id, -1 = invalid type/value.
func parse_opt_aid_key(soff, slen) {
  let n = find_key(0, soff, slen);
  if (n < 0) { return 0; }
  let k = json::node_kind(n);
  if (k == 1) { return 0; }
  if (k != 4) { return -1; }
  let v = json::read_i64(n);
  if (json::last_status() != 0 || v <= 0) { return -1; }
  return v;
}

func append_nullable_i64(p, stmt, col) {
  if (sql_col_type(stmt, col) == SQLITE_NULL) { return put_cd(p, J_NULL.off, J_NULL.len); }
  return put_i64(p, sql_col_i64(stmt, col));
}

func format_inbox_row(p, stmt) {
  let conv_id   = sql_col_i64(stmt, 0);
  let acc_id    = sql_col_i64(stmt, 1);
  let msg_cnt   = sql_col_i64(stmt, 12);
  let unread    = sql_col_i64(stmt, 13);
  let is_pinned = sql_col_i64(stmt, 14);
  let is_muted  = sql_col_i64(stmt, 16);

  let klen = read_col_str(stmt, 5, M_TMP3, 64);
  let is_news = pb_eq_cd(M_TMP3, klen, S_KIND_NEWS.off, S_KIND_NEWS.len);

  p = put_cd(p, J_A_ID.off, J_A_ID.len);
  p = put_i64(p, conv_id);
  p = put_cd(p, J_INB_KEY.off, J_INB_KEY.len);
  p = put_i64(p, conv_id);
  p = put_cd(p, J_INB_CID.off, J_INB_CID.len);
  p = put_i64(p, conv_id);
  p = put_cd(p, J_INB_KIND.off, J_INB_KIND.len);
  p = append_json_str_col(p, stmt, 5);
  pb[p] = 34; p += 1;
  p = put_cd(p, J_A_CH.off, J_A_CH.len);
  p = append_json_str_col(p, stmt, 2);
  p = put_cd(p, J_INB_ACCID.off, J_INB_ACCID.len);
  p = put_i64(p, acc_id);
  p = put_cd(p, J_INB_ACCLBL.off, J_INB_ACCLBL.len);
  p = append_json_str_col(p, stmt, 3);
  p = put_cd(p, J_INB_TITLE.off, J_INB_TITLE.len);
  p = append_json_str_col(p, stmt, 6);
  p = put_cd(p, J_INB_AVATAR.off, J_INB_AVATAR.len);
  p = append_nullable_json_str(p, stmt, 7);
  p = put_cd(p, J_INB_LEAD.off, J_INB_LEAD.len);
  p = append_nullable_i64(p, stmt, 8);
  p = put_cd(p, J_INB_IDENT.off, J_INB_IDENT.len);
  p = append_nullable_i64(p, stmt, 9);
  p = put_cd(p, J_INB_PREV.off, J_INB_PREV.len);
  p = append_nullable_json_str(p, stmt, 10);
  p = put_cd(p, J_INB_LMAT.off, J_INB_LMAT.len);
  p = append_nullable_json_str(p, stmt, 11);
  p = put_cd(p, J_INB_UCNT.off, J_INB_UCNT.len);
  p = put_i64(p, unread);

  // channels: [{"channel":...,"messageCount":...,"unreadCount":...}]
  p = put_cd(p, J_INB_CHS1.off, J_INB_CHS1.len);
  p = append_json_str_col(p, stmt, 2);
  p = put_cd(p, J_INB_CHS2.off, J_INB_CHS2.len);
  p = put_i64(p, msg_cnt);
  p = put_cd(p, J_INB_CHS3.off, J_INB_CHS3.len);
  p = put_i64(p, unread);

  // replyTargets (empty for newsletter)
  if (is_news == 1) {
    p = put_cd(p, J_INB_RT_EMPTY.off, J_INB_RT_EMPTY.len);
  } else {
    p = put_cd(p, J_INB_RT1.off, J_INB_RT1.len);
    p = put_i64(p, conv_id);
    p = put_cd(p, J_INB_RT2.off, J_INB_RT2.len);
    p = put_i64(p, acc_id);
    p = put_cd(p, J_INB_RT3.off, J_INB_RT3.len);
    p = append_json_str_col(p, stmt, 2);
    p = put_cd(p, J_INB_RT4.off, J_INB_RT4.len);
    p = append_json_str_col(p, stmt, 4);
    p = put_cd(p, J_INB_RT5.off, J_INB_RT5.len);
    p = append_json_str_col(p, stmt, 3);
    p = put_cd(p, J_INB_RT6.off, J_INB_RT6.len);
    p = append_json_str_col(p, stmt, 5);
    p = put_cd(p, J_INB_RT7.off, J_INB_RT7.len);
    p = append_nullable_json_str(p, stmt, 11);
    p = put_cd(p, J_INB_RT8.off, J_INB_RT8.len);
  }

  p = put_cd(p, J_INB_PIN.off, J_INB_PIN.len);
  p = put_cd(p, is_pinned == 1 ? J_TRUE.off : J_FALSE.off, is_pinned == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_INB_PINAT.off, J_INB_PINAT.len);
  p = append_nullable_json_str(p, stmt, 15);
  p = put_cd(p, J_INB_MUTE.off, J_INB_MUTE.len);
  p = put_cd(p, is_muted == 1 ? J_TRUE.off : J_FALSE.off, is_muted == 1 ? J_TRUE.len : J_FALSE.len);
  p = put_cd(p, J_INB_MUTEAT.off, J_INB_MUTEAT.len);
  p = append_nullable_json_str(p, stmt, 17);
  pb[p] = 125; p += 1;
  return p;
}

// Query inbox conversations directly from SQLite, filtering BEFORE LIMIT and attaching account_id & account_label.
// unread_only: 1 = daemon.inboxUnread (unread_cnt > 0), 0 = filtered conversations.inboxTop.
// Input: tx[256 .. 256 + args_len]. Output: pb[PB_RESP .. PB_RESP + pm[PM_RESP_LEN]], pm[PM_RESP_HTTP].
export func inbox_query(unread_only, args_len) {
  if (pm[PM_MIGRATED] == 0) { migrate_db(); }
  let lim = 50;
  let filter_aid = 0;
  let ch_len = 0;

  if (args_len > 0) {
    if (args_len > 260000) { return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len); }
    ensure_jsrc(args_len);
    let i = 0;
    while (i < args_len) { jsrc[i] = tx[256 + i]; i += 1; }
    if (json::parse(args_len) <= 0 || json::node_kind(0) != 7) {
      return set_acc_err(400, -100, E_BAD_REQ.off, E_BAD_REQ.len);
    }

    // limit: optional integer 1..200
    let ln = find_key(0, K_LIMIT.off, K_LIMIT.len);
    if (ln >= 0) {
      let lk = json::node_kind(ln);
      if (lk != 1) {
        if (lk != 4) { return set_acc_err(400, -100, E_BAD_LIMIT.off, E_BAD_LIMIT.len); }
        let lv = json::read_i64(ln);
        if (json::last_status() != 0 || lv < 1 || lv > 200) {
          return set_acc_err(400, -100, E_BAD_LIMIT.off, E_BAD_LIMIT.len);
        }
        lim = lv;
      }
    }

    // account_id / accountId / channelAccountId / channel_account_id: optional integer >= 1
    let a1 = parse_opt_aid_key(K_ACC_ID_S.off, K_ACC_ID_S.len);
    if (a1 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
    let a2 = parse_opt_aid_key(K_ACC_ID.off, K_ACC_ID.len);
    if (a2 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
    let a3 = parse_opt_aid_key(K_CAID.off, K_CAID.len);
    if (a3 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
    let a4 = parse_opt_aid_key(K_CAID_S.off, K_CAID_S.len);
    if (a4 < 0) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }

    if (a1 > 0) { filter_aid = a1; }
    if (a2 > 0) {
      if (filter_aid > 0 && filter_aid != a2) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      filter_aid = a2;
    }
    if (a3 > 0) {
      if (filter_aid > 0 && filter_aid != a3) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      filter_aid = a3;
    }
    if (a4 > 0) {
      if (filter_aid > 0 && filter_aid != a4) { return set_acc_err(400, -100, E_BAD_ID.off, E_BAD_ID.len); }
      filter_aid = a4;
    }

    // channel: optional string in {zalo, whatsapp, telegram, email, messenger}
    let cn = find_key(0, K_CH.off, K_CH.len);
    if (cn >= 0) {
      let ck = json::node_kind(cn);
      if (ck != 1) {
        if (ck != 5) { return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len); }
        let cl = json::unescape_str(cn, 0);
        if (is_valid_channel_jout(cl) == 0) {
          return set_acc_err(400, -100, E_BAD_CH.off, E_BAD_CH.len);
        }
        i = 0;
        while (i < cl) { pb[M_TMP2 + i] = jout[i]; i += 1; }
        ch_len = cl;
      }
    }
  }
  pb[M_TMP2 + ch_len] = 0;

  let db = open_db(SQLITE_OPEN_RO);
  if (db == 0) { return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }
  let end = put_cd(PB_SQL_SCR, S_SQL_INBOX_HEAD.off, S_SQL_INBOX_HEAD.len);
  if (ch_len == 0 && filter_aid == 0) { end = put_cd(end, S_SQL_INBOX_CROSS.off, S_SQL_INBOX_CROSS.len); }
  end = put_cd(end, S_SQL_INBOX_TAIL.off, S_SQL_INBOX_TAIL.len);
  let st = prep_scr_sql(db, end - PB_SQL_SCR);
  if (st == 0) { sql_close(db); return set_acc_err(500, -100, E_DB_ERR.off, E_DB_ERR.len); }

  sql_bind_txt(st, 1, @pb(M_TMP2, ch_len + 1), ch_len, -1);
  sql_bind_i64(st, 2, filter_aid);
  sql_bind_i64(st, 3, unread_only != 0 ? 1 : 0);
  sql_bind_i64(st, 4, lim);

  let p = PB_RESP;
  p = put_cd(p, J_INB_HDR.off, J_INB_HDR.len);
  let count = 0;
  while (sql_step(st) == SQLITE_ROW) {
    if (p + 16384 >= PB_RESP + PB_RESP_MAX) { break; }
    if (count > 0) { pb[p] = 44; p += 1; }
    p = format_inbox_row(p, st);
    count += 1;
  }
  p = put_cd(p, J_INB_FTR.off, J_INB_FTR.len);
  p = put_i64(p, count);
  pb[p] = 125; p += 1;

  sql_fin(st);
  sql_close(db);
  pm[PM_RESP_LEN] = p - PB_RESP;
  pm[PM_RESP_CODE] = 0;
  pm[PM_RESP_HTTP] = 200;
  return 200;
}
