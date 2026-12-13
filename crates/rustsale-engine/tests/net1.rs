//! NET-1 ops against a mock HTTP server on 127.0.0.1 (RS-V4 #232). No test touches the internet.
//!
//! The engine runs in-process through `serve`; the mock plays Meta Graph and GeoNames.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rustsale_engine::net1::facebook::Credentials;
use rustsale_engine::net1::guard::{Endpoints, Guard, Limits, NetError};
use rustsale_engine::net1::{register_ops, Net1Config};
use rustsale_engine::{serve, Config, Registry};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, Once};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

// ---- mock HTTP server ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct Req {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: String,
}

enum Body {
    Bytes(Vec<u8>),
    /// `chunks` pieces of `chunk` with `delay` between them; `declared` is the Content-Length to announce.
    Trickle {
        chunk: Vec<u8>,
        chunks: usize,
        delay: Duration,
        declared: Option<usize>,
    },
}

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: Body,
}

impl Resp {
    fn json(status: u16, body: &str) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".to_string(), "application/json".to_string())],
            body: Body::Bytes(body.as_bytes().to_vec()),
        }
    }
    fn bytes(status: u16, body: &[u8]) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Body::Bytes(body.to_vec()),
        }
    }
}

struct Mock {
    base: String,
    log: Arc<Mutex<Vec<Req>>>,
}

impl Mock {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(&Req) -> Resp + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let log: Arc<Mutex<Vec<Req>>> = Arc::default();
        let handler = Arc::new(handler);
        let log2 = Arc::clone(&log);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let handler = Arc::clone(&handler);
                let log = Arc::clone(&log2);
                thread::spawn(move || {
                    let _ = serve_one(stream, &*handler, &log);
                });
            }
        });
        Self { base, log }
    }

    fn requests(&self) -> Vec<Req> {
        self.log.lock().unwrap().clone()
    }
}

fn serve_one(
    stream: TcpStream,
    handler: &(dyn Fn(&Req) -> Resp + Send + Sync),
    log: &Mutex<Vec<Req>>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let target = parts.next().unwrap_or_default().to_string();
    let mut headers = HashMap::new();
    loop {
        let mut h = String::new();
        reader.read_line(&mut h)?;
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let req = Req {
        method,
        target,
        headers,
        body: String::from_utf8_lossy(&body).into_owned(),
    };
    log.lock().unwrap().push(req.clone());
    let resp = handler(&req);

    let mut out = stream;
    let mut head = format!("HTTP/1.1 {} X\r\nConnection: close\r\n", resp.status);
    for (k, v) in &resp.headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    match resp.body {
        Body::Bytes(bytes) => {
            head.push_str(&format!("Content-Length: {}\r\n\r\n", bytes.len()));
            out.write_all(head.as_bytes())?;
            out.write_all(&bytes)?;
        }
        Body::Trickle {
            chunk,
            chunks,
            delay,
            declared,
        } => {
            if let Some(n) = declared {
                head.push_str(&format!("Content-Length: {n}\r\n"));
            }
            head.push_str("\r\n");
            out.write_all(head.as_bytes())?;
            for _ in 0..chunks {
                out.write_all(&chunk)?;
                out.flush()?;
                thread::sleep(delay);
            }
        }
    }
    out.flush()
}

// ---- in-process engine --------------------------------------------------------------------------

struct ChanReader {
    rx: Receiver<Vec<u8>>,
    buf: Vec<u8>,
    pos: usize,
}

impl Read for ChanReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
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
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Engine {
    tx: Option<Sender<Vec<u8>>>,
    out: SharedOut,
    join: Option<JoinHandle<()>>,
    _dir: tempfile::TempDir,
    data_dir: PathBuf,
    next_id: u64,
}

impl Engine {
    fn start(config: Net1Config) -> Self {
        init_secret_store();
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_path_buf();
        let mut registry = Registry::with_builtin();
        register_ops(&mut registry, config).unwrap();
        let (tx, rx) = mpsc::channel();
        let out = SharedOut::default();
        let out2 = out.clone();
        let dd = data_dir.clone();
        let join = thread::spawn(move || {
            let input = BufReader::new(ChanReader {
                rx,
                buf: Vec::new(),
                pos: 0,
            });
            let _ = serve(&registry, dd, &Config::default(), input, out2);
        });
        Self {
            tx: Some(tx),
            out,
            join: Some(join),
            _dir: dir,
            data_dir,
            next_id: 1,
        }
    }

    /// Sends one request and returns its id.
    fn send(&mut self, op: &str, args: &str) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let line = format!("{{\"id\":{id},\"op\":\"{op}\",\"args\":{args}}}\n");
        self.tx.as_ref().unwrap().send(line.into_bytes()).unwrap();
        id
    }

    fn lines(&self) -> Vec<Value> {
        let text = String::from_utf8_lossy(&self.out.0.lock().unwrap()).into_owned();
        text.lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    fn raw_output(&self) -> String {
        String::from_utf8_lossy(&self.out.0.lock().unwrap()).into_owned()
    }

    fn reply(&self, id: u64, within: Duration) -> Value {
        let deadline = Instant::now() + within;
        loop {
            if let Some(v) = self.lines().into_iter().find(|v| v["id"] == id) {
                return v;
            }
            assert!(Instant::now() < deadline, "no reply for id {id}");
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn call(&mut self, op: &str, args: &str) -> Value {
        let id = self.send(op, args);
        self.reply(id, Duration::from_secs(20))
    }

    fn events(&self, name: &str) -> Vec<Value> {
        self.lines()
            .into_iter()
            .filter(|v| v["event"] == name)
            .collect()
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.tx = None;
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

/// The vault key lives in the process secret store; give the test process a private one.
fn init_secret_store() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let dir = std::env::temp_dir().join(format!("rustsale-net1-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("RUSTSALE_DATA_DIR", &dir);
        let store = rustsale_core::secret_store::FileSecretStore::new(dir.join("secrets"));
        let _ = rustsale_core::secret_store::init_process_store(Arc::new(store));
    });
}

/// Events are written after replies, so poll instead of reading right after a reply.
fn wait_until(what: &str, f: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn phases(e: &Engine) -> Vec<String> {
    e.events("catalog-progress")
        .iter()
        .filter_map(|v| v["data"]["phase"].as_str().map(String::from))
        .collect()
}

fn no_creds() -> Credentials {
    Credentials::default()
}

fn has_param(target: &str, key: &str) -> bool {
    target
        .split_once('?')
        .map(|(_, q)| q.split('&').any(|p| p.split('=').next() == Some(key)))
        .unwrap_or(false)
}

// ---- Facebook -----------------------------------------------------------------------------------

const PAGE_TOKEN: &str = "PAGE_TOKEN_SECRET_111";
const USER_TOKEN: &str = "USER_TOKEN_SECRET_AAA";

fn graph_mock() -> Mock {
    Mock::start(|req| {
        let path = req.target.split('?').next().unwrap_or_default();
        match path {
            "/v26.0/me/permissions" => Resp::json(
                200,
                r#"{"data":[{"permission":"pages_show_list","status":"granted"},{"permission":"pages_messaging","status":"granted"},{"permission":"pages_read_engagement","status":"declined"}]}"#,
            ),
            "/v26.0/me/accounts" if !has_param(&req.target, "after") => {
                let base = format!(
                    "http://{}",
                    req.headers.get("host").cloned().unwrap_or_default()
                );
                Resp::json(
                    200,
                    &format!(
                        r#"{{"data":[{{"id":"111","name":"Shop A","access_token":"{PAGE_TOKEN}","category":"Retail","tasks":["MESSAGING","MANAGE"],"picture":{{"data":{{"url":"https://img.example/a.png"}}}}}}],"paging":{{"next":"{base}/v26.0/me/accounts?after=2&access_token={USER_TOKEN}&client_secret=zzz"}}}}"#
                    ),
                )
            }
            "/v26.0/me/accounts" => Resp::json(
                200,
                r#"{"data":[{"id":"222","name":"Shop B","access_token":"PAGE_TOKEN_B","category":"Cafe","tasks":["ANALYZE"]}]}"#,
            ),
            "/v26.0/me" => Resp::json(200, r#"{"id":"111","name":"Shop A","category":"Retail"}"#),
            _ => Resp::json(404, r#"{"error":{"message":"nope","code":100}}"#),
        }
    })
}

#[test]
fn discover_pages_returns_handles_never_the_page_token_and_strips_secrets_from_next_links() {
    let mock = graph_mock();
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let reply = e.call(
        "facebook.discoverPages",
        &format!(r#"{{"token":"{USER_TOKEN}"}}"#),
    );
    let pages = reply["ok"]["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2, "{reply}");
    assert_eq!(pages[0]["id"], "111");
    assert_eq!(pages[0]["category"], "Retail");
    assert_eq!(pages[0]["avatarUrl"], "https://img.example/a.png");
    // tasks MESSAGING+MANAGE, intersected with the granted app permissions (pages_messaging only here)
    assert_eq!(
        pages[0]["permissions"],
        serde_json::json!(["pages_show_list", "pages_messaging"])
    );
    let r0 = pages[0]["pageRef"].as_str().unwrap();
    let r1 = pages[1]["pageRef"].as_str().unwrap();
    assert!(r0.starts_with("pr_") && r0.len() == 35 && r0 != r1);
    assert!(
        reply["ok"]["notice"].is_string(),
        "no exchange: expiry warning"
    );

    // The Page token and the user token never appear on stdout.
    let raw = e.raw_output();
    assert!(
        !raw.contains(PAGE_TOKEN) && !raw.contains("PAGE_TOKEN_B"),
        "{raw}"
    );
    assert!(!raw.contains(USER_TOKEN), "{raw}");

    let reqs = mock.requests();
    // The token travels in the header, never in a URL.
    assert!(reqs
        .iter()
        .all(|r| !r.target.contains(USER_TOKEN) && !r.target.contains("zzz")));
    let want = format!("Bearer {USER_TOKEN}");
    assert!(reqs.iter().filter(|r| r.method == "GET").all(|r| r
        .headers
        .get("authorization")
        .map(String::as_str)
        == Some(want.as_str())));
    // The next link was followed with access_token / client_secret stripped.
    let second = reqs
        .iter()
        .find(|r| r.target.contains("after=2"))
        .expect("second page requested");
    assert!(
        !has_param(&second.target, "access_token") && !has_param(&second.target, "client_secret")
    );
}

#[test]
fn discover_exchanges_the_token_with_the_engine_held_secret_and_skips_the_warning() {
    let mock = Mock::start(|req| {
        let path = req.target.split('?').next().unwrap_or_default();
        match (req.method.as_str(), path) {
            ("POST", "/v26.0/oauth/access_token") => Resp::json(
                200,
                r#"{"access_token":"LONG_LIVED_TOKEN","token_type":"bearer"}"#,
            ),
            (_, "/v26.0/me/permissions") => Resp::json(200, r#"{"data":[]}"#),
            (_, "/v26.0/me/accounts") => Resp::json(
                200,
                r#"{"data":[{"id":"111","name":"Shop A","access_token":"PT","category":"Retail","tasks":["MESSAGING"]}]}"#,
            ),
            _ => Resp::json(404, "{}"),
        }
    });
    let mut e = Engine::start(Net1Config::loopback(
        &mock.base,
        Credentials {
            app_id: Some("APPID1".to_string()),
            app_secret: Some("APP_SECRET_XYZ".to_string()),
        },
    ));
    let reply = e.call(
        "facebook.discoverPages",
        &format!(r#"{{"token":"{USER_TOKEN}"}}"#),
    );
    assert!(reply["ok"]["notice"].is_null(), "{reply}");
    let reqs = mock.requests();
    let post = reqs.iter().find(|r| r.method == "POST").unwrap();
    assert!(post.body.contains("client_secret=APP_SECRET_XYZ"));
    assert!(post.body.contains("grant_type=fb_exchange_token"));
    // Later calls use the long-lived token.
    let accounts = reqs
        .iter()
        .find(|r| r.target.starts_with("/v26.0/me/accounts"))
        .unwrap();
    assert_eq!(
        accounts.headers.get("authorization").map(String::as_str),
        Some("Bearer LONG_LIVED_TOKEN")
    );
    let raw = e.raw_output();
    assert!(
        !raw.contains("APP_SECRET_XYZ") && !raw.contains("LONG_LIVED_TOKEN"),
        "{raw}"
    );
}

#[test]
fn a_wrong_token_is_112_a_throttled_one_is_111_and_no_error_leaks_the_token() {
    let mock = Mock::start(|req| {
        if req.headers.get("authorization").map(String::as_str) == Some("Bearer THROTTLED_TOK") {
            Resp::json(
                403,
                r#"{"error":{"message":"rate limit THROTTLED_TOK","code":4}}"#,
            )
        } else {
            Resp::json(
                400,
                r#"{"error":{"message":"Invalid OAuth access token WRONG_TOK_123","code":190}}"#,
            )
        }
    });
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let wrong = e.call("facebook.discoverPages", r#"{"token":"WRONG_TOK_123"}"#);
    assert_eq!(wrong["err"]["code"], -112, "{wrong}");
    let throttled = e.call("facebook.discoverPages", r#"{"token":"THROTTLED_TOK"}"#);
    assert_eq!(throttled["err"]["code"], -111, "{throttled}");
    let empty = e.call("facebook.discoverPages", r#"{"token":"   "}"#);
    assert_eq!(empty["err"]["code"], -112);
    let raw = e.raw_output();
    assert!(
        !raw.contains("WRONG_TOK_123") && !raw.contains("THROTTLED_TOK"),
        "{raw}"
    );
}

#[test]
fn bad_arguments_are_100_and_the_error_does_not_echo_the_value() {
    let mock = graph_mock();
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let r = e.call(
        "facebook.discoverPages",
        r#"{"token":"SECRET_VALUE","extra":1}"#,
    );
    assert_eq!(r["err"]["code"], -100);
    assert!(!r.to_string().contains("SECRET_VALUE"));
    let r = e.call("facebook.saveAccount", r#"{"page_ref":"x"}"#);
    assert_eq!(r["err"]["code"], -100);
}

#[test]
fn save_account_needs_a_live_handle_verifies_with_meta_and_stores_the_page() {
    let mock = graph_mock();
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let unknown = e.call(
        "facebook.saveAccount",
        r#"{"pageRef":"pr_00000000000000000000000000000000"}"#,
    );
    assert_eq!(unknown["err"]["code"], -110, "{unknown}");

    let found = e.call(
        "facebook.discoverPages",
        &format!(r#"{{"token":"{USER_TOKEN}"}}"#),
    );
    let page_ref = found["ok"]["pages"][0]["pageRef"]
        .as_str()
        .unwrap()
        .to_string();
    let saved = e.call(
        "facebook.saveAccount",
        &format!(r#"{{"pageRef":"{page_ref}","pageName":"  Shop A VN  "}}"#),
    );
    assert_eq!(saved["ok"], serde_json::json!({"ok":true}), "{saved}");

    let conn =
        rustsale_core::db::init_db(&e.data_dir.join("rustsale.db").to_string_lossy()).unwrap();
    let accounts = rustsale_core::commands::get_managed_facebook_accounts_internal(&conn).unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].page_id, "111");
    assert_eq!(accounts[0].page_name.as_deref(), Some("Shop A VN"));
    assert_eq!(
        accounts[0].granted_scopes,
        vec!["pages_show_list".to_string(), "pages_messaging".to_string()]
    );

    // The handle is single-use, and nothing secret reached stdout.
    let again = e.call(
        "facebook.saveAccount",
        &format!(r#"{{"pageRef":"{page_ref}"}}"#),
    );
    assert_eq!(again["err"]["code"], -110);
    assert!(!e.raw_output().contains(PAGE_TOKEN));
}

#[test]
fn save_account_refuses_a_personal_profile_and_keeps_the_handle() {
    let mock = Mock::start(|req| {
        let path = req.target.split('?').next().unwrap_or_default();
        match path {
            "/v26.0/me/permissions" => Resp::json(200, r#"{"data":[]}"#),
            "/v26.0/me/accounts" => Resp::json(
                200,
                r#"{"data":[{"id":"111","name":"Shop A","access_token":"PT","category":"Retail","tasks":["MESSAGING"]}]}"#,
            ),
            // Verification: the token now answers as a personal profile (no category).
            "/v26.0/me" => Resp::json(200, r#"{"id":"111","name":"Someone"}"#),
            _ => Resp::json(404, "{}"),
        }
    });
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let found = e.call("facebook.discoverPages", r#"{"token":"U"}"#);
    let page_ref = found["ok"]["pages"][0]["pageRef"]
        .as_str()
        .unwrap()
        .to_string();
    let r = e.call(
        "facebook.saveAccount",
        &format!(r#"{{"pageRef":"{page_ref}"}}"#),
    );
    assert_eq!(r["err"]["code"], -112, "{r}");
    // The handle survives a refused verification.
    let again = e.call(
        "facebook.saveAccount",
        &format!(r#"{{"pageRef":"{page_ref}"}}"#),
    );
    assert_eq!(again["err"]["code"], -112, "{again}");
}

// ---- guard (netGuard cases) ---------------------------------------------------------------------

fn run<F: std::future::Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(f)
}

fn small(max: usize) -> Limits {
    Limits {
        max_bytes: max,
        timeout: Duration::from_secs(5),
    }
}

#[test]
fn the_guard_refuses_redirects_foreign_hosts_and_plain_http_to_the_internet() {
    rustsale_core::install_rustls_crypto_provider();
    let mock = Mock::start(|_| Resp {
        status: 302,
        headers: vec![(
            "Location".to_string(),
            "http://127.0.0.1:1/evil".to_string(),
        )],
        body: Body::Bytes(Vec::new()),
    });
    let guard = Guard::new(Endpoints::loopback(&mock.base)).unwrap();
    let r = run(guard.get(&format!("{}/x", mock.base), None, small(1024), None));
    assert!(
        matches!(&r, Err(NetError::Rejected(m)) if m.contains("chuyển hướng")),
        "{r:?}"
    );
    // Only one request: the redirect target was never contacted.
    assert_eq!(mock.requests().len(), 1);

    for url in [
        "http://example.com/x",
        "https://example.com/x",
        "http://127.0.0.1.evil.test/x",
    ] {
        let r = run(guard.get(url, None, small(1024), None));
        assert!(matches!(r, Err(NetError::Rejected(_))), "{url}");
    }
    // Production endpoints allow only the two hosts, over https.
    let prod = Guard::new(Endpoints::production()).unwrap();
    for url in [
        "http://graph.facebook.com/v26.0/me",
        "https://graph.facebook.com:8443/v26.0/me",
        "https://evil.graph.facebook.com/v26.0/me",
        "https://user:pw@graph.facebook.com/v26.0/me",
        "https://127.0.0.1/x",
    ] {
        let r = run(prod.get(url, None, small(1024), None));
        assert!(matches!(r, Err(NetError::Rejected(_))), "{url}");
    }
}

#[test]
fn the_guard_cancels_an_oversize_body_while_it_arrives() {
    rustsale_core::install_rustls_crypto_provider();
    // No Content-Length: the cap must be enforced on the bytes as they arrive.
    let mock = Mock::start(|_| Resp {
        status: 200,
        headers: Vec::new(),
        body: Body::Trickle {
            chunk: vec![b'a'; 4096],
            chunks: 2000,
            delay: Duration::from_millis(1),
            declared: None,
        },
    });
    let guard = Guard::new(Endpoints::loopback(&mock.base)).unwrap();
    let started = Instant::now();
    let r = run(guard.get(&format!("{}/big", mock.base), None, small(16 * 1024), None));
    assert!(
        matches!(&r, Err(NetError::Rejected(m)) if m.contains("giới hạn")),
        "{r:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "stopped early, not after the whole body"
    );

    // A declared length over the cap is refused before reading the body.
    let mock = Mock::start(|_| Resp {
        status: 200,
        headers: Vec::new(),
        body: Body::Trickle {
            chunk: vec![b'a'; 10],
            chunks: 1,
            delay: Duration::from_millis(1),
            declared: Some(10_000_000),
        },
    });
    let guard = Guard::new(Endpoints::loopback(&mock.base)).unwrap();
    let r = run(guard.get(&format!("{}/big", mock.base), None, small(1024), None));
    assert!(matches!(r, Err(NetError::Rejected(_))));
}

// ---- catalog ------------------------------------------------------------------------------------

fn load(e: &mut Engine, code: &str) -> Value {
    e.call(
        "catalog.loadCountry",
        &format!(r#"{{"code":"{code}","forceRefresh":true}}"#),
    )
}

#[test]
fn load_country_records_a_404_a_redirect_and_a_non_zip_as_failed_with_a_clean_message() {
    for (resp, needle) in [(404u16, "404"), (302, "chuyển hướng"), (200, "zip")] {
        let mock = Mock::start(move |_| match resp {
            302 => Resp {
                status: 302,
                headers: vec![("Location".to_string(), "http://127.0.0.1:1/".to_string())],
                body: Body::Bytes(Vec::new()),
            },
            200 => Resp::bytes(200, b"<html>not a zip</html>"),
            s => Resp::bytes(s, b"gone"),
        });
        let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
        let r = load(&mut e, "vn");
        assert_eq!(r["ok"]["country_code"], "VN", "{r}");
        assert_eq!(r["ok"]["state"], "failed", "{r}");
        let err = r["ok"]["last_error"].as_str().unwrap();
        assert!(err.contains(needle), "{needle}: {err}");
        // Only the country archive was requested: the failure stops the load.
        assert!(mock
            .requests()
            .iter()
            .all(|q| q.target == "/export/dump/VN.zip"));
        wait_until("the failed event", || {
            phases(&e).last().map(String::as_str) == Some("failed")
        });
        assert_eq!(
            phases(&e).first().map(String::as_str),
            Some("download-country")
        );
        assert!(e
            .events("catalog-progress")
            .iter()
            .all(|v| v["data"]["code"] == "VN"));
    }
}

/// A one-entry GeoNames-style archive (stored, so the test needs no compression feature).
fn geonames_zip(entry: &str, contents: &str) -> Vec<u8> {
    use std::io::Write as _;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    writer
        .start_file(
            entry,
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
    writer.write_all(contents.as_bytes()).unwrap();
    writer.finish().unwrap().into_inner()
}

#[test]
fn load_country_imports_a_valid_geonames_archive_from_the_mock() {
    const VN_DUMP: &str = concat!(
        "100\tAlpha Province\tAlpha Province\tProvince Alpha\t10\t20\tA\tADM1\tVN\t\t01\t\t\t\t0\t\t0\tAsia/Ho_Chi_Minh\t2026-08-01\n",
        "200\tBeta District\tBeta District\tDistrict Beta\t11\t21\tA\tADM2\tVN\t\t01\t02\t\t\t0\t\t0\tAsia/Ho_Chi_Minh\t2026-08-02\n",
    );
    let country = geonames_zip("VN.txt", VN_DUMP);
    let admin5 = geonames_zip("adminCode5.txt", "");
    let mock = Mock::start(move |req| match req.target.as_str() {
        "/export/dump/VN.zip" => Resp::bytes(200, &country),
        "/export/dump/adminCode5.zip" => Resp::bytes(200, &admin5),
        _ => Resp::bytes(404, b"gone"),
    });
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let r = load(&mut e, "vn");
    assert_eq!(r["ok"]["country_code"], "VN", "{r}");
    assert_eq!(r["ok"]["state"], "ready", "{r}");
    assert_eq!(r["ok"]["record_count"], 2, "{r}");
    assert!(r["ok"]["last_error"].is_null(), "{r}");

    let targets: Vec<String> = mock.requests().iter().map(|q| q.target.clone()).collect();
    assert_eq!(
        targets,
        ["/export/dump/VN.zip", "/export/dump/adminCode5.zip"]
    );
    wait_until("the done event", || {
        phases(&e).last().map(String::as_str) == Some("done")
    });
    let seen = phases(&e);
    for phase in ["download-country", "download-admin5", "importing"] {
        assert!(seen.iter().any(|p| p == phase), "{phase} in {seen:?}");
    }
    assert!(!seen.iter().any(|p| p == "failed"), "{seen:?}");

    // The import was stored: a second, non-forced load is answered from the data dir without the network.
    let again = e.call("catalog.loadCountry", r#"{"code":"VN"}"#);
    assert_eq!(again["ok"]["state"], "ready", "{again}");
    assert_eq!(mock.requests().len(), 2);
}

#[test]
fn load_country_rejects_unknown_codes_and_never_touches_the_network() {
    let mock = graph_mock();
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    for code in ["ZZ", "V", "VNM", "1A", "../"] {
        let r = load(&mut e, code);
        assert_eq!(r["err"]["code"], -100, "{code}: {r}");
    }
    assert!(mock.requests().is_empty());
}

#[test]
fn a_long_load_streams_progress_answers_ping_fast_and_refuses_a_second_load_of_the_same_country() {
    // 30 chunks of 1000 bytes, 30 ms apart (~0.9 s), announced length 30000.
    let mock = Mock::start(|_| Resp {
        status: 200,
        headers: Vec::new(),
        body: Body::Trickle {
            chunk: {
                let mut c = vec![b'x'; 1000];
                c[..4].copy_from_slice(b"PK\x03\x04");
                c
            },
            chunks: 30,
            delay: Duration::from_millis(30),
            declared: Some(30_000),
        },
    });
    let mut e = Engine::start(Net1Config::loopback(&mock.base, no_creds()));
    let first = e.send(
        "catalog.loadCountry",
        r#"{"code":"VN","forceRefresh":true}"#,
    );
    thread::sleep(Duration::from_millis(250));

    // ping is answered by the transport while the Slow lane is busy.
    let started = Instant::now();
    let ping = e.send("ping", "{}");
    let pong = e.reply(ping, Duration::from_millis(250));
    assert_eq!(pong["ok"], "pong");
    assert!(
        started.elapsed() < Duration::from_millis(250),
        "{:?}",
        started.elapsed()
    );

    // The same country is busy; another country is not.
    let busy = e.call("catalog.loadCountry", r#"{"code":"VN"}"#);
    assert_eq!(busy["err"]["code"], -108, "{busy}");

    // The first load was still running when the second answered.
    assert!(
        e.lines().iter().all(|v| v["id"] != first),
        "first load already finished"
    );
    let done = e.reply(first, Duration::from_secs(30));
    assert_eq!(
        done["ok"]["state"], "failed",
        "a truncated archive is a failed load: {done}"
    );

    wait_until("progress ticks", || {
        e.events("catalog-progress")
            .iter()
            .filter(|v| {
                v["data"]["phase"] == "download-country"
                    && v["data"]["bytes_done"].as_u64().unwrap_or(0) > 0
            })
            .count()
            >= 2
    });
    let progress = e.events("catalog-progress");
    let during: Vec<&Value> = progress
        .iter()
        .filter(|v| {
            v["data"]["phase"] == "download-country"
                && v["data"]["bytes_done"].as_u64().unwrap_or(0) > 0
        })
        .collect();
    assert!(
        during.len() >= 2,
        "progress ticks while downloading: {progress:?}"
    );
    assert!(during
        .iter()
        .all(|v| v["data"]["bytes_total"] == 30_000 && v["data"]["code"] == "VN"));
    // Once finished, the slot is free again.
    let again = load(&mut e, "VN");
    assert!(again.get("ok").is_some(), "{again}");
}
