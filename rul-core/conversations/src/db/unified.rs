//! RS-V4 #176 (W4-rul), second slice, batch 3: the unified (multi-step) campaigns of the
//! `campaigns.*` operations. Records keep the v3 snake_case names and error texts
//! (`rustsale-core` `campaign/commands.rs`: `Campaign <id> not found`). Timestamps are written
//! as v3 does (`strftime('%Y-%m-%dT%H:%M:%SZ')`).

use super::crm::{bi, prep_with, stream_rows};
use super::templates::{declare, define_by_id, define_list, sql_paged, NOW};
use super::*;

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
            super::crm::not_found(f, &rt, "Campaign", cid)?;
            f.retk(0);
            Ok(())
        })?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql_steps())?;
        bi(f, &d, stmt, 1, cid)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}
