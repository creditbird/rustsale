/**
 * Facebook account verification and Page discovery over the TSX `fetch` (RS-V4 P2 NET-1, #186).
 *
 * Ports `save_managed_facebook_account` and `fetch_facebook_pages_from_token` from
 * crates/rustsale-core/src/commands.rs; the checks are the same:
 *  - `/me` must return the Page id the person typed, and a non-empty `category` (a personal profile
 *    has none and is rejected);
 *  - granted scopes are the Page's tasks intersected with the `/me/permissions` the app was given;
 *  - `/me/accounts` is read up to 5 pages of 100, following only `https://graph.facebook.com` links
 *    with `access_token` / `client_secret` stripped;
 *  - a token that is itself a Page token is read through `/me`;
 *  - the token goes in the `Authorization` header, never in a URL, and never survives into an error.
 *
 * Pure module (no "rustsale/native"). Saving to the database is the `FacebookAccountStore`'s job:
 * there is no worker op for it yet (W6), so the app's default store calls the native command.
 */

import { type FetchFn, type ResponseLike, NetError, guardedRequest, parseHttpsUrl, redact } from "./netGuard";

export const GRAPH_HOST = "graph.facebook.com";
export const GRAPH_BASE = `https://${GRAPH_HOST}/v26.0`;
const HOSTS = [GRAPH_HOST] as const;
const MAX_PAGES = 5;

export interface DiscoveredPage {
  id: string;
  name: string;
  category: string | null;
  avatarUrl: string | null;
  accessToken: string;
  permissions: string[];
}

export interface SaveRequest {
  pageId: string;
  pageName?: string;
  avatarUrl?: string | null;
  accessToken: string;
  grantedScopes?: string[];
}

/** Writes a verified account. The default is the native command until worker op W6 exists. */
export interface FacebookAccountStore {
  save(request: SaveRequest): Promise<void>;
}

/**
 * Turns a short-lived user token into a long-lived one. Needs the App Secret, which must not ship
 * inside the TSX bundle, so the real implementation lives behind the sidecar or server (TODO: W6).
 * `null` means "no exchange happened".
 */
export interface TokenExchanger {
  exchange(token: string, appId: string | null): Promise<string | null>;
}

export const NO_TOKEN_EXCHANGE: TokenExchanger = { exchange: async () => null };

/** Shown next to the discovered Pages whenever the token was used as given. */
export const TOKEN_EXPIRY_WARNING =
  "Token chưa được đổi sang loại dài hạn. Nếu đây là token ngắn hạn, các trang này có thể hết hạn sau 1–2 giờ và cần kết nối lại.";

export interface DiscoverResult {
  pages: DiscoveredPage[];
  /** A sentence to show the person next to the Pages, or null. */
  notice: string | null;
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

// ---- scope mapping (same tables as commands.rs) -------------------------------------------------

const FULL_ADMIN_SCOPES = [
  "pages_messaging",
  "pages_manage_posts",
  "pages_read_engagement",
  "pages_manage_engagement",
  "pages_read_user_content",
  "leads_retrieval",
];

function pushAll(scopes: string[], add: readonly string[]) {
  for (const s of add) if (!scopes.includes(s)) scopes.push(s);
}

export function mapTasksToScopes(tasks: readonly unknown[]): string[] {
  const scopes = ["pages_show_list"];
  for (const t of tasks) {
    switch (t) {
      case "PROFILE_PLUS_FULL_CONTROL":
      case "FULL_CONTROL":
      case "ADMINISTER":
        pushAll(scopes, FULL_ADMIN_SCOPES);
        break;
      case "PROFILE_PLUS_MESSAGING":
      case "MESSAGING":
        pushAll(scopes, ["pages_messaging"]);
        break;
      case "PROFILE_PLUS_CREATE_CONTENT":
      case "CREATE_CONTENT":
      case "PROFILE_PLUS_MANAGE":
      case "MANAGE":
        pushAll(scopes, ["pages_manage_posts", "pages_manage_engagement"]);
        break;
      case "PROFILE_PLUS_MODERATE":
      case "MODERATE":
      case "PROFILE_PLUS_ANALYZE":
      case "ANALYZE":
      case "PROFILE_PLUS_ADVERTISE":
      case "ADVERTISE":
        pushAll(scopes, ["pages_read_engagement", "pages_read_user_content", "leads_retrieval"]);
        break;
      default:
        break;
    }
  }
  return scopes;
}

export function mapLegacyPermsToScopes(perms: readonly unknown[]): string[] {
  const scopes = ["pages_show_list"];
  for (const p of perms) {
    if (p === "ADMINISTER" || p === "EDIT_PROFILE") pushAll(scopes, FULL_ADMIN_SCOPES);
  }
  return scopes;
}

/** Permission names with `status: "granted"` in a `/me/permissions` body. */
export function parseAppPermissions(body: unknown): string[] {
  if (!isObject(body) || !Array.isArray(body.data)) return [];
  const granted: string[] = [];
  for (const item of body.data) {
    if (isObject(item) && item.status === "granted" && typeof item.permission === "string") granted.push(item.permission);
  }
  return granted;
}

/** `wanted` that the app also holds, in `wanted`'s order, once each. */
export function intersectScopes(wanted: readonly string[], held: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of wanted) if (held.includes(s) && !out.includes(s)) out.push(s);
  return out;
}

// ---- Graph calls --------------------------------------------------------------------------------

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/json" };
}

/** Meta's `error.message`, redacted; `null` when the body has none. */
export function metaErrorMessage(text: string, secrets: readonly string[]): string | null {
  try {
    const body: unknown = JSON.parse(text);
    if (isObject(body) && isObject(body.error)) {
      const message = str(body.error.message);
      if (message) return redact(message, secrets);
    }
  } catch {
    // not JSON: handled by the caller
  }
  return null;
}

/** Meta error codes for throttling and transient faults (rate limit 4/17/32/613, unknown/service 1/2): the token is fine, retry. */
const META_RETRY_CODES: ReadonlySet<number> = new Set([1, 2, 4, 17, 32, 613]);

/** True when Meta's error body says "try again" (`is_transient`, or one of `META_RETRY_CODES`), not "the token is wrong". */
export function metaErrorIsRetryable(text: string): boolean {
  try {
    const body: unknown = JSON.parse(text);
    if (isObject(body) && isObject(body.error)) {
      if (body.error.is_transient === true) return true;
      const code = body.error.code;
      return typeof code === "number" && META_RETRY_CODES.has(code);
    }
  } catch {
    // not JSON: no information
  }
  return false;
}

/**
 * HTTP failure of a Graph call: 400/401/403 mean the token is wrong (theirs to fix) unless Meta
 * marks the error as throttling or transient (N4 of #224); the rest is retried.
 */
function graphFailure(res: ResponseLike, text: string, secrets: readonly string[], what: string): NetError {
  const detail = metaErrorMessage(text, secrets) ?? `HTTP ${res.status}`;
  const tokenProblem = res.status === 400 || res.status === 401 || res.status === 403;
  if (tokenProblem && !metaErrorIsRetryable(text)) {
    return new NetError("invalid_request", `${what}: ${detail}`, `Meta từ chối token: ${detail}`);
  }
  return new NetError("unavailable", `${what}: ${detail}`, "Meta tạm thời chưa phản hồi. Thử lại sau ít giây.");
}

async function graphJson(fetchFn: FetchFn, url: string, token: string, secrets: readonly string[], what: string): Promise<unknown> {
  // The 15 s limit covers the body too: a Graph reply that stalls halfway ends the call.
  const { res, text } = await guardedRequest(fetchFn, url, { hosts: HOSTS, secrets, headers: authHeaders(token), timeoutMs: 15_000 }, async (r) => ({
    res: r,
    text: await r.text(),
  }));
  if (!res.ok) throw graphFailure(res, text, secrets, what);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new NetError("unavailable", `${what}: reply is not JSON`, "Meta trả về dữ liệu không đọc được. Thử lại sau.");
  }
}

/** `/me/permissions`; an unreadable answer is "no information", never a failure. */
async function appPermissions(fetchFn: FetchFn, token: string, secrets: readonly string[]): Promise<string[]> {
  try {
    return parseAppPermissions(await graphJson(fetchFn, `${GRAPH_BASE}/me/permissions`, token, secrets, "permissions"));
  } catch {
    return [];
  }
}

function pictureUrl(item: Json): string | null {
  const picture = item.picture;
  if (!isObject(picture) || !isObject(picture.data)) return null;
  return str(picture.data.url);
}

/** The next `/me/accounts` link, or null when it is not a plain https graph.facebook.com URL. Secrets are stripped. */
export function safeNextUrl(next: string): string | null {
  const parsed = parseHttpsUrl(next);
  if (!parsed || parsed.host !== GRAPH_HOST) return null;
  const kept = parsed.query
    .split("&")
    .filter((pair) => pair !== "")
    .filter((pair) => {
      const key = pair.split("=")[0].toLowerCase();
      return key !== "access_token" && key !== "client_secret";
    });
  return `https://${GRAPH_HOST}${parsed.path}${kept.length > 0 ? `?${kept.join("&")}` : ""}`;
}

export interface VerifiedPage {
  id: string;
  name: string;
  scopes: string[];
}

/**
 * Checks with Meta that `request.accessToken` is the Page access token of `request.pageId`.
 * Throws `NetError`: invalid_request when the token is not that Page's (or is a personal profile).
 */
export async function verifyPageToken(fetchFn: FetchFn, request: SaveRequest): Promise<VerifiedPage> {
  const pageId = request.pageId.trim();
  const token = request.accessToken.trim();
  if (pageId === "") throw new NetError("invalid_request", "Page id is empty", "Cần nhập Page ID.");
  if (token === "") throw new NetError("invalid_request", "token is empty", "Cần nhập access token.");
  const secrets = [token];

  const me = await graphJson(fetchFn, `${GRAPH_BASE}/me?fields=id,name,category`, token, secrets, "token verification");
  if (!isObject(me)) throw new NetError("unavailable", "token verification: unexpected reply", "Meta trả về dữ liệu không đọc được. Thử lại sau.");
  const returnedId = str(me.id) ?? "";
  if (returnedId !== pageId) {
    throw new NetError(
      "invalid_request",
      `token principal id '${returnedId}' does not match page id '${pageId}'`,
      "Token này không thuộc Page ID đã nhập. Kiểm tra lại Page ID hoặc lấy token của đúng trang.",
    );
  }
  const category = str(me.category)?.trim() ?? "";
  if (category === "") {
    throw new NetError(
      "invalid_request",
      "token is a personal profile, not a Page",
      "Token này là của tài khoản cá nhân, không phải Page. Cần Page Access Token.",
    );
  }

  const base = request.grantedScopes ?? ["pages_show_list", "pages_messaging", "pages_manage_posts", "pages_read_engagement"];
  const held = await appPermissions(fetchFn, token, secrets);
  return { id: returnedId, name: str(me.name) ?? pageId, scopes: held.length > 0 ? intersectScopes(base, held) : [...base] };
}

/**
 * Verifies the token with Meta, then hands the account to `store` with the scopes Meta confirmed.
 * The store only runs when verification passed.
 */
export async function saveFacebookAccount(deps: { fetch: FetchFn; store: FacebookAccountStore }, request: SaveRequest): Promise<VerifiedPage> {
  const verified = await verifyPageToken(deps.fetch, request);
  const pageName = request.pageName?.trim();
  await deps.store.save({
    ...request,
    pageId: verified.id,
    pageName: pageName ? pageName : verified.name,
    accessToken: request.accessToken.trim(),
    grantedScopes: verified.scopes,
  });
  return verified;
}

/** The Pages a user token (or a Page token) grants. Throws `NetError`; an empty list is an error too. */
export async function discoverPages(
  deps: { fetch: FetchFn; exchanger?: TokenExchanger },
  token: string,
  appId: string | null = null,
): Promise<DiscoverResult> {
  const clean = token.trim();
  if (clean === "") throw new NetError("invalid_request", "token is empty", "Cần nhập access token.");
  const exchanger = deps.exchanger ?? NO_TOKEN_EXCHANGE;

  let working = clean;
  let exchanged = false;
  try {
    const longLived = await exchanger.exchange(clean, appId);
    if (longLived !== null && longLived.trim() !== "") {
      working = longLived.trim();
      exchanged = true;
    }
  } catch {
    // Same as native: a failed exchange keeps the token the person gave.
  }
  const secrets = [clean, working];
  const notice = exchanged ? null : TOKEN_EXPIRY_WARNING;

  const held = await appPermissions(deps.fetch, working, secrets);
  const pages: DiscoveredPage[] = [];
  let url: string | null = `${GRAPH_BASE}/me/accounts?fields=id,name,access_token,category,tasks,picture.type(large)&limit=100`;
  for (let round = 0; url !== null && round < MAX_PAGES; round += 1) {
    const body = await graphJson(deps.fetch, url, working, secrets, "page list");
    url = null;
    if (!isObject(body)) break;
    if (Array.isArray(body.data)) {
      for (const item of body.data) {
        if (!isObject(item)) continue;
        const id = str(item.id);
        const name = str(item.name);
        const pageToken = str(item.access_token);
        if (id === null || name === null || pageToken === null) continue;
        const raw = Array.isArray(item.tasks)
          ? mapTasksToScopes(item.tasks)
          : Array.isArray(item.perms)
            ? mapLegacyPermsToScopes(item.perms)
            : ["pages_show_list"];
        pages.push({ id, name, category: str(item.category), avatarUrl: pictureUrl(item), accessToken: pageToken, permissions: intersectScopes(raw, held) });
      }
    }
    const paging = body.paging;
    const next = isObject(paging) ? str(paging.next) : null;
    if (next !== null) url = safeNextUrl(next);
  }
  if (pages.length > 0) return { pages, notice };

  // No Pages listed: the token may itself be a Page token, which `/me` describes.
  try {
    const me = await graphJson(deps.fetch, `${GRAPH_BASE}/me?fields=id,name,category,picture.type(large)`, working, secrets, "token lookup");
    if (isObject(me)) {
      const id = str(me.id);
      const name = str(me.name);
      const category = str(me.category)?.trim() ?? "";
      if (id !== null && name !== null && category !== "") {
        const raw = Array.isArray(me.tasks) ? mapTasksToScopes(me.tasks) : ["pages_show_list"];
        return {
          pages: [{ id, name, category, avatarUrl: pictureUrl(me), accessToken: working, permissions: intersectScopes(raw, held) }],
          notice,
        };
      }
    }
  } catch (e) {
    if (e instanceof NetError && e.code === "unavailable") throw e;
  }
  throw new NetError(
    "invalid_request",
    "no Pages found for this token",
    "Không tìm thấy Fanpage nào. Cần là quản trị viên của ít nhất một Fanpage và đã cấp quyền 'pages_show_list'.",
  );
}
