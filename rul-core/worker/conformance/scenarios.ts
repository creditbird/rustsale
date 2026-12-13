// Scenarios the conformance app runs against the real worker. Each returns a JSON-able report;
// the tests press the matching button and assert on it.
import { MAX_REQUEST_BYTES, RulWorker, WorkerError } from "./worker";

type Report = Record<string, unknown>;

function errCode(e: unknown): unknown {
  return e instanceof WorkerError ? e.code : String(e);
}

async function openDb(w: RulWorker): Promise<number> {
  const r = await w.call<{ h: number }>("db.open", { path: "conformance.db", mode: "rw" });
  return r.h;
}

async function seed(w: RulWorker, h: number, n: number): Promise<void> {
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const k = String(i).padStart(4, "0");
    calls.push(
      w.call("leads.create", {
        h,
        name: `Khách hàng ${k}`,
        company: `Công ty ${i % 17}`,
        status: "New",
        value: 10.5,
        owner: "Lan",
        email: "a@b.vn",
        phone: "0900000001",
      }),
    );
  }
  await Promise.all(calls);
}

const PAGE = { query: { sort: "name" }, limit: 50 };

/** ping, conv.normalize and leads.page round trips. */
export async function smoke(w: RulWorker): Promise<Report> {
  const pong = await w.call("ping");
  const conv = await w.call<{ channel: string }>("conv.normalize", {
    channel: "messenger",
    nowMs: 1700000000000,
    pageId: "p1",
    threads: [],
    knownMessages: [],
  });
  const h = await openDb(w);
  await seed(w, h, 3);
  const page = await w.call<{ items: unknown[]; total: number }>("leads.page", { h, ...PAGE });
  const lower = await w.call("util.lower", { s: "XIN CHÀO" });
  const unknown = await w.call("nope.op").catch(errCode);
  const missing = await w
    .call("leads.get", { h, id: 999999 })
    .catch((e: unknown) => (e instanceof WorkerError ? `${e.code}: ${e.message}` : String(e)));
  return {
    pong,
    channel: conv.channel,
    items: page.items.length,
    total: page.total,
    lower,
    unknown,
    missing,
  };
}

/** 16 concurrent leads.page calls on one worker: ids multiplexed, all answered. */
export async function concurrent(w: RulWorker): Promise<Report> {
  const h = await openDb(w);
  await seed(w, h, 60);
  const res = await Promise.all(
    Array.from({ length: 16 }, (_, i) =>
      w.call<{ items: { id: number }[] }>("leads.page", { h, query: { sort: "name" }, limit: i + 1 }),
    ),
  );
  return { answered: res.length, sizes: res.map((r) => r.items.length), inFlight: w.inFlight };
}

/** A malformed line gets an `"id":null` error and the worker stays up. */
export async function malformed(w: RulWorker, strays: string[]): Promise<Report> {
  const pidBefore = w.pid;
  w.writeRaw("this is not json\n");
  w.writeRaw('{"id":[1],"op":"ping"}\n');
  w.writeRaw('{"id":7,"op":42}\n');
  const pong = await w.call("ping");
  return { strays: [...strays], pong, samePid: w.pid === pidBefore };
}

/** Kill the worker with calls in flight: they reject, the client restarts it. */
export async function crash(w: RulWorker): Promise<Report> {
  const h = await openDb(w);
  await seed(w, h, 50);
  const pidBefore = w.pid;
  const genBefore = w.generation;
  const calls = Array.from({ length: 16 }, () =>
    w.call("leads.page", { h, ...PAGE }).then(
      () => "ok",
      (e) => errCode(e),
    ),
  );
  w.crash();
  const outcomes = await Promise.all(calls);
  const pong = await w.call("ping");
  return {
    rejected: outcomes.filter((o) => o === "WORKER_EXITED").length,
    resolved: outcomes.filter((o) => o === "ok").length,
    other: outcomes.filter((o) => o !== "ok" && o !== "WORKER_EXITED"),
    restarted: w.generation === genBefore + 1 && w.pid !== pidBefore,
    pong,
  };
}

/** Requests and replies near the limits. */
export async function limits(w: RulWorker, strays: string[]): Promise<Report> {
  const out: Report = {};
  // ~500 KiB request and reply: under the worker's 512 KiB parse limit and 1,000,000 B reply buffer.
  const big = "a".repeat(500 * 1024);
  const r = await w.call<string>("util.lower", { s: big }).catch(errCode);
  out.near512k = typeof r === "string" ? r.length : r;
  // Over the parse limit: refused client-side, never sent.
  out.over512k = await w.call("util.lower", { s: "a".repeat(MAX_REQUEST_BYTES) }).catch(errCode);
  // 900 KiB raw line: sent (under NSH's 1 MiB stdin quota), the worker cannot parse it.
  const before = strays.length;
  await writeRetry(w, `{"id":1,"op":"util.lower","args":{"s":"${"b".repeat(900 * 1024)}"}}\n`);
  // 1.5 MiB line in 3 writes: over the worker's 1 MiB line buffer.
  for (let i = 0; i < 3; i++) await writeRetry(w, "c".repeat(512 * 1024));
  await writeRetry(w, "\n");
  // One 1.2 MiB write: NSH refuses it synchronously.
  try {
    w.writeRaw("d".repeat(1200 * 1024));
    out.write1200k = "accepted";
  } catch (e) {
    out.write1200k = (e as { code?: string }).code ?? String(e);
  }
  await writeRetry(w, "\n"); // ends the line if the write above was taken; ignored otherwise
  out.pongAfter = await w.call("ping");
  out.strays = strays.slice(before);
  return out;
}

/** `ok` or `<code>: <message>` of one call. */
async function outcome(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => "ok",
    (e: unknown) => (e instanceof WorkerError ? `${e.code}: ${e.message}` : String(e)),
  );
}

/** `x` with bit `bit` flipped, exact for any safe integer (JS `^` truncates to 32 bits). */
function flipBit(x: number, bit: number): number {
  const b = 2 ** bit;
  return Math.floor(x / b) % 2 === 1 ? x - b : x + b;
}

/**
 * Review fixes of #161 (B1-B4): bad handles, the handle cap, paths outside the data dir, NUL
 * bytes, request lines between the parse limit and the line buffer, `args: null`. None of them may
 * take the worker down: the pid stays the same until the deliberate crash at the end.
 */
export async function hardening(w: RulWorker, strays: string[]): Promise<Report> {
  const out: Report = {};
  const pidBefore = w.pid;
  const page = (h: number) => outcome(w.call("leads.page", { h, ...PAGE }));
  const open = (path: string) => outcome(w.call("db.open", { path, mode: "rw" }));

  // B1: only handles this process issued and has not closed.
  const h = await openDb(w);
  out.hSafeInt = Number.isSafeInteger(h) && h > 0 && h <= Number.MAX_SAFE_INTEGER;
  out.validPage = await page(h);
  out.bogus = await page(12345);
  out.bogusBig = await page(2 ** 41 + 7);
  // Handles go up to 2^53 - 1, so no JS `^` here: it works on 32 bits and can turn h negative.
  out.otherGen = await page(flipBit(h, 4));
  out.otherSlot = await page(flipBit(h, 0));
  await w.call("db.close", { h });
  out.afterClose = await page(h);
  out.closeTwice = await outcome(w.call("db.close", { h }));
  const h2 = await openDb(w);
  out.reopenNewH = h2 !== h;
  // N1: at most 16 open at once.
  const extra: number[] = [];
  for (let i = 0; i < 15; i++) extra.push(await openDb(w));
  out.seventeenth = await open("conformance.db");
  for (const x of extra) await w.call("db.close", { h: x });
  out.afterFree = await page(h2);

  // B3 / B4: paths.
  out.nulPath = await open("con\u0000formance.db");
  out.dotdot = await open("../escape.db");
  out.dotdotInner = await open("sub/../../escape.db");
  out.dotdotBackslash = await open("sub\\..\\x.db");
  out.absolute = await open("/tmp/rs161-abs.db");
  out.backslashRoot = await open("\\server\\x.db");
  out.drive = await open("C:x.db");
  out.fileUri = await open("FILE:conformance.db");
  out.empty = await open("");
  out.dotsInName = await open("conformance..db"); // ".." inside a name is not a segment

  // B2 / N2: raw lines.
  const before = strays.length;
  w.writeRaw('{"id":"n2","op":"ping","args":null}\n');
  // Boundaries around the 1,000,000 B input region and the 1,048,576 B line buffer. Every line
  // over 524,288 B is refused (-100) before it is copied; a full buffer is -106 and resyncs.
  await writeRetry(w, "d".repeat(500_000));
  await writeRetry(w, "d".repeat(500_000) + "\n"); // 1,000,000 bytes
  await writeRetry(w, "e".repeat(500_000));
  await writeRetry(w, "e".repeat(500_001) + "\n"); // 1,000,001 bytes
  for (let i = 0; i < 3; i++) await writeRetry(w, "f".repeat(349_525)); // 1,048,575 bytes
  await writeRetry(w, "\n");
  for (let i = 0; i < 3; i++) await writeRetry(w, "g".repeat(349_525));
  await writeRetry(w, "g\n"); // 1,048,576 bytes
  out.pongAfterLines = await w.call("ping");
  out.lineStrays = strays.slice(before);
  out.samePid = w.pid === pidBefore;

  // B1: a handle from before a restart is invalid in the new process.
  const gen = w.generation;
  w.crash();
  for (let t = 0; w.generation === gen && t < 500; t++) await new Promise((res) => setTimeout(res, 10));
  out.restarted = w.generation === gen + 1 && w.pid !== pidBefore;
  out.pongAfterCrash = await w.call("ping");
  await openDb(w); // the new process has its own salt now
  out.preRestart = await page(h2);
  return out;
}

/** Writes raw text, waiting while NSH's 1 MiB pending-stdin quota is full. */
async function writeRetry(w: RulWorker, text: string): Promise<void> {
  for (let t = 0; ; t++) {
    try {
      w.writeRaw(text);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_NSH_QUOTA_EXCEEDED" || t > 400) throw e;
      await new Promise((res) => setTimeout(res, 5));
    }
  }
}

/**
 * Per-call deadline: a second client with `callTimeoutMs: 1` sends a ~500 KiB call, which cannot
 * come back within 1 ms. The call rejects with `TIMEOUT` and the client kills and restarts its
 * worker (replies are strictly in order, so a late reply must not reach a later call).
 */
export async function timeout(): Promise<Report> {
  const starts: number[] = [];
  const t = new RulWorker({ callTimeoutMs: 1, onStart: (pid) => starts.push(pid) });
  const pidBefore = t.pid;
  const code = await t
    .call("util.lower", { s: "a".repeat(500 * 1024) })
    .then(() => "ok", errCode);
  for (let i = 0; starts.length < 2 && i < 500; i++) await new Promise((res) => setTimeout(res, 10));
  const out: Report = {
    code,
    restarted: starts.length === 2 && starts[1] !== pidBefore,
    inFlight: t.inFlight,
  };
  t.close();
  return out;
}

/**
 * QA B1 of PR #247, then #261: 60 messages of 20,000 bytes in one conversation are about 2.4 MB of
 * page JSON (text and content), more than the worker's 1,000,000-byte reply buffer. Under #247 a
 * page of 100 was `-102` (before that the worker trapped, exit 70). Since #261 a page stops at
 * `PAGE_BYTE_BUDGET` (700,000 bytes of items) with a `nextCursor`, so a page of 100 answers fewer
 * items and walking the cursors answers all 60 exactly once, on the same process. Only one message
 * over the cap on its own is still `-102` (`tests/db_timeline.rs`; a request cannot carry one).
 */
export async function bigPage(w: RulWorker): Promise<Report> {
  const { h } = await w.call<{ h: number }>("db.open", { path: "bigpage.db", mode: "rw" });
  const text = "x".repeat(20_000);
  let ids = { conversationId: 0, identityId: 0 };
  for (let i = 0; i < 60; i++) {
    const at = `2026-09-01T10:${String(i).padStart(2, "0")}:00.000Z`;
    ids = await w.call<{ conversationId: number; identityId: number }>("conv.apply", {
      h,
      channel: "zalo",
      providerAccountKey: "zalo-acc-big",
      accountDisplayName: "Sale big",
      participant: { identityNamespace: "zalo_uid", externalId: "zuid-big", displayName: "Khách lớn" },
      senderIsParticipant: true,
      externalThreadId: "zuid-big",
      kind: "direct",
      direction: "inbound",
      providerMessageId: `big-${i}`,
      contentType: "text",
      textContent: text,
      contentJson: JSON.stringify({ text }),
      providerTimestamp: at,
      ingestedAt: at,
      status: "received",
      attachments: [],
    });
  }
  const pidBefore = w.pid;
  const genBefore = w.generation;
  const page = (op: string, args: Record<string, unknown>) =>
    w.call<{ items: unknown[] }>(op, { h, ...args }).then(
      (r) => r.items.length,
      (e) => errCode(e),
    );
  // Every page of `op` from the newest; `-1` pages when a page failed, the error code in `err`.
  const walk = async (op: string, args: Record<string, unknown>) => {
    const seen = new Set<number>();
    let pages = 0;
    let before: unknown = null;
    for (;;) {
      let r: { items: { id: number }[]; nextCursor: unknown };
      try {
        r = await w.call<{ items: { id: number }[]; nextCursor: unknown }>(op, { h, ...args, before });
      } catch (e) {
        return { pages: -1, distinct: seen.size, err: errCode(e) };
      }
      pages += 1;
      for (const it of r.items) seen.add(it.id);
      if (r.nextCursor === null || r.nextCursor === undefined || pages >= 20) break;
      before = r.nextCursor;
    }
    return { pages, distinct: seen.size, err: null };
  };
  const conv = { conversationId: ids.conversationId };
  const ident = { identityId: ids.identityId };
  const t100 = await page("conversations.timeline", { ...conv, limit: 100 });
  const i100 = await page("conversationActions.identityTimeline", { ...ident, limit: 100 });
  return {
    // A number between 1 and 59: the page stopped at the byte budget.
    timeline100Partial: typeof t100 === "number" && t100 > 0 && t100 < 60,
    identity100Partial: typeof i100 === "number" && i100 > 0 && i100 < 60,
    timelineWalk: await walk("conversations.timeline", { ...conv, limit: 100 }),
    identityWalk: await walk("conversationActions.identityTimeline", { ...ident, limit: 100 }),
    timeline5: await page("conversations.timeline", { ...conv, limit: 5 }),
    identity5: await page("conversationActions.identityTimeline", { ...ident, limit: 5 }),
    pong: await w.call("ping"),
    samePid: w.pid === pidBefore && w.generation === genBefore,
  };
}
