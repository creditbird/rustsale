// Entry of the screenshot rig: the whole app on the pure-TSX test RPC bridge (`harness/testBridge.ts`).
// The demo data lives in the test driver (`shotsRunner.ts` seeds it through `startTestCore` + `Demo`), so this app VM
// needs no `process.env`, no `fs` grant outside `app/nsh.json` and no native module or sidecar binary.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "../harness/testBridge";

installTestRpcBridge();
mount(Shell);
