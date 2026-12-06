//! Conversation commands that need a channel account or the network: stickers, recall,
//! reactions, forwarding, attachments, sync, WhatsApp login and group members.

use crate::error::CoreApiError;
use crate::media::{
    self, AttachmentMediaDataUrl, OpenAttachmentResult, SaveAttachmentResult, SaveSource,
    StagedImageDataUrl,
};
use crate::runtime::{
    body, checked_id64, checked_ids32, checked_ids64, checked_optional_id64, id64, limit,
    on_blocking, on_core, on_core_value, state_of,
};
use nsh_core::JsonValue;
use nsh_core::file_dialog::{OpenDialog, SaveDialog};
use nsh_core::prelude::*;
use rustsale_core::commands::{self, BatchImportGroupMembersRequest, DbState};
use rustsale_core::conversation::commands::{self as conversation, ConversationState};
use rustsale_core::conversation::types::{
    ForwardConversationMessageRequest, RecallMessageRequest, RetryConversationForwardTargetRequest,
    SetConversationReactionRequest, StageConversationClipboardImageRequest,
    StartDirectConversationRequest,
};
use std::path::{Path, PathBuf};

/// A JS number as a sticker id, refusing values a `u32` cannot hold.
fn sticker_id(value: JsonValue) -> Result<u32, CoreApiError> {
    let number = value
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0.0)
        .ok_or_else(|| {
            CoreApiError::invalid("sticker id has the wrong type: it must be a whole number")
        })?;
    if number >= 0.0 && number <= f64::from(u32::MAX) {
        Ok(number as u32)
    } else {
        Err(CoreApiError::invalid("sticker id is out of range"))
    }
}

/// Opens the native OS multi-file picker asynchronously via NSH's GTK4/portal
/// dialog, falling back to `zenity`/`kdialog` off the UI thread if the platform
/// dialog fails on a desktop session.
async fn pick_attachment_paths_native() -> Result<Vec<String>, CoreApiError> {
    let dialog = OpenDialog::files()
        .multiple(true)
        .title("Chọn tệp đính kèm");
    match pick_paths(dialog).await {
        Ok(Some(paths)) => paths
            .into_iter()
            .map(|p| {
                p.into_os_string()
                    .into_string()
                    .map_err(|_| CoreApiError::invalid("selected file path is not valid UTF-8"))
            })
            .collect(),
        Ok(None) => Ok(Vec::new()),
        Err(platform_error) if media::is_headless_dialog_error(&platform_error) => {
            Err(CoreApiError::new("unavailable", platform_error))
        }
        Err(_) => {
            on_core_value(|_h| async move { media::pick_attachment_paths_fallback().await }).await
        }
    }
}

/// Opens the native OS Save File dialog pre-filled with `suggested_name`,
/// falling back to `zenity --save` / `kdialog --getsavefilename` if the
/// platform dialog fails on a desktop session.
async fn pick_save_attachment_path(
    suggested_name: String,
) -> Result<Option<PathBuf>, CoreApiError> {
    let dialog = SaveDialog::new()
        .file_name(suggested_name.clone())
        .title("Lưu tệp đính kèm");
    match pick_save_path(dialog).await {
        Ok(path) => Ok(path),
        Err(platform_error) if media::is_headless_dialog_error(&platform_error) => {
            Err(CoreApiError::new("unavailable", platform_error))
        }
        Err(_) => {
            on_core_value(move |_h| async move { media::save_path_fallback(&suggested_name).await })
                .await
        }
    }
}

/// Conversation actions bound to a channel account: stickers, recall, reactions, forwarding,
/// attachments, history sync, WhatsApp QR and group members. Sending and sync commands need a
/// connected account; their errors carry the core's conversation code.
#[module]
pub struct ConversationNetwork;

#[module]
impl ConversationNetwork {
    /// Restarts the Zalo listener of account `providerAccountKey`.
    pub async fn restart_account(provider_account_key: String) -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::restart_conversation_account(state, provider_account_key).await?,
            )
        })
        .await
    }

    /// Opens a direct conversation from `request` (`{ channelAccountId, phoneOrExternalId,
    /// displayName?, initialMessage }`) and resolves its first message.
    pub async fn start_direct(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: StartDirectConversationRequest = body(request)?;
        request.channel_account_id = checked_id64(request.channel_account_id)?;
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::start_direct_conversation(state, request)?)
        })
        .await
    }

    /// Copies the files at `paths` into the staging area of conversation `conversationId` and
    /// resolves their metadata.
    pub async fn stage_attachment_paths(
        conversation_id: JsonValue,
        paths: Vec<String>,
    ) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::stage_conversation_attachment_paths(state, conversation, paths)
                    .await?,
            )
        })
        .await
    }

    /// Stages a clipboard image from `request` (`{ conversationId, fileName, mimeType,
    /// base64Data }`) and resolves its metadata.
    pub async fn stage_clipboard_image(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: StageConversationClipboardImageRequest = body(request)?;
        request.conversation_id = checked_id64(request.conversation_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::stage_conversation_clipboard_image(state, request).await?,
            )
        })
        .await
    }

    /// Discards staged attachment `stagedAttachmentId` and deletes its staged file.
    pub async fn discard_staged_attachment(
        staged_attachment_id: String,
    ) -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::discard_conversation_staged_attachment(state, staged_attachment_id)
                    .await?,
            )
        })
        .await
    }

    /// Searches Zalo stickers for conversation `conversationId`; `limit` absent means 20.
    pub async fn search_stickers(
        conversation_id: JsonValue,
        query: String,
        limit_: Option<f64>,
    ) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        let size = limit(limit_);
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::search_zalo_stickers(state, conversation, query, size).await?,
            )
        })
        .await
    }

    /// One Zalo sticker by id, as the chat of conversation `conversationId` sees it; `null` when
    /// Zalo has no such sticker.
    pub async fn sticker_detail(
        conversation_id: JsonValue,
        sticker: JsonValue,
    ) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        let sticker = sticker_id(sticker)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::get_zalo_sticker_detail(state, conversation, sticker).await?,
            )
        })
        .await
    }

    /// Recalls sent message `request` (`{ messageId }`) and resolves the updated message.
    pub async fn recall_message(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: RecallMessageRequest = body(request)?;
        request.message_id = checked_id64(request.message_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::recall_conversation_message(state, request).await?)
        })
        .await
    }

    /// Adds or removes reaction `request` (`{ messageId, reaction, active, count?,
    /// clientMutationId }`) on a message; resolves the mutation result.
    pub async fn set_reaction(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: SetConversationReactionRequest = body(request)?;
        request.message_id = checked_id64(request.message_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::set_conversation_reaction(state, request).await?)
        })
        .await
    }

    /// Forwards message `request` (`{ clientOperationId, sourceMessageId,
    /// targetConversationIds }`) to several conversations; resolves the operation with per-target
    /// results.
    pub async fn forward_message(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: ForwardConversationMessageRequest = body(request)?;
        request.source_message_id = checked_id64(request.source_message_id)?;
        request.target_conversation_ids = checked_ids64(request.target_conversation_ids)?;
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::forward_conversation_message(state, request)?)
        })
        .await
    }

    /// Retries one failed target of a forward from `request` (`{ clientOperationId,
    /// targetConversationId }`) and resolves that target's result.
    pub async fn retry_forward_target(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: RetryConversationForwardTargetRequest = body(request)?;
        request.target_conversation_id = checked_id64(request.target_conversation_id)?;
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::retry_conversation_forward_target(
                state, request,
            )?)
        })
        .await
    }

    /// The members of group conversation `conversationId` with their lead and categories. The
    /// name keeps the v2 `unrestricted` meaning: the group may have more than the page shows.
    pub async fn group_members(conversation_id: JsonValue) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        on_blocking(move |h| {
            let state = state_of::<DbState>(&h)?;
            Ok::<_, CoreApiError>(commands::get_group_members_unrestricted(
                state,
                conversation,
            )?)
        })
        .await
    }

    /// Imports group members from `request` (`{ conversationId, members, categoryIds,
    /// newCategoryName?, groupTitle, skipExisting? }`) as leads and resolves the counts.
    pub async fn import_group_members(request: JsonValue) -> Result<JsonValue, JsError> {
        let mut request: BatchImportGroupMembersRequest = body(request)?;
        request.conversation_id = checked_id64(request.conversation_id)?;
        request.category_ids = checked_ids32(request.category_ids)?;
        for member in &mut request.members {
            member.identity_id = checked_optional_id64(member.identity_id)?;
        }
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(commands::batch_import_group_members_to_leads(
                state, request,
            )?)
        })
        .await
    }

    /// Pulls the member profiles of group `conversationId` from the channel runtime and resolves
    /// the scan result.
    pub async fn deep_scan_group_members(conversation_id: JsonValue) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        on_core(move |h| async move {
            let db = state_of::<DbState>(&h)?;
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                commands::sync_and_deep_scan_group_members(db, state, conversation).await?,
            )
        })
        .await
    }

    /// Backfills up to five pages of the Zalo group history of `conversationId`; resolves how many
    /// messages were added.
    pub async fn sync_zalo_group_history(conversation_id: JsonValue) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::sync_zalo_group_chat_history(state, conversation).await?,
            )
        })
        .await
    }

    /// Syncs WhatsApp conversations from every connected account; resolves how many were touched.
    pub async fn sync_whatsapp_conversations() -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::sync_whatsapp_conversations(state).await?)
        })
        .await
    }

    /// Downloads attachment `attachmentId` into the local spool and resolves its record.
    pub async fn download_attachment(attachment_id: JsonValue) -> Result<JsonValue, JsError> {
        let attachment = id64(attachment_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::download_conversation_attachment(state, attachment).await?,
            )
        })
        .await
    }

    /// Starts the WhatsApp QR login attempt `attemptId`; the QR and the result arrive as
    /// `whatsapp-qr-code` and `whatsapp-login-*` events on `Host.onEvent`.
    pub async fn start_whatsapp_qr(attempt_id: String) -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::start_whatsapp_qr_login(state, attempt_id).await?)
        })
        .await
    }

    /// Cancels WhatsApp QR login attempt `attemptId` and removes its temporary session.
    pub async fn cancel_whatsapp_qr(attempt_id: String) -> Result<JsonValue, JsError> {
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::cancel_whatsapp_qr_login(state, attempt_id)?)
        })
        .await
    }

    /// Connected WhatsApp accounts with their phone number and push name.
    pub async fn whatsapp_accounts() -> Result<JsonValue, JsError> {
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::get_managed_whatsapp_accounts(state)?)
        })
        .await
    }

    /// The WhatsApp login code `qrRaw` drawn as a PNG image: `data:image/png;base64,...`, ready for
    /// `<Image src>`. Empty content rejects before anything is encoded.
    pub fn whatsapp_qr_image(qr_raw: String) -> Result<JsonValue, JsError> {
        Ok(JsonValue::String(crate::qr::png_data_url(&qr_raw)?))
    }

    /// Disconnects WhatsApp account `channelAccountId`: it stops the bot and deletes the session.
    pub async fn disconnect_whatsapp_account(
        channel_account_id: JsonValue,
    ) -> Result<JsonValue, JsError> {
        let account = id64(channel_account_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(conversation::disconnect_whatsapp_account(state, account).await?)
        })
        .await
    }

    /// Opens the OS native multi-file chooser dialog asynchronously without blocking the UI
    /// thread and resolves an array of selected absolute file paths (`[]` if cancelled).
    pub async fn pick_attachment_paths() -> Result<JsonValue, JsError> {
        let paths = pick_attachment_paths_native().await?;
        serde_json::to_value(paths)
            .map_err(|e| JsError::from(CoreApiError::internal(format!("cannot encode paths: {e}"))))
    }

    /// Opens the OS native multi-file chooser dialog and stages the selected files into
    /// conversation `conversationId`, resolving the staged attachment list (`[]` if cancelled).
    pub async fn pick_and_stage_attachments(
        conversation_id: JsonValue,
    ) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        let paths = pick_attachment_paths_native().await?;
        if paths.is_empty() {
            return Ok(JsonValue::Array(Vec::new()));
        }
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::stage_conversation_attachment_paths(state, conversation, paths)
                    .await?,
            )
        })
        .await
    }

    /// Reads an image from the OS clipboard off the UI thread and stages it into conversation
    /// `conversationId`; resolves the staged attachment metadata, or `null` if the clipboard
    /// holds no image.
    pub async fn stage_clipboard_image_from_system(
        conversation_id: JsonValue,
    ) -> Result<JsonValue, JsError> {
        let conversation = id64(conversation_id)?;
        let from_platform = match clipboard_image().await {
            Some(image) => {
                let (mime_type, base64_data, _size) =
                    media::parse_image_data_url(&image.url, media::MAX_CLIPBOARD_IMAGE_BYTES)?;
                Some((mime_type, base64_data))
            }
            None => None,
        };

        let payload = match from_platform {
            Some(found) => Some(found),
            None => {
                on_core_value(|_h| async move {
                    Ok::<_, CoreApiError>(media::read_clipboard_image_cli().await)
                })
                .await?
            }
        };

        let Some((mime_type, base64_data)) = payload else {
            return Ok(JsonValue::Null);
        };

        let request = StageConversationClipboardImageRequest {
            conversation_id: conversation,
            file_name: media::clipboard_file_name(&mime_type),
            mime_type,
            base64_data,
        };
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            Ok::<_, CoreApiError>(
                conversation::stage_conversation_clipboard_image(state, request).await?,
            )
        })
        .await
    }

    /// Resolves attachment `attachmentId` into a `data:image/...;base64,...` URL ready for NSH
    /// `<Image src>`, verifying spool path containment and a 15 MiB cap; resolves
    /// `{ dataUrl, localPath, mimeType, fileName, sizeBytes }`.
    pub async fn attachment_media_data_url(attachment_id: JsonValue) -> Result<JsonValue, JsError> {
        let attachment = id64(attachment_id)?;
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            let spool_root = state.service.stager.root().to_path_buf();
            let resolved =
                conversation::download_conversation_attachment(state, attachment).await?;

            if let Some(raw_path) = resolved.local_path {
                let fallback_mime = resolved.mime_type.clone();
                let file_name = resolved.file_name.clone();
                let (data_url, canonical_path, mime_type, size_bytes) =
                    tokio::task::spawn_blocking(move || {
                        let canonical =
                            media::resolve_contained_file(Path::new(&raw_path), &spool_root)?;
                        let (data_url, mime_type, size_bytes) = media::read_image_file_as_data_url(
                            &canonical,
                            Some(&fallback_mime),
                            media::MAX_MEDIA_DATA_URL_BYTES,
                        )?;
                        Ok::<_, CoreApiError>((
                            data_url,
                            canonical.to_string_lossy().into_owned(),
                            mime_type,
                            size_bytes,
                        ))
                    })
                    .await
                    .map_err(|e| {
                        CoreApiError::internal(format!("background media task failed: {e}"))
                    })??;
                return Ok::<_, CoreApiError>(AttachmentMediaDataUrl {
                    data_url,
                    local_path: Some(canonical_path),
                    mime_type,
                    file_name,
                    size_bytes,
                });
            }

            if let Some(thumb) = resolved
                .thumbnail_url
                .as_deref()
                .filter(|url| url.starts_with("data:"))
            {
                let (mime_type, _b64, size_bytes) =
                    media::parse_image_data_url(thumb, media::MAX_MEDIA_DATA_URL_BYTES)?;
                return Ok(AttachmentMediaDataUrl {
                    data_url: thumb.to_owned(),
                    local_path: None,
                    mime_type,
                    file_name: resolved.file_name,
                    size_bytes,
                });
            }

            Err(CoreApiError::new(
                "not_found",
                "attachment has no local media payload available",
            ))
        })
        .await
    }

    /// Reads a staged image from RustSale's staging/spool directory (by canonical spool
    /// `localPath` or `stagedAttachmentId`) and resolves `{ dataUrl, mimeType }` for composer
    /// thumbnails. Rejects any path outside the staging/spool directory.
    pub async fn read_staged_image_data_url(local_path: String) -> Result<JsonValue, JsError> {
        on_blocking(move |h| {
            let state = state_of::<ConversationState>(&h)?;
            let spool_root = state.service.stager.root();
            let candidate = if media::is_staged_attachment_id(&local_path) {
                let record = state
                    .service
                    .repository
                    .get_staged_attachment(local_path.trim())
                    .map_err(|e| CoreApiError::internal(format!("database error: {e}")))?
                    .ok_or_else(|| CoreApiError::new("not_found", "staged attachment not found"))?;
                PathBuf::from(record.local_path)
            } else {
                PathBuf::from(&local_path)
            };

            let canonical = media::resolve_contained_file(&candidate, spool_root)?;
            let (data_url, mime_type, _size) = media::read_image_file_as_data_url(
                &canonical,
                None,
                media::MAX_MEDIA_DATA_URL_BYTES,
            )?;
            Ok::<_, CoreApiError>(StagedImageDataUrl {
                data_url,
                mime_type,
            })
        })
        .await
    }

    /// Validates that `localPath` canonicalizes inside RustSale's attachment spool/staging
    /// directory and exists, then launches the OS default viewer (`xdg-open`) detached without
    /// blocking; resolves `{ opened, localPath }`.
    pub async fn open_attachment_file(local_path: String) -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            let spool_root = state.service.stager.root().to_path_buf();
            let canonical = tokio::task::spawn_blocking(move || {
                media::resolve_contained_file(Path::new(&local_path), &spool_root)
            })
            .await
            .map_err(|e| CoreApiError::internal(format!("background open task failed: {e}")))??;
            media::spawn_open_file_detached(&canonical)?;
            Ok::<_, CoreApiError>(OpenAttachmentResult {
                opened: true,
                local_path: canonical.to_string_lossy().into_owned(),
            })
        })
        .await
    }

    /// Ensures attachment `attachmentId` is downloaded, opens the OS native Save File dialog
    /// pre-filled with its filename, copies the file to the chosen destination, and resolves
    /// `{ savedPath }` (`null` if cancelled).
    pub async fn save_attachment_as(attachment_id: JsonValue) -> Result<JsonValue, JsError> {
        let attachment = id64(attachment_id)?;
        let (source, suggested_name) = on_core_value(move |h| async move {
            let state = state_of::<ConversationState>(&h)?;
            let spool_root = state.service.stager.root().to_path_buf();
            let resolved =
                conversation::download_conversation_attachment(state, attachment).await?;
            let suggested_name = media::sanitize_suggested_filename(
                resolved.file_name.as_deref(),
                attachment,
                &resolved.mime_type,
            );

            if let Some(raw_path) = resolved.local_path {
                let canonical = tokio::task::spawn_blocking(move || {
                    media::resolve_contained_file(Path::new(&raw_path), &spool_root)
                })
                .await
                .map_err(|e| {
                    CoreApiError::internal(format!("background save task failed: {e}"))
                })??;
                return Ok::<_, CoreApiError>((SaveSource::LocalFile(canonical), suggested_name));
            }

            if let Some(thumb) = resolved
                .thumbnail_url
                .as_deref()
                .filter(|url| url.starts_with("data:"))
            {
                let bytes = media::decode_data_url_bytes(thumb, media::MAX_SAVE_DATA_URL_BYTES)?;
                return Ok((SaveSource::Bytes(bytes), suggested_name));
            }

            Err(CoreApiError::new(
                "not_found",
                "attachment has no local file to save",
            ))
        })
        .await?;

        let Some(destination) = pick_save_attachment_path(suggested_name).await? else {
            return serde_json::to_value(SaveAttachmentResult { saved_path: None }).map_err(|e| {
                JsError::from(CoreApiError::internal(format!("cannot encode answer: {e}")))
            });
        };

        on_core(move |_h| async move {
            match source {
                SaveSource::LocalFile(src) => {
                    tokio::fs::copy(&src, &destination).await.map_err(|e| {
                        CoreApiError::internal(format!("failed to copy attachment: {e}"))
                    })?;
                }
                SaveSource::Bytes(bytes) => {
                    tokio::fs::write(&destination, &bytes).await.map_err(|e| {
                        CoreApiError::internal(format!("failed to write attachment: {e}"))
                    })?;
                }
            }
            Ok::<_, CoreApiError>(SaveAttachmentResult {
                saved_path: Some(destination.to_string_lossy().into_owned()),
            })
        })
        .await
    }
}
