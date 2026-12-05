// The USB drives the installer flashes through: a 1.0 base station's bootloader ("CRP DISABLD",
// one 128 KiB firmware.bin that is its flash), and a dongle's UF2 bootloader (INFO_UF2.TXT;
// copying a .uf2 file onto it flashes the dongle).
//
// On Linux an unmounted drive is mounted with udisks (no root), as a file manager would.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "system.hpp"
#include "common/doorman_boards.hpp"

namespace openhouse::installer {

struct Drive {
  fs::path mount;      // where its files are
  std::string name;    // what the user sees: "E:" (Windows), "sdb" (Linux)
  std::string device;  // Linux: /dev/sdb (for unmounting); Windows: ""
  std::string usbSerial;  // USB serial when the device reports one.
  std::string usbPort;    // Physical USB topology, independent of the mount path.
  std::string attachment; // OS connection instance, changes when the device reconnects.
};

// ---- 1.0 base station ----
std::vector<Drive> FindBaseStations();     // bootloader drives with a 128 KiB firmware.bin
// Writes require the original connection. A later read-only verification may follow a
// serial to a different mount. A serial-less bootloader is verified only on its original connection.
inline const Drive* MatchBaseStation(const Drive& selected, const std::vector<Drive>& drives,
                                     bool afterReplug = false) {
  if (selected.usbSerial.empty() &&
      (afterReplug || drives.size() != 1 || selected.usbPort.empty() || selected.attachment.empty())) return nullptr;
  const Drive* match = nullptr;
  for (const auto& drive : drives) {
    if (drive.usbSerial != selected.usbSerial) continue;
    if (selected.usbSerial.empty() && drive.usbPort != selected.usbPort) continue;
    if (match) return nullptr;  // Duplicate USB serials are ambiguous.
    match = &drive;
  }
  if (!match) return nullptr;
  if (afterReplug) return match;
  if (match->mount != selected.mount ||
      (!selected.usbPort.empty() && match->usbPort != selected.usbPort) ||
      (!selected.attachment.empty() && match->attachment != selected.attachment)) return nullptr;
  return match;
}
bool ReadBaseStation(const Drive& d, std::string* image);  // the whole 128 KiB
// Writes `image` over firmware.bin in place, sector by sector, straight to the device (a copy
// or a file-manager drag can scramble the flash). `progress` 0..1.
bool WriteBaseStation(const Drive& d, const std::string& image, std::string* error, const std::function<void(float)>& progress);
// What's wrong with a base station image, or "" when it's fine to write.
std::string CheckBaseStationImage(const std::string& image);

// ---- UF2 bootloaders (dongles) ----
struct Uf2Drive : Drive {
  std::string board;          // INFO_UF2.TXT "Board-ID"
  std::string model;          // INFO_UF2.TXT "Model"
  std::string softDevice;     // Raw INFO_UF2.TXT model/version or absence marker.
  bool is52833 = false;       // INFO_UF2.TXT indicates nRF52833
  bool is52840 = false;       // INFO_UF2.TXT indicates nRF52840
};
std::vector<Uf2Drive> FindUf2Drives();
bool CopyUf2Image(const Uf2Drive& d, const lh::doorman_boards::Board& board, const std::vector<uint8_t>& data,
                  std::string* error, const std::function<void(float)>& progress);
bool CopyUf2(const Uf2Drive& d, const fs::path& boardZip, std::string* error, const std::function<void(float)>& progress);

void Eject(const Drive& d);  // Linux: unmount; Windows: nothing (the device resets itself)

}  // namespace openhouse::installer
