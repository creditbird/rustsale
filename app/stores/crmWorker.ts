/**
 * RS-V4 P2 W1-tsx (#171): the TSX side of the CRM core (leads, activities, deals, categories) on worker ops.
 *
 * Screens keep calling `Leads.*`, `LeadsMore.*`, `Deals.*` and `Categories.*` through `coreBridge.ts`. This file
 * answers those 25 active commands of wave W1 by calling the worker ops of #170 (`docs/v4/rul-core-db.md` §1,
 * `docs/v4/WORKER_PROTOCOL.md` §3). Each handler takes the legacy positional arguments and returns the legacy answer,
 * so no screen changes behaviour.
 *
 * Pure TSX: the worker is an injected `CrmWorker` (the pool client of #166 satisfies it, a fake in tests), so this
 * file imports nothing native and tests without a core.
 *
 * Nothing here is routed yet. `RUL_HANDLERS` gets these entries and `RUL_PARITY` gets their keys only after the
 * wave's fixtures and `RUL_PARITY` run are clean (plan §2 W1, "Done when" b).
 */

/** The worker side as this file needs it: `WorkerPool.call` of #166 has this shape. */
export interface CrmWorker {
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** One handler: the legacy positional arguments in, the legacy answer out (same type as `RulHandler`). */
export type CrmHandler = (args: unknown[]) => Promise<unknown>;

/** Rows per worker call when a legacy command returned everything. A reply is capped at 1 MB (protocol §1). */
export const PAGE = 200;

/** A page loop that never ends would hang a screen; 5,000 pages of 200 is 1,000,000 rows. */
const MAX_PAGES = 5000;

type Row = { id?: unknown };

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Drops `undefined` members so the request carries only what the caller passed. */
function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

function idOf(row: unknown): number | null {
  const id = (row as Row | null)?.id;
  return typeof id === "number" && Number.isFinite(id) ? id : null;
}

/**
 * Reads every row of a paged op, as the legacy command returned them: follows `afterId` (or `beforeId` for ops that
 * page from the newest) until a page is shorter than `PAGE`. Fails if a page does not move the cursor.
 */
export async function drain(
  worker: CrmWorker,
  op: string,
  args: Record<string, unknown>,
  cursor: "afterId" | "beforeId" = "afterId",
): Promise<unknown[]> {
  const all: unknown[] = [];
  let next: number | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await worker.call(op, compact({ ...args, limit: PAGE, [cursor]: next }));
    if (!Array.isArray(reply)) throw new Error(`${op} answered ${typeof reply}, expected a list`);
    all.push(...reply);
    if (reply.length < PAGE) return all;
    const last = idOf(reply[reply.length - 1]);
    if (last === null || last === next) throw new Error(`${op} page ${page} did not move ${cursor}`);
    next = last;
  }
  throw new Error(`${op} did not end after ${MAX_PAGES} pages`);
}

/** Lead ids come back as plain numbers (`outreachIds`), so its cursor is the id itself. */
async function drainIds(worker: CrmWorker, op: string, args: Record<string, unknown>): Promise<unknown[]> {
  const all: unknown[] = [];
  let next: number | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await worker.call(op, compact({ ...args, limit: PAGE, beforeId: next }));
    if (!Array.isArray(reply)) throw new Error(`${op} answered ${typeof reply}, expected a list`);
    all.push(...reply);
    if (reply.length < PAGE) return all;
    const last = reply[reply.length - 1];
    if (typeof last !== "number" || last === next) throw new Error(`${op} page ${page} did not move beforeId`);
    next = last;
  }
  throw new Error(`${op} did not end after ${MAX_PAGES} pages`);
}

/**
 * The W1 handlers keyed `Module.command`, as `coreRoute.ts` and `rulPort.ts` name commands.
 * `Leads.byCategoryPage` and `Leads.activitiesPage` have no caller and are removed by PR-A, so they are not here.
 */
export function crmHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args === undefined ? undefined : compact(args));
  return {
    // Leads (6 active)
    "Leads.page": ([query, cursor, limit]) => call("leads.page", { query: asObject(query), cursor, limit }),
    "Leads.details": ([id]) => call("leads.details", { id }),
    "Leads.add": ([lead]) => call("leads.add", asObject(lead)),
    "Leads.updateStatus": ([id, status]) => call("leads.updateStatus", { id, status }),
    "Leads.categories": () => drain(worker, "categories.list", {}),
    "Leads.owners": () => call("leads.owners"),

    // LeadsMore (8)
    "LeadsMore.outreachPage": ([filters, cursor, limit]) => call("leadsMore.outreachPage", { ...asObject(filters), cursor, limit }),
    "LeadsMore.outreachIds": ([filters, excluded]) =>
      drainIds(worker, "leadsMore.outreachIds", compact({ ...asObject(filters), excludedLeadIds: excluded })),
    "LeadsMore.list": () => drain(worker, "leadsMore.list", {}),
    "LeadsMore.activities": ([leadId]) => drain(worker, "leadsMore.activities", { leadId }),
    "LeadsMore.recentActivities": ([limit]) => call("leadsMore.recentActivities", { limit }),
    "LeadsMore.addActivity": ([activity]) => call("leadsMore.addActivity", asObject(activity)),
    "LeadsMore.update": ([lead]) => call("leadsMore.update", asObject(lead)),
    "LeadsMore.delete": ([id]) => call("leadsMore.delete", { id }),

    // Deals (4)
    "Deals.list": () => drain(worker, "deals.list", {}),
    "Deals.updateStage": ([id, stage]) => call("deals.updateStage", { id, stage }),
    "Deals.create": ([deal]) => call("deals.create", asObject(deal)),
    "Deals.delete": ([id]) => call("deals.delete", { id }),

    // Categories (7)
    "Categories.list": () => drain(worker, "categories.list", {}),
    "Categories.forLead": ([leadId]) => call("categories.forLead", { leadId }),
    "Categories.create": ([name]) => call("categories.create", { name }),
    "Categories.delete": ([id]) => call("categories.delete", { id }),
    "Categories.addLeads": ([leadIds, categoryId]) => call("categories.addLeads", { leadIds, categoryId }),
    "Categories.removeLeads": ([leadIds, categoryId]) => call("categories.removeLeads", { leadIds, categoryId }),
    "Categories.leads": ([categoryId]) => drain(worker, "categories.leads", { categoryId }),
  };
}

/** The 25 keys of wave W1 that `RUL_PARITY` may list once fixtures and the parity run are clean. */
export const W1_KEYS: readonly string[] = Object.keys(crmHandlers({ call: () => Promise.resolve(null) })).sort();
