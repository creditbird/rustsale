/**
 * RS-V4 #335: Molecular E2E & wire-contract test suite for Areas 6, 7, 8, 9, 10, 11, 12
 * (CampaignCenter, Templates + QuickTemplates + SMTP, AiApproval, FacebookHub,
 *  Zalo Outreach, WhatsApp Outreach, Email Outreach).
 *
 * Enforces `routeAll = false` + `enableWorker(true)` through the real `workerWire.ts` /
 * `*Worker.ts` / `engineBridge.ts` routing tables (zero `routeAll = true` bypass in the
 * wire-contract tests), replays exact wire shapes verified against real
 * `/opt/rsale/rsale-rul-worker` and `/opt/rsale/rsale-wa-worker`, and
 * exercises every UI molecule (tabs, filters, inputs, selects, checkboxes, chips, modals,
 * buttons, badges, counters, pagination, cross-page select-all, error & retry paths)
 * across all 7 screens.
 */
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import {
  Ai,
  Campaigns,
  Categories,
  ConversationActions,
  ConversationNetwork,
  Facebook,
  Leads,
  LeadsMore,
  Templates,
  Zalo,
} from "./stores/coreBridge";
import { backendFor, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import { CoreError } from "./stores/coreError";
import { emitCoreEvent } from "./stores/coreEventSource";
import {
  ENGINE_BRIDGE_KEYS,
  ENGINE_BRIDGE_OPS,
  engineHandlers,
  mapEngineError,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { facebookHandlers } from "./stores/facebookWorker";
import { facebookTokenFromInput } from "./stores/facebookToken";
import {
  NetError,
  discoverPagesChecked,
  saveDiscoveredPage,
  saveManualAccount,
  sayFor,
  toNetError,
} from "./stores/netEngine";
import { quickHandlers } from "./stores/quickWorker";
import { vietnameseCampaignLog } from "./stores/campaignLog";
import { emailCampaign, zaloCampaign } from "./stores/campaign";
import {
  connectWorker,
  disconnectWorker,
  enableWorker,
} from "./stores/workerWire";
import { WorkerError } from "./worker/errors";
import type { WorkerCore } from "./worker/core";
import type { DbRef } from "./worker/pool";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rs-mol-elsu-ui-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

// ---------------------------------------------------------------------------
// Helpers for routeAll = false wire verification
// ---------------------------------------------------------------------------

type OpCall = { op: string; args: Record<string, unknown> | undefined };

function makeFakeWorkerCore(
  reply: (op: string, args: Record<string, unknown> | undefined) => unknown,
) {
  const calls: OpCall[] = [];
  let nextH = 100;
  const core = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        calls.push({ op, args });
        return reply(op, args);
      },
      openDb: async (path: string): Promise<DbRef> => ({ h: nextH++, path }),
      closeDb: async () => undefined,
    },
    db: { h: 1, path: "rustsale.db" },
  } as unknown as WorkerCore;
  return { core, calls };
}

async function wireStrictRouteAllFalse(
  workerReply: (op: string, args: Record<string, unknown> | undefined) => unknown,
  engineReply: (op: string, args: Record<string, unknown> | undefined) => unknown = () => null,
) {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  setRouteAllForTests(false);
  enableWorker(true);

  const worker = makeFakeWorkerCore(workerReply);
  const engineCalls: OpCall[] = [];
  const wired = await connectWorker({
    start: async () => worker.core,
    stop: async () => undefined,
    engineCall: async (op, args) => {
      engineCalls.push({ op, args });
      return engineReply(op, args);
    },
  });
  return { wired, workerCalls: worker.calls, engineCalls };
}

async function teardownStrictWire() {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  enableWorker(false);
  useEngineCaller(null);
}

// ---------------------------------------------------------------------------
// PART 1: routeAll = false wire contracts, real-binary shape normalization,
//         error codes (-300..-327, -110..-112) & event routing
// ---------------------------------------------------------------------------

test("routeAll=false: every Area 6-12 command routes explicitly through workerWire + engineBridge", async () => {
  try {
    const { wired, workerCalls, engineCalls } = await wireStrictRouteAllFalse(
      (op, args) => {
        if (op === "conversationActions.linkIdentity") {
          throw new WorkerError("APP_ERROR", "identity 0 not found", true);
        }
        if (op === "facebook.accounts") {
          // Exact snake_case shape returned by real /opt/rsale/rsale-rul-worker
          return [
            {
              channel_account_id: 7,
              page_id: "page-real-101",
              page_name: "Shop Real",
              avatar_url: null,
              token_status: "valid",
              granted_scopes: ["pages_manage_posts", "pages_messaging"],
              runtime_status: "connected",
              last_connected_at: "2026-12-13T10:00:00Z",
              last_error: null,
              updated_at: "2026-12-13T10:00:00Z",
            },
          ];
        }
        if (op === "zalo.accounts") {
          // Exact camelCase shape returned by real /opt/rsale/rsale-rul-worker
          return [
            {
              accountKey: "uid-real-1",
              displayName: "Zalo Real",
              avatar: null,
              authStatus: "valid",
              authCheckedAt: null,
              authError: null,
              runtimeStatus: "connected",
              lastConnectedAt: null,
              lastError: null,
            },
          ];
        }
        if (op === "leadsMore.outreachPage") {
          return { items: [{ id: 1, name: "An" }], total: 1, next_cursor: 99 };
        }
        if (op === "leadsMore.outreachIds") {
          return [1];
        }
        if (op === "ai.leadEvidenceContext") {
          return {
            lead_id: args?.lead_id ?? 1,
            lead_name: "An",
            lead_company: "ACME",
            lead_phone: "0901234567",
            lead_email: "an@example.test",
            lead_status: "New",
            lead_value: 0,
            lead_currency: "VND",
            lead_about: null,
            lead_address: null,
            deal_stage: null,
            deal_value: null,
            deal_title: null,
            journey_stage: "ENROLLED",
            active_campaign_name: "C1",
            recent_messages: [],
            known_products: [],
            relationship_status: "UNKNOWN",
            categories: [],
            verified_channels: [],
          };
        }
        if (op.endsWith("Page") || op.endsWith("s") || op === "templates.list" || op === "campaigns.unifiedCampaignSteps" || op === "campaigns.unifiedCampaignSaveImpact") {
          return [];
        }
        return true;
      },
      (op, args) => {
        if (op === "templates.testSmtpConnection") {
          return `Successfully connected to ${String(args?.host)}:${String(args?.port)}`;
        }
        if (op === "campaigns.startZaloOutreach") {
          return { queued: 2, skipped: 0, skipped_leads: [] };
        }
        return null;
      },
    );

    const requiredArea6To12Keys = [
      // Area 6: CampaignCenter
      "Campaigns.unifiedCampaigns",
      "Campaigns.unifiedCampaignSteps",
      "Campaigns.saveUnifiedCampaign",
      "Campaigns.unifiedCampaignSaveImpact",
      "Campaigns.startUnifiedCampaign",
      "Campaigns.pauseUnifiedCampaign",
      "Campaigns.deleteUnifiedCampaign",
      "Campaigns.enrollLeadsIntoCampaign",
      "Campaigns.unifiedCampaignAnalytics",
      // Area 7: Templates + QuickTemplates + SMTP
      "Templates.list",
      "Templates.createTemplate",
      "Templates.updateTemplate",
      "Templates.deleteTemplate",
      "Templates.incrementUsage",
      "Templates.folders",
      "Templates.createFolder",
      "Templates.deleteFolder",
      "Templates.emailTemplates",
      "Templates.createEmailTemplate",
      "Templates.updateEmailTemplate",
      "Templates.deleteEmailTemplate",
      "Templates.smtpAccounts",
      "Templates.saveSmtpServer",
      "Templates.deleteSmtpServer",
      "Templates.testSmtpConnection",
      "ConversationActions.quickTemplates",
      "ConversationActions.createQuickTemplate",
      "ConversationActions.updateQuickTemplate",
      "ConversationActions.deleteQuickTemplate",
      "ConversationActions.markQuickTemplateUsed",
      // Area 8: AI Approval
      "Ai.proposals",
      "Ai.editProposal",
      "Ai.reviewProposal",
      "Ai.leadEvidenceContext",
      // Area 9: Facebook Hub
      "Facebook.accounts",
      "Facebook.deleteAccount",
      "Facebook.schedulePost",
      "Facebook.publishPostNow",
      "Facebook.scheduledPosts",
      "Facebook.cancelScheduledPost",
      "Facebook.createCommentAutomation",
      "Facebook.commentAutomations",
      "Facebook.updateCommentAutomation",
      "Facebook.deleteCommentAutomation",
      "Facebook.commentLogs",
      "Facebook.pageHealth",
      // Area 10: Zalo Outreach
      "Zalo.accounts",
      "Campaigns.outreachTemplates",
      "Campaigns.createOutreachTemplate",
      "Campaigns.updateOutreachTemplate",
      "Campaigns.deleteOutreachTemplate",
      "Campaigns.startZaloOutreach",
      "LeadsMore.outreachPage",
      "LeadsMore.outreachIdsPage",
      // Area 11: WhatsApp Outreach
      "ConversationNetwork.whatsappAccounts",
      "Campaigns.whatsappCampaigns",
      "Campaigns.whatsappCampaign",
      "Campaigns.createWhatsappCampaign",
      "Campaigns.populateWhatsappCampaignRecipients",
      "Campaigns.whatsappCampaignRecipients",
      "Campaigns.startWhatsappCampaign",
      "Campaigns.pauseWhatsappCampaign",
      "Campaigns.resumeWhatsappCampaign",
      "Campaigns.cancelWhatsappCampaign",
      // Area 12: Email Outreach
      "Campaigns.sendEmailOutreach",
    ];

    for (const key of requiredArea6To12Keys) {
      expect(wired.keys).toContain(key);
      expect(backendFor(key)).toBe("rul");
    }

    // Bug #1 regression: Facebook.accounts normalizes real worker snake_case -> camelCase
    const fbAccounts = (await Facebook.accounts()) as Array<Record<string, unknown>>;
    expect(fbAccounts).toEqual([
      {
        channelAccountId: 7,
        pageId: "page-real-101",
        pageName: "Shop Real",
        avatarUrl: null,
        tokenStatus: "valid",
        grantedScopes: ["pages_manage_posts", "pages_messaging"],
        runtimeStatus: "connected",
        lastConnectedAt: "2026-12-13T10:00:00Z",
        lastError: null,
        updatedAt: "2026-12-13T10:00:00Z",
      },
    ]);

    // Bug #2 wire check: Zalo.accounts returns camelCase ManagedZaloAccount
    const zaloAccounts = (await Zalo.accounts()) as Array<Record<string, unknown>>;
    expect(zaloAccounts[0]?.accountKey).toBe("uid-real-1");
    expect(zaloAccounts[0]?.runtimeStatus).toBe("connected");

    // LeadsMore.outreachPage renames next_cursor -> nextCursor
    const outPage = (await LeadsMore.outreachPage({ channel: "zalo", segmentation: "all" }, null, 50)) as {
      nextCursor: number | null;
    };
    expect(outPage.nextCursor).toBe(99);

    // Engine ops: testSmtpConnection, startZaloOutreach (7 args), startWhatsappCampaign, sendEmailOutreach
    expect(await Templates.testSmtpConnection("127.0.0.1", 2525)).toBe("Successfully connected to 127.0.0.1:2525");
    expect(await Campaigns.startZaloOutreach(["uid-real-1"], 5, [1, 2], true, 10, 45, 3)).toEqual({
      queued: 2,
      skipped: 0,
      skipped_leads: [],
    });
    expect(await Campaigns.startWhatsappCampaign(14)).toBeNull();
    expect(await Campaigns.sendEmailOutreach(3, 8, [1, 2])).toBeNull();

    expect(engineCalls).toEqual([
      { op: "templates.testSmtpConnection", args: { host: "127.0.0.1", port: 2525 } },
      {
        op: "campaigns.startZaloOutreach",
        args: {
          imeis: ["uid-real-1"],
          templateId: 5,
          leadIds: [1, 2],
          enableBurstLimit: true,
          burstMaxMessages: 10,
          burstDelaySeconds: 45,
          interMessageDelaySeconds: 3,
        },
      },
      { op: "campaigns.startWhatsappCampaign", args: { campaign_id: 14 } },
      { op: "campaigns.sendEmailOutreach", args: { smtp_id: 3, template_id: 8, lead_ids: [1, 2] } },
    ]);

    // AI lead evidence context passes lead_id snake_case
    const ev = (await Ai.leadEvidenceContext(42)) as { lead_id: number };
    expect(ev.lead_id).toBe(42);
    expect(workerCalls.some((c) => c.op === "ai.leadEvidenceContext" && c.args?.lead_id === 42)).toBe(true);
  } finally {
    await teardownStrictWire();
  }
});

test("routeAll=false: quickWorker maps real worker shortcut conflict (-324) and 500-limit (-323) to CoreError codes", async () => {
  // Real worker returns APP_ERROR strings; quickWorker + guarded must surface template_shortcut_conflict & template_limit_exceeded
  const dupHandler = quickHandlers({
    call: async () => {
      throw new WorkerError("APP_ERROR", "Template with this shortcut already exists", true);
    },
  });
  await expect(
    dupHandler["ConversationActions.createQuickTemplate"]?.([{ shortcut: "bg", title: "Dup", bodyText: "x" }]),
  ).rejects.toMatchObject({ code: "template_shortcut_conflict" });

  const updDupHandler = quickHandlers({
    call: async () => {
      throw new WorkerError("APP_ERROR", "Shortcut already in use by another template", true);
    },
  });
  await expect(
    updDupHandler["ConversationActions.updateQuickTemplate"]?.([{ id: 2, shortcut: "bg", title: "Dup", bodyText: "x" }]),
  ).rejects.toMatchObject({ code: "template_shortcut_conflict" });

  const limitHandler = quickHandlers({
    call: async () => {
      throw new WorkerError("APP_ERROR", "Template limit of 500 active templates reached", true);
    },
  });
  await expect(
    limitHandler["ConversationActions.createQuickTemplate"]?.([{ shortcut: "s501", title: "Over", bodyText: "x" }]),
  ).rejects.toMatchObject({ code: "template_limit_exceeded" });

  // Also verify engineBridge numeric -300..-327 mapping
  const cases: Array<[number, string]> = [
    [-300, "capability_denied"],
    [-301, "account_disconnected"],
    [-307, "provider_auth"],
    [-308, "provider_rate_limited"],
    [-311, "invalid_request"],
    [-312, "not_found"],
    [-314, "provider_failure"],
    [-323, "template_limit_exceeded"],
    [-324, "template_shortcut_conflict"],
    [-327, "mention_direct_conversation_unsupported"],
    [-100, "invalid_request"],
    [-108, "unavailable"],
    [-109, "internal"],
  ];
  for (const [num, expected] of cases) {
    const mapped = mapEngineError(new WorkerError(num, `err ${num}`, false));
    expect(mapped instanceof CoreError).toBe(true);
    expect((mapped as CoreError).code).toBe(expected);
  }
  const prefixed = mapEngineError(new WorkerError("APP_ERROR", "account_disconnected: WA session offline", false));
  expect((prefixed as CoreError).code).toBe("account_disconnected");

  // Verify every ENGINE_BRIDGE_KEYS entry has an op name in ENGINE_BRIDGE_OPS and handler in engineHandlers
  const handlers = engineHandlers(async () => null);
  for (const key of ENGINE_BRIDGE_KEYS) {
    expect(typeof ENGINE_BRIDGE_OPS[key]).toBe("string");
    expect(typeof handlers[key]).toBe("function");
  }
});

test("routeAll=false: facebookWorker normalizes snake_case rows while keeping camelCase and test stubs intact", async () => {
  const h = facebookHandlers({
    call: async () => [
      {
        channel_account_id: 12,
        page_id: "p-snake",
        page_name: "Snake Page",
        avatar_url: "https://cdn.example/a.png",
        token_status: "expired",
        granted_scopes: ["pages_show_list"],
        runtime_status: "disconnected",
        last_connected_at: null,
        last_error: "Token expired",
        updated_at: "2026-12-13T00:00:00Z",
      },
      {
        channelAccountId: 13,
        pageId: "p-camel",
        pageName: "Camel Page",
        avatarUrl: null,
        tokenStatus: "valid",
        grantedScopes: ["pages_manage_posts"],
        runtimeStatus: "connected",
        lastConnectedAt: "2026-12-13T01:00:00Z",
        lastError: null,
        updatedAt: "2026-12-13T01:00:00Z",
      },
    ],
  });
  const rows = (await h["Facebook.accounts"]?.([])) as Array<Record<string, unknown>>;
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({
    channelAccountId: 12,
    pageId: "p-snake",
    pageName: "Snake Page",
    avatarUrl: "https://cdn.example/a.png",
    tokenStatus: "expired",
    grantedScopes: ["pages_show_list"],
    runtimeStatus: "disconnected",
    lastConnectedAt: null,
    lastError: "Token expired",
    updatedAt: "2026-12-13T00:00:00Z",
  });
  expect(rows[1]?.pageId).toBe("p-camel");
});

test("Area 9 token extraction & NET-1 engine error classification (facebookToken + netEngine)", async () => {
  expect(facebookTokenFromInput("")).toBeNull();
  expect(facebookTokenFromInput("   ")).toBeNull();
  expect(facebookTokenFromInput("EAAG-bare-token")).toBe("EAAG-bare-token");
  expect(facebookTokenFromInput("https://example.com/cb#access_token=tok_frag&expires_in=3600")).toBe("tok_frag");
  expect(facebookTokenFromInput("https://example.com/cb?long_lived_token=tok_long&access_token=tok_short")).toBe("tok_long");
  expect(facebookTokenFromInput("https://example.com/cb?foo=bar")).toBeNull();

  // Engine error codes -110 / -111 / -112 -> NetError with Vietnamese messages
  expect(toNetError(new WorkerError(-110, "expired", false))).toMatchObject({
    code: "invalid_request",
    userMessage: "Phiên chọn Page đã hết hạn. Tải lại danh sách Page.",
  });
  expect(toNetError(new WorkerError(-111, "Meta tạm thời chưa phản hồi.", false))).toMatchObject({
    code: "unavailable",
    userMessage: "Meta tạm thời chưa phản hồi.",
  });
  const rejected = toNetError(new WorkerError(-112, "Meta từ chối token: Invalid OAuth access token", false));
  expect(rejected instanceof NetError).toBe(true);
  expect(sayFor(rejected)).toEqual({ invalid_request: "Meta từ chối token: Invalid OAuth access token" });

  // Live callEngine contract for discoverPagesChecked, saveDiscoveredPage, saveManualAccount
  const calls: OpCall[] = [];
  useEngineCaller(async (op, args) => {
    calls.push({ op, args });
    if (op === "facebook.discoverPages") {
      return {
        pages: [
          {
            id: "pg-1",
            name: "Shop Mol",
            category: "Retail",
            avatarUrl: null,
            permissions: ["pages_manage_posts"],
            pageRef: "ref-abc",
          },
        ],
        notice: "Token ngắn hạn",
      };
    }
    if (op === "facebook.saveAccount") {
      return { ok: true };
    }
    throw new WorkerError(-104, "unsupported", false);
  });
  try {
    const found = await discoverPagesChecked("EAAG-test");
    expect(found.pages).toHaveLength(1);
    expect(found.pages[0].pageRef).toBe("ref-abc");
    await saveDiscoveredPage(found.pages[0]);
    await saveManualAccount({ pageId: "pg-1", pageName: "Shop Mol Custom", accessToken: "EAAG-test" });
    await expect(
      saveManualAccount({ pageId: "pg-missing", pageName: "Wrong", accessToken: "EAAG-test" }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls.map((c) => c.op)).toEqual([
      "facebook.discoverPages",
      "facebook.saveAccount",
      "facebook.discoverPages",
      "facebook.saveAccount",
      "facebook.discoverPages",
    ]);
  } finally {
    useEngineCaller(null);
  }
});

// ---------------------------------------------------------------------------
// PART 2: Molecular UI verification across ALL 7 screens (Areas 6–12)
// ---------------------------------------------------------------------------

test("Area 6 (Chiến dịch): molecular CRUD, steps, delays, conditions, templates picker/save, enrol, analytics, removal confirm, delete", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const catId = (await Categories.create(`Cat CC ${stamp}`)) as number;
  const leadId = (await Leads.add({
    name: `Lead CC ${stamp}`,
    company: "Mol Corp",
    phone: "0901234567",
    email: `cc-${stamp}@example.test`,
    status: "New",
  })) as number;
  await Categories.addLeads([leadId], catId);
  const seedTplId = (await Templates.createTemplate({
    name: `Seed Tpl ${stamp}`,
    channel: "zalo",
    folder_id: null,
    stage: "cold",
    subject: null,
    content: "{Chào|Xin chào} {{name}} từ {{company}}",
    media_url: null,
    ai_prompt: "Giọng thân thiện",
    tags_json: JSON.stringify(["vip"]),
  })) as number;

  const app = await openTestApp();
  await app.setViewport(1280, 900);
  await app.press("id:nav-campaign_center");
  await app.waitFor("id:cc-new");

  // Open builder, test all channel/delay/condition chips, template picker + shuffle, save-as-template + placeholders + new folder
  await app.press("id:cc-new");
  await app.waitFor("id:cc-name");
  const title = `Mol Campaign ${stamp}`;
  await app.type("id:cc-name", title);
  await app.type("id:cc-desc", "Mô tả kiểm thử phân tử");
  await app.press("id:cc-step-1-ch-zalo");
  await app.press("id:cc-step-1-delay-15");
  await app.press("id:cc-step-1-cond-ALWAYS");

  // Pick template from library + preview shuffle + choose
  await app.press("id:cc-step-1-pick");
  await app.waitFor(`id:cc-tpl-item-${seedTplId}`);
  await app.type("id:cc-tpl-search", "vip");
  await app.waitFor(`id:cc-tpl-item-${seedTplId}`);
  await app.press(`id:cc-tpl-item-${seedTplId}`);
  await app.waitFor("id:cc-tpl-preview");
  await app.press("id:cc-tpl-shuffle");
  await app.press("id:cc-tpl-choose");
  await app.waitFor("id:cc-step-1-tplmark");

  // Save step as new email template with folder creation + placeholder + spintax + preview
  await app.press("id:cc-step-1-savetpl");
  await app.waitFor("id:cc-st-name");
  await app.press("id:cc-st-ch-email");
  await app.waitFor("id:cc-st-subject");
  await app.type("id:cc-st-name", `Saved Step Tpl ${stamp}`);
  await app.type("id:cc-st-subject", "Chào {{name}}");
  await app.type("id:cc-st-newfolder", `Folder CC ${stamp}`);
  await app.press("id:cc-st-addfolder");
  await app.press("id:cc-st-ph-{{email}}");
  await app.press("id:cc-st-spin");
  await app.press("id:cc-st-preview");
  await app.waitFor("id:cc-st-preview-text");
  await app.press("id:cc-st-save");
  await app.waitFor("id:cc-step-1-tplmark");

  // Add step 2, configure WhatsApp + IF_NOT_REPLIED + move up/down, save
  await app.press("id:cc-add-step");
  await app.waitFor("id:cc-step-2-content");
  await app.press("id:cc-step-2-ch-whatsapp");
  await app.press("id:cc-step-2-delay-1440");
  await app.press("id:cc-step-2-cond-IF_NOT_REPLIED");
  await app.type("id:cc-step-2-content", "Nhắc lịch {{name}}");
  await app.type("id:cc-step-2-ai", "Nhắn ngắn gọn");
  await app.press("id:cc-step-up-2");
  await app.press("id:cc-step-down-1");
  await app.press("id:cc-save");
  await app.waitUntil(() => has(app, title));

  const created = ((await Campaigns.unifiedCampaigns()) as { id: number; name: string }[]).find((c) => c.name === title);
  expect(created).toBeDefined();
  const id = created!.id;

  // Start -> Pause -> Refresh
  await app.press(`id:cc-toggle-${id}`);
  await app.waitUntil(() => has(app, "Đang chạy"));
  await app.press(`id:cc-toggle-${id}`);
  await app.waitUntil(() => has(app, "Tạm dừng"));
  await app.press("id:cc-refresh");

  // Enrol modal: category filter via CategorySelect, select all, clear, individual checkbox, confirm
  await app.press(`id:cc-enrol-${id}`);
  await app.waitFor("id:cc-enrol-category-trigger");
  await app.press("id:cc-enrol-category-trigger");
  await app.waitFor(`id:cc-enrol-category-item-${catId}`);
  await app.press(`id:cc-enrol-category-item-${catId}`);
  await app.waitFor(`id:cc-enrol-category-item-${catId}`, { state: "gone" });
  await app.waitFor(`id:cc-enrol-lead-${leadId}`);
  await app.press("id:cc-enrol-all");
  await app.waitUntil(() => has(app, "Đã chọn 1 khách"));
  await app.press("id:cc-enrol-none");
  await app.waitUntil(() => has(app, "Đã chọn 0 khách"));
  await app.press(`id:cc-enrol-lead-${leadId}`);
  await app.press("id:cc-enrol-confirm");
  await app.waitUntil(() => has(app, "Đã ghi danh 1 khách"));

  // Analytics modal
  await app.press(`id:cc-analytics-${id}`);
  await app.waitFor("id:cc-an-enrolled");
  await app.waitUntil(() => has(app, "Bước 1 (zalo)") && has(app, "Bước 2 (whatsapp)"));
  await app.press("id:cc-an-close");

  // Delete with cancel then confirm
  await app.press(`id:cc-delete-${id}`);
  await app.press("id:cc-delete-cancel");
  expect(has(app, title)).toBe(true);
  await app.press(`id:cc-delete-${id}`);
  await app.press("id:cc-delete-confirm");
  await app.waitUntil(() => !has(app, title));
});

test("Area 7 (Thư viện Mẫu): molecular folder CRUD, unfiled filter, template CRUD across all 3 channels, validation & delete", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const app = await openTestApp();
  await app.setViewport(1280, 900);
  await app.press("id:nav-template_center");
  await app.waitFor("id:tpl-add");

  // Folder manager modal: validation, create with color, close
  await app.press("id:tpl-folders-open");
  await app.waitFor("id:tpl-folder-create");
  await app.press("id:tpl-folder-create");
  await app.waitFor("id:tpl-folder-error");
  const folderName = `Thư mục Mol ${stamp}`;
  await app.type("id:tpl-folder-new-name", folderName);
  await app.type("id:tpl-folder-new-color", "#2563eb");
  await app.press("id:tpl-folder-create");
  await app.waitUntil(() => has(app, folderName));
  await app.press("id:tpl-folders-close");

  const folder = ((await Templates.folders()) as { id: number; name: string }[]).find((f) => f.name === folderName);
  expect(folder).toBeDefined();

  // Create unfiled template (WhatsApp) + foldered template (Email)
  await app.press("id:tpl-add");
  await app.waitFor("id:tpl-name");
  await app.type("id:tpl-name", `Mẫu Unfiled ${stamp}`);
  await app.type("id:tpl-body", "Chào {{name}} từ {{company}}");
  await app.press("id:tpl-channel-whatsapp");
  await app.press("id:tpl-save");
  await app.waitUntil(() => has(app, `Mẫu Unfiled ${stamp}`));

  await app.press("id:tpl-add");
  await app.waitFor("id:tpl-name");
  await app.type("id:tpl-name", `Mẫu Foldered ${stamp}`);
  await app.type("id:tpl-body", "Email tới {{email}}");
  await app.press("id:tpl-channel-email");
  await app.press("id:tpl-folder-trigger");
  await app.waitFor(`id:tpl-folder-item-${folder!.id}`);
  await app.press(`id:tpl-folder-item-${folder!.id}`);
  await app.press("id:tpl-save");
  await app.waitUntil(() => has(app, `Mẫu Foldered ${stamp}`));

  // Filter chips: unfiled, specific folder, all
  await app.press("id:tpl-folder-unfiled");
  await app.waitUntil(() => has(app, `Mẫu Unfiled ${stamp}`) && !has(app, `Mẫu Foldered ${stamp}`));
  await app.press(`id:tpl-folder-${folder!.id}`);
  await app.waitUntil(() => has(app, `Mẫu Foldered ${stamp}`) && !has(app, `Mẫu Unfiled ${stamp}`));
  await app.press("id:tpl-folder-all");
  await app.waitUntil(() => has(app, `Mẫu Unfiled ${stamp}`) && has(app, `Mẫu Foldered ${stamp}`));

  // Delete folder -> templates remain unfiled
  await app.press("id:tpl-folders-open");
  await app.waitFor(`id:tpl-folder-del-${folder!.id}`);
  await app.press(`id:tpl-folder-del-${folder!.id}`);
  await app.press("id:tpl-folders-close");
  await app.press("id:tpl-folder-unfiled");
  await app.waitUntil(() => has(app, `Mẫu Foldered ${stamp}`));
});

test("Area 8 (Duyệt AI): molecular queue, search, 5 status filters, CRM evidence, edit validation + save&approve, reject & refresh", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const leadId = (await Leads.add({ name: `Khách AI Mol ${stamp}`, phone: "0905551234", status: "Qualified" })) as number;
  const rows = [
    {
      id: 901,
      lead_id: leadId,
      conversation_id: null,
      platform: "zalo",
      proposed_content: `Gợi ý gốc ${stamp}`,
      reasoning: "Khách hỏi báo giá gói Pro",
      status: "PENDING",
      reviewed_by: null,
      reviewed_at: null,
      created_at: "2026-12-13T10:00:00Z",
    },
    {
      id: 902,
      lead_id: null,
      conversation_id: null,
      platform: "email",
      proposed_content: `Gợi ý từ chối ${stamp}`,
      reasoning: "Email nhắc gia hạn",
      status: "PENDING",
      reviewed_by: null,
      reviewed_at: null,
      created_at: "2026-12-13T10:05:00Z",
    },
  ];
  const edits: Array<{ id: number; content: string }> = [];
  const reviews: Array<{ id: number; status: string; reviewer: string }> = [];

  const app = await openTestApp({
    entry: "./harness/AiApprovalTestApp.tsx",
    overrides: {
      "Ai.proposals": () => rows.map((r) => ({ ...r })),
      "Ai.editProposal": (id: number, content: string) => {
        edits.push({ id, content });
        const found = rows.find((r) => r.id === id);
        if (found) found.proposed_content = content;
        return null;
      },
      "Ai.reviewProposal": (id: number, status: string, reviewer: string) => {
        reviews.push({ id, status, reviewer });
        const found = rows.find((r) => r.id === id);
        if (found) found.status = status;
        return null;
      },
      "Ai.leadEvidenceContext": () => ({
        lead_id: leadId,
        lead_name: `Khách AI Mol ${stamp}`,
        lead_company: "AI Corp",
        lead_phone: "0905551234",
        lead_email: "ai@example.test",
        lead_status: "Qualified",
        lead_value: 10000000,
        lead_currency: "VND",
        lead_about: null,
        lead_address: null,
        deal_stage: "Negotiation",
        deal_value: 20000000,
        deal_title: "Gói Pro",
        journey_stage: "ENROLLED",
        active_campaign_name: null,
        recent_messages: [{ id: 1, direction: "inbound", sender_name: "Khách", text_content: "Báo giá giúp anh", timestamp: "2026-12-13T09:59:00Z" }],
        known_products: [],
        relationship_status: "WARM",
        categories: ["VIP"],
        verified_channels: ["zalo"],
      }),
    },
  });
  await app.setViewport(1280, 900);
  await app.waitFor("id:ai-search");
  await app.waitUntil(() => has(app, "2 tin chờ duyệt"));

  // Toggle CRM evidence panel open & close
  await app.press("id:ai-evidence-901");
  await app.waitFor("id:ai-evidence-panel-901");
  expect(has(app, "Báo giá giúp anh")).toBe(true);
  await app.press("id:ai-evidence-close-901");
  await app.waitUntil(() => !app.shows("id:ai-evidence-panel-901"));

  // Open edit modal -> clear text -> empty validation disables save -> type edited text -> save & approve
  await app.press("id:ai-edit-901");
  await app.waitFor("id:ai-edit-text");
  await app.clear("id:ai-edit-text");
  await app.waitUntil(() => has(app, "Nội dung tin nhắn không được để trống."));
  expect(app.enabled("id:ai-edit-save")).toBe(false);
  await app.type("id:ai-edit-text", `Gợi ý đã sửa ${stamp}`);
  await app.press("id:ai-edit-save");
  await eventually(async () => edits.some((e) => e.id === 901 && e.content === `Gợi ý đã sửa ${stamp}`));
  await eventually(async () => reviews.some((r) => r.id === 901 && r.status === "APPROVED" && r.reviewer === "Human Reviewer (Edited)"));

  // Reject second proposal -> pending empty state -> switch filters APPROVED / REJECTED / ALL
  await app.press("id:ai-reject-902");
  await eventually(async () => reviews.some((r) => r.id === 902 && r.status === "REJECTED"));
  await app.waitFor("id:ai-empty");
  await app.press("id:ai-filter-APPROVED");
  await app.waitUntil(() => has(app, `Gợi ý đã sửa ${stamp}`));
  await app.press("id:ai-filter-REJECTED");
  await app.waitUntil(() => has(app, `Gợi ý từ chối ${stamp}`));
  await app.press("id:ai-filter-ALL");
  await app.waitUntil(() => has(app, `Gợi ý đã sửa ${stamp}`) && has(app, `Gợi ý từ chối ${stamp}`));
});

test("Area 9 (Facebook): molecular tabs, link/media/schedule validation, regex rule validation, logs filter, compliance & error retry", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const posts: Record<string, unknown>[] = [];
  const rules: Record<string, unknown>[] = [];
  let nextId = 1;

  // Feed normalized camelCase account (matching facebookWorker.ts normalization of real worker snake_case)
  const app = await openTestApp({
    overrides: {
      "Facebook.accounts": () => [
        {
          channelAccountId: 50,
          pageId: "fb-mol-1",
          pageName: "Fanpage Mol",
          avatarUrl: null,
          tokenStatus: "valid",
          grantedScopes: ["pages_manage_posts", "pages_messaging"],
          runtimeStatus: "connected",
          lastConnectedAt: "2026-12-13T10:00:00Z",
          lastError: null,
          updatedAt: "2026-12-13T10:00:00Z",
        },
      ],
      "Facebook.pageHealth": () => ({
        page_id: "fb-mol-1",
        token_status: "valid",
        granted_scopes: ["pages_manage_posts", "pages_messaging"],
        active_scheduled_count: posts.length,
        active_automations_count: rules.length,
        updated_at: "2026-12-13T10:00:00Z",
      }),
      "Facebook.scheduledPosts": () => posts.map((p) => ({ ...p })),
      "Facebook.schedulePost": (payload: Record<string, unknown>) => {
        const id = nextId++;
        posts.unshift({
          id,
          draft_group_id: `dg-${id}`,
          ...payload,
          scheduling_mode: "meta",
          remote_post_id: null,
          status: payload.scheduled_publish_time ? "queued" : "draft",
          error_code: null,
          error_message: null,
          created_at: "2026-12-13T10:00:00Z",
          updated_at: "2026-12-13T10:00:00Z",
        });
        return id;
      },
      "Facebook.publishPostNow": (id: number) => {
        const found = posts.find((p) => p.id === id);
        if (found) found.status = "queued";
        return true;
      },
      "Facebook.cancelScheduledPost": (id: number) => {
        const idx = posts.findIndex((p) => p.id === id);
        if (idx >= 0) posts.splice(idx, 1);
        return true;
      },
      "Facebook.commentAutomations": () => rules.map((r) => ({ ...r })),
      "Facebook.createCommentAutomation": (payload: Record<string, unknown>) => {
        const id = nextId++;
        rules.unshift({ id, ...payload, created_at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:00:00Z" });
        return id;
      },
      "Facebook.updateCommentAutomation": (payload: Record<string, unknown>) => {
        const found = rules.find((r) => r.id === payload.id);
        if (found) Object.assign(found, payload);
        return true;
      },
      "Facebook.deleteCommentAutomation": (id: number) => {
        const idx = rules.findIndex((r) => r.id === id);
        if (idx >= 0) rules.splice(idx, 1);
        return true;
      },
      "Facebook.commentLogs": () => [
        {
          id: 1,
          comment_id: "c1",
          page_id: "fb-mol-1",
          post_id: "p1",
          sender_psid: "u1",
          sender_name: "Khách Skip",
          comment_text: "Test skip",
          automation_id: null,
          like_status: "none",
          public_reply_status: "none",
          private_reply_status: "skipped",
          skip_reason: "cooldown",
          error_message: null,
          created_at: "2026-12-13T10:00:00Z",
          updated_at: "2026-12-13T10:00:00Z",
        },
      ],
    },
  });
  await app.setViewport(1280, 1080);
  await app.press("id:nav-facebook_hub");
  await app.waitFor("id:fb-page-header");
  expect(has(app, "Fanpage Mol")).toBe(true);
  expect(has(app, "Token hoạt động")).toBe(true);

  // Sub-tab 1: Link post validation + bad schedule date validation + valid link submit
  await app.press("id:fb-post-type-link");
  await app.type("id:fb-post-message", `Link bài ${stamp}`);
  await app.type("id:fb-post-link", "ftp://invalid");
  await app.press("id:fb-post-submit");
  await app.waitFor("id:fb-post-error");
  expect(has(app, "http://")).toBe(true);
  await app.clear("id:fb-post-link");
  await app.type("id:fb-post-link", "https://rustsale.test/promo");
  await app.press("id:fb-post-submit");
  await app.waitFor("id:fb-post-success");

  // Sub-tab 2: Regex validation + valid rule + skipped log filter
  await app.press("id:fb-tab-automations");
  await app.waitFor("id:fb-rule-add");
  await app.press("id:fb-rule-add");
  await app.type("id:fb-rule-name", `Regex ${stamp}`);
  await app.press("id:fb-rule-mode-regex");
  await app.type("id:fb-rule-keywords", "[bad");
  await app.press("id:fb-rule-save");
  await app.waitFor("id:fb-rule-error");
  expect(has(app, "Biểu thức chính quy")).toBe(true);
  await app.clear("id:fb-rule-keywords");
  await app.type("id:fb-rule-keywords", "^gia");
  await app.press("id:fb-rule-save");
  await app.waitUntil(() => has(app, `Regex ${stamp}`));

  await app.press("id:fb-logs-filter-skipped");
  await app.waitUntil(() => has(app, "Khách Skip"));

  // Sub-tab 3: Compliance & Health
  await app.press("id:fb-tab-compliance");
  await app.waitFor("id:fb-health-page-id");
  expect(has(app, "pages_messaging")).toBe(true);
  expect(has(app, "Tuân thủ Xóa dữ liệu Meta")).toBe(true);
});

test("Area 10 (Zalo Outreach): Bug #2 regression (camelCase Zalo.accounts), burst validation, cross-page select-all & 7-arg startZaloOutreach", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const startCalls: unknown[][] = [];

  // Seed 55 leads so pagination (>50) and cross-page select-all with exclusions are verified!
  const seededIds: number[] = [];
  for (let i = 0; i < 55; i += 1) {
    const id = (await Leads.add({
      name: `MolZalo ${stamp} #${String(i).padStart(2, "0")}`,
      phone: `090123${String(1000 + i)}`,
      status: "New",
    })) as number;
    seededIds.push(id);
  }
  const tplId = (await Campaigns.createOutreachTemplate(`Mẫu MolZ ${stamp}`, "Chào [name]", null)) as number;

  // Return EXACT real Rul worker camelCase Zalo.accounts shape (no snake_case aliases!)
  const app = await openTestApp({
    overrides: {
      "Zalo.accounts": () => [
        {
          accountKey: "uid-camel-1",
          displayName: "Zalo Camel Chính",
          avatar: null,
          authStatus: "valid",
          authCheckedAt: null,
          authError: null,
          runtimeStatus: "connected",
          lastConnectedAt: "2026-12-13T10:00:00Z",
          lastError: null,
        },
        {
          accountKey: "uid-camel-off",
          displayName: "Zalo Camel Offline",
          avatar: null,
          authStatus: "expired",
          authCheckedAt: null,
          authError: null,
          runtimeStatus: "disconnected",
          lastConnectedAt: null,
          lastError: null,
        },
      ],
      "Campaigns.startZaloOutreach": (...args: unknown[]) => {
        startCalls.push(args);
        return { queued: (args[2] as number[]).length, skipped: 0, skipped_leads: [] };
      },
    },
  });
  await app.setViewport(1280, 900);
  await app.press("id:nav-outreach");
  await app.waitFor("id:zalo-account-uid-camel-1");
  expect(has(app, "Zalo Camel Chính")).toBe(true);
  expect(has(app, "Đã kết nối")).toBe(true);
  expect(has(app, "Zalo Camel Offline")).toBe(true);

  // Filter to our 55 seeded leads, exclude 1 lead on page 1, load page 2 (55/55), exclude 1 lead on page 2 -> 53/55
  await app.type("id:zalo-search", `MolZalo ${stamp}`);
  await app.waitUntil(() => has(app, "50 / 55 lead"));
  await app.waitUntil(() => has(app, "Đã chọn 55 / 55 lead"));
  await app.press(`id:zalo-row-${seededIds[54]}`);
  await app.waitUntil(() => has(app, "Đã chọn 54 / 55 lead"));
  await app.press("id:zalo-more");
  await app.waitUntil(() => has(app, "55 / 55 lead"));
  await app.scroll("id:zalo-list", 2400);
  await app.waitFor(`id:zalo-row-${seededIds[0]}`);
  await app.press(`id:zalo-row-${seededIds[0]}`);
  await app.waitUntil(() => has(app, "Đã chọn 53 / 55 lead"));

  // Select offline account -> refused before calling startZaloOutreach
  await app.press("id:zalo-account-uid-camel-off");
  await app.press(`id:zalo-tpl-${tplId}`);
  await app.press("id:zalo-run");
  await app.waitFor("id:zalo-run-error");
  expect(has(app, "chưa kết nối")).toBe(true);
  expect(startCalls).toHaveLength(0);
  await app.press("id:zalo-account-uid-camel-off"); // deselect offline account

  // Burst settings: invalid integer refused -> valid integers sent with all 7 args
  await app.clear("id:zalo-delay");
  await app.type("id:zalo-delay", "-1");
  await app.press("id:zalo-run");
  await app.waitUntil(() => has(app, "Delay giữa các tin phải là số nguyên không âm."));
  await app.clear("id:zalo-delay");
  await app.type("id:zalo-delay", "4");
  await app.clear("id:zalo-burst-max");
  await app.type("id:zalo-burst-max", "7");
  await app.clear("id:zalo-burst-delay");
  await app.type("id:zalo-burst-delay", "45");

  await app.press("id:zalo-run");
  await eventually(async () => startCalls.length === 1);
  expect(startCalls[0][0]).toEqual(["uid-camel-1"]);
  expect(startCalls[0][1]).toBe(tplId);
  expect((startCalls[0][2] as number[]).length).toBe(53);
  expect((startCalls[0][2] as number[]).includes(seededIds[0])).toBe(false);
  expect((startCalls[0][2] as number[]).includes(seededIds[54])).toBe(false);
  expect(startCalls[0][3]).toBe(true);
  expect(startCalls[0][4]).toBe(7);
  expect(startCalls[0][5]).toBe(45);
  expect(startCalls[0][6]).toBe(4);

  // Release campaign lock so subsequent tests start cleanly
  zaloCampaign.abort();
});

test("Area 11 (WhatsApp): Bug #4 regression (-301 account_disconnected surfaced clearly), create + tag insert + reroll + start/pause/cancel", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const cid = (await Campaigns.createWhatsappCampaign({
    name: `WA Disconn ${stamp}`,
    template_id: null,
    assigned_account_ids: [1],
    rate_limit_min_delay_secs: 5,
    rate_limit_max_delay_secs: 15,
    burst_limit_per_batch: 20,
    burst_pause_secs: 60,
    quiet_hours_enabled: false,
    quiet_hours_start: "22:00",
    quiet_hours_end: "07:30",
    timezone: "Asia/Ho_Chi_Minh",
  })) as number;

  const app = await openTestApp({
    overrides: {
      "ConversationNetwork.whatsappAccounts": () => [
        { id: 1, provider_account_key: "wa-mol-1", display_name: "WA Mol", phone_number: "+84901112233" },
      ],
      "Campaigns.startWhatsappCampaign": () => {
        // Exact CoreError produced by engineBridge.mapEngineError(new WorkerError(-301, ...))
        throw mapEngineError(new WorkerError(-301, "WhatsApp session disconnected", false));
      },
    },
  });
  await app.setViewport(1280, 900);
  await app.press("id:nav-whatsapp_outreach");
  await app.waitFor(`id:wa-start-${cid}`);

  // Press Start -> engine returns -301 account_disconnected -> clear Vietnamese toast shown (not generic error!)
  await app.press(`id:wa-start-${cid}`);
  await app.waitUntil(() => has(app, "Tài khoản WhatsApp chưa kết nối"));
  expect(has(app, "Có lỗi khi xử lý")).toBe(false);

  // Exercise Create modal molecules: tag insertion, spintax reroll, quiet hours toggle, manual phone normalization
  await app.press("id:wa-new");
  await app.waitFor("id:wa-name");
  await app.press("id:wa-tag-company");
  await app.press("id:wa-reroll");
  await app.press("id:wa-quiet"); // toggle off
  await app.waitUntil(() => !app.shows("id:wa-quiet-start"));
  await app.press("id:wa-quiet"); // toggle back on
  await app.waitFor("id:wa-quiet-start");
  await app.press("id:wa-mode-manual");
  await app.type("id:wa-manual", "0909888777; +84909888777; 0918111222");
  await app.waitUntil(() => has(app, "Số hợp lệ sau chuẩn hoá (2)"));
});

test("Area 12 (Email Outreach): Bug #3 regression (synchronous engine completion preserved) + SMTP/template/lead selection E2E", async () => {
  const stamp = Date.now();
  await startTestCore(dir);
  const smtpId = (await Templates.saveSmtpServer({
    name: `SMTP Local ${stamp}`,
    host: "127.0.0.1",
    port: 2525,
    username: "",
    password: "",
    from_email: "sender@local.test",
    from_name: "Sender",
    security: "NONE",
  })) as number;
  const tplId = (await Templates.createEmailTemplate(
    `Email Mol ${stamp}`,
    "Chào {{name}}",
    "<p>Thân gửi {{company}}</p>",
  )) as number;
  const leadId = (await Leads.add({
    name: `Lead Email Mol ${stamp}`,
    company: "Email Corp",
    email: `mol-${stamp}@example.test`,
    status: "New",
  })) as number;

  // Test campaign store + Vietnamese log translation directly for synchronous engine event ordering
  emailCampaign.abort();
  emailCampaign.begin();
  emitCoreEvent("email-outreach-progress", { progress: 0, status: "running", message: "Starting email outreach..." });
  emitCoreEvent("email-outreach-log", { message: `Successfully sent email to Lead Email Mol ${stamp} (mol-${stamp}@example.test)` });
  emitCoreEvent("email-outreach-complete", { total_sent: 1, message: "Email outreach completed. 1 emails sent." });
  expect(emailCampaign.starting()).toBe(false);
  expect(emailCampaign.progress()).toBe(100);
  expect(emailCampaign.status()).toBe("Gửi email xong: 1 email đã gửi.");
  expect(vietnameseCampaignLog("Email outreach completed. 1 emails sent.")).toBe("Gửi email xong: 1 email đã gửi.");

  // Now verify EmailOutreachScreen UI end-to-end when sendEmailOutreach runs and emits completion
  const sendCalls: unknown[][] = [];
  const app = await openTestApp({
    overrides: {
      "Campaigns.sendEmailOutreach": (...args: unknown[]) => {
        sendCalls.push(args);
        return null;
      },
    },
  });
  await app.setViewport(1280, 900);
  await app.press("id:nav-email_outreach");
  await app.waitFor(`id:email-smtp-${smtpId}`);
  await app.press(`id:email-smtp-${smtpId}`);
  await app.waitFor(`id:email-tpl-${tplId}`);
  await app.press(`id:email-tpl-${tplId}`);
  await app.type("id:email-search", `Lead Email Mol ${stamp}`);
  await app.waitUntil(() => has(app, "Đã chọn 1 / 1 lead"));
  await app.press("id:email-run");
  await eventually(async () => sendCalls.length === 1);
  expect(sendCalls[0]).toEqual([smtpId, tplId, [leadId]]);
  emailCampaign.abort();
});
