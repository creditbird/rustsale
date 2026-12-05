// Screenshot rig (nsh 0.8.1, GPUI): skipped in headless `nsh test` (CI) without opening ShotsApp or requiring
// `process.env` capabilities in `app/nsh.json`. Run it via `shots/run.sh`, which drives `--target gpui`.
import { registerShots } from "./shotsRunner";

registerShots(false, "");
