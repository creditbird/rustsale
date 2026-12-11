// RS-V4 P2 #185: the GAP shims (open file, save attachment, CSV export, test notification, autostart),
// run against in-memory system calls. Real-platform behaviour (xdg-open, a real notification) is not covered.
import { expect, test } from "nsh/test";
import { fakeSystem, putFile, textOf } from "./gapFakes";
import {
  autostartState,
  exportCsv,
  exportsDir,
  GapError,
  isRunnableName,
  openAttachmentFile,
  openCommand,
  resolveContainedFile,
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

test("save never overwrites: a second file with the same name gets (2), then (3)", async () => {
  const sys = fakeSystem();
  putFile(sys, `${SPOOL}/a.bin`, "1");
  const attachment = { localPath: `${SPOOL}/a.bin`, fileName: "anh.png", mimeType: "image/png" };
  const first = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  const second = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  const third = await saveAttachmentAs(1, attachment, DATA, sys.deps);
  expect(first.savedPath).toBe(`${exportsDir(DATA)}/anh.png`);
  expect(second.savedPath).toBe(`${exportsDir(DATA)}/anh (2).png`);
  expect(third.savedPath).toBe(`${exportsDir(DATA)}/anh (3).png`);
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
  const path = await exportCsv("RustSale_Leads_2026.csv", '"Name"\r\n"An"', DATA, sys.deps);
  expect(path).toBe(`${exportsDir(DATA)}/RustSale_Leads_2026.csv`);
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

test("export refuses a CSV over 8 MiB", async () => {
  const sys = fakeSystem();
  const big = "a".repeat(8 * 1024 * 1024 + 1);
  expect(await codeOfFailure(exportCsv("x.csv", big, DATA, sys.deps))).toBe("invalid_request");
  expect(sys.writes.length).toBe(0);
});

// ---- notification ----

test("the test notification shows the full text with sound when allowed", async () => {
  const sys = fakeSystem();
  await testNotification({ sound_enabled: true, privacy_mode: false }, sys.deps);
  expect(sys.notes.length).toBe(1);
  expect(sys.notes[0].title).toBe("[RustSale] Thông báo thử nghiệm");
  expect(sys.notes[0].body.includes("RustSale CRM")).toBe(true);
  expect(sys.notes[0].silent).toBe(false);
});

test("the test notification is silent without sound and hides the text in privacy mode", async () => {
  const sys = fakeSystem();
  await testNotification({ sound_enabled: false, privacy_mode: true }, sys.deps);
  expect(sys.notes[0].silent).toBe(true);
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
