// RS #432 (Track 2): (1) the Zalo worker's numeric `zw diag <code> <value>` stderr lines reach `ZaloWorkerClient.diagnostic(s)` and the
// `zaloWorkerDiagnostic(s)` store without any secret; (2) `zalo.sync_group_history` carries `isOld: true` only for `getoldv2` pages,
// a Zalo group with 0 messages (upgraded from 0.1.0-21) syncs itself again instead of staying locked, `{ added: 0, hasMore: false }`
// ends quietly; (3) group titles and sender names stay right on `conversation-message-delta` and Messenger/WhatsApp/Email never
// call `zalo.sync_group_history`. Headless, against the test core with overrides.
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type OpenTestAppOptions } from "./test/testCore";
import { engineHandlers } from "./stores/engineBridge";
import { useZaloWorkerFactory, startZaloWorker, stopZaloWorker, zaloWorkerDiagnostic, zaloWorkerDiagnostics } from "./stores/zaloWorker";
import { ZaloWorkerClient, type ZaloWorkerClientOptions } from "./zalo";
import type { Timers } from "./engine";
import type { ChildExit, ChildLike } from "./worker/client";
import type { InboxItem } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

const dir = `/tmp/rustsale-v4-mol432-${Date.now()}`;
let prepared: Promise<unknown> | undefined;
async function ready(): Promise<void> {
  prepared ??= (async () => {
    await Demo.prepare(dir);
    await startTestCore(dir);
  })();
  await prepared;
  await startTestCore(dir);
}

const has = (app: { texts(): string[] }, s: string) => app.texts().some((t) => t.includes(s));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 1. Bridge: isOld is only ever sent as `true`
// ---------------------------------------------------------------------------

test("RS #432 bridge: Zalo.syncGroupHistory sends `isOld: true` only when true, never false/undefined", async () => {
  const calls: { op: string; args?: Record<string, unknown> }[] = [];
  const h = engineHandlers(async (op, args) => {
    calls.push({ op, args });
    return { added: 0, nextCursor: null, hasMore: false };
  });
  const run = h["Zalo.syncGroupHistory"];
  await run?.([801, undefined, undefined]);
  await run?.([801, "cur-1", 50]);
  await run?.([801, "cur-1", 50, false]);
  await run?.([801, "cur-1", 50, undefined]);
  await run?.([801, "cur-2", 50, true]);
  const args = calls.filter((c) => c.op === "zalo.sync_group_history").map((c) => c.args);
  expect(args).toEqual([
    { conversationId: 801 },
    { conversationId: 801, cursor: "cur-1", count: 50 },
    { conversationId: 801, cursor: "cur-1", count: 50 },
    { conversationId: 801, cursor: "cur-1", count: 50 },
    { conversationId: 801, cursor: "cur-2", count: 50, isOld: true },
  ]);
  for (const a of args.slice(0, 4)) expect(a !== undefined && "isOld" in a).toBe(false);
});

// ---------------------------------------------------------------------------
// 2. ZaloWorkerClient + store receive `zw diag`
// ---------------------------------------------------------------------------

class Clock implements Timers {
  t = 0;
  private n = 0;
  private q = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown {
    const id = ++this.n;
    this.q.set(id, { at: this.t + ms, fn });
    return id;
  }
  clear(h: unknown): void {
    this.q.delete(h as number);
  }
  now(): number {
    return this.t;
  }
}

class FakeChild implements ChildLike {
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(readonly pid: number) {}
  write(data: string): void {
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) this.out(`{"id":"${m[1] ?? ""}","ok":"pong"}`);
  }
  end(): void {
    this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.exit({ code: null, signal: "SIGTERM" });
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const l = this.h.get(event) ?? [];
    l.push(handler);
    this.h.set(event, l);
    return this;
  }
  out(line: string): void {
    for (const f of this.h.get("stdout") ?? []) f(line as never);
  }
  err(line: string): void {
    for (const f of this.h.get("stderr") ?? []) f(line as never);
  }
  exit(info: ChildExit): void {
    for (const f of this.h.get("exit") ?? []) f(info as never);
  }
}

test("RS #432 ZaloWorkerClient and the zaloWorkerDiagnostic store receive `zw diag` lines and never a secret", async () => {
  const clock = new Clock();
  const kids: FakeChild[] = [];
  useZaloWorkerFactory((opts: ZaloWorkerClientOptions) =>
    new ZaloWorkerClient({
      ...opts,
      timers: clock,
      onCoreEvent: () => undefined,
      spawn: () => {
        const c = new FakeChild(900 + kids.length);
        kids.push(c);
        return c;
      },
    }),
  );
  try {
    startZaloWorker({ dataDir: "/data/rs", command: "/opt/x/rsale-zalo-worker" });
    const c = kids[0]!;
    c.err("zw diag 4 0");
    c.err("zw diag 2 5");
    c.err("zw diag 6 521");
    c.err("GET https://wpa.chat.zalo.me/?zpw_sek=COOKIESECRET&imei=IMEISECRET failed: ECONNRESET");
    c.err("zw diag 6 521 token=TOKENSECRET");
    c.err("tin nhắn: Mật khẩu của tôi là hunter2");
    c.err("zw diag 7 0");

    expect(zaloWorkerDiagnostic()).toBe("stderr: zw diag 7 0");
    const ring = zaloWorkerDiagnostics();
    expect(ring).toEqual([
      "stderr: zw diag 4 0",
      "stderr: zw diag 2 5",
      "stderr: zw diag 6 521",
      "stderr: ECONNRESET",
      "stderr: zw diag 7 0",
    ]);
    const all = ring.join("\n");
    for (const bad of ["COOKIESECRET", "IMEISECRET", "TOKENSECRET", "hunter2", "Mật khẩu", "zpw_sek", "wpa.chat", "token"]) {
      expect(all).not.toContain(bad);
    }

    // The ring is bounded to 20 and the client copy cannot be used to mutate it.
    for (let i = 0; i < 60; i++) c.err(`zw diag 1 ${i}`);
    expect(zaloWorkerDiagnostics().length).toBeLessThanOrEqual(20);
  } finally {
    await stopZaloWorker();
    useZaloWorkerFactory(null);
  }
  expect(zaloWorkerDiagnostics()).toEqual([]);
  expect(zaloWorkerDiagnostic()).toBe(null);
});

// ---------------------------------------------------------------------------
// 3. ConversationScreen
// ---------------------------------------------------------------------------

const inboxOf = (key: string, id: number, channel: string, kind: "group" | "customer", title: string): InboxItem => ({
  key,
  kind,
  conversationId: id,
  ...(kind === "customer" ? { leadId: id } : {}),
  title,
  lastMessagePreview: "xin chào",
  lastMessageAt: "2026-12-18T10:00:00Z",
  unreadCount: 0,
  channels: [{ channel, messageCount: 1, unreadCount: 0 }],
  replyTargets: [{ conversationId: id, channelAccountId: 20, channel, conversationKind: kind === "group" ? "group" : "direct" }],
} as InboxItem);

const msgOf = (id: number, conversationId: number, channel: string, text: string, sender?: string): TimelineMessage => ({
  id, conversationId, channel, direction: "inbound", contentType: "text", textContent: text,
  occurredAt: "2026-12-18T09:50:00Z", status: "received", reactions: [],
  ...(sender !== undefined ? { senderDisplayName: sender } : {}),
} as TimelineMessage);

async function openConversation(overrides: NonNullable<OpenTestAppOptions["overrides"]>) {
  await ready();
  const app = await openTestApp({ entry: "./harness/GroupDeltaEventApp.tsx", overrides });
  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}

test("RS #432 Conversation: server paging forwards `isOld: true` only for getoldv2 pages and the first page carries no isOld", async () => {
  const group = inboxOf("group:901", 901, "zalo", "group", "Nhóm cũ Zalo");
  const messages: TimelineMessage[] = [msgOf(4001, 901, "zalo", "Tin hiện có")];
  const syncCalls: unknown[][] = [];
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [group], total: 1, nextCursor: null }),
    "Conversations.timeline": () => ({ items: [...messages], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": (...a: unknown[]) => {
      syncCalls.push(a);
      if (syncCalls.length === 1) {
        messages.push(msgOf(4002, 901, "zalo", "Trang đầu", "An"));
        return { added: 1, ingested: 1, nextCursor: "old-1", hasMore: true, isOld: true };
      }
      if (syncCalls.length === 2) {
        messages.push(msgOf(4003, 901, "zalo", "Trang getoldv2", "Bình"));
        return { added: 1, ingested: 1, nextCursor: "old-2", hasMore: true, isOld: false };
      }
      return { added: 0, nextCursor: null, hasMore: false };
    },
  });
  await app.press("id:inbox-group:901");
  await app.waitFor("id:msg-bubble-4002", { timeout: 8000 });
  expect(syncCalls.length).toBe(1);
  expect(syncCalls[0]).toEqual([901]);

  await app.waitFor("id:conv-zalo-load-older-btn", { timeout: 8000 });
  await app.press("id:conv-zalo-load-older-btn");
  await app.waitFor("id:msg-bubble-4003", { timeout: 8000 });
  expect(syncCalls[1]).toEqual([901, "old-1", 50, true]);

  // The server said the next page is no longer `isOld`, so it must not be asked with the flag.
  await app.waitFor("id:conv-zalo-load-older-btn", { timeout: 8000 });
  await app.press("id:conv-zalo-load-older-btn");
  await app.waitUntil(() => syncCalls.length === 3, { timeout: 8000 });
  expect(syncCalls[2]).toEqual([901, "old-2", 50]);
  // `{ added: 0, hasMore: false }` ends the paging with no error toast and no button.
  await app.waitUntil(() => !app.shows("id:conv-zalo-load-older-btn"), { timeout: 4000 });
  expect(has(app, "Không thể")).toBe(false);
});

test("RS #432 Conversation: a Zalo group with 0 messages syncs itself on open, refreshes the timeline and the list, and an empty answer does not lock it", async () => {
  const group = inboxOf("group:911", 911, "zalo", "group", "Nhóm nâng cấp 0 tin");
  const other = inboxOf("group:912", 912, "zalo", "group", "Nhóm khác");
  const messages: TimelineMessage[] = [];
  const syncCalls: unknown[][] = [];
  let inboxCalls = 0;
  const app = await openConversation({
    "Conversations.inboxPage": () => {
      inboxCalls += 1;
      return { items: [group, other], total: 2, nextCursor: null };
    },
    "Conversations.timeline": (conversationId: unknown) => ({
      items: Number(conversationId) === 911 ? [...messages] : [msgOf(4100, 912, "zalo", "Tin nhóm khác")],
      nextCursor: null,
    }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": (...a: unknown[]) => {
      if (a[0] !== 911) return { added: 0, nextCursor: null, hasMore: false };
      syncCalls.push(a);
      // 1st open: the worker is still reconnecting and answers a clean "nothing" (e.g. -69 mapped to 0).
      if (syncCalls.length === 1) return { added: 0, nextCursor: null, hasMore: false };
      messages.push(msgOf(4101, 911, "zalo", "Tin đầu tiên của nhóm", "Chị Việt"));
      return { added: 1, ingested: 1, nextCursor: null, hasMore: false };
    },
  });
  await app.press("id:inbox-group:911");
  await app.waitUntil(() => syncCalls.length === 1, { timeout: 8000 });
  await pause(300);
  expect(app.shows("id:msg-bubble-4101")).toBe(false);
  expect(has(app, "Không thể")).toBe(false);

  // Leave and come back: the group is still empty, so it tries again (and now gets its history).
  await app.press("id:inbox-group:912");
  await app.waitFor("id:msg-bubble-4100", { timeout: 8000 });
  const inboxBefore = inboxCalls;
  await app.press("id:inbox-group:911");
  await app.waitFor("id:msg-bubble-4101", { timeout: 8000 });
  expect(syncCalls.length).toBe(2);
  expect(has(app, "Chị Việt")).toBe(true);
  expect(has(app, "Nhóm nâng cấp 0 tin")).toBe(true);
  // The list is refreshed once rows were added.
  await app.waitUntil(() => inboxCalls > inboxBefore, { timeout: 4000 });

  // Now it has messages: re-opening never syncs again (no API spam).
  await app.press("id:inbox-group:912");
  await app.waitFor("id:msg-bubble-4100", { timeout: 8000 });
  await app.press("id:inbox-group:911");
  await app.waitFor("id:msg-bubble-4101", { timeout: 8000 });
  await pause(300);
  expect(syncCalls.length).toBe(2);
});

test("RS #432 Conversation: group delta keeps the group title and shows the sender name; transient sync errors stay silent and capped", async () => {
  const group = inboxOf("group:921", 921, "zalo", "group", "Nhóm Bán Hàng VIP");
  let errors = 0;
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [group], total: 1, nextCursor: null }),
    "Conversations.timeline": () => ({ items: [msgOf(4201, 921, "zalo", "Tin cũ", "Lan")], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": () => {
      errors += 1;
      throw Object.assign(new Error("zalo offline"), { code: "unavailable" });
    },
  });
  await app.press("id:inbox-group:921");
  await app.waitFor("id:msg-bubble-4201", { timeout: 8000 });
  expect(errors).toBe(1);

  await app.press("id:emit-zalo-group-delta");
  await app.waitFor("id:msg-bubble-4202", { timeout: 8000 });
  await app.waitFor("id:msg-sender-4202", { timeout: 8000 });
  expect(has(app, "Bình Nguyễn")).toBe(true);
  // The sender never replaces the group's title (list row + header), even after the list reloads.
  await pause(400);
  expect(has(app, "Nhóm Bán Hàng VIP")).toBe(true);
  // Title shows twice (list row + header); the sender name appears once, in the bubble only.
  expect(app.texts().filter((t) => t === "Nhóm Bán Hàng VIP").length).toBe(2);
  expect(app.texts().filter((t) => t === "Bình Nguyễn").length).toBe(1);
  expect(has(app, "Không thể")).toBe(false);
});

test("RS #432 Conversation: Messenger / WhatsApp / Email conversations never call zalo.sync_group_history, even on deltas", async () => {
  const wa = inboxOf("group:931", 931, "whatsapp", "group", "Nhóm WhatsApp");
  const fb = inboxOf("group:932", 932, "messenger", "group", "Nhóm Messenger");
  const em = inboxOf("lead:933", 933, "email", "customer", "Khách Email");
  let syncCalls = 0;
  const byConv: Record<number, TimelineMessage[]> = {
    931: [msgOf(4301, 931, "whatsapp", "Tin WA", "Hà")],
    932: [msgOf(4302, 932, "messenger", "Tin FB", "Hùng")],
    933: [msgOf(4303, 933, "email", "Tin Email", "Khách")],
  };
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [wa, fb, em], total: 3, nextCursor: null }),
    "Conversations.timeline": (conversationId: unknown) => ({ items: [...(byConv[Number(conversationId)] ?? [])], nextCursor: null }),
    "ConversationActions.contactTimeline": () => ({ items: [...(byConv[933] ?? [])], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": () => {
      syncCalls += 1;
      return { added: 0, nextCursor: null, hasMore: false };
    },
  });
  await app.press("id:inbox-group:931");
  await app.waitFor("id:msg-bubble-4301", { timeout: 8000 });
  await app.press("id:emit-wa-group-delta");
  await app.waitFor("id:msg-bubble-4311", { timeout: 8000 });

  await app.press("id:inbox-group:932");
  await app.waitFor("id:msg-bubble-4302", { timeout: 8000 });
  await app.press("id:emit-fb-group-delta");
  await app.waitFor("id:msg-bubble-4312", { timeout: 8000 });
  expect(await menuShows(app, "id:conv-sync-group-btn")).toBe(false);
  expect(app.shows("id:conv-zalo-load-older-btn")).toBe(false);

  await app.press("id:inbox-lead:933");
  await app.waitFor("id:msg-bubble-4303", { timeout: 8000 });
  await pause(400);
  expect(syncCalls).toBe(0);
  expect(await menuShows(app, "id:conv-sync-group-btn")).toBe(false);
  expect(app.shows("id:conv-zalo-load-older-btn")).toBe(false);
});
