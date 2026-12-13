/**
 * RS-V4 (#135): the pure routing rules of the core bridge. No native import, so it tests without a core.
 *
 * Every UI call to the core goes through `coreBridge.ts`. For each command (`Module.command`) the bridge asks
 * `backendFor` which core answers it: the legacy `rustsale-core` (the default) or the Rul v1.2 core.
 * A command moves to Rul only after it reached parity: add its key to `RUL_PARITY`.
 */

export type Backend = "legacy" | "rul";

/** `auto` follows `RUL_PARITY`; `legacy` is the kill switch that sends every command back to the old core. */
export type Mode = "auto" | "legacy";

/**
 * A command that came back from the Rul core with the same answer as the legacy core, as `Module.command`.
 * Empty on purpose until the Rul commands of #132/#133/#134 pass their parity checks.
 */
export const RUL_PARITY: ReadonlySet<string> = new Set<string>([]);

/** The Rul side of the C-ABI as the bridge sees it: one call per command, answering the legacy JSON shape. */
export interface RulPort {
  call(module: string, command: string, args: unknown[]): Promise<unknown>;
}

let port: RulPort | null = null;
let mode: Mode = "auto";
const forced = new Map<string, Backend>();
let parity: ReadonlySet<string> = RUL_PARITY;
/** Commands the worker wiring (`workerWire.ts`) sends to the port. Kept apart from `RUL_PARITY`, which stays the parity-run set. */
const wired = new Set<string>();
/** Tests only: route every `routed()` command through `port` while keeping `viaPort()` on explicit `wired` keys. */
let routeAll = false;

/** Registers the Rul side (the native glue of #132 does this once it can load `librustsale_core`). */
export function registerRulPort(next: RulPort | null): void {
  port = next;
}

export function setMode(next: Mode): void {
  mode = next;
}

/** Forces one command to a core (tests and parity runs); `null` removes the override. */
export function forceBackend(key: string, backend: Backend | null): void {
  if (backend === null) forced.delete(key);
  else forced.set(key, backend);
}

/** Replaces the parity set (tests only). */
export function setParityForTests(next: ReadonlySet<string>): void {
  parity = next;
}

/** Sends these commands to the registered port (the worker). `setMode("legacy")` still sends them back. */
export function routeToPort(keys: Iterable<string>): void {
  for (const key of keys) wired.add(key);
}

/** Stops sending the wired commands to the port (the worker went away). */
export function clearWired(): void {
  wired.clear();
}

/** Tests only: route every `routed()` command through the registered port (does not alter `viaPort()`). */
export function setRouteAllForTests(enabled: boolean): void {
  routeAll = enabled;
}

/** Puts every switch back to its default: legacy answers everything. */
export function resetRoute(): void {
  port = null;
  mode = "auto";
  forced.clear();
  wired.clear();
  parity = RUL_PARITY;
  routeAll = false;
}

/** The port, or null when the Rul core is not loaded. */
export function rulPort(): RulPort | null {
  return port;
}

/** Which core answers `Module.command` right now. Legacy unless the Rul core is loaded and has parity. */
export function backendFor(key: string): Backend {
  if (mode === "legacy") return "legacy";
  if (port === null) return "legacy";
  const f = forced.get(key);
  if (f !== undefined) return f;
  return parity.has(key) || wired.has(key) ? "rul" : "legacy";
}

/**
 * Calls a command that only the worker has (a cursor page, a batch read), or returns `null` when the worker does
 * not answer it right now (not started, unsupported op, `setMode("legacy")`). The caller then reads the legacy
 * all-rows command and pages the answer itself (`crmPages.ts`). The key is `Module.command`.
 */
export function viaPort(key: string, args: unknown[]): Promise<unknown> | null {
  const p = port;
  if (p === null || backendFor(key) !== "rul") return null;
  const dot = key.indexOf(".");
  return p.call(key.slice(0, dot), key.slice(dot + 1), args);
}

/**
 * Wraps one legacy native module so each command picks its core at call time.
 * The legacy method is looked up on every call (never cached), so a test stub that replaces it still wins.
 */
export function routed<M extends object>(name: string, legacy: () => M): M {
  return new Proxy({} as M, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return (...args: unknown[]) => {
        const key = `${name}.${prop}`;
        const p = port;
        if (p !== null && (routeAll || backendFor(key) === "rul")) return p.call(name, prop, args);
        const target = legacy() as Record<string, unknown>;
        const fn = target[prop];
        if (typeof fn !== "function") throw new Error(`${key} is not a native command`);
        return (fn as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
