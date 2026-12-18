import { Scroll, Text, View } from "nsh";
import {
  Badge,
  Button,
  CARD,
  Chip,
  EmptyState,
  ErrorState,
  IconButton,
  Input,
  LoadingState,
  Modal,
  Page as PageFrame,
  Skeleton,
} from "../ui";
import type { BadgeTone } from "../ui/Badge";
import {
  AI_STATUSES,
  hhmm,
  useAiApproval,
  type AiApprovalState,
  type AiProposal,
  type LeadEvidence,
} from "../stores/aiApproval";

function platformLabel(platform: string): string {
  const p = platform.toLowerCase();
  if (p === "zalo") return "Zalo";
  if (p === "whatsapp") return "WhatsApp";
  if (p === "email") return "Email";
  if (p === "facebook" || p === "messenger") return "Facebook";
  return "AI";
}

function statusLabel(status: string): string {
  if (status === "APPROVED") return "ĐÃ DUYỆT";
  if (status === "REJECTED") return "ĐÃ TỪ CHỐI";
  if (status === "APPLIED") return "ĐÃ ÁP DỤNG";
  return "CHỜ DUYỆT";
}

function statusTone(status: string): BadgeTone {
  if (status === "APPROVED" || status === "APPLIED") return "success";
  if (status === "REJECTED") return "danger";
  return "warning";
}

function EvidencePanel(props: { proposal: AiProposal; state: AiApprovalState }) {
  const st = props.state;
  const ev = () => st.evidence();
  return (
    <View testID={`ai-evidence-panel-${props.proposal.id ?? 0}`} class="gap-1.5 rounded-[8px] bg-inset p-3">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-semibold text-ink">Bằng chứng từ CRM</Text>
        <IconButton testID={`ai-evidence-close-${props.proposal.id ?? 0}`} icon="x" label="Đóng bằng chứng" onPress={st.closeEvidence} />
      </View>
      <If when={st.evidenceLoading()}>
        <View class="gap-1"><Skeleton /><Skeleton /></View>
      </If>
      <If when={st.evidenceError() !== null}>
        <Text class="text-xs text-danger">{st.evidenceError() ?? ""}</Text>
      </If>
      <If when={ev()}>
        {(e: () => LeadEvidence) => (
          <View class="gap-1">
            <Text class="text-xs text-ink">
              {`Khách: ${e().lead_name}${e().lead_company ? ` · ${e().lead_company}` : ""}`}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {`${e().lead_phone || "chưa có SĐT"} · ${e().lead_email || "chưa có email"} · ${e().lead_status}`}
            </Text>
            <If when={e().deal_title !== null || e().deal_stage !== null}>
              <Text class="text-xs text-ink-secondary">
                {`Deal: ${e().deal_title ?? "—"}${e().deal_stage ? ` · ${e().deal_stage}` : ""}${e().deal_value !== null ? ` · ${e().deal_value} ${e().lead_currency}` : ""}`}
              </Text>
            </If>
            <If when={e().journey_stage !== null}>
              <Text class="text-xs text-ink-secondary">{`Hành trình: ${e().journey_stage}`}</Text>
            </If>
            <If when={e().categories.length > 0}>
              <Text class="text-xs text-ink-secondary">{`Danh mục: ${e().categories.join(", ")}`}</Text>
            </If>
            <If when={e().verified_channels.length > 0}>
              <Text class="text-xs text-ink-secondary">{`Kênh đã xác minh: ${e().verified_channels.join(", ")}`}</Text>
            </If>
            <If when={e().recent_messages.length > 0}>
              <Text class="mt-1 text-xs font-medium text-ink-secondary">Tin gần đây</Text>
              <Each of={e().recent_messages.slice(-3)} key={(m) => String(m.id)}>
                {(m) => (
                  <Text class="text-xs text-ink">
                    {`${m().direction === "inbound" ? "←" : "→"} ${m().text_content}`}
                  </Text>
                )}
              </Each>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

function ProposalCard(props: { proposal: AiProposal; state: AiApprovalState }) {
  const p = props.proposal;
  const st = props.state;
  const info = () => (p.lead_id !== null ? st.leadInfo()[p.lead_id] : undefined);
  const leadLabel = () => {
    if (p.lead_id === null) return "Lead chưa gắn kết";
    const name = info()?.name ?? "";
    return name !== "" ? name : `Lead #${p.lead_id}`;
  };
  return (
    <View testID={`ai-proposal-${p.id ?? 0}`} class={`gap-3 p-4 ${CARD}`}>
      <View class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-edge pb-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Badge label={platformLabel(p.platform)} tone="neutral" />
            <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{leadLabel()}</Text>
          </View>
          <Text class="truncate text-xs text-ink-secondary">
            {`${info()?.phone ? `${info()?.phone} · ` : ""}${platformLabel(p.platform)}`}
          </Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <Badge label={statusLabel(p.status)} tone={statusTone(p.status)} />
          <Text class="text-xs text-ink-tertiary tabular-nums">{hhmm(p.created_at)}</Text>
        </View>
      </View>

      <View class="rounded-[8px] bg-inset p-3">
        <Text testID={`ai-content-${p.id ?? 0}`} class="text-[13px] text-ink">{p.proposed_content}</Text>
      </View>

      <View class="gap-0.5 rounded-[8px] bg-inset p-3">
        <Text class="text-xs font-medium text-ink-secondary">Lý giải từ AI Agent (Evidence Ledger)</Text>
        <Text class="text-xs text-ink-secondary">{p.reasoning}</Text>
      </View>

      <View class="flex-row items-center justify-between gap-2 pt-1">
        <View class="flex-row items-center gap-1">
          <If when={p.lead_id !== null}>
            <Button
              testID={`ai-evidence-${p.id ?? 0}`}
              size="sm"
              variant="ghost"
              label="Bằng chứng"
              onPress={() => { void st.toggleEvidence(p); }}
            />
          </If>
        </View>
        <If when={p.status === "PENDING"}>
          <View class="flex-row items-center gap-2">
            <Button
              testID={`ai-reject-${p.id ?? 0}`}
              size="sm"
              variant="ghost"
              label="Từ chối"
              disabled={st.reviewing()}
              onPress={() => { void st.reject(p); }}
            />
            <IconButton
              testID={`ai-edit-${p.id ?? 0}`}
              icon="pencil"
              label="Chỉnh sửa tin nhắn"
              disabled={st.reviewing()}
              onPress={() => st.openEdit(p)}
            />
            <Button
              testID={`ai-approve-${p.id ?? 0}`}
              size="sm"
              label="Duyệt"
              disabled={st.reviewing()}
              onPress={() => { void st.approve(p); }}
            />
          </View>
        </If>
      </View>

      <If when={st.evidenceFor() === p.id}>
        <EvidencePanel proposal={p} state={st} />
      </If>
    </View>
  );
}

function EditModal(props: { state: AiApprovalState }) {
  const st = props.state;
  return (
    <Modal
      open={st.editOpen()}
      title="Chỉnh sửa tin nhắn trước khi duyệt"
      onClose={st.closeEdit}
      class="m-auto max-h-full w-[560px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        <Text class="text-xs font-medium text-ink-secondary">Nội dung tin nhắn</Text>
        <Input
          testID="ai-edit-text"
          multiline
          autoFocus
          value={st.editedContent()}
          class="min-h-[120px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
          onValue={(v) => st.editedContent.set(v)}
        />
        <Text
          testID="ai-edit-note"
          class={st.editProblem() !== null || st.editError() !== null ? "text-xs text-danger" : "text-xs text-ink-secondary"}
        >
          {st.editProblem() ?? st.editError()
            ?? (st.editChanged()
              ? "Nội dung đã sửa sẽ được lưu lại trước khi duyệt."
              : "Giữ nguyên nội dung gốc hoặc sửa trước khi duyệt.")}
        </Text>
        <View class="flex-row items-center justify-end gap-2 pt-1">
          <Button label="Huỷ" onPress={st.closeEdit} disabled={st.reviewing()} />
          <Button
            testID="ai-edit-save"
            variant="primary"
            label="Lưu & Duyệt"
            disabled={st.reviewing() || st.editProblem() !== null}
            onPress={() => { void st.saveAndApprove(); }}
          />
        </View>
      </View>
    </Modal>
  );
}

/** Human-in-the-loop queue: pending AI proposals, their evidence, and approve / reject / edit. */
export function AiApprovalScreen() {
  const st = useAiApproval();
  return (
    <PageFrame
      title="Duyệt AI"
      subtitle={
        st.ready()
          ? `${st.pendingCount()} tin chờ duyệt · Mọi tin outbound do AI soạn dừng ở đây để kiểm duyệt`
          : st.failed()
            ? "Chưa tải được hàng đợi đề xuất AI"
            : "Đang mở dữ liệu…"
      }
      actions={
        <IconButton
          testID="ai-refresh"
          icon="refresh-cw"
          label="Làm mới"
          disabled={st.loading()}
          onPress={() => { void st.load(); }}
        />
      }
    >
      <View class="min-h-0 flex-1 gap-3 px-6 pb-6">
        <If when={st.error() !== null}>
          <View testID="ai-error" class="flex-row items-center justify-between gap-2 rounded-[8px] border border-danger/30 bg-danger/10 px-3 py-2">
            <Text class="min-w-0 flex-1 text-xs text-danger">{st.error() ?? ""}</Text>
            <IconButton icon="x" label="Đóng thông báo lỗi" onPress={() => st.error.set(null)} />
          </View>
        </If>
        <If when={st.success() !== null}>
          <View testID="ai-success" class="flex-row items-center justify-between gap-2 rounded-[8px] border border-success/30 bg-success/10 px-3 py-2">
            <Text class="min-w-0 flex-1 text-xs text-success">{st.success() ?? ""}</Text>
            <IconButton icon="x" label="Đóng thông báo" onPress={() => st.success.set(null)} />
          </View>
        </If>

        <View class="flex-row flex-wrap items-center justify-between gap-3">
          <View class="w-72">
            <Input
              testID="ai-search"
              value={st.search()}
              placeholder="Tìm theo nội dung, lý do AI, khách hàng…"
              onValue={(v) => st.search.set(v)}
            />
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={AI_STATUSES} key={(s) => s.id}>
              {(s) => (
                <Chip
                  testID={`ai-filter-${s().id}`}
                  label={s().label}
                  selected={st.statusFilter() === s().id}
                  onPress={() => st.statusFilter.set(s().id)}
                />
              )}
            </Each>
          </View>
        </View>

        <If when={!st.ready() && !st.failed()}>
          <LoadingState rows={3} />
        </If>
        <If when={st.failed() && !st.ready()}>
          <ErrorState message="Chưa tải được hàng đợi đề xuất AI." onRetry={() => { void st.load(); }} />
        </If>
        <If when={st.ready() && st.loading() && st.proposals().length === 0}>
          <LoadingState rows={3} />
        </If>
        <If when={st.ready() && !st.loading() && st.filtered().length === 0}>
          <View testID="ai-empty" class="min-h-0 flex-1">
            <EmptyState
              icon="sparkles"
              title={
                st.statusFilter() === "PENDING"
                  ? "Không có tin nhắn nào đang chờ duyệt"
                  : "Không có đề xuất nào ở trạng thái này"
              }
              hint={
                st.statusFilter() === "PENDING"
                  ? "Tất cả đề xuất của AI đã được xử lý xong."
                  : "Đổi bộ lọc trạng thái để xem các đề xuất khác."
              }
            />
          </View>
        </If>
        <If when={st.filtered().length > 0}>
          <Scroll class="min-h-0 flex-1">
            <View class="gap-3 pb-2">
              <Each of={st.filtered()} key={(p) => String(p.id)}>
                {(p) => <ProposalCard proposal={p()} state={st} />}
              </Each>
            </View>
          </Scroll>
        </If>
      </View>
      <EditModal state={st} />
    </PageFrame>
  );
}
