/**
 * RS-V4 P2 W1-tsx (#171): the TSX side of the CRM core (leads, activities, deals, categories) on worker ops.
 *
 * Screens call `Leads.*`, `LeadsMore.*`, `Deals.*` and `Categories.*` through `coreBridge.ts`. This file answers the
 * W1 commands by calling the worker ops of #170 (`docs/v4/rul-core-db.md` §7, `docs/v4/WORKER_PROTOCOL.md` §3).
 * Writes and single reads keep the legacy positional arguments and answers. Lists do not: they are cursor pages
 * (`*Page`, one call per page, never "all rows"), as the worker-boundary rules of ARCHITECTURE.md §3a require.
 *
 * Pure TSX: the worker is an injected `CrmWorker` (the pool client of #166 satisfies it, a fake in tests), so this
 * file imports nothing native and tests without a core.
 *
 * `workerWire.ts` routes the commands with a legacy-shaped answer (`LEADS_KEYS`, `CRM_KEYS`) to these handlers at
 * app start. The `*Page` lists and `outreachPage` are not routed until their screens read pages. `RUL_PARITY` stays
 * the parity-run set of plan §2 W1 "Done when" (b).
 */

import { WorkerError } from "../worker/errors";
import { CoreError } from "./coreError";

/** The worker side as this file needs it: `WorkerPool.call` of #166 has this shape. */
export interface CrmWorker {
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** One handler: the legacy positional arguments in, the legacy answer out (same type as `RulHandler`). */
export type CrmHandler = (args: unknown[]) => Promise<unknown>;

/** Rows per page when the screen does not say. */
export const DEFAULT_PAGE = 50;
/**
 * Most rows one page may ask for. A reply is capped at 1,000,000 B (protocol §4). 200 ordinary lead rows stay far
 * below it, but rows with long notes may not: a page that does not fit is asked again smaller (`readPage`, #167).
 */
export const MAX_PAGE = 200;
/** Lead ids are plain numbers, so a page of them is small (1,000 ids is about 8 KB). */
export const MAX_ID_PAGE = 1000;

/** One page of a list: the rows and the cursor of the next page, or `null` when there is no more. */
export interface CursorPage<T> {
  items: T[];
  nextCursor: number | null;
}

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
 * A limit the screen passed, sent as is (the worker clamps and reports a bad one); `undefined` when absent or not a
 * number, so the worker's default applies. Only `readPage`'s halving needs it as a number.
 */
function limitArg(limit: unknown): number | undefined {
  return typeof limit === "number" && Number.isFinite(limit) ? limit : undefined;
}

/** A page size the worker accepts: a whole number from 1 to `max`, `DEFAULT_PAGE` when the caller passed none. */
export function pageSize(limit: unknown, max: number = MAX_PAGE): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return Math.min(DEFAULT_PAGE, max);
  return Math.min(Math.max(Math.trunc(limit), 1), max);
}

/** A cursor the caller passed back: a number, or nothing for the first page. */
function cursorOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** A lead or deal id the caller passed, or nothing. */
function idArg(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/** Most ids one `leads.byIds` call takes (the worker rejects more). */
export const MAX_BYIDS = 200;

/** The distinct, valid ids of a list, in order; more than `MAX_BYIDS` is a caller bug and fails here, not in the worker. */
function idList(v: unknown): number[] {
  const out: number[] = [];
  if (Array.isArray(v)) for (const x of v) { const id = idArg(x); if (id !== undefined && !out.includes(id)) out.push(id); }
  if (out.length > MAX_BYIDS) throw new Error(`leads.byIds: at most ${MAX_BYIDS} ids`);
  return out;
}

/** A page answer with the cursor under the one name the screens read: `next_cursor` becomes `nextCursor`. */
export function withNextCursor(reply: unknown): unknown {
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return reply;
  const { next_cursor: snake, ...rest } = reply as Record<string, unknown>;
  if (snake === undefined) return reply;
  return { ...rest, nextCursor: snake };
}

/** Whether a read failed only because its answer did not fit one reply: `-102`, `-103` or an oversize line (#167). */
export function isTooLarge(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === -102 || code === -103 || code === "REPLY_TOO_LARGE";
}

/**
 * Calls a paged READ op, and when its page does not fit one reply (`isTooLarge`) asks the same cursor again with half
 * the rows, down to one (WORKER_PROTOCOL.md §7, #167). A single row that still does not fit fails with the worker's
 * error: that data must go by file path. `limit` undefined is sent as is first (the worker's default), then halved
 * from `DEFAULT_PAGE`. Only for page reads: they have no side effects, so asking again is safe. Returns the reply and
 * the limit that answered, which `fetchPage` needs to tell a full page from the last one.
 */
export async function readPage(
  worker: CrmWorker,
  op: string,
  args: Record<string, unknown>,
  limit: number | undefined,
): Promise<{ reply: unknown; limit: number | undefined }> {
  let size = limit;
  for (;;) {
    try {
      return { reply: await worker.call(op, compact({ ...args, limit: size })), limit: size };
    } catch (err) {
      const from = size ?? DEFAULT_PAGE;
      if (!isTooLarge(err) || from <= 1) throw err;
      size = Math.max(1, Math.floor(from / 2));
    }
  }
}

/**
 * Asks the worker for ONE page of a list op and returns it with the next cursor. The cursor is the last row's id
 * when the page is full (`afterId` ops page upward by id, `beforeId` ops page down from the newest); a short page is
 * the last one. Never walks the list: the screen asks for the next page when the user scrolls or presses "more". The
 * one repeat is the same page asked smaller when it does not fit one reply (`readPage`).
 */
export async function fetchPage(
  worker: CrmWorker,
  op: string,
  args: Record<string, unknown>,
  opts: { cursorKey: "afterId" | "beforeId"; cursor?: unknown; limit?: unknown; max?: number; ids?: boolean },
): Promise<CursorPage<unknown>> {
  const limit = pageSize(opts.limit, opts.max ?? MAX_PAGE);
  const from = cursorOf(opts.cursor);
  const asked = await readPage(worker, op, { ...args, [opts.cursorKey]: from }, limit);
  const reply = asked.reply;
  if (!Array.isArray(reply)) throw new Error(`${op} answered ${typeof reply}, expected a list`);
  // Compared with the limit that answered: a page shrunk to 25 rows that came back full is not the last one.
  if (reply.length < (asked.limit ?? limit)) return { items: reply, nextCursor: null };
  const last = opts.ids === true ? reply[reply.length - 1] : idOf(reply[reply.length - 1]);
  if (typeof last !== "number" || last === from) throw new Error(`${op} did not move ${opts.cursorKey}`);
  return { items: reply, nextCursor: last };
}

/**
 * The W1 handlers keyed `Module.command`, as `coreRoute.ts` and `rulPort.ts` name commands.
 *
 * Performance rules (`docs/v4/ARCHITECTURE.md` §3a): no command answers "all rows". Each list is one cursor page per
 * call (`*Page`, answer `{ items, nextCursor }`); a screen fetches the first page and asks for the next one on scroll
 * or "more". The v3 commands that returned everything (`LeadsMore.list`, `LeadsMore.activities`, `Deals.list`,
 * `Categories.list`, `Categories.leads`, `Leads.categories`, `LeadsMore.outreachIds`) are NOT answered here.
 * `Leads.byCategoryPage` and `Leads.activitiesPage` have no caller and are removed by PR-A.
 */
export function crmHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args === undefined ? undefined : compact(args));
  const page = (op: string, args: Record<string, unknown>, cursor: unknown, limit: unknown) =>
    fetchPage(worker, op, args, { cursorKey: "afterId", cursor, limit });
  return {
    // Leads
    "Leads.page": async ([query, cursor, limit]) => (await readPage(worker, "leads.page", { query: asObject(query), cursor }, limitArg(limit))).reply,
    "Leads.details": async ([id]) => {
      try {
        return await call("leads.details", { id });
      } catch (e) {
        if (e instanceof WorkerError && e.code === "APP_ERROR" && /Query returned no rows/iu.test(e.message)) {
          throw new CoreError("not_found", `lead ${String(id)} not found`);
        }
        throw e;
      }
    },
    "Leads.add": ([lead]) => call("leads.add", asObject(lead)),
    "Leads.updateStatus": ([id, status]) => call("leads.updateStatus", { id, status }),
    "Leads.owners": () => call("leads.owners"),
    // One batch read for a screen (#216): `{ items, missing }`; at most MAX_BYIDS ids per call, the caller splits.
    "Leads.byIds": ([ids]) => call("leads.byIds", { ids: idList(ids) }),

    // LeadsMore
    // The worker answers `next_cursor`; the screens read the camelCase `nextCursor` of every other page, so it is renamed here.
    "LeadsMore.outreachPage": async ([filters, cursor, limit]) =>
      withNextCursor((await readPage(worker, "leadsMore.outreachPage", { ...asObject(filters), cursor }, limitArg(limit))).reply),
    "LeadsMore.listPage": ([afterId, limit]) => page("leadsMore.list", {}, afterId, limit),
    "LeadsMore.activitiesPage": ([leadId, afterId, limit]) => page("leadsMore.activities", { leadId }, afterId, limit),
    "LeadsMore.outreachIdsPage": ([filters, excluded, beforeId, limit]) =>
      fetchPage(worker, "leadsMore.outreachIds", compact({ ...asObject(filters), excludedLeadIds: excluded }), {
        cursorKey: "beforeId", cursor: beforeId, limit, max: MAX_ID_PAGE, ids: true,
      }),
    // One page too: the worker has no cap of its own for this op, so the 1..200 clamp (50 when absent) lives here.
    "LeadsMore.recentActivities": async ([limit]) => (await readPage(worker, "leadsMore.recentActivities", {}, pageSize(limit))).reply,
    "LeadsMore.addActivity": async ([activity]) => {
      try {
        return await call("leadsMore.addActivity", asObject(activity));
      } catch (e) {
        if (e instanceof WorkerError && e.code === "APP_ERROR" && /FOREIGN KEY constraint failed/iu.test(e.message)) {
          throw new CoreError("not_found", e.message);
        }
        throw e;
      }
    },
    "LeadsMore.update": ([lead]) => call("leadsMore.update", asObject(lead)),
    "LeadsMore.delete": ([id]) => call("leadsMore.delete", { id }),

    // Deals
    "Deals.page": async ([leadId, cursor, limit]) =>
      withNextCursor((await readPage(worker, "deals.page", { leadId: idArg(leadId), cursor: cursorOf(cursor) }, pageSize(limit))).reply),
    "Deals.listPage": ([afterId, limit]) => page("deals.list", {}, afterId, limit),
    "Deals.updateStage": ([id, stage]) => call("deals.updateStage", { id, stage }),
    "Deals.create": ([deal]) => call("deals.create", asObject(deal)),
    "Deals.delete": ([id]) => call("deals.delete", { id }),

    // The board's totals (#227): counts and sums over every row, so a screen that loads pages still shows true numbers.
    "Dashboard.summary": ([since]) => call("dashboard.summary", { since: typeof since === "string" ? since : undefined }),

    // Categories
    "Categories.listPage": ([afterId, limit]) => page("categories.list", {}, afterId, limit),
    "Categories.forLead": ([leadId]) => call("categories.forLead", { leadId }),
    "Categories.create": ([name]) => call("categories.create", { name }),
    "Categories.delete": ([id]) => call("categories.delete", { id }),
    "Categories.addLeads": async ([leadIds, categoryId]) => {
      try {
        return await call("categories.addLeads", { leadIds, categoryId });
      } catch (e) {
        if (e instanceof WorkerError && e.code === "APP_ERROR" && /FOREIGN KEY constraint failed/iu.test(e.message)) {
          throw new CoreError("not_found", e.message);
        }
        throw e;
      }
    },
    "Categories.removeLeads": ([leadIds, categoryId]) => call("categories.removeLeads", { leadIds, categoryId }),
    "Categories.leadsPage": ([categoryId, afterId, limit]) => page("categories.leads", { categoryId }, afterId, limit),
  };
}

/** The keys this file answers; `RUL_PARITY` may list them once fixtures and the parity run are clean. */
export const W1_KEYS: readonly string[] = Object.keys(crmHandlers({ call: () => Promise.resolve(null) })).sort();
