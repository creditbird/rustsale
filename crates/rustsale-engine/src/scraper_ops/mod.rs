//! Google Maps scraper and Nominatim bounds ops for `rustsale-engine` (RS-V4 #182, slice C).
//!
//! Exports a single entry point [`register`] that installs all 12 NDJSON ops on a [`Registry`]
//! and returns a [`ScraperHandle`] whose [`ScraperHandle::start`] performs eager startup schema
//! initialization and crash recovery, and whose [`ScraperHandle::shutdown`] (also called on
//! [`Drop`]) stops background tasks cleanly on stdin EOF:
//! - `googleMaps.runtimeStatus` (`Group::Read`, `Lane::Fast`)
//! - `googleMaps.createJob`, `googleMaps.pauseJob`, `googleMaps.resumeJob`, `googleMaps.cancelJob`
//!   (`Group::Effect`, `Lane::Slow`)
//! - `googleMaps.resultsPage` (`Group::Read`, `Lane::Slow`)
//! - `googleMapsMore.prepareRuntime`, `googleMapsMore.retryFailedUnits`,
//!   `googleMapsMore.retryEmailEnrichment` (`Group::Effect`, `Lane::Slow`)
//! - `googleMapsMore.resolveBounds` (`Group::Effect`, `Lane::Slow`) and
//!   `googleMapsMore.geocodeBbox` (`Group::Read`, `Lane::Slow`)
//! - `googleMapsMore.planGrid` (`Group::Read`, `Lane::Fast`)

mod args;
mod bounds;
mod runtime;
#[cfg(test)]
mod tests;

use crate::dispatch::{Group, Lane, OpCtx, Registry};
use runtime::{ScraperConfig, ScraperEngine};
use std::sync::Arc;

pub use runtime::ScraperEngineError;

/// Lifecycle guard returned by [`register`]. Calling [`Self::start`] from `serve_with_on_start`
/// attaches events, ensures the SQLite schemas exist, and recovers stale `running` jobs; calling
/// [`Self::shutdown`] (or dropping the handle) stops background tasks and shuts down the private
/// Tokio runtime cleanly on stdin EOF.
pub struct ScraperHandle {
    engine: Arc<ScraperEngine>,
}

impl ScraperHandle {
    /// Attaches the engine [`crate::EventSink`], initializes the scraper and administrative catalog
    /// SQLite schemas, and runs `recover_startup_exclusive()` so stale `running` jobs become
    /// `interrupted` before any op or Rul query runs.
    pub fn start(&self, ctx: &OpCtx) {
        self.engine.start(ctx);
    }

    /// Stops browser processors and background tasks without hanging on EOF.
    pub fn shutdown(&self) {
        self.engine.shutdown();
    }
}

impl Drop for ScraperHandle {
    fn drop(&mut self) {
        self.engine.shutdown();
    }
}

/// Registers all 12 Google Maps scraper, grid planning, and Nominatim bounds ops on `registry`.
///
/// # Errors
/// Returns [`ScraperEngineError`] if any op name is already taken or the runtime/HTTP client
/// cannot be initialized.
pub fn register(registry: &mut Registry) -> Result<ScraperHandle, ScraperEngineError> {
    register_with_config(registry, ScraperConfig::production())
}

fn register_with_config(
    registry: &mut Registry,
    config: ScraperConfig,
) -> Result<ScraperHandle, ScraperEngineError> {
    let engine = ScraperEngine::new(config)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.runtimeStatus",
            Group::Read,
            Lane::Fast,
            move |ctx, args| e.op_runtime_status(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.createJob",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_create_job(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.pauseJob",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_pause_job(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.resumeJob",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_resume_job(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.cancelJob",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_cancel_job(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.prepareRuntime",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_prepare_runtime(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.retryFailedUnits",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_retry_failed_units(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.retryEmailEnrichment",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_retry_email_enrichment(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.resolveBounds",
            Group::Effect,
            Lane::Slow,
            move |ctx, args| e.op_resolve_bounds(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.geocodeBbox",
            Group::Read,
            Lane::Slow,
            move |ctx, args| e.op_geocode_bbox(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMapsMore.planGrid",
            Group::Read,
            Lane::Fast,
            move |ctx, args| e.op_plan_grid(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    let e = Arc::clone(&engine);
    registry
        .register(
            "googleMaps.resultsPage",
            Group::Read,
            Lane::Slow,
            move |ctx, args| e.op_results_page(ctx, args),
        )
        .map_err(ScraperEngineError::Register)?;

    Ok(ScraperHandle { engine })
}
