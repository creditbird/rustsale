/**
 * RS #542 tests for rsale-rul-worker:
 *   1) conversations.timeline returns full original textContent AND attachments for removed/recalled messages.
 *   2) conversations.inboxPage displays '🎂 ' || title for Zalo chat.ecard (across lead, unknown identity, group).
 *   3) conversations.inboxPage keeps 'Tin nhắn đã được thu hồi' for removed/recalled messages even when
 *      original text_content is preserved (or when a chat.ecard is recalled).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-worker.sh");

function ensureWorkerBin(): string {
  const envBin = process.env.RSALE_RUL_WORKER_BIN || process.env.RUSTSALE_RUL_WORKER_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const outDir = join(tmpdir(), `rsale-worker-rs542-${process.pid}`);
  const r = spawnSync("bash", [BUILD_SCRIPT, outDir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`build failed: ${r.stderr}\n${r.stdout}`);
  return r.stdout.trim().split(/\r?\n/).pop()!;
}

class RulWorkerClient {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private pending = new Map<string, (v: any) => void>();
  private seq = 0;

  constructor(bin: string, cwd: string) {
    this.proc = spawn(bin, [], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.pending.get(String(msg.id));
        if (cb) {
          this.pending.delete(String(msg.id));
          cb(msg);
        }
      }
    });
  }

  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = `w542-${++this.seq}`;
    const res = await new Promise<any>((resolveP, rejectP) => {
      const t = setTimeout(() => rejectP(new Error(`timeout ${op}`)), 15000);
      this.pending.set(id, (msg) => {
        clearTimeout(t);
        resolveP(msg);
      });
      this.proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
    });
    if (res.err) throw new Error(`${op} failed: ${JSON.stringify(res.err)}`);
    return res.ok;
  }

  close(): void {
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

describe("RS #542 rsale-rul-worker: timeline recalled content + inboxPage chat.ecard & recall preview", () => {
  let tmpDir: string;
  let dbPath: string;
  let worker: RulWorkerClient;
  let h = 0;

  const ids = {
    convLeadEcard: 0,
    convUnkEcard: 0,
    convGrpEcard: 0,
    convLeadRecall: 0,
    convUnkRecall: 0,
    convGrpRecall: 0,
    convEcardNoTitle: 0,
    convEcardRecalled: 0,
  };

  beforeAll(async () => {
    const bin = ensureWorkerBin();
    tmpDir = mkdtempSync(join(tmpdir(), "rs542-worker-"));
    dbPath = join(tmpDir, "rsale.db");
    worker = new RulWorkerClient(bin, tmpDir);

    const opened = await worker.call("db.open", { path: "rsale.db" });
    h = Number(opened?.h ?? opened);
    const db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const now = "2026-12-22T02:00:00.000Z";

    const accZalo = Number(
      db
        .query("INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES ('zalo', 'zalo-542', 'Zalo 542', 1, 'connected', ?, ?)")
        .run(now, now).lastInsertRowid,
    );
    const accWa = Number(
      db
        .query("INSERT INTO channel_accounts (channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES ('whatsapp', 'wa-542', 'WA 542', 1, 'connected', ?, ?)")
        .run(now, now).lastInsertRowid,
    );

    const mkLeadConv = (accId: number, channel: string, key: string, name: string) => {
      const leadId = Number(
        db.query("INSERT INTO leads (name, company, status, last_activity, owner, email, phone) VALUES (?, '', 'New', ?, '', '', '')").run(name, now).lastInsertRowid,
      );
      const idId = Number(
        db
          .query("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, link_source, created_at, updated_at) VALUES (?, ?, ?, 'phone', ?, ?, 'manual', ?, ?)")
          .run(leadId, channel, accId, key, name, now, now).lastInsertRowid,
      );
      const cid = Number(
        db
          .query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?)")
          .run(accId, key, name, now, now, now).lastInsertRowid,
      );
      db.query("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)").run(cid, idId, now);
      return { cid, idId };
    };

    const mkUnkConv = (accId: number, channel: string, key: string, name: string) => {
      const idId = Number(
        db
          .query("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, link_source, created_at, updated_at) VALUES (NULL, ?, ?, 'phone', ?, ?, 'unlinked', ?, ?)")
          .run(channel, accId, key, name, now, now).lastInsertRowid,
      );
      const cid = Number(
        db
          .query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?, ?, 'direct', ?, 'active', ?, ?, ?)")
          .run(accId, key, name, now, now, now).lastInsertRowid,
      );
      db.query("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at) VALUES (?, ?, 'member', ?)").run(cid, idId, now);
      return { cid, idId };
    };

    const mkGrpConv = (accId: number, key: string, title: string) => {
      const cid = Number(
        db
          .query("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, status, last_message_at, created_at, updated_at) VALUES (?, ?, 'group', ?, 'active', ?, ?, ?)")
          .run(accId, key, title, now, now, now).lastInsertRowid,
      );
      return { cid };
    };

    const ecardJson = JSON.stringify({
      msgType: "chat.ecard",
      title: "22/12 Sinh nhật của Hoàng Đức Ánh",
      description: "Hãy gửi lời chúc tốt đẹp!",
    });

    // 1. Lead / Unknown / Group with Zalo chat.ecard
    const le = mkLeadConv(accZalo, "zalo", "z-lead-ecard", "Lead Ecard");
    ids.convLeadEcard = le.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'ec-1', 'text', 'Hãy gửi lời chúc tốt đẹp!', ?, 'received', ?, ?)").run(le.cid, le.idId, ecardJson, now, now);

    const ue = mkUnkConv(accZalo, "zalo", "z-unk-ecard", "Unk Ecard");
    ids.convUnkEcard = ue.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'ec-2', 'text', 'Hãy gửi lời chúc tốt đẹp!', ?, 'received', ?, ?)").run(ue.cid, ue.idId, ecardJson, now, now);

    const ge = mkGrpConv(accZalo, "z-grp-ecard", "Group Ecard");
    ids.convGrpEcard = ge.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, provider_timestamp, ingested_at) VALUES (?, NULL, 'inbound', 'ec-3', 'text', 'Hãy gửi lời chúc tốt đẹp!', ?, 'received', ?, ?)").run(ge.cid, ecardJson, now, now);

    // 2. Lead / Unknown / Group with recalled WA message whose original text_content + attachment are preserved
    const lr = mkLeadConv(accWa, "whatsapp", "84901111111@s.whatsapp.net", "Lead Recall");
    ids.convLeadRecall = lr.cid;
    const midLr = Number(
      db
        .query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, removed_at, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'wa-rev-1', 'video', 'Noi dung goc bi thu hoi', '{}', 'removed', ?, ?, ?)")
        .run(lr.cid, lr.idId, now, now, now).lastInsertRowid,
    );
    db.query("INSERT INTO message_attachments (message_id, attachment_type, file_name, mime_type, size_bytes, remote_url, created_at) VALUES (?, 'video', 'secret.mp4', 'video/mp4', 12345, 'https://mmg.whatsapp.net/v/1', ?)").run(midLr, now);

    const ur = mkUnkConv(accWa, "whatsapp", "84902222222@s.whatsapp.net", "Unk Recall");
    ids.convUnkRecall = ur.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, removed_at, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'wa-rev-2', 'text', 'Goc cua nguoi la', '{}', 'removed', ?, ?, ?)").run(ur.cid, ur.idId, now, now, now);

    const gr = mkGrpConv(accWa, "120363000001@g.us", "Group Recall");
    ids.convGrpRecall = gr.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, removed_at, provider_timestamp, ingested_at) VALUES (?, NULL, 'inbound', 'wa-rev-3', 'text', 'Goc trong nhom', '{}', 'recalled', NULL, ?, ?)").run(gr.cid, now, now);

    // 3. chat.ecard without title -> falls back to text_content
    const ent = mkLeadConv(accZalo, "zalo", "z-ecard-notitle", "Ecard NoTitle");
    ids.convEcardNoTitle = ent.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'ec-4', 'text', 'Hãy gửi lời chúc tốt đẹp!', '{\"msgType\":\"chat.ecard\"}', 'received', ?, ?)").run(ent.cid, ent.idId, now, now);

    // 4. Recalled chat.ecard -> must still show 'Tin nhắn đã được thu hồi'
    const er = mkLeadConv(accZalo, "zalo", "z-ecard-recalled", "Ecard Recalled");
    ids.convEcardRecalled = er.cid;
    db.query("INSERT INTO messages (conversation_id, sender_identity_id, direction, provider_message_id, content_type, text_content, content_json, status, removed_at, provider_timestamp, ingested_at) VALUES (?, ?, 'inbound', 'ec-5', 'text', 'Hãy gửi lời chúc tốt đẹp!', ?, 'removed', ?, ?, ?)").run(er.cid, er.idId, ecardJson, now, now, now);

    db.close();
  });

  afterAll(async () => {
    try {
      await worker?.call("db.close", { h });
    } catch {}
    worker?.close();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("conversations.timeline returns full original textContent and attachments for removed/recalled messages", async () => {
    const tl = await worker.call("conversations.timeline", { h, conversationId: ids.convLeadRecall, limit: 20 });
    expect(tl.items.length).toBe(1);
    const m = tl.items[0];
    expect(m.status).toBe("removed");
    expect(m.removedAt).toBeTruthy();
    expect(m.textContent).toBe("Noi dung goc bi thu hoi");
    expect(m.attachments.length).toBe(1);
    expect(m.attachments[0].fileName).toBe("secret.mp4");
    expect(m.attachments[0].mediaType).toBe("video");
  });

  test("conversations.inboxPage shows '🎂 <title>' for Zalo chat.ecard and 'Tin nhắn đã được thu hồi' for recalled messages across lead/unknown/group", async () => {
    const page: any[] = await worker.call("conversations.inboxPage", { h, limit: 200 });
    const byName = new Map<string, any>();
    for (const row of page) {
      const label = row.displayName ?? row.title ?? "";
      byName.set(label, row);
    }

    // Zalo chat.ecard preview across all 3 sections
    expect(byName.get("Lead Ecard")?.lastMessagePreview).toBe("🎂 22/12 Sinh nhật của Hoàng Đức Ánh");
    expect(byName.get("Unk Ecard")?.lastMessagePreview).toBe("🎂 22/12 Sinh nhật của Hoàng Đức Ánh");
    expect(byName.get("Group Ecard")?.lastMessagePreview).toBe("🎂 22/12 Sinh nhật của Hoàng Đức Ánh");

    // chat.ecard without title falls back to text_content
    expect(byName.get("Ecard NoTitle")?.lastMessagePreview).toBe("Hãy gửi lời chúc tốt đẹp!");

    // Recalled messages NEVER leak original text_content in inboxPage preview
    expect(byName.get("Lead Recall")?.lastMessagePreview).toBe("Tin nhắn đã được thu hồi");
    expect(byName.get("Unk Recall")?.lastMessagePreview).toBe("Tin nhắn đã được thu hồi");
    expect(byName.get("Group Recall")?.lastMessagePreview).toBe("Tin nhắn đã được thu hồi");
    expect(byName.get("Ecard Recalled")?.lastMessagePreview).toBe("Tin nhắn đã được thu hồi");
  });
});
