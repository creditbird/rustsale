import { expect, open, test } from "nsh/test";

test("P2-7: process.spawn round-trip latency", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press("role:button[Run]");
  await app.waitUntil(() => app.shows("text:done") || app.shows("text:failed"), { timeout: 120000 });
  const texts = app.texts();
  console.log(`P27 ${texts[texts.length - 1]}`);
  expect(app.shows("text:done")).toBe(true);
});
