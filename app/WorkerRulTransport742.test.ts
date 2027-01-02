// RS #742: Unit tests for in-process `nsh-rul` (`RLFX` v1 `RWF1`/`RWR1`) transport, adaptive `outCapacity`,
// error mapping (traps 70..=76, ABI -1..-4, reserved != 0), lane serialization vs WAL reader parallelism,
// safe `closeDb()` / `close()` ordering (0 UAF / 0 handle leak), `RS #740` `baseDir`, and cross-platform locator.
import { expect, test } from "nsh/test";
import {
  MAX_REPLY_BYTES,
  OUT_CAPACITY_LARGE,
  OUT_CAPACITY_MAX,
  OUT_CAPACITY_MEDIUM,
  OUT_CAPACITY_SMALL,
  RUL_ABI_VERSION_SYMBOL,
  RUL_CALL_SYMBOL,
  RUL_WORKER_ABI_VERSION,
  RWF1_FLAG_HAS_BASE_DIR,
  RWF1_HEADER_BYTES,
  RWF1_MAGIC,
  RWR1_BUFFER_TOO_SMALL,
  RWR1_FRAME_ERROR,
  RWR1_HEADER_BYTES,
  RWR1_MAGIC,
  RWR1_OK_COMPLETE,
  type RulModuleLike,
  WORKER_LIB_BASE,
  WORKER_LIB_ENV,
  WORKER_LIB_PROGRAM,
  WorkerError,
  WorkerPool,
  decodeRwr1,
  encodeRwf1,
  initialOutCapacity,
  mapRulError,
  normalizeLibPath,
  packagedLibPath,
  resolveWorkerLibPath,
  startWorkerCore,
  stopWorkerCore,
  workerLibFileName,
} from "./worker";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface DecodedRwf1 {
  magic: number;
  flags: number;
  dbHandleH: bigint;
  dbPtr: bigint;
  baseDir: string;
  jsonText: string;
  msg: { id: number; op: string; args?: Record<string, unknown> };
}

function decodeRwf1(buf: Uint8Array): DecodedRwf1 {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint32(0, true);
  const flags = view.getUint32(4, true);
  const dbHandleH = view.getBigInt64(8, true);
  const dbPtr = view.getBigInt64(16, true);
  const baseDirLen = view.getUint32(24, true);
  const jsonLen = view.getUint32(28, true);
  const baseDir = decoder.decode(buf.subarray(32, 32 + baseDirLen));
  const jsonText = decoder.decode(buf.subarray(32 + baseDirLen, 32 + baseDirLen + jsonLen));
  return {
    magic,
    flags,
    dbHandleH,
    dbPtr,
    baseDir,
    jsonText,
    msg: JSON.parse(jsonText) as DecodedRwf1["msg"],
  };
}

function encodeRwr1(opts: {
  magic?: number;
  respFlags?: number;
  outDbPtr?: bigint;
  fullJsonLen?: number;
  reserved?: number;
  payload?: string | Uint8Array;
}): Uint8Array {
  const payloadBytes =
    opts.payload === undefined
      ? new Uint8Array(0)
      : typeof opts.payload === "string"
        ? encoder.encode(opts.payload)
        : opts.payload;
  const out = new Uint8Array(RWR1_HEADER_BYTES + payloadBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, opts.magic ?? RWR1_MAGIC, true);
  view.setUint32(4, opts.respFlags ?? RWR1_OK_COMPLETE, true);
  view.setBigInt64(8, opts.outDbPtr ?? 0n, true);
  view.setUint32(16, opts.fullJsonLen ?? payloadBytes.byteLength, true);
  view.setUint32(20, opts.reserved ?? 0, true);
  if (payloadBytes.byteLength > 0) out.set(payloadBytes, RWR1_HEADER_BYTES);
  return out;
}

function rulCodedError(code: string, message: string, status?: number, reserved?: number): Error {
  const err = new Error(message) as Error & { code: string; status?: number; reserved?: number };
  err.code = code;
  if (status !== undefined) err.status = status;
  if (reserved !== undefined) err.reserved = reserved;
  return err;
}

interface RecordedCall {
  symbol: string;
  outCapacity: number;
  frame: DecodedRwf1;
}

interface FakeModuleHooks {
  abiVersion?: number | (() => number);
  handle?: (frame: DecodedRwf1, outCapacity: number, callIndex: number) => Promise<Uint8Array> | Uint8Array;
  onClose?: () => void;
}

function createFakeRulModule(hooks: FakeModuleHooks = {}) {
  let open = true;
  let nextHandle = 1;
  // Deliberately use high-bit 64-bit pointer (simulates ARM64 PAC / LA57) to verify BigInt preservation.
  let nextPtr = -0x0000_7fff_1234_0000n;
  const openPtrs = new Map<bigint, { h: number; path: string; mode: string; baseDir: string }>();
  const closedPtrs: bigint[] = [];
  const calls: RecordedCall[] = [];
  const timeline: string[] = [];
  const activePerPtr = new Map<bigint, number>();
  let maxConcurrentPerPtr = 0;
  let activeGlobal = 0;
  let maxConcurrentGlobal = 0;

  const mod: RulModuleLike = {
    get isOpen() {
      return open;
    },
    close() {
      timeline.push("module.close");
      open = false;
      hooks.onClose?.();
    },
    callBytes() {
      throw new Error("sync callBytes must not be used for rsale_worker_call");
    },
    async callBytesAsync(symbol: string, input: Uint8Array, outCapacity: number): Promise<Uint8Array> {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      const frame = decodeRwf1(input);
      const callIndex = calls.length;
      calls.push({ symbol, outCapacity, frame });

      activeGlobal += 1;
      if (activeGlobal > maxConcurrentGlobal) maxConcurrentGlobal = activeGlobal;
      const ptr = frame.dbPtr;
      if (ptr !== 0n) {
        const cur = (activePerPtr.get(ptr) ?? 0) + 1;
        activePerPtr.set(ptr, cur);
        if (cur > maxConcurrentPerPtr) maxConcurrentPerPtr = cur;
      }

      try {
        if (hooks.handle !== undefined) {
          return await hooks.handle(frame, outCapacity, callIndex);
        }
        const { id, op, args } = frame.msg;
        if (op === "ping") {
          const body = JSON.stringify({ id, ok: { pong: true } }) + "\n";
          return encodeRwr1({ payload: body });
        }
        if (op === "db.open") {
          const h = nextHandle++;
          const newPtr = nextPtr;
          nextPtr -= 0x1000n;
          openPtrs.set(newPtr, {
            h,
            path: String(args?.path ?? ""),
            mode: String(args?.mode ?? "rw"),
            baseDir: frame.baseDir,
          });
          timeline.push(`db.open:${String(args?.mode)}:${h}`);
          const body = JSON.stringify({ id, ok: { h } });
          return encodeRwr1({ outDbPtr: newPtr, payload: body });
        }
        if (op === "db.close") {
          if (ptr !== 0n) {
            openPtrs.delete(ptr);
            closedPtrs.push(ptr);
          }
          timeline.push(`db.close:${String(frame.dbHandleH)}`);
          const body = JSON.stringify({ id, ok: { closed: true } });
          return encodeRwr1({ outDbPtr: 0n, payload: body });
        }
        const body = JSON.stringify({ id, ok: { op, args, ptr: ptr.toString() } });
        return encodeRwr1({ outDbPtr: ptr, payload: body });
      } finally {
        activeGlobal -= 1;
        if (ptr !== 0n) {
          const left = (activePerPtr.get(ptr) ?? 1) - 1;
          if (left <= 0) activePerPtr.delete(ptr);
          else activePerPtr.set(ptr, left);
        }
      }
    },
    callI64(symbol: string): number {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      if (symbol === RUL_ABI_VERSION_SYMBOL) {
        if (typeof hooks.abiVersion === "function") return hooks.abiVersion();
        return hooks.abiVersion ?? RUL_WORKER_ABI_VERSION;
      }
      throw rulCodedError("RUL_SYMBOL_NOT_FOUND", `symbol ${symbol} not found`);
    },
    callF64() {
      throw new Error("unexpected callF64");
    },
  };

  return {
    mod,
    calls,
    openPtrs,
    closedPtrs,
    timeline,
    get maxConcurrentPerPtr() {
      return maxConcurrentPerPtr;
    },
    get maxConcurrentGlobal() {
      return maxConcurrentGlobal;
    },
  };
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function catchWorkerError(p: Promise<unknown>): Promise<WorkerError> {
  try {
    await p;
    throw new Error("expected promise to reject with WorkerError");
  } catch (err) {
    expect(err instanceof WorkerError).toBe(true);
    return err as WorkerError;
  }
}

// ---- 1. Framing RWF1 / RWR1 & BigInt 64-bit pointer fidelity ----

test("RWF1/RWR1 framing preserves little-endian layout, flags, UTF-8 baseDir, 64-bit BigInt db_ptr, and fail-closes on reserved != 0", () => {
  const pacPtr = -0x0000_7ffe_cafe_baben; // tests full signed 64-bit range (ARM64 PAC / LA57)
  const reqBytes = encodeRwf1({
    dbHandleH: 42,
    dbPtr: pacPtr,
    baseDir: "/home/user/.local/share/rsale/users/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    json: JSON.stringify({ id: 7, op: "db.open", args: { path: "rsale.db", mode: "rw" } }),
  });

  const view = new DataView(reqBytes.buffer, reqBytes.byteOffset, reqBytes.byteLength);
  expect(view.getUint32(0, true)).toBe(RWF1_MAGIC);
  expect(decoder.decode(reqBytes.subarray(0, 4))).toBe("RWF1");
  expect(view.getUint32(4, true)).toBe(RWF1_FLAG_HAS_BASE_DIR);
  expect(view.getBigInt64(8, true)).toBe(42n);
  expect(view.getBigInt64(16, true)).toBe(pacPtr);
  const decodedReq = decodeRwf1(reqBytes);
  expect(decodedReq.baseDir).toBe("/home/user/.local/share/rsale/users/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  expect(decodedReq.msg).toEqual({ id: 7, op: "db.open", args: { path: "rsale.db", mode: "rw" } });

  // Without baseDir -> flags = 0 and base_dir_len = 0
  const noBase = encodeRwf1({ dbHandleH: 1, dbPtr: pacPtr, json: '{"id":1,"op":"ping"}' });
  const noBaseView = new DataView(noBase.buffer, noBase.byteOffset, noBase.byteLength);
  expect(noBaseView.getUint32(4, true)).toBe(0);
  expect(noBaseView.getUint32(24, true)).toBe(0);
  expect(noBase.byteLength).toBe(RWF1_HEADER_BYTES + encoder.encode('{"id":1,"op":"ping"}').byteLength);

  // Valid RWR1 response with non-zero byteOffset slice
  const padded = new Uint8Array(100);
  const rwr = encodeRwr1({ respFlags: RWR1_OK_COMPLETE, outDbPtr: pacPtr, payload: '{"id":7,"ok":true}\n' });
  padded.set(rwr, 8);
  const parsed = decodeRwr1(padded.subarray(8, 8 + rwr.byteLength));
  expect(parsed.respFlags).toBe(RWR1_OK_COMPLETE);
  expect(parsed.outDbPtr).toBe(pacPtr);
  expect(parsed.reserved).toBe(0);
  expect(decoder.decode(parsed.payload)).toBe('{"id":7,"ok":true}\n');

  // Fail-closed: reserved != 0
  expect(() => decodeRwr1(encodeRwr1({ reserved: 1, payload: "{}" }))).toThrow("non-zero reserved");
  // Fail-closed: truncated header
  expect(() => decodeRwr1(new Uint8Array(23))).toThrow("truncated");
  // Fail-closed: wrong magic
  expect(() => decodeRwr1(encodeRwr1({ magic: 0xdeadbeef, payload: "{}" }))).toThrow("invalid RWR1 magic");
  // Fail-closed: unknown respFlags
  expect(() => decodeRwr1(encodeRwr1({ respFlags: 99, payload: "{}" }))).toThrow("unknown RWR1 resp_flags");
});

// ---- 2. Adaptive outCapacity, BUFFER_TOO_SMALL retry & unkeyed write safety ----

test("adaptive outCapacity tiers, exact 1x retry on BUFFER_TOO_SMALL for reads/keyed writes, and MAX upfront for unkeyed writes", async () => {
  expect(initialOutCapacity("ping", true, false)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("db.open", false, false)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("db.close", false, false)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("conversations.inboxCounts", true, false)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("settings.currency", true, false)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("settings.updateCurrency", false, true)).toBe(OUT_CAPACITY_SMALL);
  expect(initialOutCapacity("conversations.inboxPage", true, false)).toBe(OUT_CAPACITY_LARGE);
  expect(initialOutCapacity("conversations.timeline", true, false)).toBe(OUT_CAPACITY_LARGE);
  expect(initialOutCapacity("leads.page", true, false)).toBe(OUT_CAPACITY_LARGE);
  expect(initialOutCapacity("leads.listAll", true, false)).toBe(OUT_CAPACITY_LARGE);
  expect(initialOutCapacity("leads.owners", true, false)).toBe(OUT_CAPACITY_MEDIUM);
  expect(initialOutCapacity("leads.create", false, true)).toBe(OUT_CAPACITY_MEDIUM);
  expect(initialOutCapacity("spool.done", false, false)).toBe(OUT_CAPACITY_MAX);

  const bigReadPayload = JSON.stringify({ id: 2, ok: { rows: "x".repeat(70_000) } });
  const bigReadBytes = encoder.encode(bigReadPayload);
  const bigKeyedPayload = JSON.stringify({ id: 3, ok: { created: "y".repeat(70_000) } });
  const bigKeyedBytes = encoder.encode(bigKeyedPayload);
  let readAttempts = 0;
  let keyedAttempts = 0;
  let unkeyedAttempts = 0;

  const fake = createFakeRulModule({
    handle(frame, outCapacity) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "leads.owners") {
        readAttempts += 1;
        const body = JSON.stringify({ id, ok: { rows: "x".repeat(70_000) } });
        const len = encoder.encode(body).byteLength;
        if (outCapacity < RWR1_HEADER_BYTES + len) {
          return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: len });
        }
        return encodeRwr1({ payload: body });
      }
      if (op === "leads.create") {
        keyedAttempts += 1;
        const body = JSON.stringify({ id, ok: { created: "y".repeat(70_000) } });
        const len = encoder.encode(body).byteLength;
        if (outCapacity < RWR1_HEADER_BYTES + len) {
          return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: len });
        }
        return encodeRwr1({ payload: body });
      }
      if (op === "leads.listAll") {
        // Reply larger than MAX_REPLY_BYTES must fail immediately with REPLY_TOO_LARGE and 0 retries.
        return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: MAX_REPLY_BYTES + 1 });
      }
      if (op === "spool.done") {
        unkeyedAttempts += 1;
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { done: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });

  const pool = new WorkerPool({
    readers: 0,
    cwd: "/tmp/rs-742-cap",
    rulModule: fake.mod,
  });

  try {
    await pool.ready();
    expect(fake.calls[0]?.outCapacity).toBe(OUT_CAPACITY_SMALL);

    // 1. Read hits BUFFER_TOO_SMALL at 64 KiB, retries ONCE with exact 24 + full_json_len
    const readRes = await pool.call<{ rows: string }>("leads.owners");
    expect(readRes.rows.length).toBe(70_000);
    expect(readAttempts).toBe(2);
    const readCalls = fake.calls.filter((c) => c.frame.msg.op === "leads.owners");
    expect(readCalls[0]?.outCapacity).toBe(OUT_CAPACITY_MEDIUM);
    expect(readCalls[1]?.outCapacity).toBe(RWR1_HEADER_BYTES + bigReadBytes.byteLength);

    // 2. Keyed write hits BUFFER_TOO_SMALL at 64 KiB, retries ONCE with exact 24 + full_json_len
    const keyedRes = await pool.call<{ created: string }>("leads.create", { name: "Test" });
    expect(keyedRes.created.length).toBe(70_000);
    expect(keyedAttempts).toBe(2);
    const keyedCalls = fake.calls.filter((c) => c.frame.msg.op === "leads.create");
    expect(keyedCalls[0]?.outCapacity).toBe(OUT_CAPACITY_MEDIUM);
    expect(keyedCalls[1]?.outCapacity).toBe(RWR1_HEADER_BYTES + bigKeyedBytes.byteLength);

    // 3. full_json_len > MAX_REPLY_BYTES rejects with REPLY_TOO_LARGE without retrying
    const tooLargeErr = await catchWorkerError(pool.call("leads.listAll"));
    expect(tooLargeErr.code).toBe("REPLY_TOO_LARGE");
    expect(fake.calls.filter((c) => c.frame.msg.op === "leads.listAll").length).toBe(1);

    // 4. Unkeyed write passes 24 + MAX_REPLY_BYTES upfront on the first call (never double-commits)
    const unkeyedRes = await pool.call<{ done: boolean }>("spool.done", { id: 9 });
    expect(unkeyedRes).toEqual({ done: true });
    expect(unkeyedAttempts).toBe(1);
    const unkeyedCall = fake.calls.find((c) => c.frame.msg.op === "spool.done");
    expect(unkeyedCall?.outCapacity).toBe(OUT_CAPACITY_MAX);
  } finally {
    await pool.close();
  }
});

// ---- 3. Full nsh-rul trap (70..=76), ABI (-1..-4), load/close, ABI version & RWR1 error mapping ----

test("maps all nsh-rul errors (load, closed, traps 70..=76, ABI -1..-4, reserved != 0, frame error) cleanly without crashing UI", async () => {
  // Load/symbol errors -> SPAWN_FAILED (maybeRan: false)
  for (const code of ["RUL_LOAD_FAILED", "RUL_SYMBOL_NOT_FOUND", "RUL_INVALID_SYMBOL"]) {
    const mapped = mapRulError(rulCodedError(code, "load failure"), false, "load", "/opt/rsale/librsale_worker.so");
    expect(mapped.code).toBe("SPAWN_FAILED");
    expect(mapped.maybeRan).toBe(false);
    expect(mapped.message).toContain(code);
  }

  // Closed handle -> WORKER_CLOSED (maybeRan: false)
  const closedMapped = mapRulError(rulCodedError("RUL_MODULE_CLOSED", "closed"), true, "call");
  expect(closedMapped.code).toBe("WORKER_CLOSED");
  expect(closedMapped.maybeRan).toBe(false);

  // ABI version mismatch -> closes module and fails with SPAWN_FAILED
  let mismatchClosed = false;
  const badAbi = createFakeRulModule({
    abiVersion: 2,
    onClose: () => {
      mismatchClosed = true;
    },
  });
  const badAbiPool = new WorkerPool({ readers: 0, rulModule: badAbi.mod });
  const abiErr = await catchWorkerError(badAbiPool.ready());
  expect(abiErr.code).toBe("SPAWN_FAILED");
  expect(abiErr.maybeRan).toBe(false);
  expect(abiErr.message).toContain("expected 1, got 2");
  expect(mismatchClosed).toBe(true);
  await badAbiPool.close();

  // Every trap 70..=76 + ABI -1..-4 + auxiliary errors through live WorkerPool; module recovers after every trap!
  const injectedErrors: Array<{ code: string; status?: number; expectedMaybeRan: boolean }> = [
    { code: "RUL_TRAP_CONTRACT_FAILED", status: 70, expectedMaybeRan: true },
    { code: "RUL_TRAP_BOUNDS_OOB", status: 71, expectedMaybeRan: true },
    { code: "RUL_TRAP_INT_DIV_ERR", status: 72, expectedMaybeRan: true },
    { code: "RUL_TRAP_CAST_ERR", status: 73, expectedMaybeRan: true },
    { code: "RUL_TRAP_REGION_OOM", status: 74, expectedMaybeRan: true },
    { code: "RUL_TRAP_STACK_OVERFLOW", status: 75, expectedMaybeRan: true },
    { code: "RUL_TRAP_INDIRECT_CALL_OOB", status: 76, expectedMaybeRan: true },
    { code: "RUL_ABI_ERR_NULL_DESC", status: -1, expectedMaybeRan: false },
    { code: "RUL_ABI_ERR_BAD_PTR", status: -2, expectedMaybeRan: false },
    { code: "RUL_ABI_ERR_BOUNDS", status: -3, expectedMaybeRan: false },
    { code: "RUL_ABI_ERR_OVERLAP", status: -4, expectedMaybeRan: false },
    { code: "RUL_ABI_INVALID_RESULT", status: 0, expectedMaybeRan: true },
    { code: "RUL_OUTPUT_LEN_INVALID", expectedMaybeRan: true },
    { code: "RUL_OUT_CAPACITY_EXCEEDED", expectedMaybeRan: false },
    { code: "RUL_TASK_FAILED", expectedMaybeRan: true },
  ];

  let nextErr: { code: string; status?: number } | null = null;
  let nextFrameMode: "normal" | "reserved" | "frame_error" = "normal";
  const fake = createFakeRulModule({
    handle(frame) {
      if (nextErr !== null) {
        const cur = nextErr;
        nextErr = null;
        throw rulCodedError(cur.code, `injected ${cur.code}`, cur.status);
      }
      if (nextFrameMode === "reserved") {
        nextFrameMode = "normal";
        return encodeRwr1({ reserved: 0x00ff, payload: JSON.stringify({ id: frame.msg.id, ok: true }) });
      }
      if (nextFrameMode === "frame_error") {
        nextFrameMode = "normal";
        return encodeRwr1({ respFlags: RWR1_FRAME_ERROR, payload: "corrupt RWF1 length" });
      }
      return encodeRwr1({ payload: JSON.stringify({ id: frame.msg.id, ok: { healthy: true } }) });
    },
  });

  const pool = new WorkerPool({ readers: 0, rulModule: fake.mod });
  try {
    await pool.ready();
    for (const item of injectedErrors) {
      nextErr = item;
      const err = await catchWorkerError(pool.call("util.lower", { s: "A" }));
      expect(err.code).toBe("BAD_REPLY");
      expect(err.maybeRan).toBe(item.expectedMaybeRan);
      expect(err.message).toContain(item.code);
      if (item.status !== undefined) expect(err.message).toContain(`status=${item.status}`);
    }

    // reserved != 0 and RWR1_FRAME_ERROR map to BAD_REPLY
    nextFrameMode = "reserved";
    const resErr = await catchWorkerError(pool.call("util.lower", { s: "B" }));
    expect(resErr.code).toBe("BAD_REPLY");
    expect(resErr.message).toContain("non-zero reserved");

    nextFrameMode = "frame_error";
    const frameErr = await catchWorkerError(pool.call("util.lower", { s: "C" }));
    expect(frameErr.code).toBe("BAD_REPLY");
    expect(frameErr.message).toContain("corrupt RWF1 length");

    // Pool recovers completely after all traps/errors
    expect(await pool.call<{ healthy: boolean }>("util.lower", { s: "OK" })).toEqual({ healthy: true });
  } finally {
    await pool.close();
  }
});

// ---- 4. Concurrency: serialized writer vs parallel WAL readers, timeout safety, and safe closeDb/close ----

test("writer serializes calls per sqlite3*, readers run concurrently with writer on distinct ro sqlite3* handles", async () => {
  const writeGates = [deferred<void>(), deferred<void>(), deferred<void>()];
  const readGates = [deferred<void>(), deferred<void>()];
  const startedWrites: number[] = [];
  const startedReads: number[] = [];
  let writeIdx = 0;
  let readIdx = 0;

  let nextH = 1;
  let nextPtr = 0x1000_0000_0001_0000n;
  const openModes: string[] = [];

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op, args } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        const h = nextH++;
        const ptr = nextPtr;
        nextPtr += 0x1000n;
        openModes.push(String(args?.mode));
        return encodeRwr1({ outDbPtr: ptr, payload: JSON.stringify({ id, ok: { h } }) });
      }
      if (op === "db.close") {
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      if (op === "leads.create") {
        const i = writeIdx++;
        startedWrites.push(i);
        await writeGates[i]?.promise;
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { write: i } }) });
      }
      if (op === "leads.page") {
        const i = readIdx++;
        startedReads.push(i);
        await readGates[i]?.promise;
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { read: i } }) });
      }
      return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: true }) });
    },
  });

  const pool = new WorkerPool({
    readers: 2,
    cwd: "/tmp/rs-742-conc",
    rulModule: fake.mod,
  });

  try {
    await pool.ready();
    const db = await pool.openDb("rsale.db");

    // Launch 3 writes (serialized on writer) + 2 reads (parallel on reader1 & reader2) simultaneously
    const w0 = pool.call<{ write: number }>("leads.create", { h: db.h, name: "W0" });
    const w1 = pool.call<{ write: number }>("leads.create", { h: db.h, name: "W1" });
    const w2 = pool.call<{ write: number }>("leads.create", { h: db.h, name: "W2" });
    const r0 = pool.call<{ read: number }>("leads.page", { h: db.h });
    const r1 = pool.call<{ read: number }>("leads.page", { h: db.h });

    // Let microtasks dispatch
    await new Promise((r) => setTimeout(r, 20));
    // Writer must have dispatched ONLY w0 (w1 and w2 are strictly queued); both readers run concurrently!
    expect(startedWrites).toEqual([0]);
    expect(startedReads.sort()).toEqual([0, 1]);
    expect(fake.maxConcurrentGlobal).toBe(3);
    expect(fake.maxConcurrentPerPtr).toBe(1);

    // Release reads while writer is still busy
    readGates[0].resolve();
    readGates[1].resolve();
    expect(await r0).toEqual({ read: 0 });
    expect(await r1).toEqual({ read: 1 });
    expect(startedWrites).toEqual([0]);

    // Release writes one by one; strict FIFO serialization on writer
    writeGates[0].resolve();
    expect(await w0).toEqual({ write: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(startedWrites).toEqual([0, 1]);

    writeGates[1].resolve();
    expect(await w1).toEqual({ write: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(startedWrites).toEqual([0, 1, 2]);

    writeGates[2].resolve();
    expect(await w2).toEqual({ write: 2 });

    // Zero race on any sqlite3* pointer throughout entire test!
    expect(fake.maxConcurrentPerPtr).toBe(1);
    expect(openModes.filter((m) => m === "rw").length).toBe(1);
    expect(openModes.filter((m) => m === "ro").length).toBe(2);
  } finally {
    for (const g of writeGates) g.resolve();
    for (const g of readGates) g.resolve();
    await pool.close();
  }
});

test("timeout on in-flight call rejects caller immediately while lane waits for native call to finish before running next call or db.close", async () => {
  const slowGate = deferred<void>();
  const order: string[] = [];

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        order.push("db.open");
        return encodeRwr1({ outDbPtr: 0x1111n, payload: JSON.stringify({ id, ok: { h: 1 } }) });
      }
      if (op === "leads.create") {
        order.push("slow.start");
        await slowGate.promise;
        order.push("slow.end");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { slow: true } }) });
      }
      if (op === "leads.update") {
        order.push("next.start");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { next: true } }) });
      }
      if (op === "db.close") {
        order.push("db.close");
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });

  const pool = new WorkerPool({ readers: 0, cwd: "/tmp/rs-742-timeout", rulModule: fake.mod });
  try {
    await pool.ready();
    const db = await pool.openDb("rsale.db");

    const slowP = pool.call("leads.create", { h: db.h }, { timeoutMs: 25 });
    const nextP = pool.call("leads.update", { h: db.h }, { timeoutMs: 5000 });

    // Caller rejects immediately on timeout with maybeRan: true
    const err = await catchWorkerError(slowP);
    expect(err.code).toBe("TIMEOUT");
    expect(err.maybeRan).toBe(true);
    // Crucially: `next` MUST NOT have started while `slow` is still running on native thread!
    expect(order).toEqual(["db.open", "slow.start"]);

    // Now native call exits -> queued `next` runs safely afterwards
    slowGate.resolve();
    expect(await nextP).toEqual({ next: true });
    expect(order).toEqual(["db.open", "slow.start", "slow.end", "next.start"]);
    expect(fake.maxConcurrentPerPtr).toBe(1);
  } finally {
    slowGate.resolve();
    await pool.close();
  }
});

test("close() cancels queued calls immediately, waits for in-flight native call, runs db.close on every open sqlite3*, and closes RulModule strictly last", async () => {
  const inflightGate = deferred<void>();
  const events: string[] = [];
  let nextPtr = 0x5555_0000_0000_0001n;
  let nextH = 1;

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op, args } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        const h = nextH++;
        const ptr = nextPtr++;
        events.push(`db.open:${String(args?.mode)}`);
        return encodeRwr1({ outDbPtr: ptr, payload: JSON.stringify({ id, ok: { h } }) });
      }
      if (op === "leads.create") {
        events.push("write.start");
        await inflightGate.promise;
        events.push("write.end");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { id: 1 } }) });
      }
      if (op === "leads.update") {
        events.push("queued.should_not_run");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: true }) });
      }
      if (op === "leads.page") {
        events.push("read.ok");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { items: [] } }) });
      }
      if (op === "db.close") {
        events.push(`db.close:${frame.dbPtr.toString(16)}`);
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
    onClose() {
      events.push("RulModule.close");
    },
  });

  const pool = new WorkerPool({ readers: 1, cwd: "/tmp/rs-742-close", rulModule: fake.mod });
  await pool.ready();
  const db = await pool.openDb("rsale.db");
  // Touch reader1 so both writer (rw) and reader1 (ro) have open sqlite3* pointers
  await pool.call("leads.page", { h: db.h });

  const inflightWrite = pool.call("leads.create", { h: db.h });
  const queuedWrite = pool.call("leads.update", { h: db.h });
  await new Promise((r) => setTimeout(r, 15));
  expect(events).toContain("write.start");

  // Initiate close while write is in-flight and another write is queued
  const closeP = pool.close();

  // Queued write must reject immediately with WORKER_CLOSED (maybeRan: false)
  const queuedErr = await catchWorkerError(queuedWrite);
  expect(queuedErr.code).toBe("WORKER_CLOSED");
  expect(queuedErr.maybeRan).toBe(false);

  // In-flight write rejects with WORKER_CLOSED (maybeRan: true), while module is STILL OPEN waiting on native thread!
  const inflightErr = await catchWorkerError(inflightWrite);
  expect(inflightErr.code).toBe("WORKER_CLOSED");
  expect(inflightErr.maybeRan).toBe(true);
  expect(fake.mod.isOpen).toBe(true);
  expect(events).not.toContain("RulModule.close");

  // Release native thread -> db.close runs on BOTH writer and reader1 BEFORE RulModule.close!
  inflightGate.resolve();
  await closeP;

  expect(fake.mod.isOpen).toBe(false);
  expect(events).not.toContain("queued.should_not_run");
  const writeEndIdx = events.indexOf("write.end");
  const closeModIdx = events.indexOf("RulModule.close");
  const dbCloseIdxs = events.map((e, i) => (e.startsWith("db.close:") ? i : -1)).filter((i) => i >= 0);
  expect(dbCloseIdxs.length).toBe(2);
  expect(writeEndIdx).toBeGreaterThan(-1);
  expect(closeModIdx).toBe(events.length - 1);
  for (const i of dbCloseIdxs) {
    expect(i).toBeLessThan(closeModIdx);
  }
  // Writer's db.close specifically ran strictly AFTER write.end
  const writerCloseIdx = events.indexOf("db.close:5555000000000001");
  expect(writerCloseIdx).toBeGreaterThan(writeEndIdx);
  expect(fake.maxConcurrentPerPtr).toBe(1);
});

test("closeDb() waits for in-flight call on that db, rejects queued calls for it, closes sqlite3*, and keeps RulModule open", async () => {
  const inflightGate = deferred<void>();
  const order: string[] = [];

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        order.push("db.open");
        return encodeRwr1({ outDbPtr: 0x2222n, payload: JSON.stringify({ id, ok: { h: 1 } }) });
      }
      if (op === "leads.create") {
        order.push("inflight.start");
        await inflightGate.promise;
        order.push("inflight.end");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { ok: true } }) });
      }
      if (op === "leads.update") {
        order.push("queued.should_not_run");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: true }) });
      }
      if (op === "db.close") {
        order.push(`db.close:${frame.dbPtr.toString(16)}`);
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });

  const pool = new WorkerPool({ readers: 0, cwd: "/tmp/rs-742-closedb", rulModule: fake.mod });
  try {
    await pool.ready();
    const db = await pool.openDb("rsale.db");

    const inflightP = pool.call("leads.create", { h: db.h });
    const queuedP = pool.call("leads.update", { h: db.h });
    await new Promise((r) => setTimeout(r, 15));

    const closeDbP = pool.closeDb(db);
    // Queued op for the closed db rejects immediately without touching native thread
    const queuedErr = await catchWorkerError(queuedP);
    expect(queuedErr.code).toBe("INVALID_CALL");
    expect(queuedErr.maybeRan).toBe(false);
    expect(order).toEqual(["db.open", "inflight.start"]);

    inflightGate.resolve();
    expect(await inflightP).toEqual({ ok: true });
    await closeDbP;

    expect(order).toEqual(["db.open", "inflight.start", "inflight.end", "db.close:2222"]);
    expect(fake.mod.isOpen).toBe(true);
    expect(fake.maxConcurrentPerPtr).toBe(1);
  } finally {
    inflightGate.resolve();
    await pool.close();
  }
});

test("close() during in-flight db.open still closes the newly returned sqlite3* before RulModule.close() (0 leak)", async () => {
  const openGate = deferred<void>();
  const events: string[] = [];

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        events.push("db.open.start");
        await openGate.promise;
        events.push("db.open.end");
        return encodeRwr1({ outDbPtr: 0x9999n, payload: JSON.stringify({ id, ok: { h: 1 } }) });
      }
      if (op === "db.close") {
        events.push(`db.close:${frame.dbPtr.toString(16)}`);
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
    onClose() {
      events.push("RulModule.close");
    },
  });

  const pool = new WorkerPool({ readers: 0, cwd: "/tmp/rs-742-midopen", rulModule: fake.mod });
  await pool.ready();
  const openP = pool.openDb("rsale.db");
  await new Promise((r) => setTimeout(r, 15));
  expect(events).toEqual(["db.open.start"]);

  const closeP = pool.close();
  const openErr = await catchWorkerError(openP);
  expect(openErr.code).toBe("WORKER_CLOSED");
  expect(fake.mod.isOpen).toBe(true);

  openGate.resolve();
  await closeP;
  expect(events).toEqual(["db.open.start", "db.open.end", "db.close:9999", "RulModule.close"]);
  expect(fake.mod.isOpen).toBe(false);
});

test("AbortSignal cancels queued call (maybeRan: false) and in-flight call (maybeRan: true) without overlapping native calls, and lazy reader reaps its ro handle", async () => {
  const gate = deferred<void>();
  let nextH = 1;
  let nextPtr = 0x7777_0001n;
  const closedPtrs: bigint[] = [];
  const order: string[] = [];

  const fake = createFakeRulModule({
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        const h = nextH++;
        const ptr = nextPtr++;
        return encodeRwr1({ outDbPtr: ptr, payload: JSON.stringify({ id, ok: { h } }) });
      }
      if (op === "db.close") {
        closedPtrs.push(frame.dbPtr);
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      if (op === "leads.create") {
        order.push("create.start");
        await gate.promise;
        order.push("create.end");
        return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { ok: true } }) });
      }
      return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { op } }) });
    },
  });

  const makeSignal = () => {
    const listeners = new Set<() => void>();
    const sig = {
      aborted: false,
      addEventListener(_type: "abort", fn: () => void) {
        listeners.add(fn);
      },
      removeEventListener(_type: "abort", fn: () => void) {
        listeners.delete(fn);
      },
      abort() {
        sig.aborted = true;
        for (const fn of [...listeners]) fn();
      },
    };
    return sig;
  };

  const pool = new WorkerPool({
    cwd: "/tmp/rs-742-abort",
    lazyReaderIdleMs: 40,
    rulModule: fake.mod,
  });
  try {
    await pool.ready();
    const db = await pool.openDb("rsale.db");

    const sigInflight = makeSignal();
    const sigQueued = makeSignal();
    const pInflight = pool.call("leads.create", { h: db.h }, { signal: sigInflight });
    const pQueued = pool.call("leads.update", { h: db.h }, { signal: sigQueued });
    // Concurrent read while writer is busy triggers lazy reader1
    const pLazyRead = pool.call<{ op: string }>("leads.page", { h: db.h });
    await new Promise((r) => setTimeout(r, 15));

    // Abort queued call first (maybeRan: false), then in-flight call (maybeRan: true)
    sigQueued.abort();
    const qErr = await catchWorkerError(pQueued);
    expect(qErr.code).toBe("CANCELLED");
    expect(qErr.maybeRan).toBe(false);

    sigInflight.abort();
    const iErr = await catchWorkerError(pInflight);
    expect(iErr.code).toBe("CANCELLED");
    expect(iErr.maybeRan).toBe(true);

    // Lazy reader1 ran concurrently while writer was blocked
    expect(await pLazyRead).toEqual({ op: "leads.page" });
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer", "reader1"]);

    // Wait for idle reap of reader1 -> its ro sqlite3* closes while RulModule remains open
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.stats().workers.map((w) => w.name)).toEqual(["writer"]);
    expect(closedPtrs).toContain(0x7777_0002n);
    expect(fake.mod.isOpen).toBe(true);

    gate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(order).toEqual(["create.start", "create.end"]);
    expect(fake.maxConcurrentPerPtr).toBe(1);
  } finally {
    gate.resolve();
    await pool.close();
  }
});

// ---- 5. RS #740 baseDir (no chdir) & fail-closed validation ----

test("baseDir is passed via RWF1 on db.open without chdir(), falls back to dataDir, and fails closed when missing or relative", async () => {
  const fake = createFakeRulModule();
  const userDir = "/home/user/.local/share/rsale/users/11111111-2222-4333-8444-555555555555";
  const pool = new WorkerPool({
    readers: 0,
    cwd: userDir,
    rulModule: fake.mod,
  });
  try {
    await pool.ready();
    const db = await pool.openDb("rsale.db");
    await pool.call("leads.owners", { h: db.h });

    const openCall = fake.calls.find((c) => c.frame.msg.op === "db.open");
    expect(openCall?.frame.flags).toBe(RWF1_FLAG_HAS_BASE_DIR);
    expect(openCall?.frame.baseDir).toBe(userDir);
    expect(openCall?.frame.dbHandleH).toBe(0n);
    expect(openCall?.frame.dbPtr).toBe(0n);

    const queryCall = fake.calls.find((c) => c.frame.msg.op === "leads.owners");
    expect(queryCall?.frame.flags).toBe(0);
    expect(queryCall?.frame.baseDir).toBe("");
    expect(queryCall?.frame.dbHandleH).toBe(1n);
    expect(queryCall?.frame.dbPtr).not.toBe(0n);
  } finally {
    await pool.close();
  }

  // Fallback to readDataDir when cwd omitted
  const fake2 = createFakeRulModule();
  const fallbackPool = new WorkerPool({
    readers: 0,
    readDataDir: () => "/var/lib/rsale/default",
    rulModule: fake2.mod,
  });
  try {
    await fallbackPool.openDb("rsale.db");
    expect(fake2.calls.find((c) => c.frame.msg.op === "db.open")?.frame.baseDir).toBe("/var/lib/rsale/default");
  } finally {
    await fallbackPool.close();
  }

  // Fail-closed: relative, empty, or control-char cwd rejected synchronously
  for (const badCwd of ["", "relative/dir", "./local", "/tmp/bad\u0000dir", "\\\\server\\share"]) {
    let thrown: unknown = null;
    try {
      new WorkerPool({ cwd: badCwd, rulModule: createFakeRulModule().mod });
    } catch (e) {
      thrown = e;
    }
    expect(thrown instanceof WorkerError).toBe(true);
    expect((thrown as WorkerError).code).toBe("INVALID_CALL");
  }

  // Fail-closed: missing/empty dataDir fails db.open with INVALID_CALL
  const noDirPool = new WorkerPool({
    readers: 0,
    readDataDir: () => undefined,
    rulModule: createFakeRulModule().mod,
  });
  try {
    const err = await catchWorkerError(noDirPool.openDb("rsale.db"));
    expect(err.code).toBe("INVALID_CALL");
    expect(err.maybeRan).toBe(false);
  } finally {
    await noDirPool.close();
  }
});

// ---- 6. Cross-platform shared library locator & default transport selection ----

test("cross-platform librsale_worker locator handles Linux/macOS/Windows, RSALE_WORKER_LIB + legacy fallback, and rejects unsafe paths", () => {
  expect(WORKER_LIB_BASE).toBe("librsale_worker");
  expect(WORKER_LIB_PROGRAM).toBe("/opt/rsale/librsale_worker.so");
  expect(WORKER_LIB_ENV).toBe("RSALE_WORKER_LIB");

  expect(workerLibFileName("linux")).toBe("librsale_worker.so");
  expect(workerLibFileName("macos")).toBe("librsale_worker.dylib");
  expect(workerLibFileName("darwin")).toBe("librsale_worker.dylib");
  expect(workerLibFileName("windows")).toBe("librsale_worker.dll");
  expect(workerLibFileName("win32")).toBe("librsale_worker.dll");

  expect(packagedLibPath("/opt/rsale", "linux")).toBe("/opt/rsale/librsale_worker.so");
  expect(packagedLibPath("/Applications/RSale.app/Contents/MacOS", "macos")).toBe(
    "/Applications/RSale.app/Contents/MacOS/librsale_worker.dylib",
  );
  expect(packagedLibPath("C:\\Program Files\\RSale", "windows")).toBe(
    "C:\\Program Files\\RSale\\librsale_worker.dll",
  );
  expect(packagedLibPath("C:/RSale/", "windows")).toBe("C:/RSale/librsale_worker.dll");

  expect(normalizeLibPath("/tmp/build/librsale_worker", "linux")).toBe("/tmp/build/librsale_worker.so");
  expect(normalizeLibPath("/Applications/RSale/librsale_worker", "darwin")).toBe(
    "/Applications/RSale/librsale_worker.dylib",
  );
  expect(normalizeLibPath("C:\\RSale\\librsale_worker", "windows")).toBe("C:\\RSale\\librsale_worker.dll");

  // Default Linux
  expect(resolveWorkerLibPath(undefined, "linux")).toBe("/opt/rsale/librsale_worker.so");
  // Non-Linux without override fails closed
  expect(() => resolveWorkerLibPath(undefined, "macos")).toThrow("librsale_worker.dylib");
  expect(() => resolveWorkerLibPath(undefined, "windows")).toThrow("librsale_worker.dll");
  // Explicit absolute override
  expect(resolveWorkerLibPath("/tmp/custom/librsale_worker.so", "linux")).toBe("/tmp/custom/librsale_worker.so");
  expect(resolveWorkerLibPath("/Applications/RSale.app/Contents/MacOS/librsale_worker.dylib", "macos")).toBe(
    "/Applications/RSale.app/Contents/MacOS/librsale_worker.dylib",
  );
  expect(resolveWorkerLibPath("C:\\RSale\\librsale_worker.dll", "windows")).toBe("C:\\RSale\\librsale_worker.dll");
  // Env map override: RSALE_WORKER_LIB wins over silent legacy RUSTSALE_WORKER_LIB
  expect(
    resolveWorkerLibPath(undefined, "linux", {
      RSALE_WORKER_LIB: "/opt/new/librsale_worker.so",
      RUSTSALE_WORKER_LIB: "/opt/old/librsale_worker.so",
    }),
  ).toBe("/opt/new/librsale_worker.so");
  expect(
    resolveWorkerLibPath(undefined, "macos", {
      RUSTSALE_WORKER_LIB: "/opt/legacy/librsale_worker.dylib",
    }),
  ).toBe("/opt/legacy/librsale_worker.dylib");

  // Refuses bare names, relative paths, UNC paths, empty strings, and control chars
  for (const bad of [
    "",
    "librsale_worker.so",
    "./librsale_worker.so",
    "../librsale_worker.so",
    "~/librsale_worker.so",
    "/opt/rsale/lib\u0000.so",
    "/opt/rsale/lib\n.so",
    "\\\\server\\share\\librsale_worker.dll",
  ]) {
    expect(() => resolveWorkerLibPath(bad, "linux")).toThrow("not an absolute path");
  }
});

test("WorkerPool defaults to in-process nsh-rul transport, calls openRulModule with resolved path, and integrates with startWorkerCore", async () => {
  const openedPaths: string[] = [];
  const fake = createFakeRulModule();
  await stopWorkerCore();
  const core = await startWorkerCore({
    dbPath: "rsale.db",
    cwd: "/tmp/rs-742-core",
    pool: {
      platform: "linux",
      libPath: "/tmp/build/librsale_worker.so",
      openRulModule: (p) => {
        openedPaths.push(p);
        return fake.mod;
      },
    },
  });

  try {
    expect(core.pool.transport).toBe("in-process");
    expect(openedPaths).toEqual(["/tmp/build/librsale_worker.so"]);
    expect(fake.calls.some((c) => c.symbol === RUL_CALL_SYMBOL && c.frame.msg.op === "db.open")).toBe(true);
    const res = await core.pool.call<{ op: string }>("leads.owners", { h: core.db.h });
    expect(res.op).toBe("leads.owners");
  } finally {
    await stopWorkerCore();
  }
  expect(fake.mod.isOpen).toBe(false);
  expect(fake.openPtrs.size).toBe(0);
  expect(fake.closedPtrs.length).toBe(1);
});

test("multi-DB handle collision on one lane remaps to a distinct valid RLFX handle with 0 sqlite3* leak", async () => {
  const fixedH = Number((1n << 33n) | (1n << 4n)); // slot=0, gen=1, nonce=1 (simulated 20-bit nonce collision)
  let nextPtr = 0x3333_0000_0000_0001n;
  const closedPtrs: bigint[] = [];
  const seenQueryPtrs: bigint[] = [];

  const fake = createFakeRulModule({
    handle(frame) {
      const { id, op } = frame.msg;
      if (op === "ping") return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      if (op === "db.open") {
        const ptr = nextPtr++;
        return encodeRwr1({ outDbPtr: ptr, payload: JSON.stringify({ id, ok: { h: fixedH } }) });
      }
      if (op === "db.close") {
        closedPtrs.push(frame.dbPtr);
        return encodeRwr1({ outDbPtr: 0n, payload: JSON.stringify({ id, ok: { closed: true } }) });
      }
      seenQueryPtrs.push(frame.dbPtr);
      return encodeRwr1({ outDbPtr: frame.dbPtr, payload: JSON.stringify({ id, ok: { ptr: frame.dbPtr.toString(16) } }) });
    },
  });

  const pool = new WorkerPool({ readers: 0, cwd: "/tmp/rs-742-multidb", rulModule: fake.mod });
  try {
    await pool.ready();
    const db1 = await pool.openDb("rsale.db");
    const db2 = await pool.openDb("administrative-catalog/catalog.db");
    const r1 = await pool.call<{ ptr: string }>("leads.owners", { h: db1.h });
    const r2 = await pool.call<{ ptr: string }>("leads.owners", { h: db2.h });
    expect(r1.ptr).toBe("3333000000000001");
    expect(r2.ptr).toBe("3333000000000002");
    expect(seenQueryPtrs).toEqual([0x3333_0000_0000_0001n, 0x3333_0000_0000_0002n]);
  } finally {
    await pool.close();
  }
  // Both distinct sqlite3* handles must have been closed cleanly on pool.close()
  expect(closedPtrs.sort()).toEqual([0x3333_0000_0000_0001n, 0x3333_0000_0000_0002n]);
});
