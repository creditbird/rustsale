#![recursion_limit = "256"]
//! `rustsale-core`: WhatsApp runtime core for `rustsale-engine`, independent of any UI shell.
//!
//! Initializes SQLite storage (`rustsale.db` in WAL mode), owner-only data permissions,
//! `instance_lock`, and `ConversationState` (`WhatsAppLoginManager` + `WhatsAppSupervisor`).

use std::path::PathBuf;

pub mod conversation;
pub mod data_perms;
pub mod db;
pub mod events;
pub mod host;
pub mod instance_lock;
pub mod models;

use host::{AppHandle, Ports};

/// Errors that can prevent the core from starting.
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("cannot create data directory {path}: {source}")]
    DataDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("data path is not valid UTF-8: {0}")]
    NonUtf8Path(PathBuf),
    #[error("another RustSale instance is already using {0}")]
    AlreadyRunning(PathBuf),
    #[error("cannot take the instance lock: {0}")]
    InstanceLock(String),
    #[error("cannot initialize database: {0}")]
    Database(String),
}

/// Static configuration supplied by the engine host.
#[derive(Debug, Clone)]
pub struct CoreConfig {
    /// Application data directory (database, WhatsApp sessions, spool).
    pub data_dir: PathBuf,
}

/// A started core: owns the [`AppHandle`] with managed WhatsApp runtime state.
#[derive(Debug, Clone)]
pub struct Core {
    handle: AppHandle,
}

impl Core {
    pub fn handle(&self) -> &AppHandle {
        &self.handle
    }

    /// Initialize storage, register `ConversationState`, and spawn `WhatsAppSupervisor`
    /// background workers on `runtime`.
    pub fn start(
        config: CoreConfig,
        ports: Ports,
        runtime: &tokio::runtime::Handle,
    ) -> Result<Self, CoreError> {
        let _guard = runtime.enter();
        let handle = AppHandle::new(ports);

        let app_data_dir = config.data_dir.clone();
        data_perms::create_private_dir(&app_data_dir).map_err(|source| CoreError::DataDir {
            path: app_data_dir.clone(),
            source,
        })?;
        let instance_lock =
            instance_lock::InstanceLock::acquire(&app_data_dir).map_err(|error| match error {
                instance_lock::InstanceLockError::AlreadyRunning { path } => {
                    CoreError::AlreadyRunning(path)
                }
                other => CoreError::InstanceLock(other.to_string()),
            })?;
        handle.manage(instance_lock);

        let private_subdir = |name: &str| -> Result<PathBuf, CoreError> {
            let path = app_data_dir.join(name);
            data_perms::create_private_subdir(&path).map_err(|source| CoreError::DataDir {
                path: path.clone(),
                source,
            })?;
            Ok(path)
        };
        let attachments_spool_dir = private_subdir("attachments-spool")?;
        let whatsapp_sessions_dir = private_subdir("whatsapp-sessions")?;

        let db_path = app_data_dir.join("rustsale.db");
        data_perms::secure_database(&db_path).map_err(|source| CoreError::DataDir {
            path: db_path.clone(),
            source,
        })?;
        let db_path_str = db_path
            .to_str()
            .ok_or_else(|| CoreError::NonUtf8Path(db_path.clone()))?;

        let conn =
            db::init_db(db_path_str).map_err(|source| CoreError::Database(source.to_string()))?;
        drop(conn);
        data_perms::secure_database(&db_path).map_err(|source| CoreError::DataDir {
            path: db_path.clone(),
            source,
        })?;

        let conversation_repository = std::sync::Arc::new(
            conversation::repository::ConversationRepository::new(db_path_str.to_string()),
        );
        let conversation_events =
            std::sync::Arc::new(conversation::events::ConversationEventPublisher::new(256));
        let conversation_service =
            std::sync::Arc::new(conversation::service::ConversationService::new(
                conversation_repository,
                conversation_events.clone(),
                attachments_spool_dir,
            ));
        let whatsapp_supervisor =
            std::sync::Arc::new(conversation::whatsapp::supervisor::WhatsAppSupervisor::new(
                db_path_str.to_string(),
                whatsapp_sessions_dir.clone(),
                conversation_events.clone(),
            ));
        let whatsapp_login_manager =
            std::sync::Arc::new(conversation::whatsapp::login::WhatsAppLoginManager::new(
                db_path_str.to_string(),
                whatsapp_sessions_dir,
                Some(handle.clone()),
            ));
        whatsapp_login_manager.with_supervisor(whatsapp_supervisor.clone());
        whatsapp_supervisor.with_service(conversation_service.clone());

        let ws_startup = whatsapp_supervisor.clone();
        tokio::spawn(async move {
            let _ = ws_startup.load_active_sessions_on_startup().await;
        });

        let conversation_state = conversation::commands::ConversationState {
            service: conversation_service.clone(),
            whatsapp_supervisor: whatsapp_supervisor.clone(),
            whatsapp_login_manager,
        };
        handle.manage(conversation_state);
        conversation_events.spawn_event_forwarder(handle.clone());

        let startup_service = conversation_service;
        let startup_wa_supervisor = whatsapp_supervisor;
        tokio::spawn(async move {
            if let Err(error) = startup_service.recover_outbox_startup() {
                tracing::error!(target: "conversation", %error, "outbox recovery failed");
            }
            startup_wa_supervisor
                .run_loop(std::time::Duration::from_millis(200))
                .await;
        });

        Ok(Self { handle })
    }
}

pub fn install_rustls_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
