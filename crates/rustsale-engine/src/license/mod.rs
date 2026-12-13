//! License authentication, device verification, subscription plans, and VietQR/SePay payment polling
//! inside `rustsale-engine` (`docs/v4/license-move-to-engine.md`, RS-V4 #230).
//!
//! ## Registered ops & lane placement
//!
//! | Op | Group | Lane | Notes |
//! |---|---|---|---|
//! | `license.status` | `Read` | `Fast` | Pure read-only cached snapshot (< 1 ms, zero network, zero secret mutation) |
//! | `license.stopPaymentPolling` | `Effect` | `Fast` | Pure in-memory epoch bump + cancel (< 1 ms, zero network) |
//! | `license.refresh` | `Effect` | `Slow` | Explicit server verification + token rotation/revocation |
//! | `license.plans` | `Read` | `Slow` | `/rest/v1/subscription_plans` with offline `DEFAULT_PLANS` fallback |
//! | `license.paymentStatus` | `Read` | `Slow` | Cached active order or one-shot `order_code` fetch filtered by signed-in `user_id` |
//! | `license.signIn` | `Effect` | `Slow` | `/auth/v1/token?grant_type=password` + `SecretStore` + verify |
//! | `license.register` | `Effect` | `Slow` | `/auth/v1/signup` (current session untouched) |
//! | `license.signOut` | `Effect` | `Slow` | Stops polling, best-effort `/auth/v1/logout`, deletes secret |
//! | `license.revokeDevice` | `Effect` | `Slow` | Strict UUID/hex `device_id` + `DELETE /rest/v1/user_devices` filtered by `user_id` |
//! | `license.createPayment` | `Effect` | `Slow` | `POST /rest/v1/payment_transactions` + starts cancellable 3 s poll task |
//!
//! Splitting read-only `license.status` (`Read` / `Fast`) from mutating `license.refresh`
//! (`Effect` / `Slow`) follows PR #300 review hardening so a read-only agent cannot rotate or
//! revoke sessions, and guarantees `license.status` + `license.stopPaymentPolling` never wait
//! behind slow outbound HTTP.

pub mod config;
pub mod http;
pub mod types;

use crate::dispatch::{EventSink, Group, Lane, OpResult, Registry};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use config::{LicenseConfig, LicenseOptions};
use http::{HttpError, HttpResponse, SupabaseHttpClient};
use reqwest::Method;
use rustsale_core::secret_store::{SecretError, SecretName, SecretStore};
use serde::Deserialize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::runtime::Runtime;
use tokio::sync::{watch, Semaphore};
use types::{
    default_plans, is_valid_device_id, transfer_memo_for, DeviceVerificationResult, HardwareInfo,
    LicenseChangedEvent, LicenseCreatePaymentArgs, LicenseCreatePaymentReply, LicenseError,
    LicensePaymentStatusArgs, LicensePaymentStatusReply, LicensePaymentUpdatedEvent,
    LicensePlansReply, LicenseRegisterArgs, LicenseRegisterReply, LicenseRevokeDeviceArgs,
    LicenseSignInArgs, LicenseSnapshot, LicenseStatusArgs, LicenseStopPaymentPollingArgs,
    LicenseStopPaymentPollingReply, LicenseUser, PaymentTransaction, StoredSession,
    SubscriptionPlan, UserDevice, EVENT_LICENSE_CHANGED, EVENT_LICENSE_PAYMENT_UPDATED,
    LICENSE_SESSION_SECRET_NAME,
};

const PROACTIVE_REFRESH_SKEW_SECS: i64 = 60;
const RUNTIME_SHUTDOWN_WAIT: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthFlowError {
    Unauthenticated,
    Transient,
}

#[derive(Debug, Deserialize)]
struct AuthUserResponse {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

#[derive(Deserialize)]
struct AuthTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_at: Option<i64>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    user: Option<AuthUserResponse>,
}

#[derive(Debug, Deserialize)]
struct SubscriptionRow {
    #[serde(default)]
    plan_id: Option<String>,
    #[serde(default)]
    max_devices: Option<u32>,
    #[serde(default)]
    expires_at: Option<String>,
}

struct PollTaskGuard(Arc<AtomicUsize>);

impl PollTaskGuard {
    fn enter(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(counter))
    }
}

impl Drop for PollTaskGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct LicenseState {
    configured: bool,
    verified: bool,
    hardware: HardwareInfo,
    session: Option<StoredSession>,
    session_loaded: bool,
    verification: DeviceVerificationResult,
    devices: Vec<UserDevice>,
    plans: Vec<SubscriptionPlan>,
    active_payment: Option<PaymentTransaction>,
    polling: bool,
    poll_epoch: u64,
    poll_cancel: Option<watch::Sender<bool>>,
    last_order_code: u64,
    last_emitted_change: Option<LicenseChangedEvent>,
    events: Option<EventSink>,
}

impl LicenseState {
    fn new(configured: bool, hardware: HardwareInfo) -> Self {
        let reason = if configured {
            "unauthenticated"
        } else {
            "unconfigured"
        };
        Self {
            configured,
            verified: false,
            hardware,
            session: None,
            session_loaded: false,
            verification: DeviceVerificationResult::simple(false, reason),
            devices: Vec::new(),
            plans: default_plans(),
            active_payment: None,
            polling: false,
            poll_epoch: 0,
            poll_cancel: None,
            last_order_code: 0,
            last_emitted_change: None,
            events: None,
        }
    }

    fn snapshot(&self) -> LicenseSnapshot {
        LicenseSnapshot {
            configured: self.configured,
            verified: self.verified,
            hardware: self.hardware.clone(),
            user: self.session.as_ref().map(|s| s.user.clone()),
            verification: self.verification.clone(),
            devices: self.devices.clone(),
            active_payment: self.active_payment.clone(),
            polling: self.polling,
        }
    }

    fn next_order_code(&mut self) -> u64 {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let tail = (ms % 1_000_000_000) as u64;
        let base = tail.max(100_000_000);
        let code = if base <= self.last_order_code {
            self.last_order_code.saturating_add(1)
        } else {
            base
        };
        self.last_order_code = code;
        code
    }

    fn cancel_poll_locked(&mut self) -> u64 {
        self.poll_epoch = self.poll_epoch.saturating_add(1);
        self.polling = false;
        if let Some(tx) = self.poll_cancel.take() {
            let _ = tx.send(true);
        }
        self.poll_epoch
    }
}

/// Bounds concurrent in-flight HTTP work per op kind so a slow upstream cannot pile up tasks.
struct OpSemaphores {
    auth: Semaphore,
    verify: Semaphore,
    plans: Semaphore,
    payment: Semaphore,
    payment_status: Semaphore,
    revoke: Semaphore,
}

impl OpSemaphores {
    fn new() -> Self {
        Self {
            auth: Semaphore::new(1),
            verify: Semaphore::new(1),
            plans: Semaphore::new(1),
            payment: Semaphore::new(1),
            payment_status: Semaphore::new(1),
            revoke: Semaphore::new(1),
        }
    }
}

struct Inner {
    config: LicenseConfig,
    options: LicenseOptions,
    http: Option<SupabaseHttpClient>,
    secret_store: Arc<dyn SecretStore>,
    secret_name: SecretName,
    state: Mutex<LicenseState>,
    refresh_lock: tokio::sync::Mutex<()>,
    sems: OpSemaphores,
    active_poll_tasks: Arc<AtomicUsize>,
    shutdown_tx: watch::Sender<bool>,
}

impl Inner {
    fn lock_state(&self) -> MutexGuard<'_, LicenseState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn attach_events(&self, events: EventSink) {
        let mut st = self.lock_state();
        st.events = Some(events);
    }

    fn emit_event<T: serde::Serialize>(&self, name: &str, payload: &T) {
        let Some(events) = self.lock_state().events.clone() else {
            return;
        };
        if let Ok(json) = serde_json::to_string(payload) {
            let _ = events.emit(name, &json);
        }
    }

    /// Emits `license-changed` only when the payload differs from the last emitted event
    /// (suppresses no-op event noise during periodic headless re-checks).
    fn emit_license_changed_if_changed(&self, snap: &LicenseSnapshot) {
        let ev = LicenseChangedEvent::from_snapshot(snap);
        let should_emit = {
            let mut st = self.lock_state();
            if st.last_emitted_change.as_ref() == Some(&ev) {
                false
            } else {
                st.last_emitted_change = Some(ev.clone());
                true
            }
        };
        if should_emit {
            self.emit_event(EVENT_LICENSE_CHANGED, &ev);
        }
    }

    fn emit_payment_updated(&self, ev: &LicensePaymentUpdatedEvent) {
        self.emit_event(EVENT_LICENSE_PAYMENT_UPDATED, ev);
    }

    /// Loads `license_session` from `SecretStore` once if not yet loaded into memory.
    async fn load_session_if_needed(&self) -> Option<StoredSession> {
        {
            let st = self.lock_state();
            if st.session_loaded {
                return st.session.clone();
            }
        }

        let store = Arc::clone(&self.secret_store);
        let name = self.secret_name.clone();
        let loaded = tokio::task::spawn_blocking(move || store.get(&name)).await;

        let parsed = match loaded {
            Ok(Ok(Some(secret_val))) => {
                match serde_json::from_str::<StoredSession>(secret_val.expose()) {
                    Ok(s) if !s.access_token.is_empty() && !s.user.id.is_empty() => Some(s),
                    _ => None,
                }
            }
            Ok(Ok(None)) => None,
            Ok(Err(err)) => {
                eprintln!("rustsale-engine: failed to read license_session secret: {err}");
                None
            }
            Err(_) => None,
        };

        let mut st = self.lock_state();
        if !st.session_loaded {
            st.session = parsed;
            st.session_loaded = true;
        }
        st.session.clone()
    }

    /// Persists `session` to `SecretStore`. Read-only `env` backends keep the session in engine RAM
    /// with a non-secret warning log (`docs/v4/license-move-to-engine.md` §2).
    async fn persist_session(&self, session: &StoredSession) -> Result<(), LicenseError> {
        let serialized =
            serde_json::to_string(session).map_err(|_| LicenseError::SecretStoreError)?;
        let store = Arc::clone(&self.secret_store);
        let name = self.secret_name.clone();
        let res = tokio::task::spawn_blocking(move || store.set(&name, &serialized)).await;
        match res {
            Ok(Ok(())) => Ok(()),
            Ok(Err(SecretError::ReadOnly { backend })) => {
                eprintln!(
                    "rustsale-engine: secret store ({backend}) is read-only; keeping refreshed license session in memory"
                );
                Ok(())
            }
            Ok(Err(err)) => {
                eprintln!("rustsale-engine: secret store write failed: {err}");
                Err(LicenseError::SecretStoreError)
            }
            Err(_) => Err(LicenseError::SecretStoreError),
        }
    }

    /// Deletes `license_session` from `SecretStore` (ignores `ReadOnly` on `env` backend).
    async fn delete_stored_session(&self) {
        let store = Arc::clone(&self.secret_store);
        let name = self.secret_name.clone();
        let res = tokio::task::spawn_blocking(move || store.delete(&name)).await;
        match res {
            Ok(Ok(())) | Ok(Err(SecretError::ReadOnly { .. })) | Err(_) => {}
            Ok(Err(err)) => {
                eprintln!("rustsale-engine: secret store delete failed: {err}");
            }
        }
    }

    /// Clears session, stops polling, deletes secret, and emits `license-changed` (`unauthenticated`).
    async fn handle_session_revoked(&self) -> LicenseSnapshot {
        let canceled_tx = {
            let mut st = self.lock_state();
            let had_polling = st.polling;
            st.cancel_poll_locked();
            let tx = st.active_payment.take();
            st.session = None;
            st.session_loaded = true;
            st.verified = false;
            st.devices.clear();
            let reason = if st.configured {
                "unauthenticated"
            } else {
                "unconfigured"
            };
            st.verification = DeviceVerificationResult::simple(false, reason);
            if had_polling {
                tx
            } else {
                None
            }
        };
        self.delete_stored_session().await;
        if let Some(tx) = canceled_tx {
            self.emit_payment_updated(&LicensePaymentUpdatedEvent::from_tx(&tx, false));
        }
        let snap = self.lock_state().snapshot();
        self.emit_license_changed_if_changed(&snap);
        snap
    }

    /// Refreshes the session via `/auth/v1/token?grant_type=refresh_token`. Serialized via
    /// `refresh_lock` so concurrent 401s rotate at most once.
    async fn refresh_access_token(
        &self,
        failed_access_token: &str,
    ) -> Result<StoredSession, AuthFlowError> {
        let Some(http) = &self.http else {
            return Err(AuthFlowError::Unauthenticated);
        };
        let _guard = self.refresh_lock.lock().await;

        let Some(current) = self.load_session_if_needed().await else {
            return Err(AuthFlowError::Unauthenticated);
        };
        if current.access_token != failed_access_token {
            return Ok(current);
        }
        let Some(refresh_token) = current.refresh_token.clone().filter(|t| !t.is_empty()) else {
            let _ = self.handle_session_revoked().await;
            return Err(AuthFlowError::Unauthenticated);
        };

        let body = serde_json::json!({ "refresh_token": refresh_token });
        let resp = http
            .send(
                Method::POST,
                "/auth/v1/token?grant_type=refresh_token",
                None,
                Some(&body),
                &[],
            )
            .await
            .map_err(|_| AuthFlowError::Transient)?;

        if resp.status == 401 || resp.status == 403 || resp.status == 400 {
            let _ = self.handle_session_revoked().await;
            return Err(AuthFlowError::Unauthenticated);
        }
        if !resp.is_success() {
            return Err(AuthFlowError::Transient);
        }

        let parsed: AuthTokenResponse = resp.json().map_err(|_| AuthFlowError::Transient)?;
        let Some(new_access) = parsed.access_token.filter(|s| !s.is_empty()) else {
            let _ = self.handle_session_revoked().await;
            return Err(AuthFlowError::Unauthenticated);
        };
        let new_refresh = parsed
            .refresh_token
            .filter(|s| !s.is_empty())
            .or(current.refresh_token);
        let new_expires_at = compute_expires_at(parsed.expires_at, parsed.expires_in);
        let new_user = LicenseUser {
            id: parsed
                .user
                .as_ref()
                .and_then(|u| u.id.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or(current.user.id),
            email: parsed
                .user
                .as_ref()
                .and_then(|u| u.email.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or(current.user.email),
        };

        let updated = StoredSession {
            access_token: new_access,
            refresh_token: new_refresh,
            expires_at: new_expires_at,
            user: new_user,
        };
        {
            let mut st = self.lock_state();
            st.session = Some(updated.clone());
            st.session_loaded = true;
        }
        if self.persist_session(&updated).await.is_err() {
            eprintln!("rustsale-engine: refreshed session kept in memory after persist failure");
        }
        Ok(updated)
    }

    async fn ensure_fresh_session(&self) -> Result<StoredSession, AuthFlowError> {
        let Some(session) = self.load_session_if_needed().await else {
            return Err(AuthFlowError::Unauthenticated);
        };
        let needs_proactive_refresh = session.expires_at.is_some_and(|exp| {
            exp <= Utc::now()
                .timestamp()
                .saturating_add(PROACTIVE_REFRESH_SKEW_SECS)
        }) && session
            .refresh_token
            .as_deref()
            .is_some_and(|t| !t.is_empty());

        if needs_proactive_refresh {
            match self.refresh_access_token(&session.access_token).await {
                Ok(refreshed) => Ok(refreshed),
                Err(AuthFlowError::Unauthenticated) => Err(AuthFlowError::Unauthenticated),
                Err(AuthFlowError::Transient) => Ok(session),
            }
        } else {
            Ok(session)
        }
    }

    /// Sends an authenticated Supabase request; refreshes the token once on `401` and retries.
    async fn authed_request(
        &self,
        method: Method,
        path_and_query: &str,
        body: Option<&serde_json::Value>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(HttpResponse, StoredSession), AuthFlowError> {
        let Some(http) = &self.http else {
            return Err(AuthFlowError::Unauthenticated);
        };
        let session = self.ensure_fresh_session().await?;
        let resp = http
            .send(
                method.clone(),
                path_and_query,
                Some(&session.access_token),
                body,
                extra_headers,
            )
            .await
            .map_err(|_| AuthFlowError::Transient)?;

        if resp.status != 401 {
            return Ok((resp, session));
        }

        let refreshed = self.refresh_access_token(&session.access_token).await?;
        let retry = http
            .send(
                method,
                path_and_query,
                Some(&refreshed.access_token),
                body,
                extra_headers,
            )
            .await
            .map_err(|_| AuthFlowError::Transient)?;

        if retry.status == 401 || retry.status == 403 {
            let _ = self.handle_session_revoked().await;
            return Err(AuthFlowError::Unauthenticated);
        }
        Ok((retry, refreshed))
    }

    async fn verify_device_fallback(
        &self,
        user_id: &str,
        hw: &HardwareInfo,
    ) -> Result<DeviceVerificationResult, AuthFlowError> {
        let encoded_uid = urlencoding::encode(user_id);
        let sub_path = format!("/rest/v1/subscriptions?user_id=eq.{encoded_uid}&select=*");
        let (sub_resp, _) = self
            .authed_request(Method::GET, &sub_path, None, &[])
            .await?;
        if sub_resp.status >= 500 || !sub_resp.is_success() {
            return Err(AuthFlowError::Transient);
        }
        let subs: Vec<SubscriptionRow> = sub_resp.json().unwrap_or_default();
        let sub = subs.first();
        let max_devices = sub.and_then(|s| s.max_devices).unwrap_or(1);
        let plan_id = sub.and_then(|s| s.plan_id.clone());
        let expires_at = sub
            .and_then(|s| s.expires_at.clone())
            .unwrap_or_else(|| (Utc::now() + ChronoDuration::days(7)).to_rfc3339());

        if DateTime::parse_from_rfc3339(&expires_at)
            .is_ok_and(|exp_dt| exp_dt.with_timezone(&Utc) < Utc::now())
        {
            return Ok(DeviceVerificationResult {
                allowed: false,
                reason: String::from("subscription_expired"),
                device_id: None,
                plan_id,
                expires_at: Some(expires_at),
                max_devices: Some(max_devices),
                current_devices: None,
            });
        }

        let dev_path = format!("/rest/v1/user_devices?user_id=eq.{encoded_uid}&select=*");
        let (dev_resp, _) = self
            .authed_request(Method::GET, &dev_path, None, &[])
            .await?;
        if dev_resp.status >= 500 || !dev_resp.is_success() {
            return Err(AuthFlowError::Transient);
        }
        let devices: Vec<UserDevice> = dev_resp.json().unwrap_or_default();
        if let Some(existing) = devices.iter().find(|d| d.hardware_id == hw.hardware_id) {
            if existing.status == "blocked" {
                return Ok(DeviceVerificationResult::simple(false, "device_blocked"));
            }
            return Ok(DeviceVerificationResult {
                allowed: true,
                reason: String::from("existing_device"),
                device_id: Some(existing.id.clone()),
                plan_id,
                expires_at: Some(expires_at),
                max_devices: Some(max_devices),
                current_devices: None,
            });
        }

        let active_count = devices.iter().filter(|d| d.status == "active").count() as u32;
        if active_count >= max_devices {
            return Ok(DeviceVerificationResult {
                allowed: false,
                reason: String::from("device_limit_exceeded"),
                device_id: None,
                plan_id,
                expires_at: Some(expires_at),
                max_devices: Some(max_devices),
                current_devices: Some(active_count),
            });
        }

        let reg_body = serde_json::json!({
            "user_id": user_id,
            "hardware_id": hw.hardware_id,
            "device_name": hw.hostname,
            "os_info": hw.os_info,
            "status": "active",
        });
        let (reg_resp, _) = self
            .authed_request(
                Method::POST,
                "/rest/v1/user_devices",
                Some(&reg_body),
                &[("Prefer", "return=representation")],
            )
            .await?;
        if reg_resp.status >= 500 || !reg_resp.is_success() {
            return Err(AuthFlowError::Transient);
        }
        let created = parse_single_or_array::<UserDevice>(&reg_resp);
        Ok(DeviceVerificationResult {
            allowed: true,
            reason: String::from("device_registered"),
            device_id: created.map(|d| d.id),
            plan_id,
            expires_at: Some(expires_at),
            max_devices: Some(max_devices),
            current_devices: None,
        })
    }

    async fn verify_device_with_server(
        &self,
        user_id: &str,
        hw: &HardwareInfo,
    ) -> Result<DeviceVerificationResult, AuthFlowError> {
        let rpc_body = serde_json::json!({
            "p_hardware_id": hw.hardware_id,
            "p_device_name": hw.hostname,
            "p_os_info": hw.os_info,
        });
        let (rpc_resp, _) = self
            .authed_request(
                Method::POST,
                "/rest/v1/rpc/check_or_register_device",
                Some(&rpc_body),
                &[],
            )
            .await?;
        if rpc_resp.is_success() {
            match rpc_resp.json::<DeviceVerificationResult>() {
                Ok(parsed) if !parsed.reason.is_empty() => return Ok(parsed),
                _ => {}
            }
        } else if rpc_resp.status >= 500 {
            return Err(AuthFlowError::Transient);
        }
        self.verify_device_fallback(user_id, hw).await
    }

    async fn fetch_user_devices(&self, user_id: &str) -> Result<Vec<UserDevice>, AuthFlowError> {
        let encoded_uid = urlencoding::encode(user_id);
        let path = format!(
            "/rest/v1/user_devices?user_id=eq.{encoded_uid}&select=*&order=created_at.desc"
        );
        let (resp, _) = self.authed_request(Method::GET, &path, None, &[]).await?;
        if resp.is_success() {
            Ok(resp.json().unwrap_or_default())
        } else if resp.status >= 500 {
            Err(AuthFlowError::Transient)
        } else {
            Ok(Vec::new())
        }
    }

    /// Runs full verification while holding `sems.verify` (caller supplies permit so internal
    /// callers serialize cleanly while external `license.refresh` can fail fast with `ERR_BUSY`).
    async fn refresh_verification_with_permit(&self, emit_event: bool) -> LicenseSnapshot {
        if self.http.is_none() {
            let mut st = self.lock_state();
            st.configured = false;
            st.verified = false;
            st.verification = DeviceVerificationResult::simple(false, "unconfigured");
            return st.snapshot();
        }

        let had_session = self.load_session_if_needed().await.is_some();
        if !had_session {
            let mut st = self.lock_state();
            st.verified = false;
            st.devices.clear();
            st.verification = DeviceVerificationResult::simple(false, "unauthenticated");
            let snap = st.snapshot();
            drop(st);
            if emit_event {
                self.emit_license_changed_if_changed(&snap);
            }
            return snap;
        }

        let hw = self.lock_state().hardware.clone();
        let (user_resp, session) = match self
            .authed_request(Method::GET, "/auth/v1/user", None, &[])
            .await
        {
            Ok(pair) => pair,
            Err(AuthFlowError::Unauthenticated) => {
                // `handle_session_revoked` already cleared state and emitted `license-changed`.
                return self.lock_state().snapshot();
            }
            Err(AuthFlowError::Transient) => {
                return self.apply_transient_error(emit_event);
            }
        };

        if user_resp.status == 401 || user_resp.status == 403 {
            return self.handle_session_revoked().await;
        }
        if !user_resp.is_success() {
            return self.apply_transient_error(emit_event);
        }

        let user = match user_resp.json::<AuthUserResponse>() {
            Ok(u) => LicenseUser {
                id: u
                    .id
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| session.user.id.clone()),
                email: u
                    .email
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| session.user.email.clone()),
            },
            Err(_) => session.user.clone(),
        };
        {
            let mut st = self.lock_state();
            if let Some(s) = st.session.as_mut() {
                s.user = user.clone();
            }
        }

        let verification = match self.verify_device_with_server(&user.id, &hw).await {
            Ok(v) => v,
            Err(AuthFlowError::Unauthenticated) => return self.lock_state().snapshot(),
            Err(AuthFlowError::Transient) => return self.apply_transient_error(emit_event),
        };

        let devices = self.fetch_user_devices(&user.id).await.ok();

        let snap = {
            let mut st = self.lock_state();
            if let Some(devs) = devices {
                st.devices = devs;
            }
            st.verified = verification.allowed;
            st.verification = verification;
            st.snapshot()
        };
        if emit_event {
            self.emit_license_changed_if_changed(&snap);
        }
        snap
    }

    async fn refresh_verification_serialized(&self, emit_event: bool) -> LicenseSnapshot {
        let Ok(_permit) = self.sems.verify.acquire().await else {
            return self.lock_state().snapshot();
        };
        self.refresh_verification_with_permit(emit_event).await
    }

    /// Transient network/5xx failure: preserve an already-verified session (`license.ts:487`, Q3).
    fn apply_transient_error(&self, emit_event: bool) -> LicenseSnapshot {
        let mut st = self.lock_state();
        if st.verified {
            return st.snapshot();
        }
        st.verification = DeviceVerificationResult::simple(false, "error");
        let snap = st.snapshot();
        drop(st);
        if emit_event {
            self.emit_license_changed_if_changed(&snap);
        }
        snap
    }

    // ------------------------------------------------------------- op impls

    /// Pure read-only snapshot (`Group::Read`, `Lane::Fast`). Never performs network I/O or mutates
    /// `SecretStore`.
    fn op_status(&self, args: LicenseStatusArgs) -> Result<LicenseSnapshot, LicenseError> {
        if args.refresh {
            return Err(LicenseError::InvalidRequest(String::from(
                "license.status is read-only; call license.refresh for server verification",
            )));
        }
        Ok(self.lock_state().snapshot())
    }

    /// Explicit mutating verification + token refresh (`Group::Effect`, `Lane::Slow`).
    async fn op_refresh(&self) -> Result<LicenseSnapshot, LicenseError> {
        let _permit = self
            .sems
            .verify
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        Ok(self.refresh_verification_with_permit(true).await)
    }

    async fn op_plans(&self) -> Result<LicensePlansReply, LicenseError> {
        let _permit = self
            .sems
            .plans
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let Some(http) = &self.http else {
            let fallback = default_plans();
            self.lock_state().plans = fallback.clone();
            return Ok(LicensePlansReply {
                plans: fallback,
                fallback: true,
            });
        };

        let path = "/rest/v1/subscription_plans?is_active=eq.true&select=*&order=sort_order.asc";
        let resp = if self.load_session_if_needed().await.is_some() {
            match self.authed_request(Method::GET, path, None, &[]).await {
                Ok((r, _)) => Ok(r),
                Err(_) => http.send(Method::GET, path, None, None, &[]).await,
            }
        } else {
            http.send(Method::GET, path, None, None, &[]).await
        };

        if let Ok(r) = resp {
            match r.is_success().then(|| r.json::<Vec<SubscriptionPlan>>()) {
                Some(Ok(plans)) if !plans.is_empty() => {
                    self.lock_state().plans = plans.clone();
                    return Ok(LicensePlansReply {
                        plans,
                        fallback: false,
                    });
                }
                _ => {}
            }
        }

        let fallback = default_plans();
        self.lock_state().plans = fallback.clone();
        Ok(LicensePlansReply {
            plans: fallback,
            fallback: true,
        })
    }

    async fn op_payment_status(
        &self,
        args: LicensePaymentStatusArgs,
    ) -> Result<LicensePaymentStatusReply, LicenseError> {
        let Some(order_code) = args.order_code else {
            let st = self.lock_state();
            return Ok(LicensePaymentStatusReply {
                transaction: st.active_payment.clone(),
                polling: st.polling,
            });
        };
        if order_code == 0 {
            return Err(LicenseError::InvalidRequest(String::from(
                "order_code must be a positive integer",
            )));
        }
        let _permit = self
            .sems
            .payment_status
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        if self.http.is_none() {
            return Err(LicenseError::Unconfigured);
        }
        let session = self.ensure_fresh_session().await.map_err(map_auth_err)?;
        let encoded_uid = urlencoding::encode(&session.user.id);
        let path = format!(
            "/rest/v1/payment_transactions?order_code=eq.{order_code}&user_id=eq.{encoded_uid}&select=*"
        );
        let (resp, _) = self
            .authed_request(Method::GET, &path, None, &[])
            .await
            .map_err(map_auth_err)?;
        if !resp.is_success() {
            return Err(LicenseError::NetworkError);
        }
        let tx = parse_single_or_array::<PaymentTransaction>(&resp);
        let polling = self.lock_state().polling;
        Ok(LicensePaymentStatusReply {
            transaction: tx,
            polling,
        })
    }

    async fn op_sign_in(&self, args: LicenseSignInArgs) -> Result<LicenseSnapshot, LicenseError> {
        let _permit = self
            .sems
            .auth
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let Some(http) = &self.http else {
            return Err(LicenseError::Unconfigured);
        };
        let email = args.email.trim().to_string();
        if email.is_empty() || args.password.is_empty() {
            return Err(LicenseError::InvalidCredentials);
        }
        let body = serde_json::json!({
            "email": email,
            "password": args.password,
        });
        let resp = http
            .send(
                Method::POST,
                "/auth/v1/token?grant_type=password",
                None,
                Some(&body),
                &[],
            )
            .await
            .map_err(|_| LicenseError::NetworkError)?;

        if resp.status == 400 || resp.status == 401 || resp.status == 403 || resp.status == 422 {
            return Err(LicenseError::InvalidCredentials);
        }
        if !resp.is_success() {
            return Err(LicenseError::NetworkError);
        }
        let parsed: AuthTokenResponse = resp.json().map_err(|_| LicenseError::NetworkError)?;
        let Some(access_token) = parsed.access_token.filter(|s| !s.is_empty()) else {
            return Err(LicenseError::InvalidCredentials);
        };
        let Some(user_id) = parsed
            .user
            .as_ref()
            .and_then(|u| u.id.clone())
            .filter(|s| !s.is_empty())
        else {
            return Err(LicenseError::InvalidCredentials);
        };
        let user_email = parsed
            .user
            .and_then(|u| u.email)
            .filter(|s| !s.is_empty())
            .unwrap_or(email);

        let session = StoredSession {
            access_token,
            refresh_token: parsed.refresh_token.filter(|s| !s.is_empty()),
            expires_at: compute_expires_at(parsed.expires_at, parsed.expires_in),
            user: LicenseUser {
                id: user_id,
                email: user_email,
            },
        };
        self.persist_session(&session).await?;
        {
            let mut st = self.lock_state();
            st.session = Some(session);
            st.session_loaded = true;
        }
        Ok(self.refresh_verification_serialized(true).await)
    }

    async fn op_register(
        &self,
        args: LicenseRegisterArgs,
    ) -> Result<LicenseRegisterReply, LicenseError> {
        let _permit = self
            .sems
            .auth
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let Some(http) = &self.http else {
            return Err(LicenseError::Unconfigured);
        };
        let email = args.email.trim().to_string();
        if email.is_empty() || args.password.is_empty() {
            return Err(LicenseError::InvalidCredentials);
        }
        let body = serde_json::json!({
            "email": email,
            "password": args.password,
        });
        let resp = http
            .send(Method::POST, "/auth/v1/signup", None, Some(&body), &[])
            .await
            .map_err(|_| LicenseError::NetworkError)?;

        if resp.status == 400 || resp.status == 401 || resp.status == 403 || resp.status == 422 {
            return Err(LicenseError::InvalidCredentials);
        }
        if !resp.is_success() {
            return Err(LicenseError::NetworkError);
        }
        Ok(LicenseRegisterReply { ok: true })
    }

    async fn op_sign_out(&self) -> Result<LicenseSnapshot, LicenseError> {
        let _permit = self
            .sems
            .auth
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let maybe_token = self.load_session_if_needed().await.map(|s| s.access_token);
        if let (Some(http), Some(token)) = (&self.http, maybe_token) {
            let _ = http
                .send(Method::POST, "/auth/v1/logout", Some(&token), None, &[])
                .await;
        }
        Ok(self.handle_session_revoked().await)
    }

    async fn op_revoke_device(
        &self,
        args: LicenseRevokeDeviceArgs,
    ) -> Result<LicenseSnapshot, LicenseError> {
        let device_id = args.device_id.trim();
        if !is_valid_device_id(device_id) {
            return Err(LicenseError::InvalidRequest(String::from(
                "device_id must be 1-64 hex/dash characters",
            )));
        }
        if self.http.is_none() {
            return Err(LicenseError::Unconfigured);
        }
        let _permit = self
            .sems
            .revoke
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let session = self.ensure_fresh_session().await.map_err(map_auth_err)?;
        let encoded_id = urlencoding::encode(device_id);
        let encoded_uid = urlencoding::encode(&session.user.id);
        let path = format!("/rest/v1/user_devices?id=eq.{encoded_id}&user_id=eq.{encoded_uid}");
        let (resp, _) = self
            .authed_request(
                Method::DELETE,
                &path,
                None,
                &[("Prefer", "return=representation")],
            )
            .await
            .map_err(map_auth_err)?;

        if resp.status == 404 {
            return Err(LicenseError::DeviceNotFound);
        }
        if resp.status >= 500 {
            return Err(LicenseError::NetworkError);
        }
        if !resp.is_success() {
            return Err(LicenseError::DeviceNotFound);
        }
        if !resp.is_empty_body()
            && resp
                .json::<Vec<serde_json::Value>>()
                .is_ok_and(|rows| rows.is_empty())
        {
            return Err(LicenseError::DeviceNotFound);
        }
        Ok(self.refresh_verification_serialized(true).await)
    }

    async fn op_create_payment(
        self: &Arc<Self>,
        args: LicenseCreatePaymentArgs,
    ) -> Result<LicenseCreatePaymentReply, LicenseError> {
        let plan_id = args.plan_id.trim().to_string();
        if plan_id.is_empty() {
            return Err(LicenseError::InvalidRequest(String::from(
                "plan_id must not be empty",
            )));
        }
        if self.http.is_none() {
            return Err(LicenseError::Unconfigured);
        }
        let _permit = self
            .sems
            .payment
            .try_acquire()
            .map_err(|_| LicenseError::Busy)?;
        let session = self.ensure_fresh_session().await.map_err(map_auth_err)?;

        let (amount, duration_days, order_code) = {
            let mut st = self.lock_state();
            let target = st.plans.iter().find(|p| p.id == plan_id);
            let amount = target.map_or(
                if plan_id == "enterprise" {
                    499_000
                } else {
                    199_000
                },
                |p| p.price,
            );
            let duration_days = target.map_or(30, |p| p.duration_days);
            let order_code = st.next_order_code();
            (amount, duration_days, order_code)
        };

        let vietqr = &self.config.vietqr;
        let add_info = transfer_memo_for(order_code);
        let qr_code_url = format!(
            "https://img.vietqr.io/image/{}-{}-compact2.png?amount={amount}&addInfo={}&accountName={}",
            vietqr.bank_id,
            vietqr.account_no,
            urlencoding::encode(&add_info),
            urlencoding::encode(&vietqr.account_name),
        );

        let body = serde_json::json!({
            "order_code": order_code,
            "user_id": session.user.id,
            "amount": amount,
            "provider": "sepay",
            "plan_id": plan_id,
            "duration_days": duration_days,
            "status": "pending",
            "qr_code_url": qr_code_url,
        });
        let (resp, _) = self
            .authed_request(
                Method::POST,
                "/rest/v1/payment_transactions",
                Some(&body),
                &[("Prefer", "return=representation")],
            )
            .await
            .map_err(map_auth_err)?;

        if !resp.is_success() {
            return Err(LicenseError::PaymentFailed);
        }
        let Some(created) = parse_single_or_array::<PaymentTransaction>(&resp) else {
            return Err(LicenseError::PaymentFailed);
        };

        let (epoch, cancel_rx) = {
            let mut st = self.lock_state();
            let epoch = st.cancel_poll_locked();
            let (tx, rx) = watch::channel(false);
            st.poll_cancel = Some(tx);
            st.active_payment = Some(created.clone());
            st.polling = true;
            (epoch, rx)
        };

        self.emit_payment_updated(&LicensePaymentUpdatedEvent::from_tx(&created, true));
        self.spawn_payment_poller(created.order_code, session.user.id, epoch, cancel_rx);

        Ok(LicenseCreatePaymentReply {
            transaction: created,
            polling: true,
        })
    }

    fn op_stop_payment_polling(
        &self,
        args: LicenseStopPaymentPollingArgs,
    ) -> LicenseStopPaymentPollingReply {
        let maybe_event = {
            let mut st = self.lock_state();
            let was_polling = st.polling;
            st.cancel_poll_locked();
            let tx = if args.cancel_order {
                st.active_payment.take()
            } else {
                st.active_payment.clone()
            };
            if was_polling || args.cancel_order {
                tx.map(|mut t| {
                    if args.cancel_order && t.status == "pending" {
                        t.status = String::from("canceled");
                    }
                    LicensePaymentUpdatedEvent::from_tx(&t, false)
                })
            } else {
                None
            }
        };
        if let Some(ev) = maybe_event {
            self.emit_payment_updated(&ev);
        }
        LicenseStopPaymentPollingReply { stopped: true }
    }

    fn spawn_payment_poller(
        self: &Arc<Self>,
        order_code: u64,
        user_id: String,
        epoch: u64,
        mut cancel_rx: watch::Receiver<bool>,
    ) {
        let inner = Arc::clone(self);
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let interval = self.options.poll_interval;
        let max_ticks = self.options.max_poll_ticks;
        let guard = PollTaskGuard::enter(&self.active_poll_tasks);

        tokio::spawn(async move {
            let _guard = guard;
            let encoded_uid = urlencoding::encode(&user_id).into_owned();
            for _ in 0..max_ticks {
                tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => return,
                    _ = cancel_rx.changed() => return,
                    () = tokio::time::sleep(interval) => {}
                }
                if *shutdown_rx.borrow() || *cancel_rx.borrow() {
                    return;
                }
                if inner.lock_state().poll_epoch != epoch {
                    return;
                }

                let path = format!(
                    "/rest/v1/payment_transactions?order_code=eq.{order_code}&user_id=eq.{encoded_uid}&select=*"
                );
                let resp = tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => return,
                    _ = cancel_rx.changed() => return,
                    res = inner.authed_request(Method::GET, &path, None, &[]) => match res {
                        Ok((r, _)) => r,
                        Err(AuthFlowError::Unauthenticated) => return,
                        Err(AuthFlowError::Transient) => continue,
                    }
                };
                if !resp.is_success() {
                    continue;
                }
                let Some(tx) = parse_single_or_array::<PaymentTransaction>(&resp) else {
                    continue;
                };
                if inner.lock_state().poll_epoch != epoch {
                    return;
                }

                match tx.status.as_str() {
                    "completed" => {
                        {
                            let mut st = inner.lock_state();
                            if st.poll_epoch != epoch {
                                return;
                            }
                            st.cancel_poll_locked();
                            st.active_payment = None;
                        }
                        inner
                            .emit_payment_updated(&LicensePaymentUpdatedEvent::from_tx(&tx, false));
                        let _ = inner.refresh_verification_serialized(true).await;
                        return;
                    }
                    "failed" | "canceled" => {
                        {
                            let mut st = inner.lock_state();
                            if st.poll_epoch != epoch {
                                return;
                            }
                            st.cancel_poll_locked();
                            st.active_payment = None;
                        }
                        inner
                            .emit_payment_updated(&LicensePaymentUpdatedEvent::from_tx(&tx, false));
                        return;
                    }
                    _ => {}
                }
            }

            let maybe_tx = {
                let mut st = inner.lock_state();
                if st.poll_epoch != epoch {
                    return;
                }
                st.cancel_poll_locked();
                st.active_payment.clone()
            };
            if let Some(tx) = maybe_tx {
                inner.emit_payment_updated(&LicensePaymentUpdatedEvent::from_tx(&tx, false));
            }
        });
    }

    fn spawn_background_reverify(self: &Arc<Self>) {
        if self.http.is_none() {
            return;
        }
        let inner = Arc::clone(self);
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let base_interval = self.options.reverify_interval;
        let run_startup = self.options.run_startup_check;

        tokio::spawn(async move {
            if run_startup && !*shutdown_rx.borrow() {
                if inner.load_session_if_needed().await.is_some() {
                    let _ = inner.refresh_verification_serialized(true).await;
                } else {
                    let snap = inner.lock_state().snapshot();
                    inner.emit_license_changed_if_changed(&snap);
                }
            }

            loop {
                let wait = jittered_interval(base_interval);
                tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => return,
                    () = tokio::time::sleep(wait) => {}
                }
                if *shutdown_rx.borrow() {
                    return;
                }
                // Q3: periodic re-check every ~6h (with bounded jitter) when `configured && signed_in`,
                // skipping if another verification is already in flight and preserving verified state
                // on transient outages.
                if inner.load_session_if_needed().await.is_none() {
                    continue;
                }
                let Ok(_permit) = inner.sems.verify.try_acquire() else {
                    continue;
                };
                let _ = inner.refresh_verification_with_permit(true).await;
            }
        });
    }
}

/// Long-lived license service attached to `rustsale-engine`.
pub struct LicenseService {
    inner: Arc<Inner>,
    runtime: Mutex<Option<Runtime>>,
}

impl LicenseService {
    /// Creates a license service from `config`, `secret_store`, and `options`.
    ///
    /// # Errors
    /// Fails only if the internal Tokio runtime or HTTP client cannot be constructed.
    pub fn new(
        config: LicenseConfig,
        secret_store: Arc<dyn SecretStore>,
        options: LicenseOptions,
    ) -> Result<Self, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("engine-license")
            .enable_all()
            .build()
            .map_err(|e| format!("failed to build license Tokio runtime: {e}"))?;

        let http = match &config.supabase {
            Some(sb) => Some(
                SupabaseHttpClient::new(sb.clone(), options.http_timeout)
                    .map_err(|e: HttpError| e.to_string())?,
            ),
            None => None,
        };
        let hardware = match &options.hardware_override {
            Some(hw) => hw.clone(),
            None => rustsale_core::commands::get_hardware_id()
                .map(HardwareInfo::from)
                .unwrap_or_else(|_| HardwareInfo {
                    hardware_id: String::from("HWID-0000-0000-0000-0000"),
                    hostname: String::from("unknown_host"),
                    os_info: format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                }),
        };
        let secret_name = SecretName::new(LICENSE_SESSION_SECRET_NAME)
            .map_err(|e| format!("invalid license secret name: {e}"))?;
        let configured = http.is_some();
        let (shutdown_tx, _) = watch::channel(false);

        let inner = Arc::new(Inner {
            config,
            options,
            http,
            secret_store,
            secret_name,
            state: Mutex::new(LicenseState::new(configured, hardware)),
            refresh_lock: tokio::sync::Mutex::new(()),
            sems: OpSemaphores::new(),
            active_poll_tasks: Arc::new(AtomicUsize::new(0)),
            shutdown_tx,
        });

        Ok(Self {
            inner,
            runtime: Mutex::new(Some(runtime)),
        })
    }

    /// Creates a license service configured from the process environment (and optional build-time
    /// `RUSTSALE_SUPABASE_*` variables).
    ///
    /// # Errors
    /// See [`Self::new`].
    pub fn from_process_env(secret_store: Arc<dyn SecretStore>) -> Result<Self, String> {
        Self::new(
            LicenseConfig::from_process_env(),
            secret_store,
            LicenseOptions::default(),
        )
    }

    /// Attaches the transport [`EventSink`] so ops and background tasks can emit
    /// `license-changed` and `license-payment-updated`.
    pub fn attach_events(&self, events: EventSink) {
        self.inner.attach_events(events);
    }

    /// Starts startup verification and the ~6-hour headless periodic re-verification loop (Q3).
    /// Safe to call when unconfigured (no-op, zero network calls).
    pub fn start_background_tasks(&self) {
        let rt_guard = self.runtime.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(rt) = rt_guard.as_ref() {
            let _enter = rt.enter();
            self.inner.spawn_background_reverify();
        }
    }

    /// Cancels all background polling/re-verify tasks and stops the internal Tokio runtime promptly
    /// on engine EOF so no thread or lock is leaked.
    pub fn shutdown(&self) {
        let _ = self.inner.shutdown_tx.send(true);
        {
            let mut st = self.inner.lock_state();
            st.cancel_poll_locked();
        }
        let rt = self
            .runtime
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(rt) = rt {
            rt.shutdown_timeout(RUNTIME_SHUTDOWN_WAIT);
        }
    }

    /// Registers all `license.*` NDJSON ops on `registry` with their read/effect groups and
    /// Fast/Slow lanes.
    ///
    /// # Errors
    /// Propagates [`crate::dispatch::RegisterError`] on duplicate names.
    pub fn register_ops(
        self: &Arc<Self>,
        registry: &mut Registry,
    ) -> Result<(), crate::dispatch::RegisterError> {
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.status",
                Group::Read,
                Lane::Fast,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseStatusArgs = parse_args(raw)?;
                    let res = svc
                        .inner
                        .op_status(args)
                        .map_err(LicenseError::into_op_error)?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.refresh",
                Group::Effect,
                Lane::Slow,
                move |ctx, _raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let res = svc.block_on(svc.inner.op_refresh())?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.plans",
                Group::Read,
                Lane::Slow,
                move |ctx, _raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let res = svc.block_on(svc.inner.op_plans())?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.paymentStatus",
                Group::Read,
                Lane::Slow,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicensePaymentStatusArgs = parse_args(raw)?;
                    let res = svc.block_on(svc.inner.op_payment_status(args))?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.signIn",
                Group::Effect,
                Lane::Slow,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseSignInArgs = parse_args(raw)?;
                    let res = svc.block_on(svc.inner.op_sign_in(args))?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.register",
                Group::Effect,
                Lane::Slow,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseRegisterArgs = parse_args(raw)?;
                    let res = svc.block_on(svc.inner.op_register(args))?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.signOut",
                Group::Effect,
                Lane::Slow,
                move |ctx, _raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let res = svc.block_on(svc.inner.op_sign_out())?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.revokeDevice",
                Group::Effect,
                Lane::Slow,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseRevokeDeviceArgs = parse_args(raw)?;
                    let res = svc.block_on(svc.inner.op_revoke_device(args))?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.createPayment",
                Group::Effect,
                Lane::Slow,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseCreatePaymentArgs = parse_args(raw)?;
                    let inner = Arc::clone(&svc.inner);
                    let res = svc.block_on(async move { inner.op_create_payment(args).await })?;
                    serialize_ok(&res)
                },
            )?;
        }
        {
            let svc = Arc::clone(self);
            registry.register(
                "license.stopPaymentPolling",
                Group::Effect,
                Lane::Fast,
                move |ctx, raw| {
                    svc.inner.attach_events(ctx.events.clone());
                    let args: LicenseStopPaymentPollingArgs = parse_args(raw)?;
                    let res = svc.inner.op_stop_payment_polling(args);
                    serialize_ok(&res)
                },
            )?;
        }
        Ok(())
    }

    fn block_on<F, T>(&self, fut: F) -> Result<T, crate::dispatch::OpError>
    where
        F: std::future::Future<Output = Result<T, LicenseError>>,
    {
        let handle = {
            let guard = self.runtime.lock().unwrap_or_else(PoisonError::into_inner);
            guard
                .as_ref()
                .map(|rt| rt.handle().clone())
                .ok_or_else(|| LicenseError::NetworkError.into_op_error())?
        };
        handle.block_on(fut).map_err(LicenseError::into_op_error)
    }

    #[cfg(test)]
    pub(crate) fn current_snapshot(&self) -> LicenseSnapshot {
        self.inner.lock_state().snapshot()
    }

    #[cfg(test)]
    pub(crate) fn active_poll_tasks(&self) -> usize {
        self.inner.active_poll_tasks.load(Ordering::SeqCst)
    }
}

impl Drop for LicenseService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn parse_args<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, crate::dispatch::OpError> {
    serde_json::from_str(raw).map_err(|_| {
        LicenseError::InvalidRequest(String::from("invalid license op arguments")).into_op_error()
    })
}

fn serialize_ok<T: serde::Serialize>(val: &T) -> OpResult {
    serde_json::to_string(val).map_err(|_| LicenseError::NetworkError.into_op_error())
}

fn map_auth_err(err: AuthFlowError) -> LicenseError {
    match err {
        AuthFlowError::Unauthenticated => LicenseError::Unauthenticated,
        AuthFlowError::Transient => LicenseError::NetworkError,
    }
}

fn compute_expires_at(expires_at: Option<i64>, expires_in: Option<i64>) -> Option<i64> {
    expires_at.or_else(|| expires_in.map(|secs| Utc::now().timestamp().saturating_add(secs.max(0))))
}

/// Adds up to 10% bounded jitter so headless deployments do not synchronize 6-hour re-checks.
fn jittered_interval(base: Duration) -> Duration {
    let base_ms = base.as_millis();
    let max_jitter_ms = (base_ms / 10).min(u128::from(u64::MAX));
    if max_jitter_ms == 0 {
        return base;
    }
    let seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos() as u128);
    let jitter_ms = (seed % max_jitter_ms) as u64;
    base.saturating_add(Duration::from_millis(jitter_ms))
}

fn parse_single_or_array<T: serde::de::DeserializeOwned>(resp: &HttpResponse) -> Option<T> {
    if let Ok(list) = resp.json::<Vec<T>>() {
        return list.into_iter().next();
    }
    resp.json::<T>().ok()
}

#[cfg(test)]
mod tests;
