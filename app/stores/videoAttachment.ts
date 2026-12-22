// RS #526: channel-neutral helpers for video messages (Zalo `chat.video.msg`, WhatsApp `videoMessage`, Messenger
// `video_data`, Telegram once ingested). Pure functions: no I/O, no signals, so the bubble, the viewer and the tests
// share one definition of "what is a video" and "how long / how big is it".
import type { ConversationAttachment } from "./format";

/** Bubble box (points) of a video preview: the longest edge never exceeds these, the shortest never goes below the min. */
export const VIDEO_BUBBLE_MAX_W = 240;
export const VIDEO_BUBBLE_MAX_H = 300;
export const VIDEO_BUBBLE_MIN_EDGE = 140;
export const VIDEO_BUBBLE_FALLBACK = { width: 240, height: 160 } as const;

type VideoLike = Pick<ConversationAttachment, "mediaType" | "mimeType"> & {
  attachmentType?: string | null;
  attachment_type?: string | null;
};

/**
 * True for an attachment that is a video, whichever channel produced it: the core's `mediaType`, the row's
 * `attachment_type` or a `video/*` MIME type (a Zalo row can be `file` + `video/mp4`). Never a file card.
 */
export function isVideoAttachment(att: VideoLike): boolean {
  const kinds = [att.mediaType, att.attachmentType, att.attachment_type].map((v) => (v ?? "").trim().toLowerCase());
  if (kinds.includes("sticker")) return false;
  if (kinds.includes("video")) return true;
  return (att.mimeType ?? "").trim().toLowerCase().startsWith("video/");
}

export interface VideoMeta {
  /** Seconds; `null` when neither the attachment nor the message knows it (WhatsApp rows carry no duration). */
  durationSeconds: number | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function positive(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The duration, size and dimensions of a video. The attachment's own fields win; the rest comes from the message
 * `content` (Zalo: `content.params` is a JSON string `{fileSize, video_width, video_height, video_rotation, duration}`
 * and `duration` is in MILLISECONDS). A 90°/270° `video_rotation` swaps the dimensions.
 */
export function videoMetaOf(att: Pick<ConversationAttachment, "durationSeconds" | "sizeBytes" | "width" | "height">, content?: Record<string, unknown> | null): VideoMeta {
  const params = asRecord(content?.params) ?? {};
  const durationMs = positive(params.duration);
  const durationSeconds =
    positive(att.durationSeconds) ??
    positive(content?.durationSeconds) ??
    positive(params.durationSeconds) ??
    (durationMs !== null ? durationMs / 1000 : null);
  const sizeBytes = positive(att.sizeBytes) ?? positive(params.fileSize) ?? positive(content?.fileSize);
  let width = positive(att.width) ?? positive(params.video_width) ?? positive(content?.width);
  let height = positive(att.height) ?? positive(params.video_height) ?? positive(content?.height);
  const rotation = positive(params.video_rotation);
  if (rotation !== null && width !== null && height !== null && Math.round(rotation / 90) % 2 === 1) {
    [width, height] = [height, width];
  }
  return { durationSeconds, sizeBytes, width, height };
}

/** `m:ss` under an hour, `h:mm:ss` from one hour; `""` when the duration is unknown. */
export function formatDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * The fixed bubble box of a video preview: its aspect ratio fitted into `VIDEO_BUBBLE_MAX_W x VIDEO_BUBBLE_MAX_H`, never
 * below `VIDEO_BUBBLE_MIN_EDGE`. Unknown dimensions give 240x160. The box never follows the thumbnail's own size, so the
 * row height is stable while the thumbnail loads (no layout jump in the virtualized list).
 */
export function videoBubbleBox(meta: Pick<VideoMeta, "width" | "height">): { width: number; height: number } {
  const w = meta.width;
  const h = meta.height;
  if (w === null || h === null || !(w > 0) || !(h > 0)) return { ...VIDEO_BUBBLE_FALLBACK };
  const scale = Math.min(VIDEO_BUBBLE_MAX_W / w, VIDEO_BUBBLE_MAX_H / h);
  let bw = Math.round(w * scale);
  let bh = Math.round(h * scale);
  if (bw < VIDEO_BUBBLE_MIN_EDGE) {
    bh = Math.min(VIDEO_BUBBLE_MAX_H, Math.round((bh * VIDEO_BUBBLE_MIN_EDGE) / bw));
    bw = VIDEO_BUBBLE_MIN_EDGE;
  }
  if (bh < VIDEO_BUBBLE_MIN_EDGE) {
    bw = Math.min(VIDEO_BUBBLE_MAX_W, Math.round((bw * VIDEO_BUBBLE_MIN_EDGE) / bh));
    bh = VIDEO_BUBBLE_MIN_EDGE;
  }
  return { width: bw, height: bh };
}

/** Short Vietnamese label under the preview: `0:18 · 2.1 MB` (parts that are unknown are left out). */
export function videoSummary(meta: Pick<VideoMeta, "durationSeconds" | "sizeBytes">, formatSize: (bytes: number) => string): string {
  const parts: string[] = [];
  const d = formatDuration(meta.durationSeconds);
  if (d !== "") parts.push(d);
  if (typeof meta.sizeBytes === "number" && meta.sizeBytes > 0) parts.push(formatSize(meta.sizeBytes));
  return parts.join(" · ");
}

/** True when `remoteUrl` points at a WhatsApp CDN host (`whatsapp.net` or `*.whatsapp.net`). */
export function isWhatsappMediaUrl(remoteUrl: string | null | undefined): boolean {
  const url = (remoteUrl ?? "").trim().toLowerCase();
  const m = /^https?:\/\/([^/:?#]+)/.exec(url);
  if (m === null) return false;
  const host = m[1] ?? "";
  return host === "whatsapp.net" || host.endsWith(".whatsapp.net");
}

/**
 * RS #529: true when an attachment belongs to WhatsApp — either its message/conversation channel is `"whatsapp"` or its
 * `remoteUrl` points at `*.whatsapp.net` — INDEPENDENT of `att.localPath` and `att.remoteUrl`. Used so video downloads
 * and viewer actions always route through `conversationNetwork.downloadWhatsappMedia` and never fall back to the
 * unencrypted generic `downloadAttachment` worker when a stale `localPath` was evicted or `remoteUrl` is `null`.
 */
export function isWhatsappMediaAttachment(
  att: Pick<ConversationAttachment, "remoteUrl"> | null | undefined,
  channel?: string | null,
): boolean {
  if ((channel ?? "").trim().toLowerCase() === "whatsapp") return true;
  return isWhatsappMediaUrl(att?.remoteUrl);
}

/**
 * RS #526 / #529: a WhatsApp media URL (`*.whatsapp.net`) serves the END-TO-END ENCRYPTED blob: without the message's media
 * key the bytes are not a video. True means "incoming WhatsApp media without a local copy". A row that already has a
 * local copy is false.
 */
export function isEncryptedRemoteVideo(att: Pick<ConversationAttachment, "remoteUrl" | "localPath">): boolean {
  if ((att.localPath ?? "").trim() !== "") return false;
  return isWhatsappMediaUrl(att.remoteUrl);
}
