import process from "process";
import { Host } from "rustsale/native";
import { connectRulCore } from "./rulPort";
import { connectWorker } from "./workerWire";

/** A cursor page as the native module returns it. */
export interface Page<T, C = string> {
  items: T[];
  total: number;
  nextCursor: C | null;
}

/** What the person is asked to do about a failure. */
export type Action = "fix" | "refresh" | "retry";

export interface Failure {
  /** The native error code: invalid_request, not_found, conflict, unavailable, internal. */
  code: string;
  action: Action;
  /** A sentence for the person, never a stack or a SQL fragment. */
  message: string;
}

let started: Promise<void> | null = null;

/**
 * The folder the core must run on: the data folder NSH grants (`${dataDir}` in `nsh.json`), so the exports and the
 * attachment spool the core writes are always inside the `fs` grants, whatever XDG_DATA_HOME or APPDATA say.
 * `undefined` when the host has no data folder (the core then picks its own default).
 */
function nshDataDir(): string | undefined {
  const dir = (process as { dataDir?: string | null }).dataDir;
  return typeof dir === "string" && dir !== "" ? dir : undefined;
}

/**
 * Starts the native core once, on the NSH data folder (unless a test started it on another folder first:
 * `Host.start` answers the same for every later call). A failed start can be tried again.
 */
export function startCore(): Promise<void> {
  if (started === null) {
    started = Host.start(nshDataDir())
      .then(() => {
        // RS-V4 #135: a no-op while RUL_PARITY is empty; never blocks or fails the start.
        void connectRulCore();
      })
      // RS-V4 W1-wire: the worker takes over the W1 commands it can answer; a failed start changes nothing.
      .then(() => connectWorker())
      .then(() => undefined)
      .catch((e: unknown) => {
        started = null;
        throw e;
      });
  }
  return started;
}

/** The data folder the core runs on (`Host.start` answers the same for every call after the first). */
export async function coreDataDir(): Promise<string> {
  await startCore();
  return ((await Host.start(nshDataDir())) as { dataDir: string }).dataDir;
}

/**
 * The folder the import spool lives under (#184). NSH's `fs/promises` grant `${dataDir}/import-spool` is always rooted at
 * `process.dataDir`, so that comes first; `coreDataDir()` is only the fallback for a host with no `process.dataDir`
 * (in a multi-file `nsh test` the native core may be pinned to another folder by an earlier `Host.start`).
 */
export async function importDataDir(): Promise<string> {
  return nshDataDir() ?? coreDataDir();
}

/** The code of anything thrown: `e.code` for native errors, `internal` for the rest. */
export function codeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && code !== "" ? code : "internal";
}

/** The sentence for each native code. The core's own English message is never shown. */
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
