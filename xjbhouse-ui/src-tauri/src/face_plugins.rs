use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FaceCustomRule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub pack_name: String,
    pub source_param: String,
    pub target_address: String,
    #[serde(default = "default_one")]
    pub scale: f32,
    #[serde(default)]
    pub offset: f32,
    #[serde(default = "default_neg_one")]
    pub clamp_min: f32,
    #[serde(default = "default_one")]
    pub clamp_max: f32,
    #[serde(default)]
    pub invert: bool,
    #[serde(default)]
    pub as_bool: bool,
    #[serde(default = "default_half")]
    pub bool_threshold: f32,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_one() -> f32 {
    1.0
}
fn default_neg_one() -> f32 {
    -1.0
}
fn default_half() -> f32 {
    0.5
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacePluginManifest {
    pub id: String,
    #[serde(default = "default_kind")]
    pub kind: String, // "mapping_pack" | "process_plugin"
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub rules: Vec<FaceCustomRule>,
    #[serde(default)]
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub protocol: String,
}

fn default_kind() -> String {
    "mapping_pack".to_string()
}
fn default_version() -> String {
    "1.0.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacePluginEntry {
    pub revision: String,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub enabled: bool,
    pub running: bool,
    pub pid: Option<u32>,
    pub rule_count: usize,
    pub rules: Vec<FaceCustomRule>,
    pub executable: String,
    pub args: Vec<String>,
    pub protocol: String,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FacePluginBundleState {
    pub plugins_dir: String,
    pub plugins: Vec<FacePluginEntry>,
    pub active_rules: Vec<FaceCustomRule>,
}

pub struct FacePluginManager {
    root_dir: PathBuf,
    mutations: Mutex<()>,
    children: Mutex<HashMap<String, Child>>,
}

impl FacePluginManager {
    pub fn new() -> Self {
        Self::with_dir(default_plugins_dir())
    }

    pub fn with_dir(root_dir: PathBuf) -> Self {
        Self {
            root_dir,
            mutations: Mutex::new(()),
            children: Mutex::new(HashMap::new()),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn list_state(&self) -> Result<FacePluginBundleState, String> {
        let manifests = self.load_all_manifests()?;
        let mut children = self.children.lock().unwrap_or_else(|e| e.into_inner());
        let mut plugins = Vec::with_capacity(manifests.len());
        let mut active_rules = Vec::new();

        for (path, m) in manifests {
            let mut running = false;
            let mut pid = None;
            if let Some(child) = children.get_mut(&m.id) {
                match child.try_wait() {
                    Ok(None) => {
                        running = true;
                        pid = Some(child.id());
                    }
                    _ => {
                        children.remove(&m.id);
                    }
                }
            }

            if m.enabled && m.kind == "mapping_pack" {
                for r in &m.rules {
                    if r.enabled {
                        let mut stamped = r.clone();
                        if stamped.pack_name.is_empty() {
                            stamped.pack_name = m.name.clone();
                        }
                        active_rules.push(stamped);
                    }
                }
            }

            let enabled = if m.kind == "process_plugin" { running } else { m.enabled };
            plugins.push(FacePluginEntry {
                revision: manifest_revision(&m)?,
                id: m.id,
                kind: m.kind,
                name: m.name,
                version: m.version,
                author: m.author,
                description: m.description,
                enabled,
                running,
                pid,
                rule_count: m.rules.len(),
                rules: m.rules,
                executable: m.executable,
                args: m.args,
                protocol: m.protocol,
                file_path: path.to_string_lossy().to_string(),
            });
        }

        plugins.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(FacePluginBundleState {
            plugins_dir: self.root_dir.to_string_lossy().to_string(),
            plugins,
            active_rules,
        })
    }

    pub fn import_json(&self, file_name: Option<&str>, raw_json: &str, replace_revision: Option<&str>) -> Result<FacePluginBundleState, String> {
        let _lock = self.mutations.lock().unwrap_or_else(|e| e.into_inner());
        if raw_json.len() > 512 * 1024 { return Err("插件 JSON 上限为 512 KiB".into()); }
        let val: Value = serde_json::from_str(raw_json.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("插件 JSON 解析失败: {e}"))?;
        let obj = val
            .as_object()
            .ok_or_else(|| "插件文件根节点必须是 JSON 对象".to_string())?;

        let raw_name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                file_name.map(|n| {
                    Path::new(n)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("custom-plugin")
                        .to_string()
                })
            })
            .unwrap_or_else(|| "未命名面捕插件".to_string());

        let raw_id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&raw_name);
        let id = sanitize_plugin_id(raw_id);
        if id.is_empty() {
            return Err("无法生成合法的插件 ID，请在 JSON 中提供英文字母或数字 id".to_string());
        }

        let explicit_kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let executable = obj
            .get("executable")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let kind = if explicit_kind == "process_plugin" || (!executable.is_empty() && explicit_kind != "mapping_pack") {
            "process_plugin".to_string()
        } else {
            "mapping_pack".to_string()
        };

        let mut rules: Vec<FaceCustomRule> = Vec::new();
        if let Some(arr) = obj.get("rules").and_then(|v| v.as_array()) {
            if arr.len() > 256 { return Err("每个插件最多支持 256 条映射规则".into()); }
            for (idx, item) in arr.iter().enumerate() {
                let mut r: FaceCustomRule = serde_json::from_value(item.clone())
                    .map_err(|e| format!("第 {} 条映射规则格式无效: {e}", idx + 1))?;
                r.source_param = r.source_param.trim().to_string();
                r.target_address = r.target_address.trim().to_string();
                if r.source_param.is_empty() || !r.target_address.starts_with('/') {
                    return Err(format!(
                        "第 {} 条规则无效：sourceParam 不能为空且 targetAddress 必须以 / 开头",
                        idx + 1
                    ));
                }
                if r.id.is_empty() {
                    r.id = format!("{id}_r{}", idx + 1);
                }
                if r.pack_name.is_empty() {
                    r.pack_name = raw_name.clone();
                }
                r.scale = r.scale.clamp(-10.0, 10.0);
                r.offset = r.offset.clamp(-5.0, 5.0);
                r.clamp_min = r.clamp_min.clamp(-10.0, 10.0);
                r.clamp_max = r.clamp_max.clamp(-10.0, 10.0);
                if r.clamp_min > r.clamp_max {
                    std::mem::swap(&mut r.clamp_min, &mut r.clamp_max);
                }
                rules.push(r);
            }
        }

        if kind == "mapping_pack" && rules.is_empty() {
            return Err("映射规则包至少需要包含 1 条有效 rules 规则".to_string());
        }
        if kind == "process_plugin" && executable.is_empty() {
            return Err("独立进程插件必须指定 executable 可执行程序路径".to_string());
        }

        let args: Vec<String> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let manifest = FacePluginManifest {
            id: id.clone(),
            kind: kind.clone(),
            name: raw_name,
            version: obj
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("1.0.0")
                .to_string(),
            author: obj
                .get("author")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            description: obj
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            // Mapping packs activate immediately; external process plugins default to disabled until user starts them
            enabled: kind == "mapping_pack" && obj.get("enabled").and_then(Value::as_bool).unwrap_or(true),
            rules,
            executable,
            args,
            protocol: obj
                .get("protocol")
                .and_then(|v| v.as_str())
                .unwrap_or("xjb-osc")
                .to_string(),
        };

        fs::create_dir_all(&self.root_dir)
            .map_err(|e| format!("无法创建面捕插件目录 {}: {e}", self.root_dir.display()))?;
        let target = self.plugin_path(&id);
        if target.exists() {
            let current: FacePluginManifest = serde_json::from_slice(&fs::read(&target).map_err(|e| e.to_string())?)
                .map_err(|e| format!("已有插件清单不可读：{e}"))?;
            if Some(manifest_revision(&current)?.as_str()) != replace_revision {
                return Err(format!("插件 ID {id} 已存在或在确认后发生变化，请重新选择文件"));
            }
        }
        save_manifest(&target, &manifest)?;
        self.stop_process_plugin(&id);

        self.list_state()
    }

    pub fn set_enabled(&self, id: &str, enabled: bool, osc_in_port: u16, approved_revision: Option<&str>) -> Result<FacePluginBundleState, String> {
        let _lock = self.mutations.lock().unwrap_or_else(|e| e.into_inner());
        let safe_id = sanitize_plugin_id(id);
        let path = self.plugin_path(&safe_id);
        let raw = fs::read_to_string(&path).map_err(|_| format!("未找到插件: {id}"))?;
        let mut manifest: FacePluginManifest =
            serde_json::from_str(&raw).map_err(|e| format!("读取插件清单失败: {e}"))?;

        if enabled && manifest.kind == "process_plugin" {
            if Some(manifest_revision(&manifest)?.as_str()) != approved_revision {
                return Err("外部程序清单已变化，请重新确认程序和参数".into());
            }
            self.start_process_plugin(&manifest, osc_in_port)?;
            // Process authorization lasts for this run only.
        } else if manifest.kind == "process_plugin" {
            self.stop_process_plugin(&safe_id);
        } else {
            manifest.enabled = enabled;
            save_manifest(&path, &manifest)?;
        }
        self.list_state()
    }

    pub fn remove(&self, id: &str) -> Result<FacePluginBundleState, String> {
        let _lock = self.mutations.lock().unwrap_or_else(|e| e.into_inner());
        let safe_id = sanitize_plugin_id(id);
        self.stop_process_plugin(&safe_id);
        let path = self.plugin_path(&safe_id);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("删除插件失败: {e}"))?;
        }
        self.list_state()
    }

    pub fn stop_all(&self) {
        let mut drained: Vec<Child> = {
            let mut children = self.children.lock().unwrap_or_else(|e| e.into_inner());
            children.drain().map(|(_, c)| c).collect()
        };
        if drained.is_empty() {
            return;
        }
        for child in &mut drained {
            let _ = child.kill();
        }
        let deadline = Instant::now() + Duration::from_millis(2000);
        while !drained.is_empty() {
            drained.retain_mut(|child| matches!(child.try_wait(), Ok(None)));
            if drained.is_empty() || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn start_process_plugin(&self, m: &FacePluginManifest, osc_in_port: u16) -> Result<(), String> {
        self.stop_process_plugin(&m.id);
        let exe_path = Path::new(&m.executable);
        if !exe_path.is_absolute() { return Err("外部插件必须使用程序的绝对路径".into()); }
        #[cfg(target_os = "windows")]
        if !exe_path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
            return Err("请选择独立的 .exe 插件程序".into());
        }
        if !exe_path.is_file() {
            return Err(format!("插件可执行文件不存在: {}", m.executable));
        }

        let port_str = osc_in_port.to_string();
        let resolved_args: Vec<String> = m
            .args
            .iter()
            .map(|a| a.replace("{port}", &port_str).replace("{host}", "127.0.0.1"))
            .collect();

        let mut cmd = Command::new(exe_path);
        cmd.args(&resolved_args)
            .env("XJB_FACE_OSC_HOST", "127.0.0.1")
            .env("XJB_FACE_OSC_PORT", &port_str)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(parent) = exe_path.parent() {
            cmd.current_dir(parent);
        }
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动隔离插件进程失败 ({}): {e}", m.executable))?;
        let mut children = self.children.lock().unwrap_or_else(|e| e.into_inner());
        children.insert(m.id.clone(), child);
        Ok(())
    }

    fn stop_process_plugin(&self, id: &str) {
        let child = {
            let mut children = self.children.lock().unwrap_or_else(|e| e.into_inner());
            children.remove(id)
        };
        if let Some(mut child) = child {
            kill_and_wait_bounded(&mut child, Duration::from_millis(2000));
        }
    }

    fn plugin_path(&self, safe_id: &str) -> PathBuf {
        self.root_dir.join(format!("{safe_id}.json"))
    }

    fn load_all_manifests(&self) -> Result<Vec<(PathBuf, FacePluginManifest)>, String> {
        if !self.root_dir.exists() {
            return Ok(Vec::new());
        }
        let entries = fs::read_dir(&self.root_dir)
            .map_err(|e| format!("无法读取插件目录 {}: {e}", self.root_dir.display()))?;
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(m) = serde_json::from_str::<FacePluginManifest>(raw.trim_start_matches('\u{feff}')) {
                    out.push((path, m));
                }
            }
        }
        Ok(out)
    }
}

fn kill_and_wait_bounded(child: &mut Child, timeout: Duration) {
    let _ = child.kill();
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
}

// An optimistic concurrency token for the manifest shown in the consent dialog.
fn manifest_revision(m: &FacePluginManifest) -> Result<String, String> {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_vec(m).map_err(|e| e.to_string())?.hash(&mut hash);
    Ok(format!("{:016x}", hash.finish()))
}

fn save_manifest(path: &Path, m: &FacePluginManifest) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(m).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| format!("写入插件失败：{e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("替换插件清单失败：{e}"))
}

pub fn default_plugins_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local).join("XJBHouse").join("face-plugins");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("XJBHouse")
            .join("face-plugins");
    }
    PathBuf::from("face-plugins")
}

pub fn sanitize_plugin_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() || ch == '.' {
            if !out.ends_with('-') && !out.is_empty() {
                out.push('-');
            }
        }
        if out.len() >= 48 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_id_blocks_path_traversal() {
        assert_eq!(sanitize_plugin_id("../evil/Pack 1.0"), "evilpack-1-0");
        assert_eq!(sanitize_plugin_id("PICO_Custom-v2"), "pico_custom-v2");
    }

    #[test]
    fn mapping_pack_import_toggle_and_remove_roundtrip() {
        let dir = std::env::temp_dir().join(format!("xjb_face_plugins_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mgr = FacePluginManager::with_dir(dir.clone());

        let pack = r#"{
            "id": "cat-ears-pack",
            "name": "猫耳联动规则包",
            "version": "1.2.0",
            "author": "Clarance",
            "description": "挑眉自动竖起猫耳",
            "rules": [
                {
                    "sourceParam": "BrowInnerUpLeft",
                    "targetAddress": "/avatar/parameters/EarPerk",
                    "scale": 1.2,
                    "asBool": false
                }
            ]
        }"#;

        let state = mgr.import_json(Some("cat.json"), pack, None).expect("import ok");
        assert_eq!(state.plugins.len(), 1);
        assert_eq!(state.plugins[0].id, "cat-ears-pack");
        assert!(state.plugins[0].enabled);
        assert_eq!(state.active_rules.len(), 1);
        assert_eq!(state.active_rules[0].target_address, "/avatar/parameters/EarPerk");

        assert!(mgr.import_json(Some("cat.json"), pack, None).is_err());
        assert!(mgr.import_json(Some("cat.json"), pack, Some(&state.plugins[0].revision)).is_ok());

        // Disable pack -> active_rules becomes empty
        let disabled = mgr.set_enabled("cat-ears-pack", false, 9025, None).expect("disable ok");
        assert!(!disabled.plugins[0].enabled);
        assert!(disabled.active_rules.is_empty());

        // Re-enable -> active_rules restored
        let reenabled = mgr.set_enabled("cat-ears-pack", true, 9025, None).expect("enable ok");
        assert_eq!(reenabled.active_rules.len(), 1);

        // Remove pack -> empty list
        let removed = mgr.remove("cat-ears-pack").expect("remove ok");
        assert!(removed.plugins.is_empty());
        assert!(removed.active_rules.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_invalid_target_address() {
        let dir = std::env::temp_dir().join(format!("xjb_face_plugins_bad_{}", std::process::id()));
        let mgr = FacePluginManager::with_dir(dir.clone());
        let bad = r#"{"id":"bad","name":"Bad","rules":[{"sourceParam":"JawOpen","targetAddress":"no-slash"}]}"#;
        assert!(mgr.import_json(None, bad, None).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
