//! Parity with the golden fixtures of PR #139 (`rul-core/tests/fixtures`):
//! `message_norm_01..22` and `channel_filter_01..03` (Channel parse).
//!
//! `channel_filter_04..22` exercise the database timeline / inbox queries and belong to the DB
//! layer (RS-V4 #133 part A); they are not run here.
//!
//! The fixtures were generated from `crates/rustsale-core`. Where the original output depends
//! on things a `CAP_NONE` module cannot see (wall clock, the database, the raw serde struct),
//! the request carries them explicitly (`nowMs`, `leads`, `knownMessages`) and the module
//! output is projected the same way the generator projected the original (see `project_*`).

use rustsale_rul_conversations::ops;
use rustsale_rul_conversations::plugin::{compile_linked, Call, Loaded, SYM_NORMALIZE, SYM_UTIL};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// Host clock passed as `nowMs` (any value works: the fixtures only check validity).
const NOW_MS: i64 = 1_789_000_000_123;
/// Output buffer for every call.
const OUT_CAP: usize = 900_000;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures")
}

/// `YYYY-MM-DDTHH:MM:SS[.fraction]Z` with in-range fields.
fn valid_utc(v: Option<&Value>) -> bool {
    let Some(s) = v.and_then(Value::as_str) else {
        return false;
    };
    let b = s.as_bytes();
    let Some(body) = s.strip_suffix('Z') else {
        return false;
    };
    let (main, frac) = match body.split_once('.') {
        Some((m, f)) => (m, Some(f)),
        None => (body, None),
    };
    if main.len() != 19 || b.len() < 20 {
        return false;
    }
    if let Some(f) = frac {
        if f.is_empty() || !f.bytes().all(|c| c.is_ascii_digit()) {
            return false;
        }
    }
    let num = |a: usize, z: usize| -> Option<u32> {
        let part = main.get(a..z)?;
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    let seps = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if !seps
        .iter()
        .all(|&(i, c)| main.as_bytes().get(i) == Some(&c))
    {
        return false;
    }
    match (
        num(0, 4),
        num(5, 7),
        num(8, 10),
        num(11, 13),
        num(14, 16),
        num(17, 19),
    ) {
        (Some(_), Some(mo), Some(d), Some(h), Some(mi), Some(se)) => {
            (1..=12).contains(&mo) && (1..=31).contains(&d) && h < 24 && mi < 60 && se < 60
        }
        _ => false,
    }
}

fn obj_mut(v: &mut Value) -> Res<&mut Map<String, Value>> {
    v.as_object_mut()
        .ok_or_else(|| "expected a JSON object".into())
}

fn get<'a>(v: &'a Value, k: &str) -> Res<&'a Value> {
    v.get(k).ok_or_else(|| format!("missing `{k}`").into())
}

/// Operation of the utility fixtures (by fixture number).
fn util_op(n: &str) -> Option<&'static str> {
    Some(match n {
        "01" => "phone_digits",
        "02" => "e164",
        "03" => "jid",
        "04" => "zalo_target",
        "15" => "wa_timestamp",
        "16" => "resolve_lead",
        "17" => "fb_timestamp_attachments",
        "18" => "fb_customer",
        "20" => "mime_reaction",
        _ => return None,
    })
}

/// Leads the generator inserted before `resolve_lead_id_for_whatsapp_phone` (fixture 16).
fn leads() -> Value {
    json!([
        {"id": 1, "phone": "0901 234 567"},
        {"id": 2, "phone": "+1 (415) 555-2671"},
        {"id": 3, "phone": "0988777666"},
        {"id": 4, "phone": "+84 988 777 666"}
    ])
}

/// The Zalo fixtures carry a reduced input; these are the remaining `TMessage` arguments the
/// generator used: `(msgType, uidFrom, idTo, dName, msgId, ts, accountDisplayName, threadType)`.
type ZaloArgs = (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    Option<&'static str>,
    i64,
);

fn zalo_args(n: &str) -> Option<ZaloArgs> {
    Some(match n {
        "05" => (
            "webchat",
            "zuid-khach-01",
            "0",
            "Nguyễn Văn Đạt",
            "z-in-01",
            "1788256800000",
            Some("Sale 01"),
            0,
        ),
        "06" => (
            "webchat",
            "0",
            "zuid-khach-01",
            "Sale 01",
            "z-out-01",
            "1788256860000",
            Some("Sale 01"),
            0,
        ),
        "07" => (
            "webchat",
            "zuid-khach-02",
            "0",
            "Lê Thu Thảo",
            "z-rtf-01",
            "1788256920000",
            Some("Sale 01"),
            0,
        ),
        "08" => (
            "chat.photo",
            "zuid-khach-02",
            "0",
            "Lê Thu Thảo",
            "z-photo-01",
            "1788256980000",
            Some("Sale 01"),
            0,
        ),
        "09" => (
            "webchat",
            "zuid-member-07",
            "group-khach-vip",
            "Phạm Quốc Khánh",
            "z-grp-01",
            "1788257040000",
            Some("Sale 01"),
            1,
        ),
        "10" => (
            "chat.unknown_custom_card",
            "zuid-khach-03",
            "0",
            "",
            "z-unk-01",
            "1788257100000",
            None,
            0,
        ),
        _ => return None,
    })
}

/// `accountDisplayName` the generator passed for the WhatsApp fixtures.
fn wa_account(n: &str) -> Option<Option<&'static str>> {
    match n {
        "11" | "12" | "13" => Some(Some("WA Sales")),
        "14" => Some(None),
        _ => None,
    }
}

fn zalo_request(n: &str, a: ZaloArgs, input: &Value) -> Res<Value> {
    let (mt, uid_from, id_to, d_name, msg_id, ts, acct, thread_type) = a;
    let content = if n == "09" {
        get(input, "text")?
    } else {
        get(input, "content")?
    };
    let mut data = json!({
        "actionId": "act-1", "msgId": msg_id, "cliMsgId": format!("cli-{msg_id}"), "msgType": mt,
        "uidFrom": uid_from, "idTo": id_to, "dName": d_name, "ts": ts, "status": 1,
        "content": content, "notify": "", "ttl": 0, "userId": "", "uin": "", "propertyExt": null,
        "paramsExt": {"countUnread": 1, "containType": 0, "platformType": 1}, "cmd": 501,
        "st": 0, "at": 0, "realMsgId": format!("real-{msg_id}"), "quote": null
    });
    if thread_type == 1 {
        obj_mut(&mut data)?.insert("mentions".into(), get(input, "mentions")?.clone());
    }
    Ok(json!({
        "channel": "zalo", "nowMs": NOW_MS,
        "providerAccountKey": get(input, "providerAccountKey")?,
        "accountDisplayName": acct, "selfUid": "self-uid-01", "threadType": thread_type,
        "data": data
    }))
}

/// Normalized message: `ingestedAt` is "now" (validity only); the raw payload / attachment
/// metadata / raw quote are serde dumps of the provider struct and are not part of the fixture.
fn project_message(mut out: Value) -> Res<Value> {
    let o = obj_mut(&mut out)?;
    let ingested = o.remove("ingestedAt");
    o.insert(
        "ingestedAtIsRfc3339Utc".into(),
        Value::Bool(valid_utc(ingested.as_ref())),
    );
    o.remove("rawPayload");
    if let Some(atts) = o.get_mut("attachments").and_then(Value::as_array_mut) {
        for a in atts {
            if let Some(a) = a.as_object_mut() {
                a.remove("metadataJson");
            }
        }
    }
    if let Some(r) = o.get_mut("reply").and_then(Value::as_object_mut) {
        r.remove("rawQuote");
    }
    Ok(out)
}

/// Messenger batch against a fresh database: every new message gets the next delta sequence,
/// the delta event reads the stored row back and only attachments with a URL are stored.
fn project_messenger(out: &Value) -> Res<Value> {
    let channel = get(out, "channel")?.clone();
    let mut seq = 0i64;
    let mut events = Vec::new();
    for t in get(out, "threads")?.as_array().ok_or("threads")? {
        for m in get(t, "messages")?.as_array().ok_or("messages")? {
            if get(m, "isNew")? != &Value::Bool(true) {
                continue;
            }
            seq += 1;
            let atts = get(m, "attachments")?.as_array().ok_or("attachments")?;
            let names: Vec<Value> = atts
                .iter()
                .map(|a| a.get("fileName").cloned().unwrap_or(Value::Null))
                .collect();
            let mimes: Vec<Value> = atts
                .iter()
                .map(|a| a.get("mimeType").cloned().unwrap_or(Value::Null))
                .collect();
            events.push(json!({
                "sequence": seq, "channel": channel, "direction": get(m, "direction")?,
                "contentType": get(m, "contentType")?, "textContent": get(m, "textContent")?,
                "occurredAt": get(m, "providerTimestamp")?, "attachmentCount": atts.len(),
                "attachmentFileNames": names, "attachmentMimeTypes": mimes
            }));
        }
    }
    Ok(json!({
        "conversationsSynced": get(out, "conversationsSynced")?,
        "messagesInserted": get(out, "messagesInserted")?,
        "newMessagesCount": get(out, "newMessagesCount")?,
        "deltaEvents": events
    }))
}

/// Fixtures 15 / 17 assert "falls back to a valid UTC RFC 3339 now" instead of a value.
fn project_util(n: &str, mut out: Value) -> Res<Value> {
    if n == "15" {
        let fb = get(&out, "fallbacks")?.as_array().ok_or("fallbacks")?;
        let projected: Res<Vec<Value>> = fb
            .iter()
            .map(|r| {
                Ok(json!({
                    "input": get(r, "input")?,
                    "normalizedIsRfc3339Utc": valid_utc(r.get("normalized"))
                }))
            })
            .collect();
        obj_mut(&mut out)?.insert("fallbacks".into(), Value::Array(projected?));
    }
    if n == "17" {
        let o = obj_mut(&mut out)?;
        let e = o.remove("emptyTimestamp");
        o.insert(
            "emptyTimestampIsRfc3339Utc".into(),
            Value::Bool(valid_utc(e.as_ref())),
        );
    }
    Ok(out)
}

enum Proj {
    Util(String),
    Message,
    Messenger,
}

/// Builds the request for a fixture: `(symbol, request, projection)`.
fn request_for(id: &str, input: &Value) -> Res<Option<(&'static str, Value, Proj)>> {
    if id.starts_with("channel_filter_") {
        let req = json!({"op": "channel_parse", "nowMs": NOW_MS, "input": input});
        return Ok(Some((SYM_UTIL, req, Proj::Util("cf".into()))));
    }
    let n = id
        .strip_prefix("message_norm_")
        .and_then(|s| s.get(..2))
        .ok_or("fixture id")?;
    if n == "19" {
        let req = json!({
            "channel": "messenger", "nowMs": NOW_MS, "pageId": get(input, "pageId")?,
            "threads": get(input, "threads")?, "knownMessages": []
        });
        return Ok(Some((SYM_NORMALIZE, req, Proj::Messenger)));
    }
    if let Some(a) = zalo_args(n) {
        return Ok(Some((
            SYM_NORMALIZE,
            zalo_request(n, a, input)?,
            Proj::Message,
        )));
    }
    if let Some(acct) = wa_account(n) {
        let req = json!({
            "channel": "whatsapp", "nowMs": NOW_MS, "providerAccountKey": "wa-session-01",
            "accountDisplayName": acct, "message": input
        });
        return Ok(Some((SYM_NORMALIZE, req, Proj::Message)));
    }
    let Some(op) = util_op(n) else {
        return Ok(None);
    };
    let mut req = json!({"op": op, "nowMs": NOW_MS, "input": input});
    if n == "16" {
        obj_mut(&mut req)?.insert("leads".into(), leads());
    }
    Ok(Some((SYM_UTIL, req, Proj::Util(n.to_owned()))))
}

fn selected_fixtures(dir: &Path) -> Res<Vec<PathBuf>> {
    let mut v = Vec::new();
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
        let wanted = name.ends_with(".json")
            && (name.starts_with("message_norm_")
                || [
                    "channel_filter_01_",
                    "channel_filter_02_",
                    "channel_filter_03_",
                ]
                .iter()
                .any(|pre| name.starts_with(pre)));
        if wanted {
            v.push(p);
        }
    }
    v.sort();
    Ok(v)
}

/// One call through the typed exports; `Err(text)` when the module refused or wrote non-JSON.
fn call(lib: &Loaded, sym: &str, req: &Value) -> Res<Result<Value, String>> {
    let bytes = serde_json::to_vec(req)?;
    let r = match sym {
        SYM_UTIL => lib.util(&bytes, OUT_CAP)?,
        SYM_NORMALIZE => lib.normalize(&bytes, OUT_CAP)?,
        other => return Err(format!("not a conversations export: {other}").into()),
    };
    let bytes = match r {
        Call::Ok(b) => b,
        other => return Ok(Err(format!("call failed: {other:?}"))),
    };
    Ok(serde_json::from_slice(&bytes).map_err(|e| format!("output is not JSON: {e}")))
}

/// `results[i].<field>` of a util call, one per query.
fn column(out: &Value, field: &str) -> Res<Vec<Value>> {
    get(out, "results")?
        .as_array()
        .ok_or("results")?
        .iter()
        .map(|r| Ok(get(r, field)?.clone()))
        .collect()
}

/// Fixture 21: one query list through `phone_digits`, `e164` (default country 84), `jid` and
/// `resolve_lead` (with the leads the generator seeded), assembled per query.
fn fixture_21(lib: &Loaded, input: &Value) -> Res<Result<Value, String>> {
    let queries = get(input, "queries")?.as_array().ok_or("queries")?;
    let util =
        |op: &str, inp: Value, extra: Option<(&str, &Value)>| -> Res<Result<Value, String>> {
            let mut req = json!({"op": op, "nowMs": NOW_MS, "input": inp});
            if let Some((k, v)) = extra {
                obj_mut(&mut req)?.insert(k.into(), v.clone());
            }
            call(lib, SYM_UTIL, &req)
        };
    let cases: Vec<Value> = queries
        .iter()
        .map(|q| json!({"raw": q, "defaultCountry": "84"}))
        .collect();
    let digits = match util("phone_digits", json!({ "phones": queries }), None)? {
        Ok(v) => column(&v, "normalizedDigits")?,
        Err(e) => return Ok(Err(format!("phone_digits: {e}"))),
    };
    let e164 = match util("e164", json!({ "cases": cases }), None)? {
        Ok(v) => column(&v, "e164")?,
        Err(e) => return Ok(Err(format!("e164: {e}"))),
    };
    let jid_in = json!({"jids": queries, "phoneToDirectJidInput": ""});
    let group = match util("jid", jid_in, None)? {
        Ok(v) => column(&v, "isGroup")?,
        Err(e) => return Ok(Err(format!("jid: {e}"))),
    };
    let leads = get(input, "seededLeads")?;
    let lead_in = json!({ "queries": queries });
    let lead = match util("resolve_lead", lead_in, Some(("leads", leads)))? {
        Ok(v) => column(&v, "resolvedLeadId")?,
        Err(e) => return Ok(Err(format!("resolve_lead: {e}"))),
    };
    let n = queries.len();
    if [digits.len(), e164.len(), group.len(), lead.len()] != [n; 4] {
        return Ok(Err("result count differs from the query count".into()));
    }
    let results: Vec<Value> = (0..n)
        .filter_map(|i| {
            Some(json!({
                "query": queries.get(i)?, "digits": digits.get(i)?, "e164": e164.get(i)?,
                "isGroupJid": group.get(i)?, "resolvedLeadId": lead.get(i)?
            }))
        })
        .collect();
    Ok(Ok(json!({ "results": results })))
}

/// Fixture 22: three attachment-only messages, each normalized and projected on its own.
fn fixture_22(lib: &Loaded, input: &Value) -> Res<Result<Value, String>> {
    let zalo_in = get(input, "zaloPhotoNoCaption")?;
    let zalo_req = zalo_request(
        "22",
        (
            "chat.photo",
            "zuid-khach-att",
            "0",
            "Nguyễn Minh Anh",
            "z-att-only-01",
            "1788260400000",
            Some("Sale 01"),
            0,
        ),
        &json!({"providerAccountKey": "zalo-imei-01", "content": get(zalo_in, "content")?}),
    )?;
    let mut out = Map::new();
    let mut reqs = vec![("zaloPhotoNoCaption", zalo_req)];
    for name in ["whatsappImageNoneText", "whatsappDocumentEmptyText"] {
        reqs.push((
            name,
            json!({
                "channel": "whatsapp", "nowMs": NOW_MS, "providerAccountKey": "wa-acc-01",
                "accountDisplayName": "WA Business", "message": get(input, name)?
            }),
        ));
    }
    for (name, req) in reqs {
        match call(lib, SYM_NORMALIZE, &req)? {
            Ok(v) => {
                out.insert(name.into(), project_message(v)?);
            }
            Err(e) => return Ok(Err(format!("{name}: {e}"))),
        }
    }
    Ok(Ok(Value::Object(out)))
}

fn run_one(lib: &Loaded, path: &Path) -> Res<Result<(), String>> {
    let fx: Value = serde_json::from_slice(&std::fs::read(path)?)?;
    let id = get(&fx, "id")?.as_str().ok_or("id")?.to_owned();
    let input = get(&fx, "input")?;
    let multi = if id.starts_with("message_norm_21_") {
        Some(fixture_21(lib, input)?)
    } else if id.starts_with("message_norm_22_") {
        Some(fixture_22(lib, input)?)
    } else {
        None
    };
    let got = if let Some(r) = multi {
        match r {
            Ok(v) => v,
            Err(e) => return Ok(Err(format!("{id}: {e}"))),
        }
    } else {
        let Some((sym, req, proj)) = request_for(&id, input)? else {
            return Ok(Err(format!("{id}: no request mapping")));
        };
        let out = match call(lib, sym, &req)? {
            Ok(v) => v,
            Err(e) => return Ok(Err(format!("{id}: {e}"))),
        };
        match proj {
            Proj::Util(n) => project_util(&n, out)?,
            Proj::Message => project_message(out)?,
            Proj::Messenger => project_messenger(&out)?,
        }
    };
    let expected = get(&fx, "expected")?;
    if &got == expected {
        Ok(Ok(()))
    } else {
        Ok(Err(format!(
            "{id}: mismatch\n  got: {got}\n  exp: {expected}"
        )))
    }
}

#[test]
fn message_normalization_and_channel_parse_fixtures() -> Res<()> {
    // The generator output (identical to the committed RLS_PATH, see `rls_sync`).
    let rls = ops::module()?.render()?;
    let img = compile_linked(&rls)?;
    let lib = img.load(&std::env::temp_dir())?;
    let files = selected_fixtures(&fixtures_dir())?;
    let mut passed = 0usize;
    let mut failures = Vec::new();
    for p in &files {
        match run_one(&lib, p)? {
            Ok(()) => passed += 1,
            Err(msg) => failures.push(msg),
        }
    }
    println!(
        "conversations parity: {passed}/{} fixtures passed",
        files.len()
    );
    for f in &failures {
        println!("FAIL {f}");
    }
    assert_eq!(
        files.len(),
        25,
        "expected message_norm_01..22 + channel_filter_01..03"
    );
    assert!(failures.is_empty(), "{} fixture(s) failed", failures.len());
    Ok(())
}
