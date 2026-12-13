//! RS-V4 #181 (W7-rul), first slice: the Google Maps scraper data side the TSX app (`app/`,
//! PR #302) calls on top of the `db` module.
//!
//! * `googleMaps.listJobs`, `googleMaps.getJob`, `googleMaps.deleteJob` over
//!   `google_maps_scrape_jobs` (v3 `google_maps_jobs::repository`: `list_jobs`, `get_job`,
//!   `delete_terminal_job`), in `rustsale.db`.
//! * `googleMapsMore.countryStatus`, `googleMapsMore.areas`, `googleMapsMore.searchAreas` over
//!   `administrative_catalog_*` (v3 `administrative_catalog::repository`: `status`,
//!   `list_children`, `search`), in the separate `administrative-catalog/catalog.db`: the caller
//!   opens that file with `db.open` and passes its handle as `h` (no `ATTACH`).
//!
//! Records keep the v3 snake_case field names and error text. See `docs/v4/rul-core-db.md`
//! ("Scraper jobs and administrative catalog") for the contract and the known differences.

use super::crm::{bi, bopt, bt, err_fmt, one_json_row, opt_nat, prep_with, stream_rows};
use super::tx::{begin, bind_all, commit, reject, rollback, tx_exec, tx_int, Arg};
use super::*;

/// One scrape job as the v3 `ScrapeJob` (`bbox` is the stored JSON array, booleans are real).
const JOB_OBJ: &str = "json_object('id',id,'mode',mode,'keyword',keyword,'location',location,\
'bbox',json(bbox_json),'step_km',step_km,'headless',json(CASE WHEN headless<>0 THEN 'true' ELSE 'false' END),\
'profile_dir',profile_dir,'blocked_url',blocked_url,'status',status,'stage',stage,\
'total_units',total_units,'processed_units',processed_units,'failed_units',failed_units,\
'businesses_discovered',businesses_discovered,'businesses_qualified',businesses_qualified,\
'leads_created',leads_created,'last_error_kind',last_error_kind,'last_error_message',last_error_message,\
'action_required',action_required,'event_sequence',event_sequence,'version',version,\
'run_generation',run_generation,'created_at',created_at,'started_at',started_at,\
'updated_at',updated_at,'completed_at',completed_at,\
'coverage_truncated',json(CASE WHEN coverage_truncated<>0 THEN 'true' ELSE 'false' END))";

/// v3 `list_jobs` newest first; `?1` limit (NULL or 0 = all), `?2` offset (NULL = 0).
fn sql_list_jobs() -> String {
    format!(
        "SELECT {JOB_OBJ} FROM google_maps_scrape_jobs ORDER BY created_at DESC, id DESC \
LIMIT CASE WHEN ?1 > 0 THEN ?1 ELSE -1 END OFFSET COALESCE(?2, 0)"
    )
}

/// v3 `load_job`: `?1` job id.
fn sql_get_job() -> String {
    format!("SELECT {JOB_OBJ} FROM google_maps_scrape_jobs WHERE id = ?1")
}

/// `0` when the job exists, `1` when it does not (`?1` job id).
const SQL_JOB_MISSING: &str =
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM google_maps_scrape_jobs WHERE id = ?1) THEN 0 ELSE 1 END";

/// In the delete transaction: `1` missing, `2` not terminal (v3 `ScrapeJobStatus::is_terminal`).
const SQL_DELETE_CHECK: &str = "SELECT CASE \
WHEN NOT EXISTS (SELECT 1 FROM google_maps_scrape_jobs WHERE id = ?1) THEN 1 \
WHEN (SELECT status FROM google_maps_scrape_jobs WHERE id = ?1) NOT IN ('partial','completed','failed','cancelled') THEN 2 \
ELSE 0 END";

const SQL_DELETE_JOB: &str = "DELETE FROM google_maps_scrape_jobs WHERE id = ?1";

const MSG_NOT_TERMINAL: &str = "only terminal jobs can be deleted";
const MSG_COUNTRY: &str = "country code must be a two-letter ISO code";
const MSG_LIMIT: &str = "administrative catalog result limit must be between 1 and 500";
const MSG_QUERY: &str = "administrative catalog query exceeds 200 characters";

/// v3 `normalize_country_code` as SQL over `?1`: `0` valid, `1` not two ASCII letters.
const SQL_COUNTRY_BAD: &str =
    "SELECT CASE WHEN length(trim(?1)) = 2 AND upper(trim(?1)) GLOB '[A-Z][A-Z]' THEN 0 ELSE 1 END";

/// The v3 `AdministrativeCountryStatus`; a country with no row is `not_loaded` (v3 `not_loaded`).
/// `?1` country code (normalized in SQL).
fn sql_country_status() -> String {
    const COLS: &str = "'country_code',country_code,'state',state,'fetched_at',fetched_at,\
'source_updated_at',source_updated_at,'record_count',record_count,'source_url',source_url,\
'last_error',last_error,'bbox',CASE WHEN min_lat IS NOT NULL AND max_lat IS NOT NULL AND min_lng IS NOT NULL AND max_lng IS NOT NULL \
THEN json_array(min_lat,max_lat,min_lng,max_lng) ELSE NULL END";
    format!(
        "SELECT json_object({COLS}) FROM administrative_catalog_countries WHERE country_code = upper(trim(?1)) \
UNION ALL SELECT json_object('country_code',upper(trim(?1)),'state','not_loaded','fetched_at',NULL,\
'source_updated_at',NULL,'record_count',0,'source_url',NULL,'last_error',NULL,'bbox',NULL) \
WHERE NOT EXISTS (SELECT 1 FROM administrative_catalog_countries WHERE country_code = upper(trim(?1)))"
    )
}

/// The v3 `AdministrativeAreaSummary` of `area` (`has_children` is a real boolean).
const AREA_OBJ: &str = "json_object('geoname_id',area.geoname_id,'country_code',area.country_code,\
'parent_id',area.parent_id,'name',area.name,'ascii_name',area.ascii_name,'feature_code',area.feature_code,\
'administrative_level',area.administrative_level,'kind',area.kind,'latitude',area.latitude,\
'longitude',area.longitude,'population',area.population,'canonical_path',area.canonical_path,\
'has_children',json(CASE WHEN EXISTS (SELECT 1 FROM administrative_catalog_areas child \
WHERE child.country_code = area.country_code AND child.parent_id = area.geoname_id) THEN 'true' ELSE 'false' END))";

/// v3 `list_children`: `?1` country, `?2` parent id (NULL = the roots), `?3` limit, `?4` offset.
fn sql_areas() -> String {
    format!(
        "SELECT {AREA_OBJ} FROM administrative_catalog_areas area \
WHERE area.country_code = upper(trim(?1)) AND ((?2 IS NULL AND area.parent_id IS NULL) OR area.parent_id = ?2) \
ORDER BY CASE area.kind WHEN 'administrative' THEN 0 ELSE 1 END, area.administrative_level, \
area.population DESC, area.canonical_path, area.geoname_id LIMIT ?3 OFFSET COALESCE(?4, 0)"
    )
}

/// v3 `search`: `?1` country, `?2` the raw query (trimmed, lowercased and LIKE-escaped here),
/// `?3` limit, `?4` offset. An empty query matches nothing.
fn sql_search_areas() -> String {
    format!(
        "SELECT {AREA_OBJ} FROM administrative_catalog_areas area \
WHERE area.country_code = upper(trim(?1)) AND trim(?2) <> '' \
AND area.search_text LIKE '%' || replace(replace(replace(lower(trim(?2)), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\' \
ORDER BY CASE WHEN lower(area.name) = lower(trim(?2)) THEN 0 ELSE 1 END, \
CASE area.kind WHEN 'administrative' THEN 0 ELSE 1 END, area.population DESC, \
area.canonical_path, area.geoname_id LIMIT ?3 OFFSET COALESCE(?4, 0)"
    )
}

/// Runs the one-integer query `sql` bound to `args` (read-only, no transaction); a step error
/// writes the db error and ends the operation.
fn scalar(f: &mut Fb<'_>, d: &Db, db: V, sql: &str, args: &[Arg]) -> R<V> {
    let stmt = prep_with(f, d, d.e_db, db, sql)?;
    bind_all(f, d, stmt, args)?;
    let rc = f.ffi_call(d.f_step, &[stmt])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })?;
    let z = f.c(0);
    let v = f.ffi_call(d.f_cint, &[stmt, z])?;
    f.ffi_call(d.f_fin, &[stmt])?;
    Ok(v)
}

/// Writes `{"err":"<message>"}` and ends the operation when `code` is `hit`.
fn err_if(f: &mut Fb<'_>, rt: &Rt, code: V, hit: i64, message: &str) -> R<()> {
    let is = f.eqk(code, hit);
    f.if_(is, |f| {
        lit(f, rt, &format!("{{\"err\":\"{message}\"}}"))?;
        f.retk(0);
        Ok(())
    })
}

fn declare(
    m: &mut Module,
    ops: &mut Vec<(&'static str, Fid)>,
    name: &'static str,
    doc: &str,
) -> Fid {
    let fid = m.declare(&format!("op_{}", name.replace('.', "_")), 0, doc);
    ops.push((name, fid));
    fid
}

/// Defines the scraper operations; returns them for the entry dispatch.
///
/// # Errors
/// Builder errors.
pub(super) fn define(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let mut ops: Vec<(&'static str, Fid)> = Vec::new();
    define_jobs(m, d, &mut ops)?;
    define_catalog(m, d, &mut ops)?;
    define_static(m, d, &mut ops)?;
    Ok(ops)
}

fn define_jobs(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let d = *d;
    let rt = d.rt;

    let o = declare(
        m,
        ops,
        "googleMaps.listJobs",
        "{h,limit?,offset?} -> {ok:[ScrapeJob]} newest first (v3 list_jobs); no limit or 0 answers every row",
    );
    let sql = sql_list_jobs();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bopt(f, &d, stmt, 1, limit)?;
        bopt(f, &d, stmt, 2, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "googleMaps.getJob",
        "{h,job_id} -> {ok:ScrapeJob} | {err:\"scrape job <id> was not found\"}",
    );
    let sql = sql_get_job();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_s(f, &rt, z, "job_id")?;
        bail_on_err(f)?;
        let miss = scalar(f, &d, db, SQL_JOB_MISSING, &[Arg::Text(id)])?;
        let gone = f.eqk(miss, 1);
        f.if_(gone, |f| {
            err_fmt(f, &rt, "scrape job ", Some(id), " was not found")?;
            f.retk(0);
            Ok(())
        })?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt(f, &d, stmt, 1, id)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "googleMaps.deleteJob",
        "{h,job_id} -> {ok:true} | {err}; refuses a missing job and a job that is not terminal (v3 delete_terminal_job)",
    );
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let id = req_s(f, &rt, z, "job_id")?;
        bail_on_err(f)?;
        begin(f, &d, db)?;
        let code = tx_int(f, &d, db, SQL_DELETE_CHECK, &[Arg::Text(id)])?;
        let gone = f.eqk(code, 1);
        f.if_(gone, |f| {
            rollback(f, &d, db)?;
            err_fmt(f, &rt, "scrape job ", Some(id), " was not found")?;
            f.retk(0);
            Ok(())
        })?;
        reject(f, &d, db, code, &[(2, MSG_NOT_TERMINAL)])?;
        let n = tx_exec(f, &d, db, SQL_DELETE_JOB, &[Arg::Text(id)])?;
        commit(f, &d, db)?;
        lit(f, &rt, "{\"ok\":")?;
        let one = f.eqk(n, 1);
        f.if_else(one, |f| lit(f, &rt, "true"), |f| lit(f, &rt, "false"))?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })
}

fn define_catalog(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let d = *d;
    let rt = d.rt;

    let o = declare(
        m,
        ops,
        "googleMapsMore.countryStatus",
        "{h,country_code} -> {ok:AdministrativeCountryStatus}; `h` is the catalog.db handle; a country with no row is not_loaded",
    );
    let sql = sql_country_status();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cc = req_s(f, &rt, z, "country_code")?;
        bail_on_err(f)?;
        let bad = scalar(f, &d, db, SQL_COUNTRY_BAD, &[Arg::Text(cc)])?;
        err_if(f, &rt, bad, 1, MSG_COUNTRY)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt(f, &d, stmt, 1, cc)?;
        one_json_row(f, &d, db, stmt)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "googleMapsMore.areas",
        "{h,country_code,parent_id?,limit?,offset?} -> {ok:[AdministrativeAreaSummary]}; children of parent_id (the roots when absent); limit 1..500 (absent or 0 = 500)",
    );
    let sql = sql_areas();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cc = req_s(f, &rt, z, "country_code")?;
        let parent = opt_nat(f, &rt, z, "parent_id")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let bad = scalar(f, &d, db, SQL_COUNTRY_BAD, &[Arg::Text(cc)])?;
        err_if(f, &rt, bad, 1, MSG_COUNTRY)?;
        let lim = page_limit(f, &rt, limit)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt(f, &d, stmt, 1, cc)?;
        bopt(f, &d, stmt, 2, parent)?;
        bi(f, &d, stmt, 3, lim)?;
        bopt(f, &d, stmt, 4, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "googleMapsMore.searchAreas",
        "{h,country_code,query,limit?,offset?} -> {ok:[AdministrativeAreaSummary]}; substring match on name, aliases and path; an empty query is []",
    );
    let sql = sql_search_areas();
    m.define(o, |f| {
        let db = get_db(f, &d)?;
        let z = f.c(0);
        let cc = req_s(f, &rt, z, "country_code")?;
        let query = req_s(f, &rt, z, "query")?;
        let limit = opt_nat(f, &rt, z, "limit")?;
        let offset = opt_nat(f, &rt, z, "offset")?;
        bail_on_err(f)?;
        let bad = scalar(f, &d, db, SQL_COUNTRY_BAD, &[Arg::Text(cc)])?;
        err_if(f, &rt, bad, 1, MSG_COUNTRY)?;
        let long = scalar(
            f,
            &d,
            db,
            "SELECT CASE WHEN length(trim(?1)) > 200 THEN 1 ELSE 0 END",
            &[Arg::Text(query)],
        )?;
        err_if(f, &rt, long, 1, MSG_QUERY)?;
        let lim = page_limit(f, &rt, limit)?;
        let stmt = prep_with(f, &d, d.e_db, db, &sql)?;
        bt(f, &d, stmt, 1, cc)?;
        bt(f, &d, stmt, 2, query)?;
        bi(f, &d, stmt, 3, lim)?;
        bopt(f, &d, stmt, 4, offset)?;
        stream_rows(f, &d, stmt)?;
        Ok(f.c(0))
    })
}

/// The two ops that need no database: v3 answers them from compiled-in data
/// (`get_preset_provinces`, the bundled GeoNames country list), so the worker does the same.
fn define_static(m: &mut Module, d: &Db, ops: &mut Vec<(&'static str, Fid)>) -> R<()> {
    let rt = d.rt;
    let o = declare(
        m,
        ops,
        "googleMapsMore.presetProvinces",
        "{} -> {ok:{<province name>:{minLat,maxLat,minLng,maxLng}}}; the 63 Vietnamese province boxes",
    );
    m.define(o, |f| {
        lit(
            f,
            &rt,
            &format!("{{\"ok\":{}}}", super::scraper_data::PRESET_PROVINCES),
        )?;
        Ok(f.c(0))
    })?;

    let o = declare(
        m,
        ops,
        "googleMapsMore.countries",
        "{} -> {ok:[AdministrativeCountry]}; the bundled GeoNames countries, sorted by name then code",
    );
    m.define(o, |f| {
        lit(
            f,
            &rt,
            &format!("{{\"ok\":{}}}", super::scraper_data::COUNTRIES),
        )?;
        Ok(f.c(0))
    })
}

/// The v3 `validate_limit` page size: absent (`-1`) or `0` is the cap (500), `1..=500` as given;
/// above 500 answers the v3 error and ends the operation.
fn page_limit(f: &mut Fb<'_>, rt: &Rt, limit: V) -> R<V> {
    let big = f.gtk(limit, 500);
    f.if_(big, |f| {
        lit(f, rt, &format!("{{\"err\":\"{MSG_LIMIT}\"}}"))?;
        f.retk(0);
        Ok(())
    })?;
    let out = f.var(limit)?;
    let unset = f.lek(limit, 0);
    f.if_(unset, |f| {
        f.setk(out, 500);
        Ok(())
    })?;
    Ok(f.get(out))
}
