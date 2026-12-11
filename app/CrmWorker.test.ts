import { expect, test } from "nsh/test";
import { type CrmWorker, PAGE, W1_KEYS, crmHandlers, drain } from "./stores/crmWorker";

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

test("wave W1 answers its 25 active commands and not the two unused ones", () => {
  expect(W1_KEYS).toHaveLength(25);
  expect(W1_KEYS).toContain("Leads.page");
  expect(W1_KEYS).toContain("Categories.removeLeads");
  expect(W1_KEYS).not.toContain("Leads.byCategoryPage");
  expect(W1_KEYS).not.toContain("Leads.activitiesPage");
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

test("a command that returned every row follows afterId until a short page", async () => {
  const pages = [rows(1, PAGE), rows(1 + PAGE, PAGE), rows(1 + 2 * PAGE, 50)];
  let n = 0;
  const { worker, calls } = fake(() => pages[n++]);
  const all = await crmHandlers(worker)["Deals.list"]?.([]);
  expect((all as unknown[]).length).toBe(2 * PAGE + 50);
  expect(calls.map((c) => c.args)).toEqual([{ limit: PAGE }, { limit: PAGE, afterId: PAGE }, { limit: PAGE, afterId: 2 * PAGE }]);
});

test("a full last page costs one more call that comes back empty", async () => {
  const pages: unknown[][] = [rows(1, PAGE), []];
  let n = 0;
  const { worker, calls } = fake(() => pages[n++]);
  expect(((await drain(worker, "categories.list", {})) as unknown[]).length).toBe(PAGE);
  expect(calls.length).toBe(2);
});

test("a page that does not move the cursor is an error, not a loop", async () => {
  const { worker } = fake(() => rows(5, PAGE).map(() => ({ id: 5 })));
  await expect(drain(worker, "leadsMore.list", {})).rejects.toThrow("did not move afterId");
});

test("a list op that answers something else fails loudly", async () => {
  const { worker } = fake(() => ({ items: [] }));
  await expect(drain(worker, "deals.list", {})).rejects.toThrow("expected a list");
});

test("the category and activity lists carry their id into every page", async () => {
  const { worker, calls } = fake(() => []);
  const h = crmHandlers(worker);
  await h["Categories.leads"]?.([4]);
  await h["LeadsMore.activities"]?.([9]);
  expect(calls).toEqual([
    { op: "categories.leads", args: { categoryId: 4, limit: PAGE } },
    { op: "leadsMore.activities", args: { leadId: 9, limit: PAGE } },
  ]);
});

test("outreachIds sends the filters and exclusions and pages from the newest with beforeId", async () => {
  const first = Array.from({ length: PAGE }, (_, i) => 1000 - i);
  const pages: unknown[][] = [first, [3, 2]];
  let n = 0;
  const { worker, calls } = fake(() => pages[n++]);
  const ids = await crmHandlers(worker)["LeadsMore.outreachIds"]?.([{ channel: "zalo", categoryId: 2 }, [11, 12]]);
  expect((ids as number[]).length).toBe(PAGE + 2);
  expect(calls[0]).toEqual({ op: "leadsMore.outreachIds", args: { channel: "zalo", categoryId: 2, excludedLeadIds: [11, 12], limit: PAGE } });
  expect(calls[1]?.args).toEqual({ channel: "zalo", categoryId: 2, excludedLeadIds: [11, 12], limit: PAGE, beforeId: 1000 - (PAGE - 1) });
});

test("Leads.categories is the category list, drained", async () => {
  const { worker, calls } = fake(() => [{ id: 1, name: "A" }]);
  expect(await crmHandlers(worker)["Leads.categories"]?.([])).toEqual([{ id: 1, name: "A" }]);
  expect(calls).toEqual([{ op: "categories.list", args: { limit: PAGE } }]);
});
