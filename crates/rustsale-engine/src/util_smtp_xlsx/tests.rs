use super::hardware::OP_UTIL_HARDWARE_ID;
use super::import::{
    EVENT_LEAD_IMPORT_PROGRESS, IMPORT_SPOOL_DIR, MAX_IMPORT_FILE_BYTES, OP_IMPORT_DISCARD_FILE,
    OP_IMPORT_EXECUTE, OP_IMPORT_INSPECT_FILE,
};
use super::smtp::{
    PasswordRedactor, RedactedSmtpAuth, EVENT_EMAIL_OUTREACH_COMPLETE, EVENT_EMAIL_OUTREACH_LOG,
    EVENT_EMAIL_OUTREACH_PROGRESS, OP_SEND_EMAIL_OUTREACH, OP_TEST_SMTP_CONNECTION,
};
use super::{open_engine_db, register, DB_FILENAME};
use crate::dispatch::{Group, Registry};
use crate::proto::ERR_INVALID_REQUEST;
use crate::transport::{serve, Config};
use base64::Engine as _;
use rusqlite::params;
use rustsale_core::lead_importer::template::{
    generate_csv_lead_template, generate_excel_lead_template, TEMPLATE_HEADERS,
};
use rustsale_core::models::SmtpServer;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

struct NdjsonRun {
    replies: Vec<Value>,
    events: Vec<Value>,
}

fn run_engine(data_dir: &std::path::Path, requests: &[Value]) -> NdjsonRun {
    let mut registry = Registry::with_builtin();
    register(&mut registry, data_dir).unwrap();
    run_engine_with_registry(&registry, data_dir, requests)
}

fn reply_by_id(run: &NdjsonRun, id: i64) -> &Value {
    run.replies
        .iter()
        .find(|r| r.get("id").and_then(Value::as_i64) == Some(id))
        .unwrap_or_else(|| panic!("missing reply for id {id}: {:?}", run.replies))
}

fn stage_file(data_dir: &std::path::Path, name: &str, bytes: &[u8]) -> PathBuf {
    let spool = data_dir.join(IMPORT_SPOOL_DIR);
    fs::create_dir_all(&spool).unwrap();
    let path = spool.join(name);
    fs::write(&path, bytes).unwrap();
    path
}

#[test]
fn register_adds_slice_a_ops_with_expected_groups() {
    let dir = TempDir::new().unwrap();
    let mut reg = Registry::with_builtin();
    register(&mut reg, dir.path()).unwrap();

    assert_eq!(reg.group_of(OP_UTIL_HARDWARE_ID), Some(Group::Read));
    assert_eq!(reg.group_of(OP_IMPORT_INSPECT_FILE), Some(Group::Read));
    assert_eq!(reg.group_of(OP_IMPORT_EXECUTE), Some(Group::Effect));
    assert_eq!(reg.group_of(OP_IMPORT_DISCARD_FILE), Some(Group::Effect));
    assert_eq!(reg.group_of(OP_TEST_SMTP_CONNECTION), Some(Group::Read));
    assert_eq!(reg.group_of(OP_SEND_EMAIL_OUTREACH), Some(Group::Effect));
}

#[test]
fn hardware_id_is_byte_identical_to_v3_core() {
    let dir = TempDir::new().unwrap();
    let expected =
        serde_json::to_value(rustsale_core::commands::get_hardware_id().unwrap()).unwrap();

    let run = run_engine(
        dir.path(),
        &[json!({"id": 1, "op": OP_UTIL_HARDWARE_ID, "args": {}})],
    );
    let reply = reply_by_id(&run, 1);
    assert_eq!(reply.get("ok"), Some(&expected));
}

#[test]
fn boot_sweeps_orphan_files_and_sets_spool_mode_0700() {
    let dir = TempDir::new().unwrap();
    let spool = dir.path().join(IMPORT_SPOOL_DIR);
    fs::create_dir_all(&spool).unwrap();
    let orphan_file = spool.join("orphan-pii.xlsx");
    fs::write(&orphan_file, b"stale customer pii").unwrap();
    let orphan_sub = spool.join("nested");
    fs::create_dir_all(&orphan_sub).unwrap();
    fs::write(orphan_sub.join("more.csv"), b"a,b\n1,2\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&spool, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let mut reg = Registry::with_builtin();
    register(&mut reg, dir.path()).unwrap();

    assert!(!orphan_file.exists(), "orphan file must be swept on boot");
    assert!(!orphan_sub.exists(), "orphan subdir must be swept on boot");
    assert!(spool.is_dir(), "import-spool dir must exist");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::symlink_metadata(&spool).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "import-spool mode must be 0700");
    }
}

#[test]
fn import_xlsx_and_csv_inspect_execute_progress_and_unlink_pii() {
    let dir = TempDir::new().unwrap();
    let xlsx_bytes = generate_excel_lead_template().unwrap();
    let xlsx_path = stage_file(dir.path(), "batch-1.xlsx", &xlsx_bytes);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&xlsx_path, fs::Permissions::from_mode(0o644)).unwrap();
    }

    // Registering sweeps pre-existing orphan files in import-spool.
    let mut reg = Registry::with_builtin();
    register(&mut reg, dir.path()).unwrap();
    assert!(!xlsx_path.exists(), "boot sweep cleared pre-existing file");

    let xlsx_path = stage_file(dir.path(), "batch-2.xlsx", &xlsx_bytes);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&xlsx_path, fs::Permissions::from_mode(0o644)).unwrap();
    }

    let run_inspect = run_engine_with_registry(
        &reg,
        dir.path(),
        &[json!({
            "id": 10,
            "op": OP_IMPORT_INSPECT_FILE,
            "args": { "file_path": xlsx_path.to_str().unwrap() }
        })],
    );
    let inspect_ok = reply_by_id(&run_inspect, 10).get("ok").unwrap();
    assert_eq!(inspect_ok["file_type"], "excel");
    assert_eq!(inspect_ok["sheets"], json!(["Leads"]));
    assert_eq!(inspect_ok["selected_sheet"], "Leads");
    assert_eq!(inspect_ok["total_rows_estimate"], 2);
    let got_headers: Vec<&str> = inspect_ok["headers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(got_headers, TEMPLATE_HEADERS);
    assert!(
        xlsx_path.exists(),
        "valid staged file stays available until execute/discard"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::symlink_metadata(&xlsx_path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "staged file must be hardened to 0600");
    }

    // 2. Execute the staged .xlsx import and verify leads + progress events + immediate unlink.
    let run_exec = run_engine_with_registry(
        &reg,
        dir.path(),
        &[json!({
            "id": 11,
            "op": OP_IMPORT_EXECUTE,
            "args": {
                "file_path": xlsx_path.to_str().unwrap(),
                "sheet_name": "Leads",
                "has_header": true,
                "header_row_index": 0,
                "mapping": {
                    "name_col": 0,
                    "phone_col": 1,
                    "email_col": 2,
                    "company_col": 3,
                    "value_col": 4,
                    "status_col": 5,
                    "address_col": 6,
                    "about_col": 7,
                    "owner_col": null
                },
                "conflict_strategy": "skip",
                "default_category_id": null,
                "default_status": null,
                "default_owner": null,
                "default_currency": "VND",
                "normalize_phone": true
            }
        })],
    );
    let exec_ok = reply_by_id(&run_exec, 11).get("ok").unwrap();
    assert_eq!(exec_ok["total_rows"], 2);
    assert_eq!(exec_ok["inserted"], 2);
    assert_eq!(exec_ok["failed"], 0);
    assert!(
        !xlsx_path.exists(),
        "staged .xlsx PII file must be unlinked immediately after execute"
    );
    let progress_events: Vec<&Value> = run_exec
        .events
        .iter()
        .filter(|e| e.get("event").and_then(Value::as_str) == Some(EVENT_LEAD_IMPORT_PROGRESS))
        .collect();
    assert!(
        !progress_events.is_empty(),
        "expected lead-import-progress events"
    );
    assert_eq!(progress_events.last().unwrap()["data"]["percentage"], 100);

    // Verify DB rows actually persisted.
    let conn = rustsale_core::db::init_db(dir.path().join(DB_FILENAME).to_str().unwrap()).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM leads", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 2);

    // 3. Stage the CSV template with wrapped `{ options: ... }` and verify duplicate skip + unlink.
    let csv_bytes = generate_csv_lead_template();
    let csv_path = stage_file(dir.path(), "batch-3.csv", &csv_bytes);
    let run_csv = run_engine_with_registry(
        &reg,
        dir.path(),
        &[json!({
            "id": 12,
            "op": OP_IMPORT_EXECUTE,
            "args": {
                "options": {
                    "file_path": csv_path.to_str().unwrap(),
                    "sheet_name": null,
                    "has_header": true,
                    "header_row_index": 0,
                    "mapping": {
                        "name_col": 0,
                        "phone_col": 1,
                        "email_col": 2,
                        "company_col": 3,
                        "value_col": 4,
                        "status_col": 5,
                        "address_col": 6,
                        "about_col": 7,
                        "owner_col": null
                    },
                    "conflict_strategy": "skip",
                    "default_category_id": null,
                    "default_status": null,
                    "default_owner": null,
                    "default_currency": "VND",
                    "normalize_phone": true
                }
            }
        })],
    );
    let csv_ok = reply_by_id(&run_csv, 12).get("ok").unwrap();
    assert_eq!(csv_ok["total_rows"], 2);
    assert_eq!(csv_ok["inserted"], 0);
    assert_eq!(csv_ok["skipped_duplicates"], 2);
    assert!(
        !csv_path.exists(),
        "staged .csv PII file must be unlinked immediately after execute"
    );
}

#[test]
fn import_unlinks_corrupt_files_and_supports_discard_op() {
    let dir = TempDir::new().unwrap();
    let mut reg = Registry::with_builtin();
    register(&mut reg, dir.path()).unwrap();

    // Corrupt .xlsx -> inspectFile fails AND unlinks immediately.
    let corrupt_inspect = stage_file(dir.path(), "corrupt-1.xlsx", b"not a zip workbook");
    let r1 = run_engine_with_registry(
        &reg,
        dir.path(),
        &[json!({
            "id": 1,
            "op": OP_IMPORT_INSPECT_FILE,
            "args": { "filePath": corrupt_inspect.to_str().unwrap() }
        })],
    );
    assert!(reply_by_id(&r1, 1).get("err").is_some());
    assert!(
        !corrupt_inspect.exists(),
        "corrupt staged file must be unlinked when inspectFile fails"
    );

    // Corrupt .xlsx passed directly to execute -> fails AND RAII guard unlinks immediately.
    let corrupt_exec = stage_file(dir.path(), "corrupt-2.xlsx", b"bad excel bytes");
    let r2 = run_engine_with_registry(
        &reg,
        dir.path(),
        &[json!({
            "id": 2,
            "op": OP_IMPORT_EXECUTE,
            "args": {
                "file_path": corrupt_exec.to_str().unwrap(),
                "sheet_name": null,
                "has_header": true,
                "mapping": { "name_col": 0 }
            }
        })],
    );
    assert!(reply_by_id(&r2, 2).get("err").is_some());
    assert!(
        !corrupt_exec.exists(),
        "RAII guard must unlink staged file even when execute fails"
    );

    // discardFile unlinks a staged file and is idempotent on repeat.
    let cancel_file = stage_file(dir.path(), "canceled.csv", b"Name\nAlice\n");
    let r3 = run_engine_with_registry(
        &reg,
        dir.path(),
        &[
            json!({
                "id": 3,
                "op": OP_IMPORT_DISCARD_FILE,
                "args": { "file_path": cancel_file.to_str().unwrap() }
            }),
            json!({
                "id": 4,
                "op": OP_IMPORT_DISCARD_FILE,
                "args": { "file_path": cancel_file.to_str().unwrap() }
            }),
        ],
    );
    assert_eq!(reply_by_id(&r3, 3)["ok"]["discarded"], true);
    assert_eq!(reply_by_id(&r3, 4)["ok"]["discarded"], false);
    assert!(!cancel_file.exists());
}

#[test]
fn import_rejects_traversal_outside_spool_symlink_fifo_oversize_and_bad_ext() {
    let dir = TempDir::new().unwrap();
    let mut reg = Registry::with_builtin();
    register(&mut reg, dir.path()).unwrap();

    // Outside file that must never be read or deleted.
    let outside = dir.path().join("outside.csv");
    fs::write(&outside, b"Name\nSecret\n").unwrap();

    // Nested directory inside import-spool.
    let nested_dir = dir.path().join(IMPORT_SPOOL_DIR).join("sub");
    fs::create_dir_all(&nested_dir).unwrap();
    let nested_file = nested_dir.join("nested.csv");
    fs::write(&nested_file, b"Name\nNested\n").unwrap();

    // Bad extension inside import-spool (should fail AND be unlinked).
    let bad_ext = stage_file(dir.path(), "notes.txt", b"hello");

    // Oversized sparse file (> 32 MiB) inside import-spool (should fail with -100 AND be unlinked).
    let oversize = dir.path().join(IMPORT_SPOOL_DIR).join("huge.csv");
    {
        let f = fs::File::create(&oversize).unwrap();
        f.set_len(MAX_IMPORT_FILE_BYTES + 1).unwrap();
    }

    let traversal = format!(
        "{}/../outside.csv",
        dir.path().join(IMPORT_SPOOL_DIR).display()
    );

    let mut reqs = vec![
        json!({"id": 1, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": "import-spool/a.csv"}}),
        json!({"id": 2, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": traversal}}),
        json!({"id": 3, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": outside.to_str().unwrap()}}),
        json!({"id": 4, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": nested_file.to_str().unwrap()}}),
        json!({"id": 5, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": bad_ext.to_str().unwrap()}}),
        json!({"id": 6, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": oversize.to_str().unwrap()}}),
    ];

    #[cfg(unix)]
    let symlink_path = {
        let link = dir.path().join(IMPORT_SPOOL_DIR).join("link.csv");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        reqs.push(json!({"id": 7, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": link.to_str().unwrap()}}));
        reqs.push(json!({"id": 8, "op": OP_IMPORT_DISCARD_FILE, "args": {"file_path": link.to_str().unwrap()}}));
        link
    };

    #[cfg(unix)]
    let fifo_path = {
        let fifo = dir.path().join(IMPORT_SPOOL_DIR).join("pipe.csv");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success(), "mkfifo failed");
        reqs.push(json!({"id": 9, "op": OP_IMPORT_INSPECT_FILE, "args": {"file_path": fifo.to_str().unwrap()}}));
        fifo
    };

    let run = run_engine_with_registry(&reg, dir.path(), &reqs);

    for id in [1, 2, 3, 4, 6] {
        assert_eq!(
            reply_by_id(&run, id)["err"]["code"],
            ERR_INVALID_REQUEST,
            "expected -100 for id {id}: {:?}",
            reply_by_id(&run, id)
        );
    }
    assert!(
        reply_by_id(&run, 5)["err"].is_string(),
        "bad extension should return domain error"
    );
    assert!(outside.exists(), "outside file must never be deleted");
    assert!(
        !bad_ext.exists(),
        "bad-extension staged file must be unlinked"
    );
    assert!(!oversize.exists(), "oversized staged file must be unlinked");

    #[cfg(unix)]
    {
        assert_eq!(reply_by_id(&run, 7)["err"]["code"], ERR_INVALID_REQUEST);
        assert_eq!(reply_by_id(&run, 8)["err"]["code"], ERR_INVALID_REQUEST);
        assert_eq!(reply_by_id(&run, 9)["err"]["code"], ERR_INVALID_REQUEST);
        assert!(outside.exists(), "symlink target must never be touched");
        let _ = fs::remove_file(&symlink_path);
        let _ = fs::remove_file(&fifo_path);
    }
}

#[test]
fn smtp_test_connection_tcp_mock_and_validation() {
    let dir = TempDir::new().unwrap();

    // 1. Live mock TCP listener on 127.0.0.1:0.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let live_port = listener.local_addr().unwrap().port();
    let accept_handle = thread::spawn(move || {
        let _ = listener.accept();
    });

    // 2. Closed port on 127.0.0.1.
    let closed_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);

    let run = run_engine(
        dir.path(),
        &[
            json!({"id": 1, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "", "port": 25}}),
            json!({"id": 2, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "bad host", "port": 25}}),
            json!({"id": 3, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "127.0.0.1", "port": 0}}),
            json!({"id": 4, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "127.0.0.1", "port": 65536}}),
            json!({"id": 5, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "127.0.0.1", "port": live_port}}),
            json!({"id": 6, "op": OP_TEST_SMTP_CONNECTION, "args": {"host": "127.0.0.1", "port": closed_port}}),
        ],
    );
    accept_handle.join().unwrap();

    for id in [1, 2, 3, 4] {
        assert_eq!(reply_by_id(&run, id)["err"]["code"], ERR_INVALID_REQUEST);
    }
    assert_eq!(
        reply_by_id(&run, 5)["ok"],
        format!("Successfully connected to 127.0.0.1:{live_port}")
    );
    let closed_err = reply_by_id(&run, 6)["err"].as_str().unwrap();
    assert!(
        closed_err.contains(&format!("Failed to connect to 127.0.0.1:{closed_port}")),
        "unexpected closed-port error: {closed_err}"
    );
}

fn spawn_mock_smtp_server(
    reject_auth_with: Option<String>,
) -> (u16, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let transcript = Arc::new(Mutex::new(Vec::<String>::new()));
    let transcript_bg = Arc::clone(&transcript);

    let handle = thread::spawn(move || {
        let Ok((stream, _)) = listener.accept() else {
            return;
        };
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);

        let _ = writer.write_all(b"220 mock.local ESMTP ready\r\n");
        let _ = writer.flush();

        let mut in_data = false;
        let mut line = String::new();
        loop {
            line.clear();
            let Ok(n) = reader.read_line(&mut line) else {
                break;
            };
            if n == 0 {
                break;
            }
            let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
            transcript_bg.lock().unwrap().push(trimmed.clone());

            if in_data {
                if trimmed == "." {
                    in_data = false;
                    let _ = writer.write_all(b"250 2.0.0 Queued\r\n");
                    let _ = writer.flush();
                }
                continue;
            }

            let upper = trimmed.to_ascii_uppercase();
            if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                let _ = writer
                    .write_all(b"250-mock.local\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10485760\r\n");
                let _ = writer.flush();
            } else if upper.starts_with("AUTH ") {
                if let Some(ref reject_line) = reject_auth_with {
                    let _ = writer.write_all(format!("535 5.7.8 {reject_line}\r\n").as_bytes());
                    let _ = writer.flush();
                } else {
                    let _ = writer.write_all(b"235 2.7.0 Authentication successful\r\n");
                    let _ = writer.flush();
                }
            } else if upper.starts_with("MAIL FROM:") || upper.starts_with("RCPT TO:") {
                let _ = writer.write_all(b"250 2.1.0 OK\r\n");
                let _ = writer.flush();
            } else if upper == "DATA" {
                in_data = true;
                let _ = writer.write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n");
                let _ = writer.flush();
            } else if upper == "QUIT" {
                let _ = writer.write_all(b"221 2.0.0 Bye\r\n");
                let _ = writer.flush();
                break;
            } else {
                let _ = writer.write_all(b"250 OK\r\n");
                let _ = writer.flush();
            }
        }
    });

    (port, transcript, handle)
}

fn seed_outreach_db(dir: &std::path::Path, port: u16, password: &str) -> (i32, i32, i32, i32) {
    let db_path = dir.join(DB_FILENAME);
    let conn = rustsale_core::db::init_db(db_path.to_str().unwrap()).unwrap();
    let smtp_id = rustsale_core::db::save_smtp_server(
        &conn,
        &SmtpServer {
            id: None,
            name: String::from("Mock SMTP"),
            host: String::from("127.0.0.1"),
            port: i32::from(port),
            username: String::from("mailer@example.test"),
            password: password.to_string(),
            from_email: String::from("sales@example.test"),
            from_name: String::from("RustSale Team"),
            security: String::from("NONE"),
            created_at: String::from("2026-12-13T00:00:00Z"),
        },
    )
    .unwrap();
    let template_id = rustsale_core::db::create_email_template(
        &conn,
        "Welcome",
        "Hello {{name}}",
        "<p>Welcome {{name}} from {{company}}</p>",
    )
    .unwrap();

    conn.execute(
        "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES (?1, ?2, 'new', 0.0, '2026-01-01T00:00:00Z', '', ?3, '')",
        params!["Nguyen An", "Acme Corp", "an@example.test"],
    )
    .unwrap();
    let valid_lead_id = i32::try_from(conn.last_insert_rowid()).unwrap();

    conn.execute(
        "INSERT INTO leads (name, company, status, value, last_activity, owner, email, phone) VALUES (?1, ?2, 'new', 0.0, '2026-01-01T00:00:00Z', '', ?3, '')",
        params!["No Mail Lead", "Beta", ""],
    )
    .unwrap();
    let invalid_lead_id = i32::try_from(conn.last_insert_rowid()).unwrap();

    (smtp_id, template_id, valid_lead_id, invalid_lead_id)
}

#[test]
fn smtp_send_email_outreach_mock_server_parity_and_events() {
    let dir = TempDir::new().unwrap();
    let (port, transcript, server_handle) = spawn_mock_smtp_server(None);
    let (smtp_id, template_id, valid_lead_id, invalid_lead_id) =
        seed_outreach_db(dir.path(), port, "correct-horse-battery-staple");

    let run = run_engine(
        dir.path(),
        &[json!({
            "id": 20,
            "op": OP_SEND_EMAIL_OUTREACH,
            "args": {
                "smtp_id": smtp_id,
                "template_id": template_id,
                "lead_ids": [valid_lead_id, invalid_lead_id]
            }
        })],
    );
    server_handle.join().unwrap();

    assert_eq!(reply_by_id(&run, 20)["ok"], Value::Null);

    let wire = transcript.lock().unwrap().join("\n");
    assert!(wire.contains("AUTH PLAIN "), "expected AUTH PLAIN: {wire}");
    assert!(wire.contains("MAIL FROM:<sales@example.test>"), "{wire}");
    assert!(wire.contains("RCPT TO:<an@example.test>"), "{wire}");
    assert!(wire.contains("Hello Nguyen An"), "{wire}");
    assert!(wire.contains("Welcome Nguyen An from Acme Corp"), "{wire}");

    // Verify kebab-case events match v3 payloads.
    let progress: Vec<&Value> = run
        .events
        .iter()
        .filter(|e| e.get("event").and_then(Value::as_str) == Some(EVENT_EMAIL_OUTREACH_PROGRESS))
        .collect();
    let logs: Vec<&Value> = run
        .events
        .iter()
        .filter(|e| e.get("event").and_then(Value::as_str) == Some(EVENT_EMAIL_OUTREACH_LOG))
        .collect();
    let complete: Vec<&Value> = run
        .events
        .iter()
        .filter(|e| e.get("event").and_then(Value::as_str) == Some(EVENT_EMAIL_OUTREACH_COMPLETE))
        .collect();
    assert!(progress.len() >= 3, "expected start + per-lead progress");
    assert_eq!(logs.len(), 2, "expected 1 success log + 1 skipped log");
    assert_eq!(complete.len(), 1);
    assert_eq!(complete[0]["data"]["total_sent"], 1);

    // Verify email_outreach_history + activities persisted.
    let conn = rustsale_core::db::init_db(dir.path().join(DB_FILENAME).to_str().unwrap()).unwrap();
    let statuses: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT status FROM email_outreach_history ORDER BY id ASC")
            .unwrap();
        stmt.query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };
    assert_eq!(statuses, vec!["SUCCESS", "SKIPPED"]);

    let activity_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM activities WHERE lead_id = ?1 AND activity_type = 'Email Outreach'",
            [valid_lead_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(activity_count, 1);
}

#[test]
fn smtp_send_email_outreach_redacts_password_from_errors_db_and_events() {
    let dir = TempDir::new().unwrap();
    let secret_pw = "UltraSecretSmtpPass!#2026";
    let engine = base64::engine::general_purpose::STANDARD;
    let pw_b64 = engine.encode(secret_pw.as_bytes());
    let plain_b64 = engine.encode(format!("\0mailer@example.test\0{secret_pw}").as_bytes());

    let hostile_reply = format!("Auth rejected raw={secret_pw} b64={pw_b64} plain={plain_b64}");
    let (port, _transcript, server_handle) = spawn_mock_smtp_server(Some(hostile_reply));
    let (smtp_id, template_id, valid_lead_id, _invalid_lead_id) =
        seed_outreach_db(dir.path(), port, secret_pw);

    let run = run_engine(
        dir.path(),
        &[json!({
            "id": 30,
            "op": OP_SEND_EMAIL_OUTREACH,
            "args": {
                "smtpId": smtp_id,
                "templateId": template_id,
                "leadIds": [valid_lead_id]
            }
        })],
    );
    server_handle.join().unwrap();

    assert_eq!(reply_by_id(&run, 30)["ok"], Value::Null);

    // Every emitted NDJSON line must be completely free of raw and base64 password variants.
    let events_dump = serde_json::to_string(&run.events).unwrap();
    assert!(!events_dump.contains(secret_pw), "raw pw leaked in events");
    assert!(!events_dump.contains(&pw_b64), "b64 pw leaked in events");
    assert!(
        !events_dump.contains(&plain_b64),
        "AUTH PLAIN blob leaked in events"
    );
    assert!(
        events_dump.contains("<redacted>"),
        "expected redaction marker in failure log event: {events_dump}"
    );

    // SQLite history and activities must also redact all password forms.
    let conn = rustsale_core::db::init_db(dir.path().join(DB_FILENAME).to_str().unwrap()).unwrap();
    let err_msg: String = conn
        .query_row(
            "SELECT error_message FROM email_outreach_history WHERE lead_id = ?1",
            [valid_lead_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!err_msg.contains(secret_pw));
    assert!(!err_msg.contains(&pw_b64));
    assert!(!err_msg.contains(&plain_b64));
    assert!(err_msg.contains("<redacted>"));

    let act_content: String = conn
        .query_row(
            "SELECT content FROM activities WHERE lead_id = ?1",
            [valid_lead_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!act_content.contains(secret_pw));
    assert!(!act_content.contains(&pw_b64));
    assert!(!act_content.contains(&plain_b64));
    assert!(act_content.contains("<redacted>"));

    // Unit-check PasswordRedactor and RedactedSmtpAuth Debug directly too.
    let redactor = PasswordRedactor::new("mailer@example.test", secret_pw);
    let cleaned = redactor.redact(&format!("err {secret_pw} {pw_b64} {plain_b64}"));
    assert_eq!(cleaned, "err <redacted> <redacted> <redacted>");

    let auth = RedactedSmtpAuth {
        username: String::from("mailer@example.test"),
        password: String::from(secret_pw),
    };
    let dbg = format!("{auth:?}");
    assert!(!dbg.contains(secret_pw));
    assert!(dbg.contains("<redacted>"));
}

#[test]
fn smtp_send_email_outreach_handles_empty_leads_and_missing_records() {
    let dir = TempDir::new().unwrap();
    let (smtp_id, template_id, _valid_lead_id, _invalid_lead_id) =
        seed_outreach_db(dir.path(), 2525, "unused-pw");

    let run = run_engine(
        dir.path(),
        &[
            json!({
                "id": 1,
                "op": OP_SEND_EMAIL_OUTREACH,
                "args": { "smtp_id": smtp_id, "template_id": template_id, "lead_ids": [] }
            }),
            json!({
                "id": 2,
                "op": OP_SEND_EMAIL_OUTREACH,
                "args": { "smtp_id": 99999, "template_id": template_id, "lead_ids": [] }
            }),
            json!({
                "id": 3,
                "op": OP_SEND_EMAIL_OUTREACH,
                "args": { "smtp_id": smtp_id, "template_id": 99999, "lead_ids": [] }
            }),
            json!({
                "id": 4,
                "op": OP_SEND_EMAIL_OUTREACH,
                "args": { "smtp_id": 0, "template_id": template_id, "lead_ids": [] }
            }),
        ],
    );

    assert_eq!(reply_by_id(&run, 1)["ok"], Value::Null);
    let complete: Vec<&Value> = run
        .events
        .iter()
        .filter(|e| e.get("event").and_then(Value::as_str) == Some(EVENT_EMAIL_OUTREACH_COMPLETE))
        .collect();
    assert_eq!(complete.len(), 1);
    assert_eq!(complete[0]["data"]["total_sent"], 0);

    assert!(reply_by_id(&run, 2)["err"]
        .as_str()
        .unwrap()
        .contains("SMTP server with ID 99999 not found"));
    assert!(reply_by_id(&run, 3)["err"]
        .as_str()
        .unwrap()
        .contains("Email template with ID 99999 not found"));
    assert_eq!(reply_by_id(&run, 4)["err"]["code"], ERR_INVALID_REQUEST);
}

#[test]
fn open_engine_db_sets_wal_and_busy_timeout_at_least_5000ms() {
    let dir = TempDir::new().unwrap();
    let conn = open_engine_db(dir.path()).unwrap();

    let mode: String = conn
        .pragma_query_value(None, "journal_mode", |r| r.get(0))
        .unwrap();
    assert_eq!(mode.to_ascii_lowercase(), "wal");

    let busy_ms: i64 = conn
        .pragma_query_value(None, "busy_timeout", |r| r.get(0))
        .unwrap();
    assert!(
        busy_ms >= 5_000,
        "expected SQLite busy_timeout >= 5000ms, got {busy_ms}"
    );
}

struct ChanReader {
    rx: mpsc::Receiver<Vec<u8>>,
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
struct SharedBuf(Arc<Mutex<Vec<u8>>>);

impl Write for SharedBuf {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl SharedBuf {
    fn count_complete_replies(&self) -> usize {
        let bytes = self.0.lock().unwrap().clone();
        let mut count = 0usize;
        for chunk in bytes.split_inclusive(|&b| b == b'\n') {
            if !chunk.ends_with(b"\n") {
                break;
            }
            let Ok(line) = std::str::from_utf8(chunk) else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<Value>(line.trim_end()) else {
                continue;
            };
            if v.get("event").is_none() {
                count += 1;
            }
        }
        count
    }

    fn wait_replies(&self, expected: usize, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.count_complete_replies() >= expected {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn run_engine_with_registry(
    registry: &Registry,
    data_dir: &std::path::Path,
    requests: &[Value],
) -> NdjsonRun {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let output_buf = SharedBuf::default();
    let writer = output_buf.clone();
    let data_dir_owned = data_dir.to_path_buf();

    // Keep stdin open until each request's reply arrives; `transport::serve` closes its Outbox
    // immediately upon stdin EOF, so feeding a pre-closed `Cursor` would drop async lane replies.
    thread::scope(|scope| {
        let server = scope.spawn(move || {
            let reader = BufReader::new(ChanReader {
                rx,
                buf: Vec::new(),
                pos: 0,
            });
            serve(registry, data_dir_owned, &Config::default(), reader, writer).unwrap();
        });

        let mut expected_replies = 0usize;
        for req in requests {
            let mut line = serde_json::to_string(req).unwrap();
            line.push('\n');
            tx.send(line.into_bytes()).unwrap();
            expected_replies += 1;
            output_buf.wait_replies(expected_replies, Duration::from_secs(15));
        }

        drop(tx);
        server.join().unwrap();
    });

    let output_bytes = output_buf.0.lock().unwrap().clone();
    let mut replies = Vec::new();
    let mut events = Vec::new();
    for line in String::from_utf8(output_bytes).unwrap().lines() {
        let v: Value = serde_json::from_str(line).unwrap();
        if v.get("event").is_some() {
            events.push(v);
        } else {
            replies.push(v);
        }
    }
    NdjsonRun { replies, events }
}
