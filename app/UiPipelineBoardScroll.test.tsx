// Headless: the Pipeline board (5 stage columns) scrolls sideways when the window is narrower than the board (#105),
// and the Leads status pill stays on one line at the 960x600 minimum window.
import { expect, test } from "nsh/test";
import { Deals, Leads } from "./stores/coreBridge";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v3-ui-board-scroll-${Date.now()}`;
const LAST = "Won";

async function openBoard(width: number, height: number) {
  await startTestCore(dir);
  const leadId = (await Leads.add({ name: `Khách bảng ${Date.now()}`, company: "Công ty bảng", status: "New" })) as number;
  await Deals.create({ leadId, title: `Bảng ${Date.now()}`, value: 1_000_000, stage: LAST });
  const app = await openTestApp();
  await app.setViewport(width, height);
  await app.press("id:nav-pipeline");
  await app.waitFor("id:pipe-board");
  await app.waitFor(`id:pipe-col-${LAST}`);
  return app;
}
const x = (app: Awaited<ReturnType<typeof openBoard>>, id: string): number => {
  const l = app.layout(id);
  if (!l) throw new Error(`no layout for ${id}`);
  return l.x;
};

for (const [w, h] of [[1280, 800], [960, 600]] as const) {
  test(`the board scrolls sideways to the last column at ${w}x${h}`, async () => {
    const app = await openBoard(w, h);
    const first = x(app, "id:pipe-col-Prospecting");
    const before = x(app, `id:pipe-col-${LAST}`);
    const viewport = app.layout("id:pipe-board");
    if (!viewport) throw new Error("no layout for the board");
    // The last column starts to the right of the visible area (the board overflows, as a kanban should).
    expect(before).toBeGreaterThan(viewport.x + viewport.width - 256);
    await app.scroll("id:pipe-board", 200);
    const middle = x(app, `id:pipe-col-${LAST}`);
    expect(middle).toBeLessThan(before);
    expect(x(app, "id:pipe-col-Prospecting")).toBeLessThan(first);
    // Scrolled to the end, the last column (256 wide) lies inside the board.
    await app.scroll("id:pipe-board", 2000);
    const after = x(app, `id:pipe-col-${LAST}`);
    expect(after).toBeLessThan(middle);
    expect(after + 256).toBeLessThanOrEqual(viewport.x + viewport.width + 1);
    await app.scroll("id:pipe-board", -2000);
    expect(x(app, "id:pipe-col-Prospecting")).toBe(first);
  });
}

test("the Leads status pill 'Đang chăm sóc' stays on one line at 960x600", async () => {
  await startTestCore(dir);
  const name = `Khách chăm ${Date.now()}`;
  await Leads.add({ name, company: "Công ty chăm", status: "Đang chăm sóc" });
  const app = await openTestApp();
  await app.setViewport(960, 600);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-list");
  await app.type("id:lead-search", name);
  await app.waitFor("text:Đang chăm sóc");
  const pill = app.layout("text:Đang chăm sóc");
  if (!pill) throw new Error("no layout for the pill text");
  // One line of 12 px text is about 16 px tall; two lines are 32 px.
  expect(pill.height).toBeLessThan(24);
});
