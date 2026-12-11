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

import { type FetchFn, type ResponseLike, NetError, guardedRequest } from "./netGuard";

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

/**
 * The body, at most `limit` bytes. With a stream (NSH's `fetch` gives one) the bytes are counted as
 * they arrive and the read is cancelled the moment the count passes `limit`, so a reply with no
 * `content-length` never fills memory (N2 of #224). A host with no stream falls back to
 * `arrayBuffer()`, which reads everything first and is checked after.
 */
export async function readBodyBounded(res: ResponseLike, limit: number): Promise<Uint8Array> {
  if (!res.body) {
    const whole = new Uint8Array(await res.arrayBuffer());
    if (whole.byteLength > limit) throw tooLarge(limit);
    return whole;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge(limit);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (!(e instanceof NetError)) await reader.cancel().catch(() => undefined);
    throw e;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** One archive, checked: HTTP 2xx, within `limit` (by header when sent, and by bytes as they arrive), and a zip. The timeout covers the body. */
export async function downloadArchive(fetchFn: FetchFn, url: string, limit: number = MAX_ARCHIVE_BYTES, timeoutMs: number = DOWNLOAD_TIMEOUT_MS): Promise<Uint8Array> {
  const bytes = await guardedRequest(
    fetchFn,
    url,
    { hosts: [GEONAMES_HOST], headers: { Accept: "application/zip" }, timeoutMs },
    async (res) => {
      if (!res.ok) {
        const code = res.status === 404 ? "invalid_request" : "unavailable";
        throw new NetError(code, `GeoNames download returned HTTP ${res.status}`, res.status === 404 ? "GeoNames không có dữ liệu cho quốc gia này." : "GeoNames tạm thời chưa phản hồi. Thử lại sau.");
      }
      const declared = Number(res.headers?.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > limit) throw tooLarge(limit);
      return readBodyBounded(res, limit);
    },
  );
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
