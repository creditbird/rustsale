//! RS-V4 #176 (W4-rul, first slice): the template operations of the `db` module against a real
//! SQLite file: message templates, their folders, email templates and SMTP accounts
//! (`templates.*`). Rules and error texts are the v3 ones (`rustsale-core` `db.rs` /
//! `commands.rs`). SMTP passwords in this file are dummy values.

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
        Self(std::env::temp_dir().join(format!("rsv4-tpl-{tag}-{}.db", std::process::id())))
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

    /// The message template `name`s of a `templates.list` call, in order.
    fn names(&self, filter: Value) -> Res<Vec<String>> {
        Ok(self
            .rows("templates.list", filter)?
            .iter()
            .filter_map(|x| x.get("name").and_then(Value::as_str).map(str::to_owned))
            .collect())
    }

    /// A message template with `name`, `channel`, `content` and the extra members.
    fn tpl(&self, name: &str, channel: &str, extra: Value) -> Res<i64> {
        let mut req = json!({"name":name,"channel":channel,"content":format!("body of {name}")});
        if let (Some(o), Some(more)) = (req.as_object_mut(), extra.as_object()) {
            for (k, v) in more {
                o.insert(k.clone(), v.clone());
            }
        }
        self.make("templates.createTemplate", req)
    }
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

const E_CHANNEL: &str =
    "invalid template channel: expected one of zalo, whatsapp, messenger, facebook, email";

fn text(v: &Value, key: &str) -> Res<String> {
    Ok(v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} in {v}"))?
        .to_owned())
}

#[test]
fn email_templates_crud_and_order() -> Res<()> {
    let e = env("email")?;
    assert!(e.rows("templates.emailTemplates", json!({}))?.is_empty());
    let a = e.make(
        "templates.createEmailTemplate",
        json!({"name":"Chào","subject":"Xin chào","content":"Nội dung A"}),
    )?;
    let b = e.make(
        "templates.createEmailTemplate",
        json!({"name":"Báo giá","subject":"Giá","content":"Nội dung B"}),
    )?;
    assert!(b > a);
    let rows = e.rows("templates.emailTemplates", json!({}))?;
    let ids: Vec<i64> = rows.iter().filter_map(|r| r["id"].as_i64()).collect();
    assert_eq!(ids, vec![a, b]);
    let first = rows.first().ok_or("first")?;
    assert_eq!(first["name"], json!("Chào"));
    assert_eq!(first["subject"], json!("Xin chào"));
    assert_eq!(first["content"], json!("Nội dung A"));
    assert!(text(first, "created_at")?.ends_with('Z'));

    let r = e.call(json!({"op":"templates.updateEmailTemplate","id":a,"name":"Chào 2","subject":"S2","content":"C2"}))?;
    assert_eq!(r, json!({"ok":true}));
    let rows = e.rows("templates.emailTemplates", json!({}))?;
    assert_eq!(rows.first().ok_or("row")?["name"], json!("Chào 2"));

    let r = e.call(json!({"op":"templates.deleteEmailTemplate","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(e.rows("templates.emailTemplates", json!({}))?.len(), 1);

    for op in [
        "templates.updateEmailTemplate",
        "templates.deleteEmailTemplate",
    ] {
        let r = e.call(json!({"op":op,"id":9999,"name":"n","subject":"s","content":"c"}))?;
        assert_eq!(err_of(&r), "email template 9999 not found", "{op}");
    }
    Ok(())
}

#[test]
fn template_create_and_reply_shape() -> Res<()> {
    let e = env("create")?;
    let folder = e.make(
        "templates.createFolder",
        json!({"name":"Bán hàng","color":"#ff0000"}),
    )?;
    let id = e.tpl(
        "Chào",
        "zalo",
        json!({"folder_id":folder,"stage":"new","subject":"S","media_url":"https://x.test/a.png","ai_prompt":"p","tags_json":"[\"vip\"]"}),
    )?;
    let rows = e.rows("templates.list", json!({}))?;
    let t = rows.first().ok_or("row")?;
    assert_eq!(t["id"], json!(id));
    assert_eq!(t["folder_id"], json!(folder));
    assert_eq!(t["name"], json!("Chào"));
    assert_eq!(t["channel"], json!("zalo"));
    assert_eq!(t["stage"], json!("new"));
    assert_eq!(t["subject"], json!("S"));
    assert_eq!(t["content"], json!("body of Chào"));
    assert_eq!(t["media_url"], json!("https://x.test/a.png"));
    assert_eq!(t["ai_prompt"], json!("p"));
    assert_eq!(t["tags_json"], json!("[\"vip\"]"));
    assert_eq!(t["usage_count"], json!(0));
    assert_eq!(t["last_used_at"], Value::Null);
    assert!(text(t, "created_at")?.ends_with('Z'));
    assert_eq!(t["created_at"], t["updated_at"]);

    // Optional members are null when absent.
    let bare = e.tpl("Trần", "email", json!({}))?;
    let rows = e.rows("templates.list", json!({}))?;
    let t = rows.iter().find(|r| r["id"] == json!(bare)).ok_or("bare")?;
    for k in [
        "folder_id",
        "stage",
        "subject",
        "media_url",
        "ai_prompt",
        "tags_json",
    ] {
        assert_eq!(t[k], Value::Null, "{k}");
    }
    Ok(())
}

#[test]
fn channel_is_validated_and_a_rejected_write_leaves_nothing() -> Res<()> {
    let e = env("channel")?;
    let r =
        e.call(json!({"op":"templates.createTemplate","name":"n","channel":"sms","content":"c"}))?;
    assert_eq!(err_of(&r), E_CHANNEL);
    // The check is case-sensitive like v3: `Zalo` is not a stored channel.
    let r =
        e.call(json!({"op":"templates.createTemplate","name":"n","channel":"Zalo","content":"c"}))?;
    assert_eq!(err_of(&r), E_CHANNEL);
    assert_eq!(e.scalar("SELECT COUNT(*) FROM templates")?, 0);

    for ch in ["zalo", "whatsapp", "messenger", "facebook", "email"] {
        e.tpl(&format!("t-{ch}"), ch, json!({}))?;
    }
    assert_eq!(e.scalar("SELECT COUNT(*) FROM templates")?, 5);

    let id = e.tpl("keep", "zalo", json!({}))?;
    let r = e.call(
        json!({"op":"templates.updateTemplate","id":id,"name":"x","channel":"sms","content":"c"}),
    )?;
    assert_eq!(err_of(&r), E_CHANNEL);
    let rows = e.rows("templates.list", json!({"search_query":"keep"}))?;
    let t = rows.first().ok_or("keep")?;
    assert_eq!(t["name"], json!("keep"));
    assert_eq!(t["channel"], json!("zalo"));
    Ok(())
}

#[test]
fn list_filters() -> Res<()> {
    let e = env("filters")?;
    let f1 = e.make("templates.createFolder", json!({"name":"A"}))?;
    let f2 = e.make("templates.createFolder", json!({"name":"B"}))?;
    e.tpl(
        "one",
        "zalo",
        json!({"folder_id":f1,"stage":"new","tags_json":"[\"vip\"]"}),
    )?;
    e.tpl(
        "two",
        "email",
        json!({"folder_id":f2,"stage":"won","subject":"hello"}),
    )?;
    e.tpl("three", "zalo", json!({"stage":"new"}))?;
    e.tpl("four", "facebook", json!({}))?;

    let sorted = |mut v: Vec<String>| {
        v.sort();
        v
    };
    let all = sorted(e.names(json!({}))?);
    assert_eq!(all, ["four", "one", "three", "two"]);
    assert_eq!(sorted(e.names(json!({"channel":"all"}))?), all);
    assert_eq!(sorted(e.names(json!({"channel":"  "}))?), all);
    assert_eq!(
        sorted(e.names(json!({"channel":"ZALO"}))?),
        ["one", "three"]
    );
    assert_eq!(sorted(e.names(json!({"folder_id":f1}))?), ["one"]);
    assert_eq!(sorted(e.names(json!({"folder_id":-1}))?), ["four", "three"]);
    assert_eq!(sorted(e.names(json!({"folder_id":0}))?), all);
    assert_eq!(sorted(e.names(json!({"unfiled":true}))?), ["four", "three"]);
    assert_eq!(sorted(e.names(json!({"unfiled":false}))?), ["one", "two"]);
    assert_eq!(sorted(e.names(json!({"stage":"new"}))?), ["one", "three"]);
    assert_eq!(sorted(e.names(json!({"stage":"all"}))?), all);
    assert_eq!(sorted(e.names(json!({"search_query":"hello"}))?), ["two"]);
    assert_eq!(
        sorted(e.names(json!({"search_query":"body of th"}))?),
        ["three"]
    );
    assert_eq!(sorted(e.names(json!({"tag":"vip"}))?), ["one"]);
    assert_eq!(sorted(e.names(json!({"tag":"all"}))?), all);
    assert_eq!(
        sorted(e.names(json!({"channel":"zalo","stage":"new","unfiled":true}))?),
        ["three"]
    );
    assert!(e
        .names(json!({"channel":"email","folder_id":f1}))?
        .is_empty());
    Ok(())
}

#[test]
fn list_is_newest_first_and_pages() -> Res<()> {
    let e = env("order")?;
    let ids: Vec<i64> = ["a", "b", "c", "d", "e"]
        .iter()
        .map(|n| e.tpl(n, "zalo", json!({})))
        .collect::<Res<_>>()?;
    // Same-second timestamps: `updated_at DESC, id DESC` falls back to the id. Give `a` a later
    // time and `c` an earlier one to see the timestamp lead.
    e.sql(&format!(
        "UPDATE templates SET updated_at='2030-01-01T00:00:00Z' WHERE id={a}; \
         UPDATE templates SET updated_at='2000-01-01T00:00:00Z' WHERE id={c};",
        a = ids.first().ok_or("a")?,
        c = ids.get(2).ok_or("c")?
    ))?;
    assert_eq!(e.names(json!({}))?, ["a", "e", "d", "b", "c"]);
    assert_eq!(e.names(json!({"limit":2}))?, ["a", "e"]);
    assert_eq!(e.names(json!({"limit":2,"offset":2}))?, ["d", "b"]);
    assert_eq!(e.names(json!({"limit":2,"offset":4}))?, ["c"]);
    assert_eq!(
        e.names(json!({"limit":2,"offset":9}))?,
        Vec::<String>::new()
    );
    assert_eq!(e.names(json!({"limit":0}))?.len(), 5);
    assert_eq!(e.names(json!({"offset":3}))?, ["b", "c"]);
    Ok(())
}

#[test]
fn template_update_delete_and_usage() -> Res<()> {
    let e = env("update")?;
    let id = e.tpl("old", "zalo", json!({"stage":"new"}))?;
    let r = e.call(json!({
        "op":"templates.updateTemplate","id":id,"name":"new","channel":"email","content":"c2","subject":"s2"
    }))?;
    assert_eq!(r, json!({"ok":true}));
    let rows = e.rows("templates.list", json!({}))?;
    let t = rows.first().ok_or("row")?;
    assert_eq!(t["name"], json!("new"));
    assert_eq!(t["channel"], json!("email"));
    assert_eq!(t["subject"], json!("s2"));
    // The v3 update writes every member: a missing optional one becomes null.
    assert_eq!(t["stage"], Value::Null);

    let r = e.call(json!({"op":"templates.incrementUsage","id":id}))?;
    assert_eq!(r, json!({"ok":true}));
    let _ = e.call(json!({"op":"templates.incrementUsage","id":id}))?;
    let rows = e.rows("templates.list", json!({}))?;
    let t = rows.first().ok_or("row")?;
    assert_eq!(t["usage_count"], json!(2));
    assert!(text(t, "last_used_at")?.ends_with('Z'));
    // A missing id is not an error (v3 `increment_template_usage`).
    let r = e.call(json!({"op":"templates.incrementUsage","id":9999}))?;
    assert_eq!(r, json!({"ok":true}));

    let r = e.call(json!({"op":"templates.updateTemplate","id":9999,"name":"n","channel":"zalo","content":"c"}))?;
    assert_eq!(err_of(&r), "template 9999 not found");
    let r = e.call(json!({"op":"templates.deleteTemplate","id":id}))?;
    assert_eq!(r, json!({"ok":true}));
    let r = e.call(json!({"op":"templates.deleteTemplate","id":id}))?;
    assert_eq!(err_of(&r), format!("template {id} not found"));
    assert_eq!(e.scalar("SELECT COUNT(*) FROM templates")?, 0);
    Ok(())
}

#[test]
fn folders_are_sorted_and_delete_unfiles() -> Res<()> {
    let e = env("folders")?;
    let z = e.make("templates.createFolder", json!({"name":"Z"}))?;
    let a2 = e.make(
        "templates.createFolder",
        json!({"name":"A","color":"#00ff00"}),
    )?;
    let a1 = e.make("templates.createFolder", json!({"name":"A"}))?;
    let rows = e.rows("templates.folders", json!({}))?;
    let ids: Vec<i64> = rows.iter().filter_map(|r| r["id"].as_i64()).collect();
    assert_eq!(ids, vec![a2, a1, z]);
    let first = rows.first().ok_or("first")?;
    assert_eq!(first["color"], json!("#00ff00"));
    assert_eq!(rows.get(1).ok_or("second")?["color"], Value::Null);
    assert!(text(first, "updated_at")?.ends_with('Z'));
    assert_eq!(
        e.rows("templates.folders", json!({"limit":1,"offset":1}))?
            .len(),
        1
    );

    let t = e.tpl("filed", "zalo", json!({"folder_id":z}))?;
    let other = e.tpl("other", "zalo", json!({"folder_id":a1}))?;
    let r = e.call(json!({"op":"templates.deleteFolder","id":z}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM templates WHERE id={t} AND folder_id IS NULL"
        ))?,
        1
    );
    assert_eq!(
        e.scalar(&format!("SELECT folder_id FROM templates WHERE id={other}"))?,
        a1
    );
    let r = e.call(json!({"op":"templates.deleteFolder","id":z}))?;
    assert_eq!(err_of(&r), format!("template folder {z} not found"));
    Ok(())
}

fn smtp(extra: Value) -> Value {
    let mut v = json!({
        "op":"templates.saveSmtpServer","name":"Main","host":"smtp.example.test","port":587,
        "username":"user","password":"dummy-pass-1","from_email":"a@example.test",
        "from_name":"Shop","security":"starttls"
    });
    if let (Some(o), Some(more)) = (v.as_object_mut(), extra.as_object()) {
        for (k, val) in more {
            o.insert(k.clone(), val.clone());
        }
    }
    v
}

#[test]
fn smtp_save_update_list_without_password() -> Res<()> {
    let e = env("smtp")?;
    let id = e.make("templates.saveSmtpServer", smtp(json!({})))?;
    let rows = e.rows("templates.smtpAccounts", json!({}))?;
    let s = rows.first().ok_or("row")?;
    assert_eq!(s["id"], json!(id));
    assert_eq!(s["host"], json!("smtp.example.test"));
    assert_eq!(s["port"], json!(587));
    assert_eq!(s["from_email"], json!("a@example.test"));
    assert_eq!(s["security"], json!("starttls"));
    let obj = s.as_object().ok_or("object")?;
    assert!(!obj.contains_key("password"), "{s}");
    assert!(!obj.contains_key("created_at"), "{s}");
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM smtp_servers WHERE created_at <> ''")?,
        1
    );

    // A blank password keeps the stored one.
    let r = e.call(smtp(
        json!({"id":id,"name":"Renamed","password":"  ","port":465}),
    ))?;
    assert_eq!(r, json!({"ok":id}));
    let (name, pass, created) = e.outside(|c| {
        Ok(c.query_row(
            "SELECT name, password, created_at FROM smtp_servers WHERE id = ?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )?)
    })?;
    assert_eq!(name, "Renamed");
    assert_eq!(pass, "dummy-pass-1");
    assert!(created.ends_with('Z'));

    // A new password replaces it.
    let _ = e.call(smtp(json!({"id":id,"password":"dummy-pass-2"})))?;
    let pass = e.outside(|c| {
        Ok(c.query_row(
            "SELECT password FROM smtp_servers WHERE id = ?1",
            [id],
            |r| r.get::<_, String>(0),
        )?)
    })?;
    assert_eq!(pass, "dummy-pass-2");

    let second = e.make("templates.saveSmtpServer", smtp(json!({"name":"Second"})))?;
    assert!(second > id);
    assert_eq!(
        e.rows("templates.smtpAccounts", json!({"limit":1}))?.len(),
        1
    );

    let r = e.call(json!({"op":"templates.deleteSmtpServer","id":id}))?;
    assert_eq!(r, json!({"ok":true}));
    let r = e.call(json!({"op":"templates.deleteSmtpServer","id":id}))?;
    assert_eq!(err_of(&r), format!("SMTP server {id} not found"));
    Ok(())
}

#[test]
fn smtp_rejects_a_bad_port_and_a_missing_id() -> Res<()> {
    let e = env("smtp-bad")?;
    for port in [0, 65_536, -1] {
        let r = e.call(smtp(json!({"port":port})))?;
        assert_eq!(err_of(&r), "port is out of range", "{port}");
    }
    assert_eq!(e.scalar("SELECT COUNT(*) FROM smtp_servers")?, 0);
    let r = e.call(smtp(json!({"id":4242})))?;
    assert_eq!(err_of(&r), "SMTP server 4242 not found");
    assert_eq!(e.scalar("SELECT COUNT(*) FROM smtp_servers")?, 0);
    // The port is checked before the id.
    let r = e.call(smtp(json!({"id":4242,"port":0})))?;
    assert_eq!(err_of(&r), "port is out of range");
    let r = e.call(smtp(json!({"port":65_535})))?;
    assert!(r.get("ok").is_some(), "{r}");
    Ok(())
}

#[test]
fn wrong_typed_requests_are_rejected_before_any_write() -> Res<()> {
    let e = env("types")?;
    let bad = [
        json!({"op":"templates.createTemplate","name":7,"channel":"zalo","content":"c"}),
        json!({"op":"templates.createTemplate","channel":"zalo","content":"c"}),
        json!({"op":"templates.createTemplate","name":"n","channel":"zalo","content":"c","folder_id":"x"}),
        json!({"op":"templates.createTemplate","name":"n","channel":"zalo","content":"c","stage":5}),
        json!({"op":"templates.createEmailTemplate","name":"n","subject":"s"}),
        json!({"op":"templates.createFolder","name":"n","color":3}),
        json!({"op":"templates.deleteTemplate","id":"1"}),
        json!({"op":"templates.updateTemplate","name":"n","channel":"zalo","content":"c"}),
        json!({"op":"templates.saveSmtpServer","name":"n","host":"h","port":"587","from_email":"e"}),
        json!({"op":"templates.saveSmtpServer","name":"n","host":"h","port":587}),
        json!({"op":"templates.list","unfiled":"yes"}),
        json!({"op":"templates.list","limit":"2"}),
        json!({"op":"templates.folders","offset":-1}),
    ];
    for req in bad {
        assert_eq!(e.raw(req.clone())?, Call::AppError(-100), "{req}");
    }
    for table in [
        "templates",
        "template_folders",
        "email_templates",
        "smtp_servers",
    ] {
        assert_eq!(
            e.scalar(&format!("SELECT COUNT(*) FROM {table}"))?,
            0,
            "{table}"
        );
    }
    Ok(())
}

/// The same filters through the v3 reader (`rustsale_core::db::get_templates`).
#[test]
fn list_matches_the_v3_reader() -> Res<()> {
    let e = env("oracle")?;
    let f1 = e.make("templates.createFolder", json!({"name":"A"}))?;
    e.tpl(
        "one",
        "zalo",
        json!({"folder_id":f1,"stage":"new","tags_json":"[\"vip\"]"}),
    )?;
    e.tpl("two", "email", json!({"stage":"won","subject":"hello"}))?;
    e.tpl("three", "zalo", json!({"stage":"new"}))?;
    let cases = [
        (json!({}), rustsale_core::models::TemplateFilter::default()),
        (
            json!({"channel":"zalo"}),
            rustsale_core::models::TemplateFilter {
                channel: Some("zalo".into()),
                ..Default::default()
            },
        ),
        (
            json!({"stage":"new","unfiled":true}),
            rustsale_core::models::TemplateFilter {
                stage: Some("new".into()),
                unfiled: Some(true),
                ..Default::default()
            },
        ),
        (
            json!({"search_query":"hello"}),
            rustsale_core::models::TemplateFilter {
                search_query: Some("hello".into()),
                ..Default::default()
            },
        ),
    ];
    for (req, filter) in cases {
        let ours = e.names(req.clone())?;
        let v3: Vec<String> = e.outside(|c| {
            Ok(rustsale_core::db::get_templates(c, Some(&filter))?
                .into_iter()
                .map(|t| t.name)
                .collect())
        })?;
        assert_eq!(ours, v3, "{req}");
    }
    Ok(())
}
