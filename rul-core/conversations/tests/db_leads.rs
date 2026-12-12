//! RS-V4 #133 A1: the `db` module (`cap FFI`) against a real SQLite file: open (WAL, schema,
//! `search_key`), `leads.*`, and the Vietnamese lowercase against Rust `to_lowercase()`.

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// `v[key] = val` without indexing (the crate denies `clippy::indexing_slicing`).
fn set(v: &mut Value, key: &str, val: Value) {
    if let Some(o) = v.as_object_mut() {
        o.insert(key.to_string(), val);
    }
}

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

fn load() -> Res<Loaded> {
    Ok(image()?.load(&std::env::temp_dir())?)
}

#[derive(Clone, Copy)]
enum Sym {
    Db,
    Crm,
}

fn raw(lib: &Loaded, sym: Sym, req: &Value) -> Res<Call> {
    let bytes = serde_json::to_vec(req)?;
    let mut cap = 65_536;
    loop {
        let r = match sym {
            Sym::Db => lib.db(&bytes, cap)?,
            Sym::Crm => lib.crm(&bytes, cap)?,
        };
        match r {
            Call::AppError(-102) if cap < 1_000_000 => cap = (cap * 4).min(1_000_000),
            other => return Ok(other),
        }
    }
}

fn call(lib: &Loaded, sym: Sym, req: &Value) -> Res<Value> {
    match raw(lib, sym, req)? {
        Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
        other => Err(format!("{req}: {other:?}").into()),
    }
}

struct Tmp(std::path::PathBuf);
impl Tmp {
    fn new(tag: &str) -> Self {
        Self(std::env::temp_dir().join(format!("rsv4-db-{tag}-{}.db", std::process::id())))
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

fn open(lib: &Loaded, t: &Tmp) -> Res<i64> {
    let r = call(lib, Sym::Db, &json!({"op":"db.open","path":t.path()}))?;
    r.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("open: {r}").into())
}

fn lead(name: &str, company: &str, owner: &str, value: f64) -> Value {
    json!({"op":"leads.create","name":name,"company":company,"status":"New","value":value,
           "owner":owner,"email":"a@b.vn","phone":"0900000001"})
}

#[test]
fn open_sets_wal_schema_and_search_key() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("open");
    let h = open(&lib, &t)?;
    let info = call(&lib, Sym::Db, &json!({"op":"db.info","h":h}))?;
    eprintln!("db.info = {info}");
    assert_eq!(info.pointer("/ok/journalMode"), Some(&json!("wal")));
    assert_eq!(info.pointer("/ok/searchKey"), Some(&json!(1)));
    assert_eq!(info.pointer("/ok/foreignKeys"), Some(&json!(1)));
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    // Re-open an existing file: no migration, still WAL.
    let h2 = open(&lib, &t)?;
    let info = call(&lib, Sym::Db, &json!({"op":"db.info","h":h2}))?;
    assert_eq!(info.pointer("/ok/journalMode"), Some(&json!("wal")));
    Ok(())
}

#[test]
fn leads_create_get_update_status_owners() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("crud");
    let h = open(&lib, &t)?;
    let mut req = lead(
        "Nguyễn Văn Á",
        "CÔNG TY Đại Phát",
        "  Trần Thị Bình ",
        1500.5,
    );
    set(&mut req, "h", json!(h));
    let r = call(&lib, Sym::Crm, &req)?;
    let id = r.get("ok").and_then(Value::as_i64).ok_or("create id")?;
    let got = call(&lib, Sym::Crm, &json!({"op":"leads.get","h":h,"id":id}))?;
    eprintln!("get = {got}");
    assert_eq!(got.pointer("/ok/name"), Some(&json!("Nguyễn Văn Á")));
    assert_eq!(got.pointer("/ok/currency"), Some(&json!("VND")));
    assert_eq!(got.pointer("/ok/value"), Some(&json!(1500.5)));
    let upd = call(
        &lib,
        Sym::Crm,
        &json!({"op":"leads.updateStatus","h":h,"id":id,"status":"Won"}),
    )?;
    assert_eq!(upd, json!({"ok": true}));
    let miss = call(
        &lib,
        Sym::Crm,
        &json!({"op":"leads.updateStatus","h":h,"id":9999,"status":"Won"}),
    )?;
    assert_eq!(miss, json!({"err": "lead 9999 not found"}));
    let owners = call(&lib, Sym::Crm, &json!({"op":"leads.owners","h":h}))?;
    assert_eq!(owners, json!({"ok": ["Trần Thị Bình"]}));
    let all = call(&lib, Sym::Crm, &json!({"op":"leads.listAll","h":h}))?;
    assert_eq!(all.pointer("/ok/0/status"), Some(&json!("Won")));
    Ok(())
}

#[test]
fn leads_page_search_sort_and_cursor() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("page");
    let h = open(&lib, &t)?;
    for (n, c, o, v) in [
        ("Đặng Văn An", "Alpha", "Lan", 10.0),
        ("Ân Nguyễn", "Beta", "Lan", 20.0),
        ("Bình Trần", "Gamma", "Mai", 30.0),
        ("Cường Lê", "Delta", "Mai", 40.0),
        ("an 100%_x", "Eps", "Mai", 50.0),
    ] {
        let mut r = lead(n, c, o, v);
        set(&mut r, "h", json!(h));
        call(&lib, Sym::Crm, &r)?;
    }
    // Case-insensitive search; accents in the query are ignored too.
    let p = call(
        &lib,
        Sym::Crm,
        &json!({"op":"leads.page","h":h,"query":{"search":"  ĐẶNG "},"limit":10}),
    )?;
    assert_eq!(p.pointer("/ok/total"), Some(&json!(1)), "{p}");
    // LIKE metacharacters are literals.
    let p = call(
        &lib,
        Sym::Crm,
        &json!({"op":"leads.page","h":h,"query":{"search":"100%_"},"limit":10}),
    )?;
    assert_eq!(p.pointer("/ok/total"), Some(&json!(1)), "{p}");
    // Paging by name: 2 + 2 + 1 with an opaque cursor.
    let mut seen: Vec<String> = Vec::new();
    let mut cursor = Value::Null;
    for _ in 0..5 {
        let mut q = json!({"op":"leads.page","h":h,"query":{"sort":"name"},"limit":2});
        if !cursor.is_null() {
            set(&mut q, "cursor", cursor.clone());
        }
        let p = call(&lib, Sym::Crm, &q)?;
        for it in p
            .pointer("/ok/items")
            .and_then(Value::as_array)
            .ok_or("items")?
        {
            seen.push(
                it.get("name")
                    .and_then(Value::as_str)
                    .ok_or("name")?
                    .to_owned(),
            );
        }
        match p.pointer("/ok/nextCursor") {
            Some(c) if !c.is_null() => cursor = c.clone(),
            _ => break,
        }
    }
    assert_eq!(seen.len(), 5, "{seen:?}");
    // A cursor of another sort is refused.
    let mut q = json!({"op":"leads.page","h":h,"query":{"sort":"company"},"limit":2});
    set(&mut q, "cursor", cursor);
    let r = call(&lib, Sym::Crm, &q)?;
    assert!(
        r.get("err")
            .and_then(Value::as_str)
            .is_some_and(|e| e.starts_with("invalid cursor")),
        "{r}"
    );
    Ok(())
}

/// RS-V4 F1 (PERF-1): every `leads.page` sort, both directions, is served by an index in order:
/// no `USE TEMP B-TREE FOR ORDER BY` (it sorted all of `leads` per page: p99 50 ms at 10k leads).
#[test]
fn leads_page_sorts_use_an_index() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("sortidx");
    let h = open(&lib, &t)?;
    // Enough rows for the planner to care; the plan itself does not depend on them.
    for i in 0..200 {
        let mut r = lead(&format!("Lead {i}"), "Co", "Lan", f64::from(i));
        set(&mut r, "h", json!(h));
        call(&lib, Sym::Crm, &r)?;
    }
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    // Re-open: the indexes are created by `IF NOT EXISTS` on every read-write open.
    let h = open(&lib, &t)?;
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;

    let conn = rusqlite::Connection::open(&t.0)?;
    let have: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_leads_sort_%' ORDER BY name")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let mut want: Vec<String> = db::SORT_INDEXES
        .iter()
        .map(|(n, _)| (*n).to_string())
        .collect();
    want.sort();
    assert_eq!(have, want);

    for sort in [
        "id",
        "name",
        "company",
        "status",
        "value",
        "owner",
        "lastActivity",
    ] {
        for desc in [false, true] {
            let sql = db::leads_page_sql(sort, desc).ok_or("unknown sort")?;
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
            // ?1..?9 NULL (no filter, first page), ?10 the page size.
            let params: Vec<rusqlite::types::Value> = (0..10)
                .map(|i| {
                    if i == 9 {
                        rusqlite::types::Value::Integer(50)
                    } else {
                        rusqlite::types::Value::Null
                    }
                })
                .collect();
            let plan: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(params), |r| {
                    r.get::<_, String>(3)
                })?
                .collect::<Result<_, _>>()?;
            assert!(
                !plan.iter().any(|d| d.contains("TEMP B-TREE")),
                "{sort} desc={desc}: {plan:?}"
            );
            if sort != "id" {
                assert!(
                    plan.iter()
                        .any(|d| d.contains("USING INDEX idx_leads_sort_")),
                    "{sort} desc={desc}: {plan:?}"
                );
            }
        }
    }
    Ok(())
}

/// `util.lower` equals `str::to_lowercase()` for every BMP scalar (single-character strings).
#[test]
fn lower_matches_rust_for_the_bmp() -> Res<()> {
    let lib = load()?;
    let mut bad: Vec<String> = Vec::new();
    for cp in 0u32..=0xFFFF {
        let Some(c) = char::from_u32(cp) else {
            continue;
        };
        if cp == 0 {
            continue;
        }
        let s = c.to_string();
        let r = call(&lib, Sym::Crm, &json!({"op":"util.lower","s":s}))?;
        let want = s.to_lowercase();
        if r.get("ok") != Some(&json!(want)) {
            bad.push(format!("U+{cp:04X} want {want:?} got {r}"));
        }
    }
    assert!(
        bad.is_empty(),
        "{} mismatches, first: {:#?}",
        bad.len(),
        bad.iter().take(40).collect::<Vec<_>>()
    );
    Ok(())
}

/// Creates one lead per name and returns the open handle.
fn seed(lib: &Loaded, h: i64, names: &[&str]) -> Res<()> {
    for n in names {
        let mut r = lead(n, "Co", "Owner", 1.0);
        set(&mut r, "h", json!(h));
        call(lib, Sym::Crm, &r)?;
    }
    Ok(())
}

fn page_total(lib: &Loaded, h: i64, search: &str) -> Res<i64> {
    let p = call(
        lib,
        Sym::Crm,
        &json!({"op":"leads.page","h":h,"query":{"search":search},"limit":10}),
    )?;
    p.pointer("/ok/total")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("page: {p}").into())
}

/// RS #248: typing without accents finds accented names, and typing accents finds them too.
#[test]
fn leads_page_search_ignores_accents() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("fold");
    let h = open(&lib, &t)?;
    seed(&lib, h, &["Nguyễn Văn An", "Trần Thị Đào", "Lê Văn Đức"])?;
    for (q, want) in [
        ("nguyen", 1),
        ("NGUYỄN", 1),
        ("nguyen van", 1),
        ("tran thi dao", 1),
        ("Trần Thị Đào", 1),
        ("dao", 1),
        ("đào", 1),
        ("le van duc", 1),
        ("ĐỨC", 1),
        ("duc", 1),
        ("van", 2),
        ("khong co", 0),
    ] {
        assert_eq!(page_total(&lib, h, q)?, want, "query {q:?}");
    }
    Ok(())
}

/// A decomposed name (base letters plus combining marks) is found by the plain-ASCII query.
#[test]
fn leads_page_search_folds_combining_marks() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("combining");
    let h = open(&lib, &t)?;
    seed(&lib, h, &["Nguye\u{302}\u{303}n Va\u{306}n An"])?;
    assert_eq!(page_total(&lib, h, "nguyen van an")?, 1);
    assert_eq!(page_total(&lib, h, "Nguyễn")?, 1);
    Ok(())
}

/// Every letter the worker folds is found by the query the native core folds it to, both ways.
///
/// One table, one lead per letter, each with its own index in the name (`k003Ảk`), so a query matches
/// exactly the lead of its own letter (exactly 1) and no lead is ever deleted. (The first version cleared
/// the table with a second SQLite connection opened in the test process; that connection did not see the
/// worker's rows, the delete removed nothing, and the counts grew letter by letter.)
#[test]
fn worker_fold_matches_the_core_fold() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("corefold");
    let h = open(&lib, &t)?;
    let letters: Vec<char> = db::FOLD_GROUPS
        .iter()
        .flat_map(|(_, chars)| chars.chars())
        .chain("ĐÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴ".chars())
        .collect();
    let names: Vec<String> = letters
        .iter()
        .enumerate()
        .map(|(i, c)| format!("k{i:03}{c}k"))
        .collect();
    for name in &names {
        seed(&lib, h, &[name])?;
    }
    // Every mismatch is collected, so one failure lists all the letters that differ.
    let mut bad: Vec<String> = Vec::new();
    for name in &names {
        let folded = rustsale_core::db::fold_search(name);
        assert!(folded.is_ascii(), "core fold of {name:?} is {folded:?}");
        let by_folded = page_total(&lib, h, &folded)?;
        let by_name = page_total(&lib, h, name)?;
        if by_folded != 1 || by_name != 1 {
            bad.push(format!(
                "{name:?}: by {folded:?} -> {by_folded}, by itself -> {by_name} (want 1 and 1)"
            ));
        }
    }
    assert!(
        bad.is_empty(),
        "worker fold differs from the core fold:\n{}",
        bad.join("\n")
    );
    Ok(())
}

/// RS-V4 #265: `util.likePattern` is `rustsale_core::paging::like_pattern`, which folds the text (`fold_search`, #250):
/// accents and case are gone, `%`, `_` and `\` are escaped.
#[test]
fn like_pattern_matches_the_core() -> Res<()> {
    let lib = load()?;
    for raw in [
        "100%",
        "vip_tier",
        "a\\b",
        "  ÁNH_DƯƠNG%  ",
        "Nguyễn Văn Đạt",
        "",
        "   ",
        "ABC xyz",
    ] {
        let reply = call(&lib, Sym::Crm, &json!({"op":"util.likePattern","s":raw}))?;
        let want = rustsale_core::paging::like_pattern(raw);
        assert_eq!(
            reply.get("ok").and_then(Value::as_str),
            Some(want.as_str()),
            "pattern of {raw:?}"
        );
    }
    Ok(())
}

/// `leads.update` rewrites the search key: the old name stops matching, the new one (typed with or
/// without accents) matches.
#[test]
fn leads_update_rewrites_the_search_key() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("upd");
    let h = open(&lib, &t)?;
    let mut req = lead("Nguyễn Văn An", "Co", "Owner", 1.0);
    set(&mut req, "h", json!(h));
    let r = call(&lib, Sym::Crm, &req)?;
    let id = r.get("ok").and_then(Value::as_i64).ok_or("create id")?;
    assert_eq!(page_total(&lib, h, "nguyen")?, 1);
    let upd = call(
        &lib,
        Sym::Crm,
        &json!({"op":"leads.update","h":h,"id":id,"name":"Trần Thị Đào","company":"Co","status":"New",
                "value":1.0,"owner":"Owner","email":"a@b.vn","phone":"0900000001"}),
    )?;
    assert_eq!(upd, json!({"ok": true}));
    assert_eq!(page_total(&lib, h, "nguyen")?, 0);
    assert_eq!(page_total(&lib, h, "Nguyễn")?, 0);
    assert_eq!(page_total(&lib, h, "tran thi dao")?, 1);
    assert_eq!(page_total(&lib, h, "Đào")?, 1);
    Ok(())
}

/// The other direction: every letter the native core folds (found by walking the whole BMP, not by
/// reading the worker's own table) is in `FOLD_GROUPS` under the same ASCII letter, and the worker finds
/// it, in lower and upper case, by that letter. A letter added to the core's table but not to
/// `FOLD_GROUPS` fails here.
#[test]
fn every_core_fold_is_known_to_the_worker() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("coreall");
    let h = open(&lib, &t)?;
    let core_letters: Vec<char> = (0u32..=0xFFFF)
        .filter_map(char::from_u32)
        .filter(|c| {
            let s = c.to_string();
            rustsale_core::ai::intent::remove_vietnamese_accents(&s) != s
        })
        .collect();
    // 67 lower-case Vietnamese letters at the time of writing; a floor, so a short walk cannot pass.
    assert!(
        core_letters.len() >= 60,
        "walked {} letters",
        core_letters.len()
    );
    let conn = rusqlite::Connection::open(&t.0)?;
    for c in &core_letters {
        let base = rustsale_core::ai::intent::remove_vietnamese_accents(&c.to_string());
        let listed = db::FOLD_GROUPS
            .iter()
            .any(|(b, chars)| b.to_string() == base && chars.contains(*c));
        assert!(
            listed,
            "{c:?} folds to {base:?} in the core but is not in FOLD_GROUPS"
        );
        let mut variants = vec![c.to_string()];
        let upper = c.to_uppercase().to_string();
        if upper != c.to_string() {
            variants.push(upper);
        }
        for v in variants {
            let name = format!("zz{v}zz");
            seed(&lib, h, &[&name])?;
            let folded = rustsale_core::db::fold_search(&name);
            assert_eq!(folded, format!("zz{base}zz"), "core fold of {name:?}");
            assert_eq!(page_total(&lib, h, &folded)?, 1, "{name:?} by {folded:?}");
            conn.execute("DELETE FROM leads", [])?;
        }
    }
    Ok(())
}

/// More rows than one back-fill batch (1000) are rebuilt in several commits, and none stays `NULL`.
#[test]
fn open_rebuilds_keys_across_several_batches() -> Res<()> {
    const ROWS: i64 = 2_300;
    let lib = load()?;
    let t = Tmp::new("batches");
    let h = open(&lib, &t)?;
    for i in 0..ROWS {
        seed(&lib, h, &[&format!("Nguyễn Văn {i}")])?;
    }
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    {
        // Back to the old shape: no marker, so open clears every key and the back-fill rebuilds them.
        let conn = rusqlite::Connection::open(&t.0)?;
        conn.execute("UPDATE leads SET search_key = lower(name)", [])?;
        conn.execute("DELETE FROM app_metadata WHERE key = 'search_key_fold'", [])?;
    }
    let h = open(&lib, &t)?;
    assert_eq!(
        page_total(&lib, h, "nguyen van")?,
        ROWS,
        "every row found without accents"
    );
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    let conn = rusqlite::Connection::open(&t.0)?;
    let empty: i64 = conn.query_row(
        "SELECT count(*) FROM leads WHERE search_key IS NULL",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(empty, 0);
    Ok(())
}

/// A database written before accent folding (plain lower-case keys, no marker) is rebuilt at open.
#[test]
fn open_rebuilds_old_search_keys_once() -> Res<()> {
    let lib = load()?;
    let t = Tmp::new("migrate");
    let h = open(&lib, &t)?;
    seed(&lib, h, &["Nguyễn Văn An"])?;
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    {
        // Put the file back in its old shape: plain lower-case key, no marker.
        let conn = rusqlite::Connection::open(&t.0)?;
        conn.execute("UPDATE leads SET search_key = lower(name)", [])?;
        conn.execute("DELETE FROM app_metadata WHERE key = 'search_key_fold'", [])?;
    }
    let h = open(&lib, &t)?;
    assert_eq!(page_total(&lib, h, "nguyen")?, 1, "rebuilt on open");
    call(&lib, Sym::Db, &json!({"op":"db.close","h":h}))?;
    let conn = rusqlite::Connection::open(&t.0)?;
    let marker: i64 = conn.query_row(
        "SELECT count(*) FROM app_metadata WHERE key = 'search_key_fold'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(marker, 1);
    // A second open keeps the rebuilt key (no second wipe is needed).
    let key: String = conn.query_row("SELECT search_key FROM leads", [], |r| r.get(0))?;
    assert!(key.starts_with("nguyen van an"), "{key}");
    Ok(())
}
