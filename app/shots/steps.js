// Steps for `nsh test shots/ShotsApp.tsx --target gpui` (standard input; `app` is the opened app).
// shots/run.sh fills in __OUT__, __SCHEME__, __W__, __H__ and __PART__ and calls it once per part: the test
// runner ends a step script after 30 s, so a part holds at most 8 shots.
const out = "__OUT__";
const scheme = "__SCHEME__";
const w = Number("__W__");
const h = Number("__H__");
const part = "__PART__";
const NAV_IDS = [
  "dashboard", "scraper", "leads", "categories", "conversation", "campaign_center", "template_center",
  "ai_approval", "facebook_hub", "outreach", "whatsapp_outreach", "email_outreach", "pipeline", "contacts", "settings",
];
// Dialogs: [shot name, screen to open first, the control that opens it].
const DIALOGS = [
  ["dialog-new-chat", "id:nav-conversation", "id:new-chat"],
  ["dialog-license", "id:nav-settings", "id:sidebar-license-btn"],
  ["dialog-lead-import", "id:nav-leads", "id:lead-import-open"],
];
await app.setColorScheme(scheme);
await app.setViewport(w, h);
await app.wait(1500);
if (part === "screens-a" || part === "screens-b") {
  const ids = part === "screens-a" ? NAV_IDS.slice(0, 8) : NAV_IDS.slice(8);
  for (const id of ids) {
    await app.press(`id:nav-${id}`);
    await app.wait(700);
    await app.screenshot(`${out}/${id}-${scheme}-${w}.png`);
  }
} else {
  for (const [name, screen, opener] of DIALOGS) {
    await app.press(screen);
    await app.wait(300);
    await app.press(opener);
    await app.wait(500);
    await app.screenshot(`${out}/${name}-${scheme}-${w}.png`);
    await app.keyboard.press("escape");
    await app.wait(300);
  }
}
console.log("SHOTS-DONE");
