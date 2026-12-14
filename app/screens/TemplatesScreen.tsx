import { computed, Scroll, Text, View, signal } from "nsh";
import { TextView } from "nsh/base";
import { Templates } from "../stores/coreBridge";
import { Badge, Button, CARD, Chip, EmptyState, ErrorState, IconButton, Input, LoadingState, Modal, Page as PageFrame, Select } from "../ui";
import { startCore } from "../stores/core";
import { notify, report } from "../stores/toast";

export interface Template {
  id: number;
  name: string;
  channel: string;
  content: string;
  subject: string | null;
  usage_count: number;
  folder_id?: number | null;
}

export interface TemplateFolder {
  id: number;
  name: string;
  color: string | null;
}

export const CHANNELS = [
  { id: "zalo", label: "Zalo" },
  { id: "facebook", label: "Facebook Messenger" },
  { id: "whatsapp", label: "WhatsApp" },
  { id: "email", label: "Email" },
] as const;

export type TemplateChannelId = (typeof CHANNELS)[number]["id"];
export type TemplateEditorMode = "edit" | "preview" | "split";

export const TEMPLATE_VARIABLES = [
  { key: "ten_khach", token: "{{ten_khach}}", label: "{{ten_khach}}" },
  { key: "cong_ty", token: "{{cong_ty}}", label: "{{cong_ty}}" },
  { key: "sdt", token: "{{sdt}}", label: "{{sdt}}" },
  { key: "email", token: "{{email}}", label: "{{email}}" },
] as const;

export const MARKDOWN_SNIPPETS = [
  { id: "bold", label: "**In đậm**", snippet: "**văn bản đậm**", newlineBefore: false },
  { id: "italic", label: "*In nghiêng*", snippet: "*in nghiêng*", newlineBefore: false },
  { id: "list", label: "• Danh sách", snippet: "- Mục danh sách", newlineBefore: true },
  { id: "code", label: "`Mã`", snippet: "`mã`", newlineBefore: false },
  { id: "link", label: "[Liên kết]", snippet: "[Tên liên kết](https://example.com)", newlineBefore: false },
] as const;

/** Normalizes legacy `"messenger"` channel records to `"facebook"` so filtering and editing stay unified. */
export function normalizeTemplateChannel(channel: string): string {
  const clean = channel.trim().toLowerCase();
  return clean === "messenger" ? "facebook" : clean;
}

/** Human-readable channel label for badges and filters (maps legacy `"messenger"` to `"Facebook Messenger"`). */
export function templateChannelLabel(channel: string): string {
  const norm = normalizeTemplateChannel(channel);
  return CHANNELS.find((c) => c.id === norm)?.label ?? channel;
}

/** Appends a Markdown snippet or CRM variable token cleanly without colliding with preceding text. */
export function appendMarkdownSnippet(current: string, snippet: string, newlineBefore = false): string {
  if (newlineBefore) {
    const clean = snippet.replace(/^\n+/, "");
    if (current.trim() === "") return clean;
    return current.endsWith("\n") ? `${current}${clean}` : `${current}\n${clean}`;
  }
  if (current === "") return snippet;
  return /[\s\n]$/.test(current) ? `${current}${snippet}` : `${current} ${snippet}`;
}

/** Returns Markdown text ready for the live `<TextView>` preview pane. */
export function renderTemplatePreviewMarkdown(content: string): string {
  if (content.trim() === "") {
    return "_Chưa có nội dung để xem trước. Nhập Markdown bên trái để xem kết quả theo thời gian thực._";
  }
  return content;
}

/** Truncates long template bodies for list-card Markdown previews without splitting Unicode code points. */
export function truncateMarkdownPreview(content: string, maxChars = 220): string {
  const trimmed = content.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

/** Filters templates client-side by channel (mapping legacy `"messenger"` to `"facebook"`) and search query. */
export function filterTemplatesList(list: readonly Template[], query: string, channelFilter: string): Template[] {
  const q = query.trim().toLowerCase();
  return list.filter((item) => {
    if (channelFilter !== "all" && normalizeTemplateChannel(item.channel) !== channelFilter) {
      return false;
    }
    if (q === "") return true;
    return (
      item.name.toLowerCase().includes(q) ||
      (item.subject ?? "").toLowerCase().includes(q) ||
      item.content.toLowerCase().includes(q) ||
      templateChannelLabel(item.channel).toLowerCase().includes(q)
    );
  });
}

/** The message every field must satisfy before the core is asked, so the form answers at once. */
export function validate(name: string, content: string): string | null {
  if (name.trim() === "") return "Cần nhập tên mẫu.";
  if (content.trim() === "") return "Cần nhập nội dung mẫu.";
  return null;
}

const PREVIEW_CLASSES = {
  paragraph: "text-[13px] leading-[1.5] text-ink",
  heading1: "text-[16px] font-semibold text-ink",
  heading2: "text-[15px] font-semibold text-ink",
  heading3: "text-[14px] font-semibold text-ink",
  code: "rounded bg-panel px-1 text-xs text-ink",
  link: "text-accent-text underline",
} as const;

const CARD_PREVIEW_CLASSES = {
  paragraph: "text-[13px] leading-[1.45] text-ink-secondary",
  heading1: "text-[14px] font-semibold text-ink",
  heading2: "text-[13px] font-semibold text-ink",
  heading3: "text-[13px] font-semibold text-ink",
  code: "rounded bg-panel px-1 text-xs text-ink",
  link: "text-accent-text underline",
} as const;

/** Templates: list, search & channel filters, spacious Markdown Studio add/edit dialog, and folder manager. */
export function TemplatesScreen() {
  const items = signal<Template[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const searchQuery = signal("");
  const channelFilter = signal<string>("all");
  const editing = signal<number | null | "new">(null);
  const name = signal("");
  const subject = signal("");
  const body = signal("");
  const channel = signal<string>("zalo");
  const editorMode = signal<TemplateEditorMode>("split");
  const folderId = signal<number | null>(null);
  const unfiled = signal(false);
  const formFolder = signal<number | null>(null);
  const folders = signal<TemplateFolder[]>([]);
  const folderOpen = signal(false);
  const folderName = signal("");
  const folderColor = signal("");
  const folderError = signal<string | null>(null);
  const error = signal<string | null>(null);
  const removing = signal<Template | null>(null);

  const visibleItems = computed(() => filterTemplatesList(items(), searchQuery(), channelFilter()));

  const refresh = async () => {
    try {
      await startCore();
      const current = folderId();
      const filter = unfiled()
        ? { unfiled: true }
        : current === null ? null : { folder_id: current };
      items.set((await Templates.list(filter)) as Template[]);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void refresh(); } });
    } finally {
      ready.set(true);
    }
  };
  const loadFolders = async () => {
    try {
      await startCore();
      folders.set((await Templates.folders()) as TemplateFolder[]);
    } catch (e) {
      report(e, { retry: () => { void loadFolders(); } });
    }
  };
  const pickFolder = (id: number | null) => {
    unfiled.set(false);
    folderId.set(id);
    void refresh();
  };
  const pickUnfiled = () => {
    folderId.set(null);
    unfiled.set(true);
    void refresh();
  };
  const createFolder = async () => {
    if (folderName().trim() === "") { folderError.set("Cần nhập tên thư mục."); return; }
    folderError.set(null);
    try {
      await Templates.createFolder(folderName().trim(), folderColor().trim() || null);
      folderName.set("");
      folderColor.set("");
      notify("Đã tạo thư mục", "success");
      await loadFolders();
    } catch (e) {
      const f = report(e, { retry: () => { void createFolder(); } });
      if (f.action === "fix") folderError.set(f.message);
    }
  };
  const removeFolder = async (id: number) => {
    try {
      await Templates.deleteFolder(id);
      if (folderId() === id) folderId.set(null);
      notify("Đã xoá thư mục", "success");
      await Promise.all([loadFolders(), refresh()]);
    } catch (e) {
      report(e, { retry: () => { void removeFolder(id); } });
    }
  };
  const folderLabel = (id: number | null | undefined) => {
    if (id === null || id === undefined) return "—";
    return folders().find((folder) => folder.id === id)?.name ?? "—";
  };

  const openForm = (t?: Template) => {
    name.set(t?.name ?? "");
    subject.set(t?.subject ?? "");
    body.set(t?.content ?? "");
    const normChannel = t ? normalizeTemplateChannel(t.channel) : "zalo";
    channel.set(CHANNELS.some((c) => c.id === normChannel) ? normChannel : "zalo");
    formFolder.set(t?.folder_id ?? folderId());
    editorMode.set("split");
    error.set(null);
    editing.set(t ? t.id : "new");
  };
  const submit = async () => {
    const problem = validate(name(), body());
    if (problem) { error.set(problem); return; }
    const id = editing();
    const subjectVal = channel() === "email" && subject().trim() !== "" ? subject().trim() : null;
    const input = {
      name: name().trim(),
      content: body().trim(),
      channel: channel(),
      folder_id: formFolder(),
      subject: subjectVal,
    };
    try {
      if (typeof id === "number") await Templates.updateTemplate({ id, ...input });
      else await Templates.createTemplate(input);
      editing.set(null);
      notify("Đã lưu mẫu", "success");
      await refresh();
    } catch (e) {
      const f = report(e, { refresh: () => { editing.set(null); void refresh(); }, retry: () => { void submit(); } });
      if (f.action === "fix") error.set(f.message);
    }
  };
  const confirmRemove = async () => {
    const t = removing();
    removing.set(null);
    if (!t) return;
    try {
      await Templates.deleteTemplate(t.id);
      notify("Đã xoá mẫu", "success");
    } catch (e) {
      report(e, { retry: () => { removing.set(t); } });
    }
    await refresh();
  };

  const insertSnippet = (snippet: string, newlineBefore = false) => {
    body.set(appendMarkdownSnippet(body(), snippet, newlineBefore));
  };

  void refresh();
  void loadFolders();

  return (
    <PageFrame
      title="Thư viện Mẫu"
      subtitle={
        ready()
          ? (searchQuery().trim() !== "" || channelFilter() !== "all"
            ? `${visibleItems().length} / ${items().length} mẫu`
            : `${items().length} mẫu`)
          : (failed() ? "Chưa tải được" : "Đang mở dữ liệu…")
      }
      actions={
        <>
          <Button testID="tpl-folders-open" label="Quản lý thư mục" size="sm" onPress={() => folderOpen.set(true)} />
          <Button testID="tpl-add" variant="primary" size="sm" icon="plus" label="Thêm mẫu" onPress={() => openForm()} />
        </>
      }
    >
      <View class="gap-2 px-6 pb-3">
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="w-80 max-w-full">
            <Input
              testID="tpl-search"
              variant="search"
              value={searchQuery()}
              onValue={(v) => searchQuery.set(v)}
              placeholder="Tìm mẫu theo tên, tiêu đề, nội dung…"
            />
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Chip
              testID="tpl-filter-channel-all"
              label="Tất cả kênh"
              selected={channelFilter() === "all"}
              onPress={() => channelFilter.set("all")}
            />
            <Each of={CHANNELS} key={(c) => c.id}>
              {(c) => (
                <Chip
                  testID={`tpl-filter-channel-${c().id}`}
                  label={c().label}
                  selected={channelFilter() === c().id}
                  onPress={() => channelFilter.set(c().id)}
                />
              )}
            </Each>
          </View>
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-xs text-ink-secondary">Thư mục</Text>
          <Chip testID="tpl-folder-all" label="Tất cả" selected={folderId() === null && !unfiled()} onPress={() => pickFolder(null)} />
          <Chip testID="tpl-folder-unfiled" label="Chưa xếp" selected={unfiled()} onPress={pickUnfiled} />
          <Each of={folders()} key={(f) => String(f.id)}>
            {(f) => (
              <Chip testID={`tpl-folder-${f().id}`} label={f().name}
                selected={folderId() === f().id && !unfiled()} onPress={() => pickFolder(f().id)} />
            )}
          </Each>
        </View>
      </View>

      <If when={!ready()}><LoadingState rows={3} /></If>
      <If when={ready() && failed() && items().length === 0}>
        <ErrorState message="Chưa tải được danh sách mẫu. Thử lại." onRetry={() => { void refresh(); }} />
      </If>
      <If when={ready() && !failed() && items().length === 0}>
        <EmptyState icon="inbox" title="Chưa có mẫu nào" hint="Bấm “Thêm mẫu” để tạo mẫu tin đầu tiên." />
      </If>
      <If when={ready() && items().length > 0 && visibleItems().length === 0}>
        <View testID="tpl-search-empty" class="flex-1">
          <EmptyState icon="search" title="Không tìm thấy mẫu phù hợp" hint="Thử đổi từ khoá tìm kiếm hoặc chọn kênh khác." />
        </View>
      </If>
      <If when={visibleItems().length > 0}>
        <Scroll class="min-h-0 flex-1">
          <View class="gap-2 px-6 pb-6" testID="tpl-list">
            <Each of={visibleItems()} key={(t) => String(t.id)}>
              {(t) => (
                <View testID={`tpl-item-${t().id}`} class={`flex-row items-start gap-3 p-3.5 ${CARD}`}>
                  <View class="min-w-0 flex-1 gap-1.5">
                    <View class="flex-row flex-wrap items-center gap-2">
                      <Text class="min-w-0 truncate text-[13px] font-semibold text-ink">{t().name}</Text>
                      <Badge label={templateChannelLabel(t().channel)} tone="neutral" />
                      <Text class="text-xs text-ink-tertiary">{folderLabel(t().folder_id)}</Text>
                    </View>
                    <If when={normalizeTemplateChannel(t().channel) === "email" && (t().subject ?? "").trim() !== ""}>
                      <Text testID={`tpl-item-subject-${t().id}`} class="truncate text-xs font-medium text-ink-secondary">
                        {`Tiêu đề: ${t().subject ?? ""}`}
                      </Text>
                    </If>
                    <View testID={`tpl-item-preview-${t().id}`} class="rounded-[8px] bg-inset/60 px-2.5 py-1.5">
                      <TextView
                        markdown={truncateMarkdownPreview(t().content)}
                        class="text-[13px] text-ink-secondary"
                        classes={CARD_PREVIEW_CLASSES}
                      />
                    </View>
                  </View>
                  <View class="flex-row items-center gap-1 shrink-0">
                    <IconButton icon="pencil" label="Chỉnh sửa mẫu" testID={`tpl-edit-${t().id}`} onPress={() => openForm(t())} />
                    <IconButton icon="trash-2" label="Xoá mẫu" testID={`tpl-del-${t().id}`} onPress={() => removing.set(t())} />
                  </View>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>

      <Modal
        open={editing() !== null}
        title={editing() === "new" ? "Thêm mẫu" : "Sửa mẫu"}
        onClose={() => editing.set(null)}
        class="m-auto max-h-[92%] w-[820px] max-w-[94%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
      >
        <View class="min-h-0 flex-1 gap-3">
          <Scroll class="min-h-0 flex-1">
            <View class="gap-3 pr-1">
              <View class="flex-row flex-wrap items-end gap-3">
                <View class="min-w-[240px] flex-1 gap-1">
                  <Text class="text-xs font-medium text-ink-secondary">Tên mẫu</Text>
                  <Input testID="tpl-name" autoFocus value={name()} onValue={(v) => name.set(v)} placeholder="Tên mẫu" />
                </View>
                <View class="w-56 gap-1">
                  <Text class="text-xs font-medium text-ink-secondary">Thư mục</Text>
                  <Select
                    testID="tpl-folder"
                    label="Thư mục của mẫu"
                    items={[
                      { value: "none", title: "— Không thư mục —" },
                      ...folders().map((f) => ({ value: String(f.id), title: f.name })),
                    ]}
                    value={formFolder() === null ? "none" : String(formFolder())}
                    placeholder="— Không thư mục —"
                    onValue={(value) => formFolder.set(value === null || value === "none" ? null : Number(value))}
                  />
                </View>
              </View>

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">Kênh gửi</Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={CHANNELS} key={(c) => c.id}>
                    {(c) => (
                      <Chip
                        testID={`tpl-channel-${c().id}`}
                        label={c().label}
                        selected={channel() === c().id}
                        onPress={() => channel.set(c().id)}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <If when={channel() === "email"}>
                <View class="gap-1">
                  <Text class="text-xs font-medium text-ink-secondary">Tiêu đề Email (Subject)</Text>
                  <Input
                    testID="tpl-subject"
                    value={subject()}
                    onValue={(v) => subject.set(v)}
                    placeholder="Tiêu đề Email (Subject) — hỗ trợ biến {{ten_khach}}, {{cong_ty}}…"
                  />
                </View>
              </If>

              <View class="flex-row flex-wrap items-center justify-between gap-2 border-t-[0.5px] border-edge pt-2.5">
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Chip
                    testID="tpl-mode-edit"
                    label="Soạn thảo"
                    selected={editorMode() === "edit"}
                    onPress={() => editorMode.set("edit")}
                  />
                  <Chip
                    testID="tpl-mode-preview"
                    label="Xem trước"
                    selected={editorMode() === "preview"}
                    onPress={() => editorMode.set("preview")}
                  />
                  <Chip
                    testID="tpl-mode-split"
                    label="Song song"
                    selected={editorMode() === "split"}
                    onPress={() => editorMode.set("split")}
                  />
                </View>
                <Text testID="tpl-char-count" class="text-xs text-ink-tertiary tabular-nums">
                  {`${Array.from(body()).length} ký tự`}
                </Text>
              </View>

              <If when={editorMode() !== "preview"}>
                <View class="gap-2 rounded-[8px] border border-edge bg-inset/50 p-2">
                  <View class="flex-row flex-wrap items-center gap-1">
                    <Each of={MARKDOWN_SNIPPETS} key={(m) => m.id}>
                      {(m) => (
                        <Button
                          testID={`tpl-md-${m().id}`}
                          size="sm"
                          variant="ghost"
                          label={m().label}
                          onPress={() => insertSnippet(m().snippet, m().newlineBefore)}
                        />
                      )}
                    </Each>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-1.5 border-t-[0.5px] border-edge pt-1.5">
                    <Text class="text-xs text-ink-tertiary">Chèn biến:</Text>
                    <Each of={TEMPLATE_VARIABLES} key={(v) => v.key}>
                      {(v) => (
                        <Button
                          testID={`tpl-var-${v().key}`}
                          size="sm"
                          variant="secondary"
                          label={v().label}
                          onPress={() => insertSnippet(v().token)}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <View class={editorMode() === "split" ? "flex-row items-stretch gap-3" : "gap-2"}>
                <If when={editorMode() !== "preview"}>
                  <View class={editorMode() === "split" ? "min-w-0 flex-1 gap-1" : "gap-1"}>
                    <Text class="text-xs font-medium text-ink-secondary">Nội dung Markdown</Text>
                    <Input
                      testID="tpl-body"
                      multiline
                      value={body()}
                      onValue={(v) => body.set(v)}
                      placeholder="Nhập nội dung hỗ trợ Markdown (**đậm**, *nghiêng*, danh sách, `mã`, [liên kết](url))…"
                      class="min-h-[200px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                    />
                  </View>
                </If>

                <If when={editorMode() !== "edit"}>
                  <View class={editorMode() === "split" ? "min-w-0 flex-1 gap-1" : "gap-1"}>
                    <Text class="text-xs font-medium text-ink-secondary">Xem trước Markdown</Text>
                    <Scroll class="min-h-[200px] max-h-[260px] rounded-[8px] border border-edge bg-inset p-3">
                      <If when={channel() === "email" && subject().trim() !== ""}>
                        <View testID="tpl-preview-subject" class="mb-2 border-b-[0.5px] border-edge pb-1.5">
                          <Text class="text-xs font-semibold text-ink">{`Subject: ${subject().trim()}`}</Text>
                        </View>
                      </If>
                      <TextView
                        testID="tpl-markdown-preview"
                        selectable
                        markdown={renderTemplatePreviewMarkdown(body())}
                        class="text-[13px] text-ink"
                        classes={PREVIEW_CLASSES}
                      />
                    </Scroll>
                  </View>
                </If>
              </View>
            </View>
          </Scroll>

          <If when={error() !== null}>
            <Text testID="tpl-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2 border-t-[0.5px] border-edge pt-3">
            <Button label="Hủy" onPress={() => editing.set(null)} />
            <Button testID="tpl-save" variant="primary" label="Lưu" onPress={() => { void submit(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={folderOpen()} title="Thư mục mẫu tin" onClose={() => folderOpen.set(false)}
        class="m-auto max-h-full w-[480px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="min-h-0 flex-1 gap-3">
          <View class="flex-row items-end gap-2">
            <View class="flex-1">
              <Input testID="tpl-folder-new-name" autoFocus value={folderName()} placeholder="Tên thư mục"
                onValue={(v) => folderName.set(v)} />
            </View>
            <View class="w-24">
              <Input testID="tpl-folder-new-color" value={folderColor()} placeholder="Màu"
                onValue={(v) => folderColor.set(v)} />
            </View>
            <Button testID="tpl-folder-create" label="Tạo" variant="primary" onPress={() => { void createFolder(); }} />
          </View>
          <If when={folderError() !== null}>
            <Text testID="tpl-folder-error" class="text-[13px] text-danger">{folderError() ?? ""}</Text>
          </If>
          <If when={folders().length === 0}>
            <Text class="text-[13px] text-ink-secondary">Chưa có thư mục.</Text>
          </If>
          <If when={folders().length > 0}>
            <Scroll class="max-h-[260px] min-h-0 flex-1 rounded-[8px] bg-inset p-2">
              <View class="gap-1">
                <Each of={folders()} key={(f) => String(f.id)}>
                  {(f) => (
                    <View class="flex-row items-center gap-2 px-2 py-1">
                      <Text testID={`tpl-folder-row-${f().id}`} class="min-w-0 flex-1 truncate text-[13px] text-ink">{f().name}</Text>
                      <IconButton testID={`tpl-folder-del-${f().id}`} icon="trash-2" label="Xoá thư mục"
                        onPress={() => { void removeFolder(f().id); }} />
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
          <View class="flex-row justify-end">
            <Button testID="tpl-folders-close" label="Đóng" onPress={() => folderOpen.set(false)} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xóa mẫu?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.name ?? ""}” sẽ bị xóa.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="tpl-confirm-del" variant="destructive" label="Xóa" onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </PageFrame>
  );
}
