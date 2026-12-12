// RS-V4 #261: the host's spool sweeper (`stores/spoolSweeper.ts`) against a fake worker queue and a fake disk.
import { expect, test } from "nsh/test";
import { SPOOL_BATCH, SPOOL_MAX_ROUNDS, type SpoolFs, insideSpool, sweepSpool } from "./stores/spoolSweeper";

const ROOT = "/data/rustsale/attachments-spool";

type Call = { op: string; args: Record<string, unknown> | undefined };

/** A worker whose queue is `queue` (oldest first); paths in `shared` are answered apart, like `spool.pending` does. */
function fakeWorker(queue: string[], shared: Set<string> = new Set(), fail: { pending?: boolean; done?: boolean } = {}) {
  const calls: Call[] = [];
  const worker = {
    async call(op: string, args?: Record<string, unknown>) {
      calls.push({ op, args });
      if (op === "spool.pending") {
        if (fail.pending) throw Object.assign(new Error("unsupported op"), { code: "UNSUPPORTED_OP" });
        const limit = typeof args?.limit === "number" ? Math.max(1, Math.min(args.limit, SPOOL_BATCH)) : SPOOL_BATCH;
        const batch = queue.slice(0, limit);
        return { paths: batch.filter((p) => !shared.has(p)), shared: batch.filter((p) => shared.has(p)), total: queue.length };
      }
      if (op === "spool.done") {
        if (fail.done) throw new Error("database is locked");
        const paths = (args?.paths ?? []) as string[];
        expect(paths.length <= SPOOL_BATCH).toBe(true);
        let removed = 0;
        for (const p of paths) {
          const i = queue.indexOf(p);
          if (i >= 0) {
            queue.splice(i, 1);
            removed += 1;
          }
        }
        return { removed };
      }
      throw new Error(`unexpected op ${op}`);
    },
  };
  return { worker, calls };
}

/** A disk of `files`; `errors` makes `unlink` of a path fail with that code. */
function fakeFs(files: Set<string>, errors: Map<string, string> = new Map()) {
  const unlinked: string[] = [];
  const fs: SpoolFs = {
    async unlink(path) {
      const code = errors.get(path);
      if (code !== undefined) throw Object.assign(new Error(`${code}: ${path}`), { code });
      if (!files.has(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      files.delete(path);
      unlinked.push(path);
    },
  };
  return { fs, unlinked };
}

test("insideSpool accepts files strictly inside the spool and nothing else", () => {
  expect(insideSpool(`${ROOT}/a/b.png`, ROOT)).toBe(true);
  expect(insideSpool(`${ROOT}/b.png`, ROOT)).toBe(true);
  expect(insideSpool(ROOT, ROOT)).toBe(false);
  expect(insideSpool(`${ROOT}/../rustsale.db`, ROOT)).toBe(false);
  expect(insideSpool("/data/rustsale/rustsale.db", ROOT)).toBe(false);
  expect(insideSpool(`${ROOT}-evil/x`, ROOT)).toBe(false);
  expect(insideSpool("attachments-spool/x", ROOT)).toBe(false);
  expect(insideSpool(`${ROOT}/a\0b`, ROOT)).toBe(false);
});

test("a queue of 450 files is drained in batches of 200: every file unlinked, every row dropped", async () => {
  const paths = Array.from({ length: 450 }, (_, i) => `${ROOT}/f${i}.bin`);
  const queue = [...paths];
  const { worker, calls } = fakeWorker(queue);
  const { fs, unlinked } = fakeFs(new Set(paths));
  const r = await sweepSpool(worker, fs, ROOT);
  expect(r).toEqual({ removed: 450, skipped: 0, failed: 0, left: 0, note: null });
  expect(queue).toEqual([]);
  expect(unlinked).toEqual(paths);
  // 3 rounds of pending + done, then one empty pending.
  expect(calls.map((c) => c.op)).toEqual([
    "spool.pending", "spool.done", "spool.pending", "spool.done", "spool.pending", "spool.done", "spool.pending",
  ]);
  expect(calls[0].args).toEqual({ limit: SPOOL_BATCH });
});

test("a shared file, a path outside the spool and a blank path keep their files but lose their rows", async () => {
  const shared = `${ROOT}/shared.png`;
  const outside = "/data/rustsale/rustsale.db";
  const dotdot = `${ROOT}/../rustsale.db`;
  const queue = [shared, outside, dotdot, "  ", `${ROOT}/gone.png`, `${ROOT}/ok.png`];
  const files = new Set([shared, outside, `${ROOT}/ok.png`]);
  const { worker } = fakeWorker(queue, new Set([shared]));
  const { fs, unlinked } = fakeFs(files);
  const r = await sweepSpool(worker, fs, ROOT);
  expect(unlinked).toEqual([`${ROOT}/ok.png`]);
  expect(files.has(shared) && files.has(outside)).toBe(true);
  expect(queue).toEqual([]);
  // `gone.png` was already gone: that counts as removed.
  expect(r).toEqual({ removed: 2, skipped: 4, failed: 0, left: 0, note: null });
});

test("a file that cannot be unlinked keeps its row; the sweep stops when a round handles nothing", async () => {
  const stuck = `${ROOT}/busy.bin`;
  const queue = [stuck];
  const { worker, calls } = fakeWorker(queue);
  const { fs } = fakeFs(new Set([stuck]), new Map([[stuck, "EBUSY"]]));
  const r = await sweepSpool(worker, fs, ROOT);
  expect(queue).toEqual([stuck]);
  expect(r.failed).toBe(1);
  expect(r.left).toBe(1);
  expect(r.note).toBe("1 spool files could not be removed");
  expect(calls.map((c) => c.op)).toEqual(["spool.pending"]);
});

test("a stuck file in front does not block the others behind it", async () => {
  const stuck = `${ROOT}/busy.bin`;
  const rest = Array.from({ length: 3 }, (_, i) => `${ROOT}/r${i}.bin`);
  const queue = [stuck, ...rest];
  const { worker } = fakeWorker(queue);
  const { fs, unlinked } = fakeFs(new Set([stuck, ...rest]), new Map([[stuck, "EBUSY"]]));
  const r = await sweepSpool(worker, fs, ROOT);
  expect(unlinked).toEqual(rest);
  expect(queue).toEqual([stuck]);
  expect(r.removed).toBe(3);
  expect(r.left).toBe(1);
});

test("no fs.write grant on the spool: the sweep stops at the first refusal and keeps the rows it did not handle", async () => {
  const paths = [`${ROOT}/a`, `${ROOT}/b`, `${ROOT}/c`];
  const queue = [...paths];
  const { worker } = fakeWorker(queue);
  const { fs, unlinked } = fakeFs(new Set(paths), new Map([[`${ROOT}/b`, "ERR_ACCESS_DENIED"]]));
  const r = await sweepSpool(worker, fs, ROOT);
  expect(unlinked).toEqual([`${ROOT}/a`]);
  expect(queue).toEqual([`${ROOT}/b`, `${ROOT}/c`]);
  expect(r.note).toBe("the attachment spool is outside the fs.write grants");
});

test("a worker without spool.pending, or a failing spool.done, ends the sweep with a note and never throws", async () => {
  const noOp = fakeWorker([`${ROOT}/a`], new Set(), { pending: true });
  const r1 = await sweepSpool(noOp.worker, fakeFs(new Set()).fs, ROOT);
  expect(r1.note?.startsWith("spool.pending failed")).toBe(true);

  const queue = [`${ROOT}/a`];
  const locked = fakeWorker(queue, new Set(), { done: true });
  const { fs, unlinked } = fakeFs(new Set(queue));
  const r2 = await sweepSpool(locked.worker, fs, ROOT);
  expect(unlinked).toEqual([`${ROOT}/a`]);
  // The row stays; the next sweep finds the file gone (ENOENT) and drops it.
  expect(queue).toEqual([`${ROOT}/a`]);
  expect(r2.note).toBe("spool.done failed: database is locked");
});

test("an odd pending answer is an empty queue", async () => {
  const worker = { call: async () => true };
  const r = await sweepSpool(worker, fakeFs(new Set()).fs, ROOT);
  expect(r).toEqual({ removed: 0, skipped: 0, failed: 0, left: 0, note: null });
  expect(SPOOL_MAX_ROUNDS * SPOOL_BATCH).toBe(40_000);
});
