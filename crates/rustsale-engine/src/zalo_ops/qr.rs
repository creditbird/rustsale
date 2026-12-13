//! Zalo QR login lifecycle and private `<data_dir>/qr-spool/` management.
//!
//! Enforces `ARCHITECTURE.md` §3b rule 4 & §3a rule 1:
//! - `zalo-qr-code` events carry the raw QR string (`qr_raw` / `code`) and, when Zalo returns a
//!   PNG QR image, an owner-only (`0600`) file path inside `<data_dir>/qr-spool/` (`0700`).
//! - Raw `image_base64` payloads NEVER cross the NDJSON stdout boundary.
//! - Cookies, `cookies_json`, QR tokens, and session/secret keys NEVER appear in NDJSON events,
//!   replies, or stderr diagnostics.
//! - Dropping/cancelling the login future (including on `stdin EOF`) cleans up any spooled QR PNG.

use crate::dispatch::EventSink;
use crate::outbox::EventError;
use crate::zalo_ops::redact::redact_secrets;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use rusqlite::{Connection, OptionalExtension};
use rustsale_core::commands::{extract_zalo_uid, persist_authenticated_zalo_session, DbState};
use rustsale_core::conversation::commands::ConversationState;
use rustsale_core::conversation::types::AccountConnectionStatus;
use rustsale_core::data_perms::create_private_dir;
use rustsale_core::host::AppHandle;
use rustsale_core::models::ZaloSession;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

/// Subdirectory under `data_dir` that stores transient Zalo QR PNG files (`0700`).
pub(crate) const QR_SPOOL_DIR: &str = "qr-spool";

/// Filename prefix for spooled Zalo QR PNGs.
pub(crate) const QR_FILE_PREFIX: &str = "zalo-qr-";

/// Filename suffix for spooled Zalo QR PNGs.
pub(crate) const QR_FILE_SUFFIX: &str = ".png";

/// Maximum accepted decoded QR PNG size (512 KiB).
pub(crate) const MAX_QR_IMAGE_BYTES: usize = 512 * 1024;

/// Maximum accepted encoded base64 input size before decoding (covers whitespace + prefix).
const MAX_QR_BASE64_INPUT_BYTES: usize = (MAX_QR_IMAGE_BYTES / 3 + 2) * 4 + 128;

/// Maximum accepted raw QR string length.
pub(crate) const MAX_QR_RAW_BYTES: usize = 4 * 1024;

/// Standard 8-byte PNG file signature.
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

/// Kebab-case Zalo QR login events emitted over the engine `Outbox`.
pub(crate) const EVENT_ZALO_QR_CODE: &str = "zalo-qr-code";
pub(crate) const EVENT_ZALO_QR_SCANNED: &str = "zalo-qr-scanned";
pub(crate) const EVENT_ZALO_QR_EXPIRED: &str = "zalo-qr-expired";
pub(crate) const EVENT_ZALO_QR_DECLINED: &str = "zalo-qr-declined";
pub(crate) const EVENT_ZALO_QR_SUCCESS: &str = "zalo-qr-success";
pub(crate) const EVENT_ZALO_QR_ERROR: &str = "zalo-qr-error";

static QR_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Payload of `{"event":"zalo-qr-code","data":...}`.
///
/// Carries the raw QR content (`qr_raw` / `code`) and an optional path inside
/// `<data_dir>/qr-spool/` (`0700`/`0600`). Never carries `image_base64` or session secrets.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ZaloQrCodeEventPayload {
    pub qr_raw: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_path: Option<String>,
    pub code: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ZaloQrScannedEventPayload {
    pub avatar: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ZaloQrSuccessEventPayload {
    pub imei: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ZaloQrErrorEventPayload {
    pub message: String,
}

/// Ensures `<data_dir>/qr-spool` exists with mode `0700` on Unix and removes any stale
/// `zalo-qr-*.png` regular files left over from a previous run.
pub(crate) fn prepare_and_sweep_spool(data_dir: &Path) {
    let spool = data_dir.join(QR_SPOOL_DIR);
    if let Err(err) = create_private_dir(&spool) {
        eprintln!(
            "rustsale-engine: zalo_ops failed to prepare qr-spool {}: {err}",
            spool.display()
        );
        return;
    }
    let Ok(entries) = fs::read_dir(&spool) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(QR_FILE_PREFIX) && name_str.ends_with(QR_FILE_SUFFIX) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Decodes a base64 PNG from Zalo QR generation and writes it atomically (`create_new`, `0600`)
/// into `<data_dir>/qr-spool/` (`0700`).
pub(crate) fn write_qr_png_to_spool(
    data_dir: &Path,
    image_base64: &str,
) -> Result<PathBuf, String> {
    let trimmed = image_base64.trim();
    if trimmed.is_empty() {
        return Err(String::from("QR image payload is empty"));
    }
    if trimmed.len() > MAX_QR_BASE64_INPUT_BYTES {
        return Err(format!(
            "QR image base64 payload exceeds maximum size ({MAX_QR_IMAGE_BYTES} bytes decoded)"
        ));
    }

    let stripped = strip_png_data_url_prefix(trimmed);
    let compact: String = stripped
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if compact.is_empty() {
        return Err(String::from("QR image base64 payload is empty"));
    }

    let bytes = BASE64_STANDARD
        .decode(compact.as_bytes())
        .map_err(|e| format!("invalid QR base64 payload: {e}"))?;
    if bytes.is_empty() {
        return Err(String::from("decoded QR PNG is empty"));
    }
    if bytes.len() > MAX_QR_IMAGE_BYTES {
        return Err(format!(
            "decoded QR PNG ({} bytes) exceeds {MAX_QR_IMAGE_BYTES} byte limit",
            bytes.len()
        ));
    }
    if !bytes.starts_with(PNG_MAGIC) {
        return Err(String::from("decoded QR image is not a valid PNG"));
    }

    let spool_dir = data_dir.join(QR_SPOOL_DIR);
    create_private_dir(&spool_dir)
        .map_err(|e| format!("failed to prepare private qr-spool directory: {e}"))?;

    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = QR_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = format!("{QR_FILE_PREFIX}{pid}-{now_nanos}-{seq}{QR_FILE_SUFFIX}");
    let file_path = spool_dir.join(file_name);

    write_private_file(&file_path, &bytes)
        .map_err(|e| format!("failed to write QR PNG to spool: {e}"))?;

    Ok(file_path)
}

fn strip_png_data_url_prefix(input: &str) -> &str {
    const PREFIX: &str = "data:image/png;base64,";
    match (input.get(..PREFIX.len()), input.get(PREFIX.len()..)) {
        (Some(head), Some(rest)) if head.eq_ignore_ascii_case(PREFIX) => rest,
        _ => input,
    }
}

#[cfg(unix)]
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(())
}

/// Tracks QR spool files created during one login attempt and deletes them on completion or Drop.
///
/// Once [`Self::clear_now`] has run the guard is closed: a late QR callback (`zca-rs` may still call
/// back after the login future has been dropped or cancelled, for example on `stdin` EOF) removes
/// the file it just wrote at once, so no `zalo-qr-*.png` is left in `qr-spool` for the next start.
#[derive(Default)]
pub(crate) struct QrSpoolGuard {
    state: Mutex<SpoolState>,
}

#[derive(Default)]
struct SpoolState {
    paths: Vec<PathBuf>,
    closed: bool,
}

impl QrSpoolGuard {
    pub(crate) fn record_and_replace(&self, next: PathBuf) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        for old in state.paths.drain(..) {
            remove_spooled(&old);
        }
        if state.closed {
            remove_spooled(&next);
        } else {
            state.paths.push(next);
        }
    }

    /// Deletes every tracked file and closes the guard.
    pub(crate) fn clear_now(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.closed = true;
        for old in state.paths.drain(..) {
            remove_spooled(&old);
        }
    }

    /// Deletes every tracked file but stays open: the next QR image of the same login is kept.
    pub(crate) fn clear_files(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        for old in state.paths.drain(..) {
            remove_spooled(&old);
        }
    }
}

impl Drop for QrSpoolGuard {
    fn drop(&mut self) {
        self.clear_now();
    }
}

/// Removes one spooled QR PNG; a file that is already gone is fine, any other failure is logged.
fn remove_spooled(path: &Path) {
    if let Err(error) = fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!(
                "rustsale-engine: zalo_ops failed to remove spooled QR {}: {error}",
                path.display()
            );
        }
    }
}

/// Closes the login's [`QrSpoolGuard`] when `run_zalo_qr_login` ends in any way: normal return,
/// early `?`, or the future being dropped (cancelled op, `stdin` EOF, runtime shutdown).
pub(crate) struct SpoolScope(Arc<QrSpoolGuard>);

impl SpoolScope {
    pub(crate) fn new(guard: Arc<QrSpoolGuard>) -> Self {
        Self(guard)
    }
}

impl Drop for SpoolScope {
    fn drop(&mut self) {
        self.0.clear_now();
    }
}

fn emit_json<T: Serialize>(events: &EventSink, name: &str, payload: &T) -> Result<(), EventError> {
    let json = match serde_json::to_string(payload) {
        Ok(text) => text,
        Err(_) => return Err(EventError::BadData),
    };
    events.emit(name, &json)
}

pub(crate) fn emit_qr_error(events: &EventSink, message: &str) {
    let safe_msg = redact_secrets(message);
    let _ = emit_json(
        events,
        EVENT_ZALO_QR_ERROR,
        &ZaloQrErrorEventPayload { message: safe_msg },
    );
}

/// Translates one `zca_rs::apis::auth::LoginQREvent` into kebab-case engine `Outbox` events.
///
/// Never emits `image_base64`, QR `token`, or `GotLoginInfo` cookies/credentials.
/// Cancels the login immediately if the `Outbox` is closed (e.g. `stdin EOF`).
pub(crate) fn dispatch_login_qr_event(
    event: zca_rs::apis::auth::LoginQREvent,
    events: &EventSink,
    data_dir: &Path,
    spool_guard: &QrSpoolGuard,
) -> zca_rs::apis::auth::QRCallbackResult {
    use zca_rs::apis::auth::{LoginQREvent, QRCallbackResult};

    match event {
        LoginQREvent::QRCodeGenerated {
            code,
            image_base64,
            token: _,
        } => {
            let trimmed_code = code.trim();
            if trimmed_code.len() > MAX_QR_RAW_BYTES {
                emit_qr_error(
                    events,
                    "Zalo returned an oversized QR code payload. Please try again.",
                );
                return QRCallbackResult::Cancel;
            }

            let qr_path = if image_base64.trim().is_empty() {
                None
            } else {
                match write_qr_png_to_spool(data_dir, &image_base64) {
                    Ok(path) => {
                        spool_guard.record_and_replace(path.clone());
                        Some(path.to_string_lossy().into_owned())
                    }
                    Err(err) => {
                        eprintln!(
                            "rustsale-engine: zalo_ops failed to spool QR image: {}",
                            redact_secrets(&err)
                        );
                        None
                    }
                }
            };

            if trimmed_code.is_empty() && qr_path.is_none() {
                emit_qr_error(
                    events,
                    "Zalo returned an empty QR login challenge. Please try again.",
                );
                return QRCallbackResult::Cancel;
            }

            let payload = ZaloQrCodeEventPayload {
                qr_raw: trimmed_code.to_string(),
                qr_path,
                code: trimmed_code.to_string(),
            };
            match emit_json(events, EVENT_ZALO_QR_CODE, &payload) {
                Ok(()) => QRCallbackResult::Continue,
                Err(EventError::Closed) => QRCallbackResult::Cancel,
                Err(err) => {
                    eprintln!("rustsale-engine: failed to emit zalo-qr-code: {err:?}");
                    QRCallbackResult::Continue
                }
            }
        }
        LoginQREvent::QRCodeScanned {
            avatar,
            display_name,
        } => {
            let payload = ZaloQrScannedEventPayload {
                avatar: redact_secrets(&avatar),
                display_name: redact_secrets(&display_name),
            };
            match emit_json(events, EVENT_ZALO_QR_SCANNED, &payload) {
                Ok(()) => QRCallbackResult::Continue,
                Err(EventError::Closed) => QRCallbackResult::Cancel,
                Err(_) => QRCallbackResult::Continue,
            }
        }
        LoginQREvent::QRCodeExpired => {
            // The login goes on with a fresh QR: drop the stale PNG but keep the guard open.
            spool_guard.clear_files();
            match events.emit(EVENT_ZALO_QR_EXPIRED, "null") {
                Ok(()) => QRCallbackResult::Continue,
                Err(EventError::Closed) => QRCallbackResult::Cancel,
                Err(_) => QRCallbackResult::Continue,
            }
        }
        LoginQREvent::QRCodeDeclined => {
            spool_guard.clear_now();
            let _ = events.emit(EVENT_ZALO_QR_DECLINED, "null");
            QRCallbackResult::Cancel
        }
        LoginQREvent::GotLoginInfo { .. } => {
            // Credentials stay strictly inside the engine process and are persisted to SQLite.
            QRCallbackResult::Continue
        }
    }
}

/// Authenticated session details extracted after `zca_rs::Zalo::login_qr` succeeds.
pub(crate) struct AuthenticatedQrSession {
    pub imei: String,
    pub user_agent: String,
    pub cookies: Vec<zca_rs::context::ZaloCookie>,
    pub display_name: Option<String>,
    pub avatar: Option<String>,
    pub zalo_uid: Option<String>,
}

/// Executes the production Zalo QR login against `zca-rs`, streaming QR events through `events`
/// (with spooling under `<data_dir>/qr-spool/`) and persisting into the shared `Core` `AppHandle`.
pub(crate) async fn run_zalo_qr_login(
    app_handle: AppHandle,
    events: EventSink,
    data_dir: PathBuf,
) -> Result<(), String> {
    let spool_guard = Arc::new(QrSpoolGuard::default());
    // The login callback below keeps its own handle to the guard, which may outlive this future:
    // the scope closes the guard (and deletes the PNG) as soon as this future ends or is dropped.
    let _spool_scope = SpoolScope::new(Arc::clone(&spool_guard));
    let cb_events = events.clone();
    let cb_data_dir = data_dir.clone();
    let cb_guard = Arc::clone(&spool_guard);

    let options = zca_rs::Options {
        auto_start_listener: false,
        ..Default::default()
    };

    let zalo = match zca_rs::Zalo::login_qr(options, move |event| {
        dispatch_login_qr_event(event, &cb_events, &cb_data_dir, &cb_guard)
    })
    .await
    {
        Ok(zalo) => zalo,
        Err(zca_rs::ZaloError::LoginQRAborted | zca_rs::ZaloError::LoginQRDeclined) => {
            spool_guard.clear_now();
            return Ok(());
        }
        Err(error) => {
            spool_guard.clear_now();
            eprintln!(
                "rustsale-engine: Zalo QR login failed: {}",
                redact_secrets(&format!("{error:?}"))
            );
            let message =
                "Zalo could not complete the login session. No session was saved. Please try again.";
            emit_qr_error(&events, message);
            return Err(message.to_string());
        }
    };

    let cookies = zalo.ctx.cookie_jar.to_vec();
    let mut display_name = None;
    let mut avatar = None;
    let mut zalo_uid = zalo.get_own_id().filter(|v| !v.trim().is_empty());
    if let Ok(info) = zalo.fetch_account_info().await {
        let (name, phone, profile_avatar) = extract_zalo_profile_info(&info);
        display_name = name.or(phone);
        avatar = profile_avatar;
        zalo_uid = extract_zalo_uid(&info, &cookies).or(zalo_uid);
    }
    if zalo_uid.is_none() {
        zalo_uid = extract_zalo_uid(&serde_json::Value::Null, &cookies);
    }

    let outcome = AuthenticatedQrSession {
        imei: zalo.ctx.imei.clone(),
        user_agent: zalo.ctx.user_agent.clone(),
        cookies,
        display_name,
        avatar,
        zalo_uid,
    };
    drop(zalo);

    let res = complete_authenticated_qr_login(&app_handle, &events, outcome).await;
    spool_guard.clear_now();
    res
}

/// Persists an authenticated Zalo QR login to the shared `AppHandle`'s `DbState`, reconciles
/// the `channel_accounts` row, restarts the shared `ZaloSessionSupervisor`, and emits
/// `zalo-qr-success` (with full rollback on failure).
pub(crate) async fn complete_authenticated_qr_login(
    app_handle: &AppHandle,
    events: &EventSink,
    outcome: AuthenticatedQrSession,
) -> Result<(), String> {
    let zalo_uid = require_zalo_uid(outcome.zalo_uid).inspect_err(|message| {
        emit_qr_error(events, message);
    })?;

    let (conversation_service, supervisor) = app_handle
        .try_state::<ConversationState>()
        .map(|state| (state.service.clone(), state.zalo_supervisor.clone()))
        .ok_or_else(|| {
            let message = "Conversation runtime is unavailable. Zalo login was not saved.";
            emit_qr_error(events, message);
            message.to_string()
        })?;

    let imei = outcome.imei;
    let user_agent = outcome.user_agent;
    let cookies = outcome.cookies;
    let display_name = outcome.display_name;
    let avatar = outcome.avatar;

    let (session_snapshot, existing_account_id, payload) = {
        let db_state = app_handle.state::<DbState>().map_err(|e| e.to_string())?;
        let conn = db_state.conn.lock().map_err(|error| {
            eprintln!(
                "rustsale-engine: failed to lock database for Zalo session: {}",
                redact_secrets(&error.to_string())
            );
            let message =
                "Zalo login succeeded, but the session could not be saved. Please try again.";
            emit_qr_error(events, message);
            message.to_string()
        })?;
        let session_snapshot = capture_zalo_session_snapshot(&conn, &imei)?;
        let existing_account_id = existing_zalo_account_for_login(&conn, &imei, Some(&zalo_uid))?;
        let payload = match persist_authenticated_zalo_session(&conn, &imei, &user_agent, &cookies)
        {
            Ok(payload) => payload,
            Err(error) => {
                eprintln!(
                    "rustsale-engine: failed to persist Zalo session: {}",
                    redact_secrets(&error)
                );
                let message =
                    "Zalo login succeeded, but the session could not be saved. Please try again.";
                emit_qr_error(events, message);
                return Err(message.to_string());
            }
        };
        if let Err(error) = rustsale_core::db::update_zalo_session_profile(
            &conn,
            &imei,
            display_name.as_deref(),
            avatar.as_deref(),
        )
        .and_then(|_| {
            rustsale_core::db::update_zalo_session_auth_status(&conn, &imei, "valid", None)
        }) {
            let _ = rollback_zalo_session_persistence(&conn, &imei, session_snapshot);
            eprintln!(
                "rustsale-engine: failed to update Zalo session metadata: {}",
                redact_secrets(&error.to_string())
            );
            let message =
                "Zalo login succeeded, but the session metadata could not be saved. Please try again.";
            emit_qr_error(events, message);
            return Err(message.to_string());
        }
        (session_snapshot, existing_account_id, payload)
    };

    let account_id = match conversation_service
        .repository
        .reconcile_zalo_channel_account(
            &imei,
            Some(&zalo_uid),
            display_name.as_deref(),
            avatar.as_deref(),
        ) {
        Ok(account_id) => account_id,
        Err(error) => {
            if let Ok(db_state) = app_handle.state::<DbState>() {
                let lock = db_state.conn.lock();
                if let Ok(conn) = lock {
                    let _ = rollback_failed_zalo_login(&conn, &imei, session_snapshot, None);
                }
            }
            eprintln!(
                "rustsale-engine: failed to reconcile Zalo channel account: {}",
                redact_secrets(&error.to_string())
            );
            let message = "Failed to reconcile Zalo account. Please try logging in again.";
            emit_qr_error(events, message);
            return Err(message.to_string());
        }
    };

    if let Err(error) = supervisor.restart_account(&zalo_uid).await {
        let redacted_error = redact_secrets(&error.to_string());
        let _ = conversation_service.repository.set_account_status(
            &zalo_uid,
            AccountConnectionStatus::Disconnected,
            Some(&redacted_error),
        );
        let rollback_error = app_handle
            .state::<DbState>()
            .map_err(|state_error| state_error.to_string())
            .and_then(|db_state| {
                db_state
                    .conn
                    .lock()
                    .map_err(|lock_error| lock_error.to_string())
                    .and_then(|conn| {
                        rollback_failed_zalo_login(
                            &conn,
                            &imei,
                            session_snapshot,
                            existing_account_id.is_none().then_some(account_id),
                        )
                    })
            })
            .err();
        if let Some(rollback_error) = rollback_error {
            eprintln!(
                "rustsale-engine: failed to rollback Zalo login state: {}",
                redact_secrets(&rollback_error)
            );
        }
        eprintln!("rustsale-engine: failed to start Zalo supervisor session: {redacted_error}");
        let message =
            "Zalo login was saved but the realtime connection could not start. Please try again.";
        emit_qr_error(events, message);
        return Err(message.to_string());
    }

    if let Err(error) = emit_json(
        events,
        EVENT_ZALO_QR_SUCCESS,
        &ZaloQrSuccessEventPayload { imei: payload.imei },
    ) {
        eprintln!("rustsale-engine: failed to emit zalo-qr-success: {error:?}");
        return Err(String::from(
            "Zalo login succeeded, but the UI could not be notified.",
        ));
    }

    Ok(())
}

#[derive(Clone)]
struct ZaloSessionSnapshot {
    session: ZaloSession,
    auth_status: String,
    auth_checked_at: Option<String>,
    auth_error: Option<String>,
}

fn capture_zalo_session_snapshot(
    conn: &Connection,
    imei: &str,
) -> Result<Option<ZaloSessionSnapshot>, String> {
    conn.query_row(
        "SELECT imei, user_agent, cookies_json, language, display_name, avatar,
                zalo_uid, channel_account_id, COALESCE(auth_status, 'unknown'),
                auth_checked_at, auth_error
         FROM zalo_sessions WHERE imei = ?1",
        [imei],
        |row| {
            Ok(ZaloSessionSnapshot {
                session: ZaloSession {
                    imei: row.get(0)?,
                    user_agent: row.get(1)?,
                    cookies_json: row.get(2)?,
                    language: row.get(3)?,
                    display_name: row.get(4)?,
                    avatar: row.get(5)?,
                    zalo_uid: row.get(6)?,
                    channel_account_id: row.get(7)?,
                },
                auth_status: row.get(8)?,
                auth_checked_at: row.get(9)?,
                auth_error: row.get(10)?,
            })
        },
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn rollback_zalo_session_persistence(
    conn: &Connection,
    imei: &str,
    snapshot: Option<ZaloSessionSnapshot>,
) -> Result<(), String> {
    if let Some(snapshot) = snapshot {
        conn.execute(
            "INSERT INTO zalo_sessions
                (imei, user_agent, cookies_json, language, display_name, avatar,
                 auth_status, auth_checked_at, auth_error, zalo_uid, channel_account_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(imei) DO UPDATE SET
                user_agent = excluded.user_agent,
                cookies_json = excluded.cookies_json,
                language = excluded.language,
                display_name = excluded.display_name,
                avatar = excluded.avatar,
                auth_status = excluded.auth_status,
                auth_checked_at = excluded.auth_checked_at,
                auth_error = excluded.auth_error,
                zalo_uid = excluded.zalo_uid,
                channel_account_id = excluded.channel_account_id",
            rusqlite::params![
                snapshot.session.imei,
                snapshot.session.user_agent,
                snapshot.session.cookies_json,
                snapshot.session.language,
                snapshot.session.display_name,
                snapshot.session.avatar,
                snapshot.auth_status,
                snapshot.auth_checked_at,
                snapshot.auth_error,
                snapshot.session.zalo_uid,
                snapshot.session.channel_account_id,
            ],
        )
        .map_err(|error| error.to_string())?;
    } else {
        rustsale_core::db::delete_zalo_session(conn, imei).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn existing_zalo_account_for_login(
    conn: &Connection,
    imei: &str,
    zalo_uid: Option<&str>,
) -> Result<Option<i64>, String> {
    let uid = zalo_uid.unwrap_or("");
    conn.query_row(
        "SELECT ca.id
         FROM channel_accounts ca
         WHERE ca.channel = 'zalo'
           AND (
                (?2 != '' AND (ca.provider_account_key = ?2 OR ca.self_external_id = ?2))
                OR ca.provider_account_key = ?1
                OR ca.id IN (
                    SELECT channel_account_id FROM zalo_sessions
                    WHERE imei = ?1 AND channel_account_id IS NOT NULL
                )
           )
         ORDER BY CASE WHEN ?2 != '' AND ca.provider_account_key = ?2 THEN 0 ELSE 1 END,
                  ca.id
         LIMIT 1",
        rusqlite::params![imei, uid],
        |row| row.get(0),
    )
    .optional()
    .map_err(|error| error.to_string())
}

fn rollback_failed_zalo_login(
    conn: &Connection,
    imei: &str,
    snapshot: Option<ZaloSessionSnapshot>,
    newly_created_account_id: Option<i64>,
) -> Result<(), String> {
    rollback_zalo_session_persistence(conn, imei, snapshot)?;
    if let Some(account_id) = newly_created_account_id {
        conn.execute(
            "DELETE FROM channel_accounts
             WHERE id = ?1
               AND NOT EXISTS (
                   SELECT 1 FROM channel_conversations WHERE channel_account_id = ?1
               )
               AND NOT EXISTS (
                   SELECT 1 FROM zalo_sessions WHERE channel_account_id = ?1
               )",
            [account_id],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn sanitize_valid_zalo_uid(uid: Option<&str>) -> Option<String> {
    uid.map(str::trim)
        .filter(|value| {
            let lowercase = value.to_ascii_lowercase();
            if value.is_empty()
                || matches!(lowercase.as_str(), "0" | "-0" | "-1" | "null" | "undefined")
            {
                return false;
            }
            if value.chars().all(|c| c == '0') {
                return false;
            }
            true
        })
        .map(str::to_string)
}

fn require_zalo_uid(zalo_uid: Option<String>) -> Result<String, String> {
    sanitize_valid_zalo_uid(zalo_uid.as_deref()).ok_or_else(|| {
        String::from(
            "Zalo login succeeded, but the account UID could not be determined. No session was saved. Please try again.",
        )
    })
}

fn extract_zalo_profile_info(
    val: &serde_json::Value,
) -> (Option<String>, Option<String>, Option<String>) {
    let mut targets = vec![val];
    if let Some(d) = val.get("data") {
        targets.push(d);
    }
    if let Some(u) = val.get("userInfo") {
        targets.push(u);
    }
    if let Some(u) = val.get("data").and_then(|d| d.get("userInfo")) {
        targets.push(u);
    }
    if let Some(p) = val.get("profile") {
        targets.push(p);
    }

    let mut name = None;
    let mut phone = None;
    let mut avatar = None;

    for target in targets {
        if name.is_none() {
            name = target
                .get("zName")
                .or_else(|| target.get("dpName"))
                .or_else(|| target.get("zaloName"))
                .or_else(|| target.get("displayName"))
                .or_else(|| target.get("name"))
                .or_else(|| target.get("display_name"))
                .or_else(|| target.get("username"))
                .or_else(|| target.get("user_name"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if phone.is_none() {
            phone = target
                .get("phone")
                .or_else(|| target.get("phoneNumber"))
                .or_else(|| target.get("phone_number"))
                .or_else(|| target.get("mobile"))
                .or_else(|| target.get("sdT"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if avatar.is_none() {
            avatar = target
                .get("avatar_240")
                .or_else(|| target.get("avatar_120"))
                .or_else(|| target.get("avatar"))
                .or_else(|| target.get("avatarUrl"))
                .or_else(|| target.get("avatar_url"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
    }

    (name, phone, avatar)
}
