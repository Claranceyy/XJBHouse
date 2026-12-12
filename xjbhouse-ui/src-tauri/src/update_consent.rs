use super::{parse_version, read_trimmed_version_file};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

// Only the user's choices cross the webview boundary. The bridge independently
// resolves the destination and checks the files again after the download.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfirmation {
    confirmed: bool,
    version: String,
    driver_root: Option<String>,
    replaced: bool,
    approved_runtimes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    steamvr_root: String,
    steamvr_valid: bool,
    driver_found: bool,
    installed: bool,
    replaced: bool,
    has_stock_backup: bool,
    driver_repair_required: bool,
    runtime_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DriverUpdate {
    target: PathBuf,
    current_hash: String,
    stock_hash: String,
    payload_hash: String,
}

impl DriverUpdate {
    pub(super) fn add_arguments(&self, cmd: &mut Command) {
        cmd.arg("-DriverTarget").arg(&self.target).args([
            "-CurrentHash",
            &self.current_hash,
            "-StockHash",
            &self.stock_hash,
            "-PayloadHash",
            &self.payload_hash,
        ]);
    }
}

impl UpdateConfirmation {
    fn validate(&self, tag: &str, job: &Value, status: Value) -> Result<(), String> {
        if !self.confirmed
            || parse_version(tag).is_none()
            || parse_version(tag) != parse_version(&self.version)
        {
            return Err("请先确认本次 XJBHouse 更新及其对游戏的影响".into());
        }
        if job["running"] != false {
            return Err("正在刷写或无法确认硬件任务状态，已取消更新".into());
        }
        let st: Status = serde_json::from_value(status)
            .map_err(|_| "无法核对驱动和运行进程状态，请检查本地桥接组件")?;
        let managed =
            st.installed || st.replaced || st.has_stock_backup || st.driver_repair_required;
        if managed != self.driver_root.is_some() || self.replaced != st.replaced {
            return Err("驱动安装状态已变化，请重新确认更新".into());
        }
        if managed {
            if !st.steamvr_valid
                || !st.driver_found
                || !st.has_stock_backup
                || st.installed == st.replaced
                || st.steamvr_root.is_empty()
                || self.driver_root.as_ref() != Some(&st.steamvr_root)
            {
                return Err("无法确认 SteamVR 目录、定位驱动或原厂备份，请先修复驱动".into());
            }
            if st
                .runtime_ids
                .iter()
                .any(|p| !self.approved_runtimes.contains(p))
            {
                return Err(
                    "检测到新启动的 Steam、SteamVR 或相关进程，请保存游戏并重新确认更新".into(),
                );
            }
        } else if !self.approved_runtimes.is_empty() || (st.steamvr_valid && !st.driver_found) {
            return Err("无法确认本机驱动状态，请检查 SteamVR 目录后重试".into());
        }
        Ok(())
    }

    pub(super) fn recheck(&self, app: &AppHandle, tag: &str) -> Result<(), String> {
        let st = app
            .try_state::<crate::AppState>()
            .ok_or("无法检查硬件任务状态")?;
        if st.is_flashing_active() {
            return Err("正在刷写或执行硬件操作，请等待完成后再更新".into());
        }
        let job = st.bridge.call("job.status", &json!({}))?;
        let status = st.bridge.call("installer.status", &json!({}))?;
        self.validate(tag, &job, status)
    }

    pub(super) fn prepare(
        &self,
        app: &AppHandle,
        tag: &str,
        payload: &Path,
    ) -> Result<Option<DriverUpdate>, String> {
        let version = read_trimmed_version_file(payload);
        if version.is_empty() || parse_version(&version) != parse_version(tag) {
            return Err("更新包版本与已确认的版本不一致，已取消更新".into());
        }
        self.recheck(app, tag)?;
        let Some(root) = &self.driver_root else {
            return Ok(None);
        };
        let st = app
            .try_state::<crate::AppState>()
            .ok_or("无法检查硬件任务状态")?;
        let data = st.bridge.call(
            "installer.prepare_update",
            &json!({
                "expectedRoot": root,
                "replaced": self.replaced,
                "approvedRuntimes": self.approved_runtimes,
                "payloadDriver": payload.join("driver_lighthouse.dll"),
                "version": version,
            }),
        )?;
        let update: DriverUpdate =
            serde_json::from_value(data).map_err(|_| "无法核对定位驱动更新信息")?;
        let expected = Path::new(root).join("drivers/lighthouse/bin/win64/driver_lighthouse.dll");
        if !expected.is_absolute()
            || update.target != expected
            || [
                &update.current_hash,
                &update.stock_hash,
                &update.payload_hash,
            ]
            .iter()
            .any(|h| h.len() != 64 || !h.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err("驱动目录或校验值异常，已取消更新".into());
        }
        Ok(Some(update))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installed() -> (UpdateConfirmation, Value) {
        let consent = UpdateConfirmation {
            confirmed: true,
            version: "v1.3.6.06".into(),
            driver_root: Some("test-root".into()),
            replaced: false,
            approved_runtimes: vec!["steam.exe#100".into()],
        };
        let status = json!({
            "steamvrRoot":"test-root","steamvrValid":true,"driverFound":true,
            "installed":true,"replaced":false,"hasStockBackup":true,"driverRepairRequired":false,
            "runtimeIds":["steam.exe#100"]
        });
        (consent, status)
    }

    #[test]
    fn consent_is_bound_to_version_driver_and_runtime_snapshot() {
        let (mut consent, status) = installed();
        let idle = json!({"running":false});
        let validate = |st| consent.validate("1.3.6.06", &idle, st);
        assert!(validate(status.clone()).is_ok());
        for (key, changed) in [
            ("steamvrRoot", json!("another")),
            ("driverFound", json!(false)),
            ("steamvrValid", json!(false)),
            ("hasStockBackup", json!(false)),
            ("replaced", json!(true)),
            ("runtimeIds", json!(["vrserver.exe#200"])),
            ("runtimeIds", json!(["steam.exe#101"])),
            ("runtimeIds", Value::Null),
            ("driverRepairRequired", Value::Null),
        ] {
            let mut other = status.clone();
            other[key] = changed;
            assert!(validate(other).is_err(), "{key}");
        }
        for job in [
            json!({}),
            json!({"running":true}),
            json!({"running":"false"}),
        ] {
            assert!(consent.validate("1.3.6.06", &job, status.clone()).is_err());
        }
        assert!(consent.validate("1.3.6.07", &idle, status.clone()).is_err());
        consent.confirmed = false;
        assert!(consent.validate("1.3.6.06", &idle, status).is_err());
    }

    #[test]
    fn covered_install_requires_explicit_repair_and_standalone_never_gets_a_driver() {
        let (mut consent, mut st) = installed();
        let idle = json!({"running":false});
        st["installed"] = json!(false);
        st["replaced"] = json!(true);
        st["driverRepairRequired"] = json!(true);
        consent.replaced = true;
        assert!(consent.validate("1.3.6.06", &idle, st.clone()).is_ok());
        consent.replaced = false;
        consent.driver_root = None;
        consent.approved_runtimes.clear();
        assert!(consent.validate("1.3.6.06", &idle, st.clone()).is_err());
        st["replaced"] = json!(false);
        st["driverRepairRequired"] = json!(false);
        st["hasStockBackup"] = json!(false);
        assert!(consent.validate("1.3.6.06", &idle, st).is_ok());
    }
}
