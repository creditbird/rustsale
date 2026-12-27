// Entry of the screenshot rig: mounts `Shell` wired to the pure-TSX in-memory demo store (`shotsCore.ts`).
// Uses 100% synthetic sample data only; never reads or touches any real user data directory or worker process.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Shell } from "../Shell";
import { installShotsDemoCore } from "./shotsCore";

installShotsDemoCore();
mount(Shell);
