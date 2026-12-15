/**
 * RS-V4 P2 W5-tsx (#179): app settings (currency, language) on the `settings.*` worker ops
 * (`docs/v4/phase2-tsx-migration-plan.md` §2 W5, `docs/v4/w5-tsx-settings-ai.md`).
 *
 * `SettingsScreen` and `DashboardScreen` call `Settings.*` through `coreBridge.ts`. This file answers
 * the 4 pure database-backed commands with the legacy positional arguments and answers (same pattern as
 * `templatesWorker.ts`), so no screen changes behaviour. Records keep the core's snake_case names.
 *
 * RS-V4 #184 (NSH-1) adds two more groups, each with its own probe:
 * - `SETTINGS_SHELL_KEYS` (`Settings.notifications`, `updateNotifications`, `tray`, `setCloseToTray`,
 *   `setDoNotDisturb`) on the 5 DB ops of #303. In v3 their authoritative state lived in memory in the desktop
 *   shell (`NotificationManager`, `TrayState`); that RAM state disappears with `native/`, so each command also
 *   reads/writes the TSX signals in `shellSettings.ts` (and `tray-dnd-changed` is emitted from there). Until the
 *   worker has the ops the 5 commands stay on the native core (`SETTINGS_NATIVE_FALLBACK`).
 * - `SETTINGS_AUTOSTART_KEYS` (`Settings.autostart`, `Settings.setAutostart`): the OS login item, answered by
 *   `gapShims.ts` (`autostartState`, `setAutostart`) with no worker op and no probe.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { applyCurrency } from "./currency";
import { autostartState, setAutostart } from "./gapShims";
import { applyLanguage } from "./i18n";
import { applyNotifications, applyTray } from "./shellSettings";

/** The 4 commands the worker answers once its `settings.currency` probe passes. */
export const SETTINGS_KEYS: readonly string[] = [
  "Settings.currency",
  "Settings.updateCurrency",
  "Settings.language",
  "Settings.setLanguage",
];

/** The 5 shell commands the worker answers once its `settings.tray` probe passes (#303 ops + TSX shell signals). */
export const SETTINGS_SHELL_KEYS: readonly string[] = [
  "Settings.notifications",
  "Settings.updateNotifications",
  "Settings.tray",
  "Settings.setCloseToTray",
  "Settings.setDoNotDisturb",
];

/** The 2 login-item commands, answered by the OS shim (`gapShims.ts`); always on, no worker op behind them. */
export const SETTINGS_AUTOSTART_KEYS: readonly string[] = ["Settings.autostart", "Settings.setAutostart"];

/** Commands of the module that stay on the native core while the worker lacks the #303 shell ops. */
export const SETTINGS_NATIVE_FALLBACK: readonly string[] = SETTINGS_SHELL_KEYS;

/** Native `Settings.language` / `setLanguage` wrap the code in `{ language }`; accept either shape from the worker. */
function asLanguageRecord(v: unknown): unknown {
  return typeof v === "string" ? { language: v } : v;
}

export function settingsHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  return {
    "Settings.currency": async () => {
      const saved = await call("settings.currency");
      applyCurrency(saved);
      return saved;
    },
    "Settings.updateCurrency": async ([base_currency, exchange_rate]) => {
      const saved = await call("settings.updateCurrency", { base_currency, exchange_rate });
      applyCurrency(saved);
      return saved;
    },
    "Settings.language": async () => {
      const saved = asLanguageRecord(await call("settings.language"));
      applyLanguage(saved);
      return saved;
    },
    "Settings.setLanguage": async ([language]) => {
      const saved = asLanguageRecord(await call("settings.setLanguage", { language }));
      applyLanguage(saved);
      return saved;
    },
  };
}

/** The 5 shell commands + the 2 autostart commands; `workerWire.ts` spreads them next to `settingsHandlers` and `guarded` keeps only the wired keys. */
export function settingsShellHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  return {
    "Settings.notifications": async () => applyNotifications(await call("settings.notifications")),
    "Settings.updateNotifications": async ([next]) => {
      const n = (typeof next === "object" && next !== null ? next : {}) as Record<string, unknown>;
      // The op requires all four booleans; read the missing ones from the current shell state.
      const cur = applyNotifications(await call("settings.notifications"));
      const args = {
        enabled: typeof n.enabled === "boolean" ? n.enabled : cur.enabled,
        sound_enabled: typeof n.sound_enabled === "boolean" ? n.sound_enabled : cur.sound_enabled,
        privacy_mode: typeof n.privacy_mode === "boolean" ? n.privacy_mode : cur.privacy_mode,
        mute_groups: typeof n.mute_groups === "boolean" ? n.mute_groups : cur.mute_groups,
      };
      const saved = await call("settings.updateNotifications", args);
      applyNotifications(args);
      return saved;
    },
    "Settings.tray": async () => applyTray(await call("settings.tray")),
    "Settings.setCloseToTray": async ([enabled]) => {
      const saved = await call("settings.setCloseToTray", { enabled: enabled === true });
      applyTray({ close_to_tray: enabled === true });
      return saved;
    },
    "Settings.setDoNotDisturb": async ([enabled]) => {
      const saved = await call("settings.setDoNotDisturb", { enabled: enabled === true });
      applyTray({ dnd_enabled: enabled === true });
      return saved;
    },
    "Settings.autostart": () => autostartState(),
    "Settings.setAutostart": ([enabled]) => setAutostart(enabled === true),
  };
}
