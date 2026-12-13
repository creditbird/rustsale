//! The one ordered path to stdout: replies and events (`WORKER_PROTOCOL.md` section 8).
//!
//! Many threads produce lines (the reader, the lane workers, op code emitting events); exactly one writer thread
//! writes them. Rules:
//! - A **reply is never dropped**. Producers block while [`REPLY_QUEUE_CAP`] lines wait (the peer is not reading),
//!   which keeps memory bounded.
//! - **Events are notifications**: the queue holds at most [`EVENT_QUEUE_CAP`] lines; when it is full the oldest is
//!   dropped and the writer emits `{"event":"engine-lag","data":{"dropped":N}}` so the UI re-syncs from SQLite.
//! - Replies go out before events, so a busy event stream cannot delay an answer.

use crate::proto::{event_line, is_single_line_json, is_valid_event_name, MAX_REPLY_BYTES};
use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Events waiting for the writer.
pub const EVENT_QUEUE_CAP: usize = 1024;
/// Replies waiting for the writer before producers block.
pub const REPLY_QUEUE_CAP: usize = 4096;

/// Why an event was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventError {
    /// The name is not kebab-case (`a-z`, digits, single dashes) or is longer than 64 bytes.
    BadName,
    /// `data` is not one single-line JSON value.
    BadData,
    /// The whole event line would exceed 1,000,000 bytes (no inline media, `ARCHITECTURE` section 3a).
    TooLarge,
    /// The engine is shutting down.
    Closed,
}

#[derive(Default)]
struct State {
    replies: VecDeque<String>,
    events: VecDeque<String>,
    dropped: u64,
    closed: bool,
    writer_done: bool,
}

/// Replies and events waiting for the writer thread.
#[derive(Default)]
pub struct Outbox {
    state: Mutex<State>,
    wake: Condvar,
    space: Condvar,
    done: Condvar,
}

impl Outbox {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Queues a reply line (without `\n`). Blocks while the reply queue is full. Ignored after [`Outbox::close`].
    pub fn reply(&self, line: String) {
        let mut st = self.lock();
        while st.replies.len() >= REPLY_QUEUE_CAP && !st.closed {
            st = self.space.wait(st).unwrap_or_else(PoisonError::into_inner);
        }
        if st.closed {
            return;
        }
        st.replies.push_back(line);
        drop(st);
        self.wake.notify_one();
    }

    /// Queues an event. Never blocks; drops the oldest queued event when the queue is full.
    ///
    /// # Errors
    /// See [`EventError`].
    pub fn event(&self, name: &str, data: &str) -> Result<(), EventError> {
        if !is_valid_event_name(name) {
            return Err(EventError::BadName);
        }
        if !is_single_line_json(data) {
            return Err(EventError::BadData);
        }
        let line = event_line(name, data);
        if line.len() > MAX_REPLY_BYTES {
            return Err(EventError::TooLarge);
        }
        let mut st = self.lock();
        if st.closed {
            return Err(EventError::Closed);
        }
        if st.events.len() >= EVENT_QUEUE_CAP {
            st.events.pop_front();
            st.dropped = st.dropped.saturating_add(1);
        }
        st.events.push_back(line);
        drop(st);
        self.wake.notify_one();
        Ok(())
    }

    /// Stops accepting lines. The writer still drains what is queued, then ends.
    pub fn close(&self) {
        let mut st = self.lock();
        st.closed = true;
        drop(st);
        self.wake.notify_all();
        self.space.notify_all();
    }

    /// True after [`Outbox::close`].
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }

    /// Called by the writer thread when it ends.
    pub fn mark_writer_done(&self) {
        let mut st = self.lock();
        st.writer_done = true;
        drop(st);
        self.done.notify_all();
    }

    /// Waits up to `timeout` for the writer to finish; true when it did.
    pub fn wait_writer_done(&self, timeout: Duration) -> bool {
        let st = self.lock();
        let (st, _) = self
            .done
            .wait_timeout_while(st, timeout, |s| !s.writer_done)
            .unwrap_or_else(PoisonError::into_inner);
        st.writer_done
    }

    /// The next line to write and whether more are already waiting. Blocks; `None` once closed and drained.
    fn next(&self) -> Option<(String, bool)> {
        let mut st = self.lock();
        loop {
            if let Some(line) = st.replies.pop_front() {
                let more = !st.replies.is_empty() || !st.events.is_empty() || st.dropped > 0;
                drop(st);
                self.space.notify_all();
                return Some((line, more));
            }
            if st.dropped > 0 {
                let dropped = std::mem::take(&mut st.dropped);
                let line = event_line("engine-lag", &format!("{{\"dropped\":{dropped}}}"));
                let more = !st.events.is_empty();
                return Some((line, more));
            }
            if let Some(line) = st.events.pop_front() {
                let more = !st.events.is_empty();
                return Some((line, more));
            }
            if st.closed {
                return None;
            }
            st = self.wake.wait(st).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

/// Writes every queued line to `out`, one per `\n`, flushing whenever the queue runs empty. Returns when the
/// outbox is closed and drained.
///
/// # Errors
/// The first write or flush error (for example a closed pipe).
pub fn run_writer<W: Write>(outbox: &Outbox, mut out: W) -> io::Result<()> {
    while let Some((line, more)) = outbox.next() {
        out.write_all(line.as_bytes())?;
        out.write_all(b"\n")?;
        if !more {
            out.flush()?;
        }
    }
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drain(outbox: &Outbox) -> Vec<String> {
        outbox.close();
        let mut buf: Vec<u8> = Vec::new();
        run_writer(outbox, &mut buf).unwrap();
        String::from_utf8(buf)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn replies_go_before_events() {
        let o = Outbox::default();
        o.event("zalo-qr-code", r#"{"qr_raw":"x"}"#).unwrap();
        o.reply(r#"{"id":1,"ok":true}"#.to_string());
        let lines = drain(&o);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with(r#"{"id":1"#));
        assert!(lines[1].starts_with(r#"{"event":"zalo-qr-code""#));
    }

    #[test]
    fn a_full_event_queue_drops_the_oldest_and_reports_engine_lag() {
        let o = Outbox::default();
        for n in 0..EVENT_QUEUE_CAP + 3 {
            o.event("lead-import-progress", &format!("{{\"n\":{n}}}"))
                .unwrap();
        }
        let lines = drain(&o);
        assert_eq!(lines.len(), EVENT_QUEUE_CAP + 1);
        assert_eq!(lines[0], r#"{"event":"engine-lag","data":{"dropped":3}}"#);
        assert!(lines[1].contains(r#""n":3"#), "oldest three were dropped");
        assert!(lines[EVENT_QUEUE_CAP].contains(&format!("\"n\":{}", EVENT_QUEUE_CAP + 2)));
    }

    #[test]
    fn bad_events_are_refused() {
        let o = Outbox::default();
        assert_eq!(o.event("Bad.Name", "{}"), Err(EventError::BadName));
        assert_eq!(o.event("ok-name", "{"), Err(EventError::BadData));
        assert_eq!(o.event("ok-name", "{\"a\":\n1}"), Err(EventError::BadData));
        let big = format!("\"{}\"", "a".repeat(MAX_REPLY_BYTES));
        assert_eq!(o.event("ok-name", &big), Err(EventError::TooLarge));
        o.close();
        assert_eq!(o.event("ok-name", "{}"), Err(EventError::Closed));
    }

    #[test]
    fn a_closed_outbox_still_drains_what_it_holds() {
        let o = Outbox::default();
        o.reply("one".to_string());
        o.close();
        o.reply("two".to_string());
        let mut buf: Vec<u8> = Vec::new();
        run_writer(&o, &mut buf).unwrap();
        assert_eq!(String::from_utf8(buf).unwrap(), "one\n");
    }
}
