// RS #743 (Wave 2): Unit tests for in-process `nsh-rul` (`RLFX` v1 `RWF1`/`RWR1`) transport
// for `media` & `util` sidecars: cross-platform locator, RWR1 `OK_WITH_EVENTS` NDJSON forwarding,
// adaptive `outCapacity` + mutating upfront cap, ABI/trap error mapping, RS #451 `media.sweepSpools`,
// RS #740 user-switch `media.cleanupWaQr` + `RulModule.close()`, non-blocking `rsale_util_try_reap`,
// error shape parity (`-121`, `-312`, string err), timeout/abort memory safety, zero 45s idle-reap,
// and override compatibility (`useRulSidecarCaller`, `useRulSidecarFactory`, `useEngineCaller`).
import { expect, test } from "nsh/test";
import {
  IN_PROCESS_SIDECAR_KINDS,
  MEDIA_LIB_BASE,
  MEDIA_LIB_ENV,
  MEDIA_LIB_PROGRAM,
  UTIL_LIB_BASE,
  UTIL_LIB_ENV,
  UTIL_LIB_PROGRAM,
  normalizeSidecarLibPath,
  packagedSidecarLibPath,
  resolveSidecarLibPath,
  sidecarLibFileName,
} from "./sidecars/locate";
import {
  MEDIA_ABI_VERSION_SYMBOL,
  MEDIA_CALL_SYMBOL,
  RWF1_FLAG_HAS_BASE_DIR,
  RWF1_HEADER_BYTES,
  RWF1_MAGIC,
  RWR1_BUFFER_TOO_SMALL,
  RWR1_FRAME_ERROR,
  RWR1_HEADER_BYTES,
  RWR1_MAGIC,
  RWR1_OK_COMPLETE,
  RWR1_OK_WITH_EVENTS,
  RulInProcessSidecar,
  SIDECAR_ABI_VERSION,
  SIDECAR_MAX_REPLY_BYTES,
  SIDECAR_OUT_CAPACITY_LARGE_READ,
  SIDECAR_OUT_CAPACITY_MUTATING,
  SIDECAR_OUT_CAPACITY_READ,
  UTIL_ABI_VERSION_SYMBOL,
  UTIL_CALL_SYMBOL,
  UTIL_TRY_REAP_SYMBOL,
  decodeSidecarRwr1,
  encodeRwf1,
  initialSidecarOutCapacity,
  isRetryableSidecarReadOp,
  mapRulError,
  type RulModuleLike,
} from "./sidecars/rulTransport";
import { RulSidecarClient } from "./sidecars/rulSidecar";
import { onLocalEvent } from "./stores/coreEvents";
import { CoreError } from "./stores/coreError";
import { mapEngineError } from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { GapError, openWith, utilOpenDetached } from "./stores/gapShims";
import {
  callMediaWorker,
  callUtilWorker,
  ensureMediaWorkerReady,
  mediaWorkerProblem,
  mediaWorkerState,
  resetAllRulSidecarOverrides,
  rulInProcessSidecar,
  setRulSidecarDataDir,
  stopAllRulSidecars,
  stopUserRulSidecars,
  useInProcessSidecarOptions,
  useRulSidecarCaller,
  useRulSidecarFactory,
  utilWorkerProblem,
  utilWorkerState,
} from "./stores/rulSidecars";
import type { ChildLike } from "./worker/client";
import { WorkerError } from "./worker/errors";
import type { Timers } from "./zalo/supervisor";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class ManualClock implements Timers {
  private t = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  set(fn: () => void, ms: number): unknown {
    this.seq += 1;
    this.timers.set(this.seq, { at: this.t + ms, fn });
    return this.seq;
  }

  clear(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  now(): number {
    return this.t;
  }

  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers) {
        if (e[1].at <= end && (next === null || e[1].at < next[1].at)) next = e;
      }
      if (next === null) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
    this.t = end;
  }

  get pending(): number {
    return this.timers.size;
  }
}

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
  outAux?: bigint;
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
  view.setBigInt64(8, opts.outAux ?? 0n, true);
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

interface RecordedSidecarCall {
  symbol: string;
  outCapacity: number;
  frame: DecodedRwf1;
}

interface FakeSidecarHooks {
  kind: "media" | "util";
  abiVersion?: number | (() => number);
  handle?: (
    frame: DecodedRwf1,
    outCapacity: number,
    callIndex: number,
  ) => Promise<Uint8Array> | Uint8Array;
  onTryReap?: (pid: number) => number;
  onClose?: () => void;
}

function createFakeSidecarModule(hooks: FakeSidecarHooks) {
  let open = true;
  const calls: RecordedSidecarCall[] = [];
  const reapCalls: number[] = [];
  const timeline: string[] = [];
  let activeCalls = 0;
  let maxConcurrent = 0;

  const expectedAbiSym = hooks.kind === "media" ? MEDIA_ABI_VERSION_SYMBOL : UTIL_ABI_VERSION_SYMBOL;
  const expectedCallSym = hooks.kind === "media" ? MEDIA_CALL_SYMBOL : UTIL_CALL_SYMBOL;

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
      throw new Error("sync callBytes must not be used for in-process sidecar calls");
    },
    async callBytesAsync(symbol: string, input: Uint8Array, outCapacity: number): Promise<Uint8Array> {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      expect(symbol).toBe(expectedCallSym);
      const frame = decodeRwf1(input);
      const idx = calls.length;
      calls.push({ symbol, outCapacity, frame });
      timeline.push(`call:${frame.msg.op}`);

      activeCalls += 1;
      if (activeCalls > maxConcurrent) maxConcurrent = activeCalls;
      try {
        if (hooks.handle !== undefined) {
          return await hooks.handle(frame, outCapacity, idx);
        }
        const { id, op, args } = frame.msg;
        return encodeRwr1({
          payload: JSON.stringify({ id, ok: { op, args: args ?? null, baseDir: frame.baseDir } }),
        });
      } finally {
        activeCalls -= 1;
      }
    },
    callI64(symbol: string, args?: number[] | null): number {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      if (symbol === expectedAbiSym) {
        if (typeof hooks.abiVersion === "function") return hooks.abiVersion();
        return hooks.abiVersion ?? SIDECAR_ABI_VERSION;
      }
      if (hooks.kind === "util" && symbol === UTIL_TRY_REAP_SYMBOL) {
        const pid = args?.[0] ?? 0;
        reapCalls.push(pid);
        timeline.push(`reap:${pid}`);
        if (hooks.onTryReap !== undefined) return hooks.onTryReap(pid);
        return pid;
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
    reapCalls,
    timeline,
    get maxConcurrent() {
      return maxConcurrent;
    },
  };
}

async function cleanupStores(): Promise<void> {
  useEngineCaller(null);
  await stopAllRulSidecars();
  resetAllRulSidecarOverrides();
  setRulSidecarDataDir(null);
}

// ---- 1. Cross-platform locator Linux / macOS / Windows ----

test("RS #743: cross-platform librsale_media & librsale_util locator resolves Linux/macOS/Windows, env priority, and rejects unsafe paths", () => {
  expect(IN_PROCESS_SIDECAR_KINDS).toContain("media");
  expect(IN_PROCESS_SIDECAR_KINDS).toContain("util");
  expect(MEDIA_LIB_BASE).toBe("librsale_media");
  expect(MEDIA_LIB_PROGRAM).toBe("/opt/rsale/librsale_media.so");
  expect(MEDIA_LIB_ENV).toBe("RSALE_MEDIA_LIB");
  expect(UTIL_LIB_BASE).toBe("librsale_util");
  expect(UTIL_LIB_PROGRAM).toBe("/opt/rsale/librsale_util.so");
  expect(UTIL_LIB_ENV).toBe("RSALE_UTIL_LIB");

  expect(sidecarLibFileName("media", "linux")).toBe("librsale_media.so");
  expect(sidecarLibFileName("media", "macos")).toBe("librsale_media.dylib");
  expect(sidecarLibFileName("media", "darwin")).toBe("librsale_media.dylib");
  expect(sidecarLibFileName("media", "windows")).toBe("librsale_media.dll");
  expect(sidecarLibFileName("media", "win32")).toBe("librsale_media.dll");

  expect(sidecarLibFileName("util", "linux")).toBe("librsale_util.so");
  expect(sidecarLibFileName("util", "macos")).toBe("librsale_util.dylib");
  expect(sidecarLibFileName("util", "darwin")).toBe("librsale_util.dylib");
  expect(sidecarLibFileName("util", "windows")).toBe("librsale_util.dll");
  expect(sidecarLibFileName("util", "win32")).toBe("librsale_util.dll");

  expect(packagedSidecarLibPath("/opt/rsale", "media", "linux")).toBe("/opt/rsale/librsale_media.so");
  expect(packagedSidecarLibPath("/Applications/RSale.app/Contents/MacOS", "util", "macos")).toBe(
    "/Applications/RSale.app/Contents/MacOS/librsale_util.dylib",
  );
  expect(packagedSidecarLibPath("C:\\Program Files\\RSale", "media", "windows")).toBe(
    "C:\\Program Files\\RSale\\librsale_media.dll",
  );
  expect(packagedSidecarLibPath("C:/RSale/", "util", "win32")).toBe("C:/RSale/librsale_util.dll");
  expect(() => packagedSidecarLibPath("relative/dir", "media", "linux")).toThrow("not an absolute path");

  expect(normalizeSidecarLibPath("media", "/tmp/build/librsale_media", "linux")).toBe(
    "/tmp/build/librsale_media.so",
  );
  expect(normalizeSidecarLibPath("media", "/Applications/RSale/librsale_media", "darwin")).toBe(
    "/Applications/RSale/librsale_media.dylib",
  );
  expect(normalizeSidecarLibPath("util", "C:\\RSale\\librsale_util", "windows")).toBe(
    "C:\\RSale\\librsale_util.dll",
  );

  // Linux defaults
  expect(resolveSidecarLibPath("media", undefined, "linux")).toBe("/opt/rsale/librsale_media.so");
  expect(resolveSidecarLibPath("util", undefined, "linux")).toBe("/opt/rsale/librsale_util.so");

  // Non-Linux without override fails closed
  expect(() => resolveSidecarLibPath("media", undefined, "macos")).toThrow("librsale_media.dylib");
  expect(() => resolveSidecarLibPath("util", undefined, "windows")).toThrow("librsale_util.dll");

  // RSALE_*_LIB wins over silent legacy RUSTSALE_*_LIB
  expect(
    resolveSidecarLibPath("media", undefined, "linux", {
      RSALE_MEDIA_LIB: "/opt/new/librsale_media.so",
      RUSTSALE_MEDIA_LIB: "/opt/old/librsale_media.so",
    }),
  ).toBe("/opt/new/librsale_media.so");
  expect(
    resolveSidecarLibPath("media", undefined, "macos", {
      RUSTSALE_MEDIA_LIB: "/opt/legacy/librsale_media.dylib",
    }),
  ).toBe("/opt/legacy/librsale_media.dylib");
  expect(
    resolveSidecarLibPath("util", undefined, "linux", {
      RSALE_UTIL_LIB: "/opt/new/librsale_util.so",
      RUSTSALE_UTIL_LIB: "/opt/old/librsale_util.so",
    }),
  ).toBe("/opt/new/librsale_util.so");
  expect(
    resolveSidecarLibPath("util", undefined, "windows", {
      RUSTSALE_UTIL_LIB: "C:\\Legacy\\librsale_util",
    }),
  ).toBe("C:\\Legacy\\librsale_util.dll");

  // Reject bare names, relative paths, UNC paths, empty strings, and control chars
  for (const kind of IN_PROCESS_SIDECAR_KINDS) {
    for (const bad of [
      "",
      `librsale_${kind}.so`,
      `./librsale_${kind}.so`,
      `../librsale_${kind}.so`,
      `~/librsale_${kind}.so`,
      `/opt/rsale/lib\u0000_${kind}.so`,
      `/opt/rsale/lib\n_${kind}.so`,
      `\\\\server\\share\\librsale_${kind}.dll`,
    ]) {
      expect(() => resolveSidecarLibPath(kind, bad, "linux")).toThrow("not an absolute path");
    }
  }
});

// ---- 2. RWF1 / RWR1 framing & fail-closed decodeSidecarRwr1 ----

test("RS #743: RWF1/RWR1 framing supports OK_COMPLETE, BUFFER_TOO_SMALL, FRAME_ERROR, OK_WITH_EVENTS=4 and fail-closes invalid frames", () => {
  const req = encodeRwf1({
    dbHandleH: 0,
    dbPtr: 0n,
    baseDir: "/tmp/rs-743-user-a",
    json: JSON.stringify({ id: 1, op: "util.hardwareId" }),
  });
  const reqView = new DataView(req.buffer, req.byteOffset, req.byteLength);
  expect(reqView.getUint32(0, true)).toBe(RWF1_MAGIC);
  expect(reqView.getUint32(4, true)).toBe(RWF1_FLAG_HAS_BASE_DIR);
  expect(req.byteLength).toBeGreaterThan(RWF1_HEADER_BYTES);

  // All 4 valid respFlags decode cleanly (including non-zero byteOffset slice)
  const okComplete = decodeSidecarRwr1(
    encodeRwr1({ respFlags: RWR1_OK_COMPLETE, outAux: 0n, payload: '{"id":1,"ok":true}\n' }),
  );
  expect(okComplete.respFlags).toBe(RWR1_OK_COMPLETE);
  expect(okComplete.outAux).toBe(0n);

  const tooSmall = decodeSidecarRwr1(
    encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: 120_000 }),
  );
  expect(tooSmall.respFlags).toBe(RWR1_BUFFER_TOO_SMALL);
  expect(tooSmall.fullJsonLen).toBe(120_000);

  const frameErr = decodeSidecarRwr1(
    encodeRwr1({ respFlags: RWR1_FRAME_ERROR, payload: "bad request" }),
  );
  expect(frameErr.respFlags).toBe(RWR1_FRAME_ERROR);

  const ndjson = '{"event":"lead-import-progress","data":{"done":1}}\n{"id":2,"ok":{"imported":1}}\n';
  const padded = new Uint8Array(256);
  const rawEvents = encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, outAux: 4242n, payload: ndjson });
  padded.set(rawEvents, 12);
  const okEvents = decodeSidecarRwr1(padded.subarray(12, 12 + rawEvents.byteLength));
  expect(okEvents.respFlags).toBe(RWR1_OK_WITH_EVENTS);
  expect(okEvents.outAux).toBe(4242n);
  expect(okEvents.outDbPtr).toBe(4242n);
  expect(decoder.decode(okEvents.payload)).toBe(ndjson);

  // Fail-closed cases
  expect(() => decodeSidecarRwr1(new Uint8Array(23))).toThrow("truncated");
  expect(() => decodeSidecarRwr1(encodeRwr1({ magic: 0x12345678, payload: "{}" }))).toThrow("invalid RWR1 magic");
  expect(() => decodeSidecarRwr1(encodeRwr1({ reserved: 1, payload: "{}" }))).toThrow("non-zero reserved");
  expect(() => decodeSidecarRwr1(encodeRwr1({ respFlags: 3, payload: "{}" }))).toThrow("unknown RWR1 resp_flags");
  expect(() => decodeSidecarRwr1(encodeRwr1({ respFlags: 8, payload: "{}" }))).toThrow("unknown RWR1 resp_flags");
  expect(() =>
    decodeSidecarRwr1(encodeRwr1({ respFlags: RWR1_OK_COMPLETE, fullJsonLen: 999, payload: "{}" })),
  ).toThrow("payload truncated");
  expect(() =>
    decodeSidecarRwr1(encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, fullJsonLen: 999, payload: "{}" })),
  ).toThrow("payload truncated");
});

// ---- 3. Adaptive outCapacity, 1x read retry, mutating upfront cap ----

test("RS #743: adaptive outCapacity gives pure reads 64/256 KiB + 1x retry and mutating ops 24 + 4 MiB upfront with 0 retries", async () => {
  for (const readOp of [
    "ping",
    "worker.info",
    "media.info",
    "engine.info",
    "util.hardwareId",
    "stagedAttachmentInfo",
    "conversationNetwork.stagedAttachmentInfo",
    "attachmentThumbnail",
    "conversationNetwork.attachmentThumbnail",
    "whatsappQrPngPath",
    "conversationNetwork.whatsappQrPngPath",
    "templates.testSmtpConnection",
  ]) {
    expect(isRetryableSidecarReadOp(readOp)).toBe(true);
    expect(initialSidecarOutCapacity(readOp)).toBe(SIDECAR_OUT_CAPACITY_READ);
  }
  for (const largeRead of ["importLeads.inspectFile", "backup.inspect"]) {
    expect(isRetryableSidecarReadOp(largeRead)).toBe(true);
    expect(initialSidecarOutCapacity(largeRead)).toBe(SIDECAR_OUT_CAPACITY_LARGE_READ);
  }
  for (const mutOp of [
    "conversationNetwork.stageAttachmentPaths",
    "conversationNetwork.discardStagedAttachment",
    "conversationNetwork.downloadAttachment",
    "conversationActions.sendMessage",
    "conversationNetwork.startDirect",
    "conversationNetwork.forwardMessage",
    "conversationNetwork.messageReactions",
    "conversationNetwork.importGroupMembers",
    "importLeads.execute",
    "importLeads.discardFile",
    "campaigns.sendEmailOutreach",
    "backup.create",
    "backup.stageBegin",
    "backup.restore",
    "system.openDetached",
    "media.sweepSpools",
    "media.cleanupWaQr",
    "util.bootSweep",
  ]) {
    expect(isRetryableSidecarReadOp(mutOp)).toBe(false);
    expect(initialSidecarOutCapacity(mutOp)).toBe(SIDECAR_OUT_CAPACITY_MUTATING);
  }

  let readAttempts = 0;
  let mutAttempts = 0;
  const fake = createFakeSidecarModule({
    kind: "util",
    handle(frame, outCapacity) {
      const { id, op } = frame.msg;
      if (op === "util.hardwareId") {
        readAttempts += 1;
        const body = JSON.stringify({ id, ok: { hwid: "a".repeat(70_000) } });
        const len = encoder.encode(body).byteLength;
        if (outCapacity < RWR1_HEADER_BYTES + len) {
          return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: len });
        }
        return encodeRwr1({ payload: body });
      }
      if (op === "importLeads.inspectFile") {
        return encodeRwr1({
          respFlags: RWR1_BUFFER_TOO_SMALL,
          fullJsonLen: SIDECAR_MAX_REPLY_BYTES + 1,
        });
      }
      if (op === "backup.create") {
        mutAttempts += 1;
        // Even if a buggy library returned BUFFER_TOO_SMALL on a mutating op, transport MUST NOT retry it!
        return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: 128_000 });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });

  const sidecar = new RulInProcessSidecar({
    kind: "util",
    dataDir: "/tmp/rs-743-cap",
    rulModule: fake.mod,
  });

  try {
    // 1. Pure read retries ONCE with exact 24 + fullJsonLen
    const res = await sidecar.call<{ hwid: string }>("util.hardwareId");
    expect(res.hwid.length).toBe(70_000);
    expect(readAttempts).toBe(2);
    const hwCalls = fake.calls.filter((c) => c.frame.msg.op === "util.hardwareId");
    expect(hwCalls[0]?.outCapacity).toBe(SIDECAR_OUT_CAPACITY_READ);
    expect(hwCalls[1]?.outCapacity).toBeGreaterThan(70_000);

    // 2. Over-cap reply fails with REPLY_TOO_LARGE without retry
    const bigErr = await catchWorkerError(sidecar.call("importLeads.inspectFile", { path: "/tmp/x.xlsx" }));
    expect(bigErr.code).toBe("REPLY_TOO_LARGE");
    expect(fake.calls.filter((c) => c.frame.msg.op === "importLeads.inspectFile").length).toBe(1);

    // 3. Mutating op receives 24 + 4 MiB upfront and NEVER retries
    const mutErr = await catchWorkerError(sidecar.call("backup.create", {}));
    expect(mutErr.code).toBe("BAD_REPLY");
    expect(mutAttempts).toBe(1);
    expect(fake.calls.find((c) => c.frame.msg.op === "backup.create")?.outCapacity).toBe(
      SIDECAR_OUT_CAPACITY_MUTATING,
    );
  } finally {
    await sidecar.close();
  }
});

// ---- 4. ABI version mismatch & nsh-rul trap/ABI error mapping ----

test("RS #743: ABI version mismatch closes RulModule and fails with SPAWN_FAILED; traps/ABI errors map cleanly and keep module alive", async () => {
  await cleanupStores();
  try {
    let closedOnMismatch = false;
    const badAbi = createFakeSidecarModule({
      kind: "media",
      abiVersion: 2,
      onClose: () => {
        closedOnMismatch = true;
      },
    });
    setRulSidecarDataDir("/tmp/rs-743-abi");
    useInProcessSidecarOptions("media", { openRulModule: () => badAbi.mod });

    const abiErr = await catchWorkerError(ensureMediaWorkerReady());
    expect(abiErr.code).toBe("SPAWN_FAILED");
    expect(abiErr.maybeRan).toBe(false);
    expect(abiErr.message).toContain("rsale_media_abi_version");
    expect(abiErr.message).toContain("expected 1, got 2");
    expect(closedOnMismatch).toBe(true);
    expect(mediaWorkerState()).toBe("dead");
    expect(mediaWorkerProblem()).toContain("expected 1, got 2");

    // Traps 70..=76 and ABI -1..-4 map cleanly and subsequent calls still succeed
    const injected: Array<{ code: string; status: number; maybeRan: boolean }> = [
      { code: "RUL_TRAP_CONTRACT_FAILED", status: 70, maybeRan: true },
      { code: "RUL_TRAP_BOUNDS_OOB", status: 71, maybeRan: true },
      { code: "RUL_TRAP_REGION_OOM", status: 74, maybeRan: true },
      { code: "RUL_ABI_ERR_NULL_DESC", status: -1, maybeRan: false },
      { code: "RUL_ABI_ERR_BOUNDS", status: -3, maybeRan: false },
    ];
    let step = 0;
    const trapFake = createFakeSidecarModule({
      kind: "util",
      handle(frame) {
        const cur = injected[step];
        if (cur !== undefined && frame.msg.op === "util.trap") {
          step += 1;
          throw rulCodedError(cur.code, `injected ${cur.code}`, cur.status);
        }
        return encodeRwr1({ payload: JSON.stringify({ id: frame.msg.id, ok: { alive: true } }) });
      },
    });
    useInProcessSidecarOptions("util", { openRulModule: () => trapFake.mod });
    for (const item of injected) {
      const err = await catchWorkerError(callUtilWorker("util.trap"));
      expect(err.code).toBe("BAD_REPLY");
      expect(err.maybeRan).toBe(item.maybeRan);
      expect(err.message).toContain(item.code);
    }
    expect(await callUtilWorker("util.hardwareId")).toEqual({ alive: true });
    expect(utilWorkerState()).toBe("running");
    expect(utilWorkerProblem()).toBeNull();

    // Direct mapRulError check for load error
    const loadMapped = mapRulError(
      rulCodedError("RUL_LOAD_FAILED", "dlopen failed"),
      false,
      "load",
      "/opt/rsale/librsale_util.so",
    );
    expect(loadMapped.code).toBe("SPAWN_FAILED");
    expect(loadMapped.maybeRan).toBe(false);
  } finally {
    await cleanupStores();
  }
});

// ---- 5. RS #451 media.sweepSpools + RS #740 user-switch cleanup ----

test("RS #743 + RS #451 + RS #740: ensureMediaWorkerReady sweeps once per user dataDir, stopUserRulSidecars cleans up & closes RulModule, new user sweeps again once", async () => {
  await cleanupStores();
  const opened: Array<{ path: string; fake: ReturnType<typeof createFakeSidecarModule> }> = [];
  try {
    useInProcessSidecarOptions("media", {
      libPath: "/tmp/test/librsale_media.so",
      openRulModule: (path) => {
        const fake = createFakeSidecarModule({ kind: "media" });
        opened.push({ path, fake });
        return fake.mod;
      },
    });

    // ---- User A ----
    const dirA = "/tmp/rs-743-users/11111111-aaaa-4111-8bbb-111111111111";
    setRulSidecarDataDir(dirA);
    expect(mediaWorkerState()).toBe("stopped");

    // 1. ensureMediaWorkerReady runs media.sweepSpools exactly ONCE before any staging write
    await ensureMediaWorkerReady();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.path).toBe("/tmp/test/librsale_media.so");
    expect(mediaWorkerState()).toBe("running");
    expect(opened[0]!.fake.calls.map((c) => c.frame.msg.op)).toEqual(["media.sweepSpools"]);
    expect(opened[0]!.fake.calls[0]!.frame.baseDir).toBe(dirA);

    // 2. Second ensureMediaWorkerReady + stageAttachmentPaths MUST NOT run media.sweepSpools again
    await ensureMediaWorkerReady();
    await callMediaWorker("conversationNetwork.stageAttachmentPaths", { conversationId: 1, paths: ["/tmp/a.png"] });
    expect(opened[0]!.fake.calls.map((c) => c.frame.msg.op)).toEqual([
      "media.sweepSpools",
      "conversationNetwork.stageAttachmentPaths",
    ]);

    // 3. RS #740 user switch: stopUserRulSidecars runs media.cleanupWaQr, resets sweptDataDir, closes RulModule
    await stopUserRulSidecars();
    expect(mediaWorkerState()).toBe("stopped");
    expect(opened[0]!.fake.mod.isOpen).toBe(false);
    expect(opened[0]!.fake.timeline).toEqual([
      "call:media.sweepSpools",
      "call:conversationNetwork.stageAttachmentPaths",
      "call:media.cleanupWaQr",
      "module.close",
    ]);

    // ---- User B ----
    const dirB = "/tmp/rs-743-users/22222222-cccc-4222-8ddd-222222222222";
    setRulSidecarDataDir(dirB);

    // Cold ping / media.info skip sweepSpools
    await callMediaWorker("ping");
    await callMediaWorker("media.info");
    expect(opened).toHaveLength(2);
    expect(opened[1]!.fake.calls.map((c) => c.frame.msg.op)).toEqual(["ping", "media.info"]);
    expect(rulInProcessSidecar("media").hasSweptSpools).toBe(false);

    // First real media op on cold User B automatically runs media.sweepSpools ONCE before the op
    await callMediaWorker("conversationNetwork.stageAttachmentPaths", { conversationId: 2, paths: ["/tmp/b.png"] });
    await callMediaWorker("conversationNetwork.downloadAttachment", { attachmentId: 9 });
    expect(opened[1]!.fake.calls.map((c) => c.frame.msg.op)).toEqual([
      "ping",
      "media.info",
      "media.sweepSpools",
      "conversationNetwork.stageAttachmentPaths",
      "conversationNetwork.downloadAttachment",
    ]);
    expect(opened[1]!.fake.calls[2]!.frame.baseDir).toBe(dirB);
    expect(rulInProcessSidecar("media").hasSweptSpools).toBe(true);
  } finally {
    await cleanupStores();
  }
});

// ---- 6. util NDJSON events (respFlags === 4) ----

test("RS #743: util RWR1_OK_WITH_EVENTS (respFlags=4) forwards lead-import-progress and email-outreach-* events in order to emitCoreEvent", async () => {
  await cleanupStores();
  const received: Array<{ name: string; data: unknown }> = [];
  const offGood = onLocalEvent((name, data) => received.push({ name, data }));
  const offBad = onLocalEvent(() => {
    throw new Error("boom in ui listener");
  });

  try {
    const fake = createFakeSidecarModule({
      kind: "util",
      handle(frame) {
        const { id, op } = frame.msg;
        if (op === "importLeads.execute") {
          const ndjson = [
            JSON.stringify({ event: "lead-import-progress", data: { phase: "parse", done: 1, total: 2 } }),
            JSON.stringify({ event: "lead-import-progress", data: { phase: "insert", done: 2, total: 2 } }),
            JSON.stringify({ id, ok: { imported: 2, skipped: 0 } }),
          ].join("\n") + "\n";
          return encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, payload: ndjson });
        }
        if (op === "campaigns.sendEmailOutreach") {
          const ndjson = [
            JSON.stringify({ event: "email-outreach-progress", data: { sent: 1, total: 1 } }),
            JSON.stringify({ event: "email-outreach-log", data: { leadId: 10, status: "sent" } }),
            JSON.stringify({ event: "email-outreach-complete", data: { sent: 1, failed: 0 } }),
            JSON.stringify({ id, ok: { sent: 1, failed: 0 } }),
          ].join("\n") + "\n";
          return encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, payload: ndjson });
        }
        return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      },
    });

    setRulSidecarDataDir("/tmp/rs-743-events");
    useInProcessSidecarOptions("util", { openRulModule: () => fake.mod });

    const importRes = await callUtilWorker("importLeads.execute", { file_path: "/tmp/leads.xlsx" });
    expect(importRes).toEqual({ imported: 2, skipped: 0 });

    const emailRes = await callUtilWorker("campaigns.sendEmailOutreach", { campaignId: 1 });
    expect(emailRes).toEqual({ sent: 1, failed: 0 });

    expect(received).toEqual([
      { name: "lead-import-progress", data: { phase: "parse", done: 1, total: 2 } },
      { name: "lead-import-progress", data: { phase: "insert", done: 2, total: 2 } },
      { name: "email-outreach-progress", data: { sent: 1, total: 1 } },
      { name: "email-outreach-log", data: { leadId: 10, status: "sent" } },
      { name: "email-outreach-complete", data: { sent: 1, failed: 0 } },
    ]);
  } finally {
    offGood();
    offBad();
    await cleanupStores();
  }
});

// ---- 7. util system.openDetached non-blocking PID reaping ----

test("RS #743: util system.openDetached tracks outAux PID, reaps via rsale_util_try_reap without leaking PIDs or timers, and cleans up on close()", async () => {
  const clock = new ManualClock();
  const exitAfterPoll = new Map<number, number>([
    [9001, 2], // exits on 2nd reap poll
    [9002, 1], // exits on 1st reap poll (via close())
  ]);
  const polls = new Map<number, number>();

  const fake = createFakeSidecarModule({
    kind: "util",
    handle(frame) {
      const { id, op, args } = frame.msg;
      if (op === "system.openDetached") {
        const pid =
          args?.target === "/tmp/a.pdf"
            ? 9001n
            : args?.target === "/tmp/overflow.pdf"
              ? 0x1_ffff_ffffn
              : 9002n;
        return encodeRwr1({ outAux: pid, payload: JSON.stringify({ id, ok: { opened: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: { op } }) });
    },
    onTryReap(pid) {
      const n = (polls.get(pid) ?? 0) + 1;
      polls.set(pid, n);
      return n >= (exitAfterPoll.get(pid) ?? 1) ? pid : 0;
    },
  });

  const sidecar = new RulInProcessSidecar({
    kind: "util",
    dataDir: "/tmp/rs-743-reap",
    rulModule: fake.mod,
    timers: clock,
    reapIntervalMs: 500,
  });

  // Before any openDetached: 0 pending PIDs, 0 timers
  await sidecar.call("util.hardwareId");
  expect(sidecar.pendingDetachedPids).toBe(0);
  expect(sidecar.hasReapTimer).toBe(false);
  expect(clock.pending).toBe(0);

  // Out-of-range outAux (> INT32_MAX, e.g. 0x1_ffff_ffff -> 32-bit -1) must be ignored and never reaped
  expect(await sidecar.call("system.openDetached", { kind: "file", target: "/tmp/overflow.pdf" })).toEqual({
    opened: true,
  });
  expect(sidecar.pendingDetachedPids).toBe(0);
  expect(sidecar.hasReapTimer).toBe(false);
  expect(clock.pending).toBe(0);
  expect(fake.reapCalls).toEqual([]);

  // First openDetached returns PID 9001 -> tracked and compact timer armed
  expect(await sidecar.call("system.openDetached", { kind: "file", target: "/tmp/a.pdf" })).toEqual({
    opened: true,
  });
  expect(sidecar.pendingDetachedPids).toBe(1);
  expect(sidecar.hasReapTimer).toBe(true);
  expect(clock.pending).toBe(1);

  // Next call polls rsale_util_try_reap(9001) -> rc=0 (still alive), stays tracked
  await sidecar.call("util.hardwareId");
  expect(sidecar.pendingDetachedPids).toBe(1);
  expect(fake.reapCalls).toEqual([9001]);

  // Timer tick polls rsale_util_try_reap(9001) -> rc=9001 (!= 0) -> removed and timer self-cancels (0 leak)
  clock.advance(500);
  expect(sidecar.pendingDetachedPids).toBe(0);
  expect(sidecar.hasReapTimer).toBe(false);
  expect(clock.pending).toBe(0);
  expect(fake.reapCalls).toEqual([9001, 9001]);

  // Second openDetached returns PID 9002 (still running until close())
  exitAfterPoll.set(9002, 1);
  expect(await sidecar.call("system.openDetached", { kind: "file", target: "/tmp/b.pdf" })).toEqual({
    opened: true,
  });
  expect(sidecar.pendingDetachedPids).toBe(1);
  expect(sidecar.hasReapTimer).toBe(true);

  // close() cancels timer, runs final best-effort reap, and closes RulModule
  await sidecar.close();
  expect(sidecar.pendingDetachedPids).toBe(0);
  expect(sidecar.hasReapTimer).toBe(false);
  expect(clock.pending).toBe(0);
  expect(fake.reapCalls).toEqual([9001, 9001, 9002]);
  expect(fake.mod.isOpen).toBe(false);
});

// ---- 8. Error shape parity with gapShims.ts (-120..-125) & mediaSpool.ts (-300..-327) ----

test("RS #743: structured error shape parity (-121, -124, -312, string err) matches gapShims.ts & mediaSpool.ts", async () => {
  await cleanupStores();
  try {
    const utilFake = createFakeSidecarModule({
      kind: "util",
      handle(frame) {
        const { id, args } = frame.msg;
        if (args?.target === "/etc/passwd") {
          return encodeRwr1({
            payload: JSON.stringify({ id, err: { code: -121, message: "path outside dataDir" } }),
          });
        }
        if (args?.target === "/tmp/no-xdg") {
          return encodeRwr1({
            payload: JSON.stringify({ id, err: { code: -124, message: "xdg-open failed" } }),
          });
        }
        return encodeRwr1({
          payload: JSON.stringify({ id, err: "plain domain error" }),
        });
      },
    });

    const mediaFake = createFakeSidecarModule({
      kind: "media",
      handle(frame) {
        const { id, op } = frame.msg;
        if (op === "media.sweepSpools") {
          return encodeRwr1({ payload: JSON.stringify({ id, ok: { swept: 0 } }) });
        }
        return encodeRwr1({
          payload: JSON.stringify({ id, err: { code: -312, message: "staged attachment expired" } }),
        });
      },
    });

    setRulSidecarDataDir("/tmp/rs-743-errors");
    useInProcessSidecarOptions("util", { openRulModule: () => utilFake.mod });
    useInProcessSidecarOptions("media", { openRulModule: () => mediaFake.mod });

    // -121 -> WorkerError(-121) -> gapShims openWith maps to GapError("invalid_request")
    const raw121 = await catchWorkerError(
      callUtilWorker("system.openDetached", { kind: "file", target: "/etc/passwd" }),
    );
    expect(raw121.code).toBe(-121);
    expect(raw121.message).toBe("path outside dataDir");

    let gap121: unknown = null;
    try {
      await openWith(
        { platform: "linux", run: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }), openDetached: utilOpenDetached() },
        "file",
        "/etc/passwd",
        "/tmp/rs-743-errors",
        "cannot open",
      );
    } catch (e) {
      gap121 = e;
    }
    expect(gap121 instanceof GapError).toBe(true);
    expect((gap121 as GapError).code).toBe("invalid_request");

    // -124 -> gapShims maps to GapError("unavailable")
    let gap124: unknown = null;
    try {
      await openWith(
        { platform: "linux", run: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }), openDetached: utilOpenDetached() },
        "file",
        "/tmp/no-xdg",
        "/tmp/rs-743-errors",
        "cannot open",
      );
    } catch (e) {
      gap124 = e;
    }
    expect(gap124 instanceof GapError).toBe(true);
    expect((gap124 as GapError).code).toBe("unavailable");

    // string err -> WorkerError("APP_ERROR", "plain domain error")
    const strErr = await catchWorkerError(callUtilWorker("util.hardwareId"));
    expect(strErr.code).toBe("APP_ERROR");
    expect(strErr.message).toBe("plain domain error");

    // -312 -> WorkerError(-312) -> mapEngineError maps to CoreError("not_found") for mediaSpool.ts
    const raw312 = await catchWorkerError(
      callMediaWorker("conversationNetwork.stagedAttachmentInfo", { stagedAttachmentId: "expired" }),
    );
    expect(raw312.code).toBe(-312);
    const mapped312 = mapEngineError(raw312);
    expect(mapped312 instanceof CoreError).toBe(true);
    expect((mapped312 as CoreError).code).toBe("not_found");
  } finally {
    await cleanupStores();
  }
});

// ---- 9. Timeout / Abort memory safety (0 UAF, close waits for in-flight native call) ----

test("RS #743: timeout/abort rejects caller immediately while close() strictly waits for in-flight native call before cleanupWaQr & RulModule.close()", async () => {
  const gate = deferred<void>();
  const events: string[] = [];

  const fake = createFakeSidecarModule({
    kind: "media",
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "media.sweepSpools") {
        events.push("sweep");
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { swept: 0 } }) });
      }
      if (op === "conversationNetwork.downloadAttachment") {
        events.push("download.start");
        await gate.promise;
        events.push("download.end");
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { localPath: "/tmp/a.png" } }) });
      }
      if (op === "media.cleanupWaQr") {
        events.push("cleanupWaQr");
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { cleaned: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
    onClose() {
      events.push("module.close");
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

  const sidecar = new RulInProcessSidecar({
    kind: "media",
    dataDir: "/tmp/rs-743-abort",
    rulModule: fake.mod,
  });

  await sidecar.ensureReady();
  const sigQueued = makeSignal();
  const pSlow = sidecar.call("conversationNetwork.downloadAttachment", { attachmentId: 1 }, { timeoutMs: 25 });
  const pQueued = sidecar.call("conversationNetwork.stagedAttachmentInfo", { stagedAttachmentId: "s1" }, { signal: sigQueued });

  // Wait for pSlow to enter native callBytesAsync and time out
  const slowErr = await catchWorkerError(pSlow);
  expect(slowErr.code).toBe("TIMEOUT");
  expect(slowErr.maybeRan).toBe(true);

  // Abort queued call -> rejects immediately with CANCELLED (maybeRan: false)
  sigQueued.abort();
  const qErr = await catchWorkerError(pQueued);
  expect(qErr.code).toBe("CANCELLED");
  expect(qErr.maybeRan).toBe(false);

  // Start close() while native downloadAttachment is STILL blocked -> module MUST stay open!
  const closeP = sidecar.close();
  await new Promise((r) => setTimeout(r, 15));
  expect(fake.mod.isOpen).toBe(true);
  expect(events).toEqual(["sweep", "download.start"]);

  // Release native call -> download finishes -> cleanupWaQr -> RulModule.close() strictly in order
  gate.resolve();
  await closeP;
  expect(fake.mod.isOpen).toBe(false);
  expect(fake.maxConcurrent).toBe(1);
  expect(events).toEqual(["sweep", "download.start", "download.end", "cleanupWaQr", "module.close"]);
});

// ---- 10. Zero 45s idle-reap & 100% override compatibility ----

test("RS #743: in-process media & util have zero 45s idle-reap and stay 100% compatible with useRulSidecarCaller / useRulSidecarFactory / useEngineCaller", async () => {
  await cleanupStores();
  try {
    const clock = new ManualClock();
    const utilFake = createFakeSidecarModule({ kind: "util" });
    setRulSidecarDataDir("/tmp/rs-743-compat");
    useInProcessSidecarOptions("util", { openRulModule: () => utilFake.mod, timers: clock });

    await callUtilWorker("util.hardwareId");
    expect(utilWorkerState()).toBe("running");
    expect(clock.pending).toBe(0);
    // Advance 10x 45s: in-process sidecar stays resident and never idle-reaps!
    clock.advance(450_000);
    expect(utilFake.mod.isOpen).toBe(true);
    expect(utilWorkerState()).toBe("running");

    // 1. useRulSidecarCaller wins over in-process & engine mocks
    const callerOps: string[] = [];
    useRulSidecarCaller("media", async (op) => {
      callerOps.push(op);
      return { from: "caller" };
    });
    expect(await callMediaWorker("conversationNetwork.stageAttachmentPaths")).toEqual({ from: "caller" });
    await ensureMediaWorkerReady(); // no-op under caller override
    expect(callerOps).toEqual(["conversationNetwork.stageAttachmentPaths"]);
    useRulSidecarCaller("media", null);

    // 2. useRulSidecarFactory routes to legacy RulSidecarClient child-process path
    let spawned = 0;
    const fakeChild = (): ChildLike => {
      spawned += 1;
      const listeners = new Map<string, Array<(p: never) => void>>();
      const fire = (ev: string, p: unknown) => {
        for (const fn of listeners.get(ev) ?? []) fn(p as never);
      };
      return {
        pid: 7777,
        write(data: string) {
          for (const line of data.split("\n")) {
            if (line.trim() === "") continue;
            const msg = JSON.parse(line) as { id?: unknown; op?: string };
            fire("stdout", JSON.stringify({ id: msg.id, ok: msg.op === "ping" ? "pong" : { via: "factory" } }));
          }
        },
        end() {
          fire("exit", { code: 0, signal: null });
        },
        kill() {
          fire("exit", { code: null, signal: "SIGTERM" });
        },
        on(ev: string, h: (p: never) => void) {
          const list = listeners.get(ev) ?? [];
          list.push(h);
          listeners.set(ev, list);
          return this;
        },
      };
    };
    useRulSidecarFactory("media", (opts) => new RulSidecarClient({ ...opts, idleTimeoutMs: 0, spawn: fakeChild }));
    expect(await callMediaWorker("media.testFactory")).toEqual({ via: "factory" });
    expect(spawned).toBe(1);

    // 3. After resetAllRulSidecarOverrides, useEngineCaller catches ops as legacy fallback
    await stopAllRulSidecars();
    resetAllRulSidecarOverrides();
    const engineOps: string[] = [];
    useEngineCaller(async (op) => {
      engineOps.push(op);
      return { via: "engine" };
    });
    await ensureMediaWorkerReady(); // no-op under engine caller mock
    expect(await callUtilWorker("util.hardwareId")).toEqual({ via: "engine" });
    expect(await callMediaWorker("conversationNetwork.downloadAttachment")).toEqual({ via: "engine" });
    expect(engineOps).toEqual(["util.hardwareId", "conversationNetwork.downloadAttachment"]);
  } finally {
    await cleanupStores();
  }
});
