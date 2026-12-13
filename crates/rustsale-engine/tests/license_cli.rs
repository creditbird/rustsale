//! Real-binary smoke tests for `license.*` ops and `--secret-store` CLI handling.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_rustsale-engine");

#[test]
fn unconfigured_binary_serves_license_ops_with_file_secret_store() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(BIN)
        .args(["--data-dir"])
        .arg(dir.path())
        .args(["--secret-store", "file"])
        .env_remove("RUSTSALE_SUPABASE_URL")
        .env_remove("RUSTSALE_SUPABASE_ANON_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let mut ask = |req: &str| -> Value {
        stdin.write_all(req.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim_end()).unwrap()
    };

    let status = ask(r#"{"id":1,"op":"license.status","args":{}}"#);
    assert_eq!(status["id"], 1);
    assert_eq!(status["ok"]["configured"], false);
    assert_eq!(status["ok"]["verified"], false);
    assert_eq!(status["ok"]["verification"]["reason"], "unconfigured");
    assert!(status["ok"]["hardware"]["hardware_id"]
        .as_str()
        .unwrap()
        .starts_with("HWID-"));

    let plans = ask(r#"{"id":2,"op":"license.plans","args":{}}"#);
    assert_eq!(plans["ok"]["fallback"], true);
    assert_eq!(plans["ok"]["plans"].as_array().unwrap().len(), 2);

    let stop = ask(r#"{"id":3,"op":"license.stopPaymentPolling","args":{"cancel_order":true}}"#);
    assert_eq!(stop["ok"]["stopped"], true);

    let signin =
        ask(r#"{"id":4,"op":"license.signIn","args":{"email":"a@b.c","password":"secret"}}"#);
    assert_eq!(signin["err"]["code"], -230);
    assert_eq!(signin["err"]["message"], "LICENSE_UNCONFIGURED");

    drop(stdin);
    assert_eq!(child.wait().unwrap().code(), Some(0));
}

#[test]
fn invalid_secret_store_flag_exits_64() {
    let dir = tempfile::tempdir().unwrap();
    let status = Command::new(BIN)
        .args(["--data-dir"])
        .arg(dir.path())
        .args(["--secret-store", "invalid_backend"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(64));
}
