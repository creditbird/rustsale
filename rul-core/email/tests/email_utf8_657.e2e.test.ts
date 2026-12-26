/**
 * RS #657: inbound email text must be stored as valid UTF-8.
 * Synthetic mail only. Bytes are read back with CAST(.. AS BLOB) and decoded in fatal mode.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_EMAIL_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-email-worker.sh");
const LEGACY_SCHEMA = join(REPO_ROOT, "rul-core", "db", "legacy_schema.sql");

let tmpRoot = "";
let emailBin = "";

function createBaseDb(dataDir: string): Database {
  const db = new Database(join(dataDir, "rustsale.db"), { create: true });
  const sql = readFileSync(LEGACY_SCHEMA, "utf8");
  for (const part of sql.split(/^-- @@.*$/m)) {
    if (part.trim()) db.exec(part);
  }
  return db;
}

interface StoredMail {
  uid: number;
  raw: Buffer;
}

class MockMailHub {
  users = new Map<string, string>();
  mailboxes = new Map<string, { uidValidity: number; nextUid: number; msgs: StoredMail[] }>();
  idleListeners = new Map<string, Set<(count: number) => void>>();

  addAccount(email: string, password: string) {
    const k = email.toLowerCase();
    this.users.set(k, password);
    this.mailboxes.set(k, { uidValidity: 657001, nextUid: 1, msgs: [] });
    this.idleListeners.set(k, new Set());
  }

  deliver(recipient: string, raw: Buffer): number {
    const k = recipient.toLowerCase();
    const mb = this.mailboxes.get(k);
    if (!mb) return 0;
    const uid = mb.nextUid++;
    mb.msgs.push({ uid, raw });
    const count = mb.msgs.length;
    const listeners = this.idleListeners.get(k);
    if (listeners) {
      for (const fn of listeners) fn(count);
    }
    return uid;
  }
}

function splitImapArgs(rest: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === " ") i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let cur = "";
      i++;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === "\\" && i + 1 < rest.length) {
          cur += rest[i + 1];
          i += 2;
        } else {
          cur += rest[i];
          i++;
        }
      }
      if (i < rest.length && rest[i] === '"') i++;
      out.push(cur);
    } else {
      const start = i;
      while (i < rest.length && rest[i] !== " ") i++;
      out.push(rest.slice(start, i));
    }
  }
  return out;
}

async function startPlainImap(hub: MockMailHub) {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    let buf = "";
    let authedUser = "";
    let idling = false;
    let idleTag = "";

    const send = (l: string) => {
      if (!sock.destroyed) sock.write(l + "\r\n");
    };
    const onExists = (count: number) => {
      if (idling && !sock.destroyed) send(`* ${count} EXISTS`);
    };
    sock.once("close", () => {
      sockets.delete(sock);
      if (authedUser) hub.idleListeners.get(authedUser)?.delete(onExists);
    });

    send("* OK [CAPABILITY IMAP4rev1 IDLE] mock-imap657.example.test Ready");

    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      for (;;) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (idling) {
          if (line.trim().toUpperCase() === "DONE") {
            idling = false;
            send(`${idleTag} OK IDLE completed`);
          }
          continue;
        }
        const sp = line.indexOf(" ");
        if (sp < 0) continue;
        const tag = line.slice(0, sp);
        const rest = line.slice(sp + 1).trim();
        const sp2 = rest.indexOf(" ");
        const cmd = (sp2 < 0 ? rest : rest.slice(0, sp2)).toUpperCase();
        const argStr = sp2 < 0 ? "" : rest.slice(sp2 + 1).trim();

        if (cmd === "CAPABILITY") {
          send("* CAPABILITY IMAP4rev1 IDLE AUTH=PLAIN");
          send(`${tag} OK CAPABILITY completed`);
        } else if (cmd === "LOGIN") {
          const args = splitImapArgs(argStr);
          const u = (args[0] ?? "").toLowerCase();
          const p = args[1] ?? "";
          if (hub.users.get(u) === p) {
            authedUser = u;
            hub.idleListeners.get(u)?.add(onExists);
            send(`${tag} OK LOGIN completed`);
          } else {
            send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          }
        } else if (cmd === "SELECT" || cmd === "EXAMINE") {
          const mb = hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          send(`* ${mb.msgs.length} EXISTS`);
          send(`* OK [UIDVALIDITY ${mb.uidValidity}] UIDs valid`);
          send(`${tag} OK [READ-WRITE] SELECT completed`);
        } else if (cmd === "UID") {
          const mb = hub.mailboxes.get(authedUser);
          if (!mb) { send(`${tag} NO Not logged in`); continue; }
          const uUp = argStr.toUpperCase();
          if (uUp.startsWith("SEARCH")) {
            const m = /UID\s+(\d+):/i.exec(argStr);
            const minUid = m ? Number(m[1]) : 1;
            const uids = mb.msgs.filter((x) => x.uid >= minUid).map((x) => x.uid);
            send(`* SEARCH${uids.length ? " " + uids.join(" ") : ""}`);
            send(`${tag} OK UID SEARCH completed`);
          } else if (uUp.startsWith("FETCH")) {
            const m = /FETCH\s+(\d+)/i.exec(argStr);
            const uid = m ? Number(m[1]) : 0;
            const msg = mb.msgs.find((x) => x.uid === uid);
            if (msg) {
              sock.write(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) BODY[] {${msg.raw.length}}\r\n`);
              sock.write(msg.raw);
              sock.write(")\r\n");
            }
            send(`${tag} OK UID FETCH completed`);
          } else {
            send(`${tag} OK`);
          }
        } else if (cmd === "IDLE") {
          idling = true;
          idleTag = tag;
          send("+ idling");
        } else if (cmd === "LOGOUT") {
          send("* BYE logging out");
          send(`${tag} OK LOGOUT completed`);
          sock.end();
        } else {
          send(`${tag} OK`);
        }
      }
    });
  });

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((res) => srv.close(() => res()));
    },
  };
}

class WorkerClient {
  proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  events: any[] = [];
  private eventWaiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];
  stderrText = "";

  constructor(bin: string, dataDir: string, secretsDir: string) {
    this.proc = Bun.spawn(
      [bin, "--data-dir", dataDir, "--secrets-dir", secretsDir, "--secret-store", "file"],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      },
    );
    this.pumpStdout();
    this.pumpStderr();
  }

  private async pumpStdout() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.event) {
            this.events.push(msg);
            for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
              const w = this.eventWaiters[i]!;
              if (w.pred(msg)) {
                this.eventWaiters.splice(i, 1);
                w.resolve(msg);
              }
            }
          } else if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              p.resolve(msg);
            }
          }
        }
      }
    } catch {}
  }

  private async pumpStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrText += dec.decode(value, { stream: true });
      }
    } catch {}
  }

  call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`RPC timeout for ${op} (id=${id}). stderr=${this.stderrText}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      const line = JSON.stringify({ id, op, args }) + "\n";
      (this.proc.stdin as any).write(line);
    });
  }

  waitForEvent(pred: (ev: any) => boolean, timeoutMs = 10000): Promise<any> {
    for (const ev of this.events) {
      if (pred(ev)) return Promise.resolve(ev);
    }
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        rej(new Error(`Timed out waiting for event. seen=${JSON.stringify(this.events)}`));
      }, timeoutMs);
      this.eventWaiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          res(ev);
        },
      });
    });
  }

  async stop() {
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 2000))]);
    try {
      this.proc.kill();
    } catch {}
    await this.proc.exited;
  }
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "rsale-email-657-"));
  const outDir = join(tmpRoot, "bin");
  mkdirSync(outDir, { recursive: true });
  const build = Bun.spawnSync(["bash", BUILD_EMAIL_SCRIPT, outDir], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(
      `build-rul-email-worker.sh failed (${build.exitCode}): ${build.stderr.toString()}`,
    );
  }
  emailBin = join(outDir, "rsale-email-worker");
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

const latin1 = (s: string) => Buffer.from(s, "latin1");
const utf8 = (s: string) => Buffer.from(s, "utf8");
const cat = (...p: (string | Buffer)[]) => Buffer.concat(p.map((x) => (typeof x === "string" ? utf8(x) : x)));

function mail(id: string, headers: (string | Buffer)[], body: Buffer, subject: string | Buffer = id): Buffer {
  return cat(
    "From: Peer <peer-", id, "@example.test>\r\n",
    "To: inbox@example.test\r\n",
    "Subject: ", subject, "\r\n",
    "Message-ID: <", id, "@example.test>\r\n",
    "Date: Wed, 23 Dec 2026 10:00:00 +0000\r\n",
    ...headers.flatMap((h) => [h, "\r\n"]),
    "\r\n",
    body,
  );
}
const textPlain = (cs?: string) => (cs ? `Content-Type: text/plain; charset=${cs}` : "Content-Type: text/plain");

const strict = new TextDecoder("utf-8", { fatal: true });
const TEXT_COLUMNS: Record<string, string[]> = {
  messages: ["text_content", "content_json", "provider_message_id"],
  channel_conversations: ["title", "external_thread_id"],
  channel_identities: ["display_name"],
  message_attachments: ["file_name", "metadata_json"],
};

/** Every stored text column that does not decode as strict UTF-8, as "table.column#rowid". */
function invalidCells(db: Database): string[] {
  const bad: string[] = [];
  const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name));
  for (const [table, cols] of Object.entries(TEXT_COLUMNS)) {
    if (!tables.has(table)) continue;
    const have = new Set((db.query(`PRAGMA table_info(${table})`).all() as any[]).map((r) => r.name));
    for (const col of cols.filter((c) => have.has(c))) {
      for (const row of db.query(`SELECT rowid AS id, CAST(${col} AS BLOB) AS b FROM ${table}`).all() as any[]) {
        if (!row.b) continue;
        try {
          strict.decode(row.b);
        } catch {
          bad.push(`${table}.${col}#${row.id}`);
        }
      }
    }
  }
  return bad;
}

async function ingest(mails: Buffer[]) {
  const dd = mkdtempSync(join(tmpRoot, "d-"));
  const sd = join(dd, "secrets");
  mkdirSync(sd, { recursive: true });
  mkdirSync(join(dd, "attachments-spool"), { recursive: true });
  createBaseDb(dd).close();
  const hub = new MockMailHub();
  hub.addAccount("inbox@example.test", "pw");
  for (const m of mails) hub.deliver("inbox@example.test", m);
  const imapSrv = await startPlainImap(hub);
  const w = new WorkerClient(emailBin, dd, sd);
  try {
    const saved = await w.call("email.save", {
      name: "Inbox", fromEmail: "inbox@example.test", fromName: "Inbox",
      smtpHost: "127.0.0.1", smtpPort: 9, smtpSecurity: "NONE", smtpUsername: "inbox@example.test", password: "pw",
      imapEnabled: true, imapHost: "127.0.0.1", imapPort: imapSrv.port, imapSecurity: "NONE", imapUsername: "inbox@example.test",
    });
    expect(saved.err).toBeUndefined();
    await w.call("email.syncNow", {}, 30000);
    const db = new Database(join(dd, "rustsale.db"), { readonly: true });
    const count = () => (db.query("SELECT COUNT(*) AS n FROM messages").get() as any).n as number;
    const deadline = Date.now() + 40000;
    while (count() < mails.length && Date.now() < deadline) await Bun.sleep(100);
    expect(count()).toBe(mails.length);
    const bad = invalidCells(db);
    const rows = db.query("SELECT m.provider_message_id AS mid, m.text_content AS text, c.title AS title, c.external_thread_id AS thread FROM messages m JOIN channel_conversations c ON c.id = m.conversation_id").all() as any[];
    db.close();
    const byId = (id: string) => rows.find((r) => String(r.mid).includes(`${id}@`))!;
    return { bad, byId };
  } finally {
    await w.stop();
    await imapSrv.close();
  }
}

const VIET = "Chào anh, báo giá đã gửi. Đường Lê Lợi 😀";

describe("RS #657: stored email text is valid UTF-8", () => {
  test("declared and undeclared non-UTF-8 charsets are converted", async () => {
    const qp = "Content-Transfer-Encoding: quoted-printable";
    const { bad, byId } = await ingest([
      mail("latin1", [textPlain("ISO-8859-1")], latin1("Café déjà vu")),
      mail("cp1252", [textPlain("windows-1252")], Buffer.from([0x93, 0x68, 0x69, 0x94, 0x20, 0x80, 0x35])),
      // windows-1258: D0=Đ, FD+F2 = ư + combining dot below
      mail("cp1258", [textPlain('"windows-1258"'), qp], utf8("=D0=FD=F2c")),
      mail("nocharset", [], latin1("Montréal café")),
      mail("usascii", [textPlain("us-ascii")], utf8(VIET)),
      mail("badutf8", [textPlain("utf-8")], cat("ok ", Buffer.from([0xc3, 0x28, 0xff]), " fin")),
      mail("sjis", [textPlain("shift_jis")], cat("hi ", Buffer.from([0x82, 0xa0]), " bye")),
      mail("b64", [textPlain("iso-8859-1"), "Content-Transfer-Encoding: base64"], utf8(latin1("élève").toString("base64"))),
      mail("htmlonly", ["Content-Type: text/html; charset=windows-1252"], latin1("<p>Prix: 5 \x80 très bien</p>")),
      mail(
        "multi",
        ['Content-Type: multipart/alternative; boundary="b1"'],
        cat("--b1\r\n", textPlain("iso-8859-1"), "\r\n\r\n", latin1("réponse"), "\r\n--b1--\r\n"),
      ),
      mail("subjq", [], utf8("x"), "=?ISO-8859-1?Q?Caf=E9_cr=E8me?="),
      mail("subjraw", [], utf8("x"), latin1("Réunion demain")),
      // One UTF-8 character split across two encoded words must be rejoined.
      mail("subjsplit", [], utf8("x"), "=?UTF-8?Q?gi=C3?= =?UTF-8?Q?=A1?="),
      latin1('From: "Ren\xe9" <peer-fromraw@example.test>\r\nTo: inbox@example.test\r\nSubject: f\r\nMessage-ID: <fromraw@example.test>\r\n\r\nx'),
    ]);
    expect(bad).toEqual([]);
    expect(byId("latin1").text).toBe("Café déjà vu");
    expect(byId("cp1252").text).toBe("\u201chi\u201d \u20ac5");
    expect(byId("cp1258").text).toBe("Đư\u0323c");
    expect(byId("nocharset").text).toBe("Montréal café");
    expect(byId("usascii").text).toBe(VIET);
    expect(byId("badutf8").text).toBe("ok \ufffd(\ufffd fin");
    expect(byId("sjis").text).toBe("hi \ufffd\ufffd bye");
    expect(byId("b64").text).toBe("élève");
    expect(byId("htmlonly").text).toBe("Prix: 5 € très bien");
    expect(byId("multi").text).toBe("réponse");
    expect(byId("subjq").title).toBe("Café crème");
    expect(byId("subjraw").title).toBe("Réunion demain");
    expect(byId("subjsplit").title).toBe("giá");
  }, 90000);

  test("RS #666: ISO-8859-15, charset aliases and unsupported charsets in subjects", async () => {
    // The eight bytes where ISO-8859-15 differs from windows-1252.
    const l9 = Buffer.from([0xa4, 0xa6, 0xa8, 0xb4, 0xb8, 0xbc, 0xbd, 0xbe]);
    const L9_TEXT = "€ŠšŽžŒœŸ";
    const aliases = ["ascii", "iso8859-1", "iso_8859-1", "latin-1", "x-cp1252"];
    const { bad, byId } = await ingest([
      mail("l9body", [textPlain("ISO-8859-15")], l9),
      mail("l9subj", [], utf8("x"), "=?iso-8859-15?Q?=A4=A6=A8=B4=B8=BC=BD=BE?="),
      // The accent is the last byte: it used to be dropped.
      ...aliases.map((cs) => mail(`body-${cs}`, [textPlain(cs)], latin1("déjà café"))),
      ...aliases.map((cs) => mail(`subj-${cs}`, [], utf8("x"), `=?${cs}?Q?caf=E9?=`)),
      mail("koi8", [], utf8("x"), "=?koi8-r?Q?=F0=D2=C9_ok?="),
      mail("koi8body", [textPlain("koi8-r")], Buffer.from([0xf0, 0xd2, 0xc9, 0x20, 0x6f, 0x6b])),
      // utf-8 with an RFC 2231 language suffix still rejoins a split character.
      mail("lang", [], utf8("x"), "=?utf-8*vi?Q?gi=C3?= =?UTF8?Q?=A1?="),
    ]);
    expect(bad).toEqual([]);
    expect(byId("l9body").text).toBe(L9_TEXT);
    expect(byId("l9subj").title).toBe(L9_TEXT);
    for (const cs of aliases) {
      expect([cs, byId(`body-${cs}`).text, byId(`subj-${cs}`).title]).toEqual([cs, "déjà café", "café"]);
    }
    expect(byId("koi8body").text).toBe("\ufffd\ufffd\ufffd ok");
    expect(byId("koi8").title).toBe("\ufffd\ufffd\ufffd ok");
    expect(byId("lang").title).toBe("giá");
  }, 90000);

  test("RS #676: an RFC 2231 language suffix does not hide the charset", async () => {
    const { bad, byId } = await ingest([
      mail("l1lang", [], utf8("x"), "=?iso-8859-1*fr?Q?d=E9j=E0?="),
      mail("l1upper", [], utf8("x"), "=?ISO-8859-1*FR?Q?d=E9j=E0?="),
      mail("l9lang", [], utf8("x"), "=?iso-8859-15*fr?Q?=A4?="),
      mail("asciilang", [], utf8("x"), "=?us-ascii*en?Q?ok?="),
      // An unsupported charset with a suffix is still repaired, not read as windows-1252.
      mail("koi8lang", [], utf8("x"), "=?KOI8-R*ru?Q?=F0=D2=C9_ok?="),
    ]);
    expect(bad).toEqual([]);
    expect(byId("l1lang").title).toBe("déjà");
    expect(byId("l1upper").title).toBe("déjà");
    expect(byId("l9lang").title).toBe("€");
    expect(byId("asciilang").title).toBe("ok");
    expect(byId("koi8lang").title).toBe("\ufffd\ufffd\ufffd ok");
  }, 90000);

  test("long bodies and headers are cut on a character boundary at every position", async () => {
    const BODY_CAP = 500000;
    const HDR_CAP = 2048;
    const THREAD_CAP = 200;
    const chars = ["é", "€", "😀"];
    const cases: { id: string; kind: "plain" | "html" | "latin" | "subject" | "thread"; ch: string; keep: number }[] = [];
    for (const ch of chars) {
      for (let keep = 0; keep <= utf8(ch).length; keep++) {
        cases.push({ id: `p${utf8(ch).length}-${keep}`, kind: "plain", ch, keep });
        cases.push({ id: `s${utf8(ch).length}-${keep}`, kind: "subject", ch, keep });
      }
    }
    for (let keep = 0; keep <= 4; keep++) cases.push({ id: `t4-${keep}`, kind: "thread", ch: "😀", keep });
    for (let keep = 0; keep <= 4; keep++) cases.push({ id: `h4-${keep}`, kind: "html", ch: "😀", keep });
    for (let keep = 0; keep <= 2; keep++) cases.push({ id: `l2-${keep}`, kind: "latin", ch: "é", keep });

    const mails = cases.map(({ id, kind, ch, keep }) => {
      if (kind === "plain") return mail(id, [textPlain("utf-8")], utf8("a".repeat(BODY_CAP - keep) + ch + "tail"));
      if (kind === "html") return mail(id, ["Content-Type: text/html; charset=utf-8"], utf8("a".repeat(BODY_CAP - keep) + ch + "tail"));
      // Latin-1 input that grows past the cap while being converted.
      if (kind === "latin") return mail(id, [textPlain("iso-8859-1")], latin1("a".repeat(BODY_CAP - 2 - keep) + "é".repeat(4)));
      if (kind === "thread") return mail(id, [], utf8("x"), "b".repeat(THREAD_CAP - keep) + ch + "tail");
      return mail(id, [], utf8("x"), "b".repeat(HDR_CAP - keep) + ch + "tail");
    });
    const { bad, byId } = await ingest(mails);
    expect(bad).toEqual([]);
    for (const { id, kind, ch, keep } of cases) {
      const size = utf8(ch).length;
      if (kind === "subject") {
        expect([id, byId(id).title]).toEqual([id, "b".repeat(HDR_CAP - keep) + (keep === size ? ch : "")]);
      } else if (kind === "thread") {
        const kept = keep === size ? ch : "";
        const tail = "tail".slice(0, Math.max(0, keep - size));
        expect([id, byId(id).thread]).toEqual([id, `peer-${id}@example.test|` + "b".repeat(THREAD_CAP - keep) + kept + tail]);
      } else if (kind === "latin") {
        expect([id, utf8(byId(id).text).length <= BODY_CAP]).toEqual([id, true]);
        expect(byId(id).text.startsWith("a".repeat(BODY_CAP - 2 - keep))).toBe(true);
      } else {
        const t = byId(id).text as string;
        const tailLen = Math.max(0, keep - size);
        expect([id, t.length, t.slice(-8)]).toEqual([id, ...((s) => [s.length, s.slice(-8)])("a".repeat(BODY_CAP - keep) + (keep >= size ? ch : "") + "tail".slice(0, tailLen))]);
      }
    }
  }, 120000);
});
