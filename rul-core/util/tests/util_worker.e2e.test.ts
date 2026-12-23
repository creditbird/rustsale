/**
 * RS-V4 #380 (M2, Epic #131): End-to-End Test Suite for pure-Rul `rsale-util-worker`
 *
 * Tests all 6 domain ops + protocol ops directly against the compiled ELF64 binary:
 *   - ping, worker.info
 *   - util.hardwareId (byte-for-byte SHA-256 parity with rustsale-core)
 *   - importLeads.inspectFile, importLeads.execute, importLeads.discardFile
 *     (.csv UTF-8 Vietnamese, real multi-sheet .xlsx, .xls 1997 rejection,
 *      full <data_dir>/import-spool containment, boot sweep, 0700/0600, O_NOFOLLOW,
 *      32 MiB cap, RAII unlink on success & error)
 *   - templates.testSmtpConnection (strict port 1..=65535, live loopback TCP)
 *   - campaigns.sendEmailOutreach (loopback SMTP + real STARTTLS, 3 NDJSON events,
 *     SQLite history/activities, and strict 4-form SMTP password redaction)
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import zlib from "node:zlib";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts", "v4", "build-rul-util-worker.sh");

let binOutDir = "";
let workerBin = "";
let testTmpRoot = "";

// ---------------------------------------------------------------------------
// Minimal real PKWARE ZIP + OOXML .xlsx builder (DEFLATE + CRC-32)
// ---------------------------------------------------------------------------
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Buffer; compress?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = e.data;
    const compress = e.compress !== false;
    const comp = compress ? zlib.deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildSampleMultiSheetXlsx(): Buffer {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Khách Hàng" sheetId="1" r:id="rId1"/>
    <sheet name="Đối Tác" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`;

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="8" uniqueCount="8">
  <si><t>Họ tên</t></si>
  <si><t>Công ty</t></si>
  <si><t>Điện thoại</t></si>
  <si><t>Email</t></si>
  <si><t>Giá trị</t></si>
  <si><r><t>Nguyễn </t></r><r><t>Văn An</t></r></si>
  <si><t>Công ty A &amp; B &lt;HCM&gt;</t></si>
  <si><t>Trần Thị Bình</t></si>
</sst>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>5</v></c>
      <c r="B2" t="s"><v>6</v></c>
      <c r="C2"><v>912345678</v></c>
      <c r="D2" t="inlineStr"><is><t>an.nguyen@example.vn</t></is></c>
      <c r="E2"><v>2500000</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>7</v></c>
      <c r="B2" t="inlineStr"><is><t>Đối tác &quot;Xanh&quot;</t></is></c>
      <c r="C2" t="str"><v>+84987654321</v></c>
      <c r="D2" t="inlineStr"><is><t>binh.tran@partner.vn</t></is></c>
      <c r="E2"><v>1250000.0</v></c>
    </row>
  </sheetData>
</worksheet>`;

  return buildZip([
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(relsXml, "utf8") },
    { name: "xl/sharedStrings.xml", data: Buffer.from(sharedStringsXml, "utf8") },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheet1Xml, "utf8") },
    { name: "xl/worksheets/sheet2.xml", data: Buffer.from(sheet2Xml, "utf8") },
  ]);
}

// ---------------------------------------------------------------------------
// SQLite schema helper matching crates/rustsale-core/src/db.rs
// ---------------------------------------------------------------------------
function initTestDb(dataDir: string): Database {
  const dbPath = join(dataDir, "rustsale.db");
  const db = new Database(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      company TEXT NOT NULL,
      status TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0.0,
      last_activity TEXT NOT NULL,
      owner TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      about TEXT,
      address TEXT,
      currency TEXT NOT NULL DEFAULT 'VND'
    );
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS lead_categories (
      lead_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (lead_id, category_id)
    );
    CREATE TABLE IF NOT EXISTS activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      activity_type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      performed_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS smtp_servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      from_email TEXT NOT NULL,
      from_name TEXT NOT NULL,
      security TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_outreach_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL,
      template_id INTEGER NOT NULL,
      smtp_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      sent_at TEXT NOT NULL
    );
  `);
  return db;
}

// ---------------------------------------------------------------------------
// NDJSON Worker harness
// ---------------------------------------------------------------------------
async function runWorkerRequests(
  dataDir: string,
  requests: Array<string | Record<string, unknown>>,
  envOverrides?: Record<string, string | undefined>,
): Promise<{ lines: any[]; rawLines: string[]; exitCode: number }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  const input =
    requests
      .map((r) => (typeof r === "string" ? r : JSON.stringify(r)))
      .join("\n") + "\n";

  const proc = Bun.spawn([workerBin, "--data-dir", dataDir], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });

  const stdoutText = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  const rawLines = stdoutText.split("\n").filter((l) => l.trim().length > 0);
  const lines = rawLines.map((l) => JSON.parse(l));
  return { lines, rawLines, exitCode };
}

// ---------------------------------------------------------------------------
// Mock SMTP server (supports plaintext NONE, STARTTLS, AUTH PLAIN/LOGIN, and
// optional hostile auth rejection echoing credentials to verify redaction!)
// ---------------------------------------------------------------------------
interface ReceivedMail {
  from: string;
  to: string[];
  data: string;
  authSeen: string[];
  usedTls: boolean;
}

interface MockSmtpOpts {
  starttls?: { key: Buffer; cert: Buffer };
  rejectAuthWith?: string;
}

async function startMockSmtpServer(opts: MockSmtpOpts = {}): Promise<{
  port: number;
  mails: ReceivedMail[];
  close: () => Promise<void>;
}> {
  const mails: ReceivedMail[] = [];
  // Bun 1.3.11 hangs on in-place `new tls.TLSSocket(rawSock, { isServer: true })` upgrades,
  // so terminate server-side TLS on an internal loopback `tls.createServer` bridged after
  // `220 2.0.0 Ready to start TLS` is flushed. The worker still performs a real end-to-end
  // OpenSSL STARTTLS handshake and certificate verification against this server.
  let tlsInnerServer: tls.Server | null = null;
  let tlsInnerPort = 0;
  const pendingTlsHandlers: Array<(tlsSock: tls.TLSSocket) => void> = [];
  if (opts.starttls) {
    tlsInnerServer = tls.createServer(
      { key: opts.starttls.key, cert: opts.starttls.cert },
      (tlsSock) => {
        const handler = pendingTlsHandlers.shift();
        if (handler) handler(tlsSock);
        else tlsSock.end();
      },
    );
    await new Promise<void>((res) => tlsInnerServer!.listen(0, "127.0.0.1", res));
    tlsInnerPort = (tlsInnerServer.address() as net.AddressInfo).port;
  }

  const server = net.createServer((rawSock) => {
    let sock: net.Socket | tls.TLSSocket = rawSock;
    let buf = "";
    let inData = false;
    let dataLines: string[] = [];
    let curFrom = "";
    let curTo: string[] = [];
    const authSeen: string[] = [];
    let usedTls = false;

    const send = (line: string) => {
      sock.write(line + "\r\n");
    };

    const handleLine = (line: string) => {
      if (inData) {
        if (line === ".") {
          inData = false;
          mails.push({
            from: curFrom,
            to: [...curTo],
            data: dataLines.join("\r\n"),
            authSeen: [...authSeen],
            usedTls,
          });
          dataLines = [];
          curFrom = "";
          curTo = [];
          send("250 2.0.0 OK queued");
        } else {
          dataLines.push(line.startsWith("..") ? line.slice(1) : line);
        }
        return;
      }

      const upper = line.toUpperCase();
      if (upper.startsWith("EHLO ") || upper.startsWith("HELO ")) {
        send("250-mock.rustsale.local");
        if (opts.starttls && !usedTls) {
          send("250-STARTTLS");
        }
        send("250 AUTH PLAIN LOGIN");
      } else if (upper === "STARTTLS" && opts.starttls && !usedTls) {
        usedTls = true;
        rawSock.pause();
        rawSock.removeAllListeners("data");
        buf = "";
        rawSock.write("220 2.0.0 Ready to start TLS\r\n", () => {
          pendingTlsHandlers.push((tlsSock) => {
            sock = tlsSock;
            attachDataHandler(tlsSock);
          });
          const bridge = net.connect(tlsInnerPort, "127.0.0.1");
          bridge.on("error", () => rawSock.destroy());
          rawSock.on("error", () => bridge.destroy());
          rawSock.on("close", () => bridge.destroy());
          bridge.on("close", () => rawSock.destroy());
          rawSock.pipe(bridge);
          bridge.pipe(rawSock);
        });
      } else if (upper.startsWith("AUTH PLAIN")) {
        authSeen.push(line);
        if (opts.rejectAuthWith) {
          send(`535 5.7.8 ${opts.rejectAuthWith}`);
        } else {
          send("235 2.7.0 Authentication successful");
        }
      } else if (upper.startsWith("MAIL FROM:")) {
        curFrom = line.slice(10).trim();
        send("250 2.1.0 OK");
      } else if (upper.startsWith("RCPT TO:")) {
        curTo.push(line.slice(8).trim());
        send("250 2.1.5 OK");
      } else if (upper === "DATA") {
        inData = true;
        dataLines = [];
        send("354 End data with <CR><LF>.<CR><LF>");
      } else if (upper === "QUIT") {
        send("221 2.0.0 Bye");
        sock.end();
      } else {
        send("250 OK");
      }
    };

    const attachDataHandler = (s: net.Socket | tls.TLSSocket) => {
      s.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        while (true) {
          const idx = buf.indexOf("\r\n");
          if (idx === -1) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          handleLine(line);
          if (usedTls && s === rawSock) break; // upgraded to TLS
        }
      });
      s.on("error", () => {});
    };

    attachDataHandler(rawSock);
    send("220 mock.rustsale.local ESMTP");
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    mails,
    close: async () => {
      await new Promise<void>((res) => server.close(() => res()));
      if (tlsInnerServer) {
        await new Promise<void>((res) => tlsInnerServer!.close(() => res()));
      }
    },
  };
}

beforeAll(() => {
  testTmpRoot = mkdtempSync(join(tmpdir(), "rsv4-m2-test-"));
  binOutDir = process.env.UTIL_WORKER_OUT_DIR || join(testTmpRoot, "bin");
  if (process.env.UTIL_WORKER_BIN && existsSync(process.env.UTIL_WORKER_BIN)) {
    workerBin = process.env.UTIL_WORKER_BIN;
    return;
  }
  const res = Bun.spawnSync(["bash", BUILD_SCRIPT, binOutDir], {
    env: {
      ...process.env,
      RUL_BIN: process.env.RUL_BIN || `${process.env.HOME}/.cargo/bin/rul`,
      RUL_STDLIB_DIR: process.env.RUL_STDLIB_DIR || `${process.env.HOME}/Project/rul/stdlib`,
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `build-rul-util-worker.sh failed (${res.exitCode}):\n${res.stderr.toString()}`,
    );
  }
  workerBin = res.stdout.toString().trim();
  expect(existsSync(workerBin)).toBe(true);
});

afterAll(() => {
  if (testTmpRoot && existsSync(testTmpRoot)) {
    rmSync(testTmpRoot, { recursive: true, force: true });
  }
});

describe("RS-V4 #380 M2: rsale-util-worker binary & protocol", () => {
  test("binary has 0 missing shared libs and 0 GUI/X11/GTK/WebKit dependencies", () => {
    const ldd = Bun.spawnSync(["ldd", workerBin]);
    expect(ldd.exitCode).toBe(0);
    const out = ldd.stdout.toString();
    expect(out).not.toContain("not found");
    for (const forbidden of ["gtk", "webkit", "libX11", "libxcb", "wayland", "gdk"]) {
      expect(out.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(out).toContain("libc.so.6");
    expect(out).toContain("libsqlite3.so.0");
    expect(out).toContain("libssl.so.3");
    expect(out).toContain("libz.so.1");
  });

  test("--version, ping, worker.info, and NDJSON error handling", async () => {
    const ver = Bun.spawnSync([workerBin, "--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout.toString().trim()).toBe("rsale-util-worker 0.1.0");

    const dd = mkdtempSync(join(testTmpRoot, "proto-"));
    const { lines, exitCode } = await runWorkerRequests(dd, [
      { id: 1, op: "ping" },
      { id: "info-1", op: "worker.info" },
      { id: 3, op: "unknown.op", args: {} },
      "{bad json",
      { id: [1, 2], op: "ping" },
      { id: 5, op: "ping", args: null },
    ]);
    expect(exitCode).toBe(0);
    expect(lines[0]).toEqual({ id: 1, ok: "pong" });
    expect(lines[1].id).toBe("info-1");
    expect(lines[1].ok.name).toBe("rsale-util-worker");
    expect(lines[1].ok.pureRul).toBe(true);
    expect(lines[1].ok.ops).toContain("util.hardwareId");
    expect(lines[1].ok.ops).toContain("importLeads.inspectFile");
    expect(lines[1].ok.ops).toContain("campaigns.sendEmailOutreach");
    expect(lines[2]).toEqual({ id: 3, err: { code: -104, message: "unsupported op" } });
    expect(lines[3].id).toBeNull();
    expect(lines[3].err.code).toBe(-100);
    expect(lines[4].id).toBeNull();
    expect(lines[4].err.code).toBe(-107);
    expect(lines[5]).toEqual({ id: 5, err: { code: -100, message: "args must be an object" } });
  });
});

describe("RS-V4 #380 M2: util.hardwareId byte-for-byte SHA-256 parity", () => {
  function expectedHwid(hostname: string, user: string) {
    const raw = `linux:x86_64:${hostname}:${user}`;
    const hash = createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase();
    return {
      hardware_id: `HWID-${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`,
      hostname,
      os_info: "linux (x86_64)",
    };
  }

  test("matches HOSTNAME + USER byte-for-byte", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "hwid1-"));
    const { lines } = await runWorkerRequests(
      dd,
      [{ id: 1, op: "util.hardwareId", args: {} }],
      { HOSTNAME: "prod-node-01", USER: "alice", COMPUTERNAME: undefined, USERNAME: undefined },
    );
    expect(lines[0]).toEqual({ id: 1, ok: expectedHwid("prod-node-01", "alice") });
  });

  test("falls back to COMPUTERNAME + USERNAME, and unknown_host/unknown_user when unset", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "hwid2-"));
    const r1 = await runWorkerRequests(
      dd,
      [{ id: 1, op: "util.hardwareId", args: {} }],
      { HOSTNAME: undefined, USER: undefined, COMPUTERNAME: "WIN-BOX", USERNAME: "bob" },
    );
    expect(r1.lines[0]).toEqual({ id: 1, ok: expectedHwid("WIN-BOX", "bob") });

    const r2 = await runWorkerRequests(
      dd,
      [{ id: 2, op: "util.hardwareId", args: {} }],
      { HOSTNAME: undefined, USER: undefined, COMPUTERNAME: undefined, USERNAME: undefined },
    );
    expect(r2.lines[0]).toEqual({ id: 2, ok: expectedHwid("unknown_host", "unknown_user") });
  });

  test("JSON-escapes special characters in HOSTNAME", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "hwid3-"));
    const weirdHost = 'box"1\\x';
    const { lines } = await runWorkerRequests(
      dd,
      [{ id: 1, op: "util.hardwareId", args: {} }],
      { HOSTNAME: weirdHost, USER: "u1" },
    );
    expect(lines[0]).toEqual({ id: 1, ok: expectedHwid(weirdHost, "u1") });
  });
});

describe("RS-V4 #380 M2: importLeads containment, .xls 1997 drop, .csv & .xlsx E2E", () => {
  test("boot sweep creates 0700 import-spool and wipes orphan files, symlinks, and subdirs", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "sweep-"));
    const spool = join(dd, "import-spool");
    mkdirSync(spool, { recursive: true, mode: 0o755 });
    const orphanFile = join(spool, "orphan.csv");
    const orphanLink = join(spool, "orphan-link.csv");
    const orphanDir = join(spool, "nested");
    mkdirSync(orphanDir);
    writeFileSync(orphanFile, "stale pii");
    writeFileSync(join(orphanDir, "inner.csv"), "nested pii");
    symlinkSync("/etc/hosts", orphanLink);

    const { lines } = await runWorkerRequests(dd, [{ id: 1, op: "ping" }]);
    expect(lines[0]).toEqual({ id: 1, ok: "pong" });
    expect(statSync(spool).mode & 0o777).toBe(0o700);
    expect(existsSync(orphanFile)).toBe(false);
    expect(existsSync(orphanLink)).toBe(false);
    expect(existsSync(orphanDir)).toBe(false);
  });

  test("containment rejects outside paths, '..', symlinks, dirs, >32MiB, and drops .xls 1997 cleanly", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "contain-"));
    const spool = join(dd, "import-spool");
    // Let worker boot once to create spool, then stage files while worker stays open via interactive spawn
    const outsideCsv = join(dd, "outside.csv");
    writeFileSync(outsideCsv, "name,phone\nOutside,0912345678\n");

    const proc = Bun.spawn([workerBin, "--data-dir", dd], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    let carry = "";
    const readResp = async (): Promise<any> => {
      while (true) {
        const nl = carry.indexOf("\n");
        if (nl !== -1) {
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (line.trim()) return JSON.parse(line);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("worker exited early");
        carry += new TextDecoder().decode(value);
      }
    };
    const call = async (id: number, op: string, args: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
      return readResp();
    };

    expect(await call(0, "ping", {})).toEqual({ id: 0, ok: "pong" });

    // 1. Relative path
    const rRel = await call(1, "importLeads.inspectFile", { file_path: "rel.csv" });
    expect(rRel.err.code).toBe(-100);

    // 2. Path with '..'
    const rDot = await call(2, "importLeads.inspectFile", { file_path: join(spool, "..", "outside.csv") });
    expect(rDot.err.code).toBe(-100);

    // 3. Path outside spool
    const rOut = await call(3, "importLeads.inspectFile", { file_path: outsideCsv });
    expect(rOut.err.code).toBe(-100);

    // 4. Symlink inside spool -> rejected with O_NOFOLLOW/lstat, target untouched
    const linkPath = join(spool, "link.csv");
    symlinkSync(outsideCsv, linkPath);
    const rLink = await call(4, "importLeads.inspectFile", { file_path: linkPath });
    expect(rLink.err.code).toBe(-100);
    expect(existsSync(outsideCsv)).toBe(true);

    // 5. Directory inside spool -> rejected as non-regular file
    const dirPath = join(spool, "subdir.csv");
    mkdirSync(dirPath);
    const rDir = await call(5, "importLeads.inspectFile", { file_path: dirPath });
    expect(rDir.err.code).toBe(-100);

    // 5b. FIFO (named pipe) inside spool -> rejected without blocking via O_NONBLOCK + S_ISREG
    const fifoPath = join(spool, "pipe.csv");
    const mkf = Bun.spawnSync(["mkfifo", fifoPath]);
    expect(mkf.exitCode).toBe(0);
    const rFifo = await call(51, "importLeads.inspectFile", { file_path: fifoPath });
    expect(rFifo.err.code).toBe(-100);

    // 6. >32 MiB file -> rejected with 33554432 bytes limit AND unlinked!
    const bigPath = join(spool, "huge.xlsx");
    writeFileSync(bigPath, "");
    truncateSync(bigPath, 32 * 1024 * 1024 + 1);
    const rBig = await call(6, "importLeads.inspectFile", { file_path: bigPath });
    expect(rBig.err.code).toBe(-100);
    expect(rBig.err.message).toContain("33554432");
    expect(existsSync(bigPath)).toBe(false);

    // 6b. >16 MiB CSV file -> rejected with accurate 16 MiB (16777216 bytes) limit AND unlinked!
    const bigCsvPath = join(spool, "huge-csv.csv");
    writeFileSync(bigCsvPath, "");
    truncateSync(bigCsvPath, 16 * 1024 * 1024 + 1);
    const rBigCsv = await call(61, "importLeads.inspectFile", { file_path: bigCsvPath });
    expect(rBigCsv.err.code).toBe(-100);
    expect(rBigCsv.err.message).toContain("16777216");
    expect(rBigCsv.err.message).toContain("16 MiB");
    expect(existsSync(bigCsvPath)).toBe(false);

    // 7. Legacy .xls (1997-2003) -> explicit Vietnamese domain error AND unlinked!
    const xlsPath = join(spool, "legacy97.xls");
    writeFileSync(xlsPath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    const rXls = await call(7, "importLeads.inspectFile", { file_path: xlsPath });
    expect(rXls.err).toBe(
      "Định dạng .xls cũ (Excel 1997-2003) không còn được hỗ trợ. Vui lòng mở tệp và lưu lại dưới dạng .xlsx hoặc .csv rồi nhập lại.",
    );
    expect(existsSync(xlsPath)).toBe(false);

    // 8. discardFile on regular file vs missing vs symlink
    const discTarget = join(spool, "to-discard.csv");
    writeFileSync(discTarget, "a,b\n1,2\n");
    expect(await call(8, "importLeads.discardFile", { file_path: discTarget })).toEqual({
      id: 8,
      ok: { discarded: true },
    });
    expect(existsSync(discTarget)).toBe(false);
    expect(await call(9, "importLeads.discardFile", { file_path: discTarget })).toEqual({
      id: 9,
      ok: { discarded: false },
    });
    const rDiscLink = await call(10, "importLeads.discardFile", { file_path: linkPath });
    expect(rDiscLink.err.code).toBe(-100);

    proc.stdin.end();
    await proc.exited;
  });

  test("UTF-8 Vietnamese .csv inspectFile + execute (skip, overwrite, RAII unlink on success & error)", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "csv-"));
    const db = initTestDb(dd);
    db.exec(`INSERT INTO categories (id, name) VALUES (10, 'Khách VIP');`);
    const spool = join(dd, "import-spool");

    const proc = Bun.spawn([workerBin, "--data-dir", dd], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    let carry = "";
    const nextMsg = async (): Promise<any> => {
      while (true) {
        const nl = carry.indexOf("\n");
        if (nl !== -1) {
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (line.trim()) return JSON.parse(line);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("worker exited early");
        carry += new TextDecoder().decode(value);
      }
    };
    const callWithEvents = async (id: number, op: string, args: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
      const events: any[] = [];
      while (true) {
        const msg = await nextMsg();
        if (msg.event) events.push(msg);
        else return { reply: msg, events };
      }
    };

    expect((await callWithEvents(0, "ping", {})).reply).toEqual({ id: 0, ok: "pong" });

    // Stage UTF-8 BOM CSV with permissive 0644 -> inspectFile must harden to 0600!
    const csvPath = join(spool, "vietnamese.csv");
    const csvBody =
      "\uFEFFHọ tên,Công ty,SĐT,Email,Giá trị,Địa chỉ\r\n" +
      'Nguyễn Minh Khôi,"Công ty Cổ phần Ánh Dương, HCM",+84912345678,khoi@anhduong.vn,1.500.000₫,Quận 1\r\n' +
      "Lê Thu Hà,TNHH Sao Mai,987654321,ha.le@saomai.vn,2500000,Hà Nội\r\n" +
      "Trùng SĐT,Dup Co,0912345678,dup@example.vn,100000,Đà Nẵng\r\n" +
      "Lỗi SĐT,Bad Phone Co,12345,,500000,Huế\r\n" +
      ",Thiếu Tên,0901234567,noname@example.vn,100000,Cần Thơ\r\n";
    writeFileSync(csvPath, csvBody, { mode: 0o644 });
    chmodSync(csvPath, 0o644);

    // 1. Inspect CSV
    const insp = await callWithEvents(1, "importLeads.inspectFile", { file_path: csvPath });
    expect(insp.reply.id).toBe(1);
    expect(insp.reply.ok.file_type).toBe("csv");
    expect(insp.reply.ok.sheets).toEqual(["Default"]);
    expect(insp.reply.ok.selected_sheet).toBe("Default");
    expect(insp.reply.ok.headers).toEqual(["Họ tên", "Công ty", "SĐT", "Email", "Giá trị", "Địa chỉ"]);
    expect(insp.reply.ok.sample_rows.length).toBe(5);
    expect(insp.reply.ok.sample_rows[0][1]).toBe("Công ty Cổ phần Ánh Dương, HCM");
    expect(insp.reply.ok.total_rows_estimate).toBe(5);
    // Hardened to 0600 and still on disk after successful inspect
    expect(statSync(csvPath).mode & 0o777).toBe(0o600);

    // 2. Execute CSV (conflict_strategy: skip + category 10)
    const exec1 = await callWithEvents(2, "importLeads.execute", {
      options: {
        file_path: csvPath,
        has_header: true,
        header_row_index: 0,
        mapping: { name_col: 0, company_col: 1, phone_col: 2, email_col: 3, value_col: 4, address_col: 5 },
        conflict_strategy: "skip",
        default_category_id: 10,
        default_currency: "VND",
        normalize_phone: true,
      },
    });
    expect(exec1.reply.id).toBe(2);
    expect(exec1.reply.ok.total_rows).toBe(5);
    expect(exec1.reply.ok.inserted).toBe(2);
    expect(exec1.reply.ok.skipped_duplicates).toBe(1);
    expect(exec1.reply.ok.failed).toBe(2);
    expect(exec1.reply.ok.error_rows.length).toBe(2);
    // Progress events emitted including final 100%
    expect(exec1.events.some((e) => e.event === "lead-import-progress" && e.data.percentage === 100)).toBe(true);
    // RAII unlink guaranteed!
    expect(existsSync(csvPath)).toBe(false);

    const leads = db.query("SELECT name, company, phone, email, value, address, currency FROM leads ORDER BY id ASC").all() as any[];
    expect(leads.length).toBe(2);
    expect(leads[0]).toMatchObject({
      name: "Nguyễn Minh Khôi",
      company: "Công ty Cổ phần Ánh Dương, HCM",
      phone: "0912345678",
      email: "khoi@anhduong.vn",
      value: 1500000,
      address: "Quận 1",
      currency: "VND",
    });
    expect(leads[1]).toMatchObject({
      name: "Lê Thu Hà",
      phone: "0987654321",
      email: "ha.le@saomai.vn",
      value: 2500000,
    });
    const catCount = (db.query("SELECT COUNT(*) AS c FROM lead_categories WHERE category_id = 10").get() as any).c;
    expect(catCount).toBe(2);

    // 3. Execute with conflict_strategy: overwrite
    const csvOverwrite = join(spool, "overwrite.csv");
    writeFileSync(csvOverwrite, "name,company,phone,email,value\nNguyễn Minh Khôi Updated,Công ty Mới,0912345678,khoi@anhduong.vn,9900000\n");
    const exec2 = await callWithEvents(3, "importLeads.execute", {
      file_path: csvOverwrite,
      has_header: true,
      mapping: { name_col: 0, company_col: 1, phone_col: 2, email_col: 3, value_col: 4 },
      conflict_strategy: "overwrite",
    });
    expect(exec2.reply.ok.updated).toBe(1);
    expect(exec2.reply.ok.inserted).toBe(0);
    expect(existsSync(csvOverwrite)).toBe(false);
    const updatedRow = db.query("SELECT name, company, value FROM leads WHERE phone = '0912345678'").get() as any;
    expect(updatedRow).toEqual({ name: "Nguyễn Minh Khôi Updated", company: "Công ty Mới", value: 9900000 });

    // 4. Error path (non-existent category 999) MUST STILL RAII-unlink the staged file!
    const csvErrPath = join(spool, "err-cat.csv");
    writeFileSync(csvErrPath, "name,phone\nTest,0909998887\n");
    const execErr = await callWithEvents(4, "importLeads.execute", {
      file_path: csvErrPath,
      has_header: true,
      mapping: { name_col: 0, phone_col: 1 },
      default_category_id: 999,
    });
    expect(typeof execErr.reply.err).toBe("string");
    expect(execErr.reply.err).toContain("999");
    expect(existsSync(csvErrPath)).toBe(false);

    proc.stdin.end();
    await proc.exited;
    db.close();
  });

  test("real multi-sheet .xlsx OOXML inspectFile + execute (sharedStrings, inlineStr, entities, numbers)", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "xlsx-"));
    const db = initTestDb(dd);
    const spool = join(dd, "import-spool");

    const proc = Bun.spawn([workerBin, "--data-dir", dd], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = proc.stdout.getReader();
    let carry = "";
    const nextMsg = async (): Promise<any> => {
      while (true) {
        const nl = carry.indexOf("\n");
        if (nl !== -1) {
          const line = carry.slice(0, nl);
          carry = carry.slice(nl + 1);
          if (line.trim()) return JSON.parse(line);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("worker exited early");
        carry += new TextDecoder().decode(value);
      }
    };
    const callWithEvents = async (id: number, op: string, args: Record<string, unknown>) => {
      proc.stdin.write(JSON.stringify({ id, op, args }) + "\n");
      const events: any[] = [];
      while (true) {
        const msg = await nextMsg();
        if (msg.event) events.push(msg);
        else return { reply: msg, events };
      }
    };

    expect((await callWithEvents(0, "ping", {})).reply).toEqual({ id: 0, ok: "pong" });

    const xlsxPath = join(spool, "leads-multi.xlsx");
    writeFileSync(xlsxPath, buildSampleMultiSheetXlsx());

    // Inspect default sheet 1 ("Khách Hàng")
    const insp1 = await callWithEvents(1, "importLeads.inspectFile", { file_path: xlsxPath });
    expect(insp1.reply.ok.file_type).toBe("excel");
    expect(insp1.reply.ok.sheets).toEqual(["Khách Hàng", "Đối Tác"]);
    expect(insp1.reply.ok.selected_sheet).toBe("Khách Hàng");
    expect(insp1.reply.ok.headers).toEqual(["Họ tên", "Công ty", "Điện thoại", "Email", "Giá trị"]);
    expect(insp1.reply.ok.sample_rows).toEqual([
      ["Nguyễn Văn An", "Công ty A & B <HCM>", "912345678", "an.nguyen@example.vn", "2500000"],
    ]);
    expect(insp1.reply.ok.total_rows_estimate).toBe(1);

    // Inspect sheet 2 ("Đối Tác")
    const insp2 = await callWithEvents(2, "importLeads.inspectFile", {
      file_path: xlsxPath,
      sheet_name: "Đối Tác",
    });
    expect(insp2.reply.ok.selected_sheet).toBe("Đối Tác");
    expect(insp2.reply.ok.sample_rows).toEqual([
      ["Trần Thị Bình", 'Đối tác "Xanh"', "+84987654321", "binh.tran@partner.vn", "1250000"],
    ]);

    // Execute sheet 2 ("Đối Tác")
    const exec = await callWithEvents(3, "importLeads.execute", {
      options: {
        file_path: xlsxPath,
        sheet_name: "Đối Tác",
        has_header: true,
        mapping: { name_col: 0, company_col: 1, phone_col: 2, email_col: 3, value_col: 4 },
      },
    });
    expect(exec.reply.ok.inserted).toBe(1);
    expect(exec.reply.ok.failed).toBe(0);
    expect(exec.events.some((e) => e.event === "lead-import-progress" && e.data.percentage === 100)).toBe(true);
    expect(existsSync(xlsxPath)).toBe(false);

    const row = db.query("SELECT name, company, phone, email, value FROM leads").get() as any;
    expect(row).toEqual({
      name: "Trần Thị Bình",
      company: 'Đối tác "Xanh"',
      phone: "0987654321",
      email: "binh.tran@partner.vn",
      value: 1250000,
    });

    proc.stdin.end();
    await proc.exited;
    db.close();
  });
});

describe("RS-V4 #380 M2: templates.testSmtpConnection & campaigns.sendEmailOutreach", () => {
  test("validates port 1..=65535 & host, connects to live TCP listener and reports closed port", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "smtp-test-"));
    const srv = net.createServer((s) => s.end());
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const openPort = (srv.address() as net.AddressInfo).port;

    // Grab an unused closed port
    const tmpSrv = net.createServer();
    await new Promise<void>((res) => tmpSrv.listen(0, "127.0.0.1", res));
    const closedPort = (tmpSrv.address() as net.AddressInfo).port;
    await new Promise<void>((res) => tmpSrv.close(() => res()));

    try {
      const { lines } = await runWorkerRequests(dd, [
        { id: 1, op: "templates.testSmtpConnection", args: { host: "127.0.0.1", port: 0 } },
        { id: 2, op: "templates.testSmtpConnection", args: { host: "127.0.0.1", port: 65536 } },
        { id: 3, op: "templates.testSmtpConnection", args: { host: "bad host", port: 587 } },
        { id: 4, op: "templates.testSmtpConnection", args: { host: "127.0.0.1", port: openPort } },
        { id: 5, op: "templates.testSmtpConnection", args: { host: "127.0.0.1", port: closedPort } },
      ]);
      expect(lines[0].err.code).toBe(-100);
      expect(lines[1].err.code).toBe(-100);
      expect(lines[2].err.code).toBe(-100);
      expect(lines[3]).toEqual({ id: 4, ok: `Successfully connected to 127.0.0.1:${openPort}` });
      expect(typeof lines[4].err).toBe("string");
      expect(lines[4].err).toContain(`Failed to connect to 127.0.0.1:${closedPort}`);
    } finally {
      await new Promise<void>((res) => srv.close(() => res()));
    }
  });

  test("sendEmailOutreach delivers real emails via STARTTLS, emits all 3 events, and writes DB logs", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "smtp-tls-"));
    // Generate ephemeral self-signed cert for 127.0.0.1 via openssl
    const keyPath = join(dd, "srv.key");
    const certPath = join(dd, "srv.crt");
    const gen = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    expect(gen.exitCode).toBe(0);

    const mock = await startMockSmtpServer({
      starttls: {
        key: Buffer.from(await Bun.file(keyPath).arrayBuffer()),
        cert: Buffer.from(await Bun.file(certPath).arrayBuffer()),
      },
    });

    const db = initTestDb(dd);
    db.query(
      `INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at)
       VALUES (1, 'Local STARTTLS', '127.0.0.1', ?, 'sales@rustsale.test', 'TopSecret#Tls1', 'sales@rustsale.test', 'RustSale', 'STARTTLS', '2026-12-16T00:00:00Z')`,
    ).run(mock.port);
    db.query(
      `INSERT INTO email_templates (id, name, subject, content, created_at)
       VALUES (1, 'Chào mừng', 'Xin chào {{name}} từ {{company}}', '<p>Email {{email}}, SĐT {{phone}}</p>', '2026-12-16T00:00:00Z')`,
    ).run();
    db.exec(`
      INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
      VALUES
        (10, 'Nguyễn An', 'ABC Corp', 'New', 1000, '', 'Self', 'an@abc.vn', '0912345678'),
        (11, 'Thiếu Email', 'NoMail Co', 'New', 0, '', 'Self', 'not-an-email', '0901112223'),
        (12, 'Trần Bình', 'XYZ Ltd', 'New', 2000, '', 'Self', 'binh@xyz.vn', '0988777666');
    `);

    try {
      const { lines, rawLines, exitCode } = await runWorkerRequests(
        dd,
        [{ id: 7, op: "campaigns.sendEmailOutreach", args: { smtp_id: 1, template_id: 1, lead_ids: [10, 11, 12] } }],
        { RUSTSALE_SMTP_CA_FILE: certPath },
      );
      expect(exitCode).toBe(0);

      // Verify all 3 event types emitted + final ok: null
      const progressEvents = lines.filter((l) => l.event === "email-outreach-progress");
      const logEvents = lines.filter((l) => l.event === "email-outreach-log");
      const completeEvents = lines.filter((l) => l.event === "email-outreach-complete");
      const reply = lines.find((l) => l.id === 7);

      expect(progressEvents.length).toBeGreaterThanOrEqual(4);
      expect(logEvents.length).toBe(3);
      expect(completeEvents.length).toBe(1);
      expect(completeEvents[0].data.total_sent).toBe(2);
      expect(reply).toEqual({ id: 7, ok: null });

      // Verify real STARTTLS delivery & variable interpolation
      expect(mock.mails.length).toBe(2);
      expect(mock.mails[0]!.usedTls).toBe(true);
      expect(mock.mails[0]!.to[0]).toContain("an@abc.vn");
      expect(mock.mails[0]!.data).toContain("Email an@abc.vn, SĐT 0912345678");
      expect(mock.mails[1]!.usedTls).toBe(true);
      expect(mock.mails[1]!.to[0]).toContain("binh@xyz.vn");

      // Verify zero password trace in stdout
      for (const raw of rawLines) {
        expect(raw).not.toContain("TopSecret#Tls1");
      }

      // Verify DB history & activities
      const hist = db.query("SELECT lead_id, status, error_message FROM email_outreach_history ORDER BY lead_id ASC").all() as any[];
      expect(hist).toEqual([
        { lead_id: 10, status: "SUCCESS", error_message: null },
        { lead_id: 11, status: "SKIPPED", error_message: "No valid email address" },
        { lead_id: 12, status: "SUCCESS", error_message: null },
      ]);
      const acts = db.query("SELECT lead_id, activity_type, content FROM activities ORDER BY lead_id ASC").all() as any[];
      expect(acts.length).toBe(2);
      expect(acts[0].content).toContain("Chào mừng");
    } finally {
      await mock.close();
      db.close();
    }
  });

  test("redacts raw, base64, and AUTH PLAIN base64 passwords from ALL errors, DB rows, and events", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "smtp-redact-"));
    const user = "mailer@rustsale.test";
    const pass = "S3cr3t!Pass#2026_M2";
    const pwB64 = Buffer.from(pass, "utf8").toString("base64");
    const authPlain1 = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
    const authPlain2 = Buffer.from(`${user}\0${user}\0${pass}`, "utf8").toString("base64");

    // Hostile server echoes all 4 secret representations inside the 535 auth rejection!
    const mock = await startMockSmtpServer({
      rejectAuthWith: `Bad creds raw=${pass} b64=${pwB64} p1=${authPlain1} p2=${authPlain2}`,
    });

    const db = initTestDb(dd);
    db.query(
      `INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at)
       VALUES (1, 'Hostile Mock', '127.0.0.1', ?, ?, ?, 'mailer@rustsale.test', 'RustSale', 'NONE', '2026-12-16T00:00:00Z')`,
    ).run(mock.port, user, pass);
    db.query(
      `INSERT INTO email_templates (id, name, subject, content, created_at)
       VALUES (1, 'Test', 'Subj {{name}}', '<p>Body</p>', '2026-12-16T00:00:00Z')`,
    ).run();
    db.exec(`
      INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
      VALUES (20, 'Khách Test', 'Corp', 'New', 0, '', 'Self', 'target@example.vn', '0911223344');
    `);

    try {
      const { lines, rawLines, exitCode } = await runWorkerRequests(dd, [
        { id: 9, op: "campaigns.sendEmailOutreach", args: { smtpId: 1, templateId: 1, leadIds: [20] } },
      ]);
      expect(exitCode).toBe(0);
      expect(lines.find((l) => l.id === 9)).toEqual({ id: 9, ok: null });

      const histRow = db.query("SELECT status, error_message FROM email_outreach_history WHERE lead_id = 20").get() as any;
      const actRow = db.query("SELECT content FROM activities WHERE lead_id = 20").get() as any;
      const logEv = lines.find((l) => l.event === "email-outreach-log");

      expect(histRow.status).toBe("FAILED");
      expect(histRow.error_message).toContain("<redacted>");
      expect(actRow.content).toContain("<redacted>");
      expect(logEv.data.message).toContain("<redacted>");

      // STRICT ZERO-LEAK ASSERTION across stdout, DB history, and DB activities!
      const allSinks = [...rawLines, histRow.error_message, actRow.content];
      for (const secret of [pass, pwB64, authPlain1, authPlain2]) {
        for (const sink of allSinks) {
          expect(sink).not.toContain(secret);
        }
      }
    } finally {
      await mock.close();
      db.close();
    }
  });

  test("RS #571 Wave 3 compat: falls back to email_accounts + AES-256-GCM secret_vault when smtp_servers.password is empty", async () => {
    const dd = mkdtempSync(join(testTmpRoot, "smtp-vault-compat-"));
    const secDir = join(dd, "secrets");
    mkdirSync(secDir, { mode: 0o700, recursive: true });

    const keyPath = join(dd, "srv.key");
    const certPath = join(dd, "srv.crt");
    const gen = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ]);
    expect(gen.exitCode).toBe(0);

    const vaultPass = "VaultAES256GCM#Wave3_2026!";
    const caId = 42;
    const masterKey = randomBytes(32);
    const nonce = randomBytes(12);
    const aad = Buffer.alloc(8);
    aad.writeBigInt64LE(BigInt(caId), 0);
    const cipher = createCipheriv("aes-256-gcm", masterKey, nonce);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(Buffer.from(vaultPass, "utf8")), cipher.final()]);
    const tag = cipher.getAuthTag();
    const blob = Buffer.concat([nonce, ct, tag]);

    writeFileSync(join(secDir, "email_vault_key.secret"), masterKey.toString("base64"), { mode: 0o600 });
    writeFileSync(join(secDir, `email_acc_${caId}.secret`), blob.toString("base64"), { mode: 0o600 });

    const mock = await startMockSmtpServer({
      starttls: {
        key: Buffer.from(await Bun.file(keyPath).arrayBuffer()),
        cert: Buffer.from(await Bun.file(certPath).arrayBuffer()),
      },
    });

    const db = initTestDb(dd);
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_accounts (
        channel_account_id INTEGER PRIMARY KEY,
        legacy_smtp_server_id INTEGER UNIQUE,
        auth_type TEXT NOT NULL DEFAULT 'app_password',
        from_email TEXT NOT NULL,
        from_name TEXT NOT NULL DEFAULT '',
        smtp_host TEXT NOT NULL,
        smtp_port INTEGER NOT NULL DEFAULT 587,
        smtp_security TEXT NOT NULL DEFAULT 'STARTTLS',
        smtp_username TEXT NOT NULL DEFAULT '',
        imap_enabled INTEGER NOT NULL DEFAULT 0,
        secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    // smtp_servers.password is EMPTY '' (post-Wave 3 migration)!
    db.query(
      `INSERT INTO smtp_servers (id, name, host, port, username, password, from_email, from_name, security, created_at)
       VALUES (1, 'Migrated SMTP', '127.0.0.1', ?, 'vault@rsale.test', '', 'vault@rsale.test', 'RSale Vault', 'STARTTLS', '2026-12-23T00:00:00Z')`,
    ).run(mock.port);
    db.query(
      `INSERT INTO email_accounts (channel_account_id, legacy_smtp_server_id, from_email, from_name, smtp_host, smtp_port, smtp_security, smtp_username, secret_ref, created_at, updated_at)
       VALUES (?, 1, 'vault@rsale.test', 'RSale Vault', '127.0.0.1', ?, 'STARTTLS', 'vault@rsale.test', ?, '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')`,
    ).run(caId, mock.port, `email_acc_${caId}`);
    db.query(
      `INSERT INTO email_templates (id, name, subject, content, created_at)
       VALUES (1, 'Vault Outreach', 'Chào {{name}}', '<p>Gửi từ vault!</p>', '2026-12-23T00:00:00Z')`,
    ).run();
    db.exec(`
      INSERT INTO leads (id, name, company, status, value, last_activity, owner, email, phone)
      VALUES (30, 'Lê Cường', 'Vault Co', 'New', 500, '', 'Self', 'cuong@vault.vn', '0909123456');
    `);

    try {
      const { lines, rawLines, exitCode } = await runWorkerRequests(
        dd,
        [{ id: 11, op: "campaigns.sendEmailOutreach", args: { smtp_id: 1, template_id: 1, lead_ids: [30] } }],
        { RUSTSALE_SMTP_CA_FILE: certPath },
      );
      expect(exitCode).toBe(0);
      expect(lines.find((l) => l.id === 11)).toEqual({ id: 11, ok: null });
      expect(mock.mails.length).toBe(1);
      expect(mock.mails[0]!.usedTls).toBe(true);
      expect(mock.mails[0]!.to[0]).toContain("cuong@vault.vn");
      expect(mock.mails[0]!.data).toContain("Gửi từ vault!");
      // Zero vaultPass leak in stdout or DB
      for (const raw of rawLines) expect(raw).not.toContain(vaultPass);
      expect(readFileSync(join(dd, "rustsale.db")).includes(Buffer.from(vaultPass))).toBe(false);
    } finally {
      await mock.close();
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// RS #438 (Track 1): system.openDetached — detached `xdg-open`, containment, denylist, URL rules
// ---------------------------------------------------------------------------
describe("RS #438: system.openDetached (real binary, fake xdg-open)", () => {
  let root = "";
  let dd = "";
  let fakeBin = "";
  let evidence = "";
  const spawned: number[] = [];

  function pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function sleep(ms: number) {
    await new Promise((r) => setTimeout(r, ms));
  }

  async function waitEvidence(timeoutMs = 3000): Promise<string> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (existsSync(evidence)) {
        const txt = readFileSync(evidence, "utf8");
        if (txt.includes("\nEND\n")) return txt;
      }
      await sleep(20);
    }
    return existsSync(evidence) ? readFileSync(evidence, "utf8") : "";
  }

  function evField(txt: string, key: string): string {
    const m = new RegExp(`^${key}=(.*)$`, "m").exec(txt);
    return m ? m[1]! : "";
  }

  /** Long-lived worker with an NDJSON request/response pipe. */
  function startWorker(pathPrefix: string | null, extraEnv: Record<string, string> = {}) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    if (pathPrefix !== null) env.PATH = `${pathPrefix}:${env.PATH ?? ""}`;
    Object.assign(env, extraEnv);
    const proc = Bun.spawn([workerBin, "--data-dir", dd], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const reader = proc.stdout.getReader();
    let buf = "";
    const dec = new TextDecoder();
    async function readLine(): Promise<any> {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          return JSON.parse(line);
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("worker stdout closed");
        buf += dec.decode(value);
      }
    }
    let nextId = 1;
    async function rpc(args: Record<string, unknown>) {
      const id = nextId++;
      const t0 = performance.now();
      proc.stdin.write(JSON.stringify({ id, op: "system.openDetached", args }) + "\n");
      proc.stdin.flush();
      const res = await readLine();
      expect(res.id).toBe(id);
      return { res, ms: performance.now() - t0 };
    }
    return { proc, rpc };
  }

  beforeAll(() => {
    root = mkdtempSync(join(testTmpRoot, "open-"));
    dd = join(root, "data");
    fakeBin = join(root, "bin");
    evidence = join(root, "evidence.txt");
    for (const sub of ["open-cache", "exports", "attachments-spool", "exports-evil"]) {
      mkdirSync(join(dd, sub), { recursive: true });
    }
    mkdirSync(fakeBin, { recursive: true });
    // Fake viewer: noisy on stdout/stderr, keeps inherited pipes open for 3 s, records evidence.
    const script = [
      "#!/bin/sh",
      'echo "noise-out"; echo "noise-err" >&2',
      `F0=$(readlink /proc/$$/fd/0); F1=$(readlink /proc/$$/fd/1); F2=$(readlink /proc/$$/fd/2)`,
      `ls -l /proc/$$/fd > "${evidence}.fds" 2>/dev/null; PIPES=$(grep -c 'pipe:' "${evidence}.fds"); FDS=$(grep -c . "${evidence}.fds")`,
      `PG=$(ps -o pgid= -p $$ | tr -d ' '); SD=$(ps -o sid= -p $$ | tr -d ' ')`,
      `{`,
      `  echo "pid=$$"; echo "pgid=$PG"; echo "sid=$SD"`,
      `  echo "fd0=$F0"; echo "fd1=$F1"; echo "fd2=$F2"`,
      `  echo "fds=$FDS"; echo "pipes=$PIPES"; echo "argc=$#"`,
      `  printf 'arg1=%s\\n' "$1"`,
      `  echo "END"`,
      `} > "${evidence}.tmp" 2>/dev/null`,
      `mv "${evidence}.tmp" "${evidence}"`,
      "sleep 3",
      "",
    ].join("\n");
    writeFileSync(join(fakeBin, "xdg-open"), script, { mode: 0o755 });
    chmodSync(join(fakeBin, "xdg-open"), 0o755);
    writeFileSync(join(dd, "open-cache", "a.pdf"), "%PDF-1.4\n");
    writeFileSync(join(dd, "exports", "report.xlsx"), "x");
    writeFileSync(join(dd, "attachments-spool", "ảnh.jpg"), "x");
    writeFileSync(join(dd, "exports", `Giấy đề nghị "bồi thường" it's.pdf`), "x");
    writeFileSync(join(dd, "exports", "data.bin"), "x");
    writeFileSync(join(dd, "exports", "data.dat"), "x");
    writeFileSync(join(dd, "rustsale.db"), "x");
    writeFileSync(join(dd, "exports-evil", "a.pdf"), "x");
  });

  afterAll(() => {
    for (const pid of spawned) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    Bun.spawnSync(["pkill", "-KILL", "-f", fakeBin]);
  });

  async function openAndCheck(args: Record<string, unknown>, expectedArg: string) {
    rmSync(evidence, { force: true });
    const w = startWorker(fakeBin);
    try {
      const { res, ms } = await w.rpc(args);
      expect(res.ok).toEqual({ opened: true });
      expect(ms).toBeLessThan(500);
      const ev = await waitEvidence();
      expect(ev).toContain("END");
      const viewerPid = Number(evField(ev, "pid"));
      spawned.push(viewerPid);
      expect(evField(ev, "argc")).toBe("1");
      expect(evField(ev, "arg1")).toBe(expectedArg);
      const workerPid = w.proc.pid;
      const workerPgid = Number(
        Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(workerPid)]).stdout.toString().trim(),
      );
      const workerSid = Number(
        Bun.spawnSync(["ps", "-o", "sid=", "-p", String(workerPid)]).stdout.toString().trim(),
      );
      expect(Number(evField(ev, "pgid"))).not.toBe(workerPgid);
      expect(Number(evField(ev, "sid"))).not.toBe(workerSid);
      expect(evField(ev, "fd0")).toBe("/dev/null");
      expect(evField(ev, "fd1")).toBe("/dev/null");
      expect(evField(ev, "fd2")).toBe("/dev/null");
      expect(evField(ev, "pipes")).toBe("0");
      return { w, viewerPid, ms };
    } catch (e) {
      w.proc.kill("SIGKILL");
      throw e;
    }
  }

  test("file in open-cache / exports / attachments-spool and folder in exports return opened:true in <500ms, detached", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ kind: "file", target: join(dd, "open-cache", "a.pdf") }, join(dd, "open-cache", "a.pdf")],
      [{ kind: "file", target: join(dd, "exports", "report.xlsx") }, join(dd, "exports", "report.xlsx")],
      [{ kind: "file", target: join(dd, "attachments-spool", "ảnh.jpg") }, join(dd, "attachments-spool", "ảnh.jpg")],
      [{ kind: "folder", target: join(dd, "exports") }, join(dd, "exports")],
      [{ kind: "folder", target: dd }, dd],
      [{ kind: "url", target: "https://creditbird.vn/docs?a=1" }, "https://creditbird.vn/docs?a=1"],
      [{ kind: "url", target: "HTTP://Example.com:8080/x#y" }, "HTTP://Example.com:8080/x#y"],
      [{ kind: "file", target: join(dd, "exports", "data.bin") }, join(dd, "exports", "data.bin")],
      [{ kind: "file", target: join(dd, "exports", "data.dat") }, join(dd, "exports", "data.dat")],
      // args.dataDir identical to the worker's data dir is accepted (never widens)
      [{ kind: "file", target: join(dd, "exports", "report.xlsx"), dataDir: dd }, join(dd, "exports", "report.xlsx")],
    ];
    for (const [args, expected] of cases) {
      const { w, viewerPid } = await openAndCheck(args, expected);
      w.proc.kill("SIGKILL");
      await w.proc.exited;
      process.kill(viewerPid, "SIGKILL");
    }
  });

  test("argv[1] is passed verbatim (quotes, apostrophes, UTF-8) with no shell", async () => {
    const name = `Giấy đề nghị "bồi thường" it's.pdf`;
    const p = join(dd, "exports", name);
    const { w, viewerPid } = await openAndCheck({ kind: "file", target: p }, p);
    w.proc.kill("SIGKILL");
    await w.proc.exited;
    process.kill(viewerPid, "SIGKILL");
  });

  test("viewer survives SIGTERM of the worker (own session, no killpg reach)", async () => {
    const { w, viewerPid } = await openAndCheck({ kind: "file", target: join(dd, "open-cache", "a.pdf") }, join(dd, "open-cache", "a.pdf"));
    w.proc.kill("SIGTERM");
    await w.proc.exited;
    // killpg of the worker group must not reach the viewer
    Bun.spawnSync(["kill", "-TERM", `-${w.proc.pid}`]);
    await sleep(300);
    expect(pidAlive(viewerPid)).toBe(true);
    process.kill(viewerPid, "SIGKILL");
    await sleep(100);
  });

  test("no xdg-open in PATH -> -125 in <500ms, never a false opened:true", async () => {
    const empty = join(root, "empty-path");
    mkdirSync(empty, { recursive: true });
    const w = startWorker(null, { PATH: empty });
    try {
      const { res, ms } = await w.rpc({ kind: "file", target: join(dd, "open-cache", "a.pdf") });
      expect(res.err?.code).toBe(-125);
      expect(res.ok).toBeUndefined();
      expect(ms).toBeLessThan(500);
      const u = await w.rpc({ kind: "url", target: "https://creditbird.vn/" });
      expect(u.res.err?.code).toBe(-125);
    } finally {
      w.proc.kill("SIGKILL");
      await w.proc.exited;
    }
  });

  test("worker.info advertises system.openDetached", async () => {
    const { lines } = await runWorkerRequests(dd, [{ id: 1, op: "worker.info" }]);
    expect(lines[0].ok.ops).toContain("system.openDetached");
  });

  test("security matrix: -120 / -121 / -122 / -123 never spawn a viewer", async () => {
    rmSync(evidence, { force: true });
    const w = startWorker(fakeBin);
    try {
      const code = async (args: Record<string, unknown>) => (await w.rpc(args)).res.err?.code;

      // -122 executable extensions (inside an allowed dir)
      const exts = ["sh", "desktop", "exe", "appimage", "bat", "cmd", "js", "jar", "SH", "Exe", "py", "ps1", "lnk", "run"];
      for (const e of exts) {
        const f = join(dd, "exports", `evil.${e}`);
        writeFileSync(f, "x");
        expect(await code({ kind: "file", target: f })).toBe(-122);
      }
      const trailing = join(dd, "exports", "evil.exe.");
      writeFileSync(trailing, "x");
      expect(await code({ kind: "file", target: trailing })).toBe(-122);
      const trailingSpace = join(dd, "exports", "evil.sh ");
      writeFileSync(trailingSpace, "x");
      expect(await code({ kind: "file", target: trailingSpace })).toBe(-122);

      // -120 bad params
      expect(await code({ kind: "bogus", target: join(dd, "exports", "report.xlsx") })).toBe(-120);
      expect(await code({ target: join(dd, "exports", "report.xlsx") })).toBe(-120);
      expect(await code({ kind: "file" })).toBe(-120);
      expect(await code({ kind: "file", target: "" })).toBe(-120);
      expect(await code({ kind: "file", target: "exports/report.xlsx" })).toBe(-120);
      expect(await code({ kind: "file", target: `${dd}/exports/../exports/report.xlsx` })).toBe(-120);
      expect(await code({ kind: "file", target: `${dd}/exports/..` })).toBe(-120);
      expect(await code({ kind: "file", target: `${dd}/exports/rep\u0000ort.xlsx` })).toBe(-120);
      expect(await code({ kind: "file", target: `${dd}/exports/rep\nort.xlsx` })).toBe(-120);
      expect(await code({ kind: "file", target: "-rf" })).toBe(-120);
      expect(await code({ kind: "file", target: "/" + "a".repeat(4100) })).toBe(-120);
      expect(await code({ kind: "folder", target: `${dd}/../` })).toBe(-120);
      // forged args.dataDir can never loosen the policy
      expect(await code({ kind: "file", target: "/etc/passwd", dataDir: "/etc" })).toBe(-120);
      expect(await code({ kind: "file", target: join(dd, "exports", "report.xlsx"), dataDir: "/etc" })).toBe(-120);
      expect(await code({ kind: "folder", target: "/etc", dataDir: "/" })).toBe(-120);

      // -121 containment
      expect(await code({ kind: "file", target: join(dd, "rustsale.db") })).toBe(-121);
      expect(await code({ kind: "file", target: join(dd, "exports-evil", "a.pdf") })).toBe(-121);
      expect(await code({ kind: "file", target: "/etc/passwd" })).toBe(-121);
      expect(await code({ kind: "file", target: join(dd, "exports", "missing.pdf") })).toBe(-121);
      expect(await code({ kind: "folder", target: "/etc" })).toBe(-121);
      expect(await code({ kind: "folder", target: "/tmp" })).toBe(-121);
      expect(await code({ kind: "folder", target: join(dd, "missing-dir") })).toBe(-121);

      // leaf symlink -> /etc/passwd, and dir symlink inside open-cache -> /tmp
      symlinkSync("/etc/passwd", join(dd, "open-cache", "leak.pdf"));
      expect(await code({ kind: "file", target: join(dd, "open-cache", "leak.pdf") })).toBe(-121);
      symlinkSync("/tmp", join(dd, "open-cache", "tmplink"));
      expect(await code({ kind: "folder", target: join(dd, "open-cache", "tmplink") })).toBe(-121);
      mkdirSync(join(root, "outside"), { recursive: true });
      writeFileSync(join(root, "outside", "secret.pdf"), "x");
      symlinkSync(join(root, "outside"), join(dd, "open-cache", "dirlink"));
      expect(await code({ kind: "file", target: join(dd, "open-cache", "dirlink", "secret.pdf") })).toBe(-121);

      // wrong type
      expect(await code({ kind: "file", target: join(dd, "exports") })).toBe(-121);
      expect(await code({ kind: "folder", target: join(dd, "exports", "report.xlsx") })).toBe(-121);

      // -123 URLs
      for (const u of [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,x",
        "http://user@evil.com",
        "https://user:pw@evil.com/x",
        "https://a.com\nfoo",
        "-flag",
        "https://a.com/ b",
        "https://a.com/<x>",
        "https://a.com/'x",
        'https://a.com/"x',
        "https://a.com/`x",
        "https://a.com/\\x",
        "http://",
        "https://",
        "https:///path",
        "ftp://a.com",
        "https://a.com/" + "x".repeat(4100),
      ]) {
        expect(await code({ kind: "url", target: u })).toBe(u.length > 4096 ? -120 : -123);
      }

      // none of the rejected requests spawned a viewer
      await sleep(200);
      expect(existsSync(evidence)).toBe(false);
      // the worker is still healthy
      const { res } = await w.rpc({ kind: "folder", target: dd });
      expect(res.ok).toEqual({ opened: true });
      const ev = await waitEvidence();
      spawned.push(Number(evField(ev, "pid")));
    } finally {
      w.proc.kill("SIGKILL");
      await w.proc.exited;
    }
  });

  test("RPC latency is far below 500ms even while the viewer holds pipes (median over 20 calls)", async () => {
    const w = startWorker(fakeBin);
    const times: number[] = [];
    try {
      for (let i = 0; i < 20; i++) {
        const { res, ms } = await w.rpc({ kind: "file", target: join(dd, "open-cache", "a.pdf") });
        expect(res.ok).toEqual({ opened: true });
        times.push(ms);
      }
    } finally {
      w.proc.kill("SIGKILL");
      await w.proc.exited;
      Bun.spawnSync(["pkill", "-KILL", "-f", fakeBin]);
    }
    times.sort((a, b) => a - b);
    expect(times[10]!).toBeLessThan(50);
    expect(times[19]!).toBeLessThan(500);
    console.log(`RS438 openDetached latency ms: median=${times[10]!.toFixed(2)} max=${times[19]!.toFixed(2)}`);
  });
});
