use super::args::{
    ConversationIdArgs, RecallMessageArgs, ReconnectArgs, SearchStickersArgs, SessionKeyArgs,
    SetReactionArgs, StartQrLoginArgs, StartZaloOutreachArgs, StickerDetailArgs,
    DEFAULT_STICKER_LIMIT, MAX_STICKER_LIMIT,
};
use super::handlers::{
    run_on_core_runtime, OP_DEEP_SCAN_GROUP_MEMBERS, OP_RECALL_MESSAGE, OP_SEARCH_STICKERS,
    OP_SET_REACTION, OP_START_ZALO_OUTREACH, OP_STICKER_DETAIL, OP_SYNC_ZALO_GROUP_HISTORY,
    OP_ZALO_DELETE_SESSION, OP_ZALO_RECONNECT, OP_ZALO_START_QR_LOGIN, OP_ZALO_VERIFY_SESSION,
};
use super::qr::{
    complete_authenticated_qr_login, dispatch_login_qr_event, write_qr_png_to_spool,
    AuthenticatedQrSession, QrSpoolGuard, SpoolScope, EVENT_ZALO_QR_CODE, EVENT_ZALO_QR_DECLINED,
    EVENT_ZALO_QR_ERROR, EVENT_ZALO_QR_EXPIRED, EVENT_ZALO_QR_SCANNED, MAX_QR_IMAGE_BYTES,
    QR_FILE_PREFIX, QR_FILE_SUFFIX, QR_SPOOL_DIR,
};
use super::redact::{redact_secrets, REDACTED, REDACTED_IMAGE};
use super::{register, CoreProvider};
use crate::dispatch::{EventSink, Group, OpError, RegisterError, Registry};
use crate::outbox::{run_writer, Outbox};
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use rustsale_core::commands::DbState;
use rustsale_core::conversation::commands::ConversationState;
use rustsale_core::conversation::types::ConversationReactionCode;
use rustsale_core::host::Ports;
use rustsale_core::{Core, CoreConfig};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use zca_rs::apis::auth::{LoginQREvent, QRCallbackResult};
use zca_rs::context::ZaloCookie;

/// Minimal valid 1x1 PNG bytes (with genuine 8-byte PNG signature).
const SAMPLE_PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R',
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82,
];

fn unavailable_core_provider() -> CoreProvider {
    Arc::new(|| Err(String::from("test core not started")))
}

fn drain_outbox_events(outbox: &Outbox) -> Vec<Value> {
    outbox.close();
    let mut buf = Vec::new();
    run_writer(outbox, &mut buf).unwrap();
    String::from_utf8(buf)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

fn start_test_core(data_dir: &Path) -> (Core, tokio::runtime::Runtime) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let core = Core::start(
        CoreConfig {
            data_dir: data_dir.to_path_buf(),
            local_api_port: None,
        },
        Ports::noop(),
        rt.handle(),
    )
    .unwrap();
    (core, rt)
}

fn stop_test_core(core: &Core, rt: tokio::runtime::Runtime) {
    if let Ok(conv) = core.handle().state::<ConversationState>() {
        let sup = Arc::clone(&conv.zalo_supervisor);
        rt.block_on(async move {
            sup.stop_all().await;
        });
    }
    rt.shutdown_timeout(Duration::from_millis(200));
}

#[test]
fn register_adds_all_11_zalo_ops_and_sweeps_qr_spool() {
    let dir = TempDir::new().unwrap();
    let spool = dir.path().join(QR_SPOOL_DIR);
    fs::create_dir_all(&spool).unwrap();
    let stale_qr = spool.join(format!("{QR_FILE_PREFIX}stale-1{QR_FILE_SUFFIX}"));
    let keep_other = spool.join("unrelated.txt");
    fs::write(&stale_qr, b"stale").unwrap();
    fs::write(&keep_other, b"keep").unwrap();

    let mut reg = Registry::with_builtin();
    register(&mut reg, unavailable_core_provider(), dir.path()).unwrap();

    assert!(!stale_qr.exists(), "stale QR spool file should be swept");
    assert!(keep_other.exists(), "unrelated files must not be deleted");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&spool).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "qr-spool directory must be mode 0700");
    }

    let expected = [
        (OP_START_ZALO_OUTREACH, Group::Effect),
        (OP_SEARCH_STICKERS, Group::Read),
        (OP_STICKER_DETAIL, Group::Read),
        (OP_RECALL_MESSAGE, Group::Effect),
        (OP_SET_REACTION, Group::Effect),
        (OP_DEEP_SCAN_GROUP_MEMBERS, Group::Effect),
        (OP_SYNC_ZALO_GROUP_HISTORY, Group::Effect),
        (OP_ZALO_START_QR_LOGIN, Group::Effect),
        (OP_ZALO_DELETE_SESSION, Group::Effect),
        (OP_ZALO_VERIFY_SESSION, Group::Effect),
        (OP_ZALO_RECONNECT, Group::Effect),
    ];
    assert_eq!(expected.len(), 11);
    for (name, group) in expected {
        assert_eq!(reg.group_of(name), Some(group), "wrong group for {name}");
    }

    assert_eq!(
        register(&mut reg, unavailable_core_provider(), dir.path()),
        Err(RegisterError::Duplicate)
    );
}

#[test]
fn arg_parsers_accept_camel_and_snake_case_and_reject_invalid_values() {
    // startZaloOutreach
    let parsed = StartZaloOutreachArgs::parse(
        r#"{"imeis":[" imei-1 "],"templateId":5,"leadIds":[1,2],"enableBurstLimit":true,"burstMaxMessages":10,"burstDelaySeconds":30,"interMessageDelaySeconds":2}"#,
    )
    .unwrap();
    assert_eq!(parsed.imeis, vec!["imei-1"]);
    assert_eq!(parsed.template_id, 5);
    assert_eq!(parsed.lead_ids, vec![1, 2]);
    assert_eq!(parsed.enable_burst_limit, Some(true));

    let parsed_snake =
        StartZaloOutreachArgs::parse(r#"{"imeis":["imei-2"],"template_id":3,"lead_ids":[9]}"#)
            .unwrap();
    assert_eq!(parsed_snake.template_id, 3);
    assert_eq!(parsed_snake.lead_ids, vec![9]);

    assert!(matches!(
        StartZaloOutreachArgs::parse(r#"{"imeis":[],"templateId":0,"leadIds":[1]}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));
    assert!(matches!(
        StartZaloOutreachArgs::parse(r#"{"imeis":["  "],"templateId":1,"leadIds":[1]}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));

    // searchStickers
    assert_eq!(
        SearchStickersArgs::parse(r#"{"conversationId":7,"query":"hello"}"#).unwrap(),
        (7, String::from("hello"), DEFAULT_STICKER_LIMIT)
    );
    assert_eq!(
        SearchStickersArgs::parse(r#"{"conversation_id":7,"query":"hi","limit":999}"#).unwrap(),
        (7, String::from("hi"), MAX_STICKER_LIMIT)
    );
    assert!(matches!(
        SearchStickersArgs::parse(r#"{"conversationId":0,"query":"hi"}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));

    // stickerDetail
    assert_eq!(
        StickerDetailArgs::parse(r#"{"conversationId":4,"stickerId":123}"#).unwrap(),
        (4, 123)
    );
    assert_eq!(
        StickerDetailArgs::parse(r#"{"conversation_id":4,"sticker":456}"#).unwrap(),
        (4, 456)
    );

    // recallMessage
    let recall = RecallMessageArgs::parse(r#"{"messageId":42}"#).unwrap();
    assert_eq!(recall.message_id, 42);
    let recall_snake = RecallMessageArgs::parse(r#"{"message_id":43}"#).unwrap();
    assert_eq!(recall_snake.message_id, 43);
    assert!(matches!(
        RecallMessageArgs::parse(r#"{"messageId":-5}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));

    // setReaction
    let reaction = SetReactionArgs::parse(
        r#"{"messageId":11,"reaction":"heart","active":true,"clientMutationId":"mut-1"}"#,
    )
    .unwrap();
    assert_eq!(reaction.message_id, 11);
    assert_eq!(reaction.reaction, ConversationReactionCode::Heart);
    assert!(reaction.active);
    assert_eq!(reaction.client_mutation_id, "mut-1");
    assert!(matches!(
        SetReactionArgs::parse(
            r#"{"messageId":11,"reaction":"heart","active":true,"clientMutationId":"   "}"#
        ),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));

    // deepScanGroupMembers & syncZaloGroupHistory
    assert_eq!(
        ConversationIdArgs::parse(r#"{"conversationId":88}"#).unwrap(),
        88
    );
    assert_eq!(
        ConversationIdArgs::parse(r#"{"conversation_id":89}"#).unwrap(),
        89
    );

    // startQrLogin
    assert!(StartQrLoginArgs::parse("{}").is_ok());
    assert!(matches!(
        StartQrLoginArgs::parse(r#"{"unexpected":true}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));

    // deleteSession / verifySession / reconnect
    assert_eq!(
        SessionKeyArgs::parse(r#"{"imei":" imei-abc "}"#).unwrap(),
        "imei-abc"
    );
    assert_eq!(
        SessionKeyArgs::parse(r#"{"accountKey":"uid-123"}"#).unwrap(),
        "uid-123"
    );
    assert_eq!(
        ReconnectArgs::parse(r#"{"accountKey":"uid-123"}"#).unwrap(),
        "uid-123"
    );
    assert_eq!(
        ReconnectArgs::parse(r#"{"imei":"imei-123"}"#).unwrap(),
        "imei-123"
    );
    assert!(matches!(
        ReconnectArgs::parse(r#"{"accountKey":"bad\nkey"}"#),
        Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            ..
        })
    ));
}

#[test]
fn redactor_removes_cookies_session_keys_and_base64_images() {
    let raw = r#"Zalo error: Cookie: zpsid=SECRET_ZPSID_123; zpw_sek=SECRET_SEK_456; secret_key="SECRET_KEY_789"; cookies_json: [{"name":"zpw_sek","value":"NESTED_SECRET"}]; Authorization: Bearer SUPER_JWT_TOKEN; Authorization: Basic BASIC_SECRET_B64; Authorization: "Bearer QUOTED_JWT_TOKEN"; standalone Bearer STANDALONE_JWT; preview=data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==; svg=data:image/svg+xml;charset=utf-8;base64,PHN2Zz4=; image_base64:"RAWB64BLOB""#;
    let scrubbed = redact_secrets(raw);

    for secret in [
        "SECRET_ZPSID_123",
        "SECRET_SEK_456",
        "SECRET_KEY_789",
        "NESTED_SECRET",
        "SUPER_JWT_TOKEN",
        "BASIC_SECRET_B64",
        "QUOTED_JWT_TOKEN",
        "STANDALONE_JWT",
        "iVBORw0KGgoAAAANSUhEUg==",
        "PHN2Zz4=",
        "RAWB64BLOB",
    ] {
        assert!(
            !scrubbed.contains(secret),
            "secret `{secret}` leaked in redacted output: {scrubbed}"
        );
    }
    assert!(
        !scrubbed.contains(";base64,"),
        "data URL header leaked in redacted output: {scrubbed}"
    );
    assert!(
        !scrubbed.contains("[REDACTED]]"),
        "stray closing bracket left after nested redaction: {scrubbed}"
    );
    assert!(scrubbed.contains(REDACTED));
    assert!(scrubbed.contains(REDACTED_IMAGE));
}

#[test]
fn qr_spool_writes_private_png_enforces_caps_and_cleans_up_on_drop() {
    let dir = TempDir::new().unwrap();
    let encoded = BASE64_STANDARD.encode(SAMPLE_PNG);
    let data_url = format!("data:image/png;base64,{encoded}");

    let path1 = write_qr_png_to_spool(dir.path(), &data_url).unwrap();
    assert!(path1.starts_with(dir.path().join(QR_SPOOL_DIR)));
    assert_eq!(fs::read(&path1).unwrap(), SAMPLE_PNG);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir_mode = fs::metadata(dir.path().join(QR_SPOOL_DIR))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(&path1).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "qr-spool dir must be 0700");
        assert_eq!(file_mode, 0o600, "qr PNG file must be 0600");
    }

    // Reject non-PNG payloads
    let not_png = BASE64_STANDARD.encode(b"not a png image at all");
    assert!(write_qr_png_to_spool(dir.path(), &not_png).is_err());

    // Reject oversized payloads (> 512 KiB)
    let mut oversized = SAMPLE_PNG.to_vec();
    oversized.resize(MAX_QR_IMAGE_BYTES + 1, 0xAA);
    let oversized_b64 = BASE64_STANDARD.encode(&oversized);
    assert!(write_qr_png_to_spool(dir.path(), &oversized_b64).is_err());

    // Guard replaces old files and deletes active file on Drop
    let path2 = write_qr_png_to_spool(dir.path(), &encoded).unwrap();
    {
        let guard = QrSpoolGuard::default();
        guard.record_and_replace(path1.clone());
        assert!(path1.exists());
        guard.record_and_replace(path2.clone());
        assert!(!path1.exists(), "old QR file should be deleted on replace");
        assert!(path2.exists());
    }
    assert!(!path2.exists(), "active QR file must be deleted on Drop");
}

#[test]
fn dispatch_login_qr_event_follows_architecture_rules_and_cancels_on_closed_outbox() {
    let dir = TempDir::new().unwrap();
    let outbox = Arc::new(Outbox::default());
    let sink = EventSink::new(Arc::clone(&outbox));
    let guard = QrSpoolGuard::default();

    let encoded_png = BASE64_STANDARD.encode(SAMPLE_PNG);
    let res = dispatch_login_qr_event(
        LoginQREvent::QRCodeGenerated {
            code: String::from("zalo-qr-raw-challenge-1"),
            image_base64: encoded_png.clone(),
            token: String::from("SENSITIVE_QR_TOKEN_NEVER_EMIT"),
        },
        &sink,
        dir.path(),
        &guard,
    );
    assert_eq!(res, QRCallbackResult::Continue);

    let res = dispatch_login_qr_event(
        LoginQREvent::QRCodeScanned {
            avatar: String::from("https://avatar.example/u.png"),
            display_name: String::from("Nguyen Van A"),
        },
        &sink,
        dir.path(),
        &guard,
    );
    assert_eq!(res, QRCallbackResult::Continue);

    // GotLoginInfo must NEVER emit cookies or credentials over NDJSON
    let res = dispatch_login_qr_event(
        LoginQREvent::GotLoginInfo {
            cookie: vec![ZaloCookie {
                name: String::from("zpw_sek"),
                value: String::from("TOP_SECRET_ZPW_SEK"),
                domain: String::from(".zalo.me"),
                path: String::from("/"),
            }],
            imei: String::from("secret-imei"),
            user_agent: String::from("Mozilla/5.0"),
        },
        &sink,
        dir.path(),
        &guard,
    );
    assert_eq!(res, QRCallbackResult::Continue);

    let res = dispatch_login_qr_event(LoginQREvent::QRCodeExpired, &sink, dir.path(), &guard);
    assert_eq!(res, QRCallbackResult::Continue);

    let res = dispatch_login_qr_event(LoginQREvent::QRCodeDeclined, &sink, dir.path(), &guard);
    assert_eq!(res, QRCallbackResult::Cancel);

    let events = drain_outbox_events(&outbox);
    let raw_dump = serde_json::to_string(&events).unwrap();
    assert!(
        !raw_dump.contains(&encoded_png),
        "image_base64 must never cross NDJSON"
    );
    assert!(
        !raw_dump.contains("image_base64"),
        "image_base64 key must not be emitted"
    );
    assert!(
        !raw_dump.contains("SENSITIVE_QR_TOKEN_NEVER_EMIT"),
        "QR token must not leak"
    );
    assert!(
        !raw_dump.contains("TOP_SECRET_ZPW_SEK"),
        "cookie must never leak"
    );

    let names: Vec<&str> = events
        .iter()
        .filter_map(|v| v.get("event").and_then(Value::as_str))
        .collect();
    assert_eq!(
        names,
        vec![
            EVENT_ZALO_QR_CODE,
            EVENT_ZALO_QR_SCANNED,
            EVENT_ZALO_QR_EXPIRED,
            EVENT_ZALO_QR_DECLINED,
        ]
    );

    let qr_data = &events[0]["data"];
    assert_eq!(qr_data["qr_raw"], "zalo-qr-raw-challenge-1");
    assert_eq!(qr_data["code"], "zalo-qr-raw-challenge-1");
    let qr_path = qr_data["qr_path"].as_str().unwrap();
    assert!(qr_path.starts_with(dir.path().join(QR_SPOOL_DIR).to_str().unwrap()));

    // Outbox is now closed (simulating stdin EOF): next event cancels immediately.
    let res = dispatch_login_qr_event(
        LoginQREvent::QRCodeGenerated {
            code: String::from("after-eof"),
            image_base64: String::new(),
            token: String::new(),
        },
        &sink,
        dir.path(),
        &guard,
    );
    assert_eq!(res, QRCallbackResult::Cancel);
}

#[test]
fn complete_authenticated_qr_login_rejects_missing_uid_without_saving_or_leaking_cookies() {
    let dir = TempDir::new().unwrap();
    let (core, rt) = start_test_core(dir.path());
    let outbox = Arc::new(Outbox::default());
    let sink = EventSink::new(Arc::clone(&outbox));

    let outcome = AuthenticatedQrSession {
        imei: String::from("imei-no-uid-test"),
        user_agent: String::from("Mozilla/5.0"),
        cookies: vec![ZaloCookie {
            name: String::from("zpw_sek"),
            value: String::from("COOKIE_MUST_NOT_LEAK_999"),
            domain: String::from(".zalo.me"),
            path: String::from("/"),
        }],
        display_name: Some(String::from("Tester")),
        avatar: None,
        zalo_uid: Some(String::from("0")),
    };

    let err = rt
        .block_on(complete_authenticated_qr_login(
            core.handle(),
            &sink,
            outcome,
        ))
        .unwrap_err();
    assert!(err.contains("account UID could not be determined"));
    assert!(!err.contains("COOKIE_MUST_NOT_LEAK_999"));

    // Confirm nothing was saved to shared DbState
    {
        let db = core.handle().state::<DbState>().unwrap();
        let conn = db.conn.lock().unwrap();
        let saved = rustsale_core::db::get_zalo_session(&conn, "imei-no-uid-test").unwrap();
        assert!(saved.is_none());
    }

    let events = drain_outbox_events(&outbox);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["event"], EVENT_ZALO_QR_ERROR);
    let dump = serde_json::to_string(&events).unwrap();
    assert!(!dump.contains("COOKIE_MUST_NOT_LEAK_999"));

    stop_test_core(&core, rt);
}

#[test]
fn run_on_core_runtime_unblocks_promptly_when_runtime_shuts_down() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let handle = rt.handle().clone();

    let worker = std::thread::spawn(move || {
        run_on_core_runtime(&handle, async {
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok::<(), OpError>(())
        })
    });

    std::thread::sleep(Duration::from_millis(30));
    let started = Instant::now();
    rt.shutdown_timeout(Duration::from_millis(50));

    let outcome = worker.join().unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "runtime shutdown must unblock waiting op promptly"
    );
    assert!(matches!(
        outcome,
        Err(OpError::Coded {
            code: ERR_INTERNAL,
            ..
        })
    ));
}

/// N2 (#332): a QR PNG written by a login that ends, is cancelled or is dropped never stays in
/// `qr-spool` until the next start.
fn spool_png(dir: &Path) -> std::path::PathBuf {
    write_qr_png_to_spool(dir, &BASE64_STANDARD.encode(SAMPLE_PNG)).unwrap()
}

#[test]
fn dropping_the_login_scope_deletes_the_spooled_qr_even_while_the_callback_still_holds_the_guard() {
    let dir = TempDir::new().unwrap();
    let guard = Arc::new(QrSpoolGuard::default());
    let callback_handle = Arc::clone(&guard);
    let scope = SpoolScope::new(Arc::clone(&guard));

    let first = spool_png(dir.path());
    callback_handle.record_and_replace(first.clone());
    assert!(first.exists());

    // The login future is dropped (stdin EOF, cancelled op) but the callback handle lives on.
    drop(scope);
    assert!(!first.exists(), "the spooled QR is deleted with the scope");

    // A late QR callback must not leave a new file behind.
    let late = spool_png(dir.path());
    callback_handle.record_and_replace(late.clone());
    assert!(
        !late.exists(),
        "a late QR after the close is deleted at once"
    );
}

#[test]
fn an_expired_qr_drops_the_stale_png_but_the_next_qr_of_the_same_login_is_kept() {
    let dir = TempDir::new().unwrap();
    let outbox = Arc::new(Outbox::default());
    let sink = EventSink::new(Arc::clone(&outbox));
    let guard = QrSpoolGuard::default();
    let generated = |code: &str| LoginQREvent::QRCodeGenerated {
        code: code.to_string(),
        image_base64: BASE64_STANDARD.encode(SAMPLE_PNG),
        token: String::new(),
    };

    dispatch_login_qr_event(generated("first"), &sink, dir.path(), &guard);
    let spool = dir.path().join(QR_SPOOL_DIR);
    assert_eq!(fs::read_dir(&spool).unwrap().count(), 1);

    dispatch_login_qr_event(LoginQREvent::QRCodeExpired, &sink, dir.path(), &guard);
    assert_eq!(
        fs::read_dir(&spool).unwrap().count(),
        0,
        "stale PNG removed"
    );

    dispatch_login_qr_event(generated("second"), &sink, dir.path(), &guard);
    assert_eq!(
        fs::read_dir(&spool).unwrap().count(),
        1,
        "the guard stays open after an expiry"
    );

    drop(guard);
    assert_eq!(fs::read_dir(&spool).unwrap().count(), 0, "Drop removes it");
}

#[test]
fn a_closed_outbox_cancels_the_login_and_the_scope_leaves_the_spool_empty() {
    let dir = TempDir::new().unwrap();
    let outbox = Arc::new(Outbox::default());
    let sink = EventSink::new(Arc::clone(&outbox));
    outbox.close();
    let guard = Arc::new(QrSpoolGuard::default());
    let scope = SpoolScope::new(Arc::clone(&guard));

    let res = dispatch_login_qr_event(
        LoginQREvent::QRCodeGenerated {
            code: String::from("zalo-qr-after-eof"),
            image_base64: BASE64_STANDARD.encode(SAMPLE_PNG),
            token: String::new(),
        },
        &sink,
        dir.path(),
        &guard,
    );
    assert_eq!(res, QRCallbackResult::Cancel);
    drop(scope);

    let spool = dir.path().join(QR_SPOOL_DIR);
    assert_eq!(fs::read_dir(&spool).unwrap().count(), 0);
}
