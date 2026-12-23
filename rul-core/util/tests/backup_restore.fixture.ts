// RS-V4 #422 (Mui 2): fixtures + NDJSON harness for the Backup & Restore e2e suite. Everything lives under /tmp (callers pass
// the directories); nothing here ever touches a real rustsale.db.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import zlib from "node:zlib";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

export const SECRETS = ["ZSECRET_COOKIE_7f3a", "FBTOKEN_9c1d_secret", "SMTPPASS_hunter2_x", "WA_NOISE_KEY_5b", "LICENSE_KEY_ABCD-1234", "API_TOKEN_zz81", "EMAIL_ACC_SECRET_9z4b"];

/** Applies the full v4 schema (statements are separated by `-- @@` lines) to a fresh database file. */
export function createSchema(path: string): Database {
  const db = new Database(path, { create: true });
  for (const part of readFileSync(SCHEMA, "utf8").split(/^-- @@.*$/m)) if (part.trim()) db.exec(part);
  return db;
}

const NOW = "2026-12-01T10:00:00Z";
export const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;

export interface SeedInfo { messages: number; conversations: number; leads: number; accounts: number }

/** 4 channels x (1 account, 1 conversation, `perConv` messages incl. a reply, attachment and reaction) + CRM + secrets. */
export function seedFull(db: Database, opts: { perConv?: number; secrets?: boolean; textLen?: number } = {}): SeedInfo {
  const perConv = opts.perConv ?? 3;
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("BEGIN");
  const lead = db.query("INSERT INTO leads(name,company,status,value,last_activity,owner,email,phone) VALUES('Nguyen Van A','ACME','new',1.5,?,?,?,?)");
  lead.run(NOW, "owner", "a@example.com", "0900000000");
  db.query("INSERT INTO categories(name) VALUES('VIP')").run();
  for (const [i, ch] of ["zalo", "whatsapp", "messenger", "email"].entries())
    db.query("INSERT INTO templates(name,channel,content,created_at,updated_at) VALUES(?,?,?,?,?)").run(`tpl-${i}`, ch, `Xin chao ${i}`, NOW, NOW);
  const accIns = db.query("INSERT INTO channel_accounts(channel,provider_account_key,display_name,enabled,connection_status,created_at,updated_at,self_external_id) VALUES(?,?,?,1,'connected',?,?,?)");
  const convIns = db.query("INSERT INTO channel_conversations(channel_account_id,external_thread_id,kind,title,status,last_message_at,created_at,updated_at) VALUES(?,?,?,?,'active',?,?,?)");
  const idIns = db.query("INSERT INTO channel_identities(lead_id,channel,channel_account_id,identity_namespace,external_id,display_name,link_source,created_at,updated_at) VALUES(1,?,?,?,?,?,'manual',?,?)");
  const msgIns = db.query("INSERT INTO messages(conversation_id,sender_identity_id,direction,provider_message_id,content_type,text_content,provider_timestamp,ingested_at,status,reply_to_message_id) VALUES(?,?,?,?,'text',?,?,?,'received',?)");
  let msgs = 0;
  const filler = opts.textLen ? "x".repeat(0) : "";
  for (const [i, ch] of CHANNELS.entries()) {
    const acc = Number(accIns.run(ch, `${ch}-acc-1`, `Acct ${ch}`, NOW, NOW, ch === "zalo" ? "zuid-1" : null).lastInsertRowid);
    const conv = Number(convIns.run(acc, `thread-${ch}`, ch === "email" ? "email_thread" : "direct", `Chat ${ch}`, NOW, NOW, NOW).lastInsertRowid);
    const ident = Number(idIns.run(ch, acc, ch, `ext-${ch}`, `Peer ${ch}`, NOW, NOW).lastInsertRowid);
    let first = 0;
    for (let k = 0; k < perConv; k++) {
      const body = opts.textLen ? randomText(opts.textLen) : `tin nhan ${ch} ${k}${filler}`;
      const id = Number(msgIns.run(conv, ident, k % 2 ? "outbound" : "inbound", `pm-${ch}-${k}`, body, `2026-12-01T10:0${k % 10}:00Z`, NOW, k === 2 ? first : null).lastInsertRowid);
      if (k === 0) first = id;
      msgs++;
      if (k === 0 && i < 4) {
        db.query("INSERT INTO message_attachments(message_id,attachment_type,file_name,mime_type,size_bytes,remote_url,created_at) VALUES(?,?,?,?,?,?,?)").run(id, "image", "a.png", "image/png", 10, `https://example.invalid/${ch}.png`, NOW);
        db.query("INSERT INTO message_reactions(message_id,actor_external_id,reaction,count) VALUES(?,?,?,1)").run(id, `ext-${ch}`, "heart");
      }
      if (k === 1) {
        db.query("INSERT INTO conversation_deltas(conversation_id,channel,message_id,payload_json,created_at_ms) VALUES(?,?,?,?,1)").run(conv, ch, id, "{}");
        db.query("INSERT INTO message_outbox_jobs(id,message_id,channel_account_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)").run(`job-${ch}`, id, acc, NOW, NOW);
      }
    }
    if (opts.secrets !== false) {
      if (ch === "zalo") db.query("INSERT INTO zalo_sessions(imei,user_agent,cookies_json,language,auth_status,zalo_uid,channel_account_id) VALUES('imei-1','UA',?,'vi','ok','zuid-1',?)").run(JSON.stringify({ zpw_sek: SECRETS[0] }), acc);
      if (ch === "whatsapp") db.query("INSERT INTO whatsapp_sessions(channel_account_id,account_key,phone_number,session_db_filename,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(acc, "wa-key", "+84900000000", `wa_${SECRETS[3]}.db`, NOW, NOW);
      if (ch === "messenger") db.query("INSERT INTO facebook_page_tokens(channel_account_id,page_id,access_token_encrypted,created_at,updated_at) VALUES(?,?,?,?,?)").run(acc, "page-1", SECRETS[1], NOW, NOW);
      if (ch === "email") {
        db.query("INSERT INTO smtp_servers(name,host,port,username,password,from_email,from_name,security,created_at) VALUES('s','h.invalid',587,'u',?,'a@b.c','n','starttls',?)").run(SECRETS[2], NOW);
        db.exec(`CREATE TABLE IF NOT EXISTS email_accounts (channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT, legacy_smtp_server_id INTEGER UNIQUE, auth_type TEXT NOT NULL DEFAULT 'app_password', from_email TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL DEFAULT 587, smtp_security TEXT NOT NULL DEFAULT 'STARTTLS', smtp_username TEXT NOT NULL DEFAULT '', imap_enabled INTEGER NOT NULL DEFAULT 0, imap_host TEXT, imap_port INTEGER DEFAULT 993, imap_security TEXT DEFAULT 'TLS', imap_username TEXT, sync_folders_json TEXT NOT NULL DEFAULT '["INBOX"]', last_uidvalidity INTEGER, last_uid INTEGER DEFAULT 0, signature_text TEXT DEFAULT '', secret_ref TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
        db.query("INSERT INTO email_accounts(channel_account_id,legacy_smtp_server_id,from_email,from_name,smtp_host,smtp_port,smtp_security,smtp_username,secret_ref,created_at,updated_at) VALUES(?,1,'a@b.c','n','h.invalid',587,'STARTTLS','u',?,?,?)").run(acc, SECRETS[6], NOW, NOW);
      }
    }
  }
  if (opts.secrets !== false) {
    db.query("INSERT INTO app_metadata(key,value) VALUES(?,?),(?,?),(?,?)").run("license_key", SECRETS[4], "api_token_main", SECRETS[5], "ui_theme", "dark");
  }
  db.exec("COMMIT");
  return { messages: msgs, conversations: 4, leads: 1, accounts: 4 };
}

function randomText(n: number): string {
  const b = new Uint8Array(Math.ceil(n / 2));
  crypto.getRandomValues(b);
  return Buffer.from(b).toString("hex").slice(0, n);
}

/** Seeds `msgs` messages (random text) into the first conversation of an already-seeded db, for the streaming/perf test. */
export function bulkMessages(db: Database, msgs: number, textLen: number): void {
  db.exec("BEGIN");
  const ins = db.query("INSERT INTO messages(conversation_id,sender_identity_id,direction,provider_message_id,content_type,text_content,provider_timestamp,ingested_at,status) VALUES(1,1,'inbound',?,'text',?,?,?,'received')");
  for (let i = 0; i < msgs; i++) ins.run(`bulk-${i}`, randomText(textLen), NOW, NOW);
  db.exec("COMMIT");
}

// ---------------------------------------------------------------------------------------------------------------------
// Minimal PKWARE ZIP reader/writer (for hostile-archive fixtures)
// ---------------------------------------------------------------------------------------------------------------------
export function crc32(buf: Uint8Array): number {
  return zlib.crc32 ? zlib.crc32(buf) >>> 0 : slowCrc(buf);
}
function slowCrc(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of buf) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZEntry { name: string; data: Buffer; method?: 0 | 8; crc?: number; usize?: number }

export function buildZip(entries: ZEntry[]): Buffer {
  const parts: Buffer[] = []; const cd: Buffer[] = []; let off = 0;
  for (const e of entries) {
    const method = e.method ?? 8;
    const comp = method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const name = Buffer.from(e.name);
    const crc = e.crc ?? crc32(e.data);
    const usize = e.usize ?? e.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0x21000000 >>> 0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(usize, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(0x21000000 >>> 0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(usize, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    cd.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cdb = Buffer.concat(cd); const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdb.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdb, eocd]);
}

/** Reads every entry of a (small, well-formed) ZIP: name, method, declared sizes and the inflated bytes. */
export function readZip(buf: Buffer): Array<{ name: string; method: number; csize: number; usize: number; crc: number; data: Buffer }> {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("no EOCD");
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const out = [];
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString();
    const ds = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(ds, ds + csize);
    out.push({ name, method, csize, usize, crc, data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nl + el + cl;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Interactive NDJSON worker (one process, sequential requests)
// ---------------------------------------------------------------------------------------------------------------------
export class Worker {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private seq = 0;
  constructor(bin: string, readonly dataDir: string) {
    this.proc = Bun.spawn([bin, "--data-dir", dataDir], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }
  get pid(): number { return this.proc.pid; }
  async call(op: string, args: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    (this.proc.stdin as any).write(JSON.stringify({ id, op, args }) + "\n");
    (this.proc.stdin as any).flush();
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) { const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1); return JSON.parse(line); }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("worker closed stdout");
      this.buf += new TextDecoder().decode(value);
    }
  }
  /** Peak resident set (VmHWM) of the worker in KiB. */
  peakRssKb(): number {
    const m = /VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${this.proc.pid}/status`, "utf8"));
    return m ? Number(m[1]) : -1;
  }
  async stop(): Promise<void> {
    try { (this.proc.stdin as any).end(); } catch {}
    await this.proc.exited;
  }
}
