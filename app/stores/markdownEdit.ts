/** Markdown editing helpers for the template editor: pure, selection-aware, no UI. */

export interface MdEdit {
  /** The whole new text. */
  value: string;
  /** New selection (UTF-16 units). */
  start: number;
  end: number;
}

export type MdInlineAction = "bold" | "italic" | "underline" | "strike" | "code";
export type MdLineAction = "h1" | "h2" | "bullet" | "numbered" | "quote";
export type MdAction = MdInlineAction | MdLineAction | "codeblock" | "link";

interface InlineSpec {
  marker: string;
  placeholder: string;
}

export const INLINE_SPECS: Record<MdInlineAction, InlineSpec> = {
  bold: { marker: "**", placeholder: "văn bản đậm" },
  italic: { marker: "*", placeholder: "in nghiêng" },
  underline: { marker: "__", placeholder: "gạch chân" },
  strike: { marker: "~~", placeholder: "gạch ngang" },
  code: { marker: "`", placeholder: "mã" },
};

export const LINE_PREFIXES: Record<MdLineAction, string> = {
  h1: "# ",
  h2: "## ",
  bullet: "- ",
  numbered: "1. ",
  quote: "> ",
};

export const LINE_PLACEHOLDERS: Record<MdLineAction, string> = {
  h1: "Tiêu đề lớn",
  h2: "Tiêu đề nhỏ",
  bullet: "Mục danh sách",
  numbered: "Mục đánh số",
  quote: "Trích dẫn",
};

export const LINK_LABEL = "Tên liên kết";
export const LINK_URL = "https://example.com";

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

function norm(value: string, start: number, end: number): [number, number] {
  const a = clamp(Math.floor(start), 0, value.length);
  const b = clamp(Math.floor(end), 0, value.length);
  return a <= b ? [a, b] : [b, a];
}

function leadingRun(text: string, ch: string): number {
  let n = 0;
  while (n < text.length && text[n] === ch) n += 1;
  return n;
}

function trailingRun(text: string, ch: string): number {
  let n = 0;
  while (n < text.length && text[text.length - 1 - n] === ch) n += 1;
  return n;
}

/** Is `marker` wrapped around the run `picked`? A lone `*` must not mistake the `**` of bold for itself. */
function wrappedInside(picked: string, marker: string): boolean {
  const m = marker.length;
  if (picked.length < 2 * m + 1 || !picked.startsWith(marker) || !picked.endsWith(marker)) return false;
  if (marker !== "*") return true;
  const run = Math.min(leadingRun(picked, "*"), trailingRun(picked, "*"));
  return run % 2 === 1 && run < picked.length;
}

function wrappedOutside(value: string, a: number, b: number, marker: string): boolean {
  const m = marker.length;
  if (a < m || value.slice(a - m, a) !== marker || value.slice(b, b + m) !== marker) return false;
  if (marker !== "*") return true;
  const before = trailingRun(value.slice(0, a), "*");
  const after = leadingRun(value.slice(b), "*");
  return Math.min(before, after) % 2 === 1;
}

/** Wraps the selection in a marker pair, unwrapping when it is already wrapped; inserts a placeholder for a caret. */
export function applyInline(value: string, start: number, end: number, action: MdInlineAction): MdEdit {
  const { marker, placeholder } = INLINE_SPECS[action];
  const m = marker.length;
  const [a, b] = norm(value, start, end);
  if (a === b) {
    const needSpace = a > 0 && !/\s/.test(value[a - 1] ?? "");
    const lead = needSpace ? " " : "";
    const text = `${lead}${marker}${placeholder}${marker}`;
    const next = value.slice(0, a) + text + value.slice(b);
    const s = a + lead.length + m;
    return { value: next, start: s, end: s + placeholder.length };
  }
  // Selection already includes the markers.
  const picked = value.slice(a, b);
  if (wrappedInside(picked, marker)) {
    const inner = picked.slice(m, picked.length - m);
    return { value: value.slice(0, a) + inner + value.slice(b), start: a, end: a + inner.length };
  }
  // Markers sit just outside the selection.
  if (wrappedOutside(value, a, b, marker)) {
    return {
      value: value.slice(0, a - m) + picked + value.slice(b + m),
      start: a - m,
      end: a - m + picked.length,
    };
  }
  const next = `${value.slice(0, a)}${marker}${picked}${marker}${value.slice(b)}`;
  return { value: next, start: a + m, end: a + m + picked.length };
}

function lineBounds(value: string, a: number, b: number): [number, number] {
  const s = value.lastIndexOf("\n", a - 1) + 1;
  // A selection ending right after a newline does not drag the next line in.
  const stop = b > a && value[b - 1] === "\n" ? b - 1 : b;
  const nl = value.indexOf("\n", stop);
  return [s, nl === -1 ? value.length : nl];
}

const ANY_PREFIX = /^(#{1,6} |[-*] |\d+\. |> )/;

/** Prefixes every selected line (heading, list, quote); a second press with the same prefix removes it. */
export function applyLine(value: string, start: number, end: number, action: MdLineAction): MdEdit {
  const prefix = LINE_PREFIXES[action];
  const [a, b] = norm(value, start, end);
  const [ls, le] = lineBounds(value, a, b);
  const lines = value.slice(ls, le).split("\n");
  const isNumbered = action === "numbered";
  const has = (l: string) => (isNumbered ? /^\d+\. /.test(l) : l.startsWith(prefix));
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  const allHave = nonEmpty.length > 0 && nonEmpty.every(has);
  let n = 0;
  const out = lines.map((l) => {
    if (allHave) return isNumbered ? l.replace(/^\d+\. /, "") : l.slice(prefix.length);
    if (l.trim() === "" && lines.length > 1) return l;
    const bare = l.replace(ANY_PREFIX, "");
    n += 1;
    return `${isNumbered ? `${n}. ` : prefix}${bare}`;
  });
  let text = out.join("\n");
  if (!allHave && value.slice(ls, le).trim() === "") {
    text = `${prefix.replace(/^\d+/, "1")}${LINE_PLACEHOLDERS[action]}`;
    const next = value.slice(0, ls) + text + value.slice(le);
    const s = ls + prefix.length;
    return { value: next, start: s, end: s + LINE_PLACEHOLDERS[action].length };
  }
  const next = value.slice(0, ls) + text + value.slice(le);
  if (a === b) {
    // A caret stays a caret on its line, shifted by what the prefix added or removed.
    const caret = Math.min(Math.max(a + (text.length - (le - ls)), ls), ls + text.length);
    return { value: next, start: caret, end: caret };
  }
  return { value: next, start: ls, end: ls + text.length };
}

/** Wraps the selection (or a placeholder) in a fenced code block. */
export function applyCodeBlock(value: string, start: number, end: number): MdEdit {
  const [a, b] = norm(value, start, end);
  const picked = value.slice(a, b) || "mã";
  const before = a > 0 && value[a - 1] !== "\n" ? "\n" : "";
  const after = b < value.length && value[b] !== "\n" ? "\n" : "";
  const open = `${before}\`\`\`\n`;
  const text = `${open}${picked}\n\`\`\`${after}`;
  const next = value.slice(0, a) + text + value.slice(b);
  const s = a + open.length;
  return { value: next, start: s, end: s + picked.length };
}

/** Makes `[label](url)` of the selection and selects the url so it can be typed over. */
export function applyLink(value: string, start: number, end: number): MdEdit {
  const [a, b] = norm(value, start, end);
  const picked = value.slice(a, b);
  const looksUrl = /^https?:\/\/\S+$/.test(picked);
  const label = picked === "" || looksUrl ? LINK_LABEL : picked;
  const url = looksUrl ? picked : LINK_URL;
  const lead = a === b && a > 0 && !/\s/.test(value[a - 1] ?? "") ? " " : "";
  const text = `${lead}[${label}](${url})`;
  const next = value.slice(0, a) + text + value.slice(b);
  const us = a + lead.length + label.length + 3;
  return { value: next, start: us, end: us + url.length };
}

/** Inserts a token (CRM variable) at the caret, replacing the selection; caret lands after it. */
export function insertToken(value: string, start: number, end: number, token: string): MdEdit {
  const [a, b] = norm(value, start, end);
  const lead = a === b && a > 0 && !/\s/.test(value[a - 1] ?? "") ? " " : "";
  const next = value.slice(0, a) + lead + token + value.slice(b);
  const caret = a + lead.length + token.length;
  return { value: next, start: caret, end: caret };
}

/** One entry point for the toolbar and the shortcuts. */
export function applyMarkdown(value: string, start: number, end: number, action: MdAction): MdEdit {
  switch (action) {
    case "bold":
    case "italic":
    case "underline":
    case "strike":
    case "code":
      return applyInline(value, start, end, action);
    case "h1":
    case "h2":
    case "bullet":
    case "numbered":
    case "quote":
      return applyLine(value, start, end, action);
    case "codeblock":
      return applyCodeBlock(value, start, end);
    case "link":
      return applyLink(value, start, end);
  }
}
