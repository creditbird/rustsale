//! RS-V4 #261 (W2 follow-ups) against a real SQLite file:
//!
//! - the five child-key indexes of [`db::FK_INDEXES`] exist after `db.open` and serve the
//!   foreign-key lookups a delete of messages makes (without them every deleted message scans
//!   `messages` for `reply_to_message_id`, about 2 s per 100 messages on 200k rows);
//! - on a large database (2,000 conversations, 200,000 messages, one identity in 300 of them) the
//!   query plans of the three timelines read each conversation through `idx_messages_conv_occurred`
//!   and never scan `messages`; p50 / p99 of the timelines, `markRead` and `deleteConversation` are
//!   printed (`--nocapture`) and must stay far under the old numbers;
//! - `spool.pending` / `spool.done` drain `pending_spool_cleanups` in batches of 200 and keep a
//!   path an attachment still names apart (`shared`);
//! - the two CRM writers that read before they write (`leadsMore.addActivity`, `leadsMore.delete`)
//!   wait for another process's write lock instead of failing (`BEGIN IMMEDIATE`).
//!
//! The test's `rusqlite` is a second SQLite copy in this process, so the module's connection is
//! closed whenever it touches the file (see `db_inbox.rs`, `Env`). The lock holder of the last test
//! is this test binary run again in another process (see `db_commit_visibility.rs`).

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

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
        Self(std::env::temp_dir().join(format!("rsv4-261-{tag}-{}.db", std::process::id())))
    }
    fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        for ext in ["", "-wal", "-shm", ".ready"] {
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

struct Env {
    lib: Loaded,
    t: Tmp,
    h: Cell<i64>,
}

fn env(tag: &str) -> Res<Env> {
    let lib = image()?.load(&std::env::temp_dir())?;
    let t = Tmp::new(tag);
    let h = Cell::new(open(&lib, &t)?);
    Ok(Env { lib, t, h })
}

impl Env {
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        raw_call(&self.lib, false, &req)
    }

    /// The `ok` value of a call; anything else is an error.
    fn ok(&self, req: Value) -> Res<Value> {
        let what = req.to_string();
        match self.raw(req)? {
            Call::Ok(b) => {
                let v: Value = serde_json::from_slice(&b)?;
                v.get("ok")
                    .cloned()
                    .ok_or_else(|| format!("{what}: {v}").into())
            }
            other => Err(format!("{what}: {other:?}").into()),
        }
    }

    /// Runs `body` on a `rusqlite` connection while the module's connection is closed.
    fn outside<T>(&self, body: impl FnOnce(&rusqlite::Connection) -> Res<T>) -> Res<T> {
        let r = raw_call(&self.lib, true, &json!({"op":"db.close","h":self.h.get()}))?;
        if !matches!(r, Call::Ok(_)) {
            return Err(format!("close: {r:?}").into());
        }
        let out = {
            let c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(Duration::from_secs(5))?;
            body(&c)
        };
        self.h.set(open(&self.lib, &self.t)?);
        out
    }

    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }

    fn count(&self, q: &str) -> Res<i64> {
        self.outside(|c| Ok(c.query_row(q, [], |r| r.get::<_, i64>(0))?))
    }
}

/// `EXPLAIN QUERY PLAN` of `q` (every parameter `NULL`), one detail line per step.
fn plan(c: &rusqlite::Connection, q: &str) -> Res<Vec<String>> {
    let mut st = c.prepare(&format!("EXPLAIN QUERY PLAN {q}"))?;
    let nulls = vec![rusqlite::types::Null; st.parameter_count()];
    let rows = st.query_map(rusqlite::params_from_iter(nulls), |r| r.get::<_, String>(3))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// p50 and p99 of `samples`, in milliseconds.
fn percentiles(samples: &mut [Duration]) -> (f64, f64) {
    samples.sort();
    let n = samples.len();
    let at = |q: usize| {
        samples
            .get((n * q / 100).min(n.saturating_sub(1)))
            .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
    };
    (at(50), at(99))
}

/// 4 accounts, 1,000 leads, 2,000 identities (two per lead), 2,000 conversations (one per
/// identity; identity 1 is also in conversations 2..=301), 200,000 messages: conversation 1 has
/// 50,000, the others 75 each; every tenth message replies to the one before it.
const BIG_SEED: &str = "BEGIN;
INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, created_at, updated_at)
 VALUES (1,'zalo','z1','Shop Zalo','t','t'),(2,'whatsapp','w1','Shop WA','t','t'),(3,'messenger','m1','Shop FB','t','t'),(4,'email','e1','Shop Mail','t','t');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1000)
INSERT INTO leads (id,name,company,status,last_activity,owner,email,phone) SELECT i,'Lead '||i,'C','new','t','o','e','p' FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2000)
INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
 SELECT i, (i+1)/2, CASE i%4 WHEN 1 THEN 'zalo' WHEN 2 THEN 'whatsapp' WHEN 3 THEN 'messenger' ELSE 'email' END, ((i-1)%4)+1, 'ns', 'ext'||i, 'Name '||i, 't','t' FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2000)
INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, created_at, updated_at)
 SELECT i, ((i-1)%4)+1, 'th'||i, CASE WHEN ((i-1)%4)=3 THEN 'email_thread' ELSE 'direct' END, 't','t' FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2000)
INSERT INTO conversation_participants (conversation_id, identity_id) SELECT i, i FROM n;
WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i < 301)
INSERT INTO conversation_participants (conversation_id, identity_id) SELECT i, 1 FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 200000)
INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status, reply_to_message_id)
 SELECT i,
  CASE WHEN i <= 50000 THEN 1 ELSE 2 + ((i-50001) % 1999) END,
  CASE WHEN i <= 50000 THEN 1 ELSE 2 + ((i-50001) % 1999) END,
  CASE WHEN i%3=0 THEN 'outbound' ELSE 'inbound' END, 'text', 'message '||i,
  strftime('%Y-%m-%dT%H:%M:%SZ', 1780000000 + i*37, 'unixepoch'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 1780000000 + i*37, 'unixepoch'),
  CASE WHEN i%5=0 THEN 'read' ELSE 'received' END,
  CASE WHEN i%10=0 THEN i-1 END
 FROM n;
COMMIT;";

#[test]
fn fk_child_indexes_exist_after_open_and_serve_the_fk_lookups() -> Res<()> {
    let e = env("fk")?;
    // (child lookup a delete of message ?1 makes, index it must use)
    let lookups = [
        (
            "SELECT 1 FROM messages WHERE reply_to_message_id = ?1",
            "idx_rs4_messages_reply_to",
        ),
        (
            "SELECT 1 FROM message_attachments WHERE message_id = ?1",
            "idx_rs4_message_attachments_message",
        ),
        (
            "SELECT 1 FROM conversation_pinned_messages WHERE message_id = ?1",
            "idx_rs4_pinned_messages_message",
        ),
        (
            "SELECT 1 FROM message_send_batches WHERE reply_to_message_id = ?1",
            "idx_rs4_send_batches_reply_to",
        ),
        (
            "SELECT 1 FROM whatsapp_campaign_recipients WHERE message_id = ?1",
            "idx_rs4_wa_campaign_recipients_message",
        ),
    ];
    assert_eq!(lookups.len(), db::FK_INDEXES.len());
    e.outside(|c| {
        for (name, _) in db::FK_INDEXES {
            assert!(name.starts_with(db::RS4_INDEX_PREFIX), "{name}");
            let n: i64 = c.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                [name],
                |r| r.get(0),
            )?;
            assert_eq!(n, 1, "index {name} missing after db.open");
        }
        for (q, index) in lookups {
            let p = plan(c, q)?;
            println!("{q}\n  {}", p.join("\n  "));
            assert!(
                p.iter().any(|l| l.contains(index)),
                "{q} does not use {index}: {p:?}"
            );
        }
        Ok(())
    })?;
    // A second open (the script runs on every read-write open) changes nothing.
    e.outside(|_| Ok(()))?;
    assert_eq!(
        e.count(
            "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_rs4_%'"
        )?,
        5
    );
    Ok(())
}

#[test]
fn large_database_plans_and_timings() -> Res<()> {
    let e = env("big")?;
    let t0 = Instant::now();
    e.sql(BIG_SEED)?;
    println!("seeded 200,000 messages in {:?}", t0.elapsed());

    // Plans: each conversation of an identity or contact is read through the per-conversation
    // index; `messages` is never scanned. (No `sqlite_stat1`: the app never runs ANALYZE.)
    e.outside(|c| {
        for op in [
            "conversations.timeline",
            "conversationActions.identityTimeline",
            "conversationActions.contactTimeline",
        ] {
            let q = db::timeline_sql(op).ok_or("timeline sql")?;
            let p = plan(c, &q)?;
            println!("EXPLAIN QUERY PLAN {op}\n  {}", p.join("\n  "));
            assert!(
                p.iter().any(|l| l.contains("idx_messages_conv_occurred")),
                "{op}: {p:?}"
            );
            for l in &p {
                let scans_messages = ["SCAN m ", "SCAN m2", "SCAN m3", "SCAN messages"]
                    .iter()
                    .any(|s| l.starts_with(s) || l == s.trim_end());
                assert!(!scans_messages, "{op} scans messages: {l}");
            }
        }
        let p = plan(c, "DELETE FROM messages WHERE conversation_id = ?1")?;
        println!(
            "EXPLAIN QUERY PLAN DELETE FROM messages WHERE conversation_id = ?1\n  {}",
            p.join("\n  ")
        );
        Ok(())
    })?;

    let all = json!(["zalo", "whatsapp", "messenger", "email"]);
    let reads = [
        (
            "conversations.timeline conv 1 (50k messages)",
            json!({"op":"conversations.timeline","conversationId":1,"limit":50}),
        ),
        (
            "identityTimeline identity 1 (301 conversations)",
            json!({"op":"conversationActions.identityTimeline","identityId":1,"limit":50}),
        ),
        (
            "identityTimeline identity 5 (1 conversation)",
            json!({"op":"conversationActions.identityTimeline","identityId":5,"limit":50}),
        ),
        (
            "contactTimeline lead 1 (301 conversations)",
            json!({"op":"conversationActions.contactTimeline","leadId":1,"channels":all,"limit":50}),
        ),
        (
            "contactTimeline lead 3 (2 conversations)",
            json!({"op":"conversationActions.contactTimeline","leadId":3,"channels":all,"limit":50}),
        ),
    ];
    let mut report = Vec::new();
    for (label, req) in &reads {
        let mut samples = Vec::new();
        for _ in 0..30 {
            let s = Instant::now();
            let page = e.ok(req.clone())?;
            samples.push(s.elapsed());
            let n = page
                .get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            assert!(n > 0, "{label}: empty page");
        }
        let (p50, p99) = percentiles(&mut samples);
        report.push(format!("{label}: p50 {p50:.2} ms, p99 {p99:.2} ms"));
        assert!(p99 < 250.0, "{label}: p99 {p99:.2} ms");
    }
    // markRead: 20 conversations of 75 messages, once each.
    let mut samples = Vec::new();
    for id in 400..420 {
        let s = Instant::now();
        e.ok(json!({"op":"conversations.markRead","conversationId":id}))?;
        samples.push(s.elapsed());
    }
    let (p50, p99) = percentiles(&mut samples);
    report.push(format!(
        "markRead (75 messages): p50 {p50:.2} ms, p99 {p99:.2} ms"
    ));
    assert!(p99 < 250.0, "markRead p99 {p99:.2} ms");
    // deleteConversation: 20 conversations of 75 messages (about 2 s each before #261).
    let mut samples = Vec::new();
    for id in 1000..1020 {
        let s = Instant::now();
        e.ok(json!({"op":"conversationActions.deleteConversation","conversationId":id}))?;
        samples.push(s.elapsed());
    }
    let (p50, p99) = percentiles(&mut samples);
    report.push(format!(
        "deleteConversation (75 messages): p50 {p50:.2} ms, p99 {p99:.2} ms"
    ));
    assert!(p99 < 250.0, "deleteConversation p99 {p99:.2} ms");
    assert_eq!(
        e.count("SELECT count(*) FROM channel_conversations WHERE id BETWEEN 1000 AND 1019")?,
        0
    );
    println!(
        "#261 timings on 200,000 messages:\n  {}",
        report.join("\n  ")
    );
    Ok(())
}

fn pending(e: &Env, limit: Option<i64>) -> Res<(Vec<String>, Vec<String>, i64)> {
    let mut req = json!({"op":"spool.pending"});
    if let (Some(l), Some(o)) = (limit, req.as_object_mut()) {
        o.insert("limit".into(), json!(l));
    }
    let v = e.ok(req)?;
    let list = |k: &str| -> Vec<String> {
        v.get(k)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .collect()
    };
    let total = v.get("total").and_then(Value::as_i64).ok_or("total")?;
    Ok((list("paths"), list("shared"), total))
}

#[test]
fn spool_pending_and_done_drain_the_queue_in_batches() -> Res<()> {
    let e = env("spool")?;
    // 450 queued paths; /spool/f3 is still an attachment's file, /spool/f7 a staged thumbnail.
    e.sql(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, created_at, updated_at) VALUES (1,'zalo','z1','Z','t','t');
         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, created_at, updated_at) VALUES (10,1,'t10','direct','t','t');
         INSERT INTO messages (id, conversation_id, direction, content_type, ingested_at, status) VALUES (1,10,'inbound','image','t','received');
         INSERT INTO message_attachments (message_id, attachment_type, local_path, created_at) VALUES (1,'image',' /spool/f3 ','t');
         INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, thumbnail_path, expires_at, created_at)
           VALUES ('s1',10,'st1','image','image/png','s.png',1,'/spool/s.png','/spool/f7','t','t');
         WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < 449)
         INSERT INTO pending_spool_cleanups (local_path, created_at) SELECT '/spool/f' || i, 't' FROM n;",
    )?;

    // Limits: absent = 200, clamped to 1..=200.
    assert_eq!(pending(&e, None)?.0.len() + pending(&e, None)?.1.len(), 200);
    assert_eq!(pending(&e, Some(0))?.0, vec!["/spool/f0".to_owned()]);
    assert_eq!(pending(&e, Some(5000))?.0.len(), 198);
    let (paths, shared, total) = pending(&e, Some(10))?;
    assert_eq!(total, 450);
    assert_eq!(shared, vec!["/spool/f3".to_owned(), "/spool/f7".to_owned()]);
    let want: Vec<String> = [0, 1, 2, 4, 5, 6, 8, 9]
        .iter()
        .map(|i| format!("/spool/f{i}"))
        .collect();
    assert_eq!(paths, want, "queue order, shared paths apart");

    // Validation: `paths` must be an array of at most 200 strings.
    let too_many: Vec<String> = (0..201).map(|i| format!("/x/{i}")).collect();
    for bad in [
        json!({"op":"spool.done"}),
        json!({"op":"spool.done","paths":"/spool/f0"}),
        json!({"op":"spool.done","paths":[1]}),
        json!({"op":"spool.done","paths":["/spool/f0", null]}),
        json!({"op":"spool.done","paths":too_many}),
        json!({"op":"spool.pending","limit":"5"}),
    ] {
        assert_eq!(e.raw(bad.clone())?, Call::AppError(-100), "{bad}");
    }
    assert_eq!(e.count("SELECT count(*) FROM pending_spool_cleanups")?, 450);

    // The host's loop: read a batch, handle every path, drop its rows; replaying a batch is a no-op.
    let mut rounds = 0;
    loop {
        let (paths, shared, _) = pending(&e, None)?;
        if paths.is_empty() && shared.is_empty() {
            break;
        }
        rounds += 1;
        assert!(rounds <= 3, "more than 3 rounds for 450 paths");
        let done: Vec<String> = shared.into_iter().chain(paths).collect();
        let n = i64::try_from(done.len())?;
        let r = e.ok(json!({"op":"spool.done","paths":done}))?;
        assert_eq!(r, json!({"removed": n}));
        let again = e.ok(json!({"op":"spool.done","paths":done}))?;
        assert_eq!(again, json!({"removed": 0}));
    }
    assert_eq!(rounds, 3);
    assert_eq!(pending(&e, None)?, (vec![], vec![], 0));
    assert_eq!(
        e.ok(json!({"op":"spool.done","paths":[]}))?,
        json!({"removed": 0})
    );
    // The attachment rows are untouched.
    assert_eq!(e.count("SELECT count(*) FROM message_attachments")?, 1);
    Ok(())
}

/// The spool ops are in the committed worker image (`rls-regen` writes it).
#[test]
fn worker_image_contains_the_spool_ops() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for func in ["op_spool_pending(", "op_spool_done("] {
        assert!(text.contains(func), "worker image lacks {func}");
    }
    Ok(())
}

const HOLD_DB: &str = "RSV4_261_HOLD_DB";
const HOLD_READY: &str = "RSV4_261_HOLD_READY";

/// Child-process half of the lock test: takes the write lock, says so, writes, holds the lock for
/// 500 ms and commits. A no-op in a normal run.
#[test]
fn hold_write_lock() -> Res<()> {
    let (Ok(path), Ok(ready)) = (std::env::var(HOLD_DB), std::env::var(HOLD_READY)) else {
        return Ok(());
    };
    let c = rusqlite::Connection::open(path)?;
    c.busy_timeout(Duration::from_secs(5))?;
    c.execute_batch("BEGIN IMMEDIATE; INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Holder','C','new','t','o','e','p');")?;
    std::fs::write(ready, "ready")?;
    std::thread::sleep(Duration::from_millis(500));
    c.execute_batch("COMMIT")?;
    Ok(())
}

/// Starts [`hold_write_lock`] in another process and returns once it holds the lock.
fn hold_lock_in_child(t: &Tmp) -> Res<std::process::Child> {
    let ready = format!("{}.ready", t.path());
    let _ = std::fs::remove_file(&ready);
    let child = Command::new(std::env::current_exe()?)
        .args([
            "hold_write_lock",
            "--exact",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(HOLD_DB, t.path())
        .env(HOLD_READY, &ready)
        .stdout(Stdio::null())
        .spawn()?;
    let start = Instant::now();
    while !std::path::Path::new(&ready).exists() {
        if start.elapsed() > Duration::from_secs(30) {
            return Err("the lock holder did not start".into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    Ok(child)
}

#[test]
fn crm_writers_wait_for_another_process_write_lock() -> Res<()> {
    let e = env("lock")?;
    let lead = e
        .ok(json!({"op":"leads.add","name":"Ann","phone":"0911111111","email":""}))?
        .as_i64()
        .ok_or("lead id")?;
    for req in [
        json!({"op":"leadsMore.addActivity","leadId":lead,"activityType":"note","content":"hi"}),
        json!({"op":"leadsMore.delete","id":lead}),
    ] {
        let mut child = hold_lock_in_child(&e.t)?;
        let s = Instant::now();
        let r = e.ok(req.clone());
        let waited = s.elapsed();
        let status = child.wait()?;
        assert!(status.success(), "lock holder failed: {status}");
        let r = r?;
        assert_eq!(r, json!(true), "{req}");
        println!("{req}: waited {waited:?} for the other writer");
    }
    assert_eq!(
        e.count(&format!("SELECT count(*) FROM leads WHERE id = {lead}"))?,
        0
    );
    assert_eq!(
        e.count("SELECT count(*) FROM leads WHERE name = 'Holder'")?,
        2
    );
    Ok(())
}
