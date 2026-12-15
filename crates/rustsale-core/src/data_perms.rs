//! Owner-only permissions for the data folder and the database files (RS-V4 #248).
//!
//! The data folder holds customer data, so on Unix it is `0700` and the database with its `-wal` and
//! `-shm` files is `0600`. [`create_private_dir`] and [`secure_database`] also tighten what an earlier
//! build created with the default modes (`0755` / `0644`). Other platforms keep their own ACLs.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

/// Mode of the data folder.
#[cfg(unix)]
pub const DIR_MODE: u32 = 0o700;
/// Mode of the database and its `-wal` / `-shm` files.
#[cfg(unix)]
pub const FILE_MODE: u32 = 0o600;

/// Creates `path` (and missing parents) and makes sure the folder itself is owner-only.
///
/// Only the last component is created with `0700`: parents such as `~/.local/share` keep the default.
/// An existing folder with wider modes is tightened.
///
/// This `chmod`s whatever `path` it is given, so pass the application's own data folder and never a
/// shared one such as the home directory.
pub fn create_private_dir(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    make_dir(path)?;
    tighten_dir(path)
}

#[cfg(unix)]
fn make_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    match std::fs::DirBuilder::new().mode(DIR_MODE).create(path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists && path.is_dir() => Ok(()),
        other => other,
    }
}

#[cfg(not(unix))]
fn make_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)
}

/// Like [`create_private_dir`] for a folder *inside* the data folder (`logs`, `whatsapp-sessions`,
/// ...): the path must not be a symlink, so a link planted in the data folder cannot make the
/// `chmod` (or the files created later) land outside it. Only `path` itself is forced to `0700`:
/// create each level of a nested path with its own call.
pub fn create_private_subdir(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "refusing to use the symlink {} as a private folder",
                    path.display()
                ),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    create_private_dir(path)
}

/// Opens (creating it when missing) a file that other users must not read, such as a lock file.
///
/// `read` / `write` are the access the caller needs; the file is never truncated. On Unix it is
/// created `0600` whatever the umask, a symlink in its place is refused (`O_NOFOLLOW`), and a file an
/// earlier build left with wider modes is tightened through the open descriptor.
pub fn open_private_file(path: &Path, read: bool, write: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(read).write(write).create(true).truncate(false);
    private_open_flags(&mut options);
    let file = options.open(path)?;
    tighten_open_file(&file)?;
    Ok(file)
}

/// Makes an existing file owner-only (`0600`). A missing file is not an error. Use it for files a
/// library creates itself (daily log files), where the mode cannot be chosen at creation.
pub fn secure_file(path: &Path) -> io::Result<()> {
    tighten_file(path)
}

#[cfg(unix)]
fn private_open_flags(options: &mut OpenOptions) {
    use std::os::unix::fs::OpenOptionsExt;
    options.mode(FILE_MODE).custom_flags(libc::O_NOFOLLOW);
}

#[cfg(not(unix))]
fn private_open_flags(_options: &mut OpenOptions) {}

#[cfg(unix)]
fn tighten_open_file(file: &File) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(std::fs::Permissions::from_mode(FILE_MODE))
}

#[cfg(not(unix))]
fn tighten_open_file(_file: &File) -> io::Result<()> {
    Ok(())
}

/// Makes the database file and its `-wal` / `-shm` files owner-only. The database file is created
/// empty with `0600` when it does not exist yet, so SQLite (which gives the sidecar files the mode
/// of the database) never creates a world-readable file. A sidecar that does not exist is skipped.
pub fn secure_database(db_path: &Path) -> io::Result<()> {
    create_private_file(db_path)?;
    for path in database_files(db_path) {
        tighten_file(&path)?;
    }
    Ok(())
}

/// The database file and the two files WAL mode keeps beside it.
fn database_files(db_path: &Path) -> [PathBuf; 3] {
    let with_suffix = |suffix: &str| {
        let mut name = db_path.as_os_str().to_os_string();
        name.push(suffix);
        PathBuf::from(name)
    };
    [
        db_path.to_path_buf(),
        with_suffix("-wal"),
        with_suffix("-shm"),
    ]
}

/// Creates an empty file with `0600` unless it exists; never truncates.
#[cfg(unix)]
fn create_private_file(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(FILE_MODE)
        .open(path)
        .map(drop)
}

#[cfg(not(unix))]
fn create_private_file(_path: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn tighten_dir(path: &Path) -> io::Result<()> {
    set_mode(path, DIR_MODE)
}

#[cfg(not(unix))]
fn tighten_dir(_path: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn tighten_file(path: &Path) -> io::Result<()> {
    set_mode(path, FILE_MODE)
}

#[cfg(not(unix))]
fn tighten_file(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// Sets `mode` on `path` when it has any group or other bit; a missing file is not an error.
#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let current = match std::fs::metadata(path) {
        Ok(meta) => meta.permissions().mode(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if current & 0o077 == 0 && current & 0o777 == mode {
        return Ok(());
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    pub(crate) fn mode_of(path: &Path) -> u32 {
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777
    }

    fn set(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("chmod");
    }

    #[test]
    fn a_new_data_folder_is_0700_and_its_parent_keeps_the_default() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join("share").join("rustsale-v4");
        create_private_dir(&dir).expect("create");
        assert_eq!(mode_of(&dir), 0o700);
        assert_ne!(mode_of(dir.parent().expect("parent")), 0o700);
    }

    #[test]
    fn an_existing_wide_data_folder_is_tightened_and_its_content_kept() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join("rustsale-v4");
        std::fs::create_dir(&dir).expect("mkdir");
        set(&dir, 0o755);
        std::fs::write(dir.join("keep.txt"), b"x").expect("write");
        create_private_dir(&dir).expect("create");
        assert_eq!(mode_of(&dir), 0o700);
        assert!(dir.join("keep.txt").exists());
    }

    #[test]
    fn a_file_in_place_of_the_folder_is_an_error() {
        let root = tempfile::tempdir().expect("tempdir");
        let path = root.path().join("rustsale-v4");
        std::fs::write(&path, b"x").expect("write");
        assert!(create_private_dir(&path).is_err());
    }

    #[test]
    fn a_new_database_file_is_created_0600_and_stays_empty() {
        let root = tempfile::tempdir().expect("tempdir");
        let db = root.path().join("rustsale.db");
        secure_database(&db).expect("secure");
        assert_eq!(mode_of(&db), 0o600);
        assert_eq!(std::fs::metadata(&db).expect("meta").len(), 0);
    }

    #[test]
    fn existing_database_files_are_tightened_to_0600_without_changing_their_content() {
        let root = tempfile::tempdir().expect("tempdir");
        let db = root.path().join("rustsale.db");
        for (name, body) in [
            ("rustsale.db", "db"),
            ("rustsale.db-wal", "wal"),
            ("rustsale.db-shm", "shm"),
        ] {
            let path = root.path().join(name);
            std::fs::write(&path, body).expect("write");
            set(&path, 0o644);
        }
        secure_database(&db).expect("secure");
        for (name, body) in [
            ("rustsale.db", "db"),
            ("rustsale.db-wal", "wal"),
            ("rustsale.db-shm", "shm"),
        ] {
            let path = root.path().join(name);
            assert_eq!(mode_of(&path), 0o600, "{name}");
            assert_eq!(std::fs::read_to_string(&path).expect("read"), body);
        }
    }

    #[test]
    fn a_missing_wal_and_shm_are_skipped() {
        let root = tempfile::tempdir().expect("tempdir");
        let db = root.path().join("rustsale.db");
        secure_database(&db).expect("secure");
        assert!(!root.path().join("rustsale.db-wal").exists());
        assert!(!root.path().join("rustsale.db-shm").exists());
    }

    /// The end to end case of the issue: a real SQLite database in WAL mode, opened through the
    /// same `init_db` as the core, leaves the file and both sidecars at `0600`.
    #[test]
    fn a_wal_database_and_its_sidecars_are_0600_after_start() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join("rustsale-v4");
        create_private_dir(&dir).expect("dir");
        let db = dir.join("rustsale.db");
        secure_database(&db).expect("secure");
        let conn = crate::db::init_db(db.to_str().expect("utf8")).expect("init");
        conn.execute(
            "INSERT INTO app_metadata (key, value) VALUES ('perm_test', '1')",
            [],
        )
        .expect("write");
        secure_database(&db).expect("secure again");
        assert_eq!(mode_of(&dir), 0o700);
        for suffix in ["", "-wal", "-shm"] {
            let path = dir.join(format!("rustsale.db{suffix}"));
            assert!(
                path.exists(),
                "{suffix} exists while the connection is open"
            );
            assert_eq!(mode_of(&path), 0o600, "{suffix}");
        }
    }

    /// Sets the process `umask` to `0022` (the default of a desktop session and of CI) for the life
    /// of the guard and restores the previous one. Serialised: the umask is process-wide.
    pub(crate) struct Umask022 {
        previous: rustix::fs::Mode,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    static UMASK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    impl Umask022 {
        pub(crate) fn set() -> Self {
            let lock = UMASK_LOCK
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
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

    #[test]
    fn a_subdir_is_0700_under_umask_022_and_an_old_0755_one_is_tightened() {
        let _umask = Umask022::set();
        let root = tempfile::tempdir().expect("tempdir");
        let fresh = root.path().join("logs");
        create_private_subdir(&fresh).expect("create");
        assert_eq!(mode_of(&fresh), 0o700);

        let old = root.path().join("whatsapp-sessions");
        std::fs::create_dir(&old).expect("mkdir");
        set(&old, 0o755);
        std::fs::write(old.join("keep.db"), b"x").expect("write");
        create_private_subdir(&old).expect("create");
        assert_eq!(mode_of(&old), 0o700);
        assert!(old.join("keep.db").exists());
    }

    #[test]
    fn a_symlink_is_refused_as_a_private_subdir_and_its_target_is_untouched() {
        let root = tempfile::tempdir().expect("tempdir");
        let target = root.path().join("elsewhere");
        std::fs::create_dir(&target).expect("mkdir");
        set(&target, 0o755);
        let link = root.path().join("logs");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
        assert!(create_private_subdir(&link).is_err());
        assert_eq!(mode_of(&target), 0o755);
    }

    #[test]
    fn a_private_file_is_0600_under_umask_022_and_an_old_0644_one_is_tightened() {
        let _umask = Umask022::set();
        let root = tempfile::tempdir().expect("tempdir");
        let fresh = root.path().join("fresh.lock");
        open_private_file(&fresh, true, true).expect("open");
        assert_eq!(mode_of(&fresh), 0o600);

        let old = root.path().join("old.lock");
        std::fs::write(&old, b"keep").expect("write");
        set(&old, 0o644);
        open_private_file(&old, false, true).expect("open");
        assert_eq!(mode_of(&old), 0o600);
        assert_eq!(std::fs::read(&old).expect("read"), b"keep");
    }

    #[test]
    fn a_symlink_is_refused_as_a_private_file() {
        let root = tempfile::tempdir().expect("tempdir");
        let target = root.path().join("target.txt");
        std::fs::write(&target, b"x").expect("write");
        set(&target, 0o644);
        let link = root.path().join("engine.lock");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
        assert!(open_private_file(&link, true, true).is_err());
        assert_eq!(mode_of(&target), 0o644);
    }

    #[test]
    fn secure_file_tightens_an_existing_file_and_skips_a_missing_one() {
        let root = tempfile::tempdir().expect("tempdir");
        let file = root.path().join("app.jsonl.2026-12-13");
        std::fs::write(&file, b"{}").expect("write");
        set(&file, 0o644);
        secure_file(&file).expect("secure");
        assert_eq!(mode_of(&file), 0o600);
        secure_file(&root.path().join("missing")).expect("missing is fine");
    }
}
