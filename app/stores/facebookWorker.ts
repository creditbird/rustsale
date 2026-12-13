/**
 * RS-V4 P2 W6-tsx (#180, first part): the data side of the Facebook hub on `facebook.*` worker ops.
 *
 * `FacebookHubScreen` and `SettingsScreen` call `Facebook.*` through `coreBridge.ts`. This file answers 12 of its
 * commands with the legacy positional arguments and answers (same pattern as `templatesWorker.ts`), so the screens do
 * not change. Records keep the core's snake_case names; the request records the screens build are already snake_case
 * (`stores/facebookHub.ts`), so each op takes their members as they are.
 *
 * The ops do not exist in the worker binary yet (W6-rul, #180 Toro). Until they do, the probe in `workerWire.ts`
 * gets `-104` and the whole group stays on the native core. When they land, only the op names and the member lists
 * below have to match `docs/v4/rul-core-db.md`.
 *
 * Not here (see `FACEBOOK_NATIVE_FALLBACK`): `Facebook.saveAccount` and `Facebook.discoverPages` (network, engine ops of
 * #232, `docs/v4/net1-move-to-engine.md`), `Facebook.syncConversations` (engine) and `Facebook.ingestWebhookEvents`
 * (unused, dropped by PR-A).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { PAGE, readAllPages, readPage } from "./pagedWorker";

/** The 12 commands the worker answers once its probe passes. */
export const FACEBOOK_KEYS: readonly string[] = [
  "Facebook.accounts",
  "Facebook.deleteAccount",
  "Facebook.schedulePost",
  "Facebook.publishPostNow",
  "Facebook.scheduledPosts",
  "Facebook.cancelScheduledPost",
  "Facebook.createCommentAutomation",
  "Facebook.commentAutomations",
  "Facebook.updateCommentAutomation",
  "Facebook.deleteCommentAutomation",
  "Facebook.commentLogs",
  "Facebook.pageHealth",
];

/** Commands of the module that stay on the native core. */
export const FACEBOOK_NATIVE_FALLBACK: readonly string[] = [
  "Facebook.saveAccount",
  "Facebook.discoverPages",
  "Facebook.syncConversations",
  "Facebook.ingestWebhookEvents",
];

const POST_MEMBERS = [
  "draft_group_id",
  "channel_account_id",
  "page_id",
  "post_type",
  "message",
  "link_url",
  "media_paths",
  "scheduled_publish_time",
] as const;
const RULE_MEMBERS = [
  "rule_name",
  "post_ids",
  "keywords",
  "match_mode",
  "auto_like",
  "public_reply_template",
  "private_reply_template",
  "is_enabled",
] as const;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The listed members of `v` that are set (`null` and `undefined` are "absent" to the worker). */
function pick(v: unknown, members: readonly string[]): Record<string, unknown> {
  const src = asObject(v);
  const out: Record<string, unknown> = {};
  for (const k of members) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  return out;
}

/** `{ page_id }` when the screen filters by Page; no member (all Pages) for `null`, `undefined` or an empty id. */
function pageFilter(pageId: unknown): Record<string, unknown> {
  return typeof pageId === "string" && pageId !== "" ? { page_id: pageId } : {};
}

/**
 * Normalizes a `facebook.accounts` row from the Rul worker's `snake_case` columns to the
 * `camelCase` `ManagedFacebookAccount` shape (`FacebookHubScreen.tsx` & `SettingsScreen.tsx`).
 * Rows that already use `camelCase` or carry no account fields (e.g. unit-test pagination stubs)
 * pass through unchanged.
 */
function normalizeFacebookAccount(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const r = raw as Record<string, unknown>;
  if (r.pageId !== undefined && r.channelAccountId !== undefined) return raw;
  if (r.page_id === undefined && r.channel_account_id === undefined) return raw;
  return {
    channelAccountId: r.channelAccountId ?? r.channel_account_id,
    pageId: r.pageId ?? r.page_id,
    pageName: r.pageName !== undefined ? r.pageName : (r.page_name ?? null),
    avatarUrl: r.avatarUrl !== undefined ? r.avatarUrl : (r.avatar_url ?? null),
    tokenStatus: r.tokenStatus ?? r.token_status ?? "invalid",
    grantedScopes: Array.isArray(r.grantedScopes)
      ? r.grantedScopes
      : Array.isArray(r.granted_scopes)
        ? r.granted_scopes
        : [],
    runtimeStatus: r.runtimeStatus ?? r.runtime_status ?? "disconnected",
    lastConnectedAt: r.lastConnectedAt !== undefined ? r.lastConnectedAt : (r.last_connected_at ?? null),
    lastError: r.lastError !== undefined ? r.lastError : (r.last_error ?? null),
    updatedAt: r.updatedAt ?? r.updated_at ?? "",
  };
}

export function facebookHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  const read = (op: string, base: Record<string, unknown> = {}) => readAllPages(call, op, base);
  return {
    "Facebook.accounts": async () => (await read("facebook.accounts")).map(normalizeFacebookAccount),
    "Facebook.deleteAccount": async ([pageId]) => {
      await call("facebook.deleteAccount", { page_id: pageId });
      return null;
    },
    "Facebook.schedulePost": ([request]) => call("facebook.schedulePost", pick(request, POST_MEMBERS)),
    "Facebook.publishPostNow": ([postId]) => call("facebook.publishPostNow", { id: postId }),
    "Facebook.scheduledPosts": ([pageId]) => read("facebook.scheduledPosts", pageFilter(pageId)),
    "Facebook.cancelScheduledPost": ([postId]) => call("facebook.cancelScheduledPost", { id: postId }),
    "Facebook.createCommentAutomation": ([request]) =>
      call("facebook.createCommentAutomation", { ...pick(request, ["channel_account_id", "page_id"]), ...pick(request, RULE_MEMBERS) }),
    "Facebook.commentAutomations": ([pageId]) => read("facebook.commentAutomations", pageFilter(pageId)),
    "Facebook.updateCommentAutomation": ([request]) =>
      call("facebook.updateCommentAutomation", { id: asObject(request).id, ...pick(request, RULE_MEMBERS) }),
    "Facebook.deleteCommentAutomation": ([ruleId]) => call("facebook.deleteCommentAutomation", { id: ruleId }),
    "Facebook.commentLogs": async ([pageId, limit]) => {
      const base = pageFilter(pageId);
      // No limit: v3 answers "the core's default"; the op keeps that default across the pages. With a limit, never more rows than asked.
      if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) return read("facebook.commentLogs", base);
      const cap = Math.floor(limit);
      const rows: unknown[] = [];
      while (rows.length < cap) {
        const size = Math.min(PAGE, cap - rows.length);
        const got = await readPage(call, "facebook.commentLogs", base, rows.length, size);
        rows.push(...got);
        if (got.length < size) break;
      }
      return rows;
    },
    "Facebook.pageHealth": ([pageId]) => call("facebook.pageHealth", { page_id: pageId }),
  };
}
