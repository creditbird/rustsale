import { computed, Text, View } from "nsh";
import { Select, type SelectItem } from "./Select";

export interface CategoryOption {
  id: number;
  name: string;
}

export interface CategorySelectProps {
  categories: CategoryOption[];
  value: number | null;
  onChange: (categoryId: number | null) => void;
  /** Include a top-level "all / none" item (`value === null` maps to placeholder `allLabel`, `"all"` resets to `null`). */
  allowAll?: boolean;
  /** Label shown when `allowAll` is enabled and no specific category is chosen. */
  allLabel?: string;
  /** Placeholder when `allowAll` is false and no category is selected. */
  placeholder?: string;
  /** Screen-reader label for the trigger. */
  label?: string;
  testID?: string;
  disabled?: boolean;
  /** Enable 1-click clear (`×`) when a specific category is selected (defaults to `Boolean(allowAll)`). */
  cleanable?: boolean;
}

/**
 * Searchable category selector built on `ui/Select` (`nsh/base` Select):
 * scales cleanly from 0 to 1,000+ long-name categories with a wide virtualized popup,
 * live search, 1-click clear, active filter styling, full-name tooltip, and full keyboard navigation.
 */
export function CategorySelect(props: CategorySelectProps) {
  const allLabel = () => props.allLabel ?? "Tất cả danh mục";

  const items = computed<SelectItem[]>(() => {
    const rows: SelectItem[] = props.categories.map((c) => ({
      value: String(c.id),
      title: c.name,
    }));
    if (props.allowAll) {
      return [{ value: "all", title: allLabel() }, ...rows];
    }
    return rows;
  });

  const selectedName = () => {
    if (props.value === null) return undefined;
    return props.categories.find((c) => c.id === props.value)?.name;
  };

  const handleValue = (raw: string | null) => {
    if (raw === null || raw === "" || raw === "all") {
      props.onChange(null);
      return;
    }
    const id = Number(raw);
    props.onChange(Number.isFinite(id) ? id : null);
  };

  return (
    <Select
      testID={props.testID}
      label={props.label ?? "Danh mục"}
      items={items()}
      value={props.value === null ? null : String(props.value)}
      onValue={handleValue}
      placeholder={props.allowAll ? allLabel() : (props.placeholder ?? "Chọn danh mục")}
      placeholderClass={props.allowAll ? "text-ink" : "text-ink-tertiary"}
      disabled={props.disabled}
      leadingIcon="tag"
      searchable
      searchPlaceholder="Tìm danh mục…"
      searchAccessibilityLabel="Tìm danh mục"
      searchTestID={props.testID ? `${props.testID}-search` : undefined}
      cleanable={props.cleanable ?? Boolean(props.allowAll)}
      clearButtonAccessibilityLabel="Xoá lọc danh mục"
      popupClass="min-w-[340px] max-w-[400px]"
      active={Boolean(props.allowAll && props.value !== null)}
      tooltip={selectedName()}
      empty={
        <View
          testID={props.testID ? `${props.testID}-empty` : undefined}
          class="items-center justify-center px-3 py-5"
        >
          <Text class="text-xs text-ink-secondary">Không tìm thấy danh mục</Text>
        </View>
      }
    />
  );
}
