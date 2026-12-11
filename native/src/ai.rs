//! The AI copilot: proposals and the lead evidence context.

use crate::error::CoreApiError;
use crate::runtime::{id32, id64, on_blocking, state_of};
use nsh_core::JsonValue;
use nsh_core::prelude::*;
use rustsale_core::ai::commands as ai;
use rustsale_core::commands::DbState;

/// A JS number as a lead id, refusing anything that is not a whole, non-negative `i32`.
fn lead_id(value: JsonValue) -> Result<i32, CoreApiError> {
    id32(value)
}

/// The local AI copilot: reads and updates AI action proposals and lead evidence in the CRM ledger.
#[module]
pub struct Ai;

#[module]
impl Ai {
    /// AI action proposals of one status (`PENDING`, `APPROVED`, `REJECTED`, `APPLIED`), or of
    /// every status when `status` is empty or `ALL`; newest first.
    pub async fn proposals(status: Option<String>) -> Result<JsonValue, JsError> {
        on_blocking(move |h| {
            let state = state_of::<DbState>(&h)?;
            Ok::<_, CoreApiError>(ai::list_ai_proposals(status, state)?)
        })
        .await
    }

    /// Saves the reviewer's edit of the text of a pending proposal `proposalId`. Review it
    /// afterwards to approve the edited text.
    pub async fn edit_proposal(
        proposal_id: JsonValue,
        content: String,
    ) -> Result<JsonValue, JsError> {
        let proposal = id64(proposal_id)?;
        on_blocking(move |h| {
            let state = state_of::<DbState>(&h)?;
            Ok::<_, CoreApiError>(ai::edit_ai_proposal_content(proposal, content, state)?)
        })
        .await
    }

    /// Reviews proposal `proposalId` as `APPROVED`, `REJECTED`, `APPLIED` or `PENDING`, recording
    /// `reviewer`.
    pub async fn review_proposal(
        proposal_id: JsonValue,
        status: String,
        reviewer: String,
    ) -> Result<JsonValue, JsError> {
        let proposal = id64(proposal_id)?;
        on_blocking(move |h| {
            let state = state_of::<DbState>(&h)?;
            Ok::<_, CoreApiError>(ai::review_ai_proposal(proposal, status, reviewer, state)?)
        })
        .await
    }

    /// The CRM evidence of lead `leadId` that the copilot reads: the lead, its deal, recent
    /// messages and the journey stage.
    pub async fn lead_evidence_context(lead_id_: JsonValue) -> Result<JsonValue, JsError> {
        let lead = lead_id(lead_id_)?;
        on_blocking(move |h| {
            let state = state_of::<DbState>(&h)?;
            Ok::<_, CoreApiError>(ai::get_lead_evidence_context(lead, state)?)
        })
        .await
    }
}
