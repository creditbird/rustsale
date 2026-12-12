import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { CONV_ACCOUNT_KEYS, CONV_LINK_KEYS, CONV_NATIVE_FALLBACK, CONV_PIN_KEYS, W2_KEYS, convHandlers } from "./stores/convWorker";
import { emitConversationLinked, onLocalEvent } from "./stores/coreEvents";
import { backendFor, resetRoute, routed } from "./stores/coreRoute";
import { connectWorker, disconnectWorker, enableWorker } from "./stores/workerWire";
import { WorkerError } from "./worker/errors";
import type { WorkerCore } from "./worker/core";

type Call = { op: string; args: Record<string, unknown> | undefined };
type Linked = [number, number | null];

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

function recorder() {
  const events: Linked[] = [];
  return { events, linked: (id: number, lead: number | null) => { events.push([id, lead]); } };
}

test("W2 answers the eight batch A commands and none of batch B", () => {
  expect(W2_KEYS).toHaveLength(8);
  expect([...CONV_LINK_KEYS, ...CONV_PIN_KEYS, ...CONV_ACCOUNT_KEYS].sort()).toEqual([...W2_KEYS]);
  for (const key of CONV_NATIVE_FALLBACK) expect(W2_KEYS).not.toContain(key);
});

test("a link writer sends named arguments, answers null like v3 and emits one event with the conversation id the worker returned", async () => {
  const { worker, calls } = fake(() => 41);
  const rec = recorder();
  const h = convHandlers(worker, rec.linked);
  expect(await h["ConversationActions.linkIdentity"]?.([{ identityId: 7, leadId: 9, junk: 1 }])).toBeNull();
  expect(calls).toEqual([{ op: "conversationActions.linkIdentity", args: { identityId: 7, leadId: 9 } }]);
  expect(rec.events).toEqual([[41, 9]]);
  expect(await h["ConversationActions.unlinkIdentity"]?.([{ identityId: 7 }])).toBeNull();
  expect(await h["ConversationActions.unlinkLead"]?.([{ leadId: 9 }])).toBeNull();
  expect(rec.events).toEqual([[41, 9], [41, null], [41, 9]]);
});

test("relinkLead emits for the source lead and, when it differs, for the target lead, both with the source's conversation", async () => {
  const { worker } = fake(() => 5);
  const rec = recorder();
  const h = convHandlers(worker, rec.linked);
  await h["ConversationActions.relinkLead"]?.([{ sourceLeadId: 1, targetLeadId: 2 }]);
  await h["ConversationActions.relinkLead"]?.([{ sourceLeadId: 3, targetLeadId: 3 }]);
  expect(rec.events).toEqual([[5, 1], [5, 2], [5, 3]]);
});

test("unlinkIdentity, unlinkLead and relinkLead emit nothing when the worker touched no conversation (id 0), failed, or answered something odd", async () => {
  const rec = recorder();
  const keys: [string, unknown][] = [
    ["ConversationActions.unlinkIdentity", { identityId: 1 }],
    ["ConversationActions.unlinkLead", { leadId: 1 }],
    ["ConversationActions.relinkLead", { sourceLeadId: 1, targetLeadId: 2 }],
  ];
  for (const answer of [0, -1, null, "7", 1.5]) {
    const { worker } = fake(() => answer);
    const h = convHandlers(worker, rec.linked);
    for (const [key, req] of keys) await h[key]?.([req]);
  }
  expect(rec.events).toEqual([]);
});

test("linkIdentity emits for id 0 like v3 (it publishes unconditionally), but not for a failure or an odd answer", async () => {
  const rec = recorder();
  const { worker } = fake(() => 0);
  expect(await convHandlers(worker, rec.linked)["ConversationActions.linkIdentity"]?.([{ identityId: 4, leadId: 9 }])).toBeNull();
  expect(rec.events).toEqual([[0, 9]]);
  for (const answer of [-1, null, "7", 1.5]) {
    const odd = fake(() => answer);
    await convHandlers(odd.worker, rec.linked)["ConversationActions.linkIdentity"]?.([{ identityId: 4, leadId: 9 }]);
  }
  expect(rec.events).toEqual([[0, 9]]);
  const failing = fake(() => { throw new WorkerError("APP_ERROR", "identity 1 not found", true); });
  let thrown: unknown = null;
  try {
    await convHandlers(failing.worker, rec.linked)["ConversationActions.linkIdentity"]?.([{ identityId: 1, leadId: 2 }]);
  } catch (e) {
    thrown = e;
  }
  expect(thrown instanceof WorkerError).toBe(true);
  expect(rec.events).toEqual([[0, 9]]);
});

test("pins keep the legacy shapes: pin answers the row, unpin answers null, the list is asked per conversation", async () => {
  const row = { id: 1, conversationId: 3, messageId: 8, pinnedBy: "Bạn", pinnedAt: "t", messageText: null, senderName: null };
  const { worker, calls } = fake((op) => (op === "conversationActions.pinnedMessages" ? [row] : op === "conversationActions.pinMessage" ? row : true));
  const h = convHandlers(worker, recorder().linked);
  expect(await h["ConversationActions.pinMessage"]?.([{ conversationId: 3, messageId: 8, pinnedBy: "Bạn" }])).toEqual(row);
  expect(await h["ConversationActions.unpinMessage"]?.([{ conversationId: 3, messageId: 8 }])).toBeNull();
  expect(await h["ConversationActions.pinnedMessages"]?.([3])).toEqual([row]);
  expect(await h["Conversations.directChatAccounts"]?.([])).toBe(true);
  expect(calls.map((c) => c.op)).toEqual([
    "conversationActions.pinMessage", "conversationActions.unpinMessage", "conversationActions.pinnedMessages", "conversations.directChatAccounts",
  ]);
  expect(calls[0]?.args).toEqual({ conversationId: 3, messageId: 8, pinnedBy: "Bạn" });
});

test("emitConversationLinked reaches onLocalEvent listeners with the v3 payload, and stops after unsubscribe", () => {
  const seen: Array<[string, unknown]> = [];
  const stop = onLocalEvent((name, payload) => { seen.push([name, payload]); });
  emitConversationLinked(12, 4);
  expect(seen).toEqual([["conversation-invalidated", { conversationId: 12, leadId: 4, channel: "zalo", reason: "link", messageId: null }]]);
  stop();
  emitConversationLinked(12, 4);
  expect(seen).toHaveLength(1);
});

test("through the app wiring a link write goes to the worker and the screen's listener hears conversation-invalidated", async () => {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  enableWorker(true);
  const calls: Call[] = [];
  const core = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        calls.push({ op, args });
        return op === "conversationActions.unlinkLead" ? 77 : true;
      },
    },
    db: { h: 7, path: "rustsale.db" },
  } as unknown as WorkerCore;
  await connectWorker({ start: async () => core });
  expect(backendFor("ConversationActions.unlinkLead")).toBe("rul");
  const seen: unknown[] = [];
  const stop = onLocalEvent((name, payload) => { if (name === "conversation-invalidated") seen.push(payload); });
  const legacyLog: string[] = [];
  const Actions = routed("ConversationActions", () => ({ unlinkLead: async () => { legacyLog.push("legacy"); } }) as never) as unknown as {
    unlinkLead(r: unknown): Promise<unknown>;
  };
  await Actions.unlinkLead({ leadId: 15 });
  stop();
  expect(legacyLog).toEqual([]);
  expect(calls[calls.length - 1]).toEqual({ op: "conversationActions.unlinkLead", args: { leadId: 15, h: 7 } });
  expect(seen).toEqual([{ conversationId: 77, leadId: 15, channel: "zalo", reason: "link", messageId: null }]);
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});
