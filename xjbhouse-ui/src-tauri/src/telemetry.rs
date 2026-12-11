use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};

type Reply = oneshot::Sender<Result<(), String>>;
const MAX_FRAME: usize = 8 << 20;

pub const DEFAULT_TELEMETRY_PORT: u16 = 36840;
pub const MAX_CONNECT_LOG_REPLAY: usize = 80;
const MAX_LOG_BACKLOG: usize = 240;

#[derive(Debug, Clone, PartialEq)]
pub struct InterferenceAlert {
    pub dongle: String,
    pub short_id: String,
    pub avg_loss: f64,
}

/// Near-field RF interference detector (ported from upstream openhouse e88370f):
/// strong bidirectional RSSI (>= -60 dBm) combined with sustained high packet loss
/// (30 s EMA >= 20%) indicates nearby 2.4 GHz interference (router / USB 3 port / speaker)
/// rather than range. Rate-limited to at most one alert every 15 minutes.
pub struct InterferenceMonitor {
    loss_avg: HashMap<String, f64>,
    loss_seen: HashMap<String, f64>,
    last_t: Option<f64>,
    last_told: f64,
}

impl Default for InterferenceMonitor {
    fn default() -> Self {
        Self::new()
    }
}

impl InterferenceMonitor {
    const LOSS_THRESHOLD: f64 = 20.0;
    const STRONG_RSSI_DBM: i64 = -60;
    const COOLDOWN_SECS: f64 = 15.0 * 60.0;
    const TAU_SECS: f64 = 30.0;
    const STALE_SECS: f64 = 10.0;

    pub fn new() -> Self {
        Self {
            loss_avg: HashMap::new(),
            loss_seen: HashMap::new(),
            last_t: None,
            last_told: -1e9,
        }
    }

    pub fn reset(&mut self) {
        self.loss_avg.clear();
        self.loss_seen.clear();
        self.last_t = None;
    }

    pub fn update(&mut self, state: &Value, now_secs: f64) -> Vec<InterferenceAlert> {
        let prev_t = self.last_t.unwrap_or(now_secs);
        let dt = (now_secs - prev_t).clamp(0.0, 5.0);
        self.last_t = Some(now_secs);
        if dt <= 0.0 {
            return Vec::new();
        }

        let Some(receivers) = state.get("receivers").and_then(Value::as_array) else {
            return Vec::new();
        };

        let mut dongles: HashMap<String, (usize, f64)> = HashMap::new();
        for r in receivers {
            let serial = r.get("serial").and_then(Value::as_str).unwrap_or("");
            let is_doorman = serial.starts_with("OHDG-")
                || r.get("kind").and_then(Value::as_str) == Some("openhouse");
            if !is_doorman || serial.is_empty() {
                continue;
            }
            let connected = match r.get("connected") {
                Some(Value::String(s)) => !s.trim().is_empty(),
                Some(Value::Bool(b)) => *b,
                _ => false,
            };
            if !connected {
                continue;
            }
            let loss = match r.get("loss").and_then(Value::as_f64) {
                Some(v) if v >= 0.0 && v.is_finite() => v,
                _ => continue,
            };
            let Some(rssi_arr) = r.get("rssi").and_then(Value::as_array) else {
                continue;
            };
            if rssi_arr.len() < 2 {
                continue;
            }
            let rssi_dongle = rssi_arr[0].as_i64().unwrap_or(0);
            let rssi_device = rssi_arr[1].as_i64().unwrap_or(0);
            if rssi_dongle == 0
                || rssi_dongle < Self::STRONG_RSSI_DBM
                || rssi_device == 0
                || rssi_device < Self::STRONG_RSSI_DBM
            {
                continue;
            }
            let dongle_id = serial
                .split(['/', ':'])
                .next()
                .unwrap_or(serial)
                .to_string();
            let entry = dongles.entry(dongle_id).or_insert((0, 0.0));
            entry.0 += 1;
            entry.1 += loss;
        }

        // Prune dongles that have been quiet/unplugged for > 10 s before integrating new samples.
        self.loss_avg.retain(|k, _| {
            let keep = self
                .loss_seen
                .get(k)
                .map(|&seen| now_secs - seen <= Self::STALE_SECS)
                .unwrap_or(false);
            if !keep {
                self.loss_seen.remove(k);
            }
            keep
        });

        let alpha = 1.0 - (-dt / Self::TAU_SECS).exp();
        let mut alerts = Vec::new();
        let mut ordered: Vec<(String, (usize, f64))> = dongles.into_iter().collect();
        ordered.sort_by(|a, b| a.0.cmp(&b.0));

        for (dongle, (strong, loss_sum)) in ordered {
            let avg = self.loss_avg.entry(dongle.clone()).or_insert(0.0);
            *avg += alpha * (loss_sum / (strong as f64) - *avg);
            let avg_val = *avg;
            self.loss_seen.insert(dongle.clone(), now_secs);
            if strong >= 1
                && avg_val >= Self::LOSS_THRESHOLD
                && now_secs - self.last_told >= Self::COOLDOWN_SECS
            {
                self.last_told = now_secs;
                let short_id = dongle
                    .strip_prefix("OHDG-")
                    .unwrap_or(&dongle)
                    .chars()
                    .take(4)
                    .collect::<String>();
                alerts.push(InterferenceAlert {
                    dongle,
                    short_id,
                    avg_loss: avg_val,
                });
            }
        }

        alerts
    }
}

pub fn select_replay_logs(logs: &VecDeque<Value>, max_entries: usize) -> Vec<Value> {
    logs.iter().rev().take(max_entries).rev().cloned().collect()
}

fn flush_replay_logs(
    cache: &Arc<Mutex<TelemetryCache>>,
    app: &Option<AppHandle>,
    replay_pending: &mut bool,
) {
    if !*replay_pending {
        return;
    }
    *replay_pending = false;
    if let Some(h) = app {
        let to_emit = cache
            .lock()
            .map(|c| select_replay_logs(&c.logs, MAX_CONNECT_LOG_REPLAY))
            .unwrap_or_default();
        for entry in to_emit {
            let _ = h.emit("xjb://telemetry-log", &entry);
        }
    }
}

pub fn resolve_telemetry_port() -> u16 {
    if let Ok(raw) = std::env::var("LH_TELEMETRY_PORT") {
        if let Ok(p) = raw.trim().parse::<u16>() {
            if p > 0 {
                return p;
            }
        }
    }
    DEFAULT_TELEMETRY_PORT
}

#[derive(Default, Clone, Serialize)]
pub struct TelemetryCache {
    pub connected: bool,
    pub port: u16,
    pub hello: Option<Value>,
    pub state: Option<Value>,
    pub logs: VecDeque<Value>,
    pub last_reply: Option<Value>,
}

pub(crate) fn merge_delta_state(
    frame: &mut Value,
    last_settings: &mut Option<Value>,
    last_face_config: &mut Option<Value>,
) {
    let Some(obj) = frame.as_object_mut() else {
        return;
    };
    if let Some(settings) = obj.get("settings") {
        if settings.is_object() {
            *last_settings = Some(settings.clone());
        }
    } else if let Some(cached) = last_settings.as_ref() {
        obj.insert("settings".to_string(), cached.clone());
    }

    if let Some(ft) = obj.get_mut("faceTracking").and_then(Value::as_object_mut) {
        if let Some(cfg) = ft.get("config") {
            if cfg.is_object() {
                *last_face_config = Some(cfg.clone());
            }
        } else if let Some(cached_cfg) = last_face_config.as_ref() {
            ft.insert("config".to_string(), cached_cfg.clone());
        }
    }
}

#[derive(Clone)]
pub struct TelemetryHub {
    cache: Arc<Mutex<TelemetryCache>>,
    cmd_tx: Arc<Mutex<Option<mpsc::Sender<String>>>>,
    pending: Arc<Mutex<HashMap<u64, Reply>>>,
    next_id: Arc<AtomicU64>,
    ui_visible: Arc<AtomicBool>,
}

impl TelemetryHub {
    pub fn new(port: u16) -> Self {
        let mut init = TelemetryCache::default();
        init.port = port;
        Self {
            cache: Arc::new(Mutex::new(init)),
            cmd_tx: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicU64::new(1)),
            ui_visible: Arc::new(AtomicBool::new(true)),
        }
    }

    pub fn status_brief(&self) -> (u16, bool) {
        self.cache
            .lock()
            .map(|g| (g.port, g.connected))
            .unwrap_or((DEFAULT_TELEMETRY_PORT, false))
    }

    pub fn set_ui_visible(&self, visible: bool, app: Option<&AppHandle>) {
        let prev = self.ui_visible.swap(visible, Ordering::AcqRel);
        if visible != prev {
            if let Some(h) = app {
                let _ = h.emit("xjb://ui-visibility", json!({ "visible": visible }));
                if visible {
                    let latest = self.cache.lock().ok().and_then(|c| c.state.clone());
                    if let Some(st) = latest {
                        let _ = h.emit("xjb://telemetry-state", &st);
                    }
                }
            }
        }
    }

    pub fn snapshot(&self) -> TelemetryCache {
        self.cache
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub async fn send_command(&self, cmd: Value, wait_for_reply: bool) -> Result<u64, String> {
        if !wait_for_reply { return self.enqueue(cmd, None); }
        let (tx, rx) = oneshot::channel();
        let id = self.enqueue(cmd, Some(tx))?;
        let result = tokio::time::timeout(Duration::from_secs(8), rx).await;
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        result.map_err(|_| "等待驱动回执超时，请核对当前状态".to_string())?
            .map_err(|_| "驱动连接已关闭，请核对当前状态".to_string())??;
        Ok(id)
    }

    fn enqueue(&self, mut cmd: Value, reply: Option<Reply>) -> Result<u64, String> {
        let slot = self
            .cmd_tx
            .lock()
            .map_err(|_| "锁状态异常".to_string())?;
        let tx = slot.as_ref()
            .ok_or_else(|| "SteamVR 驱动遥测服务未连接 (127.0.0.1:36840)".to_string())?;

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Some(obj) = cmd.as_object_mut() {
            obj.insert("type".to_string(), json!("command"));
            obj.insert("id".to_string(), json!(id));
        } else {
            return Err("命令必须是 JSON 对象".to_string());
        }

        let mut line = serde_json::to_string(&cmd).map_err(|e| e.to_string())?;
        line.push('\n');
        if line.len() > 64 * 1024 { return Err("该命令超过驱动单帧大小限制".into()); }
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sender) = reply {
            pending.retain(|_, s| !s.is_closed());
            if pending.len() >= 128 { return Err("等待回执的命令过多，请稍后重试".into()); }
            pending.insert(id, sender);
        }
        if tx.try_send(line).is_err() {
            pending.remove(&id);
            return Err("遥测发送队列已满或连接已关闭".into());
        }
        Ok(id)
    }

    pub fn spawn_worker(&self, app: Option<AppHandle>) {
        let (port, _) = self.status_brief();
        let cache = self.cache.clone();
        let cmd_slot = self.cmd_tx.clone();
        let pending = self.pending.clone();
        let ui_visible = self.ui_visible.clone();

        tauri::async_runtime::spawn(async move {
            let addr = format!("127.0.0.1:{}", port);
            loop {
                match TcpStream::connect(&addr).await {
                    Ok(stream) => {
                        let _ = stream.set_nodelay(true);
                        let (read_half, mut write_half) = stream.into_split();
                        let (tx, mut rx) = mpsc::channel::<String>(128);
                        // Negotiate delta telemetry (omit unchanged static settings & faceTracking.config).
                        let _ = tx.try_send("{\"type\":\"caps\",\"delta\":true}\n".to_string());

                        if let Ok(mut slot) = cmd_slot.lock() {
                            *slot = Some(tx);
                        }
                        if let Ok(mut c) = cache.lock() {
                            c.connected = true;
                            c.logs.clear();
                        }
                        crate::diagnostics::record("telemetry.connection",json!({"connected":true,"port":port}));
                        crate::diagnostics::record_tracking_roles("telemetry_connected");
                        if let Some(h) = &app {
                            let _ = h.emit("xjb://telemetry-status", json!({"connected": true, "port": port}));
                        }

                        let writer_task = tokio::spawn(async move {
                            while let Some(line) = rx.recv().await {
                                if write_half.write_all(line.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                        });

                        let mut reader = BufReader::new(read_half);
                        let mut line = Vec::new();
                        let mut replay_pending = true;
                        let mut interference = InterferenceMonitor::new();
                        let mut calib_audio_mon = crate::calib_audio::CalibStateAudioMonitor::new();
                        let mono_origin = Instant::now();
                        let mut last_settings: Option<Value> = None;
                        let mut last_face_config: Option<Value> = None;
                        let mut last_inventory_sample: Option<Instant> = None;
                        let mut last_inventory: Option<Value> = None;
                        loop {
                            // read_until is cancellation safe: a replay timeout retains partial bytes.
                            let remaining = MAX_FRAME + 1 - line.len();
                            let mut limited = (&mut reader).take(remaining as u64);
                            let next_line = if replay_pending {
                                tokio::select! {
                                    res = limited.read_until(b'\n', &mut line) => Some(res),
                                    _ = tokio::time::sleep(Duration::from_millis(80)) => None,
                                }
                            } else {
                                Some(limited.read_until(b'\n', &mut line).await)
                            };

                            match next_line {
                                None => {
                                    flush_replay_logs(&cache, &app, &mut replay_pending);
                                    continue;
                                }
                                Some(Ok(n)) if n > 0 && line.len() <= MAX_FRAME && line.last() == Some(&b'\n') => {}
                                _ => break,
                            }
                            let frame = serde_json::from_slice::<Value>(&line);
                            line.clear();
                            let Ok(mut frame) = frame else { continue };
                            let kind = frame
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();

                            match kind.as_str() {
                                "hello" => {
                                    crate::diagnostics::record("telemetry.hello",json!({"name":frame.get("name"),"version":frame.get("version"),"protocol":frame.get("protocol")}));
                                    if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-hello", &frame);
                                    }
                                    if let Ok(mut c) = cache.lock() {
                                        c.hello = Some(frame);
                                    }
                                }
                                "state" => {
                                    flush_replay_logs(&cache, &app, &mut replay_pending);
                                    merge_delta_state(
                                        &mut frame,
                                        &mut last_settings,
                                        &mut last_face_config,
                                    );
                                    if last_inventory_sample.is_none_or(|t|t.elapsed()>=Duration::from_secs(2)) {
                                        last_inventory_sample=Some(Instant::now());
                                        let inventory=crate::diagnostics::inventory_signature(&frame);
                                        if last_inventory.as_ref()!=Some(&inventory) {
                                            crate::diagnostics::record_inventory("changed",&frame);
                                            last_inventory=Some(inventory);
                                        }
                                    }
                                    crate::calib_audio::update_hmd_audio_hint(&frame);
                                    if let Some(cue) = calib_audio_mon.update(&frame) {
                                        let is_overlay_proc = app
                                            .as_ref()
                                            .and_then(|h| {
                                                h.try_state::<crate::AppState>()
                                                    .map(|st| st.launch.overlay_mode)
                                            })
                                            .unwrap_or(false);
                                        // Deduplicate across Desktop + VR Overlay processes while guaranteeing playback
                                        // even if SteamVR Dashboard is closed or Desktop window is minimized.
                                        let owns_bg_cue = is_overlay_proc
                                            || !crate::vr_overlay::is_overlay_process_running();
                                        if owns_bg_cue && crate::calib_audio::is_sound_enabled_fresh() {
                                            crate::calib_audio::play_calib_sound(cue);
                                        }
                                    }
                                    if let Some(h) = &app {
                                        if ui_visible.load(Ordering::Acquire) {
                                            let _ = h.emit("xjb://telemetry-state", &frame);
                                        }
                                        let alerts = interference
                                            .update(&frame, mono_origin.elapsed().as_secs_f64());
                                        for alert in alerts {
                                            let _ = h.emit(
                                                "xjb://rf-interference",
                                                json!({
                                                    "dongle": alert.dongle,
                                                    "shortId": alert.short_id,
                                                    "avgLoss": alert.avg_loss,
                                                }),
                                            );
                                            if let Some(st) = h.try_state::<crate::AppState>() {
                                                let suppress_desktop =
                                                    st.launch.initial_page.is_some();
                                                let title = format!(
                                                    "Doorman 接收器 {} 检测到近场射频干扰",
                                                    alert.short_id
                                                );
                                                let body = format!(
                                                    "近场信号良好但平均丢包达 {:.0}%，建议远离路由器、USB 3.0 端口及无线音箱，点击查看信道分析。",
                                                    alert.avg_loss
                                                );
                                                let vr_text = format!(
                                                    "Doorman 接收器 {} 检测到近场 2.4GHz 干扰（丢包 {:.0}%），请远离路由器或 USB 3.0 端口",
                                                    alert.short_id, alert.avg_loss
                                                );
                                                let app_handle = h.clone();
                                                let bridge = st.bridge.clone();
                                                let vr = st.vr.clone();
                                                tauri::async_runtime::spawn_blocking(move || {
                                                    crate::notify::notify_user(
                                                        Some(&app_handle),
                                                        &bridge,
                                                        vr.is_running(),
                                                        suppress_desktop,
                                                        &title,
                                                        &body,
                                                        Some(&vr_text),
                                                        false,
                                                        None,
                                                        Some("rf"),
                                                    );
                                                });
                                            }
                                        }
                                    }
                                    if let Ok(mut c) = cache.lock() {
                                        c.state = Some(frame);
                                    }
                                }
                                "log" => {
                                    if let Ok(mut c) = cache.lock() {
                                        c.logs.push_back(frame.clone());
                                        while c.logs.len() > MAX_LOG_BACKLOG {
                                            c.logs.pop_front();
                                        }
                                    }
                                    if !replay_pending {
                                        if let Some(h) = &app {
                                            let _ = h.emit("xjb://telemetry-log", &frame);
                                        }
                                    }
                                }
                                "reply" => {
                                    if frame["ok"] == false { crate::diagnostics::record("telemetry.reply_error", json!({"id":frame.get("id"),"error":frame.get("error")})); }
                                    flush_replay_logs(&cache, &app, &mut replay_pending);
                                    if let Ok(mut c) = cache.lock() {
                                        c.last_reply = Some(frame.clone());
                                    }
                                    let waiter = frame["id"].as_u64().and_then(|id| {
                                        pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id)
                                    });
                                    if let Some(sender) = waiter {
                                        let result = if frame["ok"] == true { Ok(()) } else {
                                            Err(frame["error"].as_str().unwrap_or("驱动拒绝指令").to_string())
                                        };
                                        let _ = sender.send(result);
                                    } else if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-reply", &frame);
                                    }
                                }
                                _ => {}
                            }
                        }

                        flush_replay_logs(&cache, &app, &mut replay_pending);
                        writer_task.abort();
                        if let Ok(mut slot) = cmd_slot.lock() {
                            *slot = None;
                            pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
                        }
                        let last_state = cache.lock().ok().and_then(|mut c| {
                            c.connected=false;
                            c.state.take()
                        });
                        if let Some(st)=last_state.as_ref() { crate::diagnostics::record_inventory("disconnect_last_observed",st); }
                        crate::diagnostics::record("telemetry.connection",json!({"connected":false,"port":port}));
                        if let Some(h) = &app {
                            let _ = h.emit("xjb://telemetry-status", json!({"connected": false, "port": port}));
                        }
                    }
                    Err(_) => {
                        if let Ok(mut c) = cache.lock() {
                            c.connected = false;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn parses_ndjson_and_dispatches_commands() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let hello = format!(
                "{{\"type\":\"hello\",\"protocol\":1,\"name\":\"xjbhouse\",\"version\":\"{}\"}}\n",
                env!("CARGO_PKG_VERSION")
            );
            sock.write_all(hello.as_bytes()).await.unwrap();
            sock.write_all(b"{\"type\":\"state\",\"t\":1.25,\"room\":{\"settled\":true}}\n")
                .await
                .unwrap();
            let mut reader = BufReader::new(sock);
            let mut cmd_line = String::new();
            reader.read_line(&mut cmd_line).await.unwrap();
            let v: Value = serde_json::from_str(&cmd_line).unwrap();
            assert_eq!(v["type"], "command");
            assert_eq!(v["cmd"], "resetRoom");
        });

        let hub = TelemetryHub::new(port);
        // Connect manually inside tokio runtime test
        let addr = format!("127.0.0.1:{}", port);
        let stream = TcpStream::connect(&addr).await.unwrap();
        let (rh, mut wh) = stream.into_split();
        let (tx, mut rx) = mpsc::channel::<String>(128);
        *hub.cmd_tx.lock().unwrap() = Some(tx);

        tokio::spawn(async move {
            while let Some(l) = rx.recv().await {
                let _ = wh.write_all(l.as_bytes()).await;
            }
        });

        let mut lines = BufReader::new(rh).lines();
        let l1 = lines.next_line().await.unwrap().unwrap();
        let f1: Value = serde_json::from_str(&l1).unwrap();
        assert_eq!(f1["name"], "xjbhouse");

        let id = hub.send_command(json!({"cmd": "resetRoom"}), false).await.unwrap();
        assert_eq!(id, 1);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn waited_commands_report_rejection_and_disconnect() {
        let hub = TelemetryHub::new(0);
        let (tx, mut commands) = mpsc::channel(8);
        *hub.cmd_tx.lock().unwrap() = Some(tx);
        let send = |hub: TelemetryHub| tokio::spawn(async move {
            hub.send_command(json!({"cmd": "faceTracking"}), true).await
        });
        let first = send(hub.clone());
        let line = commands.recv().await.unwrap();
        let id = serde_json::from_str::<Value>(&line).unwrap()["id"].as_u64().unwrap();
        let waiter = hub.pending.lock().unwrap().remove(&id).unwrap();
        waiter.send(Err("save failed".into())).unwrap();
        assert_eq!(first.await.unwrap().unwrap_err(), "save failed");
        let second = send(hub.clone());
        commands.recv().await.unwrap();
        hub.pending.lock().unwrap().clear();
        assert!(second.await.unwrap().is_err());
        assert!(hub.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn select_replay_logs_caps_at_last_80_in_chronological_order() {
        let mut logs = VecDeque::new();
        for i in 0..250 {
            logs.push_back(json!({"type": "log", "seq": i}));
        }
        let capped = select_replay_logs(&logs, MAX_CONNECT_LOG_REPLAY);
        assert_eq!(capped.len(), 80);
        assert_eq!(capped.first().unwrap()["seq"], 170);
        assert_eq!(capped.last().unwrap()["seq"], 249);

        let mut short = VecDeque::new();
        for i in 0..12 {
            short.push_back(json!({"type": "log", "seq": i}));
        }
        let short_capped = select_replay_logs(&short, MAX_CONNECT_LOG_REPLAY);
        assert_eq!(short_capped.len(), 12);
        assert_eq!(short_capped.first().unwrap()["seq"], 0);
        assert_eq!(short_capped.last().unwrap()["seq"], 11);
    }

    #[test]
    fn interference_monitor_triggers_on_sustained_strong_signal_loss_with_cooldown() {
        let mut mon = InterferenceMonitor::new();
        let high_loss_strong = json!({
            "type": "state",
            "receivers": [
                {
                    "serial": "OHDG-A1B2C3D4/0",
                    "kind": "openhouse",
                    "connected": "LHR-0001",
                    "loss": 35.0,
                    "rssi": [-50, -52]
                }
            ]
        });

        // Initial sample initializes clock, never alerts immediately.
        assert!(mon.update(&high_loss_strong, 100.0).is_empty());

        // Weak signal (-72 dBm) should NOT be treated as near-field interference.
        let weak_signal = json!({
            "type": "state",
            "receivers": [
                {
                    "serial": "OHDG-A1B2C3D4/0",
                    "kind": "openhouse",
                    "connected": "LHR-0001",
                    "loss": 45.0,
                    "rssi": [-72, -55]
                }
            ]
        });
        assert!(mon.update(&weak_signal, 102.0).is_empty());

        // Sustained strong-signal high loss over ~30 s crosses 20% EMA and triggers once.
        let mut fired = Vec::new();
        let mut t = 103.0;
        for _ in 0..40 {
            fired.extend(mon.update(&high_loss_strong, t));
            t += 1.0;
        }
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].dongle, "OHDG-A1B2C3D4");
        assert_eq!(fired[0].short_id, "A1B2");
        assert!(fired[0].avg_loss >= 20.0);

        // Within 15 min cooldown: must not re-fire.
        assert!(mon.update(&high_loss_strong, t + 1.0).is_empty());
        assert!(mon.update(&high_loss_strong, t + 600.0).is_empty());

        // After 15 min cooldown expires, sustained interference fires again.
        let after_cooldown = t + 905.0;
        let _ = mon.update(&high_loss_strong, after_cooldown); // pruned after >10 s gap
        let mut fired_again = Vec::new();
        for step in 1..=35 {
            fired_again.extend(mon.update(&high_loss_strong, after_cooldown + step as f64));
        }
        assert_eq!(fired_again.len(), 1);
    }

    #[test]
    fn merge_delta_state_rehydrates_omitted_settings_and_face_config() {
        let mut last_settings = None;
        let mut last_face_cfg = None;

        // First full frame populates cached static objects.
        let mut first = json!({
            "type": "state",
            "t": 1.0,
            "settingsRev": 1,
            "settings": { "smoothingMode": 2, "steamvr": true },
            "faceTracking": {
                "enabled": true,
                "configRev": 1,
                "config": { "sourceMode": "vd", "oscOutPort": 9000 }
            }
        });
        merge_delta_state(&mut first, &mut last_settings, &mut last_face_cfg);
        assert_eq!(first["settings"]["smoothingMode"], 2);
        assert_eq!(first["faceTracking"]["config"]["sourceMode"], "vd");

        // Second slim delta frame omits static objects -> rehydrated from cache.
        let mut second = json!({
            "type": "state",
            "t": 1.05,
            "settingsRev": 1,
            "faceTracking": {
                "enabled": true,
                "configRev": 1
            }
        });
        merge_delta_state(&mut second, &mut last_settings, &mut last_face_cfg);
        assert_eq!(second["settings"]["smoothingMode"], 2);
        assert_eq!(second["faceTracking"]["config"]["oscOutPort"], 9000);

        // Third frame updates settings -> cache refreshes.
        let mut third = json!({
            "type": "state",
            "t": 1.10,
            "settingsRev": 2,
            "settings": { "smoothingMode": 1, "steamvr": true },
            "faceTracking": {
                "enabled": true,
                "configRev": 1
            }
        });
        merge_delta_state(&mut third, &mut last_settings, &mut last_face_cfg);
        assert_eq!(third["settings"]["smoothingMode"], 1);
        assert_eq!(last_settings.as_ref().unwrap()["smoothingMode"], 1);
    }

    #[test]
    fn status_brief_reports_port_and_connection_without_full_clone() {
        let hub = TelemetryHub::new(36841);
        assert_eq!(hub.status_brief(), (36841, false));
        hub.cache.lock().unwrap().connected = true;
        assert_eq!(hub.status_brief(), (36841, true));
    }
}
