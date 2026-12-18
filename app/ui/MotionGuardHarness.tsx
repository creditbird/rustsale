// Headless test-only entry for RS #442 Track C (`MolIssue442MotionGuard.test.tsx`).
// Not imported by `App.tsx` or `app/ui/index.ts`, so it adds 0 bytes to the production bundle.
import { mount, signal, Text, View } from "nsh";
import { Button, IconButton } from "./Button";
import { Checkbox } from "./Checkbox";
import { Chip } from "./Chip";
import { DataTable } from "./DataTable";
import { Input } from "./Input";
import { Modal } from "./Modal";
import { Select } from "./Select";
import { Tabs } from "./Tabs";
import { Textarea } from "./Textarea";
import { Toast } from "./Toast";
import { notify } from "../stores/toast";

interface DemoRow {
  id: string;
  name: string;
  score: number;
}

const DEMO_ROWS: DemoRow[] = [
  { id: "r1", name: "An", score: 20 },
  { id: "r2", name: "Bình", score: 10 },
];

function MotionGuardHarness() {
  const underClicks = signal(0);
  const outsideClicks = signal(0);
  const btnClicks = signal(0);
  const iconClicks = signal(0);
  const chipOn = signal(false);
  const checked = signal(false);
  const lineTab = signal("t1");
  const pillTab = signal("p1");
  const searchVal = signal("");
  const noteVal = signal("");
  const selectedVal = signal<string | null>("a");
  const modalOpen = signal(false);
  const modalLocked = signal(false);
  const toastRetries = signal(0);
  const sortKey = signal<string>("name");
  const sortDesc = signal(false);
  const selectedRow = signal<string | null>(null);

  const sortedRows = () => {
    const rows = DEMO_ROWS.slice();
    const k = sortKey();
    const d = sortDesc() ? -1 : 1;
    rows.sort((a, b) => (k === "score" ? (a.score - b.score) * d : a.name.localeCompare(b.name) * d));
    return rows;
  };

  return (
    <View class="flex-1 gap-3 bg-app p-4">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button testID="underneath-btn" label={`Nút nền (${underClicks()})`} onPress={() => underClicks.set(underClicks() + 1)} />
        <Button testID="outside-btn" variant="ghost" label={`Bấm ngoài (${outsideClicks()})`} onPress={() => outsideClicks.set(outsideClicks() + 1)} />
        <Button testID="open-modal-btn" variant="primary" label="Mở Modal" onPress={() => modalOpen.set(true)} />
        <Button testID="toggle-lock-btn" size="sm" label={modalLocked() ? "Mở khoá đóng" : "Khoá đóng"} onPress={() => modalLocked.set(!modalLocked())} />
        <Button testID="disabled-btn" label="Bị khoá" disabled onPress={() => btnClicks.set(btnClicks() + 1)} />
        <Button testID="primary-btn" label={`Đếm (${btnClicks()})`} onPress={() => btnClicks.set(btnClicks() + 1)} />
        <IconButton testID="demo-icon-btn" icon="pencil" label="Chỉnh sửa mục" tooltip="Chỉnh sửa mục" onPress={() => iconClicks.set(iconClicks() + 1)} />
        <Text testID="icon-count">{`icon:${iconClicks()}`}</Text>
      </View>

      <View class="flex-row flex-wrap items-center gap-3">
        <Chip testID="demo-chip" label="Lọc nhanh" selected={chipOn()} onPress={() => chipOn.set(!chipOn())} />
        <Text testID="chip-state">{chipOn() ? "chip:on" : "chip:off"}</Text>
        <Checkbox testID="demo-checkbox" checked={checked()} onChange={(v) => checked.set(v)} label="Đồng ý" />
        <Text testID="checkbox-state">{checked() ? "chk:on" : "chk:off"}</Text>
        <Button
          testID="fire-toast-btn"
          size="sm"
          label="Hiện Toast"
          onPress={() => notify("Thông báo mượt 150ms", "success", () => toastRetries.set(toastRetries() + 1))}
        />
        <Text testID="toast-retries">{`toastRetry:${toastRetries()}`}</Text>
      </View>

      <View class="flex-row items-center gap-4">
        <Tabs
          label="Tab dòng"
          kind="line"
          value={lineTab()}
          onValue={(v) => lineTab.set(v)}
          items={[
            { id: "t1", label: "Tổng quan", testID: "tab-line-1" },
            { id: "t2", label: "Chi tiết", testID: "tab-line-2" },
          ]}
        />
        <Tabs
          label="Tab pill"
          kind="pill"
          value={pillTab()}
          onValue={(v) => pillTab.set(v)}
          items={[
            { id: "p1", label: "Ngày", testID: "tab-pill-1" },
            { id: "p2", label: "Tuần", testID: "tab-pill-2" },
          ]}
        />
        <Text testID="tabs-state">{`tabs:${lineTab()}/${pillTab()}`}</Text>
      </View>

      <View class="flex-row items-center gap-3">
        <View class="w-56">
          <Select
            testID="demo-select"
            label="Chọn kênh"
            value={selectedVal()}
            onValue={(v) => selectedVal.set(v)}
            items={[
              { value: "a", title: "Zalo" },
              { value: "b", title: "WhatsApp" },
              { value: "c", title: "Messenger" },
            ]}
          />
        </View>
        <Text testID="select-state">{`select:${selectedVal() ?? "none"}`}</Text>
        <View class="w-56">
          <Input testID="demo-search" variant="search" value={searchVal()} onValue={(v) => searchVal.set(v)} placeholder="Tìm nhanh…" />
        </View>
      </View>

      <Textarea testID="demo-textarea" value={noteVal()} onValue={(v) => noteVal.set(v)} placeholder="Ghi chú…" />

      <View class="h-40 rounded-[8px] border border-edge">
        <DataTable
          testID="demo-table"
          columns={[
            { key: "name", title: "Tên", sortable: true },
            { key: "score", title: "Điểm", sortable: true, align: "right" },
          ]}
          rows={sortedRows()}
          rowKey={(r) => r.id}
          rowTestID={(r) => `demo-row-${r.id}`}
          selectedKey={selectedRow()}
          sortKey={sortKey()}
          sortDesc={sortDesc()}
          onSort={(key) => {
            if (sortKey() === key) sortDesc.set(!sortDesc());
            else {
              sortKey.set(key);
              sortDesc.set(false);
            }
          }}
          onRow={(r) => selectedRow.set(r.id)}
        />
      </View>
      <Text testID="table-state">{`table:${selectedRow() ?? "none"}:${sortKey()}:${sortDesc() ? "desc" : "asc"}`}</Text>

      <Modal
        testID="demo-modal"
        open={modalOpen()}
        title="Hộp thoại chuẩn 200ms"
        preventClose={modalLocked()}
        onClose={() => modalOpen.set(false)}
      >
        <View class="gap-3">
          <Text testID="demo-modal-body" class="text-[13px] text-ink">Nội dung modal</Text>
          <View class="flex-row justify-end gap-2">
            <Button testID="demo-modal-done" label="Xong" variant="primary" onPress={() => modalOpen.set(false)} />
          </View>
        </View>
      </Modal>

      <Toast />
    </View>
  );
}

mount(MotionGuardHarness);
