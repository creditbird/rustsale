use super::*;
use crate::license::config::{ConfigError, SupabaseConfig, VietQrConfig};
use crate::license::http::MAX_HTTP_BODY_BYTES;
use crate::license::types::{
    CODE_LICENSE_DEVICE_NOT_FOUND, CODE_LICENSE_UNCONFIGURED, ERR_LICENSE_DEVICE_NOT_FOUND,
    ERR_LICENSE_UNCONFIGURED,
};
use crate::lock::EngineLock;
use crate::proto::{ERR_BUSY, ERR_INVALID_REQUEST};
use crate::{serve_with_on_start, Config};
use rustsale_core::secret_store::{EnvSecretStore, FileSecretStore};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{self, BufReader, Read, Write};
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::thread;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

// --------------------------------------------------------- mock HTTP server

#[derive(Debug, Clone)]
struct RecordedReq {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: String,
}

#[derive(Debug, Clone)]
struct MockResp {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    omit_content_length: bool,
}

impl MockResp {
    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: vec![(
                String::from("Content-Type"),
                String::from("application/json"),
            )],
            body: serde_json::to_vec(&value).unwrap(),
            omit_content_length: false,
        }
    }

    fn empty(status: u16) -> Self {
        Self {
            status,
            reason: status_reason(status),
            headers: Vec::new(),
            body: Vec::new(),
            omit_content_length: false,
        }
    }

    fn redirect(location: &str) -> Self {
        Self {
            status: 302,
            reason: "Found",
            headers: vec![(String::from("Location"), location.to_string())],
            body: Vec::new(),
            omit_content_length: false,
        }
    }
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

type HandlerFn = Arc<dyn Fn(&RecordedReq) -> MockResp + Send + Sync>;

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedReq>>>,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(&RecordedReq) -> MockResp + Send + Sync + 'static,
    {
        let handler: HandlerFn = Arc::new(handler);
        let requests: Arc<Mutex<Vec<RecordedReq>>> = Arc::new(Mutex::new(Vec::new()));
        let reqs_bg = Arc::clone(&requests);
        let (addr_tx, addr_rx) = mpsc::channel();
        let (shut_tx, mut shut_rx) = tokio::sync::oneshot::channel::<()>();

        let handle = thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                addr_tx.send(addr).unwrap();
                loop {
                    tokio::select! {
                        _ = &mut shut_rx => break,
                        accepted = listener.accept() => {
                            let Ok((mut socket, _)) = accepted else {
                                break;
                            };
                            let handler = Arc::clone(&handler);
                            let reqs = Arc::clone(&reqs_bg);
                            tokio::spawn(async move {
                                let Some(req) = read_http_request(&mut socket).await else {
                                    return;
                                };
                                reqs.lock().unwrap().push(req.clone());
                                let resp = handler(&req);
                                let mut head = format!(
                                    "HTTP/1.1 {} {}\r\nConnection: close\r\n",
                                    resp.status, resp.reason
                                );
                                for (k, v) in &resp.headers {
                                    head.push_str(&format!("{k}: {v}\r\n"));
                                }
                                if !resp.omit_content_length {
                                    head.push_str(&format!(
                                        "Content-Length: {}\r\n",
                                        resp.body.len()
                                    ));
                                }
                                head.push_str("\r\n");
                                let _ = socket.write_all(head.as_bytes()).await;
                                let _ = socket.write_all(&resp.body).await;
                                let _ = socket.shutdown().await;
                            });
                        }
                    }
                }
            });
        });

        let addr = addr_rx.recv().unwrap();
        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            requests,
            shutdown: Some(shut_tx),
            handle: Some(handle),
        }
    }

    fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    fn recorded(&self) -> Vec<RecordedReq> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<RecordedReq> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_crlfcrlf(&raw) {
            break pos;
        }
        if raw.len() > 128 * 1024 {
            return None;
        }
    };
    let head_str = String::from_utf8_lossy(&raw[..header_end]).into_owned();
    let mut lines = head_str.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();

    let mut headers = BTreeMap::new();
    let mut content_len: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let lk = k.trim().to_ascii_lowercase();
            let lv = v.trim().to_string();
            if lk == "content-length" {
                content_len = lv.parse::<usize>().unwrap_or(0);
            }
            headers.insert(lk, lv);
        }
    }

    let body_start = header_end + 4;
    while raw.len() < body_start + content_len {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
    }
    let body_end = (body_start + content_len).min(raw.len());
    let body = String::from_utf8_lossy(&raw[body_start..body_end]).into_owned();

    Some(RecordedReq {
        method,
        path,
        headers,
        body,
    })
}

fn find_crlfcrlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

// ------------------------------------------------------ NDJSON test harness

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
    fn lines(&self) -> Vec<String> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn wait_for<F>(&self, predicate: F) -> Vec<String>
    where
        F: Fn(&[String]) -> bool,
    {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            let lines = self.lines();
            if predicate(&lines) {
                return lines;
            }
            thread::sleep(Duration::from_millis(5));
        }
        self.lines()
    }
}

struct EngineHarness {
    tx: Option<mpsc::Sender<Vec<u8>>>,
    out: SharedOut,
    svc: Arc<LicenseService>,
    handle: Option<thread::JoinHandle<io::Result<()>>>,
}

impl EngineHarness {
    fn start(svc: Arc<LicenseService>, data_dir: std::path::PathBuf) -> Self {
        let mut registry = Registry::with_builtin();
        svc.register_ops(&mut registry).unwrap();
        let (tx, rx) = mpsc::channel();
        let out = SharedOut::default();
        let writer = out.clone();
        let svc_bg = Arc::clone(&svc);
        let handle = thread::spawn(move || {
            let reader = BufReader::new(ChanReader {
                rx,
                buf: Vec::new(),
                pos: 0,
            });
            let startup_svc = Arc::clone(&svc_bg);
            let res = serve_with_on_start(
                &registry,
                data_dir,
                &Config::default(),
                reader,
                writer,
                move |ctx| {
                    startup_svc.attach_events(ctx.events.clone());
                    startup_svc.start_background_tasks();
                },
            );
            svc_bg.shutdown();
            res
        });
        Self {
            tx: Some(tx),
            out,
            svc,
            handle: Some(handle),
        }
    }

    fn send(&self, req: &Value) {
        let line = format!("{}\n", serde_json::to_string(req).unwrap());
        self.tx.as_ref().unwrap().send(line.into_bytes()).unwrap();
    }

    fn wait_reply(&self, id: i64) -> Value {
        let lines = self.out.wait_for(|ls| {
            ls.iter().any(|l| {
                serde_json::from_str::<Value>(l)
                    .ok()
                    .and_then(|v| v.get("id").and_then(Value::as_i64))
                    == Some(id)
            })
        });
        lines
            .iter()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find(|v| v.get("id").and_then(Value::as_i64) == Some(id))
            .unwrap_or_else(|| panic!("missing reply for id {id}; lines={lines:?}"))
    }

    fn finish(mut self) -> Vec<String> {
        self.tx.take();
        if let Some(h) = self.handle.take() {
            let res = h.join().unwrap();
            assert!(res.is_ok());
        }
        self.svc.shutdown();
        self.out.lines()
    }
}

fn fixed_hw() -> HardwareInfo {
    HardwareInfo {
        hardware_id: String::from("HWID-1111-2222-3333-4444"),
        hostname: String::from("test-host"),
        os_info: String::from("linux (x86_64)"),
    }
}

fn test_options() -> LicenseOptions {
    LicenseOptions {
        http_timeout: Duration::from_secs(5),
        poll_interval: Duration::from_millis(20),
        max_poll_ticks: 50,
        reverify_interval: Duration::from_secs(6 * 3600),
        run_startup_check: false,
        hardware_override: Some(fixed_hw()),
    }
}

fn test_config(base_url: &str) -> LicenseConfig {
    LicenseConfig {
        supabase: Some(SupabaseConfig::for_test_http(base_url, "test-anon-key-pub").unwrap()),
        vietqr: VietQrConfig::default(),
    }
}

fn seed_file_session(store: &Arc<dyn SecretStore>, access: &str, refresh: Option<&str>) {
    let sess = StoredSession {
        access_token: access.to_string(),
        refresh_token: refresh.map(str::to_string),
        expires_at: Some(Utc::now().timestamp() + 3600),
        user: LicenseUser {
            id: String::from("u1"),
            email: String::from("u@example.com"),
        },
    };
    store
        .set(
            &SecretName::new("license_session").unwrap(),
            &serde_json::to_string(&sess).unwrap(),
        )
        .unwrap();
}

// ------------------------------------------------------------------- tests

#[test]
fn op_registry_groups_and_lanes_match_design() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    let svc =
        Arc::new(LicenseService::new(LicenseConfig::default(), store, test_options()).unwrap());
    let mut reg = Registry::with_builtin();
    svc.register_ops(&mut reg).unwrap();

    let expected = [
        ("license.status", Group::Read, Lane::Fast),
        ("license.stopPaymentPolling", Group::Effect, Lane::Fast),
        ("license.refresh", Group::Effect, Lane::Slow),
        ("license.plans", Group::Read, Lane::Slow),
        ("license.paymentStatus", Group::Read, Lane::Slow),
        ("license.signIn", Group::Effect, Lane::Slow),
        ("license.register", Group::Effect, Lane::Slow),
        ("license.signOut", Group::Effect, Lane::Slow),
        ("license.revokeDevice", Group::Effect, Lane::Slow),
        ("license.createPayment", Group::Effect, Lane::Slow),
    ];
    for (name, group, lane) in expected {
        let entry = reg.get(name).unwrap_or_else(|| panic!("missing op {name}"));
        assert_eq!(entry.group, group, "wrong group for {name}");
        assert_eq!(entry.lane, lane, "wrong lane for {name}");
    }
}

#[test]
fn status_is_strictly_read_only_and_rejects_refresh_flag() {
    let server = MockServer::start(|_| MockResp::empty(500));
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), store, test_options()).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    h.send(&json!({ "id": 1, "op": "license.status", "args": { "refresh": true } }));
    let r1 = h.wait_reply(1);
    assert_eq!(r1["err"]["code"], ERR_INVALID_REQUEST);

    h.send(&json!({ "id": 2, "op": "license.status", "args": {} }));
    let r2 = h.wait_reply(2);
    assert_eq!(r2["ok"]["configured"], true);
    assert_eq!(
        server.count(),
        0,
        "license.status must never make HTTP calls"
    );
    let _ = h.finish();
}

#[test]
fn auth_signin_persists_file_secret_0600_and_redacts_all_ndjson_lines() {
    let access_secret = "tok_access_secret_987654";
    let refresh_secret = "tok_refresh_secret_123456";
    let password_secret = "MyTopSecretPw!99";

    let server = MockServer::start(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/auth/v1/token?grant_type=password") => MockResp::json(
            200,
            json!({
                "access_token": access_secret,
                "refresh_token": refresh_secret,
                "expires_in": 3600,
                "user": { "id": "user-1", "email": "alice@example.com" }
            }),
        ),
        ("GET", "/auth/v1/user") => {
            assert_eq!(
                req.headers.get("authorization").map(String::as_str),
                Some("Bearer tok_access_secret_987654")
            );
            MockResp::json(200, json!({ "id": "user-1", "email": "alice@example.com" }))
        }
        ("POST", "/rest/v1/rpc/check_or_register_device") => MockResp::json(
            200,
            json!({
                "allowed": true,
                "reason": "existing_device",
                "device_id": "550e8400-e29b-41d4-a716-446655440001",
                "plan_id": "pro",
                "expires_at": "2027-12-31T00:00:00Z",
                "max_devices": 3
            }),
        ),
        ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(
            200,
            json!([{
                "id": "550e8400-e29b-41d4-a716-446655440001",
                "user_id": "user-1",
                "hardware_id": "HWID-1111-2222-3333-4444",
                "device_name": "test-host",
                "os_info": "linux (x86_64)",
                "status": "active",
                "last_active": "2026-12-13T00:00:00Z",
                "created_at": "2026-12-13T00:00:00Z"
            }]),
        ),
        ("POST", "/auth/v1/signup") => MockResp::json(200, json!({ "id": "user-2" })),
        ("POST", "/auth/v1/logout") => MockResp::empty(204),
        _ => MockResp::empty(404),
    });

    let dir = tempfile::tempdir().unwrap();
    let secrets_dir = dir.path().join("secrets");
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(secrets_dir.clone()));
    let svc = Arc::new(
        LicenseService::new(
            test_config(&server.base_url),
            Arc::clone(&store),
            test_options(),
        )
        .unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    h.send(&json!({
        "id": 1,
        "op": "license.signIn",
        "args": { "email": "alice@example.com", "password": password_secret }
    }));
    let r1 = h.wait_reply(1);
    assert_eq!(r1["ok"]["configured"], true);
    assert_eq!(r1["ok"]["verified"], true);
    assert_eq!(r1["ok"]["user"]["email"], "alice@example.com");
    assert_eq!(r1["ok"]["verification"]["reason"], "existing_device");
    assert_eq!(r1["ok"]["devices"].as_array().unwrap().len(), 1);

    let secret_path = secrets_dir.join("license_session.secret");
    assert!(secret_path.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&secret_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "license_session.secret must be mode 0600");
    }
    let stored = store
        .get(&SecretName::new("license_session").unwrap())
        .unwrap()
        .unwrap();
    let stored_json: Value = serde_json::from_str(stored.expose()).unwrap();
    assert_eq!(stored_json["access_token"], access_secret);
    assert_eq!(stored_json["refresh_token"], refresh_secret);

    h.send(&json!({ "id": 2, "op": "license.status", "args": {} }));
    let r2 = h.wait_reply(2);
    assert_eq!(r2["ok"]["verified"], true);
    assert_eq!(
        r2["ok"]["hardware"]["hardware_id"],
        "HWID-1111-2222-3333-4444"
    );

    h.send(&json!({
        "id": 3,
        "op": "license.register",
        "args": { "email": "new@example.com", "password": password_secret }
    }));
    let r3 = h.wait_reply(3);
    assert_eq!(r3["ok"]["ok"], true);
    assert_eq!(
        svc.current_snapshot().user.unwrap().email,
        "alice@example.com"
    );

    h.send(&json!({ "id": 4, "op": "license.signOut", "args": {} }));
    let r4 = h.wait_reply(4);
    assert_eq!(r4["ok"]["verified"], false);
    assert_eq!(r4["ok"]["verification"]["reason"], "unauthenticated");
    assert!(store
        .get(&SecretName::new("license_session").unwrap())
        .unwrap()
        .is_none());

    let all_lines = h.finish();
    assert!(all_lines
        .iter()
        .any(|l| l.contains(r#""event":"license-changed""#)));
    for line in &all_lines {
        assert!(!line.contains(access_secret), "access_token leaked: {line}");
        assert!(
            !line.contains(refresh_secret),
            "refresh_token leaked: {line}"
        );
        assert!(!line.contains(password_secret), "password leaked: {line}");
        assert!(
            !line.contains("test-anon-key-pub"),
            "anon_key leaked: {line}"
        );
    }
}

#[test]
fn token_refresh_on_401_persists_to_file_store_and_keeps_ram_on_env_store() {
    let user_calls = Arc::new(AtomicUsize::new(0));
    let user_calls_bg = Arc::clone(&user_calls);
    let server = MockServer::start(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/auth/v1/user") => {
            user_calls_bg.fetch_add(1, Ordering::SeqCst);
            if req.headers.get("authorization").map(String::as_str) == Some("Bearer tok_expired") {
                MockResp::json(401, json!({ "msg": "expired" }))
            } else if req.headers.get("authorization").map(String::as_str)
                == Some("Bearer tok_rotated")
            {
                MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
            } else {
                MockResp::empty(401)
            }
        }
        ("POST", "/auth/v1/token?grant_type=refresh_token") => {
            let v: Value = serde_json::from_str(&req.body).unwrap();
            assert_eq!(v["refresh_token"], "ref_old");
            MockResp::json(
                200,
                json!({
                    "access_token": "tok_rotated",
                    "refresh_token": "ref_rotated",
                    "expires_in": 3600,
                    "user": { "id": "u1", "email": "u@example.com" }
                }),
            )
        }
        ("POST", "/rest/v1/rpc/check_or_register_device") => {
            assert_eq!(
                req.headers.get("authorization").map(String::as_str),
                Some("Bearer tok_rotated")
            );
            MockResp::json(200, json!({ "allowed": true, "reason": "existing_device" }))
        }
        ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(200, json!([])),
        _ => MockResp::empty(404),
    });

    let initial_session = serde_json::to_string(&StoredSession {
        access_token: String::from("tok_expired"),
        refresh_token: Some(String::from("ref_old")),
        expires_at: Some(Utc::now().timestamp() + 3600),
        user: LicenseUser {
            id: String::from("u1"),
            email: String::from("u@example.com"),
        },
    })
    .unwrap();

    // Case A: FileSecretStore persists rotated tokens.
    let dir = tempfile::tempdir().unwrap();
    let file_store: Arc<dyn SecretStore> =
        Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    let name = SecretName::new("license_session").unwrap();
    file_store.set(&name, &initial_session).unwrap();

    let svc = Arc::new(
        LicenseService::new(
            test_config(&server.base_url),
            Arc::clone(&file_store),
            test_options(),
        )
        .unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());
    h.send(&json!({ "id": 1, "op": "license.refresh", "args": {} }));
    let r = h.wait_reply(1);
    assert_eq!(r["ok"]["verified"], true);
    let persisted = file_store.get(&name).unwrap().unwrap();
    let p_json: Value = serde_json::from_str(persisted.expose()).unwrap();
    assert_eq!(p_json["access_token"], "tok_rotated");
    assert_eq!(p_json["refresh_token"], "ref_rotated");
    let _ = h.finish();

    // Case B: Read-only EnvSecretStore succeeds in RAM without crashing on ReadOnly.
    let env_val = initial_session.clone();
    let env_store: Arc<dyn SecretStore> = Arc::new(EnvSecretStore::with_lookup(move |k| {
        (k == "RUSTSALE_SECRET_LICENSE_SESSION").then(|| OsString::from(env_val.clone()))
    }));
    let svc_env = Arc::new(
        LicenseService::new(test_config(&server.base_url), env_store, test_options()).unwrap(),
    );
    let h2 = EngineHarness::start(Arc::clone(&svc_env), dir.path().to_path_buf());
    h2.send(&json!({ "id": 10, "op": "license.refresh", "args": {} }));
    let r10 = h2.wait_reply(10);
    assert_eq!(r10["ok"]["verified"], true);

    let before = server.count();
    h2.send(&json!({ "id": 11, "op": "license.refresh", "args": {} }));
    let r11 = h2.wait_reply(11);
    assert_eq!(r11["ok"]["verified"], true);
    let new_reqs = &server.recorded()[before..];
    assert!(
        !new_reqs.iter().any(|r| r.path.contains("refresh_token")),
        "should reuse rotated in-RAM token: {new_reqs:?}"
    );
    let _ = h2.finish();
    assert!(user_calls.load(Ordering::SeqCst) >= 4);
}

#[test]
fn revoked_refresh_clears_secret_stops_polling_and_emits_unauthenticated() {
    let revoke = Arc::new(AtomicBool::new(false));
    let revoke_bg = Arc::clone(&revoke);
    let server = MockServer::start(move |req| {
        if revoke_bg.load(Ordering::SeqCst) {
            return MockResp::json(401, json!({ "msg": "revoked" }));
        }
        match (req.method.as_str(), req.path.as_str()) {
            ("POST", "/auth/v1/token?grant_type=password") => MockResp::json(
                200,
                json!({
                    "access_token": "tok_ok",
                    "refresh_token": "ref_ok",
                    "expires_in": 3600,
                    "user": { "id": "u1", "email": "u@example.com" }
                }),
            ),
            ("GET", "/auth/v1/user") => {
                MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
            }
            ("POST", "/rest/v1/rpc/check_or_register_device") => {
                MockResp::json(200, json!({ "allowed": true, "reason": "existing_device" }))
            }
            ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(200, json!([])),
            ("POST", "/rest/v1/payment_transactions") => {
                let body: Value = serde_json::from_str(&req.body).unwrap();
                MockResp::json(
                    201,
                    json!([{
                        "id": "pay-1",
                        "order_code": body["order_code"],
                        "user_id": "u1",
                        "amount": body["amount"],
                        "provider": "sepay",
                        "plan_id": "pro",
                        "duration_days": 30,
                        "status": "pending",
                        "qr_code_url": body["qr_code_url"],
                        "created_at": "2026-12-13T00:00:00Z"
                    }]),
                )
            }
            _ => MockResp::empty(404),
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    let mut opts = test_options();
    opts.poll_interval = Duration::from_secs(60);
    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), Arc::clone(&store), opts).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    h.send(&json!({ "id": 1, "op": "license.signIn", "args": { "email": "u@example.com", "password": "pw" } }));
    assert_eq!(h.wait_reply(1)["ok"]["verified"], true);

    h.send(&json!({ "id": 2, "op": "license.createPayment", "args": { "plan_id": "pro" } }));
    assert_eq!(h.wait_reply(2)["ok"]["polling"], true);

    revoke.store(true, Ordering::SeqCst);
    h.send(&json!({ "id": 3, "op": "license.refresh", "args": {} }));
    let r3 = h.wait_reply(3);
    assert_eq!(r3["ok"]["verified"], false);
    assert_eq!(r3["ok"]["polling"], false);
    assert_eq!(r3["ok"]["verification"]["reason"], "unauthenticated");
    assert!(store
        .get(&SecretName::new("license_session").unwrap())
        .unwrap()
        .is_none());

    let lines = h.finish();
    assert!(lines.iter().any(|l| {
        l.contains(r#""event":"license-changed""#) && l.contains(r#""reason":"unauthenticated""#)
    }));
}

#[test]
fn verification_fallback_covers_all_five_outcomes() {
    #[derive(Clone, Copy)]
    enum Mode {
        RegisterNew,
        Existing,
        Expired,
        LimitExceeded,
        Blocked,
    }
    let mode = Arc::new(Mutex::new(Mode::RegisterNew));
    let mode_bg = Arc::clone(&mode);

    let server = MockServer::start(move |req| {
        let cur = *mode_bg.lock().unwrap();
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/auth/v1/user") => {
                MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
            }
            ("POST", "/rest/v1/rpc/check_or_register_device") => {
                MockResp::json(404, json!({ "message": "rpc not found" }))
            }
            ("GET", p) if p.starts_with("/rest/v1/subscriptions?") => {
                let expires = match cur {
                    Mode::Expired => "2020-01-01T00:00:00Z",
                    _ => "2030-01-01T00:00:00Z",
                };
                let max_devices = match cur {
                    Mode::LimitExceeded => 1,
                    _ => 3,
                };
                MockResp::json(
                    200,
                    json!([{ "plan_id": "pro", "max_devices": max_devices, "expires_at": expires }]),
                )
            }
            ("GET", p) if p.starts_with("/rest/v1/user_devices?") => match cur {
                Mode::RegisterNew | Mode::Expired => MockResp::json(200, json!([])),
                Mode::Existing => MockResp::json(
                    200,
                    json!([{
                        "id": "550e8400-e29b-41d4-a716-446655440010",
                        "user_id": "u1",
                        "hardware_id": "HWID-1111-2222-3333-4444",
                        "status": "active"
                    }]),
                ),
                Mode::Blocked => MockResp::json(
                    200,
                    json!([{
                        "id": "550e8400-e29b-41d4-a716-446655440011",
                        "user_id": "u1",
                        "hardware_id": "HWID-1111-2222-3333-4444",
                        "status": "blocked"
                    }]),
                ),
                Mode::LimitExceeded => MockResp::json(
                    200,
                    json!([{
                        "id": "550e8400-e29b-41d4-a716-446655440012",
                        "user_id": "u1",
                        "hardware_id": "HWID-AAAA-BBBB-CCCC-DDDD",
                        "status": "active"
                    }]),
                ),
            },
            ("POST", "/rest/v1/user_devices") => MockResp::json(
                201,
                json!([{
                    "id": "550e8400-e29b-41d4-a716-446655440013",
                    "user_id": "u1",
                    "hardware_id": "HWID-1111-2222-3333-4444",
                    "status": "active"
                }]),
            ),
            _ => MockResp::empty(404),
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), store, test_options()).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    let cases = [
        (1, Mode::RegisterNew, true, "device_registered"),
        (2, Mode::Existing, true, "existing_device"),
        (3, Mode::Expired, false, "subscription_expired"),
        (4, Mode::LimitExceeded, false, "device_limit_exceeded"),
        (5, Mode::Blocked, false, "device_blocked"),
    ];
    for (id, m, allowed, reason) in cases {
        *mode.lock().unwrap() = m;
        h.send(&json!({ "id": id, "op": "license.refresh", "args": {} }));
        let r = h.wait_reply(id);
        assert_eq!(r["ok"]["verified"], allowed, "case {reason}: {r}");
        assert_eq!(
            r["ok"]["verification"]["reason"], reason,
            "case {reason}: {r}"
        );
    }
    let _ = h.finish();
}

#[test]
fn transient_500_preserves_verified_state_and_suppresses_noop_events() {
    let fail_500 = Arc::new(AtomicBool::new(false));
    let fail_bg = Arc::clone(&fail_500);
    let user_hits = Arc::new(AtomicUsize::new(0));
    let user_hits_srv = Arc::clone(&user_hits);

    let server = MockServer::start(move |req| {
        if req.path == "/auth/v1/user" {
            user_hits_srv.fetch_add(1, Ordering::SeqCst);
        }
        if fail_bg.load(Ordering::SeqCst) {
            return MockResp::json(500, json!({ "error": "upstream down" }));
        }
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/auth/v1/user") => {
                MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
            }
            ("POST", "/rest/v1/rpc/check_or_register_device") => {
                MockResp::json(200, json!({ "allowed": true, "reason": "existing_device" }))
            }
            ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(200, json!([])),
            _ => MockResp::empty(404),
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    let mut opts = test_options();
    opts.run_startup_check = true;
    opts.reverify_interval = Duration::from_millis(25);
    let svc = Arc::new(LicenseService::new(test_config(&server.base_url), store, opts).unwrap());
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    // Wait for startup check + at least 2 identical periodic re-checks (Toro #7 no-op suppression).
    let deadline = Instant::now() + Duration::from_secs(3);
    while user_hits.load(Ordering::SeqCst) < 3 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(user_hits.load(Ordering::SeqCst) >= 3);
    let change_events_before = h
        .out
        .lines()
        .iter()
        .filter(|l| l.contains(r#""event":"license-changed""#))
        .count();
    assert_eq!(
        change_events_before, 1,
        "identical periodic re-checks must not spam license-changed events"
    );

    // Flip server to 500 -> both periodic Q3 re-check and explicit refresh keep verified=true.
    fail_500.store(true, Ordering::SeqCst);
    let hits_before_500 = user_hits.load(Ordering::SeqCst);
    let deadline = Instant::now() + Duration::from_secs(2);
    while user_hits.load(Ordering::SeqCst) < hits_before_500 + 2 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }

    h.send(&json!({ "id": 1, "op": "license.refresh", "args": {} }));
    let r1 = h.wait_reply(1);
    assert_eq!(r1["ok"]["verified"], true);
    assert_eq!(r1["ok"]["verification"]["reason"], "existing_device");
    let _ = h.finish();
}

#[test]
fn revoke_device_validates_id_filters_user_and_handles_not_found() {
    let valid_id = "550e8400-e29b-41d4-a716-446655440002";
    let missing_id = "550e8400-e29b-41d4-a716-446655440099";
    let deleted = Arc::new(AtomicBool::new(false));
    let deleted_bg = Arc::clone(&deleted);

    let server = MockServer::start(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("DELETE", p) if p == format!("/rest/v1/user_devices?id=eq.{valid_id}&user_id=eq.u1") => {
            deleted_bg.store(true, Ordering::SeqCst);
            MockResp::json(200, json!([{ "id": valid_id }]))
        }
        ("DELETE", p) if p == format!("/rest/v1/user_devices?id=eq.{missing_id}&user_id=eq.u1") => {
            MockResp::json(200, json!([]))
        }
        ("GET", "/auth/v1/user") => {
            MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
        }
        ("POST", "/rest/v1/rpc/check_or_register_device") => {
            MockResp::json(200, json!({ "allowed": true, "reason": "existing_device" }))
        }
        ("GET", p) if p.starts_with("/rest/v1/user_devices?") => {
            if deleted_bg.load(Ordering::SeqCst) {
                MockResp::json(200, json!([]))
            } else {
                MockResp::json(
                    200,
                    json!([{ "id": valid_id, "user_id": "u1", "hardware_id": "H2", "status": "active" }]),
                )
            }
        }
        _ => MockResp::empty(404),
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), store, test_options()).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    // Crafted PostgREST filter injection is rejected with -100 before any HTTP request.
    h.send(&json!({
        "id": 1,
        "op": "license.revokeDevice",
        "args": { "device_id": "550e8400&user_id=neq.0" }
    }));
    assert_eq!(h.wait_reply(1)["err"]["code"], ERR_INVALID_REQUEST);
    assert_eq!(server.count(), 0);

    h.send(&json!({
        "id": 2,
        "op": "license.revokeDevice",
        "args": { "device_id": valid_id }
    }));
    let r2 = h.wait_reply(2);
    assert_eq!(r2["ok"]["verified"], true);
    assert_eq!(r2["ok"]["devices"].as_array().unwrap().len(), 0);

    h.send(&json!({
        "id": 3,
        "op": "license.revokeDevice",
        "args": { "device_id": missing_id }
    }));
    let r3 = h.wait_reply(3);
    assert_eq!(r3["err"]["code"], ERR_LICENSE_DEVICE_NOT_FOUND);
    assert_eq!(r3["err"]["message"], CODE_LICENSE_DEVICE_NOT_FOUND);
    let _ = h.finish();
}

#[test]
fn plans_online_vs_fallback_and_unconfigured_zero_http() {
    let fail_plans = Arc::new(AtomicBool::new(false));
    let fail_bg = Arc::clone(&fail_plans);
    let server = MockServer::start(move |req| {
        if req.path.starts_with("/rest/v1/subscription_plans?") {
            if fail_bg.load(Ordering::SeqCst) {
                return MockResp::empty(500);
            }
            return MockResp::json(
                200,
                json!([{
                    "id": "custom_pro",
                    "name": "Custom PRO",
                    "price": 250000,
                    "duration_days": 60,
                    "max_devices": 5,
                    "description": "Custom",
                    "is_active": true,
                    "sort_order": 1
                }]),
            );
        }
        MockResp::empty(404)
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    let svc = Arc::new(
        LicenseService::new(
            test_config(&server.base_url),
            Arc::clone(&store),
            test_options(),
        )
        .unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    h.send(&json!({ "id": 1, "op": "license.plans", "args": {} }));
    let r1 = h.wait_reply(1);
    assert_eq!(r1["ok"]["fallback"], false);
    assert_eq!(r1["ok"]["plans"][0]["id"], "custom_pro");

    fail_plans.store(true, Ordering::SeqCst);
    h.send(&json!({ "id": 2, "op": "license.plans", "args": {} }));
    let r2 = h.wait_reply(2);
    assert_eq!(r2["ok"]["fallback"], true);
    assert_eq!(r2["ok"]["plans"].as_array().unwrap().len(), 2);
    let _ = h.finish();

    let zero_server = MockServer::start(|_| MockResp::empty(500));
    let svc_unconf =
        Arc::new(LicenseService::new(LicenseConfig::default(), store, test_options()).unwrap());
    let h2 = EngineHarness::start(Arc::clone(&svc_unconf), dir.path().to_path_buf());

    h2.send(&json!({ "id": 10, "op": "license.status", "args": {} }));
    let r10 = h2.wait_reply(10);
    assert_eq!(r10["ok"]["configured"], false);
    assert_eq!(r10["ok"]["verification"]["reason"], "unconfigured");

    h2.send(&json!({ "id": 11, "op": "license.plans", "args": {} }));
    let r11 = h2.wait_reply(11);
    assert_eq!(r11["ok"]["fallback"], true);

    h2.send(&json!({ "id": 12, "op": "license.signIn", "args": { "email": "a@b.c", "password": "pw" } }));
    let r12 = h2.wait_reply(12);
    assert_eq!(r12["err"]["code"], ERR_LICENSE_UNCONFIGURED);
    assert_eq!(r12["err"]["message"], CODE_LICENSE_UNCONFIGURED);

    let _ = h2.finish();
    assert_eq!(zero_server.count(), 0);
}

#[test]
fn payment_polling_lifecycle_epoch_cancellation_user_filter_and_ping_under_50ms() {
    let poll_count = Arc::new(AtomicUsize::new(0));
    let poll_count_bg = Arc::clone(&poll_count);
    let mode = Arc::new(Mutex::new("complete_after_2"));
    let mode_bg = Arc::clone(&mode);

    let server = MockServer::start(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/rest/v1/payment_transactions") => {
            let body: Value = serde_json::from_str(&req.body).unwrap();
            MockResp::json(
                201,
                json!([{
                    "id": "pay-id",
                    "order_code": body["order_code"],
                    "user_id": "u1",
                    "amount": body["amount"],
                    "provider": "sepay",
                    "plan_id": body["plan_id"],
                    "duration_days": body["duration_days"],
                    "status": "pending",
                    "qr_code_url": body["qr_code_url"],
                    "created_at": "2026-12-13T00:00:00Z"
                }]),
            )
        }
        ("GET", p) if p.starts_with("/rest/v1/payment_transactions?order_code=eq.") => {
            assert!(
                p.contains("&user_id=eq.u1&select=*"),
                "payment lookup must filter by signed-in user_id: {p}"
            );
            let code_str = p
                .trim_start_matches("/rest/v1/payment_transactions?order_code=eq.")
                .split('&')
                .next()
                .unwrap();
            let order_code: u64 = code_str.parse().unwrap();
            let n = poll_count_bg.fetch_add(1, Ordering::SeqCst) + 1;
            let status = match *mode_bg.lock().unwrap() {
                "complete_after_2" => {
                    if n >= 2 {
                        "completed"
                    } else {
                        "pending"
                    }
                }
                "failed" => "failed",
                "canceled" => "canceled",
                _ => "pending",
            };
            MockResp::json(
                200,
                json!([{
                    "id": "pay-id",
                    "order_code": order_code,
                    "user_id": "u1",
                    "amount": 199000,
                    "provider": "sepay",
                    "plan_id": "pro",
                    "duration_days": 30,
                    "status": status,
                    "qr_code_url": "https://img.vietqr.io/image/ICB-101874355801-compact2.png",
                    "created_at": "2026-12-13T00:00:00Z"
                }]),
            )
        }
        ("GET", "/auth/v1/user") => {
            MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
        }
        ("POST", "/rest/v1/rpc/check_or_register_device") => MockResp::json(
            200,
            json!({
                "allowed": true,
                "reason": "existing_device",
                "plan_id": "pro",
                "expires_at": "2027-01-13T00:00:00Z",
                "max_devices": 3
            }),
        ),
        ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(200, json!([])),
        _ => MockResp::empty(404),
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), store, test_options()).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    // 1. Create payment -> pending -> completed -> emits payment-updated + license-changed.
    h.send(&json!({ "id": 1, "op": "license.createPayment", "args": { "plan_id": "pro" } }));
    let r1 = h.wait_reply(1);
    assert_eq!(r1["ok"]["polling"], true);
    let qr = r1["ok"]["transaction"]["qr_code_url"].as_str().unwrap();
    assert!(qr.starts_with("https://img.vietqr.io/image/ICB-101874355801-compact2.png?"));
    assert!(!qr.contains("data:image"));

    let t0 = Instant::now();
    h.send(&json!({ "id": 2, "op": "ping" }));
    let r2 = h.wait_reply(2);
    let ping_elapsed = t0.elapsed();
    assert_eq!(r2["ok"], "pong");
    assert!(
        ping_elapsed < Duration::from_millis(50),
        "ping took {ping_elapsed:?} during payment polling"
    );

    let lines = h.out.wait_for(|ls| {
        ls.iter().any(|l| {
            l.contains(r#""event":"license-payment-updated""#)
                && l.contains(r#""status":"completed""#)
                && l.contains(r#""polling":false"#)
        }) && ls
            .iter()
            .any(|l| l.contains(r#""event":"license-changed""#) && l.contains(r#""verified":true"#))
    });
    assert!(lines
        .iter()
        .any(|l| l.contains(r#""transfer_memo":"RS SEVQR TKPRS "#)));
    assert!(!svc.current_snapshot().polling);

    // 2. Failed and canceled payments stop polling cleanly.
    for terminal in ["failed", "canceled"] {
        *mode.lock().unwrap() = terminal;
        let req_id = if terminal == "failed" { 3 } else { 30 };
        h.send(
            &json!({ "id": req_id, "op": "license.createPayment", "args": { "plan_id": "pro" } }),
        );
        assert_eq!(h.wait_reply(req_id)["ok"]["polling"], true);
        let expect_status = format!(r#""status":"{terminal}""#);
        let _ = h.out.wait_for(|ls| {
            ls.iter().any(|l| {
                l.contains(r#""event":"license-payment-updated""#)
                    && l.contains(&expect_status)
                    && l.contains(r#""polling":false"#)
            })
        });
        assert!(!svc.current_snapshot().polling);
    }

    // 3. Second createPayment cancels old epoch, and stopPaymentPolling cancels active payment.
    *mode.lock().unwrap() = "stay_pending";
    h.send(&json!({ "id": 4, "op": "license.createPayment", "args": { "plan_id": "pro" } }));
    let first_code = h.wait_reply(4)["ok"]["transaction"]["order_code"]
        .as_u64()
        .unwrap();
    h.send(&json!({ "id": 5, "op": "license.createPayment", "args": { "plan_id": "enterprise" } }));
    let second_code = h.wait_reply(5)["ok"]["transaction"]["order_code"]
        .as_u64()
        .unwrap();
    assert_ne!(first_code, second_code);

    h.send(
        &json!({ "id": 6, "op": "license.stopPaymentPolling", "args": { "cancel_order": true } }),
    );
    assert_eq!(h.wait_reply(6)["ok"]["stopped"], true);

    h.send(&json!({ "id": 7, "op": "license.paymentStatus", "args": {} }));
    let r7 = h.wait_reply(7);
    assert!(r7["ok"]["transaction"].is_null());
    assert_eq!(r7["ok"]["polling"], false);

    // Non-integer / zero order_code is rejected with -100.
    h.send(
        &json!({ "id": 80, "op": "license.paymentStatus", "args": { "order_code": "123&x=1" } }),
    );
    assert_eq!(h.wait_reply(80)["err"]["code"], ERR_INVALID_REQUEST);
    h.send(&json!({ "id": 81, "op": "license.paymentStatus", "args": { "order_code": 0 } }));
    assert_eq!(h.wait_reply(81)["err"]["code"], ERR_INVALID_REQUEST);

    // One-shot paymentStatus with explicit integer order_code works.
    h.send(
        &json!({ "id": 8, "op": "license.paymentStatus", "args": { "order_code": second_code } }),
    );
    let r8 = h.wait_reply(8);
    assert_eq!(r8["ok"]["transaction"]["order_code"], second_code);

    let _ = h.finish();
}

#[test]
fn stop_payment_polling_and_stdin_eof_cancel_long_poll_immediately_without_leaks() {
    let server = MockServer::start(|req| match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/rest/v1/payment_transactions") => {
            let body: Value = serde_json::from_str(&req.body).unwrap();
            MockResp::json(
                201,
                json!([{
                    "id": "pay-long",
                    "order_code": body["order_code"],
                    "user_id": "u1",
                    "amount": body["amount"],
                    "provider": "sepay",
                    "plan_id": "pro",
                    "duration_days": 30,
                    "status": "pending",
                    "qr_code_url": body["qr_code_url"],
                    "created_at": "2026-12-13T00:00:00Z"
                }]),
            )
        }
        _ => MockResp::empty(200),
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    // Long 30 s poll interval proves cancellation wakes immediately (no blind sleep).
    let mut opts = test_options();
    opts.poll_interval = Duration::from_secs(30);
    opts.reverify_interval = Duration::from_secs(6 * 3600);
    let svc = Arc::new(LicenseService::new(test_config(&server.base_url), store, opts).unwrap());
    let lock = EngineLock::acquire(dir.path()).unwrap();
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    // 1. Start 30 s poller, cancel via license.stopPaymentPolling -> task exits < 200 ms.
    h.send(&json!({ "id": 1, "op": "license.createPayment", "args": { "plan_id": "pro" } }));
    assert_eq!(h.wait_reply(1)["ok"]["polling"], true);
    assert_eq!(svc.active_poll_tasks(), 1);

    let t0 = Instant::now();
    h.send(
        &json!({ "id": 2, "op": "license.stopPaymentPolling", "args": { "cancel_order": true } }),
    );
    assert_eq!(h.wait_reply(2)["ok"]["stopped"], true);
    let deadline = Instant::now() + Duration::from_millis(500);
    while svc.active_poll_tasks() > 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(
        svc.active_poll_tasks(),
        0,
        "poll task leaked after stopPaymentPolling"
    );
    assert!(
        t0.elapsed() < Duration::from_millis(500),
        "stopPaymentPolling waited on sleep: {:?}",
        t0.elapsed()
    );

    // 2. Start another 30 s poller, close stdin EOF -> engine exits immediately, 0 tasks leaked.
    h.send(&json!({ "id": 3, "op": "license.createPayment", "args": { "plan_id": "pro" } }));
    assert_eq!(h.wait_reply(3)["ok"]["polling"], true);
    assert_eq!(svc.active_poll_tasks(), 1);
    let reqs_before_eof = server.count();

    let eof_start = Instant::now();
    let _ = h.finish();
    let eof_elapsed = eof_start.elapsed();
    assert!(
        eof_elapsed < Duration::from_millis(500),
        "stdin EOF blocked on payment poll sleep: {eof_elapsed:?}"
    );
    assert_eq!(
        svc.active_poll_tasks(),
        0,
        "poll task leaked after stdin EOF"
    );
    assert_eq!(
        server.count(),
        reqs_before_eof,
        "no polls may fire after stdin EOF"
    );

    // Dropping lock allows immediate re-acquire (no leaked lock held by background task).
    drop(lock);
    let _reacquired = EngineLock::acquire(dir.path()).unwrap();
}

#[test]
fn concurrent_refresh_returns_busy_without_piling_up_tasks() {
    let entered = Arc::new(AtomicBool::new(false));
    let release = Arc::new(AtomicBool::new(false));
    let entered_bg = Arc::clone(&entered);
    let release_bg = Arc::clone(&release);

    let server = MockServer::start(move |req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/auth/v1/user") => {
            entered_bg.store(true, Ordering::SeqCst);
            let end = Instant::now() + Duration::from_secs(3);
            while !release_bg.load(Ordering::SeqCst) && Instant::now() < end {
                thread::sleep(Duration::from_millis(5));
            }
            MockResp::json(200, json!({ "id": "u1", "email": "u@example.com" }))
        }
        ("POST", "/rest/v1/rpc/check_or_register_device") => {
            MockResp::json(200, json!({ "allowed": true, "reason": "existing_device" }))
        }
        ("GET", p) if p.starts_with("/rest/v1/user_devices?") => MockResp::json(200, json!([])),
        _ => MockResp::empty(404),
    });

    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn SecretStore> = Arc::new(FileSecretStore::new(dir.path().join("secrets")));
    seed_file_session(&store, "tok", None);

    let svc = Arc::new(
        LicenseService::new(test_config(&server.base_url), store, test_options()).unwrap(),
    );
    let h = EngineHarness::start(Arc::clone(&svc), dir.path().to_path_buf());

    h.send(&json!({ "id": 1, "op": "license.refresh", "args": {} }));
    let wait_end = Instant::now() + Duration::from_secs(3);
    while !entered.load(Ordering::SeqCst) && Instant::now() < wait_end {
        thread::sleep(Duration::from_millis(5));
    }
    assert!(entered.load(Ordering::SeqCst));

    // Second concurrent refresh gets ERR_BUSY (-108) immediately while first is in flight.
    h.send(&json!({ "id": 2, "op": "license.refresh", "args": {} }));
    let r2 = h.wait_reply(2);
    assert_eq!(r2["err"]["code"], ERR_BUSY);

    // Fast-lane license.status still answers immediately while refresh is in flight.
    h.send(&json!({ "id": 3, "op": "license.status", "args": {} }));
    let r3 = h.wait_reply(3);
    assert_eq!(r3["ok"]["configured"], true);

    release.store(true, Ordering::SeqCst);
    assert_eq!(h.wait_reply(1)["ok"]["verified"], true);
    let _ = h.finish();
}

#[test]
fn security_negative_redirect_refused_and_oversize_body_rejected() {
    let server = MockServer::start(|req| match req.path.as_str() {
        "/redirect" => MockResp::redirect("https://evil.example/steal"),
        "/oversize-cl" => MockResp {
            status: 200,
            reason: "OK",
            headers: vec![(
                String::from("Content-Type"),
                String::from("application/json"),
            )],
            body: vec![b'a'; MAX_HTTP_BODY_BYTES + 64],
            omit_content_length: false,
        },
        "/oversize-stream" => MockResp {
            status: 200,
            reason: "OK",
            headers: vec![(
                String::from("Content-Type"),
                String::from("application/json"),
            )],
            body: vec![b'b'; MAX_HTTP_BODY_BYTES + 64],
            omit_content_length: true,
        },
        _ => MockResp::empty(404),
    });

    assert_eq!(
        SupabaseConfig::validate(&server.base_url, "sb_publishable_valid"),
        Err(ConfigError::NonHttpsUrl)
    );

    let cfg = SupabaseConfig::for_test_http(&server.base_url, "test-key").unwrap();
    let client = SupabaseHttpClient::new(cfg, Duration::from_secs(5)).unwrap();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let r = client.send(Method::GET, "/redirect", None, None, &[]).await;
        assert_eq!(r.unwrap_err(), HttpError::RedirectRefused(302));

        let r2 = client
            .send(Method::GET, "/oversize-cl", None, None, &[])
            .await;
        assert_eq!(r2.unwrap_err(), HttpError::BodyTooLarge);

        let r3 = client
            .send(Method::GET, "/oversize-stream", None, None, &[])
            .await;
        assert_eq!(r3.unwrap_err(), HttpError::BodyTooLarge);
    });
    assert_eq!(server.count(), 3);
}
