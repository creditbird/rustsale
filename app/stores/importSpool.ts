/**
 * RS-V4 #184 (NSH-1): `ImportLeads.pickFile` in TSX, as a narrow spool.
 *
 * `Picker.pickFiles` hands the app the picked file's BYTES (a `File`), never its path, while the import ops
 * (`ImportLeads.inspectFile` / `execute`, and later the `rsale-wa-worker` NDJSON ops, whose request line is capped
 * at 512 KiB) take a local file path. So the picked bytes are staged in one dedicated folder and the path of that
 * copy goes to the importer:
 *
 *   1. the folder is `<dataDir>/import-spool`, the only place `capabilities.fs` lets this code write for imports;
 *   2. only `.xlsx` and `.csv` are accepted, by the extension of the picked name against a fixed list (`.xls` Excel 1997-2003 is rejected with an actionable Vietnamese message);
 *   3. the copy is named `<uuid>.<ext>`: not one character of the picked name reaches the path (no `..`, no
 *      separators, no NUL, no Windows device names), and the extension written is the allow-list's own constant;
 *   4. the size is capped at `MAX_IMPORT_BYTES` (8 MiB). NSH 0.8 `writeFile` takes at most 8 MiB and has no append,
 *      so a bigger file cannot be staged from TSX (it is refused with a sentence, never truncated);
 *   5. `discardImportFile` removes a copy and refuses any path that is not exactly `<spool>/<uuid>.<ext>`;
 *      `sweepImportSpool` removes the leftovers of a crash (call it once at start-up).
 *
 * Every system call comes from `ImportSpoolDeps`, so a test can fake them; the real ones are `realImportDeps()`.
 */
import { Picker } from "nsh";
import { randomUUID } from "crypto";
import fsPromises from "fs/promises";
import { DATA_FOLDER_DENIED, GapError, isFsDenied } from "./gapShims";
import {
  isCrossPlatformAbsolutePath,
  joinCrossPlatform,
  sameNormalizedPath,
  splitParentAndBase,
} from "./userWorkspace";

/** The folder under the data folder that holds the staged copies. */
export const IMPORT_SPOOL_DIRNAME = "import-spool";

/** The only extensions an import takes (`.xls` 1997-2003 was retired in RS-V4 #380). */
export const IMPORT_EXTENSIONS: readonly string[] = ["xlsx", "csv"];

/** The largest file staged. `fs/promises.writeFile` takes up to 8 MiB in NSH 0.8 and cannot append. */
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

/** Message shown when a person selects a legacy `.xls` (Excel 1997-2003) file. */
export const LEGACY_XLS_UNSUPPORTED_MESSAGE =
  "Định dạng .xls cũ (Excel 1997-2003) không còn được hỗ trợ. Vui lòng mở tệp và lưu lại dưới dạng .xlsx hoặc .csv.";

const SPOOL_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(xlsx|csv)$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** What `Picker.pickFiles` answers for one file (the part used here). */
export interface PickedFileLike {
  file: { bytes(): Promise<Uint8Array> } | null;
  name: string;
  size: number;
  status: string;
}

export interface PickFilesRequest {
  multiple: boolean;
  filters: { name: string; extensions: string[] }[];
  maxSize: number;
}

/** The part of `fs/promises` the spool uses. */
export interface SpoolFs {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
}

/** Every system call of the spool. */
export interface ImportSpoolDeps {
  pickFiles(request: PickFilesRequest): Promise<PickedFileLike[]>;
  fs: SpoolFs;
  /** A random v4 UUID, lower case. */
  uuid(): string;
}

/** The real system calls. */
export function realImportDeps(): ImportSpoolDeps {
  return {
    pickFiles: (request) => Picker.pickFiles(request) as unknown as Promise<PickedFileLike[]>,
    fs: {
      mkdir: (path, options) => fsPromises.mkdir(path, options) as Promise<unknown>,
      writeFile: (path, data) => fsPromises.writeFile(path, data) as Promise<void>,
      unlink: (path) => fsPromises.unlink(path) as Promise<void>,
      readdir: async (path) => (await fsPromises.readdir(path)) as string[],
    },
    uuid: () => randomUUID(),
  };
}

/** `<dataDir>/import-spool`. */
export function importSpoolDir(dataDir: string): string {
  return joinCrossPlatform(dataDir, IMPORT_SPOOL_DIRNAME);
}

function failure(e: unknown): unknown {
  return isFsDenied(e) ? new GapError(DATA_FOLDER_DENIED, "the data folder is outside the area the app may read or write") : e;
}

/** The allowed extension of a picked name (lower case, from the list), or `null`. Only the last dot counts. */
export function importExtensionOf(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).trim().toLowerCase();
  return IMPORT_EXTENSIONS.find((allowed) => allowed === ext) ?? null;
}

function isLegacyXlsName(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  return name.slice(dot + 1).trim().toLowerCase() === "xls";
}

/** Whether `path` is exactly one staged copy: absolute, directly inside the spool, named `<uuid>.<ext>`. */
export function isImportSpoolPath(path: string, dataDir: string): boolean {
  if (typeof path !== "string" || !isCrossPlatformAbsolutePath(path)) return false;
  if (path.split(/[/\\]/u).includes("..")) return false;
  const parts = splitParentAndBase(path);
  return parts !== null && sameNormalizedPath(parts.parent, importSpoolDir(dataDir)) && SPOOL_NAME.test(parts.base);
}

const TOO_BIG = "Tệp lớn hơn 8 MiB. Hãy tách tệp thành nhiều phần nhỏ hơn rồi nhập từng phần.";

/** A staged copy: where it is, and the name the person picked (for the screen only, never part of the path). */
export interface StagedImport {
  path: string;
  name: string;
}

/**
 * Shows the system's file dialog, stages the picked file in the spool and resolves the path of the copy, or `null`
 * when the person cancels. Throws `GapError("invalid_request", <Vietnamese sentence>)` for a file that is refused.
 */
export async function pickImportFile(dataDir: string, deps: ImportSpoolDeps = realImportDeps()): Promise<string | null> {
  return (await pickImportFileNamed(dataDir, deps))?.path ?? null;
}

/** `pickImportFile`, plus the picked name, which a screen may show. */
export async function pickImportFileNamed(dataDir: string, deps: ImportSpoolDeps = realImportDeps()): Promise<StagedImport | null> {
  const picked = await deps.pickFiles({
    multiple: false,
    filters: [{ name: "Bảng tính (.xlsx, .csv)", extensions: [...IMPORT_EXTENSIONS] }],
    maxSize: MAX_IMPORT_BYTES,
  });
  const first = picked[0];
  if (first === undefined) return null;

  // A filter is what the dialog offers, not a promise: check what came back.
  if (isLegacyXlsName(first.name)) {
    throw new GapError("invalid_request", LEGACY_XLS_UNSUPPORTED_MESSAGE);
  }
  const ext = importExtensionOf(first.name);
  if (ext === null) throw new GapError("invalid_request", "Chỉ nhận tệp .xlsx hoặc .csv.");
  if (first.status !== "read" || first.file === null || first.size > MAX_IMPORT_BYTES) throw new GapError("invalid_request", TOO_BIG);
  if (first.size <= 0) throw new GapError("invalid_request", "Tệp trống.");

  // The size the dialog reports is not trusted: the bytes decide.
  const bytes = await first.file.bytes();
  if (bytes.length > MAX_IMPORT_BYTES) throw new GapError("invalid_request", TOO_BIG);
  if (bytes.length === 0) throw new GapError("invalid_request", "Tệp trống.");

  const id = deps.uuid();
  if (!UUID.test(id)) throw new GapError("internal", "could not name the staged import file");
  const folder = importSpoolDir(dataDir);
  const path = joinCrossPlatform(folder, `${id}.${ext}`);
  try {
    await deps.fs.mkdir(folder, { recursive: true });
    await deps.fs.writeFile(path, bytes);
  } catch (e) {
    throw failure(e);
  }
  return { path, name: first.name };
}

/**
 * Removes one staged copy. Best effort: resolves `true` when the copy is gone (or was already gone), and `false`
 * for a path that is not a staged copy (nothing is touched) or a failed removal. Never throws.
 */
export async function discardImportFile(path: string | null, dataDir: string, deps: ImportSpoolDeps = realImportDeps()): Promise<boolean> {
  if (path === null || !isImportSpoolPath(path, dataDir)) return false;
  try {
    await deps.fs.unlink(path);
    return true;
  } catch (e) {
    return (e as { code?: unknown } | null)?.code === "ENOENT";
  }
}

/** Removes every staged copy left in the spool (a crash, a closed window). Resolves how many were removed; never throws. */
export async function sweepImportSpool(dataDir: string, deps: ImportSpoolDeps = realImportDeps()): Promise<number> {
  const folder = importSpoolDir(dataDir);
  let names: string[];
  try {
    names = await deps.fs.readdir(folder);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!SPOOL_NAME.test(name)) continue;
    if (await discardImportFile(joinCrossPlatform(folder, name), dataDir, deps)) removed += 1;
  }
  return removed;
}
