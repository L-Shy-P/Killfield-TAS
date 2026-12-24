param(
    [switch]$Full,
    [switch]$SkipNpmInstall,
    [switch]$KeepStagedResources
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
    # Prefer D: drive for large Cargo build artifacts & temp files when available (protects C: space)
    $BuildScratch = if (Test-Path "D:\") { "D:\killfield-desktop-build" } else { Join-Path $RepoRoot "desktop\.build" }
    $TargetDir = Join-Path $BuildScratch "target"
    $TmpDir = Join-Path $BuildScratch "tmp"
    New-Item -ItemType Directory -Force $TargetDir, $TmpDir | Out-Null
    $env:CARGO_TARGET_DIR = $TargetDir
    $env:TEMP = $TmpDir
    $env:TMP = $TmpDir

    Write-Host "=== 1. Stage desktop resources & icons ==="
    $py311 = 'C:\Users\L_Shy_P user\AppData\Local\Programs\Python\Python311\python.exe'
    $py = if (Test-Path $py311) { $py311 } else { Join-Path $RepoRoot "runtime\python.exe" }
    if ($Full) {
        & $py desktop\stage-bundle.py --full
    } else {
        & $py desktop\stage-bundle.py
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "=== 2. Generate release-manifest.json ==="
    & $py desktop\build-manifest.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    # Configure GNU + LLVM/LLD toolchain (fast linking & full Windows support)
    $env:RUSTUP_TOOLCHAIN = "stable-x86_64-pc-windows-gnu"
    $gnuSelfContained = Join-Path $env:USERPROFILE ".rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained"
    $gnuLibSelf = Join-Path $env:USERPROFILE ".rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\lib\self-contained"
    $rustGcc = Join-Path $gnuSelfContained "x86_64-w64-mingw32-gcc.exe"
    $llvmMingw = Get-ChildItem -Directory $BuildScratch -Filter "llvm-mingw-*" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($llvmMingw -and (Test-Path (Join-Path $llvmMingw.FullName "bin\dlltool.exe"))) {
        $mingwBin = Join-Path $llvmMingw.FullName "bin"
        $env:PATH = "$mingwBin;$env:PATH"
        $gccOnly = Join-Path $BuildScratch "gcc-only-libs"
        New-Item -ItemType Directory -Force $gccOnly | Out-Null
        Copy-Item -Force (Join-Path $gnuLibSelf "libgcc*.a") $gccOnly

        $clangBin = Join-Path $mingwBin "x86_64-w64-mingw32-gcc.exe"
        $wrapperBin = Join-Path $BuildScratch "clang-lld.exe"
        if (-not (Test-Path $wrapperBin)) {
            $wrapperSrc = Join-Path $BuildScratch "clang_lld_wrap.rs"
            $escClang = $clangBin.Replace('\', '\\')
            $escLib = $gccOnly.Replace('\', '\\')
            @"
use std::env;
use std::process::{Command, exit};
fn main() {
    let status = Command::new("$escClang")
        .arg("-L$escLib")
        .args(env::args_os().skip(1))
        .status()
        .expect("failed to launch llvm-mingw clang");
    exit(status.code().unwrap_or(1));
}
"@ | Set-Content -Encoding UTF8 $wrapperSrc
            rustc +stable-x86_64-pc-windows-gnu -C linker="$rustGcc" $wrapperSrc -o $wrapperBin
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        }
        $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = $wrapperBin
        $env:HOST_CC = $clangBin
        $env:CC_x86_64_pc_windows_gnu = $clangBin
        Write-Host "Using llvm-mingw (clang + lld + llvm-dlltool + llvm-windres): $mingwBin"
    } elseif (Test-Path $gnuSelfContained) {
        $env:PATH = "$gnuSelfContained;$env:PATH"
    }

    Write-Host "=== 3. Build Tauri v2 Desktop App (Killfield TAS.exe) ==="
    Push-Location (Join-Path $RepoRoot "desktop\src-tauri")
    try {
        cargo build --release --target x86_64-pc-windows-gnu
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }

    Write-Host "=== 4. Build Custom WebView2 Installer Wizard UI ==="
    Push-Location (Join-Path $RepoRoot "desktop\src-installer")
    try {
        cargo build --release --target x86_64-pc-windows-gnu
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }

    Write-Host "=== 5. Build Zero-DLL Self-Extracting Setup Stub ==="
    Push-Location (Join-Path $RepoRoot "desktop\src-stub")
    try {
        cargo build --release --target x86_64-pc-windows-gnu
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }

    Write-Host "=== 6. Pack Standalone Custom Installer EXE & Collect Artifacts ==="
    $releaseDir = Join-Path $TargetDir "x86_64-pc-windows-gnu\release"
    $distDir = Join-Path $RepoRoot "desktop\dist"
    New-Item -ItemType Directory -Force $distDir | Out-Null

    $appExeSrc = Join-Path $releaseDir "killfield-tas-desktop.exe"
    $uiExeSrc = Join-Path $releaseDir "killfield-tas-installer-ui.exe"
    $stubExeSrc = Join-Path $releaseDir "killfield-tas-setup-stub.exe"
    $wv2DllSrc = Join-Path $releaseDir "WebView2Loader.dll"
    if (-not (Test-Path $wv2DllSrc)) {
        $wv2DllSrc = Join-Path $distDir "WebView2Loader.dll"
    }

    Copy-Item -Force $appExeSrc (Join-Path $distDir "Killfield TAS.exe")
    if ($wv2DllSrc -ne (Join-Path $distDir "WebView2Loader.dll")) {
        Copy-Item -Force $wv2DllSrc (Join-Path $distDir "WebView2Loader.dll")
    }

    $appVerMeta = Get-Content (Join-Path $RepoRoot "app-version.json") -Raw | ConvertFrom-Json
    $verStr = if ($appVerMeta.version) { $appVerMeta.version } else { "0.2.0" }
    $setupOut = Join-Path $distDir "Killfield TAS_${verStr}_x64-setup.exe"

    & $py desktop\pack-installer.py `
        --stub-exe $stubExeSrc `
        --ui-exe $uiExeSrc `
        --wv2-dll $wv2DllSrc `
        --app-exe $appExeSrc `
        --staged-app-dir (Join-Path $RepoRoot "desktop\src-tauri\resources\app") `
        --output-exe $setupOut
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if (-not $KeepStagedResources) {
        Remove-Item -Recurse -Force (Join-Path $RepoRoot "desktop\src-tauri\resources") -ErrorAction SilentlyContinue
    }

    Write-Host "=== BUILD ARTIFACTS (desktop\dist) ==="
    Get-ChildItem $distDir -File | Select-Object Name, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}, FullName | Format-Table -AutoSize
} finally {
    Pop-Location
}
