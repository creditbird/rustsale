// Shared screenshot rig runner (nsh 0.8.1, GPUI): every screen and three dialogs, Daylight/Midnight, 1280x800 and 960x600.
// Kept free of native-module imports because `nsh test --target gpui` runs the test driver outside the GPUI host.
// Headless CI imports this from Shots.test.tsx with `enabled = false` (`test.skip`); shots/run.sh generates a temporary
// entry calling `registerShots(true, only)` for `--target gpui`.
import { open, test } from "nsh/test";

// Shots go to `shots/out` (run.sh links it to the output folder; `screenshot` paths are relative to the current directory).
const OUT = "shots/out";
const NAV_IDS = [
  "dashboard", "scraper", "leads", "categories", "conversation", "campaign_center", "template_center",
  "facebook_hub", "outreach", "whatsapp_outreach", "email_outreach", "pipeline", "contacts", "settings",
];
// Dialogs: [shot name, screen to open first, the control that opens it].
const DIALOGS = [
  ["dialog-new-chat", "id:nav-conversation", "id:new-chat"],
  ["dialog-license", "id:nav-settings", "id:sidebar-license-btn"],
  ["dialog-lead-import", "id:nav-leads", "id:lead-import-open"],
];
// Screens whose rows got a focus ring in N2 (sort-*, contact-sort-*, msg-pin-*, job-*): Tab into them.
const FOCUS_SCREENS = ["leads", "contacts", "conversation", "scraper"];
const SCHEMES = ["light", "dark"] as const;
const SIZES = [[1280, 800], [960, 600]] as const;

export function registerShots(enabled: boolean, onlyRaw = "") {
  const wanted = onlyRaw.split(",").filter(Boolean); // e.g. "dashboard,leads": only those screens
  const run = enabled ? test : test.skip;
  for (const scheme of SCHEMES) {
    for (const [w, h] of SIZES) {
      run(`shots ${scheme} ${w}x${h}`, async () => {
        const app = await open("./ShotsApp.tsx", { width: w, height: h, colorScheme: scheme });
        await app.waitUntil(
          () => app.shows("id:nav-dashboard") || app.shows("id:shots-seed-failed"),
          { timeout: 15_000 },
        );
        if (app.shows("id:shots-seed-failed")) {
          throw new Error(app.texts().join(" ") || "Demo.seed() failed in ShotsApp");
        }
        await app.wait(1500);
        const only = (name: string) => wanted.length === 0 || wanted.includes(name);
        // Optional per-screen selection so master-detail screens show populated sample details instead of empty panes.
        const PRE_SHOT_SELECT: Record<string, string> = {
          scraper: "id:job-demo-job-1",
          categories: "id:cat-open-1",
          conversation: "id:inbox-lead:1",
        };
        for (const id of NAV_IDS.filter(only)) {
          await app.press(`id:nav-${id}`);
          await app.wait(700);
          const pick = PRE_SHOT_SELECT[id];
          if (pick && app.shows(pick)) {
            await app.press(pick);
            await app.wait(600);
          }
          await app.screenshot(`${OUT}/${id}-${scheme}-${w}x${h}.png`);
        }
        if (wanted.length > 0) return;
        for (const [name, screen, opener] of DIALOGS) {
          await app.press(screen);
          await app.wait(300);
          await app.press(opener);
          await app.wait(500);
          await app.screenshot(`${OUT}/${name}-${scheme}-${w}x${h}.png`);
          await app.keyboard.press("escape");
          await app.wait(300);
        }
        if (w !== 1280) return; // focus rings at desktop size only
        for (const id of FOCUS_SCREENS) {
          await app.press(`id:nav-${id}`);
          await app.wait(500);
          for (let n = 1; n <= 6; n++) {
            await app.keyboard.press("tab");
            if (n === 3 || n === 6) {
              await app.wait(200);
              await app.screenshot(`${OUT}/focus-${id}-tab${n}-${scheme}-${w}x${h}.png`);
            }
          }
        }
      }, 900_000);
    }
  }
}
