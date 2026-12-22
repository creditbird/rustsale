/**
 * RS Epic #561 / Subtask P2 #564: "Quản lý dung lượng" / "Storage Management" card in Settings -> General.
 *
 * Uses only semantic theme tokens from `app/theme.json` (0 raw hex) and native `app/ui` primitives
 * (`Button`, `IconButton`, `Chip`, `Checkbox`, `Modal`, `LoadingState`, `ErrorState`, `CARD`).
 * All state stays at card scope with `computed()` projections (no per-row signals).
 */
import { cleanup, computed, signal, Text, View } from "nsh";
import { Settings } from "../../stores/coreBridge";
import { failure, startCore } from "../../stores/core";
import { t, type I18nKey } from "../../stores/i18n";
import {
  DEFAULT_STORAGE_CLEAR_SCOPES,
  STORAGE_CATEGORY_META,
  STORAGE_CLEAR_SCOPES,
  STORAGE_LIMIT_PRESETS,
  estimateClearableBytes,
  formatStorageBytes,
  isStorageUnsupportedError,
  normalizeStorageClearResult,
  normalizeStorageSetLimitResult,
  normalizeStorageSummary,
  scopeStats,
  storageSegments,
  type StorageCategoryKey,
  type StorageClearScope,
  type StorageLimitPreset,
  type StorageSummary,
} from "../../stores/storageOps";
import { notify, report } from "../../stores/toast";
import { Button, CARD, Checkbox, Chip, ErrorState, IconButton, LoadingState, Modal } from "../../ui";

const CATEGORY_LABEL_KEY: Record<StorageCategoryKey, I18nKey> = {
  database: "settings.storage.cat.database",
  media: "settings.storage.cat.media",
  thumbs: "settings.storage.cat.thumbs",
  scraperProfiles: "settings.storage.cat.scraperProfiles",
  otherCache: "settings.storage.cat.otherCache",
};

const PRESET_LABEL_KEY: Record<StorageLimitPreset["id"], I18nKey> = {
  "500m": "settings.storage.limit500m",
  "1g": "settings.storage.limit1g",
  "2g": "settings.storage.limit2g",
  unlimited: "settings.storage.limitUnlimited",
};

const SCOPE_LABEL_KEY: Record<StorageClearScope, I18nKey> = {
  thumbs: "settings.storage.scope.thumbs",
  openCache: "settings.storage.scope.openCache",
  scraperProfiles: "settings.storage.scope.scraperProfiles",
  oldLogs: "settings.storage.scope.oldLogs",
  redownloadableMedia: "settings.storage.scope.redownloadableMedia",
};

/** Settings -> General card displaying disk usage, media cache cap, and safe cache cleanup. */
export function StorageManagementCard() {
  let disposed = false;
  let loadGen = 0;
  cleanup(() => {
    disposed = true;
  });

  const summary = signal<StorageSummary | null>(null);
  const loading = signal(true);
  const error = signal<string | null>(null);
  const unsupported = signal(false);

  const selectedLimit = signal<number | null>(null);
  const limitSaving = signal(false);

  const clearOpen = signal(false);
  const clearing = signal(false);
  const clearError = signal<string | null>(null);
  const selectedScopes = signal<StorageClearScope[]>([...DEFAULT_STORAGE_CLEAR_SCOPES]);

  const segments = computed(() => storageSegments(summary()));
  const estimatedBytes = computed(() => estimateClearableBytes(summary(), selectedScopes()));
  const activeLimitBytes = computed(() => selectedLimit() ?? summary()?.mediaCacheLimitBytes ?? null);
  const canClear = computed(() => {
    const s = summary();
    return s !== null && s.reclaimableBytes > 0 && !clearing() && !limitSaving();
  });
  const anyBusy = computed(() => loading() || limitSaving() || clearing());

  const load = async (userInitiated = false) => {
    loadGen += 1;
    const mine = loadGen;
    loading.set(true);
    if (userInitiated) error.set(null);
    try {
      await startCore();
      const raw = await Settings.storageSummary();
      if (disposed || mine !== loadGen) return;
      const next = normalizeStorageSummary(raw);
      summary.set(next);
      selectedLimit.set(next.mediaCacheLimitBytes);
      unsupported.set(false);
      error.set(null);
    } catch (e) {
      if (disposed || mine !== loadGen) return;
      if (isStorageUnsupportedError(e)) {
        unsupported.set(true);
        error.set(null);
        summary.set(null);
      } else {
        const msg = t("settings.storage.loadError");
        error.set(msg);
        if (userInitiated && summary() !== null) {
          report(e, {
            retry: () => {
              void load(true);
            },
            say: { unavailable: msg, internal: msg },
          });
        }
      }
    } finally {
      if (!disposed && mine === loadGen) loading.set(false);
    }
  };

  const chooseLimit = async (nextBytes: number) => {
    const current = summary();
    if (current === null || limitSaving() || clearing()) return;
    const prevBytes = activeLimitBytes() ?? current.mediaCacheLimitBytes;
    if (prevBytes === nextBytes) return;
    selectedLimit.set(nextBytes);
    limitSaving.set(true);
    try {
      const raw = await Settings.storageSetLimit({ mediaCacheLimitBytes: nextBytes });
      if (disposed) return;
      const res = normalizeStorageSetLimitResult(raw);
      summary.set(res.summary);
      selectedLimit.set(res.mediaCacheLimitBytes);
      if (res.evictedFiles > 0) {
        notify(
          `${t("settings.storage.limitSavedEvictedPrefix")} ${formatStorageBytes(res.freedBytes)} (${res.evictedFiles} ${t("settings.storage.filesUnit")})`,
          "success",
        );
      } else {
        notify(t("settings.storage.limitSaved"), "success");
      }
    } catch (e) {
      if (disposed) return;
      selectedLimit.set(prevBytes);
      const msg = t("settings.storage.limitError");
      report(e, {
        say: { invalid_request: msg, unavailable: msg, internal: msg },
      });
    } finally {
      if (!disposed) limitSaving.set(false);
    }
  };

  const openClearModal = () => {
    if (!canClear()) return;
    selectedScopes.set([...DEFAULT_STORAGE_CLEAR_SCOPES]);
    clearError.set(null);
    clearOpen.set(true);
  };

  const closeClearModal = () => {
    if (clearing()) return;
    clearOpen.set(false);
    clearError.set(null);
  };

  const toggleScope = (scope: StorageClearScope, checked: boolean) => {
    if (clearing()) return;
    clearError.set(null);
    const cur = selectedScopes();
    if (checked) {
      if (!cur.includes(scope)) selectedScopes.set([...cur, scope]);
    } else {
      selectedScopes.set(cur.filter((s) => s !== scope));
    }
  };

  const confirmClear = async () => {
    if (clearing()) return;
    const scopes = selectedScopes();
    if (scopes.length === 0) {
      clearError.set(t("settings.storage.clearSelectOne"));
      return;
    }
    clearing.set(true);
    clearError.set(null);
    try {
      const raw = await Settings.storageClearCache({ scopes });
      if (disposed) return;
      const res = normalizeStorageClearResult(raw);
      summary.set(res.summary);
      selectedLimit.set(res.summary.mediaCacheLimitBytes);
      clearOpen.set(false);
      notify(
        `${t("settings.storage.clearDonePrefix")} ${formatStorageBytes(res.freedBytes)} (${res.removedFiles} ${t("settings.storage.filesUnit")})`,
        "success",
      );
    } catch (e) {
      if (disposed) return;
      const msg = t("settings.storage.clearError");
      clearError.set(
        failure(e, { invalid_request: msg, unavailable: msg, internal: msg }).message,
      );
    } finally {
      if (!disposed) clearing.set(false);
    }
  };

  void load(false);

  return (
    <View testID="settings-storage-card" class={`gap-3 p-4 ${CARD}`}>
      <View class="flex-row items-center justify-between gap-2">
        <Text testID="settings-storage-heading" class="min-w-0 flex-1 text-[15px] font-semibold text-ink">
          {t("settings.storage.heading")}
        </Text>
        <IconButton
          testID="settings-storage-refresh"
          icon="refresh-cw"
          label={t("settings.storage.refresh")}
          tooltip={t("settings.storage.refresh")}
          disabled={anyBusy()}
          onPress={() => {
            void load(true);
          }}
        />
      </View>

      <If when={loading() && summary() === null && error() === null && !unsupported()}>
        <LoadingState rows={3} />
      </If>

      <If when={unsupported()}>
        <View testID="settings-storage-unsupported" class="rounded-[8px] border border-edge bg-inset p-3">
          <Text class="text-[13px] text-ink-secondary">{t("settings.storage.unsupported")}</Text>
        </View>
      </If>

      <If when={!unsupported() && summary() === null && error() !== null}>
        <ErrorState
          testID="settings-storage-error"
          message={error() ?? t("settings.storage.loadError")}
          onRetry={() => {
            void load(true);
          }}
        />
      </If>

      <If when={summary() !== null}>
        <View class="gap-3">
          {/* Overview counters: Total used & Safely reclaimable */}
          <View class="flex-row gap-3">
            <View testID="settings-storage-total-box" class="min-w-0 flex-1 gap-0.5 rounded-[8px] border border-edge bg-inset px-3 py-2.5">
              <Text class="text-xs text-ink-secondary">{t("settings.storage.total")}</Text>
              <Text testID="settings-storage-total" class="text-[17px] font-semibold text-ink">
                {formatStorageBytes(summary()?.totalBytes ?? 0)}
              </Text>
            </View>
            <View testID="settings-storage-reclaimable-box" class="min-w-0 flex-1 gap-0.5 rounded-[8px] border border-edge bg-inset px-3 py-2.5">
              <Text class="text-xs text-ink-secondary">{t("settings.storage.reclaimable")}</Text>
              <Text
                testID="settings-storage-reclaimable"
                class={`text-[17px] font-semibold ${(summary()?.reclaimableBytes ?? 0) > 0 ? "text-accent-text" : "text-ink-secondary"}`}
              >
                {formatStorageBytes(summary()?.reclaimableBytes ?? 0)}
              </Text>
            </View>
          </View>

          {/* Visual 5-category segmented bar */}
          <View
            testID="settings-storage-bar"
            class="h-2.5 flex-row gap-[2px] overflow-hidden rounded-full bg-inset"
          >
            <Each of={segments()} key={(seg) => seg.key}>
              {(seg) => (
                <View
                  testID={seg().testID}
                  class={`h-full min-w-[3px] ${seg().colorClass}`}
                  style={{ flexGrow: seg().weight, flexBasis: 0 }}
                />
              )}
            </Each>
          </View>

          {/* 5-category detail list */}
          <View testID="settings-storage-categories" class="gap-2 rounded-[8px] border border-edge bg-inset p-3">
            <Each of={STORAGE_CATEGORY_META} key={(meta) => meta.key}>
              {(meta) => (
                <View testID={meta().testID} class="gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <View class={`h-2.5 w-2.5 shrink-0 rounded-full ${meta().colorClass}`} />
                    <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">
                      {t(CATEGORY_LABEL_KEY[meta().key])}
                    </Text>
                    <Text testID={`${meta().testID}-bytes`} class="shrink-0 text-right text-[13px] font-medium text-ink">
                      {formatStorageBytes(summary()?.categories[meta().key].bytes ?? 0)}
                    </Text>
                    <Text testID={`${meta().testID}-count`} class="w-[72px] shrink-0 text-right text-xs text-ink-secondary">
                      {`${summary()?.categories[meta().key].fileCount ?? 0} ${t("settings.storage.filesUnit")}`}
                    </Text>
                  </View>
                  <If when={meta().key === "media" && (summary()?.categories.media.redownloadableBytes ?? 0) > 0}>
                    <Text testID="settings-storage-media-redownloadable" class="pl-[18px] text-xs text-ink-secondary">
                      {`${formatStorageBytes(summary()?.categories.media.redownloadableBytes ?? 0)} ${t("settings.storage.mediaRedownloadNote")}`}
                    </Text>
                  </If>
                </View>
              )}
            </Each>
          </View>

          {/* Media cache limit selector */}
          <View class="gap-2 pt-1">
            <View class="gap-0.5">
              <Text class="text-[13px] font-medium text-ink">{t("settings.storage.limitHeading")}</Text>
              <Text class="text-xs text-ink-secondary">{t("settings.storage.limitHint")}</Text>
            </View>
            <View testID="settings-storage-limit-chips" class="flex-row flex-wrap gap-2">
              <Each of={STORAGE_LIMIT_PRESETS} key={(preset) => preset.id}>
                {(preset) => (
                  <Chip
                    testID={preset().testID}
                    label={t(PRESET_LABEL_KEY[preset().id])}
                    selected={activeLimitBytes() === preset().bytes}
                    disabled={limitSaving() || clearing()}
                    onPress={() => {
                      void chooseLimit(preset().bytes);
                    }}
                  />
                )}
              </Each>
            </View>
          </View>

          {/* Clear cache action */}
          <View class="flex-row justify-end pt-1">
            <Button
              testID="settings-storage-clear-btn"
              variant="primary"
              icon="trash-2"
              label={t("settings.storage.clearButton")}
              disabled={!canClear()}
              onPress={openClearModal}
            />
          </View>
        </View>
      </If>

      {/* Safe cleanup scope confirmation modal */}
      <Modal
        testID="settings-storage-clear-modal"
        open={clearOpen()}
        title={t("settings.storage.clearModalTitle")}
        onClose={closeClearModal}
        preventClose={clearing()}
      >
        <View class="min-h-0 gap-3">
          <Text class="text-[13px] text-ink-secondary">{t("settings.storage.clearModalIntro")}</Text>

          <View class="gap-2 rounded-[8px] border border-edge bg-inset p-3">
            <Each of={STORAGE_CLEAR_SCOPES} key={(scope) => scope}>
              {(scope) => (
                <View class="gap-0.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="min-w-0 flex-1">
                      <Checkbox
                        testID={`settings-storage-scope-${scope()}`}
                        checked={selectedScopes().includes(scope())}
                        disabled={clearing()}
                        label={t(SCOPE_LABEL_KEY[scope()])}
                        onChange={(checked) => toggleScope(scope(), checked)}
                      />
                    </View>
                    <Text
                      testID={`settings-storage-scope-${scope()}-size`}
                      class="shrink-0 text-right text-xs text-ink-secondary"
                    >
                      {summary() !== null
                        ? `${formatStorageBytes(scopeStats(summary()!, scope()).bytes)} (${scopeStats(summary()!, scope()).fileCount})`
                        : "0 B"}
                    </Text>
                  </View>
                  <If when={scope() === "redownloadableMedia"}>
                    <Text testID="settings-storage-scope-redownloadableMedia-hint" class="pl-6 text-xs text-ink-secondary">
                      {t("settings.storage.scope.redownloadableMediaHint")}
                    </Text>
                  </If>
                </View>
              )}
            </Each>
          </View>

          <View class="flex-row items-center justify-between rounded-[8px] border border-edge bg-inset px-3 py-2">
            <Text class="text-[13px] font-medium text-ink">{t("settings.storage.estimateLabel")}</Text>
            <Text testID="settings-storage-clear-estimate" class="text-[14px] font-semibold text-accent-text">
              {formatStorageBytes(estimatedBytes())}
            </Text>
          </View>

          <Text testID="settings-storage-safety-notice" class="text-xs text-ink-secondary">
            {t("settings.storage.safetyNotice")}
          </Text>

          <If when={clearError() !== null}>
            <Text testID="settings-storage-clear-error" class="text-[13px] text-danger">
              {clearError() ?? ""}
            </Text>
          </If>

          <View class="flex-row justify-end gap-2">
            <Button
              testID="settings-storage-clear-cancel"
              label={t("settings.storage.clearCancel")}
              disabled={clearing()}
              onPress={closeClearModal}
            />
            <Button
              testID="settings-storage-clear-confirm"
              variant="primary"
              label={clearing() ? t("settings.storage.clearing") : t("settings.storage.clearConfirm")}
              disabled={clearing() || selectedScopes().length === 0}
              onPress={() => {
                void confirmClear();
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}
