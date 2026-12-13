// Headless test entry for RS-V4 #187: mounts the real `Shell` wired to the pure-TSX test RPC bridge
// (`app/harness/testBridge.ts`) so UI tests run with zero `rustsale/native` dependency.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();
mount(Shell);
