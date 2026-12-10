//! Suite 5: CRM domain operations assigned to `rustsale_crm_exec` — deals, categories,
//! templates & folders, campaigns & steps, currency/language settings, and outreach/email templates.

use crate::{
    is_rfc3339_utc, is_rfc3339_utc_z, FixtureCase, FixtureError, TempCoreDb, FIXTURE_SCHEMA_VERSION,
};
use rusqlite::Connection;
use rustsale_core::commands::{
    create_deal_internal, delete_deal_internal, get_currency_settings_internal, get_deals_internal,
    get_language_setting_internal, replace_email_template_variables,
    update_currency_settings_internal, update_deal_stage_internal,
    update_language_setting_internal,
};
use rustsale_core::db::{
    add_lead_to_category, create_campaign, create_campaign_step, create_category,
    create_email_template, create_outreach_template, create_template, create_template_folder,
    delete_campaign, delete_category, delete_email_template, delete_outreach_template,
    delete_template, delete_template_folder, get_all_campaigns, get_campaign, get_campaign_steps,
    get_categories, get_categories_for_lead, get_email_templates, get_leads_by_category,
    get_outreach_templates, get_template_by_id, get_template_folders, get_templates,
    increment_template_usage, remove_lead_from_category, update_campaign, update_email_template,
    update_outreach_template, update_template,
};
use rustsale_core::models::{
    Campaign, CampaignStep, CreateTemplateInput, Deal, Lead, TemplateFilter, TemplateRecord,
    UpdateTemplateInput,
};
use serde_json::{json, Value};

const SUITE: &str = "crm_ops";

fn seed_two_leads(conn: &Connection) -> Result<(), FixtureError> {
    conn.execute_batch(
        "INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone, currency) VALUES
            (1, 'Nguyễn Thị Hồng Nhung', 'Công ty TNHH Ánh Dương', 'qualified', 15000000.0, '2026-09-01T08:00:00Z', 'Lan Anh', 'nhung@anhduong.vn', '0901234567', 'VND'),
            (2, 'Trần Quốc Bảo', 'Đông Nam Logistics', 'proposal', 2500.0, '2026-09-02T09:30:00Z', 'Minh Trí', 'bao@dongnam.vn', '0912345678', 'USD');",
    )?;
    Ok(())
}

fn deal_snapshot(deal: &Deal) -> Value {
    json!({
        "id": deal.id,
        "leadId": deal.lead_id,
        "title": deal.title,
        "value": deal.value,
        "stage": deal.stage,
        "currency": deal.currency,
        "createdAtIsRfc3339Utc": is_rfc3339_utc(&deal.created_at),
    })
}

fn template_snapshot(tpl: &TemplateRecord) -> Value {
    json!({
        "id": tpl.id,
        "folderId": tpl.folder_id,
        "name": tpl.name,
        "channel": tpl.channel,
        "stage": tpl.stage,
        "subject": tpl.subject,
        "content": tpl.content,
        "mediaUrl": tpl.media_url,
        "aiPrompt": tpl.ai_prompt,
        "tagsJson": tpl.tags_json,
        "usageCount": tpl.usage_count,
        "lastUsedAtIsRfc3339Utc": tpl.last_used_at.as_deref().map(is_rfc3339_utc_z),
        "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&tpl.created_at),
        "updatedAtIsRfc3339Utc": is_rfc3339_utc_z(&tpl.updated_at),
    })
}

fn campaign_snapshot(c: &Campaign) -> Value {
    json!({
        "id": c.id,
        "name": c.name,
        "description": c.description,
        "channelType": c.channel_type,
        "status": c.status,
        "audienceFilterJson": c.audience_filter_json,
        "scheduleConfigJson": c.schedule_config_json,
        "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&c.created_at),
        "updatedAtIsRfc3339Utc": is_rfc3339_utc_z(&c.updated_at),
    })
}

fn campaign_step_snapshot(s: &CampaignStep) -> Value {
    json!({
        "id": s.id,
        "campaignId": s.campaign_id,
        "stepOrder": s.step_order,
        "channel": s.channel,
        "delayMinutes": s.delay_minutes,
        "conditionType": s.condition_type,
        "templateContent": s.template_content,
        "aiPromptOverride": s.ai_prompt_override,
        "templateId": s.template_id,
        "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&s.created_at),
    })
}

pub fn generate() -> Result<Vec<FixtureCase>, FixtureError> {
    let mut cases = Vec::new();

    // 01: Deals CRUD (VND, USD, default currency, update stage, delete, and validation errors)
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_two_leads(&conn)?;

        let deal_vnd = create_deal_internal(
            &conn,
            1,
            "Gói CRM Doanh nghiệp Q4".to_string(),
            48_000_000.0,
            "qualified".to_string(),
            None,
        )
        .map_err(FixtureError::Core)?;
        let deal_usd = create_deal_internal(
            &conn,
            2,
            "Enterprise Export Suite".to_string(),
            3_200.0,
            "proposal".to_string(),
            Some("usd".to_string()),
        )
        .map_err(FixtureError::Core)?;
        let missing_lead_err = create_deal_internal(
            &conn,
            999,
            "Orphan Deal".to_string(),
            100.0,
            "new".to_string(),
            Some("VND".to_string()),
        )
        .err();
        let invalid_currency_err = create_deal_internal(
            &conn,
            1,
            "Bad Currency Deal".to_string(),
            100.0,
            "new".to_string(),
            Some("EUR".to_string()),
        )
        .err();

        let deal_vnd_id = deal_vnd
            .id
            .ok_or_else(|| FixtureError::Core("created deal missing id".to_string()))?;
        let deal_usd_id = deal_usd
            .id
            .ok_or_else(|| FixtureError::Core("created usd deal missing id".to_string()))?;

        update_deal_stage_internal(&conn, deal_vnd_id, "negotiation".to_string())
            .map_err(FixtureError::Core)?;
        let missing_deal_stage_err =
            update_deal_stage_internal(&conn, 999, "won".to_string()).err();

        let deals_before_delete: Vec<Value> = get_deals_internal(&conn)
            .map_err(FixtureError::Core)?
            .iter()
            .map(deal_snapshot)
            .collect();

        delete_deal_internal(&conn, deal_usd_id).map_err(FixtureError::Core)?;
        let deals_after_delete: Vec<Value> = get_deals_internal(&conn)
            .map_err(FixtureError::Core)?
            .iter()
            .map(deal_snapshot)
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_01_deals_crud_and_errors".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::create_deal_internal".to_string(),
                "rustsale_core::commands::get_deals_internal".to_string(),
                "rustsale_core::commands::update_deal_stage_internal".to_string(),
                "rustsale_core::commands::delete_deal_internal".to_string(),
            ],
            description:
                "Deals CRUD lifecycle (VND default, USD normalized, stage update, delete) plus missing-lead, invalid-currency, and missing-deal errors."
                    .to_string(),
            input: json!({
                "seededLeads": [1, 2],
                "createDeals": [
                    { "leadId": 1, "title": "Gói CRM Doanh nghiệp Q4", "value": 48000000.0, "stage": "qualified", "currency": null },
                    { "leadId": 2, "title": "Enterprise Export Suite", "value": 3200.0, "stage": "proposal", "currency": "usd" },
                ],
                "updateStage": { "id": deal_vnd_id, "stage": "negotiation" },
                "deleteId": deal_usd_id,
            }),
            expected: json!({
                "createdVnd": deal_snapshot(&deal_vnd),
                "createdUsd": deal_snapshot(&deal_usd),
                "missingLeadError": missing_lead_err,
                "invalidCurrencyError": invalid_currency_err,
                "missingDealStageError": missing_deal_stage_err,
                "dealsBeforeDelete": deals_before_delete,
                "dealsAfterDelete": deals_after_delete,
            }),
        });
    }

    // 02: Categories CRUD and many-to-many lead assignments
    {
        let (_temp_db, conn) = TempCoreDb::new()?;
        seed_two_leads(&conn)?;

        let cat_vip = create_category(&conn, "Khách VIP")?;
        let cat_b2b = create_category(&conn, "Doanh nghiệp B2B")?;
        let cat_temp = create_category(&conn, "Nhóm Tạm")?;

        add_lead_to_category(&conn, 1, cat_vip)?;
        add_lead_to_category(&conn, 1, cat_vip)?; // idempotent duplicate
        add_lead_to_category(&conn, 1, cat_b2b)?;
        add_lead_to_category(&conn, 2, cat_b2b)?;

        let all_cats: Vec<Value> = get_categories(&conn)?
            .into_iter()
            .map(|c| json!({ "id": c.id, "name": c.name }))
            .collect();
        let lead1_cats: Vec<Value> = get_categories_for_lead(&conn, 1)?
            .into_iter()
            .map(|c| json!({ "id": c.id, "name": c.name }))
            .collect();
        let b2b_lead_ids: Vec<Option<i32>> = get_leads_by_category(&conn, cat_b2b)?
            .into_iter()
            .map(|l| l.id)
            .collect();

        remove_lead_from_category(&conn, 1, cat_b2b)?;
        let b2b_lead_ids_after_remove: Vec<Option<i32>> = get_leads_by_category(&conn, cat_b2b)?
            .into_iter()
            .map(|l| l.id)
            .collect();

        delete_category(&conn, cat_temp)?;
        let delete_missing_is_err = delete_category(&conn, 999).is_err();
        let remaining_cats: Vec<Value> = get_categories(&conn)?
            .into_iter()
            .map(|c| json!({ "id": c.id, "name": c.name }))
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_02_categories_and_lead_assignment".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::create_category".to_string(),
                "rustsale_core::db::get_categories".to_string(),
                "rustsale_core::db::add_lead_to_category".to_string(),
                "rustsale_core::db::get_categories_for_lead".to_string(),
                "rustsale_core::db::get_leads_by_category".to_string(),
                "rustsale_core::db::remove_lead_from_category".to_string(),
                "rustsale_core::db::delete_category".to_string(),
            ],
            description:
                "Category creation, duplicate-safe lead assignment, lead/category lookup, removal, and category deletion."
                    .to_string(),
            input: json!({
                "categories": ["Khách VIP", "Doanh nghiệp B2B", "Nhóm Tạm"],
                "assignments": [[1, "Khách VIP"], [1, "Khách VIP"], [1, "Doanh nghiệp B2B"], [2, "Doanh nghiệp B2B"]],
                "removeAssignment": [1, "Doanh nghiệp B2B"],
                "deleteCategory": "Nhóm Tạm",
            }),
            expected: json!({
                "allCategories": all_cats,
                "lead1Categories": lead1_cats,
                "b2bLeadIds": b2b_lead_ids,
                "b2bLeadIdsAfterRemove": b2b_lead_ids_after_remove,
                "deleteMissingIsErr": delete_missing_is_err,
                "remainingCategories": remaining_cats,
            }),
        });
    }

    // 03: Templates & template folders CRUD, filtering, and usage counter
    {
        let (_temp_db, conn) = TempCoreDb::new()?;

        let folder_zalo = create_template_folder(&conn, "Chăm sóc Zalo", Some("#0068FF"))?;
        let folder_email = create_template_folder(&conn, "Báo giá Email", Some("#10B981"))?;
        let folders_snapshot: Vec<Value> = get_template_folders(&conn)?
            .into_iter()
            .map(|f| {
                json!({
                    "id": f.id,
                    "name": f.name,
                    "color": f.color,
                    "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&f.created_at),
                    "updatedAtIsRfc3339Utc": is_rfc3339_utc_z(&f.updated_at),
                })
            })
            .collect();

        let t1 = create_template(
            &conn,
            &CreateTemplateInput {
                folder_id: Some(folder_zalo),
                name: "Chào hỏi lần đầu".to_string(),
                channel: "zalo".to_string(),
                stage: Some("new".to_string()),
                subject: None,
                content: "Chào anh/chị {{name}}, em gửi bảng giá ạ.".to_string(),
                media_url: None,
                ai_prompt: None,
                tags_json: Some("[\"intro\",\"vip\"]".to_string()),
            },
        )?;
        let t2 = create_template(
            &conn,
            &CreateTemplateInput {
                folder_id: Some(folder_email),
                name: "Gửi báo giá chính thức".to_string(),
                channel: "email".to_string(),
                stage: Some("proposal".to_string()),
                subject: Some("Báo giá RustSale cho {{company}}".to_string()),
                content: "Kính gửi {{name}}, đính kèm báo giá.".to_string(),
                media_url: None,
                ai_prompt: None,
                tags_json: Some("[\"quote\"]".to_string()),
            },
        )?;
        let t3 = create_template(
            &conn,
            &CreateTemplateInput {
                folder_id: None,
                name: "Nhắc lịch hẹn".to_string(),
                channel: "zalo".to_string(),
                stage: Some("qualified".to_string()),
                subject: None,
                content: "Em xin nhắc lịch demo chiều nay ạ.".to_string(),
                media_url: None,
                ai_prompt: None,
                tags_json: None,
            },
        )?;

        let filter_zalo_ids: Vec<i64> = get_templates(
            &conn,
            Some(&TemplateFilter {
                channel: Some("ZALO".to_string()),
                ..TemplateFilter::default()
            }),
        )?
        .into_iter()
        .map(|t| t.id)
        .collect();
        let filter_unfiled_ids: Vec<i64> = get_templates(
            &conn,
            Some(&TemplateFilter {
                unfiled: Some(true),
                ..TemplateFilter::default()
            }),
        )?
        .into_iter()
        .map(|t| t.id)
        .collect();
        let filter_search_ids: Vec<i64> = get_templates(
            &conn,
            Some(&TemplateFilter {
                search_query: Some("báo giá".to_string()),
                ..TemplateFilter::default()
            }),
        )?
        .into_iter()
        .map(|t| t.id)
        .collect();
        let filter_tag_ids: Vec<i64> = get_templates(
            &conn,
            Some(&TemplateFilter {
                tag: Some("vip".to_string()),
                ..TemplateFilter::default()
            }),
        )?
        .into_iter()
        .map(|t| t.id)
        .collect();

        update_template(
            &conn,
            &UpdateTemplateInput {
                id: t1,
                folder_id: Some(folder_zalo),
                name: "Chào hỏi lần đầu (v2)".to_string(),
                channel: "zalo".to_string(),
                stage: Some("contacted".to_string()),
                subject: None,
                content: "Xin chào {{name}}, em gửi bảng giá mới nhất ạ.".to_string(),
                media_url: None,
                ai_prompt: None,
                tags_json: Some("[\"intro\",\"vip\"]".to_string()),
            },
        )?;
        increment_template_usage(&conn, t1)?;
        let t1_after = get_template_by_id(&conn, t1)?
            .ok_or_else(|| FixtureError::Core("updated template not found".to_string()))?;

        // Deleting folder clears folder_id on templates inside it to NULL
        delete_template_folder(&conn, folder_zalo)?;
        let t1_folder_after_delete = get_template_by_id(&conn, t1)?.and_then(|t| t.folder_id);

        delete_template(&conn, t3)?;
        let t3_after_delete = get_template_by_id(&conn, t3)?.is_none();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_03_templates_folders_crud_and_filter".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::create_template_folder".to_string(),
                "rustsale_core::db::get_template_folders".to_string(),
                "rustsale_core::db::delete_template_folder".to_string(),
                "rustsale_core::db::create_template".to_string(),
                "rustsale_core::db::get_templates".to_string(),
                "rustsale_core::db::get_template_by_id".to_string(),
                "rustsale_core::db::update_template".to_string(),
                "rustsale_core::db::increment_template_usage".to_string(),
                "rustsale_core::db::delete_template".to_string(),
            ],
            description:
                "Template folder & template CRUD, channel/unfiled/search/tag filtering, usage increment, and folder deletion unfiling behavior."
                    .to_string(),
            input: json!({
                "folders": ["Chăm sóc Zalo", "Báo giá Email"],
                "createdTemplateIds": [t1, t2, t3],
                "filters": {
                    "channel": "ZALO",
                    "unfiled": true,
                    "searchQuery": "báo giá",
                    "tag": "vip",
                },
            }),
            expected: json!({
                "folders": folders_snapshot,
                "filterZaloIds": filter_zalo_ids,
                "filterUnfiledIds": filter_unfiled_ids,
                "filterSearchIds": filter_search_ids,
                "filterTagIds": filter_tag_ids,
                "updatedTemplate1": template_snapshot(&t1_after),
                "template1FolderAfterFolderDelete": t1_folder_after_delete,
                "template3Deleted": t3_after_delete,
            }),
        });
    }

    // 04: Campaigns & campaign steps CRUD
    {
        let (_temp_db, conn) = TempCoreDb::new()?;

        let c1_id = create_campaign(
            &conn,
            "Chiến dịch Chăm sóc Q4",
            Some("Nhắn tin khách hàng mới sau 24h"),
            "zalo",
            "draft",
            Some("{\"status\":\"new\"}"),
            Some("{\"timezone\":\"Asia/Ho_Chi_Minh\"}"),
        )?;
        let c2_id = create_campaign(
            &conn,
            "Email Re-engagement",
            None,
            "email",
            "paused",
            None,
            None,
        )?;

        update_campaign(
            &conn,
            c1_id,
            "Chiến dịch Chăm sóc Q4 (Active)",
            Some("Đã bật gửi tự động"),
            "zalo",
            "active",
            Some("{\"status\":\"new\"}"),
            Some("{\"timezone\":\"Asia/Ho_Chi_Minh\"}"),
        )?;

        // Insert step_order 2 before step_order 1 to verify ORDER BY step_order ASC, id ASC
        let _s2 = create_campaign_step(
            &conn,
            c1_id,
            2,
            "zalo",
            1440,
            "no_reply",
            "Anh/chị đã xem báo giá chưa ạ?",
            None,
            None,
        )?;
        let _s1 = create_campaign_step(
            &conn,
            c1_id,
            1,
            "zalo",
            0,
            "always",
            "Cảm ơn anh/chị đã quan tâm RustSale!",
            None,
            None,
        )?;

        let c1 = get_campaign(&conn, c1_id)?
            .ok_or_else(|| FixtureError::Core("created campaign not found".to_string()))?;
        let missing_campaign = get_campaign(&conn, 999)?.is_none();
        let all_campaigns: Vec<Value> = get_all_campaigns(&conn)?
            .iter()
            .map(campaign_snapshot)
            .collect();
        let steps: Vec<Value> = get_campaign_steps(&conn, c1_id)?
            .iter()
            .map(campaign_step_snapshot)
            .collect();

        delete_campaign(&conn, c2_id)?;
        let delete_missing_is_err = delete_campaign(&conn, 999).is_err();
        let remaining_ids: Vec<Option<i64>> = get_all_campaigns(&conn)?
            .into_iter()
            .map(|c| c.id)
            .collect();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_04_campaigns_and_steps_crud".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::create_campaign".to_string(),
                "rustsale_core::db::get_campaign".to_string(),
                "rustsale_core::db::get_all_campaigns".to_string(),
                "rustsale_core::db::update_campaign".to_string(),
                "rustsale_core::db::delete_campaign".to_string(),
                "rustsale_core::db::create_campaign_step".to_string(),
                "rustsale_core::db::get_campaign_steps".to_string(),
            ],
            description:
                "Campaign creation, update, ordering (id DESC), ordered campaign steps (step_order ASC), and deletion."
                    .to_string(),
            input: json!({
                "campaigns": ["Chiến dịch Chăm sóc Q4", "Email Re-engagement"],
                "stepsInsertedOrders": [2, 1],
                "deletedCampaignId": c2_id,
            }),
            expected: json!({
                "campaign1AfterUpdate": campaign_snapshot(&c1),
                "missingCampaignIsNone": missing_campaign,
                "allCampaignsBeforeDelete": all_campaigns,
                "campaign1Steps": steps,
                "deleteMissingIsErr": delete_missing_is_err,
                "remainingCampaignIds": remaining_ids,
            }),
        });
    }

    // 05: Settings (currency settings + language setting) defaults, updates, and validation
    {
        let (_temp_db, mut conn) = TempCoreDb::new()?;

        let default_currency = get_currency_settings_internal(&conn).map_err(FixtureError::Core)?;
        let updated_currency =
            update_currency_settings_internal(&mut conn, "usd".to_string(), 25500.5)
                .map_err(FixtureError::Core)?;
        let readback_currency =
            get_currency_settings_internal(&conn).map_err(FixtureError::Core)?;
        let invalid_currency_err =
            update_currency_settings_internal(&mut conn, "JPY".to_string(), 25400.0).err();
        let zero_rate_err =
            update_currency_settings_internal(&mut conn, "VND".to_string(), 0.0).err();
        let negative_rate_err =
            update_currency_settings_internal(&mut conn, "VND".to_string(), -100.0).err();

        let default_lang = get_language_setting_internal(&conn).map_err(FixtureError::Core)?;
        let updated_en =
            update_language_setting_internal(&conn, "en").map_err(FixtureError::Core)?;
        let readback_en = get_language_setting_internal(&conn).map_err(FixtureError::Core)?;
        let updated_vi_upper =
            update_language_setting_internal(&conn, "  VI  ").map_err(FixtureError::Core)?;
        let updated_empty_default =
            update_language_setting_internal(&conn, "").map_err(FixtureError::Core)?;
        let invalid_lang_err = update_language_setting_internal(&conn, "fr").err();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_05_settings_currency_and_language".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::commands::get_currency_settings_internal".to_string(),
                "rustsale_core::commands::update_currency_settings_internal".to_string(),
                "rustsale_core::commands::get_language_setting_internal".to_string(),
                "rustsale_core::commands::update_language_setting_internal".to_string(),
            ],
            description:
                "Currency settings (defaults VND/25400, USD update, invalid currency/rate errors) and UI language settings (default vi, en/VI/empty normalization, invalid language error)."
                    .to_string(),
            input: json!({
                "currencyUpdate": { "baseCurrency": "usd", "exchangeRate": 25500.5 },
                "invalidCurrencyUpdates": [
                    { "baseCurrency": "JPY", "exchangeRate": 25400.0 },
                    { "baseCurrency": "VND", "exchangeRate": 0.0 },
                    { "baseCurrency": "VND", "exchangeRate": -100.0 },
                ],
                "languageUpdates": ["en", "  VI  ", "", "fr"],
            }),
            expected: json!({
                "defaultCurrency": default_currency,
                "updatedCurrency": updated_currency,
                "readbackCurrency": readback_currency,
                "invalidCurrencyError": invalid_currency_err,
                "zeroRateError": zero_rate_err,
                "negativeRateError": negative_rate_err,
                "defaultLanguage": default_lang,
                "updatedEn": updated_en,
                "readbackEn": readback_en,
                "updatedViUpper": updated_vi_upper,
                "updatedEmptyDefault": updated_empty_default,
                "invalidLanguageError": invalid_lang_err,
            }),
        });
    }

    // 06: Outreach templates, email templates, and email template variable replacement
    {
        let (_temp_db, conn) = TempCoreDb::new()?;

        let o_id = create_outreach_template(
            &conn,
            "Tin nhắn giới thiệu",
            "Chào anh/chị, shop gửi ưu đãi tháng 9.",
            Some("https://cdn.example.test/promo.jpg"),
        )?;
        update_outreach_template(
            &conn,
            o_id,
            "Tin nhắn giới thiệu v2",
            "Chào anh/chị, shop gửi ưu đãi mới nhất.",
            None,
        )?;
        let outreach_list: Vec<Value> = get_outreach_templates(&conn)?
            .into_iter()
            .map(|t| {
                json!({
                    "id": t.id,
                    "name": t.name,
                    "content": t.content,
                    "imageUrl": t.image_url,
                    "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&t.created_at),
                })
            })
            .collect();
        delete_outreach_template(&conn, o_id)?;
        let outreach_after_delete = get_outreach_templates(&conn)?.len();

        let e_id = create_email_template(
            &conn,
            "Báo giá Email",
            "Báo giá cho {{company}}",
            "Xin chào {{name}} ({{email}}, {{phone}}) từ {{company}}.",
        )?;
        update_email_template(
            &conn,
            e_id,
            "Báo giá Email v2",
            "Báo giá cập nhật cho {{company}}",
            "Kính gửi {{name}} tại {{company}} — SĐT {{phone}}, Email {{email}}.",
        )?;
        let email_list: Vec<Value> = get_email_templates(&conn)?
            .into_iter()
            .map(|t| {
                json!({
                    "id": t.id,
                    "name": t.name,
                    "subject": t.subject,
                    "content": t.content,
                    "createdAtIsRfc3339Utc": is_rfc3339_utc_z(&t.created_at),
                })
            })
            .collect();
        let sample_lead = Lead {
            id: Some(1),
            name: "Nguyễn Thị Hồng Nhung".to_string(),
            company: "Công ty TNHH Ánh Dương".to_string(),
            status: "qualified".to_string(),
            value: 15_000_000.0,
            last_activity: "2026-09-01T08:00:00Z".to_string(),
            owner: "Lan Anh".to_string(),
            email: "nhung@anhduong.vn".to_string(),
            phone: "0901234567".to_string(),
            about: None,
            address: None,
            has_zalo: Some(1),
            zalo_reached: 0,
            zalo_uid: None,
            zalo_status: None,
            relationship_status: None,
            last_lookup_attempt: None,
            currency: Some("VND".to_string()),
        };
        let rendered_template = replace_email_template_variables(
            "Kính gửi {{name}} tại {{company}} — SĐT {{phone}}, Email {{email}}.",
            &sample_lead,
        );
        delete_email_template(&conn, e_id)?;
        let email_after_delete = get_email_templates(&conn)?.len();

        cases.push(FixtureCase {
            schema_version: FIXTURE_SCHEMA_VERSION,
            id: "crm_ops_06_outreach_and_email_templates".to_string(),
            suite: SUITE.to_string(),
            target_functions: vec![
                "rustsale_core::db::create_outreach_template".to_string(),
                "rustsale_core::db::get_outreach_templates".to_string(),
                "rustsale_core::db::update_outreach_template".to_string(),
                "rustsale_core::db::delete_outreach_template".to_string(),
                "rustsale_core::db::create_email_template".to_string(),
                "rustsale_core::db::get_email_templates".to_string(),
                "rustsale_core::db::update_email_template".to_string(),
                "rustsale_core::db::delete_email_template".to_string(),
                "rustsale_core::commands::replace_email_template_variables".to_string(),
            ],
            description:
                "Outreach & email template CRUD and placeholder variable substitution with Vietnamese lead fields."
                    .to_string(),
            input: json!({
                "templateText": "Kính gửi {{name}} tại {{company}} — SĐT {{phone}}, Email {{email}}.",
                "lead": {
                    "name": sample_lead.name,
                    "company": sample_lead.company,
                    "phone": sample_lead.phone,
                    "email": sample_lead.email,
                },
            }),
            expected: json!({
                "outreachTemplates": outreach_list,
                "outreachCountAfterDelete": outreach_after_delete,
                "emailTemplates": email_list,
                "renderedEmailBody": rendered_template,
                "emailCountAfterDelete": email_after_delete,
            }),
        });
    }

    Ok(cases)
}
