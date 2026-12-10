//! Suite 4: Database initialization, migration idempotency, message persistence/dedupe,
//! `mark_read` + unread counts, and same-timestamp timeline tie-breaking (`db.rls` hotspots).

use crate::{FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rusqlite::Connection;
use rustsale_core::conversation::repository::{
    ConversationRepository, NormalizedAttachment, NormalizedIdentity, NormalizedMessage,
};
use rustsale_core::conversation::types::{
    Channel, ConversationKind, MessageDirection, MessageStatus, TimelineCursor,
};
use rustsale_core::db::init_db;
use rustsale_core::paging::inbox::{page_inbox, InboxQuery};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const SUITE: &str = "db_schema";

pub(crate) fn list_schema_objects(conn: &Connection, object_type: &str) -> Result<Vec<String>, FixtureError> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master
         WHERE type = ?1 AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC",
    )?;
    let rows = stmt.query_map([object_type], |row| row.get::<_, String>(0))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}

pub(crate) fn list_table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, FixtureError> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut cols = Vec::new();
    for row in rows {
        cols.push(row?);
    }
    Ok(cols)
}

/// Tables whose columns the `db_schema_01` fixture lists.
pub(crate) const CORE_TABLES: [&str; 15] = [
        "leads",
        "deals",
        "categories",
        "lead_categories",
        "templates",
        "template_folders",
        "campaigns",
        "campaign_steps",
        "app_metadata",
        "channel_accounts",
        "channel_identities",
        "channel_conversations",
        "conversation_participants",
        "messages",
        "message_attachments",
];

fn read_pragmas(conn: &Connection) -> Result<Value, FixtureError> {
    let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    let foreign_keys: i64 = conn.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
    let synchronous: i64 = conn.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
    let unicode_lower_sample: String =
        conn.query_row("SELECT unicode_lower('ĐẶNG THÙY TRANG')", [], |row| {
            row.get(0)
        })?;
    Ok(json!({
        "journalMode": journal_mode,
        "foreignKeys": foreign_keys,
        "synchronous": synchronous,
        "unicodeLowerRegistered": unicode_lower_sample == "đặng thùy trang",
        "unicodeLowerSample": unicode_lower_sample,
    }))
}

struct SeedMessageSpec<'a> {
    channel: Channel,
    provider_account_key: &'a str,
    account_display_name: &'a str,
    identity_namespace: &'a str,
    external_id: &'a str,
    display_name: &'a str,
    lead_id: Option<i64>,
    external_thread_id: &'a str,
    provider_message_id: &'a str,
    provider_timestamp: &'a str,
    ingested_at: &'a str,
    content_type: &'a str,
    text_content: Option<&'a str>,
    attachments: Vec<NormalizedAttachment>,
}

fn build_normalized_message(spec: SeedMessageSpec<'_>) -> NormalizedMessage {
    NormalizedMessage {
        channel: spec.channel,
        provider_account_key: spec.provider_account_key.to_string(),
        account_display_name: Some(spec.account_display_name.to_string()),
        participant: Some(NormalizedIdentity {
            identity_namespace: spec.identity_namespace.to_string(),
            external_id: spec.external_id.to_string(),
            display_name: Some(spec.display_name.to_string()),
            avatar_url: None,
            lead_id: spec.lead_id,
        }),
        sender_is_participant: true,
        external_thread_id: spec.external_thread_id.to_string(),
        conversation_kind: ConversationKind::Direct,
        conversation_title: None,
        direction: MessageDirection::Inbound,
        provider_message_id: Some(spec.provider_message_id.to_string()),
        provider_client_message_id: None,
        local_request_id: None,
        content_type: spec.content_type.to_string(),
        text_content: spec.text_content.map(str::to_string),
        content: json!({ "text": spec.text_content.unwrap_or("") }),
        attachments: spec.attachments,
        reply: None,
        mentions: Vec::new(),
        raw_payload: None,
        provider_timestamp: Some(spec.provider_timestamp.to_string()),
        ingested_at: spec.ingested_at.to_string(),
        status: MessageStatus::Received,
    }
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();

    // 01: init_db PRAGMAs, tables, core columns, indexes, and triggers
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        let pragmas = read_pragmas(&conn)?;
        let tables = list_schema_objects(&conn, "table")?;
        let indexes = list_schema_objects(&conn, "index")?;
        let triggers = list_schema_objects(&conn, "trigger")?;

        let core_tables = CORE_TABLES;
        let mut core_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for table in core_tables {
            core_columns.insert(table.to_string(), list_table_columns(&conn, table)?);
        }

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_01_init_db_pragmas_and_tables".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::init_db".to_string(),
                "rustsale_core::db::open_db_connection".to_string(),
                "rustsale_core::db::register_sql_functions".to_string(),
                "rustsale_core::conversation::migration::migrate".to_string(),
            ],
            description:
                "Fresh SQLite database after init_db: WAL mode, foreign_keys=ON, unicode_lower UDF, tables, core columns, indexes, and triggers."
                    .to_string(),
            input: json!({
                "inspectedCoreTables": core_tables,
            }),
            expected: json!({
                "pragmas": pragmas,
                "tableCount": tables.len(),
                "tables": tables,
                "indexCount": indexes.len(),
                "indexes": indexes,
                "triggerCount": triggers.len(),
                "triggers": triggers,
                "coreColumns": core_columns,
            }),
        });
    }

    // 02: init_db migration idempotency across repeated calls + data preservation
    {
        let (temp_db, conn1) = TempCoreDb::new()?;
        conn1.execute(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES (1, 'Nguyễn Bảo Ngọc', 'Công ty Minh Khang', 'new', 12000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'ngoc@minhkhang.vn', '0901234567', 'VND')",
            [],
        )?;
        let tables_first = list_schema_objects(&conn1, "table")?;
        let indexes_first = list_schema_objects(&conn1, "index")?;
        let triggers_first = list_schema_objects(&conn1, "trigger")?;
        let lead_count_first: i64 =
            conn1.query_row("SELECT COUNT(*) FROM leads", [], |row| row.get(0))?;
        drop(conn1);

        let conn2 = init_db(temp_db.path())?;
        let pragmas_second = read_pragmas(&conn2)?;
        let tables_second = list_schema_objects(&conn2, "table")?;
        let indexes_second = list_schema_objects(&conn2, "index")?;
        let triggers_second = list_schema_objects(&conn2, "trigger")?;
        let lead_count_second: i64 =
            conn2.query_row("SELECT COUNT(*) FROM leads", [], |row| row.get(0))?;
        let preserved_name: String =
            conn2.query_row("SELECT name FROM leads WHERE id = 1", [], |row| row.get(0))?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_02_init_db_migration_idempotent".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::init_db".to_string(),
                "rustsale_core::conversation::migration::migrate".to_string(),
            ],
            description:
                "Running init_db twice on the same SQLite database is idempotent: schema objects match and existing rows are preserved."
                    .to_string(),
            input: json!({
                "initCalls": 2,
                "seededLead": { "id": 1, "name": "Nguyễn Bảo Ngọc" },
            }),
            expected: json!({
                "tablesIdentical": tables_first == tables_second,
                "indexesIdentical": indexes_first == indexes_second,
                "triggersIdentical": triggers_first == triggers_second,
                "tableCount": tables_second.len(),
                "indexCount": indexes_second.len(),
                "triggerCount": triggers_second.len(),
                "pragmasAfterSecondInit": pragmas_second,
                "leadCountFirst": lead_count_first,
                "leadCountSecond": lead_count_second,
                "preservedLeadName": preserved_name,
            }),
        });
    }

    // 03: Message write (apply_normalized_message) insert + duplicate provider_message_id dedupe
    {
        let (temp_db, conn) = TempCoreDb::new()?;
        conn.execute(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES (101, 'Trần Văn Minh', 'Công ty Hòa Bình', 'new', 5000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'minh@hoabinh.vn', '0912345678', 'VND')",
            [],
        )?;
        let repo = ConversationRepository::new(temp_db.path().to_string());

        let msg1 = build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-minh-01",
            display_name: "Trần Văn Minh",
            lead_id: Some(101),
            external_thread_id: "zuid-minh-01",
            provider_message_id: "z-msg-dedupe-01",
            provider_timestamp: "2026-09-01T10:00:00.000Z",
            ingested_at: "2026-09-01T10:00:01.000Z",
            content_type: "text",
            text_content: Some("Xin chào shop, báo giá giúp mình nhé."),
            attachments: Vec::new(),
        });
        let first = repo.apply_normalized_message(&msg1)?;
        let count_after_first = repo.message_count();

        // Re-apply identical provider_message_id -> must dedupe cleanly
        let duplicate = repo.apply_normalized_message(&msg1)?;
        let count_after_dup = repo.message_count();

        // Apply distinct second message in same thread
        let msg2 = build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-minh-01",
            display_name: "Trần Văn Minh",
            lead_id: Some(101),
            external_thread_id: "zuid-minh-01",
            provider_message_id: "z-msg-dedupe-02",
            provider_timestamp: "2026-09-01T10:05:00.000Z",
            ingested_at: "2026-09-01T10:05:01.000Z",
            content_type: "text",
            text_content: Some("Mình cần 5 tài khoản cho team sales."),
            attachments: Vec::new(),
        });
        let second = repo.apply_normalized_message(&msg2)?;
        let count_after_second = repo.message_count();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_03_apply_message_insert_and_dedupe".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::apply_normalized_message"
                    .to_string(),
                "rustsale_core::conversation::repository::ConversationRepository::message_count"
                    .to_string(),
            ],
            description:
                "Message upsert inserts a new row on first delivery, deduplicates identical provider_message_id, and appends subsequent distinct messages in the same conversation."
                    .to_string(),
            input: json!({
                "leadId": 101,
                "providerMessageIds": ["z-msg-dedupe-01", "z-msg-dedupe-01", "z-msg-dedupe-02"],
            }),
            expected: json!({
                "firstApply": {
                    "channelAccountId": first.channel_account_id,
                    "identityId": first.identity_id,
                    "conversationId": first.conversation_id,
                    "messageId": first.message_id,
                    "duplicate": first.duplicate,
                    "messageCount": count_after_first,
                },
                "duplicateApply": {
                    "channelAccountId": duplicate.channel_account_id,
                    "identityId": duplicate.identity_id,
                    "conversationId": duplicate.conversation_id,
                    "messageId": duplicate.message_id,
                    "sameMessageId": duplicate.message_id == first.message_id,
                    "duplicate": duplicate.duplicate,
                    "messageCount": count_after_dup,
                },
                "secondApply": {
                    "conversationId": second.conversation_id,
                    "sameConversationId": second.conversation_id == first.conversation_id,
                    "messageId": second.message_id,
                    "duplicate": second.duplicate,
                    "messageCount": count_after_second,
                },
            }),
        });
    }

    // 04: Attachment-only message persistence (empty text body, image attachment stored & returned)
    {
        let (temp_db, conn) = TempCoreDb::new()?;
        conn.execute(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES (102, 'Phạm Thị Lan', 'Studio Hoa Sen', 'new', 0.0, '2026-09-01T08:00:00Z', 'Lan Anh', '', '0933111222', 'VND')",
            [],
        )?;
        let repo = ConversationRepository::new(temp_db.path().to_string());

        let attachment_only = build_normalized_message(SeedMessageSpec {
            channel: Channel::WhatsApp,
            provider_account_key: "wa-acc-01",
            account_display_name: "WA Business",
            identity_namespace: "whatsapp_jid",
            external_id: "84933111222@s.whatsapp.net",
            display_name: "Phạm Thị Lan",
            lead_id: Some(102),
            external_thread_id: "84933111222@s.whatsapp.net",
            provider_message_id: "wa-att-only-01",
            provider_timestamp: "2026-09-01T11:00:00.000Z",
            ingested_at: "2026-09-01T11:00:01.000Z",
            content_type: "image",
            text_content: None,
            attachments: vec![NormalizedAttachment {
                provider_attachment_id: Some("wa-media-01".to_string()),
                media_type: "image".to_string(),
                mime_type: "image/jpeg".to_string(),
                file_name: Some("hop-dong-trang-1.jpg".to_string()),
                size_bytes: Some(245760),
                remote_url: Some("https://cdn.example.test/hop-dong-trang-1.jpg".to_string()),
                thumbnail_url: None,
                metadata_json: Some(json!({ "width": 1200, "height": 1600 })),
            }],
        });
        let applied = repo.apply_normalized_message(&attachment_only)?;
        let timeline = repo.get_conversation_timeline(applied.conversation_id, None, 20)?;
        let items: Vec<Value> = timeline
            .items
            .iter()
            .map(|m| {
                json!({
                    "id": m.id,
                    "channel": m.channel.as_str(),
                    "contentType": m.content_type,
                    "textContent": m.text_content,
                    "occurredAt": m.occurred_at,
                    "status": m.status.as_str(),
                    "attachments": m.attachments.iter().map(|a| json!({
                        "mediaType": a.media_type,
                        "mimeType": a.mime_type,
                        "fileName": a.file_name,
                        "sizeBytes": a.size_bytes,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_04_apply_message_attachment_only".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::apply_normalized_message"
                    .to_string(),
                "rustsale_core::conversation::repository::ConversationRepository::get_conversation_timeline"
                    .to_string(),
            ],
            description:
                "Persists an attachment-only inbound message (null text_content) and verifies attachment metadata is returned in the timeline."
                    .to_string(),
            input: json!({
                "leadId": 102,
                "channel": "whatsapp",
                "providerMessageId": "wa-att-only-01",
                "textContent": null,
                "attachmentFileName": "hop-dong-trang-1.jpg",
            }),
            expected: json!({
                "appliedMessageId": applied.message_id,
                "conversationId": applied.conversation_id,
                "duplicate": applied.duplicate,
                "timelineItemCount": items.len(),
                "items": items,
            }),
        });
    }

    // 05: mark_read & real unreadCounts impact (including Alice's "Zalo + chưa đọc" inbox scenario)
    {
        let (temp_db, conn) = TempCoreDb::new()?;
        conn.execute_batch(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
                (201, 'Nguyễn Thị Hương', 'Công ty Hương Việt', 'new', 10000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'huong@viet.vn', '0901112233', 'VND'),
                (202, 'Lê Quốc Dũng', 'Nội Thất Dũng Phát', 'qualified', 20000000.0, '2026-09-01T08:00:00Z', 'Minh Trí', 'dung@phat.vn', '0902223344', 'VND');",
        )?;
        let repo = ConversationRepository::new(temp_db.path().to_string());

        // Lead 201: 2 unread Zalo messages + 1 unread WhatsApp message
        let z1_a = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-huong",
            display_name: "Nguyễn Thị Hương",
            lead_id: Some(201),
            external_thread_id: "zuid-huong",
            provider_message_id: "z-unread-1",
            provider_timestamp: "2026-09-01T09:00:00.000Z",
            ingested_at: "2026-09-01T09:00:01.000Z",
            content_type: "text",
            text_content: Some("Chào shop, mình hỏi gói cơ bản."),
            attachments: Vec::new(),
        }))?;
        let _z1_b = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-huong",
            display_name: "Nguyễn Thị Hương",
            lead_id: Some(201),
            external_thread_id: "zuid-huong",
            provider_message_id: "z-unread-2",
            provider_timestamp: "2026-09-01T09:05:00.000Z",
            ingested_at: "2026-09-01T09:05:01.000Z",
            content_type: "text",
            text_content: Some("Gửi bảng giá giúp mình nhé!"),
            attachments: Vec::new(),
        }))?;
        let _wa1 = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::WhatsApp,
            provider_account_key: "wa-acc-01",
            account_display_name: "WA Business",
            identity_namespace: "whatsapp_jid",
            external_id: "84901112233@s.whatsapp.net",
            display_name: "Nguyễn Thị Hương WA",
            lead_id: Some(201),
            external_thread_id: "84901112233@s.whatsapp.net",
            provider_message_id: "wa-unread-1",
            provider_timestamp: "2026-09-01T09:10:00.000Z",
            ingested_at: "2026-09-01T09:10:01.000Z",
            content_type: "text",
            text_content: Some("Mình nhắn thêm qua WhatsApp."),
            attachments: Vec::new(),
        }))?;

        // Lead 202: 1 unread Zalo message
        let _z2 = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-dung",
            display_name: "Lê Quốc Dũng",
            lead_id: Some(202),
            external_thread_id: "zuid-dung",
            provider_message_id: "z-unread-3",
            provider_timestamp: "2026-09-01T09:15:00.000Z",
            ingested_at: "2026-09-01T09:15:01.000Z",
            content_type: "text",
            text_content: Some("Còn hàng mẫu gỗ sồi không em?"),
            attachments: Vec::new(),
        }))?;

        let snapshot_inbox = |repo: &ConversationRepository| -> Result<Value, FixtureError> {
            let items = repo.list_inbox()?;
            let all_page = page_inbox(items.clone(), &InboxQuery::default(), None, 50)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
            let zalo_unread_page = page_inbox(
                items,
                &InboxQuery {
                    channel: Some(Channel::Zalo),
                    unread_only: true,
                    ..InboxQuery::default()
                },
                None,
                50,
            )
            .map_err(|e| FixtureError::Core(e.to_string()))?;
            let mut unread_by_channel: BTreeMap<String, u64> = BTreeMap::new();
            let mut total_unread: u64 = 0;
            for item in &all_page.items {
                total_unread += item.unread_count;
                for badge in &item.channels {
                    *unread_by_channel
                        .entry(badge.channel.as_str().to_string())
                        .or_insert(0) += badge.unread_count;
                }
            }
            Ok(json!({
                "allKeys": all_page.items.iter().map(|i| i.key.clone()).collect::<Vec<_>>(),
                "allUnreadPerKey": all_page.items.iter().map(|i| json!({
                    "key": i.key,
                    "unreadCount": i.unread_count,
                    "channels": i.channels.iter().map(|b| json!({
                        "channel": b.channel.as_str(),
                        "messageCount": b.message_count,
                        "unreadCount": b.unread_count,
                    })).collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
                "unreadCounts": {
                    "all": total_unread,
                    "byChannel": unread_by_channel,
                },
                "zaloUnreadKeys": zalo_unread_page.items.iter().map(|i| i.key.clone()).collect::<Vec<_>>(),
                "zaloUnreadTotal": zalo_unread_page.total,
            }))
        };

        let before = snapshot_inbox(&repo)?;

        // Mark only lead 201's Zalo conversation read
        let zalo_conv_key = format!("conversation:{}", z1_a.conversation_id);
        let (rows_zalo_conv, conv_ids_zalo_conv) =
            repo.mark_conversation_read_with_ids(&zalo_conv_key)?;
        let after_zalo_conv = snapshot_inbox(&repo)?;

        // Mark remaining channels for lead 201 read by lead key
        let (rows_lead_201, conv_ids_lead_201) =
            repo.mark_conversation_read_with_ids("lead:201")?;
        let after_lead_201 = snapshot_inbox(&repo)?;

        // Idempotent repeat call on lead:201
        let (rows_repeat, conv_ids_repeat) = repo.mark_conversation_read_with_ids("lead:201")?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_05_mark_read_and_unread_counts".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::apply_normalized_message"
                    .to_string(),
                "rustsale_core::conversation::repository::ConversationRepository::list_inbox"
                    .to_string(),
                "rustsale_core::conversation::repository::ConversationRepository::mark_conversation_read_with_ids"
                    .to_string(),
                "rustsale_core::paging::inbox::page_inbox".to_string(),
            ],
            description:
                "Real unread Zalo/WhatsApp messages, Zalo+unread inbox filter, partial mark_read by conversation key, mark_read by lead key, and idempotent repeat."
                    .to_string(),
            input: json!({
                "leads": [201, 202],
                "markReadSequence": [
                    zalo_conv_key,
                    "lead:201",
                    "lead:201",
                ],
            }),
            expected: json!({
                "beforeMarkRead": before,
                "markZaloConvResult": {
                    "rowsAffected": rows_zalo_conv,
                    "unreadConversationIds": conv_ids_zalo_conv,
                },
                "afterZaloConvMarkRead": after_zalo_conv,
                "markLead201Result": {
                    "rowsAffected": rows_lead_201,
                    "unreadConversationIds": conv_ids_lead_201,
                },
                "afterLead201MarkRead": after_lead_201,
                "repeatLead201Result": {
                    "rowsAffected": rows_repeat,
                    "unreadConversationIds": conv_ids_repeat,
                },
            }),
        });
    }

    // 06: Timeline tie-break when two messages share the exact same occurred_at timestamp
    {
        let (temp_db, conn) = TempCoreDb::new()?;
        conn.execute(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES (301, 'Võ Thành Đạt', 'Công ty Thành Đạt', 'new', 0.0, '2026-09-01T08:00:00Z', 'Lan Anh', '', '0944555666', 'VND')",
            [],
        )?;
        let repo = ConversationRepository::new(temp_db.path().to_string());

        let m1 = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-dat",
            display_name: "Võ Thành Đạt",
            lead_id: Some(301),
            external_thread_id: "zuid-dat",
            provider_message_id: "z-tie-1",
            provider_timestamp: "2026-09-01T12:00:00.000Z",
            ingested_at: "2026-09-01T12:00:01.000Z",
            content_type: "text",
            text_content: Some("Tin thứ nhất cùng mốc 12:00:00.000Z"),
            attachments: Vec::new(),
        }))?;
        let m2 = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-dat",
            display_name: "Võ Thành Đạt",
            lead_id: Some(301),
            external_thread_id: "zuid-dat",
            provider_message_id: "z-tie-2",
            provider_timestamp: "2026-09-01T12:00:00.000Z",
            ingested_at: "2026-09-01T12:00:02.000Z",
            content_type: "text",
            text_content: Some("Tin thứ hai cùng mốc 12:00:00.000Z"),
            attachments: Vec::new(),
        }))?;
        let m3 = repo.apply_normalized_message(&build_normalized_message(SeedMessageSpec {
            channel: Channel::Zalo,
            provider_account_key: "zalo-acc-01",
            account_display_name: "Sale 01",
            identity_namespace: "zalo_uid",
            external_id: "zuid-dat",
            display_name: "Võ Thành Đạt",
            lead_id: Some(301),
            external_thread_id: "zuid-dat",
            provider_message_id: "z-tie-3",
            provider_timestamp: "2026-09-01T12:01:00.000Z",
            ingested_at: "2026-09-01T12:01:01.000Z",
            content_type: "text",
            text_content: Some("Tin sau đó lúc 12:01:00.000Z"),
            attachments: Vec::new(),
        }))?;

        let full = repo.get_conversation_timeline(m1.conversation_id, None, 10)?;
        let page1 = repo.get_conversation_timeline(m1.conversation_id, None, 2)?;
        let cursor = page1.next_cursor.as_ref().map(|c| TimelineCursor {
            occurred_at: c.occurred_at.clone(),
            message_id: c.message_id,
        });
        let page2 = repo.get_conversation_timeline(m1.conversation_id, cursor.as_ref(), 2)?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "db_schema_06_timeline_tiebreak_same_occurred_at".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::apply_normalized_message"
                    .to_string(),
                "rustsale_core::conversation::repository::ConversationRepository::get_conversation_timeline"
                    .to_string(),
            ],
            description:
                "Deterministic tie-breaking by message id when two persisted messages have the exact same occurred_at timestamp, including cursor pagination across the tie."
                    .to_string(),
            input: json!({
                "leadId": 301,
                "tiedTimestamp": "2026-09-01T12:00:00.000Z",
                "insertedMessageIds": [m1.message_id, m2.message_id, m3.message_id],
                "pageLimit": 2,
            }),
            expected: json!({
                "fullOrderIds": full.items.iter().map(|i| i.id).collect::<Vec<_>>(),
                "fullOrderTimestamps": full.items.iter().map(|i| i.occurred_at.clone()).collect::<Vec<_>>(),
                "page1Ids": page1.items.iter().map(|i| i.id).collect::<Vec<_>>(),
                "page1NextCursor": page1.next_cursor,
                "page2Ids": page2.items.iter().map(|i| i.id).collect::<Vec<_>>(),
                "page2NextCursor": page2.next_cursor,
            }),
        });
    }

    Ok(cases)
}

/// Writes the schema `init_db` leaves behind: every `sqlite_master` statement in creation order,
/// each one followed by a `-- @@` separator line (`rul-core/conversations` embeds it as `db.rls`).
/// Returns the number of statements written.
pub fn dump_ddl(path: &std::path::Path) -> Result<usize, FixtureError> {
    let (_temp_db, conn) = TempCoreDb::new()?;
    let mut stmt = conn.prepare(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = String::new();
    let mut count = 0usize;
    for row in rows {
        out.push_str(&row?);
        out.push_str("\n-- @@\n");
        count += 1;
    }
    std::fs::write(path, out).map_err(|source| FixtureError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(count)
}
