#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "device_type.hpp"
#include "platform/platform.hpp"
#include "radio.hpp"

namespace xjb::bridge {

char* DeviceTypeCommand(const std::string& method, const json& params) {
  // ---- Device Type Converter (Controller <-> Tracker) ----
  if (method == "devicetype.scan") {
    if (g_job.Running() || lh::platform::FirmwareFlashLock::IsLocked()) {
      return Err("当前有固件刷写任务正在运行，请等待完成后再扫描设备类型");
    }
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再扫描设备类型");
    }
    std::lock_guard scanLock(g_scanMutex);
    lh::platform::FirmwareFlashLock scanLease;
    if (g_job.Running() || !scanLease.TryAcquire(0)) {
      return Err("当前有固件刷写任务正在运行，请等待完成后再扫描设备类型");
    }
    if (!PauseAllUsbForJob()) {
      return Err("接收器后台线程未能及时释放 USB 句柄，请稍后重试");
    }
    const fs::path steamvr = ResolveSteamVR(params);
    if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
    const auto wired = openhouse::installer::FindWiredDevices();
    // Release pooled HID handles BEFORE spawning lighthouse_console.exe so our own process
    // never contends with the child console tool on the same wired device.
    openhouse::installer::ReleaseAllDeviceHandles();
    json list = json::array();
    for (const auto& d : wired) {
      if (d.serial.rfind("LHR-", 0) != 0) continue;
      std::string cfgText, err, kind = "unknown";
      if (openhouse::installer::ReadDeviceConfig(steamvr, d.serial, &cfgText, &err)) {
        kind = openhouse::installer::KindName(openhouse::installer::KindOf(json::parse(cfgText, nullptr, false)));
      }
      list.push_back({
        {"serial", d.serial},
        {"pid", d.pid},
        {"hwid", d.model.hwid},
        {"modelName", d.model.name},
        {"kind", kind},
        {"error", err}
      });
    }
    return Ok({
      {"devices", list},
      {"backupDir", openhouse::installer::Utf8(openhouse::installer::DeviceConfigBackups())}
    });
  }

  if (method == "devicetype.convert") {
    auto reservation = BackgroundJob::ReserveFlash();
    if (lh::platform::VrserverRunning()) {
      return Err("检测到 SteamVR 或本地追踪服务仍在运行，请先关闭后再转换设备类型");
    }
    const fs::path steamvr = ResolveSteamVR(params);
    if (steamvr.empty()) return Err("未找到有效的 SteamVR 目录");
    const std::string serial = params.value("serial", std::string{});
    const uint16_t pid = static_cast<uint16_t>(params.value("pid", 0));
    const uint32_t expectedHwid = params.value("expectedHwid", uint32_t{0});
    const std::string expectedModelName = params.value("expectedModelName", std::string{});
    const std::string toStr = params.value("to", std::string{"tracker"});
    const auto toKind = toStr == "controller"
        ? openhouse::installer::DeviceKind::Controller
        : openhouse::installer::DeviceKind::Tracker;

    {
      std::lock_guard scanLock(g_scanMutex);
      if (!PauseAllUsbForJob()) {
        return Err("接收器后台线程未能及时释放 USB 句柄，已中止设备转换以避免并发冲突");
      }
      struct ReleaseGuard {
        ~ReleaseGuard() { openhouse::installer::ReleaseAllDeviceHandles(); }
      } releaseGuard;
      const auto liveDevices = openhouse::installer::FindWiredDevices();
      auto it = std::find_if(liveDevices.begin(), liveDevices.end(), [&](const auto& d) { return d.serial == serial; });
      const std::string expDesc =
          (expectedModelName.empty() ? std::string("目标 USB 设备") : expectedModelName) +
          (pid ? " (PID " + FormatHex16(pid) + ")" : "");
      if (it == liveDevices.end()) {
        return ErrDeviceMismatch({
          serial,
          expDesc,
          "未检测到该 USB 设备（可能已拔出或更换）",
          "写入设备配置前未检测到原设备 " + serial + "，请确认连接并刷新设备列表。"
        });
      }
      const auto& live = *it;
      const std::string liveDesc = live.model.name + " (PID " + FormatHex16(live.pid) + ", " + FormatHex32(live.model.hwid) + ")";
      if ((pid != 0 && live.pid != pid) ||
          (expectedHwid != 0 && live.model.hwid != expectedHwid) ||
          (!expectedModelName.empty() && live.model.name != expectedModelName)) {
        return ErrDeviceMismatch({
          serial,
          expDesc,
          liveDesc,
          "写入配置前复检发现当前接入的硬件型号与列表记录不一致，已拒绝修改设备配置。"
        });
      }
    }

    if (!g_job.Start([steamvr, serial, pid, toKind](BackgroundJob& job) {
      openhouse::installer::ReleaseAllDeviceHandles();
      if (lh::platform::VrserverRunning()) {
        job.Fail("检测到 SteamVR 或本地追踪服务仍在运行，已中止设备类型转换");
        return false;
      }
      std::string err;
      job.Status(0.2f, "正在备份并转换设备配置 (" + serial + ")...");
      const bool ok = openhouse::installer::SetDeviceKind(
          steamvr, serial, pid, toKind,
          [&](const std::string& l) { job.Log(l); },
          &err);
      openhouse::installer::ReleaseAllDeviceHandles();
      if (!ok) {
        job.Fail(err);
        return false;
      }
      job.Status(1.0f, "转换完成，请拔下 USB 线并重新开机");
      return true;
    }, true, true, std::move(reservation))) {
      return Err("当前已有另一个硬件任务正在运行");
    }
    return Ok(g_job.Snapshot());
  }
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
