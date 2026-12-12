//! Suite `conv_inbox` (RS-V4 #172 batch B1): v3 goldens for `conversations.markRead` and
//! `conversationActions.deleteConversation`, replayed on the Rul `crm` operations.
//!
//! Fixture shape and wall-clock rule: see [`crate::op_steps`]. The v3 side is
//! `ConversationRepository::mark_conversation_read_with_ids` (the request's single
//! `leadId` / `identityId` / `conversationId` becomes the v3 key `lead:N` / `identity:N` /
//! `conversation:N`; none is the empty key) and `ConversationRepository::delete_conversation`
//! without a spool root (the Rul op leaves the files to the host, so v3's own unlink is skipped).
//!
//! The Rul delete answers what v3 keeps internal, so its golden reply is read off the v3
//! database: `conversationIds` are the conversations the call removed, `paths` the spool files it
//! queued in `pending_spool_cleanups` (sorted; the seed queues none and no file is behind two
//! conversations, so these are exactly v3's `pending_files`), `pathsTotal` their number.
//!
//! Errors: the golden holds the v3 repository message (`rusqlite::Error::InvalidParameterCount`,
//! "Wrong number of parameters passed to query. Got N, needed 1"); the Rul op answers it behind
//! its database-error prefix `Database query error: `, which the replay allows.
//!
//! Timestamps written by the delete are compared as "a parseable time after the seed"
//! (`<now>`): v3 stamps tombstones and queued files with `to_rfc3339()` (nanoseconds, `+00:00`),
//! Rul with `utc_now()` milliseconds and `Z`; the only reader (`message_occurred_after_tombstone`)
//! parses both.

use crate::conv_links::SEED_SQL as LINKS_SEED_SQL;
use crate::op_steps::{op_of, opt_i, reply, rows, Scenario, NOW, NOW_FLOOR};
use crate::{FixtureCase, FixtureError};
use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_core::conversation::types::DeleteConversationRequest;
use serde_json::{json, Value};
use std::collections::BTreeSet;

const SUITE: &str = "conv_inbox";

/// The `conv_links` seed plus read states, local attachment files, staged uploads and an older
/// tombstone of conversation 901's thread.
fn seed_sql() -> String {
    format!(
        "{LINKS_SEED_SQL}
INSERT INTO messages (id, conversation_id, sender_identity_id, direction, content_type, text_content, status, provider_timestamp, ingested_at) VALUES
  (1006, 901, 801, 'inbound', 'text', 'Đã xem rồi', 'read', '2026-08-10T09:30:00.000Z', '2026-08-10T09:30:01.000Z'),
  (1007, 902, 804, 'inbound', 'text', 'Mẫu này còn không?', 'received', '2026-08-20T07:00:00.000Z', '2026-08-20T07:00:01.000Z'),
  (1008, 904, 805, 'inbound', 'file', 'Gửi shop file đơn hàng', 'received', '2026-08-14T06:00:00.000Z', '2026-08-14T06:00:01.000Z'),
  (1009, 906, 804, 'inbound', 'text', 'Hi từ Messenger', 'delivered', '2026-08-16T05:00:00.000Z', '2026-08-16T05:00:01.000Z'),
  (1010, 907, 803, 'inbound', 'image', NULL, 'received', '2026-08-03T00:00:00.000Z', '2026-08-03T00:00:01.000Z'),
  (1011, 903, NULL, 'outbound', 'text', 'Shop chào chị', 'sent', '2026-08-12T07:05:00.000Z', '2026-08-12T07:05:01.000Z');

INSERT INTO message_attachments (id, message_id, attachment_type, file_name, local_path, created_at) VALUES
  (601, 1001, 'image', 'hoa-hong.jpg', '/spool/a/901-1.jpg', '2026-08-10T09:00:00Z'),
  (602, 1002, 'file', 'bao-gia.pdf', '   ', '2026-08-10T09:05:00Z'),
  (603, 1003, 'video', 'clip.mp4', '/spool/a/905-1.mp4', '2026-08-16T05:00:00Z'),
  (604, 1008, 'file', 'don-hang.pdf', '/spool/a/904-1.pdf', '2026-08-14T06:00:00Z'),
  (605, 1004, 'image', 'nhom.jpg', '/spool/a/902-1.jpg', '2026-08-20T08:00:00Z'),
  (606, 1010, 'image', NULL, '/spool/a/907-1.jpg', '2026-08-03T00:00:00Z'),
  (607, 1005, 'image', 'wa.jpg', NULL, '2026-08-12T07:00:00Z');

INSERT INTO conversation_staged_attachments (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, thumbnail_path, expires_at, created_at) VALUES
  ('st-1', 901, 'sa-1', 'image', 'image/jpeg', 'nhap.jpg', 1024, '/spool/staged/901-s1.jpg', '/spool/staged/901-s1-thumb.jpg', '2026-08-11T00:00:00Z', '2026-08-10T00:00:00Z'),
  ('st-2', 906, 'sa-2', 'video', 'video/mp4', 'nhap.mp4', 4096, '/spool/staged/906-s1.mp4', NULL, '2026-08-17T00:00:00Z', '2026-08-16T00:00:00Z');

INSERT INTO deleted_conversations (channel_account_id, external_thread_id, kind, deleted_at) VALUES
  (11, 'zuid-801', 'direct', '2026-08-05T00:00:00.000Z');
"
    )
}

/// A delete-written time: `<now>` when it parses and is after the seed.
fn stamped(col: &str) -> String {
    format!(
        "CASE WHEN {col} >= '{NOW_FLOOR}' AND julianday({col}) IS NOT NULL THEN '{NOW}' ELSE {col} END"
    )
}

const MESSAGES_SQL: &str = "SELECT id, conversation_id, status FROM messages ORDER BY id";

fn delete_state_sql() -> Vec<(&'static str, String)> {
    vec![
        (
            "conversations",
            "SELECT id FROM channel_conversations ORDER BY id".to_string(),
        ),
        (
            "participants",
            "SELECT conversation_id, identity_id FROM conversation_participants ORDER BY 1, 2"
                .to_string(),
        ),
        (
            "messages",
            "SELECT id FROM messages ORDER BY id".to_string(),
        ),
        (
            "attachments",
            "SELECT id FROM message_attachments ORDER BY id".to_string(),
        ),
        (
            "staged",
            "SELECT id FROM conversation_staged_attachments ORDER BY id".to_string(),
        ),
        (
            "pins",
            "SELECT id FROM conversation_pinned_messages ORDER BY id".to_string(),
        ),
        (
            "identities",
            "SELECT id, lead_id FROM channel_identities ORDER BY id".to_string(),
        ),
        (
            "tombstones",
            format!(
                "SELECT channel_account_id, external_thread_id, kind, {} FROM deleted_conversations ORDER BY 1, 2, 3",
                stamped("deleted_at")
            ),
        ),
        (
            "spoolCleanups",
            format!(
                "SELECT local_path, {} FROM pending_spool_cleanups ORDER BY local_path",
                stamped("created_at")
            ),
        ),
    ]
}

/// The single text column of every row of `sql`.
fn column(conn: &rusqlite::Connection, sql: &str) -> Result<BTreeSet<String>, FixtureError> {
    let all = rows(conn, sql)?;
    Ok(all
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r.as_array().and_then(|r| r.first()))
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .collect())
}

const CONVERSATION_IDS: &str = "SELECT id FROM channel_conversations";
const QUEUED_PATHS: &str = "SELECT local_path FROM pending_spool_cleanups";

/// The v3 answer to one request, in the Rul reply shape.
fn v3(path: &str, req: &Value) -> Result<Value, FixtureError> {
    let repo = ConversationRepository::new(path.to_string());
    let lead = opt_i(req, "leadId");
    let identity = opt_i(req, "identityId");
    let conversation = opt_i(req, "conversationId");
    match op_of(req)? {
        "conversations.markRead" => {
            let key = match (lead, identity, conversation) {
                (Some(n), None, None) => format!("lead:{n}"),
                (None, Some(n), None) => format!("identity:{n}"),
                (None, None, Some(n)) => format!("conversation:{n}"),
                (None, None, None) => String::new(),
                _ => {
                    return Err(FixtureError::Core(format!(
                        "conv_inbox: {req} has several targets (a protocol error on Rul)"
                    )))
                }
            };
            reply(
                repo.mark_conversation_read_with_ids(&key)
                    .map(|(changed, ids)| json!({"changed": changed, "conversationIds": ids})),
            )
        }
        "conversationActions.deleteConversation" => {
            let conn = rusqlite::Connection::open(path)?;
            let convs_before = column(&conn, CONVERSATION_IDS)?;
            let paths_before = column(&conn, QUEUED_PATHS)?;
            let request = DeleteConversationRequest {
                conversation_id: conversation,
                identity_id: identity,
                lead_id: lead,
            };
            if let Err(e) = repo.delete_conversation(&request, None) {
                return Ok(json!({ "err": e.to_string() }));
            }
            let convs_after = column(&conn, CONVERSATION_IDS)?;
            let paths_after = column(&conn, QUEUED_PATHS)?;
            let mut gone: Vec<i64> = convs_before
                .difference(&convs_after)
                .filter_map(|s| s.parse().ok())
                .collect();
            gone.sort_unstable();
            let queued: Vec<&String> = paths_after.difference(&paths_before).collect();
            Ok(json!({"ok": {
                "conversationIds": gone,
                "paths": queued,
                "pathsTotal": queued.len(),
            }}))
        }
        other => Err(FixtureError::Core(format!(
            "conv_inbox: unknown op {other}"
        ))),
    }
}

fn mark(member: &str, id: i64) -> Value {
    json!({"op": "conversations.markRead", member: id})
}
fn delete(member: &str, id: i64) -> Value {
    json!({"op": "conversationActions.deleteConversation", member: id})
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let seed = seed_sql();
    let delete_state = delete_state_sql();
    let delete_state: Vec<(&str, &str)> =
        delete_state.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let mut out = Vec::new();

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_inbox_01_mark_read",
            description: "markRead by conversation, identity (every conversation it is in, \
                groups too) and lead: inbound messages not yet read become read, outbound and \
                read ones are untouched; the reply counts the changed rows and lists the \
                conversations that had unread messages; no target, an unknown one or id 0 \
                change nothing.",
            target_functions: &["ConversationRepository::mark_conversation_read_with_ids"],
            seed_sql: &seed,
            state_sql: &[("messages", MESSAGES_SQL)],
            calls: vec![
                mark("conversationId", 901),
                mark("conversationId", 901),
                mark("identityId", 804),
                mark("leadId", 701),
                mark("leadId", 4242),
                json!({"op": "conversations.markRead"}),
                mark("conversationId", 0),
                mark("identityId", 805),
                mark("leadId", 702),
            ],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_inbox_02_delete_conversation",
            description: "deleteConversation by conversation id (any kind, groups included): \
                messages, attachments, participants, staged uploads and (by cascade) pins go; \
                the thread's tombstone is written or refreshed; local files (blank and NULL \
                paths skipped) are queued for cleanup and reported; deleting it again is a no-op.",
            target_functions: &["ConversationRepository::delete_conversation"],
            seed_sql: &seed,
            state_sql: &delete_state,
            calls: vec![
                delete("conversationId", 901),
                delete("conversationId", 901),
                delete("conversationId", 902),
                delete("conversationId", 4242),
            ],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_inbox_03_delete_by_identity",
            description: "deleteConversation by identity: its direct and e-mail conversations \
                go, groups stay; an unlinked identity left in no conversation is deleted too \
                (even one that had none), a linked one or one still in a group stays.",
            target_functions: &["ConversationRepository::delete_conversation"],
            seed_sql: &seed,
            state_sql: &delete_state,
            calls: vec![
                delete("identityId", 804),
                delete("identityId", 803),
                delete("identityId", 806),
                delete("identityId", 801),
            ],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_inbox_04_delete_by_lead",
            description: "deleteConversation by lead: the direct and e-mail conversations of all \
                its identities go, the identities stay; an unknown lead is a no-op.",
            target_functions: &["ConversationRepository::delete_conversation"],
            seed_sql: &seed,
            state_sql: &delete_state,
            calls: vec![delete("leadId", 702), delete("leadId", 4242)],
        }
        .run(&v3)?,
    );

    out.push(
        Scenario {
            suite: SUITE,
            id: "conv_inbox_05_delete_validation",
            description: "deleteConversation needs exactly one positive target \
                (DeleteConversationRequest::validate); otherwise nothing is deleted.",
            target_functions: &["DeleteConversationRequest::validate"],
            seed_sql: &seed,
            state_sql: &delete_state,
            calls: vec![
                json!({"op": "conversationActions.deleteConversation"}),
                json!({"op": "conversationActions.deleteConversation", "conversationId": 901, "leadId": 701}),
                json!({"op": "conversationActions.deleteConversation", "conversationId": 901, "identityId": 801, "leadId": 701}),
                delete("conversationId", 0),
                delete("leadId", 0),
            ],
        }
        .run(&v3)?,
    );

    Ok(out)
}
