//! Suite `conv_links` (RS-V4 #172 batch A): v3 goldens for the identity / lead link writers,
//! the pinned messages and the direct-chat accounts of `crates/rustsale-core`, replayed on the
//! Rul `crm` operations `conversationActions.{linkIdentity, unlinkIdentity, unlinkLead,
//! relinkLead, pinMessage, unpinMessage, pinnedMessages}` and `conversations.directChatAccounts`.
//!
//! Fixture shape and wall-clock rule: see [`crate::op_steps`]. The v3 side is
//! `ConversationRepository` plus the existence checks `ConversationService::link_identity` does
//! first (identity, then lead); the reply is what the Rul op answers: the conversation id the
//! v3 service publishes its invalidation event for, `true` for `unpinMessage`, the record or list
//! otherwise.
//!
//! Not covered here: database errors (a pin of a message that does not exist fails on the
//! foreign key in both, with differently worded messages) and request type errors (protocol
//! errors on the Rul side, see `rul-core/conversations/tests/db_links.rs`).

use crate::op_steps::{op_of, reply, req_i, Scenario};
use crate::{FixtureCase, FixtureError};
use rustsale_core::conversation::repository::ConversationRepository;
use serde_json::{json, Value};

const SUITE: &str = "conv_links";

/// Leads, accounts, identities, conversations, messages and pins, all dated August 2026.
///
/// * identity 801 (lead 701) is in direct 901 and group 902 (newest, never reported);
/// * 802 (lead 701) is in direct 903; 805 (lead 702) in e-mail thread 904;
/// * 804 (lead 702, no display name) is in direct 905 and 906, which tie on `last_message_at`;
/// * 803 (no lead) is only in direct 907, which has no `last_message_at`;
/// * 806 (no lead) is in no conversation.
pub(crate) const SEED_SQL: &str = r#"INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
  (701, 'Trần Thị Mai', 'Cửa hàng Hoa Mai', 'qualified', 0, '2026-08-01T00:00:00Z', 'Lan Anh', 'mai@hoamai.vn', '0912345678', 'VND'),
  (702, 'Lê Văn Bình', 'Bình An', 'new', 0, '2026-08-01T00:00:00Z', 'Lan Anh', 'binh@binhan.vn', '0987654321', 'VND'),
  (703, 'Phạm Quốc Huy', 'Huy Phát', 'new', 0, '2026-08-01T00:00:00Z', 'Minh Trí', 'huy@huyphat.vn', '0909000111', 'VND');

INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
  (11, 'zalo', 'zalo-acc-11', 'Zalo Shop Mai', 1, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (12, 'whatsapp', 'wa-acc-12', NULL, 1, 'disconnected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (13, 'email', 'mail-acc-13', 'shop@hoamai.vn', 1, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (14, 'messenger', 'fb-acc-14', 'Fanpage Hoa Mai', 1, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (15, 'zalo', 'zalo-acc-15', 'Zalo cũ', 0, 'connected', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (16, 'whatsapp', 'wa-acc-16', 'WA Kho', 1, 'qr_pending', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');

INSERT INTO channel_identities (id, lead_id, channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, link_source, link_confidence, verified_at, created_at, updated_at) VALUES
  (801, 701, 'zalo', 11, 'zalo_uid', 'zuid-801', '0912345678', 'Trần Thị Mai', 'manual', 1.0, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (802, 701, 'whatsapp', 12, 'phone', '84912345678', '84912345678', 'Mai WA', 'auto_phone', 0.9, NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (803, NULL, 'zalo', 11, 'zalo_uid', 'zuid-803', NULL, 'Khách lạ', 'unlinked', NULL, NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (804, 702, 'zalo', 11, 'zalo_uid', 'zuid-804', NULL, NULL, 'manual', 1.0, '2026-08-02T00:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (805, 702, 'email', 13, 'email', 'binh@binhan.vn', 'binh@binhan.vn', 'Bình', 'manual', 1.0, '2026-08-02T00:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z'),
  (806, NULL, 'messenger', 14, 'facebook_psid', 'psid-806', NULL, 'Fan mới', 'unlinked', NULL, NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');

INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES
  (901, 11, 'zuid-801', 'direct', 'Trần Thị Mai', '2026-08-10T10:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-10T10:00:00.000Z'),
  (902, 11, 'zgroup-1', 'group', 'Nhóm Khách VIP', '2026-08-20T08:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-20T08:00:00.000Z'),
  (903, 12, '84912345678@s.whatsapp.net', 'direct', 'Mai WA', '2026-08-12T07:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-12T07:00:00.000Z'),
  (904, 13, 'mail-thread-1', 'email_thread', 'Đơn hàng hoa cưới', '2026-08-14T06:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-14T06:00:00.000Z'),
  (905, 11, 'zuid-804', 'direct', NULL, '2026-08-16T05:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-16T05:00:00.000Z'),
  (906, 14, 'psid-804', 'direct', NULL, '2026-08-16T05:00:00.000Z', '2026-08-01T00:00:00Z', '2026-08-16T05:00:00.000Z'),
  (907, 11, 'zuid-803', 'direct', 'Khách lạ', NULL, '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');

INSERT INTO conversation_participants (conversation_id, identity_id) VALUES
  (901, 801), (902, 801), (902, 804), (903, 802), (904, 805), (905, 804), (906, 804), (907, 803);

INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at) VALUES
  (1001, 901, 801, 'inbound', 'text', 'Chào shop, cho mình hỏi giá bó hoa hồng.', '2026-08-10T09:00:00.000Z', '2026-08-10T09:00:01.000Z'),
  (1002, 901, NULL, 'outbound', 'text', 'Giá 450.000đ ạ', '2026-08-10T09:05:00.000Z', '2026-08-10T09:05:01.000Z'),
  (1003, 905, 804, 'inbound', 'text', 'Ok shop', '2026-08-16T05:00:00.000Z', '2026-08-16T05:00:01.000Z'),
  (1004, 902, 801, 'inbound', 'image', NULL, '2026-08-20T08:00:00.000Z', '2026-08-20T08:00:01.000Z'),
  (1005, 903, 802, 'inbound', 'text', 'Hello shop', '2026-08-12T07:00:00.000Z', '2026-08-12T07:00:01.000Z');

INSERT INTO conversation_pinned_messages (id, conversation_id, message_id, pinned_by, pinned_at) VALUES
  (1, 901, 1001, 'Lan Anh', '2026-08-10T10:05:00.000Z'),
  (2, 901, 1002, NULL, '2026-08-11T09:00:00.000Z'),
  (3, 903, 1005, 'Minh', '2026-08-12T08:00:00.000Z');
"#;

const IDENTITIES_SQL: &str = "SELECT id, lead_id, link_source, link_confidence, verified_at, updated_at FROM channel_identities ORDER BY id";
const PINS_SQL: &str = "SELECT id, conversation_id, message_id, pinned_by, pinned_at FROM conversation_pinned_messages ORDER BY id";

/// The v3 answer to one request, in the Rul reply shape.
fn v3(path: &str, req: &Value) -> Result<Value, FixtureError> {
    let repo = ConversationRepository::new(path.to_string());
    match op_of(req)? {
        "conversationActions.linkIdentity" => {
            let identity = req_i(req, "identityId")?;
            let lead = req_i(req, "leadId")?;
            // `ConversationService::link_identity`: identity first, then lead.
            if !repo.identity_exists(identity)? {
                return Ok(json!({ "err": format!("identity {identity} not found") }));
            }
            if !repo.lead_exists(lead)? {
                return Ok(json!({ "err": format!("lead {lead} not found") }));
            }
            reply(repo.link_identity(identity, lead))
        }
        "conversationActions.unlinkIdentity" => {
            reply(repo.unlink_identity(req_i(req, "identityId")?))
        }
        "conversationActions.unlinkLead" => reply(repo.unlink_lead(req_i(req, "leadId")?)),
        "conversationActions.relinkLead" => {
            reply(repo.relink_lead(req_i(req, "sourceLeadId")?, req_i(req, "targetLeadId")?))
        }
        "conversationActions.pinMessage" => reply(repo.pin_message(
            req_i(req, "conversationId")?,
            req_i(req, "messageId")?,
            req.get("pinnedBy").and_then(Value::as_str),
        )),
        "conversationActions.unpinMessage" => reply(
            repo.unpin_message(req_i(req, "conversationId")?, req_i(req, "messageId")?)
                .map(|()| true),
        ),
        "conversationActions.pinnedMessages" => {
            reply(repo.list_pinned_messages(req_i(req, "conversationId")?))
        }
        "conversations.directChatAccounts" => reply(repo.list_direct_chat_accounts()),
        other => Err(FixtureError::Core(format!(
            "conv_links: unknown op {other}"
        ))),
    }
}

fn link(identity: i64, lead: i64) -> Value {
    json!({"op": "conversationActions.linkIdentity", "identityId": identity, "leadId": lead})
}
fn unlink_identity(identity: i64) -> Value {
    json!({"op": "conversationActions.unlinkIdentity", "identityId": identity})
}
fn unlink_lead(lead: i64) -> Value {
    json!({"op": "conversationActions.unlinkLead", "leadId": lead})
}
fn relink(source: i64, target: i64) -> Value {
    json!({"op": "conversationActions.relinkLead", "sourceLeadId": source, "targetLeadId": target})
}
fn pinned(conversation: i64) -> Value {
    json!({"op": "conversationActions.pinnedMessages", "conversationId": conversation})
}
fn unpin(conversation: i64, message: i64) -> Value {
    json!({"op": "conversationActions.unpinMessage", "conversationId": conversation, "messageId": message})
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut out = Vec::new();

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_links_01_link_writers",
            description:
                "linkIdentity / unlinkIdentity / unlinkLead / relinkLead in sequence: the \
                reported conversation is the newest direct or e-mail one (groups never; ties by id \
                DESC; a NULL last_message_at still counts), 0 without one; linkIdentity checks the \
                identity, then the lead, and writes nothing on a miss; unknown subjects of the \
                other writers are no-ops answering 0; relink onto the same lead re-stamps it.",
            target_functions: &[
                "ConversationService::link_identity (existence checks)",
                "ConversationRepository::link_identity",
                "ConversationRepository::unlink_identity",
                "ConversationRepository::unlink_lead",
                "ConversationRepository::relink_lead",
            ],
            seed_sql: SEED_SQL,
            state_sql: &[("identities", IDENTITIES_SQL)],
            calls: vec![
                link(806, 703),
                link(803, 703),
                link(801, 702),
                link(999, 701),
                link(801, 999),
                link(999, 999),
                link(805, 701),
                relink(701, 703),
                relink(703, 703),
                unlink_lead(702),
                unlink_identity(804),
                unlink_identity(4242),
                unlink_lead(4242),
                relink(4242, 701),
                link(804, 702),
            ],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_links_02_pins",
            description: "pinnedMessages lists newest pin first with the message text and the \
                sender's display name (null without a sender or a name); pinMessage answers the \
                stored record, re-pinning replaces the row (new id); unpinMessage of a missing pin \
                is not an error.",
            target_functions: &[
                "ConversationRepository::pin_message",
                "ConversationRepository::unpin_message",
                "ConversationRepository::list_pinned_messages",
            ],
            seed_sql: SEED_SQL,
            state_sql: &[("pins", PINS_SQL)],
            calls: vec![
                pinned(901),
                pinned(903),
                json!({"op": "conversationActions.pinMessage", "conversationId": 905, "messageId": 1003}),
                json!({"op": "conversationActions.pinMessage", "conversationId": 901, "messageId": 1001, "pinnedBy": "Mai"}),
                pinned(901),
                json!({"op": "conversationActions.pinMessage", "conversationId": 902, "messageId": 1004, "pinnedBy": null}),
                pinned(902),
                unpin(901, 1002),
                unpin(901, 1002),
                unpin(4242, 1),
                pinned(901),
                pinned(4242),
                unpin(903, 1005),
                pinned(903),
            ],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_links_03_direct_chat_accounts",
            description: "directChatAccounts: enabled Zalo and WhatsApp accounts by id, the \
                connection status verbatim, a missing display name as null.",
            target_functions: &["ConversationRepository::list_direct_chat_accounts"],
            seed_sql: SEED_SQL,
            state_sql: &[],
            calls: vec![json!({"op": "conversations.directChatAccounts"})],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_links_04_direct_chat_accounts_empty",
            description: "directChatAccounts on a database without accounts is an empty list.",
            target_functions: &["ConversationRepository::list_direct_chat_accounts"],
            seed_sql: "",
            state_sql: &[],
            calls: vec![json!({"op": "conversations.directChatAccounts"})],
        }
        .run(&v3)?,
    );

    Ok(out)
}
