// RS #549: Automated mock-server & security test suite for pure-Rul `rsale-kelvot-sync` CLI (0 Rust).
// Builds the real native binary via `scripts/v4/build-rul-kelvot-sync.sh` into /tmp (outside repo),
// exercises all 4 subcommands against loopback mock RSale daemon & KELVOT ERP servers, and checks
// Gate G0 hard-blocking, idempotency, exact KELVOT DTO contracts, chunked HTTP, and 0 secret leaks.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../../..");
const TMP = `/tmp/rs-549-kelvot-sync-test-${process.pid}`;
const BUILD_DIR = join(TMP, "bin");
let BIN = process.env.KELVOT_SYNC_BIN?.trim() || "";

const RSALE_SECRET = "rsale_live_super_secret_token_9f8e7d6c5b4a";
const KELVOT_SECRET = "kv_live_cb_secret_api_key_1a2b3c4d5e6f";

function rulBuildEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["RUL_STDLIB_DIR", "RUL_BIN", "RUL_TARGET"] as const) {
    const val = process.env[key];
    if (val) out[key] = val;
  }
  return out;
}

function sh(cmd: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: TMP,
      ...rulBuildEnv(),
      ...env,
    },
  });
  return {
    code: proc.exitCode,
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
  };
}

async function runCli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([BIN, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: TMP,
      ...env,
    },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

type RecordedCall = {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  bodyText: string;
  body: any;
};

function startMockKelvot(expectedApiKey: string) {
  const calls: RecordedCall[] = [];
  let leadSeq = 0;
  let oppSeq = 0;
  let actSeq = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const bodyText = req.method === "GET" ? "" : await req.text();
      let body: any = null;
      if (bodyText.length > 0) {
        try {
          body = JSON.parse(bodyText);
        } catch {
          body = bodyText;
        }
      }
      calls.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        headers,
        bodyText,
        body,
      });

      if (headers["authorization"] !== `ApiKey ${expectedApiKey}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (headers["user-agent"] !== "CreditBird-Sync/1.0") {
        return Response.json({ error: "bad user-agent" }, { status: 400 });
      }

      // GET /api/v1/partners (also exercises chunked streaming when search=chunked and >10 items when search=many)
      if (req.method === "GET" && url.pathname === "/api/v1/partners") {
        const search = (url.searchParams.get("search") ?? "").toLowerCase();
        const all =
          search === "many"
            ? Array.from({ length: 18 }, (_, i) => ({
                partnerId: `p-${1001 + i}`,
                code: `CUST-${String(i + 1).padStart(3, "0")}`,
                name: `Drayage Partner ${i + 1}`,
              }))
            : [
                { partnerId: "p-1111", code: "CUST-001", name: "Acme Drayage Logistics" },
                { partnerId: "p-2222", code: "CUST-002", name: "Saigon Port Freight JSC" },
                { partnerId: "p-3333", code: "CUST-003", name: "Pacific Intermodal Corp" },
              ];
        const filtered =
          search && search !== "chunked" && search !== "many"
            ? all.filter((p) => p.name.toLowerCase().includes(search))
            : all;
        const limit = Number(url.searchParams.get("page_size") ?? "20");
        const items = filtered.slice(0, limit);
        const payload = JSON.stringify({
          items,
          total: filtered.length,
          page: 1,
          pageSize: limit,
          totalPages: 1,
        });
        if (search === "chunked") {
          const mid = Math.floor(payload.length / 2);
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(payload.slice(0, mid)));
              controller.enqueue(new TextEncoder().encode(payload.slice(mid)));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      // POST /api/v1/enterprise/crm/leads
      if (req.method === "POST" && url.pathname === "/api/v1/enterprise/crm/leads") {
        if (!body?.companyName || !body?.contactName) {
          return Response.json({ error: "companyName and contactName required" }, { status: 422 });
        }
        const leadId = `kv-lead-${++leadSeq}`;
        return Response.json(
          {
            leadId,
            code: `LEAD-00${leadSeq}`,
            companyName: body.companyName,
            contactName: body.contactName,
            leadScore: body.leadScore ?? 25,
            status: "new",
            notes: body.notes ?? null,
          },
          { status: 201 },
        );
      }

      // PUT /api/v1/enterprise/crm/leads/:id
      const putLead = url.pathname.match(/^\/api\/v1\/enterprise\/crm\/leads\/([^/]+)$/);
      if (req.method === "PUT" && putLead) {
        return Response.json({
          leadId: putLead[1],
          companyName: body.companyName,
          contactName: body.contactName,
          notes: body.notes,
        });
      }

      // POST /api/v1/enterprise/crm/leads/:id/qualify
      const qualLead = url.pathname.match(/^\/api\/v1\/enterprise\/crm\/leads\/([^/]+)\/qualify$/);
      if (req.method === "POST" && qualLead) {
        return Response.json({
          leadId: qualLead[1],
          status: body.status ?? "qualified",
          leadScore: body.leadScore ?? 80,
        });
      }

      // POST /api/v1/enterprise/crm/leads/:id/convert
      const convLead = url.pathname.match(/^\/api\/v1\/enterprise\/crm\/leads\/([^/]+)\/convert$/);
      if (req.method === "POST" && convLead) {
        const oppId = `kv-opp-${++oppSeq}`;
        return Response.json({
          lead: { leadId: convLead[1], status: "converted" },
          opportunity: {
            opportunityId: oppId,
            code: `OPP-00${oppSeq}`,
            title: body.opportunityTitle ?? "Opportunity",
            expectedRevenue: body.expectedRevenue ?? 0,
            currencyCode: "VND",
            stage: "qualified",
          },
          contact: { contactId: `kv-contact-${oppSeq}` },
        });
      }

      // PUT /api/v1/enterprise/crm/opportunities/:id
      const putOpp = url.pathname.match(/^\/api\/v1\/enterprise\/crm\/opportunities\/([^/]+)$/);
      if (req.method === "PUT" && putOpp) {
        return Response.json({
          opportunityId: putOpp[1],
          currencyCode: body.currencyCode ?? "VND",
          tags: body.tags ?? [],
          pipelineName: body.pipelineName ?? "Enterprise B2B",
        });
      }

      // POST /api/v1/enterprise/crm/opportunities/:id/stage
      const stageOpp = url.pathname.match(
        /^\/api\/v1\/enterprise\/crm\/opportunities\/([^/]+)\/stage$/,
      );
      if (req.method === "POST" && stageOpp) {
        const validStages = ["new", "qualified", "proposition", "negotiation", "won", "lost"];
        if (!validStages.includes(body?.stage)) {
          return Response.json({ error: `invalid stage: ${body?.stage}` }, { status: 422 });
        }
        return Response.json({
          opportunityId: stageOpp[1],
          stage: body.stage,
        });
      }

      // POST /api/v1/enterprise/crm/activities
      if (req.method === "POST" && url.pathname === "/api/v1/enterprise/crm/activities") {
        const validTypes = ["call", "email", "meeting", "demo", "follow_up"];
        if (!validTypes.includes(body?.activityType)) {
          return Response.json(
            { error: `invalid activityType enum: ${body?.activityType}` },
            { status: 422 },
          );
        }
        if (!body?.partnerName || !body?.summary) {
          return Response.json({ error: "partnerName and summary required" }, { status: 422 });
        }
        const activityId = `kv-act-${++actSeq}`;
        return Response.json(
          {
            activityId,
            partnerName: body.partnerName,
            opportunityId: body.opportunityId ?? null,
            activityType: body.activityType,
            summary: body.summary,
            outcomeNotes: body.outcomeNotes ?? null,
          },
          { status: 201 },
        );
      }

      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    clear: () => {
      calls.length = 0;
    },
    stop: () => server.stop(true),
  };
}

function startMockRsaleDaemon(expectedToken: string, pages: Record<string, any>, leadCats: Record<number, any[]>) {
  const rpcCalls: any[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== `Bearer ${expectedToken}`) {
        return Response.json({ ok: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
      }
      if (req.method === "POST" && url.pathname === "/v1/rpc") {
        const body = JSON.parse(await req.text());
        rpcCalls.push(body);
        if (body.op === "leads.page") {
          const cursor = body.args?.cursor ?? "FIRST";
          return Response.json({ ok: true, result: pages[cursor] ?? { items: [], nextCursor: null } });
        }
        if (body.op === "categories.forLead") {
          const lid = Number(body.args?.leadId ?? body.args?.lead_id);
          return Response.json({ ok: true, result: leadCats[lid] ?? [] });
        }
      }
      return Response.json({ ok: false, error: { code: "NOT_FOUND" } }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    rpcCalls,
    stop: () => server.stop(true),
  };
}

function assertNoSecretsInOutput(text: string) {
  expect(text).not.toContain(RSALE_SECRET);
  expect(text).not.toContain(KELVOT_SECRET);
}

function assertNoSecretsInFile(path: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${path}${suffix}`;
    if (!existsSync(p)) continue;
    const raw = readFileSync(p).toString("latin1");
    expect(raw).not.toContain(RSALE_SECRET);
    expect(raw).not.toContain(KELVOT_SECRET);
  }
}

beforeAll(() => {
  mkdirSync(TMP, { recursive: true, mode: 0o700 });
  if (BIN) {
    if (!existsSync(BIN)) {
      throw new Error(`KELVOT_SYNC_BIN does not exist: ${BIN}`);
    }
    return;
  }
  const buildRes = sh([join(ROOT, "scripts/v4/build-rul-kelvot-sync.sh"), BUILD_DIR]);
  if (buildRes.code !== 0) {
    throw new Error(`build-rul-kelvot-sync.sh failed:\n${buildRes.err}\n${buildRes.out}`);
  }
  BIN = join(BUILD_DIR, "rsale-kelvot-sync");
  expect(existsSync(BIN)).toBe(true);
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("rsale-kelvot-sync build & CLI hygiene", () => {
  test("build script refuses output directory inside the git repository", () => {
    const res = sh([join(ROOT, "scripts/v4/build-rul-kelvot-sync.sh"), join(ROOT, "rul-core/kelvot-sync/out")]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("refusing to write build output inside the repo");
  });

  test("--version and --help use RSale / RSALE_* naming only", async () => {
    const ver = await runCli(["--version"]);
    expect(ver.code).toBe(0);
    expect(ver.out).toContain("rsale-kelvot-sync 0.1.0");
    expect(ver.out.toLowerCase()).not.toContain("rustsale");

    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("RSALE_API_URL");
    expect(help.out).toContain("RSALE_TOKEN_FILE");
    expect(help.out).toContain("KELVOT_CB_API_KEY");
    expect(help.out.toLowerCase()).not.toContain("rustsale");
  });

  test("rejects non-loopback plaintext http:// URL (never sends secrets in plaintext)", async () => {
    const res = await runCli(
      ["check-partners", "--kelvot-url", "http://app.kelvot.com"],
      { KELVOT_CB_API_KEY: KELVOT_SECRET },
    );
    expect(res.code).toBe(2);
    assertNoSecretsInOutput(res.out + res.err);
    expect(JSON.parse(res.out).error).toBe("INVALID_OR_INSECURE_URL");
  });
});

describe("Gate G0 hard-blocking & sync-leads idempotency", () => {
  test("blocks every forbidden category (0 HTTP calls to KELVOT) and syncs Grade A/B & Web-Drayage-AI", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "g0.sqlite");
    const keyFile = join(TMP, "kelvot.key");
    writeFileSync(keyFile, `  ${KELVOT_SECRET}\n\r\t`, { mode: 0o600 });

    const inputPath = join(TMP, "leads_g0.json");
    writeFileSync(
      inputPath,
      JSON.stringify([
        // 8 blocked leads — MUST produce ZERO HTTP requests to KELVOT
        { id: 101, company: "Spam 1", name: "S1", category: "CB-CONT-ARCHIVE-REJECT", meddicScore: 90 },
        { id: 102, company: "DNC Co", name: "S2", category: "CB-CONT-DO-NOT-CONTACT", meddicScore: 85 },
        { id: 103, company: "Raw Co", name: "S3", category: "CB-CONT-RAW", meddicScore: 70 },
        { id: 104, company: "NoFit US", name: "S4", category: "CB-GLB-US-X-NOFIT", meddicScore: 60 },
        { id: 105, company: "Raw Only", name: "S5", category: "RAW" },
        { id: 106, company: "X Only", name: "S6", category: "X" },
        { id: 107, company: "End X", name: "S7", category: "CB-CONT-HCM-X" },
        { id: 108, company: "Mixed Bad", name: "S8", categories: ["CB-CONT-HCM-A-HOT", "CB-CONT-DO-NOT-CONTACT"] },
        { id: 109, company: "Grade C", name: "S9", category: "CB-CONT-HCM-C-COLD" },
        // 3 allowed leads — Grade A / B / Web-Drayage-AI
        {
          id: 201,
          company: "Saigon Container Freight JSC",
          name: "Nguyen Van A",
          email: "a@scf.vn",
          phone: "+84901234567",
          category: "CB-CONT-HCM-A-HOT",
          tier: "A",
          port: "CatLai",
          meddicScore: 82,
          notes: "45 trucks, interested in AI dispatch",
        },
        {
          id: 202,
          company: "Pacific Drayage LLC",
          name: "John Smith",
          email: "john@pacdray.us",
          category: "CB-GLB-US-LA-B-WARM",
          port: "LA/LB",
          leadScore: 68,
          source: "Outbound-LinkedIn",
        },
        {
          id: 203,
          company: "Haiphong Logistics",
          name: "Tran Thi B",
          category: "Web-Drayage-AI",
          meddicScore: 91,
          about: "Booked via creditbirdtech.com/drayage-ai",
        },
      ]),
    );

    try {
      // Dry-run first: 0 HTTP calls, 0 SQLite records
      const dry = await runCli([
        "sync-leads",
        "--kelvot-url", kv.url,
        "--kelvot-api-key-file", keyFile,
        "--state-db", dbPath,
        "--input-file", inputPath,
        "--dry-run",
        "--json",
      ]);
      expect(dry.code).toBe(0);
      assertNoSecretsInOutput(dry.out + dry.err);
      const dryJson = JSON.parse(dry.out);
      expect(dryJson).toMatchObject({
        ok: true,
        command: "sync-leads",
        dry_run: true,
        created: 3,
        updated: 0,
        unchanged: 0,
        skipped_blocked: 9,
        failed: 0,
      });
      expect(kv.calls.length).toBe(0);

      // Run 1: creates 3 leads in KELVOT, blocks 9
      const r1 = await runCli([
        "sync-leads",
        "--kelvot-url", kv.url,
        "--kelvot-api-key-file", keyFile,
        "--state-db", dbPath,
        "--input-file", inputPath,
        "--json",
      ]);
      expect(r1.code).toBe(0);
      assertNoSecretsInOutput(r1.out + r1.err);
      const j1 = JSON.parse(r1.out);
      expect(j1).toMatchObject({
        ok: true,
        created: 3,
        updated: 0,
        unchanged: 0,
        skipped_blocked: 9,
        failed: 0,
      });
      expect(kv.calls.length).toBe(3);
      for (const c of kv.calls) {
        expect(c.method).toBe("POST");
        expect(c.path).toBe("/api/v1/enterprise/crm/leads");
        expect(c.headers["authorization"]).toBe(`ApiKey ${KELVOT_SECRET}`);
        expect(c.headers["user-agent"]).toBe("CreditBird-Sync/1.0");
        expect(c.headers["x-idempotency-key"]).toMatch(/^rsale-lead-20[123]-[0-9a-f]{16}$/);
      }
      expect(kv.calls[0].body).toMatchObject({
        companyName: "Saigon Container Freight JSC",
        contactName: "Nguyen Van A",
        contactEmail: "a@scf.vn",
        contactPhone: "+84901234567",
        source: "RSale",
        leadScore: 82,
        notes: "[RSALE:#201][CAT:CB-CONT-HCM-A-HOT][TIER:A][PORT:CatLai] 45 trucks, interested in AI dispatch",
      });
      expect(kv.calls[1].body.leadScore).toBe(68);
      expect(kv.calls[1].body.notes).toBe("[RSALE:#202][CAT:CB-GLB-US-LA-B-WARM][TIER:B][PORT:LA/LB]");
      expect(kv.calls[2].body.notes).toBe(
        "[RSALE:#203][CAT:Web-Drayage-AI][TIER:NA][PORT:NA] Booked via creditbirdtech.com/drayage-ai",
      );

      // Run 2 (identical input): 100% idempotent — 0 POST, 0 PUT
      kv.clear();
      const r2 = await runCli([
        "sync-leads",
        "--kelvot-url", kv.url,
        "--kelvot-api-key-file", keyFile,
        "--state-db", dbPath,
        "--input-file", inputPath,
      ]);
      expect(r2.code).toBe(0);
      expect(JSON.parse(r2.out)).toMatchObject({
        ok: true,
        created: 0,
        updated: 0,
        unchanged: 3,
        skipped_blocked: 9,
        failed: 0,
      });
      expect(kv.calls.length).toBe(0);

      // Run 3 (modify lead 201 only): calls PUT /leads/kv-lead-1, 0 POSTs
      kv.clear();
      writeFileSync(
        inputPath,
        JSON.stringify([
          {
            id: 201,
            company: "Saigon Container Freight JSC",
            name: "Nguyen Van A (CEO)",
            email: "ceo@scf.vn",
            phone: "+84901234567",
            category: "CB-CONT-HCM-A-HOT",
            tier: "A",
            port: "CatLai",
            meddicScore: 88,
            notes: "Updated: 60 trucks",
          },
          {
            id: 202,
            company: "Pacific Drayage LLC",
            name: "John Smith",
            email: "john@pacdray.us",
            category: "CB-GLB-US-LA-B-WARM",
            port: "LA/LB",
            leadScore: 68,
            source: "Outbound-LinkedIn",
          },
        ]),
      );
      const r3 = await runCli([
        "sync-leads",
        "--kelvot-url", kv.url,
        "--kelvot-api-key-file", keyFile,
        "--state-db", dbPath,
        "--input-file", inputPath,
      ]);
      expect(r3.code).toBe(0);
      expect(JSON.parse(r3.out)).toMatchObject({
        ok: true,
        created: 0,
        updated: 1,
        unchanged: 1,
        skipped_blocked: 0,
        failed: 0,
      });
      expect(kv.calls.length).toBe(1);
      expect(kv.calls[0].method).toBe("PUT");
      expect(kv.calls[0].path).toBe("/api/v1/enterprise/crm/leads/kv-lead-1");
      expect(kv.calls[0].body.contactName).toBe("Nguyen Van A (CEO)");

      // Verify SQLite state DB structure and 0 secret leakage
      const db = new Database(dbPath, { readonly: true });
      const rows = db.query("SELECT rsale_lead_id, kelvot_lead_id, rsale_category, last_payload_hash FROM lead_sync_map ORDER BY rsale_lead_id").all() as any[];
      db.close();
      expect(rows.length).toBe(3);
      expect(rows[0].rsale_lead_id).toBe("201");
      expect(rows[0].kelvot_lead_id).toBe("kv-lead-1");
      expect(rows[0].last_payload_hash).toMatch(/^[0-9a-f]{32}$/);
      assertNoSecretsInFile(dbPath);
    } finally {
      kv.stop();
    }
  });

  test("sync-leads pulls paginated leads & categories.forLead from RSale local daemon RPC", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const daemon = startMockRsaleDaemon(
      RSALE_SECRET,
      {
        FIRST: {
          items: [
            { id: 10, name: "Blocked Lead", company: "Bad Co", email: "x@bad.co", phone: "0900" },
            { id: 11, name: "Le Minh", company: "VietPort Cargo", email: "minh@vpc.vn", phone: "0911", about: "30 tractors" },
          ],
          nextCursor: "PAGE2",
        },
        PAGE2: {
          items: [
            { id: 12, name: "Sarah Lee", company: "Gulf Drayage FZCO", email: "s@gulf.ae", phone: "+97150" },
          ],
          nextCursor: null,
        },
      },
      {
        10: [{ id: 1, name: "CB-CONT-RAW" }],
        11: [{ id: 2, name: "CB-CONT-HP-A-HOT" }],
        12: [{ id: 3, name: "CB-GLB-AE-DXB-A-HOT" }],
      },
    );
    const dbPath = join(TMP, "daemon_sync.sqlite");
    const tokFile = join(TMP, "rsale.token");
    writeFileSync(tokFile, `${RSALE_SECRET}\n`, { mode: 0o600 });

    try {
      const res = await runCli(
        [
          "sync-leads",
          "--rsale-url", daemon.url,
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
        ],
        {
          RSALE_TOKEN_FILE: tokFile,
          KELVOT_CB_API_KEY: KELVOT_SECRET,
        },
      );
      expect(res.code).toBe(0);
      assertNoSecretsInOutput(res.out + res.err);
      expect(JSON.parse(res.out)).toMatchObject({
        ok: true,
        created: 2,
        updated: 0,
        unchanged: 0,
        skipped_blocked: 1,
        failed: 0,
      });
      // Daemon saw 2 leads.page calls + 3 categories.forLead calls
      expect(daemon.rpcCalls.filter((c) => c.op === "leads.page").length).toBe(2);
      expect(daemon.rpcCalls.filter((c) => c.op === "categories.forLead").length).toBe(3);
      // KELVOT saw only the 2 clean leads
      expect(kv.calls.length).toBe(2);
      expect(kv.calls[0].body.notes).toContain("[RSALE:#11][CAT:CB-CONT-HP-A-HOT]");
      expect(kv.calls[1].body.notes).toContain("[RSALE:#12][CAT:CB-GLB-AE-DXB-A-HOT]");
      assertNoSecretsInFile(dbPath);
    } finally {
      kv.stop();
      daemon.stop();
    }
  });
});

describe("log-activity enum mapping, VoC, and deduplication", () => {
  test("maps whatsapp/zalo/audit_48h/email/call accurately and deduplicates re-runs", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "act.sqlite");

    try {
      const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };

      // 1) whatsapp -> follow_up + [WA] + [RSALE:#201] + verbatim VoC
      const rWa = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201",
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "whatsapp",
          "--summary", "Sent ROI deck",
          "--voc", 'Ops manager said: "We waste 3h/day retyping EIR slips"',
          "--assigned-to", "Dieu Thuyen",
          "--due-date", "2026-12-24",
        ],
        env,
      );
      expect(rWa.code).toBe(0);
      assertNoSecretsInOutput(rWa.out + rWa.err);
      expect(JSON.parse(rWa.out)).toMatchObject({
        ok: true,
        logged: 1,
        skipped_duplicate: 0,
        activity_type: "follow_up",
        activity_id: "kv-act-1",
      });
      expect(kv.calls[0].body).toMatchObject({
        partnerName: "Saigon Container Freight JSC",
        activityType: "follow_up",
        summary: "[WA] [RSALE:#201] Sent ROI deck",
        outcomeNotes: 'Ops manager said: "We waste 3h/day retyping EIR slips"',
        assignedToName: "Dieu Thuyen",
        dueDate: "2026-12-24",
      });
      expect(kv.calls[0].headers["x-idempotency-key"]).toMatch(/^act-[0-9a-f]{24}$/);

      // Re-run exact same whatsapp activity -> deduplicated (0 new HTTP calls!)
      const rWaDup = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201",
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "whatsapp",
          "--summary", "Sent ROI deck",
          "--voc", 'Ops manager said: "We waste 3h/day retyping EIR slips"',
          "--assigned-to", "Dieu Thuyen",
          "--due-date", "2026-12-24",
        ],
        env,
      );
      expect(rWaDup.code).toBe(0);
      expect(JSON.parse(rWaDup.out)).toMatchObject({
        ok: true,
        logged: 0,
        skipped_duplicate: 1,
      });
      expect(kv.calls.length).toBe(1);

      // 2) zalo -> follow_up + [Zalo]
      const rZalo = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201",
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "zalo",
          "--summary", "Confirmed demo slot",
          "--voc", "Client prefers Thursday 10am ICT",
        ],
        env,
      );
      expect(rZalo.code).toBe(0);
      expect(kv.calls[1].body.activityType).toBe("follow_up");
      expect(kv.calls[1].body.summary).toBe("[Zalo] [RSALE:#201] Confirmed demo slot");
      expect(kv.calls[1].body.outcomeNotes).toBe("Client prefers Thursday 10am ICT");

      // 3) audit_48h -> demo + [Audit48h]
      const rAudit = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201",
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "audit_48h",
          "--summary", "48h dispatch log audit complete",
          "--outcome-notes", "Found 18% detention fee reduction opportunity",
        ],
        env,
      );
      expect(rAudit.code).toBe(0);
      expect(kv.calls[2].body.activityType).toBe("demo");
      expect(kv.calls[2].body.summary).toBe("[Audit48h] [RSALE:#201] 48h dispatch log audit complete");

      // 4) Direct enum: email
      const rEmail = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201",
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "email",
          "--summary", "Sent commercial proposal PDF",
        ],
        env,
      );
      expect(rEmail.code).toBe(0);
      expect(kv.calls[3].body.activityType).toBe("email");
      expect(kv.calls[3].body.summary).toBe("[RSALE:#201] Sent commercial proposal PDF");

      // 5) Invalid activityType rejected locally with exit code 2 (0 HTTP calls)
      const beforeInvalid = kv.calls.length;
      const rBad = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--partner-name", "Saigon Container Freight JSC",
          "--type", "tiktok_dm",
          "--summary", "Invalid channel",
        ],
        env,
      );
      expect(rBad.code).toBe(2);
      expect(kv.calls.length).toBe(beforeInvalid);
      assertNoSecretsInFile(dbPath);
    } finally {
      kv.stop();
    }
  });
});

describe("promote-g3 full sequence, currency/tags/lowercase stage, and idempotency", () => {
  test("runs /qualify -> /convert -> PUT /opportunities/{id} -> POST /stage (lowercase) and is idempotent on re-run", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "g3.sqlite");
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };
    const inputPath = join(TMP, "g3_lead.json");
    writeFileSync(
      inputPath,
      JSON.stringify([
        {
          id: 501,
          company: "EuroContainer GmbH",
          name: "Hans Weber",
          email: "hans@eurocont.de",
          category: "CB-GLB-EU-RTM-A-HOT",
          meddicScore: 76,
        },
      ]),
    );

    try {
      // Sync lead first to create mapping in SQLite
      const sync = await runCli(
        ["sync-leads", "--kelvot-url", kv.url, "--state-db", dbPath, "--input-file", inputPath],
        env,
      );
      expect(sync.code).toBe(0);
      kv.clear();

      // Run 1 of promote-g3 (pass mixed-case --stage Proposition to verify lowercase normalization!)
      const p1 = await runCli(
        [
          "promote-g3",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "501",
          "--title", "EuroContainer AI Dispatch Rollout",
          "--expected-revenue", "48000",
          "--currency", "EUR",
          "--meddic-score", "84",
          "--bant-budget",
          "--bant-authority",
          "--bant-need",
          "--bant-timeline",
          "--tags", "drayage-ai, eu-rotterdam, tier-a",
          "--pipeline-name", "CreditBird Global B2B",
          "--stage", "Proposition",
          "--expected-close-date", "2027-02-15",
          "--notes", "Gate G3 approved by Intake Lead",
        ],
        env,
      );
      expect(p1.code).toBe(0);
      assertNoSecretsInOutput(p1.out + p1.err);
      expect(JSON.parse(p1.out)).toMatchObject({
        ok: true,
        command: "promote-g3",
        already_promoted: false,
        rsale_lead_id: "501",
        kelvot_lead_id: "kv-lead-1",
        kelvot_opportunity_id: "kv-opp-1",
        currency_code: "EUR",
        stage: "proposition",
      });

      // Verify exact 4-call sequence
      expect(kv.calls.length).toBe(4);
      // 1. /qualify
      expect(kv.calls[0].method).toBe("POST");
      expect(kv.calls[0].path).toBe("/api/v1/enterprise/crm/leads/kv-lead-1/qualify");
      expect(kv.calls[0].body).toMatchObject({
        status: "qualified",
        leadScore: 84,
        bantBudget: true,
        bantAuthority: true,
        bantNeed: true,
        bantTimeline: true,
        notes: "Gate G3 approved by Intake Lead",
      });
      // 2. /convert
      expect(kv.calls[1].method).toBe("POST");
      expect(kv.calls[1].path).toBe("/api/v1/enterprise/crm/leads/kv-lead-1/convert");
      expect(kv.calls[1].body).toMatchObject({
        opportunityTitle: "EuroContainer AI Dispatch Rollout",
        expectedRevenue: 48000,
        expectedCloseDate: "2027-02-15",
      });
      // 3. PUT /opportunities/{opp_id}
      expect(kv.calls[2].method).toBe("PUT");
      expect(kv.calls[2].path).toBe("/api/v1/enterprise/crm/opportunities/kv-opp-1");
      expect(kv.calls[2].body).toMatchObject({
        currencyCode: "EUR",
        tags: ["drayage-ai", "eu-rotterdam", "tier-a"],
        pipelineName: "CreditBird Global B2B",
      });
      // 4. POST /opportunities/{opp_id}/stage (lowercase!)
      expect(kv.calls[3].method).toBe("POST");
      expect(kv.calls[3].path).toBe("/api/v1/enterprise/crm/opportunities/kv-opp-1/stage");
      expect(kv.calls[3].body).toEqual({ stage: "proposition" });

      // Run 2 of promote-g3: MUST BE IDEMPOTENT (0 calls to /qualify, 0 calls to /convert!)
      kv.clear();
      const p2 = await runCli(
        [
          "promote-g3",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "501",
          "--currency", "USD",
          "--tags", "drayage-ai,updated",
          "--pipeline-name", "CreditBird Global B2B",
          "--stage", "proposition",
        ],
        env,
      );
      expect(p2.code).toBe(0);
      expect(JSON.parse(p2.out)).toMatchObject({
        ok: true,
        already_promoted: true,
        kelvot_opportunity_id: "kv-opp-1",
        currency_code: "USD",
        stage: "proposition",
      });
      expect(kv.calls.some((c) => c.path.endsWith("/qualify"))).toBe(false);
      expect(kv.calls.some((c) => c.path.endsWith("/convert"))).toBe(false);
      expect(kv.calls[0].method).toBe("PUT");
      expect(kv.calls[0].path).toBe("/api/v1/enterprise/crm/opportunities/kv-opp-1");
      expect(kv.calls[0].body.currencyCode).toBe("USD");

      // Subsequent log-activity for rsale-lead-id 501 automatically links opportunityId = kv-opp-1!
      kv.clear();
      const act = await runCli(
        [
          "log-activity",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "501",
          "--partner-name", "EuroContainer GmbH",
          "--type", "call",
          "--summary", "Proposal walkthrough",
        ],
        env,
      );
      expect(act.code).toBe(0);
      expect(kv.calls[0].body.opportunityId).toBe("kv-opp-1");
      assertNoSecretsInFile(dbPath);
    } finally {
      kv.stop();
    }
  });
});

describe("check-partners read-only & chunked HTTP", () => {
  test("GET /api/v1/partners with --search & --limit and chunked transfer-encoding", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };
    try {
      const r1 = await runCli(
        ["check-partners", "--kelvot-url", kv.url, "--search", "Acme Drayage", "--limit", "5"],
        env,
      );
      expect(r1.code).toBe(0);
      assertNoSecretsInOutput(r1.out + r1.err);
      expect(JSON.parse(r1.out)).toMatchObject({
        ok: true,
        command: "check-partners",
        http_status: 200,
        total: 1,
        returned: 1,
        partners: [{ partnerId: "p-1111", code: "CUST-001", name: "Acme Drayage Logistics" }],
      });
      expect(kv.calls[0].method).toBe("GET");
      expect(kv.calls[0].search).toBe("?page=1&page_size=5&search=Acme%20Drayage");

      // Chunked transfer-encoding test
      const r2 = await runCli(
        ["check-partners", "--kelvot-url", kv.url, "--search", "chunked", "--limit", "2"],
        env,
      );
      expect(r2.code).toBe(0);
      expect(JSON.parse(r2.out)).toMatchObject({
        ok: true,
        http_status: 200,
        total: 3,
        returned: 2,
      });

      // Unauthorized error path must NEVER leak API key
      const r401 = await runCli(
        ["check-partners", `--kelvot-url=${kv.url}`],
        { KELVOT_CB_API_KEY: "wrong_key_never_leaked_xyz987" },
      );
      expect(r401.code).toBe(1);
      expect(r401.out + r401.err).not.toContain("wrong_key_never_leaked_xyz987");
      expect(JSON.parse(r401.out)).toMatchObject({ ok: false, http_status: 401 });
    } finally {
      kv.stop();
    }
  });

  test("log-activity --input-file batch, no double [RSALE:#] prefix, and invalid --expected-revenue rejected", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "batch_act.sqlite");
    const batchFile = join(TMP, "activities.json");
    writeFileSync(
      batchFile,
      JSON.stringify([
        {
          rsaleLeadId: "301",
          partnerName: "Batch Logistics Co",
          type: "whatsapp",
          summary: "[WA] [RSALE:#301] Already tagged message",
          voc: "Line 1\nLine 2 \"quoted\"",
        },
        {
          rsaleLeadId: "302",
          partnerName: "Batch Logistics Co",
          type: "meeting",
          summary: "Kickoff review",
        },
      ]),
    );
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };
    try {
      const r1 = await runCli(
        ["log-activity", `--kelvot-url=${kv.url}`, `--state-db=${dbPath}`, `--input-file=${batchFile}`],
        env,
      );
      expect(r1.code).toBe(0);
      expect(JSON.parse(r1.out)).toMatchObject({ ok: true, logged: 2, skipped_duplicate: 0, failed: 0 });
      expect(kv.calls[0].body.summary).toBe("[WA] [RSALE:#301] Already tagged message");
      expect(kv.calls[0].body.outcomeNotes).toBe('Line 1\nLine 2 "quoted"');
      expect(kv.calls[1].body.summary).toBe("[RSALE:#302] Kickoff review");

      // Re-run batch -> 2 skipped_duplicate, 0 new HTTP calls
      const r2 = await runCli(
        ["log-activity", `--kelvot-url=${kv.url}`, `--state-db=${dbPath}`, `--input-file=${batchFile}`],
        env,
      );
      expect(r2.code).toBe(0);
      expect(JSON.parse(r2.out)).toMatchObject({ ok: true, logged: 0, skipped_duplicate: 2 });
      expect(kv.calls.length).toBe(2);

      // Invalid --expected-revenue rejected with exit 2 (JSON injection defense)
      const badRev = await runCli(
        [
          "promote-g3",
          `--kelvot-url=${kv.url}`,
          `--state-db=${dbPath}`,
          "--rsale-lead-id", "301",
          "--expected-revenue", '100,"injected":true',
        ],
        env,
      );
      expect(badRev.code).toBe(2);
      assertNoSecretsInOutput(badRev.out + badRev.err);
      assertNoSecretsInFile(dbPath);
    } finally {
      kv.stop();
    }
  });
});

describe("Security regression tests (B1 CRLF/path traversal, B2 RFC 8259 revenue, N1-N4)", () => {
  function startRawWireCapture() {
    const rawRequests: string[] = [];
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          rawRequests.push(Buffer.from(data).toString("latin1"));
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
          socket.end();
        },
      },
    });
    return {
      url: `http://127.0.0.1:${listener.port}`,
      rawRequests,
      stop: () => listener.stop(true),
    };
  }

  test("B1: blocks CRLF injection in sync-leads JSON id (0 bytes sent to wire)", async () => {
    const wire = startRawWireCapture();
    const dbPath = join(TMP, "sec_lead_crlf.sqlite");
    const inputPath = join(TMP, "sec_lead_crlf.json");
    writeFileSync(
      inputPath,
      JSON.stringify([
        {
          id: "201\r\nX-Injected-Lead: PWNED",
          company: "Evil Co",
          name: "Attacker",
          category: "CB-CONT-HCM-A-HOT",
        },
      ]),
    );
    try {
      const res = await runCli(
        ["sync-leads", "--kelvot-url", wire.url, "--state-db", dbPath, "--input-file", inputPath],
        { KELVOT_CB_API_KEY: KELVOT_SECRET },
      );
      expect(res.code).toBe(1);
      const parsed = JSON.parse(res.out);
      expect(parsed).toMatchObject({ ok: false, created: 0, updated: 0, failed: 1 });
      expect(wire.rawRequests.length).toBe(0);
    } finally {
      wire.stop();
    }
  });

  test("B1: blocks CRLF in log-activity --activity-key, --rsale-lead-id, --opportunity-id and JSON input", async () => {
    const wire = startRawWireCapture();
    const dbPath = join(TMP, "sec_act_crlf.sqlite");
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };
    const badJsonFile = join(TMP, "sec_act_crlf.json");
    writeFileSync(
      badJsonFile,
      JSON.stringify([
        {
          rsaleLeadId: "201",
          partnerName: "Acme Co",
          type: "call",
          summary: "Test",
          activityKey: "act-1\r\nX-Injected-Json: PWNED",
        },
      ]),
    );
    const badOppJsonFile = join(TMP, "sec_act_opp_bad.json");
    writeFileSync(
      badOppJsonFile,
      JSON.stringify({
        rsaleLeadId: "201",
        opportunityId: "../evil",
        partnerName: "Acme Co",
        type: "call",
        summary: "Test",
      }),
    );

    try {
      const cliKey = await runCli(
        [
          "log-activity",
          "--kelvot-url", wire.url,
          "--state-db", dbPath,
          "--partner-name", "Acme Co",
          "--type", "call",
          "--summary", "Test",
          "--activity-key", "act-1\r\nX-Injected-Cli: PWNED",
        ],
        env,
      );
      expect(cliKey.code).toBe(2);

      const cliRid = await runCli(
        [
          "log-activity",
          "--kelvot-url", wire.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "201\r\nX-Bad: 1",
          "--partner-name", "Acme Co",
          "--type", "call",
          "--summary", "Test",
        ],
        env,
      );
      expect(cliRid.code).toBe(2);

      const jsonKey = await runCli(
        ["log-activity", "--kelvot-url", wire.url, "--state-db", dbPath, "--input-file", badJsonFile],
        env,
      );
      expect(jsonKey.code).toBe(2);

      const jsonOpp = await runCli(
        ["log-activity", "--kelvot-url", wire.url, "--state-db", dbPath, "--input-file", badOppJsonFile],
        env,
      );
      expect(jsonOpp.code).toBe(2);

      expect(wire.rawRequests.length).toBe(0);
    } finally {
      wire.stop();
    }
  });

  test("B1: blocks path traversal & CRLF in promote-g3 (--kelvot-lead-id, --rsale-lead-id, --stage, and poisoned SQLite)", async () => {
    const wire = startRawWireCapture();
    const dbPath = join(TMP, "sec_g3_crlf.sqlite");
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };

    try {
      // 1) Malicious --kelvot-lead-id with path traversal + CRLF request-line injection
      const r1 = await runCli(
        [
          "promote-g3",
          "--kelvot-url", wire.url,
          "--state-db", dbPath,
          "--kelvot-lead-id", "../evil HTTP/1.1\r\nX-Path-Inject: PWNED\r\nX-Drop:",
        ],
        env,
      );
      expect(r1.code).toBe(2);

      // 2) Path traversal variants on --kelvot-lead-id
      for (const badId of ["..", ".", "a/../b", "kv/lead", "kv\\lead", "kv..lead"]) {
        const rx = await runCli(
          ["promote-g3", "--kelvot-url", wire.url, "--state-db", dbPath, "--kelvot-lead-id", badId],
          env,
        );
        expect(rx.code).toBe(2);
      }

      // 3) Malicious --rsale-lead-id with CRLF
      const r2 = await runCli(
        [
          "promote-g3",
          "--kelvot-url", wire.url,
          "--state-db", dbPath,
          "--rsale-lead-id", "501\r\nX-Injected-Rid: PWNED",
          "--kelvot-lead-id", "kv-lead-1",
        ],
        env,
      );
      expect(r2.code).toBe(2);

      // 4) Malicious --stage with CRLF or path chars
      for (const badStage of ["proposition\r\nX-Stage-Inject: PWNED", "won/evil", "won 1"]) {
        const r3 = await runCli(
          [
            "promote-g3",
            "--kelvot-url", wire.url,
            "--state-db", dbPath,
            "--kelvot-lead-id", "kv-lead-1",
            "--stage", badStage,
          ],
          env,
        );
        expect(r3.code).toBe(2);
      }

      // 5) Poisoned SQLite lead_sync_map entry containing traversal/CRLF must also be rejected before wire
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS lead_sync_map (
          rsale_lead_id TEXT PRIMARY KEY,
          kelvot_lead_id TEXT NOT NULL,
          kelvot_opportunity_id TEXT,
          last_payload_hash TEXT,
          rsale_category TEXT,
          synced_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT OR REPLACE INTO lead_sync_map (rsale_lead_id, kelvot_lead_id, kelvot_opportunity_id, last_payload_hash, rsale_category)
        VALUES ('999', '../pwned\r\nX-Db: 1', NULL, '00000000000000000000000000000000', 'CB-CONT-HCM-A-HOT');
      `);
      db.close();

      const rDbG3 = await runCli(
        ["promote-g3", "--kelvot-url", wire.url, "--state-db", dbPath, "--rsale-lead-id", "999"],
        env,
      );
      expect(rDbG3.code).toBe(2);

      const syncPoisonIn = join(TMP, "sec_db_poison.json");
      writeFileSync(
        syncPoisonIn,
        JSON.stringify([{ id: "999", company: "New Co", name: "User", category: "CB-CONT-HCM-A-HOT" }]),
      );
      const rDbSync = await runCli(
        ["sync-leads", "--kelvot-url", wire.url, "--state-db", dbPath, "--input-file", syncPoisonIn],
        env,
      );
      expect(rDbSync.code).toBe(1);
      expect(JSON.parse(rDbSync.out)).toMatchObject({ ok: false, updated: 0, failed: 1 });

      expect(wire.rawRequests.length).toBe(0);
    } finally {
      wire.stop();
    }
  });

  test("B1: rejects control chars (CR/LF) inside API key / token files and env vars (rc=2, 0 requests)", async () => {
    const wire = startRawWireCapture();
    const badKeyFile = join(TMP, "bad_kelvot.key");
    const badTokFile = join(TMP, "bad_rsale.tok");
    writeFileSync(badKeyFile, "kv_a\r\nX-Injected: 1\n", { mode: 0o600 });
    writeFileSync(badTokFile, "tok_a\nX-Injected-Tok: 1\n", { mode: 0o600 });

    try {
      // Env var with embedded CRLF
      const rEnv = await runCli(
        ["check-partners", "--kelvot-url", wire.url],
        { KELVOT_CB_API_KEY: "kv_a\r\nX-Injected: 1" },
      );
      expect(rEnv.code).toBe(2);
      expect(rEnv.out + rEnv.err).not.toContain("kv_a");

      // Key file with embedded CRLF
      const rFile = await runCli([
        "check-partners",
        "--kelvot-url", wire.url,
        "--kelvot-api-key-file", badKeyFile,
      ]);
      expect(rFile.code).toBe(2);
      expect(rFile.out + rFile.err).not.toContain("kv_a");

      // RSale token file via env RSALE_TOKEN_FILE with embedded LF
      const rTokEnvFile = await runCli(
        ["check-partners", "--kelvot-url", wire.url],
        { KELVOT_CB_API_KEY: KELVOT_SECRET, RSALE_TOKEN_FILE: badTokFile },
      );
      expect(rTokEnvFile.code).toBe(2);
      expect(rTokEnvFile.out + rTokEnvFile.err).not.toContain("tok_a");

      // RSale token CLI file with embedded LF
      const rTokCliFile = await runCli(
        ["check-partners", "--kelvot-url", wire.url, "--rsale-token-file", badTokFile],
        { KELVOT_CB_API_KEY: KELVOT_SECRET },
      );
      expect(rTokCliFile.code).toBe(2);
      expect(rTokCliFile.out + rTokCliFile.err).not.toContain("tok_a");

      expect(wire.rawRequests.length).toBe(0);
    } finally {
      wire.stop();
    }
  });

  test("B2: --expected-revenue enforces strict RFC 8259 non-negative JSON number", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "sec_rev.sqlite");
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };

    try {
      // Negative vectors: MUST all be rejected with exit code 2 and 0 HTTP requests
      for (const bad of [".5", "5.", "0.", "007", "01.5", "-1", "1e5", "1E5", "1.2.3", " 5", "5 "]) {
        const res = await runCli(
          [
            "promote-g3",
            "--kelvot-url", kv.url,
            "--state-db", dbPath,
            "--kelvot-lead-id", "kv-lead-rev",
            "--expected-revenue", bad,
          ],
          env,
        );
        expect(res.code).toBe(2);
      }
      expect(kv.calls.length).toBe(0);

      // Positive vectors: 0, 0.5, 3500, 3500.25 MUST pass and emit valid RFC 8259 JSON
      for (const good of ["0", "0.5", "3500", "3500.25"]) {
        kv.clear();
        const res = await runCli(
          [
            "promote-g3",
            "--kelvot-url", kv.url,
            "--state-db", dbPath,
            "--kelvot-lead-id", "kv-lead-rev",
            "--expected-revenue", good,
          ],
          env,
        );
        expect(res.code).toBe(0);
        const convCall = kv.calls.find((c) => c.path.endsWith("/convert"));
        expect(convCall).toBeDefined();
        expect(typeof convCall!.body).toBe("object");
        expect(convCall!.body.expectedRevenue).toBe(Number(good));
      }
    } finally {
      kv.stop();
    }
  });

  test("N1, N2, N3, N4: idempotency fallback, slot clamps, Gate G0 underscore blocks, and check-partners --limit 15", async () => {
    const kv = startMockKelvot(KELVOT_SECRET);
    const dbPath = join(TMP, "sec_n14.sqlite");
    const env = { KELVOT_CB_API_KEY: KELVOT_SECRET };

    try {
      // N1: promote-g3 with ONLY --kelvot-lead-id uses kelvot_lead_id in x-idempotency-key
      const g3 = await runCli(
        [
          "promote-g3",
          "--kelvot-url", kv.url,
          "--state-db", dbPath,
          "--kelvot-lead-id", "kv-only-77",
          "--stage", "Negotiation",
        ],
        env,
      );
      expect(g3.code).toBe(0);
      expect(kv.calls[0].headers["x-idempotency-key"]).toBe("rsale-qualify-kv-only-77");
      expect(kv.calls[1].headers["x-idempotency-key"]).toBe("rsale-convert-kv-only-77");
      expect(kv.calls[2].headers["x-idempotency-key"]).toBe("rsale-stage-kv-only-77-negotiation");

      // N2: oversized env secret (>2048B) & oversized --kelvot-api-key-file= path (>4096B) cleanly exit 2 without crash
      const bigKeyRes = await runCli(
        ["check-partners", "--kelvot-url", kv.url],
        { KELVOT_CB_API_KEY: "k".repeat(3000) },
      );
      expect(bigKeyRes.code).toBe(2);

      const bigFileArgRes = await runCli([
        "check-partners",
        "--kelvot-url", kv.url,
        `--kelvot-api-key-file=/tmp/${"a".repeat(4500)}`,
      ]);
      expect(bigFileArgRes.code).toBe(2);

      // N3: Gate G0 blocks ARCHIVE_REJECT and DO_NOT_CONTACT (underscore variants) with 0 HTTP calls
      kv.clear();
      const uInput = join(TMP, "g0_underscore.json");
      writeFileSync(
        uInput,
        JSON.stringify([
          { id: 701, company: "Arc U", name: "U1", category: "CB-CONT-ARCHIVE_REJECT" },
          { id: 702, company: "Dnc U", name: "U2", category: "CB-CONT-DO_NOT_CONTACT" },
          { id: 703, company: "Arc Raw", name: "U3", category: "ARCHIVE_REJECT" },
          { id: 704, company: "Dnc Raw", name: "U4", category: "DO_NOT_CONTACT" },
          { id: 705, company: "Mixed U", name: "U5", categories: ["CB-CONT-HCM-A-HOT", "DO_NOT_CONTACT"] },
        ]),
      );
      const uRes = await runCli(
        ["sync-leads", "--kelvot-url", kv.url, "--state-db", dbPath, "--input-file", uInput],
        env,
      );
      expect(uRes.code).toBe(0);
      expect(JSON.parse(uRes.out)).toMatchObject({
        ok: true,
        created: 0,
        skipped_blocked: 5,
        failed: 0,
      });
      expect(kv.calls.length).toBe(0);

      // N4: check-partners respects --limit 15 (does not truncate to 10)
      const p15 = await runCli(
        ["check-partners", "--kelvot-url", kv.url, "--search", "many", "--limit", "15"],
        env,
      );
      expect(p15.code).toBe(0);
      const p15Json = JSON.parse(p15.out);
      expect(p15Json.total).toBe(18);
      expect(p15Json.returned).toBe(15);
      expect(p15Json.partners.length).toBe(15);
      expect(p15Json.partners[14].partnerId).toBe("p-1015");
    } finally {
      kv.stop();
    }
  });
});
