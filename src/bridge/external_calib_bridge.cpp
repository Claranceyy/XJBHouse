#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "driver_install.hpp"
#include "system.hpp"

#include <cctype>
#include <fstream>

namespace xjb::bridge {
namespace {
// ---- External OpenVR-SpaceCalibrator (01spacecalibrator) Detection & Toggle ----
std::string ToLowerAscii(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

bool ReadBoolField(const json& obj, const char* key, bool defaultVal) {
  const auto it = obj.find(key);
  if (it == obj.end()) return defaultVal;
  if (it->is_boolean()) return it->get<bool>();
  if (it->is_number_integer()) return it->get<int>() != 0;
  if (it->is_string()) {
    const std::string s = ToLowerAscii(it->get<std::string>());
    if (s == "true" || s == "1") return true;
    if (s == "false" || s == "0") return false;
  }
  return defaultVal;
}

bool IsSpaceCalibProcessName(const std::string& lowerName) {
  return lowerName == "spacecalibrator" ||
         lowerName == "spacecalibrator.exe" ||
         lowerName == "openvr-spacecalibrator" ||
         lowerName == "openvr-spacecalibrator.exe" ||
         lowerName == "openvrspacecalibrator" ||
         lowerName == "openvrspacecalibrator.exe" ||
         lowerName == "openvr-spacecal" ||
         lowerName == "openvrspacecali";
}

bool IsSpaceCalibProcessRunning() {
#ifdef _WIN32
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return false;
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  bool found = false;
  for (BOOL ok = Process32FirstW(snap, &entry); ok; ok = Process32NextW(snap, &entry)) {
    const std::string exeName = ToLowerAscii(lh::platform::ToUtf8(entry.szExeFile));
    if (IsSpaceCalibProcessName(exeName)) {
      found = true;
      break;
    }
  }
  CloseHandle(snap);
  return found;
#else
  std::error_code ec;
  for (const auto& entry : fs::directory_iterator("/proc", fs::directory_options::skip_permission_denied, ec)) {
    const std::string pidStr = openhouse::installer::Utf8(entry.path().filename());
    if (pidStr.empty() || !std::all_of(pidStr.begin(), pidStr.end(), [](char c) { return c >= '0' && c <= '9'; })) {
      continue;
    }
    std::error_code symEc;
    const fs::path exe = fs::read_symlink(entry.path() / "exe", symEc);
    if (!symEc && !exe.empty()) {
      if (IsSpaceCalibProcessName(ToLowerAscii(openhouse::installer::Utf8(exe.filename())))) return true;
    }
    std::string comm;
    if (openhouse::installer::ReadFile(entry.path() / "comm", &comm)) {
      while (!comm.empty() && (comm.back() == '\n' || comm.back() == '\r' || comm.back() == ' ' || comm.back() == '\0')) {
        comm.pop_back();
      }
      if (IsSpaceCalibProcessName(ToLowerAscii(comm))) return true;
    }
    std::string cmdline;
    if (openhouse::installer::ReadFile(entry.path() / "cmdline", &cmdline) && !cmdline.empty()) {
      const size_t nul = cmdline.find('\0');
      const std::string arg0 = nul == std::string::npos ? cmdline : cmdline.substr(0, nul);
      const size_t sep = arg0.find_last_of("/\\");
      const std::string base = sep == std::string::npos ? arg0 : arg0.substr(sep + 1);
      if (IsSpaceCalibProcessName(ToLowerAscii(base))) return true;
    }
  }
  return false;
#endif
}

bool IsVrserverProcessRunning() {
  if (lh::platform::VrserverRunning()) return true;
  for (const auto& name : openhouse::installer::RunningRuntimes()) {
    const std::string lower = ToLowerAscii(name);
    if (lower == "vrserver" || lower == "vrserver.exe") return true;
  }
  return false;
}

json ReadOpenVRPathsJson() {
  const std::string vrpathUtf8 = lh::platform::OpenVRPathsFile();
  if (vrpathUtf8.empty()) return json::object();
  std::string text;
  if (!openhouse::installer::ReadFile(openhouse::installer::Path(vrpathUtf8), &text)) return json::object();
  json parsed = json::parse(text, nullptr, false);
  return parsed.is_object() ? std::move(parsed) : json::object();
}

fs::path ResolveSteamConfigDir(const json& params, const json& vrpaths) {
  std::error_code ec;
  const auto cfgIt = vrpaths.find("config");
  if (cfgIt != vrpaths.end() && cfgIt->is_array()) {
    for (const auto& item : *cfgIt) {
      if (!item.is_string()) continue;
      const fs::path p = openhouse::installer::Path(item.get<std::string>());
      if (!p.empty() && fs::exists(p / "steamvr.vrsettings", ec)) return p;
    }
    for (const auto& item : *cfgIt) {
      if (!item.is_string()) continue;
      const fs::path p = openhouse::installer::Path(item.get<std::string>());
      if (!p.empty() && fs::is_directory(p, ec)) return p;
    }
  }

  const fs::path steamvr = ResolveSteamVR(params);
  if (!steamvr.empty()) {
    const fs::path candidate = steamvr.parent_path().parent_path().parent_path() / "config";
    if (fs::exists(candidate / "steamvr.vrsettings", ec) || fs::is_directory(candidate, ec)) {
      return candidate;
    }
  }

  const std::string steamRoot = lh::platform::SteamRoot();
  if (!steamRoot.empty()) {
    const fs::path candidate = openhouse::installer::Path(steamRoot) / "config";
    if (fs::exists(candidate / "steamvr.vrsettings", ec) || fs::is_directory(candidate, ec)) {
      return candidate;
    }
  }

  if (cfgIt != vrpaths.end() && cfgIt->is_array() && !cfgIt->empty() && (*cfgIt)[0].is_string()) {
    return openhouse::installer::Path((*cfgIt)[0].get<std::string>());
  }
  if (!steamvr.empty()) {
    return steamvr.parent_path().parent_path().parent_path() / "config";
  }
  return {};
}

struct ExternalSpaceCalibDriverInfo {
  bool installed = false;
  std::string driverPath;
};

ExternalSpaceCalibDriverInfo DetectExternalSpaceCalibDriver(const json& params, const json& vrpaths) {
  ExternalSpaceCalibDriverInfo info;
  std::error_code ec;

  const auto extIt = vrpaths.find("external_drivers");
  if (extIt != vrpaths.end() && extIt->is_array()) {
    for (const auto& entry : *extIt) {
      if (!entry.is_string()) continue;
      const std::string raw = entry.get<std::string>();
      if (ToLowerAscii(raw).find("spacecalibrator") == std::string::npos) continue;
      const fs::path p = openhouse::installer::Path(raw);
      if (!p.empty() && fs::is_directory(p, ec)) {
        info.installed = true;
        info.driverPath = openhouse::installer::Utf8(p);
        break;
      }
    }
  }

  fs::path steamvr = ResolveSteamVR(params);
  if (steamvr.empty() && vrpaths.contains("runtime") && vrpaths["runtime"].is_array()) {
    for (const auto& r : vrpaths["runtime"]) {
      if (!r.is_string()) continue;
      const fs::path candidate = openhouse::installer::Path(r.get<std::string>());
      if (!candidate.empty() && fs::is_directory(candidate / "drivers", ec)) {
        steamvr = candidate;
        break;
      }
    }
  }

  if (!steamvr.empty()) {
    const fs::path builtinDir = steamvr / "drivers" / "01spacecalibrator";
    if (fs::is_directory(builtinDir, ec)) {
      info.installed = true;
      if (info.driverPath.empty()) {
        info.driverPath = openhouse::installer::Utf8(builtinDir);
      }
    }
  }

  return info;
}

fs::path ExternalSpaceCalibMarkerFile() {
  return openhouse::installer::DataDirectory() / "external_spacecalib.json";
}

}  // namespace

char* ExternalCalibCommand(const std::string& method, const json& params) {
  // ---- External OpenVR-SpaceCalibrator (01spacecalibrator) Conflict Detection & Toggle ----
  if (method == "spacecalib.external_status") {
    const json vrpaths = ReadOpenVRPathsJson();
    const auto drvInfo = DetectExternalSpaceCalibDriver(params, vrpaths);
    const fs::path configDir = ResolveSteamConfigDir(params, vrpaths);

    bool enabled = false;
    if (drvInfo.installed) {
      // In SteamVR, a registered driver is enabled by default unless "enable" is false
      // or "blocked_by_safe_mode" is true.
      enabled = true;
      std::error_code ec;
      const fs::path vrsettingsPath = configDir / "steamvr.vrsettings";
      if (!configDir.empty() && fs::exists(vrsettingsPath, ec)) {
        std::string text;
        if (openhouse::installer::ReadFile(vrsettingsPath, &text)) {
          const json vr = json::parse(text, nullptr, false);
          if (vr.is_object()) {
            const auto drvIt = vr.find("driver_01spacecalibrator");
            if (drvIt != vr.end() && drvIt->is_object()) {
              const bool drvEnable = ReadBoolField(*drvIt, "enable", true);
              const bool blocked = ReadBoolField(*drvIt, "blocked_by_safe_mode", false);
              enabled = drvEnable && !blocked;
            }
          }
        }
      }
    }

    bool disabledByXjb = false;
    std::string savedDriverPath;
    {
      std::error_code ec;
      const fs::path markerPath = ExternalSpaceCalibMarkerFile();
      std::string markerText;
      if (fs::exists(markerPath, ec) && openhouse::installer::ReadFile(markerPath, &markerText)) {
        const json marker = json::parse(markerText, nullptr, false);
        if (marker.is_object()) {
          disabledByXjb = ReadBoolField(marker, "disabledByXjb", false);
          if (const auto pIt = marker.find("driverPath"); pIt != marker.end() && pIt->is_string()) {
            savedDriverPath = pIt->get<std::string>();
          }
        }
      }
    }
    if (enabled) {
      disabledByXjb = false;
    }

    const bool processRunning = IsSpaceCalibProcessRunning();
    const std::string driverPath = !drvInfo.driverPath.empty()
        ? drvInfo.driverPath
        : (disabledByXjb ? savedDriverPath : std::string{});

    return Ok({
      {"installed", drvInfo.installed},
      {"enabled", enabled},
      {"processRunning", processRunning},
      {"driverPath", driverPath},
      {"disabledByXjb", disabledByXjb}
    });
  }

  if (method == "spacecalib.set_external_enabled") {
    if (!params.contains("enabled") || !params["enabled"].is_boolean()) {
      return Err("缺少布尔参数 enabled");
    }
    const bool enabled = params["enabled"].get<bool>();

    const json vrpaths = ReadOpenVRPathsJson();
    const fs::path configDir = ResolveSteamConfigDir(params, vrpaths);
    std::error_code ec;
    if (configDir.empty() || !fs::is_directory(configDir, ec)) {
      return Err("未找到有效的 SteamVR 配置目录" +
                 (configDir.empty() ? std::string{} : (": " + openhouse::installer::Utf8(configDir))));
    }
    const fs::path vrsettingsPath = configDir / "steamvr.vrsettings";
    ec.clear();
    const bool fileExists = fs::exists(vrsettingsPath, ec);
    if (ec) {
      return Err("无法访问 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
    }

    nlohmann::ordered_json vr = nlohmann::ordered_json::object();
    if (fileExists) {
      std::string text;
      if (!openhouse::installer::ReadFile(vrsettingsPath, &text)) {
        return Err("无法读取 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
      }
      vr = nlohmann::ordered_json::parse(text, nullptr, false);
      if (vr.is_discarded() || !vr.is_object()) {
        return Err("SteamVR 配置文件 JSON 解析失败，已中止修改以保护原文件");
      }
    }

    if (!vr.contains("driver_01spacecalibrator") || !vr["driver_01spacecalibrator"].is_object()) {
      vr["driver_01spacecalibrator"] = nlohmann::ordered_json::object();
    }
    auto& drv = vr["driver_01spacecalibrator"];
    drv["enable"] = enabled;
    if (enabled && drv.contains("blocked_by_safe_mode")) {
      drv["blocked_by_safe_mode"] = false;
    }

    const std::string vrOut = vr.dump(3, ' ', false, nlohmann::ordered_json::error_handler_t::replace) + "\n";
    if (!openhouse::installer::WriteFileAtomic(vrsettingsPath, vrOut)) {
      return Err("无法原子写入 SteamVR 配置文件: " + openhouse::installer::Utf8(vrsettingsPath));
    }

    const auto drvInfo = DetectExternalSpaceCalibDriver(params, vrpaths);
    std::string driverPath = drvInfo.driverPath;
    const fs::path markerPath = ExternalSpaceCalibMarkerFile();
    if (driverPath.empty()) {
      std::string prevText;
      if (fs::exists(markerPath, ec) && openhouse::installer::ReadFile(markerPath, &prevText)) {
        const json prev = json::parse(prevText, nullptr, false);
        if (prev.is_object() && prev.contains("driverPath") && prev["driverPath"].is_string()) {
          driverPath = prev["driverPath"].get<std::string>();
        }
      }
    }

    nlohmann::ordered_json marker = nlohmann::ordered_json::object();
    marker["disabledByXjb"] = !enabled;
    marker["driverPath"] = driverPath;
    const std::string markerOut = marker.dump(2, ' ', false, nlohmann::ordered_json::error_handler_t::replace) + "\n";
    if (!openhouse::installer::WriteFileAtomic(markerPath, markerOut)) {
      return Err("SteamVR 配置已更新，但无法写入状态记录: " + openhouse::installer::Utf8(markerPath));
    }

    const bool vrserverRunning = IsVrserverProcessRunning();
    return Ok({
      {"enabled", enabled},
      {"disabledByXjb", !enabled},
      {"needsRestart", vrserverRunning}
    });
  }
  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
