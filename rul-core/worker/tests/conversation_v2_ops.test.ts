/**
 * RS-V4 #426 (RSale 0.1.0-21) — Track 2 Real Binary E2E Test Suite (`rustsale-rul-worker`).
 *
 * Tests against the real compiled ELF binary built by `scripts/v4/build-rul-worker.sh` using ONLY temp SQLite
 * databases under /tmp (never touches any real user database):
 *   1. Idempotent channel_conversations migration (5 columns added on old DB + reopen idempotency).
 *   2. 0.1.0-20 self-healing on db.open (rw): numeric ms provider_timestamp/last_message_at -> ISO-8601 UTC
 *      without touching existing ISO timestamps, outbound sent_at backfill, outbound received->sent fix,
 *      orphan outbound duplicate dedup within 60s, timeline order, and 2nd-open idempotency.
 *   3. Pin/unpin + sort order in inboxTop and inboxPage across all 4 channels (zalo, whatsapp, messenger, email)
 *      and all 3 kinds (customer, unknown, group).
 *   4. Mute/unmute + expired mutedUntil automatically returning isMuted=false, mutedUntil=null.
 *   5. markUnread + markRead including outbound-last conversations (is_manual_unread=1 -> unreadCount=1 -> 0).
 *   6. batchDeleteConversations (Direct/Unknown/Group/Multi-channel Lead in 1 tx + paths + tombstones + atomic rollback),
 *      batchMarkRead, and batchSetPinned.
 *   7. sharedMedia (media, file, link) with pagination (limit/offset/hasMore/nextOffset), multi-channel conversationIds,
 *      recalled/removed message exclusion, sticker exclusion, and URL extraction from content_json & text_content.
 *   8. Timelines (timeline, contactTimeline, identityTimeline): real reaction actors, includesMe for both 'self' and
 *      self_external_id, providerMessageId, rawMsgType, actions.react (false for calls/system/recalled/no-pmid),
 *      actions.recall (true only for active outbound with pmid).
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
  async rawCall(op: string, args: Json = {}): Promise<Json> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const r = JSON.parse(await this.line());
    expect(r.id).toBe(id);
    return r;
  }
  async call(op: string, args: Json = {}): Promise<any> {
    const r = await this.rawCall(op, args);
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
  tmpRoot = mkdtempSync(join(tmpdir(), "rs426-v2-"));
  if (process.env.RUSTSALE_WORKER_BIN && existsSync(process.env.RUSTSALE_WORKER_BIN)) {
    exe = process.env.RUSTSALE_WORKER_BIN;
    return;
  }
  buildDir = mkdtempSync(join(tmpdir(), "rs426-v2-build-"));
  exe = (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
}, 300_000);

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

function createOldDbWithout5Cols(path: string): Database {
  const db = new Database(path, { create: true });
  const schema = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of schema.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  // Emulate pre-0.1.0-21 DB missing the 5 new columns on channel_conversations
  db.exec("ALTER TABLE channel_conversations DROP COLUMN is_pinned");
  db.exec("ALTER TABLE channel_conversations DROP COLUMN pinned_at");
  db.exec("ALTER TABLE channel_conversations DROP COLUMN is_muted");
  db.exec("ALTER TABLE channel_conversations DROP COLUMN muted_until");
  db.exec("ALTER TABLE channel_conversations DROP COLUMN is_manual_unread");
  return db;
}

describe("1. Idempotent migrations & 0.1.0-20 self-healing on db.open", () => {
  test("old DB missing 5 columns migrates cleanly and reopens idempotently without error", async () => {
    const dir = mkdtempSync(join(tmpRoot, "mig-"));
    const dbPath = join(dir, "old.db");
    const pre = createOldDbWithout5Cols(dbPath);
    const colsBefore = (pre.query("PRAGMA table_info(channel_conversations)").all() as any[]).map((c) => c.name);
    expect(colsBefore).not.toContain("is_pinned");
    expect(colsBefore).not.toContain("is_manual_unread");
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h1 = (await w.call("db.open", { path: "old.db", mode: "rw" })).h;
      const db1 = new Database(dbPath, { readonly: true });
      const colsAfter = (db1.query("PRAGMA table_info(channel_conversations)").all() as any[]).map((c) => c.name);
      db1.close();
      for (const col of ["is_pinned", "pinned_at", "is_muted", "muted_until", "is_manual_unread"]) {
        expect(colsAfter).toContain(col);
      }
      await w.call("db.close", { h: h1 });

      // Second open must be 100% idempotent (0 errors)
      const h2 = (await w.call("db.open", { path: "old.db", mode: "rw" })).h;
      expect(h2).toBeGreaterThan(0);
      await w.call("db.close", { h: h2 });
    } finally {
      w.close();
    }
  });

  test("0.1.0-20 self-healing normalizes numeric ms timestamps, fixes outbound status/sent_at, deduplicates orphan outbound, preserves ISO timestamps, and is 2x idempotent", async () => {
    const dir = mkdtempSync(join(tmpRoot, "heal-"));
    const dbPath = join(dir, "legacy20.db");
    const pre = createOldDbWithout5Cols(dbPath);
    const NOW = "2026-12-17T15:00:00.000Z";
    const acct = Number(
      pre.run(
        "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('zalo', 'z-heal', 'Shop', 'self-z', ?, ?)",
        [NOW, NOW],
      ).lastInsertRowid,
    );
    const ident = Number(
      pre.run(
        "INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES ('zalo', ?, 'zalo_uid', 'u-1', 'Khach', ?, ?)",
        [acct, NOW, NOW],
      ).lastInsertRowid,
    );
    const conv = Number(
      pre.run(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 'thr-heal', 'direct', 'Khach', '1797523399999', ?, ?)",
        [acct, NOW, NOW],
      ).lastInsertRowid,
    );
    pre.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [conv, ident, NOW]);

    // (b) desktop outbound ISO timestamp: 2026-12-17T15:43:54Z (earliest of the three!)
    pre.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', 'mid_desk', 'text', 'Tin desktop cu', '2026-12-17T15:43:54Z', '2026-12-17T15:43:54Z', '2026-12-17T15:43:54Z', 'sent')",
      [conv],
    );
    // (a) inbound with numeric ms timestamp: 1797523314823 -> 2026-12-17T16:01:54.823Z (middle!)
    pre.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'mid_in', 'text', 'Tin khach den', '1797523314823', '2026-12-17T16:01:55Z', 'received')",
      [conv, ident],
    );
    // (d) duplicate outbound pair within 10s: orphan (provider_message_id NULL) + real ('mid_real')
    pre.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', NULL, 'text', 'Chao ban nhe', '2026-12-17T16:02:00.000Z', '2026-12-17T16:02:00.000Z', NULL, 'sent')",
      [conv],
    );
    pre.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', 'mid_real', 'text', 'Chao ban nhe', '2026-12-17T16:02:08.000Z', '2026-12-17T16:02:08.000Z', '2026-12-17T16:02:08.000Z', 'sent')",
      [conv],
    );
    // (c) phone outbound numeric ms: 1797523399999 -> 2026-12-17T16:03:19.999Z (newest!), wrong status='received' & sent_at=NULL
    pre.run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', 'mid_phone', 'text', 'Tin dien thoai moi nhat', '1797523399999', '2026-12-17T16:03:20Z', NULL, 'received')",
      [conv],
    );
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h1 = (await w.call("db.open", { path: "legacy20.db", mode: "rw" })).h;

      // Inspect healed DB directly
      const chk = new Database(dbPath, { readonly: true });
      const rows = chk.query("SELECT provider_message_id, direction, text_content, provider_timestamp, sent_at, status FROM messages ORDER BY COALESCE(provider_timestamp, ingested_at) ASC, id ASC").all() as any[];
      const convRow = chk.query("SELECT last_message_at FROM channel_conversations WHERE id = ?").get(conv) as any;
      chk.close();

      expect(rows).toHaveLength(4); // orphan duplicate removed!
      expect(rows.map((r) => r.provider_message_id)).toEqual(["mid_desk", "mid_in", "mid_real", "mid_phone"]);
      for (const r of rows) {
        expect(String(r.provider_timestamp).startsWith("2026-12-17T")).toBe(true);
      }
      // Desktop ISO timestamp must stay intact (not corrupted to 1970!)
      expect(rows[0].provider_timestamp).toBe("2026-12-17T15:43:54Z");
      // Numeric ms converted to exact ISO-8601 UTC
      expect(rows[1].provider_timestamp).toBe("2026-12-17T16:01:54.823Z");
      expect(rows[3].provider_timestamp).toBe("2026-12-17T16:03:19.999Z");
      // Phone outbound status fixed 'received' -> 'sent' and sent_at filled
      expect(rows[3].status).toBe("sent");
      expect(rows[3].sent_at).toBe("2026-12-17T16:03:19.999Z");
      // All outbound messages have non-null sent_at
      for (const r of rows.filter((x) => x.direction === "outbound")) {
        expect(r.sent_at).not.toBeNull();
      }
      // channel_conversations.last_message_at normalized to ISO-8601 UTC
      expect(convRow.last_message_at).toBe("2026-12-17T16:03:19.999Z");

      // Timeline order: newest phone message must be LAST!
      const tl = await w.call("conversations.timeline", { h: h1, conversationId: conv, limit: 20 });
      expect(tl.items.map((m: Json) => m.providerMessageId)).toEqual(["mid_desk", "mid_in", "mid_real", "mid_phone"]);
      expect(tl.items[tl.items.length - 1].textContent).toBe("Tin dien thoai moi nhat");

      // Reopen 2nd time -> 100% idempotent (0 errors, exact same 4 messages)
      await w.call("db.close", { h: h1 });
      const h2 = (await w.call("db.open", { path: "legacy20.db", mode: "rw" })).h;
      const tl2 = await w.call("conversations.timeline", { h: h2, conversationId: conv, limit: 20 });
      expect(tl2.items.map((m: Json) => m.providerMessageId)).toEqual(["mid_desk", "mid_in", "mid_real", "mid_phone"]);
      await w.call("db.close", { h: h2 });
    } finally {
      w.close();
    }
  });
});

describe("2. Inbox pin/mute/unread, batch ops, sharedMedia & timelines", () => {
  let dir = "";
  let w: Worker;
  let db: Database;
  let h = 0;
  const ids: Record<string, number> = {};
  const NOW = "2026-12-17T10:00:00.000Z";

  const run = (sql: string, ...p: unknown[]) => Number(db.run(sql, p as never[]).lastInsertRowid);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpRoot, "ops-"));
    w = new Worker(exe, dir);
    h = (await w.call("db.open", { path: "ops.db", mode: "rw" })).h;
    db = new Database(join(dir, "ops.db"));
    db.run("PRAGMA busy_timeout = 5000");

    // 4 channel accounts (zalo, whatsapp, messenger, email)
    ids.accZ = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('zalo', 'acc-z', 'Shop Zalo', 'self-z-1', ?, ?)", NOW, NOW);
    ids.accW = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('whatsapp', 'acc-w', 'Shop WA', 'self-w-1', ?, ?)", NOW, NOW);
    ids.accM = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('messenger', 'acc-m', 'Shop FB', 'self-m-1', ?, ?)", NOW, NOW);
    ids.accE = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('email', 'acc-e', 'Shop Mail', 'self-e-1', ?, ?)", NOW, NOW);

    // Lead 1: multi-channel customer (Zalo + WhatsApp)
    ids.lead1 = run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Khach Multi', 'ACME', 'New', ?, '', 'm@a.co', '0901')", NOW);
    ids.idL1Z = run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES (?, 'zalo', ?, 'zalo_uid', 'z-l1', 'Khach Multi Z', 'https://cdn.test/l1.jpg', ?, ?)", ids.lead1, ids.accZ, NOW, NOW);
    ids.idL1W = run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, 'whatsapp', ?, 'phone', 'w-l1', 'Khach Multi W', ?, ?)", ids.lead1, ids.accW, NOW, NOW);
    ids.convL1Z = run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't-l1-z', 'direct', 'Khach Multi', '2026-12-17T10:01:00.000Z', ?, ?)", ids.accZ, NOW, NOW);
    ids.convL1W = run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't-l1-w', 'direct', 'Khach Multi', '2026-12-17T10:02:00.000Z', ?, ?)", ids.accW, NOW, NOW);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.convL1Z, ids.idL1Z, NOW]);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.convL1W, ids.idL1W, NOW]);
    // Outbound last message on convL1Z (to test manual unread when last msg is outbound!)
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', 'pm-l1z-1', 'text', 'Da gui bao gia', '2026-12-17T10:01:00.000Z', '2026-12-17T10:01:00.000Z', '2026-12-17T10:01:00.000Z', 'sent')", ids.convL1Z);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'pm-l1w-1', 'text', 'WA hello', '2026-12-17T10:02:00.000Z', '2026-12-17T10:02:00.000Z', 'read')", ids.convL1W, ids.idL1W);

    // Lead 2: email customer
    ids.lead2 = run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Khach Email', 'Beta', 'New', ?, '', 'e@b.co', '0902')", NOW);
    ids.idL2E = run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, 'email', ?, 'email', 'e@b.co', 'Khach Email', ?, ?)", ids.lead2, ids.accE, NOW, NOW);
    ids.convL2E = run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't-l2-e', 'email_thread', 'Hop dong', '2026-12-17T10:03:00.000Z', ?, ?)", ids.accE, NOW, NOW);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.convL2E, ids.idL2E, NOW]);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'pm-l2e-1', 'text', 'Gui hop dong', '2026-12-17T10:03:00.000Z', '2026-12-17T10:03:00.000Z', 'received')", ids.convL2E, ids.idL2E);

    // Unknown identity: Messenger
    ids.idUnkM = run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (NULL, 'messenger', ?, 'psid', 'psid-unk-1', 'Khach La FB', ?, ?)", ids.accM, NOW, NOW);
    ids.convUnkM = run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't-unk-m', 'direct', 'Khach La FB', '2026-12-17T10:04:00.000Z', ?, ?)", ids.accM, NOW, NOW);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.convUnkM, ids.idUnkM, NOW]);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'pm-unk-1', 'text', 'Tu van giup em', '2026-12-17T10:04:00.000Z', '2026-12-17T10:04:00.000Z', 'read')", ids.convUnkM, ids.idUnkM);

    // Group conversation: Zalo (newest by default: 10:05)
    ids.idGrpMem = run("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, created_at, updated_at) VALUES (NULL, 'zalo', ?, 'zalo_uid', 'z-mem-1', 'Minh Member', 'https://cdn.test/minh.jpg', ?, ?)", ids.accZ, NOW, NOW);
    ids.convGrp = run("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't-grp-1', 'group', 'Nhom Du An', '2026-12-17T10:05:00.000Z', ?, ?)", ids.accZ, NOW, NOW);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.convGrp, ids.idGrpMem, NOW]);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'pm-grp-1', 'text', 'Chao ca nhom', '2026-12-17T10:05:00.000Z', '2026-12-17T10:05:00.000Z', 'received')", ids.convGrp, ids.idGrpMem);
  });

  afterAll(() => {
    try { w?.close(); } catch { /* ignore */ }
    try { db?.close(); } catch { /* ignore */ }
  });

  test("pin/unpin & sort order in inboxTop and inboxPage across 4 channels and 3 kinds (customer, unknown, group)", async () => {
    // Default recency order: group (10:05), unknown (10:04), lead2 (10:03), lead1 (10:02)
    const keys0 = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.map((x: Json) => x.key);
    expect(keys0).toEqual([`conversation:${ids.convGrp}`, `identity:${ids.idUnkM}`, `lead:${ids.lead2}`, `lead:${ids.lead1}`]);
    const pageKeys0 = (await w.call("conversations.inboxPage", { h, limit: 20 })).map((x: Json) => x.key);
    expect(pageKeys0).toEqual(keys0);

    // Pin lead1 (oldest, multi-channel Zalo+WA) -> jumps to #1!
    const pin1 = await w.call("conversationActions.setConversationPinned", { h, leadId: ids.lead1, pinned: true });
    expect(pin1.isPinned).toBe(true);
    expect(pin1.pinnedAt).toBeTruthy();
    expect(pin1.conversationIds).toEqual([ids.convL1Z, ids.convL1W]);

    // Ensure distinct pinnedAt (bump unknown's pin slightly later)
    await Bun.sleep(5);
    const pin2 = await w.call("conversationActions.setConversationPinned", { h, identityId: ids.idUnkM, pinned: true });
    expect(pin2.isPinned).toBe(true);
    expect(pin2.conversationIds).toEqual([ids.convUnkM]);
    expect(pin2.pinnedAt > pin1.pinnedAt).toBe(true);

    const topPinned = (await w.call("conversations.inboxTop", { h, limit: 20 })).items as Json[];
    const pagePinned = (await w.call("conversations.inboxPage", { h, limit: 20 })) as Json[];
    // Expected order: unknown (pinned later), lead1 (pinned earlier), group (10:05), lead2 (10:03)
    const expectedOrder = [`identity:${ids.idUnkM}`, `lead:${ids.lead1}`, `conversation:${ids.convGrp}`, `lead:${ids.lead2}`];
    expect(topPinned.map((x) => x.key)).toEqual(expectedOrder);
    expect(pagePinned.map((x) => x.key)).toEqual(expectedOrder);
    expect(topPinned[0].isPinned).toBe(true);
    expect(topPinned[0].pinnedAt).toBe(pin2.pinnedAt);
    expect(topPinned[1].isPinned).toBe(true);
    expect(topPinned[1].pinnedAt).toBe(pin1.pinnedAt);
    expect(topPinned[2].isPinned).toBe(false);
    expect(topPinned[2].pinnedAt).toBeNull();

    // Unpin both -> returns to recency order
    const unpin1 = await w.call("conversationActions.setConversationPinned", { h, leadId: ids.lead1, pinned: false });
    expect(unpin1.isPinned).toBe(false);
    expect(unpin1.pinnedAt).toBeNull();
    await w.call("conversationActions.setConversationPinned", { h, identityId: ids.idUnkM, pinned: false });
    const topRestored = (await w.call("conversations.inboxTop", { h, limit: 20 })).items as Json[];
    expect(topRestored.map((x) => x.key)).toEqual(keys0);
  });

  test("mute/unmute + future/indefinite/expired mutedUntil auto-clears isMuted in inbox", async () => {
    // 1. Mute forever (mutedUntil null)
    const m1 = await w.call("conversationActions.setConversationMuted", { h, conversationId: ids.convGrp, muted: true });
    expect(m1).toEqual({ conversationIds: [ids.convGrp], isMuted: true, mutedUntil: null });
    let grp = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `conversation:${ids.convGrp}`);
    expect(grp.isMuted).toBe(true);
    expect(grp.mutedUntil).toBeNull();

    // 2. Mute until future timestamp
    const future = "2099-01-01T00:00:00.000Z";
    const m2 = await w.call("conversationActions.setConversationMuted", { h, leadId: ids.lead2, muted: true, mutedUntil: future });
    expect(m2).toEqual({ conversationIds: [ids.convL2E], isMuted: true, mutedUntil: future });
    let l2 = (await w.call("conversations.inboxPage", { h, limit: 20 })).find((x: Json) => x.key === `lead:${ids.lead2}`);
    expect(l2.isMuted).toBe(true);
    expect(l2.mutedUntil).toBe(future);

    // 3. Mute with expired timestamp -> inbox must report isMuted=false, mutedUntil=null!
    const past = "2020-01-01T00:00:00.000Z";
    await w.call("conversationActions.setConversationMuted", { h, leadId: ids.lead2, muted: true, mutedUntil: past });
    l2 = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `lead:${ids.lead2}`);
    expect(l2.isMuted).toBe(false);
    expect(l2.mutedUntil).toBeNull();

    // 4. Unmute group
    const m3 = await w.call("conversationActions.setConversationMuted", { h, conversationId: ids.convGrp, muted: false });
    expect(m3).toEqual({ conversationIds: [ids.convGrp], isMuted: false, mutedUntil: null });
    grp = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `conversation:${ids.convGrp}`);
    expect(grp.isMuted).toBe(false);
    expect(grp.mutedUntil).toBeNull();
  });

  test("markUnread + markRead works even when last message is outbound (is_manual_unread)", async () => {
    // convL1Z has outbound-only message -> initially 0 unread; convL1W has inbound 'read' -> 0 unread
    let l1 = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `lead:${ids.lead1}`);
    expect(l1.unreadCount).toBe(0);

    // Mark ONLY convL1Z (outbound last msg) unread
    const mu = await w.call("conversations.markUnread", { h, conversationId: ids.convL1Z });
    expect(mu.changed).toBeGreaterThanOrEqual(1);
    expect(mu.conversationIds).toEqual([ids.convL1Z]);

    l1 = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `lead:${ids.lead1}`);
    expect(l1.unreadCount).toBe(1);
    expect(l1.channels.find((c: Json) => c.channel === "zalo").unreadCount).toBe(1);
    expect(l1.channels.find((c: Json) => c.channel === "whatsapp").unreadCount).toBe(0);

    // Same check via inboxPage
    const l1Page = (await w.call("conversations.inboxPage", { h, limit: 20 })).find((x: Json) => x.key === `lead:${ids.lead1}`);
    expect(l1Page.unreadCount).toBe(1);

    // Mark read -> clears is_manual_unread=0 and counts into changed + conversationIds!
    const mr = await w.call("conversations.markRead", { h, conversationId: ids.convL1Z });
    expect(mr.changed).toBe(1);
    expect(mr.conversationIds).toEqual([ids.convL1Z]);

    l1 = (await w.call("conversations.inboxTop", { h, limit: 20 })).items.find((x: Json) => x.key === `lead:${ids.lead1}`);
    expect(l1.unreadCount).toBe(0);

    // Also test markUnread on convUnkM (whose latest inbound msg is 'read') -> flips message status back to 'received'!
    const mu2 = await w.call("conversations.markUnread", { h, identityId: ids.idUnkM });
    expect(mu2.changed).toBeGreaterThanOrEqual(2); // 1 conv flag + 1 inbound msg flipped to received
    expect(mu2.conversationIds).toEqual([ids.convUnkM]);
    const st = (db.query("SELECT status FROM messages WHERE conversation_id = ?").get(ids.convUnkM) as any).status;
    expect(st).toBe("received");
  });

  test("batchSetPinned & batchMarkRead operate atomically across mixed targets", async () => {
    // Batch pin group + lead2 + unknown in 1 tx
    const bp = await w.call("conversationActions.batchSetPinned", {
      h,
      targets: [{ conversationId: ids.convGrp }, { leadId: ids.lead2 }, { identityId: ids.idUnkM }],
      pinned: true,
    });
    expect(bp.updatedCount).toBe(3);
    expect(bp.conversationIds.sort((a: number, b: number) => a - b)).toEqual(
      [ids.convL2E, ids.convUnkM, ids.convGrp].sort((a, b) => a - b),
    );
    expect(bp.isPinned).toBe(true);
    expect(bp.pinnedAt).toBeTruthy();

    // Unpin via batchSetPinned
    const bpu = await w.call("conversationActions.batchSetPinned", {
      h,
      targets: [{ conversationId: ids.convGrp }, { leadId: ids.lead2 }, { identityId: ids.idUnkM }],
      pinned: false,
    });
    expect(bpu.updatedCount).toBe(3);
    expect(bpu.isPinned).toBe(false);
    expect(bpu.pinnedAt).toBeNull();

    // Mark convL1Z manually unread too; convL2E, convUnkM, convGrp all have unread inbound msgs
    await w.call("conversations.markUnread", { h, conversationId: ids.convL1Z });
    const bmr = await w.call("conversationActions.batchMarkRead", {
      h,
      targets: [{ leadId: ids.lead1 }, { leadId: ids.lead2 }, { identityId: ids.idUnkM }, { conversationId: ids.convGrp }],
    });
    expect(bmr.changed).toBeGreaterThanOrEqual(4);
    expect(bmr.conversationIds.sort((a: number, b: number) => a - b)).toEqual(
      [ids.convL1Z, ids.convL2E, ids.convUnkM, ids.convGrp].sort((a, b) => a - b),
    );
    // 2nd batchMarkRead -> 0 changed
    const bmr2 = await w.call("conversationActions.batchMarkRead", {
      h,
      targets: [{ leadId: ids.lead1 }, { leadId: ids.lead2 }, { identityId: ids.idUnkM }, { conversationId: ids.convGrp }],
    });
    expect(bmr2).toEqual({ changed: 0, conversationIds: [] });
  });

  test("sharedMedia supports media/file/link, pagination, multi-channel conversationIds, excludes recalled & stickers", async () => {
    // Seed attachments & links across convL1Z (Zalo) and convL1W (WhatsApp)
    const mImg1 = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-1', 'image', 'anh 1', '2026-12-17T11:01:00.000Z', '2026-12-17T11:01:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, remote_url, thumbnail_url, created_at) VALUES (?, 'image', 'a1.jpg', 'image/jpeg', 111, '/spool/a1.jpg', 'https://cdn/a1.jpg', 'https://cdn/a1_t.jpg', ?)", mImg1, NOW);

    const mVid2 = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, NULL, 'outbound', 'sm-2', 'video', 'vid 2', '2026-12-17T11:02:00.000Z', '2026-12-17T11:02:00.000Z', 'sent')", ids.convL1W);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, 'video', 'v2.mp4', 'video/mp4', 222, 'https://cdn/v2.mp4', ?)", mVid2, NOW);

    const mPhoto3 = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-3', 'image', 'photo 3', '2026-12-17T11:03:00.000Z', '2026-12-17T11:03:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, 'photo', 'p3.png', 'image/png', 333, 'https://cdn/p3.png', ?)", mPhoto3, NOW);

    // Sticker (must NOT appear in media OR file!)
    const mStk = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-stk', 'sticker', '', '2026-12-17T11:04:00.000Z', '2026-12-17T11:04:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, 'sticker', 's.webp', 'image/webp', 50, 'https://cdn/s.webp', ?)", mStk, NOW);

    // Recalled image (must NOT appear!)
    const mRec = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, removed_at, status) VALUES (?, ?, 'inbound', 'sm-rec', 'image', 'recalled', '2026-12-17T11:05:00.000Z', '2026-12-17T11:05:00.000Z', '2026-12-17T11:06:00.000Z', 'removed')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, 'image', 'gone.jpg', 'image/jpeg', 99, 'https://cdn/gone.jpg', ?)", mRec, NOW);

    // Files (PDF + audio)
    const mPdf = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-pdf', 'file', 'baogia.pdf', '2026-12-17T11:07:00.000Z', '2026-12-17T11:07:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, local_path, created_at) VALUES (?, 'file', 'baogia.pdf', 'application/pdf', 4096, '/spool/baogia.pdf', ?)", mPdf, NOW);
    const mRecFile = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-recf', 'file', 'del.pdf', '2026-12-17T11:08:00.000Z', '2026-12-17T11:08:00.000Z', 'recalled')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, created_at) VALUES (?, 'file', 'del.pdf', 'application/pdf', 100, ?)", mRecFile, NOW);

    // Links: text https, text www, content_json href, and recalled link
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-l1', 'text', 'Xem https://rustsale.vn/pricing?plan=pro nhe', '2026-12-17T11:10:00.000Z', '2026-12-17T11:10:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, NULL, 'outbound', 'sm-l2', 'text', 'Web ben em www.creditbirdtech.com.', '2026-12-17T11:11:00.000Z', '2026-12-17T11:11:00.000Z', 'sent')", ids.convL1W);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'sm-l3', 'link', 'Tai lieu', '{\"href\":\"https://docs.rustsale.vn/v4\",\"title\":\"Docs V4\"}', '2026-12-17T11:12:00.000Z', '2026-12-17T11:12:00.000Z', 'received')", ids.convL1Z, ids.idL1Z);
    run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, removed_at, status) VALUES (?, ?, 'inbound', 'sm-l4', 'text', 'https://removed.invalid', '2026-12-17T11:13:00.000Z', '2026-12-17T11:13:00.000Z', '2026-12-17T11:14:00.000Z', 'removed')", ids.convL1Z, ids.idL1Z);

    // Media page 1 (limit=2, offset=0) across BOTH channels of lead1
    const med1 = await w.call("conversationActions.sharedMedia", {
      h,
      conversationIds: [ids.convL1Z, ids.convL1W],
      kind: "media",
      limit: 2,
      offset: 0,
    });
    expect(med1.kind).toBe("media");
    expect(med1.total).toBe(3);
    expect(med1.hasMore).toBe(true);
    expect(med1.nextOffset).toBe(2);
    expect(med1.items.map((x: Json) => x.fileName)).toEqual(["p3.png", "v2.mp4"]);
    expect(med1.items[0].channel).toBe("zalo");
    expect(med1.items[1].channel).toBe("whatsapp");
    expect(med1.items[1].senderDisplayName).toBe("Shop WA");

    // Media page 2 (limit=2, offset=2)
    const med2 = await w.call("conversationActions.sharedMedia", {
      h,
      conversationIds: [ids.convL1Z, ids.convL1W],
      kind: "media",
      limit: 2,
      offset: 2,
    });
    expect(med2.total).toBe(3);
    expect(med2.hasMore).toBe(false);
    expect(med2.nextOffset).toBeNull();
    expect(med2.items.map((x: Json) => x.fileName)).toEqual(["a1.jpg"]);
    expect(med2.items[0].localPath).toBe("/spool/a1.jpg");

    // Single conversationId + file tab
    const files = await w.call("conversationActions.sharedMedia", { h, conversationId: ids.convL1Z, kind: "file" });
    expect(files.kind).toBe("file");
    expect(files.total).toBe(1);
    expect(files.hasMore).toBe(false);
    expect(files.items[0].fileName).toBe("baogia.pdf");
    expect(files.items[0].mimeType).toBe("application/pdf");

    // Links tab across both channels
    const links = await w.call("conversationActions.sharedMedia", {
      h,
      conversationIds: [ids.convL1Z, ids.convL1W],
      kind: "link",
    });
    expect(links.kind).toBe("link");
    expect(links.total).toBe(3);
    expect(links.hasMore).toBe(false);
    expect(links.items.map((x: Json) => x.url)).toEqual([
      "https://docs.rustsale.vn/v4",
      "www.creditbirdtech.com",
      "https://rustsale.vn/pricing?plan=pro",
    ]);
    expect(links.items[0].title).toBe("Docs V4");
  });

  test("timelines return real reaction actors, includesMe for 'self' and self_external_id, providerMessageId, rawMsgType, and actions.react/recall", async () => {
    const conv = ids.convGrp;
    // 1. Normal inbound with reactions from 'self', self_external_id, and group member
    const mNormIn = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'tl-in-1', 'text', 'Xin chao', '2026-12-17T12:01:00.000Z', '2026-12-17T12:01:00.000Z', 'received')", conv, ids.idGrpMem);
    db.run("INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at) VALUES (?, 'self', '👍', 1, ?)", [mNormIn, NOW]);
    db.run("INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at) VALUES (?, 'z-mem-1', '👍', 1, ?)", [mNormIn, NOW]);
    db.run("INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at) VALUES (?, 'self-z-1', '❤️', 1, ?)", [mNormIn, NOW]);

    // 2. Normal outbound with pmid -> react=true, recall=true
    const mNormOut = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, sent_at, status) VALUES (?, NULL, 'outbound', 'tl-out-1', 'text', 'Ok nhe', '2026-12-17T12:02:00.000Z', '2026-12-17T12:02:00.000Z', '2026-12-17T12:02:00.000Z', 'sent')", conv);

    // 3. Outbound missing pmid -> react=false, recall=false
    const mNoPmid = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, NULL, 'outbound', NULL, 'text', 'Dang gui', '2026-12-17T12:03:00.000Z', '2026-12-17T12:03:00.000Z', 'queued')", conv);

    // 4. Call message via content_type='call' -> react=false
    const mCallType = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'tl-call-1', 'call', 'Cuộc gọi thoại', '2026-12-17T12:04:00.000Z', '2026-12-17T12:04:00.000Z', 'received')", conv, ids.idGrpMem);

    // 5. Legacy DB call message: content_type='text', text='Cuộc gọi', rawMsgType='chat.recommended' -> react=false & rawMsgType='chat.recommended'
    const mLegacyCall = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'tl-call-2', 'text', 'Cuộc gọi', '{}', '{\"msgType\":\"chat.recommended\"}', '2026-12-17T12:05:00.000Z', '2026-12-17T12:05:00.000Z', 'received')", conv, ids.idGrpMem);

    // 6. Call message via content_json.action='recommened.calltime' -> react=false
    const mActionCall = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', 'tl-call-3', 'text', 'Call time', '{\"action\":\"recommened.calltime\"}', '2026-12-17T12:06:00.000Z', '2026-12-17T12:06:00.000Z', 'received')", conv, ids.idGrpMem);

    // 7. System message -> react=false
    const mSys = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, NULL, 'system', 'tl-sys-1', 'system', 'Da them thanh vien', '2026-12-17T12:07:00.000Z', '2026-12-17T12:07:00.000Z', 'received')", conv);

    // 8. Recalled outbound -> react=false, recall=false
    const mRecalled = run("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, removed_at, status) VALUES (?, NULL, 'outbound', 'tl-rec-1', 'text', '', '2026-12-17T12:08:00.000Z', '2026-12-17T12:08:00.000Z', '2026-12-17T12:09:00.000Z', 'recalled')", conv);

    const tl = await w.call("conversations.timeline", { h, conversationId: conv, limit: 40 });
    const byId = (id: number) => (tl.items as Json[]).find((x) => x.id === id)!;

    // Check reactions & actors on mNormIn
    const rIn = byId(mNormIn);
    expect(rIn.providerMessageId).toBe("tl-in-1");
    expect(rIn.rawMsgType).toBeNull();
    expect(rIn.actions).toEqual({ copy: true, forward: true, react: true, recall: false, reply: true });
    const thumbs = rIn.reactions.find((x: Json) => x.reactionIcon === "👍");
    expect(thumbs.includesMe).toBe(true); // matched 'self'!
    expect(thumbs.count).toBe(2);
    expect(thumbs.actors).toEqual([
      { identityId: null, externalId: "self", displayName: "Bạn", avatarUrl: null },
      { identityId: ids.idGrpMem, externalId: "z-mem-1", displayName: "Minh Member", avatarUrl: "https://cdn.test/minh.jpg" },
    ]);
    const heart = rIn.reactions.find((x: Json) => x.reactionIcon === "❤️");
    expect(heart.includesMe).toBe(true); // matched self_external_id 'self-z-1'!
    expect(heart.actors).toEqual([{ identityId: null, externalId: "self-z-1", displayName: "Bạn", avatarUrl: null }]);

    // Check actions on all other cases
    expect(byId(mNormOut).actions).toEqual({ copy: true, forward: true, react: true, recall: true, reply: true });
    expect(byId(mNoPmid).actions).toEqual({ copy: true, forward: true, react: false, recall: false, reply: true });
    expect(byId(mCallType).actions.react).toBe(false);
    expect(byId(mLegacyCall).rawMsgType).toBe("chat.recommended");
    expect(byId(mLegacyCall).actions.react).toBe(false);
    expect(byId(mActionCall).actions.react).toBe(false);
    expect(byId(mSys).actions.react).toBe(false);
    expect(byId(mRecalled).actions).toEqual({ copy: true, forward: true, react: false, recall: false, reply: true });

    // Also verify contactTimeline & identityTimeline expose providerMessageId, rawMsgType, actions & channel gating
    // RS #432: actions.react MUST be true ONLY for zalo & whatsapp, and false for messenger & email!
    const ct = await w.call("conversationActions.contactTimeline", { h, leadId: ids.lead1, channels: ["zalo", "whatsapp"], limit: 20 });
    expect(ct.items.length).toBeGreaterThanOrEqual(2);
    expect("providerMessageId" in ct.items[0]).toBe(true);
    expect("rawMsgType" in ct.items[0]).toBe(true);
    const ctZ = (ct.items as Json[]).find((x) => x.channel === "zalo")!;
    const ctW = (ct.items as Json[]).find((x) => x.channel === "whatsapp")!;
    expect(ctZ.actions.react).toBe(true);
    expect(ctW.actions.react).toBe(true);

    const ctEmail = await w.call("conversationActions.contactTimeline", { h, leadId: ids.lead2, channels: ["email"], limit: 20 });
    expect(ctEmail.items.length).toBeGreaterThan(0);
    expect(ctEmail.items[0].actions.react).toBe(false);

    const tlZ = await w.call("conversations.timeline", { h, conversationId: ids.convL1Z, limit: 20 });
    expect(tlZ.items[0].actions.react).toBe(true);
    const tlW = await w.call("conversations.timeline", { h, conversationId: ids.convL1W, limit: 20 });
    expect(tlW.items[0].actions.react).toBe(true);
    const tlM = await w.call("conversations.timeline", { h, conversationId: ids.convUnkM, limit: 20 });
    expect(tlM.items[0].actions.react).toBe(false);
    const tlE = await w.call("conversations.timeline", { h, conversationId: ids.convL2E, limit: 20 });
    expect(tlE.items[0].actions.react).toBe(false);

    const it = await w.call("conversationActions.identityTimeline", { h, identityId: ids.idUnkM, limit: 20 });
    expect(it.items.length).toBeGreaterThan(0);
    expect(it.items[0].providerMessageId).toBe("pm-unk-1");
    expect(it.items[0].actions).toEqual({ copy: true, forward: true, react: false, recall: false, reply: true });

    const itW = await w.call("conversationActions.identityTimeline", { h, identityId: ids.idL1W, limit: 20 });
    expect(itW.items[0].actions.react).toBe(true);
    const itE = await w.call("conversationActions.identityTimeline", { h, identityId: ids.idL2E, limit: 20 });
    expect(itE.items[0].actions.react).toBe(false);
  });

  test("batchDeleteConversations deletes Direct/Unknown/Group/Multi-channel Lead in 1 tx, collects paths, and rolls back on bad target", async () => {
    // Reject >200 targets without modifying DB
    const tooMany = Array.from({ length: 201 }, () => ({ conversationId: 999999 }));
    const errTooMany = await w.rawCall("conversationActions.batchDeleteConversations", { h, targets: tooMany });
    expect(errTooMany.err?.code).toBe(-100);

    // Atomic rollback if one target element is invalid (convL2E must survive!)
    const errBadEl = await w.rawCall("conversationActions.batchDeleteConversations", {
      h,
      targets: [{ leadId: ids.lead2 }, { conversationId: -5 }],
    });
    expect(errBadEl.err?.code).toBe(-100);
    expect((db.query("SELECT COUNT(*) c FROM channel_conversations WHERE id = ?").get(ids.convL2E) as any).c).toBe(1);

    // Batch delete lead1 (2 convs: Zalo + WA, with 2 local_path attachments), unknown Messenger conv, and Zalo group conv!
    const res = await w.call("conversationActions.batchDeleteConversations", {
      h,
      targets: [
        { leadId: ids.lead1 },
        { identityId: ids.idUnkM },
        { conversationId: ids.convGrp },
        { conversationId: ids.convGrp }, // duplicate target -> deduplicated!
      ],
    });
    expect(res.deletedCount).toBe(4);
    expect(res.conversationIds.sort((a: number, b: number) => a - b)).toEqual(
      [ids.convL1Z, ids.convL1W, ids.convUnkM, ids.convGrp].sort((a, b) => a - b),
    );
    expect(res.paths).toEqual(["/spool/a1.jpg", "/spool/baogia.pdf"]);
    expect(res.pathsTotal).toBe(2);

    // Verify DB state: only lead2 email conv remains, orphan unknown identity removed, tombstones & spool cleanups recorded
    expect((db.query("SELECT COUNT(*) c FROM channel_conversations").get() as any).c).toBe(1);
    expect((db.query("SELECT COUNT(*) c FROM channel_identities WHERE id = ?").get(ids.idUnkM) as any).c).toBe(0);
    expect((db.query("SELECT COUNT(*) c FROM pending_spool_cleanups").get() as any).c).toBe(2);
    expect((db.query("SELECT COUNT(*) c FROM deleted_conversations").get() as any).c).toBe(4);
  });
});

describe("3. RS #426 Rework Regressions (Toro T1, T2, T3, T4)", () => {
  test("T1: safe one-time dedup preserves queued/sending/failed & attachment-only messages, deletes only true orphan dup, and sets app_metadata.rs426_heal_v1", async () => {
    const dir = mkdtempSync(join(tmpRoot, "t1-"));
    const dbPath = join(dir, "t1.db");
    const pre = createOldDbWithout5Cols(dbPath);
    const NOW = "2026-12-17T16:00:00.000Z";
    const acct = Number(
      pre
        .prepare("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES ('zalo', 't1-acc', 'Z', ?, ?)")
        .run(NOW, NOW).lastInsertRowid,
    );
    const conv = Number(
      pre
        .prepare("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't1-th', 'direct', 'T1', ?, ?, ?)")
        .run(acct, NOW, NOW, NOW).lastInsertRowid,
    );
    const insMsg = (pmid: string | null, ctype: string, text: string | null, status: string, ts: string) =>
      Number(
        pre
          .prepare(
            "INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'outbound', ?, ?, ?, ?, ?, ?)",
          )
          .run(conv, pmid, ctype, text, ts, ts, status).lastInsertRowid,
      );

    // Real sent text message + 1 true orphan dup + 3 protected in-flight/failed messages with identical text "ok"
    const mRealText = insMsg("mid-real-ok", "text", "ok", "sent", "2026-12-17T16:00:00.000Z");
    const mTrueOrphan = insMsg(null, "text", "ok", "sent", "2026-12-17T16:00:05.000Z");
    const mQueued = insMsg(null, "text", "ok", "queued", "2026-12-17T16:00:06.000Z");
    const mSending = insMsg(null, "text", "ok", "sending", "2026-12-17T16:00:07.000Z");
    const mFailed = insMsg(null, "text", "ok", "failed", "2026-12-17T16:00:08.000Z");

    // Real sent image-only message + attachment-only message without pmid (must NEVER be deleted!)
    const mRealImg = insMsg("mid-real-img", "image", null, "sent", "2026-12-17T16:00:09.000Z");
    const mAttachOnly = insMsg(null, "image", null, "sent", "2026-12-17T16:00:10.000Z");
    pre
      .prepare("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, created_at) VALUES (?, 'image', 'pic.jpg', 'image/jpeg', '/tmp/pic.jpg', ?)")
      .run(mAttachOnly, NOW);
    // Also an outbound message with non-empty caption AND attachment (protected by NOT EXISTS message_attachments)
    const mCaptionedAttach = insMsg(null, "image", "ok", "sent", "2026-12-17T16:00:11.000Z");
    pre
      .prepare("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, local_path, created_at) VALUES (?, 'image', 'cap.jpg', 'image/jpeg', '/tmp/cap.jpg', ?)")
      .run(mCaptionedAttach, NOW);
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h1 = (await w.call("db.open", { path: "t1.db", mode: "rw" })).h;
      const check = new Database(dbPath, { readonly: true });
      const survivingIds = (check.query("SELECT id FROM messages ORDER BY id ASC").all() as any[]).map((r) => r.id);
      const flag = check.query("SELECT value FROM app_metadata WHERE key = 'rs426_heal_v1'").get() as any;
      check.close();

      expect(flag?.value).toBe("1");
      expect(survivingIds).not.toContain(mTrueOrphan);
      expect(survivingIds).toEqual([mRealText, mQueued, mSending, mFailed, mRealImg, mAttachOnly, mCaptionedAttach]);
      await w.call("db.close", { h: h1 });

      // Prove one-time gate: inserting a fresh orphan after rs426_heal_v1='1' is NOT scanned/deleted on 2nd open
      const post = new Database(dbPath);
      const mAfter = Number(
        post
          .prepare(
            "INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'outbound', NULL, 'text', 'ok', '2026-12-17T16:00:12.000Z', '2026-12-17T16:00:12.000Z', 'sent')",
          )
          .run(conv).lastInsertRowid,
      );
      post.close();

      const h2 = (await w.call("db.open", { path: "t1.db", mode: "rw" })).h;
      const check2 = new Database(dbPath, { readonly: true });
      const existsAfter = (check2.query("SELECT COUNT(*) c FROM messages WHERE id = ?").get(mAfter) as any).c;
      check2.close();
      expect(existsAfter).toBe(1);
      await w.call("db.close", { h: h2 });
    } finally {
      w.close();
    }
  });

  test("T2: 600 newly created empty groups never evict 3 older active groups, and inboxTop matches inboxPage 100%", async () => {
    const dir = mkdtempSync(join(tmpRoot, "t2-"));
    const dbPath = join(dir, "t2.db");
    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "t2.db", mode: "rw" })).h;
      const db = new Database(dbPath);
      const acct = Number(
        db
          .prepare("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES ('zalo', 't2-acc', 'Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')")
          .run().lastInsertRowid,
      );

      // 3 active groups with older timestamps (2026-12-01)
      const activeIds: number[] = [];
      for (let i = 1; i <= 3; i++) {
        const ts = `2026-12-01T00:00:0${i}.000Z`;
        const cid = Number(
          db
            .prepare(
              "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, ?, 'group', ?, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
            )
            .run(acct, `act-grp-${i}`, `Active Group ${i}`, ts).lastInsertRowid,
        );
        db.prepare(
          "INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'inbound', ?, 'text', ?, ?, ?, 'received')",
        ).run(cid, `pm-act-${i}`, `Hello from group ${i}`, ts, ts);
        activeIds.push(cid);
      }

      // 600 brand-new empty groups (last_message_at = NULL, created_at = '2026-12-17T23:59:59Z')
      const insEmpty = db.prepare(
        "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, ?, 'group', ?, NULL, '2026-12-17T23:59:59Z', '2026-12-17T23:59:59Z')",
      );
      db.exec("BEGIN");
      for (let i = 1; i <= 600; i++) {
        insEmpty.run(acct, `empty-grp-${i}`, `Empty Group ${i}`);
      }
      db.exec("COMMIT");
      db.close();

      const top = await w.call("conversations.inboxTop", { h, limit: 50 });
      const page = await w.call("conversations.inboxPage", { h, limit: 50, offset: 0 });
      const expectedTop3 = [`conversation:${activeIds[2]}`, `conversation:${activeIds[1]}`, `conversation:${activeIds[0]}`];

      expect((top.items as Json[]).slice(0, 3).map((x) => x.key)).toEqual(expectedTop3);
      expect((page as Json[]).slice(0, 3).map((x) => x.key)).toEqual(expectedTop3);
      expect((top.items as Json[]).map((x) => x.key)).toEqual((page as Json[]).map((x) => x.key));
      await w.call("db.close", { h });
    } finally {
      w.close();
    }
  });

  test("T3: op_db_open creates idx_channel_identities_ext on old DB lacking the index", async () => {
    const dir = mkdtempSync(join(tmpRoot, "t3-"));
    const dbPath = join(dir, "t3.db");
    const pre = createOldDbWithout5Cols(dbPath);
    pre.exec("DROP INDEX IF EXISTS idx_channel_identities_ext");
    const before = (pre.query("PRAGMA index_list(channel_identities)").all() as any[]).map((r) => r.name);
    expect(before).not.toContain("idx_channel_identities_ext");
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "t3.db", mode: "rw" })).h;
      const check = new Database(dbPath, { readonly: true });
      const after = (check.query("PRAGMA index_list(channel_identities)").all() as any[]).map((r) => r.name);
      check.close();
      expect(after).toContain("idx_channel_identities_ext");
      await w.call("db.close", { h });
    } finally {
      w.close();
    }
  });

  test("T4: 20-digit numeric timestamp is preserved (never NULL), while 10-digit s and 13-digit ms heal to ISO-8601 UTC", async () => {
    const dir = mkdtempSync(join(tmpRoot, "t4-"));
    const dbPath = join(dir, "t4.db");
    const pre = createOldDbWithout5Cols(dbPath);
    const NOW = "2026-12-17T15:00:00.000Z";
    const acct = Number(
      pre
        .prepare("INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES ('zalo', 't4-acc', 'Z', ?, ?)")
        .run(NOW, NOW).lastInsertRowid,
    );
    const conv = Number(
      pre
        .prepare("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 't4-th', 'direct', 'T4', '12345678901234567890', ?, ?)")
        .run(acct, NOW, NOW).lastInsertRowid,
    );
    const m20 = Number(
      pre
        .prepare("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'inbound', 'pm-20', 'text', '20 digits', '12345678901234567890', ?, 'received')")
        .run(conv, NOW).lastInsertRowid,
    );
    const m10 = Number(
      pre
        .prepare("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'inbound', 'pm-10', 'text', '10 digits', '1797523314', ?, 'received')")
        .run(conv, NOW).lastInsertRowid,
    );
    const m13 = Number(
      pre
        .prepare("INSERT INTO messages (conversation_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, 'inbound', 'pm-13', 'text', '13 digits', '1797523314823', ?, 'received')")
        .run(conv, NOW).lastInsertRowid,
    );
    pre.close();

    const w = new Worker(exe, dir);
    try {
      const h = (await w.call("db.open", { path: "t4.db", mode: "rw" })).h;
      const check = new Database(dbPath, { readonly: true });
      const r20 = check.query("SELECT provider_timestamp FROM messages WHERE id = ?").get(m20) as any;
      const r10 = check.query("SELECT provider_timestamp FROM messages WHERE id = ?").get(m10) as any;
      const r13 = check.query("SELECT provider_timestamp FROM messages WHERE id = ?").get(m13) as any;
      const rConv = check.query("SELECT last_message_at FROM channel_conversations WHERE id = ?").get(conv) as any;
      check.close();

      expect(r20.provider_timestamp).toBe("12345678901234567890");
      expect(rConv.last_message_at).toBe("12345678901234567890");
      expect(r10.provider_timestamp).toMatch(/^2026-12-17T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(r13.provider_timestamp).toMatch(/^2026-12-17T\d{2}:\d{2}:\d{2}\.823Z$/);
      await w.call("db.close", { h });
    } finally {
      w.close();
    }
  });

  test("RS #432: actions.react channel gating (true ONLY for zalo/whatsapp, false for messenger/email/telegram across all 3 timeline ops)", async () => {
    const dir = mkdtempSync(join(tmpRoot, "rs432-gate-"));
    const w = new Worker(exe, dir);
    let db: Database | undefined;
    try {
      const h = (await w.call("db.open", { path: "gate.db", mode: "rw" })).h;
      db = new Database(join(dir, "gate.db"));
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA ignore_check_constraints = ON"); // allow 'telegram' channel row for gating check
      const NOW = "2026-12-18T01:00:00.000Z";
      const ins = (sql: string, ...p: unknown[]) => Number(db!.run(sql, p as never[]).lastInsertRowid);

      const lead = ins(
        "INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Gate Lead', '', 'New', ?, '', '', '')",
        NOW,
      );

      const channels: Array<{ ch: string; kind: string; expectReact: boolean }> = [
        { ch: "zalo", kind: "direct", expectReact: true },
        { ch: "whatsapp", kind: "direct", expectReact: true },
        { ch: "messenger", kind: "direct", expectReact: false },
        { ch: "email", kind: "email_thread", expectReact: false },
        { ch: "telegram", kind: "direct", expectReact: false },
      ];

      const seeded: Array<{ ch: string; convId: number; identId: number; expectReact: boolean }> = [];
      let sec = 1;
      for (const spec of channels) {
        const ts = `2026-12-18T01:00:0${sec++}.000Z`;
        const accId = ins(
          "INSERT INTO channel_accounts (channel, provider_account_key, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
          spec.ch,
          `acc-${spec.ch}`,
          `Shop ${spec.ch}`,
          NOW,
          NOW,
        );
        const identId = ins(
          "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, 'ext', ?, ?, ?, ?)",
          lead,
          spec.ch,
          accId,
          `ext-${spec.ch}`,
          `User ${spec.ch}`,
          NOW,
          NOW,
        );
        const convId = ins(
          "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          accId,
          `thr-${spec.ch}`,
          spec.kind,
          `Conv ${spec.ch}`,
          ts,
          NOW,
          NOW,
        );
        db.run(
          "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)",
          [convId, identId, NOW],
        );
        ins(
          "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?, ?, 'inbound', ?, 'text', ?, ?, ?, 'received')",
          convId,
          identId,
          `pm-${spec.ch}-1`,
          `Hello from ${spec.ch}`,
          ts,
          ts,
        );
        seeded.push({ ch: spec.ch, convId, identId, expectReact: spec.expectReact });
      }

      // 1. conversations.timeline & conversationActions.identityTimeline for EVERY channel
      for (const row of seeded) {
        const tl = await w.call("conversations.timeline", { h, conversationId: row.convId, limit: 20 });
        expect(tl.items).toHaveLength(1);
        expect(tl.items[0].channel).toBe(row.ch);
        expect(tl.items[0].actions.react).toBe(row.expectReact);

        const it = await w.call("conversationActions.identityTimeline", { h, identityId: row.identId, limit: 20 });
        expect(it.items).toHaveLength(1);
        expect(it.items[0].channel).toBe(row.ch);
        expect(it.items[0].actions.react).toBe(row.expectReact);
      }

      // 2. conversationActions.contactTimeline (all 4 standard channels)
      const ctAll = await w.call("conversationActions.contactTimeline", {
        h,
        leadId: lead,
        channels: ["zalo", "whatsapp", "messenger", "email"],
        limit: 20,
      });
      expect(ctAll.items).toHaveLength(4);
      for (const item of ctAll.items as Json[]) {
        const expected = item.channel === "zalo" || item.channel === "whatsapp";
        expect(item.actions.react).toBe(expected);
      }

      await w.call("db.close", { h });
    } finally {
      try { db?.close(); } catch { /* ignore */ }
      w.close();
    }
  });
});
