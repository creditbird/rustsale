import { computed, List, Scroll, Text, View } from "nsh";
import { Progress } from "nsh/base";
import { Badge, Button, CARD, Checkbox, Chip, EmptyState, ErrorState, Icon, IconButton, Input, Modal, Page as PageFrame, Skeleton, Tabs } from "../ui";
import type { BadgeTone } from "../ui/Badge";
import { OutreachLeads } from "./OutreachLeads";
import { route } from "../stores/nav";
import {
  accountNickname,
  parseAccountHealth,
  type ManagedAccount,
} from "../stores/accounts";
import { formatCircuitBreakerLine } from "../stores/campaign";
import { MultiAccountSelector, type MultiAccountOption } from "../components/outreach/MultiAccountSelector";
import {
  CAMPAIGN_STATUSES, campaignProgress, dayLabel, useWhatsAppOutreach,
  type CampaignRecipient, type WhatsAppAccount, type WhatsAppCampaign, type WhatsAppState,
} from "../stores/whatsapp";

const TAGS = ["name", "phone", "company", "email", "notes"];
const MAX_PREVIEW_PHONES = 10;

function campaignTone(status: string): BadgeTone {
  const s = status.toLowerCase();
  if (s === "running" || s === "completed") return "success";
  if (s === "paused" || s === "queued") return "warning";
  if (s === "failed" || s === "cancelled") return "danger";
  return "neutral";
}

function recipientTone(status: string): BadgeTone {
  const s = status.toLowerCase();
  if (s === "delivered" || s === "read" || s === "sent") return "success";
  if (s === "running" || s === "delivery_unknown") return "warning";
  if (s === "failed" || s === "blocked") return "danger";
  return "neutral";
}

function accountLabel(account: WhatsAppAccount): string {
  const name = account.display_name?.trim() ?? "";
  if (name !== "") return name;
  const phone = account.phone_number?.trim() ?? "";
  if (phone !== "") return phone;
  return account.provider_account_key.slice(0, 10);
}

function Metric(props: { testID: string; label: string; value: string; hint?: string }) {
  return (
    <View class={`min-w-[160px] flex-1 gap-1 p-3 ${CARD}`}>
      <Text class="truncate text-xs font-medium text-ink-secondary">{props.label}</Text>
      <Text testID={props.testID} class="text-[20px] font-semibold text-ink">{props.value}</Text>
      {props.hint ? <Text class="text-xs text-ink-secondary">{props.hint}</Text> : null}
    </View>
  );
}

function StatusPills(props: { wa: WhatsAppState }) {
  const wa = props.wa;
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <Each of={CAMPAIGN_STATUSES} key={(s) => s.id}>
        {(s) => (
          <Chip testID={`wa-filter-${s().id}`}
            label={s().id === "all" ? s().label : `${s().label} (${wa.statusCount(s().id)})`}
            selected={wa.statusFilter() === s().id}
            onPress={() => wa.statusFilter.set(s().id)} />
        )}
      </Each>
    </View>
  );
}

function strategyLabel(strategy: string | undefined): string {
  return strategy === "sticky" ? "Ưu tiên nick cũ (Sticky)" : "Xoay vòng đều (Round-Robin)";
}

function CampaignCard(props: { wa: WhatsAppState; campaign: WhatsAppCampaign }) {
  const c = () => props.campaign;
  const wa = props.wa;
  const status = () => c().status.toLowerCase();
  const pauseReason = () => (c().pause_reason ?? "").trim();
  return (
    <View testID={`wa-campaign-${c().id}`}
      class={`min-w-[280px] max-w-[440px] flex-1 gap-3 p-4 ${CARD} ${pauseReason() !== "" ? "border-warning/45" : ""}`}>
      <View class="flex-row items-start justify-between gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="truncate text-[13px] font-semibold text-ink">{c().name}</Text>
          <Text class="text-xs text-ink-secondary">{`#${c().id} · ${dayLabel(c().created_at)}`}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <If when={c().rotation_strategy !== undefined}>
            <Badge
              testID={`wa-strategy-badge-${c().id}`}
              label={c().rotation_strategy === "sticky" ? "Sticky" : "Round-Robin"}
              tone="accent"
            />
          </If>
          <Badge label={c().status} tone={campaignTone(c().status)} />
        </View>
      </View>

      <If when={pauseReason() !== ""}>
        <View
          testID={`wa-pause-reason-${c().id}`}
          class="flex-row items-start gap-2 rounded-[8px] border border-warning/35 bg-warning/10 px-2.5 py-2"
        >
          <Icon name="triangle-alert" size={14} class="mt-0.5 shrink-0 tint-warning" />
          <Text class="min-w-0 flex-1 text-xs font-medium text-warning">{pauseReason()}</Text>
        </View>
      </If>

      <View class="gap-1.5">
        <View class="flex-row items-center justify-between">
          <Text testID={`wa-progress-${c().id}`} class="text-xs text-ink">
            {`Tiến độ: ${c().sent_count} / ${c().total_recipients}`}
          </Text>
          <Text class="text-xs text-ink-secondary">{`${campaignProgress(c())}%`}</Text>
        </View>
        <Progress value={campaignProgress(c())} trackClass="h-2 rounded-full bg-ink/8"
          indicatorClass="h-2 rounded-full bg-ink" />
      </View>

      <View class="flex-row gap-1">
        <View class="flex-1 items-center rounded-[6px] bg-inset py-1">
          <Text class="text-xs text-ink-secondary">Đã gửi</Text>
          <Text class="text-xs font-semibold text-ink">{String(c().sent_count)}</Text>
        </View>
        <View class="flex-1 items-center rounded-[6px] bg-inset py-1">
          <Text class="text-xs text-ink-secondary">Đến</Text>
          <Text class="text-xs font-semibold text-ink">{String(c().delivered_count)}</Text>
        </View>
        <View class="flex-1 items-center rounded-[6px] bg-inset py-1">
          <Text class="text-xs text-ink-secondary">Đọc</Text>
          <Text class="text-xs font-semibold text-ink">{String(c().read_count)}</Text>
        </View>
        <View class="flex-1 items-center rounded-[6px] bg-inset py-1">
          <Text class="text-xs text-ink-secondary">Lỗi</Text>
          <Text class="text-xs font-semibold text-ink">{String(c().failed_count)}</Text>
        </View>
      </View>

      <View class="gap-0.5 border-t-[0.5px] border-edge pt-2">
        <Text class="text-xs text-ink-secondary">
          {`Phân phối: ${strategyLabel(c().rotation_strategy)} · ${c().assigned_account_ids.length} tài khoản`}
        </Text>
        <Text class="text-xs text-ink-secondary">
          {`Nhịp gửi: ${c().rate_limit_min_delay_secs}s–${c().rate_limit_max_delay_secs}s · lô ${c().burst_limit_per_batch}/${c().burst_pause_secs}s`}
        </Text>
        <If when={c().quiet_hours_enabled}>
          <Text class="text-xs text-ink-secondary">
            {`Giờ yên tĩnh: ${c().quiet_hours_start}–${c().quiet_hours_end} (${c().timezone})`}
          </Text>
        </If>
      </View>

      <View class="flex-row items-center justify-between border-t-[0.5px] border-edge pt-2">
        <Button testID={`wa-detail-${c().id}`} size="sm" variant="ghost" label="Xem chi tiết"
          onPress={() => wa.openDetails(c())} />
        <View class="flex-row items-center gap-1">
          <If when={status() === "draft"}>
            <Button testID={`wa-start-${c().id}`} size="sm" label="Bắt đầu" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "start"); }} />
            <Button testID={`wa-cancel-${c().id}`} size="sm" variant="ghost" label="Huỷ" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "cancel"); }} />
          </If>
          <If when={status() === "queued" || status() === "running"}>
            <Button testID={`wa-pause-${c().id}`} size="sm" label="Tạm dừng" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "pause"); }} />
            <Button testID={`wa-cancel-${c().id}`} size="sm" variant="ghost" label="Huỷ" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "cancel"); }} />
          </If>
          <If when={status() === "paused"}>
            <Button testID={`wa-resume-${c().id}`} size="sm" label="Tiếp tục" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "resume"); }} />
            <Button testID={`wa-cancel-${c().id}`} size="sm" variant="ghost" label="Huỷ" disabled={wa.controllingId() === c().id}
              onPress={() => { void wa.control(c(), "cancel"); }} />
          </If>
        </View>
      </View>
    </View>
  );
}

function RecipientRow(props: { row: CampaignRecipient }) {
  const r = props.row;
  return (
    <View testID={`wa-recipient-${r.id}`} class="flex-row items-center border-b-[0.5px] border-edge px-2 py-2">
      <Text class="flex-[2] truncate text-xs text-ink">{r.recipient_phone_e164 || r.recipient_phone_raw}</Text>
      <View class="flex-1"><Badge label={r.status} tone={recipientTone(r.status)} /></View>
      <Text class="flex-[2] truncate pr-2 text-xs text-ink-secondary">
        {r.skip_reason ?? r.last_error ?? "—"}
      </Text>
      <Text class="flex-[3] truncate pr-2 text-xs text-ink-secondary">{r.rendered_text ?? "—"}</Text>
      <Text class="w-10 text-center text-xs text-ink">{String(r.attempt_count)}</Text>
    </View>
  );
}

function CreateCampaignModal(props: { wa: WhatsAppState }) {
  const wa = props.wa;
  const metaById = computed(() => {
    const map = new Map<number, ManagedAccount>();
    for (const m of wa.managedAccountsMeta()) map.set(m.id, m);
    return map;
  });
  const waAccountOptions = computed<MultiAccountOption[]>(() =>
    wa.accounts().map((a) => {
      const meta = metaById().get(a.id);
      const paused = meta ? (meta.pausedAt !== null && meta.pausedAt !== "") || meta.status === "paused" : false;
      const health = meta ? parseAccountHealth(meta.healthJson, meta) : null;
      return {
        key: String(a.id),
        accountId: a.id,
        label: meta ? accountNickname(meta) : accountLabel(a),
        subtitle: a.phone_number ?? a.provider_account_key,
        colorTag: meta?.colorTag ?? "emerald",
        todayOutbound: meta?.todayOutbound,
        ratePolicyJson: meta?.ratePolicyJson,
        online: !paused,
        paused,
        health,
        testID: `wa-account-${a.id}`,
      };
    }),
  );
  const chosenKeyStrings = computed(() => wa.chosenAccounts().map((id) => String(id)));

  return (
    <Modal open={wa.createOpen()} title="Tạo chiến dịch WhatsApp" onClose={wa.closeCreate}
      class="m-auto h-[680px] max-h-full w-[960px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
      <View class="min-h-0 flex-1 gap-3">
        <If when={wa.createError() !== null}>
          <View testID="wa-create-error" class="rounded-[8px] border border-danger/40 bg-danger/10 p-2">
            <Text class="text-xs text-danger">{wa.createError() ?? ""}</Text>
          </View>
        </If>
        <Scroll class="min-h-0 flex-1">
          <View class="gap-4 pr-2">
            <View class="gap-1">
              <Text class="text-xs font-semibold text-ink">Tên chiến dịch *</Text>
              <Input testID="wa-name" value={wa.name()} placeholder="Ví dụ: Chăm sóc khách hàng tháng 11"
                onValue={(v) => wa.name.set(v)} />
            </View>

            <View class="gap-2 rounded-[10px] border border-edge bg-inset/50 p-3">
              <If when={wa.accounts().length === 0}>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-ink-secondary">Chưa có tài khoản WhatsApp nào.</Text>
                  <Button testID="wa-open-settings" size="sm" variant="ghost" label="Mở Cài đặt"
                    onPress={() => { wa.closeCreate(); route.set("settings"); }} />
                </View>
              </If>
              <If when={wa.accounts().length > 0}>
                <MultiAccountSelector
                  title="Tài khoản gửi WhatsApp *"
                  items={waAccountOptions}
                  selectedKeys={chosenKeyStrings}
                  onToggle={(key) => wa.toggleAccount(Number(key))}
                  strategy={wa.rotationStrategy}
                  onStrategyChange={(s) => wa.rotationStrategy.set(s)}
                  testIDPrefix="wa-multi"
                />
              </If>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-semibold text-ink">Nội dung tin nhắn *</Text>
              <Input testID="wa-template" multiline value={wa.template()}
                class="min-h-[96px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                placeholder="Nhập nội dung, dùng {A|B} cho spintax và [name], [company]…"
                onValue={(v) => wa.template.set(v)} />
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Text class="text-xs text-ink-secondary">Chèn biến:</Text>
                <Each of={TAGS} key={(t) => t}>
                  {(t) => (
                    <Button testID={`wa-tag-${t()}`} size="sm" variant="ghost" label={`+ [${t()}]`}
                      onPress={() => wa.insertTag(t())} />
                  )}
                </Each>
              </View>
              <View class="gap-1 rounded-[8px] bg-inset p-2.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-semibold text-ink">Xem trước spintax</Text>
                  <IconButton testID="wa-reroll" icon="refresh-cw" label="Đổi mẫu xem trước"
                    onPress={wa.shufflePreview} />
                </View>
                <Text testID="wa-preview" class="text-xs italic text-ink">{wa.renderedPreview()}</Text>
              </View>
            </View>

            <View class="gap-2 rounded-[8px] bg-inset p-3">
              <Text class="text-xs font-semibold text-ink">Chống chặn: nhịp gửi và giờ yên tĩnh</Text>
              <View class="flex-row flex-wrap gap-2">
                <View class="min-w-[120px] flex-1 gap-1">
                  <Text class="text-xs text-ink-secondary">Trễ tối thiểu (giây)</Text>
                  <Input testID="wa-min-delay" value={wa.minDelay()} onValue={(v) => wa.minDelay.set(v)} />
                </View>
                <View class="min-w-[120px] flex-1 gap-1">
                  <Text class="text-xs text-ink-secondary">Trễ tối đa (giây)</Text>
                  <Input testID="wa-max-delay" value={wa.maxDelay()} onValue={(v) => wa.maxDelay.set(v)} />
                </View>
                <View class="min-w-[120px] flex-1 gap-1">
                  <Text class="text-xs text-ink-secondary">Số tin mỗi lô</Text>
                  <Input testID="wa-burst-limit" value={wa.burstLimit()} onValue={(v) => wa.burstLimit.set(v)} />
                </View>
                <View class="min-w-[120px] flex-1 gap-1">
                  <Text class="text-xs text-ink-secondary">Nghỉ giữa lô (giây)</Text>
                  <Input testID="wa-burst-pause" value={wa.burstPause()} onValue={(v) => wa.burstPause.set(v)} />
                </View>
              </View>
              <Checkbox testID="wa-quiet" checked={wa.quietEnabled()} onChange={(v) => wa.quietEnabled.set(v)}
                label="Bật giờ yên tĩnh" />
              <If when={wa.quietEnabled()}>
                <View class="flex-row flex-wrap gap-2 pl-6">
                  <View class="min-w-[120px] flex-1 gap-1">
                    <Text class="text-xs text-ink-secondary">Bắt đầu</Text>
                    <Input testID="wa-quiet-start" value={wa.quietStart()} onValue={(v) => wa.quietStart.set(v)} />
                  </View>
                  <View class="min-w-[120px] flex-1 gap-1">
                    <Text class="text-xs text-ink-secondary">Kết thúc</Text>
                    <Input testID="wa-quiet-end" value={wa.quietEnd()} onValue={(v) => wa.quietEnd.set(v)} />
                  </View>
                  <View class="min-w-[160px] flex-1 gap-1">
                    <Text class="text-xs text-ink-secondary">Múi giờ</Text>
                    <Input testID="wa-timezone" value={wa.timezone()} onValue={(v) => wa.timezone.set(v)} />
                  </View>
                </View>
              </If>
            </View>

            <View class="gap-2 rounded-[8px] bg-inset p-3">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-semibold text-ink">Người nhận</Text>
                <Badge label={`${wa.recipientCount()} người nhận`} tone="neutral" />
              </View>
              <Tabs
                kind="pill"
                label="Nguồn người nhận"
                value={wa.recipientMode()}
                onValue={(id) => wa.recipientMode.set(id === "manual" ? "manual" : "crm")}
                items={[
                  { id: "crm", label: "Từ CRM", testID: "wa-mode-crm" },
                  { id: "manual", label: "Số thủ công", testID: "wa-mode-manual" },
                ]}
              />

              <If when={wa.recipientMode() === "crm"}>
                <View class="gap-2">
                  <Checkbox testID="wa-target-all" checked={wa.pick.allMatch()}
                    onChange={(v) => { if (v) wa.pick.selectAll(); else wa.pick.clearChoice(); }}
                    label="Gửi tất cả lead khớp bộ lọc (bỏ chọn để tự chọn từng lead)" />
                  <View class="h-[300px]">
                    <OutreachLeadsTable wa={wa} />
                  </View>
                </View>
              </If>

              <If when={wa.recipientMode() === "manual"}>
                <View class="gap-2">
                  <Input testID="wa-manual" multiline value={wa.manualPhones()}
                    class="min-h-[96px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                    placeholder="Mỗi dòng một số, hoặc cách nhau bằng dấu phẩy/chấm phẩy"
                    onValue={(v) => wa.manualPhones.set(v)} />
                  <If when={wa.parsedManual().length > 0}>
                    <View class="gap-1 rounded-[8px] bg-inset p-2">
                      <Text testID="wa-manual-count" class="text-xs font-semibold text-ink">
                        {`Số hợp lệ sau chuẩn hoá (${wa.parsedManual().length}):`}
                      </Text>
                      <View class="flex-row flex-wrap gap-1">
                        <Each of={wa.parsedManual().slice(0, MAX_PREVIEW_PHONES)} key={(p) => p.e164}>
                          {(p) => <Badge label={p().e164} tone="neutral" />}
                        </Each>
                      </View>
                    </View>
                  </If>
                </View>
              </If>
            </View>
          </View>
        </Scroll>
        <View class="flex-row items-center justify-end gap-2 border-t-[0.5px] border-edge pt-3">
          <Button label="Huỷ" onPress={wa.closeCreate} disabled={wa.creating()} />
          <Button testID="wa-create-submit" variant="primary" disabled={wa.creating()}
            label={wa.creating() ? "Đang tạo…" : "Tạo chiến dịch"}
            onPress={() => { void wa.create(); }} />
        </View>
      </View>
    </Modal>
  );
}

/** The L2 lead picker, scoped to the WhatsApp dialog (phone-capable leads, no Zalo history filters). */
function OutreachLeadsTable(props: { wa: WhatsAppState }) {
  return <OutreachLeads pick={props.wa.pick} prefix="wap" zalo={false} showSegmentation={false} />;
}

function DetailsModal(props: { wa: WhatsAppState }) {
  const wa = props.wa;
  return (
    <Modal open={wa.detailsOpen()} title="Chi tiết chiến dịch" onClose={wa.closeDetails}
      class="m-auto h-[640px] max-h-full w-[900px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
      <View class="min-h-0 flex-1 gap-3">
        <If when={wa.selected()}>
          {(c) => (
            <View class="gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1">
                  <Text class="truncate text-[13px] font-semibold text-ink">{c().name}</Text>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Badge label={c().status} tone={campaignTone(c().status)} />
                    <Badge label={strategyLabel(c().rotation_strategy)} tone="accent" />
                    <Text testID="wa-details-caption" class="text-xs text-ink-secondary">
                      {`${wa.recipients().length} / ${c().total_recipients} người nhận`}
                    </Text>
                  </View>
                </View>
                <IconButton testID="wa-details-refresh" icon="refresh-cw" label="Làm mới danh sách người nhận"
                  disabled={wa.recipientsLoading()} onPress={() => { void wa.openDetails(c()); }} />
              </View>
              <If when={(c().pause_reason ?? "").trim() !== ""}>
                <View
                  testID="wa-details-pause-reason"
                  class="flex-row items-start gap-2 rounded-[8px] border border-warning/35 bg-warning/10 px-2.5 py-2"
                >
                  <Icon name="triangle-alert" size={14} class="mt-0.5 shrink-0 tint-warning" />
                  <Text class="min-w-0 flex-1 text-xs font-medium text-warning">{c().pause_reason ?? ""}</Text>
                </View>
              </If>
            </View>
          )}
        </If>

        <View class="flex-row items-center border-b-[0.5px] border-edge bg-inset px-2 py-2">
          <Text class="flex-[2] text-xs font-medium text-ink-secondary">Số điện thoại</Text>
          <Text class="flex-1 text-xs font-medium text-ink-secondary">Trạng thái</Text>
          <Text class="flex-[2] text-xs font-medium text-ink-secondary">Lý do / lỗi</Text>
          <Text class="flex-[3] text-xs font-medium text-ink-secondary">Tin đã render</Text>
          <Text class="w-10 text-center text-xs font-medium text-ink-secondary">Thử</Text>
        </View>

        <If when={wa.recipientsLoading() && wa.recipients().length === 0}>
          <View class="gap-2 p-2"><Skeleton /><Skeleton /><Skeleton /></View>
        </If>
        <If when={!wa.recipientsLoading() && wa.recipients().length === 0}>
          <EmptyState icon="users" title="Chưa có người nhận" hint="Chiến dịch này chưa được nạp danh sách gửi." />
        </If>
        <View class="min-h-[160px] flex-1 overflow-hidden rounded-[8px] border border-edge">
          <List testID="wa-recipients-list" each={wa.recipients()} keyExtractor={(r) => String(r.id)}
            estimatedItemSize={40} onLoadMore={wa.moreRecipients} class="min-h-0 flex-1">
            {(r) => <RecipientRow row={r()} />}
          </List>
        </View>
        <If when={!wa.recipientsDone() && wa.recipients().length > 0}>
          <View class="flex-row justify-center">
            <Button testID="wa-recipients-more" size="sm" variant="ghost" label="Xem thêm"
              onPress={wa.moreRecipients} disabled={wa.recipientsLoading()} />
          </View>
        </If>
        <View class="flex-row justify-end border-t-[0.5px] border-edge pt-2">
          <Button testID="wa-details-close" label="Đóng" onPress={wa.closeDetails} />
        </View>
      </View>
    </Modal>
  );
}

/** WhatsApp campaigns: metrics, filters, campaign cards with controls, create form and recipient ledger. */
export function WhatsAppOutreachScreen() {
  const wa = useWhatsAppOutreach();
  return (
    <View class="min-h-0 flex-1">
      <PageFrame
        title="WhatsApp Outreach"
        subtitle="Chiến dịch gửi hàng loạt nhiều tài khoản, có nhịp gửi chống chặn và lọc người nhận."
        actions={
          <View class="flex-row items-center gap-2">
            <IconButton testID="wa-refresh" icon="refresh-cw" label="Làm mới" disabled={wa.loading()}
              onPress={() => { void wa.loadCampaigns(); }} />
            <IconButton icon="settings" label="Cài đặt tài khoản WhatsApp" onPress={() => route.set("settings")} />
            <Button testID="wa-new" size="sm" variant="primary" icon="plus" label="Chiến dịch mới"
              onPress={wa.openCreate} />
          </View>
        }
      >
        <Scroll class="min-h-0 flex-1">
          <View class="gap-4 px-6 pb-6">
            <View class="flex-row flex-wrap gap-3">
              <Metric testID="wa-metric-total" label="Tổng chiến dịch" value={String(wa.totalCampaigns())} />
              <Metric testID="wa-metric-running" label="Đang chạy / chờ" value={String(wa.runningCampaigns())} />
              <Metric testID="wa-metric-sent" label="Tổng đã gửi" value={String(wa.totalSent())} />
              <Metric testID="wa-metric-rate" label="Tỉ lệ đến + đọc" value={`${wa.deliveryReadRate()}%`}
                hint={`${wa.totalDelivered()} đến / ${wa.totalRead()} đọc`} />
              <Metric testID="wa-metric-skipped" label="Bị bỏ qua" value={String(wa.totalSkipped())} />
            </View>

            <If when={wa.circuitBreakerEvents().length > 0}>
              <View testID="wa-circuit-alerts" class="gap-1.5">
                <Each of={wa.circuitBreakerEvents().slice(-3)} key={(ev) => String(ev.id)}>
                  {(ev) => (
                    <View
                      class={`flex-row items-center gap-2 rounded-[10px] border px-3 py-2 ${
                        ev().campaignPaused
                          ? "border-danger/35 bg-danger/10"
                          : "border-warning/35 bg-warning/10"
                      }`}
                    >
                      <Icon
                        name="triangle-alert"
                        size={14}
                        class={ev().campaignPaused ? "shrink-0 tint-danger" : "shrink-0 tint-warning"}
                      />
                      <Badge label="Chống chặn" tone={ev().campaignPaused ? "danger" : "warning"} />
                      <Text
                        class={`min-w-0 flex-1 text-xs font-medium ${
                          ev().campaignPaused ? "text-danger" : "text-warning"
                        }`}
                      >
                        {formatCircuitBreakerLine(ev())}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <View class="flex-row flex-wrap items-center justify-between gap-3 border-b-[0.5px] border-edge pb-3">
              <StatusPills wa={wa} />
              <View class="w-64">
                <Input testID="wa-search" variant="search" value={wa.searchQuery()} placeholder="Tìm tên chiến dịch…"
                  onValue={(v) => wa.searchQuery.set(v)} />
              </View>
            </View>

            <If when={!wa.ready() && !wa.loadFailed()}>
              <View class="flex-row flex-wrap gap-3"><Skeleton class="h-40 flex-1" /><Skeleton class="h-40 flex-1" /></View>
            </If>
            <If when={wa.loadFailed() && !wa.ready()}>
              <ErrorState message="Chưa tải được danh sách chiến dịch." onRetry={() => { void wa.loadCampaigns(); }} />
            </If>
            <If when={wa.ready() && wa.filtered().length === 0}>
              <EmptyState icon="megaphone" title="Chưa có chiến dịch nào"
                hint="Tạo chiến dịch mới để gửi WhatsApp hàng loạt có kiểm soát." />
            </If>
            <View class="flex-row flex-wrap gap-3">
              <Each of={wa.filtered()} key={(c) => String(c.id)}>
                {(c) => <CampaignCard wa={wa} campaign={c()} />}
              </Each>
            </View>
          </View>
        </Scroll>
      </PageFrame>
      <CreateCampaignModal wa={wa} />
      <DetailsModal wa={wa} />
    </View>
  );
}
