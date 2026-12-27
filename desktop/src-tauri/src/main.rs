#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Deserialize, Clone)]
struct ReadyPayload {
    url: String,
    port: u16,
    version: Option<String>,
}

struct BackendHandle {
    child: Child,
    _stdin: Option<ChildStdin>,
    #[cfg(windows)]
    job: isize,
}

impl BackendHandle {
    fn shutdown(&mut self) {
        self._stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        #[cfg(windows)]
        if self.job != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.job as _);
            }
            self.job = 0;
        }
    }
}

impl Drop for BackendHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BootStateDto {
    status: String, // "starting" | "ready" | "error"
    url: Option<String>,
    error: Option<String>,
}

struct SharedBootState {
    inner: Mutex<BootStateDto>,
    cv: Condvar,
}

impl SharedBootState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(BootStateDto {
                status: "starting".into(),
                url: None,
                error: None,
            }),
            cv: Condvar::new(),
        }
    }

    fn set_ready(&self, url: String) {
        if let Ok(mut g) = self.inner.lock() {
            g.status = "ready".into();
            g.url = Some(url);
            g.error = None;
            self.cv.notify_all();
        }
    }

    fn set_error(&self, err: String) {
        if let Ok(mut g) = self.inner.lock() {
            g.status = "error".into();
            g.url = None;
            g.error = Some(err);
            self.cv.notify_all();
        }
    }

    fn snapshot(&self) -> BootStateDto {
        self.inner
            .lock()
            .map(|g| g.clone())
            .unwrap_or(BootStateDto {
                status: "error".into(),
                url: None,
                error: Some("Internal boot lock poisoned".into()),
            })
    }

    fn wait_initial(&self, timeout: Duration) -> BootStateDto {
        let deadline = Instant::now() + timeout;
        let Ok(mut guard) = self.inner.lock() else {
            return self.snapshot();
        };
        while guard.status == "starting" {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (next, _) = match self.cv.wait_timeout(guard, deadline - now) {
                Ok(pair) => pair,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard = next;
        }
        guard.clone()
    }
}

#[tauri::command]
fn get_boot_state(state: State<'_, Arc<SharedBootState>>) -> BootStateDto {
    state.snapshot()
}

#[cfg(windows)]
fn is_windows_dark_mode() -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    let subkey: Vec<u16> = std::ffi::OsStr::new("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let val_name: Vec<u16> = std::ffi::OsStr::new("AppsUseLightTheme")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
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

fn strip_unc_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

#[cfg(windows)]
fn attach_kill_on_close_job(child: &Child) -> isize {
    use std::mem::size_of;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(job);
            return 0;
        }
        let proc_handle = child.as_raw_handle() as _;
        if AssignProcessToJobObject(job, proc_handle) == 0 {
            CloseHandle(job);
            return 0;
        }
        job as isize
    }
}

fn is_valid_app_dir(dir: &Path) -> bool {
    dir.join("launch.py").is_file()
        && dir.join("modified").join("viewer").join("kf_engine.wasm").is_file()
}

fn resolve_app_and_data_dirs(resource_dir: Option<PathBuf>) -> Result<(PathBuf, PathBuf, bool), String> {
    let exe_dir = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| strip_unc_prefix(d.to_path_buf())))
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let force_portable = env::args().any(|a| a == "--portable")
        || exe_dir.join("portable.flag").is_file();

    let mut candidates: Vec<(PathBuf, bool)> = Vec::new();
    if let Some(res) = resource_dir.map(strip_unc_prefix) {
        candidates.push((res.join("resources").join("app"), true));
        candidates.push((res.join("app"), true));
        candidates.push((res, true));
    }
    candidates.push((exe_dir.join("resources").join("app"), true));
    candidates.push((exe_dir.join("app"), false));
    candidates.push((exe_dir.clone(), false));

    // Dev/workspace walk-up so running target/release/killfield-tas-desktop.exe works directly
    let mut cur = Some(exe_dir.as_path());
    for _ in 0..8 {
        if let Some(p) = cur {
            candidates.push((p.to_path_buf(), false));
            cur = p.parent();
        }
    }
    if let Ok(cwd) = env::current_dir() {
        candidates.push((cwd, false));
    }

    let (app_dir, from_installed_bundle) = candidates
        .into_iter()
        .find(|(p, _)| is_valid_app_dir(p))
        .ok_or_else(|| "无法定位 Killfield TAS 运行目录（缺少 launch.py 或 kf_engine.wasm）。".to_string())?;

    let app_dir = strip_unc_prefix(app_dir);
    let portable = force_portable || !from_installed_bundle || app_dir.join("portable.flag").is_file();
    let data_dir = if portable {
        exe_dir.join("userdata")
    } else {
        let local_app = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| exe_dir.clone());
        local_app.join("Killfield TAS").join("userdata")
    };
    let _ = fs::create_dir_all(&data_dir);
    Ok((app_dir, strip_unc_prefix(data_dir), !portable))
}

fn spawn_backend(app_dir: &Path, data_dir: &Path, installed: bool) -> Result<(BackendHandle, ReadyPayload), String> {
    let bundled_py = app_dir.join("runtime").join("python.exe");
    let python_exe = if bundled_py.is_file() {
        bundled_py
    } else {
        PathBuf::from("python")
    };

    let mut cmd = Command::new(&python_exe);
    cmd.current_dir(app_dir)
        .arg("-B")
        .arg("-u")
        .arg(app_dir.join("launch.py"))
        .arg("--no-browser")
        .arg("--port")
        .arg("18623")
        .arg("--desktop")
        .arg("--app-dir")
        .arg(app_dir)
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--shell-version")
        .arg(env!("CARGO_PKG_VERSION"))
        .arg("--exit-on-stdin-eof")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if installed {
        cmd.arg("--installed");
    }

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动本地后端 ({:?}): {}", python_exe, e))?;

    #[cfg(windows)]
    let job = attach_kill_on_close_job(&child);

    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取本地后端 stdout".to_string())?;
    let stderr = child.stderr.take();

    let stderr_buf = Arc::new(Mutex::new(String::new()));
    if let Some(err_stream) = stderr {
        let cap = Arc::clone(&stderr_buf);
        thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut guard) = cap.lock() {
                    if guard.len() < 4096 {
                        guard.push_str(&line);
                        guard.push('\n');
                    }
                }
            }
        });
    }

    let (tx, rx) = std::sync::mpsc::channel::<Result<ReadyPayload, String>>();
    thread::spawn(move || {
        let mut lines = BufReader::new(stdout).lines();
        while let Some(Ok(line)) = lines.next() {
            if let Some(json_str) = line.strip_prefix("KILLFIELD_READY_JSON ") {
                match serde_json::from_str::<ReadyPayload>(json_str.trim()) {
                    Ok(payload) => {
                        let _ = tx.send(Ok(payload));
                        break;
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("后端握手解析失败: {}", e)));
                        return;
                    }
                }
            }
        }
        for _ in lines {}
    });

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(result) = rx.recv_timeout(Duration::from_millis(40)) {
            match result {
                Ok(payload) => {
                    let handle = BackendHandle {
                        child,
                        _stdin: stdin,
                        #[cfg(windows)]
                        job,
                    };
                    return Ok((handle, payload));
                }
                Err(msg) => {
                    let _ = child.kill();
                    return Err(msg);
                }
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let err_out = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
            return Err(format!("本地服务提前退出 ({}):\n{}", status, err_out.trim()));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let err_out = stderr_buf.lock().map(|g| g.clone()).unwrap_or_default();
            return Err(format!("等待本地引擎启动超时（15 秒）。\n{}", err_out.trim()));
        }
    }
}

fn main() {
    let smoke_out: Option<PathBuf> = env::args()
        .skip_while(|a| a != "--smoke-out")
        .nth(1)
        .map(PathBuf::from);

    let backend_slot: Arc<Mutex<Option<BackendHandle>>> = Arc::new(Mutex::new(None));
    let boot_state = Arc::new(SharedBootState::new());

    // Start the embedded Python HTTP backend IMMEDIATELY in parallel with Tauri/WebView2 init,
    // so by the time setup() runs (~150 ms) the local URL is already listening and the window
    // opens directly onto the real Killfield TAS UI (matching the web experience, zero splash hang).
    let backend_for_thread = Arc::clone(&backend_slot);
    let boot_for_thread = Arc::clone(&boot_state);
    let smoke_for_thread = smoke_out.clone();
    let app_handle_slot: Arc<Mutex<Option<tauri::AppHandle>>> = Arc::new(Mutex::new(None));
    let app_handle_for_thread = Arc::clone(&app_handle_slot);

    thread::spawn(move || {
        let start_res = resolve_app_and_data_dirs(None).and_then(|(app_dir, data_dir, installed)| {
            spawn_backend(&app_dir, &data_dir, installed)
                .map(|(h, p)| (h, p, app_dir, data_dir, installed))
        });

        match start_res {
            Ok((handle, payload, app_dir, data_dir, installed)) => {
                if let Ok(mut guard) = backend_for_thread.lock() {
                    *guard = Some(handle);
                }
                boot_for_thread.set_ready(payload.url.clone());

                if let Some(out_path) = smoke_for_thread {
                    // Verify live WebView2 loaded Killfield TAS AND core:window IPC works on 127.0.0.1.
                    let probe_js = r#"
                        (function() {
                            try {
                                var tw = window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.getCurrentWindow;
                                if (typeof tw !== 'function') return;
                                var w = tw();
                                var hasCtrl = !!document.getElementById('desktop-win-controls');
                                var isShell = document.documentElement.classList.contains('is-desktop-shell');
                                var hasGlobal = !!document.getElementById('tas-global-range');
                                var tb = document.querySelector('.viewer-toolbar');
                                var cb = document.getElementById('desktop-win-close');
                                if (!hasCtrl || !tb || !cb) return;
                                var tbDrag = getComputedStyle(tb).appRegion || getComputedStyle(tb).webkitAppRegion || '';
                                var cbDrag = getComputedStyle(cb).appRegion || getComputedStyle(cb).webkitAppRegion || '';
                                w.isMaximized().then(function(isMax) {
                                    return w.setTitle('SMOKE_OK:' + JSON.stringify({
                                        tauriIpcOk: true,
                                        hasWinControls: hasCtrl,
                                        isDesktopShell: isShell,
                                        hasGlobalRange: hasGlobal,
                                        winIsMaximized: !!isMax,
                                        tbDrag: tbDrag,
                                        cbDrag: cbDrag
                                    }));
                                }).catch(function(err) {
                                    w.setTitle('SMOKE_ERR:' + String(err)).catch(function() {});
                                });
                            } catch (e) {}
                        })();
                    "#;
                    let start_wait = Instant::now();
                    let mut ui_probe: Option<serde_json::Value> = None;
                    while start_wait.elapsed() < Duration::from_secs(6) {
                        if let Ok(g) = app_handle_for_thread.lock() {
                            if let Some(ah) = g.as_ref() {
                                if let Some(win) = ah.get_webview_window("main") {
                                    if let Ok(t) = win.title() {
                                        if let Some(json_part) = t.strip_prefix("SMOKE_OK:") {
                                            ui_probe = serde_json::from_str(json_part).ok();
                                            break;
                                        }
                                        if let Some(err_part) = t.strip_prefix("SMOKE_ERR:") {
                                            ui_probe = Some(serde_json::json!({ "tauriIpcOk": false, "error": err_part }));
                                            break;
                                        }
                                    }
                                    let _ = win.eval(probe_js);
                                }
                            }
                        }
                        thread::sleep(Duration::from_millis(250));
                    }
                    let summary = serde_json::json!({
                        "ok": true,
                        "url": payload.url,
                        "port": payload.port,
                        "version": payload.version,
                        "appDir": app_dir,
                        "dataDir": data_dir,
                        "installed": installed,
                        "uiProbe": ui_probe,
                    });
                    let _ = fs::write(&out_path, summary.to_string());
                    if let Ok(g) = app_handle_for_thread.lock() {
                        if let Some(ah) = g.as_ref() {
                            ah.exit(0);
                        }
                    }
                }
            }
            Err(err_msg) => {
                boot_for_thread.set_error(err_msg.clone());
                if let Some(out_path) = smoke_for_thread {
                    let summary = serde_json::json!({ "ok": false, "error": err_msg });
                    let _ = fs::write(&out_path, summary.to_string());
                    if let Ok(g) = app_handle_for_thread.lock() {
                        if let Some(ah) = g.as_ref() {
                            ah.exit(1);
                        }
                    }
                }
            }
        }
    });

    let boot_for_setup = Arc::clone(&boot_state);
    let backend_for_exit = Arc::clone(&backend_slot);
    let app_handle_for_setup = Arc::clone(&app_handle_slot);

    let app = tauri::Builder::default()
        .manage(Arc::clone(&boot_state))
        .invoke_handler(tauri::generate_handler![get_boot_state])
        .setup(move |app| {
            if let Ok(mut g) = app_handle_for_setup.lock() {
                *g = Some(app.handle().clone());
            }
            // Wait briefly (up to 1.5 s; normally < 150 ms) so we open directly onto Killfield TAS.
            let initial = boot_for_setup.wait_initial(Duration::from_millis(1500));
            let target_url = match (initial.status.as_str(), initial.url.as_deref()) {
                ("ready", Some(u)) => match u.parse() {
                    Ok(parsed) => WebviewUrl::External(parsed),
                    Err(_) => WebviewUrl::App("index.html".into()),
                },
                _ => WebviewUrl::App("index.html".into()),
            };

            let bg = if is_windows_dark_mode() {
                tauri::window::Color(19, 21, 25, 255)
            } else {
                tauri::window::Color(243, 241, 235, 255)
            };

            // Size window to the active/primary monitor's work area (excluding taskbar)
            // so laptops and smaller secondary displays never clip the bottom bar.
            let (mut init_w, mut init_h) = (1380.0_f64, 860.0_f64);
            let (mut min_w, mut min_h) = (860.0_f64, 540.0_f64);
            let mut win_pos: Option<(f64, f64)> = None;
            let picked_monitor = app
                .cursor_position()
                .ok()
                .and_then(|pt| app.monitor_from_point(pt.x, pt.y).ok().flatten())
                .or_else(|| app.primary_monitor().ok().flatten());
            if let Some(mon) = picked_monitor {
                let scale = mon.scale_factor().max(1.0);
                let area = mon.work_area();
                let wa_w = area.size.width as f64 / scale;
                let wa_h = area.size.height as f64 / scale;
                let wa_x = area.position.x as f64 / scale;
                let wa_y = area.position.y as f64 / scale;
                min_w = min_w.min(wa_w.max(320.0));
                min_h = min_h.min(wa_h.max(240.0));
                init_w = (wa_w * 0.90).min(1440.0).max(min_w).min(wa_w);
                init_h = (wa_h * 0.90).min(900.0).max(min_h).min(wa_h);
                win_pos = Some((
                    wa_x + ((wa_w - init_w) * 0.5).max(0.0),
                    wa_y + ((wa_h - init_h) * 0.5).max(0.0),
                ));
            }

            let mut builder = WebviewWindowBuilder::new(app, "main", target_url)
                .title("Killfield TAS")
                .inner_size(init_w, init_h)
                .min_inner_size(min_w, min_h)
                .resizable(true)
                .decorations(false)
                .shadow(true)
                .disable_drag_drop_handler()
                .background_color(bg);
            if let Some((px, py)) = win_pos {
                builder = builder.position(px, py);
            } else {
                builder = builder.center();
            }
            builder.build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Killfield TAS desktop application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = backend_for_exit.lock() {
                if let Some(mut handle) = guard.take() {
                    handle.shutdown();
                }
            }
        }
    });
}
