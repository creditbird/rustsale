#!/usr/bin/env python3
"""Compute a content hash of Rust build inputs and preserve their mtimes across CI runs.

GitHub's `actions/checkout` gives every checked-out file a fresh mtime, which causes Cargo
to invalidate its `.fingerprint` and recompile `rustsale-core` / `nsh-app-rustsale` even
when only TSX files changed. By recording `(sha256, mtime_ns)` in the cached target dir
and restoring mtimes only for files whose SHA-256 matches byte-for-byte, unchanged Rust
crates remain 100% fresh while any 1-byte Rust change keeps its fresh mtime and rebuilds.

Subcommands:
  hash                    Print a 32-hex SHA-256 digest of all Rust build inputs.
  save <manifest.json>    Record `(sha256, mtime_ns)` for all Rust build inputs.
  restore <manifest.json> Restore `mtime_ns` for unchanged inputs (no-op if missing).
  self-test               Run quick in-memory/tempdir verification.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

# Single source of truth for all inputs that affect building `nsh-app-rustsale`
# (and its describe/test runners). Kept in sync with `native/Cargo.toml`,
# `native/build.rs`, `native/src/runtime.rs` (`include_str!`), and `.cargo/config.toml`.
INPUT_DIRS = (
    "crates/rustsale-core",
    "crates/zca-rs",
    "native/src",
    "native/abi_bridge",
    "vendor",
)

INPUT_FILES = (
    ".cargo/config.toml",
    "native/Cargo.toml",
    "native/Cargo.lock",
    "native/build.rs",
    "native/build_env.rs",
    "native/nsh.json",
    "app/nsh.json",
)

SKIP_DIR_NAMES = {"target", ".nsh", ".git", "node_modules", "__pycache__"}


def iter_rust_inputs(root: Path) -> list[Path]:
    files: set[Path] = set()
    for rel in INPUT_FILES:
        p = root / rel
        if p.is_file():
            files.add(p)
    for rel_dir in INPUT_DIRS:
        base = root / rel_dir
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
            for name in sorted(filenames):
                p = Path(dirpath) / name
                if p.is_file():
                    files.add(p)
    return sorted(files, key=lambda p: p.relative_to(root).as_posix())


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def compute_tree_hash(root: Path) -> str:
    h = hashlib.sha256()
    for p in iter_rust_inputs(root):
        rel = p.relative_to(root).as_posix()
        digest = sha256_file(p)
        h.update(f"{rel}\0{digest}\n".encode("utf-8"))
    return h.hexdigest()[:32]


def save_manifest(root: Path, manifest_path: Path) -> int:
    entries: dict[str, dict[str, object]] = {}
    for p in iter_rust_inputs(root):
        rel = p.relative_to(root).as_posix()
        st = p.stat()
        entries[rel] = {
            "sha256": sha256_file(p),
            "mtime_ns": st.st_mtime_ns,
        }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = manifest_path.with_suffix(manifest_path.suffix + ".tmp")
    tmp.write_text(json.dumps(entries, sort_keys=True), encoding="utf-8")
    tmp.replace(manifest_path)
    print(f"Saved mtimes for {len(entries)} Rust input files to {manifest_path}")
    return len(entries)


def restore_manifest(root: Path, manifest_path: Path) -> tuple[int, int]:
    if not manifest_path.is_file():
        print(f"No mtime manifest at {manifest_path}; leaving checkout mtimes untouched")
        return (0, 0)
    try:
        entries = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"Ignoring unreadable mtime manifest {manifest_path}: {exc}")
        return (0, 0)

    restored = 0
    changed = 0
    for p in iter_rust_inputs(root):
        rel = p.relative_to(root).as_posix()
        prev = entries.get(rel)
        if not isinstance(prev, dict):
            changed += 1
            continue
        if sha256_file(p) == prev.get("sha256") and isinstance(prev.get("mtime_ns"), int):
            mtime_ns = prev["mtime_ns"]
            os.utime(p, ns=(mtime_ns, mtime_ns))
            restored += 1
        else:
            changed += 1
    print(
        f"Restored mtimes for {restored} unchanged Rust input files "
        f"({changed} modified/new left with checkout mtime)"
    )
    return (restored, changed)


def self_test() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        (root / "native/src").mkdir(parents=True)
        a = root / "native/src/a.rs"
        b = root / "native/src/b.rs"
        a.write_text("pub fn a() {}\n", encoding="utf-8")
        b.write_text("pub fn b() {}\n", encoding="utf-8")
        old_ns = 1_700_000_000_000_000_000
        os.utime(a, ns=(old_ns, old_ns))
        os.utime(b, ns=(old_ns, old_ns))

        manifest = root / ".nsh-target/.ci-rust-mtimes.json"
        h1 = compute_tree_hash(root)
        assert save_manifest(root, manifest) == 2

        # Simulate fresh checkout: bump mtime on both, modify b
        new_ns = 1_800_000_000_000_000_000
        os.utime(a, ns=(new_ns, new_ns))
        b.write_text("pub fn b() -> u32 { 1 }\n", encoding="utf-8")
        os.utime(b, ns=(new_ns, new_ns))

        h2 = compute_tree_hash(root)
        assert h1 != h2, "hash must change when b.rs changes"

        restored, changed = restore_manifest(root, manifest)
        assert (restored, changed) == (1, 1), f"unexpected counts: {(restored, changed)}"
        assert a.stat().st_mtime_ns == old_ns, "unchanged file must restore old mtime"
        assert b.stat().st_mtime_ns == new_ns, "modified file must keep new mtime"
    print("ci-rust-mtimes.py self-test OK")


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("usage: ci-rust-mtimes.py <hash|save <file>|restore <file>|self-test>", file=sys.stderr)
        return 2
    cmd = argv[1]
    if cmd == "self-test":
        self_test()
        return 0
    root = Path(__file__).resolve().parents[2]
    if cmd == "hash":
        print(compute_tree_hash(root))
        return 0
    if cmd == "save" and len(argv) == 3:
        save_manifest(root, Path(argv[2]))
        return 0
    if cmd == "restore" and len(argv) == 3:
        restore_manifest(root, Path(argv[2]))
        return 0
    print("usage: ci-rust-mtimes.py <hash|save <file>|restore <file>|self-test>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
