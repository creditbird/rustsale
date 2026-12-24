// RS #603: one slow or silent client must not stall the loopback daemon for anyone else.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const TOKEN = "rs603-test-token-0123456789abcdef";
const FAST_MS = 1000;
const CLK_TCK = (() => {
  const r = Bun.spawnSync(["getconf", "CLK_TCK"]);
  const n = Number(r.stdout.toString().trim());
  return Number.isFinite(n) && n > 0 ? n : 100;
})();

let root = "";
let daemonBin = "";
let port = 0;
let proc: ReturnType<typeof Bun.spawn> | undefined;
const open: Socket[] = [];

async function waitListeningPort(log: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = existsSync(log) && readFileSync(log, "utf8").match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) return Number(m[1]);
    await Bun.sleep(50);
  }
  throw new Error("rsale-daemon did not start");
}

function readCpuSeconds(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const rest = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  // Fields after "(comm) ": 0=state(3), ..., 11=utime(14), 12=stime(15).
  const ticks = Number(rest[11]) + Number(rest[12]);
  return ticks / CLK_TCK;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "rsale-603-"));
  daemonBin = process.env.RSALE_DAEMON_BIN || process.env.RUSTSALE_DAEMON_BIN || "";
  if (!daemonBin) {
    const b = Bun.spawnSync([BUILD_SCRIPT, join(root, "build")]);
    if (b.exitCode !== 0) throw new Error(b.stderr.toString());
    daemonBin = b.stdout.toString().trim().split("\n").pop()!;
  }
  mkdirSync(join(root, "data"));
  const log = join(root, "stderr.log");
  proc = Bun.spawn(
    [daemonBin, "--data-dir", join(root, "data"), "--secret-store", "env", "--port", "0", "--worker-bin", "/bin/false", "--engine-bin", "/bin/false"],
    { stdin: "ignore", stdout: "ignore", stderr: Bun.file(log), env: { ...process.env, RSALE_LOCAL_API_TOKEN: TOKEN } },
  );
  port = await waitListeningPort(log);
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

  test("half-closed partial request is 400", () => {
    // Use a raw OS socket (Python) so half-close (SHUT_WR) is not truncated by
    // bun 1.3.x node:net shutdown handling before the server's 400 response arrives.
    const py = [
      "import socket, sys",
      "s = socket.create_connection(('127.0.0.1', int(sys.argv[1])), timeout=5.0)",
      "s.sendall(b'GET /healthz HT')",
      "s.shutdown(socket.SHUT_WR)",
      "chunks = []",
      "while True:",
      "    d = s.recv(4096)",
      "    if not d:",
      "        break",
      "    chunks.append(d)",
      "s.close()",
      "sys.stdout.buffer.write(b''.join(chunks))",
    ].join("\n");
    const r = Bun.spawnSync(["python3", "-c", py, String(port)]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toStartWith("HTTP/1.1 400");
  });

  async function assertPostTickIdleAndFast(stdinMode: "ignore" | "pipe") {
    const dir = mkdtempSync(join(root, `tick-${stdinMode}-`));
    const dataDir = join(dir, "data");
    mkdirSync(dataDir);
    const log = join(dir, "stderr.log");
    const tickMs = 800;
    const child = Bun.spawn(
      [
        daemonBin,
        "--data-dir",
        dataDir,
        "--secret-store",
        "env",
        "--port",
        "0",
        "--worker-bin",
        "/bin/false",
        "--engine-bin",
        "/bin/false",
      ],
      {
        stdin: stdinMode,
        stdout: "ignore",
        stderr: Bun.file(log),
        env: {
          ...process.env,
          RSALE_LOCAL_API_TOKEN: TOKEN,
          RSALE_CAMPAIGN_TICK_MS: String(tickMs),
        },
      },
    );
    try {
      const childPort = await waitListeningPort(log);

      // Wait past tick 1 (first tick passes 60 to Call 29) and measure idle CPU.
      await Bun.sleep(tickMs + 150);
      const cpu1Start = readCpuSeconds(child.pid);
      const wall1Start = performance.now();
      await Bun.sleep(500);
      const cpu1Delta = readCpuSeconds(child.pid) - cpu1Start;
      const wall1Sec = (performance.now() - wall1Start) / 1000;
      const cpu1Ratio = cpu1Delta / wall1Sec;

      // Wait past tick 2 (subsequent ticks pass 0 to Call 29) and measure idle CPU.
      await Bun.sleep(Math.max(250, tickMs - 400));
      const cpu2Start = readCpuSeconds(child.pid);
      const wall2Start = performance.now();
      await Bun.sleep(500);
      const cpu2Delta = readCpuSeconds(child.pid) - cpu2Start;
      const wall2Sec = (performance.now() - wall2Start) / 1000;
      const cpu2Ratio = cpu2Delta / wall2Sec;

      // Probe /healthz 5 times sequentially after tick 2: if poll() is watching
      // stdin (fd 0) on an open pipe instead of epoll_fd, each probe stalls up to 500 ms.
      const latencies: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const res = await fetch(`http://127.0.0.1:${childPort}/healthz`, {
          signal: AbortSignal.timeout(2_000),
        });
        await res.text();
        expect([200, 503]).toContain(res.status);
        latencies.push(performance.now() - t0);
      }
      latencies.sort((a, b) => a - b);
      const medianMs = latencies[Math.floor(latencies.length / 2)]!;

      expect(cpu1Ratio).toBeLessThan(0.25);
      expect(cpu2Ratio).toBeLessThan(0.25);
      expect(medianMs).toBeLessThan(100);
    } finally {
      child.kill();
      await child.exited;
    }
  }

  test(
    "stays idle and fast after campaign ticks (stdin=/dev/null)",
    async () => {
      await assertPostTickIdleAndFast("ignore");
    },
    15_000,
  );

  test(
    "stays idle and fast after campaign ticks (stdin=pipe)",
    async () => {
      await assertPostTickIdleAndFast("pipe");
    },
    15_000,
  );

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
