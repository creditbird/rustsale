// RS #624: the wl-sync gate must fail when a generated module or its source disappears.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000); // only guards against a hang: every run compiles all sources
const REPO = resolve(import.meta.dir, "../..");
const RUL = "rul-core/daemon/daemon_desktop.rul";
const WL = "rul-core/daemon/wl/daemon_desktop.wl";
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rsale-624-"));
  cpSync(join(REPO, "rul-core"), join(dir, "rul-core"), {
    recursive: true,
    filter: (src) => !src.includes("node_modules"),
  });
  cpSync(join(REPO, "scripts/v4/check-wl-sync.ts"), join(dir, "scripts/v4/check-wl-sync.ts"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function gate(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(dir, "scripts/v4/check-wl-sync.ts"), ...args]);
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
const dropFirstLine = (file: string) => writeFileSync(file, readFileSync(file, "utf8").replace(/^.*\n/, ""));

test("passes on the committed tree", () => {
  expect(gate().code).toBe(0);
});

test("fails when a generated .rul is deleted, and --write restores it", () => {
  rmSync(join(dir, RUL));
  const r = gate();
  expect(r.code).toBe(1);
  expect(r.out).toContain(`file=${RUL}::missing`);
  expect(gate("--write").code).toBe(0);
  expect(readFileSync(join(dir, RUL), "utf8")).toBe(readFileSync(join(REPO, RUL), "utf8"));
});

test("fails when a .wl is deleted together with the header of its .rul", () => {
  rmSync(join(dir, WL));
  dropFirstLine(join(dir, RUL));
  const r = gate();
  expect(r.code).toBe(1);
  expect(r.out).toContain(`file=${WL}::listed source is missing`);
});

test("fails when a .wl with a .rul is not listed", () => {
  cpSync(join(dir, WL), join(dir, "rul-core/daemon/wl/daemon_new.wl"));
  cpSync(join(dir, RUL), join(dir, "rul-core/daemon/daemon_new.rul"));
  const r = gate();
  expect(r.code).toBe(1);
  expect(r.out).toContain("daemon_new.wl::generates a .rul but is not listed");
});
