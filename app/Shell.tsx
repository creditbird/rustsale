import { Image, Scroll, cleanup, computed, effect, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Icon, IconButton, ROW, Toast, Tooltip, type IconName } from "./ui";
import brandLogo from "./assets/tray-icon.png";
import { UpdateModal } from "./components/UpdateModal";
import { LicenseModal } from "./components/LicenseModal";
import { NAV, NAV_GROUPS, route, type RouteId } from "./stores/nav";
import { badgeText, inboxUnreadTotal, loadUiPrefs, setSidebarCollapsed, sidebarCollapsed } from "./stores/uiPrefs";
import { Conversations } from "./stores/coreBridge";
import { startCore, syncUserWorkspace } from "./stores/core";
import { subscribeCoreEvents } from "./stores/coreEventSource";
import { navLabel, t } from "./stores/i18n";
import {
  checkForAppUpdate,
  openUpdateModal,
  updaterState,
} from "./stores/updater";
import {
  cleanupLicenseTimers,
  licenseConfigured,
  licenseGateSettled,
  licenseUser,
  licenseVerified,
  openLicenseModal,
  runStartupLicenseGate,
} from "./stores/license";
import { realShellDeps, startShellDesktop } from "./stores/shellDesktop";
import { startScraperQueue } from "./stores/scraperQueue";
import { startFacebookCommentPoller } from "./stores/facebookPoller";
import { startUnifiedCampaignScheduler } from "./stores/unifiedCampaignScheduler";
import { workspaceEpoch, workspaceError, workspaceReady } from "./stores/userWorkspace";
import { LeadsScreen } from "./screens/LeadsScreen";
import { ConversationScreen } from "./screens/ConversationScreen";
import { TemplatesScreen } from "./screens/TemplatesScreen";
import { ScraperScreen } from "./screens/ScraperScreen";
import { CategoriesScreen } from "./screens/CategoriesScreen";
import { ContactsScreen } from "./screens/ContactsScreen";
import { OutreachScreen } from "./screens/OutreachScreen";
import { EmailOutreachScreen } from "./screens/EmailOutreachScreen";
import { WhatsAppOutreachScreen } from "./screens/WhatsAppOutreachScreen";
import { PipelineScreen } from "./screens/PipelineScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { DashboardScreen } from "./screens/DashboardScreen";
import { CampaignCenterScreen } from "./screens/CampaignCenterScreen";
import { FacebookHubScreen } from "./screens/FacebookHubScreen";

/** One sidebar entry: icon + label (full rail) or icon only (64px rail, the label in a tooltip), with an optional unread badge. */
function SidebarItem(props: { id: (typeof NAV)[number]["id"]; label: string; fullLabel: string; icon: IconName; badge?: () => number }) {
  const count = () => props.badge?.() ?? 0;
  return (
    <Base
      testID={`nav-${props.id}`}
      selected={route() === props.id}
      accessibilityLabel={count() > 0 ? `${props.fullLabel}, ${count()} chưa đọc` : props.fullLabel}
      tooltip={sidebarCollapsed() ? <Tooltip text={props.fullLabel} placement="right" delay={250} /> : undefined}
      onPress={() => route.set(props.id)}
      class={`group h-8 flex-row items-center ${sidebarCollapsed() ? "justify-center" : "gap-2.5 px-2.5"} cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
    >
      <View class="h-4 w-4 items-center justify-center">
        <Icon name={props.icon} class="tint-ink-secondary transition-colors duration-150 ease-out group-hover:tint-ink group-selected:tint-ink" />
        <If when={sidebarCollapsed() && count() > 0}>
          <View testID={`nav-${props.id}-dot`} class="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-accent" />
        </If>
      </View>
      <If when={!sidebarCollapsed()}>
        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink group-selected:font-medium group-selected:text-ink">{props.label}</Text>
        <If when={count() > 0}>
          <View testID={`nav-${props.id}-badge`} class="h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1">
            <Text class="text-[10px] font-semibold leading-none text-accent-ink tabular-nums">{badgeText(count())}</Text>
          </View>
        </If>
      </If>
    </Base>
  );
}

/** A group's small heading (full rail) or a thin divider (64px rail). */
function SidebarHeading(props: { id: string; text: string }) {
  return (
    <>
      <If when={!sidebarCollapsed()}>
        <Text testID={`nav-group-${props.id}`} class="px-2.5 pb-1 pt-3 text-[11px] font-medium text-ink-tertiary">{props.text}</Text>
      </If>
      <If when={sidebarCollapsed()}>
        <View testID={`nav-group-${props.id}`} class="mx-3 my-2 h-px bg-edge" />
      </If>
    </>
  );
}

const NAV_BY_ID = new Map(NAV.map((n) => [n.id, n] as const));

function pick(r: RouteId) {
  switch (r) {
    case "dashboard": return <DashboardScreen />;
    case "leads": return <LeadsScreen />;
    case "conversation": return <ConversationScreen />;
    case "template_center": return <TemplatesScreen />;
    case "scraper": return <ScraperScreen />;
    case "categories": return <CategoriesScreen />;
    case "contacts": return <ContactsScreen />;
    case "outreach": return <OutreachScreen />;
    case "email_outreach": return <EmailOutreachScreen />;
    case "whatsapp_outreach": return <WhatsAppOutreachScreen />;
    case "pipeline": return <PipelineScreen />;
    case "settings": return <SettingsScreen />;
    case "campaign_center": return <CampaignCenterScreen />;
    case "facebook_hub": return <FacebookHubScreen />;
  }
}

function hasUpdateBadge(): boolean {
  const s = updaterState().status;
  return (
    updaterState().availableVersion !== null &&
    (s === "available" || s === "downloading" || s === "downloaded")
  );
}

function updateBadgeLabel(): string {
  const s = updaterState();
  if (s.status === "downloaded") return t("shell.updateRestart");
  if (s.status === "downloading") return `${s.progress.percentage}%`;
  return `v${s.availableVersion ?? ""}`;
}

function licenseStatusSubtitle(): string {
  const user = licenseUser();
  if (user && licenseVerified()) {
    return t("shell.licenseActive");
  }
  if (licenseConfigured() && !licenseVerified()) {
    return t("shell.licenseNeedActivation");
  }
  return t("shell.licenseHwid");
}

/** The app frame: sidebar on the left, the routed screen on the right. */
export function Shell() {
  // Non-blocking background update check after 30 seconds (matches v2 +layout.svelte).
  const updateTimer = setTimeout(() => {
    void checkForAppUpdate({ silent: true, openOnAvailable: false });
  }, 30_000);

  // Capture desktop window handle inside component body (`currentWindow()` requires a component owner).
  const shellDesktopDeps = realShellDeps();

  cleanup(() => {
    clearTimeout(updateTimer);
    cleanupLicenseTimers();
  });

  // Startup account gate: determines unconfigured local mode vs Google-authenticated per-user workspace (`RS #740`).
  void runStartupLicenseGate();

  // Reconcile auth state with the active per-user workspace (`<baseDataDir>/users/<user_id>/`).
  effect(() => {
    const gateSettled = licenseGateSettled();
    const configured = licenseConfigured();
    const verified = licenseVerified();
    const user = licenseUser();
    void syncUserWorkspace({ gateSettled, configured, verified, user });
  });

  // RS #740: start desktop shell hydration, scraper queue, Facebook poller, unified campaign scheduler, and
  // unread badge ONLY when the active workspace is ready (never while auth-gated); stop & recreate cleanly on epoch bump.
  effect(() => {
    const ready = workspaceReady();
    const epoch = workspaceEpoch();
    if (!ready) return;
    void epoch;

    const stopDesktop = startShellDesktop(shellDesktopDeps);
    const stopScraperQueue = startScraperQueue();
    const stopFacebookPoller = startFacebookCommentPoller();
    const stopCampaignScheduler = startUnifiedCampaignScheduler();

    let unreadTimer: ReturnType<typeof setTimeout> | null = null;
    let unreadSeq = 0;
    const refreshUnread = async () => {
      const seq = ++unreadSeq;
      try {
        await startCore();
        const next = (await Conversations.inboxCounts()) as { unread?: number } | null;
        if (seq === unreadSeq && typeof next?.unread === "number") inboxUnreadTotal.set(next.unread);
      } catch {
        /* the badge is decoration */
      }
    };
    const scheduleUnread = () => {
      if (unreadTimer !== null) clearTimeout(unreadTimer);
      unreadTimer = setTimeout(() => { unreadTimer = null; void refreshUnread(); }, 600);
    };
    scheduleUnread();
    const stopUnreadEvents = subscribeCoreEvents(() => scheduleUnread());

    return () => {
      stopDesktop();
      stopScraperQueue();
      stopFacebookPoller();
      stopCampaignScheduler();
      if (unreadTimer !== null) clearTimeout(unreadTimer);
      unreadSeq += 1;
      stopUnreadEvents();
    };
  });

  // RS #494: load saved sidebar/wallpaper preferences.
  void loadUiPrefs();
  const unreadBadge = computed(() => inboxUnreadTotal());

  return (
    <View class="flex-1 flex-row bg-app leading-[1.25]">
      <View testID="sidebar" class={`${sidebarCollapsed() ? "w-16" : "w-56"} shrink-0 gap-2 border-r-[0.5px] border-edge bg-panel p-3`}>
        <View class={`h-8 flex-row items-center ${sidebarCollapsed() ? "justify-center" : "gap-2 px-2.5"}`}>
          <If when={!sidebarCollapsed()}>
            <Image
              testID="sidebar-brand-logo"
              src={brandLogo}
              accessibilityLabel="RSale"
              style={{ width: 24, height: 24, borderRadius: 6 }}
            />
            <Text class="text-[15px] font-semibold text-ink">RSale</Text>
            <Text testID="sidebar-version" class="min-w-0 flex-1 truncate text-xs text-ink-tertiary">
              {`v${updaterState().currentVersion}`}
            </Text>
          </If>
          <IconButton
            testID="sidebar-collapse-btn"
            icon={sidebarCollapsed() ? "panel-right" : "panel-left"}
            label={sidebarCollapsed() ? "Mở rộng thanh bên" : "Thu gọn thanh bên"}
            tooltip={sidebarCollapsed() ? "Mở rộng thanh bên" : "Thu gọn thanh bên"}
            tooltipSide="right"
            onPress={() => setSidebarCollapsed(!sidebarCollapsed())}
          />
        </View>

        <Scroll class="min-h-0 flex-1">
          <View class="gap-0.5">
            <Each of={NAV_GROUPS} key={(g) => g.id}>
              {(g) => (
                <View class="gap-0.5">
                  <SidebarHeading id={g().id} text={g().heading} />
                  <Each of={g().items} key={(i) => i.id}>
                    {(i) => (
                      <SidebarItem
                        id={i().id}
                        label={i().label ?? navLabel(i().id)}
                        fullLabel={navLabel(i().id)}
                        icon={NAV_BY_ID.get(i().id)?.icon ?? "info"}
                        badge={i().id === "conversation" ? unreadBadge : undefined}
                      />
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </Scroll>

        <View class="gap-0.5 border-t-[0.5px] border-edge pt-2">
          <SidebarItem id="settings" label={navLabel("settings")} fullLabel={navLabel("settings")} icon="settings" />
          <If when={hasUpdateBadge()}>
            <Base
              testID="sidebar-update-badge"
              accessibilityLabel={t("shell.updateA11y")}
              tooltip={<Tooltip text={t("shell.updateTooltip")} placement="right" />}
              onPress={openUpdateModal}
              class={`h-8 flex-row items-center ${sidebarCollapsed() ? "justify-center" : "gap-2.5 px-2.5"} cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
            >
              <Icon name="refresh-cw" class="tint-accent-text" />
              <If when={!sidebarCollapsed()}>
                <Text class="min-w-0 flex-1 truncate text-[13px] text-accent-text">{`${t("shell.updatePrefix")} ${updateBadgeLabel()}`}</Text>
              </If>
            </Base>
          </If>
          <Base
            testID="sidebar-license-btn"
            accessibilityLabel={t("shell.licenseA11y")}
            tooltip={<Tooltip text={t("shell.licenseTooltip")} placement="right" />}
            onPress={openLicenseModal}
            class={`flex-row items-center ${sidebarCollapsed() ? "justify-center py-2" : "gap-2.5 px-2.5 py-1.5"} cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
          >
            <Icon name={licenseVerified() ? "shield-check" : "key-round"} class={licenseVerified() ? "tint-success" : "tint-ink-secondary"} />
            <If when={!sidebarCollapsed()}>
              <View class="min-w-0 flex-1">
                <Text class="truncate text-[13px] font-medium text-ink">
                  {licenseUser()?.email ?? t("shell.license")}
                </Text>
                <Text testID="sidebar-license-status" class="truncate text-xs text-ink-secondary">
                  {licenseStatusSubtitle()}
                </Text>
              </View>
            </If>
          </Base>
        </View>
      </View>

      <View class="min-w-0 min-h-0 flex-1">
        <If when={workspaceReady()}>
          <Each of={[workspaceEpoch()]} key={(ep) => ep}>
            {() => <View class="min-w-0 min-h-0 flex-1">{pick(route())}</View>}
          </Each>
        </If>
        <If when={!workspaceReady() && workspaceError() !== null}>
          <View testID="workspace-error-banner" class="flex-1 items-center justify-center p-6">
            <View class="max-w-md gap-2 rounded-[10px] border border-danger/30 bg-danger/10 p-4">
              <Text class="text-sm font-semibold text-danger">Không thể mở không gian làm việc</Text>
              <Text class="text-xs text-ink-secondary">{workspaceError() ?? ""}</Text>
            </View>
          </View>
        </If>
      </View>
      <UpdateModal />
      <LicenseModal />
      <Toast />
    </View>
  );
}
