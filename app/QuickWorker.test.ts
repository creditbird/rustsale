import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { QUICK_KEYS, QUICK_MAX_PAGES, QUICK_PAGE, quickHandlers } from "./stores/quickWorker";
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

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker op. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

test("the slice answers the five quick-template commands", () => {
  const h = quickHandlers(fake(() => true).worker);
  expect([...QUICK_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(QUICK_KEYS).toHaveLength(5);
});

test("create and update send named worker arguments, fold the content alias into bodyText and drop a null category", async () => {
  const { worker, calls } = fake((_op, args) => ({ id: 3, ...args }));
  const h = quickHandlers(worker);
  const created = await h["ConversationActions.createQuickTemplate"]?.([{ shortcut: "hi", title: "Hello", content: "Xin chào", category: null, junk: 1 }]);
  expect(created).toEqual({ id: 3, shortcut: "hi", title: "Hello", bodyText: "Xin chào" });
  await h["ConversationActions.createQuickTemplate"]?.([{ shortcut: "a", title: "A", bodyText: "body", category: "sales" }]);
  await h["ConversationActions.updateQuickTemplate"]?.([{ id: 3, shortcut: "hi", title: "Hello", bodyText: "x", category: null, isActive: false }]);
  await h["ConversationActions.updateQuickTemplate"]?.([{ id: 3, shortcut: "hi", title: "Hello", content: "y" }]);
  expect(calls).toEqual([
    { op: "conversationActions.createQuickTemplate", args: { shortcut: "hi", title: "Hello", bodyText: "Xin chào" } },
    { op: "conversationActions.createQuickTemplate", args: { shortcut: "a", title: "A", bodyText: "body", category: "sales" } },
    { op: "conversationActions.updateQuickTemplate", args: { id: 3, shortcut: "hi", title: "Hello", bodyText: "x", isActive: false } },
    { op: "conversationActions.updateQuickTemplate", args: { id: 3, shortcut: "hi", title: "Hello", bodyText: "y" } },
  ]);
});

test("delete and mark-used answer null like the v3 handlers, whatever the worker's reply", async () => {
  const { worker, calls } = fake(() => true);
  const h = quickHandlers(worker);
  expect(await h["ConversationActions.deleteQuickTemplate"]?.([{ id: 4 }])).toBeNull();
  expect(await h["ConversationActions.markQuickTemplateUsed"]?.([{ id: 4, junk: 1 }])).toBeNull();
  expect(calls).toEqual([
    { op: "conversationActions.deleteQuickTemplate", args: { id: 4 } },
    { op: "conversationActions.markQuickTemplateUsed", args: { id: 4 } },
  ]);
});

test("the list is read in pages of 40 and joined: 250 rows are seven calls", async () => {
  expect(QUICK_PAGE).toBe(40);
  const { worker, calls } = fake(pager(250));
  const rows = await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([{ includeInactive: true }]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(250);
  expect(calls.map((c) => c.args)).toEqual(
    [0, 40, 80, 120, 160, 200, 240].map((offset) => ({ includeInactive: true, limit: 40, offset })),
  );
});

test("a short first page is one call; an exact multiple costs one extra empty page", async () => {
  const short = fake(pager(3));
  expect(await quickHandlers(short.worker)["ConversationActions.quickTemplates"]?.([])).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(short.calls).toHaveLength(1);
  const exact = fake(pager(QUICK_PAGE));
  const rows = await quickHandlers(exact.worker)["ConversationActions.quickTemplates"]?.([{}]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(QUICK_PAGE);
  expect(exact.calls).toHaveLength(2);
});

test("a caller's positive limit reads exactly that page; category passes through, a null category does not", async () => {
  const { worker, calls } = fake(pager(250));
  const h = quickHandlers(worker);
  const rows = await h["ConversationActions.quickTemplates"]?.([{ category: "sales", limit: 20, offset: 40 }]);
  await h["ConversationActions.quickTemplates"]?.([{ category: null, limit: 5 }]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(20);
  expect(calls.map((c) => c.args)).toEqual([{ category: "sales", limit: 20, offset: 40 }, { limit: 5, offset: 0 }]);
});

test("limit 0 or an offset without a limit never reaches the worker as 'all rows': both read the paged list", async () => {
  const { worker, calls } = fake(pager(50));
  const h = quickHandlers(worker);
  const zero = await h["ConversationActions.quickTemplates"]?.([{ limit: 0 }]);
  expect(Array.isArray(zero) ? zero.length : -1).toBe(50);
  const tail = await h["ConversationActions.quickTemplates"]?.([{ offset: 45 }]);
  expect(tail).toEqual([{ id: 46 }, { id: 47 }, { id: 48 }, { id: 49 }, { id: 50 }]);
  for (const c of calls) {
    expect(c.args?.limit).toBe(QUICK_PAGE);
    expect(typeof c.args?.offset).toBe("number");
  }
  expect(calls.map((c) => c.args?.offset)).toEqual([0, 40, 45]);
});

/** A worker that answers -102 for any page over `maxRows`, like a reply over the 1 MB cap. */
function capped(n: number, maxRows: number) {
  const serve = pager(n);
  return (op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" ? args.limit : n;
    if (limit > maxRows) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  };
}

test("a page answered with -102 is halved and read again; the list still comes back whole and in order", async () => {
  const { worker, calls } = fake(capped(120, 10));
  const rows = await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([{ includeInactive: true }]);
  expect(rows).toEqual(Array.from({ length: 120 }, (_, i) => ({ id: i + 1 })));
  // 40 -> 20+20 -> 10+10, so every served call is within the cap and no row is read twice (the last, empty page at 120 ends the list).
  const served = calls.filter((c) => (c.args?.limit as number) <= 10);
  expect(served.map((c) => c.args?.offset)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
  expect(calls.some((c) => c.args?.limit === 40)).toBe(true);
  expect(calls.some((c) => c.args?.limit === 20)).toBe(true);
});

test("the client's own REPLY_TOO_LARGE is split too; an odd page size splits into ceil and floor halves", async () => {
  const serve = pager(7);
  const { worker, calls } = fake((op, args) => {
    if ((args?.limit as number) > 3) throw new WorkerError("REPLY_TOO_LARGE", "reply is over 1000000 bytes", true);
    return serve(op, args);
  });
  const rows = await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([{ limit: 7 }]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(7);
  expect(calls.map((c) => [c.args?.offset, c.args?.limit])).toEqual([[0, 7], [0, 4], [0, 2], [2, 2], [4, 3]]);
});

test("a single row that is still too large fails with the worker's error instead of looping", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
  });
  let code: unknown = null;
  try {
    await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([]);
  } catch (e) {
    code = e instanceof WorkerError ? e.code : String(e);
  }
  expect(code).toBe(-102);
  // 40 -> 20 -> 10 -> 5 -> 3 -> 2 -> 1, then the error.
  expect(calls.map((c) => c.args?.limit)).toEqual([40, 20, 10, 5, 3, 2, 1]);
});

test("other worker errors are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "database is locked", true);
  });
  let message = "";
  try {
    await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toContain("database is locked");
  expect(calls).toHaveLength(1);
});

test("a worker that never answers a short page throws at the page cap instead of returning a truncated list", async () => {
  const { worker, calls } = fake(() => Array.from({ length: QUICK_PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(calls).toHaveLength(QUICK_MAX_PAGES);
  expect(message).toContain("more than");
});

test("a non-blank searchQuery is refused, a blank one is ignored", async () => {
  const { worker, calls } = fake(pager(2));
  const h = quickHandlers(worker);
  let message = "";
  try {
    await h["ConversationActions.quickTemplates"]?.([{ searchQuery: "hi" }]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toContain("searchQuery has no worker op");
  expect(calls).toHaveLength(0);
  expect(await h["ConversationActions.quickTemplates"]?.([{ searchQuery: "  " }])).toEqual([{ id: 1 }, { id: 2 }]);
});

test("worker errors reach the caller with their v3 text", async () => {
  const { worker } = fake(() => {
    throw new WorkerError("APP_ERROR", "Shortcut already in use by another template", true);
  });
  const h = quickHandlers(worker);
  let message = "";
  try {
    await h["ConversationActions.createQuickTemplate"]?.([{ shortcut: "hi", title: "t", bodyText: "b" }]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toContain("Shortcut already in use by another template");
});
