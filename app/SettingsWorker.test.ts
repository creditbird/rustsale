import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { SETTINGS_KEYS, SETTINGS_NATIVE_FALLBACK, settingsHandlers } from "./stores/settingsWorker";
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

test("the slice answers 9 Settings commands; autostart and setAutostart stay native", () => {
  const h = settingsHandlers(fake(() => true).worker);
  expect([...SETTINGS_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(SETTINGS_KEYS).toHaveLength(9);
  for (const key of SETTINGS_NATIVE_FALLBACK) expect(SETTINGS_KEYS).not.toContain(key);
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

test("notifications picks the four boolean flags (keeping false, dropping junk) and returns null on write", async () => {
  const saved = { enabled: true, sound_enabled: false, privacy_mode: true, mute_groups: false };
  const { worker, calls } = fake((op) => (op === "settings.notifications" ? saved : true));
  const h = settingsHandlers(worker);
  expect(await h["Settings.notifications"]?.([])).toEqual(saved);
  expect(await h["Settings.updateNotifications"]?.([{ ...saved, junk: 1, extra: null }])).toBeNull();
  expect(calls).toEqual([
    { op: "settings.notifications", args: undefined },
    { op: "settings.updateNotifications", args: saved },
  ]);
});

test("tray reads and toggles pass enabled and answer null like v3", async () => {
  const state = { close_to_tray: true, dnd_enabled: false };
  const { worker, calls } = fake((op) => (op === "settings.tray" ? state : true));
  const h = settingsHandlers(worker);
  expect(await h["Settings.tray"]?.([])).toEqual(state);
  expect(await h["Settings.setCloseToTray"]?.([false])).toBeNull();
  expect(await h["Settings.setDoNotDisturb"]?.([true])).toBeNull();
  expect(calls).toEqual([
    { op: "settings.tray", args: undefined },
    { op: "settings.setCloseToTray", args: { enabled: false } },
    { op: "settings.setDoNotDisturb", args: { enabled: true } },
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

test("laneOf sends settings reads to readers and settings writes to the writer", () => {
  for (const op of ["settings.currency", "settings.notifications", "settings.tray", "settings.language"]) {
    expect(laneOf(op)).toBe("read");
  }
  for (const op of [
    "settings.updateCurrency",
    "settings.updateNotifications",
    "settings.setCloseToTray",
    "settings.setDoNotDisturb",
    "settings.setLanguage",
  ]) {
    expect(laneOf(op)).toBe("write");
  }
});
