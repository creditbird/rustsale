import process from "process";
import { isRecalledMessage, type TimelineMessage } from "./format";
import { safeMediaUrl, upgradeZaloMediaUrl } from "./conversationAdv";
export { upgradeZaloMediaUrl };
import { formatEmoticons } from "./emoticons";
import { mentionSegments, type MentionSegment, type MessageMention } from "./mentions";
import { openWith, utilOpenDetached, type OpenDetached, type RunResult } from "./gapShims";

const MAX_EXTERNAL_URL_LENGTH = 4096;
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s<>'"`\\]/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const IPV6_HOST_RE = /^\[[0-9a-f:]+\]$/i;

export interface ExternalUrlDeps {
  run(program: string, args: string[], options: { timeoutMs: number }): Promise<RunResult>;
  platform: string;
  /** Linux: `system.openDetached` of the util worker. `undefined` elsewhere (and in an older stand-in): `run` opens it. */
  openDetached?: OpenDetached;
}

export interface OpenExternalUrlResult {
  opened: boolean;
  url: string | null;
  reason?: "invalid_url" | "exec_failed";
}

export interface ExtractedLinkCard {
  url: string;
  domain: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  sourcePlatform: "zalo" | "messenger" | "whatsapp" | "email" | "generic";
}

export interface ExtractedCallInfo {
  kind: "call" | "missed";
  isVideo: boolean;
  title: string;
  subtitle: string;
  durationSeconds: number | null;
}

/** RS #543: structured Zalo birthday / greeting ecard (`chat.ecard`), never rendered as a bare web link card. */
export interface ExtractedZaloEcard {
  title: string;
  description: string | null;
  notifyText: string | null;
  previewText: string | null;
  bannerUrl: string | null;
  avatarUrl: string | null;
  hasStickerAction: boolean;
}

export type InlineMessageToken =
  | {
      kind: "text";
      key: string;
      text: string;
    }
  | {
      kind: "link";
      key: string;
      display: string;
      href: string;
      linkIndex: number;
    }
  | {
      kind: "mention";
      key: string;
      text: string;
      mentionIndex: number;
      identityId: number | null;
      externalId: string | null;
      displayName: string;
      isAll: boolean;
    };

function defaultExternalUrlDeps(): ExternalUrlDeps {
  return {
    run: (program, args, options) => process.run(program, args, options) as Promise<RunResult>,
    platform: process.platform,
    openDetached: process.platform === "linux" ? utilOpenDetached() : undefined,
  };
}

/**
 * Strictly validates an external URL for OS browser opening.
 * Allows ONLY `http://` or `https://` with a valid hostname, rejecting `javascript:`, `file:`,
 * `data:`, `vbscript:`, `mailto:`, control characters, whitespace, credentials (`user@host`),
 * and leading `-` option-injection strings.
 */
export function sanitizeExternalUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_EXTERNAL_URL_LENGTH) return null;
  if (trimmed.startsWith("-")) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return null;
  if (!HTTP_SCHEME_RE.test(trimmed)) return null;

  const rest = trimmed.replace(HTTP_SCHEME_RE, "");
  const authority = rest.split(/[/?#]/)[0] ?? "";
  if (authority === "" || authority.includes("@")) return null;

  let host = authority;
  if (authority.startsWith("[")) {
    const closeBracket = authority.indexOf("]");
    if (closeBracket < 0) return null;
    host = authority.slice(0, closeBracket + 1);
    const portPart = authority.slice(closeBracket + 1);
    if (portPart !== "") {
      if (!/^:\d{1,5}$/.test(portPart)) return null;
      const port = Number(portPart.slice(1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    if (!IPV6_HOST_RE.test(host)) return null;
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      host = authority.slice(0, colon);
      const portStr = authority.slice(colon + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const port = Number(portStr);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    const lowerHost = host.toLowerCase();
    if (lowerHost !== "localhost" && !HOST_LABEL_RE.test(lowerHost)) return null;
  }

  return trimmed;
}

/** Extracts clean lowercase domain (without `www.`) from a validated HTTP(S) URL. */
export function extractDomain(url: string): string {
  const safe = sanitizeExternalUrl(url);
  if (!safe) return "";
  const rest = safe.replace(HTTP_SCHEME_RE, "");
  const authority = rest.split(/[/?#]/)[0] ?? "";
  const host = authority.startsWith("[")
    ? authority.slice(0, authority.indexOf("]") + 1)
    : authority.split(":")[0] ?? "";
  return host.toLowerCase().replace(/^www\./, "");
}

/** Shortens an HTTP(S) URL for compact display inside a Link Preview Card. */
export function shortenDisplayUrl(url: string, maxLen = 64): string {
  const clean = url.trim().replace(HTTP_SCHEME_RE, "").replace(/\/$/, "");
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(8, maxLen - 1))}…`;
}

/**
 * Opens an external `http://` or `https://` URL in the OS default browser using `process.run`
 * with an argv array (never a shell string) and strict scheme/injection validation.
 */
export async function openExternalUrl(
  rawUrl: string,
  deps: ExternalUrlDeps = defaultExternalUrlDeps(),
): Promise<OpenExternalUrlResult> {
  const safeUrl = sanitizeExternalUrl(rawUrl);
  if (!safeUrl) {
    return { opened: false, url: null, reason: "invalid_url" };
  }
  try {
    await openWith(deps, "url", safeUrl, undefined, "cannot open the link");
    return { opened: true, url: safeUrl };
  } catch {
    return { opened: false, url: safeUrl, reason: "exec_failed" };
  }
}

// ---- Multi-platform payload parsers (Zalo, Messenger, WhatsApp, Email) ----

function parseRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseOptionalNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function safeThumbnail(raw: unknown): string | null {
  const s = nonEmptyString(raw);
  if (!s) return null;
  const direct = safeMediaUrl(s);
  if (direct) return direct;
  // WhatsApp `jpegThumbnail` can arrive as raw base64 without `data:image/jpeg;base64,` prefix.
  if (/^[A-Za-z0-9+/=]{24,}$/.test(s)) {
    return safeMediaUrl(`data:image/jpeg;base64,${s}`);
  }
  return null;
}

export function formatCallDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

const CALL_TEXTS = new Set(["cuộc gọi", "cuộc gọi thoại", "cuộc gọi video", "cuộc gọi nhỡ", "cuộc gọi video nhỡ", "cuộc gọi đến", "cuộc gọi đi"]);
const MISSED_STATUSES = new Set(["missed", "miss", "no_answer", "noanswer", "rejected", "declined", "busy", "unanswered", "cancelled", "canceled"]);

function callCardFrom(opts: { missed: boolean; isVideo: boolean; durationSeconds: number | null; fallbackSubtitle: string | null }): ExtractedCallInfo {
  if (opts.missed) {
    return {
      kind: "missed",
      isVideo: opts.isVideo,
      title: opts.isVideo ? "Cuộc gọi video nhỡ" : "Cuộc gọi nhỡ",
      subtitle: "Không trả lời",
      durationSeconds: null,
    };
  }
  return {
    kind: "call",
    isVideo: opts.isVideo,
    title: opts.isVideo ? "Cuộc gọi video" : "Cuộc gọi thoại",
    subtitle: opts.durationSeconds !== null ? formatCallDuration(opts.durationSeconds) : (opts.fallbackSubtitle ?? "Đã kết thúc"),
    durationSeconds: opts.durationSeconds,
  };
}

/**
 * Extracts a call event of any channel so a call renders as a card (phone or video icon, label, duration) instead
 * of the bare text "Cuộc gọi":
 * - Zalo `recommened.calltime` / `recommened.misscall` actions;
 * - a message whose `contentType` is `call` (WhatsApp, Messenger, Email-calendar bridges: `callType`/`isVideo`, `status`, `duration`);
 * - a Zalo `rawMsgType === "chat.recommended"` whose text is "Cuộc gọi", "Cuộc gọi thoại", "Cuộc gọi video" or "Cuộc gọi nhỡ".
 * A person typing the word "Cuộc gọi" in a plain text message is not a call.
 */
export function extractZaloCallInfo(msg: TimelineMessage): ExtractedCallInfo | null {
  if (isRecalledMessage(msg)) return null;
  const content = parseRecord(msg.content);
  const action = (nonEmptyString(content?.action) ?? "").toLowerCase();
  const isCallTime = action === "recommened.calltime" || action === "recommend.calltime";
  const isMissCall = action === "recommened.misscall" || action === "recommend.misscall";
  const kind = (msg.contentType ?? "").trim().toLowerCase();
  const text = (msg.textContent ?? "").trim().toLowerCase();
  const recommended = (msg.rawMsgType ?? "").trim().toLowerCase() === "chat.recommended";
  const textIsCall = CALL_TEXTS.has(text);
  const isCallKind = kind === "call";
  if (!isCallTime && !isMissCall && !isCallKind && !(recommended && textIsCall)) return null;

  const params = parseRecord(content?.params);
  const rawTitle = nonEmptyString(content?.title) ?? nonEmptyString(params?.title);
  const callType = (nonEmptyString(content?.callType) ?? nonEmptyString(content?.call_type) ?? nonEmptyString(params?.callType) ?? "").toLowerCase();
  const isVideo = Boolean(
    params?.isVideo ??
      params?.is_video ??
      content?.isVideo ??
      content?.is_video ??
      (callType !== "" ? callType.includes("video") : undefined) ??
      (rawTitle ? rawTitle.toLowerCase().includes("video") : undefined) ??
      (text.includes("video") ? true : undefined),
  ) || text.includes("video");
  const rawDuration = parseOptionalNumber(params?.duration ?? content?.duration ?? content?.durationSeconds);
  const durationSeconds = rawDuration !== null && rawDuration > 0 ? Math.floor(rawDuration) : null;
  const status = (nonEmptyString(content?.status) ?? nonEmptyString(content?.callStatus) ?? nonEmptyString(params?.status) ?? "").toLowerCase();
  const missed = isMissCall || MISSED_STATUSES.has(status) || text.includes("nhỡ");
  return callCardFrom({ missed, isVideo, durationSeconds, fallbackSubtitle: rawTitle });
}

/**
 * Whether the react button shows on a bubble. Hidden on a recalled message, when the core says `actions.react` is
 * false, on a call card or system line, and on a message with no `providerMessageId` when the core sends that field
 * at all (a reaction is addressed to the channel's own message id; an older core that omits the field keeps it).
 * RS #432 R3: only Zalo and WhatsApp can send a reaction; Messenger/Facebook/Email/Telegram rows hide it (an empty
 * `channel`, as in older cores and tests, keeps the old behaviour).
 */
export function canReactMessage(
  m: Pick<TimelineMessage, "contentType" | "status" | "removedAt" | "isRecalled" | "recalled" | "actions" | "textContent" | "rawMsgType" | "content" | "providerMessageId"> & { channel?: string | null },
): boolean {
  if (isRecalledMessage(m)) return false;
  const channel = (m.channel ?? "").trim().toLowerCase();
  if (channel !== "" && channel !== "zalo" && channel !== "whatsapp" && channel !== "wa") return false;
  if (m.actions?.react === false) return false;
  const kind = (m.contentType ?? "").toLowerCase();
  if (kind === "system" || kind === "call") return false;
  if (extractZaloCallInfo(m as TimelineMessage) !== null) return false;
  if (m.providerMessageId !== undefined && (m.providerMessageId === null || m.providerMessageId.trim() === "")) return false;
  return true;
}

const NON_LINK_ZALO_ACTIONS = new Set([
  "recommened.calltime",
  "recommend.calltime",
  "recommened.misscall",
  "recommend.misscall",
  "chat.photo",
  "chat.sticker",
  "chat.video.msg",
  "chat.voice",
  "chat.ecard",
  "share.file",
]);

function hasEcardStickerAction(rawActions: unknown): boolean {
  if (!Array.isArray(rawActions) || rawActions.length === 0) return false;
  for (const entry of rawActions) {
    if (typeof entry === "string") {
      if (/sticker|wish|ecard|chúc/iu.test(entry)) return true;
      continue;
    }
    const rec = parseRecord(entry);
    if (!rec) continue;
    const kind = [rec.type, rec.action, rec.cmd, rec.title, rec.name]
      .filter((v): v is string => typeof v === "string")
      .join(" ")
      .toLowerCase();
    if (kind.includes("sticker") || kind.includes("ecard") || kind.includes("wish") || kind.includes("chúc")) {
      return true;
    }
    if (rec.stickerId !== undefined || rec.cateId !== undefined || rec.sticker !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * RS #543: extracts a Zalo birthday/greeting ecard (`chat.ecard`) from a timeline message so the UI renders
 * `ZaloEcardBubble` instead of turning `content.href` (`res-zalo.zadn.vn/.../2x_ecardsn_*.png`) into a raw web link card.
 */
export function extractZaloEcard(msg: TimelineMessage): ExtractedZaloEcard | null {
  if (isRecalledMessage(msg)) return null;
  const content = parseRecord(msg.content);
  const rawType = (msg.rawMsgType ?? "").trim().toLowerCase();
  const contentType = (msg.contentType ?? "").trim().toLowerCase();
  const contentMsgType = (nonEmptyString(content?.msgType) ?? "").toLowerCase();
  const action = (nonEmptyString(content?.action) ?? "").toLowerCase();
  const params = parseRecord(content?.params);
  const hrefRaw = nonEmptyString(content?.href) ?? nonEmptyString(params?.href) ?? "";

  const isExplicitEcard =
    rawType === "chat.ecard" ||
    contentMsgType === "chat.ecard" ||
    contentType === "ecard" ||
    contentType === "chat.ecard";
  const isShowProfileEcard =
    action === "show.profile" &&
    (isExplicitEcard ||
      /ecard/i.test(hrefRaw) ||
      nonEmptyString(params?.notifyTxt) !== null ||
      nonEmptyString(params?.previewTxt) !== null ||
      Array.isArray(params?.actions));

  if (!isExplicitEcard && !isShowProfileEcard) return null;

  const notifyText = nonEmptyString(params?.notifyTxt);
  const previewText = nonEmptyString(params?.previewTxt);
  const title =
    nonEmptyString(content?.title) ??
    previewText ??
    nonEmptyString(params?.title) ??
    "Thiệp sinh nhật";
  const description = nonEmptyString(content?.description) ?? nonEmptyString(params?.description);
  const bannerUrl = safeThumbnail(content?.href ?? params?.href);
  const avatarUrl = safeThumbnail(content?.thumb ?? params?.thumb);
  const hasStickerAction = hasEcardStickerAction(params?.actions);

  return {
    title,
    description,
    notifyText,
    previewText,
    bannerUrl,
    avatarUrl,
    hasStickerAction,
  };
}

/** `contentType`s that are media bubbles, never a link preview (#446). */
const NON_LINK_CONTENT_TYPES = new Set(["image", "video", "audio", "file", "sticker"]);

/** Provider raw types of media (`chat.photo`, `chat.video.msg`, `chat.voice`, `share.file`, `chat.sticker`...). */
function isMediaRawType(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const t = raw.trim().toLowerCase();
  return t !== "" && NON_LINK_ZALO_ACTIONS.has(t) && !t.includes("calltime") && !t.includes("misscall");
}

function dedupeDescription(
  rawDesc: string | null,
  title: string,
  url: string,
  messageText: string | null | undefined,
): string | null {
  if (!rawDesc) return null;
  const trimmed = rawDesc.trim();
  if (trimmed === "" || trimmed === title || trimmed === url) return null;
  if (messageText && trimmed === messageText.trim()) return null;
  return trimmed;
}

/**
 * Extracts a structured Link Preview Card from multi-platform message payloads:
 * - Zalo (`action: "recommened.link" | "recommend.link"`, `href`, `params.mediaTitle`/`src`, `thumb`, including `contentType: "unsupported"`)
 * - Facebook Messenger (`shares`, `attachments` with `share`/`fallback`/`link`)
 * - WhatsApp (`extendedTextMessage` or top-level `canonicalUrl`/`matchedText`/`title`/`description`/`jpegThumbnail`)
 * - Email & generic `contentType === "link"` / `unsupported` payloads with a valid HTTP(S) URL.
 */
function extractMessageLinkCardUnguarded(msg: TimelineMessage): ExtractedLinkCard | null {
  if (isRecalledMessage(msg)) return null;
  if (extractZaloCallInfo(msg) !== null) return null;
  if (extractZaloEcard(msg) !== null) return null;
  const content = parseRecord(msg.content);
  if (!content) return null;

  const channel = (msg.channel ?? "").trim().toLowerCase();
  const contentType = (msg.contentType ?? "").trim().toLowerCase();
  const action = (nonEmptyString(content.action) ?? "").toLowerCase();
  if (action === "show.profile") return null;
  // #446: a media message is never a link preview, on any channel. A photo / video / voice / file / sticker carries
  // its own CDN `href` / `thumb`, which the link branches below would turn into a bare "link card" instead of the
  // picture (the image must reach `ImageCollageGrid`, the file `FileAttachmentCard`).
  if (NON_LINK_CONTENT_TYPES.has(contentType)) return null;
  if (isMediaRawType(msg.rawMsgType) || isMediaRawType(content.msgType) || NON_LINK_ZALO_ACTIONS.has(action)) return null;
  const params = parseRecord(content.params);

  // 1. Zalo link share (`recommened.link` / `recommend.link` or `href` on link/unsupported payload)
  const isZaloLinkAction = action === "recommened.link" || action === "recommend.link";
  const hasNonMediaHref =
    typeof content.href === "string" &&
    !NON_LINK_ZALO_ACTIONS.has(action) &&
    (isZaloLinkAction || contentType === "unsupported" || contentType === "link" || (msg.attachments?.length ?? 0) === 0);

  if (isZaloLinkAction || hasNonMediaHref) {
    const candidate =
      nonEmptyString(content.href) ??
      nonEmptyString(params?.href) ??
      nonEmptyString(content.url) ??
      nonEmptyString(params?.url);
    const url = sanitizeExternalUrl(candidate);
    if (url) {
      const domain = extractDomain(url) || nonEmptyString(params?.src) || "";
      const title =
        nonEmptyString(content.title) ??
        nonEmptyString(params?.mediaTitle) ??
        nonEmptyString(params?.title) ??
        domain;
      const rawDesc =
        nonEmptyString(content.description) ??
        nonEmptyString(params?.description) ??
        nonEmptyString(params?.desc);
      return {
        url,
        domain,
        title,
        description: dedupeDescription(rawDesc, title, url, msg.textContent),
        thumbnailUrl: safeThumbnail(content.thumb ?? params?.thumb ?? content.thumbnail),
        sourcePlatform: channel === "zalo" || isZaloLinkAction ? "zalo" : "generic",
      };
    }
  }

  // 2. Facebook Messenger `shares` (array or `{ data: [...] }`)
  const rawShares = Array.isArray(content.shares)
    ? content.shares
    : Array.isArray(parseRecord(content.shares)?.data)
      ? (parseRecord(content.shares)!.data as unknown[])
      : null;
  if (rawShares && rawShares.length > 0) {
    for (const item of rawShares) {
      const share = parseRecord(item);
      if (!share) continue;
      const url = sanitizeExternalUrl(nonEmptyString(share.link) ?? nonEmptyString(share.url));
      if (!url) continue;
      const domain = extractDomain(url);
      const title = nonEmptyString(share.name) ?? nonEmptyString(share.title) ?? domain;
      const rawDesc = nonEmptyString(share.description);
      return {
        url,
        domain,
        title,
        description: dedupeDescription(rawDesc, title, url, msg.textContent),
        thumbnailUrl: safeThumbnail(share.picture ?? share.image_url ?? share.thumbnail),
        sourcePlatform: "messenger",
      };
    }
  }

  // 3. Facebook Messenger `attachments` (`type === "share" | "fallback" | "link"`)
  const rawAttachments = Array.isArray(content.attachments) ? content.attachments : null;
  if (rawAttachments && rawAttachments.length > 0) {
    for (const item of rawAttachments) {
      const att = parseRecord(item);
      if (!att) continue;
      const attType = (nonEmptyString(att.type) ?? "").toLowerCase();
      if (attType !== "share" && attType !== "fallback" && attType !== "link") continue;
      const payload = parseRecord(att.payload);
      const url = sanitizeExternalUrl(
        nonEmptyString(payload?.url) ??
          nonEmptyString(att.url) ??
          nonEmptyString(payload?.link) ??
          nonEmptyString(att.link),
      );
      if (!url) continue;
      const domain = extractDomain(url);
      const title = nonEmptyString(att.title) ?? nonEmptyString(payload?.title) ?? domain;
      const rawDesc = nonEmptyString(att.description) ?? nonEmptyString(payload?.description);
      return {
        url,
        domain,
        title,
        description: dedupeDescription(rawDesc, title, url, msg.textContent),
        thumbnailUrl: safeThumbnail(payload?.image_url ?? att.image_url ?? payload?.thumbnail ?? att.thumbnail),
        sourcePlatform: "messenger",
      };
    }
  }

  // 4. WhatsApp `extendedTextMessage` (or top-level `canonicalUrl` / `matchedText`)
  const waExt = parseRecord(content.extendedTextMessage) ?? content;
  const waCandidate =
    nonEmptyString(waExt.canonicalUrl) ??
    nonEmptyString(waExt.canonical_url) ??
    nonEmptyString(waExt.matchedText) ??
    nonEmptyString(waExt.matched_text);
  if (waCandidate) {
    const url = sanitizeExternalUrl(waCandidate);
    if (url) {
      const domain = extractDomain(url);
      const title = nonEmptyString(waExt.title) ?? domain;
      const rawDesc = nonEmptyString(waExt.description);
      return {
        url,
        domain,
        title,
        description: dedupeDescription(rawDesc, title, url, msg.textContent),
        thumbnailUrl: safeThumbnail(waExt.jpegThumbnail ?? waExt.thumbnailUrl ?? waExt.thumb),
        sourcePlatform: channel === "whatsapp" || content.extendedTextMessage !== undefined ? "whatsapp" : "generic",
      };
    }
  }

  // 5. Generic / Email link payload (`contentType === "link"` or `unsupported` with `url`/`link`)
  if (contentType === "link" || contentType === "unsupported") {
    const genericCandidate =
      nonEmptyString(content.url) ??
      nonEmptyString(content.link) ??
      nonEmptyString(content.href);
    const url = sanitizeExternalUrl(genericCandidate);
    if (url) {
      const domain = extractDomain(url);
      const title = nonEmptyString(content.title) ?? nonEmptyString(content.subject) ?? domain;
      const rawDesc = nonEmptyString(content.description) ?? nonEmptyString(content.snippet);
      return {
        url,
        domain,
        title,
        description: dedupeDescription(rawDesc, title, url, msg.textContent),
        thumbnailUrl: safeThumbnail(content.thumb ?? content.thumbnail ?? content.image_url),
        sourcePlatform: channel === "email" ? "email" : channel === "messenger" ? "messenger" : "generic",
      };
    }
  }

  return null;
}

// ---- Inline URL + @mention + emoticon tokenizer ----

const INLINE_URL_RE = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;

function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) count += 1;
  }
  return count;
}

/**
 * Trims trailing sentence punctuation from a matched URL while preserving balanced parentheses
 * (e.g. Wikipedia URLs) and intentional path emoticons like `https://a.com/:)` when not opened by `(`.
 */
function splitTrailingUrlPunctuation(raw: string, charBefore: string | undefined): { urlPart: string; trailing: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === "!" || ch === "?" || ch === ";" || ch === ":") {
      end -= 1;
      continue;
    }
    if (ch === ")") {
      const slice = raw.slice(0, end);
      const balanced = countChar(slice, "(") >= countChar(slice, ")");
      const looksLikePathEmoticon = end >= 2 && raw[end - 2] === ":" && charBefore !== "(";
      if (!balanced && !looksLikePathEmoticon) {
        end -= 1;
        continue;
      }
    }
    if (ch === "]") {
      const slice = raw.slice(0, end);
      if (countChar(slice, "[") < countChar(slice, "]")) {
        end -= 1;
        continue;
      }
    }
    if (ch === "}") {
      const slice = raw.slice(0, end);
      if (countChar(slice, "{") < countChar(slice, "}")) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return { urlPart: raw.slice(0, end), trailing: raw.slice(end) };
}

/** Splits a plain text segment into emoticon-formatted text and validated clickable HTTP(S) link tokens. */
export function tokenizeUrlsInText(
  text: string,
  startLinkIndex = 0,
  keyPrefix = "t",
): { tokens: InlineMessageToken[]; nextLinkIndex: number; hasLink: boolean } {
  if (text === "") {
    return { tokens: [], nextLinkIndex: startLinkIndex, hasLink: false };
  }

  INLINE_URL_RE.lastIndex = 0;
  const tokens: InlineMessageToken[] = [];
  let cursor = 0;
  let linkIndex = startLinkIndex;
  let hasLink = false;
  let match: RegExpExecArray | null;

  while ((match = INLINE_URL_RE.exec(text)) !== null) {
    const rawMatch = match[0];
    const start = match.index;
    const prevChar = start > 0 ? text[start - 1] : undefined;

    // Require `www.` matches to begin at a boundary (not embedded in `foo.www.bar` or email).
    if (/^www\./i.test(rawMatch) && prevChar !== undefined && /[A-Za-z0-9._%+-]/.test(prevChar)) {
      continue;
    }

    const { urlPart, trailing } = splitTrailingUrlPunctuation(rawMatch, prevChar);
    const normalizedCandidate = /^www\./i.test(urlPart) ? `https://${urlPart}` : urlPart;
    const safeHref = sanitizeExternalUrl(normalizedCandidate);
    if (!safeHref) continue;

    if (start > cursor) {
      tokens.push({
        kind: "text",
        key: `${keyPrefix}-${tokens.length}`,
        text: formatEmoticons(text.slice(cursor, start)),
      });
    }

    tokens.push({
      kind: "link",
      key: `${keyPrefix}-${tokens.length}`,
      display: urlPart,
      href: safeHref,
      linkIndex,
    });
    linkIndex += 1;
    hasLink = true;

    cursor = start + rawMatch.length - trailing.length;
  }

  if (cursor < text.length) {
    tokens.push({
      kind: "text",
      key: `${keyPrefix}-${tokens.length}`,
      text: formatEmoticons(text.slice(cursor)),
    });
  }

  return { tokens, nextLinkIndex: linkIndex, hasLink };
}

/**
 * Combines `@mention` ranges, clickable inline URLs (`http://`, `https://`, `www.`),
 * and `formatEmoticons()` into a single ordered token stream for multi-platform bubbles.
 */
export function tokenizeTextWithLinksAndMentions(
  text: string,
  mentions: MessageMention[] | null | undefined,
): { tokens: InlineMessageToken[]; hasMention: boolean; hasLink: boolean } {
  if (text === "") return { tokens: [], hasMention: false, hasLink: false };

  const segs = mentionSegments(text, mentions) as MentionSegment[];
  const tokens: InlineMessageToken[] = [];
  let mentionIdx = 0;
  let linkIdx = 0;
  let hasMention = false;
  let hasLink = false;

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (seg.mention) {
      hasMention = true;
      const displayName = (seg.displayName ?? seg.text.replace(/^@/, "")).trim();
      tokens.push({
        kind: "mention",
        key: `m-${tokens.length}`,
        text: seg.text,
        mentionIndex: mentionIdx,
        identityId: typeof seg.identityId === "number" ? seg.identityId : null,
        externalId: typeof seg.externalId === "string" && seg.externalId.trim() !== "" ? seg.externalId : null,
        displayName,
        isAll: Boolean(seg.isAll),
      });
      mentionIdx += 1;
    } else {
      const res = tokenizeUrlsInText(seg.text, linkIdx, `s${i}`);
      linkIdx = res.nextLinkIndex;
      if (res.hasLink) hasLink = true;
      for (const tok of res.tokens) {
        tokens.push(tok);
      }
    }
  }

  return { tokens, hasMention, hasLink };
}


/** Zalo's photo CDN (`photo-*.zdn.vn`, `f*.photo.talk.zdn.vn`, `photo-*.zadn.vn`...): a picture, never a web page (#446). */
export function isZaloPhotoCdnUrl(url: string | null | undefined): boolean {
  if (typeof url !== "string") return false;
  const m = /^https?:\/\/([^/:?#]+)/i.exec(url.trim());
  if (!m) return false;
  const host = m[1].toLowerCase();
  if (!/(^|\.)(zdn|zadn)\.vn$/.test(host)) return false;
  return host.split(".").some((label) => label === "photo" || label.startsWith("photo-"));
}

/**
 * The link-preview card of a message, or `null`. Media messages (photo, video, voice, file, sticker) and pictures on
 * Zalo's photo CDN never become a link card (#446), on any of the four channels.
 */
export function extractMessageLinkCard(msg: TimelineMessage): ExtractedLinkCard | null {
  const card = extractMessageLinkCardUnguarded(msg);
  if (card !== null && isZaloPhotoCdnUrl(card.url)) return null;
  return card;
}
