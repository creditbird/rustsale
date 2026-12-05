import { codeOf } from "./core";

/** What the Scraper screen shows next to "Trình duyệt:" and whether the failure is worth a toast. */
export interface RuntimeVerdict {
  label: string;
  /** True when the check itself broke (not just "the browser is not installed"). */
  toast: boolean;
}

/**
 * Reads the code `GoogleMaps.runtimeStatus()` failed with. `unavailable` is the normal answer of a machine
 * without the CloakBrowser sidecar: the jobs stay readable, so it is a quiet "chưa sẵn sàng". Any other code
 * (`internal`, `not_found`, ...) means the check itself went wrong and must not pass as "not installed".
 */
export function runtimeVerdict(e: unknown): RuntimeVerdict {
  if (codeOf(e) === "unavailable") return { label: "chưa sẵn sàng", toast: false };
  return { label: "không kiểm tra được", toast: true };
}

/** True when `GoogleMaps.runtimeStatus()` / `GoogleMapsMore.prepareRuntime()` says the browser is installed. */
export function isInstalled(status: unknown): boolean {
  return typeof status === "object" && status !== null && (status as { installed?: unknown }).installed === true;
}

/** An administrative area picked for the keyword deep scan; `canonical_path` is what the core scrapes. */
export interface PickedArea {
  geoname_id: number;
  name: string;
  canonical_path: string;
  /** The country the area belongs to: the job's `location` (v2 sends it with the districts). */
  country: string;
}

/** The core stops a keyword job with more districts than this (plan_initial_units). */
export const DISTRICT_LIMIT = 500;

/**
 * Adds `area` to the picked list, or removes it when it is already there. Areas of two countries do not mix:
 * a pick from another country starts a new list.
 */
export function toggleArea(list: PickedArea[], area: PickedArea): PickedArea[] {
  if (list.some((a) => a.geoname_id === area.geoname_id)) return list.filter((a) => a.geoname_id !== area.geoname_id);
  if (list.length > 0 && list[0].country !== area.country) return [area];
  return list.concat(area);
}

/** What the deep scan form must have before the core is asked; `null` when it is fine. */
export function validateAreas(list: PickedArea[]): string | null {
  if (list.length === 0) return "Chọn ít nhất một địa danh để quét.";
  if (list.length > DISTRICT_LIMIT) return `Tối đa ${DISTRICT_LIMIT} địa danh cho một job.`;
  return null;
}

export interface JobRequestInput {
  keyword: string;
  location: string;
  /** Keyword tab: scan the picked areas instead of one typed location. */
  areas: PickedArea[] | null;
  /** Grid tab: the checked box and step. */
  box: { bbox: [number, number, number, number]; step: number } | null;
  headless: boolean;
}

/**
 * The body of `GoogleMaps.createJob`. The headless flag is the form's switch, never fixed. A deep scan sends
 * `districts: canonical_path[]` with the country as `location` (v2 GoogleMapsScraper.svelte L344–368).
 */
export function jobRequest(i: JobRequestInput): Record<string, unknown> {
  const keyword = i.keyword.trim();
  if (i.box) {
    return { mode: "grid", keyword, location: i.location.trim() || undefined, bbox: i.box.bbox, step_km: i.box.step, headless: i.headless };
  }
  if (i.areas && i.areas.length > 0) {
    return { mode: "keyword", keyword, location: i.areas[0].country || undefined, districts: i.areas.map((a) => a.canonical_path), headless: i.headless };
  }
  return { mode: "keyword", keyword, location: i.location.trim() || undefined, headless: i.headless };
}
