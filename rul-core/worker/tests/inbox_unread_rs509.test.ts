/**
 * RS #509 — the unread rule shared by `conversations.inboxPage` and `conversations.inboxCounts`, on adversarial data.
 *
 * The rule (RS #506): inbound AND `status != 'read'` AND `ingested_at > COALESCE(MAX(outbound ingested_at) of the
 * conversation, '')`. #509 rewrote the SQL (`status < 'read' OR status > 'read'`, `MAX(outbound)` once per conversation in
 * a MATERIALIZED CTE `MO`, per-conversation counts in `mc`/`uc`/`GX`) with NO schema change. This test pins the result to an
 * ORACLE that applies the rule as the plain, original SQL text (`!=`, a correlated `MAX`) with bun:sqlite on the same file,
 * so the rewrite cannot drift from the rule: stale unread inbound before the last outbound, statuses `received / failed /
 * pending / READ / Read / '' / 'read '`, a conversation shared by two identities of the same customer (a behaviour kept as is:
 * the row's badge counts that conversation once per participating identity, as before #509), manual unread
 * 0 / 1 / 2 / -1, and three timestamp formats (ISO, epoch seconds, empty).
 *
 * Real binary E2E (`scripts/v4/build-rul-worker.sh`, or `RUSTSALE_WORKER_BIN`) on a temp SQLite DB under /tmp — never a
 * real user database.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
  tmpRoot = mkdtempSync(join(tmpdir(), "rs509-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs509-build-"));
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
const STATUSES = ["received", "read", "sent", "failed", "READ", "Read", "pending", "delivered", "", "read "];
const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
const MANUAL = [0, 1, 2, -1, 0, 0];

/** The unread rule as plain SQL text, per conversation: the oracle. */
const ORACLE_UNREAD = `(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id AND m.direction = 'inbound' AND m.status != 'read'
  AND m.ingested_at > COALESCE((SELECT MAX(o.ingested_at) FROM messages o WHERE o.conversation_id = cc.id AND o.direction = 'outbound'), ''))`;

interface Conv { id: number; ch: string; mc: number; uc: number; mu: number }

/** Customers (1-3 channels), unknown identities and groups, each with 0-14 messages of random status / direction / stamp format. */
function seedAdversarial(db: Database, r: () => number, leads: number, unknowns: number, groups: number): void {
  const acc: Record<string, number> = {};
  for (const ch of CHANNELS) {
    acc[ch] = Number(db.run(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [ch, `acc-${ch}`, `Shop ${ch}`, `self-${ch}`, iso(BASE_MS), iso(BASE_MS)],
    ).lastInsertRowid);
  }
  let serial = 0;
  const identity = (leadId: number | null, ch: string, name: string) =>
    Number(db.run(
      "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [leadId, ch, acc[ch], ch === "email" ? "email" : "uid", `ext-${(serial += 1)}`, name, iso(BASE_MS), iso(BASE_MS)],
    ).lastInsertRowid);
  const conversation = (kind: string, ch: string, ids: number[], title: string): number => {
    serial += 1;
    const t0 = BASE_MS + Math.floor(r() * 10 * 86_400_000);
    const cid = Number(db.run(
      "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at, is_manual_unread) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [acc[ch], `thr-${serial}`, kind, title, fmt(t0 + 60_000, Math.floor(r() * 7)), iso(t0), iso(t0), MANUAL[Math.floor(r() * MANUAL.length)]],
    ).lastInsertRowid);
    for (const id of ids) db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [cid, id, iso(t0)]);
    const n = Math.floor(r() * 15);
    for (let i = 0; i < n; i += 1) {
      const at = BASE_MS + Math.floor(r() * 12 * 86_400_000);
      const stamp = r() < 0.12 ? String(Math.floor(at / 1000)) : r() < 0.08 ? "" : iso(at);
      const inbound = r() < 0.6;
      db.run(
        "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, ?, ?, ?, 'text', 'x', ?, ?, NULL, ?)",
        [cid, inbound ? ids[0]! : null, inbound ? "inbound" : "outbound", `pm-${(serial += 1)}`, fmt(at, Math.floor(r() * 7)), stamp, STATUSES[Math.floor(r() * STATUSES.length)]],
      );
    }
    return cid;
  };
  for (let i = 0; i < leads; i += 1) {
    const lead = Number(db.run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, 'Co', 'New', ?, '', ?, ?)", [`Khach ${i}`, iso(BASE_MS), `l${i}@x.co`, `09${i}`]).lastInsertRowid);
    const chosen = new Set<string>();
    const want = 1 + Math.floor(r() * 3);
    while (chosen.size < want) chosen.add(CHANNELS[Math.floor(r() * CHANNELS.length)]!);
    for (const ch of chosen) {
      const a = identity(lead, ch, `Khach ${i}`);
      // every 4th customer conversation is shared by two identities of the same customer (the JOIN must not double-count)
      const ids = i % 4 === 0 ? [a, identity(lead, ch, `Khach ${i} b`)] : [a];
      conversation(ch === "email" ? "email_thread" : "direct", ch, ids, `Khach ${i}`);
    }
  }
  for (let i = 0; i < unknowns; i += 1) {
    const ch = CHANNELS[Math.floor(r() * CHANNELS.length)]!;
    conversation(ch === "email" ? "email_thread" : "direct", ch, [identity(null, ch, `La ${i}`)], `La ${i}`);
  }
  for (let i = 0; i < groups; i += 1) {
    const ch = (["zalo", "whatsapp", "messenger"] as const)[Math.floor(r() * 3)]!;
    conversation("group", ch, [identity(null, ch, `Member ${i}`)], `Nhom ${i}`);
  }
  db.run("ANALYZE");
}

function oracleConvs(db: Database): Map<number, Conv> {
  const m = new Map<number, Conv>();
  const rows = db.query(
    `SELECT cc.id AS id, COALESCE(ca.channel, 'zalo') AS ch, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = cc.id) AS mc,
            ${ORACLE_UNREAD} AS uc, COALESCE(cc.is_manual_unread, 0) AS mu
       FROM channel_conversations cc LEFT JOIN channel_accounts ca ON ca.id = cc.channel_account_id`,
  ).all() as Conv[];
  for (const c of rows) m.set(c.id, c);
  return m;
}

/** unread of a set of conversations on one channel: the sum when any, else 1 for a manual mark, else 0. */
const badgeUnread = (cs: Conv[], groupArm = false): number => {
  const sum = cs.reduce((a, c) => a + c.uc, 0);
  // customers / unknown identities: any manual mark > 0 counts; groups: only the exact value 1 (the arms differ, kept as before #509)
  return sum > 0 ? sum : cs.some((c) => (groupArm ? c.mu === 1 : c.mu > 0)) ? 1 : 0;
};

async function readPages(w: Worker, h: number): Promise<any[]> {
  const rows: any[] = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < 12 * 250; offset += 250) {
    const got = (await w.call("conversations.inboxPage", { h, offset, limit: 250 })) as any[];
    for (const row of got) if (!seen.has(row.key)) { seen.add(row.key); rows.push(row); }
    if (got.length < 250) break;
  }
  return rows;
}

describe("RS #509 the unread rule of inboxPage / inboxCounts equals the plain-SQL oracle on adversarial data", () => {
  for (const seedNo of [509, 1509, 2509]) {
    describe(`seed ${seedNo}`, () => {
      let dir = "";
      let w: Worker;
      let h = 0;
      let rows: any[] = [];
      let convs: Map<number, Conv>;
      // conversation ids per customer / identity, WITH repeats: a conversation shared by two identities counts once per identity.
      const lead = new Map<number, number[]>();
      const ident = new Map<number, number[]>();

      beforeAll(async () => {
        dir = mkdtempSync(join(tmpRoot, `s${seedNo}-`));
        const pre = new Database(join(dir, "a.db"), { create: true });
        for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
        pre.close();
        w = new Worker(exe, dir);
        h = (await w.call("db.open", { path: "a.db", mode: "rw" })).h;
        const db = new Database(join(dir, "a.db"));
        db.run("PRAGMA busy_timeout = 5000");
        db.run("BEGIN");
        seedAdversarial(db, rng(seedNo), 90, 60, 60);
        db.run("COMMIT");
        convs = oracleConvs(db);
        for (const x of db.query("SELECT ci.lead_id AS lid, cp.conversation_id AS cid FROM channel_identities ci JOIN conversation_participants cp ON cp.identity_id = ci.id WHERE ci.lead_id IS NOT NULL").all() as any[]) {
          lead.set(x.lid, [...(lead.get(x.lid) ?? []), x.cid]);
        }
        for (const x of db.query("SELECT ci.id AS iid, cp.conversation_id AS cid FROM channel_identities ci JOIN conversation_participants cp ON cp.identity_id = ci.id WHERE ci.lead_id IS NULL").all() as any[]) {
          ident.set(x.iid, [...(ident.get(x.iid) ?? []), x.cid]);
        }
        db.close();
        rows = await readPages(w, h);
      }, 120_000);

      afterAll(() => w?.close());

      const check = (cids: number[], row: any, groupArm = false) => {
        const cs = cids.map((id) => convs.get(id)!);
        const byCh = new Map<string, Conv[]>();
        for (const c of cs) byCh.set(c.ch, [...(byCh.get(c.ch) ?? []), c]);
        const badges = new Map<string, any>((row.channels as any[]).map((b) => [b.channel, b]));
        expect(badges.size).toBe(byCh.size);
        let total = 0;
        for (const [ch, list] of byCh) {
          const b = badges.get(ch);
          expect(b).toBeDefined();
          expect(b.messageCount).toBe(list.reduce((a, c) => a + c.mc, 0));
          expect(b.unreadCount).toBe(badgeUnread(list, groupArm));
          total += badgeUnread(list, groupArm);
        }
        expect(row.unreadCount).toBe(total);
      };

      test("the fixture is adversarial: stale unread, shared conversations, manual marks, every kind of row", () => {
        const all = [...convs.values()];
        expect(rows.length).toBeGreaterThan(150);
        expect(all.filter((c) => c.uc > 0).length).toBeGreaterThan(30);
        expect(all.filter((c) => c.mu > 1 || c.mu < 0).length).toBeGreaterThan(5);
        expect([...lead.values()].filter((v) => new Set(v).size < v.length).length).toBeGreaterThan(10);
        expect(rows.some((x) => x.kind === "group")).toBe(true);
        expect(rows.some((x) => x.kind === "unknown")).toBe(true);
        expect(rows.some((x) => x.kind === "customer")).toBe(true);
      });

      test("inboxPage: every row's messageCount / unreadCount (per channel and total) equals the oracle", () => {
        let checked = 0;
        for (const row of rows) {
          const [kind, rawId] = String(row.key).split(":");
          const id = Number(rawId);
          try {
            if (kind === "lead") check(lead.get(id) ?? [], row);
            else if (kind === "identity") check(ident.get(id) ?? [], row);
            else if (kind === "conversation") check([id], row, true);
            else continue;
          } catch (e) {
            throw new Error(`${row.key}: ${(e as Error).message.split("\n").slice(0, 4).join(" | ")} cids=${JSON.stringify(kind === "lead" ? lead.get(id) : kind === "identity" ? ident.get(id) : [id])} row=${JSON.stringify(row).slice(0, 400)}`);
          }
          checked += 1;
        }
        expect(checked).toBe(rows.length);
      });

      test("inboxCounts equals the counts of the same rows, with and without a readKey", async () => {
        const base = (await w.call("conversations.inboxCounts", { h })) as any;
        const want = rows.filter((x) => x.unreadCount > 0).length;
        expect(base.unread).toBe(want);
        for (const key of ["", "lead:999999", "conversation:0", "'; DROP TABLE messages; --", ...rows.slice(0, 40).map((x) => x.key)]) {
          const got = (await w.call("conversations.inboxCounts", { h, readKey: key })) as any;
          const row = rows.find((x) => x.key === key);
          // a readKey takes that one row out of "unread"; an unknown key changes nothing
          expect(got.unread).toBe(row && row.unreadCount > 0 ? want - 1 : want);
        }
      });
    });
  }
});
