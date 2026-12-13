//! Argument parsing and validation for the 12 scraper engine ops.
//!
//! Malformed payloads, unknown fields, missing required fields, and out-of-range
//! values fail at the protocol boundary with `-100` ([`ERR_INVALID_REQUEST`]).

use crate::dispatch::OpError;
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::google_maps_jobs::types::{CreateScrapeJobRequest, ScrapeMode};
use rustsale_core::paging::places::{PlaceQuery, PlaceSort};
use serde::Deserialize;

const MAX_GEOCODE_QUERY_CHARS: usize = 200;
const MAX_COUNTRY_CODE_BYTES: usize = 32;
/// Hard per-page cap for `googleMaps.resultsPage` to keep replies safely below the 1 MB protocol limit.
pub(crate) const MAX_RESULTS_PAGE_LIMIT: u32 = 40;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JobIdArgs {
    #[serde(alias = "jobId")]
    job_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateJobArgs {
    mode: ScrapeMode,
    keyword: String,
    #[serde(default)]
    location: Option<String>,
    #[serde(default)]
    bbox: Option<[f64; 4]>,
    #[serde(default, alias = "stepKm")]
    step_km: Option<f64>,
    #[serde(default)]
    districts: Vec<String>,
    headless: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveBoundsArgs {
    #[serde(alias = "geonameId")]
    geoname_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GeocodeBboxArgs {
    query: String,
    #[serde(default, alias = "countryCode")]
    country_code: Option<String>,
}

/// Validated arguments for `googleMapsMore.geocodeBbox`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GeocodeBboxInput {
    pub(crate) query: String,
    pub(crate) country_code: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanGridArgs {
    bbox: Vec<f64>,
    #[serde(alias = "stepKm")]
    step_km: f64,
}

/// Validated arguments for `googleMapsMore.planGrid`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PlanGridInput {
    pub(crate) bbox: [f64; 4],
    pub(crate) step_km: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResultsPageQueryArgs {
    #[serde(default)]
    search: Option<String>,
    #[serde(default, alias = "importStatus")]
    import_status: Option<String>,
    #[serde(default, alias = "hasPhone")]
    has_phone: Option<bool>,
    #[serde(default)]
    sort: PlaceSort,
    #[serde(default)]
    descending: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResultsPageArgs {
    #[serde(alias = "jobId")]
    job_id: String,
    #[serde(default)]
    query: Option<ResultsPageQueryArgs>,
    #[serde(default)]
    search: Option<String>,
    #[serde(default, alias = "importStatus")]
    import_status: Option<String>,
    #[serde(default, alias = "hasPhone")]
    has_phone: Option<bool>,
    #[serde(default)]
    sort: Option<PlaceSort>,
    #[serde(default)]
    descending: Option<bool>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

/// Validated arguments for `googleMaps.resultsPage`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ResultsPageInput {
    pub(crate) job_id: String,
    pub(crate) query: PlaceQuery,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: u32,
}

fn invalid_args(message: impl Into<String>) -> OpError {
    OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: message.into(),
    }
}

fn decode<'a, T: Deserialize<'a>>(raw: &'a str, op: &str) -> Result<T, OpError> {
    serde_json::from_str(raw).map_err(|_| invalid_args(format!("invalid arguments for {op}")))
}

/// Validates that `raw` is an empty JSON object `{}`.
pub(crate) fn parse_empty(raw: &str, op: &str) -> Result<(), OpError> {
    let _: EmptyArgs = decode(raw, op)?;
    Ok(())
}

/// Validates `{ job_id }` (or `{ jobId }`) and ensures it is non-empty.
pub(crate) fn parse_job_id(raw: &str, op: &str) -> Result<String, OpError> {
    let args: JobIdArgs = decode(raw, op)?;
    let trimmed = args.job_id.trim();
    if trimmed.is_empty() {
        return Err(invalid_args(format!("{op}: job_id must not be empty")));
    }
    Ok(trimmed.to_string())
}

/// Validates and converts `googleMaps.createJob` arguments into v3's [`CreateScrapeJobRequest`].
pub(crate) fn parse_create_job(raw: &str) -> Result<CreateScrapeJobRequest, OpError> {
    let args: CreateJobArgs = decode(raw, "googleMaps.createJob")?;
    Ok(CreateScrapeJobRequest {
        mode: args.mode,
        keyword: args.keyword,
        location: args.location,
        bbox: args.bbox,
        step_km: args.step_km,
        districts: args.districts,
        headless: args.headless,
    })
}

/// Validates `{ geoname_id }` (or `{ geonameId }`) as a positive integer.
pub(crate) fn parse_resolve_bounds(raw: &str) -> Result<i64, OpError> {
    let args: ResolveBoundsArgs = decode(raw, "googleMapsMore.resolveBounds")?;
    if args.geoname_id <= 0 {
        return Err(invalid_args(
            "googleMapsMore.resolveBounds: geoname_id must be a positive integer",
        ));
    }
    Ok(args.geoname_id)
}

/// Validates `{ query, country_code? }` (or `{ query, countryCode? }`).
pub(crate) fn parse_geocode_bbox(raw: &str) -> Result<GeocodeBboxInput, OpError> {
    let args: GeocodeBboxArgs = decode(raw, "googleMapsMore.geocodeBbox")?;
    let query = args.query.trim();
    if query.is_empty() {
        return Err(invalid_args(
            "googleMapsMore.geocodeBbox: query must not be empty",
        ));
    }
    if query.chars().count() > MAX_GEOCODE_QUERY_CHARS {
        return Err(invalid_args(format!(
            "googleMapsMore.geocodeBbox: query must not exceed {MAX_GEOCODE_QUERY_CHARS} characters"
        )));
    }
    let country_code = match args.country_code {
        None => None,
        Some(raw_cc) => {
            let trimmed = raw_cc.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > MAX_COUNTRY_CODE_BYTES
                || !trimmed
                    .chars()
                    .all(|ch| ch.is_ascii_alphabetic() || ch == ',')
            {
                return Err(invalid_args(
                    "googleMapsMore.geocodeBbox: invalid country_code",
                ));
            } else {
                Some(trimmed.to_string())
            }
        }
    };
    Ok(GeocodeBboxInput {
        query: query.to_string(),
        country_code,
    })
}

/// Validates `{ bbox: [f64; 4], step_km }` (alias `stepKm`) for `googleMapsMore.planGrid`.
pub(crate) fn parse_plan_grid(raw: &str) -> Result<PlanGridInput, OpError> {
    let args: PlanGridArgs = decode(raw, "googleMapsMore.planGrid")?;
    let bbox: [f64; 4] = args
        .bbox
        .try_into()
        .map_err(|_| invalid_args("googleMapsMore.planGrid: bbox must hold four numbers"))?;
    Ok(PlanGridInput {
        bbox,
        step_km: args.step_km,
    })
}

/// Validates `googleMaps.resultsPage` arguments, accepting either flat filter fields
/// (`search`, `import_status`/`importStatus`, `has_phone`/`hasPhone`, `sort`, `descending`)
/// or a nested `query` object, and clamping `limit` to `1..=40`.
pub(crate) fn parse_results_page(raw: &str) -> Result<ResultsPageInput, OpError> {
    let args: ResultsPageArgs = decode(raw, "googleMaps.resultsPage")?;
    let job_id = args.job_id.trim();
    if job_id.is_empty() {
        return Err(invalid_args(
            "googleMaps.resultsPage: job_id must not be empty",
        ));
    }
    let has_flat_query = args.search.is_some()
        || args.import_status.is_some()
        || args.has_phone.is_some()
        || args.sort.is_some()
        || args.descending.is_some();
    if args.query.is_some() && has_flat_query {
        return Err(invalid_args(
            "googleMaps.resultsPage: pass either nested query or top-level filter fields, not both",
        ));
    }
    let query = match args.query {
        Some(nested) => PlaceQuery {
            search: nested.search,
            import_status: nested.import_status,
            has_phone: nested.has_phone,
            sort: nested.sort,
            descending: nested.descending,
        },
        None => PlaceQuery {
            search: args.search,
            import_status: args.import_status,
            has_phone: args.has_phone,
            sort: args.sort.unwrap_or_default(),
            descending: args.descending.unwrap_or(false),
        },
    };
    let cursor = args.cursor.filter(|value| !value.trim().is_empty());
    let limit = match args.limit {
        None | Some(0) => MAX_RESULTS_PAGE_LIMIT,
        Some(n) => n.min(MAX_RESULTS_PAGE_LIMIT),
    };
    Ok(ResultsPageInput {
        job_id: job_id.to_string(),
        query,
        cursor,
        limit,
    })
}
