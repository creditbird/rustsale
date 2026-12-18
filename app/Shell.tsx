import { Image, Scroll, cleanup, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Icon, ROW, Toast, Tooltip, type IconName } from "./ui";
import brandLogo from "./assets/tray-icon.png";
import { UpdateModal } from "./components/UpdateModal";
import { LicenseModal } from "./components/LicenseModal";
import { NAV, route, type RouteId } from "./stores/nav";
import { navLabel, t } from "./stores/i18n";
import {
  checkForAppUpdate,
  openUpdateModal,
  updaterState,
} from "./stores/updater";
import {
  cleanupLicenseTimers,
  licenseConfigured,
    licenseUser,
  licenseVerification,
  licenseVerified,
  openLicenseModal,
  runStartupLicenseGate,
} from "./stores/license";
import { realShellDeps, startShellDesktop } from "./stores/shellDesktop";
import { startScraperQueue } from "./stores/scraperQueue";
import { startFacebookCommentPoller } from "./stores/facebookPoller";
import { startUnifiedCampaignScheduler } from "./stores/unifiedCampaignScheduler";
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

function SidebarItem(props: { id: (typeof NAV)[number]["id"]; label: string; icon: IconName }) {
  return (
    <Base
      testID={`nav-${props.id}`}
      selected={route() === props.id}
      accessibilityLabel={props.label}
      onPress={() => route.set(props.id)}
      class={`group h-8 flex-row items-center gap-2.5 px-2.5 cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
    >
      <Icon name={props.icon} class="tint-ink-secondary transition-colors duration-150 ease-out group-hover:tint-ink group-selected:tint-ink" />
      <Text class="min-w-0 flex-1 truncate text-[13px] text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink group-selected:font-medium group-selected:text-ink">{props.label}</Text>
    </Base>
  );
}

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
  const verification = licenseVerification();
  if (user && licenseVerified()) {
    return verification?.plan_id
      ? `${verification.plan_id.toUpperCase()} • ${t("shell.licenseActive")}`
      : t("shell.licenseActive");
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

  // The tray, the close button, a second launch and the incoming-message notifications (RS #335).
  const stopDesktop = startShellDesktop(realShellDeps());

  // The scraper queue (RS #354): a finished job pulls the oldest queued one, whichever screen is open.
  const stopScraperQueue = startScraperQueue();

  // The Facebook Comment Automation poller (RS #356): polls every 30s with single-flight guard.
  const stopFacebookPoller = startFacebookCommentPoller();

  // The Unified Multi-Step Campaign Scheduler (RS #355): claims & dispatches due steps every 10s.
  const stopCampaignScheduler = startUnifiedCampaignScheduler();

  cleanup(() => {
    clearTimeout(updateTimer);
    cleanupLicenseTimers();
    stopDesktop();
    stopScraperQueue();
    stopFacebookPoller();
    stopCampaignScheduler();
  });

  // Startup license gate (runs only when a license server is configured).
  void runStartupLicenseGate();

  return (
    <View class="flex-1 flex-row bg-app">
      <View testID="sidebar" class="w-56 shrink-0 gap-2 border-r-[0.5px] border-edge bg-panel p-3">
        <View class="flex-row items-center gap-2 px-2.5 py-1">
          <Image
            testID="sidebar-brand-logo"
            src={brandLogo}
            accessibilityLabel="RSale"
            style={{ width: 24, height: 24, borderRadius: 6 }}
          />
          <Text class="text-[15px] font-semibold text-ink">RSale</Text>
          <Text testID="sidebar-version" class="text-xs text-ink-tertiary">
            {`v${updaterState().currentVersion}`}
          </Text>
        </View>

        <Scroll class="min-h-0 flex-1">
          <View class="gap-0.5">
            <Each of={NAV} key={(n) => n.id}>
              {(n) => <SidebarItem id={n().id} label={navLabel(n().id)} icon={n().icon} />}
            </Each>
          </View>
        </Scroll>

        <View class="gap-0.5 border-t-[0.5px] border-edge pt-2">
          <If when={hasUpdateBadge()}>
            <Base
              testID="sidebar-update-badge"
              accessibilityLabel={t("shell.updateA11y")}
              tooltip={<Tooltip text={t("shell.updateTooltip")} placement="right" />}
              onPress={openUpdateModal}
              class={`h-8 flex-row items-center gap-2.5 px-2.5 cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
            >
              <Icon name="refresh-cw" class="tint-accent-text" />
              <Text class="min-w-0 flex-1 truncate text-[13px] text-accent-text">{`${t("shell.updatePrefix")} ${updateBadgeLabel()}`}</Text>
            </Base>
          </If>
          <Base
            testID="sidebar-license-btn"
            accessibilityLabel={t("shell.licenseA11y")}
            tooltip={<Tooltip text={t("shell.licenseTooltip")} placement="right" />}
            onPress={openLicenseModal}
            class={`flex-row items-center gap-2.5 px-2.5 py-1.5 cursor-pointer disabled:cursor-default ${ROW} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100`}
          >
            <Icon name={licenseVerified() ? "shield-check" : "key-round"} class={licenseVerified() ? "tint-success" : "tint-ink-secondary"} />
            <View class="min-w-0 flex-1">
              <Text class="truncate text-[13px] font-medium text-ink">
                {licenseUser()?.email ?? t("shell.license")}
              </Text>
              <Text testID="sidebar-license-status" class="truncate text-xs text-ink-secondary">
                {licenseStatusSubtitle()}
              </Text>
            </View>
          </Base>
        </View>
      </View>

      <View class="min-w-0 min-h-0 flex-1">{pick(route())}</View>
      <UpdateModal />
      <LicenseModal />
      <Toast />
    </View>
  );
}
