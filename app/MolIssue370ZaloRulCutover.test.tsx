/**
 * RS-V4 #370 (M4-UI): Molecular tests for Pure-TSX `ZaloWorkerClient`, full 12-op + Zalo Outbox routing
 * to `rsale-zalo-worker`, unsolicited QR / WSS delta event forwarding, and the `"Kết bạn Zalo"` workflow
 * on `GroupMemberProfileModal` wired through `ConversationScreen`.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import nshConfig from "./nsh.json";
import {
  defaultZaloFriendGreeting,
  resolveZaloFriendRequest,
  sendMemberZaloFriendRequest,
  ZALO_MISSING_UID_FRIEND_HINT,
  type GroupMemberProfileTarget,
} from "./components/conversation/GroupMemberProfileModal";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
const MOL_370_RPC = "__rs_mol_370_rpc__";
import {
  Campaigns,
  ConversationActions,
  ConversationNetwork,
  Conversations,
  Zalo,
} from "./stores/coreBridge";
import { CoreError } from "./stores/coreError";
import { onLocalEvent } from "./stores/coreEvents";
import { resetRoute } from "./stores/coreRoute";
import {
  clearChannelRoutingCache,
  ENGINE_BRIDGE_KEYS,
  ENGINE_OUTBOX_KEYS,
  EngineCampaigns,
  EngineConversationActions,
  EngineConversationNetwork,
  EngineGoogleMaps,
  EngineTemplates,
  EngineZalo,
  rememberAccountChannel,
  rememberConversationChannel,
  rememberMessageChannel,
  ZALO_OUTBOX_KEYS,
  ZALO_WORKER_KEYS,
  ZALO_WORKER_OPS,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { connectWorker, disconnectWorker, enableWorker } from "./stores/workerWire";
import { callZaloWorker, onZaloWorkerEvent, useZaloWorkerCaller } from "./stores/zaloOps";
import {
  startZaloWorker,
  stopZaloWorker,
  useZaloWorkerFactory,
  zaloWorkerCanStart,
  zaloWorkerCanStop,
  zaloWorkerProblem,
  zaloWorkerRestarts,
  zaloWorkerState,
  zaloWorkerStateLabel,
} from "./stores/zaloWorker";
import type { ChildExit, ChildLike } from "./worker/client";
import type { WorkerCore } from "./worker/core";
import { WorkerError } from "./worker/errors";
import type { DbRef } from "./worker/pool";
import {
  resolveZaloWorkerCommand,
  ZALO_WORKER_PROGRAM,
  ZaloWorkerClient,
  type Timers,
  type ZaloWorkerClientOptions,
} from "./zalo";

// =============================================================================
// Fake Clock & ChildProcess helpers for `ZaloWorkerClient` tests
// =============================================================================

class FakeClock implements Timers {
  t = 0;
  private n = 0;
  private q = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown {
    const id = ++this.n;
    this.q.set(id, { at: this.t + ms, fn });
    return id;
  }
  clear(h: unknown): void {
    this.q.delete(h as number);
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let best: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.q) if (e[1].at <= end && (best === null || e[1].at < best[1].at)) best = e;
      if (best === null) break;
      this.q.delete(best[0]);
      this.t = best[1].at;
      best[1].fn();
    }
    this.t = end;
  }
}

class FakeZaloChild implements ChildLike {
  readonly requests: { id: number; op: string; args?: unknown }[] = [];
  private h = new Map<string, ((p: never) => void)[]>();
  constructor(
    readonly pid: number,
    readonly command: string,
    readonly spawnArgs: string[],
  ) {}
  write(data: string): void {
    const m = /"id":"(sup-\d+)"/u.exec(data);
    if (m !== null && data.includes('"ping"')) {
      this.out(`{"id":"${m[1]}","ok":"pong"}`);
      return;
    }
    this.requests.push(JSON.parse(data) as { id: number; op: string; args?: unknown });
  }
  end(): void {
    this.exit({ code: 0, signal: null });
  }
  kill(): void {
    this.exit({ code: null, signal: "SIGTERM" });
  }
  on(event: string, handler: (payload: never) => void): unknown {
    const l = this.h.get(event) ?? [];
    l.push(handler);
    this.h.set(event, l);
    return this;
  }
  out(line: string): void {
    for (const f of this.h.get("stdout") ?? []) f(line as never);
  }
  exit(info: ChildExit): void {
    for (const f of this.h.get("exit") ?? []) f(info as never);
  }
}

// =============================================================================
// 1. Capabilities, locate rules, ZaloWorkerClient NDJSON & unsolicited events
// =============================================================================

test("app/nsh.json routes channel workers via rsale-daemon (RS #536/#744) and locate enforces absolute path", () => {
  expect(ZALO_WORKER_PROGRAM).toBe("/opt/rsale/rsale-zalo-worker");
  expect(nshConfig.capabilities.process.execute).toContain("/opt/rsale/rsale-daemon");
  expect(nshConfig.capabilities.process.execute).not.toContain(ZALO_WORKER_PROGRAM);
  expect(resolveZaloWorkerCommand(undefined, "linux")).toBe(ZALO_WORKER_PROGRAM);
  expect(() => resolveZaloWorkerCommand("rsale-zalo-worker", "linux")).toThrow("absolute path");
  expect(() => resolveZaloWorkerCommand(undefined, "darwin")).toThrow("no packaged rsale-zalo-worker");
});

test("ZaloWorkerClient spawns with --data-dir, matches replies by id, handles restarts, and pushes QR/WSS events into emitCoreEvent", async () => {
  const clock = new FakeClock();
  const kids: FakeZaloChild[] = [];
  const heard: Array<[string, unknown]> = [];
  const stopLocal = onLocalEvent((name, payload) => heard.push([name, payload]));
  const stopZaloEv = onZaloWorkerEvent(() => undefined);

  useZaloWorkerFactory((opts: ZaloWorkerClientOptions) =>
    new ZaloWorkerClient({
      ...opts,
      timers: clock,
      backoffMs: [100],
      maxRestarts: 1,
      shutdownGraceMs: 100,
      spawn: (cmd, args) => {
        const c = new FakeZaloChild(700 + kids.length, cmd, args);
        kids.push(c);
        return c;
      },
    }),
  );

  try {
    startZaloWorker({ dataDir: "/data/rs-v4" });
    expect(zaloWorkerState()).toBe("running");
    expect(zaloWorkerStateLabel("running")).toBe("Đang chạy");
    expect(zaloWorkerCanStop("running")).toBe(true);
    expect(zaloWorkerCanStart("running")).toBe(false);
    expect(kids[0]?.command).toBe(ZALO_WORKER_PROGRAM);
    expect(kids[0]?.spawnArgs).toEqual(["--data-dir", "/data/rs-v4"]);

    // Out-of-order id-matched NDJSON replies via callZaloWorker
    const p1 = callZaloWorker("conversationNetwork.sendZaloFriendRequest", {
      channelAccountId: 11,
      conversationId: 501,
      targetUid: "84901234567",
      message: "Xin chào!",
    });
    const p2 = callZaloWorker("zalo.verifySession", { imei: "imei-1" });
    await Promise.resolve();
    const [r1, r2] = kids[0]?.requests ?? [];
    expect(r1?.op).toBe("conversationNetwork.sendZaloFriendRequest");
    expect(r2?.op).toBe("zalo.verifySession");

    kids[0]?.out(`{"id":${r2?.id ?? 0},"ok":{"valid":true}}`);
    kids[0]?.out(
      `{"id":${r1?.id ?? 0},"ok":{"sent":true,"targetUid":"84901234567","channelAccountId":11}}`,
    );
    expect(await p1).toEqual({ sent: true, targetUid: "84901234567", channelAccountId: 11 });
    expect(await p2).toEqual({ valid: true });

    // Unsolicited QR & WSS realtime events pushed straight into emitCoreEvent (including alias bridge)
    kids[0]?.out('{"event":"zalo-qr-generated","data":{"qrPath":"/data/rs-v4/qr-spool/zalo-qr-1.png"}}');
    kids[0]?.out('{"event":"zalo-qr-scanned","data":{"displayName":"Nguyễn An"}}');
    kids[0]?.out('{"event":"zalo-qr-confirmed","data":{"accountKey":"imei-1"}}');
    kids[0]?.out('{"event":"zalo-qr-expired","data":{}}');
    kids[0]?.out('{"event":"zalo-qr-declined","data":{}}');
    kids[0]?.out('{"event":"conversation-delta","data":{"conversationId":501,"message":{"id":99,"textContent":"Alo"}}}');
    kids[0]?.out('{"event":"conversations-changed","data":{"conversationId":501,"reason":"message"}}');
    kids[0]?.out('{"event":"zalo-session-status","data":{"accountKey":"imei-1","status":"connected"}}');
    kids[0]?.out('{"event":"zalo-outreach-progress","data":{"sent":3,"total":10}}');

    const names = heard.map(([n]) => n);
    expect(names).toEqual([
      "zalo-qr-generated",
      "zalo-qr-code",
      "zalo-qr-scanned",
      "zalo-qr-confirmed",
      "zalo-qr-success",
      "zalo-qr-expired",
      "zalo-qr-declined",
      "conversation-delta",
      "conversation-message-delta",
      "conversations-changed",
      "conversation-invalidated",
      "zalo-session-status",
      "zalo-outreach-progress",
    ]);
    // Alias normalization ensures legacy SettingsScreen snake_case fields are populated
    expect(heard[1]?.[1]).toEqual({
      qrPath: "/data/rs-v4/qr-spool/zalo-qr-1.png",
      qr_path: "/data/rs-v4/qr-spool/zalo-qr-1.png",
    });
    expect(heard[2]?.[1]).toEqual({ displayName: "Nguyễn An", display_name: "Nguyễn An" });

    // Crash -> backoff -> restart -> dead -> stop
    kids[0]?.exit({ code: 1, signal: null });
    expect(zaloWorkerState()).toBe("backoff");
    expect(zaloWorkerRestarts()).toBe(1);
    clock.advance(100);
    expect(zaloWorkerState()).toBe("running");
    kids[1]?.exit({ code: 1, signal: null });
    expect(zaloWorkerState()).toBe("dead");
    expect((zaloWorkerProblem() ?? "").includes("gave up")).toBe(true);
    await stopZaloWorker();
    expect(zaloWorkerCanStart(zaloWorkerState())).toBe(true);
  } finally {
    stopLocal();
    stopZaloEv();
    useZaloWorkerFactory(null);
  }
});

// =============================================================================
// 2. Full 12 Zalo Ops + Zalo Outbox Routing vs WhatsApp / Messenger / Email Engine Routing
// =============================================================================

test("all 14 ZALO_WORKER_KEYS and Zalo outbox ops route strictly to rsale-zalo-worker while WA/Messenger/Email/CRM stay on rsale-wa-worker", async () => {
  expect(ZALO_WORKER_KEYS).toHaveLength(14);
  expect(ZALO_OUTBOX_KEYS).toHaveLength(4);
  expect(ENGINE_OUTBOX_KEYS).toHaveLength(5);
  expect(Object.keys(ZALO_WORKER_OPS)).toHaveLength(18);
  expect(ENGINE_BRIDGE_KEYS).toContain("ConversationNetwork.sendZaloFriendRequest");

  const engineCalls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const zaloCalls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];

  useEngineCaller(async (op, args) => {
    engineCalls.push({ op, args });
    return { ok: true, bus: "engine", op };
  });
  useZaloWorkerCaller(async (op, args) => {
    zaloCalls.push({ op, args });
    return { ok: true, bus: "zalo", op };
  });
  clearChannelRoutingCache();

  try {
    // 1) All 12 dedicated Zalo ops -> 100% rsale-zalo-worker, 0 rsale-wa-worker
    await EngineCampaigns.startZaloOutreach(["imei-1"], 5, [101, 102], true, 10, 30, 2);
    await EngineConversationNetwork.searchStickers(501, "hello", 20);
    await EngineConversationNetwork.stickerDetail(501, 77);
    await EngineConversationNetwork.recallMessage({ messageId: 901 });
    await EngineConversationNetwork.setReaction({
      messageId: 901,
      reaction: "heart",
      active: true,
      clientMutationId: "mut-1",
    });
    await EngineConversationNetwork.deepScanGroupMembers(501);
    await EngineConversationNetwork.syncZaloGroupHistory(501);
    await EngineConversationNetwork.sendZaloFriendRequest({
      channelAccountId: 11,
      conversationId: 501,
      targetUid: "84901234567",
      message: "Chào bạn!",
    });
    await EngineZalo.startQrLogin();
    await EngineZalo.deleteSession("imei-1");
    await EngineZalo.verifySession("imei-1");
    await EngineZalo.reconnect("zalo-acc-1");

    expect(engineCalls).toHaveLength(0);
    expect(zaloCalls.map((c) => c.op)).toEqual([
      "campaigns.startZaloOutreach",
      "conversationNetwork.searchStickers",
      "conversationNetwork.stickerDetail",
      "conversationNetwork.recallMessage",
      "conversationNetwork.setReaction",
      "conversationNetwork.deepScanGroupMembers",
      "conversationNetwork.syncZaloGroupHistory",
      "conversationNetwork.sendZaloFriendRequest",
      "zalo.startQrLogin",
      "zalo.deleteSession",
      "zalo.verifySession",
      "zalo.reconnect",
    ]);
    expect(zaloCalls[7]?.args).toEqual({
      channelAccountId: 11,
      conversationId: 501,
      targetUid: "84901234567",
      message: "Chào bạn!",
    });

    // 2) Outbox split: seed Zalo vs WhatsApp / Messenger / Email channel cache
    zaloCalls.length = 0;
    engineCalls.length = 0;
    rememberConversationChannel(501, "zalo", 11);
    rememberMessageChannel(9001, "zalo", 501);
    rememberConversationChannel(502, "whatsapp", 22);
    rememberMessageChannel(9002, "whatsapp", 502);
    rememberConversationChannel(503, "messenger", 33);
    rememberAccountChannel(44, "email");
    rememberConversationChannel(504, "email", 44);

    // Zalo outbox (4 ops) -> rsale-zalo-worker
    await EngineConversationActions.sendMessage({ conversationId: 501, channelAccountId: 11, text: "Hi Zalo" });
    await EngineConversationActions.sendBatch({
      conversationId: 501,
      clientBatchId: "b-zalo",
      parts: [{ clientPartId: "p1", type: "text", text: "Batch Zalo" }],
      messageTag: null,
    });
    await EngineConversationNetwork.startDirect({
      channelAccountId: 11,
      phoneOrExternalId: "84901234567",
      initialMessage: "Chào Zalo",
    });
    await EngineConversationNetwork.forwardMessage({
      clientOperationId: "fwd-zalo",
      sourceMessageId: 9001,
      targetConversationIds: [501],
    });
    // Sticker batch routes to Zalo even on an uncached conversationId
    await EngineConversationActions.sendBatch({
      conversationId: 9999,
      clientBatchId: "b-sticker",
      parts: [{ clientPartId: "s1", type: "sticker", stickerId: 1, cateId: 2, stickerType: 3, url: "https://z.test/s.png" }],
      messageTag: null,
    });

    expect(zaloCalls.map((c) => c.op)).toEqual([
      "conversationActions.sendMessage",
      "conversationActions.sendBatch",
      "conversationNetwork.startDirect",
      "conversationNetwork.forwardMessage",
      "conversationActions.sendBatch",
    ]);
    expect(engineCalls).toHaveLength(0);

    // Non-Zalo outbox (WhatsApp / Messenger / Email) + importGroupMembers + non-Zalo ops -> rsale-wa-worker
    zaloCalls.length = 0;
    await EngineConversationActions.sendMessage({ conversationId: 502, channelAccountId: 22, text: "Hi WA" });
    await EngineConversationActions.sendBatch({
      conversationId: 503,
      clientBatchId: "b-fb",
      parts: [{ clientPartId: "p1", type: "text", text: "Hi FB" }],
      messageTag: "HUMAN_AGENT",
    });
    await EngineConversationNetwork.startDirect({
      channelAccountId: 22,
      phoneOrExternalId: "84988881111",
      initialMessage: "Hello WA",
    });
    await EngineConversationNetwork.forwardMessage({
      clientOperationId: "fwd-wa",
      sourceMessageId: 9002,
      targetConversationIds: [502],
    });
    await EngineConversationActions.sendMessage({ conversationId: 504, channelAccountId: 44, text: "Hi Email" });
    await EngineConversationNetwork.importGroupMembers({
      conversationId: 501,
      members: [{ external_id: "84901234567", display_name: "An" }],
      categoryIds: [],
      groupTitle: "Nhóm Zalo",
      skipExisting: true,
    });
    await EngineConversationNetwork.startWhatsappQr("wa-att-1");
    await EngineGoogleMaps.runtimeStatus();
    await EngineTemplates.testSmtpConnection("smtp.example.com", 587);

    expect(zaloCalls).toHaveLength(0);
    expect(engineCalls.map((c) => c.op)).toEqual([
      "conversationActions.sendMessage",
      "conversationActions.sendBatch",
      "conversationNetwork.startDirect",
      "conversationNetwork.forwardMessage",
      "conversationActions.sendMessage",
      "conversationNetwork.importGroupMembers",
      "conversationNetwork.startWhatsappQr",
      "googleMaps.runtimeStatus",
      "templates.testSmtpConnection",
    ]);
  } finally {
    clearChannelRoutingCache();
    useEngineCaller(null);
    useZaloWorkerCaller(null);
  }
});

test("workerWire cold outbox fallback resolves Zalo vs WhatsApp via local Rul SQLite worker and maps -300..-327 errors", async () => {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  enableWorker(true);

  const engineCalls: string[] = [];
  const zaloCalls: string[] = [];

  const core: WorkerCore = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        if (op === "conversationActions.linkIdentity") {
          throw new WorkerError("APP_ERROR", "identity 0 not found", true);
        }
        if (op === "conversations.directChatAccounts") {
          return [
            { id: 11, channel: "zalo", displayName: "Zalo Sales 1", connectionStatus: "connected" },
            { id: 22, channel: "whatsapp", displayName: "WA Official", connectionStatus: "connected" },
          ];
        }
        if (op === "conversations.inboxTop") {
          return {
            items: [
              {
                key: "conversation:701",
                kind: "group",
                conversationId: 701,
                title: "Nhóm Zalo Cold",
                replyTargets: [{ conversationId: 701, channelAccountId: 11, channel: "zalo", conversationKind: "group" }],
                channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
              },
              {
                key: "conversation:702",
                kind: "group",
                conversationId: 702,
                title: "Nhóm WA Cold",
                replyTargets: [{ conversationId: 702, channelAccountId: 22, channel: "whatsapp", conversationKind: "group" }],
                channels: [{ channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
              },
            ],
            total: 2,
          };
        }
        if (op === "conversations.timeline" && args?.conversationId === 0) return { items: [], nextCursor: null };
        return [];
      },
      openDb: async (path: string): Promise<DbRef> => ({ h: 2, path }),
      closeDb: async () => undefined,
    },
    db: { h: 1, path: "rsale.db" },
  } as unknown as WorkerCore;

  try {
    const wired = await connectWorker({
      start: async () => core,
      engineCall: async (op) => {
        engineCalls.push(op);
        return { conversationId: 702 };
      },
      zaloCall: async (op, args) => {
        zaloCalls.push(op);
        if (op === "conversationNetwork.sendZaloFriendRequest" && args?.targetUid === "rate_limited_uid") {
          throw new WorkerError(-308, "zalo friend request rate limited", true);
        }
        return { sent: true, targetUid: String(args?.targetUid ?? ""), channelAccountId: 11, conversationId: 701 };
      },
    });
    expect(wired.keys).toContain("ConversationNetwork.sendZaloFriendRequest");

    // Cold cache: direct startDirect resolves account 11 (Zalo) vs 22 (WhatsApp) through SQLite worker!
    clearChannelRoutingCache();
    await ConversationNetwork.startDirect({ channelAccountId: 11, phoneOrExternalId: "0901", initialMessage: "hi" });
    await ConversationNetwork.startDirect({ channelAccountId: 22, phoneOrExternalId: "0902", initialMessage: "hi" });

    // Cold cache: sendMessage resolves conversation 701 (Zalo) vs 702 (WhatsApp) via inboxTop fallback!
    clearChannelRoutingCache();
    await ConversationActions.sendMessage({ conversationId: 701, channelAccountId: 11, text: "cold zalo" });
    await ConversationActions.sendMessage({ conversationId: 702, channelAccountId: 22, text: "cold wa" });

    expect(zaloCalls).toEqual(["conversationNetwork.startDirect", "conversationActions.sendMessage"]);
    expect(engineCalls).toEqual(["conversationNetwork.startDirect", "conversationActions.sendMessage"]);

    // Pure helpers + CoreError mapping (-308 -> provider_rate_limited)
    expect(defaultZaloFriendGreeting("Nguyễn Văn An")).toBe("Xin chào Nguyễn Văn An, mình kết bạn qua Zalo nhé!");
    expect(defaultZaloFriendGreeting("@Trần Bình")).toBe("Xin chào Trần Bình, mình kết bạn qua Zalo nhé!");
    const target: GroupMemberProfileTarget = {
      conversationId: 701,
      channel: "zalo",
      accountId: 11,
      identityId: 801,
      externalId: "rate_limited_uid",
      displayName: "Nguyễn Văn An",
    };
    const plan = await resolveZaloFriendRequest(target);
    expect(plan).toEqual({
      kind: "compose",
      accounts: [{ id: 11, channel: "zalo", displayName: "Zalo Sales 1", connectionStatus: "connected" }],
      defaultAccountId: 11,
    });
    let caught: unknown = null;
    try {
      await sendMemberZaloFriendRequest(target, 11, "Xin chào");
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof CoreError).toBe(true);
    expect((caught as CoreError).code).toBe("provider_rate_limited");
    expect(await Zalo.verifySession("imei-1")).toBeDefined();
  } finally {
    await disconnectWorker({ stop: async () => undefined });
    resetRoute();
  }
});

// =============================================================================
// 3. Headless NSH Molecular UI E2E: ConversationScreen -> GroupMemberProfileModal "Kết bạn Zalo"
// =============================================================================

interface Mol370Rig {
  sys: FakeSystem;
  zaloCalls: Array<{ op: string; args: Record<string, unknown> }>;
  engineCalls: Array<{ op: string; args: Record<string, unknown> }>;
  failNextFriendRequest: { code: number; message: string } | null;
}

function createUiRig(): Mol370Rig {
  const sys = fakeSystem("linux");
  sys.dataDir = `/tmp/rs-mol-370-ui-data-${Date.now()}`;
  return {
    sys,
    zaloCalls: [],
    engineCalls: [],
    failNextFriendRequest: null,
  };
}

async function openIssue370App(rig: Mol370Rig) {
  const inboxRows = [
    {
      key: "conversation:501",
      kind: "group",
      conversationId: 501,
      title: "Nhóm Zalo VIP",
      lastMessagePreview: "Xin chào nhóm",
      lastMessageAt: "2026-12-15T00:10:00Z",
      unreadCount: 0,
      channels: [{ channel: "zalo", messageCount: 2, unreadCount: 0 }],
      replyTargets: [{ conversationId: 501, channelAccountId: 11, channel: "zalo", conversationKind: "group" }],
    },
    {
      key: "conversation:502",
      kind: "group",
      conversationId: 502,
      title: "Nhóm WhatsApp Sales",
      lastMessagePreview: "Hello WA",
      lastMessageAt: "2026-12-15T00:09:00Z",
      unreadCount: 0,
      channels: [{ channel: "whatsapp", messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: 502, channelAccountId: 22, channel: "whatsapp", conversationKind: "group" }],
    },
  ];

  const groupMembersByConv: Record<number, unknown[]> = {
    501: [
      {
        identity_id: 801,
        external_id: "84901234567",
        display_name: "Nguyễn Văn An",
        avatar_url: null,
        participant_role: "admin",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
      {
        identity_id: 802,
        external_id: null,
        display_name: "Lê Ẩn UID",
        avatar_url: null,
        participant_role: "member",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
    ],
    502: [
      {
        identity_id: 901,
        external_id: "84988881111@s.whatsapp.net",
        display_name: "Hoàng WhatsApp",
        avatar_url: null,
        participant_role: "member",
        lead_id: null,
        lead_name: null,
        categories: [],
      },
    ],
  };

  const timelines: Record<number, unknown[]> = {
    501: [
      {
        id: 5011,
        conversationId: 501,
        channel: "zalo",
        direction: "inbound",
        senderIdentityId: 801,
        senderExternalId: "84901234567",
        senderDisplayName: "Nguyễn Văn An",
        contentType: "text",
        textContent: "Nhờ @Lê Ẩn UID kiểm tra báo giá nhé",
        mentions: [
          {
            pos: 4,
            len: "@Lê Ẩn UID".length,
            targetIdentityId: 802,
            externalId: null,
            displayName: "Lê Ẩn UID",
            isAll: false,
          },
        ],
        occurredAt: "2026-12-15T00:10:00Z",
        status: "received",
      },
    ],
    502: [
      {
        id: 5021,
        conversationId: 502,
        channel: "whatsapp",
        direction: "inbound",
        senderIdentityId: 901,
        senderExternalId: "84988881111@s.whatsapp.net",
        senderDisplayName: "Hoàng WhatsApp",
        contentType: "text",
        textContent: "Xin chào nhóm WhatsApp",
        occurredAt: "2026-12-15T00:09:00Z",
        status: "received",
      },
    ],
  };

  const accounts = [
    { id: 11, channel: "zalo", displayName: "Zalo Sales 1", connectionStatus: "connected" },
    { id: 12, channel: "zalo", displayName: "Zalo CSKH 2", connectionStatus: "connected" },
    { id: 22, channel: "whatsapp", displayName: "WA Official", connectionStatus: "connected" },
  ];

  const baseModules = gapModules(rig.sys);
  const prevProcess = (baseModules.process ?? {}) as Record<string, unknown>;
  const origRun = prevProcess["default.run"] as ((p: string, a: string[], o?: unknown) => Promise<unknown>) | undefined;

  const modules: Record<string, Record<string, unknown>> = {
    ...baseModules,
    process: {
      ...prevProcess,
      "default.dataDir": rig.sys.dataDir,
      "default.platform": "linux",
      "default.run": async (program: string, args: string[] = []) => {
        if (program !== MOL_370_RPC) {
          return origRun ? origRun(program, args) : { code: 0, signal: null, stdout: "", stderr: "" };
        }
        const req = JSON.parse(args[0] ?? "{}") as {
          bus: "worker" | "engine" | "zalo" | "event";
          op: string;
          args: Record<string, unknown>;
        };
        try {
          let value: unknown = null;
          if (req.bus === "event") {
            value = [];
          } else if (req.bus === "worker") {
            const op = req.op;
            if (op === "conversationActions.linkIdentity") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({ ok: false, workerCode: "APP_ERROR", message: "identity 0 not found", fatal: true }),
                stderr: "",
              };
            }
            if (op === "conversations.inboxTop") value = { items: inboxRows, total: inboxRows.length };
            else if (op === "conversations.inboxPage") value = inboxRows;
            else if (op === "conversations.directChatAccounts") value = accounts;
            else if (op === "conversations.markRead") value = { changed: 1, conversationIds: [] };
            else if (op === "conversations.timeline") {
              const cid = Number(req.args.conversationId ?? 0);
              value = { items: timelines[cid] ?? [], nextBefore: null };
            } else if (op === "conversationActions.pinnedMessages") {
              value = [];
            } else if (op === "conversationNetwork.groupMembers") {
              const cid = Number(req.args.conversationId ?? 0);
              value = groupMembersByConv[cid] ?? [];
            } else if (op === "settings.currency") value = "VND";
            else if (op === "settings.language") value = "vi";
            else if (op === "settings.tray") value = { close_to_tray: true, dnd_enabled: false };
            else if (op === "settings.notifications") value = { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false };
            else if (op === "googleMapsMore.countryStatus") value = { status: "ready" };
            else value = [];
          } else if (req.bus === "zalo") {
            rig.zaloCalls.push({ op: req.op, args: req.args });
            if (req.op === "conversationNetwork.sendZaloFriendRequest") {
              if (rig.failNextFriendRequest !== null) {
                const f = rig.failNextFriendRequest;
                rig.failNextFriendRequest = null;
                return {
                  code: 0,
                  signal: null,
                  stdout: JSON.stringify({ ok: false, workerCode: f.code, message: f.message, fatal: true }),
                  stderr: "",
                };
              }
              value = {
                sent: true,
                targetUid: String(req.args.targetUid ?? ""),
                channelAccountId: Number(req.args.channelAccountId ?? 11),
              };
            } else {
              value = { ok: true };
            }
          } else if (req.bus === "engine") {
            rig.engineCalls.push({ op: req.op, args: req.args });
            if (req.op === "license.status" || req.op === "license.refresh") {
              value = {
                configured: false,
                verified: false,
                hardware: { hardware_id: "HWID-370", hostname: "test", os_info: "linux" },
                user: null,
                verification: { allowed: true, reason: "unconfigured" },
                devices: [],
                active_payment: null,
                polling: false,
              };
            } else if (req.op === "conversationActions.messageReactions") {
              value = {};
            } else {
              value = { ok: true };
            }
          }
          return { code: 0, signal: null, stdout: JSON.stringify({ ok: true, value }), stderr: "" };
        } catch (e) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ ok: false, workerCode: "APP_ERROR", message: String(e), fatal: true }),
            stderr: "",
          };
        }
      },
    },
  };

  const app = await open("./harness/MolIssue370App.tsx", { modules: modules as OpenOptions["modules"] });
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-conversation:501", { timeout: 8000 });
  return app;
}

const has = (app: Awaited<ReturnType<typeof openIssue370App>>, text: string) =>
  app.texts().some((t) => t.includes(text));

test("RS-V4 #370 UI E2E: GroupMemberProfileModal 'Kết bạn Zalo' handles multi-account send, missing UID hint, API error retry, and hides on WhatsApp", async () => {
  const rig = createUiRig();
  const app = await openIssue370App(rig);

  // 1. Open Zalo group -> click sender "Nguyễn Văn An" (has UID 84901234567)
  await app.press("id:inbox-conversation:501");
  await app.waitFor("id:msg-sender-5011", { timeout: 6000 });
  await app.press("id:msg-sender-5011");
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  await app.waitUntil(() => has(app, "Nguyễn Văn An") && has(app, "84901234567"), { timeout: 4000 });
  expect(app.shows("id:member-profile-friend-request")).toBe(true);
  expect(has(app, "Kết bạn Zalo")).toBe(true);

  // 2. Click "Kết bạn Zalo" -> opens inline greeting composer with 2 Zalo accounts (preferring account 11)
  await app.press("id:member-profile-friend-request");
  await app.waitFor("id:member-profile-friend-composer", { timeout: 4000 });
  expect(app.shows("id:member-profile-friend-account-11")).toBe(true);
  expect(app.shows("id:member-profile-friend-account-12")).toBe(true);

  // 3. Simulate Zalo API error (-301 account_disconnected) on first send -> shows error banner & stays retryable
  rig.failNextFriendRequest = { code: -301, message: "zalo account 12 offline" };
  await app.press("id:member-profile-friend-account-12");
  await app.press("id:member-profile-friend-send");
  await app.waitFor("id:member-profile-error", { timeout: 4000 });
  expect(has(app, "Tài khoản kênh chưa kết nối")).toBe(true);
  const firstAttempt = rig.zaloCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest");
  expect(firstAttempt).toHaveLength(1);
  expect(firstAttempt[0]?.args).toEqual({
    channelAccountId: 12,
    conversationId: 501,
    targetUid: "84901234567",
    message: "Xin chào Nguyễn Văn An, mình kết bạn qua Zalo nhé!",
  });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest")).toHaveLength(0);

  // 4. Retry on account 11 with appended greeting -> succeeds via rsale-zalo-worker, button flips to "Đã gửi lời mời"
  await app.press("id:member-profile-friend-account-11");
  await app.type("id:member-profile-friend-input", " Cảm ơn anh!");
  await app.press("id:member-profile-friend-send");
  await app.waitUntil(() => has(app, "Đã gửi lời mời") && has(app, "Đã gửi lời mời kết bạn Zalo."), { timeout: 4000 });
  expect(app.shows("id:member-profile-friend-composer")).toBe(false);

  const friendCalls = rig.zaloCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest");
  expect(friendCalls).toHaveLength(2);
  expect(friendCalls[1]?.args).toEqual({
    channelAccountId: 11,
    conversationId: 501,
    targetUid: "84901234567",
    message: "Xin chào Nguyễn Văn An, mình kết bạn qua Zalo nhé! Cảm ơn anh!",
  });
  expect(rig.engineCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest")).toHaveLength(0);

  // Disabled "Đã gửi lời mời" button cannot be pressed again (prevents double-send)
  await expect(app.press("id:member-profile-friend-request")).rejects.toThrow("disabled");
  expect(rig.zaloCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest")).toHaveLength(2);

  await app.press("id:group-member-profile-modal-close");
  await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });

  // 5. Click @mention "Lê Ẩn UID" (Zalo member missing externalId) -> disabled button + clear deep-scan hint
  await app.waitFor("id:msg-mention-5011", { timeout: 4000 });
  await app.press("id:msg-mention-5011");
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  await app.waitUntil(() => has(app, "Lê Ẩn UID"), { timeout: 4000 });
  expect(app.shows("id:member-profile-friend-request")).toBe(true);
  expect(app.shows("id:member-profile-friend-uid-hint")).toBe(true);
  expect(has(app, ZALO_MISSING_UID_FRIEND_HINT)).toBe(true);
  await expect(app.press("id:member-profile-friend-request")).rejects.toThrow("disabled");
  expect(app.shows("id:member-profile-friend-composer")).toBe(false);
  expect(rig.zaloCalls.filter((c) => c.op === "conversationNetwork.sendZaloFriendRequest")).toHaveLength(2);

  await app.press("id:group-member-profile-modal-close");
  await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });

  // 6. Live composer send in Zalo group -> routes to rsale-zalo-worker (not rsale-wa-worker)
  await app.type("id:composer", "Chào cả nhóm Zalo!");
  await app.press("id:send");
  await app.waitUntil(
    () => rig.zaloCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 501),
    { timeout: 4000 },
  );
  expect(rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 501)).toBe(
    false,
  );

  // 7. Switch to WhatsApp group -> GroupMemberProfileModal hides "Kết bạn Zalo" & composer send routes to rsale-wa-worker
  await app.press("id:inbox-conversation:502");
  await app.waitFor("id:msg-sender-5021", { timeout: 6000 });
  await app.press("id:msg-sender-5021");
  await app.waitFor("id:group-member-profile-modal", { timeout: 4000 });
  await app.waitUntil(() => has(app, "Hoàng WhatsApp"), { timeout: 4000 });
  expect(app.shows("id:member-profile-friend-request")).toBe(false);
  await app.press("id:group-member-profile-modal-close");
  await app.waitFor("id:group-member-profile-modal", { state: "gone", timeout: 4000 });

  await app.type("id:composer", "Hello WhatsApp group!");
  await app.press("id:send");
  await app.waitUntil(
    () => rig.engineCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 502),
    { timeout: 4000 },
  );
  expect(rig.zaloCalls.some((c) => c.op === "conversationActions.sendMessage" && c.args.conversationId === 502)).toBe(
    false,
  );
});
