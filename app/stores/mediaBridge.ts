/**
 * RS-V4 #184 / #190: the attachment and QR commands the Hội thoại screen and Cài đặt call as
 * `ConversationNetwork.*`, answered by `mediaSpool.ts` (the shell reads, writes and picks files; the engine only ever
 * sees paths). Wired by `workerWire.ts` next to the engine handlers, so the screens keep one call path
 * (`coreBridge.ts`) and a test can replace any of these by its `Module.command` key.
 *
 * Kept apart from `engineBridge.ts` on purpose: `mediaSpool.ts` imports `mapEngineError` from there.
 */
import {
  discardStagedAttachment,
  downloadAttachment,
  attachmentMediaDataUrl,
  attachmentThumbnail,
  pickAndStageAttachments,
  readStagedImageDataUrl,
  stageClipboardImageFromSystem,
  stageDroppedFiles,
  stageFromAttachment,
  stagePastedFiles,
  whatsappQrImage,
  type DropEventLike,
  type PasteEventLike,
  type MediaDeps,
} from "./mediaSpool";

/** One bridged handler: legacy positional arguments in, the answer out. */
export type MediaHandler = (args: unknown[]) => Promise<unknown>;

/** The `Module.command` keys answered here. `ConversationNetwork.whatsappQrImage` replaces the engine's own op. */
export const MEDIA_BRIDGE_KEYS: readonly string[] = [
  "ConversationNetwork.pickAndStageAttachments",
  "ConversationNetwork.stageClipboardImageFromSystem",
  "ConversationNetwork.stagePastedFiles",
  "ConversationNetwork.stageDroppedFiles",
  "ConversationNetwork.discardStagedAttachment",
  "ConversationNetwork.readStagedImageDataUrl",
  "ConversationNetwork.attachmentMediaDataUrl",
  "ConversationNetwork.attachmentThumbnail",
  "ConversationNetwork.downloadAttachment",
  "ConversationNetwork.stageFromAttachment",
  "ConversationNetwork.whatsappQrImage",
];

/** `dataDir` is the folder the spools live under (`importDataDir()` in the app). */
export function mediaHandlers(
  dataDir: () => Promise<string>,
  deps?: MediaDeps,
): Record<string, MediaHandler> {
  return {
    "ConversationNetwork.pickAndStageAttachments": async ([conversationId]) =>
      pickAndStageAttachments(conversationId as number, await dataDir(), deps),
    "ConversationNetwork.stageClipboardImageFromSystem": async ([conversationId]) =>
      stageClipboardImageFromSystem(conversationId as number, await dataDir(), deps),
    "ConversationNetwork.stagePastedFiles": async ([conversationId, event]) =>
      stagePastedFiles(conversationId as number, event as PasteEventLike, await dataDir(), deps),
    "ConversationNetwork.stageDroppedFiles": async ([conversationId, event]) =>
      stageDroppedFiles(conversationId as number, event as DropEventLike, await dataDir(), deps),
    "ConversationNetwork.discardStagedAttachment": async ([stagedAttachmentId]) =>
      discardStagedAttachment(stagedAttachmentId as string, deps),
    "ConversationNetwork.readStagedImageDataUrl": async ([idOrPath]) =>
      readStagedImageDataUrl(idOrPath as string, await dataDir(), deps),
    "ConversationNetwork.attachmentMediaDataUrl": async ([attachmentId, knownLocalPath, knownMimeType, channel]) =>
      attachmentMediaDataUrl(
        attachmentId as number,
        await dataDir(),
        deps,
        typeof knownLocalPath === "string" ? knownLocalPath : null,
        typeof knownMimeType === "string" ? knownMimeType : null,
        typeof channel === "string" ? channel : null,
      ),
    // RS #454 / #543: `[attachmentId, localPath?, { maxEdge?, url?, channel? }?]` -> `{ dataUrl: file://…, width, … }` or `null`.
    "ConversationNetwork.attachmentThumbnail": async ([attachmentId, localPath, options]) => {
      const o = typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
      return attachmentThumbnail(attachmentId as number, await dataDir(), deps, {
        localPath: typeof localPath === "string" ? localPath : null,
        url: typeof o.url === "string" ? o.url : null,
        maxEdge: typeof o.maxEdge === "number" ? o.maxEdge : undefined,
        channel: typeof o.channel === "string" ? o.channel : null,
      });
    },
    "ConversationNetwork.downloadAttachment": async ([attachmentId, channel]) =>
      downloadAttachment(attachmentId as number, deps, typeof channel === "string" ? channel : null),
    // RS #525: `[conversationId, attachmentId]` -> the staged attachment of that file for that conversation (forward).
    "ConversationNetwork.stageFromAttachment": async ([conversationId, attachmentId]) =>
      stageFromAttachment(conversationId as number, attachmentId as number, deps),
    "ConversationNetwork.whatsappQrImage": async ([qrRaw]) =>
      whatsappQrImage(qrRaw as string, await dataDir(), deps),
  };
}
