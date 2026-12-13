use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn fields(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|key| value.get(*key).map(|v| ((*key).to_owned(), v.clone())))
            .collect::<Map<_, _>>(),
    )
}

fn receivers(snapshot: &Value, detailed: bool) -> Value {
    let mut result = fields(snapshot, &["paused", "busy"]);
    if let Some(list) = snapshot["dongles"].as_array() {
        result["dongles"] = Value::Array(
            list.iter()
                .map(|d| {
                    let mut state = fields(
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
                        ],
                    );
                    if let Some(slots) = d["slots"].as_array() {
                        state["slots"] = Value::Array(
                            slots
                                .iter()
                                .filter(|s| s["used"] == true || s["active"] == true)
                                .map(|s| {
                                    let mut slot = fields(
                                        s,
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
                                    if detailed {
                                        for key in ["pollsPerSec", "lossPercent", "framesPerSec", "rssiDongle"] {
                                            if let Some(value) = s.get(key) {
                                                slot[key] = value.clone();
                                            }
                                        }
                                    }
                                    slot
                                })
                                .collect(),
                        );
                    }
                    state
                })
                .collect(),
        );
    }
    result
}

struct Trace {
    file: File,
    last_action: Instant,
    stop_marker: Option<PathBuf>,
    last_receiver_sample: Option<Instant>,
    last: HashMap<&'static str, Value>,
    job_id: Option<u64>,
    next_line: usize,
    legacy_lines: Vec<Value>,
}

impl Trace {
    fn open(directory: PathBuf, explicit: bool, bridge: Option<&Path>) -> std::io::Result<Self> {
        fs::create_dir_all(&directory)?;
        let name = format!("bridge-{}-{}.jsonl", std::process::id(), timestamp_ms());
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(directory.join(name))?;
        let mut trace = Self {
            file,
            last_action: Instant::now(),
            stop_marker: explicit.then(|| directory.join("finished.marker")),
            last_receiver_sample: None,
            last: HashMap::new(),
            job_id: None,
            next_line: 0,
            legacy_lines: Vec::new(),
        };
        trace.write(
            "capture.open",
            json!({"exe":std::env::current_exe().ok(),"bridge":bridge}),
        );
        Ok(trace)
    }

    fn write(&mut self, event: &str, data: Value) {
        let record = json!({"time_ms":timestamp_ms(), "event":event, "data":data});
        let _ = writeln!(self.file, "{}", record);
    }

    fn changed(&mut self, event: &'static str, value: Value) {
        if self.last.get(event) != Some(&value) {
            self.write(event, value.clone());
            self.last.insert(event, value);
        }
    }

    fn usb_scan(&mut self, data: &Value) {
        let sample = fields(
            data,
            &["busy", "firmwareFolder", "activeWiredSkipped", "wiredDevices"],
        );
        // An unchanged version *after* the job is essential evidence. Only
        // record scans the UI has already done, never acquire another HID handle.
        if self.stop_marker.is_some() {
            self.write("usb.scan", sample);
        } else {
            self.changed("usb.scan", sample);
        }
    }

    fn job(&mut self, data: &Value) {
        let id = data["jobId"].as_u64();
        if matches!((id, self.job_id), (Some(new), Some(old)) if new < old) {
            return; // A delayed poll must not rewind the output cursor.
        }
        if self.job_id != id {
            self.legacy_lines.clear();
            self.next_line = 0;
            self.job_id = id;
        }
        if let Some(lines) = data["logs"].as_array() {
            let offset = data["logOffset"].as_u64().unwrap_or(0) as usize;
            // A trace may start partway through a batch. New bridges supply
            // absolute offsets, so only legacy snapshots need a copy of the text.
            if id.is_none() {
                if !lines.starts_with(&self.legacy_lines) {
                    self.next_line = 0;
                }
                self.legacy_lines.clone_from(lines);
            }
            let first = self.next_line.max(offset);
            let skip = first - offset;
            if skip < lines.len() {
                self.write("job.output", json!({"first":first,"lines":&lines[skip..]}));
                self.next_line = offset.saturating_add(lines.len());
            }
        }
        self.changed(
            "job.state",
            fields(
                data,
                &[
                    "jobId",
                    "running",
                    "finished",
                    "ok",
                    "progress",
                    "statusText",
                    "error",
                    "wiredChecks",
                ],
            ),
        );
    }
}

// Observe the UI's existing calls. A diagnostic session can start before plugging in USB.
pub(super) fn observe(
    method: &str,
    params: &Value,
    response: Option<Result<&Value, &str>>,
    bridge: Option<&Path>,
) {
    let action = matches!(
        method,
        "firmware.flash_wired" | "dongles.pair" | "dongles.stop_pair"
    );
    if !action
        && (!matches!(
            method,
            "job.status" | "firmware.scan_usb" | "firmware.scan_all" | "dongles.snapshot"
        ) || response.is_none())
    {
        return;
    }
    static STATE: OnceLock<Mutex<Option<Trace>>> = OnceLock::new();
    let mut state = STATE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if state.as_ref().is_some_and(|s| {
        s.stop_marker.is_none() && s.last_action.elapsed() > Duration::from_secs(900)
    }) {
        *state = None;
    }
    if state.is_none() {
        let directory = std::env::var_os("XJBHOUSE_WIRED_TRACE_DIR").map(PathBuf::from);
        let explicit = directory.is_some();
        if !explicit && !(method == "firmware.flash_wired" && response.is_none()) {
            return;
        }
        let directory = directory.unwrap_or_else(|| crate::diagnostics::logs_dir().join("wired-pair"));
        *state = Trace::open(directory, explicit, bridge).ok();
    }
    let Some(trace) = state.as_mut() else { return };
    if trace.stop_marker.as_ref().is_some_and(|p| p.exists()) {
        return;
    }
    if action {
        trace.last_action = Instant::now();
        if response.is_none() {
            if method == "firmware.flash_wired" && trace.job_id.is_none() {
                trace.legacy_lines.clear();
                trace.next_line = 0;
                trace.last.remove("job.state");
            }
            trace.write("request", json!({"method":method,"params":params}));
        }
    }
    match response {
        None => {}
        Some(Err(error)) => trace.write("bridge.error", json!({"method":method,"error":error})),
        Some(Ok(data)) => match method {
            "job.status" => trace.job(data),
            "firmware.scan_usb" | "firmware.scan_all" => trace.usb_scan(data),
            "dongles.snapshot" => {
                // An unchanged receiver during the pairing window is also an observation.
                if trace
                    .last_receiver_sample
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(5))
                {
                    trace.last.remove("receiver.snapshot");
                    trace.last_receiver_sample = Some(Instant::now());
                }
                let detailed = trace.stop_marker.is_some();
                trace.changed("receiver.snapshot", receivers(data, detailed));
            }
            _ => {
                trace.write(
                    "reply",
                    json!({"method":method,"ok":true,
                    "state":fields(data, &["jobId","running","finished","ok","error","wiredChecks"])}),
                );
                if method == "firmware.flash_wired" {
                    trace.job(data);
                }
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_test_keeps_identical_readbacks_without_changing_normal_logging() {
        for explicit in [true, false] {
            let dir = std::env::temp_dir().join(format!(
                "xjb-wire-samples-{}-{}-{explicit}", std::process::id(), timestamp_ms()
            ));
            let mut trace = Trace::open(dir.clone(), explicit, None).unwrap();
            let usb = json!({"wiredDevices":[{"serial":"LHR-A","radioVersion":45}]});
            trace.usb_scan(&usb);
            trace.usb_scan(&usb);
            drop(trace);
            let path = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
            let raw = fs::read_to_string(&path).unwrap();
            assert_eq!(raw.matches("usb.scan").count(), if explicit { 2 } else { 1 });
            fs::remove_file(path).unwrap();
            fs::remove_dir(dir).unwrap();
        }
    }

    #[test]
    fn logs_are_indexed_by_job_across_incremental_and_full_responses() {
        let dir = std::env::temp_dir().join(format!(
            "xjb-wire-trace-slices-{}-{}", std::process::id(), timestamp_ms()
        ));
        let mut trace = Trace::open(dir.clone(), true, None).unwrap();
        trace.job(&json!({"jobId":1,"logs":["same"]}));
        trace.job(&json!({"jobId":1,"logOffset":1,"logs":["next"]}));
        trace.job(&json!({"jobId":1,"logOffset":1,"logs":["next","end"]}));
        trace.job(&json!({"jobId":1,"logs":["same","next","end"]}));
        trace.job(&json!({"jobId":2,"logs":["same"]}));
        trace.job(&json!({"jobId":1,"logs":["stale"]}));
        trace.job(&json!({"jobId":3,"logOffset":9,"logs":["tail"]}));
        trace.job(&json!({"jobId":3,"logOffset":9,"logs":["tail"]}));
        drop(trace);
        let path = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        let output: Vec<_> = fs::read_to_string(&path).unwrap().lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .filter(|v| v["event"] == "job.output")
            .map(|v| v["data"].clone()).collect();
        assert_eq!(output, vec![
            json!({"first":0,"lines":["same"]}), json!({"first":1,"lines":["next"]}),
            json!({"first":2,"lines":["end"]}), json!({"first":0,"lines":["same"]}),
            json!({"first":9,"lines":["tail"]}),
        ]);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn captures_tool_output_once_and_distinguishes_live_from_stored_version() {
        let dir = std::env::temp_dir().join(format!(
            "xjb-wire-trace-test-{}-{}",
            std::process::id(),
            timestamp_ms()
        ));
        let mut trace = Trace::open(dir.clone(), true, None).unwrap();
        let running = json!({"running":true,"logs":["sending"]});
        trace.job(&running);
        trace.job(&running);
        trace.job(&json!({"running":false,"finished":true,"ok":true,"logs":["sending","Done"]}));
        let data = json!({"dongles":[{"serial":"D","pairing":true,"slots":[
            {"slot":0,"used":true,"active":false,"radio":0,"storedRadio":45,"pollsPerSec":0},
            {"slot":1,"used":false,"active":false}
        ]}]});
        assert!(receivers(&data, false)["dongles"][0]["slots"][0].get("pollsPerSec").is_none());
        trace.changed("receiver.snapshot", receivers(&data, true));
        drop(trace);
        let path = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
        let records: Vec<Value> = fs::read_to_string(&path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let outputs: Vec<_> = records
            .iter()
            .filter(|v| v["event"] == "job.output")
            .collect();
        assert_eq!(outputs.len(), 2);
        assert_eq!(outputs[1]["data"], json!({"first":1,"lines":["Done"]}));
        let slot = &records.last().unwrap()["data"]["dongles"][0]["slots"];
        assert_eq!(slot.as_array().unwrap().len(), 1);
        assert_eq!(slot[0]["radio"], 0);
        assert_eq!(slot[0]["storedRadio"], 45);
        assert_eq!(slot[0]["pollsPerSec"], 0);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
