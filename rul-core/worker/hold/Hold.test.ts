// Used only by ../conformance/lifecycle.sh (crash case): opens the conformance app, prints the worker pid
// and keeps the app open until the script SIGKILLs the app's process.
import { expect, open, test } from "nsh/test";

test("lifecycle-hold: worker pid, app kept open", async () => {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("pid ")), { timeout: 5000 });
  const line = app.texts().find((t) => t.startsWith("pid ")) ?? "";
  console.log(`WORKER_PID ${line.split(" ")[1]}`);
  expect(line).toMatch(/^pid \d+ gen 1$/);
  await app.wait(20000);
});
