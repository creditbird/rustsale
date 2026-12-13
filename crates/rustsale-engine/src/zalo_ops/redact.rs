//! Defense-in-depth redaction for Zalo error strings and stderr diagnostics.
//!
//! Ensures cookies (`zpw_sek`, `zpsid`, `Cookie`, `cookies_json`), session/secret keys,
//! auth headers, and inline `data:image/...;base64,...` blobs never leak across the
//! NDJSON stdout boundary or engine stderr logs.

/// Marker substituted for redacted secret values.
pub(crate) const REDACTED: &str = "[REDACTED]";

/// Marker substituted for stripped inline image data URLs.
pub(crate) const REDACTED_IMAGE: &str = "[REDACTED_IMAGE]";

/// Lowercase key needles whose following value must never cross NDJSON or logs.
/// Order matters: `bearer` runs before `authorization` so `Authorization: Bearer <token>` redacts
/// both the scheme and token cleanly.
const SENSITIVE_KEYS: &[&str] = &[
    "zpw_sek",
    "zpw_sekm",
    "zpsid",
    "zpsidv",
    "cookies_json",
    "set-cookie",
    "cookie",
    "secret_key",
    "secretkey",
    "session_key",
    "sessionkey",
    "bearer",
    "authorization",
    "image_base64",
    "imagebase64",
];

/// Redacts Zalo cookies, session/secret keys, bearer tokens, and inline image data URLs from `text`.
pub(crate) fn redact_secrets(text: &str) -> String {
    let without_data_urls = scrub_data_image_urls(text);
    scrub_sensitive_keys(&without_data_urls)
}

fn scrub_data_image_urls(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = find_ascii_case_insensitive(rest, "data:image/") {
        if let Some(prefix) = rest.get(..pos) {
            out.push_str(prefix);
        }
        out.push_str(REDACTED_IMAGE);
        let Some(after) = rest.get(pos..) else {
            return out;
        };
        let end = find_data_image_url_end(after);
        match after.get(end..) {
            Some(tail) => rest = tail,
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

fn find_data_image_url_end(after: &str) -> usize {
    // A `data:image/...` URI consists of a header ending at the first `,` (which legitimately
    // contains `;` parameters such as `;charset=utf-8;base64,`), followed by the base64/encoded
    // payload up to the next whitespace or delimiter.
    let mut header_end = 0usize;
    let mut saw_comma = false;
    for (byte_idx, ch) in after.char_indices() {
        if ch == ',' {
            header_end = byte_idx.saturating_add(ch.len_utf8());
            saw_comma = true;
            break;
        }
        if ch.is_whitespace() || matches!(ch, '"' | '\'' | ')' | '}' | ']') {
            return byte_idx;
        }
        header_end = byte_idx.saturating_add(ch.len_utf8());
    }
    if !saw_comma {
        return header_end;
    }

    let payload = after.get(header_end..).unwrap_or("");
    let payload_len = payload
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ')' | '}' | ']' | ';'))
        .unwrap_or(payload.len());
    header_end.saturating_add(payload_len)
}

fn scrub_sensitive_keys(input: &str) -> String {
    let mut current = input.to_string();
    for key in SENSITIVE_KEYS {
        current = scrub_single_key(&current, key);
    }
    current
}

fn scrub_single_key(input: &str, key_lower: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(pos) = find_ascii_case_insensitive(rest, key_lower) {
        let key_end = pos.saturating_add(key_lower.len());
        let Some(before) = rest.get(..pos) else {
            break;
        };
        let Some(matched_key) = rest.get(pos..key_end) else {
            break;
        };
        let Some(after_key) = rest.get(key_end..) else {
            break;
        };

        // Check word boundary before the key so unrelated words do not match mid-identifier.
        let prev_is_ident = before
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        if prev_is_ident {
            out.push_str(before);
            out.push_str(matched_key);
            rest = after_key;
            continue;
        }

        // Look for separator after optional closing quote and whitespace: `=`, `:`, or whitespace (for `Bearer <tok>`).
        let (sep_prefix, value_tail, opening_quote) =
            match split_key_value_separator(after_key, key_lower) {
                Some(parts) => parts,
                None => {
                    out.push_str(before);
                    out.push_str(matched_key);
                    rest = after_key;
                    continue;
                }
            };

        out.push_str(before);
        out.push_str(matched_key);
        out.push_str(sep_prefix);
        out.push_str(REDACTED);

        let value_end = find_value_end(value_tail, key_lower, opening_quote);
        match value_tail.get(value_end..) {
            Some(tail) => rest = tail,
            None => return out,
        }
    }

    out.push_str(rest);
    out
}

fn split_key_value_separator<'a>(
    after_key: &'a str,
    key_lower: &str,
) -> Option<(&'a str, &'a str, Option<char>)> {
    let mut idx = 0usize;
    let bytes = after_key.as_bytes();

    // Optional closing quote right after key name (JSON `"zpw_sek": "..."`).
    let had_closing_quote = matches!(bytes.get(idx), Some(b'"' | b'\''));
    if had_closing_quote {
        idx = idx.saturating_add(1);
    }

    // Optional spaces before separator.
    let space_start = idx;
    while matches!(bytes.get(idx), Some(b' ' | b'\t')) {
        idx = idx.saturating_add(1);
    }
    let had_space = idx > space_start;

    if key_lower == "bearer"
        && !had_closing_quote
        && had_space
        && !matches!(bytes.get(idx), Some(b'=' | b':'))
    {
        let opening_quote = match bytes.get(idx).copied() {
            Some(q @ (b'"' | b'\'')) => {
                idx = idx.saturating_add(1);
                Some(char::from(q))
            }
            _ => None,
        };
        return Some((after_key.get(..idx)?, after_key.get(idx..)?, opening_quote));
    }

    let sep = bytes.get(idx).copied()?;
    if sep != b'=' && sep != b':' {
        return None;
    }
    idx = idx.saturating_add(1);

    // Optional spaces after separator.
    while matches!(bytes.get(idx), Some(b' ' | b'\t')) {
        idx = idx.saturating_add(1);
    }

    // Keep opening quote if the value is quoted so JSON structure stays readable.
    let opening_quote = match bytes.get(idx).copied() {
        Some(q @ (b'"' | b'\'')) => {
            idx = idx.saturating_add(1);
            Some(char::from(q))
        }
        _ => None,
    };

    Some((after_key.get(..idx)?, after_key.get(idx..)?, opening_quote))
}

fn find_value_end(value_tail: &str, key_lower: &str, opening_quote: Option<char>) -> usize {
    if let Some(quote) = opening_quote {
        let mut escaped = false;
        for (byte_idx, ch) in value_tail.char_indices() {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == quote || ch == '\r' || ch == '\n' {
                return byte_idx;
            }
        }
        return value_tail.len();
    }

    // Handle JSON array/object values like `cookies_json: [{...}]` by consuming balanced brackets.
    if value_tail.starts_with('[') || value_tail.starts_with('{') {
        let mut depth: usize = 0;
        let mut in_string = false;
        let mut escaped = false;
        for (byte_idx, ch) in value_tail.char_indices() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    in_string = false;
                }
                continue;
            }
            match ch {
                '"' => in_string = true,
                '[' | '{' => depth = depth.saturating_add(1),
                ']' | '}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return byte_idx.saturating_add(ch.len_utf8());
                    }
                }
                _ => {}
            }
        }
        return value_tail.len();
    }

    let first_end = consume_unquoted_token(value_tail);

    // HTTP `Authorization` headers carry `<scheme> <credentials>` (e.g. `Bearer <jwt>`, `Basic <b64>`).
    if key_lower == "authorization" {
        let first_token = value_tail.get(..first_end).unwrap_or("");
        if is_auth_scheme(first_token) {
            let mut idx = first_end;
            let bytes = value_tail.as_bytes();
            let space_start = idx;
            while matches!(bytes.get(idx), Some(b' ' | b'\t')) {
                idx = idx.saturating_add(1);
            }
            if idx > space_start {
                let cred_tail = value_tail.get(idx..).unwrap_or("");
                let cred_len = consume_unquoted_token(cred_tail);
                if cred_len > 0 {
                    return idx.saturating_add(cred_len);
                }
            }
        }
    }

    first_end
}

fn consume_unquoted_token(input: &str) -> usize {
    let mut idx = 0usize;
    while idx < input.len() {
        let rest = input.get(idx..).unwrap_or("");
        if rest.starts_with(REDACTED_IMAGE) {
            idx = idx.saturating_add(REDACTED_IMAGE.len());
            continue;
        }
        if rest.starts_with(REDACTED) {
            idx = idx.saturating_add(REDACTED.len());
            continue;
        }
        let Some(ch) = rest.chars().next() else {
            break;
        };
        if matches!(
            ch,
            '"' | '\'' | ';' | ',' | '}' | ']' | '\r' | '\n' | ' ' | '\t'
        ) {
            break;
        }
        idx = idx.saturating_add(ch.len_utf8());
    }
    idx
}

fn is_auth_scheme(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "bearer" | "basic" | "token" | "digest" | "apikey" | "oauth" | "mac"
    )
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h_bytes = haystack.as_bytes();
    let n_bytes = needle_lower.as_bytes();
    if n_bytes.is_empty() || n_bytes.len() > h_bytes.len() {
        return None;
    }
    let last = h_bytes.len().saturating_sub(n_bytes.len());
    for start in 0..=last {
        if !haystack.is_char_boundary(start) {
            continue;
        }
        let mut matched = true;
        for (offset, &nb) in n_bytes.iter().enumerate() {
            let Some(&hb) = h_bytes.get(start.saturating_add(offset)) else {
                matched = false;
                break;
            };
            if hb.to_ascii_lowercase() != nb {
                matched = false;
                break;
            }
        }
        if matched {
            return Some(start);
        }
    }
    None
}
