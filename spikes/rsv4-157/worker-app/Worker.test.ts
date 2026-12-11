// Runs against the real worker on a desktop development host:
//   PATH="<dir of rustsale-rul-worker>:$PATH" nsh test --target tui
// (headless runs have no `process`; the TUI host does, with a data directory per `open`).
import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

async function runScenario(name: string, timeout = 20000): Promise<{ app: App; r: Record<string, unknown> }> {
  const app = await open("./App.tsx", { width: 1600, height: 1200 });
  await app.press(`role:button[${name}]`);
  await app.waitUntil(() => app.shows(`text:done ${name}`) || app.shows(`text:failed ${name}`), { timeout });
  const texts = app.texts();
  const raw = texts[texts.length - 1];
  console.log(`${name}: ${raw.length > 600 ? raw.slice(0, 600) + "…" : raw}`);
  expect(app.shows(`text:done ${name}`)).toBe(true);
  return { app, r: JSON.parse(raw) };
}

test("ping, conv.normalize and leads.page round trip", async () => {
  const { r } = await runScenario("Smoke");
  expect(r).toMatchObject({ pong: "pong", channel: "messenger", items: 3, total: 3, lower: "xin chào", unknown: -104 });
  expect(r.missing).toBe("APP_ERROR: Database query error: Query returned no rows");
});

test("16 concurrent calls are multiplexed by id", async () => {
  const { r } = await runScenario("Concurrent");
  expect(r.answered).toBe(16);
  expect(r.sizes).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  expect(r.inFlight).toBe(0);
});

test("a malformed line gets an error reply and the worker stays up", async () => {
  const { r } = await runScenario("Malformed");
  expect(r.pong).toBe("pong");
  expect(r.samePid).toBe(true);
  expect(r.strays).toEqual([
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}',
    '{"id":null,"err":{"code":-107,"message":"id must be a number, string or null (max 128 bytes)"}}',
    '{"id":7,"err":{"code":-100,"message":"invalid request"}}',
  ]);
});

test("a crash rejects pending calls and the client restarts the worker", async () => {
  const { r } = await runScenario("Crash");
  expect(r.other).toEqual([]);
  expect((r.rejected as number) + (r.resolved as number)).toBe(16);
  expect(r.rejected as number).toBeGreaterThan(0);
  expect(r.restarted).toBe(true);
  expect(r.pong).toBe("pong");
});

test("payloads near the limits", async () => {
  const { r } = await runScenario("Limits");
  expect(r.near512k).toBe(500 * 1024);
  expect(r.over512k).toBe("REQUEST_TOO_LARGE");
  expect(r.write1200k).toBe("ERR_NSH_QUOTA_EXCEEDED");
  expect(r.pongAfter).toBe("pong");
  expect(r.strays).toEqual([
    '{"id":null,"err":{"code":-100,"message":"invalid request"}}',
    '{"id":null,"err":{"code":-106,"message":"request line longer than 1048576 bytes"}}',
  ]);
});
