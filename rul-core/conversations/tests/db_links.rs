//! RS-V4 #172 (W2-rul, batch A): identity / lead links, pinned messages and the direct-chat
//! accounts of the `db` module against a real SQLite file. One test per area; every operation is
//! hit, and the link writers' conversation ids are checked against the v3 rule (latest direct or
//! e-mail conversation).

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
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
        Self(std::env::temp_dir().join(format!("rsv4-conv-{tag}-{}.db", std::process::id())))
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

    /// New lead through `leads.add`; returns its id.
    fn lead(&self, name: &str, phone: &str, email: &str) -> Res<i64> {
        let r = self.call(json!({"op":"leads.add","name":name,"phone":phone,"email":email}))?;
        r.get("ok")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("leads.add: {r}").into())
    }
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

impl Env {
    /// First column of the first row of `q` as text (`""` when there is none).
    fn text(&self, q: &str) -> Res<String> {
        use rusqlite::types::Value as Sql;
        let r: Option<Sql> =
            self.outside(|c| match c.query_row(q, [], |r| r.get::<_, Sql>(0)) {
                Ok(v) => Ok(Some(v)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e.into()),
            })?;
        Ok(match r {
            Some(Sql::Integer(i)) => i.to_string(),
            Some(Sql::Real(x)) => format!("{x:?}"),
            Some(Sql::Text(t)) => t,
            _ => String::new(),
        })
    }

    /// Two accounts, two leads' worth of identities and conversations:
    /// identity 1 (Ana) is in direct conversations 10 (older) and 11 (newer) and in group 12
    /// (newest, never reported); identity 2 has no conversation; message 1 is Ana's in 11.
    fn seed(&self) -> Res<()> {
        self.sql(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
               (1,'zalo','z1','Zalo shop',1,'connected','t','t'),
               (2,'whatsapp','w1',NULL,1,'disconnected','t','t'),
               (3,'messenger','m1','Page',1,'connected','t','t'),
               (4,'zalo','z2','Off',0,'connected','t','t');
             INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES
               (1,'zalo',1,'zalo','u1','Ana','t','t'),
               (2,'zalo',1,'zalo','u2','Bo','t','t');
             INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, last_message_at, created_at, updated_at) VALUES
               (10,1,'t10','direct','2026-01-01T00:00:00.000Z','t','t'),
               (11,1,'t11','direct','2026-02-01T00:00:00.000Z','t','t'),
               (12,1,'t12','group','2026-03-01T00:00:00.000Z','t','t');
             INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (10,1),(11,1),(12,1);
             INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at) VALUES
               (1,11,1,'inbound','text','hello','t'),
               (2,10,NULL,'inbound','text','orphan','t');",
        )
    }
}

#[test]
fn links_follow_the_v3_rules() -> Res<()> {
    let e = env("links")?;
    e.seed()?;
    let a = e.lead("Ann", "0911111111", "")?;
    let b = e.lead("Ben", "0922222222", "")?;
    // Link: the newest direct conversation (group 12 does not count).
    let r = e.call(json!({"op":"conversationActions.linkIdentity","identityId":1,"leadId":a}))?;
    assert_eq!(r, json!({"ok": 11}));
    let dbg = e.text("SELECT group_concat(id || ':' || COALESCE(lead_id,'null') || ':' || link_source, ' ') FROM channel_identities")?;
    assert_eq!(
        e.text("SELECT lead_id FROM channel_identities WHERE id = 1")?,
        a.to_string(),
        "lead {a}, identities: {dbg}"
    );
    assert_eq!(
        e.text("SELECT link_source FROM channel_identities WHERE id = 1")?,
        "manual"
    );
    assert_eq!(
        e.text("SELECT link_confidence FROM channel_identities WHERE id = 1")?,
        "1.0"
    );
    let at = e.text("SELECT verified_at FROM channel_identities WHERE id = 1")?;
    assert!(at.ends_with('Z') && at.len() == 24, "{at}");
    // An identity without a conversation links and reports `0`.
    let r = e.call(json!({"op":"conversationActions.linkIdentity","identityId":2,"leadId":b}))?;
    assert_eq!(r, json!({"ok": 0}));
    // Missing rows: identity first, then lead; nothing is written.
    let r =
        e.call(json!({"op":"conversationActions.linkIdentity","identityId":99,"leadId":999}))?;
    assert_eq!(err_of(&r), "identity 99 not found", "{r}");
    let r = e.call(json!({"op":"conversationActions.linkIdentity","identityId":1,"leadId":999}))?;
    assert_eq!(err_of(&r), "lead 999 not found", "{r}");
    assert_eq!(
        e.text("SELECT lead_id FROM channel_identities WHERE id = 1")?,
        a.to_string()
    );
    // Relink moves every identity of the source lead.
    let r =
        e.call(json!({"op":"conversationActions.relinkLead","sourceLeadId":a,"targetLeadId":b}))?;
    assert_eq!(r, json!({"ok": 11}));
    assert_eq!(
        e.text("SELECT lead_id FROM channel_identities WHERE id = 1")?,
        b.to_string()
    );
    // Unlink by lead clears both identities of `b`.
    let r = e.call(json!({"op":"conversationActions.unlinkLead","leadId":b}))?;
    assert_eq!(r, json!({"ok": 11}));
    assert_eq!(
        e.text("SELECT COUNT(*) FROM channel_identities WHERE lead_id IS NOT NULL")?,
        "0"
    );
    assert_eq!(
        e.text("SELECT link_source FROM channel_identities WHERE id = 2")?,
        "unlinked"
    );
    // Unlink by identity (already unlinked: idempotent, same conversation id).
    let r = e.call(json!({"op":"conversationActions.unlinkIdentity","identityId":1}))?;
    assert_eq!(r, json!({"ok": 11}));
    assert_eq!(
        e.text("SELECT verified_at FROM channel_identities WHERE id = 1")?,
        ""
    );
    assert_eq!(
        e.text("SELECT link_confidence FROM channel_identities WHERE id = 1")?,
        "0.0"
    );
    // Unknown subjects are not errors: no conversation, nothing updated.
    let r = e.call(json!({"op":"conversationActions.unlinkLead","leadId":424242}))?;
    assert_eq!(r, json!({"ok": 0}));
    // Type errors are protocol errors.
    assert_eq!(
        e.raw(json!({"op":"conversationActions.linkIdentity","identityId":"1","leadId":a}))?,
        Call::AppError(-100)
    );
    Ok(())
}

#[test]
fn pins_pin_list_unpin() -> Res<()> {
    let e = env("pins")?;
    e.seed()?;
    let p =
        e.call(json!({"op":"conversationActions.pinMessage","conversationId":11,"messageId":1}))?;
    assert_eq!(p.pointer("/ok/conversationId"), Some(&json!(11)), "{p}");
    assert_eq!(p.pointer("/ok/messageId"), Some(&json!(1)));
    assert_eq!(p.pointer("/ok/pinnedBy"), Some(&Value::Null));
    assert_eq!(p.pointer("/ok/messageText"), Some(&json!("hello")));
    assert_eq!(p.pointer("/ok/senderName"), Some(&json!("Ana")));
    let at = p
        .pointer("/ok/pinnedAt")
        .and_then(Value::as_str)
        .ok_or("pinnedAt")?;
    assert!(at.ends_with('Z') && at.len() == 24, "{at}");
    let first = p.pointer("/ok/id").and_then(Value::as_i64).ok_or("id")?;
    // A second message, with a pinner; a message without a sender has no sender name.
    let p2 = e.call(json!({"op":"conversationActions.pinMessage","conversationId":10,"messageId":2,"pinnedBy":"Linh"}))?;
    assert_eq!(p2.pointer("/ok/pinnedBy"), Some(&json!("Linh")), "{p2}");
    assert_eq!(p2.pointer("/ok/senderName"), Some(&Value::Null));
    // Pinning again replaces the row (INSERT OR REPLACE): one pin, a new id.
    let again = e.call(json!({"op":"conversationActions.pinMessage","conversationId":11,"messageId":1,"pinnedBy":"Mai"}))?;
    let id2 = again
        .pointer("/ok/id")
        .and_then(Value::as_i64)
        .ok_or("id")?;
    assert_ne!(id2, first, "{again}");
    let l = e.call(json!({"op":"conversationActions.pinnedMessages","conversationId":11}))?;
    let arr = l.pointer("/ok").and_then(Value::as_array).ok_or("list")?;
    assert_eq!(arr.len(), 1, "{l}");
    assert_eq!(l.pointer("/ok/0/pinnedBy"), Some(&json!("Mai")));
    // Another conversation is not mixed in.
    let l10 = e.call(json!({"op":"conversationActions.pinnedMessages","conversationId":10}))?;
    assert_eq!(l10.pointer("/ok/0/messageId"), Some(&json!(2)), "{l10}");
    // Unpin, and unpinning again is not an error.
    let u =
        e.call(json!({"op":"conversationActions.unpinMessage","conversationId":11,"messageId":1}))?;
    assert_eq!(u, json!({"ok": true}));
    let u =
        e.call(json!({"op":"conversationActions.unpinMessage","conversationId":11,"messageId":1}))?;
    assert_eq!(u, json!({"ok": true}));
    let l = e.call(json!({"op":"conversationActions.pinnedMessages","conversationId":11}))?;
    assert_eq!(l, json!({"ok": []}));
    assert_eq!(
        e.raw(json!({"op":"conversationActions.pinMessage","conversationId":"x","messageId":1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"conversationActions.pinMessage","conversationId":11,"messageId":1,"pinnedBy":5}))?,
        Call::AppError(-100)
    );
    Ok(())
}

#[test]
fn direct_chat_accounts_are_enabled_zalo_and_whatsapp() -> Res<()> {
    let e = env("accounts")?;
    // Empty database.
    assert_eq!(
        e.call(json!({"op":"conversations.directChatAccounts"}))?,
        json!({"ok": []})
    );
    e.seed()?;
    let r = e.call(json!({"op":"conversations.directChatAccounts"}))?;
    assert_eq!(
        r,
        json!({"ok": [
            {"id":1,"channel":"zalo","displayName":"Zalo shop","connectionStatus":"connected"},
            {"id":2,"channel":"whatsapp","displayName":null,"connectionStatus":"disconnected"}
        ]})
    );
    Ok(())
}

/// Every batch-A op is reachable from the worker: the committed worker image carries its function.
#[test]
fn worker_image_contains_every_conv_op() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for op in [
        "conversationActions.linkIdentity",
        "conversationActions.unlinkIdentity",
        "conversationActions.unlinkLead",
        "conversationActions.relinkLead",
        "conversationActions.pinMessage",
        "conversationActions.unpinMessage",
        "conversationActions.pinnedMessages",
        "conversations.directChatAccounts",
    ] {
        let func = format!("op_{}(", op.replace('.', "_"));
        assert!(text.contains(&func), "worker image lacks {op}");
    }
    Ok(())
}

const HOLDER_DB: &str = "RSV4_LINKS_LOCK_DB";
const HOLDER_MARK: &str = "RSV4_LINKS_LOCK_MARK";

/// Child-process half of [`links_wait_for_a_writer_in_another_process`]; a no-op in a normal run.
/// Holds the write lock of the file in `RSV4_LINKS_LOCK_DB` with a real write, says so by creating
/// the file in `RSV4_LINKS_LOCK_MARK`, keeps the lock for a while, then commits.
#[test]
fn lock_holder() -> Res<()> {
    let (Ok(path), Ok(mark)) = (std::env::var(HOLDER_DB), std::env::var(HOLDER_MARK)) else {
        return Ok(());
    };
    let c = rusqlite::Connection::open(path)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch(
        "BEGIN IMMEDIATE; UPDATE channel_conversations SET updated_at = 'held' WHERE id = 10;",
    )?;
    std::fs::write(mark, b"held")?;
    std::thread::sleep(std::time::Duration::from_millis(800));
    c.execute_batch("COMMIT;")?;
    Ok(())
}

/// A link writer started while another process holds the write lock waits for it (busy timeout)
/// and succeeds. POSIX locks do not conflict inside one process, so the other writer is this test
/// binary run again as a child (only `lock_holder`). With a deferred `BEGIN` the op's read would
/// pin a snapshot older than the child's commit and the write would fail with `SQLITE_BUSY`.
#[test]
fn links_wait_for_a_writer_in_another_process() -> Res<()> {
    let e = env("lockwait")?;
    e.seed()?;
    let a = e.lead("Ann", "0911111111", "")?;
    let mark = std::env::temp_dir().join(format!("rsv4-conv-lockwait-{}.mark", std::process::id()));
    let _ = std::fs::remove_file(&mark);
    let mut child = std::process::Command::new(std::env::current_exe()?)
        .args(["lock_holder", "--exact", "--nocapture", "--test-threads=1"])
        .env(HOLDER_DB, e.t.path())
        .env(HOLDER_MARK, &mark)
        .stdout(std::process::Stdio::null())
        .spawn()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !mark.exists() {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            return Err("the lock holder never took the lock".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let started = std::time::Instant::now();
    let r = e.call(json!({"op":"conversationActions.linkIdentity","identityId":1,"leadId":a}))?;
    let waited = started.elapsed();
    let status = child.wait()?;
    let _ = std::fs::remove_file(&mark);
    assert!(status.success(), "lock holder: {status}");
    assert_eq!(r, json!({"ok": 11}));
    assert!(
        waited >= std::time::Duration::from_millis(200),
        "the op did not wait for the other writer ({waited:?})"
    );
    assert_eq!(
        e.text("SELECT lead_id FROM channel_identities WHERE id = 1")?,
        a.to_string()
    );
    assert_eq!(
        e.text("SELECT updated_at FROM channel_conversations WHERE id = 10")?,
        "held"
    );
    Ok(())
}
