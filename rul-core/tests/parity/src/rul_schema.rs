//! `db_schema_01` / `02` / `03` on the Rul `db` module.
//!
//! Normalisation (the only deviations from the legacy schema, all from the #133 `search_key`
//! ruling): the five key columns appended to `leads` (`name_key`, `company_key`, `status_key`,
//! `owner_key`, `search_key`) and the Rul-only indexes (`idx_leads_name_key`, and the F1 sort indexes
//! `idx_leads_sort_*`, and the #261 foreign-key indexes `idx_rs4_*`) are removed from the Rul answer before it is compared; `indexCount` is reduced
//! by those indexes. Pragmas come from `db.info`
//! and `unicode_lower` is replaced by `util.lower` (same sample, same expected value).

use crate::crm_backend::CrmBackend;
use crate::db_schema::{list_schema_objects, list_table_columns, CORE_TABLES};
use crate::rul_backend::{Rul, RulDb};
use crate::{FixtureCase, FixtureError, FIXTURE_SCHEMA_VERSION};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const SUITE: &str = "db_schema";
const KEY_COLUMNS: [&str; 5] = [
    "name_key",
    "company_key",
    "status_key",
    "owner_key",
    "search_key",
];
const KEY_INDEX: &str = "idx_leads_name_key";
/// Prefix of the RS-V4 F1 sort indexes on `leads` (`db::SORT_INDEXES`).
const SORT_INDEX_PREFIX: &str = "idx_leads_sort_";
/// Prefix of the RS-V4 #261 foreign-key child indexes (`db::FK_INDEXES`).
const RS4_INDEX_PREFIX: &str = "idx_rs4_";

fn core(msg: impl std::fmt::Display) -> FixtureError {
    FixtureError::Core(msg.to_string())
}

fn pragmas(db: &RulDb) -> Result<Value, FixtureError> {
    let info = db.info().map_err(core)?;
    let sample = db.lower("ĐẶNG THÙY TRANG").map_err(core)?;
    let field = |k: &str| info.get(k).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "journalMode": field("journalMode"),
        "foreignKeys": field("foreignKeys"),
        "synchronous": field("synchronous"),
        "unicodeLowerRegistered": sample == "đặng thùy trang",
        "unicodeLowerSample": sample,
    }))
}

fn objects(conn: &Connection, kind: &str) -> Result<Vec<String>, FixtureError> {
    let mut names = list_schema_objects(conn, kind)?;
    if kind == "index" {
        names.retain(|n| {
            n != KEY_INDEX && !n.starts_with(SORT_INDEX_PREFIX) && !n.starts_with(RS4_INDEX_PREFIX)
        });
    }
    Ok(names)
}

fn case_01(rul: &Rul) -> Result<FixtureCase, FixtureError> {
    let (_guard, db) = rul.new_db()?;
    let conn = Connection::open(db.path())?;
    let tables = objects(&conn, "table")?;
    let indexes = objects(&conn, "index")?;
    let triggers = objects(&conn, "trigger")?;
    let mut core_columns: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for table in CORE_TABLES {
        let mut cols = list_table_columns(&conn, table)?;
        if table == "leads" {
            cols.retain(|c| !KEY_COLUMNS.contains(&c.as_str()));
        }
        core_columns.insert(table.to_string(), cols);
    }
    Ok(FixtureCase {
        schema_version: FIXTURE_SCHEMA_VERSION,
        id: "db_schema_01_init_db_pragmas_and_tables".to_string(),
        suite: SUITE.to_string(),
        target_functions: Vec::new(),
        description: String::new(),
        input: json!({ "inspectedCoreTables": CORE_TABLES }),
        expected: json!({
            "pragmas": pragmas(&db)?,
            "tableCount": tables.len(),
            "tables": tables,
            "indexCount": indexes.len(),
            "indexes": indexes,
            "triggerCount": triggers.len(),
            "triggers": triggers,
            "coreColumns": core_columns,
        }),
    })
}

fn case_02(rul: &Rul) -> Result<FixtureCase, FixtureError> {
    let (_guard, mut db) = rul.new_db()?;
    let first = Connection::open(db.path())?;
    first.execute(
        "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
         VALUES (1, 'Nguyễn Bảo Ngọc', 'Công ty Minh Khang', 'new', 12000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'ngoc@minhkhang.vn', '0901234567', 'VND')",
        [],
    )?;
    let tables_first = objects(&first, "table")?;
    let indexes_first = objects(&first, "index")?;
    let triggers_first = objects(&first, "trigger")?;
    let count_first: i64 = first.query_row("SELECT COUNT(*) FROM leads", [], |r| r.get(0))?;
    drop(first);

    db.reopen().map_err(core)?;
    let second = Connection::open(db.path())?;
    let tables_second = objects(&second, "table")?;
    let indexes_second = objects(&second, "index")?;
    let triggers_second = objects(&second, "trigger")?;
    let count_second: i64 = second.query_row("SELECT COUNT(*) FROM leads", [], |r| r.get(0))?;
    let name: String = second.query_row("SELECT name FROM leads WHERE id = 1", [], |r| r.get(0))?;
    Ok(FixtureCase {
        schema_version: FIXTURE_SCHEMA_VERSION,
        id: "db_schema_02_init_db_migration_idempotent".to_string(),
        suite: SUITE.to_string(),
        target_functions: Vec::new(),
        description: String::new(),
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
            "pragmasAfterSecondInit": pragmas(&db)?,
            "leadCountFirst": count_first,
            "leadCountSecond": count_second,
            "preservedLeadName": name,
        }),
    })
}

/// A Zalo inbound text message of `db_schema_03` (same field values as the legacy scenario).
fn zalo_text(provider_message_id: &str, ts: &str, ingested: &str, text: &str) -> Value {
    json!({
        "channel": "zalo",
        "providerAccountKey": "zalo-acc-01",
        "accountDisplayName": "Sale 01",
        "participant": {
            "identityNamespace": "zalo_uid",
            "externalId": "zuid-minh-01",
            "displayName": "Trần Văn Minh",
            "leadId": 101,
        },
        "senderIsParticipant": true,
        "externalThreadId": "zuid-minh-01",
        "kind": "direct",
        "direction": "inbound",
        "providerMessageId": provider_message_id,
        "contentType": "text",
        "textContent": text,
        "contentJson": json!({ "text": text }).to_string(),
        "providerTimestamp": ts,
        "ingestedAt": ingested,
        "status": "received",
    })
}

fn id_of(v: &Value, key: &str) -> Result<i64, FixtureError> {
    v.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| core(format!("conv.apply: missing {key} in {v}")))
}

fn dup_of(v: &Value) -> bool {
    v.get("duplicate").and_then(Value::as_bool).unwrap_or(false)
}

fn case_03(rul: &Rul) -> Result<FixtureCase, FixtureError> {
    let (_guard, db) = rul.new_db()?;
    {
        let conn = Connection::open(db.path())?;
        conn.execute(
            "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency)
             VALUES (101, 'Trần Văn Minh', 'Công ty Hòa Bình', 'new', 5000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'minh@hoabinh.vn', '0912345678', 'VND')",
            [],
        )?;
    }
    let msg1 = zalo_text(
        "z-msg-dedupe-01",
        "2026-09-01T10:00:00.000Z",
        "2026-09-01T10:00:01.000Z",
        "Xin chào shop, báo giá giúp mình nhé.",
    );
    let first = db.conv_apply(msg1.clone()).map_err(core)?;
    let count_after_first = db.conv_count().map_err(core)?;
    let duplicate = db.conv_apply(msg1).map_err(core)?;
    let count_after_dup = db.conv_count().map_err(core)?;
    let msg2 = zalo_text(
        "z-msg-dedupe-02",
        "2026-09-01T10:05:00.000Z",
        "2026-09-01T10:05:01.000Z",
        "Mình cần 5 tài khoản cho team sales.",
    );
    let second = db.conv_apply(msg2).map_err(core)?;
    let count_after_second = db.conv_count().map_err(core)?;
    let first_msg = id_of(&first, "messageId")?;
    let first_conv = id_of(&first, "conversationId")?;
    let dup_msg = id_of(&duplicate, "messageId")?;
    let second_conv = id_of(&second, "conversationId")?;
    Ok(FixtureCase {
        schema_version: FIXTURE_SCHEMA_VERSION,
        id: "db_schema_03_apply_message_insert_and_dedupe".to_string(),
        suite: SUITE.to_string(),
        target_functions: Vec::new(),
        description: String::new(),
        input: json!({
            "leadId": 101,
            "providerMessageIds": ["z-msg-dedupe-01", "z-msg-dedupe-01", "z-msg-dedupe-02"],
        }),
        expected: json!({
            "firstApply": {
                "channelAccountId": id_of(&first, "channelAccountId")?,
                "identityId": first.get("identityId").cloned().unwrap_or(Value::Null),
                "conversationId": first_conv,
                "messageId": first_msg,
                "duplicate": dup_of(&first),
                "messageCount": count_after_first,
            },
            "duplicateApply": {
                "channelAccountId": id_of(&duplicate, "channelAccountId")?,
                "identityId": duplicate.get("identityId").cloned().unwrap_or(Value::Null),
                "conversationId": id_of(&duplicate, "conversationId")?,
                "messageId": dup_msg,
                "sameMessageId": dup_msg == first_msg,
                "duplicate": dup_of(&duplicate),
                "messageCount": count_after_dup,
            },
            "secondApply": {
                "conversationId": second_conv,
                "sameConversationId": second_conv == first_conv,
                "messageId": id_of(&second, "messageId")?,
                "duplicate": dup_of(&second),
                "messageCount": count_after_second,
            },
        }),
    })
}

/// The cases ported so far, one result each.
pub fn run_with(rul: &Rul) -> Vec<(&'static str, Result<FixtureCase, FixtureError>)> {
    vec![
        ("01", case_01(rul)),
        ("02", case_02(rul)),
        ("03", case_03(rul)),
    ]
}
