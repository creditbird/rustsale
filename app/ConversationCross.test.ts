/**
 * RS-V4 W2-tsx (#173) cross test for the Conversation commands: the same call, once on the legacy core and once on
 * the worker, must give the same answer, the same error and the same `conversation-invalidated` events.
 *
 * This is the check that has to be green before `RUL_PARITY` gets a W2 key (plan §2 W2, "Done when" (b)). It runs on
 * a fake worker (`testkit/fakeWorker.ts`, no Rul code, no database) through the real path of the app:
 * `routed()` proxy -> `RulPort` -> `convHandlers` -> real `WorkerPool` -> `FakeWorker`. Only the data is fake.
 *
 * Oracle: the "legacy" side is a stub that answers what v3 answers for the fixture (answers, errors with a native
 * code, events), and the inbox oracle is a plain filter/sort/slice written here, not `inboxPage.ts`. It does NOT
 * replace the older native screen tests (`Conversation.test.tsx`, `UiConversation*.test.tsx`), which still run
 * against the native core; once the Rul ops pass the v3 fixtures (`rul-core`), the same scenarios can run with the
 * native core as the oracle instead of the stub.
 *
 * Each scenario runs in three modes: `legacy` (the reference), `wired` (what `connectWorker()` sets up in the app
 * today) and `parity` (`RUL_PARITY` switched on for the W2 keys, which is what a cutover will do).
 */
import { expect, test } from "nsh/test";
import { type InboxRow } from "./stores/inboxPage";
import { W2_KEYS } from "./stores/convWorker";
import { onLocalEvent, emitConversationInvalidated, emitConversationLinked } from "./stores/coreEvents";
import { backendFor, registerRulPort, resetRoute, routed, setParityForTests } from "./stores/coreRoute";
import { crmHandlers } from "./stores/crmWorker";
import { convHandlers } from "./stores/convWorker";
import { connectWorker, dbWorker, disconnectWorker, enableWorker, guarded, portOver } from "./stores/workerWire";
import { WorkerPool } from "./worker";
import { DomainError, FakeWorker, fakeSpawn } from "./testkit/fakeWorker";

type Mode = "legacy" | "wired" | "parity";
type Api = {
  Conversations: Record<string, (...a: unknown[]) => Promise<unknown>>;
  ConversationActions: Record<string, (...a: unknown[]) => Promise<unknown>>;
};
type Outcome = { result: unknown; error: { message: string; code: unknown } | null; events: unknown[] };

// ---- fixtures ----

const KINDS: InboxRow["kind"][] = ["customer", "unknown", "group"];
const CHANNELS = ["zalo", "whatsapp", "messenger", "email"];

/** 520 rows with distinct sort keys (time, unread count, title), so the order never depends on a tie-break. */
function inboxRows(): InboxRow[] {
  return Array.from({ length: 520 }, (_, i) => ({
    key: `row:${String(i).padStart(4, "0")}`,
    kind: KINDS[i % 3],
    leadId: i,
    title: `Khách ${String(i * 7 + 13).padStart(5, "0")}`,
    lastMessagePreview: i % 5 === 0 ? `đơn hàng ${i}` : `xin chào ${i}`,
    lastMessageAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    unreadCount: i % 4 === 0 ? 0 : (i % 50) + 1 + Math.floor(i / 50) * 50,
    channels: [{ channel: CHANNELS[i % 4], messageCount: 1, unreadCount: 0 }],
    replyTargets: [],
  }));
}
const ROWS = inboxRows();
const PIN = { id: 1, conversationId: 3, messageId: 8, pinnedBy: "Bạn", pinnedAt: "2026-01-01T00:00:00Z", messageText: "hi", senderName: "A" };
const ACCOUNTS = [{ accountKey: "z-1", channel: "zalo", label: "Shop" }];

/** The v3 inbox, from first principles: filter, sort by the key (descending except title), slice. */
function oracleInbox(query: Record<string, unknown>): InboxRow[] {
  const q = query as { kind?: string; channel?: string; unreadOnly?: boolean; search?: string; sort?: string; reverse?: boolean };
  let rows = ROWS.filter((r) => (q.kind === undefined || r.kind === q.kind) && (q.channel === undefined || r.channels.some((c) => c.channel === q.channel)) && (!q.unreadOnly || r.unreadCount > 0));
  if (q.search !== undefined && q.search.trim() !== "") {
    const needle = q.search.trim().toLowerCase();
    rows = rows.filter((r) => r.title.toLowerCase().includes(needle) || (r.lastMessagePreview ?? "").toLowerCase().includes(needle));
  }
  const sort = q.sort ?? "recent";
  const value = (r: InboxRow): string | number => (sort === "title" ? r.title : sort === "unread" ? r.unreadCount : (r.lastMessageAt as string));
  const sorted = [...rows].sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0));
  const desc = (sort !== "title") !== (q.reverse === true);
  return desc ? sorted.reverse() : sorted;
}

/** Walks the pages of one query through the API and returns every key in the order served, plus the total. */
async function walkInbox(api: Api, query: Record<string, unknown>, size: number): Promise<{ keys: string[]; total: number; pages: number }> {
  const keys: string[] = [];
  let cursor: string | null = null;
  let total = -1;
  let pages = 0;
  for (; pages < 100; ) {
    const page = (await api.Conversations.inboxPage(query, cursor, size)) as { items: { key: string }[]; total: number; nextCursor: string | null };
    pages += 1;
    total = page.total;
    keys.push(...page.items.map((i) => i.key));
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  return { keys, total, pages };
}

// ---- the legacy stub (what v3 answers for the fixture) ----

function legacyError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

const legacyLog: string[] = [];
function legacyConversations() {
  const note = (name: string) => legacyLog.push(`Conversations.${name}`);
  return {
    inboxPage: async (query: unknown, cursor: unknown, limit: unknown) => {
      note("inboxPage");
      const all = oracleInbox((query ?? {}) as Record<string, unknown>);
      const size = typeof limit === "number" && limit > 0 ? Math.min(limit, 200) : 50;
      const start = typeof cursor === "string" ? Number(cursor.replace("legacy:", "")) : 0;
      const items = all.slice(start, start + size);
      const next = start + size < all.length ? `legacy:${start + size}` : null;
      return { items, total: all.length, nextCursor: next };
    },
    directChatAccounts: async () => { note("directChatAccounts"); return ACCOUNTS; },
    markRead: async (key: string) => {
      note("markRead");
      if (key === "lead:1") emitConversationInvalidated(31, "metadata");
      return null;
    },
    timeline: async () => { note("timeline"); return { messages: [], nextCursor: null }; },
  };
}
function legacyActions() {
  const note = (name: string) => legacyLog.push(`ConversationActions.${name}`);
  return {
    linkIdentity: async (r: { identityId: number; leadId: number }) => {
      note("linkIdentity");
      if (r.identityId === 0) throw legacyError("identity 0 not found", "not_found");
      emitConversationLinked(41, r.leadId);
      return null;
    },
    unlinkIdentity: async () => { note("unlinkIdentity"); emitConversationLinked(41, null); return null; },
    unlinkLead: async (r: { leadId: number }) => { note("unlinkLead"); emitConversationLinked(42, r.leadId); return null; },
    relinkLead: async (r: { sourceLeadId: number; targetLeadId: number }) => {
      note("relinkLead");
      emitConversationLinked(43, r.sourceLeadId);
      if (r.targetLeadId !== r.sourceLeadId) emitConversationLinked(43, r.targetLeadId);
      return null;
    },
    pinMessage: async (r: { messageId: number }) => {
      note("pinMessage");
      if (r.messageId === 999) throw legacyError("message 999 not found", "not_found");
      return PIN;
    },
    unpinMessage: async () => { note("unpinMessage"); return null; },
    pinnedMessages: async () => { note("pinnedMessages"); return [PIN]; },
    contactTimeline: async () => { note("contactTimeline"); return []; },
    identityTimeline: async () => { note("identityTimeline"); return []; },
    deleteConversation: async (r: { conversationId?: number }) => {
      note("deleteConversation");
      if (r.conversationId === 999) throw legacyError("conversation 999 not found", "not_found");
      emitConversationInvalidated(31, "link");
      emitConversationInvalidated(32, "link");
      return null;
    },
  };
}

// ---- the fake worker (what the Rul ops answer for the same fixture) ----

function workerOps(): Record<string, (args: Record<string, unknown>) => unknown> {
  return {
    "leads.owners": () => [],
    "conversations.inboxPage": (a) => ROWS.slice(Number(a.offset ?? 0), Number(a.offset ?? 0) + Number(a.limit ?? 250)),
    // #221 B2: the first rows of the default list (newest first, from the oracle, not from `inboxPage.ts`) and its size.
    "conversations.inboxTop": (a) => ({ items: oracleInbox({}).slice(0, Number(a.limit)), total: ROWS.length }),
    "conversations.directChatAccounts": () => ACCOUNTS,
    "conversationActions.linkIdentity": (a) => {
      if (a.identityId === 0) throw new DomainError("identity 0 not found");
      return 41;
    },
    "conversationActions.unlinkIdentity": () => 41,
    "conversationActions.unlinkLead": () => 42,
    "conversationActions.relinkLead": () => 43,
    "conversationActions.pinMessage": (a) => {
      if (a.messageId === 999) throw new DomainError("message 999 not found");
      return PIN;
    },
    "conversationActions.unpinMessage": () => true,
    "conversationActions.pinnedMessages": () => [PIN],
    // B1 (#331): timelines, read marks, deletes.
    "conversations.timeline": () => ({ messages: [], nextCursor: null }),
    "conversationActions.contactTimeline": () => [],
    "conversationActions.identityTimeline": () => [],
    "conversations.markRead": (a) => (a.leadId === 1 ? { changed: 1, conversationIds: [31] } : { changed: 0, conversationIds: [] }),
    "conversationActions.deleteConversation": (a) => {
      if (a.conversationId === 999) throw new DomainError("conversation 999 not found");
      return { conversationIds: [31, 32] };
    },
  };
}

async function runIn(mode: Mode, scenario: (api: Api) => Promise<unknown>): Promise<Outcome & { workerOps: string[] }> {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  legacyLog.length = 0;
  const fakes: FakeWorker[] = [];
  const pool = new WorkerPool({ readers: 0, timeoutMs: 5000, platform: "linux", spawn: fakeSpawn(() => { const w = new FakeWorker(workerOps()); fakes.push(w); return w; }) });
  let baseline = 0;
  const events: unknown[] = [];
  const stopListening = onLocalEvent((name, payload) => { if (name === "conversation-invalidated") events.push(payload); });
  try {
    if (mode !== "legacy") {
      await pool.ready();
      const db = await pool.openDb("rustsale.db");
      if (mode === "wired") {
        enableWorker(true);
        const wired = await connectWorker({ start: async () => ({ pool, db }) as never });
        expect(wired.keys.filter((k) => W2_KEYS.includes(k)).sort()).toEqual([...W2_KEYS].sort());
        for (const key of W2_KEYS) expect(backendFor(key)).toBe("rul");
      } else {
        // `RUL_PARITY` on for the W2 keys: what a cutover does. The handlers are the same ones the app wires.
        const worker = dbWorker(pool, db.h);
        registerRulPort(portOver(guarded({ ...crmHandlers(worker), ...convHandlers(worker) }, [...W2_KEYS])));
        setParityForTests(new Set(W2_KEYS));
        for (const key of W2_KEYS) expect(backendFor(key)).toBe("rul");
      }
    }
    baseline = fakes.reduce((n, f) => n + f.seen.length, 0);
    const api: Api = {
      Conversations: routed("Conversations", () => legacyConversations() as never) as never,
      ConversationActions: routed("ConversationActions", () => legacyActions() as never) as never,
    };
    let result: unknown = null;
    let error: Outcome["error"] = null;
    try {
      result = await scenario(api);
    } catch (e) {
      const err = e as { message?: unknown; code?: unknown };
      error = { message: String(err.message), code: err.code };
    }
    // The events come from the host after the worker answered; give a queued microtask a turn.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return { result, error, events, workerOps: fakes.flatMap((f) => f.seen.map((s) => s.op)).slice(baseline) };
  } finally {
    stopListening();
    await pool.close().catch(() => undefined);
    await disconnectWorker({ stop: async () => undefined });
    resetRoute();
  }
}

/** Runs the scenario in all three modes; the worker modes must equal the reference and must not touch the legacy stub. */
async function cross(scenario: (api: Api) => Promise<unknown>, expectedOps: string[]): Promise<Outcome> {
  const reference = await runIn("legacy", scenario);
  expect(reference.workerOps).toEqual([]);
  for (const mode of ["wired", "parity"] as const) {
    const got = await runIn(mode, scenario);
    expect({ mode, result: got.result, error: got.error, events: got.events }).toEqual({ mode, result: reference.result, error: reference.error, events: reference.events });
    expect(legacyLog).toEqual([]);
    expect({ mode, ops: got.workerOps.filter((op) => !op.startsWith("db.") && op !== "ping") }).toEqual({ mode, ops: expectedOps });
  }
  return reference;
}

// ---- scenarios ----

test("the inbox is the same for every filter and sort, page by page, on the worker and on the legacy core", async () => {
  const queries: [string, Record<string, unknown>][] = [
    ["default (recent)", {}],
    ["unread, unread only", { sort: "unread", unreadOnly: true }],
    ["title, a to z", { sort: "title" }],
    ["title, reversed", { sort: "title", reverse: true }],
    ["customers only", { kind: "customer" }],
    ["groups on whatsapp", { kind: "group", channel: "whatsapp" }],
    ["search in title and preview", { search: " ĐƠN HÀNG " }],
    ["empty search is no filter", { search: "   " }],
  ];
  const DEFAULT_LABELS = ["default (recent)", "empty search is no filter"]; // both are the default query to `isDefaultInboxQuery`
  for (const [label, query] of queries) {
    const expected = oracleInbox(query).map((r) => r.key);
    for (const mode of ["legacy", "wired", "parity"] as const) {
      const got = await runIn(mode, async (api) => walkInbox(api, query, 75));
      expect({ label, mode, error: got.error }).toEqual({ label, mode, error: null });
      const walk = got.result as { keys: string[]; total: number };
      expect({ label, mode, total: walk.total }).toEqual({ label, mode, total: expected.length });
      expect({ label, mode, keys: walk.keys }).toEqual({ label, mode, keys: expected });
      expect(new Set(walk.keys).size).toBe(walk.keys.length);
      // #221 B2: only the default query (a blank search is none) asks `inboxTop`, once; every later page and every other query reads slices.
      if (mode !== "legacy") {
        const tops = got.workerOps.filter((op) => op === "conversations.inboxTop").length;
        expect({ label, mode, tops }).toEqual({ label, mode, tops: DEFAULT_LABELS.includes(label) ? 1 : 0 });
      }
    }
  }
});

test("a page of 200 and a page of 50 (the default) are the same slice of the same list on both backends", async () => {
  for (const limit of [undefined, 0, 50, 200, 5000]) {
    const scenario = async (api: Api) => {
      const page = (await api.Conversations.inboxPage({ sort: "title" }, null, limit)) as { items: { key: string }[]; total: number; nextCursor: string | null };
      return { keys: page.items.map((i) => i.key), total: page.total, more: page.nextCursor !== null };
    };
    const legacy = (await runIn("legacy", scenario)).result;
    expect({ limit, wired: (await runIn("wired", scenario)).result }).toEqual({ limit, wired: legacy });
    expect({ limit, parity: (await runIn("parity", scenario)).result }).toEqual({ limit, parity: legacy });
  }
});

test("a bad query is refused with the same code before the worker is asked, a bad cursor after it", async () => {
  const bad = async (api: Api) => api.Conversations.inboxPage({ sort: "oldest" }, null, 10);
  const wired = await runIn("wired", bad);
  expect(wired.error?.code).toBe("invalid_request");
  expect(wired.workerOps.filter((op) => op === "conversations.inboxPage")).toEqual([]);
  const cursor = await runIn("wired", async (api) => api.Conversations.inboxPage({}, "not json", 10));
  expect(cursor.error?.code).toBe("invalid_cursor");
  expect(cursor.workerOps.filter((op) => op === "conversations.inboxPage").length).toBeGreaterThan(0);
});

test("linking, unlinking and relinking answer null and publish the same conversation-invalidated events", async () => {
  const ref = await cross(
    async (api) => {
      const a = api.ConversationActions;
      return [
        await a.linkIdentity({ identityId: 5, leadId: 9 }),
        await a.unlinkIdentity({ identityId: 5 }),
        await a.unlinkLead({ leadId: 9 }),
        await a.relinkLead({ sourceLeadId: 1, targetLeadId: 2 }),
        await a.relinkLead({ sourceLeadId: 3, targetLeadId: 3 }),
      ];
    },
    ["conversationActions.linkIdentity", "conversationActions.unlinkIdentity", "conversationActions.unlinkLead", "conversationActions.relinkLead", "conversationActions.relinkLead"],
  );
  expect(ref.result).toEqual([null, null, null, null, null]);
  expect(ref.events).toHaveLength(6);
});

test("a link to an identity that does not exist fails with the same message and the native code, and publishes nothing", async () => {
  const ref = await cross(async (api) => api.ConversationActions.linkIdentity({ identityId: 0, leadId: 9 }), ["conversationActions.linkIdentity"]);
  expect(ref.error).toEqual({ message: "identity 0 not found", code: "not_found" });
  expect(ref.events).toEqual([]);
});

test("pins: pin answers the row, unpin answers null, the list and the direct-chat accounts are the same", async () => {
  const ref = await cross(
    async (api) => {
      const a = api.ConversationActions;
      return {
        pinned: await a.pinMessage({ conversationId: 3, messageId: 8, pinnedBy: "Bạn" }),
        unpinned: await a.unpinMessage({ conversationId: 3, messageId: 8 }),
        list: await a.pinnedMessages(3),
        accounts: await api.Conversations.directChatAccounts(),
      };
    },
    ["conversationActions.pinMessage", "conversationActions.unpinMessage", "conversationActions.pinnedMessages", "conversations.directChatAccounts"],
  );
  expect(ref.result).toEqual({ pinned: PIN, unpinned: null, list: [PIN], accounts: ACCOUNTS });
});

test("pinning a message that does not exist fails with the same message and code", async () => {
  const ref = await cross(async (api) => api.ConversationActions.pinMessage({ conversationId: 3, messageId: 999, pinnedBy: "Bạn" }), ["conversationActions.pinMessage"]);
  expect(ref.error).toEqual({ message: "message 999 not found", code: "not_found" });
});

test("the B1 commands (timelines, markRead, deleteConversation) answer the same on the worker as on the legacy core, events included", async () => {
  for (const key of [
    "Conversations.markRead", "Conversations.timeline",
    "ConversationActions.contactTimeline", "ConversationActions.identityTimeline", "ConversationActions.deleteConversation",
  ]) expect(W2_KEYS).toContain(key);

  const read = await cross(async (api) => {
    await api.Conversations.markRead("lead:1");
    await api.Conversations.markRead("lead:2");
    await api.Conversations.markRead("group:1");
  }, ["conversations.markRead", "conversations.markRead"]);
  expect(read.error).toBeNull();
  expect(read.events).toEqual([{ conversationId: 31, leadId: null, channel: null, reason: "metadata", messageId: null }]);

  const timelines = await cross(async (api) => [
    await api.Conversations.timeline(3, null, 50),
    await api.ConversationActions.contactTimeline(1),
    await api.ConversationActions.identityTimeline(1),
  ], ["conversations.timeline", "conversationActions.contactTimeline", "conversationActions.identityTimeline"]);
  expect(timelines.error).toBeNull();
  expect(timelines.result).toEqual([{ messages: [], nextCursor: null }, [], []]);

  const removed = await cross(async (api) => api.ConversationActions.deleteConversation({ conversationId: 3 }), ["conversationActions.deleteConversation"]);
  expect(removed.error).toBeNull();
  expect(removed.events).toEqual([
    { conversationId: 31, leadId: null, channel: null, reason: "link", messageId: null },
    { conversationId: 32, leadId: null, channel: null, reason: "link", messageId: null },
  ]);

  const missing = await cross(async (api) => api.ConversationActions.deleteConversation({ conversationId: 999 }), ["conversationActions.deleteConversation"]);
  expect(missing.error).toEqual({ message: "conversation 999 not found", code: "not_found" });
  expect(missing.events).toEqual([]);
});
