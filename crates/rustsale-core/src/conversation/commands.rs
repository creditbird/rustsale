use super::service::ConversationService;
use super::whatsapp::login::WhatsAppLoginManager;
use super::whatsapp::supervisor::WhatsAppSupervisor;
use crate::host::State;
use std::sync::Arc;

#[derive(Clone)]
pub struct ConversationState {
    pub service: Arc<ConversationService>,
    pub whatsapp_supervisor: Arc<WhatsAppSupervisor>,
    pub whatsapp_login_manager: Arc<WhatsAppLoginManager>,
}

pub async fn start_whatsapp_qr_login(
    state: State<'_, ConversationState>,
    attempt_id: String,
) -> Result<(), String> {
    state
        .whatsapp_login_manager
        .start_qr_login(&attempt_id)
        .await
}

pub fn cancel_whatsapp_qr_login(
    state: State<'_, ConversationState>,
    attempt_id: String,
) -> Result<(), String> {
    state.whatsapp_login_manager.cancel_qr_login(&attempt_id)
}

pub fn get_managed_whatsapp_accounts(
    state: State<'_, ConversationState>,
) -> Result<Vec<crate::conversation::whatsapp::supervisor::ConnectedWhatsAppAccount>, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    state
        .whatsapp_supervisor
        .get_connected_accounts(&conn)
        .map_err(|e| e.to_string())
}

pub async fn disconnect_whatsapp_account(
    state: State<'_, ConversationState>,
    channel_account_id: i64,
) -> Result<(), String> {
    state
        .whatsapp_supervisor
        .disconnect_account(channel_account_id)
        .await
        .map_err(|e| e.to_string())
}

pub fn create_whatsapp_campaign(
    state: State<'_, ConversationState>,
    req: crate::conversation::whatsapp::campaign::CreateCampaignRequest,
) -> Result<i64, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::create_campaign(&conn, &req).map_err(|e| e.to_string())
}

pub fn populate_whatsapp_campaign_recipients(
    state: State<'_, ConversationState>,
    campaign_id: i64,
    recipients: Vec<crate::conversation::whatsapp::campaign::CampaignRecipientInput>,
    template: Option<String>,
) -> Result<usize, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::populate_recipients(
        &conn,
        campaign_id,
        &recipients,
        template.as_deref(),
    )
    .map_err(|e| e.to_string())
}

pub async fn start_whatsapp_campaign(
    state: State<'_, ConversationState>,
    campaign_id: i64,
) -> Result<(), String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::start_campaign(&conn, campaign_id)
        .map_err(|e| e.to_string())?;

    let db_path = state.service.repository.db_path().to_string();
    let supervisor = state.whatsapp_supervisor.clone();
    let cancel_token = supervisor.cancellation_token();
    tokio::spawn(async move {
        crate::conversation::whatsapp::campaign::run_campaign_worker(
            db_path,
            campaign_id,
            supervisor,
            cancel_token,
        )
        .await;
    });

    Ok(())
}

pub fn pause_whatsapp_campaign(
    state: State<'_, ConversationState>,
    campaign_id: i64,
) -> Result<(), String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::pause_campaign(&conn, campaign_id)
        .map_err(|e| e.to_string())
}

pub fn resume_whatsapp_campaign(
    state: State<'_, ConversationState>,
    campaign_id: i64,
) -> Result<(), String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::resume_campaign(&conn, campaign_id)
        .map_err(|e| e.to_string())
}

pub fn cancel_whatsapp_campaign(
    state: State<'_, ConversationState>,
    campaign_id: i64,
) -> Result<(), String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::cancel_campaign(&conn, campaign_id)
        .map_err(|e| e.to_string())
}

pub fn get_whatsapp_campaign(
    state: State<'_, ConversationState>,
    campaign_id: i64,
) -> Result<crate::conversation::whatsapp::campaign::WhatsAppCampaignRecord, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::get_campaign(&conn, campaign_id)
        .map_err(|e| e.to_string())
}

pub fn list_whatsapp_campaigns(
    state: State<'_, ConversationState>,
) -> Result<Vec<crate::conversation::whatsapp::campaign::WhatsAppCampaignRecord>, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::list_campaigns(&conn).map_err(|e| e.to_string())
}

pub fn get_whatsapp_campaign_recipients(
    state: State<'_, ConversationState>,
    campaign_id: i64,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<crate::conversation::whatsapp::campaign::CampaignRecipientRecord>, String> {
    let conn = crate::db::open_db_connection(state.service.repository.db_path())
        .map_err(|e| e.to_string())?;
    crate::conversation::whatsapp::campaign::get_campaign_recipients(
        &conn,
        campaign_id,
        limit,
        offset,
    )
    .map_err(|e| e.to_string())
}
