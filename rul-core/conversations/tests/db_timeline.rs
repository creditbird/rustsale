//! RS-V4 #172 (W2-rul, batch B part 1): the three message timelines of the `db` module
//! (`conversations.timeline`, `conversationActions.contactTimeline`,
//! `conversationActions.identityTimeline`) replayed against the v3 goldens
//! `rul-core/tests/fixtures/timeline_*.json` and `channel_filter_04..17, 21`.
//!
//! The ops are a PR 1 subset of v3 (see `src/db/timeline.rs`): items carry no `reactions` /
//! `actions`, the quote parsed from the raw payload, the sticker rewrite and the WhatsApp sender
//! resolution are not ported yet. [`project_pr1`] removes exactly those parts from both sides;
//! everything else must match the v3 page byte for byte (as JSON values).

use rustsale_rul_conversations::db;
use rustsale_rul_conversations::plugin::{compile_db, Call, Image, Loaded};
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// `v[k]` without indexing (the crate denies `clippy::indexing_slicing`): `Null` when absent.
fn at<'a>(v: &'a Value, k: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    v.get(k).unwrap_or(&NULL)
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
        Self(std::env::temp_dir().join(format!("rsv4-tl-{tag}-{}.db", std::process::id())))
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
            Call::AppError(-102) if cap < WORKER_REPLY => cap = (cap * 4).min(WORKER_REPLY),
            other => return Ok(other),
        }
    }
}

/// A fresh database (v3 schema through `db.open`) seeded with `seed` on a second connection.
fn env(tag: &str, seed: &str) -> Res<Env> {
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
    let e = Env { lib, t, h };
    let c = rusqlite::Connection::open(&e.t.0)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch(seed)?;
    Ok(e)
}

impl Env {
    fn raw(&self, req: &Value) -> Res<Call> {
        let mut req = req.clone();
        if let Some(o) = req.as_object_mut() {
            o.insert("h".into(), json!(self.h));
        }
        raw_call(&self.lib, false, &req)
    }

    /// The `ok` page of a timeline request.
    fn page(&self, req: &Value) -> Res<Value> {
        match self.raw(req)? {
            Call::Ok(b) => {
                let v: Value = serde_json::from_slice(&b)?;
                v.get("ok")
                    .cloned()
                    .ok_or_else(|| format!("{req}: {v}").into())
            }
            other => Err(format!("{req}: {other:?}").into()),
        }
    }
}

fn fixtures_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures")
}

fn golden(prefix: &str) -> Res<Value> {
    let mut hits = Vec::new();
    for entry in std::fs::read_dir(fixtures_dir())? {
        let p = entry?.path();
        let hit = p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(prefix) && n.ends_with(".json"));
        if hit {
            hits.push(p);
        }
    }
    hits.sort();
    let p = hits.first().ok_or_else(|| format!("no fixture {prefix}"))?;
    Ok(serde_json::from_str(&std::fs::read_to_string(p)?)?)
}

fn is_sticker_candidate(item: &Map<String, Value>) -> bool {
    let content = item.get("content");
    item.get("contentType").and_then(Value::as_str) == Some("sticker")
        || item.get("textContent").and_then(Value::as_str) == Some("[Sticker]")
        || content.and_then(|c| c.get("stickerId")).is_some()
        || content.and_then(|c| c.get("cateId")).is_some()
}

/// Removes the parts PR 1 does not port (see the module doc) from one page.
fn project_pr1(page: &Value) -> Value {
    let mut page = page.clone();
    if let Some(items) = page.get_mut("items").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            let Some(o) = item.as_object_mut() else {
                continue;
            };
            o.remove("reactions");
            o.remove("actions");
            if o.get("replyToMessageId").is_none_or(Value::is_null) {
                o.remove("replyTarget");
            }
            if o.get("channel").and_then(Value::as_str) == Some("whatsapp") {
                for k in ["senderExternalId", "senderDisplayName", "senderAvatarUrl"] {
                    o.remove(k);
                }
            }
            if is_sticker_candidate(o) {
                o.remove("contentType");
                o.remove("attachments");
            }
        }
    }
    page
}

/// Replays one `timeline_*` golden: every call against a database built from its `seedSql`.
fn replay(prefix: &str) -> Res<Value> {
    let g = golden(prefix)?;
    let seed = g
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let calls = g
        .pointer("/input/calls")
        .and_then(Value::as_array)
        .ok_or("calls")?;
    let pages = g
        .pointer("/expected/pages")
        .and_then(Value::as_array)
        .ok_or("pages")?;
    assert_eq!(calls.len(), pages.len(), "{prefix}: calls vs pages");
    assert!(!calls.is_empty(), "{prefix}: no calls");
    let e = env(prefix, seed)?;
    for (i, (req, want)) in calls.iter().zip(pages).enumerate() {
        let got = e.page(req)?;
        for item in got.get("items").and_then(Value::as_array).ok_or("items")? {
            assert!(
                item.get("reactions").is_none() && item.get("actions").is_none(),
                "{prefix} call {i}: PR 1 must not answer reactions / actions: {item}"
            );
        }
        let (got, want) = (project_pr1(&got), project_pr1(want));
        assert_eq!(
            got, want,
            "{prefix} call {i} {req}\n got: {got}\nwant: {want}"
        );
    }
    Ok(g)
}

/// All items of all pages of a golden.
fn golden_items(g: &Value) -> Vec<Value> {
    g.pointer("/expected/pages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| p.get("items").and_then(Value::as_array))
        .flatten()
        .cloned()
        .collect()
}

fn nonempty(items: &[Value], k: &str) -> bool {
    items.iter().any(|i| {
        i.get(k)
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
    })
}

#[test]
fn golden_timeline_01_conversation_full_pages() -> Res<()> {
    let g = replay("timeline_01_")?;
    // The goldens really carry the hydrated parts (reactions are checked against v3 in PR 2).
    let items = golden_items(&g);
    for k in ["attachments", "reactions", "mentions"] {
        assert!(nonempty(&items, k), "timeline_01 has no {k}");
    }
    assert!(items.iter().any(|i| !at(i, "sendBatch").is_null()));
    assert!(items.iter().any(|i| !at(i, "replyTarget").is_null()));
    Ok(())
}

#[test]
fn golden_timeline_02_limits_and_paging() -> Res<()> {
    replay("timeline_02_").map(|_| ())
}

#[test]
fn golden_timeline_03_identity() -> Res<()> {
    let g = replay("timeline_03_")?;
    let items = golden_items(&g);
    assert!(nonempty(&items, "attachments") && nonempty(&items, "reactions"));
    Ok(())
}

#[test]
fn golden_timeline_04_contact() -> Res<()> {
    replay("timeline_04_").map(|_| ())
}

#[test]
fn golden_timeline_05_channel_filter_seed() -> Res<()> {
    replay("timeline_05_").map(|_| ())
}

#[test]
fn golden_timeline_06_channel_filter_tie() -> Res<()> {
    replay("timeline_06_").map(|_| ())
}

/// v3 `channel_filter::timeline_summary` of a (projected) page.
fn summary(page: &Value) -> Value {
    let items: Vec<Value> = at(page, "items")
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let atts: Vec<Value> = at(&m, "attachments")
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|a| {
                    json!({"id": at(&a, "id"), "mediaType": at(&a, "mediaType"), "mimeType": at(&a, "mimeType"), "fileName": at(&a, "fileName")})
                })
                .collect();
            json!({
                "id": at(&m, "id"), "conversationId": at(&m, "conversationId"), "channel": at(&m, "channel"),
                "direction": at(&m, "direction"), "contentType": at(&m, "contentType"),
                "textContent": at(&m, "textContent"), "occurredAt": at(&m, "occurredAt"),
                "status": at(&m, "status"), "senderDisplayName": at(&m, "senderDisplayName"),
                "attachments": atts,
            })
        })
        .collect();
    json!({
        "count": items.len(),
        "messageIds": items.iter().map(|i| at(i, "id").clone()).collect::<Vec<_>>(),
        "channelsPresent": items.iter().map(|i| at(i, "channel").clone()).collect::<Vec<_>>(),
        "nextCursor": at(page, "nextCursor"),
        "snapshotSequence": at(page, "snapshotSequence"),
        "items": items,
    })
}

/// WhatsApp sender names are a PR 2 part: drop them from a summary.
fn summary_pr1(s: &Value) -> Value {
    let mut s = s.clone();
    if let Some(items) = s.get_mut("items").and_then(Value::as_array_mut) {
        for i in items {
            if at(i, "channel").as_str() == Some("whatsapp") {
                if let Some(o) = i.as_object_mut() {
                    o.remove("senderDisplayName");
                }
            }
        }
    }
    s
}

fn contact(e: &Env, lead: &Value, channels: &Value, before: Value, limit: i64) -> Res<Value> {
    let mut req = json!({"op":"conversationActions.contactTimeline","leadId":lead,"channels":channels,"limit":limit});
    if let (false, Some(o)) = (before.is_null(), req.as_object_mut()) {
        o.insert("before".into(), before);
    }
    Ok(summary_pr1(&summary(&e.page(&req)?)))
}

/// The original `channel_filter_04..17` and `21` goldens (summaries of v3 pages) on Rul.
#[test]
fn golden_channel_filter_timelines() -> Res<()> {
    let seed05 = golden("timeline_05_")?;
    let seed = seed05
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let e = env("cf", seed)?;
    for n in 4..=15 {
        let g = golden(&format!("channel_filter_{n:02}_"))?;
        let inp = at(&g, "input");
        let got = contact(&e, at(inp, "leadId"), at(inp, "channels"), Value::Null, 50)?;
        assert_eq!(
            got,
            summary_pr1(at(&g, "expected")),
            "channel_filter_{n:02}"
        );
    }
    let g = golden("channel_filter_16_")?;
    for k in ["emptyChannels", "missingLead", "duplicateChannels"] {
        let inp = at(at(&g, "input"), k);
        let got = contact(&e, at(inp, "leadId"), at(inp, "channels"), Value::Null, 50)?;
        assert_eq!(
            got,
            summary_pr1(at(at(&g, "expected"), k)),
            "channel_filter_16 {k}"
        );
    }
    let g = golden("channel_filter_17_")?;
    let all = json!(["zalo", "whatsapp", "messenger", "email"]);
    let mut before = Value::Null;
    for k in ["page1", "page2", "page3"] {
        let got = contact(&e, &json!(101), &all, before.clone(), 3)?;
        assert_eq!(
            got,
            summary_pr1(at(at(&g, "expected"), k)),
            "channel_filter_17 {k}"
        );
        before = at(&got, "nextCursor").clone();
    }

    let g6 = golden("timeline_06_")?;
    let seed6 = g6
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let e6 = env("cf21", seed6)?;
    let g = golden("channel_filter_21_")?;
    let zw = json!(["zalo", "whatsapp"]);
    let all_page = contact(&e6, &json!(101), &zw, Value::Null, 20)?;
    assert_eq!(
        at(&all_page, "messageIds"),
        at(at(&g, "expected"), "allMessageIds")
    );
    let latest = contact(&e6, &json!(101), &zw, Value::Null, 1)?;
    assert_eq!(latest, summary_pr1(at(at(&g, "expected"), "latestOne")));
    let after = contact(&e6, &json!(101), &zw, at(&latest, "nextCursor").clone(), 2)?;
    assert_eq!(after, summary_pr1(at(at(&g, "expected"), "afterTieCursor")));
    Ok(())
}

/// Requests v3 cannot take are refused with the invalid-request code.
#[test]
fn bad_requests_are_refused() -> Res<()> {
    let g = golden("timeline_01_")?;
    let seed = g
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let e = env("bad", seed)?;
    for req in [
        json!({"op":"conversations.timeline"}),
        json!({"op":"conversations.timeline","conversationId":"901"}),
        json!({"op":"conversations.timeline","conversationId":-1}),
        json!({"op":"conversations.timeline","conversationId":901,"limit":"5"}),
        json!({"op":"conversations.timeline","conversationId":901,"before":{"occurredAt":"x"}}),
        json!({"op":"conversations.timeline","conversationId":901,"before":{"occurredAt":"x","messageId":-3}}),
        json!({"op":"conversations.timeline","conversationId":901,"before":{"messageId":3}}),
        json!({"op":"conversationActions.identityTimeline","identityId":null}),
        json!({"op":"conversationActions.contactTimeline","leadId":701,"channels":["sms"]}),
        json!({"op":"conversationActions.contactTimeline","leadId":701,"channels":"zalo"}),
        json!({"op":"conversationActions.contactTimeline","leadId":701,"channels":["zalo", 3]}),
    ] {
        assert_eq!(e.raw(&req)?, Call::AppError(-100), "{req}");
    }
    Ok(())
}

/// The worker's reply buffer (`MAX_REPLY` of the stdio worker).
const WORKER_REPLY: usize = 1_000_000;

/// One call with a fixed output buffer, the way the worker makes it (no retry with a larger one).
fn call_cap(e: &Env, req: &Value, cap: usize) -> Res<Call> {
    let mut req = req.clone();
    if let Some(o) = req.as_object_mut() {
        o.insert("h".into(), json!(e.h));
    }
    Ok(e.lib.crm(&serde_json::to_vec(&req)?, cap)?)
}

/// Inserts `n` inbound messages of `bytes` bytes each into conversation 901 (identity 801, lead
/// 701), ids from `first`, one second apart on `day` (later ids are newer).
fn big_messages(first: i64, n: i64, bytes: i64, day: &str) -> String {
    format!(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {n})
INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id,
  content_type, text_content, content_json, provider_timestamp, ingested_at, status)
SELECT {first} + i - 1, 901, 801, 'inbound', 'big-' || ({first} + i), 'text',
  replace(hex(zeroblob({half})), '0', 'x'), '{{}}',
  printf('{day}T10:%02d:%02d.000Z', i / 60, i % 60),
  printf('{day}T10:%02d:%02d.000Z', i / 60, i % 60), 'received'
FROM n;",
        half = bytes / 2
    )
}

/// The three timeline requests on the golden seed (conversation 901, identity 801, lead 701).
fn timeline_requests(limit: i64) -> [Value; 3] {
    [
        json!({"op":"conversations.timeline","conversationId":901,"limit":limit}),
        json!({"op":"conversationActions.identityTimeline","identityId":801,"limit":limit}),
        json!({"op":"conversationActions.contactTimeline","leadId":701,"channels":["zalo"],"limit":limit}),
    ]
}

/// QA B1 of PR #247: a page whose JSON does not fit in the reply buffer is `-102` (reply too
/// large), for the three timelines and for `deals.page` (same single-JSON-row path). Before the
/// fix the text went through the byte loop of the output writer, which traps past one million
/// bytes (the worker exited with code 70). The next call on the same handle still answers.
///
/// Since #261 a timeline page stops at `PAGE_BYTE_BUDGET` bytes of items, so only a single item
/// over the cap (here one 1.1 MB message, the newest) still makes a timeline page `-102`.
#[test]
fn oversized_pages_are_102_and_the_next_call_answers() -> Res<()> {
    let g = golden("timeline_01_")?;
    let seed = g
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    // One inbound message of 1.1 MB in conversation 901 and 60 deals of lead 701 with a
    // 20,000-byte title: about 1.2 MB of JSON per deals page.
    let big = format!(
        "{seed}
{}
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
INSERT INTO deals (lead_id, title, value, stage, created_at, currency)
SELECT 701, replace(hex(zeroblob(10000)), '0', 'x'), 0, 'New', '2026-09-01T00:00:00Z', 'VND'
FROM n;",
        big_messages(60_000, 1, 1_100_000, "2026-09-02")
    );
    let e = env("big", &big)?;
    let mut too_big = timeline_requests(100).to_vec();
    too_big.push(json!({"op":"deals.page","leadId":701,"limit":100}));
    for req in &too_big {
        assert_eq!(
            call_cap(&e, req, WORKER_REPLY)?,
            Call::AppError(-102),
            "{req}"
        );
        // The handle is still usable: a small page of another conversation answers.
        let small = json!({"op":"conversations.timeline","conversationId":902,"limit":5});
        let Call::Ok(b) = call_cap(&e, &small, WORKER_REPLY)? else {
            return Err(format!("{small} after {req}: no ok page").into());
        };
        let v: Value = serde_json::from_slice(&b)?;
        assert!(
            v.pointer("/ok/items").and_then(Value::as_array).is_some(),
            "{small}: {v}"
        );
    }
    // `deals.page` keeps its row limit: a small page of the same deals answers.
    let Call::Ok(b) = call_cap(
        &e,
        &json!({"op":"deals.page","leadId":701,"limit":5}),
        WORKER_REPLY,
    )?
    else {
        return Err("deals.page limit 5: no ok page".into());
    };
    let v: Value = serde_json::from_slice(&b)?;
    assert_eq!(
        v.pointer("/ok/items")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(5)
    );
    Ok(())
}

/// #261: 60 messages of 20,000 bytes (1.2 MB) in one conversation. Every timeline page stays
/// under `PAGE_BYTE_BUDGET` bytes of items (so under the 1 MB reply cap) and ends early with a
/// cursor; walking the cursors answers every message exactly once: pages go from newest to oldest,
/// items within a page oldest first (as v3).
#[test]
fn timeline_pages_stop_at_the_byte_budget() -> Res<()> {
    let g = golden("timeline_01_")?;
    let seed = g
        .pointer("/input/seedSql")
        .and_then(Value::as_str)
        .ok_or("seedSql")?;
    let e = env(
        "budget",
        &format!("{seed}\n{}", big_messages(50_001, 60, 20_000, "2026-09-01")),
    )?;
    let budget = usize::try_from(db::PAGE_BYTE_BUDGET)?;
    for first in timeline_requests(100) {
        let mut req = first.clone();
        let mut page_ids: Vec<Vec<i64>> = Vec::new();
        let mut pages = 0;
        loop {
            let Call::Ok(b) = call_cap(&e, &req, WORKER_REPLY)? else {
                return Err(format!("{req}: no ok page").into());
            };
            pages += 1;
            assert!(pages < 50, "{first}: too many pages");
            let v: Value = serde_json::from_slice(&b)?;
            let page = at(&v, "ok");
            let items = at(page, "items").as_array().ok_or("items")?;
            assert!(!items.is_empty(), "{req}: empty page");
            let item_bytes: usize = items
                .iter()
                .map(|i| serde_json::to_vec(i).map(|v| v.len() + 1))
                .sum::<Result<usize, _>>()?;
            assert!(
                items.len() == 1 || item_bytes <= budget + budget / 10,
                "{req}: {} items, {item_bytes} bytes",
                items.len()
            );
            assert!(b.len() < WORKER_REPLY, "{req}: reply of {} bytes", b.len());
            page_ids.push(
                items
                    .iter()
                    .filter_map(|i| i.get("id").and_then(Value::as_i64))
                    .collect(),
            );
            let next = at(page, "nextCursor");
            if next.is_null() {
                break;
            }
            if let Some(o) = req.as_object_mut() {
                o.insert("before".into(), next.clone());
            }
        }
        assert!(pages >= 2, "{first}: 1.2 MB fitted one page");
        // Oldest page first, then each page's own order (oldest first): the whole timeline, oldest first.
        let ids: Vec<i64> = page_ids.iter().rev().flatten().copied().collect();
        let mut seen = std::collections::HashSet::new();
        assert!(
            ids.iter().all(|id| seen.insert(*id)),
            "{first}: an id twice"
        );
        let big: Vec<i64> = ids.iter().copied().filter(|id| *id > 50_000).collect();
        let want: Vec<i64> = (50_001..=50_060).collect();
        assert_eq!(
            big, want,
            "{first}: big messages, oldest first across pages"
        );
    }
    Ok(())
}
