//! Tests of the five outbox ops on a temp SQLite database. The `ConversationState` is built by hand and handed to
//! the ops through a `CoreProvider` (no `Core::start`: no background workers); the real `CoreHost` start is covered
//! in `core_host_start_is_single_and_shut_down_cleanly`.

use super::errors::{
    code_number, from_command_error, from_core_text, from_send_target, id_out_of_range,
};
use super::*;
use crate::core_host::CoreHost;
use crate::dispatch::{EventSink, OpCtx};
use crate::outbox::Outbox;
use rustsale_core::conversation::error::{
    ConversationCommandError, ConversationErrorCode, SendTargetError,
};
use rustsale_core::conversation::events::ConversationEventPublisher;
use rustsale_core::conversation::facebook::client::RealFacebookGraphClient;
use rustsale_core::conversation::facebook::supervisor::FacebookMessengerSupervisor;
use rustsale_core::conversation::repository::{
    ConversationRepository, NormalizedIdentity, NormalizedMessage,
};
use rustsale_core::conversation::service::ConversationService;
use rustsale_core::conversation::types::{
    Channel, ConversationKind, MessageDirection, MessageStatus,
};
use rustsale_core::conversation::whatsapp::login::WhatsAppLoginManager;
use rustsale_core::conversation::whatsapp::supervisor::WhatsAppSupervisor;
use rustsale_core::conversation::zalo::client::RealZaloClientFactory;
use rustsale_core::conversation::zalo::supervisor::ZaloSessionSupervisor;
use rustsale_core::host::Ports;
use serde_json::{json, Value};
use std::sync::Arc;
use tempfile::TempDir;

const NAMES: [&str; 5] = [
    OP_SEND_MESSAGE,
    OP_SEND_BATCH,
    OP_START_DIRECT,
    OP_FORWARD_MESSAGE,
    OP_IMPORT_GROUP_MEMBERS,
];

struct Fixture {
    _dir: TempDir,
    db_path: String,
    repo: Arc<ConversationRepository>,
    registry: Registry,
    ctx: OpCtx,
    // Dropped last: the core handles in the provider may hold tasks on it.
    _runtime: tokio::runtime::Runtime,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("rustsale.db").to_str().unwrap().to_owned();
        rustsale_core::db::init_db(&db_path).unwrap();
        let sessions = dir.path().join("whatsapp-sessions");
        let repo = Arc::new(ConversationRepository::new(db_path.clone()));
        let events = Arc::new(ConversationEventPublisher::new(256));
        let service = Arc::new(ConversationService::new(
            repo.clone(),
            events.clone(),
            dir.path().join("spool"),
        ));
        let state = ConversationState {
            service: service.clone(),
            zalo_supervisor: Arc::new(ZaloSessionSupervisor::new(
                db_path.clone(),
                service,
                Arc::new(RealZaloClientFactory),
            )),
            facebook_supervisor: Arc::new(FacebookMessengerSupervisor::new(
                db_path.clone(),
                events.clone(),
                Arc::new(RealFacebookGraphClient::new()),
            )),
            whatsapp_supervisor: Arc::new(WhatsAppSupervisor::new(
                db_path.clone(),
                sessions.clone(),
                events,
            )),
            whatsapp_login_manager: Arc::new(WhatsAppLoginManager::new(
                db_path.clone(),
                sessions,
                None,
            )),
        };
        let app = AppHandle::new(Ports::noop());
        assert!(app.manage(state));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let handle = runtime.handle().clone();
        let provider: CoreProvider = Arc::new(move || Ok((app.clone(), handle.clone())));
        let mut registry = Registry::default();
        register(&mut registry, provider).unwrap();
        let ctx = OpCtx {
            data_dir: dir.path().to_path_buf(),
            events: EventSink::new(Arc::new(Outbox::default())),
        };
        Self {
            _dir: dir,
            db_path,
            repo,
            registry,
            ctx,
            _runtime: runtime,
        }
    }

    fn call(&self, op: &str, args: &Value) -> OpResult {
        let entry = self.registry.get(op).unwrap();
        (entry.run)(&self.ctx, &args.to_string())
    }

    fn call_ok(&self, op: &str, args: &Value) -> Value {
        let text = self.call(op, args).unwrap();
        assert!(!text.contains('\n'), "reply must be one line");
        serde_json::from_str(&text).unwrap()
    }

    fn set_status(&self, status: &str) {
        let conn = rustsale_core::db::open_db_connection(&self.db_path).unwrap();
        conn.execute(
            "UPDATE channel_accounts SET connection_status = ?1",
            [status],
        )
        .unwrap();
    }

    /// One inbound direct message: returns `(conversation_id, channel_account_id, message_id)`.
    fn seed_direct(&self, peer: &str) -> (i64, i64, i64) {
        let applied = self
            .repo
            .apply_normalized_message(&inbound(
                "imei-a",
                peer,
                ConversationKind::Direct,
                &format!("m-{peer}"),
            ))
            .unwrap();
        (
            applied.conversation_id,
            applied.channel_account_id,
            applied.message_id,
        )
    }
}

fn inbound(
    account: &str,
    thread: &str,
    kind: ConversationKind,
    provider_id: &str,
) -> NormalizedMessage {
    NormalizedMessage {
        channel: Channel::Zalo,
        provider_account_key: account.to_owned(),
        account_display_name: Some(account.to_owned()),
        participant: Some(NormalizedIdentity {
            identity_namespace: "zalo_uid".to_owned(),
            external_id: format!("member-{thread}"),
            display_name: Some(format!("Member {thread}")),
            avatar_url: None,
            lead_id: None,
        }),
        sender_is_participant: true,
        external_thread_id: thread.to_owned(),
        conversation_kind: kind,
        conversation_title: Some(format!("Thread {thread}")),
        direction: MessageDirection::Inbound,
        provider_message_id: Some(provider_id.to_owned()),
        provider_client_message_id: Some(format!("client-{provider_id}")),
        local_request_id: None,
        content_type: "text".to_owned(),
        text_content: Some("hello".to_owned()),
        content: json!({"text": "hello"}),
        attachments: Vec::new(),
        reply: None,
        mentions: Vec::new(),
        raw_payload: None,
        provider_timestamp: Some("2026-12-13T00:00:00.000Z".to_owned()),
        ingested_at: "2026-12-13T00:00:01.000Z".to_owned(),
        status: MessageStatus::Received,
    }
}

fn code_of(result: &OpResult) -> i64 {
    match result {
        Err(OpError::Coded { code, .. }) => *code,
        other => panic!("expected a coded error, got {other:?}"),
    }
}

// ---- registration ----

#[test]
fn registers_five_effect_ops_and_one_read_op_with_the_documented_lanes() {
    let fx = Fixture::new();
    for name in NAMES {
        assert_eq!(fx.registry.group_of(name), Some(Group::Effect), "{name}");
    }
    let lane = |name: &str| fx.registry.get(name).unwrap().lane;
    assert_eq!(lane(OP_SEND_MESSAGE), Lane::Fast);
    for name in &NAMES[1..] {
        assert_eq!(lane(name), Lane::Slow, "{name}");
    }
    // The reactions read op (A5-1) is the sixth op: `Read`, `Fast`.
    assert_eq!(
        fx.registry.group_of(OP_MESSAGE_REACTIONS),
        Some(Group::Read)
    );
    assert_eq!(lane(OP_MESSAGE_REACTIONS), Lane::Fast);
    assert_eq!(fx.registry.names().len(), 6);
}

#[test]
fn duplicate_registration_registers_nothing() {
    let provider: CoreProvider = Arc::new(|| Err("not started".to_owned()));
    let mut registry = Registry::default();
    registry
        .register(OP_FORWARD_MESSAGE, Group::Read, Lane::Fast, |_, _| {
            Ok("1".to_owned())
        })
        .unwrap();
    assert_eq!(
        register(&mut registry, provider),
        Err(RegisterError::Duplicate)
    );
    assert_eq!(registry.names(), vec![OP_FORWARD_MESSAGE]);
}

#[test]
fn a_core_that_does_not_start_is_an_internal_error_without_the_detail() {
    let provider: CoreProvider = Arc::new(|| Err("cannot open /secret/path/db".to_owned()));
    let mut registry = Registry::default();
    register(&mut registry, provider).unwrap();
    let ctx = OpCtx {
        data_dir: std::env::temp_dir(),
        events: EventSink::new(Arc::new(Outbox::default())),
    };
    let entry = registry.get(OP_SEND_MESSAGE).unwrap();
    let result = (entry.run)(&ctx, "{}");
    match result {
        Err(OpError::Coded { code, message }) => {
            assert_eq!(code, -109);
            assert!(!message.contains("/secret/path"));
        }
        other => panic!("unexpected {other:?}"),
    }
}

// ---- argument checks ----

#[test]
fn bad_arguments_are_minus_100_and_do_not_echo_the_value() {
    let fx = Fixture::new();
    for name in NAMES {
        let result = fx.call(name, &json!({"conversationId": "secret-value-xyz"}));
        assert_eq!(code_of(&result), -100, "{name}");
        if let Err(OpError::Coded { message, .. }) = &result {
            assert!(!message.contains("secret-value-xyz"));
        }
    }
}

#[test]
fn ids_outside_the_js_safe_range_are_refused() {
    let fx = Fixture::new();
    for bad in [-1_i64, 9_007_199_254_740_993] {
        let result = fx.call(
            OP_SEND_MESSAGE,
            &json!({"conversationId": bad, "channelAccountId": 1, "text": "x"}),
        );
        assert_eq!(code_of(&result), -100, "{bad}");
    }
    let result = fx.call(
        OP_FORWARD_MESSAGE,
        &json!({"clientOperationId": "op", "sourceMessageId": 1, "targetConversationIds": [-5]}),
    );
    assert_eq!(code_of(&result), -100);
    assert_eq!(code_of(&Err(id_out_of_range())), -100);
}

// ---- sendMessage ----

#[test]
fn send_to_a_missing_conversation_is_not_found() {
    let fx = Fixture::new();
    let result = fx.call(
        OP_SEND_MESSAGE,
        &json!({"conversationId": 999, "channelAccountId": 999, "text": "hi"}),
    );
    assert_eq!(code_of(&result), -312);
}

#[test]
fn send_to_a_disconnected_account_is_refused_and_a_connected_one_queues_the_message() {
    let fx = Fixture::new();
    let (conversation, account, _) = fx.seed_direct("peer-1");
    let args =
        json!({"conversationId": conversation, "channelAccountId": account, "text": "xin chao"});

    fx.set_status("disconnected");
    assert_eq!(code_of(&fx.call(OP_SEND_MESSAGE, &args)), -301);

    fx.set_status("connected");
    let reply = fx.call_ok(OP_SEND_MESSAGE, &args);
    assert_eq!(reply["conversationId"], json!(conversation));
    assert_eq!(reply["channelAccountId"], json!(account));
}

#[test]
fn send_with_the_account_of_another_conversation_is_invalid_and_empty_text_is_invalid() {
    let fx = Fixture::new();
    let (conv_a, _, _) = fx.seed_direct("peer-1");
    let other = fx
        .repo
        .apply_normalized_message(&inbound(
            "imei-b",
            "peer-2",
            ConversationKind::Direct,
            "m-other",
        ))
        .unwrap();
    fx.set_status("connected");
    let mismatch = fx.call(
        OP_SEND_MESSAGE,
        &json!({"conversationId": conv_a, "channelAccountId": other.channel_account_id, "text": "x"}),
    );
    assert_eq!(code_of(&mismatch), -311);

    let (conversation, account, _) = fx.seed_direct("peer-3");
    let empty = fx.call(
        OP_SEND_MESSAGE,
        &json!({"conversationId": conversation, "channelAccountId": account, "text": "   "}),
    );
    assert_eq!(code_of(&empty), -311);
}

// ---- sendBatch ----

#[test]
fn send_batch_queues_text_parts_and_rejects_an_unknown_tag() {
    let fx = Fixture::new();
    let (conversation, _, _) = fx.seed_direct("peer-1");
    fx.set_status("connected");
    let parts = json!([{"clientPartId": "p0", "type": "text", "text": "mot"}]);
    let ok = fx.call_ok(
        OP_SEND_BATCH,
        &json!({"conversationId": conversation, "clientBatchId": "batch-1", "parts": parts}),
    );
    assert!(ok.is_object());

    let bad_tag = fx.call(
        OP_SEND_BATCH,
        &json!({
            "conversationId": conversation,
            "clientBatchId": "batch-2",
            "parts": parts,
            "messageTag": "NOT_A_TAG"
        }),
    );
    assert!(code_of(&bad_tag) <= -300);
}

#[test]
fn send_batch_checks_ids_inside_the_parts() {
    let fx = Fixture::new();
    let result = fx.call(
        OP_SEND_BATCH,
        &json!({
            "conversationId": 1,
            "clientBatchId": "b",
            "parts": [{"clientPartId": "p", "type": "forward", "sourceMessageId": -4}]
        }),
    );
    assert_eq!(code_of(&result), -100);
}

// ---- startDirect ----

#[test]
fn start_direct_on_a_missing_account_is_a_coded_error() {
    let fx = Fixture::new();
    let result = fx.call(
        OP_START_DIRECT,
        &json!({"channelAccountId": 12345, "phoneOrExternalId": "0901234567", "initialMessage": "hi"}),
    );
    let code = match &result {
        Err(OpError::Coded { code, .. }) => *code,
        Err(OpError::Domain(_)) => 0,
        Ok(text) => panic!("unexpected success {text}"),
    };
    assert!(code == -312 || code == -311 || code == 0, "{code}");
}

// ---- forwardMessage ----

#[test]
fn forward_without_targets_is_a_typed_error() {
    let fx = Fixture::new();
    let (_, _, message) = fx.seed_direct("peer-1");
    let result = fx.call(
        OP_FORWARD_MESSAGE,
        &json!({"clientOperationId": "fwd-1", "sourceMessageId": message, "targetConversationIds": []}),
    );
    assert!(code_of(&result) <= -300);
}

// ---- importGroupMembers ----

#[test]
fn import_group_members_uses_snake_case_and_counts_the_new_lead() {
    let fx = Fixture::new();
    let group = fx
        .repo
        .apply_normalized_message(&inbound(
            "imei-a",
            "group-1",
            ConversationKind::Group,
            "g-1",
        ))
        .unwrap();
    let reply = fx.call_ok(
        OP_IMPORT_GROUP_MEMBERS,
        &json!({
            "conversation_id": group.conversation_id,
            "members": [{
                "identity_id": group.identity_id,
                "external_id": "member-group-1",
                "display_name": "Member group-1",
                "avatar_url": null,
                "phone": null
            }],
            "category_ids": [],
            "new_category_name": null,
            "group_title": "Thread group-1",
            "skip_existing": true
        }),
    );
    assert_eq!(reply["imported_count"], json!(1));
    assert!(reply.get("updated_count").is_some());
    assert!(reply.get("skipped_count").is_some());
    assert!(reply.get("assigned_category_ids").is_some());
}

#[test]
fn import_group_members_refuses_camel_case_and_out_of_range_categories() {
    let fx = Fixture::new();
    let camel = fx.call(
        OP_IMPORT_GROUP_MEMBERS,
        &json!({"conversationId": 1, "members": [], "categoryIds": [], "groupTitle": "g"}),
    );
    assert_eq!(code_of(&camel), -100);
    let huge = fx.call(
        OP_IMPORT_GROUP_MEMBERS,
        &json!({"conversation_id": 1, "members": [], "category_ids": [3_000_000_000_i64], "group_title": "g"}),
    );
    assert_eq!(code_of(&huge), -100);
}

// ---- errors ----

#[test]
fn error_codes_are_stable() {
    assert_eq!(code_number(ConversationErrorCode::CapabilityDenied), -300);
    assert_eq!(
        code_number(ConversationErrorCode::AccountDisconnected),
        -301
    );
    assert_eq!(code_number(ConversationErrorCode::InvalidRequest), -311);
    assert_eq!(code_number(ConversationErrorCode::NotFound), -312);
    assert_eq!(
        code_number(ConversationErrorCode::MentionDirectConversationUnsupported),
        -327
    );
}

#[test]
fn core_text_is_sorted_and_schema_faults_are_hidden() {
    assert_eq!(
        code_of(&Err(from_core_text("conversation 5 not found".into()))),
        -312
    );
    assert_eq!(code_of(&Err(from_core_text("invalid phone".into()))), -311);
    assert_eq!(
        code_of(&Err(from_core_text("account is disconnected".into()))),
        -301
    );
    // A5-6: a transient SQLite lock is the retryable busy code, never a refused request.
    for text in [
        "database is locked",
        "error returned from database: (code: 5) database table is locked",
        "SQLITE_BUSY: cannot start a transaction",
    ] {
        assert_eq!(code_of(&Err(from_core_text(text.into()))), -108, "{text}");
    }
    let locked = ConversationCommandError {
        code: ConversationErrorCode::ProviderFailure,
        message: "database is locked".into(),
    };
    assert_eq!(code_of(&Err(from_command_error(&locked))), -108);
    match from_core_text("something odd".into()) {
        OpError::Domain(text) => assert_eq!(text, "something odd"),
        other => panic!("unexpected {other:?}"),
    }
    match from_core_text("no such table: secret_table".into()) {
        OpError::Coded { code, message } => {
            assert_eq!(code, -109);
            assert!(!message.contains("secret_table"));
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn typed_and_send_target_errors_keep_their_codes() {
    let typed = ConversationCommandError {
        code: ConversationErrorCode::ForwardTargetLimitExceeded,
        message: "too many targets".to_owned(),
    };
    assert_eq!(code_of(&Err(from_command_error(&typed))), -321);
    assert_eq!(
        code_of(&Err(from_send_target(
            &SendTargetError::ConversationNotFound(1)
        ))),
        -312
    );
    assert_eq!(
        code_of(&Err(from_send_target(&SendTargetError::AccountMismatch {
            account_id: 1,
            conversation_id: 2
        }))),
        -311
    );
    match from_send_target(&SendTargetError::Database("SELECT secret FROM t".into())) {
        OpError::Coded { code, message } => {
            assert_eq!(code, -109);
            assert!(!message.contains("SELECT"));
        }
        other => panic!("unexpected {other:?}"),
    }
}

// ---- core_host ----

#[test]
fn core_host_start_is_single_and_shut_down_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let host = CoreHost::new(dir.path().join("data")).unwrap();
    assert!(!host.is_started());
    let provider = host.provider();
    let (app_a, _) = provider().unwrap();
    let (app_b, _) = provider().unwrap();
    assert!(host.is_started());
    {
        let first = app_a.state::<ConversationState>().unwrap();
        let second = app_b.state::<ConversationState>().unwrap();
        assert!(
            Arc::ptr_eq(&first.service, &second.service),
            "both handles must see the one ConversationState"
        );
    }
    drop((app_a, app_b));
    host.shutdown();
    assert!(!host.is_started());
}
