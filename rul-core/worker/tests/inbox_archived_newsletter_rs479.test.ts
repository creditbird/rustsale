/**
 * RS #479 PR B (Refs #478) — `status = 'archived'` and `kind = 'newsletter'` in the inbox SQL
 * (`conversations.inboxPage`, `conversations.inboxTop`, `conversations.inboxCounts` with and without `channels`).
 *
 *  - Archived: a conversation with `channel_conversations.status = 'archived'` is out of the list, the badges, the unread and
 *    the counts; a customer / identity whose conversations are ALL archived has no row; a mixed customer keeps its active ones.
 *  - Newsletter (Alice #519 N1): a row `kind: 'newsletter'` with a channel badge and an unread count, `replyTargets: []`;
 *    it counts toward `unread` / `byChannel` but NOT toward `waiting` (it cannot be replied to).
 *  - A DB without archived / newsletter rows answers exactly as before (the fuzz `fuzz-inbox-counts-vs-master.ts` pins that).
 *
 * Real binary E2E on a temp SQLite DB under /tmp — never a real user database.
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
  tmpRoot = mkdtempSync(join(tmpdir(), "rs479b-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs479b-build-"));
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

interface Ids { c1: number; c2: number; c4: number; g1: number; g2: number; n1: number; n2: number; l1: number; l2: number }

/** Customers L1 (active zalo + archived whatsapp), L2 (archived only), an unknown identity (archived only), groups, newsletters. */
function seedScenario(f: Fx, withNewsletter: boolean, withArchived: boolean): Ids {
  const l1 = lead(f, "Khach1");
  const i1 = identity(f, "zalo", l1, "Khach1 zalo");
  const i1w = identity(f, "whatsapp", l1, "Khach1 wa");
  const c1 = conv(f, { ch: "zalo", kind: "direct", title: "Khach1", ident: i1, inbound: 2 });
  const c2 = withArchived ? conv(f, { ch: "whatsapp", kind: "direct", title: "Khach1 wa", ident: i1w, inbound: 3, status: "archived" }) : 0;
  const l2 = lead(f, "Khach2");
  const i2 = identity(f, "zalo", l2, "Khach2");
  if (withArchived) conv(f, { ch: "zalo", kind: "direct", title: "Khach2", ident: i2, inbound: 1, status: "archived" });
  else conv(f, { ch: "zalo", kind: "direct", title: "Khach2", ident: i2, inbound: 0 });
  const u = identity(f, "zalo", null, "La");
  const c4 = withArchived ? conv(f, { ch: "zalo", kind: "direct", title: "La", ident: u, inbound: 4, status: "archived" }) : 0;
  const g1 = conv(f, { ch: "zalo", kind: "group", title: "Nhom1", ident: identity(f, "zalo", null, "M1"), inbound: 1 });
  const g2 = withArchived ? conv(f, { ch: "zalo", kind: "group", title: "Nhom2", ident: identity(f, "zalo", null, "M2"), inbound: 5, status: "archived" }) : 0;
  // newsletters have NO participants / identities (#519)
  const n1 = withNewsletter ? conv(f, { ch: "whatsapp", kind: "newsletter", title: "Kenh tin", inbound: 2 }) : 0;
  const n2 = withNewsletter && withArchived ? conv(f, { ch: "whatsapp", kind: "newsletter", title: "Kenh cu", inbound: 6, status: "archived" }) : 0;
  return { c1, c2, c4, g1, g2, n1, n2, l1, l2 };
}

async function openDb(dir: string): Promise<{ w: Worker; h: number }> {
  const w = new Worker(exe, dir);
  const h = (await w.call("db.open", { path: "a.db", mode: "rw" })).h as number;
  return { w, h };
}

async function allPages(w: Worker, h: number): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; offset < 4000; offset += 250) {
    const got = (await w.call("conversations.inboxPage", { h, offset, limit: 250 })) as any[];
    rows.push(...got);
    if (got.length < 250) break;
  }
  return rows;
}

describe("RS #479 PR B: archived + newsletter in the inbox SQL", () => {
  let dir = "";
  let ids: Ids;
  let w: Worker;
  let h = 0;
  let rows: any[] = [];
  let top: any[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpRoot, "full-"));
    const f = seedBase(dir);
    ids = seedScenario(f, true, true);
    f.db.run("ANALYZE");
    f.db.close();
    ({ w, h } = await openDb(dir));
    rows = await allPages(w, h);
    top = (await w.call("conversations.inboxTop", { h, limit: 100 })).items as any[];
  }, 120_000);
  afterAll(() => w?.close());

  const byKey = (list: any[], key: string) => list.find((x) => x.key === key);

  test("inboxPage: archived conversations make no row; a mixed customer keeps only its active conversation", () => {
    const keys = rows.map((x) => x.key);
    expect(keys).toContain(`lead:${ids.l1}`);
    expect(keys).toContain(`conversation:${ids.g1}`);
    expect(keys).not.toContain(`conversation:${ids.g2}`);
    expect(keys.some((k) => k.startsWith(`lead:${ids.l2}`))).toBe(false); // all archived -> no row
    expect(rows.some((x) => x.kind === "unknown")).toBe(false); // the only unknown identity is archived
    const l1 = byKey(rows, `lead:${ids.l1}`);
    expect(l1.unreadCount).toBe(2); // the archived whatsapp conversation's 3 unread are not counted
    expect((l1.channels as any[]).map((c) => c.channel)).toEqual(["zalo"]);
    expect(JSON.stringify(l1.replyTargets)).not.toContain(`"conversationId":${ids.c2}`);
  });

  test("inboxPage: a newsletter is a row of kind 'newsletter' with a badge, an unread count and no reply targets", () => {
    const n = byKey(rows, `conversation:${ids.n1}`);
    expect(n).toBeDefined();
    expect(n.kind).toBe("newsletter");
    expect(n.replyTargets).toEqual([]);
    expect(n.unreadCount).toBe(2);
    expect(n.conversationId).toBe(ids.n1); // the host reads the timeline of a newsletter by this id (no reply target)
    expect((n.channels as any[]).map((c) => [c.channel, c.unreadCount, c.messageCount])).toEqual([["whatsapp", 2, 2]]);
    expect(byKey(rows, `conversation:${ids.n2}`)).toBeUndefined(); // archived newsletter
    expect(byKey(rows, `conversation:${ids.g1}`).kind).toBe("group"); // a group stays a group
  });

  test("inboxTop (daemon / MCP inbox_unread source) agrees: no archived rows, newsletter present with kind", () => {
    const keys = top.map((x) => x.key);
    expect(keys).not.toContain(`conversation:${ids.g2}`);
    expect(keys).not.toContain(`conversation:${ids.n2}`);
    expect(keys.some((k) => k.startsWith(`lead:${ids.l2}`))).toBe(false);
    const n = byKey(top, `conversation:${ids.n1}`);
    expect(n?.kind).toBe("newsletter");
    expect(n?.replyTargets).toEqual([]);
    expect(byKey(top, `lead:${ids.l1}`)?.unreadCount).toBe(2);
    // the same unread rows as inboxPage
    const unreadOf = (l: any[]) => l.filter((x) => x.unreadCount > 0).map((x) => x.key).sort();
    expect(unreadOf(top)).toEqual(unreadOf(rows));
  });

  test("inboxCounts: unread = rows with unread; archived out; newsletter in unread / byChannel but not in waiting", async () => {
    const got = (await w.call("conversations.inboxCounts", { h })) as any;
    expect(got.unread).toBe(rows.filter((x) => x.unreadCount > 0).length);
    expect(got.unread).toBe(3); // L1, G1, N1
    expect(got.byChannel.whatsapp).toBe(1); // only the newsletter; L1's archived whatsapp conversation is out
    expect(got.byChannel.zalo).toBe(2); // L1, G1
    expect(JSON.stringify(got.present)).not.toContain(`conversation:${ids.g2}`);
  });

  test("the host twin (`inboxCounts` over the same rows) equals the worker, newsletter and archived included", async () => {
    for (const channels of [undefined, ["whatsapp"], ["zalo"], ["zalo", "whatsapp"]] as const) {
      const got = (await w.call("conversations.inboxCounts", channels ? { h, channels } : { h })) as any;
      const want = inboxCounts(rows as InboxRow[], undefined, channels as any);
      expect({ unread: got.unread, waiting: got.waiting, byChannel: got.byChannel }).toEqual({ unread: want.unread, waiting: want.waiting, byChannel: want.byChannel });
    }
  });

  test("inboxCounts with `channels`: the filtered path hides archived and keeps the newsletter in the platform", async () => {
    const wa = (await w.call("conversations.inboxCounts", { h, channels: ["whatsapp"] })) as any;
    expect(wa.filtered).toBe(1);
    expect(wa.unread).toBe(1); // the newsletter alone
    expect(wa.waiting).toBe(0);
    const za = (await w.call("conversations.inboxCounts", { h, channels: ["zalo"] })) as any;
    expect(za.unread).toBe(2); // L1 + G1, not the archived G2 / unknown / L2
  });
});

describe("RS #479 PR B: the newsletter never counts as waiting; no archived/newsletter rows = unchanged", () => {
  async function counts(withNewsletter: boolean, withArchived: boolean) {
    const dir = mkdtempSync(join(tmpRoot, "cmp-"));
    const f = seedBase(dir);
    seedScenario(f, withNewsletter, withArchived);
    f.db.run("ANALYZE");
    f.db.close();
    const { w, h } = await openDb(dir);
    try {
      return {
        c: (await w.call("conversations.inboxCounts", { h })) as any,
        cf: (await w.call("conversations.inboxCounts", { h, channels: ["whatsapp", "zalo"] })) as any,
        page: await allPages(w, h),
      };
    } finally {
      w.close();
    }
  }

  test("adding an unread newsletter raises unread by 1 and leaves waiting untouched (normal and filtered path)", async () => {
    const without = await counts(false, false);
    const withN = await counts(true, false);
    expect(withN.c.unread).toBe(without.c.unread + 1);
    expect(withN.c.waiting).toBe(without.c.waiting);
    expect(withN.cf.unread).toBe(without.cf.unread + 1);
    expect(withN.cf.waiting).toBe(without.cf.waiting);
    expect(withN.c.byChannel.whatsapp).toBe((without.c.byChannel.whatsapp ?? 0) + 1);
  });

  test("an archived conversation changes nothing against a DB where it simply does not exist (rows, unread, waiting)", async () => {
    // withArchived=false replaces each archived conversation by an unread-free active one for L2 only: compare the rest
    const a = await counts(false, true);
    const b = await counts(false, false);
    expect(a.c.unread).toBe(b.c.unread); // archived unread (3 + 1 + 4 + 5) must not show
    expect(a.c.waiting).toBe(b.c.waiting);
    expect(a.cf.unread).toBe(b.cf.unread);
    const unread = (l: any[]) => l.filter((x) => x.unreadCount > 0).map((x) => [x.kind, x.unreadCount]).sort().join("|");
    expect(unread(a.page)).toBe(unread(b.page));
  });

  test("a DB with no archived / newsletter rows: the page has only customer/unknown/group and the old counts shape", async () => {
    const plain = await counts(false, false);
    expect(plain.page.every((x) => ["customer", "unknown", "group"].includes(x.kind))).toBe(true);
    expect(Object.keys(plain.c).sort()).toEqual(["byChannel", "present", "unread", "waiting"]);
  });
});
