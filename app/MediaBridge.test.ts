import { expect, test } from "nsh/test";
import { MEDIA_BRIDGE_KEYS, mediaHandlers } from "./stores/mediaBridge";
import type { ImageDataUrl, MediaDeps } from "./stores/mediaSpool";

test("the media bridge answers exactly the attachment and QR keys, each as a ConversationNetwork command", () => {
  const handlers = mediaHandlers(async () => "/tmp/rs-media-bridge");
  expect(Object.keys(handlers).sort()).toEqual([...MEDIA_BRIDGE_KEYS].sort());
  expect(MEDIA_BRIDGE_KEYS).toHaveLength(11);
  for (const key of MEDIA_BRIDGE_KEYS) expect(key.startsWith("ConversationNetwork.")).toBe(true);
});

test("a handler that is not given a data folder never runs: the folder is asked once per call, lazily", async () => {
  let asked = 0;
  const handlers = mediaHandlers(async () => {
    asked += 1;
    return "/tmp/rs-media-bridge";
  });
  expect(asked).toBe(0);
  // `discardStagedAttachment` needs no folder: building the handlers or discarding must not ask for one.
  await handlers["ConversationNetwork.discardStagedAttachment"](["not-a-staged-id"]).catch(() => undefined);
  expect(asked).toBe(0);
});

test("RS-V4 #399: ConversationNetwork.attachmentMediaDataUrl supports both 1-arg legacy calls and 3-arg localPath fast-path", async () => {
  const dataDir = "/tmp/rs-media-bridge-399";
  const localFile = `${dataDir}/attachments-spool/att-55.jpg`;
  const downloadedFile = `${dataDir}/attachments-spool/att-56.png`;
  const engineCalls: Array<{ op: string; args?: Record<string, unknown> }> = [];
  const readFileCalls: string[] = [];
  const sizes = new Map<string, number>([
    [localFile, 45_000],
    [downloadedFile, 32_000],
  ]);
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

  const deps: MediaDeps = {
    pickFiles: async () => [],
    readClipboardImage: async () => null,
    fetchBytes: async () => new Uint8Array(),
    fs: {
      lstat: async (p) => {
        const size = sizes.get(p);
        if (size === undefined) throw missing();
        return { isFile: () => true, isSymbolicLink: () => false, size };
      },
      readFile: async (p) => {
        readFileCalls.push(p);
        throw new Error("readFile must not run when preferFileUrl=true");
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      exists: async (p) => sizes.has(p),
      unlink: async () => undefined,
    },
    uuid: () => "0b9a5f3c-1d2e-4f60-8a7b-9c0d1e2f3a4b",
    engine: {
      call: async (op, args) => {
        engineCalls.push({ op, args });
        return { localPath: downloadedFile, mimeType: "image/png" };
      },
    },
    preferFileUrl: true,
  };

  const handlers = mediaHandlers(async () => dataDir, deps);

  // 3-arg call with existing localPath -> resolves file:// directly with 0 engine calls and 0 readFile calls
  const fast = (await handlers["ConversationNetwork.attachmentMediaDataUrl"]([55, localFile, "image/jpeg"])) as ImageDataUrl;
  expect(fast.dataUrl).toBe(`file://${localFile}`);
  expect(fast.mimeType).toBe("image/jpeg");
  expect(fast.sizeBytes).toBe(45_000);
  expect(engineCalls).toEqual([]);
  expect(readFileCalls).toEqual([]);

  // 1-arg legacy call -> falls back to downloadAttachment, still resolves file:// with 0 readFile calls
  const legacy = (await handlers["ConversationNetwork.attachmentMediaDataUrl"]([56])) as ImageDataUrl;
  expect(legacy.dataUrl).toBe(`file://${downloadedFile}`);
  expect(legacy.mimeType).toBe("image/png");
  expect(legacy.sizeBytes).toBe(32_000);
  expect(engineCalls).toEqual([{ op: "conversationNetwork.downloadAttachment", args: { attachmentId: 56 } }]);
  expect(readFileCalls).toEqual([]);
});
