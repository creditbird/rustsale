/**
 * Emoticon & shortcode parser for multi-platform conversation text (Zalo, Facebook Messenger, WhatsApp, Email).
 *
 * Preserves fenced/inline code, URLs, email addresses, file paths, and numeric/time colons verbatim,
 * and converts boundary-delimited ASCII emoticons and Zalo/Messenger shortcodes (longest token first).
 */

/** Exact emoticon & shortcode mapping covering Zalo Web/PC, REACT_TBL (zca_apis.rul), Messenger, and ASCII emoticons. */
const RAW_TOKEN_TABLE: ReadonlyArray<readonly [string, string]> = [
  // Zalo / Messenger `/-*` shortcodes
  ["/-thanks", "🙏"],
  ["/-strong", "👍"],
  ["/-weak", "👎"],
  ["/-heart", "❤️"],
  ["/-break", "💔"],
  ["/-coffee", "☕"],
  ["/-rose", "🌹"],
  ["/-fade", "🥀"],
  ["/-beer", "🍺"],
  ["/-ok", "👌"],
  ["/-v", "✌️"],
  ["/-flag", "🚩"],
  ["/-li", "⚡"],
  ["/-bome", "💣"],
  ["/-showlove", "😍"],
  ["/-share", "🤝"],
  ["/-shit", "💩"],
  ["/-sun", "☀️"],
  ["/-moon", "🌙"],
  ["/-cloud", "☁️"],
  ["/-rain", "🌧️"],
  ["/-lightning", "⚡"],
  ["/-snow", "❄️"],
  ["/-fire", "🔥"],
  ["/-cake", "🎂"],
  ["/-bd", "🎂"],
  ["/-gift", "🎁"],
  ["/-music", "🎵"],
  ["/-flower", "🌸"],
  ["/-punch", "👊"],
  ["/-handclap", "👏"],
  ["/-clap", "👏"],
  ["/-hi", "👋"],
  ["/-no", "🙅"],
  ["/-yes", "🙆"],
  ["/-bye", "👋"],
  ["/-hug", "🤗"],
  ["/-hugs", "🤗"],
  ["/-kiss", "😘"],
  ["/-cry", "😭"],
  ["/-angry", "😡"],
  ["/-laugh", "😂"],
  ["/-smile", "😊"],
  ["/-love", "😍"],
  ["/-loveu", "🥰"],
  ["/-cool", "😎"],
  ["/-sleep", "😴"],
  ["/-sick", "🤒"],
  ["/-devil", "😈"],
  ["/-angel", "😇"],
  ["/-bad", "👎"],
  ["/-sorry", "🙇"],
  ["/-welcome", "🙌"],

  // Zalo classic named emoticons (REACT_TBL / Zalo Web & PC)
  [":handclap", "👏"],
  [":-bye", "👋"],
  [":wipe", "😅"],
  [":-dig", "🤔"],
  ["_()_", "🙏"],
  [":--|", "😐"],

  // ASCII emoticons (contract + Zalo Web/PC + kaomoji)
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
  [":-d", "😃"],
  [":-(", "🙁"],
  [";-)", "😉"],
  [";-D", "😁"],
  [";-d", "😁"],
  [":-P", "😛"],
  [":-p", "😛"],
  [":-b", "😛"],
  [":-B", "😛"],
  [":-O", "😮"],
  [":-o", "😮"],
  [":-*", "😘"],
  [";-*", "😘"],
  [":-h", "👋"],
  ["--b", "👍"],
  ["x-)", "😆"],
  ["X-)", "😆"],
  ["8-)", "😎"],
  ["B-)", "😎"],
  ["b-)", "😎"],
  [":-x", "🤐"],
  [":-X", "🤐"],
  [";-x", "🤐"],
  [":-$", "😳"],
  [";-a", "😳"],
  [":-z", "😴"],
  [":-Z", "😴"],
  ["|-)", "😴"],
  [":-@", "😡"],
  [":-|", "😐"],
  [":-s", "😖"],
  [":-S", "😖"],
  [";-s", "😖"],
  [":-q", "👎"],
  [":-t", "😤"],
  [":-f", "😏"],
  [":-w", "🙄"],
  [":-l", "😬"],
  [":-r", "😤"],
  [":-<", "😞"],
  [";-/", "😕"],
  [";xx", "😵"],
  ["p-(", "😔"],
  ["&-(", "😭"],
  [">-|", "😤"],
  ["$-)", "🤑"],
  ["</3", "💔"],
  [":-/", "😕"],
  [":->", "😆"],
  ["(y)", "👍"],
  ["(Y)", "👍"],
  ["o.O", "🤨"],
  ["O.o", "🤨"],
  ["^_^", "😊"],
  [">_<", "😣"],
  ["T_T", "😭"],
  ["ToT", "😭"],
  [":)", "🙂"],
  [":D", "😃"],
  [":d", "😃"],
  [":(", "🙁"],
  [";)", "😉"],
  [";D", "😁"],
  [";d", "😁"],
  [":P", "😛"],
  [":p", "😛"],
  [":b", "😛"],
  [":B", "😛"],
  [":O", "😮"],
  [":o", "😮"],
  [":*", "😘"],
  [";*", "😘"],
  ["8)", "😎"],
  ["B)", "😎"],
  ["b)", "😎"],
  [":x", "🤐"],
  [":X", "🤐"],
  [":$", "😳"],
  [":z", "😴"],
  [":Z", "😴"],
  [":@", "😡"],
  [":|", "😐"],
  [":s", "😖"],
  [":S", "😖"],
  [":v", "😆"],
  [":V", "😆"],
  [":q", "👎"],
  [":t", "😤"],
  [":f", "😏"],
  [":w", "🙄"],
  ["<3", "❤️"],
  [":/", "😕"],
  [":>", "😆"],
  [":3", "😺"],
  ["^^", "😊"],
  ["xD", "😆"],
  ["XD", "😆"],
];

const SORTED_TOKENS: ReadonlyArray<readonly [string, string]> = [...RAW_TOKEN_TABLE].sort(
  (a, b) => b[0].length - a[0].length,
);

const TOKEN_MAP: ReadonlyMap<string, string> = new Map(SORTED_TOKENS);

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const TOKEN_PATTERN = SORTED_TOKENS.map(([token]) => escapeRegex(token)).join("|");

/** Longest-token-first alternation of all emoticons & shortcodes. */
const TOKEN_REGEX = new RegExp(TOKEN_PATTERN, "g");
const STICKY_TOKEN_REGEX = new RegExp(TOKEN_PATTERN, "y");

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
const RIGHT_PUNCT_BOUNDARY_RE = /[\s.,!?;)\]}"']/;
const COLON_FOLLOW_BOUNDARY_RE = /[\s.,!?;:)\]}"']/;

function isLeftBoundary(ch: string | undefined): boolean {
  return ch === undefined || LEFT_BOUNDARY_RE.test(ch);
}

function isStrictRightBoundary(segment: string, pos: number, nextChar: string | undefined): boolean {
  const ch = pos < segment.length ? segment[pos] : nextChar;
  if (ch === undefined || RIGHT_PUNCT_BOUNDARY_RE.test(ch)) return true;
  // A trailing `:` is a punctuation right boundary when followed by whitespace/punctuation/end (e.g. `Ok :): done`),
  // while `:b:bar` falls through to adjacent-token lookahead so non-emoticon suffixes stay intact.
  if (ch === ":") {
    const afterColon =
      pos + 1 < segment.length ? segment[pos + 1] : pos + 1 === segment.length ? nextChar : undefined;
    return afterColon === undefined || COLON_FOLLOW_BOUNDARY_RE.test(afterColon);
  }
  return false;
}

/**
 * Allows either a genuine right boundary immediately at `endPos`, OR a contiguous chain of valid emoticons
 * starting right at `endPos` and ending at a genuine right boundary (e.g. `:b:b`, `:-*:-*`, `/-strong/-ok`).
 */
function canEndAt(segment: string, endPos: number, nextChar: string | undefined): boolean {
  let pos = endPos;
  while (pos < segment.length) {
    if (isStrictRightBoundary(segment, pos, nextChar)) return true;
    STICKY_TOKEN_REGEX.lastIndex = pos;
    const next = STICKY_TOKEN_REGEX.exec(segment);
    if (next === null) return false;
    pos += next[0].length;
  }
  return isStrictRightBoundary(segment, pos, nextChar);
}

function replaceEmoticonsInSegment(segment: string, prevChar: string | undefined, nextChar: string | undefined): string {
  if (segment === "") return "";
  TOKEN_REGEX.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let lastMatchEnd = -1;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_REGEX.exec(segment)) !== null) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const before = start > 0 ? segment[start - 1] : prevChar;
    const leftOk = (start === lastMatchEnd && lastMatchEnd > 0) || isLeftBoundary(before);

    if (leftOk && canEndAt(segment, end, nextChar)) {
      const emoji = TOKEN_MAP.get(token);
      if (emoji !== undefined) {
        out += segment.slice(cursor, start) + emoji;
        cursor = end;
        lastMatchEnd = end;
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
