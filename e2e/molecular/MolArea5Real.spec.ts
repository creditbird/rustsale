/**
 * RS-V4 #335 — Real-process molecular E2E suite for Area 5 (`Hội thoại`: `ConversationScreen` + 12 modals/components).
 *
 * Drives the REAL `/opt/rsale/rsale-rul-worker` and `/opt/rsale/rsale-engine`
 * (`--secret-store file --secrets-dir /tmp/rs-mol-alice-.../secrets --data-dir /tmp/rs-mol-alice-...`)
 * through `connectWorker` (`routeAll = false`) across `convWorker`, `networkWorker`, `quickWorker`,
 * `crmWorker`, `engineBridge`, `mediaBridge`, `mediaSpool`, and `gapShims`.
 *
 * Gracefully skips when `/opt/rsale/*` binaries are absent (pure-TSX CI runners).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  area5BinariesExist,
  assertArea5Sandbox,
  startArea5RealStack,
  type Area5RealStack,
} from "./area5Harness";

const binariesReady = await area5BinariesExist();
const suite = binariesReady ? describe : describe.skip;

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG_B64}`;
const TINY_PNG_BYTES = Uint8Array.from(Buffer.from(TINY_PNG_B64, "base64"));

async function expectError(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown };
    return { code: String(err?.code ?? ""), message: String(err?.message ?? e) };
  }
  throw new Error("expected promise to reject");
}

function p99Of(samplesMs: number[]): number {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.99) - 1));
  return sorted[idx] ?? 0;
}

suite("Area 5 (Hội thoại) · Real rsale-rul-worker + rsale-engine (routeAll = false, RS #335)", () => {
  let s: Area5RealStack;
  const sandboxDir = `/tmp/rs-mol-alice-real5-${Date.now()}`;
  const realUserDataDir = "/home/arch/.local/share/rsale";
  let realUserDataMtimeBefore: number | null = null;

  const withSql = <T>(fn: (db: Database) => T, readonly = false): T => {
    const db = new Database(s.dbPath, readonly ? { readonly: true } : undefined);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      return fn(db);
    } finally {
      db.close();
    }
  };

  beforeAll(async () => {
    if (existsSync(realUserDataDir)) {
      realUserDataMtimeBefore = statSync(realUserDataDir).mtimeMs;
    }
    s = await startArea5RealStack(sandboxDir);
  }, 60_000);

  afterAll(async () => {
    await s?.stop();
    if (realUserDataMtimeBefore !== null && existsSync(realUserDataDir)) {
      expect(statSync(realUserDataDir).mtimeMs).toBe(realUserDataMtimeBefore);
    }
  });

  test("1. Sandbox & keyring isolation + 168-key wiring with routeAll = false", async () => {
    expect(() => assertArea5Sandbox("/home/arch/.local/share/rsale")).toThrow();
    expect(() => assertArea5Sandbox("/tmp/rs-mol-alice-x/../escape")).toThrow();

    expect(s.wiredNotes).toEqual([]);
    expect(s.wiredKeys.length).toBe(168);
    for (const key of [
      "Conversations.directChatAccounts",
      "Conversations.inboxPage",
      "Conversations.timeline",
      "Conversations.markRead",
      "ConversationActions.contactTimeline",
      "ConversationActions.identityTimeline",
      "ConversationActions.pinMessage",
      "ConversationActions.unpinMessage",
      "ConversationActions.pinnedMessages",
      "ConversationActions.quickTemplates",
      "ConversationActions.createQuickTemplate",
      "ConversationActions.updateQuickTemplate",
      "ConversationActions.deleteQuickTemplate",
      "ConversationActions.markQuickTemplateUsed",
      "ConversationActions.linkIdentity",
      "ConversationActions.unlinkIdentity",
      "ConversationActions.relinkLead",
      "ConversationActions.unlinkLead",
      "ConversationActions.deleteConversation",
      "ConversationActions.sendMessage",
      "ConversationActions.sendBatch",
      "ConversationNetwork.startDirect",
      "ConversationNetwork.forwardMessage",
      "ConversationNetwork.setReaction",
      "ConversationNetwork.recallMessage",
      "ConversationNetwork.searchStickers",
      "ConversationNetwork.stickerDetail",
      "ConversationNetwork.groupMembers",
      "ConversationNetwork.deepScanGroupMembers",
      "ConversationNetwork.syncZaloGroupHistory",
      "ConversationNetwork.sendZaloFriendRequest",
      "ConversationNetwork.importGroupMembers",
      "ConversationNetwork.pickAndStageAttachments",
      "ConversationNetwork.stageClipboardImageFromSystem",
      "ConversationNetwork.readStagedImageDataUrl",
      "ConversationNetwork.discardStagedAttachment",
      "ConversationNetwork.downloadAttachment",
      "ConversationNetwork.attachmentMediaDataUrl",
      "Zalo.accounts",
      "Leads.add",
      "Leads.page",
      "Leads.details",
      "Categories.forLead",
    ]) {
      expect(s.backendFor(key)).toBe("rul");
    }

    const lic = (await s.engine.call("license.status", {})) as Record<string, unknown>;
    expect(lic.user).toBeNull();
    expect(lic.verified).toBe(false);
    for (const ev of s.events.filter((e) => e.name === "license-changed")) {
      const serialized = JSON.stringify(ev.payload);
      expect(serialized).not.toContain("@");
      expect(serialized).not.toContain('"plan_id":"pro"');
    }
  });

  test("2. directChatAccounts, Zalo.accounts, startDirect (-311/-312/ok), inbox filters, pagination & markRead", async () => {
    withSql((db) => {
      db.run(
        `INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, enabled, created_at, updated_at)
         VALUES
           (101, 'zalo', 'imei_mol5_1', 'Zalo Mol5 Official', 'disconnected', 1, datetime('now'), datetime('now')),
           (102, 'whatsapp', 'wa_mol5_2', 'WhatsApp Mol5', 'disconnected', 1, datetime('now'), datetime('now'))`,
      );
      db.run(
        `INSERT INTO zalo_sessions (imei, user_agent, cookies_json, language, display_name, auth_status, channel_account_id)
         VALUES ('imei_mol5_1', 'Mozilla/5.0', '{}', 'vi', 'Zalo Mol5 Official', 'ok', 101)`,
      );
    });

    const directAccs = (await s.callFacade("Conversations", "directChatAccounts")) as Array<Record<string, unknown>>;
    expect(directAccs.length).toBe(2);
    expect(directAccs[0]).toMatchObject({
      id: 101,
      channel: "zalo",
      displayName: "Zalo Mol5 Official",
      connectionStatus: "disconnected",
    });

    const zaloAccs = (await s.callFacade("Zalo", "accounts")) as Array<Record<string, unknown>>;
    expect(zaloAccs.length).toBe(1);
    expect(zaloAccs[0]).toMatchObject({
      accountKey: "imei_mol5_1",
      displayName: "Zalo Mol5 Official",
      authStatus: "ok",
      runtimeStatus: "disconnected",
    });

    // Error codes on real `rsale-engine`: `-311` (`invalid_request`) and `-312` (`not_found`)
    const badTarget = await expectError(
      s.callFacade("ConversationNetwork", "startDirect", {
        channelAccountId: 101,
        phoneOrExternalId: "   ",
        initialMessage: "Xin chào",
      }),
    );
    expect(badTarget.code).toBe("invalid_request");

    const missingAcc = await expectError(
      s.callFacade("ConversationNetwork", "startDirect", {
        channelAccountId: 9999,
        phoneOrExternalId: "0912345678",
        initialMessage: "Xin chào",
      }),
    );
    expect(missingAcc.code).toBe("not_found");

    // Start two real direct conversations across Zalo and WhatsApp
    const startedZalo = (await s.callFacade("ConversationNetwork", "startDirect", {
      channelAccountId: 101,
      phoneOrExternalId: "0912345678",
      displayName: "Khách Zalo Thực",
      initialMessage: "Chào anh trên Zalo",
    })) as { id: number; conversationId: number };
    expect(startedZalo.conversationId).toBeGreaterThan(0);

    const startedWa = (await s.callFacade("ConversationNetwork", "startDirect", {
      channelAccountId: 102,
      phoneOrExternalId: "84987654321",
      displayName: "Khách WhatsApp Thực",
      initialMessage: "Chào chị trên WhatsApp",
    })) as { id: number; conversationId: number };
    expect(startedWa.conversationId).toBeGreaterThan(0);

    // Verify realtime engine events emitted `camelCase` `conversationId`
    expect(
      s.events.some(
        (ev) =>
          (ev.name === "conversation-invalidated" || ev.name === "conversation-message-delta") &&
          typeof (ev.payload as { conversationId?: unknown })?.conversationId === "number",
      ),
    ).toBe(true);

    // Insert an unread inbound message on `startedZalo` and verify `unreadOnly`, channel filters, search, cursor page 1->2, and `markRead`
    const futureIso = new Date(Date.now() + 5_000).toISOString();
    const inboundMsgId = withSql((db) => {
      const res = db.run(
        `INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status)
         VALUES (?, 'inbound', 'text', 'Tin khách chưa đọc trên Zalo', ?, 'received')`,
        [startedZalo.conversationId, futureIso],
      );
      return Number(res.lastInsertRowid);
    });

    const allPage = (await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, null, 40)) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    expect(allPage.total).toBe(2);

    const unreadPage = (await s.callFacade(
      "Conversations",
      "inboxPage",
      { unreadOnly: true, sort: "recent" },
      null,
      40,
    )) as { items: Array<Record<string, unknown>>; total: number };
    expect(unreadPage.total).toBe(1);
    const zaloInboxKey = String(unreadPage.items[0]?.key ?? "");
    expect(zaloInboxKey.startsWith("identity:")).toBe(true);

    // Pin Bug A5-6: real Rul worker currently returns `participants: []` for `kind: "unknown"` rows
    expect(unreadPage.items[0]?.participants).toEqual([]);

    const waOnly = (await s.callFacade(
      "Conversations",
      "inboxPage",
      { channel: "whatsapp", sort: "recent" },
      null,
      40,
    )) as { total: number };
    expect(waOnly.total).toBe(1);

    const zaloOnly = (await s.callFacade(
      "Conversations",
      "inboxPage",
      { channel: "zalo", sort: "recent" },
      null,
      40,
    )) as { total: number };
    expect(zaloOnly.total).toBe(1);

    const searchHit = (await s.callFacade(
      "Conversations",
      "inboxPage",
      { search: "WhatsApp Thực", sort: "recent" },
      null,
      40,
    )) as { total: number };
    expect(searchHit.total).toBe(1);

    // Cursor pagination (`limit: 1` -> `nextCursor` -> page 2)
    const p1 = (await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, null, 1)) as {
      items: Array<{ key: string }>;
      nextCursor: string | null;
    };
    expect(p1.items.length).toBe(1);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = (await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, p1.nextCursor, 1)) as {
      items: Array<{ key: string }>;
    };
    expect(p2.items.length).toBe(1);
    expect(p2.items[0]?.key).not.toBe(p1.items[0]?.key);

    // `Conversations.markRead` marks inbound message `'read'` in real SQLite so unread count drops to 0
    await s.callFacade("Conversations", "markRead", zaloInboxKey);
    const msgStatusInDb = withSql(
      (db) =>
        (db.query("SELECT status FROM messages WHERE id = ?").get(inboundMsgId) as { status: string }).status,
      true,
    );
    expect(msgStatusInDb).toBe("read");
    const unreadAfter = (await s.callFacade(
      "Conversations",
      "inboxPage",
      { unreadOnly: true, sort: "recent" },
      null,
      40,
    )) as { total: number };
    expect(unreadAfter.total).toBe(0);
  });

  test("3. Lead linking, multi-channel contactTimeline, pins, reply quote, engine -301 codes & Bug A5-1 reactions check", async () => {
    const inbox = (await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, null, 10)) as {
      items: Array<{
        key: string;
        identityId?: number;
        replyTargets: Array<{ conversationId: number; channel: string; channelAccountId: number }>;
      }>;
    };
    const zaloItem = inbox.items.find((i) => i.replyTargets.some((t) => t.channel === "zalo"))!;
    const waItem = inbox.items.find((i) => i.replyTargets.some((t) => t.channel === "whatsapp"))!;
    const zaloConvId = zaloItem.replyTargets[0]!.conversationId;
    const waConvId = waItem.replyTargets[0]!.conversationId;

    // Create a CRM Lead and link BOTH Zalo & WhatsApp identities to it -> multi-channel customer!
    const leadId = (await s.callFacade("Leads", "add", {
      name: "Khách Đa Kênh Hợp Nhất",
      company: "CreditBird Real",
      status: "Qualified",
      phone: "0912345678",
    })) as number;
    expect(leadId).toBeGreaterThan(0);

    await s.callFacade("ConversationActions", "linkIdentity", {
      identityId: zaloItem.identityId,
      leadId,
    });
    await s.callFacade("ConversationActions", "linkIdentity", {
      identityId: waItem.identityId,
      leadId,
    });

    // Multi-channel `contactTimeline` filters by `["zalo"]` vs `["zalo", "whatsapp"]`
    const bothTl = (await s.callFacade(
      "ConversationActions",
      "contactTimeline",
      leadId,
      ["zalo", "whatsapp"],
      null,
      50,
    )) as { items: Array<{ id: number; channel: string }> };
    expect(bothTl.items.length).toBe(3);

    const zaloOnlyTl = (await s.callFacade(
      "ConversationActions",
      "contactTimeline",
      leadId,
      ["zalo"],
      null,
      50,
    )) as { items: Array<{ id: number; channel: string }> };
    expect(zaloOnlyTl.items.length).toBe(2);
    const rootMsgId = zaloOnlyTl.items[0]!.id;

    // Pin & unpin message on real SQLite via `ConversationActions.pinMessage` / `pinnedMessages` / `unpinMessage`
    await s.callFacade("ConversationActions", "pinMessage", {
      conversationId: zaloConvId,
      messageId: rootMsgId,
      pinnedBy: "Alice QA",
    });
    const pins = (await s.callFacade("ConversationActions", "pinnedMessages", zaloConvId)) as Array<{
      messageId: number;
      pinnedBy: string;
    }>;
    expect(pins.length).toBe(1);
    expect(pins[0]?.messageId).toBe(rootMsgId);

    await s.callFacade("ConversationActions", "unpinMessage", {
      conversationId: zaloConvId,
      messageId: rootMsgId,
    });
    const pinsAfter = (await s.callFacade("ConversationActions", "pinnedMessages", zaloConvId)) as unknown[];
    expect(pinsAfter).toEqual([]);

    // `sendBatch` queues a real quoted reply in `messages` (`reply_to_message_id = rootMsgId`),
    // while `sendMessage` checks connection target up front and returns `-301` (`account_disconnected`)!
    const queuedBatch = (await s.callFacade("ConversationActions", "sendBatch", {
      conversationId: zaloConvId,
      clientBatchId: `mol5-reply-${Date.now()}`,
      replyToMessageId: rootMsgId,
      parts: [{ clientPartId: "p1", type: "text", text: "Trả lời trích dẫn lưu vào outbox" }],
    })) as { messages?: Array<{ id: number }> };
    expect((queuedBatch.messages ?? []).length).toBe(1);

    const sendErr = await expectError(
      s.callFacade("ConversationActions", "sendMessage", {
        conversationId: zaloConvId,
        channelAccountId: 101,
        text: "Gửi trực tiếp khi tài khoản offline",
      }),
    );
    expect(sendErr.code).toBe("account_disconnected");

    const reactErr = await expectError(
      s.callFacade("ConversationNetwork", "setReaction", {
        messageId: rootMsgId,
        reaction: "heart",
        active: true,
        clientMutationId: `mut-${Date.now()}`,
      }),
    );
    expect(["account_disconnected", "invalid_request", "reaction_not_supported"]).toContain(reactErr.code);

    const stickerErr = await expectError(
      s.callFacade("ConversationNetwork", "searchStickers", zaloConvId, "xin chao", 12),
    );
    expect(["account_disconnected", "provider_failure"]).toContain(stickerErr.code);

    const recallErr = await expectError(
      s.callFacade("ConversationNetwork", "recallMessage", {
        messageId: rootMsgId,
        clientMutationId: `recall-${Date.now()}`,
      }),
    );
    expect(["recall_not_allowed", "account_disconnected", "provider_failure"]).toContain(recallErr.code);

    if (s.zaloWorker !== null) {
      const friendErr = await expectError(
        s.callFacade("ConversationNetwork", "sendZaloFriendRequest", {
          channelAccountId: 101,
          conversationId: zaloConvId,
          targetUid: "0912345678",
          message: "Xin chào anh trên Zalo!",
        }),
      );
      expect(["account_disconnected", "not_found", "provider_failure", "invalid_request"]).toContain(friendErr.code);
    }

    // A5-1 fixed: the Rul worker timeline has no `reactions`, so `convWorker.ts` asks the engine
    // (`conversationActions.messageReactions`) and puts them back. A reopen or refresh keeps the pill.
    withSql((db) => {
      db.run(
        `INSERT INTO message_reactions (message_id, actor_external_id, reaction, count, reacted_at)
         VALUES (?, 'self:101', 'heart', 1, datetime('now'))`,
        [rootMsgId],
      );
    });
    const rawTl = (await s.callFacade("Conversations", "timeline", zaloConvId, null, 20)) as {
      items: Array<Record<string, unknown>>;
    };
    const msgWithReaction = rawTl.items.find((m) => m.id === rootMsgId);
    expect(msgWithReaction).toBeDefined();
    // The installed engine may predate the op (`-104`): then the page stays as the Rul worker gave it.
    const engineHasOp = await s.engine
      .call("conversationActions.messageReactions", { messageIds: [] })
      .then(() => true, (e: unknown) => (e as { code?: unknown })?.code !== -104);
    if (!engineHasOp) {
      expect(msgWithReaction?.reactions).toBeUndefined();
      void waConvId;
      return;
    }
    const reactions = msgWithReaction?.reactions as Array<{ reactionIcon: string; count: number }> | undefined;
    expect(reactions).toHaveLength(1);
    expect(reactions?.[0]?.reactionIcon).toBe("❤️");
    expect(reactions?.[0]?.count).toBe(1);
    // The other timelines of the same conversation answer the same groups.
    const again = (await s.callFacade("Conversations", "timeline", zaloConvId, null, 20)) as {
      items: Array<Record<string, unknown>>;
    };
    expect(again.items.find((m) => m.id === rootMsgId)?.reactions).toEqual(reactions);
    void waConvId;
  });

  test("4. QuickTemplates CRUD, active filter, usage counter & duplicate shortcut rejection", async () => {
    const created = (await s.callFacade("ConversationActions", "createQuickTemplate", {
      shortcut: "banggia",
      title: "Bảng giá chuẩn",
      bodyText: "Em gửi anh/chị bảng giá mới nhất.",
      category: "Sales",
    })) as { id: number; shortcut: string; isActive: boolean; usageCount: number };
    expect(created.id).toBeGreaterThan(0);
    expect(created.shortcut).toBe("banggia");
    expect(created.isActive).toBe(true);

    // Duplicate shortcut conflict
    const dupErr = await expectError(
      s.callFacade("ConversationActions", "createQuickTemplate", {
        shortcut: "banggia",
        title: "Trùng phím tắt",
        bodyText: "Nội dung trùng",
      }),
    );
    expect(dupErr.message.toLowerCase()).toContain("shortcut");

    await s.callFacade("ConversationActions", "markQuickTemplateUsed", { id: created.id });
    const updated = (await s.callFacade("ConversationActions", "updateQuickTemplate", {
      id: created.id,
      shortcut: "banggia",
      title: "Bảng giá chuẩn (Tạm tắt)",
      bodyText: "Em gửi anh/chị bảng giá mới nhất.",
      category: "Sales",
      isActive: false,
    })) as { isActive: boolean; usageCount: number; title: string };
    expect(updated.usageCount).toBe(1);
    expect(updated.isActive).toBe(false);

    // Active-only read excludes inactive template; `includeInactive: true` includes it
    const activeOnly = (await s.callFacade("ConversationActions", "quickTemplates", {
      includeInactive: false,
    })) as Array<{ id: number }>;
    expect(activeOnly.some((t) => t.id === created.id)).toBe(false);

    const withInactive = (await s.callFacade("ConversationActions", "quickTemplates", {
      includeInactive: true,
    })) as Array<{ id: number }>;
    expect(withInactive.some((t) => t.id === created.id)).toBe(true);

    await s.callFacade("ConversationActions", "deleteQuickTemplate", { id: created.id });
    const afterDel = (await s.callFacade("ConversationActions", "quickTemplates", {
      includeInactive: true,
    })) as Array<{ id: number }>;
    expect(afterDel.some((t) => t.id === created.id)).toBe(false);
  });

  test("5. Real attachment staging, thumbnail dataUrl, clipboard stage/discard, downloadAttachment & saveAttachmentAs", async () => {
    const { saveAttachmentAs } = await import("../../app/stores/gapShims");
    const inbox = (await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, null, 10)) as {
      items: Array<{ replyTargets: Array<{ conversationId: number }> }>;
    };
    const convId = inbox.items[0]!.replyTargets[0]!.conversationId;

    // 1) Pick & stage real PNG via `ConversationNetwork.pickAndStageAttachments` -> `attachment-spool` -> `rsale-engine`
    s.nshCtrl.pickedFiles = [{ name: "bao-gia-khach.png", bytes: TINY_PNG_BYTES }];
    const stagedList = (await s.callFacade(
      "ConversationNetwork",
      "pickAndStageAttachments",
      convId,
    )) as Array<{
      stagedAttachmentId: string;
      fileName: string;
      mimeType: string;
      mediaType: string;
      fileSizeBytes: number;
    }>;
    expect(stagedList.length).toBe(1);
    const staged = stagedList[0]!;
    expect(staged.stagedAttachmentId.startsWith("stage-")).toBe(true);
    expect(staged.mimeType).toBe("image/png");
    expect(staged.fileSizeBytes).toBe(TINY_PNG_BYTES.length);

    // Incoming `<dir>/attachment-spool` must have 0 leftover files!
    const incomingFolder = join(s.dir, "attachment-spool");
    if (existsSync(incomingFolder)) {
      expect(readdirSync(incomingFolder)).toEqual([]);
    }

    // Pin Bug A5-2 on real `rsale-engine`: `bao-gia-khach.png` was renamed to `<uuid>.png`
    expect(staged.fileName).toMatch(/^[0-9a-f-]{36}\.png$/u);

    // Read staged thumbnail back via `ConversationNetwork.readStagedImageDataUrl`
    const thumb = (await s.callFacade(
      "ConversationNetwork",
      "readStagedImageDataUrl",
      staged.stagedAttachmentId,
    )) as { dataUrl: string; mimeType: string; localPath: string };
    expect(thumb.mimeType).toBe("image/png");
    expect(thumb.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(thumb.localPath.startsWith(join(s.dir, "attachments-spool"))).toBe(true);

    // 2) Clipboard image stage + discard (`stageClipboardImageFromSystem` -> `discardStagedAttachment`)
    s.nshCtrl.clipboardImageUrl = TINY_PNG_URL;
    const clipStaged = (await s.callFacade(
      "ConversationNetwork",
      "stageClipboardImageFromSystem",
      convId,
    )) as { stagedAttachmentId: string };
    expect(clipStaged.stagedAttachmentId.startsWith("stage-")).toBe(true);
    await s.callFacade("ConversationNetwork", "discardStagedAttachment", clipStaged.stagedAttachmentId);
    const afterDiscard = await expectError(
      s.callFacade("ConversationNetwork", "readStagedImageDataUrl", clipStaged.stagedAttachmentId),
    );
    expect(afterDiscard.code).toBe("not_found");

    // 3) Insert a stored `message_attachments` row pointing to the real staged file in `attachments-spool`
    // and test `downloadAttachment` -> `attachmentMediaDataUrl` -> `saveAttachmentAs` into `${dataDir}/exports/`!
    const attId = withSql((db) => {
      const msgRow = db.query("SELECT id FROM messages WHERE conversation_id = ? LIMIT 1").get(convId) as {
        id: number;
      };
      const res = db.run(
        `INSERT INTO message_attachments (message_id, attachment_type, mime_type, file_name, size_bytes, local_path, created_at)
         VALUES (?, 'image', 'image/png', 'anh-xuat-kho.png', ?, ?, datetime('now'))`,
        [msgRow.id, TINY_PNG_BYTES.length, thumb.localPath],
      );
      return Number(res.lastInsertRowid);
    });

    const dl = (await s.callFacade("ConversationNetwork", "downloadAttachment", attId)) as {
      localPath: string;
      fileName: string;
    };
    expect(dl.localPath).toBe(thumb.localPath);

    const mediaPayload = (await s.callFacade("ConversationNetwork", "attachmentMediaDataUrl", attId)) as {
      dataUrl: string;
      mimeType: string;
    };
    expect(mediaPayload.mimeType).toBe("image/png");
    expect(mediaPayload.dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    const exported = await saveAttachmentAs(
      attId,
      { fileName: "anh-xuat-kho.png", localPath: dl.localPath },
      s.dir,
    );
    expect(exported.savedPath.startsWith(join(s.dir, "exports"))).toBe(true);
    expect(existsSync(exported.savedPath)).toBe(true);
  });

  test("6. forwardMessage (-319), GroupMembersModal import to Leads/Categories, relink/unlink, deleteConversation & P99 < 80ms", async () => {
    // Seed a Zalo group conversation with 2 participants + check `-319` on forwarding a message without provider IDs
    const { groupConvId, sourceMsgId } = withSql((db) => {
      const cRes = db.run(
        `INSERT INTO channel_conversations (channel_account_id, external_thread_id, title, kind, status, last_message_at, created_at, updated_at)
         VALUES (101, 'zgroup_mol5_888', 'Nhóm Đại Lý Sỉ Mol5', 'group', 'active', datetime('now'), datetime('now'), datetime('now'))`,
      );
      const gId = Number(cRes.lastInsertRowid);
      const id1 = Number(
        db.run(
          `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
           VALUES ('zalo', 101, 'zalo_uid', 'zuid_mem_1', 'zuid_mem_1', 'Thành Viên Nhóm 1', datetime('now'), datetime('now'))`,
        ).lastInsertRowid,
      );
      const id2 = Number(
        db.run(
          `INSERT INTO channel_identities (channel, channel_account_id, identity_namespace, external_id, normalized_address, display_name, created_at, updated_at)
           VALUES ('zalo', 101, 'zalo_uid', 'zuid_mem_2', 'zuid_mem_2', 'Thành Viên Nhóm 2', datetime('now'), datetime('now'))`,
        ).lastInsertRowid,
      );
      db.run(
        `INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, joined_at)
         VALUES (?, ?, 'admin', datetime('now')),
                (?, ?, 'member', datetime('now'))`,
        [gId, id1, gId, id2],
      );
      // RS #525: a text message is forwarded without a provider id now; -319 stays for a message with neither text nor id.
      const anyConv = (db.query("SELECT conversation_id AS c FROM messages LIMIT 1").get() as { c: number }).c;
      const mId = Number(
        db.run(
          `INSERT INTO messages (conversation_id, direction, content_type, text_content, ingested_at, status)
           VALUES (?, 'inbound', 'image', NULL, datetime('now'), 'received')`,
          [anyConv],
        ).lastInsertRowid,
      );
      return { groupConvId: gId, sourceMsgId: mId };
    });

    // Forward message with neither text nor remote provider IDs returns `-319` (`forward_source_missing_provider_ids`)
    const fwdErr = await expectError(
      s.callFacade("ConversationNetwork", "forwardMessage", {
        clientOperationId: `fwd-${Date.now()}`,
        sourceMessageId: sourceMsgId,
        targetConversationIds: [groupConvId],
      }),
    );
    expect(fwdErr.code).toBe("forward_source_missing_provider_ids");

    // Read group members from Rul worker (`snake_case` `GroupMemberDetail[]`) and import into Leads + new Category on engine!
    const members = (await s.callFacade("ConversationNetwork", "groupMembers", groupConvId)) as Array<{
      identity_id: number;
      external_id: string;
      display_name: string;
      participant_role: string;
      lead_id: number | null;
    }>;
    expect(members.length).toBe(2);
    expect(members.map((m) => m.display_name).sort()).toEqual(["Thành Viên Nhóm 1", "Thành Viên Nhóm 2"]);

    const importRes = (await s.callFacade("ConversationNetwork", "importGroupMembers", {
      conversation_id: groupConvId,
      group_title: "Nhóm Đại Lý Sỉ Mol5",
      new_category_name: "Danh Mục Nhóm Sỉ Mol5",
      category_ids: [],
      members: members.map((m) => ({
        identity_id: m.identity_id,
        external_id: m.external_id,
        display_name: m.display_name,
        avatar_url: null,
        participant_role: m.participant_role,
      })),
    })) as {
      imported_count: number;
      assigned_category_ids: number[];
    };
    expect(importRes.imported_count).toBe(2);
    expect(importRes.assigned_category_ids.length).toBe(1);

    // Relink & unlink customer lead, then delete group conversation and verify SQLite removal
    const leadsPage = (await s.callFacade("Leads", "page", {}, null, 20)) as {
      items: Array<{ id: number; name: string }>;
    };
    const srcLead = leadsPage.items.find((l) => l.name === "Khách Đa Kênh Hợp Nhất")!;
    const dstLead = leadsPage.items.find((l) => l.name === "Thành Viên Nhóm 1")!;

    await s.callFacade("ConversationActions", "relinkLead", {
      sourceLeadId: srcLead.id,
      targetLeadId: dstLead.id,
    });
    await s.callFacade("ConversationActions", "unlinkLead", {
      leadId: dstLead.id,
    });

    await s.callFacade("ConversationActions", "deleteConversation", {
      conversationId: groupConvId,
      identityId: null,
      leadId: null,
    });
    const remainingGroup = withSql(
      (db) => db.query("SELECT COUNT(*) AS c FROM channel_conversations WHERE id = ?").get(groupConvId) as { c: number },
      true,
    );
    expect(remainingGroup.c).toBe(0);

    // Performance gate: 30-sample P99 across real worker ops (`inboxPage`, `timeline`, `quickTemplates`) < 80 ms
    const inboxSamples: number[] = [];
    const timelineSamples: number[] = [];
    const quickSamples: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      await s.callFacade("Conversations", "inboxPage", { sort: "recent" }, null, 20);
      inboxSamples.push(performance.now() - t0);

      const t1 = performance.now();
      await s.callFacade("Conversations", "timeline", 1, null, 20);
      timelineSamples.push(performance.now() - t1);

      const t2 = performance.now();
      await s.callFacade("ConversationActions", "quickTemplates", { includeInactive: true });
      quickSamples.push(performance.now() - t2);
    }
    expect(p99Of(inboxSamples)).toBeLessThan(80);
    expect(p99Of(timelineSamples)).toBeLessThan(80);
    expect(p99Of(quickSamples)).toBeLessThan(80);
  });
});
