// P2-7 repro: cost of one process.spawn round trip (write one line, wait for it to come back on stdout).
// `cat` stands in for the worker: it answers in microseconds, so every millisecond measured is NSH's.
import { mount, signal, Text, View } from "nsh";

type Child = { pid: number; write(data: string): void; kill(): void; on(ev: string, cb: (a: never) => void): void };

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, min: +s[0].toFixed(2), p50: +q(0.5).toFixed(2), p99: +q(0.99).toFixed(2), max: +s[s.length - 1].toFixed(2) };
};

async function run(): Promise<unknown> {
  const child = process.spawn("cat", [], { lines: true, stdin: "pipe" }) as unknown as Child;
  let waiter: ((line: string) => void) | null = null;
  let got = 0;
  let onCount: (() => void) | null = null;
  child.on("stdout", ((line: string) => {
    got += 1;
    if (waiter) { const w = waiter; waiter = null; w(line); }
    if (onCount) onCount();
  }) as never);
  const roundTrip = () => new Promise<string>((resolve) => { waiter = resolve; child.write(`{"id":1,"op":"ping"}\n`); });

  for (let i = 0; i < 20; i++) await roundTrip(); // warm up

  // A: strictly sequential, one request in flight.
  const seq: number[] = [];
  for (let i = 0; i < 300; i++) {
    const t = performance.now();
    await roundTrip();
    seq.push(performance.now() - t);
  }

  // B: K requests written in ONE write, then wait for K lines. Cost per batch and per request.
  const batch = async (k: number, reps: number) => {
    const times: number[] = [];
    for (let r = 0; r < reps; r++) {
      const base = got;
      const t = performance.now();
      const done = new Promise<void>((resolve) => { onCount = () => { if (got - base >= k) { onCount = null; resolve(); } }; });
      child.write(`{"id":1,"op":"ping"}\n`.repeat(k));
      await done;
      times.push(performance.now() - t);
    }
    return stats(times);
  };
  const b1 = await batch(1, 100);
  const b16 = await batch(16, 100);
  const b64 = await batch(64, 100);

  // C: K requests written one by one (K writes), wait for K lines.
  const pipelined = async (k: number, reps: number) => {
    const times: number[] = [];
    for (let r = 0; r < reps; r++) {
      const base = got;
      const t = performance.now();
      const done = new Promise<void>((resolve) => { onCount = () => { if (got - base >= k) { onCount = null; resolve(); } }; });
      for (let i = 0; i < k; i++) child.write(`{"id":1,"op":"ping"}\n`);
      await done;
      times.push(performance.now() - t);
    }
    return stats(times);
  };
  const p16 = await pipelined(16, 100);

  // D: wait d ms after the previous reply before writing. A reader that sleeps 5 ms after an empty read predicts ~5-d.
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const afterDelay: Record<string, unknown> = {};
  for (const d of [0, 1, 2, 3, 4, 6]) {
    const xs: number[] = [];
    for (let i = 0; i < 60; i++) {
      await sleep(d);
      const t = performance.now();
      await roundTrip();
      xs.push(performance.now() - t);
    }
    afterDelay[`wait${d}ms`] = stats(xs);
  }

  child.kill();
  return { afterDelay, sequentialOneInFlight: stats(seq), oneWriteOneLine: b1, oneWrite16Lines: b16, oneWrite64Lines: b64, sixteenWrites16Lines: p16 };
}

function App() {
  const status = signal("idle");
  const report = signal("");
  const go = async () => {
    status.set("running");
    try { report.set(JSON.stringify(await run())); status.set("done"); }
    catch (e) { report.set(String(e)); status.set("failed"); }
  };
  return (
    <View class="flex-1 gap-2 p-4">
      <Text testID="status">{status()}</Text>
      <View role="button" onPress={go} class="border px-2"><Text>Run</Text></View>
      <Text testID="report" class="text-xs">{report()}</Text>
    </View>
  );
}
mount(App);
