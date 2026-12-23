import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Accounts, Campaigns, Leads, Templates } from "../stores/coreBridge";
import { categoriesPage, readPages } from "../stores/crmPages";
import { Badge, Button, CARD, Checkbox, Chip, EmptyState, ErrorState, FOCUS, Icon, IconButton, Input, LoadingState, Modal, Page as PageFrame, ROW, Skeleton } from "../ui";
import { Button as Base } from "nsh/base";
import type { BadgeTone } from "../ui/Badge";
import { startCore, type Page } from "../stores/core";
import { onLocalEvent } from "../stores/coreEvents";
import { notify, report } from "../stores/toast";
import { tickUnifiedCampaignsOnce, UNIFIED_CAMPAIGN_UPDATED_EVENT } from "../stores/unifiedCampaignScheduler";
import {
  accountNickname,
  normalizeManagedAccount,
  parseAccountHealth,
  type ManagedAccount,
  type RotationStrategy,
} from "../stores/accounts";
import { channelLabel, normalizeChannel } from "../stores/channelRegistry";
import { formatCircuitBreakerLine, unifiedCircuitBreakerEvents } from "../stores/campaign";
import { MultiAccountSelector, RotationStrategyPicker, type MultiAccountOption } from "../components/outreach/MultiAccountSelector";
import {
  CHANNELS, CONDITIONS, DELAYS, PLACEHOLDERS, ROTATION_CHANNELS, TEMPLATE_CHANNELS, TEMPLATE_STAGES,
  buildPayload, delayLabel, describeRemoved, filterTemplates, formatStepAnalytics, moveStep, newStep, parseTags, parseUnifiedRotation, percent, previewSpintax, renumber,
  statusLabel, stepsToDrafts, stringifyTags, validateCampaign, validateTemplateDraft,
  type CampaignAnalytics, type RemovedStepImpact, type RotationChannelId, type StepDraft, type StepRecord, type TemplateFolder, type TemplateRecord, type UnifiedCampaign, type UnifiedCampaignRotation,
} from "../stores/campaigns";

interface PickLead { id: number; name: string; phone: string; company: string }

function tone(status: string): BadgeTone {
  if (status === "ACTIVE") return "success";
  if (status === "PAUSED") return "warning";
  return "neutral";
}

function Metric(props: { testID: string; label: string; value: string }) {
  return (
    <View class={`min-w-[140px] flex-1 gap-1 p-3 ${CARD}`}>
      <Text class="text-xs text-ink-secondary">{props.label}</Text>
      <Text testID={props.testID} class="text-[20px] font-semibold text-ink">{props.value}</Text>
    </View>
  );
}

/** Chiến dịch (UI-32/33): the unified multi-step campaigns, their builder, enrolment and analytics. */
export function CampaignCenterScreen() {
  const campaigns = signal<UnifiedCampaign[]>([]);
  const loaded = signal(false);
  const failed = signal(false);
  const busy = signal<number | null>(null);

  const loadList = async () => {
    try {
      await startCore();
      campaigns.set((await Campaigns.unifiedCampaigns()) as UnifiedCampaign[]);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void loadList(); } });
    } finally {
      loaded.set(true);
    }
  };

  // ---- builder
  const building = signal(false);
  const name = signal("");
  const description = signal("");
  const steps = signal<StepDraft[]>([]);
  const buildError = signal<string | null>(null);
  const saving = signal(false);
  // RS #572 Wave 4: multi-account rotation state for unified campaigns (`schedule_config_json.rotation`).
  const allAccounts = signal<ManagedAccount[]>([]);
  const rotationStrategy = signal<RotationStrategy>("round_robin");
  const rotationAccountIds = signal<Partial<Record<RotationChannelId, number[]>>>({});
  const rotationTouched = signal(false);

  const loadAccountsForBuilder = async () => {
    try {
      await startCore();
      const raw = (await Accounts.list({ includeDisabled: false })) as unknown[];
      allAccounts.set(
        Array.isArray(raw)
          ? raw.map(normalizeManagedAccount).filter((a): a is ManagedAccount => a !== null)
          : [],
      );
    } catch {
      /* non-fatal if Accounts.list is unavailable in older harness stubs */
    }
  };

  const activeRotationChannels = computed<RotationChannelId[]>(() => {
    const used = new Set(steps().map((s) => normalizeChannel(s.channel)));
    return ROTATION_CHANNELS.filter((ch) => used.has(ch));
  });

  const optionsForChannel = (ch: RotationChannelId): MultiAccountOption[] =>
    allAccounts()
      .filter((a) => normalizeChannel(a.channel) === ch && a.enabled !== false)
      .map((a) => {
        const paused = (a.pausedAt !== null && a.pausedAt !== "") || a.status === "paused";
        const health = parseAccountHealth(a.healthJson, a);
        const online = !paused && (a.workerRunning || a.status === "running" || a.connectionStatus === "connected" || a.connectionStatus === "synced");
        return {
          key: String(a.id),
          accountId: a.id,
          label: accountNickname(a),
          subtitle: a.label ? a.displayName : null,
          colorTag: a.colorTag,
          todayOutbound: a.todayOutbound,
          ratePolicyJson: a.ratePolicyJson,
          online,
          paused,
          health,
          testID: `cc-rot-${ch}-acc-${a.id}`,
        };
      });

  const toggleChannelAccount = (ch: RotationChannelId, key: string) => {
    const id = Number(key);
    if (!Number.isInteger(id) || id <= 0) return;
    const cur = rotationAccountIds()[ch] ?? [];
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : cur.concat([id]);
    rotationAccountIds.set({ ...rotationAccountIds(), [ch]: next });
    rotationTouched.set(true);
  };

  // editing: the campaign being edited (null = a new one) and where its stored steps are in loading
  const editing = signal<UnifiedCampaign | null>(null);
  const stepsState = signal<"ready" | "loading" | "error">("ready");
  let editGen = 0;

  const openBuilder = () => {
    editGen += 1;
    editing.set(null);
    stepsState.set("ready");
    name.set("");
    description.set("");
    steps.set([newStep(1)]);
    rotationStrategy.set("round_robin");
    rotationAccountIds.set({});
    rotationTouched.set(false);
    buildError.set(null);
    building.set(true);
    void loadAccountsForBuilder();
  };
  const loadEditSteps = async (c: UnifiedCampaign) => {
    editGen += 1;
    const mine = editGen;
    stepsState.set("loading");
    buildError.set(null);
    try {
      await startCore();
      const rows = (await Campaigns.unifiedCampaignSteps(c.id)) as StepRecord[];
      if (mine !== editGen) return;
      steps.set(stepsToDrafts(rows));
      stepsState.set("ready");
    } catch (e) {
      if (mine !== editGen) return;
      stepsState.set("error");
      report(e, { retry: () => { void loadEditSteps(c); } });
    }
  };
  const openEditor = (c: UnifiedCampaign) => {
    editing.set(c);
    name.set(c.name);
    description.set(c.description ?? "");
    steps.set([]);
    const parsedRot = parseUnifiedRotation(c.schedule_config_json);
    rotationStrategy.set(parsedRot.strategy);
    rotationAccountIds.set(parsedRot.account_ids);
    rotationTouched.set(false);
    building.set(true);
    void loadEditSteps(c);
    void loadAccountsForBuilder();
  };
  const closeBuilder = () => {
    editGen += 1;
    building.set(false);
  };
  const patchStep = (i: number, patch: Partial<StepDraft>) =>
    steps.set(steps().map((s, k) => (k === i ? { ...s, ...patch } : s)));
  const addStep = () => steps.set([...steps(), newStep(steps().length + 1, steps()[steps().length - 1])]);
  const removeStep = (i: number) => steps.set(renumber(steps().filter((_, k) => k !== i)));

  // Saving an edit that removes a step with customers still waiting asks first; the body checked is the body saved.
  const removal = signal<{ body: ReturnType<typeof buildPayload>; impact: RemovedStepImpact[] } | null>(null);

  const commit = async (body: ReturnType<typeof buildPayload>, confirmRemovePending = false) => {
    try {
      await Campaigns.saveUnifiedCampaign(body.campaign, body.steps, confirmRemovePending);
      removal.set(null);
      closeBuilder();
      notify("Đã lưu chiến dịch", "success");
      await loadList();
    } catch (e) {
      removal.set(null);
      const f = report(e, { retry: () => { void save(); } });
      if (f.action === "fix") buildError.set(f.message);
    }
  };

  const save = async () => {
    if (saving()) return;
    if (stepsState() !== "ready") return;
    const problem = validateCampaign(name(), steps());
    if (problem !== null) { buildError.set(problem); return; }
    saving.set(true);
    buildError.set(null);
    try {
      const target = editing();
      const activeChs = activeRotationChannels();
      const filteredAccIds: Partial<Record<RotationChannelId, number[]>> = {};
      for (const ch of activeChs) {
        const ids = rotationAccountIds()[ch];
        if (Array.isArray(ids) && ids.length > 0) filteredAccIds[ch] = ids;
      }
      const hasAnyRotation =
        rotationTouched() ||
        Object.keys(filteredAccIds).length > 0 ||
        rotationStrategy() !== "round_robin";
      const rotationPayload: UnifiedCampaignRotation | undefined = hasAnyRotation
        ? { strategy: rotationStrategy(), account_ids: filteredAccIds }
        : undefined;
      const body = buildPayload(name(), description(), steps(), target ?? undefined, rotationPayload);
      if (target !== null) {
        const impact = (await Campaigns.unifiedCampaignSaveImpact(target.id, body.steps)) as RemovedStepImpact[];
        if (impact.length > 0) {
          removal.set({ body, impact });
          return;
        }
      }
      await commit(body, false);
    } catch (e) {
      const f = report(e, { retry: () => { void save(); } });
      if (f.action === "fix") buildError.set(f.message);
    } finally {
      saving.set(false);
    }
  };
  const confirmRemoval = async () => {
    const pending = removal();
    if (pending === null || saving()) return;
    saving.set(true);
    try {
      await commit(pending.body, true);
    } finally {
      saving.set(false);
    }
  };

  // ---- templates (UI-35): the builder dialog is hidden while one of these is open, its draft stays in the signals
  const pickFor = signal<number | null>(null);
  const tplList = signal<TemplateRecord[]>([]);
  const tplFolders = signal<TemplateFolder[]>([]);
  const tplLoading = signal(false);
  const tplQuery = signal("");
  const tplChannel = signal("all");
  const tplFolder = signal<number | null>(null);
  const tplSelected = signal<number | null>(null);
  const tplPreview = signal("");
  const filtered = () => filterTemplates(tplList(), tplChannel(), tplFolder(), tplQuery());
  const selected = () => tplList().find((t) => t.id === tplSelected()) ?? null;

  const selectTpl = (t: TemplateRecord) => {
    tplSelected.set(t.id);
    tplPreview.set(previewSpintax(t.content));
  };
  const loadTemplates = async () => {
    tplLoading.set(true);
    try {
      const [list, folders] = await Promise.all([Templates.list(null), Templates.folders()]);
      tplList.set(list as TemplateRecord[]);
      tplFolders.set(folders as TemplateFolder[]);
    } catch (e) {
      report(e, { retry: () => { void loadTemplates(); } });
    } finally {
      tplLoading.set(false);
    }
  };
  const openPicker = (i: number) => {
    pickFor.set(i);
    tplQuery.set("");
    tplFolder.set(null);
    tplChannel.set(steps()[i]?.channel ?? "all");
    tplSelected.set(null);
    tplPreview.set("");
    void loadTemplates();
  };
  const chooseTpl = () => {
    const i = pickFor();
    const t = selected();
    if (i === null || t === null) return;
    patchStep(i, {
      template_content: t.content,
      template_id: t.id,
      ...(t.ai_prompt ? { ai_prompt_override: t.ai_prompt } : {}),
      ...(t.channel !== "omnichannel" ? { channel: t.channel } : {}),
    });
    pickFor.set(null);
    void Templates.incrementUsage(t.id).catch(() => undefined);
  };

  const saveTplFor = signal<number | null>(null);
  const tName = signal("");
  const tChannel = signal("zalo");
  const tFolder = signal<number | null>(null);
  const tStage = signal("cold");
  const tSubject = signal("");
  const tContent = signal("");
  const tMedia = signal("");
  const tAi = signal("");
  const tTags = signal("");
  const tNewFolder = signal("");
  const tError = signal<string | null>(null);
  const tSaving = signal(false);
  const tPreview = signal<string | null>(null);

  const openSaveTpl = (i: number) => {
    const s = steps()[i];
    if (s === undefined) return;
    tName.set("");
    tChannel.set(s.channel);
    tFolder.set(null);
    tStage.set("cold");
    tSubject.set("");
    tContent.set(s.template_content);
    tMedia.set("");
    tAi.set(s.ai_prompt_override ?? "");
    tTags.set("");
    tNewFolder.set("");
    tError.set(null);
    tPreview.set(null);
    saveTplFor.set(i);
    void (async () => {
      try {
        tplFolders.set((await Templates.folders()) as TemplateFolder[]);
      } catch (e) {
        report(e, {});
      }
    })();
  };
  const addFolder = async () => {
    const n = tNewFolder().trim();
    if (n === "") return;
    try {
      const id = Number(await Templates.createFolder(n, null));
      tplFolders.set((await Templates.folders()) as TemplateFolder[]);
      tFolder.set(id);
      tNewFolder.set("");
    } catch (e) {
      const f = report(e, {});
      if (f.action === "fix") tError.set(f.message);
    }
  };
  const submitTpl = async () => {
    if (tSaving()) return;
    const i = saveTplFor();
    const problem = validateTemplateDraft(tName(), tContent());
    if (problem !== null) { tError.set(problem); return; }
    if (i === null) return;
    tSaving.set(true);
    tError.set(null);
    try {
      const id = Number(await Templates.createTemplate({
        name: tName().trim(),
        channel: tChannel(),
        folder_id: tFolder(),
        stage: tStage(),
        subject: tSubject().trim() === "" ? null : tSubject().trim(),
        content: tContent().trim(),
        media_url: tMedia().trim() === "" ? null : tMedia().trim(),
        ai_prompt: tAi().trim() === "" ? null : tAi().trim(),
        tags_json: stringifyTags(tTags()),
      }));
      patchStep(i, { template_id: id, template_content: tContent().trim() });
      saveTplFor.set(null);
      notify("Đã lưu thành mẫu", "success");
    } catch (e) {
      const f = report(e, { retry: () => { void submitTpl(); } });
      if (f.action === "fix") tError.set(f.message);
    } finally {
      tSaving.set(false);
    }
  };

  // ---- start / pause
  const toggle = async (c: UnifiedCampaign) => {
    if (busy() !== null) return;
    busy.set(c.id);
    try {
      const activating = c.status !== "ACTIVE";
      if (!activating) await Campaigns.pauseUnifiedCampaign(c.id);
      else await Campaigns.startUnifiedCampaign(c.id);
      notify(activating ? `Đã kích hoạt "${c.name}"` : `Đã tạm dừng "${c.name}"`, "success");
      await loadList();
      if (activating) {
        void tickUnifiedCampaignsOnce({ silent: true });
      }
    } catch (e) {
      report(e, { refresh: () => { void loadList(); }, retry: () => { void toggle(c); } });
    } finally {
      busy.set(null);
    }
  };

  // ---- delete
  const deleting = signal<UnifiedCampaign | null>(null);
  /** A delete in flight: a second press on Xoá waits (a repeat would fail in the core as "not found"). */
  const deletingBusy = signal(false);
  const confirmDelete = async () => {
    const c = deleting();
    if (c === null || deletingBusy()) return;
    deletingBusy.set(true);
    try {
      await Campaigns.deleteUnifiedCampaign(c.id);
      deleting.set(null);
      notify(`Đã xoá "${c.name}"`, "success");
      await loadList();
    } catch (e) {
      deleting.set(null);
      report(e, { refresh: () => { void loadList(); } });
    } finally {
      deletingBusy.set(false);
    }
  };

  // ---- analytics
  const analyticsFor = signal<UnifiedCampaign | null>(null);
  const analytics = signal<CampaignAnalytics | null>(null);
  const openAnalytics = async (c: UnifiedCampaign) => {
    analyticsFor.set(c);
    analytics.set(null);
    try {
      const a = (await Campaigns.unifiedCampaignAnalytics(c.id)) as CampaignAnalytics;
      if (analyticsFor()?.id === c.id) analytics.set(a);
    } catch (e) {
      analyticsFor.set(null);
      report(e, { refresh: () => { void loadList(); }, retry: () => { void openAnalytics(c); } });
    }
  };

  // ---- enrol
  const enrolFor = signal<UnifiedCampaign | null>(null);
  const leads = signal<PickLead[]>([]);
  const leadsLoading = signal(false);
  const search = signal("");
  const categoryId = signal<number | null>(null);
  const categories = signal<{ id: number; name: string }[]>([]);
  const chosen = signal<number[]>([]);
  const enrolling = signal(false);
  let leadGen = 0;

  const loadLeads = async () => {
    leadGen += 1;
    const mine = leadGen;
    leadsLoading.set(true);
    try {
      const page = (await Leads.page(
        { search: search().trim() || undefined, categoryId: categoryId() ?? undefined, sort: "name" },
        null,
        100,
      )) as Page<PickLead>;
      if (mine === leadGen) leads.set(page.items);
    } catch (e) {
      if (mine === leadGen) report(e, { retry: () => { void loadLeads(); } });
    } finally {
      if (mine === leadGen) leadsLoading.set(false);
    }
  };
  const openEnrol = async (c: UnifiedCampaign) => {
    enrolFor.set(c);
    chosen.set([]);
    search.set("");
    categoryId.set(null);
    void loadLeads();
    try {
      categories.set((await readPages((after) => categoriesPage(after), 5)).items);
    } catch (e) {
      report(e, {});
    }
  };
  const toggleLead = (id: number, on: boolean) =>
    chosen.set(on ? [...chosen().filter((x) => x !== id), id] : chosen().filter((x) => x !== id));
  const confirmEnrol = async () => {
    const c = enrolFor();
    if (c === null || chosen().length === 0 || enrolling()) return;
    enrolling.set(true);
    try {
      const count = Number(await Campaigns.enrollLeadsIntoCampaign(c.id, chosen()));
      enrolFor.set(null);
      notify(`Đã ghi danh ${count} khách vào "${c.name}"`, "success");
      if (count > 0) {
        void tickUnifiedCampaignsOnce({ silent: true });
      }
    } catch (e) {
      report(e, { refresh: () => { enrolFor.set(null); void loadList(); } });
    } finally {
      enrolling.set(false);
    }
  };

  const refreshOpenAnalytics = async (c: UnifiedCampaign) => {
    try {
      const a = (await Campaigns.unifiedCampaignAnalytics(c.id)) as CampaignAnalytics;
      if (analyticsFor()?.id === c.id) analytics.set(a);
    } catch {
      /* background refresh: keep current modal data */
    }
  };

  const unsubCampaignUpdated = onLocalEvent((name) => {
    if (name !== UNIFIED_CAMPAIGN_UPDATED_EVENT) return;
    void loadList();
    const cur = analyticsFor();
    if (cur !== null) void refreshOpenAnalytics(cur);
  });
  cleanup(unsubCampaignUpdated);

  void loadList();

  return (
    <PageFrame
      title="Chiến dịch"
      subtitle={loaded()
        ? `${campaigns().length} chiến dịch · ${campaigns().filter((c) => c.status === "ACTIVE").length} đang chạy`
        : "Đang mở dữ liệu…"}
      subtitleTestID="cc-caption"
      actions={
        <View class="flex-row items-center gap-2">
          <IconButton testID="cc-refresh" icon="refresh-cw" label="Làm mới" onPress={() => { void loadList(); }} />
          <Button testID="cc-new" label="Tạo kịch bản" icon="plus" variant="primary" size="sm" onPress={openBuilder} />
        </View>
      }
    >
      <If when={unifiedCircuitBreakerEvents().length > 0}>
        <View testID="cc-circuit-alerts" class="gap-1.5 px-6 pb-3">
          <Each of={unifiedCircuitBreakerEvents().slice(-3)} key={(ev) => String(ev.id)}>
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

      <If when={!loaded()}><LoadingState rows={4} /></If>
      <If when={loaded() && failed() && campaigns().length === 0}>
        <ErrorState message="Chưa tải được danh sách chiến dịch. Kiểm tra kết nối dữ liệu rồi thử lại." onRetry={() => { void loadList(); }} />
      </If>
      <If when={loaded() && !failed() && campaigns().length === 0}>
        <EmptyState icon="megaphone" title="Chưa có chiến dịch nào" hint="Tạo chuỗi tiếp cận nhiều bước qua Zalo, WhatsApp, Email hoặc Facebook." />
      </If>
      <If when={campaigns().length > 0}>
      <Scroll class="min-h-0 flex-1">
        <View class="gap-3 px-6 pb-6">
          <Each of={campaigns()} key={(c) => String(c.id)}>
            {(c) => (
              <View testID={`cc-campaign-${c().id}`} class={`gap-3 p-4 ${CARD}`}>
                <View class="flex-row items-start justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="truncate text-[13px] font-semibold text-ink">{c().name}</Text>
                    <Text class="truncate text-xs text-ink-secondary">{c().description ?? "Không có mô tả"}</Text>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-1">
                    <If when={c().schedule_config_json !== null && c().schedule_config_json !== "" && (parseUnifiedRotation(c().schedule_config_json).strategy === "sticky" || Object.keys(parseUnifiedRotation(c().schedule_config_json).account_ids).length > 0)}>
                      <Badge
                        testID={`cc-rotation-badge-${c().id}`}
                        label={parseUnifiedRotation(c().schedule_config_json).strategy === "sticky" ? "Sticky" : "Round-Robin"}
                        tone="accent"
                      />
                    </If>
                    <Badge label={statusLabel(c().status)} tone={tone(c().status)} />
                  </View>
                </View>
                <View class="flex-row flex-wrap gap-2">
                  <Button testID={`cc-toggle-${c().id}`} size="sm" disabled={busy() !== null}
                    label={c().status === "ACTIVE" ? "Dừng" : "Chạy"}
                    onPress={() => { void toggle(c()); }} />
                  <IconButton testID={`cc-edit-${c().id}`} icon="pencil" label="Chỉnh sửa chiến dịch" onPress={() => openEditor(c())} />
                  <Button testID={`cc-enrol-${c().id}`} label="Ghi danh" size="sm" variant="ghost" onPress={() => { void openEnrol(c()); }} />
                  <Button testID={`cc-analytics-${c().id}`} label="Báo cáo" size="sm" variant="ghost" onPress={() => { void openAnalytics(c()); }} />
                  <IconButton testID={`cc-delete-${c().id}`} icon="trash-2" label="Xoá chiến dịch" disabled={c().status === "ACTIVE" || busy() !== null || deletingBusy()} onPress={() => deleting.set(c())} />
                </View>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
      </If>

      <Modal open={building() && pickFor() === null && saveTplFor() === null} title={editing() === null ? "Kịch bản chiến dịch mới" : "Sửa kịch bản chiến dịch"} onClose={closeBuilder}
        class="m-auto h-[660px] max-h-full w-[760px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="flex-1 gap-3">
          <Input testID="cc-name" value={name()} placeholder="Tên chiến dịch" onValue={(v) => name.set(v)} />
          <Input testID="cc-desc" value={description()} placeholder="Mô tả (không bắt buộc)" onValue={(v) => description.set(v)} />
          <Text class="text-xs text-ink-secondary">{`Biến dùng được: ${PLACEHOLDERS.join(" ")} · spintax: {Chào|Xin chào}`}</Text>
          <If when={stepsState() === "loading"}>
            <View testID="cc-steps-loading" class="gap-2"><Skeleton /><Skeleton /></View>
          </If>
          <If when={stepsState() === "error"}>
            <View class="flex-row items-center justify-between gap-2 rounded-[8px] border border-edge p-3">
              <Text testID="cc-steps-error" class="text-[13px] text-danger">Chưa tải được các bước của chiến dịch.</Text>
              <Button testID="cc-steps-retry" label="Thử lại" size="sm"
                onPress={() => { const c = editing(); if (c !== null) void loadEditSteps(c); }} />
            </View>
          </If>
          <If when={stepsState() === "ready" && steps().length === 0}>
            <Text testID="cc-steps-empty" class="text-[13px] text-ink-secondary">Chiến dịch này chưa có bước nào. Thêm bước để lưu.</Text>
          </If>
          <Scroll class="min-h-0 flex-1">
            <View class="gap-3">
              <Each of={steps()} key={(s) => String(s.step_order)}>
                {(s, i) => (
                  <View testID={`cc-step-${s().step_order}`} class={`gap-2 p-3 ${CARD}`}>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-[13px] font-semibold text-ink">{`Bước ${s().step_order} · sau ${delayLabel(s().delay_minutes)}`}</Text>
                      <View class="flex-row gap-1">
                        <IconButton testID={`cc-step-up-${s().step_order}`} label="Chuyển bước lên" icon="chevron-up" disabled={i() === 0}
                          onPress={() => steps.set(moveStep(steps(), i(), -1))} />
                        <IconButton testID={`cc-step-down-${s().step_order}`} label="Chuyển bước xuống" icon="chevron-down" disabled={i() === steps().length - 1}
                          onPress={() => steps.set(moveStep(steps(), i(), 1))} />
                        <IconButton testID={`cc-step-remove-${s().step_order}`} icon="trash-2" label="Xoá bước" onPress={() => removeStep(i())} />
                      </View>
                    </View>
                    <View class="flex-row flex-wrap gap-1">
                      <Each of={CHANNELS} key={(c) => c.id}>
                        {(c) => (
                          <Chip testID={`cc-step-${s().step_order}-ch-${c().id}`} label={c().label} selected={s().channel === c().id} onPress={() => patchStep(i(), { channel: c().id })} />
                        )}
                      </Each>
                    </View>
                    <View class="flex-row flex-wrap gap-1">
                      <Each of={DELAYS} key={(d) => String(d.minutes)}>
                        {(d) => (
                          <Chip testID={`cc-step-${s().step_order}-delay-${d().minutes}`} label={d().label} selected={s().delay_minutes === d().minutes} onPress={() => patchStep(i(), { delay_minutes: d().minutes })} />
                        )}
                      </Each>
                    </View>
                    <View class="flex-row flex-wrap gap-1">
                      <Each of={CONDITIONS} key={(c) => c.id}>
                        {(c) => (
                          <Chip testID={`cc-step-${s().step_order}-cond-${c().id}`} label={c().label} selected={s().condition_type === c().id} onPress={() => patchStep(i(), { condition_type: c().id })} />
                        )}
                      </Each>
                    </View>
                    <Input testID={`cc-step-${s().step_order}-content`} value={s().template_content} multiline
                      class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                      placeholder="Nội dung tin nhắn" onValue={(v) => patchStep(i(), { template_content: v })} />
                    <View class="flex-row flex-wrap gap-1">
                      <Button testID={`cc-step-${s().step_order}-pick`} label="Chọn mẫu" size="sm" variant="secondary"
                        onPress={() => openPicker(i())} />
                      <Button testID={`cc-step-${s().step_order}-savetpl`} label="Lưu thành mẫu" size="sm" variant="ghost"
                        disabled={s().template_content.trim() === ""} onPress={() => openSaveTpl(i())} />
                      <If when={s().template_id !== null}>
                        <Text testID={`cc-step-${s().step_order}-tplmark`} class="self-center text-xs text-ink-secondary">Đang dùng mẫu</Text>
                      </If>
                    </View>
                    <Input testID={`cc-step-${s().step_order}-ai`} multiline value={s().ai_prompt_override ?? ""}
                      class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                      placeholder="Gợi ý cho AI (không bắt buộc)"
                      onValue={(v) => patchStep(i(), { ai_prompt_override: v.trim() === "" ? null : v })} />
                  </View>
                )}
              </Each>

              {/* RS #572 Wave 4: Multi-Account Rotation & Anti-Ban per active channel */}
              <If when={activeRotationChannels().length > 0}>
                <View testID="cc-rotation-section" class={`gap-3 p-3 ${CARD}`}>
                  <View class="gap-0.5">
                    <Text class="text-xs font-semibold text-ink">Phân phối đa tài khoản & chống chặn</Text>
                    <Text class="text-[11px] text-ink-secondary">
                      Chọn tài khoản gửi cho từng kênh đang dùng trong kịch bản và chiến lược xoay vòng tự động.
                    </Text>
                  </View>
                  <RotationStrategyPicker
                    value={rotationStrategy}
                    onChange={(s) => {
                      rotationStrategy.set(s);
                      rotationTouched.set(true);
                    }}
                    testIDPrefix="cc-rotation"
                  />
                  <Each of={activeRotationChannels()} key={(ch) => ch}>
                    {(ch) => (
                      <MultiAccountSelector
                        title={`Tài khoản ${channelLabel(ch())}`}
                        items={() => optionsForChannel(ch())}
                        selectedKeys={() => (rotationAccountIds()[ch()] ?? []).map(String)}
                        onToggle={(key) => toggleChannelAccount(ch(), key)}
                        testIDPrefix={`cc-rot-${ch()}`}
                        showStrategy={false}
                        emptyText={`Chưa có tài khoản ${channelLabel(ch())} nào (sẽ dùng tài khoản mặc định).`}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </Scroll>
          <Button testID="cc-add-step" label="Thêm bước" icon="plus" size="sm" disabled={stepsState() !== "ready"} onPress={addStep} />
          <If when={buildError()}>
            {(m) => <Text testID="cc-build-error" class="text-[13px] text-danger">{m()}</Text>}
          </If>
          <View class="flex-row justify-end gap-2">
            <Button testID="cc-build-cancel" label="Huỷ" disabled={saving()} onPress={closeBuilder} />
            <Button testID="cc-save" variant="primary" label={saving() ? "Đang lưu…" : "Lưu chiến dịch"}
              disabled={saving() || stepsState() !== "ready"} onPress={() => { void save(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={pickFor() !== null} title="Chọn mẫu tin nhắn" onClose={() => pickFor.set(null)}
        class="m-auto h-[560px] max-h-full w-[760px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="flex-1 gap-3">
          <Input testID="cc-tpl-search" variant="search" value={tplQuery()} placeholder="Tìm theo tên, nội dung, thẻ" onValue={(v) => tplQuery.set(v)} />
          <View class="flex-row flex-wrap gap-1">
            <Each of={TEMPLATE_CHANNELS} key={(c) => c.id}>
              {(c) => (
                <Chip testID={`cc-tpl-ch-${c().id}`} label={c().label} selected={tplChannel() === c().id} onPress={() => tplChannel.set(c().id)} />
              )}
            </Each>
          </View>
          <View class="flex-row flex-wrap gap-1">
            <Chip testID="cc-tpl-folder-all" label="Mọi thư mục" selected={tplFolder() === null} onPress={() => tplFolder.set(null)} />
            <Each of={tplFolders()} key={(f) => String(f.id)}>
              {(f) => (
                <Chip testID={`cc-tpl-folder-${f().id}`} label={f().name} selected={tplFolder() === f().id} onPress={() => tplFolder.set(f().id)} />
              )}
            </Each>
          </View>
          <Scroll class="min-h-0 flex-1">
            <View class="gap-1">
              <If when={tplLoading()}><Skeleton class="h-10" /></If>
              <If when={!tplLoading() && filtered().length === 0}>
                <Text testID="cc-tpl-empty" class="text-[13px] text-ink-secondary">Chưa có mẫu phù hợp.</Text>
              </If>
              <Each of={filtered()} key={(t) => String(t.id)}>
                {(t) => (
                  <Base testID={`cc-tpl-item-${t().id}`} selected={tplSelected() === t().id}
                    accessibilityLabel={t().name}
                    onPress={() => selectTpl(t())}
                    class={`min-h-9 justify-center px-3 py-1.5 cursor-pointer disabled:cursor-default ${ROW} ${FOCUS}`}>
                    <Text class="truncate text-[13px] text-ink">
                      {`${t().name} · ${t().channel}${parseTags(t().tags_json).length > 0 ? ` · #${parseTags(t().tags_json).join(" #")}` : ""}`}
                    </Text>
                  </Base>
                )}
              </Each>
            </View>
          </Scroll>
          <If when={selected()}>
            {(t) => (
              <View class="gap-1 rounded-[8px] border border-edge p-3">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-semibold text-ink">Xem trước</Text>
                  <IconButton testID="cc-tpl-shuffle" icon="refresh-cw" label="Thử biến thể khác"
                    onPress={() => tplPreview.set(previewSpintax(t().content))} />
                </View>
                <If when={t().subject}>{(sub) => <Text class="text-xs text-ink-secondary">{`Tiêu đề: ${sub()}`}</Text>}</If>
                <Text testID="cc-tpl-preview" class="text-[13px] text-ink">{tplPreview()}</Text>
              </View>
            )}
          </If>
          <View class="flex-row justify-end gap-2">
            <Button testID="cc-tpl-cancel" label="Huỷ" onPress={() => pickFor.set(null)} />
            <Button testID="cc-tpl-choose" variant="primary" label="Dùng mẫu này" disabled={selected() === null} onPress={chooseTpl} />
          </View>
        </View>
      </Modal>

      <Modal open={saveTplFor() !== null} title="Lưu thành mẫu" onClose={() => saveTplFor.set(null)}
        class="m-auto h-[560px] max-h-full w-[680px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="flex-1 gap-2">
          <Scroll class="min-h-0 flex-1">
            <View class="gap-2">
              <Input testID="cc-st-name" value={tName()} placeholder="Tên mẫu" onValue={(v) => tName.set(v)} />
              <View class="flex-row flex-wrap gap-1">
                <Each of={TEMPLATE_CHANNELS.filter((c) => c.id !== "all")} key={(c) => c.id}>
                  {(c) => (
                    <Chip testID={`cc-st-ch-${c().id}`} label={c().label} selected={tChannel() === c().id} onPress={() => tChannel.set(c().id)} />
                  )}
                </Each>
              </View>
              <View class="flex-row flex-wrap gap-1">
                <Each of={TEMPLATE_STAGES} key={(c) => c.id}>
                  {(c) => (
                    <Chip testID={`cc-st-stage-${c().id}`} label={c().label} selected={tStage() === c().id} onPress={() => tStage.set(c().id)} />
                  )}
                </Each>
              </View>
              <View class="flex-row flex-wrap gap-1">
                <Chip testID="cc-st-folder-none" label="Không thư mục" selected={tFolder() === null} onPress={() => tFolder.set(null)} />
                <Each of={tplFolders()} key={(f) => String(f.id)}>
                  {(f) => (
                    <Chip testID={`cc-st-folder-${f().id}`} label={f().name} selected={tFolder() === f().id} onPress={() => tFolder.set(f().id)} />
                  )}
                </Each>
              </View>
              <View class="flex-row items-center gap-2">
                <View class="flex-1"><Input testID="cc-st-newfolder" value={tNewFolder()} placeholder="Thư mục mới" onValue={(v) => tNewFolder.set(v)} /></View>
                <Button testID="cc-st-addfolder" label="Tạo thư mục" size="sm" disabled={tNewFolder().trim() === ""} onPress={() => { void addFolder(); }} />
              </View>
              <If when={tChannel() === "email"}>
                <Input testID="cc-st-subject" value={tSubject()} placeholder="Tiêu đề email" onValue={(v) => tSubject.set(v)} />
              </If>
              <Input testID="cc-st-content" value={tContent()} multiline placeholder="Nội dung" class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline" onValue={(v) => { tContent.set(v); tPreview.set(null); }} />
              <View class="flex-row flex-wrap gap-1">
                <Each of={PLACEHOLDERS} key={(p) => p}>
                  {(p) => (
                    <Button testID={`cc-st-ph-${p()}`} label={p()} size="sm" variant="ghost"
                      onPress={() => tContent.set(`${tContent()}${tContent() === "" ? "" : " "}${p()}`)} />
                  )}
                </Each>
                <Button testID="cc-st-spin" label="Thêm spintax" size="sm" variant="ghost"
                  onPress={() => tContent.set(`{Xin chào|Chào bạn|Kính chào} ${tContent()}`)} />
                <Button testID="cc-st-preview" label="Xem trước" size="sm" variant="secondary"
                  onPress={() => tPreview.set(previewSpintax(tContent()))} />
              </View>
              <If when={tPreview() !== null}>
                <Text testID="cc-st-preview-text" class="rounded-[8px] border border-edge p-2 text-[13px] text-ink">{tPreview() ?? ""}</Text>
              </If>
              <Input testID="cc-st-media" value={tMedia()} placeholder="Đường dẫn ảnh/tệp (không bắt buộc)" onValue={(v) => tMedia.set(v)} />
              <Input testID="cc-st-ai" multiline value={tAi()} placeholder="Gợi ý cho AI (không bắt buộc)" class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline" onValue={(v) => tAi.set(v)} />
              <Input testID="cc-st-tags" value={tTags()} placeholder="Thẻ, cách nhau bằng dấu phẩy" onValue={(v) => tTags.set(v)} />
            </View>
          </Scroll>
          <If when={tError()}>{(m) => <Text testID="cc-st-error" class="text-[13px] text-danger">{m()}</Text>}</If>
          <View class="flex-row justify-end gap-2">
            <Button testID="cc-st-cancel" label="Huỷ" disabled={tSaving()} onPress={() => saveTplFor.set(null)} />
            <Button testID="cc-st-save" variant="primary" label={tSaving() ? "Đang lưu…" : "Lưu mẫu"} disabled={tSaving()}
              onPress={() => { void submitTpl(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={removal() !== null} title="Bỏ bước đang có khách?" preventClose={saving()} onClose={() => { if (!saving()) removal.set(null); }}>
        <View class="gap-3">
          <Each of={describeRemoved(removal()?.impact ?? [])} key={(line) => line}>
            {(line, i) => <Text testID={`cc-removal-line-${i()}`} class="text-[13px] text-ink">{line()}</Text>}
          </Each>
          <Text class="text-[13px] text-ink-secondary">Việc gửi đang chờ của họ ở bước đó sẽ bị huỷ. Lịch sử đã gửi vẫn được giữ.</Text>
          <View class="flex-row justify-end gap-2">
            <Button testID="cc-removal-cancel" label="Quay lại sửa" disabled={saving()} onPress={() => removal.set(null)} />
            <Button testID="cc-removal-confirm" variant="primary" label={saving() ? "Đang lưu…" : "Vẫn lưu"} disabled={saving()}
              onPress={() => { void confirmRemoval(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={deleting() !== null} title="Xoá chiến dịch?" onClose={() => deleting.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink">{`Xoá "${deleting()?.name ?? ""}" và mọi dữ liệu phân tích của nó.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button testID="cc-delete-cancel" label="Huỷ" autoFocus onPress={() => deleting.set(null)} />
            <Button testID="cc-delete-confirm" label="Xoá" variant="destructive" disabled={deletingBusy()} onPress={() => { void confirmDelete(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={analyticsFor() !== null} title={`Báo cáo: ${analyticsFor()?.name ?? ""}`}
        onClose={() => analyticsFor.set(null)} class="m-auto max-h-full w-[640px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="gap-3">
          <If when={analytics() === null}><Skeleton class="h-24" /></If>
          <If when={analytics()}>
            {(a) => (
              <View class="gap-3">
                <View class="flex-row flex-wrap gap-2">
                  <Metric testID="cc-an-enrolled" label="Ghi danh" value={String(a().total_enrolled)} />
                  <Metric testID="cc-an-sent" label="Đã gửi" value={String(a().sent_count + a().delivered_count)} />
                  <Metric testID="cc-an-replied" label="Phản hồi" value={`${a().replied_count} · ${percent(a().response_rate)}`} />
                  <Metric testID="cc-an-converted" label="Chốt deal" value={`${a().converted_count} · ${percent(a().conversion_rate)}`} />
                </View>
                <If when={a().step_breakdown.length === 0}>
                  <Text class="text-[13px] text-ink-secondary">Chưa có bước nào để thống kê.</Text>
                </If>
                <Each of={a().step_breakdown} key={(s) => String(s.step_id)}>
                  {(s) => (
                    <Text
                      testID={s().retired ? `cc-an-step-retired-${s().step_id}` : `cc-an-step-${s().step_order}`}
                      class={s().retired ? "text-[13px] text-ink-secondary" : "text-[13px] text-ink"}
                    >
                      {formatStepAnalytics(s())}
                    </Text>
                  )}
                </Each>
              </View>
            )}
          </If>
          <View class="flex-row justify-end"><Button testID="cc-an-close" label="Đóng" onPress={() => analyticsFor.set(null)} /></View>
        </View>
      </Modal>

      <Modal open={enrolFor() !== null} title={`Ghi danh vào: ${enrolFor()?.name ?? ""}`}
        onClose={() => enrolFor.set(null)} class="m-auto h-[560px] max-h-full w-[620px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="flex-1 gap-3">
          <Input testID="cc-enrol-search" variant="search" value={search()} placeholder="Tìm theo tên, SĐT, công ty"
            onValue={(v) => { search.set(v); void loadLeads(); }} />
          <View class="flex-row flex-wrap gap-1">
            <Chip testID="cc-enrol-cat-all" label="Tất cả" selected={categoryId() === null} onPress={() => { categoryId.set(null); void loadLeads(); }} />
            <Each of={categories()} key={(c) => String(c.id)}>
              {(c) => (
                <Chip testID={`cc-enrol-cat-${c().id}`} label={c().name} selected={categoryId() === c().id} onPress={() => { categoryId.set(c().id); void loadLeads(); }} />
              )}
            </Each>
          </View>
          <View class="flex-row items-center gap-2">
            <Button testID="cc-enrol-all" label={`Chọn tất cả (${leads().length})`} size="sm"
              onPress={() => chosen.set([...new Set([...chosen(), ...leads().map((l) => l.id)])])} />
            <Button testID="cc-enrol-none" label="Bỏ chọn" size="sm" variant="ghost" onPress={() => chosen.set([])} />
          </View>
          <Scroll class="min-h-0 flex-1">
            <View class="gap-1">
              <If when={!leadsLoading() && leads().length === 0}>
                <Text class="text-[13px] text-ink-secondary">Không có khách phù hợp.</Text>
              </If>
              <Each of={leads()} key={(l) => String(l.id)}>
                {(l) => (
                  <Checkbox testID={`cc-enrol-lead-${l().id}`} checked={chosen().includes(l().id)}
                    label={`${l().name || "Không tên"} · ${l().phone || "không SĐT"} · ${l().company || "Cá nhân"}`}
                    onChange={(on) => toggleLead(l().id, on)} />
                )}
              </Each>
            </View>
          </Scroll>
          <View class="flex-row items-center justify-between">
            <Text testID="cc-enrol-count" class="text-[13px] text-ink-secondary">{`Đã chọn ${chosen().length} khách`}</Text>
            <View class="flex-row gap-2">
              <Button testID="cc-enrol-cancel" label="Huỷ" onPress={() => enrolFor.set(null)} />
              <Button testID="cc-enrol-confirm" variant="primary" label={enrolling() ? "Đang xử lý…" : `Ghi danh (${chosen().length})`}
                disabled={chosen().length === 0 || enrolling()} onPress={() => { void confirmEnrol(); }} />
            </View>
          </View>
        </View>
      </Modal>
    </PageFrame>
  );
}
