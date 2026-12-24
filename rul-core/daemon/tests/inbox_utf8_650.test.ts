// RS #650: the daemon cuts long text columns at a byte limit (previews at 2048 B, titles at 4096 B).
// The cut must fall on a character boundary, so every inbox response stays valid UTF-8.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBin } from "./local_workers";

const DAEMON_BIN = localBin("DAEMON");
const WORKER_BIN = localBin("WORKER");
const ENGINE_BIN = localBin("WA_WORKER");
const TOKEN = "tok-rs650";
const NOW = "2026-12-24T00:00:00Z";

// [bytes of "a" before the character, the character]; the limit falls inside every one of them.
const PREVIEWS: [number, string][] = [
  [2047, "ă"], // 2 bytes
  [2046, "ệ"], // 3 bytes, two kept
  [2047, "ệ"], // 3 bytes, one kept
  [2045, "😀"], // 4 bytes, three kept
  [2046, "😀"],
  [2047, "😀"],
];
const TITLE: [number, string] = [4095, "ễ"];
// Ends exactly on the limit: the whole character must stay.
const EXACT: [number, string] = [2045, "ộ"];

const long = ([head, ch]: [number, string]) => "a".repeat(head) + ch + " đơn hàng đã giao";

describe("RS #650 daemon.inboxUnread returns valid UTF-8", () => {
  const root = mkdtempSync(join(tmpdir(), "rs650-"));
  const dataDir = join(root, "data");
  const stderrPath = join(root, "daemon.stderr.log");
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let base = "";
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    mkdirSync(dataDir, { mode: 0o700 });
    proc = Bun.spawn(
      [DAEMON_BIN, "--data-dir", dataDir, "--secret-store", "env", "--port", "0", "--worker-bin", WORKER_BIN, "--engine-bin", ENGINE_BIN],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: Bun.file(stderrPath),
        env: {
          ...process.env,
          RSALE_LOCAL_API_TOKEN: TOKEN,
          RSALE_EMAIL_WORKER_BIN: "/nonexistent",
          RSALE_ZALO_WORKER_BIN: "/nonexistent",
          RSALE_TG_WORKER_BIN: "/nonexistent",
        },
      },
    );
    const deadline = Date.now() + 10_000;
    while (!base && Date.now() < deadline) {
      const log = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
      const port = log.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) base = `http://127.0.0.1:${port}`;
      else await Bun.sleep(50);
    }
    expect(base).not.toBe("");
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    const db = new Database(join(dataDir, "rustsale.db"));
    const insert = (sql: string, args: (string | number)[]) => Number(db.run(sql, args).lastInsertRowid);
    const account = insert(
      `INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES ('zalo', 'rs650', 'RS650', 1, 'disconnected', ?, ?)`,
      [NOW, NOW],
    );
    const seed = (name: string, title: string, text: string) => {
      const conv = insert(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at)
         VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?)`,
        [account, name, title, NOW, NOW, NOW],
      );
      insert(
        `INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, provider_timestamp, status)
         VALUES (?, 'inbound', 'text', ?, ?, ?, 'received')`,
        [conv, text, NOW, NOW],
      );
      ids[name] = conv;
    };
    PREVIEWS.forEach((p, i) => seed(`preview${i}`, `Khách ${i}`, long(p)));
    seed("title", long(TITLE), "Xin chào");
    seed("exact", "Vừa khít", long(EXACT));
    db.close();
  }, 120_000);

  afterAll(async () => {
    proc?.kill();
    await proc?.exited;
    rmSync(root, { recursive: true, force: true });
  });

  test("long Vietnamese and emoji text is cut between characters", async () => {
    const res = await fetch(`${base}/v1/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ target: "daemon", op: "daemon.inboxUnread", args: { limit: 50 } }),
    });
    expect(res.status).toBe(200);
    // `fatal` throws on the first broken sequence instead of replacing it.
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await res.arrayBuffer()));
    const item = (name: string) => body.result.items.find((i: { conversationId: number }) => i.conversationId === ids[name]);

    PREVIEWS.forEach(([head], i) => expect(item(`preview${i}`).lastMessagePreview).toBe("a".repeat(head)));
    expect(item("title").title).toBe("a".repeat(TITLE[0]));
    expect(item("exact").lastMessagePreview).toBe("a".repeat(EXACT[0]) + EXACT[1]);
  });
});
