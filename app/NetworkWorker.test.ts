import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { NETWORK_KEYS, networkHandlers } from "./stores/networkWorker";
import { WorkerError } from "./worker/errors";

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

test("the handlers answer exactly the three network reads", () => {
  const h = networkHandlers(fake(() => null).worker);
  expect(Object.keys(h).sort()).toEqual([...NETWORK_KEYS].sort());
});

test("groupMembers sends the positional conversation id by name and returns the worker's rows untouched", async () => {
  const rows = [{ identity_id: 3, external_id: "u1", display_name: "An", avatar_url: null, participant_role: "admin", lead_id: null, lead_name: null, categories: [{ id: 1, name: "VIP" }] }];
  const { worker, calls } = fake(() => rows);
  const h = networkHandlers(worker);
  expect(await h["ConversationNetwork.groupMembers"]?.([42])).toEqual(rows);
  expect(calls).toEqual([{ op: "conversationNetwork.groupMembers", args: { conversationId: 42 } }]);
});

test("groupMembers passes a worker error (negative id) to the screen as it came", async () => {
  const { worker } = fake(() => {
    throw new WorkerError(-100, "conversationId must not be negative", false);
  });
  let caught: unknown = null;
  try {
    await networkHandlers(worker)["ConversationNetwork.groupMembers"]?.([-1]);
  } catch (e) {
    caught = e;
  }
  expect(caught instanceof WorkerError).toBe(true);
  expect((caught as WorkerError).code).toBe(-100);
});

test("whatsappAccounts and Zalo.accounts take no arguments and keep the v3 key names", async () => {
  const wa = [{ id: 1, provider_account_key: "84900", display_name: "Shop", phone_number: null }];
  const zalo = [{ accountKey: "z1", displayName: "Shop", avatar: null, authStatus: "ok", authCheckedAt: null, authError: null, runtimeStatus: "connected", lastConnectedAt: null, lastError: null }];
  const { worker, calls } = fake((op) => (op === "zalo.accounts" ? zalo : wa));
  const h = networkHandlers(worker);
  expect(await h["ConversationNetwork.whatsappAccounts"]?.([])).toEqual(wa);
  expect(await h["Zalo.accounts"]?.([])).toEqual(zalo);
  expect(calls).toEqual([
    { op: "conversationNetwork.whatsappAccounts", args: undefined },
    { op: "zalo.accounts", args: undefined },
  ]);
});
