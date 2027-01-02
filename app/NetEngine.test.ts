// RS-V4 #232 (and the #230 facade): pure-TSX tests for the engine cut-over. They run in the Rust-free
// `app TSX tests (no Rust)` job: no native import, no `fetch`, a scripted caller instead of the sidecar.
import { expect, test } from "nsh/test";
import { WorkerError } from "./worker/errors";
import { emitCoreEvent } from "./stores/coreEvents";
import { callEngine, onEngineEvent, useEngineCaller } from "./stores/engineOps";
import {
  COUNTRY_LOAD_TIMEOUT_MS,
  NetError,
  discoverPagesChecked,
  loadCountryStatus,
  onCountryProgress,
  parseCountryProgress,
  progressText,
  saveDiscoveredPage,
  saveManualAccount,
  sayFor,
  toNetError,
  type CountryProgress,
} from "./stores/netEngine";
import {
  cancelGoogleLicenseSignIn,
  licenseGoogleAuthPending,
  licenseUser,
  licenseVerified,
  loadLicenseStatus,
  logoutLicense,
  signInLicenseWithGoogle,
} from "./stores/license";

interface Call {
  op: string;
  args: Record<string, unknown> | undefined;
  timeoutMs: number | undefined;
}

function script(handler: (op: string, args: Record<string, unknown> | undefined) => unknown): Call[] {
  const calls: Call[] = [];
  useEngineCaller(async (op, args, o) => {
    calls.push({ op, args, timeoutMs: o?.timeoutMs });
    return handler(op, args);
  });
  return calls;
}

/** The error a promise rejects with (the test fails when it resolves). */
async function rejection(p: Promise<unknown>): Promise<NetError> {
  try {
    await p;
  } catch (e) {
    expect(e instanceof NetError).toBe(true);
    return e as NetError;
  }
  throw new Error("expected a rejection");
}

const failWith = (code: number | string, message = "") => Object.assign(new Error(message), { code });
const PAGE_A = { id: "111", name: "Tiệm A", category: "Shop", avatarUrl: "https://scontent.fbcdn.net/a.jpg", permissions: ["pages_messaging"], pageRef: "ref-a" };
const PAGE_B = { id: "222", name: "Tiệm B", category: null, avatarUrl: null, permissions: [], pageRef: "ref-b" };

// ---- engineOps ----

test("callEngine sends the op, its args and the timeout to the caller", async () => {
  const calls = script(() => ({ ok: true }));
  expect(await callEngine("x.y", { a: 1 }, { timeoutMs: 5 })).toEqual({ ok: true });
  expect(calls).toEqual([{ op: "x.y", args: { a: 1 }, timeoutMs: 5 }]);
  useEngineCaller(null);
});

test("onEngineEvent hears the events the client routes to emitCoreEvent, and stops after unsubscribe", () => {
  const seen: string[] = [];
  const stop = onEngineEvent((name, data) => seen.push(`${name}:${JSON.stringify(data)}`));
  emitCoreEvent("license-changed", { verified: true });
  stop();
  emitCoreEvent("license-changed", { verified: false });
  expect(seen).toEqual(['license-changed:{"verified":true}']);
});

// ---- netEngine: errors ----

test("toNetError sorts engine codes into the three kinds the screens know, with a Vietnamese sentence", () => {
  const expired = toNetError(failWith(-110));
  expect(expired.code).toBe("invalid_request");
  expect(expired.userMessage).toContain("hết hạn");
  expect(toNetError(failWith(-111)).code).toBe("unavailable");
  expect(toNetError(failWith(-112, "Token bị Meta từ chối.")).userMessage).toBe("Token bị Meta từ chối.");
  expect(toNetError(failWith(-112, "x\ny")).userMessage).not.toContain("\n");
  expect(toNetError(failWith(-108)).code).toBe("invalid_request");
  expect(toNetError(failWith(-100)).code).toBe("invalid_request");
  expect(toNetError(failWith(-104)).code).toBe("internal");
  for (const code of ["WORKER_DEAD", "WORKER_EXITED", "STDIN_FULL", "TIMEOUT"]) {
    expect(toNetError(new WorkerError(code as never, "down", false)).code).toBe("unavailable");
  }
  expect(toNetError(new Error("boom")).code).toBe("internal");
  const e = new NetError("unavailable", "m", "u");
  expect(toNetError(e)).toBe(e);
  expect(sayFor(e)).toEqual({ unavailable: "u" });
  expect(sayFor(new Error("x"))).toEqual({});
});

// ---- netEngine: Facebook ----

test("discoverPagesChecked sends the trimmed token, parses the pages and keeps only the opaque pageRef", async () => {
  const calls = script(() => ({ pages: [PAGE_A, PAGE_B, { id: "no-ref" }, "junk"], notice: "Token là Page token." }));
  const r = await discoverPagesChecked("  tok-1  ");
  expect(calls).toEqual([{ op: "facebook.discoverPages", args: { token: "tok-1" }, timeoutMs: undefined }]);
  expect(r.pages.map((p) => p.id)).toEqual(["111", "222"]);
  expect(r.pages[0]).toEqual(PAGE_A);
  expect(r.notice).toBe("Token là Page token.");
  expect(JSON.stringify(r)).not.toContain("access_token");
  useEngineCaller(null);
});

test("discoverPagesChecked refuses an empty token without calling the engine, and maps an engine failure", async () => {
  const calls = script(() => {
    throw failWith(-112, "Meta từ chối token.");
  });
  {
    const e = await rejection(discoverPagesChecked("   "));
    expect(e.code).toBe("invalid_request");
  }
  expect(calls).toHaveLength(0);
  {
    const e = await rejection(discoverPagesChecked("tok"));
    expect(e.code).toBe("invalid_request");
    expect(e.userMessage).toBe("Meta từ chối token.");
  }
  useEngineCaller(null);
});

test("discoverPagesChecked fails closed on a reply that is not {pages: []}", async () => {
  script(() => ({ nope: true }));
  {
    const e = await rejection(discoverPagesChecked("tok"));
    expect(e.code).toBe("internal");
  }
  useEngineCaller(null);
});

test("saveDiscoveredPage sends the pageRef with the name and avatar, and needs {ok: true}", async () => {
  const calls = script(() => ({ ok: true }));
  await saveDiscoveredPage(PAGE_A);
  await saveDiscoveredPage({ pageRef: "ref-b", name: "  ", avatarUrl: null });
  expect(calls.map((c) => c.args)).toEqual([
    { pageRef: "ref-a", pageName: "Tiệm A", avatarUrl: "https://scontent.fbcdn.net/a.jpg" },
    { pageRef: "ref-b" },
  ]);
  script(() => ({ ok: false }));
  {
    const e = await rejection(saveDiscoveredPage(PAGE_A));
    expect(e.code).toBe("internal");
  }
  script(() => {
    throw failWith(-110);
  });
  {
    const e = await rejection(saveDiscoveredPage(PAGE_A));
    expect(e.code).toBe("invalid_request");
  }
  useEngineCaller(null);
});

test("saveManualAccount finds the typed Page id among the token's pages and saves that pageRef", async () => {
  const calls = script((op) => (op === "facebook.discoverPages" ? { pages: [PAGE_A, PAGE_B], notice: null } : { ok: true }));
  await saveManualAccount({ pageId: " 222 ", pageName: "", accessToken: "tok" });
  expect(calls.map((c) => c.op)).toEqual(["facebook.discoverPages", "facebook.saveAccount"]);
  expect(calls[1]?.args).toEqual({ pageRef: "ref-b", pageName: "Tiệm B" });
  await saveManualAccount({ pageId: "111", pageName: "Tên tay", accessToken: "tok" });
  expect(calls[3]?.args).toEqual({ pageRef: "ref-a", pageName: "Tên tay", avatarUrl: "https://scontent.fbcdn.net/a.jpg" });
  useEngineCaller(null);
});

test("saveManualAccount refuses a token that does not grant the typed Page id, and saves nothing", async () => {
  const calls = script(() => ({ pages: [PAGE_A], notice: null }));
  {
    const e = await rejection(saveManualAccount({ pageId: "999", pageName: "x", accessToken: "tok" }));
    expect(e.code).toBe("invalid_request");
    expect(e.userMessage).toContain("không thuộc Page ID");
  }
  expect(calls.map((c) => c.op)).toEqual(["facebook.discoverPages"]);
  useEngineCaller(null);
});

// ---- netEngine: country download ----

test("loadCountryStatus runs catalog.loadCountry with the long timeout and returns the status", async () => {
  const calls = script(() => ({ code: "VN", state: "ready" }));
  expect(await loadCountryStatus("VN", true)).toEqual({ code: "VN", state: "ready" });
  expect(calls).toEqual([{ op: "catalog.loadCountry", args: { code: "VN", forceRefresh: true }, timeoutMs: COUNTRY_LOAD_TIMEOUT_MS }]);
  expect(COUNTRY_LOAD_TIMEOUT_MS).toBe(15 * 60 * 1000);
  script(() => {
    throw failWith(-108);
  });
  {
    const e = await rejection(loadCountryStatus("VN", false));
    expect(e.code).toBe("invalid_request");
  }
  useEngineCaller(null);
});

test("catalog-progress events are parsed, the other events and bad payloads are ignored", () => {
  expect(parseCountryProgress({ code: "VN", phase: "download", bytes_done: 10, bytes_total: 100 })).toEqual({ code: "VN", phase: "download", bytesDone: 10, bytesTotal: 100 });
  expect(parseCountryProgress({ code: "VN", phase: "import", bytes_done: 5 })).toEqual({ code: "VN", phase: "import", bytesDone: 5, bytesTotal: null });
  expect(parseCountryProgress({ phase: "x" })).toBeNull();
  expect(parseCountryProgress("x")).toBeNull();
  const seen: CountryProgress[] = [];
  const stop = onCountryProgress((p) => seen.push(p));
  emitCoreEvent("license-changed", { code: "VN", phase: "x" });
  emitCoreEvent("catalog-progress", { bad: true });
  emitCoreEvent("catalog-progress", { code: "VN", phase: "download", bytes_done: 1048576, bytes_total: 2097152 });
  stop();
  emitCoreEvent("catalog-progress", { code: "VN", phase: "download", bytes_done: 2097152, bytes_total: 2097152 });
  expect(seen).toEqual([{ code: "VN", phase: "download", bytesDone: 1048576, bytesTotal: 2097152 }]);
});

test("progressText shows the phase and the size in MB, and leaves the total out while it is unknown", () => {
  expect(progressText(null)).toBe("");
  expect(progressText({ code: "VN", phase: "download", bytesDone: 1048576 * 12.5, bytesTotal: 1048576 * 96 })).toBe("Đang tải · download · 12.5 / 96.0 MB");
  expect(progressText({ code: "VN", phase: "", bytesDone: 1048576, bytesTotal: null })).toBe("Đang tải · 1.0 MB");
});

// ---- license facade ----

test("the license facade forwards Google-only account ops to the worker and keeps no tokens", async () => {
  const snapshot = (authenticated: boolean) => ({
    configured: true,
    authenticated,
    verified: authenticated,
    user: authenticated ? { id: "u1", email: "a@b.test" } : null,
    verification: authenticated
      ? { allowed: true, reason: "authenticated" }
      : { allowed: false, reason: "unauthenticated" },
  });
  const calls = script((op) => {
    if (op === "license.status") return snapshot(true);
    if (op === "license.signInWithGoogle") {
      return { pending: true, auth_url: "https://auth.rsale.test/auth/v1/authorize?provider=google" };
    }
    if (op === "license.cancelGoogleSignIn") return { canceled: true };
    if (op === "license.signOut") return snapshot(false);
    return snapshot(false);
  });
  await loadLicenseStatus();
  expect(licenseVerified()).toBe(true);
  expect(licenseUser()?.email).toBe("a@b.test");
  await signInLicenseWithGoogle();
  expect(licenseGoogleAuthPending()).toBe(true);
  await cancelGoogleLicenseSignIn();
  expect(licenseGoogleAuthPending()).toBe(false);
  await logoutLicense();
  expect(licenseVerified()).toBe(false);
  expect(licenseUser()).toBeNull();
  expect(calls.map((c) => c.op)).toEqual([
    "license.status",
    "license.signInWithGoogle",
    "license.cancelGoogleSignIn",
    "license.signOut",
  ]);
  useEngineCaller(null);
});
