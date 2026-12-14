use std::sync::Arc;
use tokio::sync::broadcast;

use crate::conversation::events::ConversationEventPublisher;
use crate::conversation::migration::migrate;
use crate::conversation::repository::{
    ConversationRepository, NormalizedIdentity, NormalizedMessage,
};
use crate::conversation::service::ConversationService;
use crate::conversation::types::{
    utc_now, Channel, ConversationCapabilities, ForwardConversationMessageRequest,
    ForwardTargetStatus, MessageDirection, MessageStatus, SendConversationMessageRequest,
};
use crate::db::open_db_connection;

pub struct ServiceHarness {
    pub db_path: String,
    pub repository: Arc<ConversationRepository>,
    pub service: Arc<ConversationService>,
    pub events: Arc<ConversationEventPublisher>,
    _clean_path: std::path::PathBuf,
}

impl Default for ServiceHarness {
    fn default() -> Self {
        Self::new()
    }
}

impl ServiceHarness {
    pub fn new() -> Self {
        let clean_path = std::env::temp_dir().join(format!(
            "rustsale-service-test-{}.db",
            rand::random::<u64>()
        ));
        let db_path = clean_path.to_str().unwrap().to_string();

        let conn = crate::db::init_db(&db_path).unwrap();
        migrate(&conn).unwrap();

        // 1. Enabled Zalo channel account (id=1)
        conn.execute(
            "INSERT INTO channel_accounts
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (1, 'zalo', 'imei-1', 'Sale 01', 1, 'connected', '{}', '2026-07-31T00:00:00.000Z', '2026-07-31T00:00:00.000Z')",
            [],
        )
        .unwrap();

        // 2. Identity (id=1)
        conn.execute(
            "INSERT INTO channel_identities
             (id, lead_id, channel, identity_namespace, external_id, display_name, link_source, created_at, updated_at)
             VALUES (1, NULL, 'zalo', 'zalo_uid', 'user-1', 'Customer 1', 'unlinked', '2026-07-31T00:00:00.000Z', '2026-07-31T00:00:00.000Z')",
            [],
        )
        .unwrap();

        // 3. Direct conversation (id=1) linked to channel_account_id=1
        conn.execute(
            "INSERT INTO channel_conversations
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (1, 1, 'user-1', 'direct', 'Customer 1', 'active', '2026-07-31T00:00:00.000Z', '2026-07-31T00:00:00.000Z')",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO conversation_participants
             (conversation_id, identity_id, participant_role, joined_at)
             VALUES (1, 1, 'member', '2026-07-31T00:00:00.000Z')",
            [],
        )
        .unwrap();

        let repository = Arc::new(ConversationRepository::new(db_path.clone()));
        let events = Arc::new(ConversationEventPublisher::new(100));
        let spool_root = std::path::Path::new(&db_path)
            .parent()
            .unwrap()
            .join("spool-service");
        let service = Arc::new(ConversationService::new(
            repository.clone(),
            events.clone(),
            spool_root,
        ));

        Self {
            db_path,
            repository,
            service,
            events,
            _clean_path: clean_path,
        }
    }

    pub fn direct_send_request(&self, text: &str) -> SendConversationMessageRequest {
        SendConversationMessageRequest {
            conversation_id: 1,
            channel_account_id: 1,
            text: text.to_string(),
            reply_to_message_id: None,
        }
    }

    pub fn open_conn(&self) -> rusqlite::Connection {
        open_db_connection(&self.db_path).unwrap()
    }

    pub fn seed_zalo_account(
        &self,
        provider_account_key: &str,
        caps: Option<ConversationCapabilities>,
    ) -> i64 {
        let conn = self.open_conn();
        let now = utc_now();
        let caps_json =
            serde_json::to_string(&caps.unwrap_or_else(ConversationCapabilities::zalo_phase_one))
                .unwrap();
        conn.query_row(
            "INSERT INTO channel_accounts
             (channel, provider_account_key, connection_status, capabilities_json, created_at, updated_at)
             VALUES ('zalo', ?1, 'connected', ?2, ?3, ?3)
             RETURNING id",
            rusqlite::params![provider_account_key, caps_json, now],
            |row| row.get(0),
        )
        .unwrap()
    }

    pub fn seed_conversation(&self, account_id: i64, thread_id: &str) -> i64 {
        let conn = self.open_conn();
        let now = utc_now();
        conn.query_row(
            "INSERT INTO channel_conversations
             (channel_account_id, external_thread_id, kind, title, status, last_synced_at, created_at, updated_at)
             VALUES (?1, ?2, 'direct', ?3, 'active', ?4, ?4, ?4)
             RETURNING id",
            rusqlite::params![account_id, thread_id, thread_id, now],
            |row| row.get(0),
        )
        .unwrap()
    }

    pub fn seed_source_message(
        &self,
        conversation_id: i64,
        provider_message_id: Option<&str>,
        provider_client_message_id: Option<&str>,
    ) -> i64 {
        let conn = self.open_conn();
        let now = utc_now();
        conn.query_row(
            "INSERT INTO messages
             (conversation_id, sender_identity_id, direction, provider_message_id, provider_client_message_id,
              local_request_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp,
              ingested_at, sent_at, edited_at, removed_at, status, error_code, error_message, reply_to_message_id,
              send_batch_id, batch_index)
             VALUES (?1, NULL, 'inbound', ?2, ?3, NULL, 'text', 'Hello World', '{\"text\":\"Hello World\"}', NULL, ?4, ?4, NULL, NULL, NULL, 'sent', NULL, NULL, NULL, NULL, 0)
             RETURNING id",
            rusqlite::params![conversation_id, provider_message_id, provider_client_message_id, now],
            |row| row.get(0),
        )
        .unwrap()
    }

    pub fn scalar(&self, sql: &str) -> i64 {
        let conn = open_db_connection(&self.db_path).unwrap();
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    pub fn message_status(&self, message_id: i64) -> MessageStatus {
        let conn = open_db_connection(&self.db_path).unwrap();
        let status_str: String = conn
            .query_row(
                "SELECT status FROM messages WHERE id = ?1",
                [message_id],
                |row| row.get(0),
            )
            .unwrap();
        MessageStatus::from_str(&status_str).unwrap()
    }

    pub fn provider_message_id(&self, message_id: i64) -> Option<String> {
        let conn = open_db_connection(&self.db_path).unwrap();
        conn.query_row(
            "SELECT provider_message_id FROM messages WHERE id = ?1",
            [message_id],
            |row| row.get(0),
        )
        .unwrap()
    }

    pub fn outbox_status_for_message(&self, message_id: i64) -> String {
        let conn = open_db_connection(&self.db_path).unwrap();
        conn.query_row(
            "SELECT status FROM message_outbox_jobs WHERE message_id = ?1",
            [message_id],
            |row| row.get(0),
        )
        .unwrap()
    }

    pub fn mark_job_running(&self, message_id: i64) {
        let conn = open_db_connection(&self.db_path).unwrap();
        conn.execute(
            "UPDATE message_outbox_jobs SET status = 'running' WHERE message_id = ?1",
            [message_id],
        )
        .unwrap();
    }

    pub fn pending_job_count(&self) -> i64 {
        let conn = open_db_connection(&self.db_path).unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM message_outbox_jobs WHERE status = 'pending'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }
}

impl Drop for ServiceHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self._clean_path);
    }
}

#[test]
fn enqueue_outbound_message_and_job_are_one_transaction() {
    let harness = ServiceHarness::new();
    let request = harness.direct_send_request("hello");
    let message = harness.service.enqueue_message(&request).unwrap();

    assert_eq!(message.status, MessageStatus::Queued);
    assert_eq!(harness.scalar("SELECT COUNT(*) FROM messages"), 1);
    assert_eq!(
        harness.scalar("SELECT COUNT(*) FROM message_outbox_jobs"),
        1
    );
}

#[test]
fn startup_marks_running_job_delivery_unknown_without_requeue() {
    let harness = ServiceHarness::new();
    let request = harness.direct_send_request("hello");
    let message = harness.service.enqueue_message(&request).unwrap();
    harness.mark_job_running(message.id);

    assert_eq!(harness.service.recover_outbox_startup().unwrap(), 1);
    assert_eq!(harness.message_status(message.id), MessageStatus::Failed);
    assert_eq!(harness.outbox_status_for_message(message.id), "failed");
    assert_eq!(harness.pending_job_count(), 0);
}

#[tokio::test]
async fn publish_outreach_success_emits_event_when_not_duplicate() {
    let harness = ServiceHarness::new();
    let mut rx = harness.events.subscribe();

    let applied = crate::conversation::outreach::AppliedOutreachMessage {
        applied: crate::conversation::repository::AppliedMessage {
            channel_account_id: 1,
            identity_id: Some(1),
            conversation_id: 10,
            message_id: 100,
            duplicate: false,
            replayed_reaction_count: 0,
            delta_event: None,
        },
        lead_id: 42,
    };

    harness.service.publish_outreach_success(&applied);

    let event = rx.recv().await.unwrap();
    assert_eq!(event.conversation_id, applied.applied.conversation_id);
    assert_eq!(event.lead_id, Some(applied.lead_id));
    assert_eq!(event.channel, crate::conversation::types::Channel::Zalo);
    assert_eq!(
        event.reason,
        crate::conversation::events::ConversationInvalidationReason::Message
    );
    assert_eq!(event.message_id, Some(applied.applied.message_id));
}

#[tokio::test]
async fn publish_outreach_success_skips_duplicate() {
    let harness = ServiceHarness::new();
    let mut rx = harness.events.subscribe();

    let applied = crate::conversation::outreach::AppliedOutreachMessage {
        applied: crate::conversation::repository::AppliedMessage {
            channel_account_id: 1,
            identity_id: Some(1),
            conversation_id: 10,
            message_id: 100,
            duplicate: true,
            replayed_reaction_count: 0,
            delta_event: None,
        },
        lead_id: 42,
    };

    harness.service.publish_outreach_success(&applied);

    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn monotonic_checkpoint_prevents_cursor_regression_from_older_or_out_of_order_events() {
    let harness = ServiceHarness::new();
    let account_id = harness
        .service
        .repository
        .set_account_status(
            "imei-mono",
            crate::conversation::types::AccountConnectionStatus::Connected,
            None,
        )
        .unwrap();

    // 1. Ingest newer event (2026-07-31T10:00:00.000Z) with cursor msg-newer
    harness
        .service
        .repository
        .update_checkpoint(
            account_id,
            "direct_messages",
            Some("msg-newer"),
            Some("2026-07-31T10:00:00.000Z"),
            None,
        )
        .unwrap();

    let detail_1 = harness
        .service
        .repository
        .get_checkpoint_detail(account_id, "direct_messages")
        .unwrap()
        .unwrap();
    assert_eq!(detail_1.cursor, Some("msg-newer".to_string()));
    assert_eq!(
        detail_1.last_event_at,
        Some("2026-07-31T10:00:00.000Z".to_string())
    );

    // 2. Ingest older event (2026-07-31T09:00:00.000Z) with cursor msg-older
    harness
        .service
        .repository
        .update_checkpoint(
            account_id,
            "direct_messages",
            Some("msg-older"),
            Some("2026-07-31T09:00:00.000Z"),
            None,
        )
        .unwrap();

    // Checkpoint MUST keep msg-newer and 10:00:00 timestamp
    let detail_2 = harness
        .service
        .repository
        .get_checkpoint_detail(account_id, "direct_messages")
        .unwrap()
        .unwrap();
    assert_eq!(detail_2.cursor, Some("msg-newer".to_string()));
    assert_eq!(
        detail_2.last_event_at,
        Some("2026-07-31T10:00:00.000Z".to_string())
    );
}

#[test]
fn direct_conversation_mentions_rejected_with_typed_error() {
    use crate::conversation::error::ConversationErrorCode;
    use crate::conversation::types::{
        ConversationMentionInput, ConversationSendPartContent, ConversationSendPartRequest,
        SendConversationBatchRequest,
    };

    let harness = ServiceHarness::new();
    let conn = open_db_connection(&harness.db_path).unwrap();

    conn.execute(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, created_at, updated_at)
         VALUES (20, 'zalo', 'acc-20', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z')",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
         VALUES (600, 20, 'direct-user-1', 'direct', 'Direct Chat', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z')",
        [],
    )
    .unwrap();

    let batch_req = SendConversationBatchRequest {
        conversation_id: 600,
        client_batch_id: "batch-direct-mention".into(),
        reply_to_message_id: None,
        parts: vec![ConversationSendPartRequest {
            client_part_id: "part-0".into(),
            content: ConversationSendPartContent::Text {
                text: "@User hello".to_string(),
                mentions: vec![ConversationMentionInput {
                    pos: 0,
                    len: 5,
                    target_identity_id: Some(999),
                    is_all: false,
                }],
            },
        }],
        message_tag: None,
    };

    let err = harness.service.enqueue_batch(&batch_req).unwrap_err();
    assert_eq!(
        err.code,
        ConversationErrorCode::MentionDirectConversationUnsupported
    );
}

#[tokio::test]
async fn forward_conversation_message_service_delegates_to_repository() {
    use crate::conversation::commands_test::direct_message;
    use crate::conversation::types::{
        ConversationCapabilities, ForwardConversationMessageRequest, ForwardOperationStatus,
    };
    use crate::db::open_db_connection;

    let harness = ServiceHarness::new();
    let conn = open_db_connection(&harness.db_path).unwrap();
    let caps_json = serde_json::to_string(&ConversationCapabilities::zalo_phase_one()).unwrap();
    conn.execute(
        "INSERT INTO channel_accounts (channel, provider_account_key, connection_status, capabilities_json, created_at, updated_at)
         VALUES ('zalo', 'imei-a', 'connected', ?1, '2026-08-02T10:00:00Z', '2026-08-02T10:00:00Z')",
        [caps_json],
    )
    .unwrap();

    let applied1 = harness
        .repository
        .apply_normalized_message(&direct_message("imei-a", "msg-svc-fwd-src"))
        .unwrap();

    let applied2 = harness
        .repository
        .apply_normalized_message(&direct_message("imei-a", "msg-svc-fwd-target"))
        .unwrap();

    let req = ForwardConversationMessageRequest {
        client_operation_id: "op-svc-fwd-1".to_string(),
        source_message_id: applied1.message_id,
        target_conversation_ids: vec![applied2.conversation_id],
    };

    let res = harness.service.forward_conversation_message(req).unwrap();
    assert_eq!(res.status, ForwardOperationStatus::Queued);
    assert_eq!(res.targets.len(), 1);
}

#[tokio::test]
async fn forward_echo_updates_queued_target_without_duplicate() {
    let harness = ServiceHarness::new();
    let account_id = harness.seed_zalo_account("acc-worker-3", None);
    let conv_src = harness.seed_conversation(account_id, "thread-src-w3");
    let conv_t1 = harness.seed_conversation(account_id, "thread-target-w3");
    let src_msg_id =
        harness.seed_source_message(conv_src, Some("src-pmsg-w3"), Some("src-pcli-w3"));

    let req = ForwardConversationMessageRequest {
        client_operation_id: "op-worker-3".to_string(),
        source_message_id: src_msg_id,
        target_conversation_ids: vec![conv_t1],
    };

    let fwd_res = harness.service.forward_conversation_message(req).unwrap();
    let fwd_msg_id: i64 = harness
        .open_conn()
        .query_row(
            "SELECT m.id FROM messages m
             JOIN message_send_batches b ON b.id = m.send_batch_id
             WHERE b.client_batch_id = ?1",
            rusqlite::params![&fwd_res.targets[0].client_batch_id],
            |r| r.get(0),
        )
        .unwrap();

    let conn = harness.open_conn();
    let cli_msg_id: String = conn
        .query_row(
            "SELECT provider_client_message_id FROM messages WHERE id = ?1",
            rusqlite::params![fwd_msg_id],
            |r| r.get(0),
        )
        .unwrap();
    drop(conn);

    let now = utc_now();
    let echo = NormalizedMessage {
        channel: Channel::Zalo,
        provider_account_key: "acc-worker-3".to_string(),
        account_display_name: None,
        participant: Some(NormalizedIdentity {
            identity_namespace: "zalo_uid".to_string(),
            external_id: "thread-target-w3".to_string(),
            display_name: None,
            avatar_url: None,
            lead_id: None,
        }),
        sender_is_participant: false,
        external_thread_id: "thread-target-w3".to_string(),
        conversation_kind: crate::conversation::types::ConversationKind::Direct,
        conversation_title: None,
        direction: MessageDirection::Outbound,
        provider_message_id: Some("echo-pmsg-3".to_string()),
        provider_client_message_id: Some(cli_msg_id),
        local_request_id: None,
        content_type: "text".to_string(),
        text_content: Some("Đã chuyển tiếp một tin nhắn".to_string()),
        content: serde_json::json!({}),
        attachments: vec![],
        reply: None,
        mentions: vec![],
        raw_payload: None,
        provider_timestamp: Some(now.clone()),
        ingested_at: now,
        status: MessageStatus::Sent,
    };

    let applied = harness.repository.apply_normalized_message(&echo).unwrap();
    assert!(applied.duplicate);
    assert_eq!(applied.message_id, fwd_msg_id);

    let conn = harness.open_conn();
    let (target_status, op_status): (String, String) = conn
        .query_row(
            "SELECT t.status, o.status FROM message_forward_targets t
             JOIN message_forward_operations o ON o.client_operation_id = t.client_operation_id
             WHERE t.client_operation_id = 'op-worker-3' AND t.target_conversation_id = ?1",
            rusqlite::params![conv_t1],
            |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();

    assert_eq!(target_status, "sent");
    assert_eq!(op_status, "sent");

    let count: i64 = conn
        .query_row(
            "SELECT count(*) FROM messages WHERE conversation_id = ?1",
            rusqlite::params![conv_t1],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn forward_running_after_restart_becomes_delivery_unknown() {
    let harness = ServiceHarness::new();
    let account_id = harness.seed_zalo_account("acc-worker-5", None);
    let conv_src = harness.seed_conversation(account_id, "thread-src-w5");
    let conv_t1 = harness.seed_conversation(account_id, "thread-target-w5");
    let src_msg_id =
        harness.seed_source_message(conv_src, Some("src-pmsg-w5"), Some("src-pcli-w5"));

    let req = ForwardConversationMessageRequest {
        client_operation_id: "op-worker-5".to_string(),
        source_message_id: src_msg_id,
        target_conversation_ids: vec![conv_t1],
    };

    let fwd_res = harness.service.forward_conversation_message(req).unwrap();
    let fwd_msg_id: i64 = harness
        .open_conn()
        .query_row(
            "SELECT m.id FROM messages m
             JOIN message_send_batches b ON b.id = m.send_batch_id
             WHERE b.client_batch_id = ?1",
            rusqlite::params![&fwd_res.targets[0].client_batch_id],
            |r| r.get(0),
        )
        .unwrap();

    let conn = harness.open_conn();
    conn.execute(
        "UPDATE message_outbox_jobs SET status = 'running' WHERE message_id = ?1",
        rusqlite::params![fwd_msg_id],
    )
    .unwrap();
    conn.execute(
        "UPDATE message_forward_targets SET status = 'sending' WHERE client_operation_id = 'op-worker-5'",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE message_forward_operations SET status = 'sending' WHERE client_operation_id = 'op-worker-5'",
        [],
    )
    .unwrap();
    drop(conn);

    let recovered = harness.service.recover_outbox_startup().unwrap();
    assert_eq!(recovered, 1);

    let conn = harness.open_conn();
    let (t_status, op_status): (String, String) = conn
        .query_row(
            "SELECT t.status, o.status FROM message_forward_targets t
             JOIN message_forward_operations o ON o.client_operation_id = t.client_operation_id
             WHERE t.client_operation_id = 'op-worker-5'",
            [],
            |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();

    assert_eq!(t_status, "delivery_unknown");
    assert_eq!(op_status, "delivery_unknown");
}

#[test]
fn forward_operation_status_rules_cover_mixed_states() {
    use crate::conversation::forwarding::compute_aggregate_operation_status;

    assert_eq!(
        compute_aggregate_operation_status(&["queued", "queued"]),
        "queued"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sending", "queued"]),
        "sending"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sending", "sending"]),
        "sending"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sent", "sent"]),
        "sent"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["failed", "failed"]),
        "failed"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["delivery_unknown", "delivery_unknown"]),
        "delivery_unknown"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sent", "failed"]),
        "partial"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sent", "queued"]),
        "partial"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["sent", "delivery_unknown"]),
        "partial"
    );
    assert_eq!(
        compute_aggregate_operation_status(&["failed", "delivery_unknown"]),
        "partial"
    );
}

#[tokio::test]
async fn manual_retry_requeues_only_failed_target() {
    let harness = ServiceHarness::new();
    let account_id = harness.seed_zalo_account("acc-worker-7", None);
    let conv_src = harness.seed_conversation(account_id, "thread-src-w7");
    let conv_t1 = harness.seed_conversation(account_id, "thread-target-w7-1");
    let conv_t2 = harness.seed_conversation(account_id, "thread-target-w7-2");
    let conv_t3 = harness.seed_conversation(account_id, "thread-target-w7-3");
    let src_msg_id =
        harness.seed_source_message(conv_src, Some("src-pmsg-w7"), Some("src-pcli-w7"));

    let req = ForwardConversationMessageRequest {
        client_operation_id: "op-worker-7".to_string(),
        source_message_id: src_msg_id,
        target_conversation_ids: vec![conv_t1, conv_t2, conv_t3],
    };

    let _ = harness.service.forward_conversation_message(req).unwrap();

    let conn = harness.open_conn();
    conn.execute(
        "UPDATE message_forward_targets SET status = 'sent' WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?1",
        rusqlite::params![conv_t1],
    )
    .unwrap();
    conn.execute(
        "UPDATE message_forward_targets SET status = 'failed' WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?1",
        rusqlite::params![conv_t2],
    )
    .unwrap();
    conn.execute(
        "UPDATE message_forward_targets SET status = 'delivery_unknown' WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?1",
        rusqlite::params![conv_t3],
    )
    .unwrap();
    drop(conn);

    let res_t1 = harness.service.retry_forward_target("op-worker-7", conv_t1);
    assert!(res_t1.is_err());

    let res_t3 = harness.service.retry_forward_target("op-worker-7", conv_t3);
    assert!(res_t3.is_err());

    let res_t2 = harness
        .service
        .retry_forward_target("op-worker-7", conv_t2)
        .unwrap();
    assert_eq!(res_t2.status, ForwardTargetStatus::Queued);

    let conn = harness.open_conn();
    let (s1, s2, s3): (String, String, String) = conn
        .query_row(
            "SELECT
             (SELECT status FROM message_forward_targets WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?1),
             (SELECT status FROM message_forward_targets WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?2),
             (SELECT status FROM message_forward_targets WHERE client_operation_id = 'op-worker-7' AND target_conversation_id = ?3)",
            rusqlite::params![conv_t1, conv_t2, conv_t3],
            |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();

    assert_eq!(s1, "sent");
    assert_eq!(s2, "queued");
    assert_eq!(s3, "delivery_unknown");
}

mod group_member_import_events {
    use super::*;
    use crate::conversation::repository::{
        GroupMemberLeadImportItem, GroupMemberLeadImportRequest,
    };

    struct ImportServiceHarness {
        path: std::path::PathBuf,
        service: ConversationService,
        events: Arc<ConversationEventPublisher>,
    }

    impl ImportServiceHarness {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "rustsale-group-import-service-{}",
                rand::random::<u64>()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let path = root.join("app.db");
            let conn = crate::db::init_db(path.to_str().unwrap()).unwrap();
            let now = "2026-08-10T00:00:00Z";
            conn.execute(
                "INSERT INTO channel_accounts
                 (id, channel, provider_account_key, display_name, created_at, updated_at)
                 VALUES (1, 'zalo', 'account-a', 'Account A', ?1, ?1)",
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO channel_conversations
                 (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
                 VALUES (100, 1, 'group-a', 'group', 'Group A', ?1, ?1)",
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO channel_identities
                 (id, channel, identity_namespace, external_id, display_name, created_at, updated_at)
                 VALUES (1001, 'zalo', 'zalo_uid', 'uid-a', 'Member A', ?1, ?1)",
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_participants
                 (conversation_id, identity_id, participant_role, joined_at)
                 VALUES (100, 1001, 'member', ?1)",
                [now],
            )
            .unwrap();
            drop(conn);

            let repository = Arc::new(ConversationRepository::new(
                path.to_string_lossy().to_string(),
            ));
            let events = Arc::new(ConversationEventPublisher::new(8));
            let service = ConversationService::new(repository, events.clone(), root.join("spool"));
            Self {
                path,
                service,
                events,
            }
        }

        fn request() -> GroupMemberLeadImportRequest {
            GroupMemberLeadImportRequest {
                conversation_id: 100,
                members: vec![GroupMemberLeadImportItem {
                    identity_id: Some(1001),
                    external_id: Some("uid-a".to_string()),
                    phone: None,
                }],
                category_ids: Vec::new(),
                new_category_name: None,
                skip_existing: false,
            }
        }
    }

    impl Drop for ImportServiceHarness {
        fn drop(&mut self) {
            if let Some(root) = self.path.parent() {
                let _ = std::fs::remove_dir_all(root);
            }
        }
    }

    #[test]
    fn publishes_one_link_invalidation_after_successful_commit() {
        let harness = ImportServiceHarness::new();
        let mut receiver = harness.events.subscribe();

        harness
            .service
            .import_group_members_to_leads(&ImportServiceHarness::request())
            .unwrap();

        let event = receiver.try_recv().unwrap();
        assert_eq!(event.conversation_id, 100);
        assert_eq!(event.lead_id, None);
        assert_eq!(
            event.reason,
            crate::conversation::events::ConversationInvalidationReason::Link
        );
        assert!(matches!(
            receiver.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
    }

    #[test]
    fn rollback_emits_no_invalidation() {
        let harness = ImportServiceHarness::new();
        let conn = open_db_connection(harness.path.to_str().unwrap()).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_group_import_lead
             BEFORE INSERT ON leads
             BEGIN
                 SELECT RAISE(ABORT, 'blocked lead insert');
             END;",
        )
        .unwrap();
        drop(conn);
        let mut receiver = harness.events.subscribe();

        let result = harness
            .service
            .import_group_members_to_leads(&ImportServiceHarness::request());

        assert!(result.is_err());
        assert!(matches!(
            receiver.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn test_process_next_messenger_outbox_job_resolves_correct_customer_psid() {
        use crate::conversation::facebook::client::FacebookGraphClient;
        use crate::conversation::facebook::client::SendFacebookMessageResponse;

        struct MockGraphClient {
            sent_recipient: std::sync::Mutex<Option<String>>,
            sent_message_tag: std::sync::Mutex<Option<Option<String>>>,
        }

        #[async_trait::async_trait]
        impl FacebookGraphClient for MockGraphClient {
            async fn fetch_page_conversations(
                &self,
                _page_id: &str,
                _page_token: &str,
                _limit: usize,
                _after: Option<&str>,
            ) -> anyhow::Result<crate::conversation::facebook::client::FacebookConversationsPage>
            {
                unimplemented!()
            }

            async fn fetch_thread_messages(
                &self,
                _thread_id: &str,
                _page_token: &str,
                _limit: usize,
                _after: Option<&str>,
            ) -> anyhow::Result<crate::conversation::facebook::client::FacebookMessagesPage>
            {
                unimplemented!()
            }

            async fn send_messenger_message(
                &self,
                _page_id: &str,
                _page_token: &str,
                recipient_psid: &str,
                _text: &str,
                message_tag: Option<&str>,
            ) -> anyhow::Result<SendFacebookMessageResponse> {
                *self.sent_recipient.lock().unwrap() = Some(recipient_psid.to_string());
                *self.sent_message_tag.lock().unwrap() = Some(message_tag.map(|s| s.to_string()));
                Ok(SendFacebookMessageResponse {
                    recipient_id: recipient_psid.to_string(),
                    message_id: format!("m_test_{}", rand::random::<u64>()),
                })
            }
        }

        let harness = ServiceHarness::new();
        let conn = rusqlite::Connection::open(harness.repository.db_path()).unwrap();

        // 1. Create channel account for Page
        conn.execute(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, enabled, created_at, updated_at)
             VALUES (999, 'messenger', 'PAGE_123', 'My Page', 'connected', 1, datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        // 2. Create customer identity (PSID) and page identity
        conn.execute(
            "INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (101, 'messenger', 999, 'psid', 'CUSTOMER_PSID_777', 'Customer Name', datetime('now'), datetime('now'))",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (102, 'messenger', 999, 'psid', 'PAGE_123', 'My Page', datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        // 3. Create conversation and link participants
        conn.execute(
            "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (500, 999, 't_1383466303165641', 'direct', 'Customer', 'active', datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
             VALUES (500, 102, 'member', '2026-08-24 10:00:00')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
             VALUES (500, 101, 'member', '2026-08-24 10:01:00')",
            [],
        ).unwrap();

        // 4. Create an outbound message (no tag) and outbox job
        conn.execute(
            "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (888, 500, 'outbound', 'client_msg_1', 'text', 'Hello customer', '{}', 'queued', datetime('now'))",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_888', 999, 888, 'pending', 0, datetime('now'), datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        let mock_client = MockGraphClient {
            sent_recipient: std::sync::Mutex::new(None),
            sent_message_tag: std::sync::Mutex::new(None),
        };

        let dispatched = harness
            .service
            .process_next_messenger_outbox_job(999, &mock_client, "PAGE_123", "TOKEN_XYZ")
            .await
            .unwrap();

        assert!(dispatched);
        let sent_psid = mock_client.sent_recipient.lock().unwrap().clone();
        assert_eq!(sent_psid, Some("CUSTOMER_PSID_777".to_string()));
        let sent_tag = mock_client.sent_message_tag.lock().unwrap().clone();
        assert_eq!(
            sent_tag,
            Some(None),
            "Standard message within 24h must NOT send any message tag"
        );

        // 5. Test message with HUMAN_AGENT tag
        conn.execute(
            "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (889, 500, 'outbound', 'client_msg_2', 'text', 'Hello after 24h', '{\"messageTag\":\"HUMAN_AGENT\"}', 'queued', datetime('now'))",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_889', 999, 889, 'pending', 0, datetime('now'), datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        let mock_client_tag = MockGraphClient {
            sent_recipient: std::sync::Mutex::new(None),
            sent_message_tag: std::sync::Mutex::new(None),
        };

        let dispatched_tag = harness
            .service
            .process_next_messenger_outbox_job(999, &mock_client_tag, "PAGE_123", "TOKEN_XYZ")
            .await
            .unwrap();

        assert!(dispatched_tag);
        let sent_tag_2 = mock_client_tag.sent_message_tag.lock().unwrap().clone();
        assert_eq!(
            sent_tag_2,
            Some(Some("HUMAN_AGENT".to_string())),
            "Explicit HUMAN_AGENT tag message must pass HUMAN_AGENT tag"
        );
    }

    #[tokio::test]
    async fn test_process_next_messenger_outbox_job_circuit_breaker_on_auth_failure() {
        use crate::conversation::facebook::client::{
            FacebookConversationsPage, FacebookGraphClient, FacebookMessagesPage,
            SendFacebookMessageResponse,
        };
        use crate::conversation::facebook::error::{MetaErrorKind, MetaGraphError};
        use crate::facebook::vault::FacebookTokenVault;
        use rusqlite::Connection;

        let harness = ServiceHarness::new();
        let conn = Connection::open(harness.service.repository.db_path()).unwrap();

        conn.execute(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
             VALUES (999, 'messenger', 'PAGE_123', 'My Page', 'connected', datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        FacebookTokenVault::encrypt_and_upsert_page_token(
            &conn,
            999,
            "PAGE_123",
            "TOKEN_EXPIRED",
            &["pages_messaging".to_string()],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (101, 'messenger', 999, 'psid', 'CUSTOMER_PSID_777', 'Customer Name', datetime('now'), datetime('now'))",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (102, 'messenger', 999, 'psid', 'PAGE_123', 'My Page', datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (500, 999, 't_12345', 'direct', 'Customer Chat', 'active', datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        conn.execute(
            "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
             VALUES (500, 102, 'member', '2026-08-24 10:00:00')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
             VALUES (500, 101, 'member', '2026-08-24 10:01:00')",
            [],
        ).unwrap();

        // Queue Job 1
        conn.execute(
            "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (888, 500, 'outbound', 'client_msg_1', 'text', 'Job 1', '{}', 'queued', datetime('now'))",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO message_outbox_jobs (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_888', 999, 888, 'pending', 0, datetime('now'), datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        // Queue Job 2
        conn.execute(
            "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (889, 500, 'outbound', 'client_msg_2', 'text', 'Job 2', '{}', 'queued', datetime('now'))",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO message_outbox_jobs (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_889', 999, 889, 'pending', 0, datetime('now'), datetime('now'), datetime('now'))",
            [],
        ).unwrap();

        struct FailingAuthClient;
        #[async_trait::async_trait]
        impl FacebookGraphClient for FailingAuthClient {
            async fn fetch_page_conversations(
                &self,
                _page_id: &str,
                _page_token: &str,
                _limit: usize,
                _after: Option<&str>,
            ) -> anyhow::Result<FacebookConversationsPage> {
                unimplemented!()
            }
            async fn fetch_thread_messages(
                &self,
                _thread_id: &str,
                _page_token: &str,
                _limit: usize,
                _after: Option<&str>,
            ) -> anyhow::Result<FacebookMessagesPage> {
                unimplemented!()
            }
            async fn send_messenger_message(
                &self,
                _page_id: &str,
                _page_token: &str,
                _recipient_psid: &str,
                _text: &str,
                _message_tag: Option<&str>,
            ) -> anyhow::Result<SendFacebookMessageResponse> {
                Err(anyhow::anyhow!(MetaGraphError {
                    http_status: 400,
                    code: Some(190),
                    subcode: Some(463),
                    message: "Error validating access token: Session has expired".to_string(),
                    error_type: Some("OAuthException".to_string()),
                    fbtrace_id: None,
                    is_transient: false,
                    kind: MetaErrorKind::AuthFailure,
                }))
            }
        }

        let failing_client = FailingAuthClient;

        // Run outbox drain
        let continues = harness
            .service
            .process_next_messenger_outbox_job(999, &failing_client, "PAGE_123", "TOKEN_EXPIRED")
            .await
            .unwrap();

        // Circuit breaker: must return false on auth failure
        assert!(
            !continues,
            "process_next_messenger_outbox_job must return false on auth error to halt queue drain"
        );

        // Verify Job 1 failed with provider_auth
        let (job1_status, msg1_err_code): (String, String) = conn.query_row(
            "SELECT oj.status, m.error_code FROM message_outbox_jobs oj JOIN messages m ON m.id = oj.message_id WHERE oj.id = 'job_888'",
            [],
            |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(job1_status, "failed");
        assert_eq!(msg1_err_code, "provider_auth");

        // Verify Job 2 remained pending (not drained into failure)
        let job2_status: String = conn
            .query_row(
                "SELECT status FROM message_outbox_jobs WHERE id = 'job_889'",
                [],
                |r: &rusqlite::Row| r.get(0),
            )
            .unwrap();
        assert_eq!(
            job2_status, "pending",
            "Second job must stay pending due to circuit breaker"
        );

        // Verify channel_accounts was marked invalid
        let connection_status: String = conn
            .query_row(
                "SELECT connection_status FROM channel_accounts WHERE id = 999",
                [],
                |r: &rusqlite::Row| r.get(0),
            )
            .unwrap();
        assert_eq!(connection_status, "invalid");

        // Verify token_status was marked expired
        let token_status: String = conn
            .query_row(
                "SELECT token_status FROM facebook_page_tokens WHERE channel_account_id = 999",
                [],
                |r: &rusqlite::Row| r.get(0),
            )
            .unwrap();
        assert_eq!(token_status, "expired");
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_success() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        // 1. Create WhatsApp account
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (701, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO whatsapp_sessions 
             (channel_account_id, account_key, phone_number, session_db_filename, is_valid, created_at, updated_at)
             VALUES (701, '84901234567', '84901234567', 'session_701.db', 1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        // 2. Create conversation
        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (702, 701, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        // 3. Create outbound message & outbox job
        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (703, 702, 'outbound', 'wa_client_msg_1', 'text', 'Hello from WhatsApp outbox test', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_703', 701, 703, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();

        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(701, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        // Verify outbox job is completed
        let job_status: String = conn
            .query_row(
                "SELECT status FROM message_outbox_jobs WHERE id = 'job_wa_703'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(job_status, "completed");

        // Verify message status is sent
        let msg_status: String = conn
            .query_row("SELECT status FROM messages WHERE id = 703", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(msg_status, "sent");

        // Verify client dispatched message
        let sent = mock_client.get_sent_messages();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].recipient_jid, "84909999999@s.whatsapp.net");
        assert_eq!(sent[0].text, "Hello from WhatsApp outbox test");
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_with_quote_reply() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (710, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (711, 710, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        // Previous message from customer
        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (712, 711, 'inbound', 'parent_stanza_123', 'text', 'Original question?', '{}', 'delivered', ?1)",
            rusqlite::params![now],
        ).unwrap();

        // Reply outbound message quoting parent (id=712)
        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, reply_to_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (713, 711, 'outbound', 'wa_reply_msg', 712, 'text', 'Quoted answer!', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_713', 710, 713, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(710, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        let sent = mock_client.get_sent_messages();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].text, "Quoted answer!");
        let quote = sent[0].quote.as_ref().expect("Quote must be populated");
        assert_eq!(quote.stanza_id, "parent_stanza_123");
        assert_eq!(quote.text.as_deref(), Some("Original question?"));
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_media() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (720, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (721, 720, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (722, 721, 'outbound', 'wa_media_msg', 'image', 'Check this photo', '{\"url\":\"https://example.com/photo.jpg\"}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_722', 720, 722, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(720, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        let sent_media = mock_client.get_sent_media();
        assert_eq!(sent_media.len(), 1);
        assert_eq!(sent_media[0].media_type, "image");
        assert_eq!(
            sent_media[0].media_data_or_url,
            "https://example.com/photo.jpg"
        );
        assert_eq!(sent_media[0].caption.as_deref(), Some("Check this photo"));
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_attachment() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (725, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (726, 725, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (727, 726, 'outbound', 'wa_att_msg', 'attachment', 'Sent an image attachment', '{\"caption\":\"Sent an image attachment\"}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_attachments
             (id, message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
             VALUES (728, 727, 'image', 'clipboard.png', 'image/png', 54000, '/tmp/test_clipboard.png', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_727', 725, 727, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(725, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        let sent_media = mock_client.get_sent_media();
        assert_eq!(sent_media.len(), 1);
        assert_eq!(sent_media[0].media_type, "image");
        assert_eq!(sent_media[0].media_data_or_url, "/tmp/test_clipboard.png");
        assert_eq!(
            sent_media[0].caption.as_deref(),
            Some("Sent an image attachment")
        );

        let (remote_url, metadata_json): (Option<String>, String) = conn
            .query_row(
                "SELECT remote_url, metadata_json FROM message_attachments WHERE id = 728",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            remote_url.as_deref(),
            Some("https://mmg.whatsapp.net/mock/direct_path")
        );
        assert!(metadata_json.contains("/mock/direct_path"));
        assert!(metadata_json.contains("bW9ja19tZWRpYV9rZXlfMzJieXRlc19mb3JfdGVzdA=="));
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_docx_attachment() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let temp_dir = std::env::temp_dir();
        let docx_file = temp_dir.join(format!("test_wa_{}.docx", rand::random::<u64>()));
        std::fs::write(&docx_file, b"PK\x03\x04test_docx_payload").unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (825, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (826, 825, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (827, 826, 'outbound', 'wa_docx_msg', 'attachment', 'Attached report', '{\"caption\":\"Attached report\"}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_attachments
             (id, message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
             VALUES (828, 827, 'file', 'quarterly_report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 2048, ?1, ?2)",
            rusqlite::params![docx_file.to_string_lossy().to_string(), now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_827', 825, 827, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(825, &mock_client)
            .await
            .unwrap();

        let _ = std::fs::remove_file(&docx_file);

        assert!(processed);

        let sent_media = mock_client.get_sent_media();
        assert_eq!(sent_media.len(), 1);
        assert_eq!(sent_media[0].media_type, "file");
        assert_eq!(
            sent_media[0].file_name.as_deref(),
            Some("quarterly_report.docx")
        );
        assert_eq!(
            sent_media[0].mime_type.as_deref(),
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        );
    }

    #[tokio::test]
    async fn test_process_messenger_outbox_job_docx_attachment() {
        use crate::conversation::facebook::client::{
            FacebookGraphClient, SendFacebookMessageResponse,
        };

        struct MockMessengerAttachmentClient {
            sent_file_name: std::sync::Mutex<Option<String>>,
            sent_mime_type: std::sync::Mutex<Option<String>>,
            sent_media_type: std::sync::Mutex<Option<String>>,
            sent_bytes_len: std::sync::Mutex<Option<usize>>,
        }

        #[async_trait::async_trait]
        impl FacebookGraphClient for MockMessengerAttachmentClient {
            async fn fetch_page_conversations(
                &self,
                _: &str,
                _: &str,
                _: usize,
                _: Option<&str>,
            ) -> anyhow::Result<crate::conversation::facebook::client::FacebookConversationsPage>
            {
                unimplemented!()
            }
            async fn fetch_thread_messages(
                &self,
                _: &str,
                _: &str,
                _: usize,
                _: Option<&str>,
            ) -> anyhow::Result<crate::conversation::facebook::client::FacebookMessagesPage>
            {
                unimplemented!()
            }
            async fn send_messenger_message(
                &self,
                _: &str,
                _: &str,
                _: &str,
                _: &str,
                _: Option<&str>,
            ) -> anyhow::Result<SendFacebookMessageResponse> {
                unimplemented!()
            }

            async fn send_messenger_attachment(
                &self,
                _page_id: &str,
                _page_token: &str,
                _recipient_psid: &str,
                file_bytes: Vec<u8>,
                file_name: Option<&str>,
                mime_type: Option<&str>,
                media_type: &str,
                _message_tag: Option<&str>,
            ) -> anyhow::Result<SendFacebookMessageResponse> {
                *self.sent_file_name.lock().unwrap() = file_name.map(str::to_string);
                *self.sent_mime_type.lock().unwrap() = mime_type.map(str::to_string);
                *self.sent_media_type.lock().unwrap() = Some(media_type.to_string());
                *self.sent_bytes_len.lock().unwrap() = Some(file_bytes.len());
                Ok(SendFacebookMessageResponse {
                    recipient_id: "PSID_123".to_string(),
                    message_id: "mid_att_123".to_string(),
                })
            }
        }

        let harness = ServiceHarness::new();
        let conn = harness.open_conn();

        let temp_dir = std::env::temp_dir();
        let docx_file = temp_dir.join(format!("test_fb_{}.docx", rand::random::<u64>()));
        std::fs::write(&docx_file, b"PK\x03\x04fb_docx_payload").unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
             VALUES (950, 'messenger', 'PAGE_950', 'FB Page', 'connected', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (951, 950, 't_PSID_999', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_identities (id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
             VALUES (952, 'messenger', 950, 'psid', 'PSID_999', 'Customer', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
             VALUES (951, 952, 'member', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (954, 951, 'outbound', 'fb_docx_msg', 'attachment', 'Sent contract', '{\"caption\":\"Sent contract\"}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_attachments
             (id, message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at)
             VALUES (955, 954, 'file', 'contract.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 2048, ?1, ?2)",
            rusqlite::params![docx_file.to_string_lossy().to_string(), now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_fb_954', 950, 954, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = MockMessengerAttachmentClient {
            sent_file_name: std::sync::Mutex::new(None),
            sent_mime_type: std::sync::Mutex::new(None),
            sent_media_type: std::sync::Mutex::new(None),
            sent_bytes_len: std::sync::Mutex::new(None),
        };

        let processed = harness
            .service
            .process_next_messenger_outbox_job(950, &mock_client, "PAGE_950", "PAGE_TOKEN_VALID")
            .await
            .unwrap();

        let _ = std::fs::remove_file(&docx_file);

        assert!(processed);
        assert_eq!(
            mock_client.sent_file_name.lock().unwrap().as_deref(),
            Some("contract.docx")
        );
        assert_eq!(
            mock_client.sent_mime_type.lock().unwrap().as_deref(),
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        );
        assert_eq!(
            mock_client.sent_media_type.lock().unwrap().as_deref(),
            Some("file")
        );
        assert_eq!(
            mock_client.sent_bytes_len.lock().unwrap().as_ref(),
            Some(&b"PK\x03\x04fb_docx_payload".len())
        );
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_reaction() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (730, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (731, 730, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (732, 731, 'outbound', 'wa_react_msg', 'reaction', '❤️', '{\"emoji\":\"❤️\",\"target_message_id\":\"target_msg_100\"}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_732', 730, 732, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(730, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        let reactions = mock_client.get_sent_reactions();
        assert_eq!(reactions.len(), 1);
        assert_eq!(reactions[0].emoji, "❤️");
        assert_eq!(reactions[0].target_message_id, "target_msg_100");
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_retryable_error() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (740, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (741, 740, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (742, 741, 'outbound', 'wa_msg_retry', 'text', 'Will fail transiently', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_742', 740, 742, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        mock_client.set_next_send_error(
            crate::conversation::whatsapp::client::WhatsAppErrorKind::RateLimited,
            "Rate limited: 429 Too Many Requests",
        );

        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(740, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        // Verify status is retry_wait and next_attempt_at is set
        let (status, next_attempt, attempt_count): (String, Option<String>, i64) = conn.query_row(
            "SELECT status, next_attempt_at, attempt_count FROM message_outbox_jobs WHERE id = 'job_wa_742'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();

        assert_eq!(status, "retry_wait");
        assert!(next_attempt.is_some());
        assert_eq!(attempt_count, 1);
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_auth_error_invalidates_account() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (750, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO whatsapp_sessions 
             (channel_account_id, account_key, phone_number, session_db_filename, is_valid, created_at, updated_at)
             VALUES (750, '84901234567', '84901234567', 'session_750.db', 1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (751, 750, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (752, 751, 'outbound', 'wa_msg_auth_err', 'text', 'Auth fail test', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_752', 750, 752, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        mock_client.set_next_send_error(
            crate::conversation::whatsapp::client::WhatsAppErrorKind::AuthFailure,
            "401 Unauthorized: Session revoked by user",
        );

        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(750, &mock_client)
            .await
            .unwrap();

        // Circuit breaker: auth failure returns false to halt queue drain
        assert!(
            !processed,
            "process_next_whatsapp_outbox_job must return false on auth error to halt queue drain"
        );

        // Verify job failed
        let job_status: String = conn
            .query_row(
                "SELECT status FROM message_outbox_jobs WHERE id = 'job_wa_752'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(job_status, "failed");

        // Verify account marked invalid
        let conn_status: String = conn
            .query_row(
                "SELECT connection_status FROM channel_accounts WHERE id = 750",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(conn_status, "invalid");

        // Verify session marked invalid
        let is_valid: i64 = conn
            .query_row(
                "SELECT is_valid FROM whatsapp_sessions WHERE channel_account_id = 750",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(is_valid, 0);
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_ambiguous_timeout_does_not_retry() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (760, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (761, 760, '84909999999@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (762, 761, 'outbound', 'wa_msg_timeout', 'text', 'Timeout test', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_762', 760, 762, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        mock_client.set_next_send_error(
            crate::conversation::whatsapp::client::WhatsAppErrorKind::AmbiguousTimeout,
            "Ambiguous timeout waiting for server ack",
        );

        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(760, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        // REQ-WA-07 Invariant: Status must be failed / delivery_unknown and NOT retry_wait
        let (job_status, msg_err_code): (String, String) = conn.query_row(
            "SELECT oj.status, m.error_code FROM message_outbox_jobs oj JOIN messages m ON m.id = oj.message_id WHERE oj.id = 'job_wa_762'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();

        assert_eq!(job_status, "failed");
        assert_eq!(msg_err_code, "delivery_unknown");
    }

    #[tokio::test]
    async fn test_process_whatsapp_outbox_job_invalid_recipient_suppresses() {
        let harness = ServiceHarness::new();
        let conn = harness.open_conn();
        crate::conversation::whatsapp::migration::apply_whatsapp_migrations(&conn).unwrap();

        let now = utc_now();
        conn.execute(
            "INSERT INTO channel_accounts 
             (id, channel, provider_account_key, display_name, enabled, connection_status, capabilities_json, created_at, updated_at)
             VALUES (770, 'whatsapp', '84901234567', 'WA Sales', 1, 'connected', '{}', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO channel_conversations 
             (id, channel_account_id, external_thread_id, kind, title, status, created_at, updated_at)
             VALUES (771, 770, '84909888888@s.whatsapp.net', 'direct', 'Customer', 'active', ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO messages 
             (id, conversation_id, direction, provider_message_id, content_type, text_content, content_json, status, ingested_at)
             VALUES (772, 771, 'outbound', 'wa_msg_invalid_rcpt', 'text', 'Invalid rcpt test', '{}', 'queued', ?1)",
            rusqlite::params![now],
        ).unwrap();

        conn.execute(
            "INSERT INTO message_outbox_jobs 
             (id, channel_account_id, message_id, status, attempt_count, next_attempt_at, created_at, updated_at)
             VALUES ('job_wa_772', 770, 772, 'pending', 0, ?1, ?1, ?1)",
            rusqlite::params![now],
        ).unwrap();

        let mock_client = crate::conversation::whatsapp::client::MockWhatsAppClient::new();
        mock_client.set_next_send_error(
            crate::conversation::whatsapp::client::WhatsAppErrorKind::InvalidRecipient,
            "Recipient 84909888888 is not on WhatsApp",
        );

        let processed = harness
            .service
            .process_next_whatsapp_outbox_job(770, &mock_client)
            .await
            .unwrap();

        assert!(processed);

        // Verify job failed
        let job_status: String = conn
            .query_row(
                "SELECT status FROM message_outbox_jobs WHERE id = 'job_wa_772'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(job_status, "failed");

        // Verify phone was added to suppression list
        let suppression_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM contact_suppression_list WHERE channel = 'whatsapp' AND phone_or_email = '84909888888'",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(suppression_count, 1);
    }

    #[test]
    fn test_enqueue_outbound_batch_returns_hydrated_messages_and_publishes_delta() {
        use crate::conversation::types::{
            ConversationSendPartContent, ConversationSendPartRequest, SendConversationBatchRequest,
        };

        let harness = ServiceHarness::new();
        let mut delta_rx = harness.events.subscribe_delta();
        let mut inval_rx = harness.events.subscribe();

        let req = SendConversationBatchRequest {
            conversation_id: 1,
            client_batch_id: "batch-hydrated-01".to_string(),
            reply_to_message_id: None,
            parts: vec![ConversationSendPartRequest {
                client_part_id: "part-01".to_string(),
                content: ConversationSendPartContent::Text {
                    text: "Tin nhắn outbound hydrate".to_string(),
                    mentions: vec![],
                },
            }],
            message_tag: None,
        };

        let res = harness.service.enqueue_batch(&req).unwrap();
        assert_eq!(res.messages.len(), 1);
        let msg = &res.messages[0];
        assert_eq!(
            msg.status,
            crate::conversation::types::MessageStatus::Queued
        );
        assert_eq!(msg.send_batch.as_ref().unwrap().send_batch_id, res.batch_id);
        assert_eq!(res.client_batch_id, "batch-hydrated-01");

        // Verify delta published
        let delta = delta_rx
            .try_recv()
            .expect("Expected delta for enqueued outbound batch");
        assert_eq!(delta.conversation_id, 1);
        assert_eq!(
            delta.message.text_content.as_deref(),
            Some("Tin nhắn outbound hydrate")
        );
        assert_eq!(
            delta.message.status,
            crate::conversation::types::MessageStatus::Queued
        );
        assert!(inval_rx.try_recv().is_ok());
    }
}
