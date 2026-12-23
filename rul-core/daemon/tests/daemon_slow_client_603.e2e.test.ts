// RS #603: one slow or silent client must not stall the loopback daemon for anyone else.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const TOKEN = "rs603-test-token-0123456789abcdef";
const FAST_MS = 1000;

let root = "";
let port = 0;
let proc: ReturnType<typeof Bun.spawn> | undefined;
const open: Socket[] = [];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "rsale-603-"));
  let bin = process.env.RSALE_DAEMON_BIN || process.env.RUSTSALE_DAEMON_BIN || "";
  if (!bin) {
    const b = Bun.spawnSync([BUILD_SCRIPT, join(root, "build")]);
    if (b.exitCode !== 0) throw new Error(b.stderr.toString());
    bin = b.stdout.toString().trim().split("\n").pop()!;
  }
  mkdirSync(join(root, "data"));
  const log = join(root, "stderr.log");
  proc = Bun.spawn(
    [bin, "--data-dir", join(root, "data"), "--secret-store", "env", "--port", "0", "--worker-bin", "/bin/false", "--engine-bin", "/bin/false"],
    { stdin: "ignore", stdout: "ignore", stderr: Bun.file(log), env: { ...process.env, RSALE_LOCAL_API_TOKEN: TOKEN } },
  );
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !port) {
    const m = existsSync(log) && readFileSync(log, "utf8").match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) port = Number(m[1]);
    else await Bun.sleep(50);
  }
  if (!port) throw new Error("rsale-daemon did not start");
}, 120_000);

afterAll(async () => {
  for (const s of open) s.destroy();
  proc?.kill();
  await proc?.exited;
  if (root) rmSync(root, { recursive: true, force: true });
});

type Client = { socket: Socket; response: Promise<string> };

async function client(first = ""): Promise<Client> {
  const socket = connect({ host: "127.0.0.1", port });
  open.push(socket);
  let got = "";
  const response = new Promise<string>((done) => {
    socket.on("data", (d) => (got += d.toString()));
    socket.on("error", () => done(got));
    socket.on("close", () => done(got));
  });
  await new Promise<void>((done, fail) => {
    socket.once("connect", () => done());
    socket.once("error", fail);
  });
  if (first) socket.write(first);
  return { socket, response };
}

const head = (length: number) =>
  `POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;

const rpc = (pad = 0) =>
  JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: { pad: "x".repeat(pad) } });

// The daemon has no workers here, so /healthz answers 503; only the latency matters.
async function healthzFast() {
  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(FAST_MS) });
  await res.text();
  expect([200, 503]).toContain(res.status);
  expect(performance.now() - started).toBeLessThan(FAST_MS);
}

async function whileStalled(first: string[]) {
  const clients = await Promise.all(first.map((f) => client(f)));
  await Bun.sleep(100);
  try {
    await healthzFast();
  } finally {
    for (const c of clients) c.socket.destroy();
  }
}

afterEach(() => {
  for (const s of open.splice(0)) s.destroy();
});

describe("RS #603 slow clients do not stall the daemon", () => {
  test("partial header then silence", async () => {
    await whileStalled(["GET /healthz HT"]);
  });

  test("connect without sending anything", async () => {
    await whileStalled([""]);
  });

  test("body shorter than Content-Length", async () => {
    await whileStalled([head(50) + "ab"]);
  });

  test("more silent connections than there are slots", async () => {
    await whileStalled(Array.from({ length: 48 }, () => "POST /mcp HT"));
    await healthzFast();
  });

  test("request trickled byte by byte still completes, /healthz stays fast meanwhile", async () => {
    const c = await client();
    const request = "GET /healthz HTTP/1.1\r\n\r\n";
    for (const [i, byte] of [...request].entries()) {
      c.socket.write(byte);
      await Bun.sleep(20);
      if (i % 8 === 4) await healthzFast();
    }
    expect(await c.response).toMatch(/^HTTP\/1\.1 (200|503)/);
  });

  test("large valid body sent in pieces is answered in full", async () => {
    const body = rpc(400_000);
    const c = await client(head(Buffer.byteLength(body)));
    for (let at = 0; at < body.length; at += 50_000) {
      c.socket.write(body.slice(at, at + 50_000));
      await Bun.sleep(30);
      await healthzFast();
    }
    const res = await c.response;
    expect(res).toStartWith("HTTP/1.1 200");
    expect(res).toContain('"tools"');
  });

  test("Content-Length above the limit is 413 without waiting for the body", async () => {
    const c = await client(head(600_000));
    expect(await c.response).toStartWith("HTTP/1.1 413");
  });

  test("half-closed partial request is 400", async () => {
    const c = await client();
    c.socket.end("GET /healthz HT");
    expect(await c.response).toStartWith("HTTP/1.1 400");
  });

  test(
    "a request still incomplete after 10 s is answered 400 and closed",
    async () => {
      const started = Date.now();
      const header = await client("GET /healthz HT");
      const body = await client(head(50) + "ab");
      expect(await header.response).toStartWith("HTTP/1.1 400");
      expect(await body.response).toStartWith("HTTP/1.1 400");
      expect(Date.now() - started).toBeGreaterThan(9_000);
      expect(Date.now() - started).toBeLessThan(13_000);
    },
    20_000,
  );
});
