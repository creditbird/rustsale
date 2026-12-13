use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

use super::attachment::MediaFetcher;
use super::clients::{sha256, ClientStore};
use super::handlers::ApiState;
use super::rate_limit::RateLimiter;
use super::send_image::ImageRoots;
use super::server::build_router;
use crate::conversation::commands_test::{direct_message, ServiceHarness};
use crate::conversation::service::ConversationService;
use crate::conversation::zalo::client::RealZaloClientFactory;
use crate::conversation::zalo::supervisor::ZaloSessionSupervisor;

const TOKEN: &str = "test-token-123";
const READER_TOKEN: &str = "reader-token-456";

struct Harness {
    _service_harness: ServiceHarness,
    router: axum::Router,
    clients_file: std::path::PathBuf,
}

fn hex(bytes: [u8; 32]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn write_clients(path: &std::path::Path, disabled: bool) {
    let body = serde_json::json!([{
        "name": "reader",
        "sha256": hex(sha256(READER_TOKEN)),
        "scopes": ["inbox"],
        "disabled": disabled,
    }]);
    std::fs::write(path, serde_json::to_vec(&body).unwrap()).unwrap();
}

fn build_harness() -> Harness {
    build_harness_with(ImageRoots::default())
}

fn build_harness_with(image_roots: ImageRoots) -> Harness {
    let service_harness = ServiceHarness::new();
    let conversation_service = Arc::new(ConversationService::new(
        service_harness.repository.clone(),
        service_harness.events.clone(),
        service_harness
            .path
            .parent()
            .unwrap()
            .join("spool-local-api"),
    ));
    let zalo_supervisor = Arc::new(ZaloSessionSupervisor::new(
        service_harness.path.to_str().unwrap().to_string(),
        conversation_service.clone(),
        Arc::new(RealZaloClientFactory),
    ));
    let conv_state = service_harness.create_conv_state(conversation_service, zalo_supervisor);
    let clients_file = service_harness
        .path
        .parent()
        .unwrap()
        .join(format!("clients-{}.json", rand::random::<u64>()));
    write_clients(&clients_file, false);
    let api_state = ApiState {
        conversation: Arc::new(conv_state),
        clients: Arc::new(ClientStore::new(Some(clients_file.clone()), Some(TOKEN))),
        limiter: Arc::new(RateLimiter::default()),
        // Loopback is allowed so tests can serve attachments from a fake CDN.
        media: Arc::new(MediaFetcher::new(true, FAKE_LIMIT)),
        image_roots: Arc::new(image_roots),
    };
    let router = build_router(api_state);
    Harness {
        _service_harness: service_harness,
        router,
        clients_file,
    }
}

async fn send(
    router: &axum::Router,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let request = if let Some(body) = body {
        builder
            .header("content-type", "application/json")
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };

    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, json)
}

#[tokio::test]
async fn missing_bearer_token_is_rejected() {
    let harness = build_harness();
    let (status, _) = send(&harness.router, "GET", "/api/inbox", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn wrong_bearer_token_is_rejected() {
    let harness = build_harness();
    let (status, _) = send(
        &harness.router,
        "GET",
        "/api/inbox",
        Some("not-the-token"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn list_inbox_with_valid_token_returns_ok() {
    let harness = build_harness();
    let (status, body) = send(&harness.router, "GET", "/api/inbox", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.as_array().unwrap().is_empty());
}

#[tokio::test]
async fn timeline_for_unknown_conversation_is_not_found() {
    let harness = build_harness();
    let (status, body) = send(
        &harness.router,
        "GET",
        "/api/conversations/999999/timeline?limit=10",
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");
}

#[tokio::test]
async fn mark_read_for_unknown_conversation_is_not_found() {
    let harness = build_harness();
    let (status, _) = send(
        &harness.router,
        "POST",
        "/api/conversations/999999/read",
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn send_message_with_empty_text_is_bad_request() {
    let harness = build_harness();
    let (status, body) = send(
        &harness.router,
        "POST",
        "/api/conversations/1/messages",
        Some(TOKEN),
        Some(serde_json::json!({ "channelAccountId": 1, "text": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "bad_request");
}

#[tokio::test]
async fn send_message_malformed_body_is_bad_request() {
    let harness = build_harness();
    let request = Request::builder()
        .method("POST")
        .uri("/api/conversations/1/messages")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from("{not valid json"))
        .unwrap();
    let response = harness.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn timeline_and_read_succeed_for_existing_conversation() {
    let harness = build_harness();
    let applied = harness
        ._service_harness
        .repository
        .apply_normalized_message(&direct_message("imei-local-api", "message-1"))
        .unwrap();

    let (status, body) = send(
        &harness.router,
        "GET",
        &format!(
            "/api/conversations/{}/timeline?limit=10",
            applied.conversation_id
        ),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["items"].as_array().unwrap().len(), 1);

    let (status, body) = send(
        &harness.router,
        "POST",
        &format!("/api/conversations/{}/read", applied.conversation_id),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["rowsMarked"], 1);
}

async fn raw(
    router: &axum::Router,
    request: Request<Body>,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn mcp(router: &axum::Router, token: &str, body: Value) -> (StatusCode, Value) {
    send(router, "POST", "/mcp", Some(token), Some(body)).await
}

fn tool_payload(body: &Value) -> Value {
    serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn framework_errors_are_json() {
    let harness = build_harness();
    let (status, body) = send(&harness.router, "GET", "/nope", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");

    let (status, body) = send(&harness.router, "GET", "/mcp", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(body["code"], "method_not_allowed");

    let (status, body) = send(
        &harness.router,
        "GET",
        "/api/conversations/abc/timeline",
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "bad_request");

    let request = Request::builder()
        .method("POST")
        .uri("/api/conversations/1/messages")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "text/plain")
        .body(Body::from("hi"))
        .unwrap();
    let (status, _, body) = raw(&harness.router, request).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(body["code"], "unsupported_media_type");

    let (status, body) = send(
        &harness.router,
        "POST",
        "/api/conversations/1/messages",
        Some(TOKEN),
        Some(serde_json::json!({"nope": 1})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "bad_request");

    let (status, body) = send(
        &harness.router,
        "GET",
        "/api/inbox?limit=0&view=compact",
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "bad_request");
}

#[tokio::test]
async fn file_client_scopes_and_hot_revoke() {
    let harness = build_harness();
    let (status, _) = send(
        &harness.router,
        "GET",
        "/api/inbox",
        Some(READER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = send(
        &harness.router,
        "GET",
        "/api/conversations/1/timeline",
        Some(READER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "forbidden");
    let (_, body) = mcp(
        &harness.router,
        READER_TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mark_read","arguments":{"id":1}}}),
    )
    .await;
    assert_eq!(body["result"]["isError"], true);
    assert_eq!(tool_payload(&body)["code"], "forbidden");

    write_clients(&harness.clients_file, true);
    let future = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    std::fs::File::options()
        .write(true)
        .open(&harness.clients_file)
        .unwrap()
        .set_modified(future)
        .unwrap();
    let (status, _) = send(
        &harness.router,
        "GET",
        "/api/inbox",
        Some(READER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // Legacy env token keeps working.
    let (status, _) = send(&harness.router, "GET", "/api/inbox", Some(TOKEN), None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn rate_limits_requests_and_sends() {
    let harness = build_harness();
    for _ in 0..10 {
        let (status, _) = send(
            &harness.router,
            "POST",
            "/api/conversations/999999/messages",
            Some(TOKEN),
            Some(serde_json::json!({"text": "x"})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    let (status, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_message","arguments":{"id":999999,"text":"x"}}}),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(body["code"], "rate_limited");

    for _ in 0..49 {
        send(
            &harness.router,
            "GET",
            "/api/inbox?view=compact",
            Some(TOKEN),
            None,
        )
        .await;
    }
    let request = Request::builder()
        .uri("/api/inbox")
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = raw(&harness.router, request).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert!(headers.get("retry-after").is_some());
}

#[tokio::test]
async fn mcp_protocol_basics() {
    let harness = build_harness();
    let (status, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["protocolVersion"], "2025-03-26");
    assert!(body["result"]["capabilities"]["tools"].is_object());

    let (status, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(body, Value::Null);

    let (_, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
    )
    .await;
    let names: Vec<&str> = body["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "inbox_unread",
            "read_timeline",
            "mark_read",
            "send_message",
            "send_image",
            "read_attachment"
        ]
    );

    let (_, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":3,"method":"nope"}),
    )
    .await;
    assert_eq!(body["error"]["code"], -32601);
    let (_, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"zzz"}}),
    )
    .await;
    assert_eq!(body["error"]["code"], -32602);

    let request = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from("{oops"))
        .unwrap();
    let (_, _, body) = raw(&harness.router, request).await;
    assert_eq!(body["error"]["code"], -32700);

    let (_, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"inbox_unread","arguments":{}}}),
    )
    .await;
    assert!(body["result"]["isError"].is_null());
    assert_eq!(tool_payload(&body), serde_json::json!([]));

    let (_, body) = mcp(
        &harness.router,
        TOKEN,
        serde_json::json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"send_message","arguments":{"id":999999,"text":"x"}}}),
    )
    .await;
    assert_eq!(body["result"]["isError"], true);
    assert_eq!(tool_payload(&body)["code"], "not_found");

    let request = Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("origin", "https://evil.example")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#))
        .unwrap();
    let (status, _, _) = raw(&harness.router, request).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn compact_timeline_and_cursor() {
    let harness = build_harness();
    let applied = harness
        ._service_harness
        .repository
        .apply_normalized_message(&direct_message("imei-local-api", "message-1"))
        .unwrap();
    let (status, body) = send(
        &harness.router,
        "GET",
        &format!(
            "/api/conversations/{}/timeline?view=compact",
            applied.conversation_id
        ),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["items"][0]["dir"], "in");
    assert!(body["items"][0].get("st").is_none());

    let (status, body) = send(
        &harness.router,
        "GET",
        &format!(
            "/api/conversations/{}/timeline?view=compact&before=%%%",
            applied.conversation_id
        ),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let cursor = crate::conversation::types::TimelineCursor {
        occurred_at: "2026-01-01T00:00:00Z".into(),
        message_id: 42,
    };
    let decoded = super::intake::decode_cursor(&super::intake::encode_cursor(&cursor)).unwrap();
    assert_eq!(decoded.message_id, 42);
    assert_eq!(decoded.occurred_at, cursor.occurred_at);
}

#[test]
fn compact_inbox_skips_groups_and_read_chats() {
    use crate::conversation::types::{InboxItem, InboxItemKind};
    let item = |kind, conversation_id, unread, at: &str| InboxItem {
        key: format!("conversation:{conversation_id}"),
        kind,
        lead_id: None,
        conversation_id: Some(conversation_id),
        identity_id: None,
        title: format!("c{conversation_id}"),
        avatar_url: None,
        last_message_preview: Some("x".repeat(200)),
        last_message_at: Some(at.to_string()),
        unread_count: unread,
        channels: Vec::new(),
        reply_targets: Vec::new(),
        participant_count: 0,
        participants: Vec::new(),
    };
    let out = super::intake::compact_inbox(
        vec![
            item(InboxItemKind::Customer, 1, 2, "2026-01-01"),
            item(InboxItemKind::Group, 2, 5, "2026-01-03"),
            item(InboxItemKind::Unknown, 3, 1, "2026-01-02"),
            item(InboxItemKind::Customer, 4, 0, "2026-01-04"),
        ],
        20,
    );
    let ids: Vec<i64> = out.iter().map(|e| e.id).collect();
    assert_eq!(ids, [3, 1]);
    assert_eq!(
        out[0].preview.as_deref().map(|p| p.chars().count()),
        Some(81)
    );
}

#[test]
fn conversation_errors_map_to_http_status() {
    use super::error::ApiError;
    use crate::conversation::error::{ConversationError, ConversationErrorCode as C};
    let map = |code| ApiError::from(ConversationError::new(code, "detail"));
    assert_eq!(map(C::InvalidRequest).status, StatusCode::BAD_REQUEST);
    assert_eq!(map(C::NotFound).status, StatusCode::NOT_FOUND);
    assert_eq!(map(C::AccountDisconnected).status, StatusCode::CONFLICT);
    assert_eq!(
        map(C::ProviderRateLimited).status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(map(C::ProviderAuth).status, StatusCode::BAD_GATEWAY);
    let internal = map(C::ProviderFailure);
    assert_eq!(internal.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(internal.message, "internal error");
}

// ---- read_attachment -------------------------------------------------------------------

const FAKE_LIMIT: u64 = 1024;
/// Tiny PNG.
const PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
];

/// Fake CDN on a random loopback port; returns its base URL (`http://127.0.0.1:port`).
async fn fake_cdn() -> String {
    use axum::http::header::CONTENT_TYPE;
    use axum::routing::get;
    let app = axum::Router::new()
        .route(
            "/ok.png",
            get(|| async { ([(CONTENT_TYPE, "image/png")], PNG.to_vec()) }),
        )
        .route("/gone.png", get(|| async { StatusCode::NOT_FOUND }))
        .route("/denied.png", get(|| async { StatusCode::FORBIDDEN }))
        .route(
            "/boom.png",
            get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
        )
        .route(
            "/huge.png",
            get(|| async { ([(CONTENT_TYPE, "image/png")], vec![7u8; 2048]) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn attachment(
    media_type: &str,
    remote_url: Option<String>,
    thumbnail_url: Option<String>,
    size_bytes: Option<u64>,
) -> crate::conversation::repository::NormalizedAttachment {
    crate::conversation::repository::NormalizedAttachment {
        provider_attachment_id: None,
        media_type: media_type.to_string(),
        mime_type: if media_type == "image" {
            "image/png".to_string()
        } else {
            "application/pdf".to_string()
        },
        file_name: None,
        size_bytes,
        remote_url,
        thumbnail_url,
        metadata_json: Some(serde_json::json!({})),
    }
}

/// Stores one inbound message with one attachment; returns (conversation id, attachment id).
fn seed(
    harness: &Harness,
    key: &str,
    attachment: crate::conversation::repository::NormalizedAttachment,
) -> (i64, i64) {
    let mut message = direct_message("imei-local-api", key);
    message.content_type = "image".to_string();
    message.attachments = vec![attachment];
    let applied = harness
        ._service_harness
        .repository
        .apply_normalized_message(&message)
        .unwrap();
    let refs = harness
        ._service_harness
        .repository
        .list_message_attachment_refs(applied.message_id)
        .unwrap();
    assert_eq!(refs.len(), 1);
    (applied.conversation_id, refs[0].0)
}

async fn mcp_read_attachment(harness: &Harness, token: &str, id: i64) -> Value {
    let (status, body) = mcp(
        &harness.router,
        token,
        serde_json::json!({"jsonrpc":"2.0","id":9,"method":"tools/call",
            "params":{"name":"read_attachment","arguments":{"attachment_id": id}}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    body
}

#[tokio::test]
async fn compact_timeline_lists_attachment_ids_and_keeps_legacy_att() {
    let harness = build_harness();
    let (conversation, attachment_id) = seed(
        &harness,
        "m-ids",
        attachment(
            "image",
            Some("https://cdn.example/a.png".into()),
            None,
            None,
        ),
    );
    let (status, body) = send(
        &harness.router,
        "GET",
        &format!("/api/conversations/{conversation}/timeline?view=compact"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let item = &body["items"][0];
    assert_eq!(item["att"], serde_json::json!(["image"]));
    assert_eq!(
        item["atts"],
        serde_json::json!([{"id": attachment_id, "kind": "image", "mime": "image/png"}])
    );
    assert!(
        !body.to_string().contains("cdn.example"),
        "compact timeline must not expose provider URLs"
    );
}

#[tokio::test]
async fn read_attachment_over_mcp_returns_the_image_as_base64() {
    use base64::Engine as _;
    let cdn = fake_cdn().await;
    let harness = build_harness();
    let (_, id) = seed(
        &harness,
        "m-ok",
        attachment("image", Some(format!("{cdn}/ok.png")), None, None),
    );
    let body = mcp_read_attachment(&harness, TOKEN, id).await;
    let content = &body["result"]["content"][0];
    assert_eq!(content["type"], "image");
    assert_eq!(content["mimeType"], "image/png");
    assert_eq!(
        content["data"],
        base64::engine::general_purpose::STANDARD.encode(PNG)
    );
    assert!(body["result"].get("isError").is_none());
}

#[tokio::test]
async fn read_attachment_over_rest_returns_raw_bytes_with_mime() {
    let cdn = fake_cdn().await;
    let harness = build_harness();
    let (_, id) = seed(
        &harness,
        "m-rest",
        attachment("image", Some(format!("{cdn}/ok.png")), None, None),
    );
    let request = Request::builder()
        .uri(format!("/api/attachments/{id}"))
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .unwrap();
    let response = harness.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "image/png");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(bytes.as_ref(), PNG);
}

#[tokio::test]
async fn read_attachment_uses_inline_thumbnail_when_there_is_no_remote_url() {
    use base64::Engine as _;
    let harness = build_harness();
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(PNG)
    );
    let (_, id) = seed(
        &harness,
        "m-thumb",
        attachment("image", None, Some(data_url), None),
    );
    let body = mcp_read_attachment(&harness, TOKEN, id).await;
    assert_eq!(body["result"]["content"][0]["type"], "image");
    assert_eq!(
        body["result"]["content"][0]["data"],
        base64::engine::general_purpose::STANDARD.encode(PNG)
    );
}

#[tokio::test]
async fn expired_cdn_links_report_link_expired_without_leaking_the_url() {
    let cdn = fake_cdn().await;
    let harness = build_harness();
    for (key, path) in [("m-404", "gone.png"), ("m-403", "denied.png")] {
        let url = format!("{cdn}/{path}");
        let (_, id) = seed(
            &harness,
            key,
            attachment("image", Some(url.clone()), None, None),
        );
        let body = mcp_read_attachment(&harness, TOKEN, id).await;
        assert_eq!(body["result"]["isError"], true);
        let error = tool_payload(&body);
        assert_eq!(error["code"], "LINK_EXPIRED");
        assert!(!error.to_string().contains(&url));

        let (status, rest) = send(
            &harness.router,
            "GET",
            &format!("/api/attachments/{id}"),
            Some(TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::GONE);
        assert_eq!(rest["code"], "LINK_EXPIRED");
    }
}

#[tokio::test]
async fn cdn_server_error_reports_download_failed() {
    let cdn = fake_cdn().await;
    let harness = build_harness();
    let (_, id) = seed(
        &harness,
        "m-500",
        attachment("image", Some(format!("{cdn}/boom.png")), None, None),
    );
    let error = tool_payload(&mcp_read_attachment(&harness, TOKEN, id).await);
    assert_eq!(error["code"], "DOWNLOAD_FAILED");
    let (status, _) = send(
        &harness.router,
        "GET",
        &format!("/api/attachments/{id}"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn attachment_without_any_source_reports_download_failed() {
    let harness = build_harness();
    let (_, id) = seed(&harness, "m-nosrc", attachment("image", None, None, None));
    let error = tool_payload(&mcp_read_attachment(&harness, TOKEN, id).await);
    assert_eq!(error["code"], "DOWNLOAD_FAILED");
}

#[tokio::test]
async fn non_image_attachment_reports_unsupported_kind() {
    let harness = build_harness();
    let (_, id) = seed(
        &harness,
        "m-file",
        attachment("file", Some("https://cdn.example/x.pdf".into()), None, None),
    );
    let error = tool_payload(&mcp_read_attachment(&harness, TOKEN, id).await);
    assert_eq!(error["code"], "UNSUPPORTED_KIND");
    let (status, _) = send(
        &harness.router,
        "GET",
        &format!("/api/attachments/{id}"),
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

#[tokio::test]
async fn unknown_attachment_id_reports_attachment_not_found() {
    let harness = build_harness();
    let error = tool_payload(&mcp_read_attachment(&harness, TOKEN, 987_654).await);
    assert_eq!(error["code"], "ATTACHMENT_NOT_FOUND");
    let (status, body) = send(
        &harness.router,
        "GET",
        "/api/attachments/987654",
        Some(TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "ATTACHMENT_NOT_FOUND");
}

#[tokio::test]
async fn oversized_attachment_reports_too_large_declared_or_streamed() {
    let cdn = fake_cdn().await;
    let harness = build_harness();
    // Declared size already over the limit: rejected before any download.
    let (_, declared) = seed(
        &harness,
        "m-big-declared",
        attachment(
            "image",
            Some(format!("{cdn}/ok.png")),
            None,
            Some(FAKE_LIMIT + 1),
        ),
    );
    // Declared size lies (None): the body itself is over the limit.
    let (_, streamed) = seed(
        &harness,
        "m-big-streamed",
        attachment("image", Some(format!("{cdn}/huge.png")), None, None),
    );
    for id in [declared, streamed] {
        let error = tool_payload(&mcp_read_attachment(&harness, TOKEN, id).await);
        assert_eq!(error["code"], "TOO_LARGE");
        let (status, _) = send(
            &harness.router,
            "GET",
            &format!("/api/attachments/{id}"),
            Some(TOKEN),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}

#[tokio::test]
async fn read_attachment_needs_the_timeline_scope() {
    let harness = build_harness();
    let (_, id) = seed(&harness, "m-scope", attachment("image", None, None, None));
    let (status, body) = send(
        &harness.router,
        "GET",
        &format!("/api/attachments/{id}"),
        Some(READER_TOKEN),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "forbidden");
    let body = mcp_read_attachment(&harness, READER_TOKEN, id).await;
    assert_eq!(body["result"]["isError"], true);
    assert_eq!(tool_payload(&body)["code"], "forbidden");
}

#[tokio::test]
async fn private_hosts_are_not_fetched_in_production_mode() {
    let cdn = fake_cdn().await;
    let strict = MediaFetcher::new(false, FAKE_LIMIT);
    let outcome = strict.fetch(&format!("{cdn}/ok.png")).await;
    assert_eq!(outcome.err().map(|e| e.code), Some("DOWNLOAD_FAILED"));
}

// ---- send_image -------------------------------------------------------------------------

mod send_image_tests {
    use super::*;
    use std::path::PathBuf;

    use crate::local_api::send_image::{MAX_IMAGES, MAX_IMAGE_BYTES};

    fn png_bytes() -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(4, 3, image::Rgb([200, 10, 10]))
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    fn jpeg_bytes() -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(8, 8, image::Rgb([10, 200, 10]))
            .write_to(&mut out, image::ImageFormat::Jpeg)
            .unwrap();
        out.into_inner()
    }

    // 1x1 lossless WebP.
    fn webp_bytes() -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
            .unwrap()
    }

    struct Fixture {
        harness: Harness,
        _dir: tempfile::TempDir,
        root: PathBuf,
        conversation_id: i64,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let harness = build_harness_with(ImageRoots::new([root.clone()]));
        let conversation_id = harness
            ._service_harness
            .repository
            .apply_normalized_message(&direct_message("imei-send-image", "message-img-1"))
            .unwrap()
            .conversation_id;
        Fixture {
            harness,
            _dir: dir,
            root,
            conversation_id,
        }
    }

    impl Fixture {
        fn write(&self, name: &str, bytes: &[u8]) -> String {
            let path = self.root.join(name);
            std::fs::write(&path, bytes).unwrap();
            path.to_string_lossy().to_string()
        }

        fn uri(&self) -> String {
            format!("/api/conversations/{}/images", self.conversation_id)
        }

        fn outbox_jobs(&self) -> i64 {
            let conn = rusqlite::Connection::open(&self.harness._service_harness.path).unwrap();
            conn.query_row("SELECT COUNT(*) FROM message_outbox_jobs", [], |r| r.get(0))
                .unwrap()
        }

        fn staged(&self, status: &str) -> i64 {
            let conn = rusqlite::Connection::open(&self.harness._service_harness.path).unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM conversation_staged_attachments WHERE status = ?1",
                [status],
                |r| r.get(0),
            )
            .unwrap()
        }

        async fn post(&self, body: Value) -> (StatusCode, Value) {
            send(
                &self.harness.router,
                "POST",
                &self.uri(),
                Some(TOKEN),
                Some(body),
            )
            .await
        }
    }

    #[tokio::test]
    async fn queues_each_image_like_the_app_with_caption_first() {
        let fx = fixture();
        let a = fx.write("a.png", &png_bytes());
        let b = fx.write("b.jpg", &jpeg_bytes());
        let c = fx.write("c.webp", &webp_bytes());

        let (status, body) = fx
            .post(serde_json::json!({"paths": [a, b, c], "caption": "Anh bang chung"}))
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(body["status"], "queued");
        assert_eq!(body["ids"].as_array().unwrap().len(), 4);
        // Same outbox the app uses: one pending job per message.
        assert_eq!(fx.outbox_jobs(), 4);
        assert_eq!(fx.staged("claimed"), 3);

        let (_, timeline) = send(
            &fx.harness.router,
            "GET",
            &format!(
                "/api/conversations/{}/timeline?view=compact&limit=10",
                fx.conversation_id
            ),
            Some(TOKEN),
            None,
        )
        .await;
        let out: Vec<&Value> = timeline["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["dir"] == "out")
            .collect();
        assert_eq!(out.len(), 4);
        let images = out
            .iter()
            .filter(|m| {
                m["att"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|k| k == "image"))
            })
            .count();
        assert_eq!(images, 3);
        assert!(out.iter().any(|m| m["text"] == "Anh bang chung"));
    }

    #[tokio::test]
    async fn more_than_ten_parts_are_split_into_batches() {
        let fx = fixture();
        let png = png_bytes();
        let paths: Vec<String> = (0..MAX_IMAGES - 1)
            .map(|i| fx.write(&format!("img-{i}.png"), &png))
            .collect();
        let (status, body) = fx
            .post(serde_json::json!({"paths": paths, "caption": "c"}))
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["ids"].as_array().unwrap().len(), MAX_IMAGES);
        assert_eq!(fx.outbox_jobs(), MAX_IMAGES as i64);
    }

    #[tokio::test]
    async fn path_outside_allowed_dirs_is_forbidden_and_queues_nothing() {
        let fx = fixture();
        let other = tempfile::tempdir().unwrap();
        let outside = other.path().join("x.png");
        std::fs::write(&outside, png_bytes()).unwrap();
        let ok = fx.write("ok.png", &png_bytes());

        let (status, body) = fx
            .post(serde_json::json!({"paths": [ok, outside.to_string_lossy()]}))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["code"], "PATH_NOT_ALLOWED");
        assert!(!body["message"].as_str().unwrap().contains("x.png"));
        assert_eq!(fx.outbox_jobs(), 0);
        assert_eq!(fx.staged("staged"), 0);
    }

    #[tokio::test]
    async fn system_files_and_relative_paths_are_rejected() {
        let fx = fixture();
        let (status, body) = fx.post(serde_json::json!({"paths": ["/etc/passwd"]})).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["code"], "PATH_NOT_ALLOWED");
        let (status, _) = fx.post(serde_json::json!({"paths": ["a.png"]})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn dot_dot_is_rejected_even_when_it_stays_inside() {
        let fx = fixture();
        std::fs::create_dir(fx.root.join("sub")).unwrap();
        fx.write("real.png", &png_bytes());
        let sneaky = format!("{}/sub/../real.png", fx.root.display());
        let (status, body) = fx.post(serde_json::json!({"paths": [sneaky]})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body["message"].as_str().unwrap().contains(".."));
        let escape = format!("{}/../etc/passwd", fx.root.display());
        let (status, _) = fx.post(serde_json::json!({"paths": [escape]})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinks_are_rejected_for_files_and_directories() {
        use std::os::unix::fs::symlink;
        let fx = fixture();
        let real = fx.write("real.png", &png_bytes());
        symlink(&real, fx.root.join("link.png")).unwrap();
        let outside_dir = tempfile::tempdir().unwrap();
        std::fs::write(outside_dir.path().join("secret.png"), png_bytes()).unwrap();
        symlink(outside_dir.path(), fx.root.join("dirlink")).unwrap();

        for path in [
            format!("{}/link.png", fx.root.display()),
            format!("{}/dirlink/secret.png", fx.root.display()),
        ] {
            let (status, body) = fx.post(serde_json::json!({"paths": [path]})).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            assert_eq!(body["code"], "PATH_NOT_ALLOWED");
        }
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn non_image_content_is_rejected_whatever_the_extension() {
        let fx = fixture();
        let fake = fx.write("fake.png", b"this is not an image at all");
        let (status, body) = fx.post(serde_json::json!({"paths": [fake]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(body["code"], "UNSUPPORTED_IMAGE");

        // Right extension is irrelevant; magic bytes without a real image are refused too.
        let magic_only = fx.write(
            "magic.jpg",
            &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a],
        );
        let (status, _) = fx.post(serde_json::json!({"paths": [magic_only]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

        // Valid image types that are not accepted (gif).
        let mut gif = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(2, 2, image::Rgb([1, 2, 3]))
            .write_to(&mut gif, image::ImageFormat::Gif)
            .unwrap();
        let gif_path = fx.write("anim.gif", &gif.into_inner());
        let (status, _) = fx.post(serde_json::json!({"paths": [gif_path]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn rejected_image_after_good_ones_leaves_nothing_behind() {
        let fx = fixture();
        let good = fx.write("good.png", &png_bytes());
        let bad = fx.write("bad.png", b"nope");
        let (status, _) = fx.post(serde_json::json!({"paths": [good, bad]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        assert_eq!(fx.outbox_jobs(), 0);
        assert_eq!(fx.staged("staged"), 0);
        assert_eq!(fx.staged("discarded"), 1);
    }

    #[tokio::test]
    async fn file_over_ten_mib_is_too_large() {
        let fx = fixture();
        let mut big = png_bytes();
        big.resize(MAX_IMAGE_BYTES as usize + 1, 0);
        let path = fx.write("big.png", &big);
        let (status, body) = fx.post(serde_json::json!({"paths": [path]})).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body["code"], "TOO_LARGE");

        // Exactly at the limit still passes the size check (png header, padded).
        let mut exact = png_bytes();
        exact.resize(MAX_IMAGE_BYTES as usize, 0);
        let path = fx.write("exact.png", &exact);
        let (status, _) = fx.post(serde_json::json!({"paths": [path]})).await;
        assert_eq!(status, StatusCode::CREATED);
    }

    #[tokio::test]
    async fn missing_file_and_bad_counts_are_clear_errors() {
        let fx = fixture();
        let missing = format!("{}/nope.png", fx.root.display());
        let (status, body) = fx.post(serde_json::json!({"paths": [missing]})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "FILE_NOT_FOUND");

        let (status, _) = fx.post(serde_json::json!({"paths": []})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let many: Vec<String> = (0..=MAX_IMAGES)
            .map(|i| format!("{}/{i}.png", fx.root.display()))
            .collect();
        let (status, _) = fx.post(serde_json::json!({"paths": many})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let dir_path = fx.root.join("folder");
        std::fs::create_dir(&dir_path).unwrap();
        let (status, _) = fx
            .post(serde_json::json!({"paths": [dir_path.to_string_lossy()]}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let ok = fx.write("ok.png", &png_bytes());
        let long = "x".repeat(2001);
        let (status, _) = fx
            .post(serde_json::json!({"paths": [ok], "caption": long}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn unknown_conversation_is_not_found() {
        let fx = fixture();
        let ok = fx.write("ok.png", &png_bytes());
        let (status, _) = send(
            &fx.harness.router,
            "POST",
            "/api/conversations/999999/images",
            Some(TOKEN),
            Some(serde_json::json!({"paths": [ok]})),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn send_scope_is_required_on_rest_and_mcp() {
        let fx = fixture();
        let ok = fx.write("ok.png", &png_bytes());
        let (status, body) = send(
            &fx.harness.router,
            "POST",
            &fx.uri(),
            Some(READER_TOKEN),
            Some(serde_json::json!({"paths": [ok]})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["code"], "forbidden");

        let (_, body) = mcp(
            &fx.harness.router,
            READER_TOKEN,
            serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_image","arguments":{"id":fx.conversation_id,"paths":[ok]}}}),
        )
        .await;
        assert_eq!(body["result"]["isError"], true);
        assert_eq!(tool_payload(&body)["code"], "forbidden");
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn mcp_send_image_queues_into_the_outbox() {
        let fx = fixture();
        let ok = fx.write("ok.jpg", &jpeg_bytes());
        let (_, body) = mcp(
            &fx.harness.router,
            TOKEN,
            serde_json::json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_image","arguments":{"id":fx.conversation_id,"paths":[ok]}}}),
        )
        .await;
        assert!(body["result"]["isError"].is_null(), "{body}");
        let payload = tool_payload(&body);
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["status"], "queued");
        assert_eq!(payload["ids"].as_array().unwrap().len(), 1);
        assert_eq!(fx.outbox_jobs(), 1);

        let (_, body) = mcp(
            &fx.harness.router,
            TOKEN,
            serde_json::json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send_image","arguments":{"id":fx.conversation_id,"paths":"not-an-array"}}}),
        )
        .await;
        assert_eq!(body["result"]["isError"], true);
        assert_eq!(tool_payload(&body)["code"], "bad_request");
    }

    #[tokio::test]
    async fn empty_allowlist_rejects_everything() {
        let dir = tempfile::tempdir().unwrap();
        let harness = build_harness_with(ImageRoots::new(Vec::<PathBuf>::new()));
        let path = dir.path().join("a.png");
        std::fs::write(&path, png_bytes()).unwrap();
        let applied = harness
            ._service_harness
            .repository
            .apply_normalized_message(&direct_message("imei-empty", "m-1"))
            .unwrap();
        let (status, _) = send(
            &harness.router,
            "POST",
            &format!("/api/conversations/{}/images", applied.conversation_id),
            Some(TOKEN),
            Some(serde_json::json!({"paths": [path.to_string_lossy()]})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    /// B1: concurrent writers must wait on the write lock instead of failing with
    /// `database is locked`, and a multi-batch send must be all-or-nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_send_image_and_send_message_all_succeed() {
        const IMAGE_CALLS: usize = 3;
        const IMAGES_PER_CALL: usize = 11; // caption + 11 images = 12 parts = 2 batches
        const TEXT_CALLS: usize = 3;
        let fx = fixture();
        let png = png_bytes();
        let router = fx.harness.router.clone();
        let conversation_id = fx.conversation_id;

        let mut tasks = Vec::new();
        for call in 0..IMAGE_CALLS {
            let paths: Vec<String> = (0..IMAGES_PER_CALL)
                .map(|i| fx.write(&format!("c{call}-{i}.png"), &png))
                .collect();
            let router = router.clone();
            tasks.push(tokio::spawn(async move {
                send(
                    &router,
                    "POST",
                    &format!("/api/conversations/{conversation_id}/images"),
                    Some(TOKEN),
                    Some(serde_json::json!({"paths": paths, "caption": "c"})),
                )
                .await
            }));
        }
        for call in 0..TEXT_CALLS {
            let router = router.clone();
            tasks.push(tokio::spawn(async move {
                send(
                    &router,
                    "POST",
                    &format!("/api/conversations/{conversation_id}/messages"),
                    Some(TOKEN),
                    Some(serde_json::json!({"text": format!("hello {call}")})),
                )
                .await
            }));
        }
        for task in tasks {
            let (status, body) = task.await.unwrap();
            assert!(status.is_success(), "{status}: {body}");
        }

        let expected_jobs = (IMAGE_CALLS * (IMAGES_PER_CALL + 1) + TEXT_CALLS) as i64;
        assert_eq!(fx.outbox_jobs(), expected_jobs);
        assert_eq!(fx.staged("claimed"), (IMAGE_CALLS * IMAGES_PER_CALL) as i64);
        assert_eq!(fx.staged("staged"), 0);
    }

    /// Batches of one call share a single `created_at`; the claim order must still follow the
    /// insert order (batch rowid, then batch_index) so photos reach the customer in order.
    #[tokio::test]
    async fn multi_batch_send_image_is_claimed_in_returned_id_order() {
        for images in [20usize, 17] {
            let fx = fixture();
            let png = png_bytes();
            let paths: Vec<String> = (0..images)
                .map(|i| fx.write(&format!("p{i:02}.png"), &png))
                .collect();
            let (status, body) = fx
                .post(serde_json::json!({"paths": paths, "caption": "caption"}))
                .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            let ids: Vec<i64> = body["ids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_i64().unwrap())
                .collect();
            assert_eq!(ids.len(), images + 1, "caption + {images} images");

            // The claim query only serves connected accounts; the schema default is
            // 'disconnected', so mark the fixture account connected first.
            let account_id: i64 = {
                let conn = rusqlite::Connection::open(&fx.harness._service_harness.path).unwrap();
                let account_id: i64 = conn
                    .query_row(
                        "SELECT channel_account_id FROM channel_conversations WHERE id = ?1",
                        [fx.conversation_id],
                        |r| r.get(0),
                    )
                    .unwrap();
                conn.execute(
                    "UPDATE channel_accounts SET connection_status = 'connected' WHERE id = ?1",
                    [account_id],
                )
                .unwrap();
                account_id
            };
            let repo = &fx.harness._service_harness.repository;
            let mut claimed = Vec::new();
            while let Some(job) = repo
                .claim_next_outbox_job(account_id, "2099-01-01T00:00:00Z")
                .unwrap()
            {
                claimed.push(job.message_id);
            }
            assert_eq!(
                claimed, ids,
                "dispatch order must equal the returned ids ({images} images + caption)"
            );
        }
    }

    /// B2: spool quota counts only `staged` rows; `claimed` rows belong to the outbox.
    #[tokio::test]
    async fn claimed_attachments_do_not_block_later_sends() {
        let fx = fixture();
        let png = png_bytes();
        let first = fx.write("first.png", &png);
        let (status, body) = fx.post(serde_json::json!({"paths": [first]})).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(fx.staged("claimed"), 1);

        // Pretend the claimed rows already fill the whole spool quota.
        {
            let conn = rusqlite::Connection::open(&fx.harness._service_harness.path).unwrap();
            conn.execute(
                "UPDATE conversation_staged_attachments SET file_size_bytes = ?1 WHERE status = 'claimed'",
                [crate::conversation::staging::MAX_SPOOL_BYTES as i64],
            )
            .unwrap();
        }
        let second = fx.write("second.png", &png);
        let (status, body) = fx.post(serde_json::json!({"paths": [second]})).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(fx.staged("claimed"), 2);
    }

    #[test]
    fn relative_or_dotdot_roots_are_dropped() {
        let roots = ImageRoots::new([
            PathBuf::from("relative/dir"),
            PathBuf::from("/ok/../escape"),
            PathBuf::from("/ok/dir"),
        ]);
        assert_eq!(roots.roots(), [PathBuf::from("/ok/dir")]);
        let defaults = ImageRoots::defaults();
        assert_eq!(defaults.roots().len(), 2);
        assert!(
            !defaults
                .roots()
                .iter()
                .any(|p| p.to_string_lossy().contains("task-workspaces")),
            "default allowlist must not expose task-workspaces: {:?}",
            defaults.roots()
        );
        assert!(defaults.roots().contains(&PathBuf::from(
            super::super::send_image::DEFAULT_OUTBOUND_IMAGE_DIR
        )));
        assert!(defaults
            .roots()
            .contains(&PathBuf::from("/home/arch/creditbird/Agency/kh")));

        // Explicit env override parses path-separated roots and fails closed when empty.
        let custom = ImageRoots::from_os_str(Some(std::ffi::OsStr::new("/srv/out:/tmp/imgs")));
        assert_eq!(
            custom.roots(),
            [PathBuf::from("/srv/out"), PathBuf::from("/tmp/imgs")]
        );
        let empty = ImageRoots::from_os_str(Some(std::ffi::OsStr::new("")));
        assert!(empty.roots().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fifo_is_rejected_without_blocking() {
        let fx = fixture();
        let fifo = fx.root.join("hang.png");
        let c_path = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: `c_path` is NUL-terminated.
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            fx.post(serde_json::json!({"paths": [fifo.to_string_lossy()]})),
        )
        .await
        .expect("send_image must not hang on a FIFO");
        let (status, body) = result;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["code"], "bad_request");
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nested_symlink_in_subdirectory_is_rejected() {
        use std::os::unix::fs::symlink;
        let fx = fixture();
        let nested = fx.root.join("a").join("b");
        std::fs::create_dir_all(&nested).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("escape.png"), png_bytes()).unwrap();
        symlink(outside.path(), nested.join("jump")).unwrap();

        let sneaky = nested.join("jump").join("escape.png");
        let (status, body) = fx
            .post(serde_json::json!({"paths": [sneaky.to_string_lossy()]}))
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["code"], "PATH_NOT_ALLOWED");
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn truncated_jpeg_with_intact_header_is_rejected() {
        let fx = fixture();
        let full = jpeg_bytes();
        assert!(full.len() > 20);
        // Strip the trailing EOI marker and part of the scan body while keeping SOI + SOF header.
        let truncated = &full[..full.len() - 4];
        let path = fx.write("trunc.jpg", truncated);
        let (status, body) = fx.post(serde_json::json!({"paths": [path]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{body}");
        assert_eq!(body["code"], "UNSUPPORTED_IMAGE");
        assert_eq!(fx.outbox_jobs(), 0);
    }

    #[tokio::test]
    async fn outbound_filenames_are_sanitized_and_hide_local_names() {
        let fx = fixture();
        let a = fx.write("internal-secret-margin-v2.png", &png_bytes());
        let b = fx.write("private_client_notes.jpg", &jpeg_bytes());
        let (status, body) = fx.post(serde_json::json!({"paths": [a, b]})).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");

        let conn = rusqlite::Connection::open(&fx.harness._service_harness.path).unwrap();
        let mut stmt = conn
            .prepare("SELECT file_name FROM conversation_staged_attachments ORDER BY rowid ASC")
            .unwrap();
        let staged_names: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(staged_names, vec!["image-1.png", "image-2.jpg"]);

        let mut stmt = conn
            .prepare("SELECT file_name FROM message_attachments ORDER BY rowid ASC")
            .unwrap();
        let msg_names: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(msg_names, vec!["image-1.png", "image-2.jpg"]);
    }

    #[tokio::test]
    async fn mid_flight_staging_and_enqueue_errors_report_structured_details() {
        // 1. Mid-flight staging failure: paths[0] staged, paths[1] rejected -> discarded & reported.
        let fx = fixture();
        let good = fx.write("good.png", &png_bytes());
        let bad = fx.write("bad.png", b"not-an-image");
        let (status, body) = fx.post(serde_json::json!({"paths": [good, bad]})).await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{body}");
        assert_eq!(body["code"], "UNSUPPORTED_IMAGE");
        assert_eq!(body["details"]["stage"], "staging");
        assert_eq!(body["details"]["failedPathIndex"], 1);
        assert_eq!(body["details"]["totalImages"], 2);
        assert_eq!(body["details"]["totalBatches"], 1);
        assert_eq!(body["details"]["queuedBatches"], 0);
        assert_eq!(body["details"]["queuedIds"], serde_json::json!([]));
        assert_eq!(body["details"]["discardedStaged"], 1);

        // 2. Mid-flight multi-batch enqueue failure: 20 images + caption (3 batches), fail on
        //    the 11th outbound message (batch index 1) -> atomic rollback, 0 queued, 20 discarded.
        let fx = fixture();
        let png = png_bytes();
        let paths: Vec<String> = (0..MAX_IMAGES)
            .map(|i| fx.write(&format!("b{i:02}.png"), &png))
            .collect();
        {
            let conn = rusqlite::Connection::open(&fx.harness._service_harness.path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_on_second_batch
                 BEFORE INSERT ON messages
                 WHEN (SELECT COUNT(*) FROM messages WHERE direction = 'outbound') >= 10
                 BEGIN
                     SELECT RAISE(ABORT, 'simulated batch 2 failure');
                 END;",
            )
            .unwrap();
        }
        let (status, body) = fx
            .post(serde_json::json!({"paths": paths, "caption": "hello"}))
            .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
        assert_eq!(body["code"], "internal_error");
        assert_eq!(body["details"]["stage"], "enqueue");
        assert_eq!(body["details"]["failedBatchIndex"], 1);
        assert_eq!(body["details"]["totalImages"], MAX_IMAGES);
        assert_eq!(body["details"]["totalBatches"], 3);
        assert_eq!(body["details"]["queuedBatches"], 0);
        assert_eq!(body["details"]["queuedIds"], serde_json::json!([]));
        assert_eq!(body["details"]["discardedStaged"], MAX_IMAGES);
        assert_eq!(fx.outbox_jobs(), 0);
        assert_eq!(fx.staged("staged"), 0);
        assert_eq!(fx.staged("discarded"), MAX_IMAGES as i64);
    }

    #[tokio::test]
    async fn per_image_rate_limit_caps_total_images_per_minute_on_rest_and_mcp() {
        // REST: 3 x 20 = 60 images allowed (IMAGES_PER_MINUTE = 60); 4th call (even 1 image) -> 429.
        let fx = fixture();
        let png = png_bytes();
        let batch20: Vec<String> = (0..MAX_IMAGES)
            .map(|i| fx.write(&format!("rl-{i:02}.png"), &png))
            .collect();
        for round in 0..3 {
            let (status, body) = fx.post(serde_json::json!({"paths": batch20})).await;
            assert_eq!(status, StatusCode::CREATED, "round {round}: {body}");
        }
        let (status, body) = fx
            .post(serde_json::json!({"paths": [batch20[0].clone()]}))
            .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "rate_limited");

        // MCP: same per-image budget applies to `tools/call` send_image.
        let fx_mcp = fixture();
        let batch20_mcp: Vec<String> = (0..MAX_IMAGES)
            .map(|i| fx_mcp.write(&format!("mrl-{i:02}.png"), &png))
            .collect();
        for round in 0..3 {
            let (status, body) = mcp(
                &fx_mcp.harness.router,
                TOKEN,
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": round + 1,
                    "method": "tools/call",
                    "params": {
                        "name": "send_image",
                        "arguments": {"id": fx_mcp.conversation_id, "paths": batch20_mcp}
                    }
                }),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "mcp round {round}: {body}");
        }
        let (status, body) = mcp(
            &fx_mcp.harness.router,
            TOKEN,
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "send_image",
                    "arguments": {"id": fx_mcp.conversation_id, "paths": [batch20_mcp[0].clone()]}
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["code"], "rate_limited");
    }

    fn jpeg_bytes_with_size(width: u32, height: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(width, height, image::Rgb([120, 180, 210]))
            .write_to(&mut out, image::ImageFormat::Jpeg)
            .unwrap();
        out.into_inner()
    }

    fn crc32_ieee(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn png_chunk(kind: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(12 + payload.len());
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(&kind);
        out.extend_from_slice(payload);
        let mut crc_input = Vec::with_capacity(4 + payload.len());
        crc_input.extend_from_slice(&kind);
        crc_input.extend_from_slice(payload);
        out.extend_from_slice(&crc32_ieee(&crc_input).to_be_bytes());
        out
    }

    /// Minimal valid PNG header (signature + IHDR + IDAT + IEND) for testing header-level
    /// dimension/pixel guards without spending test time deflating hundreds of millions of pixels.
    fn png_header_with_dimensions(width: u32, height: u32) -> Vec<u8> {
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB, deflate, standard filter, no interlace
        let mut out = Vec::new();
        out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        out.extend_from_slice(&png_chunk(*b"IHDR", &ihdr));
        // Empty zlib stream in IDAT so `png::Decoder::read_info` stops at the first IDAT chunk.
        out.extend_from_slice(&png_chunk(
            *b"IDAT",
            &[
                0x78, 0x01, 0x01, 0x00, 0x00, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x01,
            ],
        ));
        out.extend_from_slice(&png_chunk(*b"IEND", &[]));
        out
    }

    #[tokio::test]
    async fn jpeg_6000x4000_24mp_is_accepted() {
        let fx = fixture();
        let bytes = jpeg_bytes_with_size(6000, 4000);
        assert!(
            (bytes.len() as u64) <= MAX_IMAGE_BYTES,
            "fixture must stay under 10 MiB cap, got {} bytes",
            bytes.len()
        );
        let path = fx.write("photo-24mp.jpg", &bytes);
        let (status, body) = fx.post(serde_json::json!({"paths": [path]})).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(fx.outbox_jobs(), 1);
    }

    #[tokio::test]
    async fn oversize_image_dimensions_and_megapixels_return_image_too_large() {
        let fx = fixture();

        // 1. Single-axis oversize (> 16,384 px) -> 413 IMAGE_TOO_LARGE, not 415 UNSUPPORTED_IMAGE.
        let wide = fx.write("wide.png", &png_header_with_dimensions(20_000, 100));
        let (status, body) = fx.post(serde_json::json!({"paths": [wide]})).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
        assert_eq!(body["code"], "IMAGE_TOO_LARGE");
        let msg = body["message"].as_str().unwrap_or("");
        assert!(msg.contains("20000x100"), "unexpected message: {msg}");
        assert!(
            !msg.contains("only jpg, png and webp"),
            "must not misreport format error: {msg}"
        );

        // 2. Decompression-bomb resolution (16000x16000 = 256 MP > 50 MP) -> 413 IMAGE_TOO_LARGE.
        let bomb = fx.write("bomb.png", &png_header_with_dimensions(16_000, 16_000));
        let (status, body) = fx.post(serde_json::json!({"paths": [bomb]})).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
        assert_eq!(body["code"], "IMAGE_TOO_LARGE");
        let msg = body["message"].as_str().unwrap_or("");
        assert!(msg.contains("50 megapixels"), "unexpected message: {msg}");
        assert!(
            !msg.contains("only jpg, png and webp"),
            "must not misreport format error: {msg}"
        );

        assert_eq!(fx.outbox_jobs(), 0);
    }
}
