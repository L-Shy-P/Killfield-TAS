"""Stage lightweight (or full) Killfield TAS desktop bundle resources and generate Tauri icons."""
from __future__ import annotations

import argparse
from pathlib import Path
import shutil
import struct
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app_updater import VIEWER_PATH_TO_MODEL_ID

DESKTOP_DIR = ROOT / "desktop"
TAURI_DIR = DESKTOP_DIR / "src-tauri"
STAGE_APP_DIR = TAURI_DIR / "resources" / "app"
ICONS_DIR = TAURI_DIR / "icons"

VIEWER_EXCLUDE_TOP = {"tests", "build.sh", "package.json", "serve.sh"}
ROOT_FILES = [
    "launch.py",
    "draft_store.py",
    "local_bot_bridge.py",
    "app_updater.py",
    "app-version.json",
    "files.sha256.json",
]


def _make_ico_from_pngs(png_entries: list[tuple[int, bytes]]) -> bytes:
    """Create a valid Windows multi-size .ico embedding PNG frames (Vista+ standard)."""
    header = struct.pack("<HHH", 0, 1, len(png_entries))
    offset = 6 + 16 * len(png_entries)
    dir_entries = []
    payloads = []
    for dim, data in png_entries:
        w = 0 if dim >= 256 else dim
        h = 0 if dim >= 256 else dim
        dir_entries.append(struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(data), offset))
        payloads.append(data)
        offset += len(data)
    return header + b"".join(dir_entries) + b"".join(payloads)


def generate_icons() -> None:
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    brand_dir = ROOT / "modified" / "viewer" / "assets" / "brand"
    src_512 = brand_dir / "icon-512.png"
    src_192 = brand_dir / "icon-192.png"
    src_48 = brand_dir / "favicon-48.png"
    if not src_512.is_file():
        raise FileNotFoundError(f"Missing brand icon: {src_512}")

    # Try Pillow for crisp exact dimensions; otherwise fall back to existing brand PNGs cleanly.
    try:
        from PIL import Image
        import io

        im = Image.open(src_512).convert("RGBA")
        def _png_bytes(size: int) -> bytes:
            buf = io.BytesIO()
            im.resize((size, size), Image.Resampling.LANCZOS).save(buf, format="PNG")
            return buf.getvalue()

        p32 = _png_bytes(32)
        p128 = _png_bytes(128)
        p256 = _png_bytes(256)
        (ICONS_DIR / "32x32.png").write_bytes(p32)
        (ICONS_DIR / "128x128.png").write_bytes(p128)
        (ICONS_DIR / "128x128@2x.png").write_bytes(p256)
        (ICONS_DIR / "icon.png").write_bytes(p256)
        ico_frames = [(sz, _png_bytes(sz)) for sz in (16, 32, 48, 64, 128, 256)]
        (ICONS_DIR / "icon.ico").write_bytes(_make_ico_from_pngs(ico_frames))
        print("Generated multi-size crisp PNG & ICO icons via Pillow")
    except Exception:
        p48 = src_48.read_bytes() if src_48.is_file() else src_512.read_bytes()
        p192 = src_192.read_bytes() if src_192.is_file() else src_512.read_bytes()
        p512 = src_512.read_bytes()
        (ICONS_DIR / "32x32.png").write_bytes(p48)
        (ICONS_DIR / "128x128.png").write_bytes(p192)
        (ICONS_DIR / "128x128@2x.png").write_bytes(p512)
        (ICONS_DIR / "icon.png").write_bytes(p512)
        (ICONS_DIR / "icon.ico").write_bytes(_make_ico_from_pngs([(48, p48), (192, p192), (256, p512)]))
        print("Generated PNG-in-ICO icons from brand assets (stdlib)")


def stage_app(*, include_large_models: bool = False) -> None:
    if STAGE_APP_DIR.exists():
        shutil.rmtree(STAGE_APP_DIR)
    STAGE_APP_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Core Python launcher + updater + metadata
    for fname in ROOT_FILES:
        src = ROOT / fname
        if src.is_file():
            shutil.copy2(src, STAGE_APP_DIR / fname)

    # 1b. Headless LLM TAS CLI & agent skill docs (tiny ~130 KB)
    for rel_dir in ("tools", ".agents/skills/killfield-tas-editor"):
        src_dir = ROOT / rel_dir
        if src_dir.is_dir():
            shutil.copytree(src_dir, STAGE_APP_DIR / rel_dir)

    # 2. Embedded Python runtime (zero external Python requirement on user PCs)
    runtime_src = ROOT / "runtime"
    if runtime_src.is_dir():
        shutil.copytree(
            runtime_src,
            STAGE_APP_DIR / "runtime",
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
        )

    # 3. Viewer files (skip tests and, in lightweight mode, skip the 5 >20MB on-demand model weights)
    viewer_src = ROOT / "modified" / "viewer"
    viewer_dst = STAGE_APP_DIR / "modified" / "viewer"
    copied_files = 0
    copied_bytes = 0
    skipped_large = []
    for src in sorted(viewer_src.rglob("*")):
        if not src.is_file():
            continue
        rel = src.relative_to(viewer_src).as_posix()
        if rel.split("/")[0] in VIEWER_EXCLUDE_TOP:
            continue
        if not include_large_models and rel in VIEWER_PATH_TO_MODEL_ID:
            skipped_large.append((rel, src.stat().st_size))
            continue
        dst = viewer_dst / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied_files += 1
        copied_bytes += src.stat().st_size

    runtime_bytes = sum(p.stat().st_size for p in (STAGE_APP_DIR / "runtime").rglob("*") if p.is_file())
    total_bytes = sum(p.stat().st_size for p in STAGE_APP_DIR.rglob("*") if p.is_file())
    print(f"Staged app bundle at: {STAGE_APP_DIR}")
    print(f"  Mode: {'FULL (offline all models)' if include_large_models else 'LIGHTWEIGHT (on-demand large models)'}")
    print(f"  Viewer files: {copied_files} ({copied_bytes / (1024*1024):.1f} MB)")
    print(f"  Embedded Python runtime: {runtime_bytes / (1024*1024):.1f} MB")
    print(f"  Total staged uncompressed: {total_bytes / (1024*1024):.1f} MB")
    if skipped_large:
        skipped_mb = sum(sz for _, sz in skipped_large) / (1024 * 1024)
        print(f"  Excluded {len(skipped_large)} on-demand large models ({skipped_mb:.1f} MB saved)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Stage Tauri v2 Killfield TAS desktop bundle")
    parser.add_argument("--full", action="store_true", help="Include all 5 large AI weights (~525 MB extra)")
    args = parser.parse_args()
    generate_icons()
    stage_app(include_large_models=args.full)


if __name__ == "__main__":
    main()
