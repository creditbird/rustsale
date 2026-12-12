// RS-V4 #241: the absolute path of the worker the real-worker test (Real.test.ts) starts. test.sh writes the path of the
// worker it built here and into nsh.json (`process.execute` matches the exact path) and puts both files back on exit.
// Without it the pool would use the installed package's worker, which a test host does not have.
export const REAL_WORKER: string | undefined = undefined;
