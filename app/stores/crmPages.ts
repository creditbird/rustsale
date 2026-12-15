/**
 * RS-V4 P2 W1-pages (#171): the page reads of the Khách hàng, Giao dịch and Danh mục screens.
 *
 * Each function asks the worker for ONE page (`Module.*Page` / `Deals.page` / `Leads.byIds`, see `crmWorker.ts`) when
 * the worker answers that command (`viaPort`). Otherwise (macOS and Windows until the worker ships there, a worker that
 * did not start, a binary without the op) it reads the legacy all-rows command once and cuts the page here, so the
 * screens have one code path and the same answers on both cores. The legacy fallback is the only place left that
 * reads "all rows"; it goes away with the native core.
 */
import { Categories, Deals, LeadsMore } from "./coreBridge";
import { viaPort } from "./coreRoute";
import { MAX_BYIDS, MAX_ID_PAGE } from "./crmWorker";
import { type IdPage, PAGE, cutPage } from "./pageCut";

export { PAGE, readPages, type IdPage } from "./pageCut";

interface Category { id: number; name: string }
interface HasId { id: number }
interface DealRow extends HasId { lead_id: number }

/** One page of categories (id order). */
export async function categoriesPage(after: number | null = null, limit: number = PAGE): Promise<IdPage<Category>> {
  const viaWorker = viaPort("Categories.listPage", [after ?? undefined, limit]);
  if (viaWorker !== null) return (await viaWorker) as IdPage<Category>;
  return cutPage((await Categories.list()) as Category[], after, limit);
}

/** One page of the leads of a category (lead id order). */
export async function categoryLeadsPage<T extends HasId>(categoryId: number, after: number | null = null, limit: number = PAGE): Promise<IdPage<T>> {
  const viaWorker = viaPort("Categories.leadsPage", [categoryId, after ?? undefined, limit]);
  if (viaWorker !== null) return (await viaWorker) as IdPage<T>;
  return cutPage((await Categories.leads(categoryId)) as T[], after, limit);
}

/** One page of deals (deal id order), all of them or only one lead's. */
export async function dealsPage<T extends DealRow>(leadId: number | null = null, after: number | null = null, limit: number = PAGE): Promise<IdPage<T>> {
  const viaWorker = viaPort("Deals.page", [leadId, after, limit]);
  if (viaWorker !== null) return (await viaWorker) as IdPage<T>;
  const rows = (await Deals.list()) as T[];
  return cutPage(leadId === null ? rows : rows.filter((d) => d.lead_id === leadId), after, limit);
}

/** The first `limit` activities of a lead (the lead panel shows a handful, never the whole history). */
export async function leadActivities<T>(leadId: number, limit: number): Promise<T[]> {
  const viaWorker = viaPort("LeadsMore.activitiesPage", [leadId, undefined, limit]);
  if (viaWorker !== null) return ((await viaWorker) as IdPage<T>).items;
  return ((await LeadsMore.activities(leadId)) as T[]).slice(0, limit);
}

/** The leads with these ids (a deals page needs the names of its leads). Missing ids are left out. */
export async function leadsByIds<T extends HasId>(ids: readonly number[]): Promise<T[]> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  const out: T[] = [];
  for (let i = 0; i < wanted.length; i += MAX_BYIDS) {
    const chunk = wanted.slice(i, i + MAX_BYIDS);
    const viaWorker = viaPort("Leads.byIds", [chunk]);
    if (viaWorker === null) {
      const all = (await LeadsMore.list()) as T[];
      const set = new Set(wanted);
      return all.filter((l) => set.has(l.id));
    }
    out.push(...((await viaWorker) as { items: T[] }).items);
  }
  return out;
}

/** Most pages a screen that needs the whole list (the dashboard totals, an outreach selection) follows. */
const WHOLE_LIST_PAGES = 100;

/**
 * Follows the cursor of a worker page read to its end (at most `WHOLE_LIST_PAGES` pages). `first` is the first page
 * already asked for; `next` asks for the page after a cursor and answers `null` when the worker stopped answering it.
 */
async function followWorkerPages<T>(first: Promise<unknown>, next: (cursor: number) => Promise<unknown> | null): Promise<T[]> {
  const items: T[] = [];
  let page = (await first) as IdPage<T>;
  for (let i = 0; i < WHOLE_LIST_PAGES; i += 1) {
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    const more = next(page.nextCursor);
    if (more === null) throw new Error("the worker stopped answering the page read");
    page = (await more) as IdPage<T>;
  }
  return items;
}

/** Every lead for the dashboard totals: worker pages, or the one legacy all-rows read when the worker does not answer. */
export async function allLeadsForDashboard<T>(): Promise<T[]> {
  const first = viaPort("LeadsMore.listPage", [undefined, PAGE]);
  if (first === null) return (await LeadsMore.list()) as T[];
  return followWorkerPages<T>(first, (cursor) => viaPort("LeadsMore.listPage", [cursor, PAGE]));
}

/** Every deal for the dashboard totals (same rule as `allLeadsForDashboard`). */
export async function allDealsForDashboard<T>(): Promise<T[]> {
  const first = viaPort("Deals.listPage", [undefined, PAGE]);
  if (first === null) return (await Deals.list()) as T[];
  return followWorkerPages<T>(first, (cursor) => viaPort("Deals.listPage", [cursor, PAGE]));
}

/**
 * The ids of every lead matching an outreach filter, minus `excluded`: the worker answers them in pages (`beforeId`
 * cursor); the legacy core answers them in one read.
 */
export async function outreachLeadIds(filters: unknown, excluded: readonly number[]): Promise<number[]> {
  const first = viaPort("LeadsMore.outreachIdsPage", [filters, excluded, undefined, MAX_ID_PAGE]);
  if (first === null) return (await LeadsMore.outreachIds(filters, excluded)) as number[];
  return followWorkerPages<number>(first, (cursor) => viaPort("LeadsMore.outreachIdsPage", [filters, excluded, cursor, MAX_ID_PAGE]));
}
