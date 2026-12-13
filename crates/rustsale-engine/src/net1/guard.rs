//! The one HTTP client of NET-1: https only, a host allowlist, no redirects, a per-call timeout and a body cap
//! counted while the bytes arrive (`docs/v4/net1-move-to-engine.md`, decisions Q1-Q4).
//!
//! Tests point the engine at a loopback server through [`Endpoints::loopback`], which only exists with the
//! `test-support` feature (or in unit tests). A release build cannot reach any other host than the two below.

use reqwest::redirect::Policy;
use reqwest::{Client, RequestBuilder, StatusCode};
use std::time::Duration;
use url::Url;

/// Meta Graph host.
pub const GRAPH_HOST: &str = "graph.facebook.com";
/// GeoNames dump host.
pub const GEONAMES_HOST: &str = "download.geonames.org";
/// Production Graph base (versioned).
pub const GRAPH_BASE: &str = "https://graph.facebook.com/v26.0";
/// Cap for a JSON reply (a `/me/accounts` page of 100 Pages is far below it).
pub const MAX_JSON_BYTES: usize = 4 * 1024 * 1024;
/// Cap for one GeoNames archive, counted as the bytes arrive.
pub const MAX_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;

/// Why a network call failed. The message is safe to show: it never holds a token or secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetError {
    /// Transient: the caller may retry (timeout, connection failure, 5xx, throttling).
    Unavailable(String),
    /// Permanent for this input: wrong token, blocked URL, redirect, oversize or non-archive body.
    Rejected(String),
}

impl NetError {
    /// The text for the person.
    pub fn message(&self) -> &str {
        match self {
            Self::Unavailable(m) | Self::Rejected(m) => m,
        }
    }
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// `msg` with every non-empty secret replaced by `[REDACTED]`.
pub fn redact(msg: &str, secrets: &[&str]) -> String {
    let mut out = msg.to_string();
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out
}

/// Where the engine may connect.
#[derive(Debug, Clone)]
pub struct Endpoints {
    graph_base: String,
    geonames_base: Option<String>,
    loopback: bool,
}

impl Endpoints {
    /// The real Meta and GeoNames hosts.
    pub fn production() -> Self {
        Self {
            graph_base: GRAPH_BASE.to_string(),
            geonames_base: None,
            loopback: false,
        }
    }

    /// Both services served from `base` (for example `http://127.0.0.1:41234`); only loopback hosts pass.
    #[cfg(any(test, feature = "test-support"))]
    pub fn loopback(base: &str) -> Self {
        let base = base.trim_end_matches('/');
        Self {
            graph_base: format!("{base}/v26.0"),
            geonames_base: Some(base.to_string()),
            loopback: true,
        }
    }

    /// The Graph base, without a trailing slash.
    pub fn graph_base(&self) -> &str {
        &self.graph_base
    }

    /// Whether `url` has the origin (scheme, host, port) of the Graph base.
    pub fn is_graph_origin(&self, url: &Url) -> bool {
        match Url::parse(&self.graph_base) {
            Ok(base) => {
                base.scheme() == url.scheme()
                    && base.host_str() == url.host_str()
                    && base.port_or_known_default() == url.port_or_known_default()
            }
            Err(_) => false,
        }
    }

    /// Maps a GeoNames URL built by the core to the endpoint this engine talks to: the same URL in production,
    /// the loopback server in tests. Anything but `https://download.geonames.org/...` is refused.
    ///
    /// # Errors
    /// [`NetError::Rejected`] for any other URL.
    pub fn geonames_url(&self, url: &str) -> Result<String, NetError> {
        let parsed = Url::parse(url).map_err(|_| blocked())?;
        if parsed.scheme() != "https"
            || parsed.host_str() != Some(GEONAMES_HOST)
            || parsed.port().is_some()
            || parsed.query().is_some()
        {
            return Err(blocked());
        }
        match &self.geonames_base {
            Some(base) => Ok(format!("{base}{}", parsed.path())),
            None => Ok(parsed.to_string()),
        }
    }

    fn check(&self, url: &Url) -> Result<(), NetError> {
        if !url.username().is_empty() || url.password().is_some() {
            return Err(blocked());
        }
        let host = url.host_str().ok_or_else(blocked)?;
        let ok = if self.loopback {
            url.scheme() == "http" && host == "127.0.0.1"
        } else {
            url.scheme() == "https"
                && url.port().is_none()
                && (host == GRAPH_HOST || host == GEONAMES_HOST)
        };
        if ok {
            Ok(())
        } else {
            Err(blocked())
        }
    }
}

fn blocked() -> NetError {
    NetError::Rejected("Địa chỉ không nằm trong danh sách được phép kết nối.".to_string())
}

/// What one call may use.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_bytes: usize,
    pub timeout: Duration,
}

impl Limits {
    /// A Graph call: 4 MiB, 15 s for the whole reply.
    pub const JSON: Self = Self {
        max_bytes: MAX_JSON_BYTES,
        timeout: Duration::from_secs(15),
    };
}

/// A finished reply (any status except a redirect).
#[derive(Debug)]
pub struct Reply {
    pub status: StatusCode,
    pub body: Vec<u8>,
}

/// Called as `(bytes_done, bytes_total)` while a body arrives.
pub type Progress<'a> = &'a (dyn Fn(u64, Option<u64>) + Send + Sync);

/// The guarded client.
#[derive(Debug, Clone)]
pub struct Guard {
    client: Client,
    endpoints: Endpoints,
}

impl Guard {
    /// # Errors
    /// [`NetError::Unavailable`] when the TLS client cannot be built.
    pub fn new(endpoints: Endpoints) -> Result<Self, NetError> {
        let client = Client::builder()
            .redirect(Policy::none())
            .https_only(!endpoints.loopback)
            .user_agent("rustsale-engine")
            .build()
            .map_err(|e| NetError::Unavailable(format!("http client: {}", e.without_url())))?;
        Ok(Self { client, endpoints })
    }

    pub fn endpoints(&self) -> &Endpoints {
        &self.endpoints
    }

    /// GET `url`, with `bearer` in the `Authorization` header (never in the URL).
    ///
    /// # Errors
    /// [`NetError`]; see the type.
    pub async fn get(
        &self,
        url: &str,
        bearer: Option<&str>,
        limits: Limits,
        progress: Option<Progress<'_>>,
    ) -> Result<Reply, NetError> {
        let parsed = Url::parse(url).map_err(|_| blocked())?;
        self.endpoints.check(&parsed)?;
        let mut req = self.client.get(parsed);
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        self.read(req, limits, progress).await
    }

    /// POST a urlencoded form (the long-lived token exchange; the secrets travel in the body).
    ///
    /// # Errors
    /// [`NetError`]; see the type.
    pub async fn post_form(
        &self,
        url: &str,
        form: &[(&str, &str)],
        limits: Limits,
    ) -> Result<Reply, NetError> {
        let parsed = Url::parse(url).map_err(|_| blocked())?;
        self.endpoints.check(&parsed)?;
        self.read(self.client.post(parsed).form(form), limits, None)
            .await
    }

    async fn read(
        &self,
        req: RequestBuilder,
        limits: Limits,
        progress: Option<Progress<'_>>,
    ) -> Result<Reply, NetError> {
        let mut resp = req
            .timeout(limits.timeout)
            .send()
            .await
            .map_err(send_error)?;
        let status = resp.status();
        if status.is_redirection() {
            return Err(NetError::Rejected(
                "Máy chủ yêu cầu chuyển hướng; chuyển hướng bị từ chối.".to_string(),
            ));
        }
        let total = resp.content_length();
        if total.is_some_and(|t| t > limits.max_bytes as u64) {
            return Err(too_large(limits.max_bytes));
        }
        let mut body: Vec<u8> = Vec::with_capacity(
            usize::try_from(total.unwrap_or(0))
                .unwrap_or(0)
                .min(1024 * 1024),
        );
        while let Some(chunk) = resp.chunk().await.map_err(send_error)? {
            // Dropping `resp` on the early return closes the connection: the rest is never read.
            if body.len().saturating_add(chunk.len()) > limits.max_bytes {
                return Err(too_large(limits.max_bytes));
            }
            body.extend_from_slice(&chunk);
            if let Some(report) = progress {
                report(body.len() as u64, total);
            }
        }
        Ok(Reply { status, body })
    }
}

fn too_large(max: usize) -> NetError {
    NetError::Rejected(format!("Phản hồi lớn hơn giới hạn {max} byte; đã hủy tải."))
}

fn send_error(e: reqwest::Error) -> NetError {
    if e.is_timeout() {
        NetError::Unavailable("Hết thời gian chờ phản hồi.".to_string())
    } else if e.is_connect() {
        NetError::Unavailable("Không kết nối được tới máy chủ.".to_string())
    } else {
        NetError::Unavailable(format!("Lỗi mạng: {}", e.without_url()))
    }
}
