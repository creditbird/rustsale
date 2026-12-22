/**
 * RS Epic #561 / Subtask P2 #564: Headless UI E2E tests for "Quản lý dung lượng" / "Storage Management"
 * in Settings -> General (`StorageManagementCard.tsx`).
 */
import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import { Settings } from "./stores/coreBridge";
import {
  DEFAULT_STORAGE_CLEAR_SCOPES,
  type StorageClearCacheArgs,
  type StorageSetLimitArgs,
} from "./stores/storageOps";
import {
  applyStorageClear,
  applyStorageSetLimit,
  cloneStorageSummary,
  defaultStorageSummary,
} from "./testkit/settingsOps";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type OpenTestAppOptions } from "./test/testCore";
import srcStorageCard from "./components/settings/StorageManagementCard.tsx?url";

const has = (app: Awaited<ReturnType<typeof openTestApp>>, s: string) =>
  app.texts().some((t) => t.includes(s));

async function openGeneralSettings(opts?: OpenTestAppOptions) {
  const dir = `/tmp/rs-564-storage-ui-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp(opts);
  await app.setViewport(1280, 900);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-general");
  await app.waitFor("id:settings-storage-card");
  return app;
}

test("StorageManagementCard uses 0 raw hex colors and strictly RSale branding", async () => {
  const res = await fetch(srcStorageCard);
  const src = await res.text();
  const codeOnly = src
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:"'`])\/\/.*$/gmu, "$1");
  expect(/#[0-9a-fA-F]{3,8}\b/u.test(codeOnly)).toBe(false);
  expect(/RustSale/u.test(src)).toBe(false);
});

test("renders summary, 5-category segmented bar, file counts, redownloadable media note, and vi/en i18n", async () => {
  const app = await openGeneralSettings();
  await app.waitFor("id:settings-storage-bar");

  expect(has(app, "Quản lý dung lượng")).toBe(true);
  expect(has(app, "1000.0 MB")).toBe(true);
  expect(has(app, "710.0 MB")).toBe(true);

  for (const cat of ["database", "media", "thumbs", "scraperProfiles", "otherCache"]) {
    expect(app.shows(`id:settings-storage-seg-${cat}`)).toBe(true);
    expect(app.shows(`id:settings-storage-cat-${cat}`)).toBe(true);
    expect(app.shows(`id:settings-storage-cat-${cat}-bytes`)).toBe(true);
    expect(app.shows(`id:settings-storage-cat-${cat}-count`)).toBe(true);
  }
  expect(has(app, "Cơ sở dữ liệu & Phiên")).toBe(true);
  expect(has(app, "Media đã tải")).toBe(true);
  expect(has(app, "Ảnh thu nhỏ")).toBe(true);
  expect(has(app, "Hồ sơ thu thập Maps")).toBe(true);
  expect(has(app, "Bộ nhớ đệm khác")).toBe(true);
  expect(has(app, "520.0 MB có thể tải lại an toàn")).toBe(true);
  expect(has(app, "312 tệp")).toBe(true);

  // Switch language to English -> labels switch immediately without restart
  await app.press("id:settings-lang-en");
  await app.waitUntil(() => has(app, "Storage Management") && has(app, "Downloaded Media"));
  expect(has(app, "Database & Sessions")).toBe(true);
  expect(has(app, "Safely reclaimable")).toBe(true);
  expect(has(app, "Unlimited")).toBe(true);

  // Switch back to Vietnamese
  await app.press("id:settings-lang-vi");
  await app.waitUntil(() => has(app, "Quản lý dung lượng") && has(app, "Không giới hạn"));
});

test("limit presets (500 MB / 1 GB / 2 GB / Unlimited) call storageSetLimit, report eviction toast, and roll back on error", async () => {
  const limitCalls: number[] = [];
  let failNextLimit = false;
  let state = defaultStorageSummary();

  const app = await openGeneralSettings({
    overrides: {
      "Settings.storageSummary": () => cloneStorageSummary(state),
      "Settings.storageSetLimit": (args: StorageSetLimitArgs) => {
        limitCalls.push(args.mediaCacheLimitBytes);
        if (failNextLimit) {
          failNextLimit = false;
          throw new CoreError("unavailable", "daemon busy");
        }
        const res = applyStorageSetLimit(state, args);
        state = cloneStorageSummary(res.summary);
        return res;
      },
    },
  });
  await app.waitFor("id:settings-storage-limit-500m");

  // Lowering to 500 MB triggers LRU eviction (640 MB -> 500 MB = 140.0 MB freed) and reports evicted MB in toast
  await app.press("id:settings-storage-limit-500m");
  await app.waitUntil(() => has(app, "140.0 MB") && has(app, "500.0 MB"));
  expect(limitCalls).toEqual([524288000]);

  // Switch to 2 GB -> saved cleanly
  await app.press("id:settings-storage-limit-2g");
  await app.waitUntil(() => limitCalls.length === 2);
  expect(limitCalls[1]).toBe(2147483648);

  // Switch to Unlimited (0) -> saved cleanly
  await app.press("id:settings-storage-limit-unlimited");
  await app.waitUntil(() => limitCalls.length === 3);
  expect(limitCalls[2]).toBe(0);

  // Next failure on 1 GB -> rolls back selection and shows error toast
  failNextLimit = true;
  await app.press("id:settings-storage-limit-1g");
  await app.waitUntil(() => has(app, "Không lưu được hạn mức bộ nhớ đệm"));
  expect(limitCalls[3]).toBe(1073741824);

  // Pressing 1 GB again now works because state rolled back to 0 (not stuck at 1 GB)
  await app.press("id:settings-storage-limit-1g");
  await app.waitUntil(() => limitCalls.length === 5);
  expect(limitCalls[4]).toBe(1073741824);
});

test("clear cache modal toggles scopes, updates computed estimate live, confirms clear, updates summary + toast, and disables button at 0 reclaimable", async () => {
  const clearCalls: StorageClearCacheArgs[] = [];
  let state = defaultStorageSummary();

  const app = await openGeneralSettings({
    overrides: {
      "Settings.storageSummary": () => cloneStorageSummary(state),
      "Settings.storageClearCache": (args: StorageClearCacheArgs) => {
        clearCalls.push(args);
        const res = applyStorageClear(state, args);
        state = cloneStorageSummary(res.summary);
        return res;
      },
    },
  });
  await app.waitFor("id:settings-storage-clear-btn");
  expect(app.enabled("id:settings-storage-clear-btn")).toBe(true);

  await app.press("id:settings-storage-clear-btn");
  await app.waitFor("id:settings-storage-clear-modal");

  // Safety notice & redownloadable media warning hint are shown
  expect(has(app, "Không xoá cơ sở dữ liệu, tin nhắn, phiên Zalo/WhatsApp/Telegram hay tệp chưa tải lên máy chủ.")).toBe(true);
  expect(has(app, "Sẽ tự tải lại khi mở tin nhắn.")).toBe(true);

  // Default 4 scopes checked (84 + 22 + 72 + 12 = 190.0 MB), redownloadableMedia unchecked
  for (const s of DEFAULT_STORAGE_CLEAR_SCOPES) {
    expect(app.shows(`id:settings-storage-scope-${s}-tick`)).toBe(true);
  }
  expect(app.shows("id:settings-storage-scope-redownloadableMedia-tick")).toBe(false);
  expect(has(app, "190.0 MB")).toBe(true);

  // Untick thumbs (84 MB) -> estimate drops to 106.0 MB
  await app.press("id:settings-storage-scope-thumbs");
  await app.waitUntil(() => !app.shows("id:settings-storage-scope-thumbs-tick"));
  expect(has(app, "106.0 MB")).toBe(true);

  // Untick remaining 3 default scopes (all 5 unchecked) -> confirm button must disable (never sends scopes: [])
  await app.press("id:settings-storage-scope-openCache");
  await app.waitUntil(() => !app.shows("id:settings-storage-scope-openCache-tick"));
  await app.press("id:settings-storage-scope-scraperProfiles");
  await app.waitUntil(() => !app.shows("id:settings-storage-scope-scraperProfiles-tick"));
  await app.press("id:settings-storage-scope-oldLogs");
  await app.waitUntil(() => !app.shows("id:settings-storage-scope-oldLogs-tick"));
  expect(has(app, "0 B")).toBe(true);
  expect(app.enabled("id:settings-storage-clear-confirm")).toBe(false);
  expect(clearCalls).toHaveLength(0);

  // Tick all 5 scopes (4 default + redownloadableMedia 520 MB) -> estimate jumps to 710.0 MB and confirm re-enables
  for (const s of [...DEFAULT_STORAGE_CLEAR_SCOPES, "redownloadableMedia"] as const) {
    await app.press(`id:settings-storage-scope-${s}`);
    await app.waitFor(`id:settings-storage-scope-${s}-tick`);
  }
  expect(has(app, "710.0 MB")).toBe(true);
  expect(app.enabled("id:settings-storage-clear-confirm")).toBe(true);

  // Confirm clear -> modal closes, toast shows freed bytes & files, reclaimable drops to 0 B and button disables
  await app.press("id:settings-storage-clear-confirm");
  await app.waitFor("id:settings-storage-clear-modal", { state: "gone" });
  expect(clearCalls).toHaveLength(1);
  expect([...(clearCalls[0]?.scopes ?? [])].sort()).toEqual(
    ["oldLogs", "openCache", "redownloadableMedia", "scraperProfiles", "thumbs"],
  );
  await app.waitUntil(() => has(app, "Đã giải phóng 710.0 MB (777 tệp)"));
  expect(has(app, "0 B")).toBe(true);
  expect(app.enabled("id:settings-storage-clear-btn")).toBe(false);
});

test("error state retries cleanly, refresh reloads summary, and -104 unsupported daemon degrades gracefully", async () => {
  // 1) Initial failure -> ErrorState -> Retry succeeds -> Refresh button reloads updated summary
  let attempts = 0;
  const state = defaultStorageSummary();
  const app = await openGeneralSettings({
    overrides: {
      "Settings.storageSummary": () => {
        attempts += 1;
        if (attempts === 1) throw new CoreError("unavailable", "daemon unreachable");
        const next = cloneStorageSummary(state);
        if (attempts >= 3) {
          next.categories.thumbs.bytes = 10 * 1024 * 1024;
          next.totalBytes = 926 * 1024 * 1024;
        }
        return next;
      },
    },
  });
  await app.waitFor("id:settings-storage-error");
  expect(has(app, "Chưa đọc được thông tin dung lượng")).toBe(true);
  await app.press("id:settings-storage-error >> Thử lại");
  await app.waitFor("id:settings-storage-bar");
  expect(has(app, "1000.0 MB")).toBe(true);

  await app.press("id:settings-storage-refresh");
  await app.waitUntil(() => has(app, "926.0 MB"));
  expect(attempts).toBe(3);

  // 2) Older daemon returning unsupported_op (-104) renders friendly unsupported notice without breaking Settings
  const appUnsupported = await openGeneralSettings({
    colorScheme: "dark",
    overrides: {
      "Settings.storageSummary": () => {
        throw new CoreError("unsupported_op", "unsupported op storage.summary");
      },
    },
  });
  await appUnsupported.waitFor("id:settings-storage-unsupported");
  expect(has(appUnsupported, "chưa hỗ trợ quản lý dung lượng")).toBe(true);
  // Rest of Settings screen still works smoothly
  await appUnsupported.waitFor("id:settings-notif-enabled");
  await appUnsupported.waitFor("id:settings-backup-card");
  expect(await Settings.currency()).toBeDefined();
});
