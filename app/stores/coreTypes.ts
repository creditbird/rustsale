/**
 * RS-V4 (#190b): the pure-TSX shape of the core namespaces `coreBridge.ts` exports.
 *
 * The legacy native core module (removed with #190) used to supply both the types and the last-resort implementation
 * of every command. With it gone, a command is answered by the registered port (worker or engine, `coreRoute.ts`), and the
 * legacy side of `routed()` is `unavailableCore(name)`: it fails closed with a `CoreError("unavailable", ...)`
 * instead of touching anything, so a command that nothing wires can never succeed silently.
 */
import { CoreError } from "./coreError";

/** One core command: positional arguments in, the legacy answer (a value or a promise of one) out. */

export type CoreCommand = (...args: any[]) => any;

/** A core namespace: any command name the screens call, answered through `coreRoute.ts`. */
export type CoreNamespace = { readonly [command: string]: CoreCommand };

/**
 * The fail-closed legacy side of `routed(name, ...)`: every command throws `CoreError("unavailable", ...)`
 * (the code `failure()` in `core.ts` already shows as "the core is not running"). Used when no port is registered
 * or the key is not wired, so a missing wire is loud rather than an empty answer.
 */
export function unavailableCore(name: string): CoreNamespace {
  return new Proxy({} as { [command: string]: CoreCommand }, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return () => {
        throw new CoreError("unavailable", `${name}.${prop} has no core wired (no worker or engine port is registered)`);
      };
    },
  });
}
