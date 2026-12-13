//! RS-V4 #179 (W5-rul), settings half: the base currency and exchange rate, the notification
//! settings, the tray settings and the interface language on top of the `db` module.
//!
//! All nine ops read and write `app_metadata`, the table v3 uses for the same settings
//! (`crates/rustsale-core` `commands.rs` `get_currency_settings`, `update_language_setting`,
//! `notification.rs` `save_notification_settings`, `tray.rs` `save_tray_config`). Records keep the v3
//! snake_case names and error texts; a missing or unreadable stored value reads as the v3 default.
//! Every write runs in one `BEGIN IMMEDIATE` transaction. See `docs/v4/rul-core-db.md`
//! ("Settings") for the op contract.
//!
//! Not the same as v3: the tray and notification settings of v3 also live in memory
//! (`TrayState`, `NotificationManager`) and the native shell reads them from there. These ops
//! only persist, so a native shell must re-read them (they are listed in the contract doc).

use super::crm::{err_fmt, one_json_row, prep_with};
use super::tx::{begin, commit, reject, rollback, tx_exec, tx_int, Arg};
use super::*;
use crate::rt::mval;

/// The stored exchange rate as raw JSON, or the v3 default `25400.0` when the value is missing,
/// not a JSON number or not finite (v3 `get_currency_settings_internal` reads any `f64` text, so a
/// stored zero or negative rate reads back as stored).
const RATE_JSON: &str =
    "json(COALESCE((SELECT value FROM app_metadata WHERE key = 'usd_vnd_exchange_rate' \
AND CASE WHEN json_valid(value) THEN json_type(value) IN ('integer','real') ELSE 0 END \
AND abs(CAST(value AS REAL)) < 1e308), '25400.0'))";

/// `{ base_currency, exchange_rate }`.
fn sql_currency() -> String {
    format!(
        "SELECT json_object('base_currency', COALESCE((SELECT value FROM app_metadata WHERE key = 'base_currency'), 'VND'), 'exchange_rate', {RATE_JSON})"
    )
}

/// Currency, then rate: `1` the currency is not `''`, `VND`, `USD`; `2` the rate is not in
/// `(0, 1e308)`. `?1` trimmed currency, `?2` rate as JSON number text.
const SQL_CHECK_CURRENCY: &str = "SELECT CASE \
WHEN upper(?1) NOT IN ('', 'VND', 'USD') THEN 1 \
WHEN NOT (CAST(?2 AS REAL) > 0.0 AND CAST(?2 AS REAL) < 1e308) THEN 2 \
ELSE 0 END";

const SQL_SET_BASE: &str = "INSERT INTO app_metadata (key, value) VALUES ('base_currency', CASE WHEN ?1 = '' THEN 'VND' ELSE upper(?1) END) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value";
const SQL_SET_RATE: &str =
    "INSERT INTO app_metadata (key, value) VALUES ('usd_vnd_exchange_rate', ?1) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value";

const MSG_RATE: &str = "Exchange rate must be a positive number";

/// The stored JSON of `key` has the listed boolean members (v3 `serde_json::from_str` of a
/// struct of plain `bool`s fails otherwise and the default is used).
fn all_bools(key: &str, members: &[&str]) -> String {
    let tests: Vec<String> = members
        .iter()
        .map(|m| format!("json_type(value, '$.{m}') IN ('true','false')"))
        .collect();
    format!(
        "(key = '{key}' AND CASE WHEN json_valid(value) THEN {} ELSE 0 END)",
        tests.join(" AND ")
    )
}

const NOTIFY_MEMBERS: [&str; 4] = ["enabled", "sound_enabled", "privacy_mode", "mute_groups"];
const TRAY_MEMBERS: [&str; 2] = ["close_to_tray", "dnd_enabled"];

/// `{ enabled, sound_enabled, privacy_mode, mute_groups }`; the v3 default is `true, true, false, false`.
fn sql_notifications() -> String {
    let valid = all_bools("notification_settings", &NOTIFY_MEMBERS);
    format!(
        "SELECT COALESCE((SELECT json_object('enabled', json(json_type(value, '$.enabled')), 'sound_enabled', json(json_type(value, '$.sound_enabled')), 'privacy_mode', json(json_type(value, '$.privacy_mode')), 'mute_groups', json(json_type(value, '$.mute_groups'))) FROM app_metadata WHERE {valid}), \
json_object('enabled', json('true'), 'sound_enabled', json('true'), 'privacy_mode', json('false'), 'mute_groups', json('false')))"
    )
}

/// `?1` enabled, `?2` sound, `?3` privacy mode, `?4` mute groups (0 or 1). The text is the compact
/// JSON v3 `serde_json::to_string` writes.
const SQL_SET_NOTIFICATIONS: &str =
    "INSERT INTO app_metadata (key, value) VALUES ('notification_settings', \
json_object('enabled', json(CASE WHEN ?1 = 1 THEN 'true' ELSE 'false' END), \
'sound_enabled', json(CASE WHEN ?2 = 1 THEN 'true' ELSE 'false' END), \
'privacy_mode', json(CASE WHEN ?3 = 1 THEN 'true' ELSE 'false' END), \
'mute_groups', json(CASE WHEN ?4 = 1 THEN 'true' ELSE 'false' END))) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value";

/// `{ close_to_tray, dnd_enabled }`; the v3 default is `true, false`.
fn sql_tray() -> String {
    let valid = all_bools("tray_config", &TRAY_MEMBERS);
    format!(
        "SELECT COALESCE((SELECT json_object('close_to_tray', json(json_type(value, '$.close_to_tray')), 'dnd_enabled', json(json_type(value, '$.dnd_enabled'))) FROM app_metadata WHERE {valid}), \
json_object('close_to_tray', json('true'), 'dnd_enabled', json('false')))"
    )
}

/// The stored member `m` of the tray settings as `'true'` / `'false'`, or `default`.
fn tray_member(m: &str, default: &str) -> String {
    let valid = all_bools("tray_config", &TRAY_MEMBERS);
    format!(
        "COALESCE((SELECT json_type(value, '$.{m}') FROM app_metadata WHERE {valid}), '{default}')"
    )
}

/// Sets `close_to_tray` (`?1`, 0 or 1) and keeps the stored `dnd_enabled` (v3 keeps the in-memory one).
fn sql_set_close_to_tray() -> String {
    format!(
        "INSERT INTO app_metadata (key, value) VALUES ('tray_config', \
json_object('close_to_tray', json(CASE WHEN ?1 = 1 THEN 'true' ELSE 'false' END), 'dnd_enabled', json({}))) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        tray_member("dnd_enabled", "false")
    )
}

/// Sets `dnd_enabled` (`?1`, 0 or 1) and keeps the stored `close_to_tray`.
fn sql_set_dnd() -> String {
    format!(
        "INSERT INTO app_metadata (key, value) VALUES ('tray_config', \
json_object('close_to_tray', json({}), 'dnd_enabled', json(CASE WHEN ?1 = 1 THEN 'true' ELSE 'false' END))) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        tray_member("close_to_tray", "true")
    )
}

/// ASCII whitespace v3 `str::trim` removes (SQLite `trim` only takes the space by default).
const WS: &str = "' ' || char(9, 10, 11, 12, 13)";

/// `{ language }`: `en` when the stored value is `en` (any case), otherwise the default `vi`.
fn sql_language() -> String {
    format!(
        "SELECT json_object('language', CASE lower(trim((SELECT value FROM app_metadata WHERE key = 'language'), {WS})) WHEN 'en' THEN 'en' ELSE 'vi' END)"
    )
}

/// `1` the trimmed `?1` is `''` or `vi`, `2` it is `en`, `0` anything else (v3 `normalize_language`).
const SQL_CHECK_LANGUAGE: &str =
    "SELECT CASE WHEN lower(?1) IN ('', 'vi') THEN 1 WHEN lower(?1) = 'en' THEN 2 ELSE 0 END";
const SQL_SET_LANGUAGE: &str = "INSERT INTO app_metadata (key, value) VALUES ('language', CASE WHEN lower(?1) = 'en' THEN 'en' ELSE 'vi' END) \
ON CONFLICT(key) DO UPDATE SET value = excluded.value";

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

/// A read that answers one JSON value: `{h}` -> `{ok:<sql column 0>}`.
fn define_read(m: &mut Module, d: &Db, fid: Fid, sql: String) -> R<()> {
    let d = *d;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })
}

/// Required boolean member: `0` or `1`; absent or not a boolean is a sticky `-100`.
fn req_bool(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let n = key(f, rt, obj, name)?;
    let has = f.gek(n, 0);
    require(f, rt, has)?;
    let k = kind(f, rt, n)?;
    let t = f.eqk(k, 3);
    let fl = f.eqk(k, 2);
    let ok = f.mor(t, fl);
    require(f, rt, ok)?;
    mval(f, t)
}

/// The number text of a required numeric member (sticky `-100` when it is not a JSON number).
fn req_num(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let s = num_text(f, rt, obj, name)?;
    let bad = f.ltk(s, 0);
    f.if_(bad, |f| sticky(f, rt, ERR_INVALID_REQUEST))?;
    Ok(s)
}

/// A write of one boolean member: `{h,<member>}` -> `{ok:true}` with `sql` bound to it as `?1`.
fn define_set_bool(m: &mut Module, d: &Db, fid: Fid, member: &'static str, sql: String) -> R<()> {
    let d = *d;
    let rt = d.rt;
    m.define(fid, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let v = req_bool(f, &rt, z, member)?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        tx_exec(f, &d, db, &sql, &[Arg::Int(v)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

/// Defines the settings operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_currency(m, d, &mut ops)?;
    define_notifications(m, d, &mut ops)?;
    define_tray(m, d, &mut ops)?;
    define_language(m, d, &mut ops)?;
    Ok(ops)
}

fn define_currency(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "settings.currency",
        "{h} -> {ok:{base_currency,exchange_rate}}; VND and 25400 when nothing is stored",
    );
    define_read(m, d, o, sql_currency())?;

    let o = declare(
        m,
        ops,
        "settings.updateCurrency",
        "{h,base_currency,exchange_rate} -> {ok:{base_currency,exchange_rate}} | {err}",
    );
    let d = *d;
    let rt = d.rt;
    let read = sql_currency();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cur = req_s(f, &rt, z, "base_currency")?;
        let rate = req_num(f, &rt, z, "exchange_rate")?;
        bail_on_err(f)?;
        let cur = f.call(rt.trim, &[cur])?;
        begin(f, &d, db)?;
        let code = tx_int(
            f,
            &d,
            db,
            SQL_CHECK_CURRENCY,
            &[Arg::Text(cur), Arg::Text(rate)],
        )?;
        let bad_cur = f.eqk(code, 1);
        f.if_(bad_cur, |f| {
            rollback(f, &d, db)?;
            err_fmt(
                f,
                &rt,
                "Invalid currency '",
                Some(cur),
                "': RustSale CRM currently only supports 'VND' and 'USD'",
            )?;
            f.retk(0);
            Ok(())
        })?;
        reject(f, &d, db, code, &[(2, MSG_RATE)])?;
        tx_exec(f, &d, db, SQL_SET_BASE, &[Arg::Text(cur)])?;
        tx_exec(f, &d, db, SQL_SET_RATE, &[Arg::Text(rate)])?;
        commit(f, &d, db)?;
        let stmt = prep_with(f, &d, d.e_db, db, &read)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })
}

fn define_notifications(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "settings.notifications",
        "{h} -> {ok:{enabled,sound_enabled,privacy_mode,mute_groups}}; true,true,false,false when nothing is stored",
    );
    define_read(m, d, o, sql_notifications())?;

    let o = declare(
        m,
        ops,
        "settings.updateNotifications",
        "{h,enabled,sound_enabled,privacy_mode,mute_groups} -> {ok:true}; all four booleans are required",
    );
    let d = *d;
    let rt = d.rt;
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let enabled = req_bool(f, &rt, z, "enabled")?;
        let sound = req_bool(f, &rt, z, "sound_enabled")?;
        let privacy = req_bool(f, &rt, z, "privacy_mode")?;
        let mute = req_bool(f, &rt, z, "mute_groups")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        tx_exec(
            f,
            &d,
            db,
            SQL_SET_NOTIFICATIONS,
            &[
                Arg::Int(enabled),
                Arg::Int(sound),
                Arg::Int(privacy),
                Arg::Int(mute),
            ],
        )?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":true}")?;
        Ok(f.c(0))
    })
}

fn define_tray(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "settings.tray",
        "{h} -> {ok:{close_to_tray,dnd_enabled}}; true,false when nothing is stored",
    );
    define_read(m, d, o, sql_tray())?;

    let o = declare(
        m,
        ops,
        "settings.setCloseToTray",
        "{h,enabled} -> {ok:true}; keeps the stored dnd_enabled",
    );
    define_set_bool(m, d, o, "enabled", sql_set_close_to_tray())?;

    let o = declare(
        m,
        ops,
        "settings.setDoNotDisturb",
        "{h,enabled} -> {ok:true}; keeps the stored close_to_tray",
    );
    define_set_bool(m, d, o, "enabled", sql_set_dnd())
}

fn define_language(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let o = declare(
        m,
        ops,
        "settings.language",
        "{h} -> {ok:{language}} with vi or en; vi when nothing valid is stored",
    );
    define_read(m, d, o, sql_language())?;

    let o = declare(
        m,
        ops,
        "settings.setLanguage",
        "{h,language} -> {ok:{language}} | {err}; an empty language is vi",
    );
    let d = *d;
    let rt = d.rt;
    let read = sql_language();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let lang = req_s(f, &rt, z, "language")?;
        bail_on_err(f)?;
        let lang = f.call(rt.trim, &[lang])?;
        begin(f, &d, db)?;
        let code = tx_int(f, &d, db, SQL_CHECK_LANGUAGE, &[Arg::Text(lang)])?;
        let bad = f.eqk(code, 0);
        f.if_(bad, |f| {
            rollback(f, &d, db)?;
            err_fmt(
                f,
                &rt,
                "Invalid language '",
                Some(lang),
                "': RustSale CRM supports 'vi' and 'en'",
            )?;
            f.retk(0);
            Ok(())
        })?;
        tx_exec(f, &d, db, SQL_SET_LANGUAGE, &[Arg::Text(lang)])?;
        commit(f, &d, db)?;
        let stmt = prep_with(f, &d, d.e_db, db, &read)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })
}
