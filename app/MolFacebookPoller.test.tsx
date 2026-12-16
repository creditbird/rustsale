// Molecular Tier-4 (#356): Facebook Comment Automation poller store + FacebookHubScreen UI integration.
// Verifies single-flight guard, `fb-poll-comments-now` button anti-double-click, toast feedback,
// automatic `commentLogs` + `pageHealth` refresh on both manual poll and background `facebook-comments-polled` events.
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { openTestApp, startTestCore } from "./test/testCore";
import { logStepTone, type CommentLog, type FacebookAccount, type PageHealth } from "./stores/facebookHub";
import {
  FB_POLLER_EVENT,
  formatPollSummary,
  parsePollerOutput,
  pollFacebookCommentsOnce,
  pollingComments,
  startFacebookCommentPoller,
  useFacebookPollerDeps,
  type PollerRunOutput,
} from "./stores/facebookPoller";

const dir = `/tmp/rs-356-mol-fb-poller-${Date.now()}`;

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, text: string) => app.texts().some((t) => t.includes(text));

test("store helpers parse poller output, format summaries, and tone processing/delivery_unknown", () => {
  expect(
    parsePollerOutput(
      '{"ok":{"pages_polled":1,"posts_scanned":2,"comments_seen":5,"matched":2,"liked":2,"public_replied":1,"private_replied":1,"skipped":1,"failed":0}}\n',
    ),
  ).toEqual({
    pages_polled: 1,
    posts_scanned: 2,
    comments_seen: 5,
    matched: 2,
    liked: 2,
    public_replied: 1,
    private_replied: 1,
    skipped: 1,
    failed: 0,
    messenger_pages_synced: 0,
    messenger_conversations_checked: 0,
    messenger_messages_ingested: 0,
    messenger_updated_conversation_ids: [],
  });
  expect(parsePollerOutput("not json")).toBeNull();
  expect(parsePollerOutput("")).toBeNull();

  expect(
    formatPollSummary({
      pages_polled: 1,
      posts_scanned: 1,
      comments_seen: 0,
      matched: 0,
      liked: 0,
      public_replied: 0,
      private_replied: 0,
      skipped: 0,
      failed: 0,
    }),
  ).toContain("chưa có bình luận mới");

  expect(
    formatPollSummary({
      pages_polled: 1,
      posts_scanned: 2,
      comments_seen: 4,
      matched: 2,
      liked: 2,
      public_replied: 1,
      private_replied: 1,
      skipped: 1,
      failed: 1,
    }),
  ).toBe("Đã quét bình luận: khớp 2, thích 2, trả lời công khai 1, nhắn riêng 1, bỏ qua 1, lỗi 1.");

  expect(logStepTone("processing")).toBe("warning");
  expect(logStepTone("delivery_unknown")).toBe("warning");
  expect(logStepTone("success")).toBe("success");
  expect(logStepTone("failed")).toBe("danger");
});

test("startFacebookCommentPoller enforces single-flight and emits only on matched/failed in background", async () => {
  const calls: { program: string; args: string[] }[] = [];
  const emitted: { name: string; payload: unknown }[] = [];
  let tickFn: (() => void) | null = null;
  let cleared = false;

  let releaseRun: ((out: PollerRunOutput) => void) | null = null;
  let queuedReply: PollerRunOutput | null = null;

  const stop = startFacebookCommentPoller({
    dataDir: () => "/tmp/rs-356-fake-data",
    emit: (name, payload) => emitted.push({ name, payload }),
    run: (program, args) => {
      calls.push({ program, args });
      if (queuedReply !== null) {
        const r = queuedReply;
        queuedReply = null;
        return Promise.resolve(r);
      }
      return new Promise<PollerRunOutput>((resolve) => {
        releaseRun = resolve;
      });
    },
    setIntervalFn: (fn) => {
      tickFn = fn;
      return 42;
    },
    clearIntervalFn: (h) => {
      if (h === 42) cleared = true;
    },
  });

  try {
    expect(tickFn).not.toBeNull();
    // Tick 1 starts an in-flight run; Tick 2 while in-flight must NOT spawn a second process.
    tickFn!();
    tickFn!();
    expect(calls.length).toBe(1);
    expect(calls[0].program).toBe("/opt/rustsale-v4/rustsale-fb-poller");
    expect(calls[0].args).toEqual(["--data-dir", "/tmp/rs-356-fake-data", "--once"]);
    expect(pollingComments()).toBe(true);

    // Resolve with 0 matched / 0 failed -> background tick stays quiet (no UI event spam).
    releaseRun!({
      code: 0,
      signal: null,
      stdout: '{"ok":{"pages_polled":1,"posts_scanned":1,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
      stderr: "",
    });
    await eventually(async () => !pollingComments());
    expect(emitted.length).toBe(0);

    // Tick 3 finds a match -> emits `facebook-comments-polled` with source: "background".
    queuedReply = {
      code: 0,
      signal: null,
      stdout: '{"ok":{"pages_polled":1,"posts_scanned":2,"comments_seen":3,"matched":1,"liked":1,"public_replied":1,"private_replied":0,"skipped":0,"failed":0}}\n',
      stderr: "",
    };
    tickFn!();
    await eventually(async () => emitted.length === 1);
    expect(emitted[0].name).toBe(FB_POLLER_EVENT);
    expect((emitted[0].payload as { source?: string; ok?: boolean }).source).toBe("background");
    expect((emitted[0].payload as { ok?: boolean }).ok).toBe(true);

    // Direct concurrent pollFacebookCommentsOnce shares the exact same in-flight promise.
    const p1 = pollFacebookCommentsOnce({
      deps: {
        dataDir: () => "/tmp/rs-356-fake-data",
        emit: (name, payload) => emitted.push({ name, payload }),
        run: (program, args) => {
          calls.push({ program, args });
          return new Promise<PollerRunOutput>((resolve) => {
            releaseRun = resolve;
          });
        },
      },
    });
    const p2 = pollFacebookCommentsOnce();
    expect(calls.length).toBe(3);
    releaseRun!({
      code: 0,
      signal: null,
      stdout: '{"ok":{"pages_polled":1,"posts_scanned":1,"comments_seen":1,"matched":1,"liked":1,"public_replied":0,"private_replied":0,"skipped":0,"failed":0}}\n',
      stderr: "",
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    expect(pollingComments()).toBe(false);
  } finally {
    stop();
    expect(cleared).toBe(true);
    useFacebookPollerDeps(null);
  }
});

test("FacebookHubScreen: fb-poll-comments-now blocks double-click, shows toast, refreshes logs & health, and reacts to background events", async () => {
  await startTestCore(dir);

  const account: FacebookAccount = {
    channelAccountId: 201,
    pageId: "page-356",
    pageName: "Shop 356",
    avatarUrl: null,
    tokenStatus: "valid",
    grantedScopes: ["pages_manage_posts", "pages_read_engagement"],
    runtimeStatus: "connected",
    lastConnectedAt: "2026-12-14T08:00:00Z",
    lastError: null,
    updatedAt: "2026-12-14T08:00:00Z",
  };

  let logs: CommentLog[] = [];
  let health: PageHealth = {
    page_id: "page-356",
    token_status: "valid",
    granted_scopes: ["pages_manage_posts", "pages_read_engagement"],
    active_scheduled_count: 0,
    active_automations_count: 1,
    updated_at: "2026-12-14T08:00:00Z",
  };
  let logsFetchCount = 0;
  let healthFetchCount = 0;
  const pollerRuns: { program: string; args: string[] }[] = [];
  let enteredManualRun: () => void = () => undefined;
  const manualRunEntered = new Promise<void>((resolve) => {
    enteredManualRun = resolve;
  });
  let releaseManualRun: (out: PollerRunOutput) => void = () => undefined;
  let nextRunResult: PollerRunOutput | null = null;

  const app = await openTestApp({
    entry: "./harness/MolFacebookPollerApp.tsx",
    modules: {
      process: {
        "default.run": (program: string, args: string[]) => {
          if (program === "/opt/rustsale-v4/rustsale-fb-poller") {
            pollerRuns.push({ program, args });
            if (nextRunResult !== null) {
              const r = nextRunResult;
              nextRunResult = null;
              return Promise.resolve(r);
            }
            enteredManualRun();
            return new Promise<PollerRunOutput>((resolve) => {
              releaseManualRun = resolve;
            });
          }
          return Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" });
        },
      },
    },
    overrides: {
      "Facebook.accounts": () => [{ ...account }],
      "Facebook.scheduledPosts": () => [],
      "Facebook.commentAutomations": () => [
        {
          id: 1,
          channel_account_id: 201,
          page_id: "page-356",
          rule_name: "Auto Báo Giá",
          post_ids: [],
          keywords: ["giá"],
          match_mode: "contains",
          auto_like: true,
          public_reply_template: "Chào {{name}}",
          private_reply_template: "Inbox {{name}}",
          is_enabled: true,
          created_at: "2026-12-14T08:00:00Z",
          updated_at: "2026-12-14T08:00:00Z",
        },
      ],
      "Facebook.commentLogs": () => {
        logsFetchCount += 1;
        return logs.map((l) => ({ ...l }));
      },
      "Facebook.pageHealth": () => {
        healthFetchCount += 1;
        return { ...health, granted_scopes: [...health.granted_scopes] };
      },
    },
  });

  await app.setViewport(1280, 1080);
  await app.press("id:nav-facebook_hub");
  await app.waitFor("id:fb-hub-screen");
  await app.waitFor("id:fb-tab-automations");
  await app.press("id:fb-tab-automations");
  await app.waitFor("id:fb-poll-comments-now");

  const logsBeforeManual = logsFetchCount;
  const healthBeforeManual = healthFetchCount;

  // Click "Quét bình luận ngay" -> enters in-flight state, second press is rejected (disabled).
  // NSH `app.press` awaits any stubbed native-module promise started during the click, so keep
  // `firstPress` pending while inspecting the busy state, then release the gate.
  const firstPress = app.press("id:fb-poll-comments-now");
  try {
    await Promise.race([
      manualRunEntered,
      firstPress.then(() => {
        throw new Error("poll press finished before manualRunEntered");
      }),
    ]);
    await app.waitUntil(() => pollerRuns.length === 1 && has(app, "Đang quét…"), { timeout: 8000 });
    expect(app.enabled("id:fb-poll-comments-now")).toBe(false);
    await expect(app.press("id:fb-poll-comments-now")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(pollerRuns.length).toBe(1);
    expect(pollerRuns[0].args).toEqual(["--data-dir", dir, "--once"]);

    // Simulate poller writing a new comment log before exiting 0.
    logs = [
      {
        id: 701,
        comment_id: "cmt-356-1",
        page_id: "page-356",
        post_id: "post-356-1",
        sender_psid: "psid-701",
        sender_name: "Trần Minh 356",
        comment_text: "Cho xin giá nhé",
        automation_id: 1,
        like_status: "success",
        public_reply_status: "success",
        private_reply_status: "success",
        skip_reason: null,
        error_message: null,
        created_at: "2026-12-14T08:05:00Z",
        updated_at: "2026-12-14T08:05:01Z",
      },
    ];
  } finally {
    releaseManualRun({
      code: 0,
      signal: null,
      stdout:
        '{"ok":{"pages_polled":1,"posts_scanned":1,"comments_seen":1,"matched":1,"liked":1,"public_replied":1,"private_replied":1,"skipped":0,"failed":0}}\n',
      stderr: "",
    });
  }
  await firstPress;

  await app.waitFor("id:fb-log-row-701");
  await app.waitUntil(() => has(app, "Trần Minh 356"));
  await app.waitUntil(() => has(app, "khớp 1"));
  await app.waitUntil(() => has(app, "Quét bình luận ngay"));
  // Exactly one refresh pair for the manual click (no duplicate refresh from manual event echo).
  expect(logsFetchCount).toBe(logsBeforeManual + 1);
  expect(healthFetchCount).toBe(healthBeforeManual + 1);

  // Error exit shows danger toast and re-enables button.
  nextRunResult = {
    code: 1,
    signal: null,
    stdout: "",
    stderr: "vault key missing",
  };
  await app.press("id:fb-poll-comments-now");
  await app.waitUntil(() => has(app, "vault key missing"));
  await app.waitUntil(() => has(app, "Quét bình luận ngay"));

  // Background `facebook-comments-polled` event refreshes both logs and pageHealth automatically.
  const logsBeforeBg = logsFetchCount;
  const healthBeforeBg = healthFetchCount;
  logs = [
    {
      id: 702,
      comment_id: "cmt-356-2",
      page_id: "page-356",
      post_id: "post-356-1",
      sender_psid: "psid-702",
      sender_name: "Lê Hoa Background",
      comment_text: "Báo giá sỉ",
      automation_id: 1,
      like_status: "success",
      public_reply_status: "success",
      private_reply_status: "delivery_unknown",
      skip_reason: null,
      error_message: "graph 503",
      created_at: "2026-12-14T08:10:00Z",
      updated_at: "2026-12-14T08:10:02Z",
    },
    ...logs,
  ];
  health = { ...health, token_status: "expired" };

  await app.press("id:emit-fb-polled");

  await app.waitFor("id:fb-log-row-702");
  await app.waitUntil(() => has(app, "Lê Hoa Background"));
  expect(logsFetchCount).toBeGreaterThan(logsBeforeBg);
  expect(healthFetchCount).toBeGreaterThan(healthBeforeBg);
});
