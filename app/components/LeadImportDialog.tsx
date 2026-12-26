import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { importDataDir } from "../stores/core";
import { subscribeCoreEvents } from "../stores/coreEventSource";
import { ImportLeads } from "../stores/coreBridge";
import { categoriesPage, readPages } from "../stores/crmPages";
import { discardImportFile, pickImportFileNamed } from "../stores/importSpool";
import { Button, CategorySelect, Checkbox, Input, Modal, Select, type CategoryOption } from "../ui";
import {
  MAPPING_FIELDS,
  autoMap,
  emptyMapping,
  type ColumnMapping,
  type ImportInspection,
  type ImportProgress,
  type ImportSummary,
} from "../stores/leadCsv";
import { notify, report } from "../stores/toast";

const CONFLICTS = [
  { key: "skip", label: "Bỏ qua dòng trùng" },
  { key: "overwrite", label: "Ghi đè dòng trùng" },
  { key: "allow", label: "Cho phép dòng trùng" },
];

export interface LeadImportDialogProps {
  open: boolean;
  onClose: () => void;
  onImported: () => void;
}

/**
 * The importer's own sentence for a rejected file (a sheet over the row/column limit, an unreadable
 * sheet) is Vietnamese and says what to fix, so an `invalid_request` shows it instead of the generic one.
 */
export function importSay(e: unknown): Partial<Record<string, string>> {
  const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
  return code === "invalid_request" && typeof message === "string" && message !== "" ? { invalid_request: message } : {};
}

/** Choose a CSV/Excel file, map its columns, run the core's importer and show the summary. */
export function LeadImportDialog(props: LeadImportDialogProps) {
  // The staged copy of the picked file (`<dataDir>/import-spool/<uuid>.<ext>`): the file holds customers' personal
  // data, so this dialog deletes it as soon as it is not needed (a failed inspect, the end of an import, a new pick,
  // closing the dialog). `fileName` is the name the person picked, shown on screen only.
  const path = signal<string | null>(null);
  const fileName = signal<string | null>(null);
  // Bumped whenever the dialog is reset, so a pick that finishes afterwards knows it is stale and discards its copy.
  let epoch = 0;
  const inspection = signal<ImportInspection | null>(null);
  const mapping = signal<ColumnMapping>(emptyMapping());
  const conflict = signal("skip");
  const defaultStatus = signal("");
  const defaultCategoryId = signal<number | null>(null);
  const categories = signal<CategoryOption[]>([]);
  const normalizePhone = signal(true);
  const picking = signal(false);
  const running = signal(false);
  const progress = signal<ImportProgress | null>(null);
  const summary = signal<ImportSummary | null>(null);
  const error = signal<string | null>(null);

  const stop = subscribeCoreEvents((name, payload) => {
    if (name !== "lead-import-progress") return;
    const p = payload as Partial<ImportProgress> | null;
    if (p === null || typeof p.percentage !== "number") return;
    progress.set({
      processed_rows: typeof p.processed_rows === "number" ? p.processed_rows : 0,
      total_rows: typeof p.total_rows === "number" ? p.total_rows : 0,
      percentage: p.percentage,
    });
  });
  /** Deletes a staged copy. Best effort and never throws: a copy that is already gone counts as deleted. */
  const discard = async (file: string | null) => {
    if (file === null) return;
    try {
      await discardImportFile(file, await importDataDir());
    } catch {
      // The data folder could not be resolved; the engine/start-up sweep removes what is left.
    }
  };
  /**
   * Forgets the staged file and deletes its copy. With `only`, a screen that has since moved on to another file keeps
   * it: just the copy named by `only` is deleted.
   */
  const dropFile = (only?: string) => {
    if (only !== undefined && path() !== only) {
      void discard(only);
      return;
    }
    const file = path();
    path.set(null);
    fileName.set(null);
    inspection.set(null);
    mapping.set(emptyMapping());
    void discard(file);
  };
  cleanup(() => {
    stop();
    epoch += 1;
    void discard(path());
  });

  const loadCategories = async () => {
    try {
      categories.set((await readPages((after) => categoriesPage(after), 5)).items);
    } catch {
      categories.set([]);
    }
  };
  let wasOpen = false;
  effect(() => {
    const isOpen = props.open;
    if (isOpen && !wasOpen) {
      void loadCategories();
    }
    wasOpen = isOpen;
  });

  const reset = () => {
    epoch += 1;
    dropFile();
    inspection.set(null);
    mapping.set(emptyMapping());
    progress.set(null);
    summary.set(null);
    error.set(null);
    running.set(false);
    defaultStatus.set("");
    defaultCategoryId.set(null);
  };
  const close = () => {
    reset();
    props.onClose();
  };

  const inspect = async (file: string, sheet: string | null) => {
    error.set(null);
    summary.set(null);
    try {
      const found = (await ImportLeads.inspectFile(file, sheet ?? undefined)) as ImportInspection;
      inspection.set(found);
      mapping.set(autoMap(found.headers));
    } catch (e) {
      // A failed inspect must not leave the previous file's headers and mapping importable, nor its copy on disk.
      dropFile(file);
      const f = report(e, { retry: () => { void pick(); }, say: importSay(e) });
      if (f.action === "fix") error.set(f.message);
    }
  };
  const pick = async () => {
    if (picking()) return;
    picking.set(true);
    const mine = epoch;
    try {
      const chosen = await pickImportFileNamed(await importDataDir());
      if (chosen !== null) {
        if (mine !== epoch) {
          // The dialog was closed while the file was being staged.
          void discard(chosen.path);
          return;
        }
        // Choosing another file replaces (and deletes) the previous copy.
        const previous = path();
        path.set(chosen.path);
        fileName.set(chosen.name);
        if (previous !== null) void discard(previous);
        await inspect(chosen.path, null);
      }
    } catch (e) {
      const f = report(e, { retry: () => { void pick(); }, say: importSay(e) });
      if (f.action === "fix") error.set(f.message);
    } finally {
      picking.set(false);
    }
  };
  const pickSheet = (sheet: string) => {
    const file = path();
    if (file === null) return;
    const found = inspection();
    if (found !== null) inspection.set({ ...found, selected_sheet: sheet });
    void inspect(file, sheet);
  };
  const pickColumn = (key: keyof ColumnMapping, value: string | null) => {
    mapping.set({ ...mapping(), [key]: value === null || value === "" || value === "none" ? null : Number(value) });
  };
  const run = async () => {
    const file = path();
    const found = inspection();
    if (file === null || found === null || running()) return;
    if (mapping().name_col === null) {
      error.set("Cần chọn cột cho Tên khách.");
      return;
    }
    running.set(true);
    error.set(null);
    summary.set(null);
    progress.set({ processed_rows: 0, total_rows: found.total_rows_estimate, percentage: 0 });
    try {
      const result = (await ImportLeads.execute({
        file_path: file,
        sheet_name: found.selected_sheet,
        has_header: true,
        header_row_index: 0,
        mapping: mapping(),
        conflict_strategy: conflict(),
        default_category_id: defaultCategoryId(),
        default_status: defaultStatus().trim() || null,
        default_owner: null,
        default_currency: null,
        normalize_phone: normalizePhone(),
      })) as ImportSummary;
      summary.set(result);
      notify(`Đã nhập ${result.inserted} khách`, "success");
      props.onImported();
    } catch (e) {
      progress.set(null);
      const f = report(e, { retry: () => { void pick(); }, say: importSay(e) });
      if (f.action === "fix") error.set(f.message);
    } finally {
      running.set(false);
      // The import is over, whatever the result: the copy of the customer list goes now.
      dropFile(file);
    }
  };

  const headers = () => inspection()?.headers ?? [];
  const columnItems = () => [
    { value: "none", title: "— Không dùng —" },
    ...headers().map((header, index) => ({ value: String(index), title: header || `Cột ${index + 1}` })),
  ];
  const sheetName = () => inspection()?.selected_sheet ?? inspection()?.sheets[0] ?? "";

  return (
    <Modal
      open={props.open}
      title="Nhập khách từ tệp"
      onClose={close}
      class="m-auto h-[640px] max-h-full w-[760px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="min-h-0 flex-1 gap-3">
        <Scroll class="min-h-0 flex-1">
          <View class="gap-3">
            <View class="flex-row items-center gap-3 rounded-[8px] bg-inset p-3">
              <Button
                testID="import-pick"
                label="Chọn tệp CSV / Excel"
                icon="upload"
                variant="secondary"
                onPress={() => { void pick(); }}
              />
              <Text testID="import-file" class="min-w-0 flex-1 truncate text-[13px] text-ink-secondary">
                {fileName() ?? "Chưa chọn tệp"}
              </Text>
            </View>

            <If when={inspection() !== null}>
              <View class="gap-2">
                <Text testID="import-estimate" class="text-[13px] text-ink tabular-nums">
                  {`${inspection()?.file_type === "csv" ? "CSV" : "Excel"} · khoảng ${inspection()?.total_rows_estimate ?? 0} dòng`}
                </Text>
                <If when={(inspection()?.sheets.length ?? 0) > 1}>
                  <View class="w-64">
                    <Select
                      testID="import-sheet"
                      label="Chọn sheet"
                      items={(inspection()?.sheets ?? []).map((sheet) => ({ value: sheet, title: sheet }))}
                      value={sheetName()}
                      placeholder="Chọn sheet"
                      onValue={(value) => { if (value !== null) pickSheet(value); }}
                    />
                  </View>
                </If>
              </View>
            </If>

            <If when={inspection() !== null}>
              <View class="gap-3 rounded-[8px] bg-inset p-3">
                <Text class="text-xs font-medium text-ink-secondary">Ghép cột dữ liệu</Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={MAPPING_FIELDS} key={(f) => f.key}>
                    {(field) => (
                      <View class="w-[214px] gap-1">
                        <Text class="text-xs text-ink-secondary">{field().label}</Text>
                        <Select
                          testID={`import-map-${field().key}`}
                          label={field().label}
                          items={columnItems()}
                          value={mapping()[field().key] === null ? "none" : String(mapping()[field().key])}
                          placeholder="— Không dùng —"
                          onValue={(value) => pickColumn(field().key, value)}
                        />
                      </View>
                    )}
                  </Each>
                </View>

                <View class="flex-row flex-wrap items-center gap-3 pt-1">
                  <View class="w-56">
                    <Select
                      testID="import-conflict"
                      label="Xử lý dòng trùng"
                      items={CONFLICTS.map((c) => ({ value: c.key, title: c.label }))}
                      value={conflict()}
                      placeholder="Bỏ qua dòng trùng"
                      onValue={(value) => { conflict.set(value ?? "skip"); }}
                    />
                  </View>
                  <View class="w-56">
                    <CategorySelect
                      testID="import-category"
                      label="Danh mục mặc định"
                      categories={categories()}
                      value={defaultCategoryId()}
                      allowAll
                      allLabel="Không gắn danh mục"
                      onChange={(id) => defaultCategoryId.set(id)}
                    />
                  </View>
                  <View class="w-40">
                    <Input
                      testID="import-status"
                      value={defaultStatus()}
                      placeholder="Trạng thái mặc định"
                      onValue={(v) => defaultStatus.set(v)}
                    />
                  </View>
                  <Checkbox
                    testID="import-normalize"
                    checked={normalizePhone()}
                    onChange={(checked) => normalizePhone.set(checked)}
                    label="Chuẩn hoá SĐT"
                  />
                </View>
              </View>
            </If>

            <If when={progress() !== null}>
              <Text testID="import-progress" class="text-[13px] text-ink-secondary tabular-nums">
                {`Đang nhập ${progress()?.processed_rows ?? 0}/${progress()?.total_rows ?? 0} (${progress()?.percentage ?? 0}%)`}
              </Text>
            </If>
            <If when={summary() !== null}>
              <Text testID="import-summary" class="text-[13px] text-ink tabular-nums">
                {`Đã nhập ${summary()?.inserted ?? 0}, cập nhật ${summary()?.updated ?? 0}, bỏ qua ${summary()?.skipped_duplicates ?? 0}, lỗi ${summary()?.failed ?? 0} / ${summary()?.total_rows ?? 0} dòng`}
              </Text>
            </If>
            <If when={error() !== null}>
              <Text testID="import-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
            </If>
          </View>
        </Scroll>

        <View class="flex-row justify-end gap-2 border-t-[0.5px] border-edge pt-3">
          <Button testID="import-close" label="Đóng" onPress={close} />
          <Button
            testID="import-run"
            label="Nhập"
            variant="primary"
            disabled={running()}
            onPress={() => { void run(); }}
          />
        </View>
      </View>
    </Modal>
  );
}
