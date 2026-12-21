/**
 * RS #499 (M4): reactive store for the pure-Rul `rsale-tg-worker` sidecar.
 *
 * Mirrors `app/stores/zaloWorker.ts` while reusing `ZaloWorkerClient`'s tested supervisor, NDJSON framing,
 * and `emitCoreEvent` push forwarding so both login events (`telegram-qr-code`, `telegram-code-sent`,
 * `telegram-password-needed`, `telegram-login-success`, `telegram-login-error`, `telegram-flood-wait`) and
 * realtime sync events (`conversation-message-delta`, `conversation-invalidated`) reach all screens automatically.
 *
 * Auto-started best-effort on desktop boot (`startCore()`) when at least one enabled Telegram account exists in DB;
 * otherwise lazy-started on first Telegram op, failing closed immediately with a clear Vietnamese diagnostic when
 * `/opt/rsale/rsale-tg-worker` is not installed yet.
 */
import process from "process";
import { signal } from "nsh";
import {
  TELEGRAM_WORKER_MISSING_VI,
  TELEGRAM_WORKER_UNAVAILABLE_VI,
  isMissingTelegramWorkerText,
  resolveTelegramWorkerCommand,
} from "../telegram/locate";
import {
  ZaloWorkerClient,
  type ZaloWorkerClientOptions,
  type ZaloWorkerEvent,
  type ZaloWorkerState,
} from "../zalo";
import { registerDaemonStateSync } from "./daemon";

export type TelegramWorkerState = ZaloWorkerState;
export type TelegramWorkerEvent = ZaloWorkerEvent;

export interface TelegramWorkerClientOptions extends ZaloWorkerClientOptions {
  /** Optional env map (tests/harnesses); non-test app code never reads `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface StartTelegramWorkerOptions extends Partial<TelegramWorkerClientOptions> {
  /**
   * Best-effort background boot (`startCore()`): when `/opt/rsale/rsale-tg-worker` is not installed yet (`ENOENT`),
   * stay quietly `"stopped"` with no boot error banner or throw. Explicit user actions (login / media download) still
   * surface `TELEGRAM_WORKER_MISSING_VI` immediately.
   */
  bestEffort?: boolean;
}

export const telegramWorkerState = signal<TelegramWorkerState>("stopped");
export const telegramWorkerRestarts = signal(0);
/** Last non-sensitive problem (missing binary, dead process). `null` while healthy. */
export const telegramWorkerProblem = signal<string | null>(null);
/** `true` when `dead` is permanent (missing binary, fatal exit code, explicit stop). */
export const telegramWorkerPermanent = signal(false);

let client: ZaloWorkerClient | null = null;
let defaultDataDir: string | null = null;
let customFactory: ((opts: TelegramWorkerClientOptions) => ZaloWorkerClient) | null = null;
let bestEffortBoot = false;

/** Sets the fallback data directory used when `rsale-tg-worker` lazily starts on first op. */
export function setTelegramWorkerDataDir(dir: string | null): void {
  defaultDataDir = dir !== null && dir.trim() !== "" ? dir.trim() : null;
}

/** Tests only: build the Telegram worker client with a fake child process. Resets any existing client. */
export function useTelegramWorkerFactory(
  f: ((opts: TelegramWorkerClientOptions) => ZaloWorkerClient) | null,
): void {
  customFactory = f;
  client = null;
  bestEffortBoot = false;
  telegramWorkerState.set("stopped");
  telegramWorkerRestarts.set(0);
  telegramWorkerProblem.set(null);
  telegramWorkerPermanent.set(false);
}

/** True while a test has installed a custom factory via `useTelegramWorkerFactory`. */
export function hasTelegramWorkerFactoryOverride(): boolean {
  return customFactory !== null;
}

registerDaemonStateSync((snap) => {
  if (hasTelegramWorkerFactoryOverride()) return;
  telegramWorkerRestarts.set(snap.restarts);
  if (snap.state === "running" || snap.callerActive) {
    telegramWorkerState.set(snap.channels.tg);
    telegramWorkerPermanent.set(false);
    if (snap.channels.tg === "running" || snap.channels.tg === "stopped") {
      telegramWorkerProblem.set(null);
    } else if (snap.problem !== null) {
      telegramWorkerProblem.set(snap.problem);
    }
    return;
  }
  if (snap.state === "stopped") {
    telegramWorkerState.set("stopped");
    telegramWorkerPermanent.set(false);
    telegramWorkerProblem.set(null);
    return;
  }
  if (snap.state === "dead") {
    telegramWorkerState.set("dead");
    telegramWorkerPermanent.set(snap.permanent);
    telegramWorkerProblem.set(snap.problem);
    return;
  }
  if (snap.state === "backoff") {
    telegramWorkerState.set("backoff");
    telegramWorkerPermanent.set(false);
    return;
  }
  if (snap.state === "stopping") {
    if (telegramWorkerState() !== "stopped") telegramWorkerState.set("stopping");
    return;
  }
  if (telegramWorkerState() === "dead" || telegramWorkerState() === "backoff") {
    telegramWorkerState.set("starting");
  }
});

function resetQuietly(c: ZaloWorkerClient | null): void {
  if (c === null || client === c) client = null;
  bestEffortBoot = false;
  telegramWorkerState.set("stopped");
  telegramWorkerRestarts.set(0);
  telegramWorkerProblem.set(null);
  telegramWorkerPermanent.set(false);
}

function sync(c: ZaloWorkerClient, e: TelegramWorkerEvent | null): void {
  if (bestEffortBoot && e?.type === "dead" && isMissingTelegramWorkerText(e.reason)) {
    resetQuietly(c);
    return;
  }
  if (e?.type === "ready") bestEffortBoot = false;
  telegramWorkerState.set(c.state);
  telegramWorkerRestarts.set(c.restarts);
  telegramWorkerPermanent.set(c.deadIsPermanent);
  if (e?.type === "dead") telegramWorkerProblem.set(e.reason);
  else if (e?.type === "ready") telegramWorkerProblem.set(null);
}

/** Returns (or lazily builds) the app's single Telegram `ZaloWorkerClient` pointing at `rsale-tg-worker`. */
export function telegramWorkerClient(opts: Partial<TelegramWorkerClientOptions> = {}): ZaloWorkerClient {
  if (client !== null) return client;
  const dataDir = opts.dataDir ?? defaultDataDir ?? process.dataDir;
  if (dataDir === null || dataDir === undefined) {
    throw new Error("this host has no data directory, so the telegram worker cannot start");
  }
  const platform = opts.platform ?? "linux";
  const resolvedCommand = resolveTelegramWorkerCommand(opts.command, platform, opts.env);
  const make = customFactory ?? ((o: TelegramWorkerClientOptions) => new ZaloWorkerClient(o));
  const c: ZaloWorkerClient = make({
    maxRestarts: 2,
    autoRecover: false,
    ...opts,
    dataDir,
    command: resolvedCommand,
    onEvent: (e) => {
      sync(c, e);
      opts.onEvent?.(e);
    },
  });
  client = c;
  return c;
}

/** Starts `rsale-tg-worker`; missing binary or bad path is captured in `telegramWorkerProblem`, never thrown. */
export function startTelegramWorker(opts: StartTelegramWorkerOptions = {}): void {
  const { bestEffort = false, ...clientOpts } = opts;
  if (bestEffort) {
    if (client !== null && (client.state === "running" || client.state === "starting")) return;
    if (client === null) bestEffortBoot = true;
  } else {
    bestEffortBoot = false;
  }
  try {
    const c = telegramWorkerClient(clientOpts);
    c.start();
    if (bestEffort && c.state === "dead") {
      const prob = telegramWorkerProblem();
      if (prob === null || isMissingTelegramWorkerText(prob)) {
        resetQuietly(c);
        return;
      }
    }
    sync(c, null);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (bestEffort) {
      resetQuietly(null);
      return;
    }
    telegramWorkerState.set("dead");
    telegramWorkerPermanent.set(true);
    telegramWorkerProblem.set(msg);
  }
}

/** Stops `rsale-tg-worker` cleanly and resets the handle so a later start creates a fresh client. */
export async function stopTelegramWorker(): Promise<void> {
  bestEffortBoot = false;
  if (client === null) return;
  const c = client;
  client = null;
  const stopped = c.stop();
  sync(c, null);
  await stopped;
  sync(c, null);
}

/** One clear Vietnamese sentence for the UI when the Telegram worker is unhealthy, or `null` when idle/healthy. */
export function telegramWorkerNotice(
  s: TelegramWorkerState,
  permanent: boolean,
  problem: string | null = telegramWorkerProblem(),
): string | null {
  if (s === "backoff") return "Kết nối tiến trình Telegram bị gián đoạn, RSale đang tự thử lại…";
  if (s === "dead") {
    if (problem !== null && isMissingTelegramWorkerText(problem)) return TELEGRAM_WORKER_MISSING_VI;
    return permanent
      ? "Tiến trình Telegram (rsale-tg-worker) chưa chạy được. Kiểm tra xem gói RSale đã cài đủ hoặc có cửa sổ RSale khác đang mở không."
      : TELEGRAM_WORKER_UNAVAILABLE_VI;
  }
  return null;
}
