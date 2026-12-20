#!/usr/bin/env bun
/**
 * RS #517 — differential fuzz of `conversations.inboxCounts` / `inboxPage` between a master worker binary and a PR worker
 * binary. WITHOUT `channels`, the PR must answer the same bytes as master (the old SQL and its offsets are untouched), and
 * `channels: []` must equal "no channels".
 *
 * Manual / on-demand tool (NOT under rul-core/worker/tests/: the CI gate there fails on any skipped test, and this needs a
 * second binary built from origin/master). Real binaries on temp SQLite DBs under the OS temp dir — never a user database.
 *
 *   RUSTSALE_BASE_WORKER_BIN=/path/to/master/rsale-rul-worker \
 *   RUSTSALE_WORKER_BIN=/path/to/pr/rsale-rul-worker \
 *   bun scripts/v4/fuzz-inbox-counts-vs-master.ts
 *
 * Exit 0 and `RS517_FUZZ compared=N identical` when there is no difference.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { InboxRow } from "../../app/stores/inboxPage";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

function expect<T>(actual: T) {
  return {
    toBe(expected: T) {
      if (actual !== expected) throw new Error(`expected ${String(expected)}, got ${String(actual)}`);
    },
  };
}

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

async function main(): Promise<void> {
  const baseBin = process.env.RUSTSALE_BASE_WORKER_BIN ?? "";
  const prBin = process.env.RUSTSALE_WORKER_BIN ?? "";
  if (!baseBin || !existsSync(baseBin) || !prBin || !existsSync(prBin)) {
    console.error("set RUSTSALE_BASE_WORKER_BIN (master build) and RUSTSALE_WORKER_BIN (PR build) to existing binaries");
    process.exit(2);
  }
  const tmpRoot = mkdtempSync(join(tmpdir(), "rs517-fuzz-"));
  const dirA = mkdtempSync(join(tmpRoot, "A-"));
  const dirB = mkdtempSync(join(tmpRoot, "B-"));
  const base = new Worker(baseBin, dirA);
  const pr = new Worker(prBin, dirB);
  let compared = 0;
  try {
    for (let i = 0; i < 12; i += 1) {
      const sizes = i < 8 ? [20 + i * 25, 15 + i * 20, 10 + i * 15] : [400 + i * 30, 380 + i * 30, 360 + i * 30];
      const name = `f${i}.db`;
      const handles: number[] = [];
      for (const [w, d] of [[base, dirA], [pr, dirB]] as const) {
        handles.push(await openDb(w, d, name));
        seedFile(d, name, [{ seed: 9000 + i, tag: `f${i}`, leads: sizes[0]!, unknowns: sizes[1]!, groups: sizes[2]! }]);
      }
      const hb = handles[0]!;
      const hp = handles[1]!;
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
      // `channels: []` is the same as no `channels` on the PR.
      const e = await pr.rawCall("conversations.inboxCounts", { h: hp, channels: [] });
      const a0 = await base.rawCall("conversations.inboxCounts", { h: hb });
      expect(JSON.stringify(e.r.ok)).toBe(JSON.stringify(a0.r.ok));
    }
    console.log(`RS517_FUZZ compared=${compared} identical`);
  } finally {
    base.close();
    pr.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

await main();
