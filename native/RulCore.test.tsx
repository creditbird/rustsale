// `nsh test` runs this in the headless runner linked with the crate: TSX -> RulCore -> abi_bridge ->
// the real `librustsale_core.so` built by `scripts/v4/build-rul-core.sh` (path in RUSTSALE_RUL_CORE_LIB).
import { expect, test } from "nsh/test";
import { RulCore } from "rustsale/native";

test("TSX calls a real Rul function through the C-ABI", async () => {
  const loaded = (await RulCore.load()) as { abiVersion: number };
  expect(loaded.abiVersion).toBe(1);
  expect(await RulCore.ping(20)).toBe(41);
});

test("deliberate Rul traps return 70..76 and the host keeps running", async () => {
  await RulCore.load();
  const report = (await RulCore.selfTest()) as {
    traps: { probe: string; status: number }[];
    aliveAfterTraps: boolean;
  };
  expect(report.traps.length).toBe(7);
  expect(report.traps.map((t) => t.status).sort((a, b) => a - b)).toEqual([70, 71, 72, 73, 74, 75, 76]);
  for (const trap of report.traps) {
    expect(trap.status).toBeGreaterThanOrEqual(70);
    expect(trap.status).toBeLessThanOrEqual(76);
  }
  expect(report.aliveAfterTraps).toBe(true);
  expect(await RulCore.ping(1)).toBe(3);
});
