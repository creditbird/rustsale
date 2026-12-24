// RS #625: the compact strategy picker alone, in a box wide enough for Round-Robin's description to take one line
// and Sticky's two. The cards must then differ in height; equal heights squeeze the longer text against the border.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { RotationStrategyPicker } from "../components/outreach/MultiAccountSelector";

mount(() => (
  <View class="w-[420px] leading-[1.25]">
    <RotationStrategyPicker testIDPrefix="p" compact value={() => "round_robin"} onChange={() => undefined} />
  </View>
));
