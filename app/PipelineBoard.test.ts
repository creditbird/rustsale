import { expect, test } from "nsh/test";
import { dealBoardTotals } from "./stores/boardTotals";
import { type RulPort, registerRulPort, resetRoute, routeToPort } from "./stores/coreRoute";
import { crmHandlers } from "./stores/crmWorker";
import { boardTotals, columnHeader, showsWholeBoard, totalFrom, totalOf, type Deal } from "./stores/pipeline";

/** What `dashboard.summary` answers for 1,500 deals in Negotiation and a few elsewhere (rows ordered by stage, currency). */
const SUMMARY = {
  leads: { byStatus: [], total: 0 },
  deals: {
    byStage: [
      { stage: "", currency: "VND", count: 2, amountSum: 5_000_000 },
      { stage: "Lost", currency: "VND", count: 4, amountSum: 9_000_000 },
      { stage: "Negotiation", currency: "USD", count: 40, amountSum: 20_000 },
      { stage: "Negotiation", currency: "VND", count: 1_500, amountSum: 1_500_000_000 },
      { stage: "Prospecting", currency: "VND", count: 3, amountSum: 35_000_000 },
    ],
    total: 1_549,
    byCurrency: [],
  },
  openTop: [],
};

test("boardTotals reads the count and the sums of each column from byStage, a stage off the board goes to Khác", () => {
  const t = boardTotals(SUMMARY);
  if (t === null) throw new Error("boardTotals gave null for a readable summary");
  expect(t.total).toBe(1_549);
  expect(t.columns.Negotiation?.count).toBe(1_540);
  expect(totalFrom(t.columns.Negotiation?.sums ?? new Map())).toBe("1500 tr · 20000 USD");
  expect(t.columns.Prospecting?.count).toBe(3);
  expect(totalFrom(t.columns.Prospecting?.sums ?? new Map())).toBe("35 tr");
  // "" (no stage) and Lost are not columns of the board: they are the Khác column, as a card of that stage would be.
  expect(t.columns.__other?.count).toBe(6);
  expect(totalFrom(t.columns.__other?.sums ?? new Map())).toBe("14 tr");
  expect(t.columns.Demo).toBeUndefined();
});

test("boardTotals puts VND first and the other currencies in name order, and reads a missing currency as VND", () => {
  const t = boardTotals({ deals: { byStage: [
    { stage: "Won", currency: "USD", count: 1, amountSum: 7 },
    { stage: "Won", currency: "EUR", count: 1, amountSum: 3 },
    { stage: "Won", currency: "", count: 1, amountSum: 2_000_000 },
    { stage: "Won", count: 1, amountSum: 1_000_000 },
  ] } });
  expect(totalFrom(t?.columns.Won?.sums ?? new Map())).toBe("3 tr · 3 EUR · 7 USD");
  expect(t?.columns.Won?.count).toBe(4);
});

test("boardTotals is null for an answer it cannot read, and skips the rows it cannot read", () => {
  for (const bad of [null, undefined, 5, "x", {}, { deals: null }, { deals: {} }, { deals: { byStage: "no" } }]) {
    expect(boardTotals(bad)).toBeNull();
  }
  const t = boardTotals({ deals: { byStage: [null, { stage: 3, count: 1 }, { stage: "Demo", count: "x" }, { stage: "Demo", currency: "VND", count: 2, amountSum: "no" }] } });
  expect(t?.columns.Demo?.count).toBe(2);
  expect(totalFrom(t?.columns.Demo?.sums ?? new Map())).toBe("—");
});

test("totalFrom prints what totalOf printed for the same deals", () => {
  const deals: Deal[] = [
    { id: 1, lead_id: 1, title: "a", value: 12_000_000, stage: "Demo", created_at: null, currency: "VND" },
    { id: 2, lead_id: 1, title: "b", value: 500, stage: "Demo", created_at: null, currency: "USD" },
    { id: 3, lead_id: 1, title: "c", value: null, stage: "Demo", created_at: null, currency: null },
  ];
  expect(totalOf(deals)).toBe("12 tr · 500 USD");
  expect(totalFrom(new Map([["VND", 12_000_000], ["USD", 500]]))).toBe("12 tr · 500 USD");
  expect(totalOf([])).toBe("—");
  expect(totalFrom(new Map([["VND", 999]]))).toBe("999");
});

test("Dashboard.summary becomes dashboard.summary, and sends `since` only when it is text", async () => {
  const calls: { op: string; args: Record<string, unknown> | undefined }[] = [];
  const h = crmHandlers({ call: async (op, args) => { calls.push({ op, args }); return SUMMARY; } });
  await h["Dashboard.summary"]?.([]);
  await h["Dashboard.summary"]?.(["2026-12-01T00:00:00Z"]);
  await h["Dashboard.summary"]?.([42]);
  expect(calls).toEqual([
    { op: "dashboard.summary", args: {} },
    { op: "dashboard.summary", args: { since: "2026-12-01T00:00:00Z" } },
    { op: "dashboard.summary", args: {} },
  ]);
});

test("dealBoardTotals asks the worker when it answers Dashboard.summary and is null when it does not", async () => {
  resetRoute();
  expect(await dealBoardTotals()).toBeNull(); // no port: the legacy core, the screen counts its loaded cards
  const asked: string[] = [];
  const port: RulPort = { call: async (module, command) => { asked.push(`${module}.${command}`); return SUMMARY; } };
  registerRulPort(port);
  expect(await dealBoardTotals()).toBeNull(); // a port, but the command is not wired to it
  routeToPort(["Dashboard.summary"]);
  const t = await dealBoardTotals();
  expect(t?.total).toBe(1_549);
  expect(asked).toEqual(["Dashboard.summary"]);
  registerRulPort({ call: async () => { throw new Error("worker gone"); } });
  expect(await dealBoardTotals()).toBeNull(); // a failing worker never breaks the screen
  registerRulPort({ call: async () => ({ unexpected: true }) });
  expect(await dealBoardTotals()).toBeNull();
  resetRoute();
});

const loaded = (n: number): Deal[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, lead_id: 1, title: `d${i}`, value: 1_000_000, stage: "Negotiation", created_at: null, currency: "VND" }));

test("a column header counts the whole board while pages are missing, not the 192 cards loaded", () => {
  const board = boardTotals(SUMMARY);
  const cards = loaded(192);
  expect(showsWholeBoard(true, board, "")).toBe(true);
  const whole = columnHeader("Negotiation", cards, board, showsWholeBoard(true, board, ""));
  expect(whole).toEqual({ count: 1_540, total: "1500 tr · 20000 USD" });
  // the old header, kept as the answer when the worker gives no totals
  expect(columnHeader("Negotiation", cards, null, showsWholeBoard(true, null, ""))).toEqual({ count: 192, total: "192 tr" });
  expect(columnHeader("Demo", [], board, true)).toEqual({ count: 0, total: "—" });
});

test("the header follows the cards once every page is loaded, and while a search narrows them", () => {
  const board = boardTotals(SUMMARY);
  expect(showsWholeBoard(false, board, "")).toBe(false);
  expect(showsWholeBoard(true, board, "   ")).toBe(true);
  expect(showsWholeBoard(true, board, "an")).toBe(false);
  expect(columnHeader("Negotiation", loaded(3), board, false)).toEqual({ count: 3, total: "3 tr" });
});
