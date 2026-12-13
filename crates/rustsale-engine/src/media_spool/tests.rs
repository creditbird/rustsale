//! Unit and containment tests for `media_spool` (RS-V4 #184).

use super::*;
use crate::dispatch::{EventSink, OpCtx};
use crate::outbox::Outbox;
use crate::proto::ERR_INVALID_REQUEST;
use rustsale_core::conversation::error::ConversationErrorCode;
use rustsale_core::conversation::events::ConversationEventPublisher;
use rustsale_core::conversation::facebook::client::RealFacebookGraphClient;
use rustsale_core::conversation::facebook::supervisor::FacebookMessengerSupervisor;
use rustsale_core::conversation::repository::{
    ConversationRepository, NormalizedAttachment, NormalizedIdentity, NormalizedMessage,
};
use rustsale_core::conversation::service::ConversationService;
use rustsale_core::conversation::types::{
    Channel, ConversationKind, MessageDirection, MessageStatus,
};
use rustsale_core::conversation::whatsapp::login::WhatsAppLoginManager;
use rustsale_core::conversation::whatsapp::supervisor::WhatsAppSupervisor;
use rustsale_core::conversation::zalo::client::RealZaloClientFactory;
use rustsale_core::conversation::zalo::supervisor::ZaloSessionSupervisor;
use rustsale_core::host::{AppHandle, Ports};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tempfile::TempDir;

/// Minimal valid 1x1 transparent PNG image (67 bytes).
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

const TINY_PNG_DATA_URL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";

struct Fixture {
    dir: TempDir,
    db_path: String,
    spool_root: PathBuf,
    repo: Arc<ConversationRepository>,
    registry: Registry,
    ctx: OpCtx,
    provider: CoreProvider,
    // Dropped last so the core handle never outlives its runtime.
    _runtime: tokio::runtime::Runtime,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Self::with_dir(dir)
    }

    fn with_dir(dir: TempDir) -> Self {
        let db_path = dir.path().join("rustsale.db").to_str().unwrap().to_owned();
        rustsale_core::db::init_db(&db_path).unwrap();
        let spool_root = dir.path().join("attachments-spool");
        let sessions = dir.path().join("whatsapp-sessions");
        let repo = Arc::new(ConversationRepository::new(db_path.clone()));
        let events = Arc::new(ConversationEventPublisher::new(64));
        let service = Arc::new(ConversationService::new(
            repo.clone(),
            events.clone(),
            spool_root.clone(),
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
        register(&mut registry, CoreProvider::clone(&provider), dir.path()).unwrap();
        let ctx = OpCtx {
            data_dir: dir.path().to_path_buf(),
            events: EventSink::new(Arc::new(Outbox::default())),
        };
        Self {
            dir,
            db_path,
            spool_root,
            repo,
            registry,
            ctx,
            provider,
            _runtime: runtime,
        }
    }

    fn call(&self, op: &str, args: &Value) -> OpResult {
        let entry = self.registry.get(op).unwrap();
        (entry.run)(&self.ctx, &args.to_string())
    }

    fn call_ok(&self, op: &str, args: &Value) -> Value {
        let text = self.call(op, args).unwrap();
        assert!(!text.contains('\n'), "NDJSON reply must be single-line");
        serde_json::from_str(&text).unwrap()
    }

    fn attachment_spool_dir(&self) -> PathBuf {
        self.dir.path().join(ATTACHMENT_SPOOL_DIR)
    }

    fn qr_spool_dir(&self) -> PathBuf {
        self.dir.path().join(QR_SPOOL_DIR)
    }

    fn seed_conversation_with_attachment(
        &self,
        peer: &str,
        local_path: Option<&str>,
        thumbnail_url: Option<&str>,
    ) -> (i64, i64) {
        let applied = self
            .repo
            .apply_normalized_message(&NormalizedMessage {
                channel: Channel::Zalo,
                provider_account_key: "imei-media".to_owned(),
                account_display_name: Some("Zalo Media".to_owned()),
                participant: Some(NormalizedIdentity {
                    identity_namespace: "zalo_uid".to_owned(),
                    external_id: format!("peer-{peer}"),
                    display_name: Some(format!("Peer {peer}")),
                    avatar_url: None,
                    lead_id: None,
                }),
                sender_is_participant: true,
                external_thread_id: peer.to_owned(),
                conversation_kind: ConversationKind::Direct,
                conversation_title: Some(format!("Thread {peer}")),
                direction: MessageDirection::Inbound,
                provider_message_id: Some(format!("msg-{peer}")),
                provider_client_message_id: Some(format!("cmsg-{peer}")),
                local_request_id: None,
                content_type: "image".to_owned(),
                text_content: None,
                content: json!({"text": ""}),
                attachments: vec![NormalizedAttachment {
                    provider_attachment_id: Some(format!("att-{peer}")),
                    media_type: "image".to_owned(),
                    mime_type: "image/png".to_owned(),
                    file_name: Some("sample.png".to_owned()),
                    size_bytes: Some(TINY_PNG.len() as u64),
                    remote_url: Some("https://cdn.example.com/sample.png".to_owned()),
                    thumbnail_url: thumbnail_url.map(str::to_owned),
                    metadata_json: Some(json!({"width": 1, "height": 1})),
                }],
                reply: None,
                mentions: Vec::new(),
                raw_payload: None,
                provider_timestamp: Some("2026-12-13T00:00:00.000Z".to_owned()),
                ingested_at: "2026-12-13T00:00:01.000Z".to_owned(),
                status: MessageStatus::Received,
            })
            .unwrap();

        let conn = rustsale_core::db::open_db_connection(&self.db_path).unwrap();
        let att_id: i64 = conn
            .query_row(
                "SELECT id FROM message_attachments WHERE message_id = ?1 LIMIT 1",
                [applied.message_id],
                |row| row.get(0),
            )
            .unwrap();
        if let Some(lp) = local_path {
            conn.execute(
                &format!("UPDATE message_attachments SET local_path = ?1 WHERE id = {att_id}"),
                [lp],
            )
            .unwrap();
        }
        (applied.conversation_id, att_id)
    }
}

fn code_of(result: &OpResult) -> i64 {
    match result {
        Err(OpError::Coded { code, .. }) => *code,
        other => panic!("expected coded OpError, got {other:?}"),
    }
}

#[cfg(unix)]
fn mode_of(path: &std::path::Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

// ---- registration & startup sweeps ----

#[test]
fn registers_all_five_ops_with_expected_groups_and_lanes() {
    let fx = Fixture::new();
    let expected = [
        (OP_STAGE_ATTACHMENT_PATHS, Group::Effect, Lane::Slow),
        (OP_DISCARD_STAGED_ATTACHMENT, Group::Effect, Lane::Slow),
        (OP_DOWNLOAD_ATTACHMENT, Group::Effect, Lane::Slow),
        (OP_STAGED_ATTACHMENT_INFO, Group::Read, Lane::Fast),
        (OP_WHATSAPP_QR_PNG_PATH, Group::Effect, Lane::Fast),
    ];
    for (name, group, lane) in expected {
        assert_eq!(fx.registry.group_of(name), Some(group), "{name}");
        assert_eq!(fx.registry.get(name).unwrap().lane, lane, "{name}");
    }
    assert_eq!(fx.registry.names().len(), 5);

    // Duplicate registration is atomic and refuses without mutating.
    let mut dup = Registry::default();
    dup.register(OP_WHATSAPP_QR_PNG_PATH, Group::Read, Lane::Fast, |_, _| {
        Ok(String::from("null"))
    })
    .unwrap();
    assert_eq!(
        register(&mut dup, CoreProvider::clone(&fx.provider), fx.dir.path()),
        Err(RegisterError::Duplicate)
    );
    assert_eq!(dup.names(), vec![OP_WHATSAPP_QR_PNG_PATH]);
}

#[test]
fn register_sweeps_orphan_attachment_and_wa_qr_spools_preserving_zalo_qr() {
    let dir = tempfile::tempdir().unwrap();
    let att_spool = dir.path().join(ATTACHMENT_SPOOL_DIR);
    let qr_spool = dir.path().join(QR_SPOOL_DIR);
    fs::create_dir_all(&att_spool).unwrap();
    fs::create_dir_all(&qr_spool).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&att_spool, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&qr_spool, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let orphan_att = att_spool.join("orphan.png");
    let orphan_subdir = att_spool.join("nested");
    fs::write(&orphan_att, TINY_PNG).unwrap();
    fs::create_dir_all(&orphan_subdir).unwrap();
    fs::write(orphan_subdir.join("inner.txt"), b"stale").unwrap();

    let orphan_wa_qr = qr_spool.join("wa-deadbeef12345678.png");
    let orphan_wa_tmp = qr_spool.join(".wa-tmp-999-1.tmp");
    let zalo_qr = qr_spool.join("zalo-qr-123-456.png");
    fs::write(&orphan_wa_qr, TINY_PNG).unwrap();
    fs::write(&orphan_wa_tmp, b"partial").unwrap();
    fs::write(&zalo_qr, TINY_PNG).unwrap();

    let _fx = Fixture::with_dir(dir);

    assert!(!orphan_att.exists(), "orphan attachment must be swept");
    assert!(!orphan_subdir.exists(), "orphan subdir must be swept");
    assert!(!orphan_wa_qr.exists(), "orphan wa-*.png must be swept");
    assert!(!orphan_wa_tmp.exists(), "orphan .wa-tmp-* must be swept");
    assert!(zalo_qr.exists(), "zalo-qr-*.png must remain untouched");

    #[cfg(unix)]
    {
        assert_eq!(mode_of(&att_spool), 0o700);
        assert_eq!(mode_of(&qr_spool), 0o700);
    }
}

// ---- stageAttachmentPaths & discardStagedAttachment & stagedAttachmentInfo ----

#[test]
fn stage_info_and_discard_round_trip_unlinks_temp_input_and_emits_no_base64() {
    let fx = Fixture::new();
    let (conv_id, _att_id) = fx.seed_conversation_with_attachment("p1", None, None);

    let input_file = fx.attachment_spool_dir().join("upload-1.png");
    fs::write(&input_file, TINY_PNG).unwrap();

    let raw_reply = fx
        .call(
            OP_STAGE_ATTACHMENT_PATHS,
            &json!({
                "conversationId": conv_id,
                "paths": [input_file.to_str().unwrap()],
            }),
        )
        .unwrap();
    assert!(
        !raw_reply.contains("data:") && !raw_reply.contains("base64"),
        "stageAttachmentPaths must never emit base64: {raw_reply}"
    );
    assert!(
        !input_file.exists(),
        "RAII guard must unlink temporary file in attachment-spool immediately"
    );

    let items: Value = serde_json::from_str(&raw_reply).unwrap();
    let arr = items.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    let staged_id = arr[0]["stagedAttachmentId"].as_str().unwrap().to_owned();
    assert!(staged_id.starts_with("stage-"));
    assert_eq!(arr[0]["mimeType"].as_str(), Some("image/png"));
    assert_eq!(arr[0]["fileName"].as_str(), Some("upload-1.png"));

    // stagedAttachmentInfo by stagedAttachmentId
    let info_raw = fx
        .call(
            OP_STAGED_ATTACHMENT_INFO,
            &json!({ "stagedAttachmentId": staged_id }),
        )
        .unwrap();
    assert!(
        !info_raw.contains("data:") && !info_raw.contains("base64"),
        "stagedAttachmentInfo must never emit base64: {info_raw}"
    );
    let info: Value = serde_json::from_str(&info_raw).unwrap();
    let staged_path = PathBuf::from(info["localPath"].as_str().unwrap());
    assert!(staged_path.starts_with(fs::canonicalize(&fx.spool_root).unwrap()));
    assert!(staged_path.is_file());
    assert_eq!(
        info["stagedAttachmentId"].as_str(),
        Some(staged_id.as_str())
    );
    assert_eq!(info["mimeType"].as_str(), Some("image/png"));
    assert_eq!(info["fileName"].as_str(), Some("upload-1.png"));
    assert_eq!(info["sizeBytes"].as_u64(), Some(TINY_PNG.len() as u64));

    // stagedAttachmentInfo also accepts stagedAttachmentId inside `localPath` (native parity)
    let info_via_lp = fx.call_ok(
        OP_STAGED_ATTACHMENT_INFO,
        &json!({ "localPath": staged_id }),
    );
    assert_eq!(info_via_lp, info);

    // stagedAttachmentInfo by canonical spool localPath enriches from DB
    let info_by_abs = fx.call_ok(
        OP_STAGED_ATTACHMENT_INFO,
        &json!({ "localPath": staged_path.to_str().unwrap() }),
    );
    assert_eq!(info_by_abs, info);

    // discardStagedAttachment deletes staged file and marks DB row discarded
    let discarded = fx.call_ok(
        OP_DISCARD_STAGED_ATTACHMENT,
        &json!({ "stagedAttachmentId": staged_id }),
    );
    assert!(discarded.is_null());
    assert!(!staged_path.exists());

    // Subsequent info call reports NotFound
    let after_discard = fx.call(
        OP_STAGED_ATTACHMENT_INFO,
        &json!({ "stagedAttachmentId": staged_id }),
    );
    assert_eq!(
        code_of(&after_discard),
        code_number(ConversationErrorCode::NotFound)
    );
}

#[test]
fn stage_attachment_paths_supports_snake_case_empty_list_and_cleans_up_on_core_error() {
    let fx = Fixture::new();
    let (conv_id, _) = fx.seed_conversation_with_attachment("p2", None, None);

    // Empty paths list -> []
    let empty = fx.call_ok(
        OP_STAGE_ATTACHMENT_PATHS,
        &json!({ "conversation_id": conv_id, "paths": [] }),
    );
    assert_eq!(empty, json!([]));

    // Executable file passes containment, is rejected by core stager, and RAII still unlinks it.
    let exe_file = fx.attachment_spool_dir().join("payload.exe");
    fs::write(&exe_file, b"MZ\x90\x00dummy").unwrap();
    let res = fx.call(
        OP_STAGE_ATTACHMENT_PATHS,
        &json!({
            "conversation_id": conv_id,
            "paths": [exe_file.to_str().unwrap()],
        }),
    );
    assert_eq!(
        code_of(&res),
        code_number(ConversationErrorCode::UnsupportedMedia)
    );
    assert!(
        !exe_file.exists(),
        "RAII guard must unlink staged temp input even when core rejects the file"
    );
}

#[test]
fn stage_attachment_paths_enforces_containment_size_cap_and_rejects_symlinks() {
    let fx = Fixture::new();
    let (conv_id, _) = fx.seed_conversation_with_attachment("p3", None, None);

    let outside = fx.dir.path().join("outside.png");
    fs::write(&outside, TINY_PNG).unwrap();

    let nested_dir = fx.attachment_spool_dir().join("sub");
    fs::create_dir_all(&nested_dir).unwrap();
    let nested_file = nested_dir.join("nested.png");
    fs::write(&nested_file, TINY_PNG).unwrap();

    let traversal = format!(
        "{}/../outside.png",
        fx.attachment_spool_dir().to_str().unwrap()
    );

    for bad_path in [
        "",
        "relative.png",
        "/tmp/bad\0name.png",
        outside.to_str().unwrap(),
        nested_file.to_str().unwrap(),
        traversal.as_str(),
        fx.attachment_spool_dir().to_str().unwrap(),
    ] {
        let res = fx.call(
            OP_STAGE_ATTACHMENT_PATHS,
            &json!({ "conversationId": conv_id, "paths": [bad_path] }),
        );
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST, "path={bad_path:?}");
    }

    // Outside file must never be deleted on rejection.
    assert!(outside.exists());

    // Symlink inside attachment-spool pointing outside must be rejected.
    #[cfg(unix)]
    {
        let link = fx.attachment_spool_dir().join("escape.png");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let res = fx.call(
            OP_STAGE_ATTACHMENT_PATHS,
            &json!({ "conversationId": conv_id, "paths": [link.to_str().unwrap()] }),
        );
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST);
        assert!(outside.exists());
        let _ = fs::remove_file(&link);
    }

    // File exceeding 25 MiB cap is rejected with FileTooLarge and unlinked from attachment-spool.
    let huge = fx.attachment_spool_dir().join("huge.bin");
    let f = fs::File::create(&huge).unwrap();
    f.set_len(MAX_STAGE_ATTACHMENT_BYTES + 1).unwrap();
    drop(f);
    let oversized = fx.call(
        OP_STAGE_ATTACHMENT_PATHS,
        &json!({ "conversationId": conv_id, "paths": [huge.to_str().unwrap()] }),
    );
    assert_eq!(
        code_of(&oversized),
        code_number(ConversationErrorCode::FileTooLarge)
    );
    assert!(
        !huge.exists(),
        "oversized file inside attachment-spool should be unlinked"
    );
}

#[test]
fn staged_attachment_info_rejects_traversal_outside_and_symlink_paths() {
    let fx = Fixture::new();
    let outside = fx.dir.path().join("secret.txt");
    fs::write(&outside, b"top-secret").unwrap();

    // Sibling directory sharing the same prefix as attachments-spool
    let sibling = fx.dir.path().join("attachments-spool-evil");
    fs::create_dir_all(&sibling).unwrap();
    let sibling_file = sibling.join("leak.png");
    fs::write(&sibling_file, TINY_PNG).unwrap();

    let traversal = format!("{}/../secret.txt", fx.spool_root.to_str().unwrap());

    for bad in [
        "",
        "relative/file.png",
        "/tmp/bad\0.png",
        outside.to_str().unwrap(),
        sibling_file.to_str().unwrap(),
        traversal.as_str(),
        fx.spool_root.to_str().unwrap(),
    ] {
        let res = fx.call(OP_STAGED_ATTACHMENT_INFO, &json!({ "localPath": bad }));
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST, "bad={bad:?}");
    }

    #[cfg(unix)]
    {
        let link = fx.spool_root.join("symlink-escape.png");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let res = fx.call(
            OP_STAGED_ATTACHMENT_INFO,
            &json!({ "localPath": link.to_str().unwrap() }),
        );
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST);
        let _ = fs::remove_file(&link);
    }
}

// ---- downloadAttachment ----

#[test]
fn download_attachment_verifies_spool_local_path_and_strips_data_urls() {
    let fx = Fixture::new();
    let cached_file = fx.spool_root.join("cached-att.png");
    fs::write(&cached_file, TINY_PNG).unwrap();

    let (_conv_id, att_id) =
        fx.seed_conversation_with_attachment("dl-local", Some(cached_file.to_str().unwrap()), None);

    let raw = fx
        .call(OP_DOWNLOAD_ATTACHMENT, &json!({ "attachmentId": att_id }))
        .unwrap();
    assert!(
        !raw.contains("data:") && !raw.contains("base64"),
        "downloadAttachment must never send base64 over NDJSON: {raw}"
    );
    let reply: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(reply["id"].as_i64(), Some(att_id));
    assert_eq!(reply["mimeType"].as_str(), Some("image/png"));
    assert_eq!(
        reply["localPath"].as_str(),
        Some(fs::canonicalize(&cached_file).unwrap().to_str().unwrap())
    );
    assert!(reply["thumbnailUrl"].is_null());
}

#[test]
fn download_attachment_materializes_cached_data_url_into_spool_without_base64_on_wire() {
    let fx = Fixture::new();
    let (_conv_id, att_id) =
        fx.seed_conversation_with_attachment("dl-dataurl", None, Some(TINY_PNG_DATA_URL));

    let raw = fx
        .call(OP_DOWNLOAD_ATTACHMENT, &json!({ "attachmentId": att_id }))
        .unwrap();
    assert!(
        !raw.contains("data:") && !raw.contains("base64"),
        "downloadAttachment must never emit data: base64: {raw}"
    );
    let reply: Value = serde_json::from_str(&raw).unwrap();
    let local_path = PathBuf::from(reply["localPath"].as_str().unwrap());
    assert!(local_path.starts_with(fs::canonicalize(&fx.spool_root).unwrap()));
    assert_eq!(fs::read(&local_path).unwrap(), TINY_PNG);
    assert!(reply["thumbnailUrl"].is_null());

    #[cfg(unix)]
    assert_eq!(mode_of(&local_path), 0o600);
}

#[test]
fn download_attachment_rejects_local_path_outside_spool() {
    let fx = Fixture::new();
    let outside = fx.dir.path().join("outside-secret.png");
    fs::write(&outside, TINY_PNG).unwrap();

    let (_conv_id, att_id) =
        fx.seed_conversation_with_attachment("dl-escape", Some(outside.to_str().unwrap()), None);

    let res = fx.call(OP_DOWNLOAD_ATTACHMENT, &json!({ "attachmentId": att_id }));
    assert_eq!(code_of(&res), ERR_INVALID_REQUEST);
}

// ---- whatsappQrPngPath ----

#[test]
fn whatsapp_qr_png_path_renders_0600_png_replaces_previous_and_cleans_up_on_drop() {
    let fx = Fixture::new();

    let raw1 = fx
        .call(
            OP_WHATSAPP_QR_PNG_PATH,
            &json!({ "qrRaw": "2@AbCdEfGhIjKlMnOpQrStUvWxYz+/=,1234567890" }),
        )
        .unwrap();
    assert!(
        !raw1.contains("data:") && !raw1.contains("base64"),
        "whatsappQrPngPath must never emit base64: {raw1}"
    );
    let reply1: Value = serde_json::from_str(&raw1).unwrap();
    let path1 = PathBuf::from(reply1["qrPath"].as_str().unwrap());
    assert!(path1.starts_with(fs::canonicalize(fx.qr_spool_dir()).unwrap()));
    assert!(path1
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with(WA_QR_FILE_PREFIX));
    let png1 = fs::read(&path1).unwrap();
    assert!(png1.starts_with(b"\x89PNG\r\n\x1a\n"));

    #[cfg(unix)]
    {
        assert_eq!(mode_of(&fx.qr_spool_dir()), 0o700);
        assert_eq!(mode_of(&path1), 0o600);
    }

    // Same qrRaw returns the same path and keeps the file intact.
    let reply1_again = fx.call_ok(
        OP_WHATSAPP_QR_PNG_PATH,
        &json!({ "qr_raw": "2@AbCdEfGhIjKlMnOpQrStUvWxYz+/=,1234567890" }),
    );
    assert_eq!(reply1_again["qrPath"].as_str(), path1.to_str());
    assert!(path1.exists());

    // New qrRaw creates a new wa-*.png and unlinks the previous one.
    let reply2 = fx.call_ok(
        OP_WHATSAPP_QR_PNG_PATH,
        &json!({ "qrRaw": "2@SecondQrTokenValue9876543210" }),
    );
    let path2 = PathBuf::from(reply2["qrPath"].as_str().unwrap());
    assert_ne!(path1, path2);
    assert!(path2.exists());
    assert!(
        !path1.exists(),
        "previous wa-*.png must be deleted when replaced by a newer QR"
    );

    // Dropping the registry (engine shutdown / session end) deletes the remaining active wa-*.png.
    let keep_dir = fx.dir;
    drop(fx.registry);
    assert!(
        !path2.exists(),
        "active wa-*.png must be removed when the engine registry is dropped"
    );
    drop(keep_dir);
}

#[test]
fn whatsapp_qr_png_path_validates_length_bounds_and_rejects_symlinks() {
    let fx = Fixture::new();

    for empty in ["", "   ", "\n\t"] {
        let res = fx.call(OP_WHATSAPP_QR_PNG_PATH, &json!({ "qrRaw": empty }));
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST, "empty={empty:?}");
    }

    // Exact maximum (2331 B) succeeds.
    let max_ok = fx.call_ok(
        OP_WHATSAPP_QR_PNG_PATH,
        &json!({ "qrRaw": "x".repeat(MAX_WA_QR_BYTES) }),
    );
    assert!(PathBuf::from(max_ok["qrPath"].as_str().unwrap()).is_file());

    // 2332 B is refused before encoding.
    let too_long = fx.call(
        OP_WHATSAPP_QR_PNG_PATH,
        &json!({ "qrRaw": "x".repeat(MAX_WA_QR_BYTES + 1) }),
    );
    assert_eq!(code_of(&too_long), ERR_INVALID_REQUEST);

    // Symlink in place of qr-spool is refused.
    #[cfg(unix)]
    {
        let dir2 = tempfile::tempdir().unwrap();
        let target_dir = dir2.path().join("real-target");
        fs::create_dir_all(&target_dir).unwrap();
        let symlink_qr_spool = dir2.path().join(QR_SPOOL_DIR);
        let kept_file = target_dir.join("wa-should-stay.png");
        fs::write(&kept_file, TINY_PNG).unwrap();
        std::os::unix::fs::symlink(&target_dir, &symlink_qr_spool).unwrap();

        // Startup sweep refuses symlinked qr-spool and leaves target directory untouched.
        sweep_whatsapp_qr_spool(dir2.path());
        assert!(
            kept_file.exists(),
            "sweep must not follow symlinked qr-spool"
        );

        let bad_ctx = OpCtx {
            data_dir: dir2.path().to_path_buf(),
            events: EventSink::new(Arc::new(Outbox::default())),
        };
        let entry = fx.registry.get(OP_WHATSAPP_QR_PNG_PATH).unwrap();
        let res = (entry.run)(&bad_ctx, &json!({ "qrRaw": "2@symlink-test" }).to_string());
        assert_eq!(code_of(&res), ERR_INVALID_REQUEST);

        // Symlink placed at the target `wa-<hash>.png` path inside qr-spool is refused and never overwritten.
        let qr_for_link = "2@target-symlink-test";
        let target_name = format!(
            "{WA_QR_FILE_PREFIX}{}.png",
            containment::sha256_prefix_hex(qr_for_link.as_bytes())
        );
        let victim = fx.dir.path().join("victim.txt");
        fs::write(&victim, b"do-not-overwrite").unwrap();
        let sym = fx.qr_spool_dir().join(&target_name);
        std::os::unix::fs::symlink(&victim, &sym).unwrap();
        let res_target = fx.call(OP_WHATSAPP_QR_PNG_PATH, &json!({ "qrRaw": qr_for_link }));
        assert_eq!(code_of(&res_target), ERR_INVALID_REQUEST);
        assert_eq!(fs::read(&victim).unwrap(), b"do-not-overwrite");
        let _ = fs::remove_file(&sym);
    }
}

#[test]
fn internal_spool_errors_do_not_leak_paths_or_os_messages() {
    let fx = Fixture::new();
    let blocker = fx.dir.path().join("not-a-dir");
    fs::write(&blocker, b"x").unwrap();

    let bad_ctx = OpCtx {
        data_dir: blocker.clone(),
        events: EventSink::new(Arc::new(Outbox::default())),
    };
    let entry = fx.registry.get(OP_WHATSAPP_QR_PNG_PATH).unwrap();
    let res = (entry.run)(
        &bad_ctx,
        &json!({ "qrRaw": "2@internal-err-test" }).to_string(),
    );
    match res {
        Err(OpError::Coded { code, message }) => {
            assert_eq!(code, crate::proto::ERR_INTERNAL);
            assert!(
                !message.contains("not-a-dir") && !message.contains(':'),
                "ERR_INTERNAL message must not leak paths or raw OS errors: {message}"
            );
        }
        other => panic!("expected coded ERR_INTERNAL, got {other:?}"),
    }
}

#[test]
fn stage_attachment_paths_keeps_the_picked_file_names_and_is_compatible_without_them() {
    let fx = Fixture::new();
    let (conv_id, _) = fx.seed_conversation_with_attachment("p-names", None, None);

    let named = fx.attachment_spool_dir().join("0a1b2c3d.txt");
    fs::write(&named, b"hello").unwrap();
    let plain = fx.attachment_spool_dir().join("4e5f6a7b.txt");
    fs::write(&plain, b"world").unwrap();

    let reply = fx.call_ok(
        OP_STAGE_ATTACHMENT_PATHS,
        &json!({
            "conversationId": conv_id,
            "paths": [named.to_str().unwrap()],
            "fileNames": ["../bao-gia-khach.txt"],
        }),
    );
    assert_eq!(reply[0]["fileName"], "bao-gia-khach.txt");

    let reply = fx.call_ok(
        OP_STAGE_ATTACHMENT_PATHS,
        &json!({ "conversationId": conv_id, "paths": [plain.to_str().unwrap()] }),
    );
    assert_eq!(reply[0]["fileName"], "4e5f6a7b.txt");
}
