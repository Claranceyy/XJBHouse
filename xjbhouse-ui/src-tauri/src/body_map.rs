use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_ID: AtomicU64 = AtomicU64::new(0);

pub fn path() -> PathBuf {
    let base_dir = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("XDG_CONFIG_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base_dir.join("XJBHouse").join("tarkov-body-map.json")
}

pub fn load(path: &Path) -> Result<Option<Value>, String> {
    let contents = match fs::read(path) {
        Ok(contents) => contents,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let value: Value = serde_json::from_slice(&contents).map_err(|e| e.to_string())?;
    if !value["slots"].is_object() {
        return Err("身体映射文件格式无效".into());
    }
    Ok(Some(value))
}

fn create_temp(path: &Path) -> Result<(PathBuf, File), String> {
    loop {
        let seq = TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let temp = path.with_extension(format!("{}.{}.tmp", std::process::id(), seq));
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Ok(file) => return Ok((temp, file)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// New clients send just the slots they edited and a separate skin patch.
/// Older clients can still replace the slots in one call.
pub fn save(path: &Path, payload: &Value, expected_slots: Option<&Value>) -> Result<(), String> {
    let object = payload.as_object().ok_or("身体映射必须为对象")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .open(path.with_extension("lock")).map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let mut current = load(path)?.unwrap_or_else(|| json!({"version":1, "slots":{}}));
    if let Some(expected) = expected_slots {
        let expected = expected.as_object().ok_or("身体映射缺少原始绑定")?;
        if let Some(changes) = object.get("slots") {
            let changes = changes.as_object().ok_or("身体映射缺少槽位列表")?;
            for (key, value) in changes {
                let old_item = &current["slots"][key]["itemKey"];
                if expected.get(key) != Some(old_item) && old_item != &value["itemKey"] {
                    return Err("此部位已在另一个窗口修改，请重新打开设备页核对绑定".into());
                }
                if value.is_null() {
                    current["slots"].as_object_mut().unwrap().remove(key);
                } else if value["itemKey"].is_string() {
                    current["slots"][key] = value.clone();
                } else {
                    return Err("身体映射槽位缺少设备标识".into());
                }
            }
            for (key, value) in changes {
                if let Some(item) = value["itemKey"].as_str() {
                    let occupied = current["slots"].as_object().unwrap().iter()
                        .any(|(other, entry)| other != key && entry["itemKey"].as_str() == Some(item));
                    if occupied {
                        return Err("此设备已在另一个窗口绑定到其它部位，请重新打开设备页核对".into());
                    }
                }
            }
        }
    } else {
        let slots = object.get("slots").filter(|v| v.is_object()).ok_or("身体映射缺少槽位列表")?;
        current["slots"] = slots.clone();
    }
    if let Some(locale) = object.get("locale") {
        if !matches!(locale.as_str(), Some("zh" | "en" | "ja" | "ko")) {
            return Err("Unsupported UI language".into());
        }
        current["locale"] = locale.clone();
    }
    if let Some(skin) = object.get("skin") {
        if !matches!(skin.as_str(), Some("tarkov" | "girl" | "cat")) {
            return Err("未知的 HUD 皮肤".into());
        }
        current["skin"] = skin.clone();
    }

    let (temp, mut file) = create_temp(path)?;
    let result = (|| {
        serde_json::to_writer_pretty(&mut file, &current)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_slot_skin_and_locale_edits_keep_every_binding() {
        let dir = std::env::temp_dir().join(format!("xjb-body-map-slots-{}", std::process::id()));
        let path = dir.join("tarkov-body-map.json");
        let _ = fs::remove_dir_all(&dir);
        assert!(load(&path).unwrap().is_none());
        std::thread::scope(|scope| {
            for i in 0..16 {
                let path = &path;
                scope.spawn(move || {
                    let slot = format!("slot-{i}");
                    save(path, &json!({"slots":{&slot:{"itemKey":&slot}}}),
                         Some(&json!({&slot:null}))).unwrap();
                });
            }
            scope.spawn(|| save(&path, &json!({"skin":"cat"}), Some(&json!({}))).unwrap());
            scope.spawn(|| save(&path, &json!({"locale":"ko"}), Some(&json!({}))).unwrap());
        });
        let saved = load(&path).unwrap().unwrap();
        assert_eq!(saved["slots"].as_object().unwrap().len(), 16);
        assert_eq!(saved["skin"], "cat");
        assert_eq!(saved["locale"], "ko");
        assert!(save(&path, &json!({"locale":"other"}), Some(&json!({}))).is_err());
        assert!(save(&path, &json!({"slots":{"slot-1":null}}),
                     Some(&json!({"slot-1":"old"}))).is_err());
        assert_eq!(load(&path).unwrap().unwrap(), saved);
        save(&path, &json!({"version":1,"slots":{}}), None).unwrap();
        assert_eq!(load(&path).unwrap().unwrap(), json!({"version":1,"slots":{},"skin":"cat","locale":"ko"}));
        fs::write(&path, "{").unwrap();
        assert!(save(&path, &json!({"slots":{}}), None).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{");
        fs::remove_dir_all(dir).unwrap();
    }
}
