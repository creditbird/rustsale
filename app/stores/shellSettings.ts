/**
 * RS-V4 #184 (NSH-1): the desktop shell state that v3 kept in memory (`NotificationManager`, `TrayState`),
 * now held as TSX signals and persisted through the `settings.*` worker ops of #303.
 *
 * When `native/` goes away its RAM state goes with it, so the shell reads these signals (close to tray,
 * do-not-disturb, notification sound/privacy) instead of asking the native core. The Settings commands in
 * `settingsWorker.ts` write the database first and update the signals only after the write succeeded.
 *
 * Pure TSX (no native import) so `workerWire.ts` and its tests stay buildable without a Rust core.
 */
import { signal } from "nsh";
import { emitCoreEvent } from "./coreEvents";

export interface ShellNotifications {
  enabled: boolean;
  sound_enabled: boolean;
  privacy_mode: boolean;
  mute_groups: boolean;
}

export interface ShellTray {
  close_to_tray: boolean;
  dnd_enabled: boolean;
}

/** The defaults the worker ops answer on a fresh database (`docs/v4/rul-core-db.md`). */
export const DEFAULT_NOTIFICATIONS: ShellNotifications = {
  enabled: true,
  sound_enabled: true,
  privacy_mode: false,
  mute_groups: false,
};
export const DEFAULT_TRAY: ShellTray = { close_to_tray: true, dnd_enabled: false };

const notifications = signal<ShellNotifications>({ ...DEFAULT_NOTIFICATIONS });
const tray = signal<ShellTray>({ ...DEFAULT_TRAY });

/** The shell reads these; a read of the signal inside an effect re-runs it when the setting changes. */
export const shellNotifications = notifications;
export const shellTray = tray;

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/** Reads a worker `settings.notifications` answer into the shell state; a missing member keeps the current one. */
export function applyNotifications(v: unknown): ShellNotifications {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const cur = notifications();
  const next: ShellNotifications = {
    enabled: bool(o.enabled, cur.enabled),
    sound_enabled: bool(o.sound_enabled, cur.sound_enabled),
    privacy_mode: bool(o.privacy_mode, cur.privacy_mode),
    mute_groups: bool(o.mute_groups, cur.mute_groups),
  };
  notifications.set(next);
  return next;
}

/** Reads a worker `settings.tray` answer into the shell state; `tray-dnd-changed` is emitted when do-not-disturb moved. */
export function applyTray(v: unknown): ShellTray {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const cur = tray();
  const next: ShellTray = {
    close_to_tray: bool(o.close_to_tray, cur.close_to_tray),
    dnd_enabled: bool(o.dnd_enabled, cur.dnd_enabled),
  };
  tray.set(next);
  if (next.dnd_enabled !== cur.dnd_enabled) emitCoreEvent("tray-dnd-changed", next.dnd_enabled);
  return next;
}

/** True when closing the main window should hide it to the tray (v3 `should_hide_on_close`). */
export function shouldHideOnClose(): boolean {
  return tray().close_to_tray;
}

/** Back to the defaults (tests; also used when the worker is disconnected). */
export function resetShellSettings(): void {
  notifications.set({ ...DEFAULT_NOTIFICATIONS });
  tray.set({ ...DEFAULT_TRAY });
}
