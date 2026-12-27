import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCommits,
  isIgnoredTextFile,
  isMediaFile,
  isSampleEmailDomain,
  isSampleLongId,
  isSampleUaePhone,
  isSampleVnPhone,
  parseDiffHeaderPath,
  parseManifest,
  resolveCommitList,
  scanAddedLine,
  scanUnifiedDiff,
  unescapeGitPath,
} from "./check-sample-data";

const META = { commit: "deadbeef01", file: "app/sample.test.ts", line: 10 };

// Build negative test literals dynamically so this test file itself stays 100% sample-clean.
const REAL_VN_LOCAL = ["091", "234", "5678"].join("");
const REAL_VN_INTL = ["+84", "987", "654", "321"].join("");
const REAL_VN_SPACED = ["+84", " 912", " 345", " 678"].join("");
const REAL_VN_TRUNK_ZERO = ["+84", " (0) ", "909", " 411", " 668"].join("");
const REAL_VN_PARENS_PREFIX = ["+84", " (909)", "-411", ".668"].join("");
const REAL_VN_0084 = ["0084", "909", "411", "668"].join("");
const REAL_VN_JID = ["84", "912", "345", "678", "@s.whatsapp.net"].join("");
const REAL_UAE = ["+971", "52", "123", "4567"].join("");
const REAL_UAE_SPACED = ["+971", " 55", " 987", " 6543"].join("");
const REAL_UAE_00971 = ["00971", "55", "428", "8900"].join("");
const REAL_UAE_JID = ["971", "50", "888", "7777", "@s.whatsapp.net"].join("");
const REAL_EMAIL = ["alice", "@", "acme", "-corp", ".com"].join("");
const REAL_GMAIL = ["user.name", "@", "gm", "ail.com"].join("");
const REAL_VN_COMPANY_EMAIL = ["user", "@", "company", ".vn"].join("");
const REAL_CREDITBIRD_EMAIL = ["ops", "@", "creditbird", ".vn"].join("");
const REAL_ZALO_ID = ["806942787", "5904104849"].join("");
const REAL_WA_GROUP = ["120363", "198765432109", "@g.us"].join("");

describe("sample-data guard: phone numbers", () => {
  test("blocks non-sample VN mobile numbers with fix instructions", () => {
    for (const val of [
      REAL_VN_LOCAL,
      REAL_VN_INTL,
      REAL_VN_SPACED,
      REAL_VN_TRUNK_ZERO,
      REAL_VN_PARENS_PREFIX,
      REAL_VN_0084,
      REAL_VN_JID,
    ]) {
      const hits = scanAddedLine(`const phone = "${val}";`, META);
      expect(hits.some((h) => h.kind === "vn-phone")).toBe(true);
      expect(hits[0].fix).toContain("0900000xxx");
    }
  });

  test("allows sample VN mobile numbers", () => {
    for (const val of [
      "0900000001",
      "0900 000 123",
      "+84900000999",
      "+84 900 000 042",
      "+84 (0) 900 000 668",
      "+84 (900)-000.668",
      "0084900000668",
      "84900000001@s.whatsapp.net",
    ]) {
      expect(isSampleVnPhone(val)).toBe(true);
      expect(scanAddedLine(`const phone = "${val}";`, META)).toHaveLength(0);
    }
  });

  test("blocks non-sample UAE mobile numbers with fix instructions", () => {
    for (const val of [REAL_UAE, REAL_UAE_SPACED, REAL_UAE_00971, REAL_UAE_JID]) {
      const hits = scanAddedLine(`const phone = "${val}";`, META);
      expect(hits.some((h) => h.kind === "uae-phone")).toBe(true);
      expect(hits[0].fix).toContain("+971500000xxx");
    }
  });

  test("allows sample UAE mobile numbers", () => {
    for (const val of [
      "+971500000001",
      "+971 50 000 0999",
      "00971500000900",
      "971500000042@s.whatsapp.net",
    ]) {
      expect(isSampleUaePhone(val)).toBe(true);
      expect(scanAddedLine(`const phone = "${val}";`, META)).toHaveLength(0);
    }
  });
});

describe("sample-data guard: email addresses", () => {
  test("blocks non-sample email addresses", () => {
    for (const val of [
      REAL_EMAIL,
      REAL_GMAIL,
      REAL_VN_COMPANY_EMAIL,
      REAL_CREDITBIRD_EMAIL,
    ]) {
      const hits = scanAddedLine(`const email = "${val}";`, META);
      expect(hits).toHaveLength(1);
      expect(hits[0].kind).toBe("email");
      expect(hits[0].fix).toContain("example.com");
    }
  });

  test("allows sample email domains and ignores WhatsApp JIDs / semver / asset filenames", () => {
    for (const dom of [
      "example.com",
      "example.org",
      "example.net",
      "mail.example.com",
      "agency.test",
      "broken.invalid",
    ]) {
      expect(isSampleEmailDomain(dom)).toBe(true);
      expect(scanAddedLine(`const email = "alice@${dom}";`, META)).toHaveLength(0);
    }
    // JIDs with sample IDs/phones should not trigger email rule
    expect(scanAddedLine(`const jid = "120363000000000001@g.us";`, META)).toHaveLength(0);
    expect(scanAddedLine(`const jid = "84900000001@s.whatsapp.net";`, META)).toHaveLength(0);
    // Scoped package / semver / GitHub action refs
    expect(scanAddedLine(`uses: actions/checkout@v4`, META)).toHaveLength(0);
    expect(scanAddedLine(`pkg@1.2.3`, META)).toHaveLength(0);
    // Retina / versioned asset filenames should not trigger email rule
    expect(scanAddedLine(`const img = "logo@2x.png";`, META)).toHaveLength(0);
    expect(scanAddedLine(`const icon = "icon@3x.webp";`, META)).toHaveLength(0);
    expect(scanAddedLine(`const sprite = "sprite@2x.svg";`, META)).toHaveLength(0);
  });
});

describe("sample-data guard: 17-19 digit IDs", () => {
  test("blocks non-sample 17-19 digit IDs", () => {
    for (const val of [REAL_ZALO_ID, REAL_WA_GROUP]) {
      const hits = scanAddedLine(`const id = "${val}";`, META);
      expect(hits.some((h) => h.kind === "long-id")).toBe(true);
      expect(hits[0].fix).toContain("1000000000000000xxx");
    }
  });

  test("allows sample Zalo and WhatsApp group IDs and ignores decimals/hashes", () => {
    for (const val of [
      "1000000000000000001",
      "1000000000000000999",
      "120363000000000001",
      "120363000000000999",
    ]) {
      expect(isSampleLongId(val)).toBe(true);
    }
    expect(scanAddedLine(`const z = "1000000000000000042";`, META)).toHaveLength(0);
    expect(scanAddedLine(`const g = "120363000000000042@g.us";`, META)).toHaveLength(0);
    expect(scanAddedLine(`const ratio = 0.123456789012345678;`, META)).toHaveLength(0);
    expect(scanAddedLine(`const sha = "a1234567890123456789b";`, META)).toHaveLength(0);
  });
});

describe("sample-data guard: diff filtering, generated files, and manifest", () => {
  test("ignores removed lines and generated files (*.rul, lockfiles)", () => {
    const diff = [
      "diff --git a/app/cleanup.ts b/app/cleanup.ts",
      "+++ b/app/cleanup.ts",
      "@@ -1,2 +1,2 @@",
      `-const oldPhone = "${REAL_VN_LOCAL}";`,
      `-const oldEmail = "${REAL_EMAIL}";`,
      `+const newPhone = "0900000001";`,
      `+const newEmail = "demo@example.com";`,
      "diff --git a/rul-core/gen/out.rul b/rul-core/gen/out.rul",
      "+++ b/rul-core/gen/out.rul",
      "@@ -0,0 +1,1 @@",
      `+const ignored = "${REAL_VN_LOCAL} ${REAL_EMAIL} ${REAL_ZALO_ID}";`,
      "diff --git a/bun.lock b/bun.lock",
      "+++ b/bun.lock",
      "@@ -0,0 +1,1 @@",
      `+  "integrity": "${REAL_EMAIL}",`,
    ].join("\n");

    expect(scanUnifiedDiff(diff, "abc1234567")).toHaveLength(0);
    expect(isIgnoredTextFile("rul-core/zalo/main.rul")).toBe(true);
    expect(isIgnoredTextFile("bun.lock")).toBe(true);
    expect(isIgnoredTextFile("skills-lock.json")).toBe(true);
    expect(isIgnoredTextFile("app/src/index.ts")).toBe(false);
  });

  test("parses manifest TSV and detects media extensions", () => {
    const sha = "a".repeat(64);
    const parsed = parseManifest(
      [
        "# comment",
        `docs/shots/inbox.png\t${sha}\tapp/shots/run.sh`,
        "bad-line-missing-cols",
      ].join("\n"),
    );
    expect(parsed.size).toBe(1);
    expect(parsed.get("docs/shots/inbox.png")).toEqual({
      path: "docs/shots/inbox.png",
      sha256: sha,
      source: "app/shots/run.sh",
    });

    expect(isMediaFile("docs/shot.png")).toBe(true);
    expect(isMediaFile("docs/demo.MP4")).toBe(true);
    expect(isMediaFile("docs/report.pdf")).toBe(true);
    expect(isMediaFile("docs/README.md")).toBe(false);
  });

  test("parses UTF-8 and C-quoted diff headers (B1 regression)", () => {
    expect(unescapeGitPath('"b/docs/ghi-ch\\303\\272.md"')).toBe("b/docs/ghi-chú.md");
    expect(unescapeGitPath('"b/docs/a\\"b.txt"')).toBe('b/docs/a"b.txt');
    expect(parseDiffHeaderPath('+++ "b/docs/ghi-ch\\303\\272.md"')).toBe("docs/ghi-chú.md");
    expect(parseDiffHeaderPath('+++ "b/docs/a\\"b.txt"')).toBe('docs/a"b.txt');
    expect(parseDiffHeaderPath("+++ b/docs/ghi-chú.md")).toBe("docs/ghi-chú.md");
    expect(parseDiffHeaderPath("+++ /dev/null")).toBeNull();

    const diff = [
      'diff --git "a/docs/ghi-ch\\303\\272.md" "b/docs/ghi-ch\\303\\272.md"',
      '+++ "b/docs/ghi-ch\\303\\272.md"',
      "@@ -0,0 +1,2 @@",
      `+phone: ${REAL_VN_LOCAL}`,
      `+email: ${REAL_EMAIL}`,
      'diff --git "a/docs/a\\"b.txt" "b/docs/a\\"b.txt"',
      '+++ "b/docs/a\\"b.txt"',
      "@@ -0,0 +1,1 @@",
      `+phone: ${REAL_VN_INTL}`,
      'diff --git "a/rul-core/a\\"b.rul" "b/rul-core/a\\"b.rul"',
      '+++ "b/rul-core/a\\"b.rul"',
      "@@ -0,0 +1,1 @@",
      `+ignored: ${REAL_VN_LOCAL}`,
    ].join("\n");

    const hits = scanUnifiedDiff(diff, "abc1234567");
    expect(hits).toHaveLength(3);
    expect(hits.map((h) => [h.file, h.kind])).toEqual([
      ["docs/ghi-chú.md", "vn-phone"],
      ["docs/ghi-chú.md", "email"],
      ['docs/a"b.txt', "vn-phone"],
    ]);
  });

  test("blocks non-ASCII and quote-containing media/text files with core.quotePath=true and supports --head without --base (B1 & B3 regression)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rs705-unit-"));
    try {
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`);
        }
        return new TextDecoder().decode(res.stdout).trim();
      };

      git(["init", "-q"]);
      git(["config", "user.email", "demo@example.com"]);
      git(["config", "user.name", "Demo User"]);
      git(["config", "core.quotePath", "true"]);

      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(join(dir, "docs", "ảnh-thật.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(join(dir, "docs", "ghi-chú.md"), `VN: ${REAL_VN_LOCAL}\nEmail: ${REAL_EMAIL}\n`);
      writeFileSync(join(dir, "docs", 'a"b.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(join(dir, "docs", 'a"b.txt'), `Phone: ${REAL_VN_INTL}\n`);
      git(["add", "."]);
      git(["commit", "-q", "-m", "add violating non-ascii and quoted files"]);

      const headSha = git(["rev-parse", "HEAD"]);
      const resolvedHeadOnly = resolveCommitList(["--head", headSha], dir);
      expect(resolvedHeadOnly.commits).toEqual([headSha]);

      const resolvedZeroBase = resolveCommitList(
        ["--base", "0000000000000000000000000000000000000000", "--head", headSha],
        dir,
      );
      expect(resolvedZeroBase.commits).toEqual([headSha]);

      const violations = checkCommits(resolvedHeadOnly.commits, resolvedHeadOnly.manifestRef, dir);
      const summary = violations.map((v) => `${v.file}:${v.kind}`).sort();
      expect(summary).toEqual(
        [
          "docs/ảnh-thật.png:media-manifest",
          "docs/ghi-chú.md:vn-phone",
          "docs/ghi-chú.md:email",
          'docs/a"b.png:media-manifest',
          'docs/a"b.txt:vn-phone',
        ].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles trailing tab on space/quote/backslash/tab paths and non-BMP emoji (B4 & N1 regression)", () => {
    expect(parseDiffHeaderPath('+++ "b/docs/my \\"real\\" note.txt"\t')).toBe(
      'docs/my "real" note.txt',
    );
    expect(parseDiffHeaderPath('+++ "b/docs/my \\\\real note.txt"\t')).toBe(
      "docs/my \\real note.txt",
    );
    expect(parseDiffHeaderPath('+++ "b/docs/my \\t note.txt"\t')).toBe(
      "docs/my \t note.txt",
    );
    expect(parseDiffHeaderPath("+++ b/rul-core/space gen.rul\t")).toBe(
      "rul-core/space gen.rul",
    );
    expect(unescapeGitPath('"b/docs/🔥\\"a.txt"')).toBe('b/docs/🔥"a.txt');
    expect(parseDiffHeaderPath('+++ "b/docs/🔥\\"a.txt"\t')).toBe('docs/🔥"a.txt');

    const dir = mkdtempSync(join(tmpdir(), "rs705-b4-"));
    try {
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`);
        }
        return new TextDecoder().decode(res.stdout).trim();
      };

      git(["init", "-q"]);
      git(["config", "user.email", "demo@example.com"]);
      git(["config", "user.name", "Demo User"]);
      git(["config", "core.quotePath", "true"]);

      mkdirSync(join(dir, "docs"), { recursive: true });
      mkdirSync(join(dir, "rul-core"), { recursive: true });
      writeFileSync(join(dir, "docs", 'my "real" note.txt'), `Phone: ${REAL_VN_LOCAL}\n`);
      writeFileSync(join(dir, "docs", "my \\real note.txt"), `Email: ${REAL_EMAIL}\n`);
      writeFileSync(join(dir, "docs", "my \t note.txt"), `Phone: ${REAL_VN_INTL}\n`);
      writeFileSync(join(dir, "docs", '🔥"a.txt'), `Phone: ${REAL_UAE}\n`);
      writeFileSync(join(dir, "rul-core", "space gen.rul"), `ignored: ${REAL_VN_LOCAL}\n`);
      git(["add", "."]);
      git(["commit", "-q", "-m", "add space/quote/backslash/tab/emoji files"]);

      const headSha = git(["rev-parse", "HEAD"]);
      const violations = checkCommits([headSha], headSha, dir);
      const summary = violations.map((v) => `${v.file}:${v.kind}`).sort();
      expect(summary).toEqual(
        [
          'docs/my "real" note.txt:vn-phone',
          "docs/my \\real note.txt:email",
          "docs/my \t note.txt:vn-phone",
          'docs/🔥"a.txt:uae-phone',
        ].sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scans added lines starting with ++ or ++  inside hunks without breaking parser (B5 regression)", () => {
    const diff = [
      "diff --git a/docs/notes.md b/docs/notes.md",
      "+++ b/docs/notes.md",
      "@@ -0,0 +1,4 @@",
      "+++ diff note",
      `+phone: ${REAL_VN_LOCAL}`,
      "+++ b/fake.rul",
      `+email: ${REAL_EMAIL}`,
      "diff --git a/docs/inline.md b/docs/inline.md",
      "+++ b/docs/inline.md",
      "@@ -0,0 +1 @@",
      `+++${REAL_VN_LOCAL}`,
    ].join("\n");

    const hits = scanUnifiedDiff(diff, "abc1234567");
    expect(hits.map((h) => [h.file, h.line, h.kind])).toEqual([
      ["docs/notes.md", 2, "vn-phone"],
      ["docs/notes.md", 4, "email"],
      ["docs/inline.md", 1, "vn-phone"],
    ]);

    const dir = mkdtempSync(join(tmpdir(), "rs705-b5-"));
    try {
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`);
        }
        return new TextDecoder().decode(res.stdout).trim();
      };

      git(["init", "-q"]);
      git(["config", "user.email", "demo@example.com"]);
      git(["config", "user.name", "Demo User"]);

      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(
        join(dir, "docs", "bypass.md"),
        `++ diff note\n++ b/fake.rul\n${REAL_VN_LOCAL}\n${REAL_EMAIL}\n++${REAL_VN_LOCAL}\n`,
      );
      git(["add", "."]);
      git(["commit", "-q", "-m", "add ++ prefixed lines"]);

      const headSha = git(["rev-parse", "HEAD"]);
      const violations = checkCommits([headSha], headSha, dir);
      expect(violations.map((v) => [v.file, v.line, v.kind])).toEqual([
        ["docs/bypass.md", 3, "vn-phone"],
        ["docs/bypass.md", 4, "email"],
        ["docs/bypass.md", 5, "vn-phone"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
