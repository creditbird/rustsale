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

/// Diagnostic for a stale read after an external write: prints which kind of writer is visible to
/// which kind of reader (same-process rusqlite, another process, a second Rul handle).
#[test]
fn reads_see_writes_of_other_connections() -> Res<()> {
    let (e, [l1, _l2, l3, _l4]) = outreach_env("outreach-fresh")?;
    let verified = |e: &Env| -> Res<Vec<i64>> {
        ids(
            &e.call(json!({"op":"leadsMore.outreachIds","filterVerifiedZalo":true}))?,
            "/ok",
        )
    };
    assert_eq!(
        ids(&e.call(json!({"op":"leadsMore.outreachIds"}))?, "/ok")?,
        vec![l3, l1]
    );
    assert!(verified(&e)?.is_empty());
    e.sql(&format!("UPDATE leads SET has_zalo = 1 WHERE id = {l1};"))?;
    let c = rusqlite::Connection::open(&e.t.0)?;
    let raw: Option<i64> = c.query_row("SELECT has_zalo FROM leads WHERE id = ?1", [l1], |r| {
        r.get(0)
    })?;
    let same_handle = verified(&e)?;
    let second = {
        let r = raw_call(&e.lib, true, &json!({"op":"db.open","path":e.t.path()}))?;
        let Call::Ok(b) = r else {
            return Err("second open".into());
        };
        let v: Value = serde_json::from_slice(&b)?;
        let h = v.pointer("/ok/h").and_then(Value::as_i64).ok_or("handle")?;
        let e2 = Env {
            lib: image()?.load(&std::env::temp_dir())?,
            t: Tmp(e.t.0.clone()),
            h,
        };
        let out = verified(&e2);
        std::mem::forget(e2.t);
        out
    };
    let proc = std::process::Command::new("sqlite3")
        .arg(&e.t.0)
        .arg(format!("UPDATE leads SET has_zalo = 1 WHERE id = {l3};"))
        .status()
        .map(|s| s.success());
    let after_proc = verified(&e)?;
    eprintln!(
        "STALE-DIAG rusqlite_sees={raw:?} same_handle={same_handle:?} second_handle={second:?} sqlite3_proc={proc:?} same_handle_after_proc={after_proc:?}"
    );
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
        vec![l2, l1],
        "never_sent means no SUCCESS row; a failed send does not count"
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

fn golden(name: &str) -> Res<Value> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures");
    let mut hits = Vec::new();
    for entry in std::fs::read_dir(&dir)? {
        let p = entry?.path();
        let hit = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(name) && n.ends_with(".json"));
        if hit {
            hits.push(p);
        }
    }
    let p = hits.first().ok_or_else(|| format!("no fixture {name}"))?;
    Ok(serde_json::from_str(&std::fs::read_to_string(p)?)?)
}

fn field(v: &Value, k: &str) -> Value {
    v.get(k).cloned().unwrap_or(Value::Null)
}

/// Deal as the golden fixtures snapshot it (camelCase, `created_at` reduced to a flag).
fn deal_snapshot(d: &Value) -> Value {
    let at = d.get("created_at").and_then(Value::as_str).unwrap_or("");
    json!({
        "id": field(d, "id"),
        "leadId": field(d, "lead_id"),
        "title": field(d, "title"),
        "value": field(d, "value"),
        "stage": field(d, "stage"),
        "currency": field(d, "currency"),
        "createdAtIsRfc3339Utc": at.ends_with("+00:00") && at.contains('T'),
    })
}

/// Replays the legacy golden fixtures `crm_ops_01` (deals) and `crm_ops_02` (categories) on Rul.
#[test]
fn golden_crm_ops_01_deals() -> Res<()> {
    let g = golden("crm_ops_01_")?;
    let (inp, exp) = (field(&g, "input"), field(&g, "expected"));
    let e = env("golden-deals")?;
    for _ in inp
        .get("seededLeads")
        .and_then(Value::as_array)
        .ok_or("seededLeads")?
    {
        e.lead("L", "", "")?;
    }
    let mut created = Vec::new();
    for d in inp
        .get("createDeals")
        .and_then(Value::as_array)
        .ok_or("createDeals")?
    {
        let mut req = json!({"op":"deals.create"});
        for (k, to) in [
            ("leadId", "leadId"),
            ("title", "title"),
            ("value", "value"),
            ("stage", "stage"),
            ("currency", "currency"),
        ] {
            if let Some(o) = req.as_object_mut() {
                o.insert(to.into(), field(d, k));
            }
        }
        let r = e.call(req)?;
        created.push(deal_snapshot(&field(&r, "ok")));
    }
    assert_eq!(created.first(), exp.get("createdVnd"));
    assert_eq!(created.get(1), exp.get("createdUsd"));
    let us = field(&inp, "updateStage");
    let u =
        e.call(json!({"op":"deals.updateStage","id":field(&us,"id"),"stage":field(&us,"stage")}))?;
    assert_eq!(u, json!({"ok": true}));
    let list = |e: &Env| -> Res<Value> {
        let l = e.call(json!({"op":"deals.list"}))?;
        Ok(Value::Array(
            field(&l, "ok")
                .as_array()
                .ok_or("deals")?
                .iter()
                .map(deal_snapshot)
                .collect(),
        ))
    };
    assert_eq!(list(&e)?, field(&exp, "dealsBeforeDelete"));
    let del = e.call(json!({"op":"deals.delete","id":field(&inp,"deleteId")}))?;
    assert_eq!(del, json!({"ok": true}));
    assert_eq!(list(&e)?, field(&exp, "dealsAfterDelete"));
    let miss =
        e.call(json!({"op":"deals.create","leadId":999,"title":"x","value":1.0,"stage":"s"}))?;
    assert_eq!(field(&miss, "err"), field(&exp, "missingLeadError"));
    let cur = e.call(
        json!({"op":"deals.create","leadId":1,"title":"x","value":1.0,"stage":"s","currency":"EUR"}),
    )?;
    assert_eq!(field(&cur, "err"), field(&exp, "invalidCurrencyError"));
    let st = e.call(json!({"op":"deals.updateStage","id":999,"stage":"s"}))?;
    assert_eq!(field(&st, "err"), field(&exp, "missingDealStageError"));
    Ok(())
}

#[test]
fn golden_crm_ops_02_categories() -> Res<()> {
    let g = golden("crm_ops_02_")?;
    let (inp, exp) = (field(&g, "input"), field(&g, "expected"));
    let e = env("golden-cats")?;
    e.lead("A", "", "")?;
    e.lead("B", "", "")?;
    let mut ids = std::collections::BTreeMap::new();
    for name in inp
        .get("categories")
        .and_then(Value::as_array)
        .ok_or("categories")?
    {
        let r = e.call(json!({"op":"categories.create","name":name}))?;
        ids.insert(
            name.as_str().unwrap_or("").to_string(),
            r.get("ok").and_then(Value::as_i64).ok_or("category id")?,
        );
    }
    let cat = |n: &Value| -> Res<i64> {
        ids.get(n.as_str().unwrap_or(""))
            .copied()
            .ok_or_else(|| "unknown category".into())
    };
    for a in inp
        .get("assignments")
        .and_then(Value::as_array)
        .ok_or("assignments")?
    {
        let (lead, name) = (a.get(0).ok_or("lead")?, a.get(1).ok_or("name")?);
        let r =
            e.call(json!({"op":"categories.addLeads","leadIds":[lead],"categoryId":cat(name)?}))?;
        assert_eq!(r, json!({"ok": true}));
    }
    let b2b = cat(&json!("Doanh nghiệp B2B"))?;
    let mut got = ids_of_leads(&e, b2b)?;
    got.sort_unstable();
    assert_eq!(json!(got), field(&exp, "b2bLeadIds"));
    let l1 = e.call(json!({"op":"categories.forLead","leadId":1}))?;
    assert_eq!(field(&l1, "ok"), field(&exp, "lead1Categories"));
    let all = e.call(json!({"op":"categories.list"}))?;
    assert_eq!(field(&all, "ok"), field(&exp, "allCategories"));
    let ra = field(&inp, "removeAssignment");
    let r = e.call(json!({"op":"categories.removeLeads","leadIds":[ra.get(0)],"categoryId":cat(ra.get(1).ok_or("name")?)?}))?;
    assert_eq!(r, json!({"ok": true}));
    assert_eq!(
        json!(ids_of_leads(&e, b2b)?),
        field(&exp, "b2bLeadIdsAfterRemove")
    );
    let d = e.call(json!({"op":"categories.delete","id":cat(&field(&inp,"deleteCategory"))?}))?;
    assert_eq!(d, json!({"ok": true}));
    let all = e.call(json!({"op":"categories.list"}))?;
    assert_eq!(field(&all, "ok"), field(&exp, "remainingCategories"));
    let miss = e.call(json!({"op":"categories.delete","id":999}))?;
    assert_eq!(
        miss.get("err").is_some(),
        exp.get("deleteMissingIsErr")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    );
    Ok(())
}

fn ids_of_leads(e: &Env, category: i64) -> Res<Vec<i64>> {
    ids(
        &e.call(json!({"op":"categories.leads","categoryId":category}))?,
        "/ok",
    )
}

// ---- batch reads for the screens (#216) ---------------------------------------------------------

#[test]
fn leads_by_ids_order_missing_and_limits() -> Res<()> {
    let e = env("byids")?;
    // Empty DB: every id is missing.
    let r = e.call(json!({"op":"leads.byIds","ids":[3,1]}))?;
    assert_eq!(r, json!({"ok":{"items":[],"missing":[3,1]}}), "{r}");
    let r = e.call(json!({"op":"leads.byIds","ids":[]}))?;
    assert_eq!(r, json!({"ok":{"items":[],"missing":[]}}), "{r}");
    // Ids start at 1: id 0 is a well-formed id that never matches, so it is `missing`.
    let r = e.call(json!({"op":"leads.byIds","ids":[0]}))?;
    assert_eq!(r, json!({"ok":{"items":[],"missing":[0]}}), "{r}");
    let a = e.lead("An", "0911111111", "an@x.vn")?;
    let b = e.lead("Bình", "0922222222", "")?;
    let c = e.lead("Chi", "", "")?;
    // Request order kept, a repeated id appears once, unknown ids listed in request order.
    let r = e.call(json!({"op":"leads.byIds","ids":[c, 999, a, c, 998, b]}))?;
    assert_eq!(ids(&r, "/ok/items")?, vec![c, a, b], "{r}");
    assert_eq!(r.pointer("/ok/missing"), Some(&json!([999, 998])), "{r}");
    // Items carry the same fields as leadsMore.list.
    assert_eq!(r.pointer("/ok/items/1/name"), Some(&json!("An")), "{r}");
    assert_eq!(
        r.pointer("/ok/items/1/email"),
        Some(&json!("an@x.vn")),
        "{r}"
    );
    assert_eq!(
        r.pointer("/ok/items/0/currency"),
        Some(&json!("VND")),
        "{r}"
    );
    let listed = e.call(json!({"op":"leadsMore.list"}))?;
    let full = listed
        .pointer("/ok")
        .and_then(Value::as_array)
        .and_then(|v| v.iter().find(|x| x.get("id") == Some(&json!(a))))
        .cloned()
        .ok_or("lead a in leadsMore.list")?;
    assert_eq!(r.pointer("/ok/items/1"), Some(&full), "{r}");
    // 200 ids are fine, 201 are a domain error.
    let two_hundred: Vec<i64> = (1..=200).collect();
    let r = e.call(json!({"op":"leads.byIds","ids":two_hundred}))?;
    assert_eq!(ids(&r, "/ok/items")?, vec![a, b, c], "{r}");
    assert_eq!(
        r.pointer("/ok/missing")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(197)
    );
    let too_many: Vec<i64> = (1..=201).collect();
    let r = e.call(json!({"op":"leads.byIds","ids":too_many}))?;
    assert_eq!(r, json!({"err":"leads.byIds: at most 200 ids"}), "{r}");
    // Type errors are protocol errors.
    assert_eq!(e.raw(json!({"op":"leads.byIds"}))?, Call::AppError(-100));
    assert_eq!(
        e.raw(json!({"op":"leads.byIds","ids":[1,"2"]}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"leads.byIds","ids":[-1]}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"leads.byIds","ids":5}))?,
        Call::AppError(-100)
    );
    Ok(())
}

#[test]
fn deals_page_cursor_filter_and_clamp() -> Res<()> {
    let e = env("dealspage")?;
    // Empty DB.
    let r = e.call(json!({"op":"deals.page"}))?;
    assert_eq!(r, json!({"ok":{"items":[],"nextCursor":null}}), "{r}");
    let a = e.lead("An", "", "")?;
    let b = e.lead("Bình", "", "")?;
    let mut of_a = Vec::new();
    for i in 0..5 {
        let d =
            e.call(json!({"op":"deals.create","leadId":a,"title":format!("A{i}"),"stage":"New"}))?;
        of_a.push(d.pointer("/ok/id").and_then(Value::as_i64).ok_or("id")?);
        e.call(json!({"op":"deals.create","leadId":b,"title":format!("B{i}"),"stage":"New"}))?;
    }
    // Walk lead a two at a time until nextCursor is null.
    let mut seen = Vec::new();
    let mut cursor = Value::Null;
    let mut pages = 0;
    loop {
        let r = e.call(json!({"op":"deals.page","leadId":a,"cursor":cursor,"limit":2}))?;
        let got = ids(&r, "/ok/items")?;
        assert!(got.len() <= 2, "{r}");
        seen.extend(got.iter().copied());
        pages += 1;
        let next = r.pointer("/ok/nextCursor").cloned().ok_or("nextCursor")?;
        if next.is_null() {
            break;
        }
        assert_eq!(next, json!(got.last().copied()), "{r}");
        cursor = next;
        assert!(pages < 10, "cursor never ends");
    }
    assert_eq!(seen, of_a);
    assert_eq!(pages, 3);
    // An exactly full last page answers nextCursor null (no empty extra page).
    let r = e.call(json!({"op":"deals.page","leadId":a,"limit":5}))?;
    assert_eq!(ids(&r, "/ok/items")?, of_a, "{r}");
    assert_eq!(r.pointer("/ok/nextCursor"), Some(&Value::Null), "{r}");
    // Past the last id: empty page.
    let last = of_a.last().copied().ok_or("last")?;
    let r = e.call(json!({"op":"deals.page","leadId":a,"cursor":last}))?;
    assert_eq!(r, json!({"ok":{"items":[],"nextCursor":null}}), "{r}");
    // No filter: every deal, default page size 50.
    let r = e.call(json!({"op":"deals.page"}))?;
    assert_eq!(ids(&r, "/ok/items")?.len(), 10, "{r}");
    assert_eq!(r.pointer("/ok/items/0/title"), Some(&json!("A0")), "{r}");
    // limit 0 is clamped to 1, a huge limit to 200.
    let r = e.call(json!({"op":"deals.page","limit":0}))?;
    assert_eq!(ids(&r, "/ok/items")?.len(), 1, "{r}");
    assert!(
        r.pointer("/ok/nextCursor").is_some_and(Value::is_i64),
        "{r}"
    );
    e.sql(&format!(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250) \
         INSERT INTO deals (lead_id, title, value, stage, created_at) \
         SELECT {b}, 'bulk', 1, 'New', '2026-12-11T00:00:00+00:00' FROM n;"
    ))?;
    let r = e.call(json!({"op":"deals.page","limit":100000}))?;
    assert_eq!(ids(&r, "/ok/items")?.len(), 200, "{r}");
    assert!(
        r.pointer("/ok/nextCursor").is_some_and(Value::is_i64),
        "{r}"
    );
    // Type errors are protocol errors.
    assert_eq!(
        e.raw(json!({"op":"deals.page","cursor":"x"}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"deals.page","limit":-1}))?,
        Call::AppError(-100)
    );
    assert_eq!(
        e.raw(json!({"op":"deals.page","leadId":"1"}))?,
        Call::AppError(-100)
    );
    // deals.list keeps its bare-array shape.
    let l = e.call(json!({"op":"deals.list","limit":1}))?;
    assert!(l.pointer("/ok").is_some_and(Value::is_array), "{l}");
    Ok(())
}

fn summary(e: &Env, since: Value) -> Res<Value> {
    let r = e.call(json!({"op":"dashboard.summary","since":since}))?;
    r.get("ok")
        .cloned()
        .ok_or_else(|| format!("dashboard.summary: {r}").into())
}

fn deal_ids(v: &Value) -> Vec<i64> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|d| d.get("id").and_then(Value::as_i64))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn dashboard_summary_empty_db_and_bad_since() -> Res<()> {
    let e = env("dash-empty")?;
    let empty = json!({"leads":{"byStatus":[],"total":0},
                       "deals":{"byStage":[],"total":0,"byCurrency":[]},
                       "openTop":[]});
    // `since` absent, null and set all answer the empty shape.
    let r = e.call(json!({"op":"dashboard.summary"}))?;
    assert_eq!(r, json!({ "ok": empty.clone() }), "{r}");
    assert_eq!(summary(&e, Value::Null)?, empty);
    assert_eq!(summary(&e, json!("2026-12-01T00:00:00Z"))?, empty);
    // A `since` of the wrong type, or text SQLite cannot read as a time, is -100.
    for bad in [json!(5), json!(true), json!([]), json!("hôm qua")] {
        assert_eq!(
            e.raw(json!({"op":"dashboard.summary","since":bad}))?,
            Call::AppError(-100),
            "{bad}"
        );
    }
    Ok(())
}

#[test]
fn dashboard_summary_currencies_since_and_open_top() -> Res<()> {
    let e = env("dash")?;
    for n in ["An", "Bình", "Chi", "Dũng"] {
        e.lead(n, "", "")?;
    }
    // Leads: 1 Won active in Dec (ISO Z); 2 with status "" and last_activity "" (the schema is
    // NOT NULL, so "" stands for "no time": dropped once `since` is set); 3 Hot active in
    // Nov (space format), 4 Hot active in Dec (+07:00 offset; 2026-12-01 05:00 local is
    // 2026-11-30 22:00 UTC).
    e.sql(
        "UPDATE leads SET status = 'Won', last_activity = '2026-12-10T08:00:00Z' WHERE id = 1; \
         UPDATE leads SET status = '', last_activity = '' WHERE id = 2; \
         UPDATE leads SET status = 'Hot', last_activity = '2026-11-01 00:00:00' WHERE id = 3; \
         UPDATE leads SET status = 'Hot', last_activity = '2026-12-01T05:00:00+07:00' WHERE id = 4;",
    )?;
    // Deals (ids 1..): the schema triggers only allow VND/USD, so every deal has a currency;
    // deal 11 has an empty stage (still open).
    // Open VND deals: 7 of them with values 70,60,50,50,40,30,20 -> top 5 = ids by value desc, tie by id.
    let mut sql = String::from(
        "INSERT INTO deals (id, lead_id, title, value, stage, created_at, currency) VALUES ",
    );
    let rows = [
        (1, 70.0, "New", "2026-12-10T08:00:00.000+00:00", "'VND'"),
        (2, 50.0, "New", "2026-12-10T08:00:00Z", "'VND'"),
        (3, 60.0, "Qualified", "2026-12-10 08:00:00", "'VND'"),
        (4, 50.0, "New", "2026-12-10T08:00:00Z", "'VND'"),
        (5, 40.0, "New", "2026-12-10T08:00:00Z", "'VND'"),
        (6, 30.0, "New", "2026-12-10T08:00:00Z", "'VND'"),
        (7, 20.0, "New", "2026-12-10T08:00:00Z", "'VND'"),
        (8, 999.0, "Won", "2026-12-10T08:00:00Z", "'VND'"),
        (9, 888.0, "Lost", "2026-12-10T08:00:00Z", "'VND'"),
        (10, 7.5, "Won", "2026-12-10T08:00:00Z", "'USD'"),
        (11, 9.0, "", "2026-11-01T00:00:00Z", "'USD'"),
        (12, 3.0, "New", "2026-12-02T00:00:00Z", "'USD'"),
    ];
    let vals: Vec<String> = rows
        .iter()
        .map(|(id, v, st, at, cur)| format!("({id}, 1, 'T{id}', {v}, '{st}', '{at}', {cur})"))
        .collect();
    sql.push_str(&vals.join(", "));
    e.sql(&sql)?;

    // ---- all rows (since null) ----
    let all = summary(&e, Value::Null)?;
    assert_eq!(
        all.pointer("/leads"),
        Some(
            &json!({"byStatus":[{"status":"","count":1},{"status":"Hot","count":2},{"status":"Won","count":1}],"total":4})
        ),
        "{all}"
    );
    assert_eq!(
        all.pointer("/deals"),
        Some(&json!({
            "byStage":[
                {"stage":"","currency":"USD","count":1,"amountSum":9.0},
                {"stage":"Lost","currency":"VND","count":1,"amountSum":888.0},
                {"stage":"New","currency":"USD","count":1,"amountSum":3.0},
                {"stage":"New","currency":"VND","count":6,"amountSum":260.0},
                {"stage":"Qualified","currency":"VND","count":1,"amountSum":60.0},
                {"stage":"Won","currency":"USD","count":1,"amountSum":7.5},
                {"stage":"Won","currency":"VND","count":1,"amountSum":999.0}],
            "total":12,
            "byCurrency":[
                {"currency":"USD","count":3,"amountSum":19.5},
                {"currency":"VND","count":9,"amountSum":2207.0}]})),
        "{all}"
    );
    // No mixed-currency total any more.
    assert!(all.pointer("/deals/amountSum").is_none(), "{all}");
    // openTop: USD open = 11 (9.0, empty stage), 12 (3.0); VND open capped at 5, 50.0 tie -> id 2 before 4.
    let top = all.get("openTop").cloned().unwrap_or(Value::Null);
    assert_eq!(deal_ids(&top), vec![11, 12, 1, 3, 2, 4, 5], "{top}");
    // Same Deal shape as deals.page.
    let page = e.call(json!({"op":"deals.page","limit":200}))?;
    let from_page = page
        .pointer("/ok/items")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().find(|d| d.get("id") == Some(&json!(1))))
        .cloned()
        .ok_or("deal 1 in deals.page")?;
    assert_eq!(top.get(2), Some(&from_page), "{top}");

    // ---- since 2026-12-01 00:00 Vietnam time (= 2026-11-30 17:00 UTC) ----
    let s = summary(&e, json!("2026-12-01T00:00:00+07:00"))?;
    // Lead 2 (empty last_activity) and lead 3 (Nov) drop out; lead 4 (+07:00) stays.
    assert_eq!(
        s.pointer("/leads"),
        Some(
            &json!({"byStatus":[{"status":"Hot","count":1},{"status":"Won","count":1}],"total":2})
        ),
        "{s}"
    );
    // Deal 11 (Nov) drops out.
    assert_eq!(s.pointer("/deals/total"), Some(&json!(11)), "{s}");
    assert_eq!(
        s.pointer("/deals/byCurrency"),
        Some(&json!([{"currency":"USD","count":2,"amountSum":10.5},
                     {"currency":"VND","count":9,"amountSum":2207.0}])),
        "{s}"
    );
    assert_eq!(
        deal_ids(s.get("openTop").unwrap_or(&Value::Null)),
        vec![12, 1, 3, 2, 4, 5],
        "{s}"
    );
    // A date-only since is read as midnight UTC.
    let d = summary(&e, json!("2026-12-11"))?;
    assert_eq!(d.pointer("/deals/total"), Some(&json!(0)), "{d}");
    assert_eq!(d.pointer("/leads/total"), Some(&json!(0)), "{d}");
    Ok(())
}

/// Every new CRM op is reachable from the worker: the committed worker image carries its function.
#[test]
fn worker_image_contains_every_crm_op() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    for op in [
        "leads.add",
        "leadsMore.update",
        "leadsMore.list",
        "leadsMore.delete",
        "leadsMore.activities",
        "leadsMore.recentActivities",
        "leadsMore.addActivity",
        "leadsMore.outreachPage",
        "leadsMore.outreachIds",
        "deals.list",
        "deals.create",
        "deals.updateStage",
        "deals.delete",
        "deals.page",
        "leads.byIds",
        "dashboard.summary",
        "categories.list",
        "categories.leads",
        "categories.forLead",
        "categories.create",
        "categories.delete",
        "categories.addLeads",
        "categories.removeLeads",
    ] {
        let func = format!("op_{}(", op.replace('.', "_"));
        assert!(text.contains(&func), "worker image lacks {op}");
    }
    Ok(())
}
