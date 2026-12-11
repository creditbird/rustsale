//! RS-V4 #221 PERF-1, first round (QA harness, not product code).
//! Same deterministic dataset of N leads, measured two ways:
//!   v3: `rustsale-core` functions called in process on a `rusqlite::Connection`;
//!   v4: `rustsale-rul-worker` child process, one NDJSON request/reply per call over stdio.
//! Ops that exist on the worker today (#152 leads.*): list first page, search page, get one, save (update), create.
//! Conversation ops (W2) and the app cold start are not on the worker yet.
//!
//!   RS_WORKER=/path/rustsale-rul-worker cargo run --release -p rsv4-parity-fixtures --example perf221 [N] [ITERS]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::too_many_lines)]

use rusqlite::Connection;
use rustsale_core::commands::{
    add_lead_with_currency_internal, get_lead_details_internal, update_lead_with_currency_internal,
};
use rustsale_core::paging::leads::{get_leads_page_internal, LeadQuery, LeadSort};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

const SURNAMES: &[&str] = &[
    "Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Huỳnh", "Phan", "Vũ", "Võ", "Đặng", "Bùi", "Đỗ",
    "Hồ", "Ngô", "Dương",
];
const MIDDLES: &[&str] = &[
    "Văn", "Thị", "Minh", "Ngọc", "Thanh", "Hữu", "Đức", "Quốc", "Thu", "Gia",
];
const GIVEN: &[&str] = &[
    "An", "Bình", "Châu", "Dũng", "Hà", "Hải", "Hùng", "Lan", "Linh", "Mai", "Nam", "Phúc", "Quân",
    "Sơn", "Trang", "Tuấn", "Vy", "Yến", "Khoa", "Nhung",
];
const COMPANY: &[&str] = &[
    "Ánh Dương",
    "Hưng Thịnh",
    "Phú Gia",
    "Thành Công",
    "Đại Việt",
    "Sao Mai",
    "Hoà Bình",
    "Tân Phát",
    "Kim Long",
    "Minh Khang",
    "Bảo An",
    "Vạn Lộc",
];
const OWNERS: &[&str] = &[
    "Lan Anh",
    "Minh Tú",
    "Quốc Bảo",
    "Thu Hà",
    "Đức Huy",
    "Ngọc Ánh",
    "Hoàng Nam",
    "Bích Ngọc",
];
const STATUS: &[&str] = &["new", "contacted", "qualified", "proposal", "won", "lost"];
const SEARCH: &[&str] = &[
    "nguyễn",
    "trần thị",
    "hưng thịnh",
    "0912",
    "@gmail",
    "linh",
    "phú gia",
    "minh tú",
    "đặng văn",
    "yến",
    "84 90",
    "sao mai",
    "khoa",
    "zzz-none",
    "bảo an",
    "lê",
];

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
    fn pick<'a>(&mut self, xs: &[&'a str]) -> &'a str {
        xs[(self.next() as usize) % xs.len()]
    }
}

#[derive(Clone)]
struct Row {
    name: String,
    company: String,
    status: String,
    value: f64,
    owner: String,
    email: String,
    phone: String,
    about: Option<String>,
    address: Option<String>,
    currency: Option<String>,
}

fn dataset(n: usize) -> Vec<Row> {
    let mut r = Rng(221);
    (0..n)
        .map(|i| {
            let name = format!("{} {} {}", r.pick(SURNAMES), r.pick(MIDDLES), r.pick(GIVEN));
            let company = format!("Công ty TNHH {} {}", r.pick(COMPANY), i % 97);
            let dom = if r.next() % 3 == 0 {
                "gmail.com"
            } else {
                "congty.vn"
            };
            Row {
                email: format!("kh{i}@{dom}"),
                phone: format!(
                    "+84 9{:02} {:03} {:03}",
                    r.next() % 100,
                    r.next() % 1000,
                    r.next() % 1000
                ),
                status: r.pick(STATUS).to_string(),
                value: ((r.next() % 500) * 1_000_000) as f64,
                owner: r.pick(OWNERS).to_string(),
                about: Some(format!("Khách {i} hỏi gói quản lý bán hàng đa kênh")),
                address: Some(format!(
                    "Số {} đường {}, Quận {}",
                    i % 300,
                    r.pick(SURNAMES),
                    i % 12 + 1
                )),
                currency: Some(if i % 10 == 0 { "USD" } else { "VND" }.to_string()),
                name,
                company,
            }
        })
        .collect()
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let idx = ((p / 100.0) * (v.len() as f64 - 1.0)).round() as usize;
    v[idx]
}

struct Stat {
    side: &'static str,
    op: &'static str,
    p50: f64,
    p99: f64,
    max: f64,
    n: usize,
}

fn stat(side: &'static str, op: &'static str, mut v: Vec<f64>) -> Stat {
    let n = v.len();
    let p50 = pct(&mut v, 50.0);
    let p99 = pct(&mut v, 99.0);
    let max = v.iter().cloned().fold(0.0, f64::max);
    Stat {
        side,
        op,
        p50,
        p99,
        max,
        n,
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

// ---------- v4 worker client ----------
struct Worker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    id: u64,
    line: String,
    pub bytes_in: usize,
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
            bytes_in: 0,
        }
    }
    fn call(&mut self, op: &str, args: Value) -> Value {
        self.id += 1;
        let mut req =
            serde_json::to_string(&json!({"id": self.id, "op": op, "args": args})).unwrap();
        req.push('\n');
        self.stdin.write_all(req.as_bytes()).unwrap();
        self.stdin.flush().unwrap();
        self.line.clear();
        self.stdout.read_line(&mut self.line).expect("read reply");
        self.bytes_in = self.line.len();
        let v: Value = serde_json::from_str(&self.line)
            .unwrap_or_else(|e| panic!("bad reply {e}: {}", self.line));
        if let Some(e) = v.get("err") {
            panic!("{op}: worker err {e} ({})", self.line.trim_end());
        }
        v.get("ok").cloned().unwrap_or(Value::Null)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(10_000);
    let iters: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(1_000);
    let worker_bin = std::env::var("RS_WORKER").expect("RS_WORKER=/path/to/rustsale-rul-worker");
    let rows = dataset(n);
    let tmp = tempfile::TempDir::new().unwrap();
    let v3_path = tmp.path().join("v3.db");
    let v4_dir = tmp.path().join("v4data");
    std::fs::create_dir_all(&v4_dir).unwrap();
    let mut out: Vec<Stat> = Vec::new();
    let page_limit: u32 = 50;
    let q_list = LeadQuery {
        sort: LeadSort::LastActivity,
        descending: true,
        ..LeadQuery::default()
    };

    // ---------------- v3 in process ----------------
    let t = Instant::now();
    let mut conn: Connection = rustsale_core::db::init_db(v3_path.to_str().unwrap()).unwrap();
    let v3_init_ms = ms(t.elapsed());
    let t = Instant::now();
    conn.execute_batch("BEGIN").unwrap();
    for r in &rows {
        let r = r.clone();
        add_lead_with_currency_internal(
            &mut conn, r.name, r.company, r.status, r.value, r.owner, r.email, r.phone, r.about,
            r.address, r.currency,
        )
        .unwrap();
    }
    conn.execute_batch("COMMIT").unwrap();
    println!("v3 seed {n} leads in one tx: {:.0} ms", ms(t.elapsed()));

    let mut rng = Rng(7);
    let warm = 50;
    // list first page
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let p = get_leads_page_internal(&conn, &q_list, None, page_limit).unwrap();
        let d = ms(t.elapsed());
        assert_eq!(p.items.len(), page_limit as usize);
        if i >= warm {
            v.push(d);
        }
    }
    out.push(stat("v3", "list (leads.page 50, first page)", v));
    // list next page (cursor)
    let first = get_leads_page_internal(&conn, &q_list, None, page_limit).unwrap();
    let cur = first.next_cursor.clone().unwrap();
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let _ = get_leads_page_internal(&conn, &q_list, Some(&cur), page_limit).unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "list page 2 (cursor)", v));
    // search
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let q = LeadQuery {
            search: Some(SEARCH[i % SEARCH.len()].to_string()),
            ..q_list.clone()
        };
        let t = Instant::now();
        let _ = get_leads_page_internal(&conn, &q, None, page_limit).unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "search (leads.page search, 50)", v));
    // get one
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = (rng.next() % n as u64) as i32 + 1;
        let t = Instant::now();
        let _ = get_lead_details_internal(&conn, id).unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "open one lead (leads.get)", v));
    // save (update)
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = (rng.next() % n as u64) as i32 + 1;
        let mut r = rows[(id - 1) as usize].clone();
        r.about = Some(format!("cập nhật {i}"));
        let t = Instant::now();
        update_lead_with_currency_internal(
            &conn, id, r.name, r.company, r.status, r.value, r.owner, r.email, r.phone, r.about,
            r.address, r.currency,
        )
        .unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "save lead (leads.update)", v));
    // create
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let r = rows[i % n].clone();
        let t = Instant::now();
        add_lead_with_currency_internal(
            &mut conn, r.name, r.company, r.status, r.value, r.owner, r.email, r.phone, r.about,
            r.address, r.currency,
        )
        .unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "new lead (leads.create)", v));
    drop(conn);
    // v3 cold core path: open existing file + first page
    let mut v = Vec::new();
    for _ in 0..20 {
        let t = Instant::now();
        let c = rustsale_core::db::init_db(v3_path.to_str().unwrap()).unwrap();
        let _ = get_leads_page_internal(&c, &q_list, None, page_limit).unwrap();
        v.push(ms(t.elapsed()));
    }
    let v3_cold = stat("v3", "cold core: init_db(existing) + first page", v);

    // ---------------- v4 worker ----------------
    let mut w = Worker::spawn(&worker_bin, &v4_dir);
    let t = Instant::now();
    let h = w.call("db.open", json!({"path": "v4.db"}))["h"]
        .as_i64()
        .unwrap();
    println!(
        "v4 db.open (new file, schema create): {:.1} ms (v3 init_db new file {:.1} ms)",
        ms(t.elapsed()),
        v3_init_ms
    );
    let t = Instant::now();
    // seed with the same rows, pipelined 256 at a time (writes are in request order)
    for chunk in rows.chunks(256) {
        let mut buf = String::new();
        for r in chunk {
            w.id += 1;
            buf.push_str(&serde_json::to_string(&json!({"id": w.id, "op":"leads.create","args":{"h":h,"name":r.name,"company":r.company,"status":r.status,"value":r.value,"owner":r.owner,"email":r.email,"phone":r.phone,"about":r.about,"address":r.address,"currency":r.currency}})).unwrap());
            buf.push('\n');
        }
        w.stdin.write_all(buf.as_bytes()).unwrap();
        w.stdin.flush().unwrap();
        for _ in chunk {
            w.line.clear();
            w.stdout.read_line(&mut w.line).unwrap();
            assert!(w.line.contains("\"ok\""), "seed: {}", w.line);
        }
    }
    println!(
        "v4 seed {n} leads (autocommit, pipelined 256): {:.0} ms",
        ms(t.elapsed())
    );
    let ql = serde_json::to_value(&q_list).unwrap();
    let mut reply_bytes = 0usize;
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let p = w.call("leads.page", json!({"h":h,"query":ql,"limit":page_limit}));
        let d = ms(t.elapsed());
        assert_eq!(
            p["items"].as_array().map(Vec::len),
            Some(page_limit as usize)
        );
        reply_bytes = w.bytes_in;
        if i >= warm {
            v.push(d);
        }
    }
    out.push(stat("v4", "list (leads.page 50, first page)", v));
    println!("v4 list reply line: {reply_bytes} B");
    let first = w.call("leads.page", json!({"h":h,"query":ql,"limit":page_limit}));
    let cur = first["nextCursor"].as_str().unwrap().to_string();
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let _ = w.call(
            "leads.page",
            json!({"h":h,"query":ql,"limit":page_limit,"cursor":cur}),
        );
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v4", "list page 2 (cursor)", v));
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let q = LeadQuery {
            search: Some(SEARCH[i % SEARCH.len()].to_string()),
            ..q_list.clone()
        };
        let qv = serde_json::to_value(&q).unwrap();
        let t = Instant::now();
        let _ = w.call("leads.page", json!({"h":h,"query":qv,"limit":page_limit}));
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v4", "search (leads.page search, 50)", v));
    let mut rng = Rng(7);
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = (rng.next() % n as u64) as i64 + 1;
        let t = Instant::now();
        let _ = w.call("leads.get", json!({"h":h,"id":id}));
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v4", "open one lead (leads.get)", v));
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = (rng.next() % n as u64) as usize + 1;
        let r = &rows[id - 1];
        let about = format!("cập nhật {i}");
        let t = Instant::now();
        let _ = w.call("leads.update", json!({"h":h,"id":id,"name":r.name,"company":r.company,"status":r.status,"value":r.value,"owner":r.owner,"email":r.email,"phone":r.phone,"about":about,"address":r.address,"currency":r.currency}));
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v4", "save lead (leads.update)", v));
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let r = &rows[i % n];
        let t = Instant::now();
        let _ = w.call("leads.create", json!({"h":h,"name":r.name,"company":r.company,"status":r.status,"value":r.value,"owner":r.owner,"email":r.email,"phone":r.phone,"about":r.about,"address":r.address,"currency":r.currency}));
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v4", "new lead (leads.create)", v));
    let _ = w.call("db.close", json!({"h":h}));
    drop(w);
    // v4 cold core path: spawn worker + db.open(existing) + first page
    let mut v = Vec::new();
    for _ in 0..20 {
        let t = Instant::now();
        let mut w = Worker::spawn(&worker_bin, &v4_dir);
        let h = w.call("db.open", json!({"path":"v4.db"}))["h"]
            .as_i64()
            .unwrap();
        let _ = w.call("leads.page", json!({"h":h,"query":ql,"limit":page_limit}));
        v.push(ms(t.elapsed()));
    }
    let v4_cold = stat("v4", "cold core: spawn + db.open(existing) + first page", v);

    // same answers? compare one search page by ids
    println!("\n| side | op | n | p50 ms | p99 ms | max ms | p99 < 50 ms |");
    println!("|---|---|---:|---:|---:|---:|---|");
    for s in out.iter().chain([&v3_cold, &v4_cold]) {
        println!(
            "| {} | {} | {} | {:.3} | {:.3} | {:.3} | {} |",
            s.side,
            s.op,
            s.n,
            s.p50,
            s.p99,
            s.max,
            if s.p99 < 50.0 { "PASS" } else { "FAIL" }
        );
    }
    println!(
        "\ncold core delta v4 - v3 (p50): {:+.1} ms (gate: <= +300 ms on the full app)",
        v4_cold.p50 - v3_cold.p50
    );
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    println!(
        "dataset: {n} leads, {iters} timed iterations per op after {warm} warm-up, cpus={cores}"
    );
}
