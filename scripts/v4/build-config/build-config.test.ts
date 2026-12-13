// The four fixtures of plan section 3.1 (secret key, service_role JWT, valid anon key, missing in release) through the
// pure `plan()` and through the real CLI (a child `bun` process in a temp root), plus the R1 fail-closed behaviour.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plan, runMain } from "./build-config.ts";
import { ANON_JWT, FAKE_PUBLISHABLE, FAKE_SECRET, GOOD_URL, SERVICE_JWT, check } from "./support.ts";

const SCRIPT = join(import.meta.dir, "build-config.ts");
const URL_VAR = "VITE_SUPABASE_URL";
const KEY_VAR = "VITE_SUPABASE_ANON_KEY";

const errorsOf = (r: ReturnType<typeof plan>): string => (r.ok ? "" : r.errors.join("\n"));
const noValueIn = (text: string, label: string): void => {
  for (const v of [FAKE_SECRET, FAKE_PUBLISHABLE, ANON_JWT, SERVICE_JWT, ...SERVICE_JWT.split("."), GOOD_URL]) {
    if (v.length > 8) check(!text.includes(v), `${label}: no value in output`);
  }
};

describe("plan()", () => {
  test("a valid anon JWT and a publishable key are written (dev and release)", () => {
    for (const key of [ANON_JWT, FAKE_PUBLISHABLE]) {
      for (const release of [false, true]) {
        const r = plan({ env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: key }, dotenv: "", release });
        check(r.ok, "valid key accepted");
        if (r.ok) {
          check(r.module.includes(JSON.stringify({ url: GOOD_URL, anonKey: key })), "config embedded");
          expect(r.warnings).toEqual([]);
        }
      }
    }
  });

  test("an sb_secret_ key stops every build, with names only", () => {
    for (const release of [false, true]) {
      for (const dev of [undefined, "1"]) {
        const r = plan({
          env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: FAKE_SECRET, RUSTSALE_DEV_BUILD: dev },
          dotenv: "",
          release,
        });
        expect(r.ok).toBe(false);
        check(errorsOf(r).includes("not a public key"), "names the problem");
        noValueIn(errorsOf(r), "secret");
      }
    }
  });

  test("a service_role JWT stops every build, even with RUSTSALE_DEV_BUILD=1", () => {
    const r = plan({ env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: SERVICE_JWT, RUSTSALE_DEV_BUILD: "1" }, dotenv: "", release: true });
    expect(r.ok).toBe(false);
    noValueIn(errorsOf(r), "service_role");
  });

  test("a secret key in .env is caught the same way (quoted, exported, commented)", () => {
    const dotenv = `export ${KEY_VAR}="${FAKE_SECRET}" # new key\n${URL_VAR}=${GOOD_URL}\n`;
    expect(plan({ env: {}, dotenv, release: false }).ok).toBe(false);
  });

  test("missing settings: a release build stops, a dev build writes null", () => {
    const rel = plan({ env: {}, dotenv: "", release: true });
    expect(rel.ok).toBe(false);
    check(errorsOf(rel).includes("VITE_SUPABASE_URL is missing"), "names the URL");
    check(errorsOf(rel).includes("VITE_SUPABASE_ANON_KEY is missing"), "names the key");
    check(errorsOf(rel).includes("RUSTSALE_DEV_BUILD=1"), "tells how to opt out");
    const dev = plan({ env: {}, dotenv: "", release: false });
    check(dev.ok && dev.module.endsWith("| null = null;\n"), "dev build writes a null config");
  });

  test("RUSTSALE_DEV_BUILD=1 lets a release build without settings through, with a warning, and writes null", () => {
    const r = plan({ env: { RUSTSALE_DEV_BUILD: "1" }, dotenv: "", release: true });
    check(r.ok, "release passes on purpose");
    if (r.ok) {
      expect(r.warnings.length).toBe(1);
      check(r.module.endsWith("| null = null;\n"), "null config");
    }
  });

  test("a release build with a bad URL or an unreadable key stops; a dev build writes null", () => {
    expect(plan({ env: { [URL_VAR]: "http://p.supabase.co", [KEY_VAR]: ANON_JWT }, dotenv: "", release: true }).ok).toBe(false);
    expect(plan({ env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: "garbage" }, dotenv: "", release: true }).ok).toBe(false);
    const dev = plan({ env: { [URL_VAR]: "http://p.supabase.co", [KEY_VAR]: ANON_JWT }, dotenv: "", release: false });
    check(dev.ok && dev.module.endsWith("| null = null;\n"), "dev with bad URL writes null, not a half config");
  });

  test("a key without a usable URL is never embedded on its own", () => {
    const dev = plan({ env: { [KEY_VAR]: ANON_JWT }, dotenv: "", release: false });
    check(dev.ok && !dev.module.includes(ANON_JWT), "key alone is not written");
  });

  test("the environment wins over .env; .env fills the gaps", () => {
    const dotenv = `${URL_VAR}=https://file.supabase.co\n${KEY_VAR}=${FAKE_PUBLISHABLE}\n`;
    const r = plan({ env: { [URL_VAR]: GOOD_URL }, dotenv, release: true });
    check(r.ok && r.module.includes(JSON.stringify({ url: GOOD_URL, anonKey: FAKE_PUBLISHABLE })), "env URL + file key");
  });
});

describe("the CLI (child bun process, temp root)", () => {
  let root: string;
  let out: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bc-"));
    mkdirSync(join(root, "app", "stores"), { recursive: true });
    out = join(root, "app", "stores", "buildConfig.generated.ts");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (args: string[], env: Record<string, string>) => {
    const p = Bun.spawnSync(["bun", SCRIPT, "--root", root, ...args], {
      // a clean environment: nothing from the developer's shell leaks in
      env: { PATH: process.env["PATH"] ?? "", HOME: root, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: p.exitCode, text: `${p.stdout.toString()}\n${p.stderr.toString()}` };
  };

  test("valid anon key: exit 0 and the module exists", () => {
    const r = run(["--release"], { [URL_VAR]: GOOD_URL, [KEY_VAR]: ANON_JWT });
    expect(r.code).toBe(0);
    check(readFileSync(out, "utf8").includes(JSON.stringify({ url: GOOD_URL, anonKey: ANON_JWT })), "module has config");
    noValueIn(r.text, "valid run output");
  });

  test("sb_secret_ key: non-zero exit, no module, no value printed", () => {
    const r = run(["--release"], { [URL_VAR]: GOOD_URL, [KEY_VAR]: FAKE_SECRET });
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    noValueIn(r.text, "secret run output");
  });

  test("service_role JWT in a dev run: non-zero exit, no module", () => {
    const r = run([], { [URL_VAR]: GOOD_URL, [KEY_VAR]: SERVICE_JWT });
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    noValueIn(r.text, "service_role run output");
  });

  test("missing config in release: non-zero exit, no module; in dev: exit 0 with a null module", () => {
    expect(run(["--release"], {}).code).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(run([], {}).code).toBe(0);
    check(readFileSync(out, "utf8").endsWith("| null = null;\n"), "dev null module");
  });

  test("R1: a failed run deletes the stale module a valid run left behind", () => {
    expect(run(["--release"], { [URL_VAR]: GOOD_URL, [KEY_VAR]: ANON_JWT }).code).toBe(0);
    expect(existsSync(out)).toBe(true);
    const r = run(["--release"], { [URL_VAR]: GOOD_URL, [KEY_VAR]: FAKE_SECRET });
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    // and no temp file is left next to it
    const leftovers = Bun.spawnSync(["ls", join(root, "app", "stores")]).stdout.toString().trim();
    expect(leftovers).toBe("");
  });

  test("R1: a run that cannot write the module also leaves no stale module", () => {
    writeFileSync(out, "stale\n");
    // the output directory is a regular file, so mkdir/write fails
    const r = run(["--out", join(out, "nested", "x.ts")], { [URL_VAR]: GOOD_URL, [KEY_VAR]: ANON_JWT });
    expect(r.code).toBe(1);
    noValueIn(r.text, "write failure output");
  });

  test("R1: an exception in readDotenv or plan before writeModule still deletes the stale module", () => {
    writeFileSync(out, "// stale from earlier valid run\n");
    const errSpy: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => errSpy.push(args.map(String).join(" "));
    try {
      const code1 = runMain(["--release", "--root", root], {
        env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: FAKE_SECRET },
        readDotenv: () => {
          throw new Error(`boom ${FAKE_SECRET}`);
        },
      });
      expect(code1).toBe(1);
      expect(existsSync(out)).toBe(false);
      noValueIn(errSpy.join("\n"), "readDotenv throw output");

      writeFileSync(out, "// stale again\n");
      const code2 = runMain(["--release", "--root", root], {
        env: { [URL_VAR]: GOOD_URL, [KEY_VAR]: FAKE_SECRET },
        plan: () => {
          throw new Error(`boom ${ANON_JWT}`);
        },
      });
      expect(code2).toBe(1);
      expect(existsSync(out)).toBe(false);
      noValueIn(errSpy.join("\n"), "plan throw output");
    } finally {
      console.error = origErr;
    }
  });

  test(".env files are read (app/.env first, then root .env; native/.env is ignored); the process environment wins", () => {
    mkdirSync(join(root, "native"), { recursive: true });
    writeFileSync(join(root, "native", ".env"), `${URL_VAR}=https://native.supabase.co\n${KEY_VAR}=${ANON_JWT}\n`);
    expect(run(["--release"], {}).code).toBe(1);
    expect(existsSync(out)).toBe(false);

    writeFileSync(join(root, ".env"), `${URL_VAR}=https://root.supabase.co\n${KEY_VAR}="${FAKE_PUBLISHABLE}" # prod\n`);
    expect(run(["--release"], {}).code).toBe(0);
    check(readFileSync(out, "utf8").includes("https://root.supabase.co"), "root .env used");
    writeFileSync(join(root, "app", ".env"), `${URL_VAR}=https://app.supabase.co\n`);
    expect(run(["--release"], {}).code).toBe(0);
    check(readFileSync(out, "utf8").includes("https://app.supabase.co"), "app/.env wins over root .env");
    expect(run(["--release"], { [URL_VAR]: GOOD_URL }).code).toBe(0);
    check(readFileSync(out, "utf8").includes(GOOD_URL), "process env wins");
  });

  test("a secret key hidden in .env stops the build", () => {
    writeFileSync(join(root, ".env"), `${URL_VAR}=${GOOD_URL}\nexport ${KEY_VAR}='${FAKE_SECRET}' # rotated\n`);
    const r = run([], {});
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    noValueIn(r.text, ".env secret output");
  });

  test("RUSTSALE_DEV_BUILD=1: a release run without settings passes with a warning and a null module", () => {
    const r = run(["--release"], { RUSTSALE_DEV_BUILD: "1" });
    expect(r.code).toBe(0);
    check(r.text.includes("RUSTSALE_DEV_BUILD=1"), "warning printed");
    check(readFileSync(out, "utf8").endsWith("| null = null;\n"), "null module");
  });

  test("RUSTSALE_BUILD_PROFILE=release switches the profile like --release", () => {
    expect(run([], { RUSTSALE_BUILD_PROFILE: "release" }).code).toBe(1);
  });

  test("an unknown argument is a usage error (exit 2), not a silent pass", () => {
    expect(run(["--relase"], {}).code).toBe(2);
  });
});

describe("packaging/linux/common.sh parity", () => {
  const COMMON_SH = join(import.meta.dir, "..", "..", "..", "packaging", "linux", "common.sh");
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bc-sh-"));
    mkdirSync(join(root, "app"), { recursive: true });
    mkdirSync(join(root, "native"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const runSh = (snippet: string, env: Record<string, string> = {}) => {
    const p = Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `source "${COMMON_SH}"; REPO="${root}"; ${snippet}`], {
      env: { PATH: process.env["PATH"] ?? "", HOME: root, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  };

  test("supabase_value ignores native/.env, prefers app/.env over root .env, and strips quotes + inline comments", () => {
    writeFileSync(join(root, "native", ".env"), `${URL_VAR}=https://native.supabase.co\n${KEY_VAR}=${ANON_JWT}\n`);
    expect(runSh('supabase_value VITE_SUPABASE_URL').stdout).toBe("");

    writeFileSync(
      join(root, ".env"),
      `export ${URL_VAR}="https://root.supabase.co" # prod\r\n${KEY_VAR}='${FAKE_PUBLISHABLE}' # pub\r\n`,
    );
    expect(runSh('supabase_value VITE_SUPABASE_URL').stdout).toBe("https://root.supabase.co");
    expect(runSh('supabase_value VITE_SUPABASE_ANON_KEY').stdout).toBe(FAKE_PUBLISHABLE);

    writeFileSync(join(root, "app", ".env"), `${URL_VAR}=https://app.supabase.co # override\n`);
    expect(runSh('supabase_value VITE_SUPABASE_URL').stdout).toBe("https://app.supabase.co");
    expect(runSh('supabase_value VITE_SUPABASE_URL', { [URL_VAR]: GOOD_URL }).stdout).toBe(GOOD_URL);
  });

  test("export_supabase_env exports both VITE_SUPABASE_* and RUSTSALE_SUPABASE_* and scrubs stale values when empty", () => {
    writeFileSync(join(root, ".env"), `${URL_VAR}=${GOOD_URL}\n${KEY_VAR}=${ANON_JWT}\n`);
    const r1 = runSh('export_supabase_env; printf "%s|%s|%s|%s" "$VITE_SUPABASE_URL" "$VITE_SUPABASE_ANON_KEY" "$RUSTSALE_SUPABASE_URL" "$RUSTSALE_SUPABASE_ANON_KEY"');
    expect(r1.code).toBe(0);
    expect(r1.stdout).toBe(`${GOOD_URL}|${ANON_JWT}|${GOOD_URL}|${ANON_JWT}`);

    rmSync(join(root, ".env"));
    const r2 = runSh(
      'export_supabase_env; printf "%s|%s" "${RUSTSALE_SUPABASE_URL:-unset}" "${RUSTSALE_SUPABASE_ANON_KEY:-unset}"',
      { RUSTSALE_SUPABASE_URL: "https://stale.supabase.co", RUSTSALE_SUPABASE_ANON_KEY: FAKE_SECRET },
    );
    expect(r2.code).toBe(0);
    expect(r2.stdout).toBe("unset|unset");
  });

  test("assert_supabase_baked passes only when both URL and anon key exist in the target binary, without printing values", () => {
    const bin = join(root, "rustsale-engine");
    writeFileSync(bin, Buffer.from(`\x7fELF\0${GOOD_URL}\0${ANON_JWT}\0`));
    const ok = runSh(`assert_supabase_baked "${bin}"`, { [URL_VAR]: GOOD_URL, [KEY_VAR]: ANON_JWT });
    expect(ok.code).toBe(0);
    noValueIn(ok.stdout + ok.stderr, "assert_supabase_baked ok");

    writeFileSync(bin, Buffer.from(`\x7fELF\0${GOOD_URL}\0`));
    const fail = runSh(`assert_supabase_baked "${bin}"`, { [URL_VAR]: GOOD_URL, [KEY_VAR]: ANON_JWT });
    expect(fail.code).not.toBe(0);
    check(fail.stderr.includes("VITE_SUPABASE_ANON_KEY"), "names missing var");
    noValueIn(fail.stdout + fail.stderr, "assert_supabase_baked fail");
  });
});
