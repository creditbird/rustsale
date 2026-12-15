/**
 * RS-V4 #187: the data `Demo.seed` / `Demo.seedZaloAccount` insert (native `demo.rs`, `demo_seed.rs`), as plain
 * values. Same names, texts, counts and timestamps, so a test that read the seeded database reads the fixture
 * the same. No SQL and no native call: the fake worker serves these through `seedOps.ts`.
 */

const NOW = "2026-07-20T09:00:00.000Z";

export interface DemoMessage {
  providerMessageId: string;
  direction: "inbound" | "outbound";
  contentType: "text" | "sticker" | "image";
  text: string | null;
  at: string;
  status: "received" | "sent";
  /** The customer's identity (its `external_id`, the thread id) for an inbound line, `null` for an outbound one. */
  senderIdentity: string | null;
}

export interface DemoConversation {
  id: number;
  externalThreadId: string;
  title: string;
  kind: "direct";
  status: "active";
  /** Native sets every conversation to the seed time, not to its last message (this orders the inbox). */
  lastMessageAt: string;
  leadId: number;
  messages: DemoMessage[];
}

export interface DemoPlace {
  id: string;
  jobId: string;
  name: string;
  phone: string | null;
  address: string;
  detailStatus: "completed";
  enrichmentStatus: "pending" | "failed";
  importStatus: "pending";
  /** `<job>:<i>` */
  dedupKey: string;
  sourceUnitId: string;
  at: string;
}

/** A scrape unit: `<job>-unit` (completed) for every job, plus `demo-job-3-failed` for the retry button. */
export interface DemoUnit {
  id: string;
  jobId: string;
  unitKey: string;
  status: "completed" | "failed";
  attemptCount: number;
  lastErrorKind: string | null;
  lastErrorMessage: string | null;
  at: string;
}

export interface DemoJob {
  id: string;
  keyword: string;
  location: string;
  status: "completed" | "paused" | "partial";
  stage: "cleanup" | "scraping" | "email_enrichment";
  mode: "keyword";
  headless: true;
  discovered: number;
  qualified: number;
  startedAt: string;
  createdAt: string;
  totalUnits: number;
  processedUnits: number;
  failedUnits: number;
  units: DemoUnit[];
  places: DemoPlace[];
}

export interface DemoZaloAccount {
  imei: string;
  displayName: string;
  authStatus: "expired";
  zaloUid: string;
}

/** The connected `demo-account` the conversations belong to. */
export interface DemoAccount {
  key: string;
  displayName: string;
  channel: "zalo";
  connectionStatus: "connected";
  at: string;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

function conversationMessages(thread: string, count: number): DemoMessage[] {
  return Array.from({ length: count }, (_, i): DemoMessage => {
    const inbound = i % 2 === 0;
    return {
      providerMessageId: `${thread}-m${i}`,
      direction: inbound ? "inbound" : "outbound",
      contentType: "text",
      text: inbound ? `Anh/chị cho em hỏi báo giá lô hàng số ${i} ạ?` : `Dạ em gửi báo giá lô ${i} trong hôm nay ạ.`,
      at: `2026-07-20T08:${pad2(Math.min(i, 59))}:00.000Z`,
      status: inbound ? "received" : "sent",
      senderIdentity: inbound ? thread : null,
    };
  });
}

/** Three conversations; the first has 30 messages. The third ends with a sticker, a photo and one unread line. */
export function demoConversations(): DemoConversation[] {
  const people: [string, string, number, number][] = [
    ["demo-thread-1", "Nguyễn Văn An", 1, 30],
    ["demo-thread-2", "Trần Thị Bình", 2, 4],
    ["demo-thread-3", "Lê Quang Cường", 3, 2],
  ];
  const out = people.map(
    ([thread, title, leadId, count], index): DemoConversation => ({
      id: index + 1,
      externalThreadId: thread,
      title,
      kind: "direct",
      status: "active",
      lastMessageAt: NOW,
      leadId,
      messages: conversationMessages(thread, count),
    }),
  );
  const third = out[2];
  (["sticker", "image"] as const).forEach((kind, i) => {
    third.messages.push({
      providerMessageId: `demo-thread-3-${kind}`,
      direction: "outbound",
      contentType: kind,
      text: null,
      at: `2026-07-20T08:${pad2(10 + i)}:00.000Z`,
      status: "sent",
      senderIdentity: null,
    });
  });
  third.messages.push({
    providerMessageId: "demo-thread-3-unread",
    direction: "inbound",
    contentType: "text",
    text: "Bên mình còn hàng không ạ?",
    at: "2026-07-20T08:20:00.000Z",
    status: "received",
    senderIdentity: "demo-thread-3",
  });
  return out;
}

function places(jobId: string, keyword: string, count: number): DemoPlace[] {
  return Array.from({ length: count }, (_, i): DemoPlace => ({
    id: `${jobId}-p${String(i).padStart(3, "0")}`,
    jobId,
    name: `${keyword} số ${i}`,
    phone: i % 3 === 0 ? null : `09${String(10_000_000 + i * 137).padStart(8, "0")}`,
    address: `${i + 1} Lê Lợi, Quận 1, TP.HCM`,
    detailStatus: "completed",
    enrichmentStatus: jobId === "demo-job-4" && i === 0 ? "failed" : "pending",
    importStatus: "pending",
    dedupKey: `${jobId}:${i}`,
    sourceUnitId: `${jobId}-unit`,
    at: `2026-07-20T09:${pad2(Math.min(i, 59))}:00.000Z`,
  }));
}

function units(jobId: string, withFailed: boolean): DemoUnit[] {
  const done: DemoUnit = {
    id: `${jobId}-unit`,
    jobId,
    unitKey: "unit",
    status: "completed",
    attemptCount: 0,
    lastErrorKind: null,
    lastErrorMessage: null,
    at: NOW,
  };
  if (!withFailed) return [done];
  return [
    done,
    {
      id: "demo-job-3-failed",
      jobId,
      unitKey: "unit-failed",
      status: "failed",
      attemptCount: 4,
      lastErrorKind: "navigation_timeout",
      lastErrorMessage: "navigation timed out",
      at: NOW,
    },
  ];
}

/** Four scrape jobs: finished (`placeCount` places), paused, and two finished with gaps (the retry fixtures). */
export function demoJobs(placeCount = 25): DemoJob[] {
  const rows: [string, DemoJob["status"], DemoJob["stage"], number, string][] = [
    ["demo-job-1", "completed", "cleanup", placeCount, "quán cà phê"],
    ["demo-job-2", "paused", "scraping", 5, "nhà hàng"],
    ["demo-job-3", "partial", "scraping", 3, "tiệm làm tóc"],
    ["demo-job-4", "partial", "email_enrichment", 3, "phòng gym"],
  ];
  return rows.map(([id, status, stage, count, keyword]): DemoJob => {
    const failedGap = id === "demo-job-3";
    return {
      id,
      keyword,
      location: "Quận 1, TP.HCM",
      status,
      stage,
      mode: "keyword",
      headless: true,
      discovered: count,
      qualified: count,
      startedAt: NOW,
      createdAt: NOW,
      totalUnits: failedGap ? 2 : 10,
      processedUnits: failedGap ? 1 : Math.min(count, 10),
      failedUnits: failedGap ? 1 : 0,
      units: units(id, failedGap),
      places: places(id, keyword, count),
    };
  });
}

/** The expired Zalo account `Demo.seedZaloAccount` adds. */
export function demoZaloAccount(): DemoZaloAccount {
  return { imei: "demo-zalo-session", displayName: "Zalo demo", authStatus: "expired", zaloUid: "demo-zalo-uid" };
}

export const DEMO_ACCOUNT: DemoAccount = {
  key: "demo-account",
  displayName: "Tài khoản demo",
  channel: "zalo",
  connectionStatus: "connected",
  at: NOW,
};
