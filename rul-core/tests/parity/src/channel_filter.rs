//! Suite 1: Conversation channel parsing, multi-channel timeline filtering,
//! and inbox channel/search/sort filtering against `crates/rustsale-core`.

use crate::{FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rusqlite::Connection;
use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_core::conversation::types::{
    Channel, ChannelBadgeSummary, ConversationKind, InboxItem, InboxItemKind, InboxReplyTarget,
    TimelineCursor, TimelinePage,
};
use rustsale_core::paging::inbox::{page_inbox, InboxQuery, InboxSort};
use serde_json::{json, Value};

const SUITE: &str = "channel_filter";

/// The multi-channel contact seed of cases 04..17 and 21 (also replayed by the `timeline`
/// suite and the Rul timeline tests).
pub(crate) const CONTACT_SEED_SQL: &str = "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, currency)
         VALUES (101, 'Nguyễn Minh Quân', 'Công ty TNHH Ánh Dương', 'qualified', 25000000.0, '2026-09-01T09:00:00Z', 'Lan Anh', 'quan.nguyen@anhduong.vn', '0901234567', 'Khách hàng đa kênh', 'Quận 1, TP.HCM', 1, 1, 'VND');

         INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at) VALUES
            (1, 'zalo', 'zalo-acc-01', 'Zalo Bán Hàng', 'connected', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (2, 'whatsapp', 'wa-acc-01', 'WhatsApp Hỗ Trợ', 'connected', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (3, 'messenger', 'fb-page-01', 'Fanpage Ánh Dương', 'connected', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (4, 'email', 'smtp-acc-01', 'sales@anhduong.vn', 'connected', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');

         INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, link_confidence, created_at, updated_at) VALUES
            (201, 101, 'zalo', 1, 'zalo_uid', 'zuid-101', '0901234567', 'Nguyễn Minh Quân', 'manual', 1.0, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (202, 101, 'whatsapp', 2, 'phone', '84901234567', '84901234567', 'Quân Nguyễn WA', 'auto_phone', 1.0, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (203, 101, 'messenger', 3, 'facebook_psid', 'psid-101', NULL, 'Minh Quân FB', 'manual', 1.0, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
            (204, 101, 'email', 4, 'email', 'quan.nguyen@anhduong.vn', 'quan.nguyen@anhduong.vn', 'Nguyễn Minh Quân', 'manual', 1.0, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');

         INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES
            (301, 1, 'zuid-101', 'direct', 'Nguyễn Minh Quân', 'active', '2026-09-01T14:00:00.000Z', '2026-09-01T00:00:00Z', '2026-09-01T14:00:00.000Z'),
            (302, 2, '84901234567@s.whatsapp.net', 'direct', 'Quân Nguyễn WA', 'active', '2026-09-01T15:00:00.000Z', '2026-09-01T00:00:00Z', '2026-09-01T15:00:00.000Z'),
            (303, 3, 't-fb-101', 'direct', 'Minh Quân FB', 'active', '2026-09-01T16:00:00.000Z', '2026-09-01T00:00:00Z', '2026-09-01T16:00:00.000Z'),
            (304, 4, 'mail-thread-101', 'email_thread', 'Báo giá hợp đồng Q3', 'active', '2026-09-01T17:00:00.000Z', '2026-09-01T00:00:00Z', '2026-09-01T17:00:00.000Z'),
            -- Group conversation must NOT appear in direct/email_thread contact timeline
            (305, 1, 'zalo-group-999', 'group', 'Nhóm Nội Bộ', 'active', '2026-09-01T18:00:00.000Z', '2026-09-01T00:00:00Z', '2026-09-01T18:00:00.000Z');

         INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES
            (301, 201, 'member', '2026-09-01T00:00:00Z'),
            (302, 202, 'member', '2026-09-01T00:00:00Z'),
            (303, 203, 'member', '2026-09-01T00:00:00Z'),
            (304, 204, 'member', '2026-09-01T00:00:00Z'),
            (305, 201, 'member', '2026-09-01T00:00:00Z');

         INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES
            (401, 301, 201, 'inbound', 'z-msg-1', 'text', 'Chào shop, mình cần hỏi báo giá qua Zalo.', '{\"text\":\"Chào shop, mình cần hỏi báo giá qua Zalo.\"}', '2026-09-01T10:00:00.000Z', '2026-09-01T10:00:01.000Z', 'received'),
            (402, 302, 202, 'inbound', 'wa-msg-1', 'image', 'Ảnh mẫu sản phẩm từ WhatsApp', '{\"text\":\"Ảnh mẫu sản phẩm từ WhatsApp\"}', '2026-09-01T11:00:00.000Z', '2026-09-01T11:00:01.000Z', 'received'),
            (403, 303, 203, 'inbound', 'fb-msg-1', 'text', 'Shop kiểm tra đơn hàng giúp mình trên Messenger nhé!', '{\"text\":\"Shop kiểm tra đơn hàng giúp mình trên Messenger nhé!\"}', '2026-09-01T12:00:00.000Z', '2026-09-01T12:00:01.000Z', 'received'),
            (404, 304, 204, 'inbound', 'em-msg-1', 'file', 'Đính kèm bảng báo giá PDF qua Email', '{\"text\":\"Đính kèm bảng báo giá PDF qua Email\"}', '2026-09-01T13:00:00.000Z', '2026-09-01T13:00:01.000Z', 'received'),
            (405, 301, NULL, 'outbound', 'z-msg-2', 'text', 'Dạ em đã gửi bảng giá chi tiết qua Zalo ạ.', '{\"text\":\"Dạ em đã gửi bảng giá chi tiết qua Zalo ạ.\"}', '2026-09-01T14:00:00.000Z', '2026-09-01T14:00:01.000Z', 'sent'),
            (406, 302, NULL, 'outbound', 'wa-msg-2', 'text', 'Xác nhận lịch giao hàng trên WhatsApp.', '{\"text\":\"Xác nhận lịch giao hàng trên WhatsApp.\"}', '2026-09-01T15:00:00.000Z', '2026-09-01T15:00:01.000Z', 'delivered'),
            (407, 303, 203, 'inbound', 'fb-msg-2', 'audio', 'Ghi âm phản hồi Messenger', '{\"text\":\"Ghi âm phản hồi Messenger\"}', '2026-09-01T16:00:00.000Z', '2026-09-01T16:00:01.000Z', 'received'),
            (408, 304, NULL, 'outbound', 'em-msg-2', 'text', 'Kính gửi anh Quân hợp đồng đã ký.', '{\"text\":\"Kính gửi anh Quân hợp đồng đã ký.\"}', '2026-09-01T17:00:00.000Z', '2026-09-01T17:00:01.000Z', 'sent'),
            -- Group message should be excluded by get_contact_timeline
            (409, 305, 201, 'inbound', 'z-grp-1', 'text', 'Tin nhắn nhóm không nằm trong timeline 1:1', '{\"text\":\"Tin nhắn nhóm không nằm trong timeline 1:1\"}', '2026-09-01T18:00:00.000Z', '2026-09-01T18:00:01.000Z', 'received');

         INSERT INTO message_attachments (id, message_id, attachment_type, mime_type, file_name, remote_url, created_at) VALUES
            (501, 402, 'image', '', 'san-pham.jpg', 'https://cdn.example.test/wa/san-pham.jpg', '2026-09-01T11:00:00Z'),
            (502, 404, 'file', NULL, 'bao-gia-q3.pdf', 'https://cdn.example.test/email/bao-gia-q3.pdf', '2026-09-01T13:00:00Z'),
            (503, 407, 'audio', '   ', 'voice-note.mp3', 'https://cdn.example.test/fb/voice-note.mp3', '2026-09-01T16:00:00Z');";

fn seed_multichannel_contact_db(conn: &Connection) -> Result<(), FixtureError> {
    conn.execute_batch(CONTACT_SEED_SQL)?;
    Ok(())
}

/// Case 21: two messages sharing one `occurred_at` across Zalo and WhatsApp.
pub(crate) const TIE_SEED_SQL: &str = r#"INSERT INTO messages (
                id, conversation_id, sender_identity_id, direction,
                provider_message_id, content_type, text_content, content_json,
                provider_timestamp, ingested_at, status
             ) VALUES
                (411, 301, 201, 'inbound', 'z-tie-411', 'text', 'Tin Zalo lúc 15:30:00.000Z', '{"text":"Tin Zalo lúc 15:30:00.000Z"}', '2026-09-01T15:30:00.000Z', '2026-09-01T15:30:01.000Z', 'received'),
                (412, 302, 202, 'inbound', 'wa-tie-412', 'text', 'Tin WhatsApp cùng mốc 15:30:00.000Z', '{"text":"Tin WhatsApp cùng mốc 15:30:00.000Z"}', '2026-09-01T15:30:00.000Z', '2026-09-01T15:30:02.000Z', 'received');"#;

fn timeline_summary(page: &TimelinePage) -> Value {
    let items: Vec<Value> = page
        .items
        .iter()
        .map(|msg| {
            let attachments: Vec<Value> = msg
                .attachments
                .iter()
                .map(|att| {
                    json!({
                        "id": att.id,
                        "mediaType": att.media_type,
                        "mimeType": att.mime_type,
                        "fileName": att.file_name,
                    })
                })
                .collect();
            json!({
                "id": msg.id,
                "conversationId": msg.conversation_id,
                "channel": msg.channel.as_str(),
                "direction": msg.direction.as_str(),
                "contentType": msg.content_type,
                "textContent": msg.text_content,
                "occurredAt": msg.occurred_at,
                "status": msg.status.as_str(),
                "senderDisplayName": msg.sender_display_name,
                "attachments": attachments,
            })
        })
        .collect();
    json!({
        "count": items.len(),
        "messageIds": page.items.iter().map(|m| m.id).collect::<Vec<_>>(),
        "channelsPresent": page.items.iter().map(|m| m.channel.as_str()).collect::<Vec<_>>(),
        "nextCursor": page.next_cursor,
        "snapshotSequence": page.snapshot_sequence,
        "items": items,
    })
}

fn sample_inbox_items() -> Vec<InboxItem> {
    vec![
        InboxItem {
            key: "lead:101".to_string(),
            kind: InboxItemKind::Customer,
            lead_id: Some(101),
            conversation_id: Some(301),
            identity_id: Some(201),
            title: "Nguyễn Minh Quân".to_string(),
            avatar_url: None,
            last_message_preview: Some("Kính gửi anh Quân báo giá hợp đồng Q3".to_string()),
            last_message_at: Some("2026-09-01T17:00:00.000Z".to_string()),
            unread_count: 5,
            channels: vec![
                ChannelBadgeSummary {
                    channel: Channel::Zalo,
                    message_count: 2,
                    unread_count: 1,
                },
                ChannelBadgeSummary {
                    channel: Channel::WhatsApp,
                    message_count: 2,
                    unread_count: 1,
                },
                ChannelBadgeSummary {
                    channel: Channel::Messenger,
                    message_count: 2,
                    unread_count: 2,
                },
                ChannelBadgeSummary {
                    channel: Channel::Email,
                    message_count: 2,
                    unread_count: 1,
                },
            ],
            reply_targets: vec![InboxReplyTarget {
                conversation_id: 301,
                channel_account_id: 1,
                channel: Channel::Zalo,
                account_display_name: Some("Zalo Bán Hàng".to_string()),
                conversation_kind: ConversationKind::Direct,
                last_inbound_at: Some("2026-09-01T10:00:00.000Z".to_string()),
                last_message_at: Some("2026-09-01T14:00:00.000Z".to_string()),
            }],
            participant_count: 1,
            participants: Vec::new(),
        },
        InboxItem {
            key: "lead:102".to_string(),
            kind: InboxItemKind::Customer,
            lead_id: Some(102),
            conversation_id: Some(310),
            identity_id: Some(210),
            title: "Trần Thị Bích Ngọc".to_string(),
            avatar_url: None,
            last_message_preview: Some("Đơn hàng #204 đã giao thành công".to_string()),
            last_message_at: Some("2026-09-01T16:30:00.000Z".to_string()),
            unread_count: 0,
            channels: vec![
                ChannelBadgeSummary {
                    channel: Channel::Zalo,
                    message_count: 4,
                    unread_count: 0,
                },
                ChannelBadgeSummary {
                    channel: Channel::Messenger,
                    message_count: 3,
                    unread_count: 0,
                },
            ],
            reply_targets: Vec::new(),
            participant_count: 1,
            participants: Vec::new(),
        },
        InboxItem {
            key: "identity:211".to_string(),
            kind: InboxItemKind::Unknown,
            lead_id: None,
            conversation_id: Some(311),
            identity_id: Some(211),
            title: "Đỗ Hoàng Hải (WhatsApp)".to_string(),
            avatar_url: None,
            last_message_preview: Some("Xin tư vấn gói doanh nghiệp".to_string()),
            last_message_at: Some("2026-09-01T18:15:00.000Z".to_string()),
            unread_count: 2,
            channels: vec![ChannelBadgeSummary {
                channel: Channel::WhatsApp,
                message_count: 2,
                unread_count: 2,
            }],
            reply_targets: Vec::new(),
            participant_count: 1,
            participants: Vec::new(),
        },
        InboxItem {
            key: "conversation:312".to_string(),
            kind: InboxItemKind::Group,
            lead_id: None,
            conversation_id: Some(312),
            identity_id: None,
            title: "Nhóm Chăm Sóc Khách Hàng VIP".to_string(),
            avatar_url: None,
            last_message_preview: Some("Cập nhật bảng giá tháng 9".to_string()),
            last_message_at: Some("2026-09-01T15:00:00.000Z".to_string()),
            unread_count: 9,
            channels: vec![ChannelBadgeSummary {
                channel: Channel::Zalo,
                message_count: 12,
                unread_count: 9,
            }],
            reply_targets: Vec::new(),
            participant_count: 6,
            participants: Vec::new(),
        },
        InboxItem {
            key: "lead:103".to_string(),
            kind: InboxItemKind::Customer,
            lead_id: Some(103),
            conversation_id: Some(313),
            identity_id: Some(213),
            title: "Ánh Tuyết Logistics".to_string(),
            avatar_url: None,
            last_message_preview: Some("Hợp đồng vận chuyển đường bộ".to_string()),
            last_message_at: Some("2026-09-01T12:00:00.000Z".to_string()),
            unread_count: 1,
            channels: vec![ChannelBadgeSummary {
                channel: Channel::Email,
                message_count: 1,
                unread_count: 1,
            }],
            reply_targets: Vec::new(),
            participant_count: 1,
            participants: Vec::new(),
        },
    ]
}

fn inbox_page_summary(
    items: Vec<InboxItem>,
    query: &InboxQuery,
    cursor: Option<&str>,
    limit: u32,
) -> Result<Value, FixtureError> {
    let page = page_inbox(items, query, cursor, limit)
        .map_err(|err| FixtureError::Core(err.to_string()))?;
    Ok(json!({
        "total": page.total,
        "nextCursor": page.next_cursor,
        "keys": page.items.iter().map(|i| i.key.clone()).collect::<Vec<_>>(),
        "titles": page.items.iter().map(|i| i.title.clone()).collect::<Vec<_>>(),
        "unreadCounts": page.items.iter().map(|i| i.unread_count).collect::<Vec<_>>(),
    }))
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();

    // 01: Valid channel string parsing & round-trip
    {
        let inputs = ["zalo", "whatsapp", "messenger", "email"];
        let results: Vec<Value> = inputs
            .iter()
            .map(|raw| match Channel::from_str(raw) {
                Ok(ch) => json!({ "input": raw, "ok": true, "canonical": ch.as_str() }),
                Err(err) => json!({ "input": raw, "ok": false, "error": err }),
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_01_parse_valid_channels".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::types::Channel::from_str".to_string(),
                "rustsale_core::conversation::types::Channel::as_str".to_string(),
            ],
            description: "Valid canonical channel identifiers parse and round-trip via as_str."
                .to_string(),
            input: json!({ "channels": inputs }),
            expected: json!({ "results": results }),
        });
    }

    // 02: Invalid empty and whitespace channel strings
    {
        let inputs = ["", "   ", "\t\n", " zalo", "zalo ", " whatsapp "];
        let results: Vec<Value> = inputs
            .iter()
            .map(|raw| match Channel::from_str(raw) {
                Ok(ch) => json!({ "input": raw, "ok": true, "canonical": ch.as_str() }),
                Err(err) => json!({ "input": raw, "ok": false, "error": err }),
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_02_parse_invalid_empty_and_whitespace".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::types::Channel::from_str".to_string()
            ],
            description: "Empty strings and padded channel names are rejected strictly."
                .to_string(),
            input: json!({ "channels": inputs }),
            expected: json!({ "results": results }),
        });
    }

    // 03: Invalid case, aliases, composite strings, and Vietnamese Unicode channel inputs
    {
        let inputs = [
            "Zalo",
            "WHATSAPP",
            "Messenger",
            "EMAIL",
            "facebook",
            "fb",
            "sms",
            "telegram",
            "all",
            "zalo,whatsapp",
            "nhắn tin",
        ];
        let results: Vec<Value> = inputs
            .iter()
            .map(|raw| match Channel::from_str(raw) {
                Ok(ch) => json!({ "input": raw, "ok": true, "canonical": ch.as_str() }),
                Err(err) => json!({ "input": raw, "ok": false, "error": err }),
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_03_parse_invalid_case_and_aliases".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::types::Channel::from_str".to_string()
            ],
            description:
                "Uppercase variants, unsupported providers, aliases, and Unicode strings fail."
                    .to_string(),
            input: json!({ "channels": inputs }),
            expected: json!({ "results": results }),
        });
    }

    // Seed isolated temp DB once for multi-channel contact timeline cases 04..17
    let (temp_db, conn) = TempCoreDb::new()?;
    seed_multichannel_contact_db(&conn)?;
    drop(conn);
    let repo = ConversationRepository::new(temp_db.path().to_string());

    let timeline_specs: &[(&str, &str, &[Channel])] = &[
        (
            "channel_filter_04_timeline_all_four_channels",
            "All 4 channels selected returns all direct/email_thread messages chronologically and excludes group chats.",
            &[
                Channel::Zalo,
                Channel::WhatsApp,
                Channel::Messenger,
                Channel::Email,
            ],
        ),
        (
            "channel_filter_05_timeline_single_zalo",
            "Single-channel filter [zalo] returns only Zalo messages.",
            &[Channel::Zalo],
        ),
        (
            "channel_filter_06_timeline_single_whatsapp",
            "Single-channel filter [whatsapp] returns only WhatsApp messages with fallback MIME.",
            &[Channel::WhatsApp],
        ),
        (
            "channel_filter_07_timeline_single_messenger",
            "Single-channel filter [messenger] returns only Messenger messages with audio MIME fallback.",
            &[Channel::Messenger],
        ),
        (
            "channel_filter_08_timeline_single_email",
            "Single-channel filter [email] returns only email_thread messages with PDF file fallback.",
            &[Channel::Email],
        ),
        (
            "channel_filter_09_timeline_combo_zalo_whatsapp",
            "2-channel combination [zalo, whatsapp].",
            &[Channel::Zalo, Channel::WhatsApp],
        ),
        (
            "channel_filter_10_timeline_combo_zalo_messenger",
            "2-channel combination [zalo, messenger].",
            &[Channel::Zalo, Channel::Messenger],
        ),
        (
            "channel_filter_11_timeline_combo_zalo_email",
            "2-channel combination [zalo, email].",
            &[Channel::Zalo, Channel::Email],
        ),
        (
            "channel_filter_12_timeline_combo_whatsapp_messenger",
            "2-channel combination [whatsapp, messenger].",
            &[Channel::WhatsApp, Channel::Messenger],
        ),
        (
            "channel_filter_13_timeline_combo_whatsapp_email",
            "2-channel combination [whatsapp, email].",
            &[Channel::WhatsApp, Channel::Email],
        ),
        (
            "channel_filter_14_timeline_combo_messenger_email",
            "2-channel combination [messenger, email].",
            &[Channel::Messenger, Channel::Email],
        ),
        (
            "channel_filter_15_timeline_combo_three_channels",
            "3-channel combination [zalo, whatsapp, messenger] excludes Email.",
            &[Channel::Zalo, Channel::WhatsApp, Channel::Messenger],
        ),
    ];

    for (id, desc, channels) in timeline_specs {
        let page = repo.get_contact_timeline(101, channels, None, 50)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: (*id).to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::get_contact_timeline"
                    .to_string(),
            ],
            description: (*desc).to_string(),
            input: json!({
                "leadId": 101,
                "channels": channels.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
                "before": Value::Null,
                "limit": 50,
            }),
            expected: timeline_summary(&page),
        });
    }

    // 16: Empty channels slice, non-existent lead, and duplicate channels in filter
    {
        let empty_channels = repo.get_contact_timeline(101, &[], None, 50)?;
        let missing_lead = repo.get_contact_timeline(
            99999,
            &[
                Channel::Zalo,
                Channel::WhatsApp,
                Channel::Messenger,
                Channel::Email,
            ],
            None,
            50,
        )?;
        let duplicate_channels =
            repo.get_contact_timeline(101, &[Channel::Zalo, Channel::Zalo], None, 50)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_16_timeline_empty_missing_and_duplicate".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::get_contact_timeline"
                    .to_string(),
            ],
            description:
                "Empty channel slice returns empty page; missing lead returns empty; duplicate channel filters deduplicate cleanly."
                    .to_string(),
            input: json!({
                "emptyChannels": { "leadId": 101, "channels": [], "limit": 50 },
                "missingLead": { "leadId": 99999, "channels": ["zalo", "whatsapp", "messenger", "email"], "limit": 50 },
                "duplicateChannels": { "leadId": 101, "channels": ["zalo", "zalo"], "limit": 50 },
            }),
            expected: json!({
                "emptyChannels": timeline_summary(&empty_channels),
                "missingLead": timeline_summary(&missing_lead),
                "duplicateChannels": timeline_summary(&duplicate_channels),
            }),
        });
    }

    // 17: Multi-channel cursor pagination (limit = 3 across 8 messages)
    {
        let all = [
            Channel::Zalo,
            Channel::WhatsApp,
            Channel::Messenger,
            Channel::Email,
        ];
        let page1 = repo.get_contact_timeline(101, &all, None, 3)?;
        let cursor1: Option<TimelineCursor> = page1.next_cursor.clone();
        let page2 = repo.get_contact_timeline(101, &all, cursor1.as_ref(), 3)?;
        let cursor2: Option<TimelineCursor> = page2.next_cursor.clone();
        let page3 = repo.get_contact_timeline(101, &all, cursor2.as_ref(), 3)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_17_timeline_cursor_pagination".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::get_contact_timeline"
                    .to_string(),
            ],
            description:
                "Keyset cursor pagination across all 4 channels walks newest-to-oldest pages without gaps or overlap."
                    .to_string(),
            input: json!({
                "leadId": 101,
                "channels": ["zalo", "whatsapp", "messenger", "email"],
                "limit": 3,
            }),
            expected: json!({
                "page1": timeline_summary(&page1),
                "page2": timeline_summary(&page2),
                "page3": timeline_summary(&page3),
            }),
        });
    }

    // 18: Inbox filtering: All vs each single channel
    {
        let base = sample_inbox_items();
        let all_res = inbox_page_summary(base.clone(), &InboxQuery::default(), None, 50)?;
        let zalo_res = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::Zalo),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let wa_res = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::WhatsApp),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let fb_res = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::Messenger),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let email_res = inbox_page_summary(
            base,
            &InboxQuery {
                channel: Some(Channel::Email),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_18_inbox_all_and_single_channel".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec!["rustsale_core::paging::inbox::page_inbox".to_string()],
            description:
                "Inbox filtering for All (channel=None) and each individual channel (zalo, whatsapp, messenger, email)."
                    .to_string(),
            input: json!({
                "itemCount": 5,
                "queries": ["all", "zalo", "whatsapp", "messenger", "email"],
            }),
            expected: json!({
                "all": all_res,
                "zalo": zalo_res,
                "whatsapp": wa_res,
                "messenger": fb_res,
                "email": email_res,
            }),
        });
    }

    // 19: Inbox Vietnamese Unicode search, unread_only + channel, whitespace, and no-match
    {
        let base = sample_inbox_items();
        let search_diacritic = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                search: Some("NGUYỄN".to_string()),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let search_preview = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                search: Some("ĐƠN HÀNG".to_string()),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let search_whitespace = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                search: Some("   ".to_string()),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let search_no_match = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                search: Some("không tồn tại 999".to_string()),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let unread_zalo = inbox_page_summary(
            base,
            &InboxQuery {
                channel: Some(Channel::Zalo),
                unread_only: true,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_19_inbox_vietnamese_search_and_unread".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec!["rustsale_core::paging::inbox::page_inbox".to_string()],
            description:
                "Vietnamese Unicode case-insensitive search in title and preview, blank search, no-match, and unread+channel combo."
                    .to_string(),
            input: json!({
                "searchTitle": "NGUYỄN",
                "searchPreview": "ĐƠN HÀNG",
                "searchWhitespace": "   ",
                "searchNoMatch": "không tồn tại 999",
                "unreadZalo": { "channel": "zalo", "unreadOnly": true },
            }),
            expected: json!({
                "searchTitle": search_diacritic,
                "searchPreview": search_preview,
                "searchWhitespace": search_whitespace,
                "searchNoMatch": search_no_match,
                "unreadZalo": unread_zalo,
            }),
        });
    }

    // 20: Inbox empty list, sort by Unread, sort by Title asc & reverse, kind filter
    {
        let base = sample_inbox_items();
        let empty_inbox = inbox_page_summary(Vec::new(), &InboxQuery::default(), None, 50)?;
        let sort_unread = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                sort: InboxSort::Unread,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let sort_title_asc = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                sort: InboxSort::Title,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let sort_title_desc = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                sort: InboxSort::Title,
                reverse: true,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let kind_group = inbox_page_summary(
            base,
            &InboxQuery {
                kind: Some(InboxItemKind::Group),
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_20_inbox_empty_sorts_and_kind".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec!["rustsale_core::paging::inbox::page_inbox".to_string()],
            description:
                "Empty inbox input, Unread/Title sorting with reverse flag, and InboxItemKind filtering."
                    .to_string(),
            input: json!({
                "emptyInbox": [],
                "sorts": ["unread", "title:asc", "title:desc"],
                "kindFilter": "group",
            }),
            expected: json!({
                "emptyInbox": empty_inbox,
                "sortUnread": sort_unread,
                "sortTitleAsc": sort_title_asc,
                "sortTitleDesc": sort_title_desc,
                "kindGroup": kind_group,
            }),
        });
    }

    // 21: Timeline tie-break when two messages share the exact same occurred_at across channels
    {
        let (temp_db, conn) = TempCoreDb::new()?;
        seed_multichannel_contact_db(&conn)?;
        // Add two messages at the exact same occurred_at (2026-09-01T15:30:00.000Z) on Zalo & WhatsApp
        conn.execute_batch(TIE_SEED_SQL)?;
        let repo = ConversationRepository::new(temp_db.path().to_string());
        let channels = [Channel::Zalo, Channel::WhatsApp];

        let all_page = repo.get_contact_timeline(101, &channels, None, 20)?;
        let latest_one = repo.get_contact_timeline(101, &channels, None, 1)?;
        let cursor_between_tie = latest_one.next_cursor.as_ref().map(|c| TimelineCursor {
            occurred_at: c.occurred_at.clone(),
            message_id: c.message_id,
        });
        let after_tie_cursor =
            repo.get_contact_timeline(101, &channels, cursor_between_tie.as_ref(), 2)?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_21_timeline_same_occurred_at_tiebreak".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::repository::ConversationRepository::get_contact_timeline"
                    .to_string(),
            ],
            description:
                "Two cross-channel messages (id 411 Zalo, id 412 WhatsApp) sharing the exact same occurred_at tie-break deterministically by id, including cursor pagination between them."
                    .to_string(),
            input: json!({
                "leadId": 101,
                "channels": ["zalo", "whatsapp"],
                "tiedOccurredAt": "2026-09-01T15:30:00.000Z",
                "tiedMessageIds": [411, 412],
            }),
            expected: json!({
                "allMessageIds": all_page.items.iter().map(|i| i.id).collect::<Vec<_>>(),
                "latestOne": timeline_summary(&latest_one),
                "afterTieCursor": timeline_summary(&after_tie_cursor),
            }),
        });
    }

    // 22: Inbox Zalo + unread_only scenario with mixed unread/read Zalo & WhatsApp threads
    {
        let base = sample_inbox_items();
        let zalo_all = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::Zalo),
                unread_only: false,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let zalo_unread = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::Zalo),
                unread_only: true,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let whatsapp_unread = inbox_page_summary(
            base.clone(),
            &InboxQuery {
                channel: Some(Channel::WhatsApp),
                unread_only: true,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        let all_unread = inbox_page_summary(
            base,
            &InboxQuery {
                channel: None,
                unread_only: true,
                ..InboxQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "channel_filter_22_inbox_zalo_unread_only".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec!["rustsale_core::paging::inbox::page_inbox".to_string()],
            description:
                "Focused Zalo + unread_only filter parity versus Zalo-all, WhatsApp-unread, and All-unread inbox views."
                    .to_string(),
            input: json!({
                "queries": [
                    { "channel": "zalo", "unreadOnly": false },
                    { "channel": "zalo", "unreadOnly": true },
                    { "channel": "whatsapp", "unreadOnly": true },
                    { "channel": null, "unreadOnly": true },
                ],
            }),
            expected: json!({
                "zaloAll": zalo_all,
                "zaloUnread": zalo_unread,
                "whatsappUnread": whatsapp_unread,
                "allUnread": all_unread,
            }),
        });
    }

    Ok(cases)
}
