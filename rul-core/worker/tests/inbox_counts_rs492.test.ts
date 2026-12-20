/**
 * RS #492 — `conversations.inboxCounts`: the tab and channel counts of the whole inbox, counted by SQL in the worker
 * (follow-up of #488 N3, QA notes N-a / N-b / N-c of PR #491).
 *
 * Real binary E2E (`scripts/v4/build-rul-worker.sh`, or `RUSTSALE_WORKER_BIN`) on a temp SQLite DB under /tmp — never a
 * real user database. The DB holds MORE THAN 1,500 conversations (customers with 1-3 channels, unknown identities and
 * groups, four accounts, five message states, seven timestamp formats), so every group hits its 500-row cap and the inbox
 * is the full 1,500 rows.
 *
 * Parity: the worker's answer equals the host's `inboxCounts()` (`app/stores/inboxPage.ts`) over the same rows read
 * through `conversations.inboxPage` slices, for the default call and with a `readKey` (QA note N-a). `byChannel[X]` is the
 * size of the filter "Chưa đọc + kênh X" (N-b: a conversation on two channels counts once on each).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inboxCounts, pageInbox, parseInboxQuery, type InboxRow } from "../../../app/stores/inboxPage";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

type Json = Record<string, any>;

class Worker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private nextId = 1;
  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  private async line(): Promise<string> {
    const dec = new TextDecoder();
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        return l;
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("worker closed stdout");
      this.buf += dec.decode(value);
    }
  }
  async rawCall(op: string, args: Json = {}): Promise<{ r: Json; bytes: number }> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const l = await this.line();
    const r = JSON.parse(l);
    expect(r.id).toBe(id);
    return { r, bytes: l.length };
  }
  async call(op: string, args: Json = {}): Promise<any> {
    const { r } = await this.rawCall(op, args);
    if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
    return r.ok;
  }
  close() {
    try { (this.proc.stdin as any).end(); } catch { /* ignore */ }
    this.proc.kill();
  }
}

let buildDir = "";
let exe = "";
let tmpRoot = "";

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rs492-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs492-build-"));
  exe = (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
}, 300_000);

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

/** mulberry32: a seeded RNG, so the DB (and a failure) is the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE_MS = Date.UTC(2026, 11, 1, 8, 0, 0, 0);
const pad = (n: number) => String(n).padStart(2, "0");

/** The same instant written in one of seven formats the app has stored (ISO Z, SQLite UTC, ms, seconds, offset, fraction, garbage). */
function fmt(ms: number, variant: number): string {
  const d = new Date(ms);
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const clock = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  switch (variant % 7) {
    case 0: return `${base}T${clock}.${String(d.getUTCMilliseconds()).padStart(3, "0")}Z`;
    case 1: return `${base} ${clock}`;
    case 2: return String(ms);
    case 3: return String(Math.floor(ms / 1000));
    case 4: {
      const o = new Date(ms + 7 * 3600_000);
      return `${o.getUTCFullYear()}-${pad(o.getUTCMonth() + 1)}-${pad(o.getUTCDate())}T${pad(o.getUTCHours())}:${pad(o.getUTCMinutes())}:${pad(o.getUTCSeconds())}+07:00`;
    }
    case 5: return `${base} ${clock}.250`;
    default: return "n/a";
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

// The legacy schema only allows these four (`CHECK (channel IN (...))`); the SQL shows any other value as zalo.
const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;

interface Seeded {
  dir: string;
  dbPath: string;
  conversations: number;
}

/** Seeds `leads` customers (1-3 channels each), `unknowns` unknown identities and `groups` groups. */
function seed(db: Database, r: () => number, leads: number, unknowns: number, groups: number): number {
  const acc: Record<string, number> = {};
  for (const ch of CHANNELS) {
    acc[ch] = Number(db.run(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [ch, `acc-${ch}`, `Shop ${ch}`, `self-${ch}`, iso(BASE_MS), iso(BASE_MS)],
    ).lastInsertRowid);
  }
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  let convs = 0;
  let serial = 0;

  /** One conversation with the message state `state` (0 unread, 1 read, 2 answered, 3 waiting, 4 manual unread, 5 empty). */
  const conversation = (kind: "direct" | "group" | "email_thread", ch: string, identity: number, title: string, state: number) => {
    serial += 1;
    const t0 = BASE_MS + Math.floor(r() * 20 * 86_400_000);
    const lastMs = t0 + 60_000;
    const lastVariant = Math.floor(r() * 7);
    const cid = Number(db.run(
      "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at, is_manual_unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [acc[ch], `thr-${serial}`, kind, title, state === 5 ? null : fmt(lastMs, lastVariant), iso(t0), iso(t0), state === 4 ? 1 : 0],
    ).lastInsertRowid);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [cid, identity, iso(t0)]);
    convs += 1;
    const msg = (direction: "inbound" | "outbound", status: string, at: number, stamp: string) =>
      db.run(
        "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, ?, ?, ?, 'text', 'x', ?, ?, ?, ?)",
        [cid, direction === "inbound" ? identity : null, direction, `pm-${serial}-${at}-${direction}`, stamp, iso(at), direction === "outbound" ? iso(at) : null, status],
      );
    // The inbound stamp is the SAME instant as `last_message_at` for half of them, in another format (the `>=` rule).
    const inStamp = (ms: number) => (r() < 0.5 ? fmt(ms, lastVariant + 1 + Math.floor(r() * 6)) : fmt(ms, Math.floor(r() * 7)));
    switch (state) {
      case 0: msg("inbound", "received", t0, inStamp(t0)); msg("inbound", "received", lastMs, inStamp(lastMs)); break;
      case 1: msg("inbound", "read", lastMs, inStamp(lastMs)); break;
      case 2: msg("inbound", "received", t0, inStamp(t0)); msg("outbound", "sent", lastMs, fmt(lastMs, 0)); break;
      case 3: msg("outbound", "sent", t0, fmt(t0, 0)); msg("inbound", "read", lastMs, inStamp(lastMs)); break;
      default: break;
    }
  };
  const state = () => {
    const x = r();
    return x < 0.28 ? 0 : x < 0.5 ? 1 : x < 0.68 ? 2 : x < 0.88 ? 3 : x < 0.93 ? 4 : 5;
  };
  const identity = (leadId: number | null, ch: string, ext: string, name: string) =>
    Number(db.run(
      "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [leadId, ch, acc[ch], ch === "email" ? "email" : "uid", ext, name, iso(BASE_MS), iso(BASE_MS)],
    ).lastInsertRowid);

  for (let i = 0; i < leads; i += 1) {
    const lead = Number(db.run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, 'Co', 'New', ?, '', ?, ?)", [`Khach ${i}`, iso(BASE_MS), `l${i}@x.co`, `09${i}`]).lastInsertRowid);
    const n = 1 + Math.floor(r() * 3);
    const chosen = new Set<string>();
    while (chosen.size < n) chosen.add(pick(CHANNELS));
    for (const ch of chosen) {
      const id = identity(lead, ch, `lead-${i}-${ch}`, `Khach ${i}`);
      conversation(ch === "email" ? "email_thread" : "direct", ch, id, `Khach ${i}`, state());
    }
  }
  for (let i = 0; i < unknowns; i += 1) {
    const ch = pick(CHANNELS);
    const id = identity(null, ch, `unk-${i}`, `La ${i}`);
    conversation(ch === "email" ? "email_thread" : "direct", ch, id, `La ${i}`, state());
  }
  for (let i = 0; i < groups; i += 1) {
    const ch = pick(["zalo", "whatsapp", "messenger"] as const);
    const id = identity(null, ch, `grp-mem-${i}`, `Member ${i}`);
    conversation("group", ch, id, `Nhom ${i}`, state());
  }
  return convs;
}

async function readAllRows(w: Worker, h: number): Promise<InboxRow[]> {
  const rows: InboxRow[] = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < 12 * 250; offset += 250) {
    const got = (await w.call("conversations.inboxPage", { h, offset, limit: 250 })) as InboxRow[];
    for (const row of got) if (!seen.has(row.key)) { seen.add(row.key); rows.push(row); }
    if (got.length < 250) break;
  }
  return rows;
}

describe("RS #492 conversations.inboxCounts on a DB with more than 1,500 conversations", () => {
  let dir = "";
  let w: Worker;
  let h = 0;
  let rows: InboxRow[] = [];
  let conversationsInDb = 0;
  let expected: ReturnType<typeof inboxCounts>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpRoot, "big-"));
    // Create the file with the legacy schema, then let the worker open (and migrate) it, then seed through a second connection.
    const pre = new Database(join(dir, "big.db"), { create: true });
    for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
    pre.close();
    w = new Worker(exe, dir);
    h = (await w.call("db.open", { path: "big.db", mode: "rw" })).h;
    const db = new Database(join(dir, "big.db"));
    db.run("PRAGMA busy_timeout = 5000");
    db.run("BEGIN");
    conversationsInDb = seed(db, rng(492), 700, 640, 640);
    db.run("COMMIT");
    db.close();
    rows = await readAllRows(w, h);
    expected = inboxCounts(rows);
  }, 120_000);

  afterAll(() => w?.close());

  test("the DB holds more than 1,500 conversations and the inbox is the full 1,500 rows (every group at its cap)", () => {
    expect(conversationsInDb).toBeGreaterThan(1500);
    expect(rows).toHaveLength(1500);
    expect(rows.filter((x) => x.kind === "customer")).toHaveLength(500);
    expect(rows.filter((x) => x.kind === "unknown")).toHaveLength(500);
    expect(rows.filter((x) => x.kind === "group")).toHaveLength(500);
  });

  test("the fixture really holds multi-channel conversations, waiting ones and every channel ", () => {
    const multi = rows.filter((x) => x.channels.length >= 2 && x.unreadCount > 0);
    expect(multi.length).toBeGreaterThan(20);
    expect(rows.filter((x) => x.channels.length >= 3).length).toBeGreaterThan(5);
    expect(expected.unread).toBeGreaterThan(100);
    expect(expected.waiting).toBeGreaterThan(expected.unread);
    expect(expected.present).toEqual(["email", "messenger", "whatsapp", "zalo"]);
    // N-b: a conversation on two channels counts on each, so the per-channel counts add up to more than the unread total.
    const sum = Object.values(expected.byChannel).reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThan(expected.unread);
  });

  test("parity: the worker's counts equal the host's inboxCounts() over the same 1,500 rows", async () => {
    const got = await w.call("conversations.inboxCounts", { h });
    expect(got).toEqual(expected);
  });

  test("N-b: byChannel[X] is the size of the filter 'Chưa đọc + kênh X' (and unread / waiting match the tab filters)", async () => {
    const got = await w.call("conversations.inboxCounts", { h });
    for (const ch of ["zalo", "whatsapp", "messenger", "email"] as const) {
      const filtered = pageInbox(rows, parseInboxQuery({ unreadOnly: true, channel: ch }), null, 200).total;
      expect(got.byChannel[ch] ?? 0).toBe(filtered);
    }
    expect(got.unread).toBe(pageInbox(rows, parseInboxQuery({ unreadOnly: true }), null, 200).total);
    expect(got.waiting).toBe(pageInbox(rows, parseInboxQuery({ waitingOnly: true }), null, 200).total);
  });

  test("N-a: readKey makes the held conversation count as read, exactly like guardUnread on the list", async () => {
    const unread = rows.filter((x) => x.unreadCount > 0);
    const multi = unread.find((x) => x.channels.length >= 2) ?? unread[0]!;
    for (const row of [unread[0]!, multi, unread[unread.length - 1]!]) {
      const got = await w.call("conversations.inboxCounts", { h, readKey: row.key });
      expect(got).toEqual(inboxCounts(rows, row.key));
      expect(got.unread).toBe(expected.unread - 1);
    }
    // A read row, an unknown key and an empty key change nothing.
    const read = rows.find((x) => x.unreadCount === 0)!;
    expect(await w.call("conversations.inboxCounts", { h, readKey: read.key })).toEqual(inboxCounts(rows, read.key));
    expect(await w.call("conversations.inboxCounts", { h, readKey: "lead:999999" })).toEqual(expected);
    expect(await w.call("conversations.inboxCounts", { h, readKey: "" })).toEqual(expected);
  });

  test("the reply is a few hundred bytes (the slices of the same inbox are ~1 MB), and a bad readKey is an error, not a crash", async () => {
    const { r, bytes } = await w.rawCall("conversations.inboxCounts", { h });
    expect(r.ok).toBeDefined();
    expect(bytes).toBeLessThan(600);
    const bad = await w.rawCall("conversations.inboxCounts", { h, readKey: 7 });
    expect(bad.r.err?.code).toBe(-100);
    const noHandle = await w.rawCall("conversations.inboxCounts", {});
    expect(noHandle.r.err?.code).toBe(-100);
    // Still alive and still right after the errors.
    expect(await w.call("conversations.inboxCounts", { h })).toEqual(expected);
  });

  test("a change is seen at once: marking a row read moves the counts, and the next answer equals the host count over the new rows", async () => {
    const target = rows.find((x) => x.unreadCount > 0 && x.channels.length >= 2 && typeof x.leadId === "number")!;
    await w.call("conversations.markRead", { h, leadId: target.leadId });
    const after = await readAllRows(w, h);
    expect(await w.call("conversations.inboxCounts", { h })).toEqual(inboxCounts(after));
    expect(inboxCounts(after).unread).toBe(expected.unread - 1);
  });

  test("performance: ONE inboxCounts call vs the slices + host count (P50 / P99 over 15 runs, printed)", async () => {
    const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
    const slices: number[] = [];
    const fast: number[] = [];
    const jsOnly: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      let t = performance.now();
      const all = await readAllRows(w, h);
      const read = performance.now() - t;
      t = performance.now();
      inboxCounts(all);
      const count = performance.now() - t;
      slices.push(read + count);
      jsOnly.push(count);
      t = performance.now();
      await w.call("conversations.inboxCounts", { h });
      fast.push(performance.now() - t);
    }
    const out = {
      rows: 1500,
      before_slices_plus_js_ms: { p50: +pct(slices, 0.5).toFixed(1), p99: +pct(slices, 0.99).toFixed(1) },
      before_js_count_only_ms: { p50: +pct(jsOnly, 0.5).toFixed(2), p99: +pct(jsOnly, 0.99).toFixed(2) },
      after_worker_op_ms: { p50: +pct(fast, 0.5).toFixed(1), p99: +pct(fast, 0.99).toFixed(1) },
    };
    console.log(`RS492_PERF ${JSON.stringify(out)}`);
    // Not a benchmark gate (CI machines vary): only that the one call is not slower than reading everything.
    expect(pct(fast, 0.5)).toBeLessThan(pct(slices, 0.5) * 1.5);
  }, 120_000);
});

describe("RS #492 conversations.inboxCounts edge cases", () => {
  test("an empty inbox answers zeros; an unknown op name still answers -104 (the fallback of an older binary)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "empty-"));
    const pre = new Database(join(dir, "e.db"), { create: true });
    for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "e.db", mode: "rw" })).h;
      expect(await w.call("conversations.inboxCounts", { h })).toEqual({ unread: 0, waiting: 0, byChannel: {}, present: [] });
      const nope = await w.rawCall("conversations.inboxCountsNope", { h });
      expect(nope.r.err?.code).toBe(-104);
    } finally {
      w.close();
    }
  });

  test("small DB: waiting rule on every timestamp format (customer wrote last, answered, equal instants in two formats, garbage)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "fmt-"));
    const pre = new Database(join(dir, "f.db"), { create: true });
    for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "f.db", mode: "rw" })).h;
      const db = new Database(join(dir, "f.db"));
      db.run("PRAGMA busy_timeout = 5000");
      const acc = Number(db.run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('zalo','a','S','s',?,?)", [iso(BASE_MS), iso(BASE_MS)]).lastInsertRowid);
      const T = BASE_MS + 5 * 86_400_000;
      // [inbound stamp, last_message_at]: same instant in different formats, newer / older inbound, garbage, empty.
      const cases: [string | null, string | null][] = [
        [fmt(T, 0), fmt(T, 1)], [fmt(T, 2), fmt(T, 0)], [fmt(T, 3), fmt(T, 5)], [fmt(T, 4), fmt(T, 0)],
        [fmt(T + 60_000, 0), fmt(T, 1)], [fmt(T - 60_000, 0), fmt(T, 1)], [fmt(T, 6), fmt(T, 0)], [fmt(T, 0), "n/a"],
        [fmt(T, 0), null], [fmt(T, 0), ""], [null, fmt(T, 0)],
      ];
      cases.forEach(([inbound, last], i) => {
        const id = Number(db.run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (NULL,'zalo',?,'uid',?,?,?,?)", [acc, `u${i}`, `U${i}`, iso(BASE_MS), iso(BASE_MS)]).lastInsertRowid);
        const cid = Number(db.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?,?, 'direct', ?, ?, ?, ?)", [acc, `t${i}`, `U${i}`, last, iso(BASE_MS), iso(BASE_MS)]).lastInsertRowid);
        db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?,?, 'member', ?)", [cid, id, iso(BASE_MS)]);
        if (inbound !== null) {
          db.run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?,?, 'inbound', ?, 'text', 'x', ?, ?, 'read')", [cid, id, `p${i}`, inbound, iso(T)]);
        }
      });
      db.close();
      const rows = await readAllRows(w, h);
      expect(rows).toHaveLength(cases.length);
      const got = await w.call("conversations.inboxCounts", { h });
      expect(got).toEqual(inboxCounts(rows));
      expect(got.unread).toBe(0);
      expect(got.waiting).toBeGreaterThan(3);
    } finally {
      w.close();
    }
  });

  test("RS #506 N2: shared conversations, manual-unread rules and answered threads count as the host counts them (every readKey)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "shared-"));
    const pre = new Database(join(dir, "s.db"), { create: true });
    for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
    pre.close();
    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "s.db", mode: "rw" })).h;
      const db = new Database(join(dir, "s.db"));
      db.run("PRAGMA busy_timeout = 5000");
      const account = (ch: string) =>
        Number(db.run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?,?,?,?,?,?)", [ch, `a-${ch}`, `S ${ch}`, `s-${ch}`, iso(BASE_MS), iso(BASE_MS)]).lastInsertRowid);
      const accZ = account("zalo");
      const accW = account("whatsapp");
      const accE = account("email");
      const T = BASE_MS + 3 * 86_400_000;
      const lead = (n: string) => Number(db.run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, 'Co', 'New', ?, '', ?, ?)", [n, iso(BASE_MS), `${n}@x.co`, n]).lastInsertRowid);
      const identity = (leadId: number | null, ch: string, acc: number, ext: string) =>
        Number(db.run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?,?,?,'uid',?,?,?,?)", [leadId, ch, acc, ext, `N ${ext}`, iso(BASE_MS), iso(BASE_MS)]).lastInsertRowid);
      const conv = (acc: number, kind: string, last: string | null, manual: number, people: number[]) => {
        const cid = Number(db.run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at, is_manual_unread) VALUES (?,?,?,?,?,?,?,?)", [acc, `t${Math.random()}`, kind, `T ${kind}`, last, iso(BASE_MS), iso(BASE_MS), manual]).lastInsertRowid);
        for (const p of people) db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?,?, 'member', ?)", [cid, p, iso(BASE_MS)]);
        return cid;
      };
      let pm = 0;
      const msg = (cid: number, identityId: number | null, direction: "inbound" | "outbound", status: string, at: number, stamp: string | null) =>
        db.run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?,?,?,?, 'text', 'x', ?, ?, ?)", [cid, identityId, direction, `m${(pm += 1)}`, stamp, iso(at), status]);

      // Lead A: two identities in ONE conversation (counted once) + a read whatsapp conversation. Lead B shares the first conversation.
      const leadA = lead("A");
      const a1 = identity(leadA, "zalo", accZ, "a1");
      const a2 = identity(leadA, "whatsapp", accW, "a2");
      const leadB = lead("B");
      const b1 = identity(leadB, "zalo", accZ, "b1");
      const shared = conv(accZ, "direct", fmt(T, 0), 0, [a1, a2, b1]);
      msg(shared, a1, "inbound", "received", T, fmt(T, 0));
      msg(shared, a2, "inbound", "received", T + 1000, fmt(T + 1000, 0));
      const aw = conv(accW, "direct", fmt(T, 1), 0, [a2]);
      msg(aw, a2, "inbound", "read", T, fmt(T, 1));
      // Lead B: a second conversation with no message, manual unread 2 (direct: `> 0` counts).
      conv(accW, "direct", null, 2, [identity(leadB, "whatsapp", accW, "b2")]);
      // Lead D: unread inbound, then an answer ingested later (not unread); the inbound stamp is older than last_message_at.
      const leadD = lead("D");
      const d1 = identity(leadD, "zalo", accZ, "d1");
      const dc = conv(accZ, "direct", fmt(T + 5000, 0), 0, [d1]);
      msg(dc, d1, "inbound", "received", T, fmt(T, 0));
      msg(dc, null, "outbound", "sent", T + 5000, fmt(T + 5000, 0));
      // Lead E: an email thread whose inbound is the newest message (waiting) and an unanswered older whatsapp one.
      const leadE = lead("E");
      const e1 = identity(leadE, "email", accE, "e1");
      const ec = conv(accE, "email_thread", fmt(T, 0), 0, [e1]);
      msg(ec, e1, "inbound", "read", T, fmt(T, 0));
      // Unknown identities: unread whatsapp; and one with a conversation of two outbound messages only.
      const u1 = identity(null, "whatsapp", accW, "u1");
      const uc = conv(accW, "direct", fmt(T + 9000, 0), 0, [u1]);
      msg(uc, u1, "inbound", "received", T + 9000, fmt(T + 9000, 0));
      const u2 = identity(null, "zalo", accZ, "u2");
      const uo = conv(accZ, "direct", fmt(T, 0), 0, [u2]);
      msg(uo, null, "outbound", "sent", T, fmt(T, 0));
      // Groups: manual unread 2 is NOT unread (the group rule is `= 1`), 1 is; one group has an unread message.
      conv(accZ, "group", fmt(T, 0), 2, []);
      conv(accW, "group", fmt(T, 0), 1, []);
      const gm = conv(accZ, "group", fmt(T + 100, 0), 0, []);
      msg(gm, null, "inbound", "received", T + 100, fmt(T + 100, 0));
      db.close();

      const rows = await readAllRows(w, h);
      expect(rows.length).toBeGreaterThanOrEqual(9);
      const hostAll = inboxCounts(rows);
      expect(await w.call("conversations.inboxCounts", { h })).toEqual(hostAll);
      expect(hostAll.unread).toBeGreaterThanOrEqual(5);
      for (const row of rows) {
        expect(await w.call("conversations.inboxCounts", { h, readKey: row.key })).toEqual(inboxCounts(rows, row.key));
      }
    } finally {
      w.close();
    }
  });
});
