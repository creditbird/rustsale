import { batch, computed, Scroll, signal, Text, View } from "nsh";
import { LeadsMore, Settings } from "../stores/coreBridge";
import { allDealsForDashboard, allLeadsForDashboard } from "../stores/crmPages";
import { Badge, CARD, Chip, EmptyState, ErrorState, IconButton, LoadingState, Page as PageFrame } from "../ui";
import { tone } from "../components/LeadDetail";
import { applyCurrency, currencySettings } from "../stores/currency";
import { hhmm } from "../stores/format";
import { t } from "../stores/i18n";
import { startCore } from "../stores/core";
import { report } from "../stores/toast";
import {
  convertAmount,
  dealInPeriod,
  displayMoney,
  leadInPeriod,
  stageBreakdown,
  summarize,
  type DashboardActivity,
  type DashboardDeal,
  type DashboardLead,
  type DashboardSummary,
  type Period,
  type StageSlice,
} from "../stores/dashboard";

/** Tổng quan (UI-04): the v2 KPIs and the recent deals and activities, read from the core. */
export function DashboardScreen() {
  const loaded = signal(false);
  const activities = signal<DashboardActivity[]>([]);
  const leadsRaw = signal<DashboardLead[]>([]);
  const dealsRaw = signal<DashboardDeal[]>([]);
  const period = signal<Period>("");
  const failed = signal(false);
  const loading = signal(false);
  let generation = 0;

  const summary = computed<DashboardSummary | null>(() => {
    if (!loaded()) return null;
    const p = period();
    return summarize(
      leadsRaw().filter((lead) => leadInPeriod(lead, p)),
      dealsRaw().filter((deal) => dealInPeriod(deal, p)),
      currencySettings(),
    );
  });

  const applyPeriod = (next: Period) => {
    period.set(next);
  };
  const stages = (): StageSlice[] =>
    stageBreakdown(dealsRaw().filter((deal) => dealInPeriod(deal, period())), currencySettings());

  const load = async () => {
    generation += 1;
    const mine = generation;
    loading.set(true);
    try {
      await startCore();
      const [leads, deals, recent, settings] = await Promise.all([
        allLeadsForDashboard<DashboardLead>(),
        allDealsForDashboard<DashboardDeal>(),
        LeadsMore.recentActivities(5),
        Settings.currency(),
      ]);
      if (mine !== generation) return;
      batch(() => {
        applyCurrency(settings);
        leadsRaw.set(leads);
        dealsRaw.set(deals);
        activities.set(recent as DashboardActivity[]);
        loaded.set(true);
        failed.set(false);
      });
    } catch (e) {
      if (mine !== generation) return;
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    } finally {
      if (mine === generation) loading.set(false);
    }
  };

  load();

  const caption = () =>
    summary() === null
      ? (failed() ? "Chưa tải được dữ liệu" : "Đang mở dữ liệu…")
      : `${summary()!.openCount} deal đang mở · ${activities().length} hoạt động gần đây`;

  const periods = (): { id: Period; label: string; testID: string }[] => [
    { id: "", label: t("dashboard.periodAll"), testID: "dash-period-all" },
    { id: "30", label: t("dashboard.period30"), testID: "dash-period-30" },
    { id: "90", label: t("dashboard.period90"), testID: "dash-period-90" },
    { id: "year", label: t("dashboard.periodYear"), testID: "dash-period-year" },
  ];

  return (
    <PageFrame
      title={t("dashboard.title")}
      subtitle={caption()}
      subtitleTestID="dash-caption"
      actions={
        <IconButton
          testID="dash-refresh"
          icon="refresh-cw"
          label={loading() ? t("dashboard.loading") : t("dashboard.refresh")}
          disabled={loading()}
          onPress={() => { void load(); }}
        />
      }
    >
      <Scroll class="min-h-0 flex-1">
        <View class="gap-4 px-6 pb-6">
          <View testID="dash-periods" class="flex-row flex-wrap items-center gap-2">
            <Each of={periods()} key={(p) => p.id}>
              {(p) => (
                <Chip testID={p().testID} label={p().label} selected={period() === p().id} onPress={() => applyPeriod(p().id)} />
              )}
            </Each>
          </View>

          <If when={summary() === null && !failed()}>
            <LoadingState rows={4} />
          </If>

          <If when={failed() && summary() === null}>
            <ErrorState message="Chưa tải được tổng quan. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} />
          </If>

          <If when={summary()}>
            {(s) => (
              <View class="gap-4">
                <View class="flex-row flex-wrap gap-4">
                  <KpiCard testID="dash-kpi-revenue" label={t("dashboard.kpiRevenue")} valueTestID="dash-kpi-revenue-value"
                    value={displayMoney(s().wonValue, currencySettings().base_currency)} />
                  <KpiCard testID="dash-kpi-won" label={t("dashboard.kpiWon")} valueTestID="dash-kpi-won-value"
                    value={`${s().wonCount} deal`} />
                  <KpiCard testID="dash-kpi-leads" label={t("dashboard.kpiLeads")} valueTestID="dash-kpi-leads-value"
                    value={`${s().activeLeads} lead`} />
                  <KpiCard testID="dash-kpi-pipeline" label={t("dashboard.kpiPipeline")} valueTestID="dash-kpi-pipeline-value"
                    value={displayMoney(s().pipelineValue, currencySettings().base_currency)} />
                </View>

                <View class={`gap-1 p-4 ${CARD}`}>
                  <Text class="pb-1 text-[15px] font-semibold text-ink">{t("dashboard.stageDistribution")}</Text>
                  <Each of={stages()} key={(row) => row.stage}>
                    {(row) => (
                      <View testID={`dash-stage-${row().stage}`} class="flex-row items-center gap-3 border-t-[0.5px] border-edge py-2">
                        <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{row().label}</Text>
                        <Text class="text-[13px] text-ink-secondary">{`${row().count} deal`}</Text>
                        <Text class="w-40 truncate text-right text-[13px] text-ink">
                          {displayMoney(row().value, currencySettings().base_currency)}
                        </Text>
                        <Text class="w-12 text-right text-xs text-ink-secondary">{`${row().pct}%`}</Text>
                      </View>
                    )}
                  </Each>
                </View>

                <View class="flex-row gap-4">
                  <View class={`min-w-0 flex-[3] gap-1 p-4 ${CARD}`}>
                    <Text class="pb-1 text-[15px] font-semibold text-ink">{t("dashboard.openDeals")}</Text>
                    <If when={s().deals.length === 0}>
                      <EmptyState testID="dash-deals-empty" icon="inbox" title="Chưa có deal nào đang mở" hint="Tạo deal ở màn Pipeline." />
                    </If>
                    <Each of={s().deals} key={(d) => String(d.id)}>
                      {(d) => (
                        <View testID={`dash-deal-${d().id}`} class="flex-row items-center gap-3 border-t-[0.5px] border-edge py-2">
                          <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{d().title}</Text>
                          <Badge label={d().stage} tone={tone(d().stage)} />
                          <Text class="max-w-[160px] truncate text-[13px] text-ink">
                            {displayMoney(
                              convertAmount(d().value, d().currency, currencySettings().base_currency, currencySettings().exchange_rate),
                              currencySettings().base_currency,
                            )}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>

                  <View class={`min-w-0 flex-[2] gap-1 p-4 ${CARD}`}>
                    <Text class="pb-1 text-[15px] font-semibold text-ink">{t("dashboard.recentActivity")}</Text>
                    <If when={activities().length === 0}>
                      <EmptyState testID="dash-activities-empty" icon="inbox" title="Chưa có hoạt động nào" />
                    </If>
                    <Each of={activities()} key={(a) => String(a.id)}>
                      {(a) => (
                        <View testID={`dash-activity-${a().id}`} class="flex-row items-start gap-2 border-t-[0.5px] border-edge py-2">
                          <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{`${a().activity_type}: ${a().content}`}</Text>
                          <Text class="text-xs text-ink-secondary">{hhmm(a().created_at)}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </View>
            )}
          </If>
        </View>
      </Scroll>
    </PageFrame>
  );
}

/** One KPI: a label over a 20px figure on a flat card. */
function KpiCard(props: { testID: string; valueTestID: string; label: string; value: string }) {
  return (
    <View testID={props.testID} class={`min-w-40 flex-1 gap-1 p-4 ${CARD}`}>
      <Text class="truncate text-xs font-medium text-ink-secondary">{props.label}</Text>
      <Text testID={props.valueTestID} class="truncate text-[20px] font-semibold text-ink">{props.value}</Text>
    </View>
  );
}
