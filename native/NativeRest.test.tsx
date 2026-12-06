// `nsh test` runs this in a headless runner linked with the crate: the module is the real one, on a
// throwaway data folder with the debug seed (3 synthetic leads, 2 deals). No real account or data.
import { expect, test } from "nsh/test";
import {
  Ai,
  Campaigns,
  ConversationNetwork,
  Desktop,
  Facebook,
  GoogleMapsMore,
  Host,
  ImportLeads,
  LeadsMore,
  Settings,
  Util,
  Zalo
} from "rustsale/native";

type Row = Record<string, any>;
const row = (value: unknown) => value as Row;
const rows = (value: unknown) => value as Row[];

const dir = `/tmp/rustsale-v3-nsh-test-rest-${Date.now()}`;

test("campaigns: outreach templates and the unified campaign lifecycle", async () => {
  await Host.start(dir);

  const templateId = (await Campaigns.createOutreachTemplate(
    "Bulk outreach",
    "Chao {name}",
    null
  )) as number;
  let templates = rows(await Campaigns.outreachTemplates());
  expect(templates.some((item) => item.id === templateId)).toBe(true);

  await Campaigns.updateOutreachTemplate(
    templateId,
    "Bulk outreach 2",
    "Chao ban",
    "https://example.invalid/a.png"
  );
  templates = rows(await Campaigns.outreachTemplates());
  const updated = templates.find((item) => item.id === templateId);
  expect(updated?.name).toBe("Bulk outreach 2");
  expect(updated?.image_url).toBe("https://example.invalid/a.png");

  await Campaigns.deleteOutreachTemplate(templateId);
  templates = rows(await Campaigns.outreachTemplates());
  expect(templates.some((item) => item.id === templateId)).toBe(false);

  const campaignId = (await Campaigns.saveUnifiedCampaign(
    {
      id: null,
      name: "Bulk unified",
      description: null,
      channel_type: "zalo",
      status: "DRAFT",
      audience_filter_json: null,
      schedule_config_json: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z"
    },
    [
      {
        id: null,
        campaign_id: 0,
        step_order: 1,
        channel: "zalo",
        delay_minutes: 0,
        condition_type: "ALWAYS",
        template_content: "Chao {name}",
        ai_prompt_override: null,
        created_at: "2026-01-01T00:00:00Z",
        template_id: null
      }
    ]
  )) as number;
  expect(campaignId).toBeGreaterThan(0);

  let campaigns = rows(await Campaigns.unifiedCampaigns());
  expect(campaigns.some((item) => item.id === campaignId)).toBe(true);

  const savedSteps = rows(await Campaigns.unifiedCampaignSteps(campaignId));
  expect(savedSteps).toHaveLength(1);
  expect(savedSteps[0].campaign_id).toBe(campaignId);
  expect(savedSteps[0].template_content).toBe("Chao {name}");
  await expect(Campaigns.unifiedCampaignSteps(campaignId + 1_000_000)).rejects.toThrow();
  await expect(Campaigns.unifiedCampaignSteps(0)).rejects.toThrow();

  await Campaigns.startUnifiedCampaign(campaignId);
  campaigns = rows(await Campaigns.unifiedCampaigns());
  expect(campaigns.find((item) => item.id === campaignId)?.status).toBe("ACTIVE");

  await Campaigns.pauseUnifiedCampaign(campaignId);
  campaigns = rows(await Campaigns.unifiedCampaigns());
  expect(campaigns.find((item) => item.id === campaignId)?.status).toBe("PAUSED");

  const leadId = rows(await LeadsMore.list())[0].id as number;
  const enrolled = (await Campaigns.enrollLeadsIntoCampaign(campaignId, [
    leadId
  ])) as number;
  expect(enrolled).toBeGreaterThanOrEqual(1);

  const analytics = row(await Campaigns.unifiedCampaignAnalytics(campaignId));
  expect(analytics.campaign_id).toBe(campaignId);
  expect(analytics.total_enrolled).toBeGreaterThanOrEqual(1);

  await Campaigns.deleteUnifiedCampaign(campaignId);
  campaigns = rows(await Campaigns.unifiedCampaigns());
  expect(campaigns.some((item) => item.id === campaignId)).toBe(false);

  // An id an i32 cannot hold is refused, never wrapped onto another template.
  await expect(Campaigns.deleteOutreachTemplate(4_294_967_297)).rejects.toThrow();
  await expect(Campaigns.sendEmailOutreach(4_294_967_297, templateId, [])).rejects.toThrow();
});

test("campaigns: editing a campaign keeps its steps' ids, enrolments and history", async () => {
  await Host.start(dir);
  const stamp = Date.now();
  const mk = (order: number, text: string, id: number | null = null, campaignId = 0) => ({
    id,
    campaign_id: campaignId,
    step_order: order,
    channel: "zalo",
    delay_minutes: order * 60,
    condition_type: "ALWAYS",
    template_content: text,
    ai_prompt_override: null,
    created_at: "2026-01-01T00:00:00Z",
    template_id: null
  });
  const head = (id: number | null, name: string) => ({
    id,
    name,
    description: null,
    channel_type: "zalo",
    status: "ACTIVE",
    audience_filter_json: null,
    schedule_config_json: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z"
  });
  const campaignId = (await Campaigns.saveUnifiedCampaign(head(null, `Edit keep ${stamp}`), [
    mk(1, "one"),
    mk(2, "two")
  ])) as number;
  try {
    const [first, second] = rows(await Campaigns.unifiedCampaignSteps(campaignId));
    const leadId = rows(await LeadsMore.list())[0].id as number;
    expect(await Campaigns.enrollLeadsIntoCampaign(campaignId, [leadId])).toBe(1);

    // Dropping the first step (where the customer waits) is reported, and the preview saves nothing.
    const keepSecond = [mk(2, "two", second.id, campaignId)];
    const impact = rows(await Campaigns.unifiedCampaignSaveImpact(campaignId, keepSecond));
    expect(impact).toHaveLength(1);
    expect(impact[0].step_id).toBe(first.id);
    expect(impact[0].pending_leads).toBe(1);
    expect(rows(await Campaigns.unifiedCampaignSteps(campaignId))).toHaveLength(2);

    // Keeping both reports nothing, and an edit leaves step ids and the enrolment alone.
    const both = [mk(1, "one edited", first.id, campaignId), mk(2, "two", second.id, campaignId)];
    expect(rows(await Campaigns.unifiedCampaignSaveImpact(campaignId, both))).toHaveLength(0);
    await Campaigns.saveUnifiedCampaign(head(campaignId, `Edit keep ${stamp} b`), both);
    const after = rows(await Campaigns.unifiedCampaignSteps(campaignId));
    expect(after.map((step) => step.id)).toEqual([first.id, second.id]);
    expect(after[0].template_content).toBe("one edited");
    let analytics = row(await Campaigns.unifiedCampaignAnalytics(campaignId));
    expect(analytics.total_executions).toBe(1);
    expect(analytics.pending_count).toBe(1);

    // Direct save removing the step with a waiting customer without confirmation is refused and changes nothing.
    await expect(
      Campaigns.saveUnifiedCampaign(head(campaignId, `Edit keep ${stamp} refused`), keepSecond)
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      Campaigns.saveUnifiedCampaign(head(campaignId, `Edit keep ${stamp} refused`), keepSecond, false)
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(rows(await Campaigns.unifiedCampaignSteps(campaignId))).toHaveLength(2);
    analytics = row(await Campaigns.unifiedCampaignAnalytics(campaignId));
    expect(analytics.total_executions).toBe(1);
    expect(analytics.pending_count).toBe(1);

    // With explicit confirmation, removing the step cancels the send; the execution row stays.
    await Campaigns.saveUnifiedCampaign(head(campaignId, `Edit keep ${stamp} b`), keepSecond, true);
    expect(rows(await Campaigns.unifiedCampaignSteps(campaignId))).toHaveLength(1);
    analytics = row(await Campaigns.unifiedCampaignAnalytics(campaignId));
    expect(analytics.total_executions).toBe(1);
    expect(analytics.pending_count).toBe(0);

    // A step id that is not this campaign's is refused, for both the preview and the save.
    const foreign = [mk(1, "x", (second.id as number) + 1_000_000, campaignId)];
    await expect(Campaigns.unifiedCampaignSaveImpact(campaignId, foreign)).rejects.toThrow();
    await expect(
      Campaigns.saveUnifiedCampaign(head(campaignId, `Edit keep ${stamp} b`), foreign)
    ).rejects.toThrow();
    await expect(Campaigns.unifiedCampaignSaveImpact(campaignId + 1_000_000, keepSecond)).rejects.toThrow();
  } finally {
    await Campaigns.deleteUnifiedCampaign(campaignId);
  }
});

test("campaigns: WhatsApp campaign create, populate and cancel", async () => {
  await Host.start(dir);

  await expect(
    Campaigns.createWhatsappCampaign({
      name: "   ",
      template_id: null,
      assigned_account_ids: [1],
      rate_limit_min_delay_secs: null,
      rate_limit_max_delay_secs: null,
      burst_limit_per_batch: null,
      burst_pause_secs: null,
      quiet_hours_enabled: null,
      quiet_hours_start: null,
      quiet_hours_end: null,
      timezone: null
    })
  ).rejects.toThrow();

  const campaignId = (await Campaigns.createWhatsappCampaign({
    name: "Bulk WhatsApp",
    template_id: null,
    assigned_account_ids: [1],
    rate_limit_min_delay_secs: null,
    rate_limit_max_delay_secs: null,
    burst_limit_per_batch: null,
    burst_pause_secs: null,
    quiet_hours_enabled: null,
    quiet_hours_start: null,
    quiet_hours_end: null,
    timezone: null
  })) as number;
  expect(campaignId).toBeGreaterThan(0);

  const inserted = (await Campaigns.populateWhatsappCampaignRecipients(
    campaignId,
    [
      {
        lead_id: null,
        recipient_phone_raw: "0901234567",
        template: "Chao ban",
        lead_vars: null
      }
    ],
    null
  )) as number;
  expect(inserted).toBe(1);

  const campaign = row(await Campaigns.whatsappCampaign(campaignId));
  expect(campaign.name).toBe("Bulk WhatsApp");
  expect(campaign.total_recipients).toBe(1);
  expect(rows(await Campaigns.whatsappCampaigns()).some((item) => item.id === campaignId)).toBe(
    true
  );

  const recipients = rows(
    await Campaigns.whatsappCampaignRecipients(campaignId, 10, 0)
  );
  expect(recipients.length).toBe(1);
  expect(recipients[0].recipient_phone_raw).toBe("0901234567");

  await Campaigns.pauseWhatsappCampaign(campaignId);
  expect(row(await Campaigns.whatsappCampaign(campaignId)).status).toBe("paused");
  await Campaigns.resumeWhatsappCampaign(campaignId);
  expect(row(await Campaigns.whatsappCampaign(campaignId)).status).toBe("queued");
  await Campaigns.cancelWhatsappCampaign(campaignId);
  expect(row(await Campaigns.whatsappCampaign(campaignId)).status).toBe("cancelled");
});

test("zalo: account list is empty and a missing session rejects", async () => {
  await Host.start(dir);
  expect(await Zalo.accounts()).toEqual([]);
  await expect(Zalo.verifySession("missing-imei")).rejects.toThrow();
  await expect(Zalo.reconnect("missing-imei")).rejects.toThrow();
});

test("settings: the language saves and reads back, autostart reports its platform", async () => {
  await Host.start(dir);
  expect(row(await Settings.language()).language).toBe("vi");
  expect(row(await Settings.setLanguage("en")).language).toBe("en");
  expect(row(await Settings.language()).language).toBe("en");
  await expect(Settings.setLanguage("fr")).rejects.toMatchObject({
    code: "invalid_request"
  });
  expect(row(await Settings.language()).language).toBe("en");

  const autostart = row(await Settings.autostart());
  expect(typeof autostart.enabled).toBe("boolean");
  expect(autostart.supported).toBe(true);
});

test("facebook: empty lists, rejected tokens and missing page errors", async () => {
  await Host.start(dir);
  expect(await Facebook.accounts()).toEqual([]);
  expect(await Facebook.scheduledPosts(null)).toEqual([]);
  expect(await Facebook.commentAutomations(null)).toEqual([]);
  expect(await Facebook.commentLogs(null, 10)).toEqual([]);

  await expect(
    Facebook.saveAccount({ pageId: "  ", accessToken: "" })
  ).rejects.toThrow();
  await expect(Facebook.discoverPages("   ", null)).rejects.toThrow();
  await expect(Facebook.pageHealth("missing-page")).rejects.toThrow();
  await expect(Facebook.syncConversations("missing-page")).rejects.toThrow();
  expect(await Facebook.ingestWebhookEvents("missing-page", [])).toBe(0);
  await expect(
    Facebook.schedulePost({
      draft_group_id: null,
      channel_account_id: 1,
      page_id: "missing-page",
      post_type: "text",
      message: "Bulk post",
      link_url: null,
      media_paths: [],
      scheduled_publish_time: null
    })
  ).rejects.toThrow();
});

test("ai: proposals start empty and invalid reviews or a missing lead reject", async () => {
  await Host.start(dir);
  expect(await Ai.pendingProposals()).toEqual([]);
  await expect(Ai.reviewProposal(1, "MAYBE", "qa")).rejects.toThrow();
  await expect(Ai.leadEvidenceContext(999_999)).rejects.toThrow();
});

test("import: inspect a CSV and import its rows as leads", async () => {
  await Host.start(dir);

  await expect(ImportLeads.inspectFile("/tmp/does-not-exist.csv", null)).rejects.toThrow();

  const csvPath = "fixtures/lead-import.csv";
  const inspection = row(await ImportLeads.inspectFile(csvPath, null));
  expect(inspection.file_type).toBe("csv");
  expect(inspection.headers).toContain("name");

  const summary = row(
    await ImportLeads.execute({
      file_path: csvPath,
      sheet_name: null,
      has_header: true,
      header_row_index: 0,
      mapping: {
        name_col: 0,
        company_col: null,
        phone_col: 1,
        email_col: 2,
        status_col: null,
        value_col: null,
        address_col: null,
        about_col: null,
        owner_col: null
      },
      conflict_strategy: "skip",
      default_category_id: null,
      default_status: null,
      default_owner: null,
      default_currency: null,
      normalize_phone: true
    })
  );
  expect(summary.inserted + summary.updated).toBeGreaterThanOrEqual(1);
  expect(rows(await LeadsMore.list()).some((item) => item.name === "Bulk Imported")).toBe(true);
});

test("util: greeting and hardware id", async () => {
  expect(await Util.greet("Bulk")).toBe("Hello, Bulk! You've been greeted from Rust!");
  const hardware = row(await Util.hardwareId());
  expect(hardware.hardware_id.length).toBeGreaterThan(10);
  expect(typeof hardware.hostname).toBe("string");
});

test("desktop: focus sequence accepts newer updates and rejects older ones", async () => {
  await Host.start(dir);
  const first = row(await Desktop.setActiveConversationFocus(7, true, 10));
  expect(first.accepted).toBe(true);
  expect(first.backend_seq).toBe(10);
  const stale = row(await Desktop.setActiveConversationFocus(8, true, 9));
  expect(stale.accepted).toBe(false);
  expect(stale.backend_seq).toBe(10);
});

test("google maps more: grid plan, provinces, catalog and missing jobs", async () => {
  await Host.start(dir);

  const plan = row(await GoogleMapsMore.planGrid([10.37, 11.16, 106.36, 107.03], 5));
  expect(plan.estimated_cells).toBeGreaterThan(0);
  expect(plan.exceeds_limit).toBe(false);
  await expect(GoogleMapsMore.planGrid([10.37, 11.16], 5)).rejects.toThrow();

  const provinces = row(await GoogleMapsMore.presetProvinces());
  expect(Object.keys(provinces).length).toBeGreaterThanOrEqual(60);

  const countries = rows(await GoogleMapsMore.countries());
  expect(countries.some((item) => item.code === "VN")).toBe(true);

  const status = row(await GoogleMapsMore.countryStatus("VN"));
  expect(status.country_code).toBe("VN");

  await expect(GoogleMapsMore.resolveBounds(999_999_999)).rejects.toThrow();
  await expect(GoogleMapsMore.retryFailedUnits("missing-job")).rejects.toThrow();
  await expect(GoogleMapsMore.retryEmailEnrichment("missing-job")).rejects.toThrow();
});

test("conversation network: a WhatsApp QR code becomes a PNG image", async () => {
  await Host.start(dir);
  const url = ConversationNetwork.whatsappQrImage(
    "2@AbCdEfGhIjKlMnOpQrStUvWxYz+/=,1234567890"
  ) as string;
  expect(url.startsWith("data:image/png;base64,")).toBe(true);
  expect(url.length).toBeGreaterThan(100);
  expect(() => ConversationNetwork.whatsappQrImage("   ")).toThrow();
});

test("conversation network: empty channel state and validation errors", async () => {
  await Host.start(dir);

  expect(await ConversationNetwork.whatsappAccounts()).toEqual([]);
  expect(await ConversationNetwork.groupMembers(999_999)).toEqual([]);
  expect(await ConversationNetwork.cancelWhatsappQr("missing-attempt")).toBeNull();
  expect(typeof (await ConversationNetwork.syncWhatsappConversations())).toBe("number");

  await expect(
    ConversationNetwork.startDirect({
      channelAccountId: 999_999,
      phoneOrExternalId: "0909000000",
      displayName: null,
      initialMessage: "Chao ban"
    })
  ).rejects.toThrow();

  await expect(
    ConversationNetwork.searchStickers(999_999, "cat", 5)
  ).rejects.toThrow();
  await expect(ConversationNetwork.stickerDetail(999_999, 1)).rejects.toThrow();
  await expect(
    ConversationNetwork.recallMessage({ messageId: 999_999 })
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.setReaction({
      messageId: 999_999,
      reaction: "like",
      active: true,
      count: null,
      clientMutationId: "bulk-reaction"
    })
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.forwardMessage({
      clientOperationId: "bulk-forward",
      sourceMessageId: 999_999,
      targetConversationIds: [1]
    })
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.retryForwardTarget({
      clientOperationId: "bulk-forward",
      targetConversationId: 1
    })
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.deepScanGroupMembers(999_999)
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.syncZaloGroupHistory(999_999)
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.downloadAttachment(999_999)
  ).rejects.toThrow();
  expect(await ConversationNetwork.disconnectWhatsappAccount(999_999)).toBeNull();
  expect(await ConversationNetwork.discardStagedAttachment("missing-stage")).toBeNull();
  await expect(ConversationNetwork.restartAccount("missing-account")).rejects.toThrow();
  await expect(
    ConversationNetwork.stageClipboardImage({
      conversationId: 999_999,
      fileName: "bulk.png",
      mimeType: "image/png",
      base64Data: "not base64"
    })
  ).rejects.toThrow();
  await expect(
    ConversationNetwork.importGroupMembers({
      conversation_id: 999_999,
      members: [],
      category_ids: [],
      new_category_name: null,
      group_title: "Bulk group",
      skip_existing: false
    })
  ).rejects.toThrow();

  const staged = rows(await ConversationNetwork.stageAttachmentPaths(999_999, []));
  expect(staged.length).toBe(0);
});

test("conversation network: native file picker, media data URLs, and attachment open/save guards", async () => {
  await Host.start(dir);

  // Headless nsh test has no desktop file dialog service: fails cleanly without hanging.
  await expect(ConversationNetwork.pickAttachmentPaths()).rejects.toThrow();

  // Invalid IDs fail fast before touching dialogs or clipboard.
  await expect(ConversationNetwork.pickAndStageAttachments(1.5)).rejects.toThrow();
  await expect(ConversationNetwork.stageClipboardImageFromSystem(1.5)).rejects.toThrow();
  await expect(ConversationNetwork.attachmentMediaDataUrl(1.5)).rejects.toThrow();
  await expect(ConversationNetwork.saveAttachmentAs(1.5)).rejects.toThrow();

  // Missing attachments fail cleanly.
  await expect(ConversationNetwork.attachmentMediaDataUrl(999_999)).rejects.toThrow();
  await expect(ConversationNetwork.saveAttachmentAs(999_999)).rejects.toThrow();

  // Strict spool containment: path traversal and outside paths must be rejected.
  for (const badPath of ["", "../../../etc/passwd", "/etc/passwd", `${dir}/rustsale.db`]) {
    await expect(ConversationNetwork.readStagedImageDataUrl(badPath)).rejects.toThrow();
    await expect(ConversationNetwork.openAttachmentFile(badPath)).rejects.toThrow();
  }
  await expect(
    ConversationNetwork.readStagedImageDataUrl("stage-0000000000000000missing")
  ).rejects.toThrow();
});
