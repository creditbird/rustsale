//! RS-V4 #170 (W1-rul): CRM core operations on top of the `db` module — deals, activities,
//! categories, the lenient lead writers (`leads.add`, `leadsMore.update`), `leadsMore.delete`
//! and the outreach audience (`leadsMore.outreachPage` / `outreachIds`).
//!
//! Every operation keeps the legacy v3 (`rustsale-core::commands`) result and error text; the
//! lists additionally accept an optional `afterId` / `limit` pair so a large table can be read in
//! pages (plan P2-3). Without them a list is the bare legacy array. See `docs/v4/rul-core-db.md`.

use super::*;
use crate::rt::{for_each, keyp, mval, str_of};

/// One deal as legacy snake_case JSON (`Deal` serde shape; `currency` defaults to `VND`).
const DEAL_OBJ: &str = "json_object('id',d.id,'lead_id',d.lead_id,'title',d.title,'value',d.value,'stage',d.stage,'created_at',d.created_at,'currency',COALESCE(d.currency,'VND'))";
/// One activity as legacy snake_case JSON.
const ACT_OBJ: &str = "json_object('id',a.id,'lead_id',a.lead_id,'activity_type',a.activity_type,'content',a.content,'created_at',a.created_at,'performed_by',a.performed_by)";
/// One category as legacy JSON.
const CAT_OBJ: &str = "json_object('id',c.id,'name',c.name)";

/// `LIMIT` clause of parameter `?n`: `0` means unlimited.
fn lim(n: usize) -> String {
    format!("LIMIT CASE WHEN ?{n} > 0 THEN ?{n} ELSE -1 END")
}

const SQL_DEAL_INSERT: &str = "INSERT INTO deals (lead_id, title, value, stage, created_at, currency) SELECT ?1, ?2, CAST(?3 AS REAL), ?4, strftime('%Y-%m-%dT%H:%M:%f','now') || '+00:00', ?5 WHERE EXISTS (SELECT 1 FROM leads WHERE id = ?1)";
const SQL_DEAL_STAGE: &str = "UPDATE deals SET stage = ?1 WHERE id = ?2";
const SQL_DEAL_DELETE: &str = "DELETE FROM deals WHERE id = ?1";
const SQL_ACT_INSERT: &str = "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, strftime('%Y-%m-%dT%H:%M:%SZ','now'), ?4)";
const SQL_ACT_TOUCH: &str = "UPDATE leads SET last_activity = (SELECT created_at FROM activities WHERE id = ?2) WHERE id = ?1";
const SQL_CAT_INSERT: &str = "INSERT INTO categories (name) VALUES (?1)";
const SQL_CAT_DELETE: &str = "DELETE FROM categories WHERE id = ?1";
const SQL_CAT_ADD: &str = "INSERT INTO lead_categories (lead_id, category_id) SELECT CAST(value AS INTEGER), ?2 FROM json_each(?1) WHERE true ON CONFLICT(lead_id, category_id) DO NOTHING";
const SQL_CAT_REMOVE: &str = "DELETE FROM lead_categories WHERE category_id = ?2 AND lead_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))";

fn sql_deal_get() -> String {
    format!("SELECT {DEAL_OBJ} FROM deals d WHERE d.id = ?1")
}

fn sql_deals() -> String {
    format!(
        "SELECT {DEAL_OBJ} FROM deals d WHERE (?1 IS NULL OR d.id > ?1) ORDER BY d.id {}",
        lim(2)
    )
}

fn sql_leads() -> String {
    format!(
        "SELECT {LEAD_OBJ} FROM leads l WHERE (?1 IS NULL OR l.id > ?1) ORDER BY l.id {}",
        lim(2)
    )
}

fn sql_activities() -> String {
    format!(
        "SELECT {ACT_OBJ} FROM activities a WHERE a.lead_id = ?1 AND (?2 IS NULL OR a.id > ?2) ORDER BY a.id {}",
        lim(3)
    )
}

fn sql_recent() -> String {
    format!(
        "SELECT {ACT_OBJ} FROM activities a WHERE (?1 IS NULL OR a.id < ?1) ORDER BY a.id DESC LIMIT ?2"
    )
}

fn sql_categories() -> String {
    format!(
        "SELECT {CAT_OBJ} FROM categories c WHERE (?1 IS NULL OR c.id > ?1) ORDER BY c.id {}",
        lim(2)
    )
}

fn sql_cat_for_lead() -> String {
    format!(
        "SELECT {CAT_OBJ} FROM categories c JOIN lead_categories lc ON lc.category_id = c.id WHERE lc.lead_id = ?1 ORDER BY lower(c.name), c.id"
    )
}

fn sql_cat_leads() -> String {
    format!(
        "SELECT {LEAD_OBJ} FROM leads l WHERE l.id IN (SELECT lead_id FROM lead_categories WHERE category_id = ?1) AND (?2 IS NULL OR l.id > ?2) ORDER BY l.id {}",
        lim(3)
    )
}

// ---------------------------------------------------------------------------------------------
// Batch reads for the screens (#216, ARCHITECTURE.md §3a): one call per screen or page instead of
// one call per row. Each statement answers a single row holding the whole `ok` JSON.
// ---------------------------------------------------------------------------------------------

/// Largest `ids` array of `leads.byIds`.
const MAX_BY_IDS: i64 = 200;

/// `leads.byIds`: ?1 = `[id,..]` text. Items follow the request order (first occurrence; a
/// repeated id appears once); `missing` lists the ids with no lead, in request order.
fn sql_leads_by_ids() -> String {
    format!(
        "WITH req AS (SELECT MIN(j.key) AS pos, CAST(j.value AS INTEGER) AS id FROM json_each(?1) j GROUP BY CAST(j.value AS INTEGER)), \
         hit AS (SELECT req.pos AS pos, {LEAD_OBJ} AS o FROM req JOIN leads l ON l.id = req.id), \
         miss AS (SELECT req.pos AS pos, req.id AS id FROM req WHERE NOT EXISTS (SELECT 1 FROM leads l2 WHERE l2.id = req.id)) \
         SELECT json_object('items', json((SELECT json_group_array(json(o)) FROM (SELECT o FROM hit ORDER BY pos))), \
         'missing', json((SELECT json_group_array(id) FROM (SELECT id FROM miss ORDER BY pos))))"
    )
}

/// `deals.page`: ?1 leadId | NULL, ?2 cursor (last id seen) | NULL, ?3 page size (1..=200).
/// `nextCursor` is the last item id when more rows follow, else `null`.
fn sql_deals_page() -> String {
    format!(
        "WITH p AS (SELECT d.id AS id, {DEAL_OBJ} AS o FROM deals d WHERE (?1 IS NULL OR d.lead_id = ?1) AND (?2 IS NULL OR d.id > ?2) ORDER BY d.id LIMIT ?3 + 1), \
         k AS (SELECT id, o FROM p ORDER BY id LIMIT ?3) \
         SELECT json_object('items', json((SELECT json_group_array(json(o)) FROM (SELECT o FROM k ORDER BY id))), \
         'nextCursor', CASE WHEN (SELECT COUNT(*) FROM p) > ?3 THEN (SELECT MAX(id) FROM k) END)"
    )
}

/// Most open deals per currency in `dashboard.summary.openTop`.
const OPEN_TOP_PER_CURRENCY: i64 = 5;

/// `dashboard.summary`: ?1 `since` text | NULL. Column 0 is the whole `ok` JSON, column 1 is `1`
/// when `since` is given but SQLite cannot read it as a time (the op answers `-100`).
///
/// Timestamps are compared after `datetime()` (UTC `YYYY-MM-DD HH:MM:SS`), so `T`/space, `Z`,
/// offsets and fractions all compare alike. Leads count when `last_activity >= since` (NULL
/// excluded), deals when `created_at >= since`; NULL `since` counts every row. A NULL or empty
/// currency is `VND`, a NULL status or stage is `""`. No sum ever mixes two currencies.
/// `openTop`: deals whose stage is neither `Won` nor `Lost`, at most 5 per currency, highest value
/// first, ties by lower id, in the `deals.page` shape, ordered by currency then rank.
fn sql_dashboard() -> String {
    format!(
        "WITH p AS (SELECT datetime(?1) AS t), \
         l AS (SELECT COALESCE(x.status, '') AS s FROM leads x, p WHERE p.t IS NULL OR datetime(x.last_activity) >= p.t), \
         f AS (SELECT x.id AS id, COALESCE(NULLIF(x.currency, ''), 'VND') AS cur, COALESCE(x.stage, '') AS st, x.value AS v FROM deals x, p WHERE p.t IS NULL OR datetime(x.created_at) >= p.t), \
         r AS (SELECT id, cur, ROW_NUMBER() OVER (PARTITION BY cur ORDER BY v DESC, id ASC) AS rn FROM f WHERE st NOT IN ('Won', 'Lost')) \
         SELECT json_object(\
         'leads', json_object('byStatus', json((SELECT json_group_array(json_object('status', s, 'count', n)) FROM (SELECT s, COUNT(*) AS n FROM l GROUP BY s ORDER BY s))), \
         'total', (SELECT COUNT(*) FROM l)), \
         'deals', json_object('byStage', json((SELECT json_group_array(json_object('stage', st, 'currency', cur, 'count', n, 'amountSum', a)) FROM (SELECT st, cur, COUNT(*) AS n, total(v) AS a FROM f GROUP BY st, cur ORDER BY st, cur))), \
         'total', (SELECT COUNT(*) FROM f), \
         'byCurrency', json((SELECT json_group_array(json_object('currency', cur, 'count', n, 'amountSum', a)) FROM (SELECT cur, COUNT(*) AS n, total(v) AS a FROM f GROUP BY cur ORDER BY cur)))), \
         'openTop', json((SELECT json_group_array(json(o)) FROM (SELECT {DEAL_OBJ} AS o FROM r JOIN deals d ON d.id = r.id WHERE r.rn <= {OPEN_TOP_PER_CURRENCY} ORDER BY r.cur, r.rn)))), \
         (?1 IS NOT NULL AND (SELECT t FROM p) IS NULL)"
    )
}

// ---------------------------------------------------------------------------------------------
// Outreach audience SQL (v3 `build_outreach_lead_filter`), one statement per channel and kind.
// Parameters: ?1 category | NULL, ?2 search pattern | NULL, ?3 template | NULL, ?4 segmentation,
// ?5 verified-zalo 0/1, ?6 unreached 0/1, ?7 mobile-only 0/1.
// ---------------------------------------------------------------------------------------------

fn outreach_from(chan: i64) -> String {
    let mut s = String::from(
        "FROM leads l WHERE 1 = 1 \
AND (?1 IS NULL OR EXISTS (SELECT 1 FROM lead_categories lc WHERE lc.lead_id = l.id AND lc.category_id = ?1)) \
AND (?2 IS NULL OR (LOWER(l.name) LIKE ?2 OR LOWER(l.company) LIKE ?2 OR LOWER(l.email) LIKE ?2 OR LOWER(l.phone) LIKE ?2)) ",
    );
    match chan {
        1 => s.push_str("AND (l.email IS NOT NULL AND TRIM(l.email) != '' AND l.email LIKE '%@%') "),
        2 => s.push_str(
            "AND (l.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), CHAR(9), ''), CHAR(10), ''), CHAR(13), '') != '') ",
        ),
        _ => {
            let uid = "LOWER(TRIM(REPLACE(REPLACE(REPLACE(l.zalo_uid, CHAR(9), ''), CHAR(10), ''), CHAR(13), '')))";
            let mut ph = String::from("l.phone");
            for c in ["' '", "'-'", "'+'", "'.'", "'('", "')'", "CHAR(9)", "CHAR(10)"] {
                ph = format!("REPLACE({ph}, {c}, '')");
            }
            let digits = "[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]";
            let mut globs = Vec::new();
            for pre in ["0[35789]", "84[35789]", "0084[35789]"] {
                globs.push(format!("{ph} GLOB '{pre}{digits}'"));
                globs.push(format!("{ph} GLOB '{pre}{digits}[^0-9]*'"));
            }
            s.push_str(&format!(
                "AND ((l.zalo_uid IS NOT NULL AND {uid} NOT IN ('', '0', '-0', '-1', 'null', 'undefined') AND {uid} GLOB '*[^0]*') OR (l.phone IS NOT NULL AND ({}))) ",
                globs.join(" OR ")
            ));
            s.push_str(
                "AND (CASE WHEN ?5 = 1 THEN l.has_zalo = 1 ELSE COALESCE(l.has_zalo, 1) != 0 END) ",
            );
        }
    }
    if chan != 2 {
        s.push_str("AND (?6 = 0 OR COALESCE(l.zalo_reached, 0) = 0) ");
    }
    s.push_str("AND (?7 = 0 OR (l.phone LIKE '09%' OR l.phone LIKE '03%' OR l.phone LIKE '07%' OR l.phone LIKE '08%' OR l.phone LIKE '05%')) ");
    if chan != 2 {
        let t = if chan == 1 {
            "email_outreach_history"
        } else {
            "outreach_history"
        };
        let zalo = if chan == 0 {
            "COALESCE(l.zalo_reached, 0) = 0 AND COALESCE(l.zalo_status, '') NOT IN ('BLOCKED_STRANGER', 'VERIFIED_NOT_EXIST', 'NOT_FOUND', 'INVALID_PHONE') AND "
        } else {
            ""
        };
        s.push_str(&format!(
            "AND (?4 != 'never_sent' OR ({zalo}NOT EXISTS (SELECT 1 FROM {t} history WHERE history.lead_id = l.id AND history.status = 'SUCCESS'))) \
AND (?4 != 'last_failed' OR (SELECT history.status FROM {t} history WHERE history.lead_id = l.id ORDER BY history.sent_at DESC, history.id DESC LIMIT 1) = 'FAILED') \
AND (?4 != 'template_success' OR EXISTS (SELECT 1 FROM {t} history WHERE history.lead_id = l.id AND history.template_id = ?3 AND history.status = 'SUCCESS')) "
        ));
    }
    s
}

/// SQL of one outreach statement. Kind `0` counts, `1` is a page (column 0 the lead, column 1 its
/// id; `?8` cursor, `?9` limit + 1), `2` lists ids as text (`?8` excluded ids JSON, `?9` beforeId,
/// `?10` limit, `0` = all).
fn outreach_sql(chan: i64, kind: i64) -> String {
    let from = outreach_from(chan);
    match kind {
        0 => format!("SELECT COUNT(*) {from}"),
        1 => format!(
            "SELECT {LEAD_OBJ}, l.id {from}AND (?8 IS NULL OR l.id < ?8) ORDER BY l.id DESC LIMIT ?9"
        ),
        _ => format!(
            "SELECT CAST(l.id AS TEXT) {from}AND l.id NOT IN (SELECT value FROM json_each(?8)) AND (?9 IS NULL OR l.id < ?9) ORDER BY l.id DESC {}",
            lim(10)
        ),
    }
}

// ---------------------------------------------------------------------------------------------
// Request helpers.
// ---------------------------------------------------------------------------------------------

/// Optional string: absent or `null` is `-1`; a present non-string is a sticky `-100`.
pub(super) fn opt_str(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let s = str_of(f, rt, n)?;
        let bad = f.ltk(s, 0);
        f.if_(bad, |f| sticky(f, rt, ERR_INVALID_REQUEST))?;
        f.set(out, s);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// String with a default: absent is `default`; a present non-string (`null` included) is `-100`.
pub(super) fn str_or(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str, default: &str) -> R<V> {
    let n = keyp(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let present = f.gek(n, 0);
    f.if_else(
        present,
        |f| {
            let s = str_of(f, rt, n)?;
            let bad = f.ltk(s, 0);
            f.if_(bad, |f| sticky(f, rt, ERR_INVALID_REQUEST))?;
            f.set(out, s);
            Ok(())
        },
        |f| {
            let s = s_lit(f, rt, default)?;
            f.set(out, s);
            Ok(())
        },
    )?;
    Ok(f.get(out))
}

/// Number text with a `0` default: absent is `"0"`; a present non-number is `-100`.
fn num0(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = keyp(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let present = f.gek(n, 0);
    f.if_else(
        present,
        |f| {
            let k = kind(f, rt, n)?;
            let is_num = f.eqk(k, 4);
            f.if_else(
                is_num,
                |f| {
                    let s = f.call(rt.val_str, &[n])?;
                    f.set(out, s);
                    Ok(())
                },
                |f| sticky(f, rt, ERR_INVALID_REQUEST),
            )
        },
        |f| {
            let s = s_lit(f, rt, "0")?;
            f.set(out, s);
            Ok(())
        },
    )?;
    Ok(f.get(out))
}

/// Optional non-negative integer: absent or `null` is `-1`; anything else that is not a
/// non-negative number is a sticky `-100`.
pub(super) fn opt_nat(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(-1)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let is_num = f.eqk(k, 4);
        require(f, rt, is_num)?;
        let v = f.call(rt.j.read_i64, &[n])?;
        let neg = f.ltk(v, 0);
        require_not(f, rt, neg)?;
        f.set(out, v);
        Ok(())
    })?;
    Ok(f.get(out))
}

/// [`opt_nat`] that also rejects a fraction or an exponent form (`1.5`) with a sticky `-100`.
pub(super) fn opt_whole(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let v = opt_nat(f, rt, obj, name)?;
    let n = key(f, rt, obj, name)?;
    reject_fraction(f, rt, n)?;
    Ok(v)
}

/// Optional boolean (`0` when absent); a present non-boolean is a sticky `-100`.
pub(super) fn opt_bool(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let out = f.vark(0)?;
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

/// Required JSON array member (sticky `-100` otherwise); returns its node.
pub(super) fn req_arr(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let good = f.vark(0)?;
    let has = f.gek(n, 0);
    f.if_(has, |f| {
        let k = kind(f, rt, n)?;
        let is_arr = f.eqk(k, 6);
        f.if_(is_arr, |f| {
            f.setk(good, 1);
            Ok(())
        })
    })?;
    let g = f.get(good);
    let ok = f.truthy(g);
    require(f, rt, ok)?;
    Ok(n)
}

/// `[1,2,3]` text of an array of non-negative integers (sticky `-100` for anything else).
pub(super) fn id_array(f: &mut Fb<'_>, rt: &Rt, arr: V) -> R<V> {
    let st = sb_open(f)?;
    sb_lit(f, rt, "[")?;
    for_each(f, rt, arr, |f, i, e| {
        let k = kind(f, rt, e)?;
        let is_num = f.eqk(k, 4);
        require(f, rt, is_num)?;
        let v = f.call(rt.j.read_i64, &[e])?;
        let neg = f.ltk(v, 0);
        require_not(f, rt, neg)?;
        let later = f.gtk(i, 0);
        f.if_(later, |f| {
            let c = f.c(i64::from(b','));
            f.call(rt.sb_b, &[c])?;
            Ok(())
        })?;
        let w = f.c(1);
        f.call(rt.sb_num, &[v, w])?;
        Ok(())
    })?;
    sb_lit(f, rt, "]")?;
    Ok(sb_close(f, st))
}

/// `max(v, 0)`.
pub(super) fn max0(f: &mut Fb<'_>, v: V) -> R<V> {
    let out = f.var(v)?;
    let neg = f.ltk(v, 0);
    f.if_(neg, |f| {
        f.setk(out, 0);
        Ok(())
    })?;
    Ok(f.get(out))
}

pub(super) fn bi(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, v: V) -> R<()> {
    let i = f.c(idx);
    f.ffi_call(d.f_bint, &[stmt, i, v])?;
    Ok(())
}

pub(super) fn bt(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, s: V) -> R<()> {
    let i = f.c(idx);
    f.call(d.b_text, &[stmt, i, s])?;
    Ok(())
}

/// Binds `v` as an integer, or NULL when `v < 0`.
pub(super) fn bopt(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, v: V) -> R<()> {
    let i = f.c(idx);
    let some = f.gek(v, 0);
    f.if_else(
        some,
        |f| {
            f.ffi_call(d.f_bint, &[stmt, i, v])?;
            Ok(())
        },
        |f| {
            f.ffi_call(d.f_bnull, &[stmt, i])?;
            Ok(())
        },
    )
}

/// Binds the string `s` as text, or NULL when `s < 0` (absent, see `opt_str`).
pub(super) fn bt_opt(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, s: V) -> R<()> {
    let some = f.gek(s, 0);
    f.if_else(
        some,
        |f| bt(f, d, stmt, idx, s),
        |f| {
            let i = f.c(idx);
            f.ffi_call(d.f_bnull, &[stmt, i])?;
            Ok(())
        },
    )
}

/// Prepares `sql`; on failure writes the error with `e` and ends the operation.
pub(super) fn prep_with(f: &mut Fb<'_>, d: &Db, e: Fid, db: V, sql: &str) -> R<V> {
    let s = sql_s(f, &d.rt, sql)?;
    let stmt = f.call(d.d_prep, &[db, s])?;
    let bad = f.eqk(stmt, 0);
    f.if_(bad, |f| {
        f.call(e, &[db])?;
        f.retk(0);
        Ok(())
    })?;
    Ok(stmt)
}

/// Step result is not `SQLITE_DONE`: writes the error with `e` (before finalize), ends the op.
pub(super) fn done_or_fail(f: &mut Fb<'_>, d: &Db, e: Fid, db: V, stmt: V, rc: V) -> R<()> {
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| {
        f.call(e, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })
}

/// `{"err":"<what> <id> not found"}`.
pub(super) fn not_found(f: &mut Fb<'_>, rt: &Rt, what: &str, id: V) -> R<()> {
    lit(f, rt, &format!("{{\"err\":\"{what} "))?;
    oi64(f, rt, id)?;
    lit(f, rt, " not found\"}")
}

/// `{"err":"<pre><s><post>"}` (`s` is JSON-escaped).
pub(super) fn err_fmt(f: &mut Fb<'_>, rt: &Rt, pre: &str, s: Option<V>, post: &str) -> R<()> {
    let st = sb_open(f)?;
    sb_lit(f, rt, pre)?;
    if let Some(s) = s {
        sb_s(f, rt, s)?;
    }
    sb_lit(f, rt, post)?;
    let msg = sb_close(f, st);
    lit(f, rt, "{\"err\":")?;
    ojs(f, rt, msg)?;
    lit(f, rt, "}")
}

/// Streams the rows of a prepared, bound statement as `{"ok":[col0, ...]}` (column 0 is raw JSON
/// text) and finalizes it. A failure in the middle of the set is the sticky `-105`.
pub(super) fn stream_rows(f: &mut Fb<'_>, d: &Db, stmt: V) -> R<()> {
    let rt = d.rt;
    let mark = f.ld64k(ST, W_BUMP);
    lit(f, &rt, "{\"ok\":[")?;
    let first = f.vark(1)?;
    f.loop_(crate::ir::LOOP_MAX, |f, lp| {
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let end = f.nek(rc, SQLITE_ROW);
        f.if_(end, |f| {
            let bad = f.nek(rc, SQLITE_DONE);
            f.if_(bad, |f| sticky(f, &rt, ERR_DB_MIDWAY))?;
            Ok(())
        })?;
        f.break_if(lp, end)?;
        let fv = f.get(first);
        let not_first = f.eqk(fv, 0);
        f.if_(not_first, |f| {
            let c = f.c(i64::from(b','));
            f.call(rt.ob, &[c])?;
            Ok(())
        })?;
        f.setk(first, 0);
        let z0 = f.c(0);
        let s = f.call(d.c_text, &[stmt, z0])?;
        f.call(rt.os, &[s])?;
        f.st64k(ST, W_BUMP, mark);
        Ok(())
    })?;
    f.ffi_call(d.f_fin, &[stmt])?;
    lit(f, &rt, "]}")
}

/// Body of a read-only list: required integer members, then the optional `afterId` / `limit`.
pub(super) fn define_paged(
    m: &mut Module,
    d: &Db,
    fid: Fid,
    e: Fid,
    sql: String,
    int_args: &'static [&'static str],
) -> R<()> {
    let d = *d;
    let rt = d.rt;
    let nargs = i64::try_from(int_args.len()).unwrap_or(0);
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let mut ids = Vec::new();
        for n in int_args {
            ids.push(req_i(f, &rt, z, n)?);
        }
        let after = opt_nat(f, &rt, z, "afterId")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, e, db, &sql)?;
        for (i, v) in (1..).zip(ids) {
            bi(f, &d, stmt, i, v)?;
        }
        bopt(f, &d, stmt, nargs + 1, after)?;
        let l = max0(f, limit)?;
        bi(f, &d, stmt, nargs + 2, l)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

/// Steps a prepared, bound statement that answers one row with the whole result as JSON text in
/// column 0; writes `{"ok":<text>}` and finalizes. No row or a step error writes the db error;
/// a text too large for the reply is `-102` ([`ok_col0`]).
pub(super) fn one_json_row(f: &mut Fb<'_>, d: &Db, db: V, stmt: V) -> R<()> {
    let rc = f.ffi_call(d.f_step, &[stmt])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })?;
    ok_col0(f, d, stmt)
}

/// Page size: absent is the default (50), otherwise clamped to `1..=200` (legacy paging).
fn page_size(f: &mut Fb<'_>, limit: V) -> R<V> {
    let lim = f.var(limit)?;
    let absent = f.ltk(limit, 0);
    f.if_(absent, |f| {
        f.setk(lim, DEFAULT_PAGE);
        Ok(())
    })?;
    let lv = f.get(lim);
    let low = f.ltk(lv, 1);
    f.if_(low, |f| {
        f.setk(lim, 1);
        Ok(())
    })?;
    let lv = f.get(lim);
    let high = f.gtk(lv, MAX_PAGE);
    f.if_(high, |f| {
        f.setk(lim, MAX_PAGE);
        Ok(())
    })?;
    Ok(f.get(lim))
}

/// Lead fields of the lenient writers (`leads.add`, `leadsMore.update`).
#[derive(Clone, Copy)]
struct LeadIn {
    name: V,
    company: V,
    status: V,
    owner: V,
    email: V,
    phone: V,
    val: V,
    about: V,
    address: V,
    cur_in: V,
}

/// Reads the lead members with the native defaults (`""`, `0`); ends the op on a bad request.
fn lead_in(f: &mut Fb<'_>, rt: &Rt, status_default: &str) -> R<LeadIn> {
    let z = f.c(0);
    let name = req_s(f, rt, z, "name")?;
    let company = str_or(f, rt, z, "company", "")?;
    let status = str_or(f, rt, z, "status", status_default)?;
    let owner = str_or(f, rt, z, "owner", "")?;
    let email = str_or(f, rt, z, "email", "")?;
    let phone = str_or(f, rt, z, "phone", "")?;
    let val = num0(f, rt, z, "value")?;
    let about = opt_str(f, rt, z, "about")?;
    let address = opt_str(f, rt, z, "address")?;
    let cur_in = opt_str(f, rt, z, "currency")?;
    bail_on_err(f)?;
    Ok(LeadIn {
        name,
        company,
        status,
        owner,
        email,
        phone,
        val,
        about,
        address,
        cur_in,
    })
}

/// Runs a `DELETE` of `id` inside the open transaction; any failure rolls back and ends the op.
/// Returns the number of rows deleted.
fn tx_delete(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, id: V) -> R<V> {
    let rt = d.rt;
    let rollback = |f: &mut Fb<'_>| -> R<()> {
        f.call(d.tx_rollback, &[db])?;
        Ok(())
    };
    let s = sql_s(f, &rt, sql)?;
    let stmt = f.call(d.d_prep, &[db, s])?;
    let bad = f.eqk(stmt, 0);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        rollback(f)?;
        f.retk(0);
        Ok(())
    })?;
    bi(f, d, stmt, 1, id)?;
    let rc = f.ffi_call(d.f_step, &[stmt])?;
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        rollback(f)?;
        f.retk(0);
        Ok(())
    })?;
    let n = f.ffi_call(d.f_changes, &[db])?;
    f.ffi_call(d.f_fin, &[stmt])?;
    Ok(n)
}

/// Defines every CRM operation; returns them (and their aliases) for the entry dispatch.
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

    // ---- helpers ---------------------------------------------------------------------------
    // Categories report `Database error: <sqlite message>` (v3), the rest `Database query error:`.
    let e_cat = m.declare(
        "e_cat",
        1,
        "(db) -> 0; writes {\"err\":\"Database error: ..\"}",
    );
    m.define(e_cat, |f| {
        let db = arg(f, 0);
        let msg = f.call(d.d_err, &[db])?;
        let st = sb_open(f)?;
        sb_lit(f, &rt, "Database error: ")?;
        let none = f.ltk(msg, 0);
        f.if_(none, |f| {
            sb_lit(f, &rt, "unknown error")?;
            Ok(())
        })?;
        let has = f.gek(msg, 0);
        f.if_(has, |f| {
            sb_s(f, &rt, msg)?;
            Ok(())
        })?;
        let s = sb_close(f, st);
        lit(f, &rt, "{\"err\":")?;
        ojs(f, &rt, s)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;
    let e_q = d.e_db;

    // ---- leads.add / leadsMore.update (lenient writers) -------------------------------------
    let o = op(
        m,
        "leads.add",
        "{h,name,company?,status?,value?,owner?,email?,phone?,about?,address?,currency?} -> {ok:id}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let li = lead_in(f, &rt, "New")?;
        let cur = f.call(d.vcur, &[li.cur_in])?;
        let bad = f.ltk(cur, 0);
        f.ret_if(bad, 0)?;
        put_key_inputs(
            f,
            [li.name, li.company, li.status, li.email, li.phone, li.owner],
        );
        let stmt = prep_or_fail(f, &d, db, SQL_CREATE)?;
        for (i, s) in [
            (1, li.name),
            (2, li.company),
            (3, li.status),
            (4, li.val),
            (5, li.owner),
            (6, li.email),
            (7, li.phone),
            (8, li.about),
            (9, li.address),
            (10, cur),
        ] {
            bt(f, &d, stmt, i, s)?;
        }
        let b11 = f.c(11);
        f.call(d.keys, &[stmt, b11])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "leadsMore.update",
        "{h,id,name,company?,status?,value?,owner?,email?,phone?,about?,address?,currency?} -> {ok:true} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let li = lead_in(f, &rt, "")?;
        let cur = f.vark(-1)?;
        let given = f.gek(li.cur_in, 0);
        f.if_(given, |f| {
            let v = f.call(d.vcur, &[li.cur_in])?;
            let bad = f.ltk(v, 0);
            f.ret_if(bad, 0)?;
            f.set(cur, v);
            Ok(())
        })?;
        put_key_inputs(
            f,
            [li.name, li.company, li.status, li.email, li.phone, li.owner],
        );
        let stmt = prep_or_fail(f, &d, db, SQL_UPDATE)?;
        bi(f, &d, stmt, 1, id)?;
        let curv = f.get(cur);
        for (i, s) in [
            (2, li.name),
            (3, li.company),
            (4, li.status),
            (5, li.val),
            (6, li.owner),
            (7, li.email),
            (8, li.phone),
            (9, li.about),
            (10, li.address),
            (11, curv),
        ] {
            bt(f, &d, stmt, i, s)?;
        }
        let b12 = f.c(12);
        f.call(d.keys, &[stmt, b12])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lead_not_found(f, &rt, id)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- deals ------------------------------------------------------------------------------
    let o = op(m, "deals.list", "{h,afterId?,limit?} -> {ok:[Deal]}");
    define_paged(m, &d, o, e_q, sql_deals(), &[])?;

    let o = op(
        m,
        "deals.create",
        "{h,leadId,title,value?,stage,currency?} -> {ok:Deal} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let lead = req_i(f, &rt, z, "leadId")?;
        let title = req_s(f, &rt, z, "title")?;
        let stage = req_s(f, &rt, z, "stage")?;
        let val = num0(f, &rt, z, "value")?;
        let cur_in = opt_str(f, &rt, z, "currency")?;
        bail_on_err(f)?;
        let cur = f.call(d.vcur, &[cur_in])?;
        let bad = f.ltk(cur, 0);
        f.ret_if(bad, 0)?;
        let stmt = prep_or_fail(f, &d, db, SQL_DEAL_INSERT)?;
        bi(f, &d, stmt, 1, lead)?;
        bt(f, &d, stmt, 2, title)?;
        bt(f, &d, stmt, 3, val)?;
        bt(f, &d, stmt, 4, stage)?;
        bt(f, &d, stmt, 5, cur)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            lead_not_found(f, &rt, lead)?;
            f.retk(0);
            Ok(())
        })?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        let sel = prep_or_fail(f, &d, db, &sql_deal_get())?;
        bi(f, &d, sel, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[sel])?;
        let bad = f.nek(rc, SQLITE_ROW);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[sel])?;
            f.retk(0);
            Ok(())
        })?;
        ok_col0(f, &d, sel)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "deals.updateStage",
        "{h,id,stage} -> {ok:true} | {err:\"deal N not found\"}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        let stage = req_s(f, &rt, z, "stage")?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(f, &d, db, SQL_DEAL_STAGE)?;
        bt(f, &d, stmt, 1, stage)?;
        bi(f, &d, stmt, 2, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            not_found(f, &rt, "deal", id)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "deals.delete",
        "{h,id} -> {ok:true} (a missing deal is not an error)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(f, &d, db, SQL_DEAL_DELETE)?;
        bi(f, &d, stmt, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        finish_write(f, &d, db, stmt, rc)?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- categories ---------------------------------------------------------------------------
    let o = op(
        m,
        "categories.list",
        "{h,afterId?,limit?} -> {ok:[{id,name}]}",
    );
    define_paged(m, &d, o, e_cat, sql_categories(), &[])?;

    let o = op(
        m,
        "categories.leads",
        "{h,categoryId,afterId?,limit?} -> {ok:[Lead]}",
    );
    define_paged(m, &d, o, e_cat, sql_cat_leads(), &["categoryId"])?;

    let o = op(
        m,
        "categories.forLead",
        "{h,leadId} -> {ok:[{id,name}]} ordered by lower(name)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "leadId")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, e_cat, db, &sql_cat_for_lead())?;
        bi(f, &d, stmt, 1, id)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    let o = op(m, "categories.create", "{h,name} -> {ok:id} | {err}");
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let name = req_s(f, &rt, z, "name")?;
        bail_on_err(f)?;
        let t = f.call(rt.trim, &[name])?;
        let n = slen(f, t);
        let empty = f.eqk(n, 0);
        f.if_(empty, |f| {
            lit(f, &rt, "{\"err\":\"Category name cannot be empty\"}")?;
            f.retk(0);
            Ok(())
        })?;
        let stmt = prep_with(f, &d, e_cat, db, SQL_CAT_INSERT)?;
        bt(f, &d, stmt, 1, name)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        done_or_fail(f, &d, e_cat, db, stmt, rc)?;
        let id = f.ffi_call(d.f_lastid, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, id)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "categories.delete",
        "{h,id} -> {ok:true} | {err:\"category N not found\"}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, e_cat, db, SQL_CAT_DELETE)?;
        bi(f, &d, stmt, 1, id)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        done_or_fail(f, &d, e_cat, db, stmt, rc)?;
        let n = f.ffi_call(d.f_changes, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            not_found(f, &rt, "category", id)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    for (name, doc, sql) in [
        (
            "categories.addLeads",
            "{h,leadIds,categoryId} -> {ok:true}; one atomic statement, already-linked leads are skipped",
            SQL_CAT_ADD,
        ),
        (
            "categories.removeLeads",
            "{h,leadIds,categoryId} -> {ok:true}; one atomic statement",
            SQL_CAT_REMOVE,
        ),
    ] {
        let o = op(m, name, doc);
        m.define(o, |f| {
            let db = get_db(f, &d)?;
            let z = f.c(0);
            let cat = req_i(f, &rt, z, "categoryId")?;
            let arr = req_arr(f, &rt, z, "leadIds")?;
            bail_on_err(f)?;
            let n = f.call(rt.j.size, &[arr])?;
            let empty = f.eqk(n, 0);
            f.if_(empty, |f| {
                lit(f, &rt, "{\"ok\":true}")?;
                f.retk(0);
                Ok(())
            })?;
            let txt = id_array(f, &rt, arr)?;
            bail_on_err(f)?;
            let stmt = prep_with(f, &d, e_cat, db, sql)?;
            bt(f, &d, stmt, 1, txt)?;
            bi(f, &d, stmt, 2, cat)?;
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            done_or_fail(f, &d, e_cat, db, stmt, rc)?;
            f.ffi_call(d.f_fin, &[stmt])?;
            lit(f, &rt, "{\"ok\":true}")?;
            Ok(f.c(0))
        })?;
    }

    // ---- leadsMore: lists, activities, delete -------------------------------------------------
    let o = op(
        m,
        "leadsMore.list",
        "{h,afterId?,limit?} -> {ok:[Lead]} in id order",
    );
    define_paged(m, &d, o, e_q, sql_leads(), &[])?;

    let o = op(
        m,
        "leadsMore.activities",
        "{h,leadId,afterId?,limit?} -> {ok:[Activity]}",
    );
    define_paged(m, &d, o, e_q, sql_activities(), &["leadId"])?;

    let o = op(
        m,
        "leadsMore.recentActivities",
        "{h,limit?(10),beforeId?} -> {ok:[Activity]} newest first",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        let before = opt_nat(f, &rt, z, "beforeId")?;
        bail_on_err(f)?;
        let l = f.var(limit)?;
        let absent = f.ltk(limit, 0);
        f.if_(absent, |f| {
            f.setk(l, 10);
            Ok(())
        })?;
        let stmt = prep_or_fail(f, &d, db, &sql_recent())?;
        bopt(f, &d, stmt, 1, before)?;
        let lv = f.get(l);
        bi(f, &d, stmt, 2, lv)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "leadsMore.addActivity",
        "{h,leadId,activityType,content,performedBy?} -> {ok:true} | {err}; one transaction",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let lead = req_i(f, &rt, z, "leadId")?;
        let kind_s = req_s(f, &rt, z, "activityType")?;
        let content = req_s(f, &rt, z, "content")?;
        let by = str_or(f, &rt, z, "performedBy", "")?;
        bail_on_err(f)?;
        // `BEGIN IMMEDIATE` (#261): the op reads (the lead exists) before it writes, so a deferred
        // transaction would fail the read-to-write upgrade with `SQLITE_BUSY_SNAPSHOT` when another
        // connection wrote in between, and SQLite does not retry an upgrade in the busy handler. Taking
        // the write lock up front makes a second writer wait in the busy handler instead.
        // Uses `d.tx_begin` (#168) so a keyed write runs as `SAVEPOINT rs_op` inside the outer
        // `BEGIN IMMEDIATE`.
        let imm = f.c(1);
        let rc = f.call(d.tx_begin, &[db, imm])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        let rollback = |f: &mut Fb<'_>| -> R<()> {
            f.call(d.tx_rollback, &[db])?;
            Ok(())
        };
        let ins = sql_s(f, &rt, SQL_ACT_INSERT)?;
        let stmt = f.call(d.d_prep, &[db, ins])?;
        let bad = f.eqk(stmt, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        bi(f, &d, stmt, 1, lead)?;
        bt(f, &d, stmt, 2, kind_s)?;
        bt(f, &d, stmt, 3, content)?;
        bt(f, &d, stmt, 4, by)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let bad = f.nek(rc, SQLITE_DONE);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        let act = f.ffi_call(d.f_lastid, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let upd = sql_s(f, &rt, SQL_ACT_TOUCH)?;
        let stmt = f.call(d.d_prep, &[db, upd])?;
        let bad = f.eqk(stmt, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        bi(f, &d, stmt, 1, lead)?;
        bi(f, &d, stmt, 2, act)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let bad = f.nek(rc, SQLITE_DONE);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        let rc = f.call(d.tx_commit, &[db])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "leadsMore.delete",
        "{h,id} -> {ok:true} | {err:\"lead N not found\"}; activities, deals, lead in one transaction",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_i(f, &rt, z, "id")?;
        bail_on_err(f)?;
        // `BEGIN IMMEDIATE` (#261): the op reads (the lead exists) before it writes, so a deferred
        // transaction would fail the read-to-write upgrade with `SQLITE_BUSY_SNAPSHOT` when another
        // connection wrote in between, and SQLite does not retry an upgrade in the busy handler. Taking
        // the write lock up front makes a second writer wait in the busy handler instead.
        // Uses `d.tx_begin` (#168) so a keyed write runs as `SAVEPOINT rs_op` inside the outer
        // `BEGIN IMMEDIATE`.
        let imm = f.c(1);
        let rc = f.call(d.tx_begin, &[db, imm])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        tx_delete(f, &d, db, "DELETE FROM activities WHERE lead_id = ?1", id)?;
        tx_delete(f, &d, db, "DELETE FROM deals WHERE lead_id = ?1", id)?;
        let n = tx_delete(f, &d, db, "DELETE FROM leads WHERE id = ?1", id)?;
        let none = f.eqk(n, 0);
        f.if_(none, |f| {
            f.call(d.tx_rollback, &[db])?;
            lead_not_found(f, &rt, id)?;
            f.retk(0);
            Ok(())
        })?;
        let rc = f.call(d.tx_commit, &[db])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.call(d.tx_rollback, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })?;

    // ---- outreach audience ----------------------------------------------------------------------
    // `o_chan`: validates the filter, returns the channel index (0 zalo, 1 email, 2 whatsapp); on a
    // domain error it writes the legacy `{"err"}` and returns -1, on a type error the sticky -100.
    let o_chan = m.declare(
        "o_chan",
        0,
        "() -> chan | -1; validates the outreach filter",
    );
    m.define(o_chan, |f| {
        let z = f.c(0);
        let _cat = opt_nat(f, &rt, z, "categoryId")?;
        let tpl = opt_nat(f, &rt, z, "filterTemplateId")?;
        let _search = opt_str(f, &rt, z, "search")?;
        let _v = opt_bool(f, &rt, z, "filterVerifiedZalo")?;
        let _u = opt_bool(f, &rt, z, "filterUnreached")?;
        let _m = opt_bool(f, &rt, z, "filterMobileOnly")?;
        let chs = opt_str(f, &rt, z, "channel")?;
        let seg = str_or(f, &rt, z, "segmentation", "")?;
        bail_on_err(f)?;
        let idx = f.vark(0)?;
        let given = f.gek(chs, 0);
        f.if_(given, |f| {
            let zl = eq_lit(f, &rt, chs, "zalo")?;
            let em = eq_lit(f, &rt, chs, "email")?;
            let wa = eq_lit(f, &rt, chs, "whatsapp")?;
            f.if_(em, |f| {
                f.setk(idx, 1);
                Ok(())
            })?;
            f.if_(wa, |f| {
                f.setk(idx, 2);
                Ok(())
            })?;
            let a = f.mor(zl, em);
            let ok = f.mor(a, wa);
            let bad = f.not(ok);
            f.if_(bad, |f| {
                err_fmt(
                    f,
                    &rt,
                    "Invalid outreach channel '",
                    Some(chs),
                    "': expected zalo, email or whatsapp",
                )?;
                f.retk(-1);
                Ok(())
            })
        })?;
        let iv = f.get(idx);
        let is_wa = f.eqk(iv, 2);
        f.if_(is_wa, |f| {
            let empty = eq_lit(f, &rt, seg, "")?;
            let all = eq_lit(f, &rt, seg, "all")?;
            let ok = f.mor(empty, all);
            let bad = f.not(ok);
            f.if_(bad, |f| {
                err_fmt(
                    f,
                    &rt,
                    "Invalid segmentation '",
                    Some(seg),
                    "' for the whatsapp channel: only all is supported",
                )?;
                f.retk(-1);
                Ok(())
            })
        })?;
        let needs_tpl = eq_lit(f, &rt, seg, "template_success")?;
        let no_tpl = f.ltk(tpl, 0);
        let bad = f.mand(needs_tpl, no_tpl);
        f.if_(bad, |f| {
            lit(
                f,
                &rt,
                "{\"err\":\"Template ID is required for success filtering\"}",
            )?;
            f.retk(-1);
            Ok(())
        })?;
        Ok(f.get(idx))
    })?;

    // `o_sql{chan}`: the statement text of one channel, by kind.
    let mut o_sql = Vec::new();
    for chan in 0i64..3 {
        let fid = m.declare(
            &format!("o_sql{chan}"),
            1,
            "(kind) -> S; outreach SQL of one channel",
        );
        m.define(fid, |f| {
            let k = arg(f, 0);
            for kd in 0i64..3 {
                let hit = f.eqk(k, kd);
                f.if_(hit, |f| {
                    let s = sql_s(f, &rt, &outreach_sql(chan, kd))?;
                    f.ret(s);
                    Ok(())
                })?;
            }
            Ok(f.c(-1))
        })?;
        o_sql.push(fid);
    }
    let o_prep = m.declare(
        "o_prep",
        3,
        "(db, chan, kind) -> stmt | 0; writes the error on failure",
    );
    m.define(o_prep, |f| {
        let db = arg(f, 0);
        let chan = arg(f, 1);
        let kd = arg(f, 2);
        let sql = f.vark(-1)?;
        for (c, fid) in (0i64..).zip(o_sql.iter()) {
            let hit = f.eqk(chan, c);
            f.if_(hit, |f| {
                let s = f.call(*fid, &[kd])?;
                f.set(sql, s);
                Ok(())
            })?;
        }
        let sv = f.get(sql);
        let stmt = f.call(d.d_prep, &[db, sv])?;
        let bad = f.eqk(stmt, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        Ok(stmt)
    })?;
    let o_bind = m.declare(
        "o_bind",
        1,
        "(stmt) -> 0; binds ?1..?7 of the outreach filter",
    );
    m.define(o_bind, |f| {
        let stmt = arg(f, 0);
        let z = f.c(0);
        // ?1 category, ?3 template: node -> integer or NULL.
        for (i, name) in [(1, "categoryId"), (3, "filterTemplateId")] {
            let n = key(f, &rt, z, name)?;
            let v = f.vark(-1)?;
            let has = f.gek(n, 0);
            f.if_(has, |f| {
                let x = f.call(rt.j.read_i64, &[n])?;
                f.set(v, x);
                Ok(())
            })?;
            let vv = f.get(v);
            bopt(f, &d, stmt, i, vv)?;
        }
        // ?2 search: trimmed, lowercased, `%..%`; NULL when empty.
        let s = sget(f, &rt, z, "search")?;
        let pat = f.vark(-1)?;
        let has = f.gek(s, 0);
        f.if_(has, |f| {
            let t = f.call(rt.trim, &[s])?;
            let n = slen(f, t);
            let some = f.gtk(n, 0);
            f.if_(some, |f| {
                let l = f.call(d.ulow, &[t])?;
                let st = sb_open(f)?;
                sb_lit(f, &rt, "%")?;
                sb_s(f, &rt, l)?;
                sb_lit(f, &rt, "%")?;
                let p = sb_close(f, st);
                f.set(pat, p);
                Ok(())
            })
        })?;
        let pv = f.get(pat);
        bt(f, &d, stmt, 2, pv)?;
        // ?4 segmentation (`""` when absent).
        let seg = str_or(f, &rt, z, "segmentation", "")?;
        bt(f, &d, stmt, 4, seg)?;
        for (i, name) in [
            (5, "filterVerifiedZalo"),
            (6, "filterUnreached"),
            (7, "filterMobileOnly"),
        ] {
            let b = opt_bool(f, &rt, z, name)?;
            bi(f, &d, stmt, i, b)?;
        }
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "leadsMore.outreachPage",
        "{h,channel?,segmentation?,categoryId?,filterTemplateId?,search?,filterVerifiedZalo?,filterUnreached?,filterMobileOnly?,cursor?,limit?} -> {ok:{total,items:[Lead],next_cursor}} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let chan = f.call(o_chan, &[])?;
        bail_on_err(f)?;
        let neg = f.ltk(chan, 0);
        f.ret_if(neg, 0)?;
        let z = f.c(0);
        let cursor = opt_nat(f, &rt, z, "cursor")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        bail_on_err(f)?;
        // Absent: the default page (50); present: clamped to 1..=200 like v3.
        let lim = f.var(limit)?;
        let absent = f.ltk(limit, 0);
        f.if_(absent, |f| {
            f.setk(lim, DEFAULT_PAGE);
            Ok(())
        })?;
        let lv = f.get(lim);
        let low = f.ltk(lv, 1);
        f.if_(low, |f| {
            f.setk(lim, 1);
            Ok(())
        })?;
        let lv = f.get(lim);
        let high = f.gtk(lv, MAX_PAGE);
        f.if_(high, |f| {
            f.setk(lim, MAX_PAGE);
            Ok(())
        })?;
        // Total (cursor does not apply).
        let zero = f.c(0);
        let cs = f.call(o_prep, &[db, chan, zero])?;
        let nostmt = f.eqk(cs, 0);
        f.ret_if(nostmt, 0)?;
        f.call(o_bind, &[cs])?;
        let rc = f.ffi_call(d.f_step, &[cs])?;
        let bad = f.nek(rc, SQLITE_ROW);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[cs])?;
            f.retk(0);
            Ok(())
        })?;
        let z0 = f.c(0);
        let total = f.ffi_call(d.f_cint, &[cs, z0])?;
        f.ffi_call(d.f_fin, &[cs])?;
        // Rows.
        let one = f.c(1);
        let stmt = f.call(o_prep, &[db, chan, one])?;
        let nostmt = f.eqk(stmt, 0);
        f.ret_if(nostmt, 0)?;
        f.call(o_bind, &[stmt])?;
        bopt(f, &d, stmt, 8, cursor)?;
        let lv = f.get(lim);
        let lim1 = f.addk(lv, 1);
        bi(f, &d, stmt, 9, lim1)?;
        lit(f, &rt, "{\"ok\":{\"total\":")?;
        oi64(f, &rt, total)?;
        lit(f, &rt, ",\"items\":[")?;
        let mark = f.ld64k(ST, W_BUMP);
        let count = f.vark(0)?;
        let more = f.vark(0)?;
        let last = f.vark(-1)?;
        f.loop_(crate::ir::LOOP_MAX, |f, lp| {
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let end = f.nek(rc, SQLITE_ROW);
            f.if_(end, |f| {
                let bad = f.nek(rc, SQLITE_DONE);
                f.if_(bad, |f| sticky(f, &rt, ERR_DB_MIDWAY))?;
                Ok(())
            })?;
            f.break_if(lp, end)?;
            let c = f.get(count);
            let lv = f.get(lim);
            let extra = f.ge(c, lv);
            f.if_(extra, |f| {
                f.setk(more, 1);
                Ok(())
            })?;
            f.break_if(lp, extra)?;
            let gt0 = f.gtk(c, 0);
            f.if_(gt0, |f| {
                let comma = f.c(i64::from(b','));
                f.call(rt.ob, &[comma])?;
                Ok(())
            })?;
            let z0 = f.c(0);
            let s = f.call(d.c_text, &[stmt, z0])?;
            f.call(rt.os, &[s])?;
            f.st64k(ST, W_BUMP, mark);
            let c1 = f.c(1);
            let id = f.ffi_call(d.f_cint, &[stmt, c1])?;
            f.set(last, id);
            f.inc(count, 1);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;
        lit(f, &rt, "],\"next_cursor\":")?;
        let mv = f.get(more);
        let has_more = f.truthy(mv);
        f.if_else(
            has_more,
            |f| {
                let l = f.get(last);
                oi64(f, &rt, l)
            },
            |f| lit(f, &rt, "null"),
        )?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "leadsMore.outreachIds",
        "{h,<filter>,excludedLeadIds?,beforeId?,limit?} -> {ok:[id]} newest first",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let chan = f.call(o_chan, &[])?;
        bail_on_err(f)?;
        let neg = f.ltk(chan, 0);
        f.ret_if(neg, 0)?;
        let z = f.c(0);
        let before = opt_nat(f, &rt, z, "beforeId")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let ex = key(f, &rt, z, "excludedLeadIds")?;
        let excl = f.vark(-1)?;
        let has = f.gek(ex, 0);
        f.if_else(
            has,
            |f| {
                let arr = req_arr(f, &rt, z, "excludedLeadIds")?;
                let t = id_array(f, &rt, arr)?;
                f.set(excl, t);
                Ok(())
            },
            |f| {
                let t = s_lit(f, &rt, "[]")?;
                f.set(excl, t);
                Ok(())
            },
        )?;
        bail_on_err(f)?;
        let two = f.c(2);
        let stmt = f.call(o_prep, &[db, chan, two])?;
        let nostmt = f.eqk(stmt, 0);
        f.ret_if(nostmt, 0)?;
        f.call(o_bind, &[stmt])?;
        let ev = f.get(excl);
        bt(f, &d, stmt, 8, ev)?;
        bopt(f, &d, stmt, 9, before)?;
        let l = max0(f, limit)?;
        bi(f, &d, stmt, 10, l)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    // ---- batch reads for the screens (#216) -------------------------------------------------
    let o = op(
        m,
        "leads.byIds",
        "{h,ids:[id] (<=200)} -> {ok:{items:[Lead] in request order,missing:[id]}} | {err}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let arr = req_arr(f, &rt, z, "ids")?;
        bail_on_err(f)?;
        let n = f.call(rt.j.size, &[arr])?;
        let big = f.gtk(n, MAX_BY_IDS);
        f.if_(big, |f| {
            lit(
                f,
                &rt,
                &format!("{{\"err\":\"leads.byIds: at most {MAX_BY_IDS} ids\"}}"),
            )?;
            f.retk(0);
            Ok(())
        })?;
        let txt = id_array(f, &rt, arr)?;
        bail_on_err(f)?;
        let stmt = prep_or_fail(f, &d, db, &sql_leads_by_ids())?;
        bt(f, &d, stmt, 1, txt)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "deals.page",
        "{h,leadId?,cursor?,limit?(50, 1..=200)} -> {ok:{items:[Deal] by id,nextCursor:id|null}}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let lead = opt_nat(f, &rt, z, "leadId")?;
        let cursor = opt_nat(f, &rt, z, "cursor")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        bail_on_err(f)?;
        let l = page_size(f, limit)?;
        let stmt = prep_or_fail(f, &d, db, &sql_deals_page())?;
        bopt(f, &d, stmt, 1, lead)?;
        bopt(f, &d, stmt, 2, cursor)?;
        bi(f, &d, stmt, 3, l)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;

    let o = op(
        m,
        "dashboard.summary",
        "{h,since?:ISO|null} -> {ok:{leads:{byStatus:[{status,count}],total},deals:{byStage:[{stage,currency,count,amountSum}],total,byCurrency:[{currency,count,amountSum}]},openTop:[Deal]}}",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let since = opt_str(f, &rt, z, "since")?;
        bail_on_err(f)?;
        let sql = sql_dashboard();
        let stmt = prep_or_fail(f, &d, db, &sql)?;
        bt_opt(f, &d, stmt, 1, since)?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let no_row = f.nek(rc, SQLITE_ROW);
        f.if_(no_row, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            f.retk(0);
            Ok(())
        })?;
        let c1 = f.c(1);
        let bad = f.ffi_call(d.f_cint, &[stmt, c1])?;
        let bad_since = f.nek(bad, 0);
        f.if_(bad_since, |f| {
            f.ffi_call(d.f_fin, &[stmt])?;
            sticky(f, &rt, ERR_INVALID_REQUEST)?;
            f.retk(0);
            Ok(())
        })?;
        ok_col0(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    // ---- aliases (same function under the plan's worker command name) ---------------------------
    Ok(ops)
}
