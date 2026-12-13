// Entry of the screenshot rig: the app on a throwaway demo data folder (needs `RUSTSALE_DEMO=1` at build time).
// ShotsApp opens only when the host environment sets `RS_SHOTS=1` (`Demo.shotsOnly()`).
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, Text } from "nsh";
import { Shell } from "../Shell";
import { startCore, switchDataDir } from "../stores/core";
import { enableWorker } from "../stores/workerWire";
import { Demo } from "../test/demoHarness";

async function start() {
  if (Demo.shotsOnly() === null) {
    throw new Error("RS_SHOTS=1 is required to run ShotsApp");
  }
  // Demo data may only be seeded under the system temp folder (TMPDIR), so ask the host where that is.
  const dir = `${await Demo.tempDir()}/rustsale-v3-shots-data`;
  await Demo.prepare(dir);
  enableWorker();
  await switchDataDir(dir);
  await startCore();
  await Demo.seed();
}

start()
  .then(() => mount(Shell))
  .catch((e) => {
    const msg = `shots-seed-failed: ${String(e)}`;
    console.log(`rs-marker ${msg}`);
    mount(() => <Text testID="shots-seed-failed">{msg}</Text>);
  });
