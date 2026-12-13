//! RS-V4 #221 PERF-1, first round (QA harness, not product code).
//! Same deterministic dataset of N leads, measured two ways:
//!   v3: `rustsale-core` functions called in process on a `rusqlite::Connection`;
//!   v4: `rustsale-rul-worker` child process, one NDJSON request/reply per call over stdio.
//! Leads (#152): list first page, cursor page, search page, get one, save (update), create.
//! W2 conversations (#172/#173) on a seeded inbox of CONVS conversations (~20 messages each, one
//! 2,000-message thread): inbox first page, inbox search, open one conversation (timeline first page).
//! v4 inbox = what `app/stores/convWorker.ts` does: `conversations.inboxPage` slices of 250 until a short
//! slice, then `page_inbox` (here the Rust `page_inbox` on the deserialized rows stands in for the TSX
//! `pageInbox`, so the TSX/JS cost is not included).
//! Cold start = core path only (spawn worker + db.open + first screen), not the GUI process.
//!
//!   RS_WORKER=/path/rustsale-rul-worker cargo run --release -p rsv4-parity-fixtures --example perf221 [N] [ITERS] [CONVS]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::too_many_lines)]

use rusqlite::Connection;
use rustsale_core::commands::{
    add_lead_with_currency_internal, get_lead_details_internal, update_lead_with_currency_internal,
};
use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_core::conversation::types::InboxItem;
use rustsale_core::paging::inbox::{page_inbox, InboxQuery};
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
    /// One request; `Err(reply line)` on a worker error.
    fn try_call(&mut self, op: &str, args: Value) -> Result<Value, String> {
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
        if v.get("err").is_some() {
            return Err(self.line.trim_end().to_string());
        }
        Ok(v.get("ok").cloned().unwrap_or(Value::Null))
    }
    /// Rows `offset..offset+size` of the inbox, halving a slice over the reply cap (-102), as convWorker.ts.
    fn inbox_slice(
        &mut self,
        h: i64,
        offset: usize,
        size: usize,
        st: &mut InboxCost,
    ) -> Vec<Value> {
        st.calls += 1;
        match self.try_call(
            "conversations.inboxPage",
            json!({"h":h,"offset":offset,"limit":size}),
        ) {
            Ok(v) => {
                st.bytes += self.bytes_in;
                v.as_array().cloned().unwrap_or_default()
            }
            Err(e) if e.contains("-102") && size > 1 => {
                st.halvings += 1;
                let half = size.div_ceil(2);
                let mut first = self.inbox_slice(h, offset, half, st);
                if first.len() < half {
                    return first;
                }
                first.extend(self.inbox_slice(h, offset + half, size - half, st));
                first
            }
            Err(e) => panic!("conversations.inboxPage: {e}"),
        }
    }
    /// Every inbox row (slices of 250 until a short one), then one page like `Conversations.inboxPage`.
    fn inbox_page(
        &mut self,
        h: i64,
        q: &InboxQuery,
        st: &mut InboxCost,
    ) -> rustsale_core::paging::Page<InboxItem> {
        let mut rows: Vec<InboxItem> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for slice in 0..12 {
            let got = self.inbox_slice(h, slice * 250, 250, st);
            let short = got.len() < 250;
            for r in got {
                let it: InboxItem = serde_json::from_value(r).expect("InboxItem from worker");
                if seen.insert(it.key.clone()) {
                    rows.push(it);
                }
            }
            if short {
                st.rows = rows.len();
                return page_inbox(rows, q, None, 50).expect("page_inbox");
            }
        }
        panic!("more than 3000 inbox rows");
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

#[derive(Default)]
struct InboxCost {
    calls: usize,
    bytes: usize,
    halvings: usize,
    rows: usize,
}

const CONV_SEARCH: &[&str] = &[
    "nguyễn",
    "linh",
    "khách",
    "nhóm",
    "trần thị",
    "zzz-none",
    "mai",
    "hưng",
];

/// Seeds `convs` conversations into a v3 database that already holds leads 1..=n_leads.
/// 70% direct/e-mail linked to a lead, 20% direct with an unknown sender, 10% groups (6 members).
/// 1 + rng%39 messages each (mean ~20), conversation 1 (linked) has 2,000.
/// Returns (conversation ids, id of the long thread, message count).
fn seed_conversations(
    conn: &mut Connection,
    n_leads: usize,
    convs: usize,
) -> (Vec<i64>, i64, usize) {
    let mut r = Rng(173);
    let t0 = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z").unwrap();
    let ts = |secs: i64| {
        (t0 + chrono::Duration::seconds(secs))
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string()
    };
    let tx = conn.transaction().unwrap();
    tx.execute_batch(
        "INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, enabled, connection_status, created_at, updated_at) VALUES
           (1, 'zalo', 'z1', 'Zalo shop', 1, 'connected', 't', 't'),
           (2, 'whatsapp', 'w1', 'WA hỗ trợ', 1, 'connected', 't', 't'),
           (3, 'email', 'e1', 'Hộp thư', 1, 'connected', 't', 't');",
    )
    .unwrap();
    let names: Vec<(i64, String)> = {
        let mut st = tx
            .prepare("SELECT id, name FROM leads ORDER BY id")
            .unwrap();
        st.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let mut ids = Vec::with_capacity(convs);
    let mut direct_idents: Vec<i64> = Vec::new();
    let mut nmsg = 0usize;
    let linked = convs * 7 / 10;
    let unknown = convs * 2 / 10;
    {
        let mut ins_ident = tx.prepare("INSERT INTO channel_identities (lead_id, channel, channel_account_id, identity_namespace, external_id, display_name, avatar_url, link_source, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 't', 't')").unwrap();
        let mut ins_conv = tx.prepare("INSERT INTO channel_conversations (channel_account_id, external_thread_id, kind, title, avatar_url, last_message_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, 't')").unwrap();
        let mut ins_part = tx.prepare("INSERT INTO conversation_participants (conversation_id, identity_id, participant_role, left_at) VALUES (?1, ?2, ?3, NULL)").unwrap();
        let mut ins_msg = tx.prepare("INSERT INTO messages (conversation_id, sender_identity_id, direction, content_type, text_content, provider_timestamp, ingested_at, status) VALUES (?1, ?2, ?3, 'text', ?4, ?5, ?5, ?6)").unwrap();
        for i in 0..convs {
            let base = (i as i64) * 600;
            let count = if i == 0 {
                2000
            } else {
                1 + (r.next() % 39) as usize
            };
            let last_at = ts(base + (count as i64) * 7);
            let (acct, chan, ns, kind) = if i < linked + unknown {
                match i % 10 {
                    0 if i < linked => (3, "email", "email", "email_thread"),
                    1..=3 => (2, "whatsapp", "wa", "direct"),
                    _ => (1, "zalo", "zalo", "direct"),
                }
            } else {
                (1, "zalo", "zalo", "group")
            };
            let title: Option<String> = (kind == "group").then(|| format!("Nhóm khách sỉ {i}"));
            ins_conv
                .execute(rusqlite::params![
                    acct,
                    format!("t{i}"),
                    kind,
                    title,
                    last_at,
                    ts(base)
                ])
                .unwrap();
            let cid = tx.last_insert_rowid();
            ids.push(cid);
            let mut members: Vec<i64> = Vec::new();
            if kind == "group" {
                for k in 0..6 {
                    let idn = direct_idents[(r.next() as usize) % direct_idents.len()];
                    if !members.contains(&idn) {
                        ins_part
                            .execute(rusqlite::params![
                                cid,
                                idn,
                                if k == 0 { "owner" } else { "member" }
                            ])
                            .unwrap();
                        members.push(idn);
                    }
                }
            } else {
                let (lead, dname, src) = if i < linked {
                    let (lid, nm) = &names[i % names.len()];
                    (Some(*lid), nm.clone(), "manual")
                } else {
                    (
                        None,
                        format!("Khách {} {}", r.pick(SURNAMES), r.pick(GIVEN)),
                        "unlinked",
                    )
                };
                let ext = if chan == "email" {
                    format!("kh{i}@mail.vn")
                } else {
                    format!("u{i}")
                };
                ins_ident
                    .execute(rusqlite::params![
                        lead,
                        chan,
                        acct,
                        ns,
                        ext,
                        dname,
                        format!("https://cdn.example/av/{i}.jpg"),
                        src
                    ])
                    .unwrap();
                let idn = tx.last_insert_rowid();
                ins_part
                    .execute(rusqlite::params![cid, idn, "member"])
                    .unwrap();
                members.push(idn);
                direct_idents.push(idn);
            }
            for j in 0..count {
                let inbound = j % 3 != 1;
                let sender = inbound.then(|| members[j % members.len()]);
                let status = if !inbound {
                    "sent"
                } else if j + 2 >= count {
                    "received"
                } else {
                    "read"
                };
                let text = format!(
                    "{} {j}: anh/chị cho em hỏi giá gói {} tháng này ạ",
                    if inbound { "Khách" } else { "Shop" },
                    r.pick(COMPANY)
                );
                ins_msg
                    .execute(rusqlite::params![
                        cid,
                        sender,
                        if inbound { "inbound" } else { "outbound" },
                        text,
                        ts(base + (j as i64 + 1) * 7),
                        status
                    ])
                    .unwrap();
                nmsg += 1;
            }
        }
    }
    tx.commit().unwrap();
    (ids.clone(), ids[0], nmsg)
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
    let convs: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(10_000);
    let inbox_iters: usize = args
        .get(4)
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| iters.min(20));
    let inbox_warm: usize = 3;
    let cold_inbox_iters: usize = 10;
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
    // ---- W2 conversations, v3 ----
    let t = Instant::now();
    let (conv_ids, long_id, nmsg) = seed_conversations(&mut conn, n, convs);
    println!(
        "v3 seed {convs} conversations, {nmsg} messages in one tx: {:.0} ms",
        ms(t.elapsed())
    );
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    drop(conn);
    let conv_path = v4_dir.join("conv.db");
    std::fs::copy(&v3_path, &conv_path).unwrap();
    let ci = inbox_iters;
    let repo = ConversationRepository::new(v3_path.to_str().unwrap().to_string());
    let q0 = InboxQuery::default();
    let v3_first = page_inbox(repo.list_inbox().unwrap(), &q0, None, 50).unwrap();
    let v3_rows = repo.list_inbox().unwrap().len();
    let mut v = Vec::new();
    for i in 0..ci + inbox_warm {
        let t = Instant::now();
        let p = page_inbox(repo.list_inbox().unwrap(), &q0, None, 50).unwrap();
        let d = ms(t.elapsed());
        assert_eq!(p.items.len(), 50);
        if i >= inbox_warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v3",
        "inbox first page (list_inbox + page_inbox 50)",
        v,
    ));
    let mut v = Vec::new();
    for i in 0..ci + inbox_warm {
        let q = InboxQuery {
            search: Some(CONV_SEARCH[i % CONV_SEARCH.len()].to_string()),
            ..InboxQuery::default()
        };
        let t = Instant::now();
        let _ = page_inbox(repo.list_inbox().unwrap(), &q, None, 50).unwrap();
        if i >= inbox_warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat(
        "v3",
        "inbox search (list_inbox + page_inbox search)",
        v,
    ));
    let mut crng = Rng(11);
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = conv_ids[(crng.next() as usize) % conv_ids.len()];
        let t = Instant::now();
        let _ = repo.get_conversation_timeline(id, None, 50).unwrap();
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat("v3", "open conversation (timeline 50, random)", v));
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let p = repo.get_conversation_timeline(long_id, None, 50).unwrap();
        let d = ms(t.elapsed());
        assert_eq!(p.items.len(), 50);
        if i >= warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v3",
        "open conversation (timeline 50, 2k-msg thread)",
        v,
    ));
    let v3_long = repo.get_conversation_timeline(long_id, None, 50).unwrap();
    let mut v = Vec::new();
    for _ in 0..cold_inbox_iters {
        let t = Instant::now();
        let _c = rustsale_core::db::init_db(v3_path.to_str().unwrap()).unwrap();
        let _ = page_inbox(repo.list_inbox().unwrap(), &q0, None, 50).unwrap();
        v.push(ms(t.elapsed()));
    }
    let v3_cold_inbox = stat("v3", "cold core: init_db(existing) + inbox first page", v);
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
    // ---- W2 conversations, v4 (copy of the seeded v3 file) ----
    let t = Instant::now();
    let hc = w.call("db.open", json!({"path": "conv.db"}))["h"]
        .as_i64()
        .unwrap();
    println!(
        "v4 db.open on the v3 file (first open, schema/back-fill): {:.1} ms",
        ms(t.elapsed())
    );
    let mut cost = InboxCost::default();
    let v4_first = w.inbox_page(hc, &q0, &mut cost);
    let first_keys = |p: &rustsale_core::paging::Page<InboxItem>| {
        p.items.iter().map(|i| i.key.clone()).collect::<Vec<_>>()
    };
    println!(
        "inbox: v3 list_inbox rows {v3_rows}, v4 rows {} in {} worker calls, {} reply bytes, {} halvings (per inbox read)",
        cost.rows, cost.calls, cost.bytes, cost.halvings
    );
    println!(
        "parity inbox first page keys: {}; items equal: {}",
        if first_keys(&v3_first) == first_keys(&v4_first) {
            "SAME"
        } else {
            "DIFFERENT"
        },
        v3_first.items == v4_first.items
    );
    // B2 single-call default first inbox page (`conversations.inboxTop`, #291/#299/#316)
    let v4_top_val = w.call("conversations.inboxTop", json!({"h": hc, "limit": 50}));
    let v4_top_bytes = w.bytes_in;
    let v4_top_total = v4_top_val["total"].as_u64().unwrap_or(0) as usize;
    let v4_top_items: Vec<InboxItem> =
        serde_json::from_value(v4_top_val["items"].clone()).expect("InboxItem[] from inboxTop");
    let v4_top_keys: Vec<String> = v4_top_items.iter().map(|i| i.key.clone()).collect();
    println!(
        "inboxTop(50): 1 worker call, {v4_top_bytes} reply bytes, total={v4_top_total} (vs {} calls / {} B for 7x inboxPage slices)",
        cost.calls, cost.bytes
    );
    println!(
        "parity inboxTop(50) vs v3 first page: keys {}; items equal: {}; total equal: {}",
        if first_keys(&v3_first) == v4_top_keys {
            "SAME"
        } else {
            "DIFFERENT"
        },
        v3_first.items == v4_top_items,
        v3_rows == v4_top_total
    );
    let top_iters = 200usize;
    let top_warm = 20usize;
    let mut v = Vec::new();
    for i in 0..top_iters + top_warm {
        let t = Instant::now();
        let p = w.call("conversations.inboxTop", json!({"h": hc, "limit": 50}));
        let d = ms(t.elapsed());
        assert_eq!(p["items"].as_array().map(Vec::len), Some(50));
        if i >= top_warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v4",
        "inbox first page (conversations.inboxTop 50, 1 call)",
        v,
    ));
    let slice_iters = 100usize;
    let slice_warm = 10usize;
    let mut v = Vec::new();
    for i in 0..slice_iters + slice_warm {
        let t = Instant::now();
        let p = w.call(
            "conversations.inboxPage",
            json!({"h": hc, "offset": 0, "limit": 250}),
        );
        let d = ms(t.elapsed());
        assert_eq!(p.as_array().map(Vec::len), Some(250));
        if i >= slice_warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v4",
        "inbox single slice (conversations.inboxPage 250, 1 call)",
        v,
    ));
    let mut v = Vec::new();
    for i in 0..ci + inbox_warm {
        let mut c = InboxCost::default();
        let t = Instant::now();
        let p = w.inbox_page(hc, &q0, &mut c);
        let d = ms(t.elapsed());
        assert_eq!(p.items.len(), 50);
        if i >= inbox_warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v4",
        "inbox full scan (7x inboxPage slices + page_inbox 50)",
        v,
    ));
    let mut v = Vec::new();
    for i in 0..ci + inbox_warm {
        let q = InboxQuery {
            search: Some(CONV_SEARCH[i % CONV_SEARCH.len()].to_string()),
            ..InboxQuery::default()
        };
        let mut c = InboxCost::default();
        let t = Instant::now();
        let _ = w.inbox_page(hc, &q, &mut c);
        if i >= inbox_warm {
            v.push(ms(t.elapsed()));
        }
    }
    out.push(stat(
        "v4",
        "inbox search (inboxPage slices + page_inbox search)",
        v,
    ));
    let mut crng = Rng(11);
    let mut tl_bytes = 0usize;
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let id = conv_ids[(crng.next() as usize) % conv_ids.len()];
        let t = Instant::now();
        let _ = w.call(
            "conversations.timeline",
            json!({"h":hc,"conversationId":id,"limit":50}),
        );
        if i >= warm {
            v.push(ms(t.elapsed()));
        }
        tl_bytes = tl_bytes.max(w.bytes_in);
    }
    out.push(stat("v4", "open conversation (timeline 50, random)", v));
    let mut v = Vec::new();
    for i in 0..iters + warm {
        let t = Instant::now();
        let p = w.call(
            "conversations.timeline",
            json!({"h":hc,"conversationId":long_id,"limit":50}),
        );
        let d = ms(t.elapsed());
        assert_eq!(p["items"].as_array().map(Vec::len), Some(50));
        if i >= warm {
            v.push(d);
        }
    }
    out.push(stat(
        "v4",
        "open conversation (timeline 50, 2k-msg thread)",
        v,
    ));
    println!(
        "v4 timeline 50 reply line: {} B (largest random {tl_bytes} B)",
        w.bytes_in
    );
    let v4_long = w.call(
        "conversations.timeline",
        json!({"h":hc,"conversationId":long_id,"limit":50}),
    );
    let project_tl_pr1 = |mut page: Value| -> Value {
        if let Some(items) = page.get_mut("items").and_then(Value::as_array_mut) {
            for item in items.iter_mut() {
                if let Some(o) = item.as_object_mut() {
                    o.remove("reactions");
                    o.remove("actions");
                    if o.get("replyToMessageId").is_none_or(Value::is_null) {
                        o.remove("replyTarget");
                    }
                    if o.get("channel").and_then(Value::as_str) == Some("whatsapp") {
                        for k in ["senderExternalId", "senderDisplayName", "senderAvatarUrl"] {
                            o.remove(k);
                        }
                    }
                }
            }
        }
        page
    };
    let v3_long_val = serde_json::to_value(&v3_long).unwrap();
    println!(
        "parity timeline (2k thread, first 50, PR1 projection): {}",
        if project_tl_pr1(v3_long_val) == project_tl_pr1(v4_long) {
            "SAME"
        } else {
            "DIFFERENT (see JSON)"
        }
    );
    let _ = w.call("db.close", json!({"h":hc}));
    drop(w);
    let mut v = Vec::new();
    for _ in 0..20 {
        let t = Instant::now();
        let mut w = Worker::spawn(&worker_bin, &v4_dir);
        let h = w.call("db.open", json!({"path":"conv.db"}))["h"]
            .as_i64()
            .unwrap();
        let p = w.call("conversations.inboxTop", json!({"h": h, "limit": 50}));
        assert_eq!(p["items"].as_array().map(Vec::len), Some(50));
        v.push(ms(t.elapsed()));
    }
    let v4_cold_inbox_top = stat(
        "v4",
        "cold core: spawn + db.open(existing) + inboxTop 50",
        v,
    );
    let mut v = Vec::new();
    for _ in 0..cold_inbox_iters {
        let t = Instant::now();
        let mut w = Worker::spawn(&worker_bin, &v4_dir);
        let h = w.call("db.open", json!({"path":"conv.db"}))["h"]
            .as_i64()
            .unwrap();
        let mut c = InboxCost::default();
        let _ = w.inbox_page(h, &q0, &mut c);
        v.push(ms(t.elapsed()));
    }
    let v4_cold_inbox = stat(
        "v4",
        "cold core: spawn + db.open(existing) + 7x inboxPage slices",
        v,
    );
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
    for s in out.iter().chain([
        &v3_cold,
        &v4_cold,
        &v3_cold_inbox,
        &v4_cold_inbox_top,
        &v4_cold_inbox,
    ]) {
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
    println!(
        "cold inboxTop(50) delta v4 - v3 (p50): {:+.1} ms, (p99): {:+.1} ms (gate: <= +300 ms)",
        v4_cold_inbox_top.p50 - v3_cold_inbox.p50,
        v4_cold_inbox_top.p99 - v3_cold_inbox.p99
    );
    println!(
        "cold 7-slice inboxPage delta v4 - v3 (p50): {:+.1} ms, (p99): {:+.1} ms",
        v4_cold_inbox.p50 - v3_cold_inbox.p50,
        v4_cold_inbox.p99 - v3_cold_inbox.p99
    );
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    println!(
        "dataset: {n} leads, {convs} conversations, {nmsg} messages; {iters} timed iterations per op after {warm} warm-up (inbox ops {ci} after {inbox_warm}, cold inbox {cold_inbox_iters}), cpus={cores}"
    );
}
