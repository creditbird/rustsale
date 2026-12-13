//! RS-V4 #182 Slice A: hardware ID (`util.hardwareId`), lead import
//! (`importLeads.inspectFile`, `importLeads.execute`, `importLeads.discardFile`), and SMTP
//! (`templates.testSmtpConnection`, `campaigns.sendEmailOutreach`).
//!
//! Exports a single entry point [`register`] so sibling `#182` slices stay conflict-free in
//! `lib.rs` and `main.rs`.

mod hardware;
mod import;
mod smtp;

#[cfg(test)]
mod tests;

use crate::dispatch::{OpError, RegisterError, Registry};
use crate::proto::ERR_INVALID_REQUEST;
use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

/// SQLite database filename under the engine's `data_dir` (matches `rustsale-core` & `workerWire.ts`).
pub(crate) const DB_FILENAME: &str = "rustsale.db";

/// Minimum SQLite busy timeout so Slice A connections coexist cleanly with `Core::start` under WAL.
pub(crate) const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_millis(5_000);

/// Registers all `#182` Slice A ops on `registry` and sweeps orphan PII files from
/// `<data_dir>/import-spool` (creating the directory with mode `0700` on Unix).
///
/// # Errors
/// Returns [`RegisterError`] if any op name is already registered.
pub fn register(registry: &mut Registry, data_dir: &Path) -> Result<(), RegisterError> {
    import::prepare_and_sweep_spool(data_dir);
    hardware::register(registry)?;
    import::register(registry)?;
    smtp::register(registry)?;
    Ok(())
}

pub(crate) fn parse_args<T: DeserializeOwned>(raw: &str) -> Result<T, OpError> {
    serde_json::from_str::<T>(raw).map_err(|e| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: format!("invalid arguments: {e}"),
    })
}

pub(crate) fn to_single_line_json<T: Serialize>(value: &T) -> Result<String, OpError> {
    serde_json::to_string(value)
        .map_err(|e| OpError::Domain(format!("failed to serialize reply: {e}")))
}

pub(crate) fn open_engine_db(data_dir: &Path) -> Result<Connection, OpError> {
    let db_path = data_dir.join(DB_FILENAME);
    let db_str = db_path
        .to_str()
        .ok_or_else(|| OpError::Domain(String::from("data dir path is not valid UTF-8")))?;
    let conn = rustsale_core::db::init_db(db_str)
        .map_err(|e| OpError::Domain(format!("Database error: {e}")))?;
    conn.busy_timeout(SQLITE_BUSY_TIMEOUT)
        .map_err(|e| OpError::Domain(format!("Database error: {e}")))?;
    Ok(conn)
}
