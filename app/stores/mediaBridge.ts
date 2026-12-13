/**
 * RS-V4 #184 / #190: the attachment and QR commands the Hội thoại screen and Cài đặt call as
 * `ConversationNetwork.*`, answered by `mediaSpool.ts` (the shell reads, writes and picks files; the engine only ever
 * sees paths). Wired by `workerWire.ts` next to the engine handlers, so the screens keep one call path
 * (`coreBridge.ts`) and a test can replace any of these by its `Module.command` key.
 *
 * Kept apart from `engineBridge.ts` on purpose: `mediaSpool.ts` imports `mapEngineError` from there.
 */
import { discardStagedAttachment, downloadAttachment, attachmentMediaDataUrl, pickAndStageAttachments, readStagedImageDataUrl, stageClipboardImageFromSystem, whatsappQrImage } from "./mediaSpool";

/** One bridged handler: legacy positional arguments in, the answer out. */
export type MediaHandler = (args: unknown[]) => Promise<unknown>;

/** The `Module.command` keys answered here. `ConversationNetwork.whatsappQrImage` replaces the engine's own op. */
export const MEDIA_BRIDGE_KEYS: readonly string[] = [
  "ConversationNetwork.pickAndStageAttachments",
  "ConversationNetwork.stageClipboardImageFromSystem",
  "ConversationNetwork.discardStagedAttachment",
  "ConversationNetwork.readStagedImageDataUrl",
  "ConversationNetwork.attachmentMediaDataUrl",
  "ConversationNetwork.downloadAttachment",
  "ConversationNetwork.whatsappQrImage",
];

/** `dataDir` is the folder the spools live under (`importDataDir()` in the app). */
export function mediaHandlers(dataDir: () => Promise<string>): Record<string, MediaHandler> {
  return {
    "ConversationNetwork.pickAndStageAttachments": async ([conversationId]) =>
      pickAndStageAttachments(conversationId as number, await dataDir()),
    "ConversationNetwork.stageClipboardImageFromSystem": async ([conversationId]) =>
      stageClipboardImageFromSystem(conversationId as number, await dataDir()),
    "ConversationNetwork.discardStagedAttachment": async ([stagedAttachmentId]) =>
      discardStagedAttachment(stagedAttachmentId as string),
    "ConversationNetwork.readStagedImageDataUrl": async ([idOrPath]) =>
      readStagedImageDataUrl(idOrPath as string, await dataDir()),
    "ConversationNetwork.attachmentMediaDataUrl": async ([attachmentId]) =>
      attachmentMediaDataUrl(attachmentId as number, await dataDir()),
    "ConversationNetwork.downloadAttachment": async ([attachmentId]) => downloadAttachment(attachmentId as number),
    "ConversationNetwork.whatsappQrImage": async ([qrRaw]) => whatsappQrImage(qrRaw as string, await dataDir()),
  };
}
