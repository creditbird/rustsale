//! RS-V4 #174 (W3-rul, first slice): the conversation quick-template operations of the `db`
//! module against a real SQLite file (`conversationActions.quickTemplates` and the four writers).
//! Rules and error texts are the v3 ones (`conversation::quick_templates`).

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

const LIST: &str = "conversationActions.quickTemplates";
const CREATE: &str = "conversationActions.createQuickTemplate";
const UPDATE: &str = "conversationActions.updateQuickTemplate";
const DELETE: &str = "conversationActions.deleteQuickTemplate";
const USED: &str = "conversationActions.markQuickTemplateUsed";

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
        Self(std::env::temp_dir().join(format!("rsv4-quick-{tag}-{}.db", std::process::id())))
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

    /// New template through the create op; returns its id.
    fn tpl(&self, shortcut: &str, title: &str, body: &str) -> Res<i64> {
        let r =
            self.call(json!({"op":CREATE,"shortcut":shortcut,"title":title,"bodyText":body}))?;
        r.pointer("/ok/id")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("create: {r}").into())
    }

    /// The shortcuts of a list reply, in order.
    fn shortcuts(&self, req: Value) -> Res<Vec<String>> {
        let mut r = json!({"op":LIST});
        if let (Some(o), Some(extra)) = (r.as_object_mut(), req.as_object()) {
            for (k, v) in extra {
                o.insert(k.clone(), v.clone());
            }
        }
        let v = self.call(r)?;
        Ok(v.pointer("/ok")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("list: {v}"))?
            .iter()
            .filter_map(|x| x.get("shortcut").and_then(Value::as_str).map(str::to_owned))
            .collect())
    }
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

const E_SHORTCUT: &str = "Shortcut length must be between 1 and 32 characters";
const E_TITLE: &str = "Title length must be between 1 and 100 characters";
const E_BODY: &str = "Body length must be between 1 and 4000 characters";
const E_CATEGORY: &str = "Category length must be at most 200 characters";
const E_LIMIT: &str = "Template limit of 500 active templates reached";
const E_EXISTS: &str = "Template with this shortcut already exists";
const E_IN_USE: &str = "Shortcut already in use by another template";
const E_MISSING: &str = "Template not found";

/// Seeds `n` active templates `s0001`.. through SQL (fast).
fn seed_active(e: &Env, n: usize) -> Res<()> {
    e.sql(&format!(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {n}) \
         INSERT INTO conversation_quick_templates \
         (shortcut, title, body_text, is_active, created_at, updated_at) \
         SELECT printf('s%04d', i), 't', 'b', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM n;"
    ))
}

#[test]
fn create_normalizes_and_shapes_the_reply() -> Res<()> {
    let e = env("create")?;
    let r = e.call(json!({
        "op":CREATE,"shortcut":"  //Chào Hỏi ","title":"  Xin chào  ","bodyText":"  Dạ em chào anh/chị  ","category":"  Sales "
    }))?;
    let t = r.get("ok").ok_or_else(|| format!("{r}"))?;
    // `ulow` lower-cases the Vietnamese letters; only the leading `/` run and the spaces go.
    assert_eq!(t["shortcut"], json!("chào hỏi"), "{r}");
    assert_eq!(t["title"], json!("Xin chào"));
    assert_eq!(t["bodyText"], json!("Dạ em chào anh/chị"));
    assert_eq!(t["category"], json!("Sales"));
    assert_eq!(t["isActive"], json!(true));
    assert_eq!(t["usageCount"], json!(0));
    assert_eq!(t["lastUsedAt"], Value::Null);
    let id = t["id"].as_i64().ok_or("id")?;
    assert!(id > 0);
    let created = t["createdAt"].as_str().ok_or("createdAt")?;
    // v3 `utc_now()`: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    assert_eq!(created.len(), 24, "{created}");
    assert!(created.ends_with('Z') && created.as_bytes().get(10) == Some(&b'T'));
    assert_eq!(t["updatedAt"], t["createdAt"]);

    // `content` is the v3 name of `bodyText`; a blank category is stored as NULL; `bodyText` wins.
    let r = e.call(
        json!({"op":CREATE,"shortcut":"a","title":"A","content":" legacy ","category":"   "}),
    )?;
    assert_eq!(r.pointer("/ok/bodyText"), Some(&json!("legacy")), "{r}");
    assert_eq!(r.pointer("/ok/category"), Some(&Value::Null));
    let r =
        e.call(json!({"op":CREATE,"shortcut":"b","title":"B","bodyText":"new","content":"old"}))?;
    assert_eq!(r.pointer("/ok/bodyText"), Some(&json!("new")), "{r}");
    // Absent category is NULL too.
    assert_eq!(r.pointer("/ok/category"), Some(&Value::Null));
    Ok(())
}

#[test]
fn field_lengths_and_check_order() -> Res<()> {
    let e = env("lengths")?;
    let create = |sc: &str, title: &str, body: &str| -> Res<String> {
        let r = e.call(json!({"op":CREATE,"shortcut":sc,"title":title,"bodyText":body}))?;
        Ok(err_of(&r).to_owned())
    };
    assert_eq!(create("", "T", "B")?, E_SHORTCUT);
    assert_eq!(create("   ", "T", "B")?, E_SHORTCUT);
    // Only slashes normalise to the empty shortcut (a `/` after a space is kept: `"/ //"` is `"//"`).
    assert_eq!(create(" /// ", "T", "B")?, E_SHORTCUT);
    assert_eq!(create(&"x".repeat(33), "T", "B")?, E_SHORTCUT);
    assert_eq!(create(&"x".repeat(32), "T", "B")?, "");
    assert_eq!(create("a", "", "B")?, E_TITLE);
    assert_eq!(create("a", "  ", "B")?, E_TITLE);
    assert_eq!(create("a", &"t".repeat(101), "B")?, E_TITLE);
    assert_eq!(create("a", &"t".repeat(100), "B")?, "");
    assert_eq!(create("b", "T", "")?, E_BODY);
    assert_eq!(create("b", "T", " \n ")?, E_BODY);
    assert_eq!(create("b", "T", &"b".repeat(4001))?, E_BODY);
    assert_eq!(create("b", "T", &"b".repeat(4000))?, "");
    // Characters, not bytes: 32 two-byte letters fit.
    assert_eq!(create(&"đ".repeat(32), "T", "B")?, "");
    // Shortcut is checked before title, title before body.
    assert_eq!(create("", "", "")?, E_SHORTCUT);
    assert_eq!(create("c", "", "")?, E_TITLE);
    // Nothing was stored by a rejected request, and the connection is not left in a transaction.
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM conversation_quick_templates")?,
        4
    );
    assert_eq!(create("d", "T", "B")?, "");
    Ok(())
}

#[test]
fn create_conflicts_and_the_active_limit() -> Res<()> {
    let e = env("conflict")?;
    let first = e.tpl("hi", "Hi", "hello")?;
    let r = e.call(json!({"op":CREATE,"shortcut":"/HI","title":"X","bodyText":"y"}))?;
    assert_eq!(err_of(&r), E_EXISTS, "{r}");
    // An inactive owner of the shortcut is replaced by the new template (a new id).
    e.sql("UPDATE conversation_quick_templates SET is_active = 0")?;
    let second = e.tpl("hi", "Hi 2", "hello 2")?;
    assert_ne!(first, second);
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM conversation_quick_templates")?,
        1
    );
    // 500 active templates is the limit.
    e.sql("DELETE FROM conversation_quick_templates")?;
    seed_active(&e, 500)?;
    let r = e.call(json!({"op":CREATE,"shortcut":"over","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_LIMIT, "{r}");
    // Field errors come before the limit; the limit before the conflict.
    let r = e.call(json!({"op":CREATE,"shortcut":"","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_SHORTCUT);
    let r = e.call(json!({"op":CREATE,"shortcut":"s0001","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_LIMIT);
    // 499 active leaves room for exactly one.
    e.sql("UPDATE conversation_quick_templates SET is_active = 0 WHERE shortcut = 's0500'")?;
    let r = e.call(json!({"op":CREATE,"shortcut":"over","title":"T","bodyText":"B"}))?;
    assert!(r.get("ok").is_some(), "{r}");
    let r = e.call(json!({"op":CREATE,"shortcut":"over2","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_LIMIT);
    Ok(())
}

#[test]
fn update_rewrites_the_row() -> Res<()> {
    let e = env("update")?;
    let id = e.tpl("hi", "Hi", "hello")?;
    let other = e.tpl("yo", "Yo", "yo!")?;
    let before = e.call(json!({"op":LIST}))?;
    let created = before
        .pointer("/ok/0/createdAt")
        .cloned()
        .ok_or("createdAt")?;
    let r = e.call(json!({
        "op":UPDATE,"id":id,"shortcut":" /Hello2 ","title":" New ","bodyText":" body2 ","category":"Care"
    }))?;
    let t = r.get("ok").ok_or_else(|| format!("{r}"))?;
    assert_eq!(t["id"], json!(id));
    assert_eq!(t["shortcut"], json!("hello2"));
    assert_eq!(t["title"], json!("New"));
    assert_eq!(t["bodyText"], json!("body2"));
    assert_eq!(t["category"], json!("Care"));
    assert_eq!(t["isActive"], json!(true), "isActive defaults to true");
    assert_eq!(t["createdAt"], created, "created_at is not touched");
    // Keeping your own shortcut is fine; the category can be cleared; `content` is the alias.
    let r = e.call(json!({"op":UPDATE,"id":id,"shortcut":"hello2","title":"T","content":"c"}))?;
    assert_eq!(r.pointer("/ok/category"), Some(&Value::Null), "{r}");
    assert_eq!(r.pointer("/ok/bodyText"), Some(&json!("c")));
    // Another active template owns the shortcut.
    let r = e.call(json!({"op":UPDATE,"id":id,"shortcut":"YO","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_IN_USE, "{r}");
    // ...unless it is inactive: it is replaced.
    e.sql(&format!(
        "UPDATE conversation_quick_templates SET is_active = 0 WHERE id = {other}"
    ))?;
    let r = e.call(json!({"op":UPDATE,"id":id,"shortcut":"yo","title":"T","bodyText":"B"}))?;
    assert_eq!(r.pointer("/ok/shortcut"), Some(&json!("yo")), "{r}");
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM conversation_quick_templates")?,
        1
    );
    // Errors: missing id, field lengths (in order).
    let r = e.call(json!({"op":UPDATE,"id":9999,"shortcut":"a","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_MISSING);
    let r = e.call(json!({"op":UPDATE,"id":9999,"shortcut":"","title":"","bodyText":""}))?;
    assert_eq!(err_of(&r), E_SHORTCUT, "fields are checked before the id");
    let r = e.call(json!({"op":UPDATE,"id":id,"shortcut":"a","title":"","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_TITLE);
    let r = e.call(json!({"op":UPDATE,"id":id,"shortcut":"a","title":"T","bodyText":""}))?;
    assert_eq!(err_of(&r), E_BODY);
    // A failed update changed nothing.
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM conversation_quick_templates WHERE shortcut = 'yo'")?,
        1
    );
    Ok(())
}

#[test]
fn deactivate_reactivate_and_the_limit() -> Res<()> {
    let e = env("active")?;
    let a = e.tpl("a", "A", "a")?;
    e.tpl("b", "B", "b")?;
    let r = e.call(
        json!({"op":UPDATE,"id":a,"shortcut":"a","title":"A","bodyText":"a","isActive":false}),
    )?;
    assert_eq!(r.pointer("/ok/isActive"), Some(&json!(false)), "{r}");
    assert_eq!(e.shortcuts(json!({}))?, vec!["b"]);
    assert_eq!(
        e.shortcuts(json!({"includeInactive":true}))?,
        vec!["a", "b"]
    );
    assert_eq!(e.shortcuts(json!({"includeInactive":false}))?, vec!["b"]);
    // Re-activate (explicitly).
    let r = e.call(
        json!({"op":UPDATE,"id":a,"shortcut":"a","title":"A","bodyText":"a","isActive":true}),
    )?;
    assert_eq!(r.pointer("/ok/isActive"), Some(&json!(true)), "{r}");
    // At the limit, re-activating an inactive template is refused; editing an active one is not.
    e.sql("DELETE FROM conversation_quick_templates")?;
    seed_active(&e, 500)?;
    e.sql("UPDATE conversation_quick_templates SET is_active = 0 WHERE shortcut = 's0500'")?;
    e.sql("INSERT INTO conversation_quick_templates (shortcut, title, body_text, is_active, created_at, updated_at) VALUES ('extra','t','b',1,'x','x')")?;
    let off = e.scalar("SELECT id FROM conversation_quick_templates WHERE shortcut = 's0500'")?;
    let r = e.call(json!({"op":UPDATE,"id":off,"shortcut":"s0500","title":"T","bodyText":"B"}))?;
    assert_eq!(err_of(&r), E_LIMIT, "{r}");
    let on = e.scalar("SELECT id FROM conversation_quick_templates WHERE shortcut = 's0001'")?;
    let r = e.call(json!({"op":UPDATE,"id":on,"shortcut":"s0001","title":"T2","bodyText":"B"}))?;
    assert_eq!(r.pointer("/ok/title"), Some(&json!("T2")), "{r}");
    // The same inactive template stays inactive when it is saved inactive.
    let r = e.call(json!({"op":UPDATE,"id":off,"shortcut":"s0500","title":"T","bodyText":"B","isActive":false}))?;
    assert_eq!(r.pointer("/ok/isActive"), Some(&json!(false)), "{r}");
    Ok(())
}

#[test]
fn list_order_filters_and_paging() -> Res<()> {
    let e = env("list")?;
    assert_eq!(e.call(json!({"op":LIST}))?, json!({"ok":[]}));
    for (sc, cat) in [
        ("c", Some("Sales")),
        ("a", Some("sales")),
        ("b", None),
        ("d", Some("Care")),
    ] {
        let mut req = json!({"op":CREATE,"shortcut":sc,"title":sc,"bodyText":"x"});
        if let (Some(o), Some(c)) = (req.as_object_mut(), cat) {
            o.insert("category".into(), json!(c));
        }
        e.call(req)?;
    }
    // Ordered by shortcut.
    assert_eq!(e.shortcuts(json!({}))?, vec!["a", "b", "c", "d"]);
    // Category: trimmed, case-insensitive; a blank category is no filter.
    assert_eq!(e.shortcuts(json!({"category":" SALES "}))?, vec!["a", "c"]);
    assert_eq!(e.shortcuts(json!({"category":"care"}))?, vec!["d"]);
    assert_eq!(
        e.shortcuts(json!({"category":"none"}))?,
        Vec::<String>::new()
    );
    assert_eq!(e.shortcuts(json!({"category":"  "}))?.len(), 4);
    // Paging: limit 0 or absent is all; offset past the end is empty.
    assert_eq!(e.shortcuts(json!({"limit":0}))?.len(), 4);
    assert_eq!(e.shortcuts(json!({"limit":2}))?, vec!["a", "b"]);
    assert_eq!(e.shortcuts(json!({"limit":2,"offset":2}))?, vec!["c", "d"]);
    assert_eq!(e.shortcuts(json!({"offset":3}))?, vec!["d"]);
    assert_eq!(
        e.shortcuts(json!({"limit":2,"offset":9}))?,
        Vec::<String>::new()
    );
    // The list carries the same shape as the writers.
    let v = e.call(json!({"op":LIST,"limit":1}))?;
    let t = v.pointer("/ok/0").ok_or("row")?;
    for k in [
        "id",
        "shortcut",
        "title",
        "bodyText",
        "category",
        "isActive",
        "usageCount",
        "lastUsedAt",
        "createdAt",
        "updatedAt",
    ] {
        assert!(t.get(k).is_some(), "missing {k}: {t}");
    }
    assert_eq!(t["isActive"], json!(true));
    assert_eq!(t["category"], json!("sales"));
    Ok(())
}

#[test]
fn mark_used_and_delete() -> Res<()> {
    let e = env("used")?;
    let id = e.tpl("hi", "Hi", "hello")?;
    assert_eq!(e.call(json!({"op":USED,"id":id}))?, json!({"ok":true}));
    assert_eq!(e.call(json!({"op":USED,"id":id}))?, json!({"ok":true}));
    let v = e.call(json!({"op":LIST}))?;
    assert_eq!(v.pointer("/ok/0/usageCount"), Some(&json!(2)), "{v}");
    let used = v
        .pointer("/ok/0/lastUsedAt")
        .and_then(Value::as_str)
        .ok_or("lastUsedAt")?;
    assert_eq!(used.len(), 24, "{used}");
    assert_eq!(v.pointer("/ok/0/updatedAt"), v.pointer("/ok/0/lastUsedAt"));
    // Missing, and inactive (not found).
    let r = e.call(json!({"op":USED,"id":9999}))?;
    assert_eq!(err_of(&r), E_MISSING);
    e.sql(&format!(
        "UPDATE conversation_quick_templates SET is_active = 0 WHERE id = {id}"
    ))?;
    let r = e.call(json!({"op":USED,"id":id}))?;
    assert_eq!(err_of(&r), E_MISSING);
    assert_eq!(
        e.scalar("SELECT usage_count FROM conversation_quick_templates")?,
        2
    );
    // Delete removes an inactive template too; a second delete is not found.
    assert_eq!(e.call(json!({"op":DELETE,"id":id}))?, json!({"ok":true}));
    let r = e.call(json!({"op":DELETE,"id":id}))?;
    assert_eq!(err_of(&r), E_MISSING);
    assert_eq!(
        e.call(json!({"op":LIST,"includeInactive":true}))?,
        json!({"ok":[]})
    );
    Ok(())
}

#[test]
fn wrong_types_are_protocol_errors() -> Res<()> {
    let e = env("types")?;
    let id = e.tpl("hi", "Hi", "hello")?;
    for req in [
        json!({"op":CREATE,"shortcut":1,"title":"T","bodyText":"B"}),
        json!({"op":CREATE,"shortcut":"a","title":null,"bodyText":"B"}),
        json!({"op":CREATE,"shortcut":"a","title":"T"}),
        json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":5}),
        json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":"B","category":7}),
        json!({"op":UPDATE,"id":"1","shortcut":"a","title":"T","bodyText":"B"}),
        json!({"op":UPDATE,"id":id,"shortcut":"a","title":"T","bodyText":"B","isActive":"yes"}),
        json!({"op":UPDATE,"id":id,"shortcut":"a","title":"T"}),
        json!({"op":DELETE,"id":"1"}),
        json!({"op":DELETE}),
        json!({"op":USED,"id":null}),
        json!({"op":LIST,"includeInactive":"yes"}),
        json!({"op":LIST,"category":3}),
        json!({"op":LIST,"limit":-1}),
        json!({"op":LIST,"offset":"1"}),
    ] {
        assert_eq!(e.raw(req.clone())?, Call::AppError(-100), "{req}");
    }
    // A bad request never opened a transaction: a write still works.
    e.tpl("ok", "Ok", "ok")?;
    Ok(())
}

#[test]
fn category_is_capped_at_200_characters() -> Res<()> {
    let e = env("category_cap")?;
    let long = "c".repeat(201);
    let r =
        e.call(json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":"B","category":long}))?;
    assert_eq!(err_of(&r), E_CATEGORY, "{r}");
    // Characters, not bytes: 200 two-byte letters fit.
    let ok = "đ".repeat(200);
    let r = e.call(json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":"B","category":ok}))?;
    let id = r
        .pointer("/ok/id")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("{r}"))?;
    // The category is checked after the body and before the limit and the conflict.
    let r =
        e.call(json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":"","category":long}))?;
    assert_eq!(err_of(&r), E_BODY, "{r}");
    let r =
        e.call(json!({"op":CREATE,"shortcut":"a","title":"T","bodyText":"B","category":long}))?;
    assert_eq!(err_of(&r), E_CATEGORY, "{r}");
    // Update is capped too, and a rejected update changes nothing.
    let r = e.call(
        json!({"op":UPDATE,"id":id,"shortcut":"a","title":"T","bodyText":"B","category":long}),
    )?;
    assert_eq!(err_of(&r), E_CATEGORY, "{r}");
    let r = e.call(
        json!({"op":UPDATE,"id":id,"shortcut":"a","title":"T","bodyText":"B","category":" Sales "}),
    )?;
    assert_eq!(r.pointer("/ok/category"), Some(&json!("Sales")), "{r}");
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM conversation_quick_templates")?,
        1
    );
    Ok(())
}
