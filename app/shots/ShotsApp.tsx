// Entry of the screenshot rig: the app on a throwaway demo data folder (needs `RUSTSALE_DEMO=1` at build time).
// Run it with shots/run.sh; `nsh test` treats a file with this name as a component entry, so it opens
// this app and takes the steps from shots/steps.js on standard input.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Demo, Host } from "rustsale/native";
import { Shell } from "../Shell";

const dir = "/tmp/rustsale-v3-shots-data";

async function start() {
  await Demo.prepare(dir);
  await Host.start(dir);
  await Demo.seed();
}

start()
  .catch((e) => console.log(`rs-marker shots-seed-failed ${String(e)}`))
  .finally(() => mount(Shell));
