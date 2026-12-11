// `nsh test` runs this in the headless runner linked with the crate: TSX -> RulCore -> abi_bridge ->
// the real `librustsale_core.so` built by `scripts/v4/build-rul-core.sh` (path in RUSTSALE_RUL_CORE_LIB).
import { expect, test } from "nsh/test";
import { RulCore } from "rustsale/native";

test("TSX loads the real Rul core and checks the ABI version", async () => {
  const loaded = (await RulCore.load()) as { abiVersion: number };
  expect(loaded.abiVersion).toBe(1);
});
