/**
 * RS-V4 #424: Real 2-End Facebook Messenger Initial Sync E2E
 *
 * Compiles and executes BOTH real pure-Rul binaries on the EXACT SAME temporary SQLite DB:
 *   1. `rsale-fb-poller --data-dir <tmp> --secret-store env --once` against a local paginated
 *      mock Graph API (`>=2` conversation pages + `>=2` message pages via `paging.next`,
 *      inbound + outbound/page-echo without `participants` + image/file/sticker attachments).
 *   2. `rsale-rul-worker` over real NDJSON stdio RPC (`db.open`, `conversations.inboxTop`,
 *      `conversations.inboxPage`, `conversations.timeline`) verifying every synced conversation,
 *      `conversation_participants` visibility, chronological timeline order & attachments,
 *      disabled-page isolation (`enabled = 0`), and 2x strict idempotency.
 *
 * Zero Rust. Never touches production DBs under `~/.local/share/`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_POLLER_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-fb-poller.sh");
const BUILD_WORKER_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

type Json = Record<string, any>;

function sealPageToken(
  masterKey: Buffer,
  channelAccountId: number,
  pageId: string,
  plainToken: string,
): string {
  const nonce = randomBytes(12);
  const aadId = Buffer.alloc(8);
  aadId.writeBigInt64LE(BigInt(channelAccountId), 0);
  const aad = Buffer.concat([aadId, Buffer.from(pageId, "utf8")]);
  const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plainToken, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]).toString("base64");
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "DBUS_SESSION_BUS_ADDRESS") continue;
    if (k.startsWith("RUSTSALE_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

class RulWorkerClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buf = "";
  private nextId = 1;

  constructor(exe: string, cwd: string) {
    this.proc = Bun.spawn([exe], {
      cwd,
      env: cleanEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        throw new Error("rsale-rul-worker closed stdout unexpectedly");
      }
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  async call(op: string, args: Json = {}): Promise<any> {
    const id = this.nextId++;
    const payload = `${JSON.stringify({ id, op, args })}\n`;
    const stdin = this.proc.stdin as any;
    stdin.write(payload);
    stdin.flush?.();
    const raw = await this.readLine();
    const parsed = JSON.parse(raw);
    expect(parsed.id).toBe(id);
    if (parsed.err !== undefined) {
      throw new Error(`worker op ${op} failed: ${JSON.stringify(parsed.err)}`);
    }
    return parsed.ok;
  }

  async close(): Promise<void> {
    try {
      (this.proc.stdin as any).end();
    } catch {
      /* already closed */
    }
    try {
      this.proc.kill();
    } catch {
      /* already exited */
    }
    await this.proc.exited;
  }
}

let tmpRoot = "";
let pollerBin = "";
let workerBin = "";

function parsePollerLines(stdout: string): { events: Json[]; ok: Json | null; rawLines: string[] } {
  const rawLines = stdout
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const events: Json[] = [];
  let ok: Json | null = null;
  for (const line of rawLines) {
    const parsed = JSON.parse(line);
    if (parsed.event !== undefined) events.push(parsed);
    if (parsed.ok !== undefined) ok = parsed.ok;
  }
  return { events, ok, rawLines };
}

async function runPoller(
  args: string[],
  env: Record<string, string> = cleanEnv(),
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([pollerBin, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("RS #424: 2-end Facebook Messenger sync E2E (rsale-fb-poller -> rsale-rul-worker)", () => {
  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "rsv4-fb-2end-e2e-"));

    const prePoller = process.env.RSALE_FB_POLLER_BIN || process.env.RUSTSALE_FB_POLLER_BIN;
    if (prePoller && existsSync(prePoller)) {
      pollerBin = prePoller;
    } else {
      const pollerOutDir = join(tmpRoot, "bin-poller");
      const pollerBuild = Bun.spawnSync(["bash", BUILD_POLLER_SCRIPT, pollerOutDir], {
        cwd: REPO_ROOT,
        env: cleanEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (pollerBuild.exitCode !== 0) {
        throw new Error(
          `build-rul-fb-poller.sh failed (${pollerBuild.exitCode}):\nSTDOUT:\n${pollerBuild.stdout.toString()}\nSTDERR:\n${pollerBuild.stderr.toString()}`,
        );
      }
      pollerBin = pollerBuild.stdout.toString().trim().split("\n").pop()!.trim();
    }
    expect(existsSync(pollerBin)).toBe(true);

    const preWorker = process.env.RSALE_WORKER_BIN || process.env.RUSTSALE_WORKER_BIN;
    if (preWorker && existsSync(preWorker)) {
      workerBin = preWorker;
    } else {
      const workerOutDir = join(tmpRoot, "bin-worker");
      const workerBuild = Bun.spawnSync(["bash", BUILD_WORKER_SCRIPT, workerOutDir], {
        cwd: REPO_ROOT,
        env: cleanEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (workerBuild.exitCode !== 0) {
        throw new Error(
          `build-rul-worker.sh failed (${workerBuild.exitCode}):\nSTDOUT:\n${workerBuild.stdout.toString()}\nSTDERR:\n${workerBuild.stderr.toString()}`,
        );
      }
      workerBin = workerBuild.stdout.toString().trim().split("\n").pop()!.trim();
    }
    expect(existsSync(workerBin)).toBe(true);
  });

  afterAll(() => {
    if (tmpRoot && existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("paginated initial sync (>=2 conv pages, >=2 msg pages, inbound/outbound/attachments) is immediately visible in rsale-rul-worker inboxTop, inboxPage & timeline and 2x idempotent", async () => {
    const masterKey = randomBytes(32);
    const activeToken = "EAA_SECRET_2END_ACTIVE_PAGE_TOKEN_424";
    const disabledToken = "EAA_SECRET_2END_DISABLED_PAGE_TOKEN_424";
    const activePageId = "page_e2e_424_active";
    const disabledPageId = "page_e2e_424_disabled";

    const dataDir = join(tmpRoot, "run-initial-sync");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "rustsale.db");

    // 1. Initialize rustsale.db through the REAL rsale-rul-worker `db.open` (exact production schema & WAL).
    const worker = new RulWorkerClient(workerBin, dataDir);
    const dbHandle: number = (await worker.call("db.open", { path: "rustsale.db", mode: "rw" })).h;
    expect(dbHandle).toBeGreaterThan(0);

    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const now = "2026-12-16T00:00:00Z";

    // Seed active Fanpage (enabled=1, valid token, NO conversation checkpoints yet)
    db.query(
      `INSERT INTO channel_accounts
         (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (101, 'messenger', ?, 'Shop Alpha E2E', 1, 'connected', ?, ?)`,
    ).run(activePageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens
         (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (101, ?, ?, 'valid', ?, ?)`,
    ).run(activePageId, sealPageToken(masterKey, 101, activePageId, activeToken), now, now);

    // Seed disabled Fanpage (enabled=0) -> must NEVER be called or synced
    db.query(
      `INSERT INTO channel_accounts
         (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at)
       VALUES (102, 'messenger', ?, 'Shop Disabled E2E', 0, 'connected', ?, ?)`,
    ).run(disabledPageId, now, now);
    db.query(
      `INSERT INTO facebook_page_tokens
         (channel_account_id, page_id, access_token_encrypted, token_status, created_at, updated_at)
       VALUES (102, ?, ?, 'valid', ?, ?)`,
    ).run(disabledPageId, sealPageToken(masterKey, 102, disabledPageId, disabledToken), now, now);

    // Seed one pre-linked CRM lead so inboxTop exercises both `kind: "customer"` and `kind: "unknown"`
    db.query(
      `INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
       VALUES (1, 'Cong Ty Minh Anh', 'Cong Ty Minh Anh', 'New', 0, ?, 'sales', '', '')`,
    ).run(now);
    db.query(
      `INSERT INTO channel_identities
         (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at)
       VALUES (1, 'messenger', 101, 'facebook_psid', 'psid_lead_4', 'Tran Minh', ?, ?)`,
    ).run(now, now);

    // Sanity check: before sync, inboxTop is empty
    const emptyInbox = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 50 });
    expect(emptyInbox.total).toBe(0);
    expect(emptyInbox.items).toEqual([]);

    // 2. Local mock HTTP Graph API with real paging.next (2 conversation pages + 2 message pages on 2 threads)
    let convPage1Hits = 0;
    let convPage2Hits = 0;
    let msgPage2Conv1Hits = 0;
    let msgPage2Conv3Hits = 0;
    let disabledPageHits = 0;
    let incrementalPhase = false;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${server.port}/v26.0`;

        if (url.pathname.includes(disabledPageId)) {
          disabledPageHits++;
          return Response.json({ error: { message: "disabled page should not be called" } }, { status: 500 });
        }

        if (url.pathname === `/v26.0/${activePageId}/conversations`) {
          expect(req.headers.get("authorization")).toBe(`Bearer ${activeToken}`);
          const after = url.searchParams.get("after");

          if (!after) {
            convPage1Hits++;
            if (incrementalPhase) {
              return Response.json({
                data: [
                  {
                    id: "t_e2e_3",
                    updated_time: "2026-12-16T11:00:00+0000",
                    participants: {
                      data: [
                        { id: activePageId, name: "Shop Alpha E2E" },
                        { id: "psid_cust_3", name: "Pham Van C" },
                      ],
                    },
                    messages: {
                      data: [
                        {
                          id: "m_c3_3_followup",
                          message: "Shop oi xac nhan giup em nhe",
                          created_time: "2026-12-16T11:00:00+0000",
                          from: { id: "psid_cust_3", name: "Pham Van C" },
                        },
                      ],
                    },
                  },
                ],
              });
            }
            return Response.json({
              data: [
                // Thread 1 (Page 1): inbound + outbound + image attachment + messages.paging.next (Page 2)
                {
                  id: "t_e2e_1",
                  updated_time: "2026-12-16T10:30:00+0000",
                  participants: {
                    data: [
                      { id: activePageId, name: "Shop Alpha E2E" },
                      { id: "psid_cust_1", name: "Nguyen Van A" },
                    ],
                  },
                  messages: {
                    data: [
                      {
                        id: "m_c1_3_out",
                        message: "Shop da nhan duoc anh, bao gia 500k nhe",
                        created_time: "2026-12-16T10:30:00+0000",
                        from: { id: activePageId, name: "Shop Alpha E2E" },
                        to: { data: [{ id: "psid_cust_1", name: "Nguyen Van A" }] },
                      },
                      {
                        id: "m_c1_2_img",
                        message: "",
                        created_time: "2026-12-16T10:20:00+0000",
                        from: { id: "psid_cust_1", name: "Nguyen Van A" },
                        attachments: {
                          data: [
                            {
                              id: "att_c1_img_1",
                              mime_type: "image/jpeg",
                              name: "mau_ao.jpg",
                              size: 38400,
                              image_data: {
                                url: "https://cdn.example.test/c1_photo.jpg",
                                preview_url: "https://cdn.example.test/c1_thumb.jpg",
                              },
                            },
                          ],
                        },
                      },
                    ],
                    paging: {
                      next: `${base}/t_e2e_1/messages?after=c1_msg_p2`,
                    },
                  },
                },
                // Thread 2 (Page 1): outbound-only / page-echo WITHOUT `participants` field!
                // Customer PSID must be extracted from `messages.data[0].to.data[0]` and inserted into `conversation_participants`.
                {
                  id: "t_e2e_2",
                  updated_time: "2026-12-16T09:30:00+0000",
                  messages: {
                    data: [
                      {
                        id: "m_c2_1_out_only",
                        message: "Chao chi B, shop gui uu dai thang 12",
                        created_time: "2026-12-16T09:30:00+0000",
                        from: { id: activePageId, name: "Shop Alpha E2E" },
                        to: { data: [{ id: "psid_cust_2", name: "Le Thi B" }] },
                      },
                    ],
                  },
                },
              ],
              paging: {
                next: `${base}/${activePageId}/conversations?after=conv_p2`,
              },
            });
          }

          if (after === "conv_p2") {
            convPage2Hits++;
            return Response.json({
              data: [
                // Thread 3 (Page 2): file attachment + messages.paging.next (Page 2)
                {
                  id: "t_e2e_3",
                  updated_time: "2026-12-16T08:40:00+0000",
                  participants: {
                    data: [
                      { id: activePageId, name: "Shop Alpha E2E" },
                      { id: "psid_cust_3", name: "Pham Van C" },
                    ],
                  },
                  messages: {
                    data: [
                      {
                        id: "m_c3_2_pdf",
                        message: "Gui file hoa don",
                        created_time: "2026-12-16T08:40:00+0000",
                        from: { id: "psid_cust_3", name: "Pham Van C" },
                        attachments: {
                          data: [
                            {
                              id: "att_c3_pdf_1",
                              mime_type: "application/pdf",
                              name: "hoa-don.pdf",
                              size: 64200,
                              file_url: "https://cdn.example.test/hoa-don.pdf",
                            },
                          ],
                        },
                      },
                    ],
                    paging: {
                      next: `${base}/t_e2e_3/messages?after=c3_msg_p2`,
                    },
                  },
                },
                // Thread 4 (Page 2): linked to pre-existing CRM lead + sticker attachment
                {
                  id: "t_e2e_4",
                  updated_time: "2026-12-16T07:50:00+0000",
                  participants: {
                    data: [
                      { id: activePageId, name: "Shop Alpha E2E" },
                      { id: "psid_lead_4", name: "Tran Minh" },
                    ],
                  },
                  messages: {
                    data: [
                      {
                        id: "m_c4_1_sticker",
                        message: "Anh dat them 2 bo nua",
                        created_time: "2026-12-16T07:50:00+0000",
                        from: { id: "psid_lead_4", name: "Tran Minh" },
                        sticker: "https://cdn.example.test/sticker_ok.png",
                      },
                    ],
                  },
                },
              ],
            });
          }
        }

        // Message Page 2 for Thread 1 (older messages, including +0700 timezone conversion)
        if (url.pathname === "/v26.0/t_e2e_1/messages" && url.searchParams.get("after") === "c1_msg_p2") {
          msgPage2Conv1Hits++;
          return Response.json({
            data: [
              {
                id: "m_c1_1_in",
                message: "Chao shop, em hoi san pham A",
                created_time: "2026-12-16T17:10:00+0700", // -> 2026-12-16T10:10:00Z
                from: { id: "psid_cust_1", name: "Nguyen Van A" },
              },
              {
                id: "m_c1_0_oldest",
                message: "Tin nhan cu nhat trang 2",
                created_time: "2026-12-16T10:00:00+0000",
                from: { id: "psid_cust_1", name: "Nguyen Van A" },
              },
            ],
          });
        }

        // Message Page 2 for Thread 3 (older outbound + inbound messages)
        if (url.pathname === "/v26.0/t_e2e_3/messages" && url.searchParams.get("after") === "c3_msg_p2") {
          msgPage2Conv3Hits++;
          return Response.json({
            data: [
              {
                id: "m_c3_1_out",
                message: "Anh gui giup em file PDF nhe",
                created_time: "2026-12-16T08:20:00+0000",
                from: { id: activePageId, name: "Shop Alpha E2E" },
                to: { data: [{ id: "psid_cust_3", name: "Pham Van C" }] },
              },
              {
                id: "m_c3_0_in",
                message: "Em can xuat hoa don",
                created_time: "2026-12-16T08:10:00+0000",
                from: { id: "psid_cust_3", name: "Pham Van C" },
              },
            ],
          });
        }

        // Avatar enrichment requests (/{psid}?fields=...) return harmless 200 with valid HTTPS profile_pic
        if (url.pathname.startsWith("/v26.0/psid_")) {
          const psid = url.pathname.slice("/v26.0/".length);
          return Response.json({
            id: psid,
            profile_pic: `https://cdn.example.test/avatars/${psid}.jpg`,
          });
        }

        return Response.json({ data: [] });
      },
    });

    const pollerEnv = cleanEnv({
      RUSTSALE_SECRET_FACEBOOK_VAULT_KEY: masterKey.toString("base64"),
    });
    const pollerArgs = [
      "--data-dir",
      dataDir,
      "--secret-store",
      "env",
      "--once",
      "--graph-base-url",
      `http://127.0.0.1:${server.port}/v26.0`,
    ];

    try {
      // 3. Run 1: REAL rsale-fb-poller --once initial sync
      const r1 = await runPoller(pollerArgs, pollerEnv);
      expect(r1.exitCode).toBe(0);
      expect(r1.stdout).not.toContain(activeToken);
      expect(r1.stderr).not.toContain(activeToken);
      expect(r1.stdout).not.toContain(disabledToken);
      expect(r1.stderr).not.toContain(disabledToken);

      const p1 = parsePollerLines(r1.stdout);
      expect(p1.ok).not.toBeNull();
      expect(JSON.parse(p1.rawLines[p1.rawLines.length - 1]!).ok).toBeDefined();
      const s1 = p1.ok!;
      expect(s1.messenger_pages_synced).toBe(1);
      expect(s1.messenger_conversations_checked).toBe(4);
      expect(s1.messenger_messages_ingested).toBe(9);
      expect(Array.isArray(s1.messenger_updated_conversation_ids)).toBe(true);
      expect(s1.messenger_updated_conversation_ids.length).toBe(4);

      // Verify real Graph pagination happened on BOTH conversation pages and BOTH message pages, and 0 disabled hits
      expect(convPage1Hits).toBe(1);
      expect(convPage2Hits).toBe(1);
      expect(msgPage2Conv1Hits).toBe(1);
      expect(msgPage2Conv3Hits).toBe(1);
      expect(disabledPageHits).toBe(0);

      // Map external_thread_id -> DB conversation ID and verify stdout JSON matches exactly
      const convRows = db
        .query(`SELECT id, external_thread_id, last_message_at, last_synced_at FROM channel_conversations ORDER BY id ASC`)
        .all() as Array<{ id: number; external_thread_id: string; last_message_at: string; last_synced_at: string }>;
      expect(convRows.length).toBe(4);
      const idByThread = new Map(convRows.map((c) => [c.external_thread_id, c.id]));
      expect([...s1.messenger_updated_conversation_ids].sort((a: number, b: number) => a - b)).toEqual(
        convRows.map((c) => c.id).sort((a, b) => a - b),
      );
      // RS #437: profile invalidation events emitted BEFORE final {"ok":...} for all 4 enriched avatars
      const profEvents1 = p1.events.filter(
        (e) => e.event === "conversation-invalidated" && e.data?.reason === "profile",
      );
      expect(profEvents1).toHaveLength(4);
      expect(profEvents1.map((e) => e.data.conversationId).sort((a: number, b: number) => a - b)).toEqual(
        convRows.map((c) => c.id).sort((a, b) => a - b),
      );
      for (const ev of profEvents1) {
        expect(ev.data).toMatchObject({
          leadId: null,
          channel: "messenger",
          reason: "profile",
          messageId: null,
        });
      }

      // Verify every conversation (including outbound-only t_e2e_2 without `participants`) has a conversation_participants row
      for (const c of convRows) {
        const partCount = (
          db.query(`SELECT COUNT(*) AS cnt FROM conversation_participants WHERE conversation_id = ?`).get(c.id) as any
        ).cnt;
        expect(partCount).toBe(1);
      }

      // 4. Query REAL rsale-rul-worker on the EXACT SAME SQLite DB!
      const inboxTop = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 50 });
      expect(inboxTop.total).toBe(4);
      expect(inboxTop.items.length).toBe(4);

      // inboxTop sorts most-recent first: t_e2e_1 (10:30) > t_e2e_2 (09:30) > t_e2e_3 (08:40) > t_e2e_4 (07:50)
      expect(inboxTop.items.map((it: any) => it.title)).toEqual([
        "Nguyen Van A",
        "Le Thi B",
        "Pham Van C",
        "Cong Ty Minh Anh",
      ]);
      expect(inboxTop.items.map((it: any) => it.kind)).toEqual([
        "unknown",
        "unknown",
        "unknown",
        "customer",
      ]);
      expect(inboxTop.items[0].lastMessagePreview).toBe("Shop da nhan duoc anh, bao gia 500k nhe");
      expect(inboxTop.items[0].lastMessageAt).toBe("2026-12-16T10:30:00Z");
      expect(inboxTop.items[0].channels).toEqual([{ channel: "messenger", messageCount: 4, unreadCount: 0 }]);
      expect(inboxTop.items[1].lastMessagePreview).toBe("Chao chi B, shop gui uu dai thang 12");
      expect(inboxTop.items[1].channels).toEqual([{ channel: "messenger", messageCount: 1, unreadCount: 0 }]);
      expect(inboxTop.items[2].lastMessagePreview).toBe("Gui file hoa don");
      expect(inboxTop.items[2].channels).toEqual([{ channel: "messenger", messageCount: 3, unreadCount: 0 }]);
      expect(inboxTop.items[3].leadId).toBe(1);
      expect(inboxTop.items[3].channels).toEqual([{ channel: "messenger", messageCount: 1, unreadCount: 1 }]);

      for (const it of inboxTop.items) {
        expect(it.replyTargets.length).toBe(1);
        expect(it.replyTargets[0].channel).toBe("messenger");
        expect(it.replyTargets[0].channelAccountId).toBe(101);
        expect(it.replyTargets[0].accountDisplayName).toBe("Shop Alpha E2E");
      }

      // Also verify `conversations.inboxPage` returns all 4 conversations
      const inboxPage = await worker.call("conversations.inboxPage", { h: dbHandle, offset: 0, limit: 50 });
      expect(Array.isArray(inboxPage)).toBe(true);
      expect(inboxPage.length).toBe(4);

      // 5. Verify `conversations.timeline` for EACH conversation via REAL rsale-rul-worker
      const tl1 = await worker.call("conversations.timeline", {
        h: dbHandle,
        conversationId: idByThread.get("t_e2e_1")!,
        limit: 50,
      });
      expect(tl1.items.length).toBe(4);
      expect(tl1.items.map((m: any) => m.occurredAt)).toEqual([
        "2026-12-16T10:00:00Z",
        "2026-12-16T10:10:00Z",
        "2026-12-16T10:20:00Z",
        "2026-12-16T10:30:00Z",
      ]);
      expect(tl1.items.map((m: any) => m.direction)).toEqual(["inbound", "inbound", "inbound", "outbound"]);
      expect(tl1.items.map((m: any) => m.textContent)).toEqual([
        "Tin nhan cu nhat trang 2",
        "Chao shop, em hoi san pham A",
        "",
        "Shop da nhan duoc anh, bao gia 500k nhe",
      ]);
      expect(tl1.items[0].senderDisplayName).toBe("Nguyen Van A");
      expect(tl1.items[2].contentType).toBe("image");
      expect(tl1.items[2].attachments.length).toBe(1);
      expect(tl1.items[2].attachments[0]).toMatchObject({
        mediaType: "image",
        mimeType: "image/jpeg",
        fileName: "mau_ao.jpg",
        sizeBytes: 38400,
        remoteUrl: "https://cdn.example.test/c1_photo.jpg",
        thumbnailUrl: "https://cdn.example.test/c1_thumb.jpg",
      });
      expect(tl1.items[3].senderIdentityId).toBeNull();
      expect(tl1.items[3].status).toBe("sent");

      const tl2 = await worker.call("conversations.timeline", {
        h: dbHandle,
        conversationId: idByThread.get("t_e2e_2")!,
        limit: 50,
      });
      expect(tl2.items.length).toBe(1);
      expect(tl2.items[0]).toMatchObject({
        channel: "messenger",
        direction: "outbound",
        status: "sent",
        senderIdentityId: null,
        textContent: "Chao chi B, shop gui uu dai thang 12",
        occurredAt: "2026-12-16T09:30:00Z",
      });

      const tl3 = await worker.call("conversations.timeline", {
        h: dbHandle,
        conversationId: idByThread.get("t_e2e_3")!,
        limit: 50,
      });
      expect(tl3.items.length).toBe(3);
      expect(tl3.items.map((m: any) => m.occurredAt)).toEqual([
        "2026-12-16T08:10:00Z",
        "2026-12-16T08:20:00Z",
        "2026-12-16T08:40:00Z",
      ]);
      expect(tl3.items.map((m: any) => m.direction)).toEqual(["inbound", "outbound", "inbound"]);
      expect(tl3.items.map((m: any) => m.textContent)).toEqual([
        "Em can xuat hoa don",
        "Anh gui giup em file PDF nhe",
        "Gui file hoa don",
      ]);
      expect(tl3.items[2].attachments.length).toBe(1);
      expect(tl3.items[2].attachments[0]).toMatchObject({
        mediaType: "file",
        mimeType: "application/pdf",
        fileName: "hoa-don.pdf",
        sizeBytes: 64200,
        remoteUrl: "https://cdn.example.test/hoa-don.pdf",
      });

      const tl4 = await worker.call("conversations.timeline", {
        h: dbHandle,
        conversationId: idByThread.get("t_e2e_4")!,
        limit: 50,
      });
      expect(tl4.items.length).toBe(1);
      expect(tl4.items[0]).toMatchObject({
        channel: "messenger",
        direction: "inbound",
        contentType: "sticker",
        textContent: "Anh dat them 2 bo nua",
        occurredAt: "2026-12-16T07:50:00Z",
      });
      expect(tl4.items[0].attachments.length).toBe(1);
      expect(tl4.items[0].attachments[0]).toMatchObject({
        mediaType: "sticker",
        remoteUrl: "https://cdn.example.test/sticker_ok.png",
      });

      // 6. Run 2: Re-run `rsale-fb-poller --once` -> strict idempotency (checkpoint skip + 0 duplicate messages)
      const r2 = await runPoller(pollerArgs, pollerEnv);
      expect(r2.exitCode).toBe(0);
      const s2 = JSON.parse(r2.stdout.trim()).ok;
      expect(s2.messenger_pages_synced).toBe(1);
      expect(s2.messenger_messages_ingested).toBe(0);
      expect(s2.messenger_updated_conversation_ids).toEqual([]);
      // Checkpoint skipped page 1 conversations -> 0 extra message pagination requests
      expect(msgPage2Conv1Hits).toBe(1);
      expect(msgPage2Conv3Hits).toBe(1);

      // 7. Run 3: Force full re-scan by clearing checkpoints -> STILL strict idempotency (0 duplicates in DB & worker!)
      db.exec(`UPDATE channel_conversations SET last_synced_at = NULL`);
      const r3 = await runPoller(pollerArgs, pollerEnv);
      expect(r3.exitCode).toBe(0);
      const s3 = JSON.parse(r3.stdout.trim()).ok;
      expect(s3.messenger_pages_synced).toBe(1);
      expect(s3.messenger_conversations_checked).toBe(4);
      expect(s3.messenger_messages_ingested).toBe(0);
      expect(s3.messenger_updated_conversation_ids).toEqual([]);

      // Re-verify through REAL rsale-rul-worker: zero duplicates in inboxTop & all 4 timelines
      const inboxAfter = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 50 });
      expect(inboxAfter.total).toBe(4);
      expect(inboxAfter.items.length).toBe(4);

      const expectedCounts: Array<[string, number]> = [
        ["t_e2e_1", 4],
        ["t_e2e_2", 1],
        ["t_e2e_3", 3],
        ["t_e2e_4", 1],
      ];
      for (const [tid, count] of expectedCounts) {
        const tl = await worker.call("conversations.timeline", {
          h: dbHandle,
          conversationId: idByThread.get(tid)!,
          limit: 50,
        });
        expect(tl.items.length).toBe(count);
      }

      // Verify exact DB row counts (0 duplicate attachments/messages/participants)
      expect((db.query(`SELECT COUNT(*) AS c FROM messages`).get() as any).c).toBe(9);
      expect((db.query(`SELECT COUNT(*) AS c FROM message_attachments`).get() as any).c).toBe(3);
      expect((db.query(`SELECT COUNT(*) AS c FROM conversation_participants`).get() as any).c).toBe(4);

      // 8. Run 4: Incremental update on t_e2e_3 -> worker inboxTop promotes Pham Van C to top & timeline includes new msg
      incrementalPhase = true;
      const r4 = await runPoller(pollerArgs, pollerEnv);
      expect(r4.exitCode).toBe(0);
      const s4 = JSON.parse(r4.stdout.trim()).ok;
      expect(s4.messenger_pages_synced).toBe(1);
      expect(s4.messenger_messages_ingested).toBe(1);
      expect(s4.messenger_updated_conversation_ids).toEqual([idByThread.get("t_e2e_3")!]);

      const inboxAfterInc = await worker.call("conversations.inboxTop", { h: dbHandle, limit: 50 });
      expect(inboxAfterInc.total).toBe(4);
      expect(inboxAfterInc.items[0].title).toBe("Pham Van C");
      expect(inboxAfterInc.items[0].lastMessagePreview).toBe("Shop oi xac nhan giup em nhe");
      expect(inboxAfterInc.items[0].lastMessageAt).toBe("2026-12-16T11:00:00Z");

      const tl3AfterInc = await worker.call("conversations.timeline", {
        h: dbHandle,
        conversationId: idByThread.get("t_e2e_3")!,
        limit: 50,
      });
      expect(tl3AfterInc.items.length).toBe(4);
      expect(tl3AfterInc.items[3]).toMatchObject({
        direction: "inbound",
        textContent: "Shop oi xac nhan giup em nhe",
        occurredAt: "2026-12-16T11:00:00Z",
      });
    } finally {
      server.stop(true);
      db.close();
      await worker.call("db.close", { h: dbHandle }).catch(() => {});
      await worker.close();
    }
  });
});
