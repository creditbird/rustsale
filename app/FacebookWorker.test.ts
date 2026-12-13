import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { FACEBOOK_KEYS, FACEBOOK_NATIVE_FALLBACK, facebookHandlers } from "./stores/facebookWorker";
import { MAX_PAGES, PAGE } from "./stores/pagedWorker";
import { WorkerError } from "./worker/errors";

type Call = { op: string; args: Record<string, unknown> | undefined };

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

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker ops. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" && args.limit > 0 ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

const rows = (v: unknown) => (Array.isArray(v) ? v.length : -1);

test("the slice answers 12 Facebook commands; the network ones, syncConversations and ingestWebhookEvents stay native", () => {
  const h = facebookHandlers(fake(() => true).worker);
  expect([...FACEBOOK_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(FACEBOOK_KEYS).toHaveLength(12);
  for (const key of FACEBOOK_NATIVE_FALLBACK) expect(FACEBOOK_KEYS).not.toContain(key);
  expect(FACEBOOK_NATIVE_FALLBACK).toContain("Facebook.saveAccount");
  expect(FACEBOOK_NATIVE_FALLBACK).toContain("Facebook.discoverPages");
});

test("the three lists are read in pages of 40 and joined, never as one unbounded call", async () => {
  expect(PAGE).toBe(40);
  for (const [key, op] of [
    ["Facebook.accounts", "facebook.accounts"],
    ["Facebook.scheduledPosts", "facebook.scheduledPosts"],
    ["Facebook.commentAutomations", "facebook.commentAutomations"],
  ] as const) {
    const { worker, calls } = fake(pager(90));
    const got = await facebookHandlers(worker)[key]?.([null]);
    expect(rows(got)).toBe(90);
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      [op, { limit: 40, offset: 0 }],
      [op, { limit: 40, offset: 40 }],
      [op, { limit: 40, offset: 80 }],
    ]);
  }
});

test("the Page filter is sent only when the screen gives a Page id", async () => {
  const { worker, calls } = fake(pager(2));
  const h = facebookHandlers(worker);
  await h["Facebook.scheduledPosts"]?.(["123"]);
  await h["Facebook.scheduledPosts"]?.([null]);
  await h["Facebook.commentAutomations"]?.([""]);
  await h["Facebook.commentAutomations"]?.([]);
  expect(calls.map((c) => c.args)).toEqual([
    { page_id: "123", limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
  ]);
});

test("a page answered with -102 is halved and read again", async () => {
  const serve = pager(100);
  const { worker, calls } = fake((op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  });
  const got = await facebookHandlers(worker)["Facebook.scheduledPosts"]?.(["1"]);
  expect(rows(got)).toBe(100);
  expect(calls.some((c) => c.args?.limit === 40) && calls.some((c) => c.args?.limit === 10)).toBe(true);
});

test("a list that never ends throws at the page cap instead of coming back truncated", async () => {
  const { worker, calls } = fake(() => Array.from({ length: PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await facebookHandlers(worker)["Facebook.accounts"]?.([]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(calls).toHaveLength(MAX_PAGES);
  expect(message).toContain("more than");
});

test("commentLogs never reads more rows than the limit, in pages, and reads the core's default when there is no limit", async () => {
  const bounded = fake(pager(500));
  const got = await facebookHandlers(bounded.worker)["Facebook.commentLogs"]?.(["9", 50]);
  expect(rows(got)).toBe(50);
  expect(bounded.calls.map((c) => c.args)).toEqual([
    { page_id: "9", limit: 40, offset: 0 },
    { page_id: "9", limit: 10, offset: 40 },
  ]);
  const few = fake(pager(7));
  expect(rows(await facebookHandlers(few.worker)["Facebook.commentLogs"]?.([null, 50]))).toBe(7);
  expect(few.calls).toHaveLength(1);
  for (const limit of [null, undefined, 0, -3, Number.NaN]) {
    const open = fake(pager(45));
    expect(rows(await facebookHandlers(open.worker)["Facebook.commentLogs"]?.([null, limit]))).toBe(45);
    expect(open.calls.map((c) => c.args)).toEqual([
      { limit: 40, offset: 0 },
      { limit: 40, offset: 40 },
    ]);
  }
});

test("schedulePost sends the post members that are set, drops null and unknown ones, and answers the id", async () => {
  const { worker, calls } = fake(() => 41);
  const h = facebookHandlers(worker);
  const post = {
    draft_group_id: "g1",
    channel_account_id: 3,
    page_id: "123",
    post_type: "link",
    message: "Xin chào",
    link_url: null,
    media_paths: [],
    scheduled_publish_time: "2026-12-20T03:00:00Z",
    junk: 1,
  };
  expect(await h["Facebook.schedulePost"]?.([post])).toBe(41);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    [
      "facebook.schedulePost",
      { draft_group_id: "g1", channel_account_id: 3, page_id: "123", post_type: "link", message: "Xin chào", media_paths: [], scheduled_publish_time: "2026-12-20T03:00:00Z" },
    ],
  ]);
});

test("post and rule commands send their id as `id` and pass the worker answer through; deleteAccount answers null", async () => {
  const { worker, calls } = fake(() => true);
  const h = facebookHandlers(worker);
  expect(await h["Facebook.publishPostNow"]?.([8])).toBe(true);
  expect(await h["Facebook.cancelScheduledPost"]?.([8])).toBe(true);
  expect(await h["Facebook.deleteCommentAutomation"]?.([5])).toBe(true);
  expect(await h["Facebook.deleteAccount"]?.(["123"])).toBeNull();
  expect(await h["Facebook.pageHealth"]?.(["123"])).toBe(true);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["facebook.publishPostNow", { id: 8 }],
    ["facebook.cancelScheduledPost", { id: 8 }],
    ["facebook.deleteCommentAutomation", { id: 5 }],
    ["facebook.deleteAccount", { page_id: "123" }],
    ["facebook.pageHealth", { page_id: "123" }],
  ]);
});

test("comment automation writers send the rule members; update never moves the rule to another Page", async () => {
  const { worker, calls } = fake(() => 6);
  const h = facebookHandlers(worker);
  const rule = {
    channel_account_id: 3,
    page_id: "123",
    rule_name: "Giá",
    post_ids: ["p1"],
    keywords: ["giá"],
    match_mode: "contains",
    auto_like: true,
    public_reply_template: "Inbox nhé",
    private_reply_template: null,
    is_enabled: true,
    junk: 1,
  };
  expect(await h["Facebook.createCommentAutomation"]?.([rule])).toBe(6);
  await h["Facebook.updateCommentAutomation"]?.([{ id: 6, ...rule, page_id: "999", channel_account_id: 9 }]);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    [
      "facebook.createCommentAutomation",
      {
        channel_account_id: 3,
        page_id: "123",
        rule_name: "Giá",
        post_ids: ["p1"],
        keywords: ["giá"],
        match_mode: "contains",
        auto_like: true,
        public_reply_template: "Inbox nhé",
        is_enabled: true,
      },
    ],
    [
      "facebook.updateCommentAutomation",
      {
        id: 6,
        rule_name: "Giá",
        post_ids: ["p1"],
        keywords: ["giá"],
        match_mode: "contains",
        auto_like: true,
        public_reply_template: "Inbox nhé",
        is_enabled: true,
      },
    ],
  ]);
});

test("worker errors reach the caller with their text and are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "post 9 not found", true);
  });
  let message = "";
  try {
    await facebookHandlers(worker)["Facebook.cancelScheduledPost"]?.([9]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toBe("post 9 not found");
  expect(calls).toHaveLength(1);
});
