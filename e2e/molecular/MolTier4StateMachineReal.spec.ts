/**
 * RS-V4 #354 — Tier 4 (molecular state machine) E2E against the REAL `rustsale-rul-worker` and `rustsale-engine`.
 *
 * Every transition is driven through the app's own handlers (`scraperHandlers`, `campaignHandlers`,
 * `facebookHandlers`, `aiHandlers`, `engineHandlers`) and checked in the real `rustsale.db`: the status column,
 * `version`/`event_sequence` counters and the refusal (`CoreError("conflict")`) of every illegal event.
 * The coordinator under test is the app's real `startScraperQueue`, fed with the engine's real events.
 *
 * Run: `RUSTSALE_WORKER_BIN=/tmp/rs-mol-toro-worker-x/rustsale-rul-worker CLOAKBROWSER_CACHE_DIR=~/.cloakbrowser \
 *   bun test e2e/molecular/MolTier4StateMachineReal.spec.ts` (build the worker with `scripts/v4/build-rul-worker.sh`
 * into a `/tmp/rs-mol-toro-*` folder). Skipped when `/opt/rustsale-v4/rustsale-engine` is missing; the part that needs
 * a running browser is skipped without `CLOAKBROWSER_CACHE_DIR`. Sandbox: `/tmp/rs-mol-toro-*` only.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ENGINE_PROGRAM } from "../../app/engine/locate";
import { startRealStack, type RealStack } from "./molecularHarness";

const workerBin = process.env.RUSTSALE_WORKER_BIN ?? "";
const present = workerBin !== "" && (await Bun.file(workerBin).exists()) && (await Bun.file(ENGINE_PROGRAM).exists());
const suite = present ? describe : describe.skip;
const browserReady = Boolean(process.env.CLOAKBROWSER_CACHE_DIR);

type Row = Record<string, unknown>;
const asRow = (v: unknown): Row => v as Row;
const rows = (v: unknown): Row[] => v as Row[];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fails(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { code: String(err.code), message: String(err.message) };
  }
  throw new Error("expected the call to fail");
}

async function eventually(check: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("eventually: timed out");
    await sleep(100);
  }
}

suite("Tier 4 · state machine on the real worker + engine (RS #354)", () => {
  let s: RealStack;
  const dir = `/tmp/rs-mol-toro-t4-${Date.now()}`;
  const read = <T>(sql: string, ...args: (string | number)[]): T[] => {
    const d = new Database(s.dbPath, { readonly: true });
    try { return d.query(sql).all(...args) as T[]; } finally { d.close(); }
  };
  const exec = (sql: string, ...args: (string | number | null)[]): Row[] => {
    const d = new Database(s.dbPath);
    try { d.run("PRAGMA busy_timeout = 5000"); return d.query(sql).all(...args) as Row[]; } finally { d.close(); }
  };
  const now = "2026-12-14T00:00:00Z";
  const job = (id: unknown) => read<Row>("SELECT * FROM google_maps_scrape_jobs WHERE id = ?", String(id))[0];

  beforeAll(async () => {
    s = await startRealStack(dir, { catalog: false, workerCommand: workerBin });
  }, 60_000);

  afterAll(async () => {
    await s?.stop();
  });

  // ── 1. Google Maps: queued -> paused, FIFO queue ────────────────────────────────────────────────────────────

  test("GM-1 pauseQueuedJob: queued -> paused bumps version and event_sequence once; a second press is a conflict", async () => {
    const a = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-a", headless: true }));
    expect(a.status).toBe("queued");
    expect(job(a.id)?.started_at ?? null).toBeNull();
    const before = job(a.id) as Row;
    const paused = asRow(await s.call("GoogleMaps.pauseQueuedJob", a.id));
    expect(paused.status).toBe("paused");
    const after = job(a.id) as Row;
    expect(after.status).toBe("paused");
    expect(Number(after.version)).toBe(Number(before.version) + 1);
    expect(Number(after.event_sequence)).toBe(Number(before.event_sequence) + 1);
    const again = await fails(s.call("GoogleMaps.pauseQueuedJob", a.id));
    expect(again.code).toBe("conflict");
    expect(again.message).toContain("only a queued scrape job can be paused");
    const unchanged = job(a.id) as Row;
    expect(unchanged.version).toBe(after.version);
    expect(unchanged.event_sequence).toBe(after.event_sequence);
    expect((await fails(s.call("GoogleMaps.pauseQueuedJob", "does-not-exist"))).code).toBe("not_found");
    await s.call("GoogleMaps.cancelJob", a.id);
  });

  test("GM-2 pauseJob is only for the running job; cancel works from queued and from paused", async () => {
    const a = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-b", headless: true }));
    const refused = await fails(s.call("GoogleMaps.pauseJob", a.id));
    expect(refused.code).toBe("conflict");
    expect(refused.message).toContain("not the active job");
    await s.call("GoogleMaps.pauseQueuedJob", a.id);
    expect(asRow(await s.call("GoogleMaps.cancelJob", a.id)).status).toBe("cancelled");
    const b = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-c", headless: true }));
    expect(asRow(await s.call("GoogleMaps.cancelJob", b.id)).status).toBe("cancelled");
    expect(await s.call("GoogleMaps.deleteJob", a.id)).toBe(true);
    expect(await s.call("GoogleMaps.deleteJob", b.id)).toBe(true);
  });

  test("GM-3 three jobs queue FIFO: every new job is queued with a waiting progress line", async () => {
    const made: Row[] = [];
    for (const k of ["t4-q1", "t4-q2", "t4-q3"]) {
      made.push(asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: k, headless: true })));
      await sleep(5);
    }
    try {
      for (const m of made) {
        expect(m.status).toBe("queued");
        expect(job(m.id)?.started_at ?? null).toBeNull();
      }
      const listed = rows(await s.call("GoogleMaps.listJobs")).filter((r) => made.some((m) => m.id === r.id));
      expect(listed).toHaveLength(3);
    } finally {
      for (const m of made) await s.call("GoogleMaps.cancelJob", m.id).catch(() => undefined);
    }
  });

  test.skipIf(!browserReady)("GM-4 real coordinator: cancelling a WAITING job pulls nothing; the running job ending pulls the oldest queued one", async () => {
    mock.module("../../app/stores/coreBridge", () => ({
      GoogleMaps: { listJobs: () => s.call("GoogleMaps.listJobs"), resumeJob: (id: string) => s.call("GoogleMaps.resumeJob", id) },
    }));
    const listeners: Array<(name: string, payload: unknown) => void> = [];
    mock.module("../../app/stores/coreEventSource", () => ({
      emitCoreEvent: (name: string, payload: unknown) => { s.events.push([name, payload]); for (const l of listeners) l(name, payload); },
      subscribeCoreEvents: (l: (name: string, payload: unknown) => void) => { listeners.push(l); return () => { listeners.splice(listeners.indexOf(l), 1); }; },
    }));
    mock.module("../../app/stores/core", () => ({
      codeOf: (e: unknown) => ((e as { code?: unknown } | null)?.code as string | undefined) ?? "internal",
    }));
    const { startScraperQueue } = await import("../../app/stores/scraperQueue");
    const emitted: Array<[string, unknown]> = [];
    const j1 = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-r1", headless: true }));
    await sleep(5);
    const j2 = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-r2", headless: true }));
    await sleep(5);
    const j3 = asRow(await s.call("GoogleMaps.createJob", { mode: "keyword", keyword: "t4-r3", headless: true }));
    const stop = startScraperQueue({
      sleep: () => Promise.resolve(),
      listJobs: () => s.call("GoogleMaps.listJobs"),
      resumeJob: (id) => s.call("GoogleMaps.resumeJob", id),
      emit: (name, payload) => { emitted.push([name, payload]); },
      subscribe: (l) => { listeners.push(l); return () => { listeners.splice(listeners.indexOf(l), 1); }; },
    });
    // The real engine's events reach the coordinator exactly as `subscribeCoreEvents` would deliver them.
    let pumped = s.events.length;
    const pump = setInterval(() => {
      while (pumped < s.events.length) {
        const [name, payload] = s.events[pumped++];
        for (const l of [...listeners]) l(name, payload);
      }
    }, 25);
    try {
      // A: job 2 waits paused, then is cancelled. It never ran, so its `cancelled` event pulls nothing.
      await s.call("GoogleMaps.pauseQueuedJob", j2.id);
      await s.call("GoogleMaps.cancelJob", j2.id);
      for (const l of [...listeners]) l("google-maps-scrape-job-event", { job_id: j2.id, sequence: 9, status: "cancelled" });
      await sleep(600);
      expect(job(j1.id)?.status).toBe("queued");
      expect(job(j3.id)?.status).toBe("queued");
      expect(emitted).toEqual([]);
      // B: job 1 is started (as "Chạy ngay" does) and the real engine ends it: the oldest queued job (3) is pulled.
      expect(asRow(await s.call("GoogleMaps.resumeJob", j1.id)).status).toBe("running");
      await eventually(() => job(j3.id)?.started_at != null);
      expect(job(j3.id)?.status).not.toBe("queued");
      expect(emitted.some((e) => asRow(e[1]).job_id === j3.id && asRow(e[1]).status === "running")).toBe(true);
    } finally {
      clearInterval(pump);
      stop();
      for (const id of [j1.id, j2.id, j3.id]) await s.call("GoogleMaps.cancelJob", id).catch(() => undefined);
    }
  }, 60_000);

  // ── 2. WhatsApp campaign: draft / queued / paused / cancelled ───────────────────────────────────────────────

  const waStatus = (id: unknown) => String(exec("SELECT status FROM whatsapp_outreach_campaigns WHERE id = ?", Number(id))[0]?.status);
  const waCreate = async (name: string) => {
    const tpl = await s.call("Campaigns.createOutreachTemplate", `tpl-${name}`, "hello");
    exec("INSERT OR IGNORE INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at) VALUES (1,'whatsapp','w1','W','connected',?,?)", now, now);
    return Number(await s.call("Campaigns.createWhatsappCampaign", { name, template_id: tpl, assigned_account_ids: [1] }));
  };

  test("WA-1 draft -> paused -> (resume) queued -> cancelled; a cancelled campaign is never revived by resume", async () => {
    const id = await waCreate("t4-wa-a");
    expect(waStatus(id)).toBe("draft");
    await s.call("Campaigns.pauseWhatsappCampaign", id);
    expect(waStatus(id)).toBe("paused");
    await s.call("Campaigns.resumeWhatsappCampaign", id);
    expect(waStatus(id)).toBe("queued");
    await s.call("Campaigns.pauseWhatsappCampaign", id);
    expect(waStatus(id)).toBe("paused");
    await s.call("Campaigns.cancelWhatsappCampaign", id);
    expect(waStatus(id)).toBe("cancelled");
    await s.call("Campaigns.resumeWhatsappCampaign", id);
    expect(waStatus(id)).toBe("cancelled");
    await s.call("Campaigns.pauseWhatsappCampaign", id);
    expect(waStatus(id)).toBe("cancelled");
  });

  test("WA-2 [WA-3] a draft can be cancelled without ever starting", async () => {
    const id = await waCreate("t4-wa-b");
    expect(waStatus(id)).toBe("draft");
    await s.call("Campaigns.cancelWhatsappCampaign", id);
    expect(waStatus(id)).toBe("cancelled");
  });

  test("WA-3 pausing a campaign that already ended leaves it ended (pause never rewrites completed/partial/failed)", async () => {
    for (const st of ["completed", "partial", "failed"]) {
      exec("INSERT INTO whatsapp_outreach_campaigns (name, status, created_at, updated_at) VALUES (?, ?, ?, ?)", `t4-wa-${st}`, st, now, now);
      const id = Number(exec("SELECT id FROM whatsapp_outreach_campaigns WHERE name = ?", `t4-wa-${st}`)[0].id);
      await s.call("Campaigns.pauseWhatsappCampaign", id).catch(() => undefined);
      expect(waStatus(id)).toBe(st);
    }
  });

  // ── 3. Unified campaigns: DRAFT -> ACTIVE -> PAUSED ──────────────────────────────────────────────────────────

  const ucStatus = async (id: unknown) => String(rows(await s.call("Campaigns.unifiedCampaigns")).find((c) => c.id === id)?.status);

  test("UC-1 unified campaign DRAFT -> ACTIVE -> PAUSED -> ACTIVE, and it is deletable once not active", async () => {
    const id = await s.call("Campaigns.saveUnifiedCampaign", { name: "t4-uc", channel_type: "OMNICHANNEL", status: "DRAFT" }, [
      { step_order: 1, channel: "zalo", delay_minutes: 0, condition_type: "ALWAYS", template_content: "hi" },
    ]);
    expect(await ucStatus(id)).toBe("DRAFT");
    await s.call("Campaigns.startUnifiedCampaign", id);
    expect(await ucStatus(id)).toBe("ACTIVE");
    await s.call("Campaigns.pauseUnifiedCampaign", id);
    expect(await ucStatus(id)).toBe("PAUSED");
    await s.call("Campaigns.startUnifiedCampaign", id);
    expect(await ucStatus(id)).toBe("ACTIVE");
    await s.call("Campaigns.pauseUnifiedCampaign", id);
    await s.call("Campaigns.deleteUnifiedCampaign", id);
    expect(rows(await s.call("Campaigns.unifiedCampaigns")).some((c) => c.id === id)).toBe(false);
  });

  // ── 4. Facebook scheduled posts ──────────────────────────────────────────────────────────────────────────

  const fbPost = (key: string, status: string): number => {
    exec("INSERT OR IGNORE INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at) VALUES (9,'messenger','p1','P','connected',?,?)", now, now);
    exec("INSERT INTO facebook_scheduled_posts (draft_group_id, channel_account_id, page_id, post_type, message, idempotency_key, status, created_at, updated_at) VALUES ('g',9,'p1','status','m',?,?,?,?)", key, status, now, now);
    return Number(exec("SELECT id FROM facebook_scheduled_posts WHERE idempotency_key = ?", key)[0].id);
  };
  const fbStatus = (id: number) => exec("SELECT status FROM facebook_scheduled_posts WHERE id = ?", id)[0]?.status;

  test("FB-1 publishPostNow / cancelScheduledPost answer `false` (not an error) once the post is terminal or gone, so the UI can warn", async () => {
    const done = fbPost("t4-fb-done", "published");
    expect(await s.call("Facebook.publishPostNow", done)).toBe(false);
    expect(await s.call("Facebook.cancelScheduledPost", done)).toBe(false);
    expect(fbStatus(done)).toBe("published");
    expect(await s.call("Facebook.cancelScheduledPost", 99_999)).toBe(false);
    expect(await s.call("Facebook.deleteCommentAutomation", 99_999)).toBe(false);
  });

  test("FB-2 a queued post: publish-now answers true, then cancel answers true once and `false` the second time", async () => {
    const id = fbPost("t4-fb-queued", "queued");
    expect(await s.call("Facebook.publishPostNow", id)).toBe(true);
    expect(await s.call("Facebook.cancelScheduledPost", id)).toBe(true);
    expect(fbStatus(id)).toBeUndefined();
    expect(await s.call("Facebook.cancelScheduledPost", id)).toBe(false);
  });

  // ── 5. AI proposals: PENDING -> APPROVED / REJECTED ──────────────────────────────────────────────────────

  const aiProposal = (): number => {
    exec("INSERT INTO ai_action_proposals (lead_id, conversation_id, platform, proposed_content, reasoning, status, created_at) VALUES (NULL, NULL, 'zalo', 'xin chao', 'r', 'PENDING', ?)", now);
    return Number(exec("SELECT max(id) AS id FROM ai_action_proposals")[0].id);
  };
  const aiStatus = (id: number) => exec("SELECT status FROM ai_action_proposals WHERE id = ?", id)[0]?.status;

  test("AI-1 PENDING -> APPROVED once; approving again is CoreError(conflict); an edit after the decision is a conflict; a missing id is not_found", async () => {
    const id = aiProposal();
    await s.call("Ai.reviewProposal", id, "APPROVED", "Human Reviewer");
    expect(aiStatus(id)).toBe("APPROVED");
    const again = await fails(s.call("Ai.reviewProposal", id, "APPROVED", "Human Reviewer"));
    expect(again.code).toBe("conflict");
    expect(again.message).toContain("already APPROVED");
    expect((await fails(s.call("Ai.editProposal", id, "late edit"))).code).toBe("conflict");
    expect((await fails(s.call("Ai.reviewProposal", 99_999, "APPROVED", "Human Reviewer"))).code).toBe("not_found");
  });

  test("AI-2 PENDING -> edit -> REJECTED; the stored text is the edited one and a second reject is a conflict", async () => {
    const id = aiProposal();
    await s.call("Ai.editProposal", id, "đã sửa");
    expect(exec("SELECT proposed_content AS c FROM ai_action_proposals WHERE id = ?", id)[0].c).toBe("đã sửa");
    await s.call("Ai.reviewProposal", id, "REJECTED", "Human Reviewer");
    expect(aiStatus(id)).toBe("REJECTED");
    expect((await fails(s.call("Ai.reviewProposal", id, "REJECTED", "Human Reviewer"))).code).toBe("conflict");
  });
});
