// A test-only entry for the molecular tests of Khu 0 (shell) and Khu 15 (Settings), RS-V4 #335.
//
// Unlike `TestApp.tsx` (every command answered by the test file's in-memory core, `routeAll = true`), this one runs the
// REAL wiring in the app's own VM: `startCore()` -> `connectWorker()` -> `workerWire.ts` probes a real `WorkerPool` over
// the protocol-faithful `FakeWorker` -> `settingsWorker.ts` handlers -> `shellSettings.ts` signals. `routeAll` stays
// `false`, so a Settings command that is not wired fails with "no core wired" instead of silently reaching a stand-in.
// The SQLite rows are `SettingsDb`; the `db-dump` button prints them, so a test can read what was really saved.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, signal, Text, View } from "nsh";
import { Shell } from "../Shell";
import { configureCoreRuntime } from "../stores/core";
import { emitCoreEvent } from "../stores/coreEvents";
import { useDesktopDaemonCaller } from "../stores/daemon";
import { useEngineCaller } from "../stores/engineOps";
import { connectWorker, disconnectWorker, enableWorker } from "../stores/workerWire";
import { Button } from "../ui";
import { WorkerPool } from "../worker/pool";
import { FakeWorker, fakeSpawn } from "../testkit/fakeWorker";
import { newSettingsDb, settingsOps, storageDaemonCaller } from "../testkit/settingsOps";

const db = newSettingsDb();
const dump = signal("");
const wired = signal("wiring…");

const pool = new WorkerPool({ readers: 0, timeoutMs: 5000, platform: "linux", spawn: fakeSpawn(() => new FakeWorker(settingsOps(db))) });

const MOL_USER_ID = "00000000-0000-4000-8000-000000000001";
const MOL_BASE_DIR = "/tmp/rs-mol-ishar-ui-data";

// The account gate of the shell talks to the worker: answer it as a signed-in Google account.
const snapshot = (authenticated: boolean) => ({
  configured: true,
  authenticated,
  verified: authenticated,
  user: authenticated ? { id: MOL_USER_ID, email: "mol@rustsale.test" } : null,
  verification: authenticated
    ? { allowed: true, reason: "authenticated" }
    : { allowed: false, reason: "unauthenticated" },
});
let signedIn = true;
useDesktopDaemonCaller(storageDaemonCaller(db));
useEngineCaller(async (op, args) => {
  switch (op) {
    case "license.status":
    case "license.refresh":
      return snapshot(signedIn);
    case "license.prepareUserWorkspace": {
      const uid = typeof args?.user_id === "string" ? args.user_id : MOL_USER_ID;
      return { user_id: uid, data_dir: `${MOL_BASE_DIR}/users/${uid}`, migrated: false };
    }
    case "license.signOut":
      signedIn = false;
      return snapshot(false);
    default:
      throw new Error(`unexpected engine op ${op}`);
  }
});

configureCoreRuntime({
  readProcessDataDir: () => MOL_BASE_DIR,
  isWorkerEnabled: () => true,
  startEngine: () => undefined,
  stopEngine: async () => undefined,
  disconnectWorker: () => disconnectWorker({ stop: async () => undefined }),
  connectWorker: async () => {
    await pool.ready();
    const core = await pool.openDb("rsale.db");
    const w = await connectWorker({ start: async () => ({ pool, db: core }) as never });
    wired.set(`wired ${w.keys.length} keys`);
  },
});
enableWorker(true);

function MolShellApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 right-0 gap-1">
        <Text testID="db-state">{dump()}</Text>
        <View class="flex-row gap-1">
        <Text testID="wiring">{wired()}</Text>
        <Button testID="db-dump" size="sm" label="db" onPress={() => dump.set(JSON.stringify({ n: db.notifications, t: db.tray, c: db.currency, l: db.language, w: db.writes.map((x) => x.op) }))} />
        <Button testID="emit-dnd-on" size="sm" label="dnd-on" onPress={() => emitCoreEvent("tray-dnd-changed", true)} />
        <Button testID="emit-dnd-off" size="sm" label="dnd-off" onPress={() => emitCoreEvent("tray-dnd-changed", false)} />
        <Button
          testID="emit-in-text" size="sm" label="in-text"
          onPress={() => emitCoreEvent("conversation-message-delta", { conversationId: 7, channel: "zalo", message: { direction: "inbound", senderName: "An", textContent: "Chào shop", contentType: "text" } })}
        />
        <Button
          testID="emit-in-group" size="sm" label="in-group"
          onPress={() => emitCoreEvent("conversation-message-delta", { conversation_id: 8, channel: "zalo", kind: "group", title: "Nhóm bán hàng", message: { direction: "inbound", sender_name: "Bình", text_content: "Giá bao nhiêu?", content_type: "text" } })}
        />
        <Button
          testID="emit-out-text" size="sm" label="out-text"
          onPress={() => emitCoreEvent("conversation-message-delta", { conversationId: 9, channel: "zalo", message: { direction: "outbound", textContent: "Dạ vâng", contentType: "text" } })}
        />
        </View>
      </View>
    </View>
  );
}
mount(MolShellApp);
