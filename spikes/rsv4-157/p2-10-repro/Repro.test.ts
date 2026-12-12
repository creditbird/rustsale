import { expect, open, test } from "nsh/test";
test("P2-10: process.spawn under this host", async () => {
  const app = await open("./App.tsx", { width: 800, height: 600 });
  await app.waitUntil(() => app.texts().some((t: string) => /spawn-ok|no-spawn|spawn-threw/.test(t)), { timeout: 20000 });
  console.log(`P210 ${JSON.stringify(app.texts())}`);
});
