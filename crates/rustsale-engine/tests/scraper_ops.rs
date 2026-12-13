//! End-to-end tests of the 12 scraper engine ops against the real `rustsale-engine` binary.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_rustsale-engine");

struct Engine {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Engine {
    fn start(data_dir: &Path) -> Self {
        let mut child = Command::new(BIN)
            .arg("--data-dir")
            .arg(data_dir)
            .args(["--secret-store", "file"])
            .env_remove("RUSTSALE_SUPABASE_URL")
            .env_remove("RUSTSALE_SUPABASE_ANON_KEY")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
        }
    }

    fn send(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(bytes).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn read_json(&mut self) -> Value {
        let mut line = String::new();
        let n = self.stdout.read_line(&mut line).unwrap();
        assert!(n > 0, "engine closed stdout unexpectedly");
        serde_json::from_str(line.trim_end()).unwrap()
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }
}

#[test]
fn binary_registers_all_twelve_scraper_ops_runs_sqlite_lifecycle_and_exits_0_on_eof() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = Engine::start(dir.path());

    // Wait for startup (`ping`) and confirm eager schema creation on a fresh data dir.
    engine.send(br#"{"id":0,"op":"ping"}"#);
    let pong = engine.read_json();
    assert_eq!(pong["id"], 0);
    assert_eq!(pong["ok"], "pong");
    assert!(dir.path().join("rustsale.db").is_file());
    assert!(dir
        .path()
        .join("administrative-catalog")
        .join("catalog.db")
        .is_file());

    // Every one of the 12 ops must be registered (invalid args -> -100, never -104).
    let invalid_requests = [
        (
            1,
            r#"{"id":1,"op":"googleMaps.runtimeStatus","args":{"bad":1}}"#,
        ),
        (2, r#"{"id":2,"op":"googleMaps.createJob","args":{}}"#),
        (3, r#"{"id":3,"op":"googleMaps.pauseJob","args":{}}"#),
        (4, r#"{"id":4,"op":"googleMaps.resumeJob","args":{}}"#),
        (5, r#"{"id":5,"op":"googleMaps.cancelJob","args":{}}"#),
        (
            6,
            r#"{"id":6,"op":"googleMapsMore.prepareRuntime","args":{"bad":1}}"#,
        ),
        (
            7,
            r#"{"id":7,"op":"googleMapsMore.retryFailedUnits","args":{}}"#,
        ),
        (
            8,
            r#"{"id":8,"op":"googleMapsMore.retryEmailEnrichment","args":{}}"#,
        ),
        (
            9,
            r#"{"id":9,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":0}}"#,
        ),
        (
            10,
            r#"{"id":10,"op":"googleMapsMore.geocodeBbox","args":{"query":""}}"#,
        ),
        (
            11,
            r#"{"id":11,"op":"googleMapsMore.planGrid","args":{"bbox":[11.0,10.0,106.0,107.0],"step_km":1.0}}"#,
        ),
        (
            12,
            r#"{"id":12,"op":"googleMaps.resultsPage","args":{"job_id":""}}"#,
        ),
    ];
    for (id, req) in invalid_requests {
        engine.send(req.as_bytes());
        let reply = engine.read_json();
        assert_eq!(reply["id"], id);
        assert_eq!(
            reply["err"]["code"], -100,
            "expected -100 for {req}, got {reply}"
        );
    }

    // runtimeStatus is registered on the real binary (returns either ok or a domain error string).
    engine.send(br#"{"id":20,"op":"googleMaps.runtimeStatus","args":{}}"#);
    let status_reply = engine.read_json();
    assert_eq!(status_reply["id"], 20);
    assert!(
        status_reply.get("ok").is_some() || status_reply["err"].is_string(),
        "unexpected runtimeStatus reply: {status_reply}"
    );

    // Create a queued job on temp SQLite, then cancel it and verify both reply and event arrive.
    engine.send(
        br#"{"id":21,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"bakery","location":"Ho Chi Minh City","headless":true}}"#,
    );
    let created = engine.read_json();
    assert_eq!(created["id"], 21);
    assert_eq!(created["ok"]["status"], "queued");
    let job_id = created["ok"]["id"].as_str().unwrap().to_string();

    engine.send(
        format!(r#"{{"id":22,"op":"googleMaps.cancelJob","args":{{"job_id":"{job_id}"}}}}"#)
            .as_bytes(),
    );
    let mut saw_cancel_reply = false;
    let mut saw_cancel_event = false;
    while !(saw_cancel_reply && saw_cancel_event) {
        let msg = engine.read_json();
        if msg.get("id").and_then(Value::as_i64) == Some(22) {
            assert_eq!(msg["ok"]["status"], "cancelled");
            saw_cancel_reply = true;
        } else if msg.get("event").and_then(Value::as_str) == Some("google-maps-scrape-job-event") {
            assert_eq!(msg["data"]["job_id"], job_id);
            assert_eq!(msg["data"]["status"], "cancelled");
            saw_cancel_event = true;
        }
    }

    // Missing geoname_id returns v3 not-found domain error.
    engine.send(br#"{"id":23,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":99999999}}"#);
    let missing = engine.read_json();
    assert_eq!(missing["id"], 23);
    assert!(
        missing["err"]
            .as_str()
            .is_some_and(|m| m.contains("administrative area not found: 99999999")),
        "unexpected resolveBounds reply: {missing}"
    );

    // planGrid computes v3 grid geometry cleanly on Fast lane.
    engine.send(
        br#"{"id":24,"op":"googleMapsMore.planGrid","args":{"bbox":[10.754,10.798,106.68,106.714],"step_km":1.0}}"#,
    );
    let grid = engine.read_json();
    assert_eq!(grid["id"], 24);
    assert!(grid["ok"]["estimated_cells"]
        .as_u64()
        .is_some_and(|n| n > 0));
    assert_eq!(grid["ok"]["exceeds_limit"], false);

    // resultsPage returns empty keyset page `{ items: [], total: 0, nextCursor: null }`.
    engine.send(
        format!(
            r#"{{"id":25,"op":"googleMaps.resultsPage","args":{{"job_id":"{job_id}","limit":50}}}}"#
        )
        .as_bytes(),
    );
    let page = engine.read_json();
    assert_eq!(page["id"], 25);
    assert_eq!(page["ok"]["items"], serde_json::json!([]));
    assert_eq!(page["ok"]["total"], 0);
    assert_eq!(page["ok"]["nextCursor"], Value::Null);

    // Closing stdin exits cleanly with code 0.
    engine.close_stdin();
    let exit = engine.child.wait().unwrap();
    assert_eq!(exit.code(), Some(0));
}
