// Headless test entry for RS #424: `Badge` and `Tabs` must follow a reactive `tone` / `kind` (props read in bindings, not in the body).
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, signal, View } from "nsh";
import { Badge, Button, Tabs } from "../ui";
import type { BadgeTone } from "../ui/Badge";

function Issue424ReactivityApp() {
  const tone = signal<BadgeTone>("success");
  const label = signal("Đã kết nối");
  const kind = signal<"line" | "pill">("line");
  const tab = signal("a");
  return (
    <View class="flex-1 gap-3 bg-app p-4">
      <Badge testID="r424-badge" label={label()} tone={tone()} />
      <Button testID="r424-down" label="Đặt ngắt" onPress={() => { label.set("Đã ngắt"); tone.set("danger"); }} />
      <Button testID="r424-warn" label="Đặt cảnh báo" onPress={() => { label.set("Chập chờn"); tone.set("warning"); }} />
      <Button testID="r424-neutral" label="Đặt trung tính" onPress={() => { label.set("Chưa rõ"); tone.set("neutral"); }} />
      <Button testID="r424-up" label="Đặt nối" onPress={() => { label.set("Đã kết nối"); tone.set("success"); }} />
      <Tabs label="Thử" kind={kind()} value={tab()} onValue={(v) => tab.set(v)} items={[{ id: "a", label: "Một", testID: "r424-tab-a" }, { id: "b", label: "Hai", testID: "r424-tab-b" }]} />
      <Button testID="r424-pill" label="Pill" onPress={() => kind.set("pill")} />
    </View>
  );
}

mount(Issue424ReactivityApp);
