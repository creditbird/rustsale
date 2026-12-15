//! RS-V4 #173 (W2-tsx, PR 3): `conversations.inboxPage` of the `db` module against a real SQLite
//! file. The rows must be the ones v3 `ConversationRepository::list_inbox` builds from the same
//! database (compared by `key`, since the worker answers them in group order and v3 sorts them
//! by `lastMessageAt`); a slice too large for one reply is `-102`.

use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn image() -> Res<&'static Image> {
    static IMG: OnceLock<Result<Image, String>> = OnceLock::new();
    IMG.get_or_init(|| {
        db::module()
            .map_err(|e| e.to_string())
            .and_then(|m| m.render().map_err(|e| e.to_string()))
            .and_then(|t| compile_db(&t).map_err(|e| e.to_string()))
    })
    .as_ref()
    .map_err(|e| e.clone().into())
}

struct Tmp(std::path::PathBuf);
impl Tmp {
    fn new(tag: &str) -> Self {
        Self(std::env::temp_dir().join(format!("rsv4-inboxpage-{tag}-{}.db", std::process::id())))
    }
    fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        for ext in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{ext}", self.0.display()));
        }
    }
}

/// A loaded module with one open connection.
///
/// The test's `rusqlite` is a second SQLite copy (bundled) in the same process as the module's
/// `libsqlite3.so.0`. POSIX locks are per process, so two copies on one file do not see each
/// other's locks: a closing `rusqlite` connection takes itself for the last one, checkpoints and
/// deletes the `-wal` / `-shm` the module still has open, and the module's later writes go to the
/// unlinked WAL (sqlite.org/howtocorrupt.html §2.2.1; the `STALE-DIAG` line of `db_crm`). So the
/// two never have the file open at once: [`Env::sql`] and [`Env::text`] close the module's
/// connection first and open a new one afterwards.
struct Env {
    lib: Loaded,
    t: Tmp,
    h: Cell<i64>,
}

fn raw_call(lib: &Loaded, db_sym: bool, req: &Value) -> Res<Call> {
    let bytes = serde_json::to_vec(req)?;
    let mut cap = 65_536;
    loop {
        let r = if db_sym {
            lib.db(&bytes, cap)?
        } else {
            lib.crm(&bytes, cap)?
        };
        match r {
            Call::AppError(-102) if cap < 1_000_000 => cap = (cap * 4).min(1_000_000),
            other => return Ok(other),
        }
    }
}

/// `db.open` on `t`; returns the handle.
fn open(lib: &Loaded, t: &Tmp) -> Res<i64> {
    let r = raw_call(lib, true, &json!({"op":"db.open","path":t.path()}))?;
    let Call::Ok(b) = r else {
        return Err(format!("open: {r:?}").into());
    };
    let v: Value = serde_json::from_slice(&b)?;
    v.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| "open handle".into())
}

fn env(tag: &str) -> Res<Env> {
    let lib = image()?.load(&std::env::temp_dir())?;
    let t = Tmp::new(tag);
    let h = Cell::new(open(&lib, &t)?);
    Ok(Env { lib, t, h })
}

impl Env {
    /// Calls a `crm` operation (the handle is added to the request).
    fn call(&self, mut req: Value) -> Res<Value> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        match raw_call(&self.lib, false, &req)? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    /// The raw call result (status codes included).
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        raw_call(&self.lib, false, &req)
    }

    /// Runs `body` on a `rusqlite` connection while the module's connection is closed (see
    /// [`Env`]), then opens the module's connection again.
    fn outside<T>(&self, body: impl FnOnce(&rusqlite::Connection) -> Res<T>) -> Res<T> {
        let r = raw_call(&self.lib, true, &json!({"op":"db.close","h":self.h.get()}))?;
        if !matches!(r, Call::Ok(_)) {
            return Err(format!("close: {r:?}").into());
        }
        let out = {
            let c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            body(&c)
        };
        self.h.set(open(&self.lib, &self.t)?);
        out
    }

    /// Runs SQL on a second connection (rows no operation writes yet).
    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }
}

/// Leads with every v3 title rule ("Lead N" / "Hello World" names, blank names, no identity
/// name), a lead reached through two identities of one conversation (counted twice, like v3),
/// unknown identities named by the account name / a blank name / a `dName` in the raw payload,
/// and groups with more than five members (one left), a blank title and no messages.
const SEED: &str = "INSERT INTO leads (id, name, company, status, last_activity, owner, email, phone) VALUES
  (1, 'Lead 7', '', 'new', 't', '', '', ''),
  (2, 'Bến Thành', '', 'new', 't', '', '', ''),
  (3, 'Hello World', '', 'new', 't', '', '', ''),
  (4, '   ', '', 'new', 't', '', '', ''),
  (5, 'Lead 9', '', 'new', 't', '', '', '');
INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
  (1, 'zalo', 'z1', 'Zalo shop', 1, 'connected', 't', 't'),
  (2, 'whatsapp', 'w1', 'WA hỗ trợ', 1, 'connected', 't', 't'),
  (3, 'email', 'e1', NULL, 1, 'connected', 't', 't');
INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES
  (1, 1, 'zalo', 1, 'zalo', 'u1', NULL, NULL, 't', 't'),
  (2, 1, 'zalo', 1, 'zalo', 'u2', 'Ana', 'av2', 't', 't'),
  (3, 1, 'whatsapp', 2, 'wa', 'p3', 'Ana WA', 'av3', 't', 't'),
  (4, 2, 'zalo', 1, 'zalo', 'u4', 'Bến', NULL, 't', 't'),
  (5, 3, 'email', 3, 'email', 'x@y.vn', '  ', '', 't', 't'),
  (6, 4, 'zalo', 1, 'zalo', 'u6', NULL, NULL, 't', 't'),
  (7, NULL, 'zalo', 1, 'zalo', 'u7', 'Zalo shop', NULL, 't', 't'),
  (8, NULL, 'zalo', 1, 'zalo', 'u8', 'Zalo shop', 'av8', 't', 't'),
  (9, NULL, 'whatsapp', 2, 'wa', 'p9', '', NULL, 't', 't'),
  (10, NULL, 'whatsapp', 2, 'wa', 'p10', 'Chị Mai', NULL, 't', 't'),
  (11, NULL, 'zalo', 1, 'zalo', 'u11', 'Zed', NULL, 't', 't'),
  (12, NULL, 'zalo', 1, 'zalo', 'u12', NULL, NULL, 't', 't'),
  (13, NULL, 'zalo', 1, 'zalo', 'u13', 'Ánh', NULL, 't', 't'),
  (14, NULL, 'zalo', 1, 'zalo', 'u14', 'bob', NULL, 't', 't'),
  (15, NULL, 'zalo', 1, 'zalo', 'u15', 'Al', NULL, 't', 't'),
  (16, 5, 'zalo', 1, 'zalo', 'u16', 'Khoa', NULL, 't', 't');
INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, avatar_url, last_message_at, created_at, updated_at) VALUES
  (10, 1, 't10', 'direct', NULL, NULL, '2026-01-01T00:00:00.000Z', '2025-12-01', 't'),
  (11, 2, 't11', 'direct', NULL, NULL, '2026-02-01T00:00:00.000Z', '2025-12-01', 't'),
  (12, 1, 't12', 'direct', NULL, NULL, '2026-02-01T00:00:00.000Z', '2025-12-01', 't'),
  (13, 3, 't13', 'email_thread', 'Báo giá', NULL, '2026-03-01T00:00:00.000Z', '2025-12-01', 't'),
  (14, 1, 't14', 'direct', NULL, NULL, NULL, '2026-03-05', 't'),
  (15, 1, 't15', 'direct', NULL, NULL, '2026-04-01T00:00:00.000Z', '2025-12-01', 't'),
  (16, 1, 't16', 'direct', NULL, NULL, '2026-04-02T00:00:00.000Z', '2025-12-01', 't'),
  (17, 2, 't17', 'direct', NULL, NULL, '2026-04-03T00:00:00.000Z', '2025-12-01', 't'),
  (18, 2, 't18', 'direct', NULL, NULL, '2026-04-04T00:00:00.000Z', '2025-12-01', 't'),
  (19, 1, 't19', 'direct', NULL, NULL, '2026-01-15T00:00:00.000Z', '2025-12-01', 't'),
  (20, 1, 'g20', 'group', 'Nhóm VIP', 'gav', '2026-05-01T00:00:00.000Z', '2025-12-01', 't'),
  (21, 1, 'g21', 'group', '  ', NULL, NULL, '2026-05-02', 't'),
  (22, 2, 'g22', 'group', NULL, NULL, '2026-01-20T00:00:00.000Z', '2025-12-01', 't');
INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, left_at) VALUES
  (10, 1, 'member', NULL), (10, 2, 'member', NULL),
  (11, 3, 'member', NULL),
  (12, 4, 'member', NULL),
  (13, 5, 'member', NULL),
  (14, 6, 'member', NULL),
  (15, 7, 'member', NULL),
  (16, 8, 'member', NULL),
  (17, 9, 'member', NULL),
  (18, 10, 'member', NULL),
  (19, 16, 'member', NULL),
  (20, 11, 'member', NULL), (20, 12, 'member', NULL), (20, 13, 'admin', NULL), (20, 14, 'member', NULL),
  (20, 15, 'owner', NULL), (20, 2, 'member', NULL), (20, 10, 'member', NULL), (20, 4, 'member', '2026-01-01'),
  (21, 11, 'member', NULL),
  (22, 9, 'member', NULL);
INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status, raw_payload_json) VALUES
  (1, 10, 1, 'inbound', 'text', 'chào shop', NULL, '2026-01-01T00:00:01Z', 'received', NULL),
  (2, 10, 2, 'inbound', 'image', NULL, NULL, '2026-01-01T00:00:03Z', 'received', NULL),
  (3, 10, 1, 'inbound', 'text', 'cũ', NULL, '2026-01-01T00:00:00Z', 'read', NULL),
  (4, 10, NULL, 'outbound', 'text', 'dạ', NULL, '2026-01-01T00:00:02Z', 'sent', NULL),
  (5, 11, 3, 'inbound', 'text', 'WA hello', '2026-02-01T00:00:00Z', '2026-02-01T00:00:05Z', 'received', NULL),
  (6, 12, 4, 'inbound', 'text', 'Bến ơi', '2026-02-01T00:00:00Z', '2026-02-01T00:00:01Z', 'received', NULL),
  (7, 13, 5, 'inbound', 'text', 'Kính gửi', NULL, '2026-03-01T00:00:00Z', 'received', NULL),
  (8, 15, 7, 'inbound', 'text', 'hi', NULL, '2026-04-01T00:00:00Z', 'received', '{\"dName\":\"Lan Phạm\"}'),
  (9, 15, 7, 'inbound', 'text', 'hi2', NULL, '2026-04-01T00:00:01Z', 'received', '{\"dName\":\"   \"}'),
  (10, 16, 8, 'inbound', 'text', 'yo', NULL, '2026-04-02T00:00:00Z', 'received', 'not json'),
  (11, 17, 9, 'inbound', 'text', 'p9', NULL, '2026-04-03T00:00:00Z', 'received', '{\"dName\":\"Minh\"}'),
  (12, 18, 10, 'inbound', 'text', 'p10', NULL, '2026-04-04T00:00:00Z', 'read', '{\"dName\":\"Other\"}'),
  (13, 20, 11, 'inbound', 'text', 'nhóm 1', NULL, '2026-05-01T00:00:00Z', 'received', NULL),
  (14, 20, NULL, 'outbound', 'text', 'nhóm 2', NULL, '2026-05-01T00:00:01Z', 'sent', NULL),
  (15, 20, 12, 'inbound', 'text', 'nhóm 3', NULL, '2026-05-01T00:00:02Z', 'received', NULL),
  (16, 22, 9, 'inbound', 'text', 'g22', '2026-01-20T00:00:00Z', '2026-01-20T00:00:00Z', 'received', NULL);";

/// Every row of the inbox in slices of `size` (the last slice is short).
fn all_rows(e: &Env, size: i64) -> Res<Vec<Value>> {
    let mut rows = Vec::new();
    for page in 0..1000 {
        let r =
            e.call(json!({"op":"conversations.inboxPage","offset":page * size,"limit":size}))?;
        let got = r
            .get("ok")
            .and_then(Value::as_array)
            .ok_or("ok array")?
            .clone();
        let n = got.len();
        rows.extend(got);
        if i64::try_from(n)? < size {
            return Ok(rows);
        }
    }
    Err("no short slice".into())
}

fn by_key(rows: &[Value]) -> Res<BTreeMap<String, Value>> {
    let mut out = BTreeMap::new();
    for r in rows {
        let k = r
            .get("key")
            .and_then(Value::as_str)
            .ok_or("key")?
            .to_owned();
        if out.insert(k.clone(), r.clone()).is_some() {
            return Err(format!("duplicate {k}").into());
        }
    }
    Ok(out)
}

/// v3 `list_inbox` on the same file, as JSON by key.
fn v3_rows(e: &Env) -> Res<BTreeMap<String, Value>> {
    let path = e.t.path();
    let items = e.outside(|_| {
        ConversationRepository::new(path)
            .list_inbox()
            .map_err(|err| err.to_string().into())
    })?;
    let v = serde_json::to_value(items)?;
    by_key(v.as_array().ok_or("v3 array")?)
}

#[test]
fn rows_match_v3_list_inbox() -> Res<()> {
    let e = env("match")?;
    e.sql(SEED)?;
    let want = v3_rows(&e)?;
    assert_eq!(want.len(), 12, "seed rows");
    for size in [1, 3, 5, 250] {
        let rows = all_rows(&e, size)?;
        let got = by_key(&rows)?;
        for (k, w) in &want {
            assert_eq!(got.get(k), Some(w), "slice {size}: row {k}");
        }
        assert_eq!(got.len(), want.len(), "slice {size}: same keys");
        // Group order: customers, unknown identities, groups.
        let groups: Vec<u8> = rows
            .iter()
            .filter_map(|r| r.get("key").and_then(Value::as_str))
            .map(|k| match k.split(':').next() {
                Some("lead") => 0,
                Some("identity") => 1,
                _ => 2,
            })
            .collect();
        assert!(
            groups.windows(2).all(|w| w.first() <= w.get(1)),
            "slice {size}: {groups:?}"
        );
    }
    // No arguments: the default slice (250) holds the whole seed.
    let r = e.call(json!({"op":"conversations.inboxPage"}))?;
    assert_eq!(
        by_key(r.get("ok").and_then(Value::as_array).ok_or("ok")?)?,
        want
    );
    Ok(())
}

#[test]
fn empty_inbox_and_slice_arguments() -> Res<()> {
    let e = env("args")?;
    let r = e.call(json!({"op":"conversations.inboxPage"}))?;
    assert_eq!(r, json!({"ok":[]}));
    e.sql(SEED)?;
    // `limit` 0 is clamped to 1; an offset past the end is an empty slice.
    let r = e.call(json!({"op":"conversations.inboxPage","limit":0}))?;
    assert_eq!(r.get("ok").and_then(Value::as_array).map(Vec::len), Some(1));
    let r = e.call(json!({"op":"conversations.inboxPage","offset":12,"limit":5}))?;
    assert_eq!(r, json!({"ok":[]}));
    for bad in [
        json!({"op":"conversations.inboxPage","limit":-1}),
        json!({"op":"conversations.inboxPage","offset":-1}),
        json!({"op":"conversations.inboxPage","limit":"5"}),
    ] {
        assert_eq!(e.raw(bad.clone())?, Call::AppError(-100), "{bad}");
    }
    Ok(())
}

/// Four groups whose last message is 300 KB each: one slice of all four does not fit in the 1 MB
/// reply and is `-102`, not a worker trap; a slice of one does.
#[test]
fn slice_over_the_reply_cap_is_102() -> Res<()> {
    let e = env("big")?;
    let big = "x".repeat(300_000);
    e.sql(&format!(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'z1', 'Z', 1, 'connected', 't', 't');
         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES
           (1, 1, 'g1', 'group', 'G1', 't', 't'), (2, 1, 'g2', 'group', 'G2', 't', 't'), (3, 1, 'g3', 'group', 'G3', 't', 't'), (4, 1, 'g4', 'group', 'G4', 't', 't');
         INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status)
           SELECT id, 'inbound', 'text', '{big}', 't', 'received' FROM channel_conversations;"
    ))?;
    assert_eq!(
        e.raw(json!({"op":"conversations.inboxPage","limit":4}))?,
        Call::AppError(-102)
    );
    for offset in 0..4 {
        let r = e.call(json!({"op":"conversations.inboxPage","offset":offset,"limit":1}))?;
        let row = r.get("ok").and_then(|v| v.get(0)).ok_or("one row")?;
        assert_eq!(
            row.get("lastMessagePreview")
                .and_then(Value::as_str)
                .map(str::len),
            Some(300_000)
        );
    }
    Ok(())
}

/// RS-V4 #221 / #136 (B1): `direct_convs` must drive from participant/identity indexes into the
/// primary key of `channel_conversations` (`cc.id IN (...)`), never scanning `channel_conversations`
/// per row of the slice.
#[test]
fn direct_convs_plan_avoids_scanning_conversations() -> Res<()> {
    let e = env("plan")?;
    e.sql(SEED)?;
    let sql = db::inbox_page_sql();
    let plan: Vec<String> = e.outside(|c| {
        let mut stmt = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
        let rows = stmt
            .query_map([250_i64, 0_i64], |r| r.get::<_, String>(3))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })?;
    assert!(
        !plan.iter().any(|d| d.starts_with("SCAN cc ")),
        "inboxPage correlated subquery scans channel_conversations:\n{}",
        plan.join("\n")
    );
    let pk_seeks = plan
        .iter()
        .filter(|d| d.contains("SEARCH cc USING INTEGER PRIMARY KEY"))
        .count();
    assert!(
        pk_seeks >= 4,
        "expected PK seeks on cc for targets/first_at (got {pk_seeks}):\n{}",
        plan.join("\n")
    );
    Ok(())
}

/// The worker image carries both `conversations.inboxPage` and `conversations.inboxTop`.
#[test]
fn worker_image_contains_inbox_page() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rul");
    let text = std::fs::read_to_string(p)?;
    assert!(
        text.contains("op_conversations_inboxPage("),
        "worker image lacks conversations.inboxPage"
    );
    assert!(
        text.contains("op_conversations_inboxTop("),
        "worker image lacks conversations.inboxTop"
    );
    Ok(())
}

/// Default `pageInbox` order (`app/stores/inboxPage.ts`): `(lastMessageAt ?? "") DESC, key DESC`
/// by code-point (UTF-8 / Rust `str` order).
fn sort_default_inbox(rows: &mut [Value]) {
    rows.sort_by(|a, b| {
        let a_at = a.get("lastMessageAt").and_then(Value::as_str).unwrap_or("");
        let b_at = b.get("lastMessageAt").and_then(Value::as_str).unwrap_or("");
        let a_key = a.get("key").and_then(Value::as_str).unwrap_or("");
        let b_key = b.get("key").and_then(Value::as_str).unwrap_or("");
        b_at.cmp(a_at).then_with(|| b_key.cmp(a_key))
    });
}

/// RS-V4 #221 (PERF-1 B2): `conversations.inboxTop` must match a full `conversations.inboxPage`
/// read sorted in `pageInbox` default order (`(lastMessageAt ?? "") DESC, key DESC`), including:
/// - empty conversations with `last_message_at IS NULL` and `created_at` newer than real messages
///   (they rank first in group `rk` but sort LAST in `lastMessageAt ?? ""`),
/// - `cc.last_message_at` disagreeing with `messages` occurred timestamp,
/// - `lastMessageAt` ties across different `key` prefixes (`lead:`, `identity:`, `conversation:`)
///   and within the same prefix (`lead:9` > `lead:10` in code-point order).
#[test]
fn inbox_top_matches_full_inbox_page_default_order() -> Res<()> {
    let e = env("top-parity")?;
    e.sql(SEED)?;
    e.sql(
        "INSERT INTO leads (id, name, company, status, last_activity, owner, email, phone) VALUES
           (9, 'Tie Nine', '', 'new', 't', '', '', ''),
           (10, 'Tie Ten', '', 'new', 't', '', '', ''),
           (11, 'Empty Newer Lead', '', 'new', 't', '', '', ''),
           (12, 'Stale Conv At Lead', '', 'new', 't', '', '', '');
         INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES
           (20, 9, 'zalo', 1, 'zalo', 'u20', 'Tie Nine', NULL, 't', 't'),
           (21, 10, 'zalo', 1, 'zalo', 'u21', 'Tie Ten', NULL, 't', 't'),
           (22, 11, 'zalo', 1, 'zalo', 'u22', 'Empty Newer Lead', NULL, 't', 't'),
           (23, 12, 'zalo', 1, 'zalo', 'u23', 'Stale Conv At Lead', NULL, 't', 't'),
           (24, NULL, 'zalo', 1, 'zalo', 'u24', 'Tie Unknown', NULL, 't', 't'),
           (25, NULL, 'zalo', 1, 'zalo', 'u25', 'Empty Newer Unknown', NULL, 't', 't');
         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, avatar_url, last_message_at, created_at, updated_at) VALUES
           (30, 1, 't30', 'direct', NULL, NULL, '2026-06-01T00:00:00Z', '2026-01-01', 't'),
           (31, 1, 't31', 'direct', NULL, NULL, '2026-06-01T00:00:00Z', '2026-01-01', 't'),
           (32, 1, 't32', 'direct', NULL, NULL, NULL, '2026-12-31T23:59:59Z', 't'),
           (33, 1, 't33', 'direct', NULL, NULL, '2025-01-01T00:00:00Z', '2025-01-01', 't'),
           (34, 1, 't34', 'direct', NULL, NULL, '2026-06-01T00:00:00Z', '2026-01-01', 't'),
           (35, 1, 't35', 'direct', NULL, NULL, NULL, '2026-12-31T23:59:59Z', 't'),
           (36, 1, 'g36', 'group', 'Tie Group', NULL, '2026-06-01T00:00:00Z', '2026-01-01', 't'),
           (37, 1, 'g37', 'group', 'Empty Newer Group', NULL, NULL, '2026-12-31T23:59:59Z', 't');
         INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, left_at) VALUES
           (30, 20, 'member', NULL),
           (31, 21, 'member', NULL),
           (32, 22, 'member', NULL),
           (33, 23, 'member', NULL),
           (34, 24, 'member', NULL),
           (35, 25, 'member', NULL),
           (36, 20, 'member', NULL),
           (37, 20, 'member', NULL);
         INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status, raw_payload_json) VALUES
           (30, 30, 20, 'inbound', 'text', 'tie9', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'received', NULL),
           (31, 31, 21, 'inbound', 'text', 'tie10', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'received', NULL),
           (32, 33, 23, 'inbound', 'text', 'newer msg than cc.last_message_at', '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z', 'received', NULL),
           (33, 34, 24, 'inbound', 'text', 'tie unk', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'received', NULL),
           (34, 36, 20, 'inbound', 'text', 'tie grp', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 'received', NULL);",
    )?;

    let mut full = all_rows(&e, 250)?;
    sort_default_inbox(&mut full);
    let expected_total = full.len();
    assert_eq!(expected_total, 20, "12 seed + 8 tricky rows");

    // Sanity-check ordering of the tricky cases in the reference list:
    // 1) lead:12 (msg at 2026-07-01 despite cc.last_message_at=2025-01-01) is first.
    assert_eq!(
        full.first()
            .and_then(|v| v.get("key"))
            .and_then(Value::as_str),
        Some("lead:12")
    );
    // 2) Ties at 2026-06-01: lead:9 > lead:10 > identity:24 > conversation:36 (code-point DESC).
    let tie_keys: Vec<&str> = full
        .get(1..5)
        .ok_or("tie slice")?
        .iter()
        .filter_map(|v| v.get("key").and_then(Value::as_str))
        .collect();
    assert_eq!(
        tie_keys,
        vec!["lead:9", "lead:10", "identity:24", "conversation:36"]
    );
    // 3) Empty conversations with newer created_at (2026-12-31) sit at the very end (lastMessageAt=null).
    let null_keys: Vec<&str> = full
        .get(expected_total.saturating_sub(5)..)
        .ok_or("null tail")?
        .iter()
        .filter_map(|v| v.get("key").and_then(Value::as_str))
        .collect();
    assert!(
        null_keys.contains(&"lead:11")
            && null_keys.contains(&"identity:25")
            && null_keys.contains(&"conversation:37"),
        "expected empty newer convs at end, got {null_keys:?}"
    );

    let expected_total_u64 = u64::try_from(expected_total)?;
    for (req, want_n) in [
        (json!({"op":"conversations.inboxTop"}), expected_total),
        (
            json!({"op":"conversations.inboxTop","limit":0}),
            expected_total,
        ),
        (json!({"op":"conversations.inboxTop","limit":1}), 1),
        (json!({"op":"conversations.inboxTop","limit":2}), 2),
        (json!({"op":"conversations.inboxTop","limit":5}), 5),
        (
            json!({"op":"conversations.inboxTop","limit":200}),
            expected_total,
        ),
        (
            json!({"op":"conversations.inboxTop","limit":500}),
            expected_total,
        ),
    ] {
        let r = e.call(req.clone())?;
        let ok = r.get("ok").ok_or("ok object")?;
        assert_eq!(
            ok.get("total").and_then(Value::as_u64),
            Some(expected_total_u64),
            "total mismatch for {req}"
        );
        let items = ok
            .get("items")
            .and_then(Value::as_array)
            .ok_or("items array")?;
        assert_eq!(items.len(), want_n, "len mismatch for {req}");
        assert_eq!(
            Some(items.as_slice()),
            full.get(..want_n),
            "items mismatch for {req}"
        );
    }
    Ok(())
}

/// Verifies `conversations.inboxTop` clamping (absent/0 -> 50, > 200 -> 200) on > 200 rows,
/// empty inbox, invalid argument rejection (`-100`), and reply-cap `-102`.
#[test]
fn inbox_top_clamping_empty_args_and_cap() -> Res<()> {
    use std::fmt::Write as _;

    let e = env("top-args")?;
    assert_eq!(
        e.call(json!({"op":"conversations.inboxTop"}))?,
        json!({"ok":{"items":[],"total":0}})
    );
    for bad in [
        json!({"op":"conversations.inboxTop","limit":-1}),
        json!({"op":"conversations.inboxTop","limit":"5"}),
        json!({"op":"conversations.inboxTop","limit":true}),
    ] {
        assert_eq!(e.raw(bad.clone())?, Call::AppError(-100), "{bad}");
    }

    // Seed 210 groups to exercise 0/absent -> 50 and 500 -> 200 clamping.
    let mut sql = String::from(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'z1', 'Z', 1, 'connected', 't', 't');\n\
         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES\n",
    );
    for i in 1..=210 {
        let sep = if i == 210 { ";" } else { "," };
        writeln!(
            sql,
            "  ({i}, 1, 'g{i}', 'group', 'Group {i}', '2026-01-01T00:{:02}:{:02}Z', '2026-01-01', 't'){sep}",
            i / 60,
            i % 60
        )?;
    }
    e.sql(&sql)?;

    let mut full = all_rows(&e, 250)?;
    sort_default_inbox(&mut full);
    assert_eq!(full.len(), 210);

    for (req, want_n) in [
        (json!({"op":"conversations.inboxTop"}), 50),
        (json!({"op":"conversations.inboxTop","limit":null}), 50),
        (json!({"op":"conversations.inboxTop","limit":0}), 50),
        (json!({"op":"conversations.inboxTop","limit":1}), 1),
        (json!({"op":"conversations.inboxTop","limit":200}), 200),
        (json!({"op":"conversations.inboxTop","limit":500}), 200),
    ] {
        let r = e.call(req.clone())?;
        let ok = r.get("ok").ok_or("ok object")?;
        assert_eq!(ok.get("total").and_then(Value::as_u64), Some(210), "{req}");
        let items = ok
            .get("items")
            .and_then(Value::as_array)
            .ok_or("items array")?;
        assert_eq!(items.len(), want_n, "{req}");
        assert_eq!(Some(items.as_slice()), full.get(..want_n), "{req}");
    }

    // Reply-cap `-102` on oversized top page.
    let big_env = env("top-big")?;
    let big = "x".repeat(300_000);
    big_env.sql(&format!(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'z1', 'Z', 1, 'connected', 't', 't');
         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at) VALUES
           (1, 1, 'g1', 'group', 'G1', 't', 't'), (2, 1, 'g2', 'group', 'G2', 't', 't'), (3, 1, 'g3', 'group', 'G3', 't', 't'), (4, 1, 'g4', 'group', 'G4', 't', 't');
         INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status)
           SELECT id, 'inbound', 'text', '{big}', 't', 'received' FROM channel_conversations;"
    ))?;
    assert_eq!(
        big_env.raw(json!({"op":"conversations.inboxTop","limit":4}))?,
        Call::AppError(-102)
    );
    let r = big_env.call(json!({"op":"conversations.inboxTop","limit":1}))?;
    assert_eq!(r.pointer("/ok/total").and_then(Value::as_u64), Some(4));
    assert_eq!(
        r.pointer("/ok/items/0/lastMessagePreview")
            .and_then(Value::as_str)
            .map(str::len),
        Some(300_000)
    );
    Ok(())
}

/// RS-V4 #221 (PERF-1 B2): `inbox_top_sql()` must avoid scanning `channel_conversations` in
/// correlated subqueries (same B1 invariant as `inboxPage`) and use `idx_messages_conv_occurred`
/// when computing `shown_at`.
#[test]
fn inbox_top_plan_avoids_scanning_conversations() -> Res<()> {
    let e = env("top-plan")?;
    e.sql(SEED)?;
    let sql = db::inbox_top_sql();
    let plan: Vec<String> = e.outside(|c| {
        let mut stmt = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
        let rows = stmt
            .query_map([50_i64], |r| r.get::<_, String>(3))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    })?;
    assert!(
        !plan.iter().any(|d| d.starts_with("SCAN cc ")),
        "inboxTop correlated subquery scans channel_conversations:\n{}",
        plan.join("\n")
    );
    let pk_seeks = plan
        .iter()
        .filter(|d| d.contains("SEARCH cc USING INTEGER PRIMARY KEY"))
        .count();
    assert!(
        pk_seeks >= 8,
        "expected PK seeks on cc for shown_at + targets/first_at (got {pk_seeks}):\n{}",
        plan.join("\n")
    );
    assert!(
        plan.iter()
            .any(|d| d.contains("idx_messages_conv_occurred")),
        "expected covering index idx_messages_conv_occurred for shown_at:\n{}",
        plan.join("\n")
    );
    Ok(())
}
