// Preserve and verify SteamVR's lighthouse driver throughout installation and recovery.
#pragma once

#include "system.hpp"
#include <cstdint>

namespace openhouse::installer {

inline constexpr const char* kOpenhouseDriverMarker = "liblh session started";
using InstallLog = std::function<void(const std::string&)>;

// Covers the backup, driver and installed package. Held across the whole install or uninstall.
class DriverInstallLock {
 public:
  explicit DriverInstallLock(const fs::path& driverDirectory);
  ~DriverInstallLock();
  DriverInstallLock(const DriverInstallLock&) = delete;
  DriverInstallLock& operator=(const DriverInstallLock&) = delete;
 private:
  std::intptr_t handle_;
};

// OTA additionally requires an exact build and interlock match and pins the verified image.
std::string CheckPackagedDriver(const fs::path& source, const std::string& version = {});
std::string DriverSha256(const fs::path& path);
void KeepStockDriver(const fs::path& target, const fs::path& backup, const InstallLog& log);
void RestoreStockDriver(const fs::path& target, const fs::path& backup, const InstallLog& log);

}  // namespace openhouse::installer
