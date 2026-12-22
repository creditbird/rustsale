// RS-V4 P2 #185: the GAP shims (open file, save attachment, CSV export, test notification, autostart),
// run against in-memory system calls. Real-platform behaviour (xdg-open, a real notification) is not covered.
import { expect, test } from "nsh/test";
import { fakeSystem, putFile, textOf } from "./gapFakes";
import { failure, MESSAGE_FOR_CODE } from "./stores/core";
import {
  autostartState,
  DATA_FOLDER_DENIED,
  exportCsv,
  exportsDir,
  GapError,
  type GapDeps,
  type OpenDetachedRequest,
  isRunnableName,
  openAttachmentFile,
  openAttachmentFolder,
  openCacheDir,
  extensionForMime,
  openCommand,
  openContainingFolder,
  parentFolderOf,
  overWriteLimit,
  resolveContainedFile,
  resolveSpoolPath,
  sanitizeFileName,
  saveAttachmentAs,
  setAutostart,
  spoolDir,
  testNotification,
} from "./stores/gapShims";

const DATA = "/data/rustsale";
const SPOOL = spoolDir(DATA);

async function codeOfFailure(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (e) {
    return e instanceof GapError ? e.code : `other:${String(e)}`;
  }
  return "no error";
}

// ---- open file ----

test("openCommand puts the path in one argv entry on every platform", () => {
  const tricky = `/data/a b/it's "x".pdf`;
  expect(openCommand("linux", tricky)).toEqual({ program: "xdg-open", args: [tricky] });
  expect(openCommand("macos", tricky)).toEqual({ program: "open", args: [tricky] });
  expect(openCommand("windows", tricky)).toEqual({ program: "explorer.exe", args: [tricky] });
});

test("a spool file with spaces and quotes is opened as one argv entry", async () => {
  const sys = fakeSystem();
  const path = `${SPOOL}/bao gia "moi" it's; rm -rf.pdf`;
  putFile(sys, path);
  const res = await openAttachmentFile(path, DATA, sys.deps);
  expect(res).toEqual({ opened: true, localPath: path });
  expect(sys.runs.length).toBe(1);
  expect(sys.runs[0].program).toBe("xdg-open");
  expect(sys.runs[0].args).toEqual([path]);
  expect(sys.runs[0].timeoutMs).toBe(15000);
});

test("a spool file with a runnable extension is never handed to the system, on any platform", async () => {
  for (const platform of ["windows", "macos", "linux"]) {
    for (const name of ["setup.exe", "a.LNK", "x.bat", "y.cmd", "z.js", "t.sh", "m.command", "r.ps1", "evil.exe. ", "evil.exe..."]) {
      const sys = fakeSystem(platform);
      const path = `${SPOOL}/${name}`;
      putFile(sys, path);
      expect(await codeOfFailure(openAttachmentFile(path, DATA, sys.deps))).toBe("invalid_request");
      expect(sys.runs.length).toBe(0);
    }
  }
});

test("openContainingFolder refuses an empty, NUL, relative or '..' path and never starts a program for it", async () => {
  const bad = ["", "   ", "rel/backup.rsbak", "backup.rsbak", "./x/backup.rsbak", "/data/exports/../../etc/x.rsbak", "/data/..\\x/y.rsbak", "C:\\a\\..\\b\\x.rsbak", "/data/ex\0ports/x.rsbak"];
  for (const platform of ["windows", "macos", "linux"]) {
    for (const path of bad) {
      const sys = fakeSystem(platform);
      expect(await codeOfFailure(openContainingFolder(path, sys.deps))).toBe("invalid_request");
      expect(sys.runs.length).toBe(0);
    }
    const sys = fakeSystem(platform);
    expect(await codeOfFailure(openContainingFolder(undefined as unknown as string, sys.deps))).toBe("invalid_request");
    expect(sys.runs.length).toBe(0);
  }
});

test("openContainingFolder opens the parent folder of an absolute POSIX or Windows path as one argv entry", async () => {
  expect(parentFolderOf("/data/exports/a b.rsbak")).toBe("/data/exports");
  const linux = fakeSystem("linux");
  expect((await openContainingFolder("/data/exports/it's \"x\".rsbak", linux.deps)).opened).toBe(true);
  expect(linux.runs[0]).toEqual({ program: "xdg-open", args: ["/data/exports"], timeoutMs: 15_000 });
  const win = fakeSystem("windows");
  await openContainingFolder("C:\\Users\\an\\Downloads\\x.rsbak", win.deps);
  expect(win.runs[0].program).toBe("explorer.exe");
  expect(win.runs[0].args).toEqual(["C:\\Users\\an\\Downloads"]);
});

test("the names the core really writes (stage-<hex>.dat) and ordinary documents still open", async () => {
  expect(isRunnableName(`${SPOOL}/stage-00ff00ff00ff00ff00ff00ff00ff00ff.dat`)).toBe(false);
  for (const name of ["bao gia.pdf", "anh.png", "ghi chu.txt", "exe", ".exe-notes", "archive.zip"]) {
    expect(isRunnableName(`${SPOOL}/${name}`)).toBe(false);
  }
  const sys = fakeSystem("windows");
  const path = `${SPOOL}/stage-00ff00ff00ff00ff00ff00ff00ff00ff.dat`;
  putFile(sys, path);
  expect((await openAttachmentFile(path, DATA, sys.deps)).opened).toBe(true);
  expect(sys.runs[0].program).toBe("explorer.exe");
});

test("a path with .. is rejected and nothing is run", async () => {
  const sys = fakeSystem();
  putFile(sys, "/data/secret.txt");
  const path = `${SPOOL}/../secret.txt`;
  expect(await codeOfFailure(openAttachmentFile(path, DATA, sys.deps))).toBe("invalid_request");
  expect(sys.runs.length).toBe(0);
});

test("a path outside the spool, a relative path, an empty path and a NUL are rejected", async () => {
  const sys = fakeSystem();
  putFile(sys, "/etc/passwd");
  putFile(sys, `${SPOOL}-other/x.pdf`);
  for (const bad of ["/etc/passwd", `${SPOOL}-other/x.pdf`, "x.pdf", "", "   ", `${SPOOL}/a\0b.pdf`, SPOOL]) {
    expect(await codeOfFailure(openAttachmentFile(bad, DATA, sys.deps))).toBe("invalid_request");
  }
  expect(sys.runs.length).toBe(0);
});

test("a symlink in the spool, a directory and a missing file are rejected", async () => {
  const sys = fakeSystem();
  sys.files.set(`${SPOOL}/link.pdf`, { kind: "symlink" });
  sys.files.set(`${SPOOL}/folder`, { kind: "dir" });
  sys.files.set(`${SPOOL}/linked-dir`, { kind: "symlink" });
  putFile(sys, `${SPOOL}/linked-dir/inner.pdf`);
  for (const bad of [`${SPOOL}/link.pdf`, `${SPOOL}/folder`, `${SPOOL}/linked-dir/inner.pdf`, `${SPOOL}/missing.pdf`]) {
    expect(await codeOfFailure(openAttachmentFile(bad, DATA, sys.deps))).toBe("invalid_request");
  }
  expect(sys.runs.length).toBe(0);
});

test("a viewer that fails is reported as unavailable, except explorer.exe whose exit code is not reliable", async () => {
  const linux = fakeSystem("linux");
  putFile(linux, `${SPOOL}/a.pdf`);
  linux.runResult = { code: 3, signal: null, stdout: "", stderr: "" };
  expect(await codeOfFailure(openAttachmentFile(`${SPOOL}/a.pdf`, DATA, linux.deps))).toBe("unavailable");

  const windows = fakeSystem("windows");
  putFile(windows, `${SPOOL}/a.pdf`);
  windows.runResult = { code: 1, signal: null, stdout: "", stderr: "" };
  const res = await openAttachmentFile(`${SPOOL}/a.pdf`, DATA, windows.deps);
  expect(res.opened).toBe(true);
});

test("resolveContainedFile accepts a nested regular file", async () => {
  const sys = fakeSystem();
  sys.files.set(`${SPOOL}/zalo`, { kind: "dir" });
  putFile(sys, `${SPOOL}/zalo/a.png`);
  expect(await resolveContainedFile(`${SPOOL}/zalo/a.png`, SPOOL, sys.deps.fs)).toBe(`${SPOOL}/zalo/a.png`);
});

// ---- file names ----

test("sanitizeFileName keeps the last segment and drops control characters and leading dots", () => {
  expect(sanitizeFileName("hop-dong.pdf", 5, "application/pdf")).toBe("hop-dong.pdf");
  expect(sanitizeFileName("../../etc/passwd", 5, "text/plain")).toBe("passwd");
  expect(sanitizeFileName("C:\\Users\\x\\bao gia.xlsx", 5, "")).toBe("bao gia.xlsx");
  expect(sanitizeFileName("..hidden.txt", 5, "text/plain")).toBe("hidden.txt");
  expect(sanitizeFileName("a\u0000b\nc.png", 5, "image/png")).toBe("abc.png");
});

test("sanitizeFileName falls back to attachment-<id>.<ext> when nothing is left", () => {
  expect(sanitizeFileName(null, 7, "image/png")).toBe("attachment-7.png");
  expect(sanitizeFileName("", 7, "application/pdf")).toBe("attachment-7.pdf");
  expect(sanitizeFileName("..", 7, "image/jpeg")).toBe("attachment-7.jpg");
  expect(sanitizeFileName("a/..", 7, "")).toBe("attachment-7.bin");
  expect(sanitizeFileName("   ", 7, "video/mp4")).toBe("attachment-7.mp4");
});

test("sanitizeFileName prefixes a Windows device name, with or without an extension, in any case (#238 N2)", () => {
  const names = ["CON", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9", "COM¹", "LPT²"];
  for (const name of names) {
    expect(sanitizeFileName(name, 5, "")).toBe(`_${name}`);
    expect(sanitizeFileName(`${name}.txt`, 5, "")).toBe(`_${name}.txt`);
  }
  expect(sanitizeFileName("con.txt", 5, "")).toBe("_con.txt");
  expect(sanitizeFileName("Nul.tar.gz", 5, "")).toBe("_Nul.tar.gz");
  expect(sanitizeFileName("lpt3.pdf", 5, "")).toBe("_lpt3.pdf");
});

test("sanitizeFileName still catches a device name hidden behind a trailing dot or space (#238 N2)", () => {
  expect(sanitizeFileName("con.", 5, "")).toBe("_con");
  expect(sanitizeFileName("NUL ", 5, "")).toBe("_NUL");
  expect(sanitizeFileName("aux. .", 5, "")).toBe("_aux");
});

test("sanitizeFileName leaves names that only look like a device name alone (#238 N2)", () => {
  expect(sanitizeFileName("console.txt", 5, "")).toBe("console.txt");
  expect(sanitizeFileName("communication.pdf", 5, "")).toBe("communication.pdf");
  expect(sanitizeFileName("COM0.txt", 5, "")).toBe("COM0.txt");
  expect(sanitizeFileName("COM10.txt", 5, "")).toBe("COM10.txt");
  expect(sanitizeFileName("lpt.txt", 5, "")).toBe("lpt.txt");
  expect(sanitizeFileName("a.con", 5, "")).toBe("a.con");
});

test("sanitizeFileName replaces a colon and the other characters Windows refuses (#238 N2)", () => {
  expect(sanitizeFileName("x:y.csv", 5, "")).toBe("x_y.csv");
  expect(sanitizeFileName('a<b>c"d|e?f*g.txt', 5, "")).toBe("a_b_c_d_e_f_g.txt");
  expect(sanitizeFileName("report.pdf:Zone.Identifier", 5, "")).toBe("report.pdf_Zone.Identifier");
});

test("sanitizeFileName drops the right-to-left override and the other bidi controls (#238 N2)", () => {
  // U+202E would make "invoice‮gnp.exe" display as "invoiceexe.png".
  expect(sanitizeFileName("invoice‮gnp.exe", 5, "")).toBe("invoicegnp.exe");
  expect(sanitizeFileName("‮gnp.exe", 5, "")).toBe("gnp.exe");
  expect(sanitizeFileName("a‪b‫c‬d‭e.txt", 5, "")).toBe("abcde.txt");
  expect(sanitizeFileName("a⁦b⁧c⁨d⁩e.txt", 5, "")).toBe("abcde.txt");
  expect(sanitizeFileName("‮", 7, "image/png")).toBe("attachment-7.png");
});

test("sanitizeFileName strips trailing dots and spaces, which Windows silently removes (#238 N2)", () => {
  expect(sanitizeFileName("report.pdf.", 5, "")).toBe("report.pdf");
  expect(sanitizeFileName("report.pdf. . ", 5, "")).toBe("report.pdf");
  expect(sanitizeFileName(". . .", 7, "image/png")).toBe("attachment-7.png");
});

// ---- save attachment ----

test("save copies a spool file into exports under the sender's sanitised name", async () => {
  const sys = fakeSystem();
  putFile(sys, `${SPOOL}/abc123.bin`, "PDFDATA");
  const res = await saveAttachmentAs(
    504,
    { localPath: `${SPOOL}/abc123.bin`, fileName: "../../hop dong.pdf", mimeType: "application/pdf" },
    DATA,
    sys.deps,
  );
  expect(res.savedPath).toBe(`${exportsDir(DATA)}/hop dong.pdf`);
  expect(sys.writes.length).toBe(1);
  expect(sys.writes[0].path).toBe(`${exportsDir(DATA)}/hop dong.pdf`);
  expect(textOf(sys.writes[0].data)).toBe("PDFDATA");
  expect(sys.files.has(exportsDir(DATA))).toBe(true);
});

test("save of a device name or an RTL-override name lands under a safe name (#238 N2)", async () => {
  const sys = fakeSystem();
  putFile(sys, `${SPOOL}/a.bin`, "1");
  const at = (fileName: string) => ({ localPath: `${SPOOL}/a.bin`, fileName, mimeType: "" });
  expect((await saveAttachmentAs(1, at("NUL.txt"), DATA, sys.deps)).savedPath).toBe(`${exportsDir(DATA)}/_NUL.txt`);
  expect((await saveAttachmentAs(2, at("a\u202Egnp.exe"), DATA, sys.deps)).savedPath).toBe(`${exportsDir(DATA)}/agnp.exe`);
  expect((await saveAttachmentAs(3, at("x:y.pdf"), DATA, sys.deps)).savedPath).toBe(`${exportsDir(DATA)}/x_y.pdf`);
});

test("save never overwrites: different content under the same name gets (2), then (3)", async () => {
  const sys = fakeSystem();
  const attachment = { localPath: `${SPOOL}/a.bin`, fileName: "anh.png", mimeType: "image/png" };
  const names: string[] = [];
  for (const content of ["1", "22", "333"]) {
    putFile(sys, `${SPOOL}/a.bin`, content);
    names.push((await saveAttachmentAs(1, attachment, DATA, sys.deps)).savedPath);
  }
  expect(names).toEqual([`${exportsDir(DATA)}/anh.png`, `${exportsDir(DATA)}/anh (2).png`, `${exportsDir(DATA)}/anh (3).png`]);
});

test("save of identical bytes reuses the earlier copy: no (2) duplicate and no second write (#438)", async () => {
  const sys = fakeSystem();
  putFile(sys, `${SPOOL}/a.bin`, "same");
  const attachment = { localPath: `${SPOOL}/a.bin`, fileName: "anh.png", mimeType: "image/png" };
  const first = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  const second = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  const third = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  expect(first.savedPath).toBe(`${exportsDir(DATA)}/anh.png`);
  expect(second.savedPath).toBe(first.savedPath);
  expect(third.savedPath).toBe(first.savedPath);
  expect(sys.writes.length).toBe(1);
});

test("save refuses a missing local file, a path outside the spool, a symlink and a file over 8 MiB", async () => {
  const sys = fakeSystem();
  expect(await codeOfFailure(saveAttachmentAs(1, {}, DATA, sys.deps))).toBe("not_found");
  expect(await codeOfFailure(saveAttachmentAs(1, { localPath: null }, DATA, sys.deps))).toBe("not_found");

  putFile(sys, "/etc/passwd");
  expect(await codeOfFailure(saveAttachmentAs(1, { localPath: "/etc/passwd" }, DATA, sys.deps))).toBe("invalid_request");
  expect(await codeOfFailure(saveAttachmentAs(1, { localPath: `${SPOOL}/../x` }, DATA, sys.deps))).toBe("invalid_request");

  sys.files.set(`${SPOOL}/link`, { kind: "symlink" });
  expect(await codeOfFailure(saveAttachmentAs(1, { localPath: `${SPOOL}/link` }, DATA, sys.deps))).toBe("invalid_request");

  sys.files.set(`${SPOOL}/big.bin`, { kind: "file", data: new Uint8Array(8 * 1024 * 1024 + 1) });
  expect(await codeOfFailure(saveAttachmentAs(1, { localPath: `${SPOOL}/big.bin` }, DATA, sys.deps))).toBe("invalid_request");
  expect(sys.writes.length).toBe(0);
});

// ---- CSV export ----

test("export writes the CSV into exports and returns the path", async () => {
  const sys = fakeSystem();
  const path = await exportCsv("RSale_Leads_2026.csv", '"Name"\r\n"An"', DATA, sys.deps);
  expect(path).toBe(`${exportsDir(DATA)}/RSale_Leads_2026.csv`);
  expect(sys.writes[0].data).toBe('"Name"\r\n"An"');
});

test("export sanitises the name, forces .csv and does not overwrite", async () => {
  const sys = fakeSystem();
  const a = await exportCsv("../../etc/cron.d/job", "x", DATA, sys.deps);
  expect(a).toBe(`${exportsDir(DATA)}/job.csv`);
  const b = await exportCsv("../../etc/cron.d/job", "y", DATA, sys.deps);
  expect(b).toBe(`${exportsDir(DATA)}/job (2).csv`);
  const c = await exportCsv("", "z", DATA, sys.deps);
  expect(c).toBe(`${exportsDir(DATA)}/attachment-0.csv`);
});

test("export of a device name or a name with a colon lands under a safe name (#238 N2)", async () => {
  const sys = fakeSystem();
  expect(await exportCsv("CON", "x", DATA, sys.deps)).toBe(`${exportsDir(DATA)}/_CON.csv`);
  expect(await exportCsv("q3:report", "x", DATA, sys.deps)).toBe(`${exportsDir(DATA)}/q3_report.csv`);
  expect(await exportCsv("sales\u202Egnp", "x", DATA, sys.deps)).toBe(`${exportsDir(DATA)}/salesgnp.csv`);
});

const MiB8 = 8 * 1024 * 1024;

/** A system whose `writeFile` only counts the chunks: the fake one turns an 8 MiB string into a byte array (heap limit 256 MB). */
function countingSystem() {
  const sys = fakeSystem();
  const written: string[] = [];
  const deps = {
    ...sys.deps,
    fs: {
      ...sys.deps.fs,
      writeFile: async (path: string, data: string | Uint8Array) => {
        written.push(`${path}:${data.length}`);
      },
    },
  };
  return { deps, written };
}

test("export refuses a CSV over 8 MiB", async () => {
  const sys = fakeSystem();
  const big = "a".repeat(MiB8 + 1);
  expect(await codeOfFailure(exportCsv("x.csv", big, DATA, sys.deps))).toBe("invalid_request");
  expect(sys.writes.length).toBe(0);
});

test("export takes a CSV of exactly 8 MiB and refuses one more byte (ASCII)", async () => {
  const { deps, written } = countingSystem();
  const exact = "a".repeat(MiB8);
  expect(await exportCsv("x.csv", exact, DATA, deps)).toBe(`${exportsDir(DATA)}/x.csv`);
  expect(written).toEqual([`${exportsDir(DATA)}/x.csv:${MiB8}`]);
  expect(await codeOfFailure(exportCsv("y.csv", `${exact}a`, DATA, deps))).toBe("invalid_request");
  expect(written.length).toBe(1);
});

// 8 MiB = 3 * 2_796_202 + 2: far fewer than 8 MiB characters, so only a byte count tells them apart. Each case
// scans ~2.8M code units on QuickJS (~0.25 s alone, ~1 s under a loaded full suite), so it is a test of its own.
const EXACT_3BYTE = "\u20ac".repeat(2_796_202) + "aa";

test("export counts UTF-8 bytes, not characters: 3-byte text of exactly 8 MiB is taken", async () => {
  const { deps, written } = countingSystem();
  expect(EXACT_3BYTE.length).toBeLessThan(MiB8);
  await exportCsv("x.csv", EXACT_3BYTE, DATA, deps);
  expect(written).toEqual([`${exportsDir(DATA)}/x.csv:${EXACT_3BYTE.length}`]);
});

test("export counts UTF-8 bytes, not characters: 3-byte text of 8 MiB + 1 is refused", async () => {
  const { deps, written } = countingSystem();
  expect(await codeOfFailure(exportCsv("y.csv", `${EXACT_3BYTE}a`, DATA, deps))).toBe("invalid_request");
  expect(written.length).toBe(0);
});

test("overWriteLimit is exact at the limit for 1, 2, 3 and 4-byte text, Vietnamese and emoji included (#409 N2)", () => {
  const max = 24;
  const kinds: Array<[string, string, number]> = [
    ["ASCII", "a", 1],
    ["Vietnamese 2-byte (\u00e0)", "\u00e0", 2],
    ["3-byte (\u1ebf, \u20ac)", "\u1ebf", 3],
    ["emoji 4-byte (surrogate pair)", "\u{1F600}", 4],
  ];
  for (const [label, unit, width] of kinds) {
    const exact = unit.repeat(max / width);
    expect([label, overWriteLimit(exact, max)]).toEqual([label, false]);
    expect([label, overWriteLimit(`${exact}a`, max)]).toEqual([label, true]);
    expect([label, overWriteLimit(unit.repeat(max / width + 1), max)]).toEqual([label, true]);
    expect([label, overWriteLimit(unit.repeat(max / width - 1), max)]).toEqual([label, false]);
  }
  // Mixed widths: 4 + 3 + 2 + 1 = 10 bytes, 4 code units for a pair counted as 2.
  const mixed = "\u{1F600}\u20ac\u00e0a";
  expect(overWriteLimit(mixed, 10)).toBe(false);
  expect(overWriteLimit(mixed, 9)).toBe(true);
  // A lone surrogate counts as 3 bytes (U+FFFD), as the worker's utf8Length does.
  expect(overWriteLimit("\ud83d", 3)).toBe(false);
  expect(overWriteLimit("\ud83d", 2)).toBe(true);
  expect(overWriteLimit("\ude00x", 3)).toBe(true);
  expect(overWriteLimit("", 0)).toBe(false);
});

// ---- notification ----

test("the test notification shows the full text with sound when allowed", async () => {
  const sys = fakeSystem();
  await testNotification({ sound_enabled: true, privacy_mode: false }, sys.deps);
  expect(sys.notes.length).toBe(1);
  expect(sys.notes[0].title).toBe("[RSale] Thông báo thử nghiệm");
  expect(sys.notes[0].body.includes("RSale CRM")).toBe(true);
  // sound on: silent system notification + the chime played once by the app (RS #454 T5)
  expect(sys.notes[0].silent).toBe(true);
  expect(sys.plays).toBe(1);
});

test("the test notification is silent without sound and hides the text in privacy mode", async () => {
  const sys = fakeSystem();
  await testNotification({ sound_enabled: false, privacy_mode: true }, sys.deps);
  expect(sys.notes[0].silent).toBe(true);
  expect(sys.plays).toBe(0);
  expect(sys.notes[0].body).toBe("Bạn có tin nhắn mới (Chế độ riêng tư)");
});

test("the test notification is unavailable when permission is denied or the system does not show it", async () => {
  const denied = fakeSystem();
  denied.permission = "denied";
  expect(await codeOfFailure(testNotification({ sound_enabled: true, privacy_mode: false }, denied.deps))).toBe("unavailable");
  expect(denied.notes.length).toBe(0);

  const dropped = fakeSystem();
  dropped.shown = false;
  expect(await codeOfFailure(testNotification({ sound_enabled: true, privacy_mode: false }, dropped.deps))).toBe("unavailable");
});

// ---- autostart ----

test("autostart reports the system's state on a supported platform", async () => {
  const sys = fakeSystem("linux");
  expect(await autostartState(sys.deps)).toEqual({ enabled: false, supported: true });
  sys.login.enabled = true;
  expect(await autostartState(sys.deps)).toEqual({ enabled: true, supported: true });
});

test("autostart is unsupported on an unknown platform and when the system will not answer", async () => {
  const other = fakeSystem("freebsd");
  expect(await autostartState(other.deps)).toEqual({ enabled: false, supported: false });

  const failing = fakeSystem("macos");
  failing.loginFails = true;
  expect(await autostartState(failing.deps)).toEqual({ enabled: false, supported: false });
});

test("setAutostart turns it on and off and answers what the system now has", async () => {
  const sys = fakeSystem("windows");
  expect(await setAutostart(true, sys.deps)).toEqual({ enabled: true });
  expect(sys.login.enabled).toBe(true);
  expect(await setAutostart(false, sys.deps)).toEqual({ enabled: false });
  expect(sys.login.enabled).toBe(false);
});

// ---- #235: a data folder outside the grants gets its own message, not "does not exist" or a raw error ----

test("open: a spool outside the fs grants is data_folder_denied, not a missing file (#235)", async () => {
  const sys = fakeSystem();
  putFile(sys, `${SPOOL}/abc.bin`, "x");
  sys.denyUnder = DATA;
  expect(await codeOfFailure(openAttachmentFile(`${SPOOL}/abc.bin`, DATA, sys.deps))).toBe(DATA_FOLDER_DENIED);
  expect(sys.runs.length).toBe(0);
});

test("save: reading the spool or writing exports outside the grants is data_folder_denied (#235)", async () => {
  const attachment = (): { localPath: string; fileName: string } => ({ localPath: `${SPOOL}/abc.bin`, fileName: "a.pdf" });
  const readDenied = fakeSystem();
  putFile(readDenied, `${SPOOL}/abc.bin`, "x");
  readDenied.denyUnder = SPOOL;
  expect(await codeOfFailure(saveAttachmentAs(1, attachment(), DATA, readDenied.deps))).toBe(DATA_FOLDER_DENIED);
  const writeDenied = fakeSystem();
  putFile(writeDenied, `${SPOOL}/abc.bin`, "x");
  writeDenied.denyUnder = exportsDir(DATA);
  expect(await codeOfFailure(saveAttachmentAs(1, attachment(), DATA, writeDenied.deps))).toBe(DATA_FOLDER_DENIED);
  expect(writeDenied.writes.length).toBe(0);
});

test("csv export outside the grants is data_folder_denied (#235)", async () => {
  const sys = fakeSystem();
  sys.denyUnder = exportsDir(DATA);
  expect(await codeOfFailure(exportCsv("a.csv", "x", DATA, sys.deps))).toBe(DATA_FOLDER_DENIED);
});

test("a missing spool file stays invalid_request, so the denied message is only for a real denial (#235)", async () => {
  const sys = fakeSystem();
  expect(await codeOfFailure(openAttachmentFile(`${SPOOL}/none.bin`, DATA, sys.deps))).toBe("invalid_request");
});

test("data_folder_denied has a sentence for the person and is `fix` (no Retry button), never the generic one (#235)", () => {
  const f = failure(new GapError(DATA_FOLDER_DENIED, "x"));
  expect(f.code).toBe(DATA_FOLDER_DENIED);
  expect(f.message).toBe(MESSAGE_FOR_CODE.data_folder_denied);
  expect(f.message).not.toBe(MESSAGE_FOR_CODE.internal);
  expect(f.action).toBe("fix");
});

// ---- #438: open-cache, detached launcher, open folder ----

const CACHE = openCacheDir(DATA);
const STAGE = `${SPOOL}/stage-00ff00ff00ff00ff00ff00ff00ff00ff.dat`;

/** A Linux system whose detached launcher records what it was asked and answers `{ opened: true }`. */
function detachedSystem(): { sys: ReturnType<typeof fakeSystem>; deps: GapDeps; calls: OpenDetachedRequest[] } {
  const sys = fakeSystem("linux");
  const calls: OpenDetachedRequest[] = [];
  const deps: GapDeps = {
    ...sys.deps,
    openDetached: async (req) => {
      calls.push(req);
      return { opened: true };
    },
  };
  return { sys, deps, calls };
}

test("open-cache is a folder under the data dir", () => {
  expect(CACHE).toBe(`${DATA}/open-cache`);
});

test("extensionForMime knows the office, audio, video and archive types (#438)", () => {
  const cases: [string, string][] = [
    ["application/pdf", "pdf"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
    ["application/msword", "doc"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
    ["application/vnd.ms-excel", "xls"],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
    ["application/vnd.ms-powerpoint", "ppt"],
    ["audio/ogg", "ogg"],
    ["audio/wav", "wav"],
    ["video/quicktime", "mov"],
    ["video/webm", "webm"],
    ["application/json", "json"],
  ];
  for (const [mime, ext] of cases) expect(extensionForMime(mime)).toBe(ext);
  expect(extensionForMime("application/x-unknown")).toBe("bin");
});

test("an attachment with meta is staged as <open-cache>/<id>/<name>.pdf, not stage-<hex>.dat, and opened detached (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE, "PDFDATA");
  const res = await openAttachmentFile(STAGE, DATA, deps, { attachmentId: 7, fileName: "hop dong.pdf", mimeType: "application/pdf" });
  expect(res).toEqual({ opened: true, localPath: `${CACHE}/7/hop dong.pdf` });
  expect(textOf(sys.files.get(`${CACHE}/7/hop dong.pdf`)?.data ?? new Uint8Array())).toBe("PDFDATA");
  expect(calls).toEqual([{ kind: "file", target: `${CACHE}/7/hop dong.pdf`, dataDir: DATA }]);
  expect(sys.runs.length).toBe(0);
});

test("a name without an extension gets one from the mime type (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE, "x");
  await openAttachmentFile(STAGE, DATA, deps, { attachmentId: 8, fileName: "bao-gia", mimeType: "application/pdf" });
  expect(calls[0].target).toBe(`${CACHE}/8/bao-gia.pdf`);
});

test("opening the same attachment twice reuses the staged file: one write (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE, "PDFDATA");
  const meta = { attachmentId: 9, fileName: "a.pdf", mimeType: "application/pdf" };
  await openAttachmentFile(STAGE, DATA, deps, meta);
  await openAttachmentFile(STAGE, DATA, deps, meta);
  expect(sys.writes.length).toBe(1);
  expect(calls.length).toBe(2);
});

test("a changed attachment under the same name replaces the staged copy (#438)", async () => {
  const { sys, deps } = detachedSystem();
  const meta = { attachmentId: 9, fileName: "a.pdf", mimeType: "application/pdf" };
  putFile(sys, STAGE, "v1");
  await openAttachmentFile(STAGE, DATA, deps, meta);
  putFile(sys, STAGE, "version2");
  await openAttachmentFile(STAGE, DATA, deps, meta);
  expect(textOf(sys.files.get(`${CACHE}/9/a.pdf`)?.data ?? new Uint8Array())).toBe("version2");
});

test("a runnable name is refused BEFORE anything is written or opened, on every platform (#438)", async () => {
  for (const platform of ["linux", "macos", "windows"]) {
    for (const name of ["setup.exe", "a.lnk", "x.sh", "y.bat", "z.js"]) {
      const sys = fakeSystem(platform);
      const calls: OpenDetachedRequest[] = [];
      const deps: GapDeps = { ...sys.deps, openDetached: async (req) => (calls.push(req), { opened: true }) };
      putFile(sys, STAGE);
      expect(await codeOfFailure(openAttachmentFile(STAGE, DATA, deps, { attachmentId: 3, fileName: name, mimeType: "" }))).toBe("invalid_request");
      expect(sys.writes.length).toBe(0);
      expect(sys.runs.length).toBe(0);
      expect(calls.length).toBe(0);
    }
  }
});

test("a symlink at open-cache, at the bucket or at the target is refused and nothing is written (#438)", async () => {
  for (const link of [CACHE, `${CACHE}/5`, `${CACHE}/5/a.pdf`]) {
    const { sys, deps, calls } = detachedSystem();
    putFile(sys, STAGE);
    sys.files.set(link, { kind: "symlink" });
    expect(await codeOfFailure(openAttachmentFile(STAGE, DATA, deps, { attachmentId: 5, fileName: "a.pdf", mimeType: "application/pdf" }))).toBe("invalid_request");
    expect(sys.writes.length).toBe(0);
    expect(calls.length).toBe(0);
  }
});

test("a file over 8 MiB is refused before it is staged (#438)", async () => {
  const { sys, deps } = detachedSystem();
  sys.files.set(STAGE, { kind: "file", data: new Uint8Array(8 * 1024 * 1024 + 1) });
  expect(await codeOfFailure(openAttachmentFile(STAGE, DATA, deps, { attachmentId: 6, fileName: "big.pdf", mimeType: "application/pdf" }))).toBe("invalid_request");
  expect(sys.writes.length).toBe(0);
});

test("a name with a path or a traversal is cut to its last segment inside the bucket (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE);
  await openAttachmentFile(STAGE, DATA, deps, { attachmentId: 4, fileName: "../../etc/passwd.pdf", mimeType: "application/pdf" });
  expect(calls[0].target.startsWith(`${CACHE}/4/`)).toBe(true);
  expect(calls[0].target.includes("..")).toBe(false);
});

test("without an attachment id the bucket is 'local' (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE);
  await openAttachmentFile(STAGE, DATA, deps, { fileName: "a.pdf", mimeType: "application/pdf" });
  expect(calls[0].target).toBe(`${CACHE}/local/a.pdf`);
});

test("old buckets past the limit are swept, the one in use stays (#438)", async () => {
  const { sys, deps } = detachedSystem();
  for (let i = 1; i <= 70; i++) {
    sys.files.set(`${CACHE}/${i}`, { kind: "dir" });
    putFile(sys, `${CACHE}/${i}/f.pdf`, "x");
  }
  putFile(sys, STAGE);
  await openAttachmentFile(STAGE, DATA, deps, { attachmentId: 1000, fileName: "new.pdf", mimeType: "application/pdf" });
  expect(sys.files.has(`${CACHE}/1000/new.pdf`)).toBe(true);
  expect(sys.removed.length).toBeGreaterThan(0);
  expect(sys.removed.includes(`${CACHE}/1/f.pdf`)).toBe(true);
  expect(sys.removed.some((p) => p.startsWith(`${CACHE}/1000/`))).toBe(false);
});

test("without a detached launcher (macOS, Windows, an older fake) the viewer is started through process.run (#438)", async () => {
  const sys = fakeSystem("linux");
  putFile(sys, STAGE);
  const res = await openAttachmentFile(STAGE, DATA, sys.deps, { attachmentId: 2, fileName: "a.pdf", mimeType: "application/pdf" });
  expect(sys.runs).toEqual([{ program: "xdg-open", args: [res.localPath], timeoutMs: 15_000 }]);
  const mac = fakeSystem("macos");
  const macDeps: GapDeps = { ...mac.deps, openDetached: async () => ({ opened: true }) };
  putFile(mac, STAGE);
  await openAttachmentFile(STAGE, DATA, macDeps, { attachmentId: 2, fileName: "a.pdf", mimeType: "application/pdf" });
  expect(mac.runs[0].program).toBe("open");
});

test("a failure of the detached launcher maps -120..-123 to invalid_request, anything else to unavailable (#438)", async () => {
  const codes: [number | string, string][] = [[-120, "invalid_request"], [-121, "invalid_request"], [-122, "invalid_request"], [-123, "invalid_request"], [-124, "unavailable"], [-125, "unavailable"], ["boom", "unavailable"]];
  for (const [code, expected] of codes) {
    const sys = fakeSystem("linux");
    putFile(sys, STAGE);
    const deps: GapDeps = { ...sys.deps, openDetached: async () => { throw Object.assign(new Error("worker"), { code }); } };
    expect(await codeOfFailure(openAttachmentFile(STAGE, DATA, deps, { attachmentId: 1, fileName: "a.pdf", mimeType: "application/pdf" }))).toBe(expected);
  }
});

test("openContainingFolder opens the folder through the detached launcher on Linux with the data dir (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  const res = await openContainingFolder(`${exportsDir(DATA)}/a b.pdf`, deps, DATA);
  expect(res.opened).toBe(true);
  expect(calls).toEqual([{ kind: "folder", target: exportsDir(DATA), dataDir: DATA }]);
  expect(sys.runs.length).toBe(0);
});

test("openAttachmentFolder saves into exports once and opens that folder, for any file name (#438)", async () => {
  const { sys, deps, calls } = detachedSystem();
  putFile(sys, STAGE, "PDFDATA");
  const att = { localPath: STAGE, fileName: "hop dong.pdf", mimeType: "application/pdf" };
  const first = await openAttachmentFolder(11, att, DATA, deps);
  const second = await openAttachmentFolder(11, att, DATA, deps);
  expect(first).toEqual({ opened: true, savedPath: `${exportsDir(DATA)}/hop dong.pdf`, folderPath: exportsDir(DATA) });
  expect(second.savedPath).toBe(first.savedPath);
  expect(sys.writes.length).toBe(1);
  expect(calls).toEqual([
    { kind: "folder", target: exportsDir(DATA), dataDir: DATA },
    { kind: "folder", target: exportsDir(DATA), dataDir: DATA },
  ]);
});

test("RS #562: resolveSpoolPath resolves relative attachments-spool/<file> and leaves traversal/outside inputs untouched", async () => {
  const hashName = `${"a".repeat(64)}.pdf`;
  expect(resolveSpoolPath(`attachments-spool/${hashName}`, DATA)).toBe(`${SPOOL}/${hashName}`);
  expect(resolveSpoolPath("attachments-spool/../etc/passwd", DATA)).toBe("attachments-spool/../etc/passwd");
  expect(resolveSpoolPath("attachments-spool/..", DATA)).toBe("attachments-spool/..");
  expect(resolveSpoolPath("attachments-spool/sub/a.pdf", DATA)).toBe("attachments-spool/sub/a.pdf");
  expect(resolveSpoolPath("/other/path/a.pdf", DATA)).toBe("/other/path/a.pdf");

  const { sys, deps } = detachedSystem();
  putFile(sys, `${SPOOL}/${hashName}`, "PDFBYTES");
  const opened = await openAttachmentFile(`attachments-spool/${hashName}`, DATA, deps);
  expect(opened).toEqual({ opened: true, localPath: `${SPOOL}/${hashName}` });
  const saved = await saveAttachmentAs(42, { localPath: `attachments-spool/${hashName}`, fileName: "invoice.pdf", mimeType: "application/pdf" }, DATA, deps);
  expect(saved.savedPath).toBe(`${exportsDir(DATA)}/invoice.pdf`);
  expect(await codeOfFailure(openAttachmentFile("attachments-spool/../outside.pdf", DATA, deps))).toBe("invalid_request");
});
