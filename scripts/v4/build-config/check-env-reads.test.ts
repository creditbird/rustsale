import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scan } from "./check-env-reads.ts";

describe("check-env-reads (Alice R2)", () => {
  let app: string;
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "cer-"));
    mkdirSync(join(app, "stores"), { recursive: true });
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));
  const put = (name: string, text: string) => writeFileSync(join(app, name), text);

  test("clean code passes", () => {
    put("stores/a.ts", 'import { buildConfig } from "./buildConfig.generated";\nexport const x = buildConfig;\n');
    expect(scan(app)).toEqual([]);
  });

  test("import.meta.env, process.env and Bun.env reads are refused, with file and line", () => {
    put("stores/a.ts", "const a = import.meta.env.VITE_X;\n");
    put("stores/b.tsx", "\n\nconst b = process.env['X'];\n");
    put("stores/c.ts", "const c = Bun.env.Y;\n");
    const found = scan(app).map((f) => `${f.file}:${f.line}`).sort();
    expect(found).toEqual(["stores/a.ts:1", "stores/b.tsx:3", "stores/c.ts:1"]);
  });

  test("any mention of VITE_SUPABASE_* or RUSTSALE_SUPABASE_* is refused, however it is reached", () => {
    put("stores/a.ts", 'const k = "VITE_SUPABASE_ANON_KEY";\n');
    put("stores/b.ts", "const { VITE_SUPABASE_URL: u } = cfg;\n");
    put("stores/c.ts", 'const r = "RUSTSALE_SUPABASE_URL";\n');
    expect(scan(app).length).toBe(3);
  });

  test("optional chaining and bracket indexing on process, Bun, and import.meta are refused", () => {
    put(
      "stores/opt.ts",
      [
        'const a = process?.env?.X;',
        'const b = process["env"];',
        "const c = process['env'];",
        "const d = process[`env`];",
        'const e = process?.["env"];',
        'const f = Bun?.env?.X;',
        'const g = Bun["env"];',
        "const h = Bun?.['env'];",
        'const i = import.meta?.env?.X;',
        'const j = import.meta["env"];',
        "const k = import.meta?.['env'];",
        "",
      ].join("\n"),
    );
    expect(scan(app).map((f) => f.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  test("non-env properties with similar names are not flagged", () => {
    put(
      "stores/ok.ts",
      [
        'const a = process.environment;',
        'const b = process["environment"];',
        'const c = myProcess.env;',
        'const d = myBun.env;',
        "",
      ].join("\n"),
    );
    expect(scan(app)).toEqual([]);
  });

  test("a computed key hides the name, so the env read itself is refused", () => {
    put("stores/a.ts", "const name = 'VITE_' + 'SUPA' + 'BASE_URL';\nconst v = process.env[name];\n");
    expect(scan(app).map((f) => f.line)).toEqual([2]);
  });

  test("spaced and split forms are still caught", () => {
    put("stores/a.ts", "const v = import\n  .meta\n  .env.X;\nconst w = process . env . Y;\n");
    expect(scan(app).length).toBeGreaterThan(0);
  });

  test("comments, tests and the generated module are exempt", () => {
    put("stores/a.ts", "// process.env is not read here, VITE_SUPABASE_URL is generated\n/* import.meta.env\n VITE_SUPABASE_X */\nexport const a = 1;\n");
    put("stores/a.test.ts", "process.env.X; VITE_SUPABASE_URL;\n");
    put("stores/b.test.tsx", "import.meta.env.X;\n");
    put("stores/buildConfig.generated.ts", "// VITE_SUPABASE_URL\nexport const buildConfig = null;\n");
    expect(scan(app)).toEqual([]);
  });

  test("node_modules and .nsh are not scanned", () => {
    mkdirSync(join(app, "node_modules", "x"), { recursive: true });
    writeFileSync(join(app, "node_modules", "x", "i.ts"), "process.env.X;\n");
    mkdirSync(join(app, ".nsh"), { recursive: true });
    writeFileSync(join(app, ".nsh", "i.ts"), "process.env.X;\n");
    expect(scan(app)).toEqual([]);
  });
});
