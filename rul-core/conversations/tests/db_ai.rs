//! RS-V4 #179 (W5-rul), AI half: `ai.*` of the `db` module against a real SQLite file: the AI
//! action proposals (list, edit, review) and the lead evidence context. Rules and error texts are
//! the v3 ones (`rustsale-core` `ai/commands.rs`, `ai/evidence.rs`), compared with the v3 functions
//! on the same file.

#![allow(dead_code)]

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
        Self(std::env::temp_dir().join(format!("rsv4-ai-{tag}-{}.db", std::process::id())))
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

    /// [`Env::outside`] with a mutable connection (the v3 writers take `&mut Connection`).
    fn outside_mut<T>(&self, body: impl FnOnce(&mut rusqlite::Connection) -> Res<T>) -> Res<T> {
        let r = raw_call(&self.lib, true, &json!({"op":"db.close","h":self.h.get()}))?;
        if !matches!(r, Call::Ok(_)) {
            return Err(format!("close: {r:?}").into());
        }
        let out = {
            let mut c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            body(&mut c)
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

/// The `ok` payload of a reply (`Null` when the reply is an error), without indexing.
fn ok_of(v: &Value) -> &Value {
    v.get("ok").unwrap_or(&Value::Null)
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

/// Every JSON number as an `f64`, so `25400` and `25400.0` compare equal (v3 serializes `f64`).
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().map_or(Value::Null, |f| json!(f)),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), norm(x))).collect()),
        other => other.clone(),
    }
}

/// Inserts one proposal and returns its id.
fn add_proposal(e: &Env, lead: Option<i64>, status: &str, content: &str) -> Res<i64> {
    e.outside(|c| {
        c.execute(
            "INSERT INTO ai_action_proposals (lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at) \
             VALUES (?1, NULL, 'zalo', ?2, 'because', ?3, '2026-01-01T00:00:00Z')",
            rusqlite::params![lead, content, status],
        )?;
        Ok(c.last_insert_rowid())
    })
}

/// The v3 list as JSON (`None` = no filter).
fn v3_list(e: &Env, status: Option<&str>) -> Res<Result<Value, String>> {
    e.outside(|c| {
        Ok(
            rustsale_core::ai::commands::list_ai_proposals_internal(c, status)
                .and_then(|v| serde_json::to_value(v).map_err(|x| x.to_string())),
        )
    })
}

/// `(status, reviewed_by, content)` of a proposal.
fn row(e: &Env, id: i64) -> Res<(String, Option<String>, String)> {
    e.outside(|c| {
        Ok(c.query_row(
            "SELECT status, reviewed_by, proposed_content FROM ai_action_proposals WHERE id = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?)
    })
}

#[test]
fn proposals_list_and_filters_match_v3() -> Res<()> {
    let e = env("list")?;
    for (i, st) in [
        "PENDING", "APPROVED", "PENDING", "REJECTED", "APPLIED", "PENDING",
    ]
    .iter()
    .enumerate()
    {
        add_proposal(&e, None, st, &format!("content {i}"))?;
    }
    // Empty table first is covered by a second env below; here: every filter spelling.
    for f in [
        None,
        Some("ALL"),
        Some("all"),
        Some("  "),
        Some(""),
        Some("PENDING"),
        Some(" pending "),
        Some("approved"),
        Some("REJECTED"),
        Some("APPLIED"),
    ] {
        let mut req = json!({"op":"ai.proposals"});
        if let (Some(f), Some(o)) = (f, req.as_object_mut()) {
            o.insert("status".into(), json!(f));
        }
        let got = e.call(req)?;
        let want = v3_list(&e, f)?.map_err(|m| format!("v3: {m}"))?;
        assert_eq!(norm(ok_of(&got)), norm(&want), "filter {f:?}");
    }
    Ok(())
}

#[test]
fn proposals_invalid_status_matches_v3() -> Res<()> {
    let e = env("badstatus")?;
    add_proposal(&e, None, "PENDING", "x")?;
    for f in ["DONE", " nope ", "PENDINGS", "pend ing"] {
        let got = e.call(json!({"op":"ai.proposals","status":f}))?;
        let want = v3_list(&e, Some(f))?;
        assert_eq!(want.err().as_deref(), Some(err_of(&got)), "status {f:?}");
    }
    Ok(())
}

#[test]
fn proposals_paging_slices_the_v3_list() -> Res<()> {
    let e = env("paging")?;
    for i in 0..7 {
        add_proposal(
            &e,
            None,
            if i % 2 == 0 { "PENDING" } else { "APPROVED" },
            &format!("c{i}"),
        )?;
    }
    let all = v3_list(&e, None)?.map_err(|m| format!("v3: {m}"))?;
    let all = all.as_array().cloned().unwrap_or_default();
    assert_eq!(all.len(), 7);
    for (limit, offset) in [
        (Some(3), None),
        (Some(3), Some(3)),
        (None, Some(5)),
        (Some(2), Some(6)),
        (Some(0), None),
        (Some(100), Some(0)),
        (None, Some(50)),
    ] {
        let mut req = json!({"op":"ai.proposals"});
        if let Some(o) = req.as_object_mut() {
            if let Some(l) = limit {
                o.insert("limit".into(), json!(l));
            }
            if let Some(f) = offset {
                o.insert("offset".into(), json!(f));
            }
        }
        let got = e.call(req)?;
        let skip = usize::try_from(offset.unwrap_or(0))?;
        let take = match limit {
            Some(l) if l > 0 => usize::try_from(l)?,
            _ => usize::MAX,
        };
        let want: Vec<Value> = all.iter().skip(skip).take(take).cloned().collect();
        assert_eq!(
            norm(ok_of(&got)),
            norm(&Value::Array(want)),
            "limit {limit:?} offset {offset:?}"
        );
    }
    // Paging composes with the status filter.
    let got = e.call(json!({"op":"ai.proposals","status":"PENDING","limit":2,"offset":1}))?;
    let want: Vec<Value> = all
        .iter()
        .filter(|p| p["status"] == "PENDING")
        .skip(1)
        .take(2)
        .cloned()
        .collect();
    assert_eq!(norm(ok_of(&got)), norm(&Value::Array(want)));
    Ok(())
}

#[test]
fn edit_proposal_matches_v3() -> Res<()> {
    let e = env("edit")?;
    let long = "x".repeat(8_001);
    let max = "y".repeat(8_000);
    let multi = format!(" {} ", "á".repeat(8_000));
    let pending = add_proposal(&e, None, "PENDING", "old")?;
    let approved = add_proposal(&e, None, "APPROVED", "old")?;
    let rejected = add_proposal(&e, None, "REJECTED", "old")?;
    let applied = add_proposal(&e, None, "APPLIED", "old")?;
    let cases: Vec<(i64, String)> = vec![
        (pending, "   ".into()),
        (pending, String::new()),
        (pending, long),
        (approved, "new".into()),
        (rejected, "new".into()),
        (applied, "new".into()),
        (9999, "new".into()),
        // An invalid content is reported before a missing proposal, like v3.
        (9999, " ".into()),
        (pending, "  trimmed text \n".into()),
        (pending, max),
        (pending, multi),
    ];
    for (id, content) in cases {
        let before = row(&e, id).ok();
        let v3 = e.outside(|c| {
            Ok(rustsale_core::ai::commands::edit_ai_proposal_content_internal(c, id, &content))
        })?;
        let after_v3 = row(&e, id).ok();
        // Put the row back, then run the op.
        if let Some((st, by, text)) = &before {
            e.outside(|c| {
                c.execute(
                    "UPDATE ai_action_proposals SET status=?2, reviewed_by=?3, proposed_content=?4 WHERE id=?1",
                    rusqlite::params![id, st, by, text],
                )?;
                Ok(())
            })?;
        }
        let got = e.call(json!({"op":"ai.editProposal","proposal_id":id,"content":content}))?;
        let after_op = row(&e, id).ok();
        match v3 {
            Ok(()) => assert_eq!(got, json!({"ok":true}), "id {id}"),
            Err(m) => assert_eq!(err_of(&got), m, "id {id}"),
        }
        assert_eq!(after_v3, after_op, "stored row for id {id}");
        // Reset to the starting state for the next case.
        if let Some((st, by, text)) = before {
            e.outside(|c| {
                c.execute(
                    "UPDATE ai_action_proposals SET status=?2, reviewed_by=?3, proposed_content=?4 WHERE id=?1",
                    rusqlite::params![id, st, by, text],
                )?;
                Ok(())
            })?;
        }
    }
    Ok(())
}

#[test]
fn review_proposal_matches_v3_for_every_transition() -> Res<()> {
    let e = env("review")?;
    let states = ["PENDING", "APPROVED", "REJECTED", "APPLIED"];
    let targets = [
        "PENDING",
        "APPROVED",
        "REJECTED",
        "APPLIED",
        " approved ",
        "applied",
        "DONE",
        "",
        "pend",
    ];
    for from in states {
        for to in targets {
            let id = add_proposal(&e, None, from, "body")?;
            let v3 = e.outside_mut(|c| {
                Ok(rustsale_core::ai::commands::review_ai_proposal_internal(
                    c, id, to, "  Ann  ",
                ))
            })?;
            let after_v3 = row(&e, id)?;
            e.sql(&format!(
                "UPDATE ai_action_proposals SET status='{from}', reviewed_by=NULL, reviewed_at=NULL WHERE id={id}"
            ))?;
            let got = e.call(
                json!({"op":"ai.reviewProposal","proposal_id":id,"status":to,"reviewer":"  Ann  "}),
            )?;
            let after_op = row(&e, id)?;
            match v3 {
                Ok(()) => assert_eq!(got, json!({"ok":true}), "{from} -> {to:?}"),
                Err(m) => assert_eq!(err_of(&got), m, "{from} -> {to:?}"),
            }
            assert_eq!(after_v3, after_op, "stored row {from} -> {to:?}");
        }
    }
    Ok(())
}

#[test]
fn review_proposal_missing_and_reviewed_at_shape() -> Res<()> {
    let e = env("review2")?;
    let missing = e.call(
        json!({"op":"ai.reviewProposal","proposal_id":4242,"status":"APPROVED","reviewer":"a"}),
    )?;
    let v3 = e.outside_mut(|c| {
        Ok(rustsale_core::ai::commands::review_ai_proposal_internal(
            c, 4242, "APPROVED", "a",
        ))
    })?;
    assert_eq!(v3.err().as_deref(), Some(err_of(&missing)));
    // The status is checked before the id, like v3.
    let bad = e.call(
        json!({"op":"ai.reviewProposal","proposal_id":4242,"status":"nope","reviewer":"a"}),
    )?;
    assert_eq!(err_of(&bad), "Invalid status 'nope'. Must be one of: [\"APPROVED\", \"REJECTED\", \"APPLIED\", \"PENDING\"]");

    let id = add_proposal(&e, None, "PENDING", "body")?;
    let ok = e.call(
        json!({"op":"ai.reviewProposal","proposal_id":id,"status":"approved","reviewer":" Bob "}),
    )?;
    assert_eq!(ok, json!({"ok":true}));
    let (by, at): (Option<String>, Option<String>) = e.outside(|c| {
        Ok(c.query_row(
            "SELECT reviewed_by, reviewed_at FROM ai_action_proposals WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    })?;
    assert_eq!(by.as_deref(), Some("Bob"));
    let at = at.ok_or("reviewed_at not set")?;
    assert_eq!(at.len(), 20, "{at}");
    assert!(
        at.ends_with('Z') && at.as_bytes().get(10) == Some(&b'T'),
        "{at}"
    );
    Ok(())
}

/// Lead 1 with everything the context reads.
fn seed_lead(e: &Env, with_deal: bool, value: f64, many_messages: bool) -> Res<i64> {
    e.outside(|c| {
        c.execute_batch(
            "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address, relationship_status, currency) \
             VALUES ('Ann', 'Acme', 'NEW', 0, 'now', 'me', 'a@x.vn', '0901', NULL, NULL, 'UNKNOWN', 'VND');",
        )?;
        let lead = c.last_insert_rowid();
        c.execute("UPDATE leads SET value=?2, about='about text', address='1 Road', currency='USD' WHERE id=?1", rusqlite::params![lead, value])?;
        if with_deal {
            c.execute(
                "INSERT INTO deals (lead_id, title, value, stage, created_at, currency) VALUES (?1,'Old deal',5,'WON','t','VND'),(?1,'Big deal',99.5,'NEGOTIATION','t','VND')",
                [lead],
            )?;
        }
        c.execute_batch(
            "INSERT INTO categories (name) VALUES ('zeta'),('alpha'),('mid');",
        )?;
        c.execute("INSERT INTO lead_categories (lead_id, category_id) VALUES (?1,3),(?1,1),(?1,2)", [lead])?;
        c.execute_batch(
            "INSERT INTO channel_accounts (channel, provider_account_key, created_at, updated_at) VALUES ('zalo','k1','t','t');",
        )?;
        c.execute(
            "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) \
             VALUES (?1,'zalo',1,'ns','e1','Ann Z','t','t'),(?1,'email',1,'ns','e2','Ann M','t','t'),(?1,'zalo',1,'ns','e3','Ann Z2','t','t')",
            [lead],
        )?;
        c.execute_batch(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, last_message_at, created_at, updated_at) VALUES (1,'t1','direct','2026-01-02','t','t');",
        )?;
        let n = if many_messages { 20 } else { 4 };
        for i in 0..n {
            let (dir, sender, text): (&str, Option<i64>, Option<&str>) = match i % 4 {
                0 => ("inbound", Some(1), Some("hello")),
                1 => ("outbound", None, Some("  ")),
                2 => ("inbound", Some(2), None),
                _ => ("outbound", Some(1), Some("reply é")),
            };
            c.execute(
                "INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, sent_at) \
                 VALUES (1, ?1, ?2, 'text', ?3, ?4, ?5)",
                rusqlite::params![sender, dir, text, format!("ing{i}"), if i % 3 == 0 { Some(format!("sent{i}")) } else { None }],
            )?;
        }
        c.execute_batch(
            "INSERT INTO campaigns (name, channel_type, created_at, updated_at) VALUES ('Spring','zalo','t','t');
             INSERT INTO lead_journey_states (lead_id, current_stage, active_campaign_id, updated_at) VALUES (1,'ENGAGED',1,'t');",
        )?;
        Ok(lead)
    })
}

fn v3_context(e: &Env, lead: i32) -> Res<Result<Value, String>> {
    e.outside(|c| {
        Ok(
            rustsale_core::ai::commands::get_lead_evidence_context_internal(c, lead)
                .and_then(|v| serde_json::to_value(v).map_err(|x| x.to_string())),
        )
    })
}

/// Keeps the order of arrays except `categories` and `verified_channels`, which v3 reads without an
/// `ORDER BY` and the op reads in a fixed order (documented deviation).
fn sort_sets(mut v: Value) -> Value {
    for k in ["categories", "verified_channels"] {
        if let Some(a) = v.get_mut(k).and_then(Value::as_array_mut) {
            a.sort_by_key(|x| x.to_string());
        }
    }
    v
}

#[test]
fn lead_evidence_context_matches_v3() -> Res<()> {
    for (tag, deal, value, many) in [
        ("ev1", true, 10.0, false),
        ("ev2", false, 1234.5, true),
        ("ev3", false, 0.0, false),
    ] {
        let e = env(tag)?;
        let lead = seed_lead(&e, deal, value, many)?;
        let got = e.call(json!({"op":"ai.leadEvidenceContext","lead_id":lead}))?;
        let want = v3_context(&e, i32::try_from(lead)?)?.map_err(|m| format!("v3: {m}"))?;
        assert_eq!(
            norm(&sort_sets(ok_of(&got).clone())),
            norm(&sort_sets(want)),
            "{tag}"
        );
    }
    Ok(())
}

#[test]
fn lead_evidence_context_of_a_bare_lead_and_a_missing_lead() -> Res<()> {
    let e = env("ev4")?;
    e.sql(
        "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) \
         VALUES ('Bo', 'Co', 'NEW', 0, 'now', 'me', '', '');",
    )?;
    let got = e.call(json!({"op":"ai.leadEvidenceContext","lead_id":1}))?;
    let want = v3_context(&e, 1)?.map_err(|m| format!("v3: {m}"))?;
    assert_eq!(norm(ok_of(&got)), norm(&want));
    let miss = e.call(json!({"op":"ai.leadEvidenceContext","lead_id":77}))?;
    let v3 = v3_context(&e, 77)?;
    assert_eq!(v3.err().as_deref(), Some(err_of(&miss)));
    Ok(())
}

#[test]
fn wrong_typed_requests_are_rejected_before_any_write() -> Res<()> {
    let e = env("types")?;
    let id = add_proposal(&e, None, "PENDING", "keep")?;
    for req in [
        json!({"op":"ai.proposals","status":5}),
        json!({"op":"ai.proposals","limit":"3"}),
        json!({"op":"ai.proposals","offset":-1}),
        json!({"op":"ai.editProposal","proposal_id":"1","content":"x"}),
        json!({"op":"ai.editProposal","proposal_id":id,"content":7}),
        json!({"op":"ai.editProposal","proposal_id":id}),
        json!({"op":"ai.reviewProposal","proposal_id":id,"status":"APPROVED"}),
        json!({"op":"ai.reviewProposal","proposal_id":id,"status":1,"reviewer":"a"}),
        json!({"op":"ai.reviewProposal","proposal_id":1.5,"status":"APPROVED","reviewer":"a"}),
        json!({"op":"ai.leadEvidenceContext"}),
        json!({"op":"ai.leadEvidenceContext","lead_id":"1"}),
    ] {
        let r = e.raw(req.clone())?;
        assert!(matches!(r, Call::AppError(-100)), "{req}: {r:?}");
    }
    assert_eq!(
        row(&e, id)?,
        ("PENDING".to_string(), None, "keep".to_string())
    );
    Ok(())
}
