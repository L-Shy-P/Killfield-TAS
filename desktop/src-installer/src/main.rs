#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Window};

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

const FOOTER_MAGIC: &[u8; 8] = b"KFSETUP1";
const FOOTER_LEN: u64 = 40;
const INSTALL_HASHES_REL: &str = "resources/app/install-hashes.json";
const APP_VERSION: &str = env!("KILLFIELD_APP_VERSION");
const UNINSTALL_REG_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\KillfieldTAS";

// Minimal zero-dependency FIPS 180-4 SHA-256 for real installer content verification.
const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256 {
    h: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            h: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(h: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[4*i], block[4*i+1], block[4*i+2], block[4*i+3]]);
        }
        for i in 16..64 {
            let s0 = w[i-15].rotate_right(7) ^ w[i-15].rotate_right(18) ^ (w[i-15] >> 3);
            let s1 = w[i-2].rotate_right(17) ^ w[i-2].rotate_right(19) ^ (w[i-2] >> 10);
            w[i] = w[i-16].wrapping_add(s0).wrapping_add(w[i-7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA256_K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a); h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c); h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e); h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g); h[7] = h[7].wrapping_add(hh);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len += data.len() as u64;
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                Self::compress(&mut self.h, &self.buf);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress(&mut self.h, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len * 8;
        self.update(&[0x80]);
        if self.buf_len > 56 {
            let pad = 64 - self.buf_len;
            self.update(&vec![0u8; pad]);
        }
        let pad_zero = 56 - self.buf_len;
        self.update(&vec![0u8; pad_zero]);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        Self::compress(&mut self.h, &self.buf);
        let mut out = String::with_capacity(64);
        for word in self.h {
            use std::fmt::Write;
            let _ = write!(&mut out, "{word:08x}");
        }
        out
    }
}

fn sha256_file(path: &Path) -> io::Result<String> {
    let mut f = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallHashesManifest {
    #[serde(default)]
    content_hash: String,
    #[serde(default)]
    files: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
struct HashCheckSummary {
    existing_content_hash: Option<String>,
    package_content_hash: Option<String>,
    content_match: bool,
    changed_files_count: u32,
    missing_files_count: u32,
    modified_files_count: u32,
}

#[derive(Clone, Copy, Debug)]
struct SetupFooter {
    _ui_offset: u64,
    _ui_len: u64,
    app_offset: u64,
    app_len: u64,
}

#[derive(Clone, Debug)]
struct InstallerState {
    mode: String,
    setup_exe: Option<PathBuf>,
    footer: Option<SetupFooter>,
    default_install_dir: PathBuf,
    default_data_dir: PathBuf,
    required_bytes: u64,
    total_files: u32,
    detected_region: String,
    package_manifest: Option<InstallHashesManifest>,
}

struct PendingSelfCleanup(Mutex<Option<PathBuf>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallerContextDto {
    mode: String,
    version: String,
    default_install_dir: String,
    default_data_dir: String,
    existing_version: Option<String>,
    existing_content_hash: Option<String>,
    package_content_hash: Option<String>,
    content_match: bool,
    changed_files_count: u32,
    missing_files_count: u32,
    modified_files_count: u32,
    required_bytes: u64,
    free_bytes: Option<u64>,
    detected_region: String,
    total_files: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TargetDirInfo {
    free_bytes: Option<u64>,
    existing_version: Option<String>,
    existing_content_hash: Option<String>,
    package_content_hash: Option<String>,
    content_match: bool,
    changed_files_count: u32,
    missing_files_count: u32,
    modified_files_count: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallOptions {
    install_dir: String,
    create_desktop_shortcut: bool,
    create_start_menu_shortcut: bool,
    portable_mode: bool,
    #[serde(default)]
    skip_system_registration: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent {
    percent: u32,
    stage_key: String,
    files_done: u32,
    files_total: u32,
    bytes_done: u64,
    bytes_total: u64,
    current_file: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallResult {
    install_dir: String,
    data_dir: String,
}

fn read_footer(path: &Path) -> io::Result<SetupFooter> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    if len < FOOTER_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Setup file too small"));
    }
    f.seek(SeekFrom::End(-(FOOTER_LEN as i64)))?;
    let mut buf = [0u8; 40];
    f.read_exact(&mut buf)?;
    if &buf[0..8] != FOOTER_MAGIC {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Missing KFSETUP1 payload footer"));
    }
    let ui_offset = u64::from_le_bytes(buf[8..16].try_into().unwrap());
    let ui_len = u64::from_le_bytes(buf[16..24].try_into().unwrap());
    let app_offset = u64::from_le_bytes(buf[24..32].try_into().unwrap());
    let app_len = u64::from_le_bytes(buf[32..40].try_into().unwrap());
    if app_offset.saturating_add(app_len) > len - FOOTER_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid payload bounds"));
    }
    Ok(SetupFooter {
        _ui_offset: ui_offset,
        _ui_len: ui_len,
        app_offset,
        app_len,
    })
}

fn peek_archive_header(setup_exe: &Path, footer: SetupFooter) -> io::Result<(u32, u64, Option<InstallHashesManifest>)> {
    let mut f = File::open(setup_exe)?;
    f.seek(SeekFrom::Start(footer.app_offset))?;
    let mut dec = ZlibDecoder::new(f.take(footer.app_len));
    let mut hdr = [0u8; 12];
    dec.read_exact(&mut hdr)?;
    let total_files = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
    let total_bytes = u64::from_le_bytes(hdr[4..12].try_into().unwrap());
    let mut pkg_manifest = None;
    if total_files > 0 {
        let mut plen_buf = [0u8; 2];
        if dec.read_exact(&mut plen_buf).is_ok() {
            let plen = u16::from_le_bytes(plen_buf) as usize;
            let mut path_bytes = vec![0u8; plen];
            if dec.read_exact(&mut path_bytes).is_ok() {
                if let Ok(rel_str) = String::from_utf8(path_bytes) {
                    if rel_str == INSTALL_HASHES_REL {
                        let mut flen_buf = [0u8; 8];
                        if dec.read_exact(&mut flen_buf).is_ok() {
                            let flen = u64::from_le_bytes(flen_buf);
                            if flen <= 16 * 1024 * 1024 {
                                let mut raw = vec![0u8; flen as usize];
                                if dec.read_exact(&mut raw).is_ok() {
                                    pkg_manifest = serde_json::from_slice::<InstallHashesManifest>(&raw).ok();
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    Ok((total_files, total_bytes, pkg_manifest))
}

fn verify_installed_hashes(install_dir: &Path, pkg_manifest: Option<&InstallHashesManifest>) -> HashCheckSummary {
    let pkg_hash = pkg_manifest
        .map(|m| m.content_hash.clone())
        .filter(|s| !s.is_empty());
    let installed_manifest_hash = fs::read_to_string(install_dir.join("resources").join("app").join("install-hashes.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<InstallHashesManifest>(&s).ok())
        .map(|m| m.content_hash)
        .filter(|s| !s.is_empty());

    let Some(manifest) = pkg_manifest else {
        return HashCheckSummary {
            existing_content_hash: installed_manifest_hash,
            package_content_hash: pkg_hash,
            content_match: false,
            changed_files_count: 0,
            missing_files_count: 0,
            modified_files_count: 0,
        };
    };

    if !install_dir.join("Killfield TAS.exe").is_file() {
        let total = manifest.files.len() as u32;
        return HashCheckSummary {
            existing_content_hash: None,
            package_content_hash: pkg_hash,
            content_match: false,
            changed_files_count: total,
            missing_files_count: total,
            modified_files_count: 0,
        };
    }

    let mut missing: u32 = 0;
    let mut modified: u32 = 0;
    let mut disk_digest = Sha256::new();
    for (rel, expected_sha) in &manifest.files {
        let Ok(rel_path) = sanitize_rel_path(rel) else {
            modified += 1;
            continue;
        };
        let target = install_dir.join(&rel_path);
        match sha256_file(&target) {
            Ok(actual) => {
                disk_digest.update(format!("{rel}:{actual}\n").as_bytes());
                if !actual.eq_ignore_ascii_case(expected_sha) {
                    modified += 1;
                }
            }
            Err(_) => {
                disk_digest.update(format!("{rel}:missing\n").as_bytes());
                missing += 1;
            }
        }
    }
    let changed = missing + modified;
    HashCheckSummary {
        existing_content_hash: Some(disk_digest.finalize_hex()),
        package_content_hash: pkg_hash,
        content_match: changed == 0,
        changed_files_count: changed,
        missing_files_count: missing,
        modified_files_count: modified,
    }
}

fn sanitize_rel_path(raw: &str) -> Result<PathBuf, String> {
    let norm = raw.replace('\\', "/");
    if norm.is_empty() || norm.starts_with('/') || norm.contains(':') {
        return Err(format!("非法归档路径: {raw}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(&norm).components() {
        match comp {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return Err(format!("禁止路径穿越: {raw}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("空的归档路径".into());
    }
    Ok(out)
}

fn default_local_app_data() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Users\\Public\\AppData\\Local"))
}

fn detect_existing_version(install_dir: &Path) -> Option<String> {
    if !install_dir.join("Killfield TAS.exe").is_file() {
        return None;
    }
    let ver_path = install_dir.join("resources").join("app").join("app-version.json");
    let raw = fs::read_to_string(ver_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("version").and_then(|v| v.as_str()).map(|s| s.to_string())
}

#[cfg(windows)]
fn detect_registered_install_dir() -> Option<PathBuf> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
    };
    let subkey = to_wide_null(UNINSTALL_REG_SUBKEY);
    let val_name = to_wide_null("InstallLocation");
    let mut hkey: HKEY = std::ptr::null_mut();
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
            return None;
        }
        let mut kind: u32 = 0;
        let mut size: u32 = 0;
        let probe = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            std::ptr::null_mut(),
            &mut size,
        );
        if probe != 0 || kind != REG_SZ || size < 2 {
            RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        let status = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            buf.as_mut_ptr() as *mut u8,
            &mut size,
        );
        RegCloseKey(hkey);
        if status != 0 || kind != REG_SZ {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let dir = PathBuf::from(String::from_utf16_lossy(&buf[..end]).trim());
        if dir.is_dir() { Some(dir) } else { None }
    }
}

#[cfg(not(windows))]
fn detect_registered_install_dir() -> Option<PathBuf> {
    None
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn get_free_disk_bytes(path: &Path) -> Option<u64> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let mut probe = path.to_path_buf();
    while !probe.exists() {
        if !probe.pop() {
            break;
        }
    }
    let target = if probe.as_os_str().is_empty() {
        let s = path.to_string_lossy();
        if s.len() >= 3 && s.as_bytes()[1] == b':' {
            PathBuf::from(&s[..3])
        } else {
            return None;
        }
    } else {
        probe
    };
    let wide = to_wide_null(&target.to_string_lossy());
    let mut avail: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut avail as *mut u64,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 { Some(avail) } else { None }
}

#[cfg(not(windows))]
fn get_free_disk_bytes(_path: &Path) -> Option<u64> {
    None
}

#[cfg(windows)]
fn detect_region() -> String {
    use windows_sys::Win32::System::Time::{GetTimeZoneInformation, TIME_ZONE_INFORMATION};
    if let Ok(ov) = env::var("KILLFIELD_REGION") {
        let v = ov.trim().to_lowercase();
        if v == "cn" || v == "china" { return "cn".into(); }
        if v == "global" || v == "intl" { return "global".into(); }
    }
    unsafe {
        let mut tzi: TIME_ZONE_INFORMATION = std::mem::zeroed();
        let _ = GetTimeZoneInformation(&mut tzi);
        let end = tzi.StandardName.iter().position(|&c| c == 0).unwrap_or(tzi.StandardName.len());
        let name = String::from_utf16_lossy(&tzi.StandardName[..end]).to_lowercase();
        if name.contains("china") || name.contains("中国") || name.contains("beijing") {
            return "cn".into();
        }
        if tzi.Bias == -480
            && !name.contains("taipei")
            && !name.contains("singapore")
            && !name.contains("hong kong")
            && !name.contains("australia")
            && !name.contains("malay")
        {
            return "cn".into();
        }
    }
    "global".into()
}

#[cfg(not(windows))]
fn detect_region() -> String {
    "global".into()
}

fn validate_install_dir(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy().trim().to_string();
    if raw.len() < 4 || !raw.as_bytes().get(1).is_some_and(|&b| b == b':') {
        return Err("请选择有效的本地磁盘目录（例如 C:\\Users\\...\\Killfield TAS）。".into());
    }
    let norm = raw.trim_end_matches(&['\\', '/'][..]).to_lowercase();
    if norm.len() <= 2 {
        return Err("不能直接安装到磁盘根目录，请指定子文件夹（例如 D:\\Killfield TAS）。".into());
    }
    let blocked = [
        "c:\\windows",
        "c:\\program files",
        "c:\\program files (x86)",
        "c:\\users",
    ];
    if blocked.contains(&norm.as_str()) {
        return Err("不能直接安装到系统目录，请新建或指定 Killfield TAS 子目录。".into());
    }
    for env_key in ["USERPROFILE", "LOCALAPPDATA", "APPDATA"] {
        if let Ok(val) = env::var(env_key) {
            if norm == val.trim_end_matches(&['\\', '/'][..]).to_lowercase() {
                return Err("不能直接安装到用户根目录，请在末尾保留 \\Killfield TAS 子文件夹。".into());
            }
        }
    }
    Ok(())
}

fn stop_running_app() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

        let mut killed_any = false;
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap != INVALID_HANDLE_VALUE && !snap.is_null() {
                let mut pe: PROCESSENTRY32W = std::mem::zeroed();
                pe.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                if Process32FirstW(snap, &mut pe) != 0 {
                    loop {
                        let end = pe.szExeFile.iter().position(|&c| c == 0).unwrap_or(pe.szExeFile.len());
                        let name = String::from_utf16_lossy(&pe.szExeFile[..end]);
                        if name.eq_ignore_ascii_case("Killfield TAS.exe") {
                            let h = OpenProcess(PROCESS_TERMINATE, 0, pe.th32ProcessID);
                            if !h.is_null() {
                                let _ = TerminateProcess(h, 0);
                                CloseHandle(h);
                                killed_any = true;
                            }
                        }
                        if Process32NextW(snap, &mut pe) == 0 {
                            break;
                        }
                    }
                }
                CloseHandle(snap);
            }
        }
        if killed_any {
            thread::sleep(Duration::from_millis(320));
        }
    }
}

#[cfg(windows)]
fn create_shortcut(
    lnk_path: &Path,
    target_path: &Path,
    work_dir: &Path,
    icon_path: &Path,
    args: &str,
    desc: &str,
) -> Result<(), String> {
    use std::ffi::c_void;
    use windows_sys::core::GUID;
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };

    if let Some(parent) = lnk_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建快捷方式目录失败: {e}"))?;
    }

    const CLSID_SHELL_LINK: GUID = GUID {
        data1: 0x00021401,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };
    const IID_ISHELL_LINK_W: GUID = GUID {
        data1: 0x000214F9,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };
    const IID_IPERSIST_FILE: GUID = GUID {
        data1: 0x0000010B,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };

    #[repr(C)]
    struct ComObj {
        vtbl: *const *const c_void,
    }

    type FnQueryInterface =
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32;
    type FnRelease = unsafe extern "system" fn(*mut c_void) -> u32;
    type FnSetStr = unsafe extern "system" fn(*mut c_void, *const u16) -> i32;
    type FnSetIcon = unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32;
    type FnSave = unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32;

    let w_target = to_wide_null(&target_path.to_string_lossy());
    let w_work = to_wide_null(&work_dir.to_string_lossy());
    let w_icon = to_wide_null(&icon_path.to_string_lossy());
    let w_args = to_wide_null(args);
    let w_desc = to_wide_null(desc);
    let w_lnk = to_wide_null(&lnk_path.to_string_lossy());

    unsafe {
        let _ = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let mut psl: *mut c_void = std::ptr::null_mut();
        let hr = CoCreateInstance(
            &CLSID_SHELL_LINK,
            std::ptr::null_mut(),
            CLSCTX_INPROC_SERVER,
            &IID_ISHELL_LINK_W,
            &mut psl,
        );
        if hr < 0 || psl.is_null() {
            return Err(format!("CoCreateInstance(IShellLinkW) 失败: 0x{:08x}", hr as u32));
        }

        let vtbl = (*(psl as *const ComObj)).vtbl;
        let query_interface: FnQueryInterface = std::mem::transmute(*vtbl.add(0));
        let release_sl: FnRelease = std::mem::transmute(*vtbl.add(2));
        let set_description: FnSetStr = std::mem::transmute(*vtbl.add(7));
        let set_working_dir: FnSetStr = std::mem::transmute(*vtbl.add(9));
        let set_arguments: FnSetStr = std::mem::transmute(*vtbl.add(11));
        let set_icon_location: FnSetIcon = std::mem::transmute(*vtbl.add(17));
        let set_path: FnSetStr = std::mem::transmute(*vtbl.add(20));

        let mut res: Result<(), String> = Ok(());
        let h1 = set_path(psl, w_target.as_ptr());
        if h1 < 0 {
            res = Err(format!("IShellLinkW::SetPath 失败: 0x{:08x}", h1 as u32));
        }
        if res.is_ok() {
            let _ = set_working_dir(psl, w_work.as_ptr());
            let _ = set_icon_location(psl, w_icon.as_ptr(), 0);
            if !args.is_empty() {
                let _ = set_arguments(psl, w_args.as_ptr());
            }
            if !desc.is_empty() {
                let _ = set_description(psl, w_desc.as_ptr());
            }
            let mut ppf: *mut c_void = std::ptr::null_mut();
            let hq = query_interface(psl, &IID_IPERSIST_FILE, &mut ppf);
            if hq < 0 || ppf.is_null() {
                res = Err(format!("QueryInterface(IPersistFile) 失败: 0x{:08x}", hq as u32));
            } else {
                let pf_vtbl = (*(ppf as *const ComObj)).vtbl;
                let release_pf: FnRelease = std::mem::transmute(*pf_vtbl.add(2));
                let save: FnSave = std::mem::transmute(*pf_vtbl.add(6));
                let hs = save(ppf, w_lnk.as_ptr(), 1);
                if hs < 0 {
                    res = Err(format!("IPersistFile::Save 失败: 0x{:08x}", hs as u32));
                }
                release_pf(ppf);
            }
        }
        release_sl(psl);
        res
    }
}

#[cfg(windows)]
fn register_uninstall_entry(install_dir: &Path, total_bytes: u64) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_DWORD, REG_SZ,
    };

    let subkey = to_wide_null(UNINSTALL_REG_SUBKEY);
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe {
        RegCreateKeyW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            &mut hkey,
        )
    };
    if status != 0 {
        return Err(format!("无法写入卸载注册表项 (error {status})"));
    }

    let set_sz = |name: &str, val: &str| {
        let wn = to_wide_null(name);
        let wv = to_wide_null(val);
        unsafe {
            RegSetValueExW(
                hkey,
                wn.as_ptr(),
                0,
                REG_SZ,
                wv.as_ptr() as *const u8,
                (wv.len() * 2) as u32,
            );
        }
    };
    let set_dw = |name: &str, val: u32| {
        let wn = to_wide_null(name);
        let bytes = val.to_le_bytes();
        unsafe {
            RegSetValueExW(
                hkey,
                wn.as_ptr(),
                0,
                REG_DWORD,
                bytes.as_ptr(),
                4,
            );
        }
    };

    let exe_path = install_dir.join("Killfield TAS.exe");
    let uninst_path = install_dir.join("Uninstall Killfield TAS.exe");
    set_sz("DisplayName", "Killfield TAS");
    set_sz("DisplayVersion", APP_VERSION);
    set_sz("Publisher", "L-Shy-P");
    set_sz("InstallLocation", &install_dir.to_string_lossy());
    set_sz("DisplayIcon", &format!("{},0", exe_path.display()));
    set_sz("UninstallString", &format!("\"{}\" --uninstall", uninst_path.display()));
    set_sz("QuietUninstallString", &format!("\"{}\" --silent-uninstall", uninst_path.display()));
    set_dw("EstimatedSize", ((total_bytes / 1024).max(1)) as u32);
    set_dw("NoModify", 1);
    set_dw("NoRepair", 1);

    unsafe { RegCloseKey(hkey); }
    Ok(())
}

#[cfg(windows)]
fn remove_uninstall_entry() {
    use windows_sys::Win32::System::Registry::{RegDeleteTreeW, HKEY_CURRENT_USER};
    let subkey = to_wide_null(UNINSTALL_REG_SUBKEY);
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, subkey.as_ptr());
    }
}

fn desktop_shortcut_path() -> Option<PathBuf> {
    env::var_os("USERPROFILE").map(|u| PathBuf::from(u).join("Desktop").join("Killfield TAS.lnk"))
}

fn start_menu_folder_path() -> Option<PathBuf> {
    env::var_os("APPDATA").map(|a| {
        PathBuf::from(a)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Killfield TAS")
    })
}

fn extract_app_payload<F>(
    setup_exe: &Path,
    footer: SetupFooter,
    install_dir: &Path,
    mut on_progress: F,
) -> Result<(u32, u64), String>
where
    F: FnMut(u32, u32, u64, u64, &str),
{
    fs::create_dir_all(install_dir).map_err(|e| format!("无法创建安装目录 {}: {e}", install_dir.display()))?;
    let mut f = File::open(setup_exe).map_err(|e| format!("无法读取安装包 {}: {e}", setup_exe.display()))?;
    f.seek(SeekFrom::Start(footer.app_offset)).map_err(|e| format!("安装包偏移错误: {e}"))?;
    let mut dec = ZlibDecoder::new(f.take(footer.app_len));

    let mut hdr = [0u8; 12];
    dec.read_exact(&mut hdr).map_err(|e| format!("读取安装包头部失败: {e}"))?;
    let total_files = u32::from_le_bytes(hdr[0..4].try_into().unwrap());
    let total_bytes = u64::from_le_bytes(hdr[4..12].try_into().unwrap());

    let mut files_done: u32 = 0;
    let mut bytes_done: u64 = 0;
    let mut copy_buf = vec![0u8; 64 * 1024];
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    for _ in 0..total_files {
        let mut plen_buf = [0u8; 2];
        dec.read_exact(&mut plen_buf).map_err(|e| format!("解析文件名长度失败: {e}"))?;
        let plen = u16::from_le_bytes(plen_buf) as usize;
        let mut path_bytes = vec![0u8; plen];
        dec.read_exact(&mut path_bytes).map_err(|e| format!("解析文件名失败: {e}"))?;
        let rel_str = String::from_utf8(path_bytes).map_err(|e| format!("非法 UTF-8 路径: {e}"))?;
        let rel_path = sanitize_rel_path(&rel_str)?;

        let mut flen_buf = [0u8; 8];
        dec.read_exact(&mut flen_buf).map_err(|e| format!("解析文件大小失败: {e}"))?;
        let mut remaining = u64::from_le_bytes(flen_buf);

        let dest = install_dir.join(&rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败 {}: {e}", parent.display()))?;
        }
        let mut out = File::create(&dest).map_err(|e| format!("写入文件失败 {}: {e}", dest.display()))?;
        while remaining > 0 {
            let want = (remaining as usize).min(copy_buf.len());
            let n = dec.read(&mut copy_buf[..want]).map_err(|e| format!("解压文件失败 {rel_str}: {e}"))?;
            if n == 0 {
                return Err(format!("归档数据意外截断: {rel_str}"));
            }
            out.write_all(&copy_buf[..n]).map_err(|e| format!("磁盘写入失败 {rel_str}: {e}"))?;
            remaining -= n as u64;
            bytes_done += n as u64;
            if last_emit.elapsed() >= Duration::from_millis(45) {
                on_progress(files_done, total_files, bytes_done, total_bytes, &rel_str);
                last_emit = Instant::now();
            }
        }
        files_done += 1;
        if files_done == total_files || last_emit.elapsed() >= Duration::from_millis(45) {
            on_progress(files_done, total_files, bytes_done, total_bytes, &rel_str);
            last_emit = Instant::now();
        }
    }
    Ok((total_files, total_bytes))
}

fn perform_install(
    setup_exe: &Path,
    footer: SetupFooter,
    options: &InstallOptions,
    emit: impl Fn(ProgressEvent),
) -> Result<InstallResult, String> {
    let install_dir = PathBuf::from(options.install_dir.trim());
    validate_install_dir(&install_dir)?;

    stop_running_app();

    let (total_files, total_bytes) = extract_app_payload(
        setup_exe,
        footer,
        &install_dir,
        |fd, ft, bd, bt, cur| {
            let ratio = if bt > 0 { (bd as f64 / bt as f64).min(1.0) } else { 0.0 };
            let pct = (4.0 + ratio * 86.0).round() as u32;
            let stage_key = if cur.contains("modified/viewer") {
                "stageViewer"
            } else {
                "stageExtract"
            };
            emit(ProgressEvent {
                percent: pct.min(90),
                stage_key: stage_key.to_string(),
                files_done: fd,
                files_total: ft,
                bytes_done: bd,
                bytes_total: bt,
                current_file: cur.to_string(),
            });
        },
    )?;

    emit(ProgressEvent {
        percent: 93,
        stage_key: "stageFinalize".to_string(),
        files_done: total_files,
        files_total: total_files,
        bytes_done: total_bytes,
        bytes_total: total_bytes,
        current_file: "Uninstall Killfield TAS.exe".to_string(),
    });

    // Portable flag management (never touches existing userdata/)
    let portable_flag = install_dir.join("portable.flag");
    if options.portable_mode {
        let _ = fs::write(&portable_flag, "portable\n");
    } else {
        let _ = fs::remove_file(&portable_flag);
    }

    // Clear stale same-version/older hot-update overlays so freshly installed files take effect cleanly.
    let overlay_dir = if options.portable_mode {
        install_dir.join("userdata").join("app-overlay")
    } else {
        default_local_app_data().join("Killfield TAS").join("userdata").join("app-overlay")
    };
    if let Ok(raw) = fs::read_to_string(overlay_dir.join("overlay-meta.json")) {
        if let Ok(meta) = serde_json::from_str::<serde_json::Value>(&raw) {
            let ov_ver = meta.get("version").and_then(|v| v.as_str()).unwrap_or("0.0.0");
            if !ov_ver.is_empty() && compare_semver_str(ov_ver, APP_VERSION) != std::cmp::Ordering::Greater {
                let _ = fs::remove_dir_all(&overlay_dir);
            }
        }
    }

    // Install self (compact UI binary, ~4 MB) as the dedicated modern uninstaller
    let uninst_dest = install_dir.join("Uninstall Killfield TAS.exe");
    if let Ok(cur_exe) = env::current_exe() {
        if cur_exe != uninst_dest {
            let _ = fs::copy(&cur_exe, &uninst_dest);
        }
    }

    #[cfg(windows)]
    if !options.skip_system_registration {
        let app_exe = install_dir.join("Killfield TAS.exe");
        if options.create_desktop_shortcut {
            if let Some(desk_lnk) = desktop_shortcut_path() {
                let _ = create_shortcut(
                    &desk_lnk,
                    &app_exe,
                    &install_dir,
                    &app_exe,
                    "",
                    "Killfield TAS 桌面端",
                );
            }
        }
        if options.create_start_menu_shortcut {
            if let Some(menu_dir) = start_menu_folder_path() {
                let _ = create_shortcut(
                    &menu_dir.join("Killfield TAS.lnk"),
                    &app_exe,
                    &install_dir,
                    &app_exe,
                    "",
                    "Killfield TAS 桌面端",
                );
                let _ = create_shortcut(
                    &menu_dir.join("卸载 Killfield TAS.lnk"),
                    &uninst_dest,
                    &install_dir,
                    &app_exe,
                    "--uninstall",
                    "卸载 Killfield TAS",
                );
            }
        }
        register_uninstall_entry(&install_dir, total_bytes)?;
    }

    let data_dir = if options.portable_mode {
        install_dir.join("userdata")
    } else {
        default_local_app_data().join("Killfield TAS").join("userdata")
    };
    let _ = fs::create_dir_all(&data_dir);

    emit(ProgressEvent {
        percent: 100,
        stage_key: "stageFinalize".to_string(),
        files_done: total_files,
        files_total: total_files,
        bytes_done: total_bytes,
        bytes_total: total_bytes,
        current_file: "Killfield TAS.exe".to_string(),
    });

    Ok(InstallResult {
        install_dir: install_dir.to_string_lossy().to_string(),
        data_dir: data_dir.to_string_lossy().to_string(),
    })
}

fn perform_uninstall(
    install_dir: &Path,
    data_dir: &Path,
    remove_user_data: bool,
    skip_system_registration: bool,
    emit: impl Fn(ProgressEvent),
) -> Result<(), String> {
    validate_install_dir(install_dir)?;
    stop_running_app();

    emit(ProgressEvent {
        percent: 25,
        stage_key: "stageUninstall".into(),
        files_done: 0,
        files_total: 4,
        bytes_done: 0,
        bytes_total: 4,
        current_file: "Shortcuts & Registry".into(),
    });

    if !skip_system_registration {
        if let Some(desk_lnk) = desktop_shortcut_path() {
            let _ = fs::remove_file(desk_lnk);
        }
        if let Some(menu_dir) = start_menu_folder_path() {
            let _ = fs::remove_dir_all(menu_dir);
        }
        #[cfg(windows)]
        remove_uninstall_entry();
    }

    emit(ProgressEvent {
        percent: 55,
        stage_key: "stageUninstall".into(),
        files_done: 2,
        files_total: 4,
        bytes_done: 2,
        bytes_total: 4,
        current_file: "resources/app".into(),
    });

    let _ = fs::remove_file(install_dir.join("Killfield TAS.exe"));
    let _ = fs::remove_file(install_dir.join("portable.flag"));
    let resources_dir = install_dir.join("resources");
    if resources_dir.exists() {
        let _ = fs::remove_dir_all(&resources_dir);
    }
    // When running from temp copy (--from-temp), these files are unlocked and delete cleanly with zero shell!
    for retry in 0..6 {
        let _ = fs::remove_file(install_dir.join("Uninstall Killfield TAS.exe"));
        let _ = fs::remove_file(install_dir.join("WebView2Loader.dll"));
        if !install_dir.join("Uninstall Killfield TAS.exe").exists()
            && !install_dir.join("WebView2Loader.dll").exists()
        {
            break;
        }
        if retry < 5 {
            thread::sleep(Duration::from_millis(120));
        }
    }

    if remove_user_data {
        emit(ProgressEvent {
            percent: 80,
            stage_key: "stageUninstall".into(),
            files_done: 3,
            files_total: 4,
            bytes_done: 3,
            bytes_total: 4,
            current_file: data_dir.to_string_lossy().to_string(),
        });
        if data_dir.exists() {
            let _ = fs::remove_dir_all(data_dir);
        }
        let local_ud = install_dir.join("userdata");
        if local_ud != data_dir && local_ud.exists() {
            let _ = fs::remove_dir_all(local_ud);
        }
    }
    // Only removes install_dir if it is completely empty (preserves userdata if kept)
    let _ = fs::remove_dir(install_dir);

    emit(ProgressEvent {
        percent: 100,
        stage_key: "stageUninstall".into(),
        files_done: 4,
        files_total: 4,
        bytes_done: 4,
        bytes_total: 4,
        current_file: "Done".into(),
    });
    Ok(())
}

fn sweep_old_temp_uninstallers() {
    let tmp = env::temp_dir();
    if let Ok(entries) = fs::read_dir(&tmp) {
        let cur_pid_tag = format!("KillfieldUninst-{}", std::process::id());
        for ent in entries.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if name.starts_with("KillfieldUninst-") && name != cur_pid_tag {
                let _ = fs::remove_dir_all(ent.path());
            }
        }
    }
}

fn relaunch_uninstaller_from_temp_if_needed(cur_exe: &Path, install_dir: &Path, args: &[String]) -> Option<i32> {
    if args.iter().any(|a| a == "--from-temp") {
        return None;
    }
    let cur_parent = cur_exe.parent()?;
    if !cur_parent.to_string_lossy().eq_ignore_ascii_case(&install_dir.to_string_lossy()) {
        return None;
    }
    let temp_dir = env::temp_dir().join(format!("KillfieldUninst-{}", std::process::id()));
    if fs::create_dir_all(&temp_dir).is_err() {
        return None;
    }
    let tmp_exe = temp_dir.join("Uninstall Killfield TAS.exe");
    let src_wv2 = cur_parent.join("WebView2Loader.dll");
    let tmp_wv2 = temp_dir.join("WebView2Loader.dll");
    if fs::copy(cur_exe, &tmp_exe).is_err() {
        return None;
    }
    if src_wv2.is_file() {
        let _ = fs::copy(&src_wv2, &tmp_wv2);
    }

    let mut cmd = Command::new(&tmp_exe);
    cmd.current_dir(&temp_dir)
        .arg("--from-temp")
        .arg("--install-dir")
        .arg(install_dir);
    let mut skip_next = false;
    for a in args.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if a == "--install-dir" {
            skip_next = true;
            continue;
        }
        cmd.arg(a);
    }

    let silent = args.iter().any(|a| a == "--silent-uninstall");
    if silent {
        let code = cmd.status().ok().and_then(|s| s.code()).unwrap_or(0);
        Some(code)
    } else if cmd.spawn().is_ok() {
        Some(0)
    } else {
        None
    }
}

#[cfg(windows)]
fn schedule_post_exit_self_cleanup(_install_dir: &Path) {
    // Self-cleanup is handled cleanly by running the uninstaller from %TEMP% with zero PowerShell/cmd.exe!
}

#[cfg(windows)]
fn is_windows_dark_mode() -> bool {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    let subkey = to_wide_null("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    let val_name = to_wide_null("AppsUseLightTheme");
    let mut hkey: HKEY = std::ptr::null_mut();
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
            return false;
        }
        let mut data: u32 = 1;
        let mut size: u32 = 4;
        let mut kind: u32 = 0;
        let status = RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            &mut data as *mut u32 as *mut u8,
            &mut size,
        );
        RegCloseKey(hkey);
        status == 0 && data == 0
    }
}

#[cfg(not(windows))]
fn is_windows_dark_mode() -> bool {
    false
}

fn compare_semver_str(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |s: &str| -> Vec<u64> {
        s.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| p.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse::<u64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    let n = pa.len().max(pb.len()).max(3);
    for i in 0..n {
        let da = *pa.get(i).unwrap_or(&0);
        let db = *pb.get(i).unwrap_or(&0);
        match da.cmp(&db) {
            std::cmp::Ordering::Equal => {}
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

#[tauri::command]
async fn get_installer_context(state: State<'_, InstallerState>) -> Result<InstallerContextDto, String> {
    let dir = state.default_install_dir.clone();
    let data_dir = state.default_data_dir.clone();
    let mode = state.mode.clone();
    let req = state.required_bytes;
    let region = state.detected_region.clone();
    let total_files = state.total_files;
    let manifest = state.package_manifest.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let existing_version = detect_existing_version(&dir);
        let free_bytes = get_free_disk_bytes(&dir);
        let hs = if existing_version.is_some() {
            verify_installed_hashes(&dir, manifest.as_ref())
        } else {
            HashCheckSummary {
                existing_content_hash: None,
                package_content_hash: manifest.as_ref().map(|m| m.content_hash.clone()).filter(|s| !s.is_empty()),
                content_match: false,
                changed_files_count: total_files,
                missing_files_count: total_files,
                modified_files_count: 0,
            }
        };
        InstallerContextDto {
            mode,
            version: APP_VERSION.to_string(),
            default_install_dir: dir.to_string_lossy().to_string(),
            default_data_dir: data_dir.to_string_lossy().to_string(),
            existing_version,
            existing_content_hash: hs.existing_content_hash,
            package_content_hash: hs.package_content_hash,
            content_match: hs.content_match,
            changed_files_count: hs.changed_files_count,
            missing_files_count: hs.missing_files_count,
            modified_files_count: hs.modified_files_count,
            required_bytes: req,
            free_bytes,
            detected_region: region,
            total_files,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn inspect_target_dir(state: State<'_, InstallerState>, path: String) -> Result<TargetDirInfo, String> {
    let p = PathBuf::from(path.trim());
    let manifest = state.package_manifest.clone();
    let total_files = state.total_files;
    tauri::async_runtime::spawn_blocking(move || {
        let existing_version = detect_existing_version(&p);
        let hs = if existing_version.is_some() {
            verify_installed_hashes(&p, manifest.as_ref())
        } else {
            HashCheckSummary {
                existing_content_hash: None,
                package_content_hash: manifest.as_ref().map(|m| m.content_hash.clone()).filter(|s| !s.is_empty()),
                content_match: false,
                changed_files_count: total_files,
                missing_files_count: total_files,
                modified_files_count: 0,
            }
        };
        TargetDirInfo {
            free_bytes: get_free_disk_bytes(&p),
            existing_version,
            existing_content_hash: hs.existing_content_hash,
            package_content_hash: hs.package_content_hash,
            content_match: hs.content_match,
            changed_files_count: hs.changed_files_count,
            missing_files_count: hs.missing_files_count,
            modified_files_count: hs.modified_files_count,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick_install_dir(current: String) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let picked = tauri::async_runtime::spawn_blocking(move || -> Option<String> {
            use windows_sys::Win32::System::Com::{
                CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED,
            };
            use windows_sys::Win32::UI::Shell::{
                SHBrowseForFolderW, SHGetPathFromIDListW, BIF_NEWDIALOGSTYLE,
                BIF_RETURNONLYFSDIRS, BROWSEINFOW,
            };
            let title = to_wide_null("选择 Killfield TAS 安装目录");
            let mut display_name = [0u16; 260];
            unsafe {
                let _ = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
                let mut bi: BROWSEINFOW = std::mem::zeroed();
                bi.pszDisplayName = display_name.as_mut_ptr();
                bi.lpszTitle = title.as_ptr();
                bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;
                let pidl = SHBrowseForFolderW(&mut bi);
                if pidl.is_null() {
                    return None;
                }
                let mut out_path = [0u16; 1024];
                let ok = SHGetPathFromIDListW(pidl, out_path.as_mut_ptr());
                CoTaskMemFree(pidl as *const _);
                if ok == 0 {
                    return None;
                }
                let end = out_path.iter().position(|&c| c == 0).unwrap_or(out_path.len());
                let chosen = PathBuf::from(String::from_utf16_lossy(&out_path[..end]));
                let tail = chosen
                    .file_name()
                    .map(|n| n.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                let final_dir = if tail == "killfield tas" || tail == "killfield-tas" || tail == "killfield" {
                    chosen
                } else {
                    chosen.join("Killfield TAS")
                };
                Some(final_dir.to_string_lossy().to_string())
            }
        })
        .await
        .map_err(|e| e.to_string())?;
        let _ = current;
        Ok(picked)
    }
    #[cfg(not(windows))]
    {
        let _ = current;
        Ok(None)
    }
}

#[tauri::command]
async fn start_install(
    app: AppHandle,
    state: State<'_, InstallerState>,
    options: InstallOptions,
) -> Result<InstallResult, String> {
    let setup_exe = state
        .setup_exe
        .clone()
        .ok_or_else(|| "未找到安装包数据负载（请直接运行 setup.exe）。".to_string())?;
    let footer = state
        .footer
        .ok_or_else(|| "安装包负载头信息无效。".to_string())?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        perform_install(&setup_exe, footer, &options, |ev| {
            let _ = app_handle.emit("installer-progress", ev);
        })
    })
    .await
    .map_err(|e| format!("安装线程异常: {e}"))?
}

#[tauri::command]
async fn start_uninstall(
    app: AppHandle,
    state: State<'_, InstallerState>,
    cleanup: State<'_, PendingSelfCleanup>,
    remove_user_data: bool,
) -> Result<(), String> {
    let install_dir = state.default_install_dir.clone();
    let data_dir = state.default_data_dir.clone();
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        perform_uninstall(&install_dir, &data_dir, remove_user_data, false, |ev| {
            let _ = app_handle.emit("installer-progress", ev);
        })
    })
    .await
    .map_err(|e| format!("卸载线程异常: {e}"))??;

    if let Ok(mut guard) = cleanup.0.lock() {
        *guard = Some(state.default_install_dir.clone());
    }
    Ok(())
}

#[tauri::command]
fn launch_installed_app(install_dir: String) -> Result<(), String> {
    let exe = PathBuf::from(install_dir.trim()).join("Killfield TAS.exe");
    if !exe.is_file() {
        return Err(format!("找不到启动程序: {}", exe.display()));
    }
    Command::new(&exe)
        .current_dir(exe.parent().unwrap_or_else(|| Path::new(".")))
        .spawn()
        .map_err(|e| format!("无法启动 Killfield TAS: {e}"))?;
    Ok(())
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new("explorer.exe")
            .arg(path.trim())
            .spawn()
            .map_err(|e| format!("无法打开文件夹: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn win_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_set_height(window: Window, height: f64) -> Result<(), String> {
    let clamped = height.clamp(280.0, 520.0);
    window
        .set_size(tauri::Size::Logical(tauri::LogicalSize::new(460.0, clamped)))
        .map_err(|e| e.to_string())
}

fn parse_arg_value(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
}

fn main() {
    sweep_old_temp_uninstallers();
    let args: Vec<String> = env::args().collect();
    let cur_exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let exe_name = cur_exe
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    // Direct COM shortcut self-test hook for automated verification
    #[cfg(windows)]
    if let Some(lnk_out) = parse_arg_value(&args, "--test-shortcut") {
        let target = parse_arg_value(&args, "--target")
            .map(PathBuf::from)
            .unwrap_or_else(|| cur_exe.clone());
        let work = target.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
        match create_shortcut(Path::new(&lnk_out), &target, &work, &target, "--test-arg", "Killfield TAS Test") {
            Ok(()) => std::process::exit(0),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    }

    let setup_exe = parse_arg_value(&args, "--setup-exe")
        .map(PathBuf::from)
        .or_else(|| if read_footer(&cur_exe).is_ok() { Some(cur_exe.clone()) } else { None });
    let footer = setup_exe.as_deref().and_then(|p| read_footer(p).ok());

    // Headless silent install / uninstall modes for automated testing & enterprise deployment
    if let Some(silent_dir) = parse_arg_value(&args, "--silent-install") {
        let portable = args.iter().any(|a| a == "--portable");
        let skip_sys = args.iter().any(|a| a == "--skip-system");
        let opts = InstallOptions {
            install_dir: silent_dir,
            create_desktop_shortcut: args.iter().any(|a| a == "--desktop-shortcut"),
            create_start_menu_shortcut: args.iter().any(|a| a == "--start-menu-shortcut"),
            portable_mode: portable,
            skip_system_registration: skip_sys,
        };
        let (Some(se), Some(ft)) = (setup_exe, footer) else {
            eprintln!("Missing KFSETUP1 setup payload");
            std::process::exit(2);
        };
        match perform_install(&se, ft, &opts, |_| {}) {
            Ok(res) => {
                println!("{}", serde_json::to_string(&res).unwrap_or_default());
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("Install failed: {e}");
                std::process::exit(1);
            }
        }
    }

    if args.iter().any(|a| a == "--silent-uninstall") {
        let dir = parse_arg_value(&args, "--install-dir")
            .map(PathBuf::from)
            .unwrap_or_else(|| cur_exe.parent().unwrap_or_else(|| Path::new(".")).to_path_buf());
        if let Some(code) = relaunch_uninstaller_from_temp_if_needed(&cur_exe, &dir, &args) {
            std::process::exit(code);
        }
        let portable = dir.join("portable.flag").is_file();
        let data_dir = if portable {
            dir.join("userdata")
        } else {
            default_local_app_data().join("Killfield TAS").join("userdata")
        };
        let rm_data = args.iter().any(|a| a == "--remove-data");
        let skip_sys = args.iter().any(|a| a == "--skip-system");
        match perform_uninstall(&dir, &data_dir, rm_data, skip_sys, |_| {}) {
            Ok(()) => {
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("Uninstall failed: {e}");
                std::process::exit(1);
            }
        }
    }

    let is_uninstall = args.iter().any(|a| a == "--uninstall") || exe_name.contains("uninstall");
    let default_install_dir = if is_uninstall {
        parse_arg_value(&args, "--install-dir")
            .map(PathBuf::from)
            .unwrap_or_else(|| cur_exe.parent().unwrap_or_else(|| Path::new(".")).to_path_buf())
    } else {
        detect_registered_install_dir()
            .unwrap_or_else(|| default_local_app_data().join("Killfield TAS"))
    };
    if is_uninstall {
        if let Some(code) = relaunch_uninstaller_from_temp_if_needed(&cur_exe, &default_install_dir, &args) {
            std::process::exit(code);
        }
    }
    let default_data_dir = if is_uninstall && default_install_dir.join("portable.flag").is_file() {
        default_install_dir.join("userdata")
    } else {
        default_local_app_data().join("Killfield TAS").join("userdata")
    };

    let (total_files, required_bytes, package_manifest) = match (setup_exe.as_deref(), footer) {
        (Some(se), Some(ft)) => peek_archive_header(se, ft).unwrap_or((220, 72 * 1024 * 1024, None)),
        _ => (220, 72 * 1024 * 1024, None),
    };

    let state = InstallerState {
        mode: if is_uninstall { "uninstall".into() } else { "install".into() },
        setup_exe,
        footer,
        default_install_dir,
        default_data_dir,
        required_bytes,
        total_files,
        detected_region: detect_region(),
        package_manifest,
    };

    let app = tauri::Builder::default()
        .manage(state)
        .manage(PendingSelfCleanup(Mutex::new(None)))
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let bg = if is_windows_dark_mode() {
                    tauri::window::Color(24, 26, 30, 255)
                } else {
                    tauri::window::Color(245, 246, 248, 255)
                };
                let _ = win.set_background_color(Some(bg));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_installer_context,
            inspect_target_dir,
            pick_install_dir,
            start_install,
            start_uninstall,
            launch_installed_app,
            open_folder,
            win_minimize,
            win_close,
            win_start_drag,
            win_set_height,
        ])
        .build(tauri::generate_context!())
        .expect("Failed to build Killfield TAS installer window");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(cleanup) = app_handle.try_state::<PendingSelfCleanup>() {
                if let Ok(mut guard) = cleanup.0.lock() {
                    if let Some(dir) = guard.take() {
                        #[cfg(windows)]
                        schedule_post_exit_self_cleanup(&dir);
                    }
                }
            }
        }
    });
}
