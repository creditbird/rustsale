//! Lone UTF-16 surrogate escapes (`\uD800..\uDFFF` without its pair) in request strings.
//!
//! The Rust originals read these members into `String` (or through `serde_json::Value`), and
//! serde_json refuses a lone surrogate, so the whole message fails to deserialize. The module
//! must answer `ERR_INVALID_REQUEST` (-100) for the same inputs: no trap, and no output that
//! carries the escape on (a Rust reader would reject that output).
//!
//! * M2 (QA #141): Zalo `quote.globalMsgId` / `cliMsgId` / `ts` / `cliMsgType` trapped with
//!   status 71 (`q_u64` used the `-1` "not a string" result as a string).
//! * L2 (QA #141): WhatsApp `text`, `quote.stanza_id`, `attachments[].url`, `mentions[]`, ...
//!   were copied to the output verbatim.
//!
//! Every case is checked against the reference deserializer (`zca_rs::models::TQuote`,
//! `rustsale_core::...::RawWhatsAppMessage`) on the very same bytes, plus a paired-surrogate
//! control that both sides must accept.

use rustsale_core::conversation::whatsapp::normalizer::{RawWhatsAppMessage, WhatsAppNormalizer};
use rustsale_rul_conversations::plugin::{compile_linked, Call, ImageBacking, Loaded};
use rustsale_rul_conversations::{ops, rt::ERR_INVALID_REQUEST};
use serde_json::Value;
use zca_rs::models::TQuote;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

const NOW_MS: i64 = 1_789_000_000_123;
const CAP: usize = 200_000;
/// Placeholder string value replaced by a raw JSON escape sequence.
const HOLE: &str = "\"@HOLE@\"";

/// Lone surrogates as raw JSON string bodies (leading, trailing, after / before other text).
const LONE: [&str; 6] = [
    r"\ud83d", r"\udc00", r"1\ud83d", r"\ud83dX", r"\ud83dA", r"\ud83dA",
];
/// A valid surrogate pair (U+1F600) — accepted by serde and the module alike.
const PAIR: &str = r"😀";

fn load() -> Res<Loaded> {
    let img = compile_linked(&ops::module()?.render()?)?;
    let lib = img.load(&std::env::temp_dir())?;
    assert_eq!(
        lib.backing(),
        ImageBacking::Memfd,
        "image must not touch the filesystem"
    );
    Ok(lib)
}

fn fill(template: &str, body: &str) -> Res<String> {
    if !template.contains(HOLE) {
        return Err(format!("no {HOLE} in {template}").into());
    }
    Ok(template.replacen(HOLE, &format!("\"{body}\""), 1))
}

fn output(r: &Call) -> Res<Value> {
    match r {
        Call::Ok(bytes) => Ok(serde_json::from_slice(bytes)?),
        other => Err(format!("expected Ok, got {other:?}").into()),
    }
}

// ---- M2: Zalo quote numbers as strings --------------------------------------------------------

fn zalo_request(quote: &str) -> String {
    format!(
        r#"{{"channel":"zalo","nowMs":{NOW_MS},"providerAccountKey":"z1","selfUid":"s","threadType":0,
"data":{{"msgId":"m1","cliMsgId":"c1","msgType":"webchat","uidFrom":"u1","idTo":"g1","dName":"K",
"ts":"1788260400000","content":"x","quote":{quote}}}}}"#
    )
}

#[test]
fn zalo_quote_numbers_with_lone_surrogate_are_invalid_like_tquote() -> Res<()> {
    let lib = load()?;
    for field in ["globalMsgId", "cliMsgId", "ts", "cliMsgType"] {
        let template = format!(r#"{{"ownerId":"u9","msg":"hoi","{field}":{HOLE}}}"#);
        for body in LONE {
            let quote = fill(&template, body)?;
            let reference = serde_json::from_str::<TQuote>(&quote);
            assert!(
                reference.is_err(),
                "TQuote accepted {quote}: reference changed?"
            );
            let r = lib.normalize(zalo_request(&quote).as_bytes(), CAP)?;
            assert_eq!(
                r,
                Call::AppError(ERR_INVALID_REQUEST),
                "quote.{field} = \"{body}\""
            );
        }
        // Control: a paired surrogate is a valid (non-numeric) string; zca reads it as 0.
        let quote = fill(&template, PAIR)?;
        let reference = serde_json::from_str::<TQuote>(&quote)?;
        let r = lib.normalize(zalo_request(&quote).as_bytes(), CAP)?;
        let out = output(&r)?;
        let reply = out.get("reply").ok_or("no reply")?;
        let (key, want) = match field {
            "globalMsgId" => ("providerMessageId", reference.global_msg_id.to_string()),
            "cliMsgId" => ("providerClientMessageId", reference.cli_msg_id.to_string()),
            "cliMsgType" => ("contentType", reference.cli_msg_type.to_string()),
            _ => ("occurredAt", String::new()),
        };
        if !want.is_empty() {
            assert_eq!(reply.get(key), Some(&Value::String(want)), "{field} pair");
        }
    }
    Ok(())
}

// ---- L2: WhatsApp strings ---------------------------------------------------------------------

/// A valid `RawWhatsAppMessage` with every string member that serde reads; `hole` (a JSON
/// pointer-ish name) is replaced by [`HOLE`].
fn wa_message(hole: &str) -> Res<String> {
    let mut v = serde_json::json!({
        "id": "wa-1", "chat_jid": "84912345678@s.whatsapp.net", "is_from_me": false,
        "sender_jid": "84912345678@s.whatsapp.net", "sender_name": "Khach", "text": "chao",
        "timestamp": "2026-09-01T11:00:00Z", "mentions": ["84900000000@s.whatsapp.net"],
        "attachments": [{
            "media_type": "image", "mime_type": "image/jpeg", "file_name": "a.jpg",
            "size_bytes": 10, "url": "https://x/1.jpg", "thumbnail_url": "https://x/t.jpg",
            "direct_path": "/d", "media_key": "k", "file_sha256": "s", "file_enc_sha256": "e"
        }],
        "quote": {"stanza_id": "q1", "participant_jid": "84900000000@s.whatsapp.net",
                  "text": "gia?", "media_type": "image", "timestamp": "2026-09-01T10:00:00Z"}
    });
    let slot = v.pointer_mut(hole).ok_or_else(|| format!("no {hole}"))?;
    *slot = Value::String("@HOLE@".into());
    Ok(serde_json::to_string(&v)?)
}

fn wa_request(message: &str) -> String {
    format!(
        r#"{{"channel":"whatsapp","nowMs":{NOW_MS},"providerAccountKey":"wa-acc-01","accountDisplayName":"WA Business","message":{message}}}"#
    )
}

const WA_STRINGS: [&str; 20] = [
    "/id",
    "/chat_jid",
    "/sender_jid",
    "/sender_name",
    "/text",
    "/timestamp",
    "/mentions/0",
    "/attachments/0/media_type",
    "/attachments/0/mime_type",
    "/attachments/0/file_name",
    "/attachments/0/url",
    "/attachments/0/thumbnail_url",
    "/attachments/0/direct_path",
    "/attachments/0/media_key",
    "/attachments/0/file_sha256",
    "/attachments/0/file_enc_sha256",
    "/quote/stanza_id",
    "/quote/participant_jid",
    "/quote/text",
    "/quote/media_type",
];

#[test]
fn whatsapp_strings_with_lone_surrogate_are_invalid_like_raw_whatsapp_message() -> Res<()> {
    let lib = load()?;
    for hole in WA_STRINGS.iter().copied().chain(["/quote/timestamp"]) {
        let template = wa_message(hole)?;
        for body in LONE {
            let msg = fill(&template, body)?;
            let reference = serde_json::from_str::<RawWhatsAppMessage>(&msg);
            assert!(
                reference.is_err(),
                "RawWhatsAppMessage accepted {hole} = \"{body}\": reference changed?"
            );
            let r = lib.normalize(wa_request(&msg).as_bytes(), CAP)?;
            assert_eq!(
                r,
                Call::AppError(ERR_INVALID_REQUEST),
                "{hole} = \"{body}\""
            );
        }
    }
    Ok(())
}

#[test]
fn whatsapp_text_with_surrogate_pair_matches_reference() -> Res<()> {
    let lib = load()?;
    let msg = fill(&wa_message("/text")?, &format!("hi {PAIR}"))?;
    let raw: RawWhatsAppMessage = serde_json::from_str(&msg)?;
    let want = WhatsAppNormalizer::normalize_message("wa-acc-01", Some("WA Business"), &raw)?;
    let r = lib.normalize(wa_request(&msg).as_bytes(), CAP)?;
    let out = output(&r)?;
    let text = want.text_content.ok_or("reference has no text")?;
    assert_eq!(text, "hi \u{1F600}");
    assert_eq!(out.get("textContent"), Some(&Value::String(text.clone())));
    assert_eq!(
        out.pointer("/content/text"),
        Some(&Value::String(text)),
        "content.text"
    );
    Ok(())
}
