/**
 * In-memory system calls for tests of the GAP shims (see `stores/gapShims.ts`). Not used by the app.
 * `fakeSystem().deps` is for tests that call a shim directly; `gapModules(sys)` is the `modules` option of `open`,
 * which puts the same fake system in the place of the runtime modules the bundled app imports (a store's own state
 * is not shared between the test file and the app, so a setter cannot be used for this).
 *
 * A UI test that opens `./App.tsx` MUST pass `gapModules(sys)`: headless `open` runs as `ios` with `process.dataDir === null`,
 * where `fs/promises` refuses every call (`ERR_ACCESS_DENIED`, which the shims report as `data_folder_denied`).
 * Check what the app wrote or removed on `sys` (`files`, `writes`, `removed`), not on the real disk.
 */
import type { OpenOptions } from "nsh/test";
import type { GapDeps, GapFs, RunResult } from "./stores/gapShims";
import { createNotificationSound, type ShownNote } from "./stores/notificationSound";

/** The `modules` option of `open`, as nsh types it (a stand-in is a function, a value or `null`). */
export type GapModules = NonNullable<OpenOptions["modules"]>;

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

/** What the staging spools add to `GapFs` (`importSpool.ts`, `mediaSpool.ts`). */
export interface FakeSpoolFs extends GapFs {
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
}

export interface FakeSystem {
  /** What `process.dataDir` answers inside a headless `open` (which has none of its own). */
  dataDir: string;
  deps: GapDeps;
  /** The same fake disk with the calls the spools use as well (`unlink`, `readdir`). */
  fs: FakeSpoolFs;
  /** Files of the fake disk by absolute path. */
  files: Map<string, FakeFile>;
  /** Every `process.run`, in order. */
  runs: { program: string; args: string[]; timeoutMs: number }[];
  /** Every written file: path and data. */
  writes: { path: string; data: string | Uint8Array }[];
  /** Every removed file (`unlink`), in order. */
  removed: string[];
  notes: ShownNote[];
  /** Whether `Sound.available()` answers true (the chime plays here). */
  soundAvailable: boolean;
  /** Makes `Sound.load` reject (a decode failure). */
  soundLoadFails: boolean;
  /** How many times the chime was loaded, and played. */
  loads: number;
  plays: number;
  login: { enabled: boolean };
  /** What the next `process.run` answers. */
  runResult: RunResult;
  /** What `Notifications.requestPermission` answers. */
  permission: string;
  /** What `Notifications.show` answers. */
  shown: boolean;
  /** Makes `Application.launchAtLogin` throw. */
  loginFails: boolean;
  /** Every file call on a path under this folder fails like NSH does outside `capabilities.fs` (`ERR_ACCESS_DENIED`). */
  denyUnder: string | null;
}

/** The error NSH throws for a path no `fs` grant covers. */
export function accessDenied(path: string): Error {
  return Object.assign(new Error(`access denied: fs ${path}`), { code: "ERR_ACCESS_DENIED", permission: "fs", resource: path });
}

/** The data folder a fake system reports: never a real path, so a stray write cannot reach a real disk. */
export const FAKE_DATA_DIR = "/tmp/rustsale-fake-data";

export function fakeSystem(platform = "linux"): FakeSystem {
  const files = new Map<string, FakeFile>();
  const sys: FakeSystem = {
    dataDir: FAKE_DATA_DIR,
    files,
    runs: [],
    writes: [],
    removed: [],
    notes: [],
    soundAvailable: true,
    soundLoadFails: false,
    loads: 0,
    plays: 0,
    login: { enabled: false },
    runResult: { code: 0, signal: null, stdout: "", stderr: "" },
    permission: "granted",
    shown: true,
    loginFails: false,
    denyUnder: null,
    deps: undefined as unknown as GapDeps,
    fs: undefined as unknown as FakeSpoolFs,
  };
  const guard = (path: string): void => {
    if (sys.denyUnder !== null && (path === sys.denyUnder || path.startsWith(`${sys.denyUnder}/`))) throw accessDenied(path);
  };
  const fs: FakeSpoolFs = {
    async lstat(path) {
      guard(path);
      const f = files.get(path);
      if (!f) throw new Error(`ENOENT: ${path}`);
      return {
        isFile: () => f.kind === "file",
        isSymbolicLink: () => f.kind === "symlink",
        size: f.data?.length ?? 0,
      };
    },
    async readFile(path) {
      guard(path);
      const f = files.get(path);
      if (!f || f.kind !== "file") throw new Error(`ENOENT: ${path}`);
      return f.data ?? new Uint8Array();
    },
    async writeFile(path, data) {
      guard(path);
      sys.writes.push({ path, data });
      files.set(path, {
        kind: "file",
        data: typeof data === "string" ? bytesOf(data) : data,
      });
    },
    async mkdir(path) {
      guard(path);
      files.set(path, { kind: "dir" });
    },
    async exists(path) {
      guard(path);
      return files.has(path);
    },
    async unlink(path) {
      guard(path);
      if (!files.delete(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      sys.removed.push(path);
    },
    async readdir(path) {
      guard(path);
      const prefix = path.endsWith("/") ? path : `${path}/`;
      const names = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const first = key.slice(prefix.length).split("/")[0];
        if (first) names.add(first);
      }
      return [...names];
    },
  };
  sys.fs = fs;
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
    sound: createNotificationSound({
      src: "fake/notification.wav",
      available: async () => sys.soundAvailable,
      load: async () => {
        sys.loads += 1;
        if (sys.soundLoadFails) throw Object.assign(new Error("cannot decode"), { code: "decode" });
        return { play: () => { sys.plays += 1; } };
      },
    }),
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

/** The bytes a stand-in gets for a `Uint8Array` argument: stand-ins cross as JSON, so it arrives as `{ "0": 65, ... }`. */
function bytesFromJson(data: unknown): string | Uint8Array {
  if (typeof data === "string" || data instanceof Uint8Array) return data;
  return Uint8Array.from(Object.values(data as Record<string, number>));
}

/**
 * The `modules` option of `open` that makes the app's `fs/promises`, `process`, `Notifications` and `Application`
 * calls land on `sys`. Stand-ins answer JSON: a stat is plain booleans, a file is an array of bytes.
 */
export function gapModules(sys: FakeSystem): GapModules {
  return {
    "fs/promises": {
      "default.lstat": async (path: string) => {
        const stat = await sys.deps.fs.lstat(path);
        return { isFile: stat.isFile(), isSymbolicLink: stat.isSymbolicLink(), size: stat.size };
      },
      "default.readFile": async (path: string) => Array.from(await sys.deps.fs.readFile(path)),
      "default.writeFile": async (path: string, data: unknown) => sys.deps.fs.writeFile(path, bytesFromJson(data)),
      "default.mkdir": async (path: string, options?: { recursive?: boolean }) => {
        await sys.deps.fs.mkdir(path, options);
        return null;
      },
      "default.exists": async (path: string) => sys.deps.fs.exists(path),
      "default.unlink": async (path: string) => {
        await sys.fs.unlink(path);
        return null;
      },
      "default.readdir": async (path: string) => sys.fs.readdir(path),
    },
    process: {
      "default.run": async (program: string, args: string[], options: { timeoutMs: number }) =>
        sys.deps.run(program, args, options),
      "default.platform": sys.deps.platform,
      "default.dataDir": sys.dataDir,
    },
    nsh: {
      "Notifications.requestPermission": async () => sys.deps.notifications.requestPermission(),
      "Notifications.show": async (note: ShownNote) =>
        sys.deps.notifications.show(note),
    },
    "nsh/desktop": {
      "Application.launchAtLogin": async () => sys.deps.login.launchAtLogin(),
      "Application.setLaunchAtLogin": async (enabled: boolean) => {
        await sys.deps.login.setLaunchAtLogin(enabled);
        return null;
      },
    },
  };
}
