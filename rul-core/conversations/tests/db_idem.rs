//! RS-V4 #168 (P2-6): idempotency keys on the CRM writes, against a real SQLite file.
//!
//! A write in `db::KEYED_OPS` with `idempotencyKey` runs once: the same key again answers the
//! stored reply and changes nothing, even for a write whose second run would fail or add a row.
//! An `{"err":..}` reply is not stored, a key of another op is refused, and a write without a key
//! behaves as before. See `src/db/idem.rs` and `docs/v4/WORKER_PROTOCOL.md` §8.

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
        Self(std::env::temp_dir().join(format!("rsv4-168-{tag}-{}.db", std::process::id())))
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

/// An open database and its `h`.
struct Env {
    lib: Loaded,
    h: i64,
    _t: Tmp,
}

impl Env {
    fn new(tag: &str) -> Res<Self> {
        let lib = image()?.load(&std::env::temp_dir())?;
        let t = Tmp::new(tag);
        let r = match lib.db(
            &serde_json::to_vec(&json!({"op":"db.open","path":t.path()}))?,
            65_536,
        )? {
            Call::Ok(b) => serde_json::from_slice::<Value>(&b)?,
            other => return Err(format!("db.open: {other:?}").into()),
        };
        let h = r
            .pointer("/ok/h")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("db.open: {r}"))?;
        Ok(Self { lib, h, _t: t })
    }

    /// The raw call result of a CRM op (`h` added).
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h));
        }
        Ok(self.lib.crm(&serde_json::to_vec(&req)?, 65_536)?)
    }

    /// The reply of a CRM op (`{"ok":..}` or `{"err":..}`).
    fn call(&self, req: Value) -> Res<Value> {
        match self.raw(req.clone())? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    fn lead_count(&self) -> Res<usize> {
        let r = self.call(json!({"op":"leads.listAll"}))?;
        r.get("ok")
            .and_then(Value::as_array)
            .map(Vec::len)
            .ok_or_else(|| format!("leads.listAll: {r}").into())
    }
}

fn create(key: Option<&str>, name: &str) -> Value {
    let mut v = json!({"op":"leads.create","name":name,"company":"Đại Phát","status":"New",
                       "value":10,"owner":"An","email":"a@b.vn","phone":"0900000001"});
    if let (Some(k), Some(o)) = (key, v.as_object_mut()) {
        o.insert(db::IDEM_FIELD.into(), json!(k));
    }
    v
}

#[test]
fn same_key_runs_a_create_once() -> Res<()> {
    let e = Env::new("create")?;
    let first = e.call(create(Some("k-create-1"), "Á"))?;
    let id = first.get("ok").and_then(Value::as_i64).ok_or("create id")?;
    // The retry of a write that may have committed: the stored reply, no second row.
    let again = e.call(create(Some("k-create-1"), "Á"))?;
    assert_eq!(again, json!({"ok": id}));
    assert_eq!(e.lead_count()?, 1);
    // A new key is a new write.
    let other = e.call(create(Some("k-create-2"), "Á"))?;
    assert_ne!(other, first);
    assert_eq!(e.lead_count()?, 2);
    Ok(())
}

#[test]
fn without_a_key_nothing_changes() -> Res<()> {
    let e = Env::new("nokey")?;
    e.call(create(None, "A"))?;
    e.call(create(None, "A"))?;
    assert_eq!(e.lead_count()?, 2);
    // `null` is no key either.
    let mut req = create(None, "A");
    if let Some(o) = req.as_object_mut() {
        o.insert(db::IDEM_FIELD.into(), Value::Null);
    }
    e.call(req.clone())?;
    e.call(req)?;
    assert_eq!(e.lead_count()?, 4);
    Ok(())
}

#[test]
fn a_write_with_its_own_transaction_replays() -> Res<()> {
    // `leadsMore.delete` runs BEGIN .. COMMIT itself: inside a keyed write that is the savepoint.
    let e = Env::new("delete")?;
    let id = e
        .call(create(None, "B"))?
        .get("ok")
        .and_then(Value::as_i64)
        .ok_or("create id")?;
    let del = json!({"op":"leadsMore.delete","id":id,"idempotencyKey":"k-del"});
    assert_eq!(e.call(del.clone())?, json!({"ok": true}));
    assert_eq!(e.lead_count()?, 0);
    // Unkeyed, a second delete answers "not found"; keyed, the first reply.
    assert_eq!(e.call(del)?, json!({"ok": true}));
    // The savepoint left no transaction open: a plain write still works.
    e.call(create(None, "C"))?;
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn an_error_reply_is_not_stored() -> Res<()> {
    let e = Env::new("err")?;
    let miss = json!({"op":"leadsMore.delete","id":9999,"idempotencyKey":"k-err"});
    assert_eq!(e.call(miss.clone())?, json!({"err": "lead 9999 not found"}));
    assert_eq!(e.call(miss)?, json!({"err": "lead 9999 not found"}));
    // The key is still free: another op may use it.
    let r = e.call(create(Some("k-err"), "D"))?;
    assert!(r.get("ok").and_then(Value::as_i64).is_some(), "{r}");
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn a_key_of_another_op_is_refused() -> Res<()> {
    let e = Env::new("reuse")?;
    let id = e
        .call(create(Some("k-shared"), "E"))?
        .get("ok")
        .and_then(Value::as_i64)
        .ok_or("create id")?;
    let upd = json!({"op":"leads.updateStatus","id":id,"status":"Won","idempotencyKey":"k-shared"});
    assert_eq!(e.call(upd)?, json!({"err": db::MSG_KEY_REUSED}));
    let got = e.call(json!({"op":"leads.get","id":id}))?;
    assert_eq!(got.pointer("/ok/status"), Some(&json!("New")));
    Ok(())
}

#[test]
fn a_bad_key_is_an_invalid_request() -> Res<()> {
    let e = Env::new("bad")?;
    let long = "k".repeat(usize::try_from(db::IDEM_KEY_MAX)? + 1);
    for bad in [
        json!(""),
        json!(long),
        json!(7),
        json!({"k":1}),
        json!(["k"]),
    ] {
        let mut req = create(None, "F");
        if let Some(o) = req.as_object_mut() {
            o.insert(db::IDEM_FIELD.into(), bad.clone());
        }
        match e.raw(req)? {
            Call::AppError(-100) => {}
            other => return Err(format!("key {bad}: {other:?}").into()),
        }
    }
    assert_eq!(e.lead_count()?, 0);
    // The longest key is fine.
    let max = "k".repeat(usize::try_from(db::IDEM_KEY_MAX)?);
    e.call(create(Some(&max), "F"))?;
    e.call(create(Some(&max), "F"))?;
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn a_read_ignores_the_key() -> Res<()> {
    let e = Env::new("read")?;
    e.call(create(None, "G"))?;
    let r = e.call(json!({"op":"leads.listAll","idempotencyKey":"k-read"}))?;
    assert_eq!(r.get("ok").and_then(Value::as_array).map(Vec::len), Some(1));
    // Not stored either: a write may take the key.
    let w = e.call(create(Some("k-read"), "H"))?;
    assert!(w.get("ok").is_some(), "{w}");
    Ok(())
}

/// The keyed writes and the client's read list (`app/worker/pool.ts` `READ_OPS`) never overlap:
/// a read is retried freely, a write only with its key.
/// The string items of `export const <name> ... = new Set([ ... ]);` in app/worker/pool.ts, one per line.
fn pool_set(name: &str) -> Res<Vec<String>> {
    let pool = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/worker/pool.ts");
    let src = std::fs::read_to_string(&pool)?;
    let start = src
        .find(&format!("export const {name}"))
        .ok_or_else(|| format!("{name} not found"))?;
    let rest = src.get(start..).ok_or("slice")?;
    let end = rest.find("]);").ok_or_else(|| format!("{name} end"))?;
    let list = rest.get(..end).ok_or("body")?;
    Ok(list
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with('"'))
        .filter_map(|l| l.split('"').nth(1))
        .map(str::to_owned)
        .collect())
}

#[test]
fn keyed_ops_are_not_client_reads() -> Res<()> {
    let reads = pool_set("READ_OPS")?;
    assert!(reads.len() > 10, "parsed {reads:?}");
    for op in db::KEYED_OPS {
        assert!(
            !reads.iter().any(|r| r == op),
            "{op} is a keyed write and a client read"
        );
    }
    Ok(())
}

#[test]
fn the_client_keys_the_same_ops() -> Res<()> {
    let mut client = pool_set("KEYED_OPS")?;
    let mut worker: Vec<String> = db::KEYED_OPS.iter().map(|s| (*s).to_owned()).collect();
    client.sort();
    worker.sort();
    assert_eq!(
        client, worker,
        "app/worker/pool.ts KEYED_OPS and db::KEYED_OPS differ"
    );
    Ok(())
}
