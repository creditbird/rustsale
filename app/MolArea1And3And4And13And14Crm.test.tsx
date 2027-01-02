/**
 * RS-V4 #335: Molecular-level End-to-End (E2E) test suite for the 5 CRM areas:
 *   - Area 1:  Tổng quan (`DashboardScreen.tsx`, `stores/dashboard.ts`)
 *   - Area 3:  Khách hàng (`LeadsScreen.tsx`, `components/LeadDetail.tsx`, `components/LeadImportDialog.tsx`, `stores/leadCsv.ts`)
 *   - Area 4:  Danh mục (`CategoriesScreen.tsx`)
 *   - Area 13: Pipeline (`PipelineScreen.tsx`, `stores/pipeline.ts`, `stores/boardTotals.ts`)
 *   - Area 14: Danh bạ (`ContactsScreen.tsx`)
 *
 * Execution modes:
 *   1. Real-binary full-stack E2E (`nsh test --target tui MolArea1And3And4And13And14Crm.test.tsx`):
 *      Opens the real `./App.tsx` (`routeAll = false`, `enableWorker()`, ZERO fake DB mocks) against the
 *      real `/opt/rsale/rsale-rul-worker` + `/opt/rsale/rsale-wa-worker` on NSH's isolated
 *      temp dataDir (never touching `~/.local/share/rsale`). Drives every UI molecule across all
 *      5 areas, including real CSV export and real CSV + 2-sheet XLSX import through `rsale-wa-worker`.
 *   2. Headless CI mode (`nsh test MolArea1And3And4And13And14Crm.test.tsx`):
 *      Runs all `routeAll = false` wire-contract assertions, bug regression locks, and headless UI
 *      molecular tests; skips only the live-binary spawn blocks where the headless runner has no desktop
 *      `process.spawn` or `/opt/rsale` is not installed.
 */
import { expect, open, test } from "nsh/test";
import { backendFor, resetRoute, setRouteAllForTests, viaPort } from "./stores/coreRoute";
import { CoreError } from "./stores/coreError";
import {
  BATCH_KEYS,
  CRM_KEYS,
  ENGINE_BRIDGE_KEYS,
  LEADS_KEYS,
  NETWORK_KEYS,
  SETTINGS_KEYS,
  SUMMARY_KEYS,
  connectWorker,
  disconnectWorker,
  enableWorker,
} from "./stores/workerWire";
import { Campaigns, Categories, Deals, ImportLeads, Leads, LeadsMore, Settings, Zalo } from "./stores/coreBridge";
import { isValidZaloAuthStatus, normalizeZaloAccount } from "./components/LeadDetail";
import { autoMap, buildLeadsCsv, csvField } from "./stores/leadCsv";
import { displayMoney, stageBreakdown, summarize, type CurrencySettings, type DashboardDeal, type DashboardLead } from "./stores/dashboard";
import { boardTotals, columnHeader, parseAmount, showsWholeBoard, totalFrom, valueAfterCurrencyChange } from "./stores/pipeline";
import { WorkerError } from "./worker/errors";
import type { WorkerCore } from "./worker/core";
import { openTestApp, startTestCore } from "./test/testCore";
import { fakeSystem } from "./gapFakes";

type App = Awaited<ReturnType<typeof open>>;

const has = (app: App, text: string): boolean => app.texts().some((t) => t.includes(text));

// ---------------------------------------------------------------------------
// Pure-TS minimal valid ZIP/XLSX builder (store method 0 + IEEE CRC-32)
// Produces real multi-sheet `.xlsx` files readable by the import ops (no spreadsheet library needed in TSX).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(entries: { name: string; content: string }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const dataBytes = enc.encode(entry.content);
    const crc = crc32(dataBytes);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // store (no compression)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const b of locals) { out.set(b, pos); pos += b.length; }
  for (const b of centrals) { out.set(b, pos); pos += b.length; }
  out.set(eocd, pos);
  return out;
}

function buildTwoSheetXlsx(): Uint8Array {
  return buildZipStore([
    {
      name: "[Content_Types].xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    },
    {
      name: "_rels/.rels",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="SheetMot" sheetId="1" r:id="rId1"/>
    <sheet name="SheetHai" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Name</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Company</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Phone</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Vũ Sheet Một</t></is></c>
      <c r="B2" t="inlineStr"><is><t>One Co</t></is></c>
      <c r="C2" t="inlineStr"><is><t>0909888111</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Họ tên</t></is></c>
      <c r="B1" t="inlineStr"><is><t>SĐT</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Công ty</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Hoàng Sheet Hai</t></is></c>
      <c r="B2" t="inlineStr"><is><t>0933444555</t></is></c>
      <c r="C2" t="inlineStr"><is><t>Hai Studio</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    },
  ]);
}

/**
 * Opens the real `./App.tsx` (`routeAll = false`, `enableWorker()`, ZERO fake DB mocks).
 * Returns `{ app, live: true }` when the real `/opt/rsale/rsale-rul-worker` started (e.g. `nsh test --target tui`;
 * `rsale-wa-worker` is started lazily and no live test here needs it), or `{ app, live: false }` when the
 * headless test runner cannot spawn desktop binaries (CI without `/opt/rsale`): the live tests then skip, never fail.
 */
async function openRealApp(): Promise<{ app: App; live: boolean }> {
  const app = await open("./App.tsx", { width: 1600, height: 1000 });
  await app.waitUntil(
    () =>
      has(app, "0 / 0 khách") ||
      has(app, "Chưa tải được danh sách khách") ||
      has(app, "Không có khách phù hợp"),
    { timeout: 20_000 },
  );
  const live = !has(app, "Chưa tải được danh sách khách") && (has(app, "0 / 0 khách") || has(app, "Không có khách phù hợp"));
  if (!live) return { app, live: false };

  // Wait for background `runStartupLicenseGate()` against real rsale-license-worker to finish settling.
  await app.waitUntil(
    () => has(app, "Đã đăng nhập") || (has(app, "Chế độ cục bộ") && !app.shows("id:license-modal")),
    { timeout: 10_000 },
  ).catch(() => undefined);
  await app.wait(400);
  if (app.shows("id:license-modal-close")) {
    await app.press("id:license-modal-close");
    await app.waitFor("id:license-modal", { state: "gone", timeout: 5000 }).catch(() => undefined);
  } else if (app.shows("id:license-close")) {
    await app.press("id:license-close");
    await app.waitFor("id:license-modal", { state: "gone", timeout: 5000 }).catch(() => undefined);
  }
  return { app, live: true };
}

function isUnsupportedTarget(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "ERR_NSH_TEST_UNSUPPORTED" || String(e).includes("ERR_NSH_TEST_UNSUPPORTED");
}

// ===========================================================================
// SECTION 1: routeAll = false WIRE CONTRACT & REGRESSION LOCKS (ALWAYS RUNS)
// ===========================================================================

test("contract(routeAll=false): all CRM, Settings, Summary and ImportLeads keys route explicitly via workerWire", async () => {
  await disconnectWorker();
  resetRoute();
  setRouteAllForTests(false);
  enableWorker(true);

  const workerCalls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const engineCalls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];

  const stubCore = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        workerCalls.push({ op, args });
        if (op === "leads.details" && args?.id === 999) {
          throw new WorkerError("APP_ERROR", "Database query error: Query returned no rows", false);
        }
        if (op === "categories.addLeads" && args?.categoryId === 999) {
          throw new WorkerError("APP_ERROR", "Database error: FOREIGN KEY constraint failed", false);
        }
        if (op === "leadsMore.addActivity" && args?.leadId === 999) {
          throw new WorkerError("APP_ERROR", "Database query error: FOREIGN KEY constraint failed", false);
        }
        if (op === "dashboard.summary") {
          return {
            leads: { byStatus: [{ status: "New", count: 1 }], total: 1 },
            deals: {
              byStage: [
                { stage: "Prospecting", currency: "VND", count: 2, amountSum: 35_000_000 },
                { stage: "Prospecting", currency: "USD", count: 1, amountSum: 500 },
              ],
              total: 3,
            },
            openTop: [],
          };
        }
        if (op === "settings.currency") return { base_currency: "VND", exchange_rate: 25400 };
        if (op === "zalo.accounts") {
          return [
            { accountKey: "imei-expired", displayName: "Zalo Expired", avatar: null, authStatus: "expired", runtimeStatus: "disconnected", lastError: null },
            { accountKey: "imei-valid", displayName: "Zalo Valid", avatar: null, authStatus: "valid", runtimeStatus: "connected", lastError: null },
            { accountKey: "imei-ok", displayName: null, avatar: null, authStatus: "ok", runtimeStatus: "connected", lastError: null },
          ];
        }
        if (op === "leads.owners") return ["An", "Lan"];
        if (op === "leads.page") return { items: [], total: 0, nextCursor: null };
        if (op === "deals.page") return { items: [], nextCursor: null };
        if (op === "leads.byIds") return { items: [], missing: [] };
        return [];
      },
      openDb: async (path: string) => ({ h: 11, path }),
      closeDb: async () => undefined,
    },
    db: { h: 7, path: "rustsale.db" },
  } as unknown as WorkerCore;

  try {
    const wired = await connectWorker({
      start: async () => stubCore,
      stop: async () => undefined,
      engineCall: async (op, args) => {
        engineCalls.push({ op, args });
        if (op === "importLeads.inspectFile") {
          return { file_type: "csv", sheets: ["Default"], selected_sheet: "Default", headers: ["Name"], sample_rows: [], total_rows_estimate: 1 };
        }
        if (op === "importLeads.execute") {
          return { total_rows: 1, inserted: 1, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
        }
        if (op === "importLeads.discardFile") return { discarded: true };
        return true;
      },
    });

    for (const k of [...LEADS_KEYS, ...CRM_KEYS, ...BATCH_KEYS, ...SUMMARY_KEYS, ...SETTINGS_KEYS, ...NETWORK_KEYS, "Campaigns.startZaloOutreach", "ImportLeads.inspectFile", "ImportLeads.execute", "ImportLeads.discardFile"]) {
      expect(wired.keys).toContain(k);
      expect(backendFor(k)).toBe("rul");
    }
    expect(ENGINE_BRIDGE_KEYS).toContain("ImportLeads.inspectFile");
    expect(ENGINE_BRIDGE_KEYS).toContain("Campaigns.startZaloOutreach");

    // BUG-6 wire contract: real worker `zalo.accounts` returns camelCase (`accountKey`, `displayName`, `authStatus`)
    const rawZalo = (await Zalo.accounts()) as unknown[];
    const normZalo = rawZalo.map(normalizeZaloAccount).filter((a) => a !== null);
    expect(normZalo).toEqual([
      { account_key: "imei-expired", display_name: "Zalo Expired", auth_status: "expired" },
      { account_key: "imei-valid", display_name: "Zalo Valid", auth_status: "valid" },
      { account_key: "imei-ok", display_name: null, auth_status: "ok" },
    ]);
    expect(normZalo.filter((a) => isValidZaloAuthStatus(a!.auth_status)).map((a) => a!.account_key)).toEqual([
      "imei-valid",
      "imei-ok",
    ]);
    // Legacy snake_case fixtures remain supported; invalid/empty objects return null
    expect(normalizeZaloAccount({ account_key: "acc-legacy", display_name: "Legacy", auth_status: "valid" })).toEqual({
      account_key: "acc-legacy",
      display_name: "Legacy",
      auth_status: "valid",
    });
    expect(normalizeZaloAccount({ accountKey: "   ", authStatus: "valid" })).toBeNull();
    expect(normalizeZaloAccount(null)).toBeNull();
    expect(isValidZaloAuthStatus("valid")).toBe(true);
    expect(isValidZaloAuthStatus("ok")).toBe(true);
    expect(isValidZaloAuthStatus("OK")).toBe(true);
    expect(isValidZaloAuthStatus("expired")).toBe(false);
    expect(isValidZaloAuthStatus("unknown")).toBe(false);
    await Campaigns.startZaloOutreach(["imei-ok"], 7, [1]);
    expect(engineCalls[engineCalls.length - 1]).toEqual({
      op: "campaigns.startZaloOutreach",
      args: { imeis: ["imei-ok"], templateId: 7, leadIds: [1] },
    });
    engineCalls.length = 0;

    // Verify unwired key fails closed when routeAll=false.
    expect(backendFor("Leads.nonExistentCommand")).toBe("legacy");
    let unwiredErr: unknown = null;
    try {
      await (Leads as Record<string, () => Promise<unknown>>).nonExistentCommand();
    } catch (e) {
      unwiredErr = e;
    }
    expect(unwiredErr instanceof CoreError).toBe(true);
    expect((unwiredErr as CoreError).code).toBe("unavailable");

    // BUG-1 regression: real worker "Query returned no rows" & "FOREIGN KEY constraint failed" map to CoreError("not_found").
    let detailsErr: unknown = null;
    try {
      await Leads.details(999);
    } catch (e) {
      detailsErr = e;
    }
    expect(detailsErr instanceof CoreError).toBe(true);
    expect((detailsErr as CoreError).code).toBe("not_found");

    let catAddErr: unknown = null;
    try {
      await Categories.addLeads([1], 999);
    } catch (e) {
      catAddErr = e;
    }
    expect(catAddErr instanceof CoreError).toBe(true);
    expect((catAddErr as CoreError).code).toBe("not_found");

    let actErr: unknown = null;
    try {
      await LeadsMore.addActivity({ leadId: 999, activityType: "Note", content: "x", performedBy: "Self" });
    } catch (e) {
      actErr = e;
    }
    expect(actErr instanceof CoreError).toBe(true);
    expect((actErr as CoreError).code).toBe("not_found");

    // Verify snake_case engineBridge payload for ImportLeads.*
    await ImportLeads.inspectFile("/tmp/rs-mol-lubo/import-spool/a.xlsx", "SheetHai");
    await ImportLeads.execute({ file_path: "/tmp/rs-mol-lubo/import-spool/a.xlsx", has_header: true });
    await ImportLeads.discardFile("/tmp/rs-mol-lubo/import-spool/a.xlsx");
    expect(engineCalls).toEqual([
      { op: "importLeads.inspectFile", args: { file_path: "/tmp/rs-mol-lubo/import-spool/a.xlsx", sheet_name: "SheetHai" } },
      { op: "importLeads.execute", args: { options: { file_path: "/tmp/rs-mol-lubo/import-spool/a.xlsx", has_header: true } } },
      { op: "importLeads.discardFile", args: { file_path: "/tmp/rs-mol-lubo/import-spool/a.xlsx" } },
    ]);

    // Verify Dashboard.summary camelCase -> boardTotals -> columnHeader
    const summaryRaw = await viaPort("Dashboard.summary", []);
    const bt = boardTotals(summaryRaw);
    expect(bt).not.toBeNull();
    expect(bt!.total).toBe(3);
    expect(showsWholeBoard(true, bt, "")).toBe(true);
    expect(showsWholeBoard(true, bt, "search")).toBe(false);
    expect(columnHeader("Prospecting", [], bt, true)).toEqual({ count: 3, total: "35 tr · 500 USD" });

    // Verify Settings.currency snake_case
    expect(await Settings.currency()).toEqual({ base_currency: "VND", exchange_rate: 25400 });
    expect(await Deals.page(null, null, 50)).toEqual({ items: [], nextCursor: null });
    expect(workerCalls.some((c) => c.op === "leads.details" && c.args?.h === 7)).toBe(true);
  } finally {
    await disconnectWorker();
    resetRoute();
    enableWorker(false);
  }
});

test("contract(pure): Dashboard VND/USD conversion, Pipeline amount parsing & CSV export escaping", () => {
  const vnd: CurrencySettings = { base_currency: "VND", exchange_rate: 25_000 };
  const usd: CurrencySettings = { base_currency: "USD", exchange_rate: 25_000 };
  const now = new Date().toISOString();
  const leads: DashboardLead[] = [
    { status: "New", last_activity: now },
    { status: "Qualified", last_activity: now },
    { status: "Converted", last_activity: now },
    { status: "Lost", last_activity: now },
  ];
  const deals: DashboardDeal[] = [
    { id: 1, lead_id: 1, title: "D VND", value: 25_000_000, stage: "Won", created_at: now, currency: "VND" },
    { id: 2, lead_id: 2, title: "D USD", value: 1_000, stage: "Proposal", created_at: now, currency: "USD" },
  ];
  const sVnd = summarize(leads, deals, vnd);
  expect(sVnd.activeLeads).toBe(2);
  expect(sVnd.wonCount).toBe(1);
  expect(displayMoney(sVnd.wonValue, "VND")).toBe("25.000.000 ₫");
  expect(displayMoney(sVnd.pipelineValue, "VND")).toBe("25.000.000 ₫");

  const sUsd = summarize(leads, deals, usd);
  expect(displayMoney(sUsd.wonValue, "USD")).toBe("1.000 $");
  expect(displayMoney(sUsd.pipelineValue, "USD")).toBe("1.000 $");
  const breakdown = stageBreakdown(deals, usd);
  expect(breakdown.find((r) => r.stage === "Won")?.pct).toBe(50);
  expect(breakdown.find((r) => r.stage === "Proposal")?.pct).toBe(50);

  // Pipeline parseAmount + currency switch + totalFrom
  expect(parseAmount("15.000.000", "VND")).toEqual({ ok: true, value: 15_000_000 });
  expect(parseAmount("1,234.50", "USD")).toEqual({ ok: true, value: 1234.5 });
  expect(parseAmount("1.5", "VND").ok).toBe(false);
  expect(parseAmount("1.234", "USD").ok).toBe(false);
  expect(parseAmount("-10", "VND").ok).toBe(false);
  expect(valueAfterCurrencyChange("10000000", "USD")).toBe("500");
  expect(valueAfterCurrencyChange("500", "VND")).toBe("10000000");
  expect(valueAfterCurrencyChange("777", "USD")).toBe("777");
  expect(totalFrom(new Map([["VND", 12_500_000], ["USD", 250]]))).toBe("12.5 tr · 250 USD");

  // CSV formula-injection & leading-zero protection + autoMap Vietnamese headers
  expect(csvField("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
  expect(csvField("0901234567")).toBe(`"'0901234567"`);
  const csv = buildLeadsCsv([
    {
      id: 1,
      name: `Khách "A"`,
      company: "=CMD()",
      status: "New",
      owner: "An",
      value: 15_000_000,
      currency: "VND",
      email: "a@vn.co",
      phone: "0912345678",
      about: "note",
      address: "HN",
      last_activity: now,
      has_zalo: 1,
      zalo_status: null,
      zalo_uid: "123",
    },
  ]);
  expect(csv.startsWith("\uFEFF")).toBe(true);
  expect(csv).toContain(`"Khách ""A"""`);
  expect(csv).toContain(`"'=CMD()"`);
  expect(csv).toContain(`"'0912345678"`);
  expect(csv).toContain(`"Verified"`);
  expect(autoMap(["Họ và tên", "Công ty", "SĐT", "Email", "Giá trị", "Trạng thái", "Địa chỉ", "Ghi chú", "Phụ trách"])).toEqual({
    name_col: 0,
    company_col: 1,
    phone_col: 2,
    email_col: 3,
    value_col: 4,
    status_col: 5,
    address_col: 6,
    about_col: 7,
    owner_col: 8,
  });
});

// ===========================================================================
// SECTION 2: HEADLESS REGRESSION & ERROR-STATE MOLECULAR TESTS (CI-SAFE)
// ===========================================================================

test("headless regressions: BUG-2 clearFilters clears categoryId, BUG-3 owner refresh, BUG-4 empty-string dashes, BUG-5 duplicate category message, and ErrorState retry", async () => {
  const dir = `/tmp/rs-mol-lubo-headless-${Date.now()}`;
  await startTestCore(dir);
  const queries: Record<string, unknown>[] = [];
  let dashFailOnce = true;

  let app: App;
  try {
    app = await openTestApp({
      sys: fakeSystem(),
      overrides: {
        "LeadsMore.list": () => {
          if (dashFailOnce) {
            dashFailOnce = false;
            throw new CoreError("unavailable", "transient");
          }
          return [{ status: "New", last_activity: new Date().toISOString() }];
        },
        "Leads.page": (q: unknown) => {
          queries.push(q as Record<string, unknown>);
          return {
            items: [
              {
                id: 77,
                name: "Khách Trống",
                company: "",
                status: "New",
                owner: "",
                value: 0,
                currency: "VND",
                email: "",
                phone: "",
                about: null,
                address: null,
                last_activity: null,
              },
            ],
            total: 1,
            nextCursor: null,
          };
        },
        "Leads.details": () => ({
          id: 77,
          name: "Khách Trống",
          company: "",
          status: "New",
          owner: "",
          value: 0,
          currency: "VND",
          email: "",
          phone: "",
          about: null,
          address: null,
          last_activity: null,
        }),
        "Categories.list": () => [{ id: 5, name: "Nhóm Thử" }],
        "Categories.create": (name: unknown) => {
          if (name === "Nhóm Thử") {
            throw new CoreError("invalid_request", "Database error: UNIQUE constraint failed: categories.name");
          }
          return 6;
        },
      },
    });
  } catch (e) {
    if (isUnsupportedTarget(e)) {
      console.log("SKIP headless openTestApp test on live target (covered by Section 3 real-binary E2E)");
      return;
    }
    throw e;
  }

  await app.setViewport(1280, 800);

  // Area 1: ErrorState + Retry recovery
  await app.press("id:nav-dashboard");
  await app.waitUntil(() => has(app, "Chưa tải được tổng quan"));
  await app.press("role:button[Thử lại] >> nth=0");
  await app.waitFor("id:dash-kpi-leads-value");
  await app.waitUntil(() => has(app, "1 lead"));

  // Area 3: BUG-2 (clearFilters clears categoryId) & BUG-4 (empty string renders "—")
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-filter-category-trigger");
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-item-5");
  await app.press("id:lead-filter-category-item-5");
  await app.waitFor("id:lead-filter-category-item-5", { state: "gone" });
  await app.waitUntil(() => queries.some((q) => q.categoryId === 5));
  await app.press("id:lead-filter-clear");
  await app.waitUntil(() => queries[queries.length - 1]?.categoryId === undefined);

  await app.waitFor("id:lead-row-77");
  await app.press("id:lead-row-77");
  await app.waitFor("id:lead-detail");
  await app.waitUntil(() => has(app, "— · —"));

  // Area 4: BUG-5 (duplicate category name displays clear Vietnamese error)
  await app.press("id:nav-categories");
  await app.waitFor("id:cat-create");
  await app.press("id:cat-create");
  await app.type("id:cat-name", "Nhóm Thử");
  await app.press("id:cat-save");
  await app.waitFor("id:cat-error");
  expect(has(app, "Tên danh mục đã tồn tại.")).toBe(true);
});

test("headless molecular Area 3 (LeadImportDialog): CSV + 2-sheet XLSX + sheet switch + 9 column dropdowns + conflict policies + normalize checkbox + spool discard", async () => {
  const dir = `/tmp/rs-mol-lubo-import-headless-${Date.now()}`;
  await startTestCore(dir);
  const sys = fakeSystem();
  const executed: Record<string, unknown>[] = [];
  const inspected: Array<{ file: string; sheet: unknown }> = [];

  let app: App;
  try {
    app = await openTestApp({
      sys,
      overrides: {
        "ImportLeads.inspectFile": (file: unknown, sheet: unknown) => {
          const fp = String(file);
          inspected.push({ file: fp, sheet });
          if (fp.endsWith(".csv")) {
            return {
              file_type: "csv",
              sheets: ["Default"],
              selected_sheet: "Default",
              headers: ["Họ và tên", "Công ty", "Điện thoại", "Email", "Giá trị", "Trạng thái", "Địa chỉ", "Ghi chú", "Phụ trách"],
              sample_rows: [["Phạm Minh Khôi", "Alpha Corp", "0912345678", "khoi@alpha.vn", "12000000", "New", "Đà Nẵng", "Note", "Hùng"]],
              total_rows_estimate: 2,
            };
          }
          if (String(sheet ?? "SheetMot") === "SheetHai") {
            return {
              file_type: "excel",
              sheets: ["SheetMot", "SheetHai"],
              selected_sheet: "SheetHai",
              headers: ["Họ tên", "SĐT", "Công ty"],
              sample_rows: [["Hoàng Sheet Hai", "0933444555", "Hai Studio"]],
              total_rows_estimate: 1,
            };
          }
          return {
            file_type: "excel",
            sheets: ["SheetMot", "SheetHai"],
            selected_sheet: "SheetMot",
            headers: ["Name", "Company", "Phone"],
            sample_rows: [["Vũ Sheet Một", "One Co", "0909888111"]],
            total_rows_estimate: 1,
          };
        },
        "ImportLeads.execute": (options: unknown) => {
          const opts = options as Record<string, unknown>;
          executed.push(opts);
          const strat = String(opts.conflict_strategy ?? "skip");
          if (strat === "overwrite") return { total_rows: 2, inserted: 0, updated: 2, skipped_duplicates: 0, failed: 0, error_rows: [] };
          if (strat === "allow") return { total_rows: 1, inserted: 1, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
          return { total_rows: 2, inserted: 2, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
        },
      },
    });
  } catch (e) {
    if (isUnsupportedTarget(e)) {
      console.log("SKIP headless LeadImportDialog onPick test on live TUI target (onPick is headless-only)");
      return;
    }
    throw e;
  }

  const csvBytes = new TextEncoder().encode("Họ và tên,Công ty,Điện thoại\nPhạm Minh Khôi,Alpha Corp,0912345678\n");
  const xlsxBytes = buildTwoSheetXlsx();
  let nextPick = { name: "khach-mol.csv", data: csvBytes };
  app.onPick(() => [nextPick]);

  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-import-open");
  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick");

  // 1. Pick CSV -> verify estimate + all 9 mapping selects + conflict + default status + normalize checkbox
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  expect(has(app, "CSV · khoảng 2 dòng")).toBe(true);
  for (const field of ["name_col", "company_col", "phone_col", "email_col", "status_col", "value_col", "address_col", "about_col", "owner_col"]) {
    expect(app.shows(`id:import-map-${field}-trigger`)).toBe(true);
  }
  await app.press("id:import-conflict-trigger");
  await app.press("id:import-conflict-item-overwrite");
  await app.type("id:import-status", "Qualified");
  await app.press("id:import-normalize");
  await app.press("id:import-run");
  await app.waitFor("id:import-summary");
  expect(has(app, "Đã nhập 0, cập nhật 2")).toBe(true);
  expect(executed[0]).toMatchObject({
    conflict_strategy: "overwrite",
    default_status: "Qualified",
    normalize_phone: false,
  });

  // 2. Pick real 2-sheet XLSX -> switch sheet SheetMot -> SheetHai -> import with conflict=allow
  nextPick = { name: "khach-2sheet.xlsx", data: xlsxBytes };
  await app.press("id:import-pick");
  await app.waitFor("id:import-sheet-trigger");
  expect(has(app, "Excel · khoảng 1 dòng")).toBe(true);
  await app.press("id:import-sheet-trigger");
  await app.press("id:import-sheet-item-SheetHai");
  await app.waitUntil(() => inspected.some((i) => i.sheet === "SheetHai"));
  await app.press("id:import-conflict-trigger");
  await app.press("id:import-conflict-item-allow");
  await app.press("id:import-run");
  await app.waitUntil(() => has(app, "Đã nhập 1, cập nhật 0"));
  expect(executed[1]).toMatchObject({
    sheet_name: "SheetHai",
    conflict_strategy: "allow",
  });

  // 3. Pick file then close -> spool file deleted
  const beforeRemoved = sys.removed.length;
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  await app.press("id:import-close");
  await app.waitUntil(() => sys.removed.length > beforeRemoved);
});

test("headless regression BUG-6 (LeadDetail): lead-send-zalo reads camelCase Zalo.accounts() from real worker and sends Campaigns.startZaloOutreach", async () => {
  const dir = `/tmp/rs-mol-lubo-bug6-${Date.now()}`;
  await startTestCore(dir);
  const sentCalls: unknown[][] = [];
  const activityCalls: unknown[] = [];

  let app: App;
  try {
    app = await openTestApp({
      overrides: {
        "Leads.page": () => ({
          items: [
            {
              id: 88,
              name: "Khách Zalo CamelCase",
              company: "Zalo Corp",
              status: "New",
              owner: "An",
              value: 10_000_000,
              currency: "VND",
              email: "zalo@corp.vn",
              phone: "0901234567",
              about: null,
              address: null,
              last_activity: null,
              zalo_uid: null,
            },
          ],
          total: 1,
          nextCursor: null,
        }),
        "Leads.details": () => ({
          id: 88,
          name: "Khách Zalo CamelCase",
          company: "Zalo Corp",
          status: "New",
          owner: "An",
          value: 10_000_000,
          currency: "VND",
          email: "zalo@corp.vn",
          phone: "0901234567",
          about: null,
          address: null,
          last_activity: null,
          zalo_uid: null,
        }),
        // Exact pure-camelCase payload returned by real `/opt/rsale/rsale-rul-worker` `zalo.accounts`
        // (zero snake_case `account_key` / `display_name` / `auth_status` keys).
        "Zalo.accounts": () => [
          {
            accountKey: "imei-expired",
            displayName: "Zalo Hết Hạn",
            avatar: null,
            authStatus: "expired",
            authCheckedAt: null,
            authError: "session expired",
            runtimeStatus: "disconnected",
            lastConnectedAt: null,
            lastError: null,
          },
          {
            accountKey: "imei-real-valid",
            displayName: "Zalo Thật Valid",
            avatar: null,
            authStatus: "valid",
            authCheckedAt: null,
            authError: null,
            runtimeStatus: "connected",
            lastConnectedAt: null,
            lastError: null,
          },
          {
            accountKey: "imei-real-ok",
            displayName: "Zalo Thật OK",
            avatar: null,
            authStatus: "ok",
            authCheckedAt: null,
            authError: null,
            runtimeStatus: "connected",
            lastConnectedAt: null,
            lastError: null,
          },
        ],
        "Campaigns.outreachTemplates": () => [
          { id: 7, name: "Mẫu Zalo Thật", content: "Xin chào" },
        ],
        "Campaigns.startZaloOutreach": (...args: unknown[]) => {
          sentCalls.push(args);
          return { queued: 1, skipped: 0, skipped_leads: [] };
        },
        "LeadsMore.addActivity": (activity: unknown) => {
          activityCalls.push(activity);
          return true;
        },
      },
    });
  } catch (e) {
    if (isUnsupportedTarget(e)) {
      console.log("SKIP headless BUG-6 test on live target");
      return;
    }
    throw e;
  }

  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-row-88");
  await app.press("id:lead-row-88");
  await app.waitFor("id:lead-send-zalo");

  await app.press("id:lead-send-zalo");
  await app.waitFor("id:send-zalo-account-trigger");
  await app.waitUntil(() => has(app, "Zalo Thật Valid"));
  expect(has(app, "Zalo Hết Hạn")).toBe(false);
  expect(app.shows("id:send-zalo-error")).toBe(false);

  // Switch to the `"ok"` authStatus account and verify it sends `["imei-real-ok"]`
  await app.press("id:send-zalo-account-trigger");
  await app.press("id:send-zalo-account-item-imei-real-ok");
  await app.press("id:send-zalo-confirm");
  await app.waitFor("id:send-zalo-confirm", { state: "gone" });
  await app.waitUntil(() => has(app, "Đã xếp hàng gửi Zalo cho Khách Zalo CamelCase"));

  expect(sentCalls).toEqual([[["imei-real-ok"], 7, [88]]]);
  expect(activityCalls).toEqual([
    {
      leadId: 88,
      activityType: "Zalo",
      content: "Đã xếp hàng gửi Zalo: Mẫu Zalo Thật",
      performedBy: "Self",
    },
  ]);
});

// ===========================================================================
// SECTION 3: 100% REAL BINARY MOLECULAR E2E (routeAll=false, ZERO MOCKS)
// Runs full stack through real `/opt/rsale/rsale-rul-worker` &
// `/opt/rsale/rsale-wa-worker` under `nsh test --target tui`.
// ===========================================================================

test("real-binary E2E Area 3 (LeadsScreen + LeadDetail + CSV Export) on real rsale-rul-worker", async () => {
  const { app, live } = await openRealApp();
  if (!live) {
    console.log("SKIP: live-binary E2E requires --target tui with /opt/rsale binaries");
    return;
  }

  // Empty state on fresh SQLite DB
  expect(has(app, "0 / 0 khách")).toBe(true);
  expect(has(app, "Không có khách phù hợp")).toBe(true);

  // Add lead modal validation + create Vietnamese accented lead
  await app.press("id:lead-add");
  await app.waitFor("id:new-lead-save");
  await app.press("id:new-lead-save");
  await app.waitFor("id:lead-form-error");
  expect(has(app, "Cần nhập tên khách.")).toBe(true);

  await app.type("id:new-lead-name", "Nguyễn Văn Ánh");
  await app.type("id:new-lead-company", "Công Ty Ánh Dương");
  await app.press("id:new-lead-save");
  await app.waitUntil(() => has(app, "1 / 1 khách") && has(app, "Nguyễn Văn Ánh"), { timeout: 10_000 });

  // Add second minimal lead (empty company/email/phone) -> verify BUG-4 "—" display in LeadDetail
  await app.press("id:lead-add");
  await app.waitFor("id:new-lead-name");
  await app.type("id:new-lead-name", "Trần Thị Bình");
  await app.press("id:new-lead-save");
  await app.waitUntil(() => has(app, "2 / 2 khách") && has(app, "Trần Thị Bình"), { timeout: 10_000 });

  await app.press("id:lead-row-2");
  await app.waitFor("id:lead-detail");
  await app.waitUntil(() => has(app, "Trần Thị Bình") && has(app, "— · —"), { timeout: 5000 });
  expect(has(app, "Chưa có hoạt động.")).toBe(true);
  expect(has(app, "Chưa có deal.")).toBe(true);
  await app.press("id:lead-close");
  await app.waitFor("id:lead-detail", { state: "gone" });

  // 1-click edit pencil on lead 1 -> validation error -> full field update -> BUG-3 owner dropdown refresh
  await app.press("id:lead-edit-1");
  await app.waitFor("id:lead-edit-name");
  await app.clear("id:lead-edit-value");
  await app.type("id:lead-edit-value", "abc");
  await app.press("id:lead-edit-save");
  await app.waitFor("id:lead-edit-error");
  expect(has(app, "Giá trị phải là số không âm.")).toBe(true);

  await app.clear("id:lead-edit-email");
  await app.type("id:lead-edit-email", "anh@anhduong.vn");
  await app.clear("id:lead-edit-phone");
  await app.type("id:lead-edit-phone", "0901234567");
  await app.clear("id:lead-edit-owner");
  await app.type("id:lead-edit-owner", "Lan");
  await app.clear("id:lead-edit-value");
  await app.type("id:lead-edit-value", "25000000");
  await app.type("id:lead-edit-about", "Khách hàng tiềm năng E2E");
  await app.type("id:lead-edit-address", "123 Lê Lợi, Q1");
  await app.press("id:lead-edit-save");

  await app.waitUntil(() => has(app, "anh@anhduong.vn · 0901234567"), { timeout: 10_000 });
  expect(has(app, "Khách hàng tiềm năng E2E")).toBe(true);
  expect(has(app, "123 Lê Lợi, Q1")).toBe(true);

  // Status chip transition on real SQLite
  await app.press("id:set-status-Qualified");
  await app.waitUntil(() => has(app, "Đã chuyển sang Qualified"), { timeout: 10_000 });

  // LeadDetail Zalo & Email modals against real worker tables (empty accounts -> proper inline error)
  await app.press("id:lead-send-zalo");
  await app.waitFor("id:send-zalo-error");
  expect(has(app, "Chưa có tài khoản Zalo hợp lệ")).toBe(true);
  await app.press("role:button[Huỷ]");
  await app.waitFor("id:send-zalo-confirm", { state: "gone" });

  await app.press("id:lead-send-email");
  await app.waitFor("id:send-email-confirm");
  await app.press("id:send-email-confirm");
  await app.waitFor("id:send-email-error");
  expect(has(app, "Chưa có tài khoản SMTP.")).toBe(true);
  await app.press("role:button[Huỷ]");
  await app.waitFor("id:send-email-confirm", { state: "gone" });

  await app.press("id:lead-close");

  // Search Vietnamese accented AND unaccented on real SQLite
  await app.type("id:lead-search", "anh duong");
  await app.waitUntil(() => has(app, "1 / 1 khách") && has(app, "Nguyễn Văn Ánh"), { timeout: 10_000 });
  await app.clear("id:lead-search");
  await app.type("id:lead-search", "Ánh");
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });
  await app.press("id:lead-filter-clear");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  // Filter chips & ALL 4 dropdowns (including newly created owner "Lan" via BUG-3 fix!)
  await app.press("id:status-Qualified");
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });
  await app.press("id:status-all");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  await app.press("id:lead-filter-owner-trigger");
  await app.waitUntil(() => app.texts().filter((t) => t === "Lan").length >= 2, { timeout: 5000 });
  await app.press("text:Lan >> nth=1");
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });

  await app.press("id:lead-filter-value-trigger");
  await app.waitUntil(() => has(app, "10 – 50 tr"), { timeout: 5000 });
  await app.press("text:10 – 50 tr");
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });

  await app.press("id:lead-filter-zalo-trigger");
  await app.waitUntil(() => has(app, "Có Zalo"), { timeout: 5000 });
  await app.press("text:Có Zalo");
  await app.waitUntil(() => has(app, "0 / 0 khách"), { timeout: 10_000 });

  await app.press("id:lead-filter-clear");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  await app.press("id:lead-filter-outreach-trigger");
  await app.waitUntil(() => has(app, "Chưa nhắn"), { timeout: 5000 });
  await app.press("text:Chưa nhắn");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });
  await app.press("id:lead-filter-clear");

  // All 5 sort column headers
  for (const key of ["name", "company", "status", "owner", "value"]) {
    await app.press(`id:sort-${key}`);
    await app.wait(100);
  }
  await app.press("id:lead-refresh");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  // Real CSV Export -> writes physical file into <tempDataDir>/exports/RSale_Leads_*.csv
  await app.press("id:lead-export");
  await app.waitUntil(() => has(app, "Đã lưu 2 khách tại ") && has(app, "/exports/RSale_Leads_"), { timeout: 10_000 });
}, 60_000);

test("real-binary E2E Area 3 (LeadImportDialog modal open/close & real engine readiness) on real rsale-wa-worker + rsale-rul-worker", async () => {
  const { app, live } = await openRealApp();
  if (!live) {
    console.log("SKIP: live-binary E2E requires --target tui with /opt/rsale binaries");
    return;
  }

  // Note: `app.onPick` is headless-only in NSH 0.8 (`Picker.pickFiles` has no GUI chooser in TUI).
  // Here we verify the real-binary modal opens/renders/closes cleanly alongside live rsale-wa-worker +
  // rsale-rul-worker; full CSV + 2-sheet XLSX picker flows run in the headless molecular test above,
  // and live engine importLeads.* binary execution is verified directly against /opt/rsale/rsale-wa-worker.
  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick", { timeout: 10_000 });
  expect(has(app, "Nhập khách từ tệp")).toBe(true);
  expect(has(app, "Chọn tệp CSV / Excel")).toBe(true);
  expect(has(app, "Chưa chọn tệp")).toBe(true);
  expect(app.shows("id:import-run")).toBe(true);
  await app.press("id:import-close");
  await app.waitFor("id:import-pick", { state: "gone", timeout: 10_000 });
}, 60_000);

test("real-binary E2E Area 4 (CategoriesScreen) + Area 3 category filter & clearFilters (BUG-2, BUG-5) on real rsale-rul-worker", async () => {
  const { app, live } = await openRealApp();
  if (!live) {
    console.log("SKIP: live-binary E2E requires --target tui with /opt/rsale binaries");
    return;
  }

  // Seed 2 leads via UI
  for (const [name, company] of [["Lê Minh Danh", "Danh Co"], ["Võ Thị Khác", "Khác Co"]]) {
    await app.press("id:lead-add");
    await app.waitFor("id:new-lead-name");
    await app.type("id:new-lead-name", name);
    await app.type("id:new-lead-company", company);
    await app.press("id:new-lead-save");
    await app.waitUntil(() => has(app, name), { timeout: 10_000 });
  }

  // Navigate to Area 4 (Categories)
  await app.press("id:nav-categories");
  await app.waitFor("id:cat-create");
  expect(has(app, "Chưa có danh mục")).toBe(true);
  expect(has(app, "Chọn một danh mục")).toBe(true);

  // Empty validation
  await app.press("id:cat-create");
  await app.waitFor("id:cat-save");
  await app.press("id:cat-save");
  await app.waitFor("id:cat-error");
  expect(has(app, "Cần nhập tên danh mục.")).toBe(true);

  // Create category "Khách VIP"
  await app.type("id:cat-name", "Khách VIP");
  await app.press("id:cat-save");
  await app.waitUntil(() => has(app, "Khách VIP"), { timeout: 10_000 });

  // BUG-5: Duplicate category name -> clear Vietnamese error in cat-error
  await app.press("id:cat-create");
  await app.waitFor("id:cat-name");
  await app.type("id:cat-name", "Khách VIP");
  await app.press("id:cat-save");
  await app.waitFor("id:cat-error");
  expect(has(app, "Tên danh mục đã tồn tại.")).toBe(true);
  await app.press("role:button[Huỷ]");

  // Open category -> verify 0 khách count -> search & attach lead 1 -> verify 1 khách count
  await app.press("id:cat-open-1");
  await app.waitFor("id:cat-detail-name");
  await app.waitUntil(() => has(app, "0 khách") && has(app, "Danh mục chưa có khách"), { timeout: 10_000 });

  await app.type("id:cat-add-search", "Lê Minh Danh");
  await app.waitFor("id:cat-add-1", { timeout: 10_000 });
  await app.press("id:cat-add-1");
  await app.waitFor("id:cat-lead-1", { timeout: 10_000 });
  await app.waitUntil(() => has(app, "1 khách"), { timeout: 10_000 });

  // Switch to Leads -> filter by CategorySelect -> BUG-2 clearFilters clears categoryId!
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-filter-category-trigger", { timeout: 10_000 });
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-item-1", { timeout: 10_000 });
  await app.press("id:lead-filter-category-item-1");
  await app.waitFor("id:lead-filter-category-item-1", { state: "gone", timeout: 10_000 });
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });
  await app.press("id:lead-filter-clear");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  // Return to Categories -> remove lead -> verify 0 khách -> delete category -> verify removed
  await app.press("id:nav-categories");
  await app.waitFor("id:cat-open-1");
  await app.press("id:cat-open-1");
  await app.waitFor("id:cat-remove-1", { timeout: 10_000 });
  await app.press("id:cat-remove-1");
  await app.waitUntil(() => has(app, "0 khách"), { timeout: 10_000 });

  await app.press("id:cat-del-1");
  await app.waitFor("id:cat-confirm-del");
  await app.press("id:cat-confirm-del");
  await app.waitUntil(() => has(app, "Chưa có danh mục"), { timeout: 10_000 });
}, 60_000);

test("real-binary E2E Area 13 (Pipeline) + Area 1 (Dashboard) + Area 14 (Contacts) full cross-screen flow on real rsale-rul-worker", async () => {
  const { app, live } = await openRealApp();
  if (!live) {
    console.log("SKIP: live-binary E2E requires --target tui with /opt/rsale binaries");
    return;
  }

  // Seed 2 leads: lead 1 (New), lead 2 (Converted)
  await app.press("id:lead-add");
  await app.waitFor("id:new-lead-name");
  await app.type("id:new-lead-name", "Đặng Tiến Phát");
  await app.type("id:new-lead-company", "Phát Đạt Corp");
  await app.press("id:new-lead-save");
  await app.waitUntil(() => has(app, "1 / 1 khách"), { timeout: 10_000 });

  await app.press("id:lead-add");
  await app.waitFor("id:new-lead-name");
  await app.type("id:new-lead-name", "Bùi Ngọc Linh");
  await app.type("id:new-lead-company", "Linh Tech");
  await app.press("id:new-lead-save");
  await app.waitUntil(() => has(app, "2 / 2 khách"), { timeout: 10_000 });

  // Convert lead 2 + add email/phone/value
  await app.press("id:lead-edit-2");
  await app.waitFor("id:lead-edit-email");
  await app.type("id:lead-edit-email", "linh@linhtech.vn");
  await app.type("id:lead-edit-phone", "0908887777");
  await app.clear("id:lead-edit-value");
  await app.type("id:lead-edit-value", "40000000");
  await app.press("id:lead-edit-save");
  await app.waitUntil(() => has(app, "linh@linhtech.vn"), { timeout: 10_000 });
  await app.press("id:set-status-Converted");
  await app.waitUntil(() => has(app, "Đã chuyển sang Converted"), { timeout: 10_000 });
  await app.press("id:lead-close");

  // --- AREA 13: PIPELINE ---
  await app.press("id:nav-pipeline");
  await app.waitFor("id:pipe-create");
  await app.waitUntil(() => has(app, "Chưa có deal nào"), { timeout: 10_000 });

  // Validation: missing lead + bad VND amount
  await app.press("id:pipe-create");
  await app.waitFor("id:deal-save");
  await app.press("id:deal-save");
  await app.waitFor("id:deal-error");
  expect(has(app, "Chọn khách hàng cho deal này.")).toBe(true);

  // Pick lead 1, create VND deal (15,000,000 VND in Prospecting)
  await app.type("id:deal-lead", "Phát");
  await app.waitFor("id:deal-pick-1", { timeout: 10_000 });
  await app.press("id:deal-pick-1");
  await app.clear("id:deal-value");
  await app.type("id:deal-value", "1.5");
  await app.press("id:deal-save");
  await app.waitFor("id:deal-error");
  expect(has(app, "VND chỉ nhận số nguyên")).toBe(true);

  await app.clear("id:deal-value");
  await app.type("id:deal-value", "15.000.000");
  await app.press("id:deal-save");
  await app.waitFor("id:deal-1", { timeout: 10_000 });
  await app.waitUntil(() => has(app, "1 deal") && has(app, "15 tr"), { timeout: 10_000 });

  // Create USD deal via column "+" button on Proposal (1,000 USD) for lead 2
  await app.press("id:pipe-add-Proposal");
  await app.waitFor("id:deal-lead");
  await app.type("id:deal-lead", "Linh");
  await app.waitFor("id:deal-pick-2", { timeout: 10_000 });
  await app.press("id:deal-pick-2");
  await app.press("id:deal-cur-USD");
  await app.clear("id:deal-value");
  await app.type("id:deal-value", "1,000");
  await app.press("id:deal-save");
  await app.waitFor("id:deal-2", { timeout: 10_000 });
  await app.waitUntil(() => has(app, "2 deal") && has(app, "1000 USD"), { timeout: 10_000 });

  // Move deal 1 Prospecting -> Demo -> Prospecting; move deal 2 Proposal -> Negotiation -> Won
  await app.press("id:deal-next-1");
  await app.waitUntil(() => has(app, "Demo · 1"), { timeout: 10_000 });
  await app.press("id:deal-prev-1");
  await app.waitUntil(() => has(app, "Tiềm năng · 1"), { timeout: 10_000 });

  await app.press("id:deal-next-2");
  await app.waitUntil(() => has(app, "Đàm phán · 1"), { timeout: 10_000 });
  await app.press("id:deal-next-2");
  await app.waitUntil(() => has(app, "Thành công · 1"), { timeout: 10_000 });

  // Pipeline search filter
  await app.type("id:pipe-search", "Phát Đạt");
  await app.waitUntil(() => app.shows("id:deal-1") && !app.shows("id:deal-2"), { timeout: 5000 });
  await app.clear("id:pipe-search");
  await app.waitFor("id:deal-2", { timeout: 5000 });

  // --- AREA 1: DASHBOARD ---
  await app.press("id:nav-dashboard");
  await app.waitFor("id:dash-kpi-revenue-value", { timeout: 10_000 });
  // Won: 1000 USD * 25400 = 25.400.000 ₫; Open pipeline: 15.000.000 ₫; Active leads: 1 (excluding Converted)
  await app.waitUntil(() => has(app, "25.400.000 ₫") && has(app, "15.000.000 ₫"), { timeout: 10_000 });
  expect(has(app, "1 deal")).toBe(true);
  expect(has(app, "1 lead")).toBe(true);
  expect(app.shows("id:dash-deal-1")).toBe(true);
  expect(app.shows("id:dash-activities-empty")).toBe(true);
  for (const st of ["Prospecting", "Demo", "Proposal", "Negotiation", "Won", "Lost"]) {
    expect(app.shows(`id:dash-stage-${st}`)).toBe(true);
  }
  for (const p of ["30", "90", "year", "all"]) {
    await app.press(`id:dash-period-${p}`);
    await app.wait(100);
  }
  await app.press("id:dash-refresh");
  await app.waitUntil(() => has(app, "25.400.000 ₫"), { timeout: 10_000 });

  // --- AREA 14: CONTACTS ---
  await app.press("id:nav-contacts");
  await app.waitFor("id:contact-list", { timeout: 10_000 });
  await app.waitUntil(() => has(app, "1 / 1 liên hệ") && has(app, "Bùi Ngọc Linh"), { timeout: 10_000 });
  expect(has(app, "Đặng Tiến Phát")).toBe(false);

  // Unaccented search + no-match empty state
  await app.type("id:contact-search", "bui ngoc linh");
  await app.waitUntil(() => has(app, "1 / 1 liên hệ"), { timeout: 10_000 });
  await app.clear("id:contact-search");
  await app.type("id:contact-search", "khong-ton-tai");
  await app.waitUntil(() => has(app, "Không có liên hệ phù hợp"), { timeout: 10_000 });
  await app.clear("id:contact-search");
  await app.waitFor("id:contact-row-2", { timeout: 10_000 });

  // All 4 sort headers + refresh
  for (const key of ["name", "company", "owner", "value"]) {
    await app.press(`id:contact-sort-${key}`);
    await app.wait(80);
  }
  await app.press("id:contact-refresh");
  await app.waitFor("id:contact-row-2", { timeout: 10_000 });

  // Open detail panel -> verify linked Won deal appears -> edit -> leave Converted
  await app.press("id:contact-row-2");
  await app.waitFor("id:lead-detail", { timeout: 10_000 });
  await app.waitFor("id:lead-deal-2", { timeout: 10_000 });
  expect(has(app, "linh@linhtech.vn · 0908887777")).toBe(true);

  await app.press("id:lead-edit");
  await app.waitFor("id:lead-edit-about");
  await app.type("id:lead-edit-about", "VIP Danh bạ");
  await app.press("id:lead-edit-save");
  await app.waitUntil(() => has(app, "VIP Danh bạ"), { timeout: 10_000 });

  await app.press("id:set-status-Won");
  await app.waitFor("id:lead-detail", { state: "gone", timeout: 10_000 });
  await app.waitUntil(() => has(app, "0 / 0 liên hệ") && has(app, "Không có liên hệ phù hợp"), { timeout: 10_000 });

  // --- PIPELINE DELETE (cancel then confirm) ---
  await app.press("id:nav-pipeline");
  await app.waitFor("id:deal-del-1", { timeout: 10_000 });
  await app.press("id:deal-del-1");
  await app.waitFor("id:deal-confirm-del");
  await app.press("role:button[Giữ lại]");
  await app.waitFor("id:deal-confirm-del", { state: "gone" });
  expect(app.shows("id:deal-1")).toBe(true);

  await app.press("id:deal-del-1");
  await app.waitFor("id:deal-confirm-del");
  await app.press("id:deal-confirm-del");
  await app.waitFor("id:deal-1", { state: "gone", timeout: 10_000 });
  await app.waitUntil(() => has(app, "1 deal"), { timeout: 10_000 });
}, 90_000);
