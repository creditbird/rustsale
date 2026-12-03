//! `send_image` (MCP tool + `POST /api/conversations/{id}/images`): queues local image files
//! through the same staging spool and outbox the app uses, so delivery is identical.
//!
//! Safety model: only files inside configured directories, no `..`, no symlinks, jpg/png/webp
//! decided by file content, 10 MiB per image. Errors name the index of the offending path,
//! never the path itself.

use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use super::error::{ApiError, ApiResult};
use super::intake::{ensure_conversation, TEXT_MAX_CHARS};
use crate::conversation::commands::ConversationState;
use crate::conversation::types::{
    ConversationMessage, ConversationSendPartContent, ConversationSendPartRequest,
    SendConversationBatchRequest,
};

pub const IMAGE_DIRS_ENV_VAR: &str = "RUSTSALE_LOCAL_API_IMAGE_DIRS";
pub const DEFAULT_IMAGE_DIRS: [&str; 2] = [
    "/home/arch/creditbird/Agency/kh",
    "/home/arch/.openmausbot/task-workspaces",
];
pub const MAX_IMAGES: usize = 20;
pub const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
/// The outbox accepts at most 10 parts per batch (`enqueue_outbound_batch`).
const PARTS_PER_BATCH: usize = 10;
const MAX_FILE_NAME_CHARS: usize = 100;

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

    /// `RUSTSALE_LOCAL_API_IMAGE_DIRS` (path-separated list) overrides the defaults.
    pub fn from_env() -> Self {
        match std::env::var_os(IMAGE_DIRS_ENV_VAR) {
            None => Self::defaults(),
            Some(raw) => {
                let roots =
                    Self::new(std::env::split_paths(&raw).filter(|p| !p.as_os_str().is_empty()));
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

/// One image that passed every check, ready to stage.
struct CheckedImage {
    bytes: Vec<u8>,
    file_name: String,
}

fn label(index: usize) -> String {
    format!("paths[{index}]")
}

/// Path checks that need no file content: absolute, no `..`, inside an allowed root, and no
/// symlink on any component below that root. Returns the path to open.
fn check_path(roots: &ImageRoots, index: usize, raw: &str) -> ApiResult<PathBuf> {
    let at = label(index);
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(ApiError::bad_request(format!("{at} must be a file path")));
    }
    let path = Path::new(raw.trim());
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

    let mut current = root.clone();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        current.push(component);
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
        let last = components.peek().is_none();
        if last && !meta.is_file() {
            return Err(ApiError::bad_request(format!("{at} is not a regular file")));
        }
        if !last && !meta.is_dir() {
            return Err(ApiError::file_not_found(format!("{at}: file not found")));
        }
    }
    // Defense in depth: the resolved file must still sit under the resolved root.
    let resolved_root = root.canonicalize().map_err(ApiError::internal)?;
    let resolved = current
        .canonicalize()
        .map_err(|_| ApiError::file_not_found(format!("{at}: file not found")))?;
    if !resolved.starts_with(&resolved_root) {
        return Err(ApiError::path_not_allowed(format!(
            "{at} is outside the allowed image directories"
        )));
    }
    Ok(current)
}

fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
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

fn staged_file_name(path: &Path, ext: &str) -> String {
    let stem: String = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image")
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\') {
                '_'
            } else {
                c
            }
        })
        .take(MAX_FILE_NAME_CHARS)
        .collect();
    let stem = if stem.trim().is_empty() {
        "image".to_string()
    } else {
        stem
    };
    format!("{stem}.{ext}")
}

/// Reads one validated path (blocking). Size is checked on the open handle and while reading.
fn read_image(index: usize, path: &Path) -> ApiResult<CheckedImage> {
    let at = label(index);
    let file = open_no_follow(path).map_err(|_| {
        ApiError::file_not_found(format!("{at}: file not found or not a regular file"))
    })?;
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
    let ext = infer::get(&bytes)
        .and_then(|kind| extension_for(kind.mime_type()))
        .ok_or_else(unsupported)?;
    // Header-only parse: rejects files that merely start with image magic bytes.
    image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|_| unsupported())?
        .into_dimensions()
        .map_err(|_| unsupported())?;
    Ok(CheckedImage {
        file_name: staged_file_name(path, ext),
        bytes,
    })
}

/// Validates every path, stages every image, then queues them (caption first) in batches the
/// outbox accepts. Nothing is queued if any image is rejected.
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

    let checked: Vec<PathBuf> = {
        let roots = roots.clone();
        tokio::task::spawn_blocking(move || {
            paths
                .iter()
                .enumerate()
                .map(|(index, raw)| check_path(&roots, index, raw))
                .collect::<ApiResult<Vec<_>>>()
        })
        .await
        .map_err(ApiError::internal)??
    };

    let mut staged_ids: Vec<String> = Vec::with_capacity(checked.len());
    for (index, path) in checked.into_iter().enumerate() {
        let staged = stage_one(state, conversation_id, index, path).await;
        match staged {
            Ok(id) => staged_ids.push(id),
            Err(error) => {
                discard_all(state, &staged_ids).await;
                return Err(error);
            }
        }
    }

    let mut parts: Vec<ConversationSendPartRequest> = Vec::with_capacity(staged_ids.len() + 1);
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

    let mut queued: Vec<ConversationMessage> = Vec::with_capacity(parts.len());
    let mut remaining = parts.as_slice();
    while !remaining.is_empty() {
        let take = remaining.len().min(PARTS_PER_BATCH);
        let (chunk, rest) = remaining.split_at(take);
        let request = SendConversationBatchRequest {
            conversation_id,
            client_batch_id: format!("img-{:032x}", rand::random::<u128>()),
            reply_to_message_id: None,
            parts: chunk.to_vec(),
            message_tag: None,
        };
        match state.service.enqueue_batch(&request) {
            Ok(result) => queued.extend(result.messages),
            Err(error) => {
                // Unclaimed images (this batch and later ones) would idle until the 24 h TTL.
                let unclaimed: Vec<String> = remaining
                    .iter()
                    .filter_map(|part| match &part.content {
                        ConversationSendPartContent::Attachment {
                            staged_attachment_id,
                        } => Some(staged_attachment_id.clone()),
                        _ => None,
                    })
                    .collect();
                discard_all(state, &unclaimed).await;
                notify(state);
                let mut api_error = ApiError::from(error);
                if !queued.is_empty() {
                    api_error.message = format!(
                        "{} (earlier batches were already queued: {} messages)",
                        api_error.message,
                        queued.len()
                    );
                }
                return Err(api_error);
            }
        }
        remaining = rest;
    }
    notify(state);
    Ok(queued)
}

async fn stage_one(
    state: &ConversationState,
    conversation_id: i64,
    index: usize,
    path: PathBuf,
) -> ApiResult<String> {
    let image = tokio::task::spawn_blocking(move || read_image(index, &path))
        .await
        .map_err(ApiError::internal)??;
    let staged = state
        .service
        .stager
        .stage_bytes(conversation_id, image.file_name, image.bytes)
        .await?;
    Ok(staged.staged_attachment_id)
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
