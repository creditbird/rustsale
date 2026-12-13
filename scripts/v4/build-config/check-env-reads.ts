#!/usr/bin/env bun
// RS-V4 W0-cfg, Alice R2: the generated module is the ONLY path for the Supabase settings.
// Fails when app TS/TSX (tests and the generated module excluded) mentions `VITE_SUPABASE_*`, or reads
// `import.meta.env`, `process.env` or `Bun.env` at all (a computed key such as `process.env[name]` would hide
// the variable name from a grep, so any read is refused; today there are none in non-test app code).
// Prints file:line and the rule, never the matching text.
//
// Usage: bun scripts/v4/build-config/check-env-reads.ts [<app dir>]
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface Finding {
  file: string;
  line: number;
  rule: string;
}

const SKIP_DIRS = new Set(["node_modules", ".nsh", ".git", "build", "dist"]);
const SOURCE = /\.(ts|tsx)$/u;
const EXEMPT = /(\.test\.(ts|tsx)|\.generated\.ts)$/u;

const RULES: { rule: string; re: RegExp }[] = [
  {
    rule: "mentions VITE_SUPABASE_* or RUSTSALE_SUPABASE_* (Supabase settings stay in rustsale-engine / build config only)",
    re: /(?:VITE|RUSTSALE)_SUPABASE/u,
  },
  {
    rule: "reads import.meta.env",
    re: /\bimport\s*\.\s*meta(?:\??\s*\.\s*env\b|(?:\?\s*\.)?\s*\[\s*["'`]env["'`]\s*\])/u,
  },
  {
    rule: "reads process.env",
    re: /\bprocess(?:\??\s*\.\s*env\b|(?:\?\s*\.)?\s*\[\s*["'`]env["'`]\s*\])/u,
  },
  {
    rule: "reads Bun.env",
    re: /\bBun(?:\??\s*\.\s*env\b|(?:\?\s*\.)?\s*\[\s*["'`]env["'`]\s*\])/u,
  },
];

/** Removes comments and string-free noise cheaply: block comments keep their line count, line comments are cut. */
function stripComments(text: string): string[] {
  const noBlocks = text.replace(/\/\*[\s\S]*?\*\//gu, (m) => m.replace(/[^\n]/gu, ""));
  return noBlocks.split("\n").map((l) => l.replace(/(^|[^:"'`])\/\/.*$/u, "$1"));
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name));
    } else if (SOURCE.test(entry.name) && !EXEMPT.test(entry.name)) {
      yield join(dir, entry.name);
    }
  }
}

export function scan(appDir: string): Finding[] {
  const found: Finding[] = [];
  for (const file of walk(appDir)) {
    const lines = stripComments(readFileSync(file, "utf8"));
    lines.forEach((text, i) => {
      for (const { rule, re } of RULES) {
        if (re.test(text)) found.push({ file: relative(appDir, file), line: i + 1, rule });
      }
    });
  }
  return found;
}

if (import.meta.main) {
  const appDir = resolve(process.argv[2] ?? join(import.meta.dir, "..", "..", "..", "app"));
  const found = scan(appDir);
  for (const f of found) console.error(`app/${f.file}:${f.line}: ${f.rule}`);
  if (found.length > 0) {
    console.error(`error: ${found.length} unguarded config read(s) in app/; use stores/buildConfig.generated.ts only`);
    process.exit(1);
  }
  console.log("check-env-reads: no VITE_SUPABASE_* mention and no env read in app/ (tests and the generated module excluded)");
}
