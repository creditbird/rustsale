/**
 * RS-V4 #335: the `settings.*` ops of `rsale-rul-worker` as a table of rows, for tests that must run the real wiring
 * (`workerWire.ts` -> `settingsWorker.ts` -> `shellSettings.ts`) with `routeAll = false`.
 *
 * `SettingsDb` stands in for the `settings` rows of SQLite (`docs/v4/rul-core-db.md`): a write changes the row and a
 * read answers the row, so "saved to SQLite and read back" is checked against this table, never against a signal.
 * `settingsOps(db)` is the `FakeWorker` handler table; everything the other screens probe answers `-104 unsupported op`
 * (as an older worker binary does), so only the Settings groups, the OS login item and the engine commands get wired.
 */
import { DomainError, type OpHandler } from "./fakeWorker";
import { WorkerError } from "../worker/errors";
import {
  DEFAULT_MEDIA_CACHE_LIMIT_BYTES,
  DEFAULT_STORAGE_CLEAR_SCOPES,
  STORAGE_CLEAR_SCOPES,
  type StorageClearCacheArgs,
  type StorageClearCacheResult,
  type StorageClearScope,
  type StorageSetLimitArgs,
  type StorageSetLimitResult,
  type StorageSummary,
} from "../stores/storageOps";
import type { DesktopDaemonCall } from "../stores/daemon";

export interface SettingsDb {
  notifications: { enabled: boolean; sound_enabled: boolean; privacy_mode: boolean; mute_groups: boolean };
  tray: { close_to_tray: boolean; dnd_enabled: boolean };
  currency: { base_currency: string; exchange_rate: number };
  language: string;
  storage: StorageSummary;
  /** Every write op in order (`settings.setDoNotDisturb`, ...), so a test can tell a write from a read. */
  writes: { op: string; args: Record<string, unknown> }[];
}

export function defaultStorageSummary(): StorageSummary {
  const database = { bytes: 120 * 1024 * 1024, fileCount: 14 };
  const media = {
    bytes: 640 * 1024 * 1024,
    fileCount: 312,
    redownloadableBytes: 520 * 1024 * 1024,
    redownloadableCount: 280,
  };
  const thumbs = { bytes: 84 * 1024 * 1024, fileCount: 410 };
  const scraperProfiles = { bytes: 96 * 1024 * 1024, fileCount: 64 };
  const otherCache = { bytes: 60 * 1024 * 1024, fileCount: 48 };
  const breakdown = {
    openCacheBytes: 22 * 1024 * 1024,
    openCacheCount: 19,
    exportsBytes: 18 * 1024 * 1024,
    exportsCount: 6,
    oldLogsBytes: 12 * 1024 * 1024,
    oldLogsCount: 18,
    preBackupsBytes: 8 * 1024 * 1024,
    preBackupsCount: 5,
    inactiveScraperProfilesBytes: 72 * 1024 * 1024,
    inactiveScraperProfilesCount: 50,
  };
  return {
    totalBytes: database.bytes + media.bytes + thumbs.bytes + scraperProfiles.bytes + otherCache.bytes,
    reclaimableBytes:
      thumbs.bytes +
      breakdown.openCacheBytes +
      breakdown.inactiveScraperProfilesBytes +
      media.redownloadableBytes +
      breakdown.oldLogsBytes,
    mediaCacheLimitBytes: DEFAULT_MEDIA_CACHE_LIMIT_BYTES,
    categories: { database, media, thumbs, scraperProfiles, otherCache },
    breakdown,
    dbStats: {
      dbBytes: 112 * 1024 * 1024,
      walBytes: 8 * 1024 * 1024,
      shmBytes: 32 * 1024,
      autoVacuum: 2,
      fts5Enabled: true,
    },
  };
}

export function cloneStorageSummary(s: StorageSummary): StorageSummary {
  return {
    totalBytes: s.totalBytes,
    reclaimableBytes: s.reclaimableBytes,
    mediaCacheLimitBytes: s.mediaCacheLimitBytes,
    categories: {
      database: { ...s.categories.database },
      media: { ...s.categories.media },
      thumbs: { ...s.categories.thumbs },
      scraperProfiles: { ...s.categories.scraperProfiles },
      otherCache: { ...s.categories.otherCache },
    },
    breakdown: { ...s.breakdown },
    dbStats: { ...s.dbStats },
  };
}

function recomputeSummaryTotals(s: StorageSummary): StorageSummary {
  s.totalBytes =
    s.categories.database.bytes +
    s.categories.media.bytes +
    s.categories.thumbs.bytes +
    s.categories.scraperProfiles.bytes +
    s.categories.otherCache.bytes;
  s.reclaimableBytes =
    s.categories.thumbs.bytes +
    s.breakdown.openCacheBytes +
    s.breakdown.inactiveScraperProfilesBytes +
    s.categories.media.redownloadableBytes +
    s.breakdown.oldLogsBytes;
  return s;
}

const VALID_CLEAR_SCOPES: ReadonlySet<string> = new Set<string>(STORAGE_CLEAR_SCOPES);

/** Stateful in-memory implementation of `storage.clearCache` matching the locked contract for tests. */
export function applyStorageClear(current: StorageSummary, args?: StorageClearCacheArgs): StorageClearCacheResult {
  const rawScopes = args?.scopes;
  let scopes: StorageClearScope[];
  if (rawScopes === undefined) {
    scopes = [...DEFAULT_STORAGE_CLEAR_SCOPES];
  } else if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    throw new WorkerError(-300, "invalid_request: scopes must be a non-empty array", true);
  } else {
    for (const sc of rawScopes) {
      if (typeof sc !== "string" || !VALID_CLEAR_SCOPES.has(sc)) {
        throw new WorkerError(-300, `invalid_request: unknown scope ${String(sc)}`, true);
      }
    }
    scopes = [...new Set(rawScopes)] as StorageClearScope[];
  }
  const next = cloneStorageSummary(current);
  let freedBytes = 0;
  let removedFiles = 0;
  for (const scope of scopes) {
    if (scope === "thumbs") {
      freedBytes += next.categories.thumbs.bytes;
      removedFiles += next.categories.thumbs.fileCount;
      next.categories.thumbs = { bytes: 0, fileCount: 0 };
    } else if (scope === "openCache") {
      freedBytes += next.breakdown.openCacheBytes;
      removedFiles += next.breakdown.openCacheCount;
      next.categories.otherCache.bytes = Math.max(0, next.categories.otherCache.bytes - next.breakdown.openCacheBytes);
      next.categories.otherCache.fileCount = Math.max(0, next.categories.otherCache.fileCount - next.breakdown.openCacheCount);
      next.breakdown.openCacheBytes = 0;
      next.breakdown.openCacheCount = 0;
    } else if (scope === "scraperProfiles") {
      freedBytes += next.breakdown.inactiveScraperProfilesBytes;
      removedFiles += next.breakdown.inactiveScraperProfilesCount;
      next.categories.scraperProfiles.bytes = Math.max(
        0,
        next.categories.scraperProfiles.bytes - next.breakdown.inactiveScraperProfilesBytes,
      );
      next.categories.scraperProfiles.fileCount = Math.max(
        0,
        next.categories.scraperProfiles.fileCount - next.breakdown.inactiveScraperProfilesCount,
      );
      next.breakdown.inactiveScraperProfilesBytes = 0;
      next.breakdown.inactiveScraperProfilesCount = 0;
    } else if (scope === "oldLogs") {
      freedBytes += next.breakdown.oldLogsBytes;
      removedFiles += next.breakdown.oldLogsCount;
      next.categories.otherCache.bytes = Math.max(0, next.categories.otherCache.bytes - next.breakdown.oldLogsBytes);
      next.categories.otherCache.fileCount = Math.max(0, next.categories.otherCache.fileCount - next.breakdown.oldLogsCount);
      next.breakdown.oldLogsBytes = 0;
      next.breakdown.oldLogsCount = 0;
    } else if (scope === "redownloadableMedia") {
      freedBytes += next.categories.media.redownloadableBytes;
      removedFiles += next.categories.media.redownloadableCount;
      next.categories.media.bytes = Math.max(0, next.categories.media.bytes - next.categories.media.redownloadableBytes);
      next.categories.media.fileCount = Math.max(
        0,
        next.categories.media.fileCount - next.categories.media.redownloadableCount,
      );
      next.categories.media.redownloadableBytes = 0;
      next.categories.media.redownloadableCount = 0;
    }
  }
  recomputeSummaryTotals(next);
  return { freedBytes, removedFiles, scopes, summary: next };
}

/** Stateful in-memory implementation of `storage.setLimit` (including LRU eviction) matching the locked contract. */
export function applyStorageSetLimit(current: StorageSummary, args: StorageSetLimitArgs): StorageSetLimitResult {
  const limit = args?.mediaCacheLimitBytes;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || (limit > 0 && limit < 1024)) {
    throw new WorkerError(-300, "invalid_request: mediaCacheLimitBytes must be 0 or an integer >= 1024", true);
  }
  const next = cloneStorageSummary(current);
  next.mediaCacheLimitBytes = limit;
  let evictedFiles = 0;
  let freedBytes = 0;
  if (limit > 0 && next.categories.media.bytes > limit && next.categories.media.redownloadableBytes > 0) {
    const excess = next.categories.media.bytes - limit;
    freedBytes = Math.min(excess, next.categories.media.redownloadableBytes);
    const ratio = freedBytes / next.categories.media.redownloadableBytes;
    evictedFiles = Math.max(1, Math.min(next.categories.media.redownloadableCount, Math.round(next.categories.media.redownloadableCount * ratio)));
    next.categories.media.bytes = Math.max(0, next.categories.media.bytes - freedBytes);
    next.categories.media.fileCount = Math.max(0, next.categories.media.fileCount - evictedFiles);
    next.categories.media.redownloadableBytes = Math.max(0, next.categories.media.redownloadableBytes - freedBytes);
    next.categories.media.redownloadableCount = Math.max(0, next.categories.media.redownloadableCount - evictedFiles);
  }
  recomputeSummaryTotals(next);
  return { mediaCacheLimitBytes: limit, evictedFiles, freedBytes, summary: next };
}

/** `useDesktopDaemonCaller` fake answering `daemon:storage.*` against `db.storage`. */
export function storageDaemonCaller(db: SettingsDb): DesktopDaemonCall {
  return async (target, op, args) => {
    if (target !== "daemon") throw new WorkerError(-104, `unsupported target ${target}`, true);
    if (op === "storage.summary") return cloneStorageSummary(db.storage);
    if (op === "storage.clearCache") {
      const res = applyStorageClear(db.storage, args as StorageClearCacheArgs | undefined);
      db.storage = cloneStorageSummary(res.summary);
      db.writes.push({ op, args: args ?? {} });
      return res;
    }
    if (op === "storage.setLimit") {
      const res = applyStorageSetLimit(db.storage, args as unknown as StorageSetLimitArgs);
      db.storage = cloneStorageSummary(res.summary);
      db.writes.push({ op, args: args ?? {} });
      return res;
    }
    throw new WorkerError(-104, `unsupported op ${op}`, true);
  };
}

export function newSettingsDb(): SettingsDb {
  return {
    notifications: { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false },
    tray: { close_to_tray: true, dnd_enabled: false },
    currency: { base_currency: "VND", exchange_rate: 25400 },
    language: "vi",
    storage: defaultStorageSummary(),
    writes: [],
  };
}

const bool = (v: unknown, op: string, key: string): boolean => {
  if (typeof v !== "boolean") throw new DomainError(`${op}: ${key} must be a boolean`);
  return v;
};

export function settingsOps(db: SettingsDb): Record<string, OpHandler> {
  return {
    // The connect probe: a read of the leads table proves the binary, the path and the schema agree.
    "leads.owners": () => [],
    "settings.notifications": () => ({ ...db.notifications }),
    "settings.updateNotifications": (a) => {
      // The real op needs all four booleans: a missing one is an error, which is why the TSX handler fills them in.
      db.notifications = {
        enabled: bool(a.enabled, "settings.updateNotifications", "enabled"),
        sound_enabled: bool(a.sound_enabled, "settings.updateNotifications", "sound_enabled"),
        privacy_mode: bool(a.privacy_mode, "settings.updateNotifications", "privacy_mode"),
        mute_groups: bool(a.mute_groups, "settings.updateNotifications", "mute_groups"),
      };
      db.writes.push({ op: "settings.updateNotifications", args: a });
      return true;
    },
    "settings.tray": () => ({ ...db.tray }),
    "settings.setCloseToTray": (a) => {
      db.tray = { ...db.tray, close_to_tray: bool(a.enabled, "settings.setCloseToTray", "enabled") };
      db.writes.push({ op: "settings.setCloseToTray", args: a });
      return true;
    },
    "settings.setDoNotDisturb": (a) => {
      db.tray = { ...db.tray, dnd_enabled: bool(a.enabled, "settings.setDoNotDisturb", "enabled") };
      db.writes.push({ op: "settings.setDoNotDisturb", args: a });
      return true;
    },
    "settings.currency": () => ({ ...db.currency }),
    "settings.updateCurrency": (a) => {
      const rate = a.exchange_rate;
      if (typeof a.base_currency !== "string" || a.base_currency === "") throw new DomainError("base_currency is required");
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) throw new DomainError("exchange_rate must be greater than 0");
      db.currency = { base_currency: a.base_currency, exchange_rate: rate };
      db.writes.push({ op: "settings.updateCurrency", args: a });
      return { ...db.currency };
    },
    "settings.language": () => db.language,
    "settings.setLanguage": (a) => {
      if (a.language !== "vi" && a.language !== "en") throw new DomainError(`unsupported language ${String(a.language)}`);
      db.language = a.language;
      db.writes.push({ op: "settings.setLanguage", args: a });
      return db.language;
    },
  };
}
