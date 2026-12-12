//! RS-V4 #176 (W4-rul), second slice, batch 3: the unified (multi-step) campaigns of the
//! `campaigns.*` operations. Records keep the v3 snake_case names and error texts
//! (`rustsale-core` `campaign/commands.rs`: `Campaign <id> not found`). Timestamps are written
//! as v3 does (`strftime('%Y-%m-%dT%H:%M:%SZ')`).

use super::crm::{bi, bt, id_array, not_found, prep_with, req_arr, stream_rows};
use super::templates::{declare, define_by_id, define_list, sql_paged, NOW};
use super::tx::{begin, bind_all, commit, rollback, tx_exec, tx_int, Arg};
use super::*;
use crate::rt::for_each;

const CAMPAIGN_OBJ: &str = "json_object('id',id,'name',name,'description',description,\
    'channel_type',channel_type,'status',status,'audience_filter_json',audience_filter_json,\
    'schedule_config_json',schedule_config_json,'created_at',created_at,'updated_at',updated_at)";

const STEP_OBJ: &str = "json_object('id',id,'campaign_id',campaign_id,'step_order',step_order,\
    'channel',channel,'delay_minutes',delay_minutes,'condition_type',condition_type,\
    'template_content',template_content,'ai_prompt_override',ai_prompt_override,\
    'created_at',created_at,'template_id',template_id)";

/// The live (not retired) steps of one campaign, in order (v3 `get_campaign_steps`).
fn sql_steps() -> String {
    format!(
        "SELECT {STEP_OBJ} FROM campaign_steps WHERE campaign_id = ?1 AND retired_at IS NULL \
         ORDER BY step_order ASC, id ASC"
    )
}

/// Defines the unified campaign operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_simple(m, d, &mut ops)?;
    define_enroll_impact(m, d, &mut ops)?;
    define_analytics(m, d, &mut ops)?;
    Ok(ops)
}

fn define_simple(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.unifiedCampaigns",
        "{h,limit?,offset?} -> {ok:[Campaign]} newest first",
    );
    define_list(m, d, o, sql_paged(CAMPAIGN_OBJ, "campaigns", "id DESC"))?;

    let o = declare(
        m,
        ops,
        "campaigns.unifiedCampaignSteps",
        "{h,campaign_id} -> {ok:[CampaignStep]} | {err:\"Campaign <id> not found\"}",
    );
    define_steps(m, d, o)?;

    let o = declare(
        m,
        ops,
        "campaigns.startUnifiedCampaign",
        "{h,id} -> {ok:true} | {err:\"Campaign <id> not found\"}; status ACTIVE",
    );
    define_by_id(
        m,
        d,
        o,
        "Campaign",
        &[],
        format!("UPDATE campaigns SET status = 'ACTIVE', updated_at = {NOW} WHERE id = ?1"),
        true,
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.pauseUnifiedCampaign",
        "{h,id} -> {ok:true} | {err:\"Campaign <id> not found\"}; status PAUSED",
    );
    define_by_id(
        m,
        d,
        o,
        "Campaign",
        &[],
        format!("UPDATE campaigns SET status = 'PAUSED', updated_at = {NOW} WHERE id = ?1"),
        true,
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.deleteUnifiedCampaign",
        "{h,id} -> {ok:true} | {err:\"campaign <id> not found\"}; steps and executions go with it",
    );
    define_by_id(
        m,
        d,
        o,
        "campaign",
        &[],
        "DELETE FROM campaigns WHERE id = ?1".to_string(),
        true,
    )
}

/// The steps of campaign `campaign_id`; an unknown campaign is `Campaign <id> not found`, never an
/// empty list (an edit screen must not mistake "no such campaign" for "no steps").
fn define_steps(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        bail_on_err(f)?;
        let probe = prep_with(f, &d, d.e_db, db, "SELECT 1 FROM campaigns WHERE id = ?1")?;
        bi(f, &d, probe, 1, cid)?;
        let rc = f.ffi_call(d.f_step, &[probe])?;
        f.ffi_call(d.f_fin, &[probe])?;
        let gone = f.eqk(rc, SQLITE_DONE);
        f.if_(gone, |f| {
            not_found(f, &rt, "Campaign", cid)?;
            f.retk(0);
            Ok(())
        })?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql_steps())?;
        bi(f, &d, stmt, 1, cid)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

// ---- enroll and save impact -----------------------------------------------------------------

/// The first live step of campaign `?1` (`0` when it has none): lowest `step_order`, then `id`.
const SQL_FIRST_STEP: &str =
    "SELECT COALESCE((SELECT id FROM campaign_steps WHERE campaign_id = ?1 \
    AND retired_at IS NULL ORDER BY step_order ASC, id ASC LIMIT 1), 0)";

const SQL_CAMPAIGN_MISSING: &str =
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM campaigns WHERE id = ?1) THEN 0 ELSE 1 END";

/// One pending send per lead at the first step: `?1` lead ids (JSON array), `?2` campaign, `?3`
/// first step. The send is due after the step's delay (v3 `delay_minutes > 0`), else now; the
/// phone is the lead's.
fn sql_enroll() -> String {
    format!(
        "INSERT INTO campaign_executions (campaign_id, step_id, lead_id, target_phone, \
         target_account_id, status, error_message, scheduled_at, executed_at, created_at) \
         SELECT ?2, ?3, CAST(j.value AS INTEGER), \
         (SELECT phone FROM leads WHERE id = CAST(j.value AS INTEGER)), NULL, 'PENDING', NULL, \
         (SELECT CASE WHEN delay_minutes > 0 \
          THEN strftime('%Y-%m-%dT%H:%M:%SZ','now','+' || delay_minutes || ' minutes') ELSE {NOW} END \
          FROM campaign_steps WHERE id = ?3), NULL, {NOW} \
         FROM json_each(?1) j WHERE true ORDER BY j.key"
    )
}

/// The journey of each enrolled lead: stage `ENROLLED`, active campaign `?2` (v3
/// `update_lead_journey_state`; the other columns keep their values). `?1` lead ids.
fn sql_journey() -> String {
    format!(
        "INSERT INTO lead_journey_states (lead_id, current_stage, active_campaign_id, updated_at) \
         SELECT DISTINCT CAST(value AS INTEGER), 'ENROLLED', ?2, {NOW} FROM json_each(?1) WHERE true \
         ON CONFLICT(lead_id) DO UPDATE SET current_stage = excluded.current_stage, \
         active_campaign_id = excluded.active_campaign_id, updated_at = excluded.updated_at"
    )
}

/// The first submitted step id (`?2`, JSON array of positive ids) that is not a live step of
/// campaign `?1` or repeats an earlier one (v3 `plan_step_changes`, in submitted order).
fn sql_bad_step(column: &str) -> String {
    format!(
        "SELECT COALESCE((SELECT {column} FROM json_each(?2) j WHERE j.value NOT IN \
         (SELECT id FROM campaign_steps WHERE campaign_id = ?1 AND retired_at IS NULL) \
         OR EXISTS (SELECT 1 FROM json_each(?2) k WHERE k.key < j.key AND k.value = j.value) \
         ORDER BY j.key LIMIT 1), 0)"
    )
}

/// The live steps `?2` leaves out that still have customers waiting (`PENDING`), with how many
/// distinct customers, in step order (v3 `get_unified_campaign_save_impact_internal`).
fn sql_impact() -> String {
    "SELECT json_object('step_id',id,'step_order',step_order,'channel',channel,\
     'pending_leads',pending) FROM (SELECT s.id AS id, s.step_order AS step_order, \
     s.channel AS channel, (SELECT COUNT(DISTINCT lead_id) FROM campaign_executions \
     WHERE step_id = s.id AND status = 'PENDING') AS pending FROM campaign_steps s \
     WHERE s.campaign_id = ?1 AND s.retired_at IS NULL \
     AND s.id NOT IN (SELECT value FROM json_each(?2))) WHERE pending > 0 \
     ORDER BY step_order ASC, id ASC"
        .to_string()
}

/// `[id, ...]` of the submitted steps that carry a positive `id` (the others are new). Every
/// element must be an object whose `id`, when present, is a number (sticky `-100` otherwise).
fn submitted_ids(f: &mut Fb<'_>, rt: &Rt, steps: V) -> R<V> {
    let st = sb_open(f)?;
    sb_lit(f, rt, "[")?;
    let first = f.vark(1)?;
    for_each(f, rt, steps, |f, _i, e| {
        let k = kind(f, rt, e)?;
        let is_obj = f.eqk(k, 7);
        require(f, rt, is_obj)?;
        let id = key(f, rt, e, "id")?;
        let has = f.gek(id, 0);
        f.if_(has, |f| {
            let ik = kind(f, rt, id)?;
            let is_num = f.eqk(ik, 4);
            require(f, rt, is_num)?;
            let v = f.call(rt.j.read_i64, &[id])?;
            let pos = f.gtk(v, 0);
            f.if_(pos, |f| {
                let fv = f.get(first);
                let later = f.eqk(fv, 0);
                f.if_(later, |f| {
                    let c = f.c(i64::from(b','));
                    f.call(rt.sb_b, &[c])?;
                    Ok(())
                })?;
                f.setk(first, 0);
                let w = f.c(1);
                f.call(rt.sb_num, &[v, w])?;
                Ok(())
            })
        })
    })?;
    sb_lit(f, rt, "]")?;
    Ok(sb_close(f, st))
}

/// One integer (first column of the first row) from a read-only `SELECT`; a database failure
/// ends the operation.
fn read_int(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = prep_with(f, d, d.e_db, db, sql)?;
    bind_all(f, d, st, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[st])?;
        f.retk(0);
        Ok(())
    })?;
    let z = f.c(0);
    let v = f.ffi_call(d.f_cint, &[st, z])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(v)
}

/// `read_int`, or `tx_int` when the transaction `tx` is open.
fn check_int(f: &mut Fb<'_>, d: &Db, db: V, tx: bool, sql: &str, args: &[Arg]) -> R<V> {
    if tx {
        tx_int(f, d, db, sql, args)
    } else {
        read_int(f, d, db, sql, args)
    }
}

/// The v3 checks of an edit against campaign `cid` and the submitted step ids `ids`: the
/// campaign exists, every id is a live step of it, none repeats. A failed check answers
/// `{"err":..}` and ends the operation (inside a transaction `tx`, after the rollback).
fn plan_check(f: &mut Fb<'_>, d: &Db, db: V, cid: V, ids: V, tx: bool) -> R<()> {
    let rt = d.rt;
    let missing = check_int(f, d, db, tx, SQL_CAMPAIGN_MISSING, &[Arg::Int(cid)])?;
    let bad = check_int(
        f,
        d,
        db,
        tx,
        &sql_bad_step("j.value"),
        &[Arg::Int(cid), Arg::Text(ids)],
    )?;
    let why = check_int(
        f,
        d,
        db,
        tx,
        &sql_bad_step(
            "CASE WHEN j.value NOT IN (SELECT id FROM campaign_steps WHERE campaign_id = ?1 \
             AND retired_at IS NULL) THEN 1 ELSE 2 END",
        ),
        &[Arg::Int(cid), Arg::Text(ids)],
    )?;
    let gone = f.eqk(missing, 1);
    f.if_(gone, |f| {
        if tx {
            rollback(f, d, db)?;
        }
        not_found(f, &rt, "Campaign", cid)?;
        f.retk(0);
        Ok(())
    })?;
    let hit = f.nek(bad, 0);
    f.if_(hit, |f| {
        if tx {
            rollback(f, d, db)?;
        }
        let foreign = f.eqk(why, 1);
        f.if_else(
            foreign,
            |f| {
                lit(f, &rt, "{\"err\":\"Invalid step id ")?;
                oi64(f, &rt, bad)?;
                lit(f, &rt, ": it is not a step of campaign ")?;
                oi64(f, &rt, cid)?;
                lit(f, &rt, "\"}")
            },
            |f| {
                lit(f, &rt, "{\"err\":\"Invalid steps: step id ")?;
                oi64(f, &rt, bad)?;
                lit(f, &rt, " appears twice\"}")
            },
        )?;
        f.retk(0);
        Ok(())
    })
}

fn define_enroll_impact(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.enrollLeadsIntoCampaign",
        "{h,campaign_id,lead_ids} -> {ok:count} | {err:\"Campaign <id> has no steps defined. Cannot enroll leads.\"}",
    );
    define_enroll(m, d, o)?;

    let o = declare(
        m,
        ops,
        "campaigns.unifiedCampaignSaveImpact",
        "{h,campaign_id,steps} -> {ok:[{step_id,step_order,channel,pending_leads}]} | {err:..}",
    );
    define_save_impact(m, d, o)
}

/// Enrolls `lead_ids` at the first live step of campaign `campaign_id` in one transaction: a
/// lead that does not exist rolls everything back (v3 stops at it and keeps the earlier ones).
fn define_enroll(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let (enroll, journey) = (sql_enroll(), sql_journey());
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        let arr = req_arr(f, &rt, z, "lead_ids")?;
        bail_on_err(f)?;
        let n = f.call(rt.j.size, &[arr])?;
        let empty = f.eqk(n, 0);
        f.if_(empty, |f| {
            lit(f, &rt, "{\"ok\":0}")?;
            f.retk(0);
            Ok(())
        })?;
        let ids = id_array(f, &rt, arr)?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let step = tx_int(f, &d, db, SQL_FIRST_STEP, &[Arg::Int(cid)])?;
        let none = f.eqk(step, 0);
        f.if_(none, |f| {
            rollback(f, &d, db)?;
            lit(f, &rt, "{\"err\":\"Campaign ")?;
            oi64(f, &rt, cid)?;
            lit(f, &rt, " has no steps defined. Cannot enroll leads.\"}")?;
            f.retk(0);
            Ok(())
        })?;
        let enrolled = tx_exec(
            f,
            &d,
            db,
            &enroll,
            &[Arg::Text(ids), Arg::Int(cid), Arg::Int(step)],
        )?;
        tx_exec(f, &d, db, &journey, &[Arg::Text(ids), Arg::Int(cid)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, enrolled)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })
}

/// What saving `steps` over campaign `campaign_id` would cost (read-only).
fn define_save_impact(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let sql = sql_impact();
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        let steps = req_arr(f, &rt, z, "steps")?;
        bail_on_err(f)?;
        let ids = submitted_ids(f, &rt, steps)?;
        bail_on_err(f)?;
        plan_check(f, &d, db, cid, ids, false)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bi(f, &d, stmt, 1, cid)?;
        bt(f, &d, stmt, 2, ids)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

// ---- analytics ------------------------------------------------------------------------------

/// Executions of one campaign counted by status (`?1` = campaign), as columns of one row.
const SQL_EXEC_COUNTS: &str = "SELECT COUNT(DISTINCT lead_id) AS enrolled, COUNT(*) AS total, \
    COALESCE(SUM(status = 'PENDING'), 0) AS pending, COALESCE(SUM(status = 'SENT'), 0) AS sent, \
    COALESCE(SUM(status = 'DELIVERED'), 0) AS delivered, \
    COALESCE(SUM(status = 'REPLIED'), 0) AS replied, COALESCE(SUM(status = 'FAILED'), 0) AS failed, \
    COALESCE(SUM(status = 'SKIPPED'), 0) AS skipped \
    FROM campaign_executions WHERE campaign_id = ?1";

/// Customers of the campaign who have a won or qualified deal (v3 `converted_count`).
const SQL_CONVERTED: &str = "SELECT COUNT(DISTINCT ce.lead_id) AS n FROM campaign_executions ce \
    JOIN deals d ON ce.lead_id = d.lead_id WHERE ce.campaign_id = ?1 \
    AND UPPER(d.stage) IN ('WON', 'CLOSED_WON', 'QUALIFIED')";

/// One step's executions by status (v3 `StepAnalytics`).
fn step_count(status: &str) -> String {
    format!(
        "(SELECT COUNT(*) FROM campaign_executions WHERE step_id = cs.id AND status = '{status}')"
    )
}

/// Per step: the live ones and the retired ones that still have executions, live first (v3
/// `get_campaign_steps_for_analytics`).
fn sql_step_breakdown() -> String {
    format!(
        "(SELECT json_group_array(json(o)) FROM (SELECT json_object('step_id',cs.id,\
         'step_order',cs.step_order,'channel',cs.channel,\
         'retired',json(CASE WHEN cs.retired_at IS NULL THEN 'false' ELSE 'true' END),\
         'pending',{},'sent',{},'delivered',{},'replied',{},'failed',{},'skipped',{}) AS o \
         FROM campaign_steps cs WHERE cs.campaign_id = c.id AND (cs.retired_at IS NULL OR EXISTS \
         (SELECT 1 FROM campaign_executions ce WHERE ce.step_id = cs.id)) \
         ORDER BY (cs.retired_at IS NOT NULL) ASC, cs.step_order ASC, cs.id ASC))",
        step_count("PENDING"),
        step_count("SENT"),
        step_count("DELIVERED"),
        step_count("REPLIED"),
        step_count("FAILED"),
        step_count("SKIPPED"),
    )
}

/// The whole `CampaignAnalytics` record of campaign `?1` as one JSON text; no row when the
/// campaign does not exist. Rates are percentages (replied over sent, delivered and replied;
/// converted over enrolled), `0.0` without a base.
fn sql_analytics() -> String {
    format!(
        "SELECT json_object('campaign_id',c.id,'campaign_name',c.name,'campaign_status',c.status,\
         'total_enrolled',e.enrolled,\
         'total_steps',(SELECT COUNT(*) FROM campaign_steps WHERE campaign_id = c.id AND retired_at IS NULL),\
         'total_executions',e.total,'pending_count',e.pending,'sent_count',e.sent,\
         'delivered_count',e.delivered,'replied_count',e.replied,'failed_count',e.failed,\
         'skipped_count',e.skipped,'converted_count',v.n,\
         'response_rate',CASE WHEN e.sent + e.delivered + e.replied > 0 \
          THEN e.replied * 100.0 / (e.sent + e.delivered + e.replied) ELSE 0.0 END,\
         'conversion_rate',CASE WHEN e.enrolled > 0 THEN v.n * 100.0 / e.enrolled ELSE 0.0 END,\
         'step_breakdown',json({})) \
         FROM campaigns c, ({SQL_EXEC_COUNTS}) e, ({SQL_CONVERTED}) v WHERE c.id = ?1",
        sql_step_breakdown()
    )
}

fn define_analytics(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.unifiedCampaignAnalytics",
        "{h,campaign_id} -> {ok:CampaignAnalytics} | {err:\"Campaign <id> not found\"}",
    );
    let d = *d;
    let rt = d.rt;
    let sql = sql_analytics();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bi(f, &d, stmt, 1, cid)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let row = f.eqk(rc, SQLITE_ROW);
        f.if_(row, |f| {
            let z0 = f.c(0);
            let s = f.call(d.c_text, &[stmt, z0])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            ok_raw(f, &rt, s)?;
            f.retk(0);
            Ok(())
        })?;
        let empty = f.eqk(rc, SQLITE_DONE);
        f.if_(empty, |f| {
            f.ffi_call(d.f_fin, &[stmt])?;
            not_found(f, &rt, "Campaign", cid)?;
            f.retk(0);
            Ok(())
        })?;
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        Ok(f.c(0))
    })
}
