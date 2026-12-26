// RS #688: `rsale-cli contacts timeline` against a real daemon on a temp data-dir and a free port.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WORKER_ENV } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TOKEN = "tok-688-reader";
const TOKEN_TIMELINE = "tok-688-timeline-only";
const CHANNELS = ["zalo", "whatsapp", "messenger", "email", "telegram"];
const PER_CHANNEL = 13;

const root = mkdtempSync(join(tmpdir(), "rsale-688-"));
const dataDir = join(root, "data");
const env: Record<string, string> = { ...WORKER_ENV, PATH: process.env.PATH ?? "", HOME: join(root, "home") };

let cliBin = "";
let url = "";
let daemon: ReturnType<typeof Bun.spawn> | undefined;
const lead = { all: 0, telegram: 0, silent: 0 };
const ids: Record<string, number[]> = {};
const telegramOnly: number[] = [];

function build(script: string): string {
  const r = Bun.spawnSync(["bash", join(REPO_ROOT, "scripts/v4", script), join(root, "bin", script)], {
    cwd: REPO_ROOT,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString() + r.stdout.toString());
  return r.stdout.toString().trim().split("\n").pop()!;
}

function cli(args: string[], token = TOKEN) {
  const r = Bun.spawnSync([cliBin, ...args], { env: { ...env, RSALE_URL: url, RSALE_TOKEN: token } });
  const out = r.stdout.toString() + r.stderr.toString();
  return { code: r.exitCode, out, json: JSON.parse(r.stdout.toString() || r.stderr.toString()) };
}

const timeline = (leadId: number, extra: string[] = [], token = TOKEN) =>
  cli(["contacts", "timeline", "--lead-id", String(leadId), ...extra], token);

// Reads every page, feeding the nextCursor object back to --before unchanged.
function readAll(leadId: number, extra: string[] = []) {
  const seen: number[] = [];
  let before: unknown;
  let pages = 0;
  do {
    const cursor = before ? ["--before", JSON.stringify(before)] : [];
    const r = timeline(leadId, [...extra, ...cursor]);
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    seen.push(...r.json.result.items.map((m: any) => m.id ?? m.messageId));
    before = r.json.result.nextCursor;
    pages++;
  } while (before && pages < 50);
  return { seen, pages };
}

function seed() {
  const db = new Database(join(dataDir, "rustsale.db"));
  db.run("PRAGMA busy_timeout = 10000");
  const now = "2026-08-10T00:00:00.000Z";
  const insert = (sql: string, args: unknown[]) => {
    db.run(sql, args as any[]);
    return Number((db.query("SELECT last_insert_rowid() AS id").get() as any).id);
  };
  const addLead = (name: string) =>
    insert(
      "INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, '', 'new', ?, '', '', '')",
      [name, now],
    );
  lead.all = addLead("Lead 688 all channels");
  lead.telegram = addLead("Lead 688 telegram only");
  lead.silent = addLead("Lead 688 no messages");

  const conversation = (leadId: number, channel: string) => {
    const key = `${channel}-${leadId}`;
    const account = insert(
      "INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (?, ?, ?, 1, 'disconnected', ?, ?)",
      [channel, key, key, now, now],
    );
    const conv = insert(
      "INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?)",
      [account, key, key, now, now, now],
    );
    const identity = insert(
      "INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [leadId, channel, account, `${channel}_uid`, key, key, now, now],
    );
    db.run(
      "INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)",
      [conv, identity, now],
    );
    return { conv, identity };
  };
  const message = (c: { conv: number; identity: number }, minute: number) => {
    const at = `2026-08-10T01:${String(minute).padStart(2, "0")}:00.000Z`;
    return insert(
      "INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, provider_timestamp, status) VALUES (?, ?, 'inbound', 'text', 'hello', ?, ?, 'received')",
      [c.conv, c.identity, at, at],
    );
  };

  for (const channel of CHANNELS) {
    const c = conversation(lead.all, channel);
    ids[channel] = [];
    // the same minutes on every channel, so page edges fall on equal timestamps
    for (let i = 0; i < PER_CHANNEL; i++) ids[channel].push(message(c, i));
  }
  const t = conversation(lead.telegram, "telegram");
  for (let i = 0; i < 3; i++) telegramOnly.push(message(t, i));
  db.close();
}

beforeAll(async () => {
  cliBin = build("build-rul-cli.sh");
  const daemonBin = build("build-rul-daemon.sh");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(env.HOME, { recursive: true });
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  writeFileSync(
    join(dataDir, "local-api-clients.json"),
    JSON.stringify([
      { name: "reader", sha256: sha(TOKEN), scopes: ["inbox", "timeline", "read"], disabled: false },
      { name: "narrow", sha256: sha(TOKEN_TIMELINE), scopes: ["timeline"], disabled: false },
    ]),
    { mode: 0o600 },
  );
  const log = join(root, "daemon.log");
  daemon = Bun.spawn([daemonBin, "--data-dir", dataDir, "--secret-store", "file", "--port", "0"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(log),
    env,
  });
  const deadline = Date.now() + 20_000;
  while (!url && Date.now() < deadline) {
    await Bun.sleep(50);
    if (existsSync(log)) url = readFileSync(log, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
  }
  if (!url) throw new Error("daemon did not start");
  // the base schema has no 'telegram' in its channel CHECKs; the Telegram worker adds it
  const migrated = Bun.spawnSync([env.RUSTSALE_TG_WORKER_BIN, "--data-dir", dataDir], {
    env,
    stdin: Buffer.from('{"id":1,"op":"telegram.migrateDb","args":{}}\n'),
  });
  expect(migrated.stdout.toString()).toContain("migrated");
  seed();
}, 180_000);

afterAll(async () => {
  daemon?.kill("SIGTERM");
  await daemon?.exited;
  rmSync(root, { recursive: true, force: true });
});

describe("RS #688 contacts timeline", () => {
  test("returns messages of every channel without --channel", () => {
    const r = timeline(lead.all, ["--limit", "100"]);
    expect(r.code).toBe(0);
    const got = r.json.result.items.map((m: any) => m.id ?? m.messageId);
    expect(got.sort((a: number, b: number) => a - b)).toEqual(Object.values(ids).flat());
  });

  test("a lead reachable only on telegram is not empty", () => {
    expect(readAll(lead.telegram).seen.sort((a, b) => a - b)).toEqual(telegramOnly);
  });

  test("--before takes the nextCursor object: no gap, no duplicate", () => {
    const { seen, pages } = readAll(lead.all, ["--limit", "7"]);
    expect(pages).toBeGreaterThan(5);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort((a, b) => a - b)).toEqual(Object.values(ids).flat());
  });

  test("--channel narrows to one channel", () => {
    for (const channel of CHANNELS) {
      expect(readAll(lead.all, ["--channel", channel]).seen.sort((a, b) => a - b)).toEqual(ids[channel]);
    }
  });

  test("output filters still apply after the lead check", () => {
    const r = timeline(lead.silent, ["--compact", "--fields", "items"]);
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
  });

  test("an unknown channel is a usage error", () => {
    const r = timeline(lead.all, ["--channel", "sms"]);
    expect(r.code).toBe(2);
    expect(r.json.ok).toBe(false);
  });

  test("an existing lead without messages is an empty success", () => {
    for (const r of [timeline(lead.silent), timeline(lead.telegram, ["--channel", "zalo"])]) {
      expect(r.code).toBe(0);
      expect(r.json.ok).toBe(true);
      expect(r.json.result.items).toEqual([]);
    }
  });

  test("an unknown lead is an error", () => {
    const r = timeline(999_999);
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
  });

  test("a token without the read scope still gets the empty page", () => {
    const r = timeline(lead.silent, [], TOKEN_TIMELINE);
    expect(r.code).toBe(0);
    expect(r.json.result.items).toEqual([]);
  });
});
