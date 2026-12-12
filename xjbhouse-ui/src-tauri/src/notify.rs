use crate::{body_map, bridge::NativeBridge};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct NotifyDedupe {
    seen: Mutex<HashSet<String>>,
}

impl NotifyDedupe {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks `key` as notified in this session and returns `true` only on the first call.
    /// Empty or whitespace-only keys are never deduplicated.
    pub fn mark_if_new(&self, key: &str) -> bool {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return true;
        }
        let mut guard = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(trimmed.to_string())
    }
}

static SESSION_DEDUPE: OnceLock<NotifyDedupe> = OnceLock::new();

fn session_dedupe() -> &'static NotifyDedupe {
    SESSION_DEDUPE.get_or_init(NotifyDedupe::new)
}

fn desktop_notify_disabled_by_env() -> bool {
    std::env::var("XJBHOUSE_NO_DESKTOP_NOTIFY")
        .ok()
        .map(|v| {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true")
        })
        .unwrap_or(false)
}

pub enum Notice<'a> {
    FromUi(String, String, Option<String>),
    DriverReplaced,
    DriverOutdated,
    Update(&'a str),
    Interference { short_id: &'a str, avg_loss: f64 },
}

fn notification_language(path: &Path) -> Option<usize> {
    let settings = body_map::load(path).ok()??;
    match settings.get("locale")?.as_str()? {
        "en" => Some(0),
        "ja" => Some(1),
        "ko" => Some(2),
        _ => None,
    }
}

impl Notice<'_> {
    fn render(self, path: &Path) -> (String, String, Option<String>) {
        // Only read the shared preference for a native alert that will actually be sent.
        // A UI notification is already localized and may contain arbitrary user text.
        let column = match self {
            Self::FromUi(..) => None,
            _ => notification_language(path),
        };
        let tr = |key: &'static str| {
            static CATALOG: OnceLock<serde_json::Value> = OnceLock::new();
            column
                .and_then(|i| {
                    CATALOG
                        .get_or_init(|| {
                            serde_json::from_str(include_str!("../../src/i18n/native.json"))
                                .unwrap_or_default()
                        })
                        .get(key)?
                        .get(i)?
                        .as_str()
                })
                .filter(|text| !text.is_empty())
                .unwrap_or(key)
        };
        match self {
            Self::FromUi(title, body, vr) => (title, body, vr),
            Self::DriverReplaced => (
                tr("XJBHouse · 定位驱动需要修复").into(),
                tr("XJB 定位驱动已被替换。点击打开「驱动」页，修复后再刷写固件。").into(),
                Some(tr("XJB 定位驱动已被替换，请在电脑端「驱动」页点「修复驱动」").into()),
            ),
            Self::DriverOutdated => (
                tr("XJBHouse · 定位驱动需要更新").into(),
                tr("XJB 定位驱动需要更新。点击打开「驱动」页，更新后请重启 SteamVR。").into(),
                Some(tr("请在电脑端「驱动」页点「更新驱动」，再重启 SteamVR").into()),
            ),
            Self::Update(version) => (
                tr("发现新版本 {0}").replace("{0}", version),
                tr("点击打开「驱动」页查看更新。确认更新后，XJBHouse 会重启。").into(),
                Some(tr("XJBHouse 发现新版本 {0}，请在电脑端「驱动」页查看更新").replace("{0}", version)),
            ),
            Self::Interference { short_id, avg_loss } => {
                let loss = format!("{avg_loss:.0}");
                (
                    tr("Doorman 接收器 {0} 检测到近场射频干扰").replace("{0}", short_id),
                    tr("近场信号良好但平均丢包达 {0}%，建议远离路由器、USB 3.0 端口及无线音箱，点击查看信道分析。")
                        .replace("{0}", &loss),
                    Some(tr("Doorman 接收器 {0} 检测到近场 2.4GHz 干扰（丢包 {1}%），请远离路由器或 USB 3.0 端口")
                        .replace("{1}", &loss).replace("{0}", short_id)),
                )
            }
        }
    }
}

pub fn copy_utf16_trunc(dst: &mut [u16], text: &str) {
    dst.fill(0);
    if dst.len() <= 1 {
        return;
    }
    let max_units = dst.len() - 1;
    let mut idx = 0;
    for unit in text.encode_utf16() {
        if idx >= max_units {
            break;
        }
        dst[idx] = unit;
        idx += 1;
    }
    // Never leave a dangling UTF-16 high surrogate at the end of a truncated buffer.
    if idx > 0 && (0xD800..=0xDBFF).contains(&dst[idx - 1]) {
        dst[idx - 1] = 0;
    }
}

/// Dispatches unified SteamVR in-headset + Windows desktop notifications with session deduplication.
/// Returns `true` if at least one notification channel was dispatched.
#[allow(clippy::too_many_arguments)]
pub fn notify_user(
    app: Option<&AppHandle>,
    bridge: &NativeBridge,
    vr_running: bool,
    suppress_desktop: bool,
    notice: Notice<'_>,
    persistent_vr: bool,
    dedupe_key: Option<&str>,
    target_tab: Option<&str>,
) -> bool {
    if let Some(key) = dedupe_key {
        if !session_dedupe().mark_if_new(key) {
            return false;
        }
    }

    let desktop = !suppress_desktop && !desktop_notify_disabled_by_env();
    if !vr_running && !desktop {
        return false;
    }
    let (title, body, vr_text) = notice.render(&body_map::path());
    let mut dispatched = false;

    if vr_running {
        let text = vr_text
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{}：{}", title.trim(), body.trim()));
        if bridge.vr_notify(text.trim(), persistent_vr) {
            dispatched = true;
        }
    }

    if desktop {
        let overlay_mode = app
            .and_then(|a| {
                a.try_state::<crate::AppState>()
                    .map(|s| s.launch.overlay_mode)
            })
            .unwrap_or(true);
        let app_clone = app.cloned();
        let tab_s = target_tab.map(str::to_string);
        if std::thread::Builder::new()
            .name("xjbhouse-notify".to_string())
            .spawn(move || {
                show_desktop_notification_sync(
                    app_clone.as_ref(),
                    overlay_mode,
                    &title,
                    &body,
                    tab_s.as_deref(),
                );
            })
            .is_ok()
        {
            dispatched = true;
        }
    }

    dispatched
}

/// Synchronous desktop notification helper used by CLI `--check` mode so the process
/// remains alive while the Windows notification balloon is displayed and clickable.
pub fn notify_desktop_blocking(
    notice: Notice<'_>,
    dedupe_key: Option<&str>,
    target_tab: Option<&str>,
) -> bool {
    if let Some(key) = dedupe_key {
        if !session_dedupe().mark_if_new(key) {
            return false;
        }
    }
    if desktop_notify_disabled_by_env() {
        return false;
    }
    let (title, body, _) = notice.render(&body_map::path());
    show_desktop_notification_sync(None, true, &title, &body, target_tab)
}

pub const NOTIFY_HOST_CLASS_NAME: &str = "XJBHouseNotifyWnd";
pub const NOTIFY_HOST_WINDOW_TITLE: &str = "XJBHouseNotifyHost";

#[cfg(target_os = "windows")]
pub(crate) fn is_notify_click_event(evt: u32) -> bool {
    use windows::Win32::UI::Shell::NIN_BALLOONUSERCLICK;
    use windows::Win32::UI::WindowsAndMessaging::{WM_LBUTTONDBLCLK, WM_LBUTTONUP};

    evt == NIN_BALLOONUSERCLICK || evt == WM_LBUTTONUP || evt == WM_LBUTTONDBLCLK
}

#[cfg(target_os = "windows")]
fn show_desktop_notification_sync(
    app: Option<&AppHandle>,
    overlay_mode: bool,
    title: &str,
    body: &str,
    target_tab: Option<&str>,
) -> bool {
    use std::cell::Cell;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Once;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{
        ExtractIconExW, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP,
        NIIF_INFO, NIIF_LARGE_ICON, NIIF_USER, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW,
        GetMessageW, KillTimer, LoadIconW, PostQuitMessage, RegisterClassW, SetTimer,
        TranslateMessage, HICON, HMENU, IDI_APPLICATION, MSG, WM_DESTROY, WM_TIMER, WM_USER,
        WNDCLASSW, WS_EX_TOOLWINDOW, WS_POPUP,
    };

    const WM_TRAY_CALLBACK: u32 = WM_USER + 0x55;
    const NOTIFY_TIMEOUT_MS: u32 = 25_000;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;

    static REGISTER_CLASS: Once = Once::new();
    static NEXT_ICON_ID: AtomicU32 = AtomicU32::new(100);

    thread_local! {
        static NOTIFY_CLICKED: Cell<bool> = const { Cell::new(false) };
    }

    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> *mut core::ffi::c_void;
    }

    unsafe extern "system" fn notify_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            m if m == WM_TRAY_CALLBACK => {
                let evt = (lparam.0 as u32) & 0xFFFF;
                if is_notify_click_event(evt) {
                    NOTIFY_CLICKED.with(|c| c.set(true));
                    PostQuitMessage(0);
                }
                // Keep callback window alive across NIN_BALLOONTIMEOUT / NIN_BALLOONHIDE until
                // NOTIFY_TIMEOUT_MS expires so clicking a toast in Action Center still wakes app.
                return LRESULT(0);
            }
            WM_TIMER | WM_DESTROY => {
                PostQuitMessage(0);
                return LRESULT(0);
            }
            _ => {}
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    let class_name: Vec<u16> = format!("{}\0", NOTIFY_HOST_CLASS_NAME).encode_utf16().collect();
    let title_w: Vec<u16> = format!("{}\0", NOTIFY_HOST_WINDOW_TITLE).encode_utf16().collect();

    let hinst = unsafe { HINSTANCE(GetModuleHandleW(core::ptr::null())) };

    REGISTER_CLASS.call_once(|| unsafe {
        let wc = WNDCLASSW {
            lpfnWndProc: Some(notify_wnd_proc),
            hInstance: hinst,
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
    });

    NOTIFY_CLICKED.with(|c| c.set(false));

    let hwnd = unsafe {
        match CreateWindowExW(
            WS_EX_TOOLWINDOW,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title_w.as_ptr()),
            WS_POPUP,
            0,
            0,
            0,
            0,
            HWND::default(),
            HMENU::default(),
            hinst,
            None,
        ) {
            Ok(h) if !h.is_invalid() => h,
            _ => return false,
        }
    };

    let mut large_icon = HICON::default();
    let mut small_icon = HICON::default();
    let mut owns_large = false;
    let mut owns_small = false;

    unsafe {
        if let Ok(exe) = std::env::current_exe() {
            let exe_w: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
            let count = ExtractIconExW(
                PCWSTR(exe_w.as_ptr()),
                0,
                Some(&mut large_icon),
                Some(&mut small_icon),
                1,
            );
            if count > 0 {
                owns_large = !large_icon.is_invalid();
                owns_small = !small_icon.is_invalid();
            }
        }
    }

    let tray_icon = if !small_icon.is_invalid() {
        small_icon
    } else if !large_icon.is_invalid() {
        large_icon
    } else {
        unsafe { LoadIconW(HINSTANCE::default(), IDI_APPLICATION).unwrap_or_default() }
    };
    let balloon_icon = if !large_icon.is_invalid() {
        large_icon
    } else if !small_icon.is_invalid() {
        small_icon
    } else {
        tray_icon
    };
    let has_custom_icon = owns_large || owns_small;

    let mut nid = NOTIFYICONDATAW {
        cbSize: core::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: NEXT_ICON_ID.fetch_add(1, Ordering::Relaxed),
        uFlags: NIF_ICON | NIF_TIP | NIF_INFO | NIF_MESSAGE,
        uCallbackMessage: WM_TRAY_CALLBACK,
        hIcon: tray_icon,
        hBalloonIcon: balloon_icon,
        dwInfoFlags: if has_custom_icon {
            NIIF_USER | NIIF_LARGE_ICON
        } else {
            NIIF_INFO
        },
        ..Default::default()
    };
    copy_utf16_trunc(&mut nid.szTip, "XJBHouse");
    copy_utf16_trunc(&mut nid.szInfoTitle, title);
    copy_utf16_trunc(&mut nid.szInfo, body);

    let mut shown = unsafe { Shell_NotifyIconW(NIM_ADD, &nid).as_bool() };
    if shown {
        unsafe {
            let timer_id = SetTimer(hwnd, 1, NOTIFY_TIMEOUT_MS, None);
            if timer_id == 0 {
                // Abort cleanly instead of entering an unbounded GetMessageW loop with no timer.
                shown = false;
            } else {
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND::default(), 0, 0).0 > 0 {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = KillTimer(hwnd, 1);
            }
            let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    unsafe {
        let _ = DestroyWindow(hwnd);
        if owns_small && !small_icon.is_invalid() {
            let _ = DestroyIcon(small_icon);
        }
        if owns_large && !large_icon.is_invalid() && large_icon != small_icon {
            let _ = DestroyIcon(large_icon);
        }
    }

    let clicked = NOTIFY_CLICKED.with(|c| c.get());
    if clicked {
        if !overlay_mode {
            if let Some(handle) = app {
                crate::restore_main_window(handle, target_tab);
            }
        } else if let Ok(exe) = std::env::current_exe() {
            let spawn_desktop = |flags: u32| -> std::io::Result<std::process::Child> {
                let mut cmd = Command::new(&exe);
                if let Some(tab) = target_tab.filter(|t| !t.trim().is_empty()) {
                    cmd.args(["--open-tab", tab.trim()]);
                }
                cmd.stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(flags);
                cmd.spawn()
            };
            let _ = spawn_desktop(CREATE_BREAKAWAY_FROM_JOB).or_else(|_| spawn_desktop(0));
        }
    }

    shown
}

#[cfg(not(target_os = "windows"))]
fn show_desktop_notification_sync(
    _app: Option<&AppHandle>,
    _overlay_mode: bool,
    _title: &str,
    _body: &str,
    _target_tab: Option<&str>,
) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_alerts_follow_the_shared_language_and_preserve_values() {
        let path = std::env::temp_dir().join(format!(
            "xjb-notify-{}-{}.json",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let render = || {
            [
                Notice::DriverReplaced,
                Notice::DriverOutdated,
                Notice::Update("1.2.3"),
                Notice::Interference { short_id: "A1B2", avg_loss: 22.8 },
            ]
            .map(|notice| {
                let (title, body, vr) = notice.render(&path);
                assert!(title.encode_utf16().count() < 64);
                assert!(body.encode_utf16().count() < 256);
                [title, body, vr.unwrap()]
            })
        };
        let chinese = render();
        assert_eq!(chinese[2][0], "发现新版本 1.2.3");
        assert_eq!(chinese[3][2], "Doorman 接收器 A1B2 检测到近场 2.4GHz 干扰（丢包 23%），请远离路由器或 USB 3.0 端口");
        for (lang, marker) in [
            ("en", "Tracking driver"),
            ("ja", "ドライバー"),
            ("ko", "드라이버"),
        ] {
            let data = serde_json::json!({"slots": {}, "locale": lang});
            std::fs::write(&path, data.to_string()).unwrap();
            let result = render();
            assert!(result[0][0].contains(marker));
            for (text, original) in result.iter().flatten().zip(chinese.iter().flatten()) {
                assert_ne!(text, original, "{lang}: {text}");
                assert!(!text.contains("{0}") && !text.contains("{1}"));
            }
            assert!(result[2][0].contains("1.2.3") && result[2][2].contains("1.2.3"));
            assert!(result[3][0].contains("A1B2") && result[3][2].contains("A1B2"));
            assert!(result[3][1].contains("23%") && result[3][2].contains("23%"));
            let custom = Notice::FromUi("用户输入".into(), "raw {0}".into(), None);
            assert_eq!(custom.render(&path), ("用户输入".into(), "raw {0}".into(), None));
        }
        for invalid in [r#"{"slots":{},"locale":"zh"}"#, r#"{"slots":{},"locale":"other"}"#, "{"] {
            std::fs::write(&path, invalid).unwrap();
            assert_eq!(render(), chinese);
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn dedupe_blocks_duplicates_and_allows_distinct_or_empty_keys() {
        let d = NotifyDedupe::new();
        assert!(d.mark_if_new("ota:v1.1.0"));
        assert!(!d.mark_if_new("ota:v1.1.0"));
        assert!(!d.mark_if_new("  ota:v1.1.0  "));
        assert!(d.mark_if_new("ota:v1.2.0"));
        assert!(d.mark_if_new("driver-replaced"));
        assert!(!d.mark_if_new("driver-replaced"));
        // Empty keys are never deduplicated
        assert!(d.mark_if_new(""));
        assert!(d.mark_if_new("   "));
    }

    #[test]
    fn utf16_truncation_preserves_nul_and_avoids_split_surrogate() {
        let mut buf = [0xFFFF_u16; 6];
        copy_utf16_trunc(&mut buf, "XJBHouse");
        assert_eq!(buf[5], 0);
        let decoded = String::from_utf16_lossy(&buf[..5]);
        assert_eq!(decoded, "XJBHo");

        // Emoji (2 UTF-16 code units) placed right on the truncation boundary
        let mut emoji_buf = [0_u16; 3]; // capacity = 2 units + NUL
        copy_utf16_trunc(&mut emoji_buf, "A🚀");
        assert_eq!(emoji_buf[0], b'A' as u16);
        assert_eq!(emoji_buf[1], 0); // high surrogate stripped cleanly
        assert_eq!(emoji_buf[2], 0);
    }

    #[test]
    fn notify_host_title_avoids_main_window_collision() {
        assert_eq!(NOTIFY_HOST_WINDOW_TITLE, "XJBHouseNotifyHost");
        assert_ne!(NOTIFY_HOST_WINDOW_TITLE, "XJBHouse");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn notify_click_events_include_dblclk_and_ignore_hide_timeout() {
        use windows::Win32::UI::Shell::{
            NIN_BALLOONHIDE, NIN_BALLOONTIMEOUT, NIN_BALLOONUSERCLICK,
        };
        use windows::Win32::UI::WindowsAndMessaging::{WM_LBUTTONDBLCLK, WM_LBUTTONUP};

        assert!(is_notify_click_event(NIN_BALLOONUSERCLICK));
        assert!(is_notify_click_event(WM_LBUTTONUP));
        assert!(is_notify_click_event(WM_LBUTTONDBLCLK));
        assert!(!is_notify_click_event(NIN_BALLOONTIMEOUT));
        assert!(!is_notify_click_event(NIN_BALLOONHIDE));
    }
}
