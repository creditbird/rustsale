// Screenshot rig for the design PRs (not a unit test: `nsh test` only runs *.test.tsx).
//   cd app && RUSTSALE_DEMO=1 SHOT_DIR=/path/to/out nsh test shots/Shots.shot.tsx --target gpui
// Takes all 15 screens and three dialogs in light and dark at 1280x800 and at the 960x600 minimum size.
import { open, test } from "nsh/test";
import { Host } from "rustsale/native";

const out = process.env.SHOT_DIR ?? "/tmp/rustsale-shots";
const dir = `/tmp/rustsale-v3-shots-${Date.now()}`;
const NAV_IDS = [
  "dashboard", "scraper", "leads", "categories", "conversation", "campaign_center", "template_center",
  "ai_approval", "facebook_hub", "outreach", "whatsapp_outreach", "email_outreach", "pipeline", "contacts", "settings",
];
// Dialogs: [shot name, screen to open first, the control that opens it].
const DIALOGS: Array<[string, string, string]> = [
  ["dialog-new-chat", "id:nav-conversation", "id:new-chat"],
  ["dialog-license", "id:nav-settings", "id:sidebar-license-btn"],
  ["dialog-lead-import", "id:nav-leads", "id:lead-import-open"],
];

for (const scheme of ["light", "dark"] as const) {
  for (const [w, h] of [[1280, 800], [960, 600]] as const) {
    test(`shots ${scheme} ${w}x${h}`, async () => {
      await Host.start(dir);
      const app = await open("./App.tsx", { colorScheme: scheme, width: w, height: h });
      await app.setViewport(w, h);
      for (const id of NAV_IDS) {
        await app.press(`id:nav-${id}`);
        await app.wait(900);
        await app.screenshot(`${out}/${id}-${scheme}-${w}.png`);
      }
      for (const [name, screen, opener] of DIALOGS) {
        await app.press(screen);
        await app.wait(300);
        await app.press(opener);
        await app.wait(600);
        await app.screenshot(`${out}/${name}-${scheme}-${w}.png`);
        await app.keyboard.press("escape");
        await app.wait(300);
      }
    });
  }
}
