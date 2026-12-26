import type { Page } from 'playwright-core';
import {
  isEmptyFeedMessage,
  inspectGoogleMapsPage,
  type GoogleMapsPageDiagnostics,
  type GoogleMapsPageState,
} from './googleMaps';
import { RuntimeFault, type ScrapeUnitBbox, type ScrapeUnitPayload } from './protocol';

export interface ScrapedPlace {
  place_id: string | null;
  canonical_url: string;
  place_url: string;
  name: string;
  phone: string | null;
  address: string | null;
  website: string | null;
  facebook: string | null;
  zalo: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface SearchListingResult {
  place_urls: string[];
  reached_end: boolean;
  raw_listing_count: number;
  subdivide_recommended: boolean;
}

export interface DirectPlacesResult {
  places: ScrapedPlace[];
  reached_end: boolean;
  raw_listing_count: number;
  subdivide_recommended: boolean;
}

export type ScrapeUnitResult = SearchListingResult | DirectPlacesResult | ScrapedPlace;

export interface ScrapeTimings {
  readyAttempts: number;
  readyDelayMs: number;
  slowRenderExtraAttempts: number;
  placeUnavailableAttempts: number;
  maxScrollAttempts: number;
  scrollDelayMs: number;
  detailDelayMs: number;
  navigationTimeoutMs: number;
}

interface ScrollInfo {
  height: number;
  is_end: boolean;
  place_count: number;
  feed_missing?: boolean;
  loading?: boolean;
  headings?: number;
  /** Feed text, only while it lists no place. */
  empty_text?: string;
}

interface RawPlaceCandidate {
  placeId: string | null;
  canonicalUrl: string;
  name: string;
  phone: string | null;
  address: string | null;
  website: string | null;
  facebook: string | null;
  zalo: string | null;
  latitude: number | null;
  longitude: number | null;
}

const DEFAULT_BASE_URL = 'https://www.google.com/maps';
const STABLE_FEED_OBSERVATIONS = 3;
const GRID_SATURATION_THRESHOLD = 55;

export const PRODUCTION_SCRAPE_TIMINGS: Readonly<ScrapeTimings> = {
  readyAttempts: 20,
  readyDelayMs: 500,
  slowRenderExtraAttempts: 20,
  placeUnavailableAttempts: 4,
  maxScrollAttempts: 30,
  scrollDelayMs: 800,
  detailDelayMs: 1200,
  navigationTimeoutMs: 30_000,
};

export const FIXTURE_SCRAPE_TIMINGS: Readonly<ScrapeTimings> = {
  readyAttempts: 3,
  readyDelayMs: 50,
  slowRenderExtraAttempts: 2,
  placeUnavailableAttempts: 2,
  maxScrollAttempts: 8,
  scrollDelayMs: 50,
  detailDelayMs: 0,
  navigationTimeoutMs: 15_000,
};

export function radiusToZoom(radiusMeters: number): number {
  if (!Number.isFinite(radiusMeters) || radiusMeters >= 10_000) return 12;
  if (radiusMeters >= 5_000) return 13;
  if (radiusMeters >= 2_500) return 14;
  if (radiusMeters >= 1_200) return 15;
  if (radiusMeters >= 600) return 16;
  if (radiusMeters >= 300) return 17;
  return 18;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function timingsForBaseUrl(baseUrl: string): ScrapeTimings {
  return isLoopbackUrl(baseUrl) ? { ...FIXTURE_SCRAPE_TIMINGS } : { ...PRODUCTION_SCRAPE_TIMINGS };
}

export function resolveGoogleMapsBaseUrl(payloadBaseUrl?: string): string {
  const candidate =
    payloadBaseUrl?.trim() || process.env.RUSTSALE_GMAPS_BASE_URL?.trim() || DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new RuntimeFault('invalid_input', `invalid Google Maps baseUrl: ${candidate}`, false);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new RuntimeFault('invalid_input', 'baseUrl must be credential-free HTTP(S)', false);
  }
  return candidate.replace(/\/+$/, '');
}

export function buildSearchUrl(baseUrl: string, keyword: string, location?: string | null): string {
  const trimmedKeyword = keyword.trim();
  const trimmedLocation = (location ?? '').trim();
  const query = trimmedLocation ? `${trimmedKeyword} ${trimmedLocation}` : trimmedKeyword;
  return `${baseUrl.replace(/\/+$/, '')}/search/${encodeURIComponent(query)}/?hl=en`;
}

export function buildSearchRegionUrl(
  baseUrl: string,
  keyword: string,
  lat: number,
  lng: number,
  zoom: number,
): string {
  return `${baseUrl.replace(/\/+$/, '')}/search/${encodeURIComponent(keyword.trim())}/@${lat.toFixed(6)},${lng.toFixed(6)},${zoom}z?hl=en`;
}

export function placeNavigationUrl(url: string): string {
  const trimmed = url.trim();
  if (trimmed.includes('hl=')) return trimmed;
  const separator = trimmed.includes('?') ? '&' : '?';
  return `${trimmed}${separator}hl=en`;
}

export function canonicalizePlaceUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!(trimmed.startsWith('https://') || trimmed.startsWith('http://'))) {
    return null;
  }
  const withoutFragment = trimmed.split('#')[0] ?? trimmed;
  const canonical = withoutFragment.split('?')[0] ?? withoutFragment;
  if (!canonical.includes('/maps/place/')) {
    return null;
  }
  return canonical.replace(/\/+$/, '');
}

export function placeIdFromUrl(url: string): string | null {
  const match = url.match(/!1s([^!]+)/);
  return cleanOptional(match?.[1] ?? null);
}

function markerNumber(url: string, marker: string): number | null {
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  const rest = url.slice(idx + marker.length);
  const match = rest.match(/^[+-]?\d+(?:\.\d+)?/);
  if (!match) return null;
  const parsed = Number.parseFloat(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

export function coordinatesFromUrl(url: string): {
  latitude: number | null;
  longitude: number | null;
} {
  const dataLat = markerNumber(url, '!3d');
  const dataLng = markerNumber(url, '!4d');
  if (dataLat !== null && dataLng !== null) {
    return { latitude: dataLat, longitude: dataLng };
  }
  const atMatch = url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (atMatch) {
    const vpLat = Number.parseFloat(atMatch[1]);
    const vpLng = Number.parseFloat(atMatch[2]);
    if (Number.isFinite(vpLat) && Number.isFinite(vpLng)) {
      return { latitude: vpLat, longitude: vpLng };
    }
  }
  return { latitude: dataLat, longitude: dataLng };
}

export function cleanOptional(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const stripped = value.replace(/[\uE000-\uF8FF]/g, '').trim();
  return stripped.length > 0 ? stripped : null;
}

function isSingleGlyph(token: string): boolean {
  const chars = Array.from(token);
  if (chars.length === 0) return false;
  const isCombining = (ch: string) => /[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]/.test(ch);
  if (isCombining(chars[0])) return chars.length === 1;
  return chars.slice(1).every(isCombining);
}

export function cleanPlaceName(value: string): string {
  const withoutGlyphs = value.replace(/[\uE000-\uF8FF]/g, '');
  const collapsed = withoutGlyphs.replace(/\s+/g, ' ').trim();
  const tokens = collapsed.split(' ').filter(Boolean);
  if (tokens.length < 4) return collapsed;
  const singleCount = tokens.filter(isSingleGlyph).length;
  if (singleCount * 4 <= tokens.length * 3) return collapsed;

  const isNamePunct = (ch: string) => /[.,·\-_'’]/.test(ch);
  const isCombining = (ch: string) => /[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]/.test(ch);
  let joined = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (i === 0) {
      joined += token;
      continue;
    }
    const prev = tokens[i - 1];
    const startsWithMark = isCombining(Array.from(token)[0] ?? '');
    const prevChars = Array.from(prev);
    const followsPunct = isSingleGlyph(prev) && isNamePunct(prevChars[prevChars.length - 1] ?? '');
    const attached = startsWithMark || (isSingleGlyph(prev) && isSingleGlyph(token)) || followsPunct;
    if (!attached) joined += ' ';
    joined += token;
  }
  return joined;
}

function extractBbox(raw: unknown): ScrapeUnitBbox | null {
  if (Array.isArray(raw) && raw.length === 4) {
    const nums = raw.map((v) => Number(v));
    if (nums.every((n) => Number.isFinite(n))) {
      return { lat_min: nums[0], lat_max: nums[1], lng_min: nums[2], lng_max: nums[3] };
    }
    return null;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const lat_min = Number(obj.lat_min ?? obj.min_lat);
    const lat_max = Number(obj.lat_max ?? obj.max_lat);
    const lng_min = Number(obj.lng_min ?? obj.min_lng);
    const lng_max = Number(obj.lng_max ?? obj.max_lng);
    if ([lat_min, lat_max, lng_min, lng_max].every((n) => Number.isFinite(n))) {
      return { lat_min, lat_max, lng_min, lng_max };
    }
  }
  return null;
}

export function resolveGridCellTarget(payload: ScrapeUnitPayload): {
  lat: number;
  lng: number;
  zoom: number;
} {
  const unit = payload.unitPayload ?? {};
  const bbox = extractBbox(unit.bbox) ?? extractBbox(payload.bbox);
  let lat = Number(unit.center_lat ?? unit.lat);
  let lng = Number(unit.center_lng ?? unit.lng);
  let radiusM = Number(unit.radius_m ?? unit.radiusM);

  if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && bbox) {
    lat = (bbox.lat_min + bbox.lat_max) / 2;
    lng = (bbox.lng_min + bbox.lng_max) / 2;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new RuntimeFault('invalid_input', 'grid unit payload is missing center coordinates or bbox', false);
  }

  const explicitZoom = Number(unit.zoom);
  if (Number.isFinite(explicitZoom) && explicitZoom >= 3 && explicitZoom <= 21) {
    return { lat, lng, zoom: Math.round(explicitZoom) };
  }

  if (!Number.isFinite(radiusM) || radiusM <= 0) {
    if (bbox) {
      const dLatM = Math.abs(bbox.lat_max - bbox.lat_min) * 111_000;
      const dLngM = Math.abs(bbox.lng_max - bbox.lng_min) * 111_000 * Math.cos((lat * Math.PI) / 180);
      radiusM = Math.hypot(dLatM / 2, dLngM / 2);
    } else {
      radiusM = 2500;
    }
  }

  return { lat, lng, zoom: radiusToZoom(radiusM) };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

const DIAG_PREFIX = '[cloak-runtime] [gmaps-diag]';
// Upper bound on diagnostic lines per readiness wait (state changes + the final line).
const DIAG_MAX_LINES_PER_WAIT = 10;

/**
 * RS #587 B1: the Rul worker keeps only the first ~1000 bytes of the sidecar's stderr
 * (used as last_error_message when the sidecar crashes) and forwards none of it, so
 * unconditional diagnostics both go nowhere and push a crash reason out of that
 * window. They are therefore opt-in (RSALE_GMAPS_DIAG=1, for local runs); the
 * production evidence travels in the message of the feed_not_found fault instead.
 */
export function gmapsDiagEnabled(): boolean {
  return process.env.RSALE_GMAPS_DIAG === '1';
}

/** Opt-in: one JSON line on stderr. Only counters, enums and timings; no page text, URL or keyword. */
export function logGmapsDiag(fields: Record<string, unknown>): void {
  if (!gmapsDiagEnabled()) return;
  console.error(`${DIAG_PREFIX} ${JSON.stringify(fields)}`);
}

/**
 * Compact `key=value` summary appended to a fault message so it lands in the job's
 * last_error_message. Numbers and enum codes only (no URL, keyword or page text);
 * kept well under 500 bytes.
 */
export function formatDiagSummary(fields: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) continue;
    const text = String(value).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
    parts.push(`${key}=${text}`);
  }
  return `(diag ${parts.join(' ')})`;
}

type HealthProbe = Awaited<ReturnType<typeof inspectGoogleMapsPage>>;

export interface WaitForPageHealthOptions {
  /** When true, return an exhausted `place_not_loaded` probe so the caller can reload once. */
  allowPlaceNotLoaded?: boolean;
}

export async function waitForPageHealth(
  page: Page,
  timings: ScrapeTimings,
  inspectFn: typeof inspectGoogleMapsPage = inspectGoogleMapsPage,
  options: WaitForPageHealthOptions = {},
): Promise<HealthProbe> {
  const blankLimit = Math.max(1, timings.readyAttempts);
  const placeUnavailableLimit = Math.max(1, timings.placeUnavailableAttempts);
  const totalAttempts = blankLimit + Math.max(0, timings.slowRenderExtraAttempts);
  let placeUnavailableSeen = 0;
  let emptyOrSingleSeen = 0;
  let emptyResultsSeen = 0;
  const startedAt = Date.now();
  let polls = 0;
  let lastState: GoogleMapsPageState | null = null;
  let diagLines = 0;

  const trace = (outcome: string, health: HealthProbe | null, final: boolean): void => {
    if (!final && diagLines >= DIAG_MAX_LINES_PER_WAIT - 1) return;
    diagLines += 1;
    logGmapsDiag({
      phase: 'ready_probe',
      outcome,
      state: health?.state ?? null,
      reason: health?.reason ?? null,
      ...(health?.diag ?? {}),
      polls,
      waitedMs: Date.now() - startedAt,
      totalAttempts,
      readyDelayMs: timings.readyDelayMs,
    });
  };

  for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
    const health = await inspectFn(page);
    polls += 1;
    if (health.state !== lastState) {
      lastState = health.state;
      trace('state_change', health, false);
    }
    if (health.state !== 'empty_results') emptyResultsSeen = 0;
    if (health.state === 'empty_results') {
      // RS #640: one look is not enough, the feed may still be on its way.
      emptyResultsSeen += 1;
      if (emptyResultsSeen >= STABLE_FEED_OBSERVATIONS) {
        trace('settled', health, true);
        return health;
      }
      if (attempt + 1 >= totalAttempts) {
        trace('feed_not_found', health, true);
        const summary = formatDiagSummary({
          state: 'feed_not_found',
          reason: 'empty_copy_not_stable',
          urlKind: health.diag?.urlKind,
          polls,
          waitedMs: Date.now() - startedAt,
        });
        throw new RuntimeFault(
          'feed_not_found',
          `Google Maps empty-result message did not stay on the search page ${summary}`,
          true,
        );
      }
    } else if (health.state === 'empty_or_single_result') {
      // RS #551: the search shell can be visible before the feed mounts. A single
      // place card with data rows settles after a few observations.
      emptyOrSingleSeen += 1;
      const settleLimit = health.hasPlaceDetail ? placeUnavailableLimit : totalAttempts;
      if (emptyOrSingleSeen >= settleLimit || attempt + 1 >= totalAttempts) {
        trace('settled', health, true);
        return health;
      }
      placeUnavailableSeen = 0;
    } else if (health.state === 'place_unavailable') {
      emptyOrSingleSeen = 0;
      placeUnavailableSeen += 1;
      if (placeUnavailableSeen >= placeUnavailableLimit || attempt + 1 >= totalAttempts) {
        trace('settled', health, true);
        return health;
      }
    } else if (
      health.state === 'blank_page' ||
      health.state === 'selector_changed' ||
      health.state === 'feed_not_found' ||
      health.state === 'place_not_loaded'
    ) {
      placeUnavailableSeen = 0;
      emptyOrSingleSeen = 0;
      const limit = health.state === 'blank_page' ? blankLimit : totalAttempts;
      if (attempt + 1 >= limit) {
        trace(health.state, health, true);
        if (health.state === 'blank_page') {
          throw new RuntimeFault(
            'transient_network',
            'Google Maps rendered a blank page after navigation',
            true,
          );
        }
        if (health.state === 'place_not_loaded') {
          if (options.allowPlaceNotLoaded) {
            return health;
          }
          // RS #682: the /maps/place/ panel never rendered even after reloading.
          const summary = formatDiagSummary({
            state: health.state,
            reason: health.reason,
            urlKind: health.diag?.urlKind,
            feeds: health.diag?.feeds,
            placeLinks: health.diag?.placeLinks,
            headings: health.diag?.headings,
            polls,
            waitedMs: Date.now() - startedAt,
          });
          throw new RuntimeFault(
            'transient_network',
            `Google Maps place page did not load ${summary}`,
            true,
          );
        }
        if (health.state === 'feed_not_found') {
          // RS #587: not a verified 0-result page. Retryable: the page may simply not
          // have rendered its results.
          const summary = formatDiagSummary({
            state: health.state,
            reason: health.reason,
            urlKind: health.diag?.urlKind,
            feeds: health.diag?.feeds,
            placeLinks: health.diag?.placeLinks,
            headings: health.diag?.headings,
            polls,
            waitedMs: Date.now() - startedAt,
          });
          throw new RuntimeFault(
            'feed_not_found',
            `Google Maps search page rendered no result feed and no recognisable empty-result message ${summary}`,
            true,
          );
        }
        throw new RuntimeFault(
          'selector_changed',
          'Google Maps page did not expose a known result or place selector',
          false,
        );
      }
    } else {
      trace('settled', health, true);
      return health;
    }
    await sleep(timings.readyDelayMs);
  }

  trace('exhausted', null, true);
  throw new RuntimeFault('selector_changed', 'Google Maps readiness probe exhausted', false);
}

// RS #682: Maps occasionally reaches /maps/place/… without rendering the place panel
// within the readiness window. Reload the place URL once through `navigateFn` before
// raising a retryable transient_network fault, so an unloaded page is not misclassified
// as selector_changed.
async function waitForPageHealthWithPlaceReload(
  page: Page,
  timings: ScrapeTimings,
  navigateFn: (url: string, timeoutMs: number) => Promise<{ url: string; title: string }>,
  inspectFn: typeof inspectGoogleMapsPage,
  fallbackUrl: string,
  afterReloadDelayMs: number,
): Promise<HealthProbe> {
  const first = await waitForPageHealth(page, timings, inspectFn, {
    allowPlaceNotLoaded: true,
  });
  if (first.state !== 'place_not_loaded') {
    return first;
  }
  const reloadTarget = placeNavigationUrl(first.url || fallbackUrl);
  logGmapsDiag({
    phase: 'place_reload',
    outcome: 'reloading',
    urlKind: first.diag?.urlKind ?? 'place',
  });
  await navigateFn(reloadTarget, timings.navigationTimeoutMs);
  await sleep(afterReloadDelayMs);
  return waitForPageHealth(page, timings, inspectFn);
}

function faultForBlockedState(
  state: 'captcha' | 'consent_required' | 'rate_limited',
  url: string,
  context: 'search' | 'place',
): RuntimeFault {
  if (state === 'captcha') {
    return new RuntimeFault(
      'captcha',
      context === 'place'
        ? `Google Maps blocked the place detail page (${url})`
        : `Google Maps requested CAPTCHA verification (${url})`,
      false,
      url,
    );
  }
  if (state === 'consent_required') {
    return new RuntimeFault(
      'consent_required',
      context === 'place'
        ? `Google Maps requires consent before loading place detail (${url})`
        : `Google Maps requires cookie consent before continuing (${url})`,
      false,
      url,
    );
  }
  return new RuntimeFault(
    'rate_limited',
    context === 'place'
      ? `Google Maps rate limited the place detail page (${url})`
      : `Google Maps rate limited the search page (${url})`,
    true,
    url,
  );
}

async function scrollFeed(
  page: Page,
  timings: ScrapeTimings,
): Promise<{ reached_end: boolean; observed_count: number }> {
  let lastHeight = -1;
  let lastCount = -1;
  let stableObservations = 0;
  let reachedEnd = false;
  let observedCount = 0;

  const attempts = Math.max(1, timings.maxScrollAttempts);
  // RS #585: the feed can be re-rendered (unmounted for a moment) right after the
  // readiness probe. Give it the same window the probe used before calling it drift.
  const missingLimit = Math.max(1, timings.readyAttempts + Math.max(0, timings.slowRenderExtraAttempts));
  let missingObservations = 0;
  // RS #587: a mounted feed with no place link yet is a skeleton, not an empty result
  // (a real empty result has no feed). Wait for listings for the same window before
  // concluding, instead of counting three stable empty observations as "end of list".
  let emptyFeedObservations = 0;
  let emptyCopyObservations = 0;
  let headings = 0;
  const startedAt = Date.now();
  let scrolls = 0;
  const traceFeed = (outcome: string): void =>
    logGmapsDiag({
      phase: 'feed_scroll',
      outcome,
      placeCount: observedCount,
      scrolls,
      missingPolls: missingObservations,
      emptyFeedPolls: emptyFeedObservations,
      reachedEnd,
      waitedMs: Date.now() - startedAt,
    });
  for (let i = 0; i < attempts; i += 1) {
    const info = await page.evaluate((): ScrollInfo => {
      const feed = document.querySelector('div[role="feed"]');
      if (feed) {
        feed.scrollTop = feed.scrollHeight;
        const text = feed.textContent || '';
        const isEnd =
          text.includes("You've reached the end of the list.") ||
          text.includes('kết thúc danh sách') ||
          text.includes('reached the end');
        const placeCount = feed.querySelectorAll('a[href*="/maps/place/"]').length;
        return {
          height: Math.max(0, Math.floor(feed.scrollHeight)),
          is_end: isEnd || placeCount >= 120,
          place_count: placeCount,
          loading: Boolean(feed.querySelector('[role="progressbar"], [aria-busy="true"]')),
          // RS #638: a feed that holds cards is never read as a message.
          empty_text:
            placeCount === 0 && !feed.querySelector('[role="article"], a[href], img')
              ? text.slice(0, 2000)
              : '',
          headings: document.querySelectorAll('h1').length,
        };
      }
      window.scrollBy(0, 1500);
      return {
        height: Math.max(0, Math.floor(document.body?.scrollHeight || 0)),
        is_end: false,
        place_count: document.querySelectorAll('a[href*="/maps/place/"]').length,
        feed_missing: true,
      };
    });

    if (info.feed_missing) {
      missingObservations += 1;
      if (missingObservations < missingLimit) {
        await sleep(timings.readyDelayMs);
        // The feed-missing probe does not consume a scroll attempt.
        i -= 1;
        continue;
      }
      traceFeed('feed_missing');
      throw new RuntimeFault(
        'selector_changed',
        'Google Maps result feed is missing after the page reported ready',
        false,
      );
    }

    if (info.place_count === 0 && observedCount === 0) {
      emptyFeedObservations += 1;
      headings = info.headings ?? 0;
      // RS #631 N2: a feed that says it has no results, and is not loading, is a real 0.
      // Ask for the same repeated observations as a stable list before believing it.
      emptyCopyObservations =
        !info.loading && isEmptyFeedMessage(info.empty_text ?? '') ? emptyCopyObservations + 1 : 0;
      if (emptyCopyObservations >= STABLE_FEED_OBSERVATIONS) {
        reachedEnd = true;
        traceFeed('feed_empty_copy');
        break;
      }
      if (emptyFeedObservations < missingLimit) {
        await sleep(timings.readyDelayMs);
        // Waiting for the first listing does not consume a scroll attempt.
        i -= 1;
        continue;
      }
      traceFeed('feed_empty');
      const summary = formatDiagSummary({
        state: 'feed_not_found',
        reason: 'feed_mounted_without_places',
        urlKind: 'search',
        feeds: 1,
        placeLinks: 0,
        headings,
        polls: emptyFeedObservations,
        waitedMs: Date.now() - startedAt,
      });
      throw new RuntimeFault(
        'feed_not_found',
        `Google Maps result feed mounted but never listed a place ${summary}`,
        true,
      );
    }

    scrolls += 1;
    observedCount = Math.max(observedCount, info.place_count);
    if (info.is_end) {
      reachedEnd = true;
      break;
    }

    if (info.loading) {
      lastHeight = info.height;
      lastCount = info.place_count;
      stableObservations = 0;
    } else if (lastHeight === info.height && lastCount === info.place_count) {
      stableObservations += 1;
      if (stableObservations >= STABLE_FEED_OBSERVATIONS) {
        reachedEnd = true;
        break;
      }
    } else {
      lastHeight = info.height;
      lastCount = info.place_count;
      stableObservations = 0;
    }

    await sleep(timings.scrollDelayMs);
  }

  traceFeed(reachedEnd ? 'end_of_list' : 'scroll_limit');
  return { reached_end: reachedEnd, observed_count: observedCount };
}

async function collectPlaceUrls(
  page: Page,
): Promise<{ urls: string[]; partialMatch: boolean }> {
  const { rawUrls, partialMatch } = await page.evaluate(() => {
    // RS #677: places listed after this notice do not match the query. A result
    // card that merely contains the phrase is not the notice.
    const notice = Array.from(document.querySelectorAll('[role="main"] *')).find(
      (element) =>
        element.childElementCount === 0 &&
        ['Partial match', 'Kết quả khớp một phần'].includes(
          (element.textContent ?? '').trim().normalize('NFC'),
        ) &&
        !element.closest('[role="article"]'),
    );
    return {
      partialMatch: notice !== undefined,
      rawUrls: Array.from(document.querySelectorAll('a[href*="/maps/place/"]'))
        .filter(
          (anchor) =>
            !notice ||
            // 2 = Node.DOCUMENT_POSITION_PRECEDING: the card comes before the notice.
            (notice.compareDocumentPosition(anchor) & 2) !== 0,
        )
        .map((anchor) => (anchor as HTMLAnchorElement).href)
        .filter((href): href is string => typeof href === 'string' && href.length > 0),
    };
  });
  const seen = new Set<string>();
  const canonicals: string[] = [];
  for (const raw of rawUrls) {
    const canonical = canonicalizePlaceUrl(raw);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      canonicals.push(canonical);
    }
  }
  canonicals.sort();
  return { urls: canonicals, partialMatch };
}

export async function extractCurrentPlace(page: Page): Promise<ScrapedPlace> {
  const raw = await page.evaluate((): RawPlaceCandidate => {
    const text = (element: Element | null) => element?.textContent?.trim() || '';
    // RS #551: a single result can render inline on a /maps/search/ URL. Fall
    // back to the page's own canonical/og:url, then its first place link.
    const locationUrl = window.location.href;
    const placeUrlCandidates = [
      document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? '',
      document.querySelector('meta[property="og:url"]')?.getAttribute('content') ?? '',
      (document.querySelector('a[href*="/maps/place/"]') as HTMLAnchorElement | null)?.href ?? '',
    ];
    const canonicalUrl = locationUrl.includes('/maps/place/')
      ? locationUrl
      : (placeUrlCandidates.find((candidate) => candidate.includes('/maps/place/')) ?? locationUrl);
    const name = text(document.querySelector('[role="main"] h1') ?? document.querySelector('h1'));

    const phoneItem = document.querySelector('[data-item-id^="phone:tel:"]');
    const telLink = document.querySelector('a[href^="tel:"]');
    let phone =
      phoneItem?.getAttribute('data-item-id')?.replace('phone:tel:', '').trim() ||
      telLink?.getAttribute('href')?.replace('tel:', '').trim() ||
      '';
    if (!phone) {
      for (const element of Array.from(
        document.querySelectorAll('button[aria-label], a[aria-label]'),
      )) {
        const label = (element.getAttribute('aria-label') || '').trim();
        const labelMatch = label.match(/^(?:phone|điện thoại)\s*:\s*(.+)$/i);
        if (!labelMatch) continue;
        const candidate = labelMatch[1].trim();
        if (/^(?:\+84|0)\d{8,11}$/.test(candidate.replace(/[\s.-]/g, ''))) {
          phone = candidate;
          break;
        }
      }
    }

    const addressItem = document.querySelector('[data-item-id="address"]');
    const addressLabel = (addressItem?.getAttribute('aria-label') || '')
      .replace(/^\s*(?:address|địa chỉ)\s*:\s*/i, '')
      .trim();
    const address =
      addressLabel || text(addressItem).replace(/[\uE000-\uF8FF]/g, '').trim();

    const authority = document.querySelector('[data-item-id="authority"]');
    const website = authority?.getAttribute('href') || text(authority);

    let facebook = '';
    let zalo = '';
    for (const link of Array.from(document.querySelectorAll('a[href]'))) {
      const href = link.getAttribute('href') || '';
      if (!facebook && href.includes('facebook.com')) facebook = href;
      if (!zalo && href.includes('zalo.me')) zalo = href;
    }

    const dataLat = canonicalUrl.match(/!3d(-?\d+(?:\.\d+)?)/);
    const dataLng = canonicalUrl.match(/!4d(-?\d+(?:\.\d+)?)/);
    const vpMatch = canonicalUrl.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    const latStr = dataLat?.[1] ?? vpMatch?.[1];
    const lngStr = dataLng?.[1] ?? vpMatch?.[2];
    const placeIdMatch = canonicalUrl.match(/!1s([^!]+)/);

    return {
      placeId: placeIdMatch?.[1] || null,
      canonicalUrl,
      name,
      phone: phone || null,
      address: address || null,
      website: website || null,
      facebook: facebook || null,
      zalo: zalo || null,
      latitude: latStr !== undefined ? Number.parseFloat(latStr) : null,
      longitude: lngStr !== undefined ? Number.parseFloat(lngStr) : null,
    };
  });

  const name = cleanPlaceName(raw.name || '');
  if (!name) {
    throw new RuntimeFault(
      'place_unavailable',
      'Google Maps place no longer exists (the page has no place name)',
      false,
    );
  }
  const canonicalUrl = canonicalizePlaceUrl(raw.canonicalUrl);
  if (!canonicalUrl) {
    throw new RuntimeFault(
      'invalid_response',
      'Google Maps place detail omitted a valid canonical URL',
      false,
    );
  }
  const urlCoords = coordinatesFromUrl(canonicalUrl);
  const latitude =
    typeof raw.latitude === 'number' && Number.isFinite(raw.latitude)
      ? raw.latitude
      : urlCoords.latitude;
  const longitude =
    typeof raw.longitude === 'number' && Number.isFinite(raw.longitude)
      ? raw.longitude
      : urlCoords.longitude;

  return {
    place_id: cleanOptional(raw.placeId) ?? placeIdFromUrl(canonicalUrl),
    canonical_url: canonicalUrl,
    place_url: canonicalUrl,
    name,
    phone: cleanOptional(raw.phone),
    address: cleanOptional(raw.address),
    website: cleanOptional(raw.website),
    facebook: cleanOptional(raw.facebook),
    zalo: cleanOptional(raw.zalo),
    latitude,
    longitude,
  };
}

async function extractSinglePlaceOrNull(page: Page): Promise<ScrapedPlace | null> {
  try {
    return await extractCurrentPlace(page);
  } catch (error) {
    // A page without a usable place name or URL has nothing to extract.
    if (
      error instanceof RuntimeFault &&
      (error.kind === 'place_unavailable' || error.kind === 'invalid_response')
    ) {
      return null;
    }
    throw error;
  }
}

// RS #680: Maps renders the card on the search URL a few seconds before it rewrites the
// URL to /maps/place/…, and until then the page holds no place URL at all. Keep reading
// for as long as the readiness probe is allowed to wait.
async function waitForSinglePlace(page: Page, timings: ScrapeTimings): Promise<ScrapedPlace | null> {
  const attempts = timings.readyAttempts + timings.slowRenderExtraAttempts;
  for (let attempt = 1; ; attempt += 1) {
    const place = await extractSinglePlaceOrNull(page);
    if (place || attempt >= attempts) {
      return place;
    }
    await sleep(timings.readyDelayMs);
  }
}

export async function scrapeUnitOnPage(
  page: Page,
  payload: ScrapeUnitPayload,
  navigateFn: (url: string, timeoutMs: number) => Promise<{ url: string; title: string }>,
  inspectFn: typeof inspectGoogleMapsPage = inspectGoogleMapsPage,
): Promise<ScrapeUnitResult> {
  const unitType = (payload.unitType || '').trim();
  if (!unitType) {
    throw new RuntimeFault('invalid_input', 'unitType is required', false);
  }

  const baseUrl = resolveGoogleMapsBaseUrl(payload.baseUrl);
  const timings = timingsForBaseUrl(baseUrl);
  const unitPayload = payload.unitPayload ?? {};

  if (unitType === 'place') {
    const rawPlaceUrl =
      (typeof unitPayload.place_url === 'string' && unitPayload.place_url) ||
      (typeof unitPayload.placeUrl === 'string' && unitPayload.placeUrl) ||
      (typeof unitPayload.url === 'string' && unitPayload.url) ||
      '';
    if (!rawPlaceUrl.trim()) {
      throw new RuntimeFault('invalid_input', 'place unit payload omitted place_url', false);
    }
    const placeTimings = isLoopbackUrl(rawPlaceUrl)
      ? { ...FIXTURE_SCRAPE_TIMINGS }
      : timings;
    await navigateFn(placeNavigationUrl(rawPlaceUrl), placeTimings.navigationTimeoutMs);
    await sleep(placeTimings.detailDelayMs);
    const health = await waitForPageHealthWithPlaceReload(
      page,
      placeTimings,
      navigateFn,
      inspectFn,
      rawPlaceUrl,
      placeTimings.detailDelayMs,
    );
    if (
      health.state === 'captcha' ||
      health.state === 'consent_required' ||
      health.state === 'rate_limited'
    ) {
      throw faultForBlockedState(health.state, health.url || rawPlaceUrl, 'place');
    }
    if (health.state === 'place_unavailable' || health.state === 'empty_results') {
      throw new RuntimeFault(
        'place_unavailable',
        `Google Maps place no longer exists on ${rawPlaceUrl}`,
        false,
      );
    }
    // RS #551 B1: a place unit only accepts the feed-less verdict when a real place
    // card (hasPlaceDetail) backs it; otherwise it is DOM drift.
    if (
      health.state !== 'ready' &&
      !(health.state === 'empty_or_single_result' && health.hasPlaceDetail)
    ) {
      throw new RuntimeFault(
        'selector_changed',
        `Google Maps place detail page did not become ready (state=${health.state})`,
        false,
      );
    }
    return extractCurrentPlace(page);
  }

  const keyword = (payload.keyword ?? '').trim();
  if (!keyword) {
    throw new RuntimeFault('invalid_input', 'keyword is required for search unit', false);
  }

  let searchUrl: string;
  let isGridUnit = false;

  if (unitType === 'grid_cell' || unitType === 'grid') {
    isGridUnit = true;
    const { lat, lng, zoom } = resolveGridCellTarget(payload);
    searchUrl = buildSearchRegionUrl(baseUrl, keyword, lat, lng, zoom);
  } else if (unitType === 'keyword_search' || unitType === 'keyword' || unitType === 'district') {
    const unitLocation =
      typeof unitPayload.location === 'string' && unitPayload.location.trim()
        ? unitPayload.location.trim()
        : payload.location ?? undefined;
    searchUrl = buildSearchUrl(baseUrl, keyword, unitLocation);
  } else {
    throw new RuntimeFault('invalid_input', `unsupported scrape unitType: ${unitType}`, false);
  }

  await navigateFn(searchUrl, timings.navigationTimeoutMs);
  const health = await waitForPageHealthWithPlaceReload(
    page,
    timings,
    navigateFn,
    inspectFn,
    searchUrl,
    0,
  );

  if (
    health.state === 'captcha' ||
    health.state === 'consent_required' ||
    health.state === 'rate_limited'
  ) {
    throw faultForBlockedState(health.state, health.url || searchUrl, 'search');
  }

  // RS #640: a search that landed on a place URL is 0 results only on a strict message.
  if (health.state === 'place_unavailable' && health.reason !== 'empty_message_on_place_url') {
    throw new RuntimeFault(
      'feed_not_found',
      'Google Maps opened a place page without a place or an empty-result message',
      true,
    );
  }
  if (health.state === 'empty_results' || health.state === 'place_unavailable') {
    return {
      place_urls: [],
      reached_end: true,
      raw_listing_count: 0,
      subdivide_recommended: false,
    };
  }

  if (health.state === 'empty_or_single_result' && !health.url.includes('/maps/place/')) {
    // RS #551: no feed, one place rendered inline. Not a DOM change.
    // RS #631: without a readable card there is no evidence of 0 results. The message
    // stays fixed: it lands in the job's last_error_message.
    const place = health.hasPlaceDetail ? await waitForSinglePlace(page, timings) : null;
    if (!place) {
      throw new RuntimeFault(
        'invalid_response',
        'Google Maps showed a single place card that could not be read',
        true,
      );
    }
    if (!isGridUnit) {
      return {
        places: [place],
        reached_end: true,
        raw_listing_count: 1,
        subdivide_recommended: false,
      };
    }
    return {
      place_urls: [place.canonical_url],
      reached_end: true,
      raw_listing_count: 1,
      subdivide_recommended: false,
    };
  }

  if (health.url.includes('/maps/place/') || searchUrl.includes('/maps/place/')) {
    if (!isGridUnit) {
      const place = await extractCurrentPlace(page);
      return {
        places: [place],
        reached_end: true,
        raw_listing_count: 1,
        subdivide_recommended: false,
      };
    }
    const canonical = canonicalizePlaceUrl(health.url) ?? canonicalizePlaceUrl(searchUrl);
    if (!canonical) {
      throw new RuntimeFault(
        'invalid_response',
        'Google Maps redirected to a place without a usable canonical URL',
        false,
      );
    }
    return {
      place_urls: [canonical],
      reached_end: true,
      raw_listing_count: 1,
      subdivide_recommended: false,
    };
  }

  const { reached_end, observed_count } = await scrollFeed(page, timings);
  const { urls: placeUrls, partialMatch } = await collectPlaceUrls(page);
  // The feed count includes the skipped places.
  const rawCount = partialMatch ? placeUrls.length : Math.max(observed_count, placeUrls.length);
  logGmapsDiag({
    phase: 'unit_result',
    outcome: 'listing',
    placeUrls: placeUrls.length,
    observedCount: observed_count,
    reachedEnd: reached_end,
    gridUnit: isGridUnit,
  });
  // After a partial-match notice there is nothing more to find, however far the feed scrolls.
  const listingComplete = reached_end || partialMatch;
  const subdivideRecommended =
    isGridUnit && (!listingComplete || placeUrls.length >= GRID_SATURATION_THRESHOLD);

  return {
    place_urls: placeUrls,
    reached_end: listingComplete,
    raw_listing_count: rawCount,
    subdivide_recommended: subdivideRecommended,
  };
}
