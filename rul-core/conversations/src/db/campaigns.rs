//! RS-V4 #176 (W4-rul), second slice: the `campaigns.*` operations of the `db` module. This first
//! batch is the Zalo outreach templates (`outreach_templates`), built from the same generic
//! helpers as `templates.rs`. Records keep the v3 snake_case names and error texts
//! (`rustsale-core` `db.rs` / `commands.rs`: `outreach template <id> not found`).

use super::templates::{
    declare, define_by_id, define_create, define_list, define_update, sql_paged, Fld, NOW,
};
use super::*;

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
