/**
 * RS-V4 P2 W5-tsx (#179): app settings (currency, language) on the `settings.*` worker ops
 * (`docs/v4/phase2-tsx-migration-plan.md` §2 W5, `docs/v4/w5-tsx-settings-ai.md`).
 *
 * `SettingsScreen` and `DashboardScreen` call `Settings.*` through `coreBridge.ts`. This file answers
 * the 4 pure database-backed commands with the legacy positional arguments and answers (same pattern as
 * `templatesWorker.ts`), so no screen changes behaviour. Records keep the core's snake_case names.
 *
 * Not here (stay on the native core / OS shim):
 * - `Settings.notifications`, `Settings.updateNotifications`, `Settings.tray`, `Settings.setCloseToTray`,
 *   `Settings.setDoNotDisturb`: in v3 their authoritative state lives in memory in the desktop shell
 *   (`NotificationManager`, `TrayState`), emits `tray-dnd-changed`, and drives `should_hide_on_close`;
 *   routing them to a DB-only worker op would leave the shell stale until restart.
 * - `Settings.autostart`, `Settings.setAutostart`: OS autostart entry (`gapShims.ts` / plan §3).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";

/** The 4 commands the worker answers once its `settings.currency` probe passes. */
export const SETTINGS_KEYS: readonly string[] = [
  "Settings.currency",
  "Settings.updateCurrency",
  "Settings.language",
  "Settings.setLanguage",
];

/** Commands of the module that stay on the native core / OS shim. */
export const SETTINGS_NATIVE_FALLBACK: readonly string[] = [
  "Settings.notifications",
  "Settings.updateNotifications",
  "Settings.tray",
  "Settings.setCloseToTray",
  "Settings.setDoNotDisturb",
  "Settings.autostart",
  "Settings.setAutostart",
];

/** Native `Settings.language` / `setLanguage` wrap the code in `{ language }`; accept either shape from the worker. */
function asLanguageRecord(v: unknown): unknown {
  return typeof v === "string" ? { language: v } : v;
}

export function settingsHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  return {
    "Settings.currency": () => call("settings.currency"),
    "Settings.updateCurrency": ([base_currency, exchange_rate]) =>
      call("settings.updateCurrency", { base_currency, exchange_rate }),
    "Settings.language": async () => asLanguageRecord(await call("settings.language")),
    "Settings.setLanguage": async ([language]) => asLanguageRecord(await call("settings.setLanguage", { language })),
  };
}
