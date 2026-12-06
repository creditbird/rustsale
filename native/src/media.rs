//! Native media helpers for conversation attachments: GTK4-safe OS file pickers,
//! system clipboard image reading, strict spool-contained image `data:` URLs,
//! detached file opening, and save-as copying.
//!
//! All file reads and subprocess outputs are strictly bounded, and all local
//! attachment reads/opens require the resolved canonical path to stay inside
//! RustSale's attachment spool/staging directory.

use crate::error::CoreApiError;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt as _;
use tokio::process::Command;

/// Maximum decoded image size encoded into a `data:` URL for NSH `<Image src>`
/// (15 MiB keeps QuickJS + GTK texture memory bounded).
pub(crate) const MAX_MEDIA_DATA_URL_BYTES: usize = 15 * 1024 * 1024;

/// Maximum clipboard image payload accepted before staging (10 MiB, matching
/// `rustsale_core::conversation::staging::MAX_CLIPBOARD_IMAGE_BYTES`).
pub(crate) const MAX_CLIPBOARD_IMAGE_BYTES: usize = 10 * 1024 * 1024;

/// Maximum decoded attachment payload written by `save_attachment_as` from an
/// inline `data:` URL (50 MiB, matching `MAX_ATTACHMENT_BYTES`).
pub(crate) const MAX_SAVE_DATA_URL_BYTES: usize = 50 * 1024 * 1024;

/// Maximum stdout size read from fallback CLI file dialogs (1 MiB of path lines).
const MAX_DIALOG_STDOUT_BYTES: usize = 1024 * 1024;

/// Maximum time to wait for a CLI clipboard helper (`wl-paste` / `xclip`) so a
/// stalled clipboard owner cannot hang a task.
const CLIPBOARD_CMD_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum time to wait for a fallback CLI file dialog (`zenity` / `kdialog`).
const DIALOG_CMD_TIMEOUT: Duration = Duration::from_secs(600);

/// Error prefix returned by `nsh-core` when the host has no desktop file dialog
/// service (for example, headless `nsh test`).
const NO_PLATFORM_DIALOG_MARKER: &str = "has no file dialogs";

/// Resolved attachment image payload returned by
/// `ConversationNetwork.attachmentMediaDataUrl`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AttachmentMediaDataUrl {
    pub(crate) data_url: String,
    pub(crate) local_path: Option<String>,
    pub(crate) mime_type: String,
    pub(crate) file_name: Option<String>,
    pub(crate) size_bytes: u64,
}

/// Resolved staged thumbnail payload returned by
/// `ConversationNetwork.readStagedImageDataUrl`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedImageDataUrl {
    pub(crate) data_url: String,
    pub(crate) mime_type: String,
}

/// Result returned by `ConversationNetwork.openAttachmentFile`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenAttachmentResult {
    pub(crate) opened: bool,
    pub(crate) local_path: String,
}

/// Result returned by `ConversationNetwork.saveAttachmentAs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveAttachmentResult {
    pub(crate) saved_path: Option<String>,
}

/// Source bytes or validated spool file prepared before opening the Save As dialog.
pub(crate) enum SaveSource {
    LocalFile(PathBuf),
    Bytes(Vec<u8>),
}

/// Whether `input` looks like a `stage-...` attachment identifier with no path
/// separators or dot segments.
pub(crate) fn is_staged_attachment_id(input: &str) -> bool {
    let trimmed = input.trim();
    trimmed.starts_with("stage-")
        && trimmed.len() > "stage-".len()
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Resolves `candidate` and verifies that its canonical path stays strictly
/// inside `allowed_root` and refers to a regular file.
///
/// Rejects empty paths, NUL bytes, relative paths, `..` segments, symlinks that
/// escape `allowed_root`, directories, and `allowed_root` itself.
pub(crate) fn resolve_contained_file(
    candidate: &Path,
    allowed_root: &Path,
) -> Result<PathBuf, CoreApiError> {
    let raw = candidate.to_string_lossy();
    if raw.trim().is_empty() {
        return Err(CoreApiError::invalid("file path must not be empty"));
    }
    if raw.contains('\0') {
        return Err(CoreApiError::invalid("file path contains a NUL byte"));
    }
    if !candidate.is_absolute() {
        return Err(CoreApiError::invalid("file path must be absolute"));
    }
    if candidate
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(CoreApiError::invalid("path traversal is not allowed"));
    }

    let canonical_root = std::fs::canonicalize(allowed_root)
        .map_err(|_| CoreApiError::invalid("attachment spool directory is not available"))?;
    let canonical_target = std::fs::canonicalize(candidate).map_err(|_| {
        CoreApiError::invalid("attachment file does not exist inside the spool directory")
    })?;

    if canonical_target == canonical_root || !canonical_target.starts_with(&canonical_root) {
        return Err(CoreApiError::invalid(
            "file path is outside RustSale's attachment spool directory",
        ));
    }

    let metadata = std::fs::metadata(&canonical_target)
        .map_err(|_| CoreApiError::invalid("cannot inspect attachment file metadata"))?;
    if !metadata.is_file() {
        return Err(CoreApiError::invalid(
            "attachment path must point to a regular file",
        ));
    }

    Ok(canonical_target)
}

/// Detects a supported raster image MIME type (`image/png`, `image/jpeg`,
/// `image/webp`, `image/gif`) directly from magic header bytes.
pub(crate) fn detect_supported_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.get(0..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// Normalizes a MIME string into one of the four supported image types.
pub(crate) fn normalize_supported_image_mime(mime: &str) -> Option<&'static str> {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

/// Reads a regular file with a strict upper byte cap (preventing OOM and TOCTOU
/// growth beyond `max_bytes`).
pub(crate) fn read_file_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CoreApiError> {
    let file = std::fs::File::open(path)
        .map_err(|error| CoreApiError::invalid(format!("cannot open attachment file: {error}")))?;
    let metadata = file.metadata().map_err(|error| {
        CoreApiError::invalid(format!("cannot inspect attachment file: {error}"))
    })?;
    if !metadata.is_file() {
        return Err(CoreApiError::invalid(
            "attachment path must point to a regular file",
        ));
    }
    let max_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    if metadata.len() > max_u64 {
        return Err(CoreApiError::invalid(format!(
            "attachment exceeds the {max_bytes} byte limit"
        )));
    }

    let initial_cap = usize::try_from(metadata.len()).unwrap_or(0).min(max_bytes);
    let mut bytes = Vec::with_capacity(initial_cap);
    let limit = max_u64.saturating_add(1);
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|error| CoreApiError::invalid(format!("cannot read attachment file: {error}")))?;

    if bytes.is_empty() {
        return Err(CoreApiError::invalid("attachment file is empty"));
    }
    if bytes.len() > max_bytes {
        return Err(CoreApiError::invalid(format!(
            "attachment exceeds the {max_bytes} byte limit"
        )));
    }
    Ok(bytes)
}

/// Reads an already-validated canonical spool image file and encodes it as
/// `(data_url, mime_type, size_bytes)`.
pub(crate) fn read_image_file_as_data_url(
    canonical_path: &Path,
    fallback_mime: Option<&str>,
    max_bytes: usize,
) -> Result<(String, String, u64), CoreApiError> {
    let bytes = read_file_bounded(canonical_path, max_bytes)?;
    let mime = detect_supported_image_mime(&bytes)
        .or_else(|| fallback_mime.and_then(normalize_supported_image_mime))
        .ok_or_else(|| {
            CoreApiError::invalid(
                "attachment is not a supported image (expected PNG, JPEG, WebP, or GIF)",
            )
        })?;
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let data_url = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
    Ok((data_url, mime.to_owned(), size_bytes))
}

/// Parses and validates a `data:image/<type>;base64,<payload>` URL, returning
/// `(mime_type, base64_payload, decoded_byte_len)`.
pub(crate) fn parse_image_data_url(
    data_url: &str,
    max_bytes: usize,
) -> Result<(String, String, u64), CoreApiError> {
    let trimmed = data_url.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .ok_or_else(|| CoreApiError::invalid("invalid image data URL"))?;
    let (header, payload) = rest
        .split_once(',')
        .ok_or_else(|| CoreApiError::invalid("malformed image data URL"))?;
    let header_lower = header.to_ascii_lowercase();
    let raw_mime = header_lower
        .strip_suffix(";base64")
        .ok_or_else(|| CoreApiError::invalid("image data URL must be base64 encoded"))?;
    let payload_clean: String = payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if payload_clean.is_empty() {
        return Err(CoreApiError::invalid("image data URL payload is empty"));
    }

    // Fast length check before base64 decoding to avoid unbounded allocation.
    let max_b64_len = (max_bytes / 3 + 2).saturating_mul(4);
    if payload_clean.len() > max_b64_len {
        return Err(CoreApiError::invalid(format!(
            "image exceeds the {max_bytes} byte limit"
        )));
    }

    let decoded = STANDARD
        .decode(&payload_clean)
        .map_err(|_| CoreApiError::invalid("image data URL contains invalid base64"))?;
    if decoded.is_empty() {
        return Err(CoreApiError::invalid("image data URL payload is empty"));
    }
    if decoded.len() > max_bytes {
        return Err(CoreApiError::invalid(format!(
            "image exceeds the {max_bytes} byte limit"
        )));
    }

    let mime = detect_supported_image_mime(&decoded)
        .or_else(|| normalize_supported_image_mime(raw_mime))
        .ok_or_else(|| {
            CoreApiError::invalid(
                "image data URL is not a supported image type (PNG, JPEG, WebP, GIF)",
            )
        })?;

    let size_bytes = u64::try_from(decoded.len()).unwrap_or(u64::MAX);
    Ok((mime.to_owned(), payload_clean, size_bytes))
}

/// Decodes raw bytes from any base64 `data:<mime>;base64,<payload>` URL with a
/// strict decoded-size cap (used when saving decrypted WhatsApp media).
pub(crate) fn decode_data_url_bytes(
    data_url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, CoreApiError> {
    let trimmed = data_url.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .ok_or_else(|| CoreApiError::invalid("invalid attachment data URL"))?;
    let (header, payload) = rest
        .split_once(',')
        .ok_or_else(|| CoreApiError::invalid("malformed attachment data URL"))?;
    if !header.to_ascii_lowercase().ends_with(";base64") {
        return Err(CoreApiError::invalid(
            "attachment data URL must be base64 encoded",
        ));
    }
    let payload_clean: String = payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if payload_clean.is_empty() {
        return Err(CoreApiError::invalid(
            "attachment data URL payload is empty",
        ));
    }

    let max_b64_len = (max_bytes / 3 + 2).saturating_mul(4);
    if payload_clean.len() > max_b64_len {
        return Err(CoreApiError::invalid(format!(
            "attachment exceeds the {max_bytes} byte limit"
        )));
    }

    let decoded = STANDARD
        .decode(&payload_clean)
        .map_err(|_| CoreApiError::invalid("attachment data URL contains invalid base64"))?;
    if decoded.is_empty() {
        return Err(CoreApiError::invalid(
            "attachment data URL payload is empty",
        ));
    }
    if decoded.len() > max_bytes {
        return Err(CoreApiError::invalid(format!(
            "attachment exceeds the {max_bytes} byte limit"
        )));
    }
    Ok(decoded)
}

/// Maps a MIME type to a conventional filename extension.
pub(crate) fn extension_for_mime(mime_type: &str) -> &'static str {
    let base = mime_type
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
        "video/mp4" => "mp4",
        "audio/mpeg" => "mp3",
        "audio/ogg" => "ogg",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "application/zip" => "zip",
        _ => "bin",
    }
}

/// Sanitizes an untrusted attachment filename into a safe single basename for
/// the Save As dialog, stripping any directory separators or control chars.
pub(crate) fn sanitize_suggested_filename(
    file_name: Option<&str>,
    attachment_id: i64,
    mime_type: &str,
) -> String {
    let fallback = format!(
        "attachment-{attachment_id}.{}",
        extension_for_mime(mime_type)
    );
    let Some(raw) = file_name else {
        return fallback;
    };
    let last_segment = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let cleaned: String = last_segment
        .chars()
        .filter(|c| !c.is_control() && *c != '\0')
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.');
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        fallback
    } else {
        cleaned.to_owned()
    }
}

/// Generates a timestamped filename for a pasted clipboard image.
pub(crate) fn clipboard_file_name(mime_type: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("clipboard-{millis}.{}", extension_for_mime(mime_type))
}

/// Parses newline-separated paths emitted by `zenity --multiple --separator=\n`
/// or `kdialog --multiple --separate-output`.
pub(crate) fn parse_multiline_dialog_paths(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Returns whether a platform file-dialog error comes from a headless/no-GUI
/// environment (where launching a CLI desktop dialog fallback would be wrong).
pub(crate) fn is_headless_dialog_error(message: &str) -> bool {
    message.contains(NO_PLATFORM_DIALOG_MARKER)
}

/// Runs a subprocess with bounded stdout reading and a hard timeout.
///
/// Returns:
/// - `Ok(Some((exit_code, stdout_bytes)))` when the command ran and exited in time
/// - `Ok(None)` when the executable does not exist (`ErrorKind::NotFound`)
/// - `Err(...)` on timeout, stdout overflow, or spawn/IO failure
async fn run_bounded_command(
    program: &str,
    args: &[&str],
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<Option<(Option<i32>, Vec<u8>)>, CoreApiError> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(CoreApiError::new(
                "unavailable",
                format!("failed to start {program}: {error}"),
            ));
        }
    };

    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill().await;
        return Err(CoreApiError::internal(format!(
            "{program} stdout pipe was unavailable"
        )));
    };

    let read_and_wait = async {
        let mut buf = Vec::new();
        let limit = u64::try_from(max_stdout_bytes)
            .unwrap_or(u64::MAX)
            .saturating_add(1);
        let read_result = stdout.take(limit).read_to_end(&mut buf).await;
        if buf.len() > max_stdout_bytes {
            let _ = child.kill().await;
            return Err(CoreApiError::invalid(format!(
                "{program} output exceeded the {max_stdout_bytes} byte limit"
            )));
        }
        read_result.map_err(|error| {
            CoreApiError::internal(format!("failed reading {program} output: {error}"))
        })?;
        let status = child.wait().await.map_err(|error| {
            CoreApiError::internal(format!("failed waiting for {program}: {error}"))
        })?;
        Ok((status.code(), buf))
    };

    match tokio::time::timeout(timeout, read_and_wait).await {
        Ok(Ok(result)) => Ok(Some(result)),
        Ok(Err(error)) => Err(error),
        Err(_) => {
            let _ = child.kill().await;
            Err(CoreApiError::new(
                "unavailable",
                format!("{program} timed out"),
            ))
        }
    }
}

/// Reads an image from the Linux system clipboard using `wl-paste` (Wayland) or
/// `xclip` (X11), off the UI thread, returning `(mime_type, base64_data)` or
/// `None` when the clipboard has no image.
pub(crate) async fn read_clipboard_image_cli() -> Option<(String, String)> {
    let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    let has_x11 = std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty());

    let mimes = ["image/png", "image/jpeg", "image/webp"];

    if has_wayland {
        for mime in mimes {
            if let Ok(Some((Some(0), bytes))) = run_bounded_command(
                "wl-paste",
                &["--no-newline", "--type", mime],
                MAX_CLIPBOARD_IMAGE_BYTES,
                CLIPBOARD_CMD_TIMEOUT,
            )
            .await
                && let Some(detected) = detect_supported_image_mime(&bytes)
            {
                return Some((detected.to_owned(), STANDARD.encode(&bytes)));
            }
        }
    }

    if has_x11 {
        for mime in mimes {
            if let Ok(Some((Some(0), bytes))) = run_bounded_command(
                "xclip",
                &["-selection", "clipboard", "-t", mime, "-o"],
                MAX_CLIPBOARD_IMAGE_BYTES,
                CLIPBOARD_CMD_TIMEOUT,
            )
            .await
                && let Some(detected) = detect_supported_image_mime(&bytes)
            {
                return Some((detected.to_owned(), STANDARD.encode(&bytes)));
            }
        }
    }

    None
}

/// Non-blocking Linux CLI fallback (`zenity` then `kdialog`) for picking
/// multiple attachment files if GTK4/xdg-portal file dialogs fail.
pub(crate) async fn pick_attachment_paths_fallback() -> Result<Vec<String>, CoreApiError> {
    let has_display = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
    if !has_display {
        return Err(CoreApiError::new(
            "unavailable",
            "no desktop display is available for the file picker",
        ));
    }

    if let Some((code, stdout)) = run_bounded_command(
        "zenity",
        &[
            "--file-selection",
            "--multiple",
            "--separator=\n",
            "--title=Chọn tệp đính kèm",
        ],
        MAX_DIALOG_STDOUT_BYTES,
        DIALOG_CMD_TIMEOUT,
    )
    .await?
    {
        return match code {
            Some(0) => Ok(parse_multiline_dialog_paths(&String::from_utf8_lossy(
                &stdout,
            ))),
            Some(1) => Ok(Vec::new()),
            _ => Err(CoreApiError::new(
                "unavailable",
                "file picker exited unexpectedly",
            )),
        };
    }

    if let Some((code, stdout)) = run_bounded_command(
        "kdialog",
        &[
            "--getopenfilename",
            ".",
            "--multiple",
            "--separate-output",
            "--title",
            "Chọn tệp đính kèm",
        ],
        MAX_DIALOG_STDOUT_BYTES,
        DIALOG_CMD_TIMEOUT,
    )
    .await?
    {
        return match code {
            Some(0) => Ok(parse_multiline_dialog_paths(&String::from_utf8_lossy(
                &stdout,
            ))),
            Some(1) => Ok(Vec::new()),
            _ => Err(CoreApiError::new(
                "unavailable",
                "file picker exited unexpectedly",
            )),
        };
    }

    Err(CoreApiError::new(
        "unavailable",
        "no native file picker is available on this system",
    ))
}

/// Non-blocking Linux CLI fallback (`zenity --save --confirm-overwrite` then
/// `kdialog --getsavefilename`) when GTK4/xdg-portal save dialog fails.
pub(crate) async fn save_path_fallback(
    suggested_name: &str,
) -> Result<Option<PathBuf>, CoreApiError> {
    let has_display = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());
    if !has_display {
        return Err(CoreApiError::new(
            "unavailable",
            "no desktop display is available for the save dialog",
        ));
    }

    let filename_arg = format!("--filename={suggested_name}");
    if let Some((code, stdout)) = run_bounded_command(
        "zenity",
        &[
            "--file-selection",
            "--save",
            "--confirm-overwrite",
            &filename_arg,
            "--title=Lưu tệp đính kèm",
        ],
        MAX_DIALOG_STDOUT_BYTES,
        DIALOG_CMD_TIMEOUT,
    )
    .await?
    {
        return match code {
            Some(0) => Ok(
                parse_multiline_dialog_paths(&String::from_utf8_lossy(&stdout))
                    .into_iter()
                    .next()
                    .map(PathBuf::from),
            ),
            Some(1) => Ok(None),
            _ => Err(CoreApiError::new(
                "unavailable",
                "save dialog exited unexpectedly",
            )),
        };
    }

    if let Some((code, stdout)) = run_bounded_command(
        "kdialog",
        &[
            "--getsavefilename",
            suggested_name,
            "--title",
            "Lưu tệp đính kèm",
        ],
        MAX_DIALOG_STDOUT_BYTES,
        DIALOG_CMD_TIMEOUT,
    )
    .await?
    {
        return match code {
            Some(0) => Ok(
                parse_multiline_dialog_paths(&String::from_utf8_lossy(&stdout))
                    .into_iter()
                    .next()
                    .map(PathBuf::from),
            ),
            Some(1) => Ok(None),
            _ => Err(CoreApiError::new(
                "unavailable",
                "save dialog exited unexpectedly",
            )),
        };
    }

    Err(CoreApiError::new(
        "unavailable",
        "no native save dialog is available on this system",
    ))
}

/// Spawns the OS default file handler (`xdg-open` on Linux) detached with null
/// stdio and reaps the launcher asynchronously so no zombie process remains.
pub(crate) fn spawn_open_file_detached(canonical_path: &Path) -> Result<(), CoreApiError> {
    let mut command = if cfg!(target_os = "macos") {
        let mut cmd = Command::new("open");
        cmd.arg(canonical_path);
        cmd
    } else if cfg!(target_os = "windows") {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", ""]).arg(canonical_path);
        cmd
    } else {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(canonical_path);
        cmd
    };

    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(false)
        .spawn()
        .map_err(|error| {
            CoreApiError::new(
                "unavailable",
                format!("cannot open attachment with system viewer: {error}"),
            )
        })?;

    // Reap the launcher subprocess in the background so it never becomes a zombie.
    drop(tokio::spawn(async move {
        let _ = child.wait().await;
    }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL_PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R',
    ];
    const MINIMAL_JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
    const MINIMAL_GIF: &[u8] = b"GIF89a\x01\x00\x01\x00\x80\x00\x00";
    const MINIMAL_WEBP: &[u8] = b"RIFF\x10\x00\x00\x00WEBPVP8 ";

    fn temp_dir() -> Result<tempfile::TempDir, CoreApiError> {
        tempfile::tempdir().map_err(|e| CoreApiError::internal(e.to_string()))
    }

    #[test]
    fn contained_file_accepts_regular_file_inside_spool() -> Result<(), CoreApiError> {
        let root = temp_dir()?;
        let spool = root.path().join("attachments-spool");
        let nested = spool.join("sub");
        std::fs::create_dir_all(&nested).map_err(|e| CoreApiError::internal(e.to_string()))?;
        let img = nested.join("stage-1.dat");
        std::fs::write(&img, MINIMAL_PNG).map_err(|e| CoreApiError::internal(e.to_string()))?;

        let resolved = resolve_contained_file(&img, &spool)?;
        assert_eq!(
            resolved,
            std::fs::canonicalize(&img).map_err(|e| CoreApiError::internal(e.to_string()))?
        );
        Ok(())
    }

    #[test]
    fn contained_file_rejects_path_traversal_and_outside_paths() -> Result<(), CoreApiError> {
        let root = temp_dir()?;
        let spool = root.path().join("attachments-spool");
        let sibling = root.path().join("attachments-spool-evil");
        std::fs::create_dir_all(&spool).map_err(|e| CoreApiError::internal(e.to_string()))?;
        std::fs::create_dir_all(&sibling).map_err(|e| CoreApiError::internal(e.to_string()))?;

        let secret = root.path().join("secret.txt");
        std::fs::write(&secret, b"secret").map_err(|e| CoreApiError::internal(e.to_string()))?;
        let sibling_file = sibling.join("sneaky.png");
        std::fs::write(&sibling_file, MINIMAL_PNG)
            .map_err(|e| CoreApiError::internal(e.to_string()))?;

        // 1. Direct outside file
        assert_eq!(
            resolve_contained_file(&secret, &spool)
                .err()
                .map(|e| e.code),
            Some("invalid_request".to_owned())
        );

        // 2. Sibling prefix collision (/tmp/.../attachments-spool-evil vs /tmp/.../attachments-spool)
        assert_eq!(
            resolve_contained_file(&sibling_file, &spool)
                .err()
                .map(|e| e.code),
            Some("invalid_request".to_owned())
        );

        // 3. Explicit .. traversal out of spool
        let traversal = spool.join("..").join("secret.txt");
        assert_eq!(
            resolve_contained_file(&traversal, &spool)
                .err()
                .map(|e| e.code),
            Some("invalid_request".to_owned())
        );

        // 4. Relative path traversal
        assert_eq!(
            resolve_contained_file(Path::new("../secret.txt"), &spool)
                .err()
                .map(|e| e.code),
            Some("invalid_request".to_owned())
        );

        // 5. Empty path, NUL byte, and spool directory itself
        assert!(resolve_contained_file(Path::new(""), &spool).is_err());
        assert!(resolve_contained_file(Path::new("/tmp/a\0b.png"), &spool).is_err());
        assert!(resolve_contained_file(&spool, &spool).is_err());

        // 6. Symlink inside spool pointing outside spool
        #[cfg(unix)]
        {
            let link = spool.join("escape-link.png");
            std::os::unix::fs::symlink(&secret, &link)
                .map_err(|e| CoreApiError::internal(e.to_string()))?;
            assert_eq!(
                resolve_contained_file(&link, &spool).err().map(|e| e.code),
                Some("invalid_request".to_owned())
            );
        }

        Ok(())
    }

    #[test]
    fn detect_mime_sniffs_supported_formats_and_rejects_other_bytes() {
        assert_eq!(detect_supported_image_mime(MINIMAL_PNG), Some("image/png"));
        assert_eq!(
            detect_supported_image_mime(MINIMAL_JPEG),
            Some("image/jpeg")
        );
        assert_eq!(detect_supported_image_mime(MINIMAL_GIF), Some("image/gif"));
        assert_eq!(
            detect_supported_image_mime(MINIMAL_WEBP),
            Some("image/webp")
        );
        assert_eq!(detect_supported_image_mime(b"%PDF-1.7"), None);
        assert_eq!(detect_supported_image_mime(b"\x7fELF\x02\x01"), None);
        assert_eq!(detect_supported_image_mime(b"<svg></svg>"), None);
    }

    #[test]
    fn read_image_file_as_data_url_enforces_size_limit_and_mime() -> Result<(), CoreApiError> {
        let root = temp_dir()?;
        let png_path = root.path().join("ok.dat");
        std::fs::write(&png_path, MINIMAL_PNG)
            .map_err(|e| CoreApiError::internal(e.to_string()))?;

        let (data_url, mime, size) =
            read_image_file_as_data_url(&png_path, None, MAX_MEDIA_DATA_URL_BYTES)?;
        assert_eq!(mime, "image/png");
        assert_eq!(size, MINIMAL_PNG.len() as u64);
        assert!(data_url.starts_with("data:image/png;base64,"));

        // Reject file larger than cap
        let err = read_image_file_as_data_url(&png_path, None, MINIMAL_PNG.len() - 1).err();
        assert_eq!(
            err.as_ref().map(|e| e.code.as_str()),
            Some("invalid_request")
        );

        // Reject non-image file
        let txt_path = root.path().join("notes.txt");
        std::fs::write(&txt_path, b"plain text")
            .map_err(|e| CoreApiError::internal(e.to_string()))?;
        assert!(read_image_file_as_data_url(&txt_path, None, MAX_MEDIA_DATA_URL_BYTES).is_err());

        // Reject empty file
        let empty_path = root.path().join("empty.png");
        std::fs::write(&empty_path, b"").map_err(|e| CoreApiError::internal(e.to_string()))?;
        assert!(read_image_file_as_data_url(&empty_path, Some("image/png"), 1024).is_err());
        Ok(())
    }

    #[test]
    fn parse_image_data_url_validates_payload_and_caps_size() -> Result<(), CoreApiError> {
        let b64 = STANDARD.encode(MINIMAL_WEBP);
        let url = format!("data:image/webp;base64,{b64}");
        let (mime, payload, size) = parse_image_data_url(&url, 1024)?;
        assert_eq!(mime, "image/webp");
        assert_eq!(payload, b64);
        assert_eq!(size, MINIMAL_WEBP.len() as u64);

        // Reject unsupported MIME (e.g. HTML/SVG)
        let html_url = format!("data:text/html;base64,{}", STANDARD.encode(b"<script>"));
        assert!(parse_image_data_url(&html_url, 1024).is_err());

        // Reject oversized image
        assert!(parse_image_data_url(&url, MINIMAL_WEBP.len() - 1).is_err());

        // Reject invalid base64
        assert!(parse_image_data_url("data:image/png;base64,!!!not-b64!!!", 1024).is_err());
        Ok(())
    }

    #[test]
    fn decode_data_url_bytes_handles_non_image_attachments_and_caps_size()
    -> Result<(), CoreApiError> {
        let raw = b"%PDF-1.7 sample pdf content";
        let url = format!("data:application/pdf;base64,{}", STANDARD.encode(raw));
        let decoded = decode_data_url_bytes(&url, 1024)?;
        assert_eq!(decoded, raw);
        assert!(decode_data_url_bytes(&url, raw.len() - 1).is_err());
        Ok(())
    }

    #[test]
    fn sanitize_suggested_filename_strips_traversal_and_control_chars() {
        assert_eq!(
            sanitize_suggested_filename(Some("../../etc/passwd"), 7, "image/png"),
            "passwd"
        );
        assert_eq!(
            sanitize_suggested_filename(Some("C:\\Users\\a\\photo.jpg"), 7, "image/jpeg"),
            "photo.jpg"
        );
        assert_eq!(
            sanitize_suggested_filename(Some(".."), 42, "application/pdf"),
            "attachment-42.pdf"
        );
        assert_eq!(
            sanitize_suggested_filename(None, 9, "image/webp"),
            "attachment-9.webp"
        );
        assert_eq!(
            sanitize_suggested_filename(Some("bad\n\0name.png"), 9, "image/png"),
            "badname.png"
        );
    }

    #[test]
    fn staged_attachment_id_rejects_paths_and_traversal() {
        assert!(is_staged_attachment_id("stage-0123456789abcdef"));
        assert!(!is_staged_attachment_id("stage-"));
        assert!(!is_staged_attachment_id("../stage-123"));
        assert!(!is_staged_attachment_id("stage-123/../../etc/passwd"));
        assert!(!is_staged_attachment_id("/tmp/stage-123.dat"));
        assert!(!is_staged_attachment_id("stage-123.dat"));
    }

    #[test]
    fn parse_multiline_dialog_paths_splits_and_drops_empty_lines() {
        let parsed = parse_multiline_dialog_paths("/tmp/a.png\n\n /tmp/b c.pdf \n");
        assert_eq!(parsed, vec!["/tmp/a.png", "/tmp/b c.pdf"]);
        assert!(parse_multiline_dialog_paths("   \n\n").is_empty());
    }
}
