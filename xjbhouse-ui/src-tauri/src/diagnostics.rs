//! Unified on-disk app diagnostics and an offline, local-only diagnostic ZIP.
use crate::{bridge::BridgeError, telemetry::TelemetryCache};
use flate2::{write::DeflateEncoder, Compression};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

const MAX_ARCHIVE_INPUT: u64 = 3_800_000_000; // Traditional ZIP (not ZIP64), keep explicit headroom.
const MAX_MIGRATION_FILE: u64 = 512 * 1024 * 1024;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn modified_ms(meta: &fs::Metadata) -> Option<u64> {
    Some(
        meta.modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis() as u64,
    )
}
fn data_base() -> PathBuf {
    #[cfg(target_os = "windows")]
    return std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData/Local")))
        .unwrap_or_else(std::env::temp_dir);
    #[cfg(not(target_os = "windows"))]
    return std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")))
        .unwrap_or_else(std::env::temp_dir);
}
pub(crate) fn data_dir() -> PathBuf {
    data_base().join("xjbhouse")
}
pub(crate) fn logs_dir() -> PathBuf {
    data_dir().join("logs")
}
fn reports_dir() -> PathBuf {
    logs_dir().join("reports")
}
pub(crate) fn legacy_logs_dir() -> PathBuf {
    logs_dir().join("legacy-openhouse")
}

fn documents_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::{
            System::Com::CoTaskMemFree,
            UI::Shell::{FOLDERID_Documents, SHGetKnownFolderPath, KF_FLAG_DEFAULT},
        };
        if let Ok(p) = SHGetKnownFolderPath(&FOLDERID_Documents, KF_FLAG_DEFAULT, None) {
            let name = p.to_string().ok().map(PathBuf::from);
            CoTaskMemFree(Some(p.0.cast()));
            if name.is_some() {
                return name;
            }
        }
    }
    std::env::var_os(if cfg!(target_os = "windows") {
        "USERPROFILE"
    } else {
        "HOME"
    })
    .map(|p| PathBuf::from(p).join("Documents"))
}

#[derive(Debug, Serialize)]
struct SourceNote {
    source: String,
    status: String,
    detail: String,
}

fn same_bytes(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    if ma.len() != mb.len() {
        return false;
    }
    let (Ok(mut a), Ok(mut b)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let mut x = [0u8; 16384];
    let mut y = [0u8; 16384];
    let mut left = ma.len();
    while left > 0 {
        let n = left.min(x.len() as u64) as usize;
        if a.read_exact(&mut x[..n]).is_err()
            || b.read_exact(&mut y[..n]).is_err()
            || x[..n] != y[..n]
        {
            return false;
        }
        left -= n as u64;
    }
    true
}
fn is_plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file() && !m.file_type().is_symlink())
        .unwrap_or(false)
}
fn log_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        ".txt",
        ".log",
        ".jsonl",
        ".json",
        ".log.gz",
        ".jsonl.gz",
        ".txt.gz",
    ]
    .iter()
    .any(|e| lower.ends_with(e))
        && !name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
}
fn preserve_modified(target: &Path, meta: &fs::Metadata) {
    if !is_plain_file(target) {
        return;
    }
    if let (Ok(time), Ok(file)) = (meta.modified(), OpenOptions::new().write(true).open(target)) {
        let _ = file.set_times(fs::FileTimes::new().set_modified(time));
    }
}
fn copy_legacy(source: &Path, target_dir: &Path, notes: &mut Vec<SourceNote>) {
    if !is_plain_file(source) {
        return;
    }
    let display = source.to_string_lossy().into_owned();
    if fs::metadata(source).is_ok_and(|m| m.len() > MAX_MIGRATION_FILE) {
        notes.push(SourceNote {
            source: display,
            status: "not_copied".into(),
            detail: "文件较大，原始文件保留；原始文本日志仍可直接收集".into(),
        });
        return;
    }
    let result = (|| -> io::Result<String> {
        let meta = fs::metadata(source)?;
        if meta.len() > MAX_MIGRATION_FILE {
            return Ok("文件较大；保留原始位置，未自动复制".into());
        }
        fs::create_dir_all(target_dir)?;
        let name = source.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let mut target = target_dir.join(name);
        if target.exists() {
            if is_plain_file(&target) && same_bytes(source, &target) {
                preserve_modified(&target, &meta);
                return Ok("已归档；原始文件保留".into());
            }
            let stem = source.file_stem().unwrap_or(name).to_string_lossy();
            let ext = source.extension().unwrap_or_default().to_string_lossy();
            let tag = modified_ms(&meta).unwrap_or_else(now_ms);
            target = target_dir.join(format!("{stem}.{tag}.{ext}"));
            if target.exists() {
                if is_plain_file(&target) && same_bytes(source, &target) {
                    preserve_modified(&target, &meta);
                    return Ok("已归档；原始文件保留".into());
                }
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "archive collision; original retained",
                ));
            }
        }
        let mut input = File::open(source)?.take(meta.len());
        let mut output = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&target)?;
        let copied = io::copy(&mut input, &mut output).and_then(|n| {
            output.sync_all()?;
            Ok(n)
        });
        drop(output);
        match copied {
            Ok(n) if n == meta.len() => {
                preserve_modified(&target, &meta);
                Ok(format!("已归档到 {}；原始文件保留", target.display()))
            }
            _ => {
                // Only remove the incomplete file that this operation created.
                let _ = fs::remove_file(&target);
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "source changed while archiving",
                ))
            }
        }
    })();
    notes.push(match result {
        Ok(detail) => SourceNote {
            source: display,
            status: "retained".into(),
            detail,
        },
        Err(e) => SourceNote {
            source: display,
            status: "migration_error".into(),
            detail: e.to_string(),
        },
    });
}
fn migrate_legacy_impl(base: &Path, documents: Option<&Path>) -> Vec<SourceNote> {
    static MIGRATION: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = MIGRATION
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let modern = base.join("xjbhouse");
    let legacy = base.join("openhouse");
    let logs = modern.join("logs");
    let mut notes = Vec::new();
    // Copy historical files non-destructively. Never move/replace the active driver logs.
    for name in ["crash-rust.log", "check.log"] {
        copy_legacy(&modern.join(name), &logs.join("legacy-root"), &mut notes);
        copy_legacy(
            &legacy.join(name),
            &logs.join("legacy-openhouse"),
            &mut notes,
        );
    }
    if let Ok(entries) = fs::read_dir(legacy.join("logs")) {
        for entry in entries.flatten() {
            if log_file_name(&entry.file_name().to_string_lossy()) {
                copy_legacy(&entry.path(), &logs.join("legacy-openhouse"), &mut notes);
            }
        }
    }
    if let Some(documents) = documents {
        if let Ok(entries) = fs::read_dir(documents.join("openhouse reports")) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with("openhouse-report-") && name.ends_with(".zip") {
                    copy_legacy(
                        &entry.path(),
                        &logs.join("reports/legacy-driver"),
                        &mut notes,
                    );
                }
            }
        }
    }
    notes
}
pub(crate) fn migrate_legacy() {
    for note in migrate_legacy_impl(&data_base(), documents_dir().as_deref()) {
        if note.status == "migration_error" {
            record("log.migration_error", json!(note));
        }
    }
}

// The diagnostic producer must never wait for disk or an overloaded writer.
// A bounded, per-process queue drops only excess diagnostic records (with a
// recorded counter), never tracking or device data.
// Lower only the dedicated writer or on-demand compression worker, never the
// tracking/USB/telemetry producer threads. Restore pooled thread priority.
struct BackgroundPriority {
    #[cfg(target_os = "windows")]
    previous: Option<i32>,
}
impl BackgroundPriority {
    fn lower() -> Self {
        #[cfg(target_os = "windows")]
        {
            use windows::Win32::System::Threading::{
                GetCurrentThread, GetThreadPriority, SetThreadPriority,
                THREAD_PRIORITY_BELOW_NORMAL,
            };
            let previous = unsafe {
                let thread = GetCurrentThread();
                let prior = GetThreadPriority(thread);
                if prior != i32::MAX
                    && prior > -1
                    && SetThreadPriority(thread, THREAD_PRIORITY_BELOW_NORMAL).is_ok()
                {
                    Some(prior)
                } else {
                    None
                }
            };
            Self { previous }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self {}
        }
    }
}
impl Drop for BackgroundPriority {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        if let Some(prior) = self.previous {
            use windows::Win32::System::Threading::{
                GetCurrentThread, SetThreadPriority, THREAD_PRIORITY,
            };
            unsafe {
                let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY(prior));
            }
        }
    }
}
const APP_LOG_QUEUE_CAPACITY: usize = 256;
const APP_LOG_RECORD_LIMIT: usize = 256 * 1024;
struct AppLog {
    file: File,
    bytes: u64,
}
struct PendingLog {
    at_ms: u64,
    event: String,
    data: Value,
}
enum LogWork {
    Record(PendingLog),
    Flush(std::sync::mpsc::Sender<bool>),
}
struct LogPipe {
    sender: std::sync::mpsc::SyncSender<LogWork>,
    dropped: std::sync::Arc<AtomicU64>,
}
impl LogPipe {
    fn submit(&self, event: &str, data: Value) {
        let work = LogWork::Record(PendingLog {
            at_ms: now_ms(),
            event: event.to_owned(),
            data,
        });
        if self.sender.try_send(work).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
    // On-demand ZIP export/normal shutdown may wait briefly for a consistent
    // snapshot. The telemetry/bridge producer never takes this path.
    fn flush(&self, timeout: std::time::Duration) -> bool {
        use std::sync::mpsc::TrySendError;
        let started = Instant::now();
        let (tx, rx) = std::sync::mpsc::channel();
        let mut work = LogWork::Flush(tx);
        loop {
            match self.sender.try_send(work) {
                Ok(()) => break,
                Err(TrySendError::Full(value)) => {
                    if started.elapsed() >= timeout {
                        return false;
                    }
                    work = value;
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(TrySendError::Disconnected(_)) => return false,
            }
        }
        let left = timeout.saturating_sub(started.elapsed());
        rx.recv_timeout(left).unwrap_or(false)
    }
}
fn open_app_log(dir: &Path) -> io::Result<AppLog> {
    fs::create_dir_all(dir)?;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let name = format!(
        "xjbhouse-ui-{}-{}-{}.jsonl",
        now_ms(),
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    );
    Ok(AppLog {
        file: OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(dir.join(name))?,
        bytes: 0,
    })
}
fn write_app_record(dir: &Path, writer: &mut Option<AppLog>, event: PendingLog) -> bool {
    let Ok(mut line) = serde_json::to_vec(&json!({
        "time_ms_utc":event.at_ms,"pid":std::process::id(),"event":event.event,"data":event.data,
    })) else {
        return false;
    };
    if line.len() > APP_LOG_RECORD_LIMIT {
        return false;
    }
    line.push(b'\n');
    if writer
        .as_ref()
        .is_none_or(|w| w.bytes + line.len() as u64 > 8 * 1024 * 1024)
    {
        *writer = open_app_log(dir).ok();
    }
    let Some(w) = writer.as_mut() else {
        return false;
    };
    if w.file.write_all(&line).is_err() {
        *writer = None;
        return false;
    }
    w.bytes += line.len() as u64;
    true
}
fn write_dropped_notice(dir: &Path, writer: &mut Option<AppLog>, dropped: &AtomicU64) {
    let n = dropped.swap(0, Ordering::AcqRel);
    if n == 0 {
        return;
    }
    if !write_app_record(
        dir,
        writer,
        PendingLog {
            at_ms: now_ms(),
            event: "diagnostics.log_backpressure".into(),
            data: json!({"dropped_records":n,"note":"diagnostic queue full or record could not be persisted; tracking data was not blocked"}),
        },
    ) {
        dropped.fetch_add(n, Ordering::Relaxed);
    }
}
fn start_log_pipe(dir: PathBuf, capacity: usize) -> io::Result<LogPipe> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(capacity);
    let dropped = std::sync::Arc::new(AtomicU64::new(0));
    let worker_dropped = dropped.clone();
    std::thread::Builder::new()
        .name("xjbhouse-diagnostics-writer".into())
        .spawn(move || {
            let _priority = BackgroundPriority::lower();
            // Dedicated background thread; no driver/telemetry/USB thread owns the file.
            let mut writer = None;
            while let Ok(work) = receiver.recv() {
                match work {
                    LogWork::Record(event) => {
                        write_dropped_notice(&dir, &mut writer, &worker_dropped);
                        if !write_app_record(&dir, &mut writer, event) {
                            worker_dropped.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    LogWork::Flush(reply) => {
                        write_dropped_notice(&dir, &mut writer, &worker_dropped);
                        let ok = writer.as_mut().map_or(true, |w| w.file.flush().is_ok())
                            && worker_dropped.load(Ordering::Acquire) == 0;
                        let _ = reply.send(ok);
                    }
                }
            }
            write_dropped_notice(&dir, &mut writer, &worker_dropped);
            if let Some(w) = writer.as_mut() {
                let _ = w.file.flush();
            }
        })?;
    Ok(LogPipe { sender, dropped })
}
static APP_LOG: OnceLock<Option<LogPipe>> = OnceLock::new();
pub(crate) fn record(event: &str, data: Value) {
    // Mocked unit tests never write to the real user's log directory.
    if cfg!(test) {
        return;
    }
    if let Some(pipe) =
        APP_LOG.get_or_init(|| start_log_pipe(logs_dir().join("ui"), APP_LOG_QUEUE_CAPACITY).ok())
    {
        pipe.submit(event, data);
    }
}
pub(crate) fn flush_pending() -> bool {
    if cfg!(test) {
        return true;
    }
    match APP_LOG.get() {
        None => true,
        Some(Some(pipe)) => pipe.flush(std::time::Duration::from_millis(1200)),
        Some(None) => false,
    }
}
fn limited_text(text: &str, max: usize) -> String {
    let mut result = text.chars().take(max).collect::<String>();
    if text.chars().count() > max {
        result.push_str("…");
    }
    result
}
fn fields(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|key| value.get(*key).map(|v| ((*key).into(), v.clone())))
            .collect::<Map<_, _>>(),
    )
}
fn list_fields(value: &Value, keys: &[&str]) -> Value {
    if let Some(list) = value.as_array() {
        Value::Array(list.iter().take(256).map(|v| fields(v, keys)).collect())
    } else {
        Value::Null
    }
}
fn changed(key: &str, data: &Value) -> bool {
    static STATE: OnceLock<Mutex<BTreeMap<String, Value>>> = OnceLock::new();
    let Ok(mut state) = STATE.get_or_init(Default::default).lock() else {
        return false;
    };
    if state.get(key) == Some(data) {
        return false;
    }
    state.insert(key.to_owned(), data.clone());
    true
}
pub(crate) fn ui_messages(entries: Value) {
    if let Some(entries) = entries.as_array() {
        for entry in entries.iter().take(200) {
            let Some(text) = entry.get("text").and_then(Value::as_str) else {
                continue;
            };
            let level = entry.get("level").and_then(Value::as_str).unwrap_or("info");
            record(
                "ui.message",
                json!({"level":limited_text(level,16),"text":limited_text(text,4096),"ui_time_ms_utc":entry.get("time_ms_utc")}),
            );
        }
    }
}
fn action(method: &str) -> bool {
    let prefix = [
        "firmware.",
        "installer.",
        "dongles.",
        "devicetype.",
        "bases.",
        "ble.",
        "devices.",
        "job.",
    ]
    .iter()
    .any(|p| method.starts_with(p));
    prefix
        && ![
            "installer.status",
            "firmware.scan_usb",
            "firmware.scan_all",
            "dongles.snapshot",
            "job.status",
            "job.snapshot",
            "bases.snapshot",
            "ble.snapshot",
            "devicetype.snapshot",
        ]
        .contains(&method)
        && !method.ends_with(".status")
        && !method.ends_with(".list")
}
fn bridge_summary(method: &str, value: &Value) -> Value {
    let mut result = fields(
        value,
        &[
            "running",
            "finished",
            "ok",
            "busy",
            "paused",
            "error",
            "statusText",
            "installed",
            "installedVersion",
            "replaced",
            "steamvrRunning",
            "runningRuntimes",
            "driverFound",
            "driverOutdated",
            "buildTime",
            "hasStockBackup",
            "packageHasDriver",
            "deviceAccessInstalled",
            "steamvrRoot",
            "steamvrSaved",
            "steamvrValid",
            "version",
            "firmware",
            "packagedDongleVersion",
            "minDongleVersion",
            "activeWiredSkipped",
            "serial",
            "slot",
            "target",
            "model",
            "paired",
            "joined",
        ],
    );
    if method == "job.status" || method == "job.snapshot" {
        if let Some(progress) = value.get("progress").and_then(Value::as_f64) {
            result["progress_bucket"] = json!((progress * 10.0).floor() / 10.0);
        }
    }
    if method == "dongles.snapshot" {
        if let Some(list) = value.get("dongles").and_then(Value::as_array) {
            result["dongles"] = Value::Array(
                list.iter()
                    .take(64)
                    .map(|d| {
                        let mut o = fields(
                            d,
                            &[
                                "serial",
                                "boardName",
                                "open",
                                "error",
                                "firmware",
                                "paired",
                                "joined",
                                "slotCount",
                                "pairing",
                                "pairTarget",
                                "joinsHeard",
                                "channelMask",
                                "role",
                            ],
                        );
                        o["slots"] = list_fields(
                            &d["slots"],
                            &[
                                "slot",
                                "used",
                                "active",
                                "serial",
                                "pairId",
                                "model",
                                "radio",
                                "storedRadio",
                            ],
                        );
                        o
                    })
                    .collect(),
            );
        }
    }
    if method.starts_with("firmware.scan") {
        for key in [
            "wiredDevices",
            "wirelessDevices",
            "doormanDongles",
            "boards",
            "baseStations",
            "dfuDevices",
            "uf2Drives",
            "wired",
            "devices",
            "usb",
            "trackers",
            "dongles",
        ] {
            if value.get(key).is_some_and(Value::is_array) {
                result[key] = list_fields(
                    &value[key],
                    &[
                        "serial",
                        "model",
                        "family",
                        "hwid",
                        "vid",
                        "pid",
                        "firmware",
                        "version",
                        "radio",
                        "wiredRadio",
                        "radioVersion",
                        "packagedRadioVersion",
                        "radioNeedsUpdate",
                        "modelName",
                        "known",
                        "boardId",
                        "boardName",
                        "route",
                        "dongle",
                        "slot",
                        "bank",
                        "needsUpdate",
                        "bootloader",
                        "state",
                    ],
                );
            }
        }
    }
    result
}
pub(crate) fn bridge_begin(method: &str, params: &Value) -> Option<(u64, Instant)> {
    if !action(method) {
        return None;
    }
    static ID: AtomicU64 = AtomicU64::new(1);
    let id = ID.fetch_add(1, Ordering::Relaxed);
    record(
        "bridge.request",
        json!({"id":id,"method":method,
        "target":fields(params,&["serial","dongle","target","slot","version","model","family","mode","force","channelMask","type","radio","device","enabled"])}),
    );
    Some((id, Instant::now()))
}
pub(crate) fn bridge_end(
    method: &str,
    ticket: Option<(u64, Instant)>,
    result: &Result<Value, BridgeError>,
) {
    match result {
        Err(e) => {
            let data = json!({"method":method,"error":limited_text(&e.message,4096),"access_denied":e.access_denied});
            if let Some((id, start)) = ticket {
                record(
                    "bridge.error",
                    json!({"id":id,"elapsed_ms":start.elapsed().as_millis(),"result":data}),
                );
            } else if changed(&format!("bridge-error:{method}"), &data) {
                record("bridge.error", data);
            }
        }
        Ok(value) => {
            let tracked = matches!(
                method,
                "installer.status"
                    | "job.status"
                    | "job.snapshot"
                    | "dongles.snapshot"
                    | "firmware.scan_usb"
                    | "firmware.scan_all"
            );
            if ticket.is_none() && !tracked {
                let _ = changed(&format!("bridge-error:{method}"), &Value::Null);
                return;
            }
            let summary = bridge_summary(method, value);
            if let Some((id, start)) = ticket {
                record(
                    "bridge.response",
                    json!({"id":id,"method":method,"elapsed_ms":start.elapsed().as_millis(),"result":summary}),
                );
            } else if matches!(
                method,
                "installer.status"
                    | "job.status"
                    | "job.snapshot"
                    | "dongles.snapshot"
                    | "firmware.scan_usb"
                    | "firmware.scan_all"
            ) && changed(&format!("bridge-state:{method}"), &summary)
            {
                record("bridge.state", json!({"method":method,"state":summary}));
            }
            let _ = changed(&format!("bridge-error:{method}"), &Value::Null);
        }
    }
}
// Device identity/topology is sampled from existing telemetry, not from new hardware IO.
// The caller only checks at most once per two seconds and writes on actual changes.
pub(crate) fn inventory_signature(st: &Value) -> Value {
    json!({
        "room":fields(&st["room"],&["id","settled","epoch"]),
        "devices":list_fields(&st["devices"],&["serial","model","role","hand","connected","enabled","imuDisabled"]),
        "bases":list_fields(&st["bases"],&["serial","channel","mode","placed"]),
        "receivers":list_fields(&st["receivers"],&["serial","kind","slot","connected","paired","linked","firmware","radio","radioIncompatible"]),
        "dongles":list_fields(&st["dongles"],&["serial","role","storedRole","channelMask","homeMask","wiredPolling"]),
        "hmd":fields(&st["hmd"],&["serial","model","trackingSystem","driverVersion","connected","refreshHz"]),
    })
}
pub(crate) fn record_inventory(reason: &str, st: &Value) {
    record(
        "telemetry.inventory",
        json!({
            "reason":reason,"driver_time":st.get("t"),"inventory":inventory_signature(st),
            "device_status":list_fields(&st["devices"],&["serial","battery","charging","state","valid","basesSeen","primary","result"]),
            "base_status":list_fields(&st["bases"],&["serial","seen","status","faults","observations"]),
        }),
    );
}
pub(crate) fn record_tracking_roles(reason: &str) {
    if let Some(config) = tracking_config(&mut Vec::new()) {
        record(
            "tracking.role_snapshot",
            json!({"reason":reason,"trackers":config.get("trackers")}),
        );
    }
}
fn telemetry_snapshot(cache: &TelemetryCache) -> Value {
    let mut result = json!({"connected":cache.connected,"port":cache.port,"hello":cache.hello.as_ref().map(|h|fields(h,&["name","version","protocol","type"])),
        "available":cache.state.is_some(),"note":"Snapshot at export; not historical pose data. Disconnected means no fresh state."});
    if let Some(st) = &cache.state {
        let mut state = fields(st, &["t", "room"]);
        state["devices"] = list_fields(
            &st["devices"],
            &[
                "serial",
                "role",
                "model",
                "hand",
                "connected",
                "enabled",
                "imuDisabled",
                "hidden",
                "battery",
                "charging",
                "state",
                "valid",
                "primary",
                "bases",
                "seeing",
                "basesSeen",
                "result",
                "coverage",
            ],
        );
        state["bases"] = list_fields(
            &st["bases"],
            &[
                "serial",
                "channel",
                "mode",
                "channelObservedAt",
                "lh2",
                "seen",
                "placed",
                "learned",
                "observations",
                "sigma",
                "status",
                "faults",
            ],
        );
        state["receivers"] = list_fields(
            &st["receivers"],
            &[
                "serial",
                "device",
                "connected",
                "wireless",
                "dongle",
                "slot",
                "firmware",
                "model",
                "loss",
                "rssi",
                "battery",
            ],
        );
        state["dongles"] = list_fields(
            &st["dongles"],
            &[
                "serial",
                "role",
                "storedRole",
                "wiredPolling",
                "board",
                "auto",
                "autoMask",
                "pairing",
                "repeaterMask",
                "state",
                "channelMask",
                "homeMask",
                "hopLoss",
                "hopAutoDropTotal",
            ],
        );
        state["hmd"] = fields(
            &st["hmd"],
            &[
                "serial",
                "model",
                "manufacturer",
                "trackingSystem",
                "nativeLighthouse",
                "connected",
                "battery",
                "activity",
                "standby",
                "refreshHz",
                "wireless",
                "displayLatencyMs",
                "driverVersion",
                "resourceRoot",
                "valid",
                "result",
            ],
        );
        state["spaceCalib"] = fields(
            &st["spaceCalib"],
            &[
                "enabled",
                "active",
                "mode",
                "state",
                "refSerial",
                "targetSerial",
                "continuous",
                "progress",
                "samplesCollected",
                "samplesTarget",
                "rmsErrorMm",
                "qualityGrade",
                "lastError",
                "roomId",
            ],
        );
        result["state"] = state;
    }
    result
}

#[derive(Clone)]
struct Candidate {
    archive: String,
    path: PathBuf,
}
fn collect_tree(
    root: &Path,
    current: &Path,
    prefix: &str,
    out: &mut Vec<Candidate>,
    notes: &mut Vec<SourceNote>,
    depth: u32,
) {
    if depth > 12 {
        return;
    }
    let entries = match fs::read_dir(current) {
        Ok(e) => e,
        Err(e) => {
            notes.push(SourceNote {
                source: current.display().to_string(),
                status: "missing_or_unreadable".into(),
                detail: e.to_string(),
            });
            return;
        }
    };
    for entry in entries.flatten() {
        let Ok(ty) = entry.file_type() else {
            continue;
        };
        if ty.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if ty.is_dir() {
            if depth == 0 && name.eq_ignore_ascii_case("reports") {
                continue;
            }
            collect_tree(root, &path, prefix, out, notes, depth + 1);
        } else if ty.is_file() && log_file_name(&name) {
            if let Ok(relative) = path.strip_prefix(root) {
                out.push(Candidate {
                    archive: format!("{prefix}/{}", relative.to_string_lossy().replace('\\', "/")),
                    path,
                });
            }
        }
    }
}
fn related_steamvr(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    crate::steamvr_logs::is_steamvr_log_name(name)
        || matches!(
            n.as_str(),
            "basestation_wireless.txt" | "controller.txt" | "vrhw_steamvr.vdf" | "vrhw_usb.vdf"
        )
        || (n.starts_with("index.") && n.ends_with(".vrstats"))
        || (n.starts_with("vrlink_aftm_") && n.ends_with(".csv"))
}
fn collect_inputs(notes: &mut Vec<SourceNote>) -> Vec<Candidate> {
    let dir = logs_dir();
    let mut files = Vec::new();
    collect_tree(&dir, &dir, "xjbhouse/logs", &mut files, notes, 0);
    for name in ["openhouse.txt", "openhouse.previous.txt"] {
        if !dir.join(name).is_file() {
            notes.push(SourceNote {
                source: dir.join(name).display().to_string(),
                status: "missing".into(),
                detail: "Driver did not retain this file".into(),
            });
        }
    }
    for (source, archive) in [
        (
            data_dir().join("crash-rust.log"),
            dir.join("legacy-root/crash-rust.log"),
        ),
        (
            data_dir().join("check.log"),
            dir.join("legacy-root/check.log"),
        ),
        (
            data_base().join("openhouse/check.log"),
            legacy_logs_dir().join("check.log"),
        ),
        (
            data_base().join("openhouse/crash-rust.log"),
            legacy_logs_dir().join("crash-rust.log"),
        ),
    ] {
        if is_plain_file(&source) && !same_bytes(&source, &archive) {
            files.push(Candidate {
                archive: format!(
                    "xjbhouse/unmigrated/{}/{}",
                    if source.starts_with(data_dir()) {
                        "modern"
                    } else {
                        "legacy"
                    },
                    source.file_name().unwrap().to_string_lossy()
                ),
                path: source,
            });
        }
    }
    // Preserve any legacy logs that could not be copied (different content or permissions)
    // without doubling already-archived identical files.
    let legacy = data_base().join("openhouse");
    if let Ok(entries) = fs::read_dir(legacy.join("logs")) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_plain_file(&path)
                && log_file_name(&name)
                && !same_bytes(&path, &legacy_logs_dir().join(&name))
            {
                files.push(Candidate {
                    archive: format!("xjbhouse/unmigrated-legacy/{name}"),
                    path,
                });
            }
        }
    }
    if let Some(steam_dir) = crate::steamvr_logs::registered_log_dir() {
        match fs::read_dir(&steam_dir) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if related_steamvr(&name) && is_plain_file(&entry.path()) {
                        files.push(Candidate {
                            archive: format!("steamvr/logs/{name}"),
                            path: entry.path(),
                        });
                    }
                }
            }
            Err(e) => notes.push(SourceNote {
                source: steam_dir.display().to_string(),
                status: "unreadable".into(),
                detail: e.to_string(),
            }),
        }
        for name in [
            "vrserver.txt",
            "vrserver.previous.txt",
            "vrcompositor.txt",
            "vrcompositor.previous.txt",
        ] {
            if !steam_dir.join(name).is_file() {
                notes.push(SourceNote {
                    source: steam_dir.join(name).display().to_string(),
                    status: "missing".into(),
                    detail: "SteamVR did not retain this file".into(),
                });
            }
        }
    } else {
        notes.push(SourceNote {
            source: "SteamVR log directory".into(),
            status: "missing".into(),
            detail: "No registered SteamVR log directory".into(),
        });
    }
    files.sort_by(|a, b| a.archive.cmp(&b.archive));
    files
}
fn tracking_config(notes: &mut Vec<SourceNote>) -> Option<Value> {
    for dir in crate::steamvr_logs::registered_config_dirs() {
        let path = dir.join("steamvr.vrsettings");
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(value) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                return Some(
                    json!({"source":path.display().to_string(),"captured_ms_utc":now_ms(),
                    "trackers":value.get("trackers"),"lighthouse":value.get("lighthouse"),"driver_lighthouse":value.get("driver_lighthouse"),
                    "steamvr":fields(&value["steamvr"],&["renderTargetMultiplier","supersampleScale","motionSmoothing","activateMultipleDrivers","requireHmd","forcedDriver","allowDisplayLockedMode","enableHomeApp","showAdvancedSettings"])}),
                );
            }
        }
    }
    notes.push(SourceNote {
        source: "steamvr.vrsettings (tracking subset)".into(),
        status: "missing_or_unreadable".into(),
        detail: "No readable settings".into(),
    });
    None
}

// Classic ZIP: local file headers, raw DEFLATE, data descriptors, central directory.
// Uses the already locked flate2/crc32fast crates; no new runtime DLLs or subprocesses.
fn dos_stamp(ms: u64) -> (u16, u16) {
    let seconds = ms / 1000;
    let mut days = seconds / 86400;
    let mut year = 1970u16;
    let leap = |y: u16| y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    while year <= 2107 {
        let n = if leap(year) { 366 } else { 365 };
        if days < n {
            break;
        }
        days -= n;
        year += 1;
    }
    if year < 1980 || year > 2107 {
        return (0, 33);
    }
    let month_lengths = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1u16;
    for length in month_lengths {
        if days < length {
            break;
        }
        days -= length;
        month += 1;
    }
    let time = ((seconds % 86400 / 3600) as u16) << 11
        | ((seconds % 3600 / 60) as u16) << 5
        | ((seconds % 60 / 2) as u16);
    let date = ((year - 1980) << 9) | (month << 5) | ((days + 1) as u16);
    (time, date)
}
struct ZipEntry {
    name: Vec<u8>,
    crc: u32,
    size: u32,
    compressed: u32,
    offset: u32,
    time: u16,
    date: u16,
}
struct ZipWriter {
    file: File,
    entries: Vec<ZipEntry>,
}
impl ZipWriter {
    fn u16(&mut self, v: u16) -> io::Result<()> {
        self.file.write_all(&v.to_le_bytes())
    }
    fn u32(&mut self, v: u32) -> io::Result<()> {
        self.file.write_all(&v.to_le_bytes())
    }
    fn offset(&mut self) -> io::Result<u32> {
        u32::try_from(self.file.stream_position()?)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "ZIP exceeds 4 GB"))
    }
    fn add(&mut self, name: &str, input: impl Read) -> io::Result<u64> {
        self.add_at(name, input, now_ms())
    }
    fn add_at(&mut self, name: &str, mut input: impl Read, timestamp_ms: u64) -> io::Result<u64> {
        let (time, date) = dos_stamp(timestamp_ms);
        let bytes = name.as_bytes();
        let name_len = u16::try_from(bytes.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
        if self.entries.len() >= 65000 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "too many ZIP entries",
            ));
        }
        let offset = self.offset()?;
        self.u32(0x04034b50)?;
        self.u16(20)?;
        self.u16(0x0808)?;
        self.u16(8)?;
        self.u16(time)?;
        self.u16(date)?;
        self.u32(0)?;
        self.u32(0)?;
        self.u32(0)?;
        self.u16(name_len)?;
        self.u16(0)?;
        self.file.write_all(bytes)?;
        let before = self.offset()?;
        let mut total = 0u64;
        let mut crc = crc32fast::Hasher::new();
        let mut buffer = [0u8; 65536];
        {
            let mut enc = DeflateEncoder::new(&mut self.file, Compression::fast());
            loop {
                let n = input.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                total += n as u64;
                crc.update(&buffer[..n]);
                enc.write_all(&buffer[..n])?;
            }
            enc.finish()?;
        }
        let compressed = self
            .offset()?
            .checked_sub(before)
            .ok_or(io::ErrorKind::InvalidData)?;
        let size = u32::try_from(total).map_err(|_| io::ErrorKind::InvalidData)?;
        let crc = crc.finalize();
        self.u32(0x08074b50)?;
        self.u32(crc)?;
        self.u32(compressed)?;
        self.u32(size)?;
        self.entries.push(ZipEntry {
            name: bytes.to_vec(),
            crc,
            size,
            compressed,
            offset,
            time,
            date,
        });
        Ok(total)
    }
    fn add_json(&mut self, name: &str, value: &Value) -> Result<(), String> {
        let data = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
        self.add(name, data.as_slice()).map_err(|e| e.to_string())?;
        Ok(())
    }
    fn finish(mut self) -> io::Result<()> {
        let start = self.offset()?;
        let entries = std::mem::take(&mut self.entries);
        let count = entries.len() as u16;
        for entry in entries {
            self.u32(0x02014b50)?;
            self.u16(20)?;
            self.u16(20)?;
            self.u16(0x0808)?;
            self.u16(8)?;
            self.u16(entry.time)?;
            self.u16(entry.date)?;
            self.u32(entry.crc)?;
            self.u32(entry.compressed)?;
            self.u32(entry.size)?;
            self.u16(entry.name.len() as u16)?;
            self.u16(0)?;
            self.u16(0)?;
            self.u16(0)?;
            self.u16(0)?;
            self.u32(0)?;
            self.u32(entry.offset)?;
            self.file.write_all(&entry.name)?;
        }
        let len = self
            .offset()?
            .checked_sub(start)
            .ok_or(io::ErrorKind::InvalidData)?;
        self.u32(0x06054b50)?;
        self.u16(0)?;
        self.u16(0)?;
        self.u16(count)?;
        self.u16(count)?;
        self.u32(len)?;
        self.u32(start)?;
        self.u16(0)?;
        self.file.sync_all()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportResult {
    pub file_name: String,
    pub path: String,
    pub directory: String,
    pub included: usize,
    pub skipped: usize,
    pub bytes: u64,
}
fn archive_sources(
    writer: &mut ZipWriter,
    files: Vec<Candidate>,
    notes: &mut Vec<SourceNote>,
) -> Result<(Vec<Value>, u64), String> {
    let mut manifest = Vec::new();
    let mut total = 0u64;
    let mut names = BTreeSet::new();
    for item in files {
        if !names.insert(item.archive.clone()) {
            continue;
        }
        let source = item.path.display().to_string();
        let result = File::open(&item.path).and_then(|f| {
            let m = f.metadata()?;
            Ok((f, m))
        });
        let (file, meta) = match result {
            Ok(v) => v,
            Err(e) => {
                notes.push(SourceNote {
                    source,
                    status: "unreadable".into(),
                    detail: e.to_string(),
                });
                continue;
            }
        };
        if meta.len() > MAX_ARCHIVE_INPUT.saturating_sub(total) || writer.entries.len() >= 64000 {
            notes.push(SourceNote {
                source,
                status: "limit".into(),
                detail: "ZIP size/entry limit; original left intact".into(),
            });
            continue;
        }
        let actual = writer
            .add_at(
                &item.archive,
                file.take(meta.len()),
                modified_ms(&meta).unwrap_or_else(now_ms),
            )
            .map_err(|e| format!("归档失败 {}: {e}", item.archive))?;
        if actual != meta.len() {
            notes.push(SourceNote {
                source: source.clone(),
                status: "changed_during_export".into(),
                detail: format!("read {actual} of {} bytes", meta.len()),
            });
        }
        total += actual;
        manifest.push(json!({"archive":item.archive,"source":source,"bytes":actual,"source_modified_ms_utc":modified_ms(&meta)}));
    }
    Ok((manifest, total))
}
pub(crate) fn export_diagnostics(
    runtime: Value,
    cache: TelemetryCache,
    visible_logs: Value,
) -> Result<ReportResult, String> {
    let _priority = BackgroundPriority::lower();
    let mut notes = migrate_legacy_impl(&data_base(), documents_dir().as_deref());
    if !flush_pending() {
        notes.push(SourceNote {
            source: "XJBHouse desktop log queue".into(),
            status: "log_queue_pending".into(),
            detail: "Writer did not drain within 1.2 s; latest diagnostic records may be pending"
                .into(),
        });
    }
    let dir = reports_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建诊断目录: {e}"))?;
    let files = collect_inputs(&mut notes);
    let config = tracking_config(&mut notes);
    let name = format!("xjbhouse-report-{}-{}.zip", now_ms(), std::process::id());
    let final_path = dir.join(&name);
    let partial = dir.join(format!("{name}.partial"));
    if final_path.exists() {
        return Err("诊断 ZIP 名称已存在，请重试".into());
    }
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&partial)
        .map_err(|e| format!("创建 ZIP 失败: {e}"))?;
    let result = (|| -> Result<(usize, usize), String> {
        let mut writer = ZipWriter {
            file,
            entries: Vec::new(),
        };
        writer.add_json("diagnostics/runtime.json", &runtime)?;
        writer.add_json(
            "diagnostics/telemetry-snapshot.json",
            &telemetry_snapshot(&cache),
        )?;
        if let Some(config) = config {
            writer.add_json("diagnostics/tracking-config.json", &config)?;
        }
        let recent: Vec<Value> = cache
            .logs
            .iter()
            .rev()
            .take(600)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .map(|v| fields(v, &["t", "level", "serial", "text"]))
            .collect();
        writer.add_json("diagnostics/recent-driver-buffer.json", &json!(recent))?;
        if let Some(logs) = visible_logs.as_array() {
            let logs = logs
                .iter()
                .rev()
                .take(600)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|l| fields(l, &["t", "level", "serial", "text"]))
                .collect::<Vec<_>>();
            writer.add_json("diagnostics/recent-ui-buffer.json", &json!(logs))?;
        }
        let (manifest, total) = archive_sources(&mut writer, files, &mut notes)?;
        let included = manifest.len();
        let skipped = notes
            .iter()
            .filter(|n| !["retained"].contains(&n.status.as_str()))
            .count();
        writer.add_json("manifest.json",&json!({"format":1,"generated_ms_utc":now_ms(),"included_original_files":included,"input_bytes":total,"files":manifest,"source_notes":notes,
            "scope":"Existing XJBHouse and legacy logs, relevant SteamVR logs, current runtime/tracking snapshots. No raw recordings or nested ZIPs; local export only."}))?;
        let info=format!("XJBHouse diagnostic bundle\nOriginal files included: {included}\nSource notes requiring attention: {skipped}\nSee manifest.json for source paths and files not available/readable.\nThis is a local snapshot; logs may contain device serials and personal file paths. Review before sharing.\nNo raw motion capture, unrelated Steam logs or previous ZIP archives are packed.\n");
        writer
            .add("info.txt", info.as_bytes())
            .map_err(|e| e.to_string())?;
        writer.finish().map_err(|e| format!("完成 ZIP 失败: {e}"))?;
        Ok((included, skipped))
    })();
    match result {
        Ok((included, skipped)) => {
            if let Err(e) = fs::rename(&partial, &final_path) {
                let _ = fs::remove_file(&partial);
                return Err(format!("保存 ZIP 失败: {e}"));
            }
            Ok(ReportResult {
                file_name: name,
                path: final_path.display().to_string(),
                directory: dir.display().to_string(),
                included,
                skipped,
                bytes: fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0),
            })
        }
        Err(e) => {
            let _ = fs::remove_file(&partial);
            Err(e)
        }
    }
}
pub(crate) fn open_report(file_name: Option<String>) -> Result<String, String> {
    migrate_legacy();
    let dir = reports_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = if let Some(name) = file_name {
        if !(name.starts_with("xjbhouse-report-") || name.starts_with("openhouse-report-"))
            || !name.ends_with(".zip")
            || name.contains(['/', '\\', ':'])
        {
            return Err("不是有效的诊断 ZIP 文件".into());
        }
        let path = dir.join(name);
        if !is_plain_file(&path) {
            return Err("诊断 ZIP 已移动或不存在".into());
        }
        path
    } else {
        let mut candidates = Vec::new();
        for root in [&dir, &dir.join("legacy-driver")] {
            if let Ok(entries) = fs::read_dir(root) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.ends_with(".zip")
                        && (name.starts_with("xjbhouse-report-")
                            || name.starts_with("openhouse-report-"))
                        && is_plain_file(&entry.path())
                    {
                        candidates.push((
                            entry
                                .metadata()
                                .ok()
                                .and_then(|m| m.modified().ok())
                                .unwrap_or(UNIX_EPOCH),
                            entry.path(),
                        ));
                    }
                }
            }
        }
        candidates
            .into_iter()
            .max_by_key(|x| x.0)
            .map(|x| x.1)
            .unwrap_or(dir)
    };
    crate::steamvr_logs::open_known_location(path.clone())?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xjbhouse-diagnostics-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    #[test]
    fn migration_is_non_destructive_and_idempotent() {
        let base = fixture("migration");
        let legacy = base.join("openhouse/logs");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("openhouse.txt"), b"legacy trace").unwrap();
        let active = base.join("xjbhouse/logs");
        fs::create_dir_all(&active).unwrap();
        fs::write(active.join("openhouse.txt"), b"active driver log").unwrap();
        let docs = base.join("Documents/openhouse reports");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("openhouse-report-old.zip"), b"existing report").unwrap();
        let _ = migrate_legacy_impl(&base, Some(&base.join("Documents")));
        let _ = migrate_legacy_impl(&base, Some(&base.join("Documents")));
        assert_eq!(
            fs::read(active.join("openhouse.txt")).unwrap(),
            b"active driver log"
        );
        assert_eq!(
            fs::read(legacy.join("openhouse.txt")).unwrap(),
            b"legacy trace"
        );
        assert_eq!(
            fs::read(active.join("legacy-openhouse/openhouse.txt")).unwrap(),
            b"legacy trace"
        );
        assert_eq!(
            fs::read(active.join("reports/legacy-driver/openhouse-report-old.zip")).unwrap(),
            b"existing report"
        );
        assert_eq!(
            fs::read_dir(active.join("legacy-openhouse"))
                .unwrap()
                .count(),
            1
        );
        // A changed legacy source does not overwrite the earlier archived bytes.
        fs::write(legacy.join("openhouse.txt"), b"new legacy trace").unwrap();
        let _ = migrate_legacy_impl(&base, Some(&base.join("Documents")));
        assert_eq!(
            fs::read(active.join("legacy-openhouse/openhouse.txt")).unwrap(),
            b"legacy trace"
        );
        assert_eq!(
            fs::read_dir(active.join("legacy-openhouse"))
                .unwrap()
                .count(),
            2
        );
    }
    #[test]
    fn no_pose_or_face_stream_in_diagnostic_snapshot() {
        let cache = TelemetryCache {
            connected: true,
            state: Some(json!({
                "t":1.0,"devices":[{"serial":"LHR-1234", "valid":true,"p":[1,2,3],"q":[1,0,0,0],"battery":80}],
                "faceTracking":{"raw":[1,2,3]},"hmd":{"serial":"HMD","p":[4,5,6],"refreshHz":90}
            })),
            ..Default::default()
        };
        let value = telemetry_snapshot(&cache);
        assert_eq!(value["state"]["devices"][0]["serial"], "LHR-1234");
        assert_eq!(value["state"]["devices"][0]["battery"], 80);
        assert!(value["state"]["devices"][0].get("p").is_none());
        assert!(value["state"].get("faceTracking").is_none());
        assert!(value["state"]["hmd"].get("p").is_none());
    }
    #[test]
    fn related_log_filter_excludes_unrelated_steam_logs() {
        assert!(related_steamvr("vrserver.previous.txt"));
        assert!(related_steamvr("vrclient_游戏.txt"));
        assert!(related_steamvr("vrcompositor.txt"));
        assert!(related_steamvr("driver_vrlink.txt"));
        assert!(related_steamvr("vrhw_steamvr.vdf"));
        assert!(!related_steamvr("connection_log.txt"));
        assert!(!related_steamvr("content_log.txt"));
        assert!(!log_file_name("capture.lhraw"));
        assert!(!log_file_name("memory.dmp"));
        assert!(!log_file_name("report.zip"));
    }
    #[test]
    fn zip_writer_emits_headers_descriptors_and_central_directory() {
        let folder = fixture("zip");
        let path = folder.join("fixture.zip");
        let mut z = ZipWriter {
            file: File::create(&path).unwrap(),
            entries: vec![],
        };
        assert_eq!(z.add("logs/追踪.txt", b"test-data".as_slice()).unwrap(), 9);
        assert_eq!(z.add("logs/empty.log", b"".as_slice()).unwrap(), 0);
        z.finish().unwrap();
        let data = fs::read(path).unwrap();
        assert_eq!(&data[..4], &0x04034b50u32.to_le_bytes());
        assert_eq!(
            &data[data.len() - 22..data.len() - 18],
            &0x06054b50u32.to_le_bytes()
        );
        assert_eq!(
            u16::from_le_bytes([data[data.len() - 12], data[data.len() - 11]]),
            2
        );
    }
    #[test]
    #[ignore = "explicit local smoke test; archives existing logs and writes a local diagnostic ZIP"]
    fn export_installed_diagnostics_offline() {
        let r=export_diagnostics(json!({"test_capture":true,"telemetry_connected":false,"note":"offline validation of actual XJBHouse and SteamVR log files"}),TelemetryCache::default(),json!([])).expect("export offline");
        assert!(r.included > 0);
        assert!(Path::new(&r.path).is_file());
        eprintln!(
            "EXPORTED {} | {} original files | {} bytes | {} skipped",
            r.path, r.included, r.bytes, r.skipped
        );
    }
    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "explicit interactive verification of Explorer ZIP selection"]
    fn locate_latest_diagnostics_zip() {
        let path = open_report(None).expect("select latest ZIP");
        assert!(path.ends_with(".zip"));
        eprintln!("SELECTED {path}");
    }
    #[test]
    fn diagnostic_producers_do_not_wait_for_a_stalled_writer() {
        let (sender, _receiver) = std::sync::mpsc::sync_channel(1);
        let pipe = LogPipe {
            sender,
            dropped: std::sync::Arc::new(AtomicU64::new(0)),
        };
        let start = Instant::now();
        for i in 0..10000 {
            pipe.submit("test", json!({"index":i}));
        }
        assert_eq!(pipe.dropped.load(Ordering::Relaxed), 9999);
        eprintln!(
            "Stalled-writer synthetic test: 10000 nonblocking submissions in {:.2} ms",
            start.elapsed().as_secs_f64() * 1000.0
        );
    }
    #[test]
    fn background_writer_flushes_on_explicit_barrier() {
        let folder = fixture("async-writer");
        let pipe = start_log_pipe(folder.clone(), 256).unwrap();
        let start = Instant::now();
        for i in 0..100 {
            pipe.submit("test.event", json!({"index":i}));
        }
        assert!(pipe.flush(std::time::Duration::from_secs(2)));
        let mut events = 0;
        for entry in fs::read_dir(&folder).unwrap().flatten() {
            let text = fs::read_to_string(entry.path()).unwrap();
            for line in text.lines() {
                let v: Value = serde_json::from_str(line).unwrap();
                assert_eq!(v["event"], "test.event");
                events += 1;
            }
        }
        assert_eq!(events, 100);
        eprintln!(
            "Writer test: 100 queued log records flushed in {:.2} ms",
            start.elapsed().as_secs_f64() * 1000.0
        );
    }
}
