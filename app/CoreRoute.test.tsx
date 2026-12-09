import { expect, test } from "nsh/test";
import {
  backendFor,
  forceBackend,
  registerRulPort,
  resetRoute,
  routed,
  RUL_PARITY,
  setMode,
  setParityForTests,
} from "./stores/coreRoute";

const calls: string[] = [];
const legacy = {
  inboxPage: async (q: unknown) => { calls.push("legacy.inboxPage"); return { from: "legacy", q }; },
  markRead: async (k: string) => { calls.push("legacy.markRead"); return k; },
};
const port = { call: async (m: string, c: string, a: unknown[]) => { calls.push(`rul.${m}.${c}`); return { from: "rul", a }; } };

test("legacy answers everything by default, even with a Rul port loaded (RUL_PARITY is empty)", async () => {
  resetRoute();
  calls.length = 0;
  expect(RUL_PARITY.size).toBe(0);
  registerRulPort(port);
  expect(backendFor("Conversations.inboxPage")).toBe("legacy");
  const m = routed("Conversations", () => legacy);
  const r = (await m.inboxPage({ sort: "recent" })) as { from: string };
  expect(r.from).toBe("legacy");
  expect(calls).toEqual(["legacy.inboxPage"]);
});

test("a command with parity goes to Rul once the port is loaded, the others stay legacy", async () => {
  resetRoute();
  calls.length = 0;
  setParityForTests(new Set(["Conversations.inboxPage"]));
  const m = routed("Conversations", () => legacy);
  // No port yet: parity alone must not break the app.
  expect(((await m.inboxPage({})) as { from: string }).from).toBe("legacy");
  registerRulPort(port);
  expect(((await m.inboxPage({ a: 1 })) as { from: string }).from).toBe("rul");
  expect(await m.markRead("k")).toBe("k");
  expect(calls).toEqual(["legacy.inboxPage", "rul.Conversations.inboxPage", "legacy.markRead"]);
});

test("the kill switch and a per-command override both work", async () => {
  resetRoute();
  calls.length = 0;
  registerRulPort(port);
  forceBackend("Conversations.markRead", "rul");
  const m = routed("Conversations", () => legacy);
  expect(((await m.markRead("k")) as unknown as { from: string }).from).toBe("rul");
  setMode("legacy");
  expect(await m.markRead("k")).toBe("k");
  resetRoute();
  expect(backendFor("Conversations.markRead")).toBe("legacy");
});

test("the legacy method is looked up on every call, so a replaced one wins", async () => {
  resetRoute();
  let impl: { markRead: (k: string) => Promise<string> } = { markRead: async () => "a" };
  const m = routed("Conversations", () => impl);
  expect(await m.markRead("k")).toBe("a");
  impl = { markRead: async () => "b" };
  expect(await m.markRead("k")).toBe("b");
  resetRoute();
});
