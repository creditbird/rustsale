import { signal } from "nsh";
import { subscribeCoreEvents } from "./coreEventSource";
import { vietnameseCampaignLog } from "./campaignLog";
import { normalizeChannel } from "./channelRegistry";

export interface LogLine {
  id: number;
  text: string;
  tone?: "default" | "warning" | "danger";
  isCircuitBreaker?: boolean;
}

export interface CircuitBreakerEvent {
  id: number;
  channel: string;
  channelAccountId: number;
  accountLabel: string;
  reasonCode: string;
  reasonVi: string;
  cooldownUntil: string | null;
  failoverAccountId: number | null;
  campaignPaused: boolean;
  message: string;
  receivedAt: string;
}

interface ProgressEvent { progress?: number; status?: string; message?: string }
interface LogEvent { message?: string }
interface CompleteEvent { total_sent?: number; message?: string }

const MAX_LOGS = 50;
const MAX_CB_EVENTS = 12;
let cbSeq = 0;

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

/** Parses an `outreach-circuit-breaker` realtime event payload safely. */
export function parseCircuitBreakerEvent(raw: unknown): CircuitBreakerEvent | null {
  const r = asObj(raw);
  const channelAccountId = asNum(r.channelAccountId ?? r.channel_account_id, 0);
  const reasonCode = asStr(r.reasonCode ?? r.reason_code, "").trim();
  const reasonVi = asStr(r.reasonVi ?? r.reason_vi, "").trim();
  const message = asStr(r.message, "").trim();
  if (channelAccountId <= 0 && reasonCode === "" && reasonVi === "" && message === "") return null;
  const failoverRaw = r.failoverAccountId ?? r.failover_account_id;
  const failoverAccountId =
    typeof failoverRaw === "number" && Number.isFinite(failoverRaw) && failoverRaw > 0 ? Math.trunc(failoverRaw) : null;
  const cooldownRaw = r.cooldownUntil ?? r.cooldown_until;
  const cooldownUntil = typeof cooldownRaw === "string" && cooldownRaw.trim() !== "" ? cooldownRaw.trim() : null;
  const accountLabel =
    asStr(r.accountLabel ?? r.account_label, "").trim() ||
    (channelAccountId > 0 ? `Tài khoản #${channelAccountId}` : "Tài khoản gửi");
  const campaignPaused = r.campaignPaused === true || r.campaign_paused === true;
  cbSeq += 1;
  return {
    id: cbSeq,
    channel: normalizeChannel(asStr(r.channel, "other")),
    channelAccountId,
    accountLabel,
    reasonCode,
    reasonVi,
    cooldownUntil,
    failoverAccountId,
    campaignPaused,
    message,
    receivedAt: new Date().toISOString(),
  };
}

/** Formats a user-facing Vietnamese Circuit Breaker log sentence. */
export function formatCircuitBreakerLine(ev: CircuitBreakerEvent): string {
  if (ev.message !== "") return ev.message;
  const reason = ev.reasonVi !== "" ? ev.reasonVi : ev.reasonCode || "bị giới hạn chống chặn";
  if (ev.campaignPaused) {
    return `Chống chặn [${ev.accountLabel}]: ${reason} — chiến dịch đã tạm dừng vì hết tài khoản khỏe.`;
  }
  if (ev.failoverAccountId !== null) {
    return `Chống chặn [${ev.accountLabel}]: ${reason} — đã chuyển sang tài khoản #${ev.failoverAccountId}.`;
  }
  return `Chống chặn [${ev.accountLabel}]: ${reason} — tài khoản tạm nghỉ chống chặn.`;
}

/**
 * What a running outreach campaign shows. It lives outside the screen, as v2's tab did: leaving the
 * screen must not lose the progress, and coming back must not allow a second run on top of the first.
 */
function createCampaign(prefix: string, unit: string, channel: "zalo" | "email") {
  const starting = signal(false);
  const progress = signal(0);
  const status = signal("");
  const logs = signal<LogLine[]>([]);
  const circuitBreakerEvents = signal<CircuitBreakerEvent[]>([]);
  let seq = 0;
  const doneListeners = new Set<() => void>();
  let listening = false;

  /** Adds a line in the person's language: the core's English is mapped, UI text passes through. */
  const appendLog = (text: string, opts?: { tone?: "default" | "warning" | "danger"; isCircuitBreaker?: boolean }) => {
    const say = vietnameseCampaignLog(text);
    if (say === "") return;
    seq += 1;
    const entry: LogLine = {
      id: seq,
      text: say,
      ...(opts?.tone ? { tone: opts.tone } : {}),
      ...(opts?.isCircuitBreaker ? { isCircuitBreaker: true } : {}),
    };
    const next = logs().concat([entry]);
    logs.set(next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next);
  };

  /** Subscribes to the core's events once for the life of the app (called at the bottom of this file). */
  const listen = () => {
    if (listening) return;
    listening = true;
    subscribeCoreEvents((name, payload) => {
      if (name === "outreach-circuit-breaker") {
        const ev = parseCircuitBreakerEvent(payload);
        if (ev === null) return;
        if (ev.channel !== channel && ev.channel !== "other") return;
        const line = formatCircuitBreakerLine(ev);
        appendLog(line, { tone: ev.campaignPaused ? "danger" : "warning", isCircuitBreaker: true });
        if (ev.campaignPaused) {
          starting.set(false);
          status.set(line);
        }
        const nextCb = circuitBreakerEvents().concat([ev]);
        circuitBreakerEvents.set(nextCb.length > MAX_CB_EVENTS ? nextCb.slice(nextCb.length - MAX_CB_EVENTS) : nextCb);
        return;
      }
      if (name === `${prefix}-progress`) {
        const event = payload as ProgressEvent;
        if (typeof event.progress === "number") progress.set(event.progress);
        if (typeof event.message === "string" && event.message !== "") {
          status.set(vietnameseCampaignLog(event.message));
          appendLog(event.message);
        }
        if (event.status === "failed") starting.set(false);
      } else if (name === `${prefix}-log`) {
        const event = payload as LogEvent;
        if (typeof event.message === "string" && event.message !== "") appendLog(event.message);
      } else if (name === `${prefix}-complete`) {
        const event = payload as CompleteEvent;
        const sent = typeof event.total_sent === "number" ? event.total_sent : 0;
        progress.set(100);
        starting.set(false);
        status.set(typeof event.message === "string" && event.message !== ""
          ? vietnameseCampaignLog(event.message)
          : `Đã gửi ${sent} ${unit}.`);
        appendLog(typeof event.message === "string" ? event.message : `Hoàn tất: ${sent} ${unit}.`);
        for (const fn of Array.from(doneListeners)) fn();
      }
    });
  };

  return {
    starting, progress, status, logs, circuitBreakerEvents, appendLog, listen,
    /** A run is about to start: clear the last one. */
    begin: () => {
      starting.set(true);
      progress.set(0);
      status.set("Đang chuẩn bị…");
      logs.set([]);
      circuitBreakerEvents.set([]);
    },
    /** The run did not start (or the core refused it). */
    abort: () => {
      starting.set(false);
      status.set("");
    },
    /** Resets all in-memory progress, logs, and circuit-breaker events (user switch / sign-out, RS #740). */
    reset: () => {
      starting.set(false);
      progress.set(0);
      status.set("");
      logs.set([]);
      circuitBreakerEvents.set([]);
    },
    /** Calls `fn` when a run completes; returns what to call to stop. */
    onDone: (fn: () => void) => {
      doneListeners.add(fn);
      return () => { doneListeners.delete(fn); };
    },
  };
}

export const zaloCampaign = createCampaign("outreach", "tin", "zalo");
export const emailCampaign = createCampaign("email-outreach", "email", "email");

/** Realtime Circuit Breaker feed for WhatsApp Outreach & Unified Campaign Center. */
export const whatsappCircuitBreakerEvents = signal<CircuitBreakerEvent[]>([]);
export const unifiedCircuitBreakerEvents = signal<CircuitBreakerEvent[]>([]);

/** Clears all module-level campaign progress, logs, and circuit-breaker signals (RS #740). */
export function resetCampaignState(): void {
  zaloCampaign.reset();
  emailCampaign.reset();
  whatsappCircuitBreakerEvents.set([]);
  unifiedCircuitBreakerEvents.set([]);
}

subscribeCoreEvents((name, payload) => {
  if (name !== "outreach-circuit-breaker") return;
  const ev = parseCircuitBreakerEvent(payload);
  if (ev === null) return;
  const nextUnified = unifiedCircuitBreakerEvents().concat([ev]);
  unifiedCircuitBreakerEvents.set(
    nextUnified.length > MAX_CB_EVENTS ? nextUnified.slice(nextUnified.length - MAX_CB_EVENTS) : nextUnified,
  );
  if (ev.channel === "whatsapp" || ev.channel === "other") {
    const nextWa = whatsappCircuitBreakerEvents().concat([ev]);
    whatsappCircuitBreakerEvents.set(
      nextWa.length > MAX_CB_EVENTS ? nextWa.slice(nextWa.length - MAX_CB_EVENTS) : nextWa,
    );
  }
});

// At module level, outside any screen, so no screen's cleanup can take the subscription down.
zaloCampaign.listen();
emailCampaign.listen();
