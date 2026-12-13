/**
 * RS-V4 P2 W5-tsx (#179): app settings (currency, notifications, tray, language) on the `settings.*`
 * worker ops (`docs/v4/phase2-tsx-migration-plan.md` §2 W5, `docs/v4/w5-tsx-settings-ai.md`).
 *
 * `SettingsScreen` and `DashboardScreen` call `Settings.*` through `coreBridge.ts`. This file answers
 * the 9 database-backed commands with the legacy positional arguments and answers (same pattern as
 * `templatesWorker.ts`), so no screen changes behaviour. Records keep the core's snake_case names.
 *
 * Answers as v3: reads and `updateCurrency` / `setLanguage` return the core object; void writes
 * (`updateNotifications`, `setCloseToTray`, `setDoNotDisturb`) answer `null` (v3 returns `()`;
 * the worker answers `true`).
 *
 * Not here: `Settings.autostart` and `Settings.setAutostart` (OS autostart entry, GAP shim in
 * `gapShims.ts` / plan §3).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";

/** The 9 commands the worker answers once its `settings.currency` probe passes. */
export const SETTINGS_KEYS: readonly string[] = [
  "Settings.currency",
  "Settings.updateCurrency",
  "Settings.notifications",
  "Settings.updateNotifications",
  "Settings.tray",
  "Settings.setCloseToTray",
  "Settings.setDoNotDisturb",
  "Settings.language",
  "Settings.setLanguage",
];

/** Commands of the module that stay on the native core / OS shim. */
export const SETTINGS_NATIVE_FALLBACK: readonly string[] = [
  "Settings.autostart",
  "Settings.setAutostart",
];

const NOTIFICATION_MEMBERS = ["enabled", "sound_enabled", "privacy_mode", "mute_groups"] as const;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The listed members of `v` that are set (`null` and `undefined` are "absent" to the worker). */
function pick(v: unknown, members: readonly string[]): Record<string, unknown> {
  const src = asObject(v);
  const out: Record<string, unknown> = {};
  for (const k of members) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  return out;
}

/** Native `Settings.language` / `setLanguage` wrap the code in `{ language }`; accept either shape from the worker. */
function asLanguageRecord(v: unknown): unknown {
  return typeof v === "string" ? { language: v } : v;
}

export function settingsHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  const done = async (op: string, args: Record<string, unknown>): Promise<null> => {
    await call(op, args);
    return null;
  };
  return {
    "Settings.currency": () => call("settings.currency"),
    "Settings.updateCurrency": ([base_currency, exchange_rate]) =>
      call("settings.updateCurrency", { base_currency, exchange_rate }),
    "Settings.notifications": () => call("settings.notifications"),
    "Settings.updateNotifications": ([settings]) =>
      done("settings.updateNotifications", pick(settings, NOTIFICATION_MEMBERS)),
    "Settings.tray": () => call("settings.tray"),
    "Settings.setCloseToTray": ([enabled]) => done("settings.setCloseToTray", { enabled }),
    "Settings.setDoNotDisturb": ([enabled]) => done("settings.setDoNotDisturb", { enabled }),
    "Settings.language": async () => asLanguageRecord(await call("settings.language")),
    "Settings.setLanguage": async ([language]) => asLanguageRecord(await call("settings.setLanguage", { language })),
  };
}
