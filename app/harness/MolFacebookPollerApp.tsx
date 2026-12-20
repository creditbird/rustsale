// Molecular Tier-4 test harness (#356): mounts `Shell` + a test-only trigger button to deliver a
// background `facebook-comments-polled` event inside the headless QuickJS VM.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { FB_POLLER_EVENT } from "../stores/facebookPoller";
import { Button } from "../ui";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();

function MolFacebookPollerApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-60 flex-row gap-1">
        <Button
          testID="emit-fb-polled"
          size="sm"
          label="fb-polled"
          onPress={() =>
            emitCoreEvent(FB_POLLER_EVENT, {
              ok: true,
              source: "background",
              stats: {
                pages_polled: 1,
                posts_scanned: 1,
                comments_seen: 1,
                matched: 1,
                liked: 1,
                public_replied: 1,
                private_replied: 0,
                skipped: 0,
                failed: 1,
              },
            })
          }
        />
      </View>
    </View>
  );
}

mount(MolFacebookPollerApp);
