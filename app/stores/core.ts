import process from "process";
import { CoreError } from "./coreError";
import { startEngine, stopEngine } from "./engine";
import { connectWorker, disconnectWorker, isWorkerEnabled } from "./workerWire";

/** A cursor page as the core returns it. */
export interface Page<T, C = string> {
  items: T[];
  total: number;
  nextCursor: C | null;
}

/** What the person is asked to do about a failure. */
export type Action = "fix" | "refresh" | "retry";

export interface Failure {
  /** The core error code: invalid_request, not_found, conflict, unavailable, internal. */
  code: string;
  action: Action;
  /** A sentence for the person, never a stack or a SQL fragment. */
  message: string;
}

export interface CoreRuntimeDeps {
  readProcessDataDir?: () => string | undefined;
  connectWorker?: () => Promise<unknown>;
  disconnectWorker?: () => Promise<void>;
  startEngine?: (opts?: { dataDir?: string }) => void;
  stopEngine?: () => Promise<void>;
  isWorkerEnabled?: () => boolean;
}

let started: Promise<void> | null = null;
let customDataDir: string | null = null;
let runtimeDeps: CoreRuntimeDeps = {};

/** Tests only: replace the lifecycle collaborators and reset the start state. */
export function configureCoreRuntime(deps: CoreRuntimeDeps | null): void {
  runtimeDeps = deps ?? {};
  started = null;
  customDataDir = null;
}

/**
 * The folder the core must run on: the data folder NSH grants (`${dataDir}` in `nsh.json`), so the exports and the
 * attachment spool are always inside the `fs` grants, whatever XDG_DATA_HOME or APPDATA say.
 * `undefined` when the host has no data folder.
 */
function nshDataDir(): string | undefined {
  if (runtimeDeps.readProcessDataDir !== undefined) return runtimeDeps.readProcessDataDir();
  const dir = (process as { dataDir?: string | null }).dataDir;
  return typeof dir === "string" && dir !== "" ? dir : undefined;
}

function activeDataDir(): string | undefined {
  return customDataDir ?? nshDataDir();
}

/**
 * Starts the v4 runtime once (`WorkerPool` + `EngineClient`) against the active data directory
 * (`switchDataDir` override or `process.dataDir`), without calling `Host.start`. A failed start can be retried.
 */
export function startCore(): Promise<void> {
  if (started === null) {
    const enabled = (runtimeDeps.isWorkerEnabled ?? isWorkerEnabled)();
    const runConnectWorker = runtimeDeps.connectWorker ?? (() => connectWorker({ dataDir: () => importDataDir() }));
    const runStartEngine = runtimeDeps.startEngine ?? ((opts?: { dataDir?: string }) => startEngine(opts));
    const dataDir = activeDataDir();
    started = Promise.resolve()
      .then(() => {
        if (enabled && dataDir !== undefined) {
          runStartEngine({ dataDir });
        }
      })
      .then(() => runConnectWorker())
      .then(() => undefined)
      .catch((e: unknown) => {
        started = null;
        throw e;
      });
  }
  return started;
}

/** Alias kept for screens and tests expecting `ensureCoreStarted()`. */
export const ensureCoreStarted: () => Promise<void> = startCore;

/** The active data folder (`switchDataDir` override or `process.dataDir`). */
export async function coreDataDir(): Promise<string> {
  await startCore();
  const dir = activeDataDir();
  if (dir === undefined) {
    throw new CoreError("data_folder_denied", "this host has no data directory");
  }
  return dir;
}

/**
 * The folder the import spool lives under (#184). NSH's `fs/promises` grant `${dataDir}/import-spool` is rooted at
 * `process.dataDir`, so that comes first; `coreDataDir()` is the fallback.
 */
export async function importDataDir(): Promise<string> {
  return nshDataDir() ?? coreDataDir();
}

/**
 * Switches the active data directory (used by tests and sandboxes), resetting the memoized startup state and
 * stopping any previously connected worker pool and engine sidecar. Pass `null` to return to `process.dataDir`.
 */
export async function switchDataDir(dir: string | null): Promise<void> {
  const next = dir !== null && dir.trim() !== "" ? dir.trim() : null;
  customDataDir = next;
  started = null;
  const runDisconnect = runtimeDeps.disconnectWorker ?? (() => disconnectWorker());
  const runStopEngine = runtimeDeps.stopEngine ?? (() => stopEngine());
  await runDisconnect().catch(() => undefined);
  await runStopEngine().catch(() => undefined);
}

/** The code of anything thrown: `e.code` for core errors, `internal` for the rest. */
export function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && code !== "" ? code : "internal";
}

/** The sentence for each core error code. The core's own English message is never shown. */
export const MESSAGE_FOR_CODE: Record<string, string> = {
  invalid_request: "Dữ liệu chưa hợp lệ. Kiểm tra lại các ô đã nhập rồi thử lại.",
  not_found: "Mục này không còn nữa, danh sách đã được làm mới.",
  conflict: "Dữ liệu vừa được thay đổi ở nơi khác, đã làm mới.",
  unavailable: "Dịch vụ tạm thời chưa sẵn sàng. Thử lại sau ít giây.",
  internal: "Có lỗi khi xử lý. Thử lại nhé.",
  data_folder_denied: "Thư mục dữ liệu nằm ngoài vùng RustSale được phép đọc hoặc ghi. Khởi động lại ứng dụng; nếu vẫn lỗi, báo bộ phận kỹ thuật.",
};

/**
 * Sorts a thrown error by what the person can do:
 * invalid_request and data_folder_denied are theirs to fix (the toast shows the sentence, no retry), not_found and conflict mean the list is out of date (refresh it),
 * and everything else (internal, unavailable, unknown) is retried. `say` replaces the sentence of a
 * code for one action (for example, a send that has no connected channel).
 */
export function failure(e: unknown, say: Partial<Record<string, string>> = {}): Failure {
  const code = codeOf(e);
  const message = say[code] ?? MESSAGE_FOR_CODE[code] ?? MESSAGE_FOR_CODE.internal;
  // data_folder_denied is the same every time (the data folder is outside the `fs` grants): no retry button, the message says what to do.
  if (code === "invalid_request" || code === "data_folder_denied") return { code, action: "fix", message };
  if (code === "not_found" || code === "conflict") return { code, action: "refresh", message };
  return { code, action: "retry", message };
}
