import { computed, effect, reduceMotion, signal, Text, View } from "nsh";
import { Select as BaseSelect } from "nsh/base";
import { Accounts, Conversations, ConversationNetwork, Email } from "../stores/coreBridge";
import { emailAccountToDirectChat, normalizeEmailAccountItem } from "../stores/emailAccounts";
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
} from "../ui";
import { accountLabel, parseDirectChat, type DirectChatAccount } from "../stores/inboxFilter";
import {
  accountColorSpec,
  deriveAccountVisualStatus,
  normalizeManagedAccount,
  pickDefaultDirectAccount,
  sortAccountsByChannelGroup,
  type ManagedAccount,
} from "../stores/accounts";
import { channelLabel, channelSpec, normalizeChannel } from "../stores/channelRegistry";
import { startCore } from "../stores/core";
import { notify, report } from "../stores/toast";

export interface NewChatDialogProps {
  open: boolean;
  onClose: () => void;
  /** The chat was opened and its first message queued; the id is the conversation to show. */
  onStarted: (conversationId: number) => void;
}

/** Merges `Conversations.directChatAccounts`, `Accounts.list`, and enabled `Email.list` accounts (grouped & deduplicated by id). */
export function mergeDirectChatAccounts(
  directRows: readonly DirectChatAccount[],
  managedRows: readonly ManagedAccount[],
  emailRows: readonly DirectChatAccount[] = [],
): DirectChatAccount[] {
  const byId = new Map<number, ManagedAccount>();
  for (const m of managedRows) byId.set(m.id, m);
  const seenIds = new Set<number>();
  const combined: DirectChatAccount[] = [];
  for (const d of directRows) {
    if (seenIds.has(d.id)) continue;
    seenIds.add(d.id);
    combined.push(d);
  }
  for (const e of emailRows) {
    if (seenIds.has(e.id)) continue;
    seenIds.add(e.id);
    combined.push(e);
  }
  const merged: DirectChatAccount[] = combined.map((d) => {
    const m = byId.get(d.id);
    if (!m) return d;
    return {
      ...d,
      displayName: d.displayName ?? m.displayName,
      label: d.label ?? m.label,
      colorTag: d.colorTag ?? m.colorTag,
      isDefault: d.isDefault ?? m.isDefault,
      pausedAt: d.pausedAt ?? m.pausedAt,
      status: d.status ?? m.status,
      workerRunning: d.workerRunning ?? m.workerRunning,
      connectionStatus: m.pausedAt ? "paused" : d.connectionStatus || m.connectionStatus,
    };
  });
  return sortAccountsByChannelGroup(
    merged.map((a) => ({
      ...a,
      isDefault: a.isDefault === true,
      label: a.label ?? null,
      displayName: a.displayName ?? "",
    })),
  );
}

/**
 * "Tin nhắn mới" (RS #570): grouped `<Select>` by platform (semantic color dot + Đang chạy / Tạm dừng / Chưa kết nối),
 * defaults to `isDefault === true` online account, 0 `ring-focus` on Select/Inputs.
 */
export function NewChatDialog(props: NewChatDialogProps) {
  const accounts = signal<DirectChatAccount[]>([]);
  const loaded = signal(false);
  const failed = signal(false);
  const chosen = signal<number | null>(null);
  const target = signal("");
  const name = signal("");
  const emailSubject = signal("");
  const emailCc = signal("");
  const message = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);

  const account = (): DirectChatAccount | null => accounts().find((a) => a.id === chosen()) ?? null;
  const isEmailAccount = (): boolean => normalizeChannel(account()?.channel) === "email";

  const accountStatus = (a: DirectChatAccount) =>
    deriveAccountVisualStatus({
      channel: a.channel,
      status: a.status ?? (a.pausedAt ? "paused" : a.connectionStatus === "connected" || a.connectionStatus === "synced" ? "running" : "stopped"),
      connectionStatus: a.connectionStatus,
      workerRunning: a.workerRunning ?? (a.connectionStatus === "connected" || a.connectionStatus === "synced"),
      pausedAt: a.pausedAt ?? null,
    });

  const isOfflineOrPaused = (a: DirectChatAccount | null): boolean => {
    if (!a) return false;
    const st = accountStatus(a);
    return st.kind !== "running";
  };

  const selectItems = computed(() =>
    accounts().map((a) => ({
      value: String(a.id),
      title: accountLabel(a),
      group: channelLabel(a.channel),
    })),
  );

  const accountByValue = (val: string): DirectChatAccount | undefined =>
    accounts().find((a) => String(a.id) === val);

  const load = async () => {
    try {
      await startCore();
      const [directRaw, managedRaw, emailRaw] = await Promise.all([
        Conversations.directChatAccounts() as Promise<DirectChatAccount[]>,
        (Accounts.list({ includeDisabled: false }) as Promise<unknown[]>).catch(() => [] as unknown[]),
        (Email.list({ includeDisabled: false }) as Promise<unknown[]>).catch(() => [] as unknown[]),
      ]);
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
      const list = mergeDirectChatAccounts(direct, managed, emailDirect);
      accounts.set(list);
      failed.set(false);
      // Keep an existing valid choice on reopen; otherwise auto-pick `isDefault === true` online account.
      const prev = chosen();
      if (prev === null || !list.some((a) => a.id === prev)) {
        const picked = pickDefaultDirectAccount(list);
        chosen.set(picked?.id ?? null);
      }
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    } finally {
      loaded.set(true);
    }
  };

  effect(() => {
    if (!props.open) return;
    loaded.set(false);
    void load();
  });

  const submit = async () => {
    if (busy()) return;
    const parsed = parseDirectChat(
      account(),
      target(),
      name(),
      message(),
      isEmailAccount() ? { subject: emailSubject(), cc: emailCc() } : undefined,
    );
    if (!parsed.ok) {
      error.set(parsed.error);
      return;
    }
    error.set(null);
    busy.set(true);
    try {
      const first = (await ConversationNetwork.startDirect(parsed.value)) as { conversationId: number };
      target.set("");
      name.set("");
      emailSubject.set("");
      emailCc.set("");
      message.set("");
      notify(
        isEmailAccount()
          ? "Đã tạo luồng email mới và xếp hàng gửi."
          : "Đã mở cuộc trò chuyện. Tin đầu tiên sẽ gửi khi tài khoản kết nối.",
        "success",
      );
      props.onStarted(first.conversationId);
    } catch (e) {
      report(e, { retry: () => { void submit(); } });
    } finally {
      busy.set(false);
    }
  };

  return (
    <Modal testID="new-chat-modal" open={props.open} title="Tin nhắn mới" onClose={props.onClose}>
      <View class="gap-3">
        <If when={!loaded()}><LoadingState rows={2} /></If>
        <If when={loaded() && failed() && accounts().length === 0}>
          <ErrorState message="Chưa tải được danh sách tài khoản nhắn tin." onRetry={() => { void load(); }} />
        </If>
        <If when={loaded() && !failed() && accounts().length === 0}>
          <Text testID="newchat-no-account" class="text-[13px] text-ink-secondary">
            Chưa có tài khoản Zalo, WhatsApp, Telegram hoặc Email nào. Thêm tài khoản ở Cài đặt rồi quay lại.
          </Text>
        </If>
        <If when={accounts().length > 0}>
          <View class="gap-3">
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Gửi từ tài khoản</Text>
              <BaseSelect
                testID="newchat-account-select"
                items={selectItems()}
                value={chosen() !== null ? String(chosen()) : null}
                accessibilityLabel="Chọn tài khoản gửi tin"
                placeholder="Chọn tài khoản…"
                onChange={({ value }) => {
                  const id = Number(value);
                  chosen.set(Number.isInteger(id) && id > 0 ? id : null);
                }}
                offset={4}
                popupClass={reduceMotion() ? POPUP : `${POPUP} transition ${MOTION_FAST}`}
                popupStyle={{ backdropFilter: BLUR_FLOAT }}
                popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
                popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
                backdropClass="bg-ink/40"
                listClass="max-h-[280px]"
                groupClass="px-2.5 pb-1 pt-2"
                itemClass={POPUP_ITEM}
                class="w-full"
                trigger={
                  <View
                    testID="newchat-account-select-trigger"
                    class={`group h-9 flex-row items-center justify-between gap-2 px-3 cursor-pointer disabled:cursor-default active:bg-control active:border-hairline aria-expanded:border-hairline transition-colors duration-150 ease-out ${FIELD}`}
                  >
                    <If when={account() !== null}>
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Icon
                          name={channelSpec(account()?.channel).icon}
                          size={14}
                          class="shrink-0 tint-ink-secondary"
                        />
                        <View
                          class={`h-2 w-2 shrink-0 rounded-full ${accountColorSpec(account()?.colorTag).dotClass}`}
                        />
                        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">
                          {account() ? accountLabel(account()!) : ""}
                        </Text>
                        <Text
                          class={`shrink-0 text-[11px] font-medium ${
                            account() && accountStatus(account()!).kind === "running"
                              ? "text-success"
                              : account() && accountStatus(account()!).kind === "paused"
                                ? "text-ink-tertiary"
                                : "text-warning"
                          }`}
                        >
                          {account() ? accountStatus(account()!).label : ""}
                        </Text>
                      </View>
                    </If>
                    <If when={account() === null}>
                      <Text class="min-w-0 flex-1 truncate text-[13px] text-ink-tertiary">Chọn tài khoản…</Text>
                    </If>
                    <Icon
                      name="chevron-down"
                      size={15}
                      class="shrink-0 tint-ink-secondary transition-transform duration-150 ease-out group-aria-expanded:rotate-180"
                    />
                  </View>
                }
                renderGroup={(g) => (
                  <Text class="text-[11px] font-semibold text-ink-tertiary">{g.title}</Text>
                )}
                renderItem={(entry) => {
                  const acc = accountByValue(entry.value);
                  const st = acc ? accountStatus(acc) : null;
                  const ch = acc ? normalizeChannel(acc.channel) : "other";
                  return (
                    <View
                      testID={`newchat-account-${entry.value}`}
                      class="flex-row items-center gap-2"
                    >
                      <Icon name={channelSpec(ch).icon} size={14} class="shrink-0 tint-ink-secondary" />
                      <View class={`h-2 w-2 shrink-0 rounded-full ${accountColorSpec(acc?.colorTag).dotClass}`} />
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
              <If when={isOfflineOrPaused(account())}>
                <Text testID="newchat-offline" class="text-xs text-ink-secondary">
                  {account() && accountStatus(account()!).kind === "paused"
                    ? "Tài khoản này đang tạm dừng: hãy bật Tiếp tục trong Cài đặt để tin đi ngay."
                    : "Tài khoản này chưa kết nối: tin nằm trong hàng gửi và đi khi kết nối lại."}
                </Text>
              </If>
            </View>
            <Input
              testID="newchat-target"
              autoFocus
              value={target()}
              onValue={(v) => target.set(v)}
              placeholder={isEmailAccount() ? "Địa chỉ Email người nhận (vd: khach@congty.com)" : "Số điện thoại hoặc mã người nhận"}
            />
            <Input testID="newchat-name" value={name()} onValue={(v) => name.set(v)} placeholder="Tên hiển thị (không bắt buộc)" />
            <If when={isEmailAccount()}>
              <Input
                testID="newchat-email-subject"
                value={emailSubject()}
                onValue={(v) => emailSubject.set(v)}
                placeholder="Tiêu đề email (Subject)"
              />
              <Input
                testID="newchat-email-cc"
                value={emailCc()}
                onValue={(v) => emailCc.set(v)}
                placeholder="CC (không bắt buộc, nhiều email ngăn bằng dấu phẩy)"
              />
            </If>
            <Input
              testID="newchat-message"
              multiline
              value={message()}
              onValue={(v) => message.set(v)}
              placeholder={isEmailAccount() ? "Nội dung email…" : "Tin nhắn đầu tiên"}
              class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
            />
          </View>
        </If>
        <If when={error() !== null}><Text testID="newchat-error" class="text-[13px] text-danger">{error() ?? ""}</Text></If>
        <View class="flex-row justify-end gap-2">
          <Button testID="newchat-cancel" variant="ghost" label="Huỷ" onPress={props.onClose} />
          <Button testID="newchat-send" variant="primary" label={busy() ? "Đang mở…" : "Gửi"} disabled={busy() || accounts().length === 0} onPress={() => { void submit(); }} />
        </View>
      </View>
    </Modal>
  );
}
