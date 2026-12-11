import { expect, test } from "nsh/test";
import {
  ADMIN5_ARCHIVE_URL,
  countryArchiveUrl,
  downloadArchive,
  downloadCountryArchives,
  loadCountryViaFetch,
  normalizeCountryCode,
  readBodyBounded,
} from "./stores/countryDownload";
import type { FetchFn, ResponseLike } from "./stores/netGuard";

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

/** A reply whose body is a stream of `chunks`; `stats` counts what was pulled and whether the reader was cancelled. */
function streamed(chunks: Uint8Array[], stats: { pulled: number; cancelled: boolean }, headers: Record<string, string> = {}): ResponseLike {
  let next = 0;
  return {
    ok: true,
    status: 200,
    text: async () => "",
    arrayBuffer: async () => {
      throw new Error("arrayBuffer must not be used when a stream exists");
    },
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: {
      getReader: () => ({
        read: async () => {
          if (stats.cancelled || next >= chunks.length) return { done: true };
          stats.pulled += 1;
          return { done: false, value: chunks[next++] };
        },
        cancel: async () => {
          stats.cancelled = true;
        },
      }),
    },
  };
}

test("no content-length: a streamed body past the limit is cut off after the chunk that crosses it", async () => {
  const stats = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(40);
  chunk.set([0x50, 0x4b, 0x03, 0x04]);
  const many = Array.from({ length: 1000 }, () => chunk); // 40 000 bytes on offer, limit 100
  await expect(downloadArchive(() => Promise.resolve(streamed(many, stats)), ADMIN5_ARCHIVE_URL, 100)).rejects.toMatchObject({ code: "invalid_request" });
  expect(stats.cancelled).toBe(true);
  expect(stats.pulled).toBe(3); // 40, 80, 120 > 100: the fourth chunk is never asked for
});

test("a streamed body within the limit is joined in order and checked as a zip", async () => {
  const stats = { pulled: 0, cancelled: false };
  const out = await downloadArchive(() => Promise.resolve(streamed([new Uint8Array([0x50, 0x4b]), new Uint8Array([3, 4, 9])], stats)), ADMIN5_ARCHIVE_URL, 100);
  expect(Array.from(out)).toEqual([0x50, 0x4b, 3, 4, 9]);
  expect(stats.cancelled).toBe(false);
  const exact = await readBodyBounded(streamed([new Uint8Array(5)], { pulled: 0, cancelled: false }), 5);
  expect(exact.byteLength).toBe(5);
});

test("a stream that fails mid-body is cancelled and reported as unavailable", async () => {
  let cancelled = false;
  const res: ResponseLike = {
    ok: true,
    status: 200,
    text: async () => "",
    arrayBuffer: async () => new ArrayBuffer(0),
    body: {
      getReader: () => ({
        read: async () => {
          throw new Error("connection reset");
        },
        cancel: async () => {
          cancelled = true;
        },
      }),
    },
  };
  await expect(downloadArchive(() => Promise.resolve(res), ADMIN5_ARCHIVE_URL)).rejects.toMatchObject({ code: "unavailable" });
  expect(cancelled).toBe(true);
});

test("the timeout covers the body: a server that stalls after the headers ends the download", async () => {
  const stalled: ResponseLike = {
    ok: true,
    status: 200,
    text: async () => "",
    arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined), // never settles, and ignores the abort signal
    headers: { get: () => null },
  };
  await expect(downloadArchive(() => Promise.resolve(stalled), ADMIN5_ARCHIVE_URL, 1024, 30)).rejects.toMatchObject({ code: "unavailable" });
  const stalledStream: ResponseLike = {
    ...stalled,
    body: { getReader: () => ({ read: () => new Promise<{ done: boolean; value?: Uint8Array }>(() => undefined), cancel: async () => undefined }) },
  };
  await expect(downloadArchive(() => Promise.resolve(stalledStream), ADMIN5_ARCHIVE_URL, 1024, 30)).rejects.toMatchObject({ code: "unavailable" });
});
