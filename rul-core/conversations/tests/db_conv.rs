//! RS-V4 #133 A2 (M1a): `conv.apply` / `conv.count` on the `db` module against a real SQLite file.
//!
//! QA B3 of PR #155: a failing step inside the `BEGIN IMMEDIATE` transaction must roll back before
//! the error is returned. A leaked transaction would keep the WAL write lock on the writer
//! connection and fail every later write until restart, so each failure test proves the next
//! `conv.apply` on the same handle still succeeds and nothing of the failed one is left behind.

use rusqlite::Connection;
use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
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

/// An open database: the Rul library, its handle and a second (plain SQLite) connection to the
/// same file, used to inject a failure and to look at what is really on disk.
struct Fixture {
    lib: Loaded,
    h: i64,
    side: Connection,
    _tmp: Tmp,
}

fn call(lib: &Loaded, sym_db: bool, req: &Value) -> Res<Value> {
    let bytes = serde_json::to_vec(req)?;
    let mut cap = 65_536;
    loop {
        let r = if sym_db {
            lib.db(&bytes, cap)?
        } else {
            lib.crm(&bytes, cap)?
        };
        match r {
            Call::Ok(b) => return Ok(serde_json::from_slice(&b)?),
            Call::AppError(-102) if cap < 1_000_000 => cap = (cap * 4).min(1_000_000),
            other => return Err(format!("{req}: {other:?}").into()),
        }
    }
}

fn fixture(tag: &str) -> Res<Fixture> {
    let lib = image()?.load(&std::env::temp_dir())?;
    let tmp = Tmp::new(tag);
    let r = call(&lib, true, &json!({"op":"db.open","path":tmp.path()}))?;
    let h = r
        .pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("open: {r}"))?;
    let side = Connection::open(&tmp.0)?;
    Ok(Fixture {
        lib,
        h,
        side,
        _tmp: tmp,
    })
}

impl Fixture {
    fn apply(&self, mut msg: Value) -> Res<Value> {
        if let Some(o) = msg.as_object_mut() {
            o.insert("op".into(), json!("conv.apply"));
            o.insert("h".into(), json!(self.h));
        }
        call(&self.lib, false, &msg)
    }

    fn count(&self) -> Res<i64> {
        let v = call(&self.lib, false, &json!({"op":"conv.count","h":self.h}))?;
        v.get("ok")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("count: {v}").into())
    }

    /// Rows of `table` as SQLite sees them on disk.
    fn rows(&self, table: &str) -> Res<i64> {
        Ok(self
            .side
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?)
    }

    /// Makes every insert into `table` fail (a trigger, so the schema stays intact).
    fn break_inserts(&self, table: &str) -> Res<()> {
        self.side.execute_batch(&format!(
            "CREATE TRIGGER force_fail BEFORE INSERT ON {table} \
             BEGIN SELECT RAISE(ABORT, 'forced failure'); END;"
        ))?;
        Ok(())
    }

    fn heal(&self) -> Res<()> {
        self.side.execute_batch("DROP TRIGGER force_fail;")?;
        Ok(())
    }
}

fn zalo_text(provider_message_id: &str, attachments: Value) -> Value {
    json!({
        "channel": "zalo",
        "providerAccountKey": "zalo-acc-01",
        "accountDisplayName": "Sale 01",
        "participant": {
            "identityNamespace": "zalo_uid",
            "externalId": "zuid-minh-01",
            "displayName": "Trần Văn Minh",
        },
        "senderIsParticipant": true,
        "externalThreadId": "zuid-minh-01",
        "kind": "direct",
        "direction": "inbound",
        "providerMessageId": provider_message_id,
        "contentType": "text",
        "textContent": "Xin chào shop",
        "contentJson": json!({ "text": "Xin chào shop" }).to_string(),
        "providerTimestamp": "2026-09-01T10:00:00.000Z",
        "ingestedAt": "2026-09-01T10:00:01.000Z",
        "status": "received",
        "attachments": attachments,
    })
}

fn photo() -> Value {
    json!([{
        "providerAttachmentId": "att-1",
        "mediaType": "image",
        "mimeType": "image/jpeg",
        "fileName": "san-pham.jpg",
        "sizeBytes": 1024,
        "remoteUrl": "https://cdn.example.test/san-pham.jpg",
        "thumbnailUrl": "https://cdn.example.test/san-pham-thumb.jpg",
        "metadataJson": "{}",
    }])
}

/// After a failed `conv.apply` the writer must be idle and nothing of the attempt may remain.
fn assert_clean(fx: &Fixture) -> Res<()> {
    assert_eq!(fx.count()?, 0, "messages after the failed apply");
    for table in [
        "channel_accounts",
        "channel_identities",
        "channel_conversations",
        "conversation_participants",
        "message_attachments",
    ] {
        assert_eq!(fx.rows(table)?, 0, "{table} must be rolled back");
    }
    Ok(())
}

#[test]
fn apply_ok_then_count() -> Res<()> {
    let fx = fixture("ok")?;
    let r = fx.apply(zalo_text("z-ok-1", json!([])))?;
    eprintln!("apply = {r}");
    assert_eq!(r.pointer("/ok/duplicate"), Some(&json!(false)));
    assert_eq!(fx.count()?, 1);
    assert_eq!(fx.rows("conversation_participants")?, 1);
    Ok(())
}

#[test]
fn participant_insert_failure_rolls_back_and_writer_recovers() -> Res<()> {
    let fx = fixture("participant")?;
    fx.break_inserts("conversation_participants")?;
    let r = fx.apply(zalo_text("z-part-1", json!([])))?;
    eprintln!("failed apply = {r}");
    let err = r.get("err").and_then(Value::as_str).ok_or("expected err")?;
    assert!(err.contains("forced failure"), "{err}");
    assert_clean(&fx)?;
    // The writer is not stuck inside BEGIN IMMEDIATE: a second connection can take the write lock
    // right away (it would fail with SQLITE_BUSY while a transaction leaked).
    fx.side.execute_batch("BEGIN IMMEDIATE; ROLLBACK;")?;
    fx.heal()?;
    let r = fx.apply(zalo_text("z-part-1", json!([])))?;
    eprintln!("retry = {r}");
    assert_eq!(r.pointer("/ok/duplicate"), Some(&json!(false)), "{r}");
    assert_eq!(fx.count()?, 1);
    assert_eq!(fx.rows("conversation_participants")?, 1);
    Ok(())
}

#[test]
fn attachment_insert_failure_rolls_back_and_writer_recovers() -> Res<()> {
    let fx = fixture("attachment")?;
    fx.break_inserts("message_attachments")?;
    let r = fx.apply(zalo_text("z-att-1", photo()))?;
    eprintln!("failed apply = {r}");
    let err = r.get("err").and_then(Value::as_str).ok_or("expected err")?;
    assert!(err.contains("forced failure"), "{err}");
    assert_clean(&fx)?;
    fx.side.execute_batch("BEGIN IMMEDIATE; ROLLBACK;")?;
    fx.heal()?;
    let r = fx.apply(zalo_text("z-att-1", photo()))?;
    eprintln!("retry = {r}");
    assert_eq!(r.pointer("/ok/duplicate"), Some(&json!(false)), "{r}");
    assert_eq!(fx.count()?, 1);
    assert_eq!(fx.rows("message_attachments")?, 1);
    Ok(())
}
