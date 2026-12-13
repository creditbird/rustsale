//! Runtime state, event forwarding, and clean EOF shutdown for scraper ops.

use super::args::{
    parse_create_job, parse_empty, parse_geocode_bbox, parse_job_id, parse_plan_grid,
    parse_resolve_bounds, parse_results_page,
};
use super::bounds::{BoundsRuntime, NominatimConfig};
use crate::dispatch::{EventSink, OpCtx, OpError, OpResult, RegisterError};
use crate::outbox::EventError;
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use rustsale_core::data_perms::{create_private_dir, secure_database};
use rustsale_core::google_maps_jobs::commands::GoogleMapsJobService;
use rustsale_core::google_maps_jobs::events::ScrapeEventPublisher;
use rustsale_core::google_maps_jobs::processor::GoogleMapsUnitProcessor;
use rustsale_core::google_maps_jobs::repository::ScrapeJobRepository;
use rustsale_core::google_maps_jobs::runner::{RetryPolicy, ScrapeJobRunner, ScrapeUnitProcessor};
use rustsale_core::paging::PageError;
#[cfg(test)]
use rustsale_core::scrapers::browser::BrowserAutomation;
use rustsale_core::scrapers::browser::BrowserManager;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::Duration;
use tokio::runtime::{Handle, Runtime};
use tokio::sync::{broadcast, watch, OnceCell};
use tokio::task::JoinHandle;

/// Kebab-case stdout NDJSON event emitted for scraper job progress and status changes.
pub(crate) const SCRAPE_JOB_EVENT_NAME: &str = "google-maps-scrape-job-event";

const PROCESSOR_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(250);
const RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(500);

/// Why registering or initializing scraper engine ops failed.
#[derive(Debug)]
pub enum ScraperEngineError {
    Register(RegisterError),
    Runtime(String),
    Http(String),
}

impl std::fmt::Display for ScraperEngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Register(err) => write!(f, "cannot register scraper op: {err:?}"),
            Self::Runtime(err) => write!(f, "cannot start scraper runtime: {err}"),
            Self::Http(err) => write!(f, "cannot build scraper HTTP client: {err}"),
        }
    }
}

impl std::error::Error for ScraperEngineError {}

pub(crate) struct ScraperConfig {
    pub(crate) nominatim: NominatimConfig,
    #[cfg(test)]
    pub(crate) browser_automation: Option<Arc<dyn BrowserAutomation>>,
    #[cfg(test)]
    pub(crate) processor_override: Option<Arc<dyn ScrapeUnitProcessor>>,
}

impl ScraperConfig {
    pub(crate) fn production() -> Self {
        Self {
            nominatim: NominatimConfig::production(),
            #[cfg(test)]
            browser_automation: None,
            #[cfg(test)]
            processor_override: None,
        }
    }
}

struct JobState {
    service: Arc<GoogleMapsJobService>,
    processor: Arc<dyn ScrapeUnitProcessor>,
    _events: Arc<ScrapeEventPublisher>,
    forwarder: StdMutex<Option<JoinHandle<()>>>,
}

pub(crate) struct ScraperEngine {
    rt_handle: Handle,
    runtime: StdMutex<Option<Runtime>>,
    browser_runtime: Arc<BrowserManager>,
    jobs: OnceCell<Arc<JobState>>,
    bounds: BoundsRuntime,
    event_sink: Arc<StdMutex<Option<EventSink>>>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    shutting_down: AtomicBool,
    #[cfg(test)]
    processor_override: Option<Arc<dyn ScrapeUnitProcessor>>,
}

impl ScraperEngine {
    pub(crate) fn new(config: ScraperConfig) -> Result<Arc<Self>, ScraperEngineError> {
        // Idempotent; reqwest with rustls requires a process-wide crypto provider.
        rustsale_core::install_rustls_crypto_provider();
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("scraper-ops")
            .enable_all()
            .build()
            .map_err(|err| ScraperEngineError::Runtime(err.to_string()))?;
        let rt_handle = rt.handle().clone();
        let bounds = BoundsRuntime::new(config.nominatim).map_err(ScraperEngineError::Http)?;
        #[cfg(test)]
        let browser_runtime = match config.browser_automation {
            Some(automation) => Arc::new(BrowserManager::with_automation(1, automation)),
            None => Arc::new(BrowserManager::new(1)),
        };
        #[cfg(not(test))]
        let browser_runtime = Arc::new(BrowserManager::new(1));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        Ok(Arc::new(Self {
            rt_handle,
            runtime: StdMutex::new(Some(rt)),
            browser_runtime,
            jobs: OnceCell::new(),
            bounds,
            event_sink: Arc::new(StdMutex::new(None)),
            shutdown_tx,
            shutdown_rx,
            shutting_down: AtomicBool::new(false),
            #[cfg(test)]
            processor_override: config.processor_override,
        }))
    }

    fn attach_events(&self, sink: &EventSink) {
        let mut slot = self
            .event_sink
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *slot = Some(sink.clone());
    }

    /// Runs eager startup initialization (`rustsale.db` schema migration +
    /// `recover_startup_exclusive()`, plus `administrative-catalog/catalog.db` schema creation)
    /// and attaches the live [`EventSink`]. Intended to be called from `serve_with_on_start`.
    pub(crate) fn start(&self, ctx: &OpCtx) {
        self.attach_events(&ctx.events);
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        if Handle::try_current().is_ok() {
            return;
        }
        let data_dir = ctx.data_dir.clone();
        self.rt_handle.block_on(async {
            if let Err(err) = self.ensure_jobs(&data_dir).await {
                eprintln!("rustsale-engine: scraper startup initialization failed: {err:?}");
            }
            if let Err(err) = self.bounds.ensure_repo(&data_dir).await {
                eprintln!(
                    "rustsale-engine: administrative catalog startup initialization failed: {err:?}"
                );
            }
        });
    }

    fn run_cancellable<F, T>(&self, fut: F) -> Result<T, OpError>
    where
        F: Future<Output = Result<T, OpError>>,
    {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(OpError::Domain("engine is shutting down".to_string()));
        }
        let mut cancel_rx = self.shutdown_rx.clone();
        self.rt_handle.block_on(async move {
            tokio::select! {
                biased;
                _ = wait_cancelled(&mut cancel_rx) => {
                    Err(OpError::Domain("engine is shutting down".to_string()))
                }
                result = fut => result,
            }
        })
    }

    async fn ensure_jobs(&self, data_dir: &Path) -> Result<&Arc<JobState>, OpError> {
        let data_dir = data_dir.to_path_buf();
        self.jobs
            .get_or_try_init(|| async move {
                let db_path = data_dir.join("rustsale.db");
                let profile_root = data_dir.join("google-maps-profiles");
                let repo = tokio::task::spawn_blocking(move || {
                    create_private_dir(&data_dir).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot prepare data directory: {err}"),
                    })?;
                    secure_database(&db_path).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot secure database permissions: {err}"),
                    })?;
                    let db_path_str = db_path
                        .to_str()
                        .ok_or_else(|| OpError::Coded {
                            code: ERR_INTERNAL,
                            message: "database path is not valid UTF-8".to_string(),
                        })?
                        .to_string();
                    let repository =
                        ScrapeJobRepository::new(db_path_str).map_err(|err| OpError::Coded {
                            code: ERR_INTERNAL,
                            message: format!("cannot initialize scraper repository: {err}"),
                        })?;
                    secure_database(&db_path).map_err(|err| OpError::Coded {
                        code: ERR_INTERNAL,
                        message: format!("cannot secure database permissions: {err}"),
                    })?;
                    Ok(Arc::new(repository))
                })
                .await
                .map_err(|_| OpError::Coded {
                    code: ERR_INTERNAL,
                    message: "scraper repository initialization task panicked".to_string(),
                })??;

                let events = Arc::new(ScrapeEventPublisher::default());
                let rx = events.subscribe();
                let forwarder = spawn_event_forwarder(
                    &self.rt_handle,
                    rx,
                    Arc::clone(&self.event_sink),
                    self.shutdown_rx.clone(),
                );

                #[cfg(test)]
                let processor: Arc<dyn ScrapeUnitProcessor> = match &self.processor_override {
                    Some(override_proc) => Arc::clone(override_proc),
                    None => Arc::new(GoogleMapsUnitProcessor::new(
                        Arc::clone(&repo),
                        Arc::clone(&events),
                    )),
                };
                #[cfg(not(test))]
                let processor: Arc<dyn ScrapeUnitProcessor> = Arc::new(
                    GoogleMapsUnitProcessor::new(Arc::clone(&repo), Arc::clone(&events)),
                );

                let runner = Arc::new(ScrapeJobRunner::new(
                    Arc::clone(&repo),
                    Arc::clone(&processor),
                    Arc::clone(&events),
                    RetryPolicy::default(),
                ));
                runner.expect_startup_recovery();
                let service = Arc::new(GoogleMapsJobService::new(
                    repo,
                    Arc::clone(&runner),
                    profile_root,
                ));
                if let Err(err) = service.recover_startup_exclusive().await {
                    eprintln!("rustsale-engine: scraper startup recovery failed: {err}");
                }

                Ok(Arc::new(JobState {
                    service,
                    processor,
                    _events: events,
                    forwarder: StdMutex::new(Some(forwarder)),
                }))
            })
            .await
    }

    /// Stops the browser processor, aborts the event forwarder, and shuts down the
    /// private Tokio runtime cleanly so stdin EOF never hangs the process.
    ///
    /// Matches v3 app-exit behavior: an active `running` job is intentionally left
    /// un-paused in SQLite so the next engine startup's `recover_startup_exclusive()`
    /// transitions it to `interrupted` and restores interrupted unit attempt counts.
    pub(crate) fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.shutdown_tx.send_replace(true);

        let inside_tokio = Handle::try_current().is_ok();
        if !inside_tokio {
            self.rt_handle.block_on(async {
                if let Some(jobs) = self.jobs.get() {
                    let _ =
                        tokio::time::timeout(PROCESSOR_SHUTDOWN_TIMEOUT, jobs.processor.shutdown())
                            .await;
                    if let Some(handle) = jobs
                        .forwarder
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .take()
                    {
                        handle.abort();
                    }
                }
                let _ =
                    tokio::time::timeout(PROCESSOR_SHUTDOWN_TIMEOUT, self.browser_runtime.close())
                        .await;
            });
        } else if let Some(jobs) = self.jobs.get() {
            if let Some(handle) = jobs
                .forwarder
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take()
            {
                handle.abort();
            }
        }

        let runtime = self
            .runtime
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(rt) = runtime {
            if inside_tokio {
                rt.shutdown_background();
            } else {
                rt.shutdown_timeout(RUNTIME_SHUTDOWN_TIMEOUT);
            }
        }
    }

    pub(crate) fn op_runtime_status(&self, ctx: &OpCtx, args: &str) -> OpResult {
        parse_empty(args, "googleMaps.runtimeStatus")?;
        self.attach_events(&ctx.events);
        let status = self.run_cancellable(async {
            self.browser_runtime
                .runtime_status()
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&status)
    }

    pub(crate) fn op_prepare_runtime(&self, ctx: &OpCtx, args: &str) -> OpResult {
        parse_empty(args, "googleMapsMore.prepareRuntime")?;
        self.attach_events(&ctx.events);
        let status = self.run_cancellable(async {
            self.browser_runtime
                .prepare_runtime()
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&status)
    }

    pub(crate) fn op_create_job(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let request = parse_create_job(args)?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .create_job(request)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_pause_job(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let job_id = parse_job_id(args, "googleMaps.pauseJob")?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .pause_job(&job_id)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_resume_job(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let job_id = parse_job_id(args, "googleMaps.resumeJob")?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .resume_job(&job_id)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_cancel_job(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let job_id = parse_job_id(args, "googleMaps.cancelJob")?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .cancel_job(&job_id)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_retry_failed_units(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let job_id = parse_job_id(args, "googleMapsMore.retryFailedUnits")?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .retry_failed_units(&job_id)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_retry_email_enrichment(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let job_id = parse_job_id(args, "googleMapsMore.retryEmailEnrichment")?;
        self.attach_events(&ctx.events);
        let job = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .retry_email_enrichment(&job_id)
                .await
                .map_err(|err| OpError::Domain(err.to_string()))
        })?;
        to_json(&job)
    }

    pub(crate) fn op_resolve_bounds(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let geoname_id = parse_resolve_bounds(args)?;
        self.attach_events(&ctx.events);
        let bounds = self.run_cancellable(async {
            self.bounds.resolve_bounds(&ctx.data_dir, geoname_id).await
        })?;
        to_json(&bounds)
    }

    pub(crate) fn op_geocode_bbox(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let input = parse_geocode_bbox(args)?;
        self.attach_events(&ctx.events);
        let bbox = self.run_cancellable(async {
            self.bounds
                .geocode_bbox(&ctx.data_dir, &input.query, input.country_code.as_deref())
                .await
        })?;
        to_json(&bbox)
    }

    pub(crate) fn op_plan_grid(&self, _ctx: &OpCtx, args: &str) -> OpResult {
        let input = parse_plan_grid(args)?;
        let plan = rustsale_core::commands::plan_grid_crawl(input.bbox, input.step_km).map_err(
            |message| OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message,
            },
        )?;
        to_json(&plan)
    }

    pub(crate) fn op_results_page(&self, ctx: &OpCtx, args: &str) -> OpResult {
        let input = parse_results_page(args)?;
        self.attach_events(&ctx.events);
        let page = self.run_cancellable(async {
            let jobs = self.ensure_jobs(&ctx.data_dir).await?;
            jobs.service
                .list_results_page(&input.job_id, input.query, input.cursor, input.limit)
                .await
                .map_err(map_page_error)
        })?;
        to_json(&page)
    }
}

impl Drop for ScraperEngine {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|cancelled| *cancelled).await;
}

fn spawn_event_forwarder(
    handle: &Handle,
    mut rx: broadcast::Receiver<rustsale_core::google_maps_jobs::types::ScrapeJobEvent>,
    sink_slot: Arc<StdMutex<Option<EventSink>>>,
    mut cancel_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    handle.spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = wait_cancelled(&mut cancel_rx) => break,
                received = rx.recv() => match received {
                    Ok(event) => {
                        let sink = sink_slot
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .clone();
                        if let Some(sink) = sink {
                            match serde_json::to_string(&event) {
                                Ok(json) => match sink.emit(SCRAPE_JOB_EVENT_NAME, &json) {
                                    Ok(()) => {}
                                    Err(EventError::Closed) => break,
                                    Err(err) => {
                                        eprintln!(
                                            "rustsale-engine: failed to emit {SCRAPE_JOB_EVENT_NAME}: {err:?}"
                                        );
                                    }
                                },
                                Err(err) => {
                                    eprintln!(
                                        "rustsale-engine: failed to encode {SCRAPE_JOB_EVENT_NAME}: {err}"
                                    );
                                }
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        eprintln!(
                            "rustsale-engine: scraper event forwarder lagged by {skipped} events"
                        );
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    })
}

fn map_page_error(err: PageError) -> OpError {
    match err {
        PageError::InvalidRequest(message) => OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message,
        },
        PageError::InvalidCursor(_) | PageError::Database(_) => OpError::Domain(err.to_string()),
        PageError::Internal(message) => OpError::Coded {
            code: ERR_INTERNAL,
            message,
        },
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> OpResult {
    serde_json::to_string(value).map_err(|_| OpError::Coded {
        code: ERR_INTERNAL,
        message: "cannot encode scraper op reply".to_string(),
    })
}
