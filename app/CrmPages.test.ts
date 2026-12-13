import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import { registerRulPort, resetRoute, routeToPort } from "./stores/coreRoute";
import { allDealsForDashboard, allLeadsForDashboard, outreachLeadIds } from "./stores/crmPages";

interface Call { module: string; command: string; args: unknown[] }

/** A port answering `module.command` from `answers`; every call is recorded. */
function wire(answers: Record<string, (args: unknown[]) => unknown>) {
  const calls: Call[] = [];
  registerRulPort({
    call: async (module, command, args) => {
      calls.push({ module, command, args });
      const answer = answers[`${module}.${command}`];
      if (answer === undefined) throw new CoreError("unavailable", `${module}.${command} is not wired`);
      return answer(args);
    },
  });
  routeToPort(Object.keys(answers));
  return calls;
}

const idPage = <T extends { id: number }>(rows: T[], after: unknown, limit: unknown) => {
  const rest = rows.filter((r) => typeof after !== "number" || r.id > after);
  const items = rest.slice(0, Number(limit));
  return { items, nextCursor: rest.length > items.length ? items[items.length - 1].id : null };
};

test("allLeadsForDashboard follows the worker cursor to the last page and never asks for the whole list", async () => {
  resetRoute();
  const rows = Array.from({ length: 450 }, (_, i) => ({ id: i + 1 }));
  const calls = wire({ "LeadsMore.listPage": ([after, limit]) => idPage(rows, after, limit) });
  const got = await allLeadsForDashboard<{ id: number }>();
  expect(got.length).toBe(450);
  expect(calls.map((c) => c.command)).toEqual(["listPage", "listPage", "listPage"]);
  expect(calls.every((c) => c.command !== "list")).toBe(true);
  resetRoute();
});

test("allDealsForDashboard pages deals through Deals.listPage", async () => {
  resetRoute();
  const rows = Array.from({ length: 205 }, (_, i) => ({ id: i + 1, lead_id: 1 }));
  const calls = wire({ "Deals.listPage": ([after, limit]) => idPage(rows, after, limit) });
  expect((await allDealsForDashboard<{ id: number }>()).length).toBe(205);
  expect(calls.length).toBe(2);
  resetRoute();
});

test("outreachLeadIds pages the ids with the beforeId cursor and keeps the filters and exclusions on every page", async () => {
  resetRoute();
  const ids = Array.from({ length: 2500 }, (_, i) => 5000 - i);
  const calls = wire({
    "LeadsMore.outreachIdsPage": ([, , beforeId, limit]) => {
      const rest = ids.filter((id) => typeof beforeId !== "number" || id < beforeId);
      const items = rest.slice(0, Number(limit));
      return { items, nextCursor: rest.length > items.length ? items[items.length - 1] : null };
    },
  });
  const filters = { status: "New" };
  const got = await outreachLeadIds(filters, [7, 9]);
  expect(got).toEqual(ids);
  expect(calls.length).toBe(3);
  for (const c of calls) {
    expect(c.args[0]).toEqual(filters);
    expect(c.args[1]).toEqual([7, 9]);
    expect(c.args[3]).toBe(1000);
  }
  resetRoute();
});

test("without a worker the dashboard and outreach reads fail closed instead of answering empty", async () => {
  resetRoute();
  let code = "";
  try {
    await allLeadsForDashboard();
  } catch (e) {
    code = (e as CoreError).code;
  }
  expect(code).toBe("unavailable");
});
