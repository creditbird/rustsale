// RS #598: rsale-daemon serves GET /skill.md and GET /llms.txt on loopback (pure Rul, no token).
// SKILL.md resolution: <exe dir>/skills/rsale/SKILL.md -> /opt/rsale -> /usr/share/rsale -> built-in guide.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./local_workers";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/v4/build-rul-daemon.sh");
const SECRET = "TOP-SECRET-must-not-leak";

let root = "";
let skillPath = "";
let base = "";
let proc: ReturnType<typeof Bun.spawn> | undefined;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "rsale-598-"));
  let built = process.env.RSALE_DAEMON_BIN || process.env.RUSTSALE_DAEMON_BIN || "";
  if (!built) {
    const b = Bun.spawnSync([BUILD_SCRIPT, join(root, "build")]);
    if (b.exitCode !== 0) throw new Error(b.stderr.toString());
    built = b.stdout.toString().trim().split("\n").pop()!;
  }
  // Run a copy so the "beside the binary" lookup is under our control.
  const bin = join(root, "rsale-daemon");
  copyFileSync(built, bin);
  chmodSync(bin, 0o755);
  mkdirSync(join(root, "skills/rsale"), { recursive: true });
  skillPath = join(root, "skills/rsale/SKILL.md");
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const log = join(root, "stderr.log");
  proc = Bun.spawn(
    [bin, "--data-dir", dataDir, "--secret-store", "env", "--port", "0", "--worker-bin", "/bin/false", "--engine-bin", "/bin/false"],
    { stdin: "ignore", stdout: "ignore", stderr: Bun.file(log) },
  );
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !base) {
    const m = existsSync(log) && readFileSync(log, "utf8").match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (m) base = m[1]!;
    else await Bun.sleep(50);
  }
  if (!base) throw new Error("rsale-daemon did not start");
}, 120_000);

afterAll(async () => {
  proc?.kill();
  await proc?.exited;
  if (root) rmSync(root, { recursive: true, force: true });
});

const get = (path: string, init?: RequestInit) => fetch(base + path, init);

describe("RS #598 /skill.md and /llms.txt", () => {
  test("serves the bundled SKILL.md byte for byte, without a token", async () => {
    const body = "---\nname: rsale\n---\n# RSale tiếng Việt\n" + "x".repeat(40_000) + "\n";
    writeFileSync(skillPath, body);
    const res = await get("/skill.md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await res.text()).toBe(body);
  });

  test("serves /llms.txt as a small index", async () => {
    const res = await get("/llms.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await res.text();
    for (const s of ["/skill.md", "/mcp", "/v1/rpc", "/healthz", "rsale-cli --help"]) expect(body).toContain(s);
    expect(Buffer.byteLength(body)).toBeLessThan(2048);
  });

  for (const path of ["/skill.md", "/llms.txt"]) {
    test(`${path}: foreign Origin is 403, loopback Origin is 200`, async () => {
      for (const origin of ["https://evil.com", "null", "http://127.0.0.1.evil.com"]) {
        const res = await get(path, { headers: { Origin: origin } });
        expect(res.status).toBe(403);
        await res.text();
      }
      const ok = await get(path, { headers: { Origin: "http://localhost:3000" } });
      expect(ok.status).toBe(200);
      await ok.text();
    });

    test(`${path}: non-GET is 405 with Allow: GET`, async () => {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const res = await get(path, { method });
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("GET");
        await res.text();
      }
    });
  }

  test("a symlinked SKILL.md is refused (O_NOFOLLOW)", async () => {
    const target = join(root, "secret.txt");
    writeFileSync(target, SECRET);
    rmSync(skillPath, { force: true });
    symlinkSync(target, skillPath);
    const res = await get("/skill.md");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(SECRET);
    expect(body).toContain("name: rsale");
  });

  test("oversized, empty, directory or missing SKILL.md falls back", async () => {
    const cases: Array<() => void> = [
      () => writeFileSync(skillPath, "Z".repeat(65_537)),
      () => writeFileSync(skillPath, ""),
      () => mkdirSync(skillPath),
      () => {},
    ];
    for (const make of cases) {
      rmSync(skillPath, { recursive: true, force: true });
      make();
      const res = await get("/skill.md");
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain("ZZZZ");
      expect(body).toContain("name: rsale");
    }
  });

  test("exactly 64 KiB is still served", async () => {
    rmSync(skillPath, { recursive: true, force: true });
    writeFileSync(skillPath, "a".repeat(65_536));
    expect((await (await get("/skill.md")).text()).length).toBe(65_536);
  });

  test("neighbouring paths stay 404 and /healthz still answers", async () => {
    for (const p of ["/skill.mdx", "/SKILL.md", "/llms.txt/", "/skills/rsale/SKILL.md"]) {
      expect((await get(p)).status).toBe(404);
    }
    expect([200, 503]).toContain((await get("/healthz")).status);
  });
});
