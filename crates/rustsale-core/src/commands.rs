use crate::conversation::commands::ConversationState;
use crate::host::{AppHandle, FileFilter, PickFileRequest, SaveFileRequest, State};
use crate::models::{
    Activity, Category, Deal, DiscoveredFacebookPage, EmailTemplate, Lead, ManagedFacebookAccount,
    ManagedSmtpAccount, ManagedZaloAccount, SaveFacebookAccountRequest, SmtpServer,
};
use rusqlite::{params_from_iter, types::Value, Connection, OptionalExtension, Row};
use std::collections::HashSet;
use std::sync::Mutex;

pub struct DbState {
    pub conn: Mutex<Connection>,
}

#[derive(Debug, Clone)]
pub struct OutreachLeadQuery {
    pub category_id: Option<i32>,
    pub segmentation: String,
    pub filter_template_id: Option<i32>,
    pub channel: String,
    pub search: Option<String>,
    pub filter_verified_zalo: bool,
    pub filter_unreached: bool,
    pub filter_mobile_only: bool,
}

#[derive(Debug, serde::Serialize)]
pub struct OutreachLeadsPage {
    pub items: Vec<Lead>,
    pub total: i64,
    pub next_cursor: Option<i32>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CurrencySettings {
    pub base_currency: String,
    pub exchange_rate: f64,
}

pub fn validate_currency(currency: Option<&str>) -> Result<String, String> {
    match currency {
        None => Ok("VND".to_string()),
        Some(c) => {
            let trimmed = c.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("VND") {
                Ok("VND".to_string())
            } else if trimmed.eq_ignore_ascii_case("USD") {
                Ok("USD".to_string())
            } else {
                Err(format!(
                    "Invalid currency '{}': RustSale CRM currently only supports 'VND' and 'USD'",
                    trimmed
                ))
            }
        }
    }
}

fn outreach_lead_from_row(row: &Row<'_>) -> rusqlite::Result<Lead> {
    Ok(Lead {
        id: row.get(0)?,
        name: row.get(1)?,
        company: row.get(2)?,
        status: row.get(3)?,
        value: row.get(4)?,
        last_activity: row.get(5)?,
        owner: row.get(6)?,
        email: row.get(7)?,
        phone: row.get(8)?,
        about: row.get(9)?,
        address: row.get(10)?,
        has_zalo: row.get(11)?,
        zalo_reached: row.get(12)?,
        zalo_uid: row.get(13)?,
        zalo_status: row.get(14)?,
        relationship_status: row.get(15)?,
        last_lookup_attempt: row.get(16)?,
        currency: row
            .get::<_, Option<String>>(17)
            .ok()
            .flatten()
            .or(Some("VND".to_string())),
    })
}

fn build_outreach_lead_filter(query: &OutreachLeadQuery) -> Result<(String, Vec<Value>), String> {
    let mut sql = String::from(" FROM leads l WHERE 1 = 1");
    let mut params = Vec::new();

    if !matches!(query.channel.as_str(), "zalo" | "email" | "whatsapp") {
        return Err(format!(
            "Invalid outreach channel '{}': expected zalo, email or whatsapp",
            query.channel
        ));
    }
    // WhatsApp has no outreach-history segmentation; the shared picker hides it.
    if query.channel == "whatsapp" && !matches!(query.segmentation.as_str(), "all" | "") {
        return Err(format!(
            "Invalid segmentation '{}' for the whatsapp channel: only all is supported",
            query.segmentation
        ));
    }

    if let Some(category_id) = query.category_id {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM lead_categories lc WHERE lc.lead_id = l.id AND lc.category_id = ?)",
        );
        params.push(Value::Integer(i64::from(category_id)));
    }

    if let Some(search) = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|search| !search.is_empty())
    {
        let pattern = format!("%{}%", search.to_lowercase());
        sql.push_str(
            " AND (LOWER(l.name) LIKE ? OR LOWER(l.company) LIKE ? OR LOWER(l.email) LIKE ? OR LOWER(l.phone) LIKE ?)",
        );
        for _ in 0..4 {
            params.push(Value::Text(pattern.clone()));
        }
    }

    match query.channel.as_str() {
        "email" => {
            sql.push_str(
                " AND (l.email IS NOT NULL AND TRIM(l.email) != '' AND l.email LIKE '%@%')",
            );
        }
        "whatsapp" => {
            // WhatsApp only needs a phone that is not empty once spaces and control whitespace are
            // removed; no Zalo UID and no has_zalo gate.
            sql.push_str(
                " AND (
                    l.phone IS NOT NULL
                    AND REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), CHAR(9), ''), CHAR(10), ''), CHAR(13), '') != ''
                )",
            );
        }
        _ => {
            sql.push_str(
                " AND (
                (
                    l.zalo_uid IS NOT NULL
                    AND LOWER(TRIM(REPLACE(REPLACE(REPLACE(l.zalo_uid, CHAR(9), ''), CHAR(10), ''), CHAR(13), ''))) NOT IN ('', '0', '-0', '-1', 'null', 'undefined')
                    AND LOWER(TRIM(REPLACE(REPLACE(REPLACE(l.zalo_uid, CHAR(9), ''), CHAR(10), ''), CHAR(13), ''))) GLOB '*[^0]*'
                )
                OR
                (
                    l.phone IS NOT NULL
                    AND (
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '0[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
                        OR
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '0[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][^0-9]*'
                        OR
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '84[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
                        OR
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '84[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][^0-9]*'
                        OR
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '0084[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
                        OR
                        REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(l.phone, ' ', ''), '-', ''), '+', ''), '.', ''), '(', ''), ')', ''), CHAR(9), ''), CHAR(10), '') GLOB '0084[35789][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][^0-9]*'
                    )
                )
            )",
            );
            if query.filter_verified_zalo {
                sql.push_str(" AND l.has_zalo = 1");
            } else {
                sql.push_str(" AND COALESCE(l.has_zalo, 1) != 0");
            }
        }
    }

    if query.filter_unreached && query.channel != "whatsapp" {
        sql.push_str(" AND COALESCE(l.zalo_reached, 0) = 0");
    }
    if query.filter_mobile_only {
        sql.push_str(
            " AND (l.phone LIKE '09%' OR l.phone LIKE '03%' OR l.phone LIKE '07%' OR l.phone LIKE '08%' OR l.phone LIKE '05%')",
        );
    }

    let history_table = match query.channel.as_str() {
        "email" => Some("email_outreach_history"),
        "zalo" => Some("outreach_history"),
        // WhatsApp has no outreach-history segmentation (only "all" reaches this point).
        "whatsapp" => None,
        _ => None,
    };
    // A segmentation that needs history must never build SQL with no table name.
    let history_for_segmentation = || {
        history_table.ok_or_else(|| {
            format!(
                "Invalid segmentation '{}' for the whatsapp channel: only all is supported",
                query.segmentation
            )
        })
    };

    match query.segmentation.as_str() {
        "never_sent" => {
            let table = history_for_segmentation()?;
            if query.channel == "zalo" {
                sql.push_str(" AND COALESCE(l.zalo_reached, 0) = 0");
                sql.push_str(" AND COALESCE(l.zalo_status, '') NOT IN ('BLOCKED_STRANGER', 'VERIFIED_NOT_EXIST', 'NOT_FOUND', 'INVALID_PHONE')");
            }
            sql.push_str(&format!(
                " AND NOT EXISTS (SELECT 1 FROM {table} history WHERE history.lead_id = l.id AND history.status = 'SUCCESS')"
            ));
        }
        "last_failed" => {
            let table = history_for_segmentation()?;
            sql.push_str(&format!(
                " AND (SELECT history.status FROM {table} history WHERE history.lead_id = l.id ORDER BY history.sent_at DESC, history.id DESC LIMIT 1) = 'FAILED'"
            ));
        }
        "template_success" => {
            let table = history_for_segmentation()?;
            let template_id = query
                .filter_template_id
                .ok_or_else(|| "Template ID is required for success filtering".to_string())?;
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM {table} history WHERE history.lead_id = l.id AND history.template_id = ? AND history.status = 'SUCCESS')"
            ));
            params.push(Value::Integer(i64::from(template_id)));
        }
        _ => {}
    }

    Ok((sql, params))
}

pub fn get_outreach_leads_page_internal(
    conn: &Connection,
    query: &OutreachLeadQuery,
    cursor: Option<i32>,
    limit: u32,
) -> Result<OutreachLeadsPage, String> {
    let (filter_sql, filter_params) = build_outreach_lead_filter(query)?;
    let count_sql = format!("SELECT COUNT(*){filter_sql}");
    let total = conn
        .query_row(&count_sql, params_from_iter(filter_params.iter()), |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|error| error.to_string())?;

    let bounded_limit = limit.clamp(1, 200);
    let mut page_sql = format!(
        "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency{filter_sql}"
    );
    let mut page_params = filter_params;
    if let Some(cursor) = cursor {
        page_sql.push_str(" AND l.id < ?");
        page_params.push(Value::Integer(i64::from(cursor)));
    }
    page_sql.push_str(" ORDER BY l.id DESC LIMIT ?");
    page_params.push(Value::Integer(i64::from(bounded_limit + 1)));

    let mut stmt = conn.prepare(&page_sql).map_err(|error| error.to_string())?;
    let rows = stmt
        .query_map(params_from_iter(page_params.iter()), outreach_lead_from_row)
        .map_err(|error| error.to_string())?;
    let mut items = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;

    let has_more = items.len() > bounded_limit as usize;
    if has_more {
        items.pop();
    }
    let next_cursor = if has_more {
        items.last().and_then(|lead| lead.id)
    } else {
        None
    };

    Ok(OutreachLeadsPage {
        items,
        total,
        next_cursor,
    })
}

pub fn resolve_outreach_lead_ids_internal(
    conn: &Connection,
    query: &OutreachLeadQuery,
    excluded_lead_ids: &[i32],
) -> Result<Vec<i32>, String> {
    let (filter_sql, filter_params) = build_outreach_lead_filter(query)?;
    let sql = format!("SELECT l.id{filter_sql} ORDER BY l.id DESC");
    let excluded = excluded_lead_ids.iter().copied().collect::<HashSet<_>>();
    let mut stmt = conn.prepare(&sql).map_err(|error| error.to_string())?;
    let rows = stmt
        .query_map(params_from_iter(filter_params.iter()), |row| {
            row.get::<_, i32>(0)
        })
        .map_err(|error| error.to_string())?;

    rows.filter_map(|row| match row {
        Ok(lead_id) if !excluded.contains(&lead_id) => Some(Ok(lead_id)),
        Ok(_) => None,
        Err(error) => Some(Err(error.to_string())),
    })
    .collect()
}

#[allow(clippy::too_many_arguments)]
pub fn get_outreach_leads_page(
    state: State<DbState>,
    category_id: Option<i32>,
    segmentation: String,
    filter_template_id: Option<i32>,
    channel: String,
    search: Option<String>,
    filter_verified_zalo: bool,
    filter_unreached: bool,
    filter_mobile_only: bool,
    cursor: Option<i32>,
    limit: u32,
) -> Result<OutreachLeadsPage, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|error| format!("Database lock error: {error}"))?;
    let query = OutreachLeadQuery {
        category_id,
        segmentation,
        filter_template_id,
        channel,
        search,
        filter_verified_zalo,
        filter_unreached,
        filter_mobile_only,
    };
    get_outreach_leads_page_internal(&conn, &query, cursor, limit)
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_outreach_lead_ids(
    state: State<DbState>,
    category_id: Option<i32>,
    segmentation: String,
    filter_template_id: Option<i32>,
    channel: String,
    search: Option<String>,
    filter_verified_zalo: bool,
    filter_unreached: bool,
    filter_mobile_only: bool,
    excluded_lead_ids: Vec<i32>,
) -> Result<Vec<i32>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|error| format!("Database lock error: {error}"))?;
    let query = OutreachLeadQuery {
        category_id,
        segmentation,
        filter_template_id,
        channel,
        search,
        filter_verified_zalo,
        filter_unreached,
        filter_mobile_only,
    };
    resolve_outreach_lead_ids_internal(&conn, &query, &excluded_lead_ids)
}

pub fn get_leads(state: State<DbState>) -> Result<Vec<Lead>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_leads_internal(&conn)
}

pub fn get_lead_owners(state: State<DbState>) -> Result<Vec<String>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::paging::leads::get_lead_owners(&conn).map_err(|e| e.to_string())
}

pub fn get_leads_internal(conn: &Connection) -> Result<Vec<Lead>, String> {
    let mut stmt = conn
        .prepare("SELECT id, name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, zalo_uid, zalo_status, relationship_status, last_lookup_attempt, currency FROM leads")
        .map_err(|e| format!("Database query error: {}", e))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(Lead {
                id: Some(row.get(0)?),
                name: row.get(1)?,
                company: row.get(2)?,
                status: row.get(3)?,
                value: row.get(4)?,
                last_activity: row.get(5)?,
                owner: row.get(6)?,
                email: row.get(7)?,
                phone: row.get(8)?,
                about: row.get(9)?,
                address: row.get(10)?,
                has_zalo: row.get(11)?,
                zalo_reached: row.get(12)?,
                zalo_uid: row.get(13)?,
                zalo_status: row.get(14)?,
                relationship_status: row.get(15)?,
                last_lookup_attempt: row.get(16)?,
                currency: row
                    .get::<_, Option<String>>(17)
                    .ok()
                    .flatten()
                    .or(Some("VND".to_string())),
            })
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| format!("Database query error: {}", e))?);
    }
    Ok(result)
}

pub fn get_lead_details(id: i32, state: State<DbState>) -> Result<Lead, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_lead_details_internal(&conn, id)
}

pub fn get_lead_details_internal(conn: &Connection, id: i32) -> Result<Lead, String> {
    conn.query_row(
        "SELECT id, name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, zalo_uid, zalo_status, relationship_status, last_lookup_attempt, currency FROM leads WHERE id = ?1",
        [id],
        |row| {
            Ok(Lead {
                id: Some(row.get(0)?),
                name: row.get(1)?,
                company: row.get(2)?,
                status: row.get(3)?,
                value: row.get(4)?,
                last_activity: row.get(5)?,
                owner: row.get(6)?,
                email: row.get(7)?,
                phone: row.get(8)?,
                about: row.get(9)?,
                address: row.get(10)?,
                has_zalo: row.get(11)?,
                zalo_reached: row.get(12)?,
                zalo_uid: row.get(13)?,
                zalo_status: row.get(14)?,
                relationship_status: row.get(15)?,
                last_lookup_attempt: row.get(16)?,
                currency: row.get::<_, Option<String>>(17).ok().flatten().or(Some("VND".to_string())),
            })
        }
    ).map_err(|e| format!("Database query error: {}", e))
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the existing Tauri add_lead IPC argument contract with optional currency"
)]
pub fn add_lead(
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
    currency: Option<String>,
    state: State<DbState>,
) -> Result<i32, String> {
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    add_lead_with_currency_internal(
        &mut conn, name, company, status, value, owner, email, phone, about, address, currency,
    )
}

#[allow(dead_code)]
#[expect(
    clippy::too_many_arguments,
    reason = "preserve the established CRM helper contract and its audited callers"
)]
pub fn add_lead_internal(
    conn: &mut Connection,
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
) -> Result<i32, String> {
    add_lead_with_currency_internal(
        conn, name, company, status, value, owner, email, phone, about, address, None,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the established CRM helper contract and its audited callers"
)]
pub fn add_lead_with_currency_internal(
    conn: &mut Connection,
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
    currency: Option<String>,
) -> Result<i32, String> {
    let valid_curr = validate_currency(currency.as_deref())?;
    let now: String = conn
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now')", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("Database query error: {}", e))?;
    conn.execute(
        "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone, about, address, has_zalo, zalo_reached, currency) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, 0, ?11)",
        rusqlite::params![name, company, status, value, now, owner, email, phone, about, address, valid_curr],
    ).map_err(|e| format!("Database query error: {}", e))?;
    let last_id = conn.last_insert_rowid() as i32;
    Ok(last_id)
}

pub fn update_lead_status(id: i32, status: String, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_lead_status_internal(&conn, id, status)
}

pub fn update_lead_status_internal(
    conn: &Connection,
    id: i32,
    status: String,
) -> Result<(), String> {
    let changed = conn
        .execute(
            "UPDATE leads SET status = ?1 WHERE id = ?2",
            rusqlite::params![status, id],
        )
        .map_err(|e| format!("Database query error: {}", e))?;
    require_changed(changed, "lead", i64::from(id))
}

pub fn get_deals(state: State<DbState>) -> Result<Vec<Deal>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_deals_internal(&conn)
}

pub fn get_deals_internal(conn: &Connection) -> Result<Vec<Deal>, String> {
    let mut stmt = conn
        .prepare("SELECT id, lead_id, title, value, stage, created_at, currency FROM deals")
        .map_err(|e| format!("Database query error: {}", e))?;

    let rows = stmt
        .query_map([], |row| {
            Ok(Deal {
                id: Some(row.get(0)?),
                lead_id: row.get(1)?,
                title: row.get(2)?,
                value: row.get(3)?,
                stage: row.get(4)?,
                created_at: row.get(5)?,
                currency: row
                    .get::<_, Option<String>>(6)
                    .ok()
                    .flatten()
                    .or(Some("VND".to_string())),
            })
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| format!("Database query error: {}", e))?);
    }
    Ok(result)
}

pub fn update_deal_stage(id: i32, stage: String, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_deal_stage_internal(&conn, id, stage)
}

pub fn update_deal_stage_internal(conn: &Connection, id: i32, stage: String) -> Result<(), String> {
    let changed = conn
        .execute(
            "UPDATE deals SET stage = ?1 WHERE id = ?2",
            rusqlite::params![stage, id],
        )
        .map_err(|e| format!("Database query error: {}", e))?;
    require_changed(changed, "deal", i64::from(id))
}

pub fn create_deal(
    lead_id: i32,
    title: String,
    value: f64,
    stage: String,
    currency: Option<String>,
    state: State<DbState>,
) -> Result<Deal, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    create_deal_internal(&conn, lead_id, title, value, stage, currency)
}

pub fn create_deal_internal(
    conn: &Connection,
    lead_id: i32,
    title: String,
    value: f64,
    stage: String,
    currency: Option<String>,
) -> Result<Deal, String> {
    let valid_curr = validate_currency(currency.as_deref())?;
    let lead_exists = conn
        .query_row("SELECT 1 FROM leads WHERE id = ?1", [lead_id], |_| Ok(()))
        .optional()
        .map_err(|e| format!("Database query error: {}", e))?
        .is_some();
    if !lead_exists {
        return Err(format!("lead {lead_id} not found"));
    }
    let created_at = chrono::Utc::now().to_rfc3339();
    conn.execute(
        "INSERT INTO deals (lead_id, title, value, stage, created_at, currency) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![lead_id, title, value, stage, created_at, valid_curr],
    )
    .map_err(|e| format!("Database query error: {}", e))?;

    let id = conn.last_insert_rowid() as i32;
    Ok(Deal {
        id: Some(id),
        lead_id,
        title,
        value,
        stage,
        created_at,
        currency: Some(valid_curr),
    })
}

pub fn get_currency_settings(state: State<DbState>) -> Result<CurrencySettings, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_currency_settings_internal(&conn)
}

pub fn get_currency_settings_internal(conn: &Connection) -> Result<CurrencySettings, String> {
    let base_currency: String = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = 'base_currency'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "VND".to_string());

    let rate_str: String = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = 'usd_vnd_exchange_rate'",
            [],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "25400".to_string());

    let exchange_rate: f64 = rate_str.parse().unwrap_or(25400.0);

    Ok(CurrencySettings {
        base_currency,
        exchange_rate,
    })
}

pub fn update_currency_settings(
    base_currency: String,
    exchange_rate: f64,
    state: State<DbState>,
) -> Result<CurrencySettings, String> {
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_currency_settings_internal(&mut conn, base_currency, exchange_rate)
}

pub fn update_currency_settings_internal(
    conn: &mut Connection,
    base_currency: String,
    exchange_rate: f64,
) -> Result<CurrencySettings, String> {
    let valid_curr = validate_currency(Some(&base_currency))?;
    if exchange_rate <= 0.0 || exchange_rate.is_nan() || exchange_rate.is_infinite() {
        return Err("Exchange rate must be a positive number".to_string());
    }

    let tx = conn
        .transaction()
        .map_err(|e| format!("Database transaction error: {}", e))?;

    tx.execute(
        "INSERT INTO app_metadata (key, value) VALUES ('base_currency', ?1)
         ON CONFLICT(key) DO UPDATE SET value = ?1",
        rusqlite::params![valid_curr],
    )
    .map_err(|e| format!("Database query error: {}", e))?;

    tx.execute(
        "INSERT INTO app_metadata (key, value) VALUES ('usd_vnd_exchange_rate', ?1)
         ON CONFLICT(key) DO UPDATE SET value = ?1",
        rusqlite::params![exchange_rate.to_string()],
    )
    .map_err(|e| format!("Database query error: {}", e))?;

    tx.commit()
        .map_err(|e| format!("Database commit error: {}", e))?;

    Ok(CurrencySettings {
        base_currency: valid_curr,
        exchange_rate,
    })
}

/// The interface language (`vi` or `en`). Stored as `app_metadata.language`; a missing or unknown
/// value reads as `vi`, the product's default.
pub fn get_language_setting(state: State<DbState>) -> Result<String, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_language_setting_internal(&conn)
}

pub fn get_language_setting_internal(conn: &Connection) -> Result<String, String> {
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = 'language'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Database query error: {}", e))?;
    // A stored value this build does not know reads as the product default instead of failing the
    // settings screen; saving still validates strictly.
    Ok(normalize_language(stored.as_deref())
        .unwrap_or("vi")
        .to_string())
}

pub fn update_language_setting(language: String, state: State<DbState>) -> Result<String, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_language_setting_internal(&conn, &language)
}

pub fn update_language_setting_internal(
    conn: &Connection,
    language: &str,
) -> Result<String, String> {
    let valid = normalize_language(Some(language))?.to_string();
    conn.execute(
        "INSERT INTO app_metadata (key, value) VALUES ('language', ?1)
         ON CONFLICT(key) DO UPDATE SET value = ?1",
        rusqlite::params![valid],
    )
    .map_err(|e| format!("Database query error: {}", e))?;
    Ok(valid)
}

fn normalize_language(value: Option<&str>) -> Result<&'static str, String> {
    match value.map(str::trim) {
        None | Some("") => Ok("vi"),
        Some(v) if v.eq_ignore_ascii_case("vi") => Ok("vi"),
        Some(v) if v.eq_ignore_ascii_case("en") => Ok("en"),
        Some(v) => Err(format!(
            "Invalid language '{v}': RustSale CRM supports 'vi' and 'en'"
        )),
    }
}

pub fn delete_deal(id: i32, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_deal_internal(&conn, id)
}

pub fn delete_deal_internal(conn: &Connection, id: i32) -> Result<(), String> {
    conn.execute("DELETE FROM deals WHERE id = ?1", [id])
        .map_err(|e| format!("Database query error: {}", e))?;
    Ok(())
}

pub fn get_activities(lead_id: i32, state: State<DbState>) -> Result<Vec<Activity>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_activities_internal(&conn, lead_id)
}

pub fn get_activities_internal(conn: &Connection, lead_id: i32) -> Result<Vec<Activity>, String> {
    let mut stmt = conn
        .prepare("SELECT id, lead_id, activity_type, content, created_at, performed_by FROM activities WHERE lead_id = ?1")
        .map_err(|e| format!("Database query error: {}", e))?;

    let rows = stmt
        .query_map([lead_id], |row| {
            Ok(Activity {
                id: Some(row.get(0)?),
                lead_id: row.get(1)?,
                activity_type: row.get(2)?,
                content: row.get(3)?,
                created_at: row.get(4)?,
                performed_by: row.get(5)?,
            })
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| format!("Database query error: {}", e))?);
    }
    Ok(result)
}

pub fn get_recent_activities(
    limit: Option<i32>,
    state: State<DbState>,
) -> Result<Vec<Activity>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    let limit_val = limit.unwrap_or(10);
    let mut stmt = conn
        .prepare("SELECT id, lead_id, activity_type, content, created_at, performed_by FROM activities ORDER BY id DESC LIMIT ?1")
        .map_err(|e| format!("Database query error: {}", e))?;

    let rows = stmt
        .query_map([limit_val], |row| {
            Ok(Activity {
                id: Some(row.get(0)?),
                lead_id: row.get(1)?,
                activity_type: row.get(2)?,
                content: row.get(3)?,
                created_at: row.get(4)?,
                performed_by: row.get(5)?,
            })
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|e| format!("Database query error: {}", e))?);
    }
    Ok(result)
}

pub fn add_activity(
    lead_id: i32,
    activity_type: String,
    content: String,
    performed_by: String,
    state: State<DbState>,
) -> Result<(), String> {
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    add_activity_internal(&mut conn, lead_id, activity_type, content, performed_by)
}

pub fn add_activity_internal(
    conn: &mut Connection,
    lead_id: i32,
    activity_type: String,
    content: String,
    performed_by: String,
) -> Result<(), String> {
    let now: String = conn
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now')", [], |row| {
            row.get(0)
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let tx = conn
        .transaction()
        .map_err(|e| format!("Database transaction error: {}", e))?;
    tx.execute(
        "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![lead_id, activity_type, content, &now, performed_by],
    ).map_err(|e| format!("Database query error: {}", e))?;

    tx.execute(
        "UPDATE leads SET last_activity = ?1 WHERE id = ?2",
        rusqlite::params![&now, lead_id],
    )
    .map_err(|e| format!("Database query error: {}", e))?;

    tx.commit()
        .map_err(|e| format!("Database transaction commit error: {}", e))?;
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the existing Tauri update_lead IPC argument contract with optional currency"
)]
pub fn update_lead(
    id: i32,
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
    currency: Option<String>,
    state: State<DbState>,
) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_lead_with_currency_internal(
        &conn, id, name, company, status, value, owner, email, phone, about, address, currency,
    )
}

#[allow(dead_code)]
#[expect(
    clippy::too_many_arguments,
    reason = "preserve the established CRM helper contract and its audited callers"
)]
pub fn update_lead_internal(
    conn: &Connection,
    id: i32,
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
) -> Result<(), String> {
    let existing_currency: Option<String> = conn
        .query_row("SELECT currency FROM leads WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .ok();
    update_lead_with_currency_internal(
        conn,
        id,
        name,
        company,
        status,
        value,
        owner,
        email,
        phone,
        about,
        address,
        existing_currency,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the established CRM helper contract and its audited callers"
)]
pub fn update_lead_with_currency_internal(
    conn: &Connection,
    id: i32,
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
    currency: Option<String>,
) -> Result<(), String> {
    let valid_curr = if let Some(ref c) = currency {
        validate_currency(Some(c.as_str()))?
    } else {
        conn.query_row("SELECT currency FROM leads WHERE id = ?1", [id], |row| {
            row.get::<_, Option<String>>(0)
        })
        .ok()
        .flatten()
        .unwrap_or_else(|| "VND".to_string())
    };
    let changed = conn.execute(
        "UPDATE leads SET name = ?1, company = ?2, status = ?3, value = ?4, owner = ?5, email = ?6, phone = ?7, about = ?8, address = ?9, currency = ?10 WHERE id = ?11",
        rusqlite::params![name, company, status, value, owner, email, phone, about, address, valid_curr, id],
    ).map_err(|e| format!("Database query error: {}", e))?;
    require_changed(changed, "lead", i64::from(id))
}

pub fn delete_lead(id: i32, state: State<DbState>) -> Result<(), String> {
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_lead_internal(&mut conn, id)
}

/// Deletes a lead with its activities and deals in one transaction. A lead that is not there
/// (never was, or deleted already) is "lead <id> not found", as for every other delete, and the
/// transaction is dropped, so nothing is deleted.
pub fn delete_lead_internal(conn: &mut Connection, id: i32) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|e| format!("Database transaction error: {}", e))?;

    tx.execute("DELETE FROM activities WHERE lead_id = ?1", [id])
        .map_err(|e| format!("Database query error: {}", e))?;

    tx.execute("DELETE FROM deals WHERE lead_id = ?1", [id])
        .map_err(|e| format!("Database query error: {}", e))?;

    let deleted = tx
        .execute("DELETE FROM leads WHERE id = ?1", [id])
        .map_err(|e| format!("Database query error: {}", e))?;
    require_changed(deleted, "lead", i64::from(id))?;

    tx.commit()
        .map_err(|e| format!("Database transaction commit error: {}", e))?;
    Ok(())
}

use crate::google_maps_jobs::commands::{GoogleMapsJobService, GoogleMapsJobState};
use crate::google_maps_jobs::types::{
    CreateScrapeJobRequest, ScrapeJob, ScrapeJobStatus, ScrapeMode,
};

#[derive(Debug, Clone)]
pub struct LegacyGoogleMapsScrapeRequest {
    pub keyword: String,
    pub mode: String,
    pub location: Option<String>,
    pub bbox: Option<[f64; 4]>,
    pub step_km: Option<f64>,
    pub districts: Option<Vec<String>>,
    pub headless: Option<bool>,
}

impl LegacyGoogleMapsScrapeRequest {
    fn into_durable_request(self) -> Result<CreateScrapeJobRequest, String> {
        let mode = match self.mode.trim().to_ascii_lowercase().as_str() {
            "text" | "keyword" => ScrapeMode::Keyword,
            "grid" => ScrapeMode::Grid,
            other => return Err(format!("unsupported Google Maps scrape mode: {other}")),
        };
        Ok(CreateScrapeJobRequest {
            mode,
            keyword: self.keyword,
            location: self.location,
            bbox: self.bbox,
            step_km: self.step_km,
            districts: self.districts.unwrap_or_default(),
            headless: self.headless.unwrap_or(true),
        })
    }
}

pub async fn legacy_start_google_maps_scrape(
    service: &GoogleMapsJobService,
    request: LegacyGoogleMapsScrapeRequest,
) -> Result<ScrapeJob, String> {
    let created = service
        .create_job(request.into_durable_request()?)
        .await
        .map_err(|error| error.to_string())?;
    service
        .resume_job(&created.id)
        .await
        .map_err(|error| error.to_string())
}

pub async fn legacy_stop_google_maps_scrape(
    service: &GoogleMapsJobService,
) -> Result<Option<ScrapeJob>, String> {
    let active = service
        .list_jobs()
        .await
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|job| {
            matches!(
                job.status,
                ScrapeJobStatus::Queued
                    | ScrapeJobStatus::Running
                    | ScrapeJobStatus::Paused
                    | ScrapeJobStatus::PausedRequiresAction
                    | ScrapeJobStatus::PausedLimitReached
                    | ScrapeJobStatus::Interrupted
            )
        });
    match active {
        Some(job) => service
            .cancel_job(&job.id)
            .await
            .map(Some)
            .map_err(|error| error.to_string()),
        None => Ok(None),
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the legacy Google Maps scraper IPC compatibility contract"
)]
pub async fn start_google_maps_scrape(
    state: State<'_, GoogleMapsJobState>,
    keyword: String,
    mode: String,
    location: Option<String>,
    bbox: Option<[f64; 4]>,
    step_km: Option<f64>,
    districts: Option<Vec<String>>,
    headless: Option<bool>,
) -> Result<(), String> {
    legacy_start_google_maps_scrape(
        state.service.as_ref(),
        LegacyGoogleMapsScrapeRequest {
            keyword,
            mode,
            location,
            bbox,
            step_km,
            districts,
            headless,
        },
    )
    .await
    .map(|_| ())
}

pub async fn stop_google_maps_scrape(state: State<'_, GoogleMapsJobState>) -> Result<(), String> {
    legacy_stop_google_maps_scrape(state.service.as_ref())
        .await
        .map(|_| ())
}

pub fn plan_grid_crawl(
    bbox: [f64; 4],
    step_km: f64,
) -> Result<crate::scrapers::grid_planner::GridPlan, String> {
    crate::scrapers::grid_planner::GridPlanner::plan(bbox, step_km, None)
}

pub fn get_preset_provinces() -> Result<serde_json::Value, String> {
    let json_data = serde_json::json!({
        "Thành phố Cần Thơ": { "minLat": 9.9, "maxLat": 10.3, "minLng": 105.3, "maxLng": 105.9 },
        "Thành phố Đà Nẵng": { "minLat": 15.9, "maxLat": 16.3, "minLng": 107.9, "maxLng": 108.3 },
        "Thành phố Hà Nội": { "minLat": 20.58, "maxLat": 21.36, "minLng": 105.28, "maxLng": 106.03 },
        "Thành phố Hải Phòng": { "minLat": 20.68, "maxLat": 21.03, "minLng": 106.52, "maxLng": 106.9 },
        "Thành phố Hồ Chí Minh": { "minLat": 10.37, "maxLat": 11.16, "minLng": 106.36, "maxLng": 107.03 },
        "Thành phố Huế": { "minLat": 15.9949, "maxLat": 17.1109, "minLng": 107.0343, "maxLng": 108.4806 },
        "Tỉnh An Giang": { "minLat": 8.9946, "maxLat": 10.9623, "minLng": 103.0522, "maxLng": 105.5756 },
        "Tỉnh Bà Rịa - Vũng Tàu": { "minLat": 10.3, "maxLat": 10.8, "minLng": 107, "maxLng": 107.6 },
        "Tỉnh Bạc Liêu": { "minLat": 8.2912, "maxLat": 9.6375, "minLng": 105.2324, "maxLng": 106.0553 },
        "Tỉnh Bắc Giang": { "minLat": 21.122, "maxLat": 21.6263, "minLng": 105.8806, "maxLng": 107.0336 },
        "Tỉnh Bắc Kạn": { "minLat": 21.8043, "maxLat": 22.7414, "minLng": 105.4311, "maxLng": 106.247 },
        "Tỉnh Bắc Ninh": { "minLat": 20.9693, "maxLat": 21.6263, "minLng": 105.8806, "maxLng": 107.0336 },
        "Tỉnh Bến Tre": { "minLat": 9.4273, "maxLat": 10.3403, "minLng": 106.0275, "maxLng": 106.9934 },
        "Tỉnh Bình Dương": { "minLat": 10.85, "maxLat": 11.52, "minLng": 106.38, "maxLng": 106.91 },
        "Tỉnh Bình Định": { "minLat": 13.5152, "maxLat": 14.7032, "minLng": 108.6011, "maxLng": 109.5849 },
        "Tỉnh Bình Phước": { "minLat": 11.3016, "maxLat": 12.2985, "minLng": 106.4116, "maxLng": 107.4271 },
        "Tỉnh Bình Thuận": { "minLat": 9.378, "maxLat": 11.5561, "minLng": 107.3942, "maxLng": 109.4019 },
        "Tỉnh Cà Mau": { "minLat": 8.1791, "maxLat": 9.6375, "minLng": 103.4821, "maxLng": 106.0553 },
        "Tỉnh Cao Bằng": { "minLat": 22.3569, "maxLat": 23.1188, "minLng": 105.2667, "maxLng": 106.8376 },
        "Tỉnh Đắk Lắk": { "minLat": 12.1605, "maxLat": 13.6953, "minLng": 107.4842, "maxLng": 109.6665 },
        "Tỉnh Đắk Nông": { "minLat": 11.7489, "maxLat": 12.8125, "minLng": 107.2061, "maxLng": 108.1164 },
        "Tỉnh Điện Biên": { "minLat": 20.8927, "maxLat": 22.5479, "minLng": 102.1439, "maxLng": 103.5988 },
        "Tỉnh Đồng Nai": { "minLat": 10.73, "maxLat": 11.45, "minLng": 106.75, "maxLng": 107.58 },
        "Tỉnh Đồng Tháp": { "minLat": 10.1348, "maxLat": 10.9735, "minLng": 105.1856, "maxLng": 106.9934 },
        "Tỉnh Gia Lai": { "minLat": 12.9962, "maxLat": 14.7032, "minLng": 107.4508, "maxLng": 109.5849 },
        "Tỉnh Hà Giang": { "minLat": 22.1656, "maxLat": 23.3927, "minLng": 104.3343, "maxLng": 105.5741 },
        "Tỉnh Hà Nam": { "minLat": 20.3629, "maxLat": 20.7044, "minLng": 105.769, "maxLng": 106.1832 },
        "Tỉnh Hà Tĩnh": { "minLat": 17.9096, "maxLat": 18.767, "minLng": 105.1035, "maxLng": 106.7537 },
        "Tỉnh Hải Dương": { "minLat": 20.6836, "maxLat": 21.237, "minLng": 106.1242, "maxLng": 106.611 },
        "Tỉnh Hậu Giang": { "minLat": 9.5822, "maxLat": 9.9942, "minLng": 105.3285, "maxLng": 105.8968 },
        "Tỉnh Hoà Bình": { "minLat": 20.3054, "maxLat": 21.1128, "minLng": 104.8365, "maxLng": 105.8571 },
        "Tỉnh Hưng Yên": { "minLat": 20.0772, "maxLat": 21.007, "minLng": 105.8953, "maxLng": 107.1193 },
        "Tỉnh Khánh Hòa": { "minLat": 11.72, "maxLat": 12.87, "minLng": 108.68, "maxLng": 109.35 },
        "Tỉnh Kiên Giang": { "minLat": 9.3, "maxLat": 10.5, "minLng": 103.4, "maxLng": 105.4 },
        "Tỉnh Kon Tum": { "minLat": 13.9217, "maxLat": 15.4176, "minLng": 107.3354, "maxLng": 108.5472 },
        "Tỉnh Lai Châu": { "minLat": 21.6861, "maxLat": 22.8139, "minLng": 102.3205, "maxLng": 103.9858 },
        "Tỉnh Lạng Sơn": { "minLat": 21.3252, "maxLat": 22.4615, "minLng": 106.0954, "maxLng": 107.3641 },
        "Tỉnh Lào Cai": { "minLat": 21.3259, "maxLat": 22.8449, "minLng": 103.5294, "maxLng": 105.1004 },
        "Tỉnh Lâm Đồng": { "minLat": 11.18, "maxLat": 12.3, "minLng": 107.27, "maxLng": 108.78 },
        "Tỉnh Long An": { "minLat": 10.2, "maxLat": 11.03, "minLng": 105.5, "maxLng": 106.68 },
        "Tỉnh Nam Định": { "minLat": 19.49, "maxLat": 20.4992, "minLng": 105.924, "maxLng": 106.9524 },
        "Tỉnh Nghệ An": { "minLat": 18.5521, "maxLat": 20.0024, "minLng": 103.8746, "maxLng": 106.2645 },
        "Tỉnh Ninh Bình": { "minLat": 19.4111, "maxLat": 20.7044, "minLng": 105.5417, "maxLng": 106.9524 },
        "Tỉnh Ninh Thuận": { "minLat": 10.7631, "maxLat": 12.1648, "minLng": 108.5515, "maxLng": 109.5374 },
        "Tỉnh Phú Thọ": { "minLat": 20.3054, "maxLat": 21.7196, "minLng": 104.8143, "maxLng": 105.8571 },
        "Tỉnh Phú Yên": { "minLat": 12.7048, "maxLat": 13.6953, "minLng": 108.6725, "maxLng": 109.6665 },
        "Tỉnh Quảng Bình": { "minLat": 16.921, "maxLat": 18.1316, "minLng": 105.6077, "maxLng": 107.2961 },
        "Tỉnh Quảng Nam": { "minLat": 14.9514, "maxLat": 16.1663, "minLng": 107.2109, "maxLng": 109.0236 },
        "Tỉnh Quảng Ngãi": { "minLat": 13.9217, "maxLat": 15.7973, "minLng": 107.3354, "maxLng": 109.4632 },
        "Tỉnh Quảng Ninh": { "minLat": 20.4646, "maxLat": 21.6635, "minLng": 106.4392, "maxLng": 108.2086 },
        "Tỉnh Quảng Trị": { "minLat": 16.3022, "maxLat": 18.1316, "minLng": 105.6077, "maxLng": 107.692 },
        "Tỉnh Sóc Trăng": { "minLat": 8.7025, "maxLat": 9.9381, "minLng": 105.544, "maxLng": 106.4538 },
        "Tỉnh Sơn La": { "minLat": 20.573, "maxLat": 22.0307, "minLng": 103.2123, "maxLng": 105.0253 },
        "Tỉnh Tây Ninh": { "minLat": 10.3948, "maxLat": 11.7829, "minLng": 105.5004, "maxLng": 106.7472 },
        "Tỉnh Thái Bình": { "minLat": 20.0772, "maxLat": 20.729, "minLng": 106.1097, "maxLng": 107.1193 },
        "Tỉnh Thái Nguyên": { "minLat": 21.3265, "maxLat": 22.7414, "minLng": 105.4311, "maxLng": 106.247 },
        "Tỉnh Thanh Hóa": { "minLat": 19.1875, "maxLat": 20.67, "minLng": 104.376, "maxLng": 106.2691 },
        "Tỉnh Tiền Giang": { "minLat": 10.1399, "maxLat": 10.587, "minLng": 105.8158, "maxLng": 106.9934 },
        "Tỉnh Trà Vinh": { "minLat": 9.0801, "maxLat": 10.0822, "minLng": 105.9531, "maxLng": 106.8723 },
        "Tỉnh Tuyên Quang": { "minLat": 21.4976, "maxLat": 23.3927, "minLng": 104.3343, "maxLng": 105.5983 },
        "Tỉnh Vĩnh Long": { "minLat": 9.0801, "maxLat": 10.3403, "minLng": 105.6819, "maxLng": 106.9934 },
        "Tỉnh Vĩnh Phúc": { "minLat": 21.1556, "maxLat": 21.5738, "minLng": 105.3225, "maxLng": 105.7866 },
        "Tỉnh Yên Bái": { "minLat": 21.3259, "maxLat": 22.2919, "minLng": 103.8862, "maxLng": 105.1004 }
    });
    Ok(json_data)
}

#[derive(Clone, serde::Serialize)]
pub struct ZaloQRCodePayload {
    pub image_base64: String,
    pub token: String,
    pub code: String,
}

#[derive(Clone, serde::Serialize)]
pub struct ZaloQRScannedPayload {
    pub avatar: String,
    pub display_name: String,
}

#[derive(Clone, serde::Serialize)]
pub struct ZaloQRSuccessPayload {
    pub imei: String,
}

#[derive(Clone, serde::Serialize)]
pub struct ZaloQRErrorPayload {
    pub message: String,
}

pub(crate) fn sanitize_valid_zalo_uid(uid: Option<&str>) -> Option<String> {
    uid.map(str::trim)
        .filter(|value| {
            let lowercase = value.to_ascii_lowercase();
            if value.is_empty()
                || matches!(lowercase.as_str(), "0" | "-0" | "-1" | "null" | "undefined")
            {
                return false;
            }
            if value.chars().all(|c| c == '0') {
                return false;
            }
            true
        })
        .map(str::to_string)
}

pub(crate) fn require_zalo_uid(zalo_uid: Option<String>) -> Result<String, String> {
    sanitize_valid_zalo_uid(zalo_uid.as_deref()).ok_or_else(|| {
        "Zalo login succeeded, but the account UID could not be determined. No session was saved. Please try again."
            .to_string()
    })
}

#[derive(Clone)]
pub(crate) struct ZaloSessionSnapshot {
    session: crate::models::ZaloSession,
    auth_status: String,
    auth_checked_at: Option<String>,
    auth_error: Option<String>,
}

pub(crate) fn capture_zalo_session_snapshot(
    conn: &Connection,
    imei: &str,
) -> Result<Option<ZaloSessionSnapshot>, String> {
    conn.query_row(
        "SELECT imei, user_agent, cookies_json, language, display_name, avatar,
                zalo_uid, channel_account_id, COALESCE(auth_status, 'unknown'),
                auth_checked_at, auth_error
         FROM zalo_sessions WHERE imei = ?1",
        [imei],
        |row| {
            Ok(ZaloSessionSnapshot {
                session: crate::models::ZaloSession {
                    imei: row.get(0)?,
                    user_agent: row.get(1)?,
                    cookies_json: row.get(2)?,
                    language: row.get(3)?,
                    display_name: row.get(4)?,
                    avatar: row.get(5)?,
                    zalo_uid: row.get(6)?,
                    channel_account_id: row.get(7)?,
                },
                auth_status: row.get(8)?,
                auth_checked_at: row.get(9)?,
                auth_error: row.get(10)?,
            })
        },
    )
    .optional()
    .map_err(|error| error.to_string())
}

pub(crate) fn rollback_zalo_session_persistence(
    conn: &Connection,
    imei: &str,
    snapshot: Option<ZaloSessionSnapshot>,
) -> Result<(), String> {
    if let Some(snapshot) = snapshot {
        conn.execute(
            "INSERT INTO zalo_sessions
                (imei, user_agent, cookies_json, language, display_name, avatar,
                 auth_status, auth_checked_at, auth_error, zalo_uid, channel_account_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(imei) DO UPDATE SET
                user_agent = excluded.user_agent,
                cookies_json = excluded.cookies_json,
                language = excluded.language,
                display_name = excluded.display_name,
                avatar = excluded.avatar,
                auth_status = excluded.auth_status,
                auth_checked_at = excluded.auth_checked_at,
                auth_error = excluded.auth_error,
                zalo_uid = excluded.zalo_uid,
                channel_account_id = excluded.channel_account_id",
            rusqlite::params![
                snapshot.session.imei,
                snapshot.session.user_agent,
                snapshot.session.cookies_json,
                snapshot.session.language,
                snapshot.session.display_name,
                snapshot.session.avatar,
                snapshot.auth_status,
                snapshot.auth_checked_at,
                snapshot.auth_error,
                snapshot.session.zalo_uid,
                snapshot.session.channel_account_id,
            ],
        )
        .map_err(|error| error.to_string())?;
    } else {
        crate::db::delete_zalo_session(conn, imei).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
pub fn get_zalo_sessions_internal(
    conn: &Connection,
) -> Result<Vec<crate::models::ZaloSession>, String> {
    crate::db::get_all_zalo_sessions(conn).map_err(|e| format!("Database error: {}", e))
}

pub fn get_managed_zalo_accounts(state: State<DbState>) -> Result<Vec<ManagedZaloAccount>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_managed_zalo_accounts_internal(&conn)
}

pub fn get_managed_zalo_accounts_internal(
    conn: &Connection,
) -> Result<Vec<ManagedZaloAccount>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(TRIM(zs.zalo_uid), ''), ca.provider_account_key, zs.imei),
                    COALESCE(zs.display_name, ca.display_name),
                    COALESCE(zs.avatar, ca.avatar_url),
                    COALESCE(zs.auth_status, 'unknown'), zs.auth_checked_at, zs.auth_error,
                    COALESCE(ca.connection_status, 'disconnected'),
                    ca.last_connected_at, ca.last_error
             FROM zalo_sessions zs
             INNER JOIN (
                 SELECT COALESCE(NULLIF(TRIM(zalo_uid), ''), imei) as account_id, MAX(rowid) as max_rowid
                 FROM zalo_sessions
                 GROUP BY COALESCE(NULLIF(TRIM(zalo_uid), ''), imei)
             ) latest ON zs.rowid = latest.max_rowid
             LEFT JOIN channel_accounts ca
               ON ca.id = (
                   SELECT ca_sub.id FROM channel_accounts ca_sub
                   WHERE ca_sub.channel = 'zalo' AND (
                       (zs.channel_account_id IS NOT NULL AND ca_sub.id = zs.channel_account_id)
                       OR (NULLIF(TRIM(zs.zalo_uid), '') IS NOT NULL AND (ca_sub.provider_account_key = zs.zalo_uid OR ca_sub.self_external_id = zs.zalo_uid))
                       OR (ca_sub.provider_account_key = zs.imei AND NOT EXISTS (
                           SELECT 1 FROM channel_accounts ca_better
                           WHERE ca_better.channel = 'zalo'
                             AND NULLIF(TRIM(zs.zalo_uid), '') IS NOT NULL
                             AND (ca_better.provider_account_key = zs.zalo_uid OR ca_better.self_external_id = zs.zalo_uid)
                       ))
                   )
                   ORDER BY ca_sub.rowid DESC
                   LIMIT 1
               )
             ORDER BY lower(COALESCE(zs.display_name, ca.display_name, zs.imei)), zs.imei",
        )
        .map_err(|e| format!("Database error: {}", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ManagedZaloAccount {
                account_key: row.get(0)?,
                display_name: row.get(1)?,
                avatar: row.get(2)?,
                auth_status: row.get(3)?,
                auth_checked_at: row.get(4)?,
                auth_error: row.get(5)?,
                runtime_status: row.get(6)?,
                last_connected_at: row.get(7)?,
                last_error: row.get(8)?,
            })
        })
        .map_err(|e| format!("Database error: {}", e))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Database error: {}", e))
}

pub fn get_managed_smtp_accounts(state: State<DbState>) -> Result<Vec<ManagedSmtpAccount>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_managed_smtp_accounts_internal(&conn)
}

pub fn get_managed_smtp_accounts_internal(
    conn: &Connection,
) -> Result<Vec<ManagedSmtpAccount>, String> {
    crate::db::get_smtp_servers(conn)
        .map(|servers| {
            servers
                .into_iter()
                .filter_map(|server| {
                    server.id.map(|id| ManagedSmtpAccount {
                        id,
                        name: server.name,
                        host: server.host,
                        port: server.port,
                        username: server.username,
                        from_email: server.from_email,
                        from_name: server.from_name,
                        security: server.security,
                    })
                })
                .collect()
        })
        .map_err(|e| format!("Database error: {}", e))
}

pub fn get_managed_facebook_accounts(
    state: State<DbState>,
) -> Result<Vec<ManagedFacebookAccount>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    get_managed_facebook_accounts_internal(&conn)
}

pub fn get_managed_facebook_accounts_internal(
    conn: &Connection,
) -> Result<Vec<ManagedFacebookAccount>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT fpt.channel_account_id,
                    fpt.page_id,
                    COALESCE(ca.display_name, fpt.page_id),
                    ca.avatar_url,
                    fpt.token_status,
                    fpt.granted_scopes_json,
                    COALESCE(ca.connection_status, 'connected'),
                    ca.last_connected_at,
                    ca.last_error,
                    fpt.updated_at
             FROM facebook_page_tokens fpt
             LEFT JOIN channel_accounts ca ON ca.id = fpt.channel_account_id
             ORDER BY lower(COALESCE(ca.display_name, fpt.page_id)), fpt.page_id",
        )
        .map_err(|e| format!("Database error: {}", e))?;

    let rows = stmt
        .query_map([], |row| {
            let page_id: String = row.get(1)?;
            let scopes_json: String = row.get(5)?;
            let granted_scopes: Vec<String> = match serde_json::from_str(&scopes_json) {
                Ok(scopes) => scopes,
                Err(_) => {
                    tracing::warn!(page_id = %page_id, "Malformed granted_scopes_json in page token vault");
                    vec!["invalid_scope_metadata".to_string()]
                }
            };
            Ok(ManagedFacebookAccount {
                channel_account_id: row.get(0)?,
                page_id,
                page_name: row.get(2)?,
                avatar_url: row.get(3)?,
                token_status: row.get(4)?,
                granted_scopes,
                runtime_status: row.get(6)?,
                last_connected_at: row.get(7)?,
                last_error: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })
        .map_err(|e| format!("Database error: {}", e))?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Database error: {}", e))
}

pub fn delete_facebook_account(state: State<DbState>, page_id: String) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_facebook_account_internal(&conn, &page_id)
}

pub fn delete_facebook_account_internal(conn: &Connection, page_id: &str) -> Result<(), String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Database transaction error: {}", e))?;

    // 1. Remove encrypted access token record from the token vault
    tx.execute(
        "DELETE FROM facebook_page_tokens WHERE page_id = ?1",
        rusqlite::params![page_id],
    )
    .map_err(|e| format!("Database error deleting page token: {}", e))?;

    // 2. Mark the channel account disconnected while safely preserving conversation history & identities
    tx.execute(
        "UPDATE channel_accounts
         SET connection_status = 'disconnected',
             last_error = 'Page disconnected by user',
             updated_at = datetime('now')
         WHERE channel = 'messenger' AND provider_account_key = ?1",
        rusqlite::params![page_id],
    )
    .map_err(|e| format!("Database error updating channel account: {}", e))?;

    // 3. Revoke any active resumable upload sessions to halt background video/reel chunk uploads
    tx.execute(
        "UPDATE facebook_upload_sessions
         SET status = 'failed',
             owner_id = NULL,
             lease_deadline = NULL,
             updated_at = datetime('now')
         WHERE page_id = ?1 AND status IN ('init_pending', 'in_progress', 'finishing')",
        rusqlite::params![page_id],
    )
    .map_err(|e| format!("Database error revoking facebook upload sessions: {}", e))?;

    // 4. Mark local queued, draft, publishing, and overdue scheduled posts failed & clear worker leases
    tx.execute(
        "UPDATE facebook_scheduled_posts
         SET status = 'failed',
             owner_id = NULL,
             claim_deadline = NULL,
             error_code = 'page_disconnected',
             error_message = 'Page disconnected by user',
             updated_at = datetime('now')
         WHERE page_id = ?1 AND status IN ('draft', 'queued', 'publishing', 'overdue_prompt')",
        rusqlite::params![page_id],
    )
    .map_err(|e| format!("Database error updating local scheduled posts: {}", e))?;

    // 5. Explicitly handle scheduled_on_meta posts (remote Meta-side schedule)
    tx.execute(
        "UPDATE facebook_scheduled_posts
         SET status = 'failed',
             owner_id = NULL,
             claim_deadline = NULL,
             error_code = 'page_disconnected',
             error_message = 'Page disconnected by user; remote schedule retained on Meta',
             updated_at = datetime('now')
         WHERE page_id = ?1 AND status = 'scheduled_on_meta'",
        rusqlite::params![page_id],
    )
    .map_err(|e| format!("Database error updating meta scheduled posts: {}", e))?;

    // 6. Explicitly handle delivery_unknown posts (unreconciled transport ambiguity at disconnect)
    tx.execute(
        "UPDATE facebook_scheduled_posts
         SET status = 'failed',
             owner_id = NULL,
             claim_deadline = NULL,
             error_code = 'page_disconnected',
             error_message = 'Page disconnected by user before delivery confirmation',
             updated_at = datetime('now')
         WHERE page_id = ?1 AND status = 'delivery_unknown'",
        rusqlite::params![page_id],
    )
    .map_err(|e| {
        format!(
            "Database error updating delivery_unknown scheduled posts: {}",
            e
        )
    })?;

    tx.commit()
        .map_err(|e| format!("Database commit error: {}", e))?;

    Ok(())
}

pub async fn save_managed_facebook_account(
    state: State<'_, DbState>,
    request: SaveFacebookAccountRequest,
) -> Result<ManagedFacebookAccount, String> {
    let page_id = request.page_id.trim();
    let access_token = request.access_token.trim();

    if page_id.is_empty() {
        return Err("Facebook Page ID cannot be empty".to_string());
    }
    if access_token.is_empty() {
        return Err("Facebook Access Token cannot be empty".to_string());
    }

    // Verify token principal with Meta Graph API via token-relative /me endpoint
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))?;

    let me_url = "https://graph.facebook.com/v26.0/me?fields=id,name,category";
    let resp = client
        .get(me_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| {
            let safe_err = e.to_string().replace(access_token, "[REDACTED]");
            format!("Failed to verify token with Meta Graph API: {}", safe_err)
        })?;

    if !resp.status().is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        let safe_err = err_body.replace(access_token, "[REDACTED]");
        return Err(format!("Meta token verification failed: {}", safe_err));
    }

    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let returned_id = body.get("id").and_then(|v| v.as_str()).unwrap_or_default();
    if returned_id != page_id {
        return Err(format!(
            "Access token principal ID '{}' does not match target Page ID '{}'",
            returned_id, page_id
        ));
    }

    // Positively verify principal type: Pages have a non-empty category in Meta Graph API; personal Users do not
    let category_opt = body
        .get("category")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty());
    if category_opt.is_none() {
        return Err("Access token represents a personal Facebook User profile, not a Facebook Fanpage. Please provide a Page Access Token.".to_string());
    }

    // Fetch granted App OAuth permissions from /me/permissions
    let mut app_permissions = Vec::new();
    let perms_url = "https://graph.facebook.com/v26.0/me/permissions";
    if let Ok(perms_resp) = client.get(perms_url).bearer_auth(access_token).send().await {
        if perms_resp.status().is_success() {
            if let Ok(perms_body) = perms_resp.json::<serde_json::Value>().await {
                app_permissions = parse_meta_app_permissions(&perms_body);
            }
        }
    }

    // Use requested scopes if provided, or derive standard page capability scopes
    let base_scopes = request.granted_scopes.clone().unwrap_or_else(|| {
        vec![
            "pages_show_list".to_string(),
            "pages_messaging".to_string(),
            "pages_manage_posts".to_string(),
            "pages_read_engagement".to_string(),
        ]
    });

    let verified_scopes = if !app_permissions.is_empty() {
        intersect_tasks_and_app_permissions(&base_scopes, &app_permissions)
    } else {
        base_scopes
    };

    let mut final_request = request;
    final_request.granted_scopes = Some(verified_scopes);

    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    save_managed_facebook_account_internal(&conn, final_request)
}

pub fn parse_meta_app_permissions(permissions_json: &serde_json::Value) -> Vec<String> {
    let mut granted = Vec::new();
    if let Some(data) = permissions_json.get("data").and_then(|d| d.as_array()) {
        for item in data {
            if let (Some(perm), Some(status)) = (
                item.get("permission").and_then(|v| v.as_str()),
                item.get("status").and_then(|v| v.as_str()),
            ) {
                if status == "granted" {
                    granted.push(perm.to_string());
                }
            }
        }
    }
    granted
}

pub fn intersect_tasks_and_app_permissions(
    task_scopes: &[String],
    app_permissions: &[String],
) -> Vec<String> {
    let mut effective = Vec::new();
    for scope in task_scopes {
        if app_permissions.iter().any(|p| p == scope) && !effective.iter().any(|s| s == scope) {
            effective.push(scope.clone());
        }
    }
    effective
}

pub const FULL_FACEBOOK_ADMIN_SCOPES: &[&str] = &[
    "pages_messaging",
    "pages_manage_posts",
    "pages_read_engagement",
    "pages_manage_engagement",
    "pages_read_user_content",
    "leads_retrieval",
];

pub fn map_facebook_tasks_to_scopes(tasks: &[serde_json::Value]) -> Vec<String> {
    let mut scopes = vec!["pages_show_list".to_string()];
    for t in tasks {
        if let Some(s) = t.as_str() {
            match s {
                "PROFILE_PLUS_FULL_CONTROL" | "FULL_CONTROL" | "ADMINISTER" => {
                    for scope in FULL_FACEBOOK_ADMIN_SCOPES {
                        if !scopes.iter().any(|x| x == *scope) {
                            scopes.push(scope.to_string());
                        }
                    }
                }
                "PROFILE_PLUS_MESSAGING" | "MESSAGING" => {
                    if !scopes.iter().any(|x| x == "pages_messaging") {
                        scopes.push("pages_messaging".to_string());
                    }
                }
                "PROFILE_PLUS_CREATE_CONTENT"
                | "CREATE_CONTENT"
                | "PROFILE_PLUS_MANAGE"
                | "MANAGE" => {
                    for scope in &["pages_manage_posts", "pages_manage_engagement"] {
                        if !scopes.iter().any(|x| x == *scope) {
                            scopes.push(scope.to_string());
                        }
                    }
                }
                "PROFILE_PLUS_MODERATE"
                | "MODERATE"
                | "PROFILE_PLUS_ANALYZE"
                | "ANALYZE"
                | "PROFILE_PLUS_ADVERTISE"
                | "ADVERTISE" => {
                    for scope in &[
                        "pages_read_engagement",
                        "pages_read_user_content",
                        "leads_retrieval",
                    ] {
                        if !scopes.iter().any(|x| x == *scope) {
                            scopes.push(scope.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
    }
    scopes
}

pub fn map_facebook_legacy_perms_to_scopes(perms: &[serde_json::Value]) -> Vec<String> {
    let mut scopes = vec!["pages_show_list".to_string()];
    for p in perms {
        if let Some(p_str) = p.as_str() {
            if p_str == "ADMINISTER" || p_str == "EDIT_PROFILE" {
                for s in FULL_FACEBOOK_ADMIN_SCOPES {
                    if !scopes.iter().any(|x| x == *s) {
                        scopes.push(s.to_string());
                    }
                }
            }
        }
    }
    scopes
}

pub fn save_managed_facebook_account_internal(
    conn: &Connection,
    request: SaveFacebookAccountRequest,
) -> Result<ManagedFacebookAccount, String> {
    let page_id = request.page_id.trim();
    let access_token = request.access_token.trim();

    if page_id.is_empty() {
        return Err("Facebook Page ID cannot be empty".to_string());
    }
    if access_token.is_empty() {
        return Err("Facebook Access Token cannot be empty".to_string());
    }

    let page_name = request
        .page_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let avatar_url = request
        .avatar_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let granted_scopes = request.granted_scopes.unwrap_or_default();

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("Database transaction error: {}", e))?;

    let fb_caps_json =
        serde_json::to_string(&crate::conversation::types::ConversationCapabilities::messenger())
            .unwrap_or_else(|_| "{}".to_string());

    // 1. Insert or update channel_accounts
    tx.execute(
        "INSERT INTO channel_accounts (
            channel, provider_account_key, display_name, avatar_url, enabled, connection_status, capabilities_json, last_connected_at, created_at, updated_at
        ) VALUES ('messenger', ?1, ?2, ?3, 1, 'connected', ?4, datetime('now'), datetime('now'), datetime('now'))
        ON CONFLICT(channel, provider_account_key) DO UPDATE SET
            display_name = COALESCE(EXCLUDED.display_name, channel_accounts.display_name),
            avatar_url = COALESCE(EXCLUDED.avatar_url, channel_accounts.avatar_url),
            enabled = 1,
            connection_status = 'connected',
            capabilities_json = CASE
                WHEN channel_accounts.capabilities_json IS NULL OR channel_accounts.capabilities_json = '' OR channel_accounts.capabilities_json = '{}'
                THEN EXCLUDED.capabilities_json
                ELSE channel_accounts.capabilities_json
            END,
            last_connected_at = datetime('now'),
            last_error = NULL,
            updated_at = datetime('now')",
        rusqlite::params![page_id, page_name, avatar_url, fb_caps_json],
    )
    .map_err(|e| format!("Failed to upsert channel account: {}", e))?;

    let channel_account_id: i64 = tx
        .query_row(
            "SELECT id FROM channel_accounts WHERE channel = 'messenger' AND provider_account_key = ?1",
            rusqlite::params![page_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("Failed to query channel account id: {}", e))?;

    // 2. Encrypt and store page token in OS keyring-backed token vault
    crate::facebook::vault::FacebookTokenVault::encrypt_and_upsert_page_token(
        &tx,
        channel_account_id,
        page_id,
        access_token,
        &granted_scopes,
    )
    .map_err(|e| format!("Failed to encrypt page token in vault: {}", e))?;

    tx.commit()
        .map_err(|e| format!("Failed to commit transaction: {}", e))?;

    // 3. Return the populated ManagedFacebookAccount
    let accounts = get_managed_facebook_accounts_internal(conn)?;
    accounts
        .into_iter()
        .find(|a| a.page_id == page_id)
        .ok_or_else(|| "Failed to retrieve saved facebook account".to_string())
}

pub fn parse_meta_token_exchange_response(json: &serde_json::Value) -> Result<String, String> {
    if let Some(token) = json.get("access_token").and_then(|t| t.as_str()) {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    if let Some(err) = json
        .get("error")
        .and_then(|e| e.get("message"))
        .and_then(|m| m.as_str())
    {
        return Err(format!("Meta token exchange error: {}", err));
    }

    Err("Invalid response from Meta token exchange endpoint".to_string())
}

pub fn redact_exchange_secret(msg: &str, clean_token: &str, app_secret: &str) -> String {
    let mut safe = msg.to_string();
    if !clean_token.is_empty() {
        safe = safe.replace(clean_token, "[REDACTED]");
    }
    if !app_secret.is_empty() {
        safe = safe.replace(app_secret, "[REDACTED]");
    }
    safe
}

pub async fn exchange_facebook_long_lived_token_internal(
    client: &reqwest::Client,
    clean_token: &str,
    app_id: &str,
    app_secret: &str,
) -> Result<String, String> {
    let params = [
        ("grant_type", "fb_exchange_token"),
        ("client_id", app_id),
        ("client_secret", app_secret),
        ("fb_exchange_token", clean_token),
    ];

    let resp = client
        .post("https://graph.facebook.com/v26.0/oauth/access_token")
        .form(&params)
        .send()
        .await
        .map_err(|e| {
            let raw_err = format!("HTTP request to Meta token exchange failed: {}", e);
            redact_exchange_secret(&raw_err, clean_token, app_secret)
        })?;

    let status = resp.status();
    let body: serde_json::Value = resp.json().await.map_err(|e| {
        let raw_err = format!("Failed to parse Meta token exchange JSON response: {}", e);
        redact_exchange_secret(&raw_err, clean_token, app_secret)
    })?;

    if !status.is_success() {
        let err_msg = body
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("Unknown Meta API error");
        let raw_err = format!("Meta returned HTTP {}: {}", status, err_msg);
        return Err(redact_exchange_secret(&raw_err, clean_token, app_secret));
    }

    parse_meta_token_exchange_response(&body)
        .map_err(|err| redact_exchange_secret(&err, clean_token, app_secret))
}

pub async fn fetch_facebook_pages_from_token(
    token: String,
    app_id: Option<String>,
) -> Result<Vec<DiscoveredFacebookPage>, String> {
    fetch_facebook_pages_from_token_internal(&token, app_id.as_deref()).await
}

pub async fn fetch_facebook_pages_from_token_internal(
    token: &str,
    app_id: Option<&str>,
) -> Result<Vec<DiscoveredFacebookPage>, String> {
    let clean_token = token.trim();
    if clean_token.is_empty() {
        return Err("Access token cannot be empty".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {}", e))?;

    // Resolve effective App ID (parameter, runtime env, or build-time option_env!) and App Secret (runtime env only, never baked into binaries)
    let effective_app_id = app_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| std::env::var("APP_ID").ok())
        .or_else(|| std::env::var("VITE_FACEBOOK_APP_ID").ok())
        .or_else(|| std::env::var("FACEBOOK_APP_ID").ok())
        .or_else(|| std::env::var("META_APP_ID").ok())
        .or_else(|| option_env!("APP_ID").map(String::from))
        .or_else(|| option_env!("VITE_FACEBOOK_APP_ID").map(String::from))
        .or_else(|| option_env!("FACEBOOK_APP_ID").map(String::from))
        .or_else(|| option_env!("META_APP_ID").map(String::from));

    let effective_app_secret = std::env::var("APP_SECRET")
        .ok()
        .or_else(|| std::env::var("VITE_FACEBOOK_APP_SECRET").ok())
        .or_else(|| std::env::var("FACEBOOK_APP_SECRET").ok())
        .or_else(|| std::env::var("META_APP_SECRET").ok());

    // If App ID and App Secret are available, attempt exchange of Short-Lived Token for Long-Lived Token (60-day / permanent) via POST form.
    // If exchange fails (e.g. token is already long-lived, or Meta API returns an error), gracefully fall back to the provided token.
    let mut working_token = clean_token.to_string();
    if let (Some(aid), Some(asec)) = (effective_app_id.as_ref(), effective_app_secret.as_ref()) {
        let trimmed_aid = aid.trim();
        let trimmed_asec = asec.trim();
        if !trimmed_aid.is_empty() && !trimmed_asec.is_empty() {
            match exchange_facebook_long_lived_token_internal(
                &client,
                clean_token,
                trimmed_aid,
                trimmed_asec,
            )
            .await
            {
                Ok(long_token) => {
                    tracing::info!(target: "facebook_auth", "Successfully exchanged short-lived token for long-lived Meta token");
                    working_token = long_token;
                }
                Err(err) => {
                    tracing::warn!(target: "facebook_auth", "Long-lived token exchange notice: {}. Continuing with provided token.", err);
                }
            }
        }
    }

    // Query /me/permissions to retrieve granted App OAuth permissions
    let mut app_permissions = Vec::new();
    let perms_url = "https://graph.facebook.com/v26.0/me/permissions";
    if let Ok(perms_resp) = client
        .get(perms_url)
        .bearer_auth(&working_token)
        .send()
        .await
    {
        if perms_resp.status().is_success() {
            if let Ok(perms_body) = perms_resp.json::<serde_json::Value>().await {
                app_permissions = parse_meta_app_permissions(&perms_body);
            }
        }
    }

    // 1. Query /me/accounts (User Token managing multiple pages) with Bearer auth (never in query string)
    let mut pages = Vec::new();
    let mut next_url = Some(
        "https://graph.facebook.com/v26.0/me/accounts?fields=id,name,access_token,category,tasks,picture.type(large)&limit=100".to_string()
    );
    let mut page_count_limit = 0;

    while let Some(url) = next_url.take() {
        if page_count_limit >= 5 {
            // Cap at 500 pages (5 pages of 100) to prevent unbounded loops
            break;
        }
        page_count_limit += 1;

        let resp = match client.get(&url).bearer_auth(&working_token).send().await {
            Ok(r) => r,
            Err(e) => {
                // Redact any potential query parameters/tokens from error
                let safe_err = e
                    .to_string()
                    .replace(clean_token, "[REDACTED]")
                    .replace(&working_token, "[REDACTED]");
                return Err(format!("Failed to connect to Meta Graph API: {}", safe_err));
            }
        };

        let status = resp.status();
        let resp_text = resp.text().await.unwrap_or_default();

        if status.is_success() {
            if let Ok(body) = serde_json::from_str::<serde_json::Value>(&resp_text) {
                if let Some(data) = body.get("data").and_then(|d| d.as_array()) {
                    for item in data {
                        if let (Some(id), Some(name), Some(access_token)) = (
                            item.get("id").and_then(|v| v.as_str()),
                            item.get("name").and_then(|v| v.as_str()),
                            item.get("access_token").and_then(|v| v.as_str()),
                        ) {
                            let category = item
                                .get("category")
                                .and_then(|v| v.as_str())
                                .map(String::from);
                            let avatar_url = item
                                .get("picture")
                                .and_then(|p| p.get("data"))
                                .and_then(|d| d.get("url"))
                                .and_then(|u| u.as_str())
                                .map(String::from);

                            // Extract actual granted tasks or permissions accurately (supports New Pages Experience & legacy tasks)
                            let raw_task_scopes = if let Some(tasks) =
                                item.get("tasks").and_then(|t| t.as_array())
                            {
                                map_facebook_tasks_to_scopes(tasks)
                            } else if let Some(p_arr) = item.get("perms").and_then(|p| p.as_array())
                            {
                                map_facebook_legacy_perms_to_scopes(p_arr)
                            } else {
                                vec!["pages_show_list".to_string()]
                            };

                            let perms = intersect_tasks_and_app_permissions(
                                &raw_task_scopes,
                                &app_permissions,
                            );

                            pages.push(DiscoveredFacebookPage {
                                id: id.to_string(),
                                name: name.to_string(),
                                category,
                                avatar_url,
                                access_token: access_token.to_string(),
                                permissions: perms,
                            });
                        }
                    }
                }

                // Handle pagination if more than 100 pages exist (with origin validation and token query stripping)
                if let Some(next) = body
                    .get("paging")
                    .and_then(|p| p.get("next"))
                    .and_then(|n| n.as_str())
                {
                    if let Ok(mut parsed_next) = url::Url::parse(next) {
                        if parsed_next.scheme() == "https"
                            && parsed_next.host_str() == Some("graph.facebook.com")
                        {
                            let clean_pairs: Vec<(String, String)> = parsed_next
                                .query_pairs()
                                .filter(|(k, _)| k != "access_token" && k != "client_secret")
                                .map(|(k, v)| (k.to_string(), v.to_string()))
                                .collect();
                            parsed_next.set_query(None);
                            if !clean_pairs.is_empty() {
                                let mut serializer =
                                    url::form_urlencoded::Serializer::new(String::new());
                                for (k, v) in clean_pairs {
                                    serializer.append_pair(&k, &v);
                                }
                                parsed_next.set_query(Some(&serializer.finish()));
                            }
                            next_url = Some(parsed_next.to_string());
                        }
                    }
                }
            }
        } else {
            // Check if error response has a specific message
            if let Ok(err_json) = serde_json::from_str::<serde_json::Value>(&resp_text) {
                if let Some(err_msg) = err_json
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                {
                    return Err(format!("Meta Graph API error: {}", err_msg));
                }
            }
            break;
        }
    }

    if !pages.is_empty() {
        return Ok(pages);
    }

    // 2. If /me/accounts returned no pages (empty data), check if token was a direct Page Access Token via GET /me
    let me_url = "https://graph.facebook.com/v26.0/me?fields=id,name,category,picture.type(large)";
    if let Ok(me_resp) = client.get(me_url).bearer_auth(&working_token).send().await {
        let me_status = me_resp.status();
        let me_text = me_resp.text().await.unwrap_or_default();
        if me_status.is_success() {
            if let Ok(me_body) = serde_json::from_str::<serde_json::Value>(&me_text) {
                // Positively verify that this is a Page (Pages have a non-empty `category` field in Meta Graph API; Users do not)
                let category_opt = me_body
                    .get("category")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty());
                if let (Some(id), Some(name), Some(category)) = (
                    me_body.get("id").and_then(|v| v.as_str()),
                    me_body.get("name").and_then(|v| v.as_str()),
                    category_opt,
                ) {
                    let avatar_url = me_body
                        .get("picture")
                        .and_then(|p| p.get("data"))
                        .and_then(|d| d.get("url"))
                        .and_then(|u| u.as_str())
                        .map(String::from);

                    let raw_task_scopes =
                        if let Some(tasks) = me_body.get("tasks").and_then(|t| t.as_array()) {
                            map_facebook_tasks_to_scopes(tasks)
                        } else {
                            vec!["pages_show_list".to_string()]
                        };

                    let perms =
                        intersect_tasks_and_app_permissions(&raw_task_scopes, &app_permissions);

                    return Ok(vec![DiscoveredFacebookPage {
                        id: id.to_string(),
                        name: name.to_string(),
                        category: Some(category.to_string()),
                        avatar_url,
                        access_token: working_token.to_string(),
                        permissions: perms,
                    }]);
                }
            }
        }
    }

    Err("No Facebook Fanpages found for this account. Ensure you have admin access to at least one Fanpage and granted 'pages_show_list' permission.".to_string())
}

pub async fn delete_zalo_session(
    _app_handle: AppHandle,
    imei: String,
    state: State<'_, DbState>,
) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_zalo_session_internal(&conn, &imei)
}

pub fn delete_zalo_session_internal(conn: &Connection, imei: &str) -> Result<(), String> {
    crate::db::delete_zalo_session(conn, imei).map_err(|e| format!("Database error: {}", e))
}

#[derive(Clone, serde::Serialize)]
pub struct OutreachProgressPayload {
    pub progress: f64,
    pub status: String,
    pub message: String,
}

#[derive(Clone, serde::Serialize)]
pub struct OutreachLogPayload {
    pub message: String,
}

#[derive(Clone, serde::Serialize)]
pub struct OutreachCompletePayload {
    pub total_sent: usize,
    pub message: String,
}

pub fn get_outreach_templates(
    state: State<DbState>,
) -> Result<Vec<crate::models::OutreachTemplate>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_outreach_templates(&conn).map_err(|e| format!("Database error: {}", e))
}

pub fn create_outreach_template(
    name: String,
    content: String,
    image_url: Option<String>,
    state: State<DbState>,
) -> Result<i32, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::create_outreach_template(&conn, &name, &content, image_url.as_deref())
        .map_err(|e| format!("Database error: {}", e))
}

pub fn update_outreach_template(
    id: i32,
    name: String,
    content: String,
    image_url: Option<String>,
    state: State<DbState>,
) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_outreach_template_internal(&conn, id, &name, &content, image_url.as_deref())
}

pub fn update_outreach_template_internal(
    conn: &Connection,
    id: i32,
    name: &str,
    content: &str,
    image_url: Option<&str>,
) -> Result<(), String> {
    crate::db::update_outreach_template(conn, id, name, content, image_url)
        .map_err(|e| db_write_error(e, "outreach template", i64::from(id)))
}

pub fn delete_outreach_template(id: i32, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_outreach_template_internal(&conn, id)
}

/// Deletes an outreach template; one that is already gone is "outreach template <id> not found".
pub fn delete_outreach_template_internal(conn: &Connection, id: i32) -> Result<(), String> {
    crate::db::delete_outreach_template(conn, id)
        .map_err(|e| db_write_error(e, "outreach template", i64::from(id)))
}

pub fn normalize_phone_digits(phone: &str) -> String {
    let phone_part = match phone.find(|c: char| {
        !c.is_ascii_digit()
            && c != ' '
            && c != '+'
            && c != '-'
            && c != '('
            && c != ')'
            && c != '.'
            && c != ','
            && c != '['
            && c != ']'
    }) {
        Some(idx) => &phone[..idx],
        None => phone,
    };

    let digits: String = phone_part.chars().filter(|c| c.is_ascii_digit()).collect();
    if let Some(rest) = digits.strip_prefix("0084") {
        format!("0{rest}")
    } else if let Some(rest) = digits.strip_prefix("84") {
        format!("0{rest}")
    } else {
        digits
    }
}

pub fn is_vn_mobile(phone: &str) -> bool {
    let normalized = normalize_phone_digits(phone);
    if normalized.len() != 10 {
        return false;
    }

    let prefix = &normalized[0..2];
    matches!(prefix, "03" | "05" | "07" | "08" | "09")
}

pub fn is_valid_zalo_lead_target(phone: Option<&str>, zalo_uid: Option<&str>) -> bool {
    if sanitize_valid_zalo_uid(zalo_uid).is_some() {
        return true;
    }
    phone.map(is_vn_mobile).unwrap_or(false)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SkippedZaloLead {
    pub lead_id: i32,
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct ZaloOutreachStartResult {
    pub queued: usize,
    pub skipped: usize,
    pub skipped_leads: Vec<SkippedZaloLead>,
}

pub fn filter_outreachable_zalo_leads_detailed(
    conn: &Connection,
    lead_ids: &[i32],
) -> Result<(Vec<i32>, Vec<SkippedZaloLead>), rusqlite::Error> {
    if lead_ids.is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let mut valid_ids = Vec::new();
    let mut skipped_leads = Vec::new();

    for &id in lead_ids {
        let res: Result<(Option<String>, Option<String>), rusqlite::Error> = conn.query_row(
            "SELECT phone, zalo_uid FROM leads WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        match res {
            Ok((phone_opt, uid_opt)) => {
                if is_valid_zalo_lead_target(phone_opt.as_deref(), uid_opt.as_deref()) {
                    valid_ids.push(id);
                } else {
                    let reason = if phone_opt.as_deref().is_none_or(|p| p.trim().is_empty()) {
                        "missing_phone"
                    } else {
                        "invalid_phone"
                    };
                    skipped_leads.push(SkippedZaloLead {
                        lead_id: id,
                        reason: reason.to_string(),
                    });
                }
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                skipped_leads.push(SkippedZaloLead {
                    lead_id: id,
                    reason: "lead_not_found".to_string(),
                });
            }
            Err(e) => return Err(e),
        }
    }

    for entry in &skipped_leads {
        conn.execute(
            "UPDATE leads SET has_zalo = 0, zalo_status = 'INVALID_PHONE' WHERE id = ?1",
            [entry.lead_id],
        )?;
    }

    Ok((valid_ids, skipped_leads))
}

pub fn filter_outreachable_zalo_lead_ids(
    conn: &Connection,
    lead_ids: &[i32],
) -> Result<(Vec<i32>, Vec<i32>), rusqlite::Error> {
    let (valid_ids, skipped_leads) = filter_outreachable_zalo_leads_detailed(conn, lead_ids)?;
    let invalid_ids = skipped_leads
        .into_iter()
        .map(|entry| entry.lead_id)
        .collect();
    Ok((valid_ids, invalid_ids))
}

#[expect(
    clippy::too_many_arguments,
    reason = "preserve the existing Tauri Zalo outreach IPC argument contract"
)]
fn emit_outreach_complete(app_handle: &AppHandle, total_sent: usize, message: &str) {
    let _ = app_handle.emit(
        "outreach-complete",
        OutreachCompletePayload {
            total_sent,
            message: message.to_string(),
        },
    );
}

/// Splits `lead_ids` across `imeis` and keeps the accounts that got work. When nothing can run,
/// `outreach-complete` is emitted here so the screen never waits for an event that will not come:
/// no account is an `Err` (the caller is refused) and no work is `Ok(None)`.
pub fn resolve_outreach_partitions(
    app_handle: &AppHandle,
    imeis: &[String],
    lead_ids: &[i32],
) -> Result<Option<Vec<(String, Vec<i32>)>>, String> {
    let partitions = match partition_outreach_leads(imeis, lead_ids) {
        Ok(partitions) => partitions,
        Err(error) => {
            let _ = app_handle.emit(
                "outreach-log",
                OutreachLogPayload {
                    message: "No Zalo account selected for the outreach.".to_string(),
                },
            );
            emit_outreach_complete(app_handle, 0, "No Zalo account selected; nothing was sent.");
            return Err(error);
        }
    };
    let active: Vec<(String, Vec<i32>)> = partitions
        .into_iter()
        .filter(|(_, ids)| !ids.is_empty())
        .collect();
    if active.is_empty() {
        let _ = app_handle.emit(
            "outreach-log",
            OutreachLogPayload {
                message: "No leads to outreach after splitting across accounts.".to_string(),
            },
        );
        emit_outreach_complete(app_handle, 0, "No leads to send; nothing was sent.");
        return Ok(None);
    }
    Ok(Some(active))
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ZaloOutreachRunOptions {
    pub enable_burst_limit: bool,
    pub burst_max_messages: u32,
    pub burst_delay_seconds: u64,
    pub inter_message_delay_seconds: u64,
}

#[derive(Debug, Clone, Copy)]
pub struct OutreachProgressScope {
    pub processed_offset: usize,
    pub sent_offset: usize,
    pub total_leads: usize,
    pub emit_complete: bool,
}

impl Default for OutreachProgressScope {
    fn default() -> Self {
        Self {
            processed_offset: 0,
            sent_offset: 0,
            total_leads: 0,
            emit_complete: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZaloOutreachBatchResult {
    pub total_sent: usize,
}

pub fn partition_outreach_leads(
    imeis: &[String],
    lead_ids: &[i32],
) -> Result<Vec<(String, Vec<i32>)>, String> {
    let mut dedup_imeis: Vec<String> = Vec::new();
    for imei in imeis {
        if !dedup_imeis.contains(imei) {
            dedup_imeis.push(imei.clone());
        }
    }

    if dedup_imeis.is_empty() {
        return Err("No valid IMEI provided".to_string());
    }

    let mut dedup_lead_ids: Vec<i32> = Vec::new();
    for &id in lead_ids {
        if !dedup_lead_ids.contains(&id) {
            dedup_lead_ids.push(id);
        }
    }

    let num_imeis = dedup_imeis.len();
    let mut partitions: Vec<Vec<i32>> = vec![Vec::new(); num_imeis];
    for (idx, &lead_id) in dedup_lead_ids.iter().enumerate() {
        partitions[idx % num_imeis].push(lead_id);
    }

    let result = dedup_imeis.into_iter().zip(partitions).collect();
    Ok(result)
}

/// Retrieves all categories from the database.
pub fn get_categories(state: State<'_, DbState>) -> Result<Vec<Category>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_categories(&conn).map_err(|e| format!("Database error: {}", e))
}

/// Retrieves categories associated with a specific lead.
pub fn get_categories_for_lead(
    state: State<'_, DbState>,
    lead_id: i32,
) -> Result<Vec<Category>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_categories_for_lead(&conn, lead_id).map_err(|e| format!("Database error: {}", e))
}

/// Creates a new category in the database.
///
/// Returns an error if the category name is empty or contains only whitespace.
pub fn create_category(state: State<'_, DbState>, name: String) -> Result<i32, String> {
    if name.trim().is_empty() {
        return Err("Category name cannot be empty".to_string());
    }
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::create_category(&conn, &name).map_err(|e| format!("Database error: {}", e))
}

/// Deletes a category by its ID.
pub fn delete_category(state: State<'_, DbState>, id: i32) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_category_internal(&conn, id)
}

/// Deletes a category; a category that is already gone is "category <id> not found".
pub fn delete_category_internal(conn: &Connection, id: i32) -> Result<(), String> {
    crate::db::delete_category(conn, id).map_err(|e| db_write_error(e, "category", i64::from(id)))
}

/// Associates multiple leads with a category.
///
/// Returns early if the `lead_ids` list is empty.
pub fn add_leads_to_category(
    state: State<'_, DbState>,
    lead_ids: Vec<i32>,
    category_id: i32,
) -> Result<(), String> {
    if lead_ids.is_empty() {
        return Ok(());
    }
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;

    let tx = conn
        .transaction()
        .map_err(|e| format!("Transaction error: {}", e))?;

    for lead_id in lead_ids {
        crate::db::add_lead_to_category(&tx, lead_id, category_id)
            .map_err(|e| format!("Database error: {}", e))?;
    }

    tx.commit()
        .map_err(|e| format!("Transaction commit error: {}", e))?;
    Ok(())
}

/// Removes multiple leads from a category.
///
/// Returns early if the `lead_ids` list is empty.
pub fn remove_leads_from_category(
    state: State<'_, DbState>,
    lead_ids: Vec<i32>,
    category_id: i32,
) -> Result<(), String> {
    if lead_ids.is_empty() {
        return Ok(());
    }
    let mut conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;

    let tx = conn
        .transaction()
        .map_err(|e| format!("Transaction error: {}", e))?;

    for lead_id in lead_ids {
        crate::db::remove_lead_from_category(&tx, lead_id, category_id)
            .map_err(|e| format!("Database error: {}", e))?;
    }

    tx.commit()
        .map_err(|e| format!("Transaction commit error: {}", e))?;
    Ok(())
}

/// Retrieves all leads associated with a specific category.
pub fn get_leads_by_category(
    state: State<'_, DbState>,
    category_id: i32,
) -> Result<Vec<Lead>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_leads_by_category(&conn, category_id)
        .map_err(|e| format!("Database error: {}", e))
}

#[derive(Clone, serde::Serialize)]
pub struct CampaignProgressPayload {
    pub progress: f64,
    pub status: String,
    pub message: String,
}

#[derive(Clone, serde::Serialize)]
pub struct CampaignLogPayload {
    pub message: String,
}

#[derive(Clone, serde::Serialize)]
pub struct CampaignCompletePayload {
    pub total_sent: i32,
    pub message: String,
}

pub async fn get_campaign_leads(
    state: State<'_, DbState>,
    category_id: i32,
    segmentation: String,
    filter_template_id: Option<i32>,
    channel: Option<String>,
) -> Result<Vec<crate::models::Lead>, String> {
    let conn = state.conn.lock().unwrap();
    let is_email = channel.as_deref() == Some("email");

    let query_str = match segmentation.as_str() {
        "never_sent" => {
            if is_email {
                "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 WHERE lc.category_id = ?1
                   AND l.id NOT IN (SELECT DISTINCT lead_id FROM email_outreach_history WHERE status = 'SUCCESS')"
            } else {
                "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 WHERE lc.category_id = ?1
                   AND COALESCE(l.zalo_reached, 0) = 0
                   AND COALESCE(l.zalo_status, '') NOT IN ('BLOCKED_STRANGER', 'VERIFIED_NOT_EXIST', 'NOT_FOUND', 'INVALID_PHONE')
                   AND l.id NOT IN (SELECT DISTINCT lead_id FROM outreach_history WHERE status = 'SUCCESS')"
            }
        },
        "template_success" => {
            if filter_template_id.is_none() {
                return Err("Template ID is required for success filtering".to_string());
            }
            if is_email {
                "SELECT DISTINCT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 JOIN email_outreach_history oh ON l.id = oh.lead_id
                 WHERE lc.category_id = ?1
                   AND oh.template_id = ?2
                   AND oh.status = 'SUCCESS'"
            } else {
                "SELECT DISTINCT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 JOIN outreach_history oh ON l.id = oh.lead_id
                 WHERE lc.category_id = ?1
                   AND oh.template_id = ?2
                   AND oh.status = 'SUCCESS'"
            }
        },
        "last_failed" => {
            if is_email {
                "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 WHERE lc.category_id = ?1
                   AND l.id IN (
                       SELECT lead_id FROM (
                           SELECT lead_id, status, MAX(sent_at) FROM email_outreach_history GROUP BY lead_id
                       ) WHERE status = 'FAILED'
                   )"
            } else {
                "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
                 JOIN lead_categories lc ON l.id = lc.lead_id
                 WHERE lc.category_id = ?1
                   AND l.id IN (
                       SELECT lead_id FROM (
                           SELECT lead_id, status, MAX(sent_at) FROM outreach_history GROUP BY lead_id
                       ) WHERE status = 'FAILED'
                   )"
            }
        },
        _ => {
            "SELECT l.id, l.name, l.company, l.status, l.value, l.last_activity, l.owner, l.email, l.phone, l.about, l.address, l.has_zalo, l.zalo_reached, l.zalo_uid, l.zalo_status, l.relationship_status, l.last_lookup_attempt, l.currency FROM leads l
             JOIN lead_categories lc ON l.id = lc.lead_id
             WHERE lc.category_id = ?1"
        }
    };

    let mut leads = Vec::new();
    if segmentation == "template_success" {
        let mut stmt = conn.prepare(query_str).map_err(|e| e.to_string())?;
        let lead_rows = stmt
            .query_map(
                rusqlite::params![category_id, filter_template_id.unwrap()],
                |row| {
                    Ok(crate::models::Lead {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        company: row.get(2)?,
                        status: row.get(3)?,
                        value: row.get(4)?,
                        last_activity: row.get(5)?,
                        owner: row.get(6)?,
                        email: row.get(7)?,
                        phone: row.get(8)?,
                        about: row.get(9)?,
                        address: row.get(10)?,
                        has_zalo: row.get(11)?,
                        zalo_reached: row.get(12)?,
                        zalo_uid: row.get(13)?,
                        zalo_status: row.get(14)?,
                        relationship_status: row.get(15)?,
                        last_lookup_attempt: row.get(16)?,
                        currency: row
                            .get::<_, Option<String>>(17)
                            .ok()
                            .flatten()
                            .or(Some("VND".to_string())),
                    })
                },
            )
            .map_err(|e| e.to_string())?;
        for row in lead_rows {
            leads.push(row.map_err(|e| e.to_string())?);
        }
    } else {
        let mut stmt = conn.prepare(query_str).map_err(|e| e.to_string())?;
        let lead_rows = stmt
            .query_map([category_id], |row| {
                Ok(crate::models::Lead {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    company: row.get(2)?,
                    status: row.get(3)?,
                    value: row.get(4)?,
                    last_activity: row.get(5)?,
                    owner: row.get(6)?,
                    email: row.get(7)?,
                    phone: row.get(8)?,
                    about: row.get(9)?,
                    address: row.get(10)?,
                    has_zalo: row.get(11)?,
                    zalo_reached: row.get(12)?,
                    zalo_uid: row.get(13)?,
                    zalo_status: row.get(14)?,
                    relationship_status: row.get(15)?,
                    last_lookup_attempt: row.get(16)?,
                    currency: row
                        .get::<_, Option<String>>(17)
                        .ok()
                        .flatten()
                        .or(Some("VND".to_string())),
                })
            })
            .map_err(|e| e.to_string())?;
        for row in lead_rows {
            leads.push(row.map_err(|e| e.to_string())?);
        }
    }

    Ok(leads)
}

#[cfg(test)]
pub fn get_smtp_servers(state: State<DbState>) -> Result<Vec<SmtpServer>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_smtp_servers(&conn).map_err(|e| format!("Database error: {}", e))
}

pub fn save_smtp_server(server: SmtpServer, state: State<DbState>) -> Result<i32, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    save_smtp_server_internal(&conn, &server)
}

pub fn save_smtp_server_internal(conn: &Connection, server: &SmtpServer) -> Result<i32, String> {
    crate::db::save_smtp_server(conn, server)
        .map_err(|e| db_write_error(e, "SMTP server", i64::from(server.id.unwrap_or(0))))
}

pub fn delete_smtp_server(id: i32, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_smtp_server_internal(&conn, id)
}

/// Deletes an SMTP server; one that is already gone is "SMTP server <id> not found".
pub fn delete_smtp_server_internal(conn: &Connection, id: i32) -> Result<(), String> {
    crate::db::delete_smtp_server(conn, id)
        .map_err(|e| db_write_error(e, "SMTP server", i64::from(id)))
}

pub async fn test_smtp_connection(host: String, port: i32) -> Result<String, String> {
    if port <= 0 || port > 65535 {
        return Err("Invalid port number".to_string());
    }
    let addr = format!("{}:{}", host, port);
    let connect_timeout = std::time::Duration::from_secs(5);
    match tokio::time::timeout(connect_timeout, tokio::net::TcpStream::connect(&addr)).await {
        Ok(Ok(_stream)) => Ok(format!("Successfully connected to {}:{}", host, port)),
        Ok(Err(e)) => Err(format!("Failed to connect to {}:{}: {}", host, port, e)),
        Err(_) => Err(format!("Connection to {}:{} timed out", host, port)),
    }
}

pub fn get_email_templates(state: State<DbState>) -> Result<Vec<EmailTemplate>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_email_templates(&conn).map_err(|e| format!("Database error: {}", e))
}

pub fn create_email_template(
    name: String,
    subject: String,
    content: String,
    state: State<DbState>,
) -> Result<i32, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::create_email_template(&conn, &name, &subject, &content)
        .map_err(|e| format!("Database error: {}", e))
}

pub fn update_email_template(
    id: i32,
    name: String,
    subject: String,
    content: String,
    state: State<DbState>,
) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_email_template_internal(&conn, id, &name, &subject, &content)
}

pub fn update_email_template_internal(
    conn: &Connection,
    id: i32,
    name: &str,
    subject: &str,
    content: &str,
) -> Result<(), String> {
    crate::db::update_email_template(conn, id, name, subject, content)
        .map_err(|e| db_write_error(e, "email template", i64::from(id)))
}

pub fn delete_email_template(id: i32, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_email_template_internal(&conn, id)
}

/// Deletes an email template; one that is already gone is "email template <id> not found".
pub fn delete_email_template_internal(conn: &Connection, id: i32) -> Result<(), String> {
    crate::db::delete_email_template(conn, id)
        .map_err(|e| db_write_error(e, "email template", i64::from(id)))
}

pub fn replace_email_template_variables(template: &str, lead: &Lead) -> String {
    template
        .replace("{{name}}", &lead.name)
        .replace("{{company}}", &lead.company)
        .replace("{{email}}", &lead.email)
        .replace("{{phone}}", &lead.phone)
}

pub async fn send_email_outreach(
    app_handle: AppHandle,
    smtp_id: i32,
    template_id: i32,
    lead_ids: Vec<i32>,
) -> Result<(), String> {
    let app_handle_clone = app_handle.clone();
    tokio::spawn(async move {
        let Ok(db_state) = app_handle_clone.state::<DbState>() else {
            tracing::error!(target: "outreach", "database state missing; background task aborted");
            return;
        };
        let _ = send_email_outreach_internal(
            Some(&app_handle_clone),
            &db_state.conn,
            smtp_id,
            template_id,
            lead_ids,
        )
        .await;
    });
    Ok(())
}

pub async fn send_email_outreach_internal(
    app_handle: Option<&AppHandle>,
    conn_mutex: &std::sync::Mutex<Connection>,
    smtp_id: i32,
    template_id: i32,
    lead_ids: Vec<i32>,
) -> Result<(), String> {
    use crate::models::{
        EmailOutreachCompletePayload, EmailOutreachHistory, EmailOutreachLogPayload,
        EmailOutreachProgressPayload,
    };
    use lettre::message::header::ContentType;
    use lettre::transport::smtp::authentication::Credentials;
    use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

    if let Some(app) = app_handle {
        let _ = app.emit(
            "email-outreach-progress",
            EmailOutreachProgressPayload {
                progress: 0.0,
                status: "running".to_string(),
                message: "Starting email outreach...".to_string(),
            },
        );
    }

    let (smtp_server, template) = {
        let conn_guard = conn_mutex
            .lock()
            .map_err(|e| format!("Database lock error: {}", e))?;
        let smtp = crate::db::get_smtp_server_by_id(&conn_guard, smtp_id)
            .map_err(|e| format!("Database error: {}", e))?
            .ok_or_else(|| format!("SMTP server with ID {} not found", smtp_id))?;
        let tpl = crate::db::get_email_template_by_id(&conn_guard, template_id)
            .map_err(|e| format!("Database error: {}", e))?
            .ok_or_else(|| format!("Email template with ID {} not found", template_id))?;
        (smtp, tpl)
    };

    if lead_ids.is_empty() {
        if let Some(app) = app_handle {
            let _ = app.emit(
                "email-outreach-progress",
                EmailOutreachProgressPayload {
                    progress: 100.0,
                    status: "completed".to_string(),
                    message: "No leads selected.".to_string(),
                },
            );
            let _ = app.emit(
                "email-outreach-complete",
                EmailOutreachCompletePayload {
                    total_sent: 0,
                    message: "No leads selected; no emails were sent.".to_string(),
                },
            );
        }
        return Ok(());
    }

    let mut total_sent = 0;

    for (idx, &lead_id) in lead_ids.iter().enumerate() {
        let lead_res = {
            let conn_guard = conn_mutex.lock().unwrap();
            get_lead_details_internal(&conn_guard, lead_id)
        };

        let lead = match lead_res {
            Ok(l) => l,
            Err(e) => {
                let err_msg = format!("Lead ID {} not found: {}", lead_id, e);
                if let Some(app) = app_handle {
                    let _ = app.emit(
                        "email-outreach-log",
                        EmailOutreachLogPayload {
                            message: err_msg.clone(),
                        },
                    );
                }
                continue;
            }
        };

        let trimmed_email = lead.email.trim();
        if trimmed_email.is_empty() || !trimmed_email.contains('@') {
            let log_msg = format!(
                "Skipping lead '{}' (ID {}): No valid email address",
                lead.name, lead_id
            );
            let history = EmailOutreachHistory {
                id: None,
                lead_id,
                template_id,
                smtp_id,
                status: "SKIPPED".to_string(),
                error_message: Some("No valid email address".to_string()),
                sent_at: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
            };
            {
                let conn_guard = conn_mutex.lock().unwrap();
                let _ = crate::db::log_email_outreach_attempt(&conn_guard, &history);
            }
            if let Some(app) = app_handle {
                let _ = app.emit(
                    "email-outreach-log",
                    EmailOutreachLogPayload { message: log_msg },
                );
                let progress_val = ((idx + 1) as f64 / lead_ids.len() as f64) * 100.0;
                let _ = app.emit(
                    "email-outreach-progress",
                    EmailOutreachProgressPayload {
                        progress: progress_val,
                        status: "running".to_string(),
                        message: format!("Processed {}/{} leads", idx + 1, lead_ids.len()),
                    },
                );
            }
            continue;
        }

        let interpolated_subject = replace_email_template_variables(&template.subject, &lead);
        let interpolated_body = replace_email_template_variables(&template.content, &lead);

        let from_str = if smtp_server.from_name.trim().is_empty() {
            smtp_server.from_email.clone()
        } else {
            format!("{} <{}>", smtp_server.from_name, smtp_server.from_email)
        };

        let to_str = if lead.name.trim().is_empty() {
            trimmed_email.to_string()
        } else {
            format!("{} <{}>", lead.name, trimmed_email)
        };

        let from_header = match from_str.parse() {
            Ok(h) => h,
            Err(e) => {
                let err_msg = format!("Invalid from header: {}", e);
                if let Some(app) = app_handle {
                    let _ = app.emit(
                        "email-outreach-log",
                        EmailOutreachLogPayload { message: err_msg },
                    );
                }
                continue;
            }
        };

        let to_header = match to_str.parse() {
            Ok(h) => h,
            Err(_) => match trimmed_email.parse() {
                Ok(h) => h,
                Err(e) => {
                    let err_msg =
                        format!("Invalid recipient email address for {}: {}", lead.name, e);
                    if let Some(app) = app_handle {
                        let _ = app.emit(
                            "email-outreach-log",
                            EmailOutreachLogPayload { message: err_msg },
                        );
                    }
                    continue;
                }
            },
        };

        let email_builder = Message::builder()
            .from(from_header)
            .to(to_header)
            .subject(interpolated_subject)
            .header(ContentType::TEXT_HTML)
            .body(interpolated_body);

        let send_result = match email_builder {
            Ok(email_msg) => {
                let security_upper = smtp_server.security.to_uppercase();
                let creds =
                    Credentials::new(smtp_server.username.clone(), smtp_server.password.clone());

                let transport_res: Result<AsyncSmtpTransport<Tokio1Executor>, String> =
                    if security_upper == "NONE" {
                        Ok(AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(
                            &smtp_server.host,
                        )
                        .port(smtp_server.port as u16)
                        .credentials(creds)
                        .build())
                    } else if security_upper == "SSL_TLS"
                        || security_upper == "SSL/TLS"
                        || security_upper == "TLS"
                        || security_upper == "SSL"
                    {
                        AsyncSmtpTransport::<Tokio1Executor>::relay(&smtp_server.host)
                            .map_err(|e| format!("SMTP TLS relay error: {}", e))
                            .map(|b| b.port(smtp_server.port as u16).credentials(creds).build())
                    } else {
                        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_server.host)
                            .map_err(|e| format!("SMTP STARTTLS relay error: {}", e))
                            .map(|b| b.port(smtp_server.port as u16).credentials(creds).build())
                    };

                match transport_res {
                    Ok(transport) => transport.send(email_msg).await.map_err(|e| e.to_string()),
                    Err(e) => Err(e),
                }
            }
            Err(e) => Err(format!("Failed to build email message: {}", e)),
        };

        let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();

        match send_result {
            Ok(_) => {
                total_sent += 1;
                let history = EmailOutreachHistory {
                    id: None,
                    lead_id,
                    template_id,
                    smtp_id,
                    status: "SUCCESS".to_string(),
                    error_message: None,
                    sent_at: now.clone(),
                };
                {
                    let conn_guard = conn_mutex.lock().unwrap();
                    let _ = crate::db::log_email_outreach_attempt(&conn_guard, &history);
                    let _ = conn_guard.execute(
                        "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            lead_id,
                            "Email Outreach",
                            format!("Sent email template '{}' to {}", template.name, lead.email),
                            &now,
                            "System"
                        ],
                    );
                    let _ = conn_guard.execute(
                        "UPDATE leads SET last_activity = ?1 WHERE id = ?2",
                        rusqlite::params![&now, lead_id],
                    );
                }

                if let Some(app) = app_handle {
                    let _ = app.emit(
                        "email-outreach-log",
                        EmailOutreachLogPayload {
                            message: format!(
                                "Successfully sent email to {} ({})",
                                lead.name, lead.email
                            ),
                        },
                    );
                }
            }
            Err(err_msg) => {
                let history = EmailOutreachHistory {
                    id: None,
                    lead_id,
                    template_id,
                    smtp_id,
                    status: "FAILED".to_string(),
                    error_message: Some(err_msg.clone()),
                    sent_at: now.clone(),
                };
                {
                    let conn_guard = conn_mutex.lock().unwrap();
                    let _ = crate::db::log_email_outreach_attempt(&conn_guard, &history);
                    let _ = conn_guard.execute(
                        "INSERT INTO activities (lead_id, activity_type, content, created_at, performed_by) VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            lead_id,
                            "Email Outreach",
                            format!("Failed to send email to {}: {}", lead.email, err_msg),
                            &now,
                            "System"
                        ],
                    );
                }

                if let Some(app) = app_handle {
                    let _ = app.emit(
                        "email-outreach-log",
                        EmailOutreachLogPayload {
                            message: format!(
                                "Failed sending email to {} ({}): {}",
                                lead.name, lead.email, err_msg
                            ),
                        },
                    );
                }
            }
        }

        if let Some(app) = app_handle {
            let progress_val = ((idx + 1) as f64 / lead_ids.len() as f64) * 100.0;
            let _ = app.emit(
                "email-outreach-progress",
                EmailOutreachProgressPayload {
                    progress: progress_val,
                    status: "running".to_string(),
                    message: format!("Processed {}/{} leads", idx + 1, lead_ids.len()),
                },
            );
        }
    }

    if let Some(app) = app_handle {
        let _ = app.emit(
            "email-outreach-complete",
            EmailOutreachCompletePayload {
                total_sent,
                message: format!("Email outreach completed. {} emails sent.", total_sent),
            },
        );
    }

    Ok(())
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct GroupCategoryInfo {
    pub id: i32,
    pub name: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct GroupMemberDetail {
    pub identity_id: Option<i64>,
    pub external_id: Option<String>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub participant_role: String,
    pub lead_id: Option<i32>,
    pub lead_name: Option<String>,
    pub categories: Vec<GroupCategoryInfo>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct GroupMemberScanWarning {
    pub stage: String,
    pub code: String,
    pub context: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct GroupMemberDirectSnapshotDiagnostics {
    pub attempted: bool,
    pub complete: bool,
    pub member_count: usize,
    pub warning: Option<GroupMemberScanWarning>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct GroupMemberLocalEvidenceDiagnostics {
    pub messages_scanned: usize,
    pub participant_uid_count: usize,
    pub sender_uid_count: usize,
    pub mention_uid_count: usize,
    pub reaction_uid_count: usize,
    pub quote_owner_uid_count: usize,
    pub total_uid_count: usize,
    pub committed_uid_count: usize,
    pub rejected_uid_count: usize,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct GroupMemberGroupLinkDiagnostics {
    pub attempted: bool,
    pub pages_attempted: usize,
    pub pages_succeeded: usize,
    pub items_inspected: usize,
    pub committed_uid_count: usize,
    pub link_retrieved: bool,
    pub warning: Option<GroupMemberScanWarning>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct GroupMemberProfileHydrationDiagnostics {
    pub attempted: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub warnings: Vec<GroupMemberScanWarning>,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct ImportMemberItem {
    pub identity_id: Option<i64>,
    pub external_id: Option<String>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub phone: Option<String>,
}

struct CollectedGroupMemberEvidence {
    external_ids: Vec<String>,
}

fn normalized_group_member_uid(value: &str) -> Option<String> {
    let normalized = value.trim();
    let lowercase = normalized.to_ascii_lowercase();
    (!normalized.is_empty() && !matches!(lowercase.as_str(), "0" | "-1" | "null" | "undefined"))
        .then(|| normalized.to_string())
}

fn collect_group_member_local_evidence(
    conn: &rusqlite::Connection,
    conversation_id: i64,
) -> Result<CollectedGroupMemberEvidence, String> {
    let mut statement = conn
        .prepare(
            "SELECT source, external_id
             FROM (
                 SELECT 'participant' AS source, ci.external_id AS external_id
                 FROM conversation_participants cp
                 JOIN channel_identities ci ON ci.id = cp.identity_id
                 WHERE cp.conversation_id = ?1 AND cp.left_at IS NULL

                 UNION ALL

                 SELECT 'sender', ci.external_id
                 FROM messages m
                 JOIN channel_identities ci ON ci.id = m.sender_identity_id
                 WHERE m.conversation_id = ?1 AND m.sender_identity_id IS NOT NULL

                 UNION ALL

                 SELECT 'mention', COALESCE(ci.external_id, mm.external_id)
                 FROM message_mentions mm
                 JOIN messages m ON m.id = mm.message_id
                 LEFT JOIN channel_identities ci ON ci.id = mm.identity_id
                 WHERE m.conversation_id = ?1

                 UNION ALL

                 SELECT 'reaction', mr.actor_external_id
                 FROM message_reactions mr
                 JOIN messages m ON m.id = mr.message_id
                 WHERE m.conversation_id = ?1 AND mr.removed_at IS NULL

                 UNION ALL

                 SELECT 'quote_owner', ci.external_id
                 FROM messages m
                 JOIN channel_identities ci ON ci.id = m.reply_sender_identity_id
                 WHERE m.conversation_id = ?1 AND m.reply_sender_identity_id IS NOT NULL
             )
             WHERE external_id IS NOT NULL AND TRIM(external_id) <> ''",
        )
        .map_err(|error| format!("Database prepare error: {error}"))?;
    let rows = statement
        .query_map([conversation_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| format!("Database query error: {error}"))?;

    let mut participants = HashSet::new();
    let mut senders = HashSet::new();
    let mut mentions = HashSet::new();
    let mut reactions = HashSet::new();
    let mut quote_owners = HashSet::new();
    let mut all = HashSet::new();
    let mut rejected_uid_count = 0;

    for row in rows {
        let (source, external_id) = row.map_err(|error| format!("Row parse error: {error}"))?;
        let Some(external_id) = normalized_group_member_uid(&external_id) else {
            rejected_uid_count += 1;
            continue;
        };
        match source.as_str() {
            "participant" => {
                participants.insert(external_id.clone());
            }
            "sender" => {
                senders.insert(external_id.clone());
            }
            "mention" => {
                mentions.insert(external_id.clone());
            }
            "reaction" => {
                reactions.insert(external_id.clone());
            }
            "quote_owner" => {
                quote_owners.insert(external_id.clone());
            }
            _ => {}
        }
        all.insert(external_id);
    }

    let messages_scanned = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
            [conversation_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("Failed to count local group messages: {error}"))?
        .try_into()
        .map_err(|_| "Local message count exceeds platform limits".to_string())?;
    let mut external_ids = all.into_iter().collect::<Vec<_>>();
    external_ids.sort();

    Ok(CollectedGroupMemberEvidence {
        diagnostics: GroupMemberLocalEvidenceDiagnostics {
            messages_scanned,
            participant_uid_count: participants.len(),
            sender_uid_count: senders.len(),
            mention_uid_count: mentions.len(),
            reaction_uid_count: reactions.len(),
            quote_owner_uid_count: quote_owners.len(),
            total_uid_count: external_ids.len(),
            committed_uid_count: 0,
            rejected_uid_count,
        },
        external_ids,
    })
}

fn collect_group_member_external_ids(
    conn: &rusqlite::Connection,
    conversation_id: i64,
) -> Result<Vec<String>, String> {
    Ok(collect_group_member_local_evidence(conn, conversation_id)?.external_ids)
}

pub fn fetch_group_members_impl(
    conn: &rusqlite::Connection,
    conversation_id: i64,
) -> Result<Vec<GroupMemberDetail>, String> {
    let external_ids = collect_group_member_external_ids(conn, conversation_id)?;
    if external_ids.is_empty() {
        return Ok(Vec::new());
    }

    let channel: String = conn
        .query_row(
            "SELECT ca.channel
             FROM channel_conversations cc
             JOIN channel_accounts ca ON ca.id = cc.channel_account_id
             WHERE cc.id = ?1",
            [conversation_id],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "zalo".to_string());

    let default_member_name = match channel.as_str() {
        "whatsapp" => "WhatsApp Member",
        "zalo" => "Zalo Member",
        _ => "Member",
    };

    let placeholders = (0..external_ids.len())
        .map(|index| format!("?{}", index + 3))
        .collect::<Vec<_>>()
        .join(", ");
    let query = format!(
        "WITH ranked_identities AS (
             SELECT
                 ci.id,
                 ci.external_id,
                 ci.display_name,
                 ci.avatar_url,
                 ci.lead_id,
                 ROW_NUMBER() OVER (
                     PARTITION BY ci.external_id
                     ORDER BY
                         CASE ci.identity_namespace WHEN 'zalo_uid' THEN 0 WHEN 'phone' THEN 0 WHEN 'user' THEN 1 ELSE 2 END,
                         CASE WHEN ci.display_name IS NOT NULL AND TRIM(ci.display_name) <> '' THEN 0 ELSE 1 END,
                         ci.id
                 ) AS identity_rank
             FROM channel_identities ci
             WHERE ci.channel = ?2 AND ci.external_id IN ({placeholders})
         )
         SELECT
             ci.id,
             ci.external_id,
             COALESCE(NULLIF(TRIM(ci.display_name), ''), '{default_member_name}'),
             ci.avatar_url,
             COALESCE((
                 SELECT cp.participant_role
                 FROM conversation_participants cp
                 JOIN channel_identities role_identity ON role_identity.id = cp.identity_id
                 WHERE cp.conversation_id = ?1 AND role_identity.external_id = ci.external_id
                 ORDER BY
                     CASE WHEN cp.left_at IS NULL THEN 0 ELSE 1 END,
                     CASE cp.participant_role WHEN 'admin' THEN 0 WHEN 'deputy' THEN 1 ELSE 2 END
                 LIMIT 1
             ), 'member') AS participant_role,
             l.id,
             l.name
         FROM ranked_identities ci
         LEFT JOIN leads l ON l.id = ci.lead_id
         WHERE ci.identity_rank = 1
         ORDER BY
             CASE participant_role WHEN 'admin' THEN 1 WHEN 'deputy' THEN 2 ELSE 3 END,
             COALESCE(NULLIF(TRIM(ci.display_name), ''), '{default_member_name}') ASC"
    );

    let mut values = Vec::<Value>::with_capacity(external_ids.len() + 2);
    values.push(conversation_id.into());
    values.push(channel.into());
    values.extend(external_ids.into_iter().map(Value::Text));

    let mut stmt = conn
        .prepare(&query)
        .map_err(|error| format!("Database prepare error: {error}"))?;

    let rows = stmt
        .query_map(params_from_iter(values.iter()), |row| {
            Ok((
                row.get::<_, Option<i64>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<i32>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| format!("Database query error: {}", e))?;

    let mut result = Vec::new();
    for row in rows {
        let (id_id, ext_id, name, avt, role, l_id, l_name) =
            row.map_err(|e| format!("Row parse error: {}", e))?;

        let mut categories = Vec::new();
        if let Some(target_lead_id) = l_id {
            let mut cat_stmt = conn
                .prepare(
                    "SELECT c.id, c.name
                     FROM categories c
                     JOIN lead_categories lc ON lc.category_id = c.id
                     WHERE lc.lead_id = ?1",
                )
                .map_err(|e| format!("Category prepare error: {}", e))?;

            let cat_rows = cat_stmt
                .query_map([target_lead_id], |c_row| {
                    Ok(GroupCategoryInfo {
                        id: c_row.get(0)?,
                        name: c_row.get(1)?,
                    })
                })
                .map_err(|e| format!("Category query error: {}", e))?;

            for cat in cat_rows {
                categories.push(cat.map_err(|error| format!("Category row error: {error}"))?);
            }
        }

        result.push(GroupMemberDetail {
            identity_id: id_id,
            external_id: ext_id,
            display_name: name,
            avatar_url: avt,
            participant_role: role,
            lead_id: l_id,
            lead_name: l_name,
            categories,
        });
    }

    Ok(result)
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
pub struct BatchImportGroupMembersRequest {
    pub conversation_id: i64,
    pub members: Vec<ImportMemberItem>,
    pub category_ids: Vec<i32>,
    pub new_category_name: Option<String>,
    pub group_title: String,
    pub skip_existing: Option<bool>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct BatchImportGroupMembersResult {
    pub imported_count: usize,
    pub updated_count: usize,
    pub skipped_count: usize,
    pub assigned_category_ids: Vec<i32>,
}

pub fn get_group_members_unrestricted(
    state: State<'_, DbState>,
    conversation_id: i64,
) -> Result<Vec<GroupMemberDetail>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;

    fetch_group_members_impl(&conn, conversation_id)
}

pub fn batch_import_group_members_to_leads(
    conversation_state: State<'_, ConversationState>,
    request: BatchImportGroupMembersRequest,
) -> Result<BatchImportGroupMembersResult, String> {
    batch_import_group_members_to_leads_impl(conversation_state.service.as_ref(), request)
}

pub(crate) fn batch_import_group_members_to_leads_impl(
    conversation_service: &crate::conversation::service::ConversationService,
    request: BatchImportGroupMembersRequest,
) -> Result<BatchImportGroupMembersResult, String> {
    let BatchImportGroupMembersRequest {
        conversation_id,
        members,
        category_ids,
        new_category_name,
        group_title: _,
        skip_existing,
    } = request;
    let repository_request = crate::conversation::repository::GroupMemberLeadImportRequest {
        conversation_id,
        members: members
            .into_iter()
            .map(
                |member| crate::conversation::repository::GroupMemberLeadImportItem {
                    identity_id: member.identity_id,
                    external_id: member.external_id,
                    phone: member.phone,
                },
            )
            .collect(),
        category_ids,
        new_category_name,
        skip_existing: skip_existing.unwrap_or(false),
    };
    let result = conversation_service
        .import_group_members_to_leads(&repository_request)
        .map_err(|error| format!("Failed to import Zalo group members: {error}"))?;

    Ok(BatchImportGroupMembersResult {
        imported_count: result.imported_count,
        updated_count: result.updated_count,
        skipped_count: result.skipped_count,
        assigned_category_ids: result.assigned_category_ids,
    })
}

#[derive(Debug, serde::Serialize)]
pub struct HardwareInfo {
    pub hardware_id: String,
    pub hostname: String,
    pub os_info: String,
}

pub fn get_hardware_id() -> Result<HardwareInfo, String> {
    use sha2::{Digest, Sha256};

    let hostname = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "unknown_host".to_string());

    let os_name = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "unknown_user".to_string());

    let raw_id = format!("{}:{}:{}:{}", os_name, arch, hostname, user);

    let mut hasher = Sha256::new();
    hasher.update(raw_id.as_bytes());
    let hash = format!("{:x}", hasher.finalize());

    let formatted_hwid = format!(
        "HWID-{}-{}-{}-{}",
        hash[0..4].to_uppercase(),
        hash[4..8].to_uppercase(),
        hash[8..12].to_uppercase(),
        hash[12..16].to_uppercase()
    );

    Ok(HardwareInfo {
        hardware_id: formatted_hwid,
        hostname,
        os_info: format!("{} ({})", os_name, arch),
    })
}

#[cfg(unix)]
fn open_export_file_unix_sync(file_path: &std::path::Path) -> Result<std::fs::File, String> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;

    struct FdGuard(libc::c_int);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe { libc::close(self.0) };
            }
        }
    }

    let components: Vec<_> = file_path.components().collect();
    if components.is_empty() {
        return Err("Invalid export path".to_string());
    }

    let (parent_components, file_component) = match components.split_last() {
        Some((last, rest)) => (rest, last),
        None => return Err("Invalid export path".to_string()),
    };

    let file_name = match file_component {
        std::path::Component::Normal(name) => name,
        _ => return Err("Export target filename is invalid".to_string()),
    };

    let mut current_fd = -1;
    let mut is_root = false;

    for (i, comp) in parent_components.iter().enumerate() {
        match comp {
            std::path::Component::RootDir => {
                let fd = unsafe {
                    libc::open(
                        c"/".as_ptr(),
                        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
                    )
                };
                if fd < 0 {
                    return Err("Failed to open root directory".to_string());
                }
                current_fd = fd;
                is_root = true;
            }
            std::path::Component::Normal(name) => {
                let mut name_c = name.as_bytes().to_vec();
                name_c.push(0);

                let next_fd = if current_fd >= 0 {
                    unsafe {
                        libc::openat(
                            current_fd,
                            name_c.as_ptr() as *const libc::c_char,
                            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                        )
                    }
                } else {
                    unsafe {
                        libc::open(
                            name_c.as_ptr() as *const libc::c_char,
                            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                        )
                    }
                };

                if next_fd < 0 {
                    let err = std::io::Error::last_os_error();
                    let mut comp_stat: libc::stat = unsafe { std::mem::zeroed() };
                    let stat_res = if current_fd >= 0 {
                        unsafe {
                            libc::fstatat(
                                current_fd,
                                name_c.as_ptr() as *const libc::c_char,
                                &mut comp_stat,
                                libc::AT_SYMLINK_NOFOLLOW,
                            )
                        }
                    } else {
                        unsafe {
                            libc::lstat(name_c.as_ptr() as *const libc::c_char, &mut comp_stat)
                        }
                    };

                    if current_fd >= 0 && (i > 0 || is_root) {
                        unsafe { libc::close(current_fd) };
                    }

                    if (stat_res == 0 && (comp_stat.st_mode & libc::S_IFMT) == libc::S_IFLNK)
                        || err.raw_os_error() == Some(libc::ELOOP)
                        || err.raw_os_error() == Some(libc::EMLINK)
                    {
                        return Err(
                            "Export path cannot contain symbolic links in parent directories"
                                .to_string(),
                        );
                    }
                    return Err(format!(
                        "Destination directory does not exist or cannot be accessed ({:?}): {}",
                        name, err
                    ));
                }

                if current_fd >= 0 && (i > 0 || is_root) {
                    unsafe { libc::close(current_fd) };
                }

                let mut dir_stat: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe { libc::fstat(next_fd, &mut dir_stat) } != 0
                    || (dir_stat.st_mode & libc::S_IFMT) != libc::S_IFDIR
                {
                    unsafe { libc::close(next_fd) };
                    return Err(format!(
                        "Destination component {:?} is not a directory",
                        name
                    ));
                }

                current_fd = next_fd;
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if current_fd >= 0 {
                    unsafe { libc::close(current_fd) };
                }
                return Err("Path traversal (..) is not permitted in export path".to_string());
            }
            std::path::Component::Prefix(_) => {}
        }
    }

    if current_fd < 0 {
        let fd = unsafe {
            libc::open(
                c".".as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err("Failed to open current working directory".to_string());
        }
        current_fd = fd;
    }

    let _parent_guard = FdGuard(current_fd);

    let mut file_name_c = file_name.as_bytes().to_vec();
    file_name_c.push(0);

    // Open target non-blocking without O_TRUNC to prevent hangs on existing FIFOs / named pipes
    let file_fd = unsafe {
        libc::openat(
            current_fd,
            file_name_c.as_ptr() as *const libc::c_char,
            libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            0o644,
        )
    };

    if file_fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ELOOP) || err.raw_os_error() == Some(libc::EMLINK) {
            return Err("Export to symbolic links is not permitted".to_string());
        }
        return Err(format!("Failed to open export file for writing: {}", err));
    }

    // Verify opened file descriptor is a regular file before truncation or writing
    let mut file_stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(file_fd, &mut file_stat) } != 0 {
        unsafe { libc::close(file_fd) };
        return Err("Failed to verify opened file descriptor".to_string());
    }

    if (file_stat.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe { libc::close(file_fd) };
        return Err("Export target must be a regular file".to_string());
    }

    // Safely truncate regular file to 0 bytes
    if unsafe { libc::ftruncate(file_fd, 0) } != 0 {
        unsafe { libc::close(file_fd) };
        return Err("Failed to truncate export file".to_string());
    }

    // Clear O_NONBLOCK flag so standard async writes via tokio/std behave normally
    let flags = unsafe { libc::fcntl(file_fd, libc::F_GETFL) };
    if flags >= 0 {
        unsafe { libc::fcntl(file_fd, libc::F_SETFL, flags & !libc::O_NONBLOCK) };
    }

    let std_file = unsafe { std::fs::File::from_raw_fd(file_fd) };
    Ok(std_file)
}

#[cfg(unix)]
async fn open_export_file_unix(file_path: &std::path::Path) -> Result<tokio::fs::File, String> {
    let path = file_path.to_path_buf();
    let std_file = tokio::task::spawn_blocking(move || open_export_file_unix_sync(&path))
        .await
        .map_err(|e| format!("Filesystem worker failed: {}", e))??;
    Ok(tokio::fs::File::from_std(std_file))
}

#[cfg(windows)]
fn open_export_file_windows_sync(file_path: &std::path::Path) -> Result<std::fs::File, String> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x00000400;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x00000010;
    const FILE_TYPE_DISK: u32 = 0x0001;

    #[repr(C)]
    #[allow(non_snake_case)]
    struct BY_HANDLE_FILE_INFORMATION {
        dwFileAttributes: u32,
        ftCreationTime: [u32; 2],
        ftLastAccessTime: [u32; 2],
        ftLastWriteTime: [u32; 2],
        dwVolumeSerialNumber: u32,
        nFileSizeHigh: u32,
        nFileSizeLow: u32,
        nNumberOfLinks: u32,
        nFileIndexHigh: u32,
        nFileIndexLow: u32,
    }

    extern "system" {
        fn GetFileInformationByHandle(
            hFile: *mut std::ffi::c_void,
            lpFileInformation: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> i32;
        fn GetFileType(hFile: *mut std::ffi::c_void) -> u32;
        fn GetFinalPathNameByHandleW(
            hFile: *mut std::ffi::c_void,
            lpszFilePath: *mut u16,
            cchFilePath: u32,
            dwFlags: u32,
        ) -> u32;
        fn CloseHandle(hObject: *mut std::ffi::c_void) -> i32;
        fn CreateFileW(
            lpFileName: *const u16,
            dwDesiredAccess: u32,
            dwShareMode: u32,
            lpSecurityAttributes: *mut std::ffi::c_void,
            dwCreationDisposition: u32,
            dwFlagsAndAttributes: u32,
            hTemplateFile: *mut std::ffi::c_void,
        ) -> *mut std::ffi::c_void;
    }

    const GENERIC_READ: u32 = 0x80000000;
    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_WRITE: u32 = 2;
    const FILE_SHARE_DELETE: u32 = 4;
    const OPEN_EXISTING: u32 = 3;
    const INVALID_HANDLE_VALUE: *mut std::ffi::c_void = -1isize as *mut std::ffi::c_void;

    // 1. Step-by-step traversal: verify no ancestor directory is a symlink or junction
    let mut current = std::path::PathBuf::new();
    let components: Vec<_> = file_path.components().collect();
    if components.is_empty() {
        return Err("Invalid export path".to_string());
    }

    let (parent_components, _) = match components.split_last() {
        Some((last, rest)) => (rest, last),
        None => return Err("Invalid export path".to_string()),
    };

    for comp in parent_components {
        match comp {
            std::path::Component::ParentDir => {
                return Err("Path traversal (..) is not permitted in export path".to_string());
            }
            std::path::Component::CurDir => {}
            _ => {
                current.push(comp);
                let wide_path: Vec<u16> =
                    current.as_os_str().encode_wide().chain(Some(0)).collect();
                let dir_handle = unsafe {
                    CreateFileW(
                        wide_path.as_ptr(),
                        GENERIC_READ,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        std::ptr::null_mut(),
                        OPEN_EXISTING,
                        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                        std::ptr::null_mut(),
                    )
                };

                if dir_handle == INVALID_HANDLE_VALUE {
                    let err = std::io::Error::last_os_error();
                    return Err(format!(
                        "Destination directory does not exist or cannot be accessed ({:?}): {}",
                        current, err
                    ));
                }

                let mut dir_info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
                let ok = unsafe { GetFileInformationByHandle(dir_handle, &mut dir_info) };
                unsafe { CloseHandle(dir_handle) };

                if ok == 0 {
                    return Err(format!(
                        "Failed to verify directory information for {:?}",
                        current
                    ));
                }

                if (dir_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err(format!(
                        "Export path cannot contain symbolic links or junctions in parent directory ({:?})",
                        current
                    ));
                }
            }
        }
    }

    // 2. Open target file with FILE_FLAG_OPEN_REPARSE_POINT (0x00200000)
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);

    let std_file = options
        .open(file_path)
        .map_err(|e| format!("Failed to open export file for writing: {}", e))?;

    let raw_handle = std_file.as_raw_handle();

    let file_type = unsafe { GetFileType(raw_handle) };
    if file_type != FILE_TYPE_DISK {
        return Err("Export target must be a regular disk file".to_string());
    }

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(raw_handle, &mut info) };
    if ok == 0 {
        return Err("Failed to verify opened file handle information".to_string());
    }

    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err("Export to symbolic links or reparse points is not permitted".to_string());
    }

    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err("Export target cannot be a directory".to_string());
    }

    // 3. Post-open handle verification: query normalized kernel path from handle and ensure it matches expected path
    let mut path_buf = vec![0u16; 1024];
    let len = unsafe {
        GetFinalPathNameByHandleW(raw_handle, path_buf.as_mut_ptr(), path_buf.len() as u32, 0)
    };

    if len > 0 && (len as usize) < path_buf.len() {
        let final_path_os = std::ffi::OsString::from_wide(&path_buf[..len as usize]);
        let final_path_str = final_path_os.to_string_lossy();
        let target_str = file_path.to_string_lossy();
        let target_norm = target_str.trim_start_matches(r"\\?\").replace('/', r"\");
        let final_norm = final_path_str
            .trim_start_matches(r"\\?\")
            .replace('/', r"\");
        if !final_norm.eq_ignore_ascii_case(&target_norm) {
            return Err("Export destination was redirected during path resolution".to_string());
        }
    }

    Ok(std_file)
}

#[cfg(windows)]
async fn open_export_file_windows(file_path: &std::path::Path) -> Result<tokio::fs::File, String> {
    let path = file_path.to_path_buf();
    let std_file = tokio::task::spawn_blocking(move || open_export_file_windows_sync(&path))
        .await
        .map_err(|e| format!("Filesystem worker failed: {}", e))??;
    Ok(tokio::fs::File::from_std(std_file))
}

pub async fn write_leads_csv_to_path(
    file_path: &std::path::Path,
    content: &str,
) -> Result<std::path::PathBuf, String> {
    use tokio::io::AsyncWriteExt;

    // 1. Validate file extension
    match file_path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("csv") => {}
        _ => return Err("Only .csv files can be exported".to_string()),
    }

    // 2. Reject path traversal
    if file_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Path traversal (..) is not permitted in export path".to_string());
    }

    // 3. Open file descriptor atomically pinning ancestors with O_NOFOLLOW
    #[cfg(unix)]
    let mut file = open_export_file_unix(file_path).await?;

    #[cfg(windows)]
    let mut file = open_export_file_windows(file_path).await?;

    #[cfg(not(any(unix, windows)))]
    let mut file = {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        options
            .open(file_path)
            .await
            .map_err(|e| format!("Failed to open export file for writing: {}", e))?
    };

    // 4. Write content asynchronously and flush
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| format!("Failed to write export content: {}", e))?;

    file.flush()
        .await
        .map_err(|e| format!("Failed to flush export file: {}", e))?;

    Ok(file_path.to_path_buf())
}

/// Helper that orchestrates dialog resolution and file writing, enabling unit testing of full command workflows
pub async fn export_leads_csv_file_with_dialog<F>(
    _default_filename: &str,
    content: &str,
    save_dialog_fn: F,
) -> Result<Option<String>, String>
where
    F: FnOnce() -> Result<Option<std::path::PathBuf>, String> + Send + 'static,
{
    let selected_path = tokio::task::spawn_blocking(save_dialog_fn)
        .await
        .map_err(|e| format!("Dialog worker failed: {}", e))??;

    let file_path = match selected_path {
        Some(p) => p,
        None => return Ok(None),
    };

    let final_path = write_leads_csv_to_path(&file_path, content).await?;

    Ok(Some(final_path.to_string_lossy().into_owned()))
}

pub async fn export_leads_csv_file(
    app: AppHandle,
    default_filename: String,
    content: String,
) -> Result<Option<String>, String> {
    let dialog = app.ports().dialog.clone();
    let default_name = default_filename.clone();
    export_leads_csv_file_with_dialog(&default_filename, &content, move || {
        let request = SaveFileRequest {
            default_file_name: Some(default_name.clone()).filter(|name| !name.trim().is_empty()),
            filters: vec![FileFilter::new("CSV File (*.csv)", &["csv"])],
        };
        dialog
            .save_file(&request)
            .map_err(|e| format!("Invalid file path selected: {}", e))
    })
    .await
}

pub async fn pick_lead_import_file(app: AppHandle) -> Result<Option<String>, String> {
    let dialog = app.ports().dialog.clone();
    tokio::task::spawn_blocking(move || {
        let request = PickFileRequest {
            filters: vec![FileFilter::new(
                "Bảng tính (Excel, CSV)",
                &["xlsx", "xls", "csv"],
            )],
        };
        dialog
            .pick_file(&request)
            .map(|picked| picked.map(|p| p.to_string_lossy().into_owned()))
            .map_err(|e| format!("Đường dẫn tệp không hợp lệ: {}", e))
    })
    .await
    .map_err(|e| format!("Lỗi worker chọn tệp: {}", e))?
}

pub async fn inspect_lead_import_file(
    file_path: String,
    sheet_name: Option<String>,
) -> Result<crate::lead_importer::types::ImportInspection, String> {
    tokio::task::spawn_blocking(move || {
        crate::lead_importer::inspector::inspect_lead_file(
            std::path::Path::new(&file_path),
            sheet_name.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Lỗi worker kiểm tra tệp: {}", e))?
}

pub async fn execute_lead_import(
    app: AppHandle,
    options: crate::lead_importer::types::LeadImportOptions,
    on_progress: crate::host::Channel<crate::lead_importer::types::ImportProgress>,
    _state: State<'_, DbState>,
) -> Result<crate::lead_importer::types::ImportSummaryResult, String> {
    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        // Step 1: Parse input file in worker thread without acquiring DB lock
        let all_data_rows = crate::lead_importer::importer::parse_import_rows(&options)?;

        // Step 2: Acquire DB lock only for the atomic database operations
        let db_state = app_handle.state::<DbState>().map_err(|e| e.to_string())?;
        let mut conn = db_state
            .conn
            .lock()
            .map_err(|e| format!("Lỗi khóa CSDL: {}", e))?;

        // Step 3: Execute import loop and stream progress
        crate::lead_importer::importer::execute_lead_import_rows(
            &mut conn,
            &options,
            all_data_rows,
            |p| {
                let _ = on_progress.send(p.clone());
                let _ = app_handle.emit("lead-import-progress", &p);
            },
        )
    })
    .await
    .map_err(|e| format!("Lỗi luồng xử lý import: {}", e))?
}

pub async fn download_lead_import_template(
    app: AppHandle,
    format: String,
) -> Result<Option<String>, String> {
    let dialog = app.ports().dialog.clone();
    let is_excel = format.to_lowercase() == "xlsx" || format.to_lowercase() == "excel";
    let (default_name, bytes) = if is_excel {
        (
            "RustSale_Lead_Template.xlsx".to_string(),
            crate::lead_importer::template::generate_excel_lead_template()?,
        )
    } else {
        (
            "RustSale_Lead_Template.csv".to_string(),
            crate::lead_importer::template::generate_csv_lead_template(),
        )
    };

    let filter_name = if is_excel {
        "Excel File (*.xlsx)"
    } else {
        "CSV File (*.csv)"
    };
    let filter_ext = if is_excel { "xlsx" } else { "csv" };

    let selected_path = tokio::task::spawn_blocking(move || {
        let request = SaveFileRequest {
            default_file_name: Some(default_name),
            filters: vec![FileFilter::new(filter_name, &[filter_ext])],
        };
        dialog
            .save_file(&request)
            .map_err(|e| format!("Đường dẫn lưu tệp không hợp lệ: {}", e))
    })
    .await
    .map_err(|e| format!("Lỗi worker dialog: {}", e))??;

    let file_path = match selected_path {
        Some(p) => p,
        None => return Ok(None),
    };

    match file_path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case(filter_ext) => {}
        _ => {
            return Err(format!(
                "Định dạng tệp mẫu phải có phần mở rộng .{}",
                filter_ext
            ))
        }
    }

    if file_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Đường dẫn lưu tệp không hợp lệ (chứa ..)".to_string());
    }

    use tokio::io::AsyncWriteExt;

    #[cfg(unix)]
    let mut file = open_export_file_unix(&file_path).await?;

    #[cfg(windows)]
    let mut file = open_export_file_windows(&file_path).await?;

    #[cfg(not(any(unix, windows)))]
    let mut file = {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        options
            .open(&file_path)
            .await
            .map_err(|e| format!("Lỗi mở tệp mẫu để ghi: {}", e))?
    };

    file.write_all(&bytes)
        .await
        .map_err(|e| format!("Lỗi ghi tệp mẫu: {}", e))?;

    file.flush()
        .await
        .map_err(|e| format!("Lỗi đồng bộ tệp mẫu: {}", e))?;

    Ok(Some(file_path.to_string_lossy().into_owned()))
}

fn is_valid_release_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 32
        && !version.contains("..")
        && version
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_digit())
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

pub async fn install_portable_linux_update(version: String) -> Result<bool, String> {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = version;
        Err("Portable Linux update is only supported on Linux".to_string())
    }

    #[cfg(target_os = "linux")]
    {
        let clean_version = version.trim().trim_start_matches('v').to_string();
        if !is_valid_release_version(&clean_version) {
            return Err("Invalid update version format".to_string());
        }

        let download_url = format!(
            "https://rustsale.trantrongtri.com/v{}/RustSale%20CRM_{}_amd64.deb",
            clean_version, clean_version
        );

        // 1. Download package asynchronously
        let response = reqwest::get(&download_url)
            .await
            .map_err(|e| format!("Failed to download update: {}", e))?;

        if !response.status().is_success() {
            return Err(format!(
                "Update download failed with HTTP {}",
                response.status()
            ));
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("Failed to read update body: {}", e))?;

        // 2. Offload blocking filesystem and subprocess extraction/installation to spawn_blocking
        tokio::task::spawn_blocking(move || -> Result<bool, String> {
            let random_suffix: u64 = rand::random();
            let temp_dir = std::env::temp_dir().join(format!("rustsale-update-{}", random_suffix));
            std::fs::create_dir_all(&temp_dir)
                .map_err(|e| format!("Failed to create temporary directory: {}", e))?;

            let deb_path = temp_dir.join("rustsale.deb");
            if let Err(e) = std::fs::write(&deb_path, &bytes) {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(format!("Failed to write update package: {}", e));
            }

            let extracted_dir = temp_dir.join("extracted");
            if let Err(e) = std::fs::create_dir_all(&extracted_dir) {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(e.to_string());
            }

            let mut extracted = false;

            // Try 'ar x'
            if std::process::Command::new("ar")
                .args(["x", deb_path.to_str().unwrap_or("")])
                .current_dir(&temp_dir)
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                if let Ok(entries) = std::fs::read_dir(&temp_dir) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with("data.tar") {
                            let res = std::process::Command::new("tar")
                                .args(["-xf", &name, "-C", extracted_dir.to_str().unwrap_or("")])
                                .current_dir(&temp_dir)
                                .status();
                            if res.map(|s| s.success()).unwrap_or(false) {
                                extracted = true;
                                break;
                            }
                        }
                    }
                }
            }

            // Fallback: 7z
            if !extracted
                && std::process::Command::new("7z")
                    .args(["x", deb_path.to_str().unwrap_or(""), "-y"])
                    .current_dir(&temp_dir)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
            {
                if let Ok(entries) = std::fs::read_dir(&temp_dir) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with("data.tar") {
                            let _ = std::process::Command::new("7z")
                                .args([
                                    "x",
                                    &name,
                                    &format!("-o{}", extracted_dir.to_str().unwrap_or("")),
                                    "-y",
                                ])
                                .current_dir(&temp_dir)
                                .status();
                            extracted = true;
                            break;
                        }
                    }
                }
            }

            // Fallback: dpkg-deb
            if !extracted
                && std::process::Command::new("dpkg-deb")
                    .args([
                        "-x",
                        deb_path.to_str().unwrap_or(""),
                        extracted_dir.to_str().unwrap_or(""),
                    ])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
            {
                extracted = true;
            }

            if !extracted {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(
                    "Failed to extract update package (requires 'ar', '7z', or 'dpkg-deb')"
                        .to_string(),
                );
            }

            // 3. Install binaries & icons
            let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            let local_bin = std::path::PathBuf::from(&home).join(".local/bin");
            let local_apps = std::path::PathBuf::from(&home).join(".local/share/applications");
            let local_icons = std::path::PathBuf::from(&home).join(".local/share/icons");
            let _ = std::fs::create_dir_all(&local_bin);
            let _ = std::fs::create_dir_all(&local_apps);
            let _ = std::fs::create_dir_all(&local_icons);

            let src_bin_dir = extracted_dir.join("usr/bin");
            if src_bin_dir.exists() {
                if let Ok(entries) = std::fs::read_dir(&src_bin_dir) {
                    for entry in entries.flatten() {
                        let file_path = entry.path();
                        if file_path.is_file() {
                            let file_name = entry.file_name();
                            let target_path = local_bin.join(&file_name);

                            // Use install -m 755 to safely overwrite running executable
                            let _ = std::process::Command::new("install")
                                .args([
                                    "-m",
                                    "755",
                                    file_path.to_str().unwrap_or(""),
                                    target_path.to_str().unwrap_or(""),
                                ])
                                .status();

                            // Also update current executable path if different and writable
                            if let Ok(current_exe) = std::env::current_exe() {
                                if current_exe.file_name() == Some(&file_name)
                                    && current_exe != target_path
                                {
                                    let _ = std::process::Command::new("install")
                                        .args([
                                            "-m",
                                            "755",
                                            file_path.to_str().unwrap_or(""),
                                            current_exe.to_str().unwrap_or(""),
                                        ])
                                        .status();
                                }
                            }
                        }
                    }
                }
            }

            // Clean up legacy nested directories if present from earlier versions
            let nested_apps = local_apps.join("applications");
            if nested_apps.exists() {
                let _ = std::fs::remove_dir_all(&nested_apps);
            }
            let nested_icons = local_icons.join("icons");
            if nested_icons.exists() {
                let _ = std::fs::remove_dir_all(&nested_icons);
            }

            // Copy icon contents into ~/.local/share/icons
            let src_icons = extracted_dir.join("usr/share/icons");
            if src_icons.exists() {
                if let Ok(entries) = std::fs::read_dir(&src_icons) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        let _ = std::process::Command::new("cp")
                            .args([
                                "-r",
                                "-f",
                                "--remove-destination",
                                path.to_str().unwrap_or(""),
                                local_icons.to_str().unwrap_or(""),
                            ])
                            .status();
                    }
                }
            }

            // Copy .desktop files into ~/.local/share/applications and patch paths
            let src_apps = extracted_dir.join("usr/share/applications");
            if src_apps.exists() {
                if let Ok(entries) = std::fs::read_dir(&src_apps) {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_file() {
                            let file_name = entry.file_name();
                            let target_desktop = local_apps.join(&file_name);
                            if std::fs::copy(&path, &target_desktop).is_ok() {
                                if let Ok(content) = std::fs::read_to_string(&target_desktop) {
                                    let exec_path = local_bin.join("rustsale-crm");
                                    let mut new_lines = Vec::new();
                                    for line in content.lines() {
                                        if line.starts_with("Exec=") {
                                            new_lines
                                                .push(format!("Exec={} %U", exec_path.display()));
                                        } else if line.starts_with("Icon=") {
                                            new_lines.push("Icon=rustsale-crm".to_string());
                                        } else {
                                            new_lines.push(line.to_string());
                                        }
                                    }
                                    let _ = std::fs::write(&target_desktop, new_lines.join("\n"));
                                    #[cfg(unix)]
                                    {
                                        use std::os::unix::fs::PermissionsExt;
                                        let _ = std::fs::set_permissions(
                                            &target_desktop,
                                            std::fs::Permissions::from_mode(0o755),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Update desktop and icon databases
            let _ = std::process::Command::new("update-desktop-database")
                .arg(local_apps.to_str().unwrap_or(""))
                .status();

            let hicolor_dir = local_icons.join("hicolor");
            if hicolor_dir.exists() {
                let _ = std::process::Command::new("gtk-update-icon-cache")
                    .args(["-f", "-t", hicolor_dir.to_str().unwrap_or("")])
                    .status();
            }

            // Cleanup
            let _ = std::fs::remove_dir_all(&temp_dir);

            Ok(true)
        })
        .await
        .map_err(|e| format!("Update installation worker failed: {}", e))?
    }
}

pub fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(ipv4) => {
            let octets = ipv4.octets();
            if ipv4.is_loopback()
                || ipv4.is_private()
                || ipv4.is_link_local()
                || ipv4.is_broadcast()
                || ipv4.is_unspecified()
                || ipv4.is_multicast()
            {
                return false;
            }
            // 100.64.0.0/10 (Carrier-Grade NAT)
            if octets[0] == 100 && (octets[1] & 0xC0) == 64 {
                return false;
            }
            // 192.0.0.0/24 (IETF Protocol Assignments) and 192.0.2.0/24 (TEST-NET-1)
            if octets[0] == 192 && octets[1] == 0 && (octets[2] == 0 || octets[2] == 2) {
                return false;
            }
            // 198.51.100.0/24 (TEST-NET-2)
            if octets[0] == 198 && octets[1] == 51 && octets[2] == 100 {
                return false;
            }
            // 203.0.113.0/24 (TEST-NET-3)
            if octets[0] == 203 && octets[1] == 0 && octets[2] == 113 {
                return false;
            }
            // 198.18.0.0/15 (Benchmarking)
            if octets[0] == 198 && (octets[1] == 18 || octets[1] == 19) {
                return false;
            }
            // 240.0.0.0/4 (Reserved)
            if octets[0] >= 240 {
                return false;
            }
            true
        }
        std::net::IpAddr::V6(ipv6) => {
            if ipv6.is_loopback() || ipv6.is_unspecified() || ipv6.is_multicast() {
                return false;
            }
            let segments = ipv6.segments();
            // Unique local (fc00::/7)
            if (segments[0] & 0xfe00) == 0xfc00 {
                return false;
            }
            // Link-local (fe80::/10)
            if (segments[0] & 0xffc0) == 0xfe80 {
                return false;
            }
            // IPv4-mapped IPv6 address (::ffff:0:0/96)
            if let Some(ipv4) = ipv6.to_ipv4_mapped() {
                return is_public_ip(std::net::IpAddr::V4(ipv4));
            }
            true
        }
    }
}

pub const MAX_IMAGE_DOWNLOAD_BYTES: usize = 50 * 1024 * 1024; // 50MB
pub const MAX_BASE64_PAYLOAD_LEN: usize = 70 * 1024 * 1024; // ~50MB decoded

pub fn detect_image_format(bytes: &[u8]) -> Result<&'static str, String> {
    if let Some(kind) = infer::get(bytes) {
        match kind.extension() {
            "jpg" | "jpeg" => return Ok("jpg"),
            "png" => return Ok("png"),
            "webp" => return Ok("webp"),
            "gif" => return Ok("gif"),
            "bmp" => return Ok("bmp"),
            "ico" => return Ok("ico"),
            "tif" | "tiff" => return Ok("tiff"),
            "avif" => return Ok("avif"),
            _ => {}
        }
    }

    if bytes.len() >= 4 {
        if let Ok(text) = std::str::from_utf8(&bytes[..std::cmp::min(bytes.len(), 2048)]) {
            let trimmed = text.trim_start();
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with("<svg")
                || (lower.starts_with("<?xml") && lower.contains("<svg"))
                || (lower.starts_with("<!doctype svg") && lower.contains("<svg"))
            {
                return Ok("svg");
            }
        }
    }

    Err("Payload is not a recognized or supported image format".to_string())
}

pub async fn write_image_bytes_to_path(
    file_path: &std::path::Path,
    bytes: &[u8],
) -> Result<std::path::PathBuf, String> {
    use tokio::io::AsyncWriteExt;

    // 1. Validate file extension
    let valid_extensions = [
        "png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "ico", "tiff", "tif", "avif",
    ];
    match file_path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if valid_extensions.iter().any(|&e| ext.eq_ignore_ascii_case(e)) => {}
        _ => {
            return Err(
                "Destination file must have a valid image extension (.png, .jpg, .jpeg, .webp, .gif, .bmp, .svg, .ico, .tiff, .tif, .avif)"
                    .to_string(),
            )
        }
    }

    // 2. Reject path traversal
    if file_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Path traversal (..) is not permitted in destination path".to_string());
    }

    // 3. Write to temporary file adjacent to destination
    let parent = file_path
        .parent()
        .ok_or_else(|| "Invalid destination path: no parent directory".to_string())?;

    let file_stem = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let temp_name = format!(
        ".{}_{}_{}_{}.tmp",
        file_stem,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
        rand::random::<u32>()
    );
    let temp_path = parent.join(&temp_name);

    #[cfg(unix)]
    let mut file = open_export_file_unix(&temp_path).await?;

    #[cfg(windows)]
    let mut file = open_export_file_windows(&temp_path).await?;

    #[cfg(not(any(unix, windows)))]
    let mut file = {
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        options
            .open(&temp_path)
            .await
            .map_err(|e| format!("Failed to open temporary file for writing: {}", e))?
    };

    let write_res: Result<(), String> = async {
        file.write_all(bytes)
            .await
            .map_err(|e| format!("Failed to write image content: {}", e))?;
        file.flush()
            .await
            .map_err(|e| format!("Failed to flush temporary file: {}", e))?;
        drop(file);
        Ok(())
    }
    .await;

    if let Err(e) = write_res {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(e);
    }

    // 4. Atomically rename/replace temp_path -> file_path
    if let Err(e) = tokio::fs::rename(&temp_path, file_path).await {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("Failed to finalize destination image file: {}", e));
    }

    Ok(file_path.to_path_buf())
}

pub async fn download_image_http(initial_url_str: &str) -> Result<Vec<u8>, String> {
    download_image_http_internal(initial_url_str, is_public_ip, None).await
}

#[cfg(test)]
pub(crate) async fn download_image_http_test_helper<F>(
    initial_url_str: &str,
    ip_verifier: F,
    dns_override: Option<std::net::SocketAddr>,
) -> Result<Vec<u8>, String>
where
    F: Fn(std::net::IpAddr) -> bool,
{
    download_image_http_internal(initial_url_str, ip_verifier, dns_override).await
}

async fn download_image_http_internal<F>(
    initial_url_str: &str,
    ip_verifier: F,
    dns_override: Option<std::net::SocketAddr>,
) -> Result<Vec<u8>, String>
where
    F: Fn(std::net::IpAddr) -> bool,
{
    use futures_util::StreamExt;

    let mut current_url =
        url::Url::parse(initial_url_str).map_err(|e| format!("Invalid image URL: {}", e))?;

    let max_redirects = 5;
    for _ in 0..=max_redirects {
        let scheme = current_url.scheme();
        if scheme != "http" && scheme != "https" {
            return Err("Only http and https schemes are permitted for image download".to_string());
        }

        let host = current_url
            .host_str()
            .ok_or_else(|| "URL has no host".to_string())?
            .to_string();

        let port = current_url
            .port_or_known_default()
            .unwrap_or(if scheme == "https" { 443 } else { 80 });

        let host_port = format!("{}:{}", host, port);

        // Resolve DNS and strictly verify ALL resolved IP addresses
        let target_socket_addr = if let Some(override_addr) = dns_override {
            if !ip_verifier(override_addr.ip()) {
                return Err(format!(
                    "Host {} resolved to non-public address {}",
                    host,
                    override_addr.ip()
                ));
            }
            override_addr
        } else if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            if !ip_verifier(ip) {
                return Err(format!(
                    "Destination IP address {} is non-public/private",
                    ip
                ));
            }
            std::net::SocketAddr::new(ip, port)
        } else {
            let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host(&host_port)
                .await
                .map_err(|e| format!("Failed to resolve image host {}: {}", host, e))?
                .collect();

            if addrs.is_empty() {
                return Err(format!("No IP address found for host {}", host));
            }

            for socket_addr in &addrs {
                if !ip_verifier(socket_addr.ip()) {
                    return Err(format!(
                        "Host {} resolved to non-public address {}",
                        host,
                        socket_addr.ip()
                    ));
                }
            }

            addrs[0]
        };

        // Build pinned client with zero auto-redirects and explicit no_proxy
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve(&host, target_socket_addr)
            .build()
            .map_err(|e| format!("Failed to initialize HTTP client: {}", e))?;

        let response = client
            .get(current_url.as_str())
            .send()
            .await
            .map_err(|e| format!("Failed to download image from URL: {}", e))?;

        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .ok_or_else(|| format!("Redirect response {} missing Location header", status))?
                .to_str()
                .map_err(|_| "Invalid characters in Location header".to_string())?;

            current_url = current_url
                .join(location)
                .map_err(|e| format!("Invalid redirect target URL '{}': {}", location, e))?;
            continue;
        }

        if !status.is_success() {
            return Err(format!("Image download failed with HTTP status {}", status));
        }

        if let Some(cl) = response.content_length() {
            if cl as usize > MAX_IMAGE_DOWNLOAD_BYTES {
                return Err(format!(
                    "Image file exceeds size limit of {} MB",
                    MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
                ));
            }
        }

        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk_res) = stream.next().await {
            let chunk =
                chunk_res.map_err(|e| format!("Error while downloading image stream: {}", e))?;
            if bytes.len() + chunk.len() > MAX_IMAGE_DOWNLOAD_BYTES {
                return Err(format!(
                    "Image file exceeds size limit of {} MB",
                    MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
                ));
            }
            bytes.extend_from_slice(&chunk);
        }

        let _ = detect_image_format(&bytes)?;
        return Ok(bytes);
    }

    Err("Too many redirects while downloading image".to_string())
}

pub async fn resolve_image_bytes(
    url: Option<&str>,
    base64_data: Option<&str>,
) -> Result<Vec<u8>, String> {
    use base64::prelude::*;

    if let Some(b64) = base64_data {
        let trimmed = b64.trim();
        if trimmed.len() > MAX_BASE64_PAYLOAD_LEN {
            return Err(format!(
                "Base64 image data exceeds size limit of {} MB",
                MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
            ));
        }
        let clean_b64 = if let Some(idx) = trimmed.find(',') {
            &trimmed[idx + 1..]
        } else {
            trimmed
        };
        let bytes = BASE64_STANDARD
            .decode(clean_b64.trim())
            .map_err(|e| format!("Failed to decode base64 image data: {}", e))?;
        if bytes.len() > MAX_IMAGE_DOWNLOAD_BYTES {
            return Err(format!(
                "Image payload exceeds size limit of {} MB",
                MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
            ));
        }
        let _ = detect_image_format(&bytes)?;
        return Ok(bytes);
    }

    if let Some(u) = url {
        let trimmed = u.trim();
        if trimmed.starts_with("data:") {
            if trimmed.len() > MAX_BASE64_PAYLOAD_LEN {
                return Err(format!(
                    "Data URL image exceeds size limit of {} MB",
                    MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
                ));
            }
            let clean_b64 = if let Some(idx) = trimmed.find(',') {
                &trimmed[idx + 1..]
            } else {
                return Err("Invalid data URL format".to_string());
            };
            let bytes = BASE64_STANDARD
                .decode(clean_b64.trim())
                .map_err(|e| format!("Failed to decode data URL image: {}", e))?;
            if bytes.len() > MAX_IMAGE_DOWNLOAD_BYTES {
                return Err(format!(
                    "Image payload exceeds size limit of {} MB",
                    MAX_IMAGE_DOWNLOAD_BYTES / (1024 * 1024)
                ));
            }
            let _ = detect_image_format(&bytes)?;
            return Ok(bytes);
        }

        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return download_image_http(trimmed).await;
        }

        return Err("Unsupported image URL scheme".to_string());
    }

    Err("No image URL or data provided".to_string())
}

pub async fn save_image_file_with_dialog<F>(
    default_filename: Option<String>,
    url: Option<String>,
    base64_data: Option<String>,
    save_dialog_fn: F,
) -> Result<Option<String>, String>
where
    F: FnOnce(&str) -> Result<Option<std::path::PathBuf>, String> + Send + 'static,
{
    // 1. Prepare default filename for the dialog
    let default_name = default_filename
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if let Some(ref u) = url {
                if let Ok(parsed) = url::Url::parse(u) {
                    if let Some(mut segments) = parsed.path_segments() {
                        if let Some(last) = segments.next_back() {
                            let clean_last = last.split('?').next().unwrap_or(last);
                            if !clean_last.is_empty() && clean_last.contains('.') {
                                return clean_last.to_string();
                            }
                        }
                    }
                }
            }
            "image.png".to_string()
        });

    // 2. Open dialog FIRST before network/download side-effects
    let dialog_name = default_name.clone();
    let selected_path = tokio::task::spawn_blocking(move || save_dialog_fn(&dialog_name))
        .await
        .map_err(|e| format!("Dialog worker failed: {}", e))??;

    let file_path = match selected_path {
        Some(p) => p,
        None => return Ok(None), // User cancelled without incurring download
    };

    // 3. Acquire bytes (with bounded streaming, size caps, and SSRF protection)
    let bytes = resolve_image_bytes(url.as_deref(), base64_data.as_deref()).await?;
    if bytes.is_empty() {
        return Err("Image content is empty".to_string());
    }

    // 4. Validate image format and enforce strict format integrity on user-selected path
    let detected_ext = detect_image_format(&bytes)?;
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .ok_or_else(|| {
            format!(
                "Selected destination path must include a valid image extension (e.g. '.{}')",
                detected_ext
            )
        })?;

    let is_matching = match (detected_ext, ext.to_ascii_lowercase().as_str()) {
        ("jpg", "jpg" | "jpeg") => true,
        ("tiff", "tif" | "tiff") => true,
        (det, e) => det == e,
    };
    if !is_matching {
        return Err(format!(
            "Selected file extension '.{}' does not match detected image format '.{}'",
            ext, detected_ext
        ));
    }

    let final_path = write_image_bytes_to_path(&file_path, &bytes).await?;
    Ok(Some(final_path.to_string_lossy().into_owned()))
}

pub async fn save_image_file(
    app: AppHandle,
    default_filename: Option<String>,
    url: Option<String>,
    base64_data: Option<String>,
) -> Result<Option<String>, String> {
    let dialog = app.ports().dialog.clone();
    save_image_file_with_dialog(default_filename, url, base64_data, move |def_name| {
        let request = SaveFileRequest {
            default_file_name: Some(def_name.to_string()).filter(|name| !name.trim().is_empty()),
            filters: vec![
                FileFilter::new(
                    "Image Files (*.png, *.jpg, *.jpeg, *.webp, *.gif, *.svg, *.bmp, *.ico, *.avif, *.tiff)",
                    &[
                        "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif", "tiff",
                        "tif",
                    ],
                ),
                FileFilter::new("All Files (*.*)", &["*"]),
            ],
        };
        dialog
            .save_file(&request)
            .map_err(|e| format!("Invalid file path selected: {}", e))
    })
    .await
}

// ============================================================================
// Unified Template Management Center Commands (P1-C)
// ============================================================================

pub fn get_templates(
    filter: Option<crate::models::TemplateFilter>,
    state: State<DbState>,
) -> Result<Vec<crate::models::TemplateRecord>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_templates(&conn, filter.as_ref()).map_err(|e| format!("Database error: {}", e))
}

pub fn get_template_by_id(
    id: i64,
    state: State<DbState>,
) -> Result<Option<crate::models::TemplateRecord>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_template_by_id(&conn, id).map_err(|e| format!("Database error: {}", e))
}

/// The channels a multi-channel template can be written for.
pub const TEMPLATE_CHANNELS: [&str; 5] = ["zalo", "whatsapp", "messenger", "facebook", "email"];

/// Refuses a template channel the app does not know.
pub fn validate_template_channel(channel: &str) -> Result<(), String> {
    if TEMPLATE_CHANNELS.contains(&channel) {
        Ok(())
    } else {
        Err(format!(
            "invalid template channel: expected one of {}",
            TEMPLATE_CHANNELS.join(", ")
        ))
    }
}

pub fn create_template(
    input: crate::models::CreateTemplateInput,
    state: State<DbState>,
) -> Result<i64, String> {
    validate_template_channel(&input.channel)?;
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::create_template(&conn, &input).map_err(|e| format!("Database error: {}", e))
}

pub fn update_template(
    input: crate::models::UpdateTemplateInput,
    state: State<DbState>,
) -> Result<(), String> {
    validate_template_channel(&input.channel)?;
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    update_template_internal(&conn, &input)
}

pub fn update_template_internal(
    conn: &Connection,
    input: &crate::models::UpdateTemplateInput,
) -> Result<(), String> {
    validate_template_channel(&input.channel)?;
    crate::db::update_template(conn, input).map_err(|e| db_write_error(e, "template", input.id))
}

/// A write that touched no row means the target is gone: answer "<what> <id> not found".
pub fn require_changed(changed: usize, what: &str, id: i64) -> Result<(), String> {
    if changed == 0 {
        Err(format!("{what} {id} not found"))
    } else {
        Ok(())
    }
}

/// Maps a failed write to a clean message. A write that touched no row is reported as
/// "<what> <id> not found" so the API layer answers `not_found` instead of a silent success.
pub fn db_write_error(error: rusqlite::Error, what: &str, id: i64) -> String {
    match error {
        rusqlite::Error::QueryReturnedNoRows => format!("{what} {id} not found"),
        other => format!("Database error: {other}"),
    }
}

pub fn delete_template(id: i64, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_template_internal(&conn, id)
}

/// Deletes a template; one that is already gone is "template <id> not found".
pub fn delete_template_internal(conn: &Connection, id: i64) -> Result<(), String> {
    crate::db::delete_template(conn, id).map_err(|e| db_write_error(e, "template", id))
}

pub fn get_template_folders(
    state: State<DbState>,
) -> Result<Vec<crate::models::TemplateFolderRecord>, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::get_template_folders(&conn).map_err(|e| format!("Database error: {}", e))
}

pub fn create_template_folder(
    name: String,
    color: Option<String>,
    state: State<DbState>,
) -> Result<i64, String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::create_template_folder(&conn, &name, color.as_deref())
        .map_err(|e| format!("Database error: {}", e))
}

pub fn delete_template_folder(id: i64, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    delete_template_folder_internal(&conn, id)
}

/// Deletes a template folder; one that is already gone is "template folder <id> not found".
pub fn delete_template_folder_internal(conn: &Connection, id: i64) -> Result<(), String> {
    crate::db::delete_template_folder(conn, id)
        .map_err(|e| db_write_error(e, "template folder", id))
}

pub fn increment_template_usage(id: i64, state: State<DbState>) -> Result<(), String> {
    let conn = state
        .conn
        .lock()
        .map_err(|e| format!("Database lock error: {}", e))?;
    crate::db::increment_template_usage(&conn, id).map_err(|e| format!("Database error: {}", e))
}

#[cfg(test)]
mod security_audit_tests {
    use super::is_valid_release_version;
    use regex::Regex;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;

    const ALLOWED_PUBLIC_COMPILE_TIME_ENVS: &[&str] =
        &["VITE_SUPABASE_ANON_KEY", "RUSTSALE_BUILD_SUPABASE_ANON_KEY"];

    const FORBIDDEN_SECRET_KEYWORDS: &[&str] = &[
        "SECRET",
        "TOKEN",
        "PASSWORD",
        "PASSWD",
        "PRIVATE",
        "CREDENTIAL",
        "API_KEY",
        "APIKEY",
    ];

    #[test]
    fn validates_release_version_strictly() {
        assert!(is_valid_release_version("0.2.0"));
        assert!(is_valid_release_version("1.10.3-rc1"));
        assert!(!is_valid_release_version(""));
        assert!(!is_valid_release_version("../0.2.0"));
        assert!(!is_valid_release_version("0.2.0/../../etc"));
        assert!(!is_valid_release_version("0.2.0?foo=bar"));
        assert!(!is_valid_release_version("v0.2.0"));
        assert!(!is_valid_release_version("0.2.0..1"));
    }

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let entries = fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("failed to read directory {}: {e}", dir.display()));
        for entry in entries {
            let entry =
                entry.unwrap_or_else(|e| panic!("failed to read entry in {}: {e}", dir.display()));
            let file_type = entry
                .file_type()
                .unwrap_or_else(|e| panic!("failed to read file type in {}: {e}", dir.display()));
            let path = entry.path();
            if file_type.is_dir() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name == "target" || name.starts_with('.') {
                    continue;
                }
                collect_rs_files(&path, out);
            } else if file_type.is_file() && path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }

    fn is_allowed_public_compile_time_env(upper: &str) -> bool {
        if ALLOWED_PUBLIC_COMPILE_TIME_ENVS.contains(&upper) {
            return true;
        }
        // Public App IDs (*APP_ID) are allowed unless the name also carries a forbidden keyword.
        upper.ends_with("APP_ID")
            && !FORBIDDEN_SECRET_KEYWORDS
                .iter()
                .copied()
                .any(|kw| upper.contains(kw))
    }

    fn is_forbidden_compile_time_env(var_name: &str) -> bool {
        let upper = var_name.to_ascii_uppercase();
        if is_allowed_public_compile_time_env(&upper) {
            return false;
        }
        FORBIDDEN_SECRET_KEYWORDS
            .iter()
            .copied()
            .any(|kw| upper.contains(kw))
    }

    fn compile_time_env_regex() -> &'static Regex {
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| {
            Regex::new(r##"\b((?:option_)?env)\s*!\s*[\(\[\{]\s*(?:r#*)?"([^"]+)"#*"##)
                .expect("compile-time env regex must compile")
        })
    }

    fn find_forbidden_compile_time_secrets(source: &str) -> Vec<(usize, String, String)> {
        let mut violations = Vec::new();
        for caps in compile_time_env_regex().captures_iter(source) {
            let full = caps.get(0).expect("regex match must have group 0");
            let macro_name = caps.get(1).expect("regex match must have group 1").as_str();
            let var_name = caps.get(2).expect("regex match must have group 2").as_str();
            if is_forbidden_compile_time_env(var_name) {
                let line = source[..full.start()]
                    .bytes()
                    .filter(|&b| b == b'\n')
                    .count()
                    + 1;
                violations.push((line, macro_name.to_string(), var_name.to_string()));
            }
        }
        violations
    }

    #[test]
    fn forbidden_compile_time_env_detector_allows_public_keys_and_cargo_vars() {
        let option_env_macro = concat!("option_", "env!");
        let env_macro = concat!("e", "nv!");
        let sample = format!(
            r##"
            let a = {env_macro}("CARGO_MANIFEST_DIR");
            let b = {env_macro}("CARGO_PKG_VERSION");
            let c = {option_env_macro}("APP_ID");
            let d = {option_env_macro}("VITE_FACEBOOK_APP_ID");
            let e = {option_env_macro}("META_APP_ID");
            let f = {option_env_macro}("VITE_SUPABASE_ANON_KEY");
            let g = {option_env_macro}("RUSTSALE_BUILD_SUPABASE_ANON_KEY");
            let h = {option_env_macro}("RUSTSALE_BUILD_SUPABASE_URL");
            let i = my_{env_macro}("APP_SECRET");
            "##
        );
        let found = find_forbidden_compile_time_secrets(&sample);
        assert!(
            found.is_empty(),
            "expected public keys and Cargo build vars to be allowed, got: {found:?}"
        );
    }

    #[test]
    fn forbidden_compile_time_env_detector_flags_all_secret_keywords() {
        let option_env_macro = concat!("option_", "env!");
        let sample = format!(
            r##"
            let a = {option_env_macro}("APP_SECRET");
            let b = {option_env_macro}("api_token");
            let c = {option_env_macro}(r"DB_PASSWORD");
            let d = {option_env_macro}("DB_PASSWD");
            let e = {option_env_macro}("TAURI_SIGNING_PRIVATE_KEY");
            let f = {option_env_macro}("RSA_PRIVATE");
            let g = {option_env_macro}("AWS_CREDENTIAL");
            let h = {option_env_macro}("GOOGLE_APPLICATION_CREDENTIALS");
            let i = {option_env_macro}("OPENAI_API_KEY");
            let j = {option_env_macro}("STRIPE_APIKEY");
            let k = {option_env_macro}("SECRET_APP_ID");
            "##
        );
        let found: Vec<String> = find_forbidden_compile_time_secrets(&sample)
            .into_iter()
            .map(|(_, _, name)| name)
            .collect();
        assert_eq!(
            found,
            vec![
                "APP_SECRET",
                "api_token",
                "DB_PASSWORD",
                "DB_PASSWD",
                "TAURI_SIGNING_PRIVATE_KEY",
                "RSA_PRIVATE",
                "AWS_CREDENTIAL",
                "GOOGLE_APPLICATION_CREDENTIALS",
                "OPENAI_API_KEY",
                "STRIPE_APIKEY",
                "SECRET_APP_ID",
            ]
        );
    }

    #[test]
    fn forbidden_compile_time_env_detector_flags_env_and_all_delimiter_forms() {
        let option_env_macro = concat!("option_", "env!");
        let env_macro = concat!("e", "nv!");
        let sample = format!(
            r##"
            let a = {env_macro}("APP_SECRET");
            let b = std::{env_macro}("FACEBOOK_APP_SECRET", "must be set");
            let c = {env_macro}{{"DB_PASSWD"}};
            let d = {env_macro}["AWS_CREDENTIAL"];
            let e = {option_env_macro}{{"META_APP_SECRET"}};
            let f = {option_env_macro}["TAURI_SIGNING_PRIVATE_KEY"];
            let g = std::{option_env_macro}(
                r#"OAUTH_SECRET"#
            );
            "##
        );
        let found: Vec<(String, String)> = find_forbidden_compile_time_secrets(&sample)
            .into_iter()
            .map(|(_, macro_name, name)| (macro_name, name))
            .collect();
        assert_eq!(
            found,
            vec![
                ("env".to_string(), "APP_SECRET".to_string()),
                ("env".to_string(), "FACEBOOK_APP_SECRET".to_string()),
                ("env".to_string(), "DB_PASSWD".to_string()),
                ("env".to_string(), "AWS_CREDENTIAL".to_string()),
                ("option_env".to_string(), "META_APP_SECRET".to_string()),
                (
                    "option_env".to_string(),
                    "TAURI_SIGNING_PRIVATE_KEY".to_string()
                ),
                ("option_env".to_string(), "OAUTH_SECRET".to_string()),
            ]
        );
    }

    #[test]
    fn collect_rs_files_skips_hidden_target_and_symlink_loops() {
        let tmp = tempfile::tempdir().expect("tempdir should be created");
        let root = tmp.path();
        fs::create_dir_all(root.join("sub")).expect("create sub/");
        fs::create_dir_all(root.join("target")).expect("create target/");
        fs::create_dir_all(root.join(".hidden")).expect("create .hidden/");

        let good = root.join("good.rs");
        let nested = root.join("sub/nested.rs");
        fs::write(&good, "// ok\n").expect("write good.rs");
        fs::write(&nested, "// ok\n").expect("write nested.rs");
        fs::write(root.join("target/ignored.rs"), "// ignored\n").expect("write target file");
        fs::write(root.join(".hidden/ignored.rs"), "// ignored\n").expect("write hidden file");
        fs::write(root.join("README.md"), "# doc\n").expect("write non-rs file");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(root, root.join("loop_dir")).expect("create directory symlink loop");
            symlink(&good, root.join("linked.rs")).expect("create file symlink");
        }

        let mut collected = Vec::new();
        collect_rs_files(root, &mut collected);
        collected.sort();

        let mut expected = vec![good, nested];
        expected.sort();
        assert_eq!(collected, expected);
    }

    #[test]
    fn no_compile_time_env_for_secrets_in_crates_native_or_tauri() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(Path::parent)
            .expect("rustsale-core manifest should live under <repo>/crates/rustsale-core");

        assert!(
            !repo_root.join("native").exists(),
            "native/ crate was removed in #190"
        );

        let mut rs_files = Vec::new();
        for subdir in ["crates", "rul-core", "src-tauri"] {
            let scan_root = repo_root.join(subdir);
            assert!(
                scan_root.is_dir(),
                "expected scan directory to exist: {}",
                scan_root.display()
            );
            let before = rs_files.len();
            collect_rs_files(&scan_root, &mut rs_files);
            assert!(
                rs_files.len() > before,
                "expected at least one .rs file under {subdir}/"
            );
        }
        rs_files.sort();

        let mut violations = Vec::new();
        for path in &rs_files {
            let source = fs::read_to_string(path)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
            for (line, macro_name, var_name) in find_forbidden_compile_time_secrets(&source) {
                let rel = path.strip_prefix(repo_root).unwrap_or(path);
                violations.push(format!(
                    "{}:{line}: {macro_name}!({var_name:?})",
                    rel.display()
                ));
            }
        }

        assert!(
            violations.is_empty(),
            "compile-time env!/option_env! must not embed sensitive values in crates/, rul-core/, or src-tauri/:\n{}",
            violations.join("\n")
        );
    }
}
