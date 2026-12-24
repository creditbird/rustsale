// RS #629: daemon.inboxUnread must do display work only for the rows it returns. Runs the SQL of
// daemon_pool.wl on generated data (check-wl-sync keeps the committed .rul equal to that source).
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const wl = readFileSync(resolve(import.meta.dir, "../wl/daemon_pool.wl"), "utf8");
const data = (name: string) => wl.match(new RegExp(`data ${name} +str "(.*)";`))?.[1] ?? "";
// same choice as inbox_query: CROSS only when neither channel nor account is filtered
const sql = (channel: string, account: number) =>
  data("S_SQL_INBOX_HEAD") + (!channel && !account ? data("S_SQL_INBOX_CROSS") : "") + data("S_SQL_INBOX_TAIL") ||
  data("S_SQL_INBOX_QUERY");

function open() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE channel_accounts (id INTEGER PRIMARY KEY, channel TEXT, label TEXT, display_name TEXT, provider_account_key TEXT);
    CREATE TABLE channel_conversations (id INTEGER PRIMARY KEY, channel_account_id INTEGER, external_thread_id TEXT, kind TEXT,
      title TEXT, avatar_url TEXT, status TEXT, last_message_at TEXT, is_manual_unread INTEGER, is_pinned INTEGER,
      pinned_at TEXT, is_muted INTEGER, muted_until TEXT, created_at TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, direction TEXT, status TEXT, text_content TEXT,
      provider_timestamp TEXT, ingested_at TEXT);
    CREATE TABLE conversation_participants (conversation_id INTEGER, identity_id INTEGER, PRIMARY KEY (conversation_id, identity_id));
    CREATE TABLE channel_identities (id INTEGER PRIMARY KEY, lead_id INTEGER, display_name TEXT, avatar_url TEXT);
    CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT);
    CREATE INDEX idx_cc_acc ON channel_conversations(channel_account_id);
    CREATE INDEX idx_messages_inbox_calc ON messages(conversation_id, direction, status, ingested_at);
    CREATE INDEX idx_messages_conv_occurred ON messages(conversation_id, COALESCE(provider_timestamp, ingested_at) DESC, id DESC);
    INSERT INTO channel_accounts VALUES (1,'zalo','A','A','a'), (2,'whatsapp','B','B','b');
  `);
  return db;
}

function conversation(db: Database, id: number, o: Record<string, unknown> = {}) {
  db.query(
    `INSERT INTO channel_conversations VALUES (?1, ?2, 't' || ?1, 'direct', 'c' || ?1, NULL, ?3, NULL, ?4, ?5, ?6, 0, NULL, '2026-01-01')`,
  ).run(id, (o.account as number) ?? 1, (o.status as string) ?? "active", (o.manual as number) ?? 0, (o.pinned as number) ?? 0, (o.pinnedAt as string) ?? null);
}

function message(db: Database, conv: number, at: string, text: string, direction = "inbound", status = "delivered") {
  db.query(`INSERT INTO messages (conversation_id, direction, status, text_content, provider_timestamp, ingested_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(conv, direction, status, text, at, at);
}

describe("RS #629 daemon.inboxUnread query", () => {
  test("unread filter and order: pinned first, newest next, empty conversations last", () => {
    const db = open();
    conversation(db, 1); message(db, 1, "2026-02-01", "old");
    conversation(db, 2); message(db, 2, "2026-03-01", "new");
    conversation(db, 3, { manual: 1 }); // marked unread, no message
    conversation(db, 4, { pinned: 1, pinnedAt: "2026-01-05" }); message(db, 4, "2026-01-01", "pinned");
    conversation(db, 5, { pinned: 1, pinnedAt: " " }); message(db, 5, "2026-04-01", "pinned, no time");
    conversation(db, 6); message(db, 6, "2026-05-01", "read", "inbound", "read");
    conversation(db, 7); message(db, 7, "2026-05-01", "in"); message(db, 7, "2026-05-02", "answered", "outbound");
    conversation(db, 8, { status: "archived" }); message(db, 8, "2026-06-01", "archived");
    conversation(db, 9, { account: 2 }); message(db, 9, "2026-02-15", "wa");
    const ids = (channel: string, account: number, unreadOnly: number, limit = 50) =>
      (db.query(sql(channel, account)).values(channel, account, unreadOnly, limit) as unknown[][]).map((r) => r[0]);
    expect(ids("", 0, 1)).toEqual([4, 5, 2, 9, 1, 3]);
    expect(ids("", 0, 0)).toEqual([4, 5, 7, 6, 2, 9, 1, 3]);
    expect(ids("zalo", 0, 1)).toEqual([4, 5, 2, 1, 3]);
    expect(ids("", 2, 1)).toEqual([9]);
    expect(ids("", 0, 1, 2)).toEqual([4, 5]);
  });

  test("the cost of 20 rows does not depend on the message text of the rows that are not returned", () => {
    const time = (textBytes: number) => {
      const db = open();
      const text = "x".repeat(textBytes);
      db.transaction(() => {
        for (let i = 1; i <= 3000; i++) {
          conversation(db, i);
          message(db, i, `2026-01-01T${String(i).padStart(6, "0")}`, text);
        }
      })();
      const q = db.query(sql("", 0));
      const ms: number[] = [];
      for (let i = 0; i < 15; i++) {
        const t = performance.now();
        expect(q.values("", 0, 1, 20).length).toBe(20);
        ms.push(performance.now() - t);
      }
      return ms.sort((a, b) => a - b)[7];
    };
    const small = time(10);
    const large = time(20_000);
    console.log(`#629 median ms: 10 B previews ${small.toFixed(1)}, 20 kB previews ${large.toFixed(1)}`);
    expect(large).toBeLessThan(small * 2);
  }, 60_000);
});
