// RS-V4 #354: WhatsApp Outreach state machine on the screen (S x E -> S'): which buttons each campaign status offers, and
// the exact core commands a press sends. Resume is `resumeWhatsappCampaign` (paused -> queued) THEN `startWhatsappCampaign`
// (queued -> running), in that order, and a double press on the same campaign sends only one chain.
import { expect, test } from "nsh/test";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v4-mol-wa-sm-${Date.now()}`;
type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

const campaign = (id: number, status: string) => ({
  id, name: `WA SM ${id}`, template_id: null, status, total_recipients: 3, sent_count: 0, delivered_count: 0, read_count: 0,
  failed_count: 0, skipped_count: 0, assigned_account_ids: [1], rate_limit_min_delay_secs: 8, rate_limit_max_delay_secs: 20,
  burst_limit_per_batch: 25, burst_pause_secs: 60, quiet_hours_enabled: false, quiet_hours_start: "22:00", quiet_hours_end: "07:30",
  timezone: "Asia/Ho_Chi_Minh", last_heartbeat_at: null, started_at: null, completed_at: null,
  created_at: "2026-12-14T02:00:00Z", updated_at: "2026-12-14T02:00:00Z",
});

interface Rig { rows: Array<ReturnType<typeof campaign>>; calls: string[] }

async function open(rig: Rig): Promise<App> {
  await startTestCore(dir);
  const set = (id: number, status: string) => { const c = rig.rows.find((r) => r.id === id); if (c !== undefined) c.status = status; };
  const app = await openTestApp({
    overrides: {
      "Campaigns.whatsappCampaigns": () => rig.rows.map((r) => ({ ...r })),
      "Campaigns.startWhatsappCampaign": (id: number) => { rig.calls.push(`start:${id}`); set(id, "running"); return null; },
      "Campaigns.pauseWhatsappCampaign": (id: number) => { rig.calls.push(`pause:${id}`); set(id, "paused"); return null; },
      "Campaigns.resumeWhatsappCampaign": (id: number) => { rig.calls.push(`resume:${id}`); set(id, "queued"); return null; },
      "Campaigns.cancelWhatsappCampaign": (id: number) => { rig.calls.push(`cancel:${id}`); set(id, "cancelled"); return null; },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-whatsapp_outreach");
  await app.waitFor("id:wa-search");
  return app;
}

test("MW-1: each status offers exactly its buttons: draft Bắt đầu + Huỷ; queued/running Tạm dừng + Huỷ; paused Tiếp tục + Huỷ; ended none", async () => {
  const rig: Rig = { rows: [campaign(1, "draft"), campaign(2, "queued"), campaign(3, "running"), campaign(4, "paused"), campaign(5, "completed"), campaign(6, "cancelled")], calls: [] };
  const app = await open(rig);
  await app.waitUntil(() => has(app, "WA SM 6"));
  const shown = (id: number) => (["start", "pause", "resume", "cancel"] as const).filter((k) => app.shows(`id:wa-${k}-${id}`));
  expect(shown(1)).toEqual(["start", "cancel"]);
  expect(shown(2)).toEqual(["pause", "cancel"]);
  expect(shown(3)).toEqual(["pause", "cancel"]);
  expect(shown(4)).toEqual(["resume", "cancel"]);
  expect(shown(5)).toEqual([]);
  expect(shown(6)).toEqual([]);
});

test("MW-2: Bắt đầu on a draft -> startWhatsappCampaign, which then offers Tạm dừng + Huỷ and no Bắt đầu", async () => {
  const rig: Rig = { rows: [campaign(1, "draft")], calls: [] };
  const app = await open(rig);
  await app.waitFor("id:wa-start-1");
  await app.press("id:wa-start-1");
  await app.waitUntil(() => rig.calls.includes("start:1"));
  await app.waitFor("id:wa-pause-1");
  expect(rig.calls).toEqual(["start:1"]);
  expect(app.shows("id:wa-start-1")).toBe(false);
  expect(app.shows("id:wa-cancel-1")).toBe(true);
});

test("MW-3: Tạm dừng on a queued campaign -> pauseWhatsappCampaign, then Tiếp tục + Huỷ", async () => {
  const rig: Rig = { rows: [campaign(2, "queued")], calls: [] };
  const app = await open(rig);
  await app.waitFor("id:wa-pause-2");
  await app.press("id:wa-pause-2");
  await app.waitUntil(() => rig.calls.includes("pause:2"));
  await app.waitFor("id:wa-resume-2");
  expect(rig.calls).toEqual(["pause:2"]);
  expect(app.shows("id:wa-pause-2")).toBe(false);
  expect(app.shows("id:wa-cancel-2")).toBe(true);
});

test("MW-4: Tiếp tục on a paused campaign sends resume THEN start, and the campaign ends running with Tạm dừng", async () => {
  const rig: Rig = { rows: [campaign(4, "paused")], calls: [] };
  const app = await open(rig);
  await app.waitFor("id:wa-resume-4");
  await app.press("id:wa-resume-4");
  await app.waitUntil(() => rig.calls.length === 2);
  expect(rig.calls).toEqual(["resume:4", "start:4"]);
  await app.waitFor("id:wa-pause-4");
  expect(app.shows("id:wa-resume-4")).toBe(false);
  expect(app.shows("id:wa-start-4")).toBe(false);
});

test("MW-5: Huỷ on a queued and on a paused campaign -> cancelWhatsappCampaign, no buttons left", async () => {
  const rig: Rig = { rows: [campaign(2, "queued"), campaign(4, "paused")], calls: [] };
  const app = await open(rig);
  await app.waitFor("id:wa-cancel-2");
  await app.press("id:wa-cancel-2");
  await app.waitUntil(() => rig.calls.includes("cancel:2"));
  await app.waitUntil(() => !app.shows("id:wa-cancel-2"));
  await app.press("id:wa-cancel-4");
  await app.waitUntil(() => rig.calls.includes("cancel:4"));
  await app.waitUntil(() => !app.shows("id:wa-cancel-4"));
  expect(rig.calls).toEqual(["cancel:2", "cancel:4"]);
  expect(has(app, "cancelled")).toBe(true);
});

test("MW-5b [WA-3]: a draft can be cancelled (Huỷ) without ever being started", async () => {
  const rig: Rig = { rows: [campaign(1, "draft")], calls: [] };
  const app = await open(rig);
  await app.waitFor("id:wa-cancel-1");
  await app.press("id:wa-cancel-1");
  await app.waitUntil(() => rig.calls.includes("cancel:1"));
  await app.waitUntil(() => !app.shows("id:wa-cancel-1"));
  expect(rig.calls).toEqual(["cancel:1"]);
  expect(app.shows("id:wa-start-1")).toBe(false);
});

test("MW-6: a refused resume (campaign already moved) refreshes the list and offers no stale Bắt đầu", async () => {
  const rig: Rig = { rows: [campaign(4, "paused")], calls: [] };
  await startTestCore(dir);
  const app = await openTestApp({
    overrides: {
      "Campaigns.whatsappCampaigns": () => rig.rows.map((r) => ({ ...r })),
      "Campaigns.resumeWhatsappCampaign": (id: number) => {
        rig.calls.push(`resume:${id}`);
        rig.rows[0].status = "running";
        throw Object.assign(new Error("campaign cannot start from running"), { code: "conflict" });
      },
      "Campaigns.startWhatsappCampaign": (id: number) => { rig.calls.push(`start:${id}`); return null; },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-whatsapp_outreach");
  await app.waitFor("id:wa-resume-4");
  await app.press("id:wa-resume-4");
  await app.waitUntil(() => rig.calls.includes("resume:4"));
  // the chain stops at the refused resume; the list is re-read and shows the campaign the way the core has it now
  await app.waitFor("id:wa-pause-4");
  expect(rig.calls).toEqual(["resume:4"]);
  expect(app.shows("id:wa-start-4")).toBe(false);
});
