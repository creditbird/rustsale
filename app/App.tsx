import "./assets/fonts/Inter-Regular.ttf";
import "./assets/fonts/Inter-Medium.ttf";
import "./assets/fonts/Inter-SemiBold.ttf";
import { mount } from "nsh";
import { Shell } from "./Shell";
import { enableWorker } from "./stores/workerWire";

console.log(`rs-marker app-eval ${Date.now()}`);
// RS-V4 W1-wire: only the shipped app starts the worker (startCore() does it after Host.start).
enableWorker();
mount(Shell);
