import { expect, test } from "nsh/test";
import { CAMPAIGN_KEYS, CAMPAIGN_NATIVE_FALLBACK, campaignHandlers } from "./stores/campaignsWorker";
import type { CrmWorker } from "./stores/crmWorker";
import { PAGE } from "./stores/pagedWorker";
import { WorkerError } from "./worker/errors";

type Call = { op: string; args: Record<string, unknown> | undefined };

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker ops. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" && args.limit > 0 ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

const rows = (v: unknown) => (Array.isArray(v) ? v.length : -1);

test("the slice answers 21 Campaigns commands (populate since B1); the network jobs stay native", () => {
  const h = campaignHandlers(fake(() => true).worker);
  expect([...CAMPAIGN_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(CAMPAIGN_KEYS).toHaveLength(21);
  expect(CAMPAIGN_KEYS).toContain("Campaigns.populateWhatsappCampaignRecipients");
  expect(CAMPAIGN_NATIVE_FALLBACK).not.toContain("Campaigns.populateWhatsappCampaignRecipients");
  for (const key of CAMPAIGN_NATIVE_FALLBACK) expect(CAMPAIGN_KEYS).not.toContain(key);
});

test("the three lists are read in pages and joined, never as one unbounded call", async () => {
  for (const [key, op] of [
    ["Campaigns.outreachTemplates", "campaigns.outreachTemplates"],
    ["Campaigns.whatsappCampaigns", "campaigns.whatsappCampaigns"],
    ["Campaigns.unifiedCampaigns", "campaigns.unifiedCampaigns"],
  ] as const) {
    const { worker, calls } = fake(pager(90));
    const got = await campaignHandlers(worker)[key]?.([]);
    expect(rows(got)).toBe(90);
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      [op, { limit: PAGE, offset: 0 }],
      [op, { limit: PAGE, offset: PAGE }],
      [op, { limit: PAGE, offset: 2 * PAGE }],
    ]);
  }
});

test("outreach templates: positional arguments become named members and the image is sent only when it is a string", async () => {
  const { worker, calls } = fake((op) => (op === "campaigns.createOutreachTemplate" ? 5 : true));
  const h = campaignHandlers(worker);
  expect(await h["Campaigns.createOutreachTemplate"]?.(["Chào", "Nội dung", "https://x/y.png"])).toBe(5);
  expect(await h["Campaigns.createOutreachTemplate"]?.(["Chào", "Nội dung", null])).toBe(5);
  expect(await h["Campaigns.updateOutreachTemplate"]?.([5, "Mới", "Nội dung 2", undefined])).toBeNull();
  expect(await h["Campaigns.deleteOutreachTemplate"]?.([5])).toBeNull();
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["campaigns.createOutreachTemplate", { name: "Chào", content: "Nội dung", image_url: "https://x/y.png" }],
    ["campaigns.createOutreachTemplate", { name: "Chào", content: "Nội dung" }],
    ["campaigns.updateOutreachTemplate", { id: 5, name: "Mới", content: "Nội dung 2" }],
    ["campaigns.deleteOutreachTemplate", { id: 5 }],
  ]);
});

test("createWhatsappCampaign sends only the known members that are set and answers the new id", async () => {
  const { worker, calls } = fake(() => 12);
  const h = campaignHandlers(worker);
  const got = await h["Campaigns.createWhatsappCampaign"]?.([
    { name: "Tết", template_id: null, assigned_account_ids: [1, 2], rate_limit_min_delay_secs: 5, timezone: "Asia/Ho_Chi_Minh", junk: 1, quiet_hours_enabled: false },
  ]);
  expect(got).toBe(12);
  expect(calls).toEqual([
    {
      op: "campaigns.createWhatsappCampaign",
      args: { name: "Tết", assigned_account_ids: [1, 2], rate_limit_min_delay_secs: 5, quiet_hours_enabled: false, timezone: "Asia/Ho_Chi_Minh" },
    },
  ]);
});

test("WhatsApp state changes answer null like v3; a single campaign and its recipients keep the worker answer", async () => {
  const { worker, calls } = fake((op) => (op === "campaigns.whatsappCampaign" ? { id: 3 } : op === "campaigns.whatsappCampaignRecipients" ? [{ id: 1 }] : true));
  const h = campaignHandlers(worker);
  for (const key of ["Campaigns.pauseWhatsappCampaign", "Campaigns.resumeWhatsappCampaign", "Campaigns.cancelWhatsappCampaign"]) {
    expect(await h[key]?.([3])).toBeNull();
  }
  expect(await h["Campaigns.whatsappCampaign"]?.([3])).toEqual({ id: 3 });
  expect(await h["Campaigns.whatsappCampaignRecipients"]?.([3])).toEqual([{ id: 1 }]);
  expect(await h["Campaigns.whatsappCampaignRecipients"]?.([3, 50, 100])).toEqual([{ id: 1 }]);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["campaigns.pauseWhatsappCampaign", { id: 3 }],
    ["campaigns.resumeWhatsappCampaign", { id: 3 }],
    ["campaigns.cancelWhatsappCampaign", { id: 3 }],
    ["campaigns.whatsappCampaign", { id: 3 }],
    ["campaigns.whatsappCampaignRecipients", { campaign_id: 3 }],
    ["campaigns.whatsappCampaignRecipients", { campaign_id: 3, limit: 50, offset: 100 }],
  ]);
});

test("unified campaigns: ids and payloads are renamed to the worker members; start, pause and delete answer null", async () => {
  const { worker, calls } = fake((op) => (op === "campaigns.enrollLeadsIntoCampaign" ? 2 : op === "campaigns.saveUnifiedCampaign" ? 9 : { ok: 1 }));
  const h = campaignHandlers(worker);
  expect(await h["Campaigns.startUnifiedCampaign"]?.([9])).toBeNull();
  expect(await h["Campaigns.pauseUnifiedCampaign"]?.([9])).toBeNull();
  expect(await h["Campaigns.deleteUnifiedCampaign"]?.([9])).toBeNull();
  expect(await h["Campaigns.enrollLeadsIntoCampaign"]?.([9, [1, 2]])).toBe(2);
  expect(await h["Campaigns.unifiedCampaignAnalytics"]?.([9])).toEqual({ ok: 1 });
  expect(await h["Campaigns.unifiedCampaignSteps"]?.([9])).toEqual({ ok: 1 });
  expect(await h["Campaigns.unifiedCampaignSaveImpact"]?.([9, [{ position: 1 }]])).toEqual({ ok: 1 });
  expect(await h["Campaigns.saveUnifiedCampaign"]?.([{ name: "A", description: null }, [{ position: 1 }], true])).toBe(9);
  expect(await h["Campaigns.saveUnifiedCampaign"]?.([{ name: "A" }, [], undefined])).toBe(9);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["campaigns.startUnifiedCampaign", { id: 9 }],
    ["campaigns.pauseUnifiedCampaign", { id: 9 }],
    ["campaigns.deleteUnifiedCampaign", { id: 9 }],
    ["campaigns.enrollLeadsIntoCampaign", { campaign_id: 9, lead_ids: [1, 2] }],
    ["campaigns.unifiedCampaignAnalytics", { campaign_id: 9 }],
    ["campaigns.unifiedCampaignSteps", { campaign_id: 9 }],
    ["campaigns.unifiedCampaignSaveImpact", { campaign_id: 9, steps: [{ position: 1 }] }],
    ["campaigns.saveUnifiedCampaign", { campaign: { name: "A", description: null }, steps: [{ position: 1 }], confirm_remove_pending: true }],
    ["campaigns.saveUnifiedCampaign", { campaign: { name: "A" }, steps: [] }],
  ]);
});

test("a worker error reaches the screen unchanged", async () => {
  const { worker } = fake(() => {
    throw new WorkerError("APP_ERROR", "campaign name must not be empty", true);
  });
  let caught: unknown = null;
  try {
    await campaignHandlers(worker)["Campaigns.createWhatsappCampaign"]?.([{ name: "" }]);
  } catch (e) {
    caught = e;
  }
  expect(caught instanceof WorkerError).toBe(true);
});

test("populateWhatsappCampaignRecipients sends the campaign id, the recipients and a string template; any other template is left out", async () => {
  const { worker, calls } = fake(() => ({ added: 2 }));
  const h = campaignHandlers(worker);
  const recipients = [{ leadId: 1 }, { leadId: 2 }];
  expect(await h["Campaigns.populateWhatsappCampaignRecipients"]?.([7, recipients, "Xin chào {name}"])).toEqual({ added: 2 });
  await h["Campaigns.populateWhatsappCampaignRecipients"]?.([7, recipients]);
  await h["Campaigns.populateWhatsappCampaignRecipients"]?.([7, recipients, null]);
  await h["Campaigns.populateWhatsappCampaignRecipients"]?.([7, recipients, 5]);
  expect(calls).toEqual([
    { op: "campaigns.populateWhatsappCampaignRecipients", args: { campaign_id: 7, recipients, template: "Xin chào {name}" } },
    { op: "campaigns.populateWhatsappCampaignRecipients", args: { campaign_id: 7, recipients } },
    { op: "campaigns.populateWhatsappCampaignRecipients", args: { campaign_id: 7, recipients } },
    { op: "campaigns.populateWhatsappCampaignRecipients", args: { campaign_id: 7, recipients } },
  ]);
});
