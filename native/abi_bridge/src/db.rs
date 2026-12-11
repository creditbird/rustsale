//! `librustsale_db` (RS-V4 #133 A1): the `cap FFI` Rul library that owns the SQLite connection.
//!
//! * [`DbLib`] is one loaded copy with the two typed exports `rustsale_db_exec` and
//!   `rustsale_crm_exec` (same `(const rul_slice_t *, rul_slice_mut_t *)` signature), plus a
//!   [`DbLib::call`] that retries `RUSTSALE_E_OUT_TOO_SMALL` with a larger buffer.
//! * [`DbPool`] is one writer plus N readers. The Rul module keeps its connection table in the
//!   library image, and `dlopen` of the same path returns the same image, so every pool member loads
//!   its **own private copy** of the `.so` (copied to a temp file, opened, then unlinked). Members
//!   are independent and a call on one never waits for another; SQLite WAL lets the readers run
//!   while the writer commits.
//!
//! The `cap FFI` ceiling is enforced at build time (`link_shared_modules(.., Some(CAP_FFI))`, see
//! `scripts/v4/build-rul-core.sh`); the host only loads the packaged path, never request data.

use super::{
    AbiResult, BridgeError, FnBufBuf, Library, Outcome, RulSlice, RulSliceMut, mut_slice, ro_slice,
};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};

const SYM_DB_EXEC: &str = "rustsale_db_exec";
const SYM_CRM_EXEC: &str = "rustsale_crm_exec";

/// `RUSTSALE_E_OUT_TOO_SMALL`: the reply did not fit; nothing was written.
const E_OUT_TOO_SMALL: i64 = -102;
/// Largest request or reply buffer (`RUSTSALE_BUF_MAX`, the Rul `loop_bound` ceiling).
pub const DB_BUF_MAX: usize = 1_000_000;
/// First reply buffer; `OUT_TOO_SMALL` grows it x4 up to [`DB_BUF_MAX`].
const DB_BUF_START: usize = 64 * 1024;

/// Which of the two exports a request goes to: `db.*` ops to `Db`, everything else to `Crm`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbRoute {
    /// `rustsale_db_exec`.
    Db,
    /// `rustsale_crm_exec`.
    Crm,
}

/// What a finished [`DbLib::call`] means.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbReply {
    /// The op ran; the bytes are its JSON reply.
    Ok(Vec<u8>),
    /// A negative application error code (`-100` invalid request, `-104` unsupported op, `-105`
    /// database failure, `-102` when even [`DB_BUF_MAX`] was too small).
    App(i64),
    /// The Rul function trapped (`70..=76`) and was isolated.
    Trap(i32),
    /// The ABI prologue rejected the arguments (`status < 0`).
    Abi(i32),
}

/// One loaded copy of `librustsale_db`. `Send`, not `Sync`: one call at a time per copy.
pub struct DbLib {
    db_exec: FnBufBuf,
    crm_exec: FnBufBuf,
    // Declared last: dropped last, so the code the pointers above refer to outlives them.
    lib: Library,
}

impl fmt::Debug for DbLib {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DbLib")
            .field("path", &self.lib.path)
            .finish()
    }
}

static COPY_SEQ: AtomicU64 = AtomicU64::new(0);

impl DbLib {
    /// Opens `librustsale_db` at `path` and resolves both exports.
    ///
    /// # Errors
    /// [`BridgeError::Open`] / [`BridgeError::Symbol`].
    pub fn open(path: &Path) -> Result<Self, BridgeError> {
        Self::from_library(Library::open(path)?)
    }

    /// Opens a private copy of the library: copies `path` into `dir` (mode `0700`, unique name),
    /// loads the copy and unlinks it (Unix; the mapping stays valid). The copy has its own image,
    /// hence its own connection table.
    ///
    /// # Errors
    /// [`BridgeError::Open`] when the copy or the load fails, plus the errors of [`DbLib::open`].
    pub fn open_private_copy(path: &Path, dir: &Path) -> Result<Self, BridgeError> {
        let seq = COPY_SEQ.fetch_add(1, Ordering::Relaxed);
        let name = format!("rsv4-db-{}-{seq}.so", std::process::id());
        let copy = dir.join(name);
        let fail = |reason: String| BridgeError::Open {
            path: path.to_path_buf(),
            reason,
        };
        copy_private(path, &copy).map_err(|e| fail(format!("private copy: {e}")))?;
        let opened = Self::open(&copy);
        #[cfg(unix)]
        {
            // The mapping outlives the directory entry; on Windows the file stays until exit.
            let _ = std::fs::remove_file(&copy);
        }
        opened
    }

    fn from_library(lib: Library) -> Result<Self, BridgeError> {
        // SAFETY: both exports are declared `params=buf_ro(0),buf_mut(1) ret=i64` in the module
        // (`rustsale_core.h`), which `FnBufBuf` matches.
        let db_exec = unsafe { lib.function::<FnBufBuf>(SYM_DB_EXEC)? };
        // SAFETY: as above.
        let crm_exec = unsafe { lib.function::<FnBufBuf>(SYM_CRM_EXEC)? };
        Ok(Self {
            db_exec,
            crm_exec,
            lib,
        })
    }

    /// The path this copy was opened from.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.lib.path
    }

    /// One raw call into `route` with a caller-sized reply buffer.
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe.
    pub fn exec(
        &self,
        route: DbRoute,
        req: &[u8],
        out: &mut [u8],
    ) -> Result<AbiResult, BridgeError> {
        let s_in: RulSlice = ro_slice(req)?;
        let mut s_out: RulSliceMut = mut_slice(out)?;
        let f = match route {
            DbRoute::Db => self.db_exec,
            DbRoute::Crm => self.crm_exec,
        };
        // No unsafe here: both descriptors borrow Rust slices that outlive the call.
        Ok(f(&raw const s_in, &raw mut s_out))
    }

    /// Calls `route` and returns the JSON reply, retrying `OUT_TOO_SMALL` with a 4x larger buffer
    /// (64 KiB up to [`DB_BUF_MAX`]).
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] when `req` is longer than [`DB_BUF_MAX`] or the ABI cannot
    /// describe it.
    pub fn call(&self, route: DbRoute, req: &[u8]) -> Result<DbReply, BridgeError> {
        if req.len() > DB_BUF_MAX {
            return Err(BridgeError::BufferTooLarge);
        }
        let mut cap = DB_BUF_START;
        loop {
            let mut buf = vec![0_u8; cap];
            match self.exec(route, req, &mut buf)?.outcome() {
                Outcome::Value(n) if n >= 0 => {
                    buf.truncate(usize::try_from(n).unwrap_or(cap));
                    return Ok(DbReply::Ok(buf));
                }
                Outcome::Value(E_OUT_TOO_SMALL) if cap < DB_BUF_MAX => {
                    cap = cap.saturating_mul(4).min(DB_BUF_MAX);
                }
                Outcome::Value(code) => return Ok(DbReply::App(code)),
                Outcome::Trap(status) => return Ok(DbReply::Trap(status)),
                Outcome::AbiError(status) => return Ok(DbReply::Abi(status)),
            }
        }
    }
}

#[cfg(unix)]
fn copy_private(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let bytes = std::fs::read(from)?;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(to)?;
    f.write_all(&bytes)?;
    f.sync_all()
}

#[cfg(not(unix))]
fn copy_private(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::copy(from, to).map(|_| ())
}

/// Why a pool call could not run.
#[derive(Debug)]
pub enum PoolError {
    /// Loading or calling a member failed.
    Bridge(BridgeError),
    /// The `init` callback refused (the message is its own).
    Init(String),
    /// A caller panicked while holding a member; the pool refuses to reuse its connection.
    Poisoned,
    /// A pool needs at least one reader.
    NoReaders,
}

impl fmt::Display for PoolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bridge(e) => write!(f, "{e}"),
            Self::Init(m) => write!(f, "database init failed: {m}"),
            Self::Poisoned => f.write_str("a pool member was poisoned by a panicking caller"),
            Self::NoReaders => f.write_str("a pool needs at least one reader"),
        }
    }
}

impl std::error::Error for PoolError {}

impl From<BridgeError> for PoolError {
    fn from(e: BridgeError) -> Self {
        Self::Bridge(e)
    }
}

struct Member {
    lib: DbLib,
    /// The connection handle `init` returned; requests carry it as `"h"`.
    h: i64,
}

/// Which kind of member a callback is run for: the writer opens `mode:"rw"`, readers `mode:"ro"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolRole {
    /// The single writer (runs the migration and the `search_key` backfill).
    Writer,
    /// A read-only member.
    Reader,
}

/// Opens the database on one member: given its library and role, returns the handle.
pub type InitFn = dyn Fn(&DbLib, PoolRole) -> Result<i64, String> + Send + Sync;
/// Closes the database of one member.
pub type CloseFn = dyn Fn(&DbLib, i64) + Send + Sync;

/// One writer and N readers over one SQLite file (WAL).
pub struct DbPool {
    writer: Mutex<Member>,
    readers: Vec<Mutex<Member>>,
    next: AtomicUsize,
    close: Box<CloseFn>,
}

impl fmt::Debug for DbPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DbPool")
            .field("readers", &self.readers.len())
            .finish()
    }
}

impl DbPool {
    /// Loads `1 + readers` private copies of the library from `lib_path` (temp files in `tmp_dir`)
    /// and runs `init` on each, writer first, so the schema migration and the `search_key`
    /// backfill finish before any reader connects.
    ///
    /// # Errors
    /// [`PoolError::NoReaders`] for `readers == 0`; [`PoolError::Bridge`] / [`PoolError::Init`]
    /// otherwise. Members already opened are closed again before the error is returned.
    pub fn open(
        lib_path: &Path,
        tmp_dir: &Path,
        readers: usize,
        init: &InitFn,
        close: Box<CloseFn>,
    ) -> Result<Self, PoolError> {
        if readers == 0 {
            return Err(PoolError::NoReaders);
        }
        let mut opened: Vec<Member> = Vec::with_capacity(readers + 1);
        for i in 0..=readers {
            let role = if i == 0 {
                PoolRole::Writer
            } else {
                PoolRole::Reader
            };
            let step = DbLib::open_private_copy(lib_path, tmp_dir)
                .map_err(PoolError::from)
                .and_then(|lib| {
                    let h = init(&lib, role).map_err(PoolError::Init)?;
                    Ok(Member { lib, h })
                });
            match step {
                Ok(m) => opened.push(m),
                Err(e) => {
                    for m in &opened {
                        close(&m.lib, m.h);
                    }
                    return Err(e);
                }
            }
        }
        let mut it = opened.into_iter();
        let writer = it.next().map(Mutex::new).ok_or(PoolError::NoReaders)?;
        Ok(Self {
            writer,
            readers: it.map(Mutex::new).collect(),
            next: AtomicUsize::new(0),
            close,
        })
    }

    /// Number of reader members.
    #[must_use]
    pub fn readers(&self) -> usize {
        self.readers.len()
    }

    /// Runs `f(lib, handle)` on the writer (one at a time).
    ///
    /// # Errors
    /// [`PoolError::Poisoned`].
    pub fn write<T>(&self, f: impl FnOnce(&DbLib, i64) -> T) -> Result<T, PoolError> {
        let m = self.writer.lock().map_err(|_| PoolError::Poisoned)?;
        Ok(f(&m.lib, m.h))
    }

    /// Runs `f(lib, handle)` on a reader: the first idle one starting from a rotating index, or the
    /// rotating one when all are busy. Readers never wait for the writer or for each other.
    ///
    /// # Errors
    /// [`PoolError::Poisoned`].
    pub fn read<T>(&self, f: impl FnOnce(&DbLib, i64) -> T) -> Result<T, PoolError> {
        let n = self.readers.len();
        let start = self.next.fetch_add(1, Ordering::Relaxed);
        let mut guard: Option<MutexGuard<'_, Member>> = None;
        for i in 0..n {
            let Some(slot) = self.readers.get(start.wrapping_add(i) % n) else {
                continue;
            };
            match slot.try_lock() {
                Ok(g) => {
                    guard = Some(g);
                    break;
                }
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Poisoned(_)) => return Err(PoolError::Poisoned),
            }
        }
        let m = match guard {
            Some(g) => g,
            None => self
                .readers
                .get(start % n)
                .ok_or(PoolError::NoReaders)?
                .lock()
                .map_err(|_| PoolError::Poisoned)?,
        };
        Ok(f(&m.lib, m.h))
    }
}

impl Drop for DbPool {
    fn drop(&mut self) {
        for slot in std::iter::once(&self.writer).chain(self.readers.iter()) {
            // Close even a poisoned member: the connection is C-side state.
            let m = slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (self.close)(&m.lib, m.h);
        }
    }
}

/// Library path helper for tests and the host: `dir/librustsale_db.<ext>`.
#[must_use]
pub fn default_db_lib_name() -> PathBuf {
    let ext = if cfg!(target_os = "macos") {
        "dylib"
    } else if cfg!(windows) {
        "dll"
    } else {
        "so"
    };
    let prefix = if cfg!(windows) { "" } else { "lib" };
    PathBuf::from(format!("{prefix}rustsale_db.{ext}"))
}
