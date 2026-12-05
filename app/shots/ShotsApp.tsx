// Entry of the screenshot rig: the app on a throwaway demo data folder (needs `RUSTSALE_DEMO=1` at build time).
// Shots.test.tsx opens it with the size and colour scheme of each shot (`open` sets the GPUI window's viewport).
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Demo, Host } from "rustsale/native";
import { Shell } from "../Shell";

async function start() {
  // Demo data may only be seeded under the system temp folder (TMPDIR), so ask the host where that is.
  const dir = `${await Demo.tempDir()}/rustsale-v3-shots-data`;
  await Demo.prepare(dir);
  await Host.start(dir);
  await Demo.seed();
}

start()
  .catch((e) => console.log(`rs-marker shots-seed-failed ${String(e)}`))
  .finally(() => mount(Shell));
