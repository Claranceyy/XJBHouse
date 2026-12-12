use libloading::Library;
#[path = "wired_trace.rs"]
mod wired_trace;
use serde_json::{json, Value};
use std::ffi::{c_char, c_int, c_uchar, c_uint, c_ulonglong, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock, TryLockError};
use std::time::{Duration, Instant};

type FnVersion = unsafe extern "C" fn() -> *const c_char;
type FnCall = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_char;
type FnFree = unsafe extern "C" fn(*mut c_char);
type FnShutdown = unsafe extern "C" fn();
type FnRequestStop = unsafe extern "C" fn();

type FnVrStart = unsafe extern "C" fn(*const c_char, *const c_char, c_int, c_int, f32) -> c_int;
type FnVrPoll = unsafe extern "C" fn() -> *mut c_char;
type FnVrSubmitD3d11 = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnVrSubmitRgba = unsafe extern "C" fn(*const c_uchar, c_uint, c_uint) -> c_int;
type FnVrShowKeyboard =
    unsafe extern "C" fn(*const c_char, *const c_char, c_ulonglong) -> c_int;
type FnVrNotify = unsafe extern "C" fn(*const c_char, c_int) -> c_int;
type FnVrStop = unsafe extern "C" fn();

#[derive(Debug, Clone)]
pub struct BridgeError {
    pub message: String,
    pub access_denied: bool,
}

impl std::fmt::Display for BridgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UsbLockMode {
    None,
    Shared,
    Exclusive,
}

pub const DEVICE_MISMATCH_PREFIX: &str = "XJB_DEVICE_MISMATCH::";

fn parse_bridge_reply(text: &str) -> Result<Value, BridgeError> {
    let parsed: Value = serde_json::from_str(text).map_err(|e| BridgeError {
        message: e.to_string(),
        access_denied: false,
    })?;
    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(parsed.get("data").cloned().unwrap_or_else(|| json!({})));
    }
    let msg = parsed
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("底层操作失败")
        .to_string();
    if parsed.get("errorCode").and_then(Value::as_str) == Some("DEVICE_MODEL_MISMATCH") {
        if let Some(mismatch) = parsed.get("mismatch").and_then(Value::as_object) {
            let payload = json!({
                "message": msg,
                "target": mismatch.get("target").and_then(Value::as_str).unwrap_or(""),
                "expectedModel": mismatch.get("expectedModel").and_then(Value::as_str).unwrap_or(""),
                "actualModel": mismatch.get("actualModel").and_then(Value::as_str).unwrap_or(""),
                "reason": mismatch.get("reason").and_then(Value::as_str).unwrap_or(""),
            });
            return Err(BridgeError {
                message: format!("{}{}", DEVICE_MISMATCH_PREFIX, payload),
                access_denied: false,
            });
        }
    }
    let denied = parsed
        .get("accessDenied")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || msg.to_ascii_lowercase().contains("access denied");
    Err(BridgeError {
        message: msg,
        access_denied: denied,
    })
}

fn usb_lock_mode(method: &str) -> UsbLockMode {
    if method.starts_with("firmware.")
        || method.starts_with("devicetype.")
        || method == "dongles.update_radio"
        || method == "dongles.update_repeater_ota"
        || method == "dongles.enter_bootloader"
    {
        UsbLockMode::Exclusive
    } else if method.starts_with("dongles.") {
        UsbLockMode::Shared
    } else {
        UsbLockMode::None
    }
}

// The C++ worker does not exist yet while the bridge selects devices and drains
// USB handles. Cover this interval without blocking status reads on usb_rwlock.
#[derive(Default)]
struct FirmwareDispatch {
    submitting: RwLock<()>,
    needs_confirmation: AtomicBool,
}

pub(crate) fn starts_hardware_job(method: &str) -> bool {
    method.starts_with("firmware.flash_")
        || matches!(method, "firmware.exit_wired_bootloader" | "devicetype.convert"
            | "dongles.update_radio" | "dongles.update_repeater_ota" | "dongles.enter_bootloader")
}

struct LoadedBridge {
    _lib: Option<Library>,
    fn_version: FnVersion,
    fn_call: FnCall,
    fn_free: FnFree,
    fn_shutdown: FnShutdown,
    fn_request_stop: Option<FnRequestStop>,
    fn_vr_start: Option<FnVrStart>,
    fn_vr_poll: Option<FnVrPoll>,
    fn_vr_submit_d3d11: Option<FnVrSubmitD3d11>,
    fn_vr_submit_rgba: Option<FnVrSubmitRgba>,
    fn_vr_show_keyboard: Option<FnVrShowKeyboard>,
    fn_vr_notify: Option<FnVrNotify>,
    fn_vr_stop: Option<FnVrStop>,
    usb_rwlock: RwLock<()>,
    firmware: FirmwareDispatch,
    in_flight: AtomicUsize,
    shutting_down: AtomicBool,
    shutdown_called: AtomicBool,
}

struct InFlightGuard<'a>(&'a LoadedBridge);

impl<'a> InFlightGuard<'a> {
    fn enter(b: &'a LoadedBridge) -> Option<Self> {
        b.in_flight.fetch_add(1, Ordering::SeqCst);
        if b.shutting_down.load(Ordering::SeqCst) {
            b.in_flight.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self(b))
    }
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}

impl LoadedBridge {
    fn shutdown_once(&self) {
        if self.shutdown_called.load(Ordering::Acquire) {
            return;
        }
        let first_signal = !self.shutting_down.swap(true, Ordering::SeqCst);
        if first_signal {
            if let Some(req_stop) = self.fn_request_stop {
                unsafe { req_stop() };
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        let _usb_guard = loop {
            match self.usb_rwlock.try_write() {
                Ok(g) => break Some(g),
                Err(TryLockError::Poisoned(e)) => break Some(e.into_inner()),
                Err(TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        };
        while self.in_flight.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let safe_to_shutdown = _usb_guard.is_some() && self.in_flight.load(Ordering::SeqCst) == 0;
        if !self.shutdown_called.swap(true, Ordering::SeqCst) && safe_to_shutdown {
            unsafe { (self.fn_shutdown)() };
        }
    }
}

impl Drop for LoadedBridge {
    fn drop(&mut self) {
        if !self.shutdown_called.load(Ordering::Acquire) {
            self.shutdown_once();
        }
        if self.in_flight.load(Ordering::SeqCst) > 0 {
            if let Some(lib) = self._lib.take() {
                std::mem::forget(lib);
            }
        }
    }
}

unsafe impl Send for LoadedBridge {}
unsafe impl Sync for LoadedBridge {}

#[derive(Clone)]
pub struct NativeBridge {
    inner: Option<Arc<LoadedBridge>>,
    loaded_path: Option<PathBuf>,
}

impl NativeBridge {
    pub fn load_default() -> Self {
        for path in Self::candidate_paths() {
            if !path.is_file() {
                continue;
            }
            if let Ok(loaded) = unsafe { Self::try_load(&path) } {
                return Self {
                    inner: Some(Arc::new(loaded)),
                    loaded_path: Some(path),
                };
            }
        }
        Self {
            inner: None,
            loaded_path: None,
        }
    }

    fn lib_filename() -> &'static str {
        #[cfg(target_os = "windows")]
        {
            "xjbhouse_bridge.dll"
        }
        #[cfg(not(target_os = "windows"))]
        {
            "libxjbhouse_bridge.so"
        }
    }

    fn candidate_paths() -> Vec<PathBuf> {
        let name = Self::lib_filename();
        let mut out = Vec::new();
        #[cfg(debug_assertions)]
        if let Ok(env_path) = std::env::var("XJBHOUSE_BRIDGE_PATH") {
            if !env_path.is_empty() {
                out.push(PathBuf::from(env_path));
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                out.push(dir.join(name));
                out.push(dir.join("package").join(name));
                out.push(dir.join("apps").join(name));
                #[cfg(debug_assertions)]
                if let Some(parent) = dir.parent() {
                    out.push(parent.join(name));
                    out.push(parent.join("dist").join("xjbhouse-windows-x64").join(name));
                }
            }
        }

        out
    }

    unsafe fn try_load(path: &Path) -> Result<LoadedBridge, libloading::Error> {
        let lib = Library::new(path)?;
        let fn_version = *lib.get::<FnVersion>(b"xjb_bridge_version\0")?;
        let fn_call = *lib.get::<FnCall>(b"xjb_bridge_call\0")?;
        let fn_free = *lib.get::<FnFree>(b"xjb_bridge_free\0")?;
        let fn_shutdown = *lib.get::<FnShutdown>(b"xjb_bridge_shutdown\0")?;
        let fn_request_stop = lib
            .get::<FnRequestStop>(b"xjb_bridge_request_stop\0")
            .ok()
            .map(|s| *s);

        let fn_vr_start = lib.get::<FnVrStart>(b"xjb_vr_overlay_start\0").ok().map(|s| *s);
        let fn_vr_poll = lib.get::<FnVrPoll>(b"xjb_vr_overlay_poll\0").ok().map(|s| *s);
        let fn_vr_submit_d3d11 = lib.get::<FnVrSubmitD3d11>(b"xjb_vr_overlay_submit_d3d11\0").ok().map(|s| *s);
        let fn_vr_submit_rgba = lib.get::<FnVrSubmitRgba>(b"xjb_vr_overlay_submit_rgba\0").ok().map(|s| *s);
        let fn_vr_show_keyboard = lib.get::<FnVrShowKeyboard>(b"xjb_vr_overlay_show_keyboard\0").ok().map(|s| *s);
        let fn_vr_notify = lib.get::<FnVrNotify>(b"xjb_vr_notify\0").ok().map(|s| *s);
        let fn_vr_stop = lib.get::<FnVrStop>(b"xjb_vr_overlay_stop\0").ok().map(|s| *s);

        Ok(LoadedBridge {
            _lib: Some(lib),
            fn_version,
            fn_call,
            fn_free,
            fn_shutdown,
            fn_request_stop,
            fn_vr_start,
            fn_vr_poll,
            fn_vr_submit_d3d11,
            fn_vr_submit_rgba,
            fn_vr_show_keyboard,
            fn_vr_notify,
            fn_vr_stop,
            usb_rwlock: RwLock::new(()),
            firmware: FirmwareDispatch::default(),
            in_flight: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
        })
    }

    pub fn is_loaded(&self) -> bool {
        self.inner.is_some()
    }

    pub fn loaded_path(&self) -> Option<String> {
        self.loaded_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
    }

    pub fn version(&self) -> String {
        let Some(b) = &self.inner else {
            return env!("CARGO_PKG_VERSION").to_string();
        };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return env!("CARGO_PKG_VERSION").to_string();
        };
        unsafe {
            let ptr = (b.fn_version)();
            if ptr.is_null() {
                env!("CARGO_PKG_VERSION").to_string()
            } else {
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        }
    }

    pub fn call_checked(&self, method: &str, params: &Value) -> Result<Value, BridgeError> {
        // A partial update can fall back to an older DLL in package/ or apps/.
        // Ask the loaded binary itself before stopping hosts or submitting a write.
        #[cfg(windows)]
        if self.inner.is_some() && (starts_hardware_job(method) || matches!(method, "runtimes.close" | "installer.prepare_update")) {
            let capabilities = self.call_inner("bridge.capabilities", &json!({}));
            if !matches!(capabilities, Ok(ref c) if c["flashInterlock"].as_u64() == Some(1)) {
                return Err(BridgeError {
                    message: "无法确认能否防止 SteamVR 与 XJBHouse 同时刷写设备，操作已取消。请完整解压同一版本的 XJBHouse 安装包，避免混用不同版本的文件。".into(),
                    access_denied: false,
                });
            }
        }
        let _submission = if starts_hardware_job(method) {
            if let Some(b) = &self.inner {
                let guard = match b.firmware.submitting.try_write() {
                    Ok(g) => g,
                    Err(TryLockError::Poisoned(e)) => e.into_inner(),
                    Err(TryLockError::WouldBlock) => return Err(BridgeError {
                        message: "正在核对硬件任务，请稍后再试".to_string(),
                        access_denied: false,
                    }),
                };
                b.firmware.needs_confirmation.store(true, Ordering::Release);
                Some(guard)
            } else {
                None
            }
        } else {
            None
        };
        let ticket = crate::diagnostics::bridge_begin(method, params);
        let bridge = self.loaded_path.as_deref();
        wired_trace::observe(method, params, None, bridge);
        let result = self.call_inner(method, params);
        let observed = result.as_ref().map_err(|error| error.message.as_str());
        wired_trace::observe(method, params, Some(observed), bridge);
        crate::diagnostics::bridge_end(method, ticket, &result);
        result
    }

    fn call_inner(&self, method: &str, params: &Value) -> Result<Value, BridgeError> {
        let Some(b) = &self.inner else {
            return Err(BridgeError {
                message: format!("未找到 {}，请完整解压发行包后运行", Self::lib_filename()),
                access_denied: false,
            });
        };
        if b.shutting_down.load(Ordering::Acquire) {
            return Err(BridgeError {
                message: "底层桥接正在关闭".to_string(),
                access_denied: false,
            });
        }
        let c_method = CString::new(method).map_err(|e| BridgeError {
            message: e.to_string(),
            access_denied: false,
        })?;
        let params_text = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string());
        let c_params = CString::new(params_text).map_err(|e| BridgeError {
            message: e.to_string(),
            access_denied: false,
        })?;

        let text = {
            let _usb_read;
            let _usb_write;
            match usb_lock_mode(method) {
                UsbLockMode::Shared => {
                    _usb_read = Some(b.usb_rwlock.read().unwrap_or_else(|e| e.into_inner()));
                    _usb_write = None;
                }
                UsbLockMode::Exclusive if method == "firmware.scan_usb" => {
                    match b.usb_rwlock.try_write() {
                        Ok(g) => {
                            _usb_read = None;
                            _usb_write = Some(g);
                        }
                        Err(TryLockError::Poisoned(e)) => {
                            _usb_read = None;
                            _usb_write = Some(e.into_inner());
                        }
                        Err(TryLockError::WouldBlock) => {
                            return Ok(json!({ "busy": true }));
                        }
                    }
                }
                UsbLockMode::Exclusive => {
                    _usb_read = None;
                    _usb_write = Some(b.usb_rwlock.write().unwrap_or_else(|e| e.into_inner()));
                }
                UsbLockMode::None => {
                    _usb_read = None;
                    _usb_write = None;
                }
            }

            let Some(_in_flight) = InFlightGuard::enter(b) else {
                return Err(BridgeError {
                    message: "底层桥接正在关闭".to_string(),
                    access_denied: false,
                });
            };

            let raw_reply = unsafe { (b.fn_call)(c_method.as_ptr(), c_params.as_ptr()) };
            if raw_reply.is_null() {
                return Err(BridgeError {
                    message: "底层桥接调用返回空指针".to_string(),
                    access_denied: false,
                });
            }
            let text = unsafe { CStr::from_ptr(raw_reply).to_string_lossy().into_owned() };
            unsafe { (b.fn_free)(raw_reply) };
            text
        };

        parse_bridge_reply(&text)
    }

    pub fn is_job_running(&self) -> bool {
        let Some(b) = &self.inner else { return false };
        if b.shutting_down.load(Ordering::Acquire) {
            return false;
        }
        let _check = match b.firmware.submitting.try_read() {
            Ok(g) => g,
            Err(TryLockError::Poisoned(e)) => e.into_inner(),
            Err(TryLockError::WouldBlock) => return true,
        };
        let observed = self.call_checked("job.status", &json!({}))
            .ok()
            .and_then(|data| data.get("running").and_then(Value::as_bool));
        if let Some(running) = observed {
            b.firmware.needs_confirmation.store(running, Ordering::Release);
            running
        } else {
            // A broken status reply is not an acknowledgement that writing stopped.
            b.firmware.needs_confirmation.load(Ordering::Acquire)
        }
    }

    pub fn call(&self, method: &str, params: &Value) -> Result<Value, String> {
        self.call_checked(method, params).map_err(|e| e.message)
    }

    pub fn vr_start(&self, key: &str, name: &str, width: i32, height: i32, width_meters: f32) -> bool {
        let Some(b) = &self.inner else { return false };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return false;
        };
        let Some(f) = b.fn_vr_start else { return false };
        let Ok(ck) = CString::new(key) else { return false };
        let Ok(cn) = CString::new(name) else { return false };
        unsafe { f(ck.as_ptr(), cn.as_ptr(), width, height, width_meters) != 0 }
    }

    pub fn vr_poll(&self) -> Value {
        let Some(b) = &self.inner else {
            return json!({"active": false, "visible": false, "quit": false, "events": []});
        };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return json!({"active": false, "visible": false, "quit": false, "events": []});
        };
        let Some(f) = b.fn_vr_poll else {
            return json!({"active": false, "visible": false, "quit": false, "events": []});
        };
        let raw = unsafe { f() };
        if raw.is_null() {
            return json!({"active": false, "visible": false, "quit": false, "events": []});
        }
        let s = unsafe { CStr::from_ptr(raw).to_string_lossy().into_owned() };
        unsafe { (b.fn_free)(raw) };
        serde_json::from_str(&s)
            .unwrap_or_else(|_| json!({"active": false, "visible": false, "quit": false, "events": []}))
    }

    pub fn vr_submit_d3d11(&self, d3d11_tex: *mut c_void) -> bool {
        let Some(b) = &self.inner else { return false };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return false;
        };
        let Some(f) = b.fn_vr_submit_d3d11 else { return false };
        unsafe { f(d3d11_tex) != 0 }
    }

    #[allow(dead_code)]
    pub fn vr_submit_rgba(&self, rgba: &[u8], width: u32, height: u32) -> bool {
        let Some(b) = &self.inner else { return false };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return false;
        };
        let Some(f) = b.fn_vr_submit_rgba else { return false };
        let Some(required) = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
        else {
            return false;
        };
        if required == 0 || rgba.len() < required {
            return false;
        }
        unsafe { f(rgba.as_ptr(), width, height) != 0 }
    }

    pub fn vr_show_keyboard(&self, desc: &str, existing: &str, user_value: u64) -> bool {
        let Some(b) = &self.inner else { return false };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return false;
        };
        let Some(f) = b.fn_vr_show_keyboard else { return false };
        let Ok(cd) = CString::new(desc) else { return false };
        let Ok(ce) = CString::new(existing) else { return false };
        unsafe { f(cd.as_ptr(), ce.as_ptr(), user_value) != 0 }
    }

    pub fn vr_notify(&self, text: &str, persistent: bool) -> bool {
        let Some(b) = &self.inner else { return false };
        let Some(_in_flight) = InFlightGuard::enter(b) else {
            return false;
        };
        let Some(f) = b.fn_vr_notify else { return false };
        let Ok(ct) = CString::new(text) else { return false };
        unsafe { f(ct.as_ptr(), if persistent { 1 } else { 0 }) != 0 }
    }

    pub fn vr_stop(&self) {
        if let Some(b) = &self.inner {
            let Some(_in_flight) = InFlightGuard::enter(b) else {
                return;
            };
            if let Some(f) = b.fn_vr_stop {
                unsafe { f() };
            }
        }
    }

    pub fn shutdown(&self) {
        if let Some(b) = &self.inner {
            b.shutdown_once();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unloaded_bridge_returns_clean_error() {
        let bridge = NativeBridge {
            inner: None,
            loaded_path: None,
        };
        assert!(!bridge.is_loaded());
        let err = bridge.call_checked("installer.status", &json!({})).unwrap_err();
        assert!(!err.access_denied);
    }

    #[test]
    fn usb_lock_mode_classifies_methods() {
        assert_eq!(usb_lock_mode("firmware.scan_all"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("firmware.scan_usb"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("firmware.flash_dongle"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("firmware.flash_ota_batch"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("devicetype.scan"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("dongles.update_radio"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("dongles.update_repeater_ota"), UsbLockMode::Exclusive);
        assert_eq!(usb_lock_mode("dongles.snapshot"), UsbLockMode::Shared);
        assert_eq!(usb_lock_mode("dongles.scan_rf"), UsbLockMode::Shared);
        assert_eq!(usb_lock_mode("dongles.identify"), UsbLockMode::Shared);
        assert_eq!(usb_lock_mode("job.status"), UsbLockMode::None);
        assert_eq!(usb_lock_mode("installer.status"), UsbLockMode::None);
        assert_eq!(usb_lock_mode("runtimes.list"), UsbLockMode::None);
        assert_eq!(usb_lock_mode("ble.scan"), UsbLockMode::None);
        assert_eq!(usb_lock_mode("spacecalib.status"), UsbLockMode::None);
        assert_eq!(usb_lock_mode("facetracking.status"), UsbLockMode::None);
    }

    #[test]
    fn firmware_scan_usb_returns_busy_immediately_when_usb_lock_is_held() {
        static CALL_COUNT: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C" fn mock_version() -> *const c_char {
            b"1.3.5\0".as_ptr() as *const c_char
        }
        unsafe extern "C" fn mock_call(method: *const c_char, _params: *const c_char) -> *mut c_char {
            CALL_COUNT.fetch_add(1, Ordering::SeqCst);
            let m = CStr::from_ptr(method).to_string_lossy();
            let reply = if m == "firmware.scan_usb" {
                r#"{"ok":true,"data":{"busy":false,"boards":[]}}"#
            } else {
                r#"{"ok":true,"data":{}}"#
            };
            CString::new(reply).unwrap().into_raw()
        }
        unsafe extern "C" fn mock_free(ptr: *mut c_char) {
            if !ptr.is_null() {
                drop(CString::from_raw(ptr));
            }
        }
        unsafe extern "C" fn mock_shutdown() {}

        let loaded = Arc::new(LoadedBridge {
            _lib: None,
            fn_version: mock_version,
            fn_call: mock_call,
            fn_free: mock_free,
            fn_shutdown: mock_shutdown,
            fn_request_stop: None,
            fn_vr_start: None,
            fn_vr_poll: None,
            fn_vr_submit_d3d11: None,
            fn_vr_submit_rgba: None,
            fn_vr_show_keyboard: None,
            fn_vr_notify: None,
            fn_vr_stop: None,
            usb_rwlock: RwLock::new(()),
            firmware: FirmwareDispatch::default(),
            in_flight: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
        });
        let bridge = NativeBridge {
            inner: Some(loaded.clone()),
            loaded_path: None,
        };

        CALL_COUNT.store(0, Ordering::SeqCst);
        {
            // Simulate an in-flight Shared reader (e.g. dongles.scan_rf / dongles.identify).
            let _read_guard = loaded.usb_rwlock.read().unwrap();
            let res = bridge.call_checked("firmware.scan_usb", &json!({})).unwrap();
            assert_eq!(res["busy"], true);
            assert_eq!(CALL_COUNT.load(Ordering::SeqCst), 0);
        }

        // Once the Shared reader releases the lock, firmware.scan_usb proceeds normally.
        let res = bridge.call_checked("firmware.scan_usb", &json!({})).unwrap();
        assert_eq!(res["busy"], false);
        assert_eq!(CALL_COUNT.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn is_job_running_shutdown_once_and_rgba_overflow_guard() {
        static SHUTDOWN_COUNT: AtomicUsize = AtomicUsize::new(0);
        static LEGACY: AtomicBool = AtomicBool::new(false);
        static SUBMITTED: AtomicUsize = AtomicUsize::new(0);
        static JOB_ACTIVE: AtomicBool = AtomicBool::new(true);
        static UNAVAILABLE: AtomicBool = AtomicBool::new(false);

        unsafe extern "C" fn mock_version() -> *const c_char {
            b"1.3.5\0".as_ptr() as *const c_char
        }
        unsafe extern "C" fn mock_call(method: *const c_char, _params: *const c_char) -> *mut c_char {
            let m = CStr::from_ptr(method).to_string_lossy();
            let reply = if m == "bridge.capabilities" {
                if LEGACY.load(Ordering::SeqCst) {
                    r#"{"ok":false,"error":"unknown method"}"#
                } else {
                    r#"{"ok":true,"data":{"flashInterlock":1}}"#
                }
            } else if m == "job.status" {
                if UNAVAILABLE.load(Ordering::SeqCst) {
                    r#"{"ok":false,"error":"offline"}"#
                } else if JOB_ACTIVE.load(Ordering::SeqCst) {
                    r#"{"ok":true,"data":{"running":true,"finished":false}}"#
                } else {
                    r#"{"ok":true,"data":{"running":false,"finished":true}}"#
                }
            } else {
                SUBMITTED.fetch_add(1, Ordering::SeqCst);
                r#"{"ok":true,"data":{}}"#
            };
            CString::new(reply).unwrap().into_raw()
        }
        unsafe extern "C" fn mock_free(ptr: *mut c_char) {
            if !ptr.is_null() {
                drop(CString::from_raw(ptr));
            }
        }
        unsafe extern "C" fn mock_shutdown() {
            SHUTDOWN_COUNT.fetch_add(1, Ordering::SeqCst);
        }
        unsafe extern "C" fn mock_vr_submit_rgba(
            _rgba: *const c_uchar,
            _w: c_uint,
            _h: c_uint,
        ) -> c_int {
            1
        }

        SHUTDOWN_COUNT.store(0, Ordering::SeqCst);
        JOB_ACTIVE.store(true, Ordering::SeqCst);

        let loaded = Arc::new(LoadedBridge {
            _lib: None,
            fn_version: mock_version,
            fn_call: mock_call,
            fn_free: mock_free,
            fn_shutdown: mock_shutdown,
            fn_request_stop: None,
            fn_vr_start: None,
            fn_vr_poll: None,
            fn_vr_submit_d3d11: None,
            fn_vr_submit_rgba: Some(mock_vr_submit_rgba),
            fn_vr_show_keyboard: None,
            fn_vr_notify: None,
            fn_vr_stop: None,
            usb_rwlock: RwLock::new(()),
            firmware: FirmwareDispatch::default(),
            in_flight: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
        });
        let bridge = NativeBridge {
            inner: Some(loaded.clone()),
            loaded_path: None,
        };

        // is_job_running must stay lock-free even when usb_rwlock is exclusively locked.
        {
            let _write_guard = loaded.usb_rwlock.write().unwrap();
            assert!(bridge.is_job_running());
            JOB_ACTIVE.store(false, Ordering::SeqCst);
            assert!(!bridge.is_job_running());
        }

        {
            let _submitting = loaded.firmware.submitting.write().unwrap();
            assert!(bridge.is_job_running());
            for method in ["devicetype.convert", "dongles.update_radio", "firmware.flash_wired",
                           "firmware.exit_wired_bootloader", "dongles.update_repeater_ota",
                           "firmware.flash_ota_batch"] {
                assert!(bridge.call_checked(method, &json!({})).is_err());
            }
        }
        #[cfg(windows)]
        {
            LEGACY.store(true, Ordering::SeqCst);
            for method in ["runtimes.close", "installer.prepare_update", "dongles.enter_bootloader", "devicetype.convert",
                           "firmware.flash_ota_batch", "firmware.flash_wired", "dongles.update_radio"] {
                let error = bridge.call_checked(method, &json!({})).unwrap_err();
                assert!(error.message.contains("同时刷写设备") && error.message.contains("操作已取消"));
            }
            assert_eq!(SUBMITTED.load(Ordering::SeqCst), 0);
            assert!(!bridge.is_job_running());
            LEGACY.store(false, Ordering::SeqCst);
        }
        bridge.call_checked("firmware.flash_ota_batch", &json!({})).unwrap();
        assert_eq!(SUBMITTED.load(Ordering::SeqCst), 1);
        UNAVAILABLE.store(true, Ordering::SeqCst);
        assert!(bridge.is_job_running());
        UNAVAILABLE.store(false, Ordering::SeqCst);
        assert!(!bridge.is_job_running());

        // vr_submit_rgba guards multiplication overflow and zero dimensions.
        assert!(!bridge.vr_submit_rgba(&[0_u8; 16], u32::MAX, u32::MAX));
        assert!(!bridge.vr_submit_rgba(&[0_u8; 16], 0, 10));
        assert!(bridge.vr_submit_rgba(&[0_u8; 16], 2, 2));

        // Explicit shutdown rejects subsequent calls and executes fn_shutdown once even on Drop.
        bridge.shutdown();
        bridge.shutdown();
        assert_eq!(SHUTDOWN_COUNT.load(Ordering::SeqCst), 1);
        assert!(bridge.call_checked("job.status", &json!({})).is_err());
        assert!(!bridge.is_job_running());
        assert!(!bridge.vr_submit_rgba(&[0_u8; 16], 2, 2));

        drop(bridge);
        drop(loaded);
        assert_eq!(SHUTDOWN_COUNT.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn drop_invokes_shutdown_if_not_called_explicitly() {
        static DROP_SHUTDOWN_COUNT: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C" fn mock_version() -> *const c_char {
            b"1.3.5\0".as_ptr() as *const c_char
        }
        unsafe extern "C" fn mock_call(_m: *const c_char, _p: *const c_char) -> *mut c_char {
            CString::new(r#"{"ok":true,"data":{}}"#).unwrap().into_raw()
        }
        unsafe extern "C" fn mock_free(ptr: *mut c_char) {
            if !ptr.is_null() {
                drop(CString::from_raw(ptr));
            }
        }
        unsafe extern "C" fn mock_shutdown() {
            DROP_SHUTDOWN_COUNT.fetch_add(1, Ordering::SeqCst);
        }

        DROP_SHUTDOWN_COUNT.store(0, Ordering::SeqCst);
        {
            let _bridge = NativeBridge {
                inner: Some(Arc::new(LoadedBridge {
                    _lib: None,
                    fn_version: mock_version,
                    fn_call: mock_call,
                    fn_free: mock_free,
                    fn_shutdown: mock_shutdown,
                    fn_request_stop: None,
                    fn_vr_start: None,
                    fn_vr_poll: None,
                    fn_vr_submit_d3d11: None,
                    fn_vr_submit_rgba: None,
                    fn_vr_show_keyboard: None,
                    fn_vr_notify: None,
                    fn_vr_stop: None,
                    usb_rwlock: RwLock::new(()),
                    firmware: FirmwareDispatch::default(),
                    in_flight: AtomicUsize::new(0),
                    shutting_down: AtomicBool::new(false),
                    shutdown_called: AtomicBool::new(false),
                })),
                loaded_path: None,
            };
        }
        assert_eq!(DROP_SHUTDOWN_COUNT.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn shutdown_signals_request_stop_and_waits_for_in_flight_ffi() {
        static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
        static CALL_ENTERED: AtomicBool = AtomicBool::new(false);
        static CALL_EXITED: AtomicBool = AtomicBool::new(false);
        static SHUTDOWN_SAW_CALL_EXITED: AtomicBool = AtomicBool::new(false);
        static SHUTDOWN_COUNT: AtomicUsize = AtomicUsize::new(0);

        unsafe extern "C" fn mock_version() -> *const c_char {
            b"1.3.5\0".as_ptr() as *const c_char
        }
        unsafe extern "C" fn mock_request_stop() {
            STOP_REQUESTED.store(true, Ordering::SeqCst);
        }
        unsafe extern "C" fn mock_call(method: *const c_char, _p: *const c_char) -> *mut c_char {
            let m = CStr::from_ptr(method).to_string_lossy();
            if m == "dongles.scan_rf" {
                CALL_ENTERED.store(true, Ordering::SeqCst);
                while !STOP_REQUESTED.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(20));
                CALL_EXITED.store(true, Ordering::SeqCst);
            }
            CString::new(r#"{"ok":true,"data":{}}"#).unwrap().into_raw()
        }
        unsafe extern "C" fn mock_free(ptr: *mut c_char) {
            if !ptr.is_null() {
                drop(CString::from_raw(ptr));
            }
        }
        unsafe extern "C" fn mock_shutdown() {
            SHUTDOWN_SAW_CALL_EXITED.store(CALL_EXITED.load(Ordering::SeqCst), Ordering::SeqCst);
            SHUTDOWN_COUNT.fetch_add(1, Ordering::SeqCst);
        }

        STOP_REQUESTED.store(false, Ordering::SeqCst);
        CALL_ENTERED.store(false, Ordering::SeqCst);
        CALL_EXITED.store(false, Ordering::SeqCst);
        SHUTDOWN_SAW_CALL_EXITED.store(false, Ordering::SeqCst);
        SHUTDOWN_COUNT.store(0, Ordering::SeqCst);

        let loaded = Arc::new(LoadedBridge {
            _lib: None,
            fn_version: mock_version,
            fn_call: mock_call,
            fn_free: mock_free,
            fn_shutdown: mock_shutdown,
            fn_request_stop: Some(mock_request_stop),
            fn_vr_start: None,
            fn_vr_poll: None,
            fn_vr_submit_d3d11: None,
            fn_vr_submit_rgba: None,
            fn_vr_show_keyboard: None,
            fn_vr_notify: None,
            fn_vr_stop: None,
            usb_rwlock: RwLock::new(()),
            firmware: FirmwareDispatch::default(),
            in_flight: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
        });
        let bridge = NativeBridge {
            inner: Some(loaded.clone()),
            loaded_path: None,
        };

        let worker_bridge = bridge.clone();
        let handle = std::thread::spawn(move || {
            let _ = worker_bridge.call_checked("dongles.scan_rf", &json!({}));
        });

        while !CALL_ENTERED.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }

        let start = Instant::now();
        bridge.shutdown();
        let elapsed = start.elapsed();
        handle.join().unwrap();

        assert!(STOP_REQUESTED.load(Ordering::SeqCst));
        assert!(SHUTDOWN_SAW_CALL_EXITED.load(Ordering::SeqCst));
        assert_eq!(SHUTDOWN_COUNT.load(Ordering::SeqCst), 1);
        assert_eq!(loaded.in_flight.load(Ordering::SeqCst), 0);
        assert!(elapsed < Duration::from_secs(2));
    }

    #[test]
    fn shutdown_waits_for_non_usb_in_flight_ffi_without_usb_lock() {
        static NON_USB_ENTERED: AtomicBool = AtomicBool::new(false);
        static NON_USB_FINISHED: AtomicBool = AtomicBool::new(false);
        static SHUTDOWN_SAW_FINISHED: AtomicBool = AtomicBool::new(false);

        unsafe extern "C" fn mock_version() -> *const c_char {
            b"1.3.5\0".as_ptr() as *const c_char
        }
        unsafe extern "C" fn mock_call(_m: *const c_char, _p: *const c_char) -> *mut c_char {
            NON_USB_ENTERED.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(60));
            NON_USB_FINISHED.store(true, Ordering::SeqCst);
            CString::new(r#"{"ok":true,"data":{}}"#).unwrap().into_raw()
        }
        unsafe extern "C" fn mock_free(ptr: *mut c_char) {
            if !ptr.is_null() {
                drop(CString::from_raw(ptr));
            }
        }
        unsafe extern "C" fn mock_shutdown() {
            SHUTDOWN_SAW_FINISHED.store(NON_USB_FINISHED.load(Ordering::SeqCst), Ordering::SeqCst);
        }

        NON_USB_ENTERED.store(false, Ordering::SeqCst);
        NON_USB_FINISHED.store(false, Ordering::SeqCst);
        SHUTDOWN_SAW_FINISHED.store(false, Ordering::SeqCst);

        let loaded = Arc::new(LoadedBridge {
            _lib: None,
            fn_version: mock_version,
            fn_call: mock_call,
            fn_free: mock_free,
            fn_shutdown: mock_shutdown,
            fn_request_stop: None,
            fn_vr_start: None,
            fn_vr_poll: None,
            fn_vr_submit_d3d11: None,
            fn_vr_submit_rgba: None,
            fn_vr_show_keyboard: None,
            fn_vr_notify: None,
            fn_vr_stop: None,
            usb_rwlock: RwLock::new(()),
            firmware: FirmwareDispatch::default(),
            in_flight: AtomicUsize::new(0),
            shutting_down: AtomicBool::new(false),
            shutdown_called: AtomicBool::new(false),
        });
        let bridge = NativeBridge {
            inner: Some(loaded.clone()),
            loaded_path: None,
        };

        let worker_bridge = bridge.clone();
        let handle = std::thread::spawn(move || {
            let _ = worker_bridge.call_checked("ble.scan", &json!({}));
        });

        while !NON_USB_ENTERED.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }

        bridge.shutdown();
        handle.join().unwrap();

        assert!(SHUTDOWN_SAW_FINISHED.load(Ordering::SeqCst));
        assert_eq!(loaded.in_flight.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn parse_bridge_reply_preserves_device_mismatch_payload() {
        let raw = json!({
            "ok": false,
            "error": "设备型号校验未通过，已拒绝写入：板型不匹配。请刷新设备列表后重试。",
            "errorCode": "DEVICE_MODEL_MISMATCH",
            "mismatch": {
                "target": "E:\\",
                "expectedModel": "Holyiot 21017 (nrf52840 · Nordic DFU)",
                "actualModel": "ProMicro nRF52840 (UF2)",
                "reason": "当前选中的接收器型号使用 Nordic DFU 方式，与实际接入的 UF2 刷机盘不匹配。"
            },
            "accessDenied": false
        })
        .to_string();
        let err = parse_bridge_reply(&raw).unwrap_err();
        assert!(!err.access_denied);
        assert!(err.message.starts_with(DEVICE_MISMATCH_PREFIX));
        let payload: Value =
            serde_json::from_str(&err.message[DEVICE_MISMATCH_PREFIX.len()..]).unwrap();
        assert_eq!(payload["target"], "E:\\");
        assert_eq!(payload["expectedModel"], "Holyiot 21017 (nrf52840 · Nordic DFU)");
        assert_eq!(payload["actualModel"], "ProMicro nRF52840 (UF2)");

        // Standard ok & accessDenied replies remain unchanged
        let ok_data = parse_bridge_reply(&json!({"ok": true, "data": {"v": 1}}).to_string()).unwrap();
        assert_eq!(ok_data["v"], 1);
        let denied = parse_bridge_reply(
            &json!({"ok": false, "error": "拒绝访问", "accessDenied": true}).to_string(),
        )
        .unwrap_err();
        assert!(denied.access_denied);
    }
}
