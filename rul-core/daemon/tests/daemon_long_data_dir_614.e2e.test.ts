// RS #614: a data dir too long for a Unix socket must not make the daemon exit silently.
// daemon.sock is "<dataDir>/daemon.sock" and sun_path holds 107 bytes, so 95 bytes is the longest
// data dir that still gets a socket. The exit needed stdout to be readable by poll() (a regular file
// or /dev/null, not the write end of a pipe), so the daemon's output goes to files here.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WORKER_ENV } from "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const TOKEN = "rs614-test-token-0123456789abcdef";
const SOCK_SUFFIX = "/daemon.sock";
const LONGEST_WITH_SOCKET = 107 - SOCK_SUFFIX.length;
const WARNING = "daemon.sock path exceeds 107 bytes, Unix socket disabled";

let root = "";
let daemonBin = "";

beforeAll(() => {
  // A short base, so the padded data dir can hit an exact length whatever TMPDIR is.
  root = mkdtempSync(existsSync("/tmp") ? "/tmp/r614-" : join(tmpdir(), "r614-"));
  daemonBin = process.env.RSALE_DAEMON_BIN || process.env.RUSTSALE_DAEMON_BIN || "";
  if (!daemonBin) {
    const b = Bun.spawnSync([BUILD_SCRIPT, join(root, "build")]);
    if (b.exitCode !== 0) throw new Error(b.stderr.toString());
    daemonBin = b.stdout.toString().trim().split("\n").pop()!;
  }
}, 120_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function dataDirOfLength(length: number): string {
  const home = mkdtempSync(join(root, "h-"));
  const dir = join(home, "d".repeat(length - Buffer.byteLength(home) - 1));
  expect(Buffer.byteLength(dir)).toBe(length);
  mkdirSync(dir);
  return dir;
}

async function run(length: number) {
  const dataDir = dataDirOfLength(length);
  const home = resolve(dataDir, "..");
  const out = join(home, "stdout.log");
  const err = join(home, "stderr.log");
  const proc = Bun.spawn([daemonBin, "--data-dir", dataDir, "--secret-store", "env", "--port", "0"], {
    stdin: "ignore",
    stdout: Bun.file(out),
    stderr: Bun.file(err),
    env: { ...WORKER_ENV, HOME: home, PATH: process.env.PATH ?? "/usr/bin", RSALE_LOCAL_API_TOKEN: TOKEN },
  });
  const read = () => [out, err].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "")).join("");
  try {
    let port = 0;
    const deadline = Date.now() + 10_000;
    while (!port && Date.now() < deadline) {
      port = Number(read().match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1] ?? 0);
      if (!port) await Bun.sleep(50);
    }
    expect(port).toBeGreaterThan(0);
    await Bun.sleep(1000); // the broken daemon was gone about 0.1 s after "listening"
    expect(proc.exitCode).toBeNull();
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5000) });
      expect(res.status).toBe(200);
    }
    const sock = join(dataDir, "daemon.sock");
    const hasSocket = existsSync(sock) && statSync(sock).isSocket();
    // SIGTERM must reach the daemon's signalfd: a graceful exit 0, not death by signal.
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, Bun.sleep(10_000)]);
    return { log: read(), hasSocket, exitCode: proc.exitCode, signalCode: proc.signalCode };
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

describe("RS #614 long data dir", () => {
  test(`${LONGEST_WITH_SOCKET} bytes: serves with the Unix socket`, async () => {
    const r = await run(LONGEST_WITH_SOCKET);
    expect(r.log).not.toContain(WARNING);
    expect(r.hasSocket).toBe(true);
    expect(r.signalCode).toBeNull();
    expect(r.exitCode).toBe(0);
  }, 40_000);

  for (const length of [LONGEST_WITH_SOCKET + 1, 180]) {
    test(`${length} bytes: warns, disables the Unix socket and keeps serving`, async () => {
      const r = await run(length);
      expect(r.log).toContain(WARNING);
      expect(r.hasSocket).toBe(false);
      expect(r.signalCode).toBeNull();
      expect(r.exitCode).toBe(0);
    }, 40_000);
  }
});
