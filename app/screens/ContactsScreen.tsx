import { batch, List, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Leads, LeadsMore } from "../stores/coreBridge";
import { dealsPage, leadActivities, readPages } from "../stores/crmPages";
import { EmptyState, ErrorState, FOCUS, Icon, IconButton, Input, LoadingState, Page as PageFrame, ROW } from "../ui";
import { LeadDetail, money, validateLeadEdit, type Activity, type Deal, type Lead, type LeadEditDraft } from "../components/LeadDetail";
import { startCore, type Page } from "../stores/core";
import { pager } from "../stores/paged";
import { notify, report } from "../stores/toast";

const SORTS: { key: string; label: string; w: string }[] = [
  { key: "name", label: "Tên", w: "flex-[2]" },
  { key: "company", label: "Công ty", w: "flex-[2]" },
  { key: "owner", label: "Phụ trách", w: "flex-1" },
  { key: "value", label: "Giá trị", w: "flex-1" },
];

/** Contacts: the converted leads, searched and sorted in the core, with full LeadDetail edit & deal parity. */
export function ContactsScreen() {
  const search = signal("");
  const sort = signal("name");
  const desc = signal(false);
  const selected = signal<Lead | null>(null);
  const activities = signal<Activity[]>([]);
  const deals = signal<Deal[]>([]);
  const saving = signal(false);
  const editError = signal<string | null>(null);
  const editTrigger = signal(0);
  const failed = signal(false);

  const list = pager<Lead>(
    async (cursor) => {
      await startCore();
      const query = {
        search: search().trim() || undefined,
        status: "Converted",
        sort: sort(),
        descending: desc(),
      };
      return (await Leads.page(query, cursor, 50)) as Page<Lead>;
    },
    (e, retry) => { failed.set(true); report(e, { retry }); },
  );
  const reload = () => { failed.set(false); void list.reload(); };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const onSearch = (value: string) => {
    search.set(value);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(reload, 200);
  };
  const setSort = (key: string) => {
    if (sort() === key) desc.set(!desc());
    else { sort.set(key); desc.set(false); }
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
      deals.set([]);
      editError.set(null);
      if (opts?.edit) editTrigger.set(editTrigger() + 1);
      else editTrigger.set(0);
    });
    try {
      const [fresh, acts, leadDeals] = await Promise.all([
        Leads.details(lead.id),
        leadActivities<Activity>(lead.id, 50),
        readPages((after) => dealsPage<Deal>(lead.id, after), 5),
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
      if (next === "Converted") await open(lead);
      else closeDetail();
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
      if (draft.status !== "Converted") {
        closeDetail();
      } else {
        const fresh = (await Leads.details(lead.id)) as Lead;
        if (selected()?.id === lead.id) selected.set(fresh);
      }
      notify("Đã lưu liên hệ", "success");
      reload();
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

  reload();

  return (
    <View class="min-h-0 flex-1 flex-row bg-app">
      <PageFrame
        title="Danh bạ"
        subtitle={list.ready() ? `${list.items().length} / ${list.total()} liên hệ` : (failed() ? "Chưa tải được" : "Đang mở dữ liệu…")}
        subtitleTestID="contact-caption"
        actions={
          <IconButton testID="contact-refresh" icon="refresh-cw" label="Làm mới" tooltip="Làm mới" onPress={reload} />
        }
      >
        <View class="min-h-0 flex-1 gap-3 px-6 pb-6">
          <View class="flex-row flex-wrap items-center gap-2">
            <View class="w-72">
              <Input testID="contact-search" variant="search" value={search()} placeholder="Tìm liên hệ…" onValue={onSearch} />
            </View>
          </View>
          <View class="min-h-0 flex-1">
            <View class="flex-row items-center gap-3 border-b-[0.5px] border-edge px-3 py-2">
              <Each of={SORTS} key={(c) => c.key}>
                {(c) => (
                  <Base testID={`contact-sort-${c().key}`} accessibilityLabel={`Sắp xếp theo ${c().label}`}
                    class={`group ${c().w} min-w-0 flex-row items-center gap-1 cursor-pointer disabled:cursor-default ${ROW}`}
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
            <If when={!list.ready() && !failed()}><LoadingState rows={6} /></If>
            <If when={failed() && !list.ready()}>
              <ErrorState message="Chưa tải được danh bạ. Kiểm tra kết nối dữ liệu rồi thử lại." onRetry={reload} />
            </If>
            <If when={list.ready() && list.total() === 0}>
              <EmptyState icon="users" title="Không có liên hệ phù hợp" hint="Thử đổi từ khoá, hoặc chuyển một khách sang Converted." />
            </If>
            <List testID="contact-list" each={list.items()} keyExtractor={(l) => String(l.id)} estimatedItemSize={40}
              onLoadMore={() => { void list.more(); }} class="min-h-0 flex-1">
              {(row) => (
                <View class={`h-10 flex-row items-center gap-2 border-b-[0.5px] border-edge px-3 rounded-[6px] transition-colors duration-150 ease-out ${selected()?.id === row().id ? "bg-ink/8" : "hover:bg-ink/6 active:bg-ink/8"}`}>
                  <Base testID={`contact-row-${row().id}`} accessibilityLabel={row().name}
                    selected={selected()?.id === row().id}
                    onPress={() => { void open(row()); }}
                    class={`h-full min-w-0 flex-1 flex-row items-center gap-3 rounded-[6px] cursor-pointer disabled:cursor-default ${FOCUS}`}>
                    <Text class="min-w-0 flex-[2] truncate text-[13px] text-ink">{row().name}</Text>
                    <Text class="min-w-0 flex-[2] truncate text-[13px] text-ink-secondary">{row().company ?? ""}</Text>
                    <Text class="min-w-0 flex-1 truncate text-[13px] text-ink-secondary">{row().owner ?? ""}</Text>
                    <Text class="min-w-0 flex-1 truncate text-[13px] text-ink tabular-nums">{money(row().value, row().currency)}</Text>
                  </Base>
                  <View class="w-8 shrink-0 items-center justify-center">
                    <IconButton
                      testID={`contact-edit-${row().id}`}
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
            onSent={() => { const cur = selected(); if (cur !== null) void open(cur); }}
          />
        )}
      </If>
    </View>
  );
}
