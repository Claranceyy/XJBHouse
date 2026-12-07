use crate::bridge::NativeBridge;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const OVERLAY_WIDTH: u32 = 1280;
pub const OVERLAY_HEIGHT: u32 = 800;
pub const OVERLAY_WIDTH_METERS: f32 = 2.45;

#[cfg(target_os = "windows")]
const OVERLAY_RUNNING_MUTEX_NAME: &str = "Local\\XJBHouseVrOverlayRunning\0";
#[cfg(target_os = "windows")]
const OVERLAY_STOP_EVENT_NAME: &str = "Local\\XJBHouseVrOverlayStop\0";

#[cfg(target_os = "windows")]
struct RawOverlayHandles {
    running_mutex: *mut core::ffi::c_void,
    stop_event: *mut core::ffi::c_void,
}

#[cfg(target_os = "windows")]
unsafe impl Send for RawOverlayHandles {}

#[cfg(target_os = "windows")]
impl Drop for RawOverlayHandles {
    fn drop(&mut self) {
        self.close_all();
    }
}

#[cfg(target_os = "windows")]
impl RawOverlayHandles {
    fn close_all(&mut self) {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        unsafe {
            if !self.running_mutex.is_null() {
                let _ = CloseHandle(HANDLE(self.running_mutex));
                self.running_mutex = core::ptr::null_mut();
            }
            if !self.stop_event.is_null() {
                let _ = CloseHandle(HANDLE(self.stop_event));
                self.stop_event = core::ptr::null_mut();
            }
        }
    }
}

#[derive(Clone)]
pub struct OverlayIpcGuard {
    #[cfg(target_os = "windows")]
    inner: Arc<Mutex<RawOverlayHandles>>,
}

impl OverlayIpcGuard {
    pub fn acquire_or_exit() -> Self {
        #[cfg(target_os = "windows")]
        {
            use windows::core::PCWSTR;
            use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
            use windows::Win32::System::Threading::{CreateEventW, CreateMutexW, ResetEvent};

            let mutex_w: Vec<u16> = OVERLAY_RUNNING_MUTEX_NAME.encode_utf16().collect();
            let stop_w: Vec<u16> = OVERLAY_STOP_EVENT_NAME.encode_utf16().collect();

            unsafe {
                let running_h = match CreateMutexW(None, false, PCWSTR(mutex_w.as_ptr())) {
                    Ok(h) => h,
                    Err(_) => std::process::exit(0),
                };
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    let _ = CloseHandle(running_h);
                    std::process::exit(0);
                }

                let stop_ptr = match CreateEventW(None, true, false, PCWSTR(stop_w.as_ptr())) {
                    Ok(ev) => {
                        let _ = ResetEvent(ev);
                        ev.0
                    }
                    Err(_) => core::ptr::null_mut(),
                };

                Self {
                    inner: Arc::new(Mutex::new(RawOverlayHandles {
                        running_mutex: running_h.0,
                        stop_event: stop_ptr,
                    })),
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self {}
        }
    }

    pub fn should_stop(&self) -> bool {
        #[cfg(target_os = "windows")]
        {
            use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
            use windows::Win32::System::Threading::WaitForSingleObject;

            let Ok(guard) = self.inner.lock() else {
                return false;
            };
            if guard.stop_event.is_null() {
                return false;
            }
            unsafe { WaitForSingleObject(HANDLE(guard.stop_event), 0) == WAIT_OBJECT_0 }
        }
        #[cfg(not(target_os = "windows"))]
        {
            false
        }
    }

    pub fn release(&self) {
        #[cfg(target_os = "windows")]
        {
            if let Ok(mut guard) = self.inner.lock() {
                guard.close_all();
            }
        }
    }
}

pub fn is_overlay_process_running() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};

        let mutex_w: Vec<u16> = OVERLAY_RUNNING_MUTEX_NAME.encode_utf16().collect();
        unsafe {
            if let Ok(h) = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, PCWSTR(mutex_w.as_ptr())) {
                let _ = CloseHandle(h);
                true
            } else {
                false
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

pub fn set_external_overlay_enabled(enable: bool) -> Result<bool, String> {
    if enable {
        if is_overlay_process_running() {
            return Ok(true);
        }
        let exe = std::env::current_exe().map_err(|e| format!("无法定位当前可执行文件: {}", e))?;
        let mut cmd = std::process::Command::new(&exe);
        cmd.arg("--overlay");
        if let Some(parent) = exe.parent() {
            cmd.current_dir(parent);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 VR 叠加子进程: {}", e))?;

        #[cfg(target_os = "windows")]
        {
            for step in 0..40 {
                if let Ok(Some(_)) = child.try_wait() {
                    return Err("SteamVR 未运行或无法创建 VR 叠加层，请先启动 SteamVR".to_string());
                }
                if is_overlay_process_running() && step >= 8 {
                    return Ok(true);
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            if let Ok(Some(_)) = child.try_wait() {
                return Err("SteamVR 未运行或无法创建 VR 叠加层，请先启动 SteamVR".to_string());
            }
            Ok(is_overlay_process_running())
        }
        #[cfg(not(target_os = "windows"))]
        {
            std::thread::sleep(Duration::from_millis(250));
            if let Ok(Some(_)) = child.try_wait() {
                return Err("SteamVR 未运行或无法创建 VR 叠加层，请先启动 SteamVR".to_string());
            }
            Ok(true)
        }
    } else {
        #[cfg(target_os = "windows")]
        {
            use windows::core::PCWSTR;
            use windows::Win32::Foundation::CloseHandle;
            use windows::Win32::System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE};

            if !is_overlay_process_running() {
                return Ok(false);
            }
            let stop_w: Vec<u16> = OVERLAY_STOP_EVENT_NAME.encode_utf16().collect();
            unsafe {
                if let Ok(ev) = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(stop_w.as_ptr())) {
                    let _ = SetEvent(ev);
                    let _ = CloseHandle(ev);
                }
            }
            for _ in 0..48 {
                if !is_overlay_process_running() {
                    std::thread::sleep(Duration::from_millis(120));
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok(false)
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(false)
        }
    }
}

pub fn prepare_overlay_window(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let _ = win.set_title("XJBHouse VR Overlay");
    let _ = win.set_min_size(None::<tauri::PhysicalSize<u32>>);
    let _ = win.set_decorations(false);
    let _ = win.set_shadow(false);
    let _ = win.set_background_color(Some(tauri::window::Color(9, 11, 16, 255)));
    let _ = win.set_skip_taskbar(true);
    let _ = win.set_resizable(false);
    let _ = win.set_size(tauri::PhysicalSize::new(OVERLAY_WIDTH, OVERLAY_HEIGHT));
    // 抵消宿主显示器 Windows DPI 缩放，保证 1280x800 物理采集纹理内 CSS 视口恒为 1:1 1280x800，
    // 防止高分屏（125%/150%/200%）下 SteamVR 悬浮 UI 被放大挤出导致裁切或上下滚动
    if let Ok(sf) = win.scale_factor() {
        if sf.is_finite() && sf > 0.5 && (sf - 1.0).abs() > 1e-3 {
            let _ = win.set_zoom(1.0 / sf);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };

        if let Ok(handle) = win.window_handle() {
            if let RawWindowHandle::Win32(h) = handle.as_raw() {
                let hwnd = HWND(h.hwnd.get() as *mut core::ffi::c_void);
                unsafe {
                    // Keep 100% opaque offscreen so DWM DirectComposition stays fully active for
                    // PrintWindow(PW_RENDERFULLCONTENT) without showing any window on desktop/Alt-Tab.
                    let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                    let new_ex = (ex & !(WS_EX_APPWINDOW.0 as isize))
                        | (WS_EX_TOOLWINDOW.0 as isize)
                        | (WS_EX_NOACTIVATE.0 as isize);
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        -4096,
                        -4096,
                        OVERLAY_WIDTH as i32,
                        OVERLAY_HEIGHT as i32,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                    );
                }
            }
        }
    }
}

#[derive(Clone)]
pub struct VrOverlayController {
    running: Arc<AtomicBool>,
    external_stop: Arc<AtomicBool>,
    visible: Arc<AtomicBool>,
    high_fps: Arc<AtomicBool>,
    worker: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
    headless_overlay_only: bool,
    ipc: Option<OverlayIpcGuard>,
}

impl VrOverlayController {
    pub fn new(headless_overlay_only: bool, ipc: Option<OverlayIpcGuard>) -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            external_stop: Arc::new(AtomicBool::new(false)),
            visible: Arc::new(AtomicBool::new(false)),
            high_fps: Arc::new(AtomicBool::new(false)),
            worker: Arc::new(Mutex::new(None)),
            headless_overlay_only,
            ipc,
        }
    }

    pub fn set_high_fps(&self, active: bool) {
        self.high_fps.store(active, Ordering::Relaxed);
    }

    pub fn is_running(&self) -> bool {
        if self.headless_overlay_only {
            self.running.load(Ordering::Relaxed)
        } else {
            #[cfg(target_os = "windows")]
            {
                is_overlay_process_running()
            }
            #[cfg(not(target_os = "windows"))]
            {
                self.running.load(Ordering::Relaxed)
            }
        }
    }

    pub fn is_visible(&self) -> bool {
        self.visible.load(Ordering::Relaxed)
    }

    pub fn release_ipc(&self) {
        if let Some(ipc) = &self.ipc {
            ipc.release();
        }
    }

    pub fn start(&self, app: AppHandle, bridge: NativeBridge) -> Result<(), String> {
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        self.external_stop.store(false, Ordering::SeqCst);

        // Clean up any previously exited worker handle before spawning a new one.
        let prev_handle = self
            .worker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = prev_handle {
            if h.thread().id() != std::thread::current().id() {
                let _ = h.join();
            }
        }

        let started = bridge.vr_start(
            "xjbhouse.overlay",
            "XJBHouse",
            OVERLAY_WIDTH as i32,
            OVERLAY_HEIGHT as i32,
            OVERLAY_WIDTH_METERS,
        );
        if !started {
            self.running.store(false, Ordering::SeqCst);
            return Err("SteamVR 未运行或无法创建 Dashboard Overlay (xjbhouse.overlay)".to_string());
        }

        let running_flag = self.running.clone();
        let external_stop_flag = self.external_stop.clone();
        let visible_flag = self.visible.clone();
        let high_fps_flag = self.high_fps.clone();
        let headless = self.headless_overlay_only;
        let ipc_guard = self.ipc.clone();

        const MAX_CONSECUTIVE_POLL_INACTIVE: u32 = 15;
        const MAX_CONSECUTIVE_SUBMIT_FAILURES: u32 = 20;

        let mut worker_slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        let bridge_for_thread = bridge.clone();
        let spawned = std::thread::Builder::new()
            .name("xjbhouse-vr-overlay".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                let mut win_capturer = WinD3d11WindowCapturer::from_app(&app, headless);

                let mut prev_visible = false;
                let mut opened_at = Instant::now();
                let mut last_interaction = Instant::now();
                let mut last_capture: Option<Instant> = None;
                let mut consecutive_poll_inactive: u32 = 0;
                let mut consecutive_submit_failures: u32 = 0;

                while running_flag.load(Ordering::Acquire) {
                    if let Some(ipc) = &ipc_guard {
                        if ipc.should_stop() {
                            running_flag.store(false, Ordering::SeqCst);
                            break;
                        }
                    }

                    let poll = bridge_for_thread.vr_poll();
                    let quit = poll.get("quit").and_then(Value::as_bool).unwrap_or(false);
                    if quit {
                        running_flag.store(false, Ordering::SeqCst);
                        break;
                    }

                    let active = poll.get("active").and_then(Value::as_bool).unwrap_or(false);
                    if !active {
                        consecutive_poll_inactive = consecutive_poll_inactive.saturating_add(1);
                        if consecutive_poll_inactive >= MAX_CONSECUTIVE_POLL_INACTIVE {
                            running_flag.store(false, Ordering::SeqCst);
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(80));
                        continue;
                    }
                    consecutive_poll_inactive = 0;

                    let is_vis = poll.get("visible").and_then(Value::as_bool).unwrap_or(false);
                    visible_flag.store(is_vis, Ordering::Relaxed);

                    if is_vis != prev_visible {
                        prev_visible = is_vis;
                        if is_vis {
                            let now = Instant::now();
                            opened_at = now;
                            last_interaction = now;
                            last_capture = None;
                            consecutive_submit_failures = 0;
                        }
                        if let Some(st) = app.try_state::<crate::AppState>() {
                            st.telemetry.set_ui_visible(is_vis, Some(&app));
                        }
                        let _ = app.emit(
                            "xjb://vr-visibility",
                            json!({ "visible": is_vis, "headless": headless }),
                        );
                    }

                    if let Some(events) = poll.get("events").and_then(Value::as_array) {
                        if !events.is_empty() {
                            let has_active_input = events.iter().any(|ev| {
                                matches!(
                                    ev.get("kind").and_then(Value::as_str),
                                    Some("move" | "down" | "up" | "scroll" | "key_done")
                                )
                            });
                            if has_active_input {
                                last_interaction = Instant::now();
                            }
                            let _ = app.emit("xjb://vr-input", events);
                        }
                    }

                    // 0 FPS idle sleep when SteamVR Dashboard is closed: zero GDI/D3D11 work.
                    if !is_vis {
                        consecutive_submit_failures = 0;
                        std::thread::sleep(Duration::from_millis(110));
                        continue;
                    }

                    // Dynamic capture pacing while visible:
                    // - 30 ms (~33 FPS) during high-FPS calibration/drag animations, initial 1000 ms open warmup, or within 600 ms of laser input
                    // - 180 ms (~5.5 FPS) while stationary
                    let now = Instant::now();
                    let active_fast = high_fps_flag.load(Ordering::Relaxed)
                        || now.duration_since(opened_at) < Duration::from_millis(1000)
                        || now.duration_since(last_interaction) < Duration::from_millis(600);
                    let target_gap = if active_fast {
                        Duration::from_millis(30)
                    } else {
                        Duration::from_millis(180)
                    };

                    if last_capture.map_or(true, |prev| now.duration_since(prev) >= target_gap) {
                        if !running_flag.load(Ordering::Acquire) {
                            break;
                        }
                        last_capture = Some(now);
                        #[cfg(target_os = "windows")]
                        {
                            if let Some(cap) = win_capturer.as_mut() {
                                if let Some(tex_ptr) = cap.capture_to_d3d11_texture(&running_flag) {
                                    if bridge_for_thread.vr_submit_d3d11(tex_ptr) {
                                        consecutive_submit_failures = 0;
                                    } else {
                                        consecutive_submit_failures =
                                            consecutive_submit_failures.saturating_add(1);
                                        if consecutive_submit_failures
                                            >= MAX_CONSECUTIVE_SUBMIT_FAILURES
                                        {
                                            running_flag.store(false, Ordering::SeqCst);
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    std::thread::sleep(Duration::from_millis(30));
                }

                #[cfg(target_os = "windows")]
                drop(win_capturer);

                bridge_for_thread.vr_stop();
                if let Some(ipc) = &ipc_guard {
                    ipc.release();
                }
                visible_flag.store(false, Ordering::Relaxed);
                let _ = app.emit("xjb://vr-visibility", json!({ "visible": false }));
                if headless && !external_stop_flag.load(Ordering::Acquire) {
                    if let Some(st) = app.try_state::<crate::AppState>() {
                        st.allow_exit.store(true, Ordering::SeqCst);
                    }
                    app.exit(0);
                }
            });

        match spawned {
            Ok(handle) => {
                *worker_slot = Some(handle);
                Ok(())
            }
            Err(e) => {
                self.running.store(false, Ordering::SeqCst);
                bridge.vr_stop();
                Err(e.to_string())
            }
        }
    }

    pub fn request_stop(&self) {
        self.external_stop.store(true, Ordering::SeqCst);
        self.running.store(false, Ordering::SeqCst);
    }

    pub fn stop(&self) {
        self.request_stop();
        let handle = self
            .worker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = handle {
            if h.thread().id() != std::thread::current().id() {
                let _ = h.join();
            }
        }
    }
}

#[cfg(target_os = "windows")]
struct WinD3d11WindowCapturer {
    hwnd: windows::Win32::Foundation::HWND,
    width: u32,
    height: u32,
    mem_dc: windows::Win32::Graphics::Gdi::HDC,
    mem_old_obj: windows::Win32::Graphics::Gdi::HGDIOBJ,
    dib: windows::Win32::Graphics::Gdi::HBITMAP,
    dib_bits: *mut u8,
    raw_dc: windows::Win32::Graphics::Gdi::HDC,
    raw_old_obj: windows::Win32::Graphics::Gdi::HGDIOBJ,
    raw_dib: windows::Win32::Graphics::Gdi::HBITMAP,
    raw_w: i32,
    raw_h: i32,
    d3d_context: windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    d3d_texture: windows::Win32::Graphics::Direct3D11::ID3D11Texture2D,
}

#[cfg(target_os = "windows")]
unsafe impl Send for WinD3d11WindowCapturer {}

#[cfg(target_os = "windows")]
impl WinD3d11WindowCapturer {
    fn from_app(app: &AppHandle, cloak_desktop_window: bool) -> Option<Self> {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows::core::Interface;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
            D3D11_BIND_SHADER_RESOURCE, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
        };
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };

        let win = app.get_webview_window("main")?;
        let handle = win.window_handle().ok()?;
        let hwnd = match handle.as_raw() {
            RawWindowHandle::Win32(h) => HWND(h.hwnd.get() as *mut core::ffi::c_void),
            _ => return None,
        };

        unsafe {
            if cloak_desktop_window {
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let new_ex = (ex & !(WS_EX_APPWINDOW.0 as isize))
                    | (WS_EX_TOOLWINDOW.0 as isize)
                    | (WS_EX_NOACTIVATE.0 as isize);
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    -4096,
                    -4096,
                    OVERLAY_WIDTH as i32,
                    OVERLAY_HEIGHT as i32,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }

            let width = OVERLAY_WIDTH;
            let height = OVERLAY_HEIGHT;

            let mem_dc = CreateCompatibleDC(None);
            if mem_dc.is_invalid() {
                return None;
            }

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32), // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };

            let mut bits: *mut core::ffi::c_void = core::ptr::null_mut();
            let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
                let _ = DeleteDC(mem_dc);
                return None;
            };
            if bits.is_null() {
                let _ = DeleteObject(dib);
                let _ = DeleteDC(mem_dc);
                return None;
            }
            let mem_old_obj = SelectObject(mem_dc, dib);
            if mem_old_obj.is_invalid() {
                let _ = DeleteObject(dib);
                let _ = DeleteDC(mem_dc);
                return None;
            }
            let cleanup_mem = |dc: HDC, old: HGDIOBJ, bmp: HBITMAP| {
                if !dc.is_invalid() && !old.is_invalid() {
                    let _ = SelectObject(dc, old);
                }
                if !bmp.is_invalid() {
                    let _ = DeleteObject(bmp);
                }
                if !dc.is_invalid() {
                    let _ = DeleteDC(dc);
                }
            };

            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let feature_levels = [D3D_FEATURE_LEVEL_11_0];

            if D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&feature_levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .is_err()
            {
                cleanup_mem(mem_dc, mem_old_obj, dib);
                return None;
            }

            let Some(device) = device else {
                cleanup_mem(mem_dc, mem_old_obj, dib);
                return None;
            };
            let Some(d3d_context) = context else {
                cleanup_mem(mem_dc, mem_old_obj, dib);
                return None;
            };

            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };

            let mut tex: Option<ID3D11Texture2D> = None;
            if device.CreateTexture2D(&desc, None, Some(&mut tex)).is_err() {
                cleanup_mem(mem_dc, mem_old_obj, dib);
                return None;
            }
            let Some(d3d_texture) = tex else {
                cleanup_mem(mem_dc, mem_old_obj, dib);
                return None;
            };
            let _ = &device.as_raw();

            Some(Self {
                hwnd,
                width,
                height,
                mem_dc,
                mem_old_obj,
                dib,
                dib_bits: bits as *mut u8,
                raw_dc: HDC::default(),
                raw_old_obj: HGDIOBJ::default(),
                raw_dib: HBITMAP::default(),
                raw_w: 0,
                raw_h: 0,
                d3d_context,
                d3d_texture,
            })
        }
    }

    unsafe fn release_raw_surface(&mut self) {
        use windows::Win32::Graphics::Gdi::{
            DeleteDC, DeleteObject, SelectObject, HBITMAP, HDC, HGDIOBJ,
        };
        if !self.raw_dc.is_invalid() && !self.raw_old_obj.is_invalid() {
            let _ = SelectObject(self.raw_dc, self.raw_old_obj);
            self.raw_old_obj = HGDIOBJ::default();
        }
        if !self.raw_dib.is_invalid() {
            let _ = DeleteObject(self.raw_dib);
            self.raw_dib = HBITMAP::default();
        }
        if !self.raw_dc.is_invalid() {
            let _ = DeleteDC(self.raw_dc);
            self.raw_dc = HDC::default();
        }
        self.raw_w = 0;
        self.raw_h = 0;
    }

    unsafe fn ensure_raw_surface(&mut self, src_w: i32, src_h: i32) -> bool {
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        };

        if !self.raw_dc.is_invalid()
            && !self.raw_dib.is_invalid()
            && self.raw_w == src_w
            && self.raw_h == src_h
        {
            return true;
        }

        self.release_raw_surface();

        let raw_dc = CreateCompatibleDC(None);
        if raw_dc.is_invalid() {
            return false;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: core::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: src_w,
                biHeight: -src_h, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut raw_bits: *mut core::ffi::c_void = core::ptr::null_mut();
        let Ok(raw_dib) = CreateDIBSection(raw_dc, &bmi, DIB_RGB_COLORS, &mut raw_bits, None, 0)
        else {
            let _ = DeleteDC(raw_dc);
            return false;
        };
        if raw_bits.is_null() {
            let _ = DeleteObject(raw_dib);
            let _ = DeleteDC(raw_dc);
            return false;
        }
        let raw_old_obj = SelectObject(raw_dc, raw_dib);
        if raw_old_obj.is_invalid() {
            let _ = DeleteObject(raw_dib);
            let _ = DeleteDC(raw_dc);
            return false;
        }

        self.raw_dc = raw_dc;
        self.raw_old_obj = raw_old_obj;
        self.raw_dib = raw_dib;
        self.raw_w = src_w;
        self.raw_h = src_h;
        true
    }

    fn capture_to_d3d11_texture(&mut self, running: &AtomicBool) -> Option<*mut core::ffi::c_void> {
        use windows::core::Interface;
        use windows::Win32::Foundation::RECT;
        use windows::Win32::Graphics::Direct3D11::ID3D11Resource;
        use windows::Win32::Graphics::Gdi::{
            SetBrushOrgEx, SetStretchBltMode, StretchBlt, HALFTONE, SRCCOPY,
        };
        use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
        use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetWindowRect, IsWindow};

        const PW_RENDERFULLCONTENT: u32 = 0x00000002;

        if !running.load(Ordering::Acquire) {
            return None;
        }

        unsafe {
            if !IsWindow(self.hwnd).as_bool() {
                return None;
            }
            let mut rc = RECT::default();
            if GetWindowRect(self.hwnd, &mut rc).is_err() || rc.right <= rc.left || rc.bottom <= rc.top {
                let _ = GetClientRect(self.hwnd, &mut rc);
            }
            let src_w = (rc.right - rc.left).max(1);
            let src_h = (rc.bottom - rc.top).max(1);

            if !running.load(Ordering::Acquire) {
                return None;
            }

            let ok = if src_w == self.width as i32 && src_h == self.height as i32 {
                PrintWindow(
                    self.hwnd,
                    self.mem_dc,
                    PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT),
                )
                .as_bool()
            } else {
                if !self.ensure_raw_surface(src_w, src_h) {
                    return None;
                }
                if !running.load(Ordering::Acquire) {
                    return None;
                }
                if !PrintWindow(
                    self.hwnd,
                    self.raw_dc,
                    PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT),
                )
                .as_bool()
                {
                    return None;
                }
                let _ = SetStretchBltMode(self.mem_dc, HALFTONE);
                let _ = SetBrushOrgEx(self.mem_dc, 0, 0, None);
                StretchBlt(
                    self.mem_dc,
                    0,
                    0,
                    self.width as i32,
                    self.height as i32,
                    self.raw_dc,
                    0,
                    0,
                    src_w,
                    src_h,
                    SRCCOPY,
                )
                .as_bool()
            };

            if !ok {
                return None;
            }

            // Ensure opaque alpha across BGRA words (autovectorized SIMD ~0.06 ms for 1280x800)
            let pixel_count = (self.width as usize) * (self.height as usize);
            let words = core::slice::from_raw_parts_mut(self.dib_bits as *mut u32, pixel_count);
            for px in words.iter_mut() {
                *px |= 0xFF00_0000;
            }

            let resource: ID3D11Resource = self.d3d_texture.cast().ok()?;
            self.d3d_context.UpdateSubresource(
                &resource,
                0,
                None,
                self.dib_bits as *const core::ffi::c_void,
                self.width * 4,
                0,
            );

            Some(self.d3d_texture.as_raw())
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for WinD3d11WindowCapturer {
    fn drop(&mut self) {
        use windows::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, SelectObject, HGDIOBJ};
        unsafe {
            self.release_raw_surface();
            if !self.mem_dc.is_invalid() && !self.mem_old_obj.is_invalid() {
                let _ = SelectObject(self.mem_dc, self.mem_old_obj);
                self.mem_old_obj = HGDIOBJ::default();
            }
            if !self.dib.is_invalid() {
                let _ = DeleteObject(self.dib);
            }
            if !self.mem_dc.is_invalid() {
                let _ = DeleteDC(self.mem_dc);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_constants_match_golden_ratio() {
        assert_eq!(OVERLAY_WIDTH, 1280);
        assert_eq!(OVERLAY_HEIGHT, 800);
        assert!((OVERLAY_WIDTH_METERS - 2.45).abs() < 1e-6);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn win32_named_mutex_and_stop_event_roundtrip() {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, WAIT_OBJECT_0};
        use windows::Win32::System::Threading::{
            CreateEventW, CreateMutexW, OpenEventW, OpenMutexW, ResetEvent, SetEvent,
            WaitForSingleObject, EVENT_MODIFY_STATE, SYNCHRONIZATION_SYNCHRONIZE,
        };

        let pid = std::process::id();
        let m_name: Vec<u16> = format!("Local\\XJBHouseVrOverlayTestMutex_{}\0", pid)
            .encode_utf16()
            .collect();
        let e_name: Vec<u16> = format!("Local\\XJBHouseVrOverlayTestStop_{}\0", pid)
            .encode_utf16()
            .collect();

        unsafe {
            let m1 = CreateMutexW(None, false, PCWSTR(m_name.as_ptr())).expect("create mutex");
            assert_ne!(GetLastError(), ERROR_ALREADY_EXISTS);

            let opened = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, PCWSTR(m_name.as_ptr()))
                .expect("open existing mutex");
            let _ = CloseHandle(opened);

            let m2 = CreateMutexW(None, false, PCWSTR(m_name.as_ptr())).expect("create dup mutex");
            assert_eq!(GetLastError(), ERROR_ALREADY_EXISTS);
            let _ = CloseHandle(m2);

            let ev = CreateEventW(None, true, false, PCWSTR(e_name.as_ptr())).expect("create event");
            let _ = ResetEvent(ev);
            assert_ne!(WaitForSingleObject(ev, 0), WAIT_OBJECT_0);

            let ev_sender = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(e_name.as_ptr()))
                .expect("open stop event");
            SetEvent(ev_sender).expect("signal stop event");
            let _ = CloseHandle(ev_sender);

            assert_eq!(WaitForSingleObject(ev, 0), WAIT_OBJECT_0);
            let _ = CloseHandle(ev);
            let _ = CloseHandle(m1);
        }
    }
}
