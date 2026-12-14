/**
 * RS-V4 #190a: pure-TSX bridge from the 39 domain commands of Engine Train 1 (#322) to `callEngine`
 * (`app/stores/engineOps.ts`).
 *
 * Pure TSX with zero native-module import: every command maps its legacy positional arguments
 * (matching `native/src/*`) onto the exact NDJSON op name and argument field casing verified against
 * `crates/rustsale-engine/src/` (`outbox_ops`, `zalo_ops`, `whatsapp_ops`, `scraper_ops`, `util_smtp_xlsx`).
 *
 * Engine numeric error codes (`-300..-327` `ConversationErrorCode`, `-100..-109` protocol codes) and
 * `WorkerError` transport failures are normalized to `CoreError` with the exact string codes screens expect.
 */
import { WorkerError } from "../worker/errors";
import { CoreError, asCoreError, isStateConflict, isTransientLock } from "./coreError";
import { type EngineCall, callEngine } from "./engineOps";

/** One bridged handler: legacy positional arguments in, engine reply out. */
export type EngineHandler = (args: unknown[]) => Promise<unknown>;

/** Generous timeout for slow network/browser/import ops (10 minutes). */
export const ENGINE_LONG_OP_TIMEOUT_MS = 10 * 60 * 1000;

/** Outbox & group member import ops (#174 / #175, `outbox_ops/mod.rs`). */
export const ENGINE_OUTBOX_KEYS: readonly string[] = [
  "ConversationActions.sendMessage",
  "ConversationActions.sendBatch",
  "ConversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage",
  "ConversationNetwork.importGroupMembers",
];

/** Zalo outreach, stickers, reactions, recall, group sync & sessions (#182 B2, `zalo_ops/`). */
export const ENGINE_ZALO_KEYS: readonly string[] = [
  "Campaigns.startZaloOutreach",
  "ConversationNetwork.searchStickers",
  "ConversationNetwork.stickerDetail",
  "ConversationNetwork.recallMessage",
  "ConversationNetwork.setReaction",
  "ConversationNetwork.deepScanGroupMembers",
  "ConversationNetwork.syncZaloGroupHistory",
  "Zalo.startQrLogin",
  "Zalo.deleteSession",
  "Zalo.verifySession",
  "Zalo.reconnect",
];

/** WhatsApp campaign start, QR login & disconnect (#182 B1, `whatsapp_ops/`). */
export const ENGINE_WHATSAPP_KEYS: readonly string[] = [
  "Campaigns.startWhatsappCampaign",
  "ConversationNetwork.startWhatsappQr",
  "ConversationNetwork.cancelWhatsappQr",
  "ConversationNetwork.whatsappQrImage",
  "ConversationNetwork.disconnectWhatsappAccount",
];

/** Google Maps scraper lifecycle, grid planning, results page & Nominatim bounds (#182 C, `scraper_ops/`). */
export const ENGINE_SCRAPER_KEYS: readonly string[] = [
  "GoogleMaps.runtimeStatus",
  "GoogleMaps.createJob",
  "GoogleMaps.pauseJob",
  "GoogleMaps.resumeJob",
  "GoogleMaps.cancelJob",
  "GoogleMaps.resultsPage",
  "GoogleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment",
  "GoogleMapsMore.planGrid",
  "GoogleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox",
];

/** SMTP test & email outreach (#182 A, `util_smtp_xlsx/smtp.rs`). */
export const ENGINE_SMTP_KEYS: readonly string[] = [
  "Templates.testSmtpConnection",
  "Campaigns.sendEmailOutreach",
];

/** Lead CSV/Excel inspect, execute & staged file discard (#182 A, `util_smtp_xlsx/import.rs`). */
export const ENGINE_IMPORT_KEYS: readonly string[] = [
  "ImportLeads.inspectFile",
  "ImportLeads.execute",
  "ImportLeads.discardFile",
];

/** Hardware fingerprint utility (#182 A, `util_smtp_xlsx/hardware.rs`). */
export const ENGINE_UTIL_KEYS: readonly string[] = [
  "Util.hardwareId",
];

/** All 39 engine-backed `Module.command` keys covered by Engine Train 1 (#322). */
export const ENGINE_BRIDGE_KEYS: readonly string[] = [
  ...ENGINE_OUTBOX_KEYS,
  ...ENGINE_ZALO_KEYS,
  ...ENGINE_WHATSAPP_KEYS,
  ...ENGINE_SCRAPER_KEYS,
  ...ENGINE_SMTP_KEYS,
  ...ENGINE_IMPORT_KEYS,
  ...ENGINE_UTIL_KEYS,
];

/** Map from `Module.command` to the exact `rustsale-engine` NDJSON op name. */
export const ENGINE_BRIDGE_OPS: Readonly<Record<string, string>> = {
  // Outbox (5)
  "ConversationActions.sendMessage": "conversationActions.sendMessage",
  "ConversationActions.sendBatch": "conversationActions.sendBatch",
  "ConversationNetwork.startDirect": "conversationNetwork.startDirect",
  "ConversationNetwork.forwardMessage": "conversationNetwork.forwardMessage",
  "ConversationNetwork.importGroupMembers": "conversationNetwork.importGroupMembers",
  // Zalo (11)
  "Campaigns.startZaloOutreach": "campaigns.startZaloOutreach",
  "ConversationNetwork.searchStickers": "conversationNetwork.searchStickers",
  "ConversationNetwork.stickerDetail": "conversationNetwork.stickerDetail",
  "ConversationNetwork.recallMessage": "conversationNetwork.recallMessage",
  "ConversationNetwork.setReaction": "conversationNetwork.setReaction",
  "ConversationNetwork.deepScanGroupMembers": "conversationNetwork.deepScanGroupMembers",
  "ConversationNetwork.syncZaloGroupHistory": "conversationNetwork.syncZaloGroupHistory",
  "Zalo.startQrLogin": "zalo.startQrLogin",
  "Zalo.deleteSession": "zalo.deleteSession",
  "Zalo.verifySession": "zalo.verifySession",
  "Zalo.reconnect": "zalo.reconnect",
  // WhatsApp (5)
  "Campaigns.startWhatsappCampaign": "campaigns.startWhatsappCampaign",
  "ConversationNetwork.startWhatsappQr": "conversationNetwork.startWhatsappQr",
  "ConversationNetwork.cancelWhatsappQr": "conversationNetwork.cancelWhatsappQr",
  "ConversationNetwork.whatsappQrImage": "conversationNetwork.whatsappQrImage",
  "ConversationNetwork.disconnectWhatsappAccount": "conversationNetwork.disconnectWhatsappAccount",
  // Scraper (12)
  "GoogleMaps.runtimeStatus": "googleMaps.runtimeStatus",
  "GoogleMaps.createJob": "googleMaps.createJob",
  "GoogleMaps.pauseJob": "googleMaps.pauseJob",
  "GoogleMaps.resumeJob": "googleMaps.resumeJob",
  "GoogleMaps.cancelJob": "googleMaps.cancelJob",
  "GoogleMaps.resultsPage": "googleMaps.resultsPage",
  "GoogleMapsMore.prepareRuntime": "googleMapsMore.prepareRuntime",
  "GoogleMapsMore.retryFailedUnits": "googleMapsMore.retryFailedUnits",
  "GoogleMapsMore.retryEmailEnrichment": "googleMapsMore.retryEmailEnrichment",
  "GoogleMapsMore.planGrid": "googleMapsMore.planGrid",
  "GoogleMapsMore.resolveBounds": "googleMapsMore.resolveBounds",
  "GoogleMapsMore.geocodeBbox": "googleMapsMore.geocodeBbox",
  // SMTP (2)
  "Templates.testSmtpConnection": "templates.testSmtpConnection",
  "Campaigns.sendEmailOutreach": "campaigns.sendEmailOutreach",
  // Import (3)
  "ImportLeads.inspectFile": "importLeads.inspectFile",
  "ImportLeads.execute": "importLeads.execute",
  "ImportLeads.discardFile": "importLeads.discardFile",
  // Util (1)
  "Util.hardwareId": "util.hardwareId",
};

/**
 * Engine numeric `ConversationErrorCode` mapping (`outbox_ops/errors.rs`: `-300 - enum_index`)
 * back to the stable v3 snake_case code strings that screens check in `report(e, { say })`.
 */
const CONVERSATION_ERROR_CODES: Readonly<Record<number, string>> = {
  [-300]: "capability_denied",
  [-301]: "account_disconnected",
  [-302]: "stage_expired",
  [-303]: "stage_already_claimed",
  [-304]: "file_too_large",
  [-305]: "unsupported_media",
  [-306]: "quote_not_ready",
  [-307]: "provider_auth",
  [-308]: "provider_rate_limited",
  [-309]: "delivery_unknown",
  [-310]: "recall_not_allowed",
  [-311]: "invalid_request",
  [-312]: "not_found",
  [-313]: "media_metadata_unavailable",
  [-314]: "provider_failure",
  [-315]: "reaction_not_supported",
  [-316]: "reaction_removal_not_verified",
  [-317]: "reaction_delivery_unknown",
  [-318]: "forward_not_supported",
  [-319]: "forward_source_missing_provider_ids",
  [-320]: "forward_target_account_mismatch",
  [-321]: "forward_target_limit_exceeded",
  [-322]: "forward_delivery_unknown",
  [-323]: "template_limit_exceeded",
  [-324]: "template_shortcut_conflict",
  [-325]: "invalid_mention_range",
  [-326]: "mention_participant_not_found",
  [-327]: "mention_direct_conversation_unsupported",
};

/** The string codes `ConversationErrorCode::as_str()` can put before the message of an engine domain error. */
const KNOWN_CONVERSATION_CODES: ReadonlySet<string> = new Set(Object.values(CONVERSATION_ERROR_CODES));

/** `<known_snake_case_code>: <message>`, the text of an engine domain error (`zalo_ops/handlers.rs` `map_conv_error`). */
const CODE_PREFIX = /^([a-z][a-z0-9_]*): ([\s\S]*)$/u;

/**
 * Maps a `WorkerError` from `rustsale-engine` to a `CoreError` with the native string code.
 * Numeric codes (`-300..-327`, `-100..-109`) map by table. A domain error carries its code as a text prefix
 * (`account_disconnected: ...`): when the prefix is a known conversation code it becomes `CoreError.code`, so the
 * screen offers the right retry instead of a generic failure. An unknown prefix is left in the message.
 */
export function mapEngineError(e: unknown): unknown {
  if (e instanceof CoreError) return e;
  if (!(e instanceof WorkerError)) return e;
  if (isTransientLock(e.message)) return new CoreError("unavailable", e.message);
  if (typeof e.code === "number") {
    const convCode = CONVERSATION_ERROR_CODES[e.code];
    if (convCode !== undefined) return new CoreError(convCode, e.message);
    // #354: a state-machine refusal ("invalid transition from ...") is a conflict even under -100, never "Dữ liệu chưa hợp lệ".
    if (e.code === -100) return new CoreError(isStateConflict(e.message) ? "conflict" : "invalid_request", e.message);
    if (e.code === -108) return new CoreError("unavailable", e.message);
    if (e.code === -109 || e.code === -104) return new CoreError("internal", e.message);
  }
  const prefixed = CODE_PREFIX.exec(e.message);
  const prefix = prefixed?.[1];
  if (prefix !== undefined && KNOWN_CONVERSATION_CODES.has(prefix)) return new CoreError(prefix, prefixed?.[2] ?? "");
  return asCoreError(e);
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(o)) {
    if (o[key] !== undefined) out[key] = o[key];
  }
  return out;
}

/**
 * Normalizes `importGroupMembers` request to the `snake_case` shape of `BatchImportGroupMembersRequest`
 * (`outbox_ops/mod.rs`). Accepts callers that already pass `snake_case` as well as `camelCase` aliases.
 */
function normalizeImportGroupMembers(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  const out: Record<string, unknown> = { ...r };
  if (out.conversation_id === undefined && r.conversationId !== undefined) {
    out.conversation_id = r.conversationId;
    delete out.conversationId;
  }
  if (out.category_ids === undefined && r.categoryIds !== undefined) {
    out.category_ids = r.categoryIds;
    delete out.categoryIds;
  }
  if (out.new_category_name === undefined && r.newCategoryName !== undefined) {
    out.new_category_name = r.newCategoryName;
    delete out.newCategoryName;
  }
  if (out.group_title === undefined && r.groupTitle !== undefined) {
    out.group_title = r.groupTitle;
    delete out.groupTitle;
  }
  if (out.skip_existing === undefined && r.skipExisting !== undefined) {
    out.skip_existing = r.skipExisting;
    delete out.skipExisting;
  }
  return out;
}

/**
 * Picks only the fields accepted by `CreateJobArgs` (`scraper_ops/args.rs`, `#[serde(deny_unknown_fields)]`).
 */
function normalizeCreateJob(raw: unknown): Record<string, unknown> {
  const r = asRecord(raw);
  return compact({
    mode: r.mode,
    keyword: r.keyword,
    location: r.location,
    bbox: r.bbox,
    step_km: r.step_km !== undefined ? r.step_km : r.stepKm,
    districts: r.districts,
    headless: r.headless,
  });
}

async function invoke(
  call: EngineCall,
  op: string,
  args?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
): Promise<unknown> {
  try {
    return await call(op, args, opts);
  } catch (e) {
    throw mapEngineError(e);
  }
}

/**
 * All 39 engine handlers keyed by `Module.command`, matching the legacy positional signatures so
 * `workerWire.ts` can wire them directly onto `coreRoute` without any native fallback.
 */
export function engineHandlers(call: EngineCall = callEngine): Record<string, EngineHandler> {
  const long = { timeoutMs: ENGINE_LONG_OP_TIMEOUT_MS };
  return {
    // ---- Outbox (5 ops, #174 / #175) ----
    "ConversationActions.sendMessage": ([request]) =>
      invoke(call, "conversationActions.sendMessage", asRecord(request)),
    "ConversationActions.sendBatch": ([request]) =>
      invoke(call, "conversationActions.sendBatch", asRecord(request)),
    "ConversationNetwork.startDirect": ([request]) =>
      invoke(call, "conversationNetwork.startDirect", asRecord(request)),
    "ConversationNetwork.forwardMessage": ([request]) =>
      invoke(call, "conversationNetwork.forwardMessage", asRecord(request)),
    "ConversationNetwork.importGroupMembers": ([request]) =>
      invoke(call, "conversationNetwork.importGroupMembers", normalizeImportGroupMembers(request)),

    // ---- Zalo (11 ops, #182 B2) ----
    "Campaigns.startZaloOutreach": ([
      imeis,
      templateId,
      leadIds,
      enableBurstLimit,
      burstMaxMessages,
      burstDelaySeconds,
      interMessageDelaySeconds,
    ]) =>
      invoke(
        call,
        "campaigns.startZaloOutreach",
        compact({
          imeis,
          templateId,
          leadIds,
          enableBurstLimit,
          burstMaxMessages,
          burstDelaySeconds,
          interMessageDelaySeconds,
        }),
        long,
      ),
    "ConversationNetwork.searchStickers": ([conversationId, query, limit]) =>
      invoke(
        call,
        "conversationNetwork.searchStickers",
        compact({ conversationId, query, limit: limit === null ? undefined : limit }),
      ),
    "ConversationNetwork.stickerDetail": ([conversationId, stickerId]) =>
      invoke(call, "conversationNetwork.stickerDetail", { conversationId, stickerId }),
    "ConversationNetwork.recallMessage": ([request]) =>
      invoke(call, "conversationNetwork.recallMessage", asRecord(request)),
    "ConversationNetwork.setReaction": ([request]) =>
      invoke(call, "conversationNetwork.setReaction", asRecord(request)),
    "ConversationNetwork.deepScanGroupMembers": ([conversationId]) =>
      invoke(call, "conversationNetwork.deepScanGroupMembers", { conversationId }, long),
    "ConversationNetwork.syncZaloGroupHistory": ([conversationId]) =>
      invoke(call, "conversationNetwork.syncZaloGroupHistory", { conversationId }, long),
    "Zalo.startQrLogin": () => invoke(call, "zalo.startQrLogin", {}, long),
    "Zalo.deleteSession": ([imei]) => invoke(call, "zalo.deleteSession", { imei }),
    "Zalo.verifySession": ([imei]) => invoke(call, "zalo.verifySession", { imei }),
    "Zalo.reconnect": ([accountKey]) => invoke(call, "zalo.reconnect", { accountKey }),

    // ---- WhatsApp (5 ops, #182 B1) ----
    "Campaigns.startWhatsappCampaign": ([campaignId]) =>
      invoke(call, "campaigns.startWhatsappCampaign", { campaign_id: campaignId }),
    "ConversationNetwork.startWhatsappQr": ([attemptId]) =>
      invoke(call, "conversationNetwork.startWhatsappQr", { attempt_id: attemptId }, long),
    "ConversationNetwork.cancelWhatsappQr": ([attemptId]) =>
      invoke(call, "conversationNetwork.cancelWhatsappQr", { attempt_id: attemptId }),
    "ConversationNetwork.whatsappQrImage": ([qrRaw]) =>
      invoke(call, "conversationNetwork.whatsappQrImage", { qr_raw: qrRaw }),
    "ConversationNetwork.disconnectWhatsappAccount": ([channelAccountId]) =>
      invoke(call, "conversationNetwork.disconnectWhatsappAccount", { channel_account_id: channelAccountId }),

    // ---- Scraper (12 ops, #182 C) ----
    "GoogleMaps.runtimeStatus": () => invoke(call, "googleMaps.runtimeStatus", {}),
    "GoogleMaps.createJob": ([request]) => invoke(call, "googleMaps.createJob", normalizeCreateJob(request)),
    "GoogleMaps.pauseJob": ([jobId]) => invoke(call, "googleMaps.pauseJob", { job_id: jobId }),
    "GoogleMaps.resumeJob": ([jobId]) => invoke(call, "googleMaps.resumeJob", { job_id: jobId }),
    "GoogleMaps.cancelJob": ([jobId]) => invoke(call, "googleMaps.cancelJob", { job_id: jobId }),
    "GoogleMaps.resultsPage": ([jobId, query, cursor, limit]) =>
      invoke(
        call,
        "googleMaps.resultsPage",
        compact({
          job_id: jobId,
          query: query == null ? undefined : query,
          cursor: cursor == null ? undefined : cursor,
          limit: limit == null ? undefined : limit,
        }),
      ),
    "GoogleMapsMore.prepareRuntime": () => invoke(call, "googleMapsMore.prepareRuntime", {}, long),
    "GoogleMapsMore.retryFailedUnits": ([jobId]) =>
      invoke(call, "googleMapsMore.retryFailedUnits", { job_id: jobId }),
    "GoogleMapsMore.retryEmailEnrichment": ([jobId]) =>
      invoke(call, "googleMapsMore.retryEmailEnrichment", { job_id: jobId }),
    "GoogleMapsMore.planGrid": ([bbox, stepKm]) =>
      invoke(call, "googleMapsMore.planGrid", { bbox, step_km: stepKm }),
    "GoogleMapsMore.resolveBounds": ([geonameId]) =>
      invoke(call, "googleMapsMore.resolveBounds", { geoname_id: geonameId }),
    "GoogleMapsMore.geocodeBbox": ([query, countryCode]) =>
      invoke(
        call,
        "googleMapsMore.geocodeBbox",
        compact({ query, country_code: countryCode == null ? undefined : countryCode }),
      ),

    // ---- SMTP (2 ops, #182 A) ----
    "Templates.testSmtpConnection": ([host, port]) =>
      invoke(call, "templates.testSmtpConnection", { host, port }),
    "Campaigns.sendEmailOutreach": ([smtpId, templateId, leadIds]) =>
      invoke(
        call,
        "campaigns.sendEmailOutreach",
        { smtp_id: smtpId, template_id: templateId, lead_ids: leadIds },
        long,
      ),

    // ---- ImportLeads (3 ops, #182 A) ----
    "ImportLeads.inspectFile": ([filePath, sheetName]) =>
      invoke(
        call,
        "importLeads.inspectFile",
        compact({ file_path: filePath, sheet_name: sheetName == null ? undefined : sheetName }),
      ),
    "ImportLeads.execute": ([options]) =>
      invoke(call, "importLeads.execute", { options }, long),
    "ImportLeads.discardFile": ([filePath]) =>
      invoke(call, "importLeads.discardFile", { file_path: filePath }),

    // ---- Util (1 op, #182 A) ----
    "Util.hardwareId": () => invoke(call, "util.hardwareId", {}),
  };
}

/** Convenience pure-TSX facades backed by `callEngine` (respects `useEngineCaller` in tests). */
const dispatch = (key: string, args: unknown[]): Promise<unknown> => {
  const h = engineHandlers(callEngine)[key];
  if (h === undefined) return Promise.reject(new CoreError("internal", `${key} has no engine handler`));
  return h(args);
};

export const EngineConversationActions = {
  sendMessage: (request: Record<string, unknown>) => dispatch("ConversationActions.sendMessage", [request]),
  sendBatch: (request: Record<string, unknown>) => dispatch("ConversationActions.sendBatch", [request]),
};

export const EngineConversationNetwork = {
  startDirect: (request: Record<string, unknown>) => dispatch("ConversationNetwork.startDirect", [request]),
  forwardMessage: (request: Record<string, unknown>) => dispatch("ConversationNetwork.forwardMessage", [request]),
  importGroupMembers: (request: Record<string, unknown>) => dispatch("ConversationNetwork.importGroupMembers", [request]),
  searchStickers: (conversationId: number, query: string, limit?: number | null) =>
    dispatch("ConversationNetwork.searchStickers", [conversationId, query, limit]),
  stickerDetail: (conversationId: number, stickerId: number) =>
    dispatch("ConversationNetwork.stickerDetail", [conversationId, stickerId]),
  recallMessage: (request: Record<string, unknown>) => dispatch("ConversationNetwork.recallMessage", [request]),
  setReaction: (request: Record<string, unknown>) => dispatch("ConversationNetwork.setReaction", [request]),
  deepScanGroupMembers: (conversationId: number) =>
    dispatch("ConversationNetwork.deepScanGroupMembers", [conversationId]),
  syncZaloGroupHistory: (conversationId: number) =>
    dispatch("ConversationNetwork.syncZaloGroupHistory", [conversationId]),
  startWhatsappQr: (attemptId: string) => dispatch("ConversationNetwork.startWhatsappQr", [attemptId]),
  cancelWhatsappQr: (attemptId: string) => dispatch("ConversationNetwork.cancelWhatsappQr", [attemptId]),
  whatsappQrImage: (qrRaw: string) => dispatch("ConversationNetwork.whatsappQrImage", [qrRaw]),
  disconnectWhatsappAccount: (channelAccountId: number) =>
    dispatch("ConversationNetwork.disconnectWhatsappAccount", [channelAccountId]),
};

export const EngineCampaigns = {
  startZaloOutreach: (
    imeis: string[],
    templateId: number,
    leadIds: number[],
    enableBurstLimit?: boolean,
    burstMaxMessages?: number,
    burstDelaySeconds?: number,
    interMessageDelaySeconds?: number,
  ) =>
    dispatch("Campaigns.startZaloOutreach", [
      imeis,
      templateId,
      leadIds,
      enableBurstLimit,
      burstMaxMessages,
      burstDelaySeconds,
      interMessageDelaySeconds,
    ]),
  startWhatsappCampaign: (campaignId: number) => dispatch("Campaigns.startWhatsappCampaign", [campaignId]),
  sendEmailOutreach: (smtpId: number, templateId: number, leadIds: number[]) =>
    dispatch("Campaigns.sendEmailOutreach", [smtpId, templateId, leadIds]),
};

export const EngineZalo = {
  startQrLogin: () => dispatch("Zalo.startQrLogin", []),
  deleteSession: (imei: string) => dispatch("Zalo.deleteSession", [imei]),
  verifySession: (imei: string) => dispatch("Zalo.verifySession", [imei]),
  reconnect: (accountKey: string) => dispatch("Zalo.reconnect", [accountKey]),
};

export const EngineGoogleMaps = {
  runtimeStatus: () => dispatch("GoogleMaps.runtimeStatus", []),
  createJob: (request: Record<string, unknown>) => dispatch("GoogleMaps.createJob", [request]),
  pauseJob: (jobId: string) => dispatch("GoogleMaps.pauseJob", [jobId]),
  resumeJob: (jobId: string) => dispatch("GoogleMaps.resumeJob", [jobId]),
  cancelJob: (jobId: string) => dispatch("GoogleMaps.cancelJob", [jobId]),
  resultsPage: (jobId: string, query?: Record<string, unknown> | null, cursor?: string | null, limit?: number | null) =>
    dispatch("GoogleMaps.resultsPage", [jobId, query, cursor, limit]),
};

export const EngineGoogleMapsMore = {
  prepareRuntime: () => dispatch("GoogleMapsMore.prepareRuntime", []),
  retryFailedUnits: (jobId: string) => dispatch("GoogleMapsMore.retryFailedUnits", [jobId]),
  retryEmailEnrichment: (jobId: string) => dispatch("GoogleMapsMore.retryEmailEnrichment", [jobId]),
  planGrid: (bbox: number[], stepKm: number) => dispatch("GoogleMapsMore.planGrid", [bbox, stepKm]),
  resolveBounds: (geonameId: number) => dispatch("GoogleMapsMore.resolveBounds", [geonameId]),
  geocodeBbox: (query: string, countryCode?: string | null) =>
    dispatch("GoogleMapsMore.geocodeBbox", [query, countryCode]),
};

export const EngineTemplates = {
  testSmtpConnection: (host: string, port: number) => dispatch("Templates.testSmtpConnection", [host, port]),
};

export const EngineImportLeads = {
  inspectFile: (filePath: string, sheetName?: string | null) =>
    dispatch("ImportLeads.inspectFile", [filePath, sheetName]),
  execute: (options: Record<string, unknown>) => dispatch("ImportLeads.execute", [options]),
  discardFile: (filePath: string) => dispatch("ImportLeads.discardFile", [filePath]),
};

export const EngineUtil = {
  hardwareId: () => dispatch("Util.hardwareId", []),
};
