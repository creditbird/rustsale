// Steps for `nsh test shots/ShotsApp.tsx --target gpui` (standard input; `app` is the opened app).
// shots/run.sh replaces __OUT__ with the output folder. 15 screens + 3 dialogs, light and dark, 1280x800 and 960x600.
const out = "__OUT__";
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
await app.wait(2500);
for (const scheme of ["light", "dark"]) {
  await app.setColorScheme(scheme);
  for (const [w, h] of [[1280, 800], [960, 600]]) {
    await app.setViewport(w, h);
    await app.wait(600);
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
  }
}
console.log("SHOTS-DONE");
