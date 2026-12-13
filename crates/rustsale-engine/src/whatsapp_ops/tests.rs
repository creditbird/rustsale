use super::args::MAX_QR_BYTES;
use super::{register, CoreProvider, WhatsappEngineError, WhatsappHandle};
use crate::dispatch::{EventSink, Group, Lane, RegisterError, Registry};
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use crate::transport::{serve_with_on_start, Config};
use rustsale_core::conversation::commands::{self as conversation, ConversationState};
use rustsale_core::conversation::whatsapp::campaign::CreateCampaignRequest;
use rustsale_core::conversation::whatsapp::login::{
    EVENT_WHATSAPP_LOGIN_ERROR, EVENT_WHATSAPP_LOGIN_SUCCESS, EVENT_WHATSAPP_QR_CODE,
};
use rustsale_core::host::{AppHandle, PortError, Ports};
use rustsale_core::{Core, CoreConfig};
use serde_json::Value;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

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
struct SharedOutput(Arc<Mutex<Vec<u8>>>);

impl Write for SharedOutput {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl SharedOutput {
    fn lines(&self) -> Vec<String> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn wait_for_reply(&self, id: i64, timeout: Duration) -> Value {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            for line in self.lines() {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    if val.get("id").and_then(Value::as_i64) == Some(id) {
                        return val;
                    }
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "timed out waiting for reply id={id}; output:\n{}",
            self.lines().join("\n")
        );
    }

    fn wait_for_event(&self, event_name: &str, timeout: Duration) -> Value {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            for line in self.lines() {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    if val.get("event").and_then(Value::as_str) == Some(event_name) {
                        return val;
                    }
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "timed out waiting for event {event_name}; output:\n{}",
            self.lines().join("\n")
        );
    }
}

struct OutboxEventBridge {
    sink: Arc<Mutex<Option<EventSink>>>,
}

impl rustsale_core::host::ports::EventSink for OutboxEventBridge {
    fn emit(&self, event: &str, payload: Value) -> Result<(), PortError> {
        let sink = self.sink.lock().unwrap().clone();
        if let Some(sink) = sink {
            if let Ok(json) = serde_json::to_string(&payload) {
                let _ = sink.emit(event, &json);
            }
        }
        Ok(())
    }
}

struct TestCoreHarness {
    tx: Option<mpsc::Sender<Vec<u8>>>,
    out: SharedOutput,
    thread: Option<thread::JoinHandle<io::Result<()>>>,
    wa: WhatsappHandle,
    core: Option<Core>,
    runtime: Option<tokio::runtime::Runtime>,
    dir: tempfile::TempDir,
}

impl TestCoreHarness {
    fn start() -> Self {
        rustsale_core::install_rustls_crypto_provider();
        let dir = tempfile::tempdir().unwrap();
        let data_dir: PathBuf = dir.path().to_path_buf();

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("wa-test-core")
            .enable_all()
            .build()
            .unwrap();

        let sink_slot: Arc<Mutex<Option<EventSink>>> = Arc::new(Mutex::new(None));
        let mut ports = Ports::noop();
        ports.events = Arc::new(OutboxEventBridge {
            sink: Arc::clone(&sink_slot),
        });

        let core = Core::start(
            CoreConfig {
                data_dir: data_dir.clone(),
                local_api_port: None,
            },
            ports,
            runtime.handle(),
        )
        .unwrap();

        let core_handle = core.handle().clone();
        let rt_handle = runtime.handle().clone();
        let provider: CoreProvider = Arc::new(move || Ok((core_handle.clone(), rt_handle.clone())));

        let mut registry = Registry::with_builtin();
        let wa = register(&mut registry, provider, &data_dir).unwrap();

        let (tx, rx) = mpsc::channel();
        let out = SharedOutput::default();
        let writer = out.clone();
        let start_sink = Arc::clone(&sink_slot);
        let thread = thread::spawn(move || {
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
                    *start_sink.lock().unwrap() = Some(ctx.events.clone());
                },
            )
        });

        // Wait until `serve_with_on_start` has attached the live `EventSink`.
        tx.send(b"{\"id\":0,\"op\":\"ping\"}\n".to_vec()).unwrap();
        let pong = out.wait_for_reply(0, Duration::from_secs(5));
        assert_eq!(pong["ok"], "pong");

        Self {
            tx: Some(tx),
            out,
            thread: Some(thread),
            wa,
            core: Some(core),
            runtime: Some(runtime),
            dir,
        }
    }

    fn handle(&self) -> &AppHandle {
        self.core.as_ref().unwrap().handle()
    }

    fn runtime_handle(&self) -> tokio::runtime::Handle {
        self.runtime.as_ref().unwrap().handle().clone()
    }

    fn db_path(&self) -> String {
        self.dir
            .path()
            .join("rustsale.db")
            .to_string_lossy()
            .to_string()
    }

    fn send(&self, line: &str) {
        self.tx
            .as_ref()
            .unwrap()
            .send(format!("{line}\n").into_bytes())
            .unwrap();
    }

    fn close_stdin_and_shutdown(mut self) -> io::Result<()> {
        self.tx.take();
        let result = self.thread.take().unwrap().join().unwrap();
        self.wa.shutdown();
        self.core.take();
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_timeout(Duration::from_millis(500));
        }
        result
    }
}

impl Drop for TestCoreHarness {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(thread) = self.thread.take() {
            self.wa.shutdown();
            let _ = thread.join();
        }
        self.core.take();
        if let Some(rt) = self.runtime.take() {
            rt.shutdown_timeout(Duration::from_millis(500));
        }
    }
}

fn failing_provider() -> CoreProvider {
    Arc::new(|| Err("shared core unavailable".to_string()))
}

#[test]
fn registers_all_five_whatsapp_ops_with_expected_groups_and_lanes() {
    let mut registry = Registry::with_builtin();
    let dir = tempfile::tempdir().unwrap();
    let handle = register(&mut registry, failing_provider(), dir.path()).unwrap();

    let expected = [
        ("campaigns.startWhatsappCampaign", Group::Effect, Lane::Slow),
        (
            "conversationNetwork.startWhatsappQr",
            Group::Effect,
            Lane::Slow,
        ),
        (
            "conversationNetwork.cancelWhatsappQr",
            Group::Effect,
            Lane::Fast,
        ),
        (
            "conversationNetwork.whatsappQrImage",
            Group::Read,
            Lane::Fast,
        ),
        (
            "conversationNetwork.disconnectWhatsappAccount",
            Group::Effect,
            Lane::Slow,
        ),
    ];

    for (name, group, lane) in expected {
        let entry = registry
            .get(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(entry.group, group, "wrong group for {name}");
        assert_eq!(entry.lane, lane, "wrong lane for {name}");
    }
    // 1 built-in (`engine.info`) + 5 WhatsApp ops = 6 ops total.
    assert_eq!(registry.names().len(), 6);

    // Duplicate registration fails cleanly.
    let dup = register(&mut registry, failing_provider(), dir.path());
    assert!(matches!(
        dup,
        Err(WhatsappEngineError::Register(RegisterError::Duplicate))
    ));

    // Empty data_dir fails cleanly.
    let mut empty_reg = Registry::with_builtin();
    let empty_err = register(&mut empty_reg, failing_provider(), Path::new(""));
    assert!(matches!(
        empty_err,
        Err(WhatsappEngineError::InvalidDataDir)
    ));

    handle.shutdown();
}

#[test]
fn invalid_args_return_minus_100_for_all_five_ops() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = Registry::with_builtin();
    let wa = register(&mut registry, failing_provider(), dir.path()).unwrap();
    let (tx, rx) = mpsc::channel();
    let out = SharedOutput::default();
    let writer = out.clone();
    let data_dir = dir.path().to_path_buf();
    let thread = thread::spawn(move || {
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
            |_| {},
        )
    });

    let huge_attempt = format!(
        r#"{{"id":10,"op":"conversationNetwork.startWhatsappQr","args":{{"attempt_id":"{}"}}}}"#,
        "a".repeat(129)
    );
    let huge_qr = format!(
        r#"{{"id":16,"op":"conversationNetwork.whatsappQrImage","args":{{"qr_raw":"{}"}}}}"#,
        "x".repeat(MAX_QR_BYTES + 1)
    );
    let cases = [
        (
            1,
            r#"{"id":1,"op":"campaigns.startWhatsappCampaign","args":{}}"#,
        ),
        (
            2,
            r#"{"id":2,"op":"campaigns.startWhatsappCampaign","args":{"campaign_id":0}}"#,
        ),
        (
            3,
            r#"{"id":3,"op":"campaigns.startWhatsappCampaign","args":{"campaignId":-7}}"#,
        ),
        (
            4,
            r#"{"id":4,"op":"campaigns.startWhatsappCampaign","args":{"campaign_id":1,"extra":true}}"#,
        ),
        (
            5,
            r#"{"id":5,"op":"conversationNetwork.startWhatsappQr","args":{}}"#,
        ),
        (
            6,
            r#"{"id":6,"op":"conversationNetwork.startWhatsappQr","args":{"attempt_id":"   "}}"#,
        ),
        (
            7,
            r#"{"id":7,"op":"conversationNetwork.startWhatsappQr","args":{"attempt_id":"../escape"}}"#,
        ),
        (
            8,
            r#"{"id":8,"op":"conversationNetwork.startWhatsappQr","args":{"attempt_id":"a/b"}}"#,
        ),
        (
            9,
            r#"{"id":9,"op":"conversationNetwork.startWhatsappQr","args":{"attempt_id":"bad\nline"}}"#,
        ),
        (10, huge_attempt.as_str()),
        (
            11,
            r#"{"id":11,"op":"conversationNetwork.cancelWhatsappQr","args":{}}"#,
        ),
        (
            12,
            r#"{"id":12,"op":"conversationNetwork.cancelWhatsappQr","args":{"attemptId":"..\\win"}}"#,
        ),
        (
            13,
            r#"{"id":13,"op":"conversationNetwork.whatsappQrImage","args":{}}"#,
        ),
        (
            14,
            r#"{"id":14,"op":"conversationNetwork.whatsappQrImage","args":{"qr_raw":""}}"#,
        ),
        (
            15,
            r#"{"id":15,"op":"conversationNetwork.whatsappQrImage","args":{"qrRaw":"   \t\n"}}"#,
        ),
        (16, huge_qr.as_str()),
        (
            17,
            r#"{"id":17,"op":"conversationNetwork.whatsappQrImage","args":{"qr_raw":"ok","extra":1}}"#,
        ),
        (
            18,
            r#"{"id":18,"op":"conversationNetwork.disconnectWhatsappAccount","args":{}}"#,
        ),
        (
            19,
            r#"{"id":19,"op":"conversationNetwork.disconnectWhatsappAccount","args":{"channel_account_id":0}}"#,
        ),
        (
            20,
            r#"{"id":20,"op":"conversationNetwork.disconnectWhatsappAccount","args":{"channelAccountId":-5}}"#,
        ),
    ];

    for (_, line) in cases {
        tx.send(format!("{line}\n").into_bytes()).unwrap();
    }
    for (id, line) in cases {
        let reply = out.wait_for_reply(id, Duration::from_secs(5));
        assert_eq!(
            reply
                .get("err")
                .and_then(|e| e.get("code"))
                .and_then(Value::as_i64),
            Some(ERR_INVALID_REQUEST),
            "expected -100 for case {id} ({line}), got {reply}"
        );
    }

    drop(tx);
    assert!(thread.join().unwrap().is_ok());
    wa.shutdown();
}

#[test]
fn whatsapp_qr_image_returns_raw_qr_string_never_base64_png_and_enforces_cap() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let provider: CoreProvider = Arc::new(move || {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        Err("should not touch core for pure QR validation".to_string())
    });

    let dir = tempfile::tempdir().unwrap();
    let mut registry = Registry::with_builtin();
    let wa = register(&mut registry, provider, dir.path()).unwrap();
    let (tx, rx) = mpsc::channel();
    let out = SharedOutput::default();
    let writer = out.clone();
    let data_dir = dir.path().to_path_buf();
    let thread = thread::spawn(move || {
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
            |_| {},
        )
    });

    let sample = "2@AbCdEfGhIjKlMnOpQrStUvWxYz+/=,1234567890";
    tx.send(
        format!(
            r#"{{"id":1,"op":"conversationNetwork.whatsappQrImage","args":{{"qr_raw":"{sample}"}}}}"#
        )
        .into_bytes(),
    )
    .unwrap();
    tx.send(b"\n".to_vec()).unwrap();
    let r1 = out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(r1["ok"]["qr_code"], sample);
    assert_eq!(r1["ok"]["format"], "raw");
    assert!(
        !r1.to_string().contains("data:image/png;base64,"),
        "NDJSON reply must never contain a base64 PNG data URL"
    );

    // Exact maximum QR payload (2331 bytes) succeeds via camelCase `qrRaw`.
    let max_qr = "q".repeat(MAX_QR_BYTES);
    tx.send(
        format!(
            r#"{{"id":2,"op":"conversationNetwork.whatsappQrImage","args":{{"qrRaw":"{max_qr}"}}}}"#
        )
        .into_bytes(),
    )
    .unwrap();
    tx.send(b"\n".to_vec()).unwrap();
    let r2 = out.wait_for_reply(2, Duration::from_secs(5));
    assert_eq!(r2["ok"]["qr_code"], max_qr);
    assert_eq!(r2["ok"]["format"], "raw");

    // Stateful ops return -109 when CoreProvider fails, without panicking.
    tx.send(
        b"{\"id\":3,\"op\":\"campaigns.startWhatsappCampaign\",\"args\":{\"campaign_id\":9}}\n"
            .to_vec(),
    )
    .unwrap();
    let r3 = out.wait_for_reply(3, Duration::from_secs(5));
    assert_eq!(r3["err"]["code"], ERR_INTERNAL);

    // CoreProvider was called once (only for startWhatsappCampaign, never for whatsappQrImage).
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    drop(tx);
    assert!(thread.join().unwrap().is_ok());
    wa.shutdown();
    // Shutdown must not call CoreProvider again when no core handle was cached.
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn shared_core_qr_events_cancel_campaign_start_and_disconnect_work_without_split_brain() {
    let h = TestCoreHarness::start();
    let state = h.handle().state::<ConversationState>().unwrap();

    // 1. Start a mock QR attempt on the shared ConversationState and emit a raw QR event.
    let attempt_qr = "attempt-qr-1";
    h.runtime_handle()
        .block_on(state.whatsapp_login_manager.start_mock_login(attempt_qr))
        .unwrap();
    assert!(state.whatsapp_login_manager.is_active(attempt_qr));
    let temp_db = state.whatsapp_login_manager.get_temp_db_path(attempt_qr);
    assert!(temp_db.exists());

    h.runtime_handle()
        .block_on(state.whatsapp_login_manager.emit_mock_qr(
            attempt_qr,
            "2@raw-qr-content-v4",
            60,
            1,
        ))
        .unwrap();
    let qr_event = h
        .out
        .wait_for_event(EVENT_WHATSAPP_QR_CODE, Duration::from_secs(5));
    assert_eq!(qr_event["event"], EVENT_WHATSAPP_QR_CODE);
    assert_eq!(qr_event["data"]["attemptId"], attempt_qr);
    assert_eq!(qr_event["data"]["qrRaw"], "2@raw-qr-content-v4");
    assert_eq!(qr_event["data"]["expiresInSec"], 60);
    assert_eq!(qr_event["data"]["sequence"], 1);
    assert!(
        !qr_event.to_string().contains("data:image/png;base64,"),
        "QR event must carry raw QR string, never base64 PNG"
    );

    // 2. `conversationNetwork.cancelWhatsappQr` cancels the attempt on the SAME shared manager.
    h.send(&format!(
        r#"{{"id":1,"op":"conversationNetwork.cancelWhatsappQr","args":{{"attempt_id":"{attempt_qr}"}}}}"#
    ));
    let cancel_reply = h.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(cancel_reply["ok"], Value::Null);
    assert!(!state.whatsapp_login_manager.is_active(attempt_qr));
    assert!(!temp_db.exists());

    // Idempotent cancel for a non-existent attempt succeeds with `null`.
    h.send(
        r#"{"id":2,"op":"conversationNetwork.cancelWhatsappQr","args":{"attemptId":"non-existent-attempt"}}"#,
    );
    let cancel_idempotent = h.out.wait_for_reply(2, Duration::from_secs(5));
    assert_eq!(cancel_idempotent["ok"], Value::Null);

    // 3. Login error event flows through Outbox as kebab-case `whatsapp-login-error`.
    state
        .whatsapp_login_manager
        .handle_login_error("attempt-err-1", "qr expired");
    let err_event = h
        .out
        .wait_for_event(EVENT_WHATSAPP_LOGIN_ERROR, Duration::from_secs(5));
    assert_eq!(err_event["data"]["attemptId"], "attempt-err-1");
    assert_eq!(err_event["data"]["error"], "qr expired");

    // 4. Finalize a WhatsApp login on the shared ConversationState (anti-split-brain check).
    let attempt_login = "attempt-login-2";
    h.runtime_handle()
        .block_on(state.whatsapp_login_manager.start_mock_login(attempt_login))
        .unwrap();
    let conn = rustsale_core::db::open_db_connection(&h.db_path()).unwrap();
    let account_id = state
        .whatsapp_login_manager
        .finalize_login_success(
            &conn,
            attempt_login,
            "wa_84901234567",
            "84901234567",
            Some("RustSale QA"),
            Some("lid_1"),
            None,
        )
        .unwrap();
    drop(conn);

    let login_ok_event = h
        .out
        .wait_for_event(EVENT_WHATSAPP_LOGIN_SUCCESS, Duration::from_secs(5));
    assert_eq!(login_ok_event["data"]["attemptId"], attempt_login);
    assert_eq!(login_ok_event["data"]["accountId"], account_id);

    let connected = conversation::get_managed_whatsapp_accounts(state.clone()).unwrap();
    assert!(
        connected.iter().any(|acc| acc.id == account_id),
        "shared ConversationState must see paired WhatsApp account immediately"
    );

    // 5. Create and start a WhatsApp campaign via `campaigns.startWhatsappCampaign`.
    let campaign_id = conversation::create_whatsapp_campaign(
        state.clone(),
        CreateCampaignRequest {
            name: "Engine WA Campaign".to_string(),
            template_id: None,
            assigned_account_ids: vec![account_id],
            rate_limit_min_delay_secs: None,
            rate_limit_max_delay_secs: None,
            burst_limit_per_batch: None,
            burst_pause_secs: None,
            quiet_hours_enabled: None,
            quiet_hours_start: None,
            quiet_hours_end: None,
            timezone: None,
        },
    )
    .unwrap();
    h.send(&format!(
        r#"{{"id":3,"op":"campaigns.startWhatsappCampaign","args":{{"campaign_id":{campaign_id}}}}}"#
    ));
    let start_reply = h.out.wait_for_reply(3, Duration::from_secs(5));
    assert_eq!(start_reply["ok"], Value::Null);
    let campaign = conversation::get_whatsapp_campaign(state.clone(), campaign_id).unwrap();
    assert_ne!(campaign.status, "draft");

    // Starting a missing campaign returns a legacy v3 domain error string.
    h.send(r#"{"id":4,"op":"campaigns.startWhatsappCampaign","args":{"campaignId":999999}}"#);
    let missing_campaign = h.out.wait_for_reply(4, Duration::from_secs(5));
    assert!(
        missing_campaign["err"].is_string(),
        "expected v3 domain error string for missing campaign, got {missing_campaign}"
    );

    // 6. `conversationNetwork.disconnectWhatsappAccount` deletes session DB and marks disconnected.
    let session_db = state
        .whatsapp_login_manager
        .get_session_db_path("wa_84901234567");
    assert!(session_db.exists());
    h.send(&format!(
        r#"{{"id":5,"op":"conversationNetwork.disconnectWhatsappAccount","args":{{"channel_account_id":{account_id}}}}}"#
    ));
    let disconnect_reply = h.out.wait_for_reply(5, Duration::from_secs(5));
    assert_eq!(disconnect_reply["ok"], Value::Null);
    assert!(!session_db.exists());

    let connected_after = conversation::get_managed_whatsapp_accounts(state).unwrap();
    assert!(
        !connected_after.iter().any(|acc| acc.id == account_id),
        "disconnected account must disappear from shared ConversationState"
    );

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn stdin_eof_cancels_active_qr_attempts_and_stops_supervisor_cleanly() {
    let h = TestCoreHarness::start();
    let state = h.handle().state::<ConversationState>().unwrap();
    let login_manager = Arc::clone(&state.whatsapp_login_manager);
    let supervisor = Arc::clone(&state.whatsapp_supervisor);
    drop(state);

    // Touch the shared core through a WhatsApp op so the engine caches the shared handle,
    // then leave an active QR login attempt in flight when stdin hits EOF.
    h.send(
        r#"{"id":1,"op":"conversationNetwork.cancelWhatsappQr","args":{"attempt_id":"prime-handle"}}"#,
    );
    let primed = h.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(primed["ok"], Value::Null);

    let active_attempt = "attempt-eof-active";
    h.runtime_handle()
        .block_on(login_manager.start_mock_login(active_attempt))
        .unwrap();
    let temp_db = login_manager.get_temp_db_path(active_attempt);
    assert!(login_manager.is_active(active_attempt));
    assert!(temp_db.exists());

    let start = Instant::now();
    let result = h.close_stdin_and_shutdown();
    let elapsed = start.elapsed();

    assert!(result.is_ok(), "EOF must exit cleanly: {result:?}");
    assert!(
        !login_manager.is_active(active_attempt),
        "EOF shutdown must cancel active WhatsApp QR login attempts"
    );
    assert!(
        !temp_db.exists(),
        "EOF shutdown must remove temporary WhatsApp QR session files"
    );
    assert!(
        supervisor.cancellation_token().is_cancelled(),
        "EOF shutdown must cancel the shared WhatsApp supervisor token"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "EOF shutdown took too long: {elapsed:?}"
    );
}
