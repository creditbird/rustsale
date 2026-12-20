/**
 * RS #443 (Track 2): "Quét sâu" of a group's members must never shrink the list, on any channel.
 *
 * Field bug: a Zalo community group listed 13 members; "Quét sâu" answered 2 (hidden members) and the modal replaced the 13 with
 * them. Now the scan, the list already on screen and the members re-read from the core are merged, the CRM data survives
 * (`lead_id`, `lead_name`, roles), a warning banner explains an incomplete list, and the `@mention` suggestions are read
 * again. WhatsApp / Messenger never reach the Zalo worker. Both `GroupMembersModal` and `ConversationInfoDrawer`.
 * Runs on the stateful Area 5 rig (`routeAll = false`).
 */
import { expect, test } from "nsh/test";
import { mergeGroupMembers, memberRoleRank, type GroupMemberDetail } from "./stores/conversationAdv";
import { createArea5Rig, openMolArea5, setText, type App, type Area5Rig } from "./test/area5Rig";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

const ZALO_COMMUNITY = 801;
const ZALO_BIG = 802;
const WHATSAPP = 803;
const MESSENGER = 804;

function mem(id: number, name: string, extra: Partial<GroupMemberDetail> = {}): GroupMemberDetail & Record<string, unknown> {
  return { identity_id: id, external_id: `ext_${id}`, display_name: name, avatar_url: null, participant_role: "member", lead_id: null, lead_name: null, categories: [], ...extra };
}

/** 13 members: owner + deputy (both known customers) and 11 members; the last one is only on the 13-list. */
function thirteen(): Array<GroupMemberDetail & Record<string, unknown>> {
  const rows: Array<GroupMemberDetail & Record<string, unknown>> = [
    mem(1, "An Trưởng Nhóm", { participant_role: "owner", lead_id: 91, lead_name: "Khách VIP An", categories: [{ id: 5, name: "VIP" }] }),
    mem(2, "Bình Phó Nhóm", { participant_role: "admin", lead_id: 92, lead_name: "Khách Bình" }),
  ];
  for (let i = 3; i <= 12; i += 1) rows.push(mem(i, `Thành viên ${String(i).padStart(2, "0")}`));
  rows.push(mem(13, "Lê Cuối Danh Sách"));
  return rows;
}

const groupRow = (id: number, title: string, channel: string) => ({
  key: `group:${id}`,
  kind: "group",
  conversationId: id,
  title,
  lastMessagePreview: "Chào",
  lastMessageAt: `2026-12-18T10:${10 + (id % 10)}:00Z`,
  unreadCount: 0,
  channels: [{ channel, messageCount: 1, unreadCount: 0 }],
  replyTargets: [{ conversationId: id, channelAccountId: id % 10, channel, conversationKind: "group" }],
});

function seed(rig: Area5Rig): void {
  const defs: Array<[number, string, string]> = [
    [ZALO_COMMUNITY, "Cộng đồng Zalo", "zalo"],
    [ZALO_BIG, "Nhóm Zalo lớn", "zalo"],
    [WHATSAPP, "Nhóm WhatsApp", "whatsapp"],
    [MESSENGER, "Nhóm Messenger", "messenger"],
  ];
  rig.inboxRows = defs.map(([id, title, channel]) => groupRow(id, title, channel));
  for (const [id, , channel] of defs) {
    rig.timelinesByConv[id] = [
      { id: 9000 + id, conversationId: id, channel, direction: "inbound", contentType: "text", textContent: `Tin nhóm ${id}`, occurredAt: "2026-12-18T10:10:00Z", status: "received", reactions: [] },
    ];
  }
}

async function openGroup(rig: Area5Rig, id: number): Promise<App> {
  const app = await openMolArea5(rig);
  await app.waitFor(`id:inbox-group:${id}`, { timeout: 8000 });
  await app.press(`id:inbox-group:${id}`);
  await app.waitFor(`id:msg-bubble-${9000 + id}`, { timeout: 8000 });
  return app;
}

const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));
const scanCalls = (rig: Area5Rig, id: number) => rig.engineCalls.filter((c) => c.op === "conversationNetwork.deepScanGroupMembers" && c.args.conversationId === id);
const memberReads = (rig: Area5Rig, id: number) => rig.workerCalls.filter((c) => c.op === "conversationNetwork.groupMembers" && c.args.conversationId === id);

// ---- the merge helper itself ----

test("RS #443: mergeGroupMembers never shrinks, keeps CRM data and the higher role, and sorts owner > deputy > member > name", () => {
  const before = [mem(3, "Zed"), mem(1, "An", { participant_role: "owner", lead_id: 9, lead_name: "Khách An", categories: [{ id: 1, name: "VIP" }] }), mem(2, "Bình", { participant_role: "admin" })];
  const scan = [mem(1, "An Mới", { avatar_url: "https://x/a.png", participant_role: "member" }), mem(4, "Dũng")];
  const merged = mergeGroupMembers(before, scan, null, undefined);
  expect(merged.map((m) => m.identity_id)).toEqual([1, 2, 4, 3]);
  const an = merged[0] as GroupMemberDetail;
  expect(an.display_name).toBe("An Mới");
  expect(an.avatar_url).toBe("https://x/a.png");
  expect([an.participant_role, an.lead_id, an.lead_name, an.categories.length]).toEqual(["owner", 9, "Khách An", 1]);
  // One person known by identity in one list and by uid only in the other is one row.
  expect(mergeGroupMembers([mem(7, "Hạnh")], [{ ...mem(7, "Hạnh"), identity_id: null }]).length).toBe(1);
  expect(mergeGroupMembers(before, [], []).length).toBe(3);
  expect([memberRoleRank("creator"), memberRoleRank("deputy"), memberRoleRank("member"), memberRoleRank(null)]).toEqual([0, 1, 2, 2]);
});

// ---- Zalo community group: the scan answers 2 of 13 and says why ----

function seedCommunity(rig: Area5Rig): void {
  seed(rig);
  rig.groupMembersByConv[ZALO_COMMUNITY] = thirteen();
  rig.deepScanByConv[ZALO_COMMUNITY] = {
    // Two people, without their CRM link: exactly what the field bug showed.
    members: [mem(2, "Bình Phó Nhóm", { participant_role: "member" }), mem(1, "An Trưởng Nhóm")],
    discovered_count: 2,
    profile_hydrated_count: 2,
    membership_complete: false,
    warning: "Nhóm cộng đồng Zalo ẩn danh sách thành viên nên chỉ quét được 2 người.",
  };
}

test("RS #443 (Zalo community, modal): a 2-member scan keeps all 13 with lead badges and roles, shows the warning and refreshes @mention", async () => {
  const rig = createArea5Rig(`/tmp/rs-443-community-modal-${Date.now()}`);
  seedCommunity(rig);
  const app = await openGroup(rig, ZALO_COMMUNITY);

  await pressMenu(app, "id:conv-group-members-btn");
  await app.waitFor("id:group-member-row-12", { timeout: 6000 });
  expect(has(app, "Tất cả (13)")).toBe(true);
  expect(app.shows("id:group-scan-warning")).toBe(false);

  const readsBefore = memberReads(rig, ZALO_COMMUNITY).length;
  await app.press("id:group-deep-scan-btn");
  await app.waitFor("id:group-scan-summary", { timeout: 6000 });
  await app.waitFor("id:group-scan-warning", { timeout: 4000 });

  expect(scanCalls(rig, ZALO_COMMUNITY).length).toBe(1);
  expect(memberReads(rig, ZALO_COMMUNITY).length).toBeGreaterThan(readsBefore); // the truth is re-read after the scan
  expect(has(app, "13 thành viên")).toBe(true);
  expect(has(app, "phát hiện 2 thành viên")).toBe(false);
  expect(has(app, "Tất cả (13)")).toBe(true);
  expect(has(app, "Đã là khách (2)")).toBe(true);
  expect(app.shows("id:group-member-row-12")).toBe(true);
  expect(app.shows("id:group-member-row-13")).toBe(false);
  expect(has(app, "Khách VIP An")).toBe(true);
  expect(has(app, "Khách Bình")).toBe(true);
  expect(has(app, "Trưởng nhóm")).toBe(true);
  expect(has(app, "Phó nhóm")).toBe(true);
  expect(has(app, "owner")).toBe(false);
  expect(has(app, "Nhóm cộng đồng Zalo ẩn danh sách thành viên")).toBe(true);

  // The banner goes away with the modal and a reopen starts clean.
  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });
  await pressMenu(app, "id:conv-group-members-btn");
  await app.waitFor("id:group-member-row-12", { timeout: 6000 });
  expect(app.shows("id:group-scan-warning")).toBe(false);
  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });

  // The `@mention` cache holds the 13th member, who is not in the 2-member scan answer.
  await setText(app, "id:composer", "@Lê Cuối");
  await app.waitFor("id:composer-mention-13", { timeout: 4000 });
});

test("RS #443 (Zalo community, drawer): the drawer scan keeps all 13 members, their badges, shows the warning and refreshes @mention", async () => {
  const rig = createArea5Rig(`/tmp/rs-443-community-drawer-${Date.now()}`);
  seedCommunity(rig);
  const app = await openGroup(rig, ZALO_COMMUNITY);

  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
  await app.waitFor("id:drawer-member-1", { timeout: 6000 });
  expect(app.shows("id:drawer-scan-warning")).toBe(false);
  expect(has(app, "Quét sâu thành viên")).toBe(true);

  const readsBefore = memberReads(rig, ZALO_COMMUNITY).length;
  await app.press("id:drawer-deep-scan-btn");
  await app.waitFor("id:drawer-scan-warning", { timeout: 6000 });
  expect(scanCalls(rig, ZALO_COMMUNITY).length).toBe(1);
  expect(memberReads(rig, ZALO_COMMUNITY).length).toBeGreaterThan(readsBefore);
  expect(has(app, "Quét sâu hoàn tất: 13 thành viên")).toBe(true);
  expect(has(app, "Nhóm cộng đồng Zalo ẩn danh sách thành viên")).toBe(true);
  expect(has(app, "Trưởng nhóm")).toBe(true);
  expect(has(app, "Phó nhóm")).toBe(true);
  expect(has(app, "Khách VIP An")).toBe(true);

  // Switching to another conversation clears the banner.
  await app.press("id:conv-info-drawer-close");
  await setText(app, "id:composer", "@Lê Cuối");
  await app.waitFor("id:composer-mention-13", { timeout: 4000 });
});

// ---- Zalo big group: a complete answer, no warning, nothing cut ----

test("RS #443 (Zalo big group > 32, modal + drawer): every member is shown and there is no warning when the scan is complete", async () => {
  const rig = createArea5Rig(`/tmp/rs-443-big-${Date.now()}`);
  seed(rig);
  const forty = Array.from({ length: 40 }, (_, i) => mem(100 + i, `Người ${String(i).padStart(2, "0")}`));
  rig.groupMembersByConv[ZALO_BIG] = forty;
  const app = await openGroup(rig, ZALO_BIG);

  await pressMenu(app, "id:conv-group-members-btn");
  await app.waitFor("id:group-member-row-39", { timeout: 6000 });
  await app.press("id:group-deep-scan-btn");
  await app.waitFor("id:group-scan-summary", { timeout: 6000 });
  expect(has(app, "40 thành viên")).toBe(true);
  expect(has(app, "Tất cả (40)")).toBe(true);
  expect(app.shows("id:group-member-row-39")).toBe(true);
  expect(app.shows("id:group-scan-warning")).toBe(false);
  await app.press("id:group-members-modal-close");
  await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });

  await app.press("id:conv-info-drawer-toggle");
  await app.waitFor("id:drawer-deep-scan-btn", { timeout: 4000 });
  await app.press("id:drawer-deep-scan-btn");
  await app.waitFor("id:drawer-scan-summary", { timeout: 6000 });
  expect(has(app, "Quét sâu hoàn tất: 40 thành viên")).toBe(true);
  expect(app.shows("id:drawer-scan-warning")).toBe(false);
});

// ---- WhatsApp and Messenger: no Zalo worker, a friendly per-channel warning ----

for (const [conv, channel, name] of [[WHATSAPP, "whatsapp", "WhatsApp"], [MESSENGER, "messenger", "Messenger"]] as const) {
  test(`RS #443 (${channel}, modal + drawer): the scan never reaches the Zalo worker, keeps the synced members and warns in plain Vietnamese`, async () => {
    const rig = createArea5Rig(`/tmp/rs-443-${channel}-${Date.now()}`);
    seed(rig);
    rig.groupMembersByConv[conv] = [mem(300, "Chủ nhóm", { participant_role: "owner", lead_id: 55, lead_name: "Khách Chủ" }), mem(301, "Thành viên A"), mem(302, "Thành viên B"), mem(303, "Thành viên C"), mem(304, "Thành viên D")];
    const app = await openGroup(rig, conv);

    await pressMenu(app, "id:conv-group-members-btn");
    await app.waitFor("id:group-member-row-4", { timeout: 6000 });
    await app.press("id:group-deep-scan-btn");
    await app.waitFor("id:group-scan-warning", { timeout: 6000 });
    expect(has(app, `${name} chưa hỗ trợ quét trực tiếp`)).toBe(true);
    expect(has(app, "Tất cả (5)")).toBe(true);
    expect(has(app, "5 thành viên")).toBe(true);
    expect(has(app, "Khách Chủ")).toBe(true);
    expect(has(app, "Trưởng nhóm")).toBe(true);
    expect(scanCalls(rig, conv)).toHaveLength(0);
    await app.press("id:group-members-modal-close");
    await app.waitFor("id:group-members-modal", { state: "gone", timeout: 4000 });

    await app.press("id:conv-info-drawer-toggle");
    await app.waitFor("id:drawer-deep-scan-btn", { timeout: 4000 });
    expect(has(app, "Làm mới thành viên")).toBe(true);
    await app.press("id:drawer-deep-scan-btn");
    await app.waitFor("id:drawer-scan-warning", { timeout: 6000 });
    expect(has(app, `${name} chưa hỗ trợ quét trực tiếp`)).toBe(true);
    expect(has(app, "Quét sâu hoàn tất: 5 thành viên")).toBe(true);
    // Not one call to the Zalo worker, and the members came from the core worker.
    expect(scanCalls(rig, conv)).toHaveLength(0);
    expect(rig.engineCalls.some((c) => c.op.startsWith("conversationNetwork.deepScan"))).toBe(false);
    expect(memberReads(rig, conv).length).toBeGreaterThanOrEqual(2);
  });
}
