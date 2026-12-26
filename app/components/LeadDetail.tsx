import { computed, effect, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Campaigns, Categories, LeadsMore, Templates, Zalo } from "../stores/coreBridge";
import { categoriesPage, readPages } from "../stores/crmPages";
import { Badge, Button, CategorySelect, Chip, DetailPanel, FOCUS, Icon, IconButton, Input, Modal, PRESS, Section, Select, Textarea, Tooltip, type CategoryOption } from "../ui";
import type { BadgeTone } from "../ui/Badge";
import { notify, report } from "../stores/toast";
import { hasValidZaloUid, isVnMobile, parseZaloOutreachResult } from "../stores/zaloTarget";

export interface Lead {
  id: number;
  name: string;
  company: string | null;
  status: string;
  owner: string | null;
  value: number | null;
  currency: string | null;
  email: string | null;
  phone: string | null;
  about: string | null;
  address: string | null;
  last_activity: string | null;
  has_zalo?: number | null;
  zalo_status?: string | null;
  zalo_uid?: string | null;
}

export interface Activity {
  id: number;
  activity_type: string;
  content: string;
  created_at: string;
}

/** The whole lead as the core stores it: `LeadsMore.update` replaces every field. */
export interface LeadEditDraft {
  name: string;
  company: string;
  status: string;
  value: number;
  owner: string;
  email: string;
  phone: string;
  about: string | null;
  address: string | null;
  currency: string | null;
}

export interface Deal {
  id: number;
  lead_id: number;
  title: string;
  value: number;
  stage: string;
  currency: string | null;
  created_at: string;
}

export const STATUSES = ["New", "Contacted", "Qualified", "Proposal", "Won", "Lost", "Converted"];

/** A deal value as people say it: millions as "15 tr", smaller as the plain number. */
export function money(value: number | null, currency: string | null): string {
  if (!value) return "—";
  const unit = currency && currency !== "VND" ? ` ${currency}` : "";
  return value >= 1_000_000 ? `${Math.round(value / 100_000) / 10} tr${unit}` : `${value}${unit}`;
}

export function tone(status: string): BadgeTone {
  if (status === "Won" || status === "Converted" || status === "Qualified") return "success";
  if (status === "Lost") return "danger";
  return "neutral";
}

/** Checks an edit before the core is asked; returns the sentence to show, or null when it is fine. */
export function validateLeadEdit(draft: LeadEditDraft): string | null {
  if (draft.name.trim() === "") return "Cần nhập tên khách.";
  if (!Number.isFinite(draft.value) || draft.value < 0) return "Giá trị phải là số không âm.";
  return null;
}

/** The value typed in the field: blank is 0, thousands separators are allowed, text is NaN. */
export function amountOf(text: string): number {
  const trimmed = text.trim().replace(/,/g, "");
  return trimmed === "" ? 0 : Number(trimmed);
}

export interface LeadDetailProps {
  lead: () => Lead;
  activities: () => Activity[];
  /** The lead's deals; screens that do not load them leave the section empty. */
  deals?: () => Deal[];
  onClose: () => void;
  onStatus: (status: string) => void;
  /** When present, the panel offers the edit form; resolves true once the core saved the lead. */
  onSave?: (draft: LeadEditDraft) => Promise<boolean>;
  /** True while a save is in flight: the form's buttons wait for it. */
  saving?: () => boolean;
  /** The message of a failed save (invalid_request), shown under the fields. */
  saveError?: () => string | null;
  /** When present, the panel offers a one-lead Zalo and email send, and reloads after one. */
  onSent?: () => void;
  /** Opens directly into edit mode on initial mount (when `onSave` is provided). */
  initialEditing?: boolean;
  /** Incremented by the host screen to jump directly into edit mode for the active lead. */
  editTrigger?: () => number;
  /** Called after the user attaches or detaches a category on this lead. */
  onCategoriesChanged?: () => void;
}

export interface ZaloAccount {
  account_key: string;
  display_name: string | null;
  auth_status: string;
}

const VALID_ZALO_AUTH_STATUSES = new Set(["valid", "ok"]);

/** Whether a Zalo account auth status represents a valid authenticated session (`"valid"` or `"ok"`). */
export function isValidZaloAuthStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && VALID_ZALO_AUTH_STATUSES.has(status.trim().toLowerCase());
}

/**
 * Normalizes a `Zalo.accounts()` item from either the real `rsale-rul-worker` `camelCase` shape
 * (`accountKey`, `displayName`, `authStatus`) or legacy `snake_case` fixtures (`account_key`, `display_name`, `auth_status`).
 */
export function normalizeZaloAccount(raw: unknown): ZaloAccount | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rawKey = typeof r.accountKey === "string" ? r.accountKey : typeof r.account_key === "string" ? r.account_key : "";
  const account_key = rawKey.trim();
  if (account_key === "") return null;
  const rawName = typeof r.displayName === "string" ? r.displayName : typeof r.display_name === "string" ? r.display_name : null;
  const display_name = rawName !== null && rawName.trim() !== "" ? rawName : null;
  const rawStatus = typeof r.authStatus === "string" ? r.authStatus : typeof r.auth_status === "string" ? r.auth_status : "";
  return { account_key, display_name, auth_status: rawStatus.trim().toLowerCase() };
}

interface ZaloTemplate {
  id: number;
  name: string;
}

interface SmtpAccount {
  id: number;
  name: string;
  from_email: string;
}

interface EmailTemplate {
  id: number;
  name: string;
  subject: string;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NO_VALID_ZALO_ACCOUNT = "Chưa có tài khoản Zalo hợp lệ. Hãy đăng nhập lại tài khoản Zalo.";

/** The lead detail panel the Leads, Contacts and Categories screens share. */
export function LeadDetail(props: LeadDetailProps) {
  const editing = signal(false);
  const name = signal("");
  const company = signal("");
  const email = signal("");
  const phone = signal("");
  const owner = signal("");
  const value = signal("");
  const about = signal("");
  const address = signal("");
  const localError = signal<string | null>(null);
  const zaloOpen = signal(false);
  const zaloAccounts = signal<ZaloAccount[]>([]);
  const zaloTemplates = signal<ZaloTemplate[]>([]);
  const zaloAccount = signal("");
  const zaloTemplate = signal<number | null>(null);
  const zaloBusy = signal(false);
  const zaloError = signal<string | null>(null);
  const emailOpen = signal(false);
  const smtpAccounts = signal<SmtpAccount[]>([]);
  const emailTemplates = signal<EmailTemplate[]>([]);
  const smtpId = signal<number | null>(null);
  const emailTemplateId = signal<number | null>(null);
  const emailBusy = signal(false);
  const emailError = signal<string | null>(null);
  const leadCategories = signal<CategoryOption[]>([]);
  const allCategories = signal<CategoryOption[]>([]);
  const categoryBusy = signal(false);
  let catLoadGen = 0;

  const availableCategories = computed<CategoryOption[]>(() => {
    const assignedIds = new Set(leadCategories().map((c) => c.id));
    return allCategories().filter((c) => !assignedIds.has(c.id));
  });

  const loadCategories = async (leadId: number) => {
    catLoadGen += 1;
    const mine = catLoadGen;
    const [assigned, all] = await Promise.all([
      Promise.resolve().then(() => Categories.forLead(leadId)).catch(() => []),
      readPages((after) => categoriesPage(after), 5).then((p) => p.items).catch(() => []),
    ]);
    if (mine !== catLoadGen || props.lead().id !== leadId) return;
    leadCategories.set(Array.isArray(assigned) ? (assigned as CategoryOption[]) : []);
    allCategories.set(Array.isArray(all) ? (all as CategoryOption[]) : []);
  };

  const attachCategory = async (categoryId: number | null) => {
    if (categoryId === null || categoryBusy()) return;
    const lead = props.lead();
    categoryBusy.set(true);
    try {
      await Categories.addLeads([lead.id], categoryId);
      const added = allCategories().find((c) => c.id === categoryId);
      if (added && !leadCategories().some((c) => c.id === categoryId)) {
        leadCategories.set([...leadCategories(), added]);
      }
      notify("Đã gắn danh mục", "success");
      props.onCategoriesChanged?.();
    } catch (e) {
      report(e, { retry: () => { void attachCategory(categoryId); } });
    } finally {
      categoryBusy.set(false);
    }
  };

  const detachCategory = async (category: CategoryOption) => {
    if (categoryBusy()) return;
    const lead = props.lead();
    categoryBusy.set(true);
    try {
      await Categories.removeLeads([lead.id], category.id);
      leadCategories.set(leadCategories().filter((c) => c.id !== category.id));
      notify("Đã gỡ danh mục", "success");
      props.onCategoriesChanged?.();
    } catch (e) {
      report(e, { retry: () => { void detachCategory(category); } });
    } finally {
      categoryBusy.set(false);
    }
  };

  const zaloLabel = (account: ZaloAccount) => account.display_name || account.account_key;
  const hasValidZaloAccount = () =>
    zaloAccounts().some((account) => isValidZaloAuthStatus(account.auth_status));
  const zaloTemplateName = () =>
    zaloTemplates().find((template) => template.id === zaloTemplate())?.name ?? "mẫu Zalo";
  const emailTemplateName = () =>
    emailTemplates().find((template) => template.id === emailTemplateId())?.name ?? "mẫu email";

  const openZalo = async () => {
    const lead = props.lead();
    // Match core `is_valid_zalo_lead_target`: require a valid Zalo UID or a Vietnamese mobile number.
    if (!hasValidZaloUid(lead.zalo_uid)) {
      const rawPhone = (lead.phone ?? "").trim();
      if (rawPhone === "") {
        notify("Khách chưa có số điện thoại hoặc Zalo.", "warning");
        return;
      }
      if (!isVnMobile(rawPhone)) {
        notify("SĐT không hợp lệ, không gửi.", "danger");
        return;
      }
    }
    zaloOpen.set(true);
    zaloError.set(null);
    zaloAccounts.set([]);
    zaloTemplates.set([]);
    zaloAccount.set("");
    zaloTemplate.set(null);
    try {
      const [accounts, templates] = await Promise.all([
        Zalo.accounts(),
        Campaigns.outreachTemplates(),
      ]);
      const normalized = Array.isArray(accounts)
        ? accounts.map(normalizeZaloAccount).filter((account): account is ZaloAccount => account !== null)
        : [];
      const validAccounts = normalized.filter((account) => isValidZaloAuthStatus(account.auth_status));
      const templateRows = templates as ZaloTemplate[];
      zaloAccounts.set(validAccounts);
      zaloTemplates.set(templateRows);
      zaloAccount.set(validAccounts[0]?.account_key ?? "");
      zaloTemplate.set(templateRows[0]?.id ?? null);
      if (validAccounts.length === 0) {
        zaloError.set(NO_VALID_ZALO_ACCOUNT);
      }
    } catch (e) {
      report(e, { retry: () => { void openZalo(); } });
    }
  };
  const closeZalo = () => {
    if (!zaloBusy()) zaloOpen.set(false);
  };
  const sendZalo = async () => {
    if (zaloBusy()) return;
    const selected = zaloAccounts().find(
      (account) => account.account_key === zaloAccount() && isValidZaloAuthStatus(account.auth_status),
    );
    if (!selected) {
      zaloError.set(NO_VALID_ZALO_ACCOUNT);
      return;
    }
    if (zaloTemplate() === null) {
      zaloError.set("Chưa có mẫu tin Zalo.");
      return;
    }
    const lead = props.lead();
    zaloBusy.set(true);
    zaloError.set(null);
    try {
      const result = parseZaloOutreachResult(
        await Campaigns.startZaloOutreach([selected.account_key], zaloTemplate(), [lead.id]),
      );
      if (result.queued <= 0) {
        const msg = "SĐT không hợp lệ, không gửi.";
        zaloError.set(msg);
        notify(msg, "danger");
        return;
      }
      // The send is queued from here on: a failed log must never offer a retry that sends it twice.
      try {
        await LeadsMore.addActivity({
          leadId: lead.id,
          activityType: "Zalo",
          content: `Đã xếp hàng gửi Zalo: ${zaloTemplateName()}`,
          performedBy: "Self",
        });
      } catch {
        notify("Tin Zalo đã vào hàng gửi nhưng chưa ghi được hoạt động.", "warning");
      }
      zaloOpen.set(false);
      if (result.skipped > 0) {
        notify(`Đã xếp ${result.queued}, bỏ ${result.skipped}`, "warning");
      } else {
        notify(`Đã xếp hàng gửi Zalo cho ${lead.name}`, "success");
      }
      props.onSent?.();
    } catch (e) {
      const f = report(e, { retry: () => { void sendZalo(); } });
      if (f.action === "fix") zaloError.set(f.message);
    } finally {
      zaloBusy.set(false);
    }
  };

  const openEmail = async () => {
    const lead = props.lead();
    if (lead.email === null || !EMAIL_SHAPE.test(lead.email.trim())) {
      notify("Khách chưa có email hợp lệ.", "warning");
      return;
    }
    emailOpen.set(true);
    emailError.set(null);
    smtpAccounts.set([]);
    emailTemplates.set([]);
    smtpId.set(null);
    emailTemplateId.set(null);
    try {
      const [accounts, templates] = await Promise.all([
        Templates.smtpAccounts(),
        Templates.emailTemplates(),
      ]);
      const smtpRows = accounts as SmtpAccount[];
      const templateRows = templates as EmailTemplate[];
      smtpAccounts.set(smtpRows);
      emailTemplates.set(templateRows);
      smtpId.set(smtpRows[0]?.id ?? null);
      emailTemplateId.set(templateRows[0]?.id ?? null);
    } catch (e) {
      report(e, { retry: () => { void openEmail(); } });
    }
  };
  const closeEmail = () => {
    if (!emailBusy()) emailOpen.set(false);
  };
  const sendEmail = async () => {
    if (emailBusy()) return;
    if (smtpId() === null) {
      emailError.set("Chưa có tài khoản SMTP.");
      return;
    }
    if (emailTemplateId() === null) {
      emailError.set("Chưa có mẫu email.");
      return;
    }
    const lead = props.lead();
    emailBusy.set(true);
    emailError.set(null);
    try {
      await Campaigns.sendEmailOutreach(smtpId()!, emailTemplateId()!, [lead.id]);
      // The core only queues the email (it answers before SMTP runs); a failed log must not offer a second send.
      try {
        await LeadsMore.addActivity({
          leadId: lead.id,
          activityType: "Email",
          content: `Đã xếp hàng gửi email: ${emailTemplateName()}`,
          performedBy: "Self",
        });
      } catch {
        notify("Email đã vào hàng gửi nhưng chưa ghi được hoạt động.", "warning");
      }
      emailOpen.set(false);
      notify(`Đã xếp hàng gửi email cho ${lead.name}`, "success");
      props.onSent?.();
    } catch (e) {
      const f = report(e, { retry: () => { void sendEmail(); } });
      if (f.action === "fix") emailError.set(f.message);
    } finally {
      emailBusy.set(false);
    }
  };

  const startEdit = () => {
    const lead = props.lead();
    name.set(lead.name);
    company.set(lead.company ?? "");
    email.set(lead.email ?? "");
    phone.set(lead.phone ?? "");
    owner.set(lead.owner ?? "");
    value.set(lead.value === null ? "" : String(lead.value));
    about.set(lead.about ?? "");
    address.set(lead.address ?? "");
    localError.set(null);
    editing.set(true);
  };

  const stopEdit = () => {
    editing.set(false);
    localError.set(null);
  };

  let lastLeadId: number | null = null;
  let lastEditTrigger = 0;
  effect(() => {
    const lead = props.lead();
    const trigger = props.editTrigger?.() ?? 0;
    const isFirstRun = lastLeadId === null;
    const leadChanged = lastLeadId !== null && lastLeadId !== lead.id;
    const triggerChanged = trigger !== lastEditTrigger;
    lastLeadId = lead.id;
    lastEditTrigger = trigger;

    if (isFirstRun || leadChanged) {
      void loadCategories(lead.id);
    }
    if (props.onSave !== undefined && ((triggerChanged && trigger > 0) || (isFirstRun && props.initialEditing === true))) {
      startEdit();
    } else if (leadChanged || (triggerChanged && trigger === 0)) {
      stopEdit();
    }
  });

  const save = async () => {
    if (props.saving?.() === true) return;
    const lead = props.lead();
    const draft: LeadEditDraft = {
      name: name().trim(),
      company: company().trim(),
      status: lead.status,
      value: amountOf(value()),
      owner: owner().trim(),
      email: email().trim(),
      phone: phone().trim(),
      about: about().trim() === "" ? null : about().trim(),
      address: address().trim() === "" ? null : address().trim(),
      currency: lead.currency,
    };
    const problem = validateLeadEdit(draft);
    if (problem !== null) {
      localError.set(problem);
      return;
    }
    localError.set(null);
    if ((await props.onSave?.(draft)) === true) editing.set(false);
  };

  return (
    <>
      <DetailPanel testID="lead-detail" width={360}>
        <View class="flex-row items-center gap-1.5">
          <Text testID="lead-detail-name" class="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">
            {props.lead().name}
          </Text>
          <If when={!editing() && props.onSave !== undefined}>
            <View class="shrink-0">
              <IconButton
                testID="lead-edit"
                icon="pencil"
                label="Chỉnh sửa thông tin"
                tooltip="Chỉnh sửa thông tin"
                onPress={startEdit}
              />
            </View>
          </If>
          <View class="shrink-0">
            <IconButton
              testID="lead-close"
              icon="x"
              label="Đóng"
              tooltip="Đóng"
              onPress={() => props.onClose()}
            />
          </View>
        </View>

        <If when={editing()}>
          <View class="gap-2">
            <Input testID="lead-edit-name" autoFocus value={name()} placeholder="Tên khách" onValue={(v) => name.set(v)} />
            <Input testID="lead-edit-company" value={company()} placeholder="Công ty" onValue={(v) => company.set(v)} />
            <View class="flex-row gap-2">
              <View class="flex-1"><Input testID="lead-edit-email" value={email()} placeholder="Email" onValue={(v) => email.set(v)} /></View>
              <View class="flex-1"><Input testID="lead-edit-phone" value={phone()} placeholder="Điện thoại" onValue={(v) => phone.set(v)} /></View>
            </View>
            <Input testID="lead-edit-owner" value={owner()} placeholder="Phụ trách" onValue={(v) => owner.set(v)} />
            <Input testID="lead-edit-value" value={value()} placeholder="Giá trị" onValue={(v) => value.set(v)} />
            <Textarea
              testID="lead-edit-about"
              value={about()}
              placeholder="Ghi chú"
              onValue={(v) => about.set(v)}
            />
            <Textarea
              testID="lead-edit-address"
              value={address()}
              placeholder="Địa chỉ"
              onValue={(v) => address.set(v)}
            />
            <If when={localError() ?? props.saveError?.() ?? null}>
              {(msg) => <Text testID="lead-edit-error" class="text-[13px] text-danger">{msg()}</Text>}
            </If>
            <View class="flex-row justify-end gap-2 pt-1">
              <Button testID="lead-edit-cancel" label="Huỷ" size="sm" variant="ghost"
                disabled={props.saving?.() ?? false} onPress={stopEdit} />
              <Button testID="lead-edit-save" label={props.saving?.() ? "Đang lưu…" : "Lưu"} size="sm" variant="primary"
                disabled={props.saving?.() ?? false} onPress={() => { void save(); }} />
            </View>
          </View>
        </If>

        <If when={!editing()}>
          <View class="gap-4">
            <View class="gap-1 rounded-[8px] bg-inset p-3">
              <Text class="text-[13px] font-medium text-ink">{props.lead().company?.trim() || "—"}</Text>
              <Text class="text-xs text-ink-secondary">{`${props.lead().email?.trim() || "—"} · ${props.lead().phone?.trim() || "—"}`}</Text>
              <If when={(props.lead().about ?? "").trim() !== ""}>
                <Text class="pt-1 text-xs text-ink-secondary">{props.lead().about ?? ""}</Text>
              </If>
              <If when={(props.lead().address ?? "").trim() !== ""}>
                <Text class="text-xs text-ink-secondary">{props.lead().address ?? ""}</Text>
              </If>
            </View>

            <View class="flex-row flex-wrap gap-1.5">
              <Each of={STATUSES} key={(s) => s}>
                {(s) => (
                  <Chip
                    testID={`set-status-${s()}`}
                    label={s()}
                    selected={props.lead().status === s()}
                    onPress={() => props.onStatus(s())}
                  />
                )}
              </Each>
            </View>

            <If when={props.onSent !== undefined}>
              <View class="flex-row gap-2">
                <Button testID="lead-send-zalo" label="Gửi Zalo" icon="send" size="sm" variant="secondary"
                  onPress={() => { void openZalo(); }} />
                <Button testID="lead-send-email" label="Gửi email" icon="mail" size="sm" variant="secondary"
                  onPress={() => { void openEmail(); }} />
              </View>
            </If>

            <Section title="Danh mục">
              <View testID="lead-detail-categories" class="gap-2">
                <If when={leadCategories().length === 0}>
                  <Text testID="lead-detail-cat-empty" class="text-[13px] text-ink-secondary">Chưa gắn danh mục.</Text>
                </If>
                <If when={leadCategories().length > 0}>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={leadCategories()} key={(c) => String(c.id)}>
                      {(c) => (
                        <View
                          testID={`lead-detail-cat-${c().id}`}
                          tooltip={<Tooltip text={c().name} placement="top" delay={250} />}
                          class="max-w-full flex-row items-center gap-1 rounded-full bg-ink/8 py-0.5 pl-2.5 pr-1"
                        >
                          <Icon name="tag" size={12} class="shrink-0 tint-ink-secondary" />
                          <Text class="min-w-0 max-w-[220px] truncate text-xs font-medium text-ink">{c().name}</Text>
                          <BaseButton
                            testID={`lead-detail-cat-remove-${c().id}`}
                            accessibilityLabel={`Gỡ danh mục ${c().name}`}
                            tooltip={<Tooltip text="Gỡ danh mục" placement="top" delay={250} />}
                            disabled={categoryBusy()}
                            onPress={() => { void detachCategory(c()); }}
                            class={`h-4 w-4 shrink-0 items-center justify-center rounded-full cursor-pointer disabled:cursor-default disabled:opacity-40 ${PRESS} ${FOCUS}`}
                          >
                            <Icon name="x" size={11} class="tint-ink-secondary" />
                          </BaseButton>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
                <If when={availableCategories().length > 0}>
                  <CategorySelect
                    testID="lead-detail-cat-add"
                    label="Gắn danh mục"
                    placeholder="Thêm danh mục…"
                    categories={availableCategories()}
                    value={null}
                    cleanable={false}
                    disabled={categoryBusy()}
                    onChange={(id) => { void attachCategory(id); }}
                  />
                </If>
              </View>
            </Section>

            <Section title="Hoạt động gần đây">
              <If when={props.activities().length === 0}>
                <Text class="text-[13px] text-ink-secondary">Chưa có hoạt động.</Text>
              </If>
              <If when={props.activities().length > 0}>
                <View class="gap-1.5 rounded-[8px] bg-inset p-3">
                  <Each of={props.activities().slice(0, 6)} key={(a) => String(a.id)}>
                    {(a) => <Text class="text-[13px] text-ink">{`${a().activity_type}: ${a().content}`}</Text>}
                  </Each>
                </View>
              </If>
            </Section>

            <Section title="Deal">
              <If when={(props.deals?.() ?? []).length === 0}>
                <Text testID="lead-deals-empty" class="text-[13px] text-ink-secondary">Chưa có deal.</Text>
              </If>
              <If when={(props.deals?.() ?? []).length > 0}>
                <View class="gap-2 rounded-[8px] bg-inset p-3">
                  <Each of={props.deals?.() ?? []} key={(d) => String(d.id)}>
                    {(d) => (
                      <View testID={`lead-deal-${d().id}`} class="flex-row items-center gap-2">
                        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{d().title}</Text>
                        <Badge label={d().stage} tone="neutral" />
                        <Text class="shrink-0 text-[13px] text-ink-secondary tabular-nums">{money(d().value, d().currency)}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </Section>
          </View>
        </If>
      </DetailPanel>

      <Modal open={zaloOpen()} title="Gửi Zalo" onClose={closeZalo} preventClose={zaloBusy()}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`Gửi một tin Zalo cho ${props.lead().name}.`}</Text>
          <Select
            testID="send-zalo-account"
            label="Tài khoản Zalo"
            items={zaloAccounts().map((account) => ({ value: account.account_key, title: zaloLabel(account) }))}
            value={zaloAccount() || null}
            placeholder="Chọn tài khoản Zalo"
            onValue={(value) => {
              zaloAccount.set(value ?? "");
              if (value) zaloError.set(null);
            }}
          />
          <Select
            testID="send-zalo-template"
            label="Mẫu tin Zalo"
            items={zaloTemplates().map((template) => ({ value: String(template.id), title: template.name }))}
            value={zaloTemplate() === null ? null : String(zaloTemplate())}
            placeholder="Chọn mẫu tin"
            onValue={(value) => zaloTemplate.set(value === null ? null : Number(value))}
          />
          <If when={zaloError() !== null}>
            <Text testID="send-zalo-error" class="text-[13px] text-danger">{zaloError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" disabled={zaloBusy()} onPress={closeZalo} />
            <Button testID="send-zalo-confirm" variant="primary"
              label={zaloBusy() ? "Đang gửi…" : "Gửi"} disabled={zaloBusy() || !hasValidZaloAccount()}
              onPress={() => { void sendZalo(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={emailOpen()} title="Gửi email" onClose={closeEmail} preventClose={emailBusy()}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`Gửi email tới ${props.lead().email ?? ""}.`}</Text>
          <Select
            testID="send-email-smtp"
            label="Tài khoản SMTP"
            items={smtpAccounts().map((account) => ({ value: String(account.id), title: `${account.name} · ${account.from_email}` }))}
            value={smtpId() === null ? null : String(smtpId())}
            placeholder="Chọn tài khoản SMTP"
            onValue={(value) => smtpId.set(value === null ? null : Number(value))}
          />
          <Select
            testID="send-email-template"
            label="Mẫu email"
            items={emailTemplates().map((template) => ({ value: String(template.id), title: template.name }))}
            value={emailTemplateId() === null ? null : String(emailTemplateId())}
            placeholder="Chọn mẫu email"
            onValue={(value) => emailTemplateId.set(value === null ? null : Number(value))}
          />
          <If when={emailError() !== null}>
            <Text testID="send-email-error" class="text-[13px] text-danger">{emailError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" disabled={emailBusy()} onPress={closeEmail} />
            <Button testID="send-email-confirm" variant="primary"
              label={emailBusy() ? "Đang gửi…" : "Gửi"} disabled={emailBusy()}
              onPress={() => { void sendEmail(); }} />
          </View>
        </View>
      </Modal>
    </>
  );
}
