/**
 * Emoticon & shortcode parser for multi-platform conversation text (Zalo, Facebook Messenger, WhatsApp, Email).
 *
 * Preserves fenced/inline code, URLs, email addresses, file paths, and numeric/time colons verbatim,
 * and converts boundary-delimited ASCII emoticons and Zalo/Messenger shortcodes (longest token first).
 */

/** Exact emoticon & shortcode mapping matching rs-361-362-contract.md §2A. */
const RAW_TOKEN_TABLE: ReadonlyArray<readonly [string, string]> = [
  // Zalo / Messenger shortcodes
  ["/-thanks", "🙏"],
  ["/-strong", "👍"],
  ["/-coffee", "☕"],
  ["/-heart", "❤️"],
  ["/-break", "💔"],
  ["/-weak", "👎"],
  ["/-rose", "🌹"],
  ["/-fade", "🥀"],
  ["/-beer", "🍺"],
  ["/-ok", "👌"],
  ["/-v", "✌️"],

  // ASCII emoticons (all variants from contract)
  [":-))", "😄"],
  [":-((", "😭"],
  [":'-)", "😂"],
  [":'-(", "😢"],
  ["=))", "🤣"],
  [":))", "😄"],
  [":((", "😭"],
  [":')", "😂"],
  [":'(", "😢"],
  [":-)", "🙂"],
  [":-D", "😃"],
  [":-(", "🙁"],
  [";-)", "😉"],
  [":-P", "😛"],
  [":-p", "😛"],
  [":-O", "😮"],
  [":-o", "😮"],
  ["B-)", "😎"],
  ["</3", "💔"],
  [":-/", "😕"],
  [":->", "😆"],
  ["(y)", "👍"],
  ["(Y)", "👍"],
  [":)", "🙂"],
  [":D", "😃"],
  [":(", "🙁"],
  [";)", "😉"],
  [":P", "😛"],
  [":p", "😛"],
  [":O", "😮"],
  [":o", "😮"],
  ["B)", "😎"],
  ["<3", "❤️"],
  [":/", "😕"],
  [":>", "😆"],
  [":3", "😺"],
];

const SORTED_TOKENS: ReadonlyArray<readonly [string, string]> = [...RAW_TOKEN_TABLE].sort(
  (a, b) => b[0].length - a[0].length,
);

const TOKEN_MAP: ReadonlyMap<string, string> = new Map(SORTED_TOKENS);

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Longest-token-first alternation of all emoticons & shortcodes. */
const TOKEN_REGEX = new RegExp(SORTED_TOKENS.map(([token]) => escapeRegex(token)).join("|"), "g");

/**
 * Protected spans that must never be rewritten:
 * 1. Fenced code blocks ```...```
 * 2. Inline code `...`
 * 3. URLs (http://, https://, ftp://, mailto:, file://, www.)
 * 4. Email addresses (user@domain.tld)
 * 5. File paths (Windows C:\..., home ~/..., relative ./ or ../..., multi-segment Unix /a/b...)
 * 6. Numeric/time colons (10:30, 1:3, 08:15:00)
 */
const PROTECTED_SPAN_REGEX = new RegExp(
  [
    "```[\\s\\S]*?```",
    "`[^`\\n]+`",
    "(?:https?|ftp|file):\\/\\/[^\\s<>\"'`]+",
    "mailto:[^\\s<>\"'`]+",
    "\\bwww\\.[^\\s<>\"'`]+",
    "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}",
    "[A-Za-z]:\\\\[^\\s<>\"'`]*",
    "(?:~|\\.\\.?)\\/[^\\s<>\"'`]*",
    "\\/[A-Za-z0-9._][^\\s<>\"'`/]*\\/[^\\s<>\"'`]*",
    "\\b\\d+:\\d+(?::\\d+)*\\b",
  ].join("|"),
  "g",
);

const LEFT_BOUNDARY_RE = /[\s([{"']/;
const RIGHT_BOUNDARY_RE = /[\s.,!?;:)\]}"']/;

function isLeftBoundary(ch: string | undefined): boolean {
  return ch === undefined || LEFT_BOUNDARY_RE.test(ch);
}

function isRightBoundary(ch: string | undefined): boolean {
  return ch === undefined || RIGHT_BOUNDARY_RE.test(ch);
}

function replaceEmoticonsInSegment(segment: string, prevChar: string | undefined, nextChar: string | undefined): string {
  if (segment === "") return "";
  TOKEN_REGEX.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_REGEX.exec(segment)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const before = start > 0 ? segment[start - 1] : prevChar;
    const after = end < segment.length ? segment[end] : nextChar;

    if (isLeftBoundary(before) && isRightBoundary(after)) {
      const emoji = TOKEN_MAP.get(token);
      if (emoji !== undefined) {
        out += segment.slice(cursor, start) + emoji;
        cursor = end;
        continue;
      }
    }

    // No valid boundary match at `start`; advance by 1 so overlapping shorter/inner tokens can still be inspected.
    TOKEN_REGEX.lastIndex = start + 1;
  }

  return cursor === 0 ? segment : out + segment.slice(cursor);
}

/**
 * Formats ASCII emoticons and Zalo/Messenger shortcodes into Unicode emoji while preserving
 * fenced/inline code, URLs, emails, file paths, and numeric/time colons.
 */
export function formatEmoticons(text: string | null | undefined): string {
  if (text == null || text === "") return "";
  PROTECTED_SPAN_REGEX.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = PROTECTED_SPAN_REGEX.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > cursor) {
      const prevChar = cursor > 0 ? text[cursor - 1] : undefined;
      const nextChar = text[start];
      out += replaceEmoticonsInSegment(text.slice(cursor, start), prevChar, nextChar);
    }
    out += match[0];
    cursor = end;
  }

  if (cursor < text.length) {
    const prevChar = cursor > 0 ? text[cursor - 1] : undefined;
    out += replaceEmoticonsInSegment(text.slice(cursor), prevChar, undefined);
  }

  return out;
}
