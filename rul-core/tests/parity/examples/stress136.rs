//! RS-V4 #136 G2 (QA harness, not product code): W `rustsale-rul-worker` processes on ONE WAL file,
//! mixed reads and writes, then `PRAGMA integrity_check` and row counts.
//! Gate: 0 busy/locked errors surfaced, 0 hangs (watchdog), integrity ok, every write visible.
//!
//!   RS_WORKER=/path/rustsale-rul-worker cargo run --release -p rsv4-parity-fixtures --example stress136 [W] [OPS] [LEADS] [CONVS]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::too_many_lines)]

use rusqlite::Connection;
use rustsale_core::commands::add_lead_with_currency_internal;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
}

struct Worker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    id: u64,
    line: String,
}

impl Worker {
    fn spawn(bin: &str, dir: &std::path::Path) -> Worker {
        let mut child = Command::new(bin)
            .current_dir(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn worker");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Worker {
            child,
            stdin,
            stdout,
            id: 0,
            line: String::new(),
        }
    }
    fn call(&mut self, op: &str, args: Value) -> Result<Value, String> {
        self.id += 1;
        let mut req =
            serde_json::to_string(&json!({"id": self.id, "op": op, "args": args})).unwrap();
        req.push('\n');
        self.stdin.write_all(req.as_bytes()).unwrap();
        self.stdin.flush().unwrap();
        self.line.clear();
        let n = self.stdout.read_line(&mut self.line).expect("read reply");
        if n == 0 {
            return Err("worker closed stdout (crashed?)".into());
        }
        let v: Value = serde_json::from_str(&self.line)
            .unwrap_or_else(|e| panic!("bad reply {e}: {}", self.line));
        if v.get("err").is_some() {
            return Err(self.line.trim_end().to_string());
        }
        Ok(v.get("ok").cloned().unwrap_or(Value::Null))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((p / 100.0) * (v.len() as f64 - 1.0)).round() as usize]
}

const OPS: [&str; 5] = [
    "leads.page",
    "conversations.inboxPage",
    "leads.get",
    "leads.update",
    "leads.create",
];

/// Seeds `leads` leads (v3 writer) and `convs` direct conversations, 10 messages each.
fn seed(conn: &mut Connection, leads: usize, convs: usize) {
    conn.execute_batch("BEGIN").unwrap();
    for i in 0..leads {
        add_lead_with_currency_internal(
            conn,
            format!("Khách hàng {i}"),
            format!("Công ty {}", i % 97),
            "new".into(),
            1_000_000.0,
            "Lan Anh".into(),
            format!("kh{i}@congty.vn"),
            format!("+84 90 {:03} {:03}", i % 1000, (i * 7) % 1000),
            None,
            None,
            Some("VND".into()),
        )
        .unwrap();
    }
    conn.execute_batch("COMMIT").unwrap();
    let tx = conn.transaction().unwrap();
    tx.execute_batch("INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES (1, 'zalo', 'z1', 'Zalo shop', 1, 'connected', 't', 't');").unwrap();
    {
        let mut ii = tx.prepare("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, created_at, updated_at) VALUES (?1, 'zalo', 1, 'zalo', ?2, ?3, 't', 't')").unwrap();
        let mut ic = tx.prepare("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, last_message_at, created_at, updated_at) VALUES (1, ?1, 'direct', ?2, ?2, 't')").unwrap();
        let mut ip = tx.prepare("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role) VALUES (?1, ?2, 'member')").unwrap();
        let mut im = tx.prepare("INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, ingested_at, status) VALUES (?1, ?2, 'inbound', 'text', ?3, ?4, ?5)").unwrap();
        for i in 0..convs {
            let lead = (i % 2 == 0).then_some((i % leads.max(1)) as i64 + 1);
            ii.execute(rusqlite::params![
                lead,
                format!("u{i}"),
                format!("Zalo {i}")
            ])
            .unwrap();
            let idn = tx.last_insert_rowid();
            let at = format!("2026-01-{:02}T{:02}:00:00.000Z", 1 + i % 28, i % 24);
            ic.execute(rusqlite::params![format!("t{i}"), at]).unwrap();
            let cid = tx.last_insert_rowid();
            ip.execute(rusqlite::params![cid, idn]).unwrap();
            for j in 0..10 {
                im.execute(rusqlite::params![
                    cid,
                    idn,
                    format!("tin {j} của khách {i}"),
                    at,
                    if j == 9 { "received" } else { "read" }
                ])
                .unwrap();
            }
        }
    }
    tx.commit().unwrap();
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let workers: usize = a.get(1).and_then(|s| s.parse().ok()).unwrap_or(16);
    let ops: usize = a.get(2).and_then(|s| s.parse().ok()).unwrap_or(500);
    let leads: usize = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(5_000);
    let convs: usize = a.get(4).and_then(|s| s.parse().ok()).unwrap_or(2_000);
    let bin = std::env::var("RS_WORKER").expect("RS_WORKER=/path/to/rustsale-rul-worker");
    let tmp = tempfile::TempDir::new().unwrap();
    let dir = tmp.path().join("data");
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("s.db");
    {
        let mut c = rustsale_core::db::init_db(db.to_str().unwrap()).unwrap();
        let t = Instant::now();
        seed(&mut c, leads, convs);
        c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        println!(
            "seed {leads} leads + {convs} conversations: {:.0} ms",
            t.elapsed().as_secs_f64() * 1e3
        );
    }
    // first open runs the v4 schema/back-fill once, before the stampede
    {
        let mut w = Worker::spawn(&bin, &dir);
        let h = w.call("db.open", json!({"path":"s.db"})).unwrap()["h"]
            .as_i64()
            .unwrap();
        let info = w.call("db.info", json!({"h":h})).unwrap();
        println!("db.info: {info}");
        let _ = w.call("db.close", json!({"h":h}));
    }
    let created = Arc::new(AtomicUsize::new(0));
    let updated_ids = Arc::new(std::sync::Mutex::new(Vec::<(i64, String)>::new()));
    let (tx, rx) = mpsc::channel::<(usize, Vec<Vec<f64>>, Vec<String>)>();
    let start = Arc::new(std::sync::Barrier::new(workers));
    let wall = Instant::now();
    for wi in 0..workers {
        let (bin, dir, tx, created, updated_ids, start) = (
            bin.clone(),
            dir.clone(),
            tx.clone(),
            created.clone(),
            updated_ids.clone(),
            start.clone(),
        );
        std::thread::spawn(move || {
            let mut w = Worker::spawn(&bin, &dir);
            let mut errs = Vec::new();
            let h = match w.call("db.open", json!({"path":"s.db"})) {
                Ok(v) => v["h"].as_i64().unwrap(),
                Err(e) => {
                    errs.push(format!("db.open: {e}"));
                    let _ = tx.send((wi, vec![Vec::new(); OPS.len()], errs));
                    return;
                }
            };
            let mut lat = vec![Vec::new(); OPS.len()];
            let mut r = Rng(1000 + wi as u64);
            start.wait();
            for i in 0..ops {
                let roll = r.next() % 100;
                let k = match roll {
                    0..=39 => 0,
                    40..=59 => 1,
                    60..=74 => 2,
                    75..=89 => 3,
                    _ => 4,
                };
                let id = (r.next() % leads as u64) as i64 + 1;
                let args = match k {
                    0 => {
                        json!({"h":h,"query":{"sort":"lastActivity","descending":true,"search": if i % 4 == 0 { Value::from("khách hàng 1") } else { Value::Null }},"limit":50})
                    }
                    1 => json!({"h":h,"offset":0,"limit":250}),
                    2 => json!({"h":h,"id":id}),
                    3 => {
                        let about = format!("w{wi}-{i}");
                        json!({"h":h,"id":id,"name":format!("Khách hàng {}", id - 1),"company":"Công ty X","status":"contacted","value":2_000_000.0,"owner":"Minh Tú","email":format!("kh{}@congty.vn", id - 1),"phone":"+84 90 000 000","about":about,"address":null,"currency":"VND"})
                    }
                    _ => {
                        json!({"h":h,"name":format!("Mới w{wi} {i}"),"company":"Công ty Y","status":"new","value":0.0,"owner":"Thu Hà","email":format!("new{wi}-{i}@x.vn"),"phone":"","about":null,"address":null,"currency":"VND"})
                    }
                };
                let t = Instant::now();
                match w.call(OPS[k], args.clone()) {
                    Ok(_) => {
                        lat[k].push(t.elapsed().as_secs_f64() * 1e3);
                        if k == 4 {
                            created.fetch_add(1, Ordering::Relaxed);
                        }
                        if k == 3 {
                            updated_ids
                                .lock()
                                .unwrap()
                                .push((id, args["about"].as_str().unwrap().to_string()));
                        }
                    }
                    Err(e) => errs.push(format!("{}: {e}", OPS[k])),
                }
            }
            let _ = w.call("db.close", json!({"h":h}));
            let _ = tx.send((wi, lat, errs));
        });
    }
    drop(tx);
    let mut all = vec![Vec::new(); OPS.len()];
    let mut errors: Vec<String> = Vec::new();
    let mut done = 0;
    let deadline = Instant::now() + Duration::from_secs(600);
    while done < workers {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok((_wi, lat, errs)) => {
                for (k, v) in lat.into_iter().enumerate() {
                    all[k].extend(v);
                }
                errors.extend(errs);
                done += 1;
            }
            Err(_) => {
                println!(
                    "FAIL: watchdog, {done}/{workers} workers finished in 600 s (hang/deadlock)"
                );
                std::process::exit(1);
            }
        }
    }
    let wall_s = wall.elapsed().as_secs_f64();
    let total: usize = all.iter().map(Vec::len).sum();
    println!("\n{workers} worker processes x {ops} ops on one WAL file: {total} ok in {wall_s:.1} s = {:.0} ops/s", total as f64 / wall_s);
    println!("\n| op | n | p50 ms | p95 ms | p99 ms | max ms |\n|---|---:|---:|---:|---:|---:|");
    let mut merged = Vec::new();
    for (k, v) in all.iter_mut().enumerate() {
        merged.extend(v.iter().copied());
        let max = v.iter().copied().fold(0.0, f64::max);
        println!(
            "| {} | {} | {:.2} | {:.2} | {:.2} | {:.2} |",
            OPS[k],
            v.len(),
            pct(v, 50.0),
            pct(v, 95.0),
            pct(v, 99.0),
            max
        );
    }
    let max = merged.iter().copied().fold(0.0, f64::max);
    println!(
        "| **all mixed** | {} | {:.2} | {:.2} | {:.2} | {:.2} |",
        merged.len(),
        pct(&mut merged, 50.0),
        pct(&mut merged, 95.0),
        pct(&mut merged, 99.0),
        max
    );
    let busy = errors
        .iter()
        .filter(|e| {
            let l = e.to_lowercase();
            l.contains("busy") || l.contains("locked")
        })
        .count();
    println!("\nerrors: {} (busy/locked: {busy})", errors.len());
    for e in errors.iter().take(10) {
        println!("  {e}");
    }
    // integrity + every write visible
    let c = Connection::open(&db).unwrap();
    let ic: String = c
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    let n_leads: i64 = c
        .query_row("SELECT COUNT(*) FROM leads", [], |r| r.get(0))
        .unwrap();
    let want = (leads + created.load(Ordering::Relaxed)) as i64;
    // the last update of each id wins; check that some writer's value is there for every updated id
    let ups = updated_ids.lock().unwrap();
    let mut by_id: std::collections::HashMap<i64, Vec<&str>> = std::collections::HashMap::new();
    for (id, about) in ups.iter() {
        by_id.entry(*id).or_default().push(about);
    }
    let mut lost = 0;
    for (id, abouts) in &by_id {
        let got: Option<String> = c
            .query_row("SELECT about FROM leads WHERE id = ?1", [id], |r| r.get(0))
            .unwrap();
        if !got.as_deref().is_some_and(|g| abouts.contains(&g)) {
            lost += 1;
        }
    }
    println!(
        "integrity_check: {ic}; leads {n_leads} (expected {want}); updated ids {} with a written value missing: {lost}",
        by_id.len()
    );
    let pass = errors.is_empty() && ic == "ok" && n_leads == want && lost == 0;
    println!("\nG2 stress gate: {}", if pass { "PASS" } else { "FAIL" });
    if !pass {
        std::process::exit(1);
    }
}
