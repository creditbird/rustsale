//! `send_image` (MCP tool + `POST /api/conversations/{id}/images`): queues local image files
//! through the same staging spool and outbox the app uses, so delivery is identical.
//!
//! Safety model:
//! - Only files inside configured directories (default excludes `task-workspaces` and uses a
//!   dedicated outbound image directory), no `..`, no symlinks at any component beneath the root.
//! - Atomic root-relative open via Linux `openat2` (`RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS |
//!   RESOLVE_NO_MAGICLINKS`, `O_NONBLOCK | O_CLOEXEC`) with an `openat` component-walk fallback
//!   on `ENOSYS` / non-Linux Unix, eliminating symlink TOCTOU races and FIFO open hangs.
//! - Regular-file (`fstat`) and 10 MiB size checks run on the opened descriptor before reading.
//! - Content-based jpg/png/webp detection plus bounded full decode (and JPEG EOI check) rejects
//!   spoofed, truncated, or decompression-bomb images.
//! - Customer-facing filenames are sanitized (`image-1.<ext>`, …) so local names are never leaked.
//! - Errors name only the offending index (`paths[i]`), never the filesystem path.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock};

use serde::Serialize;
use tokio::sync::Semaphore;

use super::error::{ApiError, ApiResult};
use super::intake::{ensure_conversation, TEXT_MAX_CHARS};
use crate::conversation::commands::ConversationState;
use crate::conversation::types::{
    ConversationMessage, ConversationSendPartContent, ConversationSendPartRequest,
    SendConversationBatchRequest,
};

pub const IMAGE_DIRS_ENV_VAR: &str = "RUSTSALE_LOCAL_API_IMAGE_DIRS";
/// Dedicated outbound directory for bot-prepared images (replaces the broad `task-workspaces` root).
pub const DEFAULT_OUTBOUND_IMAGE_DIR: &str = "/home/arch/.openmausbot/outbound-images";
pub const DEFAULT_IMAGE_DIRS: [&str; 2] = [
    "/home/arch/creditbird/Agency/kh",
    DEFAULT_OUTBOUND_IMAGE_DIR,
];
pub const MAX_IMAGES: usize = 20;
pub const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
/// The outbox accepts at most 10 parts per batch (`enqueue_outbound_batch`).
const PARTS_PER_BATCH: usize = 10;
/// Bounds image resolution and decoding so typical phone/camera photos (24-50 MP, e.g. 6000x4000)
/// pass validation while decompression bombs (e.g. 16000x16000 = 256 MP) are rejected from their
/// header before any pixel buffer is allocated.
const MAX_IMAGE_MEGAPIXELS: u64 = 50;
const MAX_IMAGE_PIXELS: u64 = MAX_IMAGE_MEGAPIXELS * 1_000_000;
const MAX_IMAGE_DIMENSION: u32 = 16_384;
/// Bounded decode allocation cap: 50 MP RGBA is ~191 MiB; 256 MiB leaves headroom for
/// JPEG/PNG/WebP decoder scratch buffers. `stage_one` decodes images sequentially one at a time
/// and drops the decoded bitmap immediately after validation.
const MAX_DECODE_ALLOC_BYTES: u64 = 256 * 1024 * 1024;
const MAX_DECODE_ALLOC_MIB: u64 = MAX_DECODE_ALLOC_BYTES / (1024 * 1024);
/// Process-wide cap on concurrent image decodes across all requests, so parallel `send_image`
/// calls cannot stack decode buffers (each up to `MAX_DECODE_ALLOC_BYTES`) beyond
/// `MAX_CONCURRENT_DECODES * MAX_DECODE_ALLOC_BYTES`.
const MAX_CONCURRENT_DECODES: usize = 2;
static DECODE_PERMITS: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_CONCURRENT_DECODES)));

/// Directories `send_image` may read from. Empty means every path is rejected.
#[derive(Debug, Clone, Default)]
pub struct ImageRoots(Vec<PathBuf>);

impl ImageRoots {
    /// Keeps absolute roots without `..`; anything else is dropped (fail closed).
    pub fn new(roots: impl IntoIterator<Item = PathBuf>) -> Self {
        Self(
            roots
                .into_iter()
                .filter(|root| {
                    root.is_absolute()
                        && !root.components().any(|c| matches!(c, Component::ParentDir))
                })
                .collect(),
        )
    }

    pub fn defaults() -> Self {
        Self::new(DEFAULT_IMAGE_DIRS.iter().map(PathBuf::from))
    }

    /// Parses an optional `RUSTSALE_LOCAL_API_IMAGE_DIRS` value; `None` falls back to defaults,
    /// while a set-but-empty value rejects every path (fail closed).
    pub fn from_os_str(raw: Option<&OsStr>) -> Self {
        match raw {
            None => Self::defaults(),
            Some(value) => {
                let roots =
                    Self::new(std::env::split_paths(value).filter(|p| !p.as_os_str().is_empty()));
                if roots.0.is_empty() {
                    tracing::warn!(
                        target: "local_api",
                        "{IMAGE_DIRS_ENV_VAR} has no valid absolute directory; send_image will reject every path"
                    );
                }
                roots
            }
        }
    }

    /// `RUSTSALE_LOCAL_API_IMAGE_DIRS` (path-separated list) overrides the defaults.
    pub fn from_env() -> Self {
        let raw = std::env::var_os(IMAGE_DIRS_ENV_VAR);
        Self::from_os_str(raw.as_deref())
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.0
    }
}

#[derive(Debug, Serialize)]
pub struct SendImageView {
    pub ok: bool,
    /// One queued outbound message per image (plus one for the caption, first).
    pub ids: Vec<i64>,
    pub status: &'static str,
}

/// Structured progress details returned under `details` when `send_image` fails mid-flight
/// during staging or multi-batch enqueue.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendImageErrorDetails {
    /// Phase where `send_image` stopped: `"staging"` or `"enqueue"`.
    pub stage: &'static str,
    /// Zero-based index in `paths` that failed during staging.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_path_index: Option<usize>,
    /// Zero-based batch index that failed during atomic multi-batch enqueue.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_batch_index: Option<usize>,
    pub total_images: usize,
    pub total_batches: usize,
    /// Batches left queued in the outbox (0 when rolled back atomically).
    pub queued_batches: usize,
    /// Outbound message IDs left queued in the outbox (empty when rolled back atomically).
    pub queued_ids: Vec<i64>,
    /// Previously staged attachments discarded during rollback.
    pub discarded_staged: usize,
}

/// Syntactically validated path split into an allowed root and its normal relative components.
#[derive(Debug, Clone)]
struct ValidatedPath {
    root: PathBuf,
    components: Vec<OsString>,
}

/// One image that passed every check, ready to stage.
struct CheckedImage {
    bytes: Vec<u8>,
    file_name: String,
}

fn label(index: usize) -> String {
    format!("paths[{index}]")
}

/// Pure syntactic validation (no filesystem I/O): absolute, no NUL, no `..`, inside an allowed
/// root, and at least one normal path component beneath that root.
fn resolve_under_root(roots: &ImageRoots, index: usize, raw: &str) -> ApiResult<ValidatedPath> {
    let at = label(index);
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ApiError::bad_request(format!("{at} must be a file path")));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(ApiError::bad_request(format!(
            "{at} must be an absolute path"
        )));
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ApiError::bad_request(format!("{at} must not contain '..'")));
    }
    let root = roots
        .roots()
        .iter()
        .find(|root| path.starts_with(root) && path != root.as_path())
        .ok_or_else(|| {
            ApiError::path_not_allowed(format!("{at} is outside the allowed image directories"))
        })?;
    let relative = path
        .strip_prefix(root)
        .map_err(|_| ApiError::internal("strip_prefix after starts_with failed"))?;

    let mut components = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => components.push(part.to_os_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(ApiError::bad_request(format!("{at} must not contain '..'")));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(ApiError::path_not_allowed(format!(
                    "{at} is outside the allowed image directories"
                )));
            }
        }
    }
    if components.is_empty() {
        return Err(ApiError::bad_request(format!("{at} is not a regular file")));
    }
    Ok(ValidatedPath {
        root: root.clone(),
        components,
    })
}

#[cfg(unix)]
fn map_open_errno(index: usize, error: &std::io::Error) -> ApiError {
    let at = label(index);
    match error.raw_os_error() {
        Some(libc::ELOOP) => ApiError::path_not_allowed(format!("{at}: symlinks are not allowed")),
        Some(libc::EXDEV) => {
            ApiError::path_not_allowed(format!("{at} is outside the allowed image directories"))
        }
        Some(libc::ENOENT | libc::ENOTDIR) => {
            ApiError::file_not_found(format!("{at}: file not found"))
        }
        Some(libc::EISDIR | libc::ENXIO) => {
            ApiError::bad_request(format!("{at} is not a regular file"))
        }
        _ => ApiError::bad_request(format!("{at}: cannot access file")),
    }
}

#[cfg(unix)]
fn os_str_to_cstring(value: &OsStr, index: usize) -> ApiResult<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(value.as_bytes())
        .map_err(|_| ApiError::bad_request(format!("{} must be a file path", label(index))))
}

#[cfg(unix)]
fn component_is_symlink(dir_fd: std::os::fd::RawFd, name: &std::ffi::CStr) -> bool {
    // SAFETY: an all-zero `stat` is a valid out-parameter for `fstatat`.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `dir_fd` is a valid open directory fd, `name` is NUL-terminated and `st` is writable.
    let rc = unsafe { libc::fstatat(dir_fd, name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
    rc == 0 && (st.st_mode & libc::S_IFMT) == libc::S_IFLNK
}

#[cfg(unix)]
fn open_root_dir_fd(root: &Path, index: usize) -> ApiResult<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;
    let c_root = os_str_to_cstring(root.as_os_str(), index)?;
    // SAFETY: `c_root` is a valid NUL-terminated path and `open` takes no extra args without `O_CREAT`.
    let fd = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(map_open_errno(index, &std::io::Error::last_os_error()));
    }
    // SAFETY: `fd` is a newly opened, valid file descriptor owned exclusively by this function.
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) })
}

/// Component-by-component `openat` traversal with `O_NOFOLLOW` on every directory and
/// `O_NOFOLLOW | O_NONBLOCK` on the leaf file. Used on non-Linux Unix and as Linux `ENOSYS` fallback.
#[cfg(unix)]
fn open_beneath_root_fd_walk(
    root_fd: std::os::fd::OwnedFd,
    components: &[OsString],
    index: usize,
) -> ApiResult<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let Some((leaf, parents)) = components.split_last() else {
        return Err(ApiError::bad_request(format!(
            "{} is not a regular file",
            label(index)
        )));
    };

    let mut dir_fd = root_fd;
    for part in parents {
        let c_part = os_str_to_cstring(part.as_os_str(), index)?;
        // SAFETY: `dir_fd` is a valid open directory fd and `c_part` is a valid NUL-terminated component.
        let next_fd = unsafe {
            libc::openat(
                dir_fd.as_raw_fd(),
                c_part.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_fd < 0 {
            let error = std::io::Error::last_os_error();
            // `O_DIRECTORY | O_NOFOLLOW` reports a symlinked directory as ENOTDIR, not ELOOP.
            // Tell it apart from a plain regular file so both walk and openat2 paths agree.
            if error.raw_os_error() == Some(libc::ENOTDIR)
                && component_is_symlink(dir_fd.as_raw_fd(), &c_part)
            {
                return Err(ApiError::path_not_allowed(format!(
                    "{}: symlinks are not allowed",
                    label(index)
                )));
            }
            return Err(map_open_errno(index, &error));
        }
        // SAFETY: `next_fd` is a valid, newly opened fd.
        dir_fd = unsafe { OwnedFd::from_raw_fd(next_fd) };
    }

    let c_leaf = os_str_to_cstring(leaf.as_os_str(), index)?;
    // SAFETY: `dir_fd` is a valid open directory fd and `c_leaf` is a valid NUL-terminated leaf name.
    let file_fd = unsafe {
        libc::openat(
            dir_fd.as_raw_fd(),
            c_leaf.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if file_fd < 0 {
        return Err(map_open_errno(index, &std::io::Error::last_os_error()));
    }
    // SAFETY: `file_fd` is a valid, newly opened fd owned exclusively by the returned `File`.
    Ok(std::fs::File::from(unsafe {
        OwnedFd::from_raw_fd(file_fd)
    }))
}

/// Linux `openat2(2)` UAPI struct (`<linux/openat2.h>`).
#[cfg(target_os = "linux")]
#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

#[cfg(target_os = "linux")]
const RESOLVE_NO_MAGICLINKS: u64 = 0x02;
#[cfg(target_os = "linux")]
const RESOLVE_NO_SYMLINKS: u64 = 0x04;
#[cfg(target_os = "linux")]
const RESOLVE_BENEATH: u64 = 0x08;

/// Atomically opens `validated` beneath its allowed root using Linux `openat2` with
/// `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS` and `O_NONBLOCK`.
/// Falls back to component-by-component `openat` if the kernel/seccomp returns `ENOSYS`.
#[cfg(target_os = "linux")]
fn open_beneath_root(validated: &ValidatedPath, index: usize) -> ApiResult<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let root_fd = open_root_dir_fd(&validated.root, index)?;
    let mut rel_path = PathBuf::new();
    for part in &validated.components {
        rel_path.push(part);
    }
    let c_rel = os_str_to_cstring(rel_path.as_os_str(), index)?;
    let how = OpenHow {
        flags: (libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC) as u64,
        mode: 0,
        resolve: RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS,
    };

    // SAFETY: `root_fd` is an open directory fd, `c_rel` is NUL-terminated, and `how` matches
    // the kernel `struct open_how` layout with exact size `size_of::<OpenHow>()`.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            root_fd.as_raw_fd(),
            c_rel.as_ptr(),
            std::ptr::addr_of!(how),
            std::mem::size_of::<OpenHow>(),
        )
    };
    if fd >= 0 {
        let raw_fd = i32::try_from(fd)
            .map_err(|_| ApiError::internal("openat2 returned out-of-range file descriptor"))?;
        // SAFETY: `raw_fd` is a valid, newly opened file descriptor returned by `openat2`.
        return Ok(std::fs::File::from(unsafe { OwnedFd::from_raw_fd(raw_fd) }));
    }

    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ENOSYS) {
        return open_beneath_root_fd_walk(root_fd, &validated.components, index);
    }
    Err(map_open_errno(index, &err))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn open_beneath_root(validated: &ValidatedPath, index: usize) -> ApiResult<std::fs::File> {
    let root_fd = open_root_dir_fd(&validated.root, index)?;
    open_beneath_root_fd_walk(root_fd, &validated.components, index)
}

#[cfg(not(unix))]
fn open_beneath_root(validated: &ValidatedPath, index: usize) -> ApiResult<std::fs::File> {
    let at = label(index);
    let mut current = validated.root.clone();
    for (pos, part) in validated.components.iter().enumerate() {
        current.push(part);
        let meta = std::fs::symlink_metadata(&current).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                ApiError::file_not_found(format!("{at}: file not found"))
            } else {
                ApiError::bad_request(format!("{at}: cannot access file"))
            }
        })?;
        if meta.file_type().is_symlink() {
            return Err(ApiError::path_not_allowed(format!(
                "{at}: symlinks are not allowed"
            )));
        }
        let last = pos + 1 == validated.components.len();
        if last && !meta.is_file() {
            return Err(ApiError::bad_request(format!("{at} is not a regular file")));
        }
        if !last && !meta.is_dir() {
            return Err(ApiError::file_not_found(format!("{at}: file not found")));
        }
    }
    std::fs::OpenOptions::new()
        .read(true)
        .open(&current)
        .map_err(|_| ApiError::file_not_found(format!("{at}: file not found")))
}

/// Extension for a content-detected image MIME; `None` for anything but jpg/png/webp.
fn extension_for(mime: &str) -> Option<&'static str> {
    match mime {
        "image/jpeg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// Neutral customer-facing filename so internal host filenames are never leaked.
fn sanitized_file_name(index: usize, ext: &str) -> String {
    format!("image-{}.{ext}", index + 1)
}

/// Maps `image` crate errors into accurate API errors so dimension/allocation limit failures
/// return `413 IMAGE_TOO_LARGE` instead of a misleading `UNSUPPORTED_IMAGE` format message.
fn map_decode_error(at: &str, err: image::ImageError) -> ApiError {
    match err {
        image::ImageError::Limits(_) => ApiError::image_too_large(format!(
            "{at}: image exceeds decoding limits (max {MAX_IMAGE_DIMENSION}x{MAX_IMAGE_DIMENSION} px, {MAX_IMAGE_MEGAPIXELS} megapixels, {MAX_DECODE_ALLOC_MIB} MiB decoded size)"
        )),
        _ => ApiError::unsupported_image(format!(
            "{at}: only jpg, png and webp images are accepted"
        )),
    }
}

/// Verifies that a JPEG byte stream ends with the mandatory EOI (`FF D9`) marker (ignoring
/// trailing zero padding if any), catching truncated JPEGs that tolerant decoders might accept.
fn has_jpeg_eoi(bytes: &[u8]) -> bool {
    let mut end = bytes.len();
    while end > 0 && bytes.get(end - 1) == Some(&0x00) {
        end -= 1;
    }
    end >= 2 && bytes.get(end - 2..end) == Some(&[0xFF, 0xD9])
}

/// Atomically opens and validates one image path (blocking). Regular-file and size checks run
/// on the opened file descriptor itself, eliminating check-then-open races and FIFO hangs.
fn read_image(index: usize, validated: &ValidatedPath) -> ApiResult<CheckedImage> {
    let at = label(index);
    let file = open_beneath_root(validated, index)?;
    let meta = file
        .metadata()
        .map_err(|_| ApiError::bad_request(format!("{at}: cannot access file")))?;
    if !meta.is_file() {
        return Err(ApiError::bad_request(format!("{at} is not a regular file")));
    }
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(ApiError::too_large(MAX_IMAGE_BYTES));
    }
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ApiError::bad_request(format!("{at}: cannot read file")))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(ApiError::too_large(MAX_IMAGE_BYTES));
    }
    let unsupported =
        || ApiError::unsupported_image(format!("{at}: only jpg, png and webp images are accepted"));
    let mime = infer::get(&bytes)
        .map(|kind| kind.mime_type())
        .ok_or_else(unsupported)?;
    let ext = extension_for(mime).ok_or_else(unsupported)?;
    if mime == "image/jpeg" && !has_jpeg_eoi(&bytes) {
        return Err(unsupported());
    }
    // Header-first dimension & pixel budget check: rejects oversize dimensions and decompression
    // bombs with a distinct `IMAGE_TOO_LARGE` error before allocating any pixel buffer.
    let (width, height) = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| unsupported())?
        .into_dimensions()
        .map_err(|err| map_decode_error(&at, err))?;
    if width == 0 || height == 0 {
        return Err(unsupported());
    }
    if width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return Err(ApiError::image_too_large(format!(
            "{at}: image dimensions {width}x{height} exceed maximum {MAX_IMAGE_DIMENSION}x{MAX_IMAGE_DIMENSION} px"
        )));
    }
    if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err(ApiError::image_too_large(format!(
            "{at}: image resolution {width}x{height} exceeds maximum {MAX_IMAGE_MEGAPIXELS} megapixels"
        )));
    }
    // Bounded full decode: rejects truncated/corrupted bodies while enforcing the allocation cap.
    let mut reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| unsupported())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);
    reader.limits(limits);
    reader.decode().map_err(|err| map_decode_error(&at, err))?;
    Ok(CheckedImage {
        file_name: sanitized_file_name(index, ext),
        bytes,
    })
}

/// Validates every path, stages every image, then queues them (caption first) in batches the
/// outbox accepts. Nothing is queued if any image or batch fails; mid-flight errors include
/// structured `details` naming the failing step, total batches, queued IDs (empty on rollback),
/// and discarded staged count.
pub async fn send_images(
    state: &ConversationState,
    roots: &ImageRoots,
    conversation_id: i64,
    paths: Vec<String>,
    caption: Option<String>,
) -> ApiResult<Vec<ConversationMessage>> {
    if paths.is_empty() || paths.len() > MAX_IMAGES {
        return Err(ApiError::bad_request(format!(
            "paths must contain 1..{MAX_IMAGES} image files"
        )));
    }
    let caption = caption.filter(|c| !c.trim().is_empty());
    if let Some(caption) = &caption {
        if caption.chars().count() > TEXT_MAX_CHARS {
            return Err(ApiError::bad_request(format!(
                "caption must be at most {TEXT_MAX_CHARS} characters"
            )));
        }
    }
    ensure_conversation(state, conversation_id)?;

    let total_images = paths.len();
    let total_parts = total_images + usize::from(caption.is_some());
    let total_batches = total_parts.div_ceil(PARTS_PER_BATCH);

    // Pure syntactic validation of all paths before any disk I/O or staging.
    let validated: Vec<ValidatedPath> = paths
        .iter()
        .enumerate()
        .map(|(index, raw)| resolve_under_root(roots, index, raw))
        .collect::<ApiResult<Vec<_>>>()?;

    let mut staged_ids: Vec<String> = Vec::with_capacity(validated.len());
    for (index, item) in validated.into_iter().enumerate() {
        match stage_one(state, conversation_id, index, item).await {
            Ok(id) => staged_ids.push(id),
            Err(error) => {
                let discarded_staged = staged_ids.len();
                discard_all(state, &staged_ids).await;
                return Err(error.with_details(SendImageErrorDetails {
                    stage: "staging",
                    failed_path_index: Some(index),
                    failed_batch_index: None,
                    total_images,
                    total_batches,
                    queued_batches: 0,
                    queued_ids: Vec::new(),
                    discarded_staged,
                }));
            }
        }
    }

    let mut parts: Vec<ConversationSendPartRequest> = Vec::with_capacity(total_parts);
    if let Some(text) = caption {
        parts.push(ConversationSendPartRequest {
            client_part_id: "part-caption".to_string(),
            content: ConversationSendPartContent::Text {
                text,
                mentions: Vec::new(),
            },
        });
    }
    for (index, staged_attachment_id) in staged_ids.iter().enumerate() {
        parts.push(ConversationSendPartRequest {
            client_part_id: format!("part-img-{index}"),
            content: ConversationSendPartContent::Attachment {
                staged_attachment_id: staged_attachment_id.clone(),
            },
        });
    }

    let requests: Vec<SendConversationBatchRequest> = parts
        .chunks(PARTS_PER_BATCH)
        .map(|chunk| SendConversationBatchRequest {
            conversation_id,
            client_batch_id: format!("img-{:032x}", rand::random::<u128>()),
            reply_to_message_id: None,
            parts: chunk.to_vec(),
            message_tag: None,
        })
        .collect();
    // One transaction for every batch: all images are queued, or none are.
    let queued: Vec<ConversationMessage> = match state.service.enqueue_batches_tracked(&requests) {
        Ok(results) => results.into_iter().flat_map(|r| r.messages).collect(),
        Err(batch_err) => {
            let discarded_staged = staged_ids.len();
            discard_all(state, &staged_ids).await;
            return Err(
                ApiError::from(batch_err.error).with_details(SendImageErrorDetails {
                    stage: "enqueue",
                    failed_path_index: None,
                    failed_batch_index: Some(batch_err.failed_batch_index),
                    total_images,
                    total_batches,
                    queued_batches: 0,
                    queued_ids: Vec::new(),
                    discarded_staged,
                }),
            );
        }
    };
    notify(state);
    Ok(queued)
}

async fn stage_one(
    state: &ConversationState,
    conversation_id: i64,
    index: usize,
    validated: ValidatedPath,
) -> ApiResult<String> {
    let image =
        run_with_decode_permit(&DECODE_PERMITS, move || read_image(index, &validated)).await?;
    let staged = state
        .service
        .stager
        .stage_bytes(conversation_id, image.file_name, image.bytes)
        .await?;
    Ok(staged.staged_attachment_id)
}

/// Runs blocking decode work on the blocking pool while holding one permit from `permits`.
/// The owned permit moves into the blocking closure, so it is released only when the work
/// finishes, even if the awaiting request future is dropped (client disconnect) mid-decode.
async fn run_with_decode_permit<T, F>(permits: &Arc<Semaphore>, work: F) -> ApiResult<T>
where
    F: FnOnce() -> ApiResult<T> + Send + 'static,
    T: Send + 'static,
{
    let permit = Arc::clone(permits)
        .acquire_owned()
        .await
        .map_err(ApiError::internal)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .map_err(ApiError::internal)?
}

async fn discard_all(state: &ConversationState, ids: &[String]) {
    for id in ids {
        if let Err(error) = state.service.stager.discard(id).await {
            tracing::warn!(target: "local_api", error = %error.message, "could not discard staged image");
        }
    }
}

fn notify(state: &ConversationState) {
    state.zalo_supervisor.notify_outbox();
    state.whatsapp_supervisor.notify_outbox();
    state.facebook_supervisor.notify_outbox();
}

#[cfg(test)]
mod unit_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn global_decode_semaphore_uses_configured_permits() {
        assert_eq!(MAX_CONCURRENT_DECODES, 2);
        assert_eq!(DECODE_PERMITS.available_permits(), MAX_CONCURRENT_DECODES);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_decodes_never_exceed_permit_count() {
        const TASKS: usize = 8;
        let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_DECODES));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        // Released by the first decode only after a second one has started, so the test also
        // proves two decodes really overlap (a single global mutex would deadlock here).
        let gate = Arc::new(std::sync::Barrier::new(MAX_CONCURRENT_DECODES));
        let mut handles = Vec::with_capacity(TASKS);
        for i in 0..TASKS {
            let permits = Arc::clone(&permits);
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            let gate = Arc::clone(&gate);
            handles.push(tokio::spawn(async move {
                run_with_decode_permit(&permits, move || {
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    if i < MAX_CONCURRENT_DECODES {
                        gate.wait();
                    }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    active.fetch_sub(1, Ordering::SeqCst);
                    if i % 3 == 0 {
                        Err(ApiError::bad_request("simulated decode failure"))
                    } else {
                        Ok(i)
                    }
                })
                .await
            }));
        }
        let mut failures = 0;
        for handle in handles {
            if handle.await.unwrap().is_err() {
                failures += 1;
            }
        }
        assert_eq!(failures, 3);
        assert_eq!(peak.load(Ordering::SeqCst), MAX_CONCURRENT_DECODES);
        // Every permit is returned, including after failed decodes.
        assert_eq!(permits.available_permits(), MAX_CONCURRENT_DECODES);
    }

    #[tokio::test]
    async fn closed_decode_semaphore_returns_internal_error_without_running_work() {
        let permits = Arc::new(Semaphore::new(1));
        permits.close();
        let ran = Arc::new(AtomicUsize::new(0));
        let ran_in = Arc::clone(&ran);
        let result = run_with_decode_permit(&permits, move || {
            ran_in.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await;
        assert!(result.is_err());
        assert_eq!(ran.load(Ordering::SeqCst), 0);
    }

    #[cfg(unix)]
    #[test]
    fn fd_walk_fallback_rejects_symlinks_and_fifo_without_blocking() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("ok.png");
        std::fs::write(&real, b"hello").unwrap();

        // Valid file succeeds through the openat component-walk fallback.
        let root_fd = open_root_dir_fd(dir.path(), 0).unwrap();
        let file = open_beneath_root_fd_walk(root_fd, &[OsString::from("ok.png")], 0).unwrap();
        assert!(file.metadata().unwrap().is_file());

        // Leaf symlink is rejected with PATH_NOT_ALLOWED.
        symlink(&real, dir.path().join("leaf_link.png")).unwrap();
        let root_fd = open_root_dir_fd(dir.path(), 0).unwrap();
        let err = open_beneath_root_fd_walk(root_fd, &[OsString::from("leaf_link.png")], 0)
            .expect_err("leaf symlink must fail");
        assert_eq!(err.code, "PATH_NOT_ALLOWED");

        // Intermediate directory symlink is rejected with PATH_NOT_ALLOWED.
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.png"), b"x").unwrap();
        symlink(outside.path(), dir.path().join("sub_link")).unwrap();
        let root_fd = open_root_dir_fd(dir.path(), 0).unwrap();
        let err = open_beneath_root_fd_walk(
            root_fd,
            &[OsString::from("sub_link"), OsString::from("secret.png")],
            0,
        )
        .expect_err("dir symlink must fail");
        assert_eq!(err.code, "PATH_NOT_ALLOWED");

        // FIFO opens non-blocking and fails fstat regular-file check immediately.
        let fifo_path = dir.path().join("pipe.png");
        let c_fifo = std::ffi::CString::new(fifo_path.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: `c_fifo` is NUL-terminated.
        assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
        let root_fd = open_root_dir_fd(dir.path(), 0).unwrap();
        let file = open_beneath_root_fd_walk(root_fd, &[OsString::from("pipe.png")], 0).unwrap();
        assert!(!file.metadata().unwrap().is_file());
    }
}
