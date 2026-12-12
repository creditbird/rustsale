//! RS-V4 #172 (W2-rul): the stateful v3 goldens (`rul-core/tests/fixtures/conv_{links,inbox}_*.json`,
//! written by `rsv4-parity-fixtures`, shape in its `op_steps` module) replayed on the Rul `db`
//! module: every request goes through the `crm` export on a fresh database seeded with the
//! fixture's `seedSql`; each reply and the state after it must equal the v3 step.
//!
//! Wall-clock rule (as in the generator): a `YYYY-MM-DDTHH:MM:SS.mmmZ` string not before
//! [`NOW_FLOOR`] is compared as [`NOW`].
//!
//! Error replies: a golden error that is a bare v3 `rusqlite` message (the delete validation)
//! matches the Rul error carrying the database-error prefix [`DB_ERR`]
//! (`docs/v4/rul-core-db.md`).

use rusqlite::types::ValueRef;
use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// The fixture families replayed here.
const PREFIXES: &[&str] = &["conv_links_", "conv_inbox_"];

/// The prefix of a Rul database error (`e_db`).
const DB_ERR: &str = "Database query error: ";

/// The Rul reply equals the golden one, a prefixed database error matching the bare v3 message.
fn same_reply(got: &Value, want: &Value) -> bool {
    if got == want {
        return true;
    }
    match (
        got.get("err").and_then(Value::as_str),
        want.get("err").and_then(Value::as_str),
    ) {
        (Some(g), Some(w)) => g.strip_prefix(DB_ERR) == Some(w),
        _ => false,
    }
}

const NOW: &str = "<now>";
const NOW_FLOOR: &str = "2026-11-01";

fn is_now(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| {
        b.get(r)
            .is_some_and(|d| d.iter().all(|c| c.is_ascii_digit()))
    };
    s.len() == 24
        && digits(0..4)
        && b.get(4) == Some(&b'-')
        && digits(5..7)
        && b.get(7) == Some(&b'-')
        && digits(8..10)
        && b.get(10) == Some(&b'T')
        && digits(11..13)
        && b.get(13) == Some(&b':')
        && digits(14..16)
        && b.get(16) == Some(&b':')
        && digits(17..19)
        && b.get(19) == Some(&b'.')
        && digits(20..23)
        && b.get(23) == Some(&b'Z')
        && s >= NOW_FLOOR
}

fn normalize_now(v: Value) -> Value {
    match v {
        Value::String(s) if is_now(&s) => Value::String(NOW.to_string()),
        Value::Array(a) => Value::Array(a.into_iter().map(normalize_now).collect()),
        Value::Object(o) => {
            Value::Object(o.into_iter().map(|(k, v)| (k, normalize_now(v))).collect())
        }
        other => other,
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

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        for ext in ["", "-wal", "-shm"] {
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
            Call::AppError(-102) if cap < 4_000_000 => cap = (cap * 4).min(4_000_000),
            other => return Ok(other),
        }
    }
}

/// The rows of `sql` as JSON arrays (same mapping as the generator), wall-clock normalised.
fn rows(conn: &rusqlite::Connection, sql: &str) -> Res<Value> {
    let mut stmt = conn.prepare(sql)?;
    let n = stmt.column_count();
    let mut out = Vec::new();
    let mut rs = stmt.query([])?;
    while let Some(r) = rs.next()? {
        let mut row = Vec::with_capacity(n);
        for i in 0..n {
            row.push(match r.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(x) => json!(x),
                ValueRef::Real(x) => json!(x),
                ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                ValueRef::Blob(b) => json!(format!("<blob {} bytes>", b.len())),
            });
        }
        out.push(Value::Array(row));
    }
    Ok(normalize_now(Value::Array(out)))
}

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures")
}

fn fixture_files() -> Res<Vec<PathBuf>> {
    let mut v = Vec::new();
    for e in std::fs::read_dir(fixtures_dir())? {
        let p = e?.path();
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        if name.ends_with(".json") && PREFIXES.iter().any(|pre| name.starts_with(pre)) {
            v.push(p);
        }
    }
    v.sort();
    Ok(v)
}

/// `db.open` on `tmp`; returns the handle.
fn open(lib: &Loaded, tmp: &Tmp) -> Res<i64> {
    let r = raw_call(
        lib,
        true,
        &json!({"op":"db.open","path":tmp.0.to_string_lossy()}),
    )?;
    let Call::Ok(b) = r else {
        return Err(format!("open: {r:?}").into());
    };
    let v: Value = serde_json::from_slice(&b)?;
    v.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| "open handle".into())
}

/// Runs `body` on a `rusqlite` connection while the module's connection `h` is closed, then
/// opens the module's connection again (new `h`).
///
/// The test's `rusqlite` is a second SQLite copy (bundled) in the same process as the module's
/// `libsqlite3.so.0`. POSIX locks are per process, so two copies on one file do not see each
/// other's locks: a closing `rusqlite` connection takes itself for the last one, checkpoints and
/// deletes the `-wal` / `-shm` the module still has open, and the module's later writes go to the
/// unlinked WAL (sqlite.org/howtocorrupt.html §2.2.1; the `STALE-DIAG` line of `db_crm`). So the
/// two never have the file open at once.
fn outside<T>(
    lib: &Loaded,
    tmp: &Tmp,
    h: &mut i64,
    body: impl FnOnce(&rusqlite::Connection) -> Res<T>,
) -> Res<T> {
    let r = raw_call(lib, true, &json!({"op":"db.close","h":*h}))?;
    if !matches!(r, Call::Ok(_)) {
        return Err(format!("close: {r:?}").into());
    }
    let out = {
        let c = rusqlite::Connection::open(&tmp.0)?;
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        body(&c)
    };
    *h = open(lib, tmp)?;
    out
}

/// Replays one fixture; `Err` describes the first difference.
fn replay(path: &Path, run: usize) -> Res<()> {
    let name = path.display().to_string();
    let g: Value = serde_json::from_str(&std::fs::read_to_string(path)?)?;
    let input = g.get("input").ok_or("no input")?;
    let seed = input
        .get("seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let calls = input
        .get("calls")
        .and_then(Value::as_array)
        .ok_or("calls")?;
    let state_sql = input
        .get("stateSql")
        .and_then(Value::as_object)
        .ok_or("stateSql")?;
    let steps = g
        .pointer("/expected/steps")
        .and_then(Value::as_array)
        .ok_or("expected.steps")?;
    if steps.len() != calls.len() {
        return Err(format!("{name}: {} calls, {} steps", calls.len(), steps.len()).into());
    }

    let lib = image()?.load(&std::env::temp_dir())?;
    let tmp =
        Tmp(std::env::temp_dir().join(format!("rsv4-golden-ops-{}-{run}.db", std::process::id())));
    // The module creates the schema; the seed and every state read run while its connection is
    // closed (see [`outside`]).
    let mut h = open(&lib, &tmp)?;
    outside(&lib, &tmp, &mut h, |c| Ok(c.execute_batch(seed)?))?;

    for (i, (call, step)) in calls.iter().zip(steps).enumerate() {
        let mut req = call.clone();
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(h));
        }
        let got = match raw_call(&lib, false, &req)? {
            Call::Ok(b) => normalize_now(serde_json::from_slice(&b)?),
            other => return Err(format!("{name} step {i} {call}: {other:?}").into()),
        };
        let want = step.get("reply").ok_or("reply")?;
        if !same_reply(&got, want) {
            return Err(format!("{name} step {i} {call}:\n  rul {got}\n  v3  {want}").into());
        }
        let want_state = step
            .get("state")
            .and_then(Value::as_object)
            .ok_or("state")?;
        let got_state = outside(&lib, &tmp, &mut h, |c| {
            let mut m = Map::new();
            for (k, sql) in state_sql {
                let sql = sql.as_str().ok_or("stateSql value")?;
                m.insert(k.clone(), rows(c, sql)?);
            }
            Ok(m)
        })?;
        if &got_state != want_state {
            return Err(format!(
                "{name} step {i} {call}: state\n  rul {}\n  v3  {}",
                Value::Object(got_state),
                Value::Object(want_state.clone())
            )
            .into());
        }
    }
    Ok(())
}

#[test]
fn stateful_v3_goldens_replay_on_rul() -> Res<()> {
    let files = fixture_files()?;
    assert!(
        files.len() >= 9,
        "expected the conv_links and conv_inbox goldens, found {}",
        files.len()
    );
    let mut failures = Vec::new();
    for (run, f) in files.iter().enumerate() {
        if let Err(e) = replay(f, run) {
            failures.push(e.to_string());
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} goldens differ:\n{}",
        failures.len(),
        files.len(),
        failures.join("\n")
    );
    Ok(())
}
