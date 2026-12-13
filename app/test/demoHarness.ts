/**
 * RS-V4 #187: pure-TSX replacement for the native `Demo` module (`native/src/demo.rs`) used by the
 * 8 UI tests (`Conversation.test.tsx`, `Scraper.test.tsx`, `ScraperL5.test.tsx`, `UiChannelViewFilter.test.tsx`,
 * `UiConversationAdv.test.tsx`, `UiConversationParity.test.tsx`, `UiInboxL5.test.tsx`, `UiL4Settings.test.tsx`)
 * and `app/shots/ShotsApp.tsx`.
 *
 * Provides a 1-to-1 drop-in `Demo` object (`emit`, `shotsOnly`, `tempDir`, `prepare`, `seed`, `seedZaloAccount`)
 * with zero `rustsale/native` imports:
 * - `emit` delivers directly through `emitCoreEvent` (`stores/coreEvents.ts`) so `subscribeCoreEvents` hears it.
 * - `shotsOnly` uses `shotsOnlyFrom` (`testkit/sandbox.ts`) with explicit test config (never touches `process.env`).
 * - `tempDir` / `prepare` enforce the exact sandbox safety rules of `native/src/demo.rs` (refuses `com.rustsale.crm*`,
 *   `rustsale-v4`, relative paths, paths outside `tempDir`, and non-empty unmarked directories).
 * - `seed` / `seedZaloAccount` verify the prepared sandbox, remain idempotent per sandbox, and seed through either an
 *   injected worker caller (`leads.add`, `deals.create`, `conv.apply`, `test.seed`, `test.seedZaloAccount`) or the
 *   pure-TSX `testkit/fixtures.ts` state.
 */
import process from "process";
import { CoreError } from "../stores/coreError";
import { emitCoreEvent } from "../stores/coreEvents";
import {
  DEMO_ACCOUNT,
  type DemoAccount,
  type DemoConversation,
  type DemoJob,
  type DemoZaloAccount,
  demoConversations,
  demoJobs,
  demoZaloAccount,
} from "../testkit/fixtures";
import {
  MARKER,
  type SandboxFs,
  TEMP_DIR,
  memoryFs,
  namesRealData,
  normalize,
  prepareSandbox,
  realFs,
  shotsOnlyFrom,
  throwawayError,
} from "../testkit/sandbox";
import type { SeedResult } from "../testkit/seedOps";

/** Minimal worker interface for seeding via worker ops (`WorkerPool` or `dbWorker` satisfies this). */
export interface DemoWorkerCaller {
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** Optional custom seed backend for tests wiring a real or fake worker pool. */
export interface DemoSeedDriver {
  seed(sandboxDir: string): Promise<SeedResult>;
  seedZaloAccount(sandboxDir: string): Promise<{ accountKey: string }>;
}

/** Snapshot of seeded fixtures kept in memory by the default pure-TSX harness. */
export interface DemoHarnessSnapshot {
  preparedDirs: string[];
  activeDir: string | null;
  account: DemoAccount | null;
  conversations: DemoConversation[];
  jobs: DemoJob[];
  zaloAccount: DemoZaloAccount | null;
}

export interface DemoHarnessConfig {
  /** Filesystem implementation for `prepare` (`realFs` in desktop/testkit runs, `memoryFs()` in pure unit tests). */
  fs?: SandboxFs;
  /** Override for `tempDir()`. Defaults to `process.dataDir` when inside `TEMP_DIR`, otherwise `TEMP_DIR`. */
  tempBase?: string;
  /** Explicit `RS_SHOTS` value (`"1"` enables shots mode). */
  shotsEnabled?: string;
  /** Explicit `RS_SHOTS_ONLY` comma filter. */
  shotsOnly?: string;
  /** Optional worker caller used by `seed()` / `seedZaloAccount()` via worker ops. */
  worker?: DemoWorkerCaller;
  /** Optional worker seeding mode: `"test-ops"` (`test.seed` / `test.seedZaloAccount`) or `"domain-ops"` (`leads.add`, `deals.create`, `conv.apply`). */
  workerMode?: "test-ops" | "domain-ops";
  /** Optional custom seed driver (takes precedence over `worker`). */
  driver?: DemoSeedDriver;
}

export interface DemoSurface {
  emit(name: string, payload: unknown): void;
  shotsOnly(): string | null;
  tempDir(): Promise<string>;
  prepare(dir: string): Promise<void>;
  seed(): Promise<SeedResult>;
  seedZaloAccount(): Promise<{ accountKey: string }>;
}

/** Demo leads corresponding to the 3 seeded conversations (`demo_seed.rs` lead ids 1..3). */
export const DEMO_LEADS: ReadonlyArray<{
  name: string;
  phone: string;
  company: string;
  status: string;
}> = [
  { name: "Nguyễn Văn An", phone: "0901000001", company: "Demo Corp 1", status: "Contacted" },
  { name: "Trần Thị Bình", phone: "0901000002", company: "Demo Corp 2", status: "Qualified" },
  { name: "Lê Quang Cường", phone: "0901000003", company: "Demo Corp 3", status: "New" },
];

/** Demo deal seeded alongside demo leads when using domain worker ops. */
export const DEMO_DEAL = {
  title: "Báo giá lô hàng demo",
  amount: 15_000_000,
  stage: "Proposal",
} as const;

/**
 * Seeds demo entities through real Rul worker ops (`leads.add`, `deals.create`, `conv.apply`) so a
 * test running against `WorkerPool` can hydrate the database without any native `Demo.seed` SQL.
 */
export async function seedViaWorkerOps(worker: DemoWorkerCaller): Promise<SeedResult> {
  const leadIds: number[] = [];
  for (const lead of DEMO_LEADS) {
    const created = (await worker.call("leads.add", {
      name: lead.name,
      phone: lead.phone,
      company: lead.company,
      status: lead.status,
    })) as { id?: unknown } | number | null;
    const id = typeof created === "number" ? created : typeof created?.id === "number" ? created.id : leadIds.length + 1;
    leadIds.push(id);
  }
  await worker.call("deals.create", {
    leadId: leadIds[0],
    title: DEMO_DEAL.title,
    amount: DEMO_DEAL.amount,
    stage: DEMO_DEAL.stage,
  });
  const conversations = demoConversations();
  const jobs = demoJobs(25);
  await worker.call("conv.apply", {
    account: { ...DEMO_ACCOUNT },
    conversations,
    jobs,
  });
  const long = conversations.reduce((best, cur) => (cur.messages.length > best.messages.length ? cur : best), conversations[0]);
  return { longConversationId: long.id, longConversationMessages: long.messages.length };
}

function defaultTempBase(): string {
  const raw = (process as { dataDir?: string | null }).dataDir;
  if (typeof raw === "string" && raw.startsWith("/")) {
    try {
      const normalized = normalize(raw);
      if (throwawayError(normalized, TEMP_DIR) === null) return normalized;
    } catch {
      // Fall back to TEMP_DIR if process.dataDir cannot be normalized.
    }
  }
  return TEMP_DIR;
}

/** Creates an isolated `DemoHarness` instance (useful for parallel pure-TSX tests). */
export function createDemoHarness(initial: DemoHarnessConfig = {}): DemoSurface & {
  configure(next: DemoHarnessConfig | null): void;
  reset(): void;
  snapshot(): DemoHarnessSnapshot;
} {
  let config: DemoHarnessConfig = { ...initial };
  let activeDir: string | null = null;
  const preparedDirs = new Set<string>();
  const seededDirs = new Map<string, SeedResult>();
  const seededZaloDirs = new Map<string, { accountKey: string }>();
  let account: DemoAccount | null = null;
  let conversations: DemoConversation[] = [];
  let jobs: DemoJob[] = [];
  let zaloAccount: DemoZaloAccount | null = null;

  const currentFs = (): SandboxFs => config.fs ?? realFs;
  const currentTempBase = (): string => (config.tempBase !== undefined ? normalize(config.tempBase) : defaultTempBase());

  async function requirePreparedSandbox(): Promise<string> {
    if (activeDir === null) {
      throw new CoreError("invalid_request", "this data folder was not made for demo data (call Demo.prepare first)");
    }
    const base = currentTempBase();
    const err = throwawayError(activeDir, base);
    if (err !== null) {
      throw new CoreError("invalid_request", err);
    }
    const marked = preparedDirs.has(activeDir) && (await currentFs().isMarked(activeDir));
    if (!marked) {
      throw new CoreError("invalid_request", "this data folder was not made for demo data (call Demo.prepare first)");
    }
    return activeDir;
  }

  const surface: DemoSurface = {
    emit(name: string, payload: unknown): void {
      emitCoreEvent(name, payload);
    },

    shotsOnly(): string | null {
      return shotsOnlyFrom(config.shotsEnabled, config.shotsOnly);
    },

    async tempDir(): Promise<string> {
      return currentTempBase();
    },

    async prepare(dir: string): Promise<void> {
      if (namesRealData(dir)) {
        throw new CoreError("invalid_request", "demo data is never written to the app's own data folder");
      }
      let resolved: string;
      try {
        resolved = normalize(dir);
      } catch (e) {
        throw new CoreError("invalid_request", e instanceof Error ? e.message : String(e));
      }
      const base = currentTempBase();
      const refusal = throwawayError(resolved, base);
      if (refusal !== null) {
        throw new CoreError("invalid_request", refusal);
      }
      const fs = currentFs();
      if (base === TEMP_DIR) {
        try {
          await prepareSandbox(resolved, fs);
        } catch (e) {
          throw new CoreError("invalid_request", e instanceof Error ? e.message : String(e));
        }
      } else {
        await fs.mkdir(resolved);
        if (!(await fs.isMarked(resolved))) {
          if ((await fs.entries(resolved)) > 0) {
            throw new CoreError("invalid_request", "the demo folder must be new or empty");
          }
          await fs.writeMarker(resolved);
        }
      }
      preparedDirs.add(resolved);
      activeDir = resolved;
    },

    async seed(): Promise<SeedResult> {
      const dir = await requirePreparedSandbox();
      const existing = seededDirs.get(dir);
      if (existing !== undefined) return { ...existing };

      let result: SeedResult;
      if (config.driver !== undefined) {
        result = await config.driver.seed(dir);
      } else if (config.worker !== undefined) {
        if (config.workerMode === "domain-ops") {
          result = await seedViaWorkerOps(config.worker);
        } else {
          result = (await config.worker.call("test.seed", {})) as SeedResult;
        }
      } else {
        account = { ...DEMO_ACCOUNT };
        conversations = demoConversations();
        jobs = demoJobs(25);
        const long = conversations.reduce((a, c) => (c.messages.length > a.messages.length ? c : a), conversations[0]);
        result = { longConversationId: long.id, longConversationMessages: long.messages.length };
      }

      seededDirs.set(dir, { ...result });
      return { ...result };
    },

    async seedZaloAccount(): Promise<{ accountKey: string }> {
      const dir = await requirePreparedSandbox();
      const existing = seededZaloDirs.get(dir);
      if (existing !== undefined) return { ...existing };

      let result: { accountKey: string };
      if (config.driver !== undefined) {
        result = await config.driver.seedZaloAccount(dir);
      } else if (config.worker !== undefined) {
        if (config.workerMode === "domain-ops") {
          const acc = demoZaloAccount();
          await config.worker.call("conv.apply", { zaloAccount: acc });
          result = { accountKey: acc.zaloUid };
        } else {
          result = (await config.worker.call("test.seedZaloAccount", {})) as { accountKey: string };
        }
      } else {
        zaloAccount ??= demoZaloAccount();
        result = { accountKey: zaloAccount.zaloUid };
      }

      seededZaloDirs.set(dir, { ...result });
      return { ...result };
    },
  };

  function reset(): void {
    activeDir = null;
    preparedDirs.clear();
    seededDirs.clear();
    seededZaloDirs.clear();
    account = null;
    conversations = [];
    jobs = [];
    zaloAccount = null;
  }

  return {
    ...surface,
    configure(next: DemoHarnessConfig | null): void {
      config = next === null ? {} : { ...next };
      reset();
    },
    reset,
    snapshot(): DemoHarnessSnapshot {
      return {
        preparedDirs: [...preparedDirs],
        activeDir,
        account: account === null ? null : { ...account },
        conversations: conversations.slice(),
        jobs: jobs.slice(),
        zaloAccount: zaloAccount === null ? null : { ...zaloAccount },
      };
    },
  };
}

const defaultHarness = createDemoHarness();

/** Configure the process-wide `Demo` harness (tests inject `memoryFs()`, fake worker, or shots flags). */
export function configureDemoHarness(next: DemoHarnessConfig | null): void {
  defaultHarness.configure(next);
}

/** Clears seeded/prepared state on the process-wide `Demo` harness. */
export function resetDemoHarness(): void {
  defaultHarness.reset();
}

/** Reads the current in-memory state of the process-wide `Demo` harness. */
export function demoHarnessState(): DemoHarnessSnapshot {
  return defaultHarness.snapshot();
}

export const emit = (name: string, payload: unknown): void => defaultHarness.emit(name, payload);
export const shotsOnly = (): string | null => defaultHarness.shotsOnly();
export const tempDir = (): Promise<string> => defaultHarness.tempDir();
export const prepare = (dir: string): Promise<void> => defaultHarness.prepare(dir);
export const seed = (): Promise<SeedResult> => defaultHarness.seed();
export const seedZaloAccount = (): Promise<{ accountKey: string }> => defaultHarness.seedZaloAccount();

/** Drop-in pure-TSX replacement for `import { Demo } from "rustsale/native"`. */
export const Demo: DemoSurface = {
  emit,
  shotsOnly,
  tempDir,
  prepare,
  seed,
  seedZaloAccount,
};

export { MARKER, TEMP_DIR, memoryFs, type SandboxFs, type SeedResult };
