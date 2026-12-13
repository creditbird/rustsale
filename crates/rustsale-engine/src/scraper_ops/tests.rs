use super::bounds::{validate_nominatim_base_url, BoundsGuardError, NominatimConfig};
use super::runtime::{ScraperConfig, SCRAPE_JOB_EVENT_NAME};
use super::{register, register_with_config, ScraperEngineError, ScraperHandle};
use crate::dispatch::{Group, Lane, RegisterError, Registry};
use crate::proto::ERR_INVALID_REQUEST;
use crate::transport::{serve_with_on_start, Config};
use async_trait::async_trait;
use rustsale_core::administrative_catalog::repository::AdministrativeCatalogRepository;
use rustsale_core::administrative_catalog::types::{
    AdministrativeArea, AdministrativeAreaKind, ParsedCountryData,
};
use rustsale_core::google_maps_jobs::repository::ScrapeJobRepository;
use rustsale_core::google_maps_jobs::runner::{ScrapeUnitProcessor, UnitExecution};
use rustsale_core::google_maps_jobs::types::{
    ScrapeErrorKind, ScrapeJob, ScrapeJobError, ScrapeJobStatus, ScrapeMode, ScrapeResult,
    ScrapeStage, ScrapeUnit,
};
use rustsale_core::scrapers::browser::{
    BrowserAutomation, GoogleMapsPageHealth, GoogleMapsPageState, LaunchRequest, RuntimeStatus,
};
use serde_json::Value;
use std::io::{self, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tokio::sync::Notify;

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

    fn wait_for_event_status(&self, job_id: &str, status: &str, timeout: Duration) -> Value {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            for line in self.lines() {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    if val.get("event").and_then(Value::as_str) == Some(SCRAPE_JOB_EVENT_NAME)
                        && val
                            .get("data")
                            .and_then(|d| d.get("job_id"))
                            .and_then(Value::as_str)
                            == Some(job_id)
                        && val
                            .get("data")
                            .and_then(|d| d.get("status"))
                            .and_then(Value::as_str)
                            == Some(status)
                    {
                        return val;
                    }
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "timed out waiting for event {SCRAPE_JOB_EVENT_NAME} job={job_id} status={status}; output:\n{}",
            self.lines().join("\n")
        );
    }
}

struct EngineHarness {
    tx: Option<mpsc::Sender<Vec<u8>>>,
    out: SharedOutput,
    thread: Option<thread::JoinHandle<io::Result<()>>>,
    scraper: Arc<ScraperHandle>,
    dir: Option<tempfile::TempDir>,
}

impl EngineHarness {
    fn start(config: ScraperConfig) -> Self {
        let dir = tempfile::tempdir().unwrap();
        Self::start_in_dir(dir, config)
    }

    fn start_in_dir(dir: tempfile::TempDir, config: ScraperConfig) -> Self {
        let mut registry = Registry::with_builtin();
        let scraper = Arc::new(register_with_config(&mut registry, config).unwrap());
        let startup_scraper = Arc::clone(&scraper);
        let (tx, rx) = mpsc::channel();
        let out = SharedOutput::default();
        let writer = out.clone();
        let data_dir: PathBuf = dir.path().to_path_buf();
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
                move |ctx| startup_scraper.start(ctx),
            )
        });
        Self {
            tx: Some(tx),
            out,
            thread: Some(thread),
            scraper,
            dir: Some(dir),
        }
    }

    fn send(&self, line: &str) {
        self.tx
            .as_ref()
            .unwrap()
            .send(format!("{line}\n").into_bytes())
            .unwrap();
    }

    fn data_dir(&self) -> &Path {
        self.dir.as_ref().unwrap().path()
    }

    fn close_stdin_and_shutdown(mut self) -> io::Result<()> {
        self.tx.take();
        let result = self.thread.take().unwrap().join().unwrap();
        self.scraper.shutdown();
        result
    }

    fn close_stdin_and_take_dir(mut self) -> (io::Result<()>, tempfile::TempDir) {
        self.tx.take();
        let result = self.thread.take().unwrap().join().unwrap();
        self.scraper.shutdown();
        let dir = self.dir.take().unwrap();
        (result, dir)
    }
}

impl Drop for EngineHarness {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(handle) = self.thread.take() {
            // Best-effort cleanup if a test panicked before calling close_stdin_and_shutdown.
            self.scraper.shutdown();
            let _ = handle.join();
        }
    }
}

struct FakeAutomation {
    status: RuntimeStatus,
}

impl FakeAutomation {
    fn installed() -> Self {
        Self {
            status: RuntimeStatus {
                installed: true,
                version: Some("146.0.7680.177.5".to_string()),
                bundled_version: Some("146.0.7680.177.5".to_string()),
                tier: Some("free".to_string()),
                platform: Some("linux".to_string()),
                binary_path: Some("/opt/cloakbrowser/chrome".to_string()),
                cache_dir: Some("/tmp/cloak-cache".to_string()),
                download_url: None,
                wrapper_version: Some("0.5.1".to_string()),
            },
        }
    }
}

#[async_trait]
impl BrowserAutomation for FakeAutomation {
    async fn runtime_status(&self) -> Result<RuntimeStatus, ScrapeJobError> {
        Ok(self.status.clone())
    }

    async fn ensure_runtime(&self) -> Result<RuntimeStatus, ScrapeJobError> {
        Ok(self.status.clone())
    }

    async fn launch(&self, _request: LaunchRequest) -> Result<(), ScrapeJobError> {
        Ok(())
    }

    async fn navigate(&self, _url: &str, _timeout: Duration) -> Result<(), ScrapeJobError> {
        Ok(())
    }

    async fn evaluate(&self, _script: &str, _timeout: Duration) -> Result<Value, ScrapeJobError> {
        Ok(Value::Null)
    }

    async fn screenshot(&self, _path: &Path) -> Result<(), ScrapeJobError> {
        Ok(())
    }

    async fn health_check(&self) -> Result<GoogleMapsPageState, ScrapeJobError> {
        Ok(GoogleMapsPageState::Ready)
    }

    async fn shutdown(&self) -> Result<(), ScrapeJobError> {
        Ok(())
    }
}

struct BlockingProcessor {
    started: AtomicBool,
    shutdown_called: AtomicBool,
    release: Notify,
}

impl BlockingProcessor {
    fn new() -> Self {
        Self {
            started: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
            release: Notify::new(),
        }
    }

    fn wait_started(&self, timeout: Duration) {
        let end = Instant::now() + timeout;
        while !self.started.load(Ordering::SeqCst) && Instant::now() < end {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            self.started.load(Ordering::SeqCst),
            "processor never started executing a unit"
        );
    }
}

#[async_trait]
impl ScrapeUnitProcessor for BlockingProcessor {
    async fn execute(
        &self,
        _job: &ScrapeJob,
        _unit: &ScrapeUnit,
    ) -> Result<UnitExecution, ScrapeJobError> {
        self.started.store(true, Ordering::SeqCst);
        self.release.notified().await;
        if self.shutdown_called.load(Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        Ok(UnitExecution::default())
    }

    async fn action_health(
        &self,
        _job: &ScrapeJob,
    ) -> Result<GoogleMapsPageHealth, ScrapeJobError> {
        Ok(GoogleMapsPageHealth {
            state: GoogleMapsPageState::Ready,
            url: "https://www.google.com/maps".to_string(),
            title: "Google Maps".to_string(),
        })
    }

    async fn relaunch_for_action(&self, _job: &ScrapeJob) -> Result<(), ScrapeJobError> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<(), ScrapeJobError> {
        self.shutdown_called.store(true, Ordering::SeqCst);
        self.release.notify_waiters();
        Ok(())
    }
}

struct FailOnceProcessor {
    attempts: AtomicUsize,
}

impl FailOnceProcessor {
    fn new() -> Self {
        Self {
            attempts: AtomicUsize::new(0),
        }
    }
}

#[async_trait]
impl ScrapeUnitProcessor for FailOnceProcessor {
    async fn execute(
        &self,
        _job: &ScrapeJob,
        _unit: &ScrapeUnit,
    ) -> Result<UnitExecution, ScrapeJobError> {
        let n = self.attempts.fetch_add(1, Ordering::SeqCst);
        if n == 0 {
            Err(ScrapeJobError {
                kind: ScrapeErrorKind::SelectorChanged,
                message: "simulated selector change".to_string(),
                retryable: false,
            })
        } else {
            Ok(UnitExecution::default())
        }
    }

    async fn action_health(
        &self,
        _job: &ScrapeJob,
    ) -> Result<GoogleMapsPageHealth, ScrapeJobError> {
        Ok(GoogleMapsPageHealth {
            state: GoogleMapsPageState::Ready,
            url: "https://www.google.com/maps".to_string(),
            title: "Google Maps".to_string(),
        })
    }

    async fn relaunch_for_action(&self, _job: &ScrapeJob) -> Result<(), ScrapeJobError> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<(), ScrapeJobError> {
        Ok(())
    }
}

struct MockNominatimServer {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    requests: Arc<AtomicUsize>,
    thread: Option<thread::JoinHandle<()>>,
}

impl MockNominatimServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(AtomicUsize::new(0));
        let stop_flag = Arc::clone(&stop);
        let req_count = Arc::clone(&requests);
        let thread = thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else {
                    continue;
                };
                handle_mock_http(&mut stream, &req_count);
            }
        });
        Self {
            addr,
            stop,
            requests,
            thread: Some(thread),
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn request_count(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
}

impl Drop for MockNominatimServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

fn handle_mock_http(stream: &mut TcpStream, requests: &AtomicUsize) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return;
    }
    requests.fetch_add(1, Ordering::SeqCst);
    let req_text = String::from_utf8_lossy(&buf[..n]);
    let request_line = req_text.lines().next().unwrap_or("");

    let response = if request_line.contains("SlowTimeout") {
        thread::sleep(Duration::from_millis(600));
        http_response("200 OK", "[]")
    } else if request_line.contains("RedirectPlace") {
        String::from(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
    } else if request_line.contains("ServerError") {
        http_response("500 Internal Server Error", r#"{"error":"upstream"}"#)
    } else if request_line.contains("EmptyPlace") {
        http_response("200 OK", "[]")
    } else if request_line.contains("District") || request_line.contains("Ho%20Chi%20Minh") {
        http_response(
            "200 OK",
            r#"[{"boundingbox":["10.35","11.15","106.35","107.05"]}]"#,
        )
    } else {
        http_response("200 OK", "[]")
    };
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn http_response(status: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn registers_all_twelve_ops_with_expected_groups_and_lanes() {
    let mut registry = Registry::with_builtin();
    let handle = register(&mut registry).unwrap();

    let expected = [
        ("googleMaps.runtimeStatus", Group::Read, Lane::Fast),
        ("googleMaps.createJob", Group::Effect, Lane::Slow),
        ("googleMaps.pauseJob", Group::Effect, Lane::Slow),
        ("googleMaps.resumeJob", Group::Effect, Lane::Slow),
        ("googleMaps.cancelJob", Group::Effect, Lane::Slow),
        ("googleMaps.resultsPage", Group::Read, Lane::Slow),
        ("googleMapsMore.prepareRuntime", Group::Effect, Lane::Slow),
        ("googleMapsMore.retryFailedUnits", Group::Effect, Lane::Slow),
        (
            "googleMapsMore.retryEmailEnrichment",
            Group::Effect,
            Lane::Slow,
        ),
        ("googleMapsMore.resolveBounds", Group::Effect, Lane::Slow),
        ("googleMapsMore.geocodeBbox", Group::Read, Lane::Slow),
        ("googleMapsMore.planGrid", Group::Read, Lane::Fast),
    ];

    for (name, group, lane) in expected {
        let entry = registry
            .get(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(entry.group, group, "wrong group for {name}");
        assert_eq!(entry.lane, lane, "wrong lane for {name}");
    }
    // 1 built-in (`engine.info`) + 12 scraper ops = 13 ops total.
    assert_eq!(registry.names().len(), 13);

    // Duplicate registration fails cleanly.
    let dup = register(&mut registry);
    assert!(matches!(
        dup,
        Err(ScraperEngineError::Register(RegisterError::Duplicate))
    ));
    handle.shutdown();
}

#[test]
fn invalid_args_return_minus_100_for_all_twelve_ops() {
    let h = EngineHarness::start(ScraperConfig::production());
    let long_query = format!(
        r#"{{"id":19,"op":"googleMapsMore.geocodeBbox","args":{{"query":"{}"}}}}"#,
        "a".repeat(201)
    );
    let cases = [
        (
            1,
            r#"{"id":1,"op":"googleMaps.runtimeStatus","args":{"unexpected":true}}"#,
        ),
        (
            2,
            r#"{"id":2,"op":"googleMapsMore.prepareRuntime","args":{"unexpected":1}}"#,
        ),
        (3, r#"{"id":3,"op":"googleMaps.createJob","args":{}}"#),
        (
            4,
            r#"{"id":4,"op":"googleMaps.createJob","args":{"mode":"bogus","keyword":"cafe","headless":true}}"#,
        ),
        (
            5,
            r#"{"id":5,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"cafe","headless":true,"extra":1}}"#,
        ),
        (6, r#"{"id":6,"op":"googleMaps.pauseJob","args":{}}"#),
        (
            7,
            r#"{"id":7,"op":"googleMaps.pauseJob","args":{"job_id":"   "}}"#,
        ),
        (8, r#"{"id":8,"op":"googleMaps.resumeJob","args":{}}"#),
        (
            9,
            r#"{"id":9,"op":"googleMaps.resumeJob","args":{"job_id":""}}"#,
        ),
        (10, r#"{"id":10,"op":"googleMaps.cancelJob","args":{}}"#),
        (
            11,
            r#"{"id":11,"op":"googleMaps.cancelJob","args":{"jobId":"  "}}"#,
        ),
        (
            12,
            r#"{"id":12,"op":"googleMapsMore.retryFailedUnits","args":{}}"#,
        ),
        (
            13,
            r#"{"id":13,"op":"googleMapsMore.retryFailedUnits","args":{"job_id":""}}"#,
        ),
        (
            14,
            r#"{"id":14,"op":"googleMapsMore.retryEmailEnrichment","args":{}}"#,
        ),
        (
            15,
            r#"{"id":15,"op":"googleMapsMore.retryEmailEnrichment","args":{"job_id":"  "}}"#,
        ),
        (
            16,
            r#"{"id":16,"op":"googleMapsMore.resolveBounds","args":{}}"#,
        ),
        (
            17,
            r#"{"id":17,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":0}}"#,
        ),
        (
            18,
            r#"{"id":18,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":-42}}"#,
        ),
        (19, long_query.as_str()),
        (
            20,
            r#"{"id":20,"op":"googleMapsMore.geocodeBbox","args":{}}"#,
        ),
        (
            21,
            r#"{"id":21,"op":"googleMapsMore.geocodeBbox","args":{"query":"   "}}"#,
        ),
        (
            22,
            r#"{"id":22,"op":"googleMapsMore.geocodeBbox","args":{"query":"HCMC","country_code":"123!"}}"#,
        ),
        (23, r#"{"id":23,"op":"googleMapsMore.planGrid","args":{}}"#),
        (
            24,
            r#"{"id":24,"op":"googleMapsMore.planGrid","args":{"bbox":[10.0,11.0,106.0],"step_km":1.0}}"#,
        ),
        (
            25,
            r#"{"id":25,"op":"googleMapsMore.planGrid","args":{"bbox":[11.0,10.0,106.0,107.0],"step_km":1.0}}"#,
        ),
        (
            26,
            r#"{"id":26,"op":"googleMapsMore.planGrid","args":{"bbox":[10.0,11.0,106.0,107.0],"step_km":0.0}}"#,
        ),
        (
            27,
            r#"{"id":27,"op":"googleMapsMore.planGrid","args":{"bbox":[-95.0,11.0,106.0,107.0],"step_km":1.0}}"#,
        ),
        (28, r#"{"id":28,"op":"googleMaps.resultsPage","args":{}}"#),
        (
            29,
            r#"{"id":29,"op":"googleMaps.resultsPage","args":{"job_id":"   "}}"#,
        ),
        (
            30,
            r#"{"id":30,"op":"googleMaps.resultsPage","args":{"job_id":"j1","limit":-5}}"#,
        ),
        (
            31,
            r#"{"id":31,"op":"googleMaps.resultsPage","args":{"job_id":"j1","query":{"search":"a"},"search":"b"}}"#,
        ),
        (
            32,
            r#"{"id":32,"op":"googleMaps.resultsPage","args":{"job_id":"j1","unknown":1}}"#,
        ),
    ];

    for (_, line) in cases {
        h.send(line);
    }
    for (id, line) in cases {
        let reply = h.out.wait_for_reply(id, Duration::from_secs(5));
        assert_eq!(
            reply
                .get("err")
                .and_then(|e| e.get("code"))
                .and_then(Value::as_i64),
            Some(ERR_INVALID_REQUEST),
            "expected -100 for case {id} ({line}), got {reply}"
        );
    }
    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn runtime_status_and_prepare_runtime_return_v3_runtime_status_json() {
    let mut cfg = ScraperConfig::production();
    cfg.browser_automation = Some(Arc::new(FakeAutomation::installed()));
    let h = EngineHarness::start(cfg);

    h.send(r#"{"id":1,"op":"googleMaps.runtimeStatus","args":{}}"#);
    let r1 = h.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(r1["ok"]["installed"], Value::Bool(true));
    assert_eq!(
        r1["ok"]["bundledVersion"],
        Value::String("146.0.7680.177.5".to_string())
    );
    assert_eq!(
        r1["ok"]["wrapperVersion"],
        Value::String("0.5.1".to_string())
    );

    h.send(r#"{"id":2,"op":"googleMapsMore.prepareRuntime","args":{}}"#);
    let r2 = h.out.wait_for_reply(2, Duration::from_secs(5));
    assert_eq!(r2["ok"]["installed"], Value::Bool(true));
    assert_eq!(r2["ok"]["tier"], Value::String("free".to_string()));

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn job_lifecycle_create_resume_pause_resume_cancel_emits_kebab_events() {
    let processor = Arc::new(BlockingProcessor::new());
    let mut cfg = ScraperConfig::production();
    cfg.processor_override = Some(processor.clone());
    let h = EngineHarness::start(cfg);

    h.send(
        r#"{"id":1,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"coffee","location":"Ho Chi Minh City","headless":true}}"#,
    );
    let created = h.out.wait_for_reply(1, Duration::from_secs(10));
    let job_id = created["ok"]["id"].as_str().unwrap().to_string();
    assert!(job_id.starts_with("gmaps-"), "unexpected id: {job_id}");
    assert_eq!(created["ok"]["status"], "queued");
    assert_eq!(created["ok"]["total_units"], 1);

    h.send(&format!(
        r#"{{"id":2,"op":"googleMaps.resumeJob","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let resumed = h.out.wait_for_reply(2, Duration::from_secs(10));
    assert_eq!(resumed["ok"]["status"], "running");
    processor.wait_started(Duration::from_secs(5));

    let running_event = h
        .out
        .wait_for_event_status(&job_id, "running", Duration::from_secs(5));
    assert_eq!(running_event["event"], SCRAPE_JOB_EVENT_NAME);

    h.send(&format!(
        r#"{{"id":3,"op":"googleMaps.pauseJob","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let paused = h.out.wait_for_reply(3, Duration::from_secs(10));
    assert_eq!(paused["ok"]["status"], "paused");
    let _ = h
        .out
        .wait_for_event_status(&job_id, "paused", Duration::from_secs(5));

    h.send(&format!(
        r#"{{"id":4,"op":"googleMaps.resumeJob","args":{{"jobId":"{job_id}"}}}}"#
    ));
    let resumed_again = h.out.wait_for_reply(4, Duration::from_secs(10));
    assert_eq!(resumed_again["ok"]["status"], "running");

    h.send(&format!(
        r#"{{"id":5,"op":"googleMaps.cancelJob","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let cancelled = h.out.wait_for_reply(5, Duration::from_secs(10));
    assert_eq!(cancelled["ok"]["status"], "cancelled");
    let _ = h
        .out
        .wait_for_event_status(&job_id, "cancelled", Duration::from_secs(5));

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn retry_failed_units_and_retry_email_enrichment_delegate_to_core() {
    let processor = Arc::new(FailOnceProcessor::new());
    let mut cfg = ScraperConfig::production();
    cfg.processor_override = Some(processor.clone());
    let h = EngineHarness::start(cfg);

    h.send(
        r#"{"id":1,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"dental","location":"Hanoi","headless":true}}"#,
    );
    let created = h.out.wait_for_reply(1, Duration::from_secs(10));
    let job_id = created["ok"]["id"].as_str().unwrap().to_string();

    // First run fails with non-retryable SelectorChanged -> terminal status `failed`.
    h.send(&format!(
        r#"{{"id":2,"op":"googleMaps.resumeJob","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let _ = h.out.wait_for_reply(2, Duration::from_secs(10));
    let _ = h
        .out
        .wait_for_event_status(&job_id, "failed", Duration::from_secs(10));

    // retryFailedUnits re-queues and succeeds on the second attempt -> `completed`.
    h.send(&format!(
        r#"{{"id":3,"op":"googleMapsMore.retryFailedUnits","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let retried = h.out.wait_for_reply(3, Duration::from_secs(10));
    assert_eq!(retried["ok"]["status"], "running");
    let _ = h
        .out
        .wait_for_event_status(&job_id, "completed", Duration::from_secs(10));
    assert_eq!(processor.attempts.load(Ordering::SeqCst), 2);

    // retryEmailEnrichment on a completed (non-partial) job returns the v3 domain error string.
    h.send(&format!(
        r#"{{"id":4,"op":"googleMapsMore.retryEmailEnrichment","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let email_retry = h.out.wait_for_reply(4, Duration::from_secs(10));
    assert!(
        email_retry["err"]
            .as_str()
            .is_some_and(|msg| msg.contains("partial job")),
        "unexpected retryEmailEnrichment reply: {email_retry}"
    );

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn nominatim_https_guard_enforces_https_in_production_and_loopback_in_tests() {
    assert_eq!(
        validate_nominatim_base_url("https://geo.rustsale.trantrongtri.com/", false),
        Ok("https://geo.rustsale.trantrongtri.com".to_string())
    );
    assert!(NominatimConfig::production_url("https://geo.rustsale.trantrongtri.com").is_ok());

    for bad in [
        "",
        "   ",
        "not-a-url",
        "http://geo.rustsale.trantrongtri.com",
        "http://127.0.0.1:8080",
        "file:///etc/passwd",
        "https://user:pass@geo.rustsale.trantrongtri.com",
        "https://geo.rustsale.trantrongtri.com/?q=1",
        "https://geo.rustsale.trantrongtri.com/#frag",
    ] {
        assert!(
            NominatimConfig::production_url(bad).is_err(),
            "production must reject {bad}"
        );
    }

    assert_eq!(
        validate_nominatim_base_url("http://127.0.0.1:18080/", true),
        Ok("http://127.0.0.1:18080".to_string())
    );
    assert_eq!(
        validate_nominatim_base_url("http://example.com:8080", true),
        Err(BoundsGuardError::HttpsRequired)
    );
    assert_eq!(
        validate_nominatim_base_url("http://127.0.0.1", true),
        Err(BoundsGuardError::HttpsRequired)
    );
}

#[test]
fn resolve_bounds_and_geocode_bbox_use_mock_http_loopback() {
    let server = MockNominatimServer::start();
    let dir = tempfile::tempdir().unwrap();

    // Seed two VN administrative areas into `<data_dir>/administrative-catalog/catalog.db`.
    let catalog_path = dir.path().join("administrative-catalog").join("catalog.db");
    let repo = AdministrativeCatalogRepository::new(&catalog_path).unwrap();
    let seed_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    seed_rt
        .block_on(repo.replace_country(
            ParsedCountryData {
                country_code: "VN".to_string(),
                areas: vec![
                    AdministrativeArea {
                        geoname_id: 1566083,
                        country_code: "VN".to_string(),
                        parent_id: None,
                        name: "Ho Chi Minh City".to_string(),
                        ascii_name: "Ho Chi Minh City".to_string(),
                        alternate_names: String::new(),
                        feature_code: "ADM1".to_string(),
                        administrative_level: Some(1),
                        kind: AdministrativeAreaKind::Administrative,
                        latitude: 10.7769,
                        longitude: 106.7009,
                        population: 9_000_000,
                        modification_date: "2026-12-13".to_string(),
                        canonical_path: "Vietnam / Ho Chi Minh City".to_string(),
                    },
                    AdministrativeArea {
                        geoname_id: 9999001,
                        country_code: "VN".to_string(),
                        parent_id: None,
                        name: "ServerError Area".to_string(),
                        ascii_name: "ServerError Area".to_string(),
                        alternate_names: String::new(),
                        feature_code: "ADM2".to_string(),
                        administrative_level: Some(2),
                        kind: AdministrativeAreaKind::Administrative,
                        latitude: 10.5,
                        longitude: 106.5,
                        population: 1_000,
                        modification_date: "2026-12-13".to_string(),
                        canonical_path: "Vietnam / ServerError Area".to_string(),
                    },
                ],
                source_updated_at: None,
                bbox: Some([8.5, 23.4, 102.1, 109.5]),
            },
            "2026-12-13T00:00:00Z".to_string(),
            "local".to_string(),
        ))
        .unwrap();
    drop(seed_rt);

    let nominatim = NominatimConfig::loopback(&server.base_url())
        .unwrap()
        .with_request_timeout(Duration::from_millis(250));
    let cfg = ScraperConfig {
        nominatim,
        browser_automation: None,
        processor_override: None,
    };
    let h = EngineHarness::start_in_dir(dir, cfg);

    // 1. geocodeBbox returns parsed bounding box from mock Nominatim.
    h.send(
        r#"{"id":1,"op":"googleMapsMore.geocodeBbox","args":{"query":"District 1","country_code":"VN"}}"#,
    );
    let geo = h.out.wait_for_reply(1, Duration::from_secs(10));
    assert_eq!(geo["ok"], serde_json::json!([10.35, 11.15, 106.35, 107.05]));

    // 2. geocodeBbox returns `null` on empty result list.
    h.send(
        r#"{"id":2,"op":"googleMapsMore.geocodeBbox","args":{"query":"EmptyPlace","countryCode":"  "}}"#,
    );
    let empty = h.out.wait_for_reply(2, Duration::from_secs(10));
    assert_eq!(empty["ok"], Value::Null);

    // 3. Redirect (302) is refused (Policy::none()) and never followed.
    h.send(r#"{"id":3,"op":"googleMapsMore.geocodeBbox","args":{"query":"RedirectPlace"}}"#);
    let redirect = h.out.wait_for_reply(3, Duration::from_secs(10));
    assert!(
        redirect["err"]
            .as_str()
            .is_some_and(|msg| msg.contains("302")),
        "expected 302 refusal, got {redirect}"
    );

    // 4. Request timeout is enforced.
    h.send(r#"{"id":4,"op":"googleMapsMore.geocodeBbox","args":{"query":"SlowTimeout"}}"#);
    let timed_out = h.out.wait_for_reply(4, Duration::from_secs(10));
    assert!(
        timed_out["err"].is_string(),
        "expected timeout domain error, got {timed_out}"
    );

    // 5. resolveBounds hits mock Nominatim once, then serves from SQLite cache.
    h.send(r#"{"id":5,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":1566083}}"#);
    let resolved = h.out.wait_for_reply(5, Duration::from_secs(10));
    assert_eq!(resolved["ok"]["geoname_id"], 1566083);
    assert_eq!(resolved["ok"]["source"], "nominatim");
    assert_eq!(resolved["ok"]["min_lat"], 10.35);
    assert_eq!(resolved["ok"]["max_lat"], 11.15);
    let count_after_first = server.request_count();

    h.send(r#"{"id":6,"op":"googleMapsMore.resolveBounds","args":{"geonameId":1566083}}"#);
    let cached = h.out.wait_for_reply(6, Duration::from_secs(10));
    assert_eq!(cached["ok"]["source"], "nominatim");
    assert_eq!(
        server.request_count(),
        count_after_first,
        "cached bounds must not trigger another HTTP call"
    );

    // 6. Upstream HTTP 500 falls back to `centroid_radius`.
    h.send(r#"{"id":7,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":9999001}}"#);
    let fallback = h.out.wait_for_reply(7, Duration::from_secs(10));
    assert_eq!(fallback["ok"]["geoname_id"], 9999001);
    assert_eq!(fallback["ok"]["source"], "centroid_radius");

    // 7. Unknown geoname_id returns v3 not-found domain error.
    h.send(r#"{"id":8,"op":"googleMapsMore.resolveBounds","args":{"geoname_id":42424242}}"#);
    let missing = h.out.wait_for_reply(8, Duration::from_secs(10));
    assert!(
        missing["err"]
            .as_str()
            .is_some_and(|msg| msg.contains("administrative area not found: 42424242")),
        "unexpected missing-area reply: {missing}"
    );

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn stdin_eof_stops_active_scrape_job_and_leaves_startup_recovery_for_next_launch() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("rustsale.db").to_string_lossy().to_string();

    let processor = Arc::new(BlockingProcessor::new());
    let mut cfg = ScraperConfig::production();
    cfg.processor_override = Some(processor.clone());
    let h = EngineHarness::start_in_dir(dir, cfg);

    h.send(
        r#"{"id":1,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"spa","location":"Da Nang","headless":true}}"#,
    );
    let created = h.out.wait_for_reply(1, Duration::from_secs(10));
    let job_id = created["ok"]["id"].as_str().unwrap().to_string();

    h.send(&format!(
        r#"{{"id":2,"op":"googleMaps.resumeJob","args":{{"job_id":"{job_id}"}}}}"#
    ));
    let resumed = h.out.wait_for_reply(2, Duration::from_secs(10));
    assert_eq!(resumed["ok"]["status"], "running");
    processor.wait_started(Duration::from_secs(5));

    // Close stdin EOF while the scrape job is actively blocked inside `execute()`.
    let start = Instant::now();
    let (result, kept_dir) = h.close_stdin_and_take_dir();
    let elapsed = start.elapsed();
    assert!(result.is_ok(), "EOF must exit cleanly: {result:?}");
    assert!(
        processor.shutdown_called.load(Ordering::SeqCst),
        "EOF shutdown must shut down the browser processor"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "EOF shutdown took too long: {elapsed:?}"
    );

    // Verify v3 parity: EOF does not mutate the running job into `paused`.
    let check_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo = ScrapeJobRepository::new(db_path.clone()).unwrap();
    let after_eof = check_rt.block_on(repo.get_job(&job_id)).unwrap().unwrap();
    assert_eq!(
        after_eof.status,
        ScrapeJobStatus::Running,
        "EOF must leave active job for startup recovery instead of pausing it"
    );
    drop(check_rt);

    // Next engine launch recovers the stale `running` job to `interrupted` eagerly in `on_start`
    // before any scraper op is sent.
    let h2 = EngineHarness::start_in_dir(kept_dir, ScraperConfig::production());
    h2.send(r#"{"id":1,"op":"ping"}"#);
    let pong = h2.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(pong["ok"], "pong");

    let check_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo = ScrapeJobRepository::new(db_path).unwrap();
    let recovered = check_rt.block_on(repo.get_job(&job_id)).unwrap().unwrap();
    assert_eq!(
        recovered.status,
        ScrapeJobStatus::Interrupted,
        "eager on_start recovery must mark stale running jobs as interrupted before any scraper op"
    );
    drop(check_rt);

    assert!(h2.close_stdin_and_shutdown().is_ok());
}

#[test]
fn plan_grid_matches_v3_grid_planner_and_rejects_bad_params_with_minus_100() {
    let h = EngineHarness::start(ScraperConfig::production());

    // 1. District 1 HCM with 1.0 km step matches `rustsale_core::commands::plan_grid_crawl` 1-to-1.
    let hcm_bbox = [10.754, 10.798, 106.680, 106.714];
    let expected_small = rustsale_core::commands::plan_grid_crawl(hcm_bbox, 1.0).unwrap();
    h.send(
        r#"{"id":1,"op":"googleMapsMore.planGrid","args":{"bbox":[10.754,10.798,106.68,106.714],"step_km":1.0}}"#,
    );
    let reply1 = h.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(reply1["ok"], serde_json::to_value(&expected_small).unwrap());

    // 2. Huge bbox triggers bisection recommended_step_km and accepts camelCase `stepKm`.
    let vn_bbox = [8.0, 23.0, 102.0, 110.0];
    let expected_huge = rustsale_core::commands::plan_grid_crawl(vn_bbox, 0.5).unwrap();
    h.send(
        r#"{"id":2,"op":"googleMapsMore.planGrid","args":{"bbox":[8.0,23.0,102.0,110.0],"stepKm":0.5}}"#,
    );
    let reply2 = h.out.wait_for_reply(2, Duration::from_secs(5));
    assert_eq!(reply2["ok"], serde_json::to_value(&expected_huge).unwrap());
    assert_eq!(reply2["ok"]["exceeds_limit"], Value::Bool(true));
    assert!(reply2["ok"]["recommended_step_km"].as_f64().is_some());

    // 3. Step clamping (below min and above max) matches v3.
    let expected_clamped = rustsale_core::commands::plan_grid_crawl(vn_bbox, 150.0).unwrap();
    h.send(
        r#"{"id":3,"op":"googleMapsMore.planGrid","args":{"bbox":[8.0,23.0,102.0,110.0],"step_km":150.0}}"#,
    );
    let reply3 = h.out.wait_for_reply(3, Duration::from_secs(5));
    assert_eq!(
        reply3["ok"],
        serde_json::to_value(&expected_clamped).unwrap()
    );
    assert_eq!(reply3["ok"]["effective_step_km"], serde_json::json!(50.0));

    assert!(h.close_stdin_and_shutdown().is_ok());
}

fn sample_result(
    job_id: &str,
    index: usize,
    name: &str,
    phone: Option<&str>,
    import_status: &str,
) -> ScrapeResult {
    let ts = format!("2026-12-13T00:{:02}:{:02}Z", index / 60, index % 60);
    ScrapeResult {
        id: format!("{job_id}-res-{index:04}"),
        job_id: job_id.to_string(),
        source_unit_id: format!("{job_id}-unit-00000"),
        place_id: Some(format!("place-{index:04}")),
        canonical_url: Some(format!("https://maps.google.com/?cid={index}")),
        dedup_key: format!("dedup-{index:04}"),
        name: name.to_string(),
        phone: phone.map(str::to_string),
        normalized_phone: phone.map(str::to_string),
        email: Some(format!("biz{index}@example.com")),
        normalized_email: Some(format!("biz{index}@example.com")),
        address: Some(format!("{index} Lê Lợi, Quận 1")),
        website: Some(format!("https://biz{index}.example.com")),
        facebook: None,
        zalo: None,
        latitude: Some(10.7769),
        longitude: Some(106.7009),
        inside_requested_area: Some(true),
        detail_status: "fetched".to_string(),
        enrichment_status: "done".to_string(),
        import_status: import_status.to_string(),
        last_error_kind: None,
        last_error_message: None,
        first_seen_at: ts.clone(),
        last_seen_at: ts,
    }
}

#[test]
fn results_page_supports_vietnamese_unicode_fold_keyset_cursor_and_clamps_limit_to_40() {
    let h = EngineHarness::start(ScraperConfig::production());

    // Create a job so FK constraints are satisfied.
    h.send(
        r#"{"id":1,"op":"googleMaps.createJob","args":{"mode":"keyword","keyword":"cafe","location":"HCM","headless":true}}"#,
    );
    let created = h.out.wait_for_reply(1, Duration::from_secs(10));
    let job_id = created["ok"]["id"].as_str().unwrap().to_string();

    // Seed 55 scrape results including Vietnamese diacritics and mixed phone/import statuses.
    let db_path = h
        .data_dir()
        .join("rustsale.db")
        .to_string_lossy()
        .to_string();
    let seed_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo = ScrapeJobRepository::new(db_path).unwrap();
    let mut rows = Vec::with_capacity(55);
    for i in 0..55 {
        let name = if i == 3 {
            "Cà Phê Sài Gòn Đặc Biệt".to_string()
        } else if i == 12 {
            "Tiệm Cà Phê Đá".to_string()
        } else {
            format!("Bistro Place {i:02}")
        };
        let phone = if i % 2 == 0 { Some("0901234567") } else { None };
        let status = if i % 3 == 0 { "imported" } else { "pending" };
        rows.push(sample_result(&job_id, i, &name, phone, status));
    }
    seed_rt
        .block_on(repo.upsert_results(&job_id, rows))
        .unwrap();
    drop(seed_rt);

    // 1. Requesting limit=100 is clamped to 40, returning `{ items, total, nextCursor }`.
    h.send(&format!(
        r#"{{"id":2,"op":"googleMaps.resultsPage","args":{{"job_id":"{job_id}","limit":100}}}}"#
    ));
    let p1 = h.out.wait_for_reply(2, Duration::from_secs(10));
    assert_eq!(p1["ok"]["total"], 55);
    assert_eq!(p1["ok"]["items"].as_array().unwrap().len(), 40);
    let cursor1 = p1["ok"]["nextCursor"]
        .as_str()
        .expect("page 1 must return nextCursor")
        .to_string();

    // 2. Follow keyset cursor to page 2 -> remaining 15 rows, nextCursor == null, zero overlap.
    h.send(&format!(
        r#"{{"id":3,"op":"googleMaps.resultsPage","args":{{"job_id":"{job_id}","cursor":{},"limit":50}}}}"#,
        serde_json::to_string(&cursor1).unwrap()
    ));
    let p2 = h.out.wait_for_reply(3, Duration::from_secs(10));
    assert_eq!(p2["ok"]["total"], 55);
    assert_eq!(p2["ok"]["items"].as_array().unwrap().len(), 15);
    assert_eq!(p2["ok"]["nextCursor"], Value::Null);
    let ids1: Vec<&str> = p1["ok"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    let ids2: Vec<&str> = p2["ok"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    for id in &ids2 {
        assert!(!ids1.contains(id), "cursor pages must not overlap: {id}");
    }

    // 3. Vietnamese diacritic-insensitive `unicode_fold` search (flat args) matches both cafes.
    h.send(&format!(
        r#"{{"id":4,"op":"googleMaps.resultsPage","args":{{"job_id":"{job_id}","search":"ca phe","sort":"name","descending":false}}}}"#
    ));
    let vn_search = h.out.wait_for_reply(4, Duration::from_secs(10));
    assert_eq!(vn_search["ok"]["total"], 2);
    let matched_names: Vec<&str> = vn_search["ok"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        matched_names,
        vec!["Cà Phê Sài Gòn Đặc Biệt", "Tiệm Cà Phê Đá"]
    );

    // 4. Nested `query` object with camelCase `hasPhone` and `importStatus` works too.
    h.send(&format!(
        r#"{{"id":5,"op":"googleMaps.resultsPage","args":{{"jobId":"{job_id}","query":{{"search":"ca phe","hasPhone":true,"importStatus":"imported"}}}}}}"#
    ));
    let nested = h.out.wait_for_reply(5, Duration::from_secs(10));
    assert_eq!(nested["ok"]["total"], 1);
    assert_eq!(nested["ok"]["items"][0]["name"], "Tiệm Cà Phê Đá");

    // 5. Invalid cursor returns domain error string (`invalid cursor: ...`).
    h.send(&format!(
        r#"{{"id":6,"op":"googleMaps.resultsPage","args":{{"job_id":"{job_id}","cursor":"not-a-valid-cursor"}}}}"#
    ));
    let bad_cursor = h.out.wait_for_reply(6, Duration::from_secs(10));
    assert!(
        bad_cursor["err"]
            .as_str()
            .is_some_and(|m| m.contains("invalid cursor")),
        "expected invalid cursor domain error, got {bad_cursor}"
    );

    assert!(h.close_stdin_and_shutdown().is_ok());
}

#[test]
fn eager_on_start_recovers_stale_running_job_and_creates_catalog_schema() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("rustsale.db").to_string_lossy().to_string();

    // Pre-seed a stale `running` job as if a previous engine crashed.
    let seed_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo = ScrapeJobRepository::new(db_path.clone()).unwrap();
    let stale_job = ScrapeJob {
        id: "gmaps-crashed-1".to_string(),
        mode: ScrapeMode::Keyword,
        keyword: "pho".to_string(),
        location: Some("Hanoi".to_string()),
        bbox: None,
        step_km: None,
        headless: true,
        profile_dir: dir
            .path()
            .join("google-maps-profiles/gmaps-crashed-1/profile")
            .to_string_lossy()
            .to_string(),
        blocked_url: None,
        status: ScrapeJobStatus::Running,
        stage: ScrapeStage::Scraping,
        total_units: 1,
        processed_units: 0,
        failed_units: 0,
        businesses_discovered: 0,
        businesses_qualified: 0,
        leads_created: 0,
        last_error_kind: None,
        last_error_message: None,
        action_required: None,
        event_sequence: 2,
        version: 1,
        run_generation: 1,
        created_at: "2026-12-13T00:00:00Z".to_string(),
        started_at: Some("2026-12-13T00:00:01Z".to_string()),
        updated_at: "2026-12-13T00:00:01Z".to_string(),
        completed_at: None,
        coverage_truncated: false,
    };
    seed_rt.block_on(repo.create_job(stale_job)).unwrap();
    drop(seed_rt);

    // Start the engine and send only `ping` (no scraper op called yet).
    let h = EngineHarness::start_in_dir(dir, ScraperConfig::production());
    h.send(r#"{"id":1,"op":"ping"}"#);
    let pong = h.out.wait_for_reply(1, Duration::from_secs(5));
    assert_eq!(pong["ok"], "pong");

    let check_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo = ScrapeJobRepository::new(db_path).unwrap();
    let job = check_rt
        .block_on(repo.get_job("gmaps-crashed-1"))
        .unwrap()
        .unwrap();
    assert_eq!(job.status, ScrapeJobStatus::Interrupted);
    drop(check_rt);

    // `catalog.db` schema is also initialized eagerly at startup.
    assert!(
        h.data_dir()
            .join("administrative-catalog")
            .join("catalog.db")
            .is_file(),
        "catalog.db should be initialized on engine startup"
    );

    assert!(h.close_stdin_and_shutdown().is_ok());
}
