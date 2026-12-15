// Build-time Supabase settings: parsing and key validation.
//
// A 1:1 port of `native/build_env.rs` (issues #88, #103, #116, #112 N1, #119 N1-N2), so the guard survives
// when `native/` is deleted (RS-V4 Phase 2, W0-cfg, plan section 3.1 / condition 9).
// Nothing in this file ever returns or prints a key: `KeyIssue` and `problems()` name the variable only.

export type KeyIssue = "NotAJwt" | "WrongRole";
export type KeyCheck = { ok: true } | { ok: false; issue: KeyIssue };

const OK: KeyCheck = { ok: true };
const fail = (issue: KeyIssue): KeyCheck => ({ ok: false, issue });

const hasLineBreak = (s: string): boolean => s.includes("\n") || s.includes("\r");
const hasWhitespace = (s: string): boolean => /\s/u.test(s);

/** Strips surrounding single or double quotes and an inline `# ...` comment from a dotenv-style value. */
export function stripQuotesAndComment(raw: string): string {
  const value = raw.trim();
  for (const quote of ['"', "'"]) {
    if (value.startsWith(quote)) {
      const rest = value.slice(1);
      const at = rest.indexOf(quote);
      if (at >= 0) {
        const inner = rest.slice(0, at);
        const trailing = rest.slice(at + 1).trimStart();
        if (trailing === "" || trailing.startsWith("#")) return inner;
      }
    }
  }
  if (value.startsWith("#")) return "";
  for (let idx = 0; idx < value.length; idx++) {
    if (value[idx] === "#" && idx > 0 && /\s/u.test(value[idx - 1] ?? "")) {
      return value.slice(0, idx).trimEnd();
    }
  }
  return value;
}

/** A value of `.env` syntax: `KEY=value`, optional `export `, optional single or double quotes, `#` comments. */
export function parseDotenv(text: string, key: string): string | undefined {
  for (const rawLine of text.split("\n")) {
    let line = rawLine.trim();
    if (line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length);
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    if (line.slice(0, eq).trim() !== key) continue;
    return stripQuotesAndComment(line.slice(eq + 1));
  }
  return undefined;
}

/** Whether `value` is a real setting: not empty and not the placeholder `.env.example` ships. */
export function isReal(value: string): boolean {
  const v = value.trim();
  return !(
    v === "" ||
    v.includes("your-project-ref") ||
    v.includes("your_supabase") ||
    v.includes("xyzcompany")
  );
}

/** The value for `key`: the process environment wins over the `.env` text. */
export function resolve(
  env: string | undefined,
  dotenv: string | undefined,
  key: string,
): string | undefined {
  if (env !== undefined && isReal(env)) return env;
  if (dotenv === undefined) return undefined;
  const fromFile = parseDotenv(dotenv, key);
  return fromFile !== undefined && isReal(fromFile) ? fromFile : undefined;
}

/** Strict base64url without padding (same strictness as Rust's `URL_SAFE_NO_PAD`): the re-encoded bytes must equal the input. */
function decodeBase64UrlStrict(s: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/u.test(s) || s.length % 4 === 1) return undefined;
  const bytes = Buffer.from(s, "base64url");
  return bytes.toString("base64url") === s ? bytes : undefined;
}

/** Decodes a 3-part JWT's payload and checks its string `role` claim (no signature check: the build only needs the role). */
function checkJwtRole(token: string): KeyCheck {
  const parts = token.split(".");
  if (parts.length !== 3) return fail("NotAJwt");
  const [head, payload, sig] = parts as [string, string, string];
  if (head === "" || payload === "" || sig === "") return fail("NotAJwt");
  const bytes = decodeBase64UrlStrict(payload.replace(/=+$/u, ""));
  if (bytes === undefined) return fail("NotAJwt");
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail("NotAJwt");
  }
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) return fail("NotAJwt");
  const role = (claims as Record<string, unknown>)["role"];
  if (typeof role !== "string") return fail("NotAJwt");
  return role === "anon" ? OK : fail("WrongRole");
}

/**
 * Accepts the two public key shapes Supabase issues: a JWT whose `role` is `anon` or a new-style
 * `sb_publishable_` key. Any value containing `sb_secret_` (including quoted or commented forms) and any JWT
 * with a role other than `anon` are refused as the wrong role. Whatever is wrong, the result never echoes the key.
 */
export function checkAnonKey(key: string): KeyCheck {
  const trimmed = key.trim();
  const cleaned = stripQuotesAndComment(trimmed);
  if (trimmed.includes("sb_secret_") || cleaned.includes("sb_secret_")) return fail("WrongRole");
  // Quotes or an inline comment around a non-anon JWT still report WrongRole so every build mode stops.
  // A quoted/commented public key in an env var is refused as NotAJwt so literal quotes never reach the config.
  if (cleaned !== trimmed) {
    const r = checkJwtRole(cleaned);
    return !r.ok && r.issue === "WrongRole" ? fail("WrongRole") : fail("NotAJwt");
  }
  const hasJunk = hasWhitespace(trimmed) || /["'#]/u.test(trimmed);
  if (trimmed.startsWith("sb_publishable_")) return hasJunk ? fail("NotAJwt") : OK;
  if (hasJunk) {
    const r = checkJwtRole(trimmed);
    return !r.ok && r.issue === "WrongRole" ? fail("WrongRole") : fail("NotAJwt");
  }
  return checkJwtRole(trimmed);
}

/** Returns the key only when it is single-line and passes `checkAnonKey`. The generator emits the key only from here. */
export function embeddableAnonKey(anonKey: string | undefined): string | undefined {
  if (anonKey === undefined || hasLineBreak(anonKey)) return undefined;
  return checkAnonKey(anonKey).ok ? anonKey.trim() : undefined;
}

/**
 * What is wrong with the resolved Supabase settings, by name only (a value is never part of the text).
 * Empty when both are usable: an `https://` URL, a valid public key, and no line break.
 */
export function problems(url: string | undefined, anonKey: string | undefined): string[] {
  const out: string[] = [];
  if (url === undefined) {
    out.push("VITE_SUPABASE_URL is missing, empty or still the .env.example placeholder");
  } else if (hasLineBreak(url)) {
    out.push("VITE_SUPABASE_URL contains a line break");
  } else if (!url.startsWith("https://")) {
    out.push("VITE_SUPABASE_URL is not an https:// URL");
  }
  if (anonKey === undefined) {
    out.push("VITE_SUPABASE_ANON_KEY is missing, empty or still the .env.example placeholder");
  } else if (hasLineBreak(anonKey)) {
    out.push("VITE_SUPABASE_ANON_KEY contains a line break");
  } else {
    const r = checkAnonKey(anonKey);
    if (!r.ok && r.issue === "NotAJwt") {
      out.push(
        "VITE_SUPABASE_ANON_KEY is neither an sb_publishable_ key nor a JWT with a readable role claim",
      );
    } else if (!r.ok) {
      out.push(
        "VITE_SUPABASE_ANON_KEY is not a public key (a secret key, or a JWT whose role claim is not anon)",
      );
    }
  }
  return out;
}
