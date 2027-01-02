// RS #744 (Wave 3): Comprehensive tests for in-process `nsh-rul` (`RLFX` v1 `RWF1`/`RWR1`) transport
// covering `license` (2-step non-blocking Google OAuth + NSH `openUrl` + preempt `cancelGoogleSignIn` /
// `signOut` / `oauthBegin` + `close()` `license.shutdown` + timeout/error mapping + RS #740 root pinning),
// `campaigns` (in-process `campaigns.claim`/`campaigns.complete` + RS #740 user-switch close),
// `fb_poller` (in-process `fb.pollOnce` + `RWR1_OK_WITH_EVENTS = 4` `conversation-invalidated` + RS #432/#437 +
// RS #740 user-switch close), cross-platform 5-lib locator, and minimal `app/nsh.json` capabilities.
import { expect, test } from "nsh/test";
import nshManifest from "./nsh.json";
import {
  CAMPAIGNS_LIB_BASE,
  CAMPAIGNS_LIB_ENV,
  CAMPAIGNS_LIB_PROGRAM,
  FB_POLLER_LIB_BASE,
  FB_POLLER_LIB_ENV,
  FB_POLLER_LIB_PROGRAM,
  IN_PROCESS_RUL_SIDECAR_KINDS,
  IN_PROCESS_SIDECAR_KINDS,
  LICENSE_LIB_BASE,
  LICENSE_LIB_ENV,
  LICENSE_LIB_PROGRAM,
  isInProcessRulSidecarKind,
  isInProcessSidecarKind,
  normalizeSidecarLibPath,
  packagedSidecarLibPath,
  resolveSidecarLibPath,
  sidecarLibFileName,
  type InProcessSidecarKind,
} from "./sidecars/locate";
import {
  CAMPAIGNS_ABI_VERSION_SYMBOL,
  CAMPAIGNS_CALL_SYMBOL,
  FB_POLLER_ABI_VERSION_SYMBOL,
  FB_POLLER_CALL_SYMBOL,
  LICENSE_ABI_VERSION_SYMBOL,
  LICENSE_CALL_SYMBOL,
  RWR1_BUFFER_TOO_SMALL,
  RWR1_HEADER_BYTES,
  RWR1_MAGIC,
  RWR1_OK_COMPLETE,
  RWR1_OK_WITH_EVENTS,
  RulInProcessSidecar,
  SIDECAR_ABI_VERSION,
  SIDECAR_OUT_CAPACITY_MUTATING,
  SIDECAR_OUT_CAPACITY_READ,
  initialSidecarOutCapacity,
  isRetryableSidecarReadOp,
  sanitizeOAuthAuthorizeUrl,
  type RulModuleLike,
} from "./sidecars/rulTransport";
import { onLocalEvent } from "./stores/coreEvents";
import { useEngineCaller } from "./stores/engineOps";
import {
  FB_POLLER_EVENT,
  closeFacebookPollerSidecar,
  pollFacebookCommentsOnce,
  resetFacebookPollerState,
  useFacebookPollerDeps,
} from "./stores/facebookPoller";
import {
  createLicenseEngineStore,
  extractLicenseErrorCode,
  sanitizeGoogleAuthUrl,
} from "./stores/licenseEngine";
import {
  callLicenseWorker,
  callMediaWorker,
  callUtilWorker,
  licenseWorkerProblem,
  licenseWorkerState,
  resetAllRulSidecarOverrides,
  rulInProcessSidecar,
  setLicenseSidecarDataDir,
  setRulSidecarDataDir,
  stopAllRulSidecars,
  stopUserRulSidecars,
  useInProcessSidecarOptions,
} from "./stores/rulSidecars";
import {
  UNIFIED_CAMPAIGN_UPDATED_EVENT,
  closeUnifiedCampaignSidecar,
  resetUnifiedCampaignSchedulerState,
  tickUnifiedCampaignsOnce,
  useUnifiedCampaignSchedulerDeps,
} from "./stores/unifiedCampaignScheduler";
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
  respFlags?: number;
  outAux?: bigint;
  fullJsonLen?: number;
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
  view.setUint32(0, RWR1_MAGIC, true);
  view.setUint32(4, opts.respFlags ?? RWR1_OK_COMPLETE, true);
  view.setBigInt64(8, opts.outAux ?? 0n, true);
  view.setUint32(16, opts.fullJsonLen ?? payloadBytes.byteLength, true);
  view.setUint32(20, 0, true);
  if (payloadBytes.byteLength > 0) out.set(payloadBytes, RWR1_HEADER_BYTES);
  return out;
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

function rulCodedError(code: string, message: string, status?: number): Error {
  const err = new Error(message) as Error & { code: string; status?: number };
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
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

interface RecordedCall {
  symbol: string;
  outCapacity: number;
  frame: DecodedRwf1;
}

const EXPECTED_SYMBOLS: Record<InProcessSidecarKind, { abi: string; call: string }> = {
  media: { abi: "rsale_media_abi_version", call: "rsale_media_call" },
  util: { abi: "rsale_util_abi_version", call: "rsale_util_call" },
  license: { abi: LICENSE_ABI_VERSION_SYMBOL, call: LICENSE_CALL_SYMBOL },
  campaigns: { abi: CAMPAIGNS_ABI_VERSION_SYMBOL, call: CAMPAIGNS_CALL_SYMBOL },
  fb_poller: { abi: FB_POLLER_ABI_VERSION_SYMBOL, call: FB_POLLER_CALL_SYMBOL },
};

function createFakeModule(opts: {
  kind: InProcessSidecarKind;
  abiVersion?: number;
  handle?: (frame: DecodedRwf1, outCapacity: number, idx: number) => Promise<Uint8Array> | Uint8Array;
  onClose?: () => void;
}) {
  let open = true;
  const calls: RecordedCall[] = [];
  const timeline: string[] = [];
  let active = 0;
  let maxConcurrent = 0;
  const syms = EXPECTED_SYMBOLS[opts.kind];

  const mod: RulModuleLike = {
    get isOpen() {
      return open;
    },
    close() {
      timeline.push("module.close");
      open = false;
      opts.onClose?.();
    },
    callBytes() {
      throw new Error("sync callBytes must not be used");
    },
    async callBytesAsync(symbol: string, input: Uint8Array, outCapacity: number): Promise<Uint8Array> {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      expect(symbol).toBe(syms.call);
      const frame = decodeRwf1(input);
      const idx = calls.length;
      calls.push({ symbol, outCapacity, frame });
      timeline.push(`call:${frame.msg.op}`);
      active += 1;
      if (active > maxConcurrent) maxConcurrent = active;
      try {
        if (opts.handle !== undefined) {
          return await opts.handle(frame, outCapacity, idx);
        }
        return encodeRwr1({
          payload: JSON.stringify({ id: frame.msg.id, ok: { op: frame.msg.op, baseDir: frame.baseDir } }),
        });
      } finally {
        active -= 1;
      }
    },
    callI64(symbol: string): number {
      if (!open) throw rulCodedError("RUL_MODULE_CLOSED", "Rul module is closed");
      if (symbol === syms.abi) return opts.abiVersion ?? SIDECAR_ABI_VERSION;
      throw rulCodedError("RUL_SYMBOL_NOT_FOUND", `symbol ${symbol} not found`);
    },
    callF64() {
      throw new Error("unexpected callF64");
    },
  };

  return {
    mod,
    calls,
    timeline,
    get maxConcurrent() {
      return maxConcurrent;
    },
  };
}

async function cleanupAll(): Promise<void> {
  useEngineCaller(null);
  useUnifiedCampaignSchedulerDeps(null);
  useFacebookPollerDeps(null);
  await closeUnifiedCampaignSidecar();
  await closeFacebookPollerSidecar();
  await stopAllRulSidecars();
  resetAllRulSidecarOverrides();
  setRulSidecarDataDir(null);
  setLicenseSidecarDataDir(null);
}

// ---- 1. Cross-platform 5-library locator & minimal app/nsh.json capabilities ----

test("RS #744: 5-library locator resolves Linux/macOS/Windows, RSALE_*_LIB priority, rejects unsafe paths, and app/nsh.json has minimal capabilities", () => {
  expect(IN_PROCESS_SIDECAR_KINDS).toEqual(["media", "util", "license", "campaigns", "fb_poller"]);
  expect(IN_PROCESS_RUL_SIDECAR_KINDS).toEqual(["media", "util", "license"]);
  expect(isInProcessSidecarKind("license")).toBe(true);
  expect(isInProcessSidecarKind("campaigns")).toBe(true);
  expect(isInProcessSidecarKind("fb_poller")).toBe(true);
  expect(isInProcessSidecarKind("scraper")).toBe(false);
  expect(isInProcessRulSidecarKind("license")).toBe(true);
  expect(isInProcessRulSidecarKind("campaigns")).toBe(false);
  expect(isInProcessRulSidecarKind("fb_poller")).toBe(false);
  expect(isInProcessRulSidecarKind("scraper")).toBe(false);

  expect(LICENSE_LIB_BASE).toBe("librsale_license");
  expect(LICENSE_LIB_PROGRAM).toBe("/opt/rsale/librsale_license.so");
  expect(LICENSE_LIB_ENV).toBe("RSALE_LICENSE_LIB");

  expect(CAMPAIGNS_LIB_BASE).toBe("librsale_campaigns");
  expect(CAMPAIGNS_LIB_PROGRAM).toBe("/opt/rsale/librsale_campaigns.so");
  expect(CAMPAIGNS_LIB_ENV).toBe("RSALE_CAMPAIGNS_LIB");

  expect(FB_POLLER_LIB_BASE).toBe("librsale_fb_poller");
  expect(FB_POLLER_LIB_PROGRAM).toBe("/opt/rsale/librsale_fb_poller.so");
  expect(FB_POLLER_LIB_ENV).toBe("RSALE_FB_POLLER_LIB");

  for (const [kind, base, envKey, legacyKey] of [
    ["license", "librsale_license", "RSALE_LICENSE_LIB", "RUSTSALE_LICENSE_LIB"],
    ["campaigns", "librsale_campaigns", "RSALE_CAMPAIGNS_LIB", "RUSTSALE_CAMPAIGNS_LIB"],
    ["fb_poller", "librsale_fb_poller", "RSALE_FB_POLLER_LIB", "RUSTSALE_FB_POLLER_LIB"],
  ] as const) {
    expect(sidecarLibFileName(kind, "linux")).toBe(`${base}.so`);
    expect(sidecarLibFileName(kind, "macos")).toBe(`${base}.dylib`);
    expect(sidecarLibFileName(kind, "windows")).toBe(`${base}.dll`);
    expect(resolveSidecarLibPath(kind, undefined, "linux")).toBe(`/opt/rsale/${base}.so`);
    expect(() => resolveSidecarLibPath(kind, undefined, "macos")).toThrow(`${base}.dylib`);
    expect(() => resolveSidecarLibPath(kind, undefined, "windows")).toThrow(`${base}.dll`);

    expect(
      resolveSidecarLibPath(kind, undefined, "linux", {
        [envKey]: `/opt/custom/${base}.so`,
        [legacyKey]: `/opt/old/${base}.so`,
      }),
    ).toBe(`/opt/custom/${base}.so`);
    expect(
      resolveSidecarLibPath(kind, undefined, "macos", {
        [legacyKey]: `/Applications/RSale/${base}`,
      }),
    ).toBe(`/Applications/RSale/${base}.dylib`);
    expect(normalizeSidecarLibPath(kind, `C:\\RSale\\${base}`, "windows")).toBe(`C:\\RSale\\${base}.dll`);
    expect(packagedSidecarLibPath("C:\\Program Files\\RSale", kind, "windows")).toBe(
      `C:\\Program Files\\RSale\\${base}.dll`,
    );

    for (const bad of [
      "",
      `${base}.so`,
      `./${base}.so`,
      `../${base}.so`,
      `\\\\server\\share\\${base}.dll`,
      `/opt/rsale/${base}\u0000.so`,
    ]) {
      expect(() => resolveSidecarLibPath(kind, bad, "linux")).toThrow("not an absolute path");
    }
  }

  // Minimal capabilities.process.execute + narrow capabilities.openUrl in app/nsh.json
  expect(nshManifest.capabilities.process.execute).toEqual([
    "xdg-open",
    "open",
    "explorer.exe",
    "/opt/rsale/rsale-daemon",
    "/opt/rsale/rsale-scraper-worker",
  ]);
  expect(nshManifest.capabilities.openUrl).toEqual({ schemes: ["https", "http"] });
});

// ---- 2. Wave 3 PURE_READ_OPS & sanitizeOAuthAuthorizeUrl parity ----

test("RS #744: Wave 3 PURE_READ_OPS allows 1x retry only on pure reads, gives mutating/OAuth ops 4 MiB upfront, and matches sanitizeGoogleAuthUrl", async () => {
  for (const readOp of ["license.status", "license.info", "campaigns.info", "fb.info"]) {
    expect(isRetryableSidecarReadOp(readOp)).toBe(true);
    expect(initialSidecarOutCapacity(readOp)).toBe(SIDECAR_OUT_CAPACITY_READ);
  }
  for (const mutOp of [
    "license.refresh",
    "license.signOut",
    "license.prepareUserWorkspace",
    "license.oauthBegin",
    "license.oauthAwait",
    "license.signInWithGoogle",
    "license.cancelGoogleSignIn",
    "license.shutdown",
    "campaigns.claim",
    "campaigns.complete",
    "fb.pollOnce",
  ]) {
    expect(isRetryableSidecarReadOp(mutOp)).toBe(false);
    expect(initialSidecarOutCapacity(mutOp)).toBe(SIDECAR_OUT_CAPACITY_MUTATING);
  }

  // URL sanitizer parity between rulTransport.ts and licenseEngine.ts
  for (const sample of [
    "https://auth.rsale.test/oauth/authorize?state=abc",
    "http://127.0.0.1:43123/callback?code=1",
    "http://localhost:8080/oauth",
    "http://evil.example.com/phish",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "https://auth.rsale.test/a b",
    "https://auth.rsale.test/\u0000",
    "",
    null,
    123,
  ]) {
    expect(sanitizeOAuthAuthorizeUrl(sample)).toBe(sanitizeGoogleAuthUrl(sample));
  }

  // Pure read `license.status` retries once on BUFFER_TOO_SMALL; `campaigns.claim` never retries
  let statusCalls = 0;
  const licFake = createFakeModule({
    kind: "license",
    handle(frame, outCapacity) {
      statusCalls += 1;
      const body = JSON.stringify({ id: frame.msg.id, ok: { configured: true, pad: "x".repeat(70_000) } });
      const len = encoder.encode(body).byteLength;
      if (outCapacity < RWR1_HEADER_BYTES + len) {
        return encodeRwr1({ respFlags: RWR1_BUFFER_TOO_SMALL, fullJsonLen: len });
      }
      return encodeRwr1({ payload: body });
    },
  });
  const lic = new RulInProcessSidecar({ kind: "license", dataDir: "/tmp/rs-744-read", rulModule: licFake.mod });
  try {
    const res = await lic.call<{ configured: boolean }>("license.status");
    expect(res.configured).toBe(true);
    expect(statusCalls).toBe(2);
  } finally {
    await lic.close();
  }
});

// ---- 3. License 2-step OAuth + NSH openUrl + RWR1_OK_WITH_EVENTS + LicenseEngineStore integration ----

test("RS #744: license 2-step Google OAuth runs oauthBegin -> NSH openUrl -> background oauthAwait and delivers license-changed & license-google-auth", async () => {
  const openedUrls: string[] = [];
  const emitted: Array<{ name: string; data: unknown }> = [];
  const awaitGate = deferred<void>();
  let awaitStep = 0;

  const fake = createFakeModule({
    kind: "license",
    async handle(frame) {
      const { id, op, args } = frame.msg;
      if (op === "license.oauthBegin") {
        return encodeRwr1({
          payload: JSON.stringify({
            id,
            ok: {
              pending: true,
              auth_url: "https://auth.rsale.test/authorize?provider=google&state=s1",
              redirect_to: "http://127.0.0.1:43123/callback",
              expires_in_ms: 180_000,
              port: 43123,
              session_id: "sess-744-1",
            },
          }),
        });
      }
      if (op === "license.oauthAwait") {
        awaitStep += 1;
        expect(args).toEqual({ session_id: "sess-744-1", wait_ms: 100 });
        if (awaitStep === 1) {
          return encodeRwr1({
            payload: JSON.stringify({ id, ok: { done: false, pending: true } }),
          });
        }
        await awaitGate.promise;
        const ndjson =
          [
            JSON.stringify({
              event: "license-changed",
              data: {
                configured: true,
                authenticated: true,
                verified: true,
                reason: "authenticated",
                user: { id: "11111111-aaaa-4111-8bbb-111111111111", email: "user@rsale.test" },
              },
            }),
            JSON.stringify({ event: "license-google-auth", data: { status: "completed" } }),
            JSON.stringify({ id, ok: { done: true, pending: false } }),
          ].join("\n") + "\n";
        return encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, payload: ndjson });
      }
      if (op === "license.status") {
        return encodeRwr1({
          payload: JSON.stringify({
            id,
            ok: {
              configured: true,
              authenticated: awaitStep >= 2,
              verified: awaitStep >= 2,
              user: awaitStep >= 2 ? { id: "11111111-aaaa-4111-8bbb-111111111111", email: "user@rsale.test" } : null,
              verification: { allowed: awaitStep >= 2, reason: awaitStep >= 2 ? "authenticated" : "unauthenticated" },
            },
          }),
        });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: { ok: true } }) });
    },
  });

  const listeners = new Set<(name: string, data: unknown) => void>();
  const sidecar = new RulInProcessSidecar({
    kind: "license",
    dataDir: "/tmp/rs-744-oauth",
    rulModule: fake.mod,
    openUrlFn: async (url) => {
      openedUrls.push(url);
      return { opened: true };
    },
    onCoreEvent: (name, data) => {
      emitted.push({ name, data });
      for (const fn of listeners) fn(name, data);
    },
  });

  const store = createLicenseEngineStore({
    call: (op, args) => sidecar.call(op, args),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    storage: { removeItem: async () => true },
  });

  try {
    await store.activate();
    await store.signInWithGoogle();

    // Non-blocking immediate reply: browser opened via openUrlFn (0 fork), UI shows pending + auth_url
    expect(store.googleAuthPending()).toBe(true);
    expect(store.googleAuthUrl()).toBe("https://auth.rsale.test/authorize?provider=google&state=s1");
    expect(openedUrls).toEqual(["https://auth.rsale.test/authorize?provider=google&state=s1"]);
    expect(sidecar.hasPendingOAuth).toBe(true);

    // Wait for step 2 of oauthAwait to park on awaitGate, then release callback completion
    while (awaitStep < 2) await new Promise((r) => setTimeout(r, 5));
    awaitGate.resolve();
    while (sidecar.hasPendingOAuth) await new Promise((r) => setTimeout(r, 5));

    expect(emitted.map((e) => e.name)).toEqual(["license-changed", "license-google-auth"]);
    expect(store.googleAuthPending()).toBe(false);
    expect(store.verified()).toBe(true);
    expect(store.user()?.email).toBe("user@rsale.test");
    expect(fake.maxConcurrent).toBe(1);
  } finally {
    store.dispose();
    await sidecar.close();
  }
});

// ---- 4. License OAuth RSALE_OAUTH_NO_BROWSER=1 & malicious auth_url sanitization ----

test("RS #744: license OAuth skips openUrl when RSALE_OAUTH_NO_BROWSER=1 or auth_url fails sanitizeGoogleAuthUrl", async () => {
  const opened: string[] = [];
  const fakeNoBrowser = createFakeModule({
    kind: "license",
    handle(frame) {
      const { id, op } = frame.msg;
      if (op === "license.oauthBegin") {
        return encodeRwr1({
          payload: JSON.stringify({
            id,
            ok: { pending: false, auth_url: "https://auth.rsale.test/authorize?state=nb" },
          }),
        });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });
  const s1 = new RulInProcessSidecar({
    kind: "license",
    dataDir: "/tmp/rs-744-nb",
    env: { RSALE_OAUTH_NO_BROWSER: "1" },
    rulModule: fakeNoBrowser.mod,
    openUrlFn: async (u) => {
      opened.push(u);
      return { opened: true };
    },
  });
  const r1 = await s1.call<{ pending: boolean; auth_url: string | null }>("license.signInWithGoogle");
  expect(r1).toEqual({ pending: false, auth_url: "https://auth.rsale.test/authorize?state=nb" });
  expect(opened).toEqual([]);
  await s1.close();

  const fakeBadUrl = createFakeModule({
    kind: "license",
    handle(frame) {
      const { id, op } = frame.msg;
      if (op === "license.oauthBegin") {
        return encodeRwr1({
          payload: JSON.stringify({
            id,
            ok: { pending: false, auth_url: "javascript:alert(1)" },
          }),
        });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
    },
  });
  const s2 = new RulInProcessSidecar({
    kind: "license",
    dataDir: "/tmp/rs-744-badurl",
    rulModule: fakeBadUrl.mod,
    openUrlFn: async (u) => {
      opened.push(u);
      return { opened: true };
    },
  });
  const r2 = await s2.call<{ pending: boolean; auth_url: string | null }>("license.signInWithGoogle");
  expect(r2).toEqual({ pending: false, auth_url: null });
  expect(opened).toEqual([]);
  await s2.close();
});

// ---- 5. License OAuth preemption (cancelGoogleSignIn / signOut / status) + close() license.shutdown ----

test("RS #744: license.status runs between oauthAwait slices, cancelGoogleSignIn/signOut preempt oauthAwait immediately, and close() runs license.shutdown before RulModule.close()", async () => {
  const step1Gate = deferred<void>();
  const step2Gate = deferred<void>();
  let awaitCount = 0;

  const fake = createFakeModule({
    kind: "license",
    async handle(frame) {
      const { id, op } = frame.msg;
      if (op === "license.oauthBegin") {
        return encodeRwr1({
          payload: JSON.stringify({
            id,
            ok: {
              pending: true,
              auth_url: "https://auth.rsale.test/start",
              session_id: `s-${awaitCount}`,
            },
          }),
        });
      }
      if (op === "license.oauthAwait") {
        awaitCount += 1;
        if (awaitCount === 1) await step1Gate.promise;
        else if (awaitCount === 2) await step2Gate.promise;
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { done: false, pending: true } }) });
      }
      if (op === "license.cancelGoogleSignIn") {
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { canceled: true } }) });
      }
      if (op === "license.signOut") {
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { configured: true, authenticated: false } }) });
      }
      if (op === "license.shutdown") {
        return encodeRwr1({ payload: JSON.stringify({ id, ok: { shutdown: true } }) });
      }
      return encodeRwr1({ payload: JSON.stringify({ id, ok: { op } }) });
    },
  });

  const sidecar = new RulInProcessSidecar({
    kind: "license",
    dataDir: "/tmp/rs-744-preempt",
    rulModule: fake.mod,
    openUrlFn: async () => ({ opened: true }),
  });

  // 1. Start OAuth -> parks on oauthAwait #1
  await sidecar.call("license.signInWithGoogle");
  while (awaitCount < 1) await new Promise((r) => setTimeout(r, 5));

  // Queue license.status (normal priority) + cancelGoogleSignIn (high priority) while oauthAwait #1 is in flight
  const statusP = sidecar.call("license.status");
  const cancelP = sidecar.call("license.cancelGoogleSignIn");

  // Release oauthAwait #1: high-priority cancelGoogleSignIn MUST run BEFORE status, and NO second oauthAwait runs!
  step1Gate.resolve();
  expect(await cancelP).toEqual({ canceled: true });
  expect(await statusP).toEqual({ op: "license.status" });
  await new Promise((r) => setTimeout(r, 15));
  expect(awaitCount).toBe(1);
  expect(sidecar.hasPendingOAuth).toBe(false);

  // 2. Start a second OAuth -> parks on oauthAwait #2 -> close() mid-OAuth waits for native call, runs license.shutdown, then closes RulModule
  await sidecar.call("license.signInWithGoogle");
  while (awaitCount < 2) await new Promise((r) => setTimeout(r, 5));

  const closeP = sidecar.close();
  await new Promise((r) => setTimeout(r, 15));
  expect(fake.mod.isOpen).toBe(true); // MUST NOT close while native oauthAwait is still running!

  step2Gate.resolve();
  await closeP;
  expect(fake.mod.isOpen).toBe(false);
  expect(fake.maxConcurrent).toBe(1);
  expect(fake.timeline).toEqual([
    "call:license.oauthBegin",
    "call:license.oauthAwait",
    "call:license.cancelGoogleSignIn",
    "call:license.status",
    "call:license.oauthBegin",
    "call:license.oauthAwait",
    "call:license.shutdown",
    "module.close",
  ]);
});

// ---- 6. License timeout, error mapping (-230..-236, ABI mismatch) & RS #740 root pinning ----

test("RS #744 + RS #740: in-process license maps errors/timeouts cleanly, stays pinned to root baseDataDir, and survives stopUserRulSidecars()", async () => {
  await cleanupAll();
  const openedLicense: Array<{ fake: ReturnType<typeof createFakeModule> }> = [];
  const openedUtil: Array<{ fake: ReturnType<typeof createFakeModule> }> = [];
  const openedMedia: Array<{ fake: ReturnType<typeof createFakeModule> }> = [];
  const clock = new ManualClock();

  try {
    const ROOT = "/tmp/rs-744-root";
    const USER_A = `${ROOT}/users/11111111-aaaa-4111-8bbb-111111111111`;
    const USER_B = `${ROOT}/users/22222222-cccc-4222-8ddd-222222222222`;

    // 1. ABI mismatch fails with SPAWN_FAILED and closes module cleanly
    let badClosed = false;
    const badMod = createFakeModule({
      kind: "license",
      abiVersion: 99,
      onClose: () => {
        badClosed = true;
      },
    });
    setLicenseSidecarDataDir(ROOT);
    useInProcessSidecarOptions("license", { openRulModule: () => badMod.mod });
    const abiErr = await catchWorkerError(callLicenseWorker("license.status"));
    expect(abiErr.code).toBe("SPAWN_FAILED");
    expect(badClosed).toBe(true);
    expect(licenseWorkerState()).toBe("dead");
    expect(licenseWorkerProblem()).toContain("rsale_license_abi_version");

    // 2. Wire healthy in-process license + util + media
    const hangGate = deferred<Uint8Array>();
    useInProcessSidecarOptions("license", {
      timers: clock,
      openRulModule: () => {
        const fake = createFakeModule({
          kind: "license",
          handle(frame) {
            const { id, op } = frame.msg;
            if (op === "license.unauth") {
              return encodeRwr1({
                payload: JSON.stringify({ id, err: { code: -231, message: "session expired" } }),
              });
            }
            if (op === "license.hang") {
              return hangGate.promise;
            }
            return encodeRwr1({ payload: JSON.stringify({ id, ok: { baseDir: frame.baseDir, op } }) });
          },
        });
        openedLicense.push({ fake });
        return fake.mod;
      },
    });
    useInProcessSidecarOptions("util", {
      openRulModule: () => {
        const fake = createFakeModule({ kind: "util" });
        openedUtil.push({ fake });
        return fake.mod;
      },
    });
    useInProcessSidecarOptions("media", {
      openRulModule: () => {
        const fake = createFakeModule({ kind: "media" });
        openedMedia.push({ fake });
        return fake.mod;
      },
    });

    // User A active: util & media use USER_A, license stays pinned to ROOT!
    setRulSidecarDataDir(USER_A);
    const licResA = (await callLicenseWorker("license.status")) as { baseDir: string };
    expect(licResA.baseDir).toBe(ROOT);
    await callUtilWorker("util.hardwareId");
    await callMediaWorker("media.info");
    expect(openedUtil[0]?.fake.calls[0]?.frame.baseDir).toBe(USER_A);
    expect(openedMedia[0]?.fake.calls[0]?.frame.baseDir).toBe(USER_A);

    // Numeric error -231 maps cleanly via extractLicenseErrorCode
    const unauthErr = await catchWorkerError(callLicenseWorker("license.unauth"));
    expect(unauthErr.code).toBe(-231);
    expect(extractLicenseErrorCode(unauthErr)).toBe("LICENSE_UNAUTHENTICATED");

    // Sign-out / user switch stops util & media ONLY; license stays alive and open on ROOT!
    await stopUserRulSidecars();
    expect(openedUtil[0]?.fake.mod.isOpen).toBe(false);
    expect(openedMedia[0]?.fake.mod.isOpen).toBe(false);
    expect(openedLicense[0]?.fake.mod.isOpen).toBe(true);
    expect(licenseWorkerState()).toBe("running");

    // Switch to User B: license STILL reuses exact same root instance (1 open total)!
    setRulSidecarDataDir(USER_B);
    const licResB = (await callLicenseWorker("license.status")) as { baseDir: string };
    expect(licResB.baseDir).toBe(ROOT);
    expect(openedLicense).toHaveLength(1);
    expect(rulInProcessSidecar("license").dataDir).toBe(ROOT);

    // Timeout rejects cleanly with TIMEOUT, then native finishes cleanly so close() drains with 0 UAF
    const timeoutP = callLicenseWorker("license.hang", {}, { timeoutMs: 250 });
    await Promise.resolve();
    clock.advance(250);
    const tErr = await catchWorkerError(timeoutP);
    expect(tErr.code).toBe("TIMEOUT");
    expect(extractLicenseErrorCode(tErr)).toBe("ENGINE_NOT_RUNNING");
    hangGate.resolve(encodeRwr1({ payload: JSON.stringify({ id: 999, ok: { late: true } }) }));
  } finally {
    await cleanupAll();
  }
});

// ---- 7. unifiedCampaignScheduler in-process campaigns.claim / campaigns.complete + user-switch close ----

test("RS #744: unifiedCampaignScheduler runs campaigns.claim & campaigns.complete in-process and closes cleanly on user switch / reset", async () => {
  await cleanupAll();
  const opened: Array<{ fake: ReturnType<typeof createFakeModule> }> = [];
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const dispatched: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  let activeDir = "/tmp/rs-744-users/11111111-aaaa-4111-8bbb-111111111111";

  try {
    useUnifiedCampaignSchedulerDeps({
      dataDir: () => activeDir,
      emit: (name, payload) => emitted.push({ name, payload }),
      callEngine: async (op, args) => {
        dispatched.push({ op, args });
        if (op === "conversationNetwork.startDirect") {
          throw new Error("timeout waiting upstream");
        }
        return { ok: true };
      },
      inProcessOpts: {
        openRulModule: () => {
          const fake = createFakeModule({
            kind: "campaigns",
            handle(frame) {
              const { id, op, args } = frame.msg;
              if (op === "campaigns.claim") {
                if (opened.length === 1 && fake.calls.filter((c) => c.frame.msg.op === "campaigns.claim").length === 1) {
                  return encodeRwr1({
                    payload: JSON.stringify({
                      id,
                      ok: {
                        claimed: [
                          {
                            execution_id: 101,
                            campaign_id: 1,
                            step_id: 1,
                            step_order: 1,
                            lead_id: 50,
                            channel: "email",
                            dispatch_op: "campaigns.sendEmailOutreach",
                            dispatch_args: { smtpId: 1, templateId: 2, leadIds: [50] },
                            rendered_text: "Hello",
                            account_id: 7,
                          },
                          {
                            execution_id: 102,
                            campaign_id: 1,
                            step_id: 2,
                            step_order: 2,
                            lead_id: 51,
                            channel: "whatsapp",
                            dispatch_op: "conversationNetwork.startDirect",
                            dispatch_args: { phoneOrExternalId: "0901", initialMessage: "Hi" },
                            rendered_text: "Hi",
                            account_id: 8,
                          },
                        ],
                        skipped: 1,
                        cancelled: 0,
                        failed: 0,
                        recovered: 2,
                      },
                    }),
                  });
                }
                return encodeRwr1({
                  payload: JSON.stringify({
                    id,
                    ok: { claimed: [], skipped: 0, cancelled: 0, failed: 0, recovered: 0 },
                  }),
                });
              }
              if (op === "campaigns.complete") {
                const outcome = String(args?.outcome ?? "");
                const status = outcome === "SENT" ? "SENT" : outcome === "RETRY" ? "PENDING" : "FAILED";
                return encodeRwr1({
                  payload: JSON.stringify({
                    id,
                    ok: {
                      id: Number(args?.execution_id ?? 0),
                      status,
                      next_step_scheduled: status === "SENT",
                      next_execution_id: status === "SENT" ? 201 : null,
                    },
                  }),
                });
              }
              return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
            },
          });
          opened.push({ fake });
          return fake.mod;
        },
      },
    });

    // Tick 1: boot recovery passes recover_stale_seconds=60, claims 2 items, dispatches & completes both
    const r1 = await tickUnifiedCampaignsOnce({ silent: true });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.stats).toEqual({
        claimed: 2,
        sent: 1,
        retried: 1,
        skipped: 1,
        cancelled: 0,
        failed: 0,
        recovered: 2,
        next_scheduled: 1,
      });
    }
    expect(opened).toHaveLength(1);
    expect(opened[0]!.fake.calls[0]!.frame.baseDir).toBe(activeDir);
    expect(opened[0]!.fake.calls[0]!.frame.msg.args).toEqual({ limit: 20, recover_stale_seconds: 60 });
    expect(opened[0]!.fake.calls[1]!.frame.msg).toMatchObject({
      op: "campaigns.complete",
      args: { execution_id: 101, outcome: "SENT", account_id: 7 },
    });
    expect(opened[0]!.fake.calls[2]!.frame.msg).toMatchObject({
      op: "campaigns.complete",
      args: { execution_id: 102, outcome: "RETRY", account_id: 8 },
    });
    expect(dispatched).toHaveLength(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.name).toBe(UNIFIED_CAMPAIGN_UPDATED_EVENT);

    // Tick 2 on same dir reuses cached RulInProcessSidecar with recover_stale_seconds=0
    const r2 = await tickUnifiedCampaignsOnce({ silent: true });
    expect(r2.ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.fake.calls[3]!.frame.msg.args).toEqual({ limit: 20, recover_stale_seconds: 0 });

    // Switch dataDir -> closes User A sidecar cleanly and opens User B sidecar
    activeDir = "/tmp/rs-744-users/22222222-cccc-4222-8ddd-222222222222";
    const r3 = await tickUnifiedCampaignsOnce({ silent: true });
    expect(r3.ok).toBe(true);
    expect(opened).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 10));
    expect(opened[0]!.fake.mod.isOpen).toBe(false);
    expect(opened[1]!.fake.mod.isOpen).toBe(true);
    expect(opened[1]!.fake.calls[0]!.frame.baseDir).toBe(activeDir);

    // RS #740 reset closes User B sidecar cleanly
    resetUnifiedCampaignSchedulerState();
    await new Promise((r) => setTimeout(r, 10));
    expect(opened[1]!.fake.mod.isOpen).toBe(false);
  } finally {
    await cleanupAll();
  }
});

// ---- 8. facebookPoller in-process fb.pollOnce + RWR1_OK_WITH_EVENTS = 4 + RS #432/#437 + user-switch close ----

test("RS #744 + RS #432/#437: facebookPoller runs fb.pollOnce in-process, forwards & filters RWR1_OK_WITH_EVENTS conversation-invalidated, and closes on user switch / reset", async () => {
  await cleanupAll();
  const opened: Array<{ fake: ReturnType<typeof createFakeModule> }> = [];
  const emitted: Array<{ name: string; payload: unknown }> = [];
  let activeDir = "/tmp/rs-744-users/11111111-aaaa-4111-8bbb-111111111111";

  try {
    useFacebookPollerDeps({
      dataDir: () => activeDir,
      emit: (name, payload) => emitted.push({ name, payload }),
      inProcessOpts: {
        openRulModule: () => {
          const fake = createFakeModule({
            kind: "fb_poller",
            handle(frame) {
              const { id, op } = frame.msg;
              expect(op).toBe("fb.pollOnce");
              const ndjson =
                [
                  // Valid RS #432 reaction event on conv 41
                  JSON.stringify({
                    event: "conversation-invalidated",
                    data: { conversationId: 41, leadId: null, channel: "messenger", reason: "reaction", messageId: 410 },
                  }),
                  // Valid RS #437 profile event with conversationId=0 -> normalized to null
                  JSON.stringify({
                    event: "conversation-invalidated",
                    data: { conversationId: 0, leadId: 9, channel: "messenger", reason: "profile", messageId: null },
                  }),
                  // Invalid: non-profile reason with conversationId=0 -> MUST be filtered out
                  JSON.stringify({
                    event: "conversation-invalidated",
                    data: { conversationId: 0, reason: "reaction", messageId: 99 },
                  }),
                  // Invalid: unrelated event name -> MUST be ignored
                  JSON.stringify({
                    event: "unrelated-event",
                    data: { conversationId: 77 },
                  }),
                  // Final summary: 0 ingested, updated ids [41, 42] -> 41 already covered by reaction event, 42 gets fallback invalidation!
                  JSON.stringify({
                    id,
                    ok: {
                      pages_polled: 1,
                      posts_scanned: 1,
                      comments_seen: 2,
                      matched: 1,
                      liked: 1,
                      public_replied: 0,
                      private_replied: 0,
                      skipped: 0,
                      failed: 0,
                      messenger_pages_synced: 1,
                      messenger_conversations_checked: 2,
                      messenger_messages_ingested: 0,
                      messenger_updated_conversation_ids: [41, 42],
                    },
                  }),
                ].join("\n") + "\n";
              return encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, payload: ndjson });
            },
          });
          opened.push({ fake });
          return fake.mod;
        },
      },
    });

    const r1 = await pollFacebookCommentsOnce({ silent: true });
    expect(r1.ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.fake.calls[0]!.frame.baseDir).toBe(activeDir);

    const inv = emitted.filter((e) => e.name === "conversation-invalidated").map((e) => e.payload);
    expect(inv).toEqual([
      { conversationId: 41, leadId: null, channel: "messenger", reason: "reaction", messageId: 410 },
      { conversationId: null, leadId: 9, channel: "messenger", reason: "profile", messageId: null },
      { conversationId: 42, leadId: null, channel: "messenger", reason: "messenger_sync", messageId: null },
    ]);
    expect(emitted.some((e) => e.name === FB_POLLER_EVENT)).toBe(true);

    // Same dir reuses cached sidecar
    await pollFacebookCommentsOnce({ silent: true });
    expect(opened).toHaveLength(1);

    // Switch dataDir -> closes User A sidecar and opens User B sidecar
    activeDir = "/tmp/rs-744-users/22222222-cccc-4222-8ddd-222222222222";
    await pollFacebookCommentsOnce({ silent: true });
    expect(opened).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 10));
    expect(opened[0]!.fake.mod.isOpen).toBe(false);
    expect(opened[1]!.fake.mod.isOpen).toBe(true);
    expect(opened[1]!.fake.calls[0]!.frame.baseDir).toBe(activeDir);

    // RS #740 reset closes User B sidecar cleanly
    resetFacebookPollerState();
    await new Promise((r) => setTimeout(r, 10));
    expect(opened[1]!.fake.mod.isOpen).toBe(false);
  } finally {
    await cleanupAll();
  }
});

// ---- 9. Check coreEvents integration for in-process license sidecar ----

test("RS #744: in-process license sidecar forwards RWR1_OK_WITH_EVENTS directly to global emitCoreEvent by default", async () => {
  await cleanupAll();
  const heard: Array<{ name: string; data: unknown }> = [];
  const off = onLocalEvent((name, data) => heard.push({ name, data }));
  try {
    const fake = createFakeModule({
      kind: "license",
      handle(frame) {
        const { id, op } = frame.msg;
        if (op === "license.refresh") {
          const ndjson =
            [
              JSON.stringify({
                event: "license-changed",
                data: { configured: true, authenticated: true, verified: true, reason: "authenticated", user: null },
              }),
              JSON.stringify({ id, ok: { configured: true, authenticated: true, verified: true } }),
            ].join("\n") + "\n";
          return encodeRwr1({ respFlags: RWR1_OK_WITH_EVENTS, payload: ndjson });
        }
        return encodeRwr1({ payload: JSON.stringify({ id, ok: true }) });
      },
    });
    setLicenseSidecarDataDir("/tmp/rs-744-global-events");
    useInProcessSidecarOptions("license", { openRulModule: () => fake.mod });
    await callLicenseWorker("license.refresh");
    expect(heard).toEqual([
      {
        name: "license-changed",
        data: { configured: true, authenticated: true, verified: true, reason: "authenticated", user: null },
      },
    ]);
  } finally {
    off();
    await cleanupAll();
  }
});
