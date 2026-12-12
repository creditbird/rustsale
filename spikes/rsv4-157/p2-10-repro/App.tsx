// P2-10 repro: is `process.spawn` available under the default (headless) nsh test host?
import { mount, signal, Text, View } from "nsh";
const msg = signal("starting");
async function probe() {
  const p = (globalThis as any).process;
  const has = p && typeof p.spawn === "function";
  if (!has) { msg.set(`no-spawn typeof process=${typeof p}`); return; }
  try {
    const c = p.spawn("cat", [], { lines: true, stdin: "pipe" });
    c.on("stdout", (l: string) => { msg.set(`spawn-ok echo=${l}`); c.kill(); });
    c.write("hi\n");
  } catch (e) { msg.set(`spawn-threw ${String(e)}`); }
}
function App() { probe(); return <View><Text>{() => msg()}</Text></View>; }
mount(App);
