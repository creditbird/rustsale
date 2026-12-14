// Headless test entry mounting `AiApprovalScreen` directly after `ai_approval` was removed from
// the sidebar `NAV` in RS-V4 #360, keeping screen-level tests covered without a sidebar menu item.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { AiApprovalScreen } from "../screens/AiApprovalScreen";
import { Toast } from "../ui";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();
mount(() => (
  <View class="flex-1 bg-app">
    <AiApprovalScreen />
    <Toast />
  </View>
));
