#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use flate2::read::ZlibDecoder;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

const FOOTER_MAGIC: &[u8; 8] = b"KFSETUP1";
const FOOTER_LEN: u64 = 40;

#[cfg(windows)]
fn show_error_box(title: &str, msg: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let wt: Vec<u16> = std::ffi::OsStr::new(title).encode_wide().chain(std::iter::once(0)).collect();
    let wm: Vec<u16> = std::ffi::OsStr::new(msg).encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), wm.as_ptr(), wt.as_ptr(), MB_OK | MB_ICONERROR);
    }
}

#[cfg(not(windows))]
fn show_error_box(_title: &str, msg: &str) {
    eprintln!("{msg}");
}

fn sanitize_rel_path(raw: &str) -> Result<PathBuf, String> {
    let norm = raw.replace('\\', "/");
    if norm.is_empty() || norm.starts_with('/') || norm.contains(':') {
        return Err(format!("非法路径: {raw}"));
    }
    let mut out = PathBuf::new();
    for c in Path::new(&norm).components() {
        match c {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return Err(format!("非法路径穿越: {raw}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("空路径".into());
    }
    Ok(out)
}

fn extract_ui_bundle(setup_exe: &Path, out_dir: &Path) -> Result<PathBuf, String> {
    let mut f = File::open(setup_exe).map_err(|e| format!("无法打开安装包: {e}"))?;
    let total_len = f.metadata().map_err(|e| e.to_string())?.len();
    if total_len < FOOTER_LEN {
        return Err("安装包不完整或已损坏（缺少尾部签名）。".into());
    }
    f.seek(SeekFrom::End(-(FOOTER_LEN as i64))).map_err(|e| e.to_string())?;
    let mut footer = [0u8; 40];
    f.read_exact(&mut footer).map_err(|e| e.to_string())?;
    if &footer[0..8] != FOOTER_MAGIC {
        return Err("安装包格式无效（未找到 KFSETUP1 数据段）。".into());
    }
    let ui_offset = u64::from_le_bytes(footer[8..16].try_into().unwrap());
    let ui_len = u64::from_le_bytes(footer[16..24].try_into().unwrap());
    if ui_offset.saturating_add(ui_len) > total_len - FOOTER_LEN {
        return Err("安装包 UI 数据段范围异常，文件可能未下载完整。".into());
    }

    fs::create_dir_all(out_dir).map_err(|e| format!("无法创建临时目录: {e}"))?;
    f.seek(SeekFrom::Start(ui_offset)).map_err(|e| e.to_string())?;
    let mut dec = ZlibDecoder::new(f.take(ui_len));

    let mut hdr = [0u8; 12];
    dec.read_exact(&mut hdr).map_err(|e| format!("解压向导界面失败: {e}"))?;
    let total_files = u32::from_le_bytes(hdr[0..4].try_into().unwrap());

    let mut buf = vec![0u8; 64 * 1024];
    for _ in 0..total_files {
        let mut plen_b = [0u8; 2];
        dec.read_exact(&mut plen_b).map_err(|e| e.to_string())?;
        let plen = u16::from_le_bytes(plen_b) as usize;
        let mut pbytes = vec![0u8; plen];
        dec.read_exact(&mut pbytes).map_err(|e| e.to_string())?;
        let rel_s = String::from_utf8(pbytes).map_err(|e| e.to_string())?;
        let rel = sanitize_rel_path(&rel_s)?;

        let mut flen_b = [0u8; 8];
        dec.read_exact(&mut flen_b).map_err(|e| e.to_string())?;
        let mut rem = u64::from_le_bytes(flen_b);

        let dest = out_dir.join(&rel);
        if let Some(p) = dest.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let mut out = File::create(&dest).map_err(|e| format!("释放临时文件失败: {e}"))?;
        while rem > 0 {
            let want = (rem as usize).min(buf.len());
            let n = dec.read(&mut buf[..want]).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("安装包 UI 数据截断".into());
            }
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            rem -= n as u64;
        }
    }

    let ui_exe = out_dir.join("installer-ui.exe");
    if !ui_exe.is_file() {
        return Err("未在安装包内找到安装向导主程序。".into());
    }
    Ok(ui_exe)
}

fn run() -> Result<i32, String> {
    let self_exe = env::current_exe().map_err(|e| format!("无法获取当前安装包路径: {e}"))?;
    let temp_root = env::temp_dir().join(format!("KillfieldSetup-{}", std::process::id()));

    struct Guard(PathBuf);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _guard = Guard(temp_root.clone());

    let ui_exe = extract_ui_bundle(&self_exe, &temp_root)?;
    let forwarded: Vec<String> = env::args().skip(1).collect();
    let status = Command::new(&ui_exe)
        .current_dir(&temp_root)
        .arg("--setup-exe")
        .arg(&self_exe)
        .args(&forwarded)
        .status()
        .map_err(|e| format!("无法启动安装向导界面（请确认系统已安装 Microsoft Edge WebView2 运行时）: {e}"))?;

    Ok(status.code().unwrap_or(0))
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(err) => {
            let silent = env::args().any(|a| a.starts_with("--silent"));
            if silent {
                eprintln!("{err}");
            } else {
                show_error_box("Killfield TAS 安装向导", &err);
            }
            std::process::exit(1);
        }
    }
}
