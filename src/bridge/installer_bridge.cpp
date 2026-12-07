#include "bridge_commands.hpp"
#include "bridge_runtime.hpp"
#include "driver_install.hpp"
#include "lh/version.hpp"

#include <array>
#include <cctype>
#include <climits>
#include <cstring>
#include <optional>

namespace xjb::bridge {
namespace {
std::optional<int> ParsePrefixedInt(const std::string& token, const char* prefix) {
  const size_t pLen = std::strlen(prefix);
  if (token.size() <= pLen || token.compare(0, pLen, prefix) != 0) return std::nullopt;
  size_t idx = pLen;
  if (idx < token.size() && token[idx] == '.') ++idx;
  if (idx >= token.size()) return std::nullopt;
  long long val = 0;
  for (; idx < token.size(); ++idx) {
    const char c = token[idx];
    if (c < '0' || c > '9') return std::nullopt;
    val = val * 10 + (c - '0');
    if (val > INT_MAX) return std::nullopt;
  }
  return static_cast<int>(val);
}

// Matches updater.rs::parse_version: [major, minor, patch, rc, rev]
std::optional<std::array<int, 5>> ParseSemver(const std::string& raw) {
  size_t start = 0;
  size_t end = raw.size();
  while (start < end && std::isspace(static_cast<unsigned char>(raw[start]))) ++start;
  while (end > start && std::isspace(static_cast<unsigned char>(raw[end - 1]))) --end;
  if (start < end && (raw[start] == 'v' || raw[start] == 'V')) ++start;
  if (start >= end || raw[start] < '0' || raw[start] > '9') return std::nullopt;

  std::array<int, 5> out{0, 0, 0, INT_MAX, 0};
  size_t i = start;
  for (int part = 0; part < 4; ++part) {
    if (i >= end || raw[i] < '0' || raw[i] > '9') break;
    long long val = 0;
    while (i < end && raw[i] >= '0' && raw[i] <= '9') {
      val = val * 10 + (raw[i] - '0');
      if (val > INT_MAX) return std::nullopt;
      ++i;
    }
    if (part < 3) out[size_t(part)] = static_cast<int>(val);
    else out[4] = static_cast<int>(val);
    if (i < end && raw[i] == '.') ++i;
    else break;
  }

  if (i < end) {
    std::string rest = raw.substr(i, end - i);
    for (char& c : rest) {
      if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    size_t pos = 0;
    while (pos <= rest.size()) {
      const size_t dash = rest.find('-', pos);
      const std::string token = rest.substr(pos, dash == std::string::npos ? std::string::npos : dash - pos);
      if (!token.empty()) {
        if (const auto rc = ParsePrefixedInt(token, "rc")) {
          out[3] = *rc;
        } else if (const auto zh = ParsePrefixedInt(token, "zh")) {
          out[4] = *zh;
        } else if (const auto cn = ParsePrefixedInt(token, "cn")) {
          out[4] = *cn;
        } else if (const auto r = ParsePrefixedInt(token, "r")) {
          out[4] = *r;
        }
      }
      if (dash == std::string::npos) break;
      pos = dash + 1;
    }
  }
  return out;
}

json BuildInstallerStatusJson(const std::string& customRoot = {}) {
  openhouse::installer::SteamVR svr = customRoot.empty()
      ? openhouse::installer::FindSteamVR()
      : openhouse::installer::SteamVR{openhouse::installer::Path(customRoot), true};
  const bool validFolder = !svr.root.empty() && openhouse::installer::IsSteamVRFolder(svr.root);
  const auto st = validFolder
      ? openhouse::installer::ReadStatus(svr.root)
      : openhouse::installer::DriverStatus{};
  std::error_code ec;
  const fs::path dataDir = openhouse::installer::DataDirectory();
  const bool replaced = !st.openhouse && st.driverFound &&
                        (st.backup || fs::exists(dataDir / "package", ec) || fs::exists(dataDir / "xjbhouse.vrmanifest", ec));
  const auto pkgVer = ParseSemver(lh::kVersion);
  const auto instVer = ParseSemver(st.version);
  const bool driverOutdated = st.openhouse &&
      (st.version.empty() || (pkgVer.has_value() && (!instVer.has_value() || *instVer < *pkgVer)));
  return json{
    {"product", lh::kProductDisplayName},
    {"version", lh::kVersion},
    {"steamvrRoot", openhouse::installer::Utf8(svr.root)},
    {"steamvrSaved", svr.saved},
    {"steamvrValid", validFolder},
    {"driverFound", st.driverFound},
    {"installed", st.openhouse},
    {"installedVersion", st.version},
    {"driverOutdated", driverOutdated},
    {"buildTime", st.buildTime},
    {"hasStockBackup", st.backup},
    {"replaced", replaced},
    {"packageHasDriver", openhouse::installer::PackageHasDriver()},
    {"deviceAccessInstalled", openhouse::installer::DeviceAccessInstalled()},
    {"runningRuntimes", openhouse::installer::RunningRuntimes()},
    {"dataDir", lh::platform::DataDirectory()}
  };
}

std::string GetJsonString(const json& obj, const char* key) {
  if (!obj.is_object()) return {};
  const auto it = obj.find(key);
  return it != obj.end() && it->is_string() ? it->get<std::string>() : std::string();
}

bool GetJsonBool(const json& obj, const char* key, bool fallback = false) {
  if (!obj.is_object()) return fallback;
  const auto it = obj.find(key);
  return it != obj.end() && it->is_boolean() ? it->get<bool>() : fallback;
}

const char* AcquireInstallerFlashGuard(lh::platform::FirmwareFlashLock* guard) {
  if (g_job.Running()) {
    return "当前正在执行硬件固件刷写任务，请等待刷写完成后再执行此操作";
  }
  if (!guard->TryAcquire()) {
    return "检测到其他进程（如 SteamVR 后台驱动或独立刷机工具）正在刷写固件，已拒绝操作，请等待刷写完成后再试";
  }
  if (g_job.Running()) {
    guard->Release();
    return "当前正在执行硬件固件刷写任务，请等待刷写完成后再执行此操作";
  }
  return nullptr;
}

}  // namespace

char* InstallerCommand(const std::string& method, const json& params) {
  // ---- Running Runtimes (Steam / SteamVR) ----
  if (method == "runtimes.list") {
    return Ok({{"running", openhouse::installer::RunningRuntimes()}});
  }
  if (method == "runtimes.close") {
    lh::platform::FirmwareFlashLock flashGuard;
    if (const char* busy = AcquireInstallerFlashGuard(&flashGuard)) return Err(busy);
    const bool closed = openhouse::installer::CloseRuntimes();
    const auto still = openhouse::installer::RunningRuntimes();
    if (!closed || !still.empty()) {
      std::string names;
      for (const auto& r : still) names += (names.empty() ? "" : ", ") + r;
      if (names.empty()) names = "未知残留进程";
      return Err("部分进程未能自动关闭 (" + names + ")，请手动退出 Steam 与 SteamVR");
    }
    return Ok({{"closed", true}, {"running", still}});
  }

  // ---- Installer & SteamVR Folder ----
  if (method == "installer.status") {
    return Ok(BuildInstallerStatusJson(GetJsonString(params, "steamvr")));
  }

  if (method == "installer.pick_steamvr") {
    const std::string picked = openhouse::installer::PickFolder("选择 SteamVR 安装目录");
    if (picked.empty()) return Ok({{"cancelled", true}});
    fs::path chosen = openhouse::installer::Path(picked);
    for (const fs::path& c : {chosen, chosen / "SteamVR", chosen / "common" / "SteamVR", chosen / "steamapps" / "common" / "SteamVR"}) {
      if (openhouse::installer::IsSteamVRFolder(c)) {
        chosen = c;
        break;
      }
    }
    if (!openhouse::installer::IsSteamVRFolder(chosen)) {
      return Err("所选目录不是有效的 SteamVR 安装目录 (未找到 drivers/lighthouse)");
    }
    openhouse::installer::RememberSteamVR(chosen);
    return Ok(BuildInstallerStatusJson(openhouse::installer::Utf8(chosen)));
  }

  if (method == "installer.set_steamvr") {
    fs::path chosen = openhouse::installer::Path(GetJsonString(params, "steamvr"));
    for (const fs::path& c : {chosen, chosen / "SteamVR", chosen / "common" / "SteamVR", chosen / "steamapps" / "common" / "SteamVR"}) {
      if (openhouse::installer::IsSteamVRFolder(c)) {
        chosen = c;
        break;
      }
    }
    if (!openhouse::installer::IsSteamVRFolder(chosen)) {
      return Err("该路径不是有效的 SteamVR 安装目录");
    }
    openhouse::installer::RememberSteamVR(chosen);
    return Ok(BuildInstallerStatusJson(openhouse::installer::Utf8(chosen)));
  }

  if (method == "installer.install") {
    lh::platform::FirmwareFlashLock flashGuard;
    if (const char* busy = AcquireInstallerFlashGuard(&flashGuard)) return Err(busy);
    const auto running = openhouse::installer::RunningRuntimes();
    if (!running.empty() && !GetJsonBool(params, "force", false)) {
      std::string names;
      for (const auto& r : running) names += (names.empty() ? "" : ", ") + r;
      return Err("请先关闭正在运行的进程后再安装: " + names);
    }
    const fs::path root = ResolveSteamVR(params);
    if (root.empty() || !openhouse::installer::IsSteamVRFolder(root)) {
      return Err("未找到有效的 SteamVR 安装目录，请先选择目录");
    }
    std::vector<std::string> logs;
    openhouse::installer::InstallOptions opts;
    openhouse::installer::InstallDriver(root, opts, [&](const std::string& l) { logs.push_back(l); });
    openhouse::installer::RememberSteamVR(root);
    return Ok({{"logs", logs}, {"status", BuildInstallerStatusJson(openhouse::installer::Utf8(root))}});
  }

  if (method == "installer.uninstall") {
    lh::platform::FirmwareFlashLock flashGuard;
    if (const char* busy = AcquireInstallerFlashGuard(&flashGuard)) return Err(busy);
    const auto running = openhouse::installer::RunningRuntimes();
    if (!running.empty() && !GetJsonBool(params, "force", false)) {
      std::string names;
      for (const auto& r : running) names += (names.empty() ? "" : ", ") + r;
      return Err("请先关闭正在运行的进程后再卸载: " + names);
    }
    const fs::path root = ResolveSteamVR(params);
    if (root.empty() || !openhouse::installer::IsSteamVRFolder(root)) {
      return Err("未找到有效的 SteamVR 安装目录");
    }
    std::vector<std::string> logs;
    openhouse::installer::UninstallDriver(root, [&](const std::string& l) { logs.push_back(l); });
    return Ok({{"logs", logs}, {"status", BuildInstallerStatusJson(openhouse::installer::Utf8(root))}});
  }

  return Err("Unknown bridge method: " + method);
}
}  // namespace xjb::bridge
