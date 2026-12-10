/**
 * RS-V4 (#135): the Rul side of the core bridge. `RulCore` (native, #132) loads `librustsale_core` and calls its
 * exports; this file turns that into the `RulPort` that `coreRoute.ts` sends parity commands to.
 *
 * Rule: a command is in `RUL_PARITY` only when (1) a Rul export answers it with the legacy JSON shape (it has a
 * handler in `RUL_HANDLERS`) and (2) a test shows the same answer as the legacy core. Today no legacy command
 * meets both: `rustsale_conv_util` / `rustsale_conv_normalize` (#141) are pure helpers, while `Conversations.*`
 * read the database, which moves to Rul with #133 part A (CRM, timeline, inbox). Until then `RUL_PARITY` stays
 * empty, the library is never loaded, and every command goes to the legacy core.
 */
import { RulCore } from "rustsale/native";
import { RUL_PARITY, registerRulPort, type RulPort } from "./coreRoute";

/** One Rul command: gets the legacy arguments, answers the legacy JSON. */
export type RulHandler = (args: unknown[]) => Promise<unknown>;

/** Rul commands that can answer a legacy command, keyed `Module.command`. A key here is not yet in parity. */
export const RUL_HANDLERS: Readonly<Record<string, RulHandler>> = {};

/** `rustsale_conv_util`: phone / E.164 / JID helpers, MIME + reaction, channel parse, channel-set filter. */
export function convUtil(request: unknown): Promise<unknown> {
  return RulCore.convUtil(request);
}

/** `rustsale_conv_normalize`: one raw channel event or one Messenger batch to unified message(s). */
export function convNormalize(request: unknown): Promise<unknown> {
  return RulCore.convNormalize(request);
}

/** The parity keys that have no handler: must be empty, or the bridge would route a command nobody answers. */
export function parityWithoutHandler(
  parity: ReadonlySet<string>,
  handlers: Readonly<Record<string, RulHandler>>,
): string[] {
  return [...parity].filter((key) => handlers[key] === undefined).sort();
}

/** A port over `handlers`. A key without a handler throws instead of returning a made-up answer. */
export function portFor(handlers: Readonly<Record<string, RulHandler>>): RulPort {
  return {
    async call(module: string, command: string, args: unknown[]): Promise<unknown> {
      const handler = handlers[`${module}.${command}`];
      if (handler === undefined) throw new Error(`${module}.${command} has no Rul handler`);
      return handler(args);
    },
  };
}

/**
 * Loads the Rul core and registers the port, only when some command is in parity. Returns whether the port is
 * registered. A load failure leaves every command on the legacy core (never throws).
 */
export async function connectRulCore(
  parity: ReadonlySet<string> = RUL_PARITY,
  handlers: Readonly<Record<string, RulHandler>> = RUL_HANDLERS,
  load: () => unknown = () => RulCore.load(),
): Promise<boolean> {
  if (parity.size === 0) return false;
  if (parityWithoutHandler(parity, handlers).length > 0) return false;
  try {
    await load();
  } catch {
    return false;
  }
  registerRulPort(portFor(handlers));
  return true;
}
