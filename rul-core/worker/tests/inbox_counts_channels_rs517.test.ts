/**
 * RS #517 — `conversations.inboxCounts` takes the platforms (`channels`), so the tab counts of a platform-filtered inbox
 * come from the worker (SQL, a few hundred bytes), not from the host over the 1,500-row slices (follow-up of PR #514 /
 * #510, QA notes N1 and (b)).
 *
 * Real binary E2E (`scripts/v4/build-rul-worker.sh`, or `RUSTSALE_WORKER_BIN`) on temp SQLite DBs under /tmp — never a
 * real user database.
 *
 *  - Small DB (every group under its 500-row cap): for EVERY one of the 31 platform subsets, with and without a `readKey`,
 *    the worker's answer equals the host's `inboxCounts(rows, readKey, channels)` over the same rows (`filtered: 1` aside).
 *  - Big DB (two disjoint shards of 3 x 400 conversations each, so every group is over the 500-row cap): the filtered
 *    answer has NO 1,500-row ceiling — it equals the sum of the two shards counted on their own (each under the cap),
 *    while the unfiltered answer keeps its cap (the same top-1,500 rows as before).
 *  - Contract: `channels` absent / `[]` is the old call, byte for byte; a bad `channels` is an error; the reply says
 *    `filtered: 1` only when the worker really filtered (an older binary ignores `channels` and does not say it).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inboxCounts, type InboxRow } from "../../../app/stores/inboxPage";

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
  tmpRoot = mkdtempSync(join(tmpdir(), "rs517-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs517-build-"));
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
function seed(db: Database, r: () => number, leads: number, unknowns: number, groups: number, tag = ""): number {
  const acc: Record<string, number> = {};
  for (const ch of CHANNELS) {
    acc[ch] = Number(db.run(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [ch, `acc-${tag}${ch}`, `Shop ${ch}`, `self-${tag}${ch}`, iso(BASE_MS), iso(BASE_MS)],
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
      [acc[ch], `thr-${tag}${serial}`, kind, title, state === 5 ? null : fmt(lastMs, lastVariant), iso(t0), iso(t0), state === 4 ? 1 : 0],
    ).lastInsertRowid);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [cid, identity, iso(t0)]);
    convs += 1;
    const msg = (direction: "inbound" | "outbound", status: string, at: number, stamp: string) =>
      db.run(
        "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, ?, ?, ?, 'text', 'x', ?, ?, ?, ?)",
        [cid, direction === "inbound" ? identity : null, direction, `pm-${tag}${serial}-${at}-${direction}`, stamp, iso(at), direction === "outbound" ? iso(at) : null, status],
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
    const lead = Number(db.run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, 'Co', 'New', ?, '', ?, ?)", [`Khach ${i}`, iso(BASE_MS), `l${tag}${i}@x.co`, `09${tag}${i}`]).lastInsertRowid);
    const n = 1 + Math.floor(r() * 3);
    const chosen = new Set<string>();
    while (chosen.size < n) chosen.add(pick(CHANNELS));
    for (const ch of chosen) {
      const id = identity(lead, ch, `lead-${tag}${i}-${ch}`, `Khach ${i}`);
      conversation(ch === "email" ? "email_thread" : "direct", ch, id, `Khach ${i}`, state());
    }
  }
  for (let i = 0; i < unknowns; i += 1) {
    const ch = pick(CHANNELS);
    const id = identity(null, ch, `unk-${tag}${i}`, `La ${i}`);
    conversation(ch === "email" ? "email_thread" : "direct", ch, id, `La ${i}`, state());
  }
  for (let i = 0; i < groups; i += 1) {
    const ch = pick(["zalo", "whatsapp", "messenger"] as const);
    const id = identity(null, ch, `grp-mem-${tag}${i}`, `Member ${i}`);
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


const ALL = ["zalo", "whatsapp", "messenger", "email", "telegram"] as const;
type Ch = (typeof ALL)[number];

/** Every non-empty subset of the five platforms, in registry order (31). */
function subsets(): Ch[][] {
  const out: Ch[][] = [];
  for (let m = 1; m < 1 << ALL.length; m += 1) out.push(ALL.filter((_, i) => (m >> i) & 1));
  return out;
}

const strip = (o: Json): Json => {
  const { filtered: _f, ...rest } = o;
  return rest;
};

async function openDb(w: Worker, dir: string, name: string): Promise<number> {
  const pre = new Database(join(dir, name), { create: true });
  for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
  pre.close();
  return (await w.call("db.open", { path: name, mode: "rw" })).h;
}

function seedFile(dir: string, name: string, shards: { seed: number; tag: string; leads: number; unknowns: number; groups: number }[]): number {
  const db = new Database(join(dir, name));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("BEGIN");
  let n = 0;
  for (const s of shards) n += seed(db, rng(s.seed), s.leads, s.unknowns, s.groups, s.tag);
  db.run("COMMIT");
  db.close();
  return n;
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;

describe("RS #517 conversations.inboxCounts with `channels`: parity with the host count (small DB, every subset)", () => {
  let dir = "";
  let w: Worker;
  let h = 0;
  let rows: InboxRow[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpRoot, "small-"));
    w = new Worker(exe, dir);
    h = await openDb(w, dir, "small.db");
    seedFile(dir, "small.db", [{ seed: 517, tag: "s", leads: 140, unknowns: 90, groups: 70 }]);
    rows = await readAllRows(w, h);
  }, 120_000);
  afterAll(() => w?.close());

  test("the fixture is under every cap and holds all four channels, unread and waiting rows", () => {
    expect(rows.length).toBeLessThan(1500);
    expect(rows.filter((x) => x.kind === "customer").length).toBeLessThan(500);
    const base = inboxCounts(rows);
    expect(base.unread).toBeGreaterThan(20);
    expect(base.waiting).toBeGreaterThan(10);
    expect(base.present).toEqual(["email", "messenger", "whatsapp", "zalo"]);
  });

  test("all 31 platform subsets: the worker equals the host inboxCounts(rows, null, subset), and says filtered:1", async () => {
    for (const sub of subsets()) {
      const got = await w.call("conversations.inboxCounts", { h, channels: sub });
      expect(got.filtered).toBe(1);
      expect(strip(got)).toEqual(inboxCounts(rows, null, sub as never));
    }
  });

  test("with a readKey (the open conversation counts as read): 40 held rows x 5 subsets equal the host count", async () => {
    const held = rows.filter((x) => x.unreadCount > 0).slice(0, 40);
    expect(held.length).toBe(40);
    const subs: Ch[][] = [["zalo"], ["whatsapp", "email"], ["messenger", "zalo", "email"], ["telegram"], [...ALL]];
    for (const row of held) {
      for (const sub of subs) {
        const got = await w.call("conversations.inboxCounts", { h, readKey: row.key, channels: sub });
        expect(strip(got)).toEqual(inboxCounts(rows, row.key, sub as never));
      }
    }
  }, 60_000);

  test("a platform with no conversation counts 0 and lists nothing; the five platforms together drop only rows with no channel at all", async () => {
    const tg = await w.call("conversations.inboxCounts", { h, channels: ["telegram"] });
    expect(strip(tg)).toEqual({ unread: 0, waiting: 0, byChannel: {}, present: [] });
    const every = await w.call("conversations.inboxCounts", { h, channels: [...ALL] });
    expect(strip(every)).toEqual(inboxCounts(rows));
  });

  test("channels absent, [] and the old call answer the same bytes, with no `filtered` key", async () => {
    const a = await w.rawCall("conversations.inboxCounts", { h });
    const b = await w.rawCall("conversations.inboxCounts", { h, channels: [] });
    expect(JSON.stringify(b.r.ok)).toBe(JSON.stringify(a.r.ok));
    expect(a.r.ok.filtered).toBeUndefined();
    expect(strip(a.r.ok)).toEqual(inboxCounts(rows));
    const held = rows.find((x) => x.unreadCount > 0)!;
    const c = await w.rawCall("conversations.inboxCounts", { h, readKey: held.key });
    const d = await w.rawCall("conversations.inboxCounts", { h, readKey: held.key, channels: [] });
    expect(JSON.stringify(d.r.ok)).toBe(JSON.stringify(c.r.ok));
  });

  test("a bad `channels` is an error (-100), duplicates are fine, and the worker is still right afterwards", async () => {
    for (const bad of [["fb"], ["ZALO"], [1], "zalo", { a: 1 }, [["zalo"]]]) {
      const r = await w.rawCall("conversations.inboxCounts", { h, channels: bad });
      expect([JSON.stringify(bad), r.r.err?.code]).toEqual([JSON.stringify(bad), -100]);
    }
    // null means "not given", like contactTimeline.
    const nul = await w.rawCall("conversations.inboxCounts", { h, channels: null });
    expect(nul.r.ok.filtered).toBeUndefined();
    expect(strip(nul.r.ok)).toEqual(inboxCounts(rows));
    const dup = await w.call("conversations.inboxCounts", { h, channels: ["zalo", "zalo", "whatsapp"] });
    expect(strip(dup)).toEqual(inboxCounts(rows, null, ["zalo", "whatsapp"]));
    expect(strip(await w.call("conversations.inboxCounts", { h }))).toEqual(inboxCounts(rows));
  });

  test("the filtered reply is a few hundred bytes", async () => {
    const { r, bytes } = await w.rawCall("conversations.inboxCounts", { h, channels: ["zalo", "whatsapp"] });
    expect(r.ok).toBeDefined();
    expect(bytes).toBeLessThan(700);
  });

  test("a change is seen at once: marking a row read moves the filtered counts by one", async () => {
    const before = await w.call("conversations.inboxCounts", { h, channels: ["zalo", "whatsapp", "messenger", "email"] });
    const target = rows.find((x) => x.unreadCount > 0 && typeof x.leadId === "number")!;
    await w.call("conversations.markRead", { h, leadId: target.leadId });
    const after = await readAllRows(w, h);
    const got = await w.call("conversations.inboxCounts", { h, channels: ["zalo", "whatsapp", "messenger", "email"] });
    expect(strip(got)).toEqual(inboxCounts(after, null, ["zalo", "whatsapp", "messenger", "email"]));
    expect(got.unread).toBe(before.unread - 1);
  });
});

describe("RS #517 conversations.inboxCounts with `channels` has no 1,500-row ceiling", () => {
  let dir = "";
  let w: Worker;
  let hA = 0;
  let hB = 0;
  let hAB = 0;
  let rowsA: InboxRow[] = [];
  let rowsB: InboxRow[] = [];
  let rowsAB: InboxRow[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpRoot, "big-"));
    w = new Worker(exe, dir);
    // Two disjoint shards, each under every cap (400 per group); their union (800 per group) is over it.
    const a = { seed: 5171, tag: "a", leads: 400, unknowns: 400, groups: 400 };
    const b = { seed: 5172, tag: "b", leads: 400, unknowns: 400, groups: 400 };
    hA = await openDb(w, dir, "a.db");
    hB = await openDb(w, dir, "b.db");
    hAB = await openDb(w, dir, "ab.db");
    seedFile(dir, "a.db", [a]);
    seedFile(dir, "b.db", [b]);
    seedFile(dir, "ab.db", [a, b]);
    rowsA = await readAllRows(w, hA);
    rowsB = await readAllRows(w, hB);
    rowsAB = await readAllRows(w, hAB);
  }, 240_000);
  afterAll(() => w?.close());

  test("the shards are under the cap and the union is over it (the inbox of the union is cut at 1,500 rows)", () => {
    expect(rowsA.length).toBeLessThan(1500);
    expect(rowsB.length).toBeLessThan(1500);
    expect(rowsA.filter((x) => x.kind === "customer").length).toBeLessThan(500);
    expect(rowsAB).toHaveLength(1500);
  });

  test("all 31 subsets over the union equal the two shards counted on their own (no ceiling)", async () => {
    const all = [...rowsA, ...rowsB];
    for (const sub of subsets()) {
      const got = await w.call("conversations.inboxCounts", { h: hAB, channels: sub });
      expect(strip(got)).toEqual(inboxCounts(all, null, sub as never));
    }
  }, 120_000);

  test("the unfiltered answer keeps its cap: still the top 1,500 rows, equal to the host count over them", async () => {
    const got = await w.call("conversations.inboxCounts", { h: hAB });
    expect(got.filtered).toBeUndefined();
    expect(got).toEqual(inboxCounts(rowsAB));
    const full = await w.call("conversations.inboxCounts", { h: hAB, channels: [...ALL] });
    expect(full.unread).toBeGreaterThan(got.unread);
  });

  test("the five platforms together on the union equal the shards' unfiltered counts added up", async () => {
    const ua = await w.call("conversations.inboxCounts", { h: hA });
    const ub = await w.call("conversations.inboxCounts", { h: hB });
    const full = await w.call("conversations.inboxCounts", { h: hAB, channels: [...ALL] });
    expect(full.unread).toBe(ua.unread + ub.unread);
    expect(full.waiting).toBe(ua.waiting + ub.waiting);
  });
});

describe("RS #517 conversations.inboxCounts with `channels`: P50 / P99 at 1,500 and 6,000 rows (printed)", () => {
  for (const size of [{ rows: 1500, n: 500 }, { rows: 6000, n: 2000 }]) {
    test(`${size.rows} rows`, async () => {
      const dir = mkdtempSync(join(tmpRoot, `perf${size.rows}-`));
      const w = new Worker(exe, dir);
      try {
        const h = await openDb(w, dir, "p.db");
        const convs = seedFile(dir, "p.db", [{ seed: size.rows, tag: "p", leads: size.n, unknowns: size.n, groups: size.n }]);
        const sub: Ch[] = ["zalo", "whatsapp"];
        const filtered: number[] = [];
        const plain: number[] = [];
        const every: number[] = [];
        let last: Json = {};
        for (let i = 0; i < 30; i += 1) {
          let t = performance.now();
          last = await w.call("conversations.inboxCounts", { h, channels: sub });
          filtered.push(performance.now() - t);
          t = performance.now();
          await w.call("conversations.inboxCounts", { h, channels: [...ALL] });
          every.push(performance.now() - t);
          t = performance.now();
          await w.call("conversations.inboxCounts", { h });
          plain.push(performance.now() - t);
        }
        const out = {
          rows: size.rows,
          conversations: convs,
          unfiltered_capped_ms: { p50: +pct(plain, 0.5).toFixed(1), p99: +pct(plain, 0.99).toFixed(1) },
          filtered_2_platforms_ms: { p50: +pct(filtered, 0.5).toFixed(1), p99: +pct(filtered, 0.99).toFixed(1) },
          filtered_5_platforms_ms: { p50: +pct(every, 0.5).toFixed(1), p99: +pct(every, 0.99).toFixed(1) },
          unread_2_platforms: last.unread,
        };
        console.log(`RS517_PERF ${JSON.stringify(out)}`);
        expect(last.filtered).toBe(1);
        // Not a benchmark gate (CI machines vary), a guard against a runaway plan.
        expect(pct(filtered, 0.99)).toBeLessThan(5000);
      } finally {
        w.close();
      }
    }, 300_000);
  }
});

/**
 * Differential fuzz against the master binary (set RUSTSALE_BASE_WORKER_BIN to a build of origin/master): on many random
 * DBs and random readKeys, WITHOUT `channels` the PR answers the same bytes as master for inboxCounts, inboxPage and the
 * read keys — the old SQL and its offsets are untouched. Skipped when the variable is not set.
 */
const BASE_BIN = process.env.RUSTSALE_BASE_WORKER_BIN ?? "";
describe.skipIf(!BASE_BIN || !existsSync(BASE_BIN))("RS #517 fuzz: unfiltered answers are byte-identical to master", () => {
  test("12 random DBs x (counts, 25 random readKeys, first inbox page)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "fuzz-"));
    const dirA = mkdtempSync(join(tmpRoot, "fuzzA-"));
    const dirB = mkdtempSync(join(tmpRoot, "fuzzB-"));
    const base = new Worker(BASE_BIN, dirA);
    const pr = new Worker(exe, dirB);
    let compared = 0;
    try {
      for (let i = 0; i < 12; i += 1) {
        const sizes = i < 8 ? [20 + i * 25, 15 + i * 20, 10 + i * 15] : [400 + i * 30, 380 + i * 30, 360 + i * 30];
        const name = `f${i}.db`;
        for (const [w, d] of [[base, dirA], [pr, dirB]] as const) {
          const hh = await openDb(w, d, name);
          seedFile(d, name, [{ seed: 9000 + i, tag: `f${i}`, leads: sizes[0]!, unknowns: sizes[1]!, groups: sizes[2]! }]);
          (w as any)._h = hh;
        }
        const hb = (base as any)._h as number;
        const hp = (pr as any)._h as number;
        const rows = await readAllRows(pr, hp);
        const rnd = rng(77 + i);
        const keys: (string | undefined)[] = [undefined];
        for (let k = 0; k < 25; k += 1) keys.push(rows.length ? rows[Math.floor(rnd() * rows.length)]!.key : undefined);
        keys.push("zz-no-such-key");
        for (const readKey of keys) {
          const args = (h: number): Json => (readKey === undefined ? { h } : { h, readKey });
          const a = await base.rawCall("conversations.inboxCounts", args(hb));
          const b = await pr.rawCall("conversations.inboxCounts", args(hp));
          expect(JSON.stringify(b.r.ok)).toBe(JSON.stringify(a.r.ok));
          compared += 1;
        }
        const pa = await base.rawCall("conversations.inboxPage", { h: hb, limit: 50 });
        const pb = await pr.rawCall("conversations.inboxPage", { h: hp, limit: 50 });
        expect(JSON.stringify(pb.r.ok)).toBe(JSON.stringify(pa.r.ok));
        // `channels: []` and `channels: null` are the same as no `channels` on the PR.
        const e = await pr.rawCall("conversations.inboxCounts", { h: hp, channels: [] });
        const a0 = await base.rawCall("conversations.inboxCounts", { h: hb });
        expect(JSON.stringify(e.r.ok)).toBe(JSON.stringify(a0.r.ok));
      }
      console.log(`RS517_FUZZ compared=${compared} identical`);
    } finally {
      base.close();
      pr.close();
    }
  }, 600_000);
});
