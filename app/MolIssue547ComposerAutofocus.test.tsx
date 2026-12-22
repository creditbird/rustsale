/**
 * RS #547: Molecular UI & trace verification for automatic composer focus + end-of-draft caret placement.
 *
 * Verifies:
 *  1. Clicking Reply (`msg-reply-<id>`) when composer does NOT have focus opens `composer-reply-bar`,
 *     preserves any existing draft, and moves keyboard focus + caret to the end of `composer` across
 *     Zalo, WhatsApp, Messenger, and Telegram (verified by immediate `app.keyboard.press` without clicking `composer`).
 *  2. Consistent `focusComposer()` across `onCancelReply`, `selectQuickTemplate` (both popover-search-focused
 *     and `/` slash-driven), `pickMention`, `onInsertEmoji` (UTF-16 surrogate pair), `onSendBirthdayWish`,
 *     `onSelectTarget`, staged attachment (`pickAttachments`), and `retryFailedMessage` (failed message with attachment).
 *  3. Switching conversations (`choose`) or searching in the left sidebar (`inbox-search`) never steals focus.
 *  4. PR #545 N1 cleanup: `VideoBubble` treats upgraded `http://*.zdn.vn` `thumbnailUrl === remoteUrl` as equal
 *     via `safeMediaUrl` and renders placeholder instead of passing the video URL to `<Image>`.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { resetFailedVideoPosters } from "./components/conversation/VideoBubble";

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const DATA_DIR = "/data/rsale-547";
const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

type App = Awaited<ReturnType<typeof open>>;
const hasText = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

/** Move keyboard focus explicitly out of `composer` into the sidebar search box. */
async function focusSidebarSearch(app: App): Promise<void> {
  await app.type("id:inbox-search", "s");
  await app.clear("id:inbox-search");
}

interface Rig547 {
  sys: FakeSystem;
  inboxRows: Array<Record<string, unknown>>;
  timelinesByLead: Record<number, Array<Record<string, unknown>>>;
  timelinesByConv: Record<number, Array<Record<string, unknown>>>;
  quickTemplates: Array<Record<string, unknown>>;
  groupMembersByConv: Record<number, Array<Record<string, unknown>>>;
}

function makeRig(): Rig547 {
  const sys = fakeSystem();
  sys.dataDir = DATA_DIR;
  return {
    sys,
    inboxRows: [],
    timelinesByLead: {},
    timelinesByConv: {},
    quickTemplates: [],
    groupMembersByConv: {},
  };
}

function makeInboxLead(opts: {
  leadId: number;
  convId: number;
  title: string;
  channel: string;
  accountId: number;
  preview: string;
  isGroup?: boolean;
  extraTargets?: Array<{ conversationId: number; channel: string; channelAccountId: number }>;
}): Record<string, unknown> {
  const targets = [
    {
      conversationId: opts.convId,
      channel: opts.channel,
      channelAccountId: opts.accountId,
      ...(opts.isGroup ? { conversationKind: "group" } : {}),
    },
    ...(opts.extraTargets ?? []),
  ];
  return {
    key: `lead:${opts.leadId}`,
    kind: "customer",
    leadId: opts.leadId,
    conversationId: opts.convId,
    title: opts.title,
    subtitle: opts.channel,
    channels: targets.map((t) => ({ channel: t.channel, unread: 0 })),
    replyTargets: targets,
    lastMessagePreview: opts.preview,
    lastMessageAt: "2026-12-22T09:00:00Z",
    unreadCount: 0,
    needsReply: false,
    isGroup: Boolean(opts.isGroup),
    isPinned: false,
    isMuted: false,
  };
}

function makeInboundMsg(opts: {
  id: number;
  convId: number;
  accountId: number;
  channel: string;
  text: string;
  sender?: string;
  content?: Record<string, unknown>;
  attachments?: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    id: opts.id,
    conversationId: opts.convId,
    channelAccountId: opts.accountId,
    channel: opts.channel,
    direction: "inbound",
    senderDisplayName: opts.sender ?? "Khách hàng",
    textContent: opts.text,
    content: opts.content ?? null,
    occurredAt: "2026-12-22T09:00:00Z",
    attachments: opts.attachments ?? [],
  };
}

async function openRig(rig: Rig547): Promise<App> {
  const gap = gapModules(rig.sys) as Record<string, Record<string, unknown>>;
  const prevProcess = gap.process ?? {};

  const handleWorker = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "leads.owners":
        return ["Sales"];
      case "categories.list":
      case "leads.byIds":
      case "templates.folders":
      case "templates.smtpAccounts":
      case "campaigns.unifiedCampaigns":
      case "ai.proposals":
      case "facebook.accounts":
      case "googleMaps.listJobs":
      case "conversationNetwork.whatsappAccounts":
      case "zalo.accounts":
      case "conversationActions.pinnedMessages":
      case "categories.forLead":
      case "conversations.directChatAccounts":
        return [];
      case "conversationActions.quickTemplates":
        return rig.quickTemplates;
      case "conversationActions.markQuickTemplateUsed":
        return { ok: true };
      case "conversationNetwork.groupMembers": {
        const convId = Number(args.conversationId ?? 0);
        return rig.groupMembersByConv[convId] ?? [];
      }
      case "deals.page":
      case "leads.page":
        return { items: [], total: 0, nextCursor: null };
      case "dashboard.summary":
        return { total_leads: 0 };
      case "settings.currency":
        return { base_currency: "VND", exchange_rate: 25000 };
      case "settings.notifications":
        return { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false };
      case "settings.tray":
        return { close_to_tray: true, dnd_enabled: false };
      case "settings.language":
        return { language: "vi" };
      case "googleMapsMore.countryStatus":
        return { country_code: "VN", state: "not_loaded", record_count: 0 };
      case "conversations.inboxTop": {
        const lim = typeof args.limit === "number" && args.limit > 0 ? args.limit : 40;
        return { items: rig.inboxRows.slice(0, lim), total: rig.inboxRows.length };
      }
      case "conversations.inboxPage": {
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const limit = typeof args.limit === "number" ? args.limit : 250;
        return rig.inboxRows.slice(offset, offset + limit);
      }
      case "conversations.inboxCounts":
        return { all: rig.inboxRows.length, unread: 0, unlinked: 0, groups: 0, channels: {}, filtered: 0 };
      case "conversationActions.contactTimeline": {
        const leadId = Number(args.leadId ?? 0);
        return { items: rig.timelinesByLead[leadId] ?? [], nextCursor: null };
      }
      case "conversationActions.timeline": {
        const convId = Number(args.conversationId ?? 0);
        return { items: rig.timelinesByConv[convId] ?? [], nextCursor: null };
      }
      case "conversations.markRead":
        return { changed: 1, conversationIds: [] };
      default:
        return null;
    }
  };

  const handleEngine = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "license.status":
      case "license.refresh":
        return {
          configured: false,
          verified: false,
          hardware: { hardware_id: "HWID-547", hostname: "test", os_info: "linux" },
          user: null,
          verification: { allowed: true, reason: "unconfigured" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "media.ping":
        return { ok: true };
      case "conversationNetwork.stageAttachmentPaths": {
        const paths = Array.isArray(args.paths) ? (args.paths as string[]) : ["quote.png"];
        return paths.map((p, idx) => {
          const name = p.split("/").pop() || "quote.png";
          const isImg = /\.(png|jpe?g|webp|gif)$/i.test(name);
          return {
            stagedAttachmentId: 9901 + idx,
            fileName: name,
            mediaType: isImg ? "image" : "file",
            mimeType: isImg ? "image/png" : "application/octet-stream",
            fileSizeBytes: TINY_PNG_BYTES.length,
          };
        });
      }
      case "conversationNetwork.readStagedImageDataUrl":
        return { dataUrl: null };
      default:
        return null;
    }
  };

  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
    process: {
      ...prevProcess,
      "default.dataDir": rig.sys.dataDir,
      "default.platform": "linux",
      "default.run": async (program: string, args: string[], runOpts: { timeoutMs: number }) => {
        if (program === MOL_AREA5_RPC) {
          const req = JSON.parse(args[0] ?? "{}") as {
            bus: "worker" | "engine" | "event";
            op: string;
            args: Record<string, unknown>;
          };
          const value =
            req.bus === "worker"
              ? handleWorker(req.op, req.args ?? {})
              : req.bus === "engine"
                ? handleEngine(req.op, req.args ?? {})
                : [];
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }),
            stderr: "",
          };
        }
        return rig.sys.deps.run(program, args, runOpts ?? { timeoutMs: 5000 });
      },
    },
  };

  const app = await open("./harness/MolArea5App.tsx", {
    platform: "linux",
    modules: modules as OpenOptions["modules"],
  });
  await app.setViewport(1360, 860);
  await app.waitUntil(() => hasText(app, "wired:"), { timeout: 8000 });
  return app;
}

// =============================================================================
// 1. Reply autofocuses composer & puts caret at end of draft across 4 channels
// =============================================================================

test("RS #547 (UI): Reply auto-focuses composer with caret at end (empty & non-empty draft) across Zalo/WA/FB/TG", async () => {
  const rig = makeRig();
  const cases = [
    { leadId: 5471, convId: 6471, msgId: 7471, channel: "zalo", accountId: 11, title: "Khách Zalo", text: "Báo giá giúp anh" },
    { leadId: 5472, convId: 6472, msgId: 7472, channel: "whatsapp", accountId: 12, title: "Khách WA", text: "Hello from WA" },
    { leadId: 5473, convId: 6473, msgId: 7473, channel: "messenger", accountId: 13, title: "Khách FB", text: "Shop tư vấn nhé" },
    { leadId: 5474, convId: 6474, msgId: 7474, channel: "telegram", accountId: 14, title: "Khách TG", text: "Check TG order" },
  ] as const;

  for (const tc of cases) {
    rig.inboxRows.push(
      makeInboxLead({
        leadId: tc.leadId,
        convId: tc.convId,
        title: tc.title,
        channel: tc.channel,
        accountId: tc.accountId,
        preview: tc.text,
      }),
    );
    rig.timelinesByLead[tc.leadId] = [
      makeInboundMsg({
        id: tc.msgId,
        convId: tc.convId,
        accountId: tc.accountId,
        channel: tc.channel,
        text: tc.text,
        sender: tc.title,
      }),
    ];
  }

  const app = await openRig(rig);

  // (A) Empty draft across all 4 channels: composer is unfocused before clicking Reply; pressing Reply focuses it.
  for (const tc of cases) {
    await app.waitFor(`id:inbox-lead:${tc.leadId}`);
    await app.press(`id:inbox-lead:${tc.leadId}`);
    await app.waitFor(`id:msg-row-${tc.msgId}`);

    // Explicitly move focus away from composer into inbox-search, confirm typing does NOT enter composer.
    await app.clear("id:composer");
    await focusSidebarSearch(app);
    await app.keyboard.press("q");
    expect(app.value("id:composer")).toBe("");
    await app.clear("id:inbox-search");

    // Hover message row to reveal action pill, then click Reply icon.
    await app.hover(`id:msg-row-${tc.msgId}`);
    await app.press(`id:msg-reply-${tc.msgId}`);
    await app.waitFor("id:composer-reply-bar");

    // Immediately type via keyboard WITHOUT clicking composer -> must land directly in composer.
    await app.keyboard.press("a");
    await app.keyboard.press("b");
    expect(app.value("id:composer")).toBe("ab");
  }

  // (B) Non-empty existing draft: Reply preserves draft AND puts caret at the END.
  await app.clear("id:composer");
  await app.type("id:composer", "Xin chao ");
  await focusSidebarSearch(app); // move focus out of composer
  await app.hover("id:msg-row-7474");
  await app.press("id:msg-reply-7474");
  await app.waitFor("id:composer-reply-bar");

  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("Xin chao x");

  // (C) Cancel Reply (`×`): from unfocused composer, cancelling reply also focuses composer with caret at end.
  await focusSidebarSearch(app);
  await app.press("id:composer-reply-cancel");
  await app.waitFor("id:composer-reply-bar", { state: "gone" });

  await app.keyboard.press("y");
  expect(app.value("id:composer")).toBe("Xin chao xy");
});

// =============================================================================
// 2. Quick templates, @mention, Emoji, eCard wish, Target switch
// =============================================================================

test("RS #547 (UI): QuickTemplate, @mention, Emoji, Birthday eCard & Target switch all auto-focus composer at end", async () => {
  const rig = makeRig();
  rig.quickTemplates = [
    {
      id: 801,
      shortcut: "gia",
      title: "Báo giá chuẩn",
      bodyText: "Dạ giá sản phẩm là 500k",
      category: "Bán hàng",
      isActive: true,
      usageCount: 5,
    },
  ];
  rig.inboxRows.push(
    makeInboxLead({
      leadId: 5475,
      convId: 6475,
      title: "Nhóm Khách VIP",
      channel: "zalo",
      accountId: 21,
      preview: "Chúc mừng sinh nhật",
      isGroup: true,
      extraTargets: [{ conversationId: 6476, channel: "whatsapp", channelAccountId: 22 }],
    }),
  );
  rig.groupMembersByConv[6475] = [
    {
      identity_id: 901,
      external_id: "uid-901",
      display_name: "Minh Anh",
      avatar_url: null,
      participant_role: "member",
      lead_id: null,
      lead_name: null,
      categories: [],
    },
  ];
  rig.timelinesByLead[5475] = [
    makeInboundMsg({
      id: 7475,
      convId: 6475,
      accountId: 21,
      channel: "zalo",
      text: "",
      sender: "Zalo",
      content: {
        msgType: "chat.ecard",
        title: "Chúc mừng sinh nhật!",
        description: "Gửi lời chúc tốt đẹp",
        thumb: "https://f1-zpcloud.zdn.vn/ecard-thumb.jpg",
        href: "https://zalo.me/ecard",
      },
    }),
  ];

  const app = await openRig(rig);
  await app.press("id:inbox-lead:5475");
  await app.waitFor("id:msg-ecard-wish-7475");

  // (1) Quick template selected while focus is INSIDE the Popover's own search input (`quick-tpl-picker-search`)
  await app.press("id:composer-templates-btn");
  await app.waitFor("id:quick-tpl-picker-search");
  await app.type("id:quick-tpl-picker-search", "gia");
  await app.waitFor("id:quick-tpl-item-801");
  await app.press("id:quick-tpl-item-801");
  await app.waitFor("id:quick-template-popover", { state: "gone" });
  expect(app.value("id:composer")).toBe("Dạ giá sản phẩm là 500k");

  // Popover must NOT snap focus back to `composer-templates-btn`: typing goes straight to end of composer.
  await app.keyboard.press("1");
  expect(app.value("id:composer")).toBe("Dạ giá sản phẩm là 500k1");

  // (2) Slash-triggered Quick template replacement
  await app.clear("id:composer");
  await app.type("id:composer", "/gia");
  await app.waitFor("id:quick-tpl-item-801");
  await app.press("id:quick-tpl-item-801");
  await app.waitFor("id:quick-template-popover", { state: "gone" });
  await app.keyboard.press("2");
  expect(app.value("id:composer")).toBe("Dạ giá sản phẩm là 500k2");

  // (3) Group `@mention`: picking a member closes mention Popover and places caret after `@Minh Anh `
  await app.clear("id:composer");
  await app.type("id:composer", "Chao @Mi");
  await app.waitFor("id:composer-mention-901");
  await app.press("id:composer-mention-901");
  await app.waitFor("id:composer-mention-list", { state: "gone" });
  expect(app.value("id:composer")).toBe("Chao @Minh Anh ");
  await app.keyboard.press("o");
  await app.keyboard.press("k");
  expect(app.value("id:composer")).toBe("Chao @Minh Anh ok");

  // (4) Emoji insert: from unfocused composer, keeps popover open & puts caret after surrogate-pair emoji
  await app.clear("id:composer");
  await app.type("id:composer", "Hi ");
  await focusSidebarSearch(app);
  await app.press("id:composer-emoji-btn");
  await app.waitFor("id:emoji-item-0");
  await app.press("id:emoji-item-0");
  expect(app.shows("id:emoji-sticker-popover")).toBe(true);
  await app.keyboard.press("z");
  expect(app.value("id:composer")).toBe("Hi 😀z");
  await app.press("id:emoji-picker-close");
  await app.waitFor("id:emoji-sticker-popover", { state: "gone" });

  // (5) Zalo Birthday eCard "Gửi lời chúc": focuses composer & sets caret at end of "Chúc mừng sinh nhật!"
  await focusSidebarSearch(app);
  await app.press("id:msg-ecard-wish-7475");
  expect(app.value("id:composer")).toBe("Chúc mừng sinh nhật!");
  await app.keyboard.press("3");
  expect(app.value("id:composer")).toBe("Chúc mừng sinh nhật!3");

  // (6) Target channel chip switch (`onSelectTarget`): focuses composer with caret at end
  await focusSidebarSearch(app);
  await app.press("id:composer-target-6476");
  await app.keyboard.press("w");
  expect(app.value("id:composer")).toBe("Chúc mừng sinh nhật!3w");
});

// =============================================================================
// 3. Attachment staging & retry failed message with attachment
// =============================================================================

test("RS #547 (UI): Staging attachment & retrying failed message with attachment auto-focus composer", async () => {
  const rig = makeRig();
  rig.inboxRows.push(
    makeInboxLead({
      leadId: 5477,
      convId: 6477,
      title: "Khách File",
      channel: "zalo",
      accountId: 31,
      preview: "Gửi lỗi",
    }),
  );
  rig.timelinesByLead[5477] = [
    {
      id: 7477,
      conversationId: 6477,
      channelAccountId: 31,
      channel: "zalo",
      direction: "outbound",
      status: "failed",
      errorMessage: "network error",
      textContent: "File bao gia",
      occurredAt: "2026-12-22T09:05:00Z",
      attachments: [
        {
          id: 8477,
          mediaType: "file",
          mimeType: "application/pdf",
          fileName: "bao-gia.pdf",
          fileSizeBytes: 1024,
        },
      ],
    },
  ];

  const app = await openRig(rig);
  app.onPick(() => [{ name: "quote.png", type: "image/png", data: TINY_PNG_BYTES }]);
  await app.press("id:inbox-lead:5477");
  await app.waitFor("id:msg-status-retry-7477");

  // (1) Retry failed message with attachment reloads text into draft AND focuses composer at end
  await focusSidebarSearch(app);
  await app.press("id:msg-status-retry-7477");
  await app.waitUntil(() => app.value("id:composer") === "File bao gia", { timeout: 4000 });
  await app.keyboard.press("1");
  expect(app.value("id:composer")).toBe("File bao gia1");

  // (2) Picking an attachment via OS file picker stages it AND focuses composer at end
  await focusSidebarSearch(app);
  await app.press("id:composer-attach-btn");
  await app.waitFor("id:attachment-preview-queue");
  await app.keyboard.press("2");
  expect(app.value("id:composer")).toBe("File bao gia12");

  // (3) Dropping a file on `composer-shell` stages it AND focuses composer at end
  rig.sys.files.set("/tmp/drop.png", { kind: "file", data: TINY_PNG_BYTES });
  await focusSidebarSearch(app);
  await app.dropFiles("id:composer-shell", ["file:///tmp/drop.png"]);
  await app.waitFor("id:attachment-item-att-2");
  await app.keyboard.press("3");
  expect(app.value("id:composer")).toBe("File bao gia123");
});

// =============================================================================
// 4. Non-stealing guard: sidebar search & normal conversation switching (`choose`)
// =============================================================================

test("RS #547 (UI): Switching conversations and searching in sidebar never steal focus into composer", async () => {
  const rig = makeRig();
  rig.inboxRows.push(
    makeInboxLead({ leadId: 5481, convId: 6481, title: "An Nguyen", channel: "zalo", accountId: 41, preview: "Tin 1" }),
    makeInboxLead({ leadId: 5482, convId: 6482, title: "Binh Tran", channel: "whatsapp", accountId: 42, preview: "Tin 2" }),
  );
  rig.timelinesByLead[5481] = [
    makeInboundMsg({ id: 7481, convId: 6481, accountId: 41, channel: "zalo", text: "Tin 1" }),
  ];
  rig.timelinesByLead[5482] = [
    makeInboundMsg({ id: 7482, convId: 6482, accountId: 42, channel: "whatsapp", text: "Tin 2" }),
  ];

  const app = await openRig(rig);
  await app.press("id:inbox-lead:5481");
  await app.waitFor("id:msg-row-7481");

  // Focus sidebar search and type: characters stay in inbox-search, composer stays empty.
  await app.type("id:inbox-search", "An");
  expect(app.value("id:inbox-search")).toBe("An");
  expect(app.value("id:composer")).toBe("");
  await app.clear("id:inbox-search");

  // Switch to another conversation via `choose`: composer must NOT gain focus.
  await app.waitFor("id:inbox-lead:5482");
  await app.press("id:inbox-lead:5482");
  await app.waitFor("id:msg-row-7482");
  await app.keyboard.press("x");
  expect(app.value("id:composer")).toBe("");
});

// =============================================================================
// 5. PR #545 N1 cleanup: http://*.zdn.vn thumbnailUrl === remoteUrl parity
// =============================================================================

test("RS #547 (UI, PR #545 N1): VideoBubble skips http://*.zdn.vn poster equal to remoteUrl after HTTPS upgrade", async () => {
  resetFailedVideoPosters();
  const rig = makeRig();
  rig.inboxRows.push(
    makeInboxLead({ leadId: 5485, convId: 6485, title: "Khách Video", channel: "zalo", accountId: 51, preview: "[Video]" }),
  );
  rig.timelinesByLead[5485] = [
    makeInboundMsg({
      id: 7485,
      convId: 6485,
      accountId: 51,
      channel: "zalo",
      text: "",
      attachments: [
        {
          id: 8485,
          mediaType: "video",
          mimeType: "video/mp4",
          fileName: "clip.mp4",
          fileSizeBytes: 204800,
          thumbnailUrl: "http://video.zdn.vn/clip.mp4",
          remoteUrl: "http://video.zdn.vn/clip.mp4",
        },
      ],
    }),
  ];

  const app = await openRig(rig);
  await app.press("id:inbox-lead:5485");
  await app.waitFor("id:msg-video-8485");

  // Upgraded thumbnailUrl equals upgraded remoteUrl -> must show placeholder, NOT <Image> poster.
  expect(app.shows("id:msg-video-placeholder-8485")).toBe(true);
  expect(app.shows("id:msg-video-poster-8485")).toBe(false);
});
