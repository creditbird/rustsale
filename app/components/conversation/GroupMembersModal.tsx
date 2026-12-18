import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { ConversationNetwork } from "../../stores/coreBridge";
import { Badge, Button, Checkbox, Chip, Icon, Input, Modal, ROW } from "../../ui";
import {
  mergeGroupMembers,
  type BatchImportGroupMembersResult,
  type GroupMemberDetail,
} from "../../stores/conversationAdv";
import { scanGroupMembers } from "../../stores/groupMembersScan";
import { notify, report } from "../../stores/toast";
import { memberRoleLabel } from "./GroupMemberProfileModal";

export interface GroupMembersModalProps {
  open: () => boolean;
  conversationId: () => number | null;
  groupTitle: () => string;
  onClose: () => void;
  onImported?: (count: number) => void;
  /** RS #443: the channel of the group; a deep scan on WhatsApp/Messenger/Email never reaches the Zalo worker. Defaults to Zalo. */
  channel?: () => string;
  /** RS #443: the member list was scanned or changed, so the `@mention` suggestions must be read again. */
  onScanned?: () => void;
}

function memberKey(m: GroupMemberDetail, idx: number): string {
  if (typeof m.identity_id === "number") return `id-${m.identity_id}`;
  if (m.external_id) return `ext-${m.external_id}`;
  return `idx-${idx}`;
}

/**
 * Modal for inspecting group conversation members, running deep-scan from the provider,
 * and importing selected/unlinked members into Leads.
 */
export function GroupMembersModal(props: GroupMembersModalProps) {
  const members = signal<GroupMemberDetail[]>([]);
  const loading = signal(false);
  const scanning = signal(false);
  const importing = signal(false);
  const error = signal<string | null>(null);
  const scanSummary = signal<string | null>(null);
  const scanWarning = signal<string | null>(null);

  const search = signal("");
  const filter = signal<"all" | "no_lead" | "has_lead">("all");
  const selectedKeys = signal<string[]>([]);
  const newCategoryName = signal("");

  let loadSeq = 0;

  /** `keep` re-reads the list of the same conversation and never drops a member or CRM data already on screen. */
  const loadMembers = async (keep = false) => {
    const convId = props.conversationId();
    if (!convId) return;
    loadSeq += 1;
    const mine = loadSeq;
    loading.set(true);
    error.set(null);
    try {
      const list = (await ConversationNetwork.groupMembers(convId)) as GroupMemberDetail[];
      if (mine !== loadSeq) return;
      const rows = Array.isArray(list) ? list : [];
      members.set(keep ? mergeGroupMembers(members(), rows) : mergeGroupMembers(rows));
    } catch (e) {
      if (mine !== loadSeq) return;
      const f = report(e, { retry: () => { void loadMembers(keep); } });
      error.set(f.message);
    } finally {
      if (mine === loadSeq) loading.set(false);
    }
  };

  effect(() => {
    if (props.open() && props.conversationId() !== null) {
      search.set("");
      filter.set("all");
      selectedKeys.set([]);
      newCategoryName.set("");
      scanSummary.set(null);
      scanWarning.set(null);
      members.set([]);
      void loadMembers();
    }
  });

  const filtered = () => {
    const q = search().trim().toLowerCase();
    const f = filter();
    return members().filter((m) => {
      if (f === "no_lead" && m.lead_id !== null) return false;
      if (f === "has_lead" && m.lead_id === null) return false;
      if (q === "") return true;
      const hay = `${m.display_name} ${m.external_id ?? ""} ${m.lead_name ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  };

  const stableKey = (m: GroupMemberDetail, fallbackIdx: number): string => {
    const idx = members().indexOf(m);
    return memberKey(m, idx >= 0 ? idx : fallbackIdx);
  };

  const filteredKeys = () => filtered().map((m, i) => stableKey(m, i));

  const selectedInFilteredCount = () => {
    const sel = new Set(selectedKeys());
    return filteredKeys().filter((k) => sel.has(k)).length;
  };

  const allFilteredSelected = () => {
    const keys = filteredKeys();
    return keys.length > 0 && selectedInFilteredCount() === keys.length;
  };

  const toggleSelect = (key: string) => {
    const prev = selectedKeys();
    if (prev.includes(key)) selectedKeys.set(prev.filter((k) => k !== key));
    else selectedKeys.set([...prev, key]);
  };

  const toggleSelectAllFiltered = () => {
    const keys = filteredKeys();
    if (keys.length === 0) return;
    if (allFilteredSelected()) {
      const toRemove = new Set(keys);
      selectedKeys.set(selectedKeys().filter((k) => !toRemove.has(k)));
    } else {
      const next = new Set(selectedKeys());
      for (const k of keys) next.add(k);
      selectedKeys.set([...next]);
    }
  };

  const clearSelection = () => {
    selectedKeys.set([]);
  };

  const runDeepScan = async () => {
    const convId = props.conversationId();
    if (!convId || scanning()) return;
    scanning.set(true);
    error.set(null);
    try {
      const out = await scanGroupMembers(convId, props.channel?.() ?? "", members());
      if (props.conversationId() !== convId) return;
      members.set(out.members);
      scanSummary.set(out.summary);
      scanWarning.set(out.warning);
      props.onScanned?.();
      notify(
        scanWarning() === null ? "Đã quét sâu danh sách thành viên nhóm." : "Đã quét xong, danh sách có thể chưa đầy đủ.",
        scanWarning() === null ? "success" : "warning",
      );
    } catch (e) {
      if (props.conversationId() !== convId) return;
      const f = report(e, { retry: () => { void runDeepScan(); } });
      error.set(f.message);
    } finally {
      scanning.set(false);
    }
  };

  const runImport = async () => {
    const convId = props.conversationId();
    if (!convId || importing()) return;
    const all = members();
    const sel = new Set(selectedKeys());
    const chosen =
      sel.size > 0
        ? all.filter((m, i) => sel.has(memberKey(m, i)))
        : all.filter((m) => m.lead_id === null);

    if (chosen.length === 0) {
      notify("Không có thành viên nào cần nhập thành khách hàng.", "warning");
      return;
    }

    importing.set(true);
    error.set(null);
    try {
      const catName = newCategoryName().trim();
      const res = (await ConversationNetwork.importGroupMembers({
        conversation_id: convId,
        members: chosen.map((m) => ({
          identity_id: m.identity_id,
          external_id: m.external_id,
          display_name: m.display_name,
          avatar_url: m.avatar_url,
          phone: null,
        })),
        category_ids: [],
        new_category_name: catName === "" ? null : catName,
        group_title: props.groupTitle(),
        skip_existing: true,
      })) as BatchImportGroupMembersResult | null;
      const imported = res?.imported_count ?? chosen.length;
      const updated = res?.updated_count ?? 0;
      notify(`Đã nhập ${imported} khách hàng mới${updated > 0 ? ` (${updated} cập nhật)` : ""}.`, "success");
      selectedKeys.set([]);
      props.onImported?.(imported);
      await loadMembers(true);
    } catch (e) {
      const f = report(e, { retry: () => { void runImport(); } });
      error.set(f.message);
    } finally {
      importing.set(false);
    }
  };

  return (
    <Modal
      testID="group-members-modal"
      open={props.open()}
      title={`Thành viên nhóm · ${props.groupTitle() || "Nhóm"}`}
      onClose={props.onClose}
      class="m-auto w-[620px] max-w-[92%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        {/* Top toolbar: search + deep scan */}
        <View class="flex-row items-center gap-2">
          <View class="min-w-0 flex-1">
            <Input
              testID="group-member-search"
              variant="search"
              value={search()}
              onValue={(v) => search.set(v)}
              placeholder="Tìm thành viên theo tên hoặc UID…"
            />
          </View>
          <Button
            testID="group-deep-scan-btn"
            size="sm"
            variant="secondary"
            icon="refresh-cw"
            label={scanning() ? "Đang quét…" : "Quét sâu"}
            disabled={scanning() || loading()}
            onPress={() => { void runDeepScan(); }}
          />
        </View>

        {/* Filter chips + counts */}
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Chip
              testID="group-filter-all"
              label={`Tất cả (${members().length})`}
              selected={filter() === "all"}
              onPress={() => filter.set("all")}
            />
            <Chip
              testID="group-filter-no-lead"
              label={`Chưa là khách (${members().filter((m) => m.lead_id === null).length})`}
              selected={filter() === "no_lead"}
              onPress={() => filter.set("no_lead")}
            />
            <Chip
              testID="group-filter-has-lead"
              label={`Đã là khách (${members().filter((m) => m.lead_id !== null).length})`}
              selected={filter() === "has_lead"}
              onPress={() => filter.set("has_lead")}
            />
          </View>
        </View>

        <If when={scanSummary() !== null}>
          <View testID="group-scan-summary" class="rounded-[8px] border border-success/30 bg-success/10 px-3 py-1.5">
            <Text class="text-xs text-success">{scanSummary() ?? ""}</Text>
          </View>
        </If>

        <If when={scanWarning() !== null}>
          <View
            testID="group-scan-warning"
            class="flex-row items-start gap-2 rounded-[8px] border border-warning/40 bg-warning/10 px-3 py-2"
          >
            <Icon name="triangle-alert" size={14} class="tint-warning mt-0.5" />
            <Text class="min-w-0 flex-1 text-xs text-ink">{scanWarning() ?? ""}</Text>
          </View>
        </If>

        <If when={error() !== null}>
          <Text testID="group-members-error" class="text-xs text-danger">{error() ?? ""}</Text>
        </If>

        <If when={loading()}>
          <Text testID="group-members-loading" class="py-6 text-center text-xs text-ink-secondary">
            Đang tải danh sách thành viên…
          </Text>
        </If>

        <If when={!loading() && members().length > 0}>
          <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-[8px] border border-edge bg-card px-2.5 py-1.5">
            <Checkbox
              testID="group-select-all-checkbox"
              checked={allFilteredSelected()}
              disabled={filtered().length === 0}
              onChange={() => toggleSelectAllFiltered()}
              label={`Chọn tất cả (${filtered().length})`}
            />
            <View class="flex-row items-center gap-2">
              <Text testID="group-selected-counter" class="text-xs text-ink-secondary tabular-nums">
                {`Đã chọn ${selectedInFilteredCount()} / ${filtered().length} thành viên`}
              </Text>
              <Button
                testID="group-clear-selection-btn"
                size="sm"
                variant="ghost"
                label="Bỏ chọn hết"
                disabled={selectedKeys().length === 0}
                onPress={clearSelection}
              />
            </View>
          </View>
        </If>

        <If when={!loading() && filtered().length === 0}>
          <Text testID="group-members-empty" class="py-6 text-center text-xs text-ink-secondary">
            Không có thành viên phù hợp.
          </Text>
        </If>

        <If when={!loading() && filtered().length > 0}>
          <Scroll class="max-h-[260px] rounded-[8px] bg-inset p-1">
            <View class="gap-1">
              <Each of={filtered()} key={(m, i) => stableKey(m, i)}>
                {(m, idx) => {
                  const key = () => stableKey(m(), idx());
                  const checked = () => selectedKeys().includes(key());
                  return (
                    <Base
                      testID={`group-member-row-${idx()}`}
                      accessibilityLabel={m().display_name}
                      onPress={() => toggleSelect(key())}
                      class={`flex-row items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 ${ROW}`}
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Checkbox
                          checked={checked()}
                          onChange={() => toggleSelect(key())}
                          label={m().display_name}
                        />
                        <If when={(m().external_id ?? "") !== ""}>
                          <Text class="truncate text-[11px] text-ink-tertiary">{m().external_id ?? ""}</Text>
                        </If>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1">
                        <If when={memberRoleLabel(m().participant_role) === "Trưởng nhóm" || memberRoleLabel(m().participant_role) === "Phó nhóm"}>
                          <Badge label={memberRoleLabel(m().participant_role)} tone="accent" />
                        </If>
                        <If when={m().lead_id !== null}>
                          <Badge label={m().lead_name || "Đã là khách"} tone="success" />
                        </If>
                      </View>
                    </Base>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </If>

        {/* Batch import controls */}
        <View class="flex-row items-center justify-between gap-2 border-t-[0.5px] border-edge pt-3">
          <View class="min-w-0 flex-1">
            <Input
              testID="group-import-category"
              value={newCategoryName()}
              onValue={(v) => newCategoryName.set(v)}
              placeholder="Tên nhóm phân loại mới (tuỳ chọn)…"
            />
          </View>
          <Button
            testID="group-import-leads-btn"
            variant="primary"
            icon="user-plus"
            label={
              importing()
                ? "Đang nhập…"
                : selectedKeys().length > 0
                  ? `Nhập ${selectedKeys().length} thành viên`
                  : "Nhập thành khách hàng"
            }
            disabled={importing() || loading() || members().length === 0}
            onPress={() => { void runImport(); }}
          />
        </View>
      </View>
    </Modal>
  );
}
