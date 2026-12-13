//! RS-V4 #180 (W6-rul): the `facebook.*` operations of the `db` module against a real SQLite file.
//! Every answer must be the one the v3 functions (`rustsale-core` `facebook::commands`,
//! `commands::get_managed_facebook_accounts_internal`, `commands::delete_facebook_account_internal`)
//! build from the same database. The page access token in the seed is a dummy value.

use rustsale_core::commands::{
    delete_facebook_account_internal, get_managed_facebook_accounts_internal,
};
use rustsale_core::facebook::commands::{
    cancel_facebook_scheduled_post_impl, create_comment_automation_impl,
    delete_comment_automation_impl, get_facebook_page_health_impl, list_comment_automations_impl,
    list_comment_logs_impl, list_facebook_scheduled_posts_impl, publish_facebook_post_now_impl,
    schedule_facebook_post_impl, update_comment_automation_impl, CreateCommentAutomationRequest,
    CreateFacebookPostRequest, UpdateCommentAutomationRequest,
};
use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
use std::cell::Cell;
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// `v[key] = val` without indexing (the crate denies `clippy::indexing_slicing`).
fn set(v: &mut Value, key: &str, val: Value) {
    if let Some(o) = v.as_object_mut() {
        o.insert(key.to_string(), val);
    }
}

/// `arr[from..to]` as a JSON array, without slice indexing.
fn cut_of(arr: &[Value], from: usize, to: usize) -> Res<Value> {
    Ok(Value::Array(
        arr.get(from..to).ok_or("slice out of range")?.to_vec(),
    ))
}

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
        Self(std::env::temp_dir().join(format!("rsv4-fb-{tag}-{}.db", std::process::id())))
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

/// A loaded module with one open connection. The test's `rusqlite` is a second SQLite copy in the
/// same process, so the two never have the file open at once: [`Env::sql`] and [`Env::outside`]
/// close the module's connection first and open a new one afterwards (see `db_network.rs`).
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
    fn call(&self, mut req: Value) -> Res<Value> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        match raw_call(&self.lib, false, &req)? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        raw_call(&self.lib, false, &req)
    }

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

    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }

    /// `{"ok": v}` -> `v`.
    fn ok(&self, req: Value) -> Res<Value> {
        let r = self.call(req)?;
        Ok(r.get("ok").ok_or_else(|| format!("no ok: {r}"))?.clone())
    }
}

/// Rows of a one-column JSON query, parsed.
fn rows(c: &rusqlite::Connection, sql: &str) -> Res<Vec<Value>> {
    let mut st = c.prepare(sql)?;
    let texts = st
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    texts.iter().map(|t| Ok(serde_json::from_str(t)?)).collect()
}

/// v3 `Result<_, String>` as a boxed error-free value.
fn s<T>(r: Result<T, String>) -> Result<T, String> {
    r
}

/// camelCase object keys as snake_case (v3 `ManagedFacebookAccount` is camelCase on the wire, the
/// v4 contract is snake_case).
fn snake(v: &Value) -> Value {
    match v {
        Value::Array(a) => Value::Array(a.iter().map(snake).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, x)| {
                    let mut out = String::new();
                    for ch in k.chars() {
                        if ch.is_ascii_uppercase() {
                            out.push('_');
                            out.push(ch.to_ascii_lowercase());
                        } else {
                            out.push(ch);
                        }
                    }
                    (out, snake(x))
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `body` without its `null` members (the app does not send them) and with the operation name.
fn rul_req(op: &str, body: &Value) -> Value {
    let mut o = serde_json::Map::new();
    o.insert("op".into(), json!(op));
    if let Some(m) = body.as_object() {
        for (k, v) in m {
            if !v.is_null() {
                o.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(o)
}

const STATUSES: [&str; 8] = [
    "draft",
    "queued",
    "publishing",
    "scheduled_on_meta",
    "published",
    "failed",
    "delivery_unknown",
    "overdue_prompt",
];

/// Channel accounts: page1 (messenger, id 1), page2 (2), page3 without a name (3), a zalo account
/// with the key of page1 (4) and an email account (5). Tokens: valid with two scopes, expired with
/// malformed scopes, valid with an object, revoked with numbers. Posts of page1 in every status,
/// with media variants, one post of page2; rules and 260 comment logs.
fn seed() -> String {
    let mut sql = String::from(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, avatar_url, enabled, connection_status, last_connected_at, last_error, created_at, updated_at) VALUES
  (1, 'messenger', 'page1', 'Beta shop', 'av1', 1, 'connected', '2026-01-02 03:04:05', NULL, 't', 't'),
  (2, 'messenger', 'page2', 'alpha shop', NULL, 1, 'disconnected', NULL, 'token expired', 't', 't'),
  (3, 'messenger', 'page3', NULL, NULL, 1, 'connected', NULL, NULL, 't', 't'),
  (4, 'zalo', 'page1', 'Zalo shop', NULL, 1, 'connected', NULL, NULL, 't', 't'),
  (5, 'email', 'page9', NULL, NULL, 1, 'connected', NULL, NULL, 't', 't'),
  (6, 'messenger', 'page4', 'Delta', NULL, 1, 'connected', NULL, NULL, 't', 't');
INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, granted_scopes_json, created_at, updated_at) VALUES
  (1, 'page1', 'SECRET-DUMMY-TOKEN-1', 'valid', '[\"pages_show_list\",\"pages_messaging\"]', '2026-01-01 00:00:00', '2026-01-05 10:00:00'),
  (2, 'page2', 'SECRET-DUMMY-TOKEN-2', 'expired', 'not json', '2026-01-01 00:00:00', '2026-01-06 10:00:00'),
  (3, 'page3', 'SECRET-DUMMY-TOKEN-3', 'valid', '{\"a\":1}', '2026-01-01 00:00:00', '2026-01-07 10:00:00'),
  (6, 'page4', 'SECRET-DUMMY-TOKEN-4', 'revoked', '[1,2]', '2026-01-01 00:00:00', '2026-01-08 10:00:00');
",
    );
    for (i, st) in STATUSES.iter().enumerate() {
        let n = i + 1;
        sql.push_str(&format!(
            "INSERT INTO facebook_scheduled_posts (id, draft_group_id, channel_account_id, page_id, post_type, message, idempotency_key, status, created_at, updated_at) VALUES ({n}, 'g{n}', 1, 'page1', 'status', 'm{n}', 'k{n}', '{st}', '2026-02-0{n} 10:00:00', '2026-02-0{n} 10:00:00');\n"
        ));
    }
    sql.push_str(
        "INSERT INTO facebook_scheduled_posts (id, draft_group_id, channel_account_id, page_id, post_type, message, link_url, media_paths_json, scheduling_mode, scheduled_publish_time, remote_post_id, idempotency_key, status, error_code, error_message, created_at, updated_at) VALUES
  (9, 'g9', 1, 'page1', 'multi_photo', 'm9', 'https://x.test/a', '[\"a.jpg\",\"b \\\"q\\\".jpg\"]', 'local_queued', '2026-12-31T10:00:00Z', 'r9', 'k9', 'failed', 'E1', 'boom', '2026-02-09 10:00:00', '2026-02-09 11:00:00'),
  (10, 'g10', 1, 'page1', 'photo', 'm10', NULL, 'oops', 'meta', NULL, NULL, 'k10', 'queued', NULL, NULL, '2026-02-10 10:00:00', '2026-02-10 10:00:00'),
  (11, 'g11', 1, 'page1', 'photo', 'm11', NULL, '[1]', 'meta', NULL, NULL, 'k11', 'queued', NULL, NULL, '2026-02-11 10:00:00', '2026-02-11 10:00:00'),
  (12, 'g12', 2, 'page2', 'status', 'm12', NULL, '[]', 'meta', NULL, NULL, 'k12', 'queued', NULL, NULL, '2026-02-12 10:00:00', '2026-02-12 10:00:00');
INSERT INTO facebook_comment_automations (id, channel_account_id, page_id, rule_name, post_ids_json, keywords_json, match_mode, auto_like, public_reply_template, private_reply_template, is_enabled, created_at, updated_at) VALUES
  (1, 1, 'page1', 'r1', '[\"p1\",\"p2\"]', '[\"kw\",\"x y\"]', 'contains', 1, 'pub', 'priv', 1, 't1', 't1'),
  (2, 1, 'page1', 'r2', 'oops', '[1]', 'exact', 0, NULL, NULL, 0, 't2', 't2'),
  (3, 2, 'page2', 'r3', '[]', '[]', 'all', 1, NULL, NULL, 1, 't3', 't3'),
  (4, 1, 'page1', 'r4', '[]', '[]', 'regex', 1, NULL, NULL, 1, 't4', 't4');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 260)
INSERT INTO facebook_comment_logs (comment_id, page_id, post_id, sender_psid, sender_name, comment_text, automation_id, like_status, skip_reason, created_at, updated_at)
  SELECT 'c' || i, CASE WHEN i % 2 = 0 THEN 'page1' ELSE 'page2' END, 'post' || (i % 3), 's' || i, CASE WHEN i % 7 = 0 THEN NULL ELSE 'name' || i END, 'text ' || i,
         CASE WHEN i % 5 = 0 THEN 1 END, CASE WHEN i % 4 = 0 THEN 'success' ELSE 'none' END, CASE WHEN i % 9 = 0 THEN 'dup' END, '2026-04-01 00:00:00', '2026-04-02 00:00:00' FROM n;",
    );
    sql
}

fn seeded(tag: &str) -> Res<Env> {
    let e = env(tag)?;
    e.sql(&seed())?;
    Ok(e)
}

// ------------------------------------------------------------------------------------------------
// accounts / deleteAccount
// ------------------------------------------------------------------------------------------------

#[test]
fn accounts_match_v3_without_token() -> Res<()> {
    let e = env("accounts")?;
    assert_eq!(e.call(json!({"op":"facebook.accounts"}))?, json!({"ok":[]}));
    e.sql(&seed())?;
    let want = e.outside(|c| {
        let rows = s(get_managed_facebook_accounts_internal(c))?;
        Ok(snake(&serde_json::to_value(rows)?))
    })?;
    assert_eq!(want.as_array().map(Vec::len), Some(4), "{want}");
    let got = e.ok(json!({"op":"facebook.accounts","limit":0}))?;
    assert_eq!(got, want);
    // Order by lower(name): alpha shop, Beta shop, Delta, page3 (no name: the page id).
    let ids: Vec<&str> = got
        .as_array()
        .ok_or("array")?
        .iter()
        .filter_map(|a| a.get("page_id").and_then(Value::as_str))
        .collect();
    assert_eq!(ids, ["page2", "page1", "page4", "page3"]);
    // Malformed scope metadata.
    assert_eq!(
        got.pointer("/0/granted_scopes"),
        Some(&json!(["invalid_scope_metadata"]))
    );
    let raw = e.call(json!({"op":"facebook.accounts"}))?.to_string();
    assert!(!raw.contains("SECRET-DUMMY-TOKEN"), "token leaked: {raw}");
    // Paging.
    let page = e.ok(json!({"op":"facebook.accounts","limit":2,"offset":1}))?;
    assert_eq!(page, cut_of(want.as_array().ok_or("a")?, 1, 3)?);
    Ok(())
}

/// Seed for the delete test: pages `pa` (v3), `pb` (Rul) and `pc` (untouched) with identical data.
fn delete_seed() -> String {
    let mut sql = String::new();
    for (k, page, ch) in [(1000, "pa", 11), (2000, "pb", 12), (3000, "pc", 13)] {
        sql.push_str(&format!(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, last_error, created_at, updated_at) VALUES ({ch}, 'messenger', '{page}', 'N {page}', 1, 'connected', NULL, 't', 't');
INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, granted_scopes_json, created_at, updated_at) VALUES ({ch}, '{page}', 'DUMMY', 'valid', '[]', 't', 't');\n"
        ));
        for (i, st) in STATUSES.iter().enumerate() {
            let id = k + i;
            sql.push_str(&format!(
                "INSERT INTO facebook_scheduled_posts (id, draft_group_id, channel_account_id, page_id, post_type, message, idempotency_key, status, owner_id, claim_deadline, created_at, updated_at) VALUES ({id}, 'g{id}', {ch}, '{page}', 'video', 'm', 'k{id}', '{st}', 'owner', 'deadline', 't', 't');\n"
            ));
        }
        for (i, st) in [
            "init_pending",
            "in_progress",
            "finishing",
            "completed",
            "failed",
        ]
        .iter()
        .enumerate()
        {
            let id = k + i;
            sql.push_str(&format!(
                "INSERT INTO facebook_upload_sessions (post_id, page_id, upload_session_id, file_path, file_hash, file_size_bytes, status, owner_id, lease_deadline, created_at, updated_at) VALUES ({id}, '{page}', 'u{id}', '/x', 'h', 1, '{st}', 'owner', 'lease', 't', 't');\n"
            ));
        }
    }
    sql
}

fn page_state(c: &rusqlite::Connection, page: &str) -> Res<Value> {
    let q = |sql: String| rows(c, &sql);
    Ok(json!({
        "tokens": q(format!("SELECT json_object('s', token_status) FROM facebook_page_tokens WHERE page_id = '{page}'"))?,
        "account": q(format!("SELECT json_object('s', connection_status, 'e', last_error) FROM channel_accounts WHERE provider_account_key = '{page}'"))?,
        "sessions": q(format!("SELECT json_object('s', status, 'o', owner_id, 'l', lease_deadline) FROM facebook_upload_sessions WHERE page_id = '{page}' ORDER BY id"))?,
        "posts": q(format!("SELECT json_object('s', status, 'o', owner_id, 'c', claim_deadline, 'code', error_code, 'msg', error_message) FROM facebook_scheduled_posts WHERE page_id = '{page}' ORDER BY id"))?,
    }))
}

#[test]
fn delete_account_matches_v3() -> Res<()> {
    let e = env("delete")?;
    e.sql(&delete_seed())?;
    let before_c = e.outside(|c| page_state(c, "pc"))?;
    e.outside(|c| Ok(s(delete_facebook_account_internal(c, "pa"))?))?;
    assert_eq!(
        e.call(json!({"op":"facebook.deleteAccount","page_id":"pb"}))?,
        json!({"ok":true})
    );
    let (a, b, c3) = e.outside(|c| {
        Ok((
            page_state(c, "pa")?,
            page_state(c, "pb")?,
            page_state(c, "pc")?,
        ))
    })?;
    assert_eq!(a, b, "same effect as v3");
    assert_eq!(c3, before_c, "another page is untouched");
    assert_eq!(a.pointer("/tokens"), Some(&json!([])));
    assert_eq!(
        a.pointer("/account/0"),
        Some(&json!({"s":"disconnected","e":"Page disconnected by user"}))
    );
    let msgs: Vec<&str> = a
        .get("posts")
        .and_then(Value::as_array)
        .ok_or("posts")?
        .iter()
        .filter_map(|p| p.get("msg").and_then(Value::as_str))
        .collect();
    assert!(msgs.contains(&"Page disconnected by user; remote schedule retained on Meta"));
    assert!(msgs.contains(&"Page disconnected by user before delivery confirmation"));
    // A page with no rows is not an error (v3).
    assert_eq!(
        e.call(json!({"op":"facebook.deleteAccount","page_id":"nope"}))?,
        json!({"ok":true})
    );
    Ok(())
}

// ------------------------------------------------------------------------------------------------
// scheduled posts
// ------------------------------------------------------------------------------------------------

/// The columns of post `id` that must agree with v3; UUIDs are masked (their shape is checked).
fn post_row(c: &rusqlite::Connection, id: i64) -> Res<Value> {
    let uuid = "'????????-????-4???-[89ab]???-????????????'";
    let r = rows(
        c,
        &format!(
            "SELECT json_object('chan', channel_account_id, 'page', page_id, 'type', post_type, 'msg', message, 'link', link_url, 'media', media_paths_json, 'mode', scheduling_mode, 'when', scheduled_publish_time, 'status', status, 'dg', CASE WHEN draft_group_id GLOB {uuid} THEN 'uuid' ELSE draft_group_id END, 'idem', CASE WHEN idempotency_key GLOB {uuid} THEN 'uuid' ELSE 'BAD' END) FROM facebook_scheduled_posts WHERE id = {id}"
        ),
    )?;
    Ok(r.into_iter().next().unwrap_or(Value::Null))
}

fn ts(c: &rusqlite::Connection, modifier: &str) -> Res<String> {
    Ok(c.query_row(
        &format!("SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '{modifier}')"),
        [],
        |r| r.get(0),
    )?)
}

#[test]
fn schedule_post_matches_v3() -> Res<()> {
    let e = seeded("schedule")?;
    let (t5m, t2h, t20d, t40d, past, off) = e.outside(|c| {
        Ok((
            ts(c, "+5 minutes")?,
            ts(c, "+2 hours")?,
            ts(c, "+20 days")?,
            ts(c, "+40 days")?,
            ts(c, "-1 hour")?,
            c.query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%S', 'now', '+9 hours') || '+07:00'",
                [],
                |r| r.get::<_, String>(0),
            )?,
        ))
    })?;
    let base = |when: Option<&str>| json!({"channel_account_id":1,"page_id":"page1","post_type":"status","message":"hello","scheduled_publish_time":when});
    let mut cases: Vec<(&str, Value)> = vec![
        ("no time: draft", base(None)),
        ("5 minutes: local queue", base(Some(&t5m))),
        ("2 hours: meta", base(Some(&t2h))),
        ("20 days: meta", base(Some(&t20d))),
        ("40 days: local queue", base(Some(&t40d))),
        ("past: overdue", base(Some(&past))),
        ("offset form", base(Some(&off))),
        (
            "draft group, link, media",
            json!({"draft_group_id":"dg-1","channel_account_id":1,"page_id":"page1","post_type":"multi_photo","message":"m \"q\" ñ","link_url":"https://x.test/?a=1&b=2","media_paths":["/a/b.jpg","c \"d\".png"]}),
        ),
        (
            "empty media",
            json!({"channel_account_id":1,"page_id":"page1","post_type":"photo","message":"m","media_paths":[]}),
        ),
        (
            "requested account of another channel falls back",
            json!({"channel_account_id":4,"page_id":"page1","post_type":"status","message":"m"}),
        ),
        (
            "unknown requested account falls back",
            json!({"channel_account_id":99,"page_id":"page2","post_type":"status","message":"m"}),
        ),
        (
            "zero requested account",
            json!({"channel_account_id":0,"page_id":"page2","post_type":"status","message":"m"}),
        ),
    ];
    // Errors: the page has no channel account; a bad time (checked before the account); a time
    // v3 refuses.
    cases.push((
        "no account",
        json!({"channel_account_id":1,"page_id":"ghost","post_type":"status","message":"m"}),
    ));
    cases.push((
        "email account is not a Facebook page",
        json!({"channel_account_id":5,"page_id":"page9","post_type":"status","message":"m"}),
    ));
    cases.push((
        "bad time before account",
        json!({"channel_account_id":1,"page_id":"ghost","post_type":"status","message":"m","scheduled_publish_time":"tomorrow"}),
    ));
    cases.push((
        "bad month",
        json!({"channel_account_id":1,"page_id":"page1","post_type":"status","message":"m","scheduled_publish_time":"2026-13-45T00:00:00Z"}),
    ));
    for (name, body) in cases {
        let want = e.outside(|c| {
            let req: CreateFacebookPostRequest = serde_json::from_value(body.clone())?;
            Ok(s(schedule_facebook_post_impl(c, req)))
        })?;
        let got = e.call(rul_req("facebook.schedulePost", &body))?;
        match want {
            Err(msg) => assert_eq!(got, json!({"err": msg}), "{name}"),
            Ok(want_id) => {
                let got_id = got
                    .get("ok")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| format!("{name}: {got}"))?;
                assert!(got_id > want_id, "{name}: ids grow");
                let (w, g) = e.outside(|c| Ok((post_row(c, want_id)?, post_row(c, got_id)?)))?;
                assert_ne!(w, Value::Null, "{name}");
                assert_eq!(g, w, "{name}");
            }
        }
    }
    // Two posts never share a draft group or an idempotency key unless asked.
    let keys = e.outside(|c| {
        rows(
            c,
            "SELECT json_object('d', count(DISTINCT draft_group_id), 'i', count(DISTINCT idempotency_key), 'n', count(*)) FROM facebook_scheduled_posts WHERE id > 12 AND draft_group_id <> 'dg-1'",
        )
    })?;
    let one = keys.first().ok_or("row")?;
    assert_eq!(one.get("i"), one.get("n"), "{one}");
    assert_eq!(one.get("d"), one.get("n"), "{one}");
    Ok(())
}

#[test]
fn schedule_post_failures_write_nothing() -> Res<()> {
    let e = seeded("schedfail")?;
    let count = |e: &Env| -> Res<Value> {
        e.outside(|c| {
            Ok(
                c.query_row("SELECT count(*) FROM facebook_scheduled_posts", [], |r| {
                    r.get::<_, i64>(0)
                })?
                .into(),
            )
        })
    };
    let before = count(&e)?;
    for body in [
        json!({"channel_account_id":1,"page_id":"ghost","post_type":"status","message":"m"}),
        json!({"channel_account_id":1,"page_id":"page1","post_type":"status","message":"m","scheduled_publish_time":"nope"}),
    ] {
        let r = e.call(rul_req("facebook.schedulePost", &body))?;
        assert!(r.get("err").is_some(), "{r}");
    }
    // A database CHECK failure (v3 refuses it too) leaves the connection usable.
    let bad_type =
        json!({"channel_account_id":1,"page_id":"page1","post_type":"carousel","message":"m"});
    let want = e.outside(|c| {
        let req: CreateFacebookPostRequest = serde_json::from_value(bad_type.clone())?;
        Ok(s(schedule_facebook_post_impl(c, req)))
    })?;
    assert!(want.is_err(), "v3 refuses an unknown post type");
    let r = e.call(rul_req("facebook.schedulePost", &bad_type))?;
    assert!(r.get("err").is_some(), "{r}");
    assert_eq!(count(&e)?, before);
    assert!(e
        .call(json!({"op":"facebook.scheduledPosts"}))?
        .get("ok")
        .is_some());
    Ok(())
}

#[test]
fn publish_now_and_cancel_match_v3() -> Res<()> {
    let e = env("lifecycle")?;
    let mut sql = String::from(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, created_at, updated_at) VALUES (1, 'messenger', 'page1', 't', 't');\n",
    );
    for (i, st) in STATUSES.iter().enumerate() {
        for (who, base) in [("v3", 100), ("rul", 200)] {
            let id = base + i;
            sql.push_str(&format!(
                "INSERT INTO facebook_scheduled_posts (id, draft_group_id, channel_account_id, page_id, post_type, message, scheduling_mode, scheduled_publish_time, idempotency_key, status, owner_id, claim_deadline, next_retry_at, created_at, updated_at) VALUES ({id}, 'g', 1, 'page1', 'status', '{who}', 'local_queued', '2026-12-31T10:00:00Z', 'k{id}', '{st}', 'o', 'd', 'r', 't', 't');\n"
            ));
        }
    }
    e.sql(&sql)?;
    let state = |c: &rusqlite::Connection, id: usize| -> Res<Value> {
        let r = rows(
            c,
            &format!("SELECT json_object('s', status, 'w', scheduled_publish_time, 'm', scheduling_mode, 'o', owner_id, 'c', claim_deadline, 'n', next_retry_at, 'attempt', publish_attempted_at IS NOT NULL) FROM facebook_scheduled_posts WHERE id = {id}"),
        )?;
        Ok(r.into_iter().next().unwrap_or(Value::Null))
    };
    for (i, st) in STATUSES.iter().enumerate() {
        let want = e.outside(|c| Ok(s(publish_facebook_post_now_impl(c, (100 + i) as i64))?))?;
        let got = e.ok(json!({"op":"facebook.publishPostNow","id":200 + i}))?;
        assert_eq!(got, json!(want), "publish {st}");
        let (a, b) = e.outside(|c| Ok((state(c, 100 + i)?, state(c, 200 + i)?)))?;
        assert_eq!(a, b, "publish {st}");
    }
    assert_eq!(
        e.ok(json!({"op":"facebook.publishPostNow","id":9999}))?,
        json!(false)
    );
    // A negative id is a well-formed integer (v3 parity): it matches no row, so the answer is `false`.
    assert_eq!(
        e.ok(json!({"op":"facebook.publishPostNow","id":-1}))?,
        json!(false)
    );
    for (i, st) in STATUSES.iter().enumerate() {
        let want =
            e.outside(|c| Ok(s(cancel_facebook_scheduled_post_impl(c, (100 + i) as i64))?))?;
        let got = e.ok(json!({"op":"facebook.cancelScheduledPost","id":200 + i}))?;
        assert_eq!(got, json!(want), "cancel {st}");
        let (a, b) = e.outside(|c| Ok((state(c, 100 + i)?, state(c, 200 + i)?)))?;
        assert_eq!(a, b, "cancel {st}");
    }
    assert_eq!(
        e.ok(json!({"op":"facebook.cancelScheduledPost","id":9999}))?,
        json!(false)
    );
    Ok(())
}

fn v3_posts(e: &Env, page: Option<&str>) -> Res<Value> {
    e.outside(|c| {
        let rows = s(list_facebook_scheduled_posts_impl(
            c,
            page.map(str::to_string),
        ))?;
        Ok(serde_json::to_value(rows)?)
    })
}

#[test]
fn scheduled_posts_match_v3() -> Res<()> {
    let e = env("posts")?;
    assert_eq!(
        e.call(json!({"op":"facebook.scheduledPosts"}))?,
        json!({"ok":[]})
    );
    e.sql(&seed())?;
    for page in [None, Some("page1"), Some("page2"), Some("ghost")] {
        let want = v3_posts(&e, page)?;
        let req = match page {
            Some(p) => json!({"op":"facebook.scheduledPosts","page_id":p}),
            None => json!({"op":"facebook.scheduledPosts"}),
        };
        assert_eq!(e.ok(req)?, want, "page {page:?}");
    }
    let all = e.ok(json!({"op":"facebook.scheduledPosts"}))?;
    let arr = all.as_array().ok_or("array")?;
    assert_eq!(arr.len(), 12);
    assert_eq!(
        arr.first().and_then(|p| p.get("id")),
        Some(&json!(12)),
        "newest first"
    );
    // Malformed or non-string media is an empty list; real media is kept.
    let by = |id: i64| arr.iter().find(|p| p.get("id") == Some(&json!(id)));
    assert_eq!(
        by(9).and_then(|p| p.get("media_paths")),
        Some(&json!(["a.jpg", "b \"q\".jpg"]))
    );
    assert_eq!(by(10).and_then(|p| p.get("media_paths")), Some(&json!([])));
    assert_eq!(by(11).and_then(|p| p.get("media_paths")), Some(&json!([])));
    // An empty page filter means every page; a page is cut from the list.
    assert_eq!(
        e.ok(json!({"op":"facebook.scheduledPosts","page_id":""}))?,
        all
    );
    let cut = e.ok(json!({"op":"facebook.scheduledPosts","limit":3,"offset":2}))?;
    assert_eq!(cut, cut_of(arr, 2, 5)?);
    Ok(())
}

#[test]
fn scheduled_posts_keep_the_v3_cap_of_100() -> Res<()> {
    let e = seeded("postscap")?;
    e.sql(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
INSERT INTO facebook_scheduled_posts (draft_group_id, channel_account_id, page_id, post_type, message, idempotency_key, created_at, updated_at)
  SELECT 'g', 1, 'pg9', 'status', 'm' || i, 'kk' || i, datetime('2026-03-01', '+' || i || ' seconds'), 't' FROM n;",
    )?;
    let want = v3_posts(&e, Some("pg9"))?;
    assert_eq!(want.as_array().map(Vec::len), Some(100));
    let got = e.ok(json!({"op":"facebook.scheduledPosts","page_id":"pg9"}))?;
    assert_eq!(got, want);
    // Pages never reach past the 100 newest rows.
    let tail =
        e.ok(json!({"op":"facebook.scheduledPosts","page_id":"pg9","limit":50,"offset":80}))?;
    assert_eq!(tail.as_array().map(Vec::len), Some(20));
    assert_eq!(
        v3_posts(&e, None)?,
        e.ok(json!({"op":"facebook.scheduledPosts"}))?
    );
    Ok(())
}

// ------------------------------------------------------------------------------------------------
// comment automations, logs, health
// ------------------------------------------------------------------------------------------------

fn v3_automations(e: &Env, page: Option<&str>) -> Res<Value> {
    e.outside(|c| {
        let rows = s(list_comment_automations_impl(c, page.map(str::to_string)))?;
        Ok(serde_json::to_value(rows)?)
    })
}

#[test]
fn comment_automations_match_v3() -> Res<()> {
    let e = env("autolist")?;
    assert_eq!(
        e.call(json!({"op":"facebook.commentAutomations"}))?,
        json!({"ok":[]})
    );
    e.sql(&seed())?;
    for page in [None, Some("page1"), Some("page2"), Some("ghost")] {
        let want = v3_automations(&e, page)?;
        let req = match page {
            Some(p) => json!({"op":"facebook.commentAutomations","page_id":p}),
            None => json!({"op":"facebook.commentAutomations"}),
        };
        assert_eq!(e.ok(req)?, want, "page {page:?}");
    }
    let all = e.ok(json!({"op":"facebook.commentAutomations"}))?;
    let arr = all.as_array().ok_or("array")?;
    assert_eq!(
        arr.first().and_then(|a| a.get("id")),
        Some(&json!(4)),
        "newest id first"
    );
    let r2 = arr
        .iter()
        .find(|a| a.get("id") == Some(&json!(2)))
        .ok_or("r2")?;
    assert_eq!(r2.get("post_ids"), Some(&json!([])));
    assert_eq!(r2.get("keywords"), Some(&json!([])));
    assert_eq!(r2.get("auto_like"), Some(&json!(false)));
    assert_eq!(r2.get("is_enabled"), Some(&json!(false)));
    let cut = e.ok(json!({"op":"facebook.commentAutomations","limit":2,"offset":1}))?;
    assert_eq!(cut, cut_of(arr, 1, 3)?);
    Ok(())
}

fn automation_row(c: &rusqlite::Connection, id: i64) -> Res<Value> {
    let r = rows(
        c,
        &format!("SELECT json_object('chan', channel_account_id, 'page', page_id, 'rule', rule_name, 'posts', post_ids_json, 'words', keywords_json, 'mode', match_mode, 'like', auto_like, 'pub', public_reply_template, 'priv', private_reply_template, 'on', is_enabled) FROM facebook_comment_automations WHERE id = {id}"),
    )?;
    Ok(r.into_iter().next().unwrap_or(Value::Null))
}

#[test]
fn create_update_delete_automation_match_v3() -> Res<()> {
    let e = seeded("autowrite")?;
    let cases = [
        json!({"channel_account_id":1,"page_id":"page1","rule_name":"minimal"}),
        json!({"channel_account_id":1,"page_id":"page1","rule_name":"full \"q\" ñ","post_ids":["p1","p\"2"],"keywords":["a b","c\\d"],"match_mode":"exact","auto_like":false,"public_reply_template":"hi {name}","private_reply_template":"dm","is_enabled":false}),
        json!({"channel_account_id":99,"page_id":"page2","rule_name":"falls back","keywords":[]}),
        json!({"channel_account_id":1,"page_id":"ghost","rule_name":"no account"}),
        json!({"channel_account_id":1,"page_id":"page1","rule_name":"bad mode","match_mode":"fuzzy"}),
    ];
    for body in cases {
        let want = e.outside(|c| {
            let req: CreateCommentAutomationRequest = serde_json::from_value(body.clone())?;
            Ok(s(create_comment_automation_impl(c, req)))
        })?;
        let got = e.call(rul_req("facebook.createCommentAutomation", &body))?;
        match want {
            Err(_) if body.get("match_mode") == Some(&json!("fuzzy")) => {
                assert!(got.get("err").is_some(), "database CHECK: {got}");
            }
            Err(msg) => assert_eq!(got, json!({"err": msg}), "{body}"),
            Ok(want_id) => {
                let got_id = got
                    .get("ok")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| format!("{body}: {got}"))?;
                let (w, g) =
                    e.outside(|c| Ok((automation_row(c, want_id)?, automation_row(c, got_id)?)))?;
                assert_ne!(w, Value::Null);
                assert_eq!(g, w, "{body}");
            }
        }
    }
    // Updates: full, defaults, a missing id (false, not an error).
    for patch in [
        json!({"rule_name":"renamed","post_ids":["x"],"keywords":["k1","k2"],"match_mode":"regex","auto_like":false,"public_reply_template":"p","private_reply_template":"q","is_enabled":false}),
        json!({"rule_name":"defaults"}),
    ] {
        let ids = e.outside(|c| {
            let mk = |c: &rusqlite::Connection| -> Res<i64> {
                let req: CreateCommentAutomationRequest = serde_json::from_value(
                    json!({"channel_account_id":2,"page_id":"page2","rule_name":"to update","keywords":["z"],"public_reply_template":"old"}),
                )?;
                Ok(s(create_comment_automation_impl(c, req))?)
            };
            Ok((mk(c)?, mk(c)?))
        })?;
        let mut v3 = patch.clone();
        set(&mut v3, "id", json!(ids.0));
        let want = e.outside(|c| {
            let req: UpdateCommentAutomationRequest = serde_json::from_value(v3.clone())?;
            Ok(s(update_comment_automation_impl(c, req))?)
        })?;
        let mut rul = patch.clone();
        set(&mut rul, "id", json!(ids.1));
        let got = e.ok(rul_req("facebook.updateCommentAutomation", &rul))?;
        assert_eq!(got, json!(want), "{patch}");
        let (a, b) = e.outside(|c| Ok((automation_row(c, ids.0)?, automation_row(c, ids.1)?)))?;
        assert_eq!(a, b, "{patch}");
        // The page and the channel account are not touched by an update.
        assert_eq!(b.get("page"), Some(&json!("page2")));
        assert_eq!(b.get("chan"), Some(&json!(2)));
    }
    let missing =
        e.ok(json!({"op":"facebook.updateCommentAutomation","id":9999,"rule_name":"x"}))?;
    assert_eq!(missing, json!(false));
    // Deletes.
    let (a, b) = e.outside(|c| {
        let mk = |c: &rusqlite::Connection| -> Res<i64> {
            let req: CreateCommentAutomationRequest = serde_json::from_value(
                json!({"channel_account_id":1,"page_id":"page1","rule_name":"del"}),
            )?;
            Ok(s(create_comment_automation_impl(c, req))?)
        };
        Ok((mk(c)?, mk(c)?))
    })?;
    let want = e.outside(|c| Ok(s(delete_comment_automation_impl(c, a))?))?;
    assert!(want);
    assert_eq!(
        e.ok(json!({"op":"facebook.deleteCommentAutomation","id":b}))?,
        json!(true)
    );
    assert_eq!(
        e.ok(json!({"op":"facebook.deleteCommentAutomation","id":b}))?,
        json!(false)
    );
    let gone = e.outside(|c| Ok((automation_row(c, a)?, automation_row(c, b)?)))?;
    assert_eq!(gone, (Value::Null, Value::Null));
    // After all of that the Rul list still equals the v3 list.
    assert_eq!(
        e.ok(json!({"op":"facebook.commentAutomations"}))?,
        v3_automations(&e, None)?
    );
    Ok(())
}

#[test]
fn comment_logs_match_v3() -> Res<()> {
    let e = env("logs")?;
    assert_eq!(
        e.call(json!({"op":"facebook.commentLogs"}))?,
        json!({"ok":[]})
    );
    e.sql(&seed())?;
    for page in [None, Some("page1"), Some("page2"), Some("ghost")] {
        for limit in [
            None,
            Some(0_i64),
            Some(1),
            Some(7),
            Some(50),
            Some(200),
            Some(500),
        ] {
            let want = e.outside(|c| {
                let rows = s(list_comment_logs_impl(c, page.map(str::to_string), limit))?;
                Ok(serde_json::to_value(rows)?)
            })?;
            let mut req = json!({"op":"facebook.commentLogs"});
            if let Some(p) = page {
                set(&mut req, "page_id", json!(p));
            }
            if let Some(l) = limit {
                set(&mut req, "limit", json!(l));
            }
            assert_eq!(e.ok(req)?, want, "page {page:?} limit {limit:?}");
        }
    }
    let default = e.ok(json!({"op":"facebook.commentLogs"}))?;
    assert_eq!(default.as_array().map(Vec::len), Some(50));
    assert_eq!(default.pointer("/0/id"), Some(&json!(260)), "newest first");
    assert_eq!(
        e.ok(json!({"op":"facebook.commentLogs","limit":999}))?
            .as_array()
            .map(Vec::len),
        Some(200)
    );
    // Paging within the clamp.
    let cut = e.ok(json!({"op":"facebook.commentLogs","limit":5,"offset":3}))?;
    assert_eq!(cut, cut_of(default.as_array().ok_or("a")?, 3, 8)?);
    assert_eq!(
        e.ok(json!({"op":"facebook.commentLogs","page_id":""}))?,
        default
    );
    Ok(())
}

#[test]
fn page_health_matches_v3() -> Res<()> {
    let e = seeded("health")?;
    for page in ["page1", "page2", "page3", "page4", "ghost"] {
        let want = e.outside(|c| Ok(s(get_facebook_page_health_impl(c, page))))?;
        let got = e.call(json!({"op":"facebook.pageHealth","page_id":page}))?;
        match want {
            Ok(h) => assert_eq!(got, json!({"ok": serde_json::to_value(h)?}), "{page}"),
            Err(msg) => assert_eq!(got, json!({"err": msg}), "{page}"),
        }
    }
    let h = e.ok(json!({"op":"facebook.pageHealth","page_id":"page1"}))?;
    assert_eq!(h.get("active_scheduled_count"), Some(&json!(5)), "{h}");
    assert_eq!(h.get("active_automations_count"), Some(&json!(2)), "{h}");
    assert_eq!(
        h.get("granted_scopes"),
        Some(&json!(["pages_show_list", "pages_messaging"]))
    );
    assert_eq!(
        e.call(json!({"op":"facebook.pageHealth","page_id":"ghost"}))?,
        json!({"err":"Page token not found: Query returned no rows"})
    );
    assert!(!h.to_string().contains("SECRET-DUMMY-TOKEN"));
    Ok(())
}

// ------------------------------------------------------------------------------------------------
// bad requests, worker image
// ------------------------------------------------------------------------------------------------

#[test]
fn bad_requests_are_100_and_change_nothing() -> Res<()> {
    let e = seeded("badreq")?;
    let before = (
        e.ok(json!({"op":"facebook.scheduledPosts"}))?,
        e.ok(json!({"op":"facebook.commentAutomations"}))?,
    );
    let ok_post =
        json!({"channel_account_id":1,"page_id":"page1","post_type":"status","message":"m"});
    let ok_rule = json!({"channel_account_id":1,"page_id":"page1","rule_name":"r"});
    let with = |base: &Value, k: &str, v: Value| {
        let mut b = base.clone();
        set(&mut b, k, v);
        b
    };
    let without = |base: &Value, k: &str| {
        let mut b = base.clone();
        if let Some(o) = b.as_object_mut() {
            o.remove(k);
        }
        b
    };
    let mut bad: Vec<(&str, Value)> = vec![
        ("facebook.accounts", json!({"limit":-1})),
        ("facebook.accounts", json!({"limit":"1"})),
        ("facebook.deleteAccount", json!({})),
        ("facebook.deleteAccount", json!({"page_id":7})),
        ("facebook.publishPostNow", json!({})),
        ("facebook.publishPostNow", json!({"id":"1"})),
        ("facebook.cancelScheduledPost", json!({"id":1.5})),
        ("facebook.scheduledPosts", json!({"limit":-1})),
        ("facebook.scheduledPosts", json!({"page_id":5})),
        ("facebook.commentAutomations", json!({"offset":-2})),
        ("facebook.commentLogs", json!({"limit":-3})),
        ("facebook.commentLogs", json!({"page_id":false})),
        ("facebook.pageHealth", json!({})),
        ("facebook.deleteCommentAutomation", json!({})),
        ("facebook.updateCommentAutomation", json!({"id":1})),
        (
            "facebook.updateCommentAutomation",
            json!({"id":1,"rule_name":"r","keywords":"a"}),
        ),
    ];
    for k in ["channel_account_id", "page_id", "post_type", "message"] {
        bad.push(("facebook.schedulePost", without(&ok_post, k)));
    }
    for (k, v) in [
        ("media_paths", json!("a.jpg")),
        ("media_paths", json!([1])),
        ("media_paths", json!([["a"]])),
        ("media_paths", json!([null])),
        ("scheduled_publish_time", json!(5)),
        ("link_url", json!(false)),
        ("draft_group_id", json!(1)),
    ] {
        bad.push(("facebook.schedulePost", with(&ok_post, k, v)));
    }
    for k in ["channel_account_id", "page_id", "rule_name"] {
        bad.push(("facebook.createCommentAutomation", without(&ok_rule, k)));
    }
    for (k, v) in [
        ("post_ids", json!("p")),
        ("post_ids", json!([1])),
        ("keywords", json!({"a":1})),
        ("keywords", json!([true])),
        ("auto_like", json!("yes")),
        ("is_enabled", json!(1)),
        ("match_mode", json!(3)),
        ("public_reply_template", json!([])),
    ] {
        bad.push(("facebook.createCommentAutomation", with(&ok_rule, k, v)));
    }
    for (op, body) in bad {
        let req = rul_req(op, &body);
        assert_eq!(e.raw(req.clone())?, Call::AppError(-100), "{req}");
    }
    // Non-positive handle: still a bad request, not a crash. `e.lib` is `db::module()`,
    // where the handle table is off and `h > 0` is a raw `sqlite3*`, so only `h <= 0`
    // is safe to send here.
    let r = raw_call(&e.lib, false, &json!({"op":"facebook.accounts","h":0}))?;
    assert_eq!(r, Call::AppError(-100), "{r:?}");
    let after = (
        e.ok(json!({"op":"facebook.scheduledPosts"}))?,
        e.ok(json!({"op":"facebook.commentAutomations"}))?,
    );
    assert_eq!(after, before);
    Ok(())
}

/// The worker image carries the twelve operations (regenerated by the `rls-regen` workflow).
#[test]
fn worker_image_contains_facebook_ops() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for sym in [
        "op_facebook_accounts(",
        "op_facebook_deleteAccount(",
        "op_facebook_schedulePost(",
        "op_facebook_publishPostNow(",
        "op_facebook_scheduledPosts(",
        "op_facebook_cancelScheduledPost(",
        "op_facebook_createCommentAutomation(",
        "op_facebook_commentAutomations(",
        "op_facebook_updateCommentAutomation(",
        "op_facebook_deleteCommentAutomation(",
        "op_facebook_commentLogs(",
        "op_facebook_pageHealth(",
    ] {
        assert!(text.contains(sym), "worker image lacks {sym}");
    }
    Ok(())
}
