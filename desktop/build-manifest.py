"""Generate release-manifest.json for incremental desktop updates."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app_updater import VIEWER_PATH_TO_MODEL_ID

VIEWER_DIR = ROOT / "modified" / "viewer"
EXCLUDE_TOP = {"tests", "build.sh", "package.json", "serve.sh"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def build_manifest(
    version: str | None = None,
    min_shell_version: str | None = None,
    changelog: list[str] | None = None,
    output: Path | None = None,
) -> dict:
    app_ver_path = ROOT / "app-version.json"
    app_ver = json.loads(app_ver_path.read_text(encoding="utf-8")) if app_ver_path.is_file() else {}
    ver = version or app_ver.get("version") or "0.2.0"
    min_shell = min_shell_version or app_ver.get("shellVersion") or ver

    files: dict[str, dict] = {}
    for path in sorted(VIEWER_DIR.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(VIEWER_DIR).as_posix()
        if rel.split("/")[0] in EXCLUDE_TOP:
            continue
        if rel in VIEWER_PATH_TO_MODEL_ID:
            continue
        files[rel] = {
            "size": path.stat().st_size,
            "sha256": sha256_file(path),
        }

    content_digest = hashlib.sha256()
    for rel in sorted(files):
        content_digest.update(f"{rel}:{files[rel]['sha256']}\n".encode("utf-8"))

    manifest = {
        "format": "killfield-tas-release-manifest",
        "schema": 1,
        "version": ver,
        "minShellVersion": min_shell,
        "contentHash": content_digest.hexdigest(),
        "releasedAt": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "changelog": changelog or [
            "桌面端实验版：支持无黑框 WebView2 原生窗口、文件级增量热更新与大模型按需断点续传下载。",
        ],
        "fileBaseUrls": {
            "gitee": "https://gitee.com/L_Shy_P/killfield-tas/raw/main/modified/viewer",
            "hf-mirror": "https://hf-mirror.com/spaces/L-Shy-P/Killfield-TAS/resolve/main",
            "huggingface": "https://huggingface.co/spaces/L-Shy-P/Killfield-TAS/resolve/main",
            "github": "https://raw.githubusercontent.com/L-Shy-P/Killfield-TAS/main/modified/viewer",
        },
        "files": files,
    }
    if output:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Build release-manifest.json for Killfield TAS incremental updates")
    parser.add_argument("--version", default=None)
    parser.add_argument("--min-shell-version", default=None)
    parser.add_argument("--changelog", action="append", default=None, help="Changelog line or 'type:text' (feat|ux|fix|perf)")
    parser.add_argument("--changelog-json", default=None, help="Path to JSON file containing changelog array")
    parser.add_argument("--output", default=str(ROOT / "desktop" / "release-manifest.json"))
    parser.add_argument("--also-root", action="store_true", help="Also write repo-root release-manifest.json for OTA discovery")
    args = parser.parse_args()
    parsed_log = None
    if args.changelog_json:
        parsed_log = json.loads(Path(args.changelog_json).read_text(encoding="utf-8"))
    elif args.changelog:
        parsed_log = []
        for entry in args.changelog:
            if ":" in entry and entry.split(":", 1)[0].strip().lower() in ("feat", "ux", "fix", "perf"):
                kind, text = entry.split(":", 1)
                parsed_log.append({"type": kind.strip().lower(), "text": text.strip()})
            else:
                parsed_log.append(entry)
    manifest = build_manifest(
        version=args.version,
        min_shell_version=args.min_shell_version,
        changelog=parsed_log,
        output=Path(args.output),
    )
    total_bytes = sum(v["size"] for v in manifest["files"].values())
    print(f"Generated {args.output}: v{manifest['version']}, {len(manifest['files'])} files, {total_bytes / (1024*1024):.2f} MB total")
    if args.also_root:
        root_out = ROOT / "release-manifest.json"
        if root_out.resolve() != Path(args.output).resolve():
            root_out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"Generated {root_out}: synced copy")


if __name__ == "__main__":
    main()
