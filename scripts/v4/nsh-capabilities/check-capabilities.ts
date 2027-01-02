#!/usr/bin/env bun
// RS-V4 #185 (Ishar B1): `app/nsh.json` has a `capabilities` block, so NSH denies everything it does not list.
// `nsh test` opens the app with stubbed modules and never meets that check, so this guard reads the manifest and
// the app's source and fails when:
//   - the code uses an API (Clipboard, Notifications, Application, fetch, fs/promises, process, ...) with no grant;
//   - a network grant is wider than needed (a `hosts` entry allows any scheme, `*` allows any host, a rule
//     without `schemes: ["https"]`, a wildcard that is not one of the known image-CDN patterns, a rule
//     without `methods: ["GET"]`, or a host only the engine sidecar reaches now), or names a host nothing in the app uses;
//   - an `fs` grant names a folder outside the fixed list (read: the write folders plus the stored-media spool, the QR spool and the thumbnail cache `thumbs`; write: the picked-file spool `attachment-spool`, exports, import spool and `open-cache` (staged copies opened by name, #438) only; `attachments-spool` (stored media), `qr-spool` and `thumbs` (RS #454, the media worker's <=320px thumbnail cache) are read-only);
//   - a grant is not used by any code (a narrow grant is the point of the block).
// It prints file:line and the rule, never the matching text.
//
// Usage: bun scripts/v4/nsh-capabilities/check-capabilities.ts [<app dir>]
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface Problem {
  /** Where the use is, or `nsh.json` for a grant problem. */
  where: string;
  rule: string;
}

export interface Usage {
  /** The capability key it needs (`clipboard`, `network`, `fs`, ...). */
  need: string;
  file: string;
  line: number;
  /** Only for `network`: the host a literal names. */
  host?: string;
  /** Only for `process`: the program a literal runs. */
  program?: string;
}

/** Remote images the core hands to `<Image>` (thumbnail, remote url, Zalo sticker): no literal names them in code. */
export const REMOTE_IMAGE_HOSTS: readonly string[] = ["*.zdn.vn", "*.zadn.vn", "*.dlfl.vn", "*.mdchat.me", "*.fbcdn.net", "*.fbsbx.com", "*.whatsapp.net", "pps.whatsapp.net", "mmg.whatsapp.net", "*.telegram.org", "*.telesco.pe"];

/**
 * RS #553: the sole permitted HTTP (non-HTTPS) capability exception — loopback Range streaming from `rsale-tg-worker`
 * for Telegram videos up to 2 GiB, strictly locked to host `127.0.0.1`, methods within `["GET", "HEAD"]`, and
 * `pathPrefixes: ["/tg-stream/"]` (never `/v1/rpc`, never `POST`/`PUT`, never any non-loopback host).
 */
export const LOOPBACK_TG_STREAM_HOST = "127.0.0.1";
export const LOOPBACK_TG_STREAM_METHODS: readonly string[] = ["GET", "HEAD"];
export const LOOPBACK_TG_STREAM_PATH_PREFIXES: readonly string[] = ["/tg-stream/"];

/**
 * Hosts the app must never reach from TSX any more (#230, #232): the license server, Meta's Graph API and GeoNames are
 * reached by the `rsale-engine` sidecar, so a grant or a literal for them in the app is a regression.
 */
export const ENGINE_ONLY_HOSTS: readonly string[] = ["*.supabase.co", "graph.facebook.com", "download.geonames.org"];

/**
 * The only folders `capabilities.fs` may name, all under `${dataDir}` (the data folder NSH gives the app):
 *   - `attachment-spool` (singular): read + write. The shell writes a picked file or pasted image here; the engine
 *     (`conversationNetwork.stageAttachmentPaths`) copies it and unlinks it at once, and sweeps orphans at start;
 *   - `exports`, `import-spool`: read + write;
 *   - `open-cache` (#438): read + write. An opened attachment is staged here as `<bucket>/<name>.<ext>` so the viewer gets its real extension;
 *   - `thumbs` (RS #454): read only. The media worker (`conversationNetwork.attachmentThumbnail`) writes <=320px
 *     `<sha256>_<edge>.jpg|png` files there; the shell only hands their `file://` URL to `<Image>` (0 bytes in QuickJS);
 *   - `attachments-spool` (plural, the stager's own folder) and `qr-spool`: read only. The engine writes them, the
 *     shell only shows what is there.
 * A grant of `${homeDir}`, of `${dataDir}` itself (the database lives there), a fixed per-OS path, a write into
 * `attachments-spool` / `qr-spool`, or a sub folder is a widening, whatever else the code does.
 */
export const DATA_ROOT = "${dataDir}";
export const ALLOWED_FS_WRITE: readonly string[] = [
  `${DATA_ROOT}/attachment-spool`,
  `${DATA_ROOT}/exports`,
  `${DATA_ROOT}/import-spool`,
  `${DATA_ROOT}/open-cache`,
  `${DATA_ROOT}/users`,
];
export const ALLOWED_FS_READ: readonly string[] = [
  ...ALLOWED_FS_WRITE,
  `${DATA_ROOT}/attachments-spool`,
  `${DATA_ROOT}/email-html-spool`,
  `${DATA_ROOT}/qr-spool`,
  `${DATA_ROOT}/thumbs`,
];

/**
 * The only variable names `capabilities.process.env` may list (NSH 0.8 `modules/standard-modules#processes`: a child
 * of `process.spawn` / `process.run` gets only `PATH`, `HOME`, `TEMP`..., `LANG`, `LC_*` plus the names listed here).
 * They are the Linux desktop session: without them the engine's CloakBrowser window (captcha), the Secret Service
 * (`keyring`, D-Bus) and `xdg-open` have no display or bus (RS #335). No secret, token or path of the person is here.
 * The TSX never reads `process.env` itself (`check-env-reads.ts` keeps that); the names are only passed to children.
 */
export const ALLOWED_PROCESS_ENV: readonly string[] = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
];

/**
 * RS #744 (Wave 3): `capabilities.openUrl` is used strictly for cross-platform Google OAuth browser launch
 * (`nsh.openUrl` in `app/sidecars/rulTransport.ts`, 0 `fork()`). Only `https` and `http` (loopback) schemes
 * may be granted; `mailto:`, `tel:`, `file:`, `javascript:`, `*`, or boolean `true` are forbidden.
 */
export const ALLOWED_OPEN_URL_SCHEMES: readonly string[] = ["https", "http"];

const SKIP_DIRS = new Set(["node_modules", ".nsh", ".git", "build", "dist", "harness", "shots"]);
const SOURCE = /\.(ts|tsx)$/u;
/** Tests, the generated module, and the test helpers that stand in for the runtime. */
const EXEMPT = /(\.test\.(ts|tsx)|\.generated\.ts|(^|\/)(testing|gapFakes)\.ts)$/u;
const PLACEHOLDER_HOSTS = new Set(["example.com", "www.example.com", "localhost"]);

/** Block comments keep their line count; line comments are cut (not the `//` of a URL). */
function stripComments(text: string): string[] {
  const noBlocks = text.replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, ""));
  return noBlocks.split("\n").map((l) => l.replace(/(^|[^:"'`])\/\/.*$/u, "$1"));
}

function* walk(dir: string, rel = ""): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name), path);
    } else if (SOURCE.test(entry.name) && !EXEMPT.test(path)) {
      yield path;
    }
  }
}

interface Rule {
  need: string;
  re: RegExp;
}

/** One line of code that needs one capability. `fs` and `process` are found by their import, the rest by the call. */
const RULES: Rule[] = [
  { need: "clipboard", re: /\bClipboard\s*\./u },
  { need: "notifications", re: /\bNotifications\s*\./u },
  { need: "application", re: /\b(Application|Tray|GlobalShortcut)\s*\.|\bMenu\s*\.\s*setApplicationMenu\b/u },
  { need: "windows", re: /\bWindow\s*\.\s*open\b|<Window\b/u },
  { need: "openUrl", re: /\bopenUrl\s*\(/u },
  { need: "picker", re: /\b(Picker|Photos)\s*\./u },
  { need: "share", re: /\bShare\s*\./u },
  { need: "speech", re: /\bSpeech\s*\./u },
  { need: "audio", re: /\bAudioPlayer\b|\bSound\s*\./u },
  { need: "webview", re: /<WebView\b|\bWebView\s*\./u },
  { need: "host", re: /(^|[^.\w])host\s*\.\s*(call|post|on|available)\s*\(/u },
  { need: "network", re: /(^|[^.\w])fetch\s*\(|\bnew\s+WebSocket\b|\bnet\s*\.\s*connect\b/u },
  // An image whose `src` is an expression can be a remote URL (the engine hands out thumbnails and stickers).
  { need: "network", re: /\bsrc=\{/u },
  { need: "fs", re: /from\s+["'](node:)?fs(\/promises)?["']/u },
  { need: "process", re: /from\s+["'](node:)?process["']/u },
];

const HOST_LITERAL = /https?:\/\/([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})/gu;
const HOST_CONSTANT = /_HOST\s*=\s*"([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})"/gu;
const TG_STREAM_USE = /\btelegram\.streamMedia\b/u;
/**
 * A program the code runs by name: `program: "xdg-open"` (the open-file shim), `process.spawn("x", ...)` or
 * `process.run("x", ...)` with a literal, and the default of a `command` option (`opts.command ?? "x"`).
 * Note (RS #742): `WORKER_PROGRAM` in `app/worker/locate.ts` is kept strictly for legacy `transport: "process"`
 * test compatibility; production `app/` runs `librsale_worker` in-process via `nsh-rul` and must not grant
 * `/opt/rsale/rsale-rul-worker` in `capabilities.process.execute`.
 * Note (RS #743): `RUL_SIDECAR_SPECS.{media,util}.program` in `app/sidecars/rulSidecar.ts` are kept strictly for
 * legacy `RulSidecarClient` test compatibility; production `app/` runs `librsale_media` and `librsale_util`
 * in-process via `nsh-rul` (`app/sidecars/rulTransport.ts`) and must not grant `/opt/rsale/rsale-media-worker` or
 * `/opt/rsale/rsale-util-worker` in `capabilities.process.execute`.
 */
const PROGRAM_LITERALS: RegExp[] = [
  /\bprogram:\s*"([^"]+)"/gu,
  /\bprocess\s*\.\s*(?:spawn|run)\s*\(\s*"([^"]+)"/gu,
  /\bcommand\b[^\n"]*(?:\?\?|\|\|)\s*"([^"]+)"/gu,
  /\bENGINE_PROGRAM\s*=\s*"([^"]+)"/gu,
];

/** The worker the package ships (#241): started by absolute path only, so PATH never picks another program. */
const WORKER_FILE_NAME = "rsale-rul-worker";
/** The engine sidecar (#182) follows the same rule; since RS #385 M4b its file is the pure-Rul `rsale-wa-worker`. */
const ENGINE_FILE_NAME = "rsale-engine";
const WA_WORKER_FILE_NAME = "rsale-wa-worker";
/** RS #536: the unified desktop daemon follows the same rule: absolute install path only, never resolved via PATH. */
const DAEMON_FILE_NAME = "rsale-daemon";
/** RS #571: the pure-Rul multi-account email worker follows the same rule: absolute install path only. */
const EMAIL_WORKER_FILE_NAME = "rsale-email-worker";
const isAbsoluteProgram = (program: string): boolean => program.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(program);

/** Everything in the app's non-test code that needs a capability. */
export function usages(appDir: string): Usage[] {
  const found: Usage[] = [];
  for (const file of walk(appDir)) {
    const lines = stripComments(readFileSync(join(appDir, file), "utf8"));
    lines.forEach((text, i) => {
      const line = i + 1;
      for (const { need, re } of RULES) if (re.test(text)) found.push({ need, file, line });
      for (const m of text.matchAll(HOST_LITERAL)) {
        const host = (m[1] ?? "").toLowerCase();
        if (!PLACEHOLDER_HOSTS.has(host)) found.push({ need: "network", file, line, host });
      }
      for (const m of text.matchAll(HOST_CONSTANT)) found.push({ need: "network", file, line, host: (m[1] ?? "").toLowerCase() });
      if (TG_STREAM_USE.test(text)) found.push({ need: "network", file, line, host: LOOPBACK_TG_STREAM_HOST });
      for (const re of PROGRAM_LITERALS) {
        for (const m of text.matchAll(re)) found.push({ need: "process", file, line, program: m[1] });
      }
    });
  }
  return found;
}

/** `Host.start(` with nothing, or a literal `undefined`/`null`/`void 0` (the core then picks its own folder), before the closing paren. */
const HOST_START_WITHOUT_FOLDER = /\bHost\s*\.\s*start\s*\(\s*(?:(?:undefined|null|void\s+0)\s*)?,?\s*\)/u;

const FS_IMPORT_RE = /from\s+["'](node:)?fs(\/promises)?["']/u;
const FS_CALL_RE = /\b(?:readFile|writeFile|unlink|rename|mkdir|readdir|rmdir|stat|lstat|exists|readlink)\s*\(/u;
const FORBIDDEN_FS_TARGET_RE =
  /(?:["'`][^"'`]*(?:rsale\.db|rustsale\.db|\.db(?:-(?:wal|shm))?(?=$|[^a-zA-Z0-9_])|-wal\b|-shm\b|license_session|(?:^|[/\\])secrets(?=$|[/\\"'`]))[^"'`]*["'`])/iu;

/**
 * RS #740 static guard: because `${dataDir}/users` is granted in `capabilities.fs` so per-user spools and
 * `rsale-rul-worker` cwd work inside `<dataDir>/users/<user_id>/`, TSX code MUST NEVER use `fs/promises`
 * to touch SQLite database files (`.db`, `rsale.db`, `rustsale.db`, `-wal`, `-shm`) or secret files
 * (`secrets`, `license_session`). Returns one problem per offending non-test line.
 */
export function fsForbiddenAccessProblems(appDir: string): Problem[] {
  const problems: Problem[] = [];
  for (const file of walk(appDir)) {
    const lines = stripComments(readFileSync(join(appDir, file), "utf8"));
    const importsFs = lines.some((l) => FS_IMPORT_RE.test(l));
    lines.forEach((text, i) => {
      if (!FORBIDDEN_FS_TARGET_RE.test(text)) return;
      if (importsFs || FS_CALL_RE.test(text)) {
        problems.push({
          where: `${file}:${i + 1}`,
          rule: "forbidden `fs/promises` access to database or secret path (`.db`, `rsale.db`, `rustsale.db`, `-wal`, `-shm`, `secrets`, `license_session`); database and secret I/O belong strictly in Rul workers (`RS #740`)",
        });
      }
    });
  }
  return problems;
}

/**
 * The core must start on the NSH data folder: a `Host.start(` call in app code with no argument lets the core pick its
 * own folder (XDG_DATA_HOME, APPDATA), which the `${dataDir}` grants do not cover (#235). Returns one problem per call.
 */
export function hostStartProblems(appDir: string): Problem[] {
  const problems: Problem[] = [];
  for (const file of walk(appDir)) {
    stripComments(readFileSync(join(appDir, file), "utf8")).forEach((text, i) => {
      if (HOST_START_WITHOUT_FOLDER.test(text)) {
        problems.push({ where: `${file}:${i + 1}`, rule: "`Host.start()` has no data folder (an empty call, or `undefined`/`null`/`void 0` as the argument); start the core on the NSH data folder (`Host.start(process.dataDir)`) so exports and the spool stay inside the `fs` grants" });
      }
    });
  }
  return problems;
}

interface Manifest {
  capabilities?: Record<string, unknown>;
}

interface HttpRule {
  host?: unknown;
  methods?: unknown;
  schemes?: unknown;
  paths?: unknown;
  pathPrefixes?: unknown;
  pathPrefix?: unknown;
  path_prefixes?: unknown;
  port?: unknown;
}

/** Whether a grant pattern (`*`, `*.x.y`, exact) covers `host` (a pattern in `host` is covered by the same pattern). */
export function covers(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  if (p === "*") return true;
  if (p.startsWith("*.")) return h === p || h.endsWith(p.slice(1));
  return p === h;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Compares the manifest with what the code uses. An empty list means the grants are enough, and no wider than the code. */
export function check(
  manifest: Manifest,
  used: Usage[],
  remoteImageHosts: readonly string[] = REMOTE_IMAGE_HOSTS,
  allowedFs: { read: readonly string[]; write: readonly string[] } = { read: ALLOWED_FS_READ, write: ALLOWED_FS_WRITE },
): Problem[] {
  const problems: Problem[] = [];
  const caps = manifest.capabilities;
  if (caps === undefined || caps === null || typeof caps !== "object") {
    // Without the block NSH allows everything; the guard is for the block the PR added.
    return [{ where: "nsh.json", rule: "has no `capabilities` block (the guard checks the grants of the block)" }];
  }
  const at = (u: Usage) => `${u.file}:${u.line}`;
  const has = (key: string) => caps[key] !== undefined && caps[key] !== false && caps[key] !== null;

  // 1. Every use is granted.
  const missing = new Set<string>();
  for (const u of used) {
    if (u.need === "network") continue; // hosts are checked below, one by one
    if (u.need === "process" && u.program !== undefined) continue; // programs are checked below
    if (!has(u.need)) {
      const key = `${u.need}|${u.file}`;
      if (!missing.has(key)) {
        missing.add(key);
        problems.push({ where: at(u), rule: `uses an API that needs \`capabilities.${u.need}\`, which nsh.json does not grant` });
      }
    }
  }

  // 2. Network: only https hosts, listed one by one, each used.
  const network = (caps.network ?? {}) as { hosts?: unknown; http?: unknown; sockets?: unknown };
  const rules = (Array.isArray(network.http) ? network.http : []) as HttpRule[];
  const patterns: string[] = [];
  const wildcards = remoteImageHosts.map((h) => h.toLowerCase());
  if (strings(network.hosts).length > 0) {
    problems.push({ where: "nsh.json", rule: "`network.hosts` allows any scheme and method; list hosts in `network.http` with `schemes: [\"https\"]`" });
  }
  if (strings(network.sockets).length > 0) {
    problems.push({ where: "nsh.json", rule: "`network.sockets` grants raw TCP; the app uses none" });
  }
  for (const r of rules) {
    const host = typeof r.host === "string" ? r.host : "";
    if (host === "" || host === "*") {
      problems.push({ where: "nsh.json", rule: "a `network.http` rule has no host or the host `*`" });
      continue;
    }
    patterns.push(host);
    const schemes = strings(r.schemes);
    const methods = strings(r.methods);
    if (host === LOOPBACK_TG_STREAM_HOST) {
      if (schemes.length !== 1 || schemes[0] !== "http") {
        problems.push({ where: "nsh.json", rule: `\`network.http\` loopback rule for ${host} must have \`schemes: ["http"]\`` });
      }
      const uniqueMethods = new Set(methods);
      const validMethods =
        methods.length >= 1 &&
        methods.length === uniqueMethods.size &&
        methods.every((m) => LOOPBACK_TG_STREAM_METHODS.includes(m));
      if (!validMethods) {
        problems.push({
          where: "nsh.json",
          rule: `\`network.http\` loopback rule for ${host} must restrict \`methods\` to a subset of ["GET", "HEAD"]`,
        });
      }
      const prefixes = strings(r.pathPrefixes);
      const hasExtraPath = r.paths !== undefined || r.pathPrefix !== undefined || r.path_prefixes !== undefined;
      if (
        hasExtraPath ||
        prefixes.length !== LOOPBACK_TG_STREAM_PATH_PREFIXES.length ||
        prefixes[0] !== LOOPBACK_TG_STREAM_PATH_PREFIXES[0]
      ) {
        problems.push({
          where: "nsh.json",
          rule: `\`network.http\` loopback rule for ${host} must lock \`pathPrefixes: ["/tg-stream/"]\` (no \`paths\` or other prefixes)`,
        });
      }
    } else {
      if (schemes.length !== 1 || schemes[0] !== "https") {
        problems.push({ where: "nsh.json", rule: `\`network.http\` rule for ${host} must have \`schemes: ["https"]\`` });
      }
      // A wildcard is only for the hosts whose name the code cannot spell out: a literal host must be written whole.
      if (host.includes("*") && !wildcards.includes(host.toLowerCase())) {
        problems.push({
          where: "nsh.json",
          rule: `\`network.http\` rule ${host} is a wildcard wider than the hosts the app reaches (allowed wildcards: ${wildcards.join(", ")})`,
        });
      }
      // Every non-loopback host is read-only GET: a rule without `methods: ["GET"]` allows POST, PUT and DELETE.
      if (methods.length !== 1 || methods[0] !== "GET") {
        problems.push({ where: "nsh.json", rule: `\`network.http\` rule for ${host} must have \`methods: ["GET"]\`` });
      }
      if (ENGINE_ONLY_HOSTS.some((h) => h.toLowerCase() === host.toLowerCase())) {
        problems.push({ where: "nsh.json", rule: `\`network.http\` grants ${host}, which only the rsale-engine sidecar reaches now (#230, #232)` });
      }
    }
  }
  const hostUses = used.filter((u) => u.need === "network" && u.host !== undefined);
  const needsNetwork = used.some((u) => u.need === "network");
  if (needsNetwork && patterns.length === 0) {
    problems.push({ where: "nsh.json", rule: "the app uses the network but `network.http` lists no host" });
  }
  for (const u of hostUses) {
    if (!patterns.some((p) => covers(p, u.host as string))) {
      problems.push({ where: at(u), rule: `reaches host ${u.host}, which \`network.http\` does not grant` });
    }
  }
  const reached = [...hostUses.map((u) => u.host as string), ...remoteImageHosts];
  for (const p of patterns) {
    if (!reached.some((h) => covers(p, h))) {
      problems.push({ where: "nsh.json", rule: `\`network.http\` grants ${p}, which no code reaches (grants must stay narrow)` });
    }
  }
  for (const h of needsNetwork ? remoteImageHosts : []) {
    if (!patterns.some((p) => covers(p, h))) {
      problems.push({ where: "nsh.json", rule: `remote image host ${h} is not in \`network.http\`` });
    }
  }
  if (!needsNetwork && has("network")) problems.push({ where: "nsh.json", rule: "grants `network` but no code uses it" });

  // 3. Process: every program the code runs is granted, and every grant is run.
  const proc = (caps.process ?? {}) as { execute?: unknown; env?: unknown; exit?: unknown };
  const execute = strings(proc.execute);
  const programs = used.filter((u) => u.need === "process" && u.program !== undefined);
  for (const u of programs) {
    if (!execute.includes(u.program as string)) {
      problems.push({ where: at(u), rule: `runs ${u.program}, which \`process.execute\` does not list` });
    }
  }
  for (const e of execute) {
    if (!programs.some((u) => u.program === e)) {
      problems.push({ where: "nsh.json", rule: `\`process.execute\` lists ${e}, which no code runs` });
    }
  }
  // The worker is a program NSH would otherwise find through PATH; a same-named file earlier in PATH would run instead.
  const bareWorkers = [...programs.map((u) => u.program as string), ...execute].filter(
    (p) =>
      (p.endsWith(WORKER_FILE_NAME) ||
        p.endsWith(ENGINE_FILE_NAME) ||
        p.endsWith(WA_WORKER_FILE_NAME) ||
        p.endsWith(DAEMON_FILE_NAME) ||
        p.endsWith(EMAIL_WORKER_FILE_NAME)) &&
      !isAbsoluteProgram(p),
  );
  for (const p of new Set(bareWorkers)) {
    problems.push({ where: "nsh.json", rule: `the worker is named \`${p}\`, which resolves through PATH; use its absolute install path (#241)` });
  }
  if (proc.exit === true) {
    problems.push({ where: "nsh.json", rule: "`process.exit` is granted; the app never exits the host through it" });
  }
  const envGrant = strings(proc.env);
  for (const name of envGrant) {
    if (!ALLOWED_PROCESS_ENV.includes(name)) {
      problems.push({ where: "nsh.json", rule: `\`process.env\` lists ${name}, which is not a desktop-session variable of ALLOWED_PROCESS_ENV` });
    }
  }

  // 3b. Files: only the folders of `allowedFs`, nothing broader and nothing writable that is only read.
  if (has("fs")) {
    const fsCaps = caps.fs;
    if (typeof fsCaps !== "object" || Array.isArray(fsCaps)) {
      problems.push({ where: "nsh.json", rule: "`fs` must list folders under `read` and `write`, not grant the whole file system" });
    } else {
      const fsGrant = fsCaps as Record<string, unknown>;
      for (const key of Object.keys(fsGrant)) {
        if (key !== "read" && key !== "write") {
          problems.push({ where: "nsh.json", rule: `\`fs.${key}\` is not a grant the app needs (only \`read\` and \`write\` with fixed folders)` });
        }
      }
      for (const mode of ["read", "write"] as const) {
        const granted = fsGrant[mode];
        if (granted !== undefined && !Array.isArray(granted)) {
          problems.push({ where: "nsh.json", rule: `\`fs.${mode}\` must be a list of folders` });
          continue;
        }
        for (const folder of strings(granted)) {
          if (!allowedFs[mode].includes(folder)) {
            problems.push({ where: "nsh.json", rule: `\`fs.${mode}\` grants ${folder}, which is outside the folders the app may ${mode} (the picked-file spool, exports and import spool under \${dataDir}${mode === "write" ? "; the stored-media spool, the QR spool and the thumbnail cache are read-only" : ", plus the stored-media spool, the QR spool and the thumbnail cache"})` });
          }
        }
      }
    }
  }

  // 3c. WebView (RS #580): strictly inline HTML only (`hosts: []`), zero navigation hosts and zero `input`/`media`/`runtimeOrigin`.
  if (has("webview")) {
    const wvCaps = caps.webview;
    if (typeof wvCaps !== "object" || wvCaps === null || Array.isArray(wvCaps)) {
      problems.push({
        where: "nsh.json",
        rule: "`webview` must be `{ \"hosts\": [] }` (inline HTML only; never boolean `true` or an array)",
      });
    } else {
      const wv = wvCaps as Record<string, unknown>;
      for (const key of Object.keys(wv)) {
        if (key !== "hosts") {
          problems.push({
            where: "nsh.json",
            rule: `\`webview.${key}\` is forbidden (RS #580: never grant \`input\`, \`media\`, or \`runtimeOrigin\`)`,
          });
        }
      }
      if (!Array.isArray(wv.hosts) || wv.hosts.length > 0) {
        problems.push({
          where: "nsh.json",
          rule: "`webview.hosts` must be `[]` (inline HTML only; remote page navigation is blocked natively)",
        });
      }
    }
  }

  // 3d. openUrl (RS #744): strictly `{ "schemes": [...] }` within `["https", "http"]`, never boolean `true` or wider schemes.
  if (has("openUrl")) {
    const ouCaps = caps.openUrl;
    if (typeof ouCaps !== "object" || ouCaps === null || Array.isArray(ouCaps)) {
      problems.push({
        where: "nsh.json",
        rule: '`openUrl` must be `{ "schemes": ["https", "http"] }` (narrow scheme list; never boolean `true` or an array)',
      });
    } else {
      const ou = ouCaps as Record<string, unknown>;
      for (const key of Object.keys(ou)) {
        if (key !== "schemes") {
          problems.push({
            where: "nsh.json",
            rule: `\`openUrl.${key}\` is forbidden (only \`schemes\` within [${ALLOWED_OPEN_URL_SCHEMES.join(", ")}])`,
          });
        }
      }
      if (!Array.isArray(ou.schemes) || ou.schemes.length === 0) {
        problems.push({
          where: "nsh.json",
          rule: '`openUrl.schemes` must be a non-empty list within ["https", "http"]',
        });
      } else {
        for (const rawScheme of ou.schemes) {
          const scheme = typeof rawScheme === "string" ? rawScheme.toLowerCase() : "";
          if (scheme === "" || !ALLOWED_OPEN_URL_SCHEMES.includes(scheme)) {
            problems.push({
              where: "nsh.json",
              rule: `\`openUrl.schemes\` grants ${String(rawScheme)}, which is outside ALLOWED_OPEN_URL_SCHEMES (${ALLOWED_OPEN_URL_SCHEMES.join(", ")})`,
            });
          }
        }
      }
    }
  }

  // 4. Every boolean or object grant is used by something (fs is checked by its import; windows etc. by their call).
  for (const key of Object.keys(caps)) {
    if (!has(key)) continue;
    if (!used.some((u) => u.need === key)) {
      problems.push({ where: "nsh.json", rule: `grants \`${key}\`, which no code uses` });
    }
  }
  return problems;
}

if (import.meta.main) {
  const appDir = resolve(process.argv[2] ?? join(import.meta.dir, "..", "..", "..", "app"));
  const manifest = JSON.parse(readFileSync(join(appDir, "nsh.json"), "utf8")) as Manifest;
  const problems = [
    ...check(manifest, usages(appDir)),
    ...hostStartProblems(appDir),
    ...fsForbiddenAccessProblems(appDir),
  ];
  if (problems.length === 0) {
    console.log(`ok: app/nsh.json grants match the APIs the app uses (${relative(process.cwd(), appDir) || "."})`);
  } else {
    for (const p of problems) console.error(`${p.where}: ${p.rule}`);
    process.exit(1);
  }
}
