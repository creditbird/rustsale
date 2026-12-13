//! License configuration, build-time/env Supabase validation (Q1), and VietQR defaults (Q2).
//!
//! Fail-closed public-key guard mirrors `scripts/v4/build-config/validate.ts`:
//! - Never accepts `sb_secret_` keys or non-`anon` JWTs.
//! - Never prints or echoes key material in errors, logs, or `Debug` output.
//! - Production configs strictly require `https://` URLs with no embedded credentials or line breaks.

use crate::license::types::HardwareInfo;
use base64::Engine;
use std::fmt;
use std::time::Duration;
use url::Url;

/// Environment variable holding the Supabase project URL (`https://...`).
pub const ENV_SUPABASE_URL: &str = "RUSTSALE_SUPABASE_URL";
/// Environment variable holding the Supabase public anon/publishable key.
pub const ENV_SUPABASE_ANON_KEY: &str = "RUSTSALE_SUPABASE_ANON_KEY";

/// Optional environment overrides for VietQR bank details (locked Q2).
pub const ENV_VIETQR_BANK_ID: &str = "RUSTSALE_VIETQR_BANK_ID";
pub const ENV_VIETQR_ACCOUNT_NO: &str = "RUSTSALE_VIETQR_ACCOUNT_NO";
pub const ENV_VIETQR_ACCOUNT_NAME: &str = "RUSTSALE_VIETQR_ACCOUNT_NAME";

/// Default VietQR bank details (parity with `app/stores/license.ts`).
pub const DEFAULT_VIETQR_BANK_ID: &str = "ICB";
pub const DEFAULT_VIETQR_ACCOUNT_NO: &str = "101874355801";
pub const DEFAULT_VIETQR_ACCOUNT_NAME: &str = "TRAN TRONG TRI";

/// Per-call HTTP timeout for Supabase requests.
pub const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
/// Payment status polling interval (parity with `PAYMENT_POLL_INTERVAL_MS = 3000`).
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(3);
/// Hard cap on payment poll ticks (600 ticks * 3 s = 30 minutes).
pub const DEFAULT_MAX_POLL_TICKS: u32 = 600;
/// Periodic background re-verification interval for headless instances (locked Q3: 6 hours).
pub const DEFAULT_REVERIFY_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// Why Supabase configuration was rejected. Never contains key or URL values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    MissingUrl,
    InvalidUrl,
    NonHttpsUrl,
    MissingAnonKey,
    InvalidAnonKey,
    WrongKeyRole,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingUrl => {
                f.write_str("RUSTSALE_SUPABASE_URL is missing, empty, or a placeholder")
            }
            Self::InvalidUrl => {
                f.write_str("RUSTSALE_SUPABASE_URL is malformed or contains invalid characters")
            }
            Self::NonHttpsUrl => f.write_str("RUSTSALE_SUPABASE_URL must use https://"),
            Self::MissingAnonKey => {
                f.write_str("RUSTSALE_SUPABASE_ANON_KEY is missing, empty, or a placeholder")
            }
            Self::InvalidAnonKey => f.write_str(
                "RUSTSALE_SUPABASE_ANON_KEY is neither an sb_publishable_ key nor a valid JWT",
            ),
            Self::WrongKeyRole => f.write_str(
                "RUSTSALE_SUPABASE_ANON_KEY is not a public key (secret key or non-anon JWT)",
            ),
        }
    }
}

/// Validated Supabase endpoint configuration. Redacts `anon_key` in `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct SupabaseConfig {
    base_url: Url,
    base_url_trimmed: String,
    anon_key: String,
    allow_loopback_http: bool,
}

impl fmt::Debug for SupabaseConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SupabaseConfig")
            .field("base_url", &self.base_url_trimmed)
            .field("anon_key", &"<redacted>")
            .field("allow_loopback_http", &self.allow_loopback_http)
            .finish()
    }
}

impl SupabaseConfig {
    /// Validates a production Supabase URL + public anon/publishable key pair.
    ///
    /// # Errors
    /// Returns [`ConfigError`] (never echoing secrets) when the URL is not `https://` or the key
    /// fails the fail-closed public-key guard.
    pub fn validate(raw_url: &str, raw_key: &str) -> Result<Self, ConfigError> {
        let trimmed_url = raw_url.trim();
        if !is_real(trimmed_url) {
            return Err(ConfigError::MissingUrl);
        }
        if has_line_break(trimmed_url) {
            return Err(ConfigError::InvalidUrl);
        }
        if !trimmed_url.starts_with("https://") {
            return Err(ConfigError::NonHttpsUrl);
        }
        let parsed = Url::parse(trimmed_url).map_err(|_| ConfigError::InvalidUrl)?;
        if parsed.scheme() != "https" {
            return Err(ConfigError::NonHttpsUrl);
        }
        if parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(ConfigError::InvalidUrl);
        }

        let clean_key = validate_anon_key(raw_key)?;
        let base_url_trimmed = trimmed_url.trim_end_matches('/').to_string();
        let base_url = Url::parse(&base_url_trimmed).map_err(|_| ConfigError::InvalidUrl)?;
        Ok(Self {
            base_url,
            base_url_trimmed,
            anon_key: clean_key,
            allow_loopback_http: false,
        })
    }

    /// Loopback HTTP config for local `127.0.0.1` mock-server tests only.
    ///
    /// # Errors
    /// Rejects non-`127.0.0.1` hosts or non-`http` URLs.
    #[cfg(any(test, feature = "test-support"))]
    pub fn for_test_http(raw_url: &str, anon_key: &str) -> Result<Self, ConfigError> {
        let trimmed_url = raw_url.trim().trim_end_matches('/');
        let parsed = Url::parse(trimmed_url).map_err(|_| ConfigError::InvalidUrl)?;
        if parsed.scheme() != "http" || parsed.host_str() != Some("127.0.0.1") {
            return Err(ConfigError::InvalidUrl);
        }
        if anon_key.trim().is_empty() || has_line_break(anon_key) {
            return Err(ConfigError::InvalidAnonKey);
        }
        Ok(Self {
            base_url: parsed,
            base_url_trimmed: trimmed_url.to_string(),
            anon_key: anon_key.trim().to_string(),
            allow_loopback_http: true,
        })
    }

    /// Resolves Supabase configuration from `lookup` (runtime env), falling back to optional
    /// build-time `option_env!` values. Returns `Ok(None)` when neither variable is set.
    ///
    /// # Errors
    /// Returns [`ConfigError`] when variables are set but fail validation (caller must fail closed).
    pub fn resolve<F>(lookup: F) -> Result<Option<Self>, ConfigError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let raw_url = lookup(ENV_SUPABASE_URL)
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("RUSTSALE_SUPABASE_URL").map(str::to_string));
        let raw_key = lookup(ENV_SUPABASE_ANON_KEY)
            .filter(|v| !v.trim().is_empty())
            .or_else(|| option_env!("RUSTSALE_SUPABASE_ANON_KEY").map(str::to_string));

        match (raw_url, raw_key) {
            (None, None) => Ok(None),
            (Some(u), Some(k)) => Self::validate(&u, &k).map(Some),
            (None, Some(_)) => Err(ConfigError::MissingUrl),
            (Some(_), None) => Err(ConfigError::MissingAnonKey),
        }
    }

    pub fn base_url(&self) -> &Url {
        &self.base_url
    }

    pub fn base_url_str(&self) -> &str {
        &self.base_url_trimmed
    }

    pub fn anon_key(&self) -> &str {
        &self.anon_key
    }

    pub fn allow_loopback_http(&self) -> bool {
        self.allow_loopback_http
    }
}

/// VietQR bank configuration (locked Q2: `DEFAULT_VIETQR_*` + optional `RUSTSALE_VIETQR_*` env).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VietQrConfig {
    pub bank_id: String,
    pub account_no: String,
    pub account_name: String,
}

impl Default for VietQrConfig {
    fn default() -> Self {
        Self {
            bank_id: DEFAULT_VIETQR_BANK_ID.to_string(),
            account_no: DEFAULT_VIETQR_ACCOUNT_NO.to_string(),
            account_name: DEFAULT_VIETQR_ACCOUNT_NAME.to_string(),
        }
    }
}

impl VietQrConfig {
    pub fn resolve<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let pick = |var: &str, default: &str| {
            lookup(var)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| default.to_string())
        };
        Self {
            bank_id: pick(ENV_VIETQR_BANK_ID, DEFAULT_VIETQR_BANK_ID),
            account_no: pick(ENV_VIETQR_ACCOUNT_NO, DEFAULT_VIETQR_ACCOUNT_NO),
            account_name: pick(ENV_VIETQR_ACCOUNT_NAME, DEFAULT_VIETQR_ACCOUNT_NAME),
        }
    }

    pub fn from_process_env() -> Self {
        Self::resolve(|k| std::env::var(k).ok())
    }
}

/// Combined license service configuration.
#[derive(Debug, Clone, Default)]
pub struct LicenseConfig {
    pub supabase: Option<SupabaseConfig>,
    pub vietqr: VietQrConfig,
}

impl LicenseConfig {
    /// Resolves Supabase (fail-closed) and VietQR configuration from the process environment and
    /// optional build-time variables. Invalid Supabase settings log a non-secret warning to stderr
    /// and leave `supabase: None` (unconfigured, zero network calls).
    pub fn from_process_env() -> Self {
        let supabase = match SupabaseConfig::resolve(|k| std::env::var(k).ok()) {
            Ok(cfg) => cfg,
            Err(err) => {
                eprintln!("rustsale-engine: ignoring invalid Supabase config (fail-closed): {err}");
                None
            }
        };
        Self {
            supabase,
            vietqr: VietQrConfig::from_process_env(),
        }
    }
}

/// Runtime tuning options (overridable in tests for short poll/reverify intervals and fixed HWID).
#[derive(Debug, Clone)]
pub struct LicenseOptions {
    pub http_timeout: Duration,
    pub poll_interval: Duration,
    pub max_poll_ticks: u32,
    pub reverify_interval: Duration,
    pub run_startup_check: bool,
    pub hardware_override: Option<HardwareInfo>,
}

impl Default for LicenseOptions {
    fn default() -> Self {
        Self {
            http_timeout: DEFAULT_HTTP_TIMEOUT,
            poll_interval: DEFAULT_POLL_INTERVAL,
            max_poll_ticks: DEFAULT_MAX_POLL_TICKS,
            reverify_interval: DEFAULT_REVERIFY_INTERVAL,
            run_startup_check: true,
            hardware_override: None,
        }
    }
}

fn has_line_break(s: &str) -> bool {
    s.contains('\n') || s.contains('\r')
}

fn has_whitespace_or_junk(s: &str) -> bool {
    s.chars()
        .any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '#')
}

fn is_real(value: &str) -> bool {
    let v = value.trim();
    !(v.is_empty()
        || v.contains("your-project-ref")
        || v.contains("your_supabase")
        || v.contains("xyzcompany"))
}

fn strip_quotes_and_comment(raw: &str) -> String {
    let value = raw.trim();
    for quote in ['"', '\''] {
        let Some(rest) = value.strip_prefix(quote) else {
            continue;
        };
        let Some((inner, after)) = rest.split_once(quote) else {
            continue;
        };
        let trailing = after.trim_start();
        if trailing.is_empty() || trailing.starts_with('#') {
            return inner.to_string();
        }
    }
    if value.starts_with('#') {
        return String::new();
    }
    let mut prev_ws = false;
    for (idx, ch) in value.char_indices() {
        if ch == '#' && idx > 0 && prev_ws {
            return value.get(..idx).unwrap_or("").trim_end().to_string();
        }
        prev_ws = ch.is_whitespace();
    }
    value.to_string()
}

fn check_jwt_role(token: &str) -> Result<(), ConfigError> {
    let mut parts = token.split('.');
    let (Some(head), Some(payload), Some(sig), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(ConfigError::InvalidAnonKey);
    };
    if head.is_empty() || payload.is_empty() || sig.is_empty() {
        return Err(ConfigError::InvalidAnonKey);
    }
    let unpadded = payload.trim_end_matches('=');
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(unpadded)
        .map_err(|_| ConfigError::InvalidAnonKey)?;
    if base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes) != unpadded {
        return Err(ConfigError::InvalidAnonKey);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| ConfigError::InvalidAnonKey)?;
    let claims: serde_json::Value =
        serde_json::from_str(text).map_err(|_| ConfigError::InvalidAnonKey)?;
    let Some(role) = claims
        .as_object()
        .and_then(|obj| obj.get("role"))
        .and_then(serde_json::Value::as_str)
    else {
        return Err(ConfigError::InvalidAnonKey);
    };
    if role == "anon" {
        Ok(())
    } else {
        Err(ConfigError::WrongKeyRole)
    }
}

/// Validates a Supabase public key (mirrors `scripts/v4/build-config/validate.ts::checkAnonKey`).
pub fn validate_anon_key(raw_key: &str) -> Result<String, ConfigError> {
    if !is_real(raw_key) {
        return Err(ConfigError::MissingAnonKey);
    }
    if has_line_break(raw_key) {
        return Err(ConfigError::InvalidAnonKey);
    }
    let trimmed = raw_key.trim();
    let cleaned = strip_quotes_and_comment(trimmed);
    if trimmed.contains("sb_secret_") || cleaned.contains("sb_secret_") {
        return Err(ConfigError::WrongKeyRole);
    }
    if cleaned != trimmed {
        return match check_jwt_role(&cleaned) {
            Err(ConfigError::WrongKeyRole) => Err(ConfigError::WrongKeyRole),
            _ => Err(ConfigError::InvalidAnonKey),
        };
    }
    let has_junk = has_whitespace_or_junk(trimmed);
    if let Some(rest) = trimmed.strip_prefix("sb_publishable_") {
        if rest.is_empty() || has_junk {
            return Err(ConfigError::InvalidAnonKey);
        }
        return Ok(trimmed.to_string());
    }
    if has_junk {
        return match check_jwt_role(trimmed) {
            Err(ConfigError::WrongKeyRole) => Err(ConfigError::WrongKeyRole),
            _ => Err(ConfigError::InvalidAnonKey),
        };
    }
    check_jwt_role(trimmed)?;
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_jwt(payload_json: &str) -> String {
        let head = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256"}"#);
        let body = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
        format!("{head}.{body}.sigpart")
    }

    #[test]
    fn accepts_anon_jwt_and_publishable_key_with_https() {
        let anon_jwt = make_jwt(r#"{"role":"anon","iss":"supabase"}"#);
        let cfg = SupabaseConfig::validate("https://proj.supabase.co/", &anon_jwt).unwrap();
        assert_eq!(cfg.base_url_str(), "https://proj.supabase.co");
        assert!(!cfg.allow_loopback_http());
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains(&anon_jwt), "Debug must redact anon_key");
        assert!(dbg.contains("<redacted>"));

        let pub_cfg =
            SupabaseConfig::validate("https://proj.supabase.co", "sb_publishable_abc123").unwrap();
        assert_eq!(pub_cfg.anon_key(), "sb_publishable_abc123");
    }

    #[test]
    fn rejects_secret_keys_non_anon_jwts_and_non_https_urls() {
        let service_jwt = make_jwt(r#"{"role":"service_role"}"#);
        assert_eq!(
            SupabaseConfig::validate("https://proj.supabase.co", &service_jwt),
            Err(ConfigError::WrongKeyRole)
        );
        assert_eq!(
            SupabaseConfig::validate("https://proj.supabase.co", "sb_secret_live_123"),
            Err(ConfigError::WrongKeyRole)
        );
        assert_eq!(
            SupabaseConfig::validate("https://proj.supabase.co", "\"sb_secret_live_123\""),
            Err(ConfigError::WrongKeyRole)
        );
        assert_eq!(
            SupabaseConfig::validate("https://proj.supabase.co", "not-a-jwt"),
            Err(ConfigError::InvalidAnonKey)
        );
        let anon_jwt = make_jwt(r#"{"role":"anon"}"#);
        assert_eq!(
            SupabaseConfig::validate("http://proj.supabase.co", &anon_jwt),
            Err(ConfigError::NonHttpsUrl)
        );
        assert_eq!(
            SupabaseConfig::validate("http://127.0.0.1:8080", &anon_jwt),
            Err(ConfigError::NonHttpsUrl)
        );
        assert_eq!(
            SupabaseConfig::validate("https://user:pass@proj.supabase.co", &anon_jwt),
            Err(ConfigError::InvalidUrl)
        );
        assert_eq!(
            SupabaseConfig::validate("https://your-project-ref.supabase.co", &anon_jwt),
            Err(ConfigError::MissingUrl)
        );
        let quoted_anon = format!("\"{anon_jwt}\"");
        assert_eq!(
            SupabaseConfig::validate("https://proj.supabase.co", &quoted_anon),
            Err(ConfigError::InvalidAnonKey)
        );
    }

    #[test]
    fn vietqr_defaults_and_env_overrides() {
        let defaults = VietQrConfig::resolve(|_| None);
        assert_eq!(defaults.bank_id, DEFAULT_VIETQR_BANK_ID);
        assert_eq!(defaults.account_no, DEFAULT_VIETQR_ACCOUNT_NO);
        assert_eq!(defaults.account_name, DEFAULT_VIETQR_ACCOUNT_NAME);

        let custom = VietQrConfig::resolve(|k| match k {
            ENV_VIETQR_BANK_ID => Some(String::from(" VCB ")),
            ENV_VIETQR_ACCOUNT_NO => Some(String::from("99998888")),
            ENV_VIETQR_ACCOUNT_NAME => Some(String::from("  ")),
            _ => None,
        });
        assert_eq!(custom.bank_id, "VCB");
        assert_eq!(custom.account_no, "99998888");
        assert_eq!(custom.account_name, DEFAULT_VIETQR_ACCOUNT_NAME);
    }
}
