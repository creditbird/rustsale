/**
 * RS-V4 #187: `Demo.prepare`, `Demo.tempDir` and `Demo.shotsOnly` in TSX, with the same safety rules as native
 * `demo.rs`: a sandbox is a new or empty folder under the system temp folder, marked with a file, and never a path
 * that names the app's own data (`com.rsale.crm*`, `rsale`, and the legacy `com.rustsale.crm*`, `rustsale-v4`).
 *
 * Differences from native: nsh's `os` has no `tmpdir` and `fs/promises` has no `realpath`, so the temp folder is the
 * constant `TEMP_DIR` and paths are normalised lexically (`.`/`..`/`//`), not through symlinks. The app is not granted
 * `capabilities.process.env` just for tests (decision: Nakroth), so nothing here reads `process.env`; the
 * `Demo.shots_only` switch is a parameter of `shotsOnlyFrom`.
 */
import { mkdir, readdir, stat, writeFile } from "fs/promises";

/** The file `prepareSandbox` writes; the same name as native, so a sandbox is accepted by both. */
export const MARKER = ".rustsale-demo-sandbox";
/** The system temp folder a sandbox must live under. */
export const TEMP_DIR = "/tmp";
const REAL_DATA = ["com.rsale.crm", "com.rustsale.crm"];
const REAL_V4_DATA = ["rsale", "rustsale-v4"];

/** Whether any component of `dir` names the app's own data folder. Pure. */
export function namesRealData(dir: string): boolean {
  return dir.split("/").some((part) => {
    const name = part.toLowerCase();
    return REAL_DATA.some((d) => name.startsWith(d)) || REAL_V4_DATA.includes(name);
  });
}

/** Pure part of the throwaway rule: under `temp` and not real data. */
export function throwawayError(dir: string, temp: string): string | null {
  if (namesRealData(dir)) return "demo data is never written to the app's own data folder";
  if (dir !== temp && !dir.startsWith(`${temp}/`)) return "demo data may only be seeded into a folder under the system temp folder";
  return null;
}

/** Lexical normalisation of an absolute path: drops `.`, empty parts and resolves `..`. Throws on a relative path. */
export function normalize(path: string): string {
  if (!path.startsWith("/")) throw new Error("the demo folder must be an absolute path");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** `Demo.tempDir`: the constant `TEMP_DIR` (no `process.env`, so `$TMPDIR` is not read). */
export async function tempDir(): Promise<string> {
  return TEMP_DIR;
}

/**
 * `Some(RS_SHOTS_ONLY)` (or `""`) when `RS_SHOTS=1`, else `null` (`Demo.shotsOnly`). Pure over its inputs: the caller
 * passes the two values (the app cannot read the environment, so a test or runner supplies them).
 */
export function shotsOnlyFrom(enabled: string | undefined, only: string | undefined): string | null {
  return enabled === "1" ? (only ?? "") : null;
}

/**
 * The folder operations a sandbox needs. The default is `fs/promises`, which an app may only use inside
 * `capabilities.fs` grants (`app/nsh.json` has none, on purpose); tests inject `memoryFs()`.
 */
export interface SandboxFs {
  mkdir(dir: string): Promise<void>;
  isMarked(dir: string): Promise<boolean>;
  entries(dir: string): Promise<number>;
  writeMarker(dir: string): Promise<void>;
}

export const realFs: SandboxFs = {
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  isMarked: (dir) =>
    stat(`${dir}/${MARKER}`).then(
      (s) => s.isFile(),
      () => false,
    ),
  entries: async (dir) => (await readdir(dir)).length,
  writeMarker: (dir) => writeFile(`${dir}/${MARKER}`, "demo data only\n"),
};

/** An in-memory `SandboxFs`: `files` holds absolute file paths, a folder exists once a file is under it. */
export function memoryFs(): SandboxFs & { files: Map<string, string>; dirs: Set<string> } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    mkdir: async (dir) => {
      dirs.add(dir);
    },
    isMarked: async (dir) => files.has(`${dir}/${MARKER}`),
    entries: async (dir) => [...files.keys()].filter((k) => k.startsWith(`${dir}/`)).length,
    writeMarker: async (dir) => {
      files.set(`${dir}/${MARKER}`, "demo data only\n");
    },
  };
}

/** Makes `dir` a sandbox (`Demo.prepare`). Idempotent for a folder it already marked. */
export async function prepareSandbox(dir: string, fs: SandboxFs = realFs): Promise<void> {
  if (namesRealData(dir)) throw new Error(throwawayError(dir, "") ?? "refused");
  const resolved = normalize(dir); // throws on a relative path
  const refusal = throwawayError(resolved, await tempDir());
  if (refusal !== null) throw new Error(refusal);
  await fs.mkdir(resolved);
  if (await fs.isMarked(resolved)) return;
  if ((await fs.entries(resolved)) > 0) throw new Error("the demo folder must be new or empty");
  await fs.writeMarker(resolved);
}
