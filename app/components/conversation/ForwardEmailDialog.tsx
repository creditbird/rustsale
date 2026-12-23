import { computed, effect, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Select as BaseSelect } from "nsh/base";
import {
  accountColorSpec,
  deriveAccountVisualStatus,
  normalizeManagedAccount,
  pickDefaultDirectAccount,
  type ManagedAccount,
} from "../../stores/accounts";
import { normalizeChannel } from "../../stores/channelRegistry";
import { startCore } from "../../stores/core";
import {
  Accounts,
  ConversationActions,
  ConversationNetwork,
  Conversations,
  Email,
  Leads,
} from "../../stores/coreBridge";
import { formatBytes, type InboxItem } from "../../stores/conversationAdv";
import {
  emailAccountToDirectChat,
  normalizeEmailAccountItem,
  parseEmailMessageMeta,
} from "../../stores/emailAccounts";
import {
  collectEmailRecipientSuggestions,
  executeForwardEmail,
  forwardableEmailAttachments,
  validateForwardEmailForm,
  type EmailRecipientSuggestion,
  type ForwardLeadCandidate,
} from "../../stores/emailForward";
import { buildForwardDraftText, formatForwardSubject } from "../../stores/emailReader";
import type { TimelineMessage } from "../../stores/format";
import { accountLabel, type DirectChatAccount } from "../../stores/inboxFilter";
import { notify, report } from "../../stores/toast";
import { mergeDirectChatAccounts } from "../../screens/NewChatDialog";
import {
  BLUR_FLOAT,
  Button,
  ErrorState,
  FIELD,
  Icon,
  Input,
  LoadingState,
  Modal,
  MOTION_FAST,
  POPUP,
  POPUP_FROM,
  POPUP_ITEM,
  Textarea,
  Tooltip,
} from "../../ui";

export interface ForwardEmailDialogProps {
  open: () => boolean;
  message: () => TimelineMessage | null;
  fallbackSubject?: () => string;
  inboxItems: () => InboxItem[];
  onClose: () => void;
  onForwarded: (conversationId: number) => void;
}

/**
 * RS issue 609: Dedicated Email Forward dialog (completely separate from `ComposerBox` and `ForwardConversationDialog`).
 * Pure NSH TSX, semantic tokens only, no focus ring on inputs/selects, zero per-row signals.
 */
export function ForwardEmailDialog(props: ForwardEmailDialogProps) {
  const emailAccounts = signal<DirectChatAccount[]>([]);
  const accountsLoaded = signal(false);
  const accountsFailed = signal(false);
  const chosenAccountId = signal<number | null>(null);

  const to = signal("");
  const displayName = signal("");
  const pickedSuggestionEmail = signal<string | null>(null);
  const cc = signal("");
  const subject = signal("");
  const body = signal("");
  const removedAttIds = signal<ReadonlySet<number>>(new Set());
  const leadCandidates = signal<ForwardLeadCandidate[]>([]);

  const submitting = signal(false);
  const error = signal<string | null>(null);

  let lastSessionKey: string | null = null;
  let accountsSeq = 0;
  let leadsSeq = 0;
  let leadSearchTimer: ReturnType<typeof setTimeout> | null = null;

  const meta = computed(() => {
    const m = props.message();
    return m ? parseEmailMessageMeta(m) : null;
  });

  const account = computed<DirectChatAccount | null>(() => {
    const id = chosenAccountId();
    if (id === null) return null;
    return emailAccounts().find((a) => a.id === id) ?? null;
  });

  const accountStatus = (a: DirectChatAccount) =>
    deriveAccountVisualStatus({
      channel: a.channel,
      status:
        a.status ??
        (a.pausedAt
          ? "paused"
          : a.connectionStatus === "connected" || a.connectionStatus === "synced"
            ? "running"
            : "stopped"),
      connectionStatus: a.connectionStatus,
      workerRunning: a.workerRunning ?? (a.connectionStatus === "connected" || a.connectionStatus === "synced"),
      pausedAt: a.pausedAt ?? null,
    });

  const selectedAccountStatus = computed(() => {
    const acc = account();
    return acc ? accountStatus(acc) : null;
  });

  const selectItems = computed(() =>
    emailAccounts().map((a) => ({
      value: String(a.id),
      title: accountLabel(a),
    })),
  );

  const accountByValue = (val: string): DirectChatAccount | undefined =>
    emailAccounts().find((a) => String(a.id) === val);

  const allAttachments = computed(() => forwardableEmailAttachments(props.message(), meta()));

  const selectedAttachments = computed(() => {
    const removed = removedAttIds();
    return allAttachments().filter((a) => !removed.has(a.id));
  });

  const indexedSuggestions = computed(() => {
    const picked = pickedSuggestionEmail();
    const q = to().trim();
    if (picked !== null && q.toLowerCase() === picked) return [];
    const list = collectEmailRecipientSuggestions(props.inboxItems(), leadCandidates(), q);
    return list.map((item, idx) => ({ ...item, idx }));
  });

  const loadEmailAccounts = async (preferredAccountId: number | null) => {
    const seq = ++accountsSeq;
    try {
      await startCore();
      const [directRaw, managedRaw, emailRaw] = await Promise.all([
        (Conversations.directChatAccounts() as Promise<DirectChatAccount[]>).catch(() => [] as DirectChatAccount[]),
        (Accounts.list({ includeDisabled: false }) as Promise<unknown[]>).catch(() => [] as unknown[]),
        (Email.list({ includeDisabled: false }) as Promise<unknown[]>).catch(() => [] as unknown[]),
      ]);
      if (seq !== accountsSeq) return;
      const direct = Array.isArray(directRaw) ? directRaw : [];
      const managed = Array.isArray(managedRaw)
        ? managedRaw.map(normalizeManagedAccount).filter((m): m is ManagedAccount => m !== null)
        : [];
      const emailDirect = Array.isArray(emailRaw)
        ? emailRaw
            .map(normalizeEmailAccountItem)
            .filter((e): e is NonNullable<typeof e> => e !== null)
            .map(emailAccountToDirectChat)
            .filter((d): d is DirectChatAccount => d !== null)
        : [];
      const managedEmailFallback: DirectChatAccount[] = managed
        .filter((m) => normalizeChannel(m.channel) === "email" && m.enabled !== false && m.id > 0)
        .map((m) => ({
          id: m.id,
          channel: "email",
          displayName: m.displayName,
          label: m.label,
          colorTag: m.colorTag,
          isDefault: m.isDefault,
          pausedAt: m.pausedAt,
          connectionStatus: m.pausedAt ? "paused" : m.connectionStatus || "connected",
          status: m.status,
          workerRunning: m.workerRunning,
        }));
      const merged = mergeDirectChatAccounts(direct, managed, [...emailDirect, ...managedEmailFallback]).filter(
        (a) => normalizeChannel(a.channel) === "email",
      );
      emailAccounts.set(merged);
      accountsFailed.set(false);
      if (preferredAccountId !== null && merged.some((a) => a.id === preferredAccountId)) {
        chosenAccountId.set(preferredAccountId);
      } else {
        const picked = pickDefaultDirectAccount(merged);
        chosenAccountId.set(picked?.id ?? null);
      }
    } catch (e) {
      if (seq !== accountsSeq) return;
      accountsFailed.set(true);
      report(e, { retry: () => { void loadEmailAccounts(preferredAccountId); } });
    } finally {
      if (seq === accountsSeq) accountsLoaded.set(true);
    }
  };

  const loadLeadSuggestions = async (searchText: string) => {
    const seq = ++leadsSeq;
    try {
      const page = (await Leads.page({ search: searchText.trim(), sort: "name" }, null, 20)) as {
        items?: ForwardLeadCandidate[];
      } | null;
      if (seq !== leadsSeq) return;
      if (page && Array.isArray(page.items)) {
        leadCandidates.set(page.items);
      }
    } catch {
      // Lead suggestions are optional and non-blocking.
    }
  };

  effect(() => {
    const isOpen = props.open();
    const m = props.message();
    if (!isOpen || !m) {
      lastSessionKey = null;
      if (leadSearchTimer !== null) {
        clearTimeout(leadSearchTimer);
        leadSearchTimer = null;
      }
      return;
    }
    const key = String(m.id);
    if (lastSessionKey === key) return;
    lastSessionKey = key;

    const mMeta = parseEmailMessageMeta(m);
    const baseSubj = mMeta?.subject ?? props.fallbackSubject?.() ?? "";
    to.set("");
    displayName.set("");
    pickedSuggestionEmail.set(null);
    cc.set("");
    subject.set(formatForwardSubject(baseSubj));
    body.set(buildForwardDraftText(m, mMeta));
    removedAttIds.set(new Set());
    error.set(null);
    submitting.set(false);
    accountsLoaded.set(false);
    accountsFailed.set(false);

    const preferredId = typeof m.channelAccountId === "number" && m.channelAccountId > 0 ? m.channelAccountId : null;
    void loadEmailAccounts(preferredId);
    void loadLeadSuggestions("");
  });

  const handleClose = () => {
    if (submitting()) return;
    props.onClose();
  };

  const handleToChange = (v: string) => {
    to.set(v);
    const picked = pickedSuggestionEmail();
    if (picked !== null && v.trim().toLowerCase() !== picked) {
      pickedSuggestionEmail.set(null);
      displayName.set("");
    }
    if (leadSearchTimer !== null) clearTimeout(leadSearchTimer);
    leadSearchTimer = setTimeout(() => {
      leadSearchTimer = null;
      void loadLeadSuggestions(v);
    }, 120);
  };

  const pickSuggestion = (item: EmailRecipientSuggestion) => {
    if (submitting()) return;
    to.set(item.email);
    displayName.set(item.displayName);
    pickedSuggestionEmail.set(item.email.toLowerCase());
    error.set(null);
  };

  const removeAttachment = (attId: number) => {
    if (submitting()) return;
    const next = new Set(removedAttIds());
    next.add(attId);
    removedAttIds.set(next);
  };

  const restoreAllAttachments = () => {
    if (submitting()) return;
    removedAttIds.set(new Set());
  };

  const submitForward = async () => {
    if (submitting()) return;
    const parsed = validateForwardEmailForm({
      account: account(),
      to: to(),
      displayName: displayName(),
      cc: cc(),
      subject: subject(),
      body: body(),
      attachmentIds: selectedAttachments().map((a) => a.id),
    });
    if (!parsed.ok) {
      error.set(parsed.error);
      return;
    }

    error.set(null);
    submitting.set(true);
    try {
      const res = await executeForwardEmail(parsed.value, {
        startDirect: (args) => ConversationNetwork.startDirect(args),
        stageFromAttachment: (conversationId, attachmentId) =>
          ConversationNetwork.stageFromAttachment(conversationId, attachmentId),
        discardStagedAttachment: (stagedAttachmentId) =>
          ConversationNetwork.discardStagedAttachment(stagedAttachmentId),
        sendMessage: (args) => ConversationActions.sendMessage(args),
      });
      notify("Đã chuyển tiếp email sang hội thoại mới.", "success");
      props.onClose();
      props.onForwarded(res.conversationId);
    } catch (e) {
      const f = report(e, { retry: () => { void submitForward(); } });
      error.set(f.message);
    } finally {
      submitting.set(false);
    }
  };

  return (
    <Modal
      testID="forward-email-dialog"
      open={props.open()}
      title="Chuyển tiếp email"
      preventClose={submitting()}
      onClose={handleClose}
      class="m-auto w-[560px] max-w-[94%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        <Scroll class="max-h-[520px]">
          <View class="gap-3 pr-1">
            {/* 1. Sending Email Account */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Gửi từ tài khoản</Text>
              <If when={!accountsLoaded()}>
                <LoadingState rows={1} />
              </If>
              <If when={accountsLoaded() && accountsFailed() && emailAccounts().length === 0}>
                <ErrorState
                  message="Chưa tải được danh sách tài khoản email."
                  onRetry={() => {
                    const m = props.message();
                    const pref = m && typeof m.channelAccountId === "number" && m.channelAccountId > 0 ? m.channelAccountId : null;
                    void loadEmailAccounts(pref);
                  }}
                />
              </If>
              <If when={accountsLoaded() && !accountsFailed() && emailAccounts().length === 0}>
                <Text testID="forward-email-no-account" class="text-xs text-ink-secondary">
                  Chưa có tài khoản Email nào đang bật. Hãy thêm tài khoản Email trong Cài đặt.
                </Text>
              </If>
              <If when={emailAccounts().length > 0}>
                <BaseSelect
                  testID="forward-email-account-select"
                  items={selectItems()}
                  value={chosenAccountId() !== null ? String(chosenAccountId()) : null}
                  disabled={submitting()}
                  accessibilityLabel="Chọn tài khoản email gửi đi"
                  placeholder="Chọn tài khoản email…"
                  onChange={({ value }) => {
                    const id = Number(value);
                    chosenAccountId.set(Number.isInteger(id) && id > 0 ? id : null);
                  }}
                  offset={4}
                  popupClass={reduceMotion() ? POPUP : `${POPUP} transition ${MOTION_FAST}`}
                  popupStyle={{ backdropFilter: BLUR_FLOAT }}
                  popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
                  popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
                  backdropClass="bg-ink/40"
                  listClass="max-h-[240px]"
                  itemClass={POPUP_ITEM}
                  class="w-full"
                  trigger={
                    <View
                      testID="forward-email-account-select-trigger"
                      class={`group h-9 flex-row items-center justify-between gap-2 px-3 cursor-pointer disabled:cursor-default active:bg-control active:border-hairline aria-expanded:border-hairline transition-colors duration-150 ease-out ${FIELD}`}
                    >
                      <If when={account() !== null}>
                        <View class="min-w-0 flex-1 flex-row items-center gap-2">
                          <Icon name="mail" size={14} class="shrink-0 tint-ink-secondary" />
                          <View
                            class={`h-2 w-2 shrink-0 rounded-full ${accountColorSpec(account()?.colorTag).dotClass}`}
                          />
                          <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">
                            {account() ? accountLabel(account()!) : ""}
                          </Text>
                          <If when={selectedAccountStatus() !== null}>
                            <Text
                              class={`shrink-0 text-[11px] font-medium ${
                                selectedAccountStatus()?.kind === "running"
                                  ? "text-success"
                                  : selectedAccountStatus()?.kind === "paused"
                                    ? "text-ink-tertiary"
                                    : "text-warning"
                              }`}
                            >
                              {selectedAccountStatus()?.label ?? ""}
                            </Text>
                          </If>
                        </View>
                      </If>
                      <If when={account() === null}>
                        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink-tertiary">
                          Chọn tài khoản email…
                        </Text>
                      </If>
                      <Icon
                        name="chevron-down"
                        size={15}
                        class="shrink-0 tint-ink-secondary transition-transform duration-150 ease-out group-aria-expanded:rotate-180"
                      />
                    </View>
                  }
                  renderItem={(entry) => {
                    const acc = accountByValue(entry.value);
                    const st = acc ? accountStatus(acc) : null;
                    return (
                      <View
                        testID={`forward-email-account-${entry.value}`}
                        class="flex-row items-center gap-2"
                      >
                        <Icon name="mail" size={14} class="shrink-0 tint-ink-secondary" />
                        <View
                          class={`h-2 w-2 shrink-0 rounded-full ${accountColorSpec(acc?.colorTag).dotClass}`}
                        />
                        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{entry.title}</Text>
                        <If when={acc?.isDefault === true}>
                          <Text class="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                            Mặc định
                          </Text>
                        </If>
                        <If when={st !== null}>
                          <Text
                            class={`shrink-0 text-[11px] font-medium ${
                              st?.kind === "running"
                                ? "text-success"
                                : st?.kind === "paused"
                                  ? "text-ink-tertiary"
                                  : "text-warning"
                            }`}
                          >
                            {st?.label ?? ""}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                />
              </If>
              <If when={selectedAccountStatus() !== null && selectedAccountStatus()?.kind !== "running"}>
                <Text testID="forward-email-account-warning" class="text-xs text-warning">
                  {selectedAccountStatus()?.kind === "paused"
                    ? "Tài khoản này đang tạm dừng: hãy bật Tiếp tục trong Cài đặt để email đi ngay."
                    : "Tài khoản này chưa kết nối: email sẽ vào hàng gửi và đi khi kết nối lại."}
                </Text>
              </If>
            </View>

            {/* 2. Recipient (To) + Quick Suggestions */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Đến (To)</Text>
              <Input
                testID="forward-email-to"
                autoFocus
                value={to()}
                onValue={handleToChange}
                placeholder="Nhập địa chỉ email người nhận (vd: khach@congty.vn)…"
                class={`h-9 px-3 ${FIELD}`}
              />
              <If when={indexedSuggestions().length > 0}>
                <View
                  testID="forward-email-suggestions"
                  class="gap-1 rounded-[8px] border border-edge bg-inset p-1.5"
                >
                  <Text class="px-1.5 text-[11px] font-medium text-ink-tertiary">
                    Gợi ý người nhận
                  </Text>
                  <Scroll class="max-h-[124px]">
                    <View class="gap-0.5">
                      <Each of={indexedSuggestions()} key={(s) => s.email.toLowerCase()}>
                        {(s) => (
                          <BaseButton
                            testID={`forward-email-suggestion-${s().idx}`}
                            accessibilityLabel={s().displayName ? `${s().displayName} ${s().email}` : s().email}
                            disabled={submitting()}
                            onPress={() => pickSuggestion(s())}
                            class="w-full flex-row items-center justify-between gap-2 rounded-[6px] px-2 py-1.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/8"
                          >
                            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                              <Icon
                                name={s().source === "lead" ? "contact" : "mail"}
                                size={13}
                                class="shrink-0 tint-ink-tertiary"
                              />
                              <Text class="min-w-0 flex-1 truncate text-xs text-ink">
                                {s().displayName ? `${s().displayName} <${s().email}>` : s().email}
                              </Text>
                            </View>
                            <Text class="shrink-0 text-[11px] text-ink-tertiary">{s().subtitle}</Text>
                          </BaseButton>
                        )}
                      </Each>
                    </View>
                  </Scroll>
                </View>
              </If>
            </View>

            {/* 3. CC (optional) */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">CC (tùy chọn)</Text>
              <Input
                testID="forward-email-cc"
                value={cc()}
                onValue={(v) => cc.set(v)}
                placeholder="Nhiều email ngăn cách bằng dấu phẩy…"
                class={`h-9 px-3 ${FIELD}`}
              />
            </View>

            {/* 4. Subject */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Tiêu đề</Text>
              <Input
                testID="forward-email-subject"
                value={subject()}
                onValue={(v) => subject.set(v)}
                placeholder="Tiêu đề email"
                class={`h-9 px-3 ${FIELD}`}
              />
            </View>

            {/* 5. Body (editable message + forwarded quote block) */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Nội dung</Text>
              <Textarea
                testID="forward-email-body"
                value={body()}
                onValue={(v) => body.set(v)}
                placeholder="Nhập lời nhắn trước nội dung thư được chuyển tiếp…"
                class="min-h-[150px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline disabled:opacity-50"
              />
            </View>

            {/* 6. Original Attachments (excluding inline CID images) */}
            <If when={allAttachments().length > 0}>
              <View testID="forward-email-attachments" class="gap-1.5">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                    {`Tệp đính kèm gốc (${selectedAttachments().length}/${allAttachments().length})`}
                  </Text>
                  <If when={selectedAttachments().length < allAttachments().length}>
                    <BaseButton
                      testID="forward-email-att-restore"
                      accessibilityLabel="Khôi phục tất cả tệp đính kèm"
                      disabled={submitting()}
                      onPress={restoreAllAttachments}
                      class="rounded-[6px] px-2 py-0.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/8"
                    >
                      <Text class="text-[11px] font-medium text-accent-text">Khôi phục tất cả</Text>
                    </BaseButton>
                  </If>
                </View>

                <If when={selectedAttachments().length === 0}>
                  <Text testID="forward-email-att-empty" class="text-xs text-ink-tertiary">
                    Đã bỏ chọn tất cả tệp đính kèm gốc.
                  </Text>
                </If>

                <If when={selectedAttachments().length > 0}>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={selectedAttachments()} key={(a) => String(a.id)}>
                      {(att) => (
                        <View
                          testID={`forward-email-att-${att().id}`}
                          class="max-w-full flex-row items-center gap-1.5 rounded-[8px] border border-edge bg-inset px-2.5 py-1.5"
                        >
                          <Icon
                            name={att().mediaType === "image" ? "image" : "paperclip"}
                            size={13}
                            class="shrink-0 tint-ink-secondary"
                          />
                          <Text class="max-w-[200px] truncate text-xs text-ink">
                            {att().fileName?.trim() || `Tệp #${att().id}`}
                          </Text>
                          <If when={typeof att().sizeBytes === "number" && (att().sizeBytes ?? 0) > 0}>
                            <Text class="shrink-0 text-[11px] text-ink-tertiary tabular-nums">
                              {formatBytes(att().sizeBytes ?? 0)}
                            </Text>
                          </If>
                          <BaseButton
                            testID={`forward-email-att-remove-${att().id}`}
                            accessibilityLabel={`Bỏ tệp ${att().fileName?.trim() || att().id}`}
                            tooltip={<Tooltip text="Bỏ tệp đính kèm" placement="top" delay={250} />}
                            disabled={submitting()}
                            onPress={() => removeAttachment(att().id)}
                            class="h-5 w-5 shrink-0 items-center justify-center rounded-[5px] cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/8"
                          >
                            <Icon name="x" size={12} class="tint-ink-secondary" />
                          </BaseButton>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </Scroll>

        <If when={error() !== null}>
          <Text testID="forward-email-error" class="text-xs text-danger">
            {error() ?? ""}
          </Text>
        </If>

        <View class="flex-row items-center justify-end gap-2 pt-1">
          <Button
            testID="forward-email-cancel"
            variant="ghost"
            label="Huỷ"
            disabled={submitting()}
            onPress={handleClose}
          />
          <Button
            testID="forward-email-submit"
            variant="primary"
            icon="forward"
            label={submitting() ? "Đang gửi…" : "Gửi chuyển tiếp"}
            disabled={submitting() || emailAccounts().length === 0}
            onPress={() => { void submitForward(); }}
          />
        </View>
      </View>
    </Modal>
  );
}
