// RS-V4 #167 (P2-3): unit tests of paging and spool files (app/worker/large.ts) against a fake child. Headless:
//   nsh test Large.test.ts
import { describe, expect, test } from "nsh/test";
import {
  MAX_SPOOL_BYTES,
  type SpoolFs,
  WorkerError,
  WorkerPool,
  checkDataPath,
  collectAll,
  isTooLarge,
  pages,
  withSpool,
  writeSpool,
} from "../../../app/worker";
import { FakeSpawner, type Req, rejection } from "./fake";

/** A fake `leads.page`: `rows` items of `rowBytes` each; a page whose JSON is over `maxReply` answers -102. */
function pagedPool(rows: number, rowBytes = 10, maxReply = 1_000_000) {
  const seen: { limit: number; cursor: string | null }[] = [];
  const respond = (req: Req) => {
    if (req.op === "ping") return { ok: "pong" };
    const limit = req.args?.limit as number;
    const cursor = (req.args?.cursor as string | undefined) ?? null;
    seen.push({ limit, cursor });
    const from = cursor === null ? 0 : Number(cursor.slice("c:".length));
    const items = Array.from({ length: Math.max(0, Math.min(limit, rows - from)) }, (_, i) => ({
      id: from + i + 1,
      pad: "x".repeat(rowBytes),
    }));
    const to = from + items.length;
    const ok = { items, total: rows, nextCursor: to < rows ? `c:${to}` : null };
    if (JSON.stringify(ok).length > maxReply) {
      return { err: { code: -102, message: "reply larger than 1000000 bytes" } };
    }
    return { ok };
  };
  const spawner = new FakeSpawner({ respond });
  const p = new WorkerPool({ readers: 1, timeoutMs: 2000, spawn: spawner.spawn });
  return { p, seen };
}

describe("pages", () => {
  test("walks every page in order and passes the cursor on", async () => {
    const { p, seen } = pagedPool(25);
    const got: number[][] = [];
    for await (const page of pages<{ id: number }>(p, "leads.page", { query: { sort: "name" } }, { limit: 10 })) {
      got.push(page.items.map((i) => i.id));
    }
    expect(got.map((g) => g.length)).toEqual([10, 10, 5]);
    expect(got.flat()).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(seen).toEqual([
      { limit: 10, cursor: null },
      { limit: 10, cursor: "c:10" },
      { limit: 10, cursor: "c:20" },
    ]);
    await p.close();
  });

  test("an empty list is one page with no items", async () => {
    const { p } = pagedPool(0);
    expect(await collectAll(p, "leads.page", {})).toEqual([]);
    await p.close();
  });

  test("a page over 1 MB (-102) is asked again with half the limit, and the smaller limit is kept", async () => {
    // 40 rows of ~100 KB: 10 rows do not fit 1 MB, 5 do.
    const { p, seen } = pagedPool(40, 100_000);
    const all = await collectAll<{ id: number }>(p, "leads.page", {}, { limit: 20 });
    expect(all.map((r) => r.id)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(seen.slice(0, 3)).toEqual([
      { limit: 20, cursor: null },
      { limit: 10, cursor: null },
      { limit: 5, cursor: null },
    ]);
    expect(seen.slice(3).every((s) => s.limit === 5)).toBe(true);
    await p.close();
  });

  test("one item over 1 MB cannot be paged: REPLY_TOO_LARGE, says to use a file path", async () => {
    const { p } = pagedPool(3, 1_100_000);
    const err = await rejection(collectAll(p, "leads.page", {}, { limit: 4 }));
    expect(err.code).toBe("REPLY_TOO_LARGE");
    expect(err.message).toContain("file path");
    await p.close();
  });

  test("a cursor that does not move is BAD_REPLY, not an endless loop", async () => {
    const spawner = new FakeSpawner({
      respond: (req) => (req.op === "ping" ? { ok: "pong" } : { ok: { items: [1], nextCursor: "same" } }),
    });
    const p = new WorkerPool({ readers: 1, timeoutMs: 2000, spawn: spawner.spawn });
    const err = await rejection(collectAll(p, "leads.page", { cursor: "same" }));
    expect(err.code).toBe("BAD_REPLY");
    await p.close();
  });

  test("maxPages and maxItems stop a walk with PAGE_LIMIT", async () => {
    const { p } = pagedPool(50);
    expect((await rejection(collectAll(p, "leads.page", {}, { limit: 10, maxPages: 3 }))).code).toBe("PAGE_LIMIT");
    expect((await rejection(collectAll(p, "leads.page", {}, { limit: 10, maxItems: 25 }))).code).toBe("PAGE_LIMIT");
    expect((await collectAll(p, "leads.page", {}, { limit: 10, maxItems: 50 })).length).toBe(50);
    await p.close();
  });

  test("a reply that is not a page is BAD_REPLY; other errors pass through unchanged", async () => {
    const spawner = new FakeSpawner({
      respond: (req) => {
        if (req.op === "ping") return { ok: "pong" };
        if (req.op === "leads.page") return { ok: [1, 2, 3] };
        return { err: "Database query error" };
      },
    });
    const p = new WorkerPool({ readers: 1, timeoutMs: 2000, spawn: spawner.spawn });
    expect((await rejection(collectAll(p, "leads.page"))).code).toBe("BAD_REPLY");
    expect((await rejection(collectAll(p, "leads.other"))).code).toBe("APP_ERROR");
    await p.close();
  });

  test("bad options are INVALID_CALL before anything is sent", async () => {
    const { p, seen } = pagedPool(5);
    expect((await rejection(collectAll(p, "leads.page", {}, { limit: 0 }))).code).toBe("INVALID_CALL");
    expect((await rejection(collectAll(p, "leads.page", {}, { limit: 1001 }))).code).toBe("INVALID_CALL");
    expect((await rejection(collectAll(p, "leads.page", {}, { limit: 1.5 }))).code).toBe("INVALID_CALL");
    expect((await rejection(collectAll(p, "leads.page", { cursor: 7 }))).code).toBe("INVALID_CALL");
    expect(seen.length).toBe(0);
    await p.close();
  });

  test("isTooLarge: -102, -103 and REPLY_TOO_LARGE only", () => {
    expect(isTooLarge(new WorkerError(-102, "", true))).toBe(true);
    expect(isTooLarge(new WorkerError(-103, "", true))).toBe(true);
    expect(isTooLarge(new WorkerError("REPLY_TOO_LARGE", "", true))).toBe(true);
    expect(isTooLarge(new WorkerError(-100, "", true))).toBe(false);
    expect(isTooLarge(new WorkerError("REQUEST_TOO_LARGE", "", false))).toBe(false);
    expect(isTooLarge(new Error("-102"))).toBe(false);
  });
});

describe("checkDataPath (same rules as the worker's db.open)", () => {
  test("relative paths inside the data dir are fine", () => {
    for (const ok of ["a.db", "spool/req-1", "db/main.db", "a..b", ".hidden", "x/./y"]) {
      expect([ok, checkDataPath(ok)]).toEqual([ok, null]);
    }
  });

  test("absolute, drive, file:, .. and NUL paths are refused", () => {
    for (const bad of [
      "",
      "/etc/passwd",
      "\\\\server\\share",
      "C:\\x.db",
      "c:x.db",
      "x:/y",
      "file:a.db",
      "FILE:a.db",
      "..",
      "../a.db",
      "a/../../b",
      "a\\..\\b",
      "a\0b",
    ]) {
      expect([bad, checkDataPath(bad) === null]).toEqual([bad, false]);
    }
  });
});

class MemFs implements SpoolFs {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs: string[] = [];
  async mkdir(path: string): Promise<void> {
    this.dirs.push(path);
  }
  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    this.files.set(path, typeof data === "string" ? new TextEncoder().encode(data) : data);
  }
  async unlink(path: string): Promise<void> {
    if (!this.files.delete(path)) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
  }
}

describe("spool files", () => {
  test("writeSpool writes UTF-8 under spool/ and returns a path the worker accepts", async () => {
    const fs = new MemFs();
    const f = await writeSpool("Khách hàng ệ", { fs, prefix: "import" });
    expect(f.path.startsWith("spool/import-")).toBe(true);
    expect(checkDataPath(f.path)).toBe(null);
    expect(f.bytes).toBe(new TextEncoder().encode("Khách hàng ệ").length);
    expect(new TextDecoder().decode(fs.files.get(f.path))).toBe("Khách hàng ệ");
    expect(fs.dirs).toEqual(["spool"]);
    await f.remove();
    await f.remove(); // gone already: fine
    expect(fs.files.size).toBe(0);
  });

  test("names do not collide", async () => {
    const fs = new MemFs();
    const paths = await Promise.all(Array.from({ length: 50 }, () => writeSpool("x", { fs }).then((f) => f.path)));
    expect(new Set(paths).size).toBe(50);
  });

  test("over 8 MiB is REQUEST_TOO_LARGE and nothing is written; a bad prefix is INVALID_CALL", async () => {
    const fs = new MemFs();
    expect((await rejection(writeSpool(new Uint8Array(MAX_SPOOL_BYTES + 1), { fs }))).code).toBe("REQUEST_TOO_LARGE");
    expect((await rejection(writeSpool("x", { fs, prefix: "../x" }))).code).toBe("INVALID_CALL");
    expect(fs.files.size).toBe(0);
    expect(fs.dirs.length).toBe(0);
  });

  test("withSpool removes the file whether the call resolves or rejects", async () => {
    const fs = new MemFs();
    const r = await withSpool("a,b\n1,2\n", async (path) => `read ${path}`, { fs });
    expect(r.startsWith("read spool/req-")).toBe(true);
    const err = await rejection(
      withSpool("x", async () => Promise.reject(new WorkerError("APP_ERROR", "bad csv", true)), { fs }),
    );
    expect(err.code).toBe("APP_ERROR");
    expect(fs.files.size).toBe(0);
  });
});
