/**
 * RS #619: NSH (0.10.1, 0.11.0) clips descenders (g y p q j) on Linux when a `Text` has no explicit line height.
 * The Shell root sets `leading-[1.25]`, which every screen and dialog inherits.
 *
 * Run: cd app && nsh test --trace MolIssue619DescenderClip.test.tsx
 */
import { expect, test } from "nsh/test";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rs-619-descender-clip-${Date.now()}`;

test("RS #619: text inherits the root line height and fixed list rows keep their height", async () => {
  await startTestCore(dir);
  const app = await openTestApp({ width: 1280, height: 800 });
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-title");
  // 18px text: 21 with the natural line height, 22 with the inherited 1.25.
  expect(app.layout("id:inbox-title")?.height).toBe(22);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-row-1");
  expect(app.layout("id:lead-row-1")?.height).toBe(40);
});
