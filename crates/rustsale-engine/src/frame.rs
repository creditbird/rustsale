//! Line framing of the NDJSON transport (`WORKER_PROTOCOL.md` sections 1 and 4).
//!
//! A line ends at `\n`; a trailing `\r` is stripped. A line of [`MAX_LINE_BYTES`] bytes or more is dropped up to the
//! next `\n` and reported once as [`Frame::TooLong`], so memory stays bounded whatever the peer sends. A last
//! line without `\n` when the input ends is dropped unanswered.

use std::io::{self, BufRead, ErrorKind};

/// A request line of this many bytes or more (without the `\n`) is refused with `-106`.
pub const MAX_LINE_BYTES: usize = 1_048_576;

/// One unit read from the input.
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// A complete line, without `\n` or a trailing `\r`. May be empty.
    Line(Vec<u8>),
    /// A line of `MAX_LINE_BYTES` or more; its bytes were dropped.
    TooLong,
}

/// Reads [`Frame`]s from a buffered input.
pub struct FrameReader<R> {
    inner: R,
}

impl<R: BufRead> FrameReader<R> {
    /// Wraps `inner`.
    pub fn new(inner: R) -> Self {
        Self { inner }
    }

    /// The next frame, or `None` at the end of the input.
    ///
    /// # Errors
    /// The error of the underlying read (an interrupted read is retried).
    pub fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        let mut line: Vec<u8> = Vec::new();
        let mut too_long = false;
        loop {
            let chunk = match self.inner.fill_buf() {
                Ok(chunk) => chunk,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            if chunk.is_empty() {
                return Ok(None);
            }
            let newline = chunk.iter().position(|b| *b == b'\n');
            let take = newline.unwrap_or(chunk.len());
            if !too_long {
                if line.len().saturating_add(take) >= MAX_LINE_BYTES {
                    too_long = true;
                    line = Vec::new();
                } else if let Some(part) = chunk.get(..take) {
                    line.extend_from_slice(part);
                }
            }
            let used = if newline.is_some() {
                take.saturating_add(1)
            } else {
                take
            };
            self.inner.consume(used);
            if newline.is_some() {
                break;
            }
        }
        if too_long {
            return Ok(Some(Frame::TooLong));
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        Ok(Some(Frame::Line(line)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor};

    fn frames(input: Vec<u8>, cap: usize) -> Vec<Frame> {
        let mut r = FrameReader::new(BufReader::with_capacity(cap, Cursor::new(input)));
        let mut out = Vec::new();
        while let Some(f) = r.next_frame().unwrap() {
            out.push(f);
        }
        out
    }

    #[test]
    fn splits_lines_and_strips_cr() {
        let got = frames(b"a\r\nbc\n\nd\n".to_vec(), 3);
        assert_eq!(
            got,
            vec![
                Frame::Line(b"a".to_vec()),
                Frame::Line(b"bc".to_vec()),
                Frame::Line(Vec::new()),
                Frame::Line(b"d".to_vec()),
            ]
        );
    }

    #[test]
    fn a_last_line_without_newline_is_dropped() {
        assert_eq!(
            frames(b"a\nb".to_vec(), 4),
            vec![Frame::Line(b"a".to_vec())]
        );
    }

    #[test]
    fn a_line_just_under_the_limit_is_kept() {
        let mut input = vec![b'x'; MAX_LINE_BYTES - 1];
        input.push(b'\n');
        let got = frames(input, 4096);
        assert_eq!(got.len(), 1);
        assert!(matches!(&got[0], Frame::Line(l) if l.len() == MAX_LINE_BYTES - 1));
    }

    #[test]
    fn a_line_at_the_limit_is_dropped_once_and_the_next_line_is_read() {
        let mut input = vec![b'x'; MAX_LINE_BYTES];
        input.extend_from_slice(b"\nok\n");
        let got = frames(input, 4096);
        assert_eq!(got, vec![Frame::TooLong, Frame::Line(b"ok".to_vec())]);
    }

    #[test]
    fn a_huge_line_without_newline_never_grows_the_buffer_past_the_limit() {
        let mut input = vec![b'x'; MAX_LINE_BYTES * 3];
        input.extend_from_slice(b"\nz\n");
        let got = frames(input, 8192);
        assert_eq!(got, vec![Frame::TooLong, Frame::Line(b"z".to_vec())]);
    }
}
