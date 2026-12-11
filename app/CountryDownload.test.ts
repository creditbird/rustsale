import { expect, test } from "nsh/test";
import {
  ADMIN5_ARCHIVE_URL,
  countryArchiveUrl,
  downloadArchive,
  downloadCountryArchives,
  loadCountryViaFetch,
  normalizeCountryCode,
} from "./stores/countryDownload";
import type { FetchFn } from "./stores/netGuard";

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);

function reply(status: number, bytes: Uint8Array, headers: Record<string, string> = {}): ReturnType<FetchFn> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => "",
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
  });
}

test("the country code is two letters, upper-cased", () => {
  expect(normalizeCountryCode(" vn ")).toBe("VN");
  for (const bad of ["", "V", "VNM", "V1", "../"]) expect(() => normalizeCountryCode(bad)).toThrow();
  expect(countryArchiveUrl("vn")).toBe("https://download.geonames.org/export/dump/VN.zip");
});

test("both archives are fetched from GeoNames without redirects", async () => {
  const seen: { url: string; redirect?: string }[] = [];
  const f: FetchFn = (url, init) => {
    seen.push({ url, redirect: init?.redirect });
    return reply(200, ZIP);
  };
  const a = await downloadCountryArchives(f, "vn");
  expect(seen.map((s) => s.url)).toEqual(["https://download.geonames.org/export/dump/VN.zip", ADMIN5_ARCHIVE_URL]);
  expect(seen.every((s) => s.redirect === "error")).toBe(true);
  expect(a.countryCode).toBe("VN");
  expect(a.sourceUrl).toBe("https://download.geonames.org/export/dump/VN.zip");
  expect(a.country.byteLength).toBe(ZIP.byteLength);
});

test("404 is the person's, a server error is retried", async () => {
  await expect(downloadArchive(() => reply(404, ZIP), ADMIN5_ARCHIVE_URL)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(downloadArchive(() => reply(502, ZIP), ADMIN5_ARCHIVE_URL)).rejects.toMatchObject({ code: "unavailable" });
});

test("a body over the limit is refused, by header and by size", async () => {
  await expect(downloadArchive(() => reply(200, ZIP, { "content-length": "999999" }), ADMIN5_ARCHIVE_URL, 100)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(downloadArchive(() => reply(200, ZIP), ADMIN5_ARCHIVE_URL, 5)).rejects.toMatchObject({ code: "invalid_request" });
  expect((await downloadArchive(() => reply(200, ZIP), ADMIN5_ARCHIVE_URL, ZIP.byteLength)).byteLength).toBe(ZIP.byteLength);
});

test("an HTML error page is not taken for a zip", async () => {
  const html = new Uint8Array([60, 104, 116, 109, 108, 62]) // "<html>";
  await expect(downloadArchive(() => reply(200, html), ADMIN5_ARCHIVE_URL)).rejects.toMatchObject({ code: "unavailable" });
});

test("a failed download reaches the sink never", async () => {
  let called = 0;
  const sink = { replace: async () => { called += 1; return "ready"; } };
  await expect(loadCountryViaFetch({ fetch: () => reply(404, ZIP), sink }, "vn")).rejects.toMatchObject({ code: "invalid_request" });
  expect(called).toBe(0);
  expect(await loadCountryViaFetch({ fetch: () => reply(200, ZIP), sink }, "vn")).toBe("ready");
  expect(called).toBe(1);
});
