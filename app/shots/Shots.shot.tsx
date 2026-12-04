// Screenshot rig for the design PRs (not a unit test: `nsh test` only runs *.test.tsx).
//   cd app && RUSTSALE_DEMO=1 SHOT_DIR=/path/to/out nsh test shots/Shots.shot.tsx --target gpui
// Takes the six focus screens in light and dark at 1280x800 and at the 960x600 minimum size.
import { open, test } from "nsh/test";
import { Host } from "rustsale/native";

const out = process.env.SHOT_DIR ?? "/tmp/rustsale-shots";
const dir = `/tmp/rustsale-v3-shots-${Date.now()}`;
const SCREENS: Array<[string, string]> = [
  ["conversation", "id:nav-conversation"],
  ["leads", "id:nav-leads"],
  ["pipeline", "id:nav-pipeline"],
  ["campaign", "id:nav-campaign_center"],
  ["settings", "id:nav-settings"],
];

for (const scheme of ["light", "dark"] as const) {
  for (const [w, h] of [[1280, 800], [960, 600]] as const) {
    test(`shots ${scheme} ${w}x${h}`, async () => {
      await Host.start(dir);
      const app = await open("./App.tsx", { colorScheme: scheme, width: w, height: h });
      await app.setViewport(w, h);
      for (const [name, sel] of SCREENS) {
        await app.press(sel);
        await app.wait(900);
        await app.screenshot(`${out}/${name}-${scheme}-${w}.png`);
      }
      await app.press("id:sidebar-license-btn");
      await app.wait(600);
      await app.screenshot(`${out}/license-${scheme}-${w}.png`);
    });
  }
}
