/**
 * RS-V4 #187: the worker "seed ops" the plan's §3 names for the `Demo.*` replacement. They exist only in the fake
 * worker (the real worker never gets a `test.*` op). The result shapes are the ones `Demo.seed` and
 * `Demo.seedZaloAccount` resolve, plus read ops a test uses in place of querying the seeded database.
 */
import { DEMO_ACCOUNT, demoConversations, demoJobs, demoZaloAccount, type DemoConversation, type DemoJob } from "./fixtures";
import { FakeWorker, type OpHandler } from "./fakeWorker";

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
      return { longConversationId: 1, longConversationMessages: 30 };
    },
    "test.seedZaloAccount": () => {
      state.zaloAccount ??= demoZaloAccount();
      return { accountKey: state.zaloAccount.zaloUid };
    },
    "test.account": () => ({ ...DEMO_ACCOUNT }),
    "test.conversations": () => state.conversations.map((c) => ({ id: c.id, title: c.title, messages: c.messages.length })),
    "test.job": (args) => {
      const job = state.jobs.find((j) => j.id === args.id);
      return job ?? null;
    },
  };
}

/** A fake worker with the seed ops and an empty database. */
export function seededWorker(): { worker: FakeWorker; state: SeedState } {
  const state: SeedState = { conversations: [], jobs: [], zaloAccount: null };
  return { worker: new FakeWorker(seedOps(state)), state };
}
