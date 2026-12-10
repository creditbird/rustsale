// RS-V4 #135: the Rul port of the core bridge, with no library loaded (the real-core calls are in native/RulConv.test.tsx).
import { expect, test } from "nsh/test";
import {
  backendFor,
  forceBackend,
  registerRulPort,
  resetRoute,
  routed,
  RUL_PARITY,
  setParityForTests,
} from "./stores/coreRoute";
import {
  connectRulCore,
  parityWithoutHandler,
  portFor,
  RUL_HANDLERS,
} from "./stores/rulPort";

test("the shipped parity set is empty and every parity key has a handler", () => {
  expect(RUL_PARITY.size).toBe(0);
  expect(parityWithoutHandler(RUL_PARITY, RUL_HANDLERS)).toEqual([]);
});

test("a parity key without a handler is refused before any library is loaded", async () => {
  let loads = 0;
  const load = async () => { loads += 1; return {}; };
  expect(parityWithoutHandler(new Set(["Conversations.inboxPage"]), {})).toEqual(["Conversations.inboxPage"]);
  expect(await connectRulCore(new Set(["Conversations.inboxPage"]), {}, load)).toBe(false);
  expect(await connectRulCore(new Set(), {}, load)).toBe(false);
  expect(loads).toBe(0);
});

test("with a handler and a loaded core the command goes to Rul, a failed load stays legacy", async () => {
  resetRoute();
  const handlers = { "Conversations.markRead": async (a: unknown[]) => ({ from: "rul", a }) };
  const parity = new Set(["Conversations.markRead"]);
  setParityForTests(parity);
  const legacy = { markRead: async (_k: string) => ({ from: "legacy" }), inboxPage: async () => ({ from: "legacy" }) };
  const m = routed("Conversations", () => legacy);

  expect(await connectRulCore(parity, handlers, async () => { throw new Error("no library"); })).toBe(false);
  expect(((await m.markRead("k")) as unknown as { from: string }).from).toBe("legacy");

  expect(await connectRulCore(parity, handlers, async () => ({}))).toBe(true);
  expect(backendFor("Conversations.markRead")).toBe("rul");
  expect(((await m.markRead("k")) as unknown as { from: string }).from).toBe("rul");
  expect(((await m.inboxPage()) as unknown as { from: string }).from).toBe("legacy");
  forceBackend("Conversations.markRead", "legacy");
  expect(((await m.markRead("k")) as unknown as { from: string }).from).toBe("legacy");
  resetRoute();

  registerRulPort(portFor({}));
  let failed = "";
  try { await portFor({}).call("Conversations", "markRead", []); } catch (e) { failed = String(e); }
  expect(failed.includes("no Rul handler")).toBe(true);
  resetRoute();
});
