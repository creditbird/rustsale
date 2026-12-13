// RS-V4 #184 (NSH-1): attachments and QR images in TSX, run against an in-memory picker, clipboard, folder and engine.
// The system file dialog, the real clipboard and the real engine ops (Elsu's `conversationNetwork.*`) are not covered here.
import { expect, test } from "nsh/test";
import { Buffer } from "buffer";
import { GapError } from "./stores/gapShims";
import {
  attachmentMediaDataUrl,
  discardIncoming,
  discardStagedAttachment,
  downloadAttachment,
  incomingDir,
  incomingExtensionOf,
  isIncomingPath,
  MAX_STAGE_BYTES,
  parseImageDataUrl,
  pickAndStageAttachments,
  qrPngDataUrl,
  qrSpoolDir,
  readStagedImageDataUrl,
  sniffImageMime,
  stageClipboardImageFromSystem,
  whatsappQrImage,
  type MediaDeps,
  type PickedFileLike,
} from "./stores/mediaSpool";

const DATA = "/data/rustsale";
const SPOOL = `${DATA}/attachments-spool`;
const INCOMING = incomingDir(DATA);
const QR = qrSpoolDir(DATA);
const UUID_A = "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b";
const UUID_B = "7c6d5e4f-3a2b-4c1d-9e8f-0a1b2c3d4e5f";
const STAGE_ID = "stage-0123456789abcdef0123456789abcdef";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2]);

interface Entry {
  bytes: Uint8Array;
  symlink?: boolean;
}

interface Fake {
  deps: MediaDeps;
  files: Map<string, Entry>;
  engineCalls: { op: string; args: Record<string, unknown> | undefined }[];
  /** What the folder held at the moment the engine was called. */
  seenAtEngine: string[][];
  requests: unknown[];
  fetched: string[];
}

interface Options {
  picked?: PickedFileLike[];
  clipboard?: { url: string } | null;
  fetchBytes?: Uint8Array;
  engine?: (op: string, args: Record<string, unknown> | undefined) => unknown;
  files?: Record<string, Entry>;
  ids?: string[];
}

function fake(opts: Options = {}): Fake {
  const files = new Map<string, Entry>(Object.entries(opts.files ?? {}));
  const engineCalls: Fake["engineCalls"] = [];
  const seenAtEngine: string[][] = [];
  const requests: unknown[] = [];
  const fetched: string[] = [];
  const queue = [...(opts.ids ?? [UUID_A, UUID_B])];
  const missing = (): Error => Object.assign(new Error("no such file"), { code: "ENOENT" });
  const deps: MediaDeps = {
    pickFiles: async (request) => {
      requests.push(request);
      return opts.picked ?? [];
    },
    readClipboardImage: async () => opts.clipboard ?? null,
    fetchBytes: async (url) => {
      fetched.push(url);
      return opts.fetchBytes ?? PNG;
    },
    fs: {
      lstat: async (path) => {
        const e = files.get(path);
        if (e === undefined) throw missing();
        return { isFile: () => e.symlink !== true, isSymbolicLink: () => e.symlink === true, size: e.bytes.length };
      },
      readFile: async (path) => {
        const e = files.get(path);
        if (e === undefined) throw missing();
        return e.bytes;
      },
      writeFile: async (path, data) => {
        files.set(path, { bytes: typeof data === "string" ? new Uint8Array() : data });
      },
      mkdir: async () => undefined,
      exists: async (path) => files.has(path),
      unlink: async (path) => {
        if (!files.delete(path)) throw missing();
      },
    },
    uuid: () => queue.shift() ?? UUID_B,
    engine: {
      call: async (op, args) => {
        engineCalls.push({ op, args });
        seenAtEngine.push([...files.keys()]);
        const reply = opts.engine?.(op, args);
        if (reply instanceof Error) throw reply;
        return reply ?? [];
      },
    },
  };
  return { deps, files, engineCalls, seenAtEngine, requests, fetched };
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

// ---- names and paths ----

test("the incoming copies live in attachment-spool (singular, flat); the stager folder is attachments-spool (plural)", () => {
  expect(SPOOL).toBe("/data/rustsale/attachments-spool");
  expect(INCOMING).toBe("/data/rustsale/attachment-spool");
  expect(QR).toBe("/data/rustsale/qr-spool");
});

test("isIncomingPath accepts only <uuid>.<ext> directly in incoming", () => {
  expect(isIncomingPath(`${INCOMING}/${UUID_A}.png`, DATA)).toBe(true);
  expect(isIncomingPath(`${INCOMING}/${UUID_A}`, DATA)).toBe(false);
  expect(isIncomingPath(`${INCOMING}/evil.png`, DATA)).toBe(false);
  expect(isIncomingPath(`${SPOOL}/${UUID_A}.png`, DATA)).toBe(false);
  expect(isIncomingPath(`${INCOMING}/sub/${UUID_A}.png`, DATA)).toBe(false);
  expect(isIncomingPath(`${INCOMING}/../${UUID_A}.png`, DATA)).toBe(false);
  expect(isIncomingPath(`${QR}/${UUID_A}.png`, DATA)).toBe(false);
  expect(isIncomingPath(`relative/${UUID_A}.png`, DATA)).toBe(false);
});

test("only letters and digits of the picked extension reach the path", () => {
  expect(incomingExtensionOf("Bao gia.PDF")).toBe("pdf");
  expect(incomingExtensionOf("noext")).toBe("bin");
  expect(incomingExtensionOf("a.tar.gz")).toBe("gz");
  expect(incomingExtensionOf("a.p/ng")).toBe("bin");
  expect(incomingExtensionOf("a.waytoolongext")).toBe("bin");
  expect(incomingExtensionOf("a.")).toBe("bin");
});

// ---- pick and stage ----

test("a picked file is written as <uuid>.<ext>, the engine gets only paths, and the copy is gone afterwards", async () => {
  const f = fake({ picked: [pickedFile("Bao gia.PDF", new Uint8Array([1, 2, 3]))], engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  const staged = await pickAndStageAttachments(42, DATA, f.deps);
  expect(staged).toEqual([{ stagedAttachmentId: STAGE_ID }]);
  expect(f.requests).toEqual([{ multiple: true, maxSize: MAX_STAGE_BYTES }]);
  expect(f.engineCalls).toEqual([
    { op: "conversationNetwork.stageAttachmentPaths", args: { conversationId: 42, paths: [`${INCOMING}/${UUID_A}.pdf`], fileNames: ["Bao gia.PDF"] } },
  ]);
  expect(f.seenAtEngine[0]).toEqual([`${INCOMING}/${UUID_A}.pdf`]);
  expect(f.files.size).toBe(0);
});

test("several files are staged in one call, in the order picked", async () => {
  const f = fake({ picked: [pickedFile("a.png", PNG), pickedFile("b.jpg", JPEG)] });
  await pickAndStageAttachments(1, DATA, f.deps);
  expect(f.engineCalls).toHaveLength(1);
  expect(f.engineCalls[0]?.args).toEqual({ conversationId: 1, paths: [`${INCOMING}/${UUID_A}.png`, `${INCOMING}/${UUID_B}.jpg`], fileNames: ["a.png", "b.jpg"] });
  expect(f.files.size).toBe(0);
});

test("a cancelled dialog resolves [] and calls nothing", async () => {
  const f = fake({ picked: [] });
  expect(await pickAndStageAttachments(1, DATA, f.deps)).toEqual([]);
  expect(f.engineCalls).toEqual([]);
  expect(f.files.size).toBe(0);
});

test("the incoming copy is removed when the engine refuses", async () => {
  const f = fake({ picked: [pickedFile("a.png", PNG)], engine: () => new Error("engine said no") });
  const err = await failureOf(pickAndStageAttachments(1, DATA, f.deps));
  expect(err.code).toBe("other:Error: engine said no");
  expect(f.files.size).toBe(0);
});

test("a file over 8 MiB is refused, and the copies already written are removed", async () => {
  const f = fake({ picked: [pickedFile("a.png", PNG), pickedFile("big.bin", new Uint8Array(MAX_STAGE_BYTES + 1))] });
  const err = await failureOf(pickAndStageAttachments(1, DATA, f.deps));
  expect(err.code).toBe("invalid_request");
  expect(err.message).toContain("8 MiB");
  expect(f.engineCalls).toEqual([]);
  expect(f.files.size).toBe(0);
});

test("the size the dialog reports is not trusted, and an unread or empty file is refused", async () => {
  for (const item of [
    pickedFile("lie.bin", new Uint8Array(MAX_STAGE_BYTES + 1), "read", 10),
    pickedFile("empty.bin", new Uint8Array(0)),
    pickedFile("skipped.bin", new Uint8Array(1), "too_large"),
  ]) {
    const f = fake({ picked: [item] });
    expect((await failureOf(pickAndStageAttachments(1, DATA, f.deps))).code).toBe("invalid_request");
    expect(f.engineCalls).toEqual([]);
    expect(f.files.size).toBe(0);
  }
});

test("more than 10 files in one pick are refused before anything is written", async () => {
  const picked = Array.from({ length: 11 }, (_, i) => pickedFile(`f${i}.png`, PNG));
  const f = fake({ picked });
  expect((await failureOf(pickAndStageAttachments(1, DATA, f.deps))).code).toBe("invalid_request");
  expect(f.files.size).toBe(0);
});

test("a bad conversation id is refused before the dialog opens", async () => {
  for (const id of [0, -1, 1.5, Number.NaN]) {
    const f = fake({ picked: [pickedFile("a.png", PNG)] });
    expect((await failureOf(pickAndStageAttachments(id, DATA, f.deps))).code).toBe("invalid_request");
    expect(f.requests).toEqual([]);
  }
});

test("a folder the app may not write becomes data_folder_denied", async () => {
  const f = fake({ picked: [pickedFile("a.png", PNG)] });
  f.deps.fs.writeFile = async () => {
    throw Object.assign(new Error("denied"), { code: "ERR_ACCESS_DENIED", permission: "fs" });
  };
  expect((await failureOf(pickAndStageAttachments(1, DATA, f.deps))).code).toBe("data_folder_denied");
});

// ---- clipboard ----

function pngDataUrl(): string {
  return `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
}

test("a clipboard PNG as a data URL is written as <uuid>.png, staged, and the first staged record is returned", async () => {
  const f = fake({ clipboard: { url: pngDataUrl() }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
  expect(f.engineCalls).toEqual([
    { op: "conversationNetwork.stageAttachmentPaths", args: { conversationId: 7, paths: [`${INCOMING}/${UUID_A}.png`] } },
  ]);
  expect(f.seenAtEngine[0]).toEqual([`${INCOMING}/${UUID_A}.png`]);
  expect(f.files.size).toBe(0);
  expect(f.fetched).toEqual([]);
});

test("a clipboard image behind a non-data URL is fetched", async () => {
  const f = fake({ clipboard: { url: "nsh-blob://clip/1" }, fetchBytes: PNG });
  await stageClipboardImageFromSystem(7, DATA, f.deps);
  expect(f.fetched).toEqual(["nsh-blob://clip/1"]);
  expect(f.engineCalls).toHaveLength(1);
});

test("an empty clipboard stages nothing and resolves null", async () => {
  const f = fake({ clipboard: null });
  expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toBeNull();
  expect(f.engineCalls).toEqual([]);
});

test("a clipboard image that is not a PNG, is empty, is too large or is unreadable is refused", async () => {
  const jpeg = fake({ clipboard: { url: "data:image/jpeg;base64,/9j/4A==" } });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, jpeg.deps))).code).toBe("invalid_request");
  const broken = fake({ clipboard: { url: "data:text/plain;base64,AAAA" } });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, broken.deps))).code).toBe("invalid_request");
  const empty = fake({ clipboard: { url: "nsh-blob://c/2" }, fetchBytes: new Uint8Array(0) });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, empty.deps))).code).toBe("invalid_request");
  const big = fake({ clipboard: { url: "nsh-blob://c/3" }, fetchBytes: new Uint8Array(MAX_STAGE_BYTES + 1) });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, big.deps))).message).toContain("8 MiB");
  for (const f of [jpeg, broken, empty, big]) {
    expect(f.engineCalls).toEqual([]);
    expect(f.files.size).toBe(0);
  }
});

test("parseImageDataUrl splits a base64 image URL and refuses anything else", () => {
  const parsed = parseImageDataUrl(pngDataUrl());
  expect(parsed?.mime).toBe("image/png");
  expect(parsed?.bytes).toEqual(PNG);
  expect(parseImageDataUrl("data:text/html;base64,AAAA")).toBeNull();
  expect(parseImageDataUrl("https://example.com/a.png")).toBeNull();
  expect(parseImageDataUrl("data:image/png,raw")).toBeNull();
});

test("discardIncoming removes one incoming copy and refuses every other path", async () => {
  const f = fake({ files: { [`${INCOMING}/${UUID_A}.png`]: { bytes: PNG }, [`${SPOOL}/stage-x.dat`]: { bytes: PNG } } });
  expect(await discardIncoming(`${SPOOL}/stage-x.dat`, DATA, f.deps)).toBe(false);
  expect(f.files.has(`${SPOOL}/stage-x.dat`)).toBe(true);
  expect(await discardIncoming(`${INCOMING}/${UUID_A}.png`, DATA, f.deps)).toBe(true);
  // already gone is fine
  expect(await discardIncoming(`${INCOMING}/${UUID_A}.png`, DATA, f.deps)).toBe(true);
});

// ---- discard / download pass-through ----

test("discardStagedAttachment and downloadAttachment send named arguments to the engine", async () => {
  const f = fake({ engine: () => ({ ok: true }) });
  await discardStagedAttachment(STAGE_ID, f.deps);
  await downloadAttachment(9, f.deps);
  expect(f.engineCalls).toEqual([
    { op: "conversationNetwork.discardStagedAttachment", args: { stagedAttachmentId: STAGE_ID } },
    { op: "conversationNetwork.downloadAttachment", args: { attachmentId: 9 } },
  ]);
});

test("discard and download refuse a blank id or a non-positive number before calling the engine", async () => {
  const f = fake();
  expect((await failureOf(discardStagedAttachment("  ", f.deps))).code).toBe("invalid_request");
  expect((await failureOf(downloadAttachment(0, f.deps))).code).toBe("invalid_request");
  expect((await failureOf(downloadAttachment(2.5, f.deps))).code).toBe("invalid_request");
  expect(f.engineCalls).toEqual([]);
});

// ---- showing an image ----

test("sniffImageMime reads the first bytes, not the name", () => {
  expect(sniffImageMime(PNG)).toBe("image/png");
  expect(sniffImageMime(JPEG)).toBe("image/jpeg");
  expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]))).toBe("image/gif");
  expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0]))).toBe("image/webp");
  expect(sniffImageMime(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).toBeNull();
  expect(sniffImageMime(new Uint8Array(0))).toBeNull();
});

test("an attachment is downloaded, read from inside the spool and returned as a data URL built here", async () => {
  const path = `${SPOOL}/stage-aaaa.dat`;
  const f = fake({ files: { [path]: { bytes: PNG } }, engine: () => ({ localPath: path }) });
  const image = await attachmentMediaDataUrl(5, DATA, f.deps);
  expect(f.engineCalls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 5 } }]);
  expect(image.mimeType).toBe("image/png");
  expect(image.localPath).toBe(path);
  expect(image.sizeBytes).toBe(PNG.length);
  expect(parseImageDataUrl(image.dataUrl)?.bytes).toEqual(PNG);
});

test("an engine answer with no localPath is not_found", async () => {
  const f = fake({ engine: () => ({}) });
  expect((await failureOf(attachmentMediaDataUrl(5, DATA, f.deps))).code).toBe("not_found");
});

test("a localPath outside the spool, a symlink, a missing file and a non-image are all refused", async () => {
  const inside = `${SPOOL}/stage-b.dat`;
  const outside = `${DATA}/rustsale.db`;
  const link = `${SPOOL}/stage-link.dat`;
  const text = `${SPOOL}/stage-text.dat`;
  const files = {
    [inside]: { bytes: PNG },
    [outside]: { bytes: PNG },
    [link]: { bytes: PNG, symlink: true },
    [text]: { bytes: Uint8Array.from([110, 111, 116, 32, 97, 110, 32, 105, 109, 97, 103, 101]) },
  };
  for (const target of [outside, link, `${SPOOL}/stage-missing.dat`, text, `${SPOOL}/../rustsale.db`, "relative.png"]) {
    const f = fake({ files, engine: () => ({ localPath: target }) });
    expect((await failureOf(attachmentMediaDataUrl(5, DATA, f.deps))).code).toBe("invalid_request");
  }
});

test("a staged image is read by its stage id (path from stagedAttachmentInfo) or by a path in the spool", async () => {
  const path = `${SPOOL}/stage-c.dat`;
  const byId = fake({ files: { [path]: { bytes: JPEG } }, engine: () => ({ localPath: path }) });
  const image = await readStagedImageDataUrl(STAGE_ID, DATA, byId.deps);
  expect(image.mimeType).toBe("image/jpeg");
  expect(byId.engineCalls).toEqual([{ op: "conversationNetwork.stagedAttachmentInfo", args: { stagedAttachmentId: STAGE_ID } }]);
  const byPath = fake({ files: { [path]: { bytes: JPEG } } });
  expect((await readStagedImageDataUrl(path, DATA, byPath.deps)).mimeType).toBe("image/jpeg");
  expect(byPath.engineCalls).toEqual([]);
});

test("a stage id the engine does not know and a blank value are refused", async () => {
  const f = fake({ engine: () => null });
  expect((await failureOf(readStagedImageDataUrl(STAGE_ID, DATA, f.deps))).code).toBe("not_found");
  expect((await failureOf(readStagedImageDataUrl("  ", DATA, f.deps))).code).toBe("invalid_request");
});

// ---- QR ----

test("a QR PNG directly in qr-spool becomes a data URL", async () => {
  const path = `${QR}/zalo-qr-1.png`;
  const f = fake({ files: { [path]: { bytes: PNG } } });
  const url = await qrPngDataUrl(path, DATA, f.deps);
  expect(url.startsWith("data:image/png;base64,")).toBe(true);
  expect(parseImageDataUrl(url)?.bytes).toEqual(PNG);
});

test("a QR path outside qr-spool, in a sub folder, with another extension, a symlink or a JPEG is refused", async () => {
  const files = {
    [`${QR}/ok.png`]: { bytes: JPEG },
    [`${QR}/sub/deep.png`]: { bytes: PNG },
    [`${QR}/note.txt`]: { bytes: PNG },
    [`${QR}/link.png`]: { bytes: PNG, symlink: true },
    [`${SPOOL}/stage-q.png`]: { bytes: PNG },
  };
  for (const path of [`${QR}/ok.png`, `${QR}/sub/deep.png`, `${QR}/note.txt`, `${QR}/link.png`, `${SPOOL}/stage-q.png`, `${QR}/../x.png`, "", `${QR}/a b.png`]) {
    const f = fake({ files });
    expect((await failureOf(qrPngDataUrl(path, DATA, f.deps))).code).toBe("invalid_request");
  }
});

test("the WhatsApp QR is drawn by the engine from qrRaw and read back from the path it answers", async () => {
  const path = `${QR}/wa-1.png`;
  const f = fake({ files: { [path]: { bytes: PNG } }, engine: () => ({ qrPath: path }) });
  const url = await whatsappQrImage("2@abc,def,ghi", DATA, f.deps);
  expect(f.engineCalls).toEqual([{ op: "conversationNetwork.whatsappQrPngPath", args: { qrRaw: "2@abc,def,ghi" } }]);
  expect(parseImageDataUrl(url)?.mime).toBe("image/png");
});

test("a blank qrRaw, or an engine answer with no path or a path elsewhere, is refused", async () => {
  const blank = fake();
  expect((await failureOf(whatsappQrImage("  ", DATA, blank.deps))).code).toBe("invalid_request");
  expect(blank.engineCalls).toEqual([]);
  const none = fake({ engine: () => ({}) });
  expect((await failureOf(whatsappQrImage("x", DATA, none.deps))).code).toBe("internal");
  const away = fake({ files: { "/etc/passwd.png": { bytes: PNG } }, engine: () => ({ qrPath: "/etc/passwd.png" }) });
  expect((await failureOf(whatsappQrImage("x", DATA, away.deps))).code).toBe("invalid_request");
});
