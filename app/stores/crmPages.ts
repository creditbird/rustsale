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
import { MAX_BYIDS } from "./crmWorker";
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
