//! Guarded outbound HTTPS client for Supabase (`/auth/v1/*`, `/rest/v1/*`).
//!
//! Security invariants (`docs/v4/license-move-to-engine.md` §2):
//! - `https://` only (except `127.0.0.1` loopback in `#[cfg(any(test, feature = "test-support"))]` builds).
//! - Configured Supabase host/port only (scheme-relative or cross-host paths rejected).
//! - Redirects refused (`reqwest::redirect::Policy::none()` + explicit `3xx` check).
//! - Per-call timeout (default 15 s).
//! - Streaming response body cap (`MAX_HTTP_BODY_BYTES` = 1 MiB) counted as chunks arrive.
//! - Secret redaction: errors never echo tokens, keys, passwords, or raw response bodies.

use crate::license::config::SupabaseConfig;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method};
use serde::de::DeserializeOwned;
use std::fmt;
use std::time::Duration;
use url::Url;

/// Maximum response body accepted from Supabase (1 MiB).
pub const MAX_HTTP_BODY_BYTES: usize = 1_048_576;

/// Guarded HTTP client failure. Never includes secrets or raw bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HttpError {
    ClientBuild,
    DisallowedUrl,
    RedirectRefused(u16),
    BodyTooLarge,
    Timeout,
    Transport,
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ClientBuild => f.write_str("failed to initialize HTTP client"),
            Self::DisallowedUrl => f.write_str("outbound request URL rejected by host guard"),
            Self::RedirectRefused(code) => write!(f, "HTTP redirect refused (status {code})"),
            Self::BodyTooLarge => f.write_str("HTTP response body exceeded 1 MiB limit"),
            Self::Timeout => f.write_str("HTTP request timed out"),
            Self::Transport => f.write_str("HTTP transport error"),
        }
    }
}

/// Completed HTTP response (already verified <= 1 MiB and non-redirect).
#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn json<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }

    pub fn is_empty_body(&self) -> bool {
        self.body.iter().all(u8::is_ascii_whitespace)
    }
}

/// Guarded Supabase HTTP client.
#[derive(Clone)]
pub struct SupabaseHttpClient {
    config: SupabaseConfig,
    client: Client,
}

impl fmt::Debug for SupabaseHttpClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SupabaseHttpClient")
            .field("config", &self.config)
            .finish()
    }
}

impl SupabaseHttpClient {
    /// Builds a guarded client bound to `config`.
    ///
    /// # Errors
    /// Returns [`HttpError::ClientBuild`] if TLS/client setup fails.
    pub fn new(config: SupabaseConfig, timeout: Duration) -> Result<Self, HttpError> {
        rustsale_core::install_rustls_crypto_provider();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(10)))
            .build()
            .map_err(|_| HttpError::ClientBuild)?;
        Ok(Self { config, client })
    }

    /// Resolves `path_and_query` strictly against the configured Supabase origin.
    fn resolve_url(&self, path_and_query: &str) -> Result<Url, HttpError> {
        if !path_and_query.starts_with('/')
            || path_and_query.starts_with("//")
            || path_and_query.contains('\n')
            || path_and_query.contains('\r')
        {
            return Err(HttpError::DisallowedUrl);
        }
        let full = format!("{}{}", self.config.base_url_str(), path_and_query);
        let parsed = Url::parse(&full).map_err(|_| HttpError::DisallowedUrl)?;
        let expected = self.config.base_url();
        let scheme_ok = if self.config.allow_loopback_http() {
            parsed.scheme() == "http" && parsed.host_str() == Some("127.0.0.1")
        } else {
            parsed.scheme() == "https"
        };
        if !scheme_ok
            || parsed.scheme() != expected.scheme()
            || parsed.host_str() != expected.host_str()
            || parsed.port_or_known_default() != expected.port_or_known_default()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(HttpError::DisallowedUrl);
        }
        Ok(parsed)
    }

    /// Sends one HTTP request to `path_and_query`, enforcing host guard, no redirects, timeout,
    /// and streaming 1 MiB response cap.
    ///
    /// # Errors
    /// Returns [`HttpError`] without echoing any secrets.
    pub async fn send(
        &self,
        method: Method,
        path_and_query: &str,
        access_token: Option<&str>,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<HttpResponse, HttpError> {
        let url = self.resolve_url(path_and_query)?;
        let mut headers = HeaderMap::new();

        let apikey_val =
            HeaderValue::from_str(self.config.anon_key()).map_err(|_| HttpError::DisallowedUrl)?;
        headers.insert(HeaderName::from_static("apikey"), apikey_val);

        let bearer = access_token.unwrap_or_else(|| self.config.anon_key());
        let auth_val = HeaderValue::from_str(&format!("Bearer {bearer}"))
            .map_err(|_| HttpError::DisallowedUrl)?;
        headers.insert(AUTHORIZATION, auth_val);

        for (k, v) in extra_headers {
            let name =
                HeaderName::from_bytes(k.as_bytes()).map_err(|_| HttpError::DisallowedUrl)?;
            let val = HeaderValue::from_str(v).map_err(|_| HttpError::DisallowedUrl)?;
            headers.insert(name, val);
        }

        let mut req = self.client.request(method, url).headers(headers);
        if let Some(payload) = body {
            req = req.header(CONTENT_TYPE, "application/json").json(payload);
        }

        let mut resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                HttpError::Timeout
            } else {
                HttpError::Transport
            }
        })?;

        let status = resp.status();
        if status.is_redirection() {
            return Err(HttpError::RedirectRefused(status.as_u16()));
        }
        if resp
            .content_length()
            .is_some_and(|len| len > MAX_HTTP_BODY_BYTES as u64)
        {
            return Err(HttpError::BodyTooLarge);
        }

        let mut buf = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            if e.is_timeout() {
                HttpError::Timeout
            } else {
                HttpError::Transport
            }
        })? {
            if buf.len().saturating_add(chunk.len()) > MAX_HTTP_BODY_BYTES {
                return Err(HttpError::BodyTooLarge);
            }
            buf.extend_from_slice(&chunk);
        }

        Ok(HttpResponse {
            status: status.as_u16(),
            body: buf,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_cross_host_and_scheme_relative_paths() {
        let cfg = SupabaseConfig::for_test_http("http://127.0.0.1:9999", "test-key").unwrap();
        let client = SupabaseHttpClient::new(cfg, Duration::from_secs(5)).unwrap();
        assert_eq!(
            client.resolve_url("//evil.example/steal"),
            Err(HttpError::DisallowedUrl)
        );
        assert_eq!(
            client.resolve_url("https://evil.example/steal"),
            Err(HttpError::DisallowedUrl)
        );
        assert_eq!(
            client.resolve_url("/auth/v1/user\r\nX-Injected: 1"),
            Err(HttpError::DisallowedUrl)
        );
        assert_eq!(
            client.resolve_url("/auth/v1/user").unwrap().as_str(),
            "http://127.0.0.1:9999/auth/v1/user"
        );
    }
}
