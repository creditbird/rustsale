// RS #608: daemon tests must run the workers built from this checkout, never an installed RSale.
// The daemon falls back to /opt/rsale/rsale-*-worker when a worker is not named, so importing this
// file builds every worker whose env var is unset and names it through the legacy RUSTSALE_*_BIN
// (lowest precedence: RSALE_* vars and CLI flags a test sets still win).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../..");

const BINS = {
  DAEMON: "daemon",
  WORKER: "worker",
  WA_WORKER: "wa-worker",
  ZALO_WORKER: "zalo-worker",
  TG_WORKER: "tg-worker",
  EMAIL_WORKER: "email-worker",
  MEDIA_WORKER: "media-worker",
  WEBHOOK_WORKER: "webhook-worker",
  LICENSE_WORKER: "license-worker",
  UTIL_WORKER: "util-worker",
  SCRAPER_WORKER: "scraper-worker",
  MCP: "mcp",
} as const;

let outDir = "";

/** Path from RSALE_/RUSTSALE_<kind>_BIN, else a fresh local build. Throws, never skips. */
export function localBin(kind: keyof typeof BINS): string {
  const key = process.env[`RSALE_${kind}_BIN`] ? `RSALE_${kind}_BIN` : `RUSTSALE_${kind}_BIN`;
  const fromEnv = process.env[key];
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`${key}=${fromEnv} does not exist`);
    return fromEnv;
  }
  if (!outDir) {
    outDir = mkdtempSync(join(tmpdir(), "rs608-workers-"));
    process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
  }
  const script = `scripts/v4/build-rul-${BINS[kind]}.sh`;
  const r = Bun.spawnSync(["bash", script, join(outDir, BINS[kind])], {
    cwd: REPO_ROOT,
    env: { ...process.env },
  });
  const bin = r.stdout.toString().trim().split("\n").pop() ?? "";
  if (r.exitCode !== 0 || !existsSync(bin)) {
    throw new Error(`no local build for ${key}: ${script} failed (exit ${r.exitCode})\n${r.stderr.toString()}`);
  }
  process.env[`RUSTSALE_${kind}_BIN`] = bin;
  return bin;
}

/** For spawns that start from a scrubbed environment. */
export const WORKER_ENV: Record<string, string> = Object.fromEntries(
  (Object.keys(BINS) as (keyof typeof BINS)[])
    .filter((k) => k !== "DAEMON" && k !== "MCP")
    .map((k) => [`RUSTSALE_${k}_BIN`, localBin(k)]),
);
