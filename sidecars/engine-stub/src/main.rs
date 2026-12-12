//! Stub engine (RS-V4 #182). NDJSON over stdio, framing of docs/v4/WORKER_PROTOCOL.md:
//! `{"id":<raw>,"op":"ping"}` -> `{"id":<raw>,"ok":"pong"}`; `util.hardwareId` and every other op ->
//! `{"id":<raw>,"code":-104,"err":"unsupported op"}`. EOF on stdin -> exit 0.
//! Options: `--data-dir <path>` (else `RUSTSALE_DATA_DIR`, else cwd), `--stub-crash-after <n>` (test hook: exit 3
//! after n replies), `--stub-mute` (test hook: read but never answer).
use std::io::{BufRead, Write};

/// The raw JSON text of the `"id"` member (number, string or null), copied back unchanged. Std-only scan; the
/// stub only needs ids the supervisor and tests send.
fn raw_id(line: &str) -> String {
    let Some(at) = line.find("\"id\"") else { return "null".into() };
    let rest = line[at + 4..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else { return "null".into() };
    let rest = rest.trim_start();
    let end = if let Some(body) = rest.strip_prefix('"') {
        let mut esc = false;
        let mut n = 1;
        for c in body.chars() {
            n += c.len_utf8();
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                break;
            }
        }
        n
    } else {
        rest.find([',', '}']).unwrap_or(rest.len())
    };
    rest[..end].trim_end().to_string()
}

fn op(line: &str) -> Option<&str> {
    let at = line.find("\"op\"")?;
    let rest = line[at + 4..].trim_start().strip_prefix(':')?.trim_start().strip_prefix('"')?;
    Some(&rest[..rest.find('"')?])
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut data_dir = std::env::var("RUSTSALE_DATA_DIR").ok();
    let mut crash_after: Option<u64> = None;
    let mut mute = false;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--data-dir" => data_dir = args.next(),
            "--stub-crash-after" => crash_after = args.next().and_then(|v| v.parse().ok()),
            "--stub-mute" => mute = true,
            _ => {}
        }
    }
    let _ = data_dir; // the real engine opens its state here; the stub keeps none
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    let mut replies: u64 = 0;
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() || mute {
            continue;
        }
        let id = raw_id(&line);
        let reply = match op(&line) {
            Some("ping") => format!("{{\"id\":{id},\"ok\":\"pong\"}}"),
            _ => format!("{{\"id\":{id},\"code\":-104,\"err\":\"unsupported op\"}}"),
        };
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
        replies += 1;
        if crash_after.is_some_and(|n| replies >= n) {
            std::process::exit(3);
        }
    }
}
