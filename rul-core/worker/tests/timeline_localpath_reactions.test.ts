/**
 * RS-V4 #399/#401 (PR #404, B1 + B2): the three timeline ops of the Rul core (`rsale-rul-worker`) return
 * `attachments[].localPath` (string, or null when the column is NULL or blank) and `reactions` on every message
 * (`[]` when none, otherwise `{ reactionIcon, count, includesMe, actors: [] }` groups; removed rows skipped).
 * With that, opening a conversation with a local image sends 0 `messageReactions` and 0 `downloadAttachment`
 * commands to the media worker, and the image resolves straight to a `file://` URL.
 *
 * Runs the real worker built by `scripts/v4/build-rul-worker.sh` (into a temp dir, removed afterwards) against a
 * temp SQLite file:
 *   bun test rul-core/worker/tests/timeline_localpath_reactions.test.ts
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const NOW = "2026-12-17T01:00:00.000Z";
const SELF = "self-zalo-1";

// The app modules import the nsh runtime, which does not exist under bun: plain stand-ins are enough for the
// pure TS the end-to-end check drives (`convHandlers`, `attachmentMediaDataUrl`).
const sig = (v: unknown) => { let x = v; const f: any = () => x; f.get = f; f.set = (n: unknown) => { x = n; }; f.peek = f; return f; };
class Stub { static async show() { return null; } static async read() { return null; } static async write() { return null; } static async pick() { return null; } }
mock.module("nsh", () => ({ signal: sig, Notifications: Stub, Clipboard: Stub, Picker: Stub, Application: Stub, Sound: Stub }));
mock.module("nsh/desktop", () => ({ Application: Stub, Notifications: Stub }));
mock.module("nsh-rul", () => ({ RulModule: class {} }));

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

let buildDir = "";
let dir = "";
let worker: Worker;
let db: Database;
let h = 0;
const ids: Record<string, number> = {};
// 1x1 JPEG-looking header: the app sniffs the first bytes (ff d8 ff) and the .jpg extension.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);

function run(sql: string, ...p: unknown[]): number {
  return Number(db.run(sql, p as never[]).lastInsertRowid);
}
function message(conv: number, sender: number, text: string, at: string, type = "text"): number {
  return run(
    "INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', ?, ?, ?, ?)",
    conv, sender, type, text, at, at,
  );
}
function attachment(msg: number, key: string, localPath: string | null) {
  return run(
    "INSERT INTO message_attachments (message_id, provider_attachment_id, attachment_type, file_name, mime_type, size_bytes, remote_url, local_path, created_at) VALUES (?, ?, 'image', ?, 'image/jpeg', ?, ?, ?, ?)",
    msg, key, `${key}.jpg`, JPEG.length, `https://cdn.example.test/${key}.jpg`, localPath, NOW,
  );
}
function reaction(msg: number, actor: string, icon: string, count: number, removed: string | null = null) {
  db.run("INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at, removed_at) VALUES (?, ?, ?, ?, ?, ?)", [msg, actor, icon, count, NOW, removed]);
}

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), "rs-tlpr-build-"));
  const exe = (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
  dir = mkdtempSync(join(tmpdir(), "rs-tlpr-"));
  mkdirSync(join(dir, "attachments-spool"));
  writeFileSync(join(dir, "attachments-spool", "local-a.jpg"), JPEG);
  worker = new Worker(exe, dir);
  h = (await worker.call("db.open", { path: "tl.db" })).h;
  db = new Database(join(dir, "tl.db"));
  db.run("PRAGMA busy_timeout = 5000");

  const acct = run("INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES ('zalo', 'acc-z', 'Shop Zalo', ?, ?, ?)", SELF, NOW, NOW);
  ids.lead = run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES ('Khach', '', 'New', ?, '', '', '')", NOW);
  ids.ident = run(
    "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, 'zalo', ?, 'uid', 'ext-khach', 'Khach', ?, ?)",
    ids.lead, acct, NOW, NOW,
  );
  ids.conv = run(
    "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, 'thr-1', 'direct', 'Khach', ?, ?, ?)",
    acct, NOW, NOW, NOW,
  );
  db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [ids.conv, ids.ident, NOW]);

  // m1: text, no reaction, no attachment
  ids.m1 = message(ids.conv, ids.ident, "no reaction", "2026-12-17T01:00:01.000Z");
  // m2: local image (inside the spool) + reactions (self + other on 👍, other on ❤, a removed 😂)
  ids.m2 = message(ids.conv, ids.ident, "local image", "2026-12-17T01:00:02.000Z", "image");
  attachment(ids.m2, "a", join(dir, "attachments-spool", "local-a.jpg"));
  reaction(ids.m2, SELF, "👍", 1);
  reaction(ids.m2, "ext-khach", "👍", 1);
  reaction(ids.m2, "ext-khach", "❤", 1);
  reaction(ids.m2, "ext-khach", "😂", 1, NOW);
  // m3: attachments whose local_path is NULL / blank / padded; a reaction from someone else only
  ids.m3 = message(ids.conv, ids.ident, "remote only", "2026-12-17T01:00:03.000Z", "image");
  attachment(ids.m3, "b", null);
  attachment(ids.m3, "c", "   ");
  attachment(ids.m3, "d", `  ${join(dir, "attachments-spool", "padded.jpg")}  `);
  reaction(ids.m3, "ext-khach", "👍", 3);
}, 600_000);

afterAll(() => {
  try { worker?.close(); } catch { /* ignore */ }
  try { db?.close(); } catch { /* ignore */ }
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const OPS: [string, () => Json][] = [
  ["conversations.timeline", () => ({ h, conversationId: ids.conv, limit: 40 })],
  ["conversationActions.contactTimeline", () => ({ h, leadId: ids.lead, channels: ["zalo"], limit: 40 })],
  ["conversationActions.identityTimeline", () => ({ h, identityId: ids.ident, limit: 40 })],
];

describe("B1: attachments[].localPath", () => {
  for (const [op, args] of OPS) {
    test(op, async () => {
      const page = await worker.call(op, args());
      expect(page.items).toHaveLength(3);
      const find = (id: number) => (page.items as Json[]).find((x) => x.id === id)!;
      const a = find(ids.m2).attachments;
      expect(a).toHaveLength(1);
      expect(a[0].localPath).toBe(join(dir, "attachments-spool", "local-a.jpg"));
      const att = find(ids.m3).attachments as Json[];
      expect(att).toHaveLength(3);
      for (const x of att) expect("localPath" in x).toBe(true);
      expect(att.filter((x) => x.localPath === null)).toHaveLength(2); // NULL and "   "
      const strs = att.filter((x) => typeof x.localPath === "string").map((x) => x.localPath);
      expect(strs).toEqual([join(dir, "attachments-spool", "padded.jpg")]); // TRIMmed
      expect(find(ids.m1).attachments).toEqual([]);
    });
  }
});

describe("B2: reactions", () => {
  for (const [op, args] of OPS) {
    test(op, async () => {
      const page = await worker.call(op, args());
      const find = (id: number) => (page.items as Json[]).find((x) => x.id === id)!;
      expect(find(ids.m1).reactions).toEqual([]);
      const r2 = find(ids.m2).reactions as Json[];
      expect(r2).toHaveLength(2); // the removed 😂 is skipped
      expect(r2.find((g) => g.reactionIcon === "👍")).toEqual({
        reactionIcon: "👍",
        count: 2,
        includesMe: true,
        actors: [
          { identityId: ids.ident, externalId: "ext-khach", displayName: "Khach", avatarUrl: null },
          { identityId: null, externalId: SELF, displayName: "Bạn", avatarUrl: null },
        ],
      });
      expect(r2.find((g) => g.reactionIcon === "❤")).toEqual({
        reactionIcon: "❤",
        count: 1,
        includesMe: false,
        actors: [{ identityId: ids.ident, externalId: "ext-khach", displayName: "Khach", avatarUrl: null }],
      });
      expect(r2.map((g) => g.reactionIcon)).toEqual(["❤", "👍"]); // reaction ASC (byte order)
      expect(find(ids.m3).reactions).toEqual([
        {
          reactionIcon: "👍",
          count: 3,
          includesMe: false,
          actors: [{ identityId: ids.ident, externalId: "ext-khach", displayName: "Khach", avatarUrl: null }],
        },
      ]);
    });
  }
});

describe("E2E: real worker + convHandlers + attachmentMediaDataUrl, media worker spied", () => {
  test("opening a conversation with a local image sends 0 messageReactions and 0 downloadAttachment, and the image is file://", async () => {
    const { convHandlers } = await import("../../../app/stores/convWorker");
    const { useEngineCaller } = await import("../../../app/stores/engineOps");
    const { attachmentMediaDataUrl } = await import("../../../app/stores/mediaSpool");
    const spy: { op: string; args: unknown }[] = [];
    useEngineCaller(async (op: string, args: unknown) => {
      spy.push({ op, args });
      return {};
    });
    try {
      const handlers = convHandlers({ call: (op, args) => worker.call(op, { h, ...(args ?? {}) }) }, () => {}, () => {});
      const pages = [
        await handlers["Conversations.timeline"]?.([ids.conv, null, 40]),
        await handlers["ConversationActions.contactTimeline"]?.([ids.lead, ["zalo"], null, 40]),
        await handlers["ConversationActions.identityTimeline"]?.([ids.ident, null, 40]),
      ] as Json[];
      for (const page of pages) {
        expect(page.items).toHaveLength(3);
        const img = page.items.find((x: Json) => x.id === ids.m2).attachments[0];
        const url = await attachmentMediaDataUrl(img.id, dir, undefined, img.localPath, img.mimeType);
        expect(url.dataUrl.startsWith("file://")).toBe(true);
        expect(url.dataUrl.endsWith("/attachments-spool/local-a.jpg")).toBe(true);
      }
      expect(spy.filter((c) => c.op === "conversationActions.messageReactions")).toHaveLength(0);
      expect(spy.filter((c) => c.op === "conversationNetwork.downloadAttachment")).toHaveLength(0);
      expect(spy).toHaveLength(0);
    } finally {
      useEngineCaller(null);
    }
  });
});
