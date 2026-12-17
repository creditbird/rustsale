// RS #424: a freshly connected Fanpage is polled at once (no waiting for the 120 s idle tick) and the Messenger conversations it
// ingested are announced with `conversation-invalidated`; the poller waits up to 45 s for a first multi-page history sync.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { emitCoreEvent } from "./stores/coreEventSource";
import {
  FB_ACCOUNT_UPDATED_EVENT,
  FB_POLLER_IDLE_INTERVAL_MS,
  FB_POLLER_INTERVAL_MS,
  realFacebookPollerDeps,
  startFacebookCommentPoller,
  useFacebookPollerDeps,
  wakeFacebookPoller,
  type PollerRunOutput,
} from "./stores/facebookPoller";

const OK = (extra: string): PollerRunOutput => ({
  code: 0,
  signal: null,
  stdout: `{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0,"messenger_messages_ingested":3,"messenger_updated_conversation_ids":${extra}}}\n`,
  stderr: "",
});

test("the poller's per-run timeout is 45 s", () => {
  expect(realFacebookPollerDeps().timeoutMs).toBe(45_000);
});

for (const trigger of ["facebook-page-connected", FB_ACCOUNT_UPDATED_EVENT, "wake()"]) {
  test(`idle poller runs at once on ${trigger} and emits conversation-invalidated per updated conversation`, async () => {
    let active = false;
    let runs = 0;
    let tick: (() => void) | null = null;
    const intervals: number[] = [];
    const invalidated: number[] = [];
    let timeoutSeen: number | undefined;
    const stop = startFacebookCommentPoller({
      dataDir: () => "/tmp/rs-424-fb",
      emit: (name, payload) => {
        if (name === "conversation-invalidated") invalidated.push((payload as { conversationId: number }).conversationId);
      },
      hasActiveFacebookPages: async () => active,
      run: async (_p, _a, options): Promise<PollerRunOutput> => {
        runs += 1;
        timeoutSeen = (options as { timeoutMs?: number } | undefined)?.timeoutMs;
        return OK("[41,42]");
      },
      setIntervalFn: (fn, ms) => {
        tick = fn;
        intervals.push(ms);
        return intervals.length;
      },
      clearIntervalFn: () => undefined,
    });
    try {
      tick!();
      await eventually(async () => intervals.at(-1) === FB_POLLER_IDLE_INTERVAL_MS);
      expect(runs).toBe(0);

      active = true; // the Fanpage has just been connected
      if (trigger === "wake()") wakeFacebookPoller();
      else emitCoreEvent(trigger, { pageId: "p-424" });
      await eventually(async () => runs === 1);
      await eventually(async () => invalidated.length === 2);
      expect(invalidated).toEqual([41, 42]);
      expect(intervals.at(-1)).toBe(FB_POLLER_INTERVAL_MS);
      expect(timeoutSeen === undefined || timeoutSeen >= 45_000).toBe(true);
    } finally {
      stop();
      useFacebookPollerDeps(null);
    }
  });
}
