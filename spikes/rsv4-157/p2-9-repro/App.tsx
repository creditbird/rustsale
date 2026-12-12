// P2-9 repro: spawn two children (one blocked on stdin like the worker, one that ignores stdin) and print their pids.
import { mount, signal, Text, View } from "nsh";
const msg = signal("starting");
function App() {
  const p = (globalThis as any).process;
  const cat = p.spawn("cat", [], { lines: true, stdin: "pipe" });
  const slp = p.spawn("sleep", ["300"], {});
  msg.set(`PIDS cat=${cat.pid} sleep=${slp.pid}`);
  return <View><Text>{() => msg()}</Text></View>;
}
mount(App);
