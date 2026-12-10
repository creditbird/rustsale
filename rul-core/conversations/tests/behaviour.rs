//! Behaviour outside the golden fixtures: channel-set filter, malformed requests, error codes,
//! Zalo edge cases and Messenger de-duplication.

use rustsale_rul_conversations::ops::{self, SYM_NORMALIZE, SYM_UTIL};
use rustsale_rul_conversations::plugin::{compile_linked, Call, Loaded};
use rustsale_rul_conversations::rt::{ERR_INVALID_REQUEST, ERR_OUT_TOO_SMALL, ERR_UNSUPPORTED};
use serde_json::{json, Value};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

const NOW_MS: i64 = 1_789_000_000_123;

fn load() -> Res<Loaded> {
    let img = compile_linked(&ops::module()?.render()?)?;
    Ok(img.load(&std::env::temp_dir())?)
}

fn call_raw(lib: &Loaded, sym: &str, input: &[u8], cap: usize) -> Res<Call> {
    match sym {
        SYM_UTIL => Ok(lib.util(input, cap)?),
        SYM_NORMALIZE => Ok(lib.normalize(input, cap)?),
        other => Err(format!("not a conversations export: {other}").into()),
    }
}

fn call_json(lib: &Loaded, sym: &str, req: &Value) -> Res<Value> {
    match call_raw(lib, sym, &serde_json::to_vec(req)?, 200_000)? {
        Call::Ok(b) => Ok(serde_json::from_slice(&b)?),
        other => Err(format!("{sym}: {other:?}").into()),
    }
}

fn ids(v: &Value) -> Vec<i64> {
    v.get("items")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|i| i.get("id").and_then(Value::as_i64))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn channel_filter_keeps_selected_channels_only() -> Res<()> {
    let lib = load()?;
    let items = json!([
        {"id": 1, "channel": "zalo"}, {"id": 2, "channel": "email"}, {"id": 3, "channel": "x"},
        {"id": 4}, {"id": 5, "channel": "whatsapp"}
    ]);
    let filter = |channels: Value| json!({"op": "channel_filter", "input": {"channels": channels, "items": items}});

    let out = call_json(&lib, SYM_UTIL, &filter(json!(["zalo", "whatsapp", "zalo"])))?;
    assert_eq!(out.get("ok"), Some(&json!(true)));
    assert_eq!(ids(&out), vec![1, 5]);
    assert_eq!(out.get("count"), Some(&json!(2)));
    // Items are passed through untouched.
    assert_eq!(
        out.pointer("/items/0"),
        Some(&json!({"id": 1, "channel": "zalo"}))
    );

    // An empty set selects nothing (same as the original `channels.contains(..)` filter).
    let out = call_json(&lib, SYM_UTIL, &filter(json!([])))?;
    assert_eq!((ids(&out), out.get("count")), (vec![], Some(&json!(0))));

    // Channel names are exact, lower-case identifiers; one bad name rejects the request.
    let out = call_json(&lib, SYM_UTIL, &filter(json!(["Zalo"])))?;
    assert_eq!(out, json!({"ok": false, "error": "unknown channel: Zalo"}));
    let out = call_json(&lib, SYM_UTIL, &filter(json!([5])))?;
    assert_eq!(out, json!({"ok": false, "error": "unknown channel: "}));
    Ok(())
}

#[test]
fn malformed_requests_return_error_codes() -> Res<()> {
    let lib = load()?;
    for (sym, input) in [
        (SYM_UTIL, &b"{not json"[..]),
        (SYM_UTIL, b"[]"),
        (SYM_NORMALIZE, br#"{"channel":"zalo"}"#),
        (SYM_NORMALIZE, br#"{"channel":"whatsapp","message":5}"#),
    ] {
        let r = call_raw(&lib, sym, input, 4096)?;
        assert_eq!(
            r,
            Call::AppError(ERR_INVALID_REQUEST),
            "{}",
            String::from_utf8_lossy(input)
        );
    }
    for (sym, input) in [
        (SYM_UTIL, &br#"{"op":"nope"}"#[..]),
        (SYM_NORMALIZE, br#"{"channel":"sms"}"#),
    ] {
        assert_eq!(
            call_raw(&lib, sym, input, 4096)?,
            Call::AppError(ERR_UNSUPPORTED)
        );
    }
    // Output buffer too small: an error code, never a truncated document.
    let req = br#"{"op":"channel_parse","input":{"channels":["zalo","whatsapp","messenger"]}}"#;
    assert_eq!(
        call_raw(&lib, SYM_UTIL, req, 8)?,
        Call::AppError(ERR_OUT_TOO_SMALL)
    );
    Ok(())
}

#[test]
fn zalo_sticker_quote_and_ext_mentions() -> Res<()> {
    let lib = load()?;
    let content = json!({"id": 123, "catId": 5, "type": 7, "url": "https://s/1.webp"}).to_string();
    let ext = json!({"mentions": [{"uid": "-1", "pos": 0, "len": 3}, {"uid": "u9", "offset": "1", "len": 2, "text": "@B"}]})
        .to_string();
    let req = json!({
        "channel": "zalo", "nowMs": NOW_MS, "providerAccountKey": "k", "accountDisplayName": "khách",
        "selfUid": "s", "threadType": 0,
        "data": {
            "msgId": "m1", "cliMsgId": "c1", "msgType": "chat.sticker", "uidFrom": "u1", "idTo": "0",
            "dName": " Khách ", "ts": "abc", "content": content,
            "quote": {"ownerId": 12345, "cliMsgId": "77", "globalMsgId": "-5", "cliMsgType": 31,
                      "ts": 1_788_256_800_000_i64, "msg": "hỏi giá"},
            "propertyExt": {"ext": ext}
        }
    });
    let out = call_json(&lib, SYM_NORMALIZE, &req)?;
    assert_eq!(out.get("direction"), Some(&json!("inbound")));
    // Unparseable `ts` falls back to the host clock.
    assert_eq!(
        out.get("providerTimestamp"),
        Some(&json!("2026-09-10T00:26:40.123Z"))
    );
    assert_eq!(out.get("contentType"), Some(&json!("sticker")));
    assert!(
        out.get("reply").is_some_and(Value::is_object),
        "quote becomes a reply: {out}"
    );
    Ok(())
}

#[test]
fn messenger_skips_threads_and_deduplicates() -> Res<()> {
    let lib = load()?;
    let threads = json!([
        {"id": "t1", "updated_time": "x", "participants": {"data": [{"id": "p"}]},
         "messages": {"data": [{"id": "a", "from": {"id": "p"}, "created_time": "bad"}]}},
        {"id": "t2", "participants": {"data": [{"id": "p"}, {"id": " c1 "}]}, "updated_time": "",
         "messages": {"data": [
            {"id": "a", "created_time": "", "from": {"id": "c1"}},
            {"id": "a", "created_time": ""},
            {"id": "b", "created_time": "", "attachments": {"data": [{"video_data": {"url": "v", "preview_url": "pv"}}, {"name": "x"}]}}
         ]}}
    ]);
    let req = json!({"channel": "messenger", "nowMs": NOW_MS, "pageId": "p", "threads": threads,
                     "knownMessages": [["t2", "b"]]});
    let out = call_json(&lib, SYM_NORMALIZE, &req)?;
    // t1 has no customer participant.
    assert_eq!(out.get("skippedThreads"), Some(&json!(1)));
    let msgs = out
        .pointer("/threads/0/messages")
        .and_then(Value::as_array)
        .ok_or("messages")?;
    let new: Vec<bool> = msgs
        .iter()
        .filter_map(|m| m.get("isNew").and_then(Value::as_bool))
        .collect();
    // `a` is new, its repeat is not, `b` is already stored.
    assert_eq!(new, vec![true, false, false]);
    assert_eq!(out.get("newMessagesCount"), Some(&json!(1)));
    assert_eq!(
        out.pointer("/threads/0/customer/externalId"),
        Some(&json!("c1"))
    );
    // Only attachments with a URL are kept.
    assert_eq!(
        out.pointer("/threads/0/messages/2/attachments")
            .and_then(Value::as_array)
            .map(Vec::len),
        Some(1)
    );

    // Batch limits are enforced, not silently truncated.
    let many: Vec<Value> = (0..1001)
        .map(|i| json!({"id": format!("m{i}"), "created_time": "", "from": {"id": "c"}}))
        .collect();
    let big = json!({"channel": "messenger", "nowMs": NOW_MS, "pageId": "p", "knownMessages": [],
        "threads": [{"id": "t", "updated_time": "", "participants": {"data": [{"id": "c"}]}, "messages": {"data": many}}]});
    let r = call_raw(&lib, SYM_NORMALIZE, &serde_json::to_vec(&big)?, 900_000)?;
    assert_eq!(r, Call::AppError(ERR_INVALID_REQUEST));
    Ok(())
}
