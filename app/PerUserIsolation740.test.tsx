// RS #740: Per-user local workspace isolation (`<baseDataDir>/users/<user_id>/`),
// startup auth-gate enforcement, 0 cross-user RAM/screen leakage, and `rsale-license-worker`
// root-dir pinning across login A -> signOut -> login B.
import { expect, open, test } from "nsh/test";
import { WorkerError } from "./worker/errors";
import { WorkerPool } from "./worker/pool";
import type { ChildLike } from "./worker/client";
import { RulSidecarClient } from "./sidecars/rulSidecar";
import {
  configureCoreRuntime,
  coreDataDir,
  currentActiveDataDir,
  deactivateUserWorkspace,
  importDataDir,
  resetAllUserMemoryState,
  startCore,
  switchDataDir,
  syncUserWorkspace,
} from "./stores/core";
import {
  accountHealthById,
  managedAccounts,
  managedAccountsError,
  managedAccountsReady,
} from "./stores/accounts";
import {
  emailCampaign,
  unifiedCircuitBreakerEvents,
  whatsappCircuitBreakerEvents,
  zaloCampaign,
} from "./stores/campaign";
import { applyCurrency, currencySettings, DEFAULT_CURRENCY } from "./stores/currency";
import { allowImageSender, allowedImageSenders } from "./stores/emailReader";
import { cachedChannelForOutbox, rememberConversationChannel } from "./stores/engineBridge";
import {
  pollFacebookCommentsOnce,
  pollingComments,
  useFacebookPollerDeps,
} from "./stores/facebookPoller";
import {
  sessionAccountIds,
  sessionAllPlatforms,
  sessionChannels,
  sessionTab,
} from "./stores/inboxFilterSession";
import {
  isAuthGateBlocked,
  licenseConfigured,
  licenseUser,
  licenseVerified,
} from "./stores/license";
import {
  USER_RUL_SIDECAR_KINDS,
  callRulSidecar,
  resetAllRulSidecarOverrides,
  setLicenseSidecarDataDir,
  stopAllRulSidecars,
  stopUserRulSidecars,
  useRulSidecarFactory,
} from "./stores/rulSidecars";
import {
  DEFAULT_NOTIFICATIONS,
  DEFAULT_TRAY,
  activeConversationId,
  applyNotifications,
  applyTray,
  getConversationMeta,
  rememberConversationMeta,
  setActiveConversationId,
  shellNotifications,
  shellTray,
} from "./stores/shellSettings";
import { inboxUnreadTotal } from "./stores/uiPrefs";
import {
  runningCampaignTick,
  tickUnifiedCampaignsOnce,
  useUnifiedCampaignSchedulerDeps,
} from "./stores/unifiedCampaignScheduler";
import {
  activeWorkspaceUserId,
  isValidUserId,
  resolveUserDataDir,
  usePrepareUserWorkspace,
  workspaceEpoch,
  workspaceError,
  workspaceReady,
} from "./stores/userWorkspace";
import { WORKER_DB_PATH } from "./stores/workerWire";

const USER_A = "11111111-aaaa-4111-8bbb-111111111111";
const USER_B = "22222222-cccc-4222-8ddd-222222222222";
const BASE_DIR = "/tmp/rs-740-base";

class FakeSidecarChild implements ChildLike {
  ended = false;
  private readonly handlers = new Map<string, Array<(p: never) => void>>();

  constructor(
    readonly pid: number,
    readonly args: string[],
  ) {}

  write(data: string): void {
    for (const line of data.split("\n")) {
      if (line.trim() === "") continue;
      const msg = JSON.parse(line) as { id?: unknown; op?: string };
      const reply =
        msg.op === "ping"
          ? JSON.stringify({ id: msg.id, ok: "pong" })
          : JSON.stringify({ id: msg.id, ok: { echo: msg.op, dataDir: this.args[1] ?? "" } });
      queueMicrotask(() => this.emit("stdout", reply));
    }
  }

  end(): void {
    this.ended = true;
    this.emit("exit", { code: 0, signal: null });
  }

  kill(): void {
    this.ended = true;
    this.emit("exit", { code: null, signal: "SIGTERM" });
  }

  on(event: string, handler: (payload: never) => void): unknown {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  private emit(event: "stdout" | "exit", payload: unknown): void {
    for (const fn of this.handlers.get(event) ?? []) fn(payload as never);
  }
}

async function cleanupAll(): Promise<void> {
  usePrepareUserWorkspace(null);
  useFacebookPollerDeps(null);
  useUnifiedCampaignSchedulerDeps(null);
  licenseConfigured.set(false);
  licenseVerified.set(false);
  licenseUser.set(null);
  await stopAllRulSidecars();
  resetAllRulSidecarOverrides();
  setLicenseSidecarDataDir(null);
  configureCoreRuntime(null);
  resetAllUserMemoryState();
}

test("WORKER_DB_PATH is rsale.db and isValidUserId / resolveUserDataDir enforce canonical lowercase UUID", () => {
  expect(WORKER_DB_PATH).toBe("rsale.db");
  expect(isValidUserId(USER_A)).toBe(true);
  expect(isValidUserId(USER_B)).toBe(true);
  expect(resolveUserDataDir(BASE_DIR, USER_A)).toBe(`${BASE_DIR}/users/${USER_A}`);

  const badIds: unknown[] = [
    "",
    "   ",
    USER_A.toUpperCase(),
    ` ${USER_A}`,
    `${USER_A} `,
    "../11111111-1111-4111-8111-111111111111",
    "11111111-1111-4111-8111-111111111111/..",
    "11111111-1111-4111-8111-111111111111\\x",
    "11111111-1111-4111-8111-111111111111:ads",
    `${USER_A}\0`,
    "user-1",
    "not-a-uuid",
    null,
    undefined,
    12345,
  ];
  for (const bad of badIds) {
    expect(isValidUserId(bad)).toBe(false);
    expect(() => resolveUserDataDir(BASE_DIR, String(bad))).toThrow();
  }

  for (const badBase of ["", "relative/path", "/tmp/a/../b", " /tmp/ok", "/tmp/bad\0dir"]) {
    expect(() => resolveUserDataDir(badBase, USER_A)).toThrow();
  }
});

test("WorkerPool forwards explicit cwd to spawn only when provided (per-user rsale-rul-worker isolation)", async () => {
  const seenCwds: Array<string | undefined> = [];
  const spawnWithCwd = (_cmd: string, _args: string[], opts?: { cwd?: string }): ChildLike => {
    seenCwds.push(opts?.cwd);
    const child = new FakeSidecarChild(9001, []);
    return child;
  };

  const userDir = resolveUserDataDir(BASE_DIR, USER_A);
  const poolWithCwd = new WorkerPool({
    readers: 0,
    platform: "linux",
    cwd: userDir,
    spawn: spawnWithCwd,
  });
  const poolDefault = new WorkerPool({
    readers: 0,
    platform: "linux",
    spawn: spawnWithCwd,
  });

  try {
    await poolWithCwd.ready();
    await poolDefault.ready();
    expect(seenCwds).toEqual([userDir, undefined]);
  } finally {
    await poolWithCwd.close();
    await poolDefault.close();
  }
});

test("startup gate: configured && unauthenticated blocks runtimes/pollers/scheduler; unconfigured boots directly on baseDir", async () => {
  let connectCalls = 0;
  let daemonStarts = 0;
  let fbPollerRuns = 0;
  let campaignRuns = 0;

  configureCoreRuntime({
    readProcessDataDir: () => BASE_DIR,
    isWorkerEnabled: () => true,
    connectWorker: async () => {
      connectCalls += 1;
      return { keys: [], notes: [] };
    },
    disconnectWorker: async () => undefined,
    startDaemon: () => {
      daemonStarts += 1;
    },
    stopDaemon: async () => undefined,
    stopRulSidecars: async () => undefined,
  });

  useFacebookPollerDeps({
    run: async () => {
      fbPollerRuns += 1;
      return { code: 0, signal: null, stdout: '{"ok":{}}', stderr: "" };
    },
    hasActiveFacebookPages: async () => true,
    emit: () => undefined,
  });

  useUnifiedCampaignSchedulerDeps({
    run: async () => {
      campaignRuns += 1;
      return { code: 0, signal: null, stdout: '{"ok":{"claimed":[]}}', stderr: "" };
    },
    callEngine: async () => ({}),
    hasActiveCampaigns: async () => true,
    emit: () => undefined,
  });

  try {
    // 1. Before gate settles: workspace stays not ready.
    await syncUserWorkspace({ gateSettled: false, configured: false, verified: false, user: null });
    expect(workspaceReady()).toBe(false);

    // 2. Configured + unauthenticated: auth gate blocks workspace, poller, and scheduler.
    licenseConfigured.set(true);
    licenseVerified.set(false);
    licenseUser.set(null);
    expect(isAuthGateBlocked()).toBe(true);

    await syncUserWorkspace({ gateSettled: true, configured: true, verified: false, user: null });
    expect(workspaceReady()).toBe(false);
    expect(activeWorkspaceUserId()).toBeNull();
    expect(connectCalls).toBe(0);
    expect(daemonStarts).toBe(0);

    const fbBlocked = await pollFacebookCommentsOnce({ silent: true });
    const campBlocked = await tickUnifiedCampaignsOnce({ silent: true });
    expect(fbBlocked.ok && fbBlocked.skippedIdle).toBe(true);
    expect(campBlocked.ok && campBlocked.skippedIdle).toBe(true);
    expect(fbPollerRuns).toBe(0);
    expect(campaignRuns).toBe(0);

    // 3. Unconfigured local mode: boots directly on <baseDataDir>/rsale.db without users/<uid>/.
    licenseConfigured.set(false);
    licenseVerified.set(false);
    licenseUser.set(null);
    expect(isAuthGateBlocked()).toBe(false);

    await syncUserWorkspace({ gateSettled: true, configured: false, verified: false, user: null });
    expect(workspaceReady()).toBe(true);
    expect(activeWorkspaceUserId()).toBeNull();
    expect(currentActiveDataDir()).toBe(BASE_DIR);
    expect(await importDataDir()).toBe(BASE_DIR);
    expect(await coreDataDir()).toBe(BASE_DIR);
    expect(connectCalls).toBe(1);
    expect(daemonStarts).toBe(1);
  } finally {
    await cleanupAll();
  }
});

test("full isolation User A -> signOut -> User B: dataDirs, importDataDir, sidecars, RAM wiped, license worker stays pinned to root", async () => {
  const preparedUsers: string[] = [];
  const daemonDirs: string[] = [];
  let daemonStops = 0;
  let workerDisconnects = 0;

  const sidecarChildren: Record<string, Array<{ dataDir: string; child: FakeSidecarChild }>> = {
    license: [],
    util: [],
    scraper: [],
    media: [],
  };

  for (const kind of ["license", ...USER_RUL_SIDECAR_KINDS] as const) {
    useRulSidecarFactory(
      kind,
      (opts) =>
        new RulSidecarClient({
          ...opts,
          idleTimeoutMs: 0,
          spawn: (_cmd, args) => {
            const c = new FakeSidecarChild(8000 + sidecarChildren[kind]!.length, args);
            sidecarChildren[kind]!.push({ dataDir: opts.dataDir, child: c });
            return c;
          },
        }),
    );
  }

  usePrepareUserWorkspace(async (userId) => {
    preparedUsers.push(userId);
    return {
      user_id: userId,
      data_dir: resolveUserDataDir(BASE_DIR, userId),
      migrated: userId === USER_A,
    };
  });

  configureCoreRuntime({
    readProcessDataDir: () => BASE_DIR,
    isWorkerEnabled: () => true,
    connectWorker: async () => ({ keys: [], notes: [] }),
    disconnectWorker: async () => {
      workerDisconnects += 1;
    },
    startDaemon: (opts) => {
      if (opts?.dataDir) daemonDirs.push(opts.dataDir);
    },
    stopDaemon: async () => {
      daemonStops += 1;
    },
  });

  try {
    // Warm up license worker at root baseDir BEFORE any user login.
    await callRulSidecar("license", "license.status");
    expect(sidecarChildren.license).toHaveLength(1);
    expect(sidecarChildren.license[0]?.dataDir).toBe(BASE_DIR);
    expect(sidecarChildren.license[0]?.child.ended).toBe(false);

    // ---- Step 1: User A logs in ----
    licenseConfigured.set(true);
    licenseVerified.set(true);
    licenseUser.set({ id: USER_A, email: "alice@example.test" });

    const epochBeforeA = workspaceEpoch();
    await syncUserWorkspace({
      gateSettled: true,
      configured: true,
      verified: true,
      user: { id: USER_A, email: "alice@example.test" },
    });

    const dirA = resolveUserDataDir(BASE_DIR, USER_A);
    expect(workspaceReady()).toBe(true);
    expect(activeWorkspaceUserId()).toBe(USER_A);
    expect(currentActiveDataDir()).toBe(dirA);
    expect(await importDataDir()).toBe(dirA);
    expect(await coreDataDir()).toBe(dirA);
    expect(workspaceEpoch()).toBeGreaterThan(epochBeforeA);
    expect(preparedUsers).toEqual([USER_A]);
    expect(daemonDirs).toEqual([dirA]);

    // User-scoped sidecars start in User A's isolated dir; license sidecar stays in root BASE_DIR.
    await callRulSidecar("util", "util.ping");
    await callRulSidecar("scraper", "scraper.ping");
    await callRulSidecar("media", "media.ping");
    expect(sidecarChildren.util[0]?.dataDir).toBe(dirA);
    expect(sidecarChildren.scraper[0]?.dataDir).toBe(dirA);
    expect(sidecarChildren.media[0]?.dataDir).toBe(dirA);
    expect(sidecarChildren.license).toHaveLength(1);
    expect(sidecarChildren.license[0]?.dataDir).toBe(BASE_DIR);
    expect(sidecarChildren.license[0]?.child.ended).toBe(false);

    // Populate every User A RAM store.
    inboxUnreadTotal.set(17);
    rememberConversationChannel(101, "zalo");
    expect(cachedChannelForOutbox({ conversationId: 101 })).toBe("zalo");
    const sampleAccount = {
      id: 1,
      channel: "zalo",
      providerAccountKey: "k1",
      displayName: "User A Account",
      label: null,
      colorTag: "blue" as const,
      isDefault: true,
      enabled: true,
      pausedAt: null,
      proxyUrl: null,
      ratePolicyJson: "{}",
      healthJson: "{}",
      connectionStatus: "connected",
      workerRunning: true,
      workerPid: 123,
      todayOutbound: 5,
      todayColdOutbound: 2,
      todayFailed: 0,
      status: "active",
    };
    managedAccounts.set([sampleAccount]);
    accountHealthById.set({
      1: {
        ...sampleAccount,
        channelAccountId: 1,
        state: "running",
        pid: 123,
        restartCount: 0,
        backoffUntilMs: 0,
        backoffMs: 0,
        lastSentAt: null,
      },
    });
    managedAccountsReady.set(true);
    managedAccountsError.set("stale error");
    zaloCampaign.begin();
    emailCampaign.begin();
    whatsappCircuitBreakerEvents.set([
      {
        id: 1,
        channel: "whatsapp",
        channelAccountId: 1,
        accountLabel: "WA",
        reasonCode: "limit",
        reasonVi: "Giới hạn",
        cooldownUntil: null,
        failoverAccountId: null,
        campaignPaused: true,
        message: "paused",
        receivedAt: "2027-01-01T00:00:00Z",
      },
    ]);
    unifiedCircuitBreakerEvents.set([
      {
        id: 2,
        channel: "zalo",
        channelAccountId: 2,
        accountLabel: "Zalo",
        reasonCode: "limit",
        reasonVi: "Giới hạn",
        cooldownUntil: null,
        failoverAccountId: null,
        campaignPaused: false,
        message: "warn",
        receivedAt: "2027-01-01T00:00:00Z",
      },
    ]);
    sessionTab.set("unread");
    sessionChannels.set(["zalo"]);
    sessionAccountIds.set([1]);
    sessionAllPlatforms.set(true);
    applyNotifications({ enabled: false, privacy_mode: true });
    applyTray({ close_to_tray: false, dnd_enabled: true });
    setActiveConversationId(101);
    rememberConversationMeta(101, { isGroup: true, groupName: "Secret Group A" });
    applyCurrency({ base_currency: "USD", exchange_rate: 26000 });
    await allowImageSender("vip@example.test");
    pollingComments.set(true);
    runningCampaignTick.set(true);

    // ---- Step 2: User A signs out ----
    const epochBeforeSignOut = workspaceEpoch();
    licenseVerified.set(false);
    licenseUser.set(null);
    await syncUserWorkspace({
      gateSettled: true,
      configured: true,
      verified: false,
      user: null,
    });

    expect(workspaceReady()).toBe(false);
    expect(activeWorkspaceUserId()).toBeNull();
    expect(workspaceEpoch()).toBeGreaterThan(epochBeforeSignOut);
    expect(workerDisconnects).toBeGreaterThanOrEqual(1);
    expect(daemonStops).toBeGreaterThanOrEqual(1);

    // User sidecars stopped, license sidecar STILL RUNNING & NOT STOPPED!
    expect(sidecarChildren.util[0]?.child.ended).toBe(true);
    expect(sidecarChildren.scraper[0]?.child.ended).toBe(true);
    expect(sidecarChildren.media[0]?.child.ended).toBe(true);
    expect(sidecarChildren.license[0]?.child.ended).toBe(false);

    // Every single User A RAM cache/signal is wiped to 0/empty/defaults.
    expect(inboxUnreadTotal()).toBe(0);
    expect(cachedChannelForOutbox({ conversationId: 101 })).toBeNull();
    expect(managedAccounts()).toEqual([]);
    expect(accountHealthById()).toEqual({});
    expect(managedAccountsReady()).toBe(false);
    expect(managedAccountsError()).toBeNull();
    expect(zaloCampaign.starting()).toBe(false);
    expect(emailCampaign.starting()).toBe(false);
    expect(whatsappCircuitBreakerEvents()).toEqual([]);
    expect(unifiedCircuitBreakerEvents()).toEqual([]);
    expect(sessionTab()).toBe("all");
    expect(sessionChannels()).toEqual([]);
    expect(sessionAccountIds()).toEqual([]);
    expect(sessionAllPlatforms()).toBe(false);
    expect(shellNotifications()).toEqual(DEFAULT_NOTIFICATIONS);
    expect(shellTray()).toEqual(DEFAULT_TRAY);
    expect(activeConversationId()).toBeNull();
    expect(getConversationMeta(101)).toBeNull();
    expect(currencySettings()).toEqual(DEFAULT_CURRENCY);
    expect(allowedImageSenders().size).toBe(0);
    expect(pollingComments()).toBe(false);
    expect(runningCampaignTick()).toBe(false);

    // ---- Step 3: User B logs in ----
    const epochBeforeB = workspaceEpoch();
    licenseVerified.set(true);
    licenseUser.set({ id: USER_B, email: "bob@example.test" });
    await syncUserWorkspace({
      gateSettled: true,
      configured: true,
      verified: true,
      user: { id: USER_B, email: "bob@example.test" },
    });

    const dirB = resolveUserDataDir(BASE_DIR, USER_B);
    expect(workspaceReady()).toBe(true);
    expect(activeWorkspaceUserId()).toBe(USER_B);
    expect(currentActiveDataDir()).toBe(dirB);
    expect(await importDataDir()).toBe(dirB);
    expect(await coreDataDir()).toBe(dirB);
    expect(workspaceEpoch()).toBeGreaterThan(epochBeforeB);
    expect(preparedUsers).toEqual([USER_A, USER_B]);
    expect(daemonDirs).toEqual([dirA, dirB]);

    // User B sidecars spawn inside User B's dir; license worker is STILL the exact same root instance!
    await callRulSidecar("util", "util.ping");
    await callRulSidecar("media", "media.ping");
    expect(sidecarChildren.util).toHaveLength(2);
    expect(sidecarChildren.util[1]?.dataDir).toBe(dirB);
    expect(sidecarChildren.media).toHaveLength(2);
    expect(sidecarChildren.media[1]?.dataDir).toBe(dirB);
    expect(sidecarChildren.license).toHaveLength(1);
    expect(sidecarChildren.license[0]?.dataDir).toBe(BASE_DIR);
    expect(sidecarChildren.license[0]?.child.ended).toBe(false);

    // Explicit stopUserRulSidecars never stops license worker either.
    await stopUserRulSidecars();
    expect(sidecarChildren.util[1]?.child.ended).toBe(true);
    expect(sidecarChildren.media[1]?.child.ended).toBe(true);
    expect(sidecarChildren.license[0]?.child.ended).toBe(false);
  } finally {
    await cleanupAll();
  }
});

test("syncUserWorkspace fails closed on invalid user_id and falls back cleanly on -104 UNSUPPORTED_OP", async () => {
  configureCoreRuntime({
    readProcessDataDir: () => BASE_DIR,
    isWorkerEnabled: () => true,
    connectWorker: async () => ({ keys: [], notes: [] }),
    disconnectWorker: async () => undefined,
    startDaemon: () => undefined,
    stopDaemon: async () => undefined,
    stopRulSidecars: async () => undefined,
  });

  try {
    // 1. Invalid traversal user_id -> fail closed, workspaceReady stays false, error shown.
    await syncUserWorkspace({
      gateSettled: true,
      configured: true,
      verified: true,
      user: { id: "../escape", email: "bad@example.test" },
    });
    expect(workspaceReady()).toBe(false);
    expect(activeWorkspaceUserId()).toBeNull();
    expect(workspaceError()).not.toBeNull();

    // 2. Fallback on legacy mock returning -104 when no DI hook overrides it:
    //    test via prepareUserWorkspace hook returning -104 -> verify error handling vs legacy caller.
    usePrepareUserWorkspace(null);
    // Install a fake license caller that throws -104 UNSUPPORTED_OP.
    const { useRulSidecarCaller } = await import("./stores/rulSidecars");
    useRulSidecarCaller("license", async (op) => {
      if (op === "license.prepareUserWorkspace") {
        throw new WorkerError(-104, "unsupported op", false);
      }
      throw new Error(`unexpected ${op}`);
    });

    await syncUserWorkspace({
      gateSettled: true,
      configured: true,
      verified: true,
      user: { id: USER_A, email: "fallback@example.test" },
    });
    expect(workspaceReady()).toBe(true);
    expect(workspaceError()).toBeNull();
    expect(activeWorkspaceUserId()).toBe(USER_A);
    expect(currentActiveDataDir()).toBe(resolveUserDataDir(BASE_DIR, USER_A));
    expect(await importDataDir()).toBe(resolveUserDataDir(BASE_DIR, USER_A));

    // Deactivate cleans up cleanly.
    await deactivateUserWorkspace();
    expect(workspaceReady()).toBe(false);
    expect(currentActiveDataDir()).toBe(BASE_DIR);
    await switchDataDir(null);
    expect(await startCore()).toBeUndefined();
  } finally {
    await cleanupAll();
  }
});

test("headless UI screen subtree unmounts on sign-out and remounts fresh on workspaceEpoch bump with 0 User A local state leaked to User B", async () => {
  const app = await open("./harness/PerUserWorkspaceHarness.tsx");
  await app.setViewport(960, 600);

  // Initially not ready -> screen is NOT mounted.
  await app.waitFor("id:btn-login-a");
  expect(app.shows("id:isolated-screen")).toBe(false);
  expect(app.texts()).toContain("ready:0");

  // Login A -> screen mounts as instance 1 with clean draft.
  await app.press("id:btn-login-a");
  await app.waitFor("id:isolated-screen");
  expect(app.texts()).toContain("instance:1");
  expect(app.texts()).toContain("draft:empty");
  expect(app.texts()).toContain(`user:${USER_A}`);

  // User A mutates screen-local signal and global unread badge.
  await app.press("id:btn-write-draft");
  await app.waitUntil(() => app.texts().includes("draft:user-a-private-draft"));
  expect(app.texts()).toContain("unread:9");

  // Sign out -> screen unmounts immediately and unread resets to 0.
  await app.press("id:btn-signout");
  await app.waitFor("id:isolated-screen", { state: "gone" });
  expect(app.texts()).toContain("ready:0");
  expect(app.texts()).toContain("unread:0");

  // Login B -> brand new screen instance 2 mounts with empty draft and User B id (0 leakage from User A).
  await app.press("id:btn-login-b");
  await app.waitFor("id:isolated-screen");
  expect(app.texts()).toContain("instance:2");
  expect(app.texts()).toContain("draft:empty");
  expect(app.texts()).toContain("unread:0");
  expect(app.texts()).toContain(`user:${USER_B}`);
  expect(app.texts().some((t) => t.includes("user-a-private-draft"))).toBe(false);
});
