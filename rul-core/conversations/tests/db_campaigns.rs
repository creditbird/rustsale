//! RS-V4 #176 (W4-rul, second slice): the campaign operations of the `db` module against a real
//! SQLite file (`campaigns.*`). Rules and error texts are the v3 ones (`rustsale-core` `db.rs` /
//! `commands.rs`).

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
        Self(std::env::temp_dir().join(format!("rsv4-camp-{tag}-{}.db", std::process::id())))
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

/// The `ok` payload of a reply (an error reply is a test failure, not a panic).
fn ok_of(v: &Value) -> Res<&Value> {
    Ok(v.get("ok").ok_or_else(|| format!("reply has no ok: {v}"))?)
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

#[test]
fn outreach_templates_crud_and_order() -> Res<()> {
    let e = env("outreach")?;
    assert!(e.rows("campaigns.outreachTemplates", json!({}))?.is_empty());
    let a = e.make(
        "campaigns.createOutreachTemplate",
        json!({"name":"Chào","content":"Xin chào {name}","image_url":"https://example.test/a.png"}),
    )?;
    let b = e.make(
        "campaigns.createOutreachTemplate",
        json!({"name":"Báo giá","content":"Giá tốt"}),
    )?;
    assert!(b > a);
    let rows = e.rows("campaigns.outreachTemplates", json!({}))?;
    let ids: Vec<i64> = rows.iter().filter_map(|r| r["id"].as_i64()).collect();
    assert_eq!(ids, vec![a, b]);
    let first = rows.first().ok_or("first")?;
    assert_eq!(first["name"], json!("Chào"));
    assert_eq!(first["content"], json!("Xin chào {name}"));
    assert_eq!(first["image_url"], json!("https://example.test/a.png"));
    assert!(first["created_at"]
        .as_str()
        .is_some_and(|t| t.ends_with('Z')));
    assert_eq!(rows.get(1).ok_or("second")?["image_url"], Value::Null);

    let page = e.rows("campaigns.outreachTemplates", json!({"limit":1,"offset":1}))?;
    assert_eq!(page.len(), 1);
    assert_eq!(page.first().ok_or("page")?["id"], json!(b));

    let r = e.call(
        json!({"op":"campaigns.updateOutreachTemplate","id":a,"name":"Chào 2","content":"C2"}),
    )?;
    assert_eq!(r, json!({"ok":true}));
    let rows = e.rows("campaigns.outreachTemplates", json!({}))?;
    let first = rows.first().ok_or("row")?;
    assert_eq!(first["name"], json!("Chào 2"));
    assert_eq!(first["image_url"], Value::Null);

    let r = e.call(json!({"op":"campaigns.deleteOutreachTemplate","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(e.rows("campaigns.outreachTemplates", json!({}))?.len(), 1);

    for op in [
        "campaigns.updateOutreachTemplate",
        "campaigns.deleteOutreachTemplate",
    ] {
        let r = e.call(json!({"op":op,"id":9999,"name":"n","content":"c"}))?;
        assert_eq!(err_of(&r), "outreach template 9999 not found", "{op}");
    }
    Ok(())
}

#[test]
fn outreach_wrong_typed_requests_are_rejected_before_any_write() -> Res<()> {
    let e = env("outreach-bad")?;
    for req in [
        json!({"op":"campaigns.createOutreachTemplate","name":"n"}),
        json!({"op":"campaigns.createOutreachTemplate","name":7,"content":"c"}),
        json!({"op":"campaigns.createOutreachTemplate","name":"n","content":"c","image_url":5}),
        json!({"op":"campaigns.updateOutreachTemplate","id":"1","name":"n","content":"c"}),
        json!({"op":"campaigns.deleteOutreachTemplate","id":"1"}),
    ] {
        assert!(
            matches!(
                e.raw(req.clone())?,
                Call::Status(-100) | Call::AppError(-100)
            ),
            "{req}"
        );
    }
    assert_eq!(e.scalar("SELECT COUNT(*) FROM outreach_templates")?, 0);
    Ok(())
}

/// A WhatsApp campaign row; returns its id.
fn seed_campaign(e: &Env, name: &str, status: &str, accounts: &str, quiet: i64) -> Res<i64> {
    e.sql(&format!(
        "INSERT INTO whatsapp_outreach_campaigns \
         (name, status, assigned_account_ids_json, quiet_hours_enabled, created_at, updated_at) \
         VALUES ('{name}', '{status}', '{accounts}', {quiet}, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    ))?;
    e.scalar("SELECT MAX(id) FROM whatsapp_outreach_campaigns")
}

/// A recipient row of campaign `cid`.
fn seed_recipient(e: &Env, cid: i64, phone: &str, status: &str) -> Res<()> {
    e.sql(&format!(
        "INSERT INTO whatsapp_campaign_recipients \
         (campaign_id, recipient_phone_raw, recipient_phone_e164, recipient_jid, status, created_at, updated_at) \
         VALUES ({cid}, '{phone}', '+{phone}', '{phone}@s.whatsapp.net', '{status}', \
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    ))
}

fn status_of(e: &Env, cid: i64) -> Res<String> {
    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":cid}))?;
    Ok(ok_of(&r)?
        .get("status")
        .and_then(Value::as_str)
        .ok_or("status")?
        .to_owned())
}

#[test]
fn whatsapp_campaign_reads_have_the_v3_shape() -> Res<()> {
    let e = env("wa-read")?;
    let a = seed_campaign(&e, "A", "draft", "[11,12]", 1)?;
    let b = seed_campaign(&e, "B", "paused", "[1,\"x\"]", 0)?;

    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":a}))?;
    let c = ok_of(&r)?;
    assert_eq!(c["id"], json!(a));
    assert_eq!(c["name"], json!("A"));
    assert_eq!(c["template_id"], Value::Null);
    assert_eq!(c["assigned_account_ids"], json!([11, 12]));
    assert_eq!(c["quiet_hours_enabled"], json!(true));
    assert_eq!(c["rate_limit_min_delay_secs"], json!(8));
    assert_eq!(c["quiet_hours_start"], json!("22:00"));
    assert_eq!(c["timezone"], json!("Asia/Ho_Chi_Minh"));
    assert_eq!(c["started_at"], Value::Null);

    // v3 reads a malformed account list as empty.
    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":b}))?;
    let c = ok_of(&r)?;
    assert_eq!(c["assigned_account_ids"], json!([]));
    assert_eq!(c["quiet_hours_enabled"], json!(false));

    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":9999}))?;
    assert_eq!(err_of(&r), "Database query error: Query returned no rows");

    let ids: Vec<i64> = e
        .rows("campaigns.whatsappCampaigns", json!({}))?
        .iter()
        .filter_map(|c| c["id"].as_i64())
        .collect();
    assert_eq!(ids, vec![b, a]);
    let page = e.rows("campaigns.whatsappCampaigns", json!({"limit":1,"offset":1}))?;
    assert_eq!(page.first().ok_or("page")?["id"], json!(a));
    Ok(())
}

#[test]
fn whatsapp_recipients_page_by_campaign() -> Res<()> {
    let e = env("wa-recipients")?;
    let a = seed_campaign(&e, "A", "draft", "[1]", 1)?;
    let b = seed_campaign(&e, "B", "draft", "[1]", 1)?;
    for p in ["8401", "8402", "8403"] {
        seed_recipient(&e, a, p, "pending")?;
    }
    seed_recipient(&e, b, "8409", "sent")?;

    let rows = e.rows(
        "campaigns.whatsappCampaignRecipients",
        json!({"campaign_id":a}),
    )?;
    let phones: Vec<&str> = rows
        .iter()
        .filter_map(|r| r["recipient_phone_raw"].as_str())
        .collect();
    assert_eq!(phones, vec!["8401", "8402", "8403"]);
    let first = rows.first().ok_or("first")?;
    assert_eq!(first["campaign_id"], json!(a));
    assert_eq!(first["recipient_phone_e164"], json!("+8401"));
    assert_eq!(first["recipient_jid"], json!("8401@s.whatsapp.net"));
    assert_eq!(first["status"], json!("pending"));
    assert_eq!(first["lead_id"], Value::Null);
    assert_eq!(first["attempt_count"], json!(0));

    let page = e.rows(
        "campaigns.whatsappCampaignRecipients",
        json!({"campaign_id":a,"limit":1,"offset":2}),
    )?;
    assert_eq!(page.len(), 1);
    assert_eq!(
        page.first().ok_or("page")?["recipient_phone_raw"],
        json!("8403")
    );
    let none = e.rows(
        "campaigns.whatsappCampaignRecipients",
        json!({"campaign_id":a,"limit":0}),
    )?;
    assert!(none.is_empty());
    let other = e.rows(
        "campaigns.whatsappCampaignRecipients",
        json!({"campaign_id":b}),
    )?;
    assert_eq!(other.len(), 1);
    Ok(())
}

#[test]
fn whatsapp_pause_resume_cancel_follow_v3() -> Res<()> {
    let e = env("wa-state")?;
    let draft = seed_campaign(&e, "D", "draft", "[1]", 1)?;
    let done = seed_campaign(&e, "C", "completed", "[1]", 1)?;
    let empty = seed_campaign(&e, "E", "paused", "[]", 1)?;
    let zero = seed_campaign(&e, "Z", "paused", "[1,0]", 1)?;

    // pause: draft -> paused; a completed campaign is untouched; a missing one is not an error.
    assert_eq!(
        e.call(json!({"op":"campaigns.pauseWhatsappCampaign","id":draft}))?,
        json!({"ok":true})
    );
    assert_eq!(status_of(&e, draft)?, "paused");
    e.call(json!({"op":"campaigns.pauseWhatsappCampaign","id":done}))?;
    assert_eq!(status_of(&e, done)?, "completed");
    assert_eq!(
        e.call(json!({"op":"campaigns.pauseWhatsappCampaign","id":9999}))?,
        json!({"ok":true})
    );

    // resume: paused -> queued; no valid account or a missing campaign is the v3 text.
    assert_eq!(
        e.call(json!({"op":"campaigns.resumeWhatsappCampaign","id":draft}))?,
        json!({"ok":true})
    );
    assert_eq!(status_of(&e, draft)?, "queued");
    for id in [empty, zero] {
        let r = e.call(json!({"op":"campaigns.resumeWhatsappCampaign","id":id}))?;
        assert_eq!(
            err_of(&r),
            "Invalid campaign: at least one valid WhatsApp account is required to start the campaign"
        );
        assert_eq!(status_of(&e, id)?, "paused");
    }
    let r = e.call(json!({"op":"campaigns.resumeWhatsappCampaign","id":9999}))?;
    assert_eq!(err_of(&r), "Database query error: Query returned no rows");
    // A completed campaign passes the check but is not moved.
    e.call(json!({"op":"campaigns.resumeWhatsappCampaign","id":done}))?;
    assert_eq!(status_of(&e, done)?, "completed");

    // cancel: pending recipients are skipped, the others stay, counters are refreshed.
    let c = seed_campaign(&e, "X", "running", "[1]", 1)?;
    seed_recipient(&e, c, "8501", "sent")?;
    seed_recipient(&e, c, "8502", "pending")?;
    seed_recipient(&e, c, "8503", "pending")?;
    seed_recipient(&e, c, "8504", "failed")?;
    assert_eq!(
        e.call(json!({"op":"campaigns.cancelWhatsappCampaign","id":c}))?,
        json!({"ok":true})
    );
    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":c}))?;
    let v = ok_of(&r)?;
    assert_eq!(v["status"], json!("cancelled"));
    assert_eq!(v["total_recipients"], json!(4));
    assert_eq!(v["sent_count"], json!(1));
    assert_eq!(v["failed_count"], json!(1));
    assert_eq!(v["skipped_count"], json!(2));
    let rows = e.rows(
        "campaigns.whatsappCampaignRecipients",
        json!({"campaign_id":c}),
    )?;
    let reasons: Vec<Value> = rows.iter().map(|r| r["skip_reason"].clone()).collect();
    assert_eq!(
        reasons,
        vec![
            Value::Null,
            json!("campaign_cancelled"),
            json!("campaign_cancelled"),
            Value::Null
        ]
    );
    assert_eq!(
        e.call(json!({"op":"campaigns.cancelWhatsappCampaign","id":9999}))?,
        json!({"ok":true})
    );
    Ok(())
}

#[test]
fn whatsapp_wrong_typed_requests_are_rejected() -> Res<()> {
    let e = env("wa-bad")?;
    let c = seed_campaign(&e, "A", "draft", "[1]", 1)?;
    for req in [
        json!({"op":"campaigns.whatsappCampaign","id":"1"}),
        json!({"op":"campaigns.pauseWhatsappCampaign","id":"1"}),
        json!({"op":"campaigns.resumeWhatsappCampaign"}),
        json!({"op":"campaigns.cancelWhatsappCampaign","id":null}),
        json!({"op":"campaigns.whatsappCampaignRecipients"}),
        json!({"op":"campaigns.whatsappCampaignRecipients","campaign_id":c,"limit":"5"}),
        json!({"op":"campaigns.whatsappCampaigns","offset":-1}),
    ] {
        assert_eq!(e.raw(req.clone())?, Call::AppError(-100), "{req}");
    }
    assert_eq!(status_of(&e, c)?, "draft");
    Ok(())
}

/// A unified campaign row; returns its id.
fn seed_unified(e: &Env, name: &str, status: &str) -> Res<i64> {
    e.sql(&format!(
        "INSERT INTO campaigns (name, description, channel_type, status, created_at, updated_at) \
         VALUES ('{name}', 'd', 'omnichannel', '{status}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    ))?;
    e.scalar("SELECT MAX(id) FROM campaigns")
}

/// A step of campaign `cid`; `retired` marks it as removed by an edit. Returns its id.
fn seed_step(e: &Env, cid: i64, order: i64, channel: &str, retired: bool) -> Res<i64> {
    let retired = if retired {
        "'2026-01-02T00:00:00Z'"
    } else {
        "NULL"
    };
    e.sql(&format!(
        "INSERT INTO campaign_steps \
         (campaign_id, step_order, channel, delay_minutes, template_content, created_at, retired_at) \
         VALUES ({cid}, {order}, '{channel}', 5, 'noi dung {order}', '2026-01-01T00:00:00Z', {retired})"
    ))?;
    e.scalar("SELECT MAX(id) FROM campaign_steps")
}

/// A lead with id `id` (kept when it exists) and the given phone.
fn seed_lead(e: &Env, id: i64, phone: &str) -> Res<()> {
    e.sql(&format!(
        "INSERT OR IGNORE INTO leads (id, name, company, status, last_activity, owner, email, phone) \
         VALUES ({id}, 'Lead {id}', 'Co', 'New', '2026-01-01T00:00:00Z', 'o', 'l{id}@example.test', '{phone}')"
    ))
}

/// An execution of `step` of campaign `cid` for `lead` (the lead is created when missing).
fn seed_exec(e: &Env, cid: i64, step: i64, lead: i64, status: &str) -> Res<()> {
    seed_lead(e, lead, "0900000000")?;
    e.sql(&format!(
        "INSERT INTO campaign_executions (campaign_id, step_id, lead_id, status, scheduled_at, created_at) \
         VALUES ({cid}, {step}, {lead}, '{status}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    ))
}

#[test]
fn unified_campaign_list_steps_state_and_delete() -> Res<()> {
    let e = env("uni-basic")?;
    assert!(e.rows("campaigns.unifiedCampaigns", json!({}))?.is_empty());
    let a = seed_unified(&e, "A", "DRAFT")?;
    let b = seed_unified(&e, "B", "ACTIVE")?;
    let s2 = seed_step(&e, a, 2, "zalo", false)?;
    let s1 = seed_step(&e, a, 1, "email", false)?;
    let gone = seed_step(&e, a, 3, "zalo", true)?;
    let other = seed_step(&e, b, 1, "zalo", false)?;
    seed_exec(&e, a, s1, 7, "PENDING")?;
    seed_exec(&e, a, gone, 7, "SENT")?;
    seed_exec(&e, b, other, 8, "PENDING")?;

    let ids: Vec<i64> = e
        .rows("campaigns.unifiedCampaigns", json!({}))?
        .iter()
        .filter_map(|c| c["id"].as_i64())
        .collect();
    assert_eq!(ids, vec![b, a]);
    let page = e.rows("campaigns.unifiedCampaigns", json!({"limit":1,"offset":1}))?;
    let c = page.first().ok_or("page")?;
    assert_eq!(c["id"], json!(a));
    assert_eq!(c["name"], json!("A"));
    assert_eq!(c["channel_type"], json!("omnichannel"));
    assert_eq!(c["audience_filter_json"], Value::Null);

    // Steps: in step order, the retired one and another campaign's are left out.
    let steps = e.rows("campaigns.unifiedCampaignSteps", json!({"campaign_id":a}))?;
    let got: Vec<i64> = steps.iter().filter_map(|s| s["id"].as_i64()).collect();
    assert_eq!(got, vec![s1, s2]);
    let first = steps.first().ok_or("step")?;
    assert_eq!(first["campaign_id"], json!(a));
    assert_eq!(first["channel"], json!("email"));
    assert_eq!(first["delay_minutes"], json!(5));
    assert_eq!(first["condition_type"], json!("ALWAYS"));
    assert_eq!(first["ai_prompt_override"], Value::Null);
    assert_eq!(first["template_id"], Value::Null);
    let empty = seed_unified(&e, "Empty", "DRAFT")?;
    assert!(e
        .rows(
            "campaigns.unifiedCampaignSteps",
            json!({"campaign_id":empty})
        )?
        .is_empty());
    let r = e.call(json!({"op":"campaigns.unifiedCampaignSteps","campaign_id":9999}))?;
    assert_eq!(err_of(&r), "Campaign 9999 not found");

    // Start and pause change the status (and updated_at) and nothing else.
    let r = e.call(json!({"op":"campaigns.startUnifiedCampaign","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    // Read `a` by id: `Empty` was seeded after the first page read, so an offset no longer
    // points at `a` (it points at `b`, which was ACTIVE and never touched).
    let r = e.rows("campaigns.unifiedCampaigns", json!({}))?;
    let c = r.iter().find(|c| c["id"] == json!(a)).ok_or("started")?;
    assert_eq!(c["status"], json!("ACTIVE"));
    assert_eq!(c["description"], json!("d"));
    assert_eq!(c["created_at"], json!("2026-01-01T00:00:00Z"));
    assert!(c["updated_at"]
        .as_str()
        .is_some_and(|t| t.ends_with('Z') && t != "2026-01-01T00:00:00Z"));
    let r = e.call(json!({"op":"campaigns.pauseUnifiedCampaign","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(
        e.scalar(&format!(
            "SELECT status = 'PAUSED' FROM campaigns WHERE id = {a}"
        ))?,
        1
    );
    for op in [
        "campaigns.startUnifiedCampaign",
        "campaigns.pauseUnifiedCampaign",
    ] {
        let r = e.call(json!({"op":op,"id":9999}))?;
        assert_eq!(err_of(&r), "Campaign 9999 not found", "{op}");
    }

    // Delete takes the campaign's steps and executions with it, and only those.
    let r = e.call(json!({"op":"campaigns.deleteUnifiedCampaign","id":a}))?;
    assert_eq!(r, json!({"ok":true}));
    assert_eq!(
        e.scalar(&format!(
            "SELECT (SELECT COUNT(*) FROM campaign_steps WHERE campaign_id = {a}) \
             + (SELECT COUNT(*) FROM campaign_executions WHERE campaign_id = {a})"
        ))?,
        0
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT (SELECT COUNT(*) FROM campaign_steps WHERE campaign_id = {b}) \
             + (SELECT COUNT(*) FROM campaign_executions WHERE campaign_id = {b})"
        ))?,
        2
    );
    let r = e.call(json!({"op":"campaigns.deleteUnifiedCampaign","id":a}))?;
    assert_eq!(err_of(&r), format!("campaign {a} not found"));
    Ok(())
}

#[test]
fn unified_campaign_wrong_typed_requests_are_rejected() -> Res<()> {
    let e = env("uni-bad")?;
    let a = seed_unified(&e, "A", "DRAFT")?;
    for req in [
        json!({"op":"campaigns.startUnifiedCampaign","id":"1"}),
        json!({"op":"campaigns.pauseUnifiedCampaign"}),
        json!({"op":"campaigns.deleteUnifiedCampaign","id":"1"}),
        json!({"op":"campaigns.unifiedCampaignSteps","campaign_id":"1"}),
        json!({"op":"campaigns.unifiedCampaignSteps"}),
        json!({"op":"campaigns.unifiedCampaigns","limit":"2"}),
        json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":1}),
        json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":1,"lead_ids":[1,"2"]}),
        json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":1,"lead_ids":[-3]}),
        json!({"op":"campaigns.unifiedCampaignSaveImpact","campaign_id":1}),
        json!({"op":"campaigns.unifiedCampaignSaveImpact","campaign_id":1,"steps":[7]}),
        json!({"op":"campaigns.unifiedCampaignSaveImpact","campaign_id":1,"steps":[{"id":"7"}]}),
        json!({"op":"campaigns.unifiedCampaignAnalytics"}),
        json!({"op":"campaigns.unifiedCampaignAnalytics","campaign_id":"1"}),
        json!({"op":"campaigns.saveUnifiedCampaign","steps":[]}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":5,"steps":[]}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":{"status":"DRAFT","channel_type":"x"},"steps":[]}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":{"name":"A","status":"DRAFT","channel_type":"x"}}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":{"name":"A","status":"DRAFT","channel_type":"x"},"steps":[{"channel":"z"}]}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":{"name":"A","status":"DRAFT","channel_type":"x","id":"3"},"steps":[]}),
        json!({"op":"campaigns.saveUnifiedCampaign","campaign":{"name":"A","status":"DRAFT","channel_type":"x"},"steps":[],"confirm_remove_pending":"yes"}),
    ] {
        assert!(
            matches!(
                e.raw(req.clone())?,
                Call::Status(-100) | Call::AppError(-100)
            ),
            "{req}"
        );
    }
    assert_eq!(
        e.scalar(&format!(
            "SELECT status = 'DRAFT' FROM campaigns WHERE id = {a}"
        ))?,
        1
    );
    Ok(())
}

#[test]
fn enroll_leads_creates_pending_executions_at_the_first_step() -> Res<()> {
    let e = env("uni-enroll")?;
    let c = seed_unified(&e, "C", "ACTIVE")?;
    let empty = seed_unified(&e, "Empty", "ACTIVE")?;
    let retired = seed_step(&e, c, 0, "ZALO", true)?;
    let first = seed_step(&e, c, 1, "ZALO", false)?;
    seed_step(&e, c, 2, "EMAIL", false)?;
    seed_lead(&e, 1, "0911111111")?;
    seed_lead(&e, 2, "0922222222")?;
    // No lead ids: nothing happens, even for a campaign without steps.
    assert_eq!(
        e.call(
            json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":empty,"lead_ids":[]})
        )?,
        json!({"ok":0})
    );
    // A campaign without live steps cannot enroll anyone.
    let r = e.call(
        json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":empty,"lead_ids":[1]}),
    )?;
    assert_eq!(
        err_of(&r),
        format!("Campaign {empty} has no steps defined. Cannot enroll leads.")
    );
    assert_eq!(e.scalar("SELECT COUNT(*) FROM campaign_executions")?, 0);
    // Enrolled at the first live step (the retired one is skipped), phone from the lead.
    assert_eq!(
        e.call(json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":c,"lead_ids":[2,1]}))?,
        json!({"ok":2})
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM campaign_executions WHERE campaign_id = {c} \
             AND step_id = {first} AND status = 'PENDING'"
        ))?,
        2
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM campaign_executions WHERE step_id = {retired}"
        ))?,
        0
    );
    assert_eq!(
        e.scalar(
            "SELECT COUNT(*) FROM campaign_executions WHERE (lead_id = 1 AND target_phone = '0911111111') \
             OR (lead_id = 2 AND target_phone = '0922222222')"
        )?,
        2
    );
    // The step has a 5 minute delay: not due yet, in the v3 `...Z` format.
    assert_eq!(
        e.scalar(
            "SELECT COUNT(*) FROM campaign_executions WHERE scheduled_at LIKE '____-__-__T__:__:__Z' \
             AND scheduled_at > strftime('%Y-%m-%dT%H:%M:%SZ','now')"
        )?,
        2
    );
    // The journey of each lead points at the campaign.
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM lead_journey_states WHERE current_stage = 'ENROLLED' \
             AND active_campaign_id = {c}"
        ))?,
        2
    );
    // An existing journey keeps its other columns.
    e.sql(
        "UPDATE lead_journey_states SET notes = 'giu', active_campaign_id = NULL WHERE lead_id = 1",
    )?;
    assert_eq!(
        e.call(json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":c,"lead_ids":[1]}))?,
        json!({"ok":1})
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM lead_journey_states WHERE lead_id = 1 AND notes = 'giu' \
             AND active_campaign_id = {c}"
        ))?,
        1
    );
    assert_eq!(e.scalar("SELECT COUNT(*) FROM lead_journey_states")?, 2);
    // A lead that does not exist rolls everything back.
    let r = e.call(
        json!({"op":"campaigns.enrollLeadsIntoCampaign","campaign_id":c,"lead_ids":[1,9999]}),
    )?;
    assert!(r.get("err").is_some(), "{r}");
    assert_eq!(e.scalar("SELECT COUNT(*) FROM campaign_executions")?, 3);
    Ok(())
}

#[test]
fn save_impact_lists_removed_steps_with_pending_leads() -> Res<()> {
    let e = env("uni-impact")?;
    let c = seed_unified(&e, "C", "ACTIVE")?;
    let other = seed_unified(&e, "O", "ACTIVE")?;
    let s1 = seed_step(&e, c, 1, "ZALO", false)?;
    let s2 = seed_step(&e, c, 2, "EMAIL", false)?;
    let s3 = seed_step(&e, c, 3, "SMS", false)?;
    let s4 = seed_step(&e, c, 4, "ZALO", false)?;
    let gone = seed_step(&e, c, 5, "ZALO", true)?;
    let foreign = seed_step(&e, other, 1, "ZALO", false)?;
    // s2: two leads (one twice); s3: one sent only; s4: one pending; retired step: pending too.
    seed_exec(&e, c, s2, 1, "PENDING")?;
    seed_exec(&e, c, s2, 1, "PENDING")?;
    seed_exec(&e, c, s2, 2, "PENDING")?;
    seed_exec(&e, c, s3, 3, "SENT")?;
    seed_exec(&e, c, s4, 4, "PENDING")?;
    seed_exec(&e, c, gone, 5, "PENDING")?;
    let impact = |steps: Value| {
        e.call(json!({"op":"campaigns.unifiedCampaignSaveImpact","campaign_id":c,"steps":steps}))
    };
    // Keeping everything (and adding a new step) costs nothing.
    let keep = json!([{"id":s1},{"id":s2},{"id":s3},{"id":s4},{"channel":"SMS"},{"id":null}]);
    assert_eq!(impact(keep)?, json!({"ok":[]}));
    // Dropping s2 and s4 reports both, in step order; s3 has nobody waiting.
    assert_eq!(
        impact(json!([{"id":s1}]))?,
        json!({"ok":[
            {"step_id":s2,"step_order":2,"channel":"EMAIL","pending_leads":2},
            {"step_id":s4,"step_order":4,"channel":"ZALO","pending_leads":1}
        ]})
    );
    // Only the live steps count (the retired one never shows up).
    assert_eq!(impact(json!([]))?, impact(json!([{"channel":"X"}]))?,);
    // v3 plan errors.
    assert_eq!(
        err_of(&impact(json!([{"id":s1},{"id":foreign}]))?),
        format!("Invalid step id {foreign}: it is not a step of campaign {c}")
    );
    assert_eq!(
        err_of(&impact(json!([{"id":gone}]))?),
        format!("Invalid step id {gone}: it is not a step of campaign {c}")
    );
    assert_eq!(
        err_of(&impact(json!([{"id":s1},{"id":s2},{"id":s1}]))?),
        format!("Invalid steps: step id {s1} appears twice")
    );
    let r =
        e.call(json!({"op":"campaigns.unifiedCampaignSaveImpact","campaign_id":9999,"steps":[]}))?;
    assert_eq!(err_of(&r), "Campaign 9999 not found");
    Ok(())
}

#[test]
fn analytics_counts_executions_by_status_and_step() -> Res<()> {
    let e = env("uni-analytics")?;
    let c = seed_unified(&e, "Chien dich", "ACTIVE")?;
    let empty = seed_unified(&e, "Rong", "DRAFT")?;
    let other = seed_unified(&e, "Khac", "ACTIVE")?;
    let s1 = seed_step(&e, c, 1, "ZALO", false)?;
    let s2 = seed_step(&e, c, 2, "EMAIL", false)?;
    let gone = seed_step(&e, c, 3, "SMS", true)?;
    let unused = seed_step(&e, c, 4, "SMS", true)?;
    let o1 = seed_step(&e, other, 1, "ZALO", false)?;
    // Leads 1..4 in `c`: lead 1 twice (two steps), lead 3 replied and has a won deal.
    seed_exec(&e, c, s1, 1, "SENT")?;
    seed_exec(&e, c, s2, 1, "PENDING")?;
    seed_exec(&e, c, s1, 2, "DELIVERED")?;
    seed_exec(&e, c, s1, 3, "REPLIED")?;
    seed_exec(&e, c, s1, 4, "FAILED")?;
    seed_exec(&e, c, gone, 5, "SKIPPED")?;
    seed_exec(&e, other, o1, 1, "SENT")?;
    e.sql(
        "INSERT INTO deals (lead_id, title, stage, created_at) VALUES \
         (3, 'a', 'won', '2026-01-01T00:00:00Z'), (3, 'b', 'CLOSED_WON', '2026-01-01T00:00:00Z'), \
         (2, 'c', 'LOST', '2026-01-01T00:00:00Z'), (1, 'd', 'NEW', '2026-01-01T00:00:00Z')",
    )?;
    let r = e.call(json!({"op":"campaigns.unifiedCampaignAnalytics","campaign_id":c}))?;
    let a = r.get("ok").ok_or_else(|| format!("{r}"))?;
    let want = |k: &str, v: Value| assert_eq!(a.get(k), Some(&v), "{k}: {a}");
    want("campaign_id", json!(c));
    want("campaign_name", json!("Chien dich"));
    want("campaign_status", json!("ACTIVE"));
    want("total_enrolled", json!(5));
    want("total_steps", json!(2));
    want("total_executions", json!(6));
    want("pending_count", json!(1));
    want("sent_count", json!(1));
    want("delivered_count", json!(1));
    want("replied_count", json!(1));
    want("failed_count", json!(1));
    want("skipped_count", json!(1));
    want("converted_count", json!(1));
    // 1 reply out of 3 (sent, delivered, replied); 1 converted out of 5 enrolled.
    let rate = |k: &str| a.get(k).and_then(Value::as_f64).unwrap_or(-1.0);
    assert!((rate("response_rate") - 100.0 / 3.0).abs() < 1e-9, "{a}");
    assert!((rate("conversion_rate") - 20.0).abs() < 1e-9, "{a}");
    // Live steps first, then retired steps that still have executions; the unused one is gone.
    let ids: Vec<i64> = a
        .get("step_breakdown")
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{a}"))?
        .iter()
        .filter_map(|s| s.get("step_id").and_then(Value::as_i64))
        .collect();
    assert_eq!(ids, vec![s1, s2, gone]);
    assert!(!ids.contains(&unused));
    let first = a
        .pointer("/step_breakdown/0")
        .ok_or_else(|| format!("{a}"))?;
    assert_eq!(
        first,
        &json!({"step_id":s1,"step_order":1,"channel":"ZALO","retired":false,
                "pending":0,"sent":1,"delivered":1,"replied":1,"failed":1,"skipped":0})
    );
    assert_eq!(
        a.pointer("/step_breakdown/2/retired"),
        Some(&json!(true)),
        "{a}"
    );
    // A campaign without executions: zeros, rates 0.
    let r = e.call(json!({"op":"campaigns.unifiedCampaignAnalytics","campaign_id":empty}))?;
    let z = r.get("ok").ok_or_else(|| format!("{r}"))?;
    assert_eq!(z.get("total_executions"), Some(&json!(0)));
    assert_eq!(z.get("response_rate").and_then(Value::as_f64), Some(0.0));
    assert_eq!(z.get("conversion_rate").and_then(Value::as_f64), Some(0.0));
    assert_eq!(z.get("step_breakdown"), Some(&json!([])));
    let r = e.call(json!({"op":"campaigns.unifiedCampaignAnalytics","campaign_id":9999}))?;
    assert_eq!(err_of(&r), "Campaign 9999 not found");
    Ok(())
}

#[test]
fn analytics_counts_a_lead_with_multiple_converting_deals_once() -> Res<()> {
    let e = env("uni-analytics-multi-deal")?;
    let c = seed_unified(&e, "Multi deal", "ACTIVE")?;
    let s1 = seed_step(&e, c, 1, "ZALO", false)?;
    let s2 = seed_step(&e, c, 2, "EMAIL", false)?;
    // Lead 1 is enrolled across two steps and has three converting deals (WON, CLOSED_WON, QUALIFIED).
    // Lead 2 is enrolled with only a LOST deal. Lead 3 has a WON deal but is not in the campaign.
    seed_exec(&e, c, s1, 1, "SENT")?;
    seed_exec(&e, c, s2, 1, "REPLIED")?;
    seed_exec(&e, c, s1, 2, "DELIVERED")?;
    seed_lead(&e, 3, "0900000003")?;
    e.sql(
        "INSERT INTO deals (lead_id, title, stage, created_at) VALUES \
         (1, 'd1', 'WON', '2026-01-01T00:00:00Z'), \
         (1, 'd2', 'CLOSED_WON', '2026-01-02T00:00:00Z'), \
         (1, 'd3', 'qualified', '2026-01-03T00:00:00Z'), \
         (2, 'd4', 'LOST', '2026-01-01T00:00:00Z'), \
         (3, 'd5', 'WON', '2026-01-01T00:00:00Z')",
    )?;
    let r = e.call(json!({"op":"campaigns.unifiedCampaignAnalytics","campaign_id":c}))?;
    let a = r.get("ok").ok_or_else(|| format!("{r}"))?;
    assert_eq!(a.get("total_enrolled"), Some(&json!(2)), "{a}");
    assert_eq!(a.get("converted_count"), Some(&json!(1)), "{a}");
    let rate = a
        .get("conversion_rate")
        .and_then(Value::as_f64)
        .unwrap_or(-1.0);
    assert!((rate - 50.0).abs() < 1e-9, "{a}");
    Ok(())
}

/// A step of a save request (`id` is `null` for a new one).
fn step_json(id: Value, order: i64, text: &str) -> Value {
    json!({
        "id": id, "step_order": order, "channel": "zalo", "delay_minutes": 30,
        "condition_type": "ALWAYS", "template_content": text,
        "ai_prompt_override": null, "template_id": null
    })
}

/// The campaign of a save request.
fn campaign_json(id: Value, name: &str, status: &str) -> Value {
    json!({
        "id": id, "name": name, "description": null, "channel_type": "omnichannel",
        "status": status, "audience_filter_json": null, "schedule_config_json": null
    })
}

/// Ids of the live steps of `cid`, in order.
fn live_step_ids(e: &Env, cid: i64) -> Res<Vec<i64>> {
    let rows = e.rows(
        "campaigns.unifiedCampaignSteps",
        json!({"campaign_id": cid}),
    )?;
    Ok(rows
        .iter()
        .filter_map(|r| r.get("id").and_then(Value::as_i64))
        .collect())
}

/// One text value from a second connection.
fn text_of(e: &Env, sql: &str) -> Res<String> {
    e.outside(|c| Ok(c.query_row(sql, [], |r| r.get::<_, String>(0))?))
}

#[test]
fn save_creates_a_draft_campaign_with_its_steps() -> Res<()> {
    let e = env("uni-save-new")?;
    let r = e.call(json!({
        "op": "campaigns.saveUnifiedCampaign",
        "campaign": campaign_json(Value::Null, "Moi", "DRAFT"),
        // Step ids of a new campaign are ignored (they would belong to another campaign).
        "steps": [step_json(json!(777), 2, "hai"), step_json(Value::Null, 1, "mot")],
    }))?;
    let cid = r.get("ok").and_then(Value::as_i64).ok_or("no id")?;
    assert!(cid > 0);
    assert_eq!(
        text_of(&e, &format!("SELECT name FROM campaigns WHERE id = {cid}"))?,
        "Moi"
    );
    assert_eq!(
        text_of(
            &e,
            &format!("SELECT status FROM campaigns WHERE id = {cid}")
        )?,
        "DRAFT"
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT created_at = updated_at AND created_at LIKE '____-__-__T__:__:__Z' \
             FROM campaigns WHERE id = {cid}"
        ))?,
        1
    );
    let rows = e.rows(
        "campaigns.unifiedCampaignSteps",
        json!({"campaign_id": cid}),
    )?;
    let texts: Vec<&str> = rows
        .iter()
        .filter_map(|s| s.get("template_content").and_then(Value::as_str))
        .collect();
    assert_eq!(texts, ["mot", "hai"]);
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM campaign_steps WHERE id = 777")?,
        0
    );
    // A campaign without steps saves too.
    let none = e.make(
        "campaigns.saveUnifiedCampaign",
        json!({"campaign": campaign_json(Value::Null, "Trong", "DRAFT"), "steps": []}),
    )?;
    assert!(none > cid);
    Ok(())
}

#[test]
fn save_edit_updates_keeps_retires_and_deletes_steps() -> Res<()> {
    let e = env("uni-save-edit")?;
    let c = seed_unified(&e, "Cu", "ACTIVE")?;
    let s1 = seed_step(&e, c, 1, "zalo", false)?;
    let s2 = seed_step(&e, c, 2, "zalo", false)?;
    let s3 = seed_step(&e, c, 3, "zalo", false)?;
    let s4 = seed_step(&e, c, 4, "zalo", false)?;
    seed_exec(&e, c, s2, 1, "PENDING")?;
    seed_exec(&e, c, s2, 2, "SENT")?;
    seed_exec(&e, c, s3, 3, "SENT")?;
    let save = |confirm: Option<bool>| {
        let mut req = json!({
            "op": "campaigns.saveUnifiedCampaign",
            "campaign": campaign_json(json!(c), "Moi", "PAUSED"),
            "steps": [step_json(json!(s1), 1, "sua"), step_json(Value::Null, 2, "them")],
        });
        if let (Some(o), Some(v)) = (req.as_object_mut(), confirm) {
            o.insert("confirm_remove_pending".into(), json!(v));
        }
        e.call(req)
    };
    // s2 still has a customer waiting: nothing changes without the confirmation.
    let want = format!(
        "Confirmation required: removing step(s) with pending leads \
         (step 2 (id {s2}): 1 pending lead(s)); set confirm_remove_pending=true to proceed"
    );
    assert_eq!(err_of(&save(None)?), want);
    assert_eq!(err_of(&save(Some(false))?), want);
    assert_eq!(
        text_of(&e, &format!("SELECT name FROM campaigns WHERE id = {c}"))?,
        "Cu"
    );
    assert_eq!(live_step_ids(&e, c)?, [s1, s2, s3, s4]);
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM campaign_executions WHERE status = 'PENDING'")?,
        1
    );
    // Confirmed: the id comes back, s1 is edited in place, the removed steps go away.
    assert_eq!(save(Some(true))?, json!({"ok": c}));
    assert_eq!(
        text_of(
            &e,
            &format!(
                "SELECT name || '/' || status || '/' || channel_type FROM campaigns WHERE id = {c}"
            )
        )?,
        "Moi/PAUSED/omnichannel"
    );
    assert_eq!(
        e.scalar(&format!(
            "SELECT created_at = '2026-01-01T00:00:00Z' AND updated_at <> created_at \
             FROM campaigns WHERE id = {c}"
        ))?,
        1
    );
    let live = live_step_ids(&e, c)?;
    assert_eq!(live.len(), 2);
    assert_eq!(live.first(), Some(&s1));
    assert_eq!(
        text_of(&e, &format!("SELECT template_content || '/' || delay_minutes FROM campaign_steps WHERE id = {s1}"))?,
        "sua/30"
    );
    // s2 and s3 have executions: retired, not deleted. s4 had none: deleted.
    for gone in [s2, s3] {
        assert_eq!(
            e.scalar(&format!(
                "SELECT retired_at IS NOT NULL FROM campaign_steps WHERE id = {gone}"
            ))?,
            1
        );
    }
    assert_eq!(
        e.scalar(&format!(
            "SELECT COUNT(*) FROM campaign_steps WHERE id = {s4}"
        ))?,
        0
    );
    // The waiting customer is cancelled with the v3 note; the sent ones stay as they were.
    assert_eq!(
        text_of(
            &e,
            &format!("SELECT status || '/' || error_message FROM campaign_executions WHERE step_id = {s2} AND lead_id = 1")
        )?,
        "CANCELLED/Step removed while editing the campaign"
    );
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM campaign_executions WHERE status = 'SENT'")?,
        2
    );
    // Saving the same steps again changes nothing but the campaign row.
    let again = json!({
        "op": "campaigns.saveUnifiedCampaign",
        "campaign": campaign_json(json!(c), "Moi", "PAUSED"),
        "steps": live.iter().enumerate().map(|(i, id)| step_json(json!(id), i64::try_from(i).unwrap_or(0) + 1, "x")).collect::<Vec<_>>(),
    });
    assert_eq!(e.call(again)?, json!({"ok": c}));
    assert_eq!(live_step_ids(&e, c)?, live);
    Ok(())
}

#[test]
fn save_edit_plan_errors_and_failures_leave_everything_as_it_was() -> Res<()> {
    let e = env("uni-save-errors")?;
    let c = seed_unified(&e, "Cu", "DRAFT")?;
    let other = seed_unified(&e, "Khac", "DRAFT")?;
    let s1 = seed_step(&e, c, 1, "zalo", false)?;
    let foreign = seed_step(&e, other, 1, "zalo", false)?;
    let save = |cid: i64, steps: Vec<Value>| {
        e.call(json!({
            "op": "campaigns.saveUnifiedCampaign",
            "campaign": campaign_json(json!(cid), "Moi", "ACTIVE"),
            "steps": steps,
        }))
    };
    assert_eq!(err_of(&save(9999, vec![])?), "Campaign 9999 not found");
    assert_eq!(
        err_of(&save(c, vec![step_json(json!(foreign), 1, "x")])?),
        format!("Invalid step id {foreign}: it is not a step of campaign {c}")
    );
    assert_eq!(
        err_of(&save(
            c,
            vec![step_json(json!(s1), 1, "x"), step_json(json!(s1), 2, "y")]
        )?),
        format!("Invalid steps: step id {s1} appears twice")
    );
    // A step that points at a template that does not exist fails the whole save.
    let mut bad = step_json(Value::Null, 2, "y");
    if let Some(o) = bad.as_object_mut() {
        o.insert("template_id".into(), json!(987_654));
    }
    let failed = match e.raw(json!({
        "op": "campaigns.saveUnifiedCampaign",
        "campaign": campaign_json(json!(c), "Moi", "ACTIVE"),
        "steps": [step_json(json!(s1), 1, "sua"), bad],
    }))? {
        Call::Ok(b) => serde_json::from_slice::<Value>(&b)?.get("err").is_some(),
        _ => true,
    };
    assert!(failed);
    assert_eq!(
        text_of(&e, &format!("SELECT name FROM campaigns WHERE id = {c}"))?,
        "Cu"
    );
    assert_eq!(
        text_of(
            &e,
            &format!("SELECT template_content FROM campaign_steps WHERE id = {s1}")
        )?,
        "noi dung 1"
    );
    assert_eq!(live_step_ids(&e, c)?, [s1]);
    // The other campaign was never touched.
    assert_eq!(live_step_ids(&e, other)?, [foreign]);
    Ok(())
}

#[test]
fn create_whatsapp_campaign_inserts_a_draft_with_the_v3_defaults() -> Res<()> {
    let e = env("wa-create")?;
    let r = e.call(json!({
        "op":"campaigns.createWhatsappCampaign","name":"  Tet  ","assigned_account_ids":[3,4]
    }))?;
    let id = ok_of(&r)?.as_i64().ok_or("id")?;
    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":id}))?;
    let c = ok_of(&r)?;
    assert_eq!(c["name"], json!("Tet"));
    assert_eq!(c["status"], json!("draft"));
    assert_eq!(c["assigned_account_ids"], json!([3, 4]));
    assert_eq!(c["template_id"], Value::Null);
    assert_eq!(c["rate_limit_min_delay_secs"], json!(8));
    assert_eq!(c["rate_limit_max_delay_secs"], json!(20));
    assert_eq!(c["burst_limit_per_batch"], json!(25));
    assert_eq!(c["burst_pause_secs"], json!(60));
    assert_eq!(c["quiet_hours_enabled"], json!(true));
    assert_eq!(c["quiet_hours_start"], json!("22:00"));
    assert_eq!(c["quiet_hours_end"], json!("07:30"));
    assert_eq!(c["timezone"], json!("Asia/Ho_Chi_Minh"));
    assert_eq!(c["total_recipients"], json!(0));

    let r = e.call(json!({
        "op":"campaigns.createWhatsappCampaign","name":"B","assigned_account_ids":[1],
        "template_id":9,"rate_limit_min_delay_secs":0,"rate_limit_max_delay_secs":5,
        "burst_limit_per_batch":2,"burst_pause_secs":3,"quiet_hours_enabled":false,
        "quiet_hours_start":"21:00","quiet_hours_end":"06:00","timezone":"UTC"
    }))?;
    let id = ok_of(&r)?.as_i64().ok_or("id")?;
    let r = e.call(json!({"op":"campaigns.whatsappCampaign","id":id}))?;
    let c = ok_of(&r)?;
    assert_eq!(c["template_id"], json!(9));
    assert_eq!(c["rate_limit_min_delay_secs"], json!(0));
    assert_eq!(c["rate_limit_max_delay_secs"], json!(5));
    assert_eq!(c["burst_limit_per_batch"], json!(2));
    assert_eq!(c["burst_pause_secs"], json!(3));
    assert_eq!(c["quiet_hours_enabled"], json!(false));
    assert_eq!(c["quiet_hours_start"], json!("21:00"));
    assert_eq!(c["quiet_hours_end"], json!("06:00"));
    assert_eq!(c["timezone"], json!("UTC"));
    Ok(())
}

#[test]
fn create_whatsapp_campaign_refuses_what_v3_refuses_and_writes_nothing() -> Res<()> {
    let e = env("wa-create-bad")?;
    let no_account = "Invalid campaign: at least one WhatsApp account is required; connect an account and assign it to the campaign";
    let bad_delays = "Invalid rate limit delays: min_delay must be non-negative and <= max_delay";
    let cases = [
        (
            json!({"name":"   ","assigned_account_ids":[1]}),
            "Invalid campaign: name must not be empty",
        ),
        (json!({"name":"A","assigned_account_ids":[]}), no_account),
        (json!({"name":"A","assigned_account_ids":[0]}), no_account),
        (
            json!({"name":"A","assigned_account_ids":[1],"rate_limit_min_delay_secs":-1}),
            bad_delays,
        ),
        (
            json!({"name":"A","assigned_account_ids":[1],
                   "rate_limit_min_delay_secs":9,"rate_limit_max_delay_secs":8}),
            bad_delays,
        ),
        // the defaults count: a minimum above the default maximum (20) is refused
        (
            json!({"name":"A","assigned_account_ids":[1],"rate_limit_min_delay_secs":21}),
            bad_delays,
        ),
    ];
    for (mut req, want) in cases {
        if let Some(o) = req.as_object_mut() {
            o.insert("op".into(), json!("campaigns.createWhatsappCampaign"));
        }
        let r = e.call(req.clone())?;
        assert_eq!(err_of(&r), want, "{req}");
    }
    // a wrong-typed request is rejected before any write
    for req in [
        json!({"op":"campaigns.createWhatsappCampaign","assigned_account_ids":[1]}),
        json!({"op":"campaigns.createWhatsappCampaign","name":"A"}),
        json!({"op":"campaigns.createWhatsappCampaign","name":"A","assigned_account_ids":"1"}),
        json!({"op":"campaigns.createWhatsappCampaign","name":"A","assigned_account_ids":["x"]}),
        json!({"op":"campaigns.createWhatsappCampaign","name":"A","assigned_account_ids":[1],"quiet_hours_enabled":"yes"}),
        json!({"op":"campaigns.createWhatsappCampaign","name":"A","assigned_account_ids":[1],"burst_pause_secs":-1}),
    ] {
        assert!(!matches!(e.raw(req.clone())?, Call::Ok(_)), "{req}");
    }
    assert_eq!(
        e.scalar("SELECT COUNT(*) FROM whatsapp_outreach_campaigns")?,
        0
    );
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// campaigns.populateWhatsappCampaignRecipients (RS-V4 #176 slice 3).
// ---------------------------------------------------------------------------------------------

/// Populates campaign `cid` with `recipients` (and the optional campaign-wide `template`).
fn populate(e: &Env, cid: i64, recipients: &Value, template: Option<&str>) -> Res<Value> {
    e.call(json!({
        "op": "campaigns.populateWhatsappCampaignRecipients",
        "campaign_id": cid,
        "recipients": recipients,
        "template": template,
    }))
}

/// The rendered text stored for the recipient typed as `raw`.
fn rendered(e: &Env, cid: i64, raw: &str) -> Res<String> {
    text_of(
        e,
        &format!(
            "SELECT COALESCE(rendered_text, '<null>') FROM whatsapp_campaign_recipients \
             WHERE campaign_id = {cid} AND recipient_phone_raw = '{raw}'"
        ),
    )
}

/// v3 `render_template` + `parse_spintax` parity: `[token]` substitution (keys and tokens trimmed
/// and compared without case), unknown tokens kept, `{a|b|c}` nested to three levels, broken
/// braces and brackets kept as written.
#[test]
fn populate_renders_like_v3() -> Res<()> {
    let e = env("pop-render")?;
    let cid = seed_campaign(&e, "P", "draft", "[1]", 0)?;
    let vars = json!({"Name": "An", " City ": "Hue", "x": "{p|q}"});
    // (template, every text the renderer may produce)
    let cases: Vec<(&str, Vec<&str>)> = vec![
        ("Chào [ name ]!", vec!["Chào An!"]),
        ("[CITY] [unknown] [name", vec!["Hue [unknown] [name"]),
        ("[na\nme] [name]", vec!["[na\nme] An"]),
        ("{Hi|Hello} [name]", vec!["Hi An", "Hello An"]),
        ("{a|{b|{c|d}}}", vec!["a", "b", "c", "d"]),
        (
            "x {1|{2|{3|4}|5}|6} y",
            vec!["x 1 y", "x 2 y", "x 3 y", "x 4 y", "x 5 y", "x 6 y"],
        ),
        ("Hello {world", vec!["Hello {world"]),
        ("}{", vec!["}{"]),
        ("{A|{B|C}", vec!["{A|B", "{A|C"]),
        ("{|}", vec![""]),
        ("{}", vec![""]),
        ("[x]", vec!["p", "q"]),
        ("", vec![""]),
    ];
    let mut rows = Vec::new();
    for (i, (tpl, _)) in cases.iter().enumerate() {
        rows.push(json!({
            "lead_id": null,
            "recipient_phone_raw": format!("09012345{i:02}"),
            "template": tpl,
            "lead_vars": vars,
        }));
    }
    let r = populate(&e, cid, &json!(rows), None)?;
    assert_eq!(ok_of(&r)?, &json!(cases.len()), "{r}");
    for (i, (tpl, allowed)) in cases.iter().enumerate() {
        let got = rendered(&e, cid, &format!("09012345{i:02}"))?;
        assert!(
            allowed.contains(&got.as_str()),
            "{tpl:?} -> {got:?}, want one of {allowed:?}"
        );
    }
    Ok(())
}

/// The same campaign and recipient render the same text: no random source, so a retry (after the
/// rows are gone) gives the same message.
#[test]
fn populate_is_deterministic() -> Res<()> {
    let e = env("pop-det")?;
    let cid = seed_campaign(&e, "P", "draft", "[1]", 0)?;
    let tpl =
        "{a|b|c|d|e|f|g|h}{a|b|c|d|e|f|g|h}{a|b|c|d|e|f|g|h}{a|b|c|d|e|f|g|h}{a|b|c|d|e|f|g|h}";
    let rows: Vec<Value> = (0..6)
        .map(|i| json!({"recipient_phone_raw": format!("09012346{i:02}"), "template": tpl}))
        .collect();
    let read = |e: &Env| -> Res<Vec<String>> {
        (0..6)
            .map(|i| rendered(e, cid, &format!("09012346{i:02}")))
            .collect()
    };
    populate(&e, cid, &json!(rows), None)?;
    let first = read(&e)?;
    e.sql("DELETE FROM whatsapp_campaign_recipients")?;
    populate(&e, cid, &json!(rows), None)?;
    assert_eq!(read(&e)?, first);
    // the choice varies between recipients and between campaigns
    assert!(
        first
            .first()
            .is_some_and(|head| first.iter().any(|t| t != head)),
        "{first:?}"
    );
    let other = seed_campaign(&e, "Q", "draft", "[1]", 0)?;
    populate(&e, other, &json!(rows), None)?;
    let second: Vec<String> = (0..6)
        .map(|i| rendered(&e, other, &format!("09012346{i:02}")))
        .collect::<Res<_>>()?;
    assert_ne!(second, first);
    Ok(())
}

/// Phones, suppression, the campaign-wide template, duplicates and the counters.
#[test]
fn populate_checks_phones_suppression_and_refreshes_counters() -> Res<()> {
    let e = env("pop-rows")?;
    let cid = seed_campaign(&e, "P", "queued", "[1]", 0)?;
    seed_lead(&e, 7, "0900000007")?;
    e.sql(
        "INSERT INTO contact_suppression_list (channel, phone_or_email, reason, source, created_at) VALUES \
         ('whatsapp', '+84901111111', 'opt_out', 't', '2026-01-01T00:00:00Z'), \
         ('whatsapp', '+84902222222', 'user_suppressed', 't', '2026-01-01T00:00:00Z'), \
         ('zalo', '+84903333333', 'other_channel', 't', '2026-01-01T00:00:00Z')",
    )?;
    let rows = json!([
        {"lead_id": 7, "recipient_phone_raw": "0900000007"},
        {"recipient_phone_raw": "abc"},
        {"recipient_phone_raw": " 0901111111 ", "template": "own"},
        {"recipient_phone_raw": "0902222222"},
        {"recipient_phone_raw": "0903333333", "lead_vars": null},
        // the same phone again: the unique key ignores it
        {"recipient_phone_raw": "0900000007"},
    ]);
    let r = populate(&e, cid, &json!([]), None)?;
    assert_eq!(ok_of(&r)?, &json!(0), "{r}");
    let r = populate(&e, cid, &rows, Some("Xin chào"))?;
    assert_eq!(ok_of(&r)?, &json!(5), "{r}");

    let q = |sql: &str| text_of(&e, &format!("{sql} AND campaign_id = {cid}"));
    assert_eq!(
        q("SELECT status || '/' || COALESCE(skip_reason,'-') || '/' || COALESCE(rendered_text,'-') \
           FROM whatsapp_campaign_recipients WHERE recipient_phone_raw = '0900000007'")?,
        "pending/-/Xin chào"
    );
    assert_eq!(
        q(
            "SELECT status || '/' || skip_reason || '/' || recipient_phone_e164 || '/' || \
           COALESCE(rendered_text,'-') || '/' || recipient_jid \
           FROM whatsapp_campaign_recipients WHERE recipient_phone_raw = 'abc'"
        )?,
        "skipped/invalid_phone_number/invalid_abc/-/@s.whatsapp.net"
    );
    assert_eq!(
        q(
            "SELECT status || '/' || skip_reason || '/' || COALESCE(rendered_text,'-') \
           FROM whatsapp_campaign_recipients WHERE recipient_phone_raw = ' 0901111111 '"
        )?,
        "skipped/opt_out_suppressed/-"
    );
    assert_eq!(
        q("SELECT status || '/' || skip_reason \
           FROM whatsapp_campaign_recipients WHERE recipient_phone_raw = '0902222222'")?,
        "skipped/user_suppressed"
    );
    // another channel's suppression does not count
    assert_eq!(
        q("SELECT status FROM whatsapp_campaign_recipients WHERE recipient_phone_raw = '0903333333'")?,
        "pending"
    );
    let c = e.call(json!({"op":"campaigns.whatsappCampaign","id":cid}))?;
    let c = ok_of(&c)?;
    assert_eq!(c["total_recipients"], json!(5));
    assert_eq!(c["skipped_count"], json!(3));
    // pending recipients remain, so a queued campaign stays queued
    assert_eq!(c["status"], json!("queued"));
    assert_eq!(c["completed_at"], Value::Null);
    Ok(())
}

/// A running campaign whose last active recipient is skipped completes, as in v3.
#[test]
fn populate_completes_a_running_campaign_without_active_recipients() -> Res<()> {
    let e = env("pop-done")?;
    let cid = seed_campaign(&e, "P", "running", "[1]", 0)?;
    seed_recipient(&e, cid, "84900000001", "sent")?;
    e.sql(&format!(
        "UPDATE whatsapp_outreach_campaigns SET total_recipients = 1 WHERE id = {cid}"
    ))?;
    let r = populate(&e, cid, &json!([{"recipient_phone_raw": "abc"}]), None)?;
    assert_eq!(ok_of(&r)?, &json!(1), "{r}");
    let c = e.call(json!({"op":"campaigns.whatsappCampaign","id":cid}))?;
    let c = ok_of(&c)?;
    assert_eq!(c["status"], json!("completed"));
    assert_eq!(c["total_recipients"], json!(2));
    assert_eq!(c["sent_count"], json!(1));
    assert_eq!(c["skipped_count"], json!(1));
    assert!(c["completed_at"].is_string(), "{c}");
    Ok(())
}

/// Depth and length limits answer a coded error, and nothing of the request is written.
#[test]
fn populate_limits_are_coded_errors_and_roll_back() -> Res<()> {
    let e = env("pop-limits")?;
    let cid = seed_campaign(&e, "P", "draft", "[1]", 0)?;
    let ok_row = json!({"recipient_phone_raw": "0901234500", "template": "ok"});
    let big = "x".repeat(8193);
    let fat = "y".repeat(5000);
    let cases = [
        ("{{{{{{{{{a}}}}}}}}}", json!(null), "template_too_deep"),
        (
            "[a]",
            json!({"a": "{{{{{{{{{x}}}}}}}}}"}),
            "template_too_deep",
        ),
        (big.as_str(), json!(null), "template_too_long"),
        ("[a][a]", json!({"a": fat}), "template_too_long"),
    ];
    for (tpl, vars, want) in cases {
        let rows = json!([ok_row, {"recipient_phone_raw": "0901234501", "template": tpl, "lead_vars": vars}]);
        let r = populate(&e, cid, &rows, None)?;
        assert_eq!(err_of(&r), want, "{tpl:.20}");
        assert_eq!(
            e.scalar("SELECT COUNT(*) FROM whatsapp_campaign_recipients")?,
            0,
            "{want}"
        );
    }
    // eight levels still render
    let r = populate(
        &e,
        cid,
        &json!([{"recipient_phone_raw": "0901234502", "template": "{{{{{{{{a}}}}}}}}"}]),
        None,
    )?;
    assert_eq!(ok_of(&r)?, &json!(1), "{r}");
    assert_eq!(rendered(&e, cid, "0901234502")?, "a");
    Ok(())
}

/// A wrong-typed request is a `-100` before any write.
#[test]
fn populate_rejects_wrong_types() -> Res<()> {
    let e = env("pop-types")?;
    let cid = seed_campaign(&e, "P", "draft", "[1]", 0)?;
    let good = json!({"recipient_phone_raw": "0901234500"});
    let op = "campaigns.populateWhatsappCampaignRecipients";
    let cases = [
        json!({"op":op,"recipients":[good]}),
        json!({"op":op,"campaign_id":cid}),
        json!({"op":op,"campaign_id":cid,"recipients":"x"}),
        json!({"op":op,"campaign_id":cid,"recipients":[good, 5]}),
        json!({"op":op,"campaign_id":cid,"recipients":[good, {"lead_id":1}]}),
        json!({"op":op,"campaign_id":cid,"recipients":[good, {"recipient_phone_raw":1}]}),
        json!({"op":op,"campaign_id":cid,"recipients":[good, {"recipient_phone_raw":"0901234501","template":3}]}),
        json!({"op":op,"campaign_id":cid,"recipients":[good, {"recipient_phone_raw":"0901234501","lead_vars":[]}]}),
        // a non-string variable is found while rendering: rolled back
        json!({"op":op,"campaign_id":cid,"recipients":[good, {"recipient_phone_raw":"0901234501","lead_vars":{"a":1}}]}),
        json!({"op":op,"campaign_id":cid,"recipients":[good],"template":5}),
    ];
    for req in cases {
        assert!(
            matches!(
                e.raw(req.clone())?,
                Call::Status(-100) | Call::AppError(-100)
            ),
            "{req}"
        );
        assert_eq!(
            e.scalar("SELECT COUNT(*) FROM whatsapp_campaign_recipients")?,
            0,
            "{req}"
        );
    }
    Ok(())
}
