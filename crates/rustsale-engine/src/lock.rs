//! `engine.lock`: one engine per data directory (`engine-sidecar-packaging.md`, exit code 75).

use fs2::FileExt;
use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// Name of the lock file inside the data directory.
pub const LOCK_FILE: &str = "engine.lock";

/// Why the lock could not be taken.
#[derive(Debug)]
pub enum LockError {
    /// Another engine holds the lock.
    Busy,
    /// The lock file could not be opened or locked.
    Io(io::Error),
}

/// An exclusive advisory lock on `<data_dir>/engine.lock`, released when dropped or when the process ends.
#[derive(Debug)]
pub struct EngineLock {
    _file: File,
}

impl EngineLock {
    /// Takes the lock without waiting.
    ///
    /// # Errors
    /// [`LockError::Busy`] when another process holds it; [`LockError::Io`] for any other failure.
    pub fn acquire(data_dir: &Path) -> Result<Self, LockError> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(data_dir.join(LOCK_FILE))
            .map_err(LockError::Io)?;
        match file.try_lock_exclusive() {
            Ok(()) => Ok(Self { _file: file }),
            Err(e) if e.kind() == fs2::lock_contended_error().kind() => Err(LockError::Busy),
            Err(e) => Err(LockError::Io(e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_acquire_is_busy_until_the_first_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let first = EngineLock::acquire(dir.path()).unwrap();
        assert!(matches!(
            EngineLock::acquire(dir.path()),
            Err(LockError::Busy)
        ));
        drop(first);
        assert!(EngineLock::acquire(dir.path()).is_ok());
    }

    #[test]
    fn a_missing_directory_is_an_io_error() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope");
        assert!(matches!(
            EngineLock::acquire(&missing),
            Err(LockError::Io(_))
        ));
    }
}
