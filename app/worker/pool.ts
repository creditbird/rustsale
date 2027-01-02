/**
 * RS-V4 #166 (P2-1) & RS #742: a pool of Rul workers with read/write routing.
 *
 * Transport modes:
 *   - Default (`"in-process"`): calls `librsale_worker.{so,dylib,dll}` directly in-process via
 *     `nsh-rul` (`RLFX` v1 `RWF1`/`RWR1` over `RulModule.callBytesAsync`), with one serialized `writer`
 *     actor (`rw`) and lazy/configured `readerN` actors (`ro`) running concurrently off the UI thread.
 *   - Legacy / fake-child compatibility (`"process"` or when `opts.spawn` is supplied): spawns
 *     `rsale-rul-worker` child processes speaking NDJSON over stdio (`WorkerProcess`).
 *
 * One writer takes every write (SQLite allows one writer; WAL lets readers run beside it).
 * `readers` read-only lanes take reads, least-busy first; the writer takes reads when no reader is alive.
 * Database handles are per lane, so callers get a logical handle (`DbRef.h`) that the pool maps to each
 * lane's own handle, reopening it lazily after a restart.
 *
 * API contract: issue #166 (pinned comment), RS #742. Protocol: docs/v4/WORKER_PROTOCOL.md.
 */
import process from "process";
import {
  type AbortLike,
  type ChildLike,
  type SpawnFn,
  type WorkerEvent,
  WorkerProcess,
  type WorkerProcessOptions,
  defaultSpawn,
} from "./client";
import { WorkerError, utf8Length } from "./errors";
import {
  WORKER_LIB_PROGRAM,
  resolveWorkerCommand,
  resolveWorkerLibPath,
  spawnFailureMessage,
} from "./locate";
import {
  type OpenRulModuleFn,
  type RulLaneOptions,
  type RulModuleLike,
  RulWorkerLane,
  SharedRulRuntime,
  type WorkerLaneLike,
} from "./rulTransport";

/** Wraps a spawn so a failed start says which file is missing (#241) instead of a bare OS error. */
function withSpawnMessage(spawn: SpawnFn): SpawnFn {
  return (command, args, opts) => {
    try {
      return opts !== undefined ? spawn(command, args, opts) : spawn(command, args);
    } catch (err) {
      throw new Error(spawnFailureMessage(command, err));
    }
  };
}

export type { AbortLike, ChildLike, SpawnFn };
export type PoolEvent = WorkerEvent;

export type Lane = "read" | "write";
export type WorkerTransport = "in-process" | "process";

/** Ops with no side effects. Anything not listed (including unknown ops) is a write. */
export const READ_OPS: ReadonlySet<string> = new Set([
  "ping",
  "conv.normalize",
  "db.info",
  "leads.page",
  "leads.get",
  "leads.listAll",
  "leads.owners",
  "leads.validateCurrency",
  "util.lower",
  "util.likePattern",
  // CRM reads of #170 (WORKER_PROTOCOL.md §3, group `read`). Keep this list equal to the `read` rows of that table.
  "leads.details",
  "leads.categories",
  "leadsMore.list",
  "leadsMore.activities",
  "leadsMore.recentActivities",
  "leadsMore.outreachPage",
  "leadsMore.outreachIds",
  "deals.list",
  "categories.list",
  "categories.leads",
  "categories.forLead",
  // Conversation reads of #172 W2 batch A (WORKER_PROTOCOL.md §3, group `read`).
  "conversationActions.pinnedMessages",
  "conversations.directChatAccounts",
  // Message timelines of #172 W2 batch B (rul-core-db.md §11); not wired into the host yet.
  "conversations.timeline",
  "conversationActions.identityTimeline",
  "conversationActions.contactTimeline",
  // The raw inbox rows of #173 PR 3 (rul-core-db.md §12); `convWorker.ts` pages them.
  "conversations.inboxPage",
  // The default first page of the inbox in one call (#221 B2, rul-core-db.md §12 "inboxTop"); `convWorker.ts` falls back to `inboxPage` on -104.
  "conversations.inboxTop",
  // The tab and channel counts of the whole inbox in one call (RS #492, rul-core-db.md §12 "inboxCounts"); `convWorker.ts` falls back to the slices on -104.
  "conversations.inboxCounts",
  // Quick templates of #174 (WORKER_PROTOCOL.md §3, group `read`).
  "conversationActions.quickTemplates",
  // Templates, folders, email templates and SMTP accounts of #176 (WORKER_PROTOCOL.md §3, group `read`).
  "templates.list",
  "templates.folders",
  "templates.emailTemplates",
  "templates.smtpAccounts",
  // Group members and managed accounts of #174 slice 2 (WORKER_PROTOCOL.md §3, group `read`).
  "conversationNetwork.groupMembers",
  "conversationNetwork.whatsappAccounts",
  "zalo.accounts",
  // The spool queue of #261 (rul-core-db.md §10); `spool.done` deletes rows, so it is a write.
  "spool.pending",
  // Campaigns reads of #176 slice 2 (WORKER_PROTOCOL.md §3, group `read`).
  "campaigns.outreachTemplates",
  "campaigns.whatsappCampaign",
  "campaigns.whatsappCampaigns",
  "campaigns.whatsappCampaignRecipients",
  "campaigns.unifiedCampaigns",
  "campaigns.unifiedCampaignSteps",
  "campaigns.unifiedCampaignSaveImpact",
  "campaigns.unifiedCampaignAnalytics",
  // Settings and AI proposals of #179 (WORKER_PROTOCOL.md §3, group `read`).
  "settings.currency",
  "settings.notifications",
  "settings.tray",
  "settings.language",
  "ai.proposals",
  "ai.leadEvidenceContext",
  // Facebook reads of #180 W6-rul (WORKER_PROTOCOL.md §3, group `read`; rul-core-db.md §15).
  "facebook.accounts",
  "facebook.scheduledPosts",
  "facebook.commentAutomations",
  "facebook.commentLogs",
  "facebook.pageHealth",
  // Scraper jobs and the administrative catalog of #181 W7-rul slice 1 (rul-core-db.md "Scraper jobs ...").
  "googleMaps.listJobs",
  "googleMaps.getJob",
  "googleMapsMore.countryStatus",
  "googleMapsMore.areas",
  "googleMapsMore.searchAreas",
  "googleMapsMore.presetProvinces",
  "googleMapsMore.countries",
]);

/**
 * The writes that take an idempotency key (#168, WORKER_PROTOCOL.md §9). Keep equal to `KEYED_OPS` in
 * `rul-core/conversations/src/db/idem.rs` (its test `db_idem.rs` compares both lists).
 */
export const KEYED_OPS: ReadonlySet<string> = new Set([
  "leads.create",
  "leads.add",
  "leads.update",
  "leads.updateStatus",
  "leadsMore.addActivity",
  "leadsMore.update",
  "leadsMore.delete",
  "deals.create",
  "deals.updateStage",
  "deals.delete",
  "categories.create",
  "categories.delete",
  "categories.addLeads",
  "categories.removeLeads",
  "conversationActions.pinMessage",
  "conversationActions.unpinMessage",
  "conversationActions.linkIdentity",
  "conversationActions.unlinkIdentity",
  "conversationActions.unlinkLead",
  "conversationActions.relinkLead",
  "conversationActions.deleteConversation",
  "conversationActions.createQuickTemplate",
  "conversationActions.updateQuickTemplate",
  "conversationActions.deleteQuickTemplate",
  "conversationActions.markQuickTemplateUsed",
  "conversations.markRead",
  "conv.apply",
  "templates.createTemplate",
  "templates.updateTemplate",
  "templates.deleteTemplate",
  "templates.incrementUsage",
  "templates.createFolder",
  "templates.deleteFolder",
  "templates.createEmailTemplate",
  "templates.updateEmailTemplate",
  "templates.deleteEmailTemplate",
  "templates.saveSmtpServer",
  "templates.deleteSmtpServer",
  "campaigns.createOutreachTemplate",
  "campaigns.updateOutreachTemplate",
  "campaigns.deleteOutreachTemplate",
  "campaigns.createWhatsappCampaign",
  "campaigns.populateWhatsappCampaignRecipients",
  "campaigns.pauseWhatsappCampaign",
  "campaigns.resumeWhatsappCampaign",
  "campaigns.cancelWhatsappCampaign",
  "campaigns.startUnifiedCampaign",
  "campaigns.pauseUnifiedCampaign",
  "campaigns.deleteUnifiedCampaign",
  "campaigns.enrollLeadsIntoCampaign",
  "campaigns.saveUnifiedCampaign",
  "settings.updateCurrency",
  "settings.updateNotifications",
  "settings.setCloseToTray",
  "settings.setDoNotDisturb",
  "settings.setLanguage",
  "ai.editProposal",
  "ai.reviewProposal",
  "facebook.deleteAccount",
  "facebook.schedulePost",
  "facebook.publishPostNow",
  "facebook.cancelScheduledPost",
  "facebook.createCommentAutomation",
  "facebook.updateCommentAutomation",
  "facebook.deleteCommentAutomation",
  "googleMaps.deleteJob",
]);

/** The args member that carries the key. */
export const IDEMPOTENCY_FIELD = "idempotencyKey";
/** Longest key in UTF-8 bytes (the worker answers -100 beyond). */
export const MAX_IDEMPOTENCY_KEY_BYTES = 128;

let keySeq = 0;

/**
 * A fresh key: `crypto.randomUUID()` where the runtime has it, else time + 80 random bits + a counter. Keys live a
 * day in the database, so they only need to be unique across that time.
 */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const rnd = () => Math.floor(Math.random() * 0x10000000000).toString(16).padStart(10, "0");
  keySeq = (keySeq + 1) % 0x100000000;
  return `${Date.now().toString(36)}-${rnd()}-${rnd()}-${keySeq.toString(36)}`;
}

export function laneOf(op: string): Lane {
  return READ_OPS.has(op) || op.startsWith("util.") ? "read" : "write";
}

export interface CallOptions {
  /** Overrides `laneOf(op)`. */
  lane?: Lane;
  /** Overrides the pool default. 0 = no timeout. Covers a db reopen before the call too. */
  timeoutMs?: number;
  signal?: AbortLike;
  /**
   * For a write in `KEYED_OPS` (#168): the key to send. Default: a new key per `call()`, reused by the pool's own
   * retries. Pass the key of an earlier call (`WorkerError.idempotencyKey`) to retry a write that failed with
   * `maybeRan`: if it did commit, the worker answers the first reply instead of running it again.
   */
  idempotencyKey?: string;
}

export interface PoolOptions {
  /**
   * Transport backend (`RS #742`):
   *   - `"in-process"` (default when `spawn` is not supplied): calls `librsale_worker.{so,dylib,dll}` via `nsh-rul`.
   *   - `"process"` (auto-selected when `spawn` is supplied): spawns `rsale-rul-worker` over stdio NDJSON.
   */
  transport?: WorkerTransport;
  /**
   * Absolute path of the in-process shared library (`librsale_worker.{so,dylib,dll}`).
   * Default on Linux: `/opt/rsale/librsale_worker.so`. Bare or relative paths are refused.
   */
  libPath?: string;
  /** Tests only: inject an already-opened fake/real `RulModuleLike`. */
  rulModule?: RulModuleLike;
  /** Tests only: custom `RulModule.open` factory for in-process mode. */
  openRulModule?: OpenRulModuleFn;
  /** Tests only: override `process.dataDir` reader for `baseDir` fallback tests. */
  readDataDir?: () => string | undefined;
  /**
   * Legacy `transport: "process"` only: absolute path of the worker binary.
   * A bare or relative name is refused, so PATH is never searched (#241).
   */
  command?: string;
  /** The OS name (`process.platform`), for choosing the packaged worker/library. Default: the running OS. */
  platform?: string;
  args?: string[];
  /**
   * Optional workspace base directory (`RS #740` per-user isolation):
   *   - in-process mode: sent in `RWF1` `base_dir` on `db.open` (defaults to `process.dataDir`; never calls `chdir()`);
   *   - process mode: forwarded to `process.spawn(..., { cwd })`.
   */
  cwd?: string;
  /**
   * Read-only workers/lanes next to the single writer. Default 0 (1 writer at boot; when omitted, lazily
   * scales up to at most 1 reader `reader1` only on concurrent read contention while the writer is busy).
   */
  readers?: number;
  /**
   * Idle timeout (ms) before a lazily-created reader (`opts.readers === undefined`) closes itself to free RAM/handles.
   * Default 15 000 ms. Ignored when `opts.readers` is explicitly passed; 0 disables idle reaping.
   */
  lazyReaderIdleMs?: number;
  /** Default per-call timeout. Default 30 000 ms. */
  timeoutMs?: number;
  /** Process transport only: restarts in a row per worker without a good reply before it is marked dead. Default 3. */
  maxRestarts?: number;
  /** Calls per lane/worker that may wait in queue. Default 1024. */
  maxQueued?: number;
  /** Bytes of request payloads per lane/worker that may wait in queue. Default 16 MiB. */
  maxQueuedBytes?: number;
  /** Tests only: a fake child process (automatically selects `transport: "process"` unless `transport` is set). */
  spawn?: SpawnFn;
  onEvent?: (e: PoolEvent) => void;
}

/** A logical database handle; pass `h` in `args.h` as with the raw protocol. */
export interface DbRef {
  readonly h: number;
  readonly path: string;
}

export interface WorkerStats {
  name: string;
  lane: Lane;
  pid: number | null;
  generation: number;
  inFlight: number;
  queued: number;
  restarts: number;
  dead: boolean;
}

export interface PoolStats {
  workers: WorkerStats[];
  openDbs: number;
}

interface Mapped {
  generation: number;
  h: Promise<number>;
}

/** Attempts per call when a worker restarts between choosing it and sending (the call never ran). */
const MAX_ATTEMPTS = 3;
/**
 * Attempts for a read in `READ_OPS`: it may be sent again even after it reached a worker that crashed, so it can
 * outlive the first reader, a second reader and the writer, plus one spare for a worker that just restarted.
 */
const MAX_READ_ATTEMPTS = 4;
/**
 * Workers one read may crash before it is given up. A read that takes down two workers is almost certainly the
 * cause (a bad row, a Rul bug), not a victim, so it is an error for the caller, not a request to try again.
 */
const MAX_READ_CRASHES = 2;

/** Default idle duration before a lazily-spawned reader closes itself (#392 N1). */
const DEFAULT_LAZY_READER_IDLE_MS = 15_000;

function now(): number {
  return Date.now();
}

/** `p`, or TIMEOUT (maybeRan false: the caller's own op was not sent yet) after `ms`. 0 = no limit. */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!(ms > 0) || !Number.isFinite(ms)) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new WorkerError("TIMEOUT", `no reply in ${ms} ms`, false)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export class WorkerPool {
  readonly transport: WorkerTransport;
  private readonly writer: WorkerLaneLike;
  private readonly readerList: WorkerLaneLike[];
  private readonly processOpts: WorkerProcessOptions | null;
  private readonly rulRuntime: SharedRulRuntime | null;
  private readonly rulLaneOpts: RulLaneOptions | null;
  private readonly maxLazyReaders: number;
  private readonly lazyReaderIdleMs: number;
  private readonly timeoutMs: number;
  private readonly dbs = new Map<number, string>();
  /** Per lane: logical h → that lane's worker handle. */
  private readonly handles = new Map<WorkerLaneLike, Map<number, Mapped>>();
  private readonly lazyReaderPending = new Map<WorkerLaneLike, number>();
  private readonly lazyReaderIdleTimers = new Map<WorkerLaneLike, ReturnType<typeof setTimeout>>();
  private readonly closingLanes = new Set<Promise<void>>();
  private writerPending = 0;
  private nextH = 1;
  private closed = false;

  constructor(opts: PoolOptions = {}) {
    const platform = opts.platform ?? process.platform;
    const transport: WorkerTransport =
      opts.transport ?? (opts.spawn !== undefined ? "process" : "in-process");
    this.transport = transport;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    const explicitReaders = opts.readers !== undefined;
    const readers = explicitReaders ? Math.max(0, Math.floor(opts.readers ?? 0)) : 0;
    this.maxLazyReaders = explicitReaders ? 0 : 1;
    this.lazyReaderIdleMs = explicitReaders ? 0 : (opts.lazyReaderIdleMs ?? DEFAULT_LAZY_READER_IDLE_MS);

    if (transport === "process") {
      const base: WorkerProcessOptions = {
        command: resolveWorkerCommand(opts.command, platform),
        args: opts.args ?? [],
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        timeoutMs: this.timeoutMs,
        maxRestarts: opts.maxRestarts ?? 3,
        maxQueued: opts.maxQueued ?? 1024,
        maxQueuedBytes: opts.maxQueuedBytes ?? 16 * 1024 * 1024,
        spawn: withSpawnMessage(opts.spawn ?? defaultSpawn),
        onEvent: opts.onEvent,
      };
      this.processOpts = base;
      this.rulRuntime = null;
      this.rulLaneOpts = null;
      this.writer = new WorkerProcess("writer", base);
      this.readerList = [];
      for (let i = 0; i < readers; i++) this.readerList.push(new WorkerProcess(`reader${i + 1}`, base));
    } else {
      const libPath =
        opts.rulModule !== undefined && opts.libPath === undefined
          ? WORKER_LIB_PROGRAM
          : resolveWorkerLibPath(opts.libPath, platform);
      const runtime = new SharedRulRuntime({
        libPath,
        cwd: opts.cwd,
        rulModule: opts.rulModule,
        openRulModule: opts.openRulModule,
        readDataDir: opts.readDataDir,
      });
      const laneOpts: RulLaneOptions = {
        timeoutMs: this.timeoutMs,
        maxQueued: opts.maxQueued ?? 1024,
        maxQueuedBytes: opts.maxQueuedBytes ?? 16 * 1024 * 1024,
        isReadOp: (op) => laneOf(op) === "read",
        isKeyedWriteOp: (op) => KEYED_OPS.has(op),
        onEvent: opts.onEvent,
      };
      this.processOpts = null;
      this.rulRuntime = runtime;
      this.rulLaneOpts = laneOpts;
      this.writer = new RulWorkerLane("writer", runtime, laneOpts);
      this.readerList = [];
      for (let i = 0; i < readers; i++) {
        this.readerList.push(new RulWorkerLane(`reader${i + 1}`, runtime, laneOpts));
      }
    }

    for (const w of this.all()) this.handles.set(w, new Map());
  }

  /** Pings every worker/lane; resolves once all answer. Rejects if one cannot start. */
  async ready(): Promise<void> {
    await Promise.all(this.all().map((w) => w.call("ping")));
  }

  async call<T = unknown>(op: string, args?: Record<string, unknown>, opts: CallOptions = {}): Promise<T> {
    if (this.closed) throw new WorkerError("WORKER_CLOSED", "worker pool closed", false);
    if (op === "db.open" || op === "db.close") {
      throw new WorkerError("INVALID_CALL", `${op} goes through openDb()/closeDb(), not call()`, false);
    }
    let logical: number | null = null;
    if (args !== undefined && args.h !== undefined) {
      if (typeof args.h !== "number" || !this.dbs.has(args.h)) {
        throw new WorkerError("INVALID_CALL", `unknown db handle ${String(args.h)}`, false);
      }
      logical = args.h;
    }
    const lane = opts.lane ?? laneOf(op);
    // A listed read can run twice safely, so it is retried even after it reached a worker that then crashed.
    // Not when the caller forces lane "read" on an op the pool does not know.
    const idempotent = opts.lane === undefined && lane === "read";
    // A keyed write (#168) carries one key on every attempt, so it may be sent again too: the worker runs it once.
    let key: string | null = null;
    if (lane === "write" && KEYED_OPS.has(op)) {
      const given = args?.[IDEMPOTENCY_FIELD] ?? opts.idempotencyKey;
      if (given !== undefined && given !== null) {
        if (typeof given !== "string" || given === "" || utf8Length(given) > MAX_IDEMPOTENCY_KEY_BYTES) {
          throw new WorkerError("INVALID_CALL", `${IDEMPOTENCY_FIELD} must be 1..${MAX_IDEMPOTENCY_KEY_BYTES} bytes`, false);
        }
        key = given;
      } else {
        key = newIdempotencyKey();
      }
      args = { ...args, [IDEMPOTENCY_FIELD]: key };
    }
    const retrySafe = idempotent || key !== null;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    if (!(timeoutMs >= 0)) {
      throw new WorkerError("INVALID_CALL", `timeoutMs must be >= 0, got ${String(timeoutMs)}`, false);
    }
    const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity;
    let last: WorkerError | null = null;
    // Workers a read already failed on: a retry prefers another one. `crashes` counts the ones that died with the
    // read in flight; a read that crashed any worker never goes to the writer (RS-V4 #237 B1), so one bad row
    // cannot take the write path down with it.
    const tried = new Set<WorkerLaneLike>();
    let crashes = 0;
    const attempts = retrySafe ? MAX_READ_ATTEMPTS : MAX_ATTEMPTS;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (opts.signal?.aborted) throw new WorkerError("CANCELLED", "call cancelled", false);
      const left = deadline === Infinity ? 0 : deadline - now();
      if (deadline !== Infinity && left <= 0) throw new WorkerError("TIMEOUT", `no reply in ${timeoutMs} ms`, false);
      const w = this.pick(lane, tried, crashes > 0);
      if (w === null) throw last ?? new WorkerError("WORKER_DEAD", "no reader could take the call", false);
      const lazyReader = this.isLazyReader(w);
      if (lazyReader) {
        this.clearIdleTimer(w);
        this.lazyReaderPending.set(w, (this.lazyReaderPending.get(w) ?? 0) + 1);
      }
      try {
        if (logical === null) return await w.call<T>(op, args, { timeoutMs: left, signal: opts.signal });
        const generation = w.generation;
        let h: number;
        if (w === this.writer) this.writerPending += 1;
        try {
          h = await withDeadline(this.handleOn(w, logical, generation), left).catch((err: unknown) => {
            // The caller's op was never sent, whatever happened to the db.open in front of it.
            throw err instanceof WorkerError && err.maybeRan ? new WorkerError(err.code, err.message, false) : err;
          });
        } finally {
          if (w === this.writer) this.writerPending -= 1;
        }
        if (opts.signal?.aborted) throw new WorkerError("CANCELLED", "call cancelled", false);
        if (!this.dbs.has(logical)) throw new WorkerError("INVALID_CALL", `db handle ${logical} was closed`, false);
        const rest = deadline === Infinity ? 0 : Math.max(1, deadline - now());
        return await w.call<T>(op, { ...args, h }, { timeoutMs: rest, signal: opts.signal, generation });
      } catch (err) {
        if (!(err instanceof WorkerError)) throw err;
        if (key !== null) err.idempotencyKey = key;
        if (!this.retryable(err, lane)) throw err;
        // An unkeyed write that reached a worker is never sent again: it may have been applied.
        if (err.maybeRan && !(retrySafe && err.code === "WORKER_EXITED")) throw err;
        tried.add(w);
        last = err;
        if (err.maybeRan && ++crashes >= MAX_READ_CRASHES) throw err;
      } finally {
        if (lazyReader) {
          const leftPending = (this.lazyReaderPending.get(w) ?? 1) - 1;
          if (leftPending <= 0) this.lazyReaderPending.delete(w);
          else this.lazyReaderPending.set(w, leftPending);
          this.scheduleIdleReap(w);
        }
      }
    }
    if (last !== null && key !== null) last.idempotencyKey = key;
    throw last ?? new WorkerError("WORKER_DEAD", "no worker could take the call", false);
  }

  /** Opens `path` read-write on the writer now; readers open it read-only on their first read. */
  async openDb(path: string): Promise<DbRef> {
    if (this.closed) throw new WorkerError("WORKER_CLOSED", "worker pool closed", false);
    const h = this.nextH++;
    this.dbs.set(h, path);
    try {
      let last: unknown = null;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          await withDeadline(this.handleOn(this.writer, h, this.writer.generation), this.timeoutMs);
          return { h, path };
        } catch (err) {
          last = err;
          // A worker that exited took any handle it opened with it, so a db.open is safe to send again.
          if (!(err instanceof WorkerError) || err.code !== "WORKER_EXITED") throw err;
        }
      }
      throw last;
    } catch (err) {
      this.dbs.delete(h);
      for (const m of this.handles.values()) m.delete(h);
      throw err;
    }
  }

  /** Forgets the handle and closes it on every worker/lane that opened it. Errors from closing are ignored. */
  async closeDb(db: DbRef): Promise<void> {
    if (!this.dbs.delete(db.h)) return;
    const closing: Promise<unknown>[] = [];
    for (const [w, m] of this.handles) {
      const mapped = m.get(db.h);
      m.delete(db.h);
      if (mapped === undefined || mapped.generation !== w.generation || w.dead || w.isClosed) continue;
      const generation = mapped.generation;
      closing.push(
        mapped.h.then((h) => w.call("db.close", { h }, { generation })).catch(() => undefined),
      );
    }
    await Promise.all(closing);
  }

  /**
   * Closes every worker/lane; calls still waiting get WORKER_CLOSED.
   * In `"in-process"` mode, waits for every in-flight call and `db.close` before calling `RulModule.close()`.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.lazyReaderIdleTimers.values()) clearTimeout(timer);
    this.lazyReaderIdleTimers.clear();
    this.lazyReaderPending.clear();
    this.dbs.clear();
    try {
      await Promise.all([
        ...this.all().map((w) => w.close()),
        ...this.closingLanes,
      ]);
    } finally {
      this.rulRuntime?.close();
    }
  }

  stats(): PoolStats {
    return {
      workers: this.all().map((w) => ({
        name: w.name,
        lane: w === this.writer ? "write" : "read",
        pid: w.pid,
        generation: w.generation,
        inFlight: w.inFlight,
        queued: w.queued,
        restarts: w.restartCount,
        dead: w.dead,
      })),
      openDbs: this.dbs.size,
    };
  }

  /** Tests only: kill one worker ("writer", "reader1", …) as if it crashed (no-op in in-process mode). */
  _kill(name: string): void {
    for (const w of this.all()) if (w.name === name) w.kill();
  }

  private all(): WorkerLaneLike[] {
    return [this.writer, ...this.readerList];
  }

  private createReader(name: string): WorkerLaneLike {
    if (this.transport === "process" && this.processOpts !== null) {
      return new WorkerProcess(name, this.processOpts);
    }
    if (this.rulRuntime !== null && this.rulLaneOpts !== null) {
      return new RulWorkerLane(name, this.rulRuntime, this.rulLaneOpts);
    }
    throw new WorkerError("WORKER_CLOSED", "worker pool misconfigured", false);
  }

  private isLazyReader(w: WorkerLaneLike): boolean {
    return this.maxLazyReaders > 0 && w !== this.writer;
  }

  private clearIdleTimer(w: WorkerLaneLike): void {
    const timer = this.lazyReaderIdleTimers.get(w);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.lazyReaderIdleTimers.delete(w);
    }
  }

  private scheduleIdleReap(w: WorkerLaneLike): void {
    if (this.closed || !this.isLazyReader(w)) return;
    if (!(this.lazyReaderIdleMs > 0) || !Number.isFinite(this.lazyReaderIdleMs)) return;
    if (!this.readerList.includes(w)) return;
    if (w.inFlight > 0 || w.queued > 0 || (this.lazyReaderPending.get(w) ?? 0) > 0) return;
    this.clearIdleTimer(w);
    const timer = setTimeout(() => {
      this.lazyReaderIdleTimers.delete(w);
      if (this.closed || w.inFlight > 0 || w.queued > 0 || (this.lazyReaderPending.get(w) ?? 0) > 0) return;
      const idx = this.readerList.indexOf(w);
      if (idx < 0) return;
      this.readerList.splice(idx, 1);
      this.handles.delete(w);
      this.lazyReaderPending.delete(w);
      const closing = w.close().catch(() => undefined);
      this.closingLanes.add(closing);
      void closing.finally(() => this.closingLanes.delete(closing));
    }, this.lazyReaderIdleMs);
    this.lazyReaderIdleTimers.set(w, timer);
  }

  /**
   * Writes → writer. Reads → the running reader with the fewest calls in flight; while no reader is running, one
   * that is restarting (its calls wait for the new process); else the writer.
   *
   * A retry (`tried` not empty) skips the workers the read already failed on, and goes round again when every
   * reader was tried. With `noWriter` (the read already crashed a worker) it never picks the writer: null means
   * no reader is left, and the caller gives up with the error it has.
   */
  private pick(lane: Lane, tried: ReadonlySet<WorkerLaneLike> = new Set(), noWriter = false): WorkerLaneLike | null {
    if (lane === "read") {
      if (
        !this.closed &&
        this.readerList.length < this.maxLazyReaders &&
        (this.writer.inFlight > 0 || this.writerPending > 0)
      ) {
        const reader = this.createReader(`reader${this.readerList.length + 1}`);
        this.readerList.push(reader);
        this.handles.set(reader, new Map());
      }
      const readers = tried.size === 0 ? this.readerList : this.readerList.filter((r) => !tried.has(r));
      const found = this.pickReader(readers) ?? (tried.size === 0 ? null : this.pickReader(this.readerList));
      if (found !== null) return found;
      if (noWriter) return null;
    }
    return this.writer; // a dead writer rejects with WORKER_DEAD / SPAWN_FAILED itself
  }

  /** The running reader with the fewest calls in flight, else a restarting one, else null. Dead ones never. */
  private pickReader(readers: readonly WorkerLaneLike[]): WorkerLaneLike | null {
    let running: WorkerLaneLike | null = null;
    let restarting: WorkerLaneLike | null = null;
    for (const r of readers) {
      if (r.dead) continue;
      if (r.pid === null) {
        if (restarting === null || r.inFlight < restarting.inFlight) restarting = r;
      } else if (running === null || r.inFlight < running.inFlight) {
        running = r;
      }
    }
    return running ?? restarting;
  }

  /** Retry unsent calls: a restart raced the send, or (reads) the chosen reader just died. */
  private retryable(err: WorkerError, lane: Lane): boolean {
    if (err.code === "WORKER_EXITED") return true;
    if (lane === "read" && (err.code === "WORKER_DEAD" || err.code === "SPAWN_FAILED")) {
      return this.readerList.some((r) => !r.dead) || !this.writer.dead;
    }
    return false;
  }

  /**
   * This worker/lane's handle for logical `h`, opening it on this generation if needed. The open is shared by
   * every caller on that generation, so it takes no caller's signal or deadline: it runs under the pool's default
   * timeout, and each caller waits for it only up to its own deadline (`withDeadline`).
   */
  private handleOn(w: WorkerLaneLike, logical: number, generation: number): Promise<number> {
    const m = this.handles.get(w);
    const path = this.dbs.get(logical);
    if (m === undefined || path === undefined) {
      return Promise.reject(new WorkerError("INVALID_CALL", `unknown db handle ${logical}`, false));
    }
    const have = m.get(logical);
    if (have !== undefined && have.generation === generation) return have.h;
    const mode = w === this.writer ? "rw" : "ro";
    const h = w
      .call<{ h: number }>("db.open", { path, mode }, { timeoutMs: this.timeoutMs, generation })
      .then((r) => {
        if (typeof r?.h !== "number") throw new WorkerError("APP_ERROR", "db.open returned no handle", true);
        return r.h;
      });
    const mapped: Mapped = { generation, h };
    m.set(logical, mapped);
    h.catch(() => {
      if (m.get(logical) === mapped) m.delete(logical);
    });
    return h;
  }
}
