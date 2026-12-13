import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANIFEST_PATH, commandsOf, renderManifest, scanCallSites } from "./call-sites";

const REAL_APP = join(import.meta.dir, "..", "..", "..", "app");

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "call-sites-"));
  for (const [path, text] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

const BRIDGE = `export const Leads: CoreNamespace = routed("Leads");\nexport const Deals: CoreNamespace = routed("Deals");\n`;

describe("call-site scan", () => {
  test("finds namespace calls and viaPort keys, skips comments, tests, harness and test folders", () => {
    const dir = fixture({
      "stores/coreBridge.ts": BRIDGE,
      "screens/A.tsx": `await Leads.page(1);\n// Leads.ghost(1)\n/* Deals.ghost() */\nconst x = viaPort("Deals.page", []);\nawait Leads?.byIds([1]);\n`,
      "screens/A.test.tsx": `await Leads.onlyInTest();`,
      "harness/H.ts": `await Leads.onlyInHarness();`,
      "test/T.ts": `await Leads.onlyInTestDir();`,
      "stores/x.generated.ts": `Leads.generated();`,
    });
    try {
      expect(commandsOf(scanCallSites(dir))).toEqual(["Deals.page", "Leads.byIds", "Leads.page"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a property access on another object is not a call site", () => {
    const dir = fixture({ "stores/coreBridge.ts": BRIDGE, "stores/a.ts": `foo.Leads.page(1); const n = MyLeads.page(2);` });
    try {
      expect(commandsOf(scanCallSites(dir))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the crmPages legacy fallbacks are left out, but only in that file", () => {
    const dir = fixture({
      "stores/coreBridge.ts": BRIDGE,
      "stores/crmPages.ts": `const a = await Deals.list(); const b = await Deals.page(1);`,
      "screens/B.tsx": `await Deals.list();`,
    });
    try {
      const sites = scanCallSites(dir);
      expect(commandsOf(sites)).toEqual(["Deals.list", "Deals.page"]);
      expect(sites.filter((s) => s.command === "Deals.list").map((s) => s.file)).toEqual(["screens/B.tsx"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an app without a routed namespace is an error, not an empty list", () => {
    const dir = fixture({ "stores/coreBridge.ts": "export const x = 1;\n" });
    try {
      expect(() => scanCallSites(dir)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the committed manifest", () => {
  test("matches a fresh scan of the real app (run `bun scripts/v4/nsh-capabilities/call-sites.ts --write` after adding a call)", () => {
    const fresh = renderManifest(commandsOf(scanCallSites(REAL_APP)));
    expect(readFileSync(join(REAL_APP, MANIFEST_PATH), "utf8")).toBe(fresh);
  });

  test("the real app has call sites to guard", () => {
    expect(commandsOf(scanCallSites(REAL_APP)).length).toBeGreaterThan(100);
  });
});
