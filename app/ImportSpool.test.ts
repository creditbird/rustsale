// RS-V4 #184 (NSH-1): the import spool behind `ImportLeads.pickFile`, run against an in-memory picker and folder.
// Real-platform behaviour (the system file dialog, the real `fs/promises` limits) is not covered here.
import { expect, test } from "nsh/test";
import { GapError } from "./stores/gapShims";
import {
  discardImportFile,
  IMPORT_EXTENSIONS,
  importExtensionOf,
  importSpoolDir,
  isImportSpoolPath,
  LEGACY_XLS_UNSUPPORTED_MESSAGE,
  MAX_IMPORT_BYTES,
  pickImportFile,
  sweepImportSpool,
  type ImportSpoolDeps,
  type PickedFileLike,
} from "./stores/importSpool";

const DATA = "/data/rustsale";
const SPOOL = importSpoolDir(DATA);
const UUID_A = "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b";
const UUID_B = "7c6d5e4f-3a2b-4c1d-9e8f-0a1b2c3d4e5f";

interface Fake {
  deps: ImportSpoolDeps;
  files: Map<string, Uint8Array>;
  requests: unknown[];
  calls: string[];
}

function fake(picked: PickedFileLike[], ids: string[] = [UUID_A, UUID_B]): Fake {
  const files = new Map<string, Uint8Array>();
  const requests: unknown[] = [];
  const calls: string[] = [];
  const queue = [...ids];
  const deps: ImportSpoolDeps = {
    pickFiles: async (request) => {
      requests.push(request);
      return picked;
    },
    fs: {
      mkdir: async (path) => {
        calls.push(`mkdir ${path}`);
      },
      writeFile: async (path, data) => {
        calls.push(`write ${path}`);
        files.set(path, data);
      },
      unlink: async (path) => {
        calls.push(`unlink ${path}`);
        if (!files.delete(path)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      },
      readdir: async (path) => {
        if (path !== SPOOL) throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
        return [...files.keys()].map((p) => p.slice(SPOOL.length + 1));
      },
    },
    uuid: () => queue.shift() ?? UUID_B,
  };
  return { deps, files, requests, calls };
}

function pickedFile(name: string, bytes: Uint8Array, status = "read", size = bytes.length): PickedFileLike {
  return { name, size, status, file: status === "read" ? { bytes: async () => bytes } : null };
}

async function failureOf(run: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await run;
  } catch (e) {
    if (e instanceof GapError) return { code: e.code, message: e.message };
    return { code: `other:${String(e)}`, message: "" };
  }
  return { code: "no error", message: "" };
}

const bytesOf = (n: number): Uint8Array => new Uint8Array(n).fill(7);

// ---- the dialog request ----

test("the dialog is limited to one spreadsheet, .xlsx/.csv extensions and the size cap", async () => {
  const f = fake([]);
  expect(await pickImportFile(DATA, f.deps)).toBeNull();
  expect(f.requests).toEqual([
    { multiple: false, filters: [{ name: "Bảng tính (.xlsx, .csv)", extensions: ["xlsx", "csv"] }], maxSize: MAX_IMPORT_BYTES },
  ]);
  expect(IMPORT_EXTENSIONS).toEqual(["xlsx", "csv"]);
  expect(MAX_IMPORT_BYTES).toBe(8 * 1024 * 1024);
});

test("a cancelled dialog stages nothing", async () => {
  const f = fake([]);
  expect(await pickImportFile(DATA, f.deps)).toBeNull();
  expect(f.calls).toEqual([]);
});

// ---- staging ----

test("a picked file is staged as <uuid>.<ext> inside the import spool, bytes intact", async () => {
  const data = new Uint8Array([1, 2, 3, 4, 5]);
  const f = fake([pickedFile("Leads thang 12.XLSX", data)]);
  const path = await pickImportFile(DATA, f.deps);
  expect(path).toBe(`${SPOOL}/${UUID_A}.xlsx`);
  expect(f.files.get(`${SPOOL}/${UUID_A}.xlsx`)).toEqual(data);
  expect(f.calls).toEqual([`mkdir ${SPOOL}`, `write ${SPOOL}/${UUID_A}.xlsx`]);
});

test("each of .xlsx and .csv is accepted, and the extension on disk is lower case", async () => {
  for (const [name, ext] of [["a.xlsx", "xlsx"], ["c.CSV", "csv"], ["d.XLSX", "xlsx"]] as const) {
    const f = fake([pickedFile(name, bytesOf(10))]);
    expect(await pickImportFile(DATA, f.deps)).toBe(`${SPOOL}/${UUID_A}.${ext}`);
  }
});

test("legacy .xls (Excel 1997-2003) is refused with an actionable Vietnamese message and nothing is written", async () => {
  for (const name of ["legacy.xls", "OLD_REPORT.XLS", "ten.Xls"]) {
    const f = fake([pickedFile(name, bytesOf(10))]);
    const failed = await failureOf(pickImportFile(DATA, f.deps));
    expect(failed.code).toBe("invalid_request");
    expect(failed.message).toBe(LEGACY_XLS_UNSUPPORTED_MESSAGE);
    expect(f.calls).toEqual([]);
    expect(importExtensionOf(name)).toBeNull();
  }
  expect(isImportSpoolPath(`${SPOOL}/${UUID_A}.xls`, DATA)).toBe(false);
});

test("not one character of the picked name reaches the path", async () => {
  const names = [
    "../../etc/passwd.csv",
    "..\\..\\Windows\\win.ini.xlsx",
    "leads ' \" ; rm -rf ~ $(id).csv",
    "con.xlsx",
    "ten\u0000nul.xlsx",
    "/abs/olute.csv",
    "tiếng Việt có dấu.xlsx",
  ];
  for (const name of names) {
    const f = fake([pickedFile(name, bytesOf(10))]);
    const path = await pickImportFile(DATA, f.deps);
    const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    expect(path).toBe(`${SPOOL}/${UUID_A}.${ext}`);
    expect(f.calls.every((c) => !c.includes("passwd") && !c.includes("win.ini") && !c.includes("rm -rf") && !c.includes("olute"))).toBe(true);
    expect([...f.files.keys()]).toEqual([`${SPOOL}/${UUID_A}.${ext}`]);
  }
});

test("two picks never share a file name", async () => {
  const f = fake([pickedFile("a.csv", bytesOf(3))]);
  const one = await pickImportFile(DATA, f.deps);
  const two = await pickImportFile(DATA, f.deps);
  expect(one).toBe(`${SPOOL}/${UUID_A}.csv`);
  expect(two).toBe(`${SPOOL}/${UUID_B}.csv`);
  expect(f.files.size).toBe(2);
});

// ---- refusals (nothing is written) ----

test("another extension is refused with a sentence, and nothing is written", async () => {
  for (const name of ["virus.exe", "page.html", "macro.xlsm", "leads.csv.exe", "leads", "leads.", ".csv.bak"]) {
    const f = fake([pickedFile(name, bytesOf(10))]);
    const failed = await failureOf(pickImportFile(DATA, f.deps));
    expect(failed.code).toBe("invalid_request");
    expect(failed.message).toContain(".xlsx");
    expect(f.calls).toEqual([]);
  }
});

test("a file the dialog reports as too large is refused without reading it", async () => {
  const f = fake([pickedFile("big.csv", bytesOf(0), "tooLarge", MAX_IMPORT_BYTES + 1)]);
  const failed = await failureOf(pickImportFile(DATA, f.deps));
  expect(failed.code).toBe("invalid_request");
  expect(failed.message).toContain("8 MiB");
  expect(f.calls).toEqual([]);
});

test("a size field over the cap is refused, and so are bytes over the cap whatever the field says", async () => {
  const over = fake([pickedFile("big.csv", bytesOf(10), "read", MAX_IMPORT_BYTES + 1)]);
  expect((await failureOf(pickImportFile(DATA, over.deps))).code).toBe("invalid_request");
  expect(over.calls).toEqual([]);

  const lying = fake([pickedFile("liar.csv", bytesOf(MAX_IMPORT_BYTES + 1), "read", 10)]);
  const failed = await failureOf(pickImportFile(DATA, lying.deps));
  expect(failed.code).toBe("invalid_request");
  expect(lying.calls).toEqual([]);
});

test("a file of exactly the cap is staged", async () => {
  const f = fake([pickedFile("edge.xlsx", bytesOf(MAX_IMPORT_BYTES))]);
  expect(await pickImportFile(DATA, f.deps)).toBe(`${SPOOL}/${UUID_A}.xlsx`);
});

test("an empty file is refused", async () => {
  const f = fake([pickedFile("empty.csv", bytesOf(0))]);
  expect((await failureOf(pickImportFile(DATA, f.deps))).code).toBe("invalid_request");
  expect(f.calls).toEqual([]);
});

test("a uuid that is not a uuid is never used in a path", async () => {
  const f = fake([pickedFile("a.csv", bytesOf(3))], ["../../evil"]);
  expect((await failureOf(pickImportFile(DATA, f.deps))).code).toBe("internal");
  expect(f.calls).toEqual([]);
});

test("a data folder NSH denies becomes data_folder_denied, not the raw error", async () => {
  const f = fake([pickedFile("a.csv", bytesOf(3))]);
  f.deps.fs.writeFile = async () => {
    throw Object.assign(new Error("denied"), { code: "ERR_ACCESS_DENIED", permission: "fs" });
  };
  expect((await failureOf(pickImportFile(DATA, f.deps))).code).toBe("data_folder_denied");
});

// ---- helpers ----

test("importExtensionOf takes only the last dot and only the allow-list", () => {
  expect(importExtensionOf("a.b.CSV")).toBe("csv");
  expect(importExtensionOf("a.xlsx.exe")).toBeNull();
  expect(importExtensionOf("xlsx")).toBeNull();
  expect(importExtensionOf("")).toBeNull();
});

test("isImportSpoolPath accepts exactly <spool>/<uuid>.<ext>", () => {
  expect(isImportSpoolPath(`${SPOOL}/${UUID_A}.csv`, DATA)).toBe(true);
  for (const bad of [
    `${SPOOL}/${UUID_A}.exe`,
    `${SPOOL}/${UUID_A}.csv.exe`,
    `${SPOOL}/../${UUID_A}.csv`,
    `${SPOOL}/sub/${UUID_A}.csv`,
    `${DATA}/${UUID_A}.csv`,
    `${DATA}/rustsale.db`,
    `${SPOOL}/notes.csv`,
    `import-spool/${UUID_A}.csv`,
    `/etc/passwd`,
    "",
  ]) {
    expect(isImportSpoolPath(bad, DATA)).toBe(false);
  }
});

// ---- cleanup ----

test("discardImportFile removes a staged copy, and a copy already gone counts as removed", async () => {
  const f = fake([pickedFile("a.csv", bytesOf(3))]);
  const path = await pickImportFile(DATA, f.deps);
  expect(await discardImportFile(path, DATA, f.deps)).toBe(true);
  expect(f.files.size).toBe(0);
  expect(await discardImportFile(path, DATA, f.deps)).toBe(true);
});

test("discardImportFile never touches a path outside the spool", async () => {
  const f = fake([]);
  f.files.set(`${DATA}/rustsale.db`, bytesOf(3));
  for (const bad of [`${DATA}/rustsale.db`, `${SPOOL}/../rustsale.db`, `${SPOOL}/${UUID_A}.sh`, "relative.csv", null]) {
    expect(await discardImportFile(bad, DATA, f.deps)).toBe(false);
  }
  expect(f.calls).toEqual([]);
  expect(f.files.size).toBe(1);
});

test("discardImportFile reports a failed removal and does not throw", async () => {
  const f = fake([]);
  f.deps.fs.unlink = async () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  expect(await discardImportFile(`${SPOOL}/${UUID_A}.csv`, DATA, f.deps)).toBe(false);
});

test("sweepImportSpool removes the leftover copies and nothing else", async () => {
  const f = fake([]);
  f.files.set(`${SPOOL}/${UUID_A}.csv`, bytesOf(3));
  f.files.set(`${SPOOL}/${UUID_B}.xlsx`, bytesOf(3));
  f.files.set(`${SPOOL}/keep-me.txt`, bytesOf(3));
  expect(await sweepImportSpool(DATA, f.deps)).toBe(2);
  expect([...f.files.keys()]).toEqual([`${SPOOL}/keep-me.txt`]);
});

test("sweepImportSpool on a folder that does not exist yet does nothing", async () => {
  const f = fake([]);
  f.deps.fs.readdir = async () => {
    throw Object.assign(new Error("none"), { code: "ENOENT" });
  };
  expect(await sweepImportSpool(DATA, f.deps)).toBe(0);
});
