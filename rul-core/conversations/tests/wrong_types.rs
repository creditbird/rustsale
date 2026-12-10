//! Schema checks: a member of the wrong JSON type, `null` where the reference type is not an
//! `Option`, or a missing required member makes the whole request fail with
//! `ERR_INVALID_REQUEST` (-100), like `serde_json::from_value` failing in the Rust original.
//! Optional members accept absent and `null`.

use rustsale_rul_conversations::plugin::{compile_linked, Call, Loaded, SYM_NORMALIZE, SYM_UTIL};
use rustsale_rul_conversations::{ops, rt::ERR_INVALID_REQUEST};
use serde_json::{json, Value};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

const NOW_MS: i64 = 1_789_000_000_123;
const CAP: usize = 200_000;

/// How one case changes a valid request.
enum Edit {
    /// Replace (or add) the member at this JSON pointer.
    Set(&'static str, Value),
    /// Remove the member at this JSON pointer.
    Drop(&'static str),
}

fn load() -> Res<Loaded> {
    let img = compile_linked(&ops::module()?.render()?)?;
    Ok(img.load(&std::env::temp_dir())?)
}

fn call(lib: &Loaded, sym: &str, req: &Value) -> Res<Call> {
    let bytes = serde_json::to_vec(req)?;
    match sym {
        SYM_UTIL => Ok(lib.util(&bytes, CAP)?),
        SYM_NORMALIZE => Ok(lib.normalize(&bytes, CAP)?),
        other => Err(format!("not a conversations export: {other}").into()),
    }
}

fn apply(base: &Value, edit: &Edit) -> Res<Value> {
    let mut v = base.clone();
    let ptr = match edit {
        Edit::Set(p, _) | Edit::Drop(p) => *p,
    };
    let (parent, last) = ptr.rsplit_once('/').ok_or("pointer")?;
    let holder = v
        .pointer_mut(parent)
        .ok_or_else(|| format!("no {parent}"))?;
    match (holder, edit) {
        (Value::Object(o), Edit::Set(_, x)) => {
            o.insert(last.into(), x.clone());
        }
        (Value::Object(o), Edit::Drop(_)) => {
            o.remove(last).ok_or_else(|| format!("no {ptr}"))?;
        }
        (Value::Array(a), Edit::Set(_, x)) => {
            let slot = a.get_mut(last.parse::<usize>()?).ok_or("index")?;
            *slot = x.clone();
        }
        _ => return Err(format!("cannot edit {ptr}").into()),
    }
    Ok(v)
}

fn describe(edit: &Edit) -> String {
    match edit {
        Edit::Set(p, x) => format!("{p} = {x}"),
        Edit::Drop(p) => format!("without {p}"),
    }
}

/// `base` must succeed; every `bad` edit must fail with -100 and every `fine` edit must succeed.
fn check(sym: &str, base: &Value, bad: &[Edit], fine: &[Edit]) -> Res<()> {
    let lib = load()?;
    let ok = call(&lib, sym, base)?;
    assert!(matches!(ok, Call::Ok(_)), "valid request refused: {ok:?}");
    for e in bad {
        let r = call(&lib, sym, &apply(base, e)?)?;
        assert_eq!(r, Call::AppError(ERR_INVALID_REQUEST), "{}", describe(e));
    }
    for e in fine {
        let r = call(&lib, sym, &apply(base, e)?)?;
        assert!(matches!(r, Call::Ok(_)), "{}: {r:?}", describe(e));
    }
    Ok(())
}

#[test]
fn whatsapp_wrong_types_are_invalid_requests() -> Res<()> {
    let base = json!({
        "channel": "whatsapp", "nowMs": NOW_MS, "providerAccountKey": "wa-acc-01",
        "accountDisplayName": "WA Business",
        "message": {
            "id": "wa-1", "chat_jid": "84912345678@s.whatsapp.net", "is_from_me": false,
            "sender_jid": "84912345678@s.whatsapp.net", "sender_name": "Khách", "text": "chào",
            "timestamp": "2026-09-01T11:00:00Z", "mentions": ["84900000000@s.whatsapp.net"],
            "attachments": [{"media_type": "image", "mime_type": "image/jpeg", "size_bytes": 10,
                             "url": "https://x/1.jpg"}],
            "quote": {"stanza_id": "q1", "participant_jid": "84900000000@s.whatsapp.net",
                      "text": "giá?"}
        }
    });
    use Edit::{Drop, Set};
    let bad = [
        Set("/message/id", json!(1)),
        Set("/message/id", Value::Null),
        Drop("/message/id"),
        Set("/message/chat_jid", json!(["x"])),
        Drop("/message/chat_jid"),
        Set("/message/is_from_me", json!("yes")),
        Set("/message/is_from_me", json!(0)),
        Drop("/message/is_from_me"),
        Set("/message/text", json!(5)),
        Set("/message/sender_jid", json!(true)),
        Set("/message/sender_name", json!({})),
        Set("/message/timestamp", json!(1_788_260_400)),
        Set("/message/mentions", json!("a")),
        Set("/message/mentions/0", json!(7)),
        Set("/message/attachments", json!({})),
        Set("/message/attachments/0", json!("img")),
        Set("/message/attachments/0/media_type", json!(3)),
        Set("/message/attachments/0/url", json!(1)),
        Set("/message/attachments/0/size_bytes", json!("10")),
        Set("/message/quote", json!("x")),
        Set("/message/quote/stanza_id", json!(1)),
        Drop("/message/quote/participant_jid"),
        Set("/providerAccountKey", json!(1)),
        Drop("/providerAccountKey"),
        Set("/accountDisplayName", json!(2)),
    ];
    let fine = [
        Set("/message/text", Value::Null),
        Drop("/message/text"),
        Drop("/message/attachments"),
        Drop("/message/mentions"),
        Set("/message/quote", Value::Null),
        Set("/accountDisplayName", Value::Null),
    ];
    check(SYM_NORMALIZE, &base, &bad, &fine)
}

#[test]
fn zalo_wrong_types_are_invalid_requests() -> Res<()> {
    let base = json!({
        "channel": "zalo", "nowMs": NOW_MS, "providerAccountKey": "zalo-imei-01",
        "accountDisplayName": "Sale 01", "selfUid": "s", "threadType": 0,
        "data": {
            "msgId": "m1", "cliMsgId": "c1", "msgType": "webchat", "uidFrom": "u1", "idTo": "0",
            "dName": "Khách", "ts": "1788260400000", "content": "chào",
            "quote": {"ownerId": "u9", "msg": "hỏi giá"}
        }
    });
    use Edit::{Drop, Set};
    let bad = [
        Set("/data/msgId", json!(1)),
        Drop("/data/msgId"),
        Set("/data/cliMsgId", json!(2)),
        Set("/data/msgType", json!(["webchat"])),
        Set("/data/uidFrom", json!(3)),
        Set("/data/idTo", json!(0)),
        Set("/data/dName", Value::Null),
        Drop("/data/dName"),
        Set("/data/ts", json!(5)),
        Drop("/data/ts"),
        Set("/data/quote", json!("x")),
        Set("/selfUid", json!(1)),
        Set("/threadType", json!("0")),
        Set("/providerAccountKey", Value::Null),
    ];
    let fine = [
        Set("/data/quote", Value::Null),
        Drop("/data/quote"),
        Drop("/selfUid"),
        Drop("/threadType"),
    ];
    check(SYM_NORMALIZE, &base, &bad, &fine)
}

#[test]
fn messenger_wrong_types_are_invalid_requests() -> Res<()> {
    let base = json!({
        "channel": "messenger", "nowMs": NOW_MS, "pageId": "p", "knownMessages": [],
        "threads": [{
            "id": "t1", "updated_time": "2026-09-01T11:00:00+0000",
            "participants": {"data": [{"id": "p", "name": "Shop"}, {"id": "c", "name": "Khách"}]},
            "messages": {"data": [{
                "id": "m1", "created_time": "2026-09-01T11:00:00+0000", "message": "chào",
                "from": {"id": "c", "name": "Khách"}, "to": {"data": [{"id": "p"}]},
                "attachments": {"data": [{"id": "a1", "size": 10,
                    "image_data": {"url": "https://x/1.jpg", "max_width": 10}}]}
            }]}
        }]
    });
    use Edit::{Drop, Set};
    let bad = [
        Set("/threads/0/id", json!(1)),
        Set("/threads/0/updated_time", json!(1)),
        Drop("/threads/0/updated_time"),
        Set("/threads/0/participants", json!([])),
        Set("/threads/0/participants/data", json!({})),
        Set("/threads/0/participants/data/0/id", json!(5)),
        Set("/threads/0/messages/data/0/id", json!(7)),
        Drop("/threads/0/messages/data/0/id"),
        Set("/threads/0/messages/data/0/created_time", Value::Null),
        Set("/threads/0/messages/data/0/message", json!(3)),
        Set("/threads/0/messages/data/0/from/id", json!(2)),
        Set("/threads/0/messages/data/0/from", json!("c")),
        Set("/threads/0/messages/data/0/to/data/0", json!("p")),
        Set(
            "/threads/0/messages/data/0/attachments/data/0/size",
            json!("10"),
        ),
        Set(
            "/threads/0/messages/data/0/attachments/data/0/image_data/url",
            json!(1),
        ),
        Set("/threads/0", json!("t1")),
        Set("/knownMessages", json!({})),
    ];
    let fine = [
        Set("/threads/0/messages/data/0/message", Value::Null),
        Drop("/threads/0/messages/data/0/from"),
        Drop("/threads/0/participants/data/0/name"),
        Drop("/threads/0/messages/data/0/attachments"),
        Drop("/knownMessages"),
    ];
    check(SYM_NORMALIZE, &base, &bad, &fine)
}

#[test]
fn util_list_elements_must_be_strings() -> Res<()> {
    use Edit::Set;
    let phones =
        json!({"op": "phone_digits", "nowMs": NOW_MS, "input": {"phones": ["0912 345 678"]}});
    check(
        SYM_UTIL,
        &phones,
        &[
            Set("/input/phones/0", json!(7)),
            Set("/input/phones/0", json!(true)),
            Set("/input/phones/0", json!({})),
            Set("/input/phones/0", Value::Null),
        ],
        &[],
    )?;
    let jids = json!({"op": "jid", "nowMs": NOW_MS,
                      "input": {"jids": ["84912345678@s.whatsapp.net"], "phoneToDirectJidInput": ""}});
    check(
        SYM_UTIL,
        &jids,
        &[
            Set("/input/jids/0", json!(1)),
            Set("/input/phoneToDirectJidInput", json!(84)),
        ],
        &[Set("/input/phoneToDirectJidInput", Value::Null)],
    )?;
    let leads = json!({"op": "resolve_lead", "nowMs": NOW_MS, "input": {"queries": ["0912345678"]},
                       "leads": [{"id": 1, "phone": "0912345678"}]});
    check(SYM_UTIL, &leads, &[Set("/input/queries/0", json!([]))], &[])
}
