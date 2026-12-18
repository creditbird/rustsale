import { Scroll, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "./Icon";
import { FOCUS, ROW } from "./recipes";

export interface Column<T> {
  key: string;
  title: string;
  /** Flex weight of the column (default 1). Cells truncate to one line, so a long value never pushes a column. */
  flex?: number;
  /** Fixed width in px, instead of flex. */
  width?: number;
  align?: "left" | "right";
  /** Allows clicking the header cell to sort by this column when `onSort` is provided. */
  sortable?: boolean;
  /** Draws the cell; default is the string of `row[key]`. */
  cell?: (row: T) => JSX.Element | string;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string | number;
  onRow?: (row: T) => void;
  selectedKey?: string | number | null;
  sortKey?: string | null;
  sortDesc?: boolean;
  onSort?: (key: string) => void;
  testID?: string;
  rowTestID?: (row: T) => string;
}

function colClass(c: { flex?: number; width?: number }): string {
  return c.width ? `w-[${c.width}px] shrink-0` : "min-w-0 flex-1";
}

/**
 * A table of rows with a quiet header: 12px secondary titles, hairline under the header, 36px rows,
 * one-line truncating cells, ink wash on hover and for the selected row. Wrap in a screen's empty/loading/error states.
 */
export function DataTable<T>(props: DataTableProps<T>) {
  return (
    <View testID={props.testID} class="min-h-0 flex-1">
      <View class="flex-row items-center gap-3 border-b border-edge px-3 py-2">
        <Each of={props.columns} key={(c) => c.key}>
          {(c) => (
            <If
              when={c().sortable && props.onSort !== undefined}
              else={
                <View class={colClass(c())}>
                  <Text class={`truncate text-xs font-medium text-ink-secondary ${c().align === "right" ? "text-right" : ""}`}>{c().title}</Text>
                </View>
              }
            >
              <BaseButton
                testID={props.testID ? `${props.testID}-sort-${c().key}` : undefined}
                accessibilityLabel={`Sắp xếp theo ${c().title}`}
                onPress={() => props.onSort?.(c().key)}
                class={`group ${colClass(c())} flex-row items-center gap-1 cursor-pointer disabled:cursor-default ${ROW}`}
              >
                <Text class={`truncate text-xs font-medium text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink ${c().align === "right" ? "text-right" : ""}`}>{c().title}</Text>
                <If when={props.sortKey === c().key}>
                  <Icon name={props.sortDesc ? "chevron-down" : "chevron-up"} size={12} />
                </If>
              </BaseButton>
            </If>
          )}
        </Each>
      </View>
      <Scroll class="min-h-0 flex-1">
        <Each of={props.rows} key={props.rowKey}>
          {(row) => (
            <BaseButton
              testID={props.rowTestID?.(row())}
              selected={props.selectedKey != null && props.selectedKey === props.rowKey(row())}
              disabled={props.onRow === undefined}
              accessibilityLabel={String(props.rowKey(row()))}
              onPress={() => props.onRow?.(row())}
              class={`h-9 flex-row items-center gap-3 px-3 cursor-pointer disabled:cursor-default ${ROW} ${FOCUS}`}
            >
              <Each of={props.columns} key={(c) => c.key}>
                {(c) => (
                  <View class={colClass(c())}>
                    {(() => {
                      const cell = c().cell ? c().cell!(row()) : String((row() as Record<string, unknown>)[c().key] ?? "");
                      return typeof cell === "string"
                        ? <Text class={`truncate text-[13px] text-ink ${c().align === "right" ? "text-right" : ""}`}>{cell}</Text>
                        : cell;
                    })()}
                  </View>
                )}
              </Each>
            </BaseButton>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
