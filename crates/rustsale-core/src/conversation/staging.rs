use super::error::{ConversationError, ConversationErrorCode};
use super::repository::{ConversationRepository, StagedAttachmentRecord};
use super::types::{utc_now, StageConversationClipboardImageRequest, StagedAttachmentResponse};
use chrono::{Duration, Utc};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_BATCH_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_CLIPBOARD_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
pub const MAX_ATTACHMENTS_PER_BATCH: usize = 10;
pub const MAX_SPOOL_BYTES: u64 = 1024 * 1024 * 1024;
pub const STAGED_TTL_HOURS: i64 = 24;

/// The longest display name kept, in characters.
const MAX_DISPLAY_NAME_CHARS: usize = 200;

/// A user-facing file name made safe to store and show: only the last path segment, no control or bidi
/// characters, no trailing dots or spaces, no Windows device name. `None` when nothing usable is left or the
/// extension differs from `source_name` (the staged bytes keep the type they were picked with).
pub fn sanitize_display_name(raw: &str, source_name: &str) -> Option<String> {
    let segment = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = segment
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    *c,
                    '\u{200E}'
                        | '\u{200F}'
                        | '\u{061C}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return None;
    }
    let ext_of = |name: &str| {
        Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase()
    };
    if ext_of(&cleaned) != ext_of(source_name) {
        return None;
    }
    let stem = Path::new(&cleaned)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.ends_with(|c: char| c.is_ascii_digit() && c != '0'));
    let cleaned = if device {
        format!("_{cleaned}")
    } else {
        cleaned
    };
    if cleaned.chars().count() <= MAX_DISPLAY_NAME_CHARS {
        return Some(cleaned);
    }
    let ext = ext_of(&cleaned);
    let keep = MAX_DISPLAY_NAME_CHARS.saturating_sub(ext.chars().count() + 1);
    let stem: String = cleaned.chars().take(keep).collect();
    Some(if ext.is_empty() {
        stem
    } else {
        format!("{stem}.{ext}")
    })
}

pub type ConversationResult<T> = Result<T, ConversationError>;

#[derive(Debug, Clone)]
pub struct StagingCleanupReport {
    pub cleaned_count: usize,
    pub cleaned_bytes: u64,
}

#[derive(Clone)]
pub struct ConversationAttachmentStager {
    root: PathBuf,
    repository: Arc<ConversationRepository>,
}

impl ConversationAttachmentStager {
    pub fn new(root: PathBuf, repository: Arc<ConversationRepository>) -> Self {
        if let Err(e) = crate::data_perms::create_private_subdir(&root) {
            eprintln!("Failed to create staging root directory {:?}: {}", root, e);
        }
        Self { root, repository }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub async fn stage_paths(
        &self,
        conversation_id: i64,
        paths: Vec<String>,
    ) -> ConversationResult<Vec<StagedAttachmentResponse>> {
        self.stage_paths_named(conversation_id, paths, Vec::new())
            .await
    }

    /// Like [`Self::stage_paths`], but `display_names[i]` (when present and safe) replaces the name taken from
    /// `paths[i]`. The picker copies a file into a spool under a random name; this keeps the name the user chose.
    /// A name that is empty, unsafe, or has another extension than its source is ignored.
    pub async fn stage_paths_named(
        &self,
        conversation_id: i64,
        paths: Vec<String>,
        display_names: Vec<String>,
    ) -> ConversationResult<Vec<StagedAttachmentResponse>> {
        if paths.len() > MAX_ATTACHMENTS_PER_BATCH {
            return Err(ConversationError::new(
                ConversationErrorCode::InvalidRequest,
                format!(
                    "Maximum {} attachments per batch allowed",
                    MAX_ATTACHMENTS_PER_BATCH
                ),
            ));
        }

        let stager = self.clone();
        tokio::task::spawn_blocking(move || {
            stager.stage_paths_sync(conversation_id, paths, &display_names)
        })
        .await
        .map_err(|e| {
            ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
        })?
    }

    fn stage_paths_sync(
        &self,
        conversation_id: i64,
        paths: Vec<String>,
        display_names: &[String],
    ) -> ConversationResult<Vec<StagedAttachmentResponse>> {
        let mut sources = Vec::with_capacity(paths.len());
        let mut batch_bytes = 0_u64;

        for (index, source_path_str) in paths.into_iter().enumerate() {
            let source_path = PathBuf::from(&source_path_str);
            let metadata = fs::symlink_metadata(&source_path).map_err(|_| {
                ConversationError::new(
                    ConversationErrorCode::InvalidRequest,
                    "Failed to access attachment source",
                )
            })?;

            if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
                return Err(ConversationError::new(
                    ConversationErrorCode::UnsupportedMedia,
                    "Attachment must be a regular file",
                ));
            }

            let file_size = metadata.len();
            if file_size > MAX_ATTACHMENT_BYTES {
                return Err(ConversationError::new(
                    ConversationErrorCode::FileTooLarge,
                    "Attachment exceeds the 50 MiB application limit",
                ));
            }

            batch_bytes = batch_bytes.checked_add(file_size).ok_or_else(|| {
                ConversationError::new(
                    ConversationErrorCode::FileTooLarge,
                    "Attachment batch exceeds the 100 MiB application limit",
                )
            })?;
            if batch_bytes > MAX_BATCH_BYTES {
                return Err(ConversationError::new(
                    ConversationErrorCode::FileTooLarge,
                    "Attachment batch exceeds the 100 MiB application limit",
                ));
            }

            let source_name = source_path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("attachment")
                .to_string();
            let file_name = display_names
                .get(index)
                .and_then(|name| sanitize_display_name(name, &source_name))
                .unwrap_or(source_name);
            sources.push((source_path, file_name, file_size));
        }

        let current_spool_bytes = self.repository.active_spool_bytes().map_err(|error| {
            ConversationError::new(ConversationErrorCode::ProviderFailure, error.to_string())
        })?;
        if current_spool_bytes.saturating_add(batch_bytes) > MAX_SPOOL_BYTES {
            return Err(ConversationError::new(
                ConversationErrorCode::FileTooLarge,
                "Staging spool quota of 1 GiB exceeded",
            ));
        }

        let mut results: Vec<StagedAttachmentResponse> = Vec::new();
        for (source_path, file_name, file_size) in sources {
            let staged_id = format!(
                "stage-{:016x}{:016x}",
                rand::random::<u64>(),
                rand::random::<u64>()
            );
            let spool_filename = format!("{}.dat", staged_id);
            let target_path = self.root.join(&spool_filename);

            // `fs::copy` keeps the source's modes (often `0644`): make the staged copy owner-only.
            let copied = fs::copy(&source_path, &target_path)
                .and_then(|_| crate::data_perms::secure_file(&target_path));
            if let Err(error) = copied {
                let _ = fs::remove_file(&target_path);
                for staged in &results {
                    let _ = self.discard_sync(&staged.staged_attachment_id);
                }
                return Err(ConversationError::new(
                    ConversationErrorCode::ProviderFailure,
                    format!("Failed to copy attachment into the staging spool: {error}"),
                ));
            }

            let staged = match self.inspect_and_register(
                conversation_id,
                &staged_id,
                &file_name,
                &target_path,
                file_size,
            ) {
                Ok(s) => s,
                Err(e) => {
                    let _ = fs::remove_file(&target_path);
                    for staged in &results {
                        let _ = self.discard_sync(&staged.staged_attachment_id);
                    }
                    return Err(e);
                }
            };

            results.push(staged);
        }

        Ok(results)
    }

    pub async fn stage_clipboard_image(
        &self,
        request: StageConversationClipboardImageRequest,
    ) -> ConversationResult<StagedAttachmentResponse> {
        let decoded = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            request.base64_data.trim(),
        )
        .map_err(|e| {
            ConversationError::new(
                ConversationErrorCode::InvalidRequest,
                format!("Invalid base64 payload: {}", e),
            )
        })?;

        let file_size = decoded.len() as u64;
        if file_size > MAX_CLIPBOARD_IMAGE_BYTES {
            return Err(ConversationError::new(
                ConversationErrorCode::FileTooLarge,
                "Clipboard image exceeds 10 MiB limit",
            ));
        }

        let stager = self.clone();
        tokio::task::spawn_blocking(move || {
            stager.stage_clipboard_image_sync(request.conversation_id, &request.file_name, decoded)
        })
        .await
        .map_err(|e| {
            ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
        })?
    }

    /// Stages bytes the caller already read and validated (local API `send_image`). The caller
    /// owns the size and type checks; this only writes the spool file and registers it.
    pub async fn stage_bytes(
        &self,
        conversation_id: i64,
        file_name: String,
        data: Vec<u8>,
    ) -> ConversationResult<StagedAttachmentResponse> {
        let stager = self.clone();
        tokio::task::spawn_blocking(move || {
            stager.stage_clipboard_image_sync(conversation_id, &file_name, data)
        })
        .await
        .map_err(|e| {
            ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
        })?
    }

    fn stage_clipboard_image_sync(
        &self,
        conversation_id: i64,
        file_name: &str,
        data: Vec<u8>,
    ) -> ConversationResult<StagedAttachmentResponse> {
        let file_size = data.len() as u64;
        let current_spool_bytes = self.repository.active_spool_bytes().map_err(|e| {
            ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
        })?;

        if current_spool_bytes + file_size > MAX_SPOOL_BYTES {
            return Err(ConversationError::new(
                ConversationErrorCode::FileTooLarge,
                "Staging spool quota of 1 GiB exceeded",
            ));
        }

        let staged_id = format!(
            "stage-{:016x}{:016x}",
            rand::random::<u64>(),
            rand::random::<u64>()
        );
        let spool_filename = format!("{}.dat", staged_id);
        let target_path = self.root.join(&spool_filename);

        let written = fs::write(&target_path, &data)
            .and_then(|()| crate::data_perms::secure_file(&target_path));
        written.map_err(|e| {
            let _ = fs::remove_file(&target_path);
            ConversationError::new(
                ConversationErrorCode::ProviderFailure,
                format!("Failed to write clipboard image: {}", e),
            )
        })?;

        match self.inspect_and_register(
            conversation_id,
            &staged_id,
            file_name,
            &target_path,
            file_size,
        ) {
            Ok(s) => Ok(s),
            Err(e) => {
                let _ = fs::remove_file(&target_path);
                Err(e)
            }
        }
    }

    fn inspect_and_register(
        &self,
        conversation_id: i64,
        staged_id: &str,
        file_name: &str,
        target_path: &Path,
        file_size: u64,
    ) -> ConversationResult<StagedAttachmentResponse> {
        let ext = Path::new(file_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        let ext_mime = match ext.as_str() {
            "png" => Some("image/png"),
            "jpg" | "jpeg" => Some("image/jpeg"),
            "webp" => Some("image/webp"),
            "gif" => Some("image/gif"),
            "svg" => Some("image/svg+xml"),
            "mp4" => Some("video/mp4"),
            "mov" => Some("video/quicktime"),
            "webm" => Some("video/webm"),
            "3gp" => Some("video/3gpp"),
            "mp3" => Some("audio/mpeg"),
            "m4a" => Some("audio/m4a"),
            "aac" => Some("audio/aac"),
            "ogg" => Some("audio/ogg"),
            "wav" => Some("audio/wav"),
            "pdf" => Some("application/pdf"),
            "docx" => {
                Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
            }
            "doc" => Some("application/msword"),
            "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "xls" => Some("application/vnd.ms-excel"),
            "pptx" => {
                Some("application/vnd.openxmlformats-officedocument.presentationml.presentation")
            }
            "ppt" => Some("application/vnd.ms-powerpoint"),
            "txt" => Some("text/plain"),
            "csv" => Some("text/csv"),
            "rtf" => Some("application/rtf"),
            "json" => Some("application/json"),
            "xml" => Some("application/xml"),
            "zip" => Some("application/zip"),
            "rar" => Some("application/vnd.rar"),
            "7z" => Some("application/x-7z-compressed"),
            "tar" => Some("application/x-tar"),
            "gz" => Some("application/gzip"),
            _ => None,
        };

        let raw_inferred = infer::get_from_path(target_path)
            .ok()
            .flatten()
            .map(|kind| kind.mime_type().to_string());

        let inferred_mime = match (raw_inferred, ext_mime) {
            // If infer gives generic container (zip or octet-stream) but extension gives specific office/doc mime, prefer extension
            (Some(inf), Some(by_ext))
                if inf == "application/zip" || inf == "application/octet-stream" =>
            {
                by_ext.to_string()
            }
            (Some(inf), _) => inf,
            (None, Some(by_ext)) => by_ext.to_string(),
            (None, None) => "application/octet-stream".to_string(),
        };

        // Executable signature and extension check
        let is_executable_ext = matches!(
            ext.as_str(),
            "exe" | "dll" | "so" | "dylib" | "bat" | "cmd" | "com" | "scr" | "msi" | "vbs"
        );

        if is_executable_ext
            || inferred_mime == "application/x-executable"
            || inferred_mime == "application/x-dosexec"
            || inferred_mime == "application/x-sharedlib"
        {
            return Err(ConversationError::new(
                ConversationErrorCode::UnsupportedMedia,
                "Executable files are not supported as attachments",
            ));
        }

        let media_type = if inferred_mime.starts_with("image/") {
            "image"
        } else if inferred_mime.starts_with("video/") {
            "video"
        } else if inferred_mime.starts_with("audio/") {
            "audio"
        } else {
            "file"
        };

        let mut width = None;
        let mut height = None;

        if media_type == "image" {
            if let Ok(img) = image::open(target_path) {
                width = Some(img.width());
                height = Some(img.height());
            }
        }

        let created_at = utc_now();
        let expires_at = (Utc::now() + Duration::hours(STAGED_TTL_HOURS))
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string();

        let record = StagedAttachmentRecord {
            id: format!(
                "record-{:016x}{:016x}",
                rand::random::<u64>(),
                rand::random::<u64>()
            ),
            conversation_id,
            staged_attachment_id: staged_id.to_string(),
            media_type: media_type.to_string(),
            mime_type: inferred_mime.clone(),
            file_name: file_name.to_string(),
            file_size_bytes: file_size,
            local_path: target_path.to_string_lossy().to_string(),
            thumbnail_path: None,
            width,
            height,
            duration_seconds: None,
            status: "staged".to_string(),
            expires_at: expires_at.clone(),
            created_at: created_at.clone(),
            claimed_at: None,
        };

        self.repository
            .insert_staged_attachment(&record)
            .map_err(|e| {
                ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
            })?;

        Ok(StagedAttachmentResponse {
            staged_attachment_id: staged_id.to_string(),
            media_type: media_type.to_string(),
            mime_type: inferred_mime,
            file_name: file_name.to_string(),
            file_size_bytes: file_size,
            width,
            height,
            duration_seconds: None,
            expires_at,
        })
    }

    pub async fn discard(&self, staged_attachment_id: &str) -> ConversationResult<()> {
        let stager = self.clone();
        let id_owned = staged_attachment_id.to_string();
        tokio::task::spawn_blocking(move || stager.discard_sync(&id_owned))
            .await
            .map_err(|e| {
                ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
            })?
    }

    fn discard_sync(&self, staged_attachment_id: &str) -> ConversationResult<()> {
        if let Ok(Some(record)) = self.repository.get_staged_attachment(staged_attachment_id) {
            let p = Path::new(&record.local_path);
            if p.exists() {
                let _ = fs::remove_file(p);
            }
        }
        self.repository
            .mark_staged_attachment_discarded(staged_attachment_id)
            .map_err(|e| {
                ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
            })?;
        Ok(())
    }

    pub async fn cleanup(&self, now: &str) -> ConversationResult<StagingCleanupReport> {
        let stager = self.clone();
        let now_owned = now.to_string();
        tokio::task::spawn_blocking(move || stager.cleanup_sync(&now_owned))
            .await
            .map_err(|e| {
                ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
            })?
    }

    fn cleanup_sync(&self, now: &str) -> ConversationResult<StagingCleanupReport> {
        let candidates = self
            .repository
            .list_staging_cleanup_candidates(now)
            .map_err(|e| {
                ConversationError::new(ConversationErrorCode::ProviderFailure, e.to_string())
            })?;

        let mut cleaned_count = 0;
        let mut cleaned_bytes = 0;

        for record in candidates {
            let p = Path::new(&record.local_path);
            if p.exists() {
                let _ = fs::remove_file(p);
            }
            cleaned_count += 1;
            cleaned_bytes += record.file_size_bytes;
        }

        Ok(StagingCleanupReport {
            cleaned_count,
            cleaned_bytes,
        })
    }
}
