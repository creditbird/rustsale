/**
 * RS #732 (Track 3): Settings -> AI Agents -> Push notifications (Webhooks).
 *
 * 100% pure NSH TSX, semantic theme tokens only (0 raw hex), <= 150ms motion respecting `reduceMotion()`,
 * zero per-row signals. Raw `url` and `signingSecret` live only in `WebhookFormModal`'s transient signals
 * and are wiped immediately on modal close, save, or component unmount.
 */
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  accountByIdMap,
  accountFullLabel,
  loadManagedAccounts,
  managedAccounts,
  sortAccountsByChannelGroup,
  type ManagedAccount,
} from "../../stores/accounts";
import { channelSpec, normalizeChannel } from "../../stores/channelRegistry";
import { failure } from "../../stores/core";
import { t } from "../../stores/i18n";
import { notify, report } from "../../stores/toast";
import {
  WEBHOOK_CHANNELS,
  WEBHOOK_DEFAULT_DEBOUNCE_SEC,
  WEBHOOK_DEFAULT_MAX_WAIT_SEC,
  WEBHOOK_MAX_DEBOUNCE_SEC,
  WEBHOOK_MAX_MAX_WAIT_SEC,
  WEBHOOK_MAX_PROJECT_CODE_LEN,
  WEBHOOK_MIN_DEBOUNCE_SEC,
  WEBHOOK_MIN_MAX_WAIT_SEC,
  createWebhook,
  deleteWebhook,
  formatSecondsFromMs,
  formatWebhookDeliveredAt,
  isWebhookUnsupportedError,
  listWebhooks,
  parseConversationIdsCsv,
  parseSecondsField,
  parseSenderExternalIdsCsv,
  testWebhook,
  updateWebhook,
  validateWebhookUrlInput,
  type WebhookChannel,
  type WebhookRecord,
} from "../../stores/webhooksOps";
import {
  Badge,
  Button,
  CARD,
  Checkbox,
  Chip,
  EmptyState,
  ErrorState,
  Icon,
  IconButton,
  Input,
  LoadingState,
  Modal,
  Switch,
} from "../../ui";
import type { BadgeTone } from "../../ui/Badge";

const HEADING = "text-[15px] font-semibold text-ink";
const LABEL = "text-[13px] text-ink-secondary";
const FIELD_LABEL = "text-xs font-medium text-ink-secondary";
const HINT = "text-[12px] text-ink-tertiary";

function ChannelBadgePill(props: { channel: WebhookChannel; testID: string }) {
  const spec = computed(() => channelSpec(props.channel));
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 rounded-full px-2 py-0.5 ${spec().badge.pill}`}
    >
      <Icon name={spec().icon} size={12} class={spec().badge.tint} />
      <Text class={`text-xs font-medium ${spec().badge.text}`}>{spec().label}</Text>
    </View>
  );
}

function AccountBadgePill(props: {
  accountId: number;
  account: ManagedAccount | undefined;
  testID: string;
}) {
  const spec = computed(() => channelSpec(props.account?.channel ?? "other"));
  const label = computed(() =>
    props.account ? accountFullLabel(props.account) : `#${props.accountId}`,
  );
  return (
    <View
      testID={props.testID}
      class={`flex-row items-center gap-1 rounded-full px-2 py-0.5 ${spec().badge.pill}`}
    >
      <Icon name={spec().icon} size={12} class={spec().badge.tint} />
      <Text class={`max-w-[180px] truncate text-xs font-medium ${spec().badge.text}`}>{label()}</Text>
    </View>
  );
}

function statusBadgeTone(w: WebhookRecord): BadgeTone {
  if (w.lastStatus === "ok") return "success";
  if (w.lastStatus === "error") return "danger";
  return "neutral";
}

function statusBadgeLabel(w: WebhookRecord): string {
  if (w.lastStatus === "ok") {
    const code = w.lastHttpCode !== null ? String(w.lastHttpCode) : "200";
    const when = formatWebhookDeliveredAt(w.lastDeliveredAt);
    return when !== "" ? `${t("settings.webhooks.statusOk")} · ${code} · ${when}` : `${t("settings.webhooks.statusOk")} · ${code}`;
  }
  if (w.lastStatus === "error") {
    const detail = w.lastErrorCode ?? (w.lastHttpCode !== null ? `HTTP ${w.lastHttpCode}` : "ERR");
    const fails = w.failureCount > 0 ? ` (${w.failureCount} ${t("settings.webhooks.failuresUnit")})` : "";
    return `${t("settings.webhooks.statusError")} · ${detail}${fails}`;
  }
  return t("settings.webhooks.statusNever");
}

function buildFilterSummary(w: WebhookRecord): string {
  const parts: string[] = [
    w.includeGroups ? t("settings.webhooks.includeGroupsYes") : t("settings.webhooks.directOnly"),
    `${t("settings.webhooks.debounceShort")} ${formatSecondsFromMs(w.debounceMs)}s`,
  ];
  if (w.conversationIds.length > 0) {
    parts.push(`${w.conversationIds.length} ${t("settings.webhooks.convCountUnit")}`);
  }
  if (w.senderExternalIds.length > 0) {
    parts.push(`${w.senderExternalIds.length} ${t("settings.webhooks.senderCountUnit")}`);
  }
  if (w.projectCode !== "") {
    parts.push(`${t("settings.webhooks.projectPrefix")}: ${w.projectCode}`);
  }
  return parts.join(" · ");
}

interface WebhookFormModalProps {
  open: boolean;
  editing: WebhookRecord | null;
  accounts: readonly ManagedAccount[];
  onClose: () => void;
  onSaved: (record: WebhookRecord, isEdit: boolean) => void;
}

function WebhookFormModal(props: WebhookFormModalProps) {
  let disposed = false;
  let wasOpen = false;

  const name = signal("");
  const url = signal("");
  const signingSecret = signal("");
  const clearSecret = signal(false);
  const channels = signal<WebhookChannel[]>([]);
  const accountIds = signal<number[]>([]);
  const ignoreGroups = signal(true);
  const convIds = signal("");
  const senderIds = signal("");
  const debounceSec = signal(String(WEBHOOK_DEFAULT_DEBOUNCE_SEC));
  const maxWaitSec = signal(String(WEBHOOK_DEFAULT_MAX_WAIT_SEC));
  const projectCode = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);

  const wipeSecrets = () => {
    url.set("");
    signingSecret.set("");
    clearSecret.set(false);
  };

  cleanup(() => {
    disposed = true;
    wipeSecrets();
  });

  effect(() => {
    const open = props.open;
    const edit = props.editing;
    if (open && !wasOpen) {
      if (edit !== null) {
        name.set(edit.name);
        url.set("");
        signingSecret.set("");
        clearSecret.set(false);
        channels.set([...edit.channels]);
        accountIds.set([...edit.accountIds]);
        ignoreGroups.set(!edit.includeGroups);
        convIds.set(edit.conversationIds.join(", "));
        senderIds.set(edit.senderExternalIds.join(", "));
        debounceSec.set(formatSecondsFromMs(edit.debounceMs));
        maxWaitSec.set(formatSecondsFromMs(edit.maxWaitMs));
        projectCode.set(edit.projectCode);
        error.set(null);
      } else {
        name.set("");
        url.set("");
        signingSecret.set("");
        clearSecret.set(false);
        channels.set([]);
        accountIds.set([]);
        ignoreGroups.set(true);
        convIds.set("");
        senderIds.set("");
        debounceSec.set(String(WEBHOOK_DEFAULT_DEBOUNCE_SEC));
        maxWaitSec.set(String(WEBHOOK_DEFAULT_MAX_WAIT_SEC));
        projectCode.set("");
        error.set(null);
      }
    } else if (!open && wasOpen) {
      wipeSecrets();
    }
    wasOpen = open;
  });

  const filteredAccounts = computed(() => {
    const selected = channels();
    const list = props.accounts;
    if (selected.length === 0) return list;
    return list.filter((a) => selected.includes(normalizeChannel(a.channel) as WebhookChannel));
  });

  const toggleChannel = (ch: WebhookChannel) => {
    const cur = channels();
    const next = cur.includes(ch) ? cur.filter((c) => c !== ch) : [...cur, ch];
    channels.set(next);
    if (next.length > 0) {
      const allowedIds = new Set(
        props.accounts
          .filter((a) => next.includes(normalizeChannel(a.channel) as WebhookChannel))
          .map((a) => a.id),
      );
      const pruned = accountIds().filter((id) => allowedIds.has(id));
      if (pruned.length !== accountIds().length) accountIds.set(pruned);
    }
  };

  const toggleAccount = (id: number) => {
    const cur = accountIds();
    accountIds.set(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };

  const close = () => {
    if (busy()) return;
    wipeSecrets();
    error.set(null);
    props.onClose();
  };

  const submit = async () => {
    if (busy()) return;
    const edit = props.editing;
    const isEdit = edit !== null;

    const cleanName = name().trim();
    if (cleanName === "") {
      error.set(t("settings.webhooks.errNameRequired"));
      return;
    }

    const urlErr = validateWebhookUrlInput(url(), !isEdit);
    if (urlErr === "required") {
      error.set(t("settings.webhooks.errUrlRequired"));
      return;
    }
    if (urlErr === "whitespace") {
      error.set(t("settings.webhooks.errUrlWhitespace"));
      return;
    }
    if (urlErr === "invalid_scheme") {
      error.set(t("settings.webhooks.errUrlScheme"));
      return;
    }

    const parsedConv = parseConversationIdsCsv(convIds());
    if (!parsedConv.ok) {
      error.set(t("settings.webhooks.errConvIds"));
      return;
    }

    const parsedDebounce = parseSecondsField(
      debounceSec(),
      WEBHOOK_MIN_DEBOUNCE_SEC,
      WEBHOOK_MAX_DEBOUNCE_SEC,
      WEBHOOK_DEFAULT_DEBOUNCE_SEC,
    );
    if (!parsedDebounce.ok) {
      error.set(t("settings.webhooks.errDebounce"));
      return;
    }

    const parsedMaxWait = parseSecondsField(
      maxWaitSec(),
      WEBHOOK_MIN_MAX_WAIT_SEC,
      WEBHOOK_MAX_MAX_WAIT_SEC,
      WEBHOOK_DEFAULT_MAX_WAIT_SEC,
    );
    if (!parsedMaxWait.ok) {
      error.set(t("settings.webhooks.errMaxWait"));
      return;
    }

    const cleanProject = projectCode().trim();
    if (cleanProject.length > WEBHOOK_MAX_PROJECT_CODE_LEN) {
      error.set(t("settings.webhooks.errProjectLen"));
      return;
    }

    const parsedSenders = parseSenderExternalIdsCsv(senderIds());
    const chosenChannels = [...channels()];
    const chosenAccounts = [...accountIds()];
    const includeGroups = !ignoreGroups();
    const rawUrl = url().trim();
    const rawSecret = signingSecret().trim();
    const shouldClearSecret = isEdit && clearSecret();

    busy.set(true);
    error.set(null);
    try {
      const saved = isEdit
        ? await updateWebhook({
            id: edit.id,
            name: cleanName,
            ...(rawUrl !== "" ? { url: rawUrl } : {}),
            ...(shouldClearSecret
              ? { clearSigningSecret: true }
              : rawSecret !== ""
                ? { signingSecret: rawSecret }
                : {}),
            channels: chosenChannels,
            accountIds: chosenAccounts,
            includeGroups,
            conversationIds: parsedConv.ids,
            senderExternalIds: parsedSenders,
            projectCode: cleanProject,
            debounceMs: parsedDebounce.ms,
            maxWaitMs: parsedMaxWait.ms,
          })
        : await createWebhook({
            name: cleanName,
            url: rawUrl,
            ...(rawSecret !== "" ? { signingSecret: rawSecret } : {}),
            enabled: true,
            channels: chosenChannels,
            accountIds: chosenAccounts,
            includeGroups,
            conversationIds: parsedConv.ids,
            senderExternalIds: parsedSenders,
            projectCode: cleanProject,
            debounceMs: parsedDebounce.ms,
            maxWaitMs: parsedMaxWait.ms,
          });
      if (disposed) return;
      wipeSecrets();
      props.onSaved(saved, isEdit);
    } catch (e) {
      if (disposed) return;
      error.set(`${t("settings.webhooks.saveError")} ${failure(e).message}`);
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  return (
    <Modal
      testID="webhook-form-modal"
      open={props.open}
      title={t(props.editing !== null ? "settings.webhooks.modalEditTitle" : "settings.webhooks.modalAddTitle")}
      preventClose={busy()}
      onClose={close}
      class="m-auto h-[640px] max-h-full w-[560px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="min-h-0 flex-1 gap-3">
        <Scroll class="min-h-0 flex-1">
          <View class="gap-3.5 pb-3 pr-1">
            {/* Name */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldName")}</Text>
              <Input
                testID="webhook-input-name"
                value={name()}
                placeholder={t("settings.webhooks.namePlaceholder")}
                autoFocus
                onValue={(v) => { name.set(v); error.set(null); }}
              />
            </View>

            {/* Destination URL */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldUrl")}</Text>
              <If when={props.editing !== null}>
                <View class="rounded-[8px] border border-edge bg-inset px-2.5 py-1.5">
                  <Text testID="webhook-edit-current-url" class="truncate text-xs text-ink-secondary">
                    {`${t("settings.webhooks.urlCurrentLabel")}: ${props.editing?.urlMasked ?? ""}`}
                  </Text>
                </View>
              </If>
              <Input
                testID="webhook-input-url"
                value={url()}
                placeholder={t(
                  props.editing !== null
                    ? "settings.webhooks.urlEditPlaceholder"
                    : "settings.webhooks.urlPlaceholder",
                )}
                onValue={(v) => { url.set(v); error.set(null); }}
              />
              <Text class={HINT}>{t("settings.webhooks.urlHint")}</Text>
            </View>

            {/* Signing secret */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldSecret")}</Text>
              <If when={!(props.editing !== null && clearSecret())}>
                <Input
                  testID="webhook-input-secret"
                  value={signingSecret()}
                  masked
                  placeholder={t(
                    props.editing !== null && props.editing.hasSigningSecret
                      ? "settings.webhooks.secretEditPlaceholder"
                      : "settings.webhooks.secretPlaceholder",
                  )}
                  onValue={(v) => { signingSecret.set(v); error.set(null); }}
                />
              </If>
              <If when={props.editing !== null && props.editing.hasSigningSecret}>
                <Checkbox
                  testID="webhook-clear-secret"
                  label={t("settings.webhooks.clearSecret")}
                  checked={clearSecret()}
                  disabled={busy()}
                  onChange={(on) => {
                    clearSecret.set(on);
                    if (on) signingSecret.set("");
                    error.set(null);
                  }}
                />
              </If>
              <Text class={HINT}>{t("settings.webhooks.secretHint")}</Text>
            </View>

            {/* Channels multi-select */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldChannels")}</Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={WEBHOOK_CHANNELS} key={(ch) => ch}>
                  {(ch) => (
                    <Chip
                      testID={`webhook-chip-ch-${ch()}`}
                      label={channelSpec(ch()).label}
                      selected={channels().includes(ch())}
                      disabled={busy()}
                      onPress={() => toggleChannel(ch())}
                    />
                  )}
                </Each>
              </View>
              <Text class={HINT}>{t("settings.webhooks.channelsHint")}</Text>
            </View>

            {/* Accounts multi-select */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldAccounts")}</Text>
              <If when={filteredAccounts().length === 0}>
                <Text testID="webhook-no-accounts" class={HINT}>{t("settings.webhooks.noAccountsHint")}</Text>
              </If>
              <If when={filteredAccounts().length > 0}>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={filteredAccounts()} key={(a) => String(a.id)}>
                    {(a) => (
                      <Chip
                        testID={`webhook-chip-acc-${a().id}`}
                        label={accountFullLabel(a())}
                        selected={accountIds().includes(a().id)}
                        disabled={busy()}
                        onPress={() => toggleAccount(a().id)}
                      />
                    )}
                  </Each>
                </View>
              </If>
              <Text class={HINT}>{t("settings.webhooks.accountsHint")}</Text>
            </View>

            {/* Ignore group messages */}
            <View class="pt-0.5">
              <Checkbox
                testID="webhook-ignore-groups"
                label={t("settings.webhooks.ignoreGroups")}
                checked={ignoreGroups()}
                disabled={busy()}
                onChange={(on) => ignoreGroups.set(on)}
              />
            </View>

            {/* Optional conversation IDs & sender filters */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldConvIds")}</Text>
              <Input
                testID="webhook-input-conv-ids"
                value={convIds()}
                placeholder={t("settings.webhooks.convIdsPlaceholder")}
                onValue={(v) => { convIds.set(v); error.set(null); }}
              />
            </View>

            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldSenderIds")}</Text>
              <Input
                testID="webhook-input-sender-ids"
                value={senderIds()}
                placeholder={t("settings.webhooks.senderIdsPlaceholder")}
                onValue={(v) => { senderIds.set(v); error.set(null); }}
              />
            </View>

            {/* Debounce & max wait */}
            <View class="flex-row gap-3">
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldDebounce")}</Text>
                <Input
                  testID="webhook-input-debounce"
                  value={debounceSec()}
                  placeholder={String(WEBHOOK_DEFAULT_DEBOUNCE_SEC)}
                  onValue={(v) => { debounceSec.set(v); error.set(null); }}
                />
                <Text class={HINT}>{t("settings.webhooks.debounceHint")}</Text>
              </View>
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldMaxWait")}</Text>
                <Input
                  testID="webhook-input-max-wait"
                  value={maxWaitSec()}
                  placeholder={String(WEBHOOK_DEFAULT_MAX_WAIT_SEC)}
                  onValue={(v) => { maxWaitSec.set(v); error.set(null); }}
                />
                <Text class={HINT}>{t("settings.webhooks.maxWaitHint")}</Text>
              </View>
            </View>

            {/* Project code */}
            <View class="gap-1.5">
              <Text class={FIELD_LABEL}>{t("settings.webhooks.fieldProject")}</Text>
              <Input
                testID="webhook-input-project"
                value={projectCode()}
                placeholder={t("settings.webhooks.projectPlaceholder")}
                onValue={(v) => { projectCode.set(v); error.set(null); }}
              />
            </View>
          </View>
        </Scroll>

        <If when={error() !== null}>
          <Text testID="webhook-form-error" class="shrink-0 text-[13px] text-danger">{error() ?? ""}</Text>
        </If>

        <View class="shrink-0 flex-row justify-end gap-2 border-t border-edge pt-2.5">
          <Button
            testID="webhook-form-cancel"
            variant="ghost"
            label={t("settings.agents.cancel")}
            disabled={busy()}
            onPress={close}
          />
          <Button
            testID="webhook-form-save"
            variant="primary"
            label={
              busy()
                ? t("settings.webhooks.saving")
                : t(props.editing !== null ? "settings.webhooks.save" : "settings.webhooks.create")
            }
            disabled={busy()}
            onPress={() => { void submit(); }}
          />
        </View>
      </View>
    </Modal>
  );
}

export function WebhooksSection(props: { refreshTick?: number }) {
  let disposed = false;
  let loadGen = 0;
  let prevTick = -1;
  let pendingRefreshTimer: ReturnType<typeof setTimeout> | null = null;

  const webhooks = signal<WebhookRecord[] | null>(null);
  const error = signal<string | null>(null);
  const unsupported = signal(false);
  const loading = signal(true);

  const togglingIds = signal<number[]>([]);
  const testingId = signal<number | null>(null);

  const formOpen = signal(false);
  const editing = signal<WebhookRecord | null>(null);

  const deleting = signal<WebhookRecord | null>(null);
  const deleteBusy = signal(false);
  const deleteError = signal<string | null>(null);

  const sortedAccounts = computed(() => sortAccountsByChannelGroup(managedAccounts()));
  const accountMap = computed(() => accountByIdMap(managedAccounts()));

  const clearPendingRefresh = () => {
    if (pendingRefreshTimer !== null) {
      clearTimeout(pendingRefreshTimer);
      pendingRefreshTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    clearPendingRefresh();
  });

  const loadAll = async () => {
    const mine = ++loadGen;
    loading.set(true);
    error.set(null);
    void loadManagedAccounts().catch(() => undefined);
    try {
      const next = await listWebhooks();
      if (disposed || mine !== loadGen) return;
      webhooks.set(next);
      unsupported.set(false);
      error.set(null);
    } catch (e) {
      if (disposed || mine !== loadGen) return;
      if (isWebhookUnsupportedError(e)) {
        unsupported.set(true);
        error.set(null);
        webhooks.set(null);
      } else {
        unsupported.set(false);
        error.set(`${t("settings.webhooks.loadError")} ${failure(e).message}`);
      }
    } finally {
      if (!disposed && mine === loadGen) loading.set(false);
    }
  };

  effect(() => {
    const tick = props.refreshTick ?? 0;
    if (tick === prevTick) return;
    prevTick = tick;
    queueMicrotask(() => {
      if (!disposed) void loadAll();
    });
  });

  const openAdd = () => {
    editing.set(null);
    formOpen.set(true);
  };

  const openEdit = (w: WebhookRecord) => {
    editing.set(w);
    formOpen.set(true);
  };

  const closeForm = () => {
    formOpen.set(false);
    editing.set(null);
  };

  const onFormSaved = (saved: WebhookRecord, isEdit: boolean) => {
    const cur = webhooks() ?? [];
    if (isEdit) {
      webhooks.set(cur.map((x) => (x.id === saved.id ? saved : x)));
      notify(t("settings.webhooks.saved"), "success");
    } else {
      webhooks.set([...cur, saved]);
      notify(t("settings.webhooks.created"), "success");
    }
    closeForm();
    void loadAll();
  };

  const toggleEnabled = async (w: WebhookRecord, nextEnabled: boolean) => {
    if (togglingIds().includes(w.id)) return;
    togglingIds.set([...togglingIds(), w.id]);
    try {
      const updated = await updateWebhook({ id: w.id, enabled: nextEnabled });
      if (disposed) return;
      const cur = webhooks() ?? [];
      webhooks.set(cur.map((x) => (x.id === updated.id ? updated : x)));
    } catch (e) {
      if (disposed) return;
      report(e, {
        say: {
          unavailable: t("settings.webhooks.toggleError"),
          internal: t("settings.webhooks.toggleError"),
        },
      });
    } finally {
      if (!disposed) togglingIds.set(togglingIds().filter((id) => id !== w.id));
    }
  };

  const runTest = async (w: WebhookRecord) => {
    if (testingId() !== null) return;
    testingId.set(w.id);
    try {
      const res = await testWebhook(w.id);
      if (disposed) return;
      if (res.status === "pending" || res.pending === true) {
        notify(t("settings.webhooks.testPending"), "info");
        clearPendingRefresh();
        pendingRefreshTimer = setTimeout(() => {
          pendingRefreshTimer = null;
          if (!disposed) void loadAll();
        }, 2000);
      } else if (res.ok) {
        const code = res.httpCode !== null ? `HTTP ${res.httpCode}` : "OK";
        notify(`${t("settings.webhooks.testOk")} · ${code} (${res.latencyMs}ms)`, "success");
        await loadAll();
      } else {
        const detail = res.errorCode ?? (res.httpCode !== null ? `HTTP ${res.httpCode}` : "ERR");
        notify(`${t("settings.webhooks.testFail")} · ${detail} (${res.latencyMs}ms)`, "danger");
        await loadAll();
      }
    } catch (e) {
      if (disposed) return;
      report(e, {
        say: {
          unavailable: t("settings.webhooks.testError"),
          internal: t("settings.webhooks.testError"),
        },
      });
    } finally {
      if (!disposed) testingId.set(null);
    }
  };

  const closeDelete = () => {
    if (deleteBusy()) return;
    deleting.set(null);
    deleteError.set(null);
  };

  const confirmDelete = async () => {
    const target = deleting();
    if (target === null || deleteBusy()) return;
    deleteBusy.set(true);
    deleteError.set(null);
    try {
      await deleteWebhook(target.id);
      if (disposed) return;
      deleting.set(null);
      webhooks.set((webhooks() ?? []).filter((x) => x.id !== target.id));
      notify(t("settings.webhooks.deleted"), "success");
    } catch (e) {
      if (disposed) return;
      deleteError.set(`${t("settings.webhooks.deleteError")} ${failure(e).message}`);
    } finally {
      if (!disposed) deleteBusy.set(false);
    }
  };

  return (
    <View testID="webhooks-card" class={`gap-3 p-4 ${CARD}`}>
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={HEADING}>{t("settings.webhooks.heading")}</Text>
          <Text class={LABEL}>{t("settings.webhooks.hint")}</Text>
        </View>
        <Button
          testID="webhooks-add-btn"
          size="sm"
          icon="plus"
          label={t("settings.webhooks.add")}
          disabled={unsupported() || webhooks() === null}
          onPress={openAdd}
        />
      </View>

      <If when={unsupported()}>
        <View testID="webhooks-unsupported" class="items-center gap-2 py-2">
          <EmptyState
            icon="circle-alert"
            title={t("settings.webhooks.unsupportedTitle")}
            hint={t("settings.webhooks.unsupportedHint")}
          />
          <Button
            testID="webhooks-unsupported-retry"
            size="sm"
            label={t("settings.agents.recheck")}
            disabled={loading()}
            onPress={() => { void loadAll(); }}
          />
        </View>
      </If>

      <If when={!unsupported() && error() !== null}>
        <ErrorState testID="webhooks-error" message={error() ?? ""} onRetry={() => { void loadAll(); }} />
      </If>

      <If when={!unsupported() && error() === null && webhooks() === null}>
        <LoadingState rows={2} />
      </If>

      <If when={!unsupported() && error() === null && webhooks() !== null && webhooks()!.length === 0}>
        <View testID="webhooks-empty" class="items-center gap-2 py-2">
          <EmptyState
            icon="bell"
            title={t("settings.webhooks.emptyTitle")}
            hint={t("settings.webhooks.emptyHint")}
          />
          <Button
            testID="webhooks-empty-add"
            size="sm"
            variant="primary"
            icon="plus"
            label={t("settings.webhooks.add")}
            onPress={openAdd}
          />
        </View>
      </If>

      <If when={!unsupported() && error() === null && (webhooks()?.length ?? 0) > 0}>
        <View testID="webhooks-list" class="gap-2.5">
          <Each of={webhooks() ?? []} key={(w) => String(w.id)}>
            {(w) => (
              <View
                testID={`webhook-row-${w().id}`}
                class="gap-2 rounded-[10px] border border-edge bg-inset p-3"
              >
                {/* Row header: name + HMAC + status + switch + actions */}
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                    <Text testID={`webhook-name-${w().id}`} class="truncate text-[13px] font-semibold text-ink">
                      {w().name}
                    </Text>
                    <If when={w().hasSigningSecret}>
                      <Badge testID={`webhook-hmac-${w().id}`} tone="accent" label="HMAC" />
                    </If>
                    <Badge
                      testID={`webhook-status-${w().id}`}
                      tone={statusBadgeTone(w())}
                      label={statusBadgeLabel(w())}
                    />
                  </View>

                  <View class="shrink-0 flex-row items-center gap-1">
                    <Switch
                      testID={`webhook-toggle-${w().id}`}
                      checked={w().enabled}
                      disabled={togglingIds().includes(w().id)}
                      accessibilityLabel={`${t("settings.webhooks.toggleLabel")} ${w().name}`}
                      onChange={(next) => { void toggleEnabled(w(), next); }}
                    />
                    <Button
                      testID={`webhook-test-${w().id}`}
                      size="sm"
                      variant="ghost"
                      icon="send"
                      label={t(testingId() === w().id ? "settings.webhooks.testing" : "settings.webhooks.test")}
                      disabled={testingId() !== null}
                      onPress={() => { void runTest(w()); }}
                    />
                    <IconButton
                      testID={`webhook-edit-${w().id}`}
                      icon="pencil"
                      label={t("settings.webhooks.edit")}
                      tooltip={t("settings.webhooks.edit")}
                      onPress={() => openEdit(w())}
                    />
                    <IconButton
                      testID={`webhook-delete-${w().id}`}
                      icon="trash-2"
                      iconClass="tint-danger"
                      label={t("settings.webhooks.delete")}
                      tooltip={t("settings.webhooks.delete")}
                      onPress={() => {
                        deleteError.set(null);
                        deleting.set(w());
                      }}
                    />
                  </View>
                </View>

                {/* Masked URL */}
                <Text testID={`webhook-url-${w().id}`} class="select-text truncate text-[12px] text-ink-tertiary">
                  {w().urlMasked}
                </Text>

                {/* Watched channels & accounts badges */}
                <View testID={`webhook-targets-${w().id}`} class="flex-row flex-wrap items-center gap-1.5">
                  <If when={w().channels.length === 0}>
                    <Badge
                      testID={`webhook-all-channels-${w().id}`}
                      tone="neutral"
                      label={t("settings.webhooks.allChannels")}
                    />
                  </If>
                  <Each of={w().channels} key={(ch) => ch}>
                    {(ch) => (
                      <ChannelBadgePill
                        channel={ch()}
                        testID={`webhook-ch-${w().id}-${ch()}`}
                      />
                    )}
                  </Each>

                  <If when={w().accountIds.length === 0}>
                    <Badge
                      testID={`webhook-all-accounts-${w().id}`}
                      tone="neutral"
                      label={t("settings.webhooks.allAccounts")}
                    />
                  </If>
                  <Each of={w().accountIds} key={(aid) => String(aid)}>
                    {(aid) => (
                      <AccountBadgePill
                        accountId={aid()}
                        account={accountMap().get(aid())}
                        testID={`webhook-acc-${w().id}-${aid()}`}
                      />
                    )}
                  </Each>
                </View>

                {/* Filter summary */}
                <Text testID={`webhook-summary-${w().id}`} class="text-[12px] text-ink-secondary">
                  {buildFilterSummary(w())}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <WebhookFormModal
        open={formOpen()}
        editing={editing()}
        accounts={sortedAccounts()}
        onClose={closeForm}
        onSaved={onFormSaved}
      />

      <Modal
        testID="webhook-delete-modal"
        open={deleting() !== null}
        title={t("settings.webhooks.deleteTitle")}
        preventClose={deleteBusy()}
        onClose={closeDelete}
      >
        <View class="gap-3">
          <Text testID="webhook-delete-name" class="text-[13px] font-medium text-ink">
            {deleting()?.name ?? ""}
          </Text>
          <Text class={LABEL}>{t("settings.webhooks.deleteBody")}</Text>
          <If when={deleteError() !== null}>
            <Text testID="webhook-delete-error" class="text-[13px] text-danger">{deleteError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button
              testID="webhook-delete-cancel"
              label={t("settings.agents.cancel")}
              autoFocus
              disabled={deleteBusy()}
              onPress={closeDelete}
            />
            <Button
              testID="webhook-delete-confirm"
              variant="destructive"
              label={t("settings.webhooks.delete")}
              disabled={deleteBusy()}
              onPress={() => { void confirmDelete(); }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}
