//! RS-V4 #180 (W6-rul): the Facebook operations the TSX app (`app/`, PR #297) calls on top of the
//! `db` module — the managed pages (`facebook.accounts`, `facebook.deleteAccount`), the scheduled
//! posts (`facebook.schedulePost`, `facebook.publishPostNow`, `facebook.scheduledPosts`,
//! `facebook.cancelScheduledPost`), the comment automations (`facebook.createCommentAutomation`,
//! `facebook.commentAutomations`, `facebook.updateCommentAutomation`,
//! `facebook.deleteCommentAutomation`), the comment log (`facebook.commentLogs`) and the page
//! health (`facebook.pageHealth`).
//!
//! Records keep the v3 snake_case field names and the v3 rules (`crates/rustsale-core`
//! `facebook::commands`, `commands::get_managed_facebook_accounts_internal`,
//! `commands::delete_facebook_account_internal`). The four operations that need the network or
//! the engine (`saveAccount`, `discoverPages`, `syncConversations`, `ingestWebhookEvents`) stay
//! outside the Rul worker (#288). The page access token never leaves the database: no operation
//! selects `access_token_encrypted`. See `docs/v4/rul-core-db.md` ("Facebook") for the contract
//! and the few differences from v3.

use super::crm::{bopt, bt, bt_opt, err_fmt, opt_nat, opt_str, prep_with, stream_rows};
use super::tx::{begin, commit, opt_tri, reject, rollback, tx_exec, tx_int, Arg};
use super::*;
use crate::gen::JSRC;
use crate::rt::for_each;

/// The v3 error of `get_facebook_page_health_impl` for a page with no token row.
const MSG_NO_TOKEN: &str = "Page token not found: Query returned no rows";
const MSG_TIME: &str = "Invalid RFC3339 scheduled_publish_time format";

/// A required integer member that must also be a whole number: the v3 binding deserializes row
/// ids as `i64` (`native` `whole_id`), so a fraction (`1.5`) or an exponent form is a sticky
/// `-100` here instead of being truncated by `json::read_i64`.
fn req_i(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let id = super::req_i(f, rt, obj, name)?;
    let n = key(f, rt, obj, name)?;
    let frac = f.vark(0)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        // Only a JSON number has a byte span in the source (an object/array/literal node does
        // not), so reading `off..off+len` of any other kind would run past the source buffer.
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        f.if_(is_num, |f| {
            let off = f.call(rt.j.off, &[n])?;
            let len = f.call(rt.j.len, &[n])?;
            let src = f.rlen(JSRC);
            let end = f.add(off, len);
            let inside = f.le(end, src);
            f.if_(inside, |f| {
                let z = f.c(0);
                f.for_range(z, len, |f, i, _| {
                    let iv = f.get(i);
                    let p = f.add(off, iv);
                    let b = f.ld8(JSRC, p);
                    let dot = f.eqk(b, i64::from(b'.'));
                    let lower = f.eqk(b, i64::from(b'e'));
                    let upper = f.eqk(b, i64::from(b'E'));
                    let hit = f.mor(dot, lower);
                    let hit = f.mor(hit, upper);
                    f.if_(hit, |f| {
                        f.setk(frac, 1);
                        Ok(())
                    })
                })
            })
        })
    })?;
    let fv = f.get(frac);
    let bad = f.nek(fv, 0);
    f.if_(bad, |f| {
        let c = f.c(ERR_INVALID_REQUEST);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })?;
    Ok(id)
}

/// `1` when `col` holds a JSON array of strings (what v3 `Vec<String>` deserializes), else `0`.
fn strings_ok(col: &str) -> String {
    format!(
        "CASE WHEN NOT json_valid({col}) THEN 0 WHEN json_type({col}) <> 'array' THEN 0 \
WHEN EXISTS (SELECT 1 FROM json_each({col}) WHERE type <> 'text') THEN 0 ELSE 1 END"
    )
}

/// `col` as a JSON array of strings, or `[]` (v3 `unwrap_or_default`).
fn strings_or_empty(col: &str) -> String {
    format!(
        "json(CASE WHEN ({}) = 1 THEN {col} ELSE '[]' END)",
        strings_ok(col)
    )
}

/// `1` -> JSON `true`, anything else `false` (v3 `== 1`).
fn flag(col: &str) -> String {
    format!("json(CASE WHEN {col} = 1 THEN 'true' ELSE 'false' END)")
}

/// A random version-4 UUID text (v3 `uuid::Uuid::new_v4()`).
const UUID: &str = "lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || \
substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || \
substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))";

/// v3 `resolve_facebook_channel_account_id`: the requested id when it is a Facebook channel
/// account of the page, else the first Facebook channel account of the page. `?{req}` is the
/// requested id and `?{page}` the page id; NULL when the page has no account.
fn resolve(req: usize, page: usize) -> String {
    format!(
        "COALESCE((SELECT id FROM channel_accounts WHERE id = ?{req} AND provider_account_key = ?{page} \
AND channel IN ('messenger', 'facebook')), \
(SELECT id FROM channel_accounts WHERE channel IN ('messenger', 'facebook') \
AND provider_account_key = ?{page} ORDER BY id LIMIT 1))"
    )
}

/// `1` when the page has no Facebook channel account (`?1` is the page id), else `0`.
const SQL_CHECK_CHANNEL: &str = "SELECT CASE WHEN EXISTS (SELECT 1 FROM channel_accounts \
WHERE channel IN ('messenger', 'facebook') AND provider_account_key = ?1) THEN 0 ELSE 1 END";

/// `1` when `?1` (the scheduled time, NULL = none) is not an RFC 3339 timestamp, else `0`: the
/// date-time shape, a `Z` or `±HH:MM` offset, and a value SQLite can read.
const SQL_CHECK_TIME: &str = "SELECT CASE WHEN ?1 IS NULL THEN 0 \
WHEN ?1 GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*' \
AND (?1 GLOB '*[Zz]' OR ?1 GLOB '*[+-][0-9][0-9]:[0-9][0-9]') \
AND julianday(?1) IS NOT NULL THEN 0 ELSE 1 END";

/// v3 `schedule_facebook_post_impl`. `?1` draft group (NULL = new UUID), `?2` requested channel
/// account, `?3` page, `?4` post type, `?5` message, `?6` link, `?7` media paths JSON (NULL =
/// `[]`), `?8` scheduled time (NULL = none). The seconds to the time (truncated toward zero, as
/// chrono `num_seconds`) pick the mode and status: more than 30 days or less than 10 minutes
/// ahead is queued locally, between is left to Meta, in the past is `overdue_prompt`, no time is
/// a `draft`.
fn sql_schedule() -> String {
    format!(
        "INSERT INTO facebook_scheduled_posts (draft_group_id, channel_account_id, page_id, post_type, \
message, link_url, media_paths_json, scheduling_mode, scheduled_publish_time, idempotency_key, status, \
created_at, updated_at) \
SELECT COALESCE(?1, {UUID}), {res}, ?3, ?4, ?5, ?6, COALESCE(?7, '[]'), \
CASE WHEN t.d IS NULL THEN 'meta' WHEN t.d > 2592000 THEN 'local_queued' WHEN t.d >= 600 THEN 'meta' \
ELSE 'local_queued' END, ?8, {UUID}, \
CASE WHEN t.d IS NULL THEN 'draft' WHEN t.d < 0 THEN 'overdue_prompt' ELSE 'queued' END, \
datetime('now'), datetime('now') \
FROM (SELECT CASE WHEN ?8 IS NULL THEN NULL \
ELSE CAST((julianday(?8) - julianday('now')) * 86400.0 AS INTEGER) END AS d) AS t",
        res = resolve(2, 3)
    )
}

/// v3 `publish_facebook_post_now_impl`; `?1` is the post id.
const SQL_PUBLISH_NOW: &str = "UPDATE facebook_scheduled_posts SET status = 'queued', \
scheduled_publish_time = NULL, scheduling_mode = 'meta', owner_id = NULL, claim_deadline = NULL, \
next_retry_at = NULL, publish_attempted_at = datetime('now'), updated_at = datetime('now') \
WHERE id = ?1 AND status IN ('draft', 'failed', 'queued', 'overdue_prompt')";

/// v3 `cancel_facebook_scheduled_post_impl`; `?1` is the post id.
const SQL_CANCEL_POST: &str = "DELETE FROM facebook_scheduled_posts WHERE id = ?1 \
AND status IN ('draft', 'queued', 'overdue_prompt')";

const SQL_DELETE_AUTOMATION: &str = "DELETE FROM facebook_comment_automations WHERE id = ?1";

/// One scheduled post (v3 `FacebookScheduledPostDto`).
fn post_obj() -> String {
    format!(
        "json_object('id', id, 'draft_group_id', draft_group_id, 'channel_account_id', channel_account_id, \
'page_id', page_id, 'post_type', post_type, 'message', message, 'link_url', link_url, \
'media_paths', {media}, 'scheduling_mode', scheduling_mode, 'scheduled_publish_time', scheduled_publish_time, \
'remote_post_id', remote_post_id, 'status', status, 'error_code', error_code, \
'error_message', error_message, 'created_at', created_at, 'updated_at', updated_at)",
        media = strings_or_empty("media_paths_json")
    )
}

/// The scheduled posts of a page (all pages when `?3` is NULL or empty): v3 reads the newest 100,
/// the page `?1` (limit, 0 = all) / `?2` (offset) is cut from those.
fn sql_posts() -> String {
    format!(
        "SELECT {obj} FROM (SELECT * FROM facebook_scheduled_posts \
WHERE NULLIF(?3, '') IS NULL OR page_id = ?3 ORDER BY created_at DESC, id DESC LIMIT 100) \
ORDER BY created_at DESC, id DESC LIMIT CASE WHEN ?1 > 0 THEN ?1 ELSE -1 END OFFSET COALESCE(?2, 0)",
        obj = post_obj()
    )
}

/// One comment automation (v3 `CommentAutomationDto`).
fn automation_obj() -> String {
    format!(
        "json_object('id', id, 'channel_account_id', channel_account_id, 'page_id', page_id, \
'rule_name', rule_name, 'post_ids', {posts}, 'keywords', {keywords}, 'match_mode', match_mode, \
'auto_like', {like}, 'public_reply_template', public_reply_template, \
'private_reply_template', private_reply_template, 'is_enabled', {enabled}, \
'created_at', created_at, 'updated_at', updated_at)",
        posts = strings_or_empty("post_ids_json"),
        keywords = strings_or_empty("keywords_json"),
        like = flag("auto_like"),
        enabled = flag("is_enabled")
    )
}

fn sql_automations() -> String {
    format!(
        "SELECT {obj} FROM facebook_comment_automations WHERE NULLIF(?3, '') IS NULL OR page_id = ?3 \
ORDER BY id DESC LIMIT CASE WHEN ?1 > 0 THEN ?1 ELSE -1 END OFFSET COALESCE(?2, 0)",
        obj = automation_obj()
    )
}

/// `?1` requested channel account, `?2` page, `?3` rule name, `?4` post ids JSON, `?5` keywords
/// JSON (NULL = `[]`), `?6` match mode (NULL = `contains`), `?7` auto like (NULL = 1), `?8` public
/// reply, `?9` private reply, `?10` enabled (NULL = 1).
fn sql_insert_automation() -> String {
    format!(
        "INSERT INTO facebook_comment_automations (channel_account_id, page_id, rule_name, post_ids_json, \
keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, \
created_at, updated_at) \
SELECT {res}, ?2, ?3, COALESCE(?4, '[]'), COALESCE(?5, '[]'), COALESCE(?6, 'contains'), COALESCE(?7, 1), \
?8, ?9, COALESCE(?10, 1), datetime('now'), datetime('now')",
        res = resolve(1, 2)
    )
}

/// `?1` id, then `?2` rule name, `?3` post ids JSON, `?4` keywords JSON, `?5` match mode, `?6`
/// auto like, `?7` public reply, `?8` private reply, `?9` enabled (the defaults of
/// [`sql_insert_automation`]).
const SQL_UPDATE_AUTOMATION: &str = "UPDATE facebook_comment_automations SET rule_name = ?2, \
post_ids_json = COALESCE(?3, '[]'), keywords_json = COALESCE(?4, '[]'), \
match_mode = COALESCE(?5, 'contains'), auto_like = COALESCE(?6, 1), public_reply_template = ?7, \
private_reply_template = ?8, is_enabled = COALESCE(?9, 1), updated_at = datetime('now') WHERE id = ?1";

/// The newest comment log rows first. `?1` limit (NULL = 50, clamped to 1..=200 as v3), `?2`
/// offset, `?3` page (NULL or empty = all pages).
fn sql_logs() -> String {
    "SELECT json_object('id', id, 'comment_id', comment_id, 'page_id', page_id, 'post_id', post_id, \
'sender_psid', sender_psid, 'sender_name', sender_name, 'comment_text', comment_text, \
'automation_id', automation_id, 'like_status', like_status, 'public_reply_status', public_reply_status, \
'private_reply_status', private_reply_status, 'skip_reason', skip_reason, 'error_message', error_message, \
'created_at', created_at, 'updated_at', updated_at) FROM facebook_comment_logs \
WHERE NULLIF(?3, '') IS NULL OR page_id = ?3 ORDER BY id DESC \
LIMIT MIN(MAX(COALESCE(?1, 50), 1), 200) OFFSET COALESCE(?2, 0)"
        .to_string()
}

/// The managed pages (v3 `ManagedFacebookAccount`); the token column is never selected. A
/// `granted_scopes_json` that is not a JSON array of strings is `["invalid_scope_metadata"]`.
fn sql_accounts() -> String {
    format!(
        "SELECT json_object('channel_account_id', fpt.channel_account_id, 'page_id', fpt.page_id, \
'page_name', COALESCE(ca.display_name, fpt.page_id), 'avatar_url', ca.avatar_url, \
'token_status', fpt.token_status, \
'granted_scopes', json(CASE WHEN ({ok}) = 1 THEN fpt.granted_scopes_json ELSE '[\"invalid_scope_metadata\"]' END), \
'runtime_status', COALESCE(ca.connection_status, 'connected'), 'last_connected_at', ca.last_connected_at, \
'last_error', ca.last_error, 'updated_at', fpt.updated_at) \
FROM facebook_page_tokens fpt LEFT JOIN channel_accounts ca ON ca.id = fpt.channel_account_id \
ORDER BY lower(COALESCE(ca.display_name, fpt.page_id)), fpt.page_id \
LIMIT CASE WHEN ?1 > 0 THEN ?1 ELSE -1 END OFFSET COALESCE(?2, 0)",
        ok = strings_ok("fpt.granted_scopes_json")
    )
}

/// v3 `get_facebook_page_health_impl` as one row; `?1` is the page id.
fn sql_health() -> String {
    format!(
        "SELECT json_object('page_id', t.page_id, 'token_status', t.token_status, \
'granted_scopes', {scopes}, \
'active_scheduled_count', (SELECT COUNT(*) FROM facebook_scheduled_posts \
WHERE page_id = t.page_id AND status IN ('queued', 'publishing', 'scheduled_on_meta')), \
'active_automations_count', (SELECT COUNT(*) FROM facebook_comment_automations \
WHERE page_id = t.page_id AND is_enabled = 1), 'updated_at', t.updated_at) \
FROM facebook_page_tokens t WHERE t.page_id = ?1",
        scopes = strings_or_empty("t.granted_scopes_json")
    )
}

/// The six statements of v3 `delete_facebook_account_internal`, each bound to the page id.
const DELETE_ACCOUNT: [&str; 6] = [
    "DELETE FROM facebook_page_tokens WHERE page_id = ?1",
    "UPDATE channel_accounts SET connection_status = 'disconnected', \
last_error = 'Page disconnected by user', updated_at = datetime('now') \
WHERE channel = 'messenger' AND provider_account_key = ?1",
    "UPDATE facebook_upload_sessions SET status = 'failed', owner_id = NULL, lease_deadline = NULL, \
updated_at = datetime('now') WHERE page_id = ?1 AND status IN ('init_pending', 'in_progress', 'finishing')",
    "UPDATE facebook_scheduled_posts SET status = 'failed', owner_id = NULL, claim_deadline = NULL, \
error_code = 'page_disconnected', error_message = 'Page disconnected by user', \
updated_at = datetime('now') WHERE page_id = ?1 AND status IN ('draft', 'queued', 'publishing', 'overdue_prompt')",
    "UPDATE facebook_scheduled_posts SET status = 'failed', owner_id = NULL, claim_deadline = NULL, \
error_code = 'page_disconnected', \
error_message = 'Page disconnected by user; remote schedule retained on Meta', \
updated_at = datetime('now') WHERE page_id = ?1 AND status = 'scheduled_on_meta'",
    "UPDATE facebook_scheduled_posts SET status = 'failed', owner_id = NULL, claim_deadline = NULL, \
error_code = 'page_disconnected', \
error_message = 'Page disconnected by user before delivery confirmation', \
updated_at = datetime('now') WHERE page_id = ?1 AND status = 'delivery_unknown'",
];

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

/// `{"ok":true}` or `{"ok":false}` for `n > 0` rows changed (the v3 `bool`).
fn ok_bool(f: &mut Fb<'_>, rt: &Rt, n: V) -> R<()> {
    lit(f, rt, "{\"ok\":")?;
    let any = f.gtk(n, 0);
    f.if_else(any, |f| lit(f, rt, "true"), |f| lit(f, rt, "false"))?;
    lit(f, rt, "}")
}

/// Optional boolean member as `-1` (absent: the SQL default applies), `0` or `1`.
fn tri(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<Arg> {
    Ok(Arg::IntOpt(opt_tri(f, rt, obj, name)?))
}

/// Optional member that is an array of strings: its JSON text, or `-1` when absent or `null`.
/// `arr_fn` is the helper [`define_str_array`] defines; anything else than an array of strings is
/// the sticky `-100`.
fn opt_str_array(f: &mut Fb<'_>, rt: &Rt, arr_fn: Fid, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let s = f.call(arr_fn, &[n])?;
        f.set(out, s);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Helper `(array node) -> string`: the array of strings as compact JSON text (`-1` and a sticky
/// `-100` for anything else). Each element is copied as its source bytes (the characters between
/// the quotes, still escaped), so nothing is allocated while the text is built.
fn define_str_array(m: &mut Module, d: &Db) -> R<Fid> {
    let rt = d.rt;
    let fid = m.declare(
        "fb_str_array",
        1,
        "(array node) -> S; compact JSON text of an array of strings, or -1 with -100 set",
    );
    m.define(fid, |f| {
        let arr = arg(f, 0);
        let k = kind(f, &rt, arr)?;
        let not_arr = f.nek(k, 6);
        f.if_(not_arr, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(-1);
            Ok(())
        })?;
        let st = sb_open(f)?;
        sb_lit(f, &rt, "[")?;
        for_each(f, &rt, arr, |f, i, e| {
            let ek = kind(f, &rt, e)?;
            let not_s = f.nek(ek, 5);
            f.if_(not_s, |f| {
                let c = f.c(ERR_INVALID_REQUEST);
                f.call(rt.err, &[c])?;
                f.retk(-1);
                Ok(())
            })?;
            let later = f.gtk(i, 0);
            f.if_(later, |f| {
                let c = f.c(i64::from(b','));
                f.call(rt.sb_b, &[c])?;
                Ok(())
            })?;
            let q = f.c(i64::from(b'"'));
            f.call(rt.sb_b, &[q])?;
            let off = f.call(rt.j.off, &[e])?;
            let len = f.call(rt.j.len, &[e])?;
            let z = f.c(0);
            f.for_range(z, len, |f, j, _| {
                let jv = f.get(j);
                let p = f.add(off, jv);
                let b = f.ld8(JSRC, p);
                f.call(rt.sb_b, &[b])?;
                Ok(())
            })?;
            let q2 = f.c(i64::from(b'"'));
            f.call(rt.sb_b, &[q2])?;
            Ok(())
        })?;
        sb_lit(f, &rt, "]")?;
        Ok(sb_close(f, st))
    })?;
    Ok(fid)
}

/// `{h,id}` -> `{ok:bool}`: one write statement bound to the id; the answer is whether it changed
/// a row (the v3 `bool`).
fn define_bool_by_id(m: &mut Module, d: &Db, fid: Fid, sql: &'static str) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let n = tx_exec(f, &d, db, sql, &[Arg::Int(id)])?;
        commit(f, &d, db)?;
        ok_bool(f, &rt, n)?;
        Ok(f.c(0))
    })
}

/// `{h,page_id?,limit?,offset?}` -> `{ok:[row]}` over the one-column `sql` (`?1` limit, `?2`
/// offset, `?3` page).
fn define_filtered(m: &mut Module, d: &Db, fid: Fid, sql: String) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let page = opt_str(f, &rt, z, "page_id")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bopt(f, &d, stmt, 1, limit)?;
        bopt(f, &d, stmt, 2, offset)?;
        bt_opt(f, &d, stmt, 3, page)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

/// When `code` is `1` (the page has no Facebook channel account): rolls back and answers the v3
/// error naming the page.
fn no_channel(f: &mut Fb<'_>, d: &Db, db: V, code: V, page: V) -> R<()> {
    let miss = f.eqk(code, 1);
    f.if_(miss, |f| {
        rollback(f, d, db)?;
        err_fmt(
            f,
            &d.rt,
            "No linked Facebook channel account found for page_id '",
            Some(page),
            "'. Please connect your Fanpage in Settings first.",
        )?;
        f.retk(0);
        Ok(())
    })
}

/// Defines the Facebook operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    let arr_fn = define_str_array(m, d)?;
    define_accounts(m, d, &mut ops)?;
    define_posts(m, d, &mut ops, arr_fn)?;
    define_automations(m, d, &mut ops, arr_fn)?;
    define_logs_health(m, d, &mut ops)?;
    Ok(ops)
}

fn define_accounts(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "facebook.accounts",
        "{h,limit?,offset?} -> {ok:[ManagedFacebookAccount]} by lower(page name), page id; no token",
    );
    let sql = sql_accounts();
    m.define(o, |f| {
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
    })?;

    let o = declare(
        m,
        ops,
        "facebook.deleteAccount",
        "{h,page_id} -> {ok:true}; drops the token row, disconnects the channel account, fails its open posts and upload sessions (v3 order, one transaction)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let page = req_s(f, &rt, z, "page_id")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        for sql in DELETE_ACCOUNT {
            tx_exec(f, &d, db, sql, &[Arg::Text(page)])?;
        }
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

fn define_posts(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>, arr_fn: Fid) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "facebook.schedulePost",
        "{h,draft_group_id?,channel_account_id,page_id,post_type,message,link_url?,media_paths?,scheduled_publish_time?} -> {ok:id} | {err}",
    );
    let sql = sql_schedule();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let draft = opt_str(f, &rt, z, "draft_group_id")?;
        let chan = req_i(f, &rt, z, "channel_account_id")?;
        let page = req_s(f, &rt, z, "page_id")?;
        let ptype = req_s(f, &rt, z, "post_type")?;
        let msg = req_s(f, &rt, z, "message")?;
        let link = opt_str(f, &rt, z, "link_url")?;
        let media = opt_str_array(f, &rt, arr_fn, z, "media_paths")?;
        let when = opt_str(f, &rt, z, "scheduled_publish_time")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let bad_time = tx_int(f, &d, db, SQL_CHECK_TIME, &[Arg::TextOpt(when)])?;
        reject(f, &d, db, bad_time, &[(1, MSG_TIME)])?;
        let no_page = tx_int(f, &d, db, SQL_CHECK_CHANNEL, &[Arg::Text(page)])?;
        no_channel(f, &d, db, no_page, page)?;
        tx_exec(
            f,
            &d,
            db,
            &sql,
            &[
                Arg::TextOpt(draft),
                Arg::Int(chan),
                Arg::Text(page),
                Arg::Text(ptype),
                Arg::Text(msg),
                Arg::TextOpt(link),
                Arg::TextOpt(media),
                Arg::TextOpt(when),
            ],
        )?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "facebook.publishPostNow",
        "{h,id} -> {ok:bool}; true when a draft, failed, queued or overdue post was queued for Meta now",
    );
    define_bool_by_id(m, &d, o, SQL_PUBLISH_NOW)?;

    let o = declare(
        m,
        ops,
        "facebook.scheduledPosts",
        "{h,page_id?,limit?,offset?} -> {ok:[ScheduledPost]} newest first, within the newest 100 (v3)",
    );
    define_filtered(m, &d, o, sql_posts())?;

    let o = declare(
        m,
        ops,
        "facebook.cancelScheduledPost",
        "{h,id} -> {ok:bool}; true when a draft, queued or overdue post was deleted",
    );
    define_bool_by_id(m, &d, o, SQL_CANCEL_POST)
}

fn define_automations(
    m: &mut Module,
    d: &Db,
    ops: &mut Vec<(&'static str, Fid)>,
    arr_fn: Fid,
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "facebook.createCommentAutomation",
        "{h,channel_account_id,page_id,rule_name,post_ids?,keywords?,match_mode?,auto_like?,public_reply_template?,private_reply_template?,is_enabled?} -> {ok:id} | {err}",
    );
    let sql = sql_insert_automation();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let chan = req_i(f, &rt, z, "channel_account_id")?;
        let page = req_s(f, &rt, z, "page_id")?;
        let rule = req_s(f, &rt, z, "rule_name")?;
        let posts = opt_str_array(f, &rt, arr_fn, z, "post_ids")?;
        let words = opt_str_array(f, &rt, arr_fn, z, "keywords")?;
        let mode = opt_str(f, &rt, z, "match_mode")?;
        let like = tri(f, &rt, z, "auto_like")?;
        let public = opt_str(f, &rt, z, "public_reply_template")?;
        let private = opt_str(f, &rt, z, "private_reply_template")?;
        let enabled = tri(f, &rt, z, "is_enabled")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let no_page = tx_int(f, &d, db, SQL_CHECK_CHANNEL, &[Arg::Text(page)])?;
        no_channel(f, &d, db, no_page, page)?;
        tx_exec(
            f,
            &d,
            db,
            &sql,
            &[
                Arg::Int(chan),
                Arg::Text(page),
                Arg::Text(rule),
                Arg::TextOpt(posts),
                Arg::TextOpt(words),
                Arg::TextOpt(mode),
                like,
                Arg::TextOpt(public),
                Arg::TextOpt(private),
                enabled,
            ],
        )?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "facebook.commentAutomations",
        "{h,page_id?,limit?,offset?} -> {ok:[CommentAutomation]} newest id first",
    );
    define_filtered(m, &d, o, sql_automations())?;

    let o = declare(
        m,
        ops,
        "facebook.updateCommentAutomation",
        "{h,id,rule_name,post_ids?,keywords?,match_mode?,auto_like?,public_reply_template?,private_reply_template?,is_enabled?} -> {ok:bool}; the page and channel account are not changed",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let rule = req_s(f, &rt, z, "rule_name")?;
        let posts = opt_str_array(f, &rt, arr_fn, z, "post_ids")?;
        let words = opt_str_array(f, &rt, arr_fn, z, "keywords")?;
        let mode = opt_str(f, &rt, z, "match_mode")?;
        let like = tri(f, &rt, z, "auto_like")?;
        let public = opt_str(f, &rt, z, "public_reply_template")?;
        let private = opt_str(f, &rt, z, "private_reply_template")?;
        let enabled = tri(f, &rt, z, "is_enabled")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let n = tx_exec(
            f,
            &d,
            db,
            SQL_UPDATE_AUTOMATION,
            &[
                Arg::Int(id),
                Arg::Text(rule),
                Arg::TextOpt(posts),
                Arg::TextOpt(words),
                Arg::TextOpt(mode),
                like,
                Arg::TextOpt(public),
                Arg::TextOpt(private),
                enabled,
            ],
        )?;
        commit(f, &d, db)?;
        ok_bool(f, &rt, n)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "facebook.deleteCommentAutomation",
        "{h,id} -> {ok:bool}; true when the rule existed",
    );
    define_bool_by_id(m, &d, o, SQL_DELETE_AUTOMATION)
}

fn define_logs_health(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "facebook.commentLogs",
        "{h,page_id?,limit?,offset?} -> {ok:[CommentLog]} newest id first; limit defaults to 50 and is clamped to 1..200 (v3)",
    );
    define_filtered(m, &d, o, sql_logs())?;

    let o = declare(
        m,
        ops,
        "facebook.pageHealth",
        "{h,page_id} -> {ok:PageHealth} | {err:\"Page token not found: ...\"}",
    );
    let sql = sql_health();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let page = req_s(f, &rt, z, "page_id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt(f, &d, stmt, 1, page)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let is_row = f.eqk(rc, SQLITE_ROW);
        f.if_(is_row, |f| {
            ok_col0(f, &d, stmt)?;
            f.retk(0);
            Ok(())
        })?;
        let failed = f.nek(rc, SQLITE_DONE);
        f.if_(failed, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            f.retk(0);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        err_fmt(f, &rt, MSG_NO_TOKEN, None, "")?;
        Ok(f.c(0))
    })
}
