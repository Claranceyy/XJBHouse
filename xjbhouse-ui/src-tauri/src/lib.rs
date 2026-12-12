#[cfg(target_os = "windows")]
mod elevated;
mod body_map;
pub mod bridge;
pub mod calib_audio;
pub mod face_plugins;
pub mod notify;
pub mod telemetry;
pub mod updater;
pub mod vr_overlay;
mod steamvr_logs;
mod diagnostics;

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
    pub post_ota: bool,
    pub deep_link_url: Option<String>,
    pub target_device: Option<String>,
    pub ota_rollback_error: Option<String>,
}

#[cfg(target_os = "windows")]
const SINGLE_INSTANCE_MUTEX_NAME: &str = "Local\\XJBHouse_Desktop_SingleInstance\0";
#[cfg(target_os = "windows")]
const WINDOW_INFO_MAPPING_NAME: &str = "Local\\XJBHouse_Desktop_WindowInfo\0";
#[cfg(target_os = "windows")]
const WINDOW_INFO_MAGIC: u64 = 0x584A_4248_574E_4431; // "XJBHWND1"

#[cfg(target_os = "windows")]
#[repr(C)]
struct SharedDesktopWindowInfo {
    magic: std::sync::atomic::AtomicU64,
    hwnd: std::sync::atomic::AtomicU64,
    pid: std::sync::atomic::AtomicU32,
    reserved: u32,
}

#[cfg(target_os = "windows")]
pub(crate) struct DesktopWindowInfoMapping {
    mapping_handle: *mut core::ffi::c_void,
    view_ptr: *mut core::ffi::c_void,
}

#[cfg(target_os = "windows")]
unsafe impl Send for DesktopWindowInfoMapping {}
#[cfg(target_os = "windows")]
unsafe impl Sync for DesktopWindowInfoMapping {}

#[cfg(target_os = "windows")]
impl DesktopWindowInfoMapping {
    pub(crate) fn create_named(name_nul: &str) -> Option<Self> {
        use std::sync::atomic::Ordering;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows::Win32::System::Memory::{
            CreateFileMappingW, MapViewOfFile, FILE_MAP_ALL_ACCESS, PAGE_READWRITE,
        };

        let name_w: Vec<u16> = name_nul.encode_utf16().collect();
        let map_size = core::mem::size_of::<SharedDesktopWindowInfo>() as u32;
        unsafe {
            let h = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                None,
                PAGE_READWRITE,
                0,
                map_size,
                PCWSTR(name_w.as_ptr()),
            )
            .ok()?;
            if h.is_invalid() {
                return None;
            }
            let view = MapViewOfFile(h, FILE_MAP_ALL_ACCESS, 0, 0, map_size as usize);
            if view.Value.is_null() {
                let _ = CloseHandle(h);
                return None;
            }
            let info = &*(view.Value as *const SharedDesktopWindowInfo);
            info.magic.store(0, Ordering::Release);
            info.hwnd.store(0, Ordering::Relaxed);
            info.pid.store(0, Ordering::Relaxed);
            Some(Self {
                mapping_handle: h.0,
                view_ptr: view.Value,
            })
        }
    }

    pub(crate) fn publish(&self, hwnd: windows::Win32::Foundation::HWND, pid: u32) {
        use std::sync::atomic::Ordering;
        if self.view_ptr.is_null() {
            return;
        }
        unsafe {
            let info = &*(self.view_ptr as *const SharedDesktopWindowInfo);
            info.magic.store(0, Ordering::Release);
            info.hwnd.store(hwnd.0 as usize as u64, Ordering::Relaxed);
            info.pid.store(pid, Ordering::Relaxed);
            info.magic.store(WINDOW_INFO_MAGIC, Ordering::Release);
        }
    }

    pub(crate) fn read_named(name_nul: &str) -> Option<(windows::Win32::Foundation::HWND, u32)> {
        use std::sync::atomic::Ordering;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, HWND};
        use windows::Win32::System::Memory::{
            MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ,
        };
        use windows::Win32::UI::WindowsAndMessaging::IsWindow;

        let name_w: Vec<u16> = name_nul.encode_utf16().collect();
        let map_size = core::mem::size_of::<SharedDesktopWindowInfo>();
        unsafe {
            let h = OpenFileMappingW(FILE_MAP_READ.0, false, PCWSTR(name_w.as_ptr())).ok()?;
            if h.is_invalid() {
                return None;
            }
            let view = MapViewOfFile(h, FILE_MAP_READ, 0, 0, map_size);
            if view.Value.is_null() {
                let _ = CloseHandle(h);
                return None;
            }
            let info = &*(view.Value as *const SharedDesktopWindowInfo);
            let magic = info.magic.load(Ordering::Acquire);
            let hwnd_raw = info.hwnd.load(Ordering::Relaxed);
            let pid = info.pid.load(Ordering::Relaxed);
            let _ = UnmapViewOfFile(view);
            let _ = CloseHandle(h);

            if magic != WINDOW_INFO_MAGIC || hwnd_raw == 0 || pid == 0 {
                return None;
            }
            let hwnd = HWND(hwnd_raw as usize as *mut core::ffi::c_void);
            if !IsWindow(hwnd).as_bool() {
                return None;
            }
            Some((hwnd, pid))
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for DesktopWindowInfoMapping {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::Memory::{UnmapViewOfFile, MEMORY_MAPPED_VIEW_ADDRESS};

        unsafe {
            if !self.view_ptr.is_null() {
                let info = &*(self.view_ptr as *const SharedDesktopWindowInfo);
                info.magic.store(0, Ordering::Release);
                let _ = UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS {
                    Value: self.view_ptr,
                });
                self.view_ptr = core::ptr::null_mut();
            }
            if !self.mapping_handle.is_null() {
                let _ = CloseHandle(HANDLE(self.mapping_handle));
                self.mapping_handle = core::ptr::null_mut();
            }
        }
    }
}

#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    mutex_handle: *mut core::ffi::c_void,
    window_info: Option<DesktopWindowInfoMapping>,
}

#[cfg(target_os = "windows")]
unsafe impl Send for SingleInstanceGuard {}
#[cfg(target_os = "windows")]
unsafe impl Sync for SingleInstanceGuard {}

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        self.window_info = None;
        if !self.mutex_handle.is_null() {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(
                    windows::Win32::Foundation::HANDLE(self.mutex_handle),
                );
            }
            self.mutex_handle = core::ptr::null_mut();
        }
    }
}

pub struct SavedNormalWindowBounds {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

pub struct AppState {
    pub launch: LaunchConfig,
    pub bridge: NativeBridge,
    pub telemetry: TelemetryHub,
    pub vr: VrOverlayController,
    pub face_plugins: std::sync::Arc<face_plugins::FacePluginManager>,
    pub normal_bounds: std::sync::Mutex<Option<SavedNormalWindowBounds>>,
    pub flash_guard: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub allow_exit: std::sync::Arc<std::sync::atomic::AtomicBool>,
    #[cfg(target_os = "windows")]
    _single_instance: Option<SingleInstanceGuard>,
}

impl AppState {
    pub fn is_flashing_active(&self) -> bool {
        self.flash_guard
            .load(std::sync::atomic::Ordering::Acquire)
            || self.bridge.is_job_running()
    }
}

#[tauri::command]
fn xjb_set_flash_guard(state: State<'_, AppState>, active: bool) {
    state
        .flash_guard
        .store(active, std::sync::atomic::Ordering::Release);
}

#[tauri::command]
fn xjb_set_ui_visible(state: State<'_, AppState>, app: AppHandle, visible: bool) {
    if state.launch.overlay_mode {
        // Overlay mode visibility is governed exclusively by SteamVR Dashboard state in vr_overlay.rs.
        return;
    }
    state.telemetry.set_ui_visible(visible, Some(&app));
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
async fn xjb_app_info(app: AppHandle) -> AppInfoResponse {
    let (bridge, telemetry, vr, launch) = {
        let state = app.state::<AppState>();
        (
            state.bridge.clone(),
            state.telemetry.clone(),
            state.vr.clone(),
            state.launch.clone(),
        )
    };
    let fallback_launch = launch.clone();
    tokio::task::spawn_blocking(move || {
        let (telemetry_port, telemetry_connected) = telemetry.status_brief();
        AppInfoResponse {
            product: "XJBHouse",
            version: bridge.version(),
            bridge_loaded: bridge.is_loaded(),
            bridge_path: bridge.loaded_path(),
            telemetry_port,
            telemetry_connected,
            vr_overlay_running: vr.is_running(),
            vr_overlay_visible: vr.is_visible(),
            launch,
        }
    })
    .await
    .unwrap_or_else(|_| AppInfoResponse {
        product: "XJBHouse",
        version: env!("CARGO_PKG_VERSION").to_string(),
        bridge_loaded: false,
        bridge_path: None,
        telemetry_port: telemetry::DEFAULT_TELEMETRY_PORT,
        telemetry_connected: false,
        vr_overlay_running: false,
        vr_overlay_visible: false,
        launch: fallback_launch,
    })
}

#[tauri::command]
async fn xjb_telemetry_snapshot(app: AppHandle) -> TelemetryCache {
    let telemetry = app.state::<AppState>().telemetry.clone();
    tokio::task::spawn_blocking(move || telemetry.snapshot())
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn xjb_telemetry_cmd(state: State<'_, AppState>, command: Value, wait_for_reply: Option<bool>) -> Result<u64, String> {
    let cmd = command.get("cmd").and_then(Value::as_str).unwrap_or("unknown").to_owned();
    let wait = wait_for_reply.unwrap_or(false);
    let result = state.telemetry.send_command(command, wait).await;
    let important = ["resetRoom","saveReport","record","setDeviceEnabled","setDeviceTuning","setTrackingTuning","setTrackingParams","setImuDisabled","spaceCalibStart","spaceCalibStop"].contains(&cmd.as_str());
    if important || result.is_err() {
        match &result {
            Ok(id) => diagnostics::record("telemetry.command",json!({"cmd":cmd,"id":id,"status":if wait {"acknowledged"} else {"queued"}})),
            Err(error) => diagnostics::record("telemetry.command_error",json!({"cmd":cmd,"error":error})),
        }
    }
    result
}

#[tauri::command]
async fn xjb_bridge_invoke(
    state: State<'_, AppState>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if method == "installer.prepare_update" {
        return Err("仅允许已验签的桌面更新任务准备驱动".into());
    }
    let bridge = state.bridge.clone();
    tokio::task::spawn_blocking(move || {
        let installing = matches!(method.as_str(), "installer.install" | "installer.uninstall");
        if updater::update_in_progress() && (installing || bridge::starts_hardware_job(&method)
            || matches!(method.as_str(), "installer.pick_steamvr" | "installer.set_steamvr" | "runtimes.close"))
        {
            return Err("正在更新 XJBHouse，请在更新完成后再操作驱动或刷写设备".into());
        }
        #[cfg(target_os = "windows")]
        let _installation = installing.then(elevated::install_guard).transpose()?;
        #[cfg(not(target_os = "windows"))]
        let _installation = {
            static INSTALL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
            if installing {
                Some(INSTALL_LOCK.try_lock().map_err(|_| "已有驱动安装或卸载正在进行")?)
            } else {
                None
            }
        };
        match bridge.call_checked(&method, &params) {
            Ok(data) => Ok(data),
            Err(err) => {
                #[cfg(target_os = "windows")]
                if installing && err.access_denied {
                    let flag = if method == "installer.install" { "--elevated-install" } else { "--elevated-uninstall" };
                    return elevated::run_elevated_self(flag, params["steamvr"].as_str().unwrap_or(""));
                }
                Err(err.message)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_vr_keyboard(
    app: AppHandle,
    description: String,
    existing: String,
    user_value: u64,
) -> bool {
    let bridge = app.state::<AppState>().bridge.clone();
    tokio::task::spawn_blocking(move || bridge.vr_show_keyboard(&description, &existing, user_value))
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn xjb_toggle_vr_overlay(
    app: AppHandle,
    state: State<'_, AppState>,
    enable: bool,
) -> Result<bool, String> {
    if state.launch.overlay_mode {
        if !enable {
            state
                .allow_exit
                .store(true, std::sync::atomic::Ordering::SeqCst);
            let vr = state.vr.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                vr.stop();
                vr.release_ipc();
            })
            .await;
            app.exit(0);
            return Ok(false);
        }
        return Ok(true);
    }
    if enable && state.is_flashing_active() {
        return Err("正在刷写固件，为避免拉起 SteamVR 抢占 USB 设备，刷写期间禁止开启 VR 叠加层".to_string());
    }
    tokio::task::spawn_blocking(move || vr_overlay::set_external_overlay_enabled(enable))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn tab_to_wparam(tab: Option<&str>) -> usize {
    let normalized = tab.map(|s| s.trim().to_ascii_lowercase());
    if let Some(route) = normalized.as_deref().and_then(|s| s.strip_prefix("firmware:")) {
        let (sub, board) = route.split_once(':').unwrap_or((route, ""));
        let code = match sub {
            "existing" => 9, "first" => 10, "radio" => 11, "basestation" => 12, "devicetype" => 13,
            _ => return 1,
        };
        let board = if board.len() <= 3 && board.bytes().all(|b| b.is_ascii_digit()) {
            board.parse::<usize>().ok().map(|id| id + 1).unwrap_or(0)
        } else { 0 };
        return code | (board << 8);
    }
    match normalized.as_deref() {
        Some("firmware") => 1,
        Some("room") => 2,
        Some("rf") => 3,
        Some("devices") => 4,
        Some("bases") => 5,
        Some("logs") => 6,
        Some("face") => 7,
        Some("guide:dongle") => 8,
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
        7 => Some("face"),
        8 => Some("guide:dongle"),
        9 => Some("firmware:existing"),
        10 => Some("firmware:first"),
        11 => Some("firmware:radio"),
        12 => Some("firmware:basestation"),
        13 => Some("firmware:devicetype"),
        _ => None,
    }
}

fn restored_route(code: usize) -> Option<String> {
    let route = wparam_to_tab(code & 255)?;
    match code >> 8 {
        0 => Some(route.to_owned()),
        n @ 1..=1000 if route.starts_with("firmware:") => Some(format!("{route}:{}", n - 1)),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
static MAIN_APP_HANDLE: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

static MAIN_WAS_MINIMIZED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

static LAST_COMPOSITOR_RESYNC_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

fn should_emit_compositor_resync(now_ms: u64, min_interval_ms: u64) -> bool {
    let mut prev = LAST_COMPOSITOR_RESYNC_MS.load(std::sync::atomic::Ordering::Acquire);
    loop {
        if prev != 0 && now_ms.saturating_sub(prev) < min_interval_ms {
            return false;
        }
        match LAST_COMPOSITOR_RESYNC_MS.compare_exchange_weak(
            prev,
            now_ms.max(1),
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(actual) => prev = actual,
        }
    }
}

fn monotonic_ms() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64
}

#[cfg(target_os = "windows")]
unsafe fn notify_main_window_compositor_resync(
    hwnd: windows::Win32::Foundation::HWND,
    reason: &'static str,
    focus_webview: bool,
) {
    use windows::Win32::Foundation::{LPARAM, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{RedrawWindow, RDW_ALLCHILDREN, RDW_INVALIDATE};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClientRect, IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostMessageW, SetWindowPos,
        SIZE_MAXIMIZED, SIZE_RESTORED, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, WM_SIZE,
    };

    if !IsWindow(hwnd).as_bool()
        || !IsWindowVisible(hwnd).as_bool()
        || IsIconic(hwnd).as_bool()
    {
        return;
    }

    if !should_emit_compositor_resync(monotonic_ms(), 220) {
        return;
    }

    // Force DWM frame/client recalculation and invalidate child WebView2 surfaces without moving/resizing.
    let _ = SetWindowPos(
        hwnd,
        None,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    );
    let _ = RedrawWindow(hwnd, None, None, RDW_INVALIDATE | RDW_ALLCHILDREN);

    // Re-post the current client size so wry/WebView2 re-syncs controller bounds & DirectComposition hit-test.
    let mut rc = RECT::default();
    if GetClientRect(hwnd, &mut rc).is_ok() {
        let w = (rc.right - rc.left).max(0) as usize;
        let h = (rc.bottom - rc.top).max(0) as usize;
        if w > 0 && h > 0 {
            let size_type = if IsZoomed(hwnd).as_bool() {
                SIZE_MAXIMIZED as usize
            } else {
                SIZE_RESTORED as usize
            };
            let packed = (w & 0xFFFF) | ((h & 0xFFFF) << 16);
            let _ = PostMessageW(hwnd, WM_SIZE, WPARAM(size_type), LPARAM(packed as isize));
        }
    }

    if let Some(app) = MAIN_APP_HANDLE.get() {
        let _ = app.emit("xjb://compositor-resync", json!({ "reason": reason }));
        if focus_webview {
            let app_focus = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(win) = app_focus.get_webview_window("main") {
                    if !win.is_minimized().unwrap_or(true) && win.is_visible().unwrap_or(false) {
                        // Tauri's set_focus() routes through wry -> ICoreWebView2Controller::MoveFocus.
                        let _ = win.set_focus();
                    }
                }
            });
        }
    }
}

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
    use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, SC_MINIMIZE, SC_RESTORE,
        SW_RESTORE, SW_SHOW, WA_INACTIVE, WM_ACTIVATE, WM_DISPLAYCHANGE, WM_NCDESTROY,
        WM_SYSCOMMAND,
    };

    thread_local! {
        static IN_RESTORE: Cell<bool> = const { Cell::new(false) };
    }

    match msg {
        WM_SYSCOMMAND => {
            let cmd = wparam.0 & 0xFFF0;
            if cmd == SC_RESTORE as usize {
                let was_iconic = IsIconic(hwnd).as_bool();
                let res = DefSubclassProc(hwnd, msg, WPARAM(SC_RESTORE as usize), lparam);
                if was_iconic && !IsIconic(hwnd).as_bool() {
                    notify_main_window_compositor_resync(hwnd, "sc_restore", true);
                }
                return res;
            }
            if cmd == SC_MINIMIZE as usize {
                MAIN_WAS_MINIMIZED.store(true, std::sync::atomic::Ordering::Release);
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
                    notify_main_window_compositor_resync(hwnd, "wm_activate_restore", true);
                }
                // Fall through to DefSubclassProc so Tauri/tao/WebView2 still receives WM_ACTIVATE
                // after restore instead of swallowing it and leaving WebView2 hit-test/focus stale.
            }
        }
        WM_DISPLAYCHANGE => {
            if IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() {
                notify_main_window_compositor_resync(hwnd, "display_change", false);
            }
        }
        m if m == WM_APP_RESTORE => {
            let was_hidden_or_iconic =
                !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool();
            if !IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOW);
            }
            if IsIconic(hwnd).as_bool() {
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
            let _ = SetForegroundWindow(hwnd);
            let _ = SetFocus(hwnd);
            if was_hidden_or_iconic {
                notify_main_window_compositor_resync(hwnd, "app_restore", true);
            }
            if let Some(tab) = restored_route(wparam.0) {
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
    use windows::Win32::UI::WindowsAndMessaging::{ChangeWindowMessageFilterEx, MSGFLT_ALLOW};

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
        let _ = ChangeWindowMessageFilterEx(hwnd, WM_APP_RESTORE, MSGFLT_ALLOW, None);
        let _ = SetWindowSubclass(hwnd, Some(xjb_main_subclass_proc), WIN_SUBCLASS_ID, 0);
    }
    if let Some(st) = app.try_state::<AppState>() {
        if let Some(ref guard) = st._single_instance {
            if let Some(ref shm) = guard.window_info {
                shm.publish(hwnd, std::process::id());
            }
        }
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

pub(crate) fn is_matching_desktop_window_candidate(
    class_name: &str,
    title: &str,
    is_tool_window: bool,
    exe_path: &str,
) -> bool {
    if (class_name != "Window Class" && class_name != "Tauri Window") || is_tool_window {
        return false;
    }
    let trimmed_title = title.trim();
    if trimmed_title.eq_ignore_ascii_case("XJBHouse VR Overlay")
        || trimmed_title.eq_ignore_ascii_case(notify::NOTIFY_HOST_WINDOW_TITLE)
    {
        return false;
    }
    let exe_name = exe_path
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .trim();
    exe_name.eq_ignore_ascii_case("xjbhouse.exe")
}

#[cfg(target_os = "windows")]
fn query_process_image_path(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        if proc.is_invalid() {
            return None;
        }
        let mut buf = [0_u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            proc,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(proc);
        if !ok || size == 0 {
            return None;
        }
        let len = (size as usize).min(buf.len());
        Some(String::from_utf16_lossy(&buf[..len]))
    }
}

#[cfg(target_os = "windows")]
fn find_desktop_window_via_enum() -> Option<(windows::Win32::Foundation::HWND, u32)> {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId,
        IsWindow, GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    struct SearchState {
        self_pid: u32,
        found: Option<(HWND, u32)>,
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut SearchState);
        if !IsWindow(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 || pid == state.self_pid {
            return BOOL(1);
        }

        let mut class_buf = [0_u16; 64];
        let class_len = GetClassNameW(hwnd, &mut class_buf);
        if class_len <= 0 {
            return BOOL(1);
        }
        let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
        if class_name != "Window Class" && class_name != "Tauri Window" {
            return BOOL(1);
        }

        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let is_tool = (ex_style & (WS_EX_TOOLWINDOW.0 as isize)) != 0;
        if is_tool {
            return BOOL(1);
        }

        let mut title_buf = [0_u16; 128];
        let title_len = GetWindowTextW(hwnd, &mut title_buf);
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
        } else {
            String::new()
        };

        let Some(exe_path) = query_process_image_path(pid) else {
            return BOOL(1);
        };

        if is_matching_desktop_window_candidate(&class_name, &title, is_tool, &exe_path) {
            state.found = Some((hwnd, pid));
            return BOOL(0);
        }
        BOOL(1)
    }

    let mut search = SearchState {
        self_pid: std::process::id(),
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut search as *mut SearchState as isize));
    }
    search.found
}

#[cfg(target_os = "windows")]
fn discover_existing_desktop_window() -> Option<(windows::Win32::Foundation::HWND, u32)> {
    for _ in 0..24 {
        if let Some(pair) = DesktopWindowInfoMapping::read_named(WINDOW_INFO_MAPPING_NAME) {
            return Some(pair);
        }
        if let Some(pair) = find_desktop_window_via_enum() {
            return Some(pair);
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    None
}

#[cfg(target_os = "windows")]
fn acquire_desktop_single_instance(open_tab: Option<&str>) -> Option<SingleInstanceGuard> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, SendMessageTimeoutW, SetForegroundWindow, ShowWindow,
        SMTO_ABORTIFHUNG, SW_RESTORE,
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

    let mutex_name: Vec<u16> = SINGLE_INSTANCE_MUTEX_NAME.encode_utf16().collect();
    unsafe {
        let handle = CreateMutexW(core::ptr::null_mut(), 0, mutex_name.as_ptr());
        if handle.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let _ = CloseHandle(HANDLE(handle));
            if let Some((hwnd, pid)) = discover_existing_desktop_window() {
                if pid != 0 {
                    let _ = AllowSetForegroundWindow(pid);
                }
                let tab_code = tab_to_wparam(open_tab);
                let mut msg_res: usize = 0;
                let sent = SendMessageTimeoutW(
                    hwnd,
                    WM_APP_RESTORE,
                    WPARAM(tab_code),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG,
                    1500,
                    Some(&mut msg_res),
                );
                if sent.0 == 0 {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                    let _ = SetForegroundWindow(hwnd);
                }
            }
            std::process::exit(0);
        }
        let window_info = DesktopWindowInfoMapping::create_named(WINDOW_INFO_MAPPING_NAME);
        Some(SingleInstanceGuard {
            mutex_handle: handle,
            window_info,
        })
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
async fn xjb_fetch_changelog(
    channel: Option<String>,
    custom_mirror: Option<String>,
    force_refresh: Option<bool>,
) -> Result<updater::ChangelogFetchResult, String> {
    let ch = channel.unwrap_or_else(|| "auto".to_string());
    let mirror = custom_mirror.unwrap_or_default();
    let force = force_refresh.unwrap_or(false);
    tokio::task::spawn_blocking(move || updater::fetch_release_notes(&ch, &mirror, force))
        .await
        .map_err(|e| format!("获取更新日志任务异常: {}", e))
}

#[tauri::command]
async fn xjb_apply_update(
    app: AppHandle,
    confirmation: updater::UpdateConfirmation,
    download_url: String,
    channel: Option<String>,
    custom_mirror: Option<String>,
) -> Result<(), String> {
    let ch = channel.unwrap_or_else(|| "auto".to_string());
    let mirror = custom_mirror.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        updater::download_and_apply_update(app, &download_url, &ch, &mirror, &confirmation)
    })
    .await
    .map_err(|e| format!("更新任务异常: {}", e))?
}

#[tauri::command]
async fn xjb_open_external(url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || updater::open_external_url(&url))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn xjb_system_ui_language() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName};
        // The current user's display language can differ from regional formats
        // and the language selected for text input.
        const LOCALE_NAME_MAX_LENGTH: usize = 85;
        let mut name = [0u16; LOCALE_NAME_MAX_LENGTH];
        let length = unsafe {
            LCIDToLocaleName(u32::from(GetUserDefaultUILanguage()), Some(&mut name), 0)
        };
        if length > 1 {
            return String::from_utf16(&name[..length as usize - 1]).ok();
        }
    }
    None
}

#[tauri::command]
async fn xjb_load_body_map() -> Result<Option<Value>, String> {
    tokio::task::spawn_blocking(|| body_map::load(&body_map::path()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_save_body_map(payload: Value, expected_slots: Option<Value>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        body_map::save(&body_map::path(), &payload, expected_slots.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn xjb_set_hud_window_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
    always_on_top: Option<bool>,
) -> Result<(), String> {
    let Some(win) = app.get_webview_window("main") else {
        return Ok(());
    };
    let normalized = mode.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "mini" | "silhouette" => {
            if let Ok(mut guard) = state.normal_bounds.lock() {
                if guard.is_none() {
                    let maximized = win.is_maximized().unwrap_or(false);
                    let size = win
                        .inner_size()
                        .unwrap_or(tauri::PhysicalSize::new(1440, 900));
                    *guard = Some(SavedNormalWindowBounds {
                        width: size.width.max(1120),
                        height: size.height.max(720),
                        maximized,
                    });
                }
            }
            if win.is_maximized().unwrap_or(false) {
                let _ = win.unmaximize();
            }
            if normalized == "silhouette" {
                let _ = win.set_shadow(false);
                let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
                let _ = win.set_min_size(Some(tauri::LogicalSize::new(110.0, 190.0)));
                let _ = win.set_size(tauri::LogicalSize::new(210.0, 370.0));
            } else {
                let _ = win.set_shadow(true);
                let _ = win.set_background_color(None);
                let _ = win.set_min_size(Some(tauri::LogicalSize::new(420.0, 290.0)));
                let _ = win.set_size(tauri::LogicalSize::new(620.0, 440.0));
            }
            if let Some(pin) = always_on_top {
                let _ = win.set_always_on_top(pin);
            }
            Ok(())
        }
        "normal" => {
            let _ = win.set_always_on_top(false);
            let _ = win.set_shadow(true);
            let _ = win.set_background_color(None);
            let _ = win.set_min_size(Some(tauri::LogicalSize::new(1120.0, 720.0)));
            let saved = state
                .normal_bounds
                .lock()
                .ok()
                .and_then(|mut g| g.take());
            if let Some(b) = saved {
                let _ = win.set_size(tauri::PhysicalSize::new(b.width, b.height));
                if b.maximized {
                    let _ = win.maximize();
                }
            } else {
                let _ = win.set_size(tauri::LogicalSize::new(1440.0, 900.0));
            }
            Ok(())
        }
        _ => Err(format!("unknown hud window mode: {}", mode)),
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn detect_running_streamers_windows() -> Vec<String> {
    use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
        fn Process32FirstW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
    }

    let mut found: Vec<String> = Vec::new();
    let mut push_unique = |id: &str| {
        if !found.iter().any(|x| x == id) {
            found.push(id.to_string());
        }
    };

    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_invalid() {
            return found;
        }
        let mut entry: ProcessEntry32W = std::mem::zeroed();
        entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.sz_exe_file.len());
                let exe = String::from_utf16_lossy(&entry.sz_exe_file[..len]).to_ascii_lowercase();
                match exe.as_str() {
                    "virtualdesktop.streamer.exe" => push_unique("virtual_desktop"),
                    "pico connect.exe"
                    | "pico connect tmp.exe"
                    | "picoconnect.exe"
                    | "pico_connect.exe"
                    | "streaming assistant.exe"
                    | "streamingassistant.exe" => push_unique("pico_connect"),
                    "alvr_dashboard.exe" | "alvr_launcher.exe" => push_unique("alvr"),
                    "vrlink.exe" | "steamlink.exe" => push_unique("steam_link"),
                    "ovrserver_x64.exe" | "oculusclient.exe" => push_unique("quest_link"),
                    "pimaxclient.exe" | "pimaxplay.exe" | "pi_server.exe" => {
                        push_unique("pimax_play")
                    }
                    "varjobase.exe" | "varjocompositor.exe" => push_unique("varjo_base"),
                    "vivestreaminghub.exe" | "vhs.exe" | "rrconsole.exe" => {
                        push_unique("vive_streaming")
                    }
                    "ivry.exe" => push_unique("ivry"),
                    _ => {}
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }

    // Also inspect volatile USB Enum keys to distinguish wired USB vs wireless streaming
    // for dual-mode headsets (Pico VID_2D40, Meta Quest VID_2833).
    {
        use windows::core::PCWSTR;
        use windows::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ,
            REG_DWORD, REG_SZ, REG_VALUE_TYPE,
        };
        for svc in [
            "SYSTEM\\CurrentControlSet\\Services\\usbccgp\\Enum\0",
            "SYSTEM\\CurrentControlSet\\Services\\WinUsb\\Enum\0",
        ] {
            let subkey: Vec<u16> = svc.encode_utf16().collect();
            unsafe {
                let mut hkey = HKEY::default();
                if RegOpenKeyExW(
                    HKEY_LOCAL_MACHINE,
                    PCWSTR(subkey.as_ptr()),
                    0,
                    KEY_READ,
                    &mut hkey,
                )
                .is_ok()
                {
                    let count_name: Vec<u16> = "Count\0".encode_utf16().collect();
                    let mut count: u32 = 0;
                    let mut count_cb = std::mem::size_of::<u32>() as u32;
                    let mut vtype = REG_VALUE_TYPE::default();
                    if RegQueryValueExW(
                        hkey,
                        PCWSTR(count_name.as_ptr()),
                        None,
                        Some(&mut vtype),
                        Some((&mut count as *mut u32).cast()),
                        Some(&mut count_cb),
                    )
                    .is_ok()
                        && vtype == REG_DWORD
                    {
                        for idx in 0..count.min(64) {
                            let idx_name: Vec<u16> = format!("{idx}\0").encode_utf16().collect();
                            let mut buf = [0u16; 260];
                            let mut cb = (buf.len() * 2) as u32;
                            let mut stype = REG_VALUE_TYPE::default();
                            if RegQueryValueExW(
                                hkey,
                                PCWSTR(idx_name.as_ptr()),
                                None,
                                Some(&mut stype),
                                Some(buf.as_mut_ptr().cast()),
                                Some(&mut cb),
                            )
                            .is_ok()
                                && stype == REG_SZ
                            {
                                let wlen = (cb as usize / 2).min(buf.len());
                                let end = buf[..wlen]
                                    .iter()
                                    .position(|&c| c == 0)
                                    .unwrap_or(wlen);
                                let id_lower =
                                    String::from_utf16_lossy(&buf[..end]).to_ascii_lowercase();
                                if id_lower.contains("vid_2d40") {
                                    push_unique("usb_pico");
                                }
                                if id_lower.contains("vid_2833") {
                                    push_unique("usb_quest");
                                }
                            }
                        }
                    }
                    let _ = RegCloseKey(hkey);
                }
            }
        }
    }

    found
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn detect_running_streamers_windows() -> Vec<String> {
    Vec::new()
}

#[tauri::command]
async fn xjb_detect_streamers() -> Vec<String> {
    tokio::task::spawn_blocking(detect_running_streamers_windows)
        .await
        .unwrap_or_default()
}

#[tauri::command]
fn xjb_play_calib_sound(kind: String) {
    calib_audio::play_calib_sound(kind.trim());
}

#[tauri::command]
fn xjb_get_calib_prefs() -> calib_audio::CalibPrefs {
    calib_audio::get_prefs()
}

#[tauri::command]
fn xjb_set_calib_prefs(
    sound_enabled: Option<bool>,
    countdown_sec: Option<u32>,
) -> calib_audio::CalibPrefs {
    calib_audio::set_prefs(sound_enabled, countdown_sec)
}

#[tauri::command]
async fn xjb_face_plugins_list(
    state: State<'_, AppState>,
) -> Result<face_plugins::FacePluginBundleState, String> {
    let mgr = state.face_plugins.clone();
    tauri::async_runtime::spawn_blocking(move || mgr.list_state())
        .await
        .map_err(|e| format!("面捕插件查询任务异常: {e}"))?
}

#[tauri::command]
async fn xjb_face_plugin_import(
    state: State<'_, AppState>,
    file_name: Option<String>,
    raw_json: String,
    replace_revision: Option<String>,
) -> Result<face_plugins::FacePluginBundleState, String> {
    let mgr = state.face_plugins.clone();
    tauri::async_runtime::spawn_blocking(move || {
        mgr.import_json(file_name.as_deref(), &raw_json, replace_revision.as_deref())
    })
    .await
    .map_err(|e| format!("面捕插件导入任务异常: {e}"))?
}

#[tauri::command]
async fn xjb_face_plugin_set_enabled(
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
    osc_in_port: Option<u16>,
    approved_revision: Option<String>,
) -> Result<face_plugins::FacePluginBundleState, String> {
    let mgr = state.face_plugins.clone();
    tauri::async_runtime::spawn_blocking(move || {
        mgr.set_enabled(
            &id,
            enabled,
            osc_in_port.unwrap_or(9025),
            approved_revision.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("面捕插件状态切换任务异常: {e}"))?
}

#[tauri::command]
async fn xjb_face_plugin_remove(
    state: State<'_, AppState>,
    id: String,
) -> Result<face_plugins::FacePluginBundleState, String> {
    let mgr = state.face_plugins.clone();
    tauri::async_runtime::spawn_blocking(move || mgr.remove(&id))
        .await
        .map_err(|e| format!("面捕插件删除任务异常: {e}"))?
}

#[tauri::command]
async fn xjb_diagnostics_export(state: State<'_, AppState>, logs: Value) -> Result<diagnostics::ReportResult, String> {
    let bridge = state.bridge.clone();
    let telemetry = state.telemetry.clone();
    let overlay = state.launch.overlay_mode;
    tauri::async_runtime::spawn_blocking(move || {
        let cache = telemetry.snapshot();
        let exe = std::env::current_exe().ok();
        let package_build = exe.as_ref().and_then(|p| p.parent())
            .and_then(|dir| std::fs::read_to_string(dir.join("BUILD.json")).ok())
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let runtime = json!({
            "generated_ms_utc": diagnostics::now_ms(), "ui_version": env!("CARGO_PKG_VERSION"),
            "bridge_version": bridge.version(), "bridge_loaded": bridge.is_loaded(),
            "bridge_path": bridge.loaded_path(), "exe": exe, "overlay": overlay,
            "os": std::env::consts::OS, "arch": std::env::consts::ARCH,
            "telemetry_connected": cache.connected, "telemetry_port": cache.port,
            "package_build": package_build,
        });
        diagnostics::record("diagnostics.export_start", json!({"telemetry_connected":cache.connected}));
        let result=diagnostics::export_diagnostics(runtime, cache, logs);
        match &result {
            Ok(report)=>diagnostics::record("diagnostics.export_complete",json!({"path":report.path,"included":report.included,"skipped":report.skipped,"bytes":report.bytes})),
            Err(error)=>diagnostics::record("diagnostics.export_error",json!({"error":error})),
        }
        result
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
async fn xjb_diagnostics_open_report(file_name: Option<String>) -> Result<String,String> {
    tauri::async_runtime::spawn_blocking(move || diagnostics::open_report(file_name)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_diagnostics_ui_messages(entries: Value) -> Result<(),String> {
    tauri::async_runtime::spawn_blocking(move || diagnostics::ui_messages(entries)).await.map_err(|e| e.to_string())
}
#[tauri::command]
async fn xjb_steamvr_log_list(origin: Option<steamvr_logs::LogOrigin>) -> Result<steamvr_logs::LogListing, String> {
    tauri::async_runtime::spawn_blocking(move || steamvr_logs::list_logs(origin.unwrap_or_default()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_steamvr_log_read(
    origin: Option<steamvr_logs::LogOrigin>,
    file: String,
    start: String,
    pid: Option<u32>,
) -> Result<steamvr_logs::SelectedLog, String> {
    tauri::async_runtime::spawn_blocking(move || steamvr_logs::read_session(origin.unwrap_or_default(), file, start, pid))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_steamvr_log_open(origin: Option<steamvr_logs::LogOrigin>, file: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || steamvr_logs::open_location(origin.unwrap_or_default(), file))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_steamvr_log_export(report: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || steamvr_logs::export_report(report))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn xjb_face_plugins_open_dir(state: State<'_, AppState>) -> Result<String, String> {
    let dir = state.face_plugins.root_dir().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建插件目录: {e}"))?;
        #[cfg(target_os = "windows")]
        {
            let _ = std::process::Command::new("explorer.exe").arg(&dir).spawn();
        }
        #[cfg(target_os = "linux")]
        {
            let _ = std::process::Command::new("xdg-open").arg(&dir).spawn();
        }
        Ok(dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("打开插件目录任务异常: {e}"))?
}

#[tauri::command]
fn xjb_vr_overlay_set_high_fps(state: State<'_, AppState>, active: bool) -> Result<(), String> {
    state.vr.set_high_fps(active);
    Ok(())
}

#[tauri::command]
async fn xjb_get_pico_connect_ft_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(get_pico_connect_ft_status_blocking)
        .await
        .map_err(|e| format!("PICO Connect 状态检测异常: {e}"))?
}

#[tauri::command]
async fn xjb_configure_pico_connect_ft() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(configure_pico_connect_ft_blocking)
        .await
        .map_err(|e| format!("PICO Connect 配置任务异常: {e}"))?
}

#[tauri::command]
async fn xjb_restore_pico_connect_ft() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(restore_pico_connect_ft_blocking)
        .await
        .map_err(|e| format!("PICO Connect 恢复任务异常: {e}"))?
}

fn is_pico_connect_tmp_running() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
        const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;

        #[repr(C)]
        struct ProcessEntry32W {
            dw_size: u32,
            cnt_usage: u32,
            th32_process_id: u32,
            th32_default_heap_id: usize,
            th32_module_id: u32,
            cnt_threads: u32,
            th32_parent_process_id: u32,
            pc_pri_class_base: i32,
            dw_flags: u32,
            sz_exe_file: [u16; 260],
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
            fn Process32FirstW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
            fn Process32NextW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        }

        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return false;
            }
            let mut entry: ProcessEntry32W = std::mem::zeroed();
            entry.dw_size = std::mem::size_of::<ProcessEntry32W>() as u32;
            let mut found = false;
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    let len = entry
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.sz_exe_file.len());
                    let exe = String::from_utf16_lossy(&entry.sz_exe_file[..len]).to_ascii_lowercase();
                    if exe == "pico connect tmp.exe" {
                        found = true;
                        break;
                    }
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
            found
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

fn pick_pico_settings_in_dir(pico_dir: &std::path::Path) -> std::path::PathBuf {
    let primary = pico_dir.join("setting.json");
    let alt = pico_dir.join("settings.json");
    match (primary.exists(), alt.exists()) {
        (true, true) => {
            let pm = std::fs::metadata(&primary).and_then(|m| m.modified()).ok();
            let am = std::fs::metadata(&alt).and_then(|m| m.modified()).ok();
            if am >= pm { alt } else { primary }
        }
        (false, true) => alt,
        (true, false) => primary,
        (false, false) => alt,
    }
}

fn resolve_pico_connect_paths() -> Result<(std::path::PathBuf, std::path::PathBuf, std::path::PathBuf), String> {
    let appdata = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "无法读取 APPDATA 环境变量".to_string())?;
    let legacy_dir = appdata.join("PICO Connect");
    let tmp_dir = appdata.join("PICO Connect TMP");

    let pico_dir = match (tmp_dir.is_dir(), legacy_dir.is_dir()) {
        (true, true) => {
            if is_pico_connect_tmp_running() {
                tmp_dir
            } else {
                let tmp_cfg = pick_pico_settings_in_dir(&tmp_dir);
                let leg_cfg = pick_pico_settings_in_dir(&legacy_dir);
                let tm = std::fs::metadata(&tmp_cfg).and_then(|m| m.modified()).ok();
                let lm = std::fs::metadata(&leg_cfg).and_then(|m| m.modified()).ok();
                if tm >= lm && tmp_cfg.exists() {
                    tmp_dir
                } else {
                    legacy_dir
                }
            }
        }
        (true, false) => tmp_dir,
        (false, _) => legacy_dir,
    };

    let target = pick_pico_settings_in_dir(&pico_dir);
    let backup = target.with_extension("json.xjb.bak");
    Ok((pico_dir, target, backup))
}

fn is_pico_compat_pair(obj: &serde_json::Map<String, Value>) -> bool {
    obj.get("faceTrackingTransferProtocol").and_then(|v| v.as_i64()) == Some(2)
        && obj.get("faceTrackingMode").and_then(|v| v.as_i64()) == Some(1)
}

fn is_pico_compat_doc(doc: &Value) -> bool {
    if let Some(lab) = doc.get("lab").and_then(|v| v.as_object()) {
        if lab.contains_key("faceTrackingTransferProtocol") || lab.contains_key("faceTrackingMode") {
            return is_pico_compat_pair(lab);
        }
    }
    doc.as_object().map(is_pico_compat_pair).unwrap_or(false)
}

fn apply_pico_compat_fields(doc: &mut Value, prefer_nested_lab: bool) {
    let Some(map) = doc.as_object_mut() else {
        return;
    };
    if let Some(lab) = map.get_mut("lab").and_then(|v| v.as_object_mut()) {
        lab.insert("faceTrackingTransferProtocol".to_string(), json!(2));
        lab.insert("faceTrackingMode".to_string(), json!(1));
        if map.contains_key("faceTrackingTransferProtocol") || map.contains_key("faceTrackingMode") {
            map.insert("faceTrackingTransferProtocol".to_string(), json!(2));
            map.insert("faceTrackingMode".to_string(), json!(1));
        }
    } else if prefer_nested_lab
        && !map.contains_key("faceTrackingTransferProtocol")
        && !map.contains_key("faceTrackingMode")
    {
        map.insert(
            "lab".to_string(),
            json!({
                "faceTrackingTransferProtocol": 2,
                "faceTrackingMode": 1
            }),
        );
    } else {
        map.insert("faceTrackingTransferProtocol".to_string(), json!(2));
        map.insert("faceTrackingMode".to_string(), json!(1));
    }
}

fn restore_pico_compat_fields(doc: &mut Value, clean_backup: Option<&Value>) {
    let Some(map) = doc.as_object_mut() else {
        return;
    };
    const KEYS: [&str; 2] = ["faceTrackingTransferProtocol", "faceTrackingMode"];
    if let Some(bak_map) = clean_backup.and_then(|b| b.as_object()) {
        for key in KEYS {
            if let Some(orig_val) = bak_map.get(key) {
                map.insert(key.to_string(), orig_val.clone());
            } else {
                map.remove(key);
            }
        }
        let bak_lab = bak_map.get("lab").and_then(|v| v.as_object());
        if let Some(lab) = map.get_mut("lab").and_then(|v| v.as_object_mut()) {
            for key in KEYS {
                if let Some(orig_val) = bak_lab.and_then(|bl| bl.get(key)) {
                    lab.insert(key.to_string(), orig_val.clone());
                } else {
                    lab.remove(key);
                }
            }
        }
    } else if let Some(lab) = map.get_mut("lab").and_then(|v| v.as_object_mut()) {
        lab.insert("faceTrackingTransferProtocol".to_string(), json!(0));
        lab.insert("faceTrackingMode".to_string(), json!(0));
        for key in KEYS {
            if map.contains_key(key) {
                map.insert(key.to_string(), json!(0));
            }
        }
    } else {
        map.insert("faceTrackingTransferProtocol".to_string(), json!(0));
        map.insert("faceTrackingMode".to_string(), json!(0));
    }
}

fn is_pico_connect_running() -> bool {
    detect_running_streamers_windows()
        .iter()
        .any(|s| s == "pico_connect")
}

fn read_pico_json_doc(path: &std::path::Path) -> Result<Value, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("读取 PICO Connect 配置失败: {e}"))?;
    let clean = raw.trim_start_matches('\u{feff}').trim();
    if clean.is_empty() {
        return Ok(json!({}));
    }
    let doc = serde_json::from_str::<Value>(clean)
        .map_err(|e| format!("解析 PICO Connect JSON 失败: {e}"))?;
    if !doc.is_object() {
        return Err("PICO Connect 配置文件根节点不是有效 JSON 对象".to_string());
    }
    Ok(doc)
}

fn write_pico_json_atomic(target: &std::path::Path, doc: &Value) -> Result<(), String> {
    let serialized = serde_json::to_string_pretty(doc)
        .map_err(|e| format!("序列化 PICO Connect 配置失败: {e}"))?;
    let tmp = target.with_extension("json.xjb.tmp");
    std::fs::write(&tmp, serialized.as_bytes())
        .map_err(|e| format!("写入 PICO Connect 临时配置失败: {e}"))?;
    std::fs::rename(&tmp, target)
        .or_else(|_| {
            let res = std::fs::write(target, serialized.as_bytes());
            let _ = std::fs::remove_file(&tmp);
            res
        })
        .map_err(|e| format!("保存 PICO Connect 配置失败: {e}"))
}

fn get_pico_connect_ft_status_blocking() -> Result<Value, String> {
    let (pico_dir, target, backup) = resolve_pico_connect_paths()?;
    let pico_running = is_pico_connect_running();
    if !pico_dir.is_dir() {
        return Ok(json!({
            "installed": false,
            "configured": false,
            "hasBackup": false,
            "picoRunning": pico_running,
            "path": "",
            "parseError": Value::Null
        }));
    }

    let mut configured = false;
    let mut parse_error: Option<String> = None;
    if target.exists() {
        match read_pico_json_doc(&target) {
            Ok(doc) => {
                configured = is_pico_compat_doc(&doc);
            }
            Err(err) => {
                parse_error = Some(err);
            }
        }
    }

    Ok(json!({
        "installed": true,
        "configured": configured,
        "hasBackup": backup.exists(),
        "picoRunning": pico_running,
        "path": target.to_string_lossy().to_string(),
        "parseError": parse_error
    }))
}

fn configure_pico_connect_ft_blocking() -> Result<Value, String> {
    let (pico_dir, target, backup) = resolve_pico_connect_paths()?;
    if !pico_dir.is_dir() {
        return Err(
            "未检测到 PICO Connect 配置目录，请先安装并运行一次 PICO Connect 后再点此配置"
                .to_string(),
        );
    }

    let mut doc = if target.exists() {
        read_pico_json_doc(&target)?
    } else {
        json!({})
    };
    let was_configured = is_pico_compat_doc(&doc);

    if target.exists() && (!backup.exists() || !was_configured) {
        let _ = std::fs::copy(&target, &backup);
    }

    let prefer_nested_lab = target
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("settings.json"))
        .unwrap_or(false);
    apply_pico_compat_fields(&mut doc, prefer_nested_lab);

    write_pico_json_atomic(&target, &doc)?;

    // Read-back verification from disk
    let verify_doc = read_pico_json_doc(&target)
        .map_err(|e| format!("配置写入后回读校验失败: {e}"))?;
    if !is_pico_compat_doc(&verify_doc) {
        return Err(
            "配置写入后回读校验未通过，请检查 PICO Connect 配置文件是否被只读锁定或被安全软件拦截"
                .to_string(),
        );
    }

    let pico_running = is_pico_connect_running();
    let path_str = target.to_string_lossy().to_string();
    let message = if pico_running {
        "已写入并通过回读校验 (UDP 29765)；检测到 PICO Connect 正在运行，请重启它使配置生效"
    } else {
        "已写入 PICO Connect 面捕兼容模式并通过校验 (UDP 29765)"
    };

    Ok(json!({
        "ok": true,
        "verified": true,
        "installed": true,
        "configured": true,
        "hasBackup": backup.exists(),
        "picoRunning": pico_running,
        "path": path_str,
        "parseError": Value::Null,
        "message": message
    }))
}

fn restore_pico_connect_ft_blocking() -> Result<Value, String> {
    let (pico_dir, target, backup) = resolve_pico_connect_paths()?;
    if !pico_dir.is_dir() {
        return Err("未检测到 PICO Connect 配置目录".to_string());
    }
    if !target.exists() && !backup.exists() {
        return Err("未找到可恢复的 PICO Connect 配置文件".to_string());
    }

    let mut doc = if target.exists() {
        read_pico_json_doc(&target)?
    } else {
        json!({})
    };

    let clean_backup_doc = if backup.exists() {
        read_pico_json_doc(&backup)
            .ok()
            .filter(|b| !is_pico_compat_doc(b))
    } else {
        None
    };

    restore_pico_compat_fields(&mut doc, clean_backup_doc.as_ref());

    write_pico_json_atomic(&target, &doc)?;

    // Read-back verification from disk
    let verify_doc = read_pico_json_doc(&target)
        .map_err(|e| format!("恢复写入后回读校验失败: {e}"))?;
    if is_pico_compat_doc(&verify_doc) {
        return Err("恢复默认配置后回读校验未通过，配置文件可能被只读锁定".to_string());
    }

    if backup.exists() {
        let _ = std::fs::remove_file(&backup);
    }

    let pico_running = is_pico_connect_running();
    let path_str = target.to_string_lossy().to_string();
    let message = if pico_running {
        "已恢复 PICO Connect 默认面捕配置并通过校验；检测到 PICO Connect 正在运行，请重启它生效"
    } else {
        "已恢复 PICO Connect 默认面捕配置并通过校验"
    };

    Ok(json!({
        "ok": true,
        "verified": true,
        "installed": true,
        "configured": false,
        "hasBackup": backup.exists(),
        "picoRunning": pico_running,
        "path": path_str,
        "parseError": Value::Null,
        "message": message
    }))
}

#[tauri::command]
fn xjb_set_always_on_top(app: AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.set_always_on_top(enabled).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn xjb_notify_user(
    app: AppHandle,
    title: String,
    body: String,
    vr_text: Option<String>,
    persistent: Option<bool>,
    dedupe_key: Option<String>,
    target_tab: Option<String>,
) -> bool {
    let (bridge, vr, suppress_desktop) = {
        let state = app.state::<AppState>();
        (
            state.bridge.clone(),
            state.vr.clone(),
            state.launch.initial_page.is_some(),
        )
    };
    let app_clone = app.clone();
    tokio::task::spawn_blocking(move || {
        notify::notify_user(
            Some(&app_clone),
            &bridge,
            vr.is_running(),
            suppress_desktop,
            notify::Notice::FromUi(title, body, vr_text),
            persistent.unwrap_or(false),
            dedupe_key.as_deref(),
            target_tab.as_deref(),
        )
    })
    .await
    .unwrap_or(false)
}

pub(crate) fn is_driver_outdated_status(status: &Value, current_version: &str) -> bool {
    if status.get("replaced").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if let Some(flag) = status.get("driverOutdated").and_then(Value::as_bool) {
        return flag;
    }
    if status.get("installed").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    let installed_ver = status
        .get("installedVersion")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    installed_ver.is_empty() || updater::is_newer_version(installed_ver, current_version)
}

fn spawn_startup_monitor(
    app: AppHandle,
    bridge: NativeBridge,
    vr: VrOverlayController,
    overlay_mode: bool,
) {
    let _ = std::thread::Builder::new()
        .name("xjbhouse-startup-monitor".to_string())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1800));

            if !overlay_mode {
                updater::run_desktop_startup_maintenance();
            }

            let current = bridge.version();
            if let Ok(status) = bridge.call_checked("installer.status", &json!({})) {
                if status.get("replaced").and_then(Value::as_bool) == Some(true) {
                    let _ = app.emit("xjb://driver-replaced", &status);
                    notify::notify_user(
                        Some(&app),
                        &bridge,
                        vr.is_running(),
                        false,
                        notify::Notice::DriverReplaced,
                        true,
                        Some("driver-replaced"),
                        Some("firmware"),
                    );
                } else if is_driver_outdated_status(&status, &current) {
                    let _ = app.emit("xjb://driver-replaced", &status);
                    notify::notify_user(
                        Some(&app),
                        &bridge,
                        vr.is_running(),
                        false,
                        notify::Notice::DriverOutdated,
                        false,
                        Some("driver-outdated"),
                        Some("firmware"),
                    );
                }
            }

            let res = updater::check_update(&current, "auto", "");
            if res.has_update && res.error.is_empty() {
                let _ = app.emit("xjb://ota-update", &res);
                let ver = &res.latest_version;
                let dedupe_key = format!("ota:{}", ver);
                notify::notify_user(
                    Some(&app),
                    &bridge,
                    vr.is_running(),
                    false,
                    notify::Notice::Update(ver),
                    false,
                    Some(&dedupe_key),
                    Some("firmware"),
                );
            }
        });
}

fn run_cli_check() {
    let bridge = NativeBridge::load_default();
    let current = bridge.version();

    if let Ok(status) = bridge.call_checked("installer.status", &json!({})) {
        if status.get("replaced").and_then(Value::as_bool) == Some(true) {
            notify::notify_desktop_blocking(
                notify::Notice::DriverReplaced,
                Some("driver-replaced"),
                Some("firmware"),
            );
        } else if is_driver_outdated_status(&status, &current) {
            notify::notify_desktop_blocking(
                notify::Notice::DriverOutdated,
                Some("driver-outdated"),
                Some("firmware"),
            );
        }
    }

    let res = updater::check_update(&current, "auto", "");
    if res.has_update && res.error.is_empty() {
        let ver = &res.latest_version;
        let dedupe_key = format!("ota:{}", ver);
        notify::notify_desktop_blocking(
            notify::Notice::Update(ver),
            Some(&dedupe_key),
            Some("firmware"),
        );
    }

    bridge.shutdown();
}

fn apply_deep_link_url(cfg: &mut LaunchConfig, raw_url: &str) {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return;
    }
    cfg.deep_link_url = Some(trimmed.to_string());
    if !trimmed
        .as_bytes()
        .get(..12)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"openhouse://"))
    {
        return;
    }
    let Some(rest) = trimmed.get(12..) else {
        return;
    };
    let (path_part, query_part) = match rest.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (rest, None),
    };
    let mut target_device: Option<String> = None;
    if let Some(query) = query_part {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k.eq_ignore_ascii_case("device") {
                    let val = v.trim();
                    if !val.is_empty() {
                        target_device = Some(val.to_string());
                    }
                }
            }
        }
    }
    if target_device.is_some() {
        cfg.target_device = target_device.clone();
    }
    let route = path_part.trim_matches('/').to_ascii_lowercase();
    let mapped_tab = match route.as_str() {
        "update-dongles" | "update-dongle" | "update" => {
            if target_device.is_some() {
                "devices"
            } else {
                "guide:dongle"
            }
        }
        "firmware" | "installer" => "firmware",
        "rf" | "dongle" => "rf",
        "devices" => "devices",
        "bases" | "basestations" => "bases",
        "room" => "room",
        "logs" => "logs",
        _ => "firmware",
    };
    if cfg.open_tab.is_none() {
        cfg.open_tab = Some(mapped_tab.to_string());
    }
}

pub(crate) fn parse_cli_args_from(args: &[String]) -> (LaunchConfig, bool) {
    let mut cfg = LaunchConfig::default();
    let mut check_only = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--overlay" => cfg.overlay_mode = true,
            "--post-ota" => cfg.post_ota = true,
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
            "--url" if i + 1 < args.len() => {
                apply_deep_link_url(&mut cfg, &args[i + 1]);
                i += 1;
            }
            arg if arg
                .as_bytes()
                .get(..12)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"openhouse://")) =>
            {
                apply_deep_link_url(&mut cfg, arg);
            }
            _ => {}
        }
        i += 1;
    }
    (cfg, check_only)
}

fn parse_cli_args() -> (LaunchConfig, bool) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    parse_cli_args_from(&args)
}

fn install_panic_hook() {
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            use std::io::Write;

            let dir = diagnostics::logs_dir();
            let _ = std::fs::create_dir_all(&dir);
            let log_path = dir.join("crash-rust.log");

            let secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "<non-string panic payload>".to_string()
            };
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown location>".to_string());
            let thread_name = std::thread::current()
                .name()
                .unwrap_or("<unnamed>")
                .to_string();
            let line = format!(
                "[ts={secs} pid={} thread={thread_name}] panic at {loc}: {msg}\n",
                std::process::id()
            );
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
            {
                let _ = f.write_all(line.as_bytes());
                let _ = f.flush();
            }
        }));
        prev_hook(info);
    }));
}

pub fn run() {
    install_panic_hook();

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

    let (mut launch, check_only) = parse_cli_args();
    if check_only {
        run_cli_check();
        return;
    }

    let overlay_ipc = if launch.overlay_mode {
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--autoplay-policy=no-user-gesture-required --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling --disable-background-timer-throttling --disable-renderer-backgrounding",
        );
        let base_dir = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let overlay_udf = base_dir.join("XJBHouse").join("webview-overlay");
        let _ = std::fs::create_dir_all(&overlay_udf);
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &overlay_udf);
        Some(vr_overlay::OverlayIpcGuard::acquire_or_exit())
    } else {
        if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "--autoplay-policy=no-user-gesture-required --disable-features=CalculateNativeWinOcclusion",
            );
        }
        None
    };

    let _ = calib_audio::refresh_prefs_from_disk();

    #[cfg(target_os = "windows")]
    let single_instance = if !launch.overlay_mode && launch.initial_page.is_none() {
        acquire_desktop_single_instance(launch.open_tab.as_deref())
    } else {
        None
    };

    if !launch.overlay_mode && launch.initial_page.is_none() {
        launch.ota_rollback_error = updater::take_ota_rollback_error();
    }

    diagnostics::migrate_legacy();
    let bridge = NativeBridge::load_default();
    let telemetry = TelemetryHub::new(resolve_telemetry_port());
    diagnostics::record("app.start", json!({
        "ui_version":env!("CARGO_PKG_VERSION"),"bridge_version":bridge.version(),
        "bridge_loaded":bridge.is_loaded(),"bridge_path":bridge.loaded_path(),
        "exe":std::env::current_exe().ok(),"overlay":launch.overlay_mode,
        "telemetry_port":resolve_telemetry_port(),
    }));
    let vr = VrOverlayController::new(launch.overlay_mode, overlay_ipc);

    diagnostics::record_tracking_roles("app_start");
    let overlay_on_boot = launch.overlay_mode;
    let skip_startup_monitor = launch.initial_page.is_some();
    let app_state = AppState {
        launch,
        bridge: bridge.clone(),
        telemetry: telemetry.clone(),
        vr: vr.clone(),
        face_plugins: std::sync::Arc::new(face_plugins::FacePluginManager::new()),
        normal_bounds: std::sync::Mutex::new(None),
        flash_guard: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        allow_exit: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        #[cfg(target_os = "windows")]
        _single_instance: single_instance,
    };

    tauri::Builder::default()
        .manage(app_state)
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::Focused(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. } = event
            {
                let app = window.app_handle();
                if let Some(st) = app.try_state::<AppState>() {
                    if !st.launch.overlay_mode && window.label() == "main" {
                        let minimized = window.is_minimized().unwrap_or(false);
                        let shown = window.is_visible().unwrap_or(true);
                        let visible_now = !minimized && shown;
                        if minimized {
                            MAIN_WAS_MINIMIZED.store(true, std::sync::atomic::Ordering::Release);
                        }
                        st.telemetry.set_ui_visible(visible_now, Some(app));
                        let restored_from_min = visible_now
                            && MAIN_WAS_MINIMIZED.swap(false, std::sync::atomic::Ordering::AcqRel);
                        let scale_changed =
                            matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. });
                        if restored_from_min || scale_changed {
                            #[cfg(target_os = "windows")]
                            {
                                use raw_window_handle::{HasWindowHandle, RawWindowHandle};
                                use windows::Win32::Foundation::HWND;
                                if let Ok(handle) = window.window_handle() {
                                    if let RawWindowHandle::Win32(h) = handle.as_raw() {
                                        let hwnd = HWND(h.hwnd.get() as *mut core::ffi::c_void);
                                        let reason = if scale_changed {
                                            "scale_changed"
                                        } else {
                                            "window_restored"
                                        };
                                        unsafe {
                                            notify_main_window_compositor_resync(
                                                hwnd,
                                                reason,
                                                restored_from_min,
                                            );
                                        }
                                    }
                                }
                            }
                            #[cfg(not(target_os = "windows"))]
                            {
                                let reason = if scale_changed {
                                    "scale_changed"
                                } else {
                                    "window_restored"
                                };
                                let _ = app.emit(
                                    "xjb://compositor-resync",
                                    json!({ "reason": reason }),
                                );
                            }
                        }
                    }
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if let Some(st) = app.try_state::<AppState>() {
                    let is_overlay = st.launch.overlay_mode;
                    let is_desktop_window = !is_overlay && window.label() == "main";
                    if is_desktop_window
                        && !st.allow_exit.load(std::sync::atomic::Ordering::Acquire)
                        && st.is_flashing_active()
                    {
                        api.prevent_close();
                        let _ = window.emit(
                            "xjb://close-blocked-flashing",
                            json!({ "reason": "flashing" }),
                        );
                        return;
                    }
                    if is_overlay && window.label() == "main" {
                        if !st.allow_exit.swap(true, std::sync::atomic::Ordering::SeqCst) {
                            api.prevent_close();
                            st.vr.request_stop();
                            let vr = st.vr.clone();
                            let app_clone = app.clone();
                            let _ = std::thread::Builder::new()
                                .name("xjbhouse-vr-shutdown".to_string())
                                .spawn(move || {
                                    vr.stop();
                                    vr.release_ipc();
                                    app_clone.exit(0);
                                });
                        }
                    }
                }
            }
        })
        .setup(move |app| {
            if overlay_on_boot {
                telemetry.set_ui_visible(false, None);
            }
            telemetry.spawn_worker(Some(app.handle().clone()));
            if overlay_on_boot {
                vr_overlay::prepare_overlay_window(app.handle());
                if vr.start(app.handle().clone(), bridge.clone()).is_err() {
                    vr.release_ipc();
                    std::process::exit(0);
                }
            } else {
                #[cfg(target_os = "windows")]
                install_main_window_subclass(app.handle());
            }
            if !skip_startup_monitor {
                spawn_startup_monitor(
                    app.handle().clone(),
                    bridge.clone(),
                    vr.clone(),
                    overlay_on_boot,
                );
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            xjb_app_info,
            xjb_telemetry_snapshot,
            xjb_telemetry_cmd,
            xjb_bridge_invoke,
            xjb_set_flash_guard,
            xjb_set_ui_visible,
            xjb_vr_keyboard,
            xjb_toggle_vr_overlay,
            xjb_set_theme,
            xjb_check_update,
            xjb_fetch_changelog,
            xjb_apply_update,
            xjb_open_external,
            xjb_notify_user,
            xjb_system_ui_language,
            xjb_load_body_map,
            xjb_save_body_map,
            xjb_set_hud_window_mode,
            xjb_set_always_on_top,
            xjb_detect_streamers,
            xjb_face_plugins_list,
            xjb_face_plugin_import,
            xjb_face_plugin_set_enabled,
            xjb_face_plugin_remove,
            xjb_face_plugins_open_dir,
            xjb_steamvr_log_list,
            xjb_diagnostics_export,
            xjb_diagnostics_open_report,
            xjb_diagnostics_ui_messages,
            xjb_steamvr_log_read,
            xjb_steamvr_log_open,
            xjb_steamvr_log_export,
            xjb_vr_overlay_set_high_fps,
            xjb_get_pico_connect_ft_status,
            xjb_configure_pico_connect_ft,
            xjb_restore_pico_connect_ft,
            xjb_play_calib_sound,
            xjb_get_calib_prefs,
            xjb_set_calib_prefs,
        ])
        .build(tauri::generate_context!())
        .expect("error while building XJBHouse")
        .run(|app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                let st = app_handle.state::<AppState>();
                if !st.launch.overlay_mode
                    && !st.allow_exit.load(std::sync::atomic::Ordering::Acquire)
                    && st.is_flashing_active()
                {
                    api.prevent_exit();
                    if let Some(win) = app_handle.get_webview_window("main") {
                        let _ = win.emit(
                            "xjb://close-blocked-flashing",
                            json!({ "reason": "flashing" }),
                        );
                    } else {
                        let _ = app_handle.emit(
                            "xjb://close-blocked-flashing",
                            json!({ "reason": "flashing" }),
                        );
                    }
                }
            }
            tauri::RunEvent::Exit => {
                diagnostics::record("app.exit", json!({}));
                let _ = diagnostics::flush_pending();
                let st = app_handle.state::<AppState>();
                st.face_plugins.stop_all();
                st.vr.stop();
                if st.launch.overlay_mode {
                    st.vr.release_ipc();
                }
                st.bridge.shutdown();
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_returns_a_display_language_tag() {
        let tag = xjb_system_ui_language().expect("Windows display language");
        assert!(tag.split('-').next().is_some_and(|lang|
            lang.len() >= 2 && lang.bytes().all(|ch| ch.is_ascii_alphabetic())));
    }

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
        assert_eq!(tab_to_wparam(Some("face")), 7);
        assert_eq!(wparam_to_tab(7), Some("face"));
        assert_eq!(tab_to_wparam(Some("guide:dongle")), 8);
        assert_eq!(wparam_to_tab(8), Some("guide:dongle"));
        assert_eq!(restored_route(tab_to_wparam(Some("firmware:first:0"))).as_deref(), Some("firmware:first:0"));
        assert_eq!(restored_route(tab_to_wparam(Some("firmware:basestation"))).as_deref(), Some("firmware:basestation"));
        assert_eq!(restored_route(tab_to_wparam(Some("firmware:first:2"))).as_deref(), Some("firmware:first:2"));
        assert_eq!(tab_to_wparam(None), 0);
        assert_eq!(tab_to_wparam(Some("unknown")), 0);
        assert_eq!(wparam_to_tab(0), None);
    }

    #[test]
    fn cli_args_parse_post_ota_and_open_tab() {
        let args = vec![
            "--open-tab".to_string(),
            "firmware".to_string(),
            "--post-ota".to_string(),
            "--theme".to_string(),
            "dark".to_string(),
        ];
        let (cfg, check_only) = parse_cli_args_from(&args);
        assert!(!check_only);
        assert!(!cfg.overlay_mode);
        assert!(cfg.post_ota);
        assert_eq!(cfg.open_tab.as_deref(), Some("firmware"));
        assert_eq!(cfg.initial_theme.as_deref(), Some("dark"));

        let ov_args = vec![
            "--overlay".to_string(),
            "--driver".to_string(),
            "D:\\SteamVR\\drivers\\lighthouse\\bin\\win64".to_string(),
        ];
        let (ov_cfg, ov_check) = parse_cli_args_from(&ov_args);
        assert!(!ov_check);
        assert!(ov_cfg.overlay_mode);
        assert!(!ov_cfg.post_ota);
        assert_eq!(
            ov_cfg.driver_dir.as_deref(),
            Some("D:\\SteamVR\\drivers\\lighthouse\\bin\\win64")
        );

        let dl_args = vec![
            "--url".to_string(),
            "openhouse://update-dongles".to_string(),
        ];
        let (dl_cfg, dl_check) = parse_cli_args_from(&dl_args);
        assert!(!dl_check);
        assert_eq!(dl_cfg.open_tab.as_deref(), Some("guide:dongle"));
        assert_eq!(dl_cfg.deep_link_url.as_deref(), Some("openhouse://update-dongles"));
        assert_eq!(dl_cfg.target_device, None);

        let dev_args = vec![
            "--url".to_string(),
            "openhouse://update-dongles?device=LHR-12345678".to_string(),
        ];
        let (dev_cfg, dev_check) = parse_cli_args_from(&dev_args);
        assert!(!dev_check);
        assert_eq!(dev_cfg.open_tab.as_deref(), Some("devices"));
        assert_eq!(dev_cfg.target_device.as_deref(), Some("LHR-12345678"));
    }

    #[test]
    fn cli_args_handle_chinese_paths_without_utf8_panic() {
        // Byte index 12 lands inside a multi-byte UTF-8 character in "C:\\用户\\测试文件夹".
        let args = vec![
            "C:\\用户\\测试文件夹".to_string(),
            "中文目录测试路径".to_string(),
            "D:\\游戏\\SteamVR\\中文驱动".to_string(),
        ];
        let (cfg, check_only) = parse_cli_args_from(&args);
        assert!(!check_only);
        assert!(cfg.deep_link_url.is_none());
        assert!(cfg.open_tab.is_none());

        // Case-insensitive bare deep link alongside Chinese arguments still parses cleanly.
        let mixed = vec![
            "C:\\用户\\测试文件夹".to_string(),
            "OPENHOUSE://update-dongles?device=LHR-ABCD".to_string(),
        ];
        let (mixed_cfg, _) = parse_cli_args_from(&mixed);
        assert_eq!(mixed_cfg.open_tab.as_deref(), Some("devices"));
        assert_eq!(mixed_cfg.target_device.as_deref(), Some("LHR-ABCD"));

        // Exact 12-byte scheme without path must not panic either.
        let bare = vec!["openhouse://".to_string()];
        let (bare_cfg, _) = parse_cli_args_from(&bare);
        assert_eq!(bare_cfg.deep_link_url.as_deref(), Some("openhouse://"));
    }

    #[test]
    fn desktop_window_candidate_filtering_excludes_explorer_notify_and_overlay() {
        assert!(is_matching_desktop_window_candidate(
            "Window Class",
            "XJBHouse",
            false,
            "C:\\Users\\user\\AppData\\Local\\xjbhouse\\xjbhouse.exe"
        ));
        assert!(is_matching_desktop_window_candidate(
            "Tauri Window",
            "XJBHouse",
            false,
            "C:\\Users\\user\\AppData\\Local\\xjbhouse\\xjbhouse.exe"
        ));
        // Explorer folder named XJBHouse
        assert!(!is_matching_desktop_window_candidate(
            "CabinetWClass",
            "XJBHouse",
            false,
            "C:\\Windows\\explorer.exe"
        ));
        // Notification hidden host window
        assert!(!is_matching_desktop_window_candidate(
            "XJBHouseNotifyWnd",
            "XJBHouseNotifyHost",
            true,
            "C:\\Users\\user\\AppData\\Local\\xjbhouse\\xjbhouse.exe"
        ));
        // Headless --overlay window (WS_EX_TOOLWINDOW or overlay title)
        assert!(!is_matching_desktop_window_candidate(
            "Window Class",
            "XJBHouse VR Overlay",
            true,
            "C:\\Users\\user\\AppData\\Local\\xjbhouse\\xjbhouse.exe"
        ));
        assert!(!is_matching_desktop_window_candidate(
            "Window Class",
            "XJBHouse VR Overlay",
            false,
            "C:\\Users\\user\\AppData\\Local\\xjbhouse\\xjbhouse.exe"
        ));
        // Unrelated Tauri app
        assert!(!is_matching_desktop_window_candidate(
            "Window Class",
            "XJBHouse",
            false,
            "C:\\Apps\\other-tauri-app.exe"
        ));
    }

    #[test]
    fn driver_outdated_status_detection_respects_replaced_and_bridge_flag() {
        assert!(!is_driver_outdated_status(
            &json!({"installed": false, "replaced": true, "driverOutdated": true}),
            "1.2.0"
        ));
        assert!(is_driver_outdated_status(
            &json!({"installed": true, "replaced": false, "driverOutdated": true}),
            "1.2.0"
        ));
        assert!(!is_driver_outdated_status(
            &json!({"installed": true, "replaced": false, "driverOutdated": false}),
            "1.2.0"
        ));
        // Fallback when bridge DLL predates driverOutdated field
        assert!(is_driver_outdated_status(
            &json!({"installed": true, "replaced": false, "installedVersion": "1.0.0"}),
            "1.2.0"
        ));
        assert!(!is_driver_outdated_status(
            &json!({"installed": true, "replaced": false, "installedVersion": "1.2.0"}),
            "1.2.0"
        ));
        assert!(!is_driver_outdated_status(
            &json!({"installed": false, "replaced": false}),
            "1.2.0"
        ));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn shared_desktop_window_info_roundtrip_and_invalid_hwnd_rejection() {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{HINSTANCE, HWND};
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, HMENU, WS_EX_TOOLWINDOW, WS_POPUP,
        };

        let pid = std::process::id();
        let map_name = format!("Local\\XJBHouse_Test_WindowInfo_{}\0", pid);
        let shm = DesktopWindowInfoMapping::create_named(&map_name).expect("create test mapping");

        // Initially zeroed -> None
        assert!(DesktopWindowInfoMapping::read_named(&map_name).is_none());

        let cls: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let title: Vec<u16> = "XJBTestDummy\0".encode_utf16().collect();
        let dummy_hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                PCWSTR(cls.as_ptr()),
                PCWSTR(title.as_ptr()),
                WS_POPUP,
                0,
                0,
                1,
                1,
                HWND::default(),
                HMENU::default(),
                HINSTANCE::default(),
                None,
            )
            .expect("create dummy hwnd")
        };

        shm.publish(dummy_hwnd, pid);
        let (read_hwnd, read_pid) =
            DesktopWindowInfoMapping::read_named(&map_name).expect("read live hwnd");
        assert_eq!(read_hwnd.0, dummy_hwnd.0);
        assert_eq!(read_pid, pid);

        // Once HWND is destroyed, IsWindow guard rejects stale HWND
        unsafe {
            let _ = DestroyWindow(dummy_hwnd);
        }
        assert!(DesktopWindowInfoMapping::read_named(&map_name).is_none());

        drop(shm);
        assert!(DesktopWindowInfoMapping::read_named(&map_name).is_none());
    }

    #[test]
    fn pico_connect_nested_lab_and_flat_config_roundtrip() {
        // 1) Modern PICO Connect v10.6+ settings.json with nested "lab" object
        let orig_nested = json!({
            "game": { "resolution": "hd" },
            "lab": {
                "quic": false,
                "faceTrackingMode": 0,
                "faceTrackingTransferProtocol": 0
            }
        });
        assert!(!is_pico_compat_doc(&orig_nested));

        let mut doc = orig_nested.clone();
        apply_pico_compat_fields(&mut doc, true);
        assert!(is_pico_compat_doc(&doc));
        assert_eq!(doc["lab"]["faceTrackingTransferProtocol"], json!(2));
        assert_eq!(doc["lab"]["faceTrackingMode"], json!(1));
        assert!(doc.get("faceTrackingTransferProtocol").is_none());

        // User edits game resolution in the meantime; restore keeps user's new setting
        doc["game"]["resolution"] = json!("ultra");
        restore_pico_compat_fields(&mut doc, Some(&orig_nested));
        assert!(!is_pico_compat_doc(&doc));
        assert_eq!(doc["lab"]["faceTrackingTransferProtocol"], json!(0));
        assert_eq!(doc["lab"]["faceTrackingMode"], json!(0));
        assert_eq!(doc["game"]["resolution"], json!("ultra"));

        // Restore without backup on pre-configured nested doc resets lab fields to 0
        apply_pico_compat_fields(&mut doc, true);
        assert!(is_pico_compat_doc(&doc));
        restore_pico_compat_fields(&mut doc, None);
        assert!(!is_pico_compat_doc(&doc));
        assert_eq!(doc["lab"]["faceTrackingTransferProtocol"], json!(0));
        assert_eq!(doc["lab"]["faceTrackingMode"], json!(0));

        // 2) Legacy PICO Connect setting.json with flat root keys
        let orig_flat = json!({ "bitrate": 100 });
        let mut flat = orig_flat.clone();
        apply_pico_compat_fields(&mut flat, false);
        assert!(is_pico_compat_doc(&flat));
        assert_eq!(flat["faceTrackingTransferProtocol"], json!(2));
        restore_pico_compat_fields(&mut flat, Some(&orig_flat));
        assert!(!is_pico_compat_doc(&flat));
        assert!(flat.get("faceTrackingTransferProtocol").is_none());
        assert_eq!(flat["bitrate"], json!(100));
    }

    #[test]
    fn launch_config_serializes_ota_rollback_error_key() {
        let mut cfg = LaunchConfig::default();
        let default_json = serde_json::to_value(&cfg).unwrap();
        assert!(default_json.get("ota_rollback_error").unwrap().is_null());

        cfg.ota_rollback_error = Some("文件被占用，已回滚".to_string());
        let with_err = serde_json::to_value(&cfg).unwrap();
        assert_eq!(with_err["ota_rollback_error"], json!("文件被占用，已回滚"));
    }

    #[test]
    fn compositor_resync_debounce_rate_limits_rapid_triggers() {
        LAST_COMPOSITOR_RESYNC_MS.store(0, std::sync::atomic::Ordering::Release);
        assert!(should_emit_compositor_resync(1000, 220));
        assert!(!should_emit_compositor_resync(1050, 220));
        assert!(!should_emit_compositor_resync(1219, 220));
        assert!(should_emit_compositor_resync(1220, 220));
        LAST_COMPOSITOR_RESYNC_MS.store(0, std::sync::atomic::Ordering::Release);
    }

}
