import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { CONV_ACCOUNT_KEYS, CONV_INBOX_KEYS, CONV_LINK_KEYS, CONV_PIN_KEYS, CONV_TIMELINE_KEYS, CONV_WRITE_KEYS, INBOX_SLICE, UNSUPPORTED_OP_RETRY_MS, W2_KEYS, convHandlers } from "./stores/convWorker";
import { emitConversationLinked, emitCoreEvent, joinCoreEventSources, onLocalEvent } from "./stores/coreEvents";
import { backendFor, resetRoute, routed } from "./stores/coreRoute";
import { type InboxRow, pageInbox, parseInboxQuery } from "./stores/inboxPage";
import { connectWorker, disconnectWorker, enableWorker } from "./stores/workerWire";
import { useEngineCaller } from "./stores/engineOps";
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

test("W2 answers the batch A commands, the inbox, and the five batch B commands (B1): nothing is left on the native core", () => {
  expect(W2_KEYS).toHaveLength(15);
  expect([...CONV_LINK_KEYS, ...CONV_PIN_KEYS, ...CONV_ACCOUNT_KEYS, ...CONV_INBOX_KEYS, ...CONV_TIMELINE_KEYS, ...CONV_WRITE_KEYS].sort()).toEqual([...W2_KEYS]);
  for (const key of [
    "Conversations.markRead", "Conversations.timeline",
    "ConversationActions.contactTimeline", "ConversationActions.identityTimeline", "ConversationActions.deleteConversation",
  ]) expect(W2_KEYS).toContain(key);
});

/** A recorder for `conversation-invalidated`: `[conversationId, reason]`. */
function invalidations() {
  const events: [number, string][] = [];
  return { events, invalidated: (id: number, reason: string) => { events.push([id, reason]); } };
}

test("the three timelines send named arguments and leave out what the caller left null or undefined", async () => {
  const { worker, calls } = fake(() => ({ items: [], nextBefore: null }));
  const h = convHandlers(worker, recorder().linked, invalidations().invalidated);
  const before = { occurredAt: 1700000000, messageId: 9 };
  expect(await h["Conversations.timeline"]?.([5, before, 40])).toEqual({ items: [], nextBefore: null });
  await h["Conversations.timeline"]?.([5, null, undefined]);
  await h["ConversationActions.contactTimeline"]?.([8, ["zalo", "whatsapp"], before, 20]);
  await h["ConversationActions.contactTimeline"]?.([8, undefined, null, undefined]);
  await h["ConversationActions.identityTimeline"]?.([3, before, 10]);
  await h["ConversationActions.identityTimeline"]?.([3, null, null]);
  expect(calls).toEqual([
    { op: "conversations.timeline", args: { conversationId: 5, before, limit: 40 } },
    { op: "conversations.timeline", args: { conversationId: 5 } },
    { op: "conversationActions.contactTimeline", args: { leadId: 8, channels: ["zalo", "whatsapp"], before, limit: 20 } },
    { op: "conversationActions.contactTimeline", args: { leadId: 8 } },
    { op: "conversationActions.identityTimeline", args: { identityId: 3, before, limit: 10 } },
    { op: "conversationActions.identityTimeline", args: { identityId: 3 } },
  ]);
});

test("markRead parses lead:, identity: and conversation: keys, and answers null without calling the worker for anything else", async () => {
  const { worker, calls } = fake(() => ({ changed: 0, conversationIds: [] }));
  const inv = invalidations();
  const h = convHandlers(worker, recorder().linked, inv.invalidated);
  for (const key of ["lead:4", "identity:5", "conversation:6"]) expect(await h["Conversations.markRead"]?.([key])).toBeNull();
  expect(calls).toEqual([
    { op: "conversations.markRead", args: { leadId: 4 } },
    { op: "conversations.markRead", args: { identityId: 5 } },
    { op: "conversations.markRead", args: { conversationId: 6 } },
  ]);
  for (const key of ["group:1", "lead:", "lead:0", "lead:-3", "lead:1.5", "lead:99999999999999999999", "conversation:7 ", "", 12, null, undefined]) {
    expect(await h["Conversations.markRead"]?.([key])).toBeNull();
  }
  expect(calls).toHaveLength(3);
  expect(inv.events).toEqual([]);
});

test("markRead emits one 'metadata' invalidation per conversation, only when the worker changed something", async () => {
  const inv = invalidations();
  let reply: unknown = { changed: 2, conversationIds: [11, 12, 0, "x", 1.5] };
  const { worker } = fake(() => reply);
  const h = convHandlers(worker, recorder().linked, inv.invalidated);
  expect(await h["Conversations.markRead"]?.(["lead:4"])).toBeNull();
  expect(inv.events).toEqual([[11, "metadata"], [12, "metadata"]]);
  for (reply of [{ changed: 0, conversationIds: [13] }, { conversationIds: [14] }, true, null, "odd"]) {
    expect(await h["Conversations.markRead"]?.(["lead:4"])).toBeNull();
  }
  expect(inv.events).toHaveLength(2);
});

test("markRead lets a worker failure through and emits nothing", async () => {
  const inv = invalidations();
  const { worker } = fake(() => { throw new WorkerError("APP_ERROR", "db is locked", true); });
  const h = convHandlers(worker, recorder().linked, inv.invalidated);
  let thrown: unknown = null;
  try { await h["Conversations.markRead"]?.(["lead:4"]); } catch (e) { thrown = e; }
  expect(thrown instanceof WorkerError).toBe(true);
  expect(inv.events).toEqual([]);
});

test("deleteConversation sends only the id that was given, emits 'link' for each conversation removed, and answers null", async () => {
  const inv = invalidations();
  const { worker, calls } = fake(() => ({ conversationIds: [21, 22] }));
  const h = convHandlers(worker, recorder().linked, inv.invalidated);
  expect(await h["ConversationActions.deleteConversation"]?.([{ conversationId: 21, junk: 1 }])).toBeNull();
  await h["ConversationActions.deleteConversation"]?.([{ identityId: 3, conversationId: null }]);
  await h["ConversationActions.deleteConversation"]?.([{ leadId: 8 }]);
  expect(calls).toEqual([
    { op: "conversationActions.deleteConversation", args: { conversationId: 21 } },
    { op: "conversationActions.deleteConversation", args: { identityId: 3 } },
    { op: "conversationActions.deleteConversation", args: { leadId: 8 } },
  ]);
  expect(inv.events).toEqual([[21, "link"], [22, "link"], [21, "link"], [22, "link"], [21, "link"], [22, "link"]]);
});

test("deleteConversation emits nothing for an empty or odd answer, and nothing when the worker fails", async () => {
  const inv = invalidations();
  let reply: unknown = { conversationIds: [] };
  const { worker } = fake(() => {
    if (reply === "fail") throw new WorkerError("APP_ERROR", "conversation 9 not found", true);
    return reply;
  });
  const h = convHandlers(worker, recorder().linked, inv.invalidated);
  for (reply of [{ conversationIds: [] }, { conversationIds: [0, -1] }, {}, true, null]) {
    expect(await h["ConversationActions.deleteConversation"]?.([{ conversationId: 9 }])).toBeNull();
  }
  reply = "fail";
  let thrown: unknown = null;
  try { await h["ConversationActions.deleteConversation"]?.([{ conversationId: 9 }]); } catch (e) { thrown = e; }
  expect(thrown instanceof WorkerError).toBe(true);
  expect(inv.events).toEqual([]);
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

// ---- #173 PR 3: Conversations.inboxPage ----

function row(i: number) {
  return {
    key: `lead:${i}`, kind: "customer", leadId: i, conversationId: null, identityId: null, title: `Contact ${i}`,
    avatarUrl: null, lastMessagePreview: `hi ${i}`, lastMessageAt: `2026-01-${String(1 + (i % 28)).padStart(2, "0")}`,
    unreadCount: i % 3, channels: [{ channel: "zalo", messageCount: 1, unreadCount: i % 3 }], replyTargets: [],
    participantCount: 1, participants: [],
  };
}

/**
 * A worker holding `n` inbox rows that answers `-102` for any slice longer than `cap` rows. `top` is what it does for
 * `conversations.inboxTop`: `false` is a binary without the op (`-104`), `true` answers the first rows of the whole
 * list in `pageInbox` order and its size, `"too-large"` answers `-102`.
 */
function inboxWorker(n: number, cap = Infinity, top: boolean | "too-large" = false, counts: false | "too-large" | ((rows: InboxRow[]) => unknown) = false) {
  const rows = Array.from({ length: n }, (_, i) => row(i));
  return fake((op, args) => {
    if (op === "conversations.inboxCounts") {
      if (counts === false) throw new WorkerError(-104, "unsupported op", true);
      if (counts === "too-large") throw new WorkerError(-102, "reply too large", true);
      return counts(rows as InboxRow[]);
    }
    if (op === "conversations.inboxTop") {
      if (top === false) throw new WorkerError(-104, "unsupported op", true);
      if (top === "too-large") throw new WorkerError(-102, "reply too large", true);
      const sorted = pageInbox(rows as InboxRow[], parseInboxQuery(null), null, 200).items;
      return { items: sorted.slice(0, Number(args?.limit)), total: n };
    }
    if (op !== "conversations.inboxPage") throw new Error(`unexpected ${op}`);
    const offset = Number(args?.offset ?? 0);
    const limit = Number(args?.limit ?? 250);
    if (Math.min(limit, n - offset) > cap) throw new WorkerError(-102, "reply too large", true);
    return rows.slice(offset, offset + limit);
  });
}

test("RS #522 the 'Lưu trữ' query reads the archived rows with `archived: 1` on every slice, never inboxTop; a normal query sends no archived", async () => {
  const { worker, calls } = inboxWorker(300, Infinity, true);
  const h = convHandlers(worker, recorder().linked);
  const page = (await h["Conversations.inboxPage"]?.([{ sort: "recent", archived: true }, null, 50])) as { items: unknown[]; total: number };
  expect(page.total).toBe(300);
  const slices = calls.filter((c) => c.op === "conversations.inboxPage");
  expect(slices.length).toBeGreaterThan(0);
  expect(slices.every((c) => c.args?.archived === 1)).toBe(true);
  expect(calls.some((c) => c.op === "conversations.inboxTop")).toBe(false);
  calls.length = 0;
  await h["Conversations.inboxPage"]?.([{ sort: "recent", unreadOnly: true }, null, 50]);
  expect(calls.filter((c) => c.op === "conversations.inboxPage").every((c) => c.args?.archived === undefined)).toBe(true);
});

test("inboxPage reads the rows in slices of INBOX_SLICE and pages them like v3 (recent first, cursor, total)", async () => {
  const { worker, calls } = inboxWorker(600);
  const h = convHandlers(worker, recorder().linked);
  const page = (await h["Conversations.inboxPage"]?.([{ sort: "recent" }, null, 50])) as { items: { key: string }[]; total: number; nextCursor: string | null };
  expect(page.total).toBe(600);
  expect(page.items).toHaveLength(50);
  expect(typeof page.nextCursor).toBe("string");
  expect(calls.filter((c) => c.op === "conversations.inboxPage").map((c) => c.args)).toEqual([
    { offset: 0, limit: INBOX_SLICE }, { offset: INBOX_SLICE, limit: INBOX_SLICE }, { offset: 2 * INBOX_SLICE, limit: INBOX_SLICE },
  ]);
  // Walk every page: each row once.
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i += 1) {
    const p = (await h["Conversations.inboxPage"]?.([{ sort: "recent" }, cursor, 200])) as { items: { key: string }[]; nextCursor: string | null };
    seen.push(...p.items.map((it) => it.key));
    cursor = p.nextCursor;
    if (cursor === null) break;
  }
  expect(seen).toHaveLength(600);
  expect(new Set(seen).size).toBe(600);
});

test("RS #488 inboxCounts is ONE full read of the inbox and counts every row (600 rows, not the first 200)", async () => {
  const { worker, calls } = inboxWorker(600);
  const h = convHandlers(worker, recorder().linked);
  const c = (await h["Conversations.inboxCounts"]?.([])) as { unread: number; waiting: number; byChannel: Record<string, number>; present: string[] };
  expect(c.unread).toBe(400); // i % 3 > 0 for 600 rows
  expect(c.byChannel.zalo).toBe(400);
  expect(c.present).toEqual(["zalo"]);
  expect(calls.map((x) => x.op)).toEqual(["conversations.inboxCounts", "conversations.inboxPage", "conversations.inboxPage", "conversations.inboxPage"]);
});

test("RS #517 inboxCounts with platforms selected asks the worker ONCE with `channels` (no row read, no 1,500-row ceiling)", async () => {
  const answer = { unread: 1700, waiting: 1800, byChannel: { zalo: 1200 }, present: ["zalo"], filtered: 1 };
  const { worker, calls } = inboxWorker(600, Infinity, false, () => answer);
  const h = convHandlers(worker, recorder().linked);
  const got = await h["Conversations.inboxCounts"]?.(["k1", ["whatsapp", "zalo", "viber"]]);
  expect(got).toEqual({ unread: 1700, waiting: 1800, byChannel: { zalo: 1200 }, present: ["zalo"] });
  // junk names are dropped, the rest keeps the registry order, the held key rides along
  expect(calls).toEqual([{ op: "conversations.inboxCounts", args: { readKey: "k1", channels: ["zalo", "whatsapp"] } }]);
  // no platforms (or only junk) is the old call
  calls.length = 0;
  await h["Conversations.inboxCounts"]?.([null, []]);
  await h["Conversations.inboxCounts"]?.([null, ["viber"]]);
  expect(calls).toEqual([{ op: "conversations.inboxCounts", args: undefined }, { op: "conversations.inboxCounts", args: undefined }]);
});

test("RS #517 a binary from before #517 ignores `channels` (no `filtered: 1`): the host counts the slices instead of showing the unfiltered numbers", async () => {
  const unfiltered = { unread: 999, waiting: 999, byChannel: {}, present: [] };
  const { worker, calls } = inboxWorker(600, Infinity, false, () => unfiltered);
  const h = convHandlers(worker, recorder().linked);
  const zalo = (await h["Conversations.inboxCounts"]?.([null, ["zalo"]])) as { unread: number };
  expect(zalo.unread).toBe(400); // the 600 fixture rows are all Zalo
  expect(calls.filter((x) => x.op === "conversations.inboxPage").length).toBeGreaterThan(0);
  const wa = (await h["Conversations.inboxCounts"]?.([null, ["whatsapp"]])) as { unread: number; waiting: number };
  expect(wa).toMatchObject({ unread: 0, waiting: 0 });
});

test("RS #517 platform-filtered counts fall back to the slices on -104 and -102 too", async () => {
  for (const mode of [false, "too-large"] as const) {
    const { worker, calls } = inboxWorker(600, Infinity, false, mode);
    const h = convHandlers(worker, recorder().linked);
    const zalo = (await h["Conversations.inboxCounts"]?.([null, ["zalo"]])) as { unread: number };
    expect(zalo.unread).toBe(400);
    expect(calls.some((x) => x.op === "conversations.inboxPage")).toBe(true);
  }
});

test("RS #492 inboxCounts is ONE worker call when the binary has the op (no row read, no 1,500-row ceiling)", async () => {
  const answer = { unread: 1700, waiting: 1800, byChannel: { zalo: 1200, email: 500 }, present: ["email", "zalo"] };
  const { worker, calls } = inboxWorker(3, Infinity, false, () => answer);
  const h = convHandlers(worker, recorder().linked);
  expect(await h["Conversations.inboxCounts"]?.([])).toEqual(answer);
  expect(await h["Conversations.inboxCounts"]?.([])).toEqual(answer);
  expect(calls.map((x) => x.op)).toEqual(["conversations.inboxCounts", "conversations.inboxCounts"]);
});

test("RS #492 N-a: the open conversation held read is passed as readKey and counts as read (worker and slice fallback agree)", async () => {
  let seen: Record<string, unknown> | undefined;
  const fastW = inboxWorker(3, Infinity, false, () => ({ unread: 0, waiting: 0, byChannel: {}, present: ["zalo"] }));
  const spy = { call: async (op: string, args?: Record<string, unknown>) => { if (op === "conversations.inboxCounts") seen = args; return fastW.worker.call(op, args); } };
  await convHandlers(spy, recorder().linked)["Conversations.inboxCounts"]?.(["lead:1"]);
  expect(seen).toEqual({ readKey: "lead:1" });
  await convHandlers(spy, recorder().linked)["Conversations.inboxCounts"]?.([null]);
  expect(seen).toBeUndefined();
  // Slice fallback: lead:1 and lead:2 have unread (i % 3), holding lead:1 read leaves one.
  const h = convHandlers(inboxWorker(3).worker, recorder().linked);
  expect(((await h["Conversations.inboxCounts"]?.([])) as { unread: number }).unread).toBe(2);
  expect(((await h["Conversations.inboxCounts"]?.(["lead:1"])) as { unread: number; byChannel: Record<string, number> })).toMatchObject({ unread: 1, byChannel: { zalo: 1 } });
});

test("RS #492 inboxCounts asks an old binary (-104) once, then counts from the slices every time", async () => {
  const { worker, calls } = inboxWorker(600);
  const h = convHandlers(worker, recorder().linked);
  await h["Conversations.inboxCounts"]?.([]);
  await h["Conversations.inboxCounts"]?.([]);
  expect(calls.filter((x) => x.op === "conversations.inboxCounts")).toHaveLength(1);
  expect(calls.filter((x) => x.op === "conversations.inboxPage")).toHaveLength(6);
});

/** A worker that is the old binary (no inboxCounts / inboxTop, `-104`) until `upgrade()`, then the new one; every op is recorded. */
function upgradableWorker(n: number) {
  const old = inboxWorker(n);
  const fresh = inboxWorker(n, Infinity, true, (rows) => ({ unread: 7, waiting: 2, byChannel: { zalo: 7 }, present: ["zalo"], seen: rows.length }));
  let upgraded = false;
  const ops: string[] = [];
  return {
    worker: { call: async (op: string, args?: Record<string, unknown>) => { ops.push(op); return (upgraded ? fresh : old).worker.call(op, args); } },
    upgrade: () => { upgraded = true; },
    ops,
  };
}

test("RS #506 N3 inboxCounts: -104 first, then the worker has the op: asked again after the retry period, not before", async () => {
  let clock = 1_000_000;
  const w = upgradableWorker(300);
  const h = convHandlers(w.worker, recorder().linked, undefined, () => clock);
  const first = (await h["Conversations.inboxCounts"]?.([])) as { unread: number };
  expect(first.unread).toBe(200); // counted from the slices (300 rows, i % 3 unread)
  expect(w.ops.filter((o) => o === "conversations.inboxCounts")).toHaveLength(1);
  w.upgrade();
  clock += UNSUPPORTED_OP_RETRY_MS - 1; // still inside the period: not asked, the slices again
  expect(((await h["Conversations.inboxCounts"]?.([])) as { unread: number }).unread).toBe(200);
  expect(w.ops.filter((o) => o === "conversations.inboxCounts")).toHaveLength(1);
  clock += 1; // the period is over: asked again and the new worker answers in one call
  const slicesBefore = w.ops.filter((o) => o === "conversations.inboxPage").length;
  expect(await h["Conversations.inboxCounts"]?.([])).toMatchObject({ unread: 7, waiting: 2, byChannel: { zalo: 7 }, present: ["zalo"] });
  expect(w.ops.filter((o) => o === "conversations.inboxCounts")).toHaveLength(2);
  expect(w.ops.filter((o) => o === "conversations.inboxPage")).toHaveLength(slicesBefore); // no slice read
  await h["Conversations.inboxCounts"]?.([]); // and from now on it is one call each time
  expect(w.ops.filter((o) => o === "conversations.inboxCounts")).toHaveLength(3);
});

test("RS #506 N3 inboxCounts: an old binary that answers -104 again is asked once per period, not on every call", async () => {
  let clock = 5_000;
  const { worker, calls } = inboxWorker(300);
  const h = convHandlers(worker, recorder().linked, undefined, () => clock);
  for (let i = 0; i < 3; i += 1) await h["Conversations.inboxCounts"]?.([]);
  expect(calls.filter((x) => x.op === "conversations.inboxCounts")).toHaveLength(1);
  clock += UNSUPPORTED_OP_RETRY_MS;
  for (let i = 0; i < 3; i += 1) await h["Conversations.inboxCounts"]?.([]);
  expect(calls.filter((x) => x.op === "conversations.inboxCounts")).toHaveLength(2);
});

test("RS #506 N3 inboxTop: -104 first, then the op exists: the default first page asks again after the retry period", async () => {
  let clock = 9_000;
  const w = upgradableWorker(300);
  const h = convHandlers(w.worker, recorder().linked, undefined, () => clock);
  const a = (await h["Conversations.inboxPage"]?.([null, null, 50])) as Page;
  expect(a.total).toBe(300);
  w.upgrade();
  await h["Conversations.inboxPage"]?.([null, null, 50]);
  expect(w.ops.filter((o) => o === "conversations.inboxTop")).toHaveLength(1);
  clock += UNSUPPORTED_OP_RETRY_MS;
  const b = (await h["Conversations.inboxPage"]?.([null, null, 50])) as Page;
  expect(b).toEqual(a);
  expect(w.ops.filter((o) => o === "conversations.inboxTop")).toHaveLength(2);
});

test("RS #492 inboxCounts falls back to the slices on -102 for that call and asks again next time", async () => {
  const { worker, calls } = inboxWorker(300, Infinity, false, "too-large");
  const h = convHandlers(worker, recorder().linked);
  const c = (await h["Conversations.inboxCounts"]?.([])) as { unread: number };
  expect(c.unread).toBe(200);
  await h["Conversations.inboxCounts"]?.([]);
  expect(calls.filter((x) => x.op === "conversations.inboxCounts")).toHaveLength(2);
});

test("RS #492 inboxCounts rejects a malformed worker answer and passes on any other worker error", async () => {
  for (const bad of [null, { unread: -1, waiting: 0, byChannel: {}, present: [] }, { unread: 1, waiting: 0, byChannel: { zalo: "x" }, present: [] }, { unread: 1, waiting: 0, byChannel: {}, present: [1] }]) {
    const h = convHandlers(inboxWorker(1, Infinity, false, () => bad).worker, recorder().linked);
    await expect(h["Conversations.inboxCounts"]?.([])).rejects.toThrow("conversations.inboxCounts: expected");
  }
  const failing = fake(() => { throw new WorkerError("APP_ERROR", "db is locked", true); });
  const h = convHandlers(failing.worker, recorder().linked);
  await expect(h["Conversations.inboxCounts"]?.([])).rejects.toMatchObject({ code: "APP_ERROR" });
});

test("inboxPage halves a slice that answers -102 and still reads every row once", async () => {
  const { worker, calls } = inboxWorker(300, 70);
  const h = convHandlers(worker, recorder().linked);
  const page = (await h["Conversations.inboxPage"]?.([null, undefined, 200])) as { items: unknown[]; total: number };
  expect(page.total).toBe(300);
  expect(page.items).toHaveLength(200);
  expect(calls.some((c) => c.args?.limit === INBOX_SLICE)).toBe(true);
  expect(calls.every((c) => Number(c.args?.limit) <= INBOX_SLICE)).toBe(true);
});

test("inboxPage passes on a -102 for one row and any other worker error", async () => {
  for (const [cap, code] of [[0, -102], [Infinity, "APP_ERROR"]] as const) {
    const { worker } = cap === 0 ? inboxWorker(3, 0) : fake(() => { throw new WorkerError("APP_ERROR", "no such table: leads", true); });
    const h = convHandlers(worker, recorder().linked);
    let thrown: unknown = null;
    try {
      await h["Conversations.inboxPage"]?.([{}, null, 10]);
    } catch (e) {
      thrown = e;
    }
    expect((thrown as { code?: unknown } | null)?.code).toBe(code);
  }
});

test("inboxPage checks the query before it reads and the cursor after, with v3 codes", async () => {
  const { worker, calls } = inboxWorker(5);
  const h = convHandlers(worker, recorder().linked);
  for (const bad of [{ kind: "lead" }, { sort: "oldest" }, { channel: "sms" }, { unreadOnly: "yes" }, [1]]) {
    let thrown: unknown = null;
    try {
      await h["Conversations.inboxPage"]?.([bad, null, 10]);
    } catch (e) {
      thrown = e;
    }
    expect((thrown as { code?: unknown } | null)?.code).toBe("invalid_request");
  }
  expect(calls).toHaveLength(0);
  let thrown: unknown = null;
  try {
    await h["Conversations.inboxPage"]?.([{}, "not json", 10]);
  } catch (e) {
    thrown = e;
  }
  expect((thrown as { code?: unknown } | null)?.code).toBe("invalid_cursor");
  expect(calls).toHaveLength(1);
});

test("joinCoreEventSources: one listener hears the native source and the host's own, and one stop ends both", () => {
  const native: { listener: ((name: string, payload: unknown) => void) | null } = { listener: null };
  const heard: string[] = [];
  const stop = joinCoreEventSources((l) => { native.listener = l; return () => { native.listener = null; }; }, (name) => { heard.push(name); });
  native.listener?.("from-native", null);
  emitCoreEvent("from-host", null);
  expect(heard).toEqual(["from-native", "from-host"]);
  stop();
  stop();
  expect(native.listener).toBeNull();
  emitCoreEvent("after-stop", null);
  expect(heard).toHaveLength(2);
});

test("joinCoreEventSources: a native source that throws leaves no host listener behind", () => {
  const heard: string[] = [];
  expect(() => joinCoreEventSources(() => { throw new Error("native down"); }, (name) => { heard.push(name); })).toThrow("native down");
  emitCoreEvent("x", null);
  expect(heard).toEqual([]);
});

// ---- #221 B2: the first screen in one call ----

type Page = { items: { key: string }[]; total: number; nextCursor: string | null };
const inboxCalls = (calls: Call[]) => calls.map((c) => [c.op, c.args]);

test("the default first page is ONE inboxTop call (limit = page size) and equals the page of the full read", async () => {
  const full = inboxWorker(1500);
  const want = (await convHandlers(full.worker, recorder().linked)["Conversations.inboxPage"]?.([{ sort: "recent" }, null, 50])) as Page;
  expect(full.calls.filter((c) => c.op === "conversations.inboxPage")).toHaveLength(7); // the 7 calls of the QA diagnosis: 6 full slices and the empty one that ends the read

  const { worker, calls } = inboxWorker(1500, Infinity, true);
  const h = convHandlers(worker, recorder().linked);
  const got = (await h["Conversations.inboxPage"]?.([{ sort: "recent" }, null, 50])) as Page;
  expect(inboxCalls(calls)).toEqual([["conversations.inboxTop", { limit: 50 }]]);
  expect(got).toEqual(want);
  expect(got.items).toHaveLength(50);
  expect(got.total).toBe(1500);

  // The cursor of the one-call page continues on the slice path and gives the same second page as the full read.
  const next = (await h["Conversations.inboxPage"]?.([{ sort: "recent" }, got.nextCursor, 50])) as Page;
  const wantNext = (await convHandlers(inboxWorker(1500).worker, recorder().linked)["Conversations.inboxPage"]?.([{ sort: "recent" }, want.nextCursor, 50])) as Page;
  expect(next).toEqual(wantNext);
});

test("no query, a blank search and a page size of 0 or over 200 are still the default page; the size is clamped as v3", async () => {
  for (const [query, limit, sent] of [[undefined, 0, 50], [null, 500, 200], [{ search: "  \u00a0 " }, 20, 20], [{ sort: "recent", unreadOnly: false }, 1.9, 1]] as const) {
    const { worker, calls } = inboxWorker(300, Infinity, true);
    const got = (await convHandlers(worker, recorder().linked)["Conversations.inboxPage"]?.([query, undefined, limit])) as Page;
    expect(inboxCalls(calls)).toEqual([["conversations.inboxTop", { limit: sent }]]);
    expect(got.items).toHaveLength(sent);
    expect(got.total).toBe(300);
  }
});

test("the whole list in one page has no cursor", async () => {
  const { worker } = inboxWorker(7, Infinity, true);
  const got = (await convHandlers(worker, recorder().linked)["Conversations.inboxPage"]?.([null, null, 50])) as Page;
  expect(got.items).toHaveLength(7);
  expect(got.total).toBe(7);
  expect(got.nextCursor).toBeNull();
});

test("a filter, a search, another sort, a reverse or a cursor never asks inboxTop", async () => {
  const { worker, calls } = inboxWorker(60, Infinity, true);
  const h = convHandlers(worker, recorder().linked);
  const first = (await h["Conversations.inboxPage"]?.([null, null, 10])) as Page;
  expect(calls.map((c) => c.op)).toEqual(["conversations.inboxTop"]);
  calls.length = 0;
  for (const [query, cursor] of [
    [{ search: "contact 1" }, null], [{ kind: "customer" }, null], [{ channel: "zalo" }, null], [{ unreadOnly: true }, null],
    [{ sort: "unread" }, null], [{ sort: "title" }, null], [{ reverse: true }, null], [null, first.nextCursor],
  ] as const) await h["Conversations.inboxPage"]?.([query, cursor, 10]);
  expect(calls.every((c) => c.op === "conversations.inboxPage")).toBe(true);
  expect(calls.length).toBeGreaterThan(0);
});

test("a binary without inboxTop (-104) reads the slices and is asked only once", async () => {
  const { worker, calls } = inboxWorker(300);
  const h = convHandlers(worker, recorder().linked);
  const a = (await h["Conversations.inboxPage"]?.([null, null, 50])) as Page;
  const b = (await h["Conversations.inboxPage"]?.([null, null, 50])) as Page;
  expect(a).toEqual(b);
  expect(a.total).toBe(300);
  expect(calls.filter((c) => c.op === "conversations.inboxTop")).toHaveLength(1);
  expect(calls.filter((c) => c.op === "conversations.inboxPage")).toHaveLength(4);
});

test("an inboxTop reply over the cap (-102) falls back to the slices but is asked again next time", async () => {
  const { worker, calls } = inboxWorker(300, Infinity, "too-large");
  const h = convHandlers(worker, recorder().linked);
  await h["Conversations.inboxPage"]?.([null, null, 50]);
  await h["Conversations.inboxPage"]?.([null, null, 50]);
  expect(calls.filter((c) => c.op === "conversations.inboxTop")).toHaveLength(2);
});

test("any other inboxTop error, and a reply of the wrong shape, reach the screen", async () => {
  for (const reply of [() => { throw new WorkerError("APP_ERROR", "database is locked", true); }, () => [1, 2], () => ({ items: [], total: "3" }), () => ({ items: {}, total: 3 })]) {
    const h = convHandlers(fake((op) => (op === "conversations.inboxTop" ? reply() : []) ).worker, recorder().linked);
    let thrown: unknown = null;
    try {
      await h["Conversations.inboxPage"]?.([null, null, 10]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown instanceof Error).toBe(true);
  }
});

test("A5-1: the three timelines get their reactions back from the engine, and a failing engine leaves the page as it was", async () => {
  const page = { items: [{ id: 11, text: "a" }, { id: 12, text: "b" }, { id: 13, text: "c" }], nextBefore: null };
  const groups = [{ reactionIcon: "👍", count: 1, includesMe: true, actors: [] }];
  const engineCalls: { op: string; args: Record<string, unknown> | undefined }[] = [];
  useEngineCaller(async (op, args) => {
    engineCalls.push({ op, args });
    return { "12": groups };
  });
  try {
    const { worker } = fake(() => page);
    const h = convHandlers(worker, recorder().linked, invalidations().invalidated);
    const want = { items: [{ id: 11, text: "a" }, { id: 12, text: "b", reactions: groups }, { id: 13, text: "c" }], nextBefore: null };
    expect(await h["Conversations.timeline"]?.([5, null, 40])).toEqual(want);
    expect(await h["ConversationActions.contactTimeline"]?.([8, undefined, null, 40])).toEqual(want);
    expect(await h["ConversationActions.identityTimeline"]?.([3, null, 40])).toEqual(want);
    expect(engineCalls).toHaveLength(3);
    expect(engineCalls[0]).toEqual({ op: "conversationActions.messageReactions", args: { messageIds: [11, 12, 13] } });

    // An empty page asks nothing; an engine error keeps the worker's page and does not throw.
    engineCalls.length = 0;
    const empty = convHandlers(fake(() => ({ items: [], nextBefore: null })).worker, recorder().linked, invalidations().invalidated);
    expect(await empty["Conversations.timeline"]?.([5])).toEqual({ items: [], nextBefore: null });
    expect(engineCalls).toHaveLength(0);
    useEngineCaller(async () => { throw new WorkerError(-109, "internal engine error", true); });
    expect(await h["Conversations.timeline"]?.([5])).toEqual(page);
  } finally {
    useEngineCaller(null);
  }
});

test("RS #399/#401: a worker page that already carries `reactions` on every message asks the engine nothing (0 messageReactions, 0 media-worker spawn)", async () => {
  const groups = [{ reactionIcon: "❤", count: 2, includesMe: false, actors: [] }];
  const page = { items: [{ id: 21, text: "a", reactions: [] }, { id: 22, text: "b", reactions: groups }], nextBefore: null };
  const engineCalls: { op: string; args: Record<string, unknown> | undefined }[] = [];
  useEngineCaller(async (op, args) => {
    engineCalls.push({ op, args });
    return { "21": [{ reactionIcon: "STALE", count: 9, includesMe: true, actors: [] }] };
  });
  try {
    const h = convHandlers(fake(() => page).worker, recorder().linked, invalidations().invalidated);
    expect(await h["Conversations.timeline"]?.([5, null, 40])).toEqual(page);
    expect(await h["ConversationActions.contactTimeline"]?.([8, undefined, null, 40])).toEqual(page);
    expect(await h["ConversationActions.identityTimeline"]?.([3, null, 40])).toEqual(page);
    expect(engineCalls).toHaveLength(0);

    // Fallback for an older worker: one message without `reactions` is enough to ask the engine again.
    const old = { items: [{ id: 21, text: "a", reactions: [] }, { id: 22, text: "b" }], nextBefore: null };
    const hOld = convHandlers(fake(() => old).worker, recorder().linked, invalidations().invalidated);
    await hOld["Conversations.timeline"]?.([5]);
    expect(engineCalls).toHaveLength(1);
    expect(engineCalls[0]).toEqual({ op: "conversationActions.messageReactions", args: { messageIds: [21, 22] } });
  } finally {
    useEngineCaller(null);
  }
});
