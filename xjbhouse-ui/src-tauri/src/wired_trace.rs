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

fn receivers(snapshot: &Value) -> Value {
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
                                    fields(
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
                                    )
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
    job_lines: Vec<Value>,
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
            job_lines: Vec::new(),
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

    fn job(&mut self, data: &Value) {
        if let Some(lines) = data["logs"].as_array() {
            let start = if lines.starts_with(&self.job_lines) {
                self.job_lines.len()
            } else {
                0
            };
            if start < lines.len() {
                self.write("job.output", json!({"first":start,"lines":&lines[start..]}));
            }
            self.job_lines.clone_from(lines);
        }
        self.changed(
            "job.state",
            fields(
                data,
                &[
                    "running",
                    "finished",
                    "ok",
                    "progress",
                    "statusText",
                    "error",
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
            if method == "firmware.flash_wired" {
                trace.job_lines.clear();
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
            "firmware.scan_usb" | "firmware.scan_all" => trace.changed(
                "usb.scan",
                fields(
                    data,
                    &[
                        "busy",
                        "firmwareFolder",
                        "activeWiredSkipped",
                        "wiredDevices",
                    ],
                ),
            ),
            "dongles.snapshot" => {
                // An unchanged receiver during the pairing window is also an observation.
                if trace
                    .last_receiver_sample
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(5))
                {
                    trace.last.remove("receiver.snapshot");
                    trace.last_receiver_sample = Some(Instant::now());
                }
                trace.changed("receiver.snapshot", receivers(data));
            }
            _ => {
                trace.write(
                    "reply",
                    json!({"method":method,"ok":true,
                    "state":fields(data, &["running","finished","ok","error"])}),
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
            {"slot":0,"used":true,"active":false,"radio":0,"storedRadio":45},
            {"slot":1,"used":false,"active":false}
        ]}]});
        trace.changed("receiver.snapshot", receivers(&data));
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
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
