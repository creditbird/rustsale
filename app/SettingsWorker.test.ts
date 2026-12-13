import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { onLocalEvent } from "./stores/coreEvents";
import {
  SETTINGS_AUTOSTART_KEYS,
  SETTINGS_KEYS,
  SETTINGS_NATIVE_FALLBACK,
  SETTINGS_SHELL_KEYS,
  settingsHandlers,
  settingsShellHandlers,
} from "./stores/settingsWorker";
import { resetShellSettings, shellNotifications, shellTray, shouldHideOnClose } from "./stores/shellSettings";
import { WorkerError } from "./worker/errors";
import { laneOf } from "./worker/pool";

type Call = { op: string; args: Record<string, unknown> | undefined };

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

test("the base slice answers 4 Settings commands; the 5 shell commands and 2 autostart commands are separate groups", () => {
  const h = settingsHandlers(fake(() => true).worker);
  expect([...SETTINGS_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(SETTINGS_KEYS).toHaveLength(4);
  const s = settingsShellHandlers(fake(() => true).worker);
  expect([...SETTINGS_SHELL_KEYS, ...SETTINGS_AUTOSTART_KEYS].sort()).toEqual(Object.keys(s).sort());
  expect(SETTINGS_SHELL_KEYS).toEqual([
    "Settings.notifications",
    "Settings.updateNotifications",
    "Settings.tray",
    "Settings.setCloseToTray",
    "Settings.setDoNotDisturb",
  ]);
  expect(SETTINGS_AUTOSTART_KEYS).toEqual(["Settings.autostart", "Settings.setAutostart"]);
  // Until the worker has the #303 ops, the shell commands are the ones that fall back to the native core.
  expect(SETTINGS_NATIVE_FALLBACK).toEqual(SETTINGS_SHELL_KEYS);
  for (const key of [...SETTINGS_SHELL_KEYS, ...SETTINGS_AUTOSTART_KEYS]) {
    expect(SETTINGS_KEYS).not.toContain(key);
    expect(h[key]).toBeUndefined();
  }
});

test("notifications and tray reads go to the #303 ops and fill the shell signals", async () => {
  resetShellSettings();
  const { worker, calls } = fake((op) =>
    op === "settings.notifications"
      ? { enabled: false, sound_enabled: true, privacy_mode: true, mute_groups: false }
      : { close_to_tray: false, dnd_enabled: true },
  );
  const h = settingsShellHandlers(worker);
  expect(await h["Settings.notifications"]?.([])).toEqual({
    enabled: false,
    sound_enabled: true,
    privacy_mode: true,
    mute_groups: false,
  });
  expect(await h["Settings.tray"]?.([])).toEqual({ close_to_tray: false, dnd_enabled: true });
  expect(calls.map((c) => c.op)).toEqual(["settings.notifications", "settings.tray"]);
  expect(shellNotifications().privacy_mode).toBe(true);
  expect(shellTray().dnd_enabled).toBe(true);
  expect(shouldHideOnClose()).toBe(false);
  resetShellSettings();
});

test("updateNotifications sends all four booleans (missing ones come from the stored value) and the signal follows only after the write", async () => {
  resetShellSettings();
  const { worker, calls } = fake((op) =>
    op === "settings.notifications"
      ? { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: true }
      : true,
  );
  const h = settingsShellHandlers(worker);
  const saved = await h["Settings.updateNotifications"]?.([{ enabled: true, sound_enabled: false, privacy_mode: true }]);
  expect(saved).toBe(true);
  expect(calls[calls.length - 1]).toEqual({
    op: "settings.updateNotifications",
    args: { enabled: true, sound_enabled: false, privacy_mode: true, mute_groups: true },
  });
  expect(shellNotifications()).toEqual({ enabled: true, sound_enabled: false, privacy_mode: true, mute_groups: true });
  resetShellSettings();
});

test("a failed write leaves the shell signals as they were", async () => {
  resetShellSettings();
  const { worker } = fake((op) => {
    if (op === "settings.setDoNotDisturb" || op === "settings.setCloseToTray") throw new WorkerError("APP_ERROR", "database is locked", true);
    return true;
  });
  const h = settingsShellHandlers(worker);
  let failed = 0;
  for (const [key, arg] of [["Settings.setDoNotDisturb", true], ["Settings.setCloseToTray", false]] as const) {
    try {
      await h[key]?.([arg]);
    } catch {
      failed += 1;
    }
  }
  expect(failed).toBe(2);
  expect(shellTray()).toEqual({ close_to_tray: true, dnd_enabled: false });
});

test("setCloseToTray and setDoNotDisturb pass { enabled }, keep the other flag, and DND emits tray-dnd-changed", async () => {
  resetShellSettings();
  const events: [string, unknown][] = [];
  const stop = onLocalEvent((name, payload) => {
    events.push([name, payload]);
  });
  const { worker, calls } = fake(() => true);
  const h = settingsShellHandlers(worker);
  expect(await h["Settings.setCloseToTray"]?.([false])).toBe(true);
  expect(await h["Settings.setDoNotDisturb"]?.([true])).toBe(true);
  expect(await h["Settings.setDoNotDisturb"]?.([true])).toBe(true);
  stop();
  expect(calls).toEqual([
    { op: "settings.setCloseToTray", args: { enabled: false } },
    { op: "settings.setDoNotDisturb", args: { enabled: true } },
    { op: "settings.setDoNotDisturb", args: { enabled: true } },
  ]);
  expect(shellTray()).toEqual({ close_to_tray: false, dnd_enabled: true });
  // Only the real change is announced.
  expect(events).toEqual([["tray-dnd-changed", true]]);
  resetShellSettings();
});

test("currency reads and updates pass snake_case members and return the saved record", async () => {
  const { worker, calls } = fake((op) =>
    op === "settings.currency"
      ? { base_currency: "VND", exchange_rate: 25400 }
      : { base_currency: "USD", exchange_rate: 26000 },
  );
  const h = settingsHandlers(worker);
  expect(await h["Settings.currency"]?.([])).toEqual({ base_currency: "VND", exchange_rate: 25400 });
  expect(await h["Settings.updateCurrency"]?.(["USD", 26000])).toEqual({ base_currency: "USD", exchange_rate: 26000 });
  expect(calls).toEqual([
    { op: "settings.currency", args: undefined },
    { op: "settings.updateCurrency", args: { base_currency: "USD", exchange_rate: 26000 } },
  ]);
});

test("language and setLanguage pass through { language } and also normalize a bare string", async () => {
  const { worker, calls } = fake((op, args) =>
    op === "settings.language" ? { language: "vi" } : (args?.language === "en" ? "en" : { language: "vi" }),
  );
  const h = settingsHandlers(worker);
  expect(await h["Settings.language"]?.([])).toEqual({ language: "vi" });
  expect(await h["Settings.setLanguage"]?.(["en"])).toEqual({ language: "en" });
  expect(await h["Settings.setLanguage"]?.(["vi"])).toEqual({ language: "vi" });
  expect(calls).toEqual([
    { op: "settings.language", args: undefined },
    { op: "settings.setLanguage", args: { language: "en" } },
    { op: "settings.setLanguage", args: { language: "vi" } },
  ]);
});

test("worker errors reach the caller unchanged and are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "Exchange rate must be a positive number", true);
  });
  let message = "";
  try {
    await settingsHandlers(worker)["Settings.updateCurrency"]?.(["VND", 0]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toBe("Exchange rate must be a positive number");
  expect(calls).toHaveLength(1);
});

test("laneOf sends routed settings reads to readers and writes to the writer", () => {
  for (const op of ["settings.currency", "settings.language"]) {
    expect(laneOf(op)).toBe("read");
  }
  for (const op of ["settings.updateCurrency", "settings.setLanguage"]) {
    expect(laneOf(op)).toBe("write");
  }
});
