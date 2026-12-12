//! Golden parity fixture generator and verifier for RustSale v4 (issue #133).
//!
//! Invokes the live `rustsale-core` functions over isolated temporary SQLite
//! databases and pure inputs, emitting deterministic JSON fixtures under
//! `rul-core/tests/fixtures/` so the Rul v1.2 core (`db.rls`,
//! `conversations.rls`) can be verified 1:1 against `crates/rustsale-core`.

pub mod channel_filter;
pub mod conv_inbox;
pub mod conv_links;
pub mod crm_backend;
pub mod crm_contacts;
pub mod crm_ops;
pub mod db_schema;
pub mod message_normalization;
pub(crate) mod op_steps;
pub mod rul_backend;
pub mod rul_schema;
pub mod timeline;

use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

/// Current schema version written into every fixture file and `manifest.json`.
pub const FIXTURE_SCHEMA_VERSION: u32 = 1;

/// Minimum required number of golden fixture cases (issue #133 brief).
pub const MIN_FIXTURE_CASES: usize = 40;

#[derive(Debug, thiserror::Error)]
pub enum FixtureError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("core error: {0}")]
    Core(String),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("io error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("temp directory error: {0}")]
    TempDir(std::io::Error),
    #[error("duplicate fixture id: {0}")]
    DuplicateId(String),
    #[error("fixture mismatch for {file}: {detail}")]
    Mismatch { file: String, detail: String },
}

/// One self-contained golden parity fixture file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FixtureCase {
    pub schema_version: u32,
    pub id: String,
    pub suite: String,
    pub target_functions: Vec<String>,
    pub description: String,
    pub input: Value,
    pub expected: Value,
}

/// Index entry in `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub id: String,
    pub suite: String,
    pub file: String,
    pub target_functions: Vec<String>,
}

/// Top-level index written to `rul-core/tests/fixtures/manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FixtureManifest {
    pub schema_version: u32,
    pub source_crate: String,
    pub total_fixtures: usize,
    pub suite_counts: BTreeMap<String, usize>,
    pub fixtures: Vec<ManifestEntry>,
}

/// Isolated temporary SQLite database initialized via `rustsale_core::db::init_db`.
pub(crate) struct TempCoreDb {
    _dir: TempDir,
    path: String,
}

impl TempCoreDb {
    pub(crate) fn new() -> Result<(Self, rusqlite::Connection), FixtureError> {
        let dir = TempDir::new().map_err(FixtureError::TempDir)?;
        let db_path = dir.path().join("rustsale-v4-parity.db");
        let path_str = db_path
            .to_str()
            .ok_or_else(|| FixtureError::Core("non-UTF-8 temporary database path".to_string()))?
            .to_string();
        let conn = rustsale_core::db::init_db(&path_str)?;
        Ok((
            Self {
                _dir: dir,
                path: path_str,
            },
            conn,
        ))
    }

    pub(crate) fn path(&self) -> &str {
        &self.path
    }
}

/// Returns `true` when `raw` is a valid RFC 3339 timestamp with UTC offset (`Z` or `+00:00`).
pub(crate) fn is_rfc3339_utc(raw: &str) -> bool {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.offset().local_minus_utc() == 0)
        .unwrap_or(false)
}

/// Returns `true` when `raw` is a valid RFC 3339 timestamp ending with `'Z'`.
pub(crate) fn is_rfc3339_utc_z(raw: &str) -> bool {
    raw.ends_with('Z') && is_rfc3339_utc(raw)
}

/// Generates all golden parity fixtures across all five suites by invoking
/// `crates/rustsale-core` directly.
pub fn generate_all_fixtures() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut fixtures = Vec::new();
    fixtures.extend(channel_filter::generate()?);
    fixtures.extend(message_normalization::generate()?);
    fixtures.extend(crm_contacts::generate()?);
    fixtures.extend(db_schema::generate()?);
    fixtures.extend(crm_ops::generate()?);
    fixtures.extend(conv_links::generate()?);
    fixtures.extend(conv_inbox::generate()?);
    fixtures.extend(timeline::generate()?);

    let mut seen = BTreeSet::new();
    for case in &fixtures {
        if !seen.insert(case.id.clone()) {
            return Err(FixtureError::DuplicateId(case.id.clone()));
        }
    }
    Ok(fixtures)
}

/// Builds the manifest corresponding to a list of generated fixtures.
pub fn build_manifest(fixtures: &[FixtureCase]) -> FixtureManifest {
    let mut suite_counts = BTreeMap::new();
    let mut entries = Vec::with_capacity(fixtures.len());
    for case in fixtures {
        *suite_counts.entry(case.suite.clone()).or_insert(0) += 1;
        entries.push(ManifestEntry {
            id: case.id.clone(),
            suite: case.suite.clone(),
            file: format!("{}.json", case.id),
            target_functions: case.target_functions.clone(),
        });
    }
    FixtureManifest {
        schema_version: FIXTURE_SCHEMA_VERSION,
        source_crate: "crates/rustsale-core".to_string(),
        total_fixtures: fixtures.len(),
        suite_counts,
        fixtures: entries,
    }
}

/// Default output directory: `rul-core/tests/fixtures` relative to this crate.
pub fn default_fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("fixtures")
}

fn serialize_pretty<T: Serialize>(value: &T) -> Result<String, FixtureError> {
    let mut text = serde_json::to_string_pretty(value)?;
    text.push('\n');
    Ok(text)
}

/// Regenerates all fixture JSON files and `manifest.json` in `output_dir`.
///
/// Removes stale `.json` files in `output_dir` so deleted or renamed cases do
/// not linger.
pub fn write_fixtures(output_dir: &Path) -> Result<FixtureManifest, FixtureError> {
    fs::create_dir_all(output_dir).map_err(|source| FixtureError::Io {
        path: output_dir.to_path_buf(),
        source,
    })?;

    let fixtures = generate_all_fixtures()?;
    let manifest = build_manifest(&fixtures);

    let mut expected_files = BTreeSet::new();
    expected_files.insert("manifest.json".to_string());
    for case in &fixtures {
        let file_name = format!("{}.json", case.id);
        expected_files.insert(file_name.clone());
        let file_path = output_dir.join(&file_name);
        let content = serialize_pretty(case)?;
        fs::write(&file_path, content).map_err(|source| FixtureError::Io {
            path: file_path,
            source,
        })?;
    }

    let manifest_path = output_dir.join("manifest.json");
    let manifest_content = serialize_pretty(&manifest)?;
    fs::write(&manifest_path, manifest_content).map_err(|source| FixtureError::Io {
        path: manifest_path,
        source,
    })?;

    // Remove stale .json files not in expected_files
    let read_dir = fs::read_dir(output_dir).map_err(|source| FixtureError::Io {
        path: output_dir.to_path_buf(),
        source,
    })?;
    for entry_res in read_dir {
        let entry = entry_res.map_err(|source| FixtureError::Io {
            path: output_dir.to_path_buf(),
            source,
        })?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("json") {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if !expected_files.contains(name) {
                    fs::remove_file(&path).map_err(|source| FixtureError::Io { path, source })?;
                }
            }
        }
    }

    Ok(manifest)
}

/// Verifies that every committed JSON fixture and `manifest.json` in
/// `fixtures_dir` matches live `crates/rustsale-core` output byte-for-byte,
/// and that no stale `.json` files remain.
pub fn verify_fixtures(fixtures_dir: &Path) -> Result<usize, FixtureError> {
    let fixtures = generate_all_fixtures()?;
    let manifest = build_manifest(&fixtures);

    let mut expected_files = BTreeSet::new();
    expected_files.insert("manifest.json".to_string());

    for case in &fixtures {
        let file_name = format!("{}.json", case.id);
        expected_files.insert(file_name.clone());
        let file_path = fixtures_dir.join(&file_name);
        let actual = fs::read_to_string(&file_path).map_err(|source| FixtureError::Io {
            path: file_path.clone(),
            source,
        })?;
        let expected = serialize_pretty(case)?;
        if actual != expected {
            return Err(FixtureError::Mismatch {
                file: file_name,
                detail: "committed fixture JSON differs from live rustsale-core output".to_string(),
            });
        }
    }

    let manifest_path = fixtures_dir.join("manifest.json");
    let actual_manifest =
        fs::read_to_string(&manifest_path).map_err(|source| FixtureError::Io {
            path: manifest_path,
            source,
        })?;
    let expected_manifest = serialize_pretty(&manifest)?;
    if actual_manifest != expected_manifest {
        return Err(FixtureError::Mismatch {
            file: "manifest.json".to_string(),
            detail: "committed manifest.json differs from live generated manifest".to_string(),
        });
    }

    let read_dir = fs::read_dir(fixtures_dir).map_err(|source| FixtureError::Io {
        path: fixtures_dir.to_path_buf(),
        source,
    })?;
    for entry_res in read_dir {
        let entry = entry_res.map_err(|source| FixtureError::Io {
            path: fixtures_dir.to_path_buf(),
            source,
        })?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("json") {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if !expected_files.contains(name) {
                    return Err(FixtureError::Mismatch {
                        file: name.to_string(),
                        detail: "unexpected stale fixture file present in fixtures directory"
                            .to_string(),
                    });
                }
            }
        }
    }

    Ok(fixtures.len())
}

/// Outcome of replaying one fixture on the Rul backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParityResult {
    pub id: String,
    /// `None` when the Rul answer equals the golden fixture; otherwise what differs.
    pub failure: Option<String>,
}

/// Compares one Rul-produced case with its committed golden fixture (`id`, `input`, `expected`).
fn compare_with_golden(
    dir: &Path,
    id_prefix: &str,
    result: Result<FixtureCase, FixtureError>,
) -> Result<ParityResult, FixtureError> {
    let golden = golden_with_prefix(dir, id_prefix)?;
    let failure = match result {
        Err(e) => Some(format!("Rul run failed: {e}")),
        Ok(got) if got.id != golden.id => Some(format!("id {} != {}", got.id, golden.id)),
        Ok(got) if got.input != golden.input => Some(format!(
            "input differs:\n got {}\nwant {}",
            serde_json::to_string_pretty(&got.input)?,
            serde_json::to_string_pretty(&golden.input)?
        )),
        Ok(got) if got.expected != golden.expected => Some(format!(
            "expected differs:\n got {}\nwant {}",
            serde_json::to_string_pretty(&got.expected)?,
            serde_json::to_string_pretty(&golden.expected)?
        )),
        Ok(_) => None,
    };
    Ok(ParityResult {
        id: golden.id,
        failure,
    })
}

/// Replays the `crm_contacts` scenarios and `db_schema_01/02` on the Rul `db` module and compares
/// each result with the committed golden fixture (see `rul_schema` for the schema normalisation).
pub fn verify_on_rul(fixtures_dir: &Path) -> Result<Vec<ParityResult>, FixtureError> {
    let rul = rul_backend::Rul::new()?;
    let mut out = Vec::new();
    for (num, result) in crm_contacts::run_with(&rul) {
        out.push(compare_with_golden(
            fixtures_dir,
            &format!("crm_contacts_{num}_"),
            result,
        )?);
    }
    for (num, result) in rul_schema::run_with(&rul) {
        out.push(compare_with_golden(
            fixtures_dir,
            &format!("db_schema_{num}_"),
            result,
        )?);
    }
    Ok(out)
}

fn golden_with_prefix(dir: &Path, prefix: &str) -> Result<FixtureCase, FixtureError> {
    let file = golden_path(dir, prefix)?;
    let text =
        fs::read_to_string(&file).map_err(|source| FixtureError::Io { path: file, source })?;
    Ok(serde_json::from_str(&text)?)
}

fn golden_path(dir: &Path, prefix: &str) -> Result<PathBuf, FixtureError> {
    let read = fs::read_dir(dir).map_err(|source| FixtureError::Io {
        path: dir.to_path_buf(),
        source,
    })?;
    for entry in read {
        let path = entry
            .map_err(|source| FixtureError::Io {
                path: dir.to_path_buf(),
                source,
            })?
            .path();
        let hit = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(prefix) && n.ends_with(".json"));
        if hit {
            return Ok(path);
        }
    }
    Err(FixtureError::Core(format!(
        "no golden fixture with prefix {prefix}"
    )))
}
