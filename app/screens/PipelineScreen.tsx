import { batch, computed, List, Scroll, signal, Text, View } from "nsh";
import { Deals, Leads, Settings } from "../stores/coreBridge";
import { Button as Base } from "nsh/base";
import { Button, CARD, Chip, EmptyState, ErrorState, FOCUS, IconButton, Input, LoadingState, Modal, Page as PageFrame } from "../ui";
import { type Lead } from "../components/LeadDetail";
import { startCore, type Page } from "../stores/core";
import { PAGE, dealsPage, leadsByIds } from "../stores/crmPages";
import { dealBoardTotals } from "../stores/boardTotals";
import { applyCurrency, currencySettings, formatColumnSums, formatDisplayAmount } from "../stores/currency";
import { t } from "../stores/i18n";
import { notify, report } from "../stores/toast";
import { DEFAULT_DEAL_VALUE, group, neighbour, OTHER, parseAmount, valueAfterCurrencyChange, STAGES, columnHeader, showsWholeBoard, type BoardTotals, type Deal } from "../stores/pipeline";

const COLUMNS = [...STAGES.map((s) => ({ key: s.key, label: s.label, hint: s.prob })), { key: OTHER, label: "Khác", hint: "" }];

/**
 * Pipeline: a board with one column per stage. A deal moves with the ‹ › buttons on its card, or
 * with ← → (or [ ]) while the card has the keyboard focus; Delete asks to remove it.
 * Drag and drop is not used: see docs/v3/screen-port-plan.md §6.
 */
export function PipelineScreen() {
  const deals = signal<Deal[]>([]);
  const leads = signal<Map<number, Lead>>(new Map());
  const ready = signal(false);
  const failed = signal(false);
  /** The cursor of the next page of deals, or null when every deal is loaded. */
  const next = signal<number | null>(null);
  const moreBusy = signal(false);
  /** The counts and sums of every deal (`dashboard.summary`), or null when the worker does not give them. */
  const board = signal<BoardTotals | null>(null);
  const search = signal("");
  const busy = signal(false);
  const removing = signal<Deal | null>(null);

  const creating = signal(false);
  const leadQuery = signal("");
  const leadRows = signal<Lead[]>([]);
  const picked = signal<Lead | null>(null);
  const title = signal("");
  const value = signal("10000000");
  const currency = signal("VND");
  const stage = signal(STAGES[0].key);
  const formError = signal<string | null>(null);
  const saving = signal(false);

  const columns = computed(() => group(deals(), search(), leads()));

  const wholeBoard = () => showsWholeBoard(next() !== null, board(), search());
  const header = (key: string) => columnHeader(key, columns()[key] ?? [], board(), wholeBoard());
  const countOf = (key: string): number => header(key).count;
  const totalText = (key: string): string => {
    const cur = currencySettings();
    if (wholeBoard() && board() !== null) {
      const col = board()!.columns[key];
      return formatColumnSums(col?.sums ?? new Map(), cur);
    }
    const sums = new Map<string, number>();
    for (const d of columns()[key] ?? []) {
      const c = d.currency ?? "VND";
      sums.set(c, (sums.get(c) ?? 0) + (d.value ?? 0));
    }
    return formatColumnSums(sums, cur);
  };

  let loadGeneration = 0;

  /** The leads of these deals that the board does not know yet: one batch call per page, not one per card. */
  const knownLeads = async (rows: Deal[], have: Map<number, Lead> = leads()): Promise<Map<number, Lead>> => {
    const missing = rows.map((d) => d.lead_id).filter((id) => !have.has(id));
    if (missing.length === 0) return have;
    const found = await leadsByIds<Lead>(missing);
    return new Map([...have, ...found.map((x): [number, Lead] => [x.id, x])]);
  };

  /** Reads the first page of deals (and their leads) using SWR: keeps existing cards visible until the new page arrives. */
  const load = async () => {
    loadGeneration += 1;
    const mine = loadGeneration;
    try {
      await startCore();
      const [page, totals, currencyResp] = await Promise.all([
        dealsPage<Deal>(null, null, PAGE),
        dealBoardTotals(),
        Settings.currency().catch(() => null),
      ]);
      const known = await knownLeads(page.items, new Map());
      if (mine !== loadGeneration) return;
      batch(() => {
        if (currencyResp !== null) applyCurrency(currencyResp);
        deals.set(page.items);
        board.set(totals);
        leads.set(known);
        next.set(page.nextCursor);
        failed.set(false);
        ready.set(true);
      });
    } catch (e) {
      if (mine !== loadGeneration) return;
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const loadMore = async () => {
    const after = next();
    if (after === null || moreBusy()) return;
    moreBusy.set(true);
    try {
      const page = await dealsPage<Deal>(null, after, PAGE);
      const known = await knownLeads(page.items);
      deals.set(deals().concat(page.items));
      leads.set(known);
      next.set(page.nextCursor);
    } catch (e) {
      report(e, { retry: () => { void loadMore(); } });
    } finally {
      moreBusy.set(false);
    }
  };

  const move = async (deal: Deal, to: string | null) => {
    if (to === null || to === deal.stage || busy()) return;
    busy.set(true);
    try {
      await Deals.updateStage(deal.id, to);
      notify("Đã chuyển deal", "success");
    } catch (e) {
      report(e, { refresh: () => { void load(); }, retry: () => { void move(deal, to); } });
    } finally {
      busy.set(false);
    }
    await load();
  };

  const confirmRemove = async () => {
    const deal = removing();
    removing.set(null);
    if (!deal) return;
    try {
      await Deals.delete(deal.id);
      notify("Đã xoá deal", "success");
    } catch (e) {
      report(e, { refresh: () => { void load(); }, retry: () => { removing.set(deal); } });
    }
    await load();
  };

  const searchLeads = async (q: string) => {
    leadQuery.set(q);
    picked.set(null);
    if (q.trim() === "") { leadRows.set([]); return; }
    try {
      await startCore();
      const page = (await Leads.page({ search: q.trim(), sort: "name" }, null, 6)) as Page<Lead>;
      if (leadQuery() === q) leadRows.set(page.items);
    } catch (e) {
      if (leadQuery() === q) report(e, { retry: () => { void searchLeads(q); } });
    }
  };

  const pick = (lead: Lead) => {
    picked.set(lead);
    leadQuery.set(`${lead.name}${lead.company ? ` (${lead.company})` : ""}`);
    leadRows.set([]);
    if (title().trim() === "") title.set(`Deal - ${lead.company || lead.name}`);
  };

  const openCreate = (at: string) => {
    const base = currencySettings().base_currency;
    leadQuery.set("");
    leadRows.set([]);
    picked.set(null);
    title.set("");
    value.set(DEFAULT_DEAL_VALUE[base] ?? DEFAULT_DEAL_VALUE.VND);
    currency.set(base);
    stage.set(at === OTHER ? STAGES[0].key : at);
    formError.set(null);
    creating.set(true);
  };

  const submitCreate = async () => {
    if (saving()) return;
    const lead = picked();
    if (lead === null) { formError.set("Chọn khách hàng cho deal này."); return; }
    if (title().trim() === "") { formError.set("Cần nhập tên deal."); return; }
    const parsed = parseAmount(value(), currency());
    if (!parsed.ok) { formError.set(parsed.message); return; }
    const amount = parsed.value;
    saving.set(true);
    try {
      await Deals.create({ leadId: lead.id, title: title().trim(), value: amount, stage: stage(), currency: currency() });
      creating.set(false);
      notify("Đã tạo deal", "success");
      await load();
    } catch (e) {
      const f = report(e, { retry: () => { void submitCreate(); } });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      saving.set(false);
    }
  };

  void load();

  return (
    <PageFrame
      title={t("pipeline.title")}
      subtitle={ready() ? (wholeBoard() ? `${board()?.total ?? deals().length} deal` : `${deals().length}${next() !== null ? "+" : ""} deal`) : (failed() ? "Chưa tải được" : "Đang mở…")}
      subtitleTestID="pipe-caption"
      actions={
        <View class="flex-row items-center gap-2">
          <View class="w-64"><Input testID="pipe-search" variant="search" value={search()} placeholder={t("pipeline.searchPlaceholder")} onValue={(v) => search.set(v)} /></View>
          <Button testID="pipe-create" label={t("pipeline.createDeal")} icon="plus" variant="primary" size="sm" onPress={() => openCreate(STAGES[0].key)} />
        </View>
      }
    >
      <If when={!ready() && !failed()}><LoadingState rows={5} /></If>
      <If when={failed() && !ready()}>
        <ErrorState message="Chưa tải được các deal. Kiểm tra kết nối dữ liệu rồi thử lại." onRetry={() => { void load(); }} />
      </If>
      <If when={ready() && deals().length === 0}>
        <EmptyState icon="kanban" title="Chưa có deal nào" hint="Tạo deal đầu tiên từ một khách hàng để theo dõi qua các giai đoạn." />
      </If>
      <If when={ready() && deals().length > 0}>
        <Scroll testID="pipe-board" horizontal class="min-h-0 flex-1">
          <View class="min-h-0 flex-1 flex-row gap-4 px-6 pb-6">
            <Each of={COLUMNS} key={(c) => c.key}>
              {(col) => (
                <If when={col().key !== OTHER || countOf(OTHER) > 0}>
                  <View testID={`pipe-col-${col().key}`} class="min-h-0 w-64 shrink-0">
                    <View class="gap-0.5 px-1 pb-2">
                      <View class="flex-row items-center justify-between">
                        <Text class="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{`${col().label} · ${countOf(col().key)}`}</Text>
                        <If when={col().key !== OTHER}>
                          <IconButton testID={`pipe-add-${col().key}`} label={`Thêm deal vào ${col().label}`} icon="plus" onPress={() => openCreate(col().key)} />
                        </If>
                      </View>
                      <Text testID={`pipe-total-${col().key}`} class="truncate text-xs text-ink-secondary">
                        {`${totalText(col().key)}${col().hint ? ` · xác suất ${col().hint}` : ""}`}
                      </Text>
                    </View>
                    <If when={countOf(col().key) === 0}>
                      <View class="items-center rounded-[12px] border border-dashed border-hairline p-4">
                        <Text class="text-xs text-ink-secondary">Chưa có deal</Text>
                      </View>
                    </If>
                    <If when={countOf(col().key) > 0 && (columns()[col().key] ?? []).length === 0}>
                      <View class="items-center rounded-[12px] border border-dashed border-hairline p-4">
                        <Text class="text-xs text-ink-secondary">Bấm “Tải thêm deal” để xem các deal ở cột này</Text>
                      </View>
                    </If>
                    <List testID={`pipe-list-${col().key}`} each={columns()[col().key] ?? []} keyExtractor={(d) => String(d.id)} estimatedItemSize={112} class="min-h-0 flex-1">
                      {(row) => (
                        <View class="pb-2">
                          <View
                            testID={`deal-${row().id}`}
                            onKeyDown={(e: { key: string }) => {
                              if (e.key === "ArrowLeft" || e.key === "[") void move(row(), neighbour(row().stage, -1));
                              else if (e.key === "ArrowRight" || e.key === "]") void move(row(), neighbour(row().stage, 1));
                              else if (e.key === "Delete" || e.key === "Backspace") removing.set(row());
                            }}
                            class={`gap-1 p-3 transition-colors duration-150 ease-out hover:border-hairline ${CARD}`}
                          >
                            <Base testID={`deal-focus-${row().id}`} accessibilityLabel={row().title} onPress={() => undefined} class={`cursor-pointer disabled:cursor-default rounded-[6px] transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/8 ${FOCUS}`}>
                              <Text class="truncate text-[13px] font-medium text-ink">{row().title}</Text>
                            </Base>
                            <Text class="truncate text-xs text-ink-secondary">
                              {`${leads().get(row().lead_id)?.name ?? "Khách đã xoá"}${leads().get(row().lead_id)?.company ? ` · ${leads().get(row().lead_id)?.company}` : ""}`}
                            </Text>
                            <Text testID={`deal-value-${row().id}`} class="truncate text-[13px] font-medium text-ink">{formatDisplayAmount(row().value, row().currency)}</Text>
                            <View class="flex-row items-center justify-between pt-1">
                              <View class="flex-row gap-1">
                                <IconButton testID={`deal-prev-${row().id}`} label="Chuyển về giai đoạn trước" icon="chevron-left" disabled={neighbour(row().stage, -1) === null}
                                  onPress={() => { void move(row(), neighbour(row().stage, -1)); }} />
                                <IconButton testID={`deal-next-${row().id}`} label="Chuyển sang giai đoạn sau" icon="chevron-right" disabled={neighbour(row().stage, 1) === null}
                                  onPress={() => { void move(row(), neighbour(row().stage, 1)); }} />
                              </View>
                              <IconButton testID={`deal-del-${row().id}`} label="Xoá deal" icon="trash-2" onPress={() => removing.set(row())} />
                            </View>
                          </View>
                        </View>
                      )}
                    </List>
                  </View>
                </If>
              )}
            </Each>
          </View>
        </Scroll>
        <If when={next() !== null}>
          <View class="items-center pb-4">
            <Button testID="pipe-more" label={t("pipeline.loadMore")} variant="secondary" size="sm" disabled={moreBusy()} onPress={() => { void loadMore(); }} />
          </View>
        </If>
      </If>

      <Modal open={creating()} title="Tạo deal" onClose={() => creating.set(false)}>
        <View class="gap-3">
          <Input testID="deal-lead" variant="search" autoFocus value={leadQuery()} placeholder="Tìm khách hàng…" onValue={(v) => { void searchLeads(v); }} />
          <Each of={leadRows()} key={(l) => String(l.id)}>
            {(l) => (
              <Button testID={`deal-pick-${l().id}`} label={`${l().name}${l().company ? ` · ${l().company}` : ""}`} variant="ghost" onPress={() => pick(l())} />
            )}
          </Each>
          <Input testID="deal-title" value={title()} placeholder="Tên deal" onValue={(v) => title.set(v)} />
          <View class="flex-row items-center gap-2">
            <View class="flex-1"><Input testID="deal-value" value={value()} placeholder="Giá trị" onValue={(v) => value.set(v)} /></View>
            <Chip testID="deal-cur-VND" label="VND" selected={currency() === "VND"} onPress={() => { value.set(valueAfterCurrencyChange(value(), "VND")); currency.set("VND"); }} />
            <Chip testID="deal-cur-USD" label="USD" selected={currency() === "USD"} onPress={() => { value.set(valueAfterCurrencyChange(value(), "USD")); currency.set("USD"); }} />
          </View>
          <View class="flex-row flex-wrap gap-2">
            <Each of={STAGES} key={(s) => s.key}>
              {(s) => <Chip testID={`deal-stage-${s().key}`} label={s().label} selected={stage() === s().key} onPress={() => stage.set(s().key)} />}
            </Each>
          </View>
          <If when={formError() !== null}>
            <Text testID="deal-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => creating.set(false)} />
            <Button testID="deal-save" label="Lưu" variant="primary" onPress={() => { void submitCreate(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xoá deal?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.title ?? ""}” sẽ bị xoá. Khách hàng vẫn được giữ.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="deal-confirm-del" variant="destructive" label="Xoá" onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </PageFrame>
  );
}
