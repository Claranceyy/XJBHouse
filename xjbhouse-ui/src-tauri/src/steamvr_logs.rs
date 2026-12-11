//! Read-only XJBHouse and SteamVR log browser. No recorder and no dependency on a running vrserver.
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_LOG_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogOrigin {
    #[default]
    Xjbhouse,
    Legacy,
    Steamvr,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub start: String,
    pub end: String,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub shutdown: bool,
    pub partial: bool,
    pub driver: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFile {
    name: String,
    path: String,
    bytes: u64,
    sessions: Vec<Session>,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogListing {
    origin: LogOrigin,
    directory: Option<String>,
    files: Vec<LogFile>,
    roles: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedLog {
    session: Session,
    text: String,
    roles: BTreeMap<String, String>,
}

// Both log formats contain local time. Keep their written wall-clock values.
fn is_driver_line(line: &str) -> bool {
    let b = line.trim_start_matches('\u{feff}').as_bytes();
    b.get(4) == Some(&b'-') && b.get(7) == Some(&b'-')
}
fn stamp(line: &str) -> Option<String> {
    let line = line.trim_start_matches('\u{feff}');
    let mut p = line.split_whitespace();
    let first = p.next()?;
    let (year, month, day) = if is_driver_line(line) {
        let mut date = first.split('-');
        let year: u32 = date.next()?.parse().ok()?;
        let month: u32 = date.next()?.parse().ok()?;
        let day: u32 = date.next()?.parse().ok()?;
        (year, month, day)
    } else {
        if !["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].contains(&first) {
            return None;
        }
        let month_name = p.next()?;
        let month = [
            "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
        ]
        .iter()
        .position(|m| *m == month_name)? as u32
            + 1;
        let day: u32 = p.next()?.parse().ok()?;
        let year: u32 = p.next()?.parse().ok()?;
        (year, month, day)
    };
    let time = p.next()?;
    let mut parts = time.split(':');
    let (hh, mm, rest) = (parts.next()?, parts.next()?, parts.next()?);
    let (ss, ms) = rest.split_once('.')?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || year < 2000
        || hh.len() != 2
        || mm.len() != 2
        || ss.len() != 2
        || ms.len() != 3
        || hh.parse::<u32>().ok()? > 23
        || mm.parse::<u32>().ok()? > 59
        || ss.parse::<u32>().ok()? > 59
        || ms.parse::<u32>().ok()? > 999
    {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}T{time}"))
}
fn driver_startup(line: &str) -> Option<String> {
    if !is_driver_line(line) {
        return None;
    }
    let (_, payload) = line.split_once("] ")?;
    let version = payload
        .strip_prefix("openhouse ")
        .or_else(|| payload.strip_prefix("xjbhouse "))?
        .split_once(": liblh session started")?
        .0;
    if version.starts_with(|c: char| c.is_ascii_digit()) && version.contains('.') {
        Some(version.to_owned())
    } else {
        None
    }
}

fn startup(line: &str) -> Option<(u32, String)> {
    // Each SteamVR process uses the same startup marker, including vrclient_*
    // logs whose executable name may contain spaces.
    let (_, after) = line.split_once(" - ")?;
    let (process_and_version, after) = after.split_once(" startup with PID=")?;
    let (_, version) = process_and_version.rsplit_once(' ')?;
    if !version.starts_with(|c: char| c.is_ascii_digit()) || !version.contains('.') {
        return None;
    }
    let pid = after
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    Some((pid, version.to_owned()))
}

fn startup_separator(line: &str) -> bool {
    let Some((_, payload)) = line.split_once(" - ") else {
        return false;
    };
    let payload = payload.trim().trim_start_matches("//");
    !payload.is_empty() && payload.bytes().all(|b| b == b'=')
}
// Track actual byte bounds within the exact read snapshot, not stale indices from the list.
fn sessions(text: &str) -> Vec<(Session, usize, usize)> {
    let mut result = Vec::new();
    let mut current: Option<(Session, usize)> = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        if startup_separator(line) {
            offset += line.len();
            continue;
        }
        if let Some(t) = stamp(line) {
            let driver = is_driver_line(line);
            let driver_version = driver_startup(line);
            let started = startup(line);
            if let Some((pid, version)) = started {
                if let Some((prev, begin)) = current.take() {
                    // A normal file begins with separator lines at the same timestamp.
                    if prev.pid.is_some() || prev.start != t || prev.end != t {
                        result.push((prev, begin, offset));
                    }
                }
                current = Some((
                    Session {
                        start: t.clone(),
                        end: t.clone(),
                        pid: Some(pid),
                        version: Some(version),
                        shutdown: false,
                        partial: false,
                        driver: false,
                    },
                    offset,
                ));
            }
            if driver_version.is_some()
                && current
                    .as_ref()
                    .is_some_and(|(s, _)| s.driver && !s.partial)
            {
                if let Some((previous, begin)) = current.take() {
                    result.push((previous, begin, offset));
                }
            }
            let (s, _) = current.get_or_insert_with(|| {
                (
                    Session {
                        start: t.clone(),
                        end: t.clone(),
                        pid: None,
                        version: None,
                        shutdown: false,
                        partial: true,
                        driver,
                    },
                    offset,
                )
            });
            if let Some(version) = driver_version {
                s.version = Some(version);
                s.partial = false;
            }
            s.end = t;
            if driver {
                let payload = line.split_once("] ").map(|(_, p)| p.trim()).unwrap_or("");
                if payload == "SteamVR entering standby" || payload.starts_with("shutdown took ") {
                    s.shutdown = true;
                }
                if payload == "SteamVR leaving standby" {
                    s.shutdown = false;
                }
            }
            if line.contains(" - VR server shutting down")
                || line.contains(" - VR compositor shutting down")
            {
                s.shutdown = true;
            }
        }
        offset += line.len();
    }
    if let Some((s, begin)) = current {
        result.push((s, begin, text.len()));
    }
    result
}

fn steam_registration() -> Option<serde_json::Value> {
    let mut paths = Vec::new();
    if let Some(p) = env::var_os("VR_PATHREG_OVERRIDE") {
        paths.push(PathBuf::from(p));
    }
    if let Some(p) = env::var_os("LOCALAPPDATA") {
        paths.push(PathBuf::from(p).join("openvr").join("openvrpaths.vrpath"));
    }
    if let Some(p) = env::var_os("XDG_CONFIG_HOME") {
        paths.push(PathBuf::from(p).join("openvr").join("openvrpaths.vrpath"));
    }
    if let Some(p) = env::var_os("HOME") {
        paths.push(PathBuf::from(p).join(".config/openvr/openvrpaths.vrpath"));
    }
    paths.into_iter().find_map(|p| {
        let text = fs::read_to_string(p).ok()?;
        serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
    })
}

fn registered_paths(reg: &Option<serde_json::Value>, key: &str) -> Vec<PathBuf> {
    reg.as_ref()
        .and_then(|v| v.get(key))
        .and_then(|a| a.as_array())
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .map(PathBuf::from)
        .collect()
}

fn log_dir(reg: &Option<serde_json::Value>) -> Option<PathBuf> {
    let mut dirs = registered_paths(reg, "log");
    for key in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Some(p) = env::var_os(key) {
            dirs.push(PathBuf::from(p).join("Steam/logs"));
        }
    }
    if let Some(p) = env::var_os("HOME") {
        let home = PathBuf::from(p);
        dirs.push(home.join(".local/share/Steam/logs"));
        dirs.push(home.join(".steam/steam/logs"));
    }
    dirs.into_iter().find(|p| p.is_dir())
}

fn driver_log_dir(origin: LogOrigin) -> Option<PathBuf> {
    if origin == LogOrigin::Xjbhouse {
        let dir = crate::diagnostics::logs_dir();
        return dir.is_dir().then_some(dir);
    }
    let archived = crate::diagnostics::legacy_logs_dir();
    if archived.is_dir() {
        return Some(archived);
    }
    // Old installations are readable until the non-destructive migration runs.
    let parent = crate::diagnostics::data_dir().parent()?.to_path_buf();
    let dir = parent.join("openhouse").join("logs");
    dir.is_dir().then_some(dir)
}
pub(crate) fn registered_log_dir() -> Option<PathBuf> {
    log_dir(&steam_registration())
}
pub(crate) fn registered_config_dirs() -> Vec<PathBuf> {
    registered_paths(&steam_registration(), "config")
}
pub(crate) fn is_steamvr_log_name(name: &str) -> bool {
    valid_name(LogOrigin::Steamvr, name)
}
fn source_log_dir(origin: LogOrigin, reg: &Option<serde_json::Value>) -> Option<PathBuf> {
    match origin {
        LogOrigin::Steamvr => log_dir(reg),
        LogOrigin::Xjbhouse | LogOrigin::Legacy => driver_log_dir(origin),
    }
}
fn current_roles(reg: &Option<serde_json::Value>) -> BTreeMap<String, String> {
    let mut roles = BTreeMap::new();
    for dir in registered_paths(reg, "config") {
        let Ok(text) = fs::read_to_string(dir.join("steamvr.vrsettings")) else {
            continue;
        };
        let Ok(value) =
            serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))
        else {
            continue;
        };
        if let Some(tracker_roles) = value.get("trackers").and_then(|v| v.as_object()) {
            for (key, role) in tracker_roles {
                if let (Some(pos), Some(role)) = (key.rfind("LHR-"), role.as_str()) {
                    roles.insert(key[pos..].to_ascii_uppercase(), role.to_owned());
                }
            }
        }
    }
    roles
}

// No arbitrary filesystem reads through IPC. Restrict access to named VR text
// logs in the registered SteamVR log directory and validate the resolved parent.
fn valid_name(origin: LogOrigin, name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let prefix_ok = if origin == LogOrigin::Steamvr {
        [
            "vr",
            "lighthouse",
            "openvr",
            "steamvr",
            "driver_",
            "watchman",
        ]
        .iter()
        .any(|p| lower.starts_with(p))
    } else {
        // Existing driver text logs only; do not load unrelated configuration or capture files.
        ["openhouse.", "xjbhouse."]
            .iter()
            .any(|p| lower.starts_with(p))
    };
    let extension_ok = lower.ends_with(".txt") || lower.ends_with(".log");
    prefix_ok
        && extension_ok
        && name.len() <= 255
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '"' | '<' | '>' | '|' | '?' | '*')
        })
        && Path::new(name).components().count() == 1
}
fn checked_file(origin: LogOrigin, dir: &Path, name: &str) -> Result<PathBuf, String> {
    if !valid_name(origin, name) {
        return Err("不是支持的文本日志文件".into());
    }
    let path: PathBuf = dir.join(name).components().collect();
    let canonical_dir = fs::canonicalize(dir).map_err(|e| format!("无法打开日志目录: {e}"))?;
    let canonical =
        fs::canonicalize(&path).map_err(|e| format!("日志已移动或轮转，请刷新: {e}"))?;
    if canonical.parent() != Some(canonical_dir.as_path()) || !canonical.is_file() {
        return Err("日志不在所选日志目录内".into());
    }
    Ok(path)
}

fn read_log(path: &Path) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|e| format!("读取日志失败: {e}"))?;
    let mut data = Vec::new();
    file.take(MAX_LOG_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|e| format!("读取日志失败: {e}"))?;
    if data.len() as u64 > MAX_LOG_BYTES {
        return Err("日志超过 128 MB，请手动选择较小的归档日志。".into());
    }
    // Logs may legitimately end without a final newline. The parser only recognizes
    // complete supported records; an absent recovery remains unknown.
    Ok(String::from_utf8_lossy(&data).into_owned())
}

pub fn list_logs(origin: LogOrigin) -> Result<LogListing, String> {
    let reg = steam_registration();
    let roles = current_roles(&reg);
    let Some(dir) = source_log_dir(origin, &reg) else {
        return Ok(LogListing {
            origin,
            directory: None,
            files: vec![],
            roles,
        });
    };
    let mut files = Vec::new();
    for entry in fs::read_dir(&dir)
        .map_err(|e| format!("无法列出日志: {e}"))?
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_name(origin, &name)
            || !entry
                .file_type()
                .map(|t| t.is_file() || t.is_symlink())
                .unwrap_or(false)
        {
            continue;
        }
        let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let (ss, error) = match checked_file(origin, &dir, &name).and_then(|p| read_log(&p)) {
            Ok(text) => {
                let ss = sessions(&text)
                    .into_iter()
                    .map(|(s, _, _)| s)
                    .collect::<Vec<_>>();
                let err = if ss.is_empty() {
                    Some("没有可识别的日志时间戳".to_owned())
                } else {
                    None
                };
                (ss, err)
            }
            Err(err) => (vec![], Some(err)),
        };
        files.push(LogFile {
            path: dir
                .join(&name)
                .components()
                .collect::<PathBuf>()
                .to_string_lossy()
                .into_owned(),
            name,
            bytes,
            sessions: ss,
            error,
        });
    }
    files.sort_by(|a, b| {
        b.sessions
            .last()
            .map(|s| &s.end)
            .cmp(&a.sessions.last().map(|s| &s.end))
            .then(a.name.cmp(&b.name))
    });
    Ok(LogListing {
        origin,
        directory: Some(
            dir.components()
                .collect::<PathBuf>()
                .to_string_lossy()
                .into_owned(),
        ),
        files,
        roles,
    })
}

pub fn read_session(
    origin: LogOrigin,
    file: String,
    start: String,
    pid: Option<u32>,
) -> Result<SelectedLog, String> {
    let reg = steam_registration();
    let dir = source_log_dir(origin, &reg).ok_or("找不到所选日志目录")?;
    let text = read_log(&checked_file(origin, &dir, &file)?)?;
    let (session, begin, end) = sessions(&text)
        .into_iter()
        .find(|(s, _, _)| s.start == start && s.pid == pid)
        .ok_or("该会话已被轮转或日志内容已改变，请刷新列表")?;
    Ok(SelectedLog {
        session,
        text: text[begin..end].to_owned(),
        roles: current_roles(&reg),
    })
}

pub fn open_location(origin: LogOrigin, file: Option<String>) -> Result<(), String> {
    let dir = source_log_dir(origin, &steam_registration()).ok_or("找不到所选日志目录")?;
    let path = match file {
        Some(name) => checked_file(origin, &dir, &name)?,
        None => dir.clone(),
    };
    open_known_location(path)
}

pub(crate) fn open_known_location(path: PathBuf) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // A fresh STA explicitly initializes COM. Shell item IDs select the actual
        // existing file (including spaces and non-ASCII names), not a parsed
        // explorer.exe /select string that may silently open the wrong folder.
        std::thread::spawn(move || windows_open_location(&path))
            .join()
            .map_err(|_| "打开资源管理器任务异常".to_owned())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let folder = if path.is_file() {
            path.parent().ok_or("找不到文件目录")?.to_path_buf()
        } else {
            path
        };
        let executable = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(executable)
            .arg(folder)
            .spawn()
            .map_err(|e| format!("打开日志目录失败: {e}"))?;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn windows_open_location(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            System::Com::{
                CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
            },
            UI::{
                Shell::{
                    Common::ITEMIDLIST, SHOpenFolderAndSelectItems, SHParseDisplayName,
                    ShellExecuteW,
                },
                WindowsAndMessaging::SW_SHOWNORMAL,
            },
        },
    };
    let normalized: PathBuf = path.components().collect();
    let wide: Vec<u16> = normalized
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|e| format!("初始化资源管理器接口失败: {e}"))?;
        struct ComGuard;
        impl Drop for ComGuard {
            fn drop(&mut self) {
                unsafe {
                    CoUninitialize();
                }
            }
        }
        let _com = ComGuard;
        if normalized.is_file() {
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None)
                .map_err(|e| format!("定位原始文件失败: {e}"))?;
            if pidl.is_null() {
                return Err("资源管理器未能识别该文件".into());
            }
            let result = SHOpenFolderAndSelectItems(pidl, None, 0);
            CoTaskMemFree(Some(pidl.cast()));
            result.map_err(|e| format!("打开目录并选中文件失败: {e}"))
        } else {
            let result = ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            );
            if result.0 as isize <= 32 {
                Err(format!("打开日志目录失败（错误 {}）", result.0 as isize))
            } else {
                Ok(())
            }
        }
    }
}
pub fn export_report(report: String) -> Result<String, String> {
    use std::io::Write;
    if report.is_empty() || report.len() > 8 * 1024 * 1024 {
        return Err("报告为空或过大".into());
    }
    let downloads = crate::diagnostics::logs_dir()
        .join("reports")
        .join("analysis");
    fs::create_dir_all(&downloads).map_err(|e| format!("无法创建报告目录: {e}"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let file = downloads.join(format!("XJBHouse-SteamVR-{now}.txt"));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .map_err(|e| format!("创建报告失败: {e}"))?;
    f.write_all(report.as_bytes())
        .map_err(|e| format!("写入报告失败: {e}"))?;
    Ok(file.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timestamps_and_sessions_use_log_clock() {
        let data = "Thu Dec 10 2026 23:12:35.957 [Info] - banner\nThu Dec 10 2026 23:12:35.957 [Info] - vrserver 2.19.6 startup with PID=31148, config=x\nThu Dec 10 2026 23:21:43.918 [Info] - vrserver 2.19.6 startup with PID=39420, config=x\nFri Dec 11 2026 00:54:20.536 [Info] - VR server shutting down\n";
        let list = sessions(data);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].0.start, "2026-12-10T23:12:35.957");
        assert_eq!(list[1].0.end, "2026-12-11T00:54:20.536");
        assert_eq!(list[1].0.pid, Some(39420));
        assert!(list[1].0.shutdown);
        assert!(stamp("Mon Jan  2 2026 01:02:03.456 [Info]").is_some());
        assert!(stamp("not a log").is_none());
        assert_eq!(
            stamp("Mon Jun  2 2026 01:02:03.456 [Info]").unwrap(),
            "2026-06-02T01:02:03.456"
        );
    }
    #[test]
    fn only_server_logs_are_accessible() {
        assert!(valid_name(LogOrigin::Steamvr, "vrserver.txt"));
        assert!(valid_name(LogOrigin::Steamvr, "vrserver.previous.txt"));
        assert!(!valid_name(LogOrigin::Steamvr, "vrserver../other.txt"));
        assert!(valid_name(LogOrigin::Steamvr, "vrclient_steam.txt"));
        assert!(valid_name(LogOrigin::Steamvr, "vrcompositor.previous.txt"));
        assert!(valid_name(LogOrigin::Steamvr, "vrclient_中文.txt"));
        assert!(valid_name(LogOrigin::Steamvr, "lighthouse.log"));
        assert!(valid_name(LogOrigin::Steamvr, "driver_vrlink.previous.txt"));
        assert!(!valid_name(LogOrigin::Steamvr, "content_log.txt"));
        assert!(!valid_name(LogOrigin::Steamvr, "..\\vrserver.txt"));
    }

    #[test]
    #[ignore = "optional local smoke test: requires existing SteamVR logs"]
    fn installed_logs_are_listed_and_read_without_steamvr() {
        let listing = list_logs(LogOrigin::Steamvr).expect("log listing");
        let dir = listing.directory.as_ref().expect("SteamVR log directory");
        let mut checked = 0;
        for file in &listing.files {
            for session in &file.sessions {
                let selected = read_session(
                    LogOrigin::Steamvr,
                    file.name.clone(),
                    session.start.clone(),
                    session.pid,
                )
                .expect("read selected session");
                assert_eq!(selected.session.start, session.start);
                assert_eq!(selected.session.pid, session.pid);
                assert!(!selected.text.is_empty());
                assert_eq!(sessions(&selected.text).len(), 1);
                checked += 1;
            }
            eprintln!(
                "{}: {} sessions, {} bytes",
                file.name,
                file.sessions.len(),
                file.bytes
            );
        }
        assert!(checked > 0, "no readable SteamVR session in {dir}");
        eprintln!(
            "Checked {} real log files / {checked} sessions, read only",
            listing.files.len()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "opens Explorer; run only for an explicit interactive location check"]
    fn opens_exact_existing_log_in_explorer() {
        let listing = list_logs(LogOrigin::Steamvr).expect("SteamVR log listing");
        let target = listing
            .files
            .iter()
            .find(|f| f.name == "vrserver.previous.txt")
            .or_else(|| listing.files.iter().find(|f| f.name == "vrserver.txt"))
            .expect("existing vrserver log");
        assert!(
            Path::new(&target.path).is_file(),
            "expected precise file path"
        );
        open_location(LogOrigin::Steamvr, Some(target.name.clone()))
            .expect("native shell selected file");
        eprintln!("Requested native selection of: {}", target.path);
    }
    #[test]
    fn next_startup_banner_does_not_extend_previous_session() {
        let data = "Thu Dec 10 2026 23:12:35.957 [Info] - vrcompositor 2.19.6 startup with PID=1, config=x\nThu Dec 10 2026 23:15:00.000 [Info] - end of previous session\nFri Dec 11 2026 00:00:00.000 [Info] - //=================================================\nFri Dec 11 2026 00:00:00.000 [Info] - ===================================================\nFri Dec 11 2026 00:00:00.000 [Info] - vrcompositor 2.19.6 startup with PID=2, config=x\n";
        let result = sessions(data);
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].0.end, "2026-12-10T23:15:00.000");
        assert_eq!(result[1].0.start, "2026-12-11T00:00:00.000");
    }

    #[test]
    fn driver_local_clock_prelude_version_and_standby_resume() {
        let data = "2026-12-10 23:21:44.966 [INFO] host frame: ready\n2026-12-10 23:21:44.969 [INFO] openhouse 1.3.6.02: liblh session started (live USB)\n2026-12-10 23:40:00.000 [INFO] SteamVR entering standby\n2026-12-11 00:00:00.000 [INFO] SteamVR leaving standby\n2026-12-11 00:10:00.000 [INFO] data\n";
        let result = sessions(data);
        assert_eq!(result.len(), 1);
        let s = &result[0].0;
        assert_eq!(s.start, "2026-12-10T23:21:44.966");
        assert_eq!(s.end, "2026-12-11T00:10:00.000");
        assert_eq!(s.version.as_deref(), Some("1.3.6.02"));
        assert!(s.driver && !s.partial && !s.shutdown && s.pid.is_none());
        let fragment = sessions("2026-12-11 00:10:00.000 [INFO] some data\n");
        assert!(fragment[0].0.driver && fragment[0].0.partial);
        assert!(valid_name(LogOrigin::Xjbhouse, "openhouse.txt"));
        assert!(valid_name(LogOrigin::Legacy, "openhouse.previous.txt"));
        assert!(valid_name(LogOrigin::Xjbhouse, "openhouse.2026-12-10.txt"));
        assert!(!valid_name(LogOrigin::Xjbhouse, "vrserver.txt"));
        assert!(!valid_name(LogOrigin::Steamvr, "openhouse.txt"));
        assert!(!valid_name(LogOrigin::Xjbhouse, "openhouse../bad.txt"));
    }

    #[test]
    #[ignore = "optional local smoke test: requires existing driver logs"]
    fn existing_driver_logs_are_listed_and_read() {
        for origin in [LogOrigin::Xjbhouse, LogOrigin::Legacy] {
            let listing = list_logs(origin).expect("driver listing");
            if listing.directory.is_none() && origin == LogOrigin::Legacy {
                continue;
            }
            assert!(listing.directory.is_some());
            assert_eq!(listing.origin, origin);
            let mut checked = 0;
            for file in &listing.files {
                for session in &file.sessions {
                    let selected = read_session(
                        origin,
                        file.name.clone(),
                        session.start.clone(),
                        session.pid,
                    )
                    .expect("read driver session");
                    assert_eq!(selected.session.start, session.start);
                    assert!(selected.session.driver);
                    assert_eq!(selected.session.version, session.version);
                    assert!(!selected.text.is_empty());
                    checked += 1;
                }
                eprintln!(
                    "{origin:?}: {} {} bytes / {} sessions",
                    file.name,
                    file.bytes,
                    file.sessions.len()
                );
            }
            assert!(checked > 0, "no driver logs");
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "opens Explorer; run only for an explicit interactive location check"]
    fn opens_exact_xjbhouse_log_in_explorer() {
        let listing = list_logs(LogOrigin::Xjbhouse).expect("driver logs");
        let target = listing
            .files
            .iter()
            .find(|f| f.name == "openhouse.txt")
            .expect("driver file");
        assert!(Path::new(&target.path).is_file());
        open_location(LogOrigin::Xjbhouse, Some(target.name.clone()))
            .expect("locate exact driver file");
        eprintln!("Selected: {}", target.path);
    }
}
