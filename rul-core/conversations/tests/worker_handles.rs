//! RS-V4 #228 (N5): worker handle generation widening (29-bit generation, 20-bit salt, 4-bit slot;
//! 53 bits total <= `Number.MAX_SAFE_INTEGER`) and slot retirement on max generation so closing and
//! reopening one slot > 65,536 times (or even up to `HANDLE_GEN_MASK`) never reproduces an earlier
//! handle and stale handles stay rejected with `MSG_BAD_HANDLE`.

use std::collections::HashSet;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use rustsale_rul_conversations::db::{
    HANDLE_GEN_MASK, HANDLE_GEN_SHIFT, HANDLE_MAX_SAFE, HANDLE_SALT_MASK, HANDLE_SALT_SHIFT,
    HANDLE_SLOT_MASK, MAX_HANDLES, MSG_BAD_HANDLE, MSG_TOO_MANY,
};
use rustsale_rul_conversations::plugin::compile_worker_executable;
use rustsale_rul_conversations::worker;
use serde_json::{json, Value};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

struct WorkerProc {
    dir: PathBuf,
    child: Child,
    stdin: Option<BufWriter<ChildStdin>>,
    stdout: BufReader<ChildStdout>,
    line: String,
    next_id: u64,
}

impl WorkerProc {
    fn spawn(tag: &str, rls: &str) -> Res<Self> {
        let dir = std::env::temp_dir().join(format!("rsv4-228-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        let exe = dir.join("rustsale-rul-worker");
        compile_worker_executable(rls, &exe)?;
        let mut child = Command::new(&exe)
            .current_dir(&dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or("worker child missing stdin pipe")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("worker child missing stdout pipe")?;
        Ok(Self {
            dir,
            child,
            stdin: Some(BufWriter::new(stdin)),
            stdout: BufReader::new(stdout),
            line: String::with_capacity(256),
            next_id: 0,
        })
    }

    fn send_raw(&mut self, id: u64, body_after_id: &str) -> Res<Value> {
        let stdin = self.stdin.as_mut().ok_or("worker stdin already closed")?;
        writeln!(stdin, "{{\"id\":{id},{body_after_id}}}")?;
        stdin.flush()?;
        self.line.clear();
        let n = self.stdout.read_line(&mut self.line)?;
        if n == 0 {
            return Err("worker exited unexpectedly (EOF on stdout)".into());
        }
        let reply: Value = serde_json::from_str(&self.line)?;
        assert_eq!(
            reply.get("id"),
            Some(&json!(id)),
            "reply id mismatch: {reply}"
        );
        Ok(reply)
    }

    fn open(&mut self, path: &str, mode: &str) -> Res<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let body =
            format!("\"op\":\"db.open\",\"args\":{{\"path\":\"{path}\",\"mode\":\"{mode}\"}}");
        self.send_raw(id, &body)
    }

    fn open_ok(&mut self, path: &str, mode: &str) -> Res<i64> {
        let reply = self.open(path, mode)?;
        reply
            .pointer("/ok/h")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("expected ok.h from db.open, got: {reply}").into())
    }

    fn close(&mut self, h: i64) -> Res<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let body = format!("\"op\":\"db.close\",\"args\":{{\"h\":{h}}}");
        self.send_raw(id, &body)
    }

    fn info(&mut self, h: i64) -> Res<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let body = format!("\"op\":\"db.info\",\"args\":{{\"h\":{h}}}");
        self.send_raw(id, &body)
    }

    fn ping(&mut self) -> Res<Value> {
        self.next_id += 1;
        let id = self.next_id;
        self.send_raw(id, "\"op\":\"ping\",\"args\":{}")
    }
}

impl Drop for WorkerProc {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn unpack(h: i64) -> (i64, i64, i64) {
    let salt = h >> HANDLE_SALT_SHIFT;
    let generation = (h >> HANDLE_GEN_SHIFT) & HANDLE_GEN_MASK;
    let slot = h & HANDLE_SLOT_MASK;
    (salt, generation, slot)
}

const _: () = assert!(HANDLE_GEN_MASK > 0xffff);

#[test]
fn handle_layout_fits_js_safe_integer_and_rejects_high_bits() -> Res<()> {
    let min_h = (1_i64 << HANDLE_SALT_SHIFT) | (1_i64 << HANDLE_GEN_SHIFT);
    let max_h = (HANDLE_SALT_MASK << HANDLE_SALT_SHIFT)
        | (HANDLE_GEN_MASK << HANDLE_GEN_SHIFT)
        | HANDLE_SLOT_MASK;
    assert!(min_h > 0);
    assert_eq!(max_h, HANDLE_MAX_SAFE);
    assert_eq!(HANDLE_MAX_SAFE, (1_i64 << 53) - 1);

    let rls = worker::module()?.render()?;
    let mut w = WorkerProc::spawn("safe-bits", &rls)?;
    let h = w.open_ok("bits.db", "rw")?;
    assert!(
        (1..=HANDLE_MAX_SAFE).contains(&h),
        "h out of safe JS range: {h}"
    );

    // Setting bit 53 (above the 20-bit salt) must be rejected as MSG_BAD_HANDLE.
    let forged_hi = h | (1_i64 << 53);
    assert_eq!(w.info(forged_hi)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    // Zero generation with matching salt and slot must also be rejected.
    let (salt, _, slot) = unpack(h);
    let forged_gen0 = (salt << HANDLE_SALT_SHIFT) | slot;
    assert_eq!(
        w.info(forged_gen0)?.get("err"),
        Some(&json!(MSG_BAD_HANDLE))
    );

    assert_eq!(w.close(h)?.get("ok"), Some(&json!(true)));
    assert_eq!(w.ping()?.get("ok"), Some(&json!("pong")));
    Ok(())
}

/// Real production worker: closing and reopening the same slot > 65,536 times must never
/// regenerate `h_first`, and `h_first` must stay rejected with `MSG_BAD_HANDLE` past the old
/// 16-bit wrap boundary (65,536).
#[test]
fn reopen_past_65536_never_repeats_or_accepts_stale_handle() -> Res<()> {
    let rls = worker::module()?.render()?;
    let mut w = WorkerProc::spawn("aba65k", &rls)?;

    let h_first = w.open_ok("aba.db", "rw")?;
    assert!(
        (1..=HANDLE_MAX_SAFE).contains(&h_first),
        "h_first out of JS safe integer range: {h_first}"
    );
    let (salt, gen_first, slot_first) = unpack(h_first);
    assert!((1..=HANDLE_SALT_MASK).contains(&salt));
    assert_eq!(gen_first, 1);
    assert_eq!(slot_first, 0);
    assert!(w.info(h_first)?.get("ok").is_some());

    assert_eq!(w.close(h_first)?.get("ok"), Some(&json!(true)));
    assert_eq!(w.info(h_first)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));

    // 65,540 reopen cycles on slot 0: gen advances 2..=65,541 (crossing 65,536 and 65,537).
    const CYCLES: i64 = 65_540;
    for step in 0..CYCLES {
        let expected_gen = 2 + step;
        let h = w.open_ok("aba.db", "ro")?;
        assert!((1..=HANDLE_MAX_SAFE).contains(&h), "step {step}: h={h}");
        assert_ne!(h, h_first, "step {step}: ABA reproduced h_first={h_first}");
        let (s, g, slot) = unpack(h);
        assert_eq!(s, salt, "step {step}: salt changed");
        assert_eq!(slot, slot_first, "step {step}: expected slot 0 reuse");
        assert_eq!(g, expected_gen, "step {step}: generation did not advance");

        if expected_gen == 65_536 || expected_gen == 65_537 || expected_gen == 1 + CYCLES {
            // Live handle works; stale h_first from cycle 1 stays rejected and cannot close h.
            assert!(w.info(h)?.get("ok").is_some());
            assert_eq!(w.info(h_first)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
            assert_eq!(w.close(h_first)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
            assert!(w.info(h)?.get("ok").is_some());
        }

        assert_eq!(w.close(h)?.get("ok"), Some(&json!(true)));
    }

    assert_eq!(w.info(h_first)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    assert_eq!(w.ping()?.get("ok"), Some(&json!("pong")));
    Ok(())
}

/// Forces every slot near `HANDLE_GEN_MASK`: once a slot reaches `HANDLE_GEN_MASK`, closing it
/// retires the slot permanently for the life of the process so ABA can never happen even at the
/// 29-bit ceiling.
#[test]
fn slot_retires_at_gen_mask_and_stale_handle_stays_rejected() -> Res<()> {
    let rls = worker::module_with_initial_gen(HANDLE_GEN_MASK - 2)?.render()?;
    let mut w = WorkerProc::spawn("retire", &rls)?;

    let mut seen: HashSet<i64> = HashSet::new();

    // Slot 0: open #1 -> gen = HANDLE_GEN_MASK - 1.
    let h0_prev = w.open_ok("retire.db", "rw")?;
    assert!((1..=HANDLE_MAX_SAFE).contains(&h0_prev));
    let (salt, g, slot) = unpack(h0_prev);
    assert!((1..=HANDLE_SALT_MASK).contains(&salt));
    assert_eq!(slot, 0);
    assert_eq!(g, HANDLE_GEN_MASK - 1);
    assert!(seen.insert(h0_prev));
    assert!(w.info(h0_prev)?.get("ok").is_some());
    assert_eq!(w.close(h0_prev)?.get("ok"), Some(&json!(true)));

    // Slot 0: open #2 -> gen = HANDLE_GEN_MASK (maximum valid generation, still <= 2^53 - 1).
    let h0_max = w.open_ok("retire.db", "ro")?;
    assert!((1..=HANDLE_MAX_SAFE).contains(&h0_max));
    let (s2, g2, slot2) = unpack(h0_max);
    assert_eq!(s2, salt);
    assert_eq!(slot2, 0);
    assert_eq!(g2, HANDLE_GEN_MASK);
    assert!(seen.insert(h0_max));
    assert!(w.info(h0_max)?.get("ok").is_some());
    assert_eq!(w.info(h0_prev)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    assert_eq!(w.close(h0_max)?.get("ok"), Some(&json!(true)));

    // Slot 0 is now retired: the next open must skip slot 0 and allocate slot 1.
    let h1_prev = w.open_ok("retire.db", "ro")?;
    assert!((1..=HANDLE_MAX_SAFE).contains(&h1_prev));
    let (_, g3, slot3) = unpack(h1_prev);
    assert_eq!(
        slot3, 1,
        "slot 0 must be retired after reaching HANDLE_GEN_MASK"
    );
    assert_eq!(g3, HANDLE_GEN_MASK - 1);
    assert!(seen.insert(h1_prev));
    assert!(w.info(h1_prev)?.get("ok").is_some());
    assert_eq!(w.info(h0_prev)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    assert_eq!(w.info(h0_max)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    assert_eq!(w.close(h1_prev)?.get("ok"), Some(&json!(true)));

    // Exhaust the remaining generation on slot 1, then both generations on slots 2..MAX_HANDLES.
    let remaining_opens = 1 + (MAX_HANDLES - 2) * 2;
    for _ in 0..remaining_opens {
        let h = w.open_ok("retire.db", "ro")?;
        assert!((1..=HANDLE_MAX_SAFE).contains(&h));
        let (_, _, sl) = unpack(h);
        assert_ne!(sl, 0, "retired slot 0 must never be reissued");
        assert!(seen.insert(h), "duplicate handle issued: {h}");
        assert_eq!(w.close(h)?.get("ok"), Some(&json!(true)));
    }

    // All 16 slots are now retired -> db.open returns MSG_TOO_MANY and every old handle is dead.
    assert_eq!(
        w.open("retire.db", "ro")?.get("err"),
        Some(&json!(MSG_TOO_MANY))
    );
    for stale in [h0_prev, h0_max, h1_prev] {
        assert_eq!(w.info(stale)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
        assert_eq!(w.close(stale)?.get("err"), Some(&json!(MSG_BAD_HANDLE)));
    }
    assert_eq!(w.ping()?.get("ok"), Some(&json!("pong")));
    Ok(())
}
