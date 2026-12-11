//! The Rul `db` module (`rul-core/conversations` -> `db.rls`, cap FFI) as a [`CrmBackend`]:
//! every call is one JSON request into the compiled shared object, over a real SQLite file.

use crate::crm_backend::{CrmBackend, Guard, PageOut};
use crate::FixtureError;
use rusqlite::Connection;
use rustsale_core::models::Lead;
use rustsale_core::paging::leads::LeadQuery;
use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use tempfile::TempDir;

/// Largest output buffer the host retries with after `OUT_TOO_SMALL` (ABI: cap 16 MiB).
const OUT_CAP_MAX: usize = 16 * 1024 * 1024;

fn core(msg: impl std::fmt::Display) -> FixtureError {
    FixtureError::Core(msg.to_string())
}

/// Compiles `db.rls` once and loads one shared object per database.
pub struct Rul {
    image: Image,
}

impl Rul {
    pub fn new() -> Result<Self, FixtureError> {
        let text = db::module().map_err(core)?.render().map_err(core)?;
        Ok(Self {
            image: compile_db(&text).map_err(core)?,
        })
    }
}

/// An open database: its shared object, file and SQLite handle.
pub struct RulDb {
    lib: Loaded,
    path: PathBuf,
    h: i64,
}

/// One request into the shared object; `Ok` carries the JSON answer (`{"ok":..}` / `{"err":..}`).
fn raw(lib: &Loaded, req: &Value) -> Result<Value, String> {
    let bytes = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    // `db.*` ops are exported as `rustsale_db_exec`, every other op as `rustsale_crm_exec`.
    let is_db = req
        .get("op")
        .and_then(Value::as_str)
        .is_some_and(|op| op.starts_with("db."));
    let mut cap = 65_536;
    loop {
        let answer = if is_db {
            lib.db(&bytes, cap)
        } else {
            lib.crm(&bytes, cap)
        };
        match answer.map_err(|e| e.to_string())? {
            Call::Ok(b) => return serde_json::from_slice(&b).map_err(|e| e.to_string()),
            Call::AppError(-102) if cap < OUT_CAP_MAX => cap = (cap * 4).min(OUT_CAP_MAX),
            other => return Err(format!("{req}: {other:?}")),
        }
    }
}

fn open(lib: &Loaded, path: &str) -> Result<i64, String> {
    let r = raw(lib, &json!({"op":"db.open","path":path}))?;
    r.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("db.open: {r}"))
}

impl RulDb {
    /// `{"ok":v}` -> `Ok(v)`; `{"err":m}` -> `Err(m)`.
    fn call(&self, mut req: Value) -> Result<Value, String> {
        if let Some(obj) = req.as_object_mut() {
            obj.insert("h".to_string(), json!(self.h));
        }
        let ans = raw(&self.lib, &req)?;
        if let Some(e) = ans.get("err") {
            return Err(e.as_str().map_or_else(|| e.to_string(), str::to_string));
        }
        ans.get("ok")
            .cloned()
            .ok_or_else(|| format!("{req}: no ok/err in {ans}"))
    }
}

impl RulDb {
    /// The database file (for read-only schema inspection by a second connection).
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// `db.info`: journal mode, synchronous, foreign keys and the `search_key` flag.
    pub fn info(&self) -> Result<Value, String> {
        self.call(json!({"op":"db.info"}))
    }

    /// `util.lower` (the Rul replacement of the registered `unicode_lower` SQL function).
    pub fn lower(&self, s: &str) -> Result<String, String> {
        let v = self.call(json!({"op":"util.lower","s":s}))?;
        v.as_str()
            .map(str::to_string)
            .ok_or_else(|| format!("lower: {v}"))
    }

    /// `conv.apply`: one normalized message (see `db_conv` for the request shape).
    pub fn conv_apply(&self, msg: Value) -> Result<Value, String> {
        let mut req = msg;
        if let Some(obj) = req.as_object_mut() {
            obj.insert("op".to_string(), json!("conv.apply"));
        }
        self.call(req)
    }

    /// `conv.count`: `SELECT COUNT(*) FROM messages`.
    pub fn conv_count(&self) -> Result<i64, String> {
        let v = self.call(json!({"op":"conv.count"}))?;
        v.as_i64().ok_or_else(|| format!("conv.count: {v}"))
    }

    /// Closes and opens the file again (a second `init_db` of the legacy core).
    pub fn reopen(&mut self) -> Result<(), String> {
        self.call(json!({"op":"db.close"}))?;
        let path = self.path.to_str().ok_or("non-UTF-8 path")?.to_string();
        self.h = open(&self.lib, &path)?;
        Ok(())
    }
}

#[derive(Deserialize)]
struct PageJson {
    items: Vec<Lead>,
    total: u64,
    #[serde(rename = "nextCursor")]
    next_cursor: Option<String>,
}

impl CrmBackend for Rul {
    type Db = RulDb;

    fn new_db(&self) -> Result<(Guard, RulDb), FixtureError> {
        let dir = TempDir::new().map_err(FixtureError::TempDir)?;
        let path = dir.path().join("rustsale-v4-rul-parity.db");
        let path_str = path
            .to_str()
            .ok_or_else(|| core("non-UTF-8 temporary database path"))?
            .to_string();
        let lib = self.image.load(dir.path()).map_err(core)?;
        let h = open(&lib, &path_str).map_err(core)?;
        Ok((Box::new(dir), RulDb { lib, path, h }))
    }

    /// Seeds through a second connection to the same WAL file, then re-opens the Rul handle so the
    /// open-time `search_key` backfill covers the inserted rows.
    fn exec_batch(&self, db: &mut RulDb, sql: &str) -> Result<(), FixtureError> {
        db.call(json!({"op":"db.close"})).map_err(core)?;
        {
            let conn = Connection::open(&db.path)?;
            rustsale_core::db::register_sql_functions(&conn)?;
            conn.execute_batch(sql)?;
        }
        let path = db
            .path
            .to_str()
            .ok_or_else(|| core("non-UTF-8 path"))?
            .to_string();
        db.h = open(&db.lib, &path).map_err(core)?;
        Ok(())
    }

    fn validate_currency(&self, db: &mut RulDb, raw: Option<&str>) -> Result<String, String> {
        let v = db.call(json!({"op":"leads.validateCurrency","currency":raw}))?;
        v.as_str()
            .map(str::to_string)
            .ok_or_else(|| format!("currency: {v}"))
    }

    fn like_pattern(&self, db: &mut RulDb, raw: &str) -> String {
        match db.call(json!({"op":"util.likePattern","s":raw})) {
            Ok(Value::String(s)) => s,
            Ok(other) => format!("<unexpected {other}>"),
            Err(e) => format!("<error {e}>"),
        }
    }

    fn add_lead(
        &self,
        db: &mut RulDb,
        name: String,
        company: String,
        status: String,
        value: f64,
        owner: String,
        email: String,
        phone: String,
        about: Option<String>,
        address: Option<String>,
        currency: Option<String>,
    ) -> Result<i32, String> {
        let v = db.call(
            json!({"op":"leads.create","name":name,"company":company,"status":status,
            "value":value,"owner":owner,"email":email,"phone":phone,"about":about,
            "address":address,"currency":currency}),
        )?;
        v.as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .ok_or_else(|| format!("create id: {v}"))
    }

    fn get_lead(&self, db: &mut RulDb, id: i32) -> Result<Lead, String> {
        let v = db.call(json!({"op":"leads.get","id":id}))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }

    fn list_leads(&self, db: &mut RulDb) -> Result<Vec<Lead>, String> {
        let v = db.call(json!({"op":"leads.listAll"}))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }

    fn update_lead(
        &self,
        db: &mut RulDb,
        id: i32,
        name: String,
        company: String,
        status: String,
        value: f64,
        owner: String,
        email: String,
        phone: String,
        about: Option<String>,
        address: Option<String>,
        currency: Option<String>,
    ) -> Result<(), String> {
        db.call(
            json!({"op":"leads.update","id":id,"name":name,"company":company,"status":status,
            "value":value,"owner":owner,"email":email,"phone":phone,"about":about,
            "address":address,"currency":currency}),
        )
        .map(|_| ())
    }

    fn update_status(&self, db: &mut RulDb, id: i32, status: String) -> Result<(), String> {
        db.call(json!({"op":"leads.updateStatus","id":id,"status":status}))
            .map(|_| ())
    }

    fn page(
        &self,
        db: &mut RulDb,
        query: &LeadQuery,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<PageOut, String> {
        let q = serde_json::to_value(query).map_err(|e| e.to_string())?;
        let v = db.call(json!({"op":"leads.page","query":q,"cursor":cursor,"limit":limit}))?;
        let p: PageJson = serde_json::from_value(v).map_err(|e| e.to_string())?;
        Ok(PageOut {
            items: p.items,
            total: p.total,
            next_cursor: p.next_cursor,
        })
    }

    fn owners(&self, db: &mut RulDb) -> Result<Vec<String>, String> {
        let v = db.call(json!({"op":"leads.owners"}))?;
        serde_json::from_value(v).map_err(|e| e.to_string())
    }
}
