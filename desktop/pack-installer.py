"""Pack single-file Killfield TAS custom WebView2 installer (KFSETUP1 format).

Binary layout:
  [stub.exe]
  [zlib stream 1: UI bundle -> installer-ui.exe + WebView2Loader.dll]
  [zlib stream 2: App bundle -> Killfield TAS.exe + WebView2Loader.dll + resources/app/...]
  [40-byte footer: b'KFSETUP1' + ui_offset(u64) + ui_len(u64) + app_offset(u64) + app_len(u64)]
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import struct
import tempfile
import zlib

FOOTER_MAGIC = b"KFSETUP1"
INSTALL_HASHES_REL = "resources/app/install-hashes.json"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def build_install_hashes_manifest(entries: list[tuple[str, Path]], version: str) -> dict:
    files: dict[str, str] = {}
    for rel, src in entries:
        if rel == INSTALL_HASHES_REL:
            continue
        files[rel] = sha256_file(src)
    digest = hashlib.sha256()
    for rel in sorted(files):
        digest.update(f"{rel}:{files[rel]}\n".encode("utf-8"))
    return {
        "format": "killfield-tas-install-hashes",
        "schema": 1,
        "version": version,
        "contentHash": digest.hexdigest(),
        "files": files,
    }


def pack_zlib_entries(entries: list[tuple[str, Path]], level: int = 9) -> tuple[bytes, int, int]:
    """Serialize (rel_posix_path, src_path) list into a single zlib-compressed stream."""
    total_files = len(entries)
    total_bytes = sum(src.stat().st_size for _, src in entries)

    comp = zlib.compressobj(level=level)
    chunks: list[bytes] = []
    chunks.append(comp.compress(struct.pack("<IQ", total_files, total_bytes)))

    for rel, src in entries:
        rel_bytes = rel.encode("utf-8")
        if len(rel_bytes) > 65535:
            raise ValueError(f"Path too long: {rel}")
        size = src.stat().st_size
        chunks.append(comp.compress(struct.pack("<H", len(rel_bytes))))
        chunks.append(comp.compress(rel_bytes))
        chunks.append(comp.compress(struct.pack("<Q", size)))
        with src.open("rb") as fh:
            while True:
                block = fh.read(256 * 1024)
                if not block:
                    break
                chunks.append(comp.compress(block))

    chunks.append(comp.flush())
    return b"".join(chunks), total_files, total_bytes


def collect_app_entries(app_exe: Path, wv2_dll: Path, staged_app_dir: Path) -> list[tuple[str, Path]]:
    entries: list[tuple[str, Path]] = [
        ("Killfield TAS.exe", app_exe),
        ("WebView2Loader.dll", wv2_dll),
    ]
    for path in sorted(staged_app_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = "resources/app/" + path.relative_to(staged_app_dir).as_posix()
        entries.append((rel, path))
    return entries


def build_installer(
    *,
    stub_exe: Path,
    ui_exe: Path,
    wv2_dll: Path,
    app_exe: Path,
    staged_app_dir: Path,
    output_exe: Path,
) -> None:
    for label, p in [
        ("stub_exe", stub_exe),
        ("ui_exe", ui_exe),
        ("wv2_dll", wv2_dll),
        ("app_exe", app_exe),
    ]:
        if not p.is_file():
            raise FileNotFoundError(f"Missing {label}: {p}")
    if not staged_app_dir.is_dir():
        raise FileNotFoundError(f"Missing staged app dir: {staged_app_dir}")

    stub_bytes = stub_exe.read_bytes()
    ui_blob, ui_files, ui_raw = pack_zlib_entries(
        [("installer-ui.exe", ui_exe), ("WebView2Loader.dll", wv2_dll)],
        level=9,
    )
    app_entries = collect_app_entries(app_exe, wv2_dll, staged_app_dir)
    app_entries = [(rel, src) for rel, src in app_entries if rel != INSTALL_HASHES_REL]
    app_ver_path = staged_app_dir / "app-version.json"
    pkg_version = "0.0.0"
    if app_ver_path.is_file():
        try:
            pkg_version = str(json.loads(app_ver_path.read_text(encoding="utf-8")).get("version") or "0.0.0")
        except Exception:
            pass
    install_manifest = build_install_hashes_manifest(app_entries, pkg_version)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".json", delete=False) as tf:
        json.dump(install_manifest, tf, ensure_ascii=False, separators=(",", ":"))
        manifest_tmp = Path(tf.name)
    try:
        # Place install-hashes.json FIRST so the installer reads it in <2 ms without scanning the whole archive.
        ordered_entries = [(INSTALL_HASHES_REL, manifest_tmp), *app_entries]
        app_blob, app_files, app_raw = pack_zlib_entries(ordered_entries, level=9)
    finally:
        manifest_tmp.unlink(missing_ok=True)

    ui_offset = len(stub_bytes)
    ui_len = len(ui_blob)
    app_offset = ui_offset + ui_len
    app_len = len(app_blob)
    footer = FOOTER_MAGIC + struct.pack("<QQQQ", ui_offset, ui_len, app_offset, app_len)

    output_exe.parent.mkdir(parents=True, exist_ok=True)
    with output_exe.open("wb") as out:
        out.write(stub_bytes)
        out.write(ui_blob)
        out.write(app_blob)
        out.write(footer)

    final_mb = output_exe.stat().st_size / (1024 * 1024)
    print(f"Packed custom WebView2 installer: {output_exe} ({final_mb:.2f} MB)")
    print(f"  Stub: {len(stub_bytes) / 1024:.1f} KB")
    print(f"  UI bundle: {ui_files} files ({ui_raw / (1024*1024):.2f} MB -> {ui_len / (1024*1024):.2f} MB)")
    print(f"  App payload: {app_files} files ({app_raw / (1024*1024):.2f} MB -> {app_len / (1024*1024):.2f} MB)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Pack Killfield TAS single-file WebView2 installer")
    parser.add_argument("--stub-exe", required=True, type=Path)
    parser.add_argument("--ui-exe", required=True, type=Path)
    parser.add_argument("--wv2-dll", required=True, type=Path)
    parser.add_argument("--app-exe", required=True, type=Path)
    parser.add_argument("--staged-app-dir", required=True, type=Path)
    parser.add_argument("--output-exe", required=True, type=Path)
    args = parser.parse_args()
    build_installer(
        stub_exe=args.stub_exe,
        ui_exe=args.ui_exe,
        wv2_dll=args.wv2_dll,
        app_exe=args.app_exe,
        staged_app_dir=args.staged_app_dir,
        output_exe=args.output_exe,
    )


if __name__ == "__main__":
    main()
