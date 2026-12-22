/**
 * RS-V4 #173 PR 3: the inbox filter, sort and cursor of v3 `page_inbox` (`crates/rustsale-core/src/paging/inbox.rs`),
 * ported to TSX so `Conversations.inboxPage` can run on the worker.
 *
 * The worker op `conversations.inboxPage` answers the raw rows of v3 `list_inbox` (customers, unknowns, groups), a
 * slice at a time (`docs/v4/rul-core-db.md` §12). Paging over those rows stays in the host, as in v3: the order is the
 * sort key, then the unique row `key`, so a cursor never repeats or skips a row.
 *
 * Same answers as v3 for the same rows:
 * - text compares by code point (Rust `String` order), not by UTF-16 unit;
 * - `search` is trimmed with Rust's whitespace set (`str::trim`), lowercased, and matched in the title or the preview;
 * - the cursor is the JSON v3 writes (`{"tag","key":{"Text"|"Int"|"Num":v},"id":{"Text":key}}`), so a cursor from
 *   the native core keeps working on the worker and back;
 * - a page size of 0 is 50, more than 200 is 200;
 * - errors carry v3's codes: `invalid_cursor` (same messages, except the text of a JSON parse failure) and
 *   `invalid_request` for a query v3 would not deserialize.
 */

import { FILTERABLE_CHANNEL_IDS, normalizeChannel, type FilterableChannelId } from "./channelRegistry";
import type { InboxCounts } from "./inboxFilter";
import { parseTimestampMs } from "./format";

/** `newsletter` (RS #479 PR B): a channel/newsletter conversation; shown with an unread badge, never "waiting" (it cannot be replied to). */
export type InboxKind = "customer" | "unknown" | "group" | "newsletter";
export type InboxChannelId = FilterableChannelId;
export type InboxSort = "recent" | "unread" | "title";

/** The fields of a v3 `InboxItem` that paging reads; the rest pass through untouched. */
export interface InboxRow {
  key: string;
  kind: InboxKind;
  title: string;
  lastMessagePreview?: string | null;
  lastMessageAt?: string | null;
  unreadCount: number;
  channels: { channel: string; [field: string]: unknown }[];
  /** RS #426: a pinned conversation sorts before every other one (pinned time, newest first). */
  isPinned?: boolean;
  pinnedAt?: string | number | null;
  isMuted?: boolean;
  mutedUntil?: string | number | null;
  [field: string]: unknown;
}

export interface InboxPageQuery {
  search?: string;
  kind?: InboxKind;
  /** RS #510: `channel IN (...)`: a row matches when any of its badges is one of these (absent or empty = every channel). */
  channels?: InboxChannelId[];
  /** RS #570: `channel_account_id IN (...)`: matches rows belonging to any listed account (combined as union with `channels`). */
  accountIds?: number[];
  unreadOnly: boolean;
  /** RS #522: only archived conversations (the "Lưu trữ" tab); the worker reads them with `archived: 1`, every other query reads the inbox without them. */
  archived?: boolean;
  /** RS #426: only pinned conversations. */
  pinnedOnly?: boolean;
  /** RS #426: only conversations waiting for our reply (unread, or the customer wrote last). */
  waitingOnly?: boolean;
  sort: InboxSort;
  reverse: boolean;
}

export interface InboxPage<T extends InboxRow = InboxRow> {
  items: T[];
  total: number;
  nextCursor: string | null;
}

export const INBOX_DEFAULT_PAGE = 50;
export const INBOX_MAX_PAGE = 200;

const KINDS: readonly string[] = ["customer", "unknown", "group"];
const CHANNELS: readonly string[] = FILTERABLE_CHANNEL_IDS;
const SORTS: readonly string[] = ["recent", "unread", "title"];

/** Characters Rust's `str::trim` removes (Unicode `White_Space`); JS `trim` differs on U+0085 and U+FEFF. */
const RUST_WS = "\\t\\n\\v\\f\\r \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const TRIM = new RegExp(`^[${RUST_WS}]+|[${RUST_WS}]+$`, "gu");

export function rustTrim(s: string): string {
  return s.replace(TRIM, "");
}

function pageError(code: "invalid_cursor" | "invalid_request", message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Rust `String` order: by code point. JS `<` orders by UTF-16 unit, which differs past U+FFFF. */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(i) ?? 0;
    if (x !== y) return x < y ? -1 : 1;
    if (x > 0xffff) i += 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function optEnum<T extends string>(o: Record<string, unknown>, field: string, allowed: readonly string[]): T | undefined {
  const v = o[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !allowed.includes(v)) {
    throw pageError("invalid_request", `${field}: unknown variant \`${String(v)}\`, expected one of ${allowed.map((a) => `\`${a}\``).join(", ")}`);
  }
  return v as T;
}

/** `channels: [..]` (RS #510) plus the older single `channel`, as one list without repeats; undefined when neither is given. */
function optEnumList<T extends string>(o: Record<string, unknown>, list: string, single: string, allowed: readonly string[]): T[] | undefined {
  const out: T[] = [];
  const one = optEnum<T>(o, single, allowed);
  if (one !== undefined) out.push(one);
  const many = o[list];
  if (many !== undefined && many !== null) {
    if (!Array.isArray(many)) throw pageError("invalid_request", `${list}: expected an array`);
    for (const v of many) {
      if (typeof v !== "string" || !allowed.includes(v)) {
        throw pageError("invalid_request", `${list}: unknown variant \`${String(v)}\`, expected one of ${allowed.map((a) => `\`${a}\``).join(", ")}`);
      }
      if (!out.includes(v as T)) out.push(v as T);
    }
  }
  return out.length === 0 ? undefined : out;
}

function bool(o: Record<string, unknown>, field: string): boolean {
  const v = o[field];
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw pageError("invalid_request", `${field}: expected a boolean`);
  return v;
}

function optIntList(o: Record<string, unknown>, field: string): number[] | undefined {
  const raw = o[field];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw pageError("invalid_request", `${field}: expected an array`);
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
      throw pageError("invalid_request", `${field}: expected positive integers`);
    }
    if (!out.includes(v)) out.push(v);
  }
  return out.length === 0 ? undefined : out;
}

/** The query as v3 deserializes it (`#[serde(default)]`, camelCase, unknown fields ignored); throws `invalid_request`. */
export function parseInboxQuery(raw: unknown): InboxPageQuery {
  if (raw === undefined || raw === null) return { unreadOnly: false, pinnedOnly: false, waitingOnly: false, sort: "recent", reverse: false };
  if (typeof raw !== "object" || Array.isArray(raw)) throw pageError("invalid_request", "query: expected an object");
  const o = raw as Record<string, unknown>;
  const search = o.search;
  if (search !== undefined && search !== null && typeof search !== "string") throw pageError("invalid_request", "search: expected a string");
  return {
    search: typeof search === "string" ? search : undefined,
    kind: optEnum<InboxKind>(o, "kind", KINDS),
    channels: optEnumList<InboxChannelId>(o, "channels", "channel", CHANNELS),
    accountIds: optIntList(o, "accountIds"),
    unreadOnly: bool(o, "unreadOnly"),
    archived: bool(o, "archived"),
    pinnedOnly: bool(o, "pinnedOnly"),
    waitingOnly: bool(o, "waitingOnly"),
    sort: optEnum<InboxSort>(o, "sort", SORTS) ?? "recent",
    reverse: bool(o, "reverse"),
  };
}

/** v3 `page_size` over the native `limit` conversion: a positive finite number truncated, else 0; 0 → 50; at most 200. */
export function inboxPageSize(limit: unknown): number {
  const n = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.min(Math.trunc(limit), 0xffffffff) : 0;
  return n === 0 ? INBOX_DEFAULT_PAGE : Math.min(n, INBOX_MAX_PAGE);
}

type KeyValue = { Int: number } | { Num: number } | { Text: string };

function descending(q: InboxPageQuery): boolean {
  return (q.sort !== "title") !== q.reverse;
}

function tagOf(q: InboxPageQuery): string {
  return `inbox:${q.sort}:${descending(q) ? "desc" : "asc"}`;
}

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * RS #426 "Chờ trả lời": the row has unread messages, OR it has a reply target and the customer wrote last
 * (`lastInboundAt` is at or after `lastMessageAt`, or there is no `lastMessageAt` at all).
 */
export function isWaitingReply(item: InboxRow): boolean {
  if (item.kind === "newsletter") return false; // RS #479 PR B: nothing to reply to
  if (item.unreadCount > 0) return true;
  const targets = Array.isArray(item.replyTargets) ? (item.replyTargets as unknown[]) : [];
  const target = asObj(targets[0] ?? item.replyTarget);
  if (Object.keys(target).length === 0) return false;
  const inbound = target.lastInboundAt ?? item.lastInboundAt;
  if (inbound === undefined || inbound === null || inbound === "") return false;
  const last = item.lastMessageAt;
  if (last === undefined || last === null || last === "") return true;
  const a = parseTimestampMs(inbound as string | number);
  const b = parseTimestampMs(last);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return a >= b;
}

/** The channels a query narrows to as a set, or null for "every channel". */
function channelSet(q: InboxPageQuery): ReadonlySet<string> | null {
  return q.channels === undefined || q.channels.length === 0 ? null : new Set<string>(q.channels);
}

/** The account ids a query narrows to as a set, or null for "every account". */
function accountIdSet(q: InboxPageQuery): ReadonlySet<number> | null {
  return q.accountIds === undefined || q.accountIds.length === 0 ? null : new Set<number>(q.accountIds);
}

/** Extracts every positive `channelAccountId` attached to an inbox row (replyTargets, channel badges, or row field). */
export function rowAccountIds(item: InboxRow): number[] {
  const out = new Set<number>();
  const direct = item.channelAccountId ?? item.channel_account_id;
  if (typeof direct === "number" && Number.isInteger(direct) && direct > 0) out.add(direct);
  const targets = Array.isArray(item.replyTargets) ? (item.replyTargets as unknown[]) : [];
  for (const raw of targets) {
    const t = asObj(raw);
    const id = t.channelAccountId ?? t.channel_account_id;
    if (typeof id === "number" && Number.isInteger(id) && id > 0) out.add(id);
  }
  for (const b of item.channels ?? []) {
    const id = b.channelAccountId ?? b.channel_account_id;
    if (typeof id === "number" && Number.isInteger(id) && id > 0) out.add(id);
  }
  return [...out];
}

/** Whether a row holds a badge for one of `set` (keys normalized: `fb` is `messenger`). */
function inChannels(item: InboxRow, set: ReadonlySet<string> | null): boolean {
  return set === null || (item.channels ?? []).some((b) => set.has(normalizeChannel(b.channel)));
}

/** Whether a row belongs to any `channelAccountId` in `set`. */
function inAccounts(item: InboxRow, set: ReadonlySet<number> | null): boolean {
  if (set === null) return true;
  for (const id of rowAccountIds(item)) if (set.has(id)) return true;
  return false;
}

/** Combined 2-level scope check: union of whole-platform picks (`chans`) and per-account picks (`accs`). */
function inScope(item: InboxRow, chans: ReadonlySet<string> | null, accs: ReadonlySet<number> | null): boolean {
  if (chans === null && accs === null) return true;
  if (chans !== null && inChannels(item, chans)) return true;
  if (accs !== null && inAccounts(item, accs)) return true;
  return false;
}

function matches(
  q: InboxPageQuery,
  item: InboxRow,
  chans: ReadonlySet<string> | null,
  accs: ReadonlySet<number> | null,
): boolean {
  if (q.kind !== undefined && q.kind !== item.kind) return false;
  if (q.unreadOnly && item.unreadCount === 0) return false;
  if (q.pinnedOnly === true && item.isPinned !== true) return false;
  if (q.waitingOnly === true && !isWaitingReply(item)) return false;
  if (!inScope(item, chans, accs)) return false;
  const text = q.search === undefined ? "" : rustTrim(q.search);
  if (text === "") return true;
  const needle = text.toLowerCase();
  if (item.title.toLowerCase().includes(needle)) return true;
  return typeof item.lastMessagePreview === "string" && item.lastMessagePreview.toLowerCase().includes(needle);
}

const PIN_TEXT_HI = "\u{10FFFF}";
const PIN_TEXT_LO = "\u0000";
const PIN_INT_BASE = 1e14;
const PIN_MS_CAP = 1e15;

/** Pinned time in ms (0 when absent or unreadable). */
function pinnedMs(item: InboxRow): number {
  const ms = parseTimestampMs(item.pinnedAt as string | number | null | undefined);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * The sort key of a row. A pinned row (RS #426) gets a key that sorts before every unpinned key in the direction of
 * the query (`desc`), and among pinned rows newest pin first, so the cursor `{tag, key, id}` is unchanged and an
 * unpinned row keeps exactly the key it had before pins existed.
 */
function sortKey(item: InboxRow, sort: InboxSort, desc: boolean): KeyValue {
  const pinned = item.isPinned === true;
  if (sort === "unread") {
    if (!pinned) return { Int: item.unreadCount };
    return { Int: desc ? PIN_INT_BASE + pinnedMs(item) : -(PIN_INT_BASE + pinnedMs(item)) };
  }
  if (!pinned) return { Text: sort === "recent" ? (item.lastMessageAt ?? "") : item.title.toLowerCase() };
  const ms = pinnedMs(item);
  // Newest pin first in either direction: bigger `ms` sorts first when descending, smaller key when ascending.
  const tail = String(desc ? ms : PIN_MS_CAP - ms).padStart(16, "0");
  return { Text: `${desc ? PIN_TEXT_HI : PIN_TEXT_LO}${tail}` };
}

function rank(k: KeyValue): number {
  return "Int" in k ? 0 : "Num" in k ? 1 : 2;
}

/** v3 `compare_key`: same kinds compare by value; mixed kinds (a foreign cursor) order Int < Num < Text. */
function compareKey(a: KeyValue, b: KeyValue): number {
  if ("Text" in a && "Text" in b) return compareText(a.Text, b.Text);
  if ("Int" in a && "Int" in b) return a.Int === b.Int ? 0 : a.Int < b.Int ? -1 : 1;
  if ("Num" in a && "Num" in b) return totalCmp(a.Num, b.Num);
  return rank(a) - rank(b);
}

/** Rust `f64::total_cmp` for the values a JSON cursor can hold (no NaN, no infinities). */
function totalCmp(a: number, b: number): number {
  if (a === b) return Object.is(a, b) ? 0 : Object.is(a, -0) ? -1 : 1;
  return a < b ? -1 : 1;
}

function compare(a: [KeyValue, string], b: [KeyValue, string], desc: boolean): number {
  const c = compareKey(a[0], b[0]) || compareText(a[1], b[1]);
  return desc ? -c : c;
}

function keyValue(v: unknown): KeyValue | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const fields = Object.keys(v);
  if (fields.length !== 1) return null;
  const x = (v as Record<string, unknown>)[fields[0]];
  if (fields[0] === "Text" && typeof x === "string") return { Text: x };
  if (fields[0] === "Int" && typeof x === "number" && Number.isInteger(x)) return { Int: x };
  if (fields[0] === "Num" && typeof x === "number") return { Num: x };
  return null;
}

/** v3 `Cursor::decode` plus the inbox's own check that the row key is text. */
function decodeCursor(raw: string, tag: string): { key: KeyValue; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw pageError("invalid_cursor", e instanceof Error ? e.message : "not JSON");
  }
  const o = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const key = o === null ? null : keyValue(o.key);
  const id = o === null ? null : keyValue(o.id);
  if (o === null || typeof o.tag !== "string" || key === null || id === null) {
    throw pageError("invalid_cursor", "expected `{tag, key, id}`");
  }
  if (o.tag !== tag) throw pageError("invalid_cursor", `made for \`${o.tag}\`, used with \`${tag}\``);
  if (!("Text" in id)) throw pageError("invalid_cursor", "row key is not text");
  return { key, id: id.Text };
}

/** The cursor JSON v3 writes (serde field order: tag, key, id). */
function encodeCursor(tag: string, key: KeyValue, id: string): string {
  return JSON.stringify({ tag, key, id: { Text: id } });
}

/** True for the query of the first screen: no filter, no search, newest first. Only this query has a one-call page (`inboxTop`). */
export function isDefaultInboxQuery(q: InboxPageQuery): boolean {
  const text = q.search === undefined ? "" : rustTrim(q.search);
  return (
    text === "" &&
    q.kind === undefined &&
    channelSet(q) === null &&
    accountIdSet(q) === null &&
    !q.unreadOnly &&
    q.archived !== true &&
    q.pinnedOnly !== true &&
    q.waitingOnly !== true &&
    q.sort === "recent" &&
    !q.reverse
  );
}

/**
 * The first page of the default query from rows the worker already sorted and cut (`conversations.inboxTop`): the same
 * `{items, total, nextCursor}` as `pageInbox` gives for the same inbox, without reading the other rows.
 * `rows` are the first rows of the whole list in `pageInbox` order, `total` the size of the whole list.
 */
export function firstInboxPage<T extends InboxRow>(rows: readonly T[], total: number, query: InboxPageQuery, limit: unknown): InboxPage<T> {
  const size = inboxPageSize(limit);
  const items = rows.slice(0, size);
  const last = items[items.length - 1];
  const all = Math.max(total, items.length);
  return {
    items,
    total: all,
    nextCursor: all > items.length && last !== undefined ? encodeCursor(tagOf(query), sortKey(last, query.sort, descending(query)), last.key) : null,
  };
}

/** One page of `items` matching `query`, after `cursor`: v3 `page_inbox`. */
export function pageInbox<T extends InboxRow>(items: readonly T[], query: InboxPageQuery, cursor: string | null | undefined, limit: unknown): InboxPage<T> {
  const size = inboxPageSize(limit);
  const tag = tagOf(query);
  const desc = descending(query);
  const after = cursor === undefined || cursor === null ? null : decodeCursor(cursor, tag);
  const chans = channelSet(query);
  const accs = accountIdSet(query);
  const rows = items.filter((item) => matches(query, item, chans, accs)).map((item) => [sortKey(item, query.sort, desc), item] as const);
  const total = rows.length;
  rows.sort((a, b) => compare([a[0], a[1].key], [b[0], b[1].key], desc));
  const rest = after === null ? rows : rows.filter(([k, item]) => compare([k, item.key], [after.key, after.id], desc) > 0);
  const page = rest.slice(0, size);
  const hasMore = rest.length > size;
  const last = page[page.length - 1];
  return {
    items: page.map(([, item]) => item),
    total,
    nextCursor: hasMore && last !== undefined ? encodeCursor(tag, last[0], last[1].key) : null,
  };
}

/**
 * RS #488 N3 / RS #492: the tab and channel counts over EVERY inbox row, one pass (the worker op
 * `conversations.inboxCounts` does the same in SQL, `COUNT(*) … GROUP BY channel`; this is its host-side twin and the
 * fallback for a binary that answers `-104`).
 *
 * `byChannel[X]` is the size of the filter "Chưa đọc + kênh X": rows with unread messages that hold a badge for channel
 * X (a conversation on two channels counts once on each). `present` lists every channel with a conversation, read or not.
 * `readKey` is the open conversation the user holds read (the screen's `guardUnread`): that row counts as having no
 * unread message, so the badge does not come back for the 400 ms before its `markRead` lands (RS #492, QA note N-a).
 */
export function inboxCounts(
  rows: readonly InboxRow[],
  readKey?: string | null,
  channels?: readonly InboxChannelId[],
  accountIds?: readonly number[],
): InboxCounts {
  const out: InboxCounts = { unread: 0, waiting: 0, byChannel: {}, present: [] };
  const present = new Set<string>();
  const chans = channels === undefined || channels.length === 0 ? null : new Set<string>(channels);
  const accs = accountIds === undefined || accountIds.length === 0 ? null : new Set<number>(accountIds);
  for (const row of rows) {
    if (!inScope(row, chans, accs)) continue;
    const r = row.key === readKey && row.unreadCount !== 0 ? { ...row, unreadCount: 0 } : row;
    if (r.unreadCount > 0) out.unread += 1;
    if (isWaitingReply(r)) out.waiting += 1;
    const targets = Array.isArray(r.replyTargets) ? (r.replyTargets as Record<string, unknown>[]) : [];
    const unreadKeys = new Set<string>();
    for (const b of r.channels ?? []) {
      const ch = normalizeChannel(b.channel);
      present.add(ch);
      if (r.unreadCount > 0) unreadKeys.add(ch);
    }
    for (const t of targets) {
      if (typeof t.channel === "string") present.add(normalizeChannel(t.channel));
    }
    for (const k of unreadKeys) out.byChannel[k] = (out.byChannel[k] ?? 0) + 1;
  }
  out.present = [...present].sort();
  return out;
}

/**
 * RS #570: unread conversation count per `channelAccountId`, kept separate from `inboxCounts()` so `inboxCounts()`
 * preserves 100% shape parity (`{ unread, waiting, byChannel, present }`) with `rsale-rul-worker`.
 */
export function inboxAccountUnreadCounts(
  rows: readonly InboxRow[],
  readKey?: string | null,
  channels?: readonly InboxChannelId[],
  accountIds?: readonly number[],
): Record<number, number> {
  const byAccount: Record<number, number> = {};
  const chans = channels === undefined || channels.length === 0 ? null : new Set<string>(channels);
  const accs = accountIds === undefined || accountIds.length === 0 ? null : new Set<number>(accountIds);
  for (const row of rows) {
    if (!inScope(row, chans, accs)) continue;
    const r = row.key === readKey && row.unreadCount !== 0 ? { ...row, unreadCount: 0 } : row;
    if (r.unreadCount <= 0) continue;
    const targets = Array.isArray(r.replyTargets) ? (r.replyTargets as Record<string, unknown>[]) : [];
    const unreadAccountIds = new Set<number>();
    const unreadChannels = new Set<string>();
    const directAid = r.channelAccountId ?? r.channel_account_id;
    for (const b of r.channels ?? []) {
      const ch = normalizeChannel(b.channel);
      if (typeof b.unreadCount === "number" && b.unreadCount > 0) unreadChannels.add(ch);
      const bAid = b.channelAccountId ?? b.channel_account_id;
      if (typeof bAid === "number" && Number.isInteger(bAid) && bAid > 0) {
        if (typeof b.unreadCount !== "number" || b.unreadCount > 0) unreadAccountIds.add(bAid);
      }
    }
    for (const t of targets) {
      const tAid = t.channelAccountId ?? t.channel_account_id;
      if (typeof tAid === "number" && Number.isInteger(tAid) && tAid > 0) {
        const tCh = typeof t.channel === "string" ? normalizeChannel(t.channel) : "";
        if (unreadChannels.size === 0 || unreadChannels.has(tCh)) unreadAccountIds.add(tAid);
      }
    }
    if (unreadAccountIds.size === 0 && typeof directAid === "number" && Number.isInteger(directAid) && directAid > 0) {
      unreadAccountIds.add(directAid);
    }
    for (const aid of unreadAccountIds) byAccount[aid] = (byAccount[aid] ?? 0) + 1;
  }
  return byAccount;
}
