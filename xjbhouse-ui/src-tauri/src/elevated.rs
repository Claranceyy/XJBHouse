use serde_json::{json, Value};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows::core::{Error, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_CANCELLED, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};

const ELEVATED_CHILD_TIMEOUT_MS: u32 = 300_000;
use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

pub fn install_guard() -> Result<std::fs::File, String> {
    use std::fs::{File, OpenOptions, TryLockError};

    let dir = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir).join("XJBHouse");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file: File = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(dir.join("driver-install.lock")).map_err(|e| e.to_string())?;
    file.try_lock().map_err(|e| match e {
        TryLockError::WouldBlock => "已有驱动安装或卸载正在进行".to_string(),
        TryLockError::Error(error) => format!("无法锁定驱动安装任务: {error}"),
    })?;
    Ok(file)
}

fn launch_error(error: Error) -> String {
    if error.code() == windows::core::HRESULT::from_win32(ERROR_CANCELLED.0) {
        "已取消管理员 UAC 授权".into()
    } else {
        format!("无法启动管理员子进程: {error}")
    }
}

fn wait_for_child_with_timeout(handle: HANDLE, timeout_ms: u32) -> Result<u32, String> {
    // Runs on a blocking thread. Bounded so driver-install.lock can never remain wedged forever.
    let wait = unsafe { WaitForSingleObject(handle, timeout_ms) };
    if wait == WAIT_TIMEOUT {
        return Err("等待管理员子进程超时（超过 5 分钟），请检查是否有未响应的安装窗口后重试".into());
    }
    if wait != WAIT_OBJECT_0 {
        return Err(format!("等待管理员子进程失败 ({})", wait.0));
    }
    let mut code = 0;
    unsafe { GetExitCodeProcess(handle, &mut code) }.map_err(|e| e.to_string())?;
    Ok(code)
}

fn wait_for_child(handle: HANDLE) -> Result<u32, String> {
    wait_for_child_with_timeout(handle, ELEVATED_CHILD_TIMEOUT_MS)
}

fn receipt(code: u32, result: &Path) -> Result<Value, String> {
    let bytes = std::fs::read(result)
        .map_err(|e| format!("管理员子进程退出码 {code}，无法读取执行回执: {e}"))?;
    let _ = std::fs::remove_file(result);
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|e| format!("无效的安装回执: {e}"))?;
    if code == 0 && parsed["ok"] == true {
        return Ok(parsed.get("data").cloned().unwrap_or_else(|| json!({})));
    }
    Err(parsed["error"].as_str().map(str::to_owned)
        .unwrap_or_else(|| format!("管理员子进程执行失败 (退出码 {code})")))
}

pub fn run_elevated_self(flag: &str, steamvr: &str) -> Result<Value, String> {
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let result = std::env::temp_dir().join(format!("xjbhouse-uac-{}-{stamp}.json", std::process::id()));
    if steamvr.contains('"') {
        return Err("SteamVR 目录包含无效字符".into());
    }
    // Paths cannot contain quotes. Trailing backslashes must be doubled before the closing quote.
    let trailing = steamvr.len() - steamvr.trim_end_matches('\\').len();
    let parameters = format!("{flag} \"{steamvr}{}\" \"{}\"", "\\".repeat(trailing), result.display());
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("无法确定程序目录")?;
    let wide = |s: &std::ffi::OsStr| s.encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let args = wide(parameters.as_ref());
    let executable = wide(exe.as_os_str());
    let working = wide(dir.as_os_str());
    let verb = wide("runas".as_ref());
    let mut info = SHELLEXECUTEINFOW {
        cbSize: core::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(executable.as_ptr()),
        lpParameters: PCWSTR(args.as_ptr()),
        lpDirectory: PCWSTR(working.as_ptr()),
        nShow: SW_HIDE.0 as i32,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }.map_err(launch_error)?;
    if info.hProcess.is_invalid() {
        return Err("无法跟踪管理员子进程".into());
    }
    let status = wait_for_child(info.hProcess);
    unsafe { let _ = CloseHandle(info.hProcess); }
    let code = match status {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&result);
            return Err(e);
        }
    };
    receipt(code, &result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use std::process::Command;

    #[test]
    fn wait_tracks_the_same_child_and_its_exit_code() {
        // A short-lived test process exercises the same Win32 wait as a real UAC task.
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "elevated::tests::delayed_child"])
            .env("XJB_INSTALL_WAIT_CHILD", "1")
            .spawn().unwrap();
        let code = wait_for_child(HANDLE(child.as_raw_handle())).unwrap();
        assert_eq!(code, 7);
        assert_eq!(child.wait().unwrap().code(), Some(7));
        let cancelled = Error::from(windows::core::HRESULT::from_win32(ERROR_CANCELLED.0));
        assert!(launch_error(cancelled).contains("取消"));
    }

    #[test]
    fn wait_for_child_with_timeout_reports_timeout_cleanly() {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "elevated::tests::delayed_child"])
            .env("XJB_INSTALL_WAIT_CHILD", "1")
            .spawn()
            .unwrap();
        let err = wait_for_child_with_timeout(HANDLE(child.as_raw_handle()), 20).unwrap_err();
        assert!(err.contains("超时"), "expected timeout error, got: {err}");
        let _ = child.wait();
    }

    #[test]
    fn delayed_child() {
        if std::env::var_os("XJB_INSTALL_WAIT_CHILD").is_some() {
            std::thread::sleep(std::time::Duration::from_millis(150));
            std::process::exit(7);
        }
    }
}
