/**
 * RS #422: the TSX side of "Sao lưu & Khôi phục dữ liệu" (one `.rsbak` file).
 *
 * `Picker.pickFiles` hands the app the picked file's BYTES (never its path) and reads up to 512 MiB, while NSH 0.8
 * `fs/promises.writeFile` takes at most 8 MiB. So a picked backup is streamed to the util worker in 256 KiB base64 chunks
 * (`backup.stageBegin` → `stageChunk`* → `stageFinish`); the worker writes the staged copy and answers its path, which
 * `backup.inspect` / `backup.restore` then read. A file over 512 MiB is not read at all: the screen points the person to
 * the path input, which `inspect`s the file where it is (no copy through JS memory).
 *
 * Every system call comes from `BackupStageDeps`, so a test can fake the picker and the worker.
 */
import { Picker } from "nsh";
import { Buffer } from "buffer";
import { Settings } from "./coreBridge";
import type { BackupChannelsSummary, BackupDataSummary, BackupStageBeginResult } from "./coreBridge";

/** One chunk of the staged copy, before base64. */
export const BACKUP_CHUNK_BYTES = 256 * 1024;
/** The most `Picker.pickFiles` reads. */
export const BACKUP_MAX_PICK_BYTES = 512 * 1024 * 1024;
/** The extensions the picker offers (a filter is what the dialog offers, not a promise: the name is checked too). */
export const BACKUP_EXTENSIONS = ["rsbak", "zip", "db", "sqlite"] as const;

export const BACKUP_CHANNELS = [
  { key: "zalo", label: "Zalo" },
  { key: "whatsapp", label: "WhatsApp" },
  { key: "messenger", label: "Messenger" },
  { key: "email", label: "Email" },
] as const;

/** What `Picker.pickFiles` answers for one file (the part used here). */
export interface PickedBackupLike {
  file: { size: number; slice(start?: number, end?: number): { bytes(): Promise<Uint8Array> } } | null;
  name: string;
  size: number;
  status: string;
}

export interface BackupStageDeps {
  pickFiles(request: {
    multiple: boolean;
    filters: { name: string; extensions: string[] }[];
    maxSize: number;
  }): Promise<PickedBackupLike[]>;
  begin(fileName: string, totalBytes: number): Promise<BackupStageBeginResult>;
  chunk(stageId: string, dataBase64: string): Promise<unknown>;
  finish(stageId: string): Promise<{ stagePath: string; sizeBytes: number }>;
  discard(opts: { stageId?: string; stagePath?: string }): Promise<unknown>;
}

export function realBackupStageDeps(): BackupStageDeps {
  return {
    pickFiles: (request) => Picker.pickFiles(request) as unknown as Promise<PickedBackupLike[]>,
    begin: (fileName, totalBytes) => Settings.stageBackupBegin(fileName, totalBytes) as Promise<BackupStageBeginResult>,
    chunk: (stageId, dataBase64) => Settings.stageBackupChunk(stageId, dataBase64),
    finish: (stageId) => Settings.stageBackupFinish(stageId) as Promise<{ stagePath: string; sizeBytes: number }>,
    discard: (opts) => Settings.stageBackupDiscard(opts),
  };
}

export type StageOutcome =
  | { kind: "cancelled" }
  | { kind: "tooLarge"; name: string; size: number }
  | { kind: "badName"; name: string }
  | { kind: "staged"; name: string; stageId: string; stagePath: string; sizeBytes: number };

/** Whether `name` ends in one of the backup extensions. */
export function hasBackupExtension(name: string): boolean {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return false;
  const ext = name.slice(dot + 1).trim().toLowerCase();
  return (BACKUP_EXTENSIONS as readonly string[]).includes(ext);
}

export interface StageHooks {
  /** Called with the bytes written so far; return `true` to stop (the screen was closed). */
  onProgress?: (written: number, total: number) => boolean | void;
}

/**
 * Lets the person pick a backup and streams it to the worker. On any failure or stop the half-written copy is
 * discarded before the error is rethrown, so a leak never outlives the call.
 */
export async function pickAndStageBackup(deps: BackupStageDeps = realBackupStageDeps(), hooks: StageHooks = {}): Promise<StageOutcome> {
  const picked = await deps.pickFiles({
    multiple: false,
    filters: [{ name: "Tệp sao lưu RSale", extensions: [...BACKUP_EXTENSIONS] }],
    maxSize: BACKUP_MAX_PICK_BYTES,
  });
  const first = picked[0];
  if (first === undefined) return { kind: "cancelled" };
  if (first.status === "tooLarge" || first.file === null) return { kind: "tooLarge", name: first.name, size: first.size };
  if (!hasBackupExtension(first.name)) return { kind: "badName", name: first.name };

  const file = first.file;
  const total = file.size;
  const began = await deps.begin(first.name, total);
  const stageId = began.stageId;
  try {
    let written = 0;
    for (let at = 0; at < total; at += BACKUP_CHUNK_BYTES) {
      const bytes = await file.slice(at, Math.min(total, at + BACKUP_CHUNK_BYTES)).bytes();
      await deps.chunk(stageId, Buffer.from(bytes).toString("base64"));
      written += bytes.length;
      if (hooks.onProgress?.(written, total) === true) {
        await deps.discard({ stageId }).catch(() => undefined);
        return { kind: "cancelled" };
      }
    }
    const done = await deps.finish(stageId);
    return { kind: "staged", name: first.name, stageId, stagePath: done.stagePath, sizeBytes: done.sizeBytes };
  } catch (e) {
    await deps.discard({ stageId }).catch(() => undefined);
    throw e;
  }
}

export const asCount = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Reads a worker reply defensively: a missing channel counts as zero, never as a crash. */
export function normalizeChannels(raw: unknown): BackupChannelsSummary {
  const r = (raw ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const one = (k: string) => ({ conversations: asCount(r[k]?.conversations), messages: asCount(r[k]?.messages) });
  return { zalo: one("zalo"), whatsapp: one("whatsapp"), messenger: one("messenger"), email: one("email") };
}

export function normalizeSummary(raw: unknown): BackupDataSummary {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    leads: asCount(r.leads),
    categories: asCount(r.categories),
    templates: asCount(r.templates),
    totalConversations: asCount(r.totalConversations),
    totalMessages: asCount(r.totalMessages),
    channels: normalizeChannels(r.channels),
  };
}

/** `1.5 MB`, `320 KB`, `12 B`. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.floor(n)} B`;
}

/** `20261217-103000` → shown as is; an ISO date → `17/12/2026 10:30`; anything else is not shown. */
export function formatBackupDate(iso: string | null): string {
  if (iso === null) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/u.exec(iso);
  if (m === null) return "";
  return `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`;
}

export const BACKUP_SAY: Partial<Record<string, string>> = {
  not_found: "Không tìm thấy tệp sao lưu. Kiểm tra lại đường dẫn rồi thử lại.",
  invalid_request: "Tệp sao lưu không hợp lệ hoặc đã bị hỏng. Hãy chọn tệp .rsbak khác.",
  unavailable: "Dịch vụ sao lưu chưa sẵn sàng. Thử lại sau ít phút.",
  conflict: "Tệp này đang trùng với chính cơ sở dữ liệu hiện tại nên không thể khôi phục. Hãy chọn tệp sao lưu khác.",
  file_too_large: "Tệp sao lưu vượt quá giới hạn dung lượng cho phép. Hãy chọn tệp .rsbak nhỏ hơn.",
  internal: "Thao tác sao lưu gặp lỗi khi đọc hoặc ghi dữ liệu. Thử lại; nếu vẫn lỗi, hãy báo bộ phận hỗ trợ.",
};
