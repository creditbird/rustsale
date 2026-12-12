//! RS-V4 #172 (W2-rul, PR 2): `conversations.markRead` and `conversationActions.deleteConversation`
//! of the `db` module against a real SQLite file. The expectations are the v3 repository's
//! (`mark_conversation_read_with_ids`, `delete_conversation_tx`), plus the reply the TSX host needs
//! to emit `ConversationInvalidatedEvent` and to unlink spool files.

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

    /// Identity 1 (Ana) is in direct conversations 10 and 11 and in group 12; identity 2 (Bo,
    /// unlinked) only in direct 13; identity 3 (Cy) only in direct 14. Inbound messages: 10 has two
    /// unread (one with a spool file) and one already read, 11 / 12 / 13 / 14 have one unread each;
    /// 10 also has an outbound one. Conversation 10 has a staged attachment with a thumbnail.
    fn seed(&self) -> Res<()> {
        self.sql(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
               (1,'zalo','z1','Zalo shop',1,'connected','t','t');
             INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES
               (1,'zalo',1,'zalo','u1','Ana','t','t'),
               (2,'zalo',1,'zalo','u2','Bo','t','t'),
               (3,'zalo',1,'zalo','u3','Cy','t','t');
             INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, last_message_at, created_at, updated_at) VALUES
               (10,1,'t10','direct','2026-01-01T00:00:00.000Z','t','t'),
               (11,1,'t11','direct','2026-02-01T00:00:00.000Z','t','t'),
               (12,1,'t12','group','2026-03-01T00:00:00.000Z','t','t'),
               (13,1,'t13','direct','2026-04-01T00:00:00.000Z','t','t'),
               (14,1,'t14','direct','2026-05-01T00:00:00.000Z','t','t');
             INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (10,1),(11,1),(12,1),(13,2),(14,3);
             INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, status) VALUES
               (1,10,1,'inbound','text','a','t','received'),
               (2,10,1,'inbound','image',NULL,'t','received'),
               (3,10,1,'inbound','text','old','t','read'),
               (4,10,NULL,'outbound','text','reply','t','sent'),
               (5,11,1,'inbound','text','b','t','received'),
               (6,12,1,'inbound','text','c','t','received'),
               (7,13,2,'inbound','text','d','t','received'),
               (8,14,3,'inbound','text','e','t','received');
             INSERT INTO message_attachments (message_id, attachment_type, local_path, created_at) VALUES
               (2,'image','/spool/a.bin','t'),
               (2,'file','   ','t'),
               (5,'file',NULL,'t');
             INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, thumbnail_path, expires_at, created_at) VALUES
               ('s1',10,'st1','image','image/png','s.png',1,'/spool/s.bin','/spool/t.bin','t','t');",
        )
    }
}

fn unread(e: &Env) -> Res<String> {
    e.text("SELECT COUNT(*) FROM messages WHERE direction = 'inbound' AND status != 'read'")
}

#[test]
fn mark_read_by_conversation_identity_and_lead() -> Res<()> {
    let e = env("markread")?;
    e.seed()?;
    let a = e.lead("Ann", "0911111111", "")?;
    let b = e.lead("Ben", "0922222222", "")?;
    e.sql(&format!(
        "UPDATE channel_identities SET lead_id = {a} WHERE id = 1; UPDATE channel_identities SET lead_id = {b} WHERE id = 3;"
    ))?;
    assert_eq!(unread(&e)?, "6");
    // One conversation: one unread inbound message; the second call finds nothing.
    let r = e.call(json!({"op":"conversations.markRead","conversationId":13}))?;
    assert_eq!(r, json!({"ok":{"changed":1,"conversationIds":[13]}}));
    let r = e.call(json!({"op":"conversations.markRead","conversationId":13}))?;
    assert_eq!(r, json!({"ok":{"changed":0,"conversationIds":[]}}));
    // An unknown conversation changes nothing.
    let r = e.call(json!({"op":"conversations.markRead","conversationId":999}))?;
    assert_eq!(r, json!({"ok":{"changed":0,"conversationIds":[]}}));
    // Identity: every conversation it is in, group included; outbound and read ones stay.
    let r = e.call(json!({"op":"conversations.markRead","identityId":1}))?;
    assert_eq!(r, json!({"ok":{"changed":4,"conversationIds":[10,11,12]}}));
    assert_eq!(unread(&e)?, "1");
    assert_eq!(
        e.text("SELECT status FROM messages WHERE id = 4")?,
        "sent",
        "outbound is untouched"
    );
    // Lead: through the identities linked to it.
    let r = e.call(json!({"op":"conversations.markRead","leadId":b}))?;
    assert_eq!(r, json!({"ok":{"changed":1,"conversationIds":[14]}}));
    assert_eq!(unread(&e)?, "0");
    let r = e.call(json!({"op":"conversations.markRead","leadId":a}))?;
    assert_eq!(r, json!({"ok":{"changed":0,"conversationIds":[]}}));
    // Nothing given is not an error; two targets are.
    let r = e.call(json!({"op":"conversations.markRead"}))?;
    assert_eq!(r, json!({"ok":{"changed":0,"conversationIds":[]}}));
    assert_eq!(
        e.raw(json!({"op":"conversations.markRead","leadId":a,"identityId":1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"conversations.markRead","conversationId":"10"}))?,
        Call::AppError(-100)
    );
    Ok(())
}

#[test]
fn delete_conversation_removes_rows_and_reports_spool_files() -> Res<()> {
    let e = env("delconv")?;
    e.seed()?;
    let r = e.call(json!({"op":"conversationActions.deleteConversation","conversationId":10}))?;
    assert_eq!(
        r,
        json!({"ok":{
            "conversationIds":[10],
            "paths":["/spool/a.bin","/spool/s.bin","/spool/t.bin"],
            "pathsTotal":3
        }})
    );
    for q in [
        "SELECT COUNT(*) FROM channel_conversations WHERE id = 10",
        "SELECT COUNT(*) FROM messages WHERE conversation_id = 10",
        "SELECT COUNT(*) FROM message_attachments WHERE message_id IN (1,2,3,4)",
        "SELECT COUNT(*) FROM conversation_participants WHERE conversation_id = 10",
        "SELECT COUNT(*) FROM conversation_staged_attachments WHERE conversation_id = 10",
    ] {
        assert_eq!(e.text(q)?, "0", "{q}");
    }
    // The tombstone keeps the thread from coming back; the files are queued for cleanup.
    assert_eq!(
        e.text("SELECT COUNT(*) FROM deleted_conversations WHERE external_thread_id = 't10' AND kind = 'direct'")?,
        "1"
    );
    assert_eq!(e.text("SELECT COUNT(*) FROM pending_spool_cleanups")?, "3");
    // Other conversations and the identity stay.
    assert_eq!(e.text("SELECT COUNT(*) FROM channel_conversations")?, "4");
    assert_eq!(e.text("SELECT COUNT(*) FROM channel_identities")?, "3");
    assert_eq!(e.text("SELECT COUNT(*) FROM messages")?, "4");
    // Replay (a call rejected with WORKER_EXITED may have committed): nothing left, no error.
    let r = e.call(json!({"op":"conversationActions.deleteConversation","conversationId":10}))?;
    assert_eq!(
        r,
        json!({"ok":{"conversationIds":[],"paths":[],"pathsTotal":0}})
    );
    assert_eq!(e.text("SELECT COUNT(*) FROM deleted_conversations")?, "1");
    assert_eq!(e.text("SELECT COUNT(*) FROM pending_spool_cleanups")?, "3");
    // A group is deleted by its own id (no kind filter, as in v3).
    let r = e.call(json!({"op":"conversationActions.deleteConversation","conversationId":12}))?;
    assert_eq!(r.pointer("/ok/conversationIds"), Some(&json!([12])), "{r}");
    Ok(())
}

#[test]
fn delete_by_identity_and_by_lead() -> Res<()> {
    let e = env("delident")?;
    e.seed()?;
    let b = e.lead("Ben", "0922222222", "")?;
    e.sql(&format!(
        "UPDATE channel_identities SET lead_id = {b} WHERE id = 3;"
    ))?;
    // An unlinked identity with one conversation goes with it.
    let r = e.call(json!({"op":"conversationActions.deleteConversation","identityId":2}))?;
    assert_eq!(r.pointer("/ok/conversationIds"), Some(&json!([13])), "{r}");
    assert_eq!(
        e.text("SELECT COUNT(*) FROM channel_identities WHERE id = 2")?,
        "0"
    );
    // An identity that is still in a group keeps its row: only direct / e-mail chats go.
    let r = e.call(json!({"op":"conversationActions.deleteConversation","identityId":1}))?;
    assert_eq!(
        r.pointer("/ok/conversationIds"),
        Some(&json!([10, 11])),
        "{r}"
    );
    assert_eq!(
        e.text("SELECT COUNT(*) FROM channel_identities WHERE id = 1")?,
        "1"
    );
    assert_eq!(
        e.text("SELECT COUNT(*) FROM channel_conversations WHERE id = 12")?,
        "1"
    );
    // A linked identity is never dropped, even when it has no chat left (v3 only drops unlinked).
    let r = e.call(json!({"op":"conversationActions.deleteConversation","leadId":b}))?;
    assert_eq!(r.pointer("/ok/conversationIds"), Some(&json!([14])), "{r}");
    assert_eq!(
        e.text("SELECT COUNT(*) FROM channel_identities WHERE id = 3")?,
        "1"
    );
    assert_eq!(e.text("SELECT COUNT(*) FROM channel_conversations")?, "1");
    Ok(())
}

#[test]
fn delete_needs_exactly_one_positive_target() -> Res<()> {
    let e = env("delvalid")?;
    e.seed()?;
    let msg = |n: i64| {
        format!(
            "Database query error: Wrong number of parameters passed to query. Got {n}, needed 1"
        )
    };
    let r = e.call(json!({"op":"conversationActions.deleteConversation"}))?;
    assert_eq!(err_of(&r), msg(0), "{r}");
    let r = e.call(
        json!({"op":"conversationActions.deleteConversation","conversationId":10,"leadId":1}),
    )?;
    assert_eq!(err_of(&r), msg(2), "{r}");
    let r = e.call(json!({"op":"conversationActions.deleteConversation","conversationId":0}))?;
    assert_eq!(err_of(&r), msg(0), "{r}");
    assert_eq!(
        e.raw(json!({"op":"conversationActions.deleteConversation","conversationId":"10"}))?,
        Call::AppError(-100)
    );
    assert_eq!(e.text("SELECT COUNT(*) FROM channel_conversations")?, "5");
    Ok(())
}

/// Both ops are reachable from the worker: the committed worker image carries their functions.
#[test]
fn worker_image_contains_the_inbox_ops() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for op in [
        "conversations.markRead",
        "conversationActions.deleteConversation",
    ] {
        let func = format!("op_{}(", op.replace('.', "_"));
        assert!(text.contains(&func), "worker image lacks {op}");
    }
    Ok(())
}
