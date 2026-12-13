//! `importLeads.inspectFile`, `importLeads.execute`, and `importLeads.discardFile` (RS-V4 #182 D4).
//!
//! PII & filesystem containment invariants:
//! - Staged files must live directly inside `<data_dir>/import-spool` (mode `0700` on Unix; staged
//!   files hardened to `0600` on Unix).
//! - Paths must be absolute, contain no NUL or `..`, have canonical parent equal to
//!   `<data_dir>/import-spool`, and point to a non-symlink regular file (verified with
//!   `symlink_metadata` and Unix `O_NOFOLLOW | O_NONBLOCK`, rejecting symlinks/FIFOs/dirs/devices).
//! - Allowed extensions: `.xlsx`, `.xls`, `.csv`; maximum size: 32 MiB.
//! - `importLeads.execute` unlinks the staged file via an RAII guard on both success and error.
//! - `importLeads.inspectFile` unlinks any corrupt/invalid regular file inside `import-spool/`.
//! - Engine boot sweeps all orphan entries from `<data_dir>/import-spool/*`.

use super::{open_engine_db, parse_args, to_single_line_json};
use crate::dispatch::{Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::lead_importer::types::LeadImportOptions;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub(crate) const OP_IMPORT_INSPECT_FILE: &str = "importLeads.inspectFile";
pub(crate) const OP_IMPORT_EXECUTE: &str = "importLeads.execute";
pub(crate) const OP_IMPORT_DISCARD_FILE: &str = "importLeads.discardFile";

/// Kebab-case progress event emitted during `importLeads.execute` (matches v3 `LeadImportDialog.tsx`).
pub(crate) const EVENT_LEAD_IMPORT_PROGRESS: &str = "lead-import-progress";

/// Subdirectory under `data_dir` where TSX stages import files before calling the engine.
pub(crate) const IMPORT_SPOOL_DIR: &str = "import-spool";

/// Safe upper bound for staged `.xlsx`/`.xls`/`.csv` import files (32 MiB).
pub(crate) const MAX_IMPORT_FILE_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct InspectFileArgs {
    #[serde(alias = "filePath")]
    file_path: String,
    #[serde(default, alias = "sheetName")]
    sheet_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DiscardFileArgs {
    #[serde(alias = "filePath")]
    file_path: String,
}

#[derive(Debug, Serialize)]
struct DiscardFileReply {
    discarded: bool,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ExecuteImportArgs {
    Wrapped { options: LeadImportOptions },
    Flat(Box<LeadImportOptions>),
}

/// RAII guard that unlinks a validated staged file in `<data_dir>/import-spool` on drop.
struct SpoolFileGuard(PathBuf);

impl Drop for SpoolFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) fn register(registry: &mut Registry) -> Result<(), RegisterError> {
    registry.register(
        OP_IMPORT_INSPECT_FILE,
        Group::Read,
        Lane::Slow,
        handle_inspect_file,
    )?;
    registry.register(OP_IMPORT_EXECUTE, Group::Effect, Lane::Slow, handle_execute)?;
    registry.register(
        OP_IMPORT_DISCARD_FILE,
        Group::Effect,
        Lane::Fast,
        handle_discard_file,
    )?;
    Ok(())
}

/// Creates `<data_dir>/import-spool` (mode `0700` on Unix) if absent and deletes any orphan files
/// left behind from previous runs so customer PII never accumulates on disk.
pub(crate) fn prepare_and_sweep_spool(data_dir: &Path) {
    let spool_dir = data_dir.join(IMPORT_SPOOL_DIR);
    match fs::symlink_metadata(&spool_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                eprintln!(
                    "rustsale-engine: refusing to sweep non-directory/symlink import-spool at {}",
                    spool_dir.display()
                );
                return;
            }
            enforce_dir_mode_0700(&spool_dir);
            if let Ok(entries) = fs::read_dir(&spool_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if let Ok(entry_meta) = fs::symlink_metadata(&path) {
                        if entry_meta.file_type().is_dir() {
                            let _ = fs::remove_dir_all(&path);
                        } else {
                            let _ = fs::remove_file(&path);
                        }
                    }
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if create_spool_dir(&spool_dir).is_err() {
                eprintln!(
                    "rustsale-engine: could not create import-spool at {}",
                    spool_dir.display()
                );
            }
        }
        Err(e) => {
            eprintln!(
                "rustsale-engine: could not inspect import-spool at {}: {e}",
                spool_dir.display()
            );
        }
    }
}

fn create_spool_dir(spool_dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(spool_dir)?;
        enforce_dir_mode_0700(spool_dir);
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(spool_dir)
    }
}

fn enforce_dir_mode_0700(dir: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

fn ensure_canonical_spool(data_dir: &Path) -> Result<PathBuf, OpError> {
    let spool_dir = data_dir.join(IMPORT_SPOOL_DIR);
    match fs::symlink_metadata(&spool_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(OpError::Coded {
                    code: ERR_INVALID_REQUEST,
                    message: String::from("import-spool is not a regular directory"),
                });
            }
            enforce_dir_mode_0700(&spool_dir);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            create_spool_dir(&spool_dir).map_err(|err| {
                OpError::Domain(format!("failed to create import-spool directory: {err}"))
            })?;
        }
        Err(e) => {
            return Err(OpError::Domain(format!(
                "failed to inspect import-spool directory: {e}"
            )));
        }
    }
    fs::canonicalize(&spool_dir)
        .map_err(|e| OpError::Domain(format!("failed to resolve import-spool directory: {e}")))
}

/// Resolves a candidate path directly inside `<data_dir>/import-spool`, enforcing absolute path,
/// no NUL bytes, no `..`, and canonical parent strictly equal to `<data_dir>/import-spool`.
fn resolve_spool_candidate(data_dir: &Path, raw_path: &str) -> Result<PathBuf, OpError> {
    let invalid = |msg: &str| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from(msg),
    };
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err(invalid(
            "import file path must be a non-empty path without NUL bytes",
        ));
    }
    let path = Path::new(raw_path);
    if !path.is_absolute() {
        return Err(invalid("import file path must be absolute"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid("import file path must not contain '..'"));
    }

    let canonical_spool = ensure_canonical_spool(data_dir)?;
    let parent = path
        .parent()
        .ok_or_else(|| invalid("import file path must reside in import-spool"))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| invalid("import file path must name a file"))?;

    let parent_meta = fs::symlink_metadata(parent).map_err(|_| {
        invalid("import file must be staged directly inside <data_dir>/import-spool")
    })?;
    if parent_meta.file_type().is_symlink() || !parent_meta.file_type().is_dir() {
        return Err(invalid("import file parent must not be a symlink"));
    }
    let canonical_parent = fs::canonicalize(parent).map_err(|_| {
        invalid("import file must be staged directly inside <data_dir>/import-spool")
    })?;
    if canonical_parent != canonical_spool {
        return Err(invalid(
            "import file must be staged directly inside <data_dir>/import-spool",
        ));
    }

    Ok(canonical_spool.join(file_name))
}

/// Validates a staged regular file in `<data_dir>/import-spool` (non-symlink, non-FIFO, `0600` on
/// Unix, `<= 32 MiB`, `.xlsx`/`.xls`/`.csv`). If a regular file inside `import-spool` violates the
/// size or extension limit and `unlink_if_invalid_regular` is true, it is unlinked immediately.
fn validate_staged_import_file(
    data_dir: &Path,
    raw_path: &str,
    unlink_if_invalid_regular: bool,
) -> Result<PathBuf, OpError> {
    let target = resolve_spool_candidate(data_dir, raw_path)?;

    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(OpError::Domain(format!(
                "Tệp không tồn tại: {}",
                Path::new(raw_path).display()
            )));
        }
        Err(e) => {
            return Err(OpError::Domain(format!("Không thể kiểm tra tệp nhập: {e}")));
        }
    };

    if meta.file_type().is_symlink() {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("import file must not be a symlink"),
        });
    }
    if !meta.file_type().is_file() {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("import file must be a regular file"),
        });
    }

    // Atomically verify non-symlink & non-FIFO on open and enforce 0600 permissions on Unix.
    let file_len = open_and_harden_regular_file(&target)?;

    if file_len > MAX_IMPORT_FILE_BYTES {
        if unlink_if_invalid_regular {
            let _ = fs::remove_file(&target);
        }
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: format!("import file exceeds maximum size of {MAX_IMPORT_FILE_BYTES} bytes"),
        });
    }

    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "xlsx" | "xls" | "csv") {
        if unlink_if_invalid_regular {
            let _ = fs::remove_file(&target);
        }
        return Err(OpError::Domain(format!(
            "Định dạng tệp không được hỗ trợ: .{ext} (Chỉ hỗ trợ .xlsx, .xls, .csv)"
        )));
    }

    Ok(target)
}

fn open_and_harden_regular_file(target: &Path) -> Result<u64, OpError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(target)
            .map_err(|e| OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: format!("cannot open staged import file safely: {e}"),
            })?;
        let meta = file
            .metadata()
            .map_err(|e| OpError::Domain(format!("Không thể đọc thông tin tệp nhập: {e}")))?;
        if !meta.file_type().is_file() {
            return Err(OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: String::from("import file must be a regular file"),
            });
        }
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        Ok(meta.len())
    }
    #[cfg(not(unix))]
    {
        let file = fs::OpenOptions::new()
            .read(true)
            .open(target)
            .map_err(|e| OpError::Domain(format!("Không thể mở tệp nhập: {e}")))?;
        let meta = file
            .metadata()
            .map_err(|e| OpError::Domain(format!("Không thể đọc thông tin tệp nhập: {e}")))?;
        if !meta.file_type().is_file() {
            return Err(OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: String::from("import file must be a regular file"),
            });
        }
        Ok(meta.len())
    }
}

fn handle_inspect_file(ctx: &OpCtx, args_raw: &str) -> OpResult {
    let args: InspectFileArgs = parse_args(args_raw)?;
    let safe_path = validate_staged_import_file(&ctx.data_dir, &args.file_path, true)?;
    match rustsale_core::lead_importer::inspector::inspect_lead_file(
        &safe_path,
        args.sheet_name.as_deref(),
    ) {
        Ok(inspection) => to_single_line_json(&inspection),
        Err(msg) => {
            // Corrupt or unreadable file inside import-spool: unlink PII immediately.
            let _ = fs::remove_file(&safe_path);
            Err(OpError::Domain(msg))
        }
    }
}

fn handle_execute(ctx: &OpCtx, args_raw: &str) -> OpResult {
    let parsed: ExecuteImportArgs = parse_args(args_raw)?;
    let mut options = match parsed {
        ExecuteImportArgs::Wrapped { options } => options,
        ExecuteImportArgs::Flat(options) => *options,
    };

    if options
        .default_category_id
        .is_some_and(|cat_id| cat_id <= 0)
    {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("default_category_id must be a positive integer"),
        });
    }

    let safe_path = validate_staged_import_file(&ctx.data_dir, &options.file_path, true)?;
    // Unlink staged PII file on every exit path (parse error, DB error, or success).
    let _cleanup_guard = SpoolFileGuard(safe_path.clone());

    options.file_path = safe_path
        .to_str()
        .ok_or_else(|| OpError::Domain(String::from("staged import path is not valid UTF-8")))?
        .to_string();

    let rows = rustsale_core::lead_importer::importer::parse_import_rows(&options)
        .map_err(OpError::Domain)?;
    let mut conn = open_engine_db(&ctx.data_dir)?;
    let events = ctx.events.clone();
    let summary = rustsale_core::lead_importer::importer::execute_lead_import_rows(
        &mut conn,
        &options,
        rows,
        |progress| {
            if let Ok(json) = serde_json::to_string(&progress) {
                let _ = events.emit(EVENT_LEAD_IMPORT_PROGRESS, &json);
            }
        },
    )
    .map_err(OpError::Domain)?;

    to_single_line_json(&summary)
}

fn handle_discard_file(ctx: &OpCtx, args_raw: &str) -> OpResult {
    let args: DiscardFileArgs = parse_args(args_raw)?;
    let target = resolve_spool_candidate(&ctx.data_dir, &args.file_path)?;
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(OpError::Coded {
                    code: ERR_INVALID_REQUEST,
                    message: String::from("discard target must be a regular file in import-spool"),
                });
            }
            fs::remove_file(&target)
                .map_err(|e| OpError::Domain(format!("failed to remove staged file: {e}")))?;
            to_single_line_json(&DiscardFileReply { discarded: true })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            to_single_line_json(&DiscardFileReply { discarded: false })
        }
        Err(e) => Err(OpError::Domain(format!(
            "failed to inspect staged file: {e}"
        ))),
    }
}
