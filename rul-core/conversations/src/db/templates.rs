//! RS-V4 #176 (W4-rul), first slice: the message templates (`templates`), their folders
//! (`template_folders`), the email templates (`email_templates`) and the SMTP accounts
//! (`smtp_servers`) on top of the `db` module.
//!
//! Records keep the v3 snake_case field names and error text (`crates/rustsale-core`
//! `get_templates`, `create_template`, `save_smtp_server`, ...). Every write runs in one
//! `BEGIN IMMEDIATE` transaction; the four lists take an optional `limit` / `offset` (no `limit`,
//! or `0`, answers every row) so a long table can be read in pages under the 1 MB reply cap.
//! `templates.smtpAccounts` never returns the password. See `docs/v4/rul-core-db.md`
//! ("Templates, folders, email templates, SMTP accounts") for the op contract.

use super::crm::{bopt, bt_opt, not_found, opt_nat, opt_str, prep_with, str_or, stream_rows};
use super::tx::{
    begin, bind_signed, commit, miss_if_zero, opt_signed, opt_tri, opt_trimmed, reject, rollback,
    tx_exec, tx_int, Arg,
};
use super::*;

/// v3 `strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`.
pub(super) const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";

const EMAIL_OBJ: &str =
    "json_object('id',id,'name',name,'subject',subject,'content',content,'created_at',created_at)";
const TPL_OBJ: &str = "json_object('id',id,'folder_id',folder_id,'name',name,'channel',channel,'stage',stage,'subject',subject,'content',content,'media_url',media_url,'ai_prompt',ai_prompt,'tags_json',tags_json,'usage_count',usage_count,'last_used_at',last_used_at,'created_at',created_at,'updated_at',updated_at)";
const FOLDER_OBJ: &str = "json_object('id',id,'name',name,'color',color,'created_at',created_at,'updated_at',updated_at)";
/// The managed SMTP account: no `password`, no `created_at` (v3 `ManagedSmtpAccount`).
const SMTP_OBJ: &str = "json_object('id',id,'name',name,'host',host,'port',port,'username',username,'from_email',from_email,'from_name',from_name,'security',security)";

const MSG_CHANNEL: &str =
    "invalid template channel: expected one of zalo, whatsapp, messenger, facebook, email";
const MSG_PORT: &str = "port is out of range";

/// `?{n}` is a channel the v3 `validate_template_channel` accepts (`0`) or not (`1`).
fn sql_check_channel(n: usize) -> String {
    format!(
        "SELECT CASE WHEN ?{n} IN ('zalo','whatsapp','messenger','facebook','email') THEN 0 ELSE 1 END"
    )
}

/// One page of `table` ordered by `order`: `?1` limit (NULL or 0 = all), `?2` offset (NULL = 0).
pub(super) fn sql_paged(obj: &str, table: &str, order: &str) -> String {
    format!(
        "SELECT {obj} FROM {table} ORDER BY {order} LIMIT CASE WHEN ?1 > 0 THEN ?1 ELSE -1 END OFFSET COALESCE(?2, 0)"
    )
}

/// v3 `get_templates` filters, then the page. `?1` channel, `?2` folder id, `?3` unfiled (0/1),
/// `?4` stage, `?5` search text, `?6` tag, `?7` limit, `?8` offset. A NULL filter does not filter.
fn sql_templates() -> String {
    format!(
        "SELECT {TPL_OBJ} FROM templates WHERE \
(NULLIF(?1, '') IS NULL OR lower(?1) = 'all' OR lower(channel) = lower(?1)) \
AND (?2 IS NULL OR CASE WHEN ?2 > 0 THEN folder_id = ?2 WHEN ?2 = -1 THEN folder_id IS NULL ELSE 1 END) \
AND (?3 IS NULL OR CASE WHEN ?3 = 1 THEN folder_id IS NULL ELSE folder_id IS NOT NULL END) \
AND (NULLIF(?4, '') IS NULL OR lower(?4) = 'all' OR stage = ?4) \
AND (NULLIF(?5, '') IS NULL OR name LIKE '%' || ?5 || '%' OR content LIKE '%' || ?5 || '%' OR subject LIKE '%' || ?5 || '%') \
AND (NULLIF(?6, '') IS NULL OR lower(?6) = 'all' OR tags_json LIKE '%' || ?6 || '%') \
ORDER BY updated_at DESC, id DESC LIMIT CASE WHEN ?7 > 0 THEN ?7 ELSE -1 END OFFSET COALESCE(?8, 0)"
    )
}

fn sql_insert_email() -> String {
    format!("INSERT INTO email_templates (name, subject, content, created_at) VALUES (?1, ?2, ?3, {NOW})")
}

/// `?1` id, `?2` name, `?3` subject, `?4` content.
const SQL_UPDATE_EMAIL: &str =
    "UPDATE email_templates SET name = ?2, subject = ?3, content = ?4 WHERE id = ?1";
const SQL_DELETE_EMAIL: &str = "DELETE FROM email_templates WHERE id = ?1";

/// `?1` folder id, `?2` name, `?3` channel, `?4` stage, `?5` subject, `?6` content, `?7` media
/// url, `?8` AI prompt, `?9` tags JSON.
fn sql_insert_template() -> String {
    format!(
        "INSERT INTO templates (folder_id, name, channel, stage, subject, content, media_url, ai_prompt, tags_json, usage_count, last_used_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, {NOW}, {NOW})"
    )
}

/// `?1` id, then the fields of [`sql_insert_template`] as `?2..?10`.
fn sql_update_template() -> String {
    format!(
        "UPDATE templates SET folder_id = ?2, name = ?3, channel = ?4, stage = ?5, subject = ?6, content = ?7, media_url = ?8, ai_prompt = ?9, tags_json = ?10, updated_at = {NOW} WHERE id = ?1"
    )
}

const SQL_DELETE_TEMPLATE: &str = "DELETE FROM templates WHERE id = ?1";

fn sql_usage() -> String {
    format!(
        "UPDATE templates SET usage_count = usage_count + 1, last_used_at = {NOW}, updated_at = {NOW} WHERE id = ?1"
    )
}

/// `?1` name, `?2` color.
fn sql_insert_folder() -> String {
    format!("INSERT INTO template_folders (name, color, created_at, updated_at) VALUES (?1, ?2, {NOW}, {NOW})")
}

const SQL_UNFILE: &str = "UPDATE templates SET folder_id = NULL WHERE folder_id = ?1";
const SQL_DELETE_FOLDER: &str = "DELETE FROM template_folders WHERE id = ?1";
const SQL_DELETE_SMTP: &str = "DELETE FROM smtp_servers WHERE id = ?1";

/// Port, then the id of an update: `1` port out of range, `2` the id (> 0) is not an SMTP server.
/// `?1` id (NULL = new), `?2` port.
const SQL_CHECK_SMTP: &str = "SELECT CASE WHEN ?2 NOT BETWEEN 1 AND 65535 THEN 1 \
WHEN COALESCE(?1, 0) > 0 AND NOT EXISTS (SELECT 1 FROM smtp_servers WHERE id = ?1) THEN 2 \
ELSE 0 END";

/// Insert, or update when `?1 > 0`; a blank password keeps the stored one (v3), `created_at` of an
/// existing row is kept, an empty one on insert is now. `?1` id, `?2` name, `?3` host, `?4` port,
/// `?5` username, `?6` password, `?7` from email, `?8` from name, `?9` security, `?10` created at.
fn sql_save_smtp() -> String {
    format!(
        "INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at) \
VALUES (CASE WHEN COALESCE(?1, 0) > 0 THEN ?1 END, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, CASE WHEN ?10 = '' THEN {NOW} ELSE ?10 END) \
ON CONFLICT(id) DO UPDATE SET name = excluded.name, host = excluded.host, port = excluded.port, \
username = excluded.username, \
password = CASE WHEN trim(excluded.password) = '' THEN smtp_servers.password ELSE excluded.password END, \
from_email = excluded.from_email, from_name = excluded.from_name, security = excluded.security"
    )
}

/// The id the save answers: the given one, or the row just inserted.
const SQL_SAVED_ID: &str =
    "SELECT CASE WHEN COALESCE(?1, 0) > 0 THEN ?1 ELSE last_insert_rowid() END";

/// How one request member becomes a bound argument.
#[derive(Clone, Copy)]
pub(super) enum Fld {
    /// Required string.
    Req(&'static str),
    /// String, NULL when absent.
    Opt(&'static str),
    /// Non-negative integer, NULL when absent.
    Nat(&'static str),
}

/// Reads the members of `flds` from the request; a bad member is the sticky `-100`.
fn read_flds(f: &mut Fb<'_>, rt: &Rt, obj: V, flds: &[Fld]) -> R<Vec<Arg>> {
    let mut out = Vec::with_capacity(flds.len());
    for fl in flds {
        out.push(match *fl {
            Fld::Req(n) => Arg::Text(req_s(f, rt, obj, n)?),
            Fld::Opt(n) => Arg::TextOpt(opt_str(f, rt, obj, n)?),
            Fld::Nat(n) => Arg::IntOpt(opt_nat(f, rt, obj, n)?),
        });
    }
    Ok(out)
}

/// The channel check run in the transaction before a write: the channel is placeholder `?sql_n`,
/// and the check is bound to the first `upto` arguments.
#[derive(Clone, Copy)]
pub(super) struct Check {
    sql_n: usize,
    upto: usize,
}

pub(super) fn declare(
    m: &mut Module,
    ops: &mut Vec<(&'static str, Fid)>,
    name: &'static str,
    doc: &str,
) -> Fid {
    let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
    ops.push((name, fid));
    fid
}

/// A list: `{h,limit?,offset?}` -> `{ok:[row]}`.
pub(super) fn define_list(m: &mut Module, d: &Db, fid: Fid, sql: String) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bopt(f, &d, stmt, 1, limit)?;
        bopt(f, &d, stmt, 2, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

/// An insert: the members `flds` bound to `?1..`; answers `{ok:<new id>}`. `check` is the optional
/// channel check (`sql_n` is the placeholder of the channel).
pub(super) fn define_create(
    m: &mut Module,
    d: &Db,
    fid: Fid,
    flds: &'static [Fld],
    sql: String,
    check: Option<Check>,
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let args = read_flds(f, &rt, z, flds)?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        if let Some(c) = check {
            let code = tx_int(
                f,
                &d,
                db,
                &sql_check_channel(c.sql_n),
                args.get(..c.upto).unwrap_or(&args),
            )?;
            reject(f, &d, db, code, &[(1, MSG_CHANNEL)])?;
        }
        tx_exec(f, &d, db, &sql, &args)?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })
}

/// An update by id: `id` is `?1`, the members `flds` are `?2..`; answers `{ok:true}` or
/// `{err:"<what> <id> not found"}`.
pub(super) fn define_update(
    m: &mut Module,
    d: &Db,
    fid: Fid,
    what: &'static str,
    flds: &'static [Fld],
    sql: String,
    check: Option<Check>,
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let mut args = vec![Arg::Int(id)];
        args.extend(read_flds(f, &rt, z, flds)?);
        bail_on_err(f)?;
        begin(f, &d, db)?;
        if let Some(c) = check {
            let code = tx_int(
                f,
                &d,
                db,
                &sql_check_channel(c.sql_n),
                args.get(..c.upto).unwrap_or(&args),
            )?;
            reject(f, &d, db, code, &[(1, MSG_CHANNEL)])?;
        }
        let n = tx_exec(f, &d, db, &sql, &args)?;
        miss_if_zero(f, &d, db, n, what, id)?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

/// A delete (or counter bump) by id: the `pre` statements run first, bound to the id; with
/// `strict` no changed row is `{err:"<what> <id> not found"}`; answers `{ok:true}`.
pub(super) fn define_by_id(
    m: &mut Module,
    d: &Db,
    fid: Fid,
    what: &'static str,
    pre: &'static [&'static str],
    sql: String,
    strict: bool,
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        for p in pre {
            tx_exec(f, &d, db, p, &[Arg::Int(id)])?;
        }
        let n = tx_exec(f, &d, db, &sql, &[Arg::Int(id)])?;
        if strict {
            miss_if_zero(f, &d, db, n, what, id)?;
        }
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

const EMAIL_FLDS: &[Fld] = &[Fld::Req("name"), Fld::Req("subject"), Fld::Req("content")];
const TEMPLATE_FLDS: &[Fld] = &[
    Fld::Nat("folder_id"),
    Fld::Req("name"),
    Fld::Req("channel"),
    Fld::Opt("stage"),
    Fld::Opt("subject"),
    Fld::Req("content"),
    Fld::Opt("media_url"),
    Fld::Opt("ai_prompt"),
    Fld::Opt("tags_json"),
];
const FOLDER_FLDS: &[Fld] = &[Fld::Req("name"), Fld::Opt("color")];

/// Defines the template operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_email(m, d, &mut ops)?;
    define_templates(m, d, &mut ops)?;
    define_folders(m, d, &mut ops)?;
    define_smtp(m, d, &mut ops)?;
    Ok(ops)
}

fn define_email(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "templates.emailTemplates",
        "{h,limit?,offset?} -> {ok:[EmailTemplate]} by id",
    );
    define_list(m, d, o, sql_paged(EMAIL_OBJ, "email_templates", "id ASC"))?;

    let o = declare(
        m,
        ops,
        "templates.createEmailTemplate",
        "{h,name,subject,content} -> {ok:id}",
    );
    define_create(m, d, o, EMAIL_FLDS, sql_insert_email(), None)?;

    let o = declare(
        m,
        ops,
        "templates.updateEmailTemplate",
        "{h,id,name,subject,content} -> {ok:true} | {err:\"email template <id> not found\"}",
    );
    define_update(
        m,
        d,
        o,
        "email template",
        EMAIL_FLDS,
        SQL_UPDATE_EMAIL.to_string(),
        None,
    )?;

    let o = declare(
        m,
        ops,
        "templates.deleteEmailTemplate",
        "{h,id} -> {ok:true} | {err:\"email template <id> not found\"}",
    );
    define_by_id(
        m,
        d,
        o,
        "email template",
        &[],
        SQL_DELETE_EMAIL.to_string(),
        true,
    )
}

fn define_templates(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "templates.list",
        "{h,channel?,folder_id?,unfiled?,stage?,search_query?,tag?,limit?,offset?} -> {ok:[Template]} by updated_at desc, id desc",
    );
    let sql = sql_templates();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let channel = opt_trimmed(f, &d, z, "channel")?;
        let (fp, fv) = opt_signed(f, &rt, z, "folder_id")?;
        let unfiled = opt_tri(f, &rt, z, "unfiled")?;
        let stage = opt_trimmed(f, &d, z, "stage")?;
        let search = opt_trimmed(f, &d, z, "search_query")?;
        let tag = opt_trimmed(f, &d, z, "tag")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt_opt(f, &d, stmt, 1, channel)?;
        bind_signed(f, &d, stmt, 2, fp, fv)?;
        bopt(f, &d, stmt, 3, unfiled)?;
        bt_opt(f, &d, stmt, 4, stage)?;
        bt_opt(f, &d, stmt, 5, search)?;
        bt_opt(f, &d, stmt, 6, tag)?;
        bopt(f, &d, stmt, 7, limit)?;
        bopt(f, &d, stmt, 8, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "templates.createTemplate",
        "{h,folder_id?,name,channel,stage?,subject?,content,media_url?,ai_prompt?,tags_json?} -> {ok:id} | {err}",
    );
    // The channel is the third member (`?3`).
    define_create(
        m,
        &d,
        o,
        TEMPLATE_FLDS,
        sql_insert_template(),
        Some(Check { sql_n: 3, upto: 3 }),
    )?;

    let o = declare(
        m,
        ops,
        "templates.updateTemplate",
        "{h,id,folder_id?,name,channel,stage?,subject?,content,media_url?,ai_prompt?,tags_json?} -> {ok:true} | {err}",
    );
    // `?1` is the id, so the channel is `?4`.
    define_update(
        m,
        &d,
        o,
        "template",
        TEMPLATE_FLDS,
        sql_update_template(),
        Some(Check { sql_n: 4, upto: 4 }),
    )?;

    let o = declare(
        m,
        ops,
        "templates.deleteTemplate",
        "{h,id} -> {ok:true} | {err:\"template <id> not found\"}",
    );
    define_by_id(
        m,
        &d,
        o,
        "template",
        &[],
        SQL_DELETE_TEMPLATE.to_string(),
        true,
    )?;

    let o = declare(
        m,
        ops,
        "templates.incrementUsage",
        "{h,id} -> {ok:true} (a missing id is not an error, as in v3)",
    );
    define_by_id(m, &d, o, "template", &[], sql_usage(), false)
}

fn define_folders(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "templates.folders",
        "{h,limit?,offset?} -> {ok:[TemplateFolder]} by name, id",
    );
    define_list(
        m,
        d,
        o,
        sql_paged(FOLDER_OBJ, "template_folders", "name ASC, id ASC"),
    )?;

    let o = declare(
        m,
        ops,
        "templates.createFolder",
        "{h,name,color?} -> {ok:id}",
    );
    define_create(m, d, o, FOLDER_FLDS, sql_insert_folder(), None)?;

    let o = declare(
        m,
        ops,
        "templates.deleteFolder",
        "{h,id} -> {ok:true} | {err:\"template folder <id> not found\"}; its templates become unfiled",
    );
    define_by_id(
        m,
        d,
        o,
        "template folder",
        &[SQL_UNFILE],
        SQL_DELETE_FOLDER.to_string(),
        true,
    )
}

fn define_smtp(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "templates.smtpAccounts",
        "{h,limit?,offset?} -> {ok:[SmtpAccount]} by id; the password is never returned",
    );
    define_list(m, d, o, sql_paged(SMTP_OBJ, "smtp_servers", "id ASC"))?;

    let o = declare(
        m,
        ops,
        "templates.saveSmtpServer",
        "{h,id?,name,host,port,username?,password?,from_email,from_name?,security?,created_at?} -> {ok:id} | {err}",
    );
    let d = *d;
    let rt = d.rt;
    let sql = sql_save_smtp();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = opt_nat(f, &rt, z, "id")?;
        let name = req_s(f, &rt, z, "name")?;
        let host = req_s(f, &rt, z, "host")?;
        let port = req_i(f, &rt, z, "port")?;
        let username = str_or(f, &rt, z, "username", "")?;
        let password = str_or(f, &rt, z, "password", "")?;
        let from_email = req_s(f, &rt, z, "from_email")?;
        let from_name = str_or(f, &rt, z, "from_name", "")?;
        let security = str_or(f, &rt, z, "security", "")?;
        let created = str_or(f, &rt, z, "created_at", "")?;
        bail_on_err(f)?;
        let args = [
            Arg::IntOpt(id),
            Arg::Text(name),
            Arg::Text(host),
            Arg::Int(port),
            Arg::Text(username),
            Arg::Text(password),
            Arg::Text(from_email),
            Arg::Text(from_name),
            Arg::Text(security),
            Arg::Text(created),
        ];
        begin(f, &d, db)?;
        let code = tx_int(
            f,
            &d,
            db,
            SQL_CHECK_SMTP,
            &[Arg::IntOpt(id), Arg::Int(port)],
        )?;
        // The port check comes first and `?2` of the check is the port.
        reject(f, &d, db, code, &[(1, MSG_PORT)])?;
        let missing = f.eqk(code, 2);
        f.if_(missing, |f| {
            rollback(f, &d, db)?;
            not_found(f, &rt, "SMTP server", id)?;
            f.retk(0);
            Ok(())
        })?;
        tx_exec(f, &d, db, &sql, &args)?;
        let saved = tx_int(f, &d, db, SQL_SAVED_ID, &[Arg::IntOpt(id)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, saved)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "templates.deleteSmtpServer",
        "{h,id} -> {ok:true} | {err:\"SMTP server <id> not found\"}",
    );
    define_by_id(
        m,
        &d,
        o,
        "SMTP server",
        &[],
        SQL_DELETE_SMTP.to_string(),
        true,
    )
}
