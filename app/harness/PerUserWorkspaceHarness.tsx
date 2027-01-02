// RS #740: Headless UI harness proving that `Shell`-style `<If when={workspaceReady()}><Each of={[workspaceEpoch()]}>`
// completely unmounts and discards screen-local state when signing out User A and signing in User B.
import { mount, signal, Text, View } from "nsh";
import { configureCoreRuntime, syncUserWorkspace } from "../stores/core";
import { inboxUnreadTotal } from "../stores/uiPrefs";
import {
  activeWorkspaceUserId,
  resolveUserDataDir,
  usePrepareUserWorkspace,
  workspaceEpoch,
  workspaceReady,
} from "../stores/userWorkspace";
import { Button } from "../ui";

const USER_A = "11111111-aaaa-4111-8bbb-111111111111";
const USER_B = "22222222-cccc-4222-8ddd-222222222222";
const BASE_DIR = "/tmp/rs-740-ui-harness";

let mountCount = 0;

configureCoreRuntime({
  readProcessDataDir: () => BASE_DIR,
  isWorkerEnabled: () => false,
  connectWorker: async () => ({ keys: [], notes: [] }),
  disconnectWorker: async () => undefined,
  startDaemon: () => undefined,
  stopDaemon: async () => undefined,
  stopRulSidecars: async () => undefined,
});

usePrepareUserWorkspace(async (userId) => ({
  user_id: userId,
  data_dir: resolveUserDataDir(BASE_DIR, userId),
  migrated: false,
}));

function IsolatedScreen() {
  mountCount += 1;
  const instanceId = mountCount;
  const localDraft = signal("empty");
  return (
    <View testID="isolated-screen" class="gap-2 p-4">
      <Text testID="screen-instance">{`instance:${instanceId}`}</Text>
      <Text testID="screen-draft">{`draft:${localDraft()}`}</Text>
      <Text testID="screen-user">{`user:${activeWorkspaceUserId() ?? "none"}`}</Text>
      <Button
        testID="btn-write-draft"
        label="Write Secret A"
        onPress={() => {
          localDraft.set("user-a-private-draft");
          inboxUnreadTotal.set(9);
        }}
      />
    </View>
  );
}

function Harness() {
  return (
    <View class="flex-1 bg-app p-4 gap-2">
      <Text testID="ws-ready">{`ready:${workspaceReady() ? "1" : "0"}`}</Text>
      <Text testID="ws-epoch">{`epoch:${workspaceEpoch()}`}</Text>
      <Text testID="ws-unread">{`unread:${inboxUnreadTotal()}`}</Text>
      <View class="flex-row gap-2">
        <Button
          testID="btn-login-a"
          label="Login A"
          onPress={() => {
            void syncUserWorkspace({
              gateSettled: true,
              configured: true,
              verified: true,
              user: { id: USER_A, email: "a@example.test" },
            });
          }}
        />
        <Button
          testID="btn-signout"
          label="Sign Out"
          onPress={() => {
            void syncUserWorkspace({
              gateSettled: true,
              configured: true,
              verified: false,
              user: null,
            });
          }}
        />
        <Button
          testID="btn-login-b"
          label="Login B"
          onPress={() => {
            void syncUserWorkspace({
              gateSettled: true,
              configured: true,
              verified: true,
              user: { id: USER_B, email: "b@example.test" },
            });
          }}
        />
      </View>
      <If when={workspaceReady()}>
        <Each of={[workspaceEpoch()]} key={(ep) => ep}>
          {() => <IsolatedScreen />}
        </Each>
      </If>
    </View>
  );
}

mount(Harness);
