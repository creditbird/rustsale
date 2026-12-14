use super::events::{
    ConversationEventPublisher, ConversationInvalidatedEvent, ConversationInvalidationReason,
};
use super::repository::{
    ConversationRepository, GroupMemberLeadImportRequest, GroupMemberLeadImportResult,
};
use super::types::{
    Channel, ConversationRuntimeStatus, InboxItem, NormalizedGroupSnapshot, TimelineCursor,
    TimelinePage,
};
use crate::conversation::outreach::AppliedOutreachMessage;
use anyhow::Result;
use std::sync::Arc;

use super::error::ConversationResult;
use super::quick_templates::QuickTemplateRepository;
use super::staging::ConversationAttachmentStager;
use super::types::{
    ConversationMessage, ConversationQuickTemplate, CreateConversationQuickTemplateRequest,
    DeleteConversationQuickTemplateRequest, ForwardConversationMessageRequest,
    ForwardConversationMessageResult, ListConversationQuickTemplatesRequest,
    MarkConversationQuickTemplateUsedRequest, MessageDirection, MessageStatus,
    UpdateConversationQuickTemplateRequest,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRecall {
    pub message_id: i64,
    pub conversation_id: i64,
    pub channel: Channel,
    pub provider_account_key: String,
    pub external_thread_id: String,
    pub is_group: bool,
    pub provider_message_id: String,
    pub provider_client_message_id: String,
}

#[derive(Clone)]
pub struct ConversationService {
    pub repository: Arc<ConversationRepository>,
    pub events: Arc<ConversationEventPublisher>,
    pub stager: ConversationAttachmentStager,
    pub quick_templates: QuickTemplateRepository,
}

impl ConversationService {
    pub fn new(
        repository: Arc<ConversationRepository>,
        events: Arc<ConversationEventPublisher>,
        spool_root: std::path::PathBuf,
    ) -> Self {
        let stager = ConversationAttachmentStager::new(spool_root, repository.clone());
        let quick_templates = QuickTemplateRepository::new(repository.db_path());
        Self {
            repository,
            events,
            stager,
            quick_templates,
        }
    }

    pub fn list_quick_templates(
        &self,
        request: ListConversationQuickTemplatesRequest,
    ) -> ConversationResult<Vec<ConversationQuickTemplate>> {
        if let Some(query) = request
            .search_query
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let templates = self.quick_templates.search(query, 500)?;
            if let Some(category) = request.category.as_deref().filter(|c| !c.trim().is_empty()) {
                let cat_trimmed = category.trim();
                Ok(templates
                    .into_iter()
                    .filter(|t| {
                        t.category
                            .as_deref()
                            .map(|c| c.eq_ignore_ascii_case(cat_trimmed))
                            .unwrap_or(false)
                    })
                    .collect())
            } else {
                Ok(templates)
            }
        } else {
            let templates = self.quick_templates.list(request.include_inactive)?;
            if let Some(category) = request.category.as_deref().filter(|c| !c.trim().is_empty()) {
                let cat_trimmed = category.trim();
                Ok(templates
                    .into_iter()
                    .filter(|t| {
                        t.category
                            .as_deref()
                            .map(|c| c.eq_ignore_ascii_case(cat_trimmed))
                            .unwrap_or(false)
                    })
                    .collect())
            } else {
                Ok(templates)
            }
        }
    }

    pub fn create_quick_template(
        &self,
        request: CreateConversationQuickTemplateRequest,
    ) -> ConversationResult<ConversationQuickTemplate> {
        self.quick_templates.create(request)
    }

    pub fn update_quick_template(
        &self,
        request: UpdateConversationQuickTemplateRequest,
    ) -> ConversationResult<ConversationQuickTemplate> {
        self.quick_templates.update(request)
    }

    pub fn delete_quick_template(
        &self,
        request: DeleteConversationQuickTemplateRequest,
    ) -> ConversationResult<()> {
        self.quick_templates.delete(request.id)
    }

    pub fn mark_quick_template_used(
        &self,
        request: MarkConversationQuickTemplateUsedRequest,
    ) -> ConversationResult<()> {
        self.quick_templates.mark_used(request.id).map(|_| ())
    }

    pub fn forward_conversation_message(
        &self,
        request: ForwardConversationMessageRequest,
    ) -> ConversationResult<ForwardConversationMessageResult> {
        self.repository.forward_conversation_message(&request)
    }

    pub fn get_forward_operation(
        &self,
        client_operation_id: &str,
    ) -> ConversationResult<ForwardConversationMessageResult> {
        self.repository.get_forward_operation(client_operation_id)
    }

    pub fn retry_forward_target(
        &self,
        client_operation_id: &str,
        target_conversation_id: i64,
    ) -> ConversationResult<super::types::ConversationForwardTargetResult> {
        self.repository
            .retry_forward_target(client_operation_id, target_conversation_id)
    }

    pub fn list_mention_candidates(
        &self,
        conversation_id: i64,
        source_message_id: Option<i64>,
        query: Option<&str>,
        limit: Option<usize>,
    ) -> ConversationResult<Vec<super::types::ConversationMentionCandidate>> {
        self.repository
            .list_mention_candidates(conversation_id, source_message_id, query, limit)
            .map_err(|e| e.into())
    }

    pub fn prepare_recall(&self, message_id: i64) -> Result<PreparedRecall> {
        let msg = self
            .repository
            .get_message_by_id(message_id)?
            .ok_or_else(|| anyhow::anyhow!("message {message_id} not found"))?;

        if msg.direction != MessageDirection::Outbound {
            anyhow::bail!("cannot recall inbound or system message");
        }
        if msg.status == MessageStatus::Removed {
            anyhow::bail!("message already recalled");
        }
        if msg.status == MessageStatus::Queued || msg.status == MessageStatus::Failed {
            anyhow::bail!("cannot recall queued or failed message");
        }

        let p_msg_id = msg
            .provider_message_id
            .ok_or_else(|| anyhow::anyhow!("missing provider_message_id"))?;

        let (provider_account_key, external_thread_id, is_group) =
            self.repository.lookup_message_thread_info(message_id)?;

        let cli_msg_id = msg
            .provider_client_message_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                msg.content
                    .get("cliMsgId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or(&p_msg_id)
            .to_string();

        Ok(PreparedRecall {
            message_id,
            conversation_id: msg.conversation_id,
            channel: msg.channel,
            provider_account_key,
            external_thread_id,
            is_group,
            provider_message_id: p_msg_id,
            provider_client_message_id: cli_msg_id,
        })
    }

    pub fn complete_recall(&self, message_id: i64, now: &str) -> Result<ConversationMessage> {
        self.repository.mark_message_recalled(message_id, now)?;
        self.publish_message_invalidation(message_id, ConversationInvalidationReason::Message)?;
        let msg = self
            .repository
            .get_message_by_id(message_id)?
            .ok_or_else(|| anyhow::anyhow!("message {message_id} not found"))?;
        Ok(msg)
    }

    pub fn list_inbox(&self) -> Result<Vec<InboxItem>> {
        Ok(self.repository.list_inbox()?)
    }

    /// Reaction groups of each message in `message_ids`, read straight from `message_reactions`.
    /// Messages without a live reaction are absent from the map. Used by timeline pages whose
    /// worker op does not project reactions.
    pub fn message_reaction_groups(
        &self,
        message_ids: &[i64],
    ) -> Result<std::collections::HashMap<i64, Vec<super::types::ConversationReactionGroup>>> {
        let conn = crate::db::open_db_connection(self.repository.db_path())?;
        let mut out = std::collections::HashMap::new();
        for id in message_ids {
            let groups = super::projection::load_message_reaction_groups(&conn, *id)?;
            if !groups.is_empty() {
                out.insert(*id, groups);
            }
        }
        Ok(out)
    }

    /// Marks the inbound messages behind `key` read and tells every screen: one
    /// `conversation-invalidated` event (reason `metadata`) per conversation whose unread count
    /// changed. Nothing is published when no row changed.
    pub fn mark_conversation_read(&self, key: &str) -> Result<u64> {
        let (rows, conversation_ids) = self.repository.mark_conversation_read_with_ids(key)?;
        for conversation_id in conversation_ids {
            if let Some((lead_id, channel)) = self
                .repository
                .lookup_conversation_invalidation_info(conversation_id)?
            {
                self.events.publish(ConversationInvalidatedEvent {
                    conversation_id,
                    lead_id,
                    channel,
                    reason: ConversationInvalidationReason::Metadata,
                    message_id: None,
                });
            }
        }
        Ok(rows)
    }

    pub fn get_contact_timeline(
        &self,
        lead_id: i64,
        channels: &[Channel],
        before: Option<&TimelineCursor>,
        limit: u32,
    ) -> Result<TimelinePage> {
        Ok(self
            .repository
            .get_contact_timeline(lead_id, channels, before, limit)?)
    }

    pub fn get_conversation_timeline(
        &self,
        conversation_id: i64,
        before: Option<&TimelineCursor>,
        limit: u32,
    ) -> Result<TimelinePage> {
        Ok(self
            .repository
            .get_conversation_timeline(conversation_id, before, limit)?)
    }

    pub fn get_identity_timeline(
        &self,
        identity_id: i64,
        before: Option<&TimelineCursor>,
        limit: u32,
    ) -> Result<TimelinePage> {
        Ok(self
            .repository
            .get_identity_timeline(identity_id, before, limit)?)
    }

    pub fn link_identity(&self, identity_id: i64, lead_id: i64) -> Result<()> {
        if !self.repository.identity_exists(identity_id)? {
            anyhow::bail!("identity {identity_id} not found");
        }
        if !self.repository.lead_exists(lead_id)? {
            anyhow::bail!("lead {lead_id} not found");
        }
        let conversation_id = self.repository.link_identity(identity_id, lead_id)?;
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id,
            lead_id: Some(lead_id),
            channel: Channel::Zalo,
            reason: ConversationInvalidationReason::Link,
            message_id: None,
        });
        Ok(())
    }

    pub fn import_group_members_to_leads(
        &self,
        request: &GroupMemberLeadImportRequest,
    ) -> Result<GroupMemberLeadImportResult> {
        let result = self.repository.import_group_members_to_leads(request)?;
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id: request.conversation_id,
            lead_id: None,
            channel: Channel::Zalo,
            reason: ConversationInvalidationReason::Link,
            message_id: None,
        });
        Ok(result)
    }

    pub fn unlink_identity(&self, identity_id: i64) -> Result<()> {
        let conversation_id = self.repository.unlink_identity(identity_id)?;
        if conversation_id > 0 {
            self.events.publish(ConversationInvalidatedEvent {
                conversation_id,
                lead_id: None,
                channel: Channel::Zalo,
                reason: ConversationInvalidationReason::Link,
                message_id: None,
            });
        }
        Ok(())
    }

    pub fn unlink_lead(&self, lead_id: i64) -> Result<()> {
        let conversation_id = self.repository.unlink_lead(lead_id)?;
        if conversation_id > 0 {
            self.events.publish(ConversationInvalidatedEvent {
                conversation_id,
                lead_id: Some(lead_id),
                channel: Channel::Zalo,
                reason: ConversationInvalidationReason::Link,
                message_id: None,
            });
        }
        Ok(())
    }

    pub fn relink_lead(&self, source_lead_id: i64, target_lead_id: i64) -> Result<()> {
        let conversation_id = self
            .repository
            .relink_lead(source_lead_id, target_lead_id)?;
        if conversation_id > 0 {
            self.events.publish(ConversationInvalidatedEvent {
                conversation_id,
                lead_id: Some(source_lead_id),
                channel: Channel::Zalo,
                reason: ConversationInvalidationReason::Link,
                message_id: None,
            });
            if target_lead_id != source_lead_id {
                self.events.publish(ConversationInvalidatedEvent {
                    conversation_id,
                    lead_id: Some(target_lead_id),
                    channel: Channel::Zalo,
                    reason: ConversationInvalidationReason::Link,
                    message_id: None,
                });
            }
        }
        Ok(())
    }

    pub fn delete_conversation(
        &self,
        request: &super::types::DeleteConversationRequest,
    ) -> Result<()> {
        self.repository
            .delete_conversation(request, Some(self.stager.root()))?;
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id: request.conversation_id.unwrap_or(0),
            lead_id: request.lead_id,
            channel: Channel::Zalo,
            reason: ConversationInvalidationReason::Link,
            message_id: None,
        });
        Ok(())
    }

    pub fn delete_conversations_batch(
        &self,
        requests: &[super::types::DeleteConversationRequest],
    ) -> Result<()> {
        self.repository
            .delete_conversations_batch(requests, Some(self.stager.root()))?;
        for request in requests {
            self.events.publish(ConversationInvalidatedEvent {
                conversation_id: request.conversation_id.unwrap_or(0),
                lead_id: request.lead_id,
                channel: Channel::Zalo,
                reason: ConversationInvalidationReason::Link,
                message_id: None,
            });
        }
        Ok(())
    }

    pub fn list_direct_chat_accounts(&self) -> Result<Vec<super::types::DirectChatAccount>> {
        Ok(self.repository.list_direct_chat_accounts()?)
    }

    pub fn start_direct_conversation(
        &self,
        request: &super::types::StartDirectConversationRequest,
    ) -> Result<super::types::ConversationMessage> {
        let now = crate::conversation::types::utc_now();
        let (message, delta) = self.repository.start_direct_conversation(request, &now)?;
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id: message.conversation_id,
            lead_id: None,
            channel: message.channel,
            reason: ConversationInvalidationReason::Message,
            message_id: Some(message.id),
        });
        if let Some(delta_event) = delta {
            self.events.publish_delta(delta_event);
        }
        Ok(message)
    }

    fn publish_message_invalidation(
        &self,
        message_id: i64,
        reason: ConversationInvalidationReason,
    ) -> Result<()> {
        if let Some((conversation_id, lead_id, channel)) = self
            .repository
            .lookup_message_invalidation_info(message_id)?
        {
            self.events.publish(ConversationInvalidatedEvent {
                conversation_id,
                lead_id,
                channel,
                reason,
                message_id: Some(message_id),
            });
        }
        Ok(())
    }

    pub fn resume_deltas(
        &self,
        after_sequence: u64,
        limit: Option<usize>,
    ) -> Result<Vec<crate::conversation::events::ConversationMessageDeltaEvent>> {
        Ok(self
            .repository
            .fetch_deltas_after_sequence(after_sequence, limit.unwrap_or(200))?)
    }

    pub fn get_high_water_mark(
        &self,
    ) -> Result<crate::conversation::types::ConversationHighWaterMark> {
        Ok(self.repository.get_conversation_high_water_mark()?)
    }

    pub fn apply_group_snapshot(&self, snapshot: &NormalizedGroupSnapshot) -> Result<i64> {
        let conversation_id = self.repository.apply_group_snapshot(snapshot)?;
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id,
            lead_id: None,
            channel: Channel::Zalo,
            reason: ConversationInvalidationReason::Metadata,
            message_id: None,
        });
        Ok(conversation_id)
    }

    pub fn publish_outreach_success(&self, applied: &AppliedOutreachMessage) {
        if applied.applied.duplicate {
            return;
        }
        self.events.publish(ConversationInvalidatedEvent {
            conversation_id: applied.applied.conversation_id,
            lead_id: Some(applied.lead_id),
            channel: Channel::Zalo,
            reason: ConversationInvalidationReason::Message,
            message_id: Some(applied.applied.message_id),
        });
        if let Some(delta_event) = &applied.applied.delta_event {
            self.events.publish_delta(delta_event.clone());
        } else if let Ok(Some(delta_event)) = self.repository.record_message_delta(
            applied.applied.conversation_id,
            Some(applied.lead_id),
            Channel::Zalo,
            applied.applied.message_id,
        ) {
            self.events.publish_delta(delta_event);
        }
    }

    pub fn runtime_status(&self) -> Result<ConversationRuntimeStatus> {
        Ok(self.repository.get_runtime_status()?)
    }

    pub fn enqueue_batch(
        &self,
        request: &super::types::SendConversationBatchRequest,
    ) -> Result<super::types::SendConversationBatchResult, super::error::ConversationError> {
        let now = crate::conversation::types::utc_now();
        let res = self.repository.enqueue_outbound_batch(request, &now)?;
        for msg in &res.messages {
            let _ =
                self.publish_message_invalidation(msg.id, ConversationInvalidationReason::Message);
        }
        for delta in &res.delta_events {
            self.events.publish_delta(delta.clone());
        }
        Ok(res)
    }

    /// Queues several batches atomically (all or none), then publishes the events.
    pub fn enqueue_batches(
        &self,
        requests: &[super::types::SendConversationBatchRequest],
    ) -> Result<Vec<super::types::SendConversationBatchResult>, super::error::ConversationError>
    {
        self.enqueue_batches_tracked(requests)
            .map_err(|err| err.error)
    }

    /// Queues several batches atomically (all or none), reporting which batch failed on rollback.
    pub fn enqueue_batches_tracked(
        &self,
        requests: &[super::types::SendConversationBatchRequest],
    ) -> Result<Vec<super::types::SendConversationBatchResult>, super::error::BatchEnqueueError>
    {
        let now = crate::conversation::types::utc_now();
        let results = self
            .repository
            .enqueue_outbound_batches_tracked(requests, &now)?;
        for res in &results {
            for msg in &res.messages {
                let _ = self
                    .publish_message_invalidation(msg.id, ConversationInvalidationReason::Message);
            }
            for delta in &res.delta_events {
                self.events.publish_delta(delta.clone());
            }
        }
        Ok(results)
    }

    /// Checks, without writing anything, that `request` can be queued: the conversation and the
    /// account exist, the account owns the conversation and is connected.
    pub fn check_send_target(
        &self,
        request: &super::types::SendConversationMessageRequest,
    ) -> Result<(), super::error::SendTargetError> {
        use super::error::SendTargetError;
        let db = |error: rusqlite::Error| SendTargetError::Database(error.to_string());
        let owner = self
            .repository
            .conversation_account_id(request.conversation_id)
            .map_err(db)?
            .ok_or(SendTargetError::ConversationNotFound(
                request.conversation_id,
            ))?;
        let status = self
            .repository
            .account_connection_status(request.channel_account_id)
            .map_err(db)?
            .ok_or(SendTargetError::AccountNotFound(request.channel_account_id))?;
        if owner != request.channel_account_id {
            return Err(SendTargetError::AccountMismatch {
                account_id: request.channel_account_id,
                conversation_id: request.conversation_id,
            });
        }
        // `connecting` and `degraded` still deliver; a dropped or rejected login does not.
        if matches!(status.as_str(), "disconnected" | "invalid") {
            return Err(SendTargetError::AccountUnavailable {
                account_id: request.channel_account_id,
                status,
            });
        }
        Ok(())
    }

    pub fn enqueue_message(
        &self,
        request: &super::types::SendConversationMessageRequest,
    ) -> Result<super::types::ConversationMessage, super::error::ConversationError> {
        use super::error::{ConversationError, ConversationErrorCode};
        if request.text.trim().is_empty() {
            return Err(ConversationError::new(
                ConversationErrorCode::InvalidRequest,
                "message text must not be empty",
            ));
        }
        let batch_req = super::types::SendConversationBatchRequest {
            conversation_id: request.conversation_id,
            client_batch_id: format!("msg-{}", rand::random::<u128>()),
            reply_to_message_id: request.reply_to_message_id,
            message_tag: None,
            parts: vec![super::types::ConversationSendPartRequest {
                client_part_id: "part-0".to_string(),
                content: super::types::ConversationSendPartContent::Text {
                    text: request.text.clone(),
                    mentions: Vec::new(),
                },
            }],
        };
        let res = self.enqueue_batch(&batch_req)?;
        res.messages.into_iter().next().ok_or_else(|| {
            ConversationError::new(
                ConversationErrorCode::ProviderFailure,
                "enqueue produced no message",
            )
        })
    }

    pub fn recover_startup(&self) -> Result<u64> {
        let conn = crate::db::open_db_connection(self.repository.db_path())?;
        crate::conversation::migration::migrate(&conn)?;
        let now = crate::conversation::types::utc_now();
        let reaction_repo = crate::conversation::reactions::ReactionMutationRepository::new(
            self.repository.db_path(),
        );
        let _ = reaction_repo.mark_running_delivery_unknown(&now);
        let count = self.repository.mark_running_jobs_delivery_unknown(&now)?;
        self.repository
            .cleanup_spool_files(&[], Some(self.stager.root()));
        Ok(count)
    }

    pub fn recover_outbox_startup(&self) -> Result<u64> {
        self.recover_startup()
    }

    async fn read_outbox_attachment_bytes(&self, path: &str) -> Result<Vec<u8>> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err(anyhow::anyhow!("Attachment path cannot be empty"));
        }
        let target_path = std::path::Path::new(trimmed);
        if target_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(anyhow::anyhow!(
                "Path traversal detected in attachment local_path"
            ));
        }

        let metadata = tokio::fs::symlink_metadata(target_path).await?;
        if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
            return Err(anyhow::anyhow!(
                "Attachment local_path must be a regular non-symlink file"
            ));
        }
        if metadata.len() > crate::conversation::staging::MAX_ATTACHMENT_BYTES {
            return Err(anyhow::anyhow!(
                "Attachment exceeds the 50 MiB application limit"
            ));
        }

        let bytes = tokio::fs::read(target_path).await?;
        Ok(bytes)
    }

    pub async fn process_next_messenger_outbox_job(
        &self,
        channel_account_id: i64,
        client: &dyn crate::conversation::facebook::client::FacebookGraphClient,
        page_id: &str,
        page_token: &str,
    ) -> Result<bool> {
        let now = crate::conversation::types::utc_now();
        let job = match self
            .repository
            .claim_next_outbox_job(channel_account_id, &now)?
        {
            Some(job) => job,
            None => return Ok(false),
        };

        let recipient_psid = {
            let conn_res = rusqlite::Connection::open(self.repository.db_path());
            let psid_opt = conn_res.ok().and_then(|conn| {
                conn.query_row(
                    "SELECT ci.external_id
                     FROM conversation_participants cp
                     JOIN channel_identities ci ON ci.id = cp.identity_id
                     WHERE cp.conversation_id = ?1 AND ci.channel = 'messenger' AND ci.external_id != ?2
                     ORDER BY cp.joined_at ASC
                     LIMIT 1",
                    rusqlite::params![job.conversation_id, page_id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            });

            match psid_opt {
                Some(p) if !p.trim().is_empty() => p,
                _ => {
                    if job.external_thread_id.starts_with("t_") {
                        job.external_thread_id[2..].to_string()
                    } else {
                        job.external_thread_id.clone()
                    }
                }
            }
        };

        let message_tag = job
            .content_json
            .get("messageTag")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());

        let has_attachment = job.attachment.is_some()
            || matches!(
                job.content_type.as_str(),
                "attachment" | "media" | "image" | "video" | "audio" | "file" | "document"
            );

        let send_res = if has_attachment {
            if let Some(att) = &job.attachment {
                if let Some(path) = &att.local_path {
                    match self.read_outbox_attachment_bytes(path).await {
                        Ok(bytes) => {
                            client
                                .send_messenger_attachment(
                                    page_id,
                                    page_token,
                                    &recipient_psid,
                                    bytes,
                                    att.file_name.as_deref(),
                                    Some(att.mime_type.as_str()),
                                    &att.media_type,
                                    message_tag,
                                )
                                .await
                        }
                        Err(e) => Err(anyhow::anyhow!(
                            "Failed to read attachment file at {}: {}",
                            path,
                            e
                        )),
                    }
                } else {
                    Err(anyhow::anyhow!(
                        "Missing local_path for Messenger attachment"
                    ))
                }
            } else {
                let local_path = job
                    .content_json
                    .get("local_path")
                    .or_else(|| job.content_json.get("path"))
                    .and_then(|v| v.as_str());
                if let Some(path) = local_path {
                    match self.read_outbox_attachment_bytes(path).await {
                        Ok(bytes) => {
                            let file_name = job
                                .content_json
                                .get("fileName")
                                .or_else(|| job.content_json.get("file_name"))
                                .and_then(|v| v.as_str());
                            let mime_type = job
                                .content_json
                                .get("mimeType")
                                .or_else(|| job.content_json.get("mime_type"))
                                .and_then(|v| v.as_str());
                            client
                                .send_messenger_attachment(
                                    page_id,
                                    page_token,
                                    &recipient_psid,
                                    bytes,
                                    file_name,
                                    mime_type,
                                    &job.content_type,
                                    message_tag,
                                )
                                .await
                        }
                        Err(e) => Err(anyhow::anyhow!(
                            "Failed to read attachment file at {}: {}",
                            path,
                            e
                        )),
                    }
                } else {
                    let text = job.text_content.as_deref().unwrap_or("");
                    client
                        .send_messenger_message(
                            page_id,
                            page_token,
                            &recipient_psid,
                            text,
                            message_tag,
                        )
                        .await
                }
            }
        } else {
            let text = job.text_content.as_deref().unwrap_or("");
            client
                .send_messenger_message(page_id, page_token, &recipient_psid, text, message_tag)
                .await
        };

        match send_res {
            Ok(resp) => {
                self.repository
                    .complete_outbox_job(&job.job_id, &resp.message_id, "", &now)?;
                self.publish_message_invalidation(
                    job.message_id,
                    ConversationInvalidationReason::Message,
                )?;
                Ok(true)
            }
            Err(err) => {
                let err_msg = err.to_string();
                let is_auth_failure = if let Some(meta_err) =
                    err.downcast_ref::<crate::conversation::facebook::error::MetaGraphError>()
                {
                    meta_err.is_auth_failure()
                } else {
                    let msg = err.to_string();
                    msg.contains("code 190")
                        || msg.contains("code 102")
                        || msg.contains("status 401")
                        || msg.contains("Error validating access token")
                        || msg.contains("Session has expired")
                        || msg.contains("The access token could not be decrypted")
                };

                let error_code = if is_auth_failure {
                    crate::conversation::error::ConversationErrorCode::ProviderAuth
                } else {
                    crate::conversation::error::ConversationErrorCode::ProviderFailure
                };

                self.repository
                    .fail_outbox_job(&job.job_id, error_code, &err_msg, &now)?;
                self.publish_message_invalidation(
                    job.message_id,
                    ConversationInvalidationReason::Message,
                )?;

                if is_auth_failure {
                    if let Ok(mut conn) = rusqlite::Connection::open(self.repository.db_path()) {
                        if let Ok(tx) = conn.transaction() {
                            let _ = tx.execute(
                                "UPDATE channel_accounts SET connection_status = 'invalid', last_error = ?1, updated_at = datetime('now') WHERE id = ?2",
                                rusqlite::params![err_msg, channel_account_id],
                            );
                            let _ = tx.execute(
                                "UPDATE facebook_page_tokens SET token_status = 'expired', updated_at = datetime('now') WHERE channel_account_id = ?1",
                                rusqlite::params![channel_account_id],
                            );
                            let _ = tx.commit();
                        }
                    }
                    self.events.publish(ConversationInvalidatedEvent {
                        conversation_id: job.conversation_id,
                        lead_id: None,
                        channel: Channel::Messenger,
                        reason: ConversationInvalidationReason::AccountStatus,
                        message_id: None,
                    });
                    // Circuit breaker: halt draining remaining jobs for this account
                    return Ok(false);
                }

                Ok(true)
            }
        }
    }

    pub async fn process_next_whatsapp_outbox_job(
        &self,
        channel_account_id: i64,
        client: &dyn crate::conversation::whatsapp::client::WhatsAppClient,
    ) -> Result<bool> {
        let now = crate::conversation::types::utc_now();
        let job = match self
            .repository
            .claim_next_outbox_job(channel_account_id, &now)?
        {
            Some(job) => job,
            None => return Ok(false),
        };

        // 1. Resolve recipient JID
        let recipient_jid = if job.external_thread_id.contains('@') {
            job.external_thread_id.clone()
        } else {
            crate::conversation::whatsapp::phone::phone_to_direct_jid(&job.external_thread_id)
        };

        // 2. Resolve quote reference if replying
        let quote_opt = if let Some(ref q) = job.quote {
            let stanza_id = if !q.provider_message_id.is_empty() {
                q.provider_message_id.clone()
            } else {
                q.provider_client_message_id.clone()
            };
            let participant = if !q.sender_external_id.is_empty() {
                if q.sender_external_id.contains('@') {
                    q.sender_external_id.clone()
                } else {
                    crate::conversation::whatsapp::phone::phone_to_direct_jid(&q.sender_external_id)
                }
            } else {
                recipient_jid.clone()
            };
            Some(
                crate::conversation::whatsapp::normalizer::RawWhatsAppQuote {
                    stanza_id,
                    participant_jid: participant,
                    text: Some(q.content.clone()),
                    media_type: None,
                    timestamp: Some(q.provider_timestamp_ms.to_string()),
                },
            )
        } else {
            let conn_res = rusqlite::Connection::open(self.repository.db_path());
            let parent_info = conn_res.ok().and_then(|conn| {
                conn.query_row(
                    "SELECT parent.provider_message_id, parent.provider_client_message_id, parent.text_content, parent.content_type, COALESCE(parent.sent_at, parent.ingested_at)
                     FROM messages m
                     JOIN messages parent ON parent.id = m.reply_to_message_id
                     WHERE m.id = ?1",
                    rusqlite::params![job.message_id],
                    |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?,
                        ))
                    },
                ).ok()
            });

            parent_info.map(|(p_msg_id, p_cli_id, text, content_type, occurred_at)| {
                let stanza_id = p_msg_id
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| p_cli_id.filter(|s| !s.trim().is_empty()))
                    .unwrap_or_default();
                crate::conversation::whatsapp::normalizer::RawWhatsAppQuote {
                    stanza_id,
                    participant_jid: recipient_jid.clone(),
                    text,
                    media_type: if content_type != "text" {
                        Some(content_type)
                    } else {
                        None
                    },
                    timestamp: occurred_at,
                }
            })
        };

        // 3. Dispatch based on content_type
        let dispatch_result = match job.content_type.as_str() {
            "text" | "plain_text" => {
                let text = job.text_content.as_deref().unwrap_or("");
                client
                    .send_text_message(&recipient_jid, text, quote_opt.as_ref())
                    .await
            }
            "attachment" | "media" | "image" | "video" | "audio" | "file" | "document"
            | "sticker" => {
                let media_url = job
                    .content_json
                    .get("url")
                    .or_else(|| job.content_json.get("file_url"))
                    .or_else(|| job.content_json.get("path"))
                    .or_else(|| job.content_json.get("local_path"))
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        job.attachment
                            .as_ref()
                            .and_then(|a| a.local_path.as_deref())
                    })
                    .unwrap_or("");
                let media_type = job
                    .attachment
                    .as_ref()
                    .map(|a| a.media_type.as_str())
                    .unwrap_or(match job.content_type.as_str() {
                        "attachment" => "document",
                        other => other,
                    });
                let caption = job
                    .text_content
                    .as_deref()
                    .or_else(|| job.content_json.get("caption").and_then(|v| v.as_str()));
                let file_name = job
                    .attachment
                    .as_ref()
                    .and_then(|a| a.file_name.as_deref())
                    .or_else(|| job.content_json.get("fileName").and_then(|v| v.as_str()))
                    .or_else(|| job.content_json.get("file_name").and_then(|v| v.as_str()));
                let mime_type = job
                    .attachment
                    .as_ref()
                    .map(|a| a.mime_type.as_str())
                    .or_else(|| job.content_json.get("mimeType").and_then(|v| v.as_str()))
                    .or_else(|| job.content_json.get("mime_type").and_then(|v| v.as_str()));
                client
                    .send_media_message(
                        &recipient_jid,
                        media_type,
                        media_url,
                        caption,
                        quote_opt.as_ref(),
                        file_name,
                        mime_type,
                    )
                    .await
            }
            "reaction" => {
                let emoji_raw = job
                    .content_json
                    .get("emoji")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let emoji = crate::conversation::types::normalize_reaction_emoji(emoji_raw);
                let target_msg_id = job
                    .content_json
                    .get("target_message_id")
                    .or_else(|| job.content_json.get("targetMessageId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&job.external_thread_id);
                let target_sender = job
                    .content_json
                    .get("target_sender_jid")
                    .or_else(|| job.content_json.get("targetSenderJid"))
                    .and_then(|v| v.as_str());
                let target_is_from_me = job
                    .content_json
                    .get("target_is_from_me")
                    .or_else(|| job.content_json.get("targetIsFromMe"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                match client
                    .send_reaction(
                        &recipient_jid,
                        target_msg_id,
                        target_sender,
                        emoji,
                        target_is_from_me,
                    )
                    .await
                {
                    Ok(()) => Ok(
                        crate::conversation::whatsapp::client::WhatsAppSendResponse {
                            provider_message_id: format!("react-{}", job.job_id),
                            timestamp: Some(now.clone()),
                            media_metadata: None,
                        },
                    ),
                    Err(e) => Err(e),
                }
            }
            "forward" => {
                let fwd_text = job
                    .content_json
                    .get("text")
                    .and_then(|v| v.as_str())
                    .or(job.text_content.as_deref())
                    .unwrap_or("");
                let is_media = job
                    .content_json
                    .get("mediaType")
                    .or_else(|| job.content_json.get("media_type"))
                    .is_some();
                if is_media {
                    let media_type = job
                        .content_json
                        .get("mediaType")
                        .or_else(|| job.content_json.get("media_type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("image");
                    let media_url = job
                        .content_json
                        .get("url")
                        .or_else(|| job.content_json.get("file_url"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let caption = job
                        .content_json
                        .get("caption")
                        .and_then(|v| v.as_str())
                        .or(job.text_content.as_deref());
                    let file_name = job
                        .attachment
                        .as_ref()
                        .and_then(|a| a.file_name.as_deref())
                        .or_else(|| job.content_json.get("fileName").and_then(|v| v.as_str()))
                        .or_else(|| job.content_json.get("file_name").and_then(|v| v.as_str()));
                    let mime_type = job
                        .attachment
                        .as_ref()
                        .map(|a| a.mime_type.as_str())
                        .or_else(|| job.content_json.get("mimeType").and_then(|v| v.as_str()))
                        .or_else(|| job.content_json.get("mime_type").and_then(|v| v.as_str()));
                    client
                        .send_media_message(
                            &recipient_jid,
                            media_type,
                            media_url,
                            caption,
                            None,
                            file_name,
                            mime_type,
                        )
                        .await
                } else {
                    client
                        .send_text_message(&recipient_jid, fwd_text, None)
                        .await
                }
            }
            _ => {
                if let Some(ref text) = job.text_content {
                    client
                        .send_text_message(&recipient_jid, text, quote_opt.as_ref())
                        .await
                } else {
                    Err(anyhow::anyhow!(
                        "Unsupported content type for WhatsApp: {}",
                        job.content_type
                    ))
                }
            }
        };

        match dispatch_result {
            Ok(send_res) => {
                if let Some(ref meta) = send_res.media_metadata {
                    if let Ok(conn) = crate::db::open_db_connection(self.repository.db_path()) {
                        let meta_json = serde_json::json!({
                            "direct_path": meta.direct_path,
                            "media_key": meta.media_key,
                            "file_sha256": meta.file_sha256,
                            "file_enc_sha256": meta.file_enc_sha256,
                            "file_length": meta.file_length,
                        })
                        .to_string();

                        let _ = conn.execute(
                            "UPDATE message_attachments
                             SET remote_url = COALESCE(remote_url, ?1),
                                 metadata_json = ?2
                             WHERE message_id = ?3",
                            rusqlite::params![meta.url, meta_json, job.message_id],
                        );
                    }
                }

                self.repository.complete_outbox_job(
                    &job.job_id,
                    &send_res.provider_message_id,
                    &job.provider_client_message_id,
                    &now,
                )?;
                self.publish_message_invalidation(
                    job.message_id,
                    ConversationInvalidationReason::Message,
                )?;
                Ok(true)
            }
            Err(err) => {
                let err_msg = err.to_string();
                let error_kind =
                    crate::conversation::whatsapp::client::categorize_whatsapp_error(err.as_ref());

                match error_kind {
                    crate::conversation::whatsapp::client::WhatsAppErrorKind::AuthFailure => {
                        self.repository.fail_outbox_job(
                            &job.job_id,
                            crate::conversation::error::ConversationErrorCode::ProviderAuth,
                            &err_msg,
                            &now,
                        )?;
                        self.publish_message_invalidation(
                            job.message_id,
                            ConversationInvalidationReason::Message,
                        )?;

                        if let Ok(mut conn) = rusqlite::Connection::open(self.repository.db_path())
                        {
                            if let Ok(tx) = conn.transaction() {
                                let _ = tx.execute(
                                    "UPDATE channel_accounts SET connection_status = 'invalid', last_error = ?1, updated_at = datetime('now') WHERE id = ?2",
                                    rusqlite::params![err_msg, channel_account_id],
                                );
                                let _ = tx.execute(
                                    "UPDATE whatsapp_sessions SET is_valid = 0, last_error = ?1, updated_at = datetime('now') WHERE channel_account_id = ?2",
                                    rusqlite::params![err_msg, channel_account_id],
                                );
                                let _ = tx.commit();
                            }
                        }

                        self.events.publish(ConversationInvalidatedEvent {
                            conversation_id: job.conversation_id,
                            lead_id: None,
                            channel: Channel::WhatsApp,
                            reason: ConversationInvalidationReason::AccountStatus,
                            message_id: None,
                        });

                        // Halt queue drain on auth failure
                        Ok(false)
                    }
                    crate::conversation::whatsapp::client::WhatsAppErrorKind::InvalidRecipient => {
                        self.repository.fail_outbox_job(
                            &job.job_id,
                            crate::conversation::error::ConversationErrorCode::ProviderFailure,
                            &err_msg,
                            &now,
                        )?;
                        self.publish_message_invalidation(
                            job.message_id,
                            ConversationInvalidationReason::Message,
                        )?;

                        // Add to suppression list if valid phone extracted
                        if let Some(phone) =
                            crate::conversation::whatsapp::phone::jid_to_phone(&recipient_jid)
                        {
                            if let Ok(conn) = rusqlite::Connection::open(self.repository.db_path())
                            {
                                let _ = conn.execute(
                                    "INSERT OR IGNORE INTO contact_suppression_list (channel, phone_or_email, reason, source, created_at)
                                     VALUES ('whatsapp', ?1, 'invalid_number', 'dispatch_error', ?2)",
                                    rusqlite::params![phone, now],
                                );
                            }
                        }

                        Ok(true)
                    }
                    crate::conversation::whatsapp::client::WhatsAppErrorKind::AmbiguousTimeout => {
                        self.repository.fail_outbox_job(
                            &job.job_id,
                            crate::conversation::error::ConversationErrorCode::DeliveryUnknown,
                            &err_msg,
                            &now,
                        )?;
                        self.publish_message_invalidation(
                            job.message_id,
                            ConversationInvalidationReason::Message,
                        )?;
                        Ok(true)
                    }
                    crate::conversation::whatsapp::client::WhatsAppErrorKind::RateLimited
                    | crate::conversation::whatsapp::client::WhatsAppErrorKind::NetworkTransient => {
                        if job.attempt_count < 3 {
                            let backoff_secs = 5 * (2_i64.pow(job.attempt_count));
                            let retry_dt =
                                chrono::Utc::now() + chrono::Duration::seconds(backoff_secs);
                            let retry_at = retry_dt.to_rfc3339();

                            self.repository.schedule_outbox_retry(
                                &job.job_id,
                                &retry_at,
                                crate::conversation::error::ConversationErrorCode::ProviderFailure,
                                &err_msg,
                                &now,
                            )?;
                        } else {
                            self.repository.fail_outbox_job(
                                &job.job_id,
                                crate::conversation::error::ConversationErrorCode::ProviderFailure,
                                &format!("Max retries exceeded: {}", err_msg),
                                &now,
                            )?;
                        }
                        self.publish_message_invalidation(
                            job.message_id,
                            ConversationInvalidationReason::Message,
                        )?;
                        Ok(true)
                    }
                    crate::conversation::whatsapp::client::WhatsAppErrorKind::Permanent => {
                        self.repository.fail_outbox_job(
                            &job.job_id,
                            crate::conversation::error::ConversationErrorCode::ProviderFailure,
                            &err_msg,
                            &now,
                        )?;
                        self.publish_message_invalidation(
                            job.message_id,
                            ConversationInvalidationReason::Message,
                        )?;
                        Ok(true)
                    }
                }
            }
        }
    }

    pub async fn set_whatsapp_conversation_reaction(
        &self,
        request: &super::types::SetConversationReactionRequest,
        client: &dyn crate::conversation::whatsapp::client::WhatsAppClient,
    ) -> ConversationResult<super::types::ConversationReactionMutationResult> {
        use super::error::{ConversationError, ConversationErrorCode};
        use super::projection::load_message_reaction_groups;
        use super::reactions::ReactionMutationRepository;
        use super::types::{
            ConversationCapabilities, ConversationReactionCode, ConversationReactionMutationResult,
            ReactionMutationStatus,
        };
        use crate::db::open_db_connection;
        use rusqlite::OptionalExtension;

        let msg = match self.repository.get_message_by_id(request.message_id)? {
            Some(m) => m,
            None => {
                return Err(ConversationError::new(
                    ConversationErrorCode::InvalidRequest,
                    format!("Message {} not found", request.message_id),
                ));
            }
        };

        let (_provider_account_key, external_thread_id, is_group) = self
            .repository
            .lookup_message_thread_info(request.message_id)?;

        let conn = open_db_connection(self.repository.db_path())?;
        let (capabilities_json, self_external_id_opt): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT capabilities_json, self_external_id FROM channel_accounts WHERE id = ?1",
                rusqlite::params![msg.channel_account_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .unwrap_or((None, None));

        let capabilities = capabilities_json
            .as_deref()
            .filter(|s| !s.trim().is_empty() && s.trim() != "{}")
            .map(ConversationCapabilities::from_json)
            .unwrap_or_else(ConversationCapabilities::whatsapp);

        let is_custom_or_supported = capabilities.reactions.supported.contains(&request.reaction)
            || matches!(request.reaction, ConversationReactionCode::Custom(_));
        if !capabilities.supports_reactions
            || !capabilities.reactions.write
            || (!capabilities.reactions.supported.is_empty() && !is_custom_or_supported)
        {
            return Err(ConversationError::new(
                ConversationErrorCode::ReactionNotSupported,
                format!(
                    "Reactions not supported for channel {}",
                    msg.channel.as_str()
                ),
            ));
        }

        let self_external_id = self_external_id_opt
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "me".to_string());

        let reaction_mutations = ReactionMutationRepository::new(self.repository.db_path());
        let mutation = reaction_mutations.begin(request, msg.channel_account_id)?;

        if mutation.is_existing {
            let read_conn = open_db_connection(self.repository.db_path())?;
            let groups = load_message_reaction_groups(&read_conn, request.message_id)?;
            let status = match mutation.status.as_str() {
                "running" => ReactionMutationStatus::Running,
                "succeeded" => ReactionMutationStatus::Succeeded,
                "failed" => ReactionMutationStatus::Failed,
                _ => ReactionMutationStatus::DeliveryUnknown,
            };
            return Ok(ConversationReactionMutationResult {
                client_mutation_id: mutation.client_mutation_id,
                message_id: request.message_id,
                reaction: request.reaction.clone(),
                requested_active: request.active,
                status,
                reactions: groups,
                error_code: mutation.error_code,
                error_message: mutation.error_message,
            });
        }

        let provider_message_id = match msg
            .provider_message_id
            .clone()
            .filter(|s| !s.trim().is_empty())
        {
            Some(id) => id,
            None => {
                return Err(ConversationError::new(
                    ConversationErrorCode::ReactionNotSupported,
                    format!(
                        "Message {} is missing provider message ID",
                        request.message_id
                    ),
                ));
            }
        };

        let emoji_str = if request.active {
            request.reaction.to_emoji_glyph()
        } else {
            ""
        };

        let chat_jid = if external_thread_id.contains('@') {
            external_thread_id.clone()
        } else {
            crate::conversation::whatsapp::phone::phone_to_direct_jid(&external_thread_id)
        };

        let is_from_me = msg.direction == crate::conversation::types::MessageDirection::Outbound;

        let sender_jid = if is_group && !is_from_me {
            let ext_id_opt = msg.sender_identity_id.and_then(|id| {
                let conn = open_db_connection(self.repository.db_path()).ok()?;
                conn.query_row(
                    "SELECT external_id FROM channel_identities WHERE id = ?1",
                    rusqlite::params![id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            });
            ext_id_opt.map(|ext_id| {
                if ext_id.contains('@') {
                    ext_id
                } else {
                    crate::conversation::whatsapp::phone::phone_to_direct_jid(&ext_id)
                }
            })
        } else {
            None
        };

        let send_res = client
            .send_reaction(
                &chat_jid,
                &provider_message_id,
                sender_jid.as_deref(),
                emoji_str,
                is_from_me,
            )
            .await;

        match send_res {
            Ok(_) => {
                let now = crate::conversation::types::utc_now();
                let groups = reaction_mutations.succeed_single_active(
                    &mutation.client_mutation_id,
                    &self_external_id,
                    &now,
                )?;
                self.publish_message_invalidation(
                    request.message_id,
                    super::events::ConversationInvalidationReason::Reaction,
                )?;
                Ok(ConversationReactionMutationResult {
                    client_mutation_id: mutation.client_mutation_id,
                    message_id: request.message_id,
                    reaction: request.reaction.clone(),
                    requested_active: request.active,
                    status: ReactionMutationStatus::Succeeded,
                    reactions: groups,
                    error_code: None,
                    error_message: None,
                })
            }
            Err(e) => {
                let err_msg = e.to_string();
                reaction_mutations.fail(
                    &mutation.client_mutation_id,
                    "provider_failure",
                    &err_msg,
                    false,
                )?;
                let read_conn = open_db_connection(self.repository.db_path())?;
                let groups = load_message_reaction_groups(&read_conn, request.message_id)?;
                Ok(ConversationReactionMutationResult {
                    client_mutation_id: mutation.client_mutation_id,
                    message_id: request.message_id,
                    reaction: request.reaction.clone(),
                    requested_active: request.active,
                    status: ReactionMutationStatus::Failed,
                    reactions: groups,
                    error_code: Some("provider_failure".to_string()),
                    error_message: Some(err_msg),
                })
            }
        }
    }

    pub fn pin_message(
        &self,
        conversation_id: i64,
        message_id: i64,
        pinned_by: Option<&str>,
    ) -> Result<crate::conversation::types::PinnedMessage> {
        Ok(self
            .repository
            .pin_message(conversation_id, message_id, pinned_by)?)
    }

    pub fn unpin_message(&self, conversation_id: i64, message_id: i64) -> Result<()> {
        Ok(self.repository.unpin_message(conversation_id, message_id)?)
    }

    pub fn list_pinned_messages(
        &self,
        conversation_id: i64,
    ) -> Result<Vec<crate::conversation::types::PinnedMessage>> {
        Ok(self.repository.list_pinned_messages(conversation_id)?)
    }
}
