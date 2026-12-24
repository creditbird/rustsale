// Headless: the leads screen's CSV import and export. The OS file dialog cannot open in a test, so the import
// pick is stubbed and the export writes through fake system calls; the CSV, the mapping and the core query are real.
import { expect, test } from "nsh/test";
import { importSay } from "./components/LeadImportDialog";
import { LEGACY_XLS_UNSUPPORTED_MESSAGE } from "./stores/importSpool";
import { failure, MESSAGE_FOR_CODE } from "./stores/core";
import { Leads } from "./stores/coreBridge";
import { fakeSystem, textOf, type FakeSystem } from "./gapFakes";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v3-ui-l5b-csv-${Date.now()}`;

type Options = {
  file_path: string;
  mapping: Record<string, number | null>;
  has_header: boolean;
  conflict_strategy: string;
  normalize_phone: boolean;
};
type App = Awaited<ReturnType<typeof openTestApp>>;

// Headless `open` runs as `ios` with no `process.dataDir`, where NSH refuses every `fs/promises` call. The app's spool
// therefore runs on a fake disk (`gapModules`), and these tests read that disk, never the real one.
const systems = new WeakMap<object, FakeSystem>();
const systemOf = (app: App): FakeSystem => {
  const sys = systems.get(app);
  if (!sys) throw new Error("this app was not opened with openLeads");
  return sys;
};

const inspection = {
  file_type: "csv",
  sheets: [],
  selected_sheet: null,
  headers: ["Tên", "Công ty", "SĐT", "Ghi chú"],
  sample_rows: [["An", "Acme", "0901", "gọi sau"]],
  total_rows_estimate: 2,
};

async function openLeads(
  state: { executed: Options[]; exported: { filename: string; content: string } | null },
  stubs: Record<string, (...args: unknown[]) => unknown> = {},
  sys: FakeSystem = fakeSystem(),
  clock?: Record<string, never>,
) {
  await startTestCore(dir);
  const app = await openTestApp({
    sys,
    clock,
    overrides: {
      "ImportLeads.inspectFile": () => inspection,
      "ImportLeads.execute": (options: unknown) => {
        state.executed.push(options as Options);
        return { total_rows: 2, inserted: 2, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
      },
      ...stubs,
    },
  });
  // The file dialog is answered with a small CSV: the app stages it in `<dataDir>/import-spool` as `<uuid>.csv`.
  app.onPick(() => [{ name: "Khách tháng 12 ../x.csv", data: new TextEncoder().encode("Tên,Công ty,SĐT,Ghi chú\nAn,Acme,0901,gọi sau\n") }]);
  systems.set(app, sys);
  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-list");
  return app;
}

const has = (app: App, text: string) => app.texts().some((t) => t.includes(text));

const SPOOL_FILE = /\/import-spool\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.csv$/u;

/** The customer list is personal data: its staged copy must be deleted, so wait (a few seconds at most) until it is gone. */
async function expectDeleted(app: App, file: string) {
  const sys = systemOf(app);
  for (let i = 0; i < 60; i += 1) {
    if (!sys.files.has(file)) return;
    await app.wait(50);
  }
  expect(sys.files.has(file)).toBe(false);
}

test("a picked file is inspected, auto-mapped and imported through the core", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  const app = await openLeads(state);

  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  expect(has(app, "khoảng 2 dòng")).toBe(true);
  // The picked name is shown until the run: `LeadImportDialog` calls `dropFile()` after it, which resets the label.
  expect(has(app, "x.csv")).toBe(true);

  await app.press("id:import-run");
  await app.waitFor("id:import-summary");
  expect(has(app, "Đã nhập 2")).toBe(true);

  expect(state.executed.length).toBe(1);
  const sent = state.executed[0];
  // The importer gets the staged copy, named by a uuid: nothing of the picked name "Khách tháng 12 ../x.csv".
  expect(sent.file_path.startsWith(`${systemOf(app).dataDir}/import-spool/`)).toBe(true);
  expect(SPOOL_FILE.test(sent.file_path)).toBe(true);
  expect(sent.file_path.includes("Khách")).toBe(false);
  // The copy was written on the fake disk (not the real one) and removed with `unlink`.
  expect(systemOf(app).writes.some((w) => w.path === sent.file_path)).toBe(true);
  await expectDeleted(app, sent.file_path);
  expect(systemOf(app).removed).toContain(sent.file_path);
  expect(sent.has_header).toBe(true);
  expect(sent.mapping.name_col).toBe(0);
  expect(sent.mapping.company_col).toBe(1);
  expect(sent.mapping.phone_col).toBe(2);
  expect(sent.mapping.about_col).toBe(3);
  expect(sent.mapping.email_col).toBeNull();
});

test("a mapped column can be replaced before the import runs", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  // A manual clock, paused below, holds the list in its closing animation: the order that failed on a busy machine.
  const app = await openLeads(state, {}, fakeSystem(), {});
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");

  await app.press("id:import-map-email_col-trigger");
  await app.clock!.pause();
  await app.press("id:import-map-email_col-item-2");
  await app.clock!.resume();
  // Import is covered until the closing list has left the screen.
  await app.waitFor("id:import-map-email_col-item-2", { state: "gone" });
  await app.press("id:import-run");
  await app.waitFor("id:import-summary");
  expect(state.executed[0].mapping.email_col).toBe(2);
});

const coreError = (code: string, message: string) => Object.assign(new Error(message), { code });
const tooLarge = "Trang tính 'Sheet2' quá lớn: 1048576 dòng x 16384 cột (giới hạn tối đa 100000 dòng, 200 cột). Vui lòng xóa các ô thừa ở xa hoặc tách nhỏ tệp trước khi nhập.";

// A stubbed native call cannot carry a code (the host stamps every thrown error ERR_NSH_HOST_ERROR),
// so the code-to-sentence step is checked as a pure function and the screen tests check the state a
// failure leaves behind.
test("the importer's own sentence shows for invalid_request only, never for other codes", () => {
  const rejected = coreError("invalid_request", tooLarge);
  expect(importSay(rejected)).toEqual({ invalid_request: tooLarge });
  const f = failure(rejected, importSay(rejected));
  expect(f.action).toBe("fix");
  expect(f.message).toBe(tooLarge);
  const other = coreError("internal", "disk exploded");
  expect(importSay(other)).toEqual({});
  expect(failure(other, importSay(other)).message).toBe(MESSAGE_FOR_CODE.internal);
  expect(importSay(coreError("invalid_request", ""))).toEqual({});
  expect(importSay(null)).toEqual({});
});

test("a failed re-inspect leaves nothing importable from the previous sheet", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  let calls = 0;
  const app = await openLeads(state, {
    "ImportLeads.inspectFile": () => {
      calls += 1;
      if (calls === 1) return { ...inspection, file_type: "xlsx", sheets: ["Sheet1", "Sheet2"], selected_sheet: "Sheet1" };
      throw coreError("invalid_request", tooLarge);
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  expect(app.shows("id:import-run")).toBe(true);

  await app.press("id:import-sheet-trigger");
  await app.press("id:import-sheet-item-Sheet2");
  await app.waitUntil(() => has(app, tooLarge));
  // The first sheet's headers and mapping are gone, so nothing stale can be imported.
  expect(app.shows("id:import-estimate")).toBe(false);
  expect(app.shows("id:import-map-name_col-trigger")).toBe(false);
  expect(state.executed.length).toBe(0);
});

test("a failed import clears its progress", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  const app = await openLeads(state, {
    "ImportLeads.execute": () => {
      throw coreError("invalid_request", tooLarge);
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  await app.press("id:import-run");
  await app.waitUntil(() => has(app, tooLarge));
  expect(app.shows("id:import-progress")).toBe(false);
});

test("export writes every matching lead as CSV with the lead's own fields", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  const sys = fakeSystem();
  await startTestCore(dir);
  const name = `Csv ${Date.now()}`;
  await Leads.add({ name, company: "Acme", phone: "0901234567", owner: "An", value: 15_000_000, status: "New" });

  const app = await openLeads(state, {}, sys);
  await app.waitFor("id:lead-list");
  await app.press("id:lead-export");
  await app.waitUntil(() => sys.writes.length > 0, { timeout: 8000 });

  const written = sys.writes[0];
  expect(written.path.startsWith(`${sys.dataDir}/exports/`)).toBe(true);
  state.exported = { filename: written.path.split("/").pop() ?? "", content: textOf(written.data) };
  const saved = state.exported;
  expect(saved.filename.startsWith("RSale_Leads_")).toBe(true);
  expect(saved.filename.endsWith(".csv")).toBe(true);
  assertLeadRow(saved.content, name);
});

function assertLeadRow(content: string, name: string) {
  const lines = content.split("\r\n");
  expect(lines[0]).toContain('"Name"');
  expect(lines[0]).toContain('"Zalo_Status"');
  const row = lines.find((line) => line.includes(name));
  expect(row).toBeDefined();
  expect(row).toContain('"Acme"');
  expect(row).toContain("'0901234567");
  expect(row).toContain('"15000000"');
  expect(row).toContain('"UNTESTED"');
}

test("the staged copy is deleted when the import fails", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  let staged = "";
  const app = await openLeads(state, {
    "ImportLeads.execute": (options: unknown) => {
      staged = (options as Options).file_path;
      throw coreError("invalid_request", tooLarge);
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  await app.press("id:import-run");
  await app.waitUntil(() => has(app, tooLarge));
  expect(SPOOL_FILE.test(staged)).toBe(true);
  await expectDeleted(app, staged);
});

test("the staged copy is deleted when the inspection fails", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  let staged = "";
  const app = await openLeads(state, {
    "ImportLeads.inspectFile": (file: unknown) => {
      staged = String(file);
      throw coreError("invalid_request", tooLarge);
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitUntil(() => has(app, tooLarge));
  expect(SPOOL_FILE.test(staged)).toBe(true);
  await expectDeleted(app, staged);
});

test("the staged copy is deleted when the dialog is closed before importing", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  let staged = "";
  const app = await openLeads(state, {
    "ImportLeads.inspectFile": (file: unknown) => {
      staged = String(file);
      return inspection;
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitFor("id:import-estimate");
  expect(systemOf(app).files.has(staged)).toBe(true);
  await app.press("id:import-close");
  await expectDeleted(app, staged);
  expect(state.executed.length).toBe(0);
});

test("choosing another file deletes the previous staged copy", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  const staged: string[] = [];
  const app = await openLeads(state, {
    "ImportLeads.inspectFile": (file: unknown) => {
      staged.push(String(file));
      return inspection;
    },
  });
  await app.press("id:lead-import-open");
  await app.press("id:import-pick");
  await app.waitUntil(() => staged.length === 1);
  await app.waitFor("id:import-estimate");
  await app.press("id:import-pick");
  await app.waitUntil(() => staged.length === 2);
  expect(staged[0] === staged[1]).toBe(false);
  await expectDeleted(app, staged[0]);
  expect(systemOf(app).files.has(staged[1])).toBe(true);
});

test("selecting a legacy .xls (Excel 1997-2003) file shows the actionable Vietnamese error and stages nothing", async () => {
  const state = { executed: [] as Options[], exported: null as { filename: string; content: string } | null };
  let inspectCalls = 0;
  const app = await openLeads(state, {
    "ImportLeads.inspectFile": () => {
      inspectCalls += 1;
      return inspection;
    },
  });
  app.onPick(() => [{ name: "danh-sach-cu.xls", data: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) }]);

  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick");
  await app.press("id:import-pick");
  await app.waitFor("id:import-error");

  expect(has(app, LEGACY_XLS_UNSUPPORTED_MESSAGE)).toBe(true);
  expect(systemOf(app).writes.length).toBe(0);
  expect(inspectCalls).toBe(0);
  expect(state.executed.length).toBe(0);
});
