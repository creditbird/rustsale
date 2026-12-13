//! NET-1 in the engine (RS-V4 #232): the network calls the TSX used to make through `fetch`, moved behind the
//! sidecar so the Page access tokens and the Facebook App Secret never cross NDJSON
//! (`docs/v4/net1-move-to-engine.md`).
//!
//! Ops (all in the Slow lane, so `ping` and the Fast ops stay under 50 ms while a download runs):
//! - `facebook.discoverPages {token, appId?}` (read): the Pages the token grants, each with a `pageRef`.
//! - `facebook.saveAccount {pageRef, pageName?, avatarUrl?}` (effect): verifies with Meta, then writes the account
//!   and its vaulted token to `rustsale.db`.
//! - `catalog.loadCountry {code, forceRefresh?}` (effect): downloads and imports the GeoNames data of a country;
//!   progress arrives as `catalog-progress` events (`code`, `phase`, `bytes_done`, `bytes_total`).
//!
//! The ops are synchronous (the transport runs them on lane threads) and drive a private Tokio runtime.

pub mod catalog;
pub mod facebook;
pub mod guard;
pub mod refs;

use crate::dispatch::{Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};
use crate::proto::{ERR_BUSY, ERR_INTERNAL, ERR_INVALID_REQUEST};
use catalog::{CatalogNet, LoadError};
use facebook::{CredentialSource, FacebookNet};
use guard::{Endpoints, Guard, NetError};
use refs::PageRefTable;
use serde::Deserialize;
use std::sync::Arc;
use tokio::runtime::Runtime;

/// The handle is unknown, expired (15 minutes) or was already used.
pub const ERR_PAGE_REF_EXPIRED: i64 = -110;
/// A network call failed in a way worth retrying (timeout, throttling, 5xx).
pub const ERR_NET_UNAVAILABLE: i64 = -111;
/// A network call was refused for good (wrong token, blocked URL, redirect, oversize, not an archive).
pub const ERR_NET_REJECTED: i64 = -112;

/// Where the NET-1 ops connect and where the App credentials come from.
#[derive(Debug, Clone)]
pub struct Net1Config {
    pub endpoints: Endpoints,
    pub credentials: CredentialSource,
}

impl Net1Config {
    /// The real hosts; credentials from the secret store and the environment.
    pub fn production() -> Self {
        Self {
            endpoints: Endpoints::production(),
            credentials: CredentialSource::Environment,
        }
    }

    /// A loopback server at `base` (`http://127.0.0.1:PORT`) for tests.
    #[cfg(any(test, feature = "test-support"))]
    pub fn loopback(base: &str, credentials: facebook::Credentials) -> Self {
        Self {
            endpoints: Endpoints::loopback(base),
            credentials: CredentialSource::Fixed(credentials),
        }
    }
}

/// Why [`register_ops`] failed.
#[derive(Debug)]
pub enum Net1Error {
    Register(RegisterError),
    Runtime(String),
    Http(NetError),
}

impl std::fmt::Display for Net1Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Register(e) => write!(f, "cannot register a net1 op: {e:?}"),
            Self::Runtime(e) => write!(f, "cannot start the net1 runtime: {e}"),
            Self::Http(e) => write!(f, "cannot build the net1 http client: {e}"),
        }
    }
}

impl std::error::Error for Net1Error {}

struct State {
    rt: Runtime,
    facebook: FacebookNet,
    catalog: CatalogNet,
}

/// Registers `facebook.discoverPages`, `facebook.saveAccount` and `catalog.loadCountry`.
///
/// # Errors
/// [`Net1Error`] when an op name is taken, the runtime cannot start or the HTTP client cannot be built.
pub fn register_ops(registry: &mut Registry, config: Net1Config) -> Result<(), Net1Error> {
    // Idempotent; reqwest's rustls needs a process-wide crypto provider.
    rustsale_core::install_rustls_crypto_provider();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("net1")
        .enable_all()
        .build()
        .map_err(|e| Net1Error::Runtime(e.to_string()))?;
    let guard = Guard::new(config.endpoints).map_err(Net1Error::Http)?;
    let state = Arc::new(State {
        rt,
        facebook: FacebookNet::new(guard.clone(), PageRefTable::default(), config.credentials),
        catalog: CatalogNet::new(guard),
    });

    let s = Arc::clone(&state);
    registry
        .register(
            "facebook.discoverPages",
            Group::Read,
            Lane::Slow,
            move |_ctx, args| discover_pages(&s, args),
        )
        .map_err(Net1Error::Register)?;
    let s = Arc::clone(&state);
    registry
        .register(
            "facebook.saveAccount",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| save_account(&s, ctx, args),
        )
        .map_err(Net1Error::Register)?;
    let s = state;
    registry
        .register(
            "catalog.loadCountry",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| load_country(&s, ctx, args),
        )
        .map_err(Net1Error::Register)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscoverArgs {
    token: String,
    app_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveArgs {
    page_ref: String,
    page_name: Option<String>,
    avatar_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LoadArgs {
    code: String,
    #[serde(default)]
    force_refresh: bool,
}

/// Parses `args`. The serde message is not passed on: it can quote the offending value, which may be a token.
fn parse_args<'a, T: Deserialize<'a>>(args: &'a str, op: &str) -> Result<T, OpError> {
    serde_json::from_str(args)
        .map_err(|_| coded(ERR_INVALID_REQUEST, format!("invalid arguments for {op}")))
}

fn coded(code: i64, message: String) -> OpError {
    OpError::Coded { code, message }
}

fn net_error(e: NetError) -> OpError {
    match e {
        NetError::Unavailable(m) => coded(ERR_NET_UNAVAILABLE, m),
        NetError::Rejected(m) => coded(ERR_NET_REJECTED, m),
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> OpResult {
    serde_json::to_string(value)
        .map_err(|_| coded(ERR_INTERNAL, "cannot encode the reply".to_string()))
}

fn discover_pages(state: &State, args: &str) -> OpResult {
    let args: DiscoverArgs = parse_args(args, "facebook.discoverPages")?;
    let out = state
        .rt
        .block_on(state.facebook.discover(&args.token, args.app_id.as_deref()))
        .map_err(net_error)?;
    to_json(&out)
}

fn save_account(state: &State, ctx: &OpCtx, args: &str) -> OpResult {
    let args: SaveArgs = parse_args(args, "facebook.saveAccount")?;
    let entry = state.facebook.refs().get(&args.page_ref).ok_or_else(|| {
        coded(
            ERR_PAGE_REF_EXPIRED,
            "Phiên chọn Page đã hết hạn. Tải lại danh sách Page.".to_string(),
        )
    })?;
    let verified = state
        .rt
        .block_on(state.facebook.verify(&entry))
        .map_err(net_error)?;
    let page_name = args
        .page_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or(verified.name.clone(), String::from);
    let avatar_url = args.avatar_url.or_else(|| entry.avatar_url.clone());
    let db_path = ctx.data_dir.join("rustsale.db");
    let conn = rustsale_core::db::init_db(&db_path.to_string_lossy())
        .map_err(|_| coded(ERR_INTERNAL, "cannot open the database".to_string()))?;
    rustsale_core::commands::save_managed_facebook_account_internal(
        &conn,
        rustsale_core::models::SaveFacebookAccountRequest {
            page_id: verified.id,
            page_name: Some(page_name),
            avatar_url,
            access_token: entry.token.expose().to_string(),
            granted_scopes: Some(verified.scopes),
        },
    )
    // The core's messages name the failing step, not the token.
    .map_err(OpError::Domain)?;
    state.facebook.refs().remove(&args.page_ref);
    Ok("{\"ok\":true}".to_string())
}

fn load_country(state: &State, ctx: &OpCtx, args: &str) -> OpResult {
    let args: LoadArgs = parse_args(args, "catalog.loadCountry")?;
    let status = state
        .rt
        .block_on(state.catalog.load_country(
            &ctx.data_dir,
            &ctx.events,
            &args.code,
            args.force_refresh,
        ))
        .map_err(|e| match e {
            LoadError::Busy => coded(ERR_BUSY, "Quốc gia này đang được tải.".to_string()),
            LoadError::BadCountry(code) => {
                coded(ERR_INVALID_REQUEST, format!("unknown country code {code}"))
            }
            LoadError::Failed(m) => OpError::Domain(m),
        })?;
    to_json(&status)
}
