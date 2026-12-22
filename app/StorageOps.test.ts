/**
 * RS Epic #561 / Subtask P2 #564: Unit tests for `stores/storageOps.ts` and `testkit/settingsOps.ts` storage helpers.
 */
import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import { useDesktopDaemonCaller } from "./stores/daemon";
import {
  DEFAULT_MEDIA_CACHE_LIMIT_BYTES,
  DEFAULT_STORAGE_CLEAR_SCOPES,
  SETTINGS_STORAGE_KEYS,
  STORAGE_LIMIT_PRESETS,
  callStorageClearCache,
  callStorageSetLimit,
  callStorageSummary,
  estimateClearableBytes,
  formatStorageBytes,
  isStorageUnsupportedError,
  mapStorageError,
  normalizeStorageClearResult,
  normalizeStorageSetLimitResult,
  normalizeStorageSummary,
  scopeStats,
  storageHandlers,
  storageSegments,
} from "./stores/storageOps";
import {
  applyStorageClear,
  applyStorageSetLimit,
  defaultStorageSummary,
  newSettingsDb,
  storageDaemonCaller,
} from "./testkit/settingsOps";
import { WorkerError } from "./worker/errors";

test("locked limit presets and default scopes match storage-rpc-contract.md", () => {
  expect(DEFAULT_MEDIA_CACHE_LIMIT_BYTES).toBe(1073741824);
  expect(STORAGE_LIMIT_PRESETS.map((p) => [p.id, p.bytes, p.testID])).toEqual([
    ["500m", 524288000, "settings-storage-limit-500m"],
    ["1g", 1073741824, "settings-storage-limit-1g"],
    ["2g", 2147483648, "settings-storage-limit-2g"],
    ["unlimited", 0, "settings-storage-limit-unlimited"],
  ]);
  expect(DEFAULT_STORAGE_CLEAR_SCOPES).toEqual(["thumbs", "openCache", "scraperProfiles", "oldLogs"]);
  expect(SETTINGS_STORAGE_KEYS).toEqual([
    "Settings.storageSummary",
    "Settings.storageClearCache",
    "Settings.storageSetLimit",
  ]);
});

test("formatStorageBytes formats B, KB, MB, GB and guards invalid inputs", () => {
  expect(formatStorageBytes(0)).toBe("0 B");
  expect(formatStorageBytes(-100)).toBe("0 B");
  expect(formatStorageBytes(Number.NaN)).toBe("0 B");
  expect(formatStorageBytes(512)).toBe("512 B");
  expect(formatStorageBytes(1024)).toBe("1 KB");
  expect(formatStorageBytes(320 * 1024)).toBe("320 KB");
  expect(formatStorageBytes(12.5 * 1024 * 1024)).toBe("12.5 MB");
  expect(formatStorageBytes(500 * 1024 * 1024)).toBe("500.0 MB");
  expect(formatStorageBytes(1073741824)).toBe("1.0 GB");
  expect(formatStorageBytes(2.5 * 1073741824)).toBe("2.5 GB");
});

test("normalizeStorageSummary, scopeStats, estimateClearableBytes, and storageSegments handle partial and full summaries", () => {
  const empty = normalizeStorageSummary(null);
  expect(empty.totalBytes).toBe(0);
  expect(empty.mediaCacheLimitBytes).toBe(DEFAULT_MEDIA_CACHE_LIMIT_BYTES);
  expect(storageSegments(empty)).toEqual([]);

  const s = defaultStorageSummary();
  expect(scopeStats(s, "thumbs")).toEqual({ bytes: 84 * 1024 * 1024, fileCount: 410 });
  expect(scopeStats(s, "openCache")).toEqual({ bytes: 22 * 1024 * 1024, fileCount: 19 });
  expect(scopeStats(s, "scraperProfiles")).toEqual({ bytes: 72 * 1024 * 1024, fileCount: 50 });
  expect(scopeStats(s, "oldLogs")).toEqual({ bytes: 12 * 1024 * 1024, fileCount: 18 });
  expect(scopeStats(s, "redownloadableMedia")).toEqual({ bytes: 520 * 1024 * 1024, fileCount: 280 });

  // Default 4 scopes (excluding redownloadableMedia) = 84 + 22 + 72 + 12 = 190 MiB
  expect(estimateClearableBytes(s, DEFAULT_STORAGE_CLEAR_SCOPES)).toBe(190 * 1024 * 1024);
  // Adding redownloadableMedia + duplicate thumbs still deduplicates = 710 MiB
  expect(
    estimateClearableBytes(s, [...DEFAULT_STORAGE_CLEAR_SCOPES, "redownloadableMedia", "thumbs"]),
  ).toBe(710 * 1024 * 1024);

  const segs = storageSegments(s);
  expect(segs.map((x) => x.key)).toEqual(["database", "media", "thumbs", "scraperProfiles", "otherCache"]);
  expect(segs.every((x) => x.weight > 0 && x.colorClass.startsWith("bg-"))).toBe(true);
});

test("mapStorageError and isStorageUnsupportedError map -104, -300, and transport errors cleanly", () => {
  const u1 = mapStorageError(new WorkerError(-104, "unsupported op", true));
  expect(u1 instanceof CoreError).toBe(true);
  expect((u1 as CoreError).code).toBe("unsupported_op");
  expect(isStorageUnsupportedError(u1)).toBe(true);
  expect(isStorageUnsupportedError(new WorkerError(-104, "unsupported op", true))).toBe(true);

  const inv = mapStorageError(new WorkerError(-300, "invalid scopes", true));
  expect(inv instanceof CoreError).toBe(true);
  expect((inv as CoreError).code).toBe("invalid_request");
  expect(isStorageUnsupportedError(inv)).toBe(false);

  const dead = mapStorageError(new WorkerError("WORKER_DEAD", "daemon dead", false));
  expect(dead instanceof CoreError).toBe(true);
  expect((dead as CoreError).code).toBe("unavailable");
});

test("callStorage* and storageHandlers wire through useDesktopDaemonCaller without spawning a real daemon", async () => {
  const db = newSettingsDb();
  const seen: Array<{ target: string; op: string; args?: Record<string, unknown> }> = [];
  const fake = storageDaemonCaller(db);
  useDesktopDaemonCaller(async (target, op, args, o) => {
    seen.push({ target, op, args });
    return fake(target, op, args, o);
  });
  try {
    const sum = await callStorageSummary();
    expect(sum.totalBytes).toBe(1000 * 1024 * 1024);
    expect(sum.mediaCacheLimitBytes).toBe(1073741824);

    // Lowering limit to 500 MB evicts 140 MB of redownloadable media (640 MB -> 500 MB)
    const lim = await callStorageSetLimit({ mediaCacheLimitBytes: 524288000 });
    expect(lim.mediaCacheLimitBytes).toBe(524288000);
    expect(lim.evictedFiles).toBeGreaterThan(0);
    expect(lim.freedBytes).toBe(140 * 1024 * 1024);
    expect(lim.summary.categories.media.bytes).toBe(500 * 1024 * 1024);

    // Clear default scopes via handler table
    const h = storageHandlers();
    const cleared = normalizeStorageClearResult(
      await h["Settings.storageClearCache"]?.([{ scopes: ["thumbs", "openCache"] }]),
    );
    expect(cleared.freedBytes).toBe((84 + 22) * 1024 * 1024);
    expect(cleared.removedFiles).toBe(410 + 19);
    expect(cleared.summary.categories.thumbs.bytes).toBe(0);
    expect(cleared.summary.breakdown.openCacheBytes).toBe(0);

    // Set unlimited via handler table
    const unlim = normalizeStorageSetLimitResult(
      await h["Settings.storageSetLimit"]?.([{ mediaCacheLimitBytes: 0 }]),
    );
    expect(unlim.mediaCacheLimitBytes).toBe(0);
    expect(unlim.evictedFiles).toBe(0);

    expect(seen.map((s) => `${s.target}:${s.op}`)).toEqual([
      "daemon:storage.summary",
      "daemon:storage.setLimit",
      "daemon:storage.clearCache",
      "daemon:storage.setLimit",
    ]);
  } finally {
    useDesktopDaemonCaller(null);
  }
});

test("applyStorageClear and applyStorageSetLimit validate contract invariants (-300)", () => {
  const s = defaultStorageSummary();
  expect(() => applyStorageClear(s, { scopes: [] })).toThrow();
  expect(() => applyStorageClear(s, { scopes: ["unknown" as never] })).toThrow();
  expect(() => applyStorageSetLimit(s, { mediaCacheLimitBytes: -5 })).toThrow();
  expect(() => applyStorageSetLimit(s, { mediaCacheLimitBytes: 512 })).toThrow();
  expect(() => applyStorageSetLimit(s, { mediaCacheLimitBytes: 1024.5 })).toThrow();

  const unlimited = applyStorageSetLimit(s, { mediaCacheLimitBytes: 0 });
  expect(unlimited.mediaCacheLimitBytes).toBe(0);
  expect(unlimited.evictedFiles).toBe(0);
  expect(unlimited.freedBytes).toBe(0);
});
