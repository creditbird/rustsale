//! Suite `timeline` (RS-V4 #172 batch B): full v3 `TimelinePage` goldens for the three message
//! timelines — `get_conversation_timeline`, `get_identity_timeline` and `get_contact_timeline`
//! of `crates/rustsale-core` — on a seed with real attachments, reactions, mentions, send batches
//! and reply targets.
//!
//! Every fixture is replayable: `input.seedSql` builds the database on top of the v3 schema and
//! `input.calls[i]` is the host request of the `crm` operation (`op` plus the JSON body) whose v3
//! answer is `expected.pages[i]`. Paging chains take each `before` from the v3 page before it.
//!
//! Determinism:
//! * every message is from August 2026, so the recall window of `actions.canRecall` is closed
//!   whatever the wall clock (the "fixed clock" of the goldens), and channels without a window
//!   are always recallable;
//! * v3 groups reactions in a `HashMap`, so the groups are sorted by `reactionIcon` here.

use crate::channel_filter::{CONTACT_SEED_SQL, TIE_SEED_SQL};
use crate::{FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_core::conversation::types::{Channel, TimelineCursor, TimelinePage};
use serde_json::{json, Value};

const SUITE: &str = "timeline";

const OP_CONVERSATION: &str = "conversations.timeline";
const OP_CONTACT: &str = "conversationActions.contactTimeline";
const OP_IDENTITY: &str = "conversationActions.identityTimeline";

/// The rich seed. Foreign keys are off so a reply can point at a message that does not exist.
pub(crate) const RICH_SEED_SQL: &str = r#"PRAGMA foreign_keys = OFF;

INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
  (701, 'Trần Thị Mai', 'Cửa hàng Hoa Mai', 'qualified', 0, '2026-08-01T00:00:00Z', 'Lan Anh', 'mai@hoamai.vn', '0912345678', 'VND'),
  (702, 'Lê Văn Bình', 'Bình An', 'new', 0, '2026-08-01T00:00:00Z', 'Lan Anh', 'binh@binhan.vn', '0987654321', 'VND');

INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, avatar_url, connection_status, created_at, updated_at, self_external_id) VALUES
  (11, 'zalo', 'zalo-acc-11', 'Zalo Shop Mai', 'https://cdn.example.test/acc/11.jpg', 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', 'zself-11'),
  (12, 'whatsapp', 'wa-acc-12', 'WhatsApp Shop', NULL, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', NULL),
  (13, 'email', 'mail-acc-13', 'shop@hoamai.vn', NULL, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', NULL),
  (14, 'messenger', 'fb-acc-14', 'Fanpage Hoa Mai', NULL, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', NULL);

INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, avatar_url, link_source, link_confidence, created_at, updated_at) VALUES
  (801, 701, 'zalo', 11, 'zalo_uid', 'zuid-801', '0912345678', 'Trần Thị Mai', 'https://cdn.example.test/id/801.jpg', 'manual', 1.0, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (802, 701, 'whatsapp', 12, 'phone', '84912345678', '84912345678', 'Mai WA', NULL, 'auto_phone', 1.0, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (803, 701, 'email', 13, 'email', 'mai@hoamai.vn', 'mai@hoamai.vn', 'Mai Trần', NULL, 'manual', 1.0, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (804, NULL, 'zalo', 11, 'zalo_uid', 'zuid-804', NULL, 'Phạm Quốc Huy', 'https://cdn.example.test/id/804.jpg', 'unlinked', NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (805, NULL, 'zalo', 11, 'zalo_uid', 'zuid-805', NULL, ' ZALO Shop Mai ', NULL, 'unlinked', NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (806, 702, 'zalo', 11, 'zalo_uid', 'zuid-806', NULL, 'Member', NULL, 'manual', 1.0, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (807, 701, 'messenger', 14, 'facebook_psid', 'psid-807', NULL, 'Mai FB', NULL, 'manual', 1.0, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');

INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES
  (901, 11, 'zuid-801', 'direct', 'Trần Thị Mai', 'active', '2026-08-10T10:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-10T10:00:00.000Z'),
  (902, 11, 'zgroup-1', 'group', 'Nhóm Khách VIP', 'active', '2026-08-11T08:15:00.000Z', '2026-08-01T00:00:00Z', '2026-08-11T08:15:00.000Z'),
  (903, 12, '84912345678@s.whatsapp.net', 'direct', 'Mai WA', 'active', '2026-08-12T07:05:00.000Z', '2026-08-01T00:00:00Z', '2026-08-12T07:05:00.000Z'),
  (904, 13, 'mail-thread-1', 'email_thread', 'Đơn hàng hoa cưới', 'active', '2026-08-13T06:30:00.000Z', '2026-08-01T00:00:00Z', '2026-08-13T06:30:00.000Z'),
  (905, 11, 'zuid-806', 'direct', 'Bình', 'active', '2026-08-14T05:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-14T05:00:00.000Z'),
  (906, 14, 'psid-807', 'direct', 'Mai FB', 'active', '2026-08-15T04:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-15T04:00:00.000Z');

INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES
  (901, 801, 'member', '2026-08-01T00:00:00Z'),
  (902, 801, 'member', '2026-08-01T00:00:00Z'),
  (902, 804, 'admin', '2026-08-01T00:00:00Z'),
  (902, 805, 'member', '2026-08-01T00:00:00Z'),
  (903, 802, 'member', '2026-08-01T00:00:00Z'),
  (904, 803, 'member', '2026-08-01T00:00:00Z'),
  (905, 806, 'member', '2026-08-01T00:00:00Z'),
  (906, 807, 'member', '2026-08-01T00:00:00Z');

INSERT INTO message_send_batches (id, conversation_id, channel_account_id, client_batch_id, reply_to_message_id, part_count, status, error_code, error_message, created_at, updated_at, completed_at) VALUES
  ('sb-1', 901, 11, 'cb-1', NULL, 2, 'partial', 'E_NET', 'Một phần chưa gửi được', '2026-08-10T09:05:00Z', '2026-08-10T09:06:00Z', '2026-08-10T09:06:00Z'),
  ('sb-2', 903, 12, 'cb-2', NULL, 1, 'sending', NULL, NULL, '2026-08-12T07:05:00Z', '2026-08-12T07:05:00Z', NULL);

INSERT INTO messages (id, conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp, ingested_at, removed_at, status, error_code, error_message, reply_to_message_id, send_batch_id, batch_index) VALUES
  (1001, 901, 801, 'inbound', 'z-1001', 'text', 'Chào shop, cho mình hỏi giá bó hoa hồng.', '{"text":"Chào shop, cho mình hỏi giá bó hoa hồng."}', '{"dName":"Mai Trần (Zalo)"}', '2026-08-10T09:00:00.000Z', '2026-08-10T09:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1002, 901, NULL, 'outbound', 'z-1002', 'image', 'Mẫu hoa hồng đỏ', '{"text":"Mẫu hoa hồng đỏ"}', NULL, '2026-08-10T09:05:00.000Z', '2026-08-10T09:05:01.000Z', NULL, 'sent', NULL, NULL, NULL, 'sb-1', 0),
  (1003, 901, NULL, 'outbound', NULL, 'text', 'Giá 450.000đ ạ', '{"text":"Giá 450.000đ ạ"}', NULL, '2026-08-10T09:06:00.000Z', '2026-08-10T09:06:01.000Z', NULL, 'failed', 'E_NET', 'Mất kết nối', 1001, 'sb-1', 1),
  (1004, 901, 801, 'inbound', 'z-1004', 'text', 'Ok shop', '{"text":"Ok shop"}', '{}', '2026-08-10T09:10:00.000Z', '2026-08-10T09:10:01.000Z', NULL, 'read', NULL, NULL, 999999, NULL, NULL),
  (1005, 901, 805, 'inbound', 'z-1005', 'text', 'Tin không có giờ provider', '{"text":"Tin không có giờ provider"}', NULL, NULL, '2026-08-10T09:15:00.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1006, 901, 801, 'inbound', 'z-1006', 'text', 'Tin trùng giờ A', '{"text":"Tin trùng giờ A"}', NULL, '2026-08-10T09:20:00.000Z', '2026-08-10T09:20:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1007, 901, 801, 'inbound', 'z-1007', 'text', 'Tin trùng giờ B', '{"text":"Tin trùng giờ B"}', NULL, '2026-08-10T09:20:00.000Z', '2026-08-10T09:20:02.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1008, 901, 801, 'inbound', 'z-1008', 'text', 'Nội dung JSON hỏng', 'not json{', NULL, '2026-08-10T09:25:00.000Z', '2026-08-10T09:25:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1009, 901, 801, 'inbound', 'z-1009', 'text', 'Trạng thái lạ', '{"text":"Trạng thái lạ"}', NULL, '2026-08-10T09:30:00.000Z', '2026-08-10T09:30:01.000Z', NULL, 'bogus', NULL, NULL, NULL, NULL, NULL),
  (1010, 901, 801, 'inbound', 'z-1010', 'text', NULL, '{}', NULL, '2026-08-10T09:35:00.000Z', '2026-08-10T09:35:01.000Z', '2026-08-10T09:40:00.000Z', 'removed', NULL, NULL, NULL, NULL, NULL),
  (1011, 901, 801, 'inbound', 'z-1011', 'sticker', NULL, '{"stickerId":"123","cateId":"10"}', NULL, '2026-08-10T09:40:00.000Z', '2026-08-10T09:40:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1012, 901, 801, 'inbound', 'z-1012', 'image', '[Sticker]', '{"cateId":"7"}', NULL, '2026-08-10T09:45:00.000Z', '2026-08-10T09:45:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1013, 901, 801, 'inbound', 'z-1013', 'text', 'Trả lời tin trước', '{"text":"Trả lời tin trước"}', '{"quote":{"globalMsgId":"z-1001","msg":"Chào shop","ownerId":"zuid-801"}}', '2026-08-10T09:50:00.000Z', '2026-08-10T09:50:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1014, 901, NULL, 'system', NULL, 'system', 'Khách đã chấp nhận lời mời', '{}', NULL, '2026-08-10T09:55:00.000Z', '2026-08-10T09:55:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1015, 901, NULL, 'outbound', 'z-1015', 'text', 'Chỉ số lô quá lớn', '{"text":"Chỉ số lô quá lớn"}', NULL, '2026-08-10T10:00:00.000Z', '2026-08-10T10:00:01.000Z', NULL, 'sent', NULL, NULL, NULL, NULL, 4294967296),
  (1101, 902, 804, 'inbound', 'zg-1101', 'text', '@Mai @all xem mẫu này', '{"text":"@Mai @all xem mẫu này"}', '{"dName":"Nhóm Khách VIP"}', '2026-08-11T08:00:00.000Z', '2026-08-11T08:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1102, 902, NULL, 'inbound', 'zg-1102', 'text', 'all @Bình xem giúp', '{"text":"all @Bình xem giúp"}', '{"sender_name":"120363012345@g.us"}', '2026-08-11T08:05:00.000Z', '2026-08-11T08:05:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1103, 902, NULL, 'outbound', 'zg-1103', 'text', 'Shop đã nhận', '{"text":"Shop đã nhận"}', NULL, '2026-08-11T08:10:00.000Z', '2026-08-11T08:10:01.000Z', NULL, 'delivered', NULL, NULL, 1101, NULL, NULL),
  (1104, 902, 806, 'inbound', 'zg-1104', 'text', 'Cảm ơn shop', '{"text":"Cảm ơn shop"}', NULL, '2026-08-11T08:15:00.000Z', '2026-08-11T08:15:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1201, 903, 802, 'inbound', 'wa-1201', 'text', 'Hello shop', '{"text":"Hello shop"}', '{"push_name":"Mai 🌸"}', '2026-08-12T07:00:00.000Z', '2026-08-12T07:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1202, 903, NULL, 'outbound', NULL, 'text', 'Shop chào chị', '{"text":"Shop chào chị"}', NULL, '2026-08-12T07:05:00.000Z', '2026-08-12T07:05:01.000Z', NULL, 'sending', NULL, NULL, NULL, 'sb-2', 0),
  (1301, 904, 803, 'inbound', 'em-1301', 'file', 'Gửi shop file đơn hàng', '{"text":"Gửi shop file đơn hàng"}', NULL, '2026-08-13T06:00:00.000Z', '2026-08-13T06:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1302, 904, NULL, 'outbound', 'em-1302', 'text', 'Shop đã nhận file', '{"text":"Shop đã nhận file"}', NULL, '2026-08-13T06:30:00.000Z', '2026-08-13T06:30:01.000Z', NULL, 'sent', NULL, NULL, 1301, NULL, NULL),
  (1401, 905, 806, 'inbound', 'z-1401', 'text', 'Shop ơi', '{"text":"Shop ơi"}', NULL, '2026-08-14T05:00:00.000Z', '2026-08-14T05:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL),
  (1501, 906, 807, 'inbound', 'fb-1501', 'text', 'Hi từ Messenger', '{"text":"Hi từ Messenger"}', NULL, '2026-08-15T04:00:00.000Z', '2026-08-15T04:00:01.000Z', NULL, 'received', NULL, NULL, NULL, NULL, NULL);

INSERT INTO message_attachments (id, message_id, provider_attachment_id, attachment_type, file_name, mime_type, size_bytes, remote_url, local_path, thumbnail_url, metadata_json, created_at) VALUES
  (601, 1002, 'pa-601', 'image', 'hoa-hong.jpg', '', 245760, 'https://cdn.example.test/z/hoa-hong.jpg', '/tmp/hoa-hong.jpg', 'https://cdn.example.test/z/hoa-hong-thumb.jpg', '{"width":1280,"height":960}', '2026-08-10T09:05:00Z'),
  (602, 1002, 'pa-602', 'video', 'hoa-hong.mov', 'video/quicktime', 5242880, 'https://cdn.example.test/z/hoa-hong.mov', NULL, NULL, '{"width":-5,"height":720.5,"duration_seconds":12.5}', '2026-08-10T09:05:00Z'),
  (603, 1011, NULL, 'image', NULL, NULL, NULL, 'https://cdn.example.test/z/sticker-123.png', NULL, NULL, 'not json', '2026-08-10T09:40:00Z'),
  (604, 1301, NULL, 'file', 'don-hang.pdf', NULL, 20480, 'https://cdn.example.test/m/don-hang.pdf', NULL, NULL, '{}', '2026-08-13T06:00:00Z'),
  (605, 1301, NULL, 'audio', 'ghi-am.ogg', '  audio/ogg ', 3072, 'https://cdn.example.test/m/ghi-am.ogg', NULL, NULL, '{"duration_seconds":3}', '2026-08-13T06:00:00Z');

INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) VALUES
  (1001, 'zself-11', '/-heart', 1, '2026-08-10T09:01:00Z', NULL),
  (1001, 'zuid-804', '❤️', 2, '2026-08-10T09:02:00Z', NULL),
  (1001, 'zuid-801', 'like', 1, '2026-08-10T09:02:30Z', NULL),
  (1001, 'zuid-805', 'unknown', 1, '2026-08-10T09:02:40Z', NULL),
  (1001, 'zuid-804', '/-strong', 1, '2026-08-10T09:02:50Z', '2026-08-10T09:03:00Z'),
  (1101, 'zuid-801', 'haha', 1, '2026-08-11T08:01:00Z', NULL);

INSERT INTO message_mentions (id, message_id, identity_id, external_id, display_text, start_utf16, length_utf16, created_at) VALUES
  (1, 1101, 801, 'zuid-801', '@Mai', 0, 4, '2026-08-11T08:00:00Z'),
  (2, 1101, NULL, 'all', '@all', 5, 4, '2026-08-11T08:00:00Z'),
  (3, 1102, 806, 'zuid-806', '@Bình', 4, 5, '2026-08-11T08:05:00Z'),
  (4, 1102, NULL, NULL, 'all', 0, 3, '2026-08-11T08:05:00Z');

INSERT INTO conversation_deltas (sequence, conversation_id, lead_id, channel, message_id, event_type, payload_json, created_at_ms) VALUES
  (1, 901, 701, 'zalo', 1001, 'message', '{}', 1786352400000),
  (2, 903, 701, 'whatsapp', 1201, 'message', '{}', 1786518000000),
  (7, 904, 701, 'email', 1301, 'message', '{}', 1786600800000);
"#;

/// v3 native `limit`: absent, `null` or `<= 0` is `0`, a fraction is truncated (the
/// repository then clamps to `1..=100`).
fn native_limit(req: &Value) -> u32 {
    match req.get("limit").and_then(Value::as_f64) {
        Some(n) if n > 0.0 => n.min(f64::from(u32::MAX)) as u32,
        _ => 0,
    }
}

fn native_before(req: &Value) -> Option<TimelineCursor> {
    let b = req.get("before")?;
    Some(TimelineCursor {
        occurred_at: b.get("occurredAt")?.as_str()?.to_string(),
        message_id: b.get("messageId")?.as_i64()?,
    })
}

fn native_channels(req: &Value) -> Result<Vec<Channel>, FixtureError> {
    let Some(arr) = req.get("channels").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    arr.iter()
        .map(|c| {
            c.as_str()
                .and_then(|s| Channel::from_str(s).ok())
                .ok_or_else(|| FixtureError::Core(format!("bad channel {c}")))
        })
        .collect()
}

/// Runs one host request against v3.
fn run(repo: &ConversationRepository, req: &Value) -> Result<TimelinePage, FixtureError> {
    let op = req.get("op").and_then(Value::as_str).unwrap_or("");
    let id = |k: &str| {
        req.get(k)
            .and_then(Value::as_i64)
            .ok_or_else(|| FixtureError::Core(format!("{op}: missing {k}")))
    };
    let before = native_before(req);
    let limit = native_limit(req);
    Ok(match op {
        OP_CONVERSATION => {
            repo.get_conversation_timeline(id("conversationId")?, before.as_ref(), limit)?
        }
        OP_IDENTITY => repo.get_identity_timeline(id("identityId")?, before.as_ref(), limit)?,
        OP_CONTACT => repo.get_contact_timeline(
            id("leadId")?,
            &native_channels(req)?,
            before.as_ref(),
            limit,
        )?,
        _ => return Err(FixtureError::Core(format!("unknown op {op}"))),
    })
}

/// The page as JSON with the reaction groups in a stable order.
fn page_json(page: &TimelinePage) -> Result<Value, FixtureError> {
    let mut v = serde_json::to_value(page)?;
    if let Some(items) = v.get_mut("items").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(groups) = item.get_mut("reactions").and_then(Value::as_array_mut) {
                groups.sort_by(|a, b| {
                    let k = |g: &Value| {
                        g.get("reactionIcon")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string()
                    };
                    k(a).cmp(&k(b))
                });
            }
        }
    }
    Ok(v)
}

/// A recorder for one fixture: plain calls and paging chains.
struct Calls<'a> {
    repo: &'a ConversationRepository,
    calls: Vec<Value>,
    pages: Vec<Value>,
}

impl<'a> Calls<'a> {
    fn new(repo: &'a ConversationRepository) -> Self {
        Self {
            repo,
            calls: Vec::new(),
            pages: Vec::new(),
        }
    }

    fn call(&mut self, req: Value) -> Result<TimelinePage, FixtureError> {
        let page = run(self.repo, &req)?;
        self.pages.push(page_json(&page)?);
        self.calls.push(req);
        Ok(page)
    }

    /// Walks `req` page by page until v3 stops returning a cursor (at most 30 pages).
    fn chain(&mut self, req: Value) -> Result<(), FixtureError> {
        let mut req = req;
        for _ in 0..30 {
            let page = self.call(req.clone())?;
            let Some(c) = page.next_cursor else {
                return Ok(());
            };
            req["before"] = json!({"occurredAt": c.occurred_at, "messageId": c.message_id});
        }
        Err(FixtureError::Core("paging chain did not end".to_string()))
    }

    fn finish(
        self,
        id: &str,
        targets: &[&str],
        description: &str,
        seed: &str,
    ) -> Result<FixtureCase, FixtureError> {
        Ok(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: id.to_string(),
            suite: SUITE.to_string(),
            target_functions: targets
                .iter()
                .map(|t| {
                    format!("rustsale_core::conversation::repository::ConversationRepository::{t}")
                })
                .collect(),
            description: description.to_string(),
            input: json!({ "seedSql": seed, "calls": self.calls }),
            expected: json!({ "pages": self.pages }),
        })
    }
}

fn seeded(seed: &str) -> Result<(TempCoreDb, ConversationRepository), FixtureError> {
    let (db, conn) = TempCoreDb::new()?;
    conn.execute_batch(seed)?;
    drop(conn);
    let repo = ConversationRepository::new(db.path().to_string());
    Ok((db, repo))
}

const ALL: [&str; 4] = ["zalo", "whatsapp", "messenger", "email"];

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();
    let (_db, repo) = seeded(RICH_SEED_SQL)?;

    // 01: every conversation in full.
    let mut c = Calls::new(&repo);
    for id in [901, 902, 903, 904, 905, 906, 99999] {
        c.call(json!({"op": OP_CONVERSATION, "conversationId": id, "limit": 50}))?;
    }
    cases.push(c.finish(
        "timeline_01_conversation_full_pages",
        &["get_conversation_timeline"],
        "conversations.timeline of every seeded conversation (direct, group, WhatsApp, e-mail, Messenger) plus a missing id: attachments with MIME fallback and metadata, reply targets (existing and missing), send batches, mentions, reactions, removed / failed / system rows, broken content_json, and rows v3 cannot read (unknown status, batch_index above u32) that are skipped.",
        RICH_SEED_SQL,
    )?);

    // 02: limits and paging.
    let mut c = Calls::new(&repo);
    for limit in [
        Value::Null,
        json!(0),
        json!(-5),
        json!(2.7),
        json!(3),
        json!(500),
    ] {
        let mut req = json!({"op": OP_CONVERSATION, "conversationId": 901});
        if !limit.is_null() {
            req["limit"] = limit;
        }
        c.call(req)?;
    }
    c.call(json!({"op": OP_CONVERSATION, "conversationId": 901, "limit": null}))?;
    c.chain(json!({"op": OP_CONVERSATION, "conversationId": 901, "limit": 4}))?;
    c.call(
        json!({"op": OP_CONVERSATION, "conversationId": 901, "limit": 3,
        "before": {"occurredAt": "2026-08-10T09:20:00.000Z", "messageId": 1007}}),
    )?;
    c.call(
        json!({"op": OP_CONVERSATION, "conversationId": 901, "limit": 3,
        "before": {"occurredAt": "2026-08-10T09:20:00.000Z", "messageId": 1006}}),
    )?;
    c.call(json!({"op": OP_CONVERSATION, "conversationId": 901, "limit": 5, "before": null}))?;
    cases.push(c.finish(
        "timeline_02_conversation_limits_and_paging",
        &["get_conversation_timeline"],
        "Limit clamping (absent, null, 0, negative, fraction, above 100), a full keyset chain of 4 per page over a conversation with skipped rows, and cursors on a shared occurred_at.",
        RICH_SEED_SQL,
    )?);

    // 03: identity timelines.
    let mut c = Calls::new(&repo);
    for id in [801, 802, 803, 804, 805, 806, 807, 99999] {
        c.call(json!({"op": OP_IDENTITY, "identityId": id, "limit": 50}))?;
    }
    c.chain(json!({"op": OP_IDENTITY, "identityId": 801, "limit": 5}))?;
    cases.push(c.finish(
        "timeline_03_identity_timeline",
        &["get_identity_timeline"],
        "conversationActions.identityTimeline for every identity (group-only identities are empty) and a missing one, plus a keyset chain of 5 per page.",
        RICH_SEED_SQL,
    )?);

    // 04: contact timelines.
    let mut c = Calls::new(&repo);
    let combos: [&[&str]; 6] = [
        &ALL,
        &["zalo"],
        &["whatsapp", "email"],
        &["messenger"],
        &[],
        &["zalo", "zalo"],
    ];
    for chans in combos {
        c.call(json!({"op": OP_CONTACT, "leadId": 701, "channels": chans, "limit": 50}))?;
    }
    c.call(json!({"op": OP_CONTACT, "leadId": 701, "limit": 50}))?;
    c.call(json!({"op": OP_CONTACT, "leadId": 701, "channels": null, "limit": 50}))?;
    c.call(json!({"op": OP_CONTACT, "leadId": 702, "channels": ALL, "limit": 50}))?;
    c.call(json!({"op": OP_CONTACT, "leadId": 99999, "channels": ALL, "limit": 50}))?;
    c.chain(json!({"op": OP_CONTACT, "leadId": 701, "channels": ALL, "limit": 6}))?;
    cases.push(c.finish(
        "timeline_04_contact_timeline",
        &["get_contact_timeline"],
        "conversationActions.contactTimeline across channel combinations (empty / absent channels give the empty page with snapshotSequence 0), another lead, a missing lead, and a keyset chain of 6 per page.",
        RICH_SEED_SQL,
    )?);

    // 05 / 06: the channel_filter_04..17 and 21 calls as full pages.
    {
        let (_db5, repo5) = seeded(CONTACT_SEED_SQL)?;
        let mut c = Calls::new(&repo5);
        let combos: [&[&str]; 13] = [
            &ALL,
            &["zalo"],
            &["whatsapp"],
            &["messenger"],
            &["email"],
            &["zalo", "whatsapp"],
            &["zalo", "messenger"],
            &["zalo", "email"],
            &["whatsapp", "messenger"],
            &["whatsapp", "email"],
            &["messenger", "email"],
            &["zalo", "whatsapp", "messenger"],
            &["zalo", "zalo"],
        ];
        for chans in combos {
            c.call(json!({"op": OP_CONTACT, "leadId": 101, "channels": chans, "limit": 50}))?;
        }
        c.call(json!({"op": OP_CONTACT, "leadId": 101, "channels": [], "limit": 50}))?;
        c.call(json!({"op": OP_CONTACT, "leadId": 99999, "channels": ALL, "limit": 50}))?;
        c.chain(json!({"op": OP_CONTACT, "leadId": 101, "channels": ALL, "limit": 3}))?;
        for id in [301, 302, 303, 304, 305] {
            c.call(json!({"op": OP_CONVERSATION, "conversationId": id, "limit": 50}))?;
        }
        for id in [201, 202, 203, 204] {
            c.call(json!({"op": OP_IDENTITY, "identityId": id, "limit": 50}))?;
        }
        cases.push(c.finish(
            "timeline_05_channel_filter_seed",
            &[
                "get_contact_timeline",
                "get_conversation_timeline",
                "get_identity_timeline",
            ],
            "The channel_filter_04..17 contact timelines as full v3 pages on the same seed, plus the conversation and identity timelines of that seed.",
            CONTACT_SEED_SQL,
        )?);
    }
    {
        let seed = format!("{CONTACT_SEED_SQL};\n{TIE_SEED_SQL}");
        let (_db6, repo6) = seeded(&seed)?;
        let mut c = Calls::new(&repo6);
        c.call(
            json!({"op": OP_CONTACT, "leadId": 101, "channels": ["zalo", "whatsapp"], "limit": 20}),
        )?;
        c.chain(
            json!({"op": OP_CONTACT, "leadId": 101, "channels": ["zalo", "whatsapp"], "limit": 1}),
        )?;
        cases.push(c.finish(
            "timeline_06_channel_filter_tie",
            &["get_contact_timeline"],
            "channel_filter_21 as full v3 pages: two messages on one occurred_at across Zalo and WhatsApp, walked one message per page.",
            &seed,
        )?);
    }

    Ok(cases)
}
