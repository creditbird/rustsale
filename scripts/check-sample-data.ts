#!/usr/bin/env bun
/**
 * Guard against committing or pushing real user data into the public repository.
 *
 * Scans ONLY newly added/modified media files and newly added text lines in a
 * commit range (never deleted lines, never generated `*.rul` or lockfiles).
 *
 * Usage:
 *   bun scripts/check-sample-data.ts [<base>..<head>]
 *   bun scripts/check-sample-data.ts --base <rev> --head <rev>
 *   bun scripts/check-sample-data.ts --commits <sha1,sha2,...> [--manifest-ref <rev>]
 *
 * Exit codes:
 *   0 = clean
 *   1 = violation(s) found
 *   2 = usage / git error
 */

import { createHash } from "node:crypto";
import { basename, extname } from "node:path";

export const MANIFEST_PATH = "scripts/sample-media-manifest.tsv";
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".ico",
  ".avif",
  ".heic",
  ".heif",
  ".svg",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".mkv",
  ".m4v",
  ".ogv",
  ".pdf",
]);

const LOCKFILE_NAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "poetry.lock",
  "go.sum",
  "skills-lock.json",
  "composer.lock",
  "gemfile.lock",
  "pipfile.lock",
]);

const JID_DOMAINS = new Set([
  "g.us",
  "s.whatsapp.net",
  "c.us",
  "broadcast",
  "newsletter",
  "lid",
]);

const FILE_EXT_TLDS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "ico",
  "avif",
  "bmp",
  "tif",
  "tiff",
  "mp4",
  "webm",
  "mov",
  "pdf",
  "css",
  "js",
  "ts",
  "tsx",
  "jsx",
  "json",
  "html",
  "xml",
  "txt",
  "md",
  "wasm",
  "map",
]);

export interface Violation {
  commit: string;
  file: string;
  line?: number;
  kind: "media-manifest" | "vn-phone" | "uae-phone" | "email" | "long-id";
  match: string;
  message: string;
  fix: string;
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  source: string;
}

export function isMediaFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_EXTENSIONS.has(ext);
}

export function isIgnoredTextFile(filePath: string): boolean {
  const lowerPath = filePath.toLowerCase();
  if (lowerPath.endsWith(".rul")) return true;
  const base = basename(lowerPath);
  if (LOCKFILE_NAMES.has(base)) return true;
  if (base.endsWith(".lock") || base.endsWith(".lockb")) return true;
  return false;
}

export function parseManifest(content: string): Map<string, ManifestEntry> {
  const entries = new Map<string, ManifestEntry>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const path = parts[0].trim();
    const sha256 = parts[1].trim().toLowerCase();
    const source = parts.slice(2).join("\t").trim();
    if (!path || !/^[0-9a-f]{64}$/.test(sha256) || !source) continue;
    entries.set(path, { path, sha256, source });
  }
  return entries;
}

export function isSampleVnPhone(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  return /^(?:0|(?:00)?840?)900000\d{3}$/.test(digits);
}

export function isSampleUaePhone(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  return /^(?:00)?971500000\d{3}$/.test(digits);
}

export function isSampleEmailDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (d === "example.com" || d === "example.org" || d === "example.net") return true;
  if (d.endsWith(".example.com") || d.endsWith(".example.org") || d.endsWith(".example.net")) {
    return true;
  }
  if (d.endsWith(".test") || d.endsWith(".invalid") || d.endsWith(".example")) return true;
  return false;
}

export function isSampleLongId(digits: string): boolean {
  // Zalo sample user id: 1000000000000000xxx (19 digits)
  if (/^1000000000000000\d{3}$/.test(digits)) return true;
  // WhatsApp sample group id: 120363000000000xxx (18 digits, used with or without @g.us)
  if (/^120363000000000\d{3}$/.test(digits)) return true;
  return false;
}

// VN mobile prefixes: 03[2-9], 05[25689], 07[06-9], 08[1-9], 09[0-9]
const VN_PREFIX = "(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9[0-9])";
const VN_PHONE_RE = new RegExp(
  `(?<![0-9a-fA-F])(?:(?:\\+|00)84[\\s.-]?(?:\\(0\\)[\\s.-]?)?|(?<![A-Za-z0-9_])84(?=${VN_PREFIX}\\d{7}(?:@|[^0-9a-fA-F]|$))|0)(?:\\(${VN_PREFIX}\\d\\)[\\s.-]?\\d{3}[\\s.-]?\\d{3}|${VN_PREFIX}(?:\\d[\\s.-]?\\d{3}[\\s.-]?\\d{3}|[\\s.-]?\\d{3}[\\s.-]?\\d{4}|[\\s.-]?\\d{4}[\\s.-]?\\d{3}|\\d{7}))(?![0-9a-fA-F])`,
  "g",
);

// UAE mobile: +971 5x xxx xxxx or 9715xxxxxxxx (in JIDs/strings)
const UAE_PHONE_RE =
  /(?<![0-9a-fA-F])(?:\+971[\s.-]?|00971[\s.-]?|(?<![A-Za-z0-9_])971(?=5\d{8}(?:@|[^0-9a-fA-F]|$)))5\d(?:[\s.-]?\d{3}[\s.-]?\d{4}|\d{7})(?![0-9a-fA-F])/g;

// Email addresses with alphabetic TLD (excludes JIDs like @g.us / @s.whatsapp.net and semver @1.2.3)
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}))(?![A-Za-z0-9.-])/g;

// 17 to 19 digit numeric IDs (Zalo user IDs, WhatsApp group IDs, snowflakes)
const LONG_ID_RE = /(?<![0-9a-fA-F.])(\d{17,19})(?![0-9a-fA-F])/g;

export function scanAddedLine(
  line: string,
  meta: { commit: string; file: string; line: number },
): Violation[] {
  const violations: Violation[] = [];

  for (const m of line.matchAll(VN_PHONE_RE)) {
    const match = m[0];
    if (!isSampleVnPhone(match)) {
      violations.push({
        ...meta,
        kind: "vn-phone",
        match,
        message: `Non-sample Vietnamese mobile number "${match}"`,
        fix: "Replace with a sample VN mobile number: 0900000xxx or +84900000xxx.",
      });
    }
  }

  for (const m of line.matchAll(UAE_PHONE_RE)) {
    const match = m[0];
    if (!isSampleUaePhone(match)) {
      violations.push({
        ...meta,
        kind: "uae-phone",
        match,
        message: `Non-sample UAE mobile number "${match}"`,
        fix: "Replace with a sample UAE mobile number: +971500000xxx.",
      });
    }
  }

  for (const m of line.matchAll(EMAIL_RE)) {
    const email = m[1];
    const domain = m[2].toLowerCase();
    if (JID_DOMAINS.has(domain)) continue;
    const tld = domain.slice(domain.lastIndexOf(".") + 1);
    if (FILE_EXT_TLDS.has(tld)) continue;
    if (!isSampleEmailDomain(domain)) {
      violations.push({
        ...meta,
        kind: "email",
        match: email,
        message: `Non-sample email address "${email}"`,
        fix: "Replace with a sample domain: example.com, example.org, example.net, *.test, or *.invalid.",
      });
    }
  }

  for (const m of line.matchAll(LONG_ID_RE)) {
    const digits = m[1];
    if (!isSampleLongId(digits)) {
      violations.push({
        ...meta,
        kind: "long-id",
        match: digits,
        message: `Non-sample 17-19 digit ID "${digits}"`,
        fix: "Replace with sample ID 1000000000000000xxx (Zalo) or 120363000000000xxx@g.us (WhatsApp group).",
      });
    }
  }

  return violations;
}

export function unescapeGitPath(raw: string): string {
  if (!(raw.startsWith('"') && raw.endsWith('"'))) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();

  for (let i = 0; i < inner.length; ) {
    const cp = inner.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp !== 0x5c || i + 1 >= inner.length) {
      for (const b of encoder.encode(inner.slice(i, i + step))) bytes.push(b);
      i += step;
      continue;
    }
    const next = inner[i + 1];
    if (next >= "0" && next <= "7" && i + 3 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 4;
        continue;
      }
    }
    const nextCp = inner.codePointAt(i + 1)!;
    const nextStep = nextCp > 0xffff ? 2 : 1;
    const escapedChar = inner.slice(i + 1, i + 1 + nextStep);
    i += 1 + nextStep;
    switch (escapedChar) {
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "a":
        bytes.push(0x07);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      default:
        for (const b of encoder.encode(escapedChar)) bytes.push(b);
        break;
    }
  }

  return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

export function parseDiffHeaderPath(rawLine: string): string | null {
  if (!rawLine.startsWith("+++ ")) return null;
  const target = rawLine.slice(4).replace(/\t$/, "");
  if (target === "/dev/null") return null;
  if (target.startsWith("b/")) return target.slice(2);
  if (target.startsWith('"') && target.endsWith('"')) {
    const unescaped = unescapeGitPath(target);
    return unescaped.startsWith("b/") ? unescaped.slice(2) : unescaped;
  }
  return null;
}

export function scanUnifiedDiff(diffText: string, commit: string): Violation[] {
  const violations: Violation[] = [];
  let currentFile = "";
  let currentLine = 0;
  let ignoreFile = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (oldRemaining > 0 || newRemaining > 0) {
      if (rawLine.startsWith("\\")) {
        // e.g. "\ No newline at end of file"
        continue;
      }
      if (rawLine.startsWith("+")) {
        if (currentFile && !ignoreFile) {
          const addedText = rawLine.slice(1);
          violations.push(
            ...scanAddedLine(addedText, { commit, file: currentFile, line: currentLine }),
          );
        }
        currentLine += 1;
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (rawLine.startsWith("-")) {
        oldRemaining = Math.max(0, oldRemaining - 1);
        continue;
      }
      if (rawLine.startsWith(" ")) {
        currentLine += 1;
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      // Unexpected non-hunk line: reset counters and fall through to header parsing.
      oldRemaining = 0;
      newRemaining = 0;
    }

    if (rawLine.startsWith("diff --git ")) {
      currentFile = "";
      currentLine = 0;
      ignoreFile = false;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const parsed = parseDiffHeaderPath(rawLine);
      if (parsed === null) {
        currentFile = "";
        ignoreFile = true;
      } else {
        currentFile = parsed;
        ignoreFile = isIgnoredTextFile(currentFile);
      }
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const m = rawLine.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        oldRemaining = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
        newRemaining = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
        currentLine = Number.parseInt(m[3], 10);
      } else {
        oldRemaining = 0;
        newRemaining = 0;
        currentLine = 0;
      }
      continue;
    }
  }

  return violations;
}

function runGit(args: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: proc.exitCode === 0,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function runGitBytes(args: string[], cwd?: string): Uint8Array | null {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return null;
  return new Uint8Array(proc.stdout);
}

function loadManifestAtRef(ref: string, cwd?: string): Map<string, ManifestEntry> {
  const res = runGit(["show", `${ref}:${MANIFEST_PATH}`], cwd);
  if (!res.ok) return new Map();
  return parseManifest(res.stdout);
}

function getCommitParent(commit: string, cwd?: string): string {
  const res = runGit(["rev-list", "--parents", "-n", "1", commit], cwd);
  if (!res.ok) return EMPTY_TREE_SHA;
  const parts = res.stdout.trim().split(/\s+/);
  return parts.length >= 2 ? parts[1] : EMPTY_TREE_SHA;
}

export function checkCommits(
  commits: string[],
  manifestRef: string,
  cwd?: string,
): Violation[] {
  const violations: Violation[] = [];
  if (commits.length === 0) return violations;

  const manifest = loadManifestAtRef(manifestRef, cwd);

  for (const commit of commits) {
    const shortSha = commit.slice(0, 10);
    const parent = getCommitParent(commit, cwd);

    // 1. Check added/modified/copied/type-changed media files in this commit.
    // Use core.quotePath=false + -z so non-ASCII and quote-containing paths are never mangled.
    const filesRes = runGit(
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        "--diff-filter=ACMT",
        parent,
        commit,
      ],
      cwd,
    );
    if (!filesRes.ok) {
      violations.push({
        commit: shortSha,
        file: "<git-diff>",
        kind: "media-manifest",
        match: "git-diff-failed",
        message: `Failed to list changed files for commit ${shortSha}: ${filesRes.stderr.trim()}`,
        fix: "Verify the commit exists in the local repository and re-run the check.",
      });
    } else {
      for (const filePath of filesRes.stdout.split("\0").filter(Boolean)) {
        if (!isMediaFile(filePath)) continue;
        const blob = runGitBytes(["show", `${commit}:${filePath}`], cwd);
        if (!blob) {
          violations.push({
            commit: shortSha,
            file: filePath,
            kind: "media-manifest",
            match: "<unreadable-blob>",
            message: `Unable to read media blob "${filePath}" at commit ${shortSha} (fail-closed)`,
            fix: `Ensure "${filePath}" is a readable blob in commit ${shortSha} and registered in ${MANIFEST_PATH}.`,
          });
          continue;
        }
        const actualSha = createHash("sha256").update(blob).digest("hex");
        const entry = manifest.get(filePath);
        if (!entry) {
          violations.push({
            commit: shortSha,
            file: filePath,
            kind: "media-manifest",
            match: actualSha,
            message: `Added or modified media file "${filePath}" is not registered in ${MANIFEST_PATH}`,
            fix: `Verify it uses sample data only, then add this tab-separated line to ${MANIFEST_PATH}:\n    ${filePath}\t${actualSha}\t<source-e.g.-app/shots/run.sh>`,
          });
        } else if (entry.sha256 !== actualSha) {
          violations.push({
            commit: shortSha,
            file: filePath,
            kind: "media-manifest",
            match: actualSha,
            message: `Media file "${filePath}" sha256 mismatch (manifest has ${entry.sha256.slice(0, 12)}…, commit has ${actualSha.slice(0, 12)}…)`,
            fix: `Update the line in ${MANIFEST_PATH} after confirming sample data:\n    ${filePath}\t${actualSha}\t${entry.source}`,
          });
        }
      }
    }

    // 2. Check added text lines in this commit.
    // Disable quotePath for UTF-8 filenames; scanUnifiedDiff also unescapes C-quoted headers
    // for paths containing `"`, `\t`, or `\\`.
    const diffRes = runGit(
      ["-c", "core.quotePath=false", "diff", "--no-renames", "--unified=0", "--no-color", parent, commit],
      cwd,
    );
    if (!diffRes.ok) {
      violations.push({
        commit: shortSha,
        file: "<git-diff>",
        kind: "media-manifest",
        match: "git-diff-failed",
        message: `Failed to compute unified diff for commit ${shortSha}: ${diffRes.stderr.trim()}`,
        fix: "Verify the commit exists in the local repository and re-run the check.",
      });
    } else if (diffRes.stdout) {
      violations.push(...scanUnifiedDiff(diffRes.stdout, shortSha));
    }
  }

  return violations;
}

export function resolveCommitList(
  args: string[],
  cwd?: string,
): { commits: string[]; manifestRef: string } {
  let base = "";
  let head = "HEAD";
  let headProvided = false;
  let commitsCsv = "";
  let manifestRef = "";
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--base" && args[i + 1]) {
      base = args[++i];
    } else if (a === "--head" && args[i + 1]) {
      head = args[++i];
      headProvided = true;
    } else if (a === "--commits" && args[i + 1]) {
      commitsCsv = args[++i];
    } else if (a === "--manifest-ref" && args[i + 1]) {
      manifestRef = args[++i];
    } else if (a === "-h" || a === "--help") {
      console.log(
        [
          "Usage:",
          "  bun scripts/check-sample-data.ts [<base>..<head>]",
          "  bun scripts/check-sample-data.ts --base <rev> --head <rev>",
          "  bun scripts/check-sample-data.ts --head <rev>",
          "  bun scripts/check-sample-data.ts --commits <sha1,sha2,...> [--manifest-ref <rev>]",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      positional.push(a);
    }
  }

  if (commitsCsv) {
    const commits = commitsCsv
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      commits,
      manifestRef: manifestRef || commits[commits.length - 1] || "HEAD",
    };
  }

  const resolveSingleCommit = (rev: string): { commits: string[]; manifestRef: string } => {
    const revRes = runGit(["rev-parse", "--verify", `${rev}^{commit}`], cwd);
    if (!revRes.ok) {
      console.error(
        `check-sample-data: failed to resolve commit "${rev}": ${revRes.stderr.trim()}`,
      );
      process.exit(2);
    }
    const sha = revRes.stdout.trim();
    return { commits: [sha], manifestRef: manifestRef || sha };
  };

  let range = "";
  if (positional.length > 0) {
    range = positional[0];
    if (range.includes("..")) {
      const parts = range.split("..");
      head = parts[parts.length - 1] || "HEAD";
    } else {
      return resolveSingleCommit(range);
    }
  } else if (base) {
    if (/^0+$/.test(base)) {
      // Initial push / no prior remote ref: scan the head commit itself (avoids
      // re-scanning unrelated historical commits on newly created branches).
      return resolveSingleCommit(head);
    }
    range = `${base}..${head}`;
  } else if (headProvided) {
    // Explicit --head without --base: scan that commit directly instead of falling back to origin/master..HEAD.
    return resolveSingleCommit(head);
  } else {
    range = "origin/master..HEAD";
  }

  // Keep --no-merges intentionally: master uses squash-merge, and skipping merge commits
  // avoids re-scanning already-merged branch history on feature branches.
  const revRes = runGit(["rev-list", "--reverse", "--no-merges", range], cwd);
  if (!revRes.ok) {
    console.error(`check-sample-data: failed to resolve commit range "${range}": ${revRes.stderr.trim()}`);
    process.exit(2);
  }
  const commits = revRes.stdout.split(/\r?\n/).filter(Boolean);
  return { commits, manifestRef: manifestRef || head };
}

if (import.meta.main) {
  const { commits, manifestRef } = resolveCommitList(process.argv.slice(2));
  const violations = checkCommits(commits, manifestRef);

  if (violations.length === 0) {
    console.log(
      `check-sample-data: OK (${commits.length} commit${commits.length === 1 ? "" : "s"} scanned, 0 violations)`,
    );
    process.exit(0);
  }

  console.error(
    `check-sample-data: BLOCKED — found ${violations.length} violation${violations.length === 1 ? "" : "s"} across ${commits.length} commit${commits.length === 1 ? "" : "s"}:\n`,
  );
  for (const v of violations) {
    const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file;
    console.error(`  [${v.kind}] ${v.commit} ${loc}`);
    console.error(`    ${v.message}`);
    console.error(`    Fix: ${v.fix}\n`);
  }
  console.error(
    "This repository is public. All screenshots, fixtures, logs, and test values must use sample data only.",
  );
  process.exit(1);
}
