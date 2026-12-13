//! RS-V4 #181 (W7-rul, slice 1): the scraper job ops (`googleMaps.listJobs`, `getJob`, `deleteJob`)
//! and the administrative catalog ops (`googleMapsMore.countryStatus`, `areas`, `searchAreas`) of
//! the `db` module against real SQLite files holding the v3 tables.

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
        Self(std::env::temp_dir().join(format!("rsv4-scr-{tag}-{}.db", std::process::id())))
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
}

const JOBS_DDL: &str = "CREATE TABLE IF NOT EXISTS google_maps_scrape_jobs (
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, keyword TEXT NOT NULL, location TEXT, bbox_json TEXT,
    step_km REAL, headless INTEGER NOT NULL CHECK (headless IN (0, 1)),
    profile_dir TEXT NOT NULL DEFAULT '', blocked_url TEXT, status TEXT NOT NULL, stage TEXT NOT NULL,
    total_units INTEGER NOT NULL DEFAULT 0, processed_units INTEGER NOT NULL DEFAULT 0,
    failed_units INTEGER NOT NULL DEFAULT 0, businesses_discovered INTEGER NOT NULL DEFAULT 0,
    businesses_qualified INTEGER NOT NULL DEFAULT 0, leads_created INTEGER NOT NULL DEFAULT 0,
    last_error_kind TEXT, last_error_message TEXT, action_required TEXT,
    event_sequence INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
    run_generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, started_at TEXT,
    updated_at TEXT NOT NULL, completed_at TEXT,
    coverage_truncated INTEGER NOT NULL DEFAULT 0 CHECK (coverage_truncated IN (0, 1)),
    owner_id TEXT, heartbeat_at TEXT);";

const CATALOG_DDL: &str = "CREATE TABLE administrative_catalog_countries (
    country_code TEXT PRIMARY KEY, state TEXT NOT NULL, fetched_at TEXT, source_updated_at TEXT,
    record_count INTEGER NOT NULL DEFAULT 0, source_url TEXT, last_error TEXT,
    min_lat REAL, max_lat REAL, min_lng REAL, max_lng REAL, updated_at TEXT NOT NULL);
CREATE TABLE administrative_catalog_areas (
    geoname_id INTEGER PRIMARY KEY, country_code TEXT NOT NULL, parent_id INTEGER, name TEXT NOT NULL,
    ascii_name TEXT NOT NULL, alternate_names TEXT NOT NULL, feature_code TEXT NOT NULL,
    administrative_level INTEGER, kind TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL,
    population INTEGER NOT NULL, modification_date TEXT NOT NULL, canonical_path TEXT NOT NULL,
    search_text TEXT NOT NULL);";

/// `v[k]` without indexing (`Null` when absent).
fn at<'a>(v: &'a Value, k: &str) -> &'a Value {
    v.get(k).unwrap_or(&Value::Null)
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

fn job(id: &str, status: &str, created: &str) -> String {
    format!(
        "INSERT INTO google_maps_scrape_jobs (id, mode, keyword, location, bbox_json, step_km, headless, \
status, stage, total_units, created_at, updated_at, coverage_truncated) VALUES ('{id}', 'area', 'cafe', 'Hà Nội', \
'[1.5,2.5,3.5,4.5]', 2.5, 1, '{status}', 'discovery', 7, '{created}', '{created}', 0);"
    )
}

#[test]
fn jobs_list_get_and_delete_match_v3() -> Res<()> {
    let e = env("jobs")?;
    e.sql(JOBS_DDL)?;
    assert!(e.rows("googleMaps.listJobs", json!({}))?.is_empty());
    for (id, st, at) in [
        ("j1", "completed", "2026-12-01T00:00:00Z"),
        ("j2", "running", "2026-12-02T00:00:00Z"),
        ("j3", "queued", "2026-12-02T00:00:00Z"),
    ] {
        e.sql(&job(id, st, at))?;
    }
    // Newest first, then id descending.
    let ids = |rows: &[Value]| -> Vec<String> {
        rows.iter()
            .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect()
    };
    let all = e.rows("googleMaps.listJobs", json!({}))?;
    assert_eq!(ids(&all), ["j3", "j2", "j1"]);
    assert_eq!(
        ids(&e.rows("googleMaps.listJobs", json!({"limit":2}))?),
        ["j3", "j2"]
    );
    assert_eq!(
        ids(&e.rows("googleMaps.listJobs", json!({"limit":2,"offset":2}))?),
        ["j1"]
    );
    assert_eq!(
        ids(&e.rows("googleMaps.listJobs", json!({"limit":0}))?).len(),
        3
    );

    let got = e.call(json!({"op":"googleMaps.getJob","job_id":"j1"}))?;
    let want = json!({"ok":{
        "id":"j1","mode":"area","keyword":"cafe","location":"Hà Nội","bbox":[1.5,2.5,3.5,4.5],
        "step_km":2.5,"headless":true,"profile_dir":"","blocked_url":null,"status":"completed",
        "stage":"discovery","total_units":7,"processed_units":0,"failed_units":0,
        "businesses_discovered":0,"businesses_qualified":0,"leads_created":0,"last_error_kind":null,
        "last_error_message":null,"action_required":null,"event_sequence":0,"version":0,
        "run_generation":0,"created_at":"2026-12-01T00:00:00Z","started_at":null,
        "updated_at":"2026-12-01T00:00:00Z","completed_at":null,"coverage_truncated":false}});
    assert_eq!(got, want);
    let r = e.call(json!({"op":"googleMaps.getJob","job_id":"nope"}))?;
    assert_eq!(err_of(&r), "scrape job nope was not found");

    // Delete: terminal only, missing and active are refused and change nothing.
    let r = e.call(json!({"op":"googleMaps.deleteJob","job_id":"j2"}))?;
    assert_eq!(err_of(&r), "only terminal jobs can be deleted");
    let r = e.call(json!({"op":"googleMaps.deleteJob","job_id":"nope"}))?;
    assert_eq!(err_of(&r), "scrape job nope was not found");
    assert_eq!(e.scalar("SELECT count(*) FROM google_maps_scrape_jobs")?, 3);
    let r = e.call(json!({"op":"googleMaps.deleteJob","job_id":"j1"}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(e.scalar("SELECT count(*) FROM google_maps_scrape_jobs")?, 2);

    // A wrong-typed request is -100.
    assert_eq!(
        e.raw(json!({"op":"googleMaps.getJob","job_id":5}))?,
        Call::AppError(-100)
    );
    Ok(())
}

fn area(
    id: i64,
    parent: Option<i64>,
    name: &str,
    kind: &str,
    level: Option<i64>,
    pop: i64,
    path: &str,
) -> String {
    let parent = parent.map_or("NULL".to_owned(), |p| p.to_string());
    let level = level.map_or("NULL".to_owned(), |l| l.to_string());
    let search = format!("{name}\n{name}\n\n{path}").to_lowercase();
    format!(
        "INSERT INTO administrative_catalog_areas VALUES ({id}, 'VN', {parent}, '{name}', '{name}', '', 'ADM1', \
{level}, '{kind}', 10.5, 106.25, {pop}, '2026-01-01', '{path}', '{search}');"
    )
}

#[test]
fn catalog_status_areas_and_search_match_v3() -> Res<()> {
    let e = env("catalog")?;
    e.sql(CATALOG_DDL)?;
    let r = e.call(json!({"op":"googleMapsMore.countryStatus","country_code":" vn "}))?;
    assert_eq!(
        r,
        json!({"ok":{"country_code":"VN","state":"not_loaded","fetched_at":null,
            "source_updated_at":null,"record_count":0,"source_url":null,"last_error":null,"bbox":null}})
    );
    e.sql(
        "INSERT INTO administrative_catalog_countries VALUES ('VN','ready','2026-12-01T00:00:00Z',NULL,3,'http://x',NULL,8.5,23.5,102.0,110.0,'2026-12-01T00:00:00Z');",
    )?;
    let r = e.call(json!({"op":"googleMapsMore.countryStatus","country_code":"VN"}))?;
    assert_eq!(
        r,
        json!({"ok":{"country_code":"VN","state":"ready","fetched_at":"2026-12-01T00:00:00Z",
            "source_updated_at":null,"record_count":3,"source_url":"http://x","last_error":null,
            "bbox":[8.5,23.5,102.0,110.0]}})
    );
    let r = e.call(json!({"op":"googleMapsMore.countryStatus","country_code":"VNM"}))?;
    assert_eq!(err_of(&r), "country code must be a two-letter ISO code");

    e.sql(
        &[
            area(
                1,
                None,
                "Hanoi",
                "administrative",
                Some(1),
                100,
                "Vietnam / Hanoi",
            ),
            area(
                2,
                Some(1),
                "Ba Dinh",
                "administrative",
                Some(2),
                50,
                "Vietnam / Hanoi / Ba Dinh",
            ),
            area(
                3,
                Some(1),
                "Hanoi Old Quarter",
                "populated_place",
                None,
                80,
                "Vietnam / Hanoi / Hanoi Old Quarter",
            ),
        ]
        .concat(),
    )?;
    let roots = e.rows("googleMapsMore.areas", json!({"country_code":"vn"}))?;
    assert_eq!(roots.len(), 1);
    let root = roots.first().ok_or("root")?;
    assert_eq!(*at(root, "geoname_id"), json!(1));
    assert_eq!(*at(root, "parent_id"), Value::Null);
    assert_eq!(*at(root, "kind"), json!("administrative"));
    assert_eq!(*at(root, "has_children"), json!(true));
    assert_eq!(*at(root, "administrative_level"), json!(1));
    // Children: administrative first, then the populated place.
    let kids = e.rows(
        "googleMapsMore.areas",
        json!({"country_code":"VN","parent_id":1}),
    )?;
    let kid_ids: Vec<i64> = kids
        .iter()
        .filter_map(|k| at(k, "geoname_id").as_i64())
        .collect();
    assert_eq!(kid_ids, [2, 3]);
    assert_eq!(
        *at(kids.first().ok_or("kid")?, "has_children"),
        json!(false)
    );
    assert_eq!(
        e.rows(
            "googleMapsMore.areas",
            json!({"country_code":"VN","parent_id":1,"limit":1,"offset":1})
        )?
        .len(),
        1
    );
    let r = e.call(json!({"op":"googleMapsMore.areas","country_code":"VN","limit":501}))?;
    assert_eq!(
        err_of(&r),
        "administrative catalog result limit must be between 1 and 500"
    );

    // Search: exact name first, then administrative, then population; `%` and `_` are literal.
    let hits = e.rows(
        "googleMapsMore.searchAreas",
        json!({"country_code":"VN","query":" HANOI "}),
    )?;
    let hit_ids: Vec<i64> = hits
        .iter()
        .filter_map(|k| at(k, "geoname_id").as_i64())
        .collect();
    assert_eq!(hit_ids, [1, 2, 3]);
    assert!(e
        .rows(
            "googleMapsMore.searchAreas",
            json!({"country_code":"VN","query":"   "})
        )?
        .is_empty());
    assert!(e
        .rows(
            "googleMapsMore.searchAreas",
            json!({"country_code":"VN","query":"%"})
        )?
        .is_empty());
    let r = e.call(
        json!({"op":"googleMapsMore.searchAreas","country_code":"VN","query":"x".repeat(201)}),
    )?;
    assert_eq!(
        err_of(&r),
        "administrative catalog query exceeds 200 characters"
    );
    Ok(())
}

#[test]
fn preset_provinces_and_countries_serve_the_v3_static_data() -> Res<()> {
    let e = env("static")?;
    let p = e.call(json!({"op":"googleMapsMore.presetProvinces"}))?;
    let map = p
        .get("ok")
        .and_then(Value::as_object)
        .ok_or_else(|| format!("provinces: {p}"))?;
    assert_eq!(map.len(), 63);
    let hn = map.get("Thành phố Hà Nội").ok_or("Hà Nội")?;
    assert_eq!(
        hn,
        &json!({"minLat":20.58,"maxLat":21.36,"minLng":105.28,"maxLng":106.03})
    );
    // An integer bound stays an integer, as in the v3 `json!` literal.
    let vt = map.get("Tỉnh Bà Rịa - Vũng Tàu").ok_or("Vũng Tàu")?;
    assert_eq!(*at(vt, "minLng"), json!(107));

    let c = e.rows("googleMapsMore.countries", json!({}))?;
    assert!(c.len() >= 249, "got {} countries", c.len());
    let first = c.first().ok_or("first")?;
    assert_eq!(*at(first, "code"), json!("AF"));
    assert_eq!(*at(first, "iso3"), json!("AFG"));
    assert_eq!(*at(first, "name"), json!("Afghanistan"));
    assert_eq!(*at(first, "capital"), json!("Kabul"));
    assert_eq!(*at(first, "continent_code"), json!("AS"));
    assert_eq!(*at(first, "geoname_id"), json!(1_149_361));
    assert_eq!(
        *at(first, "languages"),
        json!(["fa-AF", "ps", "uz-AF", "tk"])
    );
    let names: Vec<&str> = c
        .iter()
        .filter_map(|r| r.get("name").and_then(Value::as_str))
        .collect();
    let mut sorted = names.clone();
    sorted.sort_unstable();
    assert_eq!(names, sorted);
    for code in ["VN", "KR", "US", "AQ"] {
        assert!(
            c.iter()
                .any(|r| r.get("code").and_then(Value::as_str) == Some(code)),
            "{code} missing"
        );
    }
    Ok(())
}
