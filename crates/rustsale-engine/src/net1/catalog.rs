//! `catalog.loadCountry`: the GeoNames download of the administrative catalog, run in the Slow lane with
//! `catalog-progress` events. The parsing and the SQLite write stay in `rustsale-core`; this module only
//! supplies the guarded downloader and the one-load-per-country rule.

use super::guard::{Guard, Limits, NetError};
use crate::dispatch::EventSink;
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use rustsale_core::administrative_catalog::repository::AdministrativeCatalogRepository;
use rustsale_core::administrative_catalog::service::{
    AdministrativeCatalogDownloader, AdministrativeCatalogService,
};
use rustsale_core::administrative_catalog::types::{
    AdministrativeCatalogState, AdministrativeCountryStatus,
};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// A whole archive download may take this long (the cap is 128 MiB).
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// A downloaded archive is held in memory (no temp file, so no `/tmp` TOCTOU race), so it is capped.
const MAX_COMPRESSED_BYTES: usize = 128 * 1024 * 1024;
/// One extracted entry may not exceed this many bytes. Entries are read through a bounded streaming reader and are
/// only ever opened by their fixed names (`<CC>.txt`, `adminCode5.txt`), never written to disk, so a zip bomb or a
/// zip-slip entry name cannot grow RAM past this cap or reach the file system.
const MAX_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;
/// Progress events are at most this often (the last one of a download always goes out).
const PROGRESS_EVERY: Duration = Duration::from_millis(100);

/// Why `catalog.loadCountry` did not run.
#[derive(Debug)]
pub enum LoadError {
    /// Another load of the same country is running.
    Busy,
    /// Not a two-letter country code, or one the catalog does not know.
    BadCountry(String),
    /// Anything else (data dir, database).
    Failed(String),
}

/// The catalog side of NET-1.
pub struct CatalogNet {
    guard: Guard,
    busy: Arc<Mutex<HashSet<String>>>,
}

/// Frees the per-country slot when the load ends, however it ends.
struct Slot {
    code: String,
    busy: Arc<Mutex<HashSet<String>>>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.busy
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.code);
    }
}

impl CatalogNet {
    pub fn new(guard: Guard) -> Self {
        Self {
            guard,
            busy: Arc::default(),
        }
    }

    fn claim(&self, code: &str) -> Option<Slot> {
        let mut set = self.busy.lock().unwrap_or_else(PoisonError::into_inner);
        if set.insert(code.to_string()) {
            Some(Slot {
                code: code.to_string(),
                busy: Arc::clone(&self.busy),
            })
        } else {
            None
        }
    }

    /// Loads `code` (a no-op when it is ready and `force_refresh` is false). Needs a Tokio context: call it from
    /// `Runtime::block_on`.
    ///
    /// # Errors
    /// See [`LoadError`]. A failed download is not an error: it is recorded as `state: failed` with `last_error`
    /// in the returned status, as the native command did.
    pub async fn load_country(
        &self,
        data_dir: &Path,
        events: &EventSink,
        code: &str,
        force_refresh: bool,
    ) -> Result<AdministrativeCountryStatus, LoadError> {
        let code = code.trim().to_ascii_uppercase();
        if code.len() != 2 || !code.bytes().all(|b| b.is_ascii_uppercase()) {
            return Err(LoadError::BadCountry(code));
        }
        let _slot = self.claim(&code).ok_or(LoadError::Busy)?;

        let repo = AdministrativeCatalogRepository::new(
            data_dir.join("administrative-catalog").join("catalog.db"),
        )
        .map_err(|e| LoadError::Failed(e.to_string()))?;
        let downloader = Arc::new(GuardedDownloader {
            guard: self.guard.clone(),
            events: events.clone(),
            code: code.clone(),
            last_emit: Mutex::new(None),
        });
        let service = AdministrativeCatalogService::with_size_limits(
            repo,
            downloader,
            MAX_COMPRESSED_BYTES,
            MAX_UNCOMPRESSED_BYTES,
        )
        .map_err(|e| LoadError::Failed(e.to_string()))?;
        let result = service.load_country(&code, force_refresh).await;
        let (phase, out) = match result {
            // A failed download or parse is recorded by the core service as `state: failed` and returned as `Ok`, so the
            // closing event has to follow the recorded state, not the `Result`.
            Ok(status) if status.state == AdministrativeCatalogState::Failed => {
                ("failed", Ok(status))
            }
            Ok(status) => ("done", Ok(status)),
            Err(e) => {
                let text = e.to_string();
                if text.starts_with("unknown country code") {
                    ("failed", Err(LoadError::BadCountry(code.clone())))
                } else {
                    ("failed", Err(LoadError::Failed(text)))
                }
            }
        };
        emit_progress(events, &code, phase, 0, None);
        out
    }
}

fn emit_progress(events: &EventSink, code: &str, phase: &str, done: u64, total: Option<u64>) {
    let data = serde_json::json!({
        "code": code,
        "phase": phase,
        "bytes_done": done,
        "bytes_total": total,
    });
    // A full or closed outbox only costs a progress tick.
    let _ = events.emit("catalog-progress", &data.to_string());
}

/// The downloader the core service uses instead of its own client.
struct GuardedDownloader {
    guard: Guard,
    events: EventSink,
    code: String,
    last_emit: Mutex<Option<Instant>>,
}

impl GuardedDownloader {
    fn throttled(&self, phase: &str, done: u64, total: Option<u64>) {
        let mut last = self
            .last_emit
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let due = match *last {
            Some(t) => t.elapsed() >= PROGRESS_EVERY,
            None => true,
        };
        if due {
            *last = Some(Instant::now());
            drop(last);
            emit_progress(&self.events, &self.code, phase, done, total);
        }
    }
}

#[async_trait]
impl AdministrativeCatalogDownloader for GuardedDownloader {
    async fn download(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>> {
        let target = self
            .guard
            .endpoints()
            .geonames_url(url)
            .map_err(|e| anyhow!("{e}"))?;
        let phase = if url.ends_with("/adminCode5.zip") {
            "download-admin5"
        } else {
            "download-country"
        };
        emit_progress(&self.events, &self.code, phase, 0, None);
        let progress = |done: u64, total: Option<u64>| self.throttled(phase, done, total);
        let reply = self
            .guard
            .get(
                &target,
                None,
                Limits {
                    max_bytes,
                    timeout: DOWNLOAD_TIMEOUT,
                },
                Some(&progress),
            )
            .await
            .map_err(|e: NetError| anyhow!("{e}"))?;
        if !reply.status.is_success() {
            return Err(anyhow!(
                "GeoNames trả về HTTP {} cho {phase}",
                reply.status.as_u16()
            ));
        }
        if !reply.body.starts_with(b"PK\x03\x04") {
            return Err(anyhow!("GeoNames không trả về tệp zip hợp lệ ({phase})"));
        }
        let size = reply.body.len() as u64;
        emit_progress(&self.events, &self.code, phase, size, Some(size));
        if phase == "download-admin5" {
            emit_progress(&self.events, &self.code, "importing", size, Some(size));
        }
        Ok(reply.body)
    }
}
