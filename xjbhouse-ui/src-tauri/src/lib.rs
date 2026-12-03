pub mod bridge;
pub mod notify;
pub mod telemetry;
pub mod updater;
pub mod vr_overlay;

use bridge::NativeBridge;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use telemetry::{resolve_telemetry_port, TelemetryCache, TelemetryHub};
use vr_overlay::VrOverlayController;

#[derive(Clone, Default, Serialize)]
pub struct LaunchConfig {
    pub overlay_mode: bool,
    pub driver_dir: Option<String>,
    pub initial_page: Option<String>,
    pub initial_theme: Option<String>,
    pub open_tab: Option<String>,
}

#[cfg(target_os = "windows")]
struct SingleInstanceGuard(*mut core::ffi::c_void);

#[cfg(target_os = "windows")]
unsafe impl Send for SingleInstanceGuard {}
#[cfg(target_os = "windows")]
unsafe impl Sync for SingleInstanceGuard {}

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(
                    windows::Win32::Foundation::HANDLE(self.0),
                );
            }
            self.0 = core::ptr::null_mut();
        }
    }
}

pub struct AppState {
    pub launch: LaunchConfig,
    pub bridge: NativeBridge,
    pub telemetry: TelemetryHub,
    pub vr: VrOverlayController,
    #[cfg(target_os = "windows")]
    _single_instance: Option<SingleInstanceGuard>,
}

#[derive(Serialize)]
pub struct AppInfoResponse {
    pub product: &'static str,
    pub version: String,
    pub bridge_loaded: bool,
    pub bridge_path: Option<String>,
    pub telemetry_port: u16,
    pub telemetry_connected: bool,
    pub vr_overlay_running: bool,
    pub vr_overlay_visible: bool,
    pub launch: LaunchConfig,
}

#[tauri::command]
fn xjb_app_info(state: State<'_, AppState>) -> AppInfoResponse {
    let snap = state.telemetry.snapshot();
    AppInfoResponse {
        product: "XJBHouse",
        version: state.bridge.version(),
        bridge_loaded: state.bridge.is_loaded(),
        bridge_path: state.bridge.loaded_path(),
        telemetry_port: snap.port,
        telemetry_connected: snap.connected,
        vr_overlay_running: state.vr.is_running(),
        vr_overlay_visible: state.vr.is_visible(),
        launch: state.launch.clone(),
    }
}

#[tauri::command]
fn xjb_telemetry_snapshot(state: State<'_, AppState>) -> TelemetryCache {
    state.telemetry.snapshot()
}

#[tauri::command]
fn xjb_telemetry_cmd(state: State<'_, AppState>, command: Value) -> Result<u64, String> {
    state.telemetry.send_command(command)
}

#[cfg(target_os = "windows")]
fn run_elevated_self(flag: &str, steamvr: &str) -> Result<Value, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    extern "system" {
        fn WaitForSingleObject(hHandle: *mut core::ffi::c_void, dwMilliseconds: u32) -> u32;
        fn GetExitCodeProcess(hProcess: *mut core::ffi::c_void, lpExitCode: *mut u32) -> i32;
    }

    let result_path = std::env::temp_dir().join(format!("xjbhouse-uac-{}.json", std::process::id()));
    let _ = std::fs::remove_file(&result_path);

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_w: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
    let verb_w: Vec<u16> = "runas\0".encode_utf16().collect();

    let esc = |s: &str| s.replace('"', "\\\"");
    let arg_str = format!(
        "{} \"{}\" \"{}\"",
        flag,
        esc(steamvr),
        esc(&result_path.to_string_lossy())
    );
    let args_w: Vec<u16> = std::ffi::OsStr::new(&arg_str)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let dir_w: Vec<u16> = exe
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();

    unsafe {
        let mut sei = SHELLEXECUTEINFOW {
            cbSize: core::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: PCWSTR(verb_w.as_ptr()),
            lpFile: PCWSTR(exe_w.as_ptr()),
            lpParameters: PCWSTR(args_w.as_ptr()),
            lpDirectory: PCWSTR(dir_w.as_ptr()),
            nShow: SW_HIDE.0 as i32,
            ..Default::default()
        };
        ShellExecuteExW(&mut sei).map_err(|_| "已取消管理员 UAC 授权".to_string())?;
        if !sei.hProcess.is_invalid() {
            WaitForSingleObject(sei.hProcess.0, 60_000);
            let mut code: u32 = 1;
            GetExitCodeProcess(sei.hProcess.0, &mut code);
            let _ = CloseHandle(sei.hProcess);

            if let Ok(text) = std::fs::read_to_string(&result_path) {
                let _ = std::fs::remove_file(&result_path);
                if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
                        return Ok(parsed.get("data").cloned().unwrap_or_else(|| json!({})));
                    } else if let Some(err) = parsed.get("error").and_then(Value::as_str) {
                        return Err(err.to_string());
                    }
                }
            }
            let _ = std::fs::remove_file(&result_path);
            if code != 0 {
                return Err(format!("管理员子进程执行失败 (退出码 {})", code));
            }
        }
    }
    Ok(json!({}))
}

#[tauri::command]
async fn xjb_bridge_invoke(
    state: State<'_, AppState>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let bridge = state.bridge.clone();
    let m_clone = method.clone();
    let p_clone = params.clone();
    let first = tokio::task::spawn_blocking(move || bridge.call_checked(&m_clone, &p_clone))
        .await
        .map_err(|e| e.to_string())?;

    match first {
        Ok(data) => Ok(data),
        Err(err) => {
            #[cfg(target_os = "windows")]
            if err.access_denied && (method == "installer.install" || method == "installer.uninstall") {
                let flag = if method == "installer.install" {
                    "--elevated-install"
                } else {
                    "--elevated-uninstall"
                };
                let steamvr = params
                    .get("steamvr")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                return tokio::task::spawn_blocking(move || run_elevated_self(flag, &steamvr))
                    .await
                    .map_err(|e| e.to_string())?;
            }
            Err(err.message)
        }
    }
}

#[tauri::command]
fn xjb_vr_keyboard(
    state: State<'_, AppState>,
    description: String,
    existing: String,
    user_value: u64,
) -> bool {
    state
        .bridge
        .vr_show_keyboard(&description, &existing, user_value)
}

#[tauri::command]
fn xjb_toggle_vr_overlay(
    app: AppHandle,
    state: State<'_, AppState>,
    enable: bool,
) -> Result<bool, String> {
    if enable {
        state.vr.start(app, state.bridge.clone())?;
        Ok(true)
    } else {
        state.vr.stop();
        Ok(false)
    }
}

pub(crate) fn tab_to_wparam(tab: Option<&str>) -> usize {
    match tab.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("firmware") => 1,
        Some("room") => 2,
        Some("rf") => 3,
        Some("devices") => 4,
        Some("bases") => 5,
        Some("logs") => 6,
        _ => 0,
    }
}

pub(crate) fn wparam_to_tab(code: usize) -> Option<&'static str> {
    match code {
        1 => Some("firmware"),
        2 => Some("room"),
        3 => Some("rf"),
        4 => Some("devices"),
        5 => Some("bases"),
        6 => Some("logs"),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
static MAIN_APP_HANDLE: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "windows")]
const WIN_SUBCLASS_ID: usize = 0x584A_4201;

#[cfg(target_os = "windows")]
const WM_APP_RESTORE: u32 = windows::Win32::UI::WindowsAndMessaging::WM_APP + 0x42;

#[cfg(target_os = "windows")]
unsafe extern "system" fn xjb_main_subclass_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    uid_subclass: usize,
    _dw_ref_data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use std::cell::Cell;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        IsIconic, IsZoomed, SetForegroundWindow, ShowWindow, SC_MINIMIZE, SC_RESTORE, SW_RESTORE,
        WA_INACTIVE, WM_ACTIVATE, WM_NCDESTROY, WM_SYSCOMMAND,
    };

    thread_local! {
        static IN_RESTORE: Cell<bool> = const { Cell::new(false) };
    }

    match msg {
        WM_SYSCOMMAND => {
            let cmd = wparam.0 & 0xFFF0;
            if cmd == SC_RESTORE as usize {
                return DefSubclassProc(hwnd, msg, WPARAM(SC_RESTORE as usize), lparam);
            }
            if cmd == SC_MINIMIZE as usize {
                return DefSubclassProc(hwnd, msg, WPARAM(SC_MINIMIZE as usize), lparam);
            }
        }
        WM_ACTIVATE => {
            if (wparam.0 & 0xFFFF) != WA_INACTIVE as usize && IsIconic(hwnd).as_bool() {
                let reentrant = IN_RESTORE.with(|f| f.replace(true));
                if !reentrant {
                    let _ = DefSubclassProc(
                        hwnd,
                        WM_SYSCOMMAND,
                        WPARAM(SC_RESTORE as usize),
                        LPARAM(0),
                    );
                    if IsIconic(hwnd).as_bool() {
                        let _ = ShowWindow(hwnd, SW_RESTORE);
                    }
                    IN_RESTORE.with(|f| f.set(false));
                }
            }
        }
        m if m == WM_APP_RESTORE => {
            if IsIconic(hwnd).as_bool() {
                let _ = DefSubclassProc(
                    hwnd,
                    WM_SYSCOMMAND,
                    WPARAM(SC_RESTORE as usize),
                    LPARAM(0),
                );
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }
            } else if !IsZoomed(hwnd).as_bool() {
                // Keep tao's internal WindowFlags::MINIMIZED cleared if cross-process
                // ShowWindow(SW_RESTORE) already unminimized the HWND before this message ran.
                let _ = DefSubclassProc(
                    hwnd,
                    WM_SYSCOMMAND,
                    WPARAM(SC_RESTORE as usize),
                    LPARAM(0),
                );
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = SetForegroundWindow(hwnd);
            if let Some(tab) = wparam_to_tab(wparam.0) {
                if let Some(app) = MAIN_APP_HANDLE.get() {
                    let _ = app.emit("xjb://open-tab", json!({ "tab": tab }));
                }
            }
            return LRESULT(0);
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(hwnd, Some(xjb_main_subclass_proc), uid_subclass);
        }
        _ => {}
    }

    DefSubclassProc(hwnd, msg, wparam, lparam)
}

#[cfg(target_os = "windows")]
fn install_main_window_subclass(app: &AppHandle) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::SetWindowSubclass;

    let _ = MAIN_APP_HANDLE.set(app.clone());
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(handle) = win.window_handle() else {
        return;
    };
    let hwnd = match handle.as_raw() {
        RawWindowHandle::Win32(h) => HWND(h.hwnd.get() as *mut core::ffi::c_void),
        _ => return,
    };
    unsafe {
        let _ = SetWindowSubclass(hwnd, Some(xjb_main_subclass_proc), WIN_SUBCLASS_ID, 0);
    }
}

pub(crate) fn restore_main_window(app: &AppHandle, target_tab: Option<&str>) {
    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::PostMessageW;

        if let Some(win) = app.get_webview_window("main") {
            if let Ok(handle) = win.window_handle() {
                if let RawWindowHandle::Win32(h) = handle.as_raw() {
                    let hwnd = HWND(h.hwnd.get() as *mut core::ffi::c_void);
                    let tab_code = tab_to_wparam(target_tab);
                    unsafe {
                        let _ = PostMessageW(hwnd, WM_APP_RESTORE, WPARAM(tab_code), LPARAM(0));
                    }
                    return;
                }
            }
        }
    }

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    if let Some(tab) = target_tab.filter(|t| !t.trim().is_empty()) {
        let _ = app.emit("xjb://open-tab", json!({ "tab": tab.trim() }));
    }
}

#[cfg(target_os = "windows")]
fn acquire_desktop_single_instance(open_tab: Option<&str>) -> Option<SingleInstanceGuard> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, PostMessageW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    const ERROR_ALREADY_EXISTS: u32 = 183;

    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *mut core::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut core::ffi::c_void;
        fn GetLastError() -> u32;
    }

    let mutex_name: Vec<u16> = "Local\\XJBHouse_Desktop_SingleInstance\0"
        .encode_utf16()
        .collect();
    unsafe {
        let handle = CreateMutexW(core::ptr::null_mut(), 0, mutex_name.as_ptr());
        if handle.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(HANDLE(handle));
            let class_w: Vec<u16> = "Tauri Window\0".encode_utf16().collect();
            let title_w: Vec<u16> = "XJBHouse\0".encode_utf16().collect();
            let existing = FindWindowW(PCWSTR(class_w.as_ptr()), PCWSTR(title_w.as_ptr()))
                .ok()
                .filter(|h| !h.is_invalid())
                .or_else(|| {
                    FindWindowW(PCWSTR::null(), PCWSTR(title_w.as_ptr()))
                        .ok()
                        .filter(|h| !h.is_invalid())
                });
            if let Some(hwnd) = existing {
                let tab_code = tab_to_wparam(open_tab);
                let _ = PostMessageW(hwnd, WM_APP_RESTORE, WPARAM(tab_code), LPARAM(0));
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = SetForegroundWindow(hwnd);
            }
            std::process::exit(0);
        }
        Some(SingleInstanceGuard(handle))
    }
}

#[tauri::command]
fn xjb_set_theme(app: AppHandle, mode: String) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_minimized().unwrap_or(false) {
            return Ok(());
        }
        let theme = match mode.as_str() {
            "light" => Some(tauri::Theme::Light),
            "dark" => Some(tauri::Theme::Dark),
            _ => None,
        };
        win.set_theme(theme).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn xjb_check_update(
    state: State<'_, AppState>,
    channel: Option<String>,
    custom_mirror: Option<String>,
) -> Result<updater::OtaCheckResult, String> {
    let current = state.bridge.version();
    let ch = channel.unwrap_or_else(|| "auto".to_string());
    let mirror = custom_mirror.unwrap_or_default();
    tokio::task::spawn_blocking(move || updater::check_update(&current, &ch, &mirror))
        .await
        .map_err(|e| format!("更新检查任务异常: {}", e))
}

#[tauri::command]
async fn xjb_apply_update(
    app: AppHandle,
    download_url: String,
    channel: Option<String>,
    custom_mirror: Option<String>,
) -> Result<(), String> {
    let ch = channel.unwrap_or_else(|| "auto".to_string());
    let mirror = custom_mirror.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        updater::download_and_apply_update(app, &download_url, &ch, &mirror)
    })
    .await
    .map_err(|e| format!("更新任务异常: {}", e))?
}

#[tauri::command]
fn xjb_open_external(url: String) -> Result<(), String> {
    updater::open_external_url(&url)
}

#[tauri::command]
fn xjb_notify_user(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    body: String,
    vr_text: Option<String>,
    persistent: Option<bool>,
    dedupe_key: Option<String>,
    target_tab: Option<String>,
) -> bool {
    let suppress_desktop = state.launch.initial_page.is_some();
    notify::notify_user(
        Some(&app),
        &state.bridge,
        state.vr.is_running(),
        suppress_desktop,
        &title,
        &body,
        vr_text.as_deref(),
        persistent.unwrap_or(false),
        dedupe_key.as_deref(),
        target_tab.as_deref(),
    )
}

fn spawn_startup_monitor(app: AppHandle, bridge: NativeBridge, vr: VrOverlayController) {
    let _ = std::thread::Builder::new()
        .name("xjbhouse-startup-monitor".to_string())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1800));

            if let Ok(status) = bridge.call_checked("installer.status", &json!({})) {
                if status.get("replaced").and_then(Value::as_bool) == Some(true) {
                    let _ = app.emit("xjb://driver-replaced", &status);
                    notify::notify_user(
                        Some(&app),
                        &bridge,
                        vr.is_running(),
                        false,
                        "XJBHouse · 驱动已被覆盖",
                        "检测到 SteamVR 更新覆盖了 XJBHouse 驱动，点击前往一键修复。",
                        Some("SteamVR 更新已覆盖 XJBHouse 驱动，请打开 XJBHouse 一键重新注入"),
                        true,
                        Some("driver-replaced"),
                        Some("room"),
                    );
                }
            }

            let current = bridge.version();
            let res = updater::check_update(&current, "auto", "");
            if res.has_update && res.error.is_empty() {
                let _ = app.emit("xjb://ota-update", &res);
                let ver = &res.latest_version;
                let title = format!("发现新版本 {}", ver);
                let body = "点击打开 XJBHouse「驱动固件」页一键在线更新。";
                let vr_text = format!(
                    "XJBHouse 发现新版本 {}，可在桌面端或 VR 面板「驱动固件」页一键更新",
                    ver
                );
                let dedupe_key = format!("ota:{}", ver);
                notify::notify_user(
                    Some(&app),
                    &bridge,
                    vr.is_running(),
                    false,
                    &title,
                    body,
                    Some(&vr_text),
                    false,
                    Some(&dedupe_key),
                    Some("firmware"),
                );
            }
        });
}

fn run_cli_check() {
    let bridge = NativeBridge::load_default();

    if let Ok(status) = bridge.call_checked("installer.status", &json!({})) {
        if status.get("replaced").and_then(Value::as_bool) == Some(true) {
            notify::notify_desktop_blocking(
                "XJBHouse · 驱动已被覆盖",
                "检测到 SteamVR 更新覆盖了 XJBHouse 驱动，点击前往一键修复。",
                Some("driver-replaced"),
                Some("room"),
            );
        }
    }

    let current = bridge.version();
    let res = updater::check_update(&current, "auto", "");
    if res.has_update && res.error.is_empty() {
        let ver = &res.latest_version;
        let title = format!("发现新版本 {}", ver);
        let dedupe_key = format!("ota:{}", ver);
        notify::notify_desktop_blocking(
            &title,
            "点击打开 XJBHouse「驱动固件」页一键在线更新。",
            Some(&dedupe_key),
            Some("firmware"),
        );
    }

    bridge.shutdown();
}

fn parse_cli_args() -> (LaunchConfig, bool) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut cfg = LaunchConfig::default();
    let mut check_only = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--overlay" => cfg.overlay_mode = true,
            "--check" => {
                check_only = true;
                let rest = args[i + 1..].join(" ");
                if !rest.is_empty() {
                    cfg.driver_dir = Some(rest);
                }
                break;
            }
            "--driver" => {
                let rest = args[i + 1..].join(" ");
                if !rest.is_empty() {
                    cfg.driver_dir = Some(rest);
                }
                break;
            }
            "--page" if i + 1 < args.len() => {
                cfg.initial_page = Some(args[i + 1].clone());
                i += 1;
            }
            "--open-tab" if i + 1 < args.len() => {
                cfg.open_tab = Some(args[i + 1].clone());
                i += 1;
            }
            "--theme" if i + 1 < args.len() => {
                cfg.initial_theme = Some(args[i + 1].clone());
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    (cfg, check_only)
}

pub fn run() {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(first) = raw_args.first().map(String::as_str) {
        if first == "--elevated-install" || first == "--elevated-uninstall" {
            let steamvr = raw_args.get(1).cloned().unwrap_or_default();
            let out_file = raw_args.get(2).cloned().unwrap_or_default();
            let bridge = NativeBridge::load_default();
            let method = if first == "--elevated-install" {
                "installer.install"
            } else {
                "installer.uninstall"
            };
            let params = if steamvr.is_empty() {
                json!({})
            } else {
                json!({ "steamvr": steamvr })
            };
            let code = match bridge.call_checked(method, &params) {
                Ok(data) => {
                    if !out_file.is_empty() {
                        let _ = std::fs::write(&out_file, json!({"ok": true, "data": data}).to_string());
                    }
                    0
                }
                Err(e) => {
                    if !out_file.is_empty() {
                        let _ = std::fs::write(&out_file, json!({"ok": false, "error": e.message}).to_string());
                    }
                    1
                }
            };
            bridge.shutdown();
            std::process::exit(code);
        }
    }

    let (launch, check_only) = parse_cli_args();
    if check_only {
        run_cli_check();
        return;
    }

    #[cfg(target_os = "windows")]
    let single_instance = if !launch.overlay_mode && launch.initial_page.is_none() {
        acquire_desktop_single_instance(launch.open_tab.as_deref())
    } else {
        None
    };

    let bridge = NativeBridge::load_default();
    let telemetry = TelemetryHub::new(resolve_telemetry_port());
    let vr = VrOverlayController::new(launch.overlay_mode);

    let overlay_on_boot = launch.overlay_mode;
    let skip_startup_monitor = launch.initial_page.is_some();
    let app_state = AppState {
        launch,
        bridge: bridge.clone(),
        telemetry: telemetry.clone(),
        vr: vr.clone(),
        #[cfg(target_os = "windows")]
        _single_instance: single_instance,
    };

    tauri::Builder::default()
        .manage(app_state)
        .setup(move |app| {
            telemetry.spawn_worker(Some(app.handle().clone()));
            if overlay_on_boot {
                if vr.start(app.handle().clone(), bridge.clone()).is_err() {
                    std::process::exit(0);
                }
            } else {
                #[cfg(target_os = "windows")]
                install_main_window_subclass(app.handle());
            }
            if !skip_startup_monitor {
                spawn_startup_monitor(app.handle().clone(), bridge.clone(), vr.clone());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            xjb_app_info,
            xjb_telemetry_snapshot,
            xjb_telemetry_cmd,
            xjb_bridge_invoke,
            xjb_vr_keyboard,
            xjb_toggle_vr_overlay,
            xjb_set_theme,
            xjb_check_update,
            xjb_apply_update,
            xjb_open_external,
            xjb_notify_user,
        ])
        .build(tauri::generate_context!())
        .expect("error while building XJBHouse")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let st = app_handle.state::<AppState>();
                st.vr.stop();
                st.bridge.shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_wparam_roundtrip() {
        assert_eq!(tab_to_wparam(Some("firmware")), 1);
        assert_eq!(wparam_to_tab(1), Some("firmware"));
        assert_eq!(tab_to_wparam(Some("room")), 2);
        assert_eq!(wparam_to_tab(2), Some("room"));
        assert_eq!(tab_to_wparam(Some("rf")), 3);
        assert_eq!(wparam_to_tab(3), Some("rf"));
        assert_eq!(tab_to_wparam(Some("devices")), 4);
        assert_eq!(wparam_to_tab(4), Some("devices"));
        assert_eq!(tab_to_wparam(Some("bases")), 5);
        assert_eq!(wparam_to_tab(5), Some("bases"));
        assert_eq!(tab_to_wparam(Some("logs")), 6);
        assert_eq!(wparam_to_tab(6), Some("logs"));
        assert_eq!(tab_to_wparam(None), 0);
        assert_eq!(tab_to_wparam(Some("unknown")), 0);
        assert_eq!(wparam_to_tab(0), None);
    }
}
