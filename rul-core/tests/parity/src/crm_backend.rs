//! The leads operations the `crm_contacts` suite exercises, behind one trait so the same scenarios
//! run against the legacy `rustsale-core` (golden fixtures) and the Rul `db` module (parity check).

use crate::{FixtureError, TempCoreDb};
use rusqlite::Connection;
use rustsale_core::commands::{
    add_lead_with_currency_internal, get_lead_details_internal, get_leads_internal,
    update_lead_status_internal, update_lead_with_currency_internal, validate_currency,
};
use rustsale_core::models::Lead;
use rustsale_core::paging::leads::{get_lead_owners, get_leads_page_internal, LeadQuery};
use rustsale_core::paging::like_pattern;
use std::any::Any;

/// One page of leads, as `paging::Page<Lead>` carries it.
pub struct PageOut {
    pub items: Vec<Lead>,
    pub total: u64,
    pub next_cursor: Option<String>,
}

/// Keeps a temporary database alive for the length of a scenario.
pub type Guard = Box<dyn Any>;

/// The operations of the `crm_contacts` suite. Errors are the user-facing strings of the core.
#[allow(clippy::too_many_arguments)]
pub trait CrmBackend {
    /// An open, freshly initialised database.
    type Db;
    fn new_db(&self) -> Result<(Guard, Self::Db), FixtureError>;
    /// Runs raw SQL against the database (fixture seeding only).
    fn exec_batch(&self, db: &mut Self::Db, sql: &str) -> Result<(), FixtureError>;
    fn validate_currency(&self, db: &mut Self::Db, raw: Option<&str>) -> Result<String, String>;
    fn like_pattern(&self, db: &mut Self::Db, raw: &str) -> String;
    fn add_lead(
        &self,
        db: &mut Self::Db,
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
    ) -> Result<i32, String>;
    fn get_lead(&self, db: &mut Self::Db, id: i32) -> Result<Lead, String>;
    fn list_leads(&self, db: &mut Self::Db) -> Result<Vec<Lead>, String>;
    fn update_lead(
        &self,
        db: &mut Self::Db,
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
    ) -> Result<(), String>;
    fn update_status(&self, db: &mut Self::Db, id: i32, status: String) -> Result<(), String>;
    fn page(
        &self,
        db: &mut Self::Db,
        query: &LeadQuery,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<PageOut, String>;
    fn owners(&self, db: &mut Self::Db) -> Result<Vec<String>, String>;
}

/// The legacy `crates/rustsale-core` implementation (source of the golden fixtures).
pub struct Legacy;

impl CrmBackend for Legacy {
    type Db = Connection;

    fn new_db(&self) -> Result<(Guard, Connection), FixtureError> {
        let (temp, conn) = TempCoreDb::new()?;
        Ok((Box::new(temp), conn))
    }

    fn exec_batch(&self, db: &mut Connection, sql: &str) -> Result<(), FixtureError> {
        db.execute_batch(sql)?;
        Ok(())
    }

    fn validate_currency(&self, _db: &mut Connection, raw: Option<&str>) -> Result<String, String> {
        validate_currency(raw)
    }

    fn like_pattern(&self, _db: &mut Connection, raw: &str) -> String {
        like_pattern(raw)
    }

    fn add_lead(
        &self,
        db: &mut Connection,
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
        add_lead_with_currency_internal(
            db, name, company, status, value, owner, email, phone, about, address, currency,
        )
    }

    fn get_lead(&self, db: &mut Connection, id: i32) -> Result<Lead, String> {
        get_lead_details_internal(db, id)
    }

    fn list_leads(&self, db: &mut Connection) -> Result<Vec<Lead>, String> {
        get_leads_internal(db)
    }

    fn update_lead(
        &self,
        db: &mut Connection,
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
        update_lead_with_currency_internal(
            db, id, name, company, status, value, owner, email, phone, about, address, currency,
        )
    }

    fn update_status(&self, db: &mut Connection, id: i32, status: String) -> Result<(), String> {
        update_lead_status_internal(db, id, status)
    }

    fn page(
        &self,
        db: &mut Connection,
        query: &LeadQuery,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<PageOut, String> {
        let p = get_leads_page_internal(db, query, cursor, limit).map_err(|e| e.to_string())?;
        Ok(PageOut {
            items: p.items,
            total: p.total,
            next_cursor: p.next_cursor,
        })
    }

    fn owners(&self, db: &mut Connection) -> Result<Vec<String>, String> {
        get_lead_owners(db).map_err(|e| e.to_string())
    }
}
