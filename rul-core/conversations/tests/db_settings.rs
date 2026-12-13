//! RS-V4 #179 (W5-rul), settings half: `settings.*` of the `db` module against a real SQLite file:
//! the base currency and exchange rate, the notification and tray settings and the interface
//! language. Rules and error texts are the v3 ones (`rustsale-core` `commands.rs`,
//! `notification.rs`, `tray.rs`), compared with the v3 functions on the same file.

#![allow(dead_code)]

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn image() -> Res<&'static Image> {
    static IMG: OnceLock<Result<Image, String>> = OnceLock::new();
    IMG.get_or_init(|| {
        db::module()
            .map_err(|e| e.to_string())
            .and_then(|m| m.render().map_err(|e| e.to_string()))
            .and_then(|t| compile_db(&t).map_err(|e| e.to_string()))
    })
    .as_ref()
    .map_err(|e| e.clone().into())
}

struct Tmp(std::path::PathBuf);
impl Tmp {
    fn new(tag: &str) -> Self {
        Self(std::env::temp_dir().join(format!("rsv4-set-{tag}-{}.db", std::process::id())))
    }
    fn path(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        for ext in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{ext}", self.0.display()));
        }
    }
}

/// A loaded module with one open connection.
///
/// The test's `rusqlite` is a second SQLite copy (bundled) in the same process as the module's
/// `libsqlite3.so.0`. POSIX locks are per process, so two copies on one file do not see each
/// other's locks: a closing `rusqlite` connection takes itself for the last one, checkpoints and
/// deletes the `-wal` / `-shm` the module still has open, and the module's later writes go to the
/// unlinked WAL (sqlite.org/howtocorrupt.html §2.2.1; "database disk image is malformed"). So the
/// two never have the file open at once: [`Env::sql`] and [`Env::scalar`] close the module's
/// connection first and open a new one afterwards.
struct Env {
    lib: Loaded,
    t: Tmp,
    h: Cell<i64>,
}

fn raw_call(lib: &Loaded, db_sym: bool, req: &Value) -> Res<Call> {
    let bytes = serde_json::to_vec(req)?;
    let mut cap = 65_536;
    loop {
        let r = if db_sym {
            lib.db(&bytes, cap)?
        } else {
            lib.crm(&bytes, cap)?
        };
        match r {
            Call::AppError(-102) if cap < 1_000_000 => cap = (cap * 4).min(1_000_000),
            other => return Ok(other),
        }
    }
}

/// `db.open` on `t`; returns the handle.
fn open(lib: &Loaded, t: &Tmp) -> Res<i64> {
    let r = raw_call(lib, true, &json!({"op":"db.open","path":t.path()}))?;
    let Call::Ok(b) = r else {
        return Err(format!("open: {r:?}").into());
    };
    let v: Value = serde_json::from_slice(&b)?;
    v.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| "open handle".into())
}

fn env(tag: &str) -> Res<Env> {
    let lib = image()?.load(&std::env::temp_dir())?;
    let t = Tmp::new(tag);
    let h = Cell::new(open(&lib, &t)?);
    Ok(Env { lib, t, h })
}

impl Env {
    /// Calls a `crm` operation (the handle is added to the request).
    fn call(&self, mut req: Value) -> Res<Value> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        match raw_call(&self.lib, false, &req)? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    /// The raw call result (status codes included).
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        raw_call(&self.lib, false, &req)
    }

    /// Runs `body` on a `rusqlite` connection while the module's connection is closed (see
    /// [`Env`]), then opens the module's connection again.
    fn outside<T>(&self, body: impl FnOnce(&rusqlite::Connection) -> Res<T>) -> Res<T> {
        let r = raw_call(&self.lib, true, &json!({"op":"db.close","h":self.h.get()}))?;
        if !matches!(r, Call::Ok(_)) {
            return Err(format!("close: {r:?}").into());
        }
        let out = {
            let c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            body(&c)
        };
        self.h.set(open(&self.lib, &self.t)?);
        out
    }

    /// [`Env::outside`] with a mutable connection (the v3 writers take `&mut Connection`).
    fn outside_mut<T>(&self, body: impl FnOnce(&mut rusqlite::Connection) -> Res<T>) -> Res<T> {
        let r = raw_call(&self.lib, true, &json!({"op":"db.close","h":self.h.get()}))?;
        if !matches!(r, Call::Ok(_)) {
            return Err(format!("close: {r:?}").into());
        }
        let out = {
            let mut c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            body(&mut c)
        };
        self.h.set(open(&self.lib, &self.t)?);
        out
    }

    /// Runs SQL on a second connection.
    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }

    /// One integer from a second connection.
    fn scalar(&self, sql: &str) -> Res<i64> {
        self.outside(|c| Ok(c.query_row(sql, [], |r| r.get(0))?))
    }

    /// Creates through `op` and returns the new id.
    fn make(&self, op: &str, mut req: Value) -> Res<i64> {
        if let Some(o) = req.as_object_mut() {
            o.insert("op".into(), json!(op));
        }
        let r = self.call(req)?;
        r.get("ok")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("{op}: {r}").into())
    }

    /// The `ok` array of a list reply.
    fn rows(&self, op: &str, extra: Value) -> Res<Vec<Value>> {
        let mut req = json!({"op":op});
        if let (Some(o), Some(more)) = (req.as_object_mut(), extra.as_object()) {
            for (k, v) in more {
                o.insert(k.clone(), v.clone());
            }
        }
        let v = self.call(req)?;
        Ok(v.get("ok")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{op}: {v}"))?
            .clone())
    }
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

/// Every JSON number as an `f64`, so `25400` and `25400.0` compare equal (v3 serializes `f64`).
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().map_or(Value::Null, |f| json!(f)),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), norm(x))).collect()),
        other => other.clone(),
    }
}

fn stored(e: &Env, key: &str) -> Res<Option<String>> {
    e.outside(|c| {
        let mut st = c.prepare("SELECT value FROM app_metadata WHERE key = ?1")?;
        let mut rows = st.query([key])?;
        Ok(match rows.next()? {
            Some(r) => Some(r.get::<_, String>(0)?),
            None => None,
        })
    })
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn defaults_match_v3() -> Res<()> {
    let e = env("defaults")?;
    assert_eq!(
        norm(&e.call(json!({"op":"settings.currency"}))?),
        json!({"ok":{"base_currency":"VND","exchange_rate":25400.0}})
    );
    assert_eq!(
        e.call(json!({"op":"settings.notifications"}))?,
        json!({"ok":{"enabled":true,"sound_enabled":true,"privacy_mode":false,"mute_groups":false}})
    );
    assert_eq!(
        e.call(json!({"op":"settings.tray"}))?,
        json!({"ok":{"close_to_tray":true,"dnd_enabled":false}})
    );
    assert_eq!(
        e.call(json!({"op":"settings.language"}))?,
        json!({"ok":{"language":"vi"}})
    );
    let (n, t, l, c) = e.outside(|c| {
        Ok((
            rustsale_core::notification::load_notification_settings(c),
            rustsale_core::tray::load_tray_config(c),
            rustsale_core::commands::get_language_setting_internal(c)?,
            rustsale_core::commands::get_currency_settings_internal(c)?,
        ))
    })?;
    assert_eq!(
        (n.enabled, n.sound_enabled, n.privacy_mode, n.mute_groups),
        (true, true, false, false)
    );
    assert_eq!((t.close_to_tray, t.dnd_enabled), (true, false));
    assert_eq!(l, "vi");
    assert_eq!(c.base_currency, "VND");
    assert!(close(c.exchange_rate, 25400.0));
    Ok(())
}

#[test]
fn update_currency_matches_v3() -> Res<()> {
    let e = env("currency")?;
    let cases = [
        ("USD", 25000.5, "USD"),
        ("vnd", 1.0, "VND"),
        (" usd ", 30000.0, "USD"),
        ("", 26000.0, "VND"),
        ("USD", 25400.123456789012, "USD"),
    ];
    for (cur, rate, want) in cases {
        let r = e.call(
            json!({"op":"settings.updateCurrency","base_currency":cur,"exchange_rate":rate}),
        )?;
        assert_eq!(
            norm(&r),
            json!({"ok":{"base_currency":want,"exchange_rate":rate}}),
            "{cur:?} {rate}"
        );
        let v3 = e.outside(|c| Ok(rustsale_core::commands::get_currency_settings_internal(c)?))?;
        assert_eq!(v3.base_currency, want);
        assert!(
            close(v3.exchange_rate, rate),
            "{rate} vs {}",
            v3.exchange_rate
        );
        assert_eq!(
            norm(&e.call(json!({"op":"settings.currency"}))?),
            json!({"ok":{"base_currency":want,"exchange_rate":rate}})
        );
    }
    Ok(())
}

#[test]
fn update_currency_errors_match_v3_and_change_nothing() -> Res<()> {
    let e = env("currency-err")?;
    let before = e.call(json!({"op":"settings.currency"}))?;
    for (cur, rate) in [
        ("EUR", 1.0),
        ("USD", 0.0),
        ("USD", -5.0),
        ("EUR", -1.0),
        ("  gbp", 2.0),
    ] {
        let ours = e.call(
            json!({"op":"settings.updateCurrency","base_currency":cur,"exchange_rate":rate}),
        )?;
        let v3 =
            e.outside_mut(|c| {
                Ok(rustsale_core::commands::update_currency_settings_internal(
                    c,
                    cur.to_string(),
                    rate,
                )
                .err()
                .unwrap_or_default())
            })?;
        assert!(!v3.is_empty(), "v3 accepted {cur:?} {rate}");
        assert_eq!(err_of(&ours), v3, "{cur:?} {rate}");
    }
    assert_eq!(e.call(json!({"op":"settings.currency"}))?, before);
    Ok(())
}

#[test]
fn a_stored_rate_reads_like_v3() -> Res<()> {
    let e = env("rate-bad")?;
    for bad in ["abc", "0", "-3", "", "[1]", "\"5\"", "1.5e3", "25000.25"] {
        e.sql(&format!(
            "INSERT INTO app_metadata (key, value) VALUES ('usd_vnd_exchange_rate', '{}') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            bad.replace('\'', "''")
        ))?;
        let ours = norm(&e.call(json!({"op":"settings.currency"}))?);
        let v3 = e.outside(|c| Ok(rustsale_core::commands::get_currency_settings_internal(c)?))?;
        assert_eq!(
            ours,
            json!({"ok":{"base_currency":"VND","exchange_rate":v3.exchange_rate}}),
            "{bad:?}"
        );
    }
    Ok(())
}

#[test]
fn notifications_round_trip_like_v3() -> Res<()> {
    let e = env("notify")?;
    let combos = [
        (true, false, true, false),
        (false, false, false, true),
        (true, true, false, false),
    ];
    for (a, b, c, d) in combos {
        let r = e.call(json!({"op":"settings.updateNotifications","enabled":a,"sound_enabled":b,"privacy_mode":c,"mute_groups":d}))?;
        assert_eq!(r, json!({"ok":true}));
        let want = json!({"enabled":a,"sound_enabled":b,"privacy_mode":c,"mute_groups":d});
        assert_eq!(
            e.call(json!({"op":"settings.notifications"}))?,
            json!({"ok":want})
        );
        let raw = stored(&e, "notification_settings")?.ok_or("stored")?;
        let v3 = e.outside(|conn| {
            Ok(rustsale_core::notification::load_notification_settings(
                conn,
            ))
        })?;
        assert_eq!(serde_json::to_string(&v3)?, raw);
        assert_eq!(serde_json::from_str::<Value>(&raw)?, want);
    }
    Ok(())
}

#[test]
fn unreadable_stored_notifications_and_tray_read_as_the_defaults() -> Res<()> {
    let e = env("unreadable")?;
    let notify_default = json!({"ok":{"enabled":true,"sound_enabled":true,"privacy_mode":false,"mute_groups":false}});
    let tray_default = json!({"ok":{"close_to_tray":true,"dnd_enabled":false}});
    for bad in [
        "not json",
        "{\"enabled\":1}",
        "{\"enabled\":false}",
        "[]",
        "null",
        "{\"enabled\":false,\"sound_enabled\":false,\"privacy_mode\":\"x\",\"mute_groups\":true}",
    ] {
        let q = bad.replace('\'', "''");
        e.sql(&format!(
            "INSERT INTO app_metadata (key, value) VALUES ('notification_settings', '{q}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;\
             INSERT INTO app_metadata (key, value) VALUES ('tray_config', '{q}') ON CONFLICT(key) DO UPDATE SET value = excluded.value;"
        ))?;
        assert_eq!(
            e.call(json!({"op":"settings.notifications"}))?,
            notify_default,
            "{bad}"
        );
        assert_eq!(
            e.call(json!({"op":"settings.tray"}))?,
            tray_default,
            "{bad}"
        );
        let (n, t) = e.outside(|c| {
            Ok((
                rustsale_core::notification::load_notification_settings(c),
                rustsale_core::tray::load_tray_config(c),
            ))
        })?;
        assert!(
            n.enabled && n.sound_enabled && !n.privacy_mode && !n.mute_groups,
            "{bad}"
        );
        assert!(t.close_to_tray && !t.dnd_enabled, "{bad}");
    }
    // Unknown members next to the four booleans are fine (v3 `serde` ignores them).
    e.sql(
        "INSERT INTO app_metadata (key, value) VALUES ('notification_settings', '{\"enabled\":false,\"sound_enabled\":false,\"privacy_mode\":true,\"mute_groups\":true,\"x\":1}') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )?;
    assert_eq!(
        e.call(json!({"op":"settings.notifications"}))?,
        json!({"ok":{"enabled":false,"sound_enabled":false,"privacy_mode":true,"mute_groups":true}})
    );
    Ok(())
}

#[test]
fn tray_flags_keep_each_other_like_v3() -> Res<()> {
    let e = env("tray")?;
    let r = e.call(json!({"op":"settings.setCloseToTray","enabled":false}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(
        e.call(json!({"op":"settings.tray"}))?,
        json!({"ok":{"close_to_tray":false,"dnd_enabled":false}})
    );
    let r = e.call(json!({"op":"settings.setDoNotDisturb","enabled":true}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(
        e.call(json!({"op":"settings.tray"}))?,
        json!({"ok":{"close_to_tray":false,"dnd_enabled":true}})
    );
    assert_eq!(
        stored(&e, "tray_config")?.as_deref(),
        Some("{\"close_to_tray\":false,\"dnd_enabled\":true}")
    );
    let r = e.call(json!({"op":"settings.setCloseToTray","enabled":true}))?;
    assert_eq!(r, json!({"ok":true}));
    let t = e.outside(|c| Ok(rustsale_core::tray::load_tray_config(c)))?;
    assert_eq!((t.close_to_tray, t.dnd_enabled), (true, true));
    assert_eq!(
        stored(&e, "tray_config")?.as_deref(),
        Some("{\"close_to_tray\":true,\"dnd_enabled\":true}")
    );
    Ok(())
}

#[test]
fn language_matches_v3() -> Res<()> {
    let e = env("language")?;
    for (given, want) in [
        ("en", "en"),
        (" EN ", "en"),
        ("", "vi"),
        ("Vi", "vi"),
        ("\ten\n", "en"),
    ] {
        let r = e.call(json!({"op":"settings.setLanguage","language":given}))?;
        assert_eq!(r, json!({"ok":{"language":want}}), "{given:?}");
        assert_eq!(
            e.call(json!({"op":"settings.language"}))?,
            json!({"ok":{"language":want}})
        );
        let v3 = e.outside(|c| Ok(rustsale_core::commands::get_language_setting_internal(c)?))?;
        assert_eq!(v3, want);
        assert_eq!(stored(&e, "language")?.as_deref(), Some(want));
    }
    for bad in ["fr", " de ", "english", "e n"] {
        let ours = e.call(json!({"op":"settings.setLanguage","language":bad}))?;
        let v3 = e.outside(|c| {
            Ok(
                rustsale_core::commands::update_language_setting_internal(c, bad)
                    .err()
                    .unwrap_or_default(),
            )
        })?;
        assert!(!v3.is_empty(), "{bad:?}");
        assert_eq!(err_of(&ours), v3, "{bad:?}");
    }
    // The failed saves changed nothing; an unknown stored value reads as the default.
    assert_eq!(stored(&e, "language")?.as_deref(), Some("en"));
    e.sql("UPDATE app_metadata SET value = 'xx' WHERE key = 'language'")?;
    assert_eq!(
        e.call(json!({"op":"settings.language"}))?,
        json!({"ok":{"language":"vi"}})
    );
    let v3 = e.outside(|c| Ok(rustsale_core::commands::get_language_setting_internal(c)?))?;
    assert_eq!(v3, "vi");
    e.sql("UPDATE app_metadata SET value = ' EN ' WHERE key = 'language'")?;
    assert_eq!(
        e.call(json!({"op":"settings.language"}))?,
        json!({"ok":{"language":"en"}})
    );
    Ok(())
}

#[test]
fn wrong_typed_requests_are_rejected_before_any_write() -> Res<()> {
    let e = env("types")?;
    let bad = [
        json!({"op":"settings.updateCurrency","base_currency":"USD","exchange_rate":"1"}),
        json!({"op":"settings.updateCurrency","base_currency":"USD"}),
        json!({"op":"settings.updateCurrency","base_currency":5,"exchange_rate":1}),
        json!({"op":"settings.updateCurrency","exchange_rate":1}),
        json!({"op":"settings.updateNotifications","enabled":true,"sound_enabled":true,"privacy_mode":true}),
        json!({"op":"settings.updateNotifications","enabled":1,"sound_enabled":true,"privacy_mode":true,"mute_groups":true}),
        json!({"op":"settings.updateNotifications","enabled":true,"sound_enabled":"x","privacy_mode":true,"mute_groups":true}),
        json!({"op":"settings.setCloseToTray"}),
        json!({"op":"settings.setCloseToTray","enabled":"yes"}),
        json!({"op":"settings.setDoNotDisturb","enabled":null}),
        json!({"op":"settings.setLanguage","language":5}),
        json!({"op":"settings.setLanguage"}),
    ];
    for req in bad {
        assert_eq!(e.raw(req.clone())?, Call::AppError(-100), "{req}");
    }
    for key in ["notification_settings", "tray_config", "language"] {
        assert_eq!(stored(&e, key)?, None, "{key}");
    }
    assert_eq!(stored(&e, "base_currency")?.as_deref(), Some("VND"));
    assert_eq!(
        stored(&e, "usd_vnd_exchange_rate")?.as_deref(),
        Some("25400")
    );
    Ok(())
}
