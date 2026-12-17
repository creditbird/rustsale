/**
 * RS-V4 #401 (parent #398, M2): avatar data of the Rul core (`rustsale-rul-worker`).
 * `conversations.inboxPage` and `conversations.inboxTop` return a normalised 1:1 `avatarUrl`
 * (empty/blank -> null, with a fallback to the direct conversation avatar), a group `avatarUrl`,
 * `memberAvatars` (<= 4 active members) + `memberCount`, and pass the `telegram` channel through.
 * The three timelines return `senderAvatarUrl` as null (never "") when the sender has no avatar.
 *
 * Runs the real worker built by `scripts/v4/build-rul-worker.sh` against a temp SQLite file:
 *   bun test rul-core/worker/tests/avatars.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const NOW = "2026-12-17T01:00:00.000Z";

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
  async call(op: string, args: Json = {}): Promise<Json> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const r = JSON.parse(await this.line());
    expect(r.id).toBe(id);
    if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
    return r.ok;
  }
  close() {
    try { (this.proc.stdin as any).end(); } catch { /* already closed */ }
    this.proc.kill();
  }
}

let dir = "";
let worker: Worker;
let db: Database;
let h = 0;
const ids: Record<string, number> = {};

function run(sql: string, ...p: unknown[]): number {
  return Number(db.run(sql, p as never[]).lastInsertRowid);
}
function identity(key: string, o: { lead?: number | null; acct: number; name?: string | null; avatar?: string | null; channel?: string }): number {
  const id = run(
    "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES (?, ?, ?, 'uid', ?, ?, ?, ?, ?)",
    o.lead ?? null, o.channel ?? "zalo", o.acct, `ext-${key}`, o.name ?? key, o.avatar ?? null, NOW, NOW,
  );
  ids[key] = id;
  return id;
}
function conv(key: string, o: { acct: number; kind: "direct" | "group"; title?: string | null; avatar?: string | null; at?: string }): number {
  const id = run(
    "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, last_message_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    o.acct, `thr-${key}`, o.kind, o.title ?? key, o.avatar ?? null, o.at ?? NOW, NOW, NOW,
  );
  ids[key] = id;
  return id;
}
function member(c: number, i: number, role = "member", left: string | null = null) {
  db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at, left_at) VALUES (?, ?, ?, ?, ?)", [c, i, role, NOW, left]);
}
function message(c: number, sender: number | null, text: string, at: string): number {
  return run(
    "INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'text', ?, ?, ?)",
    c, sender, text, at, at,
  );
}
function lead(name: string): number {
  return run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, '', 'New', ?, '', '', '')", name, NOW);
}

beforeAll(async () => {
  const exe = (await Bun.$`${BUILD_SCRIPT} ${mkdtempSync(join(tmpdir(), "rs-avatar-build-"))}`.text()).trim().split("\n").pop()!;
  dir = mkdtempSync(join(tmpdir(), "rs-avatar-"));
  worker = new Worker(exe, dir);
  h = (await worker.call("db.open", { path: "m2.db" })).h;
  db = new Database(join(dir, "m2.db"));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA ignore_check_constraints = ON"); // `telegram` is not in the schema CHECK yet: the op must still pass it through

  const zalo = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES ('zalo', 'acc-z', 'Shop Zalo', ?, ?)", NOW, NOW);
  const tg = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES ('telegram', 'acc-t', 'Shop Telegram', ?, ?)", NOW, NOW);
  ids.zalo = zalo;
  ids.tg = tg;

  // 1:1 customers
  const a = lead("Khach A");
  ids.leadA = a;
  const a1 = identity("a1", { lead: a, acct: zalo, avatar: "   " }); // blank -> skipped
  const a2 = identity("a2", { lead: a, acct: zalo, avatar: "https://pps.whatsapp.net/a.jpg" });
  const ca = conv("directA", { acct: zalo, kind: "direct", at: "2026-12-17T02:00:00.000Z" });
  member(ca, a1);
  member(ca, a2);
  message(ca, a2, "xin chao", "2026-12-17T02:00:00.000Z");

  const b = lead("Khach B"); // identity avatar empty -> falls back to the direct conversation avatar
  ids.leadB = b;
  const b1 = identity("b1", { lead: b, acct: zalo, avatar: "" });
  const cb = conv("directB", { acct: zalo, kind: "direct", avatar: " https://s120.zadn.vn/b.jpg ", at: "2026-12-17T03:00:00.000Z" });
  member(cb, b1);
  message(cb, b1, "hi", "2026-12-17T03:00:00.000Z");

  const c = lead("Khach C"); // no avatar anywhere -> null
  ids.leadC = c;
  const c1 = identity("c1", { lead: c, acct: zalo, avatar: null });
  const cc = conv("directC", { acct: zalo, kind: "direct", avatar: "  ", at: "2026-12-17T04:00:00.000Z" });
  member(cc, c1);
  message(cc, c1, "yo", "2026-12-17T04:00:00.000Z");

  // unknown identities
  const u1 = identity("u1", { acct: zalo, name: "Unknown One", avatar: "" });
  const cu1 = conv("directU1", { acct: zalo, kind: "direct", avatar: "https://s120.zadn.vn/u1.jpg", at: "2026-12-17T05:00:00.000Z" });
  member(cu1, u1);
  message(cu1, u1, "u1 hi", "2026-12-17T05:00:00.000Z");
  const u2 = identity("u2", { acct: zalo, name: "Unknown Two", avatar: "https://s120.zadn.vn/u2.jpg" });
  const cu2 = conv("directU2", { acct: zalo, kind: "direct", at: "2026-12-17T06:00:00.000Z" });
  member(cu2, u2);
  message(cu2, u2, "u2 hi", "2026-12-17T06:00:00.000Z");
  const u3 = identity("u3", { acct: zalo, name: "Unknown Three", avatar: "  " });
  const cu3 = conv("directU3", { acct: zalo, kind: "direct", at: "2026-12-17T06:30:00.000Z" });
  member(cu3, u3);
  message(cu3, u3, "u3 hi", "2026-12-17T06:30:00.000Z");

  // Telegram 1:1 (its own account)
  const t = lead("Khach Telegram");
  ids.leadT = t;
  const t1 = identity("t1", { lead: t, acct: tg, channel: "telegram", avatar: "https://cdn1.telesco.pe/t.jpg" });
  const ct = conv("directT", { acct: tg, kind: "direct", at: "2026-12-17T07:00:00.000Z" });
  member(ct, t1);
  message(ct, t1, "tg hi", "2026-12-17T07:00:00.000Z");

  // Group with 7 members (1 left), 2 with an avatar, 1 admin without
  const g = conv("group1", { acct: zalo, kind: "group", title: "Nhom Test", avatar: "  ", at: "2026-12-17T08:00:00.000Z" });
  const gm = [
    identity("g_noav_z", { acct: zalo, name: "Zed", avatar: null }),
    identity("g_blank", { acct: zalo, name: "Blank", avatar: "  " }),
    identity("g_av_b", { acct: zalo, name: "Bao", avatar: "https://s120.zadn.vn/bao.jpg" }),
    identity("g_av_a", { acct: zalo, name: "An", avatar: "https://s120.zadn.vn/an.jpg" }),
    identity("g_admin", { acct: zalo, name: "Chu", avatar: null }),
    identity("g_noav_m", { acct: zalo, name: "Minh", avatar: "" }),
    identity("g_left", { acct: zalo, name: "Left", avatar: "https://s120.zadn.vn/left.jpg" }),
  ];
  gm.forEach((i, n) => member(g, i, n === 4 ? "admin" : "member", n === 6 ? NOW : null));
  message(g, gm[2], "group msg", "2026-12-17T08:00:00.000Z");

  const g2 = conv("group2", { acct: zalo, kind: "group", title: "Nhom Nho", avatar: "https://s120.zadn.vn/group2.jpg", at: "2026-12-17T09:00:00.000Z" });
  const solo = identity("g2_solo", { acct: zalo, name: "Solo", avatar: null });
  member(g2, solo);
  message(g2, solo, "g2 msg", "2026-12-17T09:00:00.000Z");
});

afterAll(() => {
  try { worker?.close(); } catch { /* ignore */ }
  try { db?.close(); } catch { /* ignore */ }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function inboxes(): Promise<Record<string, Json[]>> {
  const page = (await worker.call("conversations.inboxPage", { h, limit: 100 })) as Json[];
  const top = (await worker.call("conversations.inboxTop", { h, limit: 100 })).items as Json[];
  return { page, top };
}
const byKey = (items: Json[], key: string) => items.find((i) => i.key === key)!;

describe("inboxPage + inboxTop avatars", () => {
  for (const op of ["page", "top"]) {
    describe(op, () => {
      test("customer avatarUrl skips blank identity avatars and falls back to the direct conversation avatar", async () => {
        const items = (await inboxes())[op];
        expect(byKey(items, `lead:${ids.leadA}`).avatarUrl).toBe("https://pps.whatsapp.net/a.jpg");
        expect(byKey(items, `lead:${ids.leadB}`).avatarUrl).toBe("https://s120.zadn.vn/b.jpg");
        expect(byKey(items, `lead:${ids.leadC}`).avatarUrl).toBeNull();
        expect(byKey(items, `lead:${ids.leadT}`).avatarUrl).toBe("https://cdn1.telesco.pe/t.jpg");
      });

      test("unknown identity avatarUrl is normalised and falls back to its direct conversation avatar", async () => {
        const items = (await inboxes())[op];
        expect(byKey(items, `identity:${ids.u1}`).avatarUrl).toBe("https://s120.zadn.vn/u1.jpg");
        expect(byKey(items, `identity:${ids.u2}`).avatarUrl).toBe("https://s120.zadn.vn/u2.jpg");
        expect(byKey(items, `identity:${ids.u3}`).avatarUrl).toBeNull();
      });

      test("group: blank avatar is null, memberAvatars has at most 4 active members (avatars first, then admin, then name), memberCount counts active members", async () => {
        const items = (await inboxes())[op];
        const g = byKey(items, `conversation:${ids.group1}`);
        expect(g.kind).toBe("group");
        expect(g.avatarUrl).toBeNull();
        expect(g.memberCount).toBe(6);
        expect(g.participantCount).toBe(6);
        expect(g.memberAvatars).toEqual([
          { displayName: "An", avatarUrl: "https://s120.zadn.vn/an.jpg" },
          { displayName: "Bao", avatarUrl: "https://s120.zadn.vn/bao.jpg" },
          { displayName: "Chu", avatarUrl: null },
          { displayName: "Blank", avatarUrl: null },
        ]);
        // the old fields stay as they were
        expect(g.participants).toHaveLength(5);
        expect(Object.keys(g.participants[0]).sort()).toEqual(["avatarUrl", "displayName", "externalId", "identityId", "participantRole"]);

        const g2 = byKey(items, `conversation:${ids.group2}`);
        expect(g2.avatarUrl).toBe("https://s120.zadn.vn/group2.jpg");
        expect(g2.memberCount).toBe(1);
        expect(g2.memberAvatars).toEqual([{ displayName: "Solo", avatarUrl: null }]);
      });

      test("the telegram channel is passed through, not turned into zalo", async () => {
        const items = (await inboxes())[op];
        const t = byKey(items, `lead:${ids.leadT}`);
        expect(t.replyTargets.map((r: Json) => r.channel)).toEqual(["telegram"]);
        expect(t.channels.map((r: Json) => r.channel)).toEqual(["telegram"]);
        const z = byKey(items, `lead:${ids.leadA}`);
        expect(z.replyTargets.map((r: Json) => r.channel)).toEqual(["zalo"]);
      });
    });
  }

  test("inboxPage and inboxTop agree on every avatar field", async () => {
    const { page, top } = await inboxes();
    const pick = (i: Json) => [i.key, i.avatarUrl, i.memberAvatars ?? null, i.memberCount ?? null];
    const sorted = (a: Json[]) => a.map(pick).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(sorted(top)).toEqual(sorted(page));
  });
});

describe("timelines: senderAvatarUrl is null, never an empty string", () => {
  test("conversations.timeline", async () => {
    const r = await worker.call("conversations.timeline", { h, conversationId: ids.directA });
    expect(r.items.map((m: Json) => m.senderAvatarUrl)).toEqual(["https://pps.whatsapp.net/a.jpg"]);
    const blank = await worker.call("conversations.timeline", { h, conversationId: ids.directB });
    expect(blank.items.map((m: Json) => m.senderAvatarUrl)).toEqual([null]);
    const spaces = await worker.call("conversations.timeline", { h, conversationId: ids.directU3 });
    expect(spaces.items.map((m: Json) => m.senderAvatarUrl)).toEqual([null]);
  });

  test("conversationActions.identityTimeline", async () => {
    const withAv = await worker.call("conversationActions.identityTimeline", { h, identityId: ids.u2 });
    expect(withAv.items.map((m: Json) => m.senderAvatarUrl)).toEqual(["https://s120.zadn.vn/u2.jpg"]);
    const blank = await worker.call("conversationActions.identityTimeline", { h, identityId: ids.u3 });
    expect(blank.items.map((m: Json) => m.senderAvatarUrl)).toEqual([null]);
  });

  test("conversationActions.contactTimeline", async () => {
    const withAv = await worker.call("conversationActions.contactTimeline", { h, leadId: ids.leadA, channels: ["zalo"] });
    expect(withAv.items.map((m: Json) => m.senderAvatarUrl)).toEqual(["https://pps.whatsapp.net/a.jpg"]);
    const blank = await worker.call("conversationActions.contactTimeline", { h, leadId: ids.leadB, channels: ["zalo"] });
    expect(blank.items.map((m: Json) => m.senderAvatarUrl)).toEqual([null]);
  });
});
