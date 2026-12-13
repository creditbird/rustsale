//! RS-V4 #179 (W5-rul), AI half: the AI action proposals (`ai_action_proposals`) and the lead
//! evidence context on top of the `db` module.
//!
//! Records keep the v3 snake_case field names and error texts (`crates/rustsale-core`
//! `ai/commands.rs` `list_ai_proposals_internal`, `edit_ai_proposal_content_internal`,
//! `review_ai_proposal_internal`, and `ai/evidence.rs` `extract_lead_context`). Both writes run
//! in one `BEGIN IMMEDIATE` transaction. `ai.proposals` takes an optional `limit` / `offset` (no
//! `limit`, or `0`, answers every row) so a long table can be read in pages under the 1 MB reply
//! cap. See `docs/v4/rul-core-db.md` ("Settings and AI proposals") for the op contract.

use super::crm::{bi, bopt, bt_opt, err_fmt, opt_str, opt_whole, prep_with, stream_rows};
use super::tx::{begin, commit, reject, rollback, tx_exec, tx_int, Arg};
use super::*;

/// v3 `strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`.
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";

/// ASCII whitespace v3 `str::trim` removes (SQLite `trim` only takes the space by default).
const WS: &str = "' ' || char(9, 10, 11, 12, 13)";

/// v3 `MAX_PROPOSAL_CONTENT_CHARS`.
const MAX_CONTENT_CHARS: i64 = 8_000;

const PROPOSAL_OBJ: &str = "json_object('id',id,'lead_id',lead_id,'conversation_id',conversation_id,'platform',platform,'proposed_content',proposed_content,'reasoning',reasoning,'status',status,'reviewed_by',reviewed_by,'reviewed_at',reviewed_at,'created_at',created_at)";

/// Proposal statuses in v3 order (`PROPOSAL_STATUSES`); the code of a status is its position + 1.
const STATUSES: [&str; 4] = ["APPROVED", "REJECTED", "APPLIED", "PENDING"];

/// The statuses a proposal may move to from the status at the same position in [`STATUSES`]
/// (v3 `proposal_transitions`): `APPROVED` -> `APPLIED` | `REJECTED` | `PENDING`; `REJECTED` ->
/// `PENDING`; `APPLIED` is final; `PENDING` -> `APPROVED` | `REJECTED`.
const TRANSITIONS: [&[&str]; 4] = [
    &["APPLIED", "REJECTED", "PENDING"],
    &["PENDING"],
    &[],
    &["APPROVED", "REJECTED"],
];

/// `?1` status filter; `0` when it is absent, `ALL` or a known status (any case, trimmed), else `1`.
fn sql_check_filter() -> String {
    format!(
        "SELECT CASE WHEN ?1 IS NULL OR upper(trim(?1, {WS})) IN ('', 'ALL', 'APPROVED', 'REJECTED', 'APPLIED', 'PENDING') THEN 0 ELSE 1 END"
    )
}

/// One page of proposals, newest first: `?1` status filter, `?2` limit (NULL or 0 = all), `?3` offset.
fn sql_proposals() -> String {
    format!(
        "SELECT {PROPOSAL_OBJ} FROM ai_action_proposals \
WHERE (?1 IS NULL OR upper(trim(?1, {WS})) IN ('', 'ALL') OR status = upper(trim(?1, {WS}))) \
ORDER BY id DESC LIMIT CASE WHEN ?2 > 0 THEN ?2 ELSE -1 END OFFSET COALESCE(?3, 0)"
    )
}

/// `?1` content (already trimmed): `1` empty, `2` longer than the cap, else `0`. `length` counts characters.
fn sql_check_content() -> String {
    format!(
        "SELECT CASE WHEN length(?1) = 0 THEN 1 WHEN length(?1) > {MAX_CONTENT_CHARS} THEN 2 ELSE 0 END"
    )
}

const SQL_EDIT: &str =
    "UPDATE ai_action_proposals SET proposed_content = ?2 WHERE id = ?1 AND status = 'PENDING'";

/// `?1` status of the review request: its position in [`STATUSES`] + 1 (any case, trimmed), else `0`.
fn sql_status_code() -> String {
    let arms: String = STATUSES
        .iter()
        .zip(1..)
        .map(|(s, n)| format!(" WHEN '{s}' THEN {n}"))
        .collect();
    format!("SELECT CASE upper(trim(?1, {WS})){arms} ELSE 0 END")
}

/// `?1` proposal id: the position of its stored status in [`STATUSES`] + 1, `5` for any other
/// status, `0` when there is no such proposal.
fn sql_current_code() -> String {
    let arms: String = STATUSES
        .iter()
        .zip(1..)
        .map(|(s, n)| format!(" WHEN '{s}' THEN {n}"))
        .collect();
    format!(
        "SELECT COALESCE((SELECT CASE status{arms} ELSE 5 END FROM ai_action_proposals WHERE id = ?1), 0)"
    )
}

/// `?1` id, `?2` the new status (any case, trimmed), `?3` the trimmed reviewer.
fn sql_review() -> String {
    format!(
        "UPDATE ai_action_proposals SET status = upper(trim(?2, {WS})), reviewed_by = ?3, reviewed_at = {NOW} WHERE id = ?1"
    )
}

/// The v3 `LeadEvidenceContext` of lead `?1`; no row when the lead does not exist.
///
/// `?1` is bound once per use. Nested JSON is wrapped in `json(...)` because the subtype of a JSON
/// value does not survive a scalar subquery or a `CASE`.
fn sql_evidence() -> String {
    format!(
        "WITH conv(id) AS (SELECT COALESCE(\
(SELECT c.id FROM channel_conversations c JOIN channel_identities ci ON c.channel_account_id = ci.channel_account_id \
WHERE ci.lead_id = ?1 ORDER BY c.last_message_at DESC, c.id DESC LIMIT 1), \
(SELECT cp.conversation_id FROM conversation_participants cp JOIN channel_identities ci ON cp.identity_id = ci.id \
WHERE ci.lead_id = ?1 ORDER BY cp.conversation_id DESC LIMIT 1))), \
d AS (SELECT title, value, stage FROM deals WHERE lead_id = ?1 ORDER BY id DESC LIMIT 1), \
cat AS (SELECT c.name AS name FROM categories c JOIN lead_categories lc ON c.id = lc.category_id \
WHERE lc.lead_id = ?1 ORDER BY lc.category_id) \
SELECT json_object(\
'lead_id', l.id, 'lead_name', l.name, 'lead_company', l.company, 'lead_phone', l.phone, 'lead_email', l.email, \
'lead_status', l.status, 'lead_value', l.value, 'lead_currency', COALESCE(l.currency, 'VND'), \
'lead_about', l.about, 'lead_address', l.address, \
'deal_stage', d.stage, 'deal_value', d.value, 'deal_title', d.title, \
'journey_stage', (SELECT js.current_stage FROM lead_journey_states js WHERE js.lead_id = l.id), \
'active_campaign_name', (SELECT c.name FROM lead_journey_states js LEFT JOIN campaigns c ON js.active_campaign_id = c.id WHERE js.lead_id = l.id), \
'recent_messages', json((SELECT json_group_array(json(o)) FROM (\
SELECT json_object('id', id, 'direction', direction, 'sender_name', sender, 'text_content', COALESCE(txt, ''), 'timestamp', COALESCE(ts, '')) AS o \
FROM (SELECT m.id AS id, m.direction AS direction, ci.display_name AS sender, m.text_content AS txt, COALESCE(m.sent_at, m.ingested_at) AS ts \
FROM messages m LEFT JOIN channel_identities ci ON m.sender_identity_id = ci.id \
WHERE m.conversation_id = (SELECT id FROM conv) ORDER BY m.id DESC LIMIT 15) \
WHERE length(trim(COALESCE(txt, ''), {WS})) > 0 ORDER BY id ASC))), \
'known_products', json(CASE \
WHEN d.title IS NOT NULL THEN json_array(json_object('name', d.title, 'price', d.value, 'currency', COALESCE(l.currency, 'VND'), \
'category', (SELECT name FROM cat LIMIT 1), 'description', 'Gói dịch vụ / Deal trong CRM: ' || d.title)) \
WHEN l.value > 0.0 THEN json_array(json_object('name', 'Sản phẩm / Dịch vụ quan tâm (' || l.company || ')', 'price', l.value, \
'currency', COALESCE(l.currency, 'VND'), 'category', (SELECT name FROM cat LIMIT 1), 'description', l.about)) \
ELSE json_array() END), \
'relationship_status', l.relationship_status, \
'categories', json((SELECT json_group_array(name) FROM cat)), \
'verified_channels', json((SELECT json_group_array(channel) FROM (SELECT DISTINCT channel FROM channel_identities WHERE lead_id = ?1 ORDER BY channel)))) \
FROM leads l LEFT JOIN d ON 1 WHERE l.id = ?1"
    )
}

fn declare(
    m: &mut Module,
    ops: &mut Vec<(&'static str, Fid)>,
    name: &'static str,
    doc: &str,
) -> Fid {
    let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
    ops.push((name, fid));
    fid
}

/// `{"err":"AI proposal <id> <tail>"}`; `tail` holds no character that needs JSON escaping.
fn proposal_err(f: &mut Fb<'_>, rt: &Rt, id: V, tail: &str) -> R<()> {
    lit(f, rt, "{\"err\":\"AI proposal ")?;
    oi64(f, rt, id)?;
    lit(f, rt, &format!(" {tail}\"}}"))
}

/// Rolls back and answers `{"err":"AI proposal <id> not found"}`.
fn missing(f: &mut Fb<'_>, d: &Db, db: V, id: V) -> R<()> {
    rollback(f, d, db)?;
    proposal_err(f, &d.rt, id, "not found")?;
    f.retk(0);
    Ok(())
}

/// The message of a refused status change from the status at `from` in [`STATUSES`] to the one
/// at `to` (v3 `check_proposal_transition`).
fn transition_tail(from: usize, to: usize) -> String {
    let name = |i: usize| STATUSES.get(i).copied().unwrap_or("");
    let allowed = TRANSITIONS.get(from).copied().unwrap_or(&[]);
    let base = format!(
        "is already {}; its status cannot change to {}",
        name(from),
        name(to)
    );
    if allowed.is_empty() {
        base
    } else {
        format!("{base} (allowed: {})", allowed.join(", "))
    }
}

/// Defines the AI proposal operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_proposals(m, d, &mut ops)?;
    define_edit(m, d, &mut ops)?;
    define_review(m, d, &mut ops)?;
    define_evidence(m, d, &mut ops)?;
    Ok(ops)
}

fn define_proposals(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "ai.proposals",
        "{h,status?,limit?,offset?} -> {ok:[AiActionProposal]} newest first | {err}",
    );
    let d = *d;
    let rt = d.rt;
    let check = sql_check_filter();
    let list = sql_proposals();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let status = opt_str(f, &rt, z, "status")?;
        let limit = opt_whole(f, &rt, z, "limit")?;
        let offset = opt_whole(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        // A read-only check outside any transaction (the rollback of a failed step is a no-op).
        let bad = tx_int(f, &d, db, &check, &[Arg::TextOpt(status)])?;
        let invalid = f.eqk(bad, 1);
        f.if_(invalid, |f| {
            err_fmt(
                f,
                &rt,
                "Invalid status '",
                Some(status),
                "'. Must be ALL or one of: [\"APPROVED\", \"REJECTED\", \"APPLIED\", \"PENDING\"]",
            )?;
            f.retk(0);
            Ok(())
        })?;
        let stmt = prep_with(f, &d, d.e_db, db, &list)?;
        bt_opt(f, &d, stmt, 1, status)?;
        bopt(f, &d, stmt, 2, limit)?;
        bopt(f, &d, stmt, 3, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

fn define_edit(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "ai.editProposal",
        "{h,proposal_id,content} -> {ok:true} | {err}; only a pending proposal can be edited",
    );
    let d = *d;
    let rt = d.rt;
    let check = sql_check_content();
    let too_long = format!("Invalid proposal content: longer than {MAX_CONTENT_CHARS} characters");
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_whole(f, &rt, z, "proposal_id")?;
        let content = req_s(f, &rt, z, "content")?;
        bail_on_err(f)?;
        let content = f.call(rt.trim, &[content])?;
        begin(f, &d, db)?;
        let code = tx_int(f, &d, db, &check, &[Arg::Text(content)])?;
        reject(
            f,
            &d,
            db,
            code,
            &[
                (1, "Invalid proposal content: it must not be empty"),
                (2, too_long.as_str()),
            ],
        )?;
        let n = tx_exec(f, &d, db, SQL_EDIT, &[Arg::Int(id), Arg::Text(content)])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            let cur = tx_int(f, &d, db, &sql_current_code(), &[Arg::Int(id)])?;
            let gone = f.eqk(cur, 0);
            f.if_(gone, |f| missing(f, &d, db, id))?;
            rollback(f, &d, db)?;
            for (code, name) in (1..).zip(STATUSES) {
                let hit = f.eqk(cur, code);
                f.if_(hit, |f| {
                    proposal_err(
                        f,
                        &rt,
                        id,
                        &format!("is already {name}; only a pending proposal can be edited"),
                    )?;
                    f.retk(0);
                    Ok(())
                })?;
            }
            proposal_err(
                f,
                &rt,
                id,
                "has an unknown status; only a pending proposal can be edited",
            )?;
            f.retk(0);
            Ok(())
        })?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

fn define_review(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "ai.reviewProposal",
        "{h,proposal_id,status,reviewer} -> {ok:true} | {err}; status moves follow the v3 review flow",
    );
    let d = *d;
    let rt = d.rt;
    let to_sql = sql_status_code();
    let from_sql = sql_current_code();
    let update = sql_review();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_whole(f, &rt, z, "proposal_id")?;
        let status = req_s(f, &rt, z, "status")?;
        let reviewer = req_s(f, &rt, z, "reviewer")?;
        bail_on_err(f)?;
        let reviewer = f.call(rt.trim, &[reviewer])?;
        begin(f, &d, db)?;
        let to = tx_int(f, &d, db, &to_sql, &[Arg::Text(status)])?;
        let bad_to = f.eqk(to, 0);
        f.if_(bad_to, |f| {
            rollback(f, &d, db)?;
            err_fmt(
                f,
                &rt,
                "Invalid status '",
                Some(status),
                "'. Must be one of: [\"APPROVED\", \"REJECTED\", \"APPLIED\", \"PENDING\"]",
            )?;
            f.retk(0);
            Ok(())
        })?;
        let from = tx_int(f, &d, db, &from_sql, &[Arg::Int(id)])?;
        let gone = f.eqk(from, 0);
        f.if_(gone, |f| missing(f, &d, db, id))?;
        let unknown = f.eqk(from, 5);
        f.if_(unknown, |f| {
            rollback(f, &d, db)?;
            proposal_err(
                f,
                &rt,
                id,
                "has an unknown status; its status cannot be changed",
            )?;
            f.retk(0);
            Ok(())
        })?;
        for fi in 0..STATUSES.len() {
            let from_hit = f.eqk(from, i64::try_from(fi + 1).unwrap_or(0));
            f.if_(from_hit, |f| {
                for (ti, to_name) in STATUSES.iter().enumerate() {
                    if TRANSITIONS.get(fi).is_some_and(|a| a.contains(to_name)) {
                        continue;
                    }
                    let to_hit = f.eqk(to, i64::try_from(ti + 1).unwrap_or(0));
                    f.if_(to_hit, |f| {
                        rollback(f, &d, db)?;
                        proposal_err(f, &rt, id, &transition_tail(fi, ti))?;
                        f.retk(0);
                        Ok(())
                    })?;
                }
                Ok(())
            })?;
        }
        tx_exec(
            f,
            &d,
            db,
            &update,
            &[Arg::Int(id), Arg::Text(status), Arg::Text(reviewer)],
        )?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

fn define_evidence(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "ai.leadEvidenceContext",
        "{h,lead_id} -> {ok:LeadEvidenceContext} | {err:\"Lead with ID <id> not found\"}",
    );
    let d = *d;
    let rt = d.rt;
    let sql = sql_evidence();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_whole(f, &rt, z, "lead_id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bi(f, &d, stmt, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let none = f.eqk(rc, SQLITE_DONE);
        f.if_(none, |f| {
            f.ffi_call(d.f_fin, &[stmt])?;
            lit(f, &rt, "{\"err\":\"Lead with ID ")?;
            oi64(f, &rt, id)?;
            lit(f, &rt, " not found\"}")?;
            f.retk(0);
            Ok(())
        })?;
        let bad = f.nek(rc, SQLITE_ROW);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            f.retk(0);
            Ok(())
        })?;
        ok_col0(f, &d, stmt)?;
        Ok(f.c(0))
    })
}
