import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED_FS_READ, ALLOWED_OPEN_URL_SCHEMES, ALLOWED_PROCESS_ENV, ALLOWED_FS_WRITE, ENGINE_ONLY_HOSTS, LOOPBACK_TG_STREAM_HOST, LOOPBACK_TG_STREAM_METHODS, LOOPBACK_TG_STREAM_PATH_PREFIXES, check, covers, fsForbiddenAccessProblems, hostStartProblems, usages, type Usage } from "./check-capabilities.ts";

const REAL_APP = join(import.meta.dir, "..", "..", "..", "app");

describe("app/nsh.json grants (Ishar B1)", () => {
  test("the real manifest grants every API the real app uses, and nothing wider", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const problems = check(manifest, usages(REAL_APP));
    expect(problems.map((p) => `${p.where}: ${p.rule}`)).toEqual([]);
  });

  test("the real app uses the APIs the review named (so the check above is not vacuous; `network` now comes from remote `<Image src={...}>`, not from `fetch`)", () => {
    const needs = new Set(usages(REAL_APP).map((u) => u.need));
    for (const need of ["clipboard", "notifications", "audio", "application", "openUrl", "webview", "fs", "process"]) {
      expect(needs.has(need)).toBe(true);
    }
  });

  test("dropping any one grant of the real manifest makes the check fail", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    for (const key of ["network", "clipboard", "notifications", "audio", "application", "openUrl", "webview", "fs", "process"]) {
      const copy = structuredClone(manifest);
      delete copy.capabilities[key];
      expect(check(copy, used).length).toBeGreaterThan(0);
    }
    const noHost = structuredClone(manifest);
    noHost.capabilities.network.http = noHost.capabilities.network.http.filter((r: { host: string }) => r.host !== "*.zdn.vn");
    expect(check(noHost, used).some((p) => p.rule.includes("*.zdn.vn"))).toBe(true);
    const noOpen = structuredClone(manifest);
    noOpen.capabilities.process.execute = noOpen.capabilities.process.execute.filter((e: string) => e !== "explorer.exe");
    expect(check(noOpen, used).some((p) => p.rule.includes("explorer.exe"))).toBe(true);
  });

  test("RS #742: app/nsh.json no longer grants /opt/rsale/rsale-rul-worker (in-process nsh-rul replaces child spawn)", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    const worker = used.filter((x) => x.need === "process" && x.program === "/opt/rsale/rsale-rul-worker");
    expect(worker).toEqual([]);
    expect(manifest.capabilities.process.execute).not.toContain("/opt/rsale/rsale-rul-worker");
    const withLegacyWorker = structuredClone(manifest);
    withLegacyWorker.capabilities.process.execute.push("/opt/rsale/rsale-rul-worker");
    const problems = check(withLegacyWorker, used);
    expect(problems.some((p) => p.rule.includes("/opt/rsale/rsale-rul-worker") && p.rule.includes("no code runs"))).toBe(true);
  });

  test("RS #743: app/nsh.json no longer grants /opt/rsale/rsale-media-worker or /opt/rsale/rsale-util-worker (in-process nsh-rul replaces child spawn)", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    for (const legacyBin of ["/opt/rsale/rsale-media-worker", "/opt/rsale/rsale-util-worker"]) {
      const found = used.filter((x) => x.need === "process" && x.program === legacyBin);
      expect(found).toEqual([]);
      expect(manifest.capabilities.process.execute).not.toContain(legacyBin);
      const withLegacy = structuredClone(manifest);
      withLegacy.capabilities.process.execute.push(legacyBin);
      const problems = check(withLegacy, used);
      expect(problems.some((p) => p.rule.includes(legacyBin) && p.rule.includes("no code runs"))).toBe(true);
    }
  });

  test("RS #744: app/nsh.json process.execute is locked to exactly 5 entries and forbids all 7 removed binaries", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    const removedBins = [
      "/opt/rsale/rsale-wa-worker",
      "/opt/rsale/rsale-zalo-worker",
      "/opt/rsale/rsale-tg-worker",
      "/opt/rsale/rsale-email-worker",
      "/opt/rsale/rsale-fb-poller",
      "/opt/rsale/rsale-campaign-scheduler",
      "/opt/rsale/rsale-license-worker",
    ];
    expect(manifest.capabilities.process.execute).toEqual([
      "xdg-open",
      "open",
      "explorer.exe",
      "/opt/rsale/rsale-daemon",
      "/opt/rsale/rsale-scraper-worker",
    ]);
    for (const legacyBin of removedBins) {
      const found = used.filter((x) => x.need === "process" && x.program === legacyBin);
      expect(found).toEqual([]);
      expect(manifest.capabilities.process.execute).not.toContain(legacyBin);
      const withLegacy = structuredClone(manifest);
      withLegacy.capabilities.process.execute.push(legacyBin);
      const problems = check(withLegacy, used);
      expect(problems.some((p) => p.rule.includes(legacyBin) && p.rule.includes("no code runs"))).toBe(true);
    }
  });

  test("RS #744: capabilities.openUrl is locked to https/http schemes and rejects widening or unused grant", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const used = usages(REAL_APP);
    expect(ALLOWED_OPEN_URL_SCHEMES).toEqual(["https", "http"]);
    expect(manifest.capabilities.openUrl).toEqual({ schemes: ["https", "http"] });
    expect(used.some((x) => x.need === "openUrl" && x.file === "sidecars/rulTransport.ts")).toBe(true);

    const asTrue = structuredClone(manifest);
    asTrue.capabilities.openUrl = true;
    expect(check(asTrue, used).some((p) => p.rule.includes("`openUrl` must be"))).toBe(true);

    for (const badScheme of ["mailto", "tel", "file", "javascript", "*"]) {
      const widened = structuredClone(manifest);
      widened.capabilities.openUrl = { schemes: ["https", badScheme] };
      expect(
        check(widened, used).some((p) => p.rule.includes("`openUrl.schemes`") && p.rule.includes(badScheme)),
      ).toBe(true);
    }

    const emptySchemes = structuredClone(manifest);
    emptySchemes.capabilities.openUrl = { schemes: [] };
    expect(check(emptySchemes, used).some((p) => p.rule.includes("`openUrl.schemes` must be"))).toBe(true);

    const extraKey = structuredClone(manifest);
    extraKey.capabilities.openUrl = { schemes: ["https"], hosts: ["*"] };
    expect(check(extraKey, used).some((p) => p.rule.includes("`openUrl.hosts` is forbidden"))).toBe(true);

    const withoutOpenUrlUse = used.filter((u) => u.need !== "openUrl");
    expect(
      check(manifest, withoutOpenUrlUse).some((p) => p.rule.includes("grants `openUrl`, which no code uses")),
    ).toBe(true);
  });
});

/**
 * #238 (Alice N1): six ways a later edit could widen a grant while every other check still passes. Each case starts
 * from the real manifest (green: no problem), makes one edit (red: the problem it must name), and the real app's
 * uses stay the same, so only the new rule can catch it.
 */
describe("a widened grant is refused (#238 N1)", () => {
  const real = () => JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
  const used = usages(REAL_APP);
  const problemsOf = (manifest: unknown) => check(manifest as Parameters<typeof check>[0], used).map((p) => `${p.where}: ${p.rule}`);
  type Rule = { host: string; schemes?: string[]; methods?: string[]; pathPrefixes?: string[]; paths?: string[]; pathPrefix?: string };
  const http = (m: ReturnType<typeof real>): Rule[] => m.capabilities.network.http;
  const ruleOf = (m: ReturnType<typeof real>, host: string): Rule => {
    const found = http(m).find((r) => r.host === host);
    if (found === undefined) throw new Error(`no rule for ${host}`);
    return found;
  };

  test("the unchanged manifest is green, so each red below comes from its own edit", () => {
    expect(problemsOf(real())).toEqual([]);
    expect(ALLOWED_FS_READ).toEqual(["${dataDir}/attachment-spool", "${dataDir}/exports", "${dataDir}/import-spool", "${dataDir}/open-cache", "${dataDir}/users", "${dataDir}/attachments-spool", "${dataDir}/email-html-spool", "${dataDir}/qr-spool", "${dataDir}/thumbs"]);
    expect(ALLOWED_FS_WRITE).toEqual(["${dataDir}/attachment-spool", "${dataDir}/exports", "${dataDir}/import-spool", "${dataDir}/open-cache", "${dataDir}/users"]);
  });

  test("(a1) pps.whatsapp.net widened to *.whatsapp.com and legacy img.vietqr.io rejected as unused", () => {
    const m = real();
    ruleOf(m, "pps.whatsapp.net").host = "*.whatsapp.com";
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("*.whatsapp.com") && x.includes("wildcard wider"))).toBe(true);

    const withVietQr = real();
    http(withVietQr).push({ host: "img.vietqr.io", schemes: ["https"], methods: ["GET"] });
    expect(problemsOf(withVietQr).some((x) => x.includes("img.vietqr.io") && x.includes("no code reaches"))).toBe(true);
  });

  test("(a2) *.zdn.vn widened to *.vn", () => {
    const m = real();
    ruleOf(m, "*.zdn.vn").host = "*.vn";
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("*.vn") && x.includes("wildcard wider"))).toBe(true);
  });

  test("(a3) every known image host is green, and no engine-only or removed payment host is granted (#230, #232, #738)", () => {
    const m = real();
    const hosts = http(m).map((r) => r.host);
    for (const host of ["*.zdn.vn", "*.zadn.vn", "*.dlfl.vn", "*.mdchat.me", "*.fbcdn.net", "*.fbsbx.com", "pps.whatsapp.net"]) expect(hosts).toContain(host);
    expect(hosts).not.toContain("img.vietqr.io");
    for (const host of ENGINE_ONLY_HOSTS) expect(hosts).not.toContain(host);
    expect(problemsOf(m)).toEqual([]);
  });

  test("(a4) a grant for the license server, Meta Graph or GeoNames comes back as a regression", () => {
    for (const host of ENGINE_ONLY_HOSTS) {
      const m = real();
      http(m).push({ host, schemes: ["https"], methods: ["GET"] });
      expect(problemsOf(m).some((x) => x.includes(host) && x.includes("only the rsale-engine sidecar"))).toBe(true);
    }
  });

  test("(a5) the app code has no fetch( call: the engine does every request (Q3 of net1-move-to-engine)", () => {
    const files = new Set(usages(REAL_APP).filter((x) => x.need === "network" && x.host === undefined).map((x) => x.file));
    const calls: string[] = [];
    for (const file of files) {
      readFileSync(join(REAL_APP, file), "utf8").split("\n").forEach((text, i) => {
        if (/(^|[^.\w])fetch\s*\(|\bnew\s+WebSocket\b/u.test(text)) calls.push(`${file}:${i + 1}`);
      });
    }
    expect(calls).toEqual([]);
  });

  test("(b1) pps.whatsapp.net without its GET-only limit", () => {
    const m = real();
    delete ruleOf(m, "pps.whatsapp.net").methods;
    expect(problemsOf(m).some((x) => x.includes("pps.whatsapp.net") && x.includes('methods: ["GET"]'))).toBe(true);
  });

  test("(b2) a method list that adds POST is refused too", () => {
    const m = real();
    ruleOf(m, "*.zdn.vn").methods = ["GET", "POST"];
    expect(problemsOf(m).some((x) => x.includes("*.zdn.vn") && x.includes('methods: ["GET"]'))).toBe(true);
  });

  test("RS #553: narrow loopback HTTP 127.0.0.1 rule is green iff GET/HEAD and pathPrefixes=['/tg-stream/'], every widening is red", () => {
    const ok = real();
    const loop = ruleOf(ok, LOOPBACK_TG_STREAM_HOST);
    expect(loop).toEqual({
      host: "127.0.0.1",
      schemes: ["http"],
      methods: [...LOOPBACK_TG_STREAM_METHODS],
      pathPrefixes: [...LOOPBACK_TG_STREAM_PATH_PREFIXES],
    });
    expect(problemsOf(ok)).toEqual([]);

    // 1. Adding POST or PUT to 127.0.0.1 is refused
    for (const badMethods of [["GET", "POST"], ["GET", "HEAD", "PUT"], ["POST"], []]) {
      const m = real();
      ruleOf(m, "127.0.0.1").methods = badMethods;
      expect(problemsOf(m).some((x) => x.includes("127.0.0.1") && x.includes('["GET", "HEAD"]'))).toBe(true);
    }

    // 2. Removing pathPrefixes or widening to / or /v1/rpc or smuggling via paths/pathPrefix is refused
    const noPrefix = real();
    delete ruleOf(noPrefix, "127.0.0.1").pathPrefixes;
    expect(problemsOf(noPrefix).some((x) => x.includes("127.0.0.1") && x.includes('pathPrefixes: ["/tg-stream/"]'))).toBe(true);

    for (const badPrefixes of [["/"], ["/v1/rpc"], ["/tg-stream/", "/v1/rpc"], ["/tg-stream"]]) {
      const m = real();
      ruleOf(m, "127.0.0.1").pathPrefixes = badPrefixes;
      expect(problemsOf(m).some((x) => x.includes("127.0.0.1") && x.includes('pathPrefixes: ["/tg-stream/"]'))).toBe(true);
    }

    const withPaths = real();
    ruleOf(withPaths, "127.0.0.1").paths = ["/v1/rpc"];
    expect(problemsOf(withPaths).some((x) => x.includes("127.0.0.1") && x.includes('pathPrefixes: ["/tg-stream/"]'))).toBe(true);

    const withAltPrefix = real();
    ruleOf(withAltPrefix, "127.0.0.1").pathPrefix = "/v1/rpc";
    expect(problemsOf(withAltPrefix).some((x) => x.includes("127.0.0.1") && x.includes('pathPrefixes: ["/tg-stream/"]'))).toBe(true);

    // 3. HTTP scheme on ANY other host (even localhost, 127.0.0.2, or a CDN host) is strictly refused
    for (const otherHost of ["localhost", "127.0.0.2", "evil.example.com"]) {
      const m = real();
      http(m).push({ host: otherHost, schemes: ["http"], methods: ["GET", "HEAD"], pathPrefixes: ["/tg-stream/"] });
      expect(problemsOf(m).some((x) => x.includes(otherHost) && x.includes('schemes: ["https"]'))).toBe(true);
    }

    // 4. Widening 127.0.0.1 schemes to ["http", "https"] is refused
    const bothSchemes = real();
    ruleOf(bothSchemes, "127.0.0.1").schemes = ["http", "https"];
    expect(problemsOf(bothSchemes).some((x) => x.includes("127.0.0.1") && x.includes('schemes: ["http"]'))).toBe(true);

    // 5. Dropping 127.0.0.1 from nsh.json while app uses telegram.streamMedia fails check
    const dropped = real();
    dropped.capabilities.network.http = http(dropped).filter((r) => r.host !== "127.0.0.1");
    expect(problemsOf(dropped).some((x) => x.includes("127.0.0.1"))).toBe(true);
  });

  test("(c1) fs.write widened to the home directory", () => {
    const m = real();
    m.capabilities.fs.write = ["${homeDir}"];
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("`fs.write` grants ${homeDir}") && x.includes("outside the folders"))).toBe(true);
  });

  test("(c2) fs.read gains the home directory", () => {
    const m = real();
    m.capabilities.fs.read.push("${homeDir}");
    expect(problemsOf(m).some((x) => x.includes("`fs.read` grants ${homeDir}"))).toBe(true);
  });

  test("(c3) fs.write gains the QR spool, which the app only reads", () => {
    const m = real();
    m.capabilities.fs.write.push("${dataDir}/qr-spool");  // the engine writes the QR PNG; the app only reads it
    expect(problemsOf(m).some((x) => x.includes("`fs.write` grants ${dataDir}/qr-spool"))).toBe(true);
  });

  test("(c3x) fs.write gains the stored-media spool attachments-spool (plural), which the app only reads", () => {
    const m = real();
    m.capabilities.fs.write.push("${dataDir}/attachments-spool");
    expect(problemsOf(m).some((x) => x.includes("`fs.write` grants ${dataDir}/attachments-spool"))).toBe(true);
  });

  test("(c3e) RS #580: email-html-spool is read-only and webview is strictly locked to hosts: [] with no input/media/runtimeOrigin", () => {
    const ok = real();
    expect(ok.capabilities.fs.read).toContain("${dataDir}/email-html-spool");
    expect(ok.capabilities.fs.write).not.toContain("${dataDir}/email-html-spool");
    expect(ok.capabilities.webview).toEqual({ hosts: [] });
    expect(problemsOf(ok)).toEqual([]);

    const w = real();
    w.capabilities.fs.write.push("${dataDir}/email-html-spool");
    expect(problemsOf(w).some((x) => x.includes("`fs.write` grants ${dataDir}/email-html-spool"))).toBe(true);

    const sub = real();
    sub.capabilities.fs.read.push("${dataDir}/email-html-spool/sub");
    expect(problemsOf(sub).some((x) => x.includes("`fs.read` grants ${dataDir}/email-html-spool/sub"))).toBe(true);

    const wvTrue = real();
    wvTrue.capabilities.webview = true;
    expect(problemsOf(wvTrue).some((x) => x.includes("`webview` must be"))).toBe(true);

    const wvHosts = real();
    wvHosts.capabilities.webview = { hosts: ["example.com"] };
    expect(problemsOf(wvHosts).some((x) => x.includes("`webview.hosts` must be `[]`"))).toBe(true);

    const wvWild = real();
    wvWild.capabilities.webview = { hosts: ["*"] };
    expect(problemsOf(wvWild).some((x) => x.includes("`webview.hosts` must be `[]`"))).toBe(true);

    for (const [k, v] of [
      ["input", true],
      ["media", ["microphone"]],
      ["runtimeOrigin", true],
    ] as const) {
      const m = real();
      m.capabilities.webview = { hosts: [], [k]: v };
      expect(problemsOf(m).some((x) => x.includes(`\`webview.${k}\` is forbidden`))).toBe(true);
    }
  });

  test("(c3t) RS #454: thumbs is read-only; a write grant on it, a sub folder or a sibling name is a widening", () => {
    const ok = real();
    expect(ok.capabilities.fs.read).toContain("${dataDir}/thumbs");
    expect(ok.capabilities.fs.write).not.toContain("${dataDir}/thumbs");
    const w = real();
    w.capabilities.fs.write.push("${dataDir}/thumbs");
    expect(problemsOf(w).some((x) => x.includes("`fs.write` grants ${dataDir}/thumbs"))).toBe(true);
    const sub = real();
    sub.capabilities.fs.read.push("${dataDir}/thumbs/x");
    expect(problemsOf(sub).some((x) => x.includes("`fs.read` grants ${dataDir}/thumbs/x"))).toBe(true);
    const sibling = real();
    sibling.capabilities.fs.read.push("${dataDir}/thumbs-2");
    expect(problemsOf(sibling).some((x) => x.includes("`fs.read` grants ${dataDir}/thumbs-2"))).toBe(true);
  });

  test("(c3a) attachment-spool is read+write, attachments-spool and qr-spool are read-only, all exactly (#184)", () => {
    const ok = real();
    expect(ok.capabilities.fs.write).toContain("${dataDir}/attachment-spool");
    expect(ok.capabilities.fs.read).toContain("${dataDir}/attachment-spool");
    expect(ok.capabilities.fs.read).toContain("${dataDir}/attachments-spool");
    expect(ok.capabilities.fs.write).not.toContain("${dataDir}/attachments-spool");
    expect(ok.capabilities.fs.read).toContain("${dataDir}/qr-spool");
    expect(problemsOf(ok)).toEqual([]);
    const m = real();
    m.capabilities.fs.write.push("${dataDir}/attachment-spool/incoming");  // a sub folder is not on the fixed list either
    m.capabilities.fs.read.push("${dataDir}/qr-spool-2");
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("`fs.write` grants ${dataDir}/attachment-spool/incoming"))).toBe(true);
    expect(problems.some((x) => x.includes("`fs.read` grants ${dataDir}/qr-spool-2"))).toBe(true);
  });

  test("(c3c) open-cache is read+write (#438), stays on the allow-list, and a sibling or sub folder is red", () => {
    const ok = real();
    expect(ok.capabilities.fs.write).toContain("${dataDir}/open-cache");
    expect(ok.capabilities.fs.read).toContain("${dataDir}/open-cache");
    // attachments-spool and qr-spool stay read-only next to it.
    expect(ok.capabilities.fs.write).not.toContain("${dataDir}/attachments-spool");
    expect(ok.capabilities.fs.write).not.toContain("${dataDir}/qr-spool");
    expect(problemsOf(ok)).toEqual([]);
    const m = real();
    m.capabilities.fs.write.push("${dataDir}/open-cache/42");
    m.capabilities.fs.read.push("${dataDir}/open-cache-2");
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("`fs.write` grants ${dataDir}/open-cache/42"))).toBe(true);
    expect(problems.some((x) => x.includes("`fs.read` grants ${dataDir}/open-cache-2"))).toBe(true);
  });

  test("(c3b) fs.write gains the import spool: green (it is on the allow-list), and a sibling folder is red", () => {
    const ok = real();
    expect(ok.capabilities.fs.write).toContain("${dataDir}/import-spool");
    expect(problemsOf(ok)).toEqual([]);
    const m = real();
    m.capabilities.fs.write.push("${dataDir}/import-spool-2");
    m.capabilities.fs.read.push("/tmp");
    const problems = problemsOf(m);
    expect(problems.some((x) => x.includes("`fs.write` grants ${dataDir}/import-spool-2"))).toBe(true);
    expect(problems.some((x) => x.includes("`fs.read` grants /tmp"))).toBe(true);
  });

  test("(c4) a fixed per-OS data path is red again (#235: the root is ${dataDir}, not a path that XDG_DATA_HOME can move)", () => {
    const m = real();
    m.capabilities.fs.read.push("${homeDir}/.local/share/rsale/exports");
    expect(problemsOf(m).some((x) => x.includes("`fs.read` grants ${homeDir}/.local/share/rsale/exports"))).toBe(true);
  });

  test("the whole data folder (it holds the database), secrets, and a bare `fs: true` are refused as well", () => {
    const dataFolder = real();
    dataFolder.capabilities.fs.read.push("${dataDir}");
    expect(problemsOf(dataFolder).some((x) => x.includes("`fs.read` grants ${dataDir},"))).toBe(true);
    const secretsRead = real();
    secretsRead.capabilities.fs.read.push("${dataDir}/secrets");
    expect(problemsOf(secretsRead).some((x) => x.includes("`fs.read` grants ${dataDir}/secrets"))).toBe(true);
    const secretsWrite = real();
    secretsWrite.capabilities.fs.write.push("${dataDir}/secrets");
    expect(problemsOf(secretsWrite).some((x) => x.includes("`fs.write` grants ${dataDir}/secrets"))).toBe(true);
    const usersSub = real();
    usersSub.capabilities.fs.write.push("${dataDir}/users/other");
    expect(problemsOf(usersSub).some((x) => x.includes("`fs.write` grants ${dataDir}/users/other"))).toBe(true);
    const everything = real();
    everything.capabilities.fs = true;
    expect(problemsOf(everything).some((x) => x.includes("not grant the whole file system"))).toBe(true);
    const extra = real();
    extra.capabilities.fs.delete = ["${homeDir}"];
    expect(problemsOf(extra).some((x) => x.includes("`fs.delete`"))).toBe(true);
  });

  test("RS #740: app/nsh.json omits hardcoded Linux dataDir and grants ${dataDir}/users without root ${dataDir} or secrets", () => {
    const m = real();
    expect(m.dataDir).toBeUndefined();
    expect(m.capabilities.fs.read).toContain("${dataDir}/users");
    expect(m.capabilities.fs.write).toContain("${dataDir}/users");
    expect(m.capabilities.fs.read).not.toContain("${dataDir}");
    expect(m.capabilities.fs.write).not.toContain("${dataDir}");
    expect(m.capabilities.fs.read).not.toContain("${dataDir}/secrets");
    expect(m.capabilities.fs.write).not.toContain("${dataDir}/secrets");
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

  test("RS #454 T5: `Sound.load` needs `audio`; a manifest without it is refused, and `audio` with no `Sound`/`AudioPlayer` use is reported", () => {
    expect(check({ capabilities: { notifications: true } }, [u("audio", { file: "n.ts", line: 9 })]).map((x) => x.where)).toContain("n.ts:9");
    expect(check({ capabilities: { notifications: true, audio: true } }, [u("notifications"), u("audio")])).toEqual([]);
    expect(check({ capabilities: { notifications: true, audio: true } }, [u("notifications")]).map((x) => x.rule)).toEqual([
      "grants `audio`, which no code uses",
    ]);
  });

  test("RS #454 T5: the real app's `Sound.` call is found as an `audio` use", () => {
    expect(usages(REAL_APP).some((x) => x.need === "audio" && x.file === "stores/notificationSound.ts")).toBe(true);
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

  test("the worker the app starts is a program like any other, named by its absolute path", () => {
    const used = [u("process", { file: "worker/locate.ts", line: 17, program: "/opt/rsale/rsale-rul-worker" })];
    const caps = (execute: string[]) => ({ process: { execute } });
    expect(check({ capabilities: caps([]) }, used).map((x) => x.where)).toEqual(["worker/locate.ts:17"]);
    expect(check({ capabilities: caps(["/opt/rsale/rsale-rul-worker"]) }, used)).toEqual([]);
    expect(check({ capabilities: caps(["/opt/rsale/rsale-rul-worker", "other"]) }, used).map((x) => x.rule)).toEqual([
      "`process.execute` lists other, which no code runs",
    ]);
  });

  test("a worker named without a path resolves through PATH and is refused (#241)", () => {
    const bare = [u("process", { file: "worker/locate.ts", line: 17, program: "rsale-rul-worker" })];
    const problems = check({ capabilities: { process: { execute: ["rsale-rul-worker"] } } }, bare);
    expect(problems.map((x) => x.rule)).toEqual([
      "the worker is named `rsale-rul-worker`, which resolves through PATH; use its absolute install path (#241)",
    ]);
    // a bare grant is refused even when the code already uses the absolute path
    const abs = [u("process", { file: "worker/locate.ts", line: 17, program: "/opt/rsale/rsale-rul-worker" })];
    const mixed = check({ capabilities: { process: { execute: ["/opt/rsale/rsale-rul-worker", "rsale-rul-worker"] } } }, abs).map((x) => x.rule);
    expect(mixed.some((r) => r.includes("resolves through PATH"))).toBe(true);
    expect(mixed.some((r) => r.includes("lists rsale-rul-worker, which no code runs"))).toBe(true);
  });

  test("RS #742: the real app does not spawn rsale-rul-worker and never grants it in process.execute", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const workers = usages(REAL_APP).filter((x) => x.need === "process" && x.program?.endsWith("rsale-rul-worker"));
    expect(workers).toEqual([]);
    expect((manifest.capabilities.process.execute as string[]).filter((e) => e.endsWith("rsale-rul-worker"))).toEqual([]);
  });

  test("RS #536: rsale-daemon must use its absolute install path and never resolve through PATH", () => {
    const bare = [u("process", { file: "daemon/locate.ts", line: 17, program: "rsale-daemon" })];
    const problems = check({ capabilities: { process: { execute: ["rsale-daemon"] } } }, bare);
    expect(problems.map((x) => x.rule)).toEqual([
      "the worker is named `rsale-daemon`, which resolves through PATH; use its absolute install path (#241)",
    ]);
    const rel = [u("process", { file: "daemon/locate.ts", line: 17, program: "./rsale-daemon" })];
    expect(check({ capabilities: { process: { execute: ["./rsale-daemon"] } } }, rel).some((r) => r.rule.includes("resolves through PATH"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    const daemons = usages(REAL_APP).filter((x) => x.need === "process" && x.program?.endsWith("rsale-daemon"));
    expect(daemons.length).toBeGreaterThan(0);
    expect(daemons.every((x) => x.program === "/opt/rsale/rsale-daemon")).toBe(true);
    expect((manifest.capabilities.process.execute as string[]).filter((e) => e.endsWith("rsale-daemon"))).toEqual(["/opt/rsale/rsale-daemon"]);
  });

  test("a program the code runs must be listed in process.execute, and each entry must be run", () => {
    const used = [u("process"), u("fs"), u("process", { program: "xdg-open" })];
    const caps = (execute: string[]) => ({ fs: { read: ["/x"] }, process: { execute } });
    const fsOk = { read: ["/x"], write: [] };
    expect(check({ capabilities: caps(["xdg-open"]) }, used, [], fsOk)).toEqual([]);
    expect(check({ capabilities: caps([]) }, used, [], fsOk).some((x) => x.rule.includes("xdg-open"))).toBe(true);
    expect(check({ capabilities: caps(["xdg-open", "open"]) }, used, [], fsOk).some((x) => x.rule.includes("lists open"))).toBe(true);
  });

  test("process.env may list only the desktop-session variables; a stray one and process.exit are refused (#335)", () => {
    const used = [u("process", { program: "xdg-open" })];
    const caps = (env: string[], exit?: boolean) => ({ process: { execute: ["xdg-open"], env, ...(exit === undefined ? {} : { exit }) } });
    expect(check({ capabilities: caps([...ALLOWED_PROCESS_ENV]) }, used)).toEqual([]);
    expect(check({ capabilities: caps(["DISPLAY"]) }, used)).toEqual([]);
    expect(check({ capabilities: caps(["DISPLAY", "HOME_SECRET"]) }, used).map((x) => x.rule)).toEqual([
      "`process.env` lists HOME_SECRET, which is not a desktop-session variable of ALLOWED_PROCESS_ENV",
    ]);
    expect(check({ capabilities: caps(["OPENAI_API_KEY"]) }, used)).toHaveLength(1);
    expect(check({ capabilities: caps([], true) }, used).map((x) => x.rule)).toEqual([
      "`process.exit` is granted; the app never exits the host through it",
    ]);
  });

  test("the real manifest hands the desktop session to its children and runs once (#335)", () => {
    const manifest = JSON.parse(readFileSync(join(REAL_APP, "nsh.json"), "utf8"));
    expect([...manifest.capabilities.process.env].sort()).toEqual([...ALLOWED_PROCESS_ENV].sort());
    for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      expect(manifest.capabilities.process.env).toContain(name);
    }
    expect(manifest.capabilities.process.exit).toBeUndefined();
    expect(manifest.singleInstance).toBe(true);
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

describe("Host.start must get the NSH data folder (#235)", () => {
  let app: string;
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "caps-host-"));
    mkdirSync(join(app, "stores"), { recursive: true });
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));

  test("red: a Host.start() with no folder, green: with the NSH data folder, tests and comments are skipped", () => {
    writeFileSync(join(app, "stores", "bad.ts"), 'const a = 1;\nawait Host.start();\n// Host.start() in a comment\n');
    expect(hostStartProblems(app).map((p) => p.where)).toEqual(["stores/bad.ts:2"]);
    writeFileSync(join(app, "stores", "bad.ts"), "await Host.start(process.dataDir ?? undefined);\n");
    writeFileSync(join(app, "stores", "x.test.ts"), "await Host.start();\n");
    expect(hostStartProblems(app)).toEqual([]);
  });

  test("N3: Host.start(undefined), null, void 0 and spacing variants are caught; a real folder is not", () => {
    const bad = [
      "await Host.start(undefined);",
      "await Host.start( undefined );",
      "await Host.start(null);",
      "await Host.start(void 0);",
      "await Host . start ( undefined , );",
    ];
    bad.forEach((code, i) => writeFileSync(join(app, "stores", `b${i}.ts`), `${code}\n`));
    expect(hostStartProblems(app).map((p) => p.where).sort()).toEqual(bad.map((_, i) => `stores/b${i}.ts:1`).sort());
    for (const f of bad.map((_, i) => `b${i}.ts`)) rmSync(join(app, "stores", f));
    for (const code of ["await Host.start(process.dataDir);", "await Host.start(process.dataDir ?? undefined);", "await Host.start(dir);", "const undefinedHost = Host.startedAt(undefined);"]) {
      writeFileSync(join(app, "stores", "ok.ts"), `${code}\n`);
      expect(hostStartProblems(app)).toEqual([]);
    }
  });

  test("the real app starts the core on the NSH data folder", () => {
    expect(hostStartProblems(REAL_APP)).toEqual([]);
  });
});

describe("RS #740: fsForbiddenAccessProblems forbids fs/promises access to DB & secret paths", () => {
  let app: string;
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "caps-fs-guard-"));
    mkdirSync(join(app, "stores"), { recursive: true });
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));

  test("catches .db, rsale.db, rustsale.db, -wal, -shm, secrets, and license_session in fs/promises files and fs calls", () => {
    const badSnippets: Array<[string, string]> = [
      ["db1.ts", 'import fs from "fs/promises";\nexport const p = () => fs.readFile(`${dir}/rsale.db`);\n'],
      ["db2.ts", 'import fs from "fs/promises";\nexport const p = () => fs.readFile("/tmp/rustsale.db");\n'],
      ["db3.ts", 'import fs from "fs/promises";\nexport const p = () => fs.unlink(`${dir}/custom.db`);\n'],
      ["wal.ts", 'import { readFile } from "fs/promises";\nexport const p = () => readFile(`${dir}/rsale.db-wal`);\n'],
      ["shm.ts", 'import { stat } from "fs/promises";\nexport const p = () => stat(`${dir}/app-shm`);\n'],
      ["sec1.ts", 'import fs from "fs/promises";\nexport const p = () => fs.readFile(`${dir}/secrets/key`);\n'],
      ["sec2.ts", 'import fs from "fs/promises";\nexport const p = () => fs.readFile(`${dir}/license_session`);\n'],
      ["dep.ts", 'export const p = (fs: { readFile(p: string): Promise<unknown> }) => fs.readFile(`${dir}/rsale.db`);\n'],
    ];
    for (const [name, code] of badSnippets) {
      writeFileSync(join(app, "stores", name), code);
    }
    const found = fsForbiddenAccessProblems(app).map((p) => p.where).sort();
    expect(found).toEqual(
      [
        "stores/db1.ts:2",
        "stores/db2.ts:2",
        "stores/db3.ts:2",
        "stores/dep.ts:1",
        "stores/sec1.ts:2",
        "stores/sec2.ts:2",
        "stores/shm.ts:2",
        "stores/wal.ts:2",
      ].sort(),
    );
  });

  test("ignores comments, tests, and safe spool/export fs/promises operations", () => {
    writeFileSync(
      join(app, "stores", "safe.ts"),
      [
        'import fs from "fs/promises";',
        "// Never touch rsale.db or secrets/license_session here",
        'export const save = (dir: string) => fs.writeFile(`${dir}/exports/report.csv`, "ok");',
      ].join("\n"),
    );
    writeFileSync(
      join(app, "stores", "safe.test.ts"),
      'import fs from "fs/promises";\nawait fs.readFile("/tmp/rsale.db");\nawait fs.readFile("/tmp/secrets/license_session");\n',
    );
    expect(fsForbiddenAccessProblems(app)).toEqual([]);
  });

  test("the real app has 0 forbidden fs/promises DB/secret accesses", () => {
    expect(fsForbiddenAccessProblems(REAL_APP)).toEqual([]);
  });
});
