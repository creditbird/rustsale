import process from "process";
import { ConversationNetwork, Conversations } from "./coreBridge";
import { CoreError } from "./coreError";
import {
  hasDesktopDaemonCallerOverride,
  hasDesktopDaemonFactoryOverride,
  isDesktopDaemonManaged,
  setDesktopDaemonDataDir,
  startDesktopDaemon,
  stopDesktopDaemon,
} from "./daemon";
import { hasEngineFactoryOverride, startEngine, stopEngine } from "./engine";
import { setRulSidecarDataDir, stopAllRulSidecars } from "./rulSidecars";
import {
  hasTelegramWorkerFactoryOverride,
  setTelegramWorkerDataDir,
  startTelegramWorker,
  stopTelegramWorker,
} from "./telegramWorker";
import { connectWorker, disconnectWorker, isWorkerEnabled } from "./workerWire";
import { hasZaloWorkerFactoryOverride, startZaloWorker, stopZaloWorker } from "./zaloWorker";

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
  startDaemon?: (opts?: { dataDir?: string }) => void;
  stopDaemon?: () => Promise<void>;
  startEngine?: (opts?: { dataDir?: string }) => void;
  stopEngine?: () => Promise<void>;
  startZaloWorker?: (opts?: { dataDir?: string }) => void;
  stopZaloWorker?: () => Promise<void>;
  startTelegramWorker?: (opts?: { dataDir?: string }) => void;
  stopTelegramWorker?: () => Promise<void>;
  startRulSidecars?: (opts?: { dataDir?: string }) => void;
  stopRulSidecars?: () => Promise<void>;
  hasEnabledWhatsappAccount?: () => Promise<boolean>;
  hasEnabledTelegramAccount?: () => Promise<boolean>;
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
  setDesktopDaemonDataDir(null);
  setRulSidecarDataDir(null);
  setTelegramWorkerDataDir(null);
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

function isWhatsappAccountEnabled(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (r.enabled !== undefined && r.enabled !== null) {
    return r.enabled === true || r.enabled === 1;
  }
  if (r.is_enabled !== undefined && r.is_enabled !== null) {
    return r.is_enabled === true || r.is_enabled === 1;
  }
  if (typeof r.status === "string") {
    const s = r.status.trim().toLowerCase();
    if (s === "disabled" || s === "disconnected" || s === "deleted" || s === "revoked") return false;
  }
  return typeof r.id === "number" ? r.id > 0 : true;
}

async function hasEnabledWhatsappAccountFromWorker(): Promise<boolean> {
  try {
    const rows = await ConversationNetwork.whatsappAccounts();
    return Array.isArray(rows) && rows.some(isWhatsappAccountEnabled);
  } catch {
    return false;
  }
}

export function isTelegramAccountEnabled(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  const ch = typeof r.channel === "string" ? r.channel.trim().toLowerCase() : "";
  if (ch !== "telegram" && ch !== "tg") return false;
  if (r.enabled !== undefined && r.enabled !== null) {
    return r.enabled === true || r.enabled === 1;
  }
  if (r.is_enabled !== undefined && r.is_enabled !== null) {
    return r.is_enabled === true || r.is_enabled === 1;
  }
  const rawStatus =
    typeof r.status === "string"
      ? r.status
      : typeof r.connectionStatus === "string"
        ? r.connectionStatus
        : typeof r.connection_status === "string"
          ? r.connection_status
          : null;
  if (rawStatus !== null) {
    const s = rawStatus.trim().toLowerCase();
    if (s === "disabled" || s === "disconnected" || s === "deleted" || s === "revoked") return false;
  }
  return typeof r.id === "number" ? r.id > 0 : true;
}

async function hasEnabledTelegramAccountFromWorker(): Promise<boolean> {
  try {
    const rows = await Conversations.directChatAccounts();
    return Array.isArray(rows) && rows.some(isTelegramAccountEnabled);
  } catch {
    return false;
  }
}

/**
 * Starts the v4 runtime once (`WorkerPool` + unified single-owner `rsale-daemon --desktop` in production, or
 * legacy direct channel workers when explicit legacy test hooks/factories are injected) against the active data
 * directory (`switchDataDir` override or `process.dataDir`), without calling `Host.start`. Pure-Rul sidecars
 * (`license`, `util`, `scraper`, `media`) stay lazy-started on first op (#392). A failed start can be retried.
 */
export function startCore(): Promise<void> {
  if (started === null) {
    const enabled = (runtimeDeps.isWorkerEnabled ?? isWorkerEnabled)();
    const runConnectWorker = runtimeDeps.connectWorker ?? (() => connectWorker({ dataDir: () => importDataDir() }));
    const hasLegacyWorkerHooks =
      runtimeDeps.startEngine !== undefined ||
      runtimeDeps.startZaloWorker !== undefined ||
      runtimeDeps.startTelegramWorker !== undefined ||
      runtimeDeps.hasEnabledWhatsappAccount !== undefined ||
      runtimeDeps.hasEnabledTelegramAccount !== undefined ||
      hasEngineFactoryOverride() ||
      hasZaloWorkerFactoryOverride() ||
      hasTelegramWorkerFactoryOverride();
    const useDaemonMode =
      runtimeDeps.startDaemon !== undefined ||
      hasDesktopDaemonFactoryOverride() ||
      hasDesktopDaemonCallerOverride() ||
      !hasLegacyWorkerHooks;
    const runStartDaemon = runtimeDeps.startDaemon ?? ((opts?: { dataDir?: string }) => startDesktopDaemon(opts));
    const legacyEagerEngine =
      !useDaemonMode &&
      runtimeDeps.startEngine !== undefined &&
      runtimeDeps.hasEnabledWhatsappAccount === undefined;
    const skipAutoTelegramInLegacyHarness =
      legacyEagerEngine &&
      runtimeDeps.startTelegramWorker === undefined &&
      runtimeDeps.hasEnabledTelegramAccount === undefined;
    const runStartEngine = runtimeDeps.startEngine ?? ((opts?: { dataDir?: string }) => startEngine(opts));
    const checkEnabledWhatsapp = runtimeDeps.hasEnabledWhatsappAccount ?? hasEnabledWhatsappAccountFromWorker;
    const runStartTelegramWorker =
      runtimeDeps.startTelegramWorker ??
      ((opts?: { dataDir?: string }) => startTelegramWorker({ ...opts, bestEffort: true }));
    const checkEnabledTelegram = runtimeDeps.hasEnabledTelegramAccount ?? hasEnabledTelegramAccountFromWorker;
    // Start `rsale-zalo-worker` directly only in legacy test/harness overrides; production uses `rsale-daemon --desktop`.
    // The 4 pure-Rul sidecars (`license`/`util`/`scraper`/`media`) stay lazy-started on demand (#392).
    const runStartZaloWorker =
      runtimeDeps.startZaloWorker ??
      (!useDaemonMode && Object.keys(runtimeDeps).length === 0
        ? ((opts?: { dataDir?: string }) => startZaloWorker(opts))
        : undefined);
    const runStartRulSidecars = runtimeDeps.startRulSidecars;
    const dataDir = activeDataDir();
    setDesktopDaemonDataDir(dataDir ?? null);
    setRulSidecarDataDir(dataDir ?? null);
    setTelegramWorkerDataDir(dataDir ?? null);
    const boot = Promise.resolve()
      .then(() => {
        if (enabled && dataDir !== undefined && legacyEagerEngine) {
          runStartEngine({ dataDir });
        }
      })
      .then(() => runConnectWorker())
      .then(async () => {
        if (!enabled || dataDir === undefined || started !== boot) return;
        if (useDaemonMode) {
          // RS #536: unified single-owner `rsale-daemon --desktop` owns WA, Zalo, TG workers + Local API :8787.
          // Started strictly AFTER `connectWorker()` finishes initializing `rustsale.db` (#392 B1).
          runStartDaemon({ dataDir });
          runStartRulSidecars?.({ dataDir });
          return;
        }
        // Legacy test/harness compatibility path (when explicit legacy worker hooks/factories are injected).
        runStartZaloWorker?.({ dataDir });
        runStartRulSidecars?.({ dataDir });
        if (!legacyEagerEngine) {
          const hasWa = await checkEnabledWhatsapp().catch(() => false);
          if (hasWa && started === boot) {
            runStartEngine({ dataDir });
          }
        }
        // RS #499 (M4): auto-start `rsale-tg-worker` best-effort when at least one enabled Telegram account exists
        // so realtime `conversation-message-delta` / `conversation-invalidated` sync runs without blocking boot.
        if (!skipAutoTelegramInLegacyHarness) {
          const hasTg = await checkEnabledTelegram().catch(() => false);
          if (hasTg && started === boot) {
            try {
              runStartTelegramWorker({ dataDir });
            } catch {
              // Best-effort: missing binary or spawn failure never blocks or fails desktop boot.
            }
          }
        }
      })
      .then(() => undefined)
      .catch((e: unknown) => {
        if (started === boot) started = null;
        throw e;
      });
    started = boot;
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
  setDesktopDaemonDataDir(next);
  setRulSidecarDataDir(next);
  setTelegramWorkerDataDir(next);
  const daemonManaged = isDesktopDaemonManaged();
  const runDisconnect = runtimeDeps.disconnectWorker ?? (() => disconnectWorker());
  const runStopDaemon = runtimeDeps.stopDaemon ?? (() => stopDesktopDaemon());
  const runStopEngine =
    runtimeDeps.stopEngine ?? (!daemonManaged || hasEngineFactoryOverride() ? (() => stopEngine()) : undefined);
  const runStopZaloWorker =
    runtimeDeps.stopZaloWorker ?? (!daemonManaged || hasZaloWorkerFactoryOverride() ? (() => stopZaloWorker()) : undefined);
  const runStopTelegramWorker =
    runtimeDeps.stopTelegramWorker ??
    (!daemonManaged || hasTelegramWorkerFactoryOverride() ? (() => stopTelegramWorker()) : undefined);
  const runStopRulSidecars = runtimeDeps.stopRulSidecars ?? (() => stopAllRulSidecars());
  await runDisconnect().catch(() => undefined);
  await runStopDaemon().catch(() => undefined);
  await runStopEngine?.().catch(() => undefined);
  await runStopZaloWorker?.().catch(() => undefined);
  await runStopTelegramWorker?.().catch(() => undefined);
  await runStopRulSidecars().catch(() => undefined);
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
  conflict: "Trạng thái tác vụ vừa thay đổi. Đã cập nhật lại danh sách.",
  unavailable: "Dịch vụ tạm thời chưa sẵn sàng. Thử lại sau ít giây.",
  internal: "Có lỗi khi xử lý. Thử lại nhé.",
  data_folder_denied: "Thư mục dữ liệu nằm ngoài vùng RSale được phép đọc hoặc ghi. Khởi động lại ứng dụng; nếu vẫn lỗi, báo bộ phận kỹ thuật.",
  // Conversation engine codes (`-300..-329`, see `engineBridge.ts`): what happened and what to do about it.
  capability_denied: "Kênh này không cho phép thao tác đó. Kiểm tra quyền của tài khoản trên kênh rồi thử lại.",
  account_disconnected: "Tài khoản kênh chưa kết nối. Vào Cài đặt để kết nối lại rồi thử lại.",
  stage_expired: "Tệp đính kèm đã hết hạn lưu tạm. Chọn lại tệp rồi gửi lại.",
  stage_already_claimed: "Tệp đính kèm này đã được dùng cho một tin khác. Chọn lại tệp rồi gửi lại.",
  file_too_large: "Tệp quá lớn so với giới hạn của kênh. Chọn tệp nhỏ hơn rồi thử lại.",
  unsupported_media: "Kênh này chưa hỗ trợ loại tệp đó. Chọn ảnh, video hoặc tệp khác.",
  quote_not_ready: "Tin được trích dẫn chưa đồng bộ xong. Chờ ít giây rồi trả lời lại.",
  provider_auth: "Phiên đăng nhập của kênh đã hết hạn. Vào Cài đặt đăng nhập lại kênh rồi thử lại.",
  provider_rate_limited: "Kênh đang giới hạn tần suất gửi. Chờ ít phút rồi thử lại.",
  delivery_unknown: "Chưa rõ tin đã tới người nhận hay chưa. Xem lại cuộc trò chuyện trước khi gửi lại để tránh gửi trùng.",
  recall_not_allowed: "Không thu hồi được tin này (quá thời hạn hoặc không phải tin của bạn).",
  media_metadata_unavailable: "Chưa đọc được thông tin tệp từ kênh. Thử lại sau ít giây.",
  provider_failure: "Kênh báo lỗi khi xử lý yêu cầu. Thử lại sau ít phút.",
  reaction_not_supported: "Kênh này không hỗ trợ thả cảm xúc cho tin nhắn.",
  reaction_removal_not_verified: "Chưa xác nhận được việc gỡ cảm xúc trên kênh. Xem lại tin nhắn rồi thử lại.",
  reaction_delivery_unknown: "Chưa rõ cảm xúc đã được gửi tới kênh hay chưa. Xem lại tin nhắn trước khi thử lại.",
  forward_not_supported: "Kênh này không hỗ trợ chuyển tiếp tin nhắn.",
  forward_source_missing_provider_ids: "Tin gốc không có nội dung và chưa có mã trên kênh nên chưa chuyển tiếp được. Đồng bộ hội thoại rồi thử lại.",
  forward_source_unsupported: "Loại tin này chưa chuyển tiếp được. Hiện chuyển được tin chữ, ảnh và tệp.",
  forward_media_unavailable: "Không lấy được ảnh hoặc tệp gốc (liên kết đã hết hạn hoặc tệp không còn). Mở lại hội thoại gốc để tải lại rồi chuyển tiếp.",
  forward_target_account_mismatch: "Nơi nhận phải dùng cùng tài khoản kênh với tin gốc. Chọn lại nơi nhận.",
  forward_target_limit_exceeded: "Chọn quá số nơi nhận cho phép trong một lần chuyển tiếp. Bớt người nhận rồi thử lại.",
  forward_delivery_unknown: "Chưa rõ tin chuyển tiếp đã tới nơi nhận hay chưa. Xem lại các cuộc trò chuyện trước khi chuyển lại.",
  template_limit_exceeded: "Đã đủ số mẫu tin nhắn tối đa. Xoá bớt mẫu không dùng rồi thêm lại.",
  template_shortcut_conflict: "Phím tắt này đã có mẫu khác dùng. Đặt phím tắt khác.",
  invalid_mention_range: "Vị trí nhắc tên (@) không khớp nội dung tin. Gõ lại tên cần nhắc.",
  mention_participant_not_found: "Người được nhắc tên không còn trong nhóm. Chọn lại thành viên.",
  mention_direct_conversation_unsupported: "Chỉ nhắc tên (@) được trong nhóm, không dùng được ở trò chuyện riêng.",
};

/** Codes the person can fix (or must check first): no Retry button, the sentence says what to do. */
const FIX_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "data_folder_denied",
  "capability_denied",
  "account_disconnected",
  "file_too_large",
  "unsupported_media",
  "provider_auth",
  "delivery_unknown", // a retry would send twice
  "recall_not_allowed",
  "reaction_not_supported",
  "reaction_delivery_unknown",
  "forward_not_supported",
  "forward_source_missing_provider_ids",
  "forward_source_unsupported",
  "forward_media_unavailable",
  "forward_target_account_mismatch",
  "forward_target_limit_exceeded",
  "forward_delivery_unknown", // a retry would forward twice
  "template_limit_exceeded",
  "template_shortcut_conflict",
  "invalid_mention_range",
  "mention_participant_not_found",
  "mention_direct_conversation_unsupported",
]);

/** The list or the staged file is out of date: the screen refreshes it. */
const REFRESH_CODES: ReadonlySet<string> = new Set(["not_found", "conflict", "stage_expired", "stage_already_claimed"]);

/**
 * Sorts a thrown error by what the person can do:
 * `FIX_CODES` are theirs to fix (the toast shows the sentence, no retry), `REFRESH_CODES` mean what is on screen is out of date (refresh it),
 * and everything else (internal, unavailable, rate limited, provider failure, unknown) is retried. `say` replaces the sentence of a
 * code for one action (for example, a send that has no connected channel).
 */
export function failure(e: unknown, say: Partial<Record<string, string>> = {}): Failure {
  const code = codeOf(e);
  // A refusal written for the person (a `GapError` flagged `userMessage`, e.g. "Tệp \"a.zip\" lớn hơn 8 MiB") keeps its own
  // Vietnamese sentence instead of collapsing into the generic one of its code.
  const own = (e as { userMessage?: unknown; message?: unknown } | null);
  const sentence = own?.userMessage === true && typeof own.message === "string" && own.message.trim() !== "" ? own.message : undefined;
  const message = sentence ?? say[code] ?? MESSAGE_FOR_CODE[code] ?? MESSAGE_FOR_CODE.internal;
  if (FIX_CODES.has(code)) return { code, action: "fix", message };
  if (REFRESH_CODES.has(code)) return { code, action: "refresh", message };
  return { code, action: "retry", message };
}
