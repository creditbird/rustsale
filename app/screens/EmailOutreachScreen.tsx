import { cleanup, signal, Text, View, Scroll } from "nsh";
import { Button as Base, Progress } from "nsh/base";
import { Campaigns } from "../stores/coreBridge";
import { Templates } from "../stores/coreBridge";
import { Badge, Button, CARD, Chip, EmptyState, ErrorState, IconButton, Input, Modal, ROW, Skeleton } from "../ui";
import { notify, report } from "../stores/toast";
import { startCore } from "../stores/core";
import { useOutreachLeads } from "../stores/outreach";
import { emailCampaign } from "../stores/campaign";
import { OutreachLeads } from "./OutreachLeads";

interface SmtpAccount {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  from_email: string;
  from_name: string;
  security: string;
}

interface EmailTemplate {
  id: number;
  name: string;
  subject: string;
  content: string;
  created_at: string;
}

/** Email outreach: SMTP accounts, email templates, lead selection, and a campaign with progress and logs. */
export function EmailOutreachScreen() {
  const smtp = signal<SmtpAccount[]>([]);
  const smtpReady = signal(false);
  const smtpFailed = signal(false);
  const chosenSmtp = signal<number | null>(null);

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
      const rows = ((await Templates.smtpAccounts()) as SmtpAccount[])
        .filter((row) => typeof row.id === "number");
      smtp.set(rows);
      smtpFailed.set(false);
      const current = chosenSmtp();
      if (rows.length > 0 && (current === null || !rows.some((row) => row.id === current))) {
        chosenSmtp.set(rows[0].id);
      }
      if (rows.length === 0) chosenSmtp.set(null);
    } catch (e) {
      smtpFailed.set(true);
      report(e, { retry: () => { void loadSmtp(); } });
    } finally {
      smtpReady.set(true);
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
    if (smtp().length === 0) {
      runError.set("Chưa có tài khoản SMTP. Vào Cài đặt để thêm tài khoản gửi trước khi chạy.");
      return;
    }
    const smtpId = chosenSmtp();
    if (smtpId === null) { runError.set("Chọn một tài khoản SMTP để gửi."); return; }
    const template = chosenTemplate();
    if (template === null) { runError.set("Chọn một mẫu email để gửi."); return; }
    if (pick.chosenCount() === 0) { runError.set("Chọn ít nhất một lead để gửi."); return; }
    try {
      const ids = await pick.resolve();
      if (ids.length === 0) {
        runError.set("Không có lead nào phù hợp để gửi.");
        return;
      }
      campaign.begin();
      await Campaigns.sendEmailOutreach(smtpId, template, ids);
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
              <Text class="text-xs font-medium text-ink-secondary">Tài khoản SMTP</Text>
              <If when={!smtpReady()}><Skeleton class="h-10 w-full" /></If>
              <If when={smtpReady() && smtpFailed() && smtp().length === 0}>
                <ErrorState testID="email-smtp-error" message="Chưa tải được tài khoản SMTP."
                  onRetry={() => { void loadSmtp(); }} />
              </If>
              <If when={smtpReady() && !smtpFailed() && smtp().length === 0}>
                <Text testID="email-smtp-empty" class="text-[13px] text-ink-secondary">
                  Chưa có tài khoản SMTP. Vào Cài đặt để thêm tài khoản gửi.
                </Text>
              </If>
              <Each of={smtp()} key={(account) => String(account.id)}>
                {(account) => (
                  <Base testID={`email-smtp-${account().id}`} accessibilityLabel={account().name}
                    selected={chosenSmtp() === account().id} onPress={() => chosenSmtp.set(account().id)}
                    class={`flex-row items-center gap-2 px-3 py-2 cursor-pointer disabled:cursor-default ${ROW}`}>
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="truncate text-[13px] text-ink">{account().name}</Text>
                      <Text class="truncate text-xs text-ink-secondary">
                        {`${account().host}:${account().port} · ${account().from_email || "—"}`}
                      </Text>
                    </View>
                    <Badge label={account().security || "SMTP"} tone="neutral" />
                  </Base>
                )}
              </Each>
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
          <View testID="email-log" class="gap-0.5">
            <Each of={logs().slice(-4)} key={(line) => String(line.id)}>
              {(line) => <Text class="truncate text-xs text-ink-secondary">{line().text}</Text>}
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
