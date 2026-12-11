// Prints the worker's pid for lifecycle.sh, which checks from outside that the child is gone once
// the app ends (normal exit); the crash case is ../lifecycle-hold/Hold.test.ts.
import { expect, open, test } from "nsh/test";

async function workerPid(): Promise<void> {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("pid ")), { timeout: 5000 });
  const line = app.texts().find((t) => t.startsWith("pid ")) ?? "";
  console.log(`WORKER_PID ${line.split(" ")[1]}`);
  expect(line).toMatch(/^pid \d+ gen 1$/);
}

test("lifecycle: worker pid", async () => {
  await workerPid();
});
