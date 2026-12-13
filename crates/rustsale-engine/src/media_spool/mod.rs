//! Attachment & WhatsApp QR spool ops for `rustsale-engine` (RS-V4 #184).
//!
//! Unlocks removing `"rust": "../native"` (#190) while keeping zero base64 payloads on the
//! NDJSON stdio boundary (`ARCHITECTURE.md` §3b rule 4):
//!
//! | Op | Group | Lane | Summary |
//! |---|---|---|---|
//! | `conversationNetwork.stageAttachmentPaths` | `Effect` | `Slow` | Containment-check `<data_dir>/attachment-spool/*` (`<= 25 MiB`), stage via core, RAII-unlink temp inputs |
//! | `conversationNetwork.discardStagedAttachment` | `Effect` | `Slow` | Delegate 1-1 to `conversation::discard_conversation_staged_attachment` |
//! | `conversationNetwork.downloadAttachment` | `Effect` | `Slow` | Delegate to `conversation::download_conversation_attachment`, verify `localPath` inside `stager.root()`, strip `data:` URIs |
//! | `conversationNetwork.stagedAttachmentInfo` | `Read` | `Fast` | Resolve `stagedAttachmentId` or `localPath`, verify inside `stager.root()`, return metadata + canonical `localPath` |
//! | `conversationNetwork.whatsappQrPngPath` | `Effect` | `Fast` | Render `qrRaw` (`<= 2331 B`) to `0600` PNG in `<data_dir>/qr-spool/wa-<hash>.png` and return `{ qrPath }` |

mod containment;
mod qr;
#[cfg(test)]
mod tests;

pub use containment::{ATTACHMENT_SPOOL_DIR, MAX_STAGE_ATTACHMENT_BYTES};
pub use qr::{sweep_whatsapp_qr_spool, MAX_WA_QR_BYTES, QR_SPOOL_DIR, WA_QR_FILE_PREFIX};

use crate::core_host::CoreProvider;
use crate::dispatch::{Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};
use crate::outbox_ops::errors::{
    cannot_encode, code_number, core_unavailable, from_command_error, id_out_of_range, invalid_args,
};
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use containment::{
    detect_file_mime, is_staged_attachment_id, materialize_data_url_to_spool,
    prepare_and_sweep_attachment_spool, resolve_contained_file, validate_staged_input_file,
    SpoolFilesGuard,
};
use qr::{write_whatsapp_qr_png, WaQrSpoolTracker};
use rustsale_core::conversation::commands::{self, ConversationState};
use rustsale_core::conversation::error::ConversationErrorCode;
use rustsale_core::conversation::staging::MAX_ATTACHMENTS_PER_BATCH;
use rustsale_core::host::{AppHandle, State};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use tokio::runtime::Handle;

/// Largest row id JS holds exactly (matches `outbox_ops` and native `id64`).
const MAX_SAFE_ID: i64 = 9_007_199_254_740_992;

pub const OP_STAGE_ATTACHMENT_PATHS: &str = "conversationNetwork.stageAttachmentPaths";
pub const OP_DISCARD_STAGED_ATTACHMENT: &str = "conversationNetwork.discardStagedAttachment";
pub const OP_DOWNLOAD_ATTACHMENT: &str = "conversationNetwork.downloadAttachment";
pub const OP_STAGED_ATTACHMENT_INFO: &str = "conversationNetwork.stagedAttachmentInfo";
pub const OP_WHATSAPP_QR_PNG_PATH: &str = "conversationNetwork.whatsappQrPngPath";

#[derive(Debug, Deserialize)]
struct StageAttachmentPathsArgs {
    #[serde(alias = "conversationId")]
    conversation_id: i64,
    paths: Vec<String>,
    /// The names the user picked, one per path. Optional: without it the spool file name is used.
    #[serde(default, alias = "fileNames")]
    file_names: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct DiscardStagedAttachmentArgs {
    #[serde(alias = "stagedAttachmentId")]
    staged_attachment_id: String,
}

#[derive(Debug, Deserialize)]
struct DownloadAttachmentArgs {
    #[serde(alias = "attachmentId")]
    attachment_id: i64,
}

#[derive(Debug, Deserialize)]
struct StagedAttachmentInfoArgs {
    #[serde(default, alias = "stagedAttachmentId")]
    staged_attachment_id: Option<String>,
    #[serde(default, alias = "localPath")]
    local_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WhatsappQrPngPathArgs {
    #[serde(alias = "qrRaw")]
    qr_raw: String,
}

/// Reply of `conversationNetwork.downloadAttachment`: attachment metadata plus containment-verified
/// `localPath` inside `stager.root()` and zero inline `data:` base64 payloads.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedAttachmentReply {
    pub id: i64,
    pub media_type: String,
    pub mime_type: String,
    pub file_name: Option<String>,
    pub size_bytes: Option<u64>,
    pub local_path: Option<String>,
    pub remote_url: Option<String>,
    pub thumbnail_url: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_seconds: Option<f64>,
}

/// Reply of `conversationNetwork.stagedAttachmentInfo`: verified canonical `localPath` inside
/// `stager.root()` plus metadata so TSX can read bytes directly via NSH `fs/promises`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachmentInfoReply {
    pub staged_attachment_id: Option<String>,
    pub local_path: String,
    pub mime_type: String,
    pub file_name: Option<String>,
    pub size_bytes: u64,
}

/// Reply of `conversationNetwork.whatsappQrPngPath`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhatsappQrPngPathReply {
    pub qr_path: String,
}

/// Registers all 5 media & QR spool ops on `registry`, preparing and sweeping orphan entries
/// in `<data_dir>/attachment-spool/*` and stale `wa-*.png` files in `<data_dir>/qr-spool/*`.
///
/// Registration is atomic: if any op name is already taken, nothing is registered and
/// [`RegisterError::Duplicate`] is returned.
///
/// # Errors
/// [`RegisterError::Duplicate`] if any op name already exists in `registry`.
pub fn register(
    registry: &mut Registry,
    provider: CoreProvider,
    data_dir: &Path,
) -> Result<(), RegisterError> {
    let all_names = [
        OP_STAGE_ATTACHMENT_PATHS,
        OP_DISCARD_STAGED_ATTACHMENT,
        OP_DOWNLOAD_ATTACHMENT,
        OP_STAGED_ATTACHMENT_INFO,
        OP_WHATSAPP_QR_PNG_PATH,
    ];
    if all_names
        .iter()
        .any(|name| registry.group_of(name).is_some())
    {
        return Err(RegisterError::Duplicate);
    }

    prepare_and_sweep_attachment_spool(data_dir);
    sweep_whatsapp_qr_spool(data_dir);

    let p = CoreProvider::clone(&provider);
    registry.register(
        OP_STAGE_ATTACHMENT_PATHS,
        Group::Effect,
        Lane::Slow,
        move |ctx, args| handle_stage_attachment_paths(&p, ctx, args),
    )?;

    let p = CoreProvider::clone(&provider);
    registry.register(
        OP_DISCARD_STAGED_ATTACHMENT,
        Group::Effect,
        Lane::Slow,
        move |_ctx, args| handle_discard_staged_attachment(&p, args),
    )?;

    let p = CoreProvider::clone(&provider);
    registry.register(
        OP_DOWNLOAD_ATTACHMENT,
        Group::Effect,
        Lane::Slow,
        move |_ctx, args| handle_download_attachment(&p, args),
    )?;

    let p = CoreProvider::clone(&provider);
    registry.register(
        OP_STAGED_ATTACHMENT_INFO,
        Group::Read,
        Lane::Fast,
        move |_ctx, args| handle_staged_attachment_info(&p, args),
    )?;

    let qr_tracker = Arc::new(WaQrSpoolTracker::default());
    registry.register(
        OP_WHATSAPP_QR_PNG_PATH,
        Group::Effect,
        Lane::Fast,
        move |ctx, args| handle_whatsapp_qr_png_path(ctx, args, &qr_tracker),
    )?;

    Ok(())
}

fn resolve_core(provider: &CoreProvider) -> Result<(AppHandle, Handle), OpError> {
    provider().map_err(|detail| core_unavailable(&detail))
}

fn conversation_state(app: &AppHandle) -> Result<State<'_, ConversationState>, OpError> {
    app.state::<ConversationState>()
        .map_err(|e| core_unavailable(&e.to_string()))
}

fn parse<T: DeserializeOwned>(args: &str, op: &str) -> Result<T, OpError> {
    serde_json::from_str(args).map_err(|_| invalid_args(op))
}

fn to_json<T: Serialize>(value: &T) -> OpResult {
    serde_json::to_string(value).map_err(|_| cannot_encode())
}

fn check_id(id: i64) -> Result<i64, OpError> {
    if (0..=MAX_SAFE_ID).contains(&id) {
        Ok(id)
    } else {
        Err(id_out_of_range())
    }
}

fn is_data_url(value: &str) -> bool {
    let trimmed = value.trim_start();
    trimmed
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
}

fn handle_stage_attachment_paths(provider: &CoreProvider, ctx: &OpCtx, args_raw: &str) -> OpResult {
    let args: StageAttachmentPathsArgs = parse(args_raw, OP_STAGE_ATTACHMENT_PATHS)?;
    check_id(args.conversation_id)?;

    if args.paths.is_empty() {
        return Ok(String::from("[]"));
    }
    if args.paths.len() > MAX_ATTACHMENTS_PER_BATCH {
        return Err(OpError::Coded {
            code: code_number(ConversationErrorCode::InvalidRequest),
            message: format!("Maximum {MAX_ATTACHMENTS_PER_BATCH} attachments per batch allowed"),
        });
    }

    let mut cleanup_guard = SpoolFilesGuard::default();
    let mut validated_paths = Vec::with_capacity(args.paths.len());
    for raw_path in &args.paths {
        let verified = validate_staged_input_file(&ctx.data_dir, raw_path)?;
        let utf8 = verified
            .to_str()
            .ok_or_else(|| OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: String::from("staged attachment path is not valid UTF-8"),
            })?
            .to_owned();
        cleanup_guard.push(verified);
        validated_paths.push(utf8);
    }

    let (app, runtime) = resolve_core(provider)?;
    let state = conversation_state(&app)?;
    let staged = runtime
        .block_on(commands::stage_conversation_attachment_paths_named(
            state,
            args.conversation_id,
            validated_paths,
            args.file_names,
        ))
        .map_err(|e| from_command_error(&e))?;

    // Unlink validated temporary files in `<data_dir>/attachment-spool/` immediately now that
    // the core stager has copied them into `stager.root()`.
    drop(cleanup_guard);

    to_json(&staged)
}

fn handle_discard_staged_attachment(provider: &CoreProvider, args_raw: &str) -> OpResult {
    let args: DiscardStagedAttachmentArgs = parse(args_raw, OP_DISCARD_STAGED_ATTACHMENT)?;
    let id = args.staged_attachment_id.trim();
    if id.is_empty()
        || id.contains('\0')
        || id.contains('/')
        || id.contains('\\')
        || id.contains("..")
    {
        return Err(invalid_args(OP_DISCARD_STAGED_ATTACHMENT));
    }

    let (app, runtime) = resolve_core(provider)?;
    let state = conversation_state(&app)?;
    runtime
        .block_on(commands::discard_conversation_staged_attachment(
            state,
            id.to_owned(),
        ))
        .map_err(|e| from_command_error(&e))?;
    Ok(String::from("null"))
}

fn handle_download_attachment(provider: &CoreProvider, args_raw: &str) -> OpResult {
    let args: DownloadAttachmentArgs = parse(args_raw, OP_DOWNLOAD_ATTACHMENT)?;
    check_id(args.attachment_id)?;

    let (app, runtime) = resolve_core(provider)?;
    let state = conversation_state(&app)?;
    let spool_root = state.service.stager.root().to_path_buf();
    let resolved = runtime
        .block_on(commands::download_conversation_attachment(
            state,
            args.attachment_id,
        ))
        .map_err(|e| from_command_error(&e))?;

    let verified_local_path = match resolved.local_path.as_deref() {
        Some(raw_path) if !raw_path.trim().is_empty() => {
            let (canonical, _) = resolve_contained_file(Path::new(raw_path), &spool_root)?;
            Some(canonical.to_string_lossy().into_owned())
        }
        _ => match resolved.thumbnail_url.as_deref() {
            Some(thumb) if is_data_url(thumb) => {
                let materialized = materialize_data_url_to_spool(
                    &spool_root,
                    resolved.id,
                    thumb,
                    &resolved.mime_type,
                )?;
                Some(materialized.to_string_lossy().into_owned())
            }
            _ => None,
        },
    };

    // Never emit `data:` base64 URIs over NDJSON (`ARCHITECTURE.md` §3b rule 4).
    let safe_thumbnail_url = resolved.thumbnail_url.filter(|url| !is_data_url(url));

    let reply = DownloadedAttachmentReply {
        id: resolved.id,
        media_type: resolved.media_type,
        mime_type: resolved.mime_type,
        file_name: resolved.file_name,
        size_bytes: resolved.size_bytes,
        local_path: verified_local_path,
        remote_url: resolved.remote_url,
        thumbnail_url: safe_thumbnail_url,
        width: resolved.width,
        height: resolved.height,
        duration_seconds: resolved.duration_seconds,
    };
    to_json(&reply)
}

fn handle_staged_attachment_info(provider: &CoreProvider, args_raw: &str) -> OpResult {
    let args: StagedAttachmentInfoArgs = parse(args_raw, OP_STAGED_ATTACHMENT_INFO)?;
    let requested_id = args
        .staged_attachment_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let requested_path = args
        .local_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (app, _runtime) = resolve_core(provider)?;
    let state = conversation_state(&app)?;
    let spool_root = state.service.stager.root();

    // Accept `{ stagedAttachmentId }` or `{ localPath: "stage-..." }` via DB lookup.
    let lookup_id = requested_id
        .or_else(|| requested_path.filter(|candidate| is_staged_attachment_id(candidate)));

    if let Some(staged_id) = lookup_id {
        if staged_id.contains('\0')
            || staged_id.contains('/')
            || staged_id.contains('\\')
            || staged_id.contains("..")
        {
            return Err(invalid_args(OP_STAGED_ATTACHMENT_INFO));
        }
        let record = state
            .service
            .repository
            .get_staged_attachment(staged_id)
            .map_err(|err| {
                eprintln!("rustsale-engine: get_staged_attachment failed: {err}");
                OpError::Coded {
                    code: ERR_INTERNAL,
                    message: String::from("database error"),
                }
            })?
            .ok_or_else(|| OpError::Coded {
                code: code_number(ConversationErrorCode::NotFound),
                message: String::from("staged attachment not found"),
            })?;

        if record.status == "discarded" {
            return Err(OpError::Coded {
                code: code_number(ConversationErrorCode::NotFound),
                message: String::from("staged attachment was discarded"),
            });
        }

        let (canonical, file_size) =
            resolve_contained_file(Path::new(&record.local_path), spool_root)?;
        let reply = StagedAttachmentInfoReply {
            staged_attachment_id: Some(record.staged_attachment_id),
            local_path: canonical.to_string_lossy().into_owned(),
            mime_type: record.mime_type,
            file_name: Some(record.file_name),
            size_bytes: file_size,
        };
        return to_json(&reply);
    }

    let Some(raw_local_path) = requested_path else {
        return Err(invalid_args(OP_STAGED_ATTACHMENT_INFO));
    };

    let (canonical, file_size) = resolve_contained_file(Path::new(raw_local_path), spool_root)?;

    // If the file is a core `<stage-id>.dat` artifact, enrich metadata from the DB record when present.
    let maybe_stage_id = canonical
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| is_staged_attachment_id(stem));
    if let Some(stage_id) = maybe_stage_id {
        if let Ok(Some(record)) = state.service.repository.get_staged_attachment(stage_id) {
            let reply = StagedAttachmentInfoReply {
                staged_attachment_id: Some(record.staged_attachment_id),
                local_path: canonical.to_string_lossy().into_owned(),
                mime_type: record.mime_type,
                file_name: Some(record.file_name),
                size_bytes: file_size,
            };
            return to_json(&reply);
        }
    }

    let mime_type = detect_file_mime(&canonical);
    let file_name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned);
    let reply = StagedAttachmentInfoReply {
        staged_attachment_id: None,
        local_path: canonical.to_string_lossy().into_owned(),
        mime_type,
        file_name,
        size_bytes: file_size,
    };
    to_json(&reply)
}

fn handle_whatsapp_qr_png_path(
    ctx: &OpCtx,
    args_raw: &str,
    tracker: &WaQrSpoolTracker,
) -> OpResult {
    let args: WhatsappQrPngPathArgs = parse(args_raw, OP_WHATSAPP_QR_PNG_PATH)?;
    let qr_path = write_whatsapp_qr_png(&ctx.data_dir, &args.qr_raw, tracker)?;
    let reply = WhatsappQrPngPathReply {
        qr_path: qr_path.to_string_lossy().into_owned(),
    };
    to_json(&reply)
}
