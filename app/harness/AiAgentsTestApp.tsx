// RS #600 / #732 test entry: the real `Shell` on the test RPC bridge, with the desktop daemon's `agent.*` and
// `webhooks.*` ops forwarded to the test file (override keys `agent.status`, `webhooks.list`, ...), so a test
// sees every argument and picks every reply.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Shell } from "../Shell";
import { useDesktopDaemonCaller } from "../stores/daemon";
import { installTestRpcBridge, rpcCall } from "./testBridge";

installTestRpcBridge();
useDesktopDaemonCaller(async (_target, op, args) => {
  if (op.startsWith("agent.") || op.startsWith("webhooks.")) return rpcCall(op, [args ?? {}]);
  throw Object.assign(new Error(`unsupported op ${op}`), { code: "unsupported_op" });
});
mount(Shell);
