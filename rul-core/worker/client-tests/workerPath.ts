// RS-V4 #241 & RS #742: absolute paths of the real worker binary (`transport: "process"`) or shared library
// (`transport: "in-process"` via `nsh-rul`) that `Real.test.ts` runs against. `test.sh` populates the active
// path here (and in `nsh.json` for process mode) and restores committed files on exit.
export const REAL_WORKER: string | undefined = undefined;
export const REAL_WORKER_LIB: string | undefined = undefined;
