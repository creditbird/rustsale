/** In-memory system calls for tests of the GAP shims (see `stores/gapShims.ts`). Not used by the app. */
import type { GapDeps, GapFs, RunResult } from "./stores/gapShims";

/** One byte per character: enough for the ASCII test data. */
export function bytesOf(text: string): Uint8Array {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);
}

export function textOf(data: string | Uint8Array): string {
  return typeof data === "string" ? data : String.fromCharCode(...data);
}

export interface FakeFile {
  kind: "file" | "symlink" | "dir";
  data?: Uint8Array;
}

export interface FakeSystem {
  deps: GapDeps;
  /** Files of the fake disk by absolute path. */
  files: Map<string, FakeFile>;
  /** Every `process.run`, in order. */
  runs: { program: string; args: string[]; timeoutMs: number }[];
  /** Every written file: path and data. */
  writes: { path: string; data: string | Uint8Array }[];
  notes: { id: string; title: string; body: string; silent: boolean }[];
  login: { enabled: boolean };
  /** What the next `process.run` answers. */
  runResult: RunResult;
  /** What `Notifications.requestPermission` answers. */
  permission: string;
  /** What `Notifications.show` answers. */
  shown: boolean;
  /** Makes `Application.launchAtLogin` throw. */
  loginFails: boolean;
}

export function fakeSystem(platform = "linux"): FakeSystem {
  const files = new Map<string, FakeFile>();
  const sys: FakeSystem = {
    files,
    runs: [],
    writes: [],
    notes: [],
    login: { enabled: false },
    runResult: { code: 0, signal: null, stdout: "", stderr: "" },
    permission: "granted",
    shown: true,
    loginFails: false,
    deps: undefined as unknown as GapDeps,
  };
  const fs: GapFs = {
    async lstat(path) {
      const f = files.get(path);
      if (!f) throw new Error(`ENOENT: ${path}`);
      return {
        isFile: () => f.kind === "file",
        isSymbolicLink: () => f.kind === "symlink",
        size: f.data?.length ?? 0,
      };
    },
    async readFile(path) {
      const f = files.get(path);
      if (!f || f.kind !== "file") throw new Error(`ENOENT: ${path}`);
      return f.data ?? new Uint8Array();
    },
    async writeFile(path, data) {
      sys.writes.push({ path, data });
      files.set(path, {
        kind: "file",
        data: typeof data === "string" ? bytesOf(data) : data,
      });
    },
    async mkdir(path) {
      files.set(path, { kind: "dir" });
    },
    async exists(path) {
      return files.has(path);
    },
  };
  sys.deps = {
    fs,
    platform,
    now: () => 1_700_000_000_000,
    async run(program, args, options) {
      sys.runs.push({ program, args, timeoutMs: options.timeoutMs });
      return sys.runResult;
    },
    notifications: {
      requestPermission: async () => sys.permission,
      show: async (note) => {
        sys.notes.push(note);
        return sys.shown;
      },
    },
    login: {
      launchAtLogin: async () => {
        if (sys.loginFails) throw new Error("launch at login is not available");
        return sys.login.enabled;
      },
      setLaunchAtLogin: async (enabled) => {
        sys.login.enabled = enabled;
      },
    },
  };
  return sys;
}

/** Puts a regular file with `text` on the fake disk. */
export function putFile(sys: FakeSystem, path: string, text = "x"): void {
  sys.files.set(path, { kind: "file", data: bytesOf(text) });
}
