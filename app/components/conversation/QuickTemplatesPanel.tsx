import { reduceMotion, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button as Base, Popover, TextView } from "nsh/base";
import { ConversationActions } from "../../stores/coreBridge";
import { Badge, BLUR_FLOAT, Button, Chip, GLASS_SURFACE, IconButton, Input, Modal, POPUP_FROM, POPUP_MOTION, ROW, Textarea } from "../../ui";
import {
  MAX_QUICK_TEMPLATES,
  rankQuickTemplates,
  validateQuickTemplate,
  type QuickTemplate,
} from "../../stores/conversationAdv";
import { notify, report } from "../../stores/toast";

const QT_VARIABLES = [
  { key: "ten_khach", token: "{{ten_khach}}" },
  { key: "cong_ty", token: "{{cong_ty}}" },
  { key: "sdt", token: "{{sdt}}" },
  { key: "email", token: "{{email}}" },
] as const;

const QT_MD_SNIPPETS = [
  { id: "bold", label: "**Đậm**", snippet: "**văn bản đậm**", newlineBefore: false },
  { id: "italic", label: "*Nghiêng*", snippet: "*in nghiêng*", newlineBefore: false },
  { id: "list", label: "• Danh sách", snippet: "- Mục danh sách", newlineBefore: true },
  { id: "code", label: "`Mã`", snippet: "`mã`", newlineBefore: false },
  { id: "link", label: "[Liên kết]", snippet: "[Tên liên kết](https://example.com)", newlineBefore: false },
] as const;

function appendQuickSnippet(current: string, snippet: string, newlineBefore = false): string {
  if (newlineBefore) {
    const clean = snippet.replace(/^\n+/, "");
    if (current.trim() === "") return clean;
    return current.endsWith("\n") ? `${current}${clean}` : `${current}\n${clean}`;
  }
  if (current === "") return snippet;
  return /[\s\n]$/.test(current) ? `${current}${snippet}` : `${current} ${snippet}`;
}

const QT_PREVIEW_CLASSES = {
  paragraph: "text-[13px] leading-[1.5] text-ink",
  heading1: "text-[15px] font-semibold text-ink",
  heading2: "text-[14px] font-semibold text-ink",
  heading3: "text-[13px] font-semibold text-ink",
  code: "rounded bg-panel px-1 text-xs text-ink",
  link: "text-accent-text underline",
} as const;

// ---- 1. Inline Quick Templates Picker (above composer) ----

export interface QuickTemplatesPickerProps {
  open: () => boolean;
  templates: () => QuickTemplate[];
  query: () => string;
  onQuery: (q: string) => void;
  onSelect: (template: QuickTemplate) => void;
  onOpenManager: () => void;
  onClose: () => void;
  /** Optional trigger element anchored by native NSH `<Popover>` (click-outside & Escape auto-close). */
  trigger?: JSX.Element;
  /** Controlled open/close callback from native `<Popover>` (`triggerPress`, `pressOutside`, `cancel`). */
  onOpenChange?: (open: boolean) => void;
}

export function QuickTemplatesPicker(props: QuickTemplatesPickerProps) {
  const ranked = () => rankQuickTemplates(props.templates(), props.query());

  const renderPanel = (anchored: boolean) => (
    <View
      testID="quick-template-popover"
      class={`${anchored ? "w-[380px] max-w-[460px]" : "mx-4 mb-1"} gap-2 rounded-[14px] border border-edge ${anchored ? GLASS_SURFACE : "bg-menu"} p-3 shadow-lg`}
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-xs font-semibold text-ink">Mẫu trả lời nhanh</Text>
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="manage-quick-templates-btn"
            size="sm"
            variant="secondary"
            label="Quản lý mẫu"
            onPress={props.onOpenManager}
          />
          <IconButton
            testID="close-quick-templates-btn"
            icon="x"
            label="Đóng"
            tooltip="Đóng"
            iconSize={14}
            onPress={props.onClose}
          />
        </View>
      </View>

      <Input
        testID="quick-tpl-picker-search"
        variant="search"
        value={props.query()}
        onValue={props.onQuery}
        placeholder="Lọc theo phím tắt, tiêu đề, nội dung…"
      />

      <If when={ranked().length === 0}>
        <Text testID="quick-tpl-picker-empty" class="py-2 text-center text-xs text-ink-secondary">
          Không có mẫu trả lời nhanh phù hợp.
        </Text>
      </If>

      <If when={ranked().length > 0}>
        <Scroll class="max-h-[180px] rounded-[8px] bg-inset">
          <View class="gap-0.5 p-1">
            <Each of={ranked().slice(0, 50)} key={(t) => String(t.id)}>
              {(item) => (
                <Base
                  testID={`quick-tpl-item-${item().id}`}
                  accessibilityLabel={`${item().shortcut} ${item().title}`}
                  onPress={() => props.onSelect(item())}
                  class={`gap-0.5 rounded-[6px] px-2.5 py-1.5 cursor-pointer disabled:cursor-default ${ROW}`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-semibold text-ink">{`/${item().shortcut}`}</Text>
                    <If when={(item().category ?? "") !== ""}>
                      <Badge label={item().category ?? ""} tone="neutral" />
                    </If>
                  </View>
                  <Text class="truncate text-xs font-medium text-ink">{item().title}</Text>
                  <Text class="truncate text-xs text-ink-secondary">{item().bodyText}</Text>
                </Base>
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </View>
  );

  if (props.trigger) {
    return (
      <Popover
        open={props.open()}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        closeOnEscape
        closeOnPressOutside
        popupClass={reduceMotion() ? undefined : POPUP_MOTION}
        popupStyle={{ backdropFilter: BLUR_FLOAT }}
        popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
        popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
        onOpenChange={(e) => {
          if (props.onOpenChange) props.onOpenChange(e.open);
          else if (!e.open) props.onClose();
        }}
        trigger={props.trigger}
      >
        {renderPanel(true)}
      </Popover>
    );
  }

  return (
    <If when={props.open()}>
      {renderPanel(false)}
    </If>
  );
}

// ---- 2. Quick Templates Manager Modal (CRUD) ----

export interface QuickTemplateManagerModalProps {
  open: () => boolean;
  templates: () => QuickTemplate[];
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}

export function QuickTemplateManagerModal(props: QuickTemplateManagerModalProps) {
  const mode = signal<"list" | "form" | "delete">("list");
  const search = signal("");
  const editing = signal<QuickTemplate | null>(null);
  const deleting = signal<QuickTemplate | null>(null);

  const shortcut = signal("");
  const title = signal("");
  const bodyText = signal("");
  const category = signal("");
  const isActive = signal(true);
  const editorTab = signal<"edit" | "preview">("edit");
  const formError = signal<string | null>(null);
  const busy = signal(false);

  const filtered = () => {
    const q = search().trim().toLowerCase();
    const list = props.templates();
    if (q === "") return list;
    return list.filter(
      (t) =>
        t.shortcut.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.bodyText.toLowerCase().includes(q) ||
        (t.category ?? "").toLowerCase().includes(q),
    );
  };

  const resetToList = () => {
    mode.set("list");
    editing.set(null);
    deleting.set(null);
    formError.set(null);
  };

  const closeAll = () => {
    search.set("");
    resetToList();
    props.onClose();
  };

  const openCreate = () => {
    editing.set(null);
    shortcut.set("");
    title.set("");
    bodyText.set("");
    category.set("");
    isActive.set(true);
    editorTab.set("edit");
    formError.set(null);
    mode.set("form");
  };

  const openEdit = (tpl: QuickTemplate) => {
    editing.set(tpl);
    shortcut.set(tpl.shortcut);
    title.set(tpl.title);
    bodyText.set(tpl.bodyText);
    category.set(tpl.category ?? "");
    isActive.set(tpl.isActive);
    editorTab.set("edit");
    formError.set(null);
    mode.set("form");
  };

  const submitForm = async () => {
    if (busy()) return;
    const currentEdit = editing();
    const parsed = validateQuickTemplate(
      {
        shortcut: shortcut(),
        title: title(),
        bodyText: bodyText(),
        category: category(),
        isActive: isActive(),
      },
      props.templates(),
      currentEdit?.id ?? null,
    );
    if (!parsed.ok) {
      formError.set(parsed.error);
      return;
    }
    formError.set(null);
    busy.set(true);
    try {
      if (currentEdit !== null) {
        await ConversationActions.updateQuickTemplate({
          id: currentEdit.id,
          shortcut: parsed.value.shortcut,
          title: parsed.value.title,
          bodyText: parsed.value.bodyText,
          category: parsed.value.category,
          isActive: parsed.value.isActive,
        });
        notify("Đã cập nhật mẫu trả lời nhanh.", "success");
      } else {
        await ConversationActions.createQuickTemplate({
          shortcut: parsed.value.shortcut,
          title: parsed.value.title,
          bodyText: parsed.value.bodyText,
          category: parsed.value.category,
        });
        notify("Đã tạo mẫu trả lời nhanh.", "success");
      }
      await props.onChanged();
      resetToList();
    } catch (e) {
      const f = report(e, { retry: () => { void submitForm(); } });
      formError.set(f.message);
    } finally {
      busy.set(false);
    }
  };

  const toggleActive = async (tpl: QuickTemplate) => {
    if (busy()) return;
    busy.set(true);
    try {
      await ConversationActions.updateQuickTemplate({
        id: tpl.id,
        shortcut: tpl.shortcut,
        title: tpl.title,
        bodyText: tpl.bodyText,
        category: tpl.category,
        isActive: !tpl.isActive,
      });
      await props.onChanged();
    } catch (e) {
      report(e, { retry: () => { void toggleActive(tpl); } });
    } finally {
      busy.set(false);
    }
  };

  const confirmDelete = async () => {
    const target = deleting();
    if (!target || busy()) return;
    busy.set(true);
    try {
      await ConversationActions.deleteQuickTemplate({ id: target.id });
      notify("Đã xoá mẫu trả lời nhanh.", "success");
      await props.onChanged();
      resetToList();
    } catch (e) {
      report(e, { retry: () => { void confirmDelete(); } });
    } finally {
      busy.set(false);
    }
  };

  return (
    <Modal
      open={props.open()}
      title={
        mode() === "form"
          ? editing() !== null ? "Sửa mẫu trả lời nhanh" : "Thêm mẫu trả lời nhanh"
          : mode() === "delete"
            ? "Xoá mẫu trả lời nhanh"
            : "Quản lý mẫu trả lời nhanh"
      }
      onClose={closeAll}
      class="m-auto max-h-[92%] w-[760px] max-w-[94%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        {/* View 1: List */}
        <If when={mode() === "list"}>
          <View class="gap-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text testID="qt-count-badge" class="text-xs text-ink-secondary tabular-nums">
                {`${props.templates().length} / ${MAX_QUICK_TEMPLATES} mẫu`}
              </Text>
              <Button
                testID="qt-add-btn"
                size="sm"
                variant="primary"
                icon="plus"
                label="Thêm mẫu"
                disabled={props.templates().length >= MAX_QUICK_TEMPLATES}
                onPress={openCreate}
              />
            </View>

            <If when={props.templates().length >= MAX_QUICK_TEMPLATES}>
              <View testID="qt-limit-warning" class="rounded-[8px] border border-warning/30 bg-warning/10 px-3 py-2">
                <Text class="text-xs text-warning">
                  {`Đã đạt giới hạn ${MAX_QUICK_TEMPLATES} mẫu trả lời nhanh. Xoá bớt trước khi thêm mới.`}
                </Text>
              </View>
            </If>

            <Input
              testID="qt-manager-search"
              variant="search"
              value={search()}
              onValue={(v) => search.set(v)}
              placeholder="Tìm theo phím tắt, tiêu đề, nội dung…"
            />

            <If when={filtered().length === 0}>
              <Text testID="qt-manager-empty" class="py-6 text-center text-xs text-ink-secondary">
                {search().trim() !== "" ? "Không tìm thấy mẫu khớp." : "Chưa có mẫu trả lời nhanh nào."}
              </Text>
            </If>

            <If when={filtered().length > 0}>
              <Scroll class="max-h-[320px] rounded-[8px] bg-inset">
                <View class="p-1">
                  <Each of={filtered().slice(0, 100)} key={(t) => String(t.id)}>
                    {(item) => (
                      <View
                        testID={`qt-row-${item().id}`}
                        class="flex-row items-start justify-between gap-3 border-b-[0.5px] border-edge px-2.5 py-2"
                      >
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row flex-wrap items-center gap-1.5">
                            <Text class="text-xs font-semibold text-ink">{`/${item().shortcut}`}</Text>
                            <Text class="truncate text-xs font-medium text-ink">{item().title}</Text>
                            <If when={(item().category ?? "") !== ""}>
                              <Badge label={item().category ?? ""} tone="neutral" />
                            </If>
                          </View>
                          <Text class="truncate text-xs text-ink-secondary">{item().bodyText}</Text>
                          <Text testID={`qt-usage-${item().id}`} class="text-xs text-ink-tertiary tabular-nums">
                            {`Đã dùng ${item().usageCount} lần`}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1">
                          <Button
                            testID={`qt-toggle-${item().id}`}
                            size="sm"
                            variant={item().isActive ? "secondary" : "ghost"}
                            label={item().isActive ? "Đang bật" : "Đang tắt"}
                            disabled={busy()}
                            onPress={() => { void toggleActive(item()); }}
                          />
                          <IconButton
                            testID={`qt-edit-${item().id}`}
                            icon="pencil"
                            label="Chỉnh sửa mẫu"
                            tooltip="Chỉnh sửa mẫu"
                            iconSize={14}
                            disabled={busy()}
                            onPress={() => openEdit(item())}
                          />
                          <IconButton
                            testID={`qt-delete-${item().id}`}
                            icon="trash-2"
                            label="Xoá mẫu"
                            tooltip="Xoá mẫu"
                            iconSize={14}
                            iconClass="tint-danger"
                            disabled={busy()}
                            onPress={() => {
                              deleting.set(item());
                              mode.set("delete");
                            }}
                          />
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </Scroll>
            </If>

            <View class="flex-row justify-end">
              <Button testID="qt-manager-close" variant="ghost" label="Đóng" onPress={closeAll} />
            </View>
          </View>
        </If>

        {/* View 2: Create / Edit Form */}
        <If when={mode() === "form"}>
          <View class="gap-3">
            <View class="flex-row gap-2">
              <View class="flex-1 gap-1">
                <Text class="text-xs font-medium text-ink">Phím tắt *</Text>
                <Input
                  testID="qt-form-shortcut"
                  value={shortcut()}
                  onValue={(v) => shortcut.set(v)}
                  placeholder="baogia"
                  autoFocus
                />
              </View>
              <View class="flex-1 gap-1">
                <Text class="text-xs font-medium text-ink">Danh mục</Text>
                <Input
                  testID="qt-form-category"
                  value={category()}
                  onValue={(v) => category.set(v)}
                  placeholder="Bán hàng"
                />
              </View>
            </View>

            <View class="gap-1">
              <Text class="text-xs font-medium text-ink">Tiêu đề *</Text>
              <Input
                testID="qt-form-title"
                value={title()}
                onValue={(v) => title.set(v)}
                placeholder="Báo giá sản phẩm"
              />
            </View>

            <View class="gap-2">
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <Text class="text-xs font-medium text-ink">Nội dung *</Text>
                <View class="flex-row items-center gap-1.5">
                  <Chip
                    testID="qt-mode-edit"
                    label="Soạn thảo"
                    selected={editorTab() === "edit"}
                    onPress={() => editorTab.set("edit")}
                  />
                  <Chip
                    testID="qt-mode-preview"
                    label="Xem trước"
                    selected={editorTab() === "preview"}
                    onPress={() => editorTab.set("preview")}
                  />
                  <Text testID="qt-char-count" class="text-xs text-ink-tertiary tabular-nums">
                    {`${Array.from(bodyText()).length} ký tự`}
                  </Text>
                </View>
              </View>

              <If when={editorTab() === "edit"}>
                <View class="gap-1.5 rounded-[8px] border border-edge bg-inset/50 p-2">
                  <View class="flex-row flex-wrap items-center gap-1">
                    <Each of={QT_MD_SNIPPETS} key={(m) => m.id}>
                      {(m) => (
                        <Button
                          testID={`qt-md-${m().id}`}
                          size="sm"
                          variant="ghost"
                          label={m().label}
                          onPress={() => bodyText.set(appendQuickSnippet(bodyText(), m().snippet, m().newlineBefore))}
                        />
                      )}
                    </Each>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-1.5 border-t-[0.5px] border-edge pt-1.5">
                    <Text class="text-xs text-ink-tertiary">Biến:</Text>
                    <Each of={QT_VARIABLES} key={(v) => v.key}>
                      {(v) => (
                        <Button
                          testID={`qt-var-${v().key}`}
                          size="sm"
                          variant="secondary"
                          label={v().token}
                          onPress={() => bodyText.set(appendQuickSnippet(bodyText(), v().token))}
                        />
                      )}
                    </Each>
                  </View>
                </View>

                <Textarea
                  testID="qt-form-body"
                  value={bodyText()}
                  onValue={(v) => bodyText.set(v)}
                  placeholder="Nhập nội dung sẽ chèn khi chọn mẫu…"
                  class="min-h-[140px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline"
                />
              </If>

              <If when={editorTab() === "preview"}>
                <Scroll class="min-h-[140px] max-h-[220px] rounded-[8px] border border-edge bg-inset p-3">
                  <TextView
                    testID="qt-markdown-preview"
                    selectable
                    markdown={
                      bodyText().trim() === ""
                        ? "_Chưa có nội dung để xem trước._"
                        : bodyText()
                    }
                    class="text-[13px] text-ink"
                    classes={QT_PREVIEW_CLASSES}
                  />
                </Scroll>
              </If>
            </View>

            <If when={formError() !== null}>
              <Text testID="qt-form-error" class="text-xs text-danger">{formError() ?? ""}</Text>
            </If>

            <View class="flex-row justify-end gap-2">
              <Button testID="qt-form-cancel" variant="ghost" label="Quay lại" onPress={resetToList} />
              <Button
                testID="qt-form-save"
                variant="primary"
                label={busy() ? "Đang lưu…" : "Lưu mẫu"}
                disabled={busy()}
                onPress={() => { void submitForm(); }}
              />
            </View>
          </View>
        </If>

        {/* View 3: Confirm Delete */}
        <If when={mode() === "delete"}>
          <View class="gap-3">
            <Text class="text-[13px] text-ink">
              {`Xoá mẫu "/${deleting()?.shortcut ?? ""}" (${deleting()?.title ?? ""})? Hành động này không thể hoàn tác.`}
            </Text>
            <View class="flex-row justify-end gap-2">
              <Button testID="qt-delete-cancel" variant="ghost" label="Huỷ" autoFocus onPress={resetToList} />
              <Button
                testID="qt-delete-confirm"
                variant="destructive"
                label={busy() ? "Đang xoá…" : "Xoá mẫu"}
                disabled={busy()}
                onPress={() => { void confirmDelete(); }}
              />
            </View>
          </View>
        </If>
      </View>
    </Modal>
  );
}
