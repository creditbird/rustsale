/**
 * RS-V4 #360 (1C): reactive base currency & exchange rate state, hydrated from `Settings.currency()`
 * on startup and updated immediately when `Settings.updateCurrency` saves.
 *
 * `DashboardScreen`, `PipelineScreen`, and `LeadsScreen` read `currencySettings()` reactively so
 * changing currency or exchange rate in Settings updates every money figure on screen at once.
 */
import { signal } from "nsh";
import { convertAmount, displayMoney } from "./dashboard";

export type BaseCurrency = "VND" | "USD";

export interface AppCurrencySettings {
  base_currency: BaseCurrency;
  exchange_rate: number;
}

export const DEFAULT_CURRENCY: AppCurrencySettings = {
  base_currency: "VND",
  exchange_rate: 25400,
};

export const currencySettings = signal<AppCurrencySettings>({ ...DEFAULT_CURRENCY });

/** Normalizes a worker/core currency record and writes it to `currencySettings`. */
export function applyCurrency(v: unknown): AppCurrencySettings {
  const cur = currencySettings();
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const rawBase = typeof o.base_currency === "string" ? o.base_currency.toUpperCase() : cur.base_currency;
  const base_currency: BaseCurrency = rawBase === "USD" ? "USD" : "VND";
  const rawRate = typeof o.exchange_rate === "number" ? o.exchange_rate : Number(o.exchange_rate);
  const exchange_rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : cur.exchange_rate;
  const next: AppCurrencySettings = { base_currency, exchange_rate };
  if (cur.base_currency !== next.base_currency || cur.exchange_rate !== next.exchange_rate) {
    currencySettings.set(next);
  }
  return next;
}

/** Resets currency settings to defaults (tests and disconnect). */
export function resetCurrency(): void {
  currencySettings.set({ ...DEFAULT_CURRENCY });
}

/**
 * Formats a lead/deal monetary value according to the active `currencySettings()`.
 *
 * - When the record is already in VND and the active base currency is VND, preserves the compact
 *   "15 tr" / plain VND display expected by Pipeline/Leads lists.
 * - Whenever the active base currency is USD, or the record currency differs from the active base
 *   currency, converts using `exchange_rate` and formats in `base_currency` with `displayMoney`.
 */
export function formatDisplayAmount(
  value: number | null,
  fromCurrency: string | null,
  settings: AppCurrencySettings = currencySettings(),
): string {
  if (!value) return "—";
  const from = fromCurrency && fromCurrency !== "" ? fromCurrency.toUpperCase() : "VND";
  if (settings.base_currency === "VND" && from === "VND") {
    return value >= 1_000_000 ? `${Math.round(value / 100_000) / 10} tr` : `${value}`;
  }
  const converted = convertAmount(value, from, settings.base_currency, settings.exchange_rate);
  return displayMoney(converted, settings.base_currency);
}

/**
 * Formats a Pipeline column's per-currency sums according to the active `currencySettings()`.
 *
 * - When `base_currency === "VND"` and every sum is in VND, preserves the compact `"35 tr"` display.
 * - Otherwise converts all currencies in the column into `base_currency` at `exchange_rate`.
 */
export function formatColumnSums(
  sums: ReadonlyMap<string, number>,
  settings: AppCurrencySettings = currencySettings(),
): string {
  let hasNonZero = false;
  let allVnd = true;
  let vndOnly = 0;
  let convertedTotal = 0;

  for (const [currency, amount] of sums) {
    if (amount <= 0) continue;
    hasNonZero = true;
    const norm = currency ? currency.toUpperCase() : "VND";
    if (norm !== "VND") allVnd = false;
    else vndOnly += amount;
    convertedTotal += convertAmount(amount, norm, settings.base_currency, settings.exchange_rate);
  }

  if (!hasNonZero) return "—";
  if (settings.base_currency === "VND" && allVnd) {
    return vndOnly >= 1_000_000 ? `${Math.round(vndOnly / 100_000) / 10} tr` : `${vndOnly}`;
  }
  return displayMoney(convertedTotal, settings.base_currency);
}
