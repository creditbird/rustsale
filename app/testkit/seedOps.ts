/**
 * RS-V4 #187: the worker "seed ops" the plan's §3 names for the `Demo.*` replacement. They exist only in the fake
 * worker (the real worker never gets a `test.*` op). The result shapes are the ones `Demo.seed` and
 * `Demo.seedZaloAccount` resolve, plus read ops a test uses in place of querying the seeded database.
 */
import { WorkerPool, type PoolOptions } from "../worker";
import { DEMO_ACCOUNT, demoConversations, demoJobs, demoZaloAccount, type DemoConversation, type DemoJob } from "./fixtures";
import { DomainError, FakeWorker, fakeSpawn, type OpHandler } from "./fakeWorker";

/** What `Demo.seed` resolves. */
export interface SeedResult {
  longConversationId: number;
  longConversationMessages: number;
}

export interface SeedState {
  conversations: DemoConversation[];
  jobs: DemoJob[];
  zaloAccount: ReturnType<typeof demoZaloAccount> | null;
}

/** The ops, over one mutable state. Seeding twice adds nothing, as the native seed does. */
export function seedOps(state: SeedState): Record<string, OpHandler> {
  return {
    "test.seed": (): SeedResult => {
      if (state.conversations.length === 0) {
        state.conversations = demoConversations();
        state.jobs = demoJobs(25);
      }
      const long = state.conversations.reduce((a, c) => (c.messages.length > a.messages.length ? c : a), state.conversations[0]);
      return { longConversationId: long.id, longConversationMessages: long.messages.length };
    },
    "test.seedZaloAccount": () => {
      state.zaloAccount ??= demoZaloAccount();
      return { accountKey: state.zaloAccount.zaloUid };
    },
    "test.fail": () => {
      throw new DomainError("Database query error: Query returned no rows");
    },
    "test.account": () => ({ ...DEMO_ACCOUNT }),
    "test.conversations": () => state.conversations.map((c) => ({ id: c.id, title: c.title, messages: c.messages.length })),
    "test.job": (args) => {
      const job = state.jobs.find((j) => j.id === args.id);
      return job ?? null;
    },
  };
}

/**
 * A real `WorkerPool` whose child processes are fake workers over one shared state (an empty database).
 * One reader next to the writer keeps it light; pass `options` to change the pool.
 */
export function seededPool(options: PoolOptions = {}): { pool: WorkerPool; state: SeedState; workers: FakeWorker[] } {
  const state: SeedState = { conversations: [], jobs: [], zaloAccount: null };
  const workers: FakeWorker[] = [];
  const pool = new WorkerPool({
    readers: 1,
    timeoutMs: 5000,
    platform: "linux", // the children are fakes: any OS starts them without a packaged worker
    ...options,
    spawn: fakeSpawn(() => {
      const worker = new FakeWorker(seedOps(state));
      workers.push(worker);
      return worker;
    }),
  });
  return { pool, state, workers };
}
