import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { QUICK_KEYS, QUICK_PAGE, quickHandlers } from "./stores/quickWorker";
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

test("the list is read in pages of 100 and joined: 250 rows are three calls", async () => {
  const { worker, calls } = fake(pager(250));
  const rows = await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([{ includeInactive: true }]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(250);
  expect(calls.map((c) => c.args)).toEqual([
    { includeInactive: true, limit: QUICK_PAGE, offset: 0 },
    { includeInactive: true, limit: QUICK_PAGE, offset: 100 },
    { includeInactive: true, limit: QUICK_PAGE, offset: 200 },
  ]);
});

test("a short first page is one call; an exact multiple costs one extra empty page", async () => {
  const short = fake(pager(3));
  expect(await quickHandlers(short.worker)["ConversationActions.quickTemplates"]?.([])).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(short.calls).toHaveLength(1);
  const exact = fake(pager(100));
  const rows = await quickHandlers(exact.worker)["ConversationActions.quickTemplates"]?.([{}]);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(100);
  expect(exact.calls).toHaveLength(2);
});

test("a caller's limit or offset reads exactly that page; category passes through, a null category does not", async () => {
  const { worker, calls } = fake(pager(250));
  const h = quickHandlers(worker);
  await h["ConversationActions.quickTemplates"]?.([{ category: "sales", limit: 20, offset: 40 }]);
  await h["ConversationActions.quickTemplates"]?.([{ category: null, offset: 5 }]);
  expect(calls.map((c) => c.args)).toEqual([{ category: "sales", limit: 20, offset: 40 }, { offset: 5 }]);
});

test("a worker that never answers a short page stops at the page cap", async () => {
  const { worker, calls } = fake(() => Array.from({ length: QUICK_PAGE }, (_, i) => ({ id: i })));
  const rows = await quickHandlers(worker)["ConversationActions.quickTemplates"]?.([]);
  expect(calls).toHaveLength(100);
  expect(Array.isArray(rows) ? rows.length : -1).toBe(100 * QUICK_PAGE);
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
