/**
 * GeoNames country archive download over the TSX `fetch` (RS-V4 P2 NET-1, #186).
 *
 * Ports the download half of `AdministrativeCatalogService::load_country`
 * (crates/rustsale-core/src/administrative_catalog/service.rs): same two URLs, same 128 MiB limit
 * on each compressed archive, no redirects, https and `download.geonames.org` only.
 *
 * Unzipping, parsing and writing the catalog stay on the Rust side, and no worker op takes the
 * bytes yet (P2-3 / W7), so nothing in the app calls `loadCountryViaFetch` today: the app's loader
 * (netDefaults.ts) still uses the native command. When the op exists, a `CountryArchiveSink` for it
 * is the only thing to write.
 *
 * Pure module (no "rustsale/native").
 */

import { type FetchFn, NetError, guardedFetch } from "./netGuard";

export const GEONAMES_HOST = "download.geonames.org";
const DUMP_BASE = `https://${GEONAMES_HOST}/export/dump`;
export const ADMIN5_ARCHIVE_URL = `${DUMP_BASE}/adminCode5.zip`;
export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface CountryArchives {
  countryCode: string;
  sourceUrl: string;
  country: Uint8Array;
  admin5: Uint8Array;
}

/** Takes the downloaded archives and resolves the country's new status (a worker op, later). */
export interface CountryArchiveSink<Status> {
  replace(archives: CountryArchives): Promise<Status>;
}

/** The two-letter code in upper case; throws invalid_request for anything else. */
export function normalizeCountryCode(code: string): string {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) {
    throw new NetError("invalid_request", `country code '${code}' is not two letters`, "Mã quốc gia phải gồm 2 chữ cái.");
  }
  return c;
}

export function countryArchiveUrl(code: string): string {
  return `${DUMP_BASE}/${normalizeCountryCode(code)}.zip`;
}

function tooLarge(limit: number): NetError {
  return new NetError("invalid_request", `GeoNames archive exceeds the ${limit} byte limit`, "Tệp dữ liệu quá lớn nên không tải về.");
}

/** One archive, checked: HTTP 2xx, within `limit` (by header when sent, and by bytes), and a zip. */
export async function downloadArchive(fetchFn: FetchFn, url: string, limit: number = MAX_ARCHIVE_BYTES): Promise<Uint8Array> {
  const res = await guardedFetch(fetchFn, url, {
    hosts: [GEONAMES_HOST],
    headers: { Accept: "application/zip" },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  if (!res.ok) {
    const code = res.status === 404 ? "invalid_request" : "unavailable";
    throw new NetError(code, `GeoNames download returned HTTP ${res.status}`, res.status === 404 ? "GeoNames không có dữ liệu cho quốc gia này." : "GeoNames tạm thời chưa phản hồi. Thử lại sau.");
  }
  const declared = Number(res.headers?.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);

  // A fetch reply is read whole before this length check; the header check above is what stops a huge body early.
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > limit) throw tooLarge(limit);
  // Zip local-file header "PK\x03\x04", or the empty-archive marker "PK\x05\x06": anything else is an error page.
  const zip = bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && ((bytes[2] === 3 && bytes[3] === 4) || (bytes[2] === 5 && bytes[3] === 6));
  if (!zip) throw new NetError("unavailable", "GeoNames reply is not a zip archive", "GeoNames trả về dữ liệu không đúng định dạng. Thử lại sau.");
  return bytes;
}

/** Both archives a country needs: its own and the shared ADM5 one. */
export async function downloadCountryArchives(fetchFn: FetchFn, countryCode: string, limit: number = MAX_ARCHIVE_BYTES): Promise<CountryArchives> {
  const code = normalizeCountryCode(countryCode);
  const sourceUrl = countryArchiveUrl(code);
  const country = await downloadArchive(fetchFn, sourceUrl, limit);
  const admin5 = await downloadArchive(fetchFn, ADMIN5_ARCHIVE_URL, limit);
  return { countryCode: code, sourceUrl, country, admin5 };
}

/** Downloads the archives and hands them to `sink`. */
export async function loadCountryViaFetch<Status>(deps: { fetch: FetchFn; sink: CountryArchiveSink<Status> }, countryCode: string): Promise<Status> {
  return deps.sink.replace(await downloadCountryArchives(deps.fetch, countryCode));
}
