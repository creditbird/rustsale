//! Helpers of the owner-only permission tests: pin the process `umask` to `0022` and read a mode.

use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};

static UMASK_LOCK: Mutex<()> = Mutex::new(());

/// Sets the process `umask` to `0022` (the default of a desktop session and of CI) for the life of
/// the guard and restores the previous one. Serialised, because the umask is process-wide.
pub(crate) struct Umask022 {
    previous: rustix::fs::Mode,
    _lock: MutexGuard<'static, ()>,
}

impl Umask022 {
    pub(crate) fn set() -> Self {
        let lock = UMASK_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let previous = rustix::process::umask(rustix::fs::Mode::from_bits_truncate(0o022));
        Self {
            previous,
            _lock: lock,
        }
    }
}

impl Drop for Umask022 {
    fn drop(&mut self) {
        rustix::process::umask(self.previous);
    }
}

/// The permission bits (`st_mode & 0o777`) of `path`.
pub(crate) fn mode_of(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|meta| meta.permissions().mode() & 0o777)
        .unwrap_or(u32::MAX)
}
