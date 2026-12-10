//! Suite 2: Multi-channel message, phone, JID, attachment, reaction, and
//! timestamp normalization against `crates/rustsale-core`.

use crate::{is_rfc3339_utc_z, FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rustsale_core::commands::{is_valid_zalo_lead_target, is_vn_mobile, normalize_phone_digits};
use rustsale_core::conversation::facebook::client::{
    FacebookAttachmentNode, FacebookAttachmentsContainer, FacebookConversationThread,
    FacebookImageData, FacebookMessageNode, FacebookMessagesContainer, FacebookParticipantNode,
    FacebookParticipantsContainer, FacebookVideoData,
};
use rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer;
use rustsale_core::conversation::repository::NormalizedMessage;
use rustsale_core::conversation::types::{normalize_reaction_emoji, ConversationAttachment};
use rustsale_core::conversation::whatsapp::normalizer::{
    RawWhatsAppAttachment, RawWhatsAppMessage, RawWhatsAppQuote, WhatsAppNormalizer,
};
use rustsale_core::conversation::whatsapp::phone::{
    extract_lid_user, is_direct_jid, is_group_jid, is_lid_jid, jid_to_phone, normalize_e164,
    phone_to_direct_jid,
};
use rustsale_core::conversation::zalo::normalizer::normalize_message as normalize_zalo_message;
use serde_json::{json, Value};
use zca_rs::models::{GroupMessage, Message, TGroupMessage, TMention, TMessage, UserMessage};

const SUITE: &str = "message_normalization";

fn build_zalo_tmessage(
    msg_type: &str,
    uid_from: &str,
    id_to: &str,
    d_name: &str,
    msg_id: &str,
    ts_millis: &str,
    content: Value,
) -> Result<TMessage, FixtureError> {
    let raw = json!({
        "actionId": "act-1",
        "msgId": msg_id,
        "cliMsgId": format!("cli-{msg_id}"),
        "msgType": msg_type,
        "uidFrom": uid_from,
        "idTo": id_to,
        "dName": d_name,
        "ts": ts_millis,
        "status": 1,
        "content": content,
        "notify": "",
        "ttl": 0,
        "userId": "",
        "uin": "",
        "propertyExt": null,
        "paramsExt": {"countUnread": 1, "containType": 0, "platformType": 1},
        "cmd": 501,
        "st": 0,
        "at": 0,
        "realMsgId": format!("real-{msg_id}"),
        "quote": null
    });
    Ok(serde_json::from_value(raw)?)
}

fn normalized_message_snapshot(msg: &NormalizedMessage) -> Value {
    let participant = msg.participant.as_ref().map(|p| {
        json!({
            "identityNamespace": p.identity_namespace,
            "externalId": p.external_id,
            "displayName": p.display_name,
            "avatarUrl": p.avatar_url,
            "leadId": p.lead_id,
        })
    });
    let attachments: Vec<Value> = msg
        .attachments
        .iter()
        .map(|att| {
            json!({
                "providerAttachmentId": att.provider_attachment_id,
                "mediaType": att.media_type,
                "mimeType": att.mime_type,
                "fileName": att.file_name,
                "sizeBytes": att.size_bytes,
                "remoteUrl": att.remote_url,
                "thumbnailUrl": att.thumbnail_url,
            })
        })
        .collect();
    let reply = msg.reply.as_ref().map(|r| {
        json!({
            "providerMessageId": r.provider_message_id,
            "providerClientMessageId": r.provider_client_message_id,
            "senderExternalId": r.sender_external_id,
            "occurredAt": r.occurred_at,
            "textContent": r.text_content,
            "contentType": r.content_type,
        })
    });
    let mentions: Vec<Value> = msg
        .mentions
        .iter()
        .map(|m| {
            json!({
                "identityId": m.identity_id,
                "externalId": m.external_id,
                "displayText": m.display_text,
                "startUtf16": m.start_utf16,
                "lengthUtf16": m.length_utf16,
            })
        })
        .collect();

    json!({
        "channel": msg.channel.as_str(),
        "providerAccountKey": msg.provider_account_key,
        "accountDisplayName": msg.account_display_name,
        "participant": participant,
        "senderIsParticipant": msg.sender_is_participant,
        "externalThreadId": msg.external_thread_id,
        "conversationKind": msg.conversation_kind.as_str(),
        "conversationTitle": msg.conversation_title,
        "direction": msg.direction.as_str(),
        "providerMessageId": msg.provider_message_id,
        "providerClientMessageId": msg.provider_client_message_id,
        "contentType": msg.content_type,
        "textContent": msg.text_content,
        "content": msg.content,
        "attachments": attachments,
        "reply": reply,
        "mentions": mentions,
        "providerTimestamp": msg.provider_timestamp,
        "ingestedAtIsRfc3339Utc": is_rfc3339_utc_z(&msg.ingested_at),
        "status": msg.status.as_str(),
    })
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();

    // 01: VN phone digit normalization & VN mobile classification across many formats
    {
        let phones = [
            "",
            "   ",
            "0901234567",
            "+84 901 234 567",
            "84-912-345-678",
            "0084 (98) 765.43.21",
            "(035) 123-4567",
            "056.789.0123",
            "070 111 2222",
            "088-999-8888",
            "028 3822 1234",
            "0901234567 ext 123",
            "0901 234 567 (Zalo chị Hoa)",
            "+1 (415) 555-2671",
            "abc-not-a-phone",
        ];
        let results: Vec<Value> = phones
            .iter()
            .map(|raw| {
                json!({
                    "raw": raw,
                    "normalizedDigits": normalize_phone_digits(raw),
                    "isVnMobile": is_vn_mobile(raw),
                })
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_01_phone_digits_vn_formats".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::normalize_phone_digits".to_string(),
                "rustsale_core::commands::is_vn_mobile".to_string(),
            ],
            description: "Vietnamese & international phone formats normalized to local digits and checked against VN mobile prefixes."
                .to_string(),
            input: json!({ "phones": phones }),
            expected: json!({ "results": results }),
        });
    }

    // 02: WhatsApp E.164 phone normalization with and without default country code
    {
        let samples: &[(&str, Option<&str>)] = &[
            ("", Some("84")),
            ("   ", Some("84")),
            ("0901234567", Some("84")),
            ("0901234567", None),
            ("+84 901 234 567", Some("84")),
            ("+84 901 234 567", None),
            ("0084-912-345-678", Some("84")),
            ("084901234567", Some("84")),
            ("084901234567", None),
            ("901234567", Some("84")),
            ("84901234567", Some("+84")),
            ("+1 (415) 555-2671", Some("84")),
            ("123", Some("84")),
            ("090123456789012345", Some("84")),
            ("0901abc567", Some("84")),
        ];
        let results: Vec<Value> = samples
            .iter()
            .map(|(raw, cc)| {
                json!({
                    "raw": raw,
                    "defaultCountry": cc,
                    "e164": normalize_e164(raw, *cc),
                })
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_02_phone_e164_vn_and_intl".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::phone::normalize_e164".to_string(),
            ],
            description: "E.164 normalization across VN domestic, +84, 0084, 084, US international, too-short, too-long, and invalid character inputs."
                .to_string(),
            input: json!({
                "cases": samples.iter().map(|(raw, cc)| json!({"raw": raw, "defaultCountry": cc})).collect::<Vec<_>>()
            }),
            expected: json!({ "results": results }),
        });
    }

    // 03: WhatsApp JID and LID parsing helpers
    {
        let jids = [
            "",
            "84901234567@s.whatsapp.net",
            "84901234567:12@s.whatsapp.net",
            "84901234567@c.us",
            "120363042312345678@g.us",
            "120363042312345678@lid",
            "98765432101234:5@lid",
            "120363042312345678",
            "invalid-jid",
        ];
        let results: Vec<Value> = jids
            .iter()
            .map(|jid| {
                json!({
                    "jid": jid,
                    "isDirect": is_direct_jid(jid),
                    "isGroup": is_group_jid(jid),
                    "isLid": is_lid_jid(jid),
                    "jidToPhone": jid_to_phone(jid),
                    "lidUser": extract_lid_user(jid),
                })
            })
            .collect();
        let formatted_direct = phone_to_direct_jid("+84 901-234-567");
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_03_whatsapp_jid_and_lid_parsing".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::phone::is_direct_jid".to_string(),
                "rustsale_core::conversation::whatsapp::phone::is_group_jid".to_string(),
                "rustsale_core::conversation::whatsapp::phone::is_lid_jid".to_string(),
                "rustsale_core::conversation::whatsapp::phone::jid_to_phone".to_string(),
                "rustsale_core::conversation::whatsapp::phone::extract_lid_user".to_string(),
                "rustsale_core::conversation::whatsapp::phone::phone_to_direct_jid".to_string(),
            ],
            description: "Direct, multi-device, legacy @c.us, group @g.us, LID @lid, and empty JID classification and phone extraction."
                .to_string(),
            input: json!({
                "jids": jids,
                "phoneToDirectJidInput": "+84 901-234-567",
            }),
            expected: json!({
                "results": results,
                "phoneToDirectJid": formatted_direct,
            }),
        });
    }

    // 04: Zalo lead outreach target validation
    {
        let pairs: &[(Option<&str>, Option<&str>)] = &[
            (Some("0901234567"), None),
            (Some("+84 35 123 4567"), Some("0")),
            (Some("028 3822 1234"), None),
            (Some("028 3822 1234"), Some("zuid-998877")),
            (None, Some("zuid-998877")),
            (None, Some("0")),
            (None, Some("-1")),
            (None, Some("null")),
            (None, Some("undefined")),
            (None, Some("")),
            (None, None),
        ];
        let results: Vec<Value> = pairs
            .iter()
            .map(|(phone, uid)| {
                json!({
                    "phone": phone,
                    "zaloUid": uid,
                    "isValid": is_valid_zalo_lead_target(*phone, *uid),
                })
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_04_zalo_valid_lead_target".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::is_valid_zalo_lead_target".to_string(),
            ],
            description: "Validates reachability on Zalo using sanitized UID or VN mobile fallback."
                .to_string(),
            input: json!({
                "pairs": pairs.iter().map(|(p, u)| json!({"phone": p, "zaloUid": u})).collect::<Vec<_>>()
            }),
            expected: json!({ "results": results }),
        });
    }

    // 05: Zalo inbound direct text message with Vietnamese Unicode
    {
        let raw = build_zalo_tmessage(
            "webchat",
            "zuid-khach-01",
            "0",
            "Nguyễn Văn Đạt",
            "z-in-01",
            "1788256800000",
            json!("Chào anh, em gửi báo giá 15.000.000đ cho gói doanh nghiệp nhé!"),
        )?;
        let msg = Message::User(UserMessage::new("self-uid-01", raw));
        let normalized = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_05_zalo_inbound_direct_vietnamese".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Inbound Zalo direct message with Vietnamese diacritics and millisecond provider timestamp."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "accountDisplayName": "Sale 01",
                "selfUid": "self-uid-01",
                "uidFrom": "zuid-khach-01",
                "idTo": "0",
                "dName": "Nguyễn Văn Đạt",
                "msgType": "webchat",
                "ts": "1788256800000",
                "content": "Chào anh, em gửi báo giá 15.000.000đ cho gói doanh nghiệp nhé!",
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 06: Zalo outbound direct message (self echo must not set peer display_name)
    {
        let raw = build_zalo_tmessage(
            "webchat",
            "0",
            "zuid-khach-01",
            "Sale 01",
            "z-out-01",
            "1788256860000",
            json!("Dạ cảm ơn anh Đạt, em đã nhận thông tin ạ."),
        )?;
        let msg = Message::User(UserMessage::new("self-uid-01", raw));
        let normalized = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_06_zalo_outbound_direct".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Outbound Zalo direct message sets direction=outbound, status=sent, senderIsParticipant=false, and omits own account display name from peer identity."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "accountDisplayName": "Sale 01",
                "selfUid": "self-uid-01",
                "uidFrom": "0",
                "idTo": "zuid-khach-01",
                "dName": "Sale 01",
                "msgType": "webchat",
                "ts": "1788256860000",
                "content": "Dạ cảm ơn anh Đạt, em đã nhận thông tin ạ.",
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 07: Zalo RTF formatted text (webchat action=rtf keeps title even when description is empty)
    {
        let rtf_content = json!({
            "action": "rtf",
            "title": "Báo giá đặc biệt tháng 9 — Giảm 10% đơn hàng đầu tiên",
            "description": ""
        });
        let raw = build_zalo_tmessage(
            "webchat",
            "zuid-khach-02",
            "0",
            "Lê Thu Thảo",
            "z-rtf-01",
            "1788256920000",
            rtf_content.clone(),
        )?;
        let msg = Message::User(UserMessage::new("self-uid-01", raw));
        let normalized = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_07_zalo_rtf_formatted_text".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Zalo webchat RTF object normalizes to content_type=text extracting title when description is blank."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "msgType": "webchat",
                "ts": "1788256920000",
                "content": rtf_content,
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 08: Zalo photo message with Vietnamese caption and thumbnail
    {
        let photo_content = json!({
            "title": "Ảnh sản phẩm thực tế",
            "description": "Chụp tại kho Quận 7",
            "href": "https://cdn.example.test/zalo/photo-1.jpg",
            "thumbUrl": "https://cdn.example.test/zalo/photo-1-thumb.jpg"
        });
        let raw = build_zalo_tmessage(
            "chat.photo",
            "zuid-khach-02",
            "0",
            "Lê Thu Thảo",
            "z-photo-01",
            "1788256980000",
            photo_content.clone(),
        )?;
        let msg = Message::User(UserMessage::new("self-uid-01", raw));
        let normalized = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_08_zalo_photo_attachment".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Zalo chat.photo normalizes into content_type=image with JPEG MIME attachment and extracted description text."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "msgType": "chat.photo",
                "ts": "1788256980000",
                "content": photo_content,
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 09: Zalo group message with Vietnamese text and mention
    {
        let group_text = "Nhờ @Lan Anh xác nhận giúp đơn hàng nhé!";
        let base = build_zalo_tmessage(
            "webchat",
            "zuid-member-07",
            "group-khach-vip",
            "Phạm Quốc Khánh",
            "z-grp-01",
            "1788257040000",
            json!(group_text),
        )?;
        let raw_group = TGroupMessage {
            base,
            mentions: Some(vec![TMention {
                uid: "zuid-lan-anh".to_string(),
                pos: 4,
                len: 8,
                r#type: 0,
            }]),
        };
        let msg = Message::Group(GroupMessage::new("self-uid-01", raw_group));
        let normalized = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_09_zalo_group_message_with_mention".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Inbound Zalo group message sets conversation_kind=group, sender participant, and extracts UTF-16 mention offsets."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "groupId": "group-khach-vip",
                "uidFrom": "zuid-member-07",
                "dName": "Phạm Quốc Khánh",
                "text": group_text,
                "mentions": [{ "uid": "zuid-lan-anh", "pos": 4, "len": 8, "type": 0 }],
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 10: Zalo unsupported message type with empty JSON object
    {
        let raw = build_zalo_tmessage(
            "chat.unknown_custom_card",
            "zuid-khach-03",
            "0",
            "",
            "z-unk-01",
            "1788257100000",
            json!({}),
        )?;
        let msg = Message::User(UserMessage::new("self-uid-01", raw));
        let normalized = normalize_zalo_message("zalo-imei-01", None, msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_10_zalo_unsupported_empty_content".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
            ],
            description: "Unrecognized Zalo msgType with empty payload and empty dName degrades cleanly to content_type=unsupported and text_content=None."
                .to_string(),
            input: json!({
                "providerAccountKey": "zalo-imei-01",
                "msgType": "chat.unknown_custom_card",
                "dName": "",
                "content": {},
            }),
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 11: WhatsApp inbound direct Vietnamese text with +07:00 timezone offset
    {
        let raw = RawWhatsAppMessage {
            id: "wa-in-01".to_string(),
            chat_jid: "84901234567@s.whatsapp.net".to_string(),
            sender_jid: Some("84901234567:4@s.whatsapp.net".to_string()),
            sender_name: Some("Võ Thị Kim Ngân".to_string()),
            text: Some("Xin chào, bên mình có giao hàng tại Đà Nẵng không ạ?".to_string()),
            timestamp: Some("2026-09-01T17:30:00+07:00".to_string()),
            is_from_me: false,
            attachments: Vec::new(),
            quote: None,
            raw_json: None,
            mentions: Vec::new(),
        };
        let normalized =
            WhatsAppNormalizer::normalize_message("wa-session-01", Some("WA Sales"), &raw)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_11_whatsapp_inbound_direct_vietnamese".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_message"
                    .to_string(),
            ],
            description: "Inbound WhatsApp direct Vietnamese message converts +07:00 timestamp to UTC millis and extracts E.164 participant externalId."
                .to_string(),
            input: serde_json::to_value(&raw)?,
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 12: WhatsApp outbound image attachment with Unix ms timestamp
    {
        let raw = RawWhatsAppMessage {
            id: "wa-out-02".to_string(),
            chat_jid: "0912345678".to_string(),
            sender_jid: None,
            sender_name: None,
            text: Some("Gửi chị bảng màu mới nhất ạ".to_string()),
            timestamp: Some("1788257400000".to_string()),
            is_from_me: true,
            attachments: vec![RawWhatsAppAttachment {
                media_type: "photo".to_string(),
                mime_type: None,
                file_name: Some("bang-mau.jpg".to_string()),
                size_bytes: Some(48_120),
                url: Some("https://cdn.example.test/wa/bang-mau.jpg".to_string()),
                thumbnail_url: None,
                direct_path: Some("/v/t62.7118-24/bang-mau".to_string()),
                media_key: None,
                file_sha256: None,
                file_enc_sha256: None,
                width: Some(1280),
                height: Some(720),
            }],
            quote: None,
            raw_json: None,
            mentions: Vec::new(),
        };
        let normalized =
            WhatsAppNormalizer::normalize_message("wa-session-01", Some("WA Sales"), &raw)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_12_whatsapp_outbound_image_attachment".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_message"
                    .to_string(),
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::detect_content_type"
                    .to_string(),
            ],
            description: "Outbound WhatsApp photo normalizes domestic VN phone into direct JID, maps media_type=photo to content_type=image and MIME image/jpeg."
                .to_string(),
            input: serde_json::to_value(&raw)?,
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 13: WhatsApp group PTT voice message with quote reply and Unix seconds timestamp
    {
        let raw = RawWhatsAppMessage {
            id: "wa-grp-03".to_string(),
            chat_jid: "120363042312345678@g.us".to_string(),
            sender_jid: Some("84987654321@s.whatsapp.net".to_string()),
            sender_name: Some("Hoàng Minh Đức".to_string()),
            text: None,
            timestamp: Some("1788257500".to_string()),
            is_from_me: false,
            attachments: vec![RawWhatsAppAttachment {
                media_type: "ptt".to_string(),
                mime_type: None,
                file_name: Some("voice.ogg".to_string()),
                size_bytes: Some(12_345),
                url: Some("https://cdn.example.test/wa/voice.ogg".to_string()),
                thumbnail_url: None,
                direct_path: None,
                media_key: None,
                file_sha256: None,
                file_enc_sha256: None,
                width: None,
                height: None,
            }],
            quote: Some(RawWhatsAppQuote {
                stanza_id: "wa-prev-99".to_string(),
                participant_jid: "84901234567@s.whatsapp.net".to_string(),
                text: Some("Hẹn gặp lúc 14h chiều nay nhé".to_string()),
                media_type: None,
                timestamp: Some("1788257000".to_string()),
            }),
            raw_json: None,
            mentions: Vec::new(),
        };
        let normalized =
            WhatsAppNormalizer::normalize_message("wa-session-01", Some("WA Sales"), &raw)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_13_whatsapp_group_audio_with_quote".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_message"
                    .to_string(),
            ],
            description: "WhatsApp group PTT audio normalizes to conversation_kind=group, content_type=audio, audio/ogg MIME, and structured reply quote."
                .to_string(),
            input: serde_json::to_value(&raw)?,
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 14: WhatsApp empty text & generic document fallback
    {
        let raw = RawWhatsAppMessage {
            id: String::new(),
            chat_jid: "84901234567@c.us".to_string(),
            sender_jid: None,
            sender_name: None,
            text: None,
            timestamp: Some("2026-09-01T12:00:00Z".to_string()),
            is_from_me: false,
            attachments: vec![RawWhatsAppAttachment {
                media_type: "document".to_string(),
                mime_type: None,
                file_name: Some("hop-dong.docx".to_string()),
                size_bytes: Some(9_000),
                url: None,
                thumbnail_url: None,
                direct_path: None,
                media_key: None,
                file_sha256: None,
                file_enc_sha256: None,
                width: None,
                height: None,
            }],
            quote: None,
            raw_json: None,
            mentions: Vec::new(),
        };
        let normalized = WhatsAppNormalizer::normalize_message("wa-session-01", None, &raw)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_14_whatsapp_empty_and_document_fallback".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_message"
                    .to_string(),
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::detect_content_type"
                    .to_string(),
            ],
            description: "Empty message ID, legacy @c.us JID, missing text, and document attachment fall back to content_type=file and application/octet-stream."
                .to_string(),
            input: serde_json::to_value(&raw)?,
            expected: normalized_message_snapshot(&normalized),
        });
    }

    // 15: WhatsApp timestamp normalization across RFC3339, unix sec, unix ms, and fallbacks
    {
        let deterministic_inputs = [
            "2026-09-01T17:30:00+07:00",
            "2026-09-01T10:30:00Z",
            "1788257400",
            "1788257400500",
        ];
        let deterministic: Vec<Value> = deterministic_inputs
            .iter()
            .map(|raw| {
                json!({
                    "input": raw,
                    "normalized": WhatsAppNormalizer::normalize_iso_timestamp(Some(raw)),
                })
            })
            .collect();
        let fallback_inputs: &[Option<&str>] = &[None, Some(""), Some("   "), Some("not-a-date")];
        let fallbacks: Vec<Value> = fallback_inputs
            .iter()
            .map(|raw| {
                let ts = WhatsAppNormalizer::normalize_iso_timestamp(*raw);
                json!({
                    "input": raw,
                    "normalizedIsRfc3339Utc": is_rfc3339_utc_z(&ts),
                })
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_15_whatsapp_timestamp_formats".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_iso_timestamp"
                    .to_string(),
            ],
            description: "WhatsApp timestamp normalization for RFC3339 offsets, Unix seconds, Unix milliseconds, and invalid/empty fallback."
                .to_string(),
            input: json!({
                "deterministic": deterministic_inputs,
                "fallbacks": fallback_inputs,
            }),
            expected: json!({
                "deterministic": deterministic,
                "fallbacks": fallbacks,
            }),
        });
    }

    // 16: WhatsApp phone-to-CRM lead resolution (unique, multi-format, missing, and ambiguous duplicate)
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        conn.execute_batch(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
                (1, 'Nguyễn Thị Lan', 'Công ty A', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '0901 234 567', 'VND'),
                (2, 'Trần Văn Nam', 'Công ty B', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '+1 (415) 555-2671', 'USD'),
                (3, 'Khách Trùng Số 1', 'Công ty C', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '0988777666', 'VND'),
                (4, 'Khách Trùng Số 2', 'Công ty D', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '+84 988 777 666', 'VND');",
        )?;
        let queries = [
            "0901234567",
            "+84 901 234 567",
            "0084901234567",
            "84901234567@s.whatsapp.net",
            "+14155552671",
            "0988777666",
            "+84 988 777 666",
            "0999000111",
            "",
            "invalid-phone",
        ];
        let mut results = Vec::new();
        for q in queries {
            let resolved = WhatsAppNormalizer::resolve_lead_by_phone(&conn, q)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
            results.push(json!({ "query": q, "resolvedLeadId": resolved }));
        }
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_16_whatsapp_resolve_lead_by_phone".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::resolve_lead_by_phone"
                    .to_string(),
            ],
            description: "Resolves unique lead across phone formats, returns None when missing/invalid, and refuses to guess on duplicate phones (leads 3 & 4)."
                .to_string(),
            input: json!({ "queries": queries }),
            expected: json!({ "results": results }),
        });
    }

    // 17: Facebook Messenger timestamp and attachment type detection
    {
        let meta_timestamps = [
            "2026-08-24T02:00:00+0000",
            "2026-09-01T17:30:00+07:00",
            "2026-09-01T10:30:00Z",
        ];
        let ts_results: Vec<Value> = meta_timestamps
            .iter()
            .map(|raw| {
                json!({
                    "input": raw,
                    "normalized": FacebookMessengerNormalizer::normalize_iso_timestamp(raw),
                })
            })
            .collect();
        let empty_ts = FacebookMessengerNormalizer::normalize_iso_timestamp("");

        let attachments = [
            FacebookAttachmentNode {
                id: Some("a1".to_string()),
                mime_type: None,
                name: Some("pic.jpg".to_string()),
                size: Some(1024),
                file_url: None,
                image_data: Some(FacebookImageData {
                    url: Some("https://cdn.example.test/pic.jpg".to_string()),
                    preview_url: None,
                    max_width: Some(800),
                    max_height: Some(600),
                }),
                video_data: None,
            },
            FacebookAttachmentNode {
                id: Some("a2".to_string()),
                mime_type: None,
                name: Some("clip.mp4".to_string()),
                size: Some(4096),
                file_url: None,
                image_data: None,
                video_data: Some(FacebookVideoData {
                    url: Some("https://cdn.example.test/clip.mp4".to_string()),
                    preview_url: None,
                    length: Some(12.5),
                }),
            },
            FacebookAttachmentNode {
                id: Some("a3".to_string()),
                mime_type: Some("audio/mpeg".to_string()),
                name: Some("voice.mp3".to_string()),
                size: Some(2048),
                file_url: Some("https://cdn.example.test/voice.mp3".to_string()),
                image_data: None,
                video_data: None,
            },
            FacebookAttachmentNode {
                id: Some("a4".to_string()),
                mime_type: Some("application/pdf".to_string()),
                name: Some("bao-gia.pdf".to_string()),
                size: Some(8192),
                file_url: Some("https://cdn.example.test/bao-gia.pdf".to_string()),
                image_data: None,
                video_data: None,
            },
        ];
        let att_results: Vec<Value> = attachments
            .iter()
            .map(|att| {
                json!({
                    "id": att.id,
                    "mimeType": att.mime_type,
                    "detectedType": FacebookMessengerNormalizer::detect_attachment_type(att),
                })
            })
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_17_facebook_timestamp_and_attachments".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer::normalize_iso_timestamp"
                    .to_string(),
                "rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer::detect_attachment_type"
                    .to_string(),
            ],
            description: "Meta +0000 and RFC3339 timestamps normalize to UTC millis; attachment nodes map to image/video/audio/file."
                .to_string(),
            input: json!({
                "timestamps": meta_timestamps,
                "attachments": attachments,
            }),
            expected: json!({
                "timestamps": ts_results,
                "emptyTimestampIsRfc3339Utc": is_rfc3339_utc_z(&empty_ts),
                "attachments": att_results,
            }),
        });
    }

    // 18: Facebook customer participant resolution (participants list & message fallback)
    {
        let page_id = "page_vn_01";
        let participants_valid = vec![
            FacebookParticipantNode {
                id: page_id.to_string(),
                name: Some("Shop Ánh Dương".to_string()),
                email: None,
            },
            FacebookParticipantNode {
                id: "   ".to_string(),
                name: Some("Blank".to_string()),
                email: None,
            },
            FacebookParticipantNode {
                id: "psid_789".to_string(),
                name: Some("Đặng Thị Mai Phương".to_string()),
                email: None,
            },
        ];
        let participants_page_only = vec![FacebookParticipantNode {
            id: page_id.to_string(),
            name: Some("Shop Ánh Dương".to_string()),
            email: None,
        }];
        let messages_fallback = vec![FacebookMessageNode {
            id: "m_fb_1".to_string(),
            created_time: "2026-09-01T10:00:00+0000".to_string(),
            from: Some(FacebookParticipantNode {
                id: page_id.to_string(),
                name: Some("Shop Ánh Dương".to_string()),
                email: None,
            }),
            to: Some(FacebookParticipantsContainer {
                data: vec![FacebookParticipantNode {
                    id: " psid_fallback_22 ".to_string(),
                    name: Some("Nguyễn Hữu Nghĩa".to_string()),
                    email: None,
                }],
            }),
            message: Some("Chào anh Nghĩa ạ".to_string()),
            attachments: None,
        }];

        let found_from_participants =
            FacebookMessengerNormalizer::find_customer_participant(&participants_valid, page_id)
                .cloned();
        let found_page_only = FacebookMessengerNormalizer::find_customer_participant(
            &participants_page_only,
            page_id,
        )
        .cloned();
        let found_from_messages =
            FacebookMessengerNormalizer::find_customer_from_messages(&messages_fallback, page_id);
        let found_empty_messages =
            FacebookMessengerNormalizer::find_customer_from_messages(&[], page_id);

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_18_facebook_customer_resolution".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer::find_customer_participant"
                    .to_string(),
                "rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer::find_customer_from_messages"
                    .to_string(),
            ],
            description: "Skips page_id and blank participant IDs, and falls back to message recipients when participants array is missing."
                .to_string(),
            input: json!({
                "pageId": page_id,
                "participantsValid": participants_valid,
                "participantsPageOnly": participants_page_only,
                "messagesFallback": messages_fallback,
            }),
            expected: json!({
                "foundFromParticipants": found_from_participants,
                "foundPageOnly": found_page_only,
                "foundFromMessages": found_from_messages,
                "foundEmptyMessages": found_empty_messages,
            }),
        });
    }

    // 19: Facebook batch ingestion on isolated temp DB with Vietnamese Unicode thread
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;
        conn.execute(
            "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
             VALUES (1, 'messenger', 'page_vn_01', 'Fanpage Ánh Dương', 'connected', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z')",
            [],
        )?;
        let threads = vec![FacebookConversationThread {
            id: "t_vn_100".to_string(),
            updated_time: "2026-09-01T02:00:00+0000".to_string(),
            participants: Some(FacebookParticipantsContainer {
                data: vec![
                    FacebookParticipantNode {
                        id: "page_vn_01".to_string(),
                        name: Some("Fanpage Ánh Dương".to_string()),
                        email: None,
                    },
                    FacebookParticipantNode {
                        id: "psid_vn_456".to_string(),
                        name: Some("Trần Thị Bích Ngọc".to_string()),
                        email: None,
                    },
                ],
            }),
            messages: Some(FacebookMessagesContainer {
                data: vec![
                    FacebookMessageNode {
                        id: "m_vn_1".to_string(),
                        created_time: "2026-09-01T01:50:00+0000".to_string(),
                        from: Some(FacebookParticipantNode {
                            id: "psid_vn_456".to_string(),
                            name: Some("Trần Thị Bích Ngọc".to_string()),
                            email: None,
                        }),
                        to: None,
                        message: Some("Chào shop, mình muốn đặt 5 bộ sản phẩm ạ!".to_string()),
                        attachments: None,
                    },
                    FacebookMessageNode {
                        id: "m_vn_2".to_string(),
                        created_time: "2026-09-01T01:55:00+0000".to_string(),
                        from: Some(FacebookParticipantNode {
                            id: "page_vn_01".to_string(),
                            name: Some("Fanpage Ánh Dương".to_string()),
                            email: None,
                        }),
                        to: None,
                        message: Some("Dạ shop gửi chị bảng báo giá kèm ảnh nhé!".to_string()),
                        attachments: Some(FacebookAttachmentsContainer {
                            data: vec![FacebookAttachmentNode {
                                id: Some("att_vn_99".to_string()),
                                mime_type: Some("image/png".to_string()),
                                name: Some("bang-gia.png".to_string()),
                                size: Some(2048),
                                file_url: Some("https://cdn.example.test/bang-gia.png".to_string()),
                                image_data: Some(FacebookImageData {
                                    url: Some("https://cdn.example.test/bang-gia.png".to_string()),
                                    preview_url: Some(
                                        "https://cdn.example.test/bang-gia-thumb.png".to_string(),
                                    ),
                                    max_width: Some(800),
                                    max_height: Some(600),
                                }),
                                video_data: None,
                            }],
                        }),
                    },
                ],
                paging: None,
            }),
        }];
        let summary = FacebookMessengerNormalizer::ingest_conversations_batch(
            &mut conn,
            1,
            "page_vn_01",
            &threads,
        )
        .map_err(|e| FixtureError::Core(e.to_string()))?;

        let events: Vec<Value> = summary
            .delta_events
            .iter()
            .map(|ev| {
                json!({
                    "sequence": ev.sequence,
                    "channel": ev.message.channel.as_str(),
                    "direction": ev.message.direction.as_str(),
                    "contentType": ev.message.content_type,
                    "textContent": ev.message.text_content,
                    "occurredAt": ev.message.occurred_at,
                    "attachmentCount": ev.message.attachments.len(),
                    "attachmentFileNames": ev.message.attachments.iter().map(|a| a.file_name.clone()).collect::<Vec<_>>(),
                    "attachmentMimeTypes": ev.message.attachments.iter().map(|a| a.mime_type.clone()).collect::<Vec<_>>(),
                })
            })
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_19_facebook_ingest_batch_vietnamese".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::facebook::normalizer::FacebookMessengerNormalizer::ingest_conversations_batch"
                    .to_string(),
            ],
            description: "End-to-end Facebook Messenger thread ingestion persists Vietnamese inbound/outbound messages, attachments, and ordered delta events."
                .to_string(),
            input: json!({
                "channelAccountId": 1,
                "pageId": "page_vn_01",
                "threads": threads,
            }),
            expected: json!({
                "conversationsSynced": summary.conversations_synced,
                "messagesInserted": summary.messages_inserted,
                "newMessagesCount": summary.new_messages_count,
                "deltaEvents": events,
            }),
        });
    }

    // 20: Shared attachment MIME resolution & reaction emoji normalization
    {
        let mime_inputs: &[(&str, Option<&str>)] = &[
            ("image", Some(" image/webp ")),
            ("image", Some("")),
            ("image", Some("   ")),
            ("image", None),
            ("VIDEO", None),
            ("audio", Some("")),
            ("file", None),
            ("unknown", None),
            ("", None),
        ];
        let mime_results: Vec<Value> = mime_inputs
            .iter()
            .map(|(media_type, raw_mime)| {
                json!({
                    "mediaType": media_type,
                    "rawMime": raw_mime,
                    "resolvedMime": ConversationAttachment::resolve_mime_type(media_type, *raw_mime),
                })
            })
            .collect();

        let reaction_inputs = [
            "heart", "❤", "❤️", "like", "👍", "haha", "😆", "😂", "wow", "😮", "cry", "😭", "😢",
            "angry", "😡", " heart ", "🔥", "",
        ];
        let reaction_results: Vec<Value> = reaction_inputs
            .iter()
            .map(|raw| {
                json!({
                    "raw": raw,
                    "canonicalEmoji": normalize_reaction_emoji(raw),
                })
            })
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_20_shared_mime_and_reaction_normalization".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::types::ConversationAttachment::resolve_mime_type"
                    .to_string(),
                "rustsale_core::conversation::types::normalize_reaction_emoji".to_string(),
            ],
            description: "Shared MIME fallback normalization and cross-channel reaction emoji canonicalization."
                .to_string(),
            input: json!({
                "mimeInputs": mime_inputs.iter().map(|(m, r)| json!({"mediaType": m, "rawMime": r})).collect::<Vec<_>>(),
                "reactionInputs": reaction_inputs,
            }),
            expected: json!({
                "mimeResults": mime_results,
                "reactionResults": reaction_results,
            }),
        });
    }

    // 21: VN phone variants (+84 / 0xx / 84xx) resolving to the same customer + group JID lookup
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        conn.execute_batch(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
                (11, 'Nguyễn Văn Hùng', 'Công ty Hùng Thịnh', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '0912345678', 'VND'),
                (12, 'Trần Thị Mỹ Duyên', 'Mỹ Phẩm Duyên', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '+84 987 654 321', 'VND'),
                (13, 'Lê Minh Khôi', 'Khôi Nguyên Tech', 'new', 0.0, '2026-09-01T00:00:00Z', 'Sales', '', '84905111222', 'VND');",
        )?;
        let phone_queries = [
            "0912345678",
            "+84912345678",
            "+84 912 345 678",
            "84912345678",
            "0084912345678",
            "84912345678@s.whatsapp.net",
            "0987654321",
            "+84987654321",
            "84987654321",
            "0905111222",
            "+84905111222",
            "84905111222",
            "120363042345678901@g.us",
            "84912345678-1620000000@g.us",
            "123456789012345@lid",
        ];
        let mut results = Vec::new();
        for q in phone_queries {
            let resolved = WhatsAppNormalizer::resolve_lead_by_phone(&conn, q)
                .map_err(|e| FixtureError::Core(e.to_string()))?;
            results.push(json!({
                "query": q,
                "isGroupJid": is_group_jid(q),
                "digits": normalize_phone_digits(q),
                "e164": normalize_e164(q, Some("84")),
                "resolvedLeadId": resolved,
            }));
        }
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_21_phone_variants_same_lead_and_group_jid".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::resolve_lead_by_phone"
                    .to_string(),
                "rustsale_core::conversation::whatsapp::phone::normalize_phone_digits".to_string(),
                "rustsale_core::conversation::whatsapp::phone::normalize_e164".to_string(),
                "rustsale_core::conversation::whatsapp::phone::is_group_jid".to_string(),
            ],
            description:
                "Same customer phone queried across +84/0xx/84xx/0084/JID formats resolves identically, while group JIDs (@g.us) and LIDs return None."
                    .to_string(),
            input: json!({
                "seededLeads": [
                    { "id": 11, "phone": "0912345678" },
                    { "id": 12, "phone": "+84 987 654 321" },
                    { "id": 13, "phone": "84905111222" },
                ],
                "queries": phone_queries,
            }),
            expected: json!({
                "results": results,
            }),
        });
    }

    // 22: Attachment-only messages (empty text body) for Zalo and WhatsApp
    {
        let zalo_photo_content = json!({
            "title": "",
            "description": "",
            "href": "https://cdn.example.test/zalo-photo-only.jpg",
            "thumbUrl": "https://cdn.example.test/zalo-photo-only-thumb.jpg"
        });
        let zalo_raw = build_zalo_tmessage(
            "chat.photo",
            "zuid-khach-att",
            "0",
            "Nguyễn Minh Anh",
            "z-att-only-01",
            "1788260400000",
            zalo_photo_content.clone(),
        )?;
        let zalo_msg = Message::User(UserMessage::new("self-uid-01", zalo_raw));
        let zalo_norm = normalize_zalo_message("zalo-imei-01", Some("Sale 01"), zalo_msg)
            .map_err(|e| FixtureError::Core(e.to_string()))?;

        let wa_img_only = RawWhatsAppMessage {
            id: "wa-att-only-img".to_string(),
            chat_jid: "84901234567@s.whatsapp.net".to_string(),
            sender_jid: Some("84901234567@s.whatsapp.net".to_string()),
            sender_name: Some("Nguyễn Minh Anh WA".to_string()),
            text: None,
            timestamp: Some("2026-09-01T11:00:00Z".to_string()),
            is_from_me: false,
            attachments: vec![RawWhatsAppAttachment {
                media_type: "image".to_string(),
                mime_type: Some("image/png".to_string()),
                file_name: Some("bien-lai.png".to_string()),
                size_bytes: Some(51_200),
                url: Some("https://cdn.example.test/bien-lai.png".to_string()),
                thumbnail_url: None,
                direct_path: None,
                media_key: None,
                file_sha256: None,
                file_enc_sha256: None,
                width: Some(640),
                height: Some(480),
            }],
            quote: None,
            raw_json: None,
            mentions: Vec::new(),
        };
        let wa_img_norm =
            WhatsAppNormalizer::normalize_message("wa-acc-01", Some("WA Business"), &wa_img_only)
                .map_err(|e| FixtureError::Core(e.to_string()))?;

        let wa_doc_empty_str = RawWhatsAppMessage {
            id: "wa-att-only-doc".to_string(),
            chat_jid: "84901234567@s.whatsapp.net".to_string(),
            sender_jid: Some("84901234567@s.whatsapp.net".to_string()),
            sender_name: Some("Nguyễn Minh Anh WA".to_string()),
            text: Some(String::new()),
            timestamp: Some("2026-09-01T11:01:00Z".to_string()),
            is_from_me: false,
            attachments: vec![RawWhatsAppAttachment {
                media_type: "document".to_string(),
                mime_type: Some("application/pdf".to_string()),
                file_name: Some("bao-gia.pdf".to_string()),
                size_bytes: Some(128_000),
                url: Some("https://cdn.example.test/bao-gia.pdf".to_string()),
                thumbnail_url: None,
                direct_path: None,
                media_key: None,
                file_sha256: None,
                file_enc_sha256: None,
                width: None,
                height: None,
            }],
            quote: None,
            raw_json: None,
            mentions: Vec::new(),
        };
        let wa_doc_norm = WhatsAppNormalizer::normalize_message(
            "wa-acc-01",
            Some("WA Business"),
            &wa_doc_empty_str,
        )
        .map_err(|e| FixtureError::Core(e.to_string()))?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "message_norm_22_attachment_only_zalo_and_whatsapp".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::conversation::zalo::normalizer::normalize_message".to_string(),
                "rustsale_core::conversation::whatsapp::normalizer::WhatsAppNormalizer::normalize_message"
                    .to_string(),
            ],
            description:
                "Attachment-only messages with empty/null body across Zalo photo and WhatsApp image/document payloads."
                    .to_string(),
            input: json!({
                "zaloPhotoNoCaption": { "msgId": "z-att-only-01", "msgType": "chat.photo", "content": zalo_photo_content },
                "whatsappImageNoneText": serde_json::to_value(&wa_img_only)?,
                "whatsappDocumentEmptyText": serde_json::to_value(&wa_doc_empty_str)?,
            }),
            expected: json!({
                "zaloPhotoNoCaption": normalized_message_snapshot(&zalo_norm),
                "whatsappImageNoneText": normalized_message_snapshot(&wa_img_norm),
                "whatsappDocumentEmptyText": normalized_message_snapshot(&wa_doc_norm),
            }),
        });
    }

    Ok(cases)
}
