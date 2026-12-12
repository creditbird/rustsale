//! RS-V4 #176 (W4-rul, second slice): the campaign operations of the `db` module against a real
//! SQLite file (`campaigns.*`). Rules and error texts are the v3 ones (`rustsale-core` `db.rs` /
//! `commands.rs`).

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
        Self(std::env::temp_dir().join(format!("rsv4-camp-{tag}-{}.db", std::process::id())))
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
/// unlinked WAL (sqlite.org/howtocorrupt.html §2.2.1; "database disk image is malformed"). So the
/// two never have the file open at once: [`Env::sql`] and [`Env::scalar`] close the module's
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

    /// Runs SQL on a second connection.
    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }

    /// One integer from a second connection.
    fn scalar(&self, sql: &str) -> Res<i64> {
        self.outside(|c| Ok(c.query_row(sql, [], |r| r.get(0))?))
    }

    /// Creates through `op` and returns the new id.
    fn make(&self, op: &str, mut req: Value) -> Res<i64> {
        if let Some(o) = req.as_object_mut() {
            o.insert("op".into(), json!(op));
        }
        let r = self.call(req)?;
        r.get("ok")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("{op}: {r}").into())
    }

    /// The `ok` array of a list reply.
    fn rows(&self, op: &str, extra: Value) -> Res<Vec<Value>> {
        let mut req = json!({"op":op});
        if let (Some(o), Some(more)) = (req.as_object_mut(), extra.as_object()) {
            for (k, v) in more {
                o.insert(k.clone(), v.clone());
            }
        }
        let v = self.call(req)?;
        Ok(v.get("ok")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{op}: {v}"))?
            .clone())
    }
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

#[test]
fn outreach_templates_crud_and_order() -> Res<()> {
    let e = env("outreach")?;
    assert!(e.rows("campaigns.outreachTemplates", json!({}))?.is_empty());
    let a = e.make(
        "campaigns.createOutreachTemplate",
        json!({"name":"Chào","content":"Xin chào {name}","image_url":"https://example.test/a.png"}),
    )?;
    let b = e.make(
        "campaigns.createOutreachTemplate",
        json!({"name":"Báo giá","content":"Giá tốt"}),
    )?;
    assert!(b > a);
    let rows = e.rows("campaigns.outreachTemplates", json!({}))?;
    let ids: Vec<i64> = rows.iter().filter_map(|r| r["id"].as_i64()).collect();
    assert_eq!(ids, vec![a, b]);
    let first = rows.first().ok_or("first")?;
    assert_eq!(first["name"], json!("Chào"));
    assert_eq!(first["content"], json!("Xin chào {name}"));
    assert_eq!(first["image_url"], json!("https://example.test/a.png"));
    assert!(first["created_at"]
        .as_str()
        .is_some_and(|t| t.ends_with('Z')));
    assert_eq!(rows.get(1).ok_or("second")?["image_url"], Value::Null);

    let page = e.rows("campaigns.outreachTemplates", json!({"limit":1,"offset":1}))?;
    assert_eq!(page.len(), 1);
    assert_eq!(page.first().ok_or("page")?["id"], json!(b));

    let r = e.call(
        json!({"op":"campaigns.updateOutreachTemplate","id":a,"name":"Chào 2","content":"C2"}),
    )?;
    assert_eq!(r, json!({"ok":true}));
    let rows = e.rows("campaigns.outreachTemplates", json!({}))?;
    let first = rows.first().ok_or("row")?;
    assert_eq!(first["name"], json!("Chào 2"));
    assert_eq!(first["image_url"], Value::Null);

    let r = e.call(json!({"op":"campaigns.deleteOutreachTemplate","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(e.rows("campaigns.outreachTemplates", json!({}))?.len(), 1);

    for op in [
        "campaigns.updateOutreachTemplate",
        "campaigns.deleteOutreachTemplate",
    ] {
        let r = e.call(json!({"op":op,"id":9999,"name":"n","content":"c"}))?;
        assert_eq!(err_of(&r), "outreach template 9999 not found", "{op}");
    }
    Ok(())
}

#[test]
fn outreach_wrong_typed_requests_are_rejected_before_any_write() -> Res<()> {
    let e = env("outreach-bad")?;
    for req in [
        json!({"op":"campaigns.createOutreachTemplate","name":"n"}),
        json!({"op":"campaigns.createOutreachTemplate","name":7,"content":"c"}),
        json!({"op":"campaigns.createOutreachTemplate","name":"n","content":"c","image_url":5}),
        json!({"op":"campaigns.updateOutreachTemplate","id":"1","name":"n","content":"c"}),
        json!({"op":"campaigns.deleteOutreachTemplate","id":"1"}),
    ] {
        assert!(
            matches!(
                e.raw(req.clone())?,
                Call::Status(-100) | Call::AppError(-100)
            ),
            "{req}"
        );
    }
    assert_eq!(e.scalar("SELECT COUNT(*) FROM outreach_templates")?, 0);
    Ok(())
}
