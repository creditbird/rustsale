import { expect, test } from "nsh/test";
import { type CrmWorker, DEFAULT_PAGE, MAX_BYIDS, MAX_ID_PAGE, MAX_PAGE, W1_KEYS, crmHandlers, fetchPage, isTooLarge, pageSize, readPage, withNextCursor } from "./stores/crmWorker";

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
  for (const key of ["Leads.byIds", "Deals.page", "Dashboard.summary"]) expect(W1_KEYS).toContain(key);
  expect(W1_KEYS).toHaveLength(27);
});

test("the batch reads send named arguments, clamp the page and refuse too many ids", async () => {
  const { worker, calls } = fake();
  const h = crmHandlers(worker);
  await h["Leads.byIds"]?.([[3, 3, 5, -1, "x"]]);
  await h["Deals.page"]?.([9, null, 5000]);
  await h["Deals.page"]?.([null, 40, undefined]);
  expect(calls).toEqual([
    { op: "leads.byIds", args: { ids: [3, 5] } },
    { op: "deals.page", args: { leadId: 9, limit: MAX_PAGE } },
    { op: "deals.page", args: { cursor: 40, limit: DEFAULT_PAGE } },
  ]);
  let thrown = "";
  try { await h["Leads.byIds"]?.([Array.from({ length: MAX_BYIDS + 1 }, (_, i) => i)]); } catch (e) { thrown = String(e); }
  expect(thrown).toContain("at most 200 ids");
});

test("outreachPage answers nextCursor, whatever name the worker used; other answers pass through", async () => {
  expect(withNextCursor({ total: 3, items: [1], next_cursor: 9 })).toEqual({ total: 3, items: [1], nextCursor: 9 });
  expect(withNextCursor({ items: [], next_cursor: null })).toEqual({ items: [], nextCursor: null });
  expect(withNextCursor({ items: [], nextCursor: 4 })).toEqual({ items: [], nextCursor: 4 });
  expect(withNextCursor(true)).toBe(true);
  const { worker } = fake(() => ({ total: 1, items: [{ id: 2 }], next_cursor: 2 }));
  const page = await crmHandlers(worker)["LeadsMore.outreachPage"]?.([{}, null, 1]);
  expect(page).toEqual({ total: 1, items: [{ id: 2 }], nextCursor: 2 });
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
  await h["Leads.owners"]?.([]);
  expect(calls).toEqual([
    { op: "leads.page", args: { query: {} } },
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

test("recentActivities always carries a clamped limit: 50 when absent, 1..200 otherwise", async () => {
  const { worker, calls } = fake(() => []);
  const h = crmHandlers(worker);
  await h["LeadsMore.recentActivities"]?.([]);
  await h["LeadsMore.recentActivities"]?.([20]);
  await h["LeadsMore.recentActivities"]?.([100000]);
  await h["LeadsMore.recentActivities"]?.([0]);
  await h["LeadsMore.recentActivities"]?.(["many"]);
  expect(calls.map((c) => c.args)).toEqual([{ limit: 50 }, { limit: 20 }, { limit: 200 }, { limit: 1 }, { limit: 50 }]);
});

test("an error from the worker reaches the caller as it is, for reads, pages and writes", async () => {
  const boom = { code: -101, message: "no such lead", maybeRan: true };
  const { worker, calls } = fake(() => {
    throw boom;
  });
  const h = crmHandlers(worker);
  for (const [key, args] of [
    ["Leads.details", [7]],
    ["Deals.listPage", [undefined, 10]],
    ["Leads.updateStatus", [7, "Won"]],
  ] as const) {
    let caught: unknown = null;
    try {
      await h[key]?.([...args]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
  }
  expect(calls.length).toBe(3);
});

test("a write that timed out is not retried by the handler: one call, the TIMEOUT goes up", async () => {
  const timeout = { code: "TIMEOUT", message: "no reply in 30000 ms", maybeRan: true };
  const { worker, calls } = fake(() => {
    throw timeout;
  });
  const h = crmHandlers(worker);
  const writes: [string, unknown[]][] = [
    ["Leads.add", [{ name: "An" }]],
    ["Leads.updateStatus", [7, "Won"]],
    ["LeadsMore.addActivity", [{ leadId: 7, kind: "note" }]],
    ["Deals.create", [{ leadId: 7 }]],
    ["Categories.addLeads", [[1, 2], 5]],
  ];
  for (const [key, args] of writes) {
    let caught: unknown = null;
    try {
      await h[key]?.(args);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(timeout);
  }
  // exactly one worker call per write: nothing in the handler sends it twice
  expect(calls.length).toBe(writes.length);
  expect(calls.map((c) => c.op)).toEqual(["leads.add", "leads.updateStatus", "leadsMore.addActivity", "deals.create", "categories.addLeads"]);
});

// #167: a page that does not fit one 1,000,000-byte reply is asked again with half the rows, same cursor.
const tooBig = (limit: unknown, fits: number) => {
  if (typeof limit !== "number" || limit > fits) throw { code: -102, message: "reply too large", maybeRan: true };
};

test("isTooLarge: only -102, -103 and REPLY_TOO_LARGE", () => {
  expect(isTooLarge({ code: -102 })).toBe(true);
  expect(isTooLarge({ code: -103 })).toBe(true);
  expect(isTooLarge({ code: "REPLY_TOO_LARGE" })).toBe(true);
  for (const other of [{ code: -101 }, { code: "TIMEOUT" }, null, "x", new Error("-102")]) expect(isTooLarge(other)).toBe(false);
});

test("a list page over 1 MB is asked again smaller with the same cursor, and a full shrunk page is not the last", async () => {
  const { worker, calls } = fake((_op, args) => {
    tooBig(args?.limit, 30);
    return rows(((args?.afterId as number) ?? 0) + 1, args?.limit as number);
  });
  const page = await crmHandlers(worker)["LeadsMore.listPage"]?.([10, 200]);
  expect(calls.map((c) => [c.args?.afterId, c.args?.limit])).toEqual([[10, 200], [10, 100], [10, 50], [10, 25]]);
  expect(page).toEqual({ items: rows(11, 25), nextCursor: 35 });
});

test("a shrunk page that comes back short is the last one", async () => {
  const { worker } = fake((_op, args) => {
    tooBig(args?.limit, 60);
    return rows(1, 7);
  });
  expect(await fetchPage(worker, "deals.list", {}, { cursorKey: "afterId", limit: 200 })).toEqual({ items: rows(1, 7), nextCursor: null });
});

test("cursor-object pages shrink too: Leads.page from the worker default, Deals.page and outreachPage from their limit", async () => {
  const { worker, calls } = fake((_op, args) => {
    tooBig(args?.limit, 12);
    return { items: [], next_cursor: null };
  });
  const h = crmHandlers(worker);
  await h["Leads.page"]?.([{ search: "an" }, "c9"]);
  await h["Deals.page"]?.([3, null, 40]);
  await h["LeadsMore.outreachPage"]?.([{}, null, 20]);
  expect(calls.map((c) => [c.op, c.args?.limit])).toEqual([
    ["leads.page", undefined], ["leads.page", 25], ["leads.page", 12],
    ["deals.page", 40], ["deals.page", 20], ["deals.page", 10],
    ["leadsMore.outreachPage", 20], ["leadsMore.outreachPage", 10],
  ]);
  expect(calls[1]?.args).toEqual({ query: { search: "an" }, cursor: "c9", limit: 25 });
});

test("one row that alone is over 1 MB fails with the worker error after the page reached one row", async () => {
  const big = { code: -102, message: "reply too large", maybeRan: true };
  const { worker, calls } = fake(() => {
    throw big;
  });
  let caught: unknown = null;
  try {
    await readPage(worker, "leadsMore.activities", { leadId: 1 }, 8);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBe(big);
  expect(calls.map((c) => c.args?.limit)).toEqual([8, 4, 2, 1]);
});

test("other errors are not retried by the shrinking read", async () => {
  const { worker, calls } = fake(() => {
    throw { code: "TIMEOUT", message: "no reply", maybeRan: true };
  });
  let code: unknown = null;
  try {
    await readPage(worker, "leads.page", {}, 50);
  } catch (err) {
    code = (err as { code?: unknown }).code;
  }
  expect(code).toBe("TIMEOUT");
  expect(calls.length).toBe(1);
});
