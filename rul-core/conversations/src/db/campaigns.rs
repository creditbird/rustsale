//! RS-V4 #176 (W4-rul), second slice: the `campaigns.*` operations of the `db` module. This first
//! batch is the Zalo outreach templates (`outreach_templates`), built from the same generic
//! helpers as `templates.rs`. Records keep the v3 snake_case names and error texts
//! (`rustsale-core` `db.rs` / `commands.rs`: `outreach template <id> not found`).

use super::crm::{bi, bopt, id_array, opt_nat, opt_str, prep_with, req_arr, stream_rows};
use super::templates::{
    declare, define_by_id, define_create, define_list, define_update, sql_paged, Fld, NOW,
};
use super::tx::{begin, commit, opt_signed, opt_tri, reject, rollback, tx_exec, tx_int, Arg};
use super::*;
use crate::rt::{for_each, mval, TPL_BADVARS, TPL_DEEP, TPL_LONG};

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
    define_wa_create(m, d, &mut ops)?;
    define_populate(m, d, &mut ops)?;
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

const MSG_NAME_EMPTY: &str = "Invalid campaign: name must not be empty";
const MSG_NO_ACCOUNT_DRAFT: &str = "Invalid campaign: at least one WhatsApp account is required; connect an account and assign it to the campaign";
const MSG_BAD_DELAYS: &str =
    "Invalid rate limit delays: min_delay must be non-negative and <= max_delay";

/// The delay a request leaves out (v3 `rate_limit_min_delay_secs.unwrap_or(8)` / `max .. 20`).
/// `?4` / `?5` are the presence and value of the minimum, `?6` / `?7` those of the maximum.
const MIN_DELAY: &str = "(CASE WHEN ?4 = 1 THEN ?5 ELSE 8 END)";
const MAX_DELAY: &str = "(CASE WHEN ?6 = 1 THEN ?7 ELSE 20 END)";

/// v3 `create_campaign` checks, in v3 order: `1` empty name, `2` no valid account, `3` bad
/// delays, else `0`. `?1` trimmed name, `?3` the accounts as a JSON array, `?4..?7` the delays.
fn sql_check_create() -> String {
    format!(
        "SELECT CASE WHEN ?1 = '' THEN 1 WHEN {ids} = 0 THEN 2 \
         WHEN {MIN_DELAY} < 0 OR {MAX_DELAY} < {MIN_DELAY} THEN 3 ELSE 0 END",
        ids = ids_valid("?3")
    )
}

/// `?1` name, `?2` template id, `?3` accounts, `?4..?7` delays, `?8` burst limit, `?9` burst
/// pause, `?10` quiet hours (`-1` absent, else 0 / 1), `?11` start, `?12` end, `?13` timezone.
fn sql_insert_wa() -> String {
    format!(
        "INSERT INTO whatsapp_outreach_campaigns (name, template_id, status, assigned_account_ids_json, \
         rate_limit_min_delay_secs, rate_limit_max_delay_secs, burst_limit_per_batch, burst_pause_secs, \
         quiet_hours_enabled, quiet_hours_start, quiet_hours_end, timezone, created_at, updated_at) \
         VALUES (?1, ?2, 'draft', ?3, {MIN_DELAY}, {MAX_DELAY}, COALESCE(?8, 25), COALESCE(?9, 60), \
         CASE WHEN ?10 = 0 THEN 0 ELSE 1 END, COALESCE(?11, '22:00'), COALESCE(?12, '07:30'), \
         COALESCE(?13, 'Asia/Ho_Chi_Minh'), {NOW_RFC}, {NOW_RFC})"
    )
}

/// `campaigns.createWhatsappCampaign` (v3 `create_campaign`): one draft campaign, checked and
/// inserted in one `BEGIN IMMEDIATE`.
fn define_wa_create(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.createWhatsappCampaign",
        "{h,name,template_id?,assigned_account_ids:[id],rate_limit_min_delay_secs?,rate_limit_max_delay_secs?,\
         burst_limit_per_batch?,burst_pause_secs?,quiet_hours_enabled?,quiet_hours_start?,quiet_hours_end?,timezone?} \
         -> {ok:id} | {err:\"Invalid campaign: ...\"} | {err:\"Invalid rate limit delays: ...\"}",
    );
    let (d, check, insert) = (*d, sql_check_create(), sql_insert_wa());
    let rt = d.rt;
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let raw = req_s(f, &rt, z, "name")?;
        let template = opt_nat(f, &rt, z, "template_id")?;
        let arr = req_arr(f, &rt, z, "assigned_account_ids")?;
        let (min_p, min_v) = opt_signed(f, &rt, z, "rate_limit_min_delay_secs")?;
        let (max_p, max_v) = opt_signed(f, &rt, z, "rate_limit_max_delay_secs")?;
        let burst = opt_nat(f, &rt, z, "burst_limit_per_batch")?;
        let pause = opt_nat(f, &rt, z, "burst_pause_secs")?;
        let quiet = opt_tri(f, &rt, z, "quiet_hours_enabled")?;
        let start = opt_str(f, &rt, z, "quiet_hours_start")?;
        let end = opt_str(f, &rt, z, "quiet_hours_end")?;
        let tz = opt_str(f, &rt, z, "timezone")?;
        bail_on_err(f)?;
        let ids = id_array(f, &rt, arr)?;
        bail_on_err(f)?;
        let name = f.call(rt.trim, &[raw])?;
        let args = [
            Arg::Text(name),
            Arg::IntOpt(template),
            Arg::Text(ids),
            Arg::Int(min_p),
            Arg::Int(min_v),
            Arg::Int(max_p),
            Arg::Int(max_v),
            Arg::IntOpt(burst),
            Arg::IntOpt(pause),
            Arg::Int(quiet),
            Arg::TextOpt(start),
            Arg::TextOpt(end),
            Arg::TextOpt(tz),
        ];
        begin(f, &d, db)?;
        let code = tx_int(f, &d, db, &check, args.get(..7).unwrap_or(&args))?;
        reject(
            f,
            &d,
            db,
            code,
            &[
                (1, MSG_NAME_EMPTY),
                (2, MSG_NO_ACCOUNT_DRAFT),
                (3, MSG_BAD_DELAYS),
            ],
        )?;
        tx_exec(f, &d, db, &insert, &args)?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })
}

/// v3 `populate_recipients` insert for one recipient. `?1` campaign, `?2` lead, `?3` raw phone,
/// `?4` E.164 (`invalid_<raw>` when invalid), `?5` JID, `?6` 1 when the phone is valid, `?7`
/// rendered text, `?8` the trimmed raw phone. A suppressed or invalid phone is stored `skipped`
/// with its reason and no text; an existing row (unique key) is left alone.
fn sql_insert_recipient() -> String {
    format!(
        "INSERT OR IGNORE INTO whatsapp_campaign_recipients (campaign_id, lead_id, \
         recipient_phone_raw, recipient_phone_e164, recipient_jid, status, skip_reason, \
         rendered_text, created_at, updated_at) \
         SELECT ?1, ?2, ?3, ?4, ?5, \
         CASE WHEN sup.r IS NOT NULL OR ?6 = 0 THEN 'skipped' ELSE 'pending' END, \
         CASE WHEN ?6 = 0 THEN 'invalid_phone_number' WHEN sup.r IS NULL THEN NULL \
              WHEN instr(sup.r, 'suppressed') > 0 THEN sup.r ELSE sup.r || '_suppressed' END, \
         CASE WHEN ?6 = 1 AND sup.r IS NULL THEN ?7 ELSE NULL END, {NOW_RFC}, {NOW_RFC} \
         FROM (SELECT (SELECT reason FROM contact_suppression_list WHERE ?6 = 1 \
               AND channel = 'whatsapp' AND phone_or_email IN (?4, '+' || ?4, ?8) LIMIT 1) AS r) AS sup"
    )
}

/// v3 `refresh_campaign_counters` after a populate: counters from the recipient rows, and a
/// running / queued campaign with no active recipient left (and a non-zero previous total)
/// completes.
fn sql_refresh_all() -> String {
    let n = |cond: &str| {
        format!("(SELECT COUNT(*) FROM whatsapp_campaign_recipients WHERE campaign_id = ?1{cond})")
    };
    let done = format!(
        "{active} = 0 AND total_recipients > 0 AND status IN ('running', 'queued')",
        active = n(" AND status IN ('pending', 'running')")
    );
    format!(
        "UPDATE whatsapp_outreach_campaigns SET total_recipients = {total}, sent_count = {sent}, \
         delivered_count = {delivered}, read_count = {read}, failed_count = {failed}, \
         skipped_count = {skipped}, \
         status = CASE WHEN {done} THEN 'completed' ELSE status END, \
         completed_at = CASE WHEN {done} THEN COALESCE(completed_at, {NOW_RFC}) ELSE completed_at END, \
         updated_at = {NOW_RFC} WHERE id = ?1",
        total = n(""),
        sent = n(" AND status IN ('sent', 'delivered', 'read')"),
        delivered = n(" AND status IN ('delivered', 'read')"),
        read = n(" AND status = 'read'"),
        failed = n(" AND status IN ('failed', 'blocked', 'delivery_unknown')"),
        skipped = n(" AND status = 'skipped'"),
    )
}

/// `campaigns.populateWhatsappCampaignRecipients` (v3 `populate_recipients`): every recipient is
/// validated, checked against the suppression list, rendered (`render_tpl`, seeded from the
/// campaign and the lead) and inserted in one `BEGIN IMMEDIATE`; then the counters are refreshed.
fn define_populate(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "campaigns.populateWhatsappCampaignRecipients",
        "{h,campaign_id,recipients:[{lead_id?,recipient_phone_raw,template?,lead_vars?:{k:string}}],template?} \
         -> {ok:rows inserted} | {err:\"template_too_deep\"} | {err:\"template_too_long\"}",
    );
    let (d, insert, counters) = (*d, sql_insert_recipient(), sql_refresh_all());
    let rt = d.rt;
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cid = req_i(f, &rt, z, "campaign_id")?;
        let arr = req_arr(f, &rt, z, "recipients")?;
        let over = opt_str(f, &rt, z, "template")?;
        bail_on_err(f)?;
        // Every recipient is checked before anything is written.
        for_each(f, &rt, arr, |f, _, e| {
            let k = kind(f, &rt, e)?;
            let is_obj = f.eqk(k, 7);
            require(f, &rt, is_obj)?;
            req_s(f, &rt, e, "recipient_phone_raw")?;
            opt_nat(f, &rt, e, "lead_id")?;
            opt_str(f, &rt, e, "template")?;
            let lv = key(f, &rt, e, "lead_vars")?;
            let has = f.gek(lv, 0);
            f.if_(has, |f| {
                let k = kind(f, &rt, lv)?;
                let ok = f.eqk(k, 7);
                require(f, &rt, ok)
            })
        })?;
        bail_on_err(f)?;
        let empty = s_lit(f, &rt, "")?;
        let tpl_def = f.var(empty)?;
        let has_over = f.gek(over, 0);
        f.if_(has_over, |f| {
            f.set(tpl_def, over);
            Ok(())
        })?;
        let country = s_lit(f, &rt, "84")?;
        let pre = s_lit(f, &rt, "invalid_")?;
        let mark = f.ld64k(ST, W_BUMP);
        let count = f.vark(0)?;
        begin(f, &d, db)?;
        for_each(f, &rt, arr, |f, idx, e| {
            // Each recipient reuses the same scratch space.
            f.st64k(ST, W_BUMP, mark);
            let raw = req_s(f, &rt, e, "recipient_phone_raw")?;
            let lead = opt_nat(f, &rt, e, "lead_id")?;
            let own = opt_str(f, &rt, e, "template")?;
            let vars = key(f, &rt, e, "lead_vars")?;
            let dv = f.get(tpl_def);
            let tpl = f.var(dv)?;
            let has_own = f.gek(own, 0);
            f.if_(has_own, |f| {
                f.set(tpl, own);
                Ok(())
            })?;
            let e164 = f.call(rt.e164, &[raw, country])?;
            let valid = f.gek(e164, 0);
            let text = f.var(e164)?;
            let bad = f.not(valid);
            f.if_(bad, |f| {
                let t = f.call(rt.cat, &[pre, raw])?;
                f.set(text, t);
                Ok(())
            })?;
            let e164_v = f.get(text);
            let jid = f.call(rt.phone_to_jid, &[e164_v])?;
            let rendered = f.vark(-1)?;
            f.if_(valid, |f| {
                // Seed: campaign and lead (or the position), so a retry renders the same text.
                let cm = f.andk(cid, 0x7fff_ffff);
                let a = f.mulk(cm, 40_503);
                let who = f.var(idx)?;
                let has_lead = f.gek(lead, 0);
                f.if_(has_lead, |f| {
                    f.set(who, lead);
                    Ok(())
                })?;
                let wv = f.get(who);
                let wm = f.andk(wv, 0x7fff_ffff);
                let sum = f.add(a, wm);
                let seed = f.andk(sum, 0x7fff_ffff);
                let tpl_v = f.get(tpl);
                let r = f.call(rt.render_tpl, &[tpl_v, vars, seed])?;
                reject(
                    f,
                    &d,
                    db,
                    r,
                    &[
                        (TPL_DEEP, "template_too_deep"),
                        (TPL_LONG, "template_too_long"),
                    ],
                )?;
                let badvars = f.eqk(r, TPL_BADVARS);
                f.if_(badvars, |f| {
                    rollback(f, &d, db)?;
                    let c = f.c(ERR_INVALID_REQUEST);
                    f.call(rt.err, &[c])?;
                    f.retk(0);
                    Ok(())
                })?;
                f.set(rendered, r);
                Ok(())
            })?;
            let trimmed = f.call(rt.trim, &[raw])?;
            let v01 = mval(f, valid)?;
            let rv = f.get(rendered);
            let args = [
                Arg::Int(cid),
                Arg::IntOpt(lead),
                Arg::Text(raw),
                Arg::Text(e164_v),
                Arg::Text(jid),
                Arg::Int(v01),
                Arg::TextOpt(rv),
                Arg::Text(trimmed),
            ];
            let n = tx_exec(f, &d, db, &insert, &args)?;
            let c0 = f.get(count);
            let c1 = f.add(c0, n);
            f.set(count, c1);
            Ok(())
        })?;
        tx_exec(f, &d, db, &counters, &[Arg::Int(cid)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        let total = f.get(count);
        oi64(f, &rt, total)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })
}
