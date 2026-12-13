//! Stub engine (RS-V4 #182). NDJSON over stdio, framing of docs/v4/WORKER_PROTOCOL.md:
//! `{"id":<raw>,"op":"ping"}` -> `{"id":<raw>,"ok":"pong"}`; `util.hardwareId` and every other op ->
//! `{"id":<raw>,"code":-104,"err":"unsupported op"}`. EOF on stdin -> exit 0 immediately (even while a slow op runs).
//!
//! Options:
//! - `--data-dir <path>` (else `RUSTSALE_DATA_DIR`, else cwd)
//! - `--stub-crash-after <n>` (test hook: exit 3 after n replies)
//! - `--stub-mute` (test hook: read but never answer)
//! - `--stub-startup-delay <ms>` (test hook: sleep before reading stdin)
//! - `--stub-slow <ms>` (test hook: answer non-ping ops on a worker thread after `<ms>` while `ping` stays instant)
//! - `--stub-exit <code>` (test hook: exit immediately with `<code>`, e.g. 75 for `engine.lock` contention)
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The raw JSON text of the `"id"` member (number, string or null), copied back unchanged. Std-only scan; the
/// stub only needs ids the supervisor and tests send.
fn raw_id(line: &str) -> String {
    let Some(at) = line.find("\"id\"") else {
        return "null".into();
    };
    let rest = line[at + 4..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return "null".into();
    };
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
    let rest = line[at + 4..]
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?;
    Some(&rest[..rest.find('"')?])
}

fn write_line(
    out: &Arc<Mutex<std::io::Stdout>>,
    reply: &str,
    replies: &Arc<AtomicU64>,
    crash_after: Option<u64>,
) -> bool {
    let ok = match out.lock() {
        Ok(mut guard) => writeln!(guard, "{reply}")
            .and_then(|()| guard.flush())
            .is_ok(),
        Err(_) => false,
    };
    if !ok {
        return false;
    }
    let count = replies.fetch_add(1, Ordering::Relaxed) + 1;
    if crash_after.is_some_and(|n| count >= n) {
        std::process::exit(3);
    }
    true
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut data_dir = std::env::var("RUSTSALE_DATA_DIR").ok();
    let mut crash_after: Option<u64> = None;
    let mut mute = false;
    let mut startup_delay_ms: u64 = 0;
    let mut slow_ms: u64 = 0;
    let mut exit_code: Option<i32> = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--data-dir" => data_dir = args.next(),
            "--stub-crash-after" => crash_after = args.next().and_then(|v| v.parse().ok()),
            "--stub-mute" => mute = true,
            "--stub-startup-delay" => {
                startup_delay_ms = args.next().and_then(|v| v.parse().ok()).unwrap_or(0)
            }
            "--stub-slow" => slow_ms = args.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "--stub-exit" => exit_code = args.next().and_then(|v| v.parse().ok()),
            _ => {}
        }
    }
    let _ = data_dir; // the real engine opens its state here; the stub keeps none
    if let Some(code) = exit_code {
        std::process::exit(code);
    }
    if startup_delay_ms > 0 {
        std::thread::sleep(Duration::from_millis(startup_delay_ms));
    }
    let stdin = std::io::stdin();
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let replies = Arc::new(AtomicU64::new(0));
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() || mute {
            continue;
        }
        let id = raw_id(&line);
        let is_ping = op(&line) == Some("ping");
        if is_ping {
            let reply = format!("{{\"id\":{id},\"ok\":\"pong\"}}");
            if !write_line(&out, &reply, &replies, crash_after) {
                break;
            }
            continue;
        }
        let reply = format!("{{\"id\":{id},\"code\":-104,\"err\":\"unsupported op\"}}");
        if slow_ms > 0 {
            let out_c = Arc::clone(&out);
            let replies_c = Arc::clone(&replies);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(slow_ms));
                let _ = write_line(&out_c, &reply, &replies_c, crash_after);
            });
        } else if !write_line(&out, &reply, &replies, crash_after) {
            break;
        }
    }
    // EOF on stdin: exit 0 immediately without waiting on background slow-op threads (no orphans).
    std::process::exit(0);
}
