// RS #438: "Bấm mở tệp hoặc mở thư mục không thấy mở". Opening an attachment stages it as `open-cache/<id>/<name>.<ext>` and hands it to the
// util worker's detached launcher (`system.openDetached`); "Mở thư mục" saves it once into `exports/` and opens that folder. The same
// handlers serve Zalo, WhatsApp, Messenger and Email, the message card, the Info Drawer, the image gallery and Settings.
// Headless: a fake disk and a fake launcher, so the real xdg-open / file manager is not exercised here.
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { TINY_PNG_BYTES, createArea5Rig, openMolArea5, type App, type Area5Rig } from "./test/area5Rig";
import { fakeSystem, putFile } from "./gapFakes";
import { exportsDir, openCacheDir, spoolDir } from "./stores/gapShims";

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"] as const;
const FILES = [
  { name: "hop-dong.pdf", mime: "application/pdf" },
  { name: "bang-gia.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  { name: "bao-cao.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  { name: "thong-bao.pdf", mime: "application/pdf" },
] as const;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Seeded {
  rig: Area5Rig;
  dataDir: string;
  fileId: (i: number) => number;
  imageId: (i: number) => number;
}

function seed(): Seeded {
  const rig = createArea5Rig(`/tmp/rs-438-open-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const dataDir = rig.sys.dataDir;
  const spool = spoolDir(dataDir);
  rig.sys.files.set(spool, { kind: "dir" });
  const fileId = (i: number) => 6000 + i;
  const imageId = (i: number) => 6100 + i;
  rig.inboxRows = CHANNELS.map((channel, i) => ({
    key: `lead:${500 + i}`,
    kind: "customer",
    leadId: 500 + i,
    conversationId: 8500 + i,
    identityId: 500 + i,
    title: `Khách ${channel}`,
    lastMessagePreview: `Tin ${channel}`,
    lastMessageAt: `2026-12-18T10:0${i}:00Z`,
    unreadCount: 0,
    channels: [{ channel, messageCount: 2, unreadCount: 0 }],
    replyTargets: [{ conversationId: 8500 + i, channelAccountId: i + 1, channel, conversationKind: "direct" }],
  }));
  CHANNELS.forEach((channel, i) => {
    const file = FILES[i];
    const filePath = `${spool}/stage-${String(i).padStart(32, "0")}.dat`;
    const imagePath = `${spool}/stage-${String(i + 10).padStart(32, "0")}.dat`;
    putFile(rig.sys, filePath, `CONTENT-${channel}`);
    rig.sys.files.set(imagePath, { kind: "file", data: TINY_PNG_BYTES });
    rig.attachmentDownloads[fileId(i)] = { id: fileId(i), fileName: file.name, mimeType: file.mime, localPath: filePath };
    rig.attachmentDownloads[imageId(i)] = { id: imageId(i), fileName: `anh-${channel}.png`, mimeType: "image/png", localPath: imagePath };
    const messages = [
      {
        id: 9000 + i * 2,
        conversationId: 8500 + i,
        channel,
        direction: "inbound",
        contentType: "file",
        textContent: null,
        occurredAt: `2026-12-18T09:0${i}:00Z`,
        status: "received",
        attachments: [{ id: fileId(i), mediaType: "document", mimeType: file.mime, fileName: file.name, sizeBytes: 4096 }],
      },
      {
        id: 9001 + i * 2,
        conversationId: 8500 + i,
        channel,
        direction: "inbound",
        contentType: "image",
        textContent: null,
        occurredAt: `2026-12-18T09:3${i}:00Z`,
        status: "received",
        attachments: [{ id: imageId(i), mediaType: "image", mimeType: "image/png", fileName: `anh-${channel}.png` }],
      },
    ];
    rig.timelinesByLead[500 + i] = messages;
    rig.timelinesByConv[8500 + i] = messages;
  });
  return { rig, dataDir, fileId, imageId };
}

const cache = (s: Seeded, id: number, name: string) => `${openCacheDir(s.dataDir)}/${id}/${name}`;
const detachedFiles = (s: Seeded) => s.rig.openDetached.filter((r) => r.kind === "file").map((r) => r.target);
const detachedFolders = (s: Seeded) => s.rig.openDetached.filter((r) => r.kind === "folder");

async function openChannel(app: App, i: number, fileTestId: string): Promise<void> {
  await app.waitFor(`id:inbox-lead:${500 + i}`, { timeout: 8000 });
  await app.press(`id:inbox-lead:${500 + i}`);
  await app.waitFor(fileTestId, { timeout: 8000 });
}

test("RS #438: clicking the file name opens <open-cache>/<id>/<name> with its own extension, once staged, on Zalo / WhatsApp / Messenger / Email", async () => {
  const s = seed();
  const app = await openMolArea5(s.rig);
  for (let i = 0; i < CHANNELS.length; i++) {
    const id = s.fileId(i);
    const target = cache(s, id, FILES[i].name);
    await openChannel(app, i, `id:msg-file-body-${id}`);
    await app.press(`id:msg-file-body-${id}`);
    await app.waitUntil(() => detachedFiles(s).includes(target), { timeout: 4000 });
    // The staged copy carries the real bytes under the sender's name, never `stage-<hex>.dat`.
    expect(s.rig.sys.writes.filter((w) => w.path === target).length).toBe(1);
    expect(detachedFiles(s).some((t) => t.endsWith(".dat"))).toBe(false);
    // A second click reuses the staged file (no second write) and opens again.
    await app.press(`id:msg-file-open-${id}`);
    await app.waitUntil(() => detachedFiles(s).filter((t) => t === target).length === 2, { timeout: 4000 });
    expect(s.rig.sys.writes.filter((w) => w.path === target).length).toBe(1);
  }
  expect(s.rig.sys.runs.length).toBe(0);
  // RS #529 (Alice B1/B2): WhatsApp E2E document routes through downloadWhatsappMedia once (cached) and NEVER downloadAttachment.
  const waFileId = s.fileId(1);
  expect(
    s.rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment" && Number(c.args.attachmentId) === waFileId),
  ).toEqual([]);
  expect(
    s.rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadWhatsappMedia" && Number(c.args.attachmentId) === waFileId),
  ).toEqual([{ op: "conversationNetwork.downloadWhatsappMedia", args: { attachmentId: waFileId } }]);
});

test("RS #438/#529 (Alice B1): failed WhatsApp document decrypt (bad_mac) never falls back to downloadAttachment and writes nothing", async () => {
  const s = seed();
  const waFileId = s.fileId(1);
  s.rig.engineFailures["conversationNetwork.downloadWhatsappMedia"] = {
    workerCode: "APP_ERROR",
    message: "wa_media:bad_mac: Chữ ký (MAC) của tệp không hợp lệ, tệp đã bị loại bỏ.",
  };
  const app = await openMolArea5(s.rig);
  await openChannel(app, 1, `id:msg-file-body-${waFileId}`);
  await app.press(`id:msg-file-body-${waFileId}`);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Chữ ký (MAC)")), { timeout: 4000 });
  await app.press(`id:msg-file-folder-${waFileId}`);
  await app.press(`id:msg-file-save-${waFileId}`);
  await pause(200);
  expect(
    s.rig.engineCalls.filter((c) => c.op === "conversationNetwork.downloadAttachment" && Number(c.args.attachmentId) === waFileId),
  ).toEqual([]);
  expect(detachedFiles(s)).toEqual([]);
  expect(detachedFolders(s)).toEqual([]);
  expect(s.rig.sys.writes.some((w) => w.path.includes("/open-cache/") || w.path.includes("/exports/"))).toBe(false);
});

test("RS #438: 'Mở thư mục' saves once into exports/, never makes a (2) copy, and opens exports/ detached, on 4 channels", async () => {
  const s = seed();
  const app = await openMolArea5(s.rig);
  const exports = exportsDir(s.dataDir);
  for (let i = 0; i < CHANNELS.length; i++) {
    const id = s.fileId(i);
    const name = FILES[i].name;
    await openChannel(app, i, `id:msg-file-folder-${id}`);
    await app.press(`id:msg-file-folder-${id}`);
    await app.waitUntil(() => detachedFolders(s).length === i * 3 + 1, { timeout: 4000 });
    await app.press(`id:msg-file-folder-${id}`);
    await app.waitUntil(() => detachedFolders(s).length === i * 3 + 2, { timeout: 4000 });
    // "Lưu tệp" afterwards still lands on the same file.
    await app.press(`id:msg-file-save-${id}`);
    await app.waitUntil(() => s.rig.sys.files.has(`${exports}/${name}`), { timeout: 4000 });
    await pause(100);
    expect(s.rig.sys.writes.filter((w) => w.path === `${exports}/${name}`).length).toBe(1);
    const dot = name.lastIndexOf(".");
    expect(s.rig.sys.files.has(`${exports}/${name.slice(0, dot)} (2)${name.slice(dot)}`)).toBe(false);
    expect(detachedFolders(s).every((r) => r.target === exports)).toBe(true);
    // The click on the save button counts as one more folder-less action: keep the running total in step.
    await app.press(`id:msg-file-folder-${id}`);
    await app.waitUntil(() => detachedFolders(s).length === i * 3 + 3, { timeout: 4000 });
  }
  expect(s.rig.sys.runs.length).toBe(0);
});

test("RS #438: Info Drawer shared files open the file and its folder; the gallery 'Mở' opens the staged image, on 4 channels", async () => {
  const s = seed();
  const app = await openMolArea5(s.rig);
  const exports = exportsDir(s.dataDir);
  for (let i = 0; i < CHANNELS.length; i++) {
    const id = s.fileId(i);
    await openChannel(app, i, `id:msg-file-body-${id}`);

    await app.press("id:conv-info-drawer-toggle");
    await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
    await app.press("id:drawer-shared-tab-file");
    await app.waitFor(`id:drawer-shared-file-${id}`, { timeout: 4000 });
    await app.press(`id:drawer-shared-file-open-${id}`);
    await app.waitUntil(() => detachedFiles(s).includes(cache(s, id, FILES[i].name)), { timeout: 4000 });
    const before = detachedFolders(s).length;
    await app.press(`id:drawer-shared-file-folder-${id}`);
    await app.waitUntil(() => detachedFolders(s).length === before + 1, { timeout: 4000 });
    expect(detachedFolders(s)[before].target).toBe(exports);
    expect(s.rig.sys.files.has(`${exports}/${FILES[i].name}`)).toBe(true);
    await app.press("id:conv-info-drawer-close");
    await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });

    const img = s.imageId(i);
    await app.waitFor(`id:msg-img-${img}`, { timeout: 8000 });
    await app.press(`id:msg-img-${img}`);
    await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
    await app.press("id:gallery-open-btn");
    await app.waitUntil(() => detachedFiles(s).includes(cache(s, img, `anh-${CHANNELS[i]}.png`)), { timeout: 4000 });
    await app.press("id:gallery-close-btn");
    await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
  }
  expect(s.rig.sys.runs.length).toBe(0);
});

test("RS #438: a runnable name is refused before anything is staged or opened (no detached call, no write to open-cache)", async () => {
  const s = seed();
  const bad = { id: s.fileId(0), name: "setup.exe" };
  s.rig.attachmentDownloads[bad.id] = { ...s.rig.attachmentDownloads[bad.id]!, fileName: bad.name, mimeType: "application/octet-stream" };
  const msgs = s.rig.timelinesByLead[500] as Array<{ attachments: Array<Record<string, unknown>> }>;
  msgs[0].attachments = [{ id: bad.id, mediaType: "document", mimeType: "application/octet-stream", fileName: bad.name, sizeBytes: 10 }];
  const app = await openMolArea5(s.rig);
  await openChannel(app, 0, `id:msg-file-body-${bad.id}`);
  await app.press(`id:msg-file-body-${bad.id}`);
  await pause(400);
  expect(detachedFiles(s).length).toBe(0);
  expect(s.rig.sys.writes.some((w) => w.path.includes("/open-cache/"))).toBe(false);
  expect(s.rig.sys.runs.length).toBe(0);
});

// ---- Settings: the backup card's "Mở thư mục" ----

const dir = `/tmp/rustsale-v4-mol438-${Date.now()}`;
let prepared: Promise<unknown> | undefined;
async function ready(): Promise<void> {
  prepared ??= (async () => {
    await Demo.prepare(dir);
    await startTestCore(dir);
  })();
  await prepared;
  await startTestCore(dir);
}

test("RS #438: Settings → 'Mở thư mục' of the backup opens the backup's folder through the detached launcher with the data dir", async () => {
  await ready();
  const detached: Array<{ kind: string; target: string; dataDir?: string }> = [];
  const sys = fakeSystem();
  const app = await openTestApp({
    sys,
    overrides: {
      "Engine.system.openDetached": (req: unknown) => {
        detached.push(req as { kind: string; target: string; dataDir?: string });
        return { opened: true };
      },
      "Settings.createBackup": () => ({
        outputPath: "/data/exports/rsale-backup-20261218-100000.rsbak",
        fileName: "rsale-backup-20261218-100000.rsbak",
        sizeBytes: 2048,
        sha256: "abc",
        createdAt: "2026-12-18T10:00:00Z",
        sanitized: true,
        summary: { channels: { zalo: 1, whatsapp: 1, messenger: 1, email: 1 } },
      }),
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-backup-card");
  await app.press("id:settings-backup-create-open");
  await app.waitFor("id:settings-backup-create-modal");
  await app.press("id:settings-backup-create-run");
  await app.waitFor("id:settings-backup-open-folder", { timeout: 8000 });
  await app.press("id:settings-backup-open-folder");
  await app.waitUntil(() => detached.length === 1, { timeout: 4000 });
  expect(detached[0].kind).toBe("folder");
  expect(detached[0].target).toBe("/data/exports");
  expect(typeof detached[0].dataDir).toBe("string");
  expect(sys.runs.length).toBe(0);
});
