use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

pub const DEFAULT_TELEMETRY_PORT: u16 = 36840;
const MAX_LOG_BACKLOG: usize = 240;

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

#[derive(Clone)]
pub struct TelemetryHub {
    cache: Arc<Mutex<TelemetryCache>>,
    cmd_tx: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    next_id: Arc<AtomicU64>,
}

impl TelemetryHub {
    pub fn new(port: u16) -> Self {
        let mut init = TelemetryCache::default();
        init.port = port;
        Self {
            cache: Arc::new(Mutex::new(init)),
            cmd_tx: Arc::new(Mutex::new(None)),
            next_id: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn snapshot(&self) -> TelemetryCache {
        self.cache
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn send_command(&self, mut cmd: Value) -> Result<u64, String> {
        let tx = self
            .cmd_tx
            .lock()
            .map_err(|_| "锁状态异常".to_string())?
            .clone()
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
        tx.send(line)
            .map_err(|_| "遥测发送通道已断开".to_string())?;
        Ok(id)
    }

    pub fn spawn_worker(&self, app: Option<AppHandle>) {
        let port = self.snapshot().port;
        let cache = self.cache.clone();
        let cmd_slot = self.cmd_tx.clone();

        tauri::async_runtime::spawn(async move {
            let addr = format!("127.0.0.1:{}", port);
            loop {
                match TcpStream::connect(&addr).await {
                    Ok(stream) => {
                        let _ = stream.set_nodelay(true);
                        let (read_half, mut write_half) = stream.into_split();
                        let (tx, mut rx) = mpsc::unbounded_channel::<String>();

                        if let Ok(mut slot) = cmd_slot.lock() {
                            *slot = Some(tx);
                        }
                        if let Ok(mut c) = cache.lock() {
                            c.connected = true;
                        }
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

                        let mut lines = BufReader::new(read_half).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            if line.trim().is_empty() {
                                continue;
                            }
                            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                                continue;
                            };
                            let kind = frame
                                .get("type")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();

                            match kind.as_str() {
                                "hello" => {
                                    if let Ok(mut c) = cache.lock() {
                                        c.hello = Some(frame.clone());
                                    }
                                    if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-hello", &frame);
                                    }
                                }
                                "state" => {
                                    if let Ok(mut c) = cache.lock() {
                                        c.state = Some(frame.clone());
                                    }
                                    if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-state", &frame);
                                    }
                                }
                                "log" => {
                                    if let Ok(mut c) = cache.lock() {
                                        c.logs.push_back(frame.clone());
                                        while c.logs.len() > MAX_LOG_BACKLOG {
                                            c.logs.pop_front();
                                        }
                                    }
                                    if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-log", &frame);
                                    }
                                }
                                "reply" => {
                                    if let Ok(mut c) = cache.lock() {
                                        c.last_reply = Some(frame.clone());
                                    }
                                    if let Some(h) = &app {
                                        let _ = h.emit("xjb://telemetry-reply", &frame);
                                    }
                                }
                                _ => {}
                            }
                        }

                        writer_task.abort();
                        if let Ok(mut slot) = cmd_slot.lock() {
                            *slot = None;
                        }
                        if let Ok(mut c) = cache.lock() {
                            c.connected = false;
                        }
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
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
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

        let id = hub.send_command(json!({"cmd": "resetRoom"})).unwrap();
        assert_eq!(id, 1);
        server.await.unwrap();
    }
}
