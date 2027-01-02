/**
 * RS-V4 P2 W1-wire (#171) + Engine Cut-over (#190a): connects the Rul worker pool (#166) and the
 * `rsale-wa-worker` sidecar bridge (`engineBridge.ts`) directly to `coreRoute.ts`.
 *
 * `startCore()` calls `connectWorker()` once. It starts the pool, opens the app database, probes which
 * Rul op groups the worker binary has, merges the 39 `ENGINE_BRIDGE_KEYS` backed by `EngineClient`, and
 * registers a `RulPort` on `coreRoute.ts` with no `rulPort.ts` / `RulCore.load` fallback.
 */
import type { RulPort } from "./coreRoute";
import { clearWired, registerRulPort, routeToPort } from "./coreRoute";
import { CoreError, asCoreError } from "./coreError";
import {
  ENGINE_BRIDGE_KEYS,
  ZALO_WORKER_KEYS,
  cachedChannelForOutbox,
  clearChannelRoutingCache,
  engineHandlers,
  rememberDirectChatAccounts,
  rememberInboxChannels,
  rememberTimelineMessages,
  type OutboxChannelResolver,
} from "./engineBridge";
import { type EngineCall, callEngine } from "./engineOps";
import type { ZaloWorkerCall } from "./zaloOps";
import { MEDIA_BRIDGE_KEYS, mediaHandlers } from "./mediaBridge";
import { type CrmHandler as RulHandler, type CrmWorker, crmHandlers } from "./crmWorker";
import { CAMPAIGN_KEYS, campaignHandlers } from "./campaignsWorker";
import { CONV_LIST_KEYS, convListHandlers } from "./convListWorker";
import { CONV_ACCOUNT_KEYS, CONV_INBOX_KEYS, CONV_LINK_KEYS, CONV_PIN_KEYS, CONV_TIMELINE_KEYS, CONV_WRITE_KEYS, convHandlers } from "./convWorker";
import { FACEBOOK_KEYS, facebookHandlers } from "./facebookWorker";
import { QUICK_KEYS, quickHandlers } from "./quickWorker";
import { SCRAPER_CATALOG_KEYS, SCRAPER_JOB_KEYS, SCRAPER_KEYS, scraperHandlers } from "./scraperWorker";
import { TEMPLATE_KEYS, templateHandlers } from "./templatesWorker";
import { NETWORK_KEYS, networkHandlers } from "./networkWorker";
import {
  SETTINGS_AUTOSTART_KEYS,
  SETTINGS_KEYS,
  SETTINGS_SHELL_KEYS,
  settingsHandlers,
  settingsShellHandlers,
} from "./settingsWorker";
import { SETTINGS_STORAGE_KEYS, storageHandlers } from "./storageOps";
import type { DesktopDaemonCall } from "./daemon";
import { AI_KEYS, aiHandlers } from "./aiWorker";
import { WorkerError } from "../worker/errors";
import { type WorkerCore, startWorkerCore, stopWorkerCore } from "../worker/core";
import type { DbRef } from "../worker/pool";

/**
 * The app database, relative to the worker's working directory (`process.dataDir` or per-user
 * `<baseDataDir>/users/<user_id>`).
 */
export const WORKER_DB_PATH = "rsale.db";

/**
 * The administrative catalog database, relative to the worker's data dir (`rul-core-db.md` §15).
 * Opened as a second `DbRef` on the same pool (no SQLite `ATTACH`), matching v3 `administrative-catalog/catalog.db`.
 */
export const CATALOG_DB_PATH = "administrative-catalog/catalog.db";

/** Answered by ops that already exist in v4/main (`leads.*`, #133 A1). */
export const LEADS_KEYS: readonly string[] = [
  "Leads.page",
  "Leads.details",
  "Leads.add",
  "Leads.updateStatus",
  "Leads.owners",
];

/** Answered by the CRM ops of #207 (`leadsMore.*`, `deals.*`, `categories.*`); wired only when the binary has them. */
export const CRM_KEYS: readonly string[] = [
  "LeadsMore.update",
  "LeadsMore.delete",
  "LeadsMore.addActivity",
  "LeadsMore.recentActivities",
  "Deals.updateStage",
  "Deals.create",
  "Deals.delete",
  "Categories.forLead",
  "Categories.create",
  "Categories.delete",
  "Categories.addLeads",
  "Categories.removeLeads",
  // The cursor pages the three screens read (`crmPages.ts`); the all-rows commands have no worker op by design.
  "LeadsMore.listPage",
  "LeadsMore.activitiesPage",
  "Deals.listPage",
  "Categories.listPage",
  "Categories.leadsPage",
  // The Outreach screens' pages (`outreach.ts`, `crmPages.ts`): the same binary answers `leadsMore.outreach*`.
  "LeadsMore.outreachPage",
  "LeadsMore.outreachIdsPage",
];

/** Answered by the batch ops of #216 (`leads.byIds`, `deals.page`); wired only when the binary has them. */
export const BATCH_KEYS: readonly string[] = ["Leads.byIds", "Deals.page"];

/** Answered by `dashboard.summary` of #227; its own group, so a binary without it still serves the pages. */
export const SUMMARY_KEYS: readonly string[] = ["Dashboard.summary"];

/** Answered by the batch A ops of W2-rul (#172): link writers, pins, direct-chat accounts. Each group has its own probe, so a binary with only some of them still serves those. */
export { CONV_ACCOUNT_KEYS, CONV_INBOX_KEYS, CONV_LINK_KEYS, CONV_PIN_KEYS };

/** Answered by batch B of W2-rul (#172): the three timelines and the read mark / delete writers, each with its own probe. */
export { CONV_TIMELINE_KEYS, CONV_WRITE_KEYS };

/** RS #426 (Track 3): pin/mute, mark unread, batch writers and shared media; its own probe, so a binary without them keeps the rest routed. */
export { CONV_LIST_KEYS };

/** Answered by the quick-template ops of W3-rul (#174); its own group (`quickWorker.ts`), probed by the list read. */
export { QUICK_KEYS };

/** Answered by the `templates.*` ops of W4-rul (#176 slice 1): templates, folders, email templates, SMTP accounts. One probe for the group. */
export { TEMPLATE_KEYS };

/** Answered by the `campaigns.*` ops of W4-rul (#176 slices 1-2): outreach templates, WhatsApp and unified campaigns. One probe for the group. */
export { CAMPAIGN_KEYS };

/** Answered by the group members and managed accounts ops of W3-rul slice 2 (#174); its own group (`networkWorker.ts`), probed by all three reads (none changes anything). */
export { NETWORK_KEYS };

/** Answered by the `settings.*` ops of W5 (#179): currency and language, probed by `settings.currency`. #184 adds the shell group (notifications/tray, probed by `settings.tray`) and the always-on autostart pair. */
export { SETTINGS_AUTOSTART_KEYS, SETTINGS_KEYS, SETTINGS_SHELL_KEYS, SETTINGS_STORAGE_KEYS };

/** Answered by the `ai.*` ops of W5 (#179): proposals, edit/review, lead evidence context. Probed by `ai.proposals`. */
export { AI_KEYS };

/** Answered by the `facebook.*` ops of W6-rul (#180): accounts, scheduled posts, comment automations, logs, page health. One probe for the group; the network ops (`saveAccount`, `discoverPages`) are never in it. */
export { FACEBOOK_KEYS };

/** Answered by the scraper data-side ops of W7 (#181): jobs on `rsale.db` (`SCRAPER_JOB_KEYS`) and catalog/presets on `administrative-catalog/catalog.db` (`SCRAPER_CATALOG_KEYS`). */
export { SCRAPER_CATALOG_KEYS, SCRAPER_JOB_KEYS, SCRAPER_KEYS };

/** Answered directly by `rsale-wa-worker` and `rsale-zalo-worker` (`engineBridge.ts`, 40 ops). */
export { ENGINE_BRIDGE_KEYS, ZALO_WORKER_KEYS };

/** The worker answers an op it does not have with protocol error -104 (`WORKER_PROTOCOL.md` §6). */
const UNSUPPORTED_OP = -104;

export { CoreError, asCoreError };

/** The `CrmWorker` of `crmHandlers`, on one open database: it adds the logical handle `h` to every call. */
export function dbWorker(pool: { call(op: string, args?: Record<string, unknown>): Promise<unknown> }, h: number): CrmWorker {
  return { call: (op, args) => pool.call(op, { ...args, h }) };
}

/** Handlers whose failures are thrown as `CoreError`, which the screens already know how to show. */
export function guarded(handlers: Readonly<Record<string, RulHandler>>, keys: readonly string[]): Record<string, RulHandler> {
  const out: Record<string, RulHandler> = {};
  for (const key of keys) {
    const handler = handlers[key];
    if (handler === undefined) throw new Error(`${key} has no CRM handler`);
    out[key] = async (args) => {
      try {
        return await handler(args);
      } catch (e) {
        throw asCoreError(e);
      }
    };
  }
  return out;
}

/** A port over `handlers`; a key without a handler throws instead of falling back silently. */
export function portOver(handlers: Readonly<Record<string, RulHandler>>): RulPort {
  return {
    async call(module, command, args) {
      const handler = handlers[`${module}.${command}`];
      if (handler === undefined) throw new Error(`${module}.${command} has no worker handler`);
      return handler(args);
    },
  };
}

export interface WireDeps {
  start?: () => Promise<WorkerCore>;
  stop?: () => Promise<void>;
  engineCall?: EngineCall;
  zaloCall?: ZaloWorkerCall;
  /** Optional daemon caller override for `storage.*` ops (defaults to `callDesktopDaemon`, which respects `useDesktopDaemonCaller`). */
  daemonCall?: DesktopDaemonCall;
  /** The folder the attachment and QR spools live under (`importDataDir()`); without it the media commands stay unwired. */
  dataDir?: () => Promise<string>;
  /** Optional working directory for `rsale-rul-worker` (`RS #740` per-user workspace). */
  cwd?: string;
}

export interface Wired {
  /** The commands now answered by the worker pool and `EngineClient`. Empty when the worker did not start. */
  keys: string[];
  /** Why a worker op group was not wired (for diagnostics, never shown to the person). */
  notes: string[];
}

let wired: Promise<Wired> | null = null;
let enabled = false;

/**
 * Turns the worker + engine runtime on for this process. Only the real entry (`App.tsx`) calls it, so tests
 * and the screenshot rig (which mount screens themselves) never spawn a child process unless opted in.
 */
export function enableWorker(on: boolean = true): void {
  enabled = on;
}

/** Whether the worker + engine runtime has been enabled for this process. */
export function isWorkerEnabled(): boolean {
  return enabled;
}

/**
 * `null` when the worker has `op`. With `expectedError`, the application error with exactly that message (the probe
 * id that does not exist) also proves the op exists. Any other error counts as missing: an unsupported op, a dead
 * worker, and also `database is locked` or `no such table`, which say nothing about the op.
 */
async function supportsOn(
  pool: { call(op: string, args?: Record<string, unknown>): Promise<unknown> },
  h: number,
  op: string,
  args: Record<string, unknown>,
  expectedError: string | null = null,
): Promise<string | null> {
  try {
    await pool.call(op, { ...args, h });
    return null;
  } catch (e) {
    if (expectedError !== null && e instanceof WorkerError && e.code === "APP_ERROR" && e.message === expectedError) return null;
    if (e instanceof WorkerError) return e.code === UNSUPPORTED_OP ? `${op}: unsupported op` : `${op}: ${String(e.code)} ${e.message}`;
    return `${op}: ${String(e)}`;
  }
}

async function supports(core: WorkerCore, op: string, args: Record<string, unknown>, expectedError: string | null = null): Promise<string | null> {
  return supportsOn(core.pool, core.db.h, op, args, expectedError);
}

async function connect(deps: WireDeps): Promise<Wired> {
  const start =
    deps.start ??
    (() =>
      startWorkerCore({
        dbPath: WORKER_DB_PATH,
        ...(deps.cwd !== undefined ? { pool: { cwd: deps.cwd } } : {}),
      }));
  const stop = deps.stop ?? stopWorkerCore;
  let core: WorkerCore;
  try {
    core = await start();
  } catch (e) {
    return { keys: [], notes: [`worker did not start: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const notes: string[] = [];
  // A read of the leads table proves the binary, the database path and the schema agree before anything is routed.
  const leadsNote = await supports(core, "leads.owners", {});
  if (leadsNote !== null) {
    await stop().catch(() => undefined);
    return { keys: [], notes: [`leads left on the native core: ${leadsNote}`] };
  }
  const crmNote = await supports(core, "categories.list", { limit: 1 });
  const keys = crmNote === null ? [...LEADS_KEYS, ...CRM_KEYS] : [...LEADS_KEYS];
  if (crmNote !== null) notes.push(`LeadsMore, Deals and Categories left on the native core: ${crmNote}`);
  if (crmNote === null) {
    // Two probes, one per op: both must answer, or the screens page from the legacy list instead (`crmPages.ts`).
    const batchNote = (await supports(core, "deals.page", { limit: 1 })) ?? (await supports(core, "leads.byIds", { ids: [] }));
    if (batchNote === null) keys.push(...BATCH_KEYS);
    else notes.push(`Leads.byIds and Deals.page left on the native core: ${batchNote}`);
  }
  if (crmNote === null) {
    const summaryNote = await supports(core, "dashboard.summary", {});
    if (summaryNote === null) keys.push(...SUMMARY_KEYS);
    else notes.push(`Dashboard.summary left on the native core: ${summaryNote}`);
  }
  // W2 (#173). Each group is probed by an op that changes nothing: the link writers fail their existence check
  // (`identity 0 not found`) before they write, which is an application error and proves the op is there.
  const convProbes: [readonly string[], string, string, Record<string, unknown>, string | null][] = [
    [CONV_ACCOUNT_KEYS, "Direct-chat accounts", "conversations.directChatAccounts", {}, null],
    [CONV_INBOX_KEYS, "Inbox", "conversations.inboxPage", { limit: 1 }, null],
    [CONV_PIN_KEYS, "Message pins", "conversationActions.pinnedMessages", { conversationId: 0 }, null],
    [CONV_LINK_KEYS, "Conversation links", "conversationActions.linkIdentity", { identityId: 0, leadId: 0 }, "identity 0 not found"],
    // W3 (#175): the list read changes nothing; `limit: 1` keeps the probe reply small.
    [QUICK_KEYS, "Quick templates", "conversationActions.quickTemplates", { limit: 1 }, null],
    // Batch B (#172): conversation 0 has no messages, so the timeline read is an empty page; `markRead` with nothing given changes nothing.
    [CONV_TIMELINE_KEYS, "Timelines", "conversations.timeline", { conversationId: 0, limit: 1 }, null],
    [CONV_WRITE_KEYS, "Read marks and deletes", "conversations.markRead", {}, null],
    // RS #426: an empty `sharedMedia` read (no conversation given) changes nothing; `-104` leaves pin/mute/batch/shared media off.
    [CONV_LIST_KEYS, "Conversation list ops", "conversationActions.sharedMedia", { conversationIds: [], kind: "media", limit: 1 }, null],
  ];
  // W4-tsx-a (#177): the `templates.*` group, probed by a read of one row (it changes nothing).
  convProbes.push([TEMPLATE_KEYS, "Templates", "templates.folders", { limit: 1 }, null]);
  // W4-tsx-b (#178): the `campaigns.*` group, probed by a read of one unified campaign.
  convProbes.push([CAMPAIGN_KEYS, "Campaigns", "campaigns.unifiedCampaigns", { limit: 1 }, null]);
  // W5-tsx (#179): `settings.*` and `ai.*` are probed separately with read-only calls, so either slice can land independently.
  convProbes.push(
    [SETTINGS_KEYS, "Settings", "settings.currency", {}, null],
    [AI_KEYS, "AI approval", "ai.proposals", { limit: 1 }, null],
    // #184 (NSH-1): the 5 shell ops of #303 are probed by the read `settings.tray`, apart from currency/language,
    // so a binary without them keeps those 5 commands on the native core.
    [SETTINGS_SHELL_KEYS, "Settings shell", "settings.tray", {}, null],
  );
  // W6-tsx (#180): the `facebook.*` group, probed by a read of one account row (it changes nothing). `-104` leaves it native.
  convProbes.push([FACEBOOK_KEYS, "Facebook", "facebook.accounts", { limit: 1 }, null]);
  // W7-tsx (#181): scraper job commands on `rsale.db`, probed with a one-row read (`resultsPage`/`planGrid` stay on engine).
  convProbes.push([SCRAPER_JOB_KEYS, "Scraper jobs", "googleMaps.listJobs", { limit: 1 }, null]);
  for (const [group, label, op, args, expectedError] of convProbes) {
    const note = await supports(core, op, args, expectedError);
    if (note === null) keys.push(...group);
    else notes.push(`${label} left on the native core: ${note}`);
  }
  // W3 slice 2 (#175): three read ops; `groupMembers` of conversation 0 is `[]`.
  const networkNote =
    (await supports(core, "conversationNetwork.groupMembers", { conversationId: 0 })) ??
    (await supports(core, "conversationNetwork.whatsappAccounts", {})) ??
    (await supports(core, "zalo.accounts", {}));
  if (networkNote === null) keys.push(...NETWORK_KEYS);
  else notes.push(`Group members and managed accounts left on the native core: ${networkNote}`);
  // W7-tsx (#181): administrative catalog lives in a second SQLite file (`administrative-catalog/catalog.db`,
  // `rul-core-db.md` §15), never ATTACHed to `rsale.db`. Open a second `DbRef` and probe on its handle;
  // any open/schema/op failure leaves only `SCRAPER_CATALOG_KEYS` native and releases the handle.
  let catalogDb: DbRef | null = null;
  if (typeof core.pool.openDb === "function") {
    try {
      catalogDb = await core.pool.openDb(CATALOG_DB_PATH);
    } catch (e) {
      notes.push(`Scraper catalog left on the native core: open ${CATALOG_DB_PATH}: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    notes.push(`Scraper catalog left on the native core: pool.openDb unavailable`);
  }
  if (catalogDb !== null) {
    const catalogNote = await supportsOn(core.pool, catalogDb.h, "googleMapsMore.countryStatus", { country_code: "VN" });
    if (catalogNote === null) {
      keys.push(...SCRAPER_CATALOG_KEYS);
    } else {
      notes.push(`Scraper catalog left on the native core: ${catalogNote}`);
      if (typeof core.pool.closeDb === "function") {
        await core.pool.closeDb(catalogDb).catch(() => undefined);
      }
      catalogDb = null;
    }
  }
  // The OS login item has no worker op behind it (`gapShims.ts`): always on, nothing to probe.
  keys.push(...SETTINGS_AUTOSTART_KEYS);
  const worker = dbWorker(core.pool, core.db.h);
  const catalogWorker = catalogDb !== null ? dbWorker(core.pool, catalogDb.h) : worker;
  const staticWorker: CrmWorker = { call: (op, args) => core.pool.call(op, args) };
  const workerHandlers = guarded(
    {
      ...crmHandlers(worker),
      ...convHandlers(worker),
      ...convListHandlers(worker),
      ...quickHandlers(worker),
      ...templateHandlers(worker),
      ...campaignHandlers(worker),
      ...networkHandlers(worker),
      ...settingsHandlers(worker),
      ...settingsShellHandlers(worker),
      ...aiHandlers(worker),
      ...facebookHandlers(worker),
      ...scraperHandlers(worker, catalogWorker, staticWorker),
    },
    keys,
  );
  const resolveOutboxChannel: OutboxChannelResolver = async (lookup) => {
    if (typeof lookup.channelAccountId === "number" && lookup.channelAccountId > 0) {
      const accounts = await worker.call("conversations.directChatAccounts", {}).catch(() => null);
      if (Array.isArray(accounts)) {
        rememberDirectChatAccounts(accounts);
        const hit = cachedChannelForOutbox(lookup);
        if (hit !== null) return hit;
      }
    }
    const targetConvId =
      (typeof lookup.conversationId === "number" && lookup.conversationId > 0 ? lookup.conversationId : null) ??
      (lookup.targetConversationIds?.find((id) => id > 0) ?? null);
    if (targetConvId !== null) {
      const top = await worker.call("conversations.inboxTop", { limit: 200 }).catch(() => null);
      const topItems = top !== null && typeof top === "object" ? (top as { items?: unknown }).items : null;
      if (Array.isArray(topItems)) {
        rememberInboxChannels(topItems);
        const hit = cachedChannelForOutbox(lookup);
        if (hit !== null) return hit;
      }
      const tl = await worker.call("conversations.timeline", { conversationId: targetConvId, limit: 1 }).catch(() => null);
      if (tl !== null) {
        rememberTimelineMessages(tl);
        const hit = cachedChannelForOutbox(lookup);
        if (hit !== null) return hit;
      }
    }
    return null;
  };
  const handlers: Record<string, RulHandler> = {
    ...workerHandlers,
    ...storageHandlers(deps.daemonCall),
    ...engineHandlers(deps.engineCall ?? callEngine, {
      zaloCall: deps.zaloCall,
      resolveOutboxChannel,
      groupMembersCall: (conversationId) => worker.call("conversationNetwork.groupMembers", { conversationId }),
    }),
    ...(deps.dataDir !== undefined ? mediaHandlers(deps.dataDir) : {}),
  };
  const allKeys = [
    ...keys,
    ...SETTINGS_STORAGE_KEYS,
    ...ENGINE_BRIDGE_KEYS,
    ...(deps.dataDir !== undefined ? MEDIA_BRIDGE_KEYS : []),
  ];
  registerRulPort(portOver(handlers));
  routeToPort(allKeys);
  return { keys: allKeys, notes };
}

/**
 * Starts the worker and wires the W1 commands, once. Never throws; the answer says what the worker took over.
 * Answers an empty `Wired` (and starts nothing) until `enableWorker()` was called.
 */
export function connectWorker(deps: WireDeps = {}): Promise<Wired> {
  if (!enabled) return Promise.resolve({ keys: [], notes: ["worker not enabled"] });
  if (wired === null) wired = connect(deps);
  return wired;
}

/** Stops the worker and sends every command back to the native core (a new `connectWorker` starts again). */
export async function disconnectWorker(deps: WireDeps = {}): Promise<void> {
  const was = wired;
  wired = null;
  clearWired();
  clearChannelRoutingCache();
  registerRulPort(null);
  if (was !== null) await was.catch(() => undefined);
  await (deps.stop ?? stopWorkerCore)().catch(() => undefined);
}
