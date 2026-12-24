// RS #625: four layouts that broke at the 960x600 minimum window.
import { expect, open, test } from "nsh/test";
import { Leads } from "./stores/coreBridge";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";

async function openApp(tag: string, width: number, height: number, nav: string) {
  const dir = `/tmp/rsale-625-${tag}-${width}-${Date.now()}`;
  await Demo.prepare(dir);
  await startTestCore(dir);
  await Demo.seed();
  for (let i = 1; i <= 3; i++) await Leads.add({ name: `Khách Mẫu ${i}`, company: "Công ty Mẫu", phone: "0901000000", status: "New" });
  const app = await openTestApp();
  await app.setViewport(width, height);
  await app.waitFor("id:sidebar");
  await app.press(`id:nav-${nav}`);
  return app;
}

type App = Awaited<ReturnType<typeof openApp>>;
const frame = async (app: App, id: string) => app.layout(`id:${id}`)!;

async function headerFrames(app: App, keys: string[]) {
  const out = [];
  for (const key of keys) out.push(await frame(app, `sort-${key}`));
  return out;
}

test("960x600: the lead table with the detail panel open has no overlapping headers", async () => {
  const app = await openApp("leads", 960, 600, "leads");
  await app.waitFor("id:lead-row-2");
  await app.press("id:lead-row-2");
  await app.waitFor("id:lead-detail");
  await app.waitUntil(() => !app.shows("id:sort-owner"), { timeout: 3000 });
  expect(app.shows("id:sort-company")).toBe(false);
  expect(app.shows("id:sort-value")).toBe(false);
  const [name, status] = await headerFrames(app, ["name", "status"]);
  expect(name.width).toBeGreaterThanOrEqual(60);
  expect(name.x + name.width).toBeLessThanOrEqual(status.x);
});

test("1280x800: the lead table keeps every column beside the detail panel", async () => {
  const app = await openApp("leads", 1280, 800, "leads");
  await app.waitFor("id:lead-row-2");
  await app.press("id:lead-row-2");
  await app.waitFor("id:lead-detail");
  for (const key of ["name", "company", "status", "owner", "value"]) expect(app.shows(`id:sort-${key}`)).toBe(true);
});

for (const [width, height, inboxStays] of [[960, 600, false], [1280, 800, true]] as const) {
  test(`${width}x${height}: the chat stays readable with the info drawer open`, async () => {
    const app = await openApp("chat", width, height, "conversation");
    await app.waitFor("Jordan Smith");
    await app.press("Jordan Smith");
    await app.waitFor("id:conv-info-drawer-toggle");
    await app.press("id:conv-info-drawer-toggle");
    await app.waitFor("id:conv-info-drawer");
    await app.waitUntil(() => app.shows("id:inbox-pane") === inboxStays, { timeout: 3000 });
    expect((await frame(app, "chat-pane")).width).toBeGreaterThanOrEqual(360);
    await app.press("id:conv-info-drawer-toggle");
    await app.waitUntil(() => !app.shows("id:conv-info-drawer") && app.shows("id:inbox-pane"), { timeout: 3000 });
  });
}

for (const [nav, prefix] of [["outreach", "zalo"], ["email_outreach", "email"]] as const) {
  test(`960x600: ${prefix} selected-lead count stays inside the window`, async () => {
    const app = await openApp(prefix, 960, 600, nav);
    await app.waitUntil(() => app.shows(`id:${prefix}-count`) && app.texts().some((t) => t.startsWith("Đã chọn")), { timeout: 3000 });
    const count = await frame(app, `${prefix}-count`);
    expect(count.x + count.width).toBeLessThanOrEqual(960);
  });
}

test("strategy cards are as tall as their own text", async () => {
  const app = await open("./harness/StrategyPickerApp.tsx");
  await app.waitFor("id:p-strategy-sticky");
  const oneLine = app.layout("id:p-strategy-round_robin")!;
  const twoLines = app.layout("id:p-strategy-sticky")!;
  expect(twoLines.height).toBeGreaterThan(oneLine.height + 8);
});
