// leads.page latency through the TSX client (run alone: `nsh test Bench.test.ts --target tui`).
import { expect, open, test } from "nsh/test";

test("leads.page P50/P99 at 1/4/8/16 in flight", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press("role:button[Bench]");
  await app.waitUntil(() => app.shows("text:done Bench") || app.shows("text:failed Bench"), { timeout: 120000 });
  const texts = app.texts();
  console.log(`BENCH ${texts[texts.length - 1]}`);
  expect(app.shows("text:done Bench")).toBe(true);
});
