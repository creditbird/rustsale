import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import {
  ACCOUNTS_BRIDGE_KEYS,
  EMAIL_BRIDGE_KEYS,
  ENGINE_BRIDGE_KEYS,
  ENGINE_BRIDGE_OPS,
  ENGINE_IMPORT_KEYS,
  ENGINE_LONG_OP_TIMEOUT_MS,
  ENGINE_OUTBOX_KEYS,
  ENGINE_SCRAPER_KEYS,
  ENGINE_SMTP_KEYS,
  ENGINE_UTIL_KEYS,
  ENGINE_WHATSAPP_KEYS,
  ENGINE_ZALO_KEYS,
  TELEGRAM_WORKER_KEYS,
  ZALO_WORKER_KEYS,
  EngineCampaigns,
  EngineConversationActions,
  EngineConversationNetwork,
  EngineGoogleMaps,
  EngineGoogleMapsMore,
  EngineImportLeads,
  EngineTemplates,
  EngineUtil,
  EngineZalo,
  engineHandlers,
  mapEngineError,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { WorkerError } from "./worker/errors";

interface RecordedCall {
  op: string;
  args: Record<string, unknown> | undefined;
  opts: { timeoutMs?: number } | undefined;
}

function makeRecorder(reply: (op: string, args?: Record<string, unknown>) => unknown = () => ({ ok: true })) {
  const calls: RecordedCall[] = [];
  const call = async (op: string, args?: Record<string, unknown>, opts?: { timeoutMs?: number }) => {
    calls.push({ op, args, opts });
    return reply(op, args);
  };
  return { calls, call };
}

test("engineBridge registers all 69 Engine Train 1 + Zalo + Telegram + RS #422 + RS #570 Accounts + RS #571 Email + RS #572 Wave 4 ops with exact counts and no duplicates", () => {
  expect(ENGINE_OUTBOX_KEYS).toHaveLength(5);
  expect(ZALO_WORKER_KEYS).toHaveLength(14);
  expect(ENGINE_ZALO_KEYS).toHaveLength(14);
  expect(ENGINE_WHATSAPP_KEYS).toHaveLength(5);
  expect(TELEGRAM_WORKER_KEYS).toHaveLength(6);
  expect(ENGINE_SCRAPER_KEYS).toHaveLength(12);
  expect(ENGINE_SMTP_KEYS).toHaveLength(2);
  expect(ENGINE_IMPORT_KEYS).toHaveLength(3);
  expect(ENGINE_UTIL_KEYS).toHaveLength(8);
  expect(ACCOUNTS_BRIDGE_KEYS).toHaveLength(7);
  expect(EMAIL_BRIDGE_KEYS).toHaveLength(7);
  expect(ENGINE_BRIDGE_KEYS).toHaveLength(69);
  expect(new Set(ENGINE_BRIDGE_KEYS).size).toBe(69);
  expect(Object.keys(ENGINE_BRIDGE_OPS)).toHaveLength(69);

  const handlers = engineHandlers(async () => null);
  expect(Object.keys(handlers)).toHaveLength(69);
  for (const key of ENGINE_BRIDGE_KEYS) {
    expect(handlers[key]).toBeDefined();
    expect(ENGINE_BRIDGE_OPS[key]).toBeDefined();
  }
});

test("outbox 5 ops forward camelCase requests and snake_case importGroupMembers", async () => {
  const { calls, call } = makeRecorder();
  useEngineCaller(call);
  try {
    await EngineConversationActions.sendMessage({ conversationId: 10, channelAccountId: 2, text: "hi" });
    await EngineConversationActions.sendBatch({ conversationId: 10, clientBatchId: "b1", parts: [] });
    await EngineConversationNetwork.startDirect({ channelAccountId: 2, phoneOrExternalId: "0901", initialMessage: "yo" });
    await EngineConversationNetwork.forwardMessage({ clientOperationId: "f1", sourceMessageId: 5, targetConversationIds: [11, 12] });
    await EngineConversationNetwork.importGroupMembers({
      conversation_id: 9,
      members: [{ external_id: "u1", display_name: "An" }],
      category_ids: [1],
      new_category_name: null,
      group_title: "VIP",
      skip_existing: true,
    });
    // Also supports camelCase alias normalization on importGroupMembers.
    await EngineConversationNetwork.importGroupMembers({
      conversationId: 15,
      members: [],
      categoryIds: [2],
      newCategoryName: "Leads",
      groupTitle: "G2",
      skipExisting: false,
    });
  } finally {
    useEngineCaller(null);
  }

  expect(calls.map((c) => c.op)).toEqual([
    "conversationActions.sendMessage",
    "conversationActions.sendBatch",
    "conversationNetwork.startDirect",
    "conversationNetwork.forwardMessage",
    "conversationNetwork.importGroupMembers",
    "conversationNetwork.importGroupMembers",
  ]);
  expect(calls[0].args).toEqual({ conversationId: 10, channelAccountId: 2, text: "hi" });
  expect(calls[1].args).toEqual({ conversationId: 10, clientBatchId: "b1", parts: [] });
  expect(calls[2].args).toEqual({ channelAccountId: 2, phoneOrExternalId: "0901", initialMessage: "yo" });
  expect(calls[3].args).toEqual({ clientOperationId: "f1", sourceMessageId: 5, targetConversationIds: [11, 12] });
  expect(calls[4].args).toEqual({
    conversation_id: 9,
    members: [{ external_id: "u1", display_name: "An" }],
    category_ids: [1],
    new_category_name: null,
    group_title: "VIP",
    skip_existing: true,
  });
  expect(calls[5].args).toEqual({
    conversation_id: 15,
    members: [],
    category_ids: [2],
    new_category_name: "Leads",
    group_title: "G2",
    skip_existing: false,
  });
});

test("Zalo 12 ops map positional args to camelCase payloads and set long timeouts on slow ops", async () => {
  const { calls, call } = makeRecorder();
  useEngineCaller(call);
  try {
    await EngineCampaigns.startZaloOutreach(["imei-1"], 4, [1, 2], true, 10, 30, 2);
    await EngineConversationNetwork.searchStickers(7, "hello", 15);
    await EngineConversationNetwork.searchStickers(7, "cat", null);
    await EngineConversationNetwork.stickerDetail(7, 99);
    await EngineConversationNetwork.recallMessage({ messageId: 123 });
    await EngineConversationNetwork.setReaction({ messageId: 123, reaction: "like", active: true, clientMutationId: "m1" });
    await EngineConversationNetwork.deepScanGroupMembers(7);
    await EngineConversationNetwork.syncZaloGroupHistory(7);
    await EngineConversationNetwork.sendZaloFriendRequest({
      channelAccountId: 11,
      conversationId: 7,
      targetUid: "84901234567",
      message: "Xin chào!",
    });
    await EngineZalo.startQrLogin();
    await EngineZalo.deleteSession("imei-1");
    await EngineZalo.verifySession("imei-1");
    await EngineZalo.reconnect("zalo-uid-1");
  } finally {
    useEngineCaller(null);
  }

  expect(calls.map((c) => [c.op, c.args])).toEqual([
    [
      "campaigns.startZaloOutreach",
      {
        imeis: ["imei-1"],
        templateId: 4,
        leadIds: [1, 2],
        enableBurstLimit: true,
        burstMaxMessages: 10,
        burstDelaySeconds: 30,
        interMessageDelaySeconds: 2,
      },
    ],
    ["conversationNetwork.searchStickers", { conversationId: 7, query: "hello", limit: 15 }],
    ["conversationNetwork.searchStickers", { conversationId: 7, query: "cat" }],
    ["conversationNetwork.stickerDetail", { conversationId: 7, stickerId: 99 }],
    ["conversationNetwork.recallMessage", { messageId: 123 }],
    ["conversationNetwork.setReaction", { messageId: 123, reaction: "like", active: true, clientMutationId: "m1" }],
    ["conversationNetwork.deepScanGroupMembers", { conversationId: 7 }],
    ["conversationNetwork.syncZaloGroupHistory", { conversationId: 7 }],
    [
      "conversationNetwork.sendZaloFriendRequest",
      { channelAccountId: 11, conversationId: 7, targetUid: "84901234567", message: "Xin chào!" },
    ],
    ["zalo.startQrLogin", {}],
    ["zalo.deleteSession", { imei: "imei-1" }],
    ["zalo.verifySession", { imei: "imei-1" }],
    ["zalo.reconnect", { accountKey: "zalo-uid-1" }],
  ]);
  expect(calls[0].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
  expect(calls[6].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
  expect(calls[7].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
  expect(calls[9].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
});

test("WhatsApp 5 ops send canonical snake_case fields matching deny_unknown_fields schemas", async () => {
  const { calls, call } = makeRecorder();
  useEngineCaller(call);
  try {
    await EngineCampaigns.startWhatsappCampaign(42);
    await EngineConversationNetwork.startWhatsappQr("attempt-1");
    await EngineConversationNetwork.cancelWhatsappQr("attempt-1");
    await EngineConversationNetwork.whatsappQrImage("2@raw-qr");
    await EngineConversationNetwork.disconnectWhatsappAccount(88);
  } finally {
    useEngineCaller(null);
  }

  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["campaigns.startWhatsappCampaign", { campaign_id: 42 }],
    ["conversationNetwork.startWhatsappQr", { attempt_id: "attempt-1" }],
    ["conversationNetwork.cancelWhatsappQr", { attempt_id: "attempt-1" }],
    ["conversationNetwork.whatsappQrImage", { qr_raw: "2@raw-qr" }],
    ["conversationNetwork.disconnectWhatsappAccount", { channel_account_id: 88 }],
  ]);
  expect(calls[1].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
});

test("Scraper 12 ops strip unknown fields on createJob and map positional args to canonical snake_case", async () => {
  const { calls, call } = makeRecorder();
  useEngineCaller(call);
  try {
    await EngineGoogleMaps.runtimeStatus();
    await EngineGoogleMaps.createJob({
      mode: "grid",
      keyword: "cafe",
      bbox: [10.7, 10.8, 106.6, 106.7],
      stepKm: 2.5,
      headless: true,
      extraIgnoredField: "should-be-dropped",
    });
    await EngineGoogleMaps.pauseJob("job-1");
    await EngineGoogleMaps.resumeJob("job-1");
    await EngineGoogleMaps.cancelJob("job-1");
    await EngineGoogleMaps.resultsPage("job-1", { search: "coffee", hasPhone: true }, "cur-1", 20);
    await EngineGoogleMaps.resultsPage("job-2", null, null, null);
    await EngineGoogleMapsMore.prepareRuntime();
    await EngineGoogleMapsMore.retryFailedUnits("job-3");
    await EngineGoogleMapsMore.retryEmailEnrichment("job-4");
    await EngineGoogleMapsMore.planGrid([10.7, 10.8, 106.6, 106.7], 3);
    await EngineGoogleMapsMore.resolveBounds(1566083);
    await EngineGoogleMapsMore.geocodeBbox("Quan 1", "VN");
    await EngineGoogleMapsMore.geocodeBbox("Hanoi", null);
  } finally {
    useEngineCaller(null);
  }

  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["googleMaps.runtimeStatus", {}],
    ["googleMaps.createJob", { mode: "grid", keyword: "cafe", bbox: [10.7, 10.8, 106.6, 106.7], step_km: 2.5, headless: true }],
    ["googleMaps.pauseJob", { job_id: "job-1" }],
    ["googleMaps.resumeJob", { job_id: "job-1" }],
    ["googleMaps.cancelJob", { job_id: "job-1" }],
    ["googleMaps.resultsPage", { job_id: "job-1", query: { search: "coffee", hasPhone: true }, cursor: "cur-1", limit: 20 }],
    ["googleMaps.resultsPage", { job_id: "job-2" }],
    ["googleMapsMore.prepareRuntime", {}],
    ["googleMapsMore.retryFailedUnits", { job_id: "job-3" }],
    ["googleMapsMore.retryEmailEnrichment", { job_id: "job-4" }],
    ["googleMapsMore.planGrid", { bbox: [10.7, 10.8, 106.6, 106.7], step_km: 3 }],
    ["googleMapsMore.resolveBounds", { geoname_id: 1566083 }],
    ["googleMapsMore.geocodeBbox", { query: "Quan 1", country_code: "VN" }],
    ["googleMapsMore.geocodeBbox", { query: "Hanoi" }],
  ]);
  expect(calls[7].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
});

test("SMTP 2, Import 3 and Util 1 ops map arguments cleanly", async () => {
  const { calls, call } = makeRecorder();
  useEngineCaller(call);
  try {
    await EngineTemplates.testSmtpConnection("smtp.example.com", 587);
    await EngineCampaigns.sendEmailOutreach(3, 9, [10, 11]);
    await EngineImportLeads.inspectFile("/tmp/import-spool/a.xlsx", "Sheet1");
    await EngineImportLeads.inspectFile("/tmp/import-spool/b.csv", null);
    await EngineImportLeads.execute({ file_path: "/tmp/import-spool/b.csv", has_header: true });
    await EngineImportLeads.discardFile("/tmp/import-spool/b.csv");
    await EngineUtil.hardwareId();
  } finally {
    useEngineCaller(null);
  }

  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["templates.testSmtpConnection", { host: "smtp.example.com", port: 587 }],
    ["campaigns.sendEmailOutreach", { smtp_id: 3, template_id: 9, lead_ids: [10, 11] }],
    ["importLeads.inspectFile", { file_path: "/tmp/import-spool/a.xlsx", sheet_name: "Sheet1" }],
    ["importLeads.inspectFile", { file_path: "/tmp/import-spool/b.csv" }],
    ["importLeads.execute", { options: { file_path: "/tmp/import-spool/b.csv", has_header: true } }],
    ["importLeads.discardFile", { file_path: "/tmp/import-spool/b.csv" }],
    ["util.hardwareId", {}],
  ]);
  expect(calls[1].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
  expect(calls[4].opts?.timeoutMs).toBe(ENGINE_LONG_OP_TIMEOUT_MS);
});

test("engine numeric conversation codes, protocol codes and transport failures map to native CoreError codes", async () => {
  const code = (e: unknown) => (mapEngineError(e) as CoreError).code;
  expect(code(new WorkerError(-301, "account is offline", true))).toBe("account_disconnected");
  expect(code(new WorkerError(-311, "bad request", true))).toBe("invalid_request");
  expect(code(new WorkerError(-312, "conversation 9 not found", true))).toBe("not_found");
  expect(code(new WorkerError(-318, "forward unsupported", true))).toBe("forward_not_supported");
  expect(code(new WorkerError(-327, "direct chat mentions unsupported", true))).toBe("mention_direct_conversation_unsupported");
  expect(code(new WorkerError(-100, "invalid arguments", true))).toBe("invalid_request");
  expect(code(new WorkerError(-104, "unsupported op", true))).toBe("internal");
  expect(code(new WorkerError(-108, "engine busy", true))).toBe("unavailable");
  // A5-6: a transient SQLite lock is retryable whatever code carries it, never a refused request.
  expect(code(new WorkerError(-314, "database is locked", true))).toBe("unavailable");
  expect(code(new WorkerError("APP_ERROR", "error returned from database: database table is locked", true))).toBe("unavailable");
  expect(code(new WorkerError("APP_ERROR", "SQLITE_BUSY: cannot start a transaction", true))).toBe("unavailable");
  expect(code(new WorkerError(-109, "internal engine error", true))).toBe("internal");
  expect(code(new WorkerError("WORKER_DEAD", "engine is dead", false))).toBe("unavailable");
  expect(code(new WorkerError("APP_ERROR", "SMTP session not found", true))).toBe("not_found");
  // Domain errors of the engine arrive as "<conversation error code>: <message>": the code is kept, the prefix leaves the text.
  const domain = mapEngineError(new WorkerError("APP_ERROR", "recall_not_allowed: the message is too old to recall", true)) as CoreError;
  expect(domain.code).toBe("recall_not_allowed");
  expect(domain.message).toBe("the message is too old to recall");
  expect(code(new WorkerError("APP_ERROR", "provider_rate_limited: slow down", true))).toBe("provider_rate_limited");
  expect(code(new WorkerError("APP_ERROR", "account_disconnected: zalo is offline", true))).toBe("account_disconnected");
  // A prefix that is not a known code stays part of the text and the mapper falls back to the message rules.
  const unknown = mapEngineError(new WorkerError("APP_ERROR", "weird_prefix: conversation 9 not found", true)) as CoreError;
  expect(unknown.code).toBe("not_found");
  expect(unknown.message).toBe("weird_prefix: conversation 9 not found");

  // End-to-end: a failing engine call throws CoreError with the mapped code.
  useEngineCaller(async () => {
    throw new WorkerError(-301, "zalo disconnected", true);
  });
  try {
    let caught: unknown = null;
    try {
      await EngineConversationActions.sendMessage({ conversationId: 1, channelAccountId: 2, text: "hi" });
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("account_disconnected");
    expect((caught as CoreError).message).toBe("zalo disconnected");
  } finally {
    useEngineCaller(null);
  }
});

test("RS #432 R3: setReaction routes by channel (Zalo -> zaloCall, WhatsApp -> call) and rejects the rest without any worker call", async () => {
  const zalo = makeRecorder();
  const wa = makeRecorder();
  const handlers = engineHandlers(wa.call, { zaloCall: zalo.call });
  const setReaction = handlers["ConversationNetwork.setReaction"]!;
  const base = { messageId: 5, reaction: "like", active: true, clientMutationId: "m1" };

  await setReaction([{ ...base, conversationId: 7, channel: "zalo" }]);
  await setReaction([base]); // no channel info at all: legacy Zalo route
  await setReaction([{ ...base, conversationId: 8, channel: "WhatsApp" }]);
  expect(zalo.calls.map((c) => [c.op, c.args])).toEqual([
    ["conversationNetwork.setReaction", { ...base, conversationId: 7 }],
    ["conversationNetwork.setReaction", base],
  ]);
  expect(wa.calls.map((c) => [c.op, c.args])).toEqual([["conversationNetwork.setReaction", { ...base, conversationId: 8 }]]);

  for (const channel of ["messenger", "facebook", "email", "telegram"]) {
    let caught: unknown = null;
    try {
      await setReaction([{ ...base, conversationId: 9, channel }]);
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("invalid_request");
    expect((caught as CoreError).message).toBe("Kênh này chưa hỗ trợ thả cảm xúc từ RSale.");
  }
  expect(zalo.calls).toHaveLength(2);
  expect(wa.calls).toHaveLength(1);
});

test("RS #432 R3: setReaction falls back to the async channel resolver when no channel is given", async () => {
  const zalo = makeRecorder();
  const wa = makeRecorder();
  const resolved: Record<number, string | null> = { 31: "whatsapp", 32: "messenger", 33: null };
  const handlers = engineHandlers(wa.call, {
    zaloCall: zalo.call,
    resolveOutboxChannel: async (l) => resolved[l.sourceMessageId ?? 0] ?? null,
  });
  const setReaction = handlers["ConversationNetwork.setReaction"]!;
  await setReaction([{ messageId: 31, reaction: "heart", active: true }]);
  await setReaction([{ messageId: 33, reaction: "heart", active: true }]);
  let code = "";
  try {
    await setReaction([{ messageId: 32, reaction: "heart", active: true }]);
  } catch (e) {
    code = (e as CoreError).code;
  }
  expect(code).toBe("invalid_request");
  expect(wa.calls).toHaveLength(1);
  expect(zalo.calls).toHaveLength(1);
});

test("RS #443: deepScanGroupMembers routes by channel; only Zalo reaches the Zalo worker, the rest answer from the core members", async () => {
  const members = [
    { identity_id: 1, external_id: "u1", display_name: "An", avatar_url: null, participant_role: "owner", lead_id: 7, lead_name: "Khách An", categories: [] },
    { identity_id: 2, external_id: "u2", display_name: "Bình", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
    { identity_id: 3, external_id: "u3", display_name: "", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] },
  ];
  const zalo = makeRecorder();
  const core = makeRecorder((op) => (op === "conversationNetwork.groupMembers" ? members : null));
  const handlers = engineHandlers(core.call, { zaloCall: zalo.call });
  const scan = handlers["ConversationNetwork.deepScanGroupMembers"]!;

  // Zalo (explicit) and the legacy one-argument caller: the live scan on the Zalo worker, long timeout.
  await scan([7, "zalo"]);
  await scan([7]);
  expect(zalo.calls.map((c) => [c.op, c.args, c.opts?.timeoutMs])).toEqual([
    ["conversationNetwork.deepScanGroupMembers", { conversationId: 7 }, ENGINE_LONG_OP_TIMEOUT_MS],
    ["conversationNetwork.deepScanGroupMembers", { conversationId: 7 }, ENGINE_LONG_OP_TIMEOUT_MS],
  ]);
  expect(core.calls).toHaveLength(0);

  const wording: Record<string, string> = { WhatsApp: "WhatsApp", messenger: "Messenger", facebook: "Messenger", email: "Email" };
  let n = 0;
  for (const [channel, name] of Object.entries(wording)) {
    n += 1;
    const res = (await scan([20 + n, channel])) as Record<string, unknown>;
    expect(res.members).toEqual(members);
    expect(res.discovered_count).toBe(3);
    expect(res.profile_hydrated_count).toBe(2);
    expect(res.membership_complete).toBe(false);
    expect(String(res.warning)).toContain(`${name} chưa hỗ trợ quét trực tiếp`);
  }
  expect(core.calls.every((c) => c.op === "conversationNetwork.groupMembers")).toBe(true);
  expect(core.calls.map((c) => c.args)).toEqual([{ conversationId: 21 }, { conversationId: 22 }, { conversationId: 23 }, { conversationId: 24 }]);
  expect(zalo.calls).toHaveLength(2); // 0 further zaloCall for WhatsApp / Messenger / Email
});

test("RS #443: deepScanGroupMembers uses the injected core reader and the async channel resolver, and never the Zalo worker for other channels", async () => {
  const zalo = makeRecorder();
  const core = makeRecorder();
  const read: number[] = [];
  const resolved: Record<number, string | null> = { 31: "whatsapp", 32: "zalo", 33: null };
  const handlers = engineHandlers(core.call, {
    zaloCall: zalo.call,
    groupMembersCall: async (id) => {
      read.push(id);
      return [];
    },
    resolveOutboxChannel: async (l) => resolved[l.conversationId ?? 0] ?? null,
  });
  const scan = handlers["ConversationNetwork.deepScanGroupMembers"]!;
  const wa = (await scan([31])) as Record<string, unknown>;
  await scan([32]);
  await scan([33]); // unknown: the legacy Zalo route
  expect(read).toEqual([31]);
  expect(wa.membership_complete).toBe(false);
  expect(wa.members).toEqual([]);
  expect(zalo.calls.map((c) => c.args)).toEqual([{ conversationId: 32 }, { conversationId: 33 }]);
  expect(core.calls).toHaveLength(0);
});

test("RS #443: EngineConversationNetwork.deepScanGroupMembers accepts an optional channel and stays compatible with one argument", async () => {
  const calls: Array<[string, unknown]> = [];
  const members = [{ identity_id: 1, external_id: "u1", display_name: "An", avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [] }];
  useEngineCaller(async (op, args) => {
    calls.push([op, args]);
    return op === "conversationNetwork.groupMembers" ? members : { ok: true };
  });
  try {
    await EngineConversationNetwork.deepScanGroupMembers(7);
    const wa = (await EngineConversationNetwork.deepScanGroupMembers(8, "whatsapp")) as Record<string, unknown>;
    expect(wa.membership_complete).toBe(false);
  } finally {
    useEngineCaller(null);
  }
  expect(calls).toEqual([
    ["conversationNetwork.deepScanGroupMembers", { conversationId: 7 }],
    ["conversationNetwork.groupMembers", { conversationId: 8 }],
  ]);
});

test("RS #571: email sendMessage, sendBatch, and startDirect route to emailCall / daemon target email with subject and cc", async () => {
  const core = makeRecorder();
  const zalo = makeRecorder();
  const media = makeRecorder();
  const email = makeRecorder();
  const handlers = engineHandlers(core.call, {
    zaloCall: zalo.call,
    mediaCall: media.call,
    emailCall: email.call,
    resolveOutboxChannel: async (l) => (l.conversationId === 77 || l.channelAccountId === 9 ? "email" : "whatsapp"),
  });

  await handlers["ConversationNetwork.startDirect"]!([
    { channelAccountId: 9, target: "khach@acme.vn", text: "Xin chao", subject: "Bao gia", cc: "cfo@acme.vn" },
  ]);
  await handlers["ConversationActions.sendMessage"]!([
    { conversationId: 77, text: "Tra loi", subject: "Re: Bao gia", cc: "boss@acme.vn" },
  ]);
  await handlers["ConversationActions.sendBatch"]!([
    { conversationId: 77, parts: [{ type: "text", text: "File dinh kem" }], subject: "Re: Bao gia" },
  ]);

  expect(email.calls.map((c) => [c.op, c.args])).toEqual([
    ["conversationNetwork.startDirect", { channelAccountId: 9, target: "khach@acme.vn", text: "Xin chao", subject: "Bao gia", cc: "cfo@acme.vn" }],
    ["conversationActions.sendMessage", { conversationId: 77, text: "Tra loi", subject: "Re: Bao gia", cc: "boss@acme.vn" }],
    ["conversationActions.sendBatch", { conversationId: 77, parts: [{ type: "text", text: "File dinh kem" }], subject: "Re: Bao gia" }],
  ]);
  expect(zalo.calls).toHaveLength(0);
  expect(media.calls).toHaveLength(0);
  expect(core.calls).toHaveLength(0);
});
