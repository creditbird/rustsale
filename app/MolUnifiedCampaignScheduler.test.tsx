// Molecular Tier-4 (#355): Unified Multi-Step Campaign Scheduler store + CampaignCenterScreen UI integration.
// Verifies claim -> engine dispatch -> complete cycle, boot crash recovery flag, single-flight guard,
// failure classification (RETRY vs FAILED, never retry delivery_unknown), immediate tick on Start/Enrol,
// and automatic refresh of both the campaign list and open analytics modal on `unified-campaign-updated`.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { openTestApp, startTestCore } from "./test/testCore";
import { emitEvent } from "./harness/emitEvent";
import type { CampaignAnalytics, UnifiedCampaign } from "./stores/campaigns";
import {
  classifyDispatchFailure,
  parseClaimOutput,
  parseCompleteOutput,
  runningCampaignTick,
  startUnifiedCampaignScheduler,
  tickUnifiedCampaignsOnce,
  UNIFIED_CAMPAIGN_UPDATED_EVENT,
  useUnifiedCampaignSchedulerDeps,
  type SchedulerRunOutput,
} from "./stores/unifiedCampaignScheduler";

const dir = `/tmp/rs-355-mol-uc-sched-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, text: string) => app.texts().some((t) => t.includes(text));

test("store helpers parse claim/complete JSON and classify transient vs permanent errors", () => {
  const claimed = parseClaimOutput(
    '{"ok":{"claimed":[{"execution_id":7,"campaign_id":2,"step_id":5,"step_order":1,"lead_id":11,"channel":"email","dispatch_op":"campaigns.sendEmailOutreach","dispatch_args":{"smtpId":1,"templateId":9,"leadIds":[11]},"rendered_text":"Hello","account_id":1}],"skipped":1,"cancelled":0,"failed":0,"recovered":2}}\n',
  );
  expect(claimed).not.toBeNull();
  expect(claimed?.claimed.length).toBe(1);
  expect(claimed?.claimed[0]?.execution_id).toBe(7);
  expect(claimed?.claimed[0]?.dispatch_op).toBe("campaigns.sendEmailOutreach");
  expect(claimed?.skipped).toBe(1);
  expect(claimed?.recovered).toBe(2);
  expect(parseClaimOutput("invalid")).toBeNull();

  const comp = parseCompleteOutput('{"ok":{"id":7,"status":"SENT","next_step_scheduled":true,"next_execution_id":18}}\n');
  expect(comp).toEqual({ id: 7, status: "SENT", next_step_scheduled: true, next_execution_id: 18 });
  expect(parseCompleteOutput("")).toBeNull();

  expect(classifyDispatchFailure(new Error("request timeout")).outcome).toBe("RETRY");
  expect(classifyDispatchFailure({ message: "provider_rate_limited", code: -305 }).outcome).toBe("RETRY");
  expect(classifyDispatchFailure({ message: "account_disconnected", code: -301 }).outcome).toBe("FAILED");
  expect(classifyDispatchFailure(new Error("delivery_unknown: ambiguous provider reply")).outcome).toBe("FAILED");
});

test("tickUnifiedCampaignsOnce passes boot recovery once, dispatches real engine op, completes, and guards single-flight", async () => {
  const procCalls: { program: string; args: string[] }[] = [];
  const engineCalls: { op: string; args: Record<string, unknown> | undefined }[] = [];
  const emitted: { name: string; payload: unknown }[] = [];

  let releaseClaim: ((out: SchedulerRunOutput) => void) | null = null;
  useUnifiedCampaignSchedulerDeps({
    dataDir: () => "/tmp/rs-355-fake-data",
    emit: (name, payload) => emitted.push({ name, payload }),
    callEngine: async (op, args) => {
      engineCalls.push({ op, args });
      if (op === "conversationNetwork.startDirect") {
        throw new Error("timeout waiting for upstream");
      }
      return { ok: true };
    },
    run: (program, args) => {
      procCalls.push({ program, args });
      if (args.includes("--claim") && procCalls.length === 1) {
        return new Promise<SchedulerRunOutput>((resolve) => {
          releaseClaim = resolve;
        });
      }
      if (args.includes("--claim")) {
        return Promise.resolve({
          code: 0,
          signal: null,
          stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
          stderr: "",
        });
      }
      const eid = Number(args[args.indexOf("--execution-id") + 1]);
      const outcome = args[args.indexOf("--outcome") + 1];
      const status = outcome === "SENT" ? "SENT" : outcome === "RETRY" ? "PENDING" : "FAILED";
      return Promise.resolve({
        code: 0,
        signal: null,
        stdout: `{"ok":{"id":${eid},"status":"${status}","next_step_scheduled":${status === "SENT"},"next_execution_id":${status === "SENT" ? 99 : null}}}\n`,
        stderr: "",
      });
    },
  });

  try {
    const p1 = tickUnifiedCampaignsOnce({ silent: true });
    expect(runningCampaignTick()).toBe(true);
    const p2 = tickUnifiedCampaignsOnce({ silent: true });
    expect(procCalls.length).toBe(1);
    expect(procCalls[0]?.program).toBe("/opt/rustsale-v4/rustsale-campaign-scheduler");
    expect(procCalls[0]?.args).toContain("--recover-stale-seconds");

    releaseClaim!({
      code: 0,
      signal: null,
      stdout: JSON.stringify({
        ok: {
          claimed: [
            {
              execution_id: 10,
              campaign_id: 1,
              step_id: 1,
              step_order: 1,
              lead_id: 5,
              channel: "email",
              dispatch_op: "campaigns.sendEmailOutreach",
              dispatch_args: { smtpId: 1, templateId: 3, leadIds: [5] },
              rendered_text: "Chao A",
              account_id: 1,
            },
            {
              execution_id: 11,
              campaign_id: 1,
              step_id: 2,
              step_order: 1,
              lead_id: 6,
              channel: "zalo",
              dispatch_op: "conversationNetwork.startDirect",
              dispatch_args: { channelAccountId: 2, phoneOrExternalId: "0909", displayName: "B", initialMessage: "Hi" },
              rendered_text: "Hi",
              account_id: 2,
            },
          ],
          skipped: 1,
          cancelled: 0,
          failed: 0,
          recovered: 1,
        },
      }) + "\n",
      stderr: "",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.stats).toEqual({
        claimed: 2,
        sent: 1,
        retried: 1,
        skipped: 1,
        cancelled: 0,
        failed: 0,
        recovered: 1,
        next_scheduled: 1,
      });
    }
    expect(runningCampaignTick()).toBe(false);
    expect(engineCalls.length).toBe(2);
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.name).toBe(UNIFIED_CAMPAIGN_UPDATED_EVENT);

    const r3 = await tickUnifiedCampaignsOnce({ silent: true });
    expect(r3.ok).toBe(true);
    const secondClaim = procCalls.filter((c) => c.args.includes("--claim"))[1];
    expect(secondClaim?.args).not.toContain("--recover-stale-seconds");
    expect(emitted.length).toBe(1);
  } finally {
    useUnifiedCampaignSchedulerDeps(null);
  }
});

test("startUnifiedCampaignScheduler registers interval and cleans up cleanly", async () => {
  let tickFn: (() => void) | null = null;
  let cleared = false;
  let runs = 0;

  const stop = startUnifiedCampaignScheduler({
    dataDir: () => "/tmp/rs-355-timer",
    emit: () => undefined,
    callEngine: async () => ({}),
    run: async () => {
      runs += 1;
      return {
        code: 0,
        signal: null,
        stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
        stderr: "",
      };
    },
    setIntervalFn: (fn) => {
      tickFn = fn;
      return 12345;
    },
    clearIntervalFn: (h) => {
      if (h === 12345) cleared = true;
    },
  });

  expect(tickFn).not.toBeNull();
  tickFn!();
  await eventually(async () => runs === 1);
  stop();
  expect(cleared).toBe(true);
  tickFn!();
  expect(runs).toBe(1);
});

test("CampaignCenterScreen triggers immediate scheduler tick on Start and refreshes open analytics modal on unified-campaign-updated", async () => {
  await startTestCore(dir);

  const now = "2026-12-14T00:00:00Z";
  let camp: UnifiedCampaign = {
    id: 42,
    name: "Chiến dịch Q4",
    description: "Đa bước email + Zalo",
    channel_type: "omnichannel",
    status: "PAUSED",
    audience_filter_json: null,
    schedule_config_json: null,
    created_at: now,
    updated_at: now,
  };
  let sentCount = 0;
  let analyticsLoads = 0;
  const schedRuns: { program: string; args: string[] }[] = [];

  const app = await openTestApp({
    entry: "./harness/MolUnifiedCampaignSchedulerApp.tsx",
    modules: {
      process: {
        "default.run": (program: string, args: string[]) => {
          if (program === "/opt/rustsale-v4/rustsale-campaign-scheduler") {
            schedRuns.push({ program, args });
            return Promise.resolve({
              code: 0,
              signal: null,
              stdout: '{"ok":{"claimed":[],"skipped":0,"cancelled":0,"failed":0,"recovered":0}}\n',
              stderr: "",
            });
          }
          return Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" });
        },
      },
    },
    overrides: {
      "Campaigns.unifiedCampaigns": () => [{ ...camp }],
      "Campaigns.startUnifiedCampaign": () => {
        camp = { ...camp, status: "ACTIVE" };
        return true;
      },
      "Campaigns.unifiedCampaignAnalytics": () => {
        analyticsLoads += 1;
        const a: CampaignAnalytics = {
          campaign_id: 42,
          campaign_name: camp.name,
          campaign_status: camp.status,
          total_enrolled: 2,
          total_steps: 2,
          total_executions: 2,
          pending_count: sentCount === 0 ? 2 : 1,
          sent_count: sentCount,
          delivered_count: 0,
          replied_count: 0,
          failed_count: 0,
          skipped_count: 0,
          converted_count: 0,
          response_rate: 0,
          conversion_rate: 0,
          step_breakdown: [
            {
              step_id: 1,
              step_order: 1,
              channel: "email",
              pending: sentCount === 0 ? 2 : 1,
              sent: sentCount,
              delivered: 0,
              replied: 0,
              failed: 0,
              skipped: 0,
            },
          ],
        };
        return a;
      },
    },
  });

  await app.setViewport(1280, 1080);
  await app.press("id:nav-campaign_center");
  await app.waitFor("id:cc-toggle-42");

  // Pressing "Chạy" activates the campaign and immediately triggers the pure-Rul scheduler
  await app.press("id:cc-toggle-42");
  await app.waitUntil(() => schedRuns.length >= 1 && camp.status === "ACTIVE", { timeout: 8000 });
  expect(schedRuns[0]?.args).toContain("--claim");

  // Open analytics modal -> shows sent = 0
  await app.press("id:cc-analytics-42");
  await app.waitFor("id:cc-an-sent");
  expect(has(app, "gửi 0")).toBe(true);

  // Background `unified-campaign-updated` event refreshes both list and open analytics modal live
  sentCount = 1;
  const beforeLoads = analyticsLoads;
  await emitEvent(app, "emit-campaign-updated");
  await app.waitUntil(() => analyticsLoads > beforeLoads && has(app, "gửi 1"), { timeout: 8000 });
  expect(has(app, "gửi 1")).toBe(true);
});
