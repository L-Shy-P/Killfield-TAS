"""Check the complete release inventory without depending on the source repo."""
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parent
manifest = json.loads((root / "files.sha256.json").read_text(encoding="utf-8"))
failures = []
for relative, expected in manifest.items():
    path = root / relative
    if not path.is_file():
        failures.append(f"Missing: {relative}")
    else:
        with path.open("rb") as fh:
            digest = hashlib.file_digest(fh, "sha256").hexdigest()
        if digest != expected:
            failures.append(f"Changed: {relative}")
for failure in failures:
    print(failure)
print(f"Files verified: {len(manifest) - len(failures)}/{len(manifest)}")
raise SystemExit(bool(failures))
