//! Requests, replies and events (`WORKER_PROTOCOL.md` sections 2 and 4, plus section 8 for the engine).
//!
//! ```json
//! {"id": 7, "op": "facebook.discoverPages", "args": {"token": "..."}}
//! {"id": 7, "ok": {...}}
//! {"id": 7, "err": {"code": -104, "message": "unsupported op"}}
//! {"id": 7, "err": "legacy domain message"}
//! {"event": "catalog-progress", "data": {...}}
//! ```

use serde_json::value::RawValue;
use std::collections::BTreeMap;

/// Lines over this many bytes are refused with `-100` before they are parsed.
pub const MAX_PARSE_BYTES: usize = 524_288;
/// A reply or event line may not be longer than this.
pub const MAX_REPLY_BYTES: usize = 1_000_000;
/// Longest `id` (raw JSON text).
pub const MAX_ID_BYTES: usize = 128;
/// Longest event name.
pub const MAX_EVENT_NAME_BYTES: usize = 64;

/// The line is not a valid request.
pub const ERR_INVALID_REQUEST: i64 = -100;
/// The op's result does not fit in [`MAX_REPLY_BYTES`].
pub const ERR_REPLY_TOO_LARGE: i64 = -102;
/// Unknown `op`.
pub const ERR_UNSUPPORTED_OP: i64 = -104;
/// The request line filled the line buffer.
pub const ERR_LINE_TOO_LONG: i64 = -106;
/// Bad `id`.
pub const ERR_BAD_ID: i64 = -107;
/// Engine only: the lane of the op has no free slot (too many requests in flight).
pub const ERR_BUSY: i64 = -108;
/// Engine only: the engine failed internally (for example an op returned invalid JSON).
pub const ERR_INTERNAL: i64 = -109;

pub const MSG_INVALID_REQUEST: &str = "invalid request";
pub const MSG_REPLY_TOO_LARGE: &str = "reply larger than 1000000 bytes";
pub const MSG_UNSUPPORTED_OP: &str = "unsupported op";
pub const MSG_LINE_TOO_LONG: &str = "request line of 1048576 bytes or more";
pub const MSG_BAD_ID: &str = "id must be a number, string or null (max 128 bytes)";
pub const MSG_BUSY: &str = "engine busy: too many requests in flight";
pub const MSG_INTERNAL: &str = "internal engine error";

/// The raw JSON text of a request `id` (number, string or `null`), copied back unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawId(String);

impl RawId {
    /// The id of a request that had none.
    pub fn null() -> Self {
        Self(String::from("null"))
    }

    /// Accepts the raw JSON text of a number, string or `null` of at most [`MAX_ID_BYTES`] bytes.
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim();
        if raw.len() > MAX_ID_BYTES {
            return None;
        }
        let first = *raw.as_bytes().first()?;
        let allowed = first == b'"' || first == b'-' || first.is_ascii_digit() || raw == "null";
        allowed.then(|| Self(raw.to_string()))
    }

    /// The raw JSON text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The `args` object of a request, as raw JSON text (`{}` when absent).
#[derive(Debug, Clone)]
pub struct Args(Option<Box<RawValue>>);

impl Args {
    /// The raw JSON text of an object.
    pub fn as_str(&self) -> &str {
        match &self.0 {
            Some(raw) => raw.get(),
            None => "{}",
        }
    }
}

/// A parsed request.
#[derive(Debug, Clone)]
pub struct Request {
    pub id: RawId,
    pub op: String,
    pub args: Args,
}

/// A line that is not a valid request: answer it with [`reply_code`] and keep serving.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejection {
    pub id: RawId,
    pub code: i64,
    pub message: &'static str,
}

/// Parses one request line.
///
/// # Errors
/// A [`Rejection`] with the code of `WORKER_PROTOCOL.md` section 4. The `id` is `null` when it could not be read.
pub fn parse_request(line: &[u8]) -> Result<Request, Rejection> {
    let invalid = |id: RawId| Rejection {
        id,
        code: ERR_INVALID_REQUEST,
        message: MSG_INVALID_REQUEST,
    };
    if line.len() > MAX_PARSE_BYTES {
        return Err(invalid(RawId::null()));
    }
    let map: BTreeMap<String, Box<RawValue>> =
        serde_json::from_slice(line).map_err(|_| invalid(RawId::null()))?;
    let id = match map.get("id") {
        None => RawId::null(),
        Some(raw) => RawId::parse(raw.get()).ok_or(Rejection {
            id: RawId::null(),
            code: ERR_BAD_ID,
            message: MSG_BAD_ID,
        })?,
    };
    let op = map
        .get("op")
        .and_then(|raw| serde_json::from_str::<String>(raw.get()).ok())
        .ok_or_else(|| invalid(id.clone()))?;
    let args = match map.get("args") {
        None => Args(None),
        Some(raw) if raw.get().trim_start().starts_with('{') => Args(Some(raw.clone())),
        Some(_) => return Err(invalid(id)),
    };
    Ok(Request { id, op, args })
}

fn json_string(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| String::from("\"\""))
}

/// `{"id":<id>,"ok":<ok>}`; `ok` must be single-line JSON (see [`is_single_line_json`]).
pub fn reply_ok(id: &RawId, ok: &str) -> String {
    format!("{{\"id\":{},\"ok\":{ok}}}", id.as_str())
}

/// `{"id":<id>,"err":{"code":<code>,"message":"..."}}`: a protocol or engine error.
pub fn reply_code(id: &RawId, code: i64, message: &str) -> String {
    format!(
        "{{\"id\":{},\"err\":{{\"code\":{code},\"message\":{}}}}}",
        id.as_str(),
        json_string(message)
    )
}

/// `{"id":<id>,"err":"..."}`: an application (domain) error, the legacy v3 message.
pub fn reply_domain(id: &RawId, text: &str) -> String {
    format!("{{\"id\":{},\"err\":{}}}", id.as_str(), json_string(text))
}

/// `{"event":"<name>","data":<data>}`; `data` must be single-line JSON.
pub fn event_line(name: &str, data: &str) -> String {
    format!("{{\"event\":{},\"data\":{data}}}", json_string(name))
}

/// Event names are kebab-case: `a-z`, digits and single dashes, starting with a letter.
pub fn is_valid_event_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    let Some(first) = bytes.first() else {
        return false;
    };
    bytes.len() <= MAX_EVENT_NAME_BYTES
        && first.is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && !name.ends_with('-')
        && !name.contains("--")
}

/// One valid JSON value with no line break, so it cannot split an NDJSON line.
pub fn is_single_line_json(text: &str) -> bool {
    !text.bytes().any(|b| b == b'\n' || b == b'\r')
        && serde_json::from_str::<&RawValue>(text).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rej(line: &str) -> Rejection {
        parse_request(line.as_bytes()).unwrap_err()
    }

    #[test]
    fn parses_a_request_and_keeps_the_raw_id() {
        let r = parse_request(br#"{"id": 1.50, "op": "a.b", "args": {"x": [1, 2]}}"#).unwrap();
        assert_eq!(r.id.as_str(), "1.50");
        assert_eq!(r.op, "a.b");
        assert_eq!(r.args.as_str(), r#"{"x": [1, 2]}"#);
    }

    #[test]
    fn id_may_be_a_string_or_null_or_absent_and_args_default_to_empty() {
        assert_eq!(
            parse_request(br#"{"id":"sup-1","op":"ping"}"#)
                .unwrap()
                .id
                .as_str(),
            r#""sup-1""#
        );
        assert_eq!(
            parse_request(br#"{"id":null,"op":"x"}"#)
                .unwrap()
                .id
                .as_str(),
            "null"
        );
        let r = parse_request(br#"{"op":"x"}"#).unwrap();
        assert_eq!(r.id.as_str(), "null");
        assert_eq!(r.args.as_str(), "{}");
    }

    #[test]
    fn a_bad_id_is_107_with_a_null_id() {
        for line in [
            r#"{"id":true,"op":"x"}"#,
            r#"{"id":[1],"op":"x"}"#,
            r#"{"id":{"a":1},"op":"x"}"#,
        ] {
            let r = rej(line);
            assert_eq!((r.code, r.id.as_str()), (ERR_BAD_ID, "null"), "{line}");
        }
        let long = format!(r#"{{"id":"{}","op":"x"}}"#, "a".repeat(MAX_ID_BYTES));
        assert_eq!(rej(&long).code, ERR_BAD_ID);
    }

    #[test]
    fn invalid_lines_are_100_and_keep_the_id_when_it_was_read() {
        for line in ["", "nope", "[1]", "42", r#"{"id":1}"#] {
            assert_eq!(rej(line).code, ERR_INVALID_REQUEST, "{line}");
        }
        let r = rej(r#"{"id":5,"op":7}"#);
        assert_eq!((r.code, r.id.as_str()), (ERR_INVALID_REQUEST, "5"));
        let r = rej(r#"{"id":6,"op":"x","args":null}"#);
        assert_eq!((r.code, r.id.as_str()), (ERR_INVALID_REQUEST, "6"));
        let r = rej(r#"{"id":6,"op":"x","args":[1]}"#);
        assert_eq!((r.code, r.id.as_str()), (ERR_INVALID_REQUEST, "6"));
    }

    #[test]
    fn a_line_over_the_parser_limit_is_100() {
        let line = format!(
            r#"{{"id":1,"op":"x","args":{{"p":"{}"}}}}"#,
            "a".repeat(MAX_PARSE_BYTES)
        );
        let r = parse_request(line.as_bytes()).unwrap_err();
        assert_eq!((r.code, r.id.as_str()), (ERR_INVALID_REQUEST, "null"));
    }

    #[test]
    fn replies_are_single_lines_of_valid_json() {
        let id = RawId::parse("\"a\"").unwrap();
        let ok = reply_ok(&id, "\"pong\"");
        assert_eq!(ok, r#"{"id":"a","ok":"pong"}"#);
        let err = reply_code(&id, ERR_UNSUPPORTED_OP, "line\nbreak \"q\"");
        assert!(!err.contains('\n'));
        assert!(serde_json::from_str::<serde_json::Value>(&err).is_ok());
        assert_eq!(reply_domain(&id, "boom"), r#"{"id":"a","err":"boom"}"#);
        assert_eq!(
            event_line("engine-lag", r#"{"dropped":3}"#),
            r#"{"event":"engine-lag","data":{"dropped":3}}"#
        );
    }

    #[test]
    fn event_names_are_kebab_case() {
        for ok in ["zalo-qr-code", "catalog-progress", "a", "x1-y2"] {
            assert!(is_valid_event_name(ok), "{ok}");
        }
        for bad in ["", "Zalo", "zalo.qr", "zalo_qr", "-a", "a-", "a--b", "1a"] {
            assert!(!is_valid_event_name(bad), "{bad}");
        }
        assert!(!is_valid_event_name(&"a".repeat(MAX_EVENT_NAME_BYTES + 1)));
    }

    #[test]
    fn single_line_json_rejects_breaks_and_invalid_text() {
        assert!(is_single_line_json(r#"{"a":[1,2]}"#));
        assert!(is_single_line_json("true"));
        assert!(!is_single_line_json("{\"a\":\n1}"));
        assert!(!is_single_line_json("{"));
        assert!(!is_single_line_json(""));
    }
}
