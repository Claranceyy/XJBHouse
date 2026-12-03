pub mod bridge;
pub mod telemetry;
pub mod updater;
pub mod vr_overlay;

use bridge::NativeBridge;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use telemetry::{resolve_telemetry_port, TelemetryCache, TelemetryHub};
use vr_overlay::VrOverlayController;

#[derive(Clone, Default, Serialize)]
pub struct LaunchConfig {
    pub overlay_mode: bool,
    pub driver_dir: Option<String>,
    pub initial_page: Option<String>,
    pub initial_theme: Option<String>,
}

pub struct AppState {
    pub launch: LaunchConfig,
    pub bridge: NativeBridge,
    pub telemetry: TelemetryHub,
    pub vr: VrOverlayController,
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

#[tauri::command]
fn xjb_set_theme(app: AppHandle, mode: String) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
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
        return;
    }

    let bridge = NativeBridge::load_default();
    let telemetry = TelemetryHub::new(resolve_telemetry_port());
    let vr = VrOverlayController::new(launch.overlay_mode);

    let overlay_on_boot = launch.overlay_mode;
    let app_state = AppState {
        launch,
        bridge: bridge.clone(),
        telemetry: telemetry.clone(),
        vr: vr.clone(),
    };

    tauri::Builder::default()
        .manage(app_state)
        .setup(move |app| {
            telemetry.spawn_worker(Some(app.handle().clone()));
            if overlay_on_boot {
                if vr.start(app.handle().clone(), bridge.clone()).is_err() {
                    std::process::exit(0);
                }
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
