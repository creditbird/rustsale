/**
 * RS #580: Enterprise Email Reader helpers — pure TSX (NSH v0.10.1), 0 Rust, 0 raw hex in UI components.
 *
 * Covers:
 * - Legacy fallback cleaner for un-backfilled email bodies & inbox snippets (MSO `96`, `<!--[if ...]-->`,
 *   stray `">`, HTML entities including Vietnamese Latin-1 & numeric `&#x...;`/`&#...;`, control chars `&#x8;`).
 * - Quoted-text splitting (`•••`) for both plain text and HTML (`<blockquote>`, `.gmail_quote`, `.yahoo_quoted`).
 * - Validated HTML spool reader (`email-html-spool/<64hex>.html`, <= 2 MiB) + `cid:` inline image resolver
 *   (`attachments-spool/<64hex>.<ext>` -> `data:<mime>;base64,...`) with byte budget.
 * - Defense-in-depth HTML sanitizer + Strict CSP meta wrapper + Outlook Light/Dark paper styling.
 * - Sender remote-image allowlist persisted in NSH `Storage` (`rsale.email.allowedImageSenders`).
 * - `WebView onError` (`ERR_ACCESS_DENIED`) URL extraction and safe `http:`/`https:`/`mailto:` opener.
 * - SPF/DKIM/DMARC badge parser, `inlineCid` attachment filtering, and Reply / Reply All / Forward helpers.
 */
import { Buffer } from "buffer";
import fsPromises from "fs/promises";
import { join } from "path";
import process from "process";
import { signal, Storage } from "nsh";
import type { ConversationAttachment, TimelineMessage } from "./format";
import { parseTimestampMs } from "./format";
import { formatReplySubject, isValidEmailAddress, parseCcList, type EmailMessageMeta } from "./emailAccounts";
import { openExternalUrl, sanitizeExternalUrl, type ExternalUrlDeps, type OpenExternalUrlResult } from "./linkParser";
import { openWith, type RunResult } from "./gapShims";

// =============================================================================
// Constants & Path Validators
// =============================================================================

export const EMAIL_HTML_SPOOL_RE = /^email-html-spool\/[0-9a-f]{64}\.html$/u;
export const EMAIL_CID_ATTACHMENT_RE = /^attachments-spool\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/u;
export const MAX_EMAIL_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_CID_SINGLE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_CID_TOTAL_BYTES = 6 * 1024 * 1024; // 6 MiB total cap across all inlined CID images
export const ALLOWED_IMAGE_SENDERS_STORAGE_KEY = "rsale.email.allowedImageSenders";

export const EMAIL_CSP_BLOCKED =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:;";
export const EMAIL_CSP_ALLOWED =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data: https:;";

export type EmailPaperMode = "light" | "dark";

export interface EmailSpoolFs {
  lstat(path: string): Promise<{ isFile(): boolean; isSymbolicLink(): boolean; size: number }>;
  readFile(path: string): Promise<Uint8Array>;
}

export interface EmailLoadedHtml {
  spoolPath: string;
  rawHtml: string;
  sanitizedHtml: string;
  resolvedCidCount: number;
  hasRemoteImages: boolean;
}

export function validateHtmlSpoolPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!EMAIL_HTML_SPOOL_RE.test(trimmed)) return null;
  return trimmed;
}

export function validateCidSpoolPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!EMAIL_CID_ATTACHMENT_RE.test(trimmed)) return null;
  return trimmed;
}

// =============================================================================
// 1. HTML Entity Decoder & Legacy Fallback Cleaner
// =============================================================================

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  bull: "\u2022",
  middot: "\u00B7",
  euro: "\u20AC",
  pound: "\u00A3",
  yen: "\u00A5",
  laquo: "\u00AB",
  raquo: "\u00BB",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwnj: "",
  zwj: "",
  shy: "",
  // Latin-1 / Vietnamese accented named entities commonly leaked from Outlook/Gmail MIME
  Agrave: "\u00C0", Aacute: "\u00C1", Acirc: "\u00C2", Atilde: "\u00C3", Auml: "\u00C4", Aring: "\u00C5",
  agrave: "\u00E0", aacute: "\u00E1", acirc: "\u00E2", atilde: "\u00E3", auml: "\u00E4", aring: "\u00E5",
  Egrave: "\u00C8", Eacute: "\u00C9", Ecirc: "\u00CA", Euml: "\u00CB",
  egrave: "\u00E8", eacute: "\u00E9", ecirc: "\u00EA", euml: "\u00EB",
  Igrave: "\u00CC", Iacute: "\u00CD", Icirc: "\u00CE", Iuml: "\u00CF",
  igrave: "\u00EC", iacute: "\u00ED", icirc: "\u00EE", iuml: "\u00EF",
  Ograve: "\u00D2", Oacute: "\u00D3", Ocirc: "\u00D4", Otilde: "\u00D5", Ouml: "\u00D6",
  ograve: "\u00F2", oacute: "\u00F3", ocirc: "\u00F4", otilde: "\u00F5", ouml: "\u00F6",
  Ugrave: "\u00D9", Uacute: "\u00DA", Ucirc: "\u00DB", Uuml: "\u00DC",
  ugrave: "\u00F9", uacute: "\u00FA", ucirc: "\u00FB", uuml: "\u00FC",
  Yacute: "\u00DD", yacute: "\u00FD", yuml: "\u00FF",
  Ccedil: "\u00C7", ccedil: "\u00E7", Ntilde: "\u00D1", ntilde: "\u00F1",
  ETH: "\u00D0", eth: "\u00F0",
};

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u034F\u00AD\u200B-\u200D\uFEFF]/gu;

function decodeNumericCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
  // Strip ASCII/C1 control chars (except \t=9, \n=10, \r=13) and invisible preview-padding chars
  if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return "";
  if (cp >= 0x7f && cp <= 0x9f) return "";
  if (cp === 0x00ad || cp === 0x034f || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return "";
  if (cp >= 0xd800 && cp <= 0xdfff) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}

/** Decodes named, decimal (`&#123;`) and hex (`&#x...;`) HTML entities while filtering control chars like `&#x8;`. */
export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{1,12}));/gu, (full, hex, dec, named) => {
    if (typeof hex === "string") return decodeNumericCodePoint(Number.parseInt(hex, 16));
    if (typeof dec === "string") return decodeNumericCodePoint(Number.parseInt(dec, 10));
    if (typeof named === "string") {
      if (named in NAMED_ENTITIES) return NAMED_ENTITIES[named]!;
      const lower = named.toLowerCase();
      if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower]!;
    }
    return full;
  });
}

/**
 * Fallback cleaner for legacy/un-backfilled email plain-text bodies:
 * - removes MSO conditional comments (`<!--[if ...]>...<![endif]-->`), stray `<!-- ... -->`, `<style>`/`<xml>` blocks;
 * - strips MSO DPI artifact `96` at start of text/line (e.g. `96\n...`, `96  ...`, `96 ">...`);
 * - removes stray broken HTML tag endings like `">` / `'">`;
 * - decodes remaining HTML entities (`&acirc;`, `&#x...;`, `&#...;`);
 * - strips control characters (`&#x8;` -> `\x08`) and invisible preheader fillers;
 * - normalizes newlines and excessive whitespace while preserving paragraphs.
 */
export function cleanLegacyEmailText(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw === "") return "";
  let s = raw.replace(/\r\n?/gu, "\n");
  // Strip MSO conditional comment blocks & stray comment markers
  s = s.replace(/<!--\[if\b[\s\S]*?<!\[endif\]-->/giu, " ");
  s = s.replace(/<!--\[if\b[^\]]*\]>/giu, " ");
  s = s.replace(/<!\[endif\]-->/giu, " ");
  s = s.replace(/<!--[\s\S]*?-->/gu, " ");
  // Strip leaked style/script/xml blocks if raw HTML leaked into legacy text_content
  s = s.replace(/<(style|script|xml|head)\b[^>]*>[\s\S]*?<\/\1>/giu, " ");
  // Decode HTML entities (twice to catch double-encoded `&amp;nbsp;` / `&amp;acirc;`)
  s = decodeHtmlEntities(s);
  s = decodeHtmlEntities(s);
  // Remove control chars (including decoded `&#x8;`) & invisible padding
  s = s.replace(CONTROL_CHARS_RE, "");
  // Strip MSO PixelsPerInch `96` artifact at the very beginning
  s = s.replace(/^\s*96(?:\s*\n+|\s{2,}|\s+(?=["']>|[\p{Lu}]))/u, "");
  s = s.replace(/^\s*96\s*$/u, "");
  // Strip stray broken attribute closing tokens like `">` or `'">` at start or surrounded by whitespace
  s = s.replace(/(^|\s)["']+>(?=\s|$)/gu, "$1");
  s = s.replace(/^\s*["']+>/gu, "");
  // Normalize horizontal spaces per line and collapse >2 blank lines
  s = s
    .split("\n")
    .map((line) => line.replace(/[ \t\u00A0]+/gu, " ").trimEnd())
    .join("\n");
  s = s.replace(/\n{3,}/gu, "\n\n").trim();
  return s;
}

/** Single-line cleaned snippet for inbox sidebar `lastMessagePreview` & collapsed Gmail accordion headers. */
export function cleanLegacyEmailSnippet(raw: string | null | undefined): string {
  const cleaned = cleanLegacyEmailText(raw);
  if (cleaned === "") return "";
  return cleaned.replace(/\s+/gu, " ").trim();
}

// =============================================================================
// 2. Quoted Text Trimming (`•••`) — Plain Text & HTML
// =============================================================================

export interface SplitQuotedPlainResult {
  main: string;
  quoted: string | null;
}

const QUOTE_HEADER_PATTERNS: readonly RegExp[] = [
  /^On\s+.{4,200}\bwrote:\s*$/iu,
  /^Vào\s+.{4,200}(?:đã viết|viết):\s*$/iu,
  /^-{2,}\s*(?:Original Message|Tin nhắn gốc|Forwarded message|Thư được chuyển tiếp|Begin forwarded message)\s*-{2,}\s*$/iu,
  /^_{4,}\s*$/u,
];

/**
 * Splits reply/forward quoted history from a plain-text email body so the UI can hide it behind `•••`.
 * Never hides the entire email (returns `quoted: null` if `main` would be empty).
 */
export function splitQuotedPlainText(text: string): SplitQuotedPlainResult {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  let splitAt = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "") continue;

    // Single-line Gmail / Vietnamese / Outlook separator
    if (QUOTE_HEADER_PATTERNS.some((re) => re.test(trimmed))) {
      splitAt = i;
      break;
    }

    // Two-line wrapped `On <date>, <name>\n<email> wrote:` or `Vào <date>\n... đã viết:`
    if (i + 1 < lines.length && /^(?:On|Vào)\s+/iu.test(trimmed)) {
      const nextTrimmed = lines[i + 1]!.trim();
      if (/(?:wrote|đã viết|viết):\s*$/iu.test(nextTrimmed)) {
        splitAt = i;
        break;
      }
    }

    // Outlook header block: `From: ...` followed by `Sent:` or `Date:`
    if (/^(?:From|Từ):\s+\S+/iu.test(trimmed) && i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1]!.trim();
      if (/^(?:Sent|Date|Ngày|Đã gửi):\s+\S+/iu.test(nextTrimmed)) {
        splitAt = i;
        break;
      }
    }

    // Trailing block of `> ` quoted lines
    if (trimmed.startsWith(">") && i > 0) {
      const rest = lines.slice(i);
      const nonEmptyRest = rest.filter((l) => l.trim() !== "");
      if (nonEmptyRest.length > 0 && nonEmptyRest.every((l) => l.trim().startsWith(">"))) {
        splitAt = i;
        break;
      }
    }
  }

  if (splitAt <= 0) return { main: normalized.trim(), quoted: null };
  const main = lines.slice(0, splitAt).join("\n").trim();
  const quoted = lines.slice(splitAt).join("\n").trim();
  if (main === "" || quoted === "") return { main: normalized.trim(), quoted: null };
  return { main, quoted };
}

export interface SplitQuotedHtmlResult {
  mainHtml: string;
  quotedHtml: string | null;
}

/** Strips HTML tags to inspect whether visible text remains. */
export function stripHtmlToPlain(html: string): string {
  const noTags = html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/giu, "\n")
    .replace(/<[^>]+>/gu, " ");
  return cleanLegacyEmailText(noTags);
}

function findMatchingCloseTag(html: string, tagName: string, openTagEnd: number): number {
  const tokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, "giu");
  tokenRe.lastIndex = openTagEnd;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const isClose = match[1] === "/";
    const isSelfClosing = !isClose && match[0].endsWith("/>");
    if (isSelfClosing) continue;
    depth += isClose ? -1 : 1;
    if (depth === 0) return tokenRe.lastIndex;
  }
  return html.length;
}

const HTML_QUOTE_START_RE =
  /<(div|blockquote)\b[^>]*(?:class\s*=\s*["'][^"']*(?:gmail_quote|yahoo_quoted|moz-cite-prefix)[^"']*["']|id\s*=\s*["'](?:appendonsend|divRplyFwdMsg)["'])[^>]*>|<blockquote\b[^>]*>/giu;

/**
 * Splits quoted HTML (`gmail_quote`, `yahoo_quoted`, `blockquote`, Outlook reply dividers) so the UI can
 * toggle quoted content with `•••`. Leaves HTML intact if splitting would leave the main body empty.
 */
export function splitQuotedHtml(html: string): SplitQuotedHtmlResult {
  if (!html || html.trim() === "") return { mainHtml: "", quotedHtml: null };
  HTML_QUOTE_START_RE.lastIndex = 0;
  const match = HTML_QUOTE_START_RE.exec(html);
  if (!match) return { mainHtml: html, quotedHtml: null };

  const startIdx = match.index;
  const openEnd = startIdx + match[0].length;
  const tagName = (match[1] ?? (match[0].toLowerCase().startsWith("<blockquote") ? "blockquote" : "div")).toLowerCase();
  const closeEnd = findMatchingCloseTag(html, tagName, openEnd);
  const quotedHtml = html.slice(startIdx, closeEnd).trim();
  const mainHtml = (html.slice(0, startIdx) + html.slice(closeEnd)).trim();

  if (stripHtmlToPlain(mainHtml) === "" || stripHtmlToPlain(quotedHtml) === "") {
    return { mainHtml: html, quotedHtml: null };
  }
  return { mainHtml, quotedHtml };
}

// =============================================================================
// 3. Defense-in-Depth HTML Sanitizer, Strict CSP & Outlook Paper Wrapper
// =============================================================================

const REMOTE_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*["']?\s*https?:\/\//iu;
const REMOTE_CSS_URL_RE = /url\(\s*["']?\s*https?:\/\//iu;

/** Detects whether sanitized HTML references remote HTTP(S) images. */
export function detectRemoteImagesInHtml(html: string): boolean {
  return REMOTE_IMG_SRC_RE.test(html) || REMOTE_CSS_URL_RE.test(html);
}

const URL_SYNTAX_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
  nbsp: "\u00a0",
  sol: "/",
  bsol: "\\",
  lpar: "(",
  rpar: ")",
  excl: "!",
  num: "#",
  semi: ";",
  comma: ",",
  period: ".",
  percnt: "%",
  equals: "=",
  quest: "?",
  lsqb: "[",
  rsqb: "]",
  lbrack: "[",
  rbrack: "]",
  lcub: "{",
  rcub: "}",
  lbrace: "{",
  rbrace: "}",
  grave: "`",
  plus: "+",
  dollar: "$",
  commat: "@",
  ast: "*",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
};

function codePointToString(cp: number): string {
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
  return String.fromCodePoint(cp);
}

/**
 * Security-oriented decoder (separate from the display decoder above): decodes HTML character references the way an attribute value is decoded by a browser — including numeric
 * references with a missing `;` (`&#106avascript:` / `&#x6A`) and the named references that spell URL syntax
 * (`&colon;`, `&Tab;`, `&NewLine;`, `&lpar;`…). Repeats (max 4) so double-encoded payloads are normalised too.
 */
export function decodeEntitiesForScan(input: string): string {
  let cur = input;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#([0-9]{1,10})|([a-zA-Z][a-zA-Z0-9]{1,12}));?/gu, (whole, hex, dec, name) => {
      if (hex !== undefined) return codePointToString(Number.parseInt(hex, 16));
      if (dec !== undefined) return codePointToString(Number.parseInt(dec, 10));
      const mapped = URL_SYNTAX_ENTITIES[String(name).toLowerCase()];
      if (mapped !== undefined) return mapped;
      // Unknown named references are left as written.
      return whole;
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const CSS_CONTROL_AND_SPACE_RE = /[\u0000-\u0020\u007f-\u009f\u00a0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]+/gu;
const BLOCKED_URL_SCHEME_RE = /^(?:javascript|vbscript|livescript|mocha|file|blob|filesystem|jar|ms-its|mhtml|view-source|jscript)(?::|$)/iu;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)(?:[;,]|$)/iu;

/** `true` when a (raw, possibly entity-encoded) URL attribute value can run script or load active content. */
export function isDangerousEmailUrl(rawValue: string): boolean {
  const normalized = decodeEntitiesForScan(rawValue).replace(CSS_CONTROL_AND_SPACE_RE, "");
  if (BLOCKED_URL_SCHEME_RE.test(normalized)) return true;
  if (/^data:/iu.test(normalized)) return !SAFE_DATA_IMAGE_RE.test(normalized);
  return false;
}

/** Decodes CSS escapes (`\70 osition`) and strips comments so hidden property names/values are visible to the filter. */
function normalizeCssForScan(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, "")
    .replace(/\\([0-9a-fA-F]{1,6})\s?/gu, (_w, hex: string) => codePointToString(Number.parseInt(hex, 16)))
    .replace(/\\(\r\n|[\s\S])/gu, (_w, ch: string) => (/^[\r\n]/u.test(ch) ? "" : ch));
}

/**
 * Removes CSS that can escape the email paper or run active content: `position: fixed|absolute|sticky`, `@import`,
 * `behavior:`, `-moz-binding:`, `expression(...)`, and `url(javascript:|vbscript:|data:text/html…)`.
 * Returns the input untouched when nothing dangerous is present (so benign styles are never rewritten).
 */
export function sanitizeEmailCss(css: string): string {
  if (css === "") return css;
  const norm = normalizeCssForScan(css);
  let out = norm;
  out = out.replace(/@import\b[^;{}]*;?/giu, "");
  out = out.replace(/(?:-moz-)?binding\s*:[^;}]*/giu, "");
  out = out.replace(/behavior\s*:[^;}]*/giu, "");
  out = out.replace(/expression\s*\((?:[^()]|\([^()]*\))*\)?/giu, "");
  out = out.replace(/position\s*:\s*(?:fixed|absolute|sticky)\b(?:\s*!\s*important)?/giu, "position:static");
  out = out.replace(/url\(\s*(["']?)([^)"']*)\1\s*\)/giu, (whole, _q, inner: string) =>
    isDangerousEmailUrl(inner) ? "none" : whole,
  );
  return out === norm ? css : out;
}

const DANGEROUS_PAIRED_TAGS = "script|iframe|object|embed|applet|noscript|xmp|plaintext|template";
const DANGEROUS_SINGLE_TAGS =
  "script|iframe|object|embed|applet|noscript|xmp|plaintext|template|base|form|link|meta|input|button|textarea|select|option|frame|frameset|portal|isindex|animate|animatetransform|animatemotion|set|handler|listener";
const URL_ATTR_NAMES: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "background",
  "poster",
  "data",
  "codebase",
  "cite",
  "longdesc",
  "lowsrc",
  "dynsrc",
  "srcset",
  "ping",
  "manifest",
  "profile",
  "icon",
  "to",
  "from",
  "values",
  "by",
]);

/** Matches one HTML start tag, honouring `>` inside quoted attribute values (the way a browser tokenizes it). */
const START_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gu;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;

function escapeAttrValue(v: string): string {
  return v.replace(/&(?![a-zA-Z0-9#]+;)/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function sanitizeStartTagAttrs(attrText: string): string {
  const selfClosing = /\/\s*$/u.test(attrText);
  const parts: string[] = [];
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(attrText)) !== null) {
    const name = m[1] ?? "";
    if (name === "") continue;
    const lname = name.toLowerCase();
    // Drop every event handler: `onclick`, `onerror`… regardless of what separated it from the tag (space, `/`, quote).
    if (lname.startsWith("on")) continue;
    const hasValue = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    if (!hasValue) {
      parts.push(name);
      continue;
    }
    let value = raw;
    if (URL_ATTR_NAMES.has(lname) && isDangerousEmailUrl(raw)) {
      value = "#";
    } else if (lname === "style") {
      const decoded = decodeEntitiesForScan(raw);
      const cleaned = sanitizeEmailCss(decoded);
      if (cleaned !== decoded) value = cleaned;
    }
    parts.push(`${name}="${escapeAttrValue(value)}"`);
  }
  return `${parts.length > 0 ? " " + parts.join(" ") : ""}${selfClosing ? " /" : ""}`;
}

function sanitizeEmailHtmlPass(html: string): string {
  let s = html;
  // `<!...>` other than a doctype (comments, conditional comments, `<![CDATA[`, bogus comments) end at the FIRST `>`.
  s = s.replace(/<!(?!doctype\b)[^>]*>?/giu, "");
  // `<?xml ...>` processing instructions are bogus comments for an HTML parser.
  s = s.replace(/<\?[^>]*>?/gu, "");
  // Strip dangerous paired elements completely (content included); an unclosed one swallows the rest of the document.
  s = s.replace(
    new RegExp(`<(${DANGEROUS_PAIRED_TAGS})(?![a-zA-Z0-9:-])(?:"[^"]*"|'[^']*'|[^'">])*>[\\s\\S]*?(?:<\\/\\1(?![a-zA-Z0-9:-])(?:"[^"]*"|'[^']*'|[^'">])*>|$)`, "giu"),
    "",
  );
  // Strip any stray / self-closing / closing dangerous tags (every `<meta>`, `<link>`, `<form>`, `<base>`…).
  s = s.replace(
    new RegExp(`<\\/?(?:${DANGEROUS_SINGLE_TAGS})(?![a-zA-Z0-9:-])(?:"[^"]*"|'[^']*'|[^'">])*>`, "giu"),
    "",
  );
  // Filter CSS inside `<style>` blocks.
  s = s.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>|$)/giu, (_w, open: string, css: string, close: string) => {
    return `${open}${sanitizeEmailCss(css)}${close}`;
  });
  // Rebuild every remaining start tag canonically: no `on*`, URL attributes neutralised, style filtered.
  s = s.replace(START_TAG_RE, (_w, name: string, attrs: string) => `<${name}${sanitizeStartTagAttrs(attrs)}>`);
  return s;
}

/**
 * Defense-in-depth HTML sanitizer run before rendering in `<WebView>` or `<TextView>` (RS #580 B3):
 * - removes `<!...>` non-doctype nodes (first `>` ends them), `<?...>`, `<script>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`,
 *   `<base>`, `<form>` (+ form controls), `<link>` and EVERY `<meta>`;
 * - drops every `on*` attribute (also when glued with `/`, quotes or tabs);
 * - decodes entities (also without `;`) before rejecting `javascript:` / `vbscript:` / `data:text/html` / `data:image/svg+xml` URLs;
 * - filters CSS (`position:fixed|absolute`, `@import`, `behavior:`, `expression(`) in `<style>` and `style=""`.
 * Runs to a fixpoint so a removal can never splice a new dangerous token together.
 */
export function sanitizeEmailHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  let cur = rawHtml;
  for (let i = 0; i < 6; i++) {
    const next = sanitizeEmailHtmlPass(cur);
    if (next === cur) return next;
    cur = next;
  }
  return cur;
}

/** Dark-paper palette injected into the sandboxed email document (a WebView page cannot read the app theme tokens). */
const DARK_PAPER = {
  bg: "#1a1c20",
  surface: "#23262d",
  ink: "#e6e8ec",
  link: "#7fc0ff",
  edge: "#323741",
  quoteEdge: "#3c424d",
  quoteInk: "#b5bcc8",
} as const;

/**
 * RS #580 N4: the native `<TextView>` (standby / compact / modal fallback) must never fetch network images, since it has
 * no privacy banner or CSP. Removes every `<img>` whose source is remote (`http(s):`, `//host`, or any `srcset`);
 * `data:` and local images (resolved `cid:`) stay.
 */
export function stripRemoteImagesForNative(html: string): string {
  if (!html) return html;
  return html.replace(/<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/giu, (tag) => {
    const decoded = decodeEntitiesForScan(tag);
    return /\bsrc\s*=\s*["']?\s*(?:https?:|\/\/)/iu.test(decoded) || /\bsrcset\s*=/iu.test(decoded) ? "" : tag;
  });
}

/**
 * Wraps sanitized email HTML in a complete HTML5 document with:
 * - Strict `<meta http-equiv="Content-Security-Policy">` (`img-src data:` by default, `img-src data: https:` only when allowed)
 * - Outlook Light/Dark paper CSS (default Light paper preserves brand colors cleanly in Midnight mode; Dark toggles soft dark paper).
 */
export function buildSandboxedEmailHtml(
  sanitizedHtml: string,
  opts: { allowRemoteImages: boolean; paperMode: EmailPaperMode },
): string {
  const csp = opts.allowRemoteImages ? EMAIL_CSP_ALLOWED : EMAIL_CSP_BLOCKED;
  const darkPaperCss =
    opts.paperMode === "dark"
      ? `
html, body { background: ${DARK_PAPER.bg} !important; color: ${DARK_PAPER.ink} !important; color-scheme: dark; }
/* RS #580 B2: force readable ink on every node (inline brand colours like #181A20 would be black-on-dark) */
body, body * { color: ${DARK_PAPER.ink} !important; border-color: ${DARK_PAPER.edge} !important; }
/* ...and make any light inline paper (bgcolor / background-color: #fafafa / white) see-through so it can't leave white-on-white text */
table, thead, tbody, tfoot, tr, td, th, div, p, span, center, font, section, article, header, footer, main, aside, nav,
blockquote, ul, ol, li, dl, dt, dd, h1, h2, h3, h4, h5, h6, pre, code, b, strong, i, em, u, small, label { background-color: transparent !important; }
[bgcolor] { background-color: ${DARK_PAPER.surface} !important; }
th { background-color: ${DARK_PAPER.surface} !important; font-weight: 600; }
a, a * { color: ${DARK_PAPER.link} !important; }
/* a link styled as a button (inline background, e.g. a yellow CTA) would show link-blue on its brand colour: give it the dark surface + a link-coloured edge so the label stays readable */
a[style*="background"], a[bgcolor], a[class*="btn"], a[class*="button"] { background-color: ${DARK_PAPER.surface} !important; border: 1px solid ${DARK_PAPER.link} !important; border-radius: 4px; }
blockquote { border-left: 3px solid ${DARK_PAPER.quoteEdge}; }
blockquote, blockquote * { color: ${DARK_PAPER.quoteInk} !important; }
blockquote a, blockquote a * { color: ${DARK_PAPER.link} !important; }
table { border-collapse: collapse; margin: 10px 0; }
th, td { border: 1px solid ${DARK_PAPER.edge}; padding: 7px 10px; text-align: left; }
`
      : `
html, body { background: #ffffff !important; color: #1c1c1c !important; color-scheme: light; }
a { color: #0b69cc; }
blockquote { border-left: 3px solid #d4d8df; color: #4f5866; }
`;

  const baseCss = `
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 14px 16px;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.55;
  word-wrap: break-word;
  overflow-wrap: anywhere;
}
img { max-width: 100%; height: auto; }
table { max-width: 100%; border-collapse: collapse; }
pre, code { max-width: 100%; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
blockquote { margin: 8px 0; padding-left: 12px; }
${darkPaperCss}
`;

  // Extract inner <body> content if full document was stored, while preserving any benign <style> from <head>.
  const headStyles: string[] = [];
  sanitizedHtml.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/giu, (_, css: string) => {
    headStyles.push(css);
    return "";
  });
  let bodyInner = sanitizedHtml;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(sanitizedHtml);
  if (bodyMatch) {
    bodyInner = bodyMatch[1] ?? sanitizedHtml;
  } else {
    bodyInner = sanitizedHtml
      .replace(/<!doctype[^>]*>/giu, "")
      .replace(/<\/?(?:html|head|body)\b[^>]*>/giu, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "");
  }

  // Filter out email styles if dark paper is forced so white backgrounds don't blind the user.
  const preservedEmailCss =
    opts.paperMode === "light" && headStyles.length > 0 ? `<style>${headStyles.join("\n")}</style>` : "";

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="${csp}">
${preservedEmailCss}
<style>${baseCss}</style>
</head>
<body>${bodyInner}</body>
</html>`;
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

const PLAIN_URL_RE = /\b(?:https?:\/\/[^\s<>()]+|mailto:[^\s<>()]+)/giu;

/** Converts cleaned plain text into safe minimal HTML for NSH `<TextView selectable html={...} links="report" />`. */
export function plainTextToSimpleHtml(text: string): string {
  const cleaned = text.trim();
  if (cleaned === "") return "";
  const paragraphs = cleaned.split(/\n{2,}/u);
  return paragraphs
    .map((para) => {
      const lines = para.split("\n").map((line) => {
        let out = "";
        let last = 0;
        PLAIN_URL_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = PLAIN_URL_RE.exec(line)) !== null) {
          out += escapeHtmlText(line.slice(last, m.index));
          let rawUrl = m[0];
          let trailing = "";
          while (rawUrl.length > 0 && /[.,;:!?)]$/u.test(rawUrl)) {
            trailing = rawUrl.slice(-1) + trailing;
            rawUrl = rawUrl.slice(0, -1);
          }
          const safe = sanitizeEmailLinkUrl(rawUrl);
          if (safe !== null) {
            out += `<a href="${escapeHtmlText(safe)}">${escapeHtmlText(rawUrl)}</a>${escapeHtmlText(trailing)}`;
          } else {
            out += escapeHtmlText(m[0]);
          }
          last = m.index + m[0].length;
        }
        out += escapeHtmlText(line.slice(last));
        return out;
      });
      return `<p>${lines.join("<br/>")}</p>`;
    })
    .join("");
}

// =============================================================================
// 4. HTML Spool Loader + `cid:` Resolver
// =============================================================================

const CID_EXT_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};

function mimeFromSpoolPath(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  const ext = dot >= 0 ? relPath.slice(dot + 1).toLowerCase() : "";
  return CID_EXT_MIME[ext] ?? "application/octet-stream";
}

function flagOf(value: unknown, owner: unknown): boolean {
  return typeof value === "function" ? Boolean((value as () => unknown).call(owner)) : value === true;
}

let testEmailSpoolFsOverride: EmailSpoolFs | null = null;

/** Tests only: installs an in-memory `EmailSpoolFs` override (pass `null` to restore real `fs/promises`). */
export function useEmailSpoolFsForTests(fs: EmailSpoolFs | null): void {
  testEmailSpoolFsOverride = fs;
}

export function realEmailSpoolFs(): EmailSpoolFs {
  if (testEmailSpoolFsOverride !== null) return testEmailSpoolFsOverride;
  return {
    async lstat(path) {
      const raw = (await fsPromises.lstat(path)) as unknown as Record<string, unknown>;
      return {
        isFile: () => flagOf(raw.isFile, raw),
        isSymbolicLink: () => flagOf(raw.isSymbolicLink, raw),
        size: typeof raw.size === "number" ? raw.size : 0,
      };
    },
    async readFile(path) {
      const raw = (await fsPromises.readFile(path)) as unknown;
      return raw instanceof Uint8Array ? raw : Uint8Array.from(raw as ArrayLike<number>);
    },
  };
}

/**
 * Loads validated HTML from `${dataDir}/email-html-spool/<64hex>.html` (cap <= 2 MiB, no symlinks),
 * resolves `cid:` inline images via `cidMap` (`attachments-spool/<64hex>.<ext>` -> `data:<mime>;base64,...`),
 * and applies defense-in-depth sanitization.
 */
export async function loadEmailHtmlSpool(
  htmlSpoolPath: string | null | undefined,
  cidMap: Readonly<Record<string, string>> | undefined,
  dataDir: string,
  fs: EmailSpoolFs = realEmailSpoolFs(),
): Promise<EmailLoadedHtml | null> {
  const validRel = validateHtmlSpoolPath(htmlSpoolPath);
  if (validRel === null || !dataDir) return null;

  const fullPath = join(dataDir, validRel);
  let stat: { isFile(): boolean; isSymbolicLink(): boolean; size: number };
  try {
    stat = await fs.lstat(fullPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_EMAIL_HTML_BYTES) {
    return null;
  }

  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(fullPath);
  } catch {
    return null;
  }
  if (bytes.byteLength > MAX_EMAIL_HTML_BYTES) return null;

  const rawHtml = Buffer.from(bytes).toString("utf8");
  let working = sanitizeEmailHtml(rawHtml);
  let resolvedCidCount = 0;

  if (cidMap && Object.keys(cidMap).length > 0 && /cid:/iu.test(working)) {
    const dataUrlByCid = new Map<string, string>();
    let totalCidBytes = 0;

    // Collect referenced cids in HTML
    const cidRefRe = /cid:([^"'\s)>]+)/giu;
    const needed = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = cidRefRe.exec(working)) !== null) {
      const key = (m[1] ?? "").trim().replace(/^<|>$/gu, "").toLowerCase();
      if (key !== "" && cidMap[key]) needed.add(key);
    }

    for (const cidKey of needed) {
      const attRel = validateCidSpoolPath(cidMap[cidKey]);
      if (attRel === null) continue;
      const attFull = join(dataDir, attRel);
      try {
        const st = await fs.lstat(attFull);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_CID_SINGLE_BYTES) continue;
        if (totalCidBytes + st.size > MAX_CID_TOTAL_BYTES) continue;
        const attBytes = await fs.readFile(attFull);
        if (attBytes.byteLength > MAX_CID_SINGLE_BYTES || totalCidBytes + attBytes.byteLength > MAX_CID_TOTAL_BYTES) {
          continue;
        }
        totalCidBytes += attBytes.byteLength;
        const mime = mimeFromSpoolPath(attRel);
        if (!mime.startsWith("image/")) continue;
        const b64 = Buffer.from(attBytes).toString("base64");
        dataUrlByCid.set(cidKey, `data:${mime};base64,${b64}`);
      } catch {
        // Skip unreadable cid asset without failing the email body
      }
    }

    if (dataUrlByCid.size > 0) {
      working = working.replace(/cid:([^"'\s)>]+)/giu, (full, rawCid: string) => {
        const key = rawCid.trim().replace(/^<|>$/gu, "").toLowerCase();
        const resolved = dataUrlByCid.get(key);
        if (resolved !== undefined) {
          resolvedCidCount += 1;
          return resolved;
        }
        return full;
      });
    }
  }

  return {
    spoolPath: validRel,
    rawHtml,
    sanitizedHtml: working,
    resolvedCidCount,
    hasRemoteImages: detectRemoteImagesInHtml(working),
  };
}

// =============================================================================
// 5. Allowed Remote Image Senders (`Storage`: `rsale.email.allowedImageSenders`)
// =============================================================================

export const allowedImageSenders = signal<ReadonlySet<string>>(new Set());
let allowedSendersLoaded = false;

export function normalizeSenderEmail(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const angle = /<([^<>]+)>/u.exec(raw);
  const addr = (angle ? angle[1]! : raw).trim().toLowerCase();
  return isValidEmailAddress(addr) ? addr : "";
}

export async function loadAllowedImageSenders(): Promise<ReadonlySet<string>> {
  if (allowedSendersLoaded) return allowedImageSenders();
  allowedSendersLoaded = true;
  try {
    const raw = await Storage.getItem(ALLOWED_IMAGE_SENDERS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const next = new Set<string>();
        for (const item of parsed) {
          if (typeof item === "string") {
            const norm = normalizeSenderEmail(item);
            if (norm !== "") next.add(norm);
          }
        }
        allowedImageSenders.set(next);
      }
    }
  } catch {
    /* keep empty set on storage read/parse error */
  }
  return allowedImageSenders();
}

export async function allowImageSender(senderEmail: string): Promise<boolean> {
  const norm = normalizeSenderEmail(senderEmail);
  if (norm === "") return false;
  const next = new Set(allowedImageSenders());
  next.add(norm);
  allowedImageSenders.set(next);
  try {
    await Storage.setItem(ALLOWED_IMAGE_SENDERS_STORAGE_KEY, JSON.stringify([...next].sort()));
  } catch {
    /* in-memory whitelist still active for current session */
  }
  return true;
}

export function isSenderImagesAllowed(senderEmail: string | null | undefined): boolean {
  const norm = normalizeSenderEmail(senderEmail);
  return norm !== "" && allowedImageSenders().has(norm);
}

/** Clears in-memory sender image whitelist cache (sign-out / user switch, RS #740). */
export function resetEmailReaderState(): void {
  allowedSendersLoaded = false;
  allowedImageSenders.set(new Set());
}

/** Tests only: resets module-level sender image whitelist state. */
export function resetAllowedImageSendersForTests(): void {
  resetEmailReaderState();
}

// =============================================================================
// 6. WebView `onError` (`ERR_ACCESS_DENIED`) Link Extraction & Safe Opener
// =============================================================================

const MAILTO_CONTROL_RE = /[\u0000-\u001f\u007f\s<>'"`\\]/u;
const MAX_MAILTO_LENGTH = 1024;

/**
 * Strictly validates an email link URL (`http:`, `https:`, or `mailto:` ONLY).
 * Rejects `javascript:`, `file:`, `data:`, `blob:`, `vbscript:`, control chars, and option injection.
 */
export function sanitizeEmailLinkUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("-")) return null;
  if (/^https?:\/\//iu.test(trimmed)) return sanitizeExternalUrl(trimmed);
  if (/^mailto:/iu.test(trimmed)) {
    if (trimmed.length > MAX_MAILTO_LENGTH || MAILTO_CONTROL_RE.test(trimmed)) return null;
    const afterScheme = trimmed.slice(7);
    const qIdx = afterScheme.indexOf("?");
    const addrPart = qIdx >= 0 ? afterScheme.slice(0, qIdx) : afterScheme;
    const addrs = addrPart.split(",").map((a) => decodeURIComponentSafe(a).trim()).filter(Boolean);
    if (addrs.length === 0 || !addrs.every((a) => isValidEmailAddress(a))) return null;
    return `mailto:${afterScheme}`;
  }
  return null;
}

function decodeURIComponentSafe(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export interface WebViewErrorLike {
  code?: string;
  url?: string;
  message?: string;
}

/**
 * Extracts a safe external URL (`http:`, `https:`, or `mailto:`) from a `<WebView onError>` event
 * when native navigation to an external link is blocked (`ERR_ACCESS_DENIED`).
 */
export function extractWebViewDeniedUrl(event: WebViewErrorLike | null | undefined): string | null {
  if (!event || typeof event !== "object") return null;
  const code = typeof event.code === "string" ? event.code.trim().toUpperCase() : "";
  const msg = typeof event.message === "string" ? event.message : "";
  if (code !== "ERR_ACCESS_DENIED" && !msg.includes("ERR_ACCESS_DENIED")) return null;

  if (typeof event.url === "string" && event.url.trim() !== "") {
    return sanitizeEmailLinkUrl(event.url);
  }
  // Extract first http(s):// or mailto: token from the native error message
  const m = /(?:https?:\/\/[^\s"'<>`]+|mailto:[^\s"'<>`]+)/iu.exec(msg);
  if (!m) return null;
  const candidate = m[0].replace(/[.,;:!?)]+$/u, "");
  return sanitizeEmailLinkUrl(candidate);
}

function defaultMailtoDeps(): ExternalUrlDeps {
  return {
    run: (program, args, options) => process.run(program, args, options) as Promise<RunResult>,
    platform: process.platform,
    // `system.openDetached` accepts http(s) only; mailto: runs directly via argv array (`xdg-open`/`open`/`explorer.exe`).
    openDetached: undefined,
  };
}

/**
 * Safely opens an `http:`, `https:`, or `mailto:` link clicked inside an email card / WebView / TextView.
 * `http:`/`https:` goes through `openExternalUrl`; `mailto:` opens through `openWith` argv array.
 */
export async function openEmailExternalUrl(
  rawUrl: string,
  deps?: ExternalUrlDeps,
): Promise<OpenExternalUrlResult> {
  const safe = sanitizeEmailLinkUrl(rawUrl);
  if (safe === null) return { opened: false, url: null, reason: "invalid_url" };
  if (/^https?:\/\//iu.test(safe)) {
    return deps ? openExternalUrl(safe, deps) : openExternalUrl(safe);
  }
  try {
    await openWith(deps ?? defaultMailtoDeps(), "url", safe, undefined, "cannot open mailto link");
    return { opened: true, url: safe };
  } catch {
    return { opened: false, url: safe, reason: "exec_failed" };
  }
}

// =============================================================================
// 7. Header Metadata, Auth Badges, Inline CID Filtering & Reply/Forward Helpers
// =============================================================================

export interface ParsedEmailSender {
  name: string;
  email: string;
}

/** Extracts display name + bare email from `meta.fromName`, `meta.from`, and message fallback. */
export function parseEmailSender(
  meta: EmailMessageMeta | null,
  fallbackDisplayName?: string | null,
): ParsedEmailSender {
  const fromRaw = (meta?.from ?? "").trim();
  const angle = /^(.*)<([^<>]+)>$/u.exec(fromRaw);
  const parsedName = angle ? angle[1]!.replace(/^["'\s]+|["'\s]+$/gu, "").trim() : "";
  const email = angle ? angle[2]!.trim() : isValidEmailAddress(fromRaw) ? fromRaw : "";
  const explicitName = (meta?.fromName ?? "").trim();
  const fallback = (fallbackDisplayName ?? "").trim();
  const name = explicitName || parsedName || (fallback && !isValidEmailAddress(fallback) ? fallback : "") || email || "Người gửi";
  return { name, email };
}

export interface EmailAuthBadge {
  protocol: "SPF" | "DKIM" | "DMARC";
  status: "pass" | "fail" | "warn";
  label: string;
}

/** Parses `"spf=pass; dkim=pass; dmarc=pass"` into structured verification badges for the `Chi tiết thư` popover. */
export function parseAuthSummary(authSummary: string | null | undefined): EmailAuthBadge[] {
  if (typeof authSummary !== "string" || authSummary.trim() === "") return [];
  const out: EmailAuthBadge[] = [];
  for (const part of authSummary.split(/[;,]/u)) {
    const m = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z0-9_-]+)/iu.exec(part);
    if (!m) continue;
    const protocol = m[1]!.toUpperCase() as "SPF" | "DKIM" | "DMARC";
    const val = m[2]!.toLowerCase();
    const status: "pass" | "fail" | "warn" =
      val === "pass" ? "pass" : val === "fail" || val === "permerror" || val === "hardfail" ? "fail" : "warn";
    out.push({
      protocol,
      status,
      label: `${protocol}: ${val === "pass" ? "Đạt" : val === "fail" ? "Lỗi" : val}`,
    });
  }
  return out;
}

/** Extracts `inlineCid` from `attachment.metadataJson` / `metadata_json`, normalized to lowercase. */
export function extractAttachmentInlineCid(att: ConversationAttachment): string | null {
  const raw = att.metadataJson ?? att.metadata_json ?? null;
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;
  const cid = obj.inlineCid ?? obj.inline_cid;
  if (typeof cid !== "string" || cid.trim() === "") return null;
  return cid.trim().replace(/^<|>$/gu, "").toLowerCase();
}

/**
 * Filters out inline CID attachments that are already referenced in `meta.cidMap`,
 * keeping all genuine user-facing attachments visible in the attachment grid.
 * Checks `metadataJson.inlineCid` first; when the core timeline omits `metadataJson`,
 * falls back to matching `att.localPath` against `cidMap` target paths.
 */
export function filterEmailAttachments(
  attachments: readonly ConversationAttachment[] | undefined,
  cidMap?: Readonly<Record<string, string>>,
): ConversationAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  if (!cidMap || Object.keys(cidMap).length === 0) return [...attachments];
  const cidPaths = new Set(
    Object.values(cidMap)
      .map((p) => p.trim())
      .filter((p) => p !== ""),
  );
  return attachments.filter((att) => {
    const hasMeta =
      (att.metadataJson !== undefined && att.metadataJson !== null) ||
      (att.metadata_json !== undefined && att.metadata_json !== null);
    if (hasMeta) {
      const cid = extractAttachmentInlineCid(att);
      return cid === null || !(cid in cidMap);
    }
    const lp = (att.localPath ?? "").trim();
    if (lp !== "") {
      if (cidPaths.has(lp)) return false;
      const idx = lp.lastIndexOf("attachments-spool/");
      if (idx >= 0 && cidPaths.has(lp.slice(idx))) return false;
    }
    return true;
  });
}

const FWD_PREFIX_RE = /^(?:(?:fwd?|fw|re)(?:\[\d+\])?:\s*)+/iu;

/** Formats a forward email subject with a single `Fwd: ` prefix. */
export function formatForwardSubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/\s+/gu, " ").trim();
  if (clean === "") return "";
  const stripped = clean.replace(FWD_PREFIX_RE, "").trim();
  if (stripped === "") return "";
  return `Fwd: ${stripped}`;
}

/**
 * Computes deduplicated CC addresses for "Trả lời tất cả" (`Reply All`):
 * combines `meta.to` and `meta.cc`, excluding the primary sender (`from`/`replyTo`) and all of our own email addresses.
 */
export function buildReplyAllCc(
  meta: EmailMessageMeta | null,
  myEmails: readonly string[] = [],
): string {
  if (!meta) return "";
  const exclude = new Set<string>();
  for (const mine of myEmails) {
    const n = normalizeSenderEmail(mine);
    if (n !== "") exclude.add(n);
  }
  const primary = normalizeSenderEmail(meta.replyTo ?? meta.from);
  if (primary !== "") exclude.add(primary);

  const combined = [...parseCcList(meta.to), ...parseCcList(meta.cc)];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of combined) {
    const addr = normalizeSenderEmail(entry);
    if (addr === "" || exclude.has(addr) || seen.has(addr)) continue;
    seen.add(addr);
    out.push(addr);
  }
  return out.join(", ");
}

/** Formats a full human-readable Vietnamese date/time for `Chi tiết thư` and expanded email card headers. */
export function formatEmailFullDate(
  dateHeader: string | null | undefined,
  occurredAt: string | null | undefined,
): string {
  const ms = parseTimestampMs(dateHeader ?? occurredAt);
  const fallbackMs = Number.isNaN(ms) ? parseTimestampMs(occurredAt) : ms;
  if (Number.isNaN(fallbackMs)) return (dateHeader ?? occurredAt ?? "").trim();
  const d = new Date(fallbackMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())} · ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/** Builds a clean forwarded draft quote block for "Chuyển tiếp" inside the composer. */
export function buildForwardDraftText(
  msg: Pick<TimelineMessage, "textContent" | "occurredAt" | "senderDisplayName">,
  meta: EmailMessageMeta | null,
): string {
  const sender = parseEmailSender(meta, msg.senderDisplayName);
  const fromLine = sender.email ? `${sender.name} <${sender.email}>` : sender.name;
  const dateLine = formatEmailFullDate(meta?.dateHeader, msg.occurredAt);
  const subj = meta?.subject ?? "";
  const body = cleanLegacyEmailText(msg.textContent);
  return [
    "",
    "---------- Thư được chuyển tiếp ----------",
    `Từ: ${fromLine}`,
    ...(dateLine ? [`Ngày: ${dateLine}`] : []),
    ...(subj ? [`Tiêu đề: ${subj}`] : []),
    ...(meta?.to ? [`Đến: ${meta.to}`] : []),
    "",
    body,
  ].join("\n");
}

/** Re-export for convenience */
export { formatReplySubject };
