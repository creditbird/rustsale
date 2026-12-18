/**
 * RS #442 (Track A, core worker): the real `rustsale-rul-worker` (built by `scripts/v4/build-rul-worker.sh` into a temp dir) against a temp
 * SQLite file (never a user DB), for the 4 channels zalo / whatsapp / messenger / email:
 *   (1) `conversations.timeline`, `conversationActions.contactTimeline`, `conversationActions.identityTimeline` return `mentions` from
 *       `message_mentions` (new rows) AND from `messages.content_json.mentions` (old rows, written before #442), never both for one message;
 *       Zalo-style @All (type 1 / uid "-1") -> isAll true; garbage JSON -> []
 *   (2) `conversations.inboxPage` never shows an empty preview for a media / recalled / call message (4 channels x lead / identity /
 *       group rows), real text is kept untouched
 *
 *   RS442_RUL_WORKER_BIN=/path/rustsale-rul-worker bun test rul-core/worker/tests/mentions_preview_rs442.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-worker.sh");
const NOW = "2026-12-18T01:00:00.000Z";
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
  async call(op: string, args: Json = {}): Promise<any> {
    const id = this.nextId++;
    (this.proc.stdin as any).write(`${JSON.stringify({ id, op, args })}\n`);
    (this.proc.stdin as any).flush?.();
    const r = JSON.parse(await this.line());
    expect(r.id).toBe(id);
    if (r.err !== undefined) throw new Error(`${op}: ${JSON.stringify(r.err)}`);
    return r.ok;
  }
  close() {
    try {
      (this.proc.stdin as any).end();
    } catch {
      /* already closed */
    }
    this.proc.kill();
  }
}

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
type Ch = (typeof CHANNELS)[number];
const NS: Record<Ch, string> = { zalo: "zalo_uid", whatsapp: "phone", messenger: "psid", email: "email" };

let buildDir = "";
let dir = "";
let worker: Worker;
let db: Database;
let h = 0;
const run = (sql: string, ...p: unknown[]): number => Number(db.run(sql, p as never[]).lastInsertRowid);

interface Chan {
  acc: number;
  lead: number;
  ident: number; // the sender (a customer)
  tagged: number; // a second known identity that gets tagged
  conv: number;
  // message ids
  mNew: number;
  mOld: number;
  mAll: number;
  mStr: number;
  mBoth: number;
  mBad: number;
  mPlain: number;
}
const C = {} as Record<Ch, Chan>;
const BODY = "Chao @Ann va @Binh nhe";

beforeAll(async () => {
  const pre = (process.env.RS442_RUL_WORKER_BIN ?? "").trim();
  buildDir = mkdtempSync(join(tmpdir(), "rs442-w-build-"));
  const exe = pre || (await Bun.$`${BUILD_SCRIPT} ${buildDir}`.text()).trim().split("\n").pop()!;
  dir = mkdtempSync(join(tmpdir(), "rs442-w-"));
  worker = new Worker(exe, dir);
  h = (await worker.call("db.open", { path: "m.db" })).h;
  db = new Database(join(dir, "m.db"));
  db.run("PRAGMA busy_timeout = 5000");

  for (const ch of CHANNELS) {
    const c = {} as Chan;
    c.acc = run(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, self_external_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ch, `acc-${ch}`, `Shop ${ch}`, `self-${ch}`, NOW, NOW,
    );
    c.lead = run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, '', 'New', ?, '', '', '')", `Khach ${ch}`, NOW);
    const ident = (ext: string, name: string, lead: number | null) =>
      run(
        "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        lead, ch, c.acc, NS[ch], ext, name, NOW, NOW,
      );
    c.ident = ident(`cust-${ch}`, `Khach ${ch}`, c.lead);
    c.tagged = ident(`ann-${ch}`, "Ann", null);
    c.conv = run(
      "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, ?, 'direct', ?, ?, ?, ?)",
      c.acc, `thr-${ch}`, `Khach ${ch}`, NOW, NOW, NOW,
    );
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [c.conv, c.ident, NOW]);
    db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [c.conv, c.tagged, NOW]);
    let sec = 0;
    const msg = (text: string, contentJson: string | null) =>
      run(
        "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', ?, 'text', ?, ?, ?, ?)",
        c.conv, c.ident, `pm-${ch}-${sec}`, text, contentJson ?? "{}", `2026-12-18T01:00:${String(10 + sec++).padStart(2, "0")}.000Z`, NOW,
      );
    const mention = (m: number, ident: number | null, ext: string | null, disp: string, pos: number, len: number) =>
      run(
        "INSERT INTO message_mentions (message_id, identity_id, external_id, display_text, start_utf16, length_utf16, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        m, ident, ext, disp, pos, len, NOW,
      );
    // (a) new row: message_mentions (the user, known identity + an unknown external id)
    c.mNew = msg(BODY, null);
    mention(c.mNew, c.tagged, `ann-${ch}`, "@Ann", 5, 4);
    mention(c.mNew, null, `ghost-${ch}`, "@Binh", 13, 5);
    // (b) old row: Zalo-shaped content_json.mentions only (identity resolved by external id, name from the identity)
    c.mOld = msg(BODY, JSON.stringify({ mentions: [{ uid: `ann-${ch}`, pos: 5, len: 4, type: 0 }, { uid: "zzz-unknown", pos: 13, len: 5, type: 0 }] }));
    // (c) old @All: type 1 and uid "-1"
    c.mAll = msg("@All hop 9h", JSON.stringify({ mentions: [{ uid: "-1", pos: 0, len: 4, type: 1 }] }));
    // (d) old row whose `mentions` is a JSON string wrapping the array (double-encoded) + alias keys
    c.mStr = msg(BODY, JSON.stringify({ mentions: JSON.stringify([{ externalId: `ann-${ch}`, start: 5, length: 4 }]) }));
    // (e) both: the message_mentions row wins, the content_json copy is NOT added a second time
    c.mBoth = msg(BODY, JSON.stringify({ mentions: [{ uid: `ann-${ch}`, pos: 5, len: 4, type: 0 }] }));
    mention(c.mBoth, c.tagged, `ann-${ch}`, "@Ann", 5, 4);
    // (f) content_json is not JSON / mentions is a scalar
    c.mBad = msg(BODY, "{not json");
    // (g) nothing
    c.mPlain = msg("khong tag ai", JSON.stringify({ foo: 1, mentions: 7 }));
    C[ch] = c;
  }
}, 600_000);

afterAll(() => {
  try {
    worker?.close();
  } catch {
    /* ignore */
  }
  try {
    db?.close();
  } catch {
    /* ignore */
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const pick = (items: Json[], id: number): Json => items.find((x) => x.id === id)!;
const brief = (ms: Json[]) => ms.map((m) => [m.pos, m.len, m.identityId, m.externalId, m.displayName, m.isAll]);

function expectMentions(items: Json[], c: Chan, ch: Ch) {
  expect(items).toHaveLength(7);
  // the key set the UI consumes (pill + click) is complete on every entry
  const KEYS = ["displayName", "externalId", "identityId", "isAll", "len", "pos", "targetExternalId", "targetIdentityId"];
  // (a) new rows
  const a = pick(items, c.mNew).mentions as Json[];
  expect(brief(a)).toEqual([
    [5, 4, c.tagged, `ann-${ch}`, "Ann", false],
    [13, 5, null, `ghost-${ch}`, "@Binh", false],
  ]);
  for (const m of a) expect(Object.keys(m).sort()).toEqual(KEYS);
  expect(a[0]!.targetIdentityId).toBe(c.tagged);
  expect(a[0]!.targetExternalId).toBe(`ann-${ch}`);
  // (b) old content_json fallback: same shape, identity resolved through the channel account
  const b = pick(items, c.mOld).mentions as Json[];
  expect(brief(b)).toEqual([
    [5, 4, c.tagged, `ann-${ch}`, "Ann", false],
    [13, 5, null, "zzz-unknown", "@Binh", false],
  ]);
  for (const m of b) expect(Object.keys(m).sort()).toEqual(KEYS);
  // (c) @All (type 1 / uid -1): no identity, no external id
  expect(brief(pick(items, c.mAll).mentions)).toEqual([[0, 4, null, null, "@All", true]]);
  // (d) double-encoded array + alias keys
  expect(brief(pick(items, c.mStr).mentions)).toEqual([[5, 4, c.tagged, `ann-${ch}`, "Ann", false]]);
  // (e) rows win over the content_json copy: exactly one entry
  expect(brief(pick(items, c.mBoth).mentions)).toEqual([[5, 4, c.tagged, `ann-${ch}`, "Ann", false]]);
  // (f) / (g) nothing to show -> []
  expect(pick(items, c.mBad).mentions).toEqual([]);
  expect(pick(items, c.mPlain).mentions).toEqual([]);
}

describe("RS #442 timelines: mentions from message_mentions + content_json fallback, 4 channels", () => {
  for (const ch of CHANNELS) {
    test(`${ch}: timeline / contactTimeline / identityTimeline`, async () => {
      const c = C[ch];
      const tl = await worker.call("conversations.timeline", { h, conversationId: c.conv, limit: 40 });
      expectMentions(tl.items, c, ch);
      const ct = await worker.call("conversationActions.contactTimeline", { h, leadId: c.lead, channels: [ch], limit: 40 });
      expectMentions(ct.items, c, ch);
      const it = await worker.call("conversationActions.identityTimeline", { h, identityId: c.ident, limit: 40 });
      expectMentions(it.items, c, ch);
      // the three ops agree entry by entry
      for (const id of [c.mNew, c.mOld, c.mAll, c.mStr, c.mBoth]) {
        expect(pick(ct.items, id).mentions).toEqual(pick(tl.items, id).mentions);
        expect(pick(it.items, id).mentions).toEqual(pick(tl.items, id).mentions);
      }
    });
  }

  test("a message_mentions row whose identity was deleted keeps its position (ON DELETE SET NULL) and the timeline still answers", async () => {
    const c = C.zalo;
    const gone = run(
      "INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES ('zalo', ?, 'zalo_uid', 'gone-1', 'Gone', ?, ?)",
      c.acc, NOW, NOW,
    );
    const m = run(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'pm-gone', 'text', '@Gone oi', '2026-12-18T01:30:00.000Z', ?)",
      c.conv, c.ident, NOW,
    );
    run("INSERT INTO message_mentions (message_id, identity_id, external_id, display_text, start_utf16, length_utf16, created_at) VALUES (?, ?, 'gone-1', '@Gone', 0, 5, ?)", m, gone, NOW);
    db.run("PRAGMA foreign_keys = ON");
    db.run("DELETE FROM channel_identities WHERE id = ?", [gone]);
    const tl = await worker.call("conversations.timeline", { h, conversationId: c.conv, limit: 40 });
    expect(brief(pick(tl.items, m).mentions)).toEqual([[0, 5, null, "gone-1", "@Gone", false]]);
  });
});

// ---------------------------------------------------------------------------------------------

interface Case {
  name: string;
  expected: string | null; // null = the text itself
  text: string;
  type: string;
  removed?: boolean;
  status?: string;
  attachment?: string;
  json?: Json;
}
const CASES: Case[] = [
  { name: "recalled", text: "", type: "text", removed: true, expected: "Tin nhắn đã được thu hồi" },
  { name: "recalled-status", text: "  ", type: "text", status: "recalled", expected: "Tin nhắn đã được thu hồi" },
  { name: "image", text: "", type: "image", expected: "[Hình ảnh]" },
  { name: "image-attachment-only", text: "", type: "text", attachment: "image", expected: "[Hình ảnh]" },
  { name: "zalo-chat.photo", text: "", type: "text", json: { msgType: "chat.photo" }, expected: "[Hình ảnh]" },
  { name: "video", text: "", type: "video", expected: "[Video]" },
  { name: "video-attachment", text: "", type: "text", attachment: "video", expected: "[Video]" },
  { name: "sticker", text: "", type: "sticker", expected: "[Sticker]" },
  { name: "audio", text: "", type: "audio", expected: "[Âm thanh]" },
  { name: "voice-attachment", text: "", type: "text", attachment: "voice", expected: "[Âm thanh]" },
  { name: "call", text: "", type: "call", expected: "[Cuộc gọi]" },
  { name: "zalo-misscall", text: "", type: "text", json: { action: "recommened.misscall" }, expected: "[Cuộc gọi]" },
  { name: "file", text: "", type: "file", expected: "[Tệp tin]" },
  { name: "document-attachment", text: "", type: "text", attachment: "document", expected: "[Tệp tin]" },
  { name: "caption-kept", text: "Anh gui bao gia", type: "image", attachment: "image", expected: null },
  { name: "text-kept", text: "xin chao", type: "text", expected: null },
];

describe("RS #442 inboxPage: the preview is never empty for non-text messages, 4 channels x lead / identity / group rows", () => {
  const keys: Record<string, { key: string; c: Case; ch: Ch; branch: string }> = {};
  let page: Json[] = [];

  beforeAll(async () => {
    let n = 0;
    for (const ch of CHANNELS) {
      const acc = C[ch].acc;
      for (const branch of ["lead", "identity", "group"] as const) {
        for (const c of CASES) {
          n++;
          const ts = `2026-12-18T02:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
          let leadId: number | null = null;
          if (branch === "lead") leadId = run("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, '', 'New', ?, '', '', '')", `P${n}`, ts);
          const ident = run(
            "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            leadId, ch, acc, NS[ch], `pv-${n}`, `P${n}`, ts, ts,
          );
          const conv = run(
            "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, last_message_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            acc, `pv-thr-${n}`, branch === "group" ? "group" : "direct", `P${n}`, ts, ts, ts,
          );
          db.run("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)", [conv, ident, ts]);
          const m = run(
            "INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, removed_at, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?)",
            conv, ident, `pv-${n}`, c.type, c.text, JSON.stringify(c.json ?? {}), c.status ?? "received", c.removed ? ts : null, ts, ts,
          );
          if (c.attachment) {
            db.run(
              "INSERT INTO message_attachments (message_id, provider_attachment_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, ?, ?, 'f.bin', 'application/octet-stream', 10, 'https://cdn.example.test/f', ?)",
              [m, `att-${n}`, c.attachment, ts],
            );
          }
          const key = branch === "lead" ? `lead:${leadId}` : branch === "identity" ? `identity:${ident}` : `conversation:${conv}`;
          keys[`${ch}/${branch}/${c.name}`] = { key, c, ch, branch };
        }
      }
    }
    page = (await worker.call("conversations.inboxPage", { h, limit: 500 })) as Json[];
  });

  test("every row of the 4 channels x 3 branches x all cases is present with the expected preview, none empty", () => {
    const byKey = new Map(page.map((x) => [x.key as string, x]));
    let checked = 0;
    for (const [label, { key, c }] of Object.entries(keys)) {
      const it = byKey.get(key);
      expect(it, `row ${label} (${key}) missing from inboxPage`).toBeDefined();
      const pv = it!.lastMessagePreview as string;
      expect(typeof pv, label).toBe("string");
      expect(pv.trim().length, `${label}: empty preview`).toBeGreaterThan(0);
      expect(pv, label).toBe(c.expected ?? c.text);
      checked++;
    }
    expect(checked).toBe(4 * 3 * CASES.length);
  });

  test("the 7 preview strings are used for every channel", () => {
    const want = new Set(["Tin nhắn đã được thu hồi", "[Hình ảnh]", "[Video]", "[Sticker]", "[Âm thanh]", "[Cuộc gọi]", "[Tệp tin]"]);
    for (const ch of CHANNELS) {
      const got = new Set(
        Object.entries(keys)
          .filter(([, v]) => v.ch === ch)
          .map(([, v]) => page.find((x) => x.key === v.key)!.lastMessagePreview as string),
      );
      for (const w of want) expect(got.has(w), `${ch}: ${w}`).toBe(true);
    }
  });

  test("inboxTop keeps answering and the mention fixtures of the other describe are untouched by the inbox ops", async () => {
    const top = await worker.call("conversations.inboxTop", { h, limit: 20 });
    expect(Array.isArray(top.items)).toBe(true);
    const tl = await worker.call("conversations.timeline", { h, conversationId: C.zalo.conv, limit: 40 });
    expect(pick(tl.items, C.zalo.mNew).mentions).toHaveLength(2);
  });
});
