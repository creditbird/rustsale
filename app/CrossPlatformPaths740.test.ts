// RS #740: Cross-platform Windows / macOS / Linux path, `file://` URL, containment, and 6-locator tests.
import { expect, test } from "nsh/test";
import {
  isCrossPlatformAbsolutePath,
  isPathStrictlyInside,
  joinCrossPlatform,
  resolveUserDataDir,
  toFileUrl,
} from "./stores/userWorkspace";
import {
  exportsDir,
  openCacheDir,
  resolveContainedFile,
  resolveSpoolPath,
  spoolDir,
  type GapFs,
} from "./stores/gapShims";
import { importSpoolDir, isImportSpoolPath } from "./stores/importSpool";
import {
  incomingDir,
  isIncomingPath,
  localPathOfUri,
  qrSpoolDir,
  thumbsDir,
} from "./stores/mediaSpool";
import { insideSpool } from "./stores/spoolSweeper";
import {
  WORKER_FILE,
  WORKER_PROGRAM,
  binaryFileName,
  normalizeBinaryCommand,
  packagedBinaryPath,
  resolveWorkerCommand,
} from "./worker/locate";
import { DAEMON_FILE, DAEMON_PROGRAM, resolveDaemonCommand } from "./daemon/locate";
import { RUL_SIDECAR_KINDS, RUL_SIDECAR_SPECS, resolveRulSidecarCommand } from "./sidecars/rulSidecar";
import { ZALO_WORKER_FILE, ZALO_WORKER_PROGRAM, resolveZaloWorkerCommand } from "./zalo/locate";
import { TELEGRAM_WORKER_FILE, TELEGRAM_WORKER_PROGRAM, resolveTelegramWorkerCommand } from "./telegram/locate";
import { ENGINE_FILE, ENGINE_PROGRAM, resolveEngineCommand } from "./engine/locate";

const UID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FILE_UUID = "12345678-1234-4123-8123-123456789abc";

const WIN_BASE = "C:\\Users\\Alice Smith\\AppData\\Roaming\\com.rsale.crm";
const MAC_BASE = "/Users/alice/Library/Application Support/com.rsale.crm";
const LINUX_BASE = "/home/alice/.local/share/rsale";

test("resolveUserDataDir builds clean per-user directories for Windows, macOS, and Linux", () => {
  expect(resolveUserDataDir(WIN_BASE, UID)).toBe(`${WIN_BASE}\\users\\${UID}`);
  expect(resolveUserDataDir(MAC_BASE, UID)).toBe(`${MAC_BASE}/users/${UID}`);
  expect(resolveUserDataDir(LINUX_BASE, UID)).toBe(`${LINUX_BASE}/users/${UID}`);

  expect(isCrossPlatformAbsolutePath(WIN_BASE)).toBe(true);
  expect(isCrossPlatformAbsolutePath("C:/Users/Alice/com.rsale.crm")).toBe(true);
  expect(isCrossPlatformAbsolutePath(MAC_BASE)).toBe(true);
  expect(isCrossPlatformAbsolutePath(LINUX_BASE)).toBe(true);
  expect(isCrossPlatformAbsolutePath("relative/path")).toBe(false);
  expect(isCrossPlatformAbsolutePath("rsale-daemon")).toBe(false);
});

test("toFileUrl and localPathOfUri handle Windows, macOS (spaces), and Linux paths cleanly", () => {
  const winFile = `${WIN_BASE}\\users\\${UID}\\thumbs\\photo 1.png`;
  const macFile = `${MAC_BASE}/users/${UID}/thumbs/photo 1.png`;
  const linuxFile = `${LINUX_BASE}/users/${UID}/thumbs/photo 1.png`;

  const winUrl = toFileUrl(winFile);
  expect(winUrl).toBe(
    `file:///C:/Users/Alice%20Smith/AppData/Roaming/com.rsale.crm/users/${UID}/thumbs/photo%201.png`,
  );
  expect(localPathOfUri(winUrl)).toBe(
    `C:/Users/Alice Smith/AppData/Roaming/com.rsale.crm/users/${UID}/thumbs/photo 1.png`,
  );
  expect(localPathOfUri("file://localhost/C:/Users/Alice%20Smith/doc.pdf")).toBe(
    "C:/Users/Alice Smith/doc.pdf",
  );

  const macUrl = toFileUrl(macFile);
  expect(macUrl).toBe(
    `file:///Users/alice/Library/Application%20Support/com.rsale.crm/users/${UID}/thumbs/photo%201.png`,
  );
  expect(localPathOfUri(macUrl)).toBe(macFile);

  const linuxUrl = toFileUrl(linuxFile);
  expect(linuxUrl).toBe(
    `file:///home/alice/.local/share/rsale/users/${UID}/thumbs/photo%201.png`,
  );
  expect(localPathOfUri(linuxUrl)).toBe(linuxFile);

  // Reject non-local, traversal, NUL, and non-file schemes
  for (const bad of [
    "https://example.test/a.png",
    "file://evil.test/C:/Windows/win.ini",
    "file:///C:/Users/../rsale.db",
    "file:///home/alice/a%00b.png",
    "javascript:alert(1)",
  ]) {
    expect(() => localPathOfUri(bad)).toThrow();
  }
});

test("spool containment, import/incoming path checks, and resolveContainedFile work across Windows, macOS, and Linux", async () => {
  for (const base of [WIN_BASE, MAC_BASE, LINUX_BASE]) {
    const userDir = resolveUserDataDir(base, UID);
    const sp = spoolDir(userDir);
    const imp = importSpoolDir(userDir);
    const inc = incomingDir(userDir);
    const exp = exportsDir(userDir);
    const oc = openCacheDir(userDir);
    const qr = qrSpoolDir(userDir);
    const th = thumbsDir(userDir);

    const fileInSpool = joinCrossPlatform(sp, "att_1.png");
    const fileInImport = joinCrossPlatform(imp, `${FILE_UUID}.csv`);
    const fileInIncoming = joinCrossPlatform(inc, `${FILE_UUID}.png`);

    expect(resolveSpoolPath("attachments-spool/att_1.png", userDir)).toBe(fileInSpool);
    expect(resolveSpoolPath("attachments-spool\\att_1.png", userDir)).toBe(fileInSpool);
    expect(insideSpool(fileInSpool, sp)).toBe(true);
    expect(isPathStrictlyInside(fileInSpool, sp)).toBe(true);
    expect(isImportSpoolPath(fileInImport, userDir)).toBe(true);
    expect(isIncomingPath(fileInIncoming, userDir)).toBe(true);
    expect(exp.includes("exports")).toBe(true);
    expect(oc.includes("open-cache")).toBe(true);
    expect(qr.includes("qr-spool")).toBe(true);
    expect(th.includes("thumbs")).toBe(true);

    // Reject traversal, root db, sibling directories, and cross-drive escapes
    const dbOutside = joinCrossPlatform(userDir, "rsale.db");
    const traversal = joinCrossPlatform(sp, "..", "rsale.db");
    expect(insideSpool(dbOutside, sp)).toBe(false);
    expect(insideSpool(traversal, sp)).toBe(false);
    expect(insideSpool("D:\\Users\\Alice\\att_1.png", sp)).toBe(false);
    expect(isImportSpoolPath(dbOutside, userDir)).toBe(false);
    expect(isIncomingPath(dbOutside, userDir)).toBe(false);

    // resolveContainedFile verifies regular file and rejects traversal on all OS path styles
    const fakeFiles = new Set<string>([fileInSpool]);
    const fakeFs: GapFs = {
      async lstat(p) {
        return {
          isFile: () => fakeFiles.has(p),
          isSymbolicLink: () => false,
          size: fakeFiles.has(p) ? 128 : 0,
        };
      },
      async readFile() {
        return new Uint8Array([1, 2, 3]);
      },
      async writeFile() {
        return undefined;
      },
      async mkdir() {
        return undefined;
      },
      async exists(p) {
        return fakeFiles.has(p);
      },
    };
    expect(await resolveContainedFile(fileInSpool, sp, fakeFs)).toBe(fileInSpool);
    await expect(resolveContainedFile(dbOutside, sp, fakeFs)).rejects.toThrow();
    await expect(resolveContainedFile(traversal, sp, fakeFs)).rejects.toThrow();
  }
});

test("all 6 binary locators handle Linux defaults, macOS overrides, Windows .exe normalization, and reject bare/relative paths", () => {
  expect(binaryFileName("rsale-daemon", "linux")).toBe("rsale-daemon");
  expect(binaryFileName("rsale-daemon", "macos")).toBe("rsale-daemon");
  expect(binaryFileName("rsale-daemon", "windows")).toBe("rsale-daemon.exe");
  expect(binaryFileName("rsale-daemon.exe", "windows")).toBe("rsale-daemon.exe");

  expect(packagedBinaryPath("/opt/rsale", "rsale-daemon", "linux")).toBe("/opt/rsale/rsale-daemon");
  expect(packagedBinaryPath("/Applications/RSale.app/Contents/MacOS", "rsale-daemon", "macos")).toBe(
    "/Applications/RSale.app/Contents/MacOS/rsale-daemon",
  );
  expect(packagedBinaryPath("C:\\Program Files\\RSale", "rsale-daemon", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-daemon.exe",
  );
  expect(normalizeBinaryCommand("C:\\Program Files\\RSale\\rsale-daemon", "rsale-daemon", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-daemon.exe",
  );
  expect(normalizeBinaryCommand("C:/Program Files/RSale/rsale-daemon.exe", "rsale-daemon", "windows")).toBe(
    "C:/Program Files/RSale/rsale-daemon.exe",
  );

  // 1. Worker locator
  expect(resolveWorkerCommand(undefined, "linux")).toBe(WORKER_PROGRAM);
  expect(resolveWorkerCommand("/Applications/RSale.app/Contents/MacOS/rsale-rul-worker", "macos")).toBe(
    "/Applications/RSale.app/Contents/MacOS/rsale-rul-worker",
  );
  expect(resolveWorkerCommand("C:\\Program Files\\RSale\\rsale-rul-worker", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-rul-worker.exe",
  );
  expect(
    resolveWorkerCommand(undefined, "windows", { RSALE_WORKER_BIN: "C:/RSale/rsale-rul-worker" }),
  ).toBe("C:/RSale/rsale-rul-worker.exe");
  expect(() => resolveWorkerCommand(WORKER_FILE, "windows")).toThrow("not an absolute path");
  expect(() => resolveWorkerCommand(undefined, "windows")).toThrow("rsale-rul-worker.exe");

  // 2. Daemon locator
  expect(resolveDaemonCommand(undefined, "linux")).toBe(DAEMON_PROGRAM);
  expect(resolveDaemonCommand("C:\\Program Files\\RSale\\rsale-daemon", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-daemon.exe",
  );
  expect(
    resolveDaemonCommand(undefined, "windows", { RSALE_DAEMON_BIN: "C:\\RSale\\rsale-daemon" }),
  ).toBe("C:\\RSale\\rsale-daemon.exe");
  expect(() => resolveDaemonCommand(DAEMON_FILE, "linux")).toThrow("not an absolute path");
  expect(() => resolveDaemonCommand(undefined, "windows")).toThrow("rsale-daemon.exe");

  // 3. 4 pure-Rul sidecar locators
  for (const kind of RUL_SIDECAR_KINDS) {
    const spec = RUL_SIDECAR_SPECS[kind];
    expect(resolveRulSidecarCommand(kind, undefined, "linux")).toBe(spec.program);
    expect(resolveRulSidecarCommand(kind, `C:\\Program Files\\RSale\\${spec.fileName}`, "windows")).toBe(
      `C:\\Program Files\\RSale\\${spec.fileName}.exe`,
    );
    expect(resolveRulSidecarCommand(kind, `/Applications/RSale.app/Contents/MacOS/${spec.fileName}`, "macos")).toBe(
      `/Applications/RSale.app/Contents/MacOS/${spec.fileName}`,
    );
    expect(() => resolveRulSidecarCommand(kind, spec.fileName, "windows")).toThrow("not an absolute path");
    expect(() => resolveRulSidecarCommand(kind, undefined, "windows")).toThrow(`${spec.fileName}.exe`);
  }

  // 4. Zalo worker locator
  expect(resolveZaloWorkerCommand(undefined, "linux")).toBe(ZALO_WORKER_PROGRAM);
  expect(resolveZaloWorkerCommand("C:\\Program Files\\RSale\\rsale-zalo-worker", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-zalo-worker.exe",
  );
  expect(() => resolveZaloWorkerCommand(ZALO_WORKER_FILE, "windows")).toThrow("not an absolute path");

  // 5. Telegram worker locator
  expect(resolveTelegramWorkerCommand(undefined, "linux")).toBe(TELEGRAM_WORKER_PROGRAM);
  expect(resolveTelegramWorkerCommand("C:\\Program Files\\RSale\\rsale-tg-worker", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-tg-worker.exe",
  );
  expect(() => resolveTelegramWorkerCommand(TELEGRAM_WORKER_FILE, "windows")).toThrow("not an absolute path");

  // 6. Engine (WhatsApp worker) locator
  expect(resolveEngineCommand(undefined, "linux")).toBe(ENGINE_PROGRAM);
  expect(resolveEngineCommand("C:\\Program Files\\RSale\\rsale-wa-worker", "windows")).toBe(
    "C:\\Program Files\\RSale\\rsale-wa-worker.exe",
  );
  expect(() => resolveEngineCommand(ENGINE_FILE, "windows")).toThrow("not an absolute path");
});
