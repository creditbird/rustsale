//! RS-V4 #174 (W3-rul), slice 2: `conversationNetwork.groupMembers`, `conversationNetwork.whatsappAccounts`
//! and `zalo.accounts` of the `db` module against a real SQLite file. The answers must be the ones the v3
//! functions (`fetch_group_members_impl`, `WhatsAppSupervisor::get_connected_accounts`,
//! `get_managed_zalo_accounts_internal`) build from the same database.

use rustsale_core::commands::{fetch_group_members_impl, get_managed_zalo_accounts_internal};
use rustsale_core::conversation::events::ConversationEventPublisher;
use rustsale_core::conversation::whatsapp::supervisor::WhatsAppSupervisor;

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
        Self(std::env::temp_dir().join(format!("rsv4-network-{tag}-{}.db", std::process::id())))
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
/// unlinked WAL (sqlite.org/howtocorrupt.html §2.2.1; the `STALE-DIAG` line of `db_crm`). So the
/// two never have the file open at once: [`Env::sql`] and [`Env::text`] close the module's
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

    /// Runs SQL on a second connection (rows no operation writes yet).
    fn sql(&self, script: &str) -> Res<()> {
        self.outside(|c| Ok(c.execute_batch(script)?))
    }
}

/// A zalo group (20) with every kind of evidence, a WhatsApp group (21), a group with no evidence (22) and a
/// conversation on an account of another channel (23). UIDs: padded, `0` / `null` / `-1` / `undefined` in several
/// cases, one UID with three identities of different namespaces, a blank name, a mention with no identity, a removed
/// reaction, a quote owner, a participant who left, a lead with two categories.
const SEED: &str = "INSERT INTO leads (id, name, company, status, last_activity, owner, email, phone) VALUES
  (1, 'Chị Lan', '', 'new', 't', '', '', ''), (2, 'Anh Bình', '', 'new', 't', '', '', '');
INSERT INTO categories (id, name) VALUES (1, 'VIP'), (2, 'Sỉ'), (3, 'Lẻ');
INSERT INTO lead_categories (lead_id, category_id) VALUES (1, 3), (1, 1), (2, 2);
INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
  (1, 'zalo', 'z1', 'Zalo shop', 1, 'connected', 't', 't'),
  (2, 'whatsapp', 'w1', 'WA hỗ trợ', 1, 'connected', 't', 't'),
  (3, 'email', 'e1', NULL, 1, 'connected', 't', 't');
INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES
  (1, 1, 'zalo', 1, 'zalo_uid', 'u1', 'Lan', 'av1', 't', 't'),
  (2, NULL, 'zalo', 1, 'user', 'u1', 'Lan (user)', 'av1b', 't', 't'),
  (3, NULL, 'zalo', 1, 'other', 'u1', NULL, NULL, 't', 't'),
  (4, 2, 'zalo', 1, 'zalo_uid', 'u2', '  ', NULL, 't', 't'),
  (5, NULL, 'zalo', 1, 'zalo_uid', 'u3', 'Ánh', NULL, 't', 't'),
  (6, NULL, 'zalo', 1, 'zalo_uid', 'u4', 'bob', NULL, 't', 't'),
  (7, NULL, 'zalo', 1, 'zalo_uid', 'u5', 'Zed', NULL, 't', 't'),
  (8, NULL, 'zalo', 1, 'zalo_uid', 'u6', NULL, NULL, 't', 't'),
  (9, NULL, 'zalo', 1, 'zalo_uid', 'u7', 'Đức', NULL, 't', 't'),
  (10, NULL, 'zalo', 1, 'zalo_uid', 'u8', 'Mai', NULL, 't', 't'),
  (11, NULL, 'zalo', 1, 'zalo_uid', '0', 'Zero', NULL, 't', 't'),
  (12, NULL, 'zalo', 1, 'zalo_uid', 'NULL', 'Null', NULL, 't', 't'),
  (13, NULL, 'zalo', 1, 'zalo_uid', ' u9 ', 'Padded', NULL, 't', 't'),
  (14, NULL, 'zalo', 1, 'zalo_uid', 'Undefined', 'Undef', NULL, 't', 't'),
  (15, NULL, 'zalo', 1, 'zalo_uid', '-1', 'Minus', NULL, 't', 't'),
  (16, NULL, 'zalo', 1, 'zalo_uid', 'u10', 'Quote', NULL, 't', 't'),
  (17, NULL, 'whatsapp', 2, 'phone', 'p1', NULL, NULL, 't', 't'),
  (18, NULL, 'whatsapp', 2, 'phone', 'p2', 'Chị Mai', NULL, 't', 't'),
  (19, NULL, 'zalo', 1, 'zalo_uid', 'p1', 'Wrong channel', NULL, 't', 't');
INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES
  (20, 1, 'g20', 'group', 'Nhóm VIP', 't', 't', 't'),
  (21, 2, 'g21', 'group', 'WA', 't', 't', 't'),
  (22, 1, 'g22', 'group', 'Trống', 't', 't', 't'),
  (23, 3, 'g23', 'group', 'Mail', 't', 't', 't');
INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, left_at) VALUES
  (20, 1, 'member', NULL), (20, 5, 'admin', NULL), (20, 6, 'deputy', NULL), (20, 7, 'member', '2026-01-01'),
  (20, 2, 'admin', '2026-01-01'), (20, 4, 'member', NULL), (20, 11, 'member', NULL), (20, 13, 'member', NULL),
  (21, 17, 'admin', NULL), (21, 18, 'member', NULL), (21, 19, 'member', NULL),
  (23, 1, 'member', NULL);
INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, status, reply_sender_identity_id) VALUES
  (1, 20, 8, 'inbound', 'text', 'a', 't1', 'received', NULL),
  (2, 20, NULL, 'outbound', 'text', 'b', 't2', 'sent', 16),
  (3, 20, 12, 'inbound', 'text', 'c', 't3', 'received', NULL),
  (4, 20, 14, 'inbound', 'text', 'd', 't4', 'received', NULL),
  (5, 20, 15, 'inbound', 'text', 'e', 't5', 'received', NULL),
  (6, 21, 17, 'inbound', 'text', 'f', 't6', 'received', NULL);
INSERT INTO message_mentions (message_id, identity_id, external_id, display_text, start_utf16, length_utf16, created_at) VALUES
  (1, 9, NULL, '@Đức', 0, 4, 't'), (1, NULL, 'u8', '@Mai', 5, 4, 't'), (1, NULL, '  ', '@blank', 10, 6, 't'), (3, NULL, 'u77', '@nobody', 0, 7, 't');
INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) VALUES
  (1, 'u3', 'like', 1, 't', NULL), (1, 'u5', 'like', 1, 't', '2026-01-01'), (6, 'p2', 'like', 1, 't', NULL);
INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, avatar, auth_status, auth_checked_at, auth_error, zalo_uid, channel_account_id) VALUES
  ('imei-a', 'ua', '[]', 'vi', 'Zed shop', 'av', 'valid', '2026-01-01', NULL, 'zuid-1', 1),
  ('imei-b', 'ua', '[]', 'vi', NULL, NULL, 'expired', NULL, 'bad cookie', ' ', NULL),
  ('imei-c', 'ua', '[]', 'vi', 'Anna', NULL, 'unknown', NULL, NULL, 'zuid-1', NULL);
INSERT INTO whatsapp_sessions (channel_account_id, account_key, phone_number, session_db_filename, created_at, updated_at) VALUES
  (2, 'w1', '84900000001', 'w1.db', 't', 't');";

/// v3 members of conversation `id` as JSON.
fn v3_members(e: &Env, id: i64) -> Res<Value> {
    e.outside(|c| {
        let members = fetch_group_members_impl(c, id)
            .map_err(|err| -> Box<dyn std::error::Error> { err.into() })?;
        Ok(serde_json::to_value(members)?)
    })
}

fn members(e: &Env, id: i64) -> Res<Value> {
    let r = e.call(json!({"op":"conversationNetwork.groupMembers","conversationId":id}))?;
    Ok(r.get("ok").ok_or("ok")?.clone())
}

#[test]
fn group_members_match_v3() -> Res<()> {
    let e = env("members")?;
    e.sql(SEED)?;
    for id in [20, 21, 22, 23, 9999] {
        let want = v3_members(&e, id)?;
        let got = members(&e, id)?;
        assert_eq!(got, want, "conversation {id}");
    }
    // The rules the seed exercises, so a v3 change that makes both sides empty is still caught.
    let g20 = members(&e, 20)?;
    let rows = g20.as_array().ok_or("array")?;
    assert!(rows.len() >= 6, "seed yields several members: {g20}");
    let first = rows.first().and_then(|m| m.get("participant_role"));
    assert_eq!(first, Some(&json!("admin")), "admins sort first: {g20}");
    for m in rows {
        let uid = m.get("external_id").and_then(Value::as_str).ok_or("uid")?;
        assert!(
            !matches!(uid, "0" | "-1" | "") && !uid.starts_with(' '),
            "bad uid {uid:?}"
        );
    }
    assert_eq!(members(&e, 22)?, json!([]));
    assert_eq!(members(&e, 9999)?, json!([]));
    let g21 = members(&e, 21)?;
    assert_eq!(
        g21.pointer("/0/display_name"),
        Some(&json!("WhatsApp Member")),
        "{g21}"
    );
    Ok(())
}

#[test]
fn group_members_bad_requests() -> Res<()> {
    let e = env("badreq")?;
    for bad in [
        json!({"op":"conversationNetwork.groupMembers"}),
        json!({"op":"conversationNetwork.groupMembers","conversationId":-1}),
        json!({"op":"conversationNetwork.groupMembers","conversationId":"20"}),
    ] {
        assert_eq!(e.raw(bad.clone())?, Call::AppError(-100), "{bad}");
    }
    Ok(())
}

#[test]
fn zalo_accounts_match_v3() -> Res<()> {
    let e = env("zalo")?;
    assert_eq!(e.call(json!({"op":"zalo.accounts"}))?, json!({"ok":[]}));
    e.sql(SEED)?;
    let want = e.outside(|c| {
        let rows = get_managed_zalo_accounts_internal(c)
            .map_err(|err| -> Box<dyn std::error::Error> { err.into() })?;
        Ok(serde_json::to_value(rows)?)
    })?;
    assert_eq!(
        want.as_array().map(Vec::len),
        Some(2),
        "latest session per account"
    );
    assert_eq!(e.call(json!({"op":"zalo.accounts"}))?, json!({"ok": want}));
    Ok(())
}

#[test]
fn whatsapp_accounts_match_v3() -> Res<()> {
    let e = env("wa")?;
    assert_eq!(
        e.call(json!({"op":"conversationNetwork.whatsappAccounts"}))?,
        json!({"ok":[]})
    );
    e.sql(SEED)?;
    e.sql(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
           (4, 'whatsapp', 'w2', 'Synced', 1, 'synced', 't', 't'),
           (5, 'whatsapp', 'w3', 'Off', 0, 'connected', 't', 't'),
           (6, 'whatsapp', 'w4', 'Down', 1, 'disconnected', 't', 't');",
    )?;
    let path = e.t.path();
    let want = e.outside(|c| {
        let sup = WhatsAppSupervisor::new(
            path.clone(),
            std::env::temp_dir(),
            std::sync::Arc::new(ConversationEventPublisher::new(4)),
        );
        let rows = sup
            .get_connected_accounts(c)
            .map_err(|err| -> Box<dyn std::error::Error> { err.to_string().into() })?;
        Ok(serde_json::to_value(rows)?)
    })?;
    assert_eq!(
        want.as_array().map(Vec::len),
        Some(2),
        "connected and synced only"
    );
    assert_eq!(
        e.call(json!({"op":"conversationNetwork.whatsappAccounts"}))?,
        json!({"ok": want})
    );
    Ok(())
}

/// The worker image carries the three ops.
#[test]
fn worker_image_contains_network_ops() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for sym in [
        "op_conversationNetwork_groupMembers(",
        "op_conversationNetwork_whatsappAccounts(",
        "op_zalo_accounts(",
    ] {
        assert!(text.contains(sym), "worker image lacks {sym}");
    }
    Ok(())
}
