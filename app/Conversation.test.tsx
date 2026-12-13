import { expect, test } from "nsh/test";
import { Conversations } from "./stores/coreBridge";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";

let seeded: Promise<unknown> | undefined;
const dir = `/tmp/rustsale-v3-ui2-conv-${Date.now()}`;

async function openConversation(entry = "./App.tsx") {
  await Demo.prepare(dir);
  await startTestCore(dir);
  seeded ??= Demo.seed();
  await seeded;
  const app = await openTestApp({ entry });
  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}
const has = (app: Awaited<ReturnType<typeof openConversation>>, s: string) => app.texts().some((t) => t.includes(s));

// First on purpose: the seed's unread line is cleared (in the core) by the first test that opens that chat.
test("opening a conversation clears its unread badge at once", async () => {
  const app = await openConversation();
  const page = (await Conversations.inboxPage({ sort: "recent" }, null, 50)) as { items: { key: string; unreadCount: number; title: string }[] };
  const mine = page.items.find((i) => i.key === "lead:3");
  if (!mine || mine.unreadCount === 0) throw new Error("the seed has no unread conversation to open");
  await app.waitUntil(() => app.texts().includes(String(mine.unreadCount)), { timeout: 8000 });
  await app.press("id:inbox-lead:3");
  await app.waitUntil(() => !app.texts().includes(String(mine.unreadCount)), { timeout: 4000 });
});

test("the inbox lists the seeded conversations, and choosing one loads its timeline", async () => {
  const app = await openConversation();
  await app.waitUntil(() => has(app, "3 hội thoại"), { timeout: 8000 });
  await app.press("id:inbox-lead:1");
  await app.waitUntil(() => has(app, "báo giá lô 29"), { timeout: 8000 });
  expect(has(app, "Sarah Harrington")).toBe(true);
});

test("sending with an empty composer is refused before the core is asked", async () => {
  const app = await openConversation();
  await app.press("id:inbox-lead:1");
  await app.waitFor("id:send");
  await app.press("id:send");
  await app.waitUntil(() => has(app, "Nhập nội dung"), { timeout: 4000 });
});

test("the newest message is at the bottom, the oldest is not on screen", async () => {
  const app = await openConversation();
  await app.press("id:inbox-lead:1");
  await app.waitUntil(() => has(app, "báo giá lô 29"), { timeout: 8000 });
  // NSH 0.8.1: `texts()` lists the content of a scroll view or list the user can scroll (scrolling brings it in), so the
  // oldest row is in `texts()` even when it is above the viewport. "Not on screen" is now where layout puts it: the list
  // opens at its end, so the oldest message lies wholly above the list's visible area.
  // `text:` matches a whole text, so the bubbles are picked by regex. The list is virtualized and opens at its end: the
  // oldest row is either not rendered at all (no layout) or laid out wholly above the visible area; never inside it.
  const list = app.layout("id:chat-list");
  if (!list) throw new Error("the chat list must be laid out");
  const oldest = app.layout("id:chat-list >> text:/hàng số 0 ạ\\?$/");
  if (oldest) {
    expect(oldest.y + oldest.height <= list.y).toBe(true);
  }
  // The newest message must be laid out inside the list, at its bottom edge, and not above the older one it follows.
  const newest = app.layout("id:chat-list >> text:/báo giá lô 29 trong hôm nay ạ\\.$/");
  if (!newest) throw new Error("the newest message must be laid out: the list opens at its end");
  expect(newest.y >= list.y).toBe(true);
  expect(newest.y + newest.height <= list.y + list.height + 1).toBe(true);
  expect(list.y + list.height - (newest.y + newest.height) < 120).toBe(true);
});

test("a sticker and a photo show a label, not an empty bubble", async () => {
  const app = await openConversation();
  await app.press("id:inbox-lead:3");
  await app.waitUntil(() => has(app, "[Sticker]"), { timeout: 8000 });
  expect(has(app, "[Ảnh]")).toBe(true);
});

test("a message delta from the core shows up without reopening the chat", async () => {
  const app = await openConversation("./harness/EventApp.tsx");
  await app.press("id:inbox-lead:1");
  await app.waitUntil(() => has(app, "báo giá lô 29"), { timeout: 8000 });
  await app.press("id:emit-delta");
  await app.waitUntil(() => has(app, "tin mới từ sự kiện"), { timeout: 4000 });
});

test("the old conversation-updated name no longer reloads anything", async () => {
  const app = await openConversation("./harness/EventApp.tsx");
  await app.press("id:inbox-lead:1");
  await app.waitUntil(() => has(app, "báo giá lô 29"), { timeout: 8000 });
  await app.press("id:emit-updated");
  await new Promise((r) => setTimeout(r, 400));
  expect(has(app, "không được hiện")).toBe(false);
});
