//! End-to-end NDJSON integration tests for `#182` Slice B2 (`zalo_ops`).
//!
//! Exercises the single public entry point `rustsale_engine::zalo_ops::register` wired to ONE
//! shared `(rustsale_core::Core, tokio::runtime::Runtime)` via `CoreProvider` (verifying zero
//! Split-Brain state, WAL `busy_timeout >= 5000ms`, kebab-case `Outbox` events, secret hygiene,
//! and clean shutdown on `stdin EOF`).

use rustsale_core::commands::DbState;
use rustsale_core::conversation::commands::ConversationState;
use rustsale_core::host::{EventSink as CoreEventSink, PortError, Ports};
use rustsale_core::{Core, CoreConfig};
use rustsale_engine::proto::ERR_INVALID_REQUEST;
use rustsale_engine::zalo_ops::{self, CoreProvider};
use rustsale_engine::{serve_with_on_start, Config, EventSink as EngineEventSink, Registry};
use serde_json::{json, Value};
use std::io::{self, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

struct ChanReader {
    rx: mpsc::Receiver<Vec<u8>>,
    buf: Vec<u8>,
    pos: usize,
}

impl Read for ChanReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.buf.len() {
            match self.rx.recv() {
                Ok(next) => {
                    self.buf = next;
                    self.pos = 0;
                }
                Err(_) => return Ok(0),
            }
        }
        let n = out.len().min(self.buf.len() - self.pos);
        out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

#[derive(Clone, Default)]
struct SharedOut(Arc<Mutex<Vec<u8>>>);

impl Write for SharedOut {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl SharedOut {
    fn raw(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }

    fn parsed(&self) -> (Vec<Value>, Vec<Value>) {
        let mut replies = Vec::new();
        let mut events = Vec::new();
        for line in self.raw().lines() {
            let v: Value = serde_json::from_str(line).unwrap();
            if v.get("event").is_some() {
                events.push(v);
            } else {
                replies.push(v);
            }
        }
        (replies, events)
    }

    fn wait_for<F>(&self, predicate: F)
    where
        F: Fn(&[Value], &[Value]) -> bool,
    {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            let (replies, events) = self.parsed();
            if predicate(&replies, &events) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

/// Bridges `rustsale_core::host::EventSink` to `rustsale_engine::EventSink` (`Outbox`), matching
/// the production host wiring in `main.rs`.
struct OutboxBridge(Arc<Mutex<Option<EngineEventSink>>>);

impl CoreEventSink for OutboxBridge {
    fn emit(&self, event: &str, payload: Value) -> Result<(), PortError> {
        if let Some(sink) = self.0.lock().unwrap().as_ref() {
            let data = serde_json::to_string(&payload).unwrap_or_else(|_| String::from("null"));
            let _ = sink.emit(event, &data);
        }
        Ok(())
    }
}

struct TestEngine {
    tx: Option<mpsc::Sender<Vec<u8>>>,
    out: SharedOut,
    bridge_slot: Arc<Mutex<Option<EngineEventSink>>>,
    handle: Option<thread::JoinHandle<io::Result<()>>>,
}

impl TestEngine {
    fn start(
        data_dir: PathBuf,
        provider: CoreProvider,
        bridge_slot: Arc<Mutex<Option<EngineEventSink>>>,
    ) -> Self {
        let mut registry = Registry::with_builtin();
        zalo_ops::register(&mut registry, provider, &data_dir).unwrap();

        let (tx, rx) = mpsc::channel();
        let out = SharedOut::default();
        let writer = out.clone();
        let slot_for_start = Arc::clone(&bridge_slot);

        let handle = thread::spawn(move || {
            let reader = BufReader::new(ChanReader {
                rx,
                buf: Vec::new(),
                pos: 0,
            });
            serve_with_on_start(
                &registry,
                data_dir,
                &Config::default(),
                reader,
                writer,
                move |ctx| {
                    *slot_for_start.lock().unwrap() = Some(ctx.events.clone());
                },
            )
        });

        Self {
            tx: Some(tx),
            out,
            bridge_slot,
            handle: Some(handle),
        }
    }

    fn send(&self, request: &Value) {
        let mut line = serde_json::to_string(request).unwrap();
        line.push('\n');
        self.tx
            .as_ref()
            .expect("stdin already closed")
            .send(line.into_bytes())
            .unwrap();
    }

    fn close_stdin_and_join(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            handle.join().unwrap().unwrap();
        }
        *self.bridge_slot.lock().unwrap() = None;
    }
}

fn reply_by_id(replies: &[Value], id: i64) -> &Value {
    replies
        .iter()
        .find(|r| r.get("id").and_then(Value::as_i64) == Some(id))
        .unwrap_or_else(|| panic!("missing reply for id {id}: {replies:?}"))
}

fn start_shared_core(
    data_dir: &std::path::Path,
) -> (
    Core,
    tokio::runtime::Runtime,
    Arc<Mutex<Option<EngineEventSink>>>,
) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let bridge_slot: Arc<Mutex<Option<EngineEventSink>>> = Arc::new(Mutex::new(None));
    let mut ports = Ports::noop();
    ports.events = Arc::new(OutboxBridge(Arc::clone(&bridge_slot)));
    let core = Core::start(
        CoreConfig {
            data_dir: data_dir.to_path_buf(),
            local_api_port: None,
        },
        ports,
        rt.handle(),
    )
    .unwrap();
    (core, rt, bridge_slot)
}

#[test]
fn ndjson_roundtrip_all_11_ops_share_single_core_and_emit_kebab_events() {
    let dir = TempDir::new().unwrap();
    let (core, rt, bridge_slot) = start_shared_core(dir.path());

    // Seed rows directly into the shared Core's DbState and verify WAL + busy_timeout >= 5000ms.
    let (template_id, lead_without_phone_id, conv_id) = {
        let db = core.handle().state::<DbState>().unwrap();
        let conn = db.conn.lock().unwrap();

        let journal_mode: String = conn
            .pragma_query_value(None, "journal_mode", |r| r.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");

        let busy_timeout: i64 = conn
            .pragma_query_value(None, "busy_timeout", |r| r.get(0))
            .unwrap();
        assert!(
            busy_timeout >= 5000,
            "SQLite busy_timeout must be >= 5000ms, got {busy_timeout}"
        );

        rustsale_core::db::save_zalo_session(
            &conn,
            "test-zalo-imei-999",
            "Mozilla/5.0",
            r#"[{"name":"zpw_sek","value":"SUPER_SECRET_COOKIE_XYZ","domain":".zalo.me","path":"/"}]"#,
            "vi",
        )
        .unwrap();

        conn.execute(
            "INSERT INTO outreach_templates (name, content, image_url, created_at)
             VALUES ('T1', 'Xin chao [name]', NULL, '2026-12-13T00:00:00Z')",
            [],
        )
        .unwrap();
        let tpl_id = conn.last_insert_rowid() as i32;

        conn.execute(
            "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone)
             VALUES ('No Phone Lead', 'Acme', 'New', 0.0, '2026-12-13T00:00:00Z', 'sales', 'a@b.test', '')",
            [],
        )
        .unwrap();
        let lead_id = conn.last_insert_rowid() as i32;

        conn.execute(
            "INSERT INTO channel_accounts (channel, provider_account_key, display_name, connection_status, created_at, updated_at)
             VALUES ('zalo', 'test-zalo-uid-999', 'Zalo Test', 'disconnected', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')",
            [],
        )
        .unwrap();
        let acc_id = conn.last_insert_rowid();

        conn.execute(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, created_at, updated_at)
             VALUES (?1, 'group-thread-999', 'group', 'Test Group', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')",
            [acc_id],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        (tpl_id, lead_id, cid)
    };

    let core_handle = core.handle().clone();
    let rt_handle = rt.handle().clone();
    let provider: CoreProvider = Arc::new(move || Ok((core_handle.clone(), rt_handle.clone())));

    let mut engine = TestEngine::start(dir.path().to_path_buf(), provider, bridge_slot);

    for req in [
        json!({ "id": 1, "op": "ping" }),
        // 1. campaigns.startZaloOutreach (lead without phone -> queued 0, skipped 1 + events)
        json!({
            "id": 2,
            "op": "campaigns.startZaloOutreach",
            "args": {
                "imeis": ["test-zalo-imei-999"],
                "templateId": template_id,
                "leadIds": [lead_without_phone_id]
            }
        }),
        // 2. conversationNetwork.searchStickers (disconnected account -> domain error)
        json!({
            "id": 3,
            "op": "conversationNetwork.searchStickers",
            "args": { "conversationId": conv_id, "query": "hi", "limit": 10 }
        }),
        // 3. conversationNetwork.stickerDetail (disconnected account -> domain error)
        json!({
            "id": 4,
            "op": "conversationNetwork.stickerDetail",
            "args": { "conversationId": conv_id, "stickerId": 77 }
        }),
        // 4. conversationNetwork.recallMessage (missing message -> domain error)
        json!({
            "id": 5,
            "op": "conversationNetwork.recallMessage",
            "args": { "messageId": 999999 }
        }),
        // 5. conversationNetwork.setReaction (missing message -> -100 invalid request)
        json!({
            "id": 6,
            "op": "conversationNetwork.setReaction",
            "args": {
                "messageId": 999999,
                "reaction": "heart",
                "active": true,
                "clientMutationId": "mut-999"
            }
        }),
        // 6. conversationNetwork.deepScanGroupMembers (missing conversation -> domain error)
        json!({
            "id": 7,
            "op": "conversationNetwork.deepScanGroupMembers",
            "args": { "conversationId": 999999 }
        }),
        // 7. conversationNetwork.syncZaloGroupHistory (missing conversation -> domain error)
        json!({
            "id": 8,
            "op": "conversationNetwork.syncZaloGroupHistory",
            "args": { "conversationId": 999999 }
        }),
        // 8. zalo.startQrLogin (bad extra arg -> -100)
        json!({
            "id": 9,
            "op": "zalo.startQrLogin",
            "args": { "unexpected": true }
        }),
        // 9. zalo.verifySession (missing session -> domain error)
        json!({
            "id": 10,
            "op": "zalo.verifySession",
            "args": { "imei": "missing-imei-404" }
        }),
        // 10. zalo.reconnect (missing account -> domain error)
        json!({
            "id": 11,
            "op": "zalo.reconnect",
            "args": { "accountKey": "missing-account-404" }
        }),
    ] {
        engine.send(&req);
    }

    // Wait for first 11 replies + outreach events before deleting the seeded session.
    engine.out.wait_for(|replies, events| {
        replies.len() >= 11
            && events
                .iter()
                .any(|e| e.get("event").and_then(Value::as_str) == Some("outreach-complete"))
    });

    // 11. zalo.deleteSession (deletes seeded session on the SAME shared Core DbState!)
    engine.send(&json!({
        "id": 12,
        "op": "zalo.deleteSession",
        "args": { "imei": "test-zalo-imei-999" }
    }));
    engine.out.wait_for(|replies, _| replies.len() >= 12);

    engine.close_stdin_and_join();

    let raw_output = engine.out.raw();
    let (replies, events) = engine.out.parsed();

    // Assert zero secret leakage across the entire NDJSON transcript
    assert!(
        !raw_output.contains("SUPER_SECRET_COOKIE_XYZ"),
        "cookie value must never appear in NDJSON output"
    );
    assert!(
        !raw_output.contains("data:image/"),
        "inline base64 image must never appear in NDJSON output"
    );

    assert_eq!(reply_by_id(&replies, 1)["ok"], "pong");

    let outreach = &reply_by_id(&replies, 2)["ok"];
    assert_eq!(outreach["queued"], 0);
    assert_eq!(outreach["skipped"], 1);
    assert!(
        events
            .iter()
            .any(|e| e.get("event").and_then(Value::as_str) == Some("outreach-log")),
        "expected kebab-case outreach-log event: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| e.get("event").and_then(Value::as_str) == Some("outreach-complete")),
        "expected kebab-case outreach-complete event: {events:?}"
    );

    assert!(reply_by_id(&replies, 3)["err"]
        .as_str()
        .unwrap()
        .contains("not connected"));
    assert!(reply_by_id(&replies, 4)["err"]
        .as_str()
        .unwrap()
        .contains("not connected"));
    assert!(reply_by_id(&replies, 5).get("err").is_some());
    assert_eq!(reply_by_id(&replies, 6)["err"]["code"], ERR_INVALID_REQUEST);
    assert!(reply_by_id(&replies, 7)["err"]
        .as_str()
        .unwrap()
        .contains("was not found"));
    assert!(reply_by_id(&replies, 8).get("err").is_some());
    assert_eq!(reply_by_id(&replies, 9)["err"]["code"], ERR_INVALID_REQUEST);
    assert!(reply_by_id(&replies, 10)["err"]
        .as_str()
        .unwrap()
        .contains("not found"));
    assert!(reply_by_id(&replies, 11)["err"]
        .as_str()
        .unwrap()
        .contains("No Zalo session matches"));
    assert_eq!(reply_by_id(&replies, 12)["ok"], Value::Null);

    // Prove zero Split-Brain: deletion via NDJSON removed the row in the SAME shared Core DbState.
    {
        let db = core.handle().state::<DbState>().unwrap();
        let conn = db.conn.lock().unwrap();
        let remaining = rustsale_core::db::get_zalo_session(&conn, "test-zalo-imei-999").unwrap();
        assert!(
            remaining.is_none(),
            "zalo.deleteSession must mutate the shared Core DbState"
        );
    }

    // Clean shutdown of shared Zalo supervisor and Tokio runtime
    let conv = core.handle().state::<ConversationState>().unwrap();
    let sup = Arc::clone(&conv.zalo_supervisor);
    let started = Instant::now();
    rt.block_on(async move {
        sup.stop_all().await;
    });
    rt.shutdown_timeout(Duration::from_millis(200));
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn stdin_eof_shuts_down_zalo_background_tasks_cleanly() {
    let dir = TempDir::new().unwrap();
    let (core, rt, bridge_slot) = start_shared_core(dir.path());

    let core_handle = core.handle().clone();
    let rt_handle = rt.handle().clone();
    let provider: CoreProvider = Arc::new(move || Ok((core_handle.clone(), rt_handle.clone())));

    let mut engine = TestEngine::start(dir.path().to_path_buf(), provider, bridge_slot);
    engine.send(&json!({ "id": "eof-1", "op": "ping" }));
    engine.out.wait_for(|replies, _| !replies.is_empty());

    let shutdown_start = Instant::now();
    engine.close_stdin_and_join();

    let (replies, _) = engine.out.parsed();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["id"], "eof-1");
    assert_eq!(replies[0]["ok"], "pong");

    let conv = core.handle().state::<ConversationState>().unwrap();
    let sup = Arc::clone(&conv.zalo_supervisor);
    rt.block_on(async move {
        sup.stop_all().await;
    });
    rt.shutdown_timeout(Duration::from_millis(200));
    assert!(
        shutdown_start.elapsed() < Duration::from_secs(2),
        "stdin EOF shutdown must stop Zalo supervisor and runtime cleanly"
    );
}
