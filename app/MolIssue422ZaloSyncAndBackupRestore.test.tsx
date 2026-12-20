// RS #422 (RSale 0.1.0-19): (1) a Zalo group syncs its older history from the server on open and when the person pulls past the
// local top; Messenger/WhatsApp/Email never call `zalo.sync_group_history`; (2) Settings → Chung has "Sao lưu & Khôi phục dữ liệu"
// (one `.rsbak` file): create, then restore in two steps through a chunked stage. Headless, against the test core with overrides.
import { expect, test } from "nsh/test";
import { Demo } from "./test/demoHarness";
import { emitEvent } from "./harness/emitEvent";
import { openTestApp, startTestCore, type OpenTestAppOptions } from "./test/testCore";
import { fakeSystem } from "./gapFakes";
import { BACKUP_CHUNK_BYTES, BACKUP_SAY, formatBytes, hasBackupExtension, pickAndStageBackup, type BackupStageDeps } from "./stores/backupRestore";
import { parentFolderOf } from "./stores/gapShims";
import { ENGINE_BRIDGE_OPS, ZALO_WORKER_KEYS, engineHandlers } from "./stores/engineBridge";
import { WorkerError } from "./worker/errors";
import { failure } from "./stores/core";
import type { InboxItem } from "./stores/conversationAdv";
import type { TimelineMessage } from "./stores/format";
import { menuShows, pressMenu, waitMenu } from "./test/convMenu";

const dir = `/tmp/rustsale-v4-mol422-${Date.now()}`;
let prepared: Promise<unknown> | undefined;
async function ready(): Promise<void> {
  prepared ??= (async () => {
    await Demo.prepare(dir);
    await startTestCore(dir);
  })();
  await prepared;
  await startTestCore(dir);
}

const has = (app: { texts(): string[] }, s: string) => app.texts().some((t) => t.includes(s));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const summary = {
  leads: 42,
  categories: 5,
  templates: 9,
  totalConversations: 30,
  totalMessages: 1234,
  channels: {
    zalo: { conversations: 12, messages: 600 },
    whatsapp: { conversations: 8, messages: 300 },
    messenger: { conversations: 6, messages: 200 },
    email: { conversations: 4, messages: 134 },
  },
};

// ---------------------------------------------------------------------------
// 1. Bridge wiring
// ---------------------------------------------------------------------------

test("RS #422 bridge: Zalo.syncGroupHistory and the 7 backup keys map to their worker ops with the agreed payloads and timeouts", async () => {
  expect(ZALO_WORKER_KEYS).toContain("Zalo.syncGroupHistory");
  expect(ENGINE_BRIDGE_OPS["Zalo.syncGroupHistory"]).toBe("zalo.sync_group_history");
  const expected: Record<string, string> = {
    "Settings.createBackup": "backup.create",
    "Settings.inspectBackup": "backup.inspect",
    "Settings.restoreBackup": "backup.restore",
    "Settings.stageBackupBegin": "backup.stageBegin",
    "Settings.stageBackupChunk": "backup.stageChunk",
    "Settings.stageBackupFinish": "backup.stageFinish",
    "Settings.stageBackupDiscard": "backup.stageDiscard",
  };
  for (const [key, op] of Object.entries(expected)) expect(ENGINE_BRIDGE_OPS[key as keyof typeof ENGINE_BRIDGE_OPS]).toBe(op);

  const calls: { op: string; args?: Record<string, unknown>; timeoutMs?: number }[] = [];
  {
    const h = engineHandlers(async (op, args, opts) => {
      calls.push({ op, args, timeoutMs: opts?.timeoutMs });
      return { ok: true };
    });
    await h["Zalo.syncGroupHistory"]?.([801, undefined, undefined]);
    await h["Zalo.syncGroupHistory"]?.([801, "cur-1", 50]);
    await h["Settings.createBackup"]?.([undefined]);
    await h["Settings.createBackup"]?.(["/tmp/x.rsbak"]);
    await h["Settings.inspectBackup"]?.(["/tmp/x.rsbak"]);
    await h["Settings.restoreBackup"]?.(["/tmp/x.rsbak"]);
    await h["Settings.stageBackupBegin"]?.(["a.rsbak", undefined]);
    await h["Settings.stageBackupBegin"]?.(["a.rsbak", 10]);
    await h["Settings.stageBackupChunk"]?.(["s1", "AAAA"]);
    await h["Settings.stageBackupFinish"]?.(["s1"]);
    await h["Settings.stageBackupDiscard"]?.([{ stageId: "s1" }]);
  }
  const byOp = (op: string) => calls.filter((c) => c.op === op);
  expect(byOp("zalo.sync_group_history")[0]?.args).toEqual({ conversationId: 801 });
  expect(byOp("zalo.sync_group_history")[1]?.args).toEqual({ conversationId: 801, cursor: "cur-1", count: 50 });
  expect(byOp("backup.create")[0]?.args).toEqual({});
  expect(byOp("backup.create")[1]?.args).toEqual({ outputPath: "/tmp/x.rsbak" });
  expect(byOp("backup.create")[0]?.timeoutMs).toBe(300_000);
  expect(byOp("backup.inspect")[0]?.args).toEqual({ inputPath: "/tmp/x.rsbak" });
  expect(byOp("backup.inspect")[0]?.timeoutMs).toBe(120_000);
  expect(byOp("backup.restore")[0]?.args).toEqual({ inputPath: "/tmp/x.rsbak" });
  expect(byOp("backup.restore")[0]?.timeoutMs).toBe(300_000);
  expect(byOp("backup.stageBegin")[0]?.args).toEqual({ fileName: "a.rsbak" });
  expect(byOp("backup.stageBegin")[1]?.args).toEqual({ fileName: "a.rsbak", totalBytes: 10 });
  expect(byOp("backup.stageChunk")[0]?.args).toEqual({ stageId: "s1", dataBase64: "AAAA" });
  expect(byOp("backup.stageFinish")[0]?.args).toEqual({ stageId: "s1" });
  expect(byOp("backup.stageDiscard")[0]?.args).toEqual({ stageId: "s1" });
});

// The numeric codes of `rul-core/util/backup_restore.rul`, as `[code, expected CoreError.code, expected action]`.
const BACKUP_CODES: [number, string, string][] = [
  [-100, "invalid_request", "fix"],
  [-101, "not_found", "refresh"],
  [-102, "invalid_request", "fix"],
  [-103, "conflict", "refresh"],
  [-104, "internal", "retry"],
  [-105, "internal", "retry"],
  [-106, "internal", "retry"],
  [-107, "invalid_request", "fix"],
  [-108, "invalid_request", "fix"],
  [-109, "file_too_large", "fix"],
  [-110, "invalid_request", "fix"],
  [-111, "invalid_request", "fix"],
  [-112, "internal", "retry"],
  [-113, "not_found", "refresh"],
];

async function backupFailure(op: "Settings.inspectBackup" | "Settings.restoreBackup", thrown: WorkerError): Promise<unknown> {
  const h = engineHandlers(async () => {
    throw thrown;
  });
  try {
    await h[op]?.(["/tmp/x.rsbak"]);
  } catch (e) {
    return e;
  }
  return undefined;
}

test("RS #422 errors: every backup.* code -100..-113 reaches the screen as its own CoreError.code and Vietnamese sentence (never 'chưa sẵn sàng' for a bad file)", async () => {
  for (const op of ["Settings.inspectBackup", "Settings.restoreBackup"] as const) {
    for (const [code, expected, action] of BACKUP_CODES) {
      const err = await backupFailure(op, new WorkerError(code, `backup failed ${code}`, true));
      expect((err as { code?: string }).code).toBe(expected);
      expect((err as Error).message).toBe(`backup failed ${code}`);
      const f = failure(err, BACKUP_SAY);
      expect(f.code).toBe(expected);
      expect(f.action).toBe(action);
      expect(f.message).toBe(BACKUP_SAY[expected]);
      expect(f.message).not.toBe(BACKUP_SAY.unavailable);
      expect(f.message).toMatch(/[ăâđêôơưáàạảãéèẹẻẽíìịỉĩóòọỏõúùụủũýỳỵỷỹ]/u);
    }
  }
  // The three codes that the shared table sent to "unavailable" are the bad-file ones now.
  for (const code of [-102, -103, -108]) {
    const err = await backupFailure("Settings.inspectBackup", new WorkerError(code, "x", true));
    expect(failure(err, BACKUP_SAY).message).not.toBe(BACKUP_SAY.unavailable);
  }
});

test("RS #422 errors: a dead/exited/timed-out worker and a transient lock stay 'unavailable' (retry); other ops keep the shared table", async () => {
  for (const code of ["WORKER_DEAD", "WORKER_EXITED", "TIMEOUT", "SPAWN_FAILED"] as const) {
    const err = await backupFailure("Settings.restoreBackup", new WorkerError(code, `worker ${code}`, false));
    const f = failure(err, BACKUP_SAY);
    expect(f.message).toBe(BACKUP_SAY.unavailable);
  }
  const lock = await backupFailure("Settings.restoreBackup", new WorkerError(-106, "database is locked", true));
  expect((lock as { code?: string }).code).toBe("unavailable");
  expect(failure(lock, BACKUP_SAY).action).toBe("retry");
  // Unchanged elsewhere: -108 on a non-backup util op is still "unavailable" and -100 still "invalid_request".
  const other = engineHandlers(async () => {
    throw new WorkerError(-108, "busy", true);
  });
  let thrown: unknown;
  try {
    await other["Util.hardwareId"]?.([]);
  } catch (e) {
    thrown = e;
  }
  expect((thrown as { code?: string }).code).toBe("unavailable");
});

// ---------------------------------------------------------------------------
// 2. Staging helpers
// ---------------------------------------------------------------------------

test("RS #422 staging: a picked file is streamed in 256 KiB base64 chunks, a failure discards the stage, tooLarge and bad names never stage", async () => {
  const bytes = new Uint8Array(BACKUP_CHUNK_BYTES * 2 + 10).map((_, i) => i % 251);
  const seen: string[] = [];
  const chunks: number[] = [];
  const mk = (over: Partial<BackupStageDeps> = {}, name = "a.rsbak", status = "read"): BackupStageDeps => ({
    pickFiles: async () => [{ file: status === "read" ? new Blob([bytes]) : null, name, size: bytes.length, status }],
    begin: async () => { seen.push("begin"); return { stageId: "st-1", stagePath: "/stage/a" }; },
    chunk: async (_id, b64) => { seen.push("chunk"); chunks.push(atob(b64).length); },
    finish: async () => { seen.push("finish"); return { stagePath: "/stage/a.rsbak", sizeBytes: bytes.length }; },
    discard: async () => { seen.push("discard"); },
    ...over,
  });

  const ok = await pickAndStageBackup(mk());
  expect(ok).toMatchObject({ kind: "staged", stageId: "st-1", stagePath: "/stage/a.rsbak", sizeBytes: bytes.length });
  expect(seen).toEqual(["begin", "chunk", "chunk", "chunk", "finish"]);
  expect(chunks).toEqual([BACKUP_CHUNK_BYTES, BACKUP_CHUNK_BYTES, 10]);

  seen.length = 0;
  await expect(pickAndStageBackup(mk({ chunk: async () => { throw new Error("boom"); } }))).rejects.toThrow("boom");
  expect(seen).toContain("discard");

  seen.length = 0;
  expect(await pickAndStageBackup(mk({}, "big.rsbak", "tooLarge"))).toMatchObject({ kind: "tooLarge", name: "big.rsbak" });
  expect(await pickAndStageBackup(mk({}, "notes.txt"))).toMatchObject({ kind: "badName" });
  expect(await pickAndStageBackup(mk({ pickFiles: async () => [] }))).toEqual({ kind: "cancelled" });
  expect(seen).toEqual([]);

  expect(hasBackupExtension("x.RSBAK")).toBe(true);
  expect(hasBackupExtension("x.sqlite")).toBe(true);
  expect(hasBackupExtension("x.txt")).toBe(false);
  expect(formatBytes(1536 * 1024)).toBe("1.5 MB");
  expect(formatBytes(2048)).toBe("2 KB");
  expect(parentFolderOf("/a/b/c.rsbak")).toBe("/a/b");
  expect(parentFolderOf("C:\\a\\c.rsbak")).toBe("C:\\a");
  expect(parentFolderOf("c.rsbak")).toBe(null);
});

// ---------------------------------------------------------------------------
// 3. Settings → Chung → Sao lưu & Khôi phục dữ liệu
// ---------------------------------------------------------------------------

async function openBackupSettings(overrides: NonNullable<OpenTestAppOptions["overrides"]>, sys = fakeSystem(), entry?: string) {
  await ready();
  const app = await openTestApp({ overrides, sys, ...(entry !== undefined ? { entry } : {}) });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-general");
  await app.waitFor("id:settings-backup-card");
  return { app, sys };
}

test("RS #422 Settings: the backup card is shown with the agreed copy and no 'v3' anywhere on the screen", async () => {
  const { app } = await openBackupSettings({});
  expect(has(app, "Sao lưu & Khôi phục dữ liệu")).toBe(true);
  expect(has(app, "Tạo 1 tệp sao lưu duy nhất (.rsbak)")).toBe(true);
  expect(has(app, "không chứa cookie hay mật khẩu đăng nhập")).toBe(true);
  expect(app.shows("id:settings-backup-create-open")).toBe(true);
  expect(app.shows("id:settings-backup-restore-open")).toBe(true);
  expect(app.texts().some((t) => /v3/i.test(t))).toBe(false);
  expect(app.shows("id:settings-v3-card")).toBe(false);
});

test("RS #422 Settings: 'Tạo file sao lưu' calls backup.create once (double-click locked) and shows name, size, path, summary and the open-folder button", async () => {
  const created: unknown[][] = [];
  const detached: Array<{ kind: string; target: string }> = [];
  let release: (v: unknown) => void = () => undefined;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app } = await openBackupSettings({
    // #438: on Linux the folder is opened by the util worker's detached launcher.
    "Engine.system.openDetached": (req: unknown) => {
      detached.push(req as { kind: string; target: string });
      return { opened: true };
    },
    "Settings.createBackup": async (...a: unknown[]) => {
      created.push(a);
      await gate;
      return {
        outputPath: "/data/exports/rsale-backup-20261217-103000.rsbak",
        fileName: "rsale-backup-20261217-103000.rsbak",
        sizeBytes: 1536 * 1024,
        sha256: "abc",
        createdAt: "2026-12-17T10:30:00Z",
        sanitized: true,
        summary,
      };
    },
  });
  await app.press("id:settings-backup-create-open");
  await app.waitFor("id:settings-backup-create-modal");
  const pending = [app.press("id:settings-backup-create-run")];
  await pause(250);
  await app.press("id:settings-backup-create-run").catch(() => undefined);
  release(null);
  await Promise.all(pending);
  await app.waitFor("id:settings-backup-created");
  expect(created.length).toBe(1);
  expect(created[0]?.[0] ?? undefined).toBeUndefined();
  expect(has(app, "rsale-backup-20261217-103000.rsbak")).toBe(true);
  expect(has(app, "1.5 MB")).toBe(true);
  expect(has(app, "/data/exports/rsale-backup-20261217-103000.rsbak")).toBe(true);
  expect(has(app, "42")).toBe(true);
  expect(has(app, "1234")).toBe(true);
  for (const c of ["zalo", "whatsapp", "messenger", "email"]) {
    expect(app.shows(`id:settings-backup-created-row-${c}`)).toBe(true);
  }
  expect(app.shows("id:settings-backup-open-folder")).toBe(true);
  await app.press("id:settings-backup-open-folder");
  await pause(200);
  expect(detached.some((r) => r.kind === "folder" && r.target === "/data/exports")).toBe(true);
});

test("RS #422 Settings: an error on create is friendly (no path leak) and can be retried with a custom output path", async () => {
  let attempt = 0;
  const outputs: unknown[] = [];
  const { app } = await openBackupSettings({
    "Settings.createBackup": (out: unknown) => {
      attempt += 1;
      outputs.push(out);
      if (attempt === 1) throw Object.assign(new Error("open /secret/home/x failed"), { code: "internal" });
      return { outputPath: "/tmp/mine.rsbak", fileName: "mine.rsbak", sizeBytes: 2048, sha256: "x", createdAt: "2026-12-17T10:30:00Z", sanitized: true, summary };
    },
  });
  await app.press("id:settings-backup-create-open");
  await app.waitFor("id:settings-backup-create-run");
  await app.press("id:settings-backup-create-run");
  await app.waitFor("id:settings-backup-create-error");
  expect(has(app, "/secret/home")).toBe(false);
  await app.type("id:settings-backup-create-path", "/tmp/mine.rsbak");
  await app.press("id:settings-backup-create-run");
  await app.waitFor("id:settings-backup-created");
  expect(outputs[0] ?? undefined).toBeUndefined();
  expect(outputs[1]).toBe("/tmp/mine.rsbak");
});

test("RS #422 Settings: 'Khôi phục từ file' stages the picked file in chunks, previews 4 channels + Leads, then confirms, emits conversation-invalidated and discards the stage", async () => {
  const log: string[] = [];
  const chunkSizes: number[] = [];
  let inspected = "";
  let restored = "";
  const { app } = await openBackupSettings({
    "Settings.stageBackupBegin": (name: unknown, total: unknown) => { log.push(`begin:${String(name)}:${String(total)}`); return { stageId: "stg-1", stagePath: "/data/stage/stg-1" }; },
    "Settings.stageBackupChunk": (id: unknown, b64: unknown) => { log.push(`chunk:${String(id)}`); chunkSizes.push(atob(String(b64)).length); return { writtenBytes: 0 }; },
    "Settings.stageBackupFinish": (id: unknown) => { log.push(`finish:${String(id)}`); return { stagePath: "/data/stage/stg-1.rsbak", sizeBytes: BACKUP_CHUNK_BYTES * 2 + 5 }; },
    "Settings.stageBackupDiscard": (o: unknown) => { log.push(`discard:${JSON.stringify(o)}`); return { discarded: true }; },
    "Settings.inspectBackup": (p: unknown) => {
      inspected = String(p);
      return { inputPath: String(p), format: "rsbak", valid: true, createdAt: "2026-12-16T08:05:00Z", sha256: "s", sizeBytes: 2048, summary };
    },
    "Settings.restoreBackup": (p: unknown) => {
      restored = String(p);
      return {
        inputPath: String(p), format: "rsbak", backupPath: "/data/backups/pre-restore.rsbak",
        importedLeads: 3, importedCategories: 1, importedTemplates: 2, matchedAccounts: 2, importedAccounts: 0, importedIdentities: 5,
        importedConversations: 7, importedMessages: 99, skippedMessages: 11, importedAttachments: 4, importedReactions: 6,
        channels: summary.channels,
      };
    },
  }, undefined, "./harness/BackupEventApp.tsx");
  {
    const big = new Uint8Array(BACKUP_CHUNK_BYTES * 2 + 5).fill(7);
    app.onPick(() => [{ name: "rsale-backup.rsbak", data: big }]);
    await app.press("id:settings-backup-restore-open");
    await app.waitFor("id:settings-backup-pick");
    await app.press("id:settings-backup-pick");
    await app.waitFor("id:settings-backup-preview-summary", { timeout: 8000 });

    expect(log.filter((l) => l.startsWith("chunk")).length).toBe(3);
    expect(chunkSizes).toEqual([BACKUP_CHUNK_BYTES, BACKUP_CHUNK_BYTES, 5]);
    expect(log[0]).toBe(`begin:rsale-backup.rsbak:${big.length}`);
    expect(inspected).toBe("/data/stage/stg-1.rsbak");
    expect(has(app, "đã kiểm tra toàn vẹn")).toBe(true);
    expect(has(app, "16/12/2026 08:05")).toBe(true);
    expect(has(app, "Khách hàng")).toBe(true);
    expect(has(app, "Danh mục")).toBe(true);
    expect(has(app, "Mẫu tin nhắn")).toBe(true);
    for (const [c, v] of [["zalo", "600"], ["whatsapp", "300"], ["messenger", "200"], ["email", "134"]] as const) {
      expect(app.shows(`id:settings-backup-preview-row-${c}`)).toBe(true);
      expect(has(app, v)).toBe(true);
    }
    expect(has(app, "Tự động sao lưu dữ liệu hiện tại trước khi khôi phục")).toBe(true);
    expect(has(app, "giữ nguyên 100% phiên đăng nhập")).toBe(true);

    await app.press("id:settings-backup-confirm");
    await app.waitFor("id:settings-backup-result", { timeout: 8000 });
    expect(restored).toBe("/data/stage/stg-1.rsbak");
    expect(has(app, "Tin nhắn mới nhập: 99 (bỏ qua 11 tin trùng)")).toBe(true);
    expect(has(app, "Hội thoại: 7")).toBe(true);
    expect(has(app, "Khách hàng mới: 3")).toBe(true);
    expect(has(app, "invalidated:1")).toBe(true);
    expect(log.some((l) => l.startsWith("discard"))).toBe(true);
    expect(app.texts().some((t) => /v3/i.test(t))).toBe(false);
  }
});

test("RS #422 Settings: 'Kiểm tra tệp' with a typed path inspects the file where it is, with no staging (a file over 512 MiB takes this path)", async () => {
  const stageCalls: string[] = [];
  const inspected: string[] = [];
  const { app } = await openBackupSettings({
    "Settings.stageBackupBegin": () => { stageCalls.push("begin"); return { stageId: "x", stagePath: "/x" }; },
    "Settings.inspectBackup": (p: unknown) => { inspected.push(String(p)); return { inputPath: String(p), format: "sqlite", valid: true, createdAt: null, sha256: null, sizeBytes: 600 * 1024 * 1024, summary }; },
  });
  await app.press("id:settings-backup-restore-open");
  await app.waitFor("id:settings-backup-pick");
  await app.press("id:settings-backup-inspect");
  await app.waitFor("id:settings-backup-restore-error");
  expect(has(app, "Cần nhập đường dẫn")).toBe(true);
  await app.type("id:settings-backup-path", "/mnt/disk/big.db");
  await app.press("id:settings-backup-inspect");
  await app.waitFor("id:settings-backup-preview-summary", { timeout: 8000 });
  expect(inspected).toEqual(["/mnt/disk/big.db"]);
  expect(stageCalls).toEqual([]);
  expect(has(app, "SQLite")).toBe(true);
});

test("RS #422 Settings: a failed restore shows a friendly retryable error; Huỷ discards the staged file", async () => {
  const discards: unknown[] = [];
  let attempts = 0;
  const { app } = await openBackupSettings({
    "Settings.stageBackupBegin": () => ({ stageId: "stg-9", stagePath: "/data/stage/stg-9" }),
    "Settings.stageBackupChunk": () => ({ writtenBytes: 1 }),
    "Settings.stageBackupFinish": () => ({ stagePath: "/data/stage/stg-9.rsbak", sizeBytes: 3 }),
    "Settings.stageBackupDiscard": (o: unknown) => { discards.push(o); return { discarded: true }; },
    "Settings.inspectBackup": (p: unknown) => ({ inputPath: String(p), format: "rsbak", valid: true, createdAt: null, sha256: "s", sizeBytes: 3, summary }),
    "Settings.restoreBackup": () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("sqlite error at /home/secret/rustsale.db"), { code: "internal" });
      return { inputPath: "/data/stage/stg-9.rsbak", format: "rsbak", backupPath: "/b", importedLeads: 0, importedCategories: 0, importedTemplates: 0, matchedAccounts: 0, importedAccounts: 0, importedIdentities: 0, importedConversations: 0, importedMessages: 0, skippedMessages: 5, importedAttachments: 0, importedReactions: 0, channels: summary.channels };
    },
  });
  app.onPick(() => [{ name: "ok.rsbak", data: new Uint8Array([1, 2, 3]) }]);
  await app.press("id:settings-backup-restore-open");
  await app.waitFor("id:settings-backup-pick");
  await app.press("id:settings-backup-pick");
  await app.waitFor("id:settings-backup-confirm", { timeout: 8000 });
  await app.press("id:settings-backup-confirm");
  await app.waitFor("id:settings-backup-restore-error", { timeout: 8000 });
  expect(has(app, "/home/secret")).toBe(false);
  await app.press("id:settings-backup-confirm");
  await app.waitFor("id:settings-backup-result", { timeout: 8000 });
  expect(attempts).toBe(2);

  // Pick again, then cancel in the preview: the new stage is discarded.
  discards.length = 0;
  await app.press("id:settings-backup-restore-done");
  await app.press("id:settings-backup-restore-open");
  await app.waitFor("id:settings-backup-pick");
  await app.press("id:settings-backup-pick");
  await app.waitFor("id:settings-backup-cancel", { timeout: 8000 });
  await app.press("id:settings-backup-cancel");
  await app.waitUntil(() => discards.length >= 1, { timeout: 4000 });
  expect(discards[0]).toMatchObject({ stageId: "stg-9" });
  expect(app.shows("id:settings-backup-pick")).toBe(true);
});

test("RS #422 Settings: leaving the screen with a staged file discards it (no leak)", async () => {
  const discards: unknown[] = [];
  const { app } = await openBackupSettings({
    "Settings.stageBackupBegin": () => ({ stageId: "stg-leak", stagePath: "/data/stage/leak" }),
    "Settings.stageBackupChunk": () => ({ writtenBytes: 1 }),
    "Settings.stageBackupFinish": () => ({ stagePath: "/data/stage/leak.rsbak", sizeBytes: 3 }),
    "Settings.stageBackupDiscard": (o: unknown) => { discards.push(o); return { discarded: true }; },
    "Settings.inspectBackup": (p: unknown) => ({ inputPath: String(p), format: "rsbak", valid: true, createdAt: null, sha256: "s", sizeBytes: 3, summary }),
  }, fakeSystem(), "./harness/EventApp.tsx");
  app.onPick(() => [{ name: "leak.rsbak", data: new Uint8Array([1, 2, 3]) }]);
  await app.press("id:settings-backup-restore-open");
  await app.waitFor("id:settings-backup-pick");
  await app.press("id:settings-backup-pick");
  await app.waitFor("id:settings-backup-confirm", { timeout: 8000 });
  // A route change from outside (a notification click) with the restore modal open: the sidebar is under its backdrop.
  await emitEvent(app, "route-leads");
  await app.waitUntil(() => discards.some((d) => (d as { stageId?: string }).stageId === "stg-leak"), { timeout: 4000 });
});

// ---------------------------------------------------------------------------
// 4. ConversationScreen: Zalo group history sync
// ---------------------------------------------------------------------------

const inboxOf = (key: string, id: number, channel: string, kind: "group" | "customer", title: string): InboxItem => ({
  key,
  kind,
  conversationId: id,
  ...(kind === "customer" ? { leadId: id } : {}),
  title,
  lastMessagePreview: "xin chào",
  lastMessageAt: "2026-12-06T10:00:00Z",
  unreadCount: 0,
  channels: [{ channel, messageCount: 1, unreadCount: 0 }],
  replyTargets: [{ conversationId: id, channelAccountId: 20, channel, conversationKind: kind === "group" ? "group" : "direct" }],
} as InboxItem);

const msgOf = (id: number, conversationId: number, channel: string, text: string): TimelineMessage => ({
  id, conversationId, channel, direction: "inbound", contentType: "text", textContent: text,
  occurredAt: "2026-12-06T09:50:00Z", status: "received", reactions: [],
} as TimelineMessage);

async function openConversation(overrides: NonNullable<OpenTestAppOptions["overrides"]>) {
  await ready();
  const app = await openTestApp({ overrides });
  await app.setViewport(1280, 800);
  await app.press("id:nav-conversation");
  await app.waitFor("id:inbox-list");
  return app;
}

test("RS #422 Conversation: opening a Zalo group auto-syncs once, refreshes the timeline, and 'Tải thêm tin cũ từ Zalo' sends the cursor with count 50", async () => {
  const group = inboxOf("group:801", 801, "zalo", "group", "Nhóm Khách VIP Zalo");
  const messages: TimelineMessage[] = [msgOf(3001, 801, "zalo", "Tin hiện có")];
  const syncCalls: unknown[][] = [];
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [group], total: 1, nextCursor: null }),
    "Conversations.timeline": () => ({ items: [...messages], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": (...a: unknown[]) => {
      syncCalls.push(a);
      if (syncCalls.length === 1) {
        messages.push(msgOf(3002, 801, "zalo", "Tin kéo từ máy chủ Zalo"));
        return { added: 1, ingested: 1, nextCursor: "cur-1", hasMore: true };
      }
      messages.push(msgOf(3003, 801, "zalo", "Tin cũ hơn nữa"));
      return { added: 1, ingested: 1, nextCursor: null, hasMore: false };
    },
  });
  await app.press("id:inbox-group:801");
  await app.waitFor("id:msg-bubble-3001", { timeout: 8000 });
  await app.waitFor("id:msg-bubble-3002", { timeout: 8000 });
  expect(syncCalls.length).toBe(1);
  expect(syncCalls[0]?.[0]).toBe(801);
  expect(syncCalls[0]?.[1] ?? undefined).toBeUndefined();

  // Re-choosing the same group in the same session does not sync again.
  await app.press("id:inbox-group:801");
  await pause(300);
  expect(syncCalls.length).toBe(1);

  await app.waitFor("id:conv-zalo-load-older-btn", { timeout: 8000 });
  expect(has(app, "Tải thêm tin cũ từ Zalo")).toBe(true);
  await app.press("id:conv-zalo-load-older-btn");
  await app.waitFor("id:msg-bubble-3003", { timeout: 8000 });
  expect(syncCalls.length).toBe(2);
  expect(syncCalls[1]).toEqual([801, "cur-1", 50]);
  await app.waitUntil(() => !app.shows("id:conv-zalo-load-older-btn"), { timeout: 4000 });
});

test("RS #422 Conversation: an auto-sync failure is silent, and a group that reports nothing more shows no load-older button", async () => {
  const group = inboxOf("group:811", 811, "zalo", "group", "Nhóm im lặng");
  let calls = 0;
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items: [group], total: 1, nextCursor: null }),
    "Conversations.timeline": () => ({ items: [msgOf(3101, 811, "zalo", "Chỉ có tin này")], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": () => {
      calls += 1;
      throw Object.assign(new Error("zalo offline"), { code: "unavailable" });
    },
  });
  await app.press("id:inbox-group:811");
  await app.waitFor("id:msg-bubble-3101", { timeout: 8000 });
  await pause(400);
  expect(calls).toBe(1);
  expect(app.shows("id:conv-zalo-load-older-btn")).toBe(false);
  expect(await menuShows(app, "id:conv-sync-group-btn")).toBe(true);
});

test("RS #422 Conversation: Messenger, WhatsApp and Email threads (groups included) never call zalo.sync_group_history", async () => {
  const items: InboxItem[] = [
    inboxOf("lead:821", 821, "messenger", "customer", "Khách Messenger"),
    inboxOf("group:822", 822, "whatsapp", "group", "Nhóm WhatsApp"),
    inboxOf("lead:823", 823, "email", "customer", "Khách Email"),
  ];
  const timelines: Record<number, TimelineMessage[]> = {
    821: [msgOf(3201, 821, "messenger", "Chào từ Messenger")],
    822: [msgOf(3202, 822, "whatsapp", "Chào nhóm WhatsApp")],
    823: [msgOf(3203, 823, "email", "Chào qua Email")],
  };
  let syncCalls = 0;
  const app = await openConversation({
    "Conversations.inboxPage": () => ({ items, total: items.length, nextCursor: null }),
    "Conversations.timeline": (conversationId: unknown) => ({ items: timelines[Number(conversationId)] ?? [], nextCursor: null }),
    "ConversationActions.contactTimeline": (leadId: unknown) => ({ items: timelines[Number(leadId)] ?? [], nextCursor: null }),
    "ConversationActions.pinnedMessages": () => [],
    "ConversationActions.quickTemplates": () => [],
    "Zalo.syncGroupHistory": () => { syncCalls += 1; return { added: 0, nextCursor: null, hasMore: false }; },
  });
  await app.press("id:inbox-lead:821");
  await app.waitFor("id:msg-bubble-3201", { timeout: 8000 });
  await app.press("id:inbox-group:822");
  await app.waitFor("id:msg-bubble-3202", { timeout: 8000 });
  await app.press("id:inbox-lead:823");
  await app.waitFor("id:msg-bubble-3203", { timeout: 8000 });
  await pause(400);
  expect(syncCalls).toBe(0);
  expect(app.shows("id:conv-zalo-load-older-btn")).toBe(false);
});
