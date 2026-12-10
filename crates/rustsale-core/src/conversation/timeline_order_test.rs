//! Timeline paging order, as documented in `docs/v3/core-api.md`.

use super::commands_test::{direct_message, ServiceHarness};
use super::types::Channel;
use crate::db::open_db_connection;

/// The order v2 relies on: a page is oldest first, `next_cursor` is its oldest message and
/// is only present when the page is full; the next page holds the messages before it.
#[test]
fn a_page_is_oldest_first_and_the_cursor_is_its_oldest_message() {
    let harness = ServiceHarness::new();
    let mut conversation_id = 0;
    for (index, at) in ["10:00", "10:01", "10:02", "10:03", "10:04"]
        .iter()
        .enumerate()
    {
        let mut message = direct_message("imei-order", &format!("m-{index}"));
        message.provider_timestamp = Some(format!("2026-07-31T{at}:00.000Z"));
        conversation_id = harness
            .repository
            .apply_normalized_message(&message)
            .unwrap()
            .conversation_id;
    }

    let first = harness
        .service
        .get_conversation_timeline(conversation_id, None, 2)
        .unwrap();
    let texts: Vec<_> = first.items.iter().map(|m| m.occurred_at.clone()).collect();
    assert_eq!(
        texts,
        ["2026-07-31T10:03:00.000Z", "2026-07-31T10:04:00.000Z"]
    );
    let cursor = first.next_cursor.expect("a full page has a cursor");
    assert_eq!(cursor.message_id, first.items[0].id);
    assert_eq!(cursor.occurred_at, first.items[0].occurred_at);

    let second = harness
        .service
        .get_conversation_timeline(conversation_id, Some(&cursor), 2)
        .unwrap();
    assert_eq!(second.items[0].occurred_at, "2026-07-31T10:01:00.000Z");
    assert_eq!(second.items[1].occurred_at, "2026-07-31T10:02:00.000Z");

    let last = harness
        .service
        .get_conversation_timeline(conversation_id, second.next_cursor.as_ref(), 2)
        .unwrap();
    assert_eq!(last.items.len(), 1);
    assert_eq!(last.items[0].occurred_at, "2026-07-31T10:00:00.000Z");
    assert!(last.next_cursor.is_none());
}

/// Regression test for RS-V4 #151 (Alice QA #138): a stored message containing invalid UTF-8
/// (CESU-8 lone surrogate bytes `ED A0 BD`, stored either as a SQLite BLOB `X'…EDA0BD…'` or as
/// invalid-UTF-8 TEXT `CAST(X'…EDA0BD…' AS TEXT)`) must only flag that broken message instead of
/// failing the whole thread, inbox preview, reply hydration, or pinned list.
#[test]
fn timeline_and_inbox_flag_lone_surrogate_message_without_failing_thread() {
    let harness = ServiceHarness::new();
    let mut ids = Vec::new();
    let mut conversation_id = 0;

    for (index, (at, text)) in [
        ("10:00", "Tin hop le truoc"),
        ("10:01", "placeholder-blob"),
        ("10:02", "Tin hop le sau"),
        ("10:03", "placeholder-text"),
    ]
    .iter()
    .enumerate()
    {
        let mut message = direct_message("imei-surrogate", &format!("m-sur-{index}"));
        message.provider_timestamp = Some(format!("2026-07-31T{at}:00.000Z"));
        message.text_content = Some((*text).to_string());
        let applied = harness
            .repository
            .apply_normalized_message(&message)
            .unwrap();
        conversation_id = applied.conversation_id;
        ids.push(applied.message_id);
    }

    let conn = open_db_connection(harness.path.to_str().unwrap()).unwrap();
    // Link the participant to a lead so contact_timeline and linked inbox preview are exercised too.
    conn.execute(
        "INSERT INTO leads (id, name, phone) VALUES (77, 'Khach Surrogate', '0901234567')",
        [],
    )
    .unwrap();
    let identity_id: i64 = conn
        .query_row(
            "SELECT identity_id FROM conversation_participants WHERE conversation_id = ?1 LIMIT 1",
            [conversation_id],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute(
        "UPDATE channel_identities SET lead_id = 77 WHERE id = ?1",
        [identity_id],
    )
    .unwrap();

    // Alice's exact repro:
    // 1) raw SQLite BLOB literal `X'...EDA0BD...'` in text_content
    conn.execute(
        "UPDATE messages SET text_content = X'686920EDA0BD20626164' WHERE id = ?1",
        [ids[1]],
    )
    .unwrap();
    // 2) invalid UTF-8 TEXT `CAST(X'...EDA0BD...' AS TEXT)` on the newest message (also hits inbox preview)
    conn.execute(
        "UPDATE messages SET text_content = CAST(X'7465787420EDA0BD' AS TEXT) WHERE id = ?1",
        [ids[3]],
    )
    .unwrap();
    // Make good message #2 reply to the corrupted BLOB message #1 to verify reply hydration.
    conn.execute(
        "UPDATE messages SET reply_to_message_id = ?1 WHERE id = ?2",
        [ids[1], ids[2]],
    )
    .unwrap();

    // Pin the broken message too so pinned message queries are covered.
    let pinned = harness
        .repository
        .pin_message(conversation_id, ids[1], Some("tester"))
        .unwrap();
    assert!(pinned
        .message_text
        .as_deref()
        .is_some_and(|t| t.contains('\u{FFFD}')));

    // 1) Conversation timeline opens normally; only the two broken messages are flagged.
    let page = harness
        .service
        .get_conversation_timeline(conversation_id, None, 50)
        .unwrap();
    assert_eq!(page.items.len(), 4);
    assert_eq!(
        page.items[0].text_content.as_deref(),
        Some("Tin hop le truoc")
    );
    assert_eq!(page.items[0].error_message, None);

    assert_eq!(
        page.items[1].text_content.as_deref(),
        Some("hi \u{FFFD}\u{FFFD}\u{FFFD} bad")
    );
    assert_eq!(page.items[1].error_message.as_deref(), Some("invalid_utf8"));

    assert_eq!(
        page.items[2].text_content.as_deref(),
        Some("Tin hop le sau")
    );
    assert_eq!(page.items[2].error_message, None);
    assert_eq!(
        page.items[2]
            .reply_target
            .as_ref()
            .and_then(|r| r.text_content.as_deref()),
        Some("hi \u{FFFD}\u{FFFD}\u{FFFD} bad")
    );

    assert_eq!(
        page.items[3].text_content.as_deref(),
        Some("text \u{FFFD}\u{FFFD}\u{FFFD}")
    );
    assert_eq!(page.items[3].error_message.as_deref(), Some("invalid_utf8"));

    // 2) Contact timeline and identity timeline also succeed with the same isolation.
    let contact_page = harness
        .service
        .get_contact_timeline(77, &[Channel::Zalo], None, 50)
        .unwrap();
    assert_eq!(contact_page.items.len(), 4);
    assert_eq!(
        contact_page.items[0].text_content.as_deref(),
        Some("Tin hop le truoc")
    );

    let identity_page = harness
        .service
        .get_identity_timeline(identity_id, None, 50)
        .unwrap();
    assert_eq!(identity_page.items.len(), 4);

    // 3) Inbox preview succeeds even though the newest message has invalid UTF-8 TEXT.
    let inbox = harness.repository.get_conversation_inbox().unwrap();
    let item = inbox
        .iter()
        .find(|i| i.lead_id == Some(77))
        .expect("lead inbox item must be present");
    assert_eq!(
        item.last_message_preview.as_deref(),
        Some("text \u{FFFD}\u{FFFD}\u{FFFD}")
    );

    // 4) Pinned messages list succeeds.
    let pins = harness
        .repository
        .list_pinned_messages(conversation_id)
        .unwrap();
    assert_eq!(pins.len(), 1);
    assert_eq!(
        pins[0].message_text.as_deref(),
        Some("hi \u{FFFD}\u{FFFD}\u{FFFD} bad")
    );
}

/// Regression test for RS-V4 #151: if a single stored row is completely unparseable (e.g. an
/// invalid status enum), timeline loading skips only that row and keeps pagination working.
#[test]
fn timeline_skips_unparseable_row_without_failing_rest_of_thread() {
    let harness = ServiceHarness::new();
    let mut ids = Vec::new();
    let mut conversation_id = 0;

    for (index, at) in ["10:00", "10:01", "10:02"].iter().enumerate() {
        let mut message = direct_message("imei-corrupt-row", &format!("m-row-{index}"));
        message.provider_timestamp = Some(format!("2026-07-31T{at}:00.000Z"));
        message.text_content = Some(format!("good-{index}"));
        let applied = harness
            .repository
            .apply_normalized_message(&message)
            .unwrap();
        conversation_id = applied.conversation_id;
        ids.push(applied.message_id);
    }

    let conn = open_db_connection(harness.path.to_str().unwrap()).unwrap();
    conn.execute(
        "UPDATE messages SET status = 'corrupt_status' WHERE id = ?1",
        [ids[1]],
    )
    .unwrap();

    // Full page skips only the corrupt middle row and returns both good messages in order.
    let all = harness
        .service
        .get_conversation_timeline(conversation_id, None, 50)
        .unwrap();
    let texts: Vec<_> = all
        .items
        .iter()
        .filter_map(|m| m.text_content.as_deref())
        .collect();
    assert_eq!(texts, ["good-0", "good-2"]);

    // Paging with limit=2 across the skipped middle row still advances to the oldest page.
    let page1 = harness
        .service
        .get_conversation_timeline(conversation_id, None, 2)
        .unwrap();
    assert_eq!(page1.items.len(), 1);
    assert_eq!(page1.items[0].text_content.as_deref(), Some("good-2"));
    let cursor = page1
        .next_cursor
        .expect("cursor must still advance past the skipped row");

    let page2 = harness
        .service
        .get_conversation_timeline(conversation_id, Some(&cursor), 2)
        .unwrap();
    assert_eq!(page2.items.len(), 1);
    assert_eq!(page2.items[0].text_content.as_deref(), Some("good-0"));
    assert!(page2.next_cursor.is_none());
}
