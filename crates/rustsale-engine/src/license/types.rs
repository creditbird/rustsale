//! Wire types, redacted session storage, events, and stable error codes for `license.*` ops.
//!
//! Security boundary (`docs/v4/license-move-to-engine.md` §2):
//! - `StoredSession`, `LicenseSignInArgs`, and `LicenseRegisterArgs` redact secrets in `Debug`.
//! - `LicenseSnapshot`, `LicenseChangedEvent`, and `LicensePaymentUpdatedEvent` never contain
//!   `access_token`, `refresh_token`, or passwords.

use crate::dispatch::OpError;
use crate::proto::{ERR_BUSY, ERR_INVALID_REQUEST, MSG_BUSY};
use serde::{Deserialize, Serialize};
use std::fmt;

/// `SecretStore` key name holding the persisted license session (`[a-z0-9_]{1,64}`).
pub const LICENSE_SESSION_SECRET_NAME: &str = "license_session";

/// Stable numeric error codes for `license.*` ops (`OpError::Coded`).
pub const ERR_LICENSE_UNCONFIGURED: i64 = -230;
pub const ERR_LICENSE_UNAUTHENTICATED: i64 = -231;
pub const ERR_LICENSE_INVALID_CREDENTIALS: i64 = -232;
pub const ERR_LICENSE_NETWORK_ERROR: i64 = -233;
pub const ERR_LICENSE_DEVICE_NOT_FOUND: i64 = -234;
pub const ERR_LICENSE_PAYMENT_FAILED: i64 = -235;
pub const ERR_LICENSE_SECRET_STORE_ERROR: i64 = -236;

/// Stable string codes (TSX maps these to localized UI copy; engine never returns raw secrets).
pub const CODE_LICENSE_UNCONFIGURED: &str = "LICENSE_UNCONFIGURED";
pub const CODE_LICENSE_UNAUTHENTICATED: &str = "LICENSE_UNAUTHENTICATED";
pub const CODE_LICENSE_INVALID_CREDENTIALS: &str = "LICENSE_INVALID_CREDENTIALS";
pub const CODE_LICENSE_NETWORK_ERROR: &str = "LICENSE_NETWORK_ERROR";
pub const CODE_LICENSE_DEVICE_NOT_FOUND: &str = "LICENSE_DEVICE_NOT_FOUND";
pub const CODE_LICENSE_PAYMENT_FAILED: &str = "LICENSE_PAYMENT_FAILED";
pub const CODE_LICENSE_SECRET_STORE_ERROR: &str = "LICENSE_SECRET_STORE_ERROR";

/// Unsolicited event names (kebab-case per `WORKER_PROTOCOL.md` §8 and #214 S1).
pub const EVENT_LICENSE_CHANGED: &str = "license-changed";
pub const EVENT_LICENSE_PAYMENT_UPDATED: &str = "license-payment-updated";

/// Hardware fingerprint reported by the engine (byte-identical to `rustsale_core::commands::get_hardware_id`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HardwareInfo {
    pub hardware_id: String,
    pub hostname: String,
    pub os_info: String,
}

impl From<rustsale_core::commands::HardwareInfo> for HardwareInfo {
    fn from(v: rustsale_core::commands::HardwareInfo) -> Self {
        Self {
            hardware_id: v.hardware_id,
            hostname: v.hostname,
            os_info: v.os_info,
        }
    }
}

/// Authenticated user identity (non-secret).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseUser {
    pub id: String,
    pub email: String,
}

/// Session persisted inside `SecretStore` under `license_session`. Never leaves the engine.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredSession {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub user: LicenseUser,
}

impl fmt::Debug for StoredSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredSession")
            .field("access_token", &"<redacted>")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "<redacted>"),
            )
            .field("expires_at", &self.expires_at)
            .field("user", &self.user)
            .finish()
    }
}

/// Registered device record from `/rest/v1/user_devices`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserDevice {
    pub id: String,
    pub user_id: String,
    pub hardware_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub os_info: String,
    #[serde(default = "default_device_status")]
    pub status: String,
    #[serde(default)]
    pub last_active: String,
    #[serde(default)]
    pub created_at: String,
}

fn default_device_status() -> String {
    String::from("active")
}

/// Verification outcome matching `app/stores/license.ts::DeviceVerificationResult`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeviceVerificationResult {
    pub allowed: bool,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_devices: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_devices: Option<u32>,
}

impl DeviceVerificationResult {
    pub fn simple(allowed: bool, reason: impl Into<String>) -> Self {
        Self {
            allowed,
            reason: reason.into(),
            device_id: None,
            plan_id: None,
            expires_at: None,
            max_devices: None,
            current_devices: None,
        }
    }
}

/// Subscription plan matching `app/stores/license.ts::SubscriptionPlan`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubscriptionPlan {
    pub id: String,
    pub name: String,
    pub price: u64,
    pub duration_days: u32,
    pub max_devices: u32,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge_text: Option<String>,
    #[serde(default = "default_true")]
    pub is_active: bool,
    #[serde(default)]
    pub sort_order: i32,
}

fn default_true() -> bool {
    true
}

/// Offline fallback plans (exact parity with `DEFAULT_PLANS` in `app/stores/license.ts`).
pub fn default_plans() -> Vec<SubscriptionPlan> {
    vec![
        SubscriptionPlan {
            id: String::from("pro"),
            name: String::from("PRO Plan"),
            price: 199_000,
            duration_days: 30,
            max_devices: 3,
            description: String::from(
                "Bao gồm 3 thiết bị + đầy đủ tính năng Scraper & Zalo/Email Outreach.",
            ),
            badge_text: Some(String::from("PRO Plan")),
            is_active: true,
            sort_order: 1,
        },
        SubscriptionPlan {
            id: String::from("enterprise"),
            name: String::from("ENTERPRISE Plan"),
            price: 499_000,
            duration_days: 30,
            max_devices: 10,
            description: String::from(
                "Bao gồm 10 thiết bị + tốc độ Scraper ưu tiên & hỗ trợ 24/7.",
            ),
            badge_text: Some(String::from("ENTERPRISE Plan")),
            is_active: true,
            sort_order: 2,
        },
    ]
}

/// Payment order returned by Supabase `/rest/v1/payment_transactions`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PaymentTransaction {
    pub id: String,
    pub order_code: u64,
    pub user_id: String,
    pub amount: u64,
    pub provider: String,
    pub plan_id: String,
    pub duration_days: u32,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payment_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_code_url: Option<String>,
    #[serde(default)]
    pub created_at: String,
}

/// Builds the SePay / VietQR transfer memo for `order_code` (parity with `transferMemoFor`).
pub fn transfer_memo_for(order_code: u64) -> String {
    format!("RS SEVQR TKPRS {order_code}")
}

/// Redacted license snapshot returned over NDJSON. Never holds session tokens.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseSnapshot {
    pub configured: bool,
    pub verified: bool,
    pub hardware: HardwareInfo,
    pub user: Option<LicenseUser>,
    pub verification: DeviceVerificationResult,
    pub devices: Vec<UserDevice>,
    pub active_payment: Option<PaymentTransaction>,
    pub polling: bool,
}

/// Payload for `{"event":"license-changed","data":...}` (snake_case, no tokens).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseChangedEvent {
    pub configured: bool,
    pub verified: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<LicenseUser>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_devices: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_devices: Option<u32>,
}

impl LicenseChangedEvent {
    pub fn from_snapshot(snap: &LicenseSnapshot) -> Self {
        Self {
            configured: snap.configured,
            verified: snap.verified,
            reason: snap.verification.reason.clone(),
            user: snap.user.clone(),
            plan_id: snap.verification.plan_id.clone(),
            expires_at: snap.verification.expires_at.clone(),
            max_devices: snap.verification.max_devices,
            current_devices: snap.verification.current_devices,
        }
    }
}

/// Payload for `{"event":"license-payment-updated","data":...}` (snake_case, QR URL only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicensePaymentUpdatedEvent {
    pub order_code: u64,
    pub plan_id: String,
    pub status: String,
    pub polling: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_code_url: Option<String>,
    pub transfer_memo: String,
}

impl LicensePaymentUpdatedEvent {
    pub fn from_tx(tx: &PaymentTransaction, polling: bool) -> Self {
        Self {
            order_code: tx.order_code,
            plan_id: tx.plan_id.clone(),
            status: tx.status.clone(),
            polling,
            qr_code_url: tx.qr_code_url.clone(),
            transfer_memo: transfer_memo_for(tx.order_code),
        }
    }
}

// ------------------------------------------------------------------ op args

#[derive(Debug, Default, Deserialize)]
pub struct LicenseStatusArgs {
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Default, Deserialize)]
pub struct LicensePaymentStatusArgs {
    #[serde(default)]
    pub order_code: Option<u64>,
}

#[derive(Deserialize)]
pub struct LicenseSignInArgs {
    pub email: String,
    pub password: String,
}

impl fmt::Debug for LicenseSignInArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LicenseSignInArgs")
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .finish()
    }
}

#[derive(Deserialize)]
pub struct LicenseRegisterArgs {
    pub email: String,
    pub password: String,
}

impl fmt::Debug for LicenseRegisterArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LicenseRegisterArgs")
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .finish()
    }
}

#[derive(Debug, Deserialize)]
pub struct LicenseRevokeDeviceArgs {
    pub device_id: String,
}

#[derive(Debug, Deserialize)]
pub struct LicenseCreatePaymentArgs {
    pub plan_id: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct LicenseStopPaymentPollingArgs {
    #[serde(default)]
    pub cancel_order: bool,
}

// --------------------------------------------------------------- op replies

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicensePlansReply {
    pub plans: Vec<SubscriptionPlan>,
    pub fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicensePaymentStatusReply {
    pub transaction: Option<PaymentTransaction>,
    pub polling: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseRegisterReply {
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseCreatePaymentReply {
    pub transaction: PaymentTransaction,
    pub polling: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LicenseStopPaymentPollingReply {
    pub stopped: bool,
}

// ------------------------------------------------------------------- errors

/// Structured domain errors for `license.*` ops. Never carries raw secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LicenseError {
    InvalidRequest(String),
    Busy,
    Unconfigured,
    Unauthenticated,
    InvalidCredentials,
    NetworkError,
    DeviceNotFound,
    PaymentFailed,
    SecretStoreError,
}

impl LicenseError {
    pub fn into_op_error(self) -> OpError {
        match self {
            Self::InvalidRequest(msg) => OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: msg,
            },
            Self::Busy => OpError::Coded {
                code: ERR_BUSY,
                message: String::from(MSG_BUSY),
            },
            Self::Unconfigured => OpError::Coded {
                code: ERR_LICENSE_UNCONFIGURED,
                message: String::from(CODE_LICENSE_UNCONFIGURED),
            },
            Self::Unauthenticated => OpError::Coded {
                code: ERR_LICENSE_UNAUTHENTICATED,
                message: String::from(CODE_LICENSE_UNAUTHENTICATED),
            },
            Self::InvalidCredentials => OpError::Coded {
                code: ERR_LICENSE_INVALID_CREDENTIALS,
                message: String::from(CODE_LICENSE_INVALID_CREDENTIALS),
            },
            Self::NetworkError => OpError::Coded {
                code: ERR_LICENSE_NETWORK_ERROR,
                message: String::from(CODE_LICENSE_NETWORK_ERROR),
            },
            Self::DeviceNotFound => OpError::Coded {
                code: ERR_LICENSE_DEVICE_NOT_FOUND,
                message: String::from(CODE_LICENSE_DEVICE_NOT_FOUND),
            },
            Self::PaymentFailed => OpError::Coded {
                code: ERR_LICENSE_PAYMENT_FAILED,
                message: String::from(CODE_LICENSE_PAYMENT_FAILED),
            },
            Self::SecretStoreError => OpError::Coded {
                code: ERR_LICENSE_SECRET_STORE_ERROR,
                message: String::from(CODE_LICENSE_SECRET_STORE_ERROR),
            },
        }
    }
}

/// Validates a Supabase device UUID / hex identifier (`[0-9a-fA-F-]{1,64}`), preventing
/// PostgREST query-parameter injection (e.g. `&user_id=...`, `or=...`).
pub fn is_valid_device_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Redacts sensitive keys (`password`, `apikey`, `*token*`, `*secret*`) from an arbitrary JSON
/// string before diagnostic logging. Fails closed (`"<redacted>"`) on non-JSON input.
pub fn redact_sensitive_json(raw: &str) -> String {
    let Ok(mut val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return String::from("<redacted>");
    };
    redact_json_value(&mut val);
    serde_json::to_string(&val).unwrap_or_else(|_| String::from("<redacted>"))
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower == "password"
        || lower == "apikey"
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("authorization")
}

fn redact_json_value(val: &mut serde_json::Value) {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if is_sensitive_key(k) {
                    *v = serde_json::Value::String(String::from("<redacted>"));
                } else {
                    redact_json_value(v);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                redact_json_value(item);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_redacts_session_tokens_and_passwords() {
        let sess = StoredSession {
            access_token: String::from("super-secret-access-token"),
            refresh_token: Some(String::from("super-secret-refresh-token")),
            expires_at: Some(1_700_000_000),
            user: LicenseUser {
                id: String::from("u1"),
                email: String::from("a@example.com"),
            },
        };
        let s_dbg = format!("{sess:?}");
        assert!(!s_dbg.contains("super-secret-access-token"));
        assert!(!s_dbg.contains("super-secret-refresh-token"));
        assert!(s_dbg.contains("<redacted>"));

        let sign_in = LicenseSignInArgs {
            email: String::from("a@example.com"),
            password: String::from("my-top-secret-pw"),
        };
        let reg = LicenseRegisterArgs {
            email: String::from("a@example.com"),
            password: String::from("my-top-secret-pw"),
        };
        assert!(!format!("{sign_in:?}").contains("my-top-secret-pw"));
        assert!(!format!("{reg:?}").contains("my-top-secret-pw"));

        let redacted = redact_sensitive_json(
            r#"{"op":"license.signIn","args":{"email":"a@b.c","password":"my-top-secret-pw","access_token":"tok123"}}"#,
        );
        assert!(!redacted.contains("my-top-secret-pw"));
        assert!(!redacted.contains("tok123"));
        assert!(redacted.contains("a@b.c"));
        assert_eq!(redact_sensitive_json("not json with secret"), "<redacted>");
    }

    #[test]
    fn validates_device_id_strictly() {
        assert!(is_valid_device_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_valid_device_id("deadbeef-01"));
        assert!(!is_valid_device_id(""));
        assert!(!is_valid_device_id("abc&user_id=neq.0"));
        assert!(!is_valid_device_id("a,or=(id.gt.0)"));
        assert!(!is_valid_device_id("dev-2"));
        assert!(!is_valid_device_id(&"a".repeat(65)));
    }

    #[test]
    fn transfer_memo_matches_v3_format() {
        assert_eq!(transfer_memo_for(123_456_789), "RS SEVQR TKPRS 123456789");
    }
}
