/**
 * RS-V4 #187: `Demo.prepare`, `Demo.tempDir` and `Demo.shotsOnly` in TSX, with the same safety rules as native
 * `demo.rs`: a sandbox is a new or empty folder under the system temp folder, marked with a file, and never a path
 * that names the app's own data (`com.rustsale.crm*`, `rustsale-v4`).
 *
 * Difference from native: nsh's `os` has no `tmpdir` and `fs/promises` has no `realpath`, so the temp folder is
 * `$TMPDIR` (or `/tmp`) and paths are normalised lexically (`.`/`..`/`//`), not through symlinks.
 */
import { mkdir, readdir, stat, writeFile } from "fs/promises";
import process from "process";

/** The file `prepareSandbox` writes; the same name as native, so a sandbox is accepted by both. */
export const MARKER = ".rustsale-demo-sandbox";
const REAL_DATA = "com.rustsale.crm";
const REAL_V4_DATA = "rustsale-v4";

/** Whether any component of `dir` names the app's own data folder. Pure. */
export function namesRealData(dir: string): boolean {
  return dir.split("/").some((part) => {
    const name = part.toLowerCase();
    return name.startsWith(REAL_DATA) || name === REAL_V4_DATA;
  });
}

/** Pure part of the throwaway rule: under `temp` and not real data. */
export function throwawayError(dir: string, temp: string): string | null {
  if (namesRealData(dir)) return "demo data is never written to the app's own data folder";
  if (dir !== temp && !dir.startsWith(`${temp}/`)) return "demo data may only be seeded into a folder under the system temp folder";
  return null;
}

/** Lexical normalisation of an absolute path: drops `.`, empty parts and resolves `..`. */
export function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** The system temp folder (`Demo.tempDir`): `$TMPDIR` or `/tmp`, normalised. */
export async function tempDir(): Promise<string> {
  const fromEnv = process.env.TMPDIR;
  return normalize(fromEnv !== undefined && fromEnv !== "" ? fromEnv : "/tmp");
}

/** `Some(RS_SHOTS_ONLY)` (or `""`) when `RS_SHOTS=1`, else `null` (`Demo.shotsOnly`). Pure over its inputs. */
export function shotsOnlyFrom(enabled: string | undefined, only: string | undefined): string | null {
  return enabled === "1" ? (only ?? "") : null;
}

export function shotsOnly(): string | null {
  return shotsOnlyFrom(process.env.RS_SHOTS, process.env.RS_SHOTS_ONLY);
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
  const resolved = normalize(dir);
  const refusal = throwawayError(resolved, await tempDir());
  if (refusal !== null) throw new Error(refusal);
  await fs.mkdir(resolved);
  if (await fs.isMarked(resolved)) return;
  if ((await fs.entries(resolved)) > 0) throw new Error("the demo folder must be new or empty");
  await fs.writeMarker(resolved);
}
