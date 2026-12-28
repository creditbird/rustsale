/**
 * RS #600: Settings -> "AI Agents": connection status, one-press activation, local API tokens and per-platform
 * configuration, all over the desktop daemon's `agent.*` RPC (`stores/agentOps.ts`).
 *
 * The raw token of a new API key lives only in `CreateTokenDialog`'s signal while its dialog is open: closing the
 * dialog (or leaving the tab) drops it, and it is never logged, stored or put in a toast.
 */
import { cleanup, Clipboard, computed, signal, Text, View } from "nsh";
import {
  AGENT_GUIDES,
  AGENT_PRESETS,
  DEFAULT_AGENT_PRESET,
  agentConfigText,
  createAgentToken,
  isAgentStepOk,
  isAgentUnsupportedError,
  listAgentTokens,
  loadAgentStatus,
  revokeAgentToken,
  setupAgents,
  type AgentGuideClient,
  type AgentNewToken,
  type AgentPreset,
  type AgentSetupResult,
  type AgentStatus,
  type AgentToken,
} from "../../stores/agentOps";
import { agentErrorText, agentReason } from "../../stores/agentReason";
import { failure } from "../../stores/core";
import { t, type I18nKey } from "../../stores/i18n";
import { notify, report } from "../../stores/toast";
import {
  Badge,
  Button,
  CARD,
  Checkbox,
  Chip,
  EmptyState,
  ErrorState,
  Icon,
  Input,
  LoadingState,
  Modal,
} from "../../ui";
import { WebhooksSection } from "./WebhooksSection";

const PRESET_LABEL: Record<AgentPreset, I18nKey> = {
  readonly: "settings.agents.preset.readonly",
  crm: "settings.agents.preset.crm",
  full: "settings.agents.preset.full",
};

const PRESET_HINT: Record<AgentPreset, I18nKey> = {
  readonly: "settings.agents.presetHint.readonly",
  crm: "settings.agents.presetHint.crm",
  full: "settings.agents.presetHint.full",
};

const HEADING = "text-[15px] font-semibold text-ink";
const LABEL = "text-[13px] text-ink-secondary";
const VALUE = "min-w-0 flex-1 truncate text-right text-[13px] text-ink";

async function copyToClipboard(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    notify(t("settings.agents.copied"), "success");
  } catch {
    notify(t("settings.agents.copyFailed"), "danger");
  }
}

/** Preset chips with one line saying what the chosen one may do; "full" also warns that it can send messages. */
function PresetPicker(props: { value: AgentPreset; onValue: (p: AgentPreset) => void; testID: string }) {
  return (
    <View class="gap-2">
      <View class="flex-row flex-wrap gap-2">
        <Each of={AGENT_PRESETS} key={(p) => p}>
          {(p) => (
            <Chip
              testID={`${props.testID}-${p()}`}
              label={t(PRESET_LABEL[p()])}
              selected={props.value === p()}
              onPress={() => props.onValue(p())}
            />
          )}
        </Each>
      </View>
      <Text testID={`${props.testID}-hint`} class={LABEL}>{t(PRESET_HINT[props.value])}</Text>
      <If when={props.value === "full"}>
        <View testID={`${props.testID}-warning`} class="flex-row items-start gap-2 rounded-[8px] bg-danger/15 p-3">
          <Icon name="triangle-alert" size={16} class="tint-danger" />
          <Text class="min-w-0 flex-1 text-[13px] text-danger">{t("settings.agents.fullWarning")}</Text>
        </View>
      </If>
    </View>
  );
}

function StatusRow(props: { label: string; value: string; testID: string }) {
  return (
    <View class="flex-row items-center justify-between gap-3">
      <Text class={LABEL}>{props.label}</Text>
      <Text testID={props.testID} class={`select-text ${VALUE}`}>{props.value}</Text>
    </View>
  );
}

function StatusCard(props: { status: AgentStatus; onRefresh: () => void; busy: boolean }) {
  const tokenKey = (): I18nKey =>
    !props.status.token.present
      ? "settings.agents.tokenMissing"
      : props.status.token.disabled ? "settings.agents.tokenDisabled" : "settings.agents.tokenReady";
  const tokenDetail = () => {
    const tk = props.status.token;
    if (!tk.present) return "";
    return [tk.client, tk.scopes.join(", ")].filter((x) => x !== "").join(" · ");
  };
  return (
    <View testID="agents-status-card" class={`gap-3 p-4 ${CARD}`}>
      <View class="flex-row items-center justify-between gap-3">
        <Text class={HEADING}>{t("settings.agents.statusHeading")}</Text>
        <Button testID="agents-refresh" size="sm" variant="ghost" icon="refresh-cw" label={t("settings.agents.recheck")}
          disabled={props.busy} onPress={props.onRefresh} />
      </View>
      <View class="flex-row items-center justify-between gap-3">
        <Text class={LABEL}>{`${t("settings.agents.daemon")} 127.0.0.1:${props.status.daemon.port}`}</Text>
        <Badge testID="agents-daemon"
          tone={props.status.daemon.reachable ? "success" : "danger"}
          label={t(props.status.daemon.reachable ? "settings.agents.reachable" : "settings.agents.unreachable")} />
      </View>
      <StatusRow testID="agents-endpoint-mcp" label="MCP (/mcp)" value={props.status.endpoints.mcp} />
      <StatusRow testID="agents-endpoint-skill" label="Skill (/skill.md)" value={props.status.endpoints.skill} />
      <StatusRow testID="agents-endpoint-llms" label="LLMs (/llms.txt)" value={props.status.endpoints.llms} />
      <StatusRow testID="agents-skill-path" label={t("settings.agents.skillPath")} value={props.status.skill.path} />
      <View class="flex-row items-center justify-between gap-3">
        <Text class={LABEL}>{t("settings.agents.tokenState")}</Text>
        <Badge testID="agents-cli-token"
          tone={!props.status.token.present ? "neutral" : props.status.token.disabled ? "warning" : "success"}
          label={t(tokenKey())} />
      </View>
      <If when={tokenDetail() !== ""}>
        <Text testID="agents-cli-token-detail" class="text-right text-[12px] text-ink-tertiary">{tokenDetail()}</Text>
      </If>
    </View>
  );
}

type SetupOutcome = "done" | "partial" | "failed";

const OUTCOME_TITLE: Record<SetupOutcome, I18nKey> = {
  done: "settings.agents.activated",
  partial: "settings.agents.partial",
  failed: "settings.agents.activateFailed",
};

const OUTCOME_BOX: Record<SetupOutcome, string> = {
  done: "bg-success/15",
  partial: "bg-warning/15",
  failed: "bg-danger/15",
};

const OUTCOME_TEXT: Record<SetupOutcome, string> = {
  done: "text-success",
  partial: "text-warning",
  failed: "text-danger",
};

/** What happened to each app and skill folder. "Activated" only when every requested step is in place. */
function SetupResult(props: { result: AgentSetupResult & { wantedSkills: boolean }; clients: AgentStatus["clients"] }) {
  const skillMissing = () => props.result.wantedSkills && props.result.skills.length === 0;
  const outcome = computed((): SetupOutcome => {
    const steps = [...props.result.mcp, ...props.result.skills];
    const good = steps.filter((x) => isAgentStepOk(x.action)).length;
    if (props.result.ok && good === steps.length && !skillMissing()) return "done";
    return good > 0 ? "partial" : "failed";
  });
  const label = (id: string) =>
    id === "agents" || id === "agents-rsale-cli" ? t("settings.agents.sharedSkills") : props.clients.find((c) => c.id === id)?.label ?? id;
  const tone = (action: string) => (isAgentStepOk(action) ? "text-ink" : "text-danger");

  return (
    <View testID="agents-setup-result" class={`gap-1 rounded-[8px] p-3 ${OUTCOME_BOX[outcome()]}`}>
      <Text testID="agents-result-title" class={`text-[13px] font-medium ${OUTCOME_TEXT[outcome()]}`}>
        {t(OUTCOME_TITLE[outcome()])}
      </Text>
      <If when={props.result.scopes.length > 0}>
        <Text testID="agents-result-scopes" class="text-[13px] text-ink">{`${t("settings.agents.scopes")}: ${props.result.scopes.join(", ")}`}</Text>
      </If>
      <Each of={props.result.mcp} key={(m) => m.client}>
        {(m) => (
          <View class="gap-1">
            <Text testID={`agents-result-mcp-${m().client}`} class={`select-text text-[13px] ${tone(m().action)}`}>
              {[
                `${label(m().client)}: ${agentReason(m().action)}`,
                isAgentStepOk(m().action) ? "" : m().config,
                m().backup !== "" ? `${t("settings.agents.resultBackup")}: ${m().backup}` : "",
              ].filter((x) => x !== "").join(" · ")}
            </Text>
            <If when={m().paste !== ""}>
              <View class="flex-row">
                <Button testID={`agents-result-paste-${m().client}`} size="sm" icon="copy"
                  label={t("settings.agents.copyPaste")} onPress={() => { void copyToClipboard(m().paste); }} />
              </View>
            </If>
          </View>
        )}
      </Each>
      <Each of={props.result.skills} key={(k) => `${k.id}:${k.path}`}>
        {(k) => (
          <Text testID={`agents-result-skill-${k().id}`} class={`select-text text-[13px] ${tone(k().action)}`}>
            {`${t("settings.agents.skillRow")} · ${label(k().id)}: ${agentReason(k().action)}${isAgentStepOk(k().action) ? "" : ` · ${k().path}`}`}
          </Text>
        )}
      </Each>
      <If when={skillMissing()}>
        <Text testID="agents-result-noskill" class="text-[13px] text-danger">{t("settings.agents.noSkill")}</Text>
      </If>
    </View>
  );
}

function ActivationCard(props: { status: AgentStatus; onDone: () => void }) {
  let disposed = false;
  cleanup(() => { disposed = true; });

  const preset = signal<AgentPreset>(DEFAULT_AGENT_PRESET);
  // Detected apps start ticked; only the ones the person unticked are remembered, so a re-check keeps the choice.
  const unticked = signal<string[]>([]);
  const installSkills = signal(true);
  const registerMcp = signal(true);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const result = signal<(AgentSetupResult & { wantedSkills: boolean }) | null>(null);

  const detected = computed(() => props.status.clients.filter((c) => c.detected));
  const chosen = computed(() => detected().map((c) => c.id).filter((id) => !unticked().includes(id)));
  const canActivate = () => !busy() && chosen().length > 0 && (installSkills() || registerMcp());

  const toggle = (id: string, on: boolean) => {
    const rest = unticked().filter((x) => x !== id);
    unticked.set(on ? rest : [...rest, id]);
  };

  const activate = async () => {
    if (!canActivate()) return;
    busy.set(true);
    error.set(null);
    result.set(null);
    const wantedSkills = installSkills();
    try {
      const res = await setupAgents({
        preset: preset(),
        clients: chosen(),
        installSkills: wantedSkills,
        registerMcp: registerMcp(),
      });
      if (disposed) return;
      // A refused app still comes with every app's result: show them all, not one generic sentence.
      result.set({ ...res, wantedSkills });
      props.onDone();
    } catch (e) {
      if (disposed) return;
      error.set(agentErrorText(e, t("settings.agents.activateFailed")));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  return (
    <View testID="agents-activation-card" class={`gap-3 p-4 ${CARD}`}>
      <Text class={HEADING}>{t("settings.agents.activateHeading")}</Text>
      <Text class={LABEL}>{t("settings.agents.activateHint")}</Text>
      <PresetPicker testID="agents-preset" value={preset()} onValue={(p) => preset.set(p)} />
      <Text class="text-[13px] font-medium text-ink">{t("settings.agents.clientsLabel")}</Text>
      <If when={detected().length === 0}>
        <Text testID="agents-no-clients" class={LABEL}>{t("settings.agents.noClients")}</Text>
      </If>
      <View class="gap-1">
        <Each of={detected()} key={(c) => c.id}>
          {(c) => (
            <View class="flex-row items-center justify-between gap-2">
              <Checkbox
                testID={`agents-client-${c().id}`}
                label={c().label}
                checked={!unticked().includes(c().id)}
                disabled={busy()}
                onChange={(on) => toggle(c().id, on)}
              />
              <Text testID={`agents-client-state-${c().id}`} class="text-[12px] text-ink-tertiary">
                {[
                  c().registered ? t("settings.agents.registered") : "",
                  c().skillInstalled ? t("settings.agents.skillInstalled") : "",
                ].filter((x) => x !== "").join(" · ")}
              </Text>
            </View>
          )}
        </Each>
      </View>
      <View class="gap-1 border-t border-edge pt-3">
        <Checkbox testID="agents-install-skills" label={t("settings.agents.installSkills")} checked={installSkills()}
          disabled={busy()} onChange={(on) => installSkills.set(on)} />
        <Checkbox testID="agents-register-mcp" label={t("settings.agents.registerMcp")} checked={registerMcp()}
          disabled={busy()} onChange={(on) => registerMcp.set(on)} />
      </View>
      <If when={error() !== null}>
        <Text testID="agents-setup-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
      </If>
      <If when={result()}>
        {(res) => <SetupResult result={res()} clients={props.status.clients} />}
      </If>
      <View class="flex-row justify-end">
        <Button testID="agents-activate" variant="primary"
          label={t(busy() ? "settings.agents.activating" : "settings.agents.activate")}
          disabled={!canActivate()} onPress={() => { void activate(); }} />
      </View>
    </View>
  );
}

/** Name + preset, then the raw token exactly once. The dialog cannot be dismissed by accident while it shows. */
function CreateTokenDialog(props: { open: boolean; taken: string[]; onClose: () => void; onCreated: () => void }) {
  let disposed = false;
  const name = signal("");
  const preset = signal<AgentPreset>(DEFAULT_AGENT_PRESET);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const created = signal<AgentNewToken | null>(null);
  cleanup(() => {
    disposed = true;
    created.set(null);
  });

  const close = () => {
    if (busy()) return;
    created.set(null);
    name.set("");
    preset.set(DEFAULT_AGENT_PRESET);
    error.set(null);
    props.onClose();
  };

  const create = async () => {
    const wanted = name().trim();
    if (wanted === "" || busy()) return;
    if (props.taken.includes(wanted)) {
      error.set(t("settings.agents.nameTaken"));
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      const res = await createAgentToken(wanted, preset());
      if (disposed) return;
      created.set(res);
      props.onCreated();
    } catch (e) {
      if (disposed) return;
      error.set(agentErrorText(e, failure(e).message));
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  return (
    <Modal
      testID="agents-token-dialog"
      open={props.open}
      title={t(created() ? "settings.agents.revealTitle" : "settings.agents.tokenNew")}
      preventClose={busy() || created() !== null}
      onClose={close}
    >
      <If when={created() === null}>
        <View class="gap-3">
          <Input testID="agents-token-name" value={name()} placeholder={t("settings.agents.namePlaceholder")} autoFocus
            onValue={(v) => { name.set(v); error.set(null); }} onSubmit={() => { void create(); }} />
          <PresetPicker testID="agents-token-preset" value={preset()} onValue={(p) => preset.set(p)} />
          <If when={error() !== null}>
            <Text testID="agents-token-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button testID="agents-token-cancel" label={t("settings.agents.cancel")} disabled={busy()} onPress={close} />
            <Button testID="agents-token-create" variant="primary" label={t("settings.agents.create")}
              disabled={busy() || name().trim() === ""} onPress={() => { void create(); }} />
          </View>
        </View>
      </If>
      <If when={created()}>
        {(tk) => (
          <View class="gap-3">
            <Text testID="agents-token-once" class="text-[13px] text-warning">{t("settings.agents.revealOnce")}</Text>
            <View class="rounded-[8px] border border-edge bg-app p-3">
              <Text testID="agents-token-value" class="select-text text-[13px] text-ink">{tk().token}</Text>
            </View>
            <View class="flex-row justify-end gap-2">
              <Button testID="agents-token-copy" variant="primary" icon="copy" label={t("settings.agents.copy")}
                onPress={() => { void copyToClipboard(tk().token); }} />
              <Button testID="agents-token-done" label={t("settings.agents.done")} onPress={close} />
            </View>
          </View>
        )}
      </If>
    </Modal>
  );
}

function TokensCard(props: {
  tokens: AgentToken[] | null;
  error: string | null;
  onReload: () => void;
  /** After a create only the list is read again: the dialog holding the new token stays untouched. */
  onReloadTokens: () => void;
}) {
  let disposed = false;
  cleanup(() => { disposed = true; });

  const createOpen = signal(false);
  const revoking = signal<string | null>(null);
  const revokeBusy = signal(false);
  const revokeError = signal<string | null>(null);

  const closeRevoke = () => {
    if (revokeBusy()) return;
    revoking.set(null);
    revokeError.set(null);
  };

  const revoke = async () => {
    const name = revoking();
    if (name === null || revokeBusy()) return;
    revokeBusy.set(true);
    revokeError.set(null);
    try {
      await revokeAgentToken(name);
      if (disposed) return;
      revoking.set(null);
      notify(t("settings.agents.revoked"), "success");
      props.onReload();
    } catch (e) {
      if (disposed) return;
      revokeError.set(agentErrorText(e, failure(e).message));
    } finally {
      if (!disposed) revokeBusy.set(false);
    }
  };

  return (
    <View testID="agents-tokens-card" class={`gap-3 p-4 ${CARD}`}>
      <View class="flex-row items-center justify-between gap-3">
        <Text class={HEADING}>{t("settings.agents.tokensHeading")}</Text>
        <Button testID="agents-token-new" size="sm" icon="plus" label={t("settings.agents.tokenNew")}
          disabled={props.tokens === null} onPress={() => createOpen.set(true)} />
      </View>
      <If when={props.error !== null}>
        <ErrorState testID="agents-tokens-error" message={props.error ?? ""} onRetry={props.onReload} />
      </If>
      <If when={props.error === null && props.tokens === null}>
        <LoadingState rows={2} />
      </If>
      <If when={props.error === null && props.tokens !== null && props.tokens.length === 0}>
        <EmptyState testID="agents-tokens-empty" icon="key-round" title={t("settings.agents.tokensEmpty")}
          hint={t("settings.agents.tokensEmptyHint")} />
      </If>
      <View class="gap-2">
        <Each of={props.tokens ?? []} key={(tk) => tk.name}>
          {(tk) => (
            <View testID={`agents-token-row-${tk().name}`} class="flex-row items-center gap-3">
              <View class="min-w-0 flex-1">
                <Text class="truncate text-[13px] font-medium text-ink">{tk().name}</Text>
                <Text class="truncate text-[12px] text-ink-tertiary">
                  {[tk().scopes.join(", "), tk().createdAt.slice(0, 10)].filter((x) => x !== "").join(" · ")}
                </Text>
              </View>
              <If when={tk().disabled}>
                <Badge tone="warning" label={t("settings.agents.tokenDisabled")} />
              </If>
              <If when={!tk().disabled}>
                <Button testID={`agents-revoke-${tk().name}`} size="sm" variant="ghost" label={t("settings.agents.revoke")}
                  onPress={() => revoking.set(tk().name)} />
              </If>
            </View>
          )}
        </Each>
      </View>
      <CreateTokenDialog
        open={createOpen()}
        taken={(props.tokens ?? []).map((x) => x.name)}
        onClose={() => createOpen.set(false)}
        onCreated={props.onReloadTokens}
      />
      <Modal testID="agents-revoke-dialog" open={revoking() !== null} title={t("settings.agents.revokeTitle")}
        preventClose={revokeBusy()} onClose={closeRevoke}>
        <View class="gap-3">
          <Text testID="agents-revoke-name" class="text-[13px] font-medium text-ink">{revoking() ?? ""}</Text>
          <Text class={LABEL}>{t("settings.agents.revokeBody")}</Text>
          <If when={revokeError() !== null}>
            <Text testID="agents-revoke-error" class="text-[13px] text-danger">{revokeError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button testID="agents-revoke-cancel" label={t("settings.agents.cancel")} disabled={revokeBusy()} onPress={closeRevoke} />
            <Button testID="agents-revoke-confirm" variant="destructive" label={t("settings.agents.revoke")}
              disabled={revokeBusy()} onPress={() => { void revoke(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}

function GuidesCard() {
  const busy = signal<AgentGuideClient | null>(null);

  const copyGuide = async (client: AgentGuideClient) => {
    if (busy() !== null) return;
    busy.set(client);
    try {
      // The text goes straight to the clipboard: it may hold a token, so it is never kept in state.
      await copyToClipboard(await agentConfigText(client));
    } catch (e) {
      report(e, { say: { unavailable: t("settings.agents.guideError"), internal: t("settings.agents.guideError") } });
    } finally {
      busy.set(null);
    }
  };

  return (
    <View testID="agents-guides-card" class={`gap-3 p-4 ${CARD}`}>
      <Text class={HEADING}>{t("settings.agents.guidesHeading")}</Text>
      <Text class={LABEL}>{t("settings.agents.guidesHint")}</Text>
      <View class="gap-2">
        <Each of={AGENT_GUIDES} key={(g) => g.id}>
          {(g) => (
            <View class="flex-row items-center justify-between gap-3">
              <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{g().label}</Text>
              <Button testID={`agents-guide-${g().id}`} size="sm" icon="copy" label={t("settings.agents.copy")}
                disabled={busy() !== null} onPress={() => { void copyGuide(g().id); }} />
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function AiAgentsPanel() {
  let disposed = false;
  let statusGen = 0;
  let tokensGen = 0;
  cleanup(() => { disposed = true; });

  const status = signal<AgentStatus | null>(null);
  const statusError = signal<string | null>(null);
  const loading = signal(true);
  const unsupported = signal(false);
  const tokens = signal<AgentToken[] | null>(null);
  const tokensError = signal<string | null>(null);
  const refreshSeq = signal(0);

  const loadStatus = async () => {
    const mine = ++statusGen;
    loading.set(true);
    try {
      const next = await loadAgentStatus();
      if (disposed || mine !== statusGen) return;
      status.set(next);
      statusError.set(null);
      unsupported.set(false);
    } catch (e) {
      if (disposed || mine !== statusGen) return;
      const gone = isAgentUnsupportedError(e);
      unsupported.set(gone);
      // A failed re-check keeps what is on screen (an open dialog must not vanish); only the toast says so.
      if (!gone && status() !== null) {
        report(e, { say: { unavailable: t("settings.agents.loadError"), internal: t("settings.agents.loadError") } });
        return;
      }
      statusError.set(`${t("settings.agents.loadError")} ${failure(e).message}`);
      status.set(null);
    } finally {
      if (!disposed && mine === statusGen) loading.set(false);
    }
  };

  const loadTokens = async () => {
    const mine = ++tokensGen;
    tokensError.set(null);
    try {
      const next = await listAgentTokens();
      if (disposed || mine !== tokensGen) return;
      tokens.set(next);
    } catch (e) {
      if (disposed || mine !== tokensGen) return;
      tokensError.set(`${t("settings.agents.tokensError")} ${failure(e).message}`);
    }
  };

  const reload = () => {
    void loadStatus();
    void loadTokens();
    refreshSeq.update((n) => n + 1);
  };
  reload();

  return (
    <View testID="agents-panel" class="max-w-[720px] gap-4 px-6 pb-6 pt-4">
      <If when={unsupported()}>
        <View testID="agents-unsupported" class={`items-center gap-2 p-4 ${CARD}`}>
          <EmptyState icon="circle-alert" title={t("settings.agents.unsupportedTitle")} hint={t("settings.agents.unsupportedHint")} />
          <Button testID="agents-unsupported-retry" label={t("settings.agents.recheck")} disabled={loading()} onPress={reload} />
        </View>
      </If>
      <If when={!unsupported() && status() === null && loading()}>
        <LoadingState rows={6} />
      </If>
      <If when={!unsupported() && status() === null && !loading()}>
        <ErrorState testID="agents-error" message={statusError() ?? ""} onRetry={reload} />
      </If>
      <If when={status()}>
        {(s) => (
          <View class="gap-4">
            <StatusCard status={s()} busy={loading()} onRefresh={reload} />
            <ActivationCard status={s()} onDone={reload} />
            <TokensCard tokens={tokens()} error={tokensError()} onReload={reload}
              onReloadTokens={() => { void loadTokens(); }} />
            <WebhooksSection refreshTick={refreshSeq()} />
            <GuidesCard />
          </View>
        )}
      </If>
    </View>
  );
}
