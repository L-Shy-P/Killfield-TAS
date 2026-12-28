param(
    [switch]$DryRun,
    [switch]$SkipManifest,
    [switch]$SkipGitHub,
    [switch]$SkipGitee,
    [switch]$SkipHF,
    [string]$CommitMessage = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
    $py311 = 'C:\Users\L_Shy_P user\AppData\Local\Programs\Python\Python311\python.exe'
    $py = if (Test-Path $py311) { $py311 } else { "python" }

    if (-not $SkipManifest) {
        Write-Host "=== 1. Regenerate release-manifest.json (with SHA-256 & contentHash) ==="
        if ($DryRun) {
            Write-Host "[DryRun] Would run desktop\build-manifest.py --also-root"
        } else {
            & $py desktop\build-manifest.py --also-root
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
    }

    if (-not $SkipGitHub) {
        Write-Host "=== 2. Push GitHub (origin main) ==="
        if ($DryRun) {
            Write-Host "[DryRun] Would run: git push origin main"
        } else {
            git push origin main
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
    }

    if (-not $SkipGitee) {
        Write-Host "=== 3. Push Gitee (gitee main) ==="
        if ($DryRun) {
            Write-Host "[DryRun] Would run: git push gitee main"
        } else {
            git push gitee main
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
    }

    if (-not $SkipHF) {
        Write-Host "=== 4. Sync Hugging Face Space (L-Shy-P/Killfield-TAS) ==="
        $msg = if ($CommitMessage) { $CommitMessage } else { "Sync online Space with $(git rev-parse --short HEAD)" }
        if ($DryRun) {
            Write-Host "[DryRun] Would upload modified/viewer (excluding tests/userdata) + release-manifest.json -> L-Shy-P/Killfield-TAS"
        } else {
            $env:HF_SYNC_MSG = $msg
            & $py -c @'
import os, shutil, tempfile
from pathlib import Path
from huggingface_hub import HfApi

root = Path(".").resolve()
viewer = root / "modified" / "viewer"
exclude_top = {"tests", "build.sh", "package.json", "serve.sh"}
with tempfile.TemporaryDirectory() as tmp:
    stage = Path(tmp)
    for src in viewer.rglob("*"):
        if not src.is_file():
            continue
        rel = src.relative_to(viewer)
        if rel.parts[0] in exclude_top or "userdata" in rel.parts:
            continue
        dst = stage / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    for extra in ("release-manifest.json", "app-version.json"):
        s = root / extra
        if s.is_file():
            shutil.copy2(s, stage / extra)
    api = HfApi()
    api.upload_folder(
        repo_id="L-Shy-P/Killfield-TAS",
        repo_type="space",
        folder_path=str(stage),
        commit_message=os.environ.get("HF_SYNC_MSG", "Sync online Space"),
    )
    print("HF Space synced successfully.")
'@
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
    }
    Write-Host "Done."
} finally {
    Pop-Location
}
