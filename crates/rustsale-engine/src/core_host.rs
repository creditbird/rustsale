//! The one `rustsale_core::Core` of the engine process (RS-V4 #174, `docs/v4/engine-outbox-ops.md`).
//!
//! Every engine module that needs the conversation core (`outbox_ops`, `zalo_ops`, `whatsapp_ops`) takes the same
//! [`CoreProvider`], so there is exactly one `tokio` runtime, one `Core::start` and one `ConversationState` per
//! process. A second `ConversationState` would give two sets of channel supervisors, and `notify_outbox` would
//! wake the wrong one (split brain).
//!
//! The core starts on the first [`CoreProvider`] call, or in the background right after boot
//! ([`CoreHost::start_background`]): the channel supervisors must run from the moment the app opens, or no incoming
//! message raises `conversation-message-delta` until some op happens to touch the core. The boot thread never
//! blocks the op loop, so `ping` stays fast. A failed start is not cached, so the next call tries again. The rules follow `native/src/runtime.rs`:
//!
//! - the data dir must not be the folder of v2 or v3 (`com.rustsale.crm*`, except `com.rustsale.crm.v4`);
//! - the Zalo webhook env var must be unset;
//! - the runtime has four workers named `rustsale-core`;
//! - the local HTTP API is off (`local_api_port: None` keeps the env default, and the engine sets no clients file).
//!
//! The SQLite files are opened by the core with WAL and `busy_timeout` of 5 s (`rustsale_core::db::open_db_connection`),
//! so the engine and `rustsale-rul-worker` can write to the same database.
//!
//! Core events leave through the engine [`EventSink`] once [`CoreHost::attach_events`] ran (from `on_start`);
//! events raised before that are dropped, like the license events.

use crate::dispatch::EventSink;
use rustsale_core::host::{AppHandle, EventSink as CoreEventSink, PortError, Ports};
use rustsale_core::{Core, CoreConfig};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::runtime::{Builder, Handle, Runtime};

/// The prefix of the data folder of v2 and v3.
const LEGACY_DATA_PREFIX: &str = "com.rustsale.crm";
/// The v4 app folder, the only folder with that prefix the engine accepts.
const V4_APP_FOLDER: &str = "com.rustsale.crm.v4";
/// The v3 development guard: a set URL stops the start.
const WEBHOOK_ENV: &str = "RUSTSALE_ZALO_WEBHOOK_URL";
/// Name of the thread that starts the core after boot.
const BOOT_THREAD: &str = "rustsale-core-boot";
/// How long [`CoreHost::shutdown`] waits for the runtime tasks.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

/// Gives the handle of the one core and the handle of its runtime. Cheap to clone; shared by all modules.
pub type CoreProvider = Arc<dyn Fn() -> Result<(AppHandle, Handle), String> + Send + Sync>;

fn is_legacy_folder(component: Component<'_>) -> bool {
    let Component::Normal(name) = component else {
        return false;
    };
    let name = name.to_string_lossy().to_lowercase();
    name.starts_with(LEGACY_DATA_PREFIX) && name != V4_APP_FOLDER
}

/// Refuses the folder of every earlier version, in any spelling, and paths with `..`.
///
/// # Errors
/// A short message that names the rule.
pub fn check_data_dir(dir: &Path) -> Result<(), String> {
    if dir.components().any(is_legacy_folder) {
        return Err(
            "v4 must not use the data folder of v2 or v3 (com.rustsale.crm*): use rustsale-v4"
                .to_owned(),
        );
    }
    if dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("the data folder must not contain `..`".to_owned());
    }
    Ok(())
}

fn check_webhook_off(value: Option<&str>) -> Result<(), String> {
    match value.map(str::trim) {
        Some(url) if !url.is_empty() => Err(format!(
            "{WEBHOOK_ENV} is set; the Zalo webhook must stay disabled in v4 development"
        )),
        _ => Ok(()),
    }
}

/// Forwards the core events to the engine event channel once that is attached.
#[derive(Default)]
struct EventForwarder {
    sink: Mutex<Option<EventSink>>,
}

impl CoreEventSink for EventForwarder {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), PortError> {
        let sink = self
            .sink
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let Some(sink) = sink else {
            return Ok(());
        };
        // `to_string` writes one line: control characters inside strings are escaped.
        let data = serde_json::to_string(&payload)
            .map_err(|_| PortError::Failed("cannot encode the event".to_owned()))?;
        sink.emit(event, &data)
            .map_err(|e| PortError::Failed(format!("event `{event}` not sent: {e:?}")))
    }
}

/// The ports of a headless engine: events go to the engine channel, everything else is unsupported.
fn engine_ports(events: Arc<EventForwarder>) -> Ports {
    Ports {
        events,
        ..Ports::noop()
    }
}

/// The started core. `core` is declared first so it is dropped before the runtime.
struct Started {
    core: Core,
    runtime: Runtime,
}

/// Owner of the one runtime and the one core of the engine process.
pub struct CoreHost {
    data_dir: PathBuf,
    events: Arc<EventForwarder>,
    started: Mutex<Option<Started>>,
    /// Set by `shutdown`: nothing may start the core afterwards (a boot thread that lost the race with EOF).
    closed: AtomicBool,
}

impl CoreHost {
    /// Prepares the host. The core is not started yet.
    ///
    /// # Errors
    /// The data dir is the folder of an earlier version, or has `..`.
    pub fn new(data_dir: PathBuf) -> Result<Arc<Self>, String> {
        check_data_dir(&data_dir)?;
        Ok(Arc::new(Self {
            data_dir,
            events: Arc::new(EventForwarder::default()),
            started: Mutex::new(None),
            closed: AtomicBool::new(false),
        }))
    }

    /// Sends the core events to the engine event channel from now on.
    pub fn attach_events(&self, sink: EventSink) {
        *self
            .events
            .sink
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(sink);
    }

    /// The provider all conversation modules share.
    #[must_use]
    pub fn provider(self: &Arc<Self>) -> CoreProvider {
        let host = Arc::clone(self);
        Arc::new(move || host.get())
    }

    /// Starts the runtime and the core on the first call; later calls return the same handles.
    ///
    /// # Errors
    /// A message without secrets when the start fails. A failed start is tried again by the next call.
    pub fn get(&self) -> Result<(AppHandle, Handle), String> {
        let mut slot = self.started.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(started) = slot.as_ref() {
            return Ok((
                started.core.handle().clone(),
                started.runtime.handle().clone(),
            ));
        }
        if self.closed.load(Ordering::Acquire) {
            return Err("the engine is shutting down".to_owned());
        }
        check_webhook_off(std::env::var(WEBHOOK_ENV).ok().as_deref())?;
        rustsale_core::install_rustls_crypto_provider();
        let runtime = Builder::new_multi_thread()
            .worker_threads(4)
            .thread_name("rustsale-core")
            .enable_all()
            .build()
            .map_err(|e| format!("cannot start the runtime: {e}"))?;
        let core = Core::start(
            CoreConfig {
                data_dir: self.data_dir.clone(),
                local_api_port: None,
            },
            engine_ports(Arc::clone(&self.events)),
            runtime.handle(),
        )
        .map_err(|e| format!("cannot start the core: {e}"))?;
        let handles = (core.handle().clone(), runtime.handle().clone());
        *slot = Some(Started { core, runtime });
        Ok(handles)
    }

    /// Starts the core on a named background thread so the channel supervisors run from boot.
    ///
    /// Returns at once and never writes to stdout (the NDJSON channel): a failed start goes to stderr only, and the
    /// next op that needs the core tries again. Does nothing after [`CoreHost::shutdown`].
    pub fn start_background(self: &Arc<Self>) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let host = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name(BOOT_THREAD.to_owned())
            .spawn(move || {
                if let Err(e) = host.get() {
                    eprintln!("rustsale-engine: core boot: {e}");
                }
            });
        if let Err(e) = spawned {
            eprintln!("rustsale-engine: cannot spawn {BOOT_THREAD}: {e}");
        }
    }

    /// Whether the core is running.
    #[must_use]
    pub fn is_started(&self) -> bool {
        self.started
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some()
    }

    /// Stops the core and the runtime (stdin EOF). Does nothing when the core never started.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        let started = self
            .started
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(Started { core, runtime }) = started {
            drop(core);
            runtime.shutdown_timeout(SHUTDOWN_GRACE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_folders_are_refused_in_any_case() {
        for dir in [
            "/home/u/.local/share/com.rustsale.crm",
            "/home/u/.local/share/Com.RustSale.CRM.dev",
            "/x/com.rustsale.crm.v3/data",
        ] {
            assert!(check_data_dir(Path::new(dir)).is_err(), "{dir}");
        }
    }

    #[test]
    fn v4_folder_and_other_folders_pass() {
        assert!(check_data_dir(Path::new("/home/u/.local/share/com.rustsale.crm.v4")).is_ok());
        assert!(check_data_dir(Path::new("/tmp/rustsale-v4-data")).is_ok());
    }

    #[test]
    fn parent_dir_is_refused() {
        assert!(check_data_dir(Path::new("/tmp/a/../b")).is_err());
    }

    #[test]
    fn webhook_env_blocks_the_start() {
        assert!(check_webhook_off(None).is_ok());
        assert!(check_webhook_off(Some("  ")).is_ok());
        assert!(check_webhook_off(Some("https://hook.example/x")).is_err());
    }

    #[test]
    fn new_refuses_a_legacy_dir_and_shutdown_without_start_is_a_no_op() {
        assert!(CoreHost::new(PathBuf::from("/tmp/com.rustsale.crm")).is_err());
        let host = CoreHost::new(PathBuf::from("/tmp/rustsale-v4-never-started")).unwrap();
        assert!(!host.is_started());
        host.shutdown();
        assert!(!host.is_started());
    }

    #[test]
    fn nothing_starts_the_core_after_shutdown() {
        let host = CoreHost::new(PathBuf::from("/tmp/rustsale-v4-closed-host")).unwrap();
        host.shutdown();
        assert_eq!(
            host.get().err().as_deref(),
            Some("the engine is shutting down")
        );
        // A boot thread that lost the race with EOF is a no-op and starts nothing.
        host.start_background();
        assert!(!host.is_started());
    }

    #[test]
    fn events_before_attach_are_dropped_without_error() {
        let forwarder = EventForwarder::default();
        assert!(forwarder
            .emit("conversation-invalidated", serde_json::json!({"id": 1}))
            .is_ok());
    }
}
