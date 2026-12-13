//! Runs the real binary over pipes, as the supervisor does.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

const BIN: &str = env!("CARGO_BIN_EXE_rustsale-engine");

struct Engine {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Engine {
    fn start(data_dir: &Path) -> Self {
        let mut child = Command::new(BIN)
            .arg("--data-dir")
            .arg(data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
        }
    }

    fn send(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().unwrap();
        stdin.write_all(bytes).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn line(&mut self) -> String {
        let mut line = String::new();
        self.stdout.read_line(&mut line).unwrap();
        line.trim_end().to_string()
    }

    fn close_stdin(&mut self) {
        self.stdin = None;
    }
}

#[test]
fn answers_ping_unknown_ops_and_engine_info_then_exits_0_on_eof() {
    let dir = tempfile::tempdir().unwrap();
    let mut e = Engine::start(dir.path());
    e.send(br#"{"id":1,"op":"ping"}"#);
    assert_eq!(e.line(), r#"{"id":1,"ok":"pong"}"#);
    e.send(br#"{"id":2,"op":"no.such.op"}"#);
    assert_eq!(
        e.line(),
        r#"{"id":2,"err":{"code":-104,"message":"unsupported op"}}"#
    );
    e.send(br#"{"id":"sup-3","op":"engine.info"}"#);
    let info = e.line();
    assert!(
        info.starts_with(r#"{"id":"sup-3","ok":{"name":"rustsale-engine","version":""#),
        "{info}"
    );
    assert!(info.ends_with(r#""protocol":1}}"#), "{info}");
    assert!(dir.path().join("engine.lock").exists());

    e.close_stdin();
    let status = e.child.wait().unwrap();
    assert_eq!(status.code(), Some(0));
}

#[test]
fn an_oversize_line_is_106_with_a_null_id_and_the_engine_keeps_serving() {
    let dir = tempfile::tempdir().unwrap();
    let mut e = Engine::start(dir.path());
    let big = vec![b'a'; 1_048_576 + 100];
    e.send(&big);
    assert_eq!(
        e.line(),
        r#"{"id":null,"err":{"code":-106,"message":"request line of 1048576 bytes or more"}}"#
    );
    e.send(br#"{"id":1,"op":"ping"}"#);
    assert_eq!(e.line(), r#"{"id":1,"ok":"pong"}"#);
    e.close_stdin();
    assert_eq!(e.child.wait().unwrap().code(), Some(0));
}

#[test]
fn a_second_engine_on_the_same_data_dir_exits_75() {
    let dir = tempfile::tempdir().unwrap();
    let mut first = Engine::start(dir.path());
    first.send(br#"{"id":1,"op":"ping"}"#);
    assert_eq!(first.line(), r#"{"id":1,"ok":"pong"}"#);

    let mut second = Engine::start(dir.path());
    assert_eq!(second.child.wait().unwrap().code(), Some(75));

    first.close_stdin();
    assert_eq!(first.child.wait().unwrap().code(), Some(0));
    let mut third = Engine::start(dir.path());
    third.send(br#"{"id":1,"op":"ping"}"#);
    assert_eq!(third.line(), r#"{"id":1,"ok":"pong"}"#);
    third.close_stdin();
    assert_eq!(third.child.wait().unwrap().code(), Some(0));
}

#[test]
fn bad_arguments_exit_64_and_a_missing_data_dir_exits_78() {
    let status = Command::new(BIN)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_remove("RUSTSALE_DATA_DIR")
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(64));

    let status = Command::new(BIN)
        .args(["--data-dir", "relative/dir"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(64));

    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist");
    let status = Command::new(BIN)
        .arg("--data-dir")
        .arg(&missing)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(78));
}
