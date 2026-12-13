//! RS-V4 #168 (P2-6): idempotency keys on the CRM writes, against a real SQLite file.
//!
//! A write in `db::KEYED_OPS` with `idempotencyKey` runs once: the same key again answers the
//! stored reply and changes nothing, even for a write whose second run would fail or add a row.
//! An `{"err":..}` reply is not stored, a key of another op is refused, and a write without a key
//! behaves as before. See `src/db/idem.rs` and `docs/v4/WORKER_PROTOCOL.md` §9.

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
        Self(std::env::temp_dir().join(format!("rsv4-168-{tag}-{}.db", std::process::id())))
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

/// `db.open` on `t`; returns the handle.
fn open(lib: &Loaded, t: &Tmp) -> Res<i64> {
    let r = match lib.db(
        &serde_json::to_vec(&json!({"op":"db.open","path":t.path()}))?,
        65_536,
    )? {
        Call::Ok(b) => serde_json::from_slice::<Value>(&b)?,
        other => return Err(format!("db.open: {other:?}").into()),
    };
    r.pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("db.open: {r}").into())
}

/// An open database and its `h`.
struct Env {
    lib: Loaded,
    h: Cell<i64>,
    t: Tmp,
}

impl Env {
    fn new(tag: &str) -> Res<Self> {
        let lib = image()?.load(&std::env::temp_dir())?;
        let t = Tmp::new(tag);
        let h = Cell::new(open(&lib, &t)?);
        Ok(Self { lib, h, t })
    }

    /// The raw call result of a CRM op (`h` added).
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h.get()));
        }
        Ok(self.lib.crm(&serde_json::to_vec(&req)?, 65_536)?)
    }

    /// The reply of a CRM op (`{"ok":..}` or `{"err":..}`).
    fn call(&self, req: Value) -> Res<Value> {
        match self.raw(req.clone())? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    /// Runs `body` on a second connection while the module has the file closed: a second
    /// connection in this process while the module holds the file open corrupts the WAL. `h`
    /// changes (see `db_inbox.rs`).
    fn outside<T>(&self, body: impl FnOnce(&rusqlite::Connection) -> Res<T>) -> Res<T> {
        let req = serde_json::to_vec(&json!({"op":"db.close","h":self.h.get()}))?;
        match self.lib.db(&req, 65_536)? {
            Call::Ok(_) => {}
            other => return Err(format!("db.close: {other:?}").into()),
        }
        let out = {
            let c = rusqlite::Connection::open(&self.t.0)?;
            c.busy_timeout(std::time::Duration::from_secs(5))?;
            body(&c)
        };
        self.h.set(open(&self.lib, &self.t)?);
        out
    }

    fn lead_count(&self) -> Res<usize> {
        let r = self.call(json!({"op":"leads.listAll"}))?;
        r.get("ok")
            .and_then(Value::as_array)
            .map(Vec::len)
            .ok_or_else(|| format!("leads.listAll: {r}").into())
    }
}

fn create(key: Option<&str>, name: &str) -> Value {
    let mut v = json!({"op":"leads.create","name":name,"company":"Đại Phát","status":"New",
                       "value":10,"owner":"An","email":"a@b.vn","phone":"0900000001"});
    if let (Some(k), Some(o)) = (key, v.as_object_mut()) {
        o.insert(db::IDEM_FIELD.into(), json!(k));
    }
    v
}

#[test]
fn same_key_runs_a_create_once() -> Res<()> {
    let e = Env::new("create")?;
    let first = e.call(create(Some("k-create-1"), "Á"))?;
    let id = first.get("ok").and_then(Value::as_i64).ok_or("create id")?;
    // The retry of a write that may have committed: the stored reply, no second row.
    let again = e.call(create(Some("k-create-1"), "Á"))?;
    assert_eq!(again, json!({"ok": id}));
    assert_eq!(e.lead_count()?, 1);
    // A new key is a new write.
    let other = e.call(create(Some("k-create-2"), "Á"))?;
    assert_ne!(other, first);
    assert_eq!(e.lead_count()?, 2);
    Ok(())
}

#[test]
fn without_a_key_nothing_changes() -> Res<()> {
    let e = Env::new("nokey")?;
    e.call(create(None, "A"))?;
    e.call(create(None, "A"))?;
    assert_eq!(e.lead_count()?, 2);
    // `null` is no key either.
    let mut req = create(None, "A");
    if let Some(o) = req.as_object_mut() {
        o.insert(db::IDEM_FIELD.into(), Value::Null);
    }
    e.call(req.clone())?;
    e.call(req)?;
    assert_eq!(e.lead_count()?, 4);
    Ok(())
}

#[test]
fn a_write_with_its_own_transaction_replays() -> Res<()> {
    // `leadsMore.delete` runs BEGIN .. COMMIT itself: inside a keyed write that is the savepoint.
    let e = Env::new("delete")?;
    let id = e
        .call(create(None, "B"))?
        .get("ok")
        .and_then(Value::as_i64)
        .ok_or("create id")?;
    let del = json!({"op":"leadsMore.delete","id":id,"idempotencyKey":"k-del"});
    assert_eq!(e.call(del.clone())?, json!({"ok": true}));
    assert_eq!(e.lead_count()?, 0);
    // Unkeyed, a second delete answers "not found"; keyed, the first reply.
    assert_eq!(e.call(del)?, json!({"ok": true}));
    // The savepoint left no transaction open: a plain write still works.
    e.call(create(None, "C"))?;
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn an_error_reply_is_not_stored() -> Res<()> {
    let e = Env::new("err")?;
    let miss = json!({"op":"leadsMore.delete","id":9999,"idempotencyKey":"k-err"});
    assert_eq!(e.call(miss.clone())?, json!({"err": "lead 9999 not found"}));
    assert_eq!(e.call(miss)?, json!({"err": "lead 9999 not found"}));
    // The key is still free: another op may use it.
    let r = e.call(create(Some("k-err"), "D"))?;
    assert!(r.get("ok").and_then(Value::as_i64).is_some(), "{r}");
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn a_key_of_another_op_is_refused() -> Res<()> {
    let e = Env::new("reuse")?;
    let id = e
        .call(create(Some("k-shared"), "E"))?
        .get("ok")
        .and_then(Value::as_i64)
        .ok_or("create id")?;
    let upd = json!({"op":"leads.updateStatus","id":id,"status":"Won","idempotencyKey":"k-shared"});
    assert_eq!(e.call(upd)?, json!({"err": db::MSG_KEY_REUSED}));
    let got = e.call(json!({"op":"leads.get","id":id}))?;
    assert_eq!(got.pointer("/ok/status"), Some(&json!("New")));
    Ok(())
}

#[test]
fn a_bad_key_is_an_invalid_request() -> Res<()> {
    let e = Env::new("bad")?;
    let long = "k".repeat(usize::try_from(db::IDEM_KEY_MAX)? + 1);
    for bad in [
        json!(""),
        json!(long),
        json!(7),
        json!({"k":1}),
        json!(["k"]),
    ] {
        let mut req = create(None, "F");
        if let Some(o) = req.as_object_mut() {
            o.insert(db::IDEM_FIELD.into(), bad.clone());
        }
        match e.raw(req)? {
            Call::AppError(-100) => {}
            other => return Err(format!("key {bad}: {other:?}").into()),
        }
    }
    assert_eq!(e.lead_count()?, 0);
    // The longest key is fine.
    let max = "k".repeat(usize::try_from(db::IDEM_KEY_MAX)?);
    e.call(create(Some(&max), "F"))?;
    e.call(create(Some(&max), "F"))?;
    assert_eq!(e.lead_count()?, 1);
    Ok(())
}

#[test]
fn a_read_ignores_the_key() -> Res<()> {
    let e = Env::new("read")?;
    e.call(create(None, "G"))?;
    let r = e.call(json!({"op":"leads.listAll","idempotencyKey":"k-read"}))?;
    assert_eq!(r.get("ok").and_then(Value::as_array).map(Vec::len), Some(1));
    // Not stored either: a write may take the key.
    let w = e.call(create(Some("k-read"), "H"))?;
    assert!(w.get("ok").is_some(), "{w}");
    Ok(())
}

/// The keyed writes and the client's read list (`app/worker/pool.ts` `READ_OPS`) never overlap:
/// a read is retried freely, a write only with its key.
/// The string items of `export const <name> ... = new Set([ ... ]);` in app/worker/pool.ts, one per line.
fn pool_set(name: &str) -> Res<Vec<String>> {
    let pool = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/worker/pool.ts");
    let src = std::fs::read_to_string(&pool)?;
    let start = src
        .find(&format!("export const {name}"))
        .ok_or_else(|| format!("{name} not found"))?;
    let rest = src.get(start..).ok_or("slice")?;
    let end = rest.find("]);").ok_or_else(|| format!("{name} end"))?;
    let list = rest.get(..end).ok_or("body")?;
    Ok(list
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with('"'))
        .filter_map(|l| l.split('"').nth(1))
        .map(str::to_owned)
        .collect())
}

#[test]
fn keyed_ops_are_not_client_reads() -> Res<()> {
    let reads = pool_set("READ_OPS")?;
    assert!(reads.len() > 10, "parsed {reads:?}");
    for op in db::KEYED_OPS {
        assert!(
            !reads.iter().any(|r| r == op),
            "{op} is a keyed write and a client read"
        );
    }
    Ok(())
}

#[test]
fn the_client_keys_the_same_ops() -> Res<()> {
    let mut client = pool_set("KEYED_OPS")?;
    let mut worker: Vec<String> = db::KEYED_OPS.iter().map(|s| (*s).to_owned()).collect();
    client.sort();
    worker.sort();
    assert_eq!(
        client, worker,
        "app/worker/pool.ts KEYED_OPS and db::KEYED_OPS differ"
    );
    Ok(())
}

/// Every user table except `rs_idempotency`, each row as text, sorted: what a replay must not change.
fn fingerprint(c: &rusqlite::Connection) -> Res<Vec<String>> {
    let mut tables: Vec<String> = c
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' \
             AND name NOT LIKE 'sqlite_%' AND name <> 'rs_idempotency' ORDER BY name",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    tables.sort();
    let mut out = Vec::new();
    for t in tables {
        let mut st = c.prepare(&format!("SELECT * FROM \"{t}\""))?;
        let n = st.column_count();
        let mut rows: Vec<String> = st
            .query_map([], |r| {
                let mut line = String::new();
                for i in 0..n {
                    line.push_str(&format!("{:?}|", r.get_ref(i)?));
                }
                Ok(line)
            })?
            .collect::<Result<_, _>>()?;
        rows.sort();
        out.push(format!("== {t} ({} rows)", rows.len()));
        out.extend(rows);
    }
    Ok(out)
}

/// The ids every keyed write below works on, made with unkeyed calls.
struct Seed {
    a: i64,
    b: i64,
    identity: i64,
    conversation: i64,
    message: i64,
    category: i64,
    deal: i64,
    template: i64,
    folder: i64,
    msg_template: i64,
    email_template: i64,
    smtp_server: i64,
    outreach_template: i64,
    wa_campaign: i64,
    unified_campaign: i64,
    ai_proposal: i64,
    fb_account: i64,
    fb_post: i64,
    fb_automation: i64,
}

fn zalo_text(provider_message_id: &str) -> Value {
    json!({
        "op": "conv.apply",
        "channel": "zalo",
        "providerAccountKey": "zalo-acc-01",
        "accountDisplayName": "Sale 01",
        "participant": {
            "identityNamespace": "zalo_uid",
            "externalId": "zuid-minh-01",
            "displayName": "Trần Văn Minh",
        },
        "senderIsParticipant": true,
        "externalThreadId": "zuid-minh-01",
        "kind": "direct",
        "direction": "inbound",
        "providerMessageId": provider_message_id,
        "contentType": "text",
        "textContent": "Xin chào shop",
        "contentJson": json!({ "text": "Xin chào shop" }).to_string(),
        "providerTimestamp": "2026-09-01T10:00:00.000Z",
        "ingestedAt": "2026-09-01T10:00:01.000Z",
        "status": "received",
        "attachments": [],
    })
}

fn ok_i64(r: &Value, ptr: &str, what: &str) -> Res<i64> {
    r.pointer(ptr)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("{what}: {r}").into())
}

fn seed(e: &Env) -> Res<Seed> {
    let lead = |name: &str, phone: &str| -> Res<i64> {
        let r = e.call(
            json!({"op":"leads.add","name":name,"phone":phone,"email":format!("{phone}@x.vn")}),
        )?;
        ok_i64(&r, "/ok", "leads.add")
    };
    let a = lead("An", "0900000011")?;
    let b = lead("Bình", "0900000012")?;
    let m = e.call(zalo_text("m-seed"))?;
    let identity = ok_i64(&m, "/ok/identityId", "conv.apply")?;
    let conversation = ok_i64(&m, "/ok/conversationId", "conv.apply")?;
    let message = ok_i64(&m, "/ok/messageId", "conv.apply")?;
    let category = ok_i64(
        &e.call(json!({"op":"categories.create","name":"VIP"}))?,
        "/ok",
        "categories.create",
    )?;
    let deal = ok_i64(
        &e.call(json!({"op":"deals.create","leadId":a,"title":"Đơn 1","stage":"New"}))?,
        "/ok/id",
        "deals.create",
    )?;
    let template = ok_i64(
        &e.call(json!({"op":"conversationActions.createQuickTemplate",
                        "shortcut":"/hi","title":"Chào","bodyText":"Xin chào anh/chị"}))?,
        "/ok/id",
        "createQuickTemplate",
    )?;
    let folder = ok_i64(
        &e.call(json!({"op":"templates.createFolder","name":"Sales","color":"#112233"}))?,
        "/ok",
        "createFolder",
    )?;
    let msg_template = ok_i64(
        &e.call(json!({"op":"templates.createTemplate","folder_id":folder,
                        "name":"Greeting","channel":"zalo","content":"Hello"}))?,
        "/ok",
        "createTemplate",
    )?;
    let email_template = ok_i64(
        &e.call(json!({"op":"templates.createEmailTemplate",
                        "name":"Welcome","subject":"Hi","content":"Body"}))?,
        "/ok",
        "createEmailTemplate",
    )?;
    let smtp_server = ok_i64(
        &e.call(json!({"op":"templates.saveSmtpServer","name":"Main SMTP",
                        "host":"smtp.example.com","port":587,"from_email":"a@b.vn"}))?,
        "/ok",
        "saveSmtpServer",
    )?;
    let outreach_template = ok_i64(
        &e.call(json!({"op":"campaigns.createOutreachTemplate",
                        "name":"Chào","content":"Xin chào"}))?,
        "/ok",
        "createOutreachTemplate",
    )?;
    let wa_campaign = ok_i64(
        &e.call(json!({"op":"campaigns.createWhatsappCampaign",
                        "name":"Seed WA","assigned_account_ids":[1]}))?,
        "/ok",
        "createWhatsappCampaign",
    )?;
    let unified_campaign = ok_i64(
        &e.call(json!({
            "op":"campaigns.saveUnifiedCampaign",
            "campaign":{
                "id":null,"name":"Seed Unified","description":null,
                "channel_type":"omnichannel","status":"DRAFT",
                "audience_filter_json":null,"schedule_config_json":null
            },
            "steps":[{
                "id":null,"step_order":1,"channel":"zalo","delay_minutes":5,
                "condition_type":"ALWAYS","template_content":"Xin chào",
                "ai_prompt_override":null,"template_id":null
            }]
        }))?,
        "/ok",
        "saveUnifiedCampaign",
    )?;
    let (ai_proposal, fb_account) = e.outside(|c| {
        c.execute(
            "INSERT INTO ai_action_proposals (lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at) \
             VALUES (?1, NULL, 'zalo', 'Draft reply', 'because', 'PENDING', '2026-01-01T00:00:00Z')",
            [a],
        )?;
        let proposal = c.last_insert_rowid();
        c.execute(
            "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) \
             VALUES ('messenger', 'fb-page-1', 'Shop FB', 1, 'connected', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )?;
        let fb_acc = c.last_insert_rowid();
        c.execute(
            "INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, granted_scopes_json, created_at, updated_at) \
             VALUES (?1, 'fb-page-1', 'DUMMY-TOKEN', 'valid', '[\"pages_show_list\"]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [fb_acc],
        )?;
        c.execute(
            "INSERT INTO google_maps_scrape_jobs (id, mode, keyword, location, bbox_json, step_km, headless, \
             status, stage, total_units, created_at, updated_at, coverage_truncated) \
             VALUES ('job-seed-1', 'area', 'cafe', 'Hà Nội', '[1.5,2.5,3.5,4.5]', 2.5, 1, 'completed', 'discovery', 7, \
             '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 0)",
            [],
        )?;
        Ok((proposal, fb_acc))
    })?;
    let fb_post = ok_i64(
        &e.call(json!({
            "op":"facebook.schedulePost",
            "channel_account_id":fb_account,
            "page_id":"fb-page-1",
            "post_type":"status",
            "message":"Seed post"
        }))?,
        "/ok",
        "facebook.schedulePost",
    )?;
    let fb_automation = ok_i64(
        &e.call(json!({
            "op":"facebook.createCommentAutomation",
            "channel_account_id":fb_account,
            "page_id":"fb-page-1",
            "rule_name":"Seed rule"
        }))?,
        "/ok",
        "facebook.createCommentAutomation",
    )?;
    Ok(Seed {
        a,
        b,
        identity,
        conversation,
        message,
        category,
        deal,
        template,
        folder,
        msg_template,
        email_template,
        smtp_server,
        outreach_template,
        wa_campaign,
        unified_campaign,
        ai_proposal,
        fb_account,
        fb_post,
        fb_automation,
    })
}

/// For one keyed op: the calls to make first (unkeyed) and the keyed call itself.
fn case(op: &str, s: &Seed) -> Option<(Vec<Value>, Value)> {
    let link =
        json!({"op":"conversationActions.linkIdentity","identityId":s.identity,"leadId":s.a});
    let pin = json!({"op":"conversationActions.pinMessage",
                     "conversationId":s.conversation,"messageId":s.message});
    let (pre, args) = match op {
        "leads.create" => (
            vec![],
            json!({"name":"Cường","company":"Đại Phát","status":"New",
            "value":10,"owner":"An","email":"c@x.vn","phone":"0900000013"}),
        ),
        "leads.add" => (vec![], json!({"name":"Dũng","phone":"0900000014"})),
        "leads.update" => (
            vec![],
            json!({"id":s.a,"name":"An 2","company":"Đại Phát",
            "status":"Contacted","owner":"Mai","email":"an2@x.vn","phone":"0900000015","value":20}),
        ),
        "leads.updateStatus" => (vec![], json!({"id":s.a,"status":"Won"})),
        "leadsMore.addActivity" => (
            vec![],
            json!({"leadId":s.a,"activityType":"note","content":"Gọi lại"}),
        ),
        "leadsMore.update" => (vec![], json!({"id":s.a,"name":"An 3"})),
        "leadsMore.delete" => (vec![], json!({"id":s.b})),
        "deals.create" => (vec![], json!({"leadId":s.b,"title":"Đơn 2","stage":"New"})),
        "deals.updateStage" => (vec![], json!({"id":s.deal,"stage":"Won"})),
        "deals.delete" => (vec![], json!({"id":s.deal})),
        "categories.create" => (vec![], json!({"name":"Sỉ"})),
        "categories.delete" => (vec![], json!({"id":s.category})),
        "categories.addLeads" => (
            vec![],
            json!({"leadIds":[s.a, s.b],"categoryId":s.category}),
        ),
        "categories.removeLeads" => (
            vec![json!({"op":"categories.addLeads","leadIds":[s.a],"categoryId":s.category})],
            json!({"leadIds":[s.a],"categoryId":s.category}),
        ),
        "conversationActions.pinMessage" => (
            vec![],
            json!({"conversationId":s.conversation,"messageId":s.message}),
        ),
        "conversationActions.unpinMessage" => (
            vec![pin],
            json!({"conversationId":s.conversation,"messageId":s.message}),
        ),
        "conversationActions.linkIdentity" => {
            (vec![], json!({"identityId":s.identity,"leadId":s.a}))
        }
        "conversationActions.unlinkIdentity" => (vec![link], json!({"identityId":s.identity})),
        "conversationActions.unlinkLead" => (vec![link], json!({"leadId":s.a})),
        "conversationActions.relinkLead" => {
            (vec![link], json!({"sourceLeadId":s.a,"targetLeadId":s.b}))
        }
        "conversationActions.deleteConversation" => {
            (vec![], json!({"conversationId":s.conversation}))
        }
        "conversationActions.createQuickTemplate" => (
            vec![],
            json!({"shortcut":"/bye","title":"Tạm biệt","bodyText":"Cảm ơn anh/chị"}),
        ),
        "conversationActions.updateQuickTemplate" => (
            vec![],
            json!({"id":s.template,"shortcut":"/hi2","title":"Chào 2","bodyText":"Xin chào"}),
        ),
        "conversationActions.deleteQuickTemplate" => (vec![], json!({"id":s.template})),
        "conversationActions.markQuickTemplateUsed" => (vec![], json!({"id":s.template})),
        "conversations.markRead" => (vec![], json!({"conversationId":s.conversation})),
        "conv.apply" => (vec![], {
            let mut m = zalo_text("m-keyed");
            if let Some(o) = m.as_object_mut() {
                o.remove("op");
            }
            m
        }),
        "templates.createTemplate" => (
            vec![],
            json!({"folder_id":s.folder,"name":"Follow-up","channel":"zalo","content":"Ping"}),
        ),
        "templates.updateTemplate" => (
            vec![],
            json!({"id":s.msg_template,"folder_id":s.folder,"name":"Greeting 2",
                   "channel":"email","subject":"Subj","content":"Hello 2"}),
        ),
        "templates.deleteTemplate" => (vec![], json!({"id":s.msg_template})),
        "templates.incrementUsage" => (vec![], json!({"id":s.msg_template})),
        "templates.createFolder" => (vec![], json!({"name":"VIP Folder","color":"#ff0000"})),
        "templates.deleteFolder" => (vec![], json!({"id":s.folder})),
        "templates.createEmailTemplate" => (
            vec![],
            json!({"name":"Follow-up","subject":"Check in","content":"Hi again"}),
        ),
        "templates.updateEmailTemplate" => (
            vec![],
            json!({"id":s.email_template,"name":"Welcome 2","subject":"Hi 2","content":"Body 2"}),
        ),
        "templates.deleteEmailTemplate" => (vec![], json!({"id":s.email_template})),
        "templates.saveSmtpServer" => (
            vec![],
            json!({"name":"Backup SMTP","host":"smtp2.example.com","port":465,"from_email":"b@b.vn"}),
        ),
        "templates.deleteSmtpServer" => (vec![], json!({"id":s.smtp_server})),
        "campaigns.createOutreachTemplate" => {
            (vec![], json!({"name":"Báo giá","content":"Giá tốt"}))
        }
        "campaigns.updateOutreachTemplate" => (
            vec![],
            json!({"id":s.outreach_template,"name":"Chào 2","content":"Xin chào 2"}),
        ),
        "campaigns.deleteOutreachTemplate" => (vec![], json!({"id":s.outreach_template})),
        "campaigns.createWhatsappCampaign" => {
            (vec![], json!({"name":"Tết","assigned_account_ids":[1]}))
        }
        "campaigns.populateWhatsappCampaignRecipients" => (
            vec![],
            json!({
                "campaign_id":s.wa_campaign,
                "recipients":[{"lead_id":s.a,"recipient_phone_raw":"0900000011"}],
                "template":"Xin chào"
            }),
        ),
        "campaigns.pauseWhatsappCampaign" => (vec![], json!({"id":s.wa_campaign})),
        "campaigns.resumeWhatsappCampaign" => (vec![], json!({"id":s.wa_campaign})),
        "campaigns.cancelWhatsappCampaign" => (vec![], json!({"id":s.wa_campaign})),
        "campaigns.startUnifiedCampaign" => (vec![], json!({"id":s.unified_campaign})),
        "campaigns.pauseUnifiedCampaign" => (vec![], json!({"id":s.unified_campaign})),
        "campaigns.deleteUnifiedCampaign" => (vec![], json!({"id":s.unified_campaign})),
        "campaigns.enrollLeadsIntoCampaign" => (
            vec![],
            json!({"campaign_id":s.unified_campaign,"lead_ids":[s.a]}),
        ),
        "campaigns.saveUnifiedCampaign" => (
            vec![],
            json!({
                "campaign":{
                    "id":null,"name":"New Unified","description":null,
                    "channel_type":"omnichannel","status":"DRAFT",
                    "audience_filter_json":null,"schedule_config_json":null
                },
                "steps":[{
                    "id":null,"step_order":1,"channel":"zalo","delay_minutes":10,
                    "condition_type":"ALWAYS","template_content":"Hi",
                    "ai_prompt_override":null,"template_id":null
                }]
            }),
        ),
        "settings.updateCurrency" => (
            vec![],
            json!({"base_currency":"USD","exchange_rate":25000.0}),
        ),
        "settings.updateNotifications" => (
            vec![],
            json!({"enabled":true,"sound_enabled":false,"privacy_mode":true,"mute_groups":false}),
        ),
        "settings.setCloseToTray" => (vec![], json!({"enabled":false})),
        "settings.setDoNotDisturb" => (vec![], json!({"enabled":true})),
        "settings.setLanguage" => (vec![], json!({"language":"en"})),
        "ai.editProposal" => (
            vec![],
            json!({"proposal_id":s.ai_proposal,"content":"Edited reply"}),
        ),
        "ai.reviewProposal" => (
            vec![],
            json!({"proposal_id":s.ai_proposal,"status":"APPROVED","reviewer":"An"}),
        ),
        "facebook.deleteAccount" => (vec![], json!({"page_id":"fb-page-1"})),
        "facebook.schedulePost" => (
            vec![],
            json!({
                "channel_account_id":s.fb_account,
                "page_id":"fb-page-1",
                "post_type":"status",
                "message":"Keyed post"
            }),
        ),
        "facebook.publishPostNow" => (vec![], json!({"id":s.fb_post})),
        "facebook.cancelScheduledPost" => (vec![], json!({"id":s.fb_post})),
        "facebook.createCommentAutomation" => (
            vec![],
            json!({
                "channel_account_id":s.fb_account,
                "page_id":"fb-page-1",
                "rule_name":"Keyed rule"
            }),
        ),
        "facebook.updateCommentAutomation" => (
            vec![],
            json!({"id":s.fb_automation,"rule_name":"Updated rule"}),
        ),
        "facebook.deleteCommentAutomation" => (vec![], json!({"id":s.fb_automation})),
        "googleMaps.deleteJob" => (vec![], json!({"job_id":"job-seed-1"})),
        _ => return None,
    };
    let mut req = args;
    if let Some(o) = req.as_object_mut() {
        o.insert("op".into(), json!(op));
    }
    Some((pre, req))
}

/// One keyed op: first call ok, second call with the same key answers the same bytes, the key
/// row holds that reply, and no row of any table changed between the two calls.
fn replay_once(op: &str) -> Res<()> {
    let e = Env::new(&format!("all-{}", op.replace('.', "-")))?;
    let s = seed(&e)?;
    let (pre, mut req) = case(op, &s).ok_or("no case for this op: add one to `case`")?;
    for p in pre {
        let r = e.call(p.clone())?;
        if r.get("ok").is_none() {
            return Err(format!("setup {p}: {r}").into());
        }
    }
    let key = format!("k-all-{op}");
    if let Some(o) = req.as_object_mut() {
        o.insert(db::IDEM_FIELD.into(), json!(key));
    }
    let raw = |e: &Env| -> Res<Vec<u8>> {
        match e.raw(req.clone())? {
            Call::Ok(b) => Ok(b),
            other => Err(format!("{req}: {other:?}").into()),
        }
    };
    let first = raw(&e)?;
    if !first.starts_with(b"{\"ok\"") {
        return Err(format!("first reply is not ok: {}", String::from_utf8_lossy(&first)).into());
    }
    let (after_first, stored) = e.outside(|c| {
        let stored: (String, String) = c.query_row(
            "SELECT op, reply FROM rs_idempotency WHERE key = ?1",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok((fingerprint(c)?, stored))
    })?;
    if stored.0 != op || stored.1.as_bytes() != first.as_slice() {
        return Err(format!(
            "stored {stored:?}, first {}",
            String::from_utf8_lossy(&first)
        )
        .into());
    }
    let second = raw(&e)?;
    if second != first {
        return Err(format!(
            "replay differs: first {} second {}",
            String::from_utf8_lossy(&first),
            String::from_utf8_lossy(&second)
        )
        .into());
    }
    let after_second = e.outside(fingerprint)?;
    if after_second != after_first {
        let diff: Vec<&String> = after_second
            .iter()
            .filter(|l| !after_first.contains(l))
            .chain(after_first.iter().filter(|l| !after_second.contains(l)))
            .take(6)
            .collect();
        return Err(format!("the replay changed rows: {diff:?}").into());
    }
    Ok(())
}

/// Toro's review of #275: every op of `KEYED_OPS`, called twice with one key, runs once.
#[test]
fn every_keyed_op_replays_once() -> Res<()> {
    let failed: Vec<String> = db::KEYED_OPS
        .iter()
        .filter_map(|op| replay_once(op).err().map(|e| format!("{op}: {e}")))
        .collect();
    assert!(
        failed.is_empty(),
        "{} keyed op(s) failed:\n{}",
        failed.len(),
        failed.join("\n")
    );
    Ok(())
}

/// Writes that are `effect` but deliberately not keyed, each with the reason.
const NOT_KEYED: &[(&str, &str)] = &[(
    "spool.done",
    "each delete is an auto-commit no-op on replay (#261)",
)];

/// The op names of the `effect` rows of WORKER_PROTOCOL.md §3 (rows whose group is exactly `effect`).
fn effect_ops_in_protocol() -> Res<Vec<String>> {
    let doc =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/v4/WORKER_PROTOCOL.md");
    let src = std::fs::read_to_string(&doc)?;
    let start = src.find("\n## 3.").ok_or("§3 not found")?;
    let rest = src.get(start..).ok_or("slice")?;
    let end = rest.find("\n## 4.").ok_or("§4 not found")?;
    let mut ops = Vec::new();
    for line in rest.get(..end).ok_or("body")?.lines() {
        let cells: Vec<&str> = line.split('|').map(str::trim).collect();
        if cells.len() < 4 || cells.get(2) != Some(&"`effect`") {
            continue;
        }
        let names = cells.get(1).copied().unwrap_or("");
        ops.extend(
            names
                .split('`')
                .skip(1)
                .step_by(2)
                .filter(|n| n.contains('.') && !n.contains(' '))
                .map(str::to_owned),
        );
    }
    Ok(ops)
}

/// A new write op cannot slip in unkeyed: every `effect` op of §3 is keyed or listed in
/// `NOT_KEYED` with a reason, and every keyed op has its `effect` row.
#[test]
fn every_effect_op_is_keyed_or_excluded() -> Res<()> {
    let effects = effect_ops_in_protocol()?;
    assert!(effects.len() >= 20, "parsed {effects:?}");
    for op in &effects {
        assert!(
            db::KEYED_OPS.contains(&op.as_str()) || NOT_KEYED.iter().any(|(n, _)| n == op),
            "{op} is an effect op in WORKER_PROTOCOL.md §3 but neither in KEYED_OPS nor in NOT_KEYED"
        );
    }
    for op in db::KEYED_OPS {
        assert!(
            effects.iter().any(|e| e == op),
            "{op} is keyed but has no `effect` row in WORKER_PROTOCOL.md §3"
        );
    }
    Ok(())
}
