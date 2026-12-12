//! RS-V4 #258 (from #254 N1): every write op of the `db` module has committed when it returns.
//!
//! The module keeps its connection open the whole time. After each write a **separate process**
//! (this test binary run again, only `probe`) opens the file with `rusqlite` and
//!
//! 1. takes `BEGIN IMMEDIATE` with a busy timeout of `0`: it fails at once if the module still
//!    holds a write transaction (an op that returned with its transaction open), then
//! 2. reads the rows the op wrote: they are visible, so they were committed.
//!
//! The reader is another process on purpose. POSIX locks belong to the process, so the bundled
//! `rusqlite` and the module's system `libsqlite3` in one process do not see each other's locks
//! (see `db_links.rs`, [`Env`] there): that mix is a test artefact, and the production app never
//! has it (`docs/v4/WORKER_PROTOCOL.md`, "One SQLite library per process"). Finally the handle is
//! closed and a fresh connection reads everything again.

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

const PROBE_DB: &str = "RSV4_PROBE_DB";
const PROBE_SQL: &str = "RSV4_PROBE_SQL";
const PROBE_OUT: &str = "RSV4_PROBE_OUT";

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
        Self(std::env::temp_dir().join(format!("rsv4-258-{tag}-{}.db", std::process::id())))
    }
    fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        for ext in ["", "-wal", "-shm", ".out"] {
            let _ = std::fs::remove_file(format!("{}{ext}", self.0.display()));
        }
    }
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

fn ok_json(r: Call, what: &str) -> Res<Value> {
    match r {
        Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
        other => Err(format!("{what}: {other:?}").into()),
    }
}

/// Child-process half: a no-op in a normal run (see the module docs).
#[test]
fn probe() -> Res<()> {
    let (Ok(path), Ok(sql), Ok(out)) = (
        std::env::var(PROBE_DB),
        std::env::var(PROBE_SQL),
        std::env::var(PROBE_OUT),
    ) else {
        return Ok(());
    };
    let c = rusqlite::Connection::open(path)?;
    c.busy_timeout(std::time::Duration::ZERO)?;
    let answer = match c.execute_batch("BEGIN IMMEDIATE") {
        Err(e) => format!("LOCKED: {e}"),
        Ok(()) => {
            let q = format!("SELECT CAST(({sql}) AS TEXT)");
            let v: String = c.query_row(&q, [], |r| r.get(0))?;
            c.execute_batch("ROLLBACK")?;
            v
        }
    };
    std::fs::write(out, answer)?;
    Ok(())
}

/// Runs the scalar query `sql` in a new process on the file at `t`; its value as text, or
/// `LOCKED: …` when the module still holds a write transaction.
fn probe_in_child(t: &Tmp, sql: &str) -> Res<String> {
    let out = format!("{}.out", t.path());
    let _ = std::fs::remove_file(&out);
    let status = Command::new(std::env::current_exe()?)
        .args(["probe", "--exact", "--nocapture", "--test-threads=1"])
        .env(PROBE_DB, t.path())
        .env(PROBE_SQL, sql)
        .env(PROBE_OUT, &out)
        .stdout(Stdio::null())
        .status()?;
    if !status.success() {
        return Err(format!("probe process failed ({status}) for {sql}").into());
    }
    Ok(std::fs::read_to_string(&out)?)
}

#[test]
fn every_write_op_has_committed_when_it_returns() -> Res<()> {
    let t = Tmp::new("visible");
    let lib = image()?.load(&std::env::temp_dir())?;
    let h = ok_json(
        raw_call(&lib, true, &json!({"op":"db.open","path":t.path()}))?,
        "db.open",
    )?
    .pointer("/ok/h")
    .and_then(Value::as_i64)
    .ok_or("open handle")?;
    let call = |mut req: Value| -> Res<Value> {
        let what = req.to_string();
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(h));
        }
        let v = ok_json(raw_call(&lib, false, &req)?, &what)?;
        if v.get("ok").is_none() {
            return Err(format!("{what}: {v}").into());
        }
        Ok(v)
    };

    // Conversation rows come from a child process too (no op writes accounts or messages yet).
    let seed = "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1,'zalo','z1','Zalo',1,'connected','t','t');
        INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (1,'zalo',1,'zalo','u1','Ana','t','t');
        INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, last_message_at, created_at, updated_at) VALUES (10,1,'t10','direct','2026-01-01T00:00:00.000Z','t','t');
        INSERT INTO conversation_participants (conversation_id, identity_id) VALUES (10,1);
        INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, status) VALUES
          (1,10,1,'inbound','text','a','t','received'), (2,10,1,'inbound','text','b','t','received');";
    seed_in_child(&t, seed)?;

    // (op, check run in another process, expected answer)
    let lead = call(json!({"op":"leads.add","name":"Ann","phone":"0911111111","email":""}))?
        .get("ok")
        .and_then(Value::as_i64)
        .ok_or("leads.add id")?;
    let steps: Vec<(Value, String, String)> = vec![
        (
            json!({"op":"leadsMore.addActivity","leadId":lead,"activityType":"note","content":"hi"}),
            format!("SELECT COUNT(*) FROM activities WHERE lead_id = {lead}"),
            "1".into(),
        ),
        (
            json!({"op":"deals.create","leadId":lead,"title":"D","stage":"New"}),
            format!("SELECT COUNT(*) FROM deals WHERE lead_id = {lead}"),
            "1".into(),
        ),
        (
            json!({"op":"conversationActions.linkIdentity","identityId":1,"leadId":lead}),
            "SELECT COALESCE(lead_id, 0) FROM channel_identities WHERE id = 1".into(),
            lead.to_string(),
        ),
        (
            json!({"op":"conversationActions.pinMessage","conversationId":10,"messageId":1}),
            "SELECT COUNT(*) FROM conversation_pinned_messages WHERE conversation_id = 10".into(),
            "1".into(),
        ),
        (
            json!({"op":"conversations.markRead","conversationId":10}),
            "SELECT COUNT(*) FROM messages WHERE conversation_id = 10 AND status = 'read'".into(),
            "2".into(),
        ),
        (
            json!({"op":"conversationActions.deleteConversation","conversationId":10}),
            "SELECT COUNT(*) FROM channel_conversations WHERE id = 10".into(),
            "0".into(),
        ),
        (
            json!({"op":"leadsMore.delete","id":lead}),
            format!("SELECT COUNT(*) FROM leads WHERE id = {lead}"),
            "0".into(),
        ),
    ];
    assert_eq!(
        probe_in_child(&t, &format!("SELECT COUNT(*) FROM leads WHERE id = {lead}"))?,
        "1",
        "leads.add"
    );
    for (req, check, want) in &steps {
        call(req.clone())?;
        let got = probe_in_child(&t, check)?;
        assert_eq!(&got, want, "after {req}: {check}");
    }

    // A fresh connection after the handle is closed sees the same final state.
    ok_json(
        raw_call(&lib, true, &json!({"op":"db.close","h":h}))?,
        "db.close",
    )?;
    let after = probe_in_child(
        &t,
        &format!(
            "SELECT (SELECT COUNT(*) FROM leads WHERE id = {lead}) || ',' || (SELECT COUNT(*) FROM channel_conversations) || ',' || (SELECT COUNT(*) FROM channel_identities WHERE id = 1)"
        ),
    )?;
    assert_eq!(after, "0,0,1");
    Ok(())
}

/// Runs a seed script in another process (`seeder`).
fn seed_in_child(t: &Tmp, script: &str) -> Res<()> {
    let out = format!("{}.out", t.path());
    let _ = std::fs::remove_file(&out);
    let status = Command::new(std::env::current_exe()?)
        .args(["seeder", "--exact", "--nocapture", "--test-threads=1"])
        .env(PROBE_DB, t.path())
        .env(PROBE_SQL, script)
        .env(PROBE_OUT, &out)
        .stdout(Stdio::null())
        .status()?;
    if !status.success() || std::fs::read_to_string(&out)? != "seeded" {
        return Err(format!("seed process failed ({status})").into());
    }
    Ok(())
}

/// Child-process seeder: a no-op in a normal run.
#[test]
fn seeder() -> Res<()> {
    let (Ok(path), Ok(sql), Ok(out)) = (
        std::env::var(PROBE_DB),
        std::env::var(PROBE_SQL),
        std::env::var(PROBE_OUT),
    ) else {
        return Ok(());
    };
    let c = rusqlite::Connection::open(path)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch(&sql)?;
    std::fs::write(out, "seeded")?;
    Ok(())
}
