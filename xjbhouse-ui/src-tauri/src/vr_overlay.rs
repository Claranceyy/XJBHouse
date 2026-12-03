use crate::bridge::NativeBridge;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

pub const OVERLAY_WIDTH: u32 = 1440;
pub const OVERLAY_HEIGHT: u32 = 900;
pub const OVERLAY_WIDTH_METERS: f32 = 2.55;

#[derive(Clone)]
pub struct VrOverlayController {
    running: Arc<AtomicBool>,
    visible: Arc<AtomicBool>,
    headless_overlay_only: bool,
}

impl VrOverlayController {
    pub fn new(headless_overlay_only: bool) -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            visible: Arc::new(AtomicBool::new(false)),
            headless_overlay_only,
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }

    pub fn is_visible(&self) -> bool {
        self.visible.load(Ordering::Relaxed)
    }

    pub fn start(&self, app: AppHandle, bridge: NativeBridge) -> Result<(), String> {
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(());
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
        let visible_flag = self.visible.clone();
        let headless = self.headless_overlay_only;

        std::thread::Builder::new()
            .name("xjbhouse-vr-overlay".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                let mut win_capturer = WinD3d11WindowCapturer::from_app(&app, headless);

                let mut prev_visible = false;

                while running_flag.load(Ordering::Relaxed) {
                    let poll = bridge.vr_poll();
                    let quit = poll.get("quit").and_then(Value::as_bool).unwrap_or(false);
                    if quit {
                        running_flag.store(false, Ordering::Relaxed);
                        if headless {
                            app.exit(0);
                        }
                        break;
                    }

                    let is_vis = poll.get("visible").and_then(Value::as_bool).unwrap_or(false);
                    visible_flag.store(is_vis, Ordering::Relaxed);

                    if is_vis != prev_visible {
                        prev_visible = is_vis;
                        let _ = app.emit(
                            "xjb://vr-visibility",
                            json!({ "visible": is_vis, "headless": headless }),
                        );
                    }

                    if let Some(events) = poll.get("events").and_then(Value::as_array) {
                        if !events.is_empty() {
                            let _ = app.emit("xjb://vr-input", events);
                        }
                    }

                    // Zero-overhead idle sleep when SteamVR Dashboard is closed!
                    if !is_vis {
                        std::thread::sleep(Duration::from_millis(85));
                        continue;
                    }

                    // Dashboard is open in VR headset: capture hardware-composited UI into D3D11 VRAM texture at ~50fps.
                    #[cfg(target_os = "windows")]
                    {
                        if let Some(cap) = win_capturer.as_mut() {
                            if let Some(tex_ptr) = cap.capture_to_d3d11_texture() {
                                let _ = bridge.vr_submit_d3d11(tex_ptr);
                            }
                        }
                    }

                    std::thread::sleep(Duration::from_millis(18));
                }

                bridge.vr_stop();
                visible_flag.store(false, Ordering::Relaxed);
                let _ = app.emit("xjb://vr-visibility", json!({ "visible": false }));
            })
            .map_err(|e| e.to_string())?;

        Ok(())
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
}

#[cfg(target_os = "windows")]
struct WinD3d11WindowCapturer {
    hwnd: windows::Win32::Foundation::HWND,
    width: u32,
    height: u32,
    mem_dc: windows::Win32::Graphics::Gdi::HDC,
    dib: windows::Win32::Graphics::Gdi::HBITMAP,
    dib_bits: *mut u8,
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
        use windows::Win32::Foundation::{COLORREF, HWND};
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
            CreateCompatibleDC, CreateDIBSection, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
            BI_RGB, DIB_RGB_COLORS,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
            GWL_EXSTYLE, LWA_ALPHA, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER, WS_EX_LAYERED,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
        };

        let win = app.get_webview_window("main")?;
        let handle = win.window_handle().ok()?;
        let hwnd = match handle.as_raw() {
            RawWindowHandle::Win32(h) => HWND(h.hwnd.get() as *mut core::ffi::c_void),
            _ => return None,
        };

        unsafe {
            if cloak_desktop_window {
                // Keep DirectComposition / WebView2 rendering active while making the desktop surface
                // click-through, hidden from Alt-Tab/Taskbar, non-activating, and visually transparent.
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let new_ex = ex
                    | (WS_EX_LAYERED.0 as isize)
                    | (WS_EX_TRANSPARENT.0 as isize)
                    | (WS_EX_TOOLWINDOW.0 as isize)
                    | (WS_EX_NOACTIVATE.0 as isize);
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 2, LWA_ALPHA);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    OVERLAY_WIDTH as i32,
                    OVERLAY_HEIGHT as i32,
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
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
            let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
            if bits.is_null() {
                return None;
            }
            let _ = SelectObject(mem_dc, dib);

            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let feature_levels = [D3D_FEATURE_LEVEL_11_0];

            D3D11CreateDevice(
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
            .ok()?;

            let device = device?;
            let d3d_context = context?;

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
            device.CreateTexture2D(&desc, None, Some(&mut tex)).ok()?;
            let d3d_texture = tex?;
            let _ = &device.as_raw();

            Some(Self {
                hwnd,
                width,
                height,
                mem_dc,
                dib,
                dib_bits: bits as *mut u8,
                d3d_context,
                d3d_texture,
            })
        }
    }

    fn capture_to_d3d11_texture(&mut self) -> Option<*mut core::ffi::c_void> {
        use windows::core::Interface;
        use windows::Win32::Graphics::Direct3D11::ID3D11Resource;
        use windows::Win32::Graphics::Gdi::StretchBlt;
        use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC, SRCCOPY};
        use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
        use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
        use windows::Win32::Foundation::RECT;

        const PW_RENDERFULLCONTENT: u32 = 0x00000002;

        unsafe {
            let mut rc = RECT::default();
            let _ = GetClientRect(self.hwnd, &mut rc);
            let src_w = (rc.right - rc.left).max(1);
            let src_h = (rc.bottom - rc.top).max(1);

            let ok = if src_w == self.width as i32 && src_h == self.height as i32 {
                PrintWindow(self.hwnd, self.mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool()
            } else {
                // Scale cleanly if desktop window was resized by user
                let win_dc = GetDC(self.hwnd);
                if win_dc.is_invalid() {
                    false
                } else {
                    let _ = PrintWindow(
                        self.hwnd,
                        self.mem_dc,
                        PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT),
                    );
                    let res = StretchBlt(
                        self.mem_dc,
                        0,
                        0,
                        self.width as i32,
                        self.height as i32,
                        win_dc,
                        0,
                        0,
                        src_w,
                        src_h,
                        SRCCOPY,
                    )
                    .as_bool();
                    ReleaseDC(self.hwnd, win_dc);
                    res
                }
            };

            if !ok {
                return None;
            }

            // Ensure opaque alpha across BGRA words (autovectorized SIMD ~0.07 ms for 1440x900)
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
        use windows::Win32::Graphics::Gdi::{DeleteDC, DeleteObject};
        unsafe {
            let _ = DeleteObject(self.dib);
            let _ = DeleteDC(self.mem_dc);
        }
    }
}
