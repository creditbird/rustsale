//! RS-V4 #170 (W1-rul): the CRM core operations of the `db` module against a real SQLite file:
//! deals, activities, categories, the lenient lead writers, `leadsMore.delete` and the outreach
//! audience (`leadsMore.outreachPage` / `outreachIds`). One test per area; every operation is hit.

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Value};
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
        Self(std::env::temp_dir().join(format!("rsv4-crm-{tag}-{}.db", std::process::id())))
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
struct Env {
    lib: Loaded,
    t: Tmp,
    h: i64,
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

fn env(tag: &str) -> Res<Env> {
    let lib = image()?.load(&std::env::temp_dir())?;
    let t = Tmp::new(tag);
    let r = raw_call(&lib, true, &json!({"op":"db.open","path":t.path()}))?;
    let Call::Ok(b) = r else {
        return Err(format!("open: {r:?}").into());
    };
    let v: Value = serde_json::from_slice(&b)?;
    let h = v
        .pointer("/ok/h")
        .and_then(Value::as_i64)
        .ok_or("open handle")?;
    Ok(Env { lib, t, h })
}

impl Env {
    /// Calls a `crm` operation (the handle is added to the request).
    fn call(&self, mut req: Value) -> Res<Value> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h));
        }
        match raw_call(&self.lib, false, &req)? {
            Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
            other => Err(format!("{req}: {other:?}").into()),
        }
    }

    /// The raw call result (status codes included).
    fn raw(&self, mut req: Value) -> Res<Call> {
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h));
        }
        raw_call(&self.lib, false, &req)
    }

    /// Runs SQL on a second connection (rows no operation writes yet).
    fn sql(&self, script: &str) -> Res<()> {
        let c = rusqlite::Connection::open(&self.t.0)?;
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        c.execute_batch(script)?;
        Ok(())
    }

    /// New lead through `leads.add`; returns its id.
    fn lead(&self, name: &str, phone: &str, email: &str) -> Res<i64> {
        let r = self.call(json!({"op":"leads.add","name":name,"phone":phone,"email":email}))?;
        r.get("ok")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("leads.add: {r}").into())
    }
}

fn ids(v: &Value, ptr: &str) -> Res<Vec<i64>> {
    Ok(v.pointer(ptr)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("no array at {ptr}: {v}"))?
        .iter()
        .filter_map(|x| x.as_i64().or_else(|| x.get("id").and_then(Value::as_i64)))
        .collect())
}

fn err_of(v: &Value) -> &str {
    v.get("err").and_then(Value::as_str).unwrap_or("")
}

#[test]
fn deals_create_list_stage_delete() -> Res<()> {
    let e = env("deals")?;
    let lead = e.lead("An", "0912345678", "an@x.vn")?;
    let d = e.call(
        json!({"op":"deals.create","leadId":lead,"title":"T1","value":1250.5,"stage":"Proposal"}),
    )?;
    assert_eq!(d.pointer("/ok/title"), Some(&json!("T1")), "{d}");
    assert_eq!(d.pointer("/ok/lead_id"), Some(&json!(lead)));
    assert_eq!(d.pointer("/ok/stage"), Some(&json!("Proposal")));
    assert_eq!(d.pointer("/ok/value"), Some(&json!(1250.5)));
    assert_eq!(d.pointer("/ok/currency"), Some(&json!("VND")));
    let at = d
        .pointer("/ok/created_at")
        .and_then(Value::as_str)
        .ok_or("created_at")?;
    assert!(at.ends_with("+00:00") && at.len() >= 25, "{at}");
    let id = d.pointer("/ok/id").and_then(Value::as_i64).ok_or("id")?;
    // USD and a default value.
    let d2 = e.call(
        json!({"op":"deals.create","leadId":lead,"title":"T2","stage":"New","currency":"usd"}),
    )?;
    assert_eq!(d2.pointer("/ok/currency"), Some(&json!("USD")), "{d2}");
    assert_eq!(d2.pointer("/ok/value"), Some(&json!(0.0)), "{d2}");
    // An invalid currency and a missing lead are domain errors.
    let bad = e.call(
        json!({"op":"deals.create","leadId":lead,"title":"T3","stage":"New","currency":"EUR"}),
    )?;
    assert!(
        err_of(&bad).contains("EUR") || err_of(&bad).contains("VND"),
        "{bad}"
    );
    let none = e.call(json!({"op":"deals.create","leadId":9999,"title":"T","stage":"New"}))?;
    assert_eq!(none, json!({"err":"lead 9999 not found"}));
    // List: bare array, id order.
    let l = e.call(json!({"op":"deals.list"}))?;
    assert_eq!(ids(&l, "/ok")?.len(), 2, "{l}");
    // Stage update and delete.
    let u = e.call(json!({"op":"deals.updateStage","id":id,"stage":"Won"}))?;
    assert_eq!(u, json!({"ok": true}));
    let l = e.call(json!({"op":"deals.list"}))?;
    assert_eq!(l.pointer("/ok/0/stage"), Some(&json!("Won")), "{l}");
    let miss = e.call(json!({"op":"deals.updateStage","id":777,"stage":"Won"}))?;
    assert_eq!(miss, json!({"err":"deal 777 not found"}));
    assert_eq!(
        e.call(json!({"op":"deals.delete","id":id}))?,
        json!({"ok": true})
    );
    // A missing deal is not an error.
    assert_eq!(
        e.call(json!({"op":"deals.delete","id":id}))?,
        json!({"ok": true})
    );
    assert_eq!(ids(&e.call(json!({"op":"deals.list"}))?, "/ok")?.len(), 1);
    // Type errors are protocol errors, not domain errors.
    assert_eq!(
        e.raw(json!({"op":"deals.create","leadId":"x","title":"T","stage":"S"}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"deals.create","leadId":lead,"title":"T","stage":"S","value":"1"}))?,
        Call::AppError(-100)
    );
    Ok(())
}

#[test]
fn lists_page_with_after_id_and_limit() -> Res<()> {
    let e = env("paging")?;
    let lead = e.lead("An", "", "")?;
    for i in 0..5 {
        e.call(json!({"op":"deals.create","leadId":lead,"title":format!("D{i}"),"stage":"New"}))?;
        e.call(json!({"op":"leadsMore.addActivity","leadId":lead,"activityType":"note","content":format!("c{i}")}))?;
        e.call(json!({"op":"categories.create","name":format!("Cat{i}")}))?;
    }
    for (op, extra) in [
        ("deals.list", json!({})),
        ("leadsMore.list", json!({})),
        ("leadsMore.activities", json!({"leadId":lead})),
        ("categories.list", json!({})),
    ] {
        let all = e.call(merge(json!({"op":op}), &extra))?;
        let all = ids(&all, "/ok")?;
        assert!(!all.is_empty(), "{op}");
        // Pages of 2 follow the full list exactly.
        let mut got: Vec<i64> = Vec::new();
        let mut after: Option<i64> = None;
        for _ in 0..10 {
            let mut req = merge(json!({"op":op,"limit":2}), &extra);
            if let (Some(a), Some(o)) = (after, req.as_object_mut()) {
                o.insert("afterId".into(), json!(a));
            }
            let page = ids(&e.call(req)?, "/ok")?;
            assert!(page.len() <= 2, "{op}");
            if page.is_empty() {
                break;
            }
            after = page.last().copied();
            got.extend(page);
        }
        assert_eq!(got, all, "{op}");
        // limit 0 is unlimited.
        let z = e.call(merge(json!({"op":op,"limit":0}), &extra))?;
        assert_eq!(ids(&z, "/ok")?, all, "{op}");
    }
    // A negative or fractional-type limit is a protocol error.
    assert_eq!(
        e.raw(json!({"op":"deals.list","limit":-1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"deals.list","afterId":"x"}))?,
        Call::AppError(-100)
    );
    Ok(())
}

fn merge(mut a: Value, b: &Value) -> Value {
    if let (Some(x), Some(y)) = (a.as_object_mut(), b.as_object()) {
        for (k, v) in y {
            x.insert(k.clone(), v.clone());
        }
    }
    a
}

#[test]
fn categories_lifecycle() -> Res<()> {
    let e = env("cats")?;
    let l1 = e.lead("An", "", "")?;
    let l2 = e.lead("Binh", "", "")?;
    let l3 = e.lead("Cuong", "", "")?;
    let empty = e.call(json!({"op":"categories.create","name":"   "}))?;
    assert_eq!(empty, json!({"err":"Category name cannot be empty"}));
    let c1 = e.call(json!({"op":"categories.create","name":"Zeta"}))?;
    let c1 = c1.get("ok").and_then(Value::as_i64).ok_or("c1")?;
    let c2 = e.call(json!({"op":"categories.create","name":"alpha"}))?;
    let c2 = c2.get("ok").and_then(Value::as_i64).ok_or("c2")?;
    // The name is stored untrimmed (v3), and a duplicate is a database error.
    let dup = e.call(json!({"op":"categories.create","name":"Zeta"}))?;
    assert!(err_of(&dup).starts_with("Database error: "), "{dup}");
    assert!(err_of(&dup).contains("UNIQUE"), "{dup}");
    let list = e.call(json!({"op":"categories.list"}))?;
    assert_eq!(list.pointer("/ok/0/name"), Some(&json!("Zeta")), "{list}");
    // Leads: add, re-add (idempotent), empty array, wrong type, unknown lead.
    assert_eq!(
        e.call(json!({"op":"categories.addLeads","leadIds":[l1,l2],"categoryId":c1}))?,
        json!({"ok": true})
    );
    assert_eq!(
        e.call(json!({"op":"categories.addLeads","leadIds":[l2,l3],"categoryId":c1}))?,
        json!({"ok": true})
    );
    assert_eq!(
        e.call(json!({"op":"categories.addLeads","leadIds":[],"categoryId":c1}))?,
        json!({"ok": true})
    );
    assert_eq!(
        e.raw(json!({"op":"categories.addLeads","leadIds":"1","categoryId":c1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"categories.addLeads","leadIds":[1,"x"],"categoryId":c1}))?,
        Call::AppError(-100)
    );
    let fk = e.call(json!({"op":"categories.addLeads","leadIds":[l1,9999],"categoryId":c2}))?;
    assert!(err_of(&fk).starts_with("Database error: "), "{fk}");
    // The failed statement was atomic: l1 is not in c2.
    assert!(ids(
        &e.call(json!({"op":"categories.leads","categoryId":c2}))?,
        "/ok"
    )?
    .is_empty());
    let mut members = ids(
        &e.call(json!({"op":"categories.leads","categoryId":c1}))?,
        "/ok",
    )?;
    members.sort_unstable();
    assert_eq!(members, vec![l1, l2, l3]);
    // forLead: ordered by lower(name): alpha before Zeta.
    e.call(json!({"op":"categories.addLeads","leadIds":[l1],"categoryId":c2}))?;
    let fl = e.call(json!({"op":"categories.forLead","leadId":l1}))?;
    assert_eq!(fl.pointer("/ok/0/name"), Some(&json!("alpha")), "{fl}");
    assert_eq!(fl.pointer("/ok/1/name"), Some(&json!("Zeta")), "{fl}");
    // Remove, delete (cascades), missing category.
    assert_eq!(
        e.call(json!({"op":"categories.removeLeads","leadIds":[l1,l2],"categoryId":c1}))?,
        json!({"ok": true})
    );
    assert_eq!(
        ids(
            &e.call(json!({"op":"categories.leads","categoryId":c1}))?,
            "/ok"
        )?,
        vec![l3]
    );
    assert_eq!(
        e.call(json!({"op":"categories.delete","id":c1}))?,
        json!({"ok": true})
    );
    assert_eq!(
        e.call(json!({"op":"categories.delete","id":c1}))?,
        json!({"err": format!("category {c1} not found")})
    );
    assert!(ids(
        &e.call(json!({"op":"categories.forLead","leadId":l3}))?,
        "/ok"
    )?
    .is_empty());
    // `leads.categories` is the same operation as `categories.list`.
    assert_eq!(
        e.call(json!({"op":"leads.categories"}))?,
        e.call(json!({"op":"categories.list"}))?
    );
    Ok(())
}

#[test]
fn activities_add_list_recent_and_delete_lead() -> Res<()> {
    let e = env("acts")?;
    let a = e.lead("An", "", "")?;
    let b = e.lead("Binh", "", "")?;
    for (lead, kind, who) in [(a, "call", "Lan"), (a, "note", ""), (b, "email", "Mai")] {
        let r = e.call(json!({"op":"leadsMore.addActivity","leadId":lead,"activityType":kind,"content":format!("{kind} x"),"performedBy":who}))?;
        assert_eq!(r, json!({"ok": true}), "{r}");
    }
    // `last_activity` of the lead moved to the activity time.
    let got = e.call(json!({"op":"leads.get","id":a}))?;
    let last = got
        .pointer("/ok/last_activity")
        .and_then(Value::as_str)
        .ok_or("last_activity")?;
    assert!(last.ends_with('Z') && last.len() == 20, "{last}");
    let acts = e.call(json!({"op":"leadsMore.activities","leadId":a}))?;
    assert_eq!(ids(&acts, "/ok")?.len(), 2, "{acts}");
    assert_eq!(acts.pointer("/ok/0/activity_type"), Some(&json!("call")));
    assert_eq!(acts.pointer("/ok/0/performed_by"), Some(&json!("Lan")));
    assert_eq!(acts.pointer("/ok/1/performed_by"), Some(&json!("")));
    // Recent: newest first, default 10, explicit limit, beforeId.
    let rec = e.call(json!({"op":"leadsMore.recentActivities"}))?;
    let all = ids(&rec, "/ok")?;
    assert_eq!(all.len(), 3);
    assert!(all.windows(2).all(|w| w.first() > w.get(1)), "{all:?}");
    let two = ids(
        &e.call(json!({"op":"leadsMore.recentActivities","limit":2}))?,
        "/ok",
    )?;
    assert_eq!(two, all.iter().copied().take(2).collect::<Vec<_>>());
    let before = ids(
        &e.call(
            json!({"op":"leadsMore.recentActivities","limit":5,"beforeId":all.get(1).copied()}),
        )?,
        "/ok",
    )?;
    assert_eq!(before, all.iter().copied().skip(2).collect::<Vec<_>>());
    // A missing lead fails and leaves no row behind (one transaction).
    let miss = e.call(
        json!({"op":"leadsMore.addActivity","leadId":9999,"activityType":"x","content":"y"}),
    )?;
    assert!(
        err_of(&miss).starts_with("Database query error: "),
        "{miss}"
    );
    assert_eq!(
        ids(
            &e.call(json!({"op":"leadsMore.recentActivities","limit":50}))?,
            "/ok"
        )?
        .len(),
        3
    );
    // The connection is usable after the failure (no open transaction).
    assert_eq!(
        e.call(json!({"op":"leadsMore.addActivity","leadId":b,"activityType":"n","content":"z"}))?,
        json!({"ok": true})
    );
    // Delete a lead with activities and a deal; a missing lead is a domain error.
    e.call(json!({"op":"deals.create","leadId":a,"title":"D","stage":"New"}))?;
    assert_eq!(
        e.call(json!({"op":"leadsMore.delete","id":a}))?,
        json!({"ok": true})
    );
    assert_eq!(
        e.call(json!({"op":"leadsMore.delete","id":a}))?,
        json!({"err": format!("lead {a} not found")})
    );
    assert!(ids(&e.call(json!({"op":"deals.list"}))?, "/ok")?.is_empty());
    assert!(ids(
        &e.call(json!({"op":"leadsMore.activities","leadId":a}))?,
        "/ok"
    )?
    .is_empty());
    assert_eq!(
        e.call(json!({"op":"leads.get","id":a}))?
            .get("err")
            .and_then(Value::as_str),
        Some("Database query error: Query returned no rows"),
        "leads.get keeps the v3 message for a missing lead"
    );
    Ok(())
}

#[test]
fn lenient_lead_writers_and_aliases() -> Res<()> {
    let e = env("lenient")?;
    // Defaults: status New, value 0, empty strings.
    let id = e.lead("Minimal", "", "")?;
    let got = e.call(json!({"op":"leads.details","id":id}))?;
    assert_eq!(got.pointer("/ok/status"), Some(&json!("New")), "{got}");
    assert_eq!(got.pointer("/ok/value"), Some(&json!(0.0)));
    assert_eq!(got.pointer("/ok/currency"), Some(&json!("VND")));
    assert_eq!(got, e.call(json!({"op":"leads.get","id":id}))?);
    // Full add; the key columns make it searchable (leads.page uses them).
    let r = e.call(json!({"op":"leads.add","name":"Đặng Văn An","company":"Đại Phát","status":"Hot","value":99.5,"owner":"Lan","email":"a@b.vn","phone":"0900000001","about":"x","address":"y","currency":"USD"}))?;
    let id2 = r.get("ok").and_then(Value::as_i64).ok_or("id2")?;
    let page = e.call(json!({"op":"leads.page","query":{"search":"đặng"},"limit":10}))?;
    assert_eq!(page.pointer("/ok/total"), Some(&json!(1)), "{page}");
    // leadsMore.update: lenient fields, keeps the key columns in sync.
    let u = e.call(json!({"op":"leadsMore.update","id":id2,"name":"Trần Bình","value":5}))?;
    assert_eq!(u, json!({"ok": true}), "{u}");
    let got = e.call(json!({"op":"leads.get","id":id2}))?;
    assert_eq!(got.pointer("/ok/name"), Some(&json!("Trần Bình")), "{got}");
    assert_eq!(got.pointer("/ok/company"), Some(&json!("")));
    assert_eq!(
        got.pointer("/ok/currency"),
        Some(&json!("USD")),
        "currency is kept"
    );
    let page = e.call(json!({"op":"leads.page","query":{"search":"trần"},"limit":10}))?;
    assert_eq!(page.pointer("/ok/total"), Some(&json!(1)), "{page}");
    let page = e.call(json!({"op":"leads.page","query":{"search":"đặng"},"limit":10}))?;
    assert_eq!(page.pointer("/ok/total"), Some(&json!(0)), "{page}");
    let miss = e.call(json!({"op":"leadsMore.update","id":9999,"name":"x"}))?;
    assert_eq!(miss, json!({"err":"lead 9999 not found"}));
    let bad = e.call(json!({"op":"leads.add","name":"x","currency":"EUR"}))?;
    assert!(bad.get("err").is_some(), "{bad}");
    assert_eq!(
        e.raw(json!({"op":"leads.add","name":1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"leads.add","name":"x","phone":5}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"leadsMore.update","name":"x"}))?,
        Call::AppError(-100)
    );
    // leadsMore.list is the lead list in id order.
    let l = e.call(json!({"op":"leadsMore.list"}))?;
    assert_eq!(ids(&l, "/ok")?, vec![id, id2]);
    Ok(())
}

/// Leads for the outreach tests: 1 mobile+email, 2 landline+email, 3 zalo uid only, 4 no `@`.
fn outreach_env(tag: &str) -> Res<(Env, [i64; 4])> {
    let e = env(tag)?;
    let l1 = e.lead("An", "0912345678", "an@x.vn")?;
    let l2 = e.lead("Binh", "0212345678", "binh@x.vn")?;
    let l3 = e.lead("Cuong", "", "")?;
    let l4 = e.lead("Dung", "0987654321", "dung")?;
    e.sql(&format!(
        "UPDATE leads SET zalo_uid = '123456789' WHERE id = {l3}; UPDATE leads SET has_zalo = 0 WHERE id = {l4};"
    ))?;
    Ok((e, [l1, l2, l3, l4]))
}

#[test]
fn outreach_channels_and_filters() -> Res<()> {
    let (e, [l1, l2, l3, l4]) = outreach_env("outreach")?;
    let ids_of = |req: Value| -> Res<Vec<i64>> {
        ids(
            &e.call(merge(json!({"op":"leadsMore.outreachIds"}), &req))?,
            "/ok",
        )
    };
    // Zalo (default): a Vietnamese mobile or a valid uid; has_zalo = 0 is out. Newest first.
    assert_eq!(ids_of(json!({}))?, vec![l3, l1]);
    assert_eq!(ids_of(json!({"channel":"zalo"}))?, vec![l3, l1]);
    // Email: a plausible address. WhatsApp: any phone.
    assert_eq!(ids_of(json!({"channel":"email"}))?, vec![l2, l1]);
    assert_eq!(ids_of(json!({"channel":"whatsapp"}))?, vec![l4, l2, l1]);
    // Search (name, case-insensitive), mobile-only, excluded ids, before/limit.
    assert_eq!(
        ids_of(json!({"channel":"email","search":"  BINH "}))?,
        vec![l2]
    );
    assert_eq!(
        ids_of(json!({"channel":"email","filterMobileOnly":true}))?,
        vec![l1]
    );
    assert_eq!(ids_of(json!({"excludedLeadIds":[l3]}))?, vec![l1]);
    assert_eq!(ids_of(json!({"beforeId":l3}))?, vec![l1]);
    assert_eq!(ids_of(json!({"limit":1}))?, vec![l3]);
    // Category.
    let c = e.call(json!({"op":"categories.create","name":"VIP"}))?;
    let c = c.get("ok").and_then(Value::as_i64).ok_or("cat")?;
    e.call(json!({"op":"categories.addLeads","leadIds":[l1,l2],"categoryId":c}))?;
    assert_eq!(ids_of(json!({"categoryId":c}))?, vec![l1]);
    assert_eq!(
        ids_of(json!({"categoryId":c,"channel":"email"}))?,
        vec![l2, l1]
    );
    // Domain errors, in the v3 order of checks.
    let r = e.call(json!({"op":"leadsMore.outreachIds","channel":"sms"}))?;
    assert_eq!(
        err_of(&r),
        "Invalid outreach channel 'sms': expected zalo, email or whatsapp"
    );
    let r = e.call(
        json!({"op":"leadsMore.outreachIds","channel":"whatsapp","segmentation":"never_sent"}),
    )?;
    assert_eq!(
        err_of(&r),
        "Invalid segmentation 'never_sent' for the whatsapp channel: only all is supported"
    );
    let r = e.call(json!({"op":"leadsMore.outreachIds","segmentation":"template_success"}))?;
    assert_eq!(err_of(&r), "Template ID is required for success filtering");
    // Type errors.
    for bad in [
        json!({"op":"leadsMore.outreachIds","search":5}),
        json!({"op":"leadsMore.outreachIds","filterMobileOnly":"yes"}),
        json!({"op":"leadsMore.outreachIds","categoryId":"1"}),
        json!({"op":"leadsMore.outreachIds","excludedLeadIds":"1"}),
        json!({"op":"leadsMore.outreachPage","cursor":-1}),
    ] {
        assert_eq!(e.raw(bad.clone())?, Call::AppError(-100), "{bad}");
    }
    Ok(())
}

#[test]
fn outreach_verified_and_unreached_filters() -> Res<()> {
    let (e, [l1, _l2, l3, _l4]) = outreach_env("outreach-verified")?;
    // Seeded before the first outreach read: no stale snapshot can be involved.
    e.sql(&format!(
        "UPDATE leads SET has_zalo = 1, zalo_reached = 1 WHERE id = {l1};"
    ))?;
    let ids_of = |req: Value| -> Res<Vec<i64>> {
        ids(
            &e.call(merge(json!({"op":"leadsMore.outreachIds"}), &req))?,
            "/ok",
        )
    };
    assert_eq!(ids_of(json!({"filterVerifiedZalo":true}))?, vec![l1]);
    assert_eq!(ids_of(json!({"filterUnreached":true}))?, vec![l3]);
    assert_eq!(ids_of(json!({"filterVerifiedZalo":false}))?, vec![l3, l1]);
    Ok(())
}

#[test]
fn reads_see_writes_of_other_connections() -> Res<()> {
    let (e, [l1, _l2, l3, _l4]) = outreach_env("outreach-fresh")?;
    let ids_of = |req: Value| -> Res<Vec<i64>> {
        ids(
            &e.call(merge(json!({"op":"leadsMore.outreachIds"}), &req))?,
            "/ok",
        )
    };
    assert_eq!(ids_of(json!({}))?, vec![l3, l1]);
    assert!(ids_of(json!({"filterVerifiedZalo":true}))?.is_empty());
    e.sql(&format!("UPDATE leads SET has_zalo = 1 WHERE id = {l1};"))?;
    // A finished read must not pin a WAL snapshot of the connection.
    assert_eq!(ids_of(json!({"filterVerifiedZalo":true}))?, vec![l1]);
    Ok(())
}

#[test]
fn outreach_segmentation_uses_the_history_tables() -> Res<()> {
    let (e, [l1, l2, l3, _l4]) = outreach_env("outreach-seg")?;
    let ids_of = |req: Value| -> Res<Vec<i64>> {
        ids(
            &e.call(merge(json!({"op":"leadsMore.outreachIds"}), &req))?,
            "/ok",
        )
    };
    // Zalo history: l1 delivered (template 7), l3 failed last.
    e.sql(&format!(
        "INSERT INTO outreach_templates (id, name, content, created_at) VALUES \
         (7, 't', 'c', '2026-01-01T00:00:00Z'); \
         INSERT INTO email_templates (id, name, subject, content, created_at) VALUES \
         (9, 't', 's', 'c', '2026-01-01T00:00:00Z'); \
         INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at) VALUES \
         (1, 's', 'h', 25, 'u', 'p', 'f@x.vn', 'f', 'none', '2026-01-01T00:00:00Z'); \
         INSERT INTO outreach_history (lead_id, template_id, status, sent_at, session_imei) VALUES \
         ({l1}, 7, 'SUCCESS', '2026-01-01T00:00:00Z', 'i'), \
         ({l3}, 7, 'SUCCESS', '2026-01-01T00:00:00Z', 'i'), \
         ({l3}, 7, 'FAILED', '2026-01-02T00:00:00Z', 'i'); \
         INSERT INTO email_outreach_history (lead_id, template_id, smtp_id, status, sent_at) VALUES \
         ({l2}, 9, 1, 'FAILED', '2026-01-01T00:00:00Z');"
    ))?;
    assert_eq!(
        ids_of(json!({"segmentation":"never_sent"}))?,
        Vec::<i64>::new()
    );
    assert_eq!(ids_of(json!({"segmentation":"last_failed"}))?, vec![l3]);
    assert_eq!(
        ids_of(json!({"segmentation":"template_success","filterTemplateId":7}))?,
        vec![l3, l1]
    );
    assert!(ids_of(json!({"segmentation":"template_success","filterTemplateId":8}))?.is_empty());
    // Email uses its own history: l2 failed there, l1 never emailed.
    assert_eq!(
        ids_of(json!({"channel":"email","segmentation":"never_sent"}))?,
        vec![l1]
    );
    assert_eq!(
        ids_of(json!({"channel":"email","segmentation":"last_failed"}))?,
        vec![l2]
    );
    assert_eq!(
        ids_of(json!({"channel":"email","segmentation":"all"}))?,
        vec![l2, l1]
    );
    // WhatsApp accepts only all.
    assert_eq!(
        ids_of(json!({"channel":"whatsapp","segmentation":"all"}))?.len(),
        3
    );
    Ok(())
}

#[test]
fn outreach_page_total_and_cursor() -> Res<()> {
    let (e, [l1, _l2, l3, _l4]) = outreach_env("outreach-page")?;
    let p = e.call(json!({"op":"leadsMore.outreachPage","limit":1}))?;
    assert_eq!(p.pointer("/ok/total"), Some(&json!(2)), "{p}");
    assert_eq!(ids(&p, "/ok/items")?, vec![l3]);
    assert_eq!(p.pointer("/ok/next_cursor"), Some(&json!(l3)), "{p}");
    assert_eq!(p.pointer("/ok/items/0/name"), Some(&json!("Cuong")));
    let p = e.call(json!({"op":"leadsMore.outreachPage","limit":1,"cursor":l3}))?;
    assert_eq!(p.pointer("/ok/total"), Some(&json!(2)), "{p}");
    assert_eq!(ids(&p, "/ok/items")?, vec![l1]);
    assert_eq!(p.pointer("/ok/next_cursor"), Some(&json!(null)), "{p}");
    // Absent limit: the default page; a limit of 0 is clamped to 1; a big one to 200.
    let p = e.call(json!({"op":"leadsMore.outreachPage"}))?;
    assert_eq!(ids(&p, "/ok/items")?, vec![l3, l1]);
    let p = e.call(json!({"op":"leadsMore.outreachPage","limit":0}))?;
    assert_eq!(ids(&p, "/ok/items")?, vec![l3]);
    let p = e.call(json!({"op":"leadsMore.outreachPage","limit":100000}))?;
    assert_eq!(ids(&p, "/ok/items")?.len(), 2);
    // Email channel and a filter error use the same validation as the ids.
    let p = e.call(json!({"op":"leadsMore.outreachPage","channel":"email"}))?;
    assert_eq!(p.pointer("/ok/total"), Some(&json!(2)), "{p}");
    let r = e.call(json!({"op":"leadsMore.outreachPage","channel":"fax"}))?;
    assert!(
        err_of(&r).starts_with("Invalid outreach channel 'fax'"),
        "{r}"
    );
    Ok(())
}

#[test]
fn big_id_arrays_and_oversize_replies() -> Res<()> {
    let e = env("big")?;
    let c = e.call(json!({"op":"categories.create","name":"Big"}))?;
    let c = c.get("ok").and_then(Value::as_i64).ok_or("cat")?;
    let mut leads = Vec::new();
    for i in 0..300 {
        leads.push(e.lead(&format!("L{i}"), "", "")?);
    }
    assert_eq!(
        e.call(json!({"op":"categories.addLeads","leadIds":leads,"categoryId":c}))?,
        json!({"ok": true})
    );
    assert_eq!(
        ids(
            &e.call(json!({"op":"categories.leads","categoryId":c}))?,
            "/ok"
        )?
        .len(),
        300
    );
    // Excluding every lead leaves nothing.
    let r =
        e.call(json!({"op":"leadsMore.outreachIds","channel":"whatsapp","excludedLeadIds":leads}))?;
    assert!(ids(&r, "/ok")?.is_empty(), "{r}");
    Ok(())
}
