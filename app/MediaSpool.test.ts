// RS-V4 #184 (NSH-1): attachments and QR images in TSX, run against an in-memory picker, clipboard, folder and engine.
// The system file dialog, the real clipboard and the real engine ops (Elsu's `conversationNetwork.*`) are not covered here.
import { expect, test } from "nsh/test";
import { Buffer } from "buffer";
import { GapError } from "./stores/gapShims";
import {
  attachmentMediaDataUrl,
  createMediaLoadController,
  discardIncoming,
  discardStagedAttachment,
  downloadAttachment,
  stageFromAttachment,
  incomingDir,
  incomingExtensionOf,
  inferSpoolImageMime,
  isIncomingPath,
  MAX_DATA_URL_BYTES,
  MAX_RESOLVED_MEDIA,
  MAX_STAGE_BYTES,
  parseImageDataUrl,
  pickAndStageAttachments,
  qrPngDataUrl,
  qrSpoolDir,
  readStagedImageDataUrl,
  realMediaDeps,
  revokeMediaUrl,
  sniffImageMime,
  stageClipboardImageFromSystem,
  stageDroppedFiles,
  stagePastedFiles,
  telegramAttachmentThumbnail,
  thumbsDir,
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
  /** Optional explicit size override for lstat (avoids allocating >15 MiB buffers in unit tests). */
  size?: number;
}

interface Fake {
  deps: MediaDeps;
  files: Map<string, Entry>;
  engineCalls: { op: string; args: Record<string, unknown> | undefined }[];
  /** What the folder held at the moment the engine was called. */
  seenAtEngine: string[][];
  readFileCalls: string[];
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
  preferFileUrl?: boolean;
  preferBlobUrl?: boolean;
}

function fake(opts: Options = {}): Fake {
  const files = new Map<string, Entry>(Object.entries(opts.files ?? {}));
  const engineCalls: Fake["engineCalls"] = [];
  const seenAtEngine: string[][] = [];
  const readFileCalls: string[] = [];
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
    ...(opts.fetchBytes !== undefined
      ? {
          fetchBytes: async (url: string) => {
            fetched.push(url);
            return opts.fetchBytes as Uint8Array;
          },
        }
      : {}),
    fs: {
      lstat: async (path) => {
        const e = files.get(path);
        if (e === undefined) throw missing();
        return {
          isFile: () => e.symlink !== true,
          isSymbolicLink: () => e.symlink === true,
          size: e.size ?? e.bytes.length,
        };
      },
      readFile: async (path) => {
        readFileCalls.push(path);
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
    ...(opts.preferFileUrl !== undefined ? { preferFileUrl: opts.preferFileUrl } : {}),
    ...(opts.preferBlobUrl !== undefined ? { preferBlobUrl: opts.preferBlobUrl } : {}),
  };
  return { deps, files, engineCalls, seenAtEngine, readFileCalls, requests, fetched };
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

test("an empty clipboard asks the media worker to read it and resolves null when there is none", async () => {
  const f = fake({ clipboard: null });
  expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toBeNull();
  expect(f.engineCalls).toEqual([{ op: "conversationNetwork.stageClipboardImage", args: { conversationId: 7 } }]);
  expect(f.files.size).toBe(0);
  const gone = fake({ clipboard: null, engine: () => Object.assign(new Error("none"), { code: "not_found" }) });
  expect(await stageClipboardImageFromSystem(7, DATA, gone.deps)).toBeNull();
});

test("a clipboard image that is empty, too large, unsupported or unreadable is refused with a sentence", async () => {
  const broken = fake({ clipboard: { url: "data:text/plain;base64,AAAA" } });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, broken.deps))).code).toBe("invalid_request");
  const empty = fake({ clipboard: { url: "nsh-blob://c/2" }, fetchBytes: new Uint8Array(0) });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, empty.deps))).message).toBe("Ảnh trống.");
  const big = fake({ clipboard: { url: "nsh-blob://c/3" }, fetchBytes: new Uint8Array(MAX_STAGE_BYTES + 1) });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, big.deps))).message).toContain("8 MiB");
  const bmp = fake({ clipboard: { url: `data:image/bmp;base64,${Buffer.from(new Uint8Array([0x42, 0x4d, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])).toString("base64")}` } });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, bmp.deps))).message).toBe("Chỉ dán được ảnh PNG, JPEG, WebP hoặc GIF.");
  for (const f of [broken, empty, big, bmp]) {
    expect(f.engineCalls).toEqual([]);
    expect(f.files.size).toBe(0);
  }
});

// ---- #446: multi-format clipboard, engine fallback, paste and drop ----

const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 9, 9]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 10]);
const dataUrl = (mime: string, bytes: Uint8Array): string => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
const pasted = (name: string, bytes: Uint8Array, type = "") => ({ name, type, size: bytes.length, bytes: async () => bytes });

test("#446 a clipboard data URL of PNG, JPEG, WebP or GIF is written with the extension its bytes say", async () => {
  const cases: [string, Uint8Array, string][] = [
    ["image/png", PNG, "png"],
    ["image/jpeg", JPEG, "jpg"],
    ["image/webp", WEBP, "webp"],
    ["image/gif", GIF, "gif"],
  ];
  for (const [mime, bytes, ext] of cases) {
    const f = fake({ clipboard: { url: dataUrl(mime, bytes) }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
    expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
    expect(f.seenAtEngine[0]).toEqual([`${INCOMING}/${UUID_A}.${ext}`]);
    expect(f.files.size).toBe(0);
  }
  // A wrong declared type does not matter: the bytes decide.
  const liar = fake({ clipboard: { url: dataUrl("image/png", JPEG) }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  await stageClipboardImageFromSystem(7, DATA, liar.deps);
  expect(liar.seenAtEngine[0]).toEqual([`${INCOMING}/${UUID_A}.jpg`]);
});

test("#446 a clipboard URL that is not data: (nsh-blob:// on Linux) goes to conversationNetwork.stageClipboardImage, never to fetch", async () => {
  expect(realMediaDeps().fetchBytes).toBeUndefined();
  const f = fake({ clipboard: { url: "nsh-blob://clip/1" }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
  expect(f.engineCalls).toEqual([{ op: "conversationNetwork.stageClipboardImage", args: { conversationId: 7 } }]);
  expect(f.files.size).toBe(0);
  const single = fake({ clipboard: { url: "nsh-blob://clip/1" }, engine: () => ({ stagedAttachmentId: STAGE_ID }) });
  expect(await stageClipboardImageFromSystem(7, DATA, single.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
  const refused = fake({ clipboard: { url: "nsh-blob://clip/1" }, engine: () => Object.assign(new Error("big"), { code: "file_too_large" }) });
  expect((await failureOf(stageClipboardImageFromSystem(7, DATA, refused.deps))).code).toBe("other:Error: big");
});

test("#446 Ctrl+V files: PNG, JPEG, WebP, GIF and ordinary files are staged with a name and the right extension", async () => {
  const items: [ReturnType<typeof pasted>, string][] = [
    [pasted("shot.png", PNG, "image/png"), "png"],
    [pasted("", JPEG, "image/jpeg"), "jpg"],
    [pasted("a.webp", WEBP), "webp"],
    [pasted("anim.gif", GIF), "gif"],
    [pasted("Hợp đồng.PDF", PDF, "application/pdf"), "pdf"],
    [pasted("noext", PDF, "application/pdf"), "pdf"],
    [pasted("clip.mp4", new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), "video/mp4"), "mp4"],
  ];
  for (const [file, ext] of items) {
    const f = fake({ engine: () => [{ stagedAttachmentId: STAGE_ID }] });
    expect(await stagePastedFiles(7, { files: [file] }, DATA, f.deps)).toEqual([{ stagedAttachmentId: STAGE_ID }]);
    expect(f.seenAtEngine[0]).toEqual([`${INCOMING}/${UUID_A}.${ext}`]);
    expect(f.files.size).toBe(0);
  }
  const f = fake({ engine: () => [] });
  await stagePastedFiles(7, { files: [pasted("Hợp đồng.pdf", PDF), pasted("", PNG)] }, DATA, f.deps);
  expect(f.engineCalls[0]?.args).toEqual({
    conversationId: 7,
    paths: [`${INCOMING}/${UUID_A}.pdf`, `${INCOMING}/${UUID_B}.png`],
    fileNames: ["Hợp đồng.pdf", "tep-dan.png"],
  });
});

test("#446 Ctrl+V over 8 MiB (tooLarge), empty files and too many files are refused with a sentence, nothing staged", async () => {
  const f = fake();
  const big = await failureOf(stagePastedFiles(7, { tooLarge: [{ name: "phim.mp4", type: "video/mp4", size: 12 * 1024 * 1024 }] }, DATA, f.deps));
  expect(big.code).toBe("invalid_request");
  expect(big.message).toBe('Tệp "phim.mp4" (12.0 MiB) lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.');
  expect((await failureOf(stagePastedFiles(7, { files: [pasted("a.png", new Uint8Array(0))] }, DATA, f.deps))).message).toBe("Tệp trống.");
  const many = Array.from({ length: 11 }, (_, i) => pasted(`f${i}.pdf`, PDF));
  expect((await failureOf(stagePastedFiles(7, { files: many }, DATA, f.deps))).message).toBe("Chỉ gửi tối đa 10 tệp mỗi lần.");
  const huge = { name: "x.zip", type: "", size: 1, bytes: async () => new Uint8Array(MAX_STAGE_BYTES + 1) };
  expect((await failureOf(stagePastedFiles(7, { files: [huge] }, DATA, f.deps))).message).toContain("8 MiB");
  expect(await stagePastedFiles(7, {}, DATA, f.deps)).toEqual([]);
  expect(f.engineCalls).toEqual([]);
  expect(f.files.size).toBe(0);
});

test("#446 a pasted file that fails after another was written removes the copies already written", async () => {
  const f = fake();
  const err = await failureOf(stagePastedFiles(7, { files: [pasted("a.pdf", PDF), pasted("b.pdf", new Uint8Array(0))] }, DATA, f.deps));
  expect(err.message).toBe("Tệp trống.");
  expect(f.files.size).toBe(0);
  expect(f.engineCalls).toEqual([]);
});

test("#446 Ctrl+V of local files (file:// URIs): a regular file is copied; a link, folder, empty or huge file, '..', NUL and http are refused", async () => {
  const f = fake({
    engine: () => [{ stagedAttachmentId: STAGE_ID }],
    files: {
      "/home/u/Ảnh chụp.png": { bytes: PNG },
      "/home/u/real.pdf": { bytes: PDF },
      "/home/u/link.pdf": { bytes: PDF, symlink: true },
      "/home/u/empty.txt": { bytes: new Uint8Array(0) },
      "/home/u/huge.zip": { bytes: PDF, size: MAX_STAGE_BYTES + 1 },
    },
  });
  expect(await stagePastedFiles(7, { uris: ["file:///home/u/%E1%BA%A2nh%20ch%E1%BB%A5p.png"] }, DATA, f.deps)).toEqual([{ stagedAttachmentId: STAGE_ID }]);
  expect(f.engineCalls[0]?.args).toEqual({ conversationId: 7, paths: [`${INCOMING}/${UUID_A}.png`], fileNames: ["Ảnh chụp.png"] });
  expect(f.readFileCalls).toEqual(["/home/u/Ảnh chụp.png"]);
  const refuse = async (uri: string): Promise<string> => (await failureOf(stagePastedFiles(7, { uris: [uri] }, DATA, f.deps))).message;
  expect(await refuse("file:///home/u/link.pdf")).toBe("Chỉ gửi được tệp thường (không phải thư mục hoặc liên kết).");
  expect(await refuse("file:///home/u/empty.txt")).toBe("Tệp trống.");
  expect(await refuse("file:///home/u/huge.zip")).toContain('Tệp "huge.zip"');
  expect(await refuse("file:///home/u/../etc/passwd")).toBe("Chỉ dán hoặc thả được tệp có trên máy này.");
  expect(await refuse("file:///home/u/a%00b.png")).toBe("Chỉ dán hoặc thả được tệp có trên máy này.");
  expect(await refuse("https://example.com/a.png")).toBe("Chỉ dán hoặc thả được tệp có trên máy này.");
  expect(await refuse("file://evil/share/a.png")).toBe("Chỉ dán hoặc thả được tệp có trên máy này.");
  expect(f.engineCalls).toHaveLength(1);
  expect(f.files.has(`${INCOMING}/${UUID_A}.png`)).toBe(false);
});

test("#446 drop: web files carry contents, other platforms carry file:// URIs; a tooLarge file is refused by name", async () => {
  const web = fake({ engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  const dropped = [
    { file: pasted("a.png", PNG, "image/png"), name: "a.png", type: "image/png", size: PNG.length, status: "read" },
    { file: pasted("b.pdf", PDF, "application/pdf"), name: "b.pdf", type: "application/pdf", size: PDF.length, status: "read" },
  ];
  expect(await stageDroppedFiles(7, { uris: [], files: dropped }, DATA, web.deps)).toEqual([{ stagedAttachmentId: STAGE_ID }]);
  expect(web.engineCalls[0]?.args).toEqual({
    conversationId: 7,
    paths: [`${INCOMING}/${UUID_A}.png`, `${INCOMING}/${UUID_B}.pdf`],
    fileNames: ["a.png", "b.pdf"],
  });
  const desk = fake({ engine: () => [], files: { "/home/u/x.docx": { bytes: new Uint8Array([0x50, 0x4b, 3, 4, 5]) } } });
  await stageDroppedFiles(7, { uris: ["file:///home/u/x.docx"], files: [] }, DATA, desk.deps);
  expect(desk.engineCalls[0]?.args).toEqual({ conversationId: 7, paths: [`${INCOMING}/${UUID_A}.docx`], fileNames: ["x.docx"] });
  const tooBig = await failureOf(
    stageDroppedFiles(7, { uris: [], files: [{ file: null, name: "big.mov", type: "video/quicktime", size: 20 * 1024 * 1024, status: "tooLarge" }] }, DATA, web.deps),
  );
  expect(tooBig.message).toBe('Tệp "big.mov" (20.0 MiB) lớn hơn 8 MiB. Hãy chọn tệp nhỏ hơn.');
  expect(await stageDroppedFiles(7, { uris: [], files: [] }, DATA, web.deps)).toEqual([]);
  expect((await failureOf(stageDroppedFiles(0, { uris: [], files: [] }, DATA, web.deps))).code).toBe("invalid_request");
});

test("#446 every refusal written for the person is flagged userMessage so failure() keeps its sentence", async () => {
  const f = fake();
  for (const run of [
    stagePastedFiles(7, { tooLarge: [{ name: "a", size: 9 * 1024 * 1024 }] }, DATA, f.deps),
    stageDroppedFiles(7, { uris: ["https://x"], files: [] }, DATA, f.deps),
    stageClipboardImageFromSystem(7, DATA, fake({ clipboard: { url: "nsh-blob://c" }, fetchBytes: new Uint8Array(0) }).deps),
  ]) {
    const err = await run.then(() => null, (e: unknown) => e);
    expect(err instanceof GapError && err.userMessage).toBe(true);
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

// ---- RS-V4 #399: file:// URLs, localPath fast-path & MAX_RESOLVED_MEDIA = 16 (8 since #414) ----

test("RS-V4 #399: realMediaDeps enables preferFileUrl and MAX_RESOLVED_MEDIA is 8 (RS #414)", () => {
  expect(realMediaDeps().preferFileUrl).toBe(true);
  expect(MAX_RESOLVED_MEDIA).toBe(8);
});

test("RS-V4 #399: inferSpoolImageMime handles knownMimeType, image extensions, spool .dat/no-ext, and rejects non-images", () => {
  expect(inferSpoolImageMime(`${SPOOL}/a.jpg`)).toBe("image/jpeg");
  expect(inferSpoolImageMime(`${SPOOL}/a.JPEG`)).toBe("image/jpeg");
  expect(inferSpoolImageMime(`${SPOOL}/a.png`)).toBe("image/png");
  expect(inferSpoolImageMime(`${SPOOL}/a.webp`)).toBe("image/webp");
  expect(inferSpoolImageMime(`${SPOOL}/a.gif`)).toBe("image/gif");
  expect(inferSpoolImageMime(`${SPOOL}/a.heic`)).toBe("image/heic");
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`)).toBe("image/jpeg");
  expect(inferSpoolImageMime(`${SPOOL}/stage-noext`)).toBe("image/jpeg");
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "image/png")).toBe("image/png");
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "IMAGE/WEBP; charset=binary")).toBe("image/webp");
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "application/octet-stream")).toBe("image/jpeg");
  // Explicit non-image extensions are always rejected, even if metadata claims image/*
  for (const bad of ["note.txt", "doc.pdf", "run.exe", "script.sh", "page.html", "vec.svg"]) {
    expect(inferSpoolImageMime(`${SPOOL}/${bad}`)).toBeNull();
    expect(inferSpoolImageMime(`${SPOOL}/${bad}`, "image/png")).toBeNull();
  }
  // Explicit non-image or SVG MIME on .dat is also rejected
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "application/pdf")).toBeNull();
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "text/plain")).toBeNull();
  expect(inferSpoolImageMime(`${SPOOL}/stage-1234.dat`, "image/svg+xml")).toBeNull();
});

test("RS-V4 #399: preferFileUrl=true resolves attachmentMediaDataUrl to file:// without calling fs.readFile", async () => {
  const path = `${SPOOL}/photo #1.png`;
  const f = fake({
    preferFileUrl: true,
    files: { [path]: { bytes: PNG, size: 2_500_000 } },
    engine: () => ({ localPath: path }),
  });
  const image = await attachmentMediaDataUrl(12, DATA, f.deps);
  expect(f.engineCalls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 12 } }]);
  expect(f.readFileCalls).toEqual([]);
  expect(image.dataUrl).toBe("file:///data/rustsale/attachments-spool/photo%20%231.png");
  expect(image.mimeType).toBe("image/png");
  expect(image.localPath).toBe(path);
  expect(image.sizeBytes).toBe(2_500_000);
});

test("RS-V4 #399: attachmentMediaDataUrl with valid knownLocalPath skips downloadAttachment and fs.readFile", async () => {
  const path = `${SPOOL}/stage-cached.dat`;
  const f = fake({
    preferFileUrl: true,
    files: { [path]: { bytes: PNG, size: 123_456 } },
    engine: () => {
      throw new Error("downloadAttachment must not be called when localPath exists");
    },
  });
  const image = await attachmentMediaDataUrl(42, DATA, f.deps, path, "image/webp");
  expect(f.engineCalls).toEqual([]);
  expect(f.readFileCalls).toEqual([]);
  expect(image.dataUrl).toBe(`file://${path}`);
  expect(image.mimeType).toBe("image/webp");
  expect(image.localPath).toBe(path);
  expect(image.sizeBytes).toBe(123_456);
});

test("RS-V4 #399: attachmentMediaDataUrl validates attachmentId even when knownLocalPath is given", async () => {
  const path = `${SPOOL}/stage-cached.png`;
  const f = fake({ preferFileUrl: true, files: { [path]: { bytes: PNG } } });
  for (const badId of [0, -5, 1.5, Number.NaN]) {
    expect((await failureOf(attachmentMediaDataUrl(badId, DATA, f.deps, path, "image/png"))).code).toBe("invalid_request");
  }
  expect(f.engineCalls).toEqual([]);
  expect(f.readFileCalls).toEqual([]);
});

test("RS-V4 #399: stale, outside, symlink, empty, or non-image knownLocalPath falls back to downloadAttachment", async () => {
  const fresh = `${SPOOL}/fresh-downloaded.jpg`;
  const outside = `${DATA}/rustsale.db`;
  const link = `${SPOOL}/stale-link.png`;
  const empty = `${SPOOL}/empty.png`;
  const badExt = `${SPOOL}/stale.pdf`;
  const files: Record<string, Entry> = {
    [fresh]: { bytes: JPEG, size: 4096 },
    [outside]: { bytes: PNG },
    [link]: { bytes: PNG, symlink: true },
    [empty]: { bytes: new Uint8Array(0), size: 0 },
    [badExt]: { bytes: PNG },
  };
  for (const stalePath of [`${SPOOL}/missing.png`, outside, link, empty, badExt, `${SPOOL}/../rustsale.db`]) {
    const f = fake({
      preferFileUrl: true,
      files,
      engine: () => ({ localPath: fresh, mimeType: "image/jpeg" }),
    });
    const image = await attachmentMediaDataUrl(88, DATA, f.deps, stalePath, "image/png");
    expect(f.engineCalls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 88 } }]);
    expect(f.readFileCalls).toEqual([]);
    expect(image.dataUrl).toBe(`file://${fresh}`);
    expect(image.mimeType).toBe("image/jpeg");
    expect(image.localPath).toBe(fresh);
  }
});

test("RS-V4 #399: preferFileUrl refuses containment violations, symlinks, empty/oversized files, and non-image extensions without readFile", async () => {
  const files: Record<string, Entry> = {
    [`${DATA}/outside.png`]: { bytes: PNG },
    [`${SPOOL}/link.png`]: { bytes: PNG, symlink: true },
    [`${SPOOL}/empty.png`]: { bytes: new Uint8Array(0), size: 0 },
    [`${SPOOL}/huge.jpg`]: { bytes: PNG, size: MAX_DATA_URL_BYTES + 1 },
    [`${SPOOL}/doc.pdf`]: { bytes: PNG, size: 128 },
    [`${SPOOL}/evil.svg`]: { bytes: PNG, size: 128 },
    [`${SPOOL}/script.sh`]: { bytes: PNG, size: 128 },
  };
  for (const target of [
    `${DATA}/outside.png`,
    `${SPOOL}/link.png`,
    `${SPOOL}/empty.png`,
    `${SPOOL}/huge.jpg`,
    `${SPOOL}/doc.pdf`,
    `${SPOOL}/evil.svg`,
    `${SPOOL}/script.sh`,
    `${SPOOL}/missing.png`,
  ]) {
    const f = fake({ preferFileUrl: true, files, engine: () => ({ localPath: target }) });
    expect((await failureOf(attachmentMediaDataUrl(9, DATA, f.deps))).code).toBe("invalid_request");
    expect(f.readFileCalls).toEqual([]);
  }
});

test("RS-V4 #399: readStagedImageDataUrl uses file:// with 0 readFile calls when preferFileUrl=true; QR stays data: PNG bytes", async () => {
  const stagedPath = `${SPOOL}/stage-preview.webp`;
  const qrPath = `${QR}/wa-qr.png`;
  const fakeQrJpeg = `${QR}/not-a-png.png`;
  const f = fake({
    preferFileUrl: true,
    files: {
      [stagedPath]: { bytes: PNG, size: 512_000 },
      [qrPath]: { bytes: PNG },
      [fakeQrJpeg]: { bytes: JPEG },
    },
    engine: (op) => {
      if (op === "conversationNetwork.stagedAttachmentInfo") return { localPath: stagedPath, mimeType: "image/webp" };
      if (op === "conversationNetwork.whatsappQrPngPath") return { qrPath };
      return null;
    },
  });

  const byId = await readStagedImageDataUrl(STAGE_ID, DATA, f.deps);
  expect(byId.dataUrl).toBe(`file://${stagedPath}`);
  expect(byId.mimeType).toBe("image/webp");
  expect(byId.sizeBytes).toBe(512_000);
  expect(f.readFileCalls).toEqual([]);

  const byPath = await readStagedImageDataUrl(stagedPath, DATA, f.deps);
  expect(byPath.dataUrl).toBe(`file://${stagedPath}`);
  expect(f.readFileCalls).toEqual([]);

  // QR MUST still read bytes and verify PNG magic header even when preferFileUrl=true
  const qr = await whatsappQrImage("2@qr-payload", DATA, f.deps);
  expect(qr.startsWith("data:image/png;base64,")).toBe(true);
  expect(f.readFileCalls).toEqual([qrPath]);
  expect((await failureOf(qrPngDataUrl(fakeQrJpeg, DATA, f.deps))).code).toBe("invalid_request");
});

test("RS-V4 #399: createMediaLoadController forwards localPath/mimeType on ensure & retry and keeps file:// URLs intact", async () => {
  const calls: Array<{ id: number; localPath?: string | null; mimeType?: string | null }> = [];
  let latest: Record<number, { dataUrl: string; mimeType: string }> = {};
  let toBlobCalls = 0;

  const ctrl = createMediaLoadController<{ dataUrl: string; mimeType: string }>({
    fetchMedia: async (id, localPath, mimeType) => {
      calls.push({ id, localPath, mimeType });
      if (calls.length === 1) return null; // force failure on first attempt to test retry
      return { dataUrl: `file://${SPOOL}/att-${id}.jpg`, mimeType: mimeType ?? "image/jpeg" };
    },
    onResolvedChange: (entries) => {
      latest = entries;
    },
    onFailedChange: () => undefined,
    toBlobUrl: () => {
      toBlobCalls += 1;
      return "blob:should-not-run";
    },
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  ctrl.ensure(7, `${SPOOL}/att-7.jpg`, "image/jpeg");
  await flush();
  expect(ctrl.inFlightSize()).toBe(0);
  expect(calls[0]).toEqual({ id: 7, localPath: `${SPOOL}/att-7.jpg`, mimeType: "image/jpeg" });

  ctrl.retry(7, `${SPOOL}/att-7.jpg`, "image/jpeg");
  await flush();
  expect(calls[1]).toEqual({ id: 7, localPath: `${SPOOL}/att-7.jpg`, mimeType: "image/jpeg" });
  expect(latest[7]?.dataUrl).toBe(`file://${SPOOL}/att-7.jpg`);
  expect(toBlobCalls).toBe(0);

  // revokeMediaUrl and clear() are safe no-ops on file:// URLs
  revokeMediaUrl(latest[7]?.dataUrl);
  ctrl.clear();
  expect(ctrl.size()).toBe(0);
});

// ---- RS #451: the media worker is awake BEFORE the first incoming file is written ----

/** `fake()` whose `ensureWorkerReady` and `fs.writeFile` log into one ordered list. */
function ordered(opts: Options = {}, ensure?: () => Promise<void>): { f: Fake; order: string[] } {
  const f = fake(opts);
  const order: string[] = [];
  const write = f.deps.fs.writeFile.bind(f.deps.fs);
  f.deps.fs.writeFile = async (path, data) => {
    order.push("write");
    await write(path, data);
  };
  f.deps.ensureWorkerReady = async () => {
    order.push("ensure");
    if (ensure) await ensure();
  };
  return { f, order };
}

test("RS #451: stagePastedFiles wakes the media worker once, before the first write", async () => {
  const { f, order } = ordered({ engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  await stagePastedFiles(7, { files: [pasted("a.png", PNG, "image/png"), pasted("b.png", PNG, "image/png")] }, DATA, f.deps);
  expect(order[0]).toBe("ensure");
  expect(order.filter((x) => x === "ensure")).toHaveLength(1);
  expect(order.filter((x) => x === "write")).toHaveLength(2);
});

test("RS #451: stageDroppedFiles wakes the media worker before the first write", async () => {
  const { f, order } = ordered({ engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  const dropped = [{ file: pasted("a.png", PNG, "image/png"), name: "a.png", type: "image/png", size: PNG.length, status: "read" }];
  await stageDroppedFiles(7, { uris: [], files: dropped }, DATA, f.deps);
  expect(order).toEqual(["ensure", "write"]);
});

test("RS #451: pickAndStageAttachments wakes the media worker before the first write, and not when nothing was picked", async () => {
  const { f, order } = ordered({ picked: [pickedFile("Bao gia.PDF", new Uint8Array([1, 2, 3]))], engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  await pickAndStageAttachments(7, DATA, f.deps);
  expect(order).toEqual(["ensure", "write"]);
  const none = ordered({ picked: [] });
  expect(await pickAndStageAttachments(7, DATA, none.f.deps)).toEqual([]);
  expect(none.order).toEqual([]);
});

test("RS #451: stageClipboardImageFromSystem wakes the media worker before writing a data: image; the engine branch writes nothing", async () => {
  const { f, order } = ordered({ clipboard: { url: pngDataUrl() }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  await stageClipboardImageFromSystem(7, DATA, f.deps);
  expect(order).toEqual(["ensure", "write"]);
  const engineSide = ordered({ clipboard: { url: "nsh-blob://clip/1" }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  await stageClipboardImageFromSystem(7, DATA, engineSide.f.deps);
  expect(engineSide.order).toEqual([]);
});

test("RS #451: a worker that cannot be woken never blocks staging (best effort); a deps without ensureWorkerReady is unchanged", async () => {
  const { f, order } = ordered({ clipboard: { url: pngDataUrl() }, engine: () => [{ stagedAttachmentId: STAGE_ID }] }, async () => {
    throw new Error("worker dead");
  });
  expect(await stageClipboardImageFromSystem(7, DATA, f.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
  expect(order).toEqual(["ensure", "write"]);
  const plain = fake({ clipboard: { url: pngDataUrl() }, engine: () => [{ stagedAttachmentId: STAGE_ID }] });
  expect(plain.deps.ensureWorkerReady).toBeUndefined();
  expect(await stageClipboardImageFromSystem(7, DATA, plain.deps)).toEqual({ stagedAttachmentId: STAGE_ID });
});

test("RS #451: realMediaDeps wires ensureWorkerReady to the media sidecar pre-warm", () => {
  expect(typeof realMediaDeps().ensureWorkerReady).toBe("function");
});

// ---- RS #525: forward media without bytes in JS ----

test("stageFromAttachment sends only ids to the engine and answers the first staged object", async () => {
  const staged = { stagedAttachmentId: STAGE_ID, localPath: `${SPOOL}/stage-y.dat` };
  const f = fake({ engine: () => [staged] });
  expect(await stageFromAttachment(7, 9, f.deps)).toEqual(staged);
  expect(f.engineCalls).toEqual([
    { op: "conversationNetwork.stageFromAttachment", args: { conversationId: 7, attachmentId: 9 } },
  ]);
});

test("stageFromAttachment refuses a bad conversation or attachment id before calling the engine", async () => {
  const f = fake();
  expect((await failureOf(stageFromAttachment(0, 9, f.deps))).code).toBe("invalid_request");
  expect((await failureOf(stageFromAttachment(7, 0, f.deps))).code).toBe("invalid_request");
  expect((await failureOf(stageFromAttachment(7, 1.5, f.deps))).code).toBe("invalid_request");
  expect(f.engineCalls).toEqual([]);
});

test("RS #562: attachmentMediaDataUrl accepts relative attachments-spool/<sha256>.png and telegramAttachmentThumbnail reads thumbs/ with spool fallback", async () => {
  const sha = "b".repeat(64);
  const f = fake({
    files: {
      [`${SPOOL}/${sha}.png`]: { bytes: PNG },
      [`${thumbsDir(DATA)}/tg_thumb_77.jpg`]: { bytes: JPEG },
      [`${SPOOL}/tg_thumb_88.jpg`]: { bytes: JPEG },
    },
    engine: (_op, args) => {
      const id = (args as { attachmentId?: number } | undefined)?.attachmentId;
      if (id === 77) return { attachmentId: 77, localPath: `${thumbsDir(DATA)}/tg_thumb_77.jpg`, mimeType: "image/jpeg", fileName: "tg_thumb_77.jpg", sizeBytes: JPEG.length };
      if (id === 88) return { attachmentId: 88, localPath: `${SPOOL}/tg_thumb_88.jpg`, mimeType: "image/jpeg", fileName: "tg_thumb_88.jpg", sizeBytes: JPEG.length };
      return null;
    },
  });
  const img = await attachmentMediaDataUrl(1, DATA, f.deps, `attachments-spool/${sha}.png`, "image/png");
  expect(img.mimeType).toBe("image/png");
  expect(img.sizeBytes).toBe(PNG.length);
  expect(f.engineCalls).toEqual([]);

  const thNew = await telegramAttachmentThumbnail(77, DATA, f.deps);
  expect(thNew).not.toBeNull();
  expect(thNew?.mimeType).toBe("image/jpeg");

  const thLegacy = await telegramAttachmentThumbnail(88, DATA, f.deps);
  expect(thLegacy).not.toBeNull();
  expect(thLegacy?.mimeType).toBe("image/jpeg");
});
