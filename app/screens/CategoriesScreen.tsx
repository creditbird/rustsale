import { computed, List, Scroll, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Categories, Leads } from "../stores/coreBridge";
import { Badge, Button, EmptyState, ErrorState, Icon, IconButton, Input, LoadingState, Modal, ROW, Tooltip } from "../ui";
import { tone, type Lead } from "../components/LeadDetail";
import { startCore, type Page } from "../stores/core";
import { PAGE, categoriesPage, categoryLeadsPage, readPages } from "../stores/crmPages";
import { notify, report } from "../stores/toast";

interface Category { id: number; name: string }

/** The category list reads at most this many pages of 200 (1,000 categories); a person never makes that many. */
const CATEGORY_PAGES = 5;

/** Below this content width (e.g. 960x600 window with sidebar open), narrow the left pane from 320px to 256px. */
const COMPACT_SIDEBAR_THRESHOLD = 860;

const LEAD_COLUMNS: { key: string; label: string; w: string }[] = [
  { key: "name", label: "Tên", w: "flex-[2]" },
  { key: "company", label: "Công ty", w: "flex-[2]" },
  { key: "phone", label: "Điện thoại", w: "flex-1" },
  { key: "status", label: "Trạng thái", w: "w-32 shrink-0" },
];

/** Categories: responsive searchable sidebar on the left, compact add/filter toolbar + customer table on the right. */
export function CategoriesScreen() {
  const screenWidth = signal(0);
  const compactSidebar = () => screenWidth() > 0 && screenWidth() < COMPACT_SIDEBAR_THRESHOLD;
  const categories = signal<Category[]>([]);
  const catSearch = signal("");
  const ready = signal(false);
  const failed = signal(false);
  const selectedId = signal<number | null>(null);
  const leads = signal<Lead[]>([]);
  const leadsFilter = signal("");
  const leadsReady = signal(false);
  const leadsFailed = signal(false);
  /** The cursor of the next page of the open category's leads, or null when every lead is loaded. */
  const leadsNext = signal<number | null>(null);
  const leadsMoreBusy = signal(false);
  const creating = signal(false);
  const newName = signal("");
  const formError = signal<string | null>(null);
  const removing = signal<Category | null>(null);
  const addSearch = signal("");
  const addRows = signal<Lead[]>([]);
  const adding = signal(false);
  const saving = signal(false);
  const removingLead = signal(false);

  const filteredCategories = computed(() => {
    const q = catSearch().trim().toLowerCase();
    if (q === "") return categories();
    return categories().filter((c) => c.name.toLowerCase().includes(q));
  });

  const selectedCategory = computed(() => categories().find((c) => c.id === selectedId()) ?? null);

  const filteredLeads = computed(() => {
    const q = leadsFilter().trim().toLowerCase();
    if (q === "") return leads();
    return leads().filter((l) =>
      l.name.toLowerCase().includes(q)
      || (l.company ?? "").toLowerCase().includes(q)
      || (l.phone ?? "").toLowerCase().includes(q)
      || (l.email ?? "").toLowerCase().includes(q),
    );
  });

  const available = computed(() => addRows().filter((r) => !leads().some((l) => l.id === r.id)));

  const countText = () => {
    const total = categories().length;
    if (catSearch().trim() === "") return `${total} danh mục`;
    return `${filteredCategories().length} / ${total} danh mục`;
  };

  const detailCaption = () => {
    if (!leadsReady()) return "Đang mở…";
    if (leadsFailed()) return "Chưa tải được";
    const suffix = leadsNext() !== null ? "+" : "";
    if (leadsFilter().trim() !== "") return `${filteredLeads().length} / ${leads().length}${suffix} khách`;
    return `${leads().length}${suffix} khách`;
  };

  const loadCategories = async () => {
    try {
      await startCore();
      categories.set((await readPages((after) => categoriesPage(after), CATEGORY_PAGES)).items);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void loadCategories(); } });
    } finally {
      ready.set(true);
    }
  };

  const loadLeads = async (id: number) => {
    leadsReady.set(false);
    leadsFailed.set(false);
    try {
      const page = await categoryLeadsPage<Lead>(id, null, PAGE);
      if (selectedId() !== id) return;
      leads.set(page.items);
      leadsNext.set(page.nextCursor);
      leadsFailed.set(false);
    } catch (e) {
      if (selectedId() !== id) return;
      leadsFailed.set(true);
      report(e, {
        refresh: () => { selectedId.set(null); leads.set([]); void loadCategories(); },
        retry: () => { void loadLeads(id); },
      });
    } finally {
      if (selectedId() === id) leadsReady.set(true);
    }
  };

  /** Appends the next page of the open category's customers (the "Tải thêm" button). */
  const loadMoreLeads = async () => {
    const id = selectedId();
    const after = leadsNext();
    if (id === null || after === null || leadsMoreBusy()) return;
    leadsMoreBusy.set(true);
    try {
      const page = await categoryLeadsPage<Lead>(id, after, PAGE);
      if (selectedId() !== id) return;
      leads.set(leads().concat(page.items));
      leadsNext.set(page.nextCursor);
    } catch (e) {
      if (selectedId() === id) report(e, { retry: () => { void loadMoreLeads(); } });
    } finally {
      leadsMoreBusy.set(false);
    }
  };

  const select = (category: Category) => {
    selectedId.set(category.id);
    leads.set([]);
    leadsNext.set(null);
    leadsFilter.set("");
    addSearch.set("");
    addRows.set([]);
    void loadLeads(category.id);
  };

  const openCreate = () => {
    newName.set("");
    formError.set(null);
    creating.set(true);
  };
  const submitCreate = async () => {
    if (saving()) return;
    if (newName().trim() === "") { formError.set("Cần nhập tên danh mục."); return; }
    saving.set(true);
    try {
      await Categories.create(newName().trim());
      creating.set(false);
      notify("Đã tạo danh mục", "success");
      await loadCategories();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const isDuplicate = /UNIQUE constraint|already exists|duplicate/iu.test(msg);
      const f = report(e, {
        retry: () => { void submitCreate(); },
        say: isDuplicate
          ? { invalid_request: "Tên danh mục đã tồn tại.", conflict: "Tên danh mục đã tồn tại." }
          : undefined,
      });
      if (f.action === "fix" || isDuplicate) formError.set(f.message);
    } finally {
      saving.set(false);
    }
  };
  const confirmRemove = async () => {
    const category = removing();
    removing.set(null);
    if (!category) return;
    try {
      await Categories.delete(category.id);
      notify("Đã xoá danh mục", "success");
    } catch (e) {
      report(e, {
        refresh: () => { void loadCategories(); },
        retry: () => { removing.set(category); },
      });
    }
    if (selectedId() === category.id) {
      selectedId.set(null);
      leads.set([]);
      leadsFilter.set("");
    }
    await loadCategories();
  };

  const searchAdd = (value: string) => {
    addSearch.set(value);
    void loadAddRows(value);
  };
  const loadAddRows = async (query: string) => {
    if (query.trim() === "") { addRows.set([]); return; }
    try {
      await startCore();
      const page = (await Leads.page({ search: query.trim(), sort: "name" }, null, 20)) as Page<Lead>;
      if (addSearch() === query) addRows.set(page.items);
    } catch (e) {
      if (addSearch() === query) report(e, { retry: () => { void loadAddRows(query); } });
    }
  };
  const addLead = async (lead: Lead) => {
    const id = selectedId();
    if (id === null || adding()) return;
    adding.set(true);
    try {
      await Categories.addLeads([lead.id], id);
      notify("Đã thêm khách vào danh mục", "success");
      addRows.set(addRows().filter((r) => r.id !== lead.id));
      await loadLeads(id);
    } catch (e) {
      report(e, {
        refresh: () => { void loadLeads(id); },
        retry: () => { void addLead(lead); },
      });
    } finally {
      adding.set(false);
    }
  };
  const removeLead = async (lead: Lead) => {
    const id = selectedId();
    if (id === null || removingLead()) return;
    removingLead.set(true);
    try {
      await Categories.removeLeads([lead.id], id);
      notify("Đã bỏ khách khỏi danh mục", "success");
      await loadLeads(id);
    } catch (e) {
      report(e, {
        refresh: () => { void loadLeads(id); },
        retry: () => { void removeLead(lead); },
      });
    } finally {
      removingLead.set(false);
    }
  };

  void loadCategories();

  return (
    <View
      class="min-h-0 flex-1 flex-row bg-app"
      onLayout={({ bounds }) => screenWidth.set(bounds.size.width)}
    >
      <View
        class={`${compactSidebar() ? "w-64" : "w-80"} shrink-0 gap-3 border-r-[0.5px] border-edge bg-panel p-4`}
      >
        <View class="flex-row items-start justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-[20px] font-semibold text-ink">Danh mục</Text>
            <Text testID="cat-count" class="text-xs text-ink-secondary tabular-nums">
              {ready() ? countText() : "Đang mở…"}
            </Text>
          </View>
          <Button testID="cat-create" label="Tạo" icon="plus" variant="primary" size="sm" onPress={openCreate} />
        </View>
        <Input
          testID="cat-search"
          variant="search"
          value={catSearch()}
          placeholder="Tìm danh mục…"
          onValue={(v) => catSearch.set(v)}
        />
        <View class="min-h-0 flex-1">
          <If when={!ready()}><LoadingState rows={5} /></If>
          <If when={ready() && failed() && categories().length === 0}>
            <ErrorState message="Chưa tải được danh mục. Thử lại." onRetry={() => { void loadCategories(); }} />
          </If>
          <If when={ready() && !failed() && categories().length === 0}>
            <EmptyState icon="inbox" title="Chưa có danh mục" hint="Bấm “Tạo” để thêm danh mục đầu tiên." />
          </If>
          <If when={ready() && !failed() && categories().length > 0 && filteredCategories().length === 0}>
            <EmptyState icon="search" title="Không tìm thấy danh mục" hint="Thử từ khoá khác hoặc tạo danh mục mới." />
          </If>
          <List testID="cat-list" each={filteredCategories()} keyExtractor={(c) => String(c.id)} estimatedItemSize={40} class="min-h-0 flex-1">
            {(row) => (
              <View testID={`cat-row-${row().id}`} class="flex-row items-center gap-1 py-0.5">
                <Base
                  testID={`cat-open-${row().id}`}
                  accessibilityLabel={row().name}
                  selected={selectedId() === row().id}
                  tooltip={<Tooltip text={row().name} placement="right" delay={300} />}
                  onPress={() => select(row())}
                  class={`h-9 min-w-0 flex-1 flex-row items-center gap-2 px-2.5 cursor-pointer disabled:cursor-default ${ROW}`}
                >
                  <Icon
                    name="tag"
                    size={14}
                    class={`shrink-0 ${selectedId() === row().id ? "tint-accent" : "tint-ink-tertiary"}`}
                  />
                  <Text
                    class={`min-w-0 flex-1 truncate text-[13px] ${selectedId() === row().id ? "font-medium text-ink" : "text-ink"}`}
                  >
                    {row().name}
                  </Text>
                </Base>
                <View class="shrink-0">
                  <IconButton
                    testID={`cat-del-${row().id}`}
                    icon="trash-2"
                    iconSize={14}
                    label="Xoá danh mục"
                    tooltip="Xoá danh mục"
                    iconClass="tint-ink-tertiary transition-colors duration-150 ease-out group-hover:tint-danger"
                    class="group hover:bg-danger/10"
                    onPress={() => removing.set(row())}
                  />
                </View>
              </View>
            )}
          </List>
        </View>
      </View>

      <View class={`min-w-0 flex-1 gap-3 ${compactSidebar() ? "p-4" : "p-6"}`}>
        <If when={selectedId() === null}>
          <EmptyState icon="inbox" title="Chọn một danh mục" hint="Chọn danh mục bên trái để xem khách hàng, hoặc tạo danh mục mới." />
        </If>
        <If when={selectedId() !== null}>
          <View class="min-h-0 flex-1 gap-3">
            <View class="flex-row items-center justify-between gap-3">
              <View
                tooltip={<Tooltip text={selectedCategory()?.name ?? ""} placement="bottom" delay={250} />}
                class="min-w-0 flex-1 flex-row items-center gap-2"
              >
                <Icon name="tag" size={16} class="shrink-0 tint-accent" />
                <Text testID="cat-detail-name" class="min-w-0 flex-1 truncate text-[20px] font-semibold text-ink">
                  {selectedCategory()?.name ?? ""}
                </Text>
              </View>
              <Text testID="cat-caption" class="shrink-0 text-xs text-ink-secondary tabular-nums">
                {detailCaption()}
              </Text>
            </View>

            <View class="gap-2">
              <View class="flex-row flex-wrap items-center gap-2">
                <View class="min-w-[180px] flex-1">
                  <Input
                    testID="cat-add-search"
                    variant="search"
                    value={addSearch()}
                    placeholder="Tìm & thêm khách vào danh mục…"
                    onValue={searchAdd}
                  />
                </View>
                <View class={`${compactSidebar() ? "w-44" : "w-56"} shrink-0`}>
                  <Input
                    testID="cat-leads-filter"
                    variant="search"
                    value={leadsFilter()}
                    placeholder="Lọc khách trong danh mục…"
                    onValue={(v) => leadsFilter.set(v)}
                  />
                </View>
              </View>
              <If when={addSearch().trim() !== ""}>
                <View testID="cat-add-results" class="max-h-[200px] gap-1 rounded-[8px] border border-edge bg-inset p-2">
                  <If when={available().length === 0}>
                    <Text class="px-2 py-1 text-[13px] text-ink-secondary">Không còn khách nào để thêm.</Text>
                  </If>
                  <If when={available().length > 0}>
                    <Scroll class="max-h-[180px]">
                      <View class="gap-1">
                        <Each of={available()} key={(l) => String(l.id)}>
                          {(l) => (
                            <View class="flex-row items-center gap-2 rounded-[6px] px-2 py-1 transition-colors duration-150 ease-out hover:bg-ink/6">
                              <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{l().name}</Text>
                              <Text class="min-w-0 truncate text-[13px] text-ink-secondary">{l().company ?? ""}</Text>
                              <IconButton
                                testID={`cat-add-${l().id}`}
                                icon="plus"
                                label="Thêm vào danh mục"
                                tooltip="Thêm vào danh mục"
                                onPress={() => { void addLead(l()); }}
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    </Scroll>
                  </If>
                </View>
              </If>
            </View>

            <View class="min-h-0 flex-1">
              <View class="flex-row items-center gap-3 border-b-[0.5px] border-edge px-3 py-2">
                <Each of={LEAD_COLUMNS} key={(c) => c.key}>
                  {(c) => (
                    <View class={`${c().w} ${c().key === "phone" && compactSidebar() ? "hidden" : ""} min-w-0`}>
                      <Text class="truncate text-xs font-medium text-ink-secondary">{c().label}</Text>
                    </View>
                  )}
                </Each>
                <View class="w-10 shrink-0" />
              </View>
              <If when={!leadsReady()}><LoadingState rows={4} /></If>
              <If when={leadsReady() && leadsFailed() && leads().length === 0}>
                <ErrorState message="Chưa tải được danh sách khách của danh mục này." onRetry={() => { const id = selectedId(); if (id !== null) void loadLeads(id); }} />
              </If>
              <If when={leadsReady() && !leadsFailed() && leads().length === 0}>
                <EmptyState icon="users" title="Danh mục chưa có khách" hint="Dùng ô tìm phía trên để thêm khách vào danh mục." />
              </If>
              <If when={leadsReady() && !leadsFailed() && leads().length > 0 && filteredLeads().length === 0}>
                <EmptyState icon="search" title="Không tìm thấy khách phù hợp" hint="Thử đổi từ khoá lọc hoặc xoá bộ lọc." />
              </If>
              <List testID="cat-leads" each={filteredLeads()} keyExtractor={(l) => String(l.id)} estimatedItemSize={40} class="min-h-0 flex-1">
                {(row) => (
                  <View
                    testID={`cat-lead-${row().id}`}
                    class="h-10 flex-row items-center gap-3 rounded-[6px] border-b-[0.5px] border-edge px-3 transition-colors duration-150 ease-out hover:bg-ink/6"
                  >
                    <Text class="min-w-0 flex-[2] truncate text-[13px] text-ink">{row().name}</Text>
                    <Text class="min-w-0 flex-[2] truncate text-[13px] text-ink-secondary">{row().company ?? ""}</Text>
                    <Text class={`min-w-0 flex-1 truncate text-[13px] text-ink-secondary tabular-nums ${compactSidebar() ? "hidden" : ""}`}>{row().phone ?? "—"}</Text>
                    <View class="min-w-0 w-32 shrink-0"><Badge label={row().status} tone={tone(row().status)} /></View>
                    <View class="w-10 shrink-0 items-end">
                      <IconButton
                        testID={`cat-remove-${row().id}`}
                        icon="x"
                        iconSize={14}
                        label="Bỏ khỏi danh mục"
                        tooltip="Bỏ khỏi danh mục"
                        onPress={() => { void removeLead(row()); }}
                      />
                    </View>
                  </View>
                )}
              </List>
              <If when={leadsNext() !== null}>
                <View class="items-center pt-2">
                  <Button testID="cat-leads-more" label="Tải thêm" variant="secondary" size="sm" disabled={leadsMoreBusy()} onPress={() => { void loadMoreLeads(); }} />
                </View>
              </If>
            </View>
          </View>
        </If>
      </View>

      <Modal open={creating()} title="Tạo danh mục" onClose={() => creating.set(false)}>
        <View class="gap-3">
          <Input testID="cat-name" autoFocus value={newName()} placeholder="Tên danh mục" onValue={(v) => newName.set(v)} onSubmit={() => { void submitCreate(); }} />
          <If when={formError() !== null}>
            <Text testID="cat-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => creating.set(false)} />
            <Button testID="cat-save" label="Lưu" variant="primary" onPress={() => { void submitCreate(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xoá danh mục?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.name ?? ""}” sẽ bị xoá. Khách hàng vẫn được giữ.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="cat-confirm-del" variant="destructive" label="Xoá" onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}
