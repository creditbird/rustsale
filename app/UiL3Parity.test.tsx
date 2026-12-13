// The v2 Zalo screen only runs the batched campaign export; the single-account export is gone.
import { expect, test } from "nsh/test";
import { Campaigns } from "./stores/coreBridge";
import { CAMPAIGN_KEYS, CAMPAIGN_NATIVE_FALLBACK } from "./stores/campaignsWorker";
import { ENGINE_BRIDGE_KEYS } from "./stores/engineBridge";

test("Zalo exposes the batched campaign export and not the single-account one", () => {
  const exports = Campaigns as unknown as Record<string, unknown>;
  expect(typeof exports.startZaloOutreach).toBe("function");
  expect("sendZaloOutreach" in exports).toBe(false);
  expect(ENGINE_BRIDGE_KEYS).toContain("Campaigns.startZaloOutreach");
  expect([...CAMPAIGN_KEYS, ...CAMPAIGN_NATIVE_FALLBACK, ...ENGINE_BRIDGE_KEYS]).not.toContain("Campaigns.sendZaloOutreach");
});
