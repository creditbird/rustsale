//! RS-V4 #174 (W3-rul), first slice: the conversation quick templates (`conversation_quick_templates`)
//! on top of the `db` module — list, create, update, delete and mark-as-used.
//!
//! The rules, limits and error text are the v3 ones (`conversation::quick_templates`): the shortcut is
//! trimmed, stripped of leading `/`, trimmed and lower-cased; a shortcut is 1..=32 characters, a title
//! 1..=100, a body 1..=4000, a category at most 200 (a v4 cap, #257 review N1); at most 500 active
//! templates; an active shortcut is unique (an inactive template that owns the shortcut is replaced). Every write runs in one `BEGIN IMMEDIATE`
//! transaction, so the checks and the write cannot interleave with another writer. See
//! `docs/v4/rul-core-db.md` ("Quick templates") for the op contract.

use super::crm::{
    bi, bopt, bt, bt_opt, done_or_fail, opt_bool, opt_nat, opt_str, prep_with, stream_rows,
};
use super::*;
use crate::rt::{mval, sub};

/// v3 `utc_now()`: `YYYY-MM-DDTHH:MM:SS.mmmZ`.
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/// One template as the camelCase JSON of v3 `ConversationQuickTemplate` (`bodyText`, real booleans).
const TPL_OBJ: &str = "json_object('id',id,'shortcut',shortcut,'title',title,'bodyText',body_text,'category',category,'isActive',json(CASE WHEN is_active = 1 THEN 'true' ELSE 'false' END),'usageCount',usage_count,'lastUsedAt',last_used_at,'createdAt',created_at,'updatedAt',updated_at)";

const MSG_SHORTCUT_LEN: &str = "Shortcut length must be between 1 and 32 characters";
const MSG_TITLE_LEN: &str = "Title length must be between 1 and 100 characters";
const MSG_BODY_LEN: &str = "Body length must be between 1 and 4000 characters";
const MSG_CATEGORY_LEN: &str = "Category length must be at most 200 characters";
const MSG_LIMIT: &str = "Template limit of 500 active templates reached";
const MSG_CONFLICT: &str = "Template with this shortcut already exists";
const MSG_IN_USE: &str = "Shortcut already in use by another template";
const MSG_NOT_FOUND: &str = "Template not found";

/// Field checks, then the limit and the conflict check of `create`. `?1` shortcut, `?2` title, `?3` body, `?4` category (NULL = none).
const SQL_CHECK_CREATE: &str = "SELECT CASE \
WHEN length(?1) NOT BETWEEN 1 AND 32 THEN 1 \
WHEN length(?2) NOT BETWEEN 1 AND 100 THEN 2 \
WHEN length(?3) NOT BETWEEN 1 AND 4000 THEN 3 \
WHEN length(COALESCE(?4, '')) > 200 THEN 6 \
WHEN (SELECT COUNT(*) FROM conversation_quick_templates WHERE is_active = 1) >= 500 THEN 4 \
WHEN EXISTS (SELECT 1 FROM conversation_quick_templates WHERE shortcut = ?1 AND is_active = 1) THEN 5 \
ELSE 0 END";

/// `?1` id, `?2` shortcut, `?3` title, `?4` body, `?5` new `is_active` (0 or 1), `?6` category (NULL = none).
const SQL_CHECK_UPDATE: &str = "SELECT CASE \
WHEN length(?2) NOT BETWEEN 1 AND 32 THEN 1 \
WHEN length(?3) NOT BETWEEN 1 AND 100 THEN 2 \
WHEN length(?4) NOT BETWEEN 1 AND 4000 THEN 3 \
WHEN length(COALESCE(?6, '')) > 200 THEN 7 \
WHEN NOT EXISTS (SELECT 1 FROM conversation_quick_templates WHERE id = ?1) THEN 4 \
WHEN ?5 = 1 AND EXISTS (SELECT 1 FROM conversation_quick_templates WHERE id = ?1 AND is_active = 0) \
 AND (SELECT COUNT(*) FROM conversation_quick_templates WHERE is_active = 1) >= 500 THEN 5 \
WHEN EXISTS (SELECT 1 FROM conversation_quick_templates WHERE shortcut = ?2 AND id <> ?1 AND is_active = 1) THEN 6 \
ELSE 0 END";

const SQL_DROP_SHORTCUT: &str = "DELETE FROM conversation_quick_templates WHERE shortcut = ?1";
const SQL_DROP_OTHER: &str =
    "DELETE FROM conversation_quick_templates WHERE shortcut = ?1 AND id <> ?2";
const SQL_DELETE: &str = "DELETE FROM conversation_quick_templates WHERE id = ?1";

fn sql_insert() -> String {
    format!(
        "INSERT INTO conversation_quick_templates (shortcut, title, body_text, category, is_active, usage_count, last_used_at, created_at, updated_at) VALUES (?1, ?2, ?3, NULLIF(?4, ''), 1, 0, NULL, {NOW}, {NOW})"
    )
}

fn sql_update() -> String {
    format!(
        "UPDATE conversation_quick_templates SET shortcut = ?1, title = ?2, body_text = ?3, category = NULLIF(?4, ''), is_active = ?5, updated_at = {NOW} WHERE id = ?6"
    )
}

fn sql_mark_used() -> String {
    format!(
        "UPDATE conversation_quick_templates SET usage_count = usage_count + 1, last_used_at = {NOW}, updated_at = {NOW} WHERE id = ?1 AND is_active = 1"
    )
}

fn sql_get() -> String {
    format!("SELECT {TPL_OBJ} FROM conversation_quick_templates WHERE id = ?1")
}

/// `?1` include inactive (0 or 1), `?2` category (trimmed; NULL or empty = no filter), `?3` limit
/// (NULL or 0 = all), `?4` offset (NULL = 0). v3 order: shortcut, then id.
fn sql_list() -> String {
    format!(
        "SELECT {TPL_OBJ} FROM conversation_quick_templates WHERE (?1 = 1 OR is_active = 1) AND (NULLIF(?2, '') IS NULL OR lower(category) = lower(?2)) ORDER BY shortcut ASC, id ASC LIMIT CASE WHEN ?3 > 0 THEN ?3 ELSE -1 END OFFSET COALESCE(?4, 0)"
    )
}

/// A bound statement argument.
#[derive(Clone, Copy)]
enum Arg {
    /// Integer.
    Int(V),
    /// Text.
    Text(V),
    /// Text, or NULL when the string is `< 0` (absent member).
    TextOpt(V),
}

fn bind_all(f: &mut Fb<'_>, d: &Db, stmt: V, args: &[Arg]) -> R<()> {
    for (i, a) in (1..).zip(args) {
        match *a {
            Arg::Int(v) => bi(f, d, stmt, i, v)?,
            Arg::Text(s) => bt(f, d, stmt, i, s)?,
            Arg::TextOpt(s) => bt_opt(f, d, stmt, i, s)?,
        }
    }
    Ok(())
}

/// Ends the open transaction with a rollback (`ROLLBACK TO rs_op` inside a keyed write, #168).
fn rollback(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    f.call(d.tx_rollback, &[db])?;
    Ok(())
}

/// Database failure inside the transaction: writes the error, finalizes `stmt`, rolls back and
/// ends the operation.
fn abort(f: &mut Fb<'_>, d: &Db, db: V, stmt: Option<V>) -> R<()> {
    f.call(d.e_db, &[db])?;
    if let Some(s) = stmt {
        f.ffi_call(d.f_fin, &[s])?;
    }
    rollback(f, d, db)?;
    f.retk(0);
    Ok(())
}

/// `BEGIN IMMEDIATE` (the savepoint `rs_op` inside a keyed write, #168).
fn begin(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let imm = f.c(1);
    let rc = f.call(d.tx_begin, &[db, imm])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.retk(0);
        Ok(())
    })
}

/// `COMMIT` (`RELEASE rs_op` inside a keyed write, #168); a failure rolls back and ends the
/// operation.
fn commit(f: &mut Fb<'_>, d: &Db, db: V) -> R<()> {
    let rc = f.call(d.tx_commit, &[db])?;
    let bad = f.nek(rc, 0);
    f.if_(bad, |f| abort(f, d, db, None))
}

/// Prepares `sql` inside the transaction; a failure aborts it.
fn tx_prep(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let s = sql_s(f, &d.rt, sql)?;
    let st = f.call(d.d_prep, &[db, s])?;
    let none = f.eqk(st, 0);
    f.if_(none, |f| abort(f, d, db, None))?;
    bind_all(f, d, st, args)?;
    Ok(st)
}

/// Runs a `SELECT` that returns one row with one integer, inside the transaction.
fn tx_int(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let v = f.ffi_call(d.f_cint, &[st, z])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(v)
}

/// Runs a `SELECT` that returns one row with one text column, inside the transaction.
fn tx_text(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let z = f.c(0);
    let s = f.call(d.c_text, &[st, z])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(s)
}

/// Runs a write statement inside the transaction; returns the number of rows it changed.
fn tx_exec(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let st = tx_prep(f, d, db, sql, args)?;
    let rc = f.ffi_call(d.f_step, &[st])?;
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| abort(f, d, db, Some(st)))?;
    let n = f.ffi_call(d.f_changes, &[db])?;
    f.ffi_call(d.f_fin, &[st])?;
    Ok(n)
}

/// When `code` is one of the listed codes: rolls back and answers `{"err":"<message>"}`.
fn reject(f: &mut Fb<'_>, d: &Db, db: V, code: V, table: &[(i64, &str)]) -> R<()> {
    for (c, msg) in table {
        let hit = f.eqk(code, *c);
        f.if_(hit, |f| {
            rollback(f, d, db)?;
            lit(f, &d.rt, &format!("{{\"err\":\"{msg}\"}}"))?;
            f.retk(0);
            Ok(())
        })?;
    }
    Ok(())
}

/// v3 `normalize_shortcut`: `trim().trim_start_matches('/').trim().to_lowercase()`.
fn norm_shortcut(f: &mut Fb<'_>, d: &Db, s: V) -> R<V> {
    let t = f.call(d.rt.trim, &[s])?;
    let off = soff(f, t);
    let len = slen(f, t);
    let z = f.c(0);
    let k = f.vark(0)?;
    f.for_range(z, len, |f, i, lp| {
        let iv = f.get(i);
        let p = f.add(off, iv);
        let b = f.ld8(JOUT, p);
        let np = f.nek(b, i64::from(b'/'));
        f.break_if(lp, np)?;
        f.inc(k, 1);
        Ok(())
    })?;
    let kv = f.get(k);
    let rest = sub(f, t, kv);
    let r = f.call(d.rt.trim, &[rest])?;
    f.call(d.ulow, &[r])
}

/// The optional string `name` trimmed (`-1` when absent).
fn opt_trimmed(f: &mut Fb<'_>, d: &Db, obj: V, name: &str) -> R<V> {
    let s = opt_str(f, &d.rt, obj, name)?;
    let out = f.vark(-1)?;
    let some = f.gek(s, 0);
    f.if_(some, |f| {
        let t = f.call(d.rt.trim, &[s])?;
        f.set(out, t);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// The body text, trimmed: `bodyText`, or its v3 alias `content` (sticky `-100` when neither is a string).
fn body_arg(f: &mut Fb<'_>, d: &Db, obj: V) -> R<V> {
    let rt = d.rt;
    let primary = opt_str(f, &rt, obj, "bodyText")?;
    let alias = opt_str(f, &rt, obj, "content")?;
    let body = f.var(primary)?;
    let none = f.ltk(primary, 0);
    f.if_(none, |f| {
        f.set(body, alias);
        Ok(())
    })?;
    let bv = f.get(body);
    let missing = f.ltk(bv, 0);
    f.if_(missing, |f| sticky(f, &rt, ERR_INVALID_REQUEST))?;
    // A missing body is `-1`: keep it out of `trim`.
    let out = f.vark(-1)?;
    let have = f.gek(bv, 0);
    f.if_(have, |f| {
        let t = f.call(rt.trim, &[bv])?;
        f.set(out, t);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Required string member, trimmed.
fn req_trimmed(f: &mut Fb<'_>, d: &Db, obj: V, name: &str) -> R<V> {
    let s = req_s(f, &d.rt, obj, name)?;
    let out = f.vark(-1)?;
    let have = f.gek(s, 0);
    f.if_(have, |f| {
        let t = f.call(d.rt.trim, &[s])?;
        f.set(out, t);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Optional boolean that defaults to `true` (`1`); a present non-boolean is a sticky `-100`.
fn bool_or_true(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let t = f.eqk(k, 3);
        let fl = f.eqk(k, 2);
        let ok = f.mor(t, fl);
        require(f, rt, ok)?;
        let v = mval(f, t)?;
        f.set(out, v);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// Defines the quick-template operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
#[allow(clippy::too_many_lines)]
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let d = *d;
    let rt = d.rt;
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    let mut op = |m: &mut Module, name: &'static str, doc: &str| -> Fid {
        let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
        ops.push((name, fid));
        fid
    };

    // ---- list (read) --------------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.quickTemplates",
        "{h,includeInactive?,category?,limit?,offset?} -> {ok:[QuickTemplate]} by shortcut, id",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let inactive = opt_bool(f, &rt, z, "includeInactive")?;
        let cat = opt_trimmed(f, &d, z, "category")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql_list())?;
        bi(f, &d, stmt, 1, inactive)?;
        bt_opt(f, &d, stmt, 2, cat)?;
        // `limit` / `offset` are `-1` when absent: NULL.
        bopt(f, &d, stmt, 3, limit)?;
        bopt(f, &d, stmt, 4, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    // ---- create -------------------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.createQuickTemplate",
        "{h,shortcut,title,bodyText|content,category?} -> {ok:QuickTemplate} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let sc_raw = req_s(f, &rt, z, "shortcut")?;
        let title = req_trimmed(f, &d, z, "title")?;
        let body = body_arg(f, &d, z)?;
        let cat = opt_trimmed(f, &d, z, "category")?;
        bail_on_err(f)?;
        let sc = norm_shortcut(f, &d, sc_raw)?;
        begin(f, &d, db)?;
        let code = tx_int(
            f,
            &d,
            db,
            SQL_CHECK_CREATE,
            &[
                Arg::Text(sc),
                Arg::Text(title),
                Arg::Text(body),
                Arg::TextOpt(cat),
            ],
        )?;
        reject(
            f,
            &d,
            db,
            code,
            &[
                (1, MSG_SHORTCUT_LEN),
                (2, MSG_TITLE_LEN),
                (3, MSG_BODY_LEN),
                (4, MSG_LIMIT),
                (5, MSG_CONFLICT),
                (6, MSG_CATEGORY_LEN),
            ],
        )?;
        // An inactive template that owns the shortcut is replaced (v3).
        tx_exec(f, &d, db, SQL_DROP_SHORTCUT, &[Arg::Text(sc)])?;
        tx_exec(
            f,
            &d,
            db,
            &sql_insert(),
            &[
                Arg::Text(sc),
                Arg::Text(title),
                Arg::Text(body),
                Arg::TextOpt(cat),
            ],
        )?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        let s = tx_text(f, &d, db, &sql_get(), &[Arg::Int(id)])?;
        commit(f, &d, db)?;
        ok_raw(f, &rt, s)?;
        Ok(f.c(0))
    })?;

    // ---- update -------------------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.updateQuickTemplate",
        "{h,id,shortcut,title,bodyText|content,category?,isActive?=true} -> {ok:QuickTemplate} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let sc_raw = req_s(f, &rt, z, "shortcut")?;
        let title = req_trimmed(f, &d, z, "title")?;
        let body = body_arg(f, &d, z)?;
        let cat = opt_trimmed(f, &d, z, "category")?;
        let active = bool_or_true(f, &rt, z, "isActive")?;
        bail_on_err(f)?;
        let sc = norm_shortcut(f, &d, sc_raw)?;
        begin(f, &d, db)?;
        let code = tx_int(
            f,
            &d,
            db,
            SQL_CHECK_UPDATE,
            &[
                Arg::Int(id),
                Arg::Text(sc),
                Arg::Text(title),
                Arg::Text(body),
                Arg::Int(active),
                Arg::TextOpt(cat),
            ],
        )?;
        reject(
            f,
            &d,
            db,
            code,
            &[
                (1, MSG_SHORTCUT_LEN),
                (2, MSG_TITLE_LEN),
                (3, MSG_BODY_LEN),
                (4, MSG_NOT_FOUND),
                (5, MSG_LIMIT),
                (6, MSG_IN_USE),
                (7, MSG_CATEGORY_LEN),
            ],
        )?;
        // An inactive template of another id that owns the shortcut is replaced (v3).
        tx_exec(f, &d, db, SQL_DROP_OTHER, &[Arg::Text(sc), Arg::Int(id)])?;
        tx_exec(
            f,
            &d,
            db,
            &sql_update(),
            &[
                Arg::Text(sc),
                Arg::Text(title),
                Arg::Text(body),
                Arg::TextOpt(cat),
                Arg::Int(active),
                Arg::Int(id),
            ],
        )?;
        let s = tx_text(f, &d, db, &sql_get(), &[Arg::Int(id)])?;
        commit(f, &d, db)?;
        ok_raw(f, &rt, s)?;
        Ok(f.c(0))
    })?;

    // ---- delete -------------------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.deleteQuickTemplate",
        "{h,id} -> {ok:true} | {err:\"Template not found\"}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, SQL_DELETE)?;
        bi(f, &d, stmt, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        done_or_fail(f, &d, d.e_db, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lit(f, &rt, &format!("{{\"err\":\"{MSG_NOT_FOUND}\"}}"))?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- mark used ----------------------------------------------------------------------------
    let o = op(
        m,
        "conversationActions.markQuickTemplateUsed",
        "{h,id} -> {ok:true} | {err:\"Template not found\"} (an inactive template is not found)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql_mark_used())?;
        bi(f, &d, stmt, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        done_or_fail(f, &d, d.e_db, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lit(f, &rt, &format!("{{\"err\":\"{MSG_NOT_FOUND}\"}}"))?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    Ok(ops)
}
