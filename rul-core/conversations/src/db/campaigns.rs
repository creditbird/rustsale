//! RS-V4 #176 (W4-rul), second slice: the `campaigns.*` operations of the `db` module. This first
//! batch is the Zalo outreach templates (`outreach_templates`), built from the same generic
//! helpers as `templates.rs`. Records keep the v3 snake_case names and error texts
//! (`rustsale-core` `db.rs` / `commands.rs`: `outreach template <id> not found`).

use super::crm::{bi, bopt, opt_nat, prep_with, stream_rows};
use super::templates::{
    declare, define_by_id, define_create, define_list, define_update, sql_paged, Fld, NOW,
};
use super::tx::{begin, commit, reject, tx_exec, tx_int, Arg};
use super::*;

/// `now` as v3 writes it (`chrono` RFC 3339, UTC); SQLite gives milliseconds.
const NOW_RFC: &str = "strftime('%Y-%m-%dT%H:%M:%f+00:00','now')";

/// The v3 `assigned_account_ids_json` as a JSON array of positive integers: anything else is `[]`
/// (v3 `serde_json::from_str::<Vec<i64>>(..).unwrap_or_default()`).
fn ids_array(col: &str) -> String {
    format!(
        "CASE WHEN NOT json_valid({col}) THEN '[]' WHEN json_type({col}) != 'array' THEN '[]' \
         WHEN EXISTS (SELECT 1 FROM json_each({col}) WHERE type != 'integer') THEN '[]' ELSE {col} END"
    )
}

/// 1 when the campaign has at least one account and every id is positive (v3
/// `has_valid_assigned_account`).
fn ids_valid(col: &str) -> String {
    format!(
        "CASE WHEN NOT json_valid({col}) THEN 0 WHEN json_type({col}) != 'array' THEN 0 \
         WHEN json_array_length({col}) = 0 THEN 0 \
         WHEN EXISTS (SELECT 1 FROM json_each({col}) WHERE type != 'integer' OR value <= 0) THEN 0 \
         ELSE 1 END"
    )
}

fn wa_obj() -> String {
    format!(
        "json_object('id',id,'name',name,'template_id',template_id,'status',status,\
         'total_recipients',total_recipients,'sent_count',sent_count,'delivered_count',delivered_count,\
         'read_count',read_count,'failed_count',failed_count,'skipped_count',skipped_count,\
         'assigned_account_ids',json({ids}),\
         'rate_limit_min_delay_secs',rate_limit_min_delay_secs,\
         'rate_limit_max_delay_secs',rate_limit_max_delay_secs,\
         'burst_limit_per_batch',burst_limit_per_batch,'burst_pause_secs',burst_pause_secs,\
         'quiet_hours_enabled',json(CASE WHEN quiet_hours_enabled != 0 THEN 'true' ELSE 'false' END),\
         'quiet_hours_start',quiet_hours_start,'quiet_hours_end',quiet_hours_end,\
         'timezone',timezone,'last_heartbeat_at',last_heartbeat_at,'started_at',started_at,\
         'completed_at',completed_at,'created_at',created_at,'updated_at',updated_at)",
        ids = ids_array("assigned_account_ids_json")
    )
}

const RECIPIENT_OBJ: &str = "json_object('id',id,'campaign_id',campaign_id,'lead_id',lead_id,\
    'recipient_phone_raw',recipient_phone_raw,'recipient_phone_e164',recipient_phone_e164,\
    'recipient_jid',recipient_jid,'assigned_channel_account_id',assigned_channel_account_id,\
    'status',status,'skip_reason',skip_reason,'rendered_text',rendered_text,\
    'rendered_image_url',rendered_image_url,'message_id',message_id,'outbox_job_id',outbox_job_id,\
    'attempt_count',attempt_count,'last_attempt_at',last_attempt_at,'last_error',last_error,\
    'created_at',created_at,'updated_at',updated_at)";

const MSG_NO_ROWS: &str = "Database query error: Query returned no rows";
const MSG_NO_ACCOUNT: &str =
    "Invalid campaign: at least one valid WhatsApp account is required to start the campaign";

const OUTREACH_OBJ: &str =
    "json_object('id',id,'name',name,'content',content,'image_url',image_url,'created_at',created_at)";

const OUTREACH_FLDS: &[Fld] = &[Fld::Req("name"), Fld::Req("content"), Fld::Opt("image_url")];

fn sql_insert_outreach() -> String {
    format!(
        "INSERT INTO outreach_templates (name, content, image_url, created_at) VALUES (?1, ?2, ?3, {NOW})"
    )
}

/// `?1` id, `?2` name, `?3` content, `?4` image url.
const SQL_UPDATE_OUTREACH: &str =
    "UPDATE outreach_templates SET name = ?2, content = ?3, image_url = ?4 WHERE id = ?1";
const SQL_DELETE_OUTREACH: &str = "DELETE FROM outreach_templates WHERE id = ?1";

/// Defines the campaigns operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_outreach(m, d, &mut ops)?;
    define_wa_reads(m, d, &mut ops)?;
    define_wa_state(m, d, &mut ops)?;
    Ok(ops)
}

fn define_outreach(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.outreachTemplates",
        "{h,limit?,offset?} -> {ok:[OutreachTemplate]} by id",
    );
    define_list(
        m,
        d,
        o,
        sql_paged(OUTREACH_OBJ, "outreach_templates", "id ASC"),
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.createOutreachTemplate",
        "{h,name,content,image_url?} -> {ok:id}",
    );
    define_create(m, d, o, OUTREACH_FLDS, sql_insert_outreach(), None)?;

    let o = declare(
        m,
        ops,
        "campaigns.updateOutreachTemplate",
        "{h,id,name,content,image_url?} -> {ok:true} | {err:\"outreach template <id> not found\"}",
    );
    define_update(
        m,
        d,
        o,
        "outreach template",
        OUTREACH_FLDS,
        SQL_UPDATE_OUTREACH.to_string(),
        None,
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.deleteOutreachTemplate",
        "{h,id} -> {ok:true} | {err:\"outreach template <id> not found\"}",
    );
    define_by_id(
        m,
        d,
        o,
        "outreach template",
        &[],
        SQL_DELETE_OUTREACH.to_string(),
        true,
    )
}

/// One row by `id` as `{ok:<json>}`; a missing row is `Database query error: Query returned no rows` (as `leads.get`).
fn define_get(m: &mut Module, d: &Db, fid: Fid, sql: String) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bi(f, &d, stmt, 1, id)?;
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
            lit(f, &rt, &format!("{{\"err\":\"{MSG_NO_ROWS}\"}}"))?;
            f.retk(0);
            Ok(())
        })?;
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        Ok(f.c(0))
    })
}

/// The recipients of one campaign: `?1` campaign id, `?2` limit, `?3` offset (v3: default 100,
/// at most 1000, ordered by id).
fn define_recipients(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let sql = format!(
        "SELECT {RECIPIENT_OBJ} FROM whatsapp_campaign_recipients WHERE campaign_id = ?1 \
         ORDER BY id ASC LIMIT MIN(COALESCE(?2, 100), 1000) OFFSET COALESCE(?3, 0)"
    );
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bi(f, &d, stmt, 1, cid)?;
        bopt(f, &d, stmt, 2, limit)?;
        bopt(f, &d, stmt, 3, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

fn define_wa_reads(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.whatsappCampaign",
        "{h,id} -> {ok:WhatsAppCampaign} | {err:\"Database query error: Query returned no rows\"}",
    );
    define_get(
        m,
        d,
        o,
        format!(
            "SELECT {} FROM whatsapp_outreach_campaigns WHERE id = ?1",
            wa_obj()
        ),
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.whatsappCampaigns",
        "{h,limit?,offset?} -> {ok:[WhatsAppCampaign]} newest first",
    );
    define_list(
        m,
        d,
        o,
        sql_paged(&wa_obj(), "whatsapp_outreach_campaigns", "id DESC"),
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.whatsappCampaignRecipients",
        "{h,campaign_id,limit?,offset?} -> {ok:[Recipient]} by id",
    );
    define_recipients(m, d, o)
}

/// Resume: the campaign must exist and have valid accounts (v3 `resume_campaign`).
fn define_resume(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let check = format!(
        "SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM whatsapp_outreach_campaigns WHERE id = ?1) THEN 1 \
         WHEN (SELECT {} FROM whatsapp_outreach_campaigns WHERE id = ?1) = 0 THEN 2 ELSE 0 END",
        ids_valid("assigned_account_ids_json")
    );
    let update = format!(
        "UPDATE whatsapp_outreach_campaigns SET status = 'queued', updated_at = {NOW_RFC} \
         WHERE id = ?1 AND status IN ('paused', 'draft')"
    );
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let code = tx_int(f, &d, db, &check, &[Arg::Int(id)])?;
        reject(f, &d, db, code, &[(1, MSG_NO_ROWS), (2, MSG_NO_ACCOUNT)])?;
        tx_exec(f, &d, db, &update, &[Arg::Int(id)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

fn define_wa_state(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.pauseWhatsappCampaign",
        "{h,id} -> {ok:true}; only a running, queued or draft campaign changes",
    );
    define_by_id(
        m,
        d,
        o,
        "WhatsApp campaign",
        &[],
        format!(
            "UPDATE whatsapp_outreach_campaigns SET status = 'paused', updated_at = {NOW_RFC} \
             WHERE id = ?1 AND status IN ('running', 'queued', 'draft')"
        ),
        false,
    )?;

    let o = declare(
        m,
        ops,
        "campaigns.resumeWhatsappCampaign",
        "{h,id} -> {ok:true} | {err:\"Database query error: Query returned no rows\"} | {err:\"Invalid campaign: ...\"}",
    );
    define_resume(m, d, o)?;

    let o = declare(
        m,
        ops,
        "campaigns.cancelWhatsappCampaign",
        "{h,id} -> {ok:true}; pending recipients become skipped, counters are refreshed",
    );
    define_by_id(
        m,
        d,
        o,
        "WhatsApp campaign",
        &CANCEL_PRE,
        sql_refresh_counters(),
        false,
    )
}

const CANCEL_PRE: [&str; 2] = [
    "UPDATE whatsapp_outreach_campaigns SET status = 'cancelled', \
     updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE id = ?1",
    "UPDATE whatsapp_campaign_recipients SET status = 'skipped', skip_reason = 'campaign_cancelled', \
     updated_at = strftime('%Y-%m-%dT%H:%M:%f+00:00','now') WHERE campaign_id = ?1 AND status = 'pending'",
];

/// v3 `refresh_campaign_counters` for a cancelled campaign (its status stays `cancelled`).
fn sql_refresh_counters() -> String {
    let n = |cond: &str| {
        format!("(SELECT COUNT(*) FROM whatsapp_campaign_recipients WHERE campaign_id = ?1{cond})")
    };
    format!(
        "UPDATE whatsapp_outreach_campaigns SET total_recipients = {total}, sent_count = {sent}, \
         delivered_count = {delivered}, read_count = {read}, failed_count = {failed}, \
         skipped_count = {skipped}, updated_at = {NOW_RFC} WHERE id = ?1",
        total = n(""),
        sent = n(" AND status IN ('sent', 'delivered', 'read')"),
        delivered = n(" AND status IN ('delivered', 'read')"),
        read = n(" AND status = 'read'"),
        failed = n(" AND status IN ('failed', 'blocked', 'delivery_unknown')"),
        skipped = n(" AND status = 'skipped'"),
    )
}
