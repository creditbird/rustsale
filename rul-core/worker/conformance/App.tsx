// RS-V4 #157: worker conformance app, a pure-TSX app (no "rust" in nsh.json) that drives `rustsale-rul-worker`
// over NDJSON stdio. Each button runs one scenario and shows its JSON report.
import { mount, signal, Text, View } from "nsh";
import { handles } from "./handles";
import { pauseJob } from "./pausejob";
import { bigPage, concurrent, crash, hardening, limits, malformed, smoke, timeout } from "./scenarios";
import { RulWorker } from "./worker";

function App() {
  const status = signal("idle");
  const report = signal("");
  const worker = signal("");
  const strays: string[] = [];
  const w = new RulWorker({
    onStray: (line) => strays.push(line.length > 120 ? `${line.slice(0, 120)}…` : line),
    onStart: (pid, gen) => worker.set(`pid ${pid} gen ${gen}`),
  });

  const run = (name: string, f: () => Promise<unknown>) => async () => {
    status.set(`running ${name}`);
    try {
      report.set(JSON.stringify(await f()));
      status.set(`done ${name}`);
    } catch (e) {
      report.set(JSON.stringify({ error: String(e), code: (e as { code?: unknown }).code }));
      status.set(`failed ${name}`);
    }
  };
  const buttons: [string, () => Promise<unknown>][] = [
    ["Smoke", () => smoke(w)],
    ["Concurrent", () => concurrent(w)],
    ["Malformed", () => malformed(w, strays)],
    ["Crash", () => crash(w)],
    ["Limits", () => limits(w, strays)],
    ["Hardening", () => hardening(w, strays)],
    ["Timeout", () => timeout()],
    ["Handles", () => handles(w, strays)],
    ["BigPage", () => bigPage(w)],
    ["PauseJob", () => pauseJob(w, strays)],
  ];

  return (
    <View class="flex-1 gap-2 p-4">
      <Text testID="worker">{worker()}</Text>
      <Text testID="status">{status()}</Text>
      <View class="flex-row flex-wrap gap-2">
        {buttons.map(([name, f]) => (
          <View role="button" onPress={run(name, f)} class="border px-2">
            <Text>{name}</Text>
          </View>
        ))}
      </View>
      <Text testID="report" class="text-xs">{report()}</Text>
    </View>
  );
}

mount(App);
