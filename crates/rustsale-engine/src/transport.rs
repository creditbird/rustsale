//! The stdio transport: one reader, two worker lanes, one writer (`WORKER_PROTOCOL.md` section 8).
//!
//! ```text
//!  stdin ──► reader ──┬─ ping ─────────────────────────────┐
//!                     ├─ Fast lane (4 threads, queue 64) ──┤
//!                     └─ Slow lane (4 threads, queue 16) ──┴─► Outbox ──► writer ──► stdout
//!                                      ops emit events ───────────▲
//! ```
//!
//! - The reader never runs an op. It parses a line, answers `ping` and every error itself, and hands the op to its
//!   lane. A slow op (`catalog.loadCountry`, scraping, xlsx import) therefore cannot delay `ping` or a short op.
//! - Replies come back **out of order**; the app matches them by `id`.
//! - A full lane answers `-108` at once instead of queueing without bound.
//! - stdin EOF ends the engine immediately (exit 0), even while a slow op runs; queued lines are still flushed.

use crate::dispatch::{EventSink, OpCtx, OpError, OpResult, Registry};
use crate::frame::{Frame, FrameReader};
use crate::outbox::{run_writer, Outbox};
use crate::proto::{
    parse_request, reply_code, reply_domain, reply_ok, RawId, ERR_BUSY, ERR_INTERNAL,
    ERR_LINE_TOO_LONG, ERR_REPLY_TOO_LARGE, ERR_UNSUPPORTED_OP, MAX_REPLY_BYTES, MSG_BUSY,
    MSG_INTERNAL, MSG_LINE_TOO_LONG, MSG_REPLY_TOO_LARGE, MSG_UNSUPPORTED_OP,
};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

/// How long EOF waits for the writer to flush what is queued.
const FLUSH_WAIT: Duration = Duration::from_millis(200);

/// Sizes of the two lanes.
#[derive(Debug, Clone)]
pub struct Config {
    pub fast_threads: usize,
    pub fast_queue: usize,
    pub slow_threads: usize,
    pub slow_queue: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            fast_threads: 4,
            fast_queue: 64,
            slow_threads: 4,
            slow_queue: 16,
        }
    }
}

type OpRun = Arc<dyn Fn(&OpCtx, &str) -> OpResult + Send + Sync + 'static>;

struct Job {
    id: RawId,
    run: OpRun,
    args: String,
}

/// The line that answers an op: its result, or the error that replaces an unusable result.
fn finish_reply(id: &RawId, result: OpResult) -> String {
    let line = match result {
        Ok(ok) => {
            if crate::proto::is_single_line_json(&ok) {
                reply_ok(id, &ok)
            } else {
                return reply_code(id, ERR_INTERNAL, MSG_INTERNAL);
            }
        }
        Err(OpError::Domain(text)) => reply_domain(id, &text),
        Err(OpError::Coded { code, message }) => reply_code(id, code, &message),
    };
    if line.len() > MAX_REPLY_BYTES {
        return reply_code(id, ERR_REPLY_TOO_LARGE, MSG_REPLY_TOO_LARGE);
    }
    line
}

fn spawn_lane(
    name: &str,
    threads: usize,
    queue: usize,
    ctx: &OpCtx,
    outbox: &Arc<Outbox>,
) -> io::Result<SyncSender<Job>> {
    let (tx, rx) = mpsc::sync_channel::<Job>(queue.max(1));
    let rx: Arc<Mutex<Receiver<Job>>> = Arc::new(Mutex::new(rx));
    for n in 0..threads.max(1) {
        let rx = Arc::clone(&rx);
        let ctx = ctx.clone();
        let outbox = Arc::clone(outbox);
        thread::Builder::new()
            .name(format!("engine-{name}-{n}"))
            .spawn(move || loop {
                // The lock is held only while waiting for the next job, never while running it.
                let received = rx.lock().unwrap_or_else(PoisonError::into_inner).recv();
                let Ok(job) = received else {
                    return;
                };
                let result = (job.run)(&ctx, &job.args);
                outbox.reply(finish_reply(&job.id, result));
            })?;
    }
    Ok(tx)
}

/// Serves the protocol until `input` reaches EOF.
///
/// # Errors
/// An I/O error reading `input` or writing `output` (for example a closed pipe), or a thread that could not start.
pub fn serve<R, W>(
    registry: &Registry,
    data_dir: PathBuf,
    config: &Config,
    input: R,
    output: W,
) -> io::Result<()>
where
    R: BufRead,
    W: Write + Send + 'static,
{
    serve_with_on_start(registry, data_dir, config, input, output, |_| {})
}

/// Serves the protocol until `input` reaches EOF, calling `on_start` once the writer thread is live so
/// background services (such as license verification/polling) can attach the [`EventSink`].
///
/// # Errors
/// An I/O error reading `input` or writing `output` (for example a closed pipe), or a thread that could not start.
pub fn serve_with_on_start<R, W, F>(
    registry: &Registry,
    data_dir: PathBuf,
    config: &Config,
    input: R,
    output: W,
    on_start: F,
) -> io::Result<()>
where
    R: BufRead,
    W: Write + Send + 'static,
    F: FnOnce(&OpCtx),
{
    let outbox = Arc::new(Outbox::default());
    let ctx = OpCtx {
        data_dir,
        events: EventSink::new(Arc::clone(&outbox)),
    };

    let result = serve_inner(registry, config, input, output, &outbox, &ctx, on_start);
    outbox.close();
    outbox.wait_writer_done(FLUSH_WAIT);
    result
}

fn serve_inner<R, W, F>(
    registry: &Registry,
    config: &Config,
    input: R,
    output: W,
    outbox: &Arc<Outbox>,
    ctx: &OpCtx,
    on_start: F,
) -> io::Result<()>
where
    R: BufRead,
    W: Write + Send + 'static,
    F: FnOnce(&OpCtx),
{
    {
        let outbox = Arc::clone(outbox);
        thread::Builder::new()
            .name(String::from("engine-writer"))
            .spawn(move || {
                let result = run_writer(&outbox, output);
                if let Err(e) = result {
                    eprintln!("rustsale-engine: stdout write failed: {e}");
                    outbox.close();
                }
                outbox.mark_writer_done();
            })?;
    }
    let fast = spawn_lane("fast", config.fast_threads, config.fast_queue, ctx, outbox)?;
    let slow = spawn_lane("slow", config.slow_threads, config.slow_queue, ctx, outbox)?;
    on_start(ctx);

    let mut frames = FrameReader::new(input);
    loop {
        if outbox.is_closed() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "stdout is closed",
            ));
        }
        match frames.next_frame()? {
            None => return Ok(()),
            Some(Frame::TooLong) => outbox.reply(reply_code(
                &RawId::null(),
                ERR_LINE_TOO_LONG,
                MSG_LINE_TOO_LONG,
            )),
            Some(Frame::Line(line)) => {
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                handle_line(registry, &line, &fast, &slow, outbox);
            }
        }
    }
}

fn handle_line(
    registry: &Registry,
    line: &[u8],
    fast: &SyncSender<Job>,
    slow: &SyncSender<Job>,
    outbox: &Outbox,
) {
    let request = match parse_request(line) {
        Ok(request) => request,
        Err(rejection) => {
            outbox.reply(reply_code(&rejection.id, rejection.code, rejection.message));
            return;
        }
    };
    if request.op == "ping" {
        outbox.reply(reply_ok(&request.id, "\"pong\""));
        return;
    }
    let Some(entry) = registry.get(&request.op) else {
        outbox.reply(reply_code(
            &request.id,
            ERR_UNSUPPORTED_OP,
            MSG_UNSUPPORTED_OP,
        ));
        return;
    };
    let lane = match entry.lane {
        crate::dispatch::Lane::Fast => fast,
        crate::dispatch::Lane::Slow => slow,
    };
    let job = Job {
        id: request.id.clone(),
        run: Arc::clone(&entry.run),
        args: request.args.as_str().to_string(),
    };
    match lane.try_send(job) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => outbox.reply(reply_code(&request.id, ERR_BUSY, MSG_BUSY)),
        Err(TrySendError::Disconnected(_)) => {
            outbox.reply(reply_code(&request.id, ERR_INTERNAL, MSG_INTERNAL));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{Group, Lane};
    use std::io::{BufReader, Read};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    struct ChanReader {
        rx: Receiver<Vec<u8>>,
        buf: Vec<u8>,
        pos: usize,
    }

    impl Read for ChanReader {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.buf.len() {
                match self.rx.recv() {
                    Ok(next) => {
                        self.buf = next;
                        self.pos = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let n = out.len().min(self.buf.len() - self.pos);
            out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);

    impl Write for Shared {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Shared {
        fn lines(&self) -> Vec<String> {
            String::from_utf8(self.0.lock().unwrap().clone())
                .unwrap()
                .lines()
                .map(str::to_string)
                .collect()
        }

        /// Waits (up to 5 s) until at least `n` lines were written.
        fn wait_lines(&self, n: usize) -> Vec<String> {
            let end = Instant::now() + Duration::from_secs(5);
            while Instant::now() < end {
                let lines = self.lines();
                if lines.len() >= n {
                    return lines;
                }
                thread::sleep(Duration::from_millis(5));
            }
            self.lines()
        }
    }

    struct Harness {
        tx: mpsc::Sender<Vec<u8>>,
        out: Shared,
        handle: thread::JoinHandle<io::Result<()>>,
    }

    impl Harness {
        fn start(registry: Registry, config: Config) -> Self {
            let (tx, rx) = mpsc::channel();
            let out = Shared::default();
            let writer = out.clone();
            let handle = thread::spawn(move || {
                let reader = BufReader::new(ChanReader {
                    rx,
                    buf: Vec::new(),
                    pos: 0,
                });
                serve(&registry, PathBuf::from("/tmp"), &config, reader, writer)
            });
            Self { tx, out, handle }
        }

        fn send(&self, line: &str) {
            self.tx.send(format!("{line}\n").into_bytes()).unwrap();
        }

        fn finish(self) -> (Vec<String>, io::Result<()>) {
            drop(self.tx);
            let result = self.handle.join().unwrap();
            (self.out.lines(), result)
        }
    }

    /// An op that sets `started`, then waits until `release` is set.
    fn gated(
        registry: &mut Registry,
        name: &str,
        lane: Lane,
        started: &Arc<AtomicBool>,
        release: &Arc<AtomicBool>,
    ) {
        let (started, release) = (Arc::clone(started), Arc::clone(release));
        registry
            .register(name, Group::Effect, lane, move |_, _| {
                started.store(true, Ordering::SeqCst);
                while !release.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(2));
                }
                Ok(String::from("true"))
            })
            .unwrap();
    }

    fn wait_flag(flag: &AtomicBool) {
        let end = Instant::now() + Duration::from_secs(5);
        while !flag.load(Ordering::SeqCst) && Instant::now() < end {
            thread::sleep(Duration::from_millis(2));
        }
        assert!(flag.load(Ordering::SeqCst), "flag was never set");
    }

    #[test]
    fn ping_is_answered_while_a_slow_op_runs() {
        let (started, release) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let mut registry = Registry::with_builtin();
        gated(
            &mut registry,
            "catalog.loadCountry",
            Lane::Slow,
            &started,
            &release,
        );
        let h = Harness::start(registry, Config::default());

        h.send(r#"{"id":1,"op":"catalog.loadCountry","args":{}}"#);
        wait_flag(&started);
        h.send(r#"{"id":2,"op":"ping"}"#);
        h.send(r#"{"id":3,"op":"engine.info"}"#);
        let lines = h.out.wait_lines(2);
        assert_eq!(lines.len(), 2, "slow op must not block: {lines:?}");
        assert!(lines.contains(&String::from(r#"{"id":2,"ok":"pong"}"#)));
        assert!(lines
            .iter()
            .any(|l| l.starts_with(r#"{"id":3,"ok":{"name":"rustsale-engine""#)));

        release.store(true, Ordering::SeqCst);
        let lines = h.out.wait_lines(3);
        assert_eq!(
            lines.last().map(String::as_str),
            Some(r#"{"id":1,"ok":true}"#)
        );
        let (_, result) = h.finish();
        assert!(result.is_ok());
    }

    #[test]
    fn a_full_lane_answers_busy_at_once() {
        let (started, release) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let mut registry = Registry::default();
        gated(&mut registry, "slow.op", Lane::Slow, &started, &release);
        let config = Config {
            slow_threads: 1,
            slow_queue: 1,
            ..Config::default()
        };
        let h = Harness::start(registry, config);

        h.send(r#"{"id":1,"op":"slow.op"}"#);
        wait_flag(&started);
        h.send(r#"{"id":2,"op":"slow.op"}"#);
        h.send(r#"{"id":3,"op":"slow.op"}"#);
        let lines = h.out.wait_lines(1);
        assert_eq!(
            lines,
            vec![String::from(
                r#"{"id":3,"err":{"code":-108,"message":"engine busy: too many requests in flight"}}"#
            )]
        );

        release.store(true, Ordering::SeqCst);
        let lines = h.out.wait_lines(3);
        assert!(lines.contains(&String::from(r#"{"id":1,"ok":true}"#)));
        assert!(lines.contains(&String::from(r#"{"id":2,"ok":true}"#)));
    }

    #[test]
    fn rejections_and_unknown_ops_keep_the_engine_serving() {
        let h = Harness::start(Registry::with_builtin(), Config::default());
        h.send("not json");
        h.send("   ");
        h.send(r#"{"id":4,"op":"nope"}"#);
        h.send(r#"{"id":true,"op":"ping"}"#);
        h.send(r#"{"id":5,"op":"ping"}"#);
        let lines = h.out.wait_lines(4);
        assert_eq!(
            lines,
            vec![
                String::from(r#"{"id":null,"err":{"code":-100,"message":"invalid request"}}"#),
                String::from(r#"{"id":4,"err":{"code":-104,"message":"unsupported op"}}"#),
                String::from(
                    r#"{"id":null,"err":{"code":-107,"message":"id must be a number, string or null (max 128 bytes)"}}"#
                ),
                String::from(r#"{"id":5,"ok":"pong"}"#),
            ]
        );
    }

    #[test]
    fn an_over_long_line_is_106_and_the_next_line_still_works() {
        let h = Harness::start(Registry::with_builtin(), Config::default());
        let mut big = vec![b'a'; crate::frame::MAX_LINE_BYTES + 10];
        big.push(b'\n');
        h.tx.send(big).unwrap();
        h.send(r#"{"id":1,"op":"ping"}"#);
        let lines = h.out.wait_lines(2);
        assert_eq!(
            lines,
            vec![
                String::from(
                    r#"{"id":null,"err":{"code":-106,"message":"request line of 1048576 bytes or more"}}"#
                ),
                String::from(r#"{"id":1,"ok":"pong"}"#),
            ]
        );
    }

    #[test]
    fn op_results_are_checked_before_they_reach_stdout() {
        let mut registry = Registry::default();
        let reg = |r: &mut Registry, name: &str, f: fn() -> OpResult| {
            r.register(name, Group::Read, Lane::Fast, move |_, _| f())
                .unwrap();
        };
        reg(&mut registry, "bad.json", || Ok(String::from("{")));
        reg(&mut registry, "bad.lines", || {
            Ok(String::from("{\"a\":\n1}"))
        });
        reg(&mut registry, "too.big", || {
            Ok(format!("\"{}\"", "a".repeat(MAX_REPLY_BYTES)))
        });
        reg(&mut registry, "domain", || {
            Err(OpError::Domain(String::from("page not found")))
        });
        reg(&mut registry, "coded", || {
            Err(OpError::Coded {
                code: -120,
                message: String::from("PAGE_REF_EXPIRED"),
            })
        });
        let h = Harness::start(registry, Config::default());
        for (n, op) in ["bad.json", "bad.lines", "too.big", "domain", "coded"]
            .iter()
            .enumerate()
        {
            h.send(&format!(r#"{{"id":{n},"op":"{op}"}}"#));
        }
        let mut lines = h.out.wait_lines(5);
        lines.sort();
        let expect = [
            r#"{"id":0,"err":{"code":-109,"message":"internal engine error"}}"#,
            r#"{"id":1,"err":{"code":-109,"message":"internal engine error"}}"#,
            r#"{"id":2,"err":{"code":-102,"message":"reply larger than 1000000 bytes"}}"#,
            r#"{"id":3,"err":"page not found"}"#,
            r#"{"id":4,"err":{"code":-120,"message":"PAGE_REF_EXPIRED"}}"#,
        ];
        assert_eq!(lines, expect.map(String::from).to_vec());
    }

    #[test]
    fn an_op_can_emit_events_and_the_reply_still_arrives() {
        let mut registry = Registry::default();
        registry
            .register(
                "catalog.loadCountry",
                Group::Effect,
                Lane::Slow,
                |ctx, _| {
                    let _ = ctx.events.emit(
                        "catalog-progress",
                        r#"{"code":"VN","phase":"download","bytes_done":10,"bytes_total":20}"#,
                    );
                    Ok(String::from(r#"{"loaded":true}"#))
                },
            )
            .unwrap();
        let h = Harness::start(registry, Config::default());
        h.send(r#"{"id":9,"op":"catalog.loadCountry"}"#);
        let lines = h.out.wait_lines(2);
        assert!(lines.contains(&String::from(r#"{"id":9,"ok":{"loaded":true}}"#)));
        assert!(lines
            .iter()
            .any(|l| l.starts_with(r#"{"event":"catalog-progress","data":{"code":"VN""#)));
    }

    #[test]
    fn eof_flushes_what_is_queued_and_returns_ok_even_with_a_slow_op_running() {
        let (started, release) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let mut registry = Registry::with_builtin();
        gated(&mut registry, "slow.op", Lane::Slow, &started, &release);
        let h = Harness::start(registry, Config::default());
        h.send(r#"{"id":1,"op":"slow.op"}"#);
        wait_flag(&started);
        h.send(r#"{"id":2,"op":"ping"}"#);
        let (lines, result) = h.finish();
        release.store(true, Ordering::SeqCst);
        assert!(result.is_ok());
        assert_eq!(lines, vec![String::from(r#"{"id":2,"ok":"pong"}"#)]);
    }
}
