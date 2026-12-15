// Molecular Tier-4 test harness (#355): mounts `Shell` + a test-only trigger button to deliver a
// background `unified-campaign-updated` event inside the headless QuickJS VM.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { UNIFIED_CAMPAIGN_UPDATED_EVENT } from "../stores/unifiedCampaignScheduler";
import { Button } from "../ui";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();

function MolUnifiedCampaignSchedulerApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-0 flex-row gap-1">
        <Button
          testID="emit-campaign-updated"
          size="sm"
          label="campaign-updated"
          onPress={() =>
            emitCoreEvent(UNIFIED_CAMPAIGN_UPDATED_EVENT, {
              ok: true,
              source: "background",
              stats: {
                claimed: 1,
                sent: 1,
                retried: 0,
                skipped: 0,
                cancelled: 0,
                failed: 0,
                recovered: 0,
                next_scheduled: 1,
              },
            })
          }
        />
      </View>
    </View>
  );
}

mount(MolUnifiedCampaignSchedulerApp);
