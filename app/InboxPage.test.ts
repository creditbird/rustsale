// RS-V4 #173 PR 3: `inboxPage.ts` against the v3 `page_inbox` tests (crates/rustsale-core/src/paging/inbox/tests.rs).
import { expect, test } from "nsh/test";
import { type InboxPage, type InboxPageQuery, type InboxRow, compareText, inboxCounts, inboxPageSize, pageInbox, parseInboxQuery, rustTrim } from "./stores/inboxPage";

function item(key: string, title: string, at: string | null, unread: number, channel: string): InboxRow {
  return {
    key,
    kind: key.startsWith("lead:") ? "customer" : "unknown",
    title,
    lastMessagePreview: `hello from ${title}`,
    lastMessageAt: at,
    unreadCount: unread,
    channels: [{ channel, messageCount: 1, unreadCount: unread }],
  };
}

/** 25 rows, many sharing the same timestamp and unread count (the v3 fixture). */
function fixture(): InboxRow[] {
  return Array.from({ length: 25 }, (_, i) =>
    item(`lead:${i}`, `Contact ${i % 6}`, i % 7 === 0 ? null : ["2026-01-03", "2026-01-02", "2026-01-01"][i % 3] ?? null, i % 3, i % 2 === 0 ? "zalo" : "whatsapp"),
  );
}

const q = (over: Partial<InboxPageQuery> = {}): InboxPageQuery => ({ ...parseInboxQuery(null), ...over });

function walk(items: InboxRow[], query: InboxPageQuery, limit: number): string[] {
  const keys: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 100; i += 1) {
    const page: InboxPage = pageInbox(items, query, cursor, limit);
    keys.push(...page.items.map((it: InboxRow) => it.key));
    if (page.nextCursor === null) return keys;
    cursor = page.nextCursor;
  }
  throw new Error("walk did not end");
}

test("every sort and direction walks each row once in the unpaged order", () => {
  const items = fixture();
  for (const sort of ["recent", "unread", "title"] as const) {
    for (const reverse of [false, true]) {
      const query = q({ sort, reverse });
      const expected = pageInbox(items, query, null, 200).items.map((it) => it.key);
      expect(expected).toHaveLength(25);
      expect(walk(items, query, 4)).toEqual(expected);
    }
  }
});

test("recent is newest first with undated rows last, ties by key in Rust order", () => {
  const page = pageInbox(fixture(), q(), null, 200);
  const times = page.items.map((it) => it.lastMessageAt ?? "");
  for (let i = 1; i < times.length; i += 1) expect(compareText(times[i - 1] ?? "", times[i] ?? "") >= 0).toBe(true);
  expect(times[times.length - 1]).toBe("");
  // Same date, descending: keys descend by code point ("lead:8" > "lead:5" > "lead:23" > "lead:20" > "lead:2").
  const jan1 = page.items.filter((it) => it.lastMessageAt === "2026-01-01").map((it) => it.key);
  expect(jan1).toEqual(["lead:8", "lead:5", "lead:23", "lead:20", "lead:2", "lead:17", "lead:11"]);
});

test("reverse flips the order exactly", () => {
  const items = fixture();
  const forward = walk(items, q(), 6);
  expect(walk(items, q({ reverse: true }), 6)).toEqual([...forward].reverse());
});

test("filters apply before paging and total counts them", () => {
  const items = fixture();
  const unread = q({ unreadOnly: true });
  const page = pageInbox(items, unread, null, 5);
  expect(page.total > 5 && page.total < 25).toBe(true);
  expect(walk(items, unread, 5)).toHaveLength(page.total);
  expect(pageInbox(items, q({ channels: ["zalo"] }), null, 200).total).toBe(13);
  const found = pageInbox(items, q({ search: "CONTACT 3" }), null, 200);
  expect(found.items.every((it) => it.title === "Contact 3")).toBe(true);
  expect(found.total).toBe(4);
  expect(pageInbox(items, q({ search: "hello from contact 5" }), null, 200).total > 0).toBe(true);
  // Rust trims U+0085 and U+3000 but not U+FEFF: blank after trim matches everything.
  expect(pageInbox(items, q({ search: "　\u0085 " }), null, 200).total).toBe(25);
  expect(pageInbox(items, q({ search: "﻿" }), null, 200).total).toBe(0);
});

test("kind filter separates customers from unknown", () => {
  const items = [...fixture(), item("identity:1", "Stranger", null, 0, "zalo")];
  const page = pageInbox(items, q({ kind: "unknown" }), null, 50);
  expect(page.total).toBe(1);
  expect(page.items[0]?.key).toBe("identity:1");
});

test("a row that changes while scrolling never repeats", () => {
  const items = fixture();
  const first = pageInbox(items, q(), null, 5);
  const moved = first.items[4]?.key;
  const changed = items.map((it) => (it.key === moved ? { ...it, lastMessageAt: "2026-02-01" } : it));
  const second = pageInbox(changed, q(), first.nextCursor, 5);
  expect(second.items.every((it) => it.key !== moved)).toBe(true);
  expect(second.items.every((it) => first.items.every((seen) => seen.key !== it.key))).toBe(true);
});

test("a cursor for another sort, garbage, or a non-text row key is rejected as invalid_cursor", () => {
  const items = fixture();
  const cursor = pageInbox(items, q(), null, 3).nextCursor;
  expect(cursor).toBe('{"tag":"inbox:recent:desc","key":{"Text":"2026-01-03"},"id":{"Text":"lead:3"}}');
  const errorOf = (query: InboxPageQuery, c: string): { code?: unknown; message?: unknown } => {
    try {
      pageInbox(items, query, c, 3);
    } catch (e) {
      return e as { code?: unknown; message?: unknown };
    }
    return {};
  };
  const foreign = errorOf(q({ sort: "title" }), cursor ?? "");
  expect(foreign.code).toBe("invalid_cursor");
  expect(foreign.message).toBe("made for `inbox:recent:desc`, used with `inbox:title:asc`");
  expect(errorOf(q({ reverse: true }), cursor ?? "").code).toBe("invalid_cursor");
  expect(errorOf(q(), "not json").code).toBe("invalid_cursor");
  expect(errorOf(q(), "").code).toBe("invalid_cursor");
  const intId = '{"tag":"inbox:recent:desc","key":{"Text":"x"},"id":{"Int":3}}';
  const notText = errorOf(q(), intId);
  expect(notText.code).toBe("invalid_cursor");
  expect(notText.message).toBe("row key is not text");
  // The unread sort keys by Int, as v3 writes it.
  const unreadCursor = pageInbox(items, q({ sort: "unread" }), null, 2).nextCursor;
  expect(unreadCursor).toBe('{"tag":"inbox:unread:desc","key":{"Int":2},"id":{"Text":"lead:5"}}');
});

test("page size and query parsing follow v3 and the native binding", () => {
  expect(inboxPageSize(0)).toBe(50);
  expect(inboxPageSize(undefined)).toBe(50);
  expect(inboxPageSize(-3)).toBe(50);
  expect(inboxPageSize(Number.NaN)).toBe(50);
  expect(inboxPageSize(0.5)).toBe(50);
  expect(inboxPageSize(2.9)).toBe(2);
  expect(inboxPageSize(10_000)).toBe(200);
  expect(parseInboxQuery(undefined)).toEqual({ unreadOnly: false, pinnedOnly: false, waitingOnly: false, sort: "recent", reverse: false });
  const parsed = parseInboxQuery({ sort: "title", kind: null, junk: 1 });
  expect(parsed.sort).toBe("title");
  expect(parsed.kind).toBeUndefined();
  for (const bad of [{ kind: "lead" }, { channel: "sms" }, { sort: "old" }, { reverse: 1 }, { search: 5 }, "x", [1]]) {
    let code: unknown = null;
    try {
      parseInboxQuery(bad);
    } catch (e) {
      code = (e as { code?: unknown }).code;
    }
    expect(code).toBe("invalid_request");
  }
});

test("text order is by code point like Rust, not by UTF-16 unit", () => {
  // U+FF21 (one unit) sorts before U+1F600 (a surrogate pair) by code point; UTF-16 units say the reverse.
  expect(compareText("Ａ", "\u{1F600}")).toBe(-1);
  expect(compareText("a", "ab")).toBe(-1);
  expect(compareText("b", "ab")).toBe(1);
  expect(compareText("Đ", "Đ")).toBe(0);
  expect(rustTrim("  x  ")).toBe("x");
  expect(rustTrim("﻿x")).toBe("﻿x");
});

test("RS #492 inboxCounts: byChannel[X] is the size of the filter 'unread + channel X' (N-b), readKey counts a row as read (N-a)", () => {
  const multi: InboxRow = { ...item("lead:1", "Multi", "2026-01-03", 2, "zalo"), channels: [{ channel: "zalo", messageCount: 3, unreadCount: 0 }, { channel: "email", messageCount: 2, unreadCount: 2 }] };
  const rows = [multi, item("lead:2", "Z", "2026-01-02", 1, "zalo"), item("lead:3", "R", "2026-01-01", 0, "email")];
  const c = inboxCounts(rows);
  // The Zalo badge of `multi` holds no unread message, but the row has unread and a Zalo badge: the filter lists it.
  expect(c.byChannel).toEqual({ zalo: 2, email: 1 });
  expect(c.byChannel.zalo).toBe(pageInbox(rows, q({ unreadOnly: true, channels: ["zalo"] }), null, 50).total);
  expect(c.byChannel.email).toBe(pageInbox(rows, q({ unreadOnly: true, channels: ["email"] }), null, 50).total);
  expect(c).toMatchObject({ unread: 2, present: ["email", "zalo"] });
  const held = inboxCounts(rows, "lead:1");
  expect(held).toMatchObject({ unread: 1, byChannel: { zalo: 1 } });
  expect(held.byChannel.email).toBeUndefined();
  expect(inboxCounts(rows, "lead:404")).toEqual(c);
});
