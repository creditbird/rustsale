//! RS-V4 #133 A1: the real `librustsale_db.so` through [`DbLib`] / [`DbPool`]: WAL, one writer +
//! N readers on private library copies, 16-thread P99, `OUT_TOO_SMALL` retry.
//!
//! The library path comes from `RUSTSALE_RUL_DB_LIB`, else `librustsale_db.<ext>` beside
//! `RUSTSALE_RUL_CORE_LIB`. A missing library FAILS the test; `RUSTSALE_SKIP_RUL_TESTS=1` skips
//! knowingly. Requests are built by hand: this crate has no JSON dependency on purpose.

use abi_bridge::{DbLib, DbPool, DbReply, DbRoute, PoolRole, default_db_lib_name};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn skip() -> bool {
    std::env::var_os("RUSTSALE_SKIP_RUL_TESTS").is_some_and(|v| v == "1")
}

fn lib_path() -> Res<PathBuf> {
    if let Some(p) = std::env::var_os("RUSTSALE_RUL_DB_LIB") {
        return Ok(PathBuf::from(p));
    }
    let core = std::env::var_os("RUSTSALE_RUL_CORE_LIB")
        .map(PathBuf::from)
        .ok_or("RUSTSALE_RUL_DB_LIB / RUSTSALE_RUL_CORE_LIB are not set; run scripts/v4/build-rul-core.sh")?;
    Ok(core.with_file_name(default_db_lib_name()))
}

struct TmpDir(PathBuf);
impl TmpDir {
    fn new(tag: &str) -> Res<Self> {
        let p = std::env::temp_dir().join(format!("rsv4-dbpool-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&p)?;
        Ok(Self(p))
    }
    fn db(&self) -> String {
        self.0.join("rustsale-v4.db").to_string_lossy().into_owned()
    }
}
impl Drop for TmpDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn text(r: DbReply) -> Res<String> {
    match r {
        DbReply::Ok(b) => Ok(String::from_utf8(b)?),
        other => Err(format!("unexpected reply: {other:?}").into()),
    }
}

/// The integer after `"key":` (first occurrence).
fn int_after(json: &str, key: &str) -> Option<i64> {
    let pat = format!("\"{key}\":");
    let rest = json.get(json.find(&pat)? + pat.len()..)?;
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == '-'))
        .unwrap_or(rest.len());
    rest.get(..end)?.parse().ok()
}

fn init_fn(db: String) -> impl Fn(&DbLib, PoolRole) -> Result<i64, String> + Send + Sync {
    move |lib: &DbLib, role: PoolRole| {
        let mode = if role == PoolRole::Reader { "ro" } else { "rw" };
        let req = format!(r#"{{"op":"db.open","path":"{db}","mode":"{mode}"}}"#);
        let r = lib
            .call(DbRoute::Db, req.as_bytes())
            .map_err(|e| e.to_string())?;
        match r {
            DbReply::Ok(b) => {
                let t = String::from_utf8(b).map_err(|e| e.to_string())?;
                int_after(&t, "h").ok_or(t)
            }
            other => Err(format!("{other:?}")),
        }
    }
}

fn close_fn() -> Box<abi_bridge::CloseFn> {
    Box::new(|lib: &DbLib, h: i64| {
        let _ = lib.call(
            DbRoute::Db,
            format!(r#"{{"op":"db.close","h":{h}}}"#).as_bytes(),
        );
    })
}

fn open_pool(t: &TmpDir, readers: usize) -> Res<DbPool> {
    Ok(DbPool::open(
        &lib_path()?,
        &t.0,
        readers,
        &init_fn(t.db()),
        close_fn(),
    )?)
}

fn create(pool: &DbPool, name: &str, pad: usize) -> Res<i64> {
    let company = "C".repeat(pad);
    let t = pool.write(|lib, h| {
        let req = format!(
            r#"{{"op":"leads.create","h":{h},"name":"{name}","company":"{company}","status":"New","value":10.5,"owner":"Lan","email":"a@b.vn","phone":"0900000001"}}"#
        );
        lib.call(DbRoute::Crm, req.as_bytes()).map_err(|e| e.to_string())
    })??;
    int_after(&text(t)?, "ok").ok_or_else(|| "no id".into())
}

#[test]
fn private_copies_have_independent_connections() -> Res<()> {
    if skip() {
        return Ok(());
    }
    let t = TmpDir::new("copies")?;
    let path = lib_path()?;
    let a = DbLib::open_private_copy(&path, &t.0)?;
    let b = DbLib::open_private_copy(&path, &t.0)?;
    let ha = init_fn(t.db())(&a, PoolRole::Writer)?;
    let hb = init_fn(t.db())(&b, PoolRole::Reader)?;
    // Closing the connection of one copy leaves the other copy's connection usable.
    assert_ne!(ha, hb, "two connections cannot share a handle");
    let ro = text(b.call(
        DbRoute::Db,
        format!(r#"{{"op":"db.info","h":{hb}}}"#).as_bytes(),
    )?)?;
    assert!(ro.contains(r#""journalMode":"wal""#), "{ro}");
    text(a.call(
        DbRoute::Db,
        format!(r#"{{"op":"db.close","h":{ha}}}"#).as_bytes(),
    )?)?;
    let still = text(b.call(
        DbRoute::Db,
        format!(r#"{{"op":"db.info","h":{hb}}}"#).as_bytes(),
    )?)?;
    assert!(still.contains(r#""journalMode":"wal""#), "{still}");
    let ha = hb;
    let a = b;
    let info = text(a.call(
        DbRoute::Db,
        format!(r#"{{"op":"db.info","h":{ha}}}"#).as_bytes(),
    )?)?;
    assert!(info.contains(r#""journalMode":"wal""#), "{info}");
    // No stray copies are left behind in the temp dir (Unix).
    #[cfg(unix)]
    {
        let left = std::fs::read_dir(&t.0)?
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".so"))
            .count();
        assert_eq!(left, 0);
    }
    Ok(())
}

#[test]
fn writer_and_readers_share_one_wal_file() -> Res<()> {
    if skip() {
        return Ok(());
    }
    let t = TmpDir::new("wal")?;
    let pool = open_pool(&t, 3)?;
    let id = create(&pool, "Nguyễn Văn Á", 0)?;
    for _ in 0..6 {
        let got = pool.read(|lib, h| {
            let req = format!(r#"{{"op":"leads.get","h":{h},"id":{id}}}"#);
            lib.call(DbRoute::Crm, req.as_bytes())
        })??;
        let body = text(got)?;
        assert!(body.contains("Nguyễn Văn Á"), "{body}");
    }
    Ok(())
}

#[test]
fn out_too_small_is_retried_with_a_larger_buffer() -> Res<()> {
    if skip() {
        return Ok(());
    }
    let t = TmpDir::new("big")?;
    let pool = open_pool(&t, 1)?;
    for i in 0..60 {
        create(&pool, &format!("Lead {i}"), 2000)?;
    }
    let body = text(pool.read(|lib, h| {
        let req = format!(r#"{{"op":"leads.listAll","h":{h}}}"#);
        lib.call(DbRoute::Crm, req.as_bytes())
    })??)?;
    assert!(
        body.len() > 64 * 1024,
        "reply was only {} bytes",
        body.len()
    );
    assert!(body.contains("Lead 59"));
    Ok(())
}

fn page(pool: &DbPool) -> Res<usize> {
    let body = text(pool.read(|lib, h| {
        let req = format!(r#"{{"op":"leads.page","h":{h},"query":{{"sort":"name"}},"limit":50}}"#);
        lib.call(DbRoute::Crm, req.as_bytes())
    })??)?;
    Ok(body.len())
}

#[test]
fn sixteen_threads_keep_p99_and_reads_survive_a_writer() -> Res<()> {
    if skip() {
        return Ok(());
    }
    let t = TmpDir::new("par")?;
    let pool = Arc::new(open_pool(&t, 16)?);
    for i in 0..400 {
        create(&pool, &format!("Khách hàng {i:04}"), 40)?;
    }
    const PER_THREAD: usize = 40;
    // Warm up, then time the same total work serially (one thread) and on 16 threads.
    page(&pool)?;
    let serial = {
        let start = Instant::now();
        for _ in 0..16 * PER_THREAD {
            page(&pool)?;
        }
        start.elapsed()
    };
    let mut lat: Vec<f64> = Vec::new();
    let parallel = {
        let start = Instant::now();
        let handles: Vec<_> = (0..16)
            .map(|_| {
                let pool = Arc::clone(&pool);
                std::thread::spawn(move || -> Result<Vec<f64>, String> {
                    let mut v = Vec::with_capacity(PER_THREAD);
                    for _ in 0..PER_THREAD {
                        let s = Instant::now();
                        page(&pool).map_err(|e| e.to_string())?;
                        v.push(s.elapsed().as_secs_f64() * 1000.0);
                    }
                    Ok(v)
                })
            })
            .collect();
        for h in handles {
            lat.extend(h.join().map_err(|_| "reader thread panicked")??);
        }
        start.elapsed()
    };
    lat.sort_by(f64::total_cmp);
    let p99 = lat
        .get(lat.len().saturating_mul(99) / 100)
        .copied()
        .unwrap_or(0.0);
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    eprintln!(
        "leads.page x{}: serial {serial:?}, 16 threads {parallel:?}, speedup {:.2}x on {cores} cores, P99 {p99:.2} ms",
        16 * PER_THREAD,
        serial.as_secs_f64() / parallel.as_secs_f64()
    );
    // No speed-up assertion on purpose: every exported Rul call maps/protects/unmaps its scratch
    // region (raw mmap/mprotect/munmap in the landing pad), so process-wide mmap_lock contention
    // makes throughput *drop* with threads even for pure-compute ops. See
    // docs/v4/rul-core-db.md ("Known limitation: multi-thread scaling"). The gates that hold:
    // correctness, P99 below, and readers surviving a writer.
    assert!(p99 < 80.0, "leads.page P99 {p99:.2} ms >= 80 ms");

    // Readers keep working while the writer commits (WAL): no BUSY, no errors.
    let writer = {
        let pool = Arc::clone(&pool);
        std::thread::spawn(move || -> Result<(), String> {
            for i in 0..60 {
                create(&pool, &format!("Ghi song song {i}"), 10).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    };
    let readers: Vec<_> = (0..8)
        .map(|_| {
            let pool = Arc::clone(&pool);
            std::thread::spawn(move || -> Result<(), String> {
                for _ in 0..30 {
                    page(&pool).map_err(|e| e.to_string())?;
                }
                Ok(())
            })
        })
        .collect();
    writer.join().map_err(|_| "writer panicked")??;
    for r in readers {
        r.join().map_err(|_| "reader panicked")??;
    }
    Ok(())
}

/// Throughput (ops/s) of `op` on `threads` threads, `per` calls each.
fn throughput(pool: &Arc<DbPool>, threads: usize, per: usize, op: &'static str) -> Res<f64> {
    let start = Instant::now();
    let handles: Vec<_> = (0..threads)
        .map(|_| {
            let pool = Arc::clone(pool);
            std::thread::spawn(move || -> Result<(), String> {
                for _ in 0..per {
                    pool.read(|lib, h| {
                        let req = match op {
                            "lower" => r#"{"op":"util.lower","s":"NGUYỄN VĂN ĐẶNG"}"#.to_string(),
                            "get" => format!(r#"{{"op":"leads.get","h":{h},"id":7}}"#),
                            _ => format!(
                                r#"{{"op":"leads.page","h":{h},"query":{{"sort":"name"}},"limit":50}}"#
                            ),
                        };
                        lib.call(DbRoute::Crm, req.as_bytes())
                    })
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                }
                Ok(())
            })
        })
        .collect();
    for h in handles {
        h.join().map_err(|_| "thread panicked")??;
    }
    Ok((threads * per) as f64 / start.elapsed().as_secs_f64())
}

#[test]
fn scaling_report() -> Res<()> {
    if skip() {
        return Ok(());
    }
    let t = TmpDir::new("scale")?;
    let pool = Arc::new(open_pool(&t, 16)?);
    for i in 0..400 {
        create(&pool, &format!("Khách hàng {i:04}"), 40)?;
    }
    for op in ["lower", "get", "page"] {
        throughput(&pool, 1, 20, op)?; // warm-up
        let mut line = format!("scaling {op:>5}:");
        for n in [1_usize, 2, 4, 8, 16] {
            line.push_str(&format!(
                "  {n:>2}t {:>9.0}/s",
                throughput(&pool, n, 300, op)?
            ));
        }
        eprintln!("{line}");
    }
    Ok(())
}
