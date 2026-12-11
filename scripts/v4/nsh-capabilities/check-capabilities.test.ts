import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, covers, usages, type Usage } from "./check-capabilities.ts";

const REAL_APP = join(import.meta.dir, "..", "..", "..", "app");

describe("app/nsh.json grants (Ishar B1)", () => {
  test("the real manifest grants every API the real app uses, and nothing wider", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const problems = check(manifest, usages(REAL_APP));
    expect(problems.map((p) => `${p.where}: ${p.rule}`)).toEqual([]);
  });

  test("the real app uses the APIs the review named (so the check above is not vacuous)", () => {
    const needs = new Set(usages(REAL_APP).map((u) => u.need));
    for (const need of ["clipboard", "notifications", "application", "network", "fs", "process"]) {
      expect(needs.has(need)).toBe(true);
    }
  });

  test("dropping any one grant of the real manifest makes the check fail", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    for (const key of ["network", "clipboard", "notifications", "application", "fs", "process"]) {
      const copy = structuredClone(manifest);
      delete copy.capabilities[key];
      expect(check(copy, used).length).toBeGreaterThan(0);
    }
    const noHost = structuredClone(manifest);
    noHost.capabilities.network.http = noHost.capabilities.network.http.filter((r: { host: string }) => r.host !== "img.vietqr.io");
    expect(check(noHost, used).some((p) => p.rule.includes("img.vietqr.io"))).toBe(true);
    const noOpen = structuredClone(manifest);
    noOpen.capabilities.process.execute = noOpen.capabilities.process.execute.filter((e: string) => e !== "explorer.exe");
    expect(check(noOpen, used).some((p) => p.rule.includes("explorer.exe"))).toBe(true);
  });

  test("the worker the app spawns is found in app/worker and must be in process.execute", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    const worker = used.filter((x) => x.need === "process" && x.program === "rustsale-rul-worker");
    expect(worker.length).toBeGreaterThan(0);
    expect(worker.every((x) => x.file.startsWith("worker/"))).toBe(true);
    expect(manifest.capabilities.process.execute).toContain("rustsale-rul-worker");
    const noWorker = structuredClone(manifest);
    noWorker.capabilities.process.execute = noWorker.capabilities.process.execute.filter((e: string) => e !== "rustsale-rul-worker");
    const problems = check(noWorker, used);
    expect(problems.some((p) => p.rule.includes("rustsale-rul-worker") && p.where.startsWith("worker/"))).toBe(true);
  });
});

describe("check()", () => {
  const u = (need: string, extra: Partial<Usage> = {}): Usage => ({ need, file: "a.ts", line: 1, ...extra });
  const net = (rules: unknown[]) => ({ http: rules });
  const https = (host: string) => ({ host, schemes: ["https"], methods: ["GET"] });

  test("a use without its grant is reported with file:line", () => {
    const p = check({ capabilities: { notifications: true } }, [u("clipboard", { file: "s.tsx", line: 615 })]);
    expect(p.map((x) => x.where)).toContain("s.tsx:615");
  });

  test("a grant that no code uses is reported", () => {
    expect(check({ capabilities: { clipboard: true, application: true } }, [u("clipboard")]).map((x) => x.rule)).toEqual([
      "grants `application`, which no code uses",
    ]);
  });

  test("`network.hosts`, `*` and a rule without https-only are refused", () => {
    const used = [u("network"), u("network", { host: "a.example.org" })];
    expect(check({ capabilities: { network: { hosts: ["a.example.org"] } } }, used, []).some((x) => x.rule.includes("any scheme"))).toBe(true);
    expect(check({ capabilities: { network: net([{ host: "*", schemes: ["https"] }]) } }, used, []).some((x) => x.rule.includes("host `*`"))).toBe(true);
    expect(check({ capabilities: { network: net([{ host: "a.example.org" }]) } }, used, []).some((x) => x.rule.includes("schemes"))).toBe(true);
  });

  test("a granted host that no code reaches is refused; remote image hosts count as reached", () => {
    const manifest = {
      capabilities: {
        network: net([https("a.example.org"), https("unused.example.org"), https("*.cdn.example.org")]),
      },
    };
    const used = [u("network"), u("network", { host: "a.example.org" })];
    expect(check(manifest, used, ["*.cdn.example.org"]).map((x) => x.rule)).toEqual([
      "`network.http` grants unused.example.org, which no code reaches (grants must stay narrow)",
    ]);
    // a remote image host that the manifest forgot
    expect(check({ capabilities: { network: net([https("a.example.org")]) } }, used, ["*.cdn.example.org"]).map((x) => x.rule)).toEqual([
      "remote image host *.cdn.example.org is not in `network.http`",
    ]);
  });

  test("a worker spawned through a command default is a program like any other", () => {
    const used = [u("process", { file: "worker/pool.ts", line: 139, program: "rustsale-rul-worker" })];
    const caps = (execute: string[]) => ({ process: { execute } });
    expect(check({ capabilities: caps([]) }, used).map((x) => x.where)).toEqual(["worker/pool.ts:139"]);
    expect(check({ capabilities: caps(["rustsale-rul-worker"]) }, used)).toEqual([]);
    expect(check({ capabilities: caps(["rustsale-rul-worker", "other"]) }, used).map((x) => x.rule)).toEqual([
      "`process.execute` lists other, which no code runs",
    ]);
  });

  test("a program the code runs must be listed in process.execute, and each entry must be run", () => {
    const used = [u("process"), u("fs"), u("process", { program: "xdg-open" })];
    const caps = (execute: string[]) => ({ fs: { read: ["/x"] }, process: { execute } });
    expect(check({ capabilities: caps(["xdg-open"]) }, used)).toEqual([]);
    expect(check({ capabilities: caps([]) }, used).some((x) => x.rule.includes("xdg-open"))).toBe(true);
    expect(check({ capabilities: caps(["xdg-open", "open"]) }, used).some((x) => x.rule.includes("lists open"))).toBe(true);
  });

  test("a manifest without `capabilities` is reported (NSH would allow everything)", () => {
    expect(check({}, [])).toHaveLength(1);
  });

  test("covers(): `*.x` is a subdomain, not x itself", () => {
    expect(covers("*.supabase.co", "abc.supabase.co")).toBe(true);
    expect(covers("*.supabase.co", "supabase.co")).toBe(false);
    expect(covers("graph.facebook.com", "GRAPH.facebook.com")).toBe(true);
    expect(covers("graph.facebook.com", "evil.com")).toBe(false);
  });
});

describe("usages()", () => {
  let app: string;
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "caps-"));
    mkdirSync(join(app, "stores"), { recursive: true });
    mkdirSync(join(app, "shots"), { recursive: true });
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(app, name), text);

  test("finds a call, a host literal and a program; ignores comments, tests, placeholders and shots", () => {
    put("stores/a.ts", [
      'import { Clipboard } from "nsh";',
      "// Clipboard.readText() in a comment is not a use",
      'await Clipboard.writeText("x");',
      'const r = await fetch("https://api.example.org/v1");',
      'const p = { program: "xdg-open" };',
      'const placeholder = "https://example.com/san-pham";',
    ].join("\n"));
    put("stores/w.ts", [
      'import process from "process";',
      'const a = process.spawn("tool-a", [], { lines: true });',
      'const b = await process.run("tool-b", ["x"]);',
      'const c = { command: opts.command ?? "tool-c" };',
      '// process.spawn("tool-in-comment") is not a use',
    ].join("\n"));
    put("stores/a.test.ts", 'await Notifications.show({}); fetch("https://tests.example.net/");');
    put("shots/s.ts", "Application.quit();");
    const found = usages(app).map((x) => `${x.need}:${x.file}:${x.line}:${x.host ?? x.program ?? ""}`);
    expect(found.sort()).toEqual(
      [
        "clipboard:stores/a.ts:3:",
        "network:stores/a.ts:4:",
        "network:stores/a.ts:4:api.example.org",
        "process:stores/a.ts:5:xdg-open",
        "process:stores/w.ts:1:",
        "process:stores/w.ts:2:tool-a",
        "process:stores/w.ts:3:tool-b",
        "process:stores/w.ts:4:tool-c",
      ].sort(),
    );
  });
});
