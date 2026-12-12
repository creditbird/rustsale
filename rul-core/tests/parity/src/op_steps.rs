//! Shared shape of the stateful operation goldens (`conv_links`, and the suites built on it):
//! a seed, a list of host requests replayed in order, and after every request the v3 reply plus
//! a snapshot of the tables the operation may write.
//!
//! A fixture is
//! `input = {seedSql, calls: [request], stateSql: {name: SELECT}}` and
//! `expected = {steps: [{reply, state: {name: [[column, ...], ...]}}]}`.
//!
//! * `request` is the body of the Rul `crm` operation (`op` plus its members, without `h`);
//! * `reply` is the v3 answer in the Rul shape: `{"ok": value}` or `{"err": "message"}`;
//! * state rows are SQLite values as JSON (`INTEGER` -> integer, `REAL` -> float, `TEXT` ->
//!   string, `NULL` -> null).
//!
//! Wall-clock values: every seed row is dated before [`NOW_FLOOR`], so a v3 `utc_now()` value
//! (`YYYY-MM-DDTHH:MM:SS.mmmZ`, at or after the floor) in a reply or a state row is written as
//! [`NOW`]. A replay applies the same rule, so a wall-clock value in another format still differs.

use crate::{FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fmt::Display;

/// What a v3 wall-clock value becomes in a golden.
pub(crate) const NOW: &str = "<now>";

/// Seeds are dated before this day; v3 `utc_now()` values are after it.
pub(crate) const NOW_FLOOR: &str = "2026-11-01";

/// A v3 `utc_now()` value: `YYYY-MM-DDTHH:MM:SS.mmmZ`, not before [`NOW_FLOOR`].
pub(crate) fn is_now(s: &str) -> bool {
    let b = s.as_bytes();
    s.len() == 24
        && b.get(10) == Some(&b'T')
        && b.get(19) == Some(&b'.')
        && s.ends_with('Z')
        && s >= NOW_FLOOR
        && crate::is_rfc3339_utc_z(s)
}

/// Replaces every v3 wall-clock string in `v` by [`NOW`].
pub(crate) fn normalize_now(v: Value) -> Value {
    match v {
        Value::String(s) if is_now(&s) => Value::String(NOW.to_string()),
        Value::Array(a) => Value::Array(a.into_iter().map(normalize_now).collect()),
        Value::Object(o) => {
            Value::Object(o.into_iter().map(|(k, v)| (k, normalize_now(v))).collect())
        }
        other => other,
    }
}

/// The rows of `sql` as JSON arrays, wall-clock values normalised.
pub(crate) fn rows(conn: &Connection, sql: &str) -> Result<Value, FixtureError> {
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

/// A v3 result in the Rul reply shape.
pub(crate) fn reply<T: Serialize, E: Display>(r: Result<T, E>) -> Result<Value, FixtureError> {
    Ok(match r {
        Ok(v) => json!({ "ok": normalize_now(serde_json::to_value(v)?) }),
        Err(e) => json!({ "err": e.to_string() }),
    })
}

/// Integer member `k` of a request.
pub(crate) fn req_i(req: &Value, k: &str) -> Result<i64, FixtureError> {
    req.get(k)
        .and_then(Value::as_i64)
        .ok_or_else(|| FixtureError::Core(format!("request {req}: no integer `{k}`")))
}

/// Optional integer member `k` of a request.
pub(crate) fn opt_i(req: &Value, k: &str) -> Option<i64> {
    req.get(k).and_then(Value::as_i64)
}

/// The `op` of a request.
pub(crate) fn op_of(req: &Value) -> Result<&str, FixtureError> {
    req.get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| FixtureError::Core(format!("request {req}: no `op`")))
}

/// One stateful golden.
pub(crate) struct Scenario<'a> {
    pub suite: &'a str,
    pub id: &'a str,
    pub description: &'a str,
    pub target_functions: &'a [&'a str],
    pub seed_sql: &'a str,
    pub state_sql: &'a [(&'a str, &'a str)],
    pub calls: Vec<Value>,
}

impl Scenario<'_> {
    /// Seeds a fresh v3 database, runs every call through `v3` (the database path and the
    /// request in, the Rul-shaped reply out) and records the reply and the state after it.
    pub(crate) fn run(
        self,
        v3: &dyn Fn(&str, &Value) -> Result<Value, FixtureError>,
    ) -> Result<FixtureCase, FixtureError> {
        let (db, conn) = TempCoreDb::new()?;
        conn.execute_batch(self.seed_sql)?;
        let mut steps = Vec::with_capacity(self.calls.len());
        for req in &self.calls {
            let reply = v3(db.path(), req)?;
            let mut state = Map::new();
            for (name, sql) in self.state_sql {
                state.insert((*name).to_string(), rows(&conn, sql)?);
            }
            steps.push(json!({ "reply": reply, "state": state }));
        }
        let state_sql: Map<String, Value> = self
            .state_sql
            .iter()
            .map(|(k, v)| ((*k).to_string(), json!(v)))
            .collect();
        Ok(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: self.id.to_string(),
            suite: self.suite.to_string(),
            target_functions: self
                .target_functions
                .iter()
                .map(|s| s.to_string())
                .collect(),
            description: self.description.to_string(),
            input: json!({
                "seedSql": self.seed_sql,
                "calls": self.calls,
                "stateSql": state_sql,
            }),
            expected: json!({ "steps": steps }),
        })
    }
}
