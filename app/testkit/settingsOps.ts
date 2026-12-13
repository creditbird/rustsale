/**
 * RS-V4 #335: the `settings.*` ops of `rustsale-rul-worker` as a table of rows, for tests that must run the real wiring
 * (`workerWire.ts` -> `settingsWorker.ts` -> `shellSettings.ts`) with `routeAll = false`.
 *
 * `SettingsDb` stands in for the `settings` rows of SQLite (`docs/v4/rul-core-db.md`): a write changes the row and a
 * read answers the row, so "saved to SQLite and read back" is checked against this table, never against a signal.
 * `settingsOps(db)` is the `FakeWorker` handler table; everything the other screens probe answers `-104 unsupported op`
 * (as an older worker binary does), so only the Settings groups, the OS login item and the engine commands get wired.
 */
import { DomainError, type OpHandler } from "./fakeWorker";

export interface SettingsDb {
  notifications: { enabled: boolean; sound_enabled: boolean; privacy_mode: boolean; mute_groups: boolean };
  tray: { close_to_tray: boolean; dnd_enabled: boolean };
  currency: { base_currency: string; exchange_rate: number };
  language: string;
  /** Every write op in order (`settings.setDoNotDisturb`, ...), so a test can tell a write from a read. */
  writes: { op: string; args: Record<string, unknown> }[];
}

export function newSettingsDb(): SettingsDb {
  return {
    notifications: { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false },
    tray: { close_to_tray: true, dnd_enabled: false },
    currency: { base_currency: "VND", exchange_rate: 25400 },
    language: "vi",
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
