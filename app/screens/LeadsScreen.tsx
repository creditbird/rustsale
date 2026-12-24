import { batch, List, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Leads, LeadsMore, Settings } from "../stores/coreBridge";
import { Badge, Button, Chip, EmptyState, ErrorState, FOCUS, Icon, IconButton, Input, LoadingState, Modal, Page as PageFrame, ROW, Select as UiSelect } from "../ui";
import { LeadDetail, STATUSES, tone, validateLeadEdit, type Activity, type Deal, type Lead, type LeadEditDraft } from "../components/LeadDetail";
import { LeadImportDialog } from "../components/LeadImportDialog";
import { startCore, type Page } from "../stores/core";
import { PAGE, categoriesPage, dealsPage, leadActivities, readPages } from "../stores/crmPages";
import { applyCurrency, formatDisplayAmount } from "../stores/currency";
import { t } from "../stores/i18n";
import { fetchAllLeads, saveLeadsCsv } from "../stores/leadCsv";
import { pager } from "../stores/paged";
import { notify, report } from "../stores/toast";

/** The lead panel lists this many activities (`LeadDetail` shows the first six). */
const ACTIVITIES_SHOWN = 6;
/** The category filter reads at most this many pages of 200 (1,000 categories); a person never makes that many. */
const CATEGORY_PAGES = 5;

/** The status column keeps room for the longest status pill ("Đang chăm sóc") so it never wraps, even at the 960 px minimum window. */
const STATUS_COL = "w-32 shrink-0";

/** Narrower than this and the owner and value headers run into each other, so the table keeps only the name, status
 * and edit columns. With the lead panel open it is 328 px at 960x600 and about 650 px at 1280x800. */
const COMPACT_TABLE_WIDTH = 600;

/** Columns a compact table drops; the lead panel next to it still shows the company. */
const SECONDARY_COLS = new Set(["company", "owner", "value"]);

const SORTS: { key: string; label: string; w: string }[] = [
  { key: "name", label: "Tên", w: "flex-[2]" },
  { key: "company", label: "Công ty", w: "flex-[2]" },
  { key: "status", label: "Trạng thái", w: STATUS_COL },
  { key: "owner", label: "Phụ trách", w: "flex-1" },
  { key: "value", label: "Giá trị", w: "flex-1" },
];

/** The value ranges the second filter row offers, in VND like the core's query. */
const VALUE_RANGES: { key: string; label: string; min?: number; max?: number }[] = [
  { key: "", label: "Mọi giá trị" },
  { key: "under10m", label: "Dưới 10 tr", max: 9_999_999 },
  { key: "10to50m", label: "10 – 50 tr", min: 10_000_000, max: 50_000_000 },
  { key: "above50m", label: "Trên 50 tr", min: 50_000_001 },
];

const ZALO_FILTERS: { key: string; label: string }[] = [
  { key: "", label: "Zalo: tất cả" },
  { key: "verified", label: "Có Zalo" },
  { key: "noZalo", label: "Không có Zalo" },
  { key: "unchecked", label: "Chưa kiểm tra" },
];

const OUTREACH_FILTERS: { key: string; label: string }[] = [
  { key: "", label: "Đã nhắn: tất cả" },
  { key: "reached", label: "Đã nhắn" },
  { key: "notReached", label: "Chưa nhắn" },
];

interface FilterSelectProps {
  testID: string;
  value: string;
  title: string;
  items: { value: string; title: string }[];
  onChange: (value: string) => void;
}

/** One dropdown of the filter row: the trigger names the current choice, each item has its id. */
function FilterSelect(props: FilterSelectProps) {
  return (
    <View class="w-44">
      <UiSelect testID={props.testID}
        label={props.title}
        items={props.items}
        value={props.value}
        placeholder={props.title}
        onValue={(value) => props.onChange(value ?? "")} />
    </View>
  );
}

/** Leads: a cursor-paged table filtered and sorted in the core, a detail panel and an add dialog. */
export function LeadsScreen() {
  const tableWidth = signal(0);
  const compact = () => tableWidth() > 0 && tableWidth() < COMPACT_TABLE_WIDTH;
  const secondary = () => (compact() ? "hidden" : "");
  const search = signal("");
  const status = signal("");
  const owner = signal("");
  const valueKey = signal("");
  const zalo = signal("");
  const outreach = signal("");
  const owners = signal<string[]>([]);
  const sort = signal("name");
  const desc = signal(false);
  const categoryId = signal<number | null>(null);
  const categories = signal<{ id: number; name: string }[]>([]);
  const saving = signal(false);
  const editError = signal<string | null>(null);
  const editTrigger = signal(0);
  const selected = signal<Lead | null>(null);
  const activities = signal<Activity[]>([]);
  const deals = signal<Deal[]>([]);
  const adding = signal(false);
  const newName = signal("");
  const newCompany = signal("");
  const formError = signal<string | null>(null);
  const failed = signal(false);
  const importOpen = signal(false);
  const exporting = signal(false);

  const query = () => {
    const range = VALUE_RANGES.find((r) => r.key === valueKey());
    return {
      search: search().trim() || undefined,
      status: status() || undefined,
      categoryId: categoryId() ?? undefined,
      owner: owner() || undefined,
      minValue: range?.min,
      maxValue: range?.max,
      zalo: zalo() || undefined,
      zaloReached: outreach() === "" ? undefined : outreach() === "reached",
      sort: sort(),
      descending: desc(),
    };
  };

  const list = pager<Lead>(
    async (cursor) => {
      await startCore();
      return (await Leads.page(query(), cursor, 50)) as Page<Lead>;
    },
    (e, retry) => { failed.set(true); report(e, { retry }); },
  );
  const reload = () => { failed.set(false); void list.reload(); };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const onSearch = (v: string) => {
    search.set(v);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(reload, 200);
  };
  const setSort = (key: string) => {
    if (sort() === key) desc.set(!desc());
    else { sort.set(key); desc.set(false); }
    reload();
  };
  const pickOwner = (name: string) => { owner.set(name); reload(); };
  const pickValue = (key: string) => { valueKey.set(key); reload(); };
  const pickZalo = (key: string) => { zalo.set(key); reload(); };
  const pickOutreach = (key: string) => { outreach.set(key); reload(); };
  const clearFilters = () => {
    search.set(""); status.set(""); categoryId.set(null); owner.set(""); valueKey.set("");
    zalo.set(""); outreach.set("");
    reload();
  };
  const refreshAll = () => {
    reload();
    void loadCategories();
    void loadOwners();
  };
  const loadOwners = async () => {
    try {
      await startCore();
      owners.set((await Leads.owners()) as string[]);
    } catch (e) {
      report(e, { retry: () => { void loadOwners(); } });
    }
  };

  const loadCategories = async () => {
    try {
      await startCore();
      categories.set((await readPages((after) => categoriesPage(after), CATEGORY_PAGES)).items);
    } catch (e) {
      report(e, { retry: () => { void loadCategories(); } });
    }
  };
  const pickCategory = (id: number | null) => {
    categoryId.set(id);
    reload();
  };

  const closeDetail = () => {
    batch(() => {
      selected.set(null);
      editTrigger.set(0);
      editError.set(null);
    });
  };

  const open = async (lead: Lead, opts?: { edit?: boolean }) => {
    batch(() => {
      selected.set(lead);
      activities.set([]);
      editError.set(null);
      deals.set([]);
      if (opts?.edit) editTrigger.set(editTrigger() + 1);
      else editTrigger.set(0);
    });
    try {
      // One call per panel part, each one page: the lead, its first activities, and its own deals (never every deal).
      const [fresh, acts, leadDeals] = await Promise.all([
        Leads.details(lead.id),
        leadActivities<Activity>(lead.id, ACTIVITIES_SHOWN),
        dealsPage<Deal>(lead.id, null, PAGE),
      ]);
      if (selected()?.id === lead.id) {
        selected.set(fresh as Lead);
        activities.set(acts);
        deals.set(leadDeals.items);
      }
    } catch (e) {
      report(e, { refresh: () => { closeDetail(); reload(); }, retry: () => { void open(lead, opts); } });
    }
  };
  const setStatus = async (lead: Lead, next: string) => {
    try {
      await Leads.updateStatus(lead.id, next);
      notify(`Đã chuyển sang ${next}`, "success");
      await open(lead);
      reload();
    } catch (e) {
      report(e, { refresh: () => { closeDetail(); reload(); }, retry: () => { void setStatus(lead, next); } });
    }
  };
  const saveLead = async (draft: LeadEditDraft): Promise<boolean> => {
    const lead = selected();
    if (lead === null || saving()) return false;
    const problem = validateLeadEdit(draft);
    if (problem !== null) { editError.set(problem); return false; }
    saving.set(true);
    editError.set(null);
    try {
      await LeadsMore.update({
        id: lead.id,
        name: draft.name,
        company: draft.company,
        status: draft.status,
        value: draft.value,
        owner: draft.owner,
        email: draft.email,
        phone: draft.phone,
        about: draft.about,
        address: draft.address,
        currency: draft.currency,
      });
      const fresh = (await Leads.details(lead.id)) as Lead;
      if (selected()?.id === lead.id) selected.set(fresh);
      notify("Đã lưu khách", "success");
      reload();
      void loadOwners();
      return true;
    } catch (e) {
      const f = report(e, {
        refresh: () => { closeDetail(); reload(); },
        retry: () => { void saveLead(draft); },
      });
      if (f.action === "fix") editError.set(f.message);
      return false;
    } finally {
      saving.set(false);
    }
  };

  const submitAdd = async () => {
    if (newName().trim() === "") { formError.set("Cần nhập tên khách."); return; }
    try {
      await Leads.add({ name: newName().trim(), company: newCompany().trim() || undefined, status: "New" });
      adding.set(false);
      newName.set(""); newCompany.set("");
      notify("Đã thêm khách", "success");
      reload();
    } catch (e) {
      const f = report(e, { retry: () => { void submitAdd(); } });
      if (f.action === "fix") formError.set(f.message);
    }
  };
  const exportCsv = async () => {
    if (exporting()) return;
    exporting.set(true);
    try {
      const rows = await fetchAllLeads(query());
      if (rows.length === 0) {
        notify("Không có khách nào để xuất", "warning");
        return;
      }
      const saved = await saveLeadsCsv(rows);
      if (saved !== null) notify(`Đã lưu ${rows.length} khách tại ${saved}`, "success");
    } catch (e) {
      report(e, { retry: () => { void exportCsv(); } });
    } finally {
      exporting.set(false);
    }
  };

  reload();
  loadCategories();
  loadOwners();
  void startCore().then(() => Settings.currency()).then(applyCurrency).catch(() => undefined);

  return (
    <View class="flex-1 flex-row">
      <PageFrame
        title={t("leads.title")}
        subtitle={list.ready() ? `${list.items().length} / ${list.total()} khách` : (failed() ? "Chưa tải được" : "Đang mở dữ liệu…")}
        subtitleTestID="lead-caption"
        actions={
          <View class="flex-row items-center gap-1.5">
            <IconButton testID="lead-import-open" icon="upload" label={t("leads.import")} tooltip={t("leads.import")} onPress={() => importOpen.set(true)} />
            <IconButton testID="lead-export" icon="download" label={t("leads.export")} tooltip={t("leads.export")} disabled={exporting()} onPress={() => { void exportCsv(); }} />
            <IconButton testID="lead-refresh" icon="refresh-cw" label={t("leads.refresh")} tooltip={t("leads.refresh")} onPress={refreshAll} />
            <Button testID="lead-add" label={t("leads.addLead")} icon="plus" variant="primary" size="sm" onPress={() => { formError.set(null); adding.set(true); }} />
          </View>
        }
      >
        <View class="min-h-0 flex-1 gap-3 px-6 pb-6">
          <View class="flex-row flex-wrap items-center gap-2">
            <View class="w-72">
              <Input testID="lead-search" variant="search" value={search()} placeholder={t("leads.searchPlaceholder")} onValue={onSearch} />
            </View>
            <Chip testID="status-all" label={t("leads.all")} selected={status() === ""}
              onPress={() => { status.set(""); reload(); }} />
            <Each of={STATUSES} key={(s) => s}>
              {(s) => (
                <Chip testID={`status-${s()}`} label={s()} selected={status() === s()}
                  onPress={() => { status.set(s()); reload(); }} />
              )}
            </Each>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-xs text-ink-secondary">{t("leads.categoryLabel")}</Text>
            <Chip testID="lead-cat-all" label={t("leads.all")} selected={categoryId() === null}
              onPress={() => pickCategory(null)} />
            <Each of={categories()} key={(c) => String(c.id)}>
              {(c) => (
                <Chip testID={`lead-cat-${c().id}`} label={c().name}
                  selected={categoryId() === c().id}
                  onPress={() => pickCategory(c().id)} />
              )}
            </Each>
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <FilterSelect testID="lead-filter-owner"
              title={owner() || "Tất cả phụ trách"}
              value={owner()}
              items={[{ value: "", title: "Tất cả phụ trách" },
                ...owners().map((name) => ({ value: name, title: name }))]}
              onChange={pickOwner} />
            <FilterSelect testID="lead-filter-value"
              title={VALUE_RANGES.find((r) => r.key === valueKey())?.label ?? "Mọi giá trị"}
              value={valueKey()}
              items={VALUE_RANGES.map((r) => ({ value: r.key, title: r.label }))}
              onChange={pickValue} />
            <FilterSelect testID="lead-filter-zalo"
              title={ZALO_FILTERS.find((r) => r.key === zalo())?.label ?? "Zalo: tất cả"}
              value={zalo()}
              items={ZALO_FILTERS.map((r) => ({ value: r.key, title: r.label }))}
              onChange={pickZalo} />
            <FilterSelect testID="lead-filter-outreach"
              title={OUTREACH_FILTERS.find((r) => r.key === outreach())?.label ?? "Đã nhắn: tất cả"}
              value={outreach()}
              items={OUTREACH_FILTERS.map((r) => ({ value: r.key, title: r.label }))}
              onChange={pickOutreach} />
            <Button testID="lead-filter-clear" label={t("leads.clearFilters")} size="sm" variant="ghost"
              onPress={clearFilters} />
          </View>
          <View testID="lead-table" class="min-h-0 flex-1" onLayout={({ bounds }) => tableWidth.set(bounds.size.width)}>
            <View class="flex-row items-center gap-3 border-b-[0.5px] border-edge px-3 py-2">
              <Each of={SORTS} key={(c) => c.key}>
                {(c) => (
                  <Base testID={`sort-${c().key}`} accessibilityLabel={`Sắp xếp theo ${c().label}`}
                    class={`group ${c().w} ${SECONDARY_COLS.has(c().key) ? secondary() : ""} min-w-0 flex-row items-center gap-1 cursor-pointer disabled:cursor-default ${ROW}`}
                    onPress={() => setSort(c().key)}>
                    <Text class="truncate text-xs font-medium text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink">{c().label}</Text>
                    <If when={sort() === c().key}>
                      <Icon name={desc() ? "chevron-down" : "chevron-up"} size={12} />
                    </If>
                  </Base>
                )}
              </Each>
              <View class="w-8 shrink-0" />
            </View>
            <If when={!list.ready() && !failed()}><LoadingState rows={8} /></If>
            <If when={failed() && !list.ready()}>
              <ErrorState message="Chưa tải được danh sách khách. Kiểm tra kết nối dữ liệu rồi thử lại." onRetry={reload} />
            </If>
            <If when={list.ready() && list.total() === 0}>
              <EmptyState icon="users" title="Không có khách phù hợp" hint="Thử bỏ bớt bộ lọc hoặc đổi từ khoá." />
            </If>
            <List testID="lead-list" each={list.items()} keyExtractor={(l) => String(l.id)} estimatedItemSize={40}
              onLoadMore={() => { void list.more(); }} class="min-h-0 flex-1">
              {(row) => (
                <View class={`h-10 flex-row items-center gap-2 border-b-[0.5px] border-edge px-3 rounded-[6px] transition-colors duration-150 ease-out ${selected()?.id === row().id ? "bg-ink/8" : "hover:bg-ink/6 active:bg-ink/8"}`}>
                  <Base testID={`lead-row-${row().id}`} accessibilityLabel={row().name}
                    selected={selected()?.id === row().id}
                    onPress={() => { void open(row()); }}
                    class={`h-full min-w-0 flex-1 flex-row items-center gap-3 rounded-[6px] cursor-pointer disabled:cursor-default ${FOCUS}`}>
                    <Text class="min-w-0 flex-[2] truncate text-[13px] text-ink">{row().name}</Text>
                    <Text testID={`lead-company-${row().id}`} class={`min-w-0 flex-[2] truncate text-[13px] text-ink-secondary ${secondary()}`}>{row().company ?? ""}</Text>
                    <View class={`min-w-0 ${STATUS_COL}`}><Badge label={row().status} tone={tone(row().status)} /></View>
                    <Text class={`min-w-0 flex-1 truncate text-[13px] text-ink-secondary ${secondary()}`}>{row().owner ?? ""}</Text>
                    <Text testID={`lead-value-${row().id}`} class={`min-w-0 flex-1 truncate text-[13px] text-ink tabular-nums ${secondary()}`}>{formatDisplayAmount(row().value, row().currency)}</Text>
                  </Base>
                  <View class="w-8 shrink-0 items-center justify-center">
                    <IconButton
                      testID={`lead-edit-${row().id}`}
                      icon="pencil"
                      label="Chỉnh sửa"
                      tooltip="Chỉnh sửa"
                      onPress={() => { void open(row(), { edit: true }); }}
                    />
                  </View>
                </View>
              )}
            </List>
          </View>
        </View>
      </PageFrame>
      <If when={selected()}>
        {(lead) => (
          <LeadDetail
            lead={lead}
            activities={activities}
            deals={deals}
            editTrigger={() => editTrigger()}
            onClose={closeDetail}
            onStatus={(next) => { void setStatus(lead(), next); }}
            onSave={saveLead}
            saving={() => saving()}
            saveError={() => editError()}
            onSent={() => { const lead = selected(); if (lead !== null) void open(lead); }}
          />
        )}
      </If>
      <Modal open={adding()} title="Thêm khách" onClose={() => adding.set(false)}>
        <View class="gap-3">
          <Input testID="new-lead-name" value={newName()} placeholder="Tên khách" onValue={(v) => newName.set(v)} />
          <Input testID="new-lead-company" value={newCompany()} placeholder="Công ty" onValue={(v) => newCompany.set(v)} />
          <If when={formError()}>{(m) => <Text testID="lead-form-error" class="text-[13px] text-danger">{m()}</Text>}</If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => adding.set(false)} />
            <Button testID="new-lead-save" label="Lưu" variant="primary" onPress={() => { void submitAdd(); }} />
          </View>
        </View>
      </Modal>
      <LeadImportDialog open={importOpen()} onClose={() => importOpen.set(false)} onImported={refreshAll} />
    </View>
  );
}
