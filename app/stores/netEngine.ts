/**
 * RS-V4 #232 cut-over (decisions Q1-Q4 of `docs/v4/net1-move-to-engine.md`): the three NET-1 calls the Settings and
 * area-picker screens make, now ops of `rustsale-wa-worker` instead of `fetch` in the TSX bundle.
 *
 * - `facebook.discoverPages {token}` -> `{pages: [{id, name, category, avatarUrl, permissions, pageRef}], notice}`.
 *   The Page access tokens stay in the engine's RAM (15 minutes); TSX only holds the opaque `pageRef` (Q2).
 * - `facebook.saveAccount {pageRef, pageName?, avatarUrl?}` -> `{ok: true}`. The engine verifies the Page with Meta,
 *   vaults the token and writes the row. A `pageRef` is spent by a save.
 * - `catalog.loadCountry {code, forceRefresh}` -> the country status. Runs for minutes; progress arrives as
 *   `catalog-progress` events (`code`, `phase`, `bytes_done`, `bytes_total`).
 *
 * There is no `fetch` fallback (Q3): when the engine is down the screens show that, they do not go around it.
 * Pure TSX, no native import. The engine's error codes (`ERR_PAGE_REF_EXPIRED` -110, `ERR_NET_UNAVAILABLE` -111,
 * `ERR_NET_REJECTED` -112, `ERR_BUSY` -108, `ERR_INVALID_REQUEST` -100) become a `NetError` the screens already know
 * how to show through `report(e, { say: sayFor(e) })`.
 */
import { onEngineEvent } from "./engineOps";
import { wakeFacebookPoller } from "./facebookPoller";
import { callScraperWorker } from "./rulSidecars";

/** Codes match `failure()` in core.ts: invalid_request is the person's to fix, the rest is retried. */
export type NetErrorCode = "invalid_request" | "unavailable" | "internal";

/** A failed NET-1 call. `message` is for logs (never holds a token); `userMessage` is the Vietnamese sentence for the person. */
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

const ERR_INVALID_REQUEST = -100;
const ERR_UNSUPPORTED_OP = -104;
const ERR_BUSY = -108;
const ERR_PAGE_REF_EXPIRED = -110;
const ERR_NET_UNAVAILABLE = -111;
const ERR_NET_REJECTED = -112;

const ENGINE_DOWN = "Dịch vụ nền của RustSale chưa sẵn sàng. Thử lại sau ít giây, hoặc khởi động lại trong Cài đặt.";
const NET_DOWN = "Không kết nối được tới máy chủ. Kiểm tra mạng rồi thử lại.";
const PAGE_REF_EXPIRED = "Phiên chọn Page đã hết hạn. Tải lại danh sách Page.";

/** A sentence the engine wrote for the person (it names no token): kept when it is short and plain text. */
function engineSentence(e: unknown): string | null {
  const m = e instanceof Error ? e.message.trim() : "";
  return m !== "" && m.length <= 300 && !m.includes("\n") ? m : null;
}

/** Sorts a failed engine call into a `NetError`. Anything already a `NetError` is returned as is. */
export function toNetError(e: unknown): NetError {
  if (e instanceof NetError) return e;
  const code = (e as { code?: unknown } | null)?.code;
  switch (code) {
    case ERR_PAGE_REF_EXPIRED:
      return new NetError("invalid_request", "page ref expired", PAGE_REF_EXPIRED);
    case ERR_NET_REJECTED:
      return new NetError("invalid_request", "rejected by the network guard or by Meta", engineSentence(e) ?? "Yêu cầu bị từ chối. Kiểm tra lại token rồi thử lại.");
    case ERR_BUSY:
      return new NetError("invalid_request", "busy", engineSentence(e) ?? "Quốc gia này đang được tải.");
    case ERR_INVALID_REQUEST:
      return new NetError("invalid_request", "invalid arguments", "Dữ liệu chưa hợp lệ. Kiểm tra lại các ô đã nhập rồi thử lại.");
    case ERR_NET_UNAVAILABLE:
      return new NetError("unavailable", "network unavailable", engineSentence(e) ?? NET_DOWN);
    case ERR_UNSUPPORTED_OP:
      return new NetError("internal", "engine does not know this op", "Dịch vụ nền là bản cũ chưa hỗ trợ thao tác này. Hãy cập nhật RustSale.");
    case "WORKER_DEAD":
    case "WORKER_EXITED":
    case "WORKER_CLOSED":
    case "STDIN_FULL":
    case "TIMEOUT":
      return new NetError("unavailable", `engine call failed (${String(code)})`, ENGINE_DOWN);
    default:
      return new NetError("internal", "unexpected engine reply", "Có lỗi khi xử lý. Thử lại nhé.");
  }
}

/** One Page the token grants. `pageRef` stands for its access token, which never reaches TSX. */
export interface DiscoveredPage {
  id: string;
  name: string;
  category: string | null;
  avatarUrl: string | null;
  permissions: string[];
  pageRef: string;
}

export interface DiscoverResult {
  pages: DiscoveredPage[];
  /** A sentence to show the person next to the Pages, or null. */
  notice: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function optString(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function parsePage(v: unknown): DiscoveredPage | null {
  if (!isRecord(v)) return null;
  const id = optString(v.id);
  const pageRef = optString(v.pageRef);
  if (id === null || pageRef === null) return null;
  return {
    id,
    name: optString(v.name) ?? id,
    category: optString(v.category),
    avatarUrl: optString(v.avatarUrl),
    permissions: Array.isArray(v.permissions) ? v.permissions.filter((p): p is string => typeof p === "string") : [],
    pageRef,
  };
}

/** Lists the Pages a user token (or a Page token) grants, over `facebook.discoverPages`. */
export async function discoverPagesChecked(token: string): Promise<DiscoverResult> {
  const clean = token.trim();
  if (clean === "") throw new NetError("invalid_request", "token is empty", "Cần nhập access token.");
  let raw: unknown;
  try {
    raw = await callScraperWorker("facebook.discoverPages", { token: clean });
  } catch (e) {
    throw toNetError(e);
  }
  if (!isRecord(raw) || !Array.isArray(raw.pages)) throw toNetError(null);
  const pages = raw.pages.map(parsePage).filter((p): p is DiscoveredPage => p !== null);
  return { pages, notice: optString(raw.notice) };
}

/** Saves one discovered Page over `facebook.saveAccount`: the engine checks it with Meta and stores it. Spends the `pageRef`. */
export async function saveDiscoveredPage(page: Pick<DiscoveredPage, "pageRef" | "name" | "avatarUrl">): Promise<void> {
  const args: Record<string, unknown> = { pageRef: page.pageRef };
  if (page.name.trim() !== "") args.pageName = page.name.trim();
  if (page.avatarUrl !== null) args.avatarUrl = page.avatarUrl;
  let raw: unknown;
  try {
    raw = await callScraperWorker("facebook.saveAccount", args);
  } catch (e) {
    throw toNetError(e);
  }
  if (!isRecord(raw) || raw.ok !== true) throw toNetError(null);
  wakeFacebookPoller();
}

/**
 * The manual form (Page ID + Page access token): the engine takes no raw Page token for a save, so the token goes
 * through `facebook.discoverPages` (it also accepts a Page token) and the entry whose id is `pageId` is saved.
 */
export async function saveManualAccount(input: { pageId: string; pageName: string; accessToken: string }): Promise<void> {
  const wanted = input.pageId.trim();
  const found = await discoverPagesChecked(input.accessToken);
  const page = found.pages.find((p) => p.id === wanted);
  if (page === undefined) {
    throw new NetError("invalid_request", "token does not grant the page", "Token này không thuộc Page ID đã nhập. Kiểm tra lại Page ID và token.");
  }
  await saveDiscoveredPage({ pageRef: page.pageRef, name: input.pageName.trim() || page.name, avatarUrl: page.avatarUrl });
}

/** Longest wait for one country download: two archives of up to 128 MiB each. */
export const COUNTRY_LOAD_TIMEOUT_MS = 15 * 60 * 1000;

/** Downloads and imports a country's administrative data over `catalog.loadCountry`. Resolves the country status. */
export async function loadCountryStatus(code: string, forceRefresh: boolean): Promise<unknown> {
  let raw: unknown;
  try {
    raw = await callScraperWorker("catalog.loadCountry", { code, forceRefresh }, { timeoutMs: COUNTRY_LOAD_TIMEOUT_MS });
  } catch (e) {
    throw toNetError(e);
  }
  if (!isRecord(raw)) throw toNetError(null);
  return raw;
}

/** One `catalog-progress` event, camelCased. `bytesTotal` is null while the size is unknown. */
export interface CountryProgress {
  code: string;
  phase: string;
  bytesDone: number;
  bytesTotal: number | null;
}

/** Parses the payload of a `catalog-progress` event; `null` when it is not one. */
export function parseCountryProgress(data: unknown): CountryProgress | null {
  if (!isRecord(data)) return null;
  const code = optString(data.code);
  const phase = optString(data.phase);
  if (code === null || phase === null) return null;
  const done = typeof data.bytes_done === "number" && Number.isFinite(data.bytes_done) ? data.bytes_done : 0;
  const total = typeof data.bytes_total === "number" && Number.isFinite(data.bytes_total) ? data.bytes_total : null;
  return { code, phase, bytesDone: done, bytesTotal: total };
}

/** Listens to the progress of country downloads; the returned function stops listening. */
export function onCountryProgress(handler: (p: CountryProgress) => void): () => void {
  return onEngineEvent((name, data) => {
    if (name !== "catalog-progress") return;
    const p = parseCountryProgress(data);
    if (p !== null) handler(p);
  });
}

/** "Đang tải · 12.5 / 96 MB" from a `catalog-progress` event; the size is left out while it is unknown. */
export function progressText(p: CountryProgress | null): string {
  if (p === null) return "";
  const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
  const phase = p.phase === "" ? "Đang tải" : `Đang tải · ${p.phase}`;
  return p.bytesTotal !== null && p.bytesTotal > 0 ? `${phase} · ${mb(p.bytesDone)} / ${mb(p.bytesTotal)} MB` : `${phase} · ${mb(p.bytesDone)} MB`;
}
