import { expect, test } from "nsh/test";
import { type CrmWorker, DEFAULT_PAGE, MAX_ID_PAGE, MAX_PAGE, W1_KEYS, crmHandlers, fetchPage, pageSize } from "./stores/crmWorker";

type Call = { op: string; args: Record<string, unknown> | undefined };

/** A worker that records every call and answers from `reply(op, args)`. */
function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown = () => true) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i }));

test("no W1 command answers every row: lists are *Page commands, the all-rows ones are gone", () => {
  for (const gone of ["LeadsMore.list", "LeadsMore.activities", "LeadsMore.outreachIds", "Deals.list", "Categories.list", "Categories.leads", "Leads.categories"]) {
    expect(W1_KEYS).not.toContain(gone);
  }
  for (const key of ["LeadsMore.listPage", "LeadsMore.activitiesPage", "LeadsMore.outreachIdsPage", "Deals.listPage", "Categories.listPage", "Categories.leadsPage"]) {
    expect(W1_KEYS).toContain(key);
  }
  expect(W1_KEYS).not.toContain("Leads.byCategoryPage");
  expect(W1_KEYS).not.toContain("Leads.activitiesPage");
  expect(W1_KEYS).toHaveLength(24);
});

test("positional legacy arguments become the named worker arguments", async () => {
  const { worker, calls } = fake();
  const h = crmHandlers(worker);
  await h["Leads.page"]?.([{ search: "an", status: "New" }, "c9", 25]);
  await h["Leads.updateStatus"]?.([7, "Won"]);
  await h["Deals.updateStage"]?.([3, "Negotiation"]);
  await h["Categories.addLeads"]?.([[1, 2], 5]);
  await h["LeadsMore.outreachPage"]?.([{ channel: "email", search: "x" }, 40, 50]);
  expect(calls).toEqual([
    { op: "leads.page", args: { query: { search: "an", status: "New" }, cursor: "c9", limit: 25 } },
    { op: "leads.updateStatus", args: { id: 7, status: "Won" } },
    { op: "deals.updateStage", args: { id: 3, stage: "Negotiation" } },
    { op: "categories.addLeads", args: { leadIds: [1, 2], categoryId: 5 } },
    { op: "leadsMore.outreachPage", args: { channel: "email", search: "x", cursor: 40, limit: 50 } },
  ]);
});

test("an argument the screen did not pass is not sent", async () => {
  const { worker, calls } = fake();
  const h = crmHandlers(worker);
  await h["Leads.page"]?.([undefined]);
  await h["LeadsMore.recentActivities"]?.([]);
  await h["Leads.owners"]?.([]);
  expect(calls).toEqual([
    { op: "leads.page", args: { query: {} } },
    { op: "leadsMore.recentActivities", args: {} },
    { op: "leads.owners", args: undefined },
  ]);
});

test("a list command makes exactly one worker call, however many rows exist (10k leads, page of 50)", async () => {
  const { worker, calls } = fake((_op, args) => rows(1, (args?.limit as number) ?? 0));
  const first = (await crmHandlers(worker)["LeadsMore.listPage"]?.([])) as { items: unknown[]; nextCursor: number | null };
  expect(calls.length).toBe(1);
  expect(calls[0]).toEqual({ op: "leadsMore.list", args: { limit: DEFAULT_PAGE } });
  expect(first.items.length).toBe(DEFAULT_PAGE);
  expect(first.nextCursor).toBe(DEFAULT_PAGE);
});

test("the next page is asked for with the cursor the last page returned", async () => {
  const { worker, calls } = fake((_op, args) => rows(((args?.afterId as number | undefined) ?? 0) + 1, 20));
  const h = crmHandlers(worker);
  const p1 = (await h["Deals.listPage"]?.([undefined, 20])) as { nextCursor: number | null };
  const p2 = (await h["Deals.listPage"]?.([p1.nextCursor, 20])) as { nextCursor: number | null };
  expect(p1.nextCursor).toBe(20);
  expect(p2.nextCursor).toBe(40);
  expect(calls.map((c) => c.args)).toEqual([{ limit: 20 }, { limit: 20, afterId: 20 }]);
});

test("a short page is the last one: nextCursor is null", async () => {
  const { worker } = fake(() => rows(101, 7));
  expect(await crmHandlers(worker)["Categories.listPage"]?.([100, 50])).toEqual({ items: rows(101, 7), nextCursor: null });
});

test("a full last page costs the screen one more (empty) call, never a loop inside the handler", async () => {
  const { worker, calls } = fake((_op, args) => (args?.afterId === undefined ? rows(1, 10) : []));
  const h = crmHandlers(worker);
  const p1 = (await h["Deals.listPage"]?.([undefined, 10])) as { nextCursor: number | null };
  expect(p1.nextCursor).toBe(10);
  expect(await h["Deals.listPage"]?.([p1.nextCursor, 10])).toEqual({ items: [], nextCursor: null });
  expect(calls.length).toBe(2);
});

test("the page size is clamped to what the worker accepts", () => {
  expect(pageSize(undefined)).toBe(DEFAULT_PAGE);
  expect(pageSize(0)).toBe(1);
  expect(pageSize(-5)).toBe(1);
  expect(pageSize(9999)).toBe(MAX_PAGE);
  expect(pageSize(12.9)).toBe(12);
  expect(pageSize(5000, MAX_ID_PAGE)).toBe(MAX_ID_PAGE);
});

test("a page that does not move the cursor is an error, not a stuck 'more' button", async () => {
  const { worker } = fake(() => rows(5, 3).map(() => ({ id: 5 })));
  await expect(fetchPage(worker, "leadsMore.list", {}, { cursorKey: "afterId", cursor: 5, limit: 3 })).rejects.toThrow("did not move afterId");
});

test("a list op that answers something else fails loudly", async () => {
  const { worker } = fake(() => ({ items: [] }));
  await expect(crmHandlers(worker)["Deals.listPage"]?.([])).rejects.toThrow("expected a list");
});

test("the category and activity pages carry their id into every page", async () => {
  const { worker, calls } = fake(() => []);
  const h = crmHandlers(worker);
  await h["Categories.leadsPage"]?.([4, 12, 30]);
  await h["LeadsMore.activitiesPage"]?.([9, undefined, 30]);
  expect(calls).toEqual([
    { op: "categories.leads", args: { categoryId: 4, limit: 30, afterId: 12 } },
    { op: "leadsMore.activities", args: { leadId: 9, limit: 30 } },
  ]);
});

test("outreachIdsPage sends the filters and exclusions and pages from the newest with beforeId", async () => {
  const { worker, calls } = fake((_op, args) => {
    const from = (args?.beforeId as number | undefined) ?? 1001;
    return Array.from({ length: 4 }, (_, i) => from - 1 - i);
  });
  const page = (await crmHandlers(worker)["LeadsMore.outreachIdsPage"]?.([{ channel: "zalo", categoryId: 2 }, [11, 12], undefined, 4])) as {
    items: number[];
    nextCursor: number | null;
  };
  expect(calls[0]).toEqual({ op: "leadsMore.outreachIds", args: { channel: "zalo", categoryId: 2, excludedLeadIds: [11, 12], limit: 4 } });
  expect(page.nextCursor).toBe(997);
  await crmHandlers(worker)["LeadsMore.outreachIdsPage"]?.([{ channel: "zalo", categoryId: 2 }, [11, 12], page.nextCursor, 4]);
  expect(calls[1]?.args).toEqual({ channel: "zalo", categoryId: 2, excludedLeadIds: [11, 12], limit: 4, beforeId: 997 });
});
