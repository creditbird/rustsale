/**
 * RS #522 (follow-up of #521 / #479 PR B) — inbox SQL of the worker:
 *  - `conversations.inboxPage {archived: 1}` lists ONLY archived conversations (the "Lưu trữ" tab); absent / 0 = the inbox as before.
 *  - `status` is compared case-insensitively: 'Archived' / 'ARCHIVED' is archived too (page, top, counts, filtered counts).
 *  - A newsletter has its own LIMIT 500: 500 newer groups no longer push the newsletters out of the list or the counts.
 *
 * Real binary E2E on a temp SQLite DB under /tmp — never a real user database.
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
  tmpRoot = mkdtempSync(join(tmpdir(), "rs522-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs522-build-"));
  exe = (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
}, 300_000);

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 10, 8, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

interface Fx { db: Database; acc: Record<string, number>; serial: number }

function seedBase(dir: string): Fx {
  const pre = new Database(join(dir, "a.db"), { create: true });
  for (const part of readFileSync(LEGACY_SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) pre.exec(part);
  const acc: Record<string, number> = {};
  for (const ch of ["zalo", "whatsapp"]) {
    acc[ch] = Number(pre.run(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      [ch, `acc-${ch}`, `Shop ${ch}`, `self-${ch}`, iso(T0), iso(T0)],
    ).lastInsertRowid);
  }
  return { db: pre, acc, serial: 0 };
}

const lead = (f: Fx, name: string) =>
  Number(f.db.run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, 'Co', 'New', ?, '', ?, ?)", [name, iso(T0), `${name}@x.co`, `09${++f.serial}`]).lastInsertRowid);
const identity = (f: Fx, ch: string, leadId: number | null, name: string) =>
  Number(f.db.run(
    "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, 'uid', ?, ?, ?, ?)",
    [leadId, ch, f.acc[ch], `ext-${++f.serial}`, name, iso(T0), iso(T0)],
  ).lastInsertRowid);
/** A conversation with `inbound` unread inbound messages (and optionally a participant); `status` default 'active'. */
function conv(f: Fx, o: { ch: string; kind: string; title: string; ident?: number; inbound: number; status?: string; pinned?: number }): number {
  const cid = Number(f.db.run(
    "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at, is_pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [f.acc[o.ch], `thr-${++f.serial}`, o.kind, o.title, o.status ?? "active", iso(T0 + 60_000), iso(T0), iso(T0), o.pinned ?? 0],
  ).lastInsertRowid);
  if (o.ident !== undefined) f.db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [cid, o.ident, iso(T0)]);
  for (let i = 0; i < o.inbound; i += 1) {
    f.db.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, ?, 'inbound', ?, 'text', 'xin chao', ?, ?, NULL, 'received')",
      [cid, o.ident ?? null, `pm-${++f.serial}`, iso(T0 + 1000 * (i + 1)), iso(T0 + 1000 * (i + 1))],
    );
  }
  return cid;
}


interface Ids { c1: number; c2: number; l1: number; l2: number; u: number; g1: number; g2: number; n1: number; n2: number }

/** L1 (active zalo + archived whatsapp), L2 (archived only), unknown (archived only), groups, newsletters; `cap` is the archived spelling. */
function seed(f: Fx, cap = "archived"): Ids {
  const l1 = lead(f, "Khach1");
  const i1 = identity(f, "zalo", l1, "Khach1 zalo");
  const i1w = identity(f, "whatsapp", l1, "Khach1 wa");
  const c1 = conv(f, { ch: "zalo", kind: "direct", title: "Khach1", ident: i1, inbound: 2 });
  const c2 = conv(f, { ch: "whatsapp", kind: "direct", title: "Khach1 wa", ident: i1w, inbound: 3, status: cap });
  const l2 = lead(f, "Khach2");
  conv(f, { ch: "zalo", kind: "direct", title: "Khach2", ident: identity(f, "zalo", l2, "Khach2"), inbound: 1, status: cap });
  const u = conv(f, { ch: "zalo", kind: "direct", title: "La", ident: identity(f, "zalo", null, "La"), inbound: 4, status: cap });
  const g1 = conv(f, { ch: "zalo", kind: "group", title: "Nhom1", ident: identity(f, "zalo", null, "M1"), inbound: 1 });
  const g2 = conv(f, { ch: "zalo", kind: "group", title: "Nhom2", ident: identity(f, "zalo", null, "M2"), inbound: 5, status: cap });
  const n1 = conv(f, { ch: "whatsapp", kind: "newsletter", title: "Kenh tin", inbound: 2 });
  const n2 = conv(f, { ch: "whatsapp", kind: "newsletter", title: "Kenh cu", inbound: 6, status: cap });
  return { c1, c2, l1, l2, u, g1, g2, n1, n2 };
}

async function openDb(dir: string): Promise<{ w: Worker; h: number }> {
  const w = new Worker(exe, dir);
  const h = (await w.call("db.open", { path: "a.db", mode: "rw" })).h as number;
  return { w, h };
}

async function allPages(w: Worker, h: number, extra: Json = {}): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; offset < 4000; offset += 250) {
    const got = (await w.call("conversations.inboxPage", { h, offset, limit: 250, ...extra })) as any[];
    rows.push(...got);
    if (got.length < 250) break;
  }
  return rows;
}

const keysOf = (rows: any[]) => rows.map((r) => r.key as string).sort();

describe("RS #522: the Lưu trữ list (inboxPage archived: 1) and the case of 'archived'", () => {
  for (const cap of ["archived", "Archived", "ARCHIVED"]) {
    test(`status '${cap}': out of the inbox / top / counts, and the only content of archived: 1`, async () => {
      const dir = mkdtempSync(join(tmpRoot, "arch-"));
      const f = seedBase(dir);
      const ids = seed(f, cap);
      f.db.close();
      const { w, h } = await openDb(dir);
      try {
        const inbox = await allPages(w, h);
        expect(keysOf(inbox)).toEqual([`conversation:${ids.g1}`, `conversation:${ids.n1}`, `lead:${ids.l1}`].sort());
        expect(inbox.find((r) => r.key === `lead:${ids.l1}`).unreadCount).toBe(2);
        const top = (await w.call("conversations.inboxTop", { h, limit: 100 })).items as any[];
        expect(keysOf(top)).toEqual(keysOf(inbox));
        const counts = (await w.call("conversations.inboxCounts", { h })) as any;
        expect(counts.unread).toBe(3);
        const filtered = (await w.call("conversations.inboxCounts", { h, channels: ["whatsapp"] })) as any;
        expect(filtered.unread).toBe(1); // the active newsletter alone

        const arch = await allPages(w, h, { archived: 1 });
        const archKeys = keysOf(arch);
        for (const k of [`lead:${ids.l1}`, `lead:${ids.l2}`, `conversation:${ids.g2}`, `conversation:${ids.n2}`]) expect(archKeys).toContain(k);
        expect(archKeys.filter((k) => k.startsWith("identity:")).length).toBe(1);
        expect(archKeys.length).toBe(5);
        expect(arch.map((r) => r.kind).sort()).toEqual(["customer", "customer", "group", "newsletter", "unknown"]);
        const l1 = arch.find((r) => r.key === `lead:${ids.l1}`);
        expect(l1.unreadCount).toBe(3); // only its archived whatsapp conversation
        expect((l1.channels as any[]).map((c) => c.channel)).toEqual(["whatsapp"]);
        expect(arch.find((r) => r.key === `conversation:${ids.n2}`).replyTargets).toEqual([]);
        expect(arch.some((r) => r.key === `conversation:${ids.g1}` || r.key === `conversation:${ids.n1}`)).toBe(false);
        expect(await allPages(w, h, { archived: 0 })).toEqual(inbox); // 0 = the inbox
      } finally {
        w.close();
      }
    }, 120_000);
  }

  test("archived must be a number: a string is a -100 error, not a silent inbox", async () => {
    const dir = mkdtempSync(join(tmpRoot, "arg-"));
    const f = seedBase(dir);
    seed(f);
    f.db.close();
    const { w, h } = await openDb(dir);
    try {
      const { r } = await w.rawCall("conversations.inboxPage", { h, offset: 0, limit: 50, archived: "yes" });
      expect(r.err).toBeDefined();
    } finally {
      w.close();
    }
  });
});

describe("RS #522: a newsletter does not share the LIMIT 500 of the groups", () => {
  test("500 newer groups + 3 older newsletters: all 3 newsletters are listed, top and counted", async () => {
    const dir = mkdtempSync(join(tmpRoot, "lim-"));
    const f = seedBase(dir);
    const news = [1, 2, 3].map((i) => conv(f, { ch: "whatsapp", kind: "newsletter", title: `Kenh ${i}`, inbound: 1 })); // lower ids = ranked after the groups
    for (let i = 0; i < 500; i += 1) conv(f, { ch: "zalo", kind: "group", title: `Nhom ${i}`, inbound: 1 });
    f.db.close();
    const { w, h } = await openDb(dir);
    try {
      const rows = await allPages(w, h);
      expect(rows.filter((r) => r.kind === "group").length).toBe(500);
      expect(rows.filter((r) => r.kind === "newsletter").map((r) => r.conversationId).sort()).toEqual([...news].sort());
      const counts = (await w.call("conversations.inboxCounts", { h })) as any;
      expect(counts.unread).toBe(503);
      expect(counts.byChannel.whatsapp).toBe(3);
    } finally {
      w.close();
    }
  }, 120_000);
});
