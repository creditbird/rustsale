/**
 * RS-V4 #370 (M4-UI): reactive store for the pure-Rul `rustsale-zalo-worker` sidecar.
 * Mirrors `app/stores/engine.ts` cleanly: single `ZaloWorkerClient` per app process, signals for
 * state/restarts/problem, and `useZaloWorkerFactory` test hook.
 */
import process from "process";
import { signal } from "nsh";
import {
  ZaloWorkerClient,
  type ZaloWorkerClientOptions,
  type ZaloWorkerEvent,
  type ZaloWorkerState,
} from "../zalo";

export const zaloWorkerState = signal<ZaloWorkerState>("stopped");
export const zaloWorkerRestarts = signal(0);
/** The last problem worth telling the user (missing binary, dead process). `null` while healthy. */
export const zaloWorkerProblem = signal<string | null>(null);

/** RS #424: the last non-sensitive diagnostic (error codes / phase / exit code / signal only). Never message text or secrets. */
/** `true` while `dead` is final (fatal exit code, missing binary, explicit stop): no automatic recovery is coming. */
export const zaloWorkerPermanent = signal(false);
export const zaloWorkerDiagnostic = signal<string | null>(null);
/** RS #432: ring of the last 20 safe diagnostics (incl. `zw diag <code> <value>`), oldest first. Same safety rules as above. */
export const zaloWorkerDiagnostics = signal<string[]>([]);

let client: ZaloWorkerClient | null = null;
let customFactory: ((opts: ZaloWorkerClientOptions) => ZaloWorkerClient) | null = null;

/** Tests only: build the client with a fake child process. Resets any previously created client. */
export function useZaloWorkerFactory(f: ((opts: ZaloWorkerClientOptions) => ZaloWorkerClient) | null): void {
  customFactory = f;
  client = null;
  zaloWorkerState.set("stopped");
  zaloWorkerRestarts.set(0);
  zaloWorkerProblem.set(null);
  zaloWorkerDiagnostic.set(null);
  zaloWorkerDiagnostics.set([]);
  zaloWorkerPermanent.set(false);
}

/** True while a test has installed a custom `ZaloWorkerClient` factory via `useZaloWorkerFactory`. */
export function hasZaloWorkerFactoryOverride(): boolean {
  return customFactory !== null;
}

function sync(c: ZaloWorkerClient, e: ZaloWorkerEvent | null): void {
  zaloWorkerState.set(c.state);
  zaloWorkerRestarts.set(c.restarts);
  zaloWorkerPermanent.set(c.deadIsPermanent);
  if (e?.type === "dead") zaloWorkerProblem.set(e.reason);
  else if (e?.type === "ready") zaloWorkerProblem.set(null);
  else if (e?.type === "diag") {
    zaloWorkerDiagnostic.set(`${e.source}: ${e.detail}`);
    zaloWorkerDiagnostics.set(c.diagnostics);
  }
}

/** Returns (or lazily builds) the app's single `ZaloWorkerClient`. */
export function zaloWorkerClient(opts: Partial<ZaloWorkerClientOptions> = {}): ZaloWorkerClient {
  if (client !== null) return client;
  const dataDir = opts.dataDir ?? process.dataDir;
  if (dataDir === null || dataDir === undefined) {
    throw new Error("this host has no data directory, so the zalo worker cannot start");
  }
  const make = customFactory ?? ((o: ZaloWorkerClientOptions) => new ZaloWorkerClient(o));
  const c: ZaloWorkerClient = make({
    ...opts,
    dataDir,
    onEvent: (e) => {
      sync(c, e);
      opts.onEvent?.(e);
    },
  });
  client = c;
  return c;
}

/** Starts `rustsale-zalo-worker`; missing binary or bad path is captured in `zaloWorkerProblem`, never thrown. */
export function startZaloWorker(opts: Partial<ZaloWorkerClientOptions> = {}): void {
  try {
    const c = zaloWorkerClient(opts);
    c.start();
    sync(c, null);
  } catch (e) {
    zaloWorkerState.set("dead");
    zaloWorkerProblem.set(e instanceof Error ? e.message : String(e));
  }
}

/**
 * RS #424: called when the user opens Hội thoại or Cài đặt. A worker that died of a transient failure is revived
 * (never after fatal exit 75/64/78 or an explicit stop); a running one gets a liveness ping. Cheap and never throws.
 * Returns `true` when it did something.
 */
export function recoverZaloWorkerOnScreenOpen(): boolean {
  if (client === null) return false;
  try {
    const did = client.nudge();
    sync(client, null);
    return did;
  } catch {
    return false;
  }
}

/** Stops `rustsale-zalo-worker` cleanly and waits for exit. */
export async function stopZaloWorker(): Promise<void> {
  if (client === null) return;
  const c = client;
  const stopped = c.stop();
  sync(c, null);
  await stopped;
  sync(c, null);
}

export function zaloWorkerCanStart(s: ZaloWorkerState): boolean {
  return s === "stopped" || s === "dead";
}

export function zaloWorkerCanStop(s: ZaloWorkerState): boolean {
  return s === "starting" || s === "running" || s === "backoff";
}

export function zaloWorkerStateLabel(s: ZaloWorkerState): string {
  switch (s) {
    case "stopped": return "Đã dừng";
    case "starting": return "Đang khởi động…";
    case "running": return "Đang chạy";
    case "backoff": return "Gặp lỗi, đang khởi động lại…";
    case "stopping": return "Đang dừng…";
    case "dead": return "Không chạy được";
  }
}

/**
 * RS #424: one natural Vietnamese line for the screens, or `null` while healthy (so nothing flickers in and out).
 * `backoff` and a recovering `dead` say RSale is retrying; a permanent `dead` says what the user can do.
 */
export function zaloWorkerNotice(s: ZaloWorkerState, permanent: boolean): string | null {
  if (s === "backoff") return "Kết nối Zalo bị gián đoạn, RSale đang tự kết nối lại…";
  if (s === "dead") {
    return permanent
      ? "Zalo chưa chạy được. Hãy đóng cửa sổ RSale khác đang mở (nếu có) rồi mở lại ứng dụng."
      : "Zalo tạm thời không chạy được, RSale sẽ tự thử lại sau ít phút.";
  }
  return null;
}
