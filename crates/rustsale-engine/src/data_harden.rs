//! Owner-only permissions for what already sits in the data folder when the engine starts.
//!
//! The NSH runner creates `logs/`, `logs/app.log` and `storage.json` with the default modes (`0755` /
//! `0644` under the usual `0022` umask) before the first op runs, and `CoreHost` only starts
//! `rustsale_core::Core` (which tightens its own folders) on the first op that needs it. This pass
//! closes that gap right after `engine.lock` is taken: the data folder and the known subfolders
//! become `0700`, the regular files inside them and the known top-level files become `0600`.
//!
//! Symlinks are never followed: a link in place of a folder or file is reported and left alone.

use rustsale_core::data_perms::{
    create_private_dir, create_private_subdir, secure_database, secure_file,
};
use std::fs;
use std::io;
use std::path::Path;

/// Subfolders of the data folder that hold customer data. Only those that exist are touched.
pub const PRIVATE_SUBDIRS: [&str; 8] = [
    "logs",
    "attachments-spool",
    "attachment-spool",
    "import-spool",
    "qr-spool",
    "google-maps-profiles",
    "whatsapp-sessions",
    "administrative-catalog",
];

/// Subfolder whose content is a browser profile tree: only the folder itself is tightened.
const PROFILE_TREE: &str = "google-maps-profiles";

/// Top-level files made `0600` when they exist (never created here).
pub const PRIVATE_FILES: [&str; 2] = ["storage.json", "rustsale.instance.lock"];

/// Top-level SQLite database tightened with its `-wal` / `-shm` files when it exists.
pub const DATABASE_FILE: &str = "rustsale.db";

/// Tightens the data folder at engine start.
///
/// Returns what could not be tightened (one line each, best effort: a single odd entry must not stop
/// the engine). The data folder itself must be tightenable.
///
/// # Errors
/// The error of making `data_dir` itself `0700`.
pub fn harden_data_dir(data_dir: &Path) -> io::Result<Vec<String>> {
    create_private_dir(data_dir)?;
    let mut problems = Vec::new();

    for name in PRIVATE_SUBDIRS {
        let dir = data_dir.join(name);
        match fs::symlink_metadata(&dir) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                problems.push(format!("{}: {error}", dir.display()));
                continue;
            }
        }
        if let Err(error) = create_private_subdir(&dir) {
            problems.push(format!("{}: {error}", dir.display()));
            continue;
        }
        if name != PROFILE_TREE {
            secure_files_in(&dir, &mut problems);
        }
    }

    for name in PRIVATE_FILES {
        let file = data_dir.join(name);
        if is_regular_file(&file) {
            if let Err(error) = secure_file(&file) {
                problems.push(format!("{}: {error}", file.display()));
            }
        }
    }

    let database = data_dir.join(DATABASE_FILE);
    if is_regular_file(&database) {
        if let Err(error) = secure_database(&database) {
            problems.push(format!("{}: {error}", database.display()));
        }
    }
    Ok(problems)
}

/// Makes every regular file directly inside `dir` owner-only (symlinks and subfolders are skipped).
fn secure_files_in(dir: &Path, problems: &mut Vec<String>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            problems.push(format!("{}: {error}", dir.display()));
            return;
        }
    };
    for entry in entries.flatten() {
        // `DirEntry::file_type` does not follow symlinks.
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        if let Err(error) = secure_file(&entry.path()) {
            problems.push(format!("{}: {error}", entry.path().display()));
        }
    }
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::test_perms::{mode_of, Umask022};
    use std::os::unix::fs::PermissionsExt;

    fn chmod(path: &Path, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
    }

    fn file(path: &Path, mode: u32) {
        fs::write(path, b"x").expect("write");
        chmod(path, mode);
    }

    fn dir(path: &Path, mode: u32) {
        fs::create_dir_all(path).expect("mkdir");
        chmod(path, mode);
    }

    #[test]
    fn cold_start_tightens_what_the_runner_and_older_builds_left_under_umask_022() {
        let _umask = Umask022::set();
        let root = tempfile::tempdir().expect("tempdir");
        let data = root.path();
        chmod(data, 0o755);

        // What the runner creates before any op runs, plus leftovers of older builds.
        dir(&data.join("logs"), 0o755);
        file(&data.join("logs/app.log"), 0o644);
        file(&data.join("logs/app.jsonl.2026-12-01"), 0o644);
        file(&data.join("storage.json"), 0o644);
        file(&data.join("rustsale.instance.lock"), 0o644);
        file(&data.join("rustsale.db"), 0o644);
        file(&data.join("rustsale.db-wal"), 0o644);
        dir(&data.join("whatsapp-sessions"), 0o755);
        file(&data.join("whatsapp-sessions/a.db"), 0o644);
        file(&data.join("whatsapp-sessions/a.db-wal"), 0o644);
        dir(&data.join("attachments-spool"), 0o755);
        file(&data.join("attachments-spool/stage-1.dat"), 0o644);
        dir(&data.join("google-maps-profiles/job/profile"), 0o755);
        chmod(&data.join("google-maps-profiles"), 0o755);

        let problems = harden_data_dir(data).expect("harden");
        assert!(problems.is_empty(), "{problems:?}");

        for folder in ["", "logs", "whatsapp-sessions", "attachments-spool"] {
            assert_eq!(mode_of(&data.join(folder)), 0o700, "{folder}");
        }
        assert_eq!(mode_of(&data.join("google-maps-profiles")), 0o700);
        // The browser profile tree below it is Core's business, not this pass.
        assert_eq!(mode_of(&data.join("google-maps-profiles/job")), 0o755);
        for name in [
            "logs/app.log",
            "logs/app.jsonl.2026-12-01",
            "storage.json",
            "rustsale.instance.lock",
            "rustsale.db",
            "rustsale.db-wal",
            "whatsapp-sessions/a.db",
            "whatsapp-sessions/a.db-wal",
            "attachments-spool/stage-1.dat",
        ] {
            assert_eq!(mode_of(&data.join(name)), 0o600, "{name}");
        }

        // A second run changes nothing and reports nothing.
        assert!(harden_data_dir(data).expect("again").is_empty());
    }

    #[test]
    fn cold_start_creates_nothing_that_is_missing() {
        let _umask = Umask022::set();
        let root = tempfile::tempdir().expect("tempdir");
        assert!(harden_data_dir(root.path()).expect("harden").is_empty());
        assert_eq!(fs::read_dir(root.path()).expect("read").count(), 0);
    }

    #[test]
    fn cold_start_never_follows_a_symlink() {
        let _umask = Umask022::set();
        let root = tempfile::tempdir().expect("tempdir");
        let data = root.path().join("data");
        dir(&data, 0o755);
        let outside = root.path().join("outside");
        dir(&outside, 0o755);
        let outside_file = root.path().join("outside.txt");
        file(&outside_file, 0o644);

        std::os::unix::fs::symlink(&outside, data.join("qr-spool")).expect("link dir");
        dir(&data.join("logs"), 0o755);
        std::os::unix::fs::symlink(&outside_file, data.join("logs/link.log")).expect("link file");
        std::os::unix::fs::symlink(&outside_file, data.join("storage.json")).expect("link top");

        let problems = harden_data_dir(&data).expect("harden");
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert!(problems[0].contains("qr-spool"), "{problems:?}");
        assert_eq!(mode_of(&outside), 0o755);
        assert_eq!(mode_of(&outside_file), 0o644);
        assert_eq!(mode_of(&data.join("logs")), 0o700);
    }
}
