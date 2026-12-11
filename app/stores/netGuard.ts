/**
 * Network guard for the TSX `fetch` calls (RS-V4 P2 NET-1, #186).
 *
 * Pure module: it must not import "rustsale/native", so a test can run it without the Rust crate.
 *
 * NSH's capability grants are all-or-nothing (an app with a `capabilities` block may do only what
 * it lists), so `nsh.json` stays without one and this file is the allowlist instead: a call goes
 * out only to an https host named by its caller, never follows a redirect, ends after a timeout,
 * and every secret is removed from what comes back.
 */

/** The part of `Response` the app reads. `headers` is optional because not every host has it. */
export interface ResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  headers?: { get(name: string): string | null };
}

export interface RequestInitLike {
  method?: string;
  headers?: Record<string, string>;
  redirect?: "follow" | "manual" | "error";
  signal?: unknown;
}

export type FetchFn = (url: string, init?: RequestInitLike) => Promise<ResponseLike>;

/** Codes match `failure()` in core.ts: invalid_request is the person's to fix, the rest is retried. */
export type NetErrorCode = "invalid_request" | "unavailable" | "internal";

/**
 * A network failure. `message` is already redacted and is for logs; `userMessage` is the Vietnamese
 * sentence for the person (see `sayFor`).
 */
export class NetError extends Error {
  readonly code: NetErrorCode;
  readonly userMessage: string;
  constructor(code: NetErrorCode, message: string, userMessage: string) {
    super(message);
    this.name = "NetError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

/** The `say` override for `report()` so the person reads our sentence for this error. */
export function sayFor(e: unknown): Partial<Record<string, string>> {
  if (e instanceof NetError) return { [e.code]: e.userMessage };
  return {};
}

const MASK = "[REDACTED]";

/**
 * `text` with every secret removed: each given secret (and its URL-encoded form), `Bearer …`
 * headers, and `access_token=`, `client_secret=`, `fb_exchange_token=` query values.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    const s = secret.trim();
    if (s.length < 4) continue; // too short to be a token, and replacing it would mangle the text
    out = out.split(s).join(MASK);
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out = out.split(encoded).join(MASK);
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${MASK}`);
  out = out.replace(/(access_token|client_secret|fb_exchange_token|input_token)=[^&\s"']+/gi, `$1=${MASK}`);
  return out;
}

/** `https://host/path?query` with no credentials and no port: host is returned lower-case. */
export function parseHttpsUrl(url: string): { host: string; path: string; query: string } | null {
  const m = /^https:\/\/([A-Za-z0-9.-]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(url);
  if (!m) return null;
  return { host: m[1].toLowerCase(), path: m[2] ?? "", query: m[3] ? m[3].slice(1) : "" };
}

export function assertAllowedUrl(url: string, hosts: readonly string[]): void {
  const parsed = parseHttpsUrl(url);
  if (!parsed || !hosts.includes(parsed.host)) {
    throw new NetError("internal", "request blocked: host is not allowed", "Địa chỉ yêu cầu không được phép.");
  }
}

export interface GuardOptions {
  /** Hosts the call may reach. */
  hosts: readonly string[];
  /** Tokens that must never appear in an error. */
  secrets?: readonly string[];
  /** Milliseconds before the call is abandoned. */
  timeoutMs?: number;
  headers?: Record<string, string>;
  method?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * `fetch` through the allowlist: https only, listed host only, `redirect: "error"` (a redirect is
 * a failure, never a second request), timed out, and a thrown error carries no secret.
 */
export async function guardedFetch(fetchFn: FetchFn, url: string, options: GuardOptions): Promise<ResponseLike> {
  assertAllowedUrl(url, options.hosts);
  const secrets = options.secrets ?? [];
  const init: RequestInitLike = { method: options.method ?? "GET", headers: options.headers, redirect: "error" };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const g = globalThis as { AbortController?: new () => { signal: unknown; abort(): void } };
  if (typeof g.AbortController === "function" && typeof setTimeout === "function") {
    const controller = new g.AbortController();
    init.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }
  try {
    return await fetchFn(url, init);
  } catch (e) {
    if (e instanceof NetError) throw e;
    const detail = redact(e instanceof Error ? e.message : String(e), secrets);
    throw new NetError("unavailable", `request failed: ${detail}`, "Không kết nối được tới máy chủ. Kiểm tra mạng rồi thử lại.");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
