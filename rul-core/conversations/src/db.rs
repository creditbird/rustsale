//! RS-V4 #133 (part A): the `db` Rul module (`cap FFI`): SQLite and the `leads.*` operations,
//! written in Rul and calling `libsqlite3` through the Rul C-ABI FFI.
//!
//! The module has two C exports (same `buf_ro(0),buf_mut(1)` shape as `conversations`):
//!
//! * [`SYM_DB`] — `db.open`, `db.close`, `db.info`;
//! * [`SYM_CRM`] — `leads.validateCurrency`, `leads.create`, `leads.get`, `leads.update`,
//!   `leads.updateStatus`, `leads.listAll`, `leads.page`, `leads.owners`, `util.lower`, and (#170,
//!   `db/crm.rs`) `leads.add`, `leadsMore.*`, `deals.*`, `categories.*` (see `docs/v4/rul-core-db.md` §6).
//!
//! Every request is a JSON object with `op` (and `h`, the opaque connection handle returned by
//! `db.open`, for everything but `db.open` / `util.lower` / `leads.validateCurrency`).
//! A domain result is `{"ok": ...}` and a domain error is `{"err": "<legacy message>"}`;
//! a malformed request is the status code `-100` (see `rt`), a failure in the middle of a
//! result set is `-105`.
//!
//! SQLite does the JSON shaping (`json_object`) so REAL values keep their exact text; Rul owns
//! the control flow, the validation, the Vietnamese lowercase ([`ulow`](Db)) that fills the
//! `*_key` columns at write time, and the cursor tag check. There is no SQL function
//! registered on the connection (Rul modules cannot register callbacks), see
//! `docs/v4/rul-core-db.md`.

use crate::gen::{base, JOUT, JSRC, OUT, ST};
use crate::ir::{Fb, Ffi, Fid, IrError, Module, Ptr, M, V};
use crate::ops::{define_entry, define_io, Io};
use crate::rt::{
    arg, build, eq_lit, key, kind, lit, oi64, ojs, s_lit, sb_close, sb_lit, sb_open, sb_s, sget,
    slen, soff, spack, Rt, ERR_INVALID_REQUEST, ERR_OUT_TOO_SMALL, W_BUMP, W_ERR, W_OUT,
};

type R<T> = Result<T, IrError>;

/// C symbol of the `db.*` entry point.
pub const SYM_DB: &str = "rustsale_db_exec";
/// C symbol of the `leads.*` / `util.*` entry point.
pub const SYM_CRM: &str = "rustsale_crm_exec";
/// Path of the generated module, relative to the repository root.
pub const RLS_PATH: &str = "rul-core/src/db.rls";

/// Sticky error: SQLite failed while a result set was already being written.
pub const ERR_DB_MIDWAY: i64 = -105;

/// SQLite library name (resolved by the dynamic loader).
const LIBSQLITE: &str = "libsqlite3.so.0";
const LIBC: &str = "libc.so.6";

/// `ST` words used by this module (words 0..=5 belong to the runtime).
const W_FFI_OUT: i64 = 40;
const W_RC: i64 = 41;
/// `ST[W_TX_KEYED]`: 1 while a keyed write runs its operation inside the outer transaction
/// (#168); `tx_*` then use the savepoint `rs_op`. `begin` clears `ST` for every request.
const W_TX_KEYED: i64 = 42;
const W_K_NAME: i64 = 44;
const W_K_COMPANY: i64 = 45;
const W_K_STATUS: i64 = 46;
const W_K_EMAIL: i64 = 47;
const W_K_PHONE: i64 = 48;
const W_K_OWNER: i64 = 49;
const W_F_SEARCH: i64 = 50;
const W_F_STATUS: i64 = 51;
const W_F_CAT: i64 = 52;
const W_F_OWNER: i64 = 53;
const W_F_MIN: i64 = 54;
const W_F_MAX: i64 = 55;
const W_F_ZALO: i64 = 56;
const W_F_REACHED: i64 = 57;
const W_P_DESC: i64 = 58;
const W_P_LIM: i64 = 59;
const W_P_CURSOR: i64 = 60;
const W_P_SORT: i64 = 61;
const W_P_SQL: i64 = 62;
const W_P_TAG: i64 = 63;

pub(crate) const SQLITE_ROW: i64 = 100;
pub(crate) const SQLITE_DONE: i64 = 101;
/// `SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX`.
const OPEN_RW: i64 = 0x2 | 0x4 | 0x8000;
/// `SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX`.
const OPEN_RO: i64 = 0x1 | 0x8000;
/// `SQLITE_OPEN_NOFOLLOW` (SQLite 3.31+): the database file itself must not be a symlink.
const OPEN_NOFOLLOW: i64 = 0x0100_0000;

// ---- stdio worker handle table (RS #161 B1/N1, #228) --------------------------------------------
// In the stdio worker (`Db::with_handle_table`) `h` is not the raw `sqlite3*` any more: it names a
// slot of a small table that lives for the whole process.
// `h = salt << HANDLE_SALT_SHIFT | gen << HANDLE_GEN_SHIFT | slot`:
// `slot` 0..15 (4 bits), `gen` (29 bits, 1..=0x1fff_ffff) bumps on every open of the slot, and
// `salt` (20 random non-zero bits per process, from `sqlite3_randomness`) rejects handles from
// another worker or from before a restart. Total width is 53 bits (`h <= 2^53 - 1`,
// `Number.MAX_SAFE_INTEGER`), so every handle stays exact in a JS number. Once a slot reaches
// `HANDLE_GEN_MASK` (536,870,911 opens), `h_slot` retires it for the life of the process rather
// than wrapping, making handle ABA impossible.
// The C-ABI library (`db.rls`) keeps the raw pointer: its host is trusted native code.

/// Region slot of the handle table (`I64`, declared by the worker module).
pub use idem::{IDEM_FIELD, IDEM_KEY_MAX, IDEM_TTL_S, KEYED_OPS, MSG_KEY_REUSED};

pub(crate) const HT: u8 = 10;
/// Words of the handle table.
pub(crate) const HT_WORDS: i64 = 40;
/// Databases one worker keeps open at once; `db.open` past it is an app error.
pub const MAX_HANDLES: i64 = 16;
/// `HT[HT_SALT]`: this process's salt (0 until the first `db.open`).
const HT_SALT: i64 = 0;
/// `HT[HT_PTR + slot]`: the `sqlite3*` of the slot, 0 when free.
const HT_PTR: i64 = 8;
/// `HT[HT_GEN + slot]`: generation of the slot.
pub(crate) const HT_GEN: i64 = 24;
/// Bitmask for the 4-bit slot index (`0..16`).
pub const HANDLE_SLOT_MASK: i64 = 0xf;
/// Bit offset of the 29-bit generation field inside a worker handle.
pub const HANDLE_GEN_SHIFT: i64 = 4;
/// Bitmask and maximum generation of one slot (`2^29 - 1 = 536_870_911`).
pub const HANDLE_GEN_MASK: i64 = 0x1fff_ffff;
/// Bit offset of the 20-bit per-process salt inside a worker handle.
pub const HANDLE_SALT_SHIFT: i64 = 33;
/// Bitmask for the 20-bit per-process salt (`1..=0xf_ffff`).
pub const HANDLE_SALT_MASK: i64 = 0xf_ffff;
/// `Number.MAX_SAFE_INTEGER` (`2^53 - 1`): upper bound for exact JS integer handles.
pub const HANDLE_MAX_SAFE: i64 = (1_i64 << 53) - 1;

const _: () = assert!(
    ((HANDLE_SALT_MASK << HANDLE_SALT_SHIFT)
        | (HANDLE_GEN_MASK << HANDLE_GEN_SHIFT)
        | HANDLE_SLOT_MASK)
        == HANDLE_MAX_SAFE
);
const _: () = assert!(
    ((HANDLE_SALT_MASK << HANDLE_SALT_SHIFT) & (HANDLE_GEN_MASK << HANDLE_GEN_SHIFT)) == 0
        && ((HANDLE_SALT_MASK << HANDLE_SALT_SHIFT) & HANDLE_SLOT_MASK) == 0
        && ((HANDLE_GEN_MASK << HANDLE_GEN_SHIFT) & HANDLE_SLOT_MASK) == 0
);

/// App error for an `h` this worker did not issue or already closed.
pub const MSG_BAD_HANDLE: &str =
    "Database handle is not open in this worker (closed, from another worker, or from before a restart)";
/// App error for a `db.open` path that could leave the data dir.
pub const MSG_BAD_PATH: &str = "Database path must be relative to the data dir: no '..' segment, no leading slash or drive letter, no 'file:' prefix";
/// App error when all [`MAX_HANDLES`] slots are in use.
pub const MSG_TOO_MANY: &str = "Too many open databases in this worker (max 16): close one first";

/// Largest page (legacy `MAX_PAGE_SIZE`).
const MAX_PAGE: i64 = 200;
/// Default page (legacy `DEFAULT_PAGE_SIZE`).
const DEFAULT_PAGE: i64 = 50;

/// The legacy schema (58 tables, 68 indexes, 4 triggers) as one script.
fn fresh_script() -> String {
    let ddl = include_str!("../../db/legacy_schema.sql");
    let stmts: Vec<&str> = ddl
        .split("\n-- @@\n")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let mut s = String::from("PRAGMA foreign_keys=OFF;BEGIN;\n");
    s.push_str(&stmts.join(";\n"));
    s.push_str(";\n");
    s.push_str(SEEDS);
    s.push_str("COMMIT;PRAGMA foreign_keys=ON;");
    s
}

/// Rows `init_db` seeds into `app_metadata`.
const SEEDS: &str = "INSERT INTO app_metadata (key, value) VALUES ('currency_semantics', 'MULTI_CURRENCY_v1') ON CONFLICT(key) DO UPDATE SET value = 'MULTI_CURRENCY_v1';\n\
INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('base_currency', 'VND');\n\
INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('usd_vnd_exchange_rate', '25400');\n";

/// RS-V4 columns and the one index (only in the `rustsale-v4` database).
const KEYS_SCRIPT: &str = "BEGIN;\n\
ALTER TABLE leads ADD COLUMN name_key TEXT;\n\
ALTER TABLE leads ADD COLUMN company_key TEXT;\n\
ALTER TABLE leads ADD COLUMN status_key TEXT;\n\
ALTER TABLE leads ADD COLUMN owner_key TEXT;\n\
ALTER TABLE leads ADD COLUMN search_key TEXT;\n\
CREATE INDEX IF NOT EXISTS idx_leads_name_key ON leads(name_key, id);\n\
COMMIT;";

/// RS-V4 F1 (PERF-1): one expression index per `leads.page` sort key (`SORTS`), each ending in `id`
/// like the `ORDER BY key, l.id` of [`sql_page`]. Without them SQLite scans `leads` and sorts it in a
/// TEMP B-TREE for every page (50 ms p99 at 10k leads ordered by `lastActivity`). `id` needs none (rowid).
/// The expressions equal the `SORTS` key SQL, which is what lets the planner use them; the
/// `leads_page_sorts_use_an_index` test pins that with `EXPLAIN QUERY PLAN`. Idempotent (runs on every
/// read-write open, so a database that only has the five key columns gets them too); not applied to
/// the legacy schema, so v3 files are untouched until the Rul worker opens them.
pub const SORT_INDEXES: [(&str, &str); 6] = [
    ("idx_leads_sort_name", "COALESCE(name_key, '')"),
    ("idx_leads_sort_company", "COALESCE(company_key, '')"),
    ("idx_leads_sort_status", "COALESCE(status_key, '')"),
    ("idx_leads_sort_value", "COALESCE(value, 0.0)"),
    ("idx_leads_sort_owner", "COALESCE(owner_key, '')"),
    (
        "idx_leads_sort_last_activity",
        "COALESCE(last_activity, '')",
    ),
];

/// RS-V4 #261: indexes on the child columns of the foreign keys to `messages(id)` that the legacy
/// schema leaves unindexed. Deleting a message makes SQLite look up every child table by that column
/// (`ON DELETE SET NULL` / `CASCADE`); without an index each deleted message scans the whole child
/// table, so `deleteConversation` cost 2.0-3.2 s per 100 messages on a 200k-message database (QA of
/// #172) and about 1 ms with them. `message_attachments` only has partial unique indexes
/// (`WHERE remote_url / provider_attachment_id IS NOT NULL`), which a `message_id = ?` lookup cannot
/// use. Nullable columns get a partial index (`= ?` implies `IS NOT NULL`, so the lookup uses it).
/// Same rules as [`SORT_INDEXES`]: `IF NOT EXISTS` on every read-write open, Rul-only (the parity
/// schema cases drop the `idx_rs4_` prefix), the v3 schema is unchanged.
pub const FK_INDEXES: [(&str, &str); 5] = [
    (
        "idx_rs4_messages_reply_to",
        "messages(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL",
    ),
    (
        "idx_rs4_message_attachments_message",
        "message_attachments(message_id)",
    ),
    (
        "idx_rs4_pinned_messages_message",
        "conversation_pinned_messages(message_id)",
    ),
    (
        "idx_rs4_send_batches_reply_to",
        "message_send_batches(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL",
    ),
    (
        "idx_rs4_wa_campaign_recipients_message",
        "whatsapp_campaign_recipients(message_id) WHERE message_id IS NOT NULL",
    ),
];

/// Prefix of every Rul-only index of [`FK_INDEXES`].
pub const RS4_INDEX_PREFIX: &str = "idx_rs4_";

fn sort_indexes_script() -> String {
    let mut s = String::from("BEGIN;\n");
    for (name, expr) in SORT_INDEXES {
        s.push_str(&format!(
            "CREATE INDEX IF NOT EXISTS {name} ON leads({expr}, id);\n"
        ));
    }
    for (name, on) in FK_INDEXES {
        s.push_str(&format!("CREATE INDEX IF NOT EXISTS {name} ON {on};\n"));
    }
    s.push_str("COMMIT;");
    s
}

/// The statement behind `leads.page` for a sort name and direction (`None` for an unknown sort).
/// Parameters `?1..?8` filter, `?9` cursor, `?10` limit. Exposed so a test can ask SQLite for its plan.
pub fn leads_page_sql(sort: &str, desc: bool) -> Option<String> {
    SORTS
        .iter()
        .find(|(n, _, _)| *n == sort)
        .map(|(n, key, kind)| sql_page(n, key, kind, desc))
}

/// The statement behind `conversations.inboxPage`. Parameters `?1` (limit) and `?2` (offset).
/// Exposed so a test can verify its SQLite query plan.
pub fn inbox_page_sql() -> String {
    inbox_page::sql_inbox_page()
}

/// The statement behind `conversations.inboxTop`. Parameter `?1` (limit).
/// Exposed so a test can verify its SQLite query plan.
pub fn inbox_top_sql() -> String {
    inbox_page::sql_inbox_top()
}

const PRAGMAS: &str = "PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA foreign_keys=ON;";

const SQL_HAS_LEADS: &str =
    "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='leads'";
const SQL_HAS_KEYS: &str =
    "SELECT count(*) FROM pragma_table_info('leads') WHERE name='search_key'";
/// `search_key` holds accent-folded text since this marker exists in `app_metadata`. Without it the
/// keys were plain lower case, so every key is cleared once and the back-fill below rebuilds it. The
/// marker and the clearing are one transaction: a crash leaves either both or neither, and a row
/// still `NULL` is always rebuilt by the next open.
const SQL_ENSURE_META: &str =
    "CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);";
const SQL_HAS_FOLD: &str = "SELECT count(*) FROM app_metadata WHERE key = 'search_key_fold'";
const FOLD_SCRIPT: &str = "BEGIN;\n\
UPDATE leads SET search_key = NULL;\n\
INSERT OR REPLACE INTO app_metadata (key, value) VALUES ('search_key_fold', '1');\n\
COMMIT;";
const SQL_BACKFILL_SEL: &str = "SELECT id, name, company, status, email, phone, owner FROM leads WHERE id > ?1 AND search_key IS NULL ORDER BY id LIMIT 1";
const SQL_BACKFILL_UPD: &str = "UPDATE leads SET name_key = ?1, company_key = ?2, status_key = ?3, owner_key = ?4, search_key = ?5 WHERE id = ?6";
/// The back-fill commits every this many rows. One auto-commit per row made the first open of a large
/// database (after the fold marker cleared every key) block the worker for a long time; a batch keeps
/// the write lock short and the commit count low. A crash loses at most one batch: the rows are still
/// `NULL`, so the next open rebuilds them.
const BACKFILL_BATCH: i64 = 1000;
const SQL_TX_BEGIN: &str = "BEGIN IMMEDIATE;";
const SQL_TX_COMMIT: &str = "COMMIT;";

const SQL_INFO: &str = "SELECT json_object(\
'journalMode',(SELECT journal_mode FROM pragma_journal_mode),\
'synchronous',(SELECT synchronous FROM pragma_synchronous),\
'foreignKeys',(SELECT foreign_keys FROM pragma_foreign_keys),\
'busyTimeout',(SELECT timeout FROM pragma_busy_timeout),\
'tables',(SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'),\
'indexes',(SELECT count(*) FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'),\
'triggers',(SELECT count(*) FROM sqlite_master WHERE type='trigger'),\
'searchKey',(SELECT count(*) FROM pragma_table_info('leads') WHERE name='search_key'),\
'sqliteVersion',sqlite_version())";

/// One lead as legacy snake_case JSON (`Lead` serde shape; `currency` defaults to `VND`).
const LEAD_OBJ: &str = "json_object('id',l.id,'name',l.name,'company',l.company,'status',l.status,'value',l.value,'last_activity',l.last_activity,'owner',l.owner,'email',l.email,'phone',l.phone,'about',l.about,'address',l.address,'has_zalo',l.has_zalo,'zalo_reached',l.zalo_reached,'zalo_uid',l.zalo_uid,'zalo_status',l.zalo_status,'relationship_status',l.relationship_status,'last_lookup_attempt',l.last_lookup_attempt,'currency',COALESCE(l.currency,'VND'))";

const SQL_CREATE: &str = "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, currency, name_key, company_key, status_key, owner_key, search_key) VALUES (?1, ?2, ?3, CAST(?4 AS REAL), strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), ?5, ?6, ?7, ?8, ?9, NULL, 0, ?10, ?11, ?12, ?13, ?14, ?15)";
const SQL_UPDATE: &str = "UPDATE leads SET name = ?2, company = ?3, status = ?4, value = CAST(?5 AS REAL), owner = ?6, email = ?7, phone = ?8, about = ?9, address = ?10, currency = COALESCE(?11, currency, 'VND'), name_key = ?12, company_key = ?13, status_key = ?14, owner_key = ?15, search_key = ?16 WHERE id = ?1";
const SQL_STATUS: &str = "UPDATE leads SET status = ?1, status_key = ?2 WHERE id = ?3";
const SQL_OWNERS: &str = "SELECT trim(owner) FROM leads WHERE trim(COALESCE(owner, '')) <> '' GROUP BY trim(owner) ORDER BY trim(min(owner_key)), trim(owner)";

fn sql_get() -> String {
    format!("SELECT {LEAD_OBJ} FROM leads l WHERE l.id = ?1")
}

fn sql_list_all() -> String {
    format!("SELECT {LEAD_OBJ} FROM leads l")
}

/// USD to VND rate the database holds (legacy `usd_vnd_rate`).
const RATE: &str = "COALESCE((SELECT r FROM (SELECT CAST(value AS REAL) AS r FROM app_metadata WHERE key = 'usd_vnd_exchange_rate' AND trim(value) = value AND value NOT GLOB '*[^0-9.eE+-]*') WHERE r > 0.0 AND r < 1e308), 25400.0)";

/// Leads filter, parameters `?1..?8` (see `Db::bind_filter`).
fn filter_sql() -> String {
    let like = r"'%' || replace(replace(replace(?1, '\', '\\'), '%', '\%'), '_', '\_') || '%'";
    let vnd = format!(
        "(CASE WHEN lower(COALESCE(l.currency, 'VND')) = 'usd' THEN COALESCE(l.value, 0.0) * {RATE} ELSE COALESCE(l.value, 0.0) END)"
    );
    format!(
        "(?1 IS NULL OR l.search_key LIKE {like} ESCAPE '\\') \
AND (?2 IS NULL OR l.status = ?2) \
AND (?3 IS NULL OR EXISTS (SELECT 1 FROM lead_categories lc WHERE lc.lead_id = l.id AND lc.category_id = ?3)) \
AND (?4 IS NULL OR trim(COALESCE(l.owner, '')) = ?4) \
AND (?5 IS NULL OR {vnd} >= CAST(?5 AS REAL)) \
AND (?6 IS NULL OR {vnd} <= CAST(?6 AS REAL)) \
AND (?7 IS NULL OR (?7 = 'verified' AND l.has_zalo = 1) OR (?7 = 'noZalo' AND l.has_zalo = 0) OR (?7 = 'unchecked' AND l.has_zalo IS NULL)) \
AND (?8 IS NULL OR (?8 = 1 AND l.zalo_reached = 1) OR (?8 = 0 AND COALESCE(l.zalo_reached, 0) = 0))"
    )
}

fn sql_count() -> String {
    format!("SELECT COUNT(*) FROM leads l WHERE {}", filter_sql())
}

/// Sort columns of the leads table: `(request name, key SQL, cursor key kind)`.
const SORTS: [(&str, &str, &str); 7] = [
    ("id", "l.id", "Int"),
    ("name", "COALESCE(l.name_key, '')", "Text"),
    ("company", "COALESCE(l.company_key, '')", "Text"),
    ("status", "COALESCE(l.status_key, '')", "Text"),
    ("value", "COALESCE(l.value, 0.0)", "Num"),
    ("owner", "COALESCE(l.owner_key, '')", "Text"),
    ("lastActivity", "COALESCE(l.last_activity, '')", "Text"),
];

fn page_tag(sort: &str, desc: bool) -> String {
    format!("leads:{sort}:{}", if desc { "desc" } else { "asc" })
}

/// One page statement: column 0 the lead, column 1 the cursor that follows this row.
fn sql_page(sort: &str, key_sql: &str, kind: &str, desc: bool) -> String {
    let dir = if desc { "DESC" } else { "ASC" };
    let cmp = if desc { "<" } else { ">" };
    let tag = page_tag(sort, desc);
    format!(
        "SELECT {LEAD_OBJ}, json_object('tag','{tag}','key',json_object('{kind}',{key_sql}),'id',json_object('Int',l.id)) || '' \
FROM leads l WHERE {f} AND (?9 IS NULL OR ({key_sql}, l.id) {cmp} (json_extract(?9,'$.key.{kind}'), json_extract(?9,'$.id.Int'))) \
ORDER BY {key_sql} {dir}, l.id {dir} LIMIT ?10",
        f = filter_sql()
    )
}

const SQL_CURSOR_TAG: &str = "SELECT json_valid(?1), json_extract(?1,'$.tag')";

/// `(lo, hi, delta, stride)` runs covering every BMP scalar `>= U+00C0` whose `to_lowercase()` is a
/// single scalar different from itself. Derived from the toolchain's Unicode tables, so the Rul
/// side equals Rust's `str::to_lowercase` by construction (U+0130 is special-cased in `ulow`).
fn lower_runs() -> Vec<(i64, i64, i64, i64)> {
    use std::collections::BTreeMap;
    let mut map: BTreeMap<i64, i64> = BTreeMap::new();
    for cp in 0xC0u32..=0xFFFF {
        let Some(c) = char::from_u32(cp) else {
            continue;
        };
        let mut it = c.to_lowercase();
        let (Some(l), None) = (it.next(), it.next()) else {
            continue;
        };
        if l != c {
            map.insert(i64::from(cp), i64::from(l as u32) - i64::from(cp));
        }
    }
    let mut runs = Vec::new();
    while let Some((&lo, &dl)) = map.iter().next() {
        let extent = |stride: i64| {
            let mut n = 1;
            while map.get(&(lo + stride * n)) == Some(&dl) {
                n += 1;
            }
            n
        };
        let (n1, n2) = (extent(1), extent(2));
        let (stride, n) = if n2 > n1 { (2, n2) } else { (1, n1) };
        let hi = lo + stride * (n - 1);
        for k in 0..n {
            map.remove(&(lo + stride * k));
        }
        runs.push((lo, hi, dl, stride));
    }
    runs
}

/// The Vietnamese letters (lower case) and the ASCII letter each folds to, for accent-insensitive search.
/// Equal to `rustsale_core::db::fold_search` (`remove_vietnamese_accents`); `worker_fold_matches_the_core_fold` (tests/db_leads.rs)
/// pins that for every letter in this table.
pub const FOLD_GROUPS: [(char, &str); 7] = [
    ('a', "àáảãạăằắẳẵặâầấẩẫậ"),
    ('e', "èéẻẽẹêềếểễệ"),
    ('i', "ìíỉĩị"),
    ('o', "òóỏõọôồốổỗộơờớởỡợ"),
    ('u', "ùúủũụưừứửữự"),
    ('y', "ỳýỷỹỵ"),
    ('d', "đ"),
];

/// `(lo, hi, base)` runs of consecutive scalars that fold to the same ASCII letter.
pub(crate) fn fold_runs() -> Vec<(i64, i64, i64)> {
    let mut all: Vec<(i64, i64)> = FOLD_GROUPS
        .iter()
        .flat_map(|(base, chars)| {
            chars
                .chars()
                .map(move |c| (i64::from(c as u32), i64::from(*base as u32)))
        })
        .collect();
    all.sort_unstable();
    let mut runs: Vec<(i64, i64, i64)> = Vec::new();
    for (cp, base) in all {
        match runs.last_mut() {
            Some((_, hi, b)) if *b == base && *hi + 1 == cp => *hi = cp,
            _ => runs.push((cp, cp, base)),
        }
    }
    runs
}

/// Function ids shared by the operations.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Db {
    pub(crate) rt: Rt,
    // FFI.
    pub(crate) f_open: Ffi,
    pub(crate) f_close: Ffi,
    pub(crate) f_exec: Ffi,
    pub(crate) f_prep: Ffi,
    pub(crate) f_fin: Ffi,
    pub(crate) f_reset: Ffi,
    pub(crate) f_step: Ffi,
    pub(crate) f_btext: Ffi,
    pub(crate) f_bint: Ffi,
    pub(crate) f_bnull: Ffi,
    pub(crate) f_ctext: Ffi,
    pub(crate) f_cbytes: Ffi,
    pub(crate) f_ctype: Ffi,
    pub(crate) f_cint: Ffi,
    pub(crate) f_errmsg: Ffi,
    pub(crate) f_lastid: Ffi,
    pub(crate) f_changes: Ffi,
    pub(crate) f_busy: Ffi,
    pub(crate) f_strlen: Ffi,
    pub(crate) f_memcpy: Ffi,
    pub(crate) f_autocommit: Ffi,
    // Functions.
    pub(crate) lcp: Fid,
    pub(crate) put_cp: Fid,
    pub(crate) ulow: Fid,
    pub(crate) fcp: Fid,
    pub(crate) put_fcp: Fid,
    pub(crate) ufold: Fid,
    pub(crate) copy_c: Fid,
    pub(crate) d_open: Fid,
    pub(crate) d_exec: Fid,
    pub(crate) d_prep: Fid,
    pub(crate) d_scalar: Fid,
    pub(crate) b_text: Fid,
    pub(crate) c_text: Fid,
    pub(crate) d_err: Fid,
    pub(crate) e_db: Fid,
    pub(crate) vcur: Fid,
    pub(crate) keys: Fid,
    pub(crate) bind_filter: Fid,
    pub(crate) tx_begin: Fid,
    pub(crate) tx_commit: Fid,
    pub(crate) tx_rollback: Fid,
    // Stdio worker only (see `with_handle_table` / `with_path_confinement`); unused
    // (`Fid(0)` / `Ffi(0)`) when off.
    pub(crate) handles: bool,
    pub(crate) confine: bool,
    pub(crate) f_rand: Ffi,
    pub(crate) h_get: Fid,
    pub(crate) h_slot: Fid,
    pub(crate) h_put: Fid,
    pub(crate) p_check: Fid,
}

/// Mask of `ST[W_ERR] != 0`; ends the operation when a request check failed.
pub(crate) fn bail_on_err(f: &mut Fb<'_>) -> R<()> {
    let e = f.ld64k(ST, W_ERR);
    let bad = f.nek(e, 0);
    f.ret_if(bad, 0)
}

/// Sticky `-100` (and a `0` result) when `m` does not hold.
pub(crate) fn require(f: &mut Fb<'_>, rt: &Rt, ok: crate::ir::M) -> R<()> {
    let bad = f.not(ok);
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })
}

/// Required string member (sticky `-100` when it is not a JSON string).
pub(crate) fn req_s(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let s = sget(f, rt, obj, name)?;
    let bad = f.ltk(s, 0);
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        Ok(())
    })?;
    Ok(s)
}

/// Required integer member.
pub(crate) fn req_i(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let var = f.vark(0)?;
    let present = f.gek(n, 0);
    f.if_else(
        present,
        |f| {
            let k = kind(f, rt, n)?;
            let is_num = f.eqk(k, 4);
            f.if_else(
                is_num,
                |f| {
                    let v = f.call(rt.j.read_i64, &[n])?;
                    f.set(var, v);
                    Ok(())
                },
                |f| {
                    let c = f.c(ERR_INVALID_REQUEST);
                    f.call(rt.err, &[c])?;
                    Ok(())
                },
            )
        },
        |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            Ok(())
        },
    )?;
    Ok(f.get(var))
}

/// Sticky `-100` (and a `0` result) when the JSON number node `n` is written as a fraction or an
/// exponent (`1.5`, `1e2`). `json::read_i64` truncates such a number, while the v3 binding
/// deserializes row ids and paging bounds as `i64` and rejects it. Any other kind is left to the
/// caller: only a JSON number has a byte span in the source, so no other node is read.
pub(crate) fn reject_fraction(f: &mut Fb<'_>, rt: &Rt, n: V) -> R<()> {
    let frac = f.vark(0)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        f.if_(is_num, |f| {
            let off = f.call(rt.j.off, &[n])?;
            let len = f.call(rt.j.len, &[n])?;
            let src = f.rlen(JSRC);
            let end = f.add(off, len);
            let inside = f.le(end, src);
            f.if_(inside, |f| {
                let z = f.c(0);
                f.for_range(z, len, |f, i, _| {
                    let iv = f.get(i);
                    let p = f.add(off, iv);
                    let b = f.ld8(JSRC, p);
                    let dot = f.eqk(b, i64::from(b'.'));
                    let lower = f.eqk(b, i64::from(b'e'));
                    let upper = f.eqk(b, i64::from(b'E'));
                    let hit = f.mor(dot, lower);
                    let hit = f.mor(hit, upper);
                    f.if_(hit, |f| {
                        f.setk(frac, 1);
                        Ok(())
                    })
                })
            })
        })
    })?;
    let fv = f.get(frac);
    let bad = f.nek(fv, 0);
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })
}

/// [`req_i`] that also rejects a fraction or an exponent form (`1.5`) with a sticky `-100`.
pub(crate) fn req_whole(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let id = req_i(f, rt, obj, name)?;
    let n = key(f, rt, obj, name)?;
    reject_fraction(f, rt, n)?;
    Ok(id)
}

/// Number text of a numeric member (`-1` unless the member is a JSON number).
pub(crate) fn num_text(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let present = f.gek(n, 0);
    f.if_(present, |f| {
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        f.if_(is_num, |f| {
            let s = f.call(rt.val_str, &[n])?;
            f.set(out, s);
            Ok(())
        })
    })?;
    Ok(f.get(out))
}

/// Reads the connection handle `h` (sticky `-100` when it is absent) and returns the `sqlite3*`.
pub(crate) fn get_db(f: &mut Fb<'_>, d: &Db) -> R<V> {
    Ok(get_db_h(f, d)?.0)
}

/// [`get_db`], also returning the raw `h`. With the worker handle table an `h` this process did
/// not issue (or already closed) ends the operation with [`MSG_BAD_HANDLE`]; the worker stays up.
pub(crate) fn get_db_h(f: &mut Fb<'_>, d: &Db) -> R<(V, V)> {
    let rt = &d.rt;
    let z = f.c(0);
    let h = req_i(f, rt, z, "h")?;
    bail_on_err(f)?;
    let bad = f.lek(h, 0);
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })?;
    if !d.handles {
        return Ok((h, h));
    }
    let db = f.call(d.h_get, &[h])?;
    let unknown = f.eqk(db, 0);
    f.if_(unknown, |f| {
        lit(f, rt, &format!("{{\"err\":\"{MSG_BAD_HANDLE}\"}}"))?;
        f.retk(0);
        Ok(())
    })?;
    Ok((db, h))
}

/// A string built from a literal.
pub(crate) fn sql_s(f: &mut Fb<'_>, rt: &Rt, sql: &str) -> R<V> {
    let st = sb_open(f)?;
    sb_lit(f, rt, sql)?;
    Ok(sb_close(f, st))
}

fn sticky(f: &mut Fb<'_>, rt: &Rt, code: i64) -> R<()> {
    let c = f.c(code);
    f.call(rt.err, &[c])?;
    Ok(())
}

impl Db {
    fn ffi_decls(m: &mut Module, rt: Rt) -> Self {
        let z = Fid(0);
        Self {
            rt,
            f_open: m.ffi(LIBSQLITE, "sqlite3_open_v2", "ptr_nul,ptr_mut,i64,ptr_ro"),
            f_close: m.ffi(LIBSQLITE, "sqlite3_close_v2", "i64"),
            f_exec: m.ffi(LIBSQLITE, "sqlite3_exec", "i64,ptr_nul,i64,i64,i64"),
            f_prep: m.ffi(
                LIBSQLITE,
                "sqlite3_prepare_v2",
                "i64,ptr_ro,i64,ptr_mut,ptr_ro",
            ),
            f_fin: m.ffi(LIBSQLITE, "sqlite3_finalize", "i64"),
            f_reset: m.ffi(LIBSQLITE, "sqlite3_reset", "i64"),
            f_step: m.ffi(LIBSQLITE, "sqlite3_step", "i64"),
            f_btext: m.ffi(LIBSQLITE, "sqlite3_bind_text", "i64,i64,ptr_ro,i64,i64"),
            f_bint: m.ffi(LIBSQLITE, "sqlite3_bind_int64", "i64,i64,i64"),
            f_bnull: m.ffi(LIBSQLITE, "sqlite3_bind_null", "i64,i64"),
            f_ctext: m.ffi(LIBSQLITE, "sqlite3_column_text", "i64,i64"),
            f_cbytes: m.ffi(LIBSQLITE, "sqlite3_column_bytes", "i64,i64"),
            f_ctype: m.ffi(LIBSQLITE, "sqlite3_column_type", "i64,i64"),
            f_cint: m.ffi(LIBSQLITE, "sqlite3_column_int64", "i64,i64"),
            f_errmsg: m.ffi(LIBSQLITE, "sqlite3_errmsg", "i64"),
            f_lastid: m.ffi(LIBSQLITE, "sqlite3_last_insert_rowid", "i64"),
            f_changes: m.ffi(LIBSQLITE, "sqlite3_changes", "i64"),
            f_busy: m.ffi(LIBSQLITE, "sqlite3_busy_timeout", "i64,i64"),
            f_strlen: m.ffi(LIBC, "strlen", "i64"),
            f_memcpy: m.ffi(LIBC, "memcpy", "ptr_mut,i64,i64"),
            f_autocommit: m.ffi(LIBSQLITE, "sqlite3_get_autocommit", "i64"),
            lcp: z,
            put_cp: z,
            ulow: z,
            fcp: z,
            put_fcp: z,
            ufold: z,
            copy_c: z,
            d_open: z,
            d_exec: z,
            d_prep: z,
            d_scalar: z,
            b_text: z,
            c_text: z,
            d_err: z,
            e_db: z,
            vcur: z,
            keys: z,
            bind_filter: z,
            tx_begin: z,
            tx_commit: z,
            tx_rollback: z,
            handles: false,
            confine: false,
            f_rand: Ffi(0),
            h_get: z,
            h_slot: z,
            h_put: z,
            p_check: z,
        }
    }

    /// Switches `db.*` to the handle table: `h` becomes an opaque, per-process token
    /// (salt + generation + slot) instead of the raw `sqlite3*`, and at most [`MAX_HANDLES`]
    /// are open at once. A bogus, closed or reused `h` gets `MSG_BAD_HANDLE` instead of a
    /// dereference. Says nothing about paths: see [`Db::with_path_confinement`].
    pub(crate) fn with_handle_table(mut self, m: &mut Module) -> Self {
        self.handles = true;
        self.f_rand = m.ffi(LIBSQLITE, "sqlite3_randomness", "i64,ptr_mut");
        self.h_get = m.declare(
            "h_get",
            1,
            "(h) -> sqlite3* | 0; 0 = not issued by this process or closed",
        );
        self.h_slot = m.declare("h_slot", 0, "() -> free slot | -1");
        self.h_put = m.declare("h_put", 2, "(slot, sqlite3*) -> h");
        self
    }

    /// Makes `db.open` accept only paths confined to the data dir (relative, no `..`, no
    /// leading separator or drive letter, no `file:`, no NUL; NUL -> -100, otherwise
    /// `MSG_BAD_PATH`) and open them with `SQLITE_OPEN_NOFOLLOW`. For the stdio worker, whose
    /// requests are untrusted; a trusted host (the C-ABI library) passes absolute paths.
    pub(crate) fn with_path_confinement(mut self, m: &mut Module) -> Self {
        self.confine = true;
        self.p_check = m.declare(
            "p_check",
            1,
            "(path S) -> 0 ok | 1 has NUL | 2 not confined to the data dir",
        );
        self
    }

    fn declare(&mut self, m: &mut Module) {
        self.lcp = m.declare(
            "lcp",
            1,
            "(cp) -> cp; Unicode simple lowercase (Latin, Greek, Cyrillic)",
        );
        self.put_cp = m.declare("put_cp", 1, "(cp) -> 0; appends the UTF-8 form of cp");
        self.ulow = m.declare("ulow", 1, "(S) -> S | -1; str::to_lowercase");
        self.fcp = m.declare(
            "fcp",
            1,
            "(cp) -> cp; a lower-case Vietnamese letter as its ASCII base (đ -> d)",
        );
        self.put_fcp = m.declare(
            "put_fcp",
            1,
            "(cp) -> 0; appends fold(lower(cp)); a combining mark U+0300..U+036F appends nothing",
        );
        self.ufold = m.declare(
            "ufold",
            1,
            "(S) -> S | -1; lower case, no Vietnamese marks (search keys and the search text)",
        );
        self.copy_c = m.declare(
            "copy_c",
            2,
            "(ptr, len) -> S | -1; copies C bytes into json.out",
        );
        self.d_open = m.declare("d_open", 2, "(path S, flags) -> db; ST[W_RC] = rc");
        self.d_exec = m.declare("d_exec", 2, "(db, sql S) -> rc");
        self.d_prep = m.declare("d_prep", 2, "(db, sql S) -> stmt | 0");
        self.d_scalar = m.declare("d_scalar", 2, "(db, sql S) -> first integer | -1");
        self.b_text = m.declare(
            "b_text",
            3,
            "(stmt, idx, S) -> 0; binds text, NULL when S < 0",
        );
        self.c_text = m.declare("c_text", 2, "(stmt, col) -> S | -1 (NULL)");
        self.d_err = m.declare("d_err", 1, "(db) -> S; sqlite3_errmsg");
        self.e_db = m.declare(
            "e_db",
            1,
            "(db) -> 0; writes {\"err\":\"Database query error: ..\"}",
        );
        self.vcur = m.declare(
            "vcur",
            1,
            "(S | -1) -> S | -1; validate_currency (writes the error)",
        );
        self.keys = m.declare(
            "keys",
            2,
            "(stmt, base) -> 0; binds the 5 *_key values from ST",
        );
        self.bind_filter = m.declare(
            "bind_filter",
            1,
            "(stmt) -> 0; binds ?1..?8 of the leads filter",
        );
        self.tx_begin = m.declare(
            "tx_begin",
            2,
            "(db, immediate 0/1) -> rc; BEGIN [IMMEDIATE], a SAVEPOINT inside a keyed write (#168)",
        );
        self.tx_commit = m.declare(
            "tx_commit",
            1,
            "(db) -> rc; COMMIT, RELEASE of the savepoint inside a keyed write",
        );
        self.tx_rollback = m.declare(
            "tx_rollback",
            1,
            "(db) -> rc; ROLLBACK, ROLLBACK TO + RELEASE inside a keyed write",
        );
    }

    /// Runs `body` with `JOUT` leased; the FFI call must be made inside.
    fn leased<T>(f: &mut Fb<'_>, body: impl FnOnce(&mut Fb<'_>) -> R<T>) -> R<T> {
        f.lease(JOUT);
        let r = body(f)?;
        f.end_lease(JOUT);
        Ok(r)
    }

    #[allow(clippy::too_many_lines)]
    fn define_lib(&self, m: &mut Module) -> R<()> {
        let d = *self;
        let rt = d.rt;

        // ---- lowercase -----------------------------------------------------------------
        m.define(d.lcp, |f| {
            let cp = arg(f, 0);
            // ASCII.
            let up = f.in_range(cp, 0x41, 0x5a);
            f.if_(up, |f| {
                let r = f.addk(cp, 32);
                f.ret(r);
                Ok(())
            })?;
            let ascii = f.ltk(cp, 0xc0);
            f.ret_v_if(ascii, cp)?;
            // Every BMP scalar at or above U+00C0 whose lower-case form is one scalar, as runs
            // generated from `char::to_lowercase` (see `lower_runs`).
            for (lo, hi, dl, stride) in lower_runs() {
                let in_r = f.in_range(cp, lo, hi);
                let hit = if stride == 2 {
                    let rel = f.addk(cp, -lo);
                    let bit = f.andk(rel, 1);
                    let even = f.eqk(bit, 0);
                    f.mand(in_r, even)
                } else {
                    in_r
                };
                f.if_(hit, |f| {
                    let r = f.addk(cp, dl);
                    f.ret(r);
                    Ok(())
                })?;
            }
            Ok(cp)
        })?;

        m.define(d.put_cp, |f| {
            let cp = arg(f, 0);
            let one = f.ltk(cp, 0x80);
            f.if_(one, |f| {
                f.call(rt.sb_b, &[cp])?;
                f.retk(0);
                Ok(())
            })?;
            let two = f.ltk(cp, 0x800);
            f.if_(two, |f| {
                let h = f.shrk(cp, 6);
                let b0 = f.addk(h, 0xc0);
                f.call(rt.sb_b, &[b0])?;
                let l = f.andk(cp, 0x3f);
                let b1 = f.addk(l, 0x80);
                f.call(rt.sb_b, &[b1])?;
                f.retk(0);
                Ok(())
            })?;
            let h = f.shrk(cp, 12);
            let b0 = f.addk(h, 0xe0);
            f.call(rt.sb_b, &[b0])?;
            let m1 = f.shrk(cp, 6);
            let m1 = f.andk(m1, 0x3f);
            let b1 = f.addk(m1, 0x80);
            f.call(rt.sb_b, &[b1])?;
            let l = f.andk(cp, 0x3f);
            let b2 = f.addk(l, 0x80);
            f.call(rt.sb_b, &[b2])?;
            Ok(f.c(0))
        })?;

        m.define(d.fcp, |f| {
            let cp = arg(f, 0);
            for (lo, hi, base) in fold_runs() {
                let hit = f.in_range(cp, lo, hi);
                f.if_(hit, |f| {
                    f.retk(base);
                    Ok(())
                })?;
            }
            Ok(cp)
        })?;

        m.define(d.put_fcp, |f| {
            let cp = arg(f, 0);
            let l = f.call(d.lcp, &[cp])?;
            let mark = f.in_range(l, 0x300, 0x36f);
            f.ret_if(mark, 0)?;
            let r = f.call(d.fcp, &[l])?;
            f.call(d.put_cp, &[r])?;
            Ok(f.c(0))
        })?;

        for (lower_id, fold) in [(d.ulow, false), (d.ufold, true)] {
            m.define(lower_id, |f| {
                let s = arg(f, 0);
                let neg = f.ltk(s, 0);
                f.ret_if(neg, -1)?;
                let off = soff(f, s);
                let len = slen(f, s);
                let st = sb_open(f)?;
                let i = f.vark(0)?;
                f.loop_(crate::ir::LOOP_MAX, |f, lp| {
                    let iv = f.get(i);
                    let done = f.ge(iv, len);
                    f.break_if(lp, done)?;
                    let p = f.add(off, iv);
                    let b0 = f.ld8(JOUT, p);
                    // Remaining bytes after this one.
                    let rest = f.sub(len, iv);
                    // One byte.
                    let one = f.ltk(b0, 0x80);
                    f.if_(one, |f| {
                        let l = f.call(d.lcp, &[b0])?;
                        f.call(rt.sb_b, &[l])?;
                        f.inc(i, 1);
                        f.continue_(lp)
                    })?;
                    // Two bytes.
                    let is2 = f.in_range(b0, 0xc2, 0xdf);
                    let have2 = f.gek(rest, 2);
                    let two = f.mand(is2, have2);
                    f.if_(two, |f| {
                        let p1 = f.addk(p, 1);
                        let b1 = f.ld8(JOUT, p1);
                        let h = f.andk(b0, 0x1f);
                        let h = f.shlk(h, 6);
                        let l = f.andk(b1, 0x3f);
                        let cp = f.or(h, l);
                        // U+0130 lowercases to "i" + U+0307 (the only multi-scalar BMP case).
                        let dot = f.eqk(cp, 0x130);
                        f.if_else(
                            dot,
                            |f| {
                                let c = f.c(i64::from(b'i'));
                                f.call(rt.sb_b, &[c])?;
                                // The fold drops the dot: `İ` is plain `i`.
                                if !fold {
                                    let c = f.c(0x307);
                                    f.call(d.put_cp, &[c])?;
                                }
                                Ok(())
                            },
                            |f| {
                                if fold {
                                    f.call(d.put_fcp, &[cp])?;
                                } else {
                                    let r = f.call(d.lcp, &[cp])?;
                                    f.call(d.put_cp, &[r])?;
                                }
                                Ok(())
                            },
                        )?;
                        f.inc(i, 2);
                        f.continue_(lp)
                    })?;
                    // Three bytes.
                    let is3 = f.in_range(b0, 0xe0, 0xef);
                    let have3 = f.gek(rest, 3);
                    let three = f.mand(is3, have3);
                    f.if_(three, |f| {
                        let p1 = f.addk(p, 1);
                        let b1 = f.ld8(JOUT, p1);
                        let p2 = f.addk(p, 2);
                        let b2 = f.ld8(JOUT, p2);
                        let h = f.andk(b0, 0x0f);
                        let h = f.shlk(h, 12);
                        let m1 = f.andk(b1, 0x3f);
                        let m1 = f.shlk(m1, 6);
                        let l = f.andk(b2, 0x3f);
                        let hm = f.or(h, m1);
                        let cp = f.or(hm, l);
                        if fold {
                            f.call(d.put_fcp, &[cp])?;
                        } else {
                            let r = f.call(d.lcp, &[cp])?;
                            f.call(d.put_cp, &[r])?;
                        }
                        f.inc(i, 3);
                        f.continue_(lp)
                    })?;
                    // Anything else (or a truncated sequence): copy the byte.
                    f.call(rt.sb_b, &[b0])?;
                    f.inc(i, 1);
                    Ok(())
                })?;
                Ok(sb_close(f, st))
            })?;
        }

        // ---- C <-> json.out copies ----------------------------------------------------
        m.define(d.copy_c, |f| {
            let ptr = arg(f, 0);
            let len = arg(f, 1);
            let null = f.eqk(ptr, 0);
            f.ret_if(null, -1)?;
            let off = f.call(rt.bump, &[len])?;
            // `bump` refused (sticky -104, `off` = 0) and `len` is larger than the region: there
            // is nowhere to copy to, so answer an empty string; the sticky error ends the request.
            let end = f.add(off, len);
            let have = f.rlen(JOUT);
            let past = f.gt(end, have);
            f.if_(past, |f| {
                let z = f.c(0);
                let s = spack(f, off, z);
                f.ret(s);
                Ok(())
            })?;
            let empty = f.eqk(len, 0);
            f.if_(empty, |f| {
                let s = spack(f, off, len);
                f.ret(s);
                Ok(())
            })?;
            // A `Mut` window is the mutation itself: it must not sit inside a lease.
            let dst = f.ffi_buf(JOUT, Ptr::Mut, off, len);
            f.ffi_call(d.f_memcpy, &[dst, ptr, len])?;
            Ok(spack(f, off, len))
        })?;

        m.define(d.d_err, |f| {
            let db = arg(f, 0);
            let p = f.ffi_call(d.f_errmsg, &[db])?;
            let n = f.ffi_call(d.f_strlen, &[p])?;
            f.call(d.copy_c, &[p, n])
        })?;

        m.define(d.e_db, |f| {
            let db = arg(f, 0);
            let msg = f.call(d.d_err, &[db])?;
            let st = sb_open(f)?;
            sb_lit(f, &rt, "Database query error: ")?;
            let none = f.ltk(msg, 0);
            f.if_(none, |f| {
                sb_lit(f, &rt, "unknown error")?;
                Ok(())
            })?;
            let has = f.gek(msg, 0);
            f.if_(has, |f| {
                sb_s(f, &rt, msg)?;
                Ok(())
            })?;
            let s = sb_close(f, st);
            lit(f, &rt, "{\"err\":")?;
            ojs(f, &rt, s)?;
            lit(f, &rt, "}")?;
            Ok(f.c(0))
        })?;

        // ---- connection ------------------------------------------------------------------
        m.define(d.d_open, |f| {
            let path = arg(f, 0);
            let flags = arg(f, 1);
            let st = sb_open(f)?;
            sb_s(f, &rt, path)?;
            let z = f.c(0);
            f.call(rt.sb_b, &[z])?;
            let p = sb_close(f, st);
            let po = soff(f, p);
            let pl = slen(f, p);
            f.st64k(ST, W_FFI_OUT, z);
            let rc = Self::leased(f, |f| {
                let pb = f.ffi_buf(JOUT, Ptr::Nul, po, pl);
                let o = f.c(W_FFI_OUT);
                let one = f.c(1);
                let out = f.ffi_buf(ST, Ptr::Mut, o, one);
                let vfs = f.ffi_null(JOUT, Ptr::Ro);
                f.ffi_call(d.f_open, &[pb, out, flags, vfs])
            })?;
            f.st64k(ST, W_RC, rc);
            Ok(f.ld64k(ST, W_FFI_OUT))
        })?;

        // `ptr_nul` below: only internal literal SQL reaches d_exec, never request text (a NUL
        // byte would trap the whole process, exit 71). Request strings go through `ptr_ro`.
        m.define(d.d_exec, |f| {
            let db = arg(f, 0);
            let sql = arg(f, 1);
            let st = sb_open(f)?;
            sb_s(f, &rt, sql)?;
            let z = f.c(0);
            f.call(rt.sb_b, &[z])?;
            let p = sb_close(f, st);
            let po = soff(f, p);
            let pl = slen(f, p);
            Self::leased(f, |f| {
                let pb = f.ffi_buf(JOUT, Ptr::Nul, po, pl);
                let z0 = f.c(0);
                f.ffi_call(d.f_exec, &[db, pb, z0, z0, z0])
            })
        })?;

        m.define(d.d_prep, |f| {
            let db = arg(f, 0);
            let sql = arg(f, 1);
            let so = soff(f, sql);
            let sl = slen(f, sql);
            let z = f.c(0);
            f.st64k(ST, W_FFI_OUT, z);
            let rc = Self::leased(f, |f| {
                let sp = f.ffi_buf(JOUT, Ptr::Ro, so, sl);
                let o = f.c(W_FFI_OUT);
                let one = f.c(1);
                let out = f.ffi_buf(ST, Ptr::Mut, o, one);
                let tail = f.ffi_null(JOUT, Ptr::Ro);
                f.ffi_call(d.f_prep, &[db, sp, sl, out, tail])
            })?;
            f.st64k(ST, W_RC, rc);
            Ok(f.ld64k(ST, W_FFI_OUT))
        })?;

        // ---- transactions (#168) ----------------------------------------------------------
        // A keyed write (`define_keyed`) runs the operation inside its own `BEGIN IMMEDIATE`,
        // so the key row commits with the operation's rows. There the operation's own
        // transaction becomes the savepoint `rs_op`; without a key it is a real transaction.
        m.define(d.tx_begin, |f| {
            let db = arg(f, 0);
            let imm = arg(f, 1);
            let keyed = f.ld64k(ST, W_TX_KEYED);
            let nested = f.nek(keyed, 0);
            f.if_(nested, |f| {
                let s = sql_s(f, &rt, "SAVEPOINT rs_op")?;
                let rc = f.call(d.d_exec, &[db, s])?;
                f.ret(rc);
                Ok(())
            })?;
            let immediate = f.nek(imm, 0);
            f.if_(immediate, |f| {
                let s = sql_s(f, &rt, "BEGIN IMMEDIATE")?;
                let rc = f.call(d.d_exec, &[db, s])?;
                f.ret(rc);
                Ok(())
            })?;
            let s = sql_s(f, &rt, "BEGIN")?;
            f.call(d.d_exec, &[db, s])
        })?;

        m.define(d.tx_commit, |f| {
            let db = arg(f, 0);
            let keyed = f.ld64k(ST, W_TX_KEYED);
            let nested = f.nek(keyed, 0);
            f.if_(nested, |f| {
                let s = sql_s(f, &rt, "RELEASE rs_op")?;
                let rc = f.call(d.d_exec, &[db, s])?;
                f.ret(rc);
                Ok(())
            })?;
            let s = sql_s(f, &rt, "COMMIT")?;
            f.call(d.d_exec, &[db, s])
        })?;

        m.define(d.tx_rollback, |f| {
            let db = arg(f, 0);
            let keyed = f.ld64k(ST, W_TX_KEYED);
            let nested = f.nek(keyed, 0);
            f.if_(nested, |f| {
                let s = sql_s(f, &rt, "ROLLBACK TO rs_op;RELEASE rs_op")?;
                let rc = f.call(d.d_exec, &[db, s])?;
                f.ret(rc);
                Ok(())
            })?;
            let s = sql_s(f, &rt, "ROLLBACK")?;
            f.call(d.d_exec, &[db, s])
        })?;

        m.define(d.d_scalar, |f| {
            let db = arg(f, 0);
            let sql = arg(f, 1);
            let stmt = f.call(d.d_prep, &[db, sql])?;
            let z_ = f.eqk(stmt, 0);
            f.ret_if(z_, -1)?;
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let v = f.vark(-1)?;
            let row = f.eqk(rc, SQLITE_ROW);
            f.if_(row, |f| {
                let z = f.c(0);
                let x = f.ffi_call(d.f_cint, &[stmt, z])?;
                f.set(v, x);
                Ok(())
            })?;
            f.ffi_call(d.f_fin, &[stmt])?;
            Ok(f.get(v))
        })?;

        m.define(d.b_text, |f| {
            let stmt = arg(f, 0);
            let idx = arg(f, 1);
            let s = arg(f, 2);
            let none = f.ltk(s, 0);
            f.if_else(
                none,
                |f| {
                    f.ffi_call(d.f_bnull, &[stmt, idx])?;
                    Ok(())
                },
                |f| {
                    let so = soff(f, s);
                    let sl = slen(f, s);
                    Self::leased(f, |f| {
                        let b = f.ffi_buf(JOUT, Ptr::Ro, so, sl);
                        let t = f.c(-1);
                        f.ffi_call(d.f_btext, &[stmt, idx, b, sl, t])?;
                        Ok(())
                    })
                },
            )?;
            Ok(f.c(0))
        })?;

        m.define(d.c_text, |f| {
            let stmt = arg(f, 0);
            let col = arg(f, 1);
            let t = f.ffi_call(d.f_ctype, &[stmt, col])?;
            let z_ = f.eqk(t, 5);
            f.ret_if(z_, -1)?;
            let p = f.ffi_call(d.f_ctext, &[stmt, col])?;
            let n = f.ffi_call(d.f_cbytes, &[stmt, col])?;
            f.call(d.copy_c, &[p, n])
        })?;

        // ---- domain helpers ------------------------------------------------------------
        m.define(d.vcur, |f| {
            let s = arg(f, 0);
            let none = f.ltk(s, 0);
            f.if_(none, |f| {
                let v = s_lit(f, &rt, "VND")?;
                f.ret(v);
                Ok(())
            })?;
            let t = f.call(rt.trim, &[s])?;
            let n = slen(f, t);
            let empty = f.eqk(n, 0);
            let vnd = s_lit(f, &rt, "VND")?;
            let is_vnd = f.call(rt.eq_ci, &[t, vnd])?;
            let is_vnd = f.truthy(is_vnd);
            let to_vnd = f.mor(empty, is_vnd);
            f.if_(to_vnd, |f| {
                f.ret(vnd);
                Ok(())
            })?;
            let usd = s_lit(f, &rt, "USD")?;
            let is_usd = f.call(rt.eq_ci, &[t, usd])?;
            let is_usd = f.truthy(is_usd);
            f.if_(is_usd, |f| {
                f.ret(usd);
                Ok(())
            })?;
            let st = sb_open(f)?;
            sb_lit(f, &rt, "Invalid currency '")?;
            sb_s(f, &rt, t)?;
            sb_lit(
                f,
                &rt,
                "': RustSale CRM currently only supports 'VND' and 'USD'",
            )?;
            let msg = sb_close(f, st);
            lit(f, &rt, "{\"err\":")?;
            ojs(f, &rt, msg)?;
            lit(f, &rt, "}")?;
            Ok(f.c(-1))
        })?;

        m.define(d.keys, |f| {
            let stmt = arg(f, 0);
            let base_idx = arg(f, 1);
            let name = f.ld64k(ST, W_K_NAME);
            let company = f.ld64k(ST, W_K_COMPANY);
            let status = f.ld64k(ST, W_K_STATUS);
            let email = f.ld64k(ST, W_K_EMAIL);
            let phone = f.ld64k(ST, W_K_PHONE);
            let owner = f.ld64k(ST, W_K_OWNER);
            let n = f.call(d.ulow, &[name])?;
            let c = f.call(d.ulow, &[company])?;
            let s = f.call(d.ulow, &[status])?;
            let o = f.call(d.ulow, &[owner])?;
            // The search key is folded (no accents): `nguyen` finds `Nguyễn`. Sort keys stay plain lower case.
            let fname = f.call(d.ufold, &[name])?;
            let fcompany = f.call(d.ufold, &[company])?;
            let femail = f.call(d.ufold, &[email])?;
            let fphone = f.call(d.ufold, &[phone])?;
            let fowner = f.call(d.ufold, &[owner])?;
            f.call(d.b_text, &[stmt, base_idx, n])?;
            let i1 = f.addk(base_idx, 1);
            f.call(d.b_text, &[stmt, i1, c])?;
            let i2 = f.addk(base_idx, 2);
            f.call(d.b_text, &[stmt, i2, s])?;
            let i3 = f.addk(base_idx, 3);
            f.call(d.b_text, &[stmt, i3, o])?;
            // search_key = name US company US email US phone US owner (US = 0x1f).
            let st = sb_open(f)?;
            for (k, part) in [fname, fcompany, femail, fphone, fowner]
                .into_iter()
                .enumerate()
            {
                if k > 0 {
                    let us = f.c(0x1f);
                    f.call(rt.sb_b, &[us])?;
                }
                let has = f.gek(part, 0);
                f.if_(has, |f| {
                    sb_s(f, &rt, part)?;
                    Ok(())
                })?;
            }
            let sk = sb_close(f, st);
            let i4 = f.addk(base_idx, 4);
            f.call(d.b_text, &[stmt, i4, sk])?;
            Ok(f.c(0))
        })?;

        m.define(d.bind_filter, |f| {
            let stmt = arg(f, 0);
            for (i, w) in [
                (1, W_F_SEARCH),
                (2, W_F_STATUS),
                (4, W_F_OWNER),
                (5, W_F_MIN),
                (6, W_F_MAX),
                (7, W_F_ZALO),
            ] {
                let s = f.ld64k(ST, w);
                let idx = f.c(i);
                f.call(d.b_text, &[stmt, idx, s])?;
            }
            // ?3 category id and ?8 zalo_reached are integers (NULL when absent).
            for (i, w, is_node) in [(3, W_F_CAT, true), (8, W_F_REACHED, false)] {
                let v = f.ld64k(ST, w);
                let idx = f.c(i);
                let some = f.gek(v, 0);
                f.if_else(
                    some,
                    |f| {
                        let x = if is_node {
                            f.call(rt.j.read_i64, &[v])?
                        } else {
                            v
                        };
                        f.ffi_call(d.f_bint, &[stmt, idx, x])?;
                        Ok(())
                    },
                    |f| {
                        f.ffi_call(d.f_bnull, &[stmt, idx])?;
                        Ok(())
                    },
                )?;
            }
            Ok(f.c(0))
        })?;
        if d.confine {
            d.define_path_check(m)?;
        }
        if d.handles {
            d.define_handles(m)?;
        }
        Ok(())
    }

    /// `p_check`; see [`Db::with_path_confinement`].
    #[allow(clippy::too_many_lines)]
    fn define_path_check(&self, m: &mut Module) -> R<()> {
        let d = *self;
        let is_sep = |f: &mut Fb<'_>, b: V| -> M {
            let a = f.eqk(b, i64::from(b'/'));
            let w = f.eqk(b, i64::from(b'\\'));
            f.mor(a, w)
        };

        // p_check(S): 0 ok, 1 NUL byte, 2 not confined to the data dir.
        m.define(d.p_check, |f| {
            let s = arg(f, 0);
            let off = soff(f, s);
            let len = slen(f, s);
            let z = f.c(0);
            // A NUL would truncate the C string (and trap ptr_nul): checked first, over all bytes.
            f.for_range(z, len, |f, i, _| {
                let iv = f.get(i);
                let a = f.add(off, iv);
                let b = f.ld8(JOUT, a);
                let nul = f.eqk(b, 0);
                f.ret_if(nul, 1)
            })?;
            let empty = f.eqk(len, 0);
            f.ret_if(empty, 2)?;
            // Absolute: leading '/' or '\\'.
            let b0 = f.ld8(JOUT, off);
            let abs = is_sep(f, b0);
            f.ret_if(abs, 2)?;
            // Drive letter or another scheme-like "x:" prefix.
            let ge2 = f.gek(len, 2);
            f.if_(ge2, |f| {
                let o1 = f.addk(off, 1);
                let b1 = f.ld8(JOUT, o1);
                let colon = f.eqk(b1, i64::from(b':'));
                f.ret_if(colon, 2)
            })?;
            // "file:" URI prefix, any case.
            let ge5 = f.gek(len, 5);
            f.if_(ge5, |f| {
                let hit = f.vark(1)?;
                for (k, ch) in (0_i64..).zip(b"file:") {
                    let o = f.addk(off, k);
                    let b = f.ld8(JOUT, o);
                    let b = if ch.is_ascii_alphabetic() {
                        f.andk(b, !0x20)
                    } else {
                        b
                    };
                    let want = i64::from(ch.to_ascii_uppercase());
                    let miss = f.nek(b, want);
                    f.if_(miss, |f| {
                        f.setk(hit, 0);
                        Ok(())
                    })?;
                }
                let h = f.get(hit);
                let uri = f.nek(h, 0);
                f.ret_if(uri, 2)
            })?;
            // A ".." segment anywhere.
            let at_start = f.vark(1)?;
            let z = f.c(0);
            f.for_range(z, len, |f, i, _| {
                let iv = f.get(i);
                let a = f.add(off, iv);
                let b = f.ld8(JOUT, a);
                let st = f.get(at_start);
                let st = f.nek(st, 0);
                let dot = f.eqk(b, i64::from(b'.'));
                let cand = f.mand(st, dot);
                f.if_(cand, |f| {
                    let i1 = f.addk(iv, 1);
                    let has1 = f.lt(i1, len);
                    f.if_(has1, |f| {
                        let a1 = f.addk(a, 1);
                        let b1 = f.ld8(JOUT, a1);
                        let dot2 = f.eqk(b1, i64::from(b'.'));
                        f.if_(dot2, |f| {
                            let i2 = f.addk(iv, 2);
                            let end = f.ge(i2, len);
                            f.ret_if(end, 2)?;
                            let a2 = f.addk(a, 2);
                            let b2 = f.ld8(JOUT, a2);
                            let sep = is_sep(f, b2);
                            f.ret_if(sep, 2)
                        })
                    })
                })?;
                f.setk(at_start, 0);
                let sep = is_sep(f, b);
                f.if_(sep, |f| {
                    f.setk(at_start, 1);
                    Ok(())
                })
            })?;
            Ok(f.c(0))
        })?;
        Ok(())
    }

    /// Handle table (`HT`); see [`Db::with_handle_table`].
    fn define_handles(&self, m: &mut Module) -> R<()> {
        let d = *self;

        // h_slot(): first free, non-retired slot, or -1.
        // A slot retires once its generation reaches `HANDLE_GEN_MASK` so it can never wrap back
        // to an earlier handle (ABA is impossible for the life of the worker process).
        m.define(d.h_slot, |f| {
            let z = f.c(0);
            let n = f.c(MAX_HANDLES);
            f.for_range(z, n, |f, i, _| {
                let iv = f.get(i);
                let pi = f.addk(iv, HT_PTR);
                let p = f.ld64(HT, pi);
                let free = f.eqk(p, 0);
                let gi = f.addk(iv, HT_GEN);
                let g = f.ld64(HT, gi);
                let live = f.ltk(g, HANDLE_GEN_MASK);
                let avail = f.mand(free, live);
                f.ret_v_if(avail, iv)
            })?;
            Ok(f.c(-1))
        })?;

        // h_put(slot, db) -> h = salt << HANDLE_SALT_SHIFT | gen << HANDLE_GEN_SHIFT | slot.
        // Caller (`db.open`) already picked `slot` via `h_slot`, which guarantees
        // `HT[HT_GEN + slot] < HANDLE_GEN_MASK`, so `g = g0 + 1` stays in `1..=HANDLE_GEN_MASK`.
        m.define(d.h_put, |f| {
            let slot = arg(f, 0);
            let db = arg(f, 1);
            let s0 = f.ld64k(HT, HT_SALT);
            let unset = f.eqk(s0, 0);
            f.if_(unset, |f| {
                // Per-process salt: an `h` from another worker or from before a restart
                // (almost surely) fails the salt check instead of naming a live slot.
                let n = f.c(8);
                let o = f.c(HT_SALT);
                let one = f.c(1);
                let buf = f.ffi_buf(HT, Ptr::Mut, o, one);
                f.ffi_call(d.f_rand, &[n, buf])?;
                let r = f.ld64k(HT, HT_SALT);
                let salt = f.andk(r, HANDLE_SALT_MASK);
                let sv = f.var(salt)?;
                let zero = f.eqk(salt, 0);
                f.if_(zero, |f| {
                    f.setk(sv, 1);
                    Ok(())
                })?;
                let sv = f.get(sv);
                f.st64k(HT, HT_SALT, sv);
                Ok(())
            })?;
            let salt = f.ld64k(HT, HT_SALT);
            let gi = f.addk(slot, HT_GEN);
            let g0 = f.ld64(HT, gi);
            let g = f.addk(g0, 1);
            f.st64(HT, gi, g);
            let pi = f.addk(slot, HT_PTR);
            f.st64(HT, pi, db);
            let hs = f.shlk(salt, HANDLE_SALT_SHIFT);
            let hg = f.shlk(g, HANDLE_GEN_SHIFT);
            let h = f.or(hs, hg);
            Ok(f.or(h, slot))
        })?;

        // h_get(h) -> sqlite3* | 0.
        m.define(d.h_get, |f| {
            let h = arg(f, 0);
            let neg = f.lek(h, 0);
            f.ret_if(neg, 0)?;
            let salt = f.ld64k(HT, HT_SALT);
            let none = f.eqk(salt, 0);
            f.ret_if(none, 0)?;
            let hs = f.shrk(h, HANDLE_SALT_SHIFT);
            let other = f.ne(hs, salt);
            f.ret_if(other, 0)?;
            let slot = f.andk(h, HANDLE_SLOT_MASK);
            let pi = f.addk(slot, HT_PTR);
            let p = f.ld64(HT, pi);
            let free = f.eqk(p, 0);
            f.ret_if(free, 0)?;
            let g = f.shrk(h, HANDLE_GEN_SHIFT);
            let g = f.andk(g, HANDLE_GEN_MASK);
            let gi = f.addk(slot, HT_GEN);
            let cur = f.ld64(HT, gi);
            let stale = f.ne(g, cur);
            f.ret_if(stale, 0)?;
            Ok(p)
        })?;
        Ok(())
    }
}

/// Stores the six text fields `keys` reads.
fn put_key_inputs(f: &mut Fb<'_>, v: [V; 6]) {
    for (w, x) in [
        W_K_NAME,
        W_K_COMPANY,
        W_K_STATUS,
        W_K_EMAIL,
        W_K_PHONE,
        W_K_OWNER,
    ]
    .into_iter()
    .zip(v)
    {
        f.st64k(ST, w, x);
    }
}

/// `{"ok":` + raw JSON text + `}`.
fn ok_raw(f: &mut Fb<'_>, rt: &Rt, raw: V) -> R<()> {
    lit(f, rt, "{\"ok\":")?;
    f.call(rt.os, &[raw])?;
    lit(f, rt, "}")
}

/// Bytes `ok_raw` adds around the JSON text: `{"ok":` and `}`.
const OK_ENVELOPE: i64 = 7;

/// Writes `{"ok":<column 0 of stmt>}` (the column is one JSON text) and finalizes `stmt`.
///
/// QA B1 of PR #247: the size is checked *before* the text is copied. A value that does not fit
/// in the rest of the caller buffer ends the operation with `-102` (reply too large), so the
/// worker answers an error instead of copying a multi-MB value into `json.out` or looping past
/// the loop bound of the output writer (a runtime trap, exit 70).
pub(crate) fn ok_col0(f: &mut Fb<'_>, d: &Db, stmt: V) -> R<()> {
    let z0 = f.c(0);
    let n = f.ffi_call(d.f_cbytes, &[stmt, z0])?;
    let pos = f.ld64k(ST, W_OUT);
    let cap = f.rlen(OUT);
    let room = f.sub(cap, pos);
    let need = f.addk(n, OK_ENVELOPE);
    let over = f.gt(need, room);
    f.if_(over, |f| {
        f.ffi_call(d.f_fin, &[stmt])?;
        sticky(f, &d.rt, ERR_OUT_TOO_SMALL)?;
        f.retk(0);
        Ok(())
    })?;
    let s = f.call(d.c_text, &[stmt, z0])?;
    f.ffi_call(d.f_fin, &[stmt])?;
    ok_raw(f, &d.rt, s)
}

/// Step result is not `SQLITE_DONE`: writes the error (before finalize) and ends the operation.
pub(crate) fn finish_write(f: &mut Fb<'_>, d: &Db, db: V, stmt: V, rc: V) -> R<()> {
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })
}

/// Prepares `sql`; on failure writes the database error and ends the operation.
pub(crate) fn prep_or_fail(f: &mut Fb<'_>, d: &Db, db: V, sql: &str) -> R<V> {
    let s = sql_s(f, &d.rt, sql)?;
    let stmt = f.call(d.d_prep, &[db, s])?;
    let bad = f.eqk(stmt, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.retk(0);
        Ok(())
    })?;
    Ok(stmt)
}

/// The `h` handed to the client for a freshly opened `db`: the raw pointer for the library,
/// a handle-table token for the worker.
fn issue_h(f: &mut Fb<'_>, d: &Db, slot: Option<V>, db: V) -> R<V> {
    match slot {
        Some(slot) => f.call(d.h_put, &[slot, db]),
        None => Ok(db),
    }
}

fn lead_not_found(f: &mut Fb<'_>, rt: &Rt, id: V) -> R<()> {
    lit(f, rt, "{\"err\":\"lead ")?;
    oi64(f, rt, id)?;
    lit(f, rt, " not found\"}")
}

#[allow(clippy::too_many_lines)]
fn define_ops(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let rt = d.rt;
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    let mut op = |m: &mut Module, name: &'static str, doc: &str| -> Fid {
        let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
        ops.push((name, fid));
        fid
    };

    // ---- db.open ----------------------------------------------------------------------------
    let o = op(m, "db.open", "{path, mode: rw|ro} -> {ok:{h}}");
    m.define(o, |f| {
        let z = f.c(0);
        let path = req_s(f, &rt, z, "path")?;
        let mode = sget(f, &rt, z, "mode")?;
        bail_on_err(f)?;
        let ro = eq_lit(f, &rt, mode, "ro")?;
        let rw = eq_lit(f, &rt, mode, "rw")?;
        let none = f.ltk(mode, 0);
        let ok = f.mor(ro, rw);
        let ok = f.mor(ok, none);
        require(f, &rt, ok)?;
        let flags = f.vark(OPEN_RW)?;
        f.if_(ro, |f| {
            f.setk(flags, OPEN_RO);
            Ok(())
        })?;
        // Worker only: confine the path, find a free handle slot, refuse symlinks.
        if d.confine {
            let pc = f.call(d.p_check, &[path])?;
            let nul = f.eqk(pc, 1);
            f.if_(nul, |f| {
                let c = f.c(ERR_INVALID_REQUEST);
                f.call(rt.err, &[c])?;
                f.retk(0);
                Ok(())
            })?;
            let outside = f.eqk(pc, 2);
            f.if_(outside, |f| {
                lit(f, &rt, &format!("{{\"err\":\"{MSG_BAD_PATH}\"}}"))?;
                f.retk(0);
                Ok(())
            })?;
        }
        let slot = if d.handles {
            let slot = f.call(d.h_slot, &[])?;
            let full = f.ltk(slot, 0);
            f.if_(full, |f| {
                lit(f, &rt, &format!("{{\"err\":\"{MSG_TOO_MANY}\"}}"))?;
                f.retk(0);
                Ok(())
            })?;
            Some(slot)
        } else {
            None
        };
        if d.confine {
            let fl = f.get(flags);
            let nofollow = f.c(OPEN_NOFOLLOW);
            let nf = f.or(fl, nofollow);
            f.set(flags, nf);
        }
        let fl = f.get(flags);
        let db = f.call(d.d_open, &[path, fl])?;
        let rc = f.ld64k(ST, W_RC);
        let failed = f.nek(rc, 0);
        f.if_(failed, |f| {
            let nodb = f.eqk(db, 0);
            f.if_else(
                nodb,
                |f| {
                    lit(
                        f,
                        &rt,
                        "{\"err\":\"Database query error: unable to open database file\"}",
                    )?;
                    Ok(())
                },
                |f| {
                    f.call(d.e_db, &[db])?;
                    f.ffi_call(d.f_close, &[db])?;
                    Ok(())
                },
            )?;
            f.retk(0);
            Ok(())
        })?;
        let t = f.c(5000);
        f.ffi_call(d.f_busy, &[db, t])?;
        f.if_(ro, |f| {
            // Read-only connection: nothing to create, migrate or back-fill.
            lit(f, &rt, "{\"ok\":{\"h\":")?;
            let h = issue_h(f, d, slot, db)?;
            oi64(f, &rt, h)?;
            lit(f, &rt, "}}")?;
            f.retk(0);
            Ok(())
        })?;
        // Failure helper: error text, rollback, close, end.
        macro_rules! bail {
            ($f:expr, $rb:expr) => {{
                $f.call(d.e_db, &[db])?;
                if $rb {
                    let r = sql_s($f, &rt, "ROLLBACK;PRAGMA foreign_keys=ON;")?;
                    $f.call(d.d_exec, &[db, r])?;
                }
                $f.ffi_call(d.f_close, &[db])?;
                $f.retk(0);
            }};
        }
        let pr = sql_s(f, &rt, PRAGMAS)?;
        let rc = f.call(d.d_exec, &[db, pr])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            bail!(f, false);
            Ok(())
        })?;
        let q = sql_s(f, &rt, SQL_HAS_LEADS)?;
        let has = f.call(d.d_scalar, &[db, q])?;
        let fresh = f.eqk(has, 0);
        f.if_(fresh, |f| {
            let s = sql_s(f, &rt, &fresh_script())?;
            let rc = f.call(d.d_exec, &[db, s])?;
            let bad = f.nek(rc, 0);
            f.if_(bad, |f| {
                bail!(f, true);
                Ok(())
            })
        })?;
        let q = sql_s(f, &rt, SQL_HAS_KEYS)?;
        let hk = f.call(d.d_scalar, &[db, q])?;
        let need = f.eqk(hk, 0);
        f.if_(need, |f| {
            let s = sql_s(f, &rt, KEYS_SCRIPT)?;
            let rc = f.call(d.d_exec, &[db, s])?;
            let bad = f.nek(rc, 0);
            f.if_(bad, |f| {
                bail!(f, true);
                Ok(())
            })
        })?;
        // Search keys hold accent-folded text since the `search_key_fold` marker; an older database has
        // plain lower-case keys, so clear them once and let the back-fill below rebuild them.
        let s = sql_s(f, &rt, SQL_ENSURE_META)?;
        let rc = f.call(d.d_exec, &[db, s])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            bail!(f, false);
            Ok(())
        })?;
        let q = sql_s(f, &rt, SQL_HAS_FOLD)?;
        let hf = f.call(d.d_scalar, &[db, q])?;
        let unfolded = f.eqk(hf, 0);
        f.if_(unfolded, |f| {
            let s = sql_s(f, &rt, FOLD_SCRIPT)?;
            let rc = f.call(d.d_exec, &[db, s])?;
            let bad = f.nek(rc, 0);
            f.if_(bad, |f| {
                bail!(f, true);
                Ok(())
            })
        })?;
        // Sort indexes (F1) and foreign-key child indexes (#261): `IF NOT EXISTS`, so also for databases
        // opened by an earlier build.
        let s = sql_s(f, &rt, &sort_indexes_script())?;
        let rc = f.call(d.d_exec, &[db, s])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            bail!(f, true);
            Ok(())
        })?;
        // Back-fill keys of rows written by something else (one row per round, by id), committed in
        // batches of `BACKFILL_BATCH`.
        let mark = f.ld64k(ST, W_BUMP);
        let sel_s = sql_s(f, &rt, SQL_BACKFILL_SEL)?;
        let sel = f.call(d.d_prep, &[db, sel_s])?;
        let upd_s = sql_s(f, &rt, SQL_BACKFILL_UPD)?;
        let upd = f.call(d.d_prep, &[db, upd_s])?;
        let ready = f.nek(sel, 0);
        let ready2 = f.nek(upd, 0);
        let ready = f.mand(ready, ready2);
        let nready = f.not(ready);
        f.if_(nready, |f| {
            bail!(f, false);
            Ok(())
        })?;
        // A failed transaction statement ends the open like a failed update: the error is kept, both
        // statements are finalized and the connection is closed, which rolls the open batch back.
        let tx = |f: &mut Fb<'_>, sql: &str| -> R<()> {
            let s = sql_s(f, &rt, sql)?;
            let rc = f.call(d.d_exec, &[db, s])?;
            let bad = f.nek(rc, 0);
            f.if_(bad, |f| {
                f.call(d.e_db, &[db])?;
                f.ffi_call(d.f_fin, &[sel])?;
                f.ffi_call(d.f_fin, &[upd])?;
                f.ffi_call(d.f_close, &[db])?;
                f.retk(0);
                Ok(())
            })
        };
        tx(f, SQL_TX_BEGIN)?;
        let in_batch = f.vark(0)?;
        let last = f.vark(0)?;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let l = f.get(last);
            let one = f.c(1);
            f.ffi_call(d.f_bint, &[sel, one, l])?;
            let rc = f.ffi_call(d.f_step, &[sel])?;
            let end = f.nek(rc, SQLITE_ROW);
            f.break_if(lp, end)?;
            let col = |f: &mut Fb<'_>, i: i64| -> R<V> {
                let c = f.c(i);
                f.call(d.c_text, &[sel, c])
            };
            let z0 = f.c(0);
            let id = f.ffi_call(d.f_cint, &[sel, z0])?;
            let name = col(f, 1)?;
            let company = col(f, 2)?;
            let status = col(f, 3)?;
            let email = col(f, 4)?;
            let phone = col(f, 5)?;
            let owner = col(f, 6)?;
            f.ffi_call(d.f_reset, &[sel])?;
            put_key_inputs(f, [name, company, status, email, phone, owner]);
            let b1 = f.c(1);
            f.call(d.keys, &[upd, b1])?;
            let six = f.c(6);
            f.ffi_call(d.f_bint, &[upd, six, id])?;
            let rc = f.ffi_call(d.f_step, &[upd])?;
            f.ffi_call(d.f_reset, &[upd])?;
            let bad = f.nek(rc, SQLITE_DONE);
            f.if_(bad, |f| {
                f.call(d.e_db, &[db])?;
                f.ffi_call(d.f_fin, &[sel])?;
                f.ffi_call(d.f_fin, &[upd])?;
                f.ffi_call(d.f_close, &[db])?;
                f.retk(0);
                Ok(())
            })?;
            f.set(last, id);
            f.st64k(ST, W_BUMP, mark);
            let n = f.get(in_batch);
            let n = f.addk(n, 1);
            f.set(in_batch, n);
            let full = f.gek(n, BACKFILL_BATCH);
            f.if_(full, |f| {
                tx(f, SQL_TX_COMMIT)?;
                tx(f, SQL_TX_BEGIN)?;
                let z = f.c(0);
                f.set(in_batch, z);
                Ok(())
            })?;
            Ok(())
        })?;
        tx(f, SQL_TX_COMMIT)?;
        f.ffi_call(d.f_fin, &[sel])?;
        f.ffi_call(d.f_fin, &[upd])?;
        lit(f, &rt, "{\"ok\":{\"h\":")?;
        let h = issue_h(f, d, slot, db)?;
        oi64(f, &rt, h)?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    // ---- db.close ---------------------------------------------------------------------------
    let o = op(m, "db.close", "{h} -> {ok:true}");
    m.define(o, |f| {
        let (db, h) = get_db_h(f, d)?;
        f.ffi_call(d.f_close, &[db])?;
        if d.handles {
            // Free the slot; its generation stays, so this `h` is stale from now on.
            let slot = f.andk(h, HANDLE_SLOT_MASK);
            let i = f.addk(slot, HT_PTR);
            let z = f.c(0);
            f.st64(HT, i, z);
        }
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- db.info ----------------------------------------------------------------------------
    let o = op(
        m,
        "db.info",
        "{h} -> {ok:{journalMode,synchronous,foreignKeys,...}}",
    );
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let stmt = prep_or_fail(f, d, db, SQL_INFO)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let bad = f.nek(rc, SQLITE_ROW);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            f.retk(0);
            Ok(())
        })?;
        ok_col0(f, d, stmt)?;
        Ok(f.c(0))
    })?;

    // ---- leads.validateCurrency -------------------------------------------------------------
    let o = op(
        m,
        "leads.validateCurrency",
        "{currency?} -> {ok:\"VND\"|\"USD\"} | {err}",
    );
    m.define(o, |f| {
        let z = f.c(0);
        let c = sget(f, &rt, z, "currency")?;
        let v = f.call(d.vcur, &[c])?;
        let bad = f.ltk(v, 0);
        f.ret_if(bad, 0)?;
        lit(f, &rt, "{\"ok\":")?;
        ojs(f, &rt, v)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    // ---- util.lower -------------------------------------------------------------------------
    let o = op(m, "util.lower", "{s} -> {ok: s.to_lowercase()}");
    m.define(o, |f| {
        let z = f.c(0);
        let s = req_s(f, &rt, z, "s")?;
        bail_on_err(f)?;
        let l = f.call(d.ulow, &[s])?;
        lit(f, &rt, "{\"ok\":")?;
        ojs(f, &rt, l)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    // ---- util.likePattern -------------------------------------------------------------------
    let o = op(
        m,
        "util.likePattern",
        "{s} -> {ok: '%' + escape(fold(trim(s))) + '%'} (paging::like_pattern; fold = lower case, no accents)",
    );
    m.define(o, |f| {
        let z = f.c(0);
        let s = req_s(f, &rt, z, "s")?;
        bail_on_err(f)?;
        let t = f.call(rt.trim, &[s])?;
        // RS-V4 #265: the core folds the text (`fold_search`, #250), so the pattern matches `unicode_fold(column)`.
        let l = f.call(d.ufold, &[t])?;
        let off = soff(f, l);
        let len = slen(f, l);
        let st = sb_open(f)?;
        sb_lit(f, &rt, "%")?;
        let i = f.vark(0)?;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let iv = f.get(i);
            let done = f.ge(iv, len);
            f.break_if(lp, done)?;
            let p = f.add(off, iv);
            let b = f.ld8(JOUT, p);
            let pct = f.eqk(b, i64::from(b'%'));
            let und = f.eqk(b, i64::from(b'_'));
            let bsl = f.eqk(b, i64::from(b'\\'));
            let a = f.mor(pct, und);
            let meta = f.mor(a, bsl);
            f.if_(meta, |f| {
                let c = f.c(i64::from(b'\\'));
                f.call(rt.sb_b, &[c])?;
                Ok(())
            })?;
            f.call(rt.sb_b, &[b])?;
            f.inc(i, 1);
            Ok(())
        })?;
        sb_lit(f, &rt, "%")?;
        let out = sb_close(f, st);
        lit(f, &rt, "{\"ok\":")?;
        ojs(f, &rt, out)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.create -----------------------------------------------------------------------
    let o = op(
        m,
        "leads.create",
        "{h,name,company,status,value,owner,email,phone,about?,address?,currency?} -> {ok:id}",
    );
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let z = f.c(0);
        let name = req_s(f, &rt, z, "name")?;
        let company = req_s(f, &rt, z, "company")?;
        let status = req_s(f, &rt, z, "status")?;
        let owner = req_s(f, &rt, z, "owner")?;
        let email = req_s(f, &rt, z, "email")?;
        let phone = req_s(f, &rt, z, "phone")?;
        let val = num_text(f, &rt, z, "value")?;
        let about = sget(f, &rt, z, "about")?;
        let address = sget(f, &rt, z, "address")?;
        let cur_in = sget(f, &rt, z, "currency")?;
        let bad_val = f.ltk(val, 0);
        f.if_(bad_val, |f| sticky(f, &rt, ERR_INVALID_REQUEST))?;
        bail_on_err(f)?;
        let cur = f.call(d.vcur, &[cur_in])?;
        let bad = f.ltk(cur, 0);
        f.ret_if(bad, 0)?;
        put_key_inputs(f, [name, company, status, email, phone, owner]);
        let stmt = prep_or_fail(f, d, db, SQL_CREATE)?;
        for (i, s) in [
            (1, name),
            (2, company),
            (3, status),
            (4, val),
            (5, owner),
            (6, email),
            (7, phone),
            (8, about),
            (9, address),
            (10, cur),
        ] {
            let idx = f.c(i);
            f.call(d.b_text, &[stmt, idx, s])?;
        }
        let b11 = f.c(11);
        f.call(d.keys, &[stmt, b11])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, d, db, stmt, rc)?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.update -----------------------------------------------------------------------
    let o = op(
        m,
        "leads.update",
        "{h,id,name,...,currency?} -> {ok:true} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let name = req_s(f, &rt, z, "name")?;
        let company = req_s(f, &rt, z, "company")?;
        let status = req_s(f, &rt, z, "status")?;
        let owner = req_s(f, &rt, z, "owner")?;
        let email = req_s(f, &rt, z, "email")?;
        let phone = req_s(f, &rt, z, "phone")?;
        let val = num_text(f, &rt, z, "value")?;
        let about = sget(f, &rt, z, "about")?;
        let address = sget(f, &rt, z, "address")?;
        let cur_in = sget(f, &rt, z, "currency")?;
        let bad_val = f.ltk(val, 0);
        f.if_(bad_val, |f| sticky(f, &rt, ERR_INVALID_REQUEST))?;
        bail_on_err(f)?;
        // A given currency is validated; an absent one keeps the stored currency (NULL bound).
        let cur = f.vark(-1)?;
        let given = f.gek(cur_in, 0);
        f.if_(given, |f| {
            let v = f.call(d.vcur, &[cur_in])?;
            let bad = f.ltk(v, 0);
            f.ret_if(bad, 0)?;
            f.set(cur, v);
            Ok(())
        })?;
        put_key_inputs(f, [name, company, status, email, phone, owner]);
        let stmt = prep_or_fail(f, d, db, SQL_UPDATE)?;
        let one = f.c(1);
        f.ffi_call(d.f_bint, &[stmt, one, id])?;
        let curv = f.get(cur);
        for (i, s) in [
            (2, name),
            (3, company),
            (4, status),
            (5, val),
            (6, owner),
            (7, email),
            (8, phone),
            (9, about),
            (10, address),
            (11, curv),
        ] {
            let idx = f.c(i);
            f.call(d.b_text, &[stmt, idx, s])?;
        }
        let b12 = f.c(12);
        f.call(d.keys, &[stmt, b12])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, d, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lead_not_found(f, &rt, id)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.updateStatus -----------------------------------------------------------------
    let o = op(
        m,
        "leads.updateStatus",
        "{h,id,status} -> {ok:true} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let status = req_s(f, &rt, z, "status")?;
        bail_on_err(f)?;
        let key = f.call(d.ulow, &[status])?;
        let stmt = prep_or_fail(f, d, db, SQL_STATUS)?;
        let (i1, i2, i3) = (f.c(1), f.c(2), f.c(3));
        f.call(d.b_text, &[stmt, i1, status])?;
        f.call(d.b_text, &[stmt, i2, key])?;
        f.ffi_call(d.f_bint, &[stmt, i3, id])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, d, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lead_not_found(f, &rt, id)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.get --------------------------------------------------------------------------
    let o = op(m, "leads.get", "{h,id} -> {ok:Lead} | {err}");
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(f, d, db, &sql_get())?;
        let one = f.c(1);
        f.ffi_call(d.f_bint, &[stmt, one, id])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let row = f.eqk(rc, SQLITE_ROW);
        f.if_(row, |f| {
            ok_col0(f, d, stmt)?;
            f.retk(0);
            Ok(())
        })?;
        let empty = f.eqk(rc, SQLITE_DONE);
        f.if_(empty, |f| {
            f.ffi_call(d.f_fin, &[stmt])?;
            lit(
                f,
                &rt,
                "{\"err\":\"Database query error: Query returned no rows\"}",
            )?;
            f.retk(0);
            Ok(())
        })?;
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        Ok(f.c(0))
    })?;

    // ---- leads.listAll ----------------------------------------------------------------------
    let o = op(m, "leads.listAll", "{h} -> {ok:[Lead]}");
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let stmt = prep_or_fail(f, d, db, &sql_list_all())?;
        let mark = f.ld64k(ST, W_BUMP);
        lit(f, &rt, "{\"ok\":[")?;
        let first = f.vark(1)?;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let end = f.nek(rc, SQLITE_ROW);
            f.if_(end, |f| {
                let bad = f.nek(rc, SQLITE_DONE);
                f.if_(bad, |f| sticky(f, &rt, ERR_DB_MIDWAY))?;
                Ok(())
            })?;
            f.break_if(lp, end)?;
            let fv = f.get(first);
            let not_first = f.eqk(fv, 0);
            f.if_(not_first, |f| {
                let c = f.c(i64::from(b','));
                f.call(rt.ob, &[c])?;
                Ok(())
            })?;
            f.setk(first, 0);
            let z0 = f.c(0);
            let s = f.call(d.c_text, &[stmt, z0])?;
            f.call(rt.os, &[s])?;
            f.st64k(ST, W_BUMP, mark);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "]}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.owners -----------------------------------------------------------------------
    let o = op(m, "leads.owners", "{h} -> {ok:[owner]}");
    m.define(o, |f| {
        let db = get_db(f, d)?;
        let stmt = prep_or_fail(f, d, db, SQL_OWNERS)?;
        let mark = f.ld64k(ST, W_BUMP);
        lit(f, &rt, "{\"ok\":[")?;
        let first = f.vark(1)?;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let end = f.nek(rc, SQLITE_ROW);
            f.if_(end, |f| {
                let bad = f.nek(rc, SQLITE_DONE);
                f.if_(bad, |f| sticky(f, &rt, ERR_DB_MIDWAY))?;
                Ok(())
            })?;
            f.break_if(lp, end)?;
            let fv = f.get(first);
            let not_first = f.eqk(fv, 0);
            f.if_(not_first, |f| {
                let c = f.c(i64::from(b','));
                f.call(rt.ob, &[c])?;
                Ok(())
            })?;
            f.setk(first, 0);
            let z0 = f.c(0);
            let s = f.call(d.c_text, &[stmt, z0])?;
            ojs(f, &rt, s)?;
            f.st64k(ST, W_BUMP, mark);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "]}")?;
        Ok(f.c(0))
    })?;

    // ---- leads.page helpers (split to stay under 64 locals per function) -------------------
    let parse_page = m.declare("parse_page", 0, "() -> 0; reads query/cursor/limit into ST");
    m.define(parse_page, |f| {
        let z = f.c(0);
        let q = key(f, &rt, z, "query")?;
        // Search: trimmed, lower case and without accents (the same fold as `search_key`); empty means no filter.
        let search = sget(f, &rt, q, "search")?;
        let sv = f.vark(-1)?;
        let has = f.gek(search, 0);
        f.if_(has, |f| {
            let t = f.call(rt.trim, &[search])?;
            let n = slen(f, t);
            let some = f.gtk(n, 0);
            f.if_(some, |f| {
                let l = f.call(d.ufold, &[t])?;
                f.set(sv, l);
                Ok(())
            })
        })?;
        let svv = f.get(sv);
        f.st64k(ST, W_F_SEARCH, svv);
        // Status: exact, empty means no filter.
        let status = sget(f, &rt, q, "status")?;
        let stv = f.vark(-1)?;
        let has = f.gek(status, 0);
        f.if_(has, |f| {
            let n = slen(f, status);
            let some = f.gtk(n, 0);
            f.if_(some, |f| {
                f.set(stv, status);
                Ok(())
            })
        })?;
        let stvv = f.get(stv);
        f.st64k(ST, W_F_STATUS, stvv);
        // Category id (node, read when binding).
        let cat = key(f, &rt, q, "categoryId")?;
        let cv = f.vark(-1)?;
        let has = f.gek(cat, 0);
        f.if_(has, |f| {
            let k = kind(f, &rt, cat)?;
            let is_num = f.eqk(k, 4);
            require(f, &rt, is_num)?;
            f.set(cv, cat);
            Ok(())
        })?;
        let cvv = f.get(cv);
        f.st64k(ST, W_F_CAT, cvv);
        // Owner: trimmed, empty means no filter.
        let owner = sget(f, &rt, q, "owner")?;
        let ov = f.vark(-1)?;
        let has = f.gek(owner, 0);
        f.if_(has, |f| {
            let t = f.call(rt.trim, &[owner])?;
            let n = slen(f, t);
            let some = f.gtk(n, 0);
            f.if_(some, |f| {
                f.set(ov, t);
                Ok(())
            })
        })?;
        let ovv = f.get(ov);
        f.st64k(ST, W_F_OWNER, ovv);
        let mn = num_text(f, &rt, q, "minValue")?;
        f.st64k(ST, W_F_MIN, mn);
        let mx = num_text(f, &rt, q, "maxValue")?;
        f.st64k(ST, W_F_MAX, mx);
        // Zalo state.
        let zalo = sget(f, &rt, q, "zalo")?;
        let has = f.gek(zalo, 0);
        f.if_(has, |f| {
            let a = eq_lit(f, &rt, zalo, "verified")?;
            let b = eq_lit(f, &rt, zalo, "noZalo")?;
            let c = eq_lit(f, &rt, zalo, "unchecked")?;
            let ab = f.mor(a, b);
            let abc = f.mor(ab, c);
            require(f, &rt, abc)
        })?;
        f.st64k(ST, W_F_ZALO, zalo);
        // zaloReached: bool -> 0 / 1.
        let zr = key(f, &rt, q, "zaloReached")?;
        let zv = f.vark(-1)?;
        let has = f.gek(zr, 0);
        f.if_(has, |f| {
            let k = kind(f, &rt, zr)?;
            let t = f.eqk(k, 3);
            let fl = f.eqk(k, 2);
            let ok = f.mor(t, fl);
            require(f, &rt, ok)?;
            let b = f.eqk(k, 3);
            let bv = crate::rt::mval(f, b)?;
            f.set(zv, bv);
            Ok(())
        })?;
        let zvv = f.get(zv);
        f.st64k(ST, W_F_REACHED, zvv);
        // Sort and direction.
        let sort_in = sget(f, &rt, q, "sort")?;
        let sort_s = f.vark(-1)?;
        let defaulted = f.ltk(sort_in, 0);
        f.if_else(
            defaulted,
            |f| {
                let id_s = s_lit(f, &rt, "id")?;
                f.set(sort_s, id_s);
                Ok(())
            },
            |f| {
                f.set(sort_s, sort_in);
                Ok(())
            },
        )?;
        let dk = key(f, &rt, q, "descending")?;
        let desc = f.vark(0)?;
        let has = f.gek(dk, 0);
        f.if_(has, |f| {
            let k = kind(f, &rt, dk)?;
            let t = f.eqk(k, 3);
            let fl = f.eqk(k, 2);
            let ok = f.mor(t, fl);
            require(f, &rt, ok)?;
            let b = f.eqk(k, 3);
            let bv = crate::rt::mval(f, b)?;
            f.set(desc, bv);
            Ok(())
        })?;
        // Cursor and limit.
        let cursor = sget(f, &rt, z, "cursor")?;
        let lim = f.vark(DEFAULT_PAGE)?;
        let ln = key(f, &rt, z, "limit")?;
        let has = f.gek(ln, 0);
        f.if_(has, |f| {
            let k = kind(f, &rt, ln)?;
            let is_num = f.eqk(k, 4);
            require(f, &rt, is_num)?;
            let v = f.call(rt.j.read_i64, &[ln])?;
            let neg = f.ltk(v, 0);
            require_not(f, &rt, neg)?;
            let zero = f.eqk(v, 0);
            let big = f.gtk(v, MAX_PAGE);
            let vv = f.var(v)?;
            f.if_(zero, |f| {
                f.setk(vv, DEFAULT_PAGE);
                Ok(())
            })?;
            f.if_(big, |f| {
                f.setk(vv, MAX_PAGE);
                Ok(())
            })?;
            let r = f.get(vv);
            f.set(lim, r);
            Ok(())
        })?;
        bail_on_err(f)?;
        let dv = f.get(desc);
        f.st64k(ST, W_P_DESC, dv);
        let lv = f.get(lim);
        f.st64k(ST, W_P_LIM, lv);
        f.st64k(ST, W_P_CURSOR, cursor);
        let sv2 = f.get(sort_s);
        f.st64k(ST, W_P_SORT, sv2);
        Ok(f.c(0))
    })?;
    let mut picks: Vec<(&'static str, bool, Fid)> = Vec::new();
    for (name, key_sql, kind_name) in SORTS {
        for dsc in [false, true] {
            let fid = m.declare(
                &format!("pick_{name}_{}", u8::from(dsc)),
                0,
                "() -> 0; ST sql/tag of one sort",
            );
            m.define(fid, |f| {
                let s = sql_s(f, &rt, &sql_page(name, key_sql, kind_name, dsc))?;
                f.st64k(ST, W_P_SQL, s);
                let t = sql_s(f, &rt, &page_tag(name, dsc))?;
                f.st64k(ST, W_P_TAG, t);
                Ok(f.c(0))
            })?;
            picks.push((name, dsc, fid));
        }
    }
    // ---- leads.page -------------------------------------------------------------------------
    let o = op(
        m,
        "leads.page",
        "{h,query?,cursor?,limit?} -> {ok:{items,total,nextCursor}} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, d)?;
        f.call(parse_page, &[])?;
        bail_on_err(f)?;
        let cursor = f.ld64k(ST, W_P_CURSOR);
        let limv = f.ld64k(ST, W_P_LIM);
        let lim = f.var(limv)?;
        let sorted = f.ld64k(ST, W_P_SORT);
        let desc = f.ld64k(ST, W_P_DESC);
        let neg1 = f.c(-1);
        f.st64k(ST, W_P_SQL, neg1);
        for (name, dsc, fid) in &picks {
            let same = eq_lit(f, &rt, sorted, name)?;
            let dir = f.eqk(desc, i64::from(*dsc));
            let hit = f.mand(same, dir);
            f.if_(hit, |f| {
                f.call(*fid, &[])?;
                Ok(())
            })?;
        }
        let sqlv = f.ld64k(ST, W_P_SQL);
        let unknown = f.ltk(sqlv, 0);
        require_not(f, &rt, unknown)?;
        let tagv = f.ld64k(ST, W_P_TAG);

        // Cursor must belong to this query.
        let has_cursor = f.gek(cursor, 0);
        f.if_(has_cursor, |f| {
            let stmt = prep_or_fail(f, d, db, SQL_CURSOR_TAG)?;
            let one = f.c(1);
            f.call(d.b_text, &[stmt, one, cursor])?;
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let row = f.eqk(rc, SQLITE_ROW);
            let ctag = f.vark(-1)?;
            let valid = f.vark(0)?;
            f.if_(row, |f| {
                let z0 = f.c(0);
                let v = f.ffi_call(d.f_cint, &[stmt, z0])?;
                f.set(valid, v);
                let c1 = f.c(1);
                let t = f.call(d.c_text, &[stmt, c1])?;
                f.set(ctag, t);
                Ok(())
            })?;
            f.ffi_call(d.f_fin, &[stmt])?;
            let ct = f.get(ctag);
            let vv = f.get(valid);
            let bad_json = f.eqk(vv, 0);
            let no_tag = f.ltk(ct, 0);
            let malformed = f.mor(bad_json, no_tag);
            f.if_(malformed, |f| {
                lit(
                    f,
                    &rt,
                    "{\"err\":\"invalid cursor: not a cursor of this core\"}",
                )?;
                f.retk(0);
                Ok(())
            })?;
            let same = f.call(rt.eq, &[ct, tagv])?;
            let same = f.truthy(same);
            let differs = f.not(same);
            f.if_(differs, |f| {
                let st = sb_open(f)?;
                sb_lit(f, &rt, "invalid cursor: made for `")?;
                sb_s(f, &rt, ct)?;
                sb_lit(f, &rt, "`, used with `")?;
                sb_s(f, &rt, tagv)?;
                sb_lit(f, &rt, "`")?;
                let msg = sb_close(f, st);
                lit(f, &rt, "{\"err\":")?;
                ojs(f, &rt, msg)?;
                lit(f, &rt, "}")?;
                f.retk(0);
                Ok(())
            })
        })?;

        // Total.
        let cs = sql_s(f, &rt, &sql_count())?;
        let cstmt = f.call(d.d_prep, &[db, cs])?;
        let bad = f.eqk(cstmt, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        f.call(d.bind_filter, &[cstmt])?;
        let rc = f.ffi_call(d.f_step, &[cstmt])?;
        let row = f.nek(rc, SQLITE_ROW);
        f.if_(row, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[cstmt])?;
            f.retk(0);
            Ok(())
        })?;
        let z0 = f.c(0);
        let total = f.ffi_call(d.f_cint, &[cstmt, z0])?;
        f.ffi_call(d.f_fin, &[cstmt])?;

        // Rows.
        let stmt = f.call(d.d_prep, &[db, sqlv])?;
        let bad = f.eqk(stmt, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        f.call(d.bind_filter, &[stmt])?;
        let nine = f.c(9);
        f.call(d.b_text, &[stmt, nine, cursor])?;
        let ten = f.c(10);
        let lv = f.get(lim);
        let lim1 = f.addk(lv, 1);
        f.ffi_call(d.f_bint, &[stmt, ten, lim1])?;
        lit(f, &rt, "{\"ok\":{\"total\":")?;
        oi64(f, &rt, total)?;
        lit(f, &rt, ",\"items\":[")?;
        let mark = f.ld64k(ST, W_BUMP);
        let count = f.vark(0)?;
        let more = f.vark(0)?;
        let last_cursor = f.vark(-1)?;
        let keep = f.ld64k(ST, W_BUMP);
        let _ = keep;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let end = f.nek(rc, SQLITE_ROW);
            f.if_(end, |f| {
                let bad = f.nek(rc, SQLITE_DONE);
                f.if_(bad, |f| sticky(f, &rt, ERR_DB_MIDWAY))?;
                Ok(())
            })?;
            f.break_if(lp, end)?;
            let c = f.get(count);
            let lv = f.get(lim);
            let extra = f.ge(c, lv);
            f.if_(extra, |f| {
                f.setk(more, 1);
                Ok(())
            })?;
            f.break_if(lp, extra)?;
            let gt0 = f.gtk(c, 0);
            f.if_(gt0, |f| {
                let comma = f.c(i64::from(b','));
                f.call(rt.ob, &[comma])?;
                Ok(())
            })?;
            let z0 = f.c(0);
            let s = f.call(d.c_text, &[stmt, z0])?;
            f.call(rt.os, &[s])?;
            // The cursor of the last row kept is the cursor of the next page; keep its text
            // (everything allocated after `mark` of the previous row is dropped).
            let c1 = f.c(1);
            f.st64k(ST, W_BUMP, mark);
            let cur = f.call(d.c_text, &[stmt, c1])?;
            f.set(last_cursor, cur);
            let next_mark = f.ld64k(ST, W_BUMP);
            let _ = next_mark;
            f.inc(count, 1);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "],\"nextCursor\":")?;
        let mv = f.get(more);
        let has_more = f.truthy(mv);
        f.if_else(
            has_more,
            |f| {
                let lc = f.get(last_cursor);
                ojs(f, &rt, lc)
            },
            |f| lit(f, &rt, "null"),
        )?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    // ---- RS-V4 #170: CRM core ops (deals, categories, activities, outreach) ----------------------
    let mut more = crm::define(m, d)?;
    ops.append(&mut more);
    // ---- RS-V4 #172: conversation links, pins, direct-chat accounts -------------------------------
    let mut conv_ops = conv::define(m, d)?;
    ops.append(&mut conv_ops);
    // ---- RS-V4 #172 PR 2: conversations.markRead, conversationActions.deleteConversation ----------
    let mut inbox_ops = inbox::define(m, d)?;
    ops.append(&mut inbox_ops);
    // ---- RS-V4 #172 batch B (PR 1): message timelines ---------------------------------------------
    let mut timeline_ops = timeline::define(m, d)?;
    ops.append(&mut timeline_ops);
    // ---- RS-V4 #173 PR 3: conversations.inboxPage (raw v3 list_inbox rows, a slice at a time) ----
    let mut inbox_page_ops = inbox_page::define(m, d)?;
    ops.append(&mut inbox_page_ops);
    // ---- RS-V4 #174 (W3-rul): conversation quick templates ---------------------------------------
    let mut quick_ops = quick::define(m, d)?;
    ops.append(&mut quick_ops);
    // ---- RS-V4 #176: templates, email templates, folders, SMTP accounts ------------------------
    let mut tpl = templates::define(m, d)?;
    ops.append(&mut tpl);
    // ---- RS-V4 #174 (W3-rul), slice 2: groupMembers, whatsappAccounts, zalo.accounts -------------
    let mut network_ops = network::define(m, d)?;
    ops.append(&mut network_ops);
    // ---- RS-V4 #261: spool sweeper (spool.pending, spool.done) ----------------------------------
    let mut spool_ops = spool::define(m, d)?;
    ops.append(&mut spool_ops);
    // ---- RS-V4 #176 slice 2: campaigns ------------------------------------------------------------
    let mut camp = campaigns::define(m, d)?;
    ops.append(&mut camp);
    let mut uni = unified::define(m, d)?;
    ops.append(&mut uni);
    // ---- RS-V4 #179 (W5-rul): settings and AI proposals ----------------------------------------
    let mut settings_ops = settings::define(m, d)?;
    ops.append(&mut settings_ops);
    let mut ai_ops = ai::define(m, d)?;
    ops.append(&mut ai_ops);
    // ---- RS-V4 #180 (W6-rul): facebook.* ---------------------------------------------------------
    let mut fb_ops = facebook::define(m, d)?;
    ops.append(&mut fb_ops);
    // ---- RS-V4 #181 (W7-rul), slice 1: scraper jobs and the administrative catalog --------------
    let mut scraper_ops = scraper::define(m, d)?;
    ops.append(&mut scraper_ops);
    // Plan names that are the same operation as an existing one.
    for (alias, target) in [
        ("leads.details", "leads.get"),
        ("leads.categories", "categories.list"),
    ] {
        let fid = ops
            .iter()
            .find(|(n, _)| *n == target)
            .map(|(_, fid)| *fid)
            .ok_or(IrError::UnknownFid(0))?;
        ops.push((alias, fid));
    }
    Ok(ops)
}

mod ai;
mod campaigns;
mod conv;
mod crm;
mod facebook;
mod idem;
mod inbox;
mod inbox_page;
mod network;
mod quick;
mod scraper;
mod scraper_data;
mod settings;
mod spool;
mod templates;
mod timeline;
mod tx;
mod unified;

pub use spool::SPOOL_BATCH;
pub use timeline::{timeline_sql, PAGE_BYTE_BUDGET};

/// Sticky `-100` (and a `0` result) when `m` holds.
fn require_not(f: &mut Fb<'_>, rt: &Rt, bad: crate::ir::M) -> R<()> {
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })
}

/// Builds the whole `db` module.
///
/// # Errors
/// Builder errors.
pub fn module() -> R<Module> {
    let mut m = Module::new();
    m.cap("FFI");
    m.reserve_proof_one();
    m.header(
        "RS-V4 #133 part A: SQLite + leads operations (cap FFI). Generated by gen-db; do not edit.",
    );
    // Declare the FFI table before any function (ids are positional).
    let j = base(&mut m);
    let rt = build(&mut m, j)?;
    let d = declare_db(&mut m, rt);
    let io = define_io(&mut m, &rt)?;
    define_db(&mut m, &d, io, true)?;
    Ok(m)
}

/// Declares the SQLite FFI table and the library functions (step 1 of 2).
pub(crate) fn declare_db(m: &mut Module, rt: Rt) -> Db {
    let mut d = Db::ffi_decls(m, rt);
    d.declare(m);
    d
}

/// Defines the library, every operation and the two entries (step 2 of 2). Returns the
/// `(db_entry, crm_entry)` ids; `export = false` keeps them internal (stdio worker).
///
/// # Errors
/// Builder errors.
pub(crate) fn define_db(m: &mut Module, d: &Db, io: Io, export: bool) -> R<(Fid, Fid)> {
    let rt = d.rt;
    d.define_lib(m)?;
    let mut ops = define_ops(m, d)?;
    ops.extend(crate::db_conv::define_conv_ops(m, d)?);
    let (db_ops, crm_ops): (Vec<_>, Vec<_>) =
        ops.into_iter().partition(|(n, _)| n.starts_with("db."));
    // #168: the writes take an optional idempotency key.
    let crm_ops = idem::wrap(m, d, crm_ops)?;
    let db = define_entry(
        m,
        &rt,
        io,
        "db_entry",
        export.then_some(SYM_DB),
        "op",
        &db_ops,
    )?;
    let crm = define_entry(
        m,
        &rt,
        io,
        "crm_entry",
        export.then_some(SYM_CRM),
        "op",
        &crm_ops,
    )?;
    Ok((db, crm))
}
