//! Suite 3: Basic CRM contact (lead) queries — list, search, create, update,
//! filter, sort, and cursor pagination against `crates/rustsale-core`.

use crate::{is_valid_rfc3339, FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION};
use rusqlite::Connection;
use rustsale_core::commands::{
    add_lead_with_currency_internal, get_lead_details_internal, get_leads_internal,
    update_lead_status_internal, update_lead_with_currency_internal, validate_currency,
};
use rustsale_core::models::Lead;
use rustsale_core::paging::leads::{
    get_lead_owners, get_leads_page_internal, LeadQuery, LeadSort, ZaloFilter,
};
use rustsale_core::paging::like_pattern;
use serde_json::{json, Value};

const SUITE: &str = "crm_contacts";

fn lead_snapshot(lead: &Lead, include_exact_last_activity: bool) -> Value {
    let mut obj = json!({
        "id": lead.id,
        "name": lead.name,
        "company": lead.company,
        "status": lead.status,
        "value": lead.value,
        "owner": lead.owner,
        "email": lead.email,
        "phone": lead.phone,
        "about": lead.about,
        "address": lead.address,
        "hasZalo": lead.has_zalo,
        "zaloReached": lead.zalo_reached,
        "zaloUid": lead.zalo_uid,
        "currency": lead.currency,
        "lastActivityIsValidRfc3339": is_valid_rfc3339(&lead.last_activity),
    });
    if include_exact_last_activity {
        if let Some(map) = obj.as_object_mut() {
            map.insert(
                "lastActivity".to_string(),
                Value::String(lead.last_activity.clone()),
            );
        }
    }
    obj
}

fn seed_crm_directory(conn: &Connection) -> Result<(), FixtureError> {
    // Explicit deterministic last_activity values for reproducible paging/sorting fixtures.
    conn.execute_batch(
        "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, zalo_uid, currency) VALUES
            (1, 'Nguyễn Thị Hồng Nhung', 'Công ty TNHH Ánh Dương', 'new', 15000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'nhung@anhduong.vn', '+84 901 234 567', 'Quan tâm gói CRM 100% nội địa', 'Quận 1, TP.HCM', 1, 0, 'zuid-nhung', 'VND'),
            (2, 'Trần Quốc Bảo', 'Đông Nam Logistics', 'qualified', 2500.0, '2026-09-02T09:30:00Z', 'Minh Trí', 'bao.tran@dongnam.vn', '0912-345-678', 'Khách hàng vip_tier xuất nhập khẩu', 'Quận Hải Châu, Đà Nẵng', 1, 1, 'zuid-bao', 'USD'),
            (3, 'Lê Hoàng Yến', 'Nội Thất Phương Đông', 'proposal', 42000000.0, '2026-09-03T11:15:00Z', '  Lan Anh  ', 'yen@phuongdong.vn', '0084 (98) 765.43.21', 'Đường dẫn mẫu a\\b cần giữ nguyên', 'Quận Cầu Giấy, Hà Nội', 0, 0, NULL, 'VND'),
            (4, 'Phạm Đức Anh', 'Cơ Khí Đại Phát', 'won', 1000.0, '2026-09-04T14:45:00Z', 'Thu Hà', 'anh.pham@daiphat.vn', '035 123 4567', 'Đã ký hợp đồng năm 2026', 'TP. Thủ Đức, TP.HCM', NULL, 0, NULL, 'USD'),
            (5, 'Đặng Thùy Trang', 'Mỹ Phẩm Thiên Nhiên', 'new', 8500000.0, '2026-09-05T16:00:00Z', '', 'trang@thiennhien.vn', '028 3822 1234', NULL, NULL, NULL, 1, NULL, 'VND');",
    )?;
    Ok(())
}

fn leads_page_summary(
    conn: &Connection,
    query: &LeadQuery,
    cursor: Option<&str>,
    limit: u32,
) -> Result<Value, FixtureError> {
    let page = get_leads_page_internal(conn, query, cursor, limit)
        .map_err(|e| FixtureError::Core(e.to_string()))?;
    Ok(json!({
        "total": page.total,
        "nextCursor": page.next_cursor,
        "ids": page.items.iter().filter_map(|l| l.id).collect::<Vec<_>>(),
        "names": page.items.iter().map(|l| l.name.clone()).collect::<Vec<_>>(),
        "currencies": page.items.iter().map(|l| l.currency.clone()).collect::<Vec<_>>(),
        "values": page.items.iter().map(|l| l.value).collect::<Vec<_>>(),
    }))
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();

    // 01: Currency validation
    {
        let inputs: &[Option<&str>] = &[
            None,
            Some(""),
            Some("   "),
            Some("vnd"),
            Some("VND"),
            Some(" usd "),
            Some("USD"),
            Some("EUR"),
            Some("đồng"),
        ];
        let results: Vec<Value> = inputs
            .iter()
            .map(|raw| match validate_currency(*raw) {
                Ok(val) => json!({ "input": raw, "ok": true, "currency": val }),
                Err(err) => json!({ "input": raw, "ok": false, "error": err }),
            })
            .collect();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_01_validate_currency".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec!["rustsale_core::commands::validate_currency".to_string()],
            description:
                "Validates and normalizes VND/USD currency inputs and rejects unsupported codes."
                    .to_string(),
            input: json!({ "currencies": inputs }),
            expected: json!({ "results": results }),
        });
    }

    // 02: List leads & paged query on an empty database
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        let all_leads = get_leads_internal(&conn).map_err(FixtureError::Core)?;
        let paged = leads_page_summary(&conn, &LeadQuery::default(), None, 50)?;
        let owners = get_lead_owners(&conn).map_err(|e| FixtureError::Core(e.to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_02_list_empty_db".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::get_leads_internal".to_string(),
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
                "rustsale_core::paging::leads::get_lead_owners".to_string(),
            ],
            description: "Listing leads, paging, and owners on a fresh empty database return empty collections."
                .to_string(),
            input: json!({ "seededLeads": 0, "limit": 50 }),
            expected: json!({
                "getLeadsCount": all_leads.len(),
                "page": paged,
                "owners": owners,
            }),
        });
    }

    // 03: Create lead with Vietnamese Unicode diacritics & VND
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;
        let id = add_lead_with_currency_internal(
            &mut conn,
            "Nguyễn Thị Hồng Nhung".to_string(),
            "Công ty TNHH Ánh Dương".to_string(),
            "new".to_string(),
            15_000_000.0,
            "Lan Anh".to_string(),
            "nhung@anhduong.vn".to_string(),
            "+84 901 234 567".to_string(),
            Some("Khách hỏi gói quản lý bán hàng đa kênh".to_string()),
            Some("Số 12 Nguyễn Huệ, Quận 1, TP.HCM".to_string()),
            Some("VND".to_string()),
        )
        .map_err(FixtureError::Core)?;
        let created = get_lead_details_internal(&conn, id).map_err(FixtureError::Core)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_03_create_lead_vietnamese_vnd".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::add_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description:
                "Creates a Vietnamese Unicode contact in VND and reads back all persisted fields."
                    .to_string(),
            input: json!({
                "name": "Nguyễn Thị Hồng Nhung",
                "company": "Công ty TNHH Ánh Dương",
                "status": "new",
                "value": 15000000.0,
                "owner": "Lan Anh",
                "email": "nhung@anhduong.vn",
                "phone": "+84 901 234 567",
                "about": "Khách hỏi gói quản lý bán hàng đa kênh",
                "address": "Số 12 Nguyễn Huệ, Quận 1, TP.HCM",
                "currency": "VND",
            }),
            expected: json!({
                "createdId": id,
                "lead": lead_snapshot(&created, false),
            }),
        });
    }

    // 04: Create leads with lowercase "usd" (normalized to "USD") and None (defaults to "VND")
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;
        let usd_id = add_lead_with_currency_internal(
            &mut conn,
            "Trần Quốc Bảo".to_string(),
            "Đông Nam Logistics".to_string(),
            "qualified".to_string(),
            2500.0,
            "Minh Trí".to_string(),
            "bao@dongnam.vn".to_string(),
            "0912-345-678".to_string(),
            None,
            None,
            Some("usd".to_string()),
        )
        .map_err(FixtureError::Core)?;
        let default_id = add_lead_with_currency_internal(
            &mut conn,
            "Phạm Thu Trang".to_string(),
            "Cửa Hàng Hoa Tươi".to_string(),
            "new".to_string(),
            5_000_000.0,
            "Lan Anh".to_string(),
            "trang@hoatuoi.vn".to_string(),
            "0909 111 222".to_string(),
            None,
            None,
            None,
        )
        .map_err(FixtureError::Core)?;
        let usd_lead = get_lead_details_internal(&conn, usd_id).map_err(FixtureError::Core)?;
        let default_lead =
            get_lead_details_internal(&conn, default_id).map_err(FixtureError::Core)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_04_create_lead_usd_and_default_currency".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::add_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description: "Lowercase 'usd' normalizes to 'USD' and omitted currency defaults to 'VND'."
                .to_string(),
            input: json!({
                "usdLead": { "name": "Trần Quốc Bảo", "value": 2500.0, "currency": "usd" },
                "defaultLead": { "name": "Phạm Thu Trang", "value": 5000000.0, "currency": Value::Null },
            }),
            expected: json!({
                "usdLead": lead_snapshot(&usd_lead, false),
                "defaultLead": lead_snapshot(&default_lead, false),
            }),
        });
    }

    // 05: Create lead with empty strings and None optional fields
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;
        let id = add_lead_with_currency_internal(
            &mut conn,
            String::new(),
            String::new(),
            "new".to_string(),
            0.0,
            String::new(),
            String::new(),
            String::new(),
            None,
            None,
            Some(String::new()),
        )
        .map_err(FixtureError::Core)?;
        let created = get_lead_details_internal(&conn, id).map_err(FixtureError::Core)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_05_create_lead_empty_optional_fields".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::add_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description: "Blank optional fields and empty currency string are accepted and default currency to 'VND'."
                .to_string(),
            input: json!({
                "name": "",
                "company": "",
                "status": "new",
                "value": 0.0,
                "owner": "",
                "email": "",
                "phone": "",
                "about": Value::Null,
                "address": Value::Null,
                "currency": "",
            }),
            expected: json!({
                "createdId": id,
                "lead": lead_snapshot(&created, false),
            }),
        });
    }

    // 06: Create lead with invalid currency fails and leaves DB untouched
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;
        let err = add_lead_with_currency_internal(
            &mut conn,
            "Khách Lỗi Tiền Tệ".to_string(),
            "Công ty X".to_string(),
            "new".to_string(),
            100.0,
            "Lan Anh".to_string(),
            "x@example.test".to_string(),
            "0901234567".to_string(),
            None,
            None,
            Some("EUR".to_string()),
        )
        .err()
        .ok_or_else(|| FixtureError::Core("expected invalid currency error".to_string()))?;
        let count_after = get_leads_internal(&conn).map_err(FixtureError::Core)?.len();
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_06_create_lead_invalid_currency_error".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::add_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_leads_internal".to_string(),
            ],
            description:
                "Rejects unsupported currency 'EUR' on lead creation without inserting any row."
                    .to_string(),
            input: json!({ "currency": "EUR" }),
            expected: json!({
                "ok": false,
                "error": err,
                "leadCountAfter": count_after,
            }),
        });
    }

    // 07: Get lead details on missing ID returns error
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        let err = get_lead_details_internal(&conn, 99999)
            .err()
            .ok_or_else(|| FixtureError::Core("expected missing lead error".to_string()))?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_07_get_lead_details_not_found".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description: "Fetching details for a non-existent lead ID returns a database query error."
                .to_string(),
            input: json!({ "leadId": 99999 }),
            expected: json!({ "ok": false, "error": err }),
        });
    }

    // 08: Update lead with Vietnamese Unicode fields and VND -> USD conversion
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_crm_directory(&conn)?;
        update_lead_with_currency_internal(
            &conn,
            1,
            "Nguyễn Thị Hồng Nhung (VIP)".to_string(),
            "Tập đoàn Ánh Dương".to_string(),
            "proposal".to_string(),
            1200.0,
            "Minh Trí".to_string(),
            "vip.nhung@anhduong.vn".to_string(),
            "0901234567".to_string(),
            Some("Chuyển sang báo giá USD".to_string()),
            Some("Quận 3, TP.HCM".to_string()),
            Some("USD".to_string()),
        )
        .map_err(FixtureError::Core)?;
        let updated = get_lead_details_internal(&conn, 1).map_err(FixtureError::Core)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_08_update_lead_vietnamese_and_currency".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::update_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description: "Updates all editable contact fields including Vietnamese Unicode text and changes currency from VND to USD."
                .to_string(),
            input: json!({
                "id": 1,
                "name": "Nguyễn Thị Hồng Nhung (VIP)",
                "company": "Tập đoàn Ánh Dương",
                "status": "proposal",
                "value": 1200.0,
                "owner": "Minh Trí",
                "email": "vip.nhung@anhduong.vn",
                "phone": "0901234567",
                "about": "Chuyển sang báo giá USD",
                "address": "Quận 3, TP.HCM",
                "currency": "USD",
            }),
            expected: json!({
                "ok": true,
                "lead": lead_snapshot(&updated, true),
            }),
        });
    }

    // 09: Update lead with currency=None preserves existing USD currency
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_crm_directory(&conn)?;
        update_lead_with_currency_internal(
            &conn,
            2,
            "Trần Quốc Bảo (Đã cập nhật)".to_string(),
            "Đông Nam Logistics".to_string(),
            "won".to_string(),
            3000.0,
            "Minh Trí".to_string(),
            "bao.tran@dongnam.vn".to_string(),
            "0912-345-678".to_string(),
            Some("Giữ nguyên tiền tệ USD khi currency=None".to_string()),
            Some("Quận Hải Châu, Đà Nẵng".to_string()),
            None,
        )
        .map_err(FixtureError::Core)?;
        let updated = get_lead_details_internal(&conn, 2).map_err(FixtureError::Core)?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_09_update_lead_preserve_currency_on_none".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::update_lead_with_currency_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description:
                "Passing currency=None during update preserves the lead's existing 'USD' currency."
                    .to_string(),
            input: json!({
                "id": 2,
                "name": "Trần Quốc Bảo (Đã cập nhật)",
                "status": "won",
                "value": 3000.0,
                "currency": Value::Null,
            }),
            expected: json!({
                "ok": true,
                "lead": lead_snapshot(&updated, true),
            }),
        });
    }

    // 10: Update lead error cases — missing ID and invalid currency
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_crm_directory(&conn)?;
        let err_missing = update_lead_with_currency_internal(
            &conn,
            99999,
            "Ghost".to_string(),
            "None".to_string(),
            "new".to_string(),
            0.0,
            "Owner".to_string(),
            "".to_string(),
            "".to_string(),
            None,
            None,
            Some("VND".to_string()),
        )
        .err()
        .ok_or_else(|| FixtureError::Core("expected not-found error on update".to_string()))?;
        let err_currency = update_lead_with_currency_internal(
            &conn,
            1,
            "Nguyễn Thị Hồng Nhung".to_string(),
            "Công ty TNHH Ánh Dương".to_string(),
            "new".to_string(),
            100.0,
            "Lan Anh".to_string(),
            "nhung@anhduong.vn".to_string(),
            "+84 901 234 567".to_string(),
            None,
            None,
            Some("BTC".to_string()),
        )
        .err()
        .ok_or_else(|| {
            FixtureError::Core("expected invalid currency error on update".to_string())
        })?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_10_update_lead_errors".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::update_lead_with_currency_internal".to_string(),
            ],
            description: "Updating a missing lead ID returns 'lead 99999 not found'; invalid currency 'BTC' is rejected."
                .to_string(),
            input: json!({
                "missingId": 99999,
                "invalidCurrency": "BTC",
            }),
            expected: json!({
                "missingLeadError": err_missing,
                "invalidCurrencyError": err_currency,
            }),
        });
    }

    // 11: Update lead status (valid & missing ID)
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_crm_directory(&conn)?;
        update_lead_status_internal(&conn, 1, "qualified".to_string())
            .map_err(FixtureError::Core)?;
        let updated = get_lead_details_internal(&conn, 1).map_err(FixtureError::Core)?;
        let missing_err = update_lead_status_internal(&conn, 99999, "won".to_string())
            .err()
            .ok_or_else(|| {
                FixtureError::Core("expected not-found error on status update".to_string())
            })?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_11_update_lead_status".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::update_lead_status_internal".to_string(),
                "rustsale_core::commands::get_lead_details_internal".to_string(),
            ],
            description:
                "Updates pipeline status for an existing lead and rejects unknown lead IDs."
                    .to_string(),
            input: json!({
                "valid": { "id": 1, "status": "qualified" },
                "missing": { "id": 99999, "status": "won" },
            }),
            expected: json!({
                "updatedStatus": updated.status,
                "missingError": missing_err,
            }),
        });
    }

    // Shared seeded DB for read-only search/filter/sort/paging cases 12..18
    let (_read_db, conn) = TempCoreDb::new()?;
    seed_crm_directory(&conn)?;

    // 12: Vietnamese Unicode case-insensitive search via registered unicode_lower()
    {
        let queries = ["NGUYỄN", "ánh dương", "ĐÔNG NAM", "đặng thùy"];
        let mut results = Vec::new();
        for term in queries {
            let page = leads_page_summary(
                &conn,
                &LeadQuery {
                    search: Some(term.to_string()),
                    ..LeadQuery::default()
                },
                None,
                50,
            )?;
            results.push(json!({ "search": term, "page": page }));
        }
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_12_search_vietnamese_case_insensitive".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
                "rustsale_core::db::register_sql_functions".to_string(),
            ],
            description: "Unicode case-insensitive search across Vietnamese diacritics (Đ/đ, Ễ/ễ, Á/á) using SQL unicode_lower()."
                .to_string(),
            input: json!({ "queries": queries }),
            expected: json!({ "results": results }),
        });
    }

    // 13: Search by phone substring and email domain
    {
        let by_phone = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("901 234".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let by_email = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("@dongnam.vn".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let by_owner = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("THU HÀ".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_13_search_phone_email_owner".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string()
            ],
            description: "Search matches substrings across phone, email, and owner columns."
                .to_string(),
            input: json!({
                "byPhone": "901 234",
                "byEmail": "@dongnam.vn",
                "byOwner": "THU HÀ",
            }),
            expected: json!({
                "byPhone": by_phone,
                "byEmail": by_email,
                "byOwner": by_owner,
            }),
        });
    }

    // 14: SQL LIKE metacharacter escaping (% _ \) via like_pattern
    {
        let raw_patterns = ["100%", "vip_tier", "a\\b", "  ÁNH_DƯƠNG%  "];
        let escaped: Vec<Value> = raw_patterns
            .iter()
            .map(|p| json!({ "raw": p, "escaped": like_pattern(p) }))
            .collect();
        let search_percent = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("%".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let search_underscore = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("_".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_14_search_like_metacharacters_escaped".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::like_pattern".to_string(),
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
            ],
            description: "LIKE wildcards (%, _, \\) are escaped so searching '%' or '_' does not match every row."
                .to_string(),
            input: json!({
                "rawPatterns": raw_patterns,
                "searchPercent": "%",
                "searchUnderscore": "_",
            }),
            expected: json!({
                "escapedPatterns": escaped,
                "searchPercent": search_percent,
                "searchUnderscore": search_underscore,
            }),
        });
    }

    // 15: Empty search, whitespace-only search, and no-match search
    {
        let empty = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some(String::new()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let whitespace = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("   \t ".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let no_match = leads_page_summary(
            &conn,
            &LeadQuery {
                search: Some("không có khách hàng này 999".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_15_search_empty_whitespace_and_no_match".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
            ],
            description: "Empty and whitespace-only searches return all rows; unmatched Vietnamese query returns total=0."
                .to_string(),
            input: json!({
                "empty": "",
                "whitespace": "   \t ",
                "noMatch": "không có khách hàng này 999",
            }),
            expected: json!({
                "empty": empty,
                "whitespace": whitespace,
                "noMatch": no_match,
            }),
        });
    }

    // 16: Filter by status, trimmed owner, and VND/USD normalized value range
    {
        let by_status = leads_page_summary(
            &conn,
            &LeadQuery {
                status: Some("new".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        // Note: lead 3 has owner "  Lan Anh  ", which trim(owner) matches "Lan Anh"
        let by_owner = leads_page_summary(
            &conn,
            &LeadQuery {
                owner: Some(" Lan Anh ".to_string()),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        // Exchange rate is 25,400 VND/USD:
        // Lead 1: 15M VND, Lead 2: 2500 USD = 63.5M VND, Lead 3: 42M VND,
        // Lead 4: 1000 USD = 25.4M VND, Lead 5: 8.5M VND.
        // Filter 20M..=50M VND should return Lead 3 (42M) and Lead 4 (25.4M)!
        let by_value_range = leads_page_summary(
            &conn,
            &LeadQuery {
                min_value: Some(20_000_000.0),
                max_value: Some(50_000_000.0),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_16_filter_status_owner_and_value_vnd_usd".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
            ],
            description: "Filters by exact status, trimmed owner name, and multi-currency min/max value converted at 25,400 VND/USD."
                .to_string(),
            input: json!({
                "status": "new",
                "owner": " Lan Anh ",
                "valueRangeVnd": { "min": 20000000.0, "max": 50000000.0, "usdVndRate": 25400.0 },
            }),
            expected: json!({
                "byStatus": by_status,
                "byOwner": by_owner,
                "byValueRange": by_value_range,
            }),
        });
    }

    // 17: Filter by Zalo verification state and zalo_reached flag
    {
        let verified = leads_page_summary(
            &conn,
            &LeadQuery {
                zalo: Some(ZaloFilter::Verified),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let no_zalo = leads_page_summary(
            &conn,
            &LeadQuery {
                zalo: Some(ZaloFilter::NoZalo),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let unchecked = leads_page_summary(
            &conn,
            &LeadQuery {
                zalo: Some(ZaloFilter::Unchecked),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let reached_true = leads_page_summary(
            &conn,
            &LeadQuery {
                zalo_reached: Some(true),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        let reached_false = leads_page_summary(
            &conn,
            &LeadQuery {
                zalo_reached: Some(false),
                ..LeadQuery::default()
            },
            None,
            50,
        )?;
        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_17_filter_zalo_state_and_reached".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
            ],
            description: "Filters contacts by ZaloFilter (Verified, NoZalo, Unchecked) and zalo_reached boolean."
                .to_string(),
            input: json!({
                "zaloFilters": ["verified", "noZalo", "unchecked"],
                "zaloReached": [true, false],
            }),
            expected: json!({
                "verified": verified,
                "noZalo": no_zalo,
                "unchecked": unchecked,
                "reachedTrue": reached_true,
                "reachedFalse": reached_false,
            }),
        });
    }

    // 18: Sort by Name/Value, keyset cursor pagination, mismatched cursor error, and get_lead_owners
    {
        let sort_name_asc = LeadQuery {
            sort: LeadSort::Name,
            descending: false,
            ..LeadQuery::default()
        };
        let p1 = get_leads_page_internal(&conn, &sort_name_asc, None, 2)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        let p2 = get_leads_page_internal(&conn, &sort_name_asc, p1.next_cursor.as_deref(), 2)
            .map_err(|e| FixtureError::Core(e.to_string()))?;
        let p3 = get_leads_page_internal(&conn, &sort_name_asc, p2.next_cursor.as_deref(), 2)
            .map_err(|e| FixtureError::Core(e.to_string()))?;

        // Cursor created for Name:asc must be rejected when passed to Value:desc
        let sort_value_desc = LeadQuery {
            sort: LeadSort::Value,
            descending: true,
            ..LeadQuery::default()
        };
        let value_desc_page = leads_page_summary(&conn, &sort_value_desc, None, 50)?;
        let mismatched_cursor_err =
            get_leads_page_internal(&conn, &sort_value_desc, p1.next_cursor.as_deref(), 2)
                .err()
                .map(|e| e.to_string())
                .ok_or_else(|| {
                    FixtureError::Core("expected InvalidCursor for mismatched sort tag".to_string())
                })?;
        let owners = get_lead_owners(&conn).map_err(|e| FixtureError::Core(e.to_string()))?;

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_contacts_18_sort_cursor_pagination_and_owners".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::paging::leads::get_leads_page_internal".to_string(),
                "rustsale_core::paging::leads::get_lead_owners".to_string(),
            ],
            description: "Keyset cursor pagination sorted by Vietnamese Name (limit=2), raw Value desc, mismatched cursor rejection, and distinct sorted owners."
                .to_string(),
            input: json!({
                "pagedSort": { "sort": "name", "descending": false, "limit": 2 },
                "valueSort": { "sort": "value", "descending": true, "limit": 50 },
            }),
            expected: json!({
                "page1Ids": p1.items.iter().filter_map(|l| l.id).collect::<Vec<_>>(),
                "page1Names": p1.items.iter().map(|l| l.name.clone()).collect::<Vec<_>>(),
                "page1NextCursor": p1.next_cursor,
                "page2Ids": p2.items.iter().filter_map(|l| l.id).collect::<Vec<_>>(),
                "page2Names": p2.items.iter().map(|l| l.name.clone()).collect::<Vec<_>>(),
                "page2NextCursor": p2.next_cursor,
                "page3Ids": p3.items.iter().filter_map(|l| l.id).collect::<Vec<_>>(),
                "page3Names": p3.items.iter().map(|l| l.name.clone()).collect::<Vec<_>>(),
                "page3NextCursor": p3.next_cursor,
                "total": p1.total,
                "valueDesc": value_desc_page,
                "mismatchedCursorError": mismatched_cursor_err,
                "distinctOwners": owners,
            }),
        });
    }

    Ok(cases)
}
