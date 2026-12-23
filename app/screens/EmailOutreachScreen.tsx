import { cleanup, computed, signal, Text, View, Scroll } from "nsh";
import { Progress } from "nsh/base";
import { Accounts, Campaigns, Templates } from "../stores/coreBridge";
import { Badge, Button, CARD, Chip, EmptyState, ErrorState, Icon, IconButton, Input, Modal, Skeleton } from "../ui";
import { notify, report } from "../stores/toast";
import { startCore } from "../stores/core";
import { useOutreachLeads } from "../stores/outreach";
import { emailCampaign } from "../stores/campaign";
import {
  emailAuthTypeLabel,
  loadEmailAccountsWithFallback,
  type EmailAccountItem,
} from "../stores/emailAccounts";
import {
  accountNickname,
  normalizeManagedAccount,
  parseAccountHealth,
  type ManagedAccount,
  type RotationStrategy,
} from "../stores/accounts";
import { MultiAccountSelector, type MultiAccountOption } from "../components/outreach/MultiAccountSelector";
import { OutreachLeads } from "./OutreachLeads";

interface EmailTemplate {
  id: number;
  name: string;
  subject: string;
  content: string;
  created_at: string;
}

function emailKeyOf(acc: EmailAccountItem): string {
  return String(acc.legacySmtpServerId ?? acc.id);
}

/** Email outreach: multi-account Email (OAuth2 + App Password), templates, lead selection, rotation & Circuit Breaker logs. */
export function EmailOutreachScreen() {
  const emailAccounts = signal<EmailAccountItem[]>([]);
  const managedEmail = signal<ManagedAccount[]>([]);
  const usedLegacyFallback = signal(false);
  const smtpReady = signal(false);
  const smtpFailed = signal(false);
  const chosenEmailKeys = signal<string[]>([]);
  const rotationStrategy = signal<RotationStrategy>("round_robin");

  const templates = signal<EmailTemplate[]>([]);
  const templatesReady = signal(false);
  const templatesFailed = signal(false);
  const chosenTemplate = signal<number | null>(null);
  const editing = signal<number | "new" | null>(null);
  const formName = signal("");
  const formSubject = signal("");
  const formBody = signal("");
  const formError = signal<string | null>(null);
  const saving = signal(false);
  const removing = signal<EmailTemplate | null>(null);
  const deleting = signal(false);

  const campaign = emailCampaign;
  const { starting, progress, status, logs } = campaign;
  const runError = signal<string | null>(null);

  const pick = useOutreachLeads("email");

  const loadSmtp = async () => {
    try {
      await startCore();
      const [loaded, rawManaged] = await Promise.all([
        loadEmailAccountsWithFallback({ includeDisabled: false }),
        (Accounts.list({ channel: "email" }) as Promise<unknown[]>).catch(() => [] as unknown[]),
      ]);
      const rows = loaded.items;
      const managed = (Array.isArray(rawManaged) ? rawManaged : [])
        .map(normalizeManagedAccount)
        .filter((m): m is ManagedAccount => m !== null);
      emailAccounts.set(rows);
      managedEmail.set(managed);
      usedLegacyFallback.set(loaded.usedFallback);
      smtpFailed.set(false);
      const validKeys = new Set(rows.map(emailKeyOf));
      const kept = chosenEmailKeys().filter((k) => validKeys.has(k));
      if (rows.length > 0 && kept.length === 0) {
        chosenEmailKeys.set([emailKeyOf(rows[0]!)]);
      } else {
        chosenEmailKeys.set(kept);
      }
    } catch (e) {
      smtpFailed.set(true);
      report(e, { retry: () => { void loadSmtp(); } });
    } finally {
      smtpReady.set(true);
    }
  };

  const managedEmailById = computed(() => {
    const map = new Map<number, ManagedAccount>();
    for (const m of managedEmail()) map.set(m.id, m);
    return map;
  });

  const emailAccountOptions = computed<MultiAccountOption[]>(() =>
    emailAccounts().map((acc) => {
      const key = emailKeyOf(acc);
      const meta = acc.channelAccountId > 0 ? managedEmailById().get(acc.channelAccountId) : undefined;
      const paused =
        (acc.pausedAt !== null && acc.pausedAt !== "") ||
        (meta ? (meta.pausedAt !== null && meta.pausedAt !== "") || meta.status === "paused" : false);
      const health = meta ? parseAccountHealth(meta.healthJson, meta) : null;
      const online = !paused && acc.connectionStatus !== "error" && acc.connectionStatus !== "disconnected";
      const isOAuth = acc.authType === "oauth2_google" || acc.authType === "oauth2_microsoft";
      return {
        key,
        accountId: acc.channelAccountId > 0 ? acc.channelAccountId : acc.id,
        label: meta ? accountNickname(meta) : acc.name,
        subtitle: `${acc.fromEmail || "—"} · ${acc.smtpHost}:${acc.smtpPort}`,
        colorTag: meta?.colorTag ?? acc.colorTag ?? "amber",
        todayOutbound: meta?.todayOutbound,
        ratePolicyJson: meta?.ratePolicyJson,
        online,
        paused,
        extraBadge: {
          label: emailAuthTypeLabel(acc.authType),
          tone: isOAuth ? "accent" : "neutral",
        },
        health,
        testID: `email-smtp-${key}`,
      };
    }),
  );

  const toggleEmailAccount = (key: string) => {
    const cur = chosenEmailKeys();
    if (cur.includes(key)) {
      // Preserve single-account click idempotency while allowing full multi-toggle when >= 2 accounts exist.
      if (emailAccounts().length === 1 && cur.length === 1) return;
      chosenEmailKeys.set(cur.filter((k) => k !== key));
    } else {
      chosenEmailKeys.set(cur.concat([key]));
    }
  };
  const loadTemplates = async () => {
    try {
      await startCore();
      const rows = ((await Templates.emailTemplates()) as EmailTemplate[])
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

  const openCreate = () => {
    formName.set("");
    formSubject.set("");
    formBody.set("");
    formError.set(null);
    editing.set("new");
  };
  const openEdit = (template: EmailTemplate) => {
    formName.set(template.name);
    formSubject.set(template.subject);
    formBody.set(template.content);
    formError.set(null);
    editing.set(template.id);
  };
  const submitTemplate = async () => {
    if (saving()) return;
    if (formName().trim() === "") { formError.set("Cần nhập tên mẫu."); return; }
    if (formSubject().trim() === "") { formError.set("Cần nhập tiêu đề email."); return; }
    if (formBody().trim() === "") { formError.set("Cần nhập nội dung email."); return; }
    const id = editing();
    saving.set(true);
    try {
      if (typeof id === "number") {
        await Templates.updateEmailTemplate(id, formName().trim(), formSubject().trim(), formBody().trim());
      } else {
        await Templates.createEmailTemplate(formName().trim(), formSubject().trim(), formBody().trim());
      }
      editing.set(null);
      notify("Đã lưu mẫu email", "success");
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
      await Templates.deleteEmailTemplate(template.id);
      notify("Đã xoá mẫu email", "success");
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

  const run = async () => {
    if (starting()) return;
    runError.set(null);
    if (emailAccounts().length === 0) {
      runError.set("Chưa có tài khoản SMTP. Vào Cài đặt để thêm tài khoản gửi trước khi chạy.");
      return;
    }
    const chosenSet = new Set(chosenEmailKeys());
    const chosen = emailAccounts().filter((a) => chosenSet.has(emailKeyOf(a)));
    if (chosen.length === 0) { runError.set("Chọn ít nhất một tài khoản email để gửi."); return; }
    const template = chosenTemplate();
    if (template === null) { runError.set("Chọn một mẫu email để gửi."); return; }
    if (pick.chosenCount() === 0) { runError.set("Chọn ít nhất một lead để gửi."); return; }
    try {
      const ids = await pick.resolve();
      if (ids.length === 0) {
        runError.set("Không có lead nào phù hợp để gửi.");
        return;
      }
      const primary = chosen[0]!;
      const smtpId = primary.legacySmtpServerId ?? primary.id;
      const accountIds = chosen.map((a) => (a.channelAccountId > 0 ? a.channelAccountId : a.id));
      const useLegacySignature =
        usedLegacyFallback() &&
        primary.channelAccountId === 0 &&
        chosen.length === 1 &&
        rotationStrategy() === "round_robin";
      campaign.begin();
      if (useLegacySignature) {
        await Campaigns.sendEmailOutreach(smtpId, template, ids);
      } else {
        await Campaigns.sendEmailOutreach(smtpId, template, ids, accountIds, rotationStrategy());
      }
      if (starting()) {
        status.set(`Đang gửi tới ${ids.length} lead…`);
        campaign.appendLog(`Bắt đầu gửi email tới ${ids.length} lead.`);
        notify(`Đã bắt đầu gửi tới ${ids.length} lead`, "success");
      } else {
        notify(status() || `Đã gửi email tới ${ids.length} lead`, "success");
      }
    } catch (e) {
      const f = report(e, { retry: () => { void run(); } });
      if (f.action === "fix") runError.set(f.message);
      campaign.abort();
    }
  };

  // The campaign state outlives the screen; only the lead list needs a re-read when a run ends.
  cleanup(campaign.onDone(() => { void pick.list.reload(); }));

  void loadSmtp();
  void loadTemplates();

  return (
    <View class="min-h-0 flex-1 flex-row bg-app">
      <View class="w-[400px] shrink-0 gap-3 border-r-[0.5px] border-edge bg-panel p-4">
        <View class="gap-0.5">
          <Text class="text-[20px] font-semibold text-ink">Email Outreach</Text>
          <Text class="text-xs text-ink-secondary">Chọn tài khoản gửi, mẫu email và lead rồi chạy chiến dịch.</Text>
        </View>

        <Scroll class="min-h-0 flex-1">
          <View class="gap-3">
            <View class={`gap-2 p-3 ${CARD}`}>
              <If when={!smtpReady()}>
                <Text class="text-xs font-medium text-ink-secondary">Tài khoản Email</Text>
                <Skeleton class="h-10 w-full" />
              </If>
              <If when={smtpReady() && smtpFailed() && emailAccounts().length === 0}>
                <Text class="text-xs font-medium text-ink-secondary">Tài khoản Email</Text>
                <ErrorState testID="email-smtp-error" message="Chưa tải được tài khoản Email."
                  onRetry={() => { void loadSmtp(); }} />
              </If>
              <If when={smtpReady() && (!smtpFailed() || emailAccounts().length > 0)}>
                <MultiAccountSelector
                  title="Tài khoản Email"
                  items={emailAccountOptions}
                  selectedKeys={chosenEmailKeys}
                  onToggle={toggleEmailAccount}
                  strategy={rotationStrategy}
                  onStrategyChange={(s) => rotationStrategy.set(s)}
                  testIDPrefix="email-multi"
                  emptyText="Chưa có tài khoản SMTP. Vào Cài đặt để thêm tài khoản gửi."
                  emptyTestID="email-smtp-empty"
                  compact
                />
              </If>
            </View>

            <View class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-medium text-ink-secondary">Mẫu email</Text>
                <IconButton testID="email-tpl-add" icon="plus" label="Thêm mẫu email" onPress={openCreate} />
              </View>
              <If when={!templatesReady()}><Skeleton class="h-10 w-full" /></If>
              <If when={templatesReady() && templatesFailed() && templates().length === 0}>
                <ErrorState testID="email-tpl-error" message="Chưa tải được mẫu email."
                  onRetry={() => { void loadTemplates(); }} />
              </If>
              <If when={templatesReady() && !templatesFailed() && templates().length === 0}>
                <EmptyState icon="inbox" title="Chưa có mẫu email" hint="Bấm “Thêm mẫu” để tạo mẫu đầu tiên." />
              </If>
              <Each of={templates()} key={(template) => String(template.id)}>
                {(template) => (
                  <View class="flex-row items-center gap-1">
                    <View class="min-w-0 flex-1 flex-row">
                      <Chip testID={`email-tpl-${template().id}`} label={template().name}
                        selected={chosenTemplate() === template().id}
                        onPress={() => chosenTemplate.set(template().id)} />
                    </View>
                    <IconButton testID={`email-tpl-edit-${template().id}`} icon="pencil" label="Chỉnh sửa mẫu email"
                      onPress={() => openEdit(template())} />
                    <IconButton testID={`email-tpl-del-${template().id}`} icon="trash-2" label="Xoá mẫu email"
                      onPress={() => removing.set(template())} />
                  </View>
                )}
              </Each>
            </View>
          </View>
        </Scroll>

        <View class="gap-2 border-t-[0.5px] border-edge pt-3">
          <If when={runError() !== null}>
            <Text testID="email-run-error" class="text-[13px] text-danger">{runError() ?? ""}</Text>
          </If>
          <Button testID="email-run" label={starting() ? "Đang gửi…" : "Chạy chiến dịch"} variant="primary"
            disabled={starting()} onPress={() => { void run(); }} />
          <If when={starting() || progress() > 0}>
            <Progress testID="email-progress" value={progress()} accessibilityLabel="Tiến độ gửi email"
              trackClass="h-2 rounded-full bg-ink/8" indicatorClass="h-2 rounded-full bg-ink" />
          </If>
          <Text testID="email-status" class="text-xs text-ink-secondary">{status() || "Chưa chạy"}</Text>
          <View testID="email-log" class="gap-1">
            <Each of={logs().slice(-5)} key={(line) => String(line.id)}>
              {(line) => (
                <View>
                  <If when={line().isCircuitBreaker === true}>
                    <View
                      testID={`email-cb-log-${line().id}`}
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
        <Text class="text-[20px] font-semibold text-ink">Chọn lead nhận email</Text>
        <OutreachLeads pick={pick} prefix="email" zalo={false} templates={templates()} />
      </View>

      <Modal open={editing() !== null} title={editing() === "new" ? "Thêm mẫu email" : "Sửa mẫu email"}
        onClose={() => editing.set(null)}
        class="m-auto max-h-full w-[520px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="min-h-0 flex-1 gap-3">
          <Input testID="email-tpl-name" autoFocus value={formName()} placeholder="Tên mẫu" onValue={(v) => formName.set(v)} />
          <Input testID="email-tpl-subject" value={formSubject()} placeholder="Tiêu đề email" onValue={(v) => formSubject.set(v)} />
          <Input testID="email-tpl-body" multiline value={formBody()} placeholder="Nội dung email" class="min-h-[120px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline" onValue={(v) => formBody.set(v)} />
          <If when={formError() !== null}>
            <Text testID="email-tpl-form-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => editing.set(null)} />
            <Button testID="email-tpl-save" label="Lưu" variant="primary" disabled={saving()}
              onPress={() => { void submitTemplate(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xoá mẫu email?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.name ?? ""}” sẽ bị xoá.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="email-tpl-confirm-del" label="Xoá" variant="destructive" disabled={deleting()}
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}
