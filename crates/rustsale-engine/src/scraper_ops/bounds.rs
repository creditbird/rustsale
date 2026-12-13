//! Nominatim bounds & geocoding runtime for `googleMapsMore.resolveBounds` and
//! `googleMapsMore.geocodeBbox`.
//!
//! Delegates to [`rustsale_core::administrative_catalog::bounds::GeoBoundsResolver`]
//! with a guarded HTTP client (no redirects, bounded connect & request timeouts)
//! and an HTTPS-only base URL check (loopback `http://127.0.0.1:<port>` is
//! compiled only under `#[cfg(any(test, feature = "test-support"))]`).

use crate::dispatch::OpError;
use crate::proto::ERR_INTERNAL;
use rustsale_core::administrative_catalog::bounds::{
    GeoBoundsResolver, DEFAULT_NOMINATIM_BASE_URL,
};
use rustsale_core::administrative_catalog::repository::AdministrativeCatalogRepository;
use rustsale_core::administrative_catalog::types::AdministrativeBounds;
use rustsale_core::data_perms::{create_private_dir, secure_database};
use std::path::Path;
use std::time::Duration;
use tokio::sync::OnceCell;
use url::{Host, Url};

const NOMINATIM_BASE_URL_ENV: &str = "RUSTSALE_NOMINATIM_BASE_URL";
const NOMINATIM_USER_AGENT: &str = "RustSale-CRM-v2-Client (support@rustsale.trantrongtri.com)";
const NOMINATIM_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const NOMINATIM_REQUEST_TIMEOUT: Duration = Duration::from_secs(6);

/// Why a configured Nominatim base URL was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BoundsGuardError {
    EmptyUrl,
    MalformedUrl,
    HttpsRequired,
    MissingHost,
    UserInfoForbidden,
    QueryOrFragmentForbidden,
}

impl std::fmt::Display for BoundsGuardError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyUrl => f.write_str("Nominatim base URL must not be empty"),
            Self::MalformedUrl => f.write_str("Nominatim base URL is not a valid URL"),
            Self::HttpsRequired => f.write_str("Nominatim base URL must use HTTPS"),
            Self::MissingHost => f.write_str("Nominatim base URL must include a host"),
            Self::UserInfoForbidden => f.write_str("Nominatim base URL must not include userinfo"),
            Self::QueryOrFragmentForbidden => {
                f.write_str("Nominatim base URL must not include query or fragment")
            }
        }
    }
}

impl std::error::Error for BoundsGuardError {}

/// Validates a Nominatim base URL. Production allows `https://` only; tests may
/// opt into `http://127.0.0.1:<port>` (or `::1` / `localhost` with explicit port).
pub(crate) fn validate_nominatim_base_url(
    raw: &str,
    allow_loopback_http: bool,
) -> Result<String, BoundsGuardError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(BoundsGuardError::EmptyUrl);
    }
    let parsed = Url::parse(trimmed).map_err(|_| BoundsGuardError::MalformedUrl)?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(BoundsGuardError::UserInfoForbidden);
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(BoundsGuardError::QueryOrFragmentForbidden);
    }
    let host = parsed.host().ok_or(BoundsGuardError::MissingHost)?;
    match parsed.scheme() {
        "https" => {}
        "http" if allow_loopback_http => {
            let is_loopback = match host {
                Host::Ipv4(ip) => ip.is_loopback(),
                Host::Ipv6(ip) => ip.is_loopback(),
                Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
            };
            if !is_loopback || parsed.port().is_none() {
                return Err(BoundsGuardError::HttpsRequired);
            }
        }
        _ => return Err(BoundsGuardError::HttpsRequired),
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// Nominatim endpoint & timeout configuration.
#[derive(Debug, Clone)]
pub(crate) struct NominatimConfig {
    base_url: Result<String, BoundsGuardError>,
    connect_timeout: Duration,
    request_timeout: Duration,
}

impl NominatimConfig {
    /// Production config: reads `RUSTSALE_NOMINATIM_BASE_URL` (defaulting to
    /// [`DEFAULT_NOMINATIM_BASE_URL`]) and enforces HTTPS (loopback HTTP is enabled
    /// only when compiled with the `test-support` feature).
    pub(crate) fn production() -> Self {
        let raw = std::env::var(NOMINATIM_BASE_URL_ENV)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| DEFAULT_NOMINATIM_BASE_URL.to_string());
        Self {
            base_url: validate_nominatim_base_url(&raw, cfg!(feature = "test-support")),
            connect_timeout: NOMINATIM_CONNECT_TIMEOUT,
            request_timeout: NOMINATIM_REQUEST_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub(crate) fn production_url(raw: &str) -> Result<Self, BoundsGuardError> {
        let base_url = validate_nominatim_base_url(raw, false)?;
        Ok(Self {
            base_url: Ok(base_url),
            connect_timeout: NOMINATIM_CONNECT_TIMEOUT,
            request_timeout: NOMINATIM_REQUEST_TIMEOUT,
        })
    }

    #[cfg(test)]
    pub(crate) fn loopback(raw: &str) -> Result<Self, BoundsGuardError> {
        let base_url = validate_nominatim_base_url(raw, true)?;
        Ok(Self {
            base_url: Ok(base_url),
            connect_timeout: Duration::from_secs(2),
            request_timeout: Duration::from_secs(3),
        })
    }

    #[cfg(test)]
    pub(crate) fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }
}

/// Shared HTTP client + lazily opened `administrative-catalog/catalog.db`.
pub(crate) struct BoundsRuntime {
    client: reqwest::Client,
    base_url: Result<String, BoundsGuardError>,
    repo: OnceCell<AdministrativeCatalogRepository>,
}

impl BoundsRuntime {
    pub(crate) fn new(config: NominatimConfig) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .user_agent(NOMINATIM_USER_AGENT)
            .build()
            .map_err(|err| format!("failed to build Nominatim HTTP client: {err}"))?;
        Ok(Self {
            client,
            base_url: config.base_url,
            repo: OnceCell::new(),
        })
    }

    fn validated_base_url(&self) -> Result<&str, OpError> {
        self.base_url
            .as_deref()
            .map_err(|err| OpError::Domain(format!("invalid Nominatim configuration: {err}")))
    }

    pub(crate) async fn ensure_repo(
        &self,
        data_dir: &Path,
    ) -> Result<&AdministrativeCatalogRepository, OpError> {
        let catalog_dir = data_dir.join("administrative-catalog");
        let db_path = catalog_dir.join("catalog.db");
        self.repo
            .get_or_try_init(|| async move {
                tokio::task::spawn_blocking(move || {
                    create_private_dir(&catalog_dir).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot create administrative catalog dir: {err}"),
                    })?;
                    secure_database(&db_path).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot secure administrative catalog db: {err}"),
                    })?;
                    let repo = AdministrativeCatalogRepository::new(&db_path).map_err(|err| {
                        OpError::Coded {
                            code: ERR_INTERNAL,
                            message: format!("cannot initialize administrative catalog: {err}"),
                        }
                    })?;
                    secure_database(&db_path).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot secure administrative catalog db: {err}"),
                    })?;
                    Ok(repo)
                })
                .await
                .map_err(|_| OpError::Coded {
                    code: ERR_INTERNAL,
                    message: "administrative catalog initialization task panicked".to_string(),
                })?
            })
            .await
    }

    pub(crate) async fn resolve_bounds(
        &self,
        data_dir: &Path,
        geoname_id: i64,
    ) -> Result<AdministrativeBounds, OpError> {
        let base_url = self.validated_base_url()?.to_string();
        let repo = self.ensure_repo(data_dir).await?;
        let resolver =
            GeoBoundsResolver::with_base_url(repo.clone(), self.client.clone(), base_url);
        resolver
            .resolve_bounds(geoname_id)
            .await
            .map_err(|err| OpError::Domain(err.to_string()))
    }

    pub(crate) async fn geocode_bbox(
        &self,
        data_dir: &Path,
        query: &str,
        country_code: Option<&str>,
    ) -> Result<Option<[f64; 4]>, OpError> {
        let base_url = self.validated_base_url()?.to_string();
        let repo = self.ensure_repo(data_dir).await?;
        let resolver =
            GeoBoundsResolver::with_base_url(repo.clone(), self.client.clone(), base_url);
        resolver
            .geocode_query(query, country_code)
            .await
            .map_err(|err| OpError::Domain(err.to_string()))
    }
}
