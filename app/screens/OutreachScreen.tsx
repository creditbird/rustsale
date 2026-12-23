import { cleanup, computed, signal, Text, View, Scroll } from "nsh";
import { Progress } from "nsh/base";
import { Accounts, Campaigns, Zalo } from "../stores/coreBridge";
import { Badge, Button, CARD, Chip, EmptyState, ErrorState, Icon, IconButton, Input, Modal, Skeleton } from "../ui";
import { notify, report } from "../stores/toast";
import { startCore } from "../stores/core";
import { useOutreachLeads } from "../stores/outreach";
import { zaloCampaign } from "../stores/campaign";
import { parseZaloOutreachResult } from "../stores/zaloTarget";
import {
  accountNickname,
  normalizeManagedAccount,
  parseAccountHealth,
  type ManagedAccount,
  type RotationStrategy,
} from "../stores/accounts";
import { MultiAccountSelector, type MultiAccountOption } from "../components/outreach/MultiAccountSelector";
import { OutreachLeads } from "./OutreachLeads";

interface ZaloAccount {
  account_key: string;
  display_name: string | null;
  auth_status: string;
  runtime_status: string;
  last_error: string | null;
}

/**
 * Normalizes a `Zalo.accounts()` row from the real Rul worker's `camelCase` (`ManagedZaloAccount`)
 * or legacy `snake_case` fixtures into one consistent shape.
 */
function normalizeZaloAccount(raw: unknown): ZaloAccount | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.accountKey === "string" ? r.accountKey : typeof r.account_key === "string" ? r.account_key : "";
  if (key === "") return null;
  const displayName =
    typeof r.displayName === "string" ? r.displayName : typeof r.display_name === "string" ? r.display_name : null;
  const authStatus =
    typeof r.authStatus === "string" ? r.authStatus : typeof r.auth_status === "string" ? r.auth_status : "unknown";
  const runtimeStatus =
    typeof r.runtimeStatus === "string"
      ? r.runtimeStatus
      : typeof r.runtime_status === "string"
        ? r.runtime_status
        : "disconnected";
  const lastError =
    typeof r.lastError === "string" ? r.lastError : typeof r.last_error === "string" ? r.last_error : null;
  return {
    account_key: key,
    display_name: displayName,
    auth_status: authStatus,
    runtime_status: runtimeStatus,
    last_error: lastError,
  };
}

interface OutreachTemplate {
  id: number;
  name: string;
  content: string;
  image_url: string | null;
  created_at: string;
}

function accountLabel(account: ZaloAccount): string {
  const name = account.display_name?.trim();
  return name && name !== "" ? name : account.account_key;
}

function runtimeLabel(status: string): string {
  if (status === "connected") return "Đã kết nối";
  if (status === "disconnected") return "Chưa kết nối";
  return status;
}

/** Zalo outreach: accounts, templates, lead selection, delay and a campaign that reports through events. */
export function OutreachScreen() {
  const accounts = signal<ZaloAccount[]>([]);
  const managedZalo = signal<ManagedAccount[]>([]);
  const accountsReady = signal(false);
  const accountsFailed = signal(false);
  const chosenAccounts = signal<string[]>([]);
  const rotationStrategy = signal<RotationStrategy>("round_robin");
  const templates = signal<OutreachTemplate[]>([]);
  const templatesReady = signal(false);
  const templatesFailed = signal(false);
  const chosenTemplate = signal<number | null>(null);
  const editing = signal<number | "new" | null>(null);
  const formName = signal("");
  const formBody = signal("");
  const formImage = signal("");
  const formError = signal<string | null>(null);
  const saving = signal(false);
  const removing = signal<OutreachTemplate | null>(null);
  const deleting = signal(false);

  const campaign = zaloCampaign;
  const { starting, progress, status, logs } = campaign;
  const runError = signal<string | null>(null);

  const interDelay = signal("3");
  const burstEnabled = signal(true);
  const burstMax = signal("5");
  const burstDelay = signal("30");

  const pick = useOutreachLeads("zalo");

  const loadAccounts = async () => {
    try {
      await startCore();
      const [rawRows, rawManaged] = await Promise.all([
        Zalo.accounts() as Promise<unknown[]>,
        (Accounts.list({ channel: "zalo" }) as Promise<unknown[]>).catch(() => [] as unknown[]),
      ]);
      const rows = (Array.isArray(rawRows) ? rawRows : [])
        .map(normalizeZaloAccount)
        .filter((row): row is ZaloAccount => row !== null);
      const managed = (Array.isArray(rawManaged) ? rawManaged : [])
        .map(normalizeManagedAccount)
        .filter((row): row is ManagedAccount => row !== null);
      accounts.set(rows);
      managedZalo.set(managed);
      accountsFailed.set(false);
      if (rows.length > 0 && chosenAccounts().length === 0) {
        chosenAccounts.set([rows[0].account_key]);
      }
    } catch (e) {
      accountsFailed.set(true);
      report(e, { retry: () => { void loadAccounts(); } });
    } finally {
      accountsReady.set(true);
    }
  };

  const managedZaloByKey = computed(() => {
    const map = new Map<string, ManagedAccount>();
    for (const m of managedZalo()) map.set(m.providerAccountKey, m);
    return map;
  });

  const zaloAccountOptions = computed<MultiAccountOption[]>(() =>
    accounts().map((a) => {
      const meta = managedZaloByKey().get(a.account_key);
      const paused = meta ? (meta.pausedAt !== null && meta.pausedAt !== "") || meta.status === "paused" : false;
      const health = meta ? parseAccountHealth(meta.healthJson, meta) : null;
      const online = a.runtime_status === "connected" && !paused;
      return {
        key: a.account_key,
        accountId: meta?.id ?? null,
        label: meta ? accountNickname(meta) : accountLabel(a),
        subtitle: meta?.label ? a.display_name || a.account_key : null,
        colorTag: meta?.colorTag ?? "blue",
        todayOutbound: meta?.todayOutbound,
        ratePolicyJson: meta?.ratePolicyJson,
        online,
        paused,
        statusLabel: runtimeLabel(a.runtime_status),
        health,
        testID: `zalo-account-${a.account_key}`,
      };
    }),
  );
  const loadTemplates = async () => {
    try {
      await startCore();
      const rows = ((await Campaigns.outreachTemplates()) as OutreachTemplate[])
        .filter((row) => typeof row.id === "number");
      templates.set(rows);
      templatesFailed.set(false);
      const current = chosenTemplate();
      if (rows.length > 0 && (current === null || !rows.some((row) => row.id === current))) {
        chosenTemplate.set(rows[0].id);
      }
      if (rows.length === 0) chosenTemplate.set(null);
    } catch (e) {
      templatesFailed.set(true);
      report(e, { retry: () => { void loadTemplates(); } });
    } finally {
      templatesReady.set(true);
    }
  };

  const toggleAccount = (key: string) => {
    const current = chosenAccounts();
    chosenAccounts.set(current.includes(key) ? current.filter((x) => x !== key) : current.concat([key]));
  };

  const openCreate = () => {
    formName.set("");
    formBody.set("");
    formImage.set("");
    formError.set(null);
    editing.set("new");
  };
  const openEdit = (template: OutreachTemplate) => {
    formName.set(template.name);
    formBody.set(template.content);
    formImage.set(template.image_url ?? "");
    formError.set(null);
    editing.set(template.id);
  };
  const submitTemplate = async () => {
    if (saving()) return;
    if (formName().trim() === "") { formError.set("Cần nhập tên mẫu."); return; }
    if (formBody().trim() === "") { formError.set("Cần nhập nội dung mẫu."); return; }
    const id = editing();
    const image = formImage().trim() || null;
    saving.set(true);
    try {
      if (typeof id === "number") {
        await Campaigns.updateOutreachTemplate(id, formName().trim(), formBody().trim(), image);
      } else {
        await Campaigns.createOutreachTemplate(formName().trim(), formBody().trim(), image);
      }
      editing.set(null);
      notify("Đã lưu mẫu", "success");
      await loadTemplates();
    } catch (e) {
      const f = report(e, {
        refresh: () => { editing.set(null); void loadTemplates(); },
        retry: () => { void submitTemplate(); },
      });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      saving.set(false);
    }
  };
  const confirmRemove = async () => {
    const template = removing();
    removing.set(null);
    if (!template || deleting()) return;
    deleting.set(true);
    try {
      await Campaigns.deleteOutreachTemplate(template.id);
      notify("Đã xoá mẫu", "success");
      await loadTemplates();
    } catch (e) {
      report(e, {
        refresh: () => { void loadTemplates(); },
        retry: () => { removing.set(template); },
      });
    } finally {
      deleting.set(false);
    }
  };

  interface Delays { inter: number; burstMax: number; burstDelay: number }
  const parseDelays = (): Delays | string => {
    const whole = (value: string) => /^\d+$/.test(value.trim());
    if (!whole(interDelay())) return "Delay giữa các tin phải là số nguyên không âm.";
    const delays: Delays = {
      inter: Number(interDelay().trim()),
      burstMax: 0,
      burstDelay: 0,
    };
    if (burstEnabled()) {
      if (!whole(burstMax())) return "Số tin mỗi đợt phải là số nguyên không âm.";
      if (!whole(burstDelay())) return "Nghỉ giữa các đợt phải là số nguyên không âm.";
      delays.burstMax = Number(burstMax().trim());
      delays.burstDelay = Number(burstDelay().trim());
    }
    return delays;
  };

  const run = async () => {
    if (starting()) return;
    runError.set(null);
    if (accounts().length === 0) {
      runError.set("Chưa có tài khoản Zalo. Vào Cài đặt để kết nối tài khoản trước khi chạy.");
      return;
    }
    if (chosenAccounts().length === 0) {
      runError.set("Chọn ít nhất một tài khoản Zalo để chạy.");
      return;
    }
    const offline = accounts().filter(
      (a) => chosenAccounts().includes(a.account_key) && a.runtime_status === "disconnected",
    );
    if (offline.length > 0) {
      runError.set(`Tài khoản ${offline.map(accountLabel).join(", ")} chưa kết nối. Kết nối lại trong Cài đặt hoặc bỏ chọn.`);
      return;
    }
    const template = chosenTemplate();
    if (template === null) {
      runError.set("Chọn một mẫu tin để chạy chiến dịch.");
      return;
    }
    if (pick.chosenCount() === 0) {
      runError.set("Chọn ít nhất một lead để chạy chiến dịch.");
      return;
    }
    const delays = parseDelays();
    if (typeof delays === "string") {
      runError.set(delays);
      return;
    }
    try {
      const ids = await pick.resolve();
      if (ids.length === 0) {
        runError.set("Không có lead nào phù hợp để gửi.");
        return;
      }
      campaign.begin();
      const chosenKeys = chosenAccounts();
      const byKey = managedZaloByKey();
      const resolvedAccountIds = chosenKeys
        .map((k) => byKey.get(k)?.id ?? 0)
        .filter((id) => id > 0);
      const result = parseZaloOutreachResult(
        resolvedAccountIds.length > 0 || rotationStrategy() !== "round_robin"
          ? await Campaigns.startZaloOutreach(
              chosenKeys, template, ids,
              burstEnabled(), delays.burstMax, delays.burstDelay, delays.inter,
              resolvedAccountIds.length > 0 ? resolvedAccountIds : undefined,
              rotationStrategy(),
            )
          : await Campaigns.startZaloOutreach(
              chosenKeys, template, ids,
              burstEnabled(), delays.burstMax, delays.burstDelay, delays.inter,
            ),
      );
      if (result.queued <= 0) {
        campaign.abort();
        const msg = "SĐT không hợp lệ, không gửi.";
        runError.set(msg);
        status.set(msg);
        notify(msg, "danger");
        return;
      }
      if (result.skipped > 0) {
        const msg = `Đã xếp ${result.queued}, bỏ ${result.skipped} (SĐT không hợp lệ).`;
        if (starting()) status.set(msg);
        campaign.appendLog(msg);
        notify(`Đã xếp ${result.queued}, bỏ ${result.skipped}`, "warning");
      } else if (starting()) {
        status.set(`Đang gửi tới ${result.queued} lead…`);
        campaign.appendLog(`Bắt đầu gửi tới ${result.queued} lead.`);
        notify(`Đã bắt đầu gửi tới ${result.queued} lead`, "success");
      } else {
        notify(status() || `Đã hoàn tất gửi tới ${result.queued} lead`, "success");
      }
    } catch (e) {
      const f = report(e, { retry: () => { void run(); } });
      if (f.action === "fix") runError.set(f.message);
      campaign.abort();
    }
  };

  // The campaign state outlives the screen; only the lead list needs a re-read when a run ends.
  cleanup(campaign.onDone(() => { void pick.list.reload(); }));

  void loadAccounts();
  void loadTemplates();

  return (
    <View class="min-h-0 flex-1 flex-row">
      <View class="w-[400px] shrink-0 gap-3 border-r-[0.5px] border-edge bg-panel p-4">
        <View class="gap-0.5">
          <Text class="text-[20px] font-semibold text-ink">Zalo Outreach</Text>
          <Text class="text-xs text-ink-secondary">Chọn tài khoản, mẫu tin và lead rồi chạy chiến dịch.</Text>
        </View>

        <Scroll class="min-h-0 flex-1">
          <View class="gap-3">
            <View class={`gap-2 p-3 ${CARD}`}>
              <If when={!accountsReady()}>
                <Text class="text-xs font-medium text-ink-secondary">Tài khoản Zalo</Text>
                <Skeleton />
              </If>
              <If when={accountsReady() && accountsFailed() && accounts().length === 0}>
                <Text class="text-xs font-medium text-ink-secondary">Tài khoản Zalo</Text>
                <ErrorState testID="zalo-accounts-error" message="Chưa tải được tài khoản Zalo."
                  onRetry={() => { void loadAccounts(); }} />
              </If>
              <If when={accountsReady() && (!accountsFailed() || accounts().length > 0)}>
                <MultiAccountSelector
                  title="Tài khoản Zalo"
                  items={zaloAccountOptions}
                  selectedKeys={chosenAccounts}
                  onToggle={toggleAccount}
                  strategy={rotationStrategy}
                  onStrategyChange={(s) => rotationStrategy.set(s)}
                  testIDPrefix="zalo-multi"
                  emptyText="Chưa có tài khoản Zalo. Vào Cài đặt để kết nối."
                  emptyTestID="zalo-accounts-empty"
                  compact
                />
              </If>
            </View>

            <View class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-ink-secondary">Mẫu tin</Text>
                <IconButton testID="zalo-tpl-add" icon="plus" label="Thêm mẫu tin" onPress={openCreate} />
              </View>
              <If when={!templatesReady()}><Skeleton /></If>
              <If when={templatesReady() && templatesFailed() && templates().length === 0}>
                <ErrorState testID="zalo-tpl-error" message="Chưa tải được mẫu tin."
                  onRetry={() => { void loadTemplates(); }} />
              </If>
              <If when={templatesReady() && !templatesFailed() && templates().length === 0}>
                <EmptyState title="Chưa có mẫu tin" hint="Bấm “Thêm mẫu” để tạo mẫu đầu tiên." />
              </If>
              <Each of={templates()} key={(template) => String(template.id)}>
                {(template) => (
                  <View class="flex-row items-center gap-1">
                    <View class="min-w-0 flex-1 flex-row"><Chip testID={`zalo-tpl-${template().id}`} label={template().name} selected={chosenTemplate() === template().id} onPress={() => chosenTemplate.set(template().id)} /></View>
                    <IconButton testID={`zalo-tpl-edit-${template().id}`} icon="pencil" label="Chỉnh sửa mẫu tin"
                      onPress={() => openEdit(template())} />
                    <IconButton testID={`zalo-tpl-del-${template().id}`} icon="trash-2" label="Xoá mẫu tin"
                      onPress={() => removing.set(template())} />
                  </View>
                )}
              </Each>
            </View>

            <View class={`gap-2 p-3 ${CARD}`}>
              <Text class="text-xs font-medium text-ink-secondary">Nhịp gửi</Text>
              <View class="flex-row items-center gap-2">
                <Text class="text-[13px] text-ink">Delay giữa tin (giây)</Text>
                <View class="w-20"><Input testID="zalo-delay" value={interDelay()} onValue={(v) => interDelay.set(v)} /></View>
              </View>
              <View class="flex-row items-center gap-2">
                <Chip testID="zalo-burst-toggle" label={burstEnabled() ? "Giới hạn đợt: bật" : "Giới hạn đợt: tắt"} selected={burstEnabled()} onPress={() => burstEnabled.set(!burstEnabled())} />
              </View>
              <If when={burstEnabled()}>
                <View class="flex-row items-center gap-2">
                  <Text class="text-[13px] text-ink">Tin mỗi đợt</Text>
                  <View class="w-16"><Input testID="zalo-burst-max" value={burstMax()} onValue={(v) => burstMax.set(v)} /></View>
                  <Text class="text-[13px] text-ink">Nghỉ (giây)</Text>
                  <View class="w-16"><Input testID="zalo-burst-delay" value={burstDelay()} onValue={(v) => burstDelay.set(v)} /></View>
                </View>
              </If>
            </View>
          </View>
        </Scroll>

        <View class="gap-2">
          <If when={runError() !== null}>
            <Text testID="zalo-run-error" class="text-[13px] text-danger">{runError() ?? ""}</Text>
          </If>
          <Button testID="zalo-run" label={starting() ? "Đang chạy…" : "Chạy chiến dịch"} variant="primary"
            disabled={starting()} onPress={() => { void run(); }} />
          <If when={starting() || progress() > 0}>
            <Progress testID="zalo-progress" value={progress()} accessibilityLabel="Tiến độ gửi Zalo"
              trackClass="h-2 rounded-full bg-ink/8" indicatorClass="h-2 rounded-full bg-ink" />
          </If>
          <Text testID="zalo-status" class="text-xs text-ink-secondary">{status() || "Chưa chạy"}</Text>
          <View testID="zalo-log" class="gap-1">
            <Each of={logs().slice(-5)} key={(line) => String(line.id)}>
              {(line) => (
                <View>
                  <If when={line().isCircuitBreaker === true}>
                    <View
                      testID={`zalo-cb-log-${line().id}`}
                      class={`flex-row items-start gap-1.5 rounded-[6px] border px-2 py-1 ${
                        line().tone === "danger"
                          ? "border-danger/35 bg-danger/10"
                          : "border-warning/35 bg-warning/10"
                      }`}
                    >
                      <Icon
                        name="triangle-alert"
                        size={12}
                        class={`mt-0.5 shrink-0 ${line().tone === "danger" ? "tint-danger" : "tint-warning"}`}
                      />
                      <Badge label="Chống chặn" tone={line().tone === "danger" ? "danger" : "warning"} />
                      <Text
                        class={`min-w-0 flex-1 text-xs font-medium ${
                          line().tone === "danger" ? "text-danger" : "text-warning"
                        }`}
                      >
                        {line().text}
                      </Text>
                    </View>
                  </If>
                  <If when={line().isCircuitBreaker !== true}>
                    <Text class="truncate text-xs text-ink-secondary">{line().text}</Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>

      <View class="min-h-0 min-w-0 flex-1 gap-3 bg-app p-5">
        <Text class="text-[20px] font-semibold text-ink">Chọn lead nhận tin</Text>
        <OutreachLeads pick={pick} prefix="zalo" zalo={true} templates={templates()} />
      </View>

      <Modal open={editing() !== null} title={editing() === "new" ? "Thêm mẫu tin" : "Sửa mẫu tin"}
        onClose={() => editing.set(null)}>
        <View class="gap-3">
          <Input testID="zalo-tpl-name" value={formName()} placeholder="Tên mẫu" onValue={(v) => formName.set(v)} />
          <Input testID="zalo-tpl-body" multiline value={formBody()} placeholder="Nội dung tin" class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline" onValue={(v) => formBody.set(v)} />
          <Input testID="zalo-tpl-image" value={formImage()} placeholder="URL ảnh (không bắt buộc)" onValue={(v) => formImage.set(v)} />
          <If when={formError() !== null}>
            <Text testID="zalo-tpl-form-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => editing.set(null)} />
            <Button testID="zalo-tpl-save" label="Lưu" variant="primary" disabled={saving()}
              onPress={() => { void submitTemplate(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xoá mẫu tin?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.name ?? ""}” sẽ bị xoá.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" onPress={() => removing.set(null)} />
            <Button testID="zalo-confirm-del" label="Xoá" variant="destructive" disabled={deleting()}
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}
