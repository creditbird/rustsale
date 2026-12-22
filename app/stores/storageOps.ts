/**
 * RS Epic #561 / Subtask P2 #564: Storage Management RPC client, types, formatting, and pure UI helpers.
 *
 * All three ops (`storage.summary`, `storage.clearCache`, `storage.setLimit`) run on `rsale-daemon`
 * (`target: "daemon"`) via `callDesktopDaemon`, wired into `coreBridge.Settings` through `workerWire.ts`.
 * Pure leaf-level helpers stay side-effect free so unit and headless UI tests can run without spawning a daemon.
 */
import { WorkerError } from "../worker/errors";
import { CoreError, asCoreError, isTransientLock } from "./coreError";
import type { CrmHandler } from "./crmWorker";
import { callDesktopDaemon, type DesktopDaemonCall } from "./daemon";

export interface StorageCategoryStats {
  bytes: number;
  fileCount: number;
}

export interface StorageMediaStats extends StorageCategoryStats {
  /** Bytes inside attachments-spool that can be safely re-downloaded (never staged/local-only). */
  redownloadableBytes: number;
  redownloadableCount: number;
}

export interface StorageSummary {
  totalBytes: number;
  /** Sum of safely cleanable bytes across thumbs + openCache + inactive scraperProfiles + redownloadableMedia + oldLogs. */
  reclaimableBytes: number;
  /** Current LRU media cache cap in bytes from app_metadata['storage.media_cache_limit_bytes']. Default 1073741824 (1 GiB). 0 = unlimited. */
  mediaCacheLimitBytes: number;
  categories: {
    /** rustsale.db + -wal + -shm + administrative-catalog/ + whatsapp-sessions/ + telegram-sessions/ */
    database: StorageCategoryStats;
    /** attachments-spool/ (+ attachment-spool/) */
    media: StorageMediaStats;
    /** thumbs/ */
    thumbs: StorageCategoryStats;
    /** google-maps-profiles/ */
    scraperProfiles: StorageCategoryStats;
    /** open-cache/ + exports/ + logs/ + *.pre-*.bak */
    otherCache: StorageCategoryStats;
  };
  breakdown: {
    openCacheBytes: number;
    openCacheCount: number;
    exportsBytes: number;
    exportsCount: number;
    oldLogsBytes: number;
    oldLogsCount: number;
    preBackupsBytes: number;
    preBackupsCount: number;
    /** Inactive/orphan scraper profile bytes safe to clear (active running/paused/blocked jobs excluded). */
    inactiveScraperProfilesBytes: number;
    inactiveScraperProfilesCount: number;
  };
  dbStats: {
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    autoVacuum: number; // 0=NONE, 1=FULL, 2=INCREMENTAL
    fts5Enabled: boolean;
  };
}

export type StorageClearScope =
  | "thumbs"
  | "openCache"
  | "scraperProfiles"
  | "redownloadableMedia"
  | "oldLogs";

export interface StorageClearCacheArgs {
  /** Required non-empty array when provided; if omitted, defaults to ["thumbs", "openCache", "scraperProfiles", "oldLogs"]. */
  scopes?: StorageClearScope[];
}

export interface StorageClearCacheResult {
  freedBytes: number;
  removedFiles: number;
  scopes: StorageClearScope[];
  summary: StorageSummary;
}

export interface StorageSetLimitArgs {
  /** Integer bytes: 0 = unlimited, or >= 1024 bytes. UI presets: 524288000 (500 MB), 1073741824 (1 GB), 2147483648 (2 GB), 0 (Unlimited). */
  mediaCacheLimitBytes: number;
}

export interface StorageSetLimitResult {
  mediaCacheLimitBytes: number;
  evictedFiles: number;
  freedBytes: number;
  summary: StorageSummary;
}

export type StorageCategoryKey = "database" | "media" | "thumbs" | "scraperProfiles" | "otherCache";

export interface StorageLimitPreset {
  id: "500m" | "1g" | "2g" | "unlimited";
  bytes: number;
  testID: string;
}

/** Default media cache limit: 1 GiB. */
export const DEFAULT_MEDIA_CACHE_LIMIT_BYTES = 1_073_741_824;

/** Locked media cache limit presets exposed as native Chips in Settings. */
export const STORAGE_LIMIT_PRESETS: readonly StorageLimitPreset[] = [
  { id: "500m", bytes: 524_288_000, testID: "settings-storage-limit-500m" },
  { id: "1g", bytes: 1_073_741_824, testID: "settings-storage-limit-1g" },
  { id: "2g", bytes: 2_147_483_648, testID: "settings-storage-limit-2g" },
  { id: "unlimited", bytes: 0, testID: "settings-storage-limit-unlimited" },
] as const;

/** All five selectable cleanup scopes in modal display order. */
export const STORAGE_CLEAR_SCOPES: readonly StorageClearScope[] = [
  "thumbs",
  "openCache",
  "scraperProfiles",
  "oldLogs",
  "redownloadableMedia",
] as const;

/** Default checked cleanup scopes (redownloadableMedia is unchecked by default). */
export const DEFAULT_STORAGE_CLEAR_SCOPES: readonly StorageClearScope[] = [
  "thumbs",
  "openCache",
  "scraperProfiles",
  "oldLogs",
] as const;

/** Routed `Settings.*` keys backed by `rsale-daemon` `storage.*` ops. */
export const SETTINGS_STORAGE_KEYS: readonly string[] = [
  "Settings.storageSummary",
  "Settings.storageClearCache",
  "Settings.storageSetLimit",
];

/** Semantic token classes from `app/theme.json` for the 5 storage categories (0 raw hex). */
export const STORAGE_CATEGORY_META: ReadonlyArray<{
  key: StorageCategoryKey;
  colorClass: string;
  testID: string;
}> = [
  { key: "database", colorClass: "bg-accent", testID: "settings-storage-cat-database" },
  { key: "media", colorClass: "bg-messenger", testID: "settings-storage-cat-media" },
  { key: "thumbs", colorClass: "bg-success", testID: "settings-storage-cat-thumbs" },
  { key: "scraperProfiles", colorClass: "bg-warning", testID: "settings-storage-cat-scraperProfiles" },
  { key: "otherCache", colorClass: "bg-ink-tertiary", testID: "settings-storage-cat-otherCache" },
];

export const STORAGE_SUMMARY_TIMEOUT_MS = 60_000;
export const STORAGE_MUTATION_TIMEOUT_MS = 120_000;

const VALID_SCOPES: ReadonlySet<string> = new Set<string>(STORAGE_CLEAR_SCOPES);

function asNonNegInt(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function normalizeCategory(raw: unknown): StorageCategoryStats {
  const r = asObj(raw);
  return {
    bytes: asNonNegInt(r.bytes),
    fileCount: asNonNegInt(r.fileCount),
  };
}

function normalizeMediaCategory(raw: unknown): StorageMediaStats {
  const r = asObj(raw);
  return {
    bytes: asNonNegInt(r.bytes),
    fileCount: asNonNegInt(r.fileCount),
    redownloadableBytes: asNonNegInt(r.redownloadableBytes),
    redownloadableCount: asNonNegInt(r.redownloadableCount),
  };
}

/** Normalizes any `storage.summary` reply defensively so missing fields never crash the Settings card. */
export function normalizeStorageSummary(raw: unknown): StorageSummary {
  const r = asObj(raw);
  const cats = asObj(r.categories);
  const brk = asObj(r.breakdown);
  const db = asObj(r.dbStats);
  const database = normalizeCategory(cats.database);
  const media = normalizeMediaCategory(cats.media);
  const thumbs = normalizeCategory(cats.thumbs);
  const scraperProfiles = normalizeCategory(cats.scraperProfiles);
  const otherCache = normalizeCategory(cats.otherCache);
  const fallbackTotal =
    database.bytes + media.bytes + thumbs.bytes + scraperProfiles.bytes + otherCache.bytes;
  const limitRaw = r.mediaCacheLimitBytes;
  const mediaCacheLimitBytes =
    typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw >= 0
      ? Math.floor(limitRaw)
      : DEFAULT_MEDIA_CACHE_LIMIT_BYTES;
  return {
    totalBytes: typeof r.totalBytes === "number" && Number.isFinite(r.totalBytes) && r.totalBytes >= 0
      ? Math.floor(r.totalBytes)
      : fallbackTotal,
    reclaimableBytes: asNonNegInt(r.reclaimableBytes),
    mediaCacheLimitBytes,
    categories: {
      database,
      media,
      thumbs,
      scraperProfiles,
      otherCache,
    },
    breakdown: {
      openCacheBytes: asNonNegInt(brk.openCacheBytes),
      openCacheCount: asNonNegInt(brk.openCacheCount),
      exportsBytes: asNonNegInt(brk.exportsBytes),
      exportsCount: asNonNegInt(brk.exportsCount),
      oldLogsBytes: asNonNegInt(brk.oldLogsBytes),
      oldLogsCount: asNonNegInt(brk.oldLogsCount),
      preBackupsBytes: asNonNegInt(brk.preBackupsBytes),
      preBackupsCount: asNonNegInt(brk.preBackupsCount),
      inactiveScraperProfilesBytes: asNonNegInt(brk.inactiveScraperProfilesBytes),
      inactiveScraperProfilesCount: asNonNegInt(brk.inactiveScraperProfilesCount),
    },
    dbStats: {
      dbBytes: asNonNegInt(db.dbBytes),
      walBytes: asNonNegInt(db.walBytes),
      shmBytes: asNonNegInt(db.shmBytes),
      autoVacuum: asNonNegInt(db.autoVacuum),
      fts5Enabled: db.fts5Enabled === true,
    },
  };
}

/** Normalizes a `storage.clearCache` reply defensively. */
export function normalizeStorageClearResult(raw: unknown): StorageClearCacheResult {
  const r = asObj(raw);
  const scopesRaw = Array.isArray(r.scopes) ? r.scopes : [];
  const scopes = scopesRaw.filter((s): s is StorageClearScope => typeof s === "string" && VALID_SCOPES.has(s));
  return {
    freedBytes: asNonNegInt(r.freedBytes),
    removedFiles: asNonNegInt(r.removedFiles),
    scopes,
    summary: normalizeStorageSummary(r.summary),
  };
}

/** Normalizes a `storage.setLimit` reply defensively. */
export function normalizeStorageSetLimitResult(raw: unknown): StorageSetLimitResult {
  const r = asObj(raw);
  const summary = normalizeStorageSummary(r.summary);
  const limitRaw = r.mediaCacheLimitBytes;
  const mediaCacheLimitBytes =
    typeof limitRaw === "number" && Number.isFinite(limitRaw) && limitRaw >= 0
      ? Math.floor(limitRaw)
      : summary.mediaCacheLimitBytes;
  return {
    mediaCacheLimitBytes,
    evictedFiles: asNonNegInt(r.evictedFiles),
    freedBytes: asNonNegInt(r.freedBytes),
    summary,
  };
}

/** Human-readable binary byte formatting: `0 B`, `320 KB`, `12.5 MB`, `1.5 GB`. */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const GiB = 1024 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const KiB = 1024;
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GB`;
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MB`;
  if (bytes >= KiB) return `${Math.round(bytes / KiB)} KB`;
  return `${Math.floor(bytes)} B`;
}

/** Returns byte size and file count for one cleanable scope from the latest `StorageSummary`. */
export function scopeStats(summary: StorageSummary, scope: StorageClearScope): StorageCategoryStats {
  switch (scope) {
    case "thumbs":
      return { bytes: summary.categories.thumbs.bytes, fileCount: summary.categories.thumbs.fileCount };
    case "openCache":
      return { bytes: summary.breakdown.openCacheBytes, fileCount: summary.breakdown.openCacheCount };
    case "scraperProfiles":
      return {
        bytes: summary.breakdown.inactiveScraperProfilesBytes,
        fileCount: summary.breakdown.inactiveScraperProfilesCount,
      };
    case "oldLogs":
      return { bytes: summary.breakdown.oldLogsBytes, fileCount: summary.breakdown.oldLogsCount };
    case "redownloadableMedia":
      return {
        bytes: summary.categories.media.redownloadableBytes,
        fileCount: summary.categories.media.redownloadableCount,
      };
  }
}

/** Computes estimated bytes that will be reclaimed for the currently selected cleanup scopes. */
export function estimateClearableBytes(
  summary: StorageSummary | null,
  selectedScopes: readonly StorageClearScope[],
): number {
  if (summary === null) return 0;
  const seen = new Set<StorageClearScope>();
  let total = 0;
  for (const scope of selectedScopes) {
    if (seen.has(scope)) continue;
    seen.add(scope);
    total += scopeStats(summary, scope).bytes;
  }
  return total;
}

export interface StorageBarSegment {
  key: StorageCategoryKey;
  bytes: number;
  weight: number;
  percent: number;
  colorClass: string;
  testID: string;
}

/**
 * Computes proportional segments for the 5-category storage bar.
 * Zero-byte categories are omitted from the bar (while still listed in the breakdown rows below).
 */
export function storageSegments(summary: StorageSummary | null): StorageBarSegment[] {
  if (summary === null) return [];
  const totalFromCats = STORAGE_CATEGORY_META.reduce(
    (acc, meta) => acc + summary.categories[meta.key].bytes,
    0,
  );
  const denom = Math.max(summary.totalBytes, totalFromCats);
  if (denom <= 0) return [];
  const segments: StorageBarSegment[] = [];
  for (const meta of STORAGE_CATEGORY_META) {
    const bytes = summary.categories[meta.key].bytes;
    if (bytes <= 0) continue;
    const ratio = bytes / denom;
    segments.push({
      key: meta.key,
      bytes,
      weight: Math.max(ratio * 100, 0.5),
      percent: Math.round(ratio * 100),
      colorClass: meta.colorClass,
      testID: `settings-storage-seg-${meta.key}`,
    });
  }
  return segments;
}

/** True when the daemon rejected `storage.*` because an older daemon binary lacks the op (`-104`). */
export function isStorageUnsupportedError(e: unknown): boolean {
  if (e instanceof CoreError && e.code === "unsupported_op") return true;
  if (e instanceof WorkerError && e.code === -104) return true;
  const rec = e as { code?: unknown; message?: unknown } | null;
  if (rec?.code === "unsupported_op" || rec?.code === -104) return true;
  if (typeof rec?.message === "string" && /\b(unsupported op|unknown op|not implemented)\b/iu.test(rec.message)) {
    return true;
  }
  return false;
}

/** Maps daemon transport/protocol errors from `storage.*` into canonical `CoreError` codes. */
export function mapStorageError(e: unknown): unknown {
  if (e instanceof CoreError) return e;
  if (!(e instanceof WorkerError)) return e;
  if (isTransientLock(e.message)) return new CoreError("unavailable", e.message);
  if (e.code === -104) return new CoreError("unsupported_op", e.message);
  if (e.code === -300) return new CoreError("invalid_request", e.message);
  if (e.code === "APP_ERROR" && /\b(unsupported op|unknown op|not implemented)\b/iu.test(e.message)) {
    return new CoreError("unsupported_op", e.message);
  }
  if (e.code === "WORKER_DEAD" || e.code === "WORKER_EXITED" || e.code === "WORKER_CLOSED" || e.code === "TIMEOUT") {
    return new CoreError("unavailable", e.message);
  }
  return asCoreError(e);
}

function encodeClearCacheArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const scopes = (raw as { scopes?: unknown }).scopes;
    if (scopes === undefined) return {};
    return { scopes };
  }
  if (Array.isArray(raw)) return { scopes: raw };
  return {};
}

function encodeSetLimitArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === "number") return { mediaCacheLimitBytes: raw };
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return { mediaCacheLimitBytes: (raw as { mediaCacheLimitBytes?: unknown }).mediaCacheLimitBytes };
  }
  return { mediaCacheLimitBytes: raw };
}

/** Direct helpers invoking `rsale-daemon` (`target: "daemon"`). Respects `useDesktopDaemonCaller` in tests. */
export async function callStorageSummary(daemonCall: DesktopDaemonCall = callDesktopDaemon): Promise<StorageSummary> {
  try {
    const res = await daemonCall("daemon", "storage.summary", {}, { timeoutMs: STORAGE_SUMMARY_TIMEOUT_MS });
    return normalizeStorageSummary(res);
  } catch (e) {
    throw mapStorageError(e);
  }
}

export async function callStorageClearCache(
  args: StorageClearCacheArgs = {},
  daemonCall: DesktopDaemonCall = callDesktopDaemon,
): Promise<StorageClearCacheResult> {
  try {
    const payload = encodeClearCacheArgs(args);
    const res = await daemonCall("daemon", "storage.clearCache", payload, { timeoutMs: STORAGE_MUTATION_TIMEOUT_MS });
    return normalizeStorageClearResult(res);
  } catch (e) {
    throw mapStorageError(e);
  }
}

export async function callStorageSetLimit(
  args: StorageSetLimitArgs,
  daemonCall: DesktopDaemonCall = callDesktopDaemon,
): Promise<StorageSetLimitResult> {
  try {
    const payload = encodeSetLimitArgs(args);
    const res = await daemonCall("daemon", "storage.setLimit", payload, { timeoutMs: STORAGE_MUTATION_TIMEOUT_MS });
    return normalizeStorageSetLimitResult(res);
  } catch (e) {
    throw mapStorageError(e);
  }
}

/** `workerWire.ts` handler table binding `Settings.storage*` to `rsale-daemon` (`target: "daemon"`). */
export function storageHandlers(daemonCall: DesktopDaemonCall = callDesktopDaemon): Readonly<Record<string, CrmHandler>> {
  return {
    "Settings.storageSummary": () => callStorageSummary(daemonCall),
    "Settings.storageClearCache": ([args]) =>
      callStorageClearCache(encodeClearCacheArgs(args) as StorageClearCacheArgs, daemonCall),
    "Settings.storageSetLimit": ([args]) =>
      callStorageSetLimit(encodeSetLimitArgs(args) as unknown as StorageSetLimitArgs, daemonCall),
  };
}
