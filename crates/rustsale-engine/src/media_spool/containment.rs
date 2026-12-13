//! Filesystem containment and private spool helpers for `media_spool` (RS-V4 #184).
//!
//! Security invariants:
//! - Incoming attachment inputs from TSX must live directly inside `<data_dir>/attachment-spool`
//!   (mode `0700` on Unix; files hardened to `0600`).
//! - Paths must be absolute, contain no NUL bytes or `..`, have canonical parent strictly equal
//!   to `<data_dir>/attachment-spool`, and refer to a non-symlink regular file verified via
//!   `symlink_metadata` and Unix `O_NOFOLLOW | O_NONBLOCK`.
//! - Every staged input file is capped at `25 MiB` and unlinked via [`SpoolFilesGuard`] on both
//!   success and error.
//! - Outgoing spool paths (`downloadAttachment`, `stagedAttachmentInfo`) must canonicalize
//!   strictly inside `state.service.stager.root()` and refer to a non-symlink regular file.

use crate::dispatch::OpError;
use crate::outbox_ops::errors::code_number;
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use rustsale_core::conversation::error::ConversationErrorCode;
use rustsale_core::data_perms::create_private_dir;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Subdirectory under `data_dir` where TSX stages picked/clipboard attachment files
/// before calling `conversationNetwork.stageAttachmentPaths`.
pub const ATTACHMENT_SPOOL_DIR: &str = "attachment-spool";

/// Maximum accepted size per staged input file in `<data_dir>/attachment-spool` (25 MiB).
pub const MAX_STAGE_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;

/// Maximum accepted size when materializing an inline `data:` payload into the core spool (25 MiB).
const MAX_MATERIALIZE_DATA_URL_BYTES: usize = 25 * 1024 * 1024;

/// Maximum encoded base64 input length accepted before decoding a `data:` payload.
const MAX_DATA_URL_BASE64_BYTES: usize = (MAX_MATERIALIZE_DATA_URL_BYTES / 3 + 2) * 4 + 256;

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

/// RAII guard that unlinks all validated temporary input files in `<data_dir>/attachment-spool`
/// when dropped (on success, error, or panic).
#[derive(Default)]
pub(crate) struct SpoolFilesGuard {
    paths: Vec<PathBuf>,
}

impl SpoolFilesGuard {
    pub(crate) fn push(&mut self, path: PathBuf) {
        self.paths.push(path);
    }
}

impl Drop for SpoolFilesGuard {
    fn drop(&mut self) {
        for path in &self.paths {
            let _ = fs::remove_file(path);
        }
    }
}

/// Ensures `dir` is a real (non-symlink) directory with mode `0700` on Unix.
pub(crate) fn ensure_private_non_symlink_dir(dir: &Path, label: &str) -> Result<PathBuf, OpError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err(OpError::Coded {
                    code: ERR_INVALID_REQUEST,
                    message: format!("{label} is not a regular directory"),
                });
            }
            enforce_dir_mode_0700(dir);
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            create_private_dir(dir).map_err(|e| {
                eprintln!(
                    "rustsale-engine: failed to create {label} directory {}: {e}",
                    dir.display()
                );
                OpError::Coded {
                    code: ERR_INTERNAL,
                    message: format!("failed to create {label} directory"),
                }
            })?;
        }
        Err(err) => {
            eprintln!(
                "rustsale-engine: failed to inspect {label} directory {}: {err}",
                dir.display()
            );
            return Err(OpError::Coded {
                code: ERR_INTERNAL,
                message: format!("failed to inspect {label} directory"),
            });
        }
    }
    fs::canonicalize(dir).map_err(|e| {
        eprintln!(
            "rustsale-engine: failed to resolve {label} directory {}: {e}",
            dir.display()
        );
        OpError::Coded {
            code: ERR_INTERNAL,
            message: format!("failed to resolve {label} directory"),
        }
    })
}

/// Creates `<data_dir>/attachment-spool` (`0700` on Unix) if absent and removes all orphan
/// entries left behind from previous engine runs.
pub(crate) fn prepare_and_sweep_attachment_spool(data_dir: &Path) {
    let spool_dir = data_dir.join(ATTACHMENT_SPOOL_DIR);
    match fs::symlink_metadata(&spool_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                eprintln!(
                    "rustsale-engine: refusing to sweep non-directory/symlink {ATTACHMENT_SPOOL_DIR} at {}",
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
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Err(create_err) = create_private_dir(&spool_dir) {
                eprintln!(
                    "rustsale-engine: could not create {ATTACHMENT_SPOOL_DIR} at {}: {create_err}",
                    spool_dir.display()
                );
            }
        }
        Err(err) => {
            eprintln!(
                "rustsale-engine: could not inspect {ATTACHMENT_SPOOL_DIR} at {}: {err}",
                spool_dir.display()
            );
        }
    }
}

/// Validates a candidate input file staged by TSX directly inside `<data_dir>/attachment-spool`.
///
/// Checks:
/// - non-empty, no NUL bytes, absolute path, no `..` components;
/// - parent is a non-symlink directory whose canonical path equals canonical `<data_dir>/attachment-spool`;
/// - target exists and `symlink_metadata().file_type().is_file()` is true (no symlinks/dirs/FIFOs);
/// - opens with `O_NOFOLLOW | O_NONBLOCK` on Unix, verifies regular file, tightens mode to `0600`;
/// - file size is at most [`MAX_STAGE_ATTACHMENT_BYTES`] (25 MiB).
pub(crate) fn validate_staged_input_file(
    data_dir: &Path,
    raw_path: &str,
) -> Result<PathBuf, OpError> {
    let invalid = |msg: &str| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from(msg),
    };
    if raw_path.trim().is_empty() || raw_path.contains('\0') {
        return Err(invalid(
            "attachment path must be a non-empty path without NUL bytes",
        ));
    }
    let path = Path::new(raw_path);
    if !path.is_absolute() {
        return Err(invalid("attachment path must be absolute"));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid("attachment path must not contain '..'"));
    }

    let canonical_spool =
        ensure_private_non_symlink_dir(&data_dir.join(ATTACHMENT_SPOOL_DIR), ATTACHMENT_SPOOL_DIR)?;

    let parent = path
        .parent()
        .ok_or_else(|| invalid("attachment path must reside in attachment-spool"))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| invalid("attachment path must name a file"))?;

    let parent_meta = fs::symlink_metadata(parent).map_err(|_| {
        invalid("attachment file must be staged directly inside <data_dir>/attachment-spool")
    })?;
    if parent_meta.file_type().is_symlink() || !parent_meta.file_type().is_dir() {
        return Err(invalid("attachment file parent must not be a symlink"));
    }
    let canonical_parent = fs::canonicalize(parent).map_err(|_| {
        invalid("attachment file must be staged directly inside <data_dir>/attachment-spool")
    })?;
    if canonical_parent != canonical_spool {
        return Err(invalid(
            "attachment file must be staged directly inside <data_dir>/attachment-spool",
        ));
    }

    let target = canonical_spool.join(file_name);
    let meta = fs::symlink_metadata(&target)
        .map_err(|_| invalid("staged attachment file does not exist inside attachment-spool"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(invalid("staged attachment must be a regular file"));
    }

    let file_len = open_and_harden_regular_file(&target)?;
    if file_len > MAX_STAGE_ATTACHMENT_BYTES {
        let _ = fs::remove_file(&target);
        return Err(OpError::Coded {
            code: code_number(ConversationErrorCode::FileTooLarge),
            message: format!(
                "staged attachment exceeds the {MAX_STAGE_ATTACHMENT_BYTES} byte limit (25 MiB)"
            ),
        });
    }

    Ok(target)
}

/// Resolves `candidate` and verifies that it is a non-symlink regular file whose canonical path
/// stays strictly inside `allowed_root` (rejecting empty paths, NUL bytes, relative paths, `..`,
/// symlinks, FIFOs, directories, and `allowed_root` itself).
pub(crate) fn resolve_contained_file(
    candidate: &Path,
    allowed_root: &Path,
) -> Result<(PathBuf, u64), OpError> {
    let invalid = |msg: &str| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from(msg),
    };
    let raw = candidate.to_string_lossy();
    if raw.trim().is_empty() {
        return Err(invalid("file path must not be empty"));
    }
    if raw.contains('\0') {
        return Err(invalid("file path contains a NUL byte"));
    }
    if !candidate.is_absolute() {
        return Err(invalid("file path must be absolute"));
    }
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(invalid("path traversal is not allowed"));
    }

    let canonical_root = fs::canonicalize(allowed_root)
        .map_err(|_| invalid("attachment spool directory is not available"))?;

    let link_meta = fs::symlink_metadata(candidate)
        .map_err(|_| invalid("attachment file does not exist inside the spool directory"))?;
    if link_meta.file_type().is_symlink() || !link_meta.file_type().is_file() {
        return Err(invalid("attachment path must point to a regular file"));
    }

    let canonical_target = fs::canonicalize(candidate)
        .map_err(|_| invalid("attachment file does not exist inside the spool directory"))?;
    if canonical_target == canonical_root || !canonical_target.starts_with(&canonical_root) {
        return Err(invalid(
            "file path is outside RustSale's attachment spool directory",
        ));
    }

    let file_len = open_verify_regular_file(&canonical_target)?;
    Ok((canonical_target, file_len))
}

/// Whether `input` looks like a `stage-...` attachment identifier with no path separators.
pub(crate) fn is_staged_attachment_id(input: &str) -> bool {
    let trimmed = input.trim();
    trimmed.starts_with("stage-")
        && trimmed.len() > "stage-".len()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Detects an image or common file MIME type from a small header read + filename extension fallback.
pub(crate) fn detect_file_mime(path: &Path) -> String {
    let mut header = [0_u8; 64];
    let read_len = open_read_only_nofollow(path)
        .and_then(|mut file| file.read(&mut header))
        .unwrap_or(0);
    let prefix = header.get(..read_len).unwrap_or(&[]);

    if prefix.starts_with(b"\x89PNG\r\n\x1a\n") {
        return String::from("image/png");
    }
    if prefix.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return String::from("image/jpeg");
    }
    if prefix.starts_with(b"GIF87a") || prefix.starts_with(b"GIF89a") {
        return String::from("image/gif");
    }
    if prefix.get(0..4) == Some(b"RIFF") && prefix.get(8..12) == Some(b"WEBP") {
        return String::from("image/webp");
    }
    if prefix.starts_with(b"%PDF-") {
        return String::from("application/pdf");
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => String::from("image/png"),
        "jpg" | "jpeg" => String::from("image/jpeg"),
        "webp" => String::from("image/webp"),
        "gif" => String::from("image/gif"),
        "pdf" => String::from("application/pdf"),
        "mp4" => String::from("video/mp4"),
        "mp3" => String::from("audio/mpeg"),
        "txt" => String::from("text/plain"),
        "csv" => String::from("text/csv"),
        _ => String::from("application/octet-stream"),
    }
}

/// Materializes a `data:<mime>;base64,<payload>` thumbnail returned by `rustsale-core` into a
/// private `0600` file inside `spool_root` so that zero base64 bytes cross the NDJSON boundary.
pub(crate) fn materialize_data_url_to_spool(
    spool_root: &Path,
    attachment_id: i64,
    data_url: &str,
    fallback_mime: &str,
) -> Result<PathBuf, OpError> {
    let trimmed = data_url.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .or_else(|| {
            trimmed
                .get(..5)
                .filter(|p| p.eq_ignore_ascii_case("data:"))
                .and_then(|_| trimmed.get(5..))
        })
        .ok_or_else(|| OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("attachment payload is not a valid data URL"),
        })?;
    let (header, payload) = rest.split_once(',').ok_or_else(|| OpError::Coded {
        code: ERR_INTERNAL,
        message: String::from("attachment data URL is malformed"),
    })?;
    if !header
        .split(';')
        .any(|part| part.trim().eq_ignore_ascii_case("base64"))
    {
        return Err(OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("attachment data URL is not base64-encoded"),
        });
    }
    if payload.len() > MAX_DATA_URL_BASE64_BYTES {
        return Err(OpError::Coded {
            code: code_number(ConversationErrorCode::FileTooLarge),
            message: String::from("attachment payload exceeds the 25 MiB limit"),
        });
    }
    let compact: String = payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    let bytes = BASE64_STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("attachment data URL contains invalid base64"),
        })?;
    if bytes.is_empty() || bytes.len() > MAX_MATERIALIZE_DATA_URL_BYTES {
        return Err(OpError::Coded {
            code: code_number(ConversationErrorCode::FileTooLarge),
            message: String::from("attachment payload size is out of bounds"),
        });
    }

    let canonical_spool = ensure_private_non_symlink_dir(spool_root, "attachments-spool")?;
    let mime_header = header.split(';').next().unwrap_or("").trim();
    let effective_mime = if mime_header.is_empty() {
        fallback_mime
    } else {
        mime_header
    };
    let ext = extension_for_mime(effective_mime);
    let hash16 = sha256_prefix_hex(&bytes);
    let file_name = format!("dl-{attachment_id}-{hash16}.{ext}");
    let target = canonical_spool.join(&file_name);

    write_private_file_atomic(&canonical_spool, &target, ".dl-tmp-", &bytes)?;
    let (verified, _) = resolve_contained_file(&target, &canonical_spool)?;
    Ok(verified)
}

/// Computes the first 16 lowercase hex characters of SHA-256 over `bytes`.
pub(crate) fn sha256_prefix_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(16);
    for byte in digest.iter().take(8) {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Writes `bytes` atomically (`create_new`, `0600` on Unix, then `rename`) inside `dir`.
/// Refuses to overwrite a symlink at `target`.
pub(crate) fn write_private_file_atomic(
    dir: &Path,
    target: &Path,
    tmp_prefix: &str,
    bytes: &[u8],
) -> Result<(), OpError> {
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: String::from("refusing to write over a symlink or non-regular path"),
            });
        }
    }

    let pid = std::process::id();
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dir.join(format!("{tmp_prefix}{pid}-{seq}.tmp"));

    if let Err(err) = write_private_file_new(&tmp_path, bytes) {
        let _ = fs::remove_file(&tmp_path);
        eprintln!(
            "rustsale-engine: failed to write spool file {}: {err}",
            tmp_path.display()
        );
        return Err(OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("failed to write spool file"),
        });
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        eprintln!(
            "rustsale-engine: failed to finalize spool file {}: {err}",
            target.display()
        );
        return Err(OpError::Coded {
            code: ERR_INTERNAL,
            message: String::from("failed to finalize spool file"),
        });
    }

    Ok(())
}

fn extension_for_mime(mime: &str) -> &'static str {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "application/pdf" => "pdf",
        "video/mp4" => "mp4",
        "audio/mpeg" => "mp3",
        "text/plain" => "txt",
        "text/csv" => "csv",
        _ => "bin",
    }
}

pub(crate) fn enforce_dir_mode_0700(dir: &Path) {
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

fn open_read_only_nofollow(target: &Path) -> std::io::Result<fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(target)
    }
    #[cfg(not(unix))]
    {
        OpenOptions::new().read(true).open(target)
    }
}

fn open_verify_regular_file(target: &Path) -> Result<u64, OpError> {
    let file = open_read_only_nofollow(target).map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from("cannot open attachment file safely"),
    })?;
    let meta = file.metadata().map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from("cannot inspect attachment file metadata"),
    })?;
    if !meta.file_type().is_file() {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("attachment path must point to a regular file"),
        });
    }
    Ok(meta.len())
}

fn open_and_harden_regular_file(target: &Path) -> Result<u64, OpError> {
    let file = open_read_only_nofollow(target).map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from("cannot open staged attachment file safely"),
    })?;
    let meta = file.metadata().map_err(|_| OpError::Coded {
        code: ERR_INVALID_REQUEST,
        message: String::from("cannot inspect staged attachment metadata"),
    })?;
    if !meta.file_type().is_file() {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("staged attachment must be a regular file"),
        });
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Ok(meta.len())
}

#[cfg(unix)]
fn write_private_file_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn write_private_file_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(())
}
