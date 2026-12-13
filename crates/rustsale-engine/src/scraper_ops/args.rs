//! Argument parsing and validation for the 10 scraper engine ops.
//!
//! Malformed payloads, unknown fields, missing required fields, and out-of-range
//! values fail at the protocol boundary with `-100` ([`ERR_INVALID_REQUEST`]).

use crate::dispatch::OpError;
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::google_maps_jobs::types::{CreateScrapeJobRequest, ScrapeMode};
use serde::Deserialize;

const MAX_GEOCODE_QUERY_CHARS: usize = 200;
const MAX_COUNTRY_CODE_BYTES: usize = 32;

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
