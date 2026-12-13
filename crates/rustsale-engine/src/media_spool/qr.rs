//! WhatsApp QR PNG spool renderer (`<data_dir>/qr-spool/wa-<hash>.png`, RS-V4 #184).
//!
//! Enforces `ARCHITECTURE.md` §3b rule 4:
//! - Encodes `qrRaw` (non-empty, `<= 2331 B`) to PNG using the repository's existing `qrcode` +
//!   `image` crates and writes an owner-only (`0600`) file inside `<data_dir>/qr-spool/` (`0700`),
//!   refusing symlinks via `symlink_metadata` + `O_NOFOLLOW`.
//! - Zero base64 payloads cross the NDJSON stdout boundary.
//! - Previous `wa-*.png` files are unlinked when replaced by a newer QR code, when swept on
//!   engine startup (`register`), and when [`WaQrSpoolTracker`] is dropped on engine shutdown.
//! - Never touches `zalo-qr-*.png` files managed by `zalo_ops`.

use crate::dispatch::OpError;
use crate::media_spool::containment::{
    enforce_dir_mode_0700, ensure_private_non_symlink_dir, resolve_contained_file,
    sha256_prefix_hex, write_private_file_atomic,
};
use crate::proto::{ERR_INTERNAL, ERR_INVALID_REQUEST};
use image::ImageEncoder as _;
use qrcode::{EcLevel, QrCode};
use rustsale_core::data_perms::create_private_dir;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// Shared private QR spool directory under `data_dir` (`0700` on Unix, same folder as `zalo_ops`).
pub const QR_SPOOL_DIR: &str = "qr-spool";

/// Filename prefix for spooled WhatsApp QR PNGs.
pub const WA_QR_FILE_PREFIX: &str = "wa-";

/// Temporary file prefix used during atomic writes of WhatsApp QR PNGs.
const WA_QR_TMP_PREFIX: &str = ".wa-tmp-";

/// Filename suffix for spooled WhatsApp QR PNGs.
pub const WA_QR_FILE_SUFFIX: &str = ".png";

/// How wide one QR module is drawn, in pixels (matches `native/src/qr.rs`).
const MODULE_PIXELS: u32 = 6;

/// Maximum bytes a QR code can hold (version 40, error correction M, byte mode; matches `native/src/qr.rs`).
pub const MAX_WA_QR_BYTES: usize = 2_331;

/// Tracks active WhatsApp QR PNG files created during this engine session so replaced files are
/// unlinked immediately and remaining files are removed cleanly on shutdown / drop.
#[derive(Default)]
pub(crate) struct WaQrSpoolTracker {
    active: Mutex<Vec<PathBuf>>,
}

impl WaQrSpoolTracker {
    /// Records `next` as the current WhatsApp QR file and removes any previously tracked `wa-*.png`
    /// file at a different path.
    pub(crate) fn replace(&self, next: PathBuf) {
        let mut guard = self.active.lock().unwrap_or_else(PoisonError::into_inner);
        for old in guard.drain(..) {
            if old != next {
                let _ = fs::remove_file(&old);
            }
        }
        guard.push(next);
    }

    /// Removes all tracked WhatsApp QR files (for explicit cancellation or shutdown).
    pub(crate) fn clear(&self) {
        let mut guard = self.active.lock().unwrap_or_else(PoisonError::into_inner);
        for path in guard.drain(..) {
            let _ = fs::remove_file(&path);
        }
    }
}

impl Drop for WaQrSpoolTracker {
    fn drop(&mut self) {
        self.clear();
    }
}

/// Ensures `<data_dir>/qr-spool` exists as a non-symlink `0700` directory and sweeps any orphan
/// `wa-*.png` and `.wa-tmp-*` regular files left over from prior runs. Leaves `zalo-qr-*.png`
/// files untouched.
pub fn sweep_whatsapp_qr_spool(data_dir: &Path) {
    let spool = data_dir.join(QR_SPOOL_DIR);
    match fs::symlink_metadata(&spool) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                eprintln!(
                    "rustsale-engine: refusing to sweep non-directory/symlink {QR_SPOOL_DIR} at {}",
                    spool.display()
                );
                return;
            }
            enforce_dir_mode_0700(&spool);
            if let Ok(entries) = fs::read_dir(&spool) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Ok(entry_meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if entry_meta.file_type().is_symlink() || !entry_meta.file_type().is_file() {
                        continue;
                    }
                    let name = entry.file_name();
                    let Some(name_str) = name.to_str() else {
                        continue;
                    };
                    let is_wa_png = name_str.starts_with(WA_QR_FILE_PREFIX)
                        && name_str.ends_with(WA_QR_FILE_SUFFIX);
                    let is_wa_tmp = name_str.starts_with(WA_QR_TMP_PREFIX);
                    if is_wa_png || is_wa_tmp {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Err(create_err) = create_private_dir(&spool) {
                eprintln!(
                    "rustsale-engine: could not create {QR_SPOOL_DIR} at {}: {create_err}",
                    spool.display()
                );
            }
        }
        Err(err) => {
            eprintln!(
                "rustsale-engine: could not inspect {QR_SPOOL_DIR} at {}: {err}",
                spool.display()
            );
        }
    }
}

/// Encodes `qr_raw` as a grayscale PNG image (`EcLevel::M`, 6 px/module, quiet zone enabled).
pub(crate) fn render_whatsapp_qr_png(qr_raw: &str) -> Result<Vec<u8>, OpError> {
    if qr_raw.trim().is_empty() {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: String::from("the QR content is empty"),
        });
    }
    if qr_raw.len() > MAX_WA_QR_BYTES {
        return Err(OpError::Coded {
            code: ERR_INVALID_REQUEST,
            message: format!(
                "the QR content is too long: {} bytes, at most {MAX_WA_QR_BYTES}",
                qr_raw.len()
            ),
        });
    }

    let code =
        QrCode::with_error_correction_level(qr_raw.as_bytes(), EcLevel::M).map_err(|_| {
            OpError::Coded {
                code: ERR_INVALID_REQUEST,
                message: String::from("cannot encode the QR content"),
            }
        })?;

    let image = code
        .render::<image::Luma<u8>>()
        .quiet_zone(true)
        .module_dimensions(MODULE_PIXELS, MODULE_PIXELS)
        .build();
    let (width, height) = image.dimensions();
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(image.as_raw(), width, height, image::ExtendedColorType::L8)
        .map_err(|err| {
            eprintln!("rustsale-engine: failed to encode QR PNG image: {err}");
            OpError::Coded {
                code: ERR_INTERNAL,
                message: String::from("cannot encode the QR PNG image"),
            }
        })?;
    Ok(png)
}

/// Renders `qr_raw` to PNG and writes it atomically (`0600`) into `<data_dir>/qr-spool/wa-<hash>.png`
/// (`0700`), refusing symlinks and verifying containment.
pub(crate) fn write_whatsapp_qr_png(
    data_dir: &Path,
    qr_raw: &str,
    tracker: &WaQrSpoolTracker,
) -> Result<PathBuf, OpError> {
    let png_bytes = render_whatsapp_qr_png(qr_raw)?;
    let canonical_spool =
        ensure_private_non_symlink_dir(&data_dir.join(QR_SPOOL_DIR), QR_SPOOL_DIR)?;

    let hash16 = sha256_prefix_hex(qr_raw.as_bytes());
    let file_name = format!("{WA_QR_FILE_PREFIX}{hash16}{WA_QR_FILE_SUFFIX}");
    let target = canonical_spool.join(file_name);

    write_private_file_atomic(&canonical_spool, &target, WA_QR_TMP_PREFIX, &png_bytes)?;
    let (verified, _) = resolve_contained_file(&target, &canonical_spool)?;
    tracker.replace(verified.clone());
    Ok(verified)
}
