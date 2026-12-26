/**
 * RS-V4 #442 (Track C) — UI Motion System Guard (<= 200ms ceiling, 150ms default)
 * & Real NSH Interactive Test Suite (Daylight/Midnight + Reduced Motion).
 *
 * Covers:
 *   1. Static lexer/scanner self-tests proving every forbidden pattern is caught:
 *      - Tailwind `duration-N` / `duration-[Nms]` / `duration-[Ns]` > 200ms
 *      - `transitionDuration`, `createMotion`, `timing`, `LayoutAnimation` > 200ms
 *      - `transition-all` & `transitionProperty: "all"`
 *      - Per-row `signal(` inside `<List>...</List>` render callbacks
 *   2. Live static source scan over ALL non-test `.tsx` files + UI/motion `.ts` files under `app/`
 *      (loaded via NSH's built-in `?url` asset loader with 0 `nsh.json` capability widening).
 *   3. Shared recipe & OpenMausBot UI/UX invariants (`MOTION_FAST`, `MOTION_OVERLAY`, `PRESS_SCALE`,
 *      #372 compatibility, no focus ring on Input/Textarea/Select, `cursor-pointer` on all controls).
 *   4. Real headless NSH interactive tests (`nsh test --trace`) for Modal (Esc + backdrop + click
 *      underneath + preventClose), Select (Esc + click outside + item selection), Tooltip, Toast
 *      (150ms UI-thread entrance + `pointer-events-none` non-blocking + retry), Button, IconButton,
 *      Chip, Checkbox, Tabs (line & pill), DataTable (sort + row selection), plus real Shell/Screens E2E.
 */
import { expect, open, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import {
  Button,
  Checkbox,
  Chip,
  DataTable,
  FIELD,
  FOCUS,
  IconButton,
  Input,
  MOTION_FAST,
  MOTION_OVERLAY,
  POPUP_ITEM,
  PRESS,
  PRESS_SCALE,
  ROW,
  SEARCH_FIELD,
  Select,
  Tabs,
  TEXTAREA,
  Textarea,
} from "./ui";

// Raw source URLs for 100% of non-test `.tsx` files + UI/motion `.ts` modules under `app/`
// (excludes `.nsh/` and `*.test.*`). Loaded via NSH `asset:/` URLs so the guard needs zero `fs.read` widening.
import srcApp from "./App.tsx?url";
import srcShell from "./Shell.tsx?url";
import srcUiBadge from "./ui/Badge.tsx?url";
import srcUiButton from "./ui/Button.tsx?url";
import srcUiCategorySelect from "./ui/CategorySelect.tsx?url";
import srcUiCheckbox from "./ui/Checkbox.tsx?url";
import srcUiChip from "./ui/Chip.tsx?url";
import srcUiDataTable from "./ui/DataTable.tsx?url";
import srcUiIcon from "./ui/Icon.tsx?url";
import srcUiIndex from "./ui/index.ts?url";
import srcUiInput from "./ui/Input.tsx?url";
import srcUiLayout from "./ui/Layout.tsx?url";
import srcUiModal from "./ui/Modal.tsx?url";
import srcUiMotionGuardHarness from "./ui/MotionGuardHarness.tsx?url";
import srcUiRecipes from "./ui/recipes.ts?url";
import srcUiSelect from "./ui/Select.tsx?url";
import srcUiStates from "./ui/States.tsx?url";
import srcUiTabs from "./ui/Tabs.tsx?url";
import srcUiTextarea from "./ui/Textarea.tsx?url";
import srcUiToast from "./ui/Toast.tsx?url";
import srcUiTooltip from "./ui/Tooltip.tsx?url";
import srcCompLeadDetail from "./components/LeadDetail.tsx?url";
import srcCompLeadImportDialog from "./components/LeadImportDialog.tsx?url";
import srcCompLicenseModal from "./components/LicenseModal.tsx?url";
import srcCompUpdateModal from "./components/UpdateModal.tsx?url";
import srcSettingsStorageCard from "./components/settings/StorageManagementCard.tsx?url";
import srcSettingsAccountCard from "./components/settings/AccountCard.tsx?url";
import srcSettingsAccountMetaModal from "./components/settings/AccountMetaModal.tsx?url";
import srcSettingsAccountsHub from "./components/settings/AccountsHub.tsx?url";
import srcSettingsTelegramAccounts from "./components/settings/TelegramAccounts.tsx?url";
import srcConvChannelBadge from "./components/conversation/ChannelBadge.tsx?url";
import srcConvChatWallpaper from "./components/conversation/ChatWallpaper.tsx?url";
import srcConvComposerBox from "./components/conversation/ComposerBox.tsx?url";
import srcConvConversationAvatar from "./components/conversation/ConversationAvatar.tsx?url";
import srcConvConversationInfoDrawer from "./components/conversation/ConversationInfoDrawer.tsx?url";
import srcConvDeleteConversationModal from "./components/conversation/DeleteConversationModal.tsx?url";
import srcConvEmojiStickerPopover from "./components/conversation/EmojiStickerPopover.tsx?url";
import srcConvInboxFilterBar from "./components/conversation/InboxFilterBar.tsx?url";
import srcConvForwardConversationDialog from "./components/conversation/ForwardConversationDialog.tsx?url";
import srcConvGroupMemberProfileModal from "./components/conversation/GroupMemberProfileModal.tsx?url";
import srcConvGroupMembersModal from "./components/conversation/GroupMembersModal.tsx?url";
import srcConvImageGalleryModal from "./components/conversation/ImageGalleryModal.tsx?url";
import srcConvLeadLinkDialogs from "./components/conversation/LeadLinkDialogs.tsx?url";
import srcConvMessageBubble from "./components/conversation/MessageBubble.tsx?url";
import srcConvQuickTemplatesPanel from "./components/conversation/QuickTemplatesPanel.tsx?url";
import srcConvThreadPanels from "./components/conversation/ThreadPanels.tsx?url";
import srcScreenAiApproval from "./screens/AiApprovalScreen.tsx?url";
import srcScreenCampaignCenter from "./screens/CampaignCenterScreen.tsx?url";
import srcScreenCategories from "./screens/CategoriesScreen.tsx?url";
import srcScreenContacts from "./screens/ContactsScreen.tsx?url";
import srcScreenConversation from "./screens/ConversationScreen.tsx?url";
import srcScreenDashboard from "./screens/DashboardScreen.tsx?url";
import srcScreenEmailOutreach from "./screens/EmailOutreachScreen.tsx?url";
import srcScreenFacebookHub from "./screens/FacebookHubScreen.tsx?url";
import srcScreenLeads from "./screens/LeadsScreen.tsx?url";
import srcScreenNewChatDialog from "./screens/NewChatDialog.tsx?url";
import srcScreenOutreachLeads from "./screens/OutreachLeads.tsx?url";
import srcScreenOutreach from "./screens/OutreachScreen.tsx?url";
import srcScreenPipeline from "./screens/PipelineScreen.tsx?url";
import srcScreenPlaceholder from "./screens/Placeholder.tsx?url";
import srcScreenScraperAreaPicker from "./screens/ScraperAreaPicker.tsx?url";
import srcScreenScraper from "./screens/ScraperScreen.tsx?url";
import srcScreenSettings from "./screens/SettingsScreen.tsx?url";
import srcScreenTemplates from "./screens/TemplatesScreen.tsx?url";
import srcScreenWhatsAppOutreach from "./screens/WhatsAppOutreachScreen.tsx?url";
import srcHarnessAiApproval from "./harness/AiApprovalTestApp.tsx?url";
import srcHarnessBackupEvent from "./harness/BackupEventApp.tsx?url";
import srcHarnessChannelFilterEvent from "./harness/ChannelFilterEventApp.tsx?url";
import srcHarnessEvent from "./harness/EventApp.tsx?url";
import srcHarnessGroupDeltaEvent from "./harness/GroupDeltaEventApp.tsx?url";
import srcHarnessIssue424 from "./harness/Issue424ReactivityApp.tsx?url";
import srcHarnessLicense from "./harness/LicenseHarness.tsx?url";
import srcHarnessLoadingState from "./harness/LoadingStateTestApp.tsx?url";
import srcHarnessMolArea5 from "./harness/MolArea5App.tsx?url";
import srcHarnessMolFacebookPoller from "./harness/MolFacebookPollerApp.tsx?url";
import srcHarnessMolIssue370 from "./harness/MolIssue370App.tsx?url";
import srcHarnessMolShell from "./harness/MolShellApp.tsx?url";
import srcHarnessMolUnifiedCampaign from "./harness/MolUnifiedCampaignSchedulerApp.tsx?url";
import srcHarnessTestApp from "./harness/TestApp.tsx?url";
import srcHarnessToast from "./harness/ToastHarness.tsx?url";
import srcShotsApp from "./shots/ShotsApp.tsx?url";
import srcStoreToast from "./stores/toast.ts?url";
import srcStoreConversationAdv from "./stores/conversationAdv.ts?url";
import srcStoreInboxRealtime from "./stores/inboxRealtime.ts?url";

const SCANNED_SOURCES: ReadonlyArray<readonly [string, string]> = [
  ["App.tsx", srcApp],
  ["Shell.tsx", srcShell],
  ["ui/Badge.tsx", srcUiBadge],
  ["ui/Button.tsx", srcUiButton],
  ["ui/CategorySelect.tsx", srcUiCategorySelect],
  ["ui/Checkbox.tsx", srcUiCheckbox],
  ["ui/Chip.tsx", srcUiChip],
  ["ui/DataTable.tsx", srcUiDataTable],
  ["ui/Icon.tsx", srcUiIcon],
  ["ui/index.ts", srcUiIndex],
  ["ui/Input.tsx", srcUiInput],
  ["ui/Layout.tsx", srcUiLayout],
  ["ui/Modal.tsx", srcUiModal],
  ["ui/MotionGuardHarness.tsx", srcUiMotionGuardHarness],
  ["ui/recipes.ts", srcUiRecipes],
  ["ui/Select.tsx", srcUiSelect],
  ["ui/States.tsx", srcUiStates],
  ["ui/Tabs.tsx", srcUiTabs],
  ["ui/Textarea.tsx", srcUiTextarea],
  ["ui/Toast.tsx", srcUiToast],
  ["ui/Tooltip.tsx", srcUiTooltip],
  ["components/LeadDetail.tsx", srcCompLeadDetail],
  ["components/LeadImportDialog.tsx", srcCompLeadImportDialog],
  ["components/LicenseModal.tsx", srcCompLicenseModal],
  ["components/UpdateModal.tsx", srcCompUpdateModal],
  ["components/settings/StorageManagementCard.tsx", srcSettingsStorageCard],
  ["components/settings/AccountCard.tsx", srcSettingsAccountCard],
  ["components/settings/AccountMetaModal.tsx", srcSettingsAccountMetaModal],
  ["components/settings/AccountsHub.tsx", srcSettingsAccountsHub],
  ["components/settings/TelegramAccounts.tsx", srcSettingsTelegramAccounts],
  ["components/conversation/ChannelBadge.tsx", srcConvChannelBadge],
  ["components/conversation/ChatWallpaper.tsx", srcConvChatWallpaper],
  ["components/conversation/ComposerBox.tsx", srcConvComposerBox],
  ["components/conversation/ConversationAvatar.tsx", srcConvConversationAvatar],
  ["components/conversation/ConversationInfoDrawer.tsx", srcConvConversationInfoDrawer],
  ["components/conversation/DeleteConversationModal.tsx", srcConvDeleteConversationModal],
  ["components/conversation/EmojiStickerPopover.tsx", srcConvEmojiStickerPopover],
  ["components/conversation/InboxFilterBar.tsx", srcConvInboxFilterBar],
  ["components/conversation/ForwardConversationDialog.tsx", srcConvForwardConversationDialog],
  ["components/conversation/GroupMemberProfileModal.tsx", srcConvGroupMemberProfileModal],
  ["components/conversation/GroupMembersModal.tsx", srcConvGroupMembersModal],
  ["components/conversation/ImageGalleryModal.tsx", srcConvImageGalleryModal],
  ["components/conversation/LeadLinkDialogs.tsx", srcConvLeadLinkDialogs],
  ["components/conversation/MessageBubble.tsx", srcConvMessageBubble],
  ["components/conversation/QuickTemplatesPanel.tsx", srcConvQuickTemplatesPanel],
  ["components/conversation/ThreadPanels.tsx", srcConvThreadPanels],
  ["screens/AiApprovalScreen.tsx", srcScreenAiApproval],
  ["screens/CampaignCenterScreen.tsx", srcScreenCampaignCenter],
  ["screens/CategoriesScreen.tsx", srcScreenCategories],
  ["screens/ContactsScreen.tsx", srcScreenContacts],
  ["screens/ConversationScreen.tsx", srcScreenConversation],
  ["screens/DashboardScreen.tsx", srcScreenDashboard],
  ["screens/EmailOutreachScreen.tsx", srcScreenEmailOutreach],
  ["screens/FacebookHubScreen.tsx", srcScreenFacebookHub],
  ["screens/LeadsScreen.tsx", srcScreenLeads],
  ["screens/NewChatDialog.tsx", srcScreenNewChatDialog],
  ["screens/OutreachLeads.tsx", srcScreenOutreachLeads],
  ["screens/OutreachScreen.tsx", srcScreenOutreach],
  ["screens/PipelineScreen.tsx", srcScreenPipeline],
  ["screens/Placeholder.tsx", srcScreenPlaceholder],
  ["screens/ScraperAreaPicker.tsx", srcScreenScraperAreaPicker],
  ["screens/ScraperScreen.tsx", srcScreenScraper],
  ["screens/SettingsScreen.tsx", srcScreenSettings],
  ["screens/TemplatesScreen.tsx", srcScreenTemplates],
  ["screens/WhatsAppOutreachScreen.tsx", srcScreenWhatsAppOutreach],
  ["harness/AiApprovalTestApp.tsx", srcHarnessAiApproval],
  ["harness/BackupEventApp.tsx", srcHarnessBackupEvent],
  ["harness/ChannelFilterEventApp.tsx", srcHarnessChannelFilterEvent],
  ["harness/EventApp.tsx", srcHarnessEvent],
  ["harness/GroupDeltaEventApp.tsx", srcHarnessGroupDeltaEvent],
  ["harness/Issue424ReactivityApp.tsx", srcHarnessIssue424],
  ["harness/LicenseHarness.tsx", srcHarnessLicense],
  ["harness/LoadingStateTestApp.tsx", srcHarnessLoadingState],
  ["harness/MolArea5App.tsx", srcHarnessMolArea5],
  ["harness/MolFacebookPollerApp.tsx", srcHarnessMolFacebookPoller],
  ["harness/MolIssue370App.tsx", srcHarnessMolIssue370],
  ["harness/MolShellApp.tsx", srcHarnessMolShell],
  ["harness/MolUnifiedCampaignSchedulerApp.tsx", srcHarnessMolUnifiedCampaign],
  ["harness/TestApp.tsx", srcHarnessTestApp],
  ["harness/ToastHarness.tsx", srcHarnessToast],
  ["shots/ShotsApp.tsx", srcShotsApp],
  ["stores/toast.ts", srcStoreToast],
  ["stores/conversationAdv.ts", srcStoreConversationAdv],
  ["stores/inboxRealtime.ts", srcStoreInboxRealtime],
];

const MAX_DURATION_MS = 200;

export interface MotionViolation {
  file: string;
  line: number;
  rule: "duration-class" | "animation-duration" | "transition-all" | "per-row-signal";
  detail: string;
}

/**
 * Strips `//` and `/* ... *\/` comments while preserving string literals (`'`, `"`, `` ` ``)
 * and newline count so reported line numbers stay exact.
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  let quote: string | null = null;

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : "";

    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && src[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (src[i] === "*" && i + 1 < n && src[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function toMs(raw: string, unit: string): number {
  const value = Number(raw);
  return unit === "s" ? value * 1000 : value;
}

/** Extracts `<List ...>...</List>` bodies (ignoring self-closing `<List ... />`). */
function extractListBlocks(code: string): Array<{ start: number; body: string }> {
  const blocks: Array<{ start: number; body: string }> = [];
  const openRe = /<List(?:\s|>)/g;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(code)) !== null) {
    const start = m.index;
    let i = start + 5;
    let depth = 0;
    let quote: string | null = null;
    let selfClosing = false;
    while (i < code.length) {
      const ch = code[i];
      if (quote !== null) {
        if (ch === "\\") { i += 2; continue; }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; i += 1; continue; }
      if (ch === "{") { depth += 1; i += 1; continue; }
      if (ch === "}") { depth = Math.max(0, depth - 1); i += 1; continue; }
      if (depth === 0 && ch === "/" && code[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        break;
      }
      if (depth === 0 && ch === ">") {
        i += 1;
        break;
      }
      i += 1;
    }
    if (selfClosing) continue;

    const bodyStart = i;
    let listDepth = 1;
    const tagRe = /<\/?List(?:\s|>)/g;
    tagRe.lastIndex = bodyStart;
    let tm: RegExpExecArray | null;
    let bodyEnd = -1;
    while ((tm = tagRe.exec(code)) !== null) {
      if (tm[0].startsWith("</List")) {
        listDepth -= 1;
        if (listDepth === 0) {
          bodyEnd = tm.index;
          break;
        }
      } else {
        listDepth += 1;
      }
    }
    if (bodyEnd !== -1) {
      blocks.push({ start: bodyStart, body: code.slice(bodyStart, bodyEnd) });
      openRe.lastIndex = bodyEnd + 7;
    }
  }
  return blocks;
}

/** Static scanner enforcing all RS #442 Track C motion & reactivity invariants. */
export function scanMotionViolations(file: string, rawSource: string): MotionViolation[] {
  const code = stripComments(rawSource);
  const violations: MotionViolation[] = [];

  // 1a) Tailwind numeric duration utility: `duration-300`, `duration-500`, etc.
  const durNumRe = /\bduration-(\d+)\b/g;
  let m: RegExpExecArray | null;
  while ((m = durNumRe.exec(code)) !== null) {
    const ms = Number(m[1]);
    if (ms > MAX_DURATION_MS) {
      violations.push({
        file,
        line: lineAt(code, m.index),
        rule: "duration-class",
        detail: `${m[0]} (${ms}ms > ${MAX_DURATION_MS}ms)`,
      });
    }
  }

  // 1b) Tailwind arbitrary duration utility: `duration-[250ms]`, `duration-[0.3s]`.
  const durArbRe = /\bduration-\[(\d+(?:\.\d+)?)(ms|s)\]/g;
  while ((m = durArbRe.exec(code)) !== null) {
    const ms = toMs(m[1], m[2]);
    if (ms > MAX_DURATION_MS) {
      violations.push({
        file,
        line: lineAt(code, m.index),
        rule: "duration-class",
        detail: `${m[0]} (${ms}ms > ${MAX_DURATION_MS}ms)`,
      });
    }
  }

  // 2a) Style `transitionDuration: 300` or `transitionDuration: "300ms"` / `"0.3s"`.
  const styleDurRe = /\btransitionDuration\s*:\s*(?:(\d+(?:\.\d+)?)|["'](\d+(?:\.\d+)?)(ms|s)["'])/g;
  while ((m = styleDurRe.exec(code)) !== null) {
    const ms = m[1] !== undefined ? Number(m[1]) : toMs(m[2], m[3]);
    if (ms > MAX_DURATION_MS) {
      violations.push({
        file,
        line: lineAt(code, m.index),
        rule: "animation-duration",
        detail: `${m[0]} (${ms}ms > ${MAX_DURATION_MS}ms)`,
      });
    }
  }

  // 2b) `createMotion` / `timing` / `keyframes` / `LayoutAnimation` duration > 200ms.
  const hasAnimationApi =
    /\b(createMotion|LayoutAnimation|Animated\s*\.\s*(?:timing|keyframes|stagger)|\.timing\s*\(|\.keyframes\s*\(|keyframes\s*:)/.test(
      code,
    );
  if (hasAnimationApi) {
    const objDurRe = /\bduration\s*:\s*(\d+(?:\.\d+)?)/g;
    while ((m = objDurRe.exec(code)) !== null) {
      const ms = Number(m[1]);
      if (ms > MAX_DURATION_MS) {
        violations.push({
          file,
          line: lineAt(code, m.index),
          rule: "animation-duration",
          detail: `animation duration ${ms}ms > ${MAX_DURATION_MS}ms`,
        });
      }
    }

    const layoutCreateRe = /\bLayoutAnimation\s*\.\s*create\s*\(\s*(\d+(?:\.\d+)?)/g;
    while ((m = layoutCreateRe.exec(code)) !== null) {
      const ms = Number(m[1]);
      if (ms > MAX_DURATION_MS) {
        violations.push({
          file,
          line: lineAt(code, m.index),
          rule: "animation-duration",
          detail: `LayoutAnimation.create(${ms}ms > ${MAX_DURATION_MS}ms)`,
        });
      }
    }

    // Built-in `LayoutAnimation` presets default to 300ms / 500ms / 700ms (> 200ms ceiling).
    const layoutPresetRe =
      /\bLayoutAnimation\s*\.\s*(?:Presets\s*\.\s*(?:easeInEaseOut|linear|spring)|(?:easeInEaseOut|linear|spring)\s*\()/g;
    while ((m = layoutPresetRe.exec(code)) !== null) {
      violations.push({
        file,
        line: lineAt(code, m.index),
        rule: "animation-duration",
        detail: `${m[0]} uses preset duration > ${MAX_DURATION_MS}ms`,
      });
    }

    // Built-in string enter presets in `createMotion({ enter: "fadeInUp" })` default to 300-650ms unless duration <= 200 is passed.
    const stringPresetMotionRe = /\bcreateMotion\s*\(\s*\{([^}]*)\}\s*\)/g;
    while ((m = stringPresetMotionRe.exec(code)) !== null) {
      const body = m[1];
      if (/\benter\s*:\s*["'][^"']+["']/.test(body)) {
        const durMatch = /\bduration\s*:\s*(\d+(?:\.\d+)?)/.exec(body);
        if (!durMatch || Number(durMatch[1]) > MAX_DURATION_MS) {
          violations.push({
            file,
            line: lineAt(code, m.index),
            rule: "animation-duration",
            detail: `createMotion string preset missing explicit duration <= ${MAX_DURATION_MS}ms`,
          });
        }
      }
    }
  }

  // 3) Forbid `transition-all` and `transitionProperty: "all"`.
  const transAllRe = /\btransition-all\b/g;
  while ((m = transAllRe.exec(code)) !== null) {
    violations.push({
      file,
      line: lineAt(code, m.index),
      rule: "transition-all",
      detail: "forbidden transition-all class",
    });
  }
  const transPropAllRe = /\btransitionProperty\s*:\s*["']all["']/g;
  while ((m = transPropAllRe.exec(code)) !== null) {
    violations.push({
      file,
      line: lineAt(code, m.index),
      rule: "transition-all",
      detail: 'forbidden transitionProperty: "all"',
    });
  }

  // 4) Forbid per-row `signal(` inside `<List>...</List>` render callbacks.
  const listSignalRe = /\bsignal\s*(?:<[^>\n]+>)?\s*\(/g;
  for (const block of extractListBlocks(code)) {
    listSignalRe.lastIndex = 0;
    while ((m = listSignalRe.exec(block.body)) !== null) {
      violations.push({
        file,
        line: lineAt(code, block.start + m.index),
        rule: "per-row-signal",
        detail: "forbidden signal() inside <List> cell render callback",
      });
    }
  }

  return violations;
}

// =============================================================================
// 1. Static Guard Self-Tests & Full `app/` UI/Screen/Component Source Scan
// =============================================================================

test("#442 guard self-test: catches duration>200ms, transitionDuration, createMotion/timing, transition-all & per-row signal", () => {
  const badDurationClasses = scanMotionViolations(
    "fixture.tsx",
    `
    const a = "transition duration-300 ease-out";
    const b = "transition duration-500";
    const c = "transition duration-[250ms]";
    const d = "transition duration-[0.3s]";
    const ok = "transition duration-150 duration-200 duration-[200ms] duration-[0.2s]";
    // comment duration-700 must be ignored
    `,
  );
  expect(badDurationClasses.map((v) => v.rule)).toEqual([
    "duration-class",
    "duration-class",
    "duration-class",
    "duration-class",
  ]);

  const badAnimDurations = scanMotionViolations(
    "fixture.tsx",
    `
    const s = { transitionDuration: 300 };
    const s2 = { transitionDuration: "250ms" };
    const s3 = { transitionDuration: "0.25s" };
    const m1 = createMotion({ enter: "fadeInUp" });
    const m2 = createMotion({ enter: { duration: 250, keyframes: { opacity: [0, 1] } } });
    v.timing(1, { duration: 350 });
    LayoutAnimation.create(250);
    LayoutAnimation.easeInEaseOut();
    const okM = createMotion({ enter: { duration: 150, keyframes: { opacity: [0, 1] } } });
    `,
  );
  expect(badAnimDurations.length).toBe(8);
  expect(badAnimDurations.every((v) => v.rule === "animation-duration")).toBe(true);

  const badTransitionAll = scanMotionViolations(
    "fixture.tsx",
    `
    const cls = "rounded-lg transition-all duration-150";
    const st = { transitionProperty: "all", transitionDuration: 150 };
    `,
  );
  expect(badTransitionAll.map((v) => v.rule)).toEqual(["transition-all", "transition-all"]);

  const badListSignal = scanMotionViolations(
    "fixture.tsx",
    `
    <List each={items()} keyExtractor={(i) => i.id} estimatedItemSize={44}>
      {(row) => {
        const hovered = signal<boolean>(false);
        return <View><Text>{row().name}</Text></View>;
      }}
    </List>
    `,
  );
  expect(badListSignal.map((v) => v.rule)).toEqual(["per-row-signal"]);
});

test("#442 static guard: 0 duration>200ms, 0 transition-all, 0 per-row signal across all 84 app/ UI/screen/component sources", async () => {
  expect(SCANNED_SOURCES.length).toBe(84);

  const violations: MotionViolation[] = [];
  let scannedBytes = 0;

  for (const [relPath, url] of SCANNED_SOURCES) {
    const res = await fetch(url);
    expect(res.ok).toBe(true);
    const content = await res.text();
    expect(content.length).toBeGreaterThan(0);
    scannedBytes += content.length;
    violations.push(...scanMotionViolations(relPath, content));
  }

  expect(scannedBytes).toBeGreaterThan(200_000);
  expect(violations).toEqual([]);
});

test("#442 recipes & UI-kit contract: motion tokens, #372 parity, no input focus rings, cursor-pointer", () => {
  expect(MOTION_FAST).toBe("duration-150 ease-out");
  expect(MOTION_OVERLAY).toBe("duration-150 ease-out");
  expect(PRESS_SCALE).toContain("transition duration-150 ease-out");
  expect(PRESS_SCALE).toContain("active:scale-[0.97]");
  expect(PRESS_SCALE).toContain("disabled:active:scale-100");
  expect(PRESS_SCALE).toContain("motion-reduce:active:scale-100");

  // #372 compatibility: exact transition-colors duration-150 ease-out, zero transition-all.
  for (const recipe of [PRESS, ROW, FIELD, TEXTAREA, SEARCH_FIELD, POPUP_ITEM]) {
    expect(recipe).toContain("transition-colors duration-150 ease-out");
    expect(recipe).not.toContain("transition-all");
  }

  // openmausbot-nsh-ui-ux: never apply focus-visible:ring on Input, Textarea or Select.
  for (const recipe of [FIELD, TEXTAREA, SEARCH_FIELD]) {
    expect(recipe.includes("ring-focus")).toBe(false);
    expect(recipe.includes("focus-visible:ring")).toBe(false);
  }
  for (const fn of [Input, Textarea, Select]) {
    const src = fn.toString();
    expect(src.includes("ring-focus")).toBe(false);
    expect(src.includes("focus-visible:ring")).toBe(false);
    expect(src.includes("FOCUS")).toBe(false);
  }
  expect(FOCUS).toContain("focus-visible:ring-focus");

  // Mandatory pointer cursors on interactive primitives.
  for (const fn of [Button, IconButton, Select, Tabs, Checkbox, Chip, DataTable]) {
    const src = fn.toString();
    expect(src.includes("cursor-pointer")).toBe(true);
    expect(src.includes("disabled:cursor-default")).toBe(true);
  }
});

// =============================================================================
// 2. Real NSH UI Primitive Interaction Suite (Daylight, Midnight, Reduced Motion)
// =============================================================================

const HARNESS_ENTRY = "./ui/MotionGuardHarness.tsx";

for (const cfg of [
  { label: "light/motion", colorScheme: "light" as const, reducedMotion: false },
  { label: "dark/reducedMotion", colorScheme: "dark" as const, reducedMotion: true },
]) {
  test(`#442 interactive (${cfg.label}): Modal, Select, Tooltip, Toast, Button, IconButton, Chip, Checkbox, Tabs, DataTable`, async () => {
    const app = await open(HARNESS_ENTRY, {
      platform: "linux",
      colorScheme: cfg.colorScheme,
      reducedMotion: cfg.reducedMotion,
      width: 1120,
      height: 760,
    });

    // 1) Button (enabled & disabled) + IconButton + Tooltip
    await app.press("id:primary-btn");
    await app.waitFor("text:Đếm (1)");
    await expect(app.press("id:disabled-btn")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });

    await app.hover("id:demo-icon-btn");
    await app.wait(320);
    await app.waitUntil(() => app.texts().some((t) => t.includes("Chỉnh sửa mục")), { timeout: 3000 });
    await app.press("id:demo-icon-btn");
    await app.waitFor("text:icon:1");

    // 2) Chip + Checkbox + Tabs (line & pill) + Search Input quick-clear
    await app.press("id:demo-chip");
    await app.waitFor("text:chip:on");
    await app.press("id:demo-checkbox");
    await app.waitFor("id:demo-checkbox-tick");
    await app.waitFor("text:chk:on");

    await app.press("id:tab-line-2");
    await app.press("id:tab-pill-2");
    await app.waitFor("text:tabs:t2/p2");

    await app.type("id:demo-search", "test");
    await app.waitFor("id:demo-search-clear");
    await app.press("id:demo-search-clear");
    await app.waitFor("id:demo-search-clear", { state: "gone" });

    // 3) DataTable: sort header + row press
    await app.press("id:demo-table-sort-score");
    await app.waitFor("text:table:none:score:asc");
    await app.press("id:demo-table-sort-score");
    await app.waitFor("text:table:none:score:desc");
    await app.press("id:demo-row-r2");
    await app.waitFor("text:table:r2:score:desc");

    // 4) Select: Escape dismiss, outside-press dismiss, and item choice
    await app.press("id:demo-select-trigger");
    await app.waitFor("id:demo-select-item-b");
    await app.keyboard.press("escape");
    await app.waitFor("id:demo-select-item-b", { state: "gone" });
    expect(app.shows("text:select:a")).toBe(true);

    await app.press("id:demo-select-trigger");
    await app.waitFor("id:demo-select-item-b");
    await app.press("id:outside-btn");
    await app.waitFor("id:demo-select-item-b", { state: "gone" });
    await app.waitFor("text:Bấm ngoài (1)");
    expect(app.shows("text:select:a")).toBe(true);

    await app.press("id:demo-select-trigger");
    await app.waitFor("id:demo-select-item-b");
    await app.press("id:demo-select-item-b");
    await app.waitFor("id:demo-select-item-b", { state: "gone" });
    await app.waitFor("text:select:b");

    // 5) Modal: Esc dismiss + click underneath, backdrop dismiss + click underneath, preventClose lock
    await app.press("id:open-modal-btn");
    await app.waitFor("id:demo-modal-body");
    await app.keyboard.press("escape");
    await app.waitFor("id:demo-modal-body", { state: "gone" });
    await app.press("id:underneath-btn");
    await app.waitFor("text:Nút nền (1)");

    await app.press("id:open-modal-btn");
    await app.waitFor("id:demo-modal-body");
    await app.press("id:demo-modal-backdrop", { position: { x: 12, y: 12 } });
    await app.waitFor("id:demo-modal-body", { state: "gone" });
    await app.press("id:underneath-btn");
    await app.waitFor("text:Nút nền (2)");

    await app.press("id:toggle-lock-btn");
    await app.press("id:open-modal-btn");
    await app.waitFor("id:demo-modal-body");
    expect(app.shows("id:demo-modal-close")).toBe(false);
    await app.keyboard.press("escape");
    await app.wait(80);
    expect(app.shows("id:demo-modal-body")).toBe(true);
    await app.press("id:demo-modal-done");
    await app.waitFor("id:demo-modal-body", { state: "gone" });

    // 6) Toast: 150ms UI-thread entrance, non-blocking overlay (`pointer-events-none`), retry action
    await app.press("id:fire-toast-btn");
    await app.waitFor("id:toast-card");
    await app.waitFor("id:toast-text");
    await app.press("id:underneath-btn");
    await app.waitFor("text:Nút nền (3)");
    await app.press("id:toast-retry");
    await app.waitFor("text:toastRetry:1");
    await app.waitFor("id:toast-card", { state: "gone" });
  });
}

// =============================================================================
// 3. Real Shell & Non-Conversation Screens Smoke Test (Daylight & Midnight)
// =============================================================================

for (const scheme of ["light", "dark"] as const) {
  test(`#442 shell & screens (${scheme}): sidebar nav, LicenseModal Esc/backdrop dismiss, Leads Select & Settings controls`, async () => {
    const dir = `/tmp/rs-442-shell-${scheme}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    await Demo.prepare(dir);
    await startTestCore(dir);
    await Demo.seed();

    const app = await openTestApp({
      colorScheme: scheme,
      platform: "linux",
      width: 1280,
      height: 820,
    });

    // LicenseModal opened from Shell sidebar -> dismiss by Escape -> sidebar still clickable
    await app.waitFor("id:sidebar-license-btn");
    await app.press("id:sidebar-license-btn");
    await app.waitFor("id:license-modal");
    await app.keyboard.press("escape");
    await app.waitFor("id:license-modal", { state: "gone" });

    // Re-open LicenseModal -> dismiss by backdrop press -> switch to Leads immediately
    await app.press("id:sidebar-license-btn");
    await app.waitFor("id:license-modal");
    await app.press("id:license-modal-backdrop", { position: { x: 12, y: 12 } });
    await app.waitFor("id:license-modal", { state: "gone" });

    // LeadsScreen Select: Esc closes cleanly, then real selection applies
    await app.press("id:nav-leads");
    await app.waitFor("id:lead-filter-zalo-trigger");
    await app.press("id:lead-filter-zalo-trigger");
    await app.waitFor("id:lead-filter-zalo-item-verified");
    await app.keyboard.press("escape");
    await app.waitFor("id:lead-filter-zalo-item-verified", { state: "gone" });

    await app.press("id:lead-filter-zalo-trigger");
    await app.waitFor("id:lead-filter-zalo-item-verified");
    await app.press("id:lead-filter-zalo-item-verified");
    await app.waitFor("id:lead-filter-zalo-item-verified", { state: "gone" });

    // SettingsScreen: Tabs + Currency Chips + Account Tabs
    await app.press("id:nav-settings");
    await app.waitFor("id:settings-tab-accounts");
    await app.press("id:settings-currency-USD");
    await app.press("id:settings-tab-accounts");
    await app.waitFor("id:settings-tab-zalo");
    await app.press("id:settings-tab-general");
    await app.waitFor("id:settings-currency-VND");
  });
}
