#pragma once

#ifdef _WIN32
#include "flash_interlock_version.hpp"
#include "platform.hpp"
#include <algorithm>
#include <cstring>
#include <nlohmann/json.hpp>
#include <string_view>

namespace lh::platform {

// The stock driver does not participate in tracking_usb.lock. Keep the actual
// driver image closed to new loads and replacement until the last writer exits.
// Never execute a DLL just to inspect it.
class SteamVrFlashGuard {
 public:
  SteamVrFlashGuard() = default;
  SteamVrFlashGuard(const SteamVrFlashGuard&) = delete;
  SteamVrFlashGuard& operator=(const SteamVrFlashGuard&) = delete;
  ~SteamVrFlashGuard() { for (HANDLE file : files_) CloseHandle(file); }

  const std::vector<HANDLE>& Files() const { return files_; }

  const char* Acquire(const std::filesystem::path& requested) {
    namespace fs = std::filesystem;
    try {
      std::vector<fs::path> images;
      const auto add = [&](const fs::path& root) {
        if (!root.is_absolute()) return false;
        const auto path = fs::weakly_canonical(root) / "drivers/lighthouse/bin/win64/driver_lighthouse.dll";
        for (const auto& other : images)
          if (_wcsicmp(other.c_str(), path.c_str()) == 0) return true;
        images.push_back(path);
        return true;
      };
      if (!requested.empty() && !add(requested)) return kUnknown;
      if (const auto env = Env("STEAMVR_PATH"); !env.empty() && !add(FsPath(env))) return kUnknown;

      // Check both the selected install and OpenVR's active runtime. A stale
      // installer path must not hide a second, newly updated Steam library.
      const auto saved = Config(FsPath(ConfigDirectory()) / "installer.json");
      if (!saved.is_object()) return kUnknown;
      if (saved.contains("steamvr")) {
        const auto dir = saved.at("steamvr").get<std::string>();
        if (!dir.empty() && !add(FsPath(dir))) return kUnknown;
      }
      const auto vrpath = FsPath(OpenVRPathsFile());
      if (fs::exists(vrpath)) {
        const auto paths = Config(vrpath);
        if (!paths.is_object() || !paths.contains("runtime") || !paths.at("runtime").is_array())
          return kUnknown;
        for (const auto& entry : paths.at("runtime")) {
          const auto path = FsPath(entry.get<std::string>());
          if (!path.is_absolute()) return kUnknown;
          // OpenVR can list other runtimes which have no Lighthouse driver.
          if ((fs::exists(path / "drivers/lighthouse") || fs::exists(path / "bin/win64/vrserver.exe") ||
               _wcsicmp(path.filename().c_str(), L"SteamVR") == 0) && !add(path)) return kUnknown;
        }
      }
      const auto standard = FsPath(SteamRoot()) / "steamapps/common/SteamVR";
      if (fs::exists(standard) && !add(standard)) return kUnknown;
      const auto data = FsPath(DataDirectory());
      const bool managed = fs::exists(data / "xjbhouse.vrmanifest") || fs::exists(data / "package");
      if (images.empty() && managed) return kUnknown;

      files_.reserve(images.size());
      for (const auto& dll : images) {
        // A no-share read alone may succeed on an already mapped DLL. Request
        // FILE_WRITE_DATA only to detect image mappings. Never write or truncate
        // the DLL. Retain just a read handle to the same exclusive file object.
        HANDLE probe = CreateFileW(dll.c_str(), GENERIC_READ | FILE_WRITE_DATA, 0, nullptr,
                                   OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        if (probe == INVALID_HANDLE_VALUE) {
          if (GetLastError() == ERROR_ACCESS_DENIED)
            return "没有权限检查 SteamVR 定位驱动是否正在使用。未开始写入";
          return "无法独占 SteamVR 定位驱动，请等待 SteamVR 更新完成并退出 Steam 后重试。未开始写入";
        }
        HANDLE file = nullptr;
        const BOOL copied = DuplicateHandle(GetCurrentProcess(), probe, GetCurrentProcess(), &file,
                                            FILE_GENERIC_READ, FALSE, 0);
        CloseHandle(probe);
        if (!copied) return kUnknown;
        files_.push_back(file);
        const bool backup = fs::exists(fs::path(dll) += ".stock") || fs::exists(fs::path(dll) += ".stock.sha256");
        if (const char* error = Inspect(file, managed || backup)) return error;
      }
      return nullptr;
    } catch (const std::exception&) {
      return kUnknown;
    }
  }

 private:
  static constexpr const char* kUnknown = "无法确认 SteamVR 驱动状态，请检查 SteamVR 安装目录。未开始写入";
  std::vector<HANDLE> files_;

  static nlohmann::json Config(const std::filesystem::path& file) {
    if (!std::filesystem::exists(file)) return nlohmann::json::object();
    std::ifstream input(file, std::ios::binary);
    return nlohmann::json::parse(input, nullptr, false);
  }

  static const char* Inspect(HANDLE file, bool managed) {
    // Read bounded chunks, including a prefix from the preceding chunk for
    // markers split across a boundary. Developer DLLs can exceed 150 MiB.
    constexpr size_t overlap = 64;
    std::string buffer(65536 + overlap, '\0');
    bool factory = false, aware = false, first = true;
    size_t kept = 0;
    for (;;) {
      DWORD n = 0;
      if (!::ReadFile(file, buffer.data() + kept, 65536, &n, nullptr)) return kUnknown;
      if (!n) break;
      const std::string_view part(buffer.data(), kept + n);
      if (first && !part.starts_with("MZ")) return kUnknown;
      first = false;
      factory |= part.find("HmdDriverFactory") != part.npos;
      aware |= part.find(LH_FLASH_INTERLOCK_MARKER) != part.npos;
      managed |= part.find("liblh session started") != part.npos ||
                 part.find("xjbhouse-version:") != part.npos || part.find("openhouse-version:") != part.npos;
      if (factory && aware) return nullptr;
      kept = std::min(overlap, part.size());
      std::memmove(buffer.data(), part.data() + part.size() - kept, kept);
    }
    if (!factory) return kUnknown;
    // Standalone users who never installed XJB retain offline use with the
    // stock image exclusively held and its host processes confirmed absent.
    if (managed) return "XJBHouse 定位驱动已被覆盖或不支持刷写互斥，请在驱动页修复或升级后重试。未开始写入";
    return nullptr;
  }
};

}  // namespace lh::platform
#endif
