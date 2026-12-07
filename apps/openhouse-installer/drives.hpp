// The USB drives the installer flashes through: a 1.0 base station's bootloader ("CRP DISABLD",
// one 128 KiB firmware.bin that is its flash), and a dongle's UF2 bootloader (INFO_UF2.TXT;
// copying a .uf2 file onto it flashes the dongle).
//
// On Linux an unmounted drive is mounted with udisks (no root), as a file manager would.
#pragma once
#include <algorithm>
#include <cctype>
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
// Matches a 1.0 base station bootloader drive by mount (or USB serial when present), falling back
// to the sole mounted CRP DISABLD drive so missing USB serial/port/attachment never blocks recovery.
inline const Drive* MatchBaseStation(const Drive& selected, const std::vector<Drive>& drives,
                                     bool afterReplug = false) {
  if (drives.empty()) return nullptr;
  if (!selected.usbSerial.empty()) {
    for (const auto& drive : drives) {
      if (drive.usbSerial == selected.usbSerial) return &drive;
    }
  }
  if (!selected.mount.empty()) {
    for (const auto& drive : drives) {
      if (drive.mount == selected.mount) return &drive;
    }
  }
  if (drives.size() == 1 && (afterReplug || (selected.usbSerial.empty() && selected.mount.empty()))) {
    return &drives.front();
  }
  return nullptr;
}
bool ReadBaseStation(const Drive& d, std::string* image);  // the whole 128 KiB
// Writes `image` over firmware.bin in place, sector by sector, straight to the device (a copy
// or a file-manager drag can scramble the flash). `progress` 0..1.
bool WriteBaseStation(const Drive& d, const std::string& image, std::string* error, const std::function<void(float)>& progress);
// What's wrong with a base station image, or "" when it's fine to write.
std::string CheckBaseStationImage(const std::string& image);

struct BaseStationImageCandidate {
  fs::path path;
  int64_t mtimeTicks = 0;  // last_write_time().time_since_epoch().count()
};

// Deterministic selection among packaged 1.0 base station `.bin` images:
// 1. Prefer `.bin` whose filename contains the 7-char short commit from `preferredCommit` (BUILD.json's source_commit).
// 2. Break ties / fallback by newest `mtimeTicks`.
// 3. Break ties by lexicographically greatest filename.
inline fs::path SelectBaseStationImage(const std::vector<BaseStationImageCandidate>& candidates,
                                       const std::string& preferredCommit = {}) {
  auto toLower = [](std::string s) {
    for (char& c : s) c = char(std::tolower(static_cast<unsigned char>(c)));
    return s;
  };
  auto trim = [](const std::string& s) {
    size_t a = 0;
    while (a < s.size() && std::isspace(static_cast<unsigned char>(s[a]))) ++a;
    size_t z = s.size();
    while (z > a && std::isspace(static_cast<unsigned char>(s[z - 1]))) --z;
    return s.substr(a, z - a);
  };
  auto pathUtf8 = [](const fs::path& p) {
    const std::u8string u = p.u8string();
    return std::string(reinterpret_cast<const char*>(u.data()), u.size());
  };

  std::string commit = toLower(trim(preferredCommit));
  if (commit.size() > 7) commit.resize(7);

  const BaseStationImageCandidate* best = nullptr;
  std::string bestName;
  bool bestCommitMatch = false;
  for (const auto& c : candidates) {
    if (toLower(pathUtf8(c.path.extension())) != ".bin") continue;
    const std::string name = pathUtf8(c.path.filename());
    const std::string nameLower = toLower(name);
    const bool commitMatch = !commit.empty() && nameLower.find(commit) != std::string::npos;
    if (!best ||
        (commitMatch != bestCommitMatch ? commitMatch
         : (c.mtimeTicks != best->mtimeTicks ? c.mtimeTicks > best->mtimeTicks : name > bestName))) {
      best = &c;
      bestName = name;
      bestCommitMatch = commitMatch;
    }
  }
  return best ? best->path : fs::path{};
}

// Scans `basestationDir` for `.bin` files and selects deterministically using `BUILD.json`
// (defaults to `basestationDir.parent_path().parent_path() / "BUILD.json"`).
fs::path SelectBaseStationImage(const fs::path& basestationDir, const fs::path& buildJsonPath = {});

// ---- UF2 bootloaders (dongles) ----
struct Uf2Drive : Drive {
  std::string board;          // INFO_UF2.TXT "Board-ID"
  std::string model;          // INFO_UF2.TXT "Model"
  std::string softDevice;     // Raw INFO_UF2.TXT model/version or absence marker.
  bool is52833 = false;       // INFO_UF2.TXT indicates nRF52833
  bool is52840 = false;       // INFO_UF2.TXT indicates nRF52840
};
std::vector<Uf2Drive> FindUf2Drives();

// Validates UF2 binary structure: non-empty, 512-byte block aligned, valid UF2 block
// magics (0x0A324655 / 0x9E5D5157 / 0x0AB16F30), valid payload size (<= 476), and
// consistent block numbering before any bytes are written to a bootloader drive.
inline bool ValidateUf2Image(const std::vector<uint8_t>& data, std::string* error = nullptr) {
  auto fail = [&](const std::string& msg) {
    if (error) *error = msg;
    return false;
  };
  constexpr size_t kBlock = 512;
  if (data.empty()) return fail("UF2 firmware image is empty");
  if ((data.size() % kBlock) != 0) {
    return fail("UF2 firmware image size is not 512-byte aligned (" + std::to_string(data.size()) + " bytes)");
  }
  const uint32_t totalBlocks = static_cast<uint32_t>(data.size() / kBlock);
  auto readU32 = [&](size_t off) -> uint32_t {
    return uint32_t(data[off]) | (uint32_t(data[off + 1]) << 8) |
           (uint32_t(data[off + 2]) << 16) | (uint32_t(data[off + 3]) << 24);
  };
  for (uint32_t i = 0; i < totalBlocks; ++i) {
    const size_t base = size_t(i) * kBlock;
    const uint32_t magic0 = readU32(base + 0);
    const uint32_t magic1 = readU32(base + 4);
    const uint32_t payloadSize = readU32(base + 16);
    const uint32_t blockNo = readU32(base + 20);
    const uint32_t numBlocks = readU32(base + 24);
    const uint32_t magicEnd = readU32(base + 508);
    if (magic0 != 0x0A324655u || magic1 != 0x9E5D5157u || magicEnd != 0x0AB16F30u) {
      return fail("UF2 firmware image has invalid magic at block " + std::to_string(i));
    }
    if (payloadSize > 476u) {
      return fail("UF2 firmware image has invalid payload size at block " + std::to_string(i));
    }
    if (numBlocks != totalBlocks || blockNo >= numBlocks) {
      return fail("UF2 firmware image has inconsistent block metadata at block " + std::to_string(i));
    }
  }
  return true;
}
// Writes UF2 data in 8 KiB chunks up to the final <= 8 KiB tail, then in 512-byte UF2 blocks.
// `writeChunk(ptr, size, isFinalBlock)` performs the OS write (and optional flush/sync).
// If it fails ONLY on the final 512-byte block (`off + size >= data.size()`) and
// `tolerateFinalBlockDetach` is true, returns true so the caller's post-flash HID check verifies
// whether the bootloader accepted the image and auto-reset. Any failure before the final block
// returns false.
inline bool WriteUf2Blocks(const std::vector<uint8_t>& data,
                           const std::function<bool(const uint8_t*, size_t, bool)>& writeChunk,
                           const std::function<void(float)>& progress = nullptr,
                           bool tolerateFinalBlockDetach = true) {
  if (data.empty() || !writeChunk) return false;
  constexpr size_t kBulk = 8192;
  constexpr size_t kBlock = 512;
  size_t off = 0;
  while (off < data.size()) {
    const size_t remaining = data.size() - off;
    const size_t size = remaining > kBulk ? kBulk : std::min(kBlock, remaining);
    const bool isFinalBlock = (off + size >= data.size());
    if (!writeChunk(data.data() + off, size, isFinalBlock)) {
      if (isFinalBlock && tolerateFinalBlockDetach) {
        if (progress) progress(1.0f);
        return true;
      }
      return false;
    }
    off += size;
    if (progress) progress(float(off) / float(data.size()));
  }
  return true;
}

bool CopyUf2Image(const Uf2Drive& d, const lh::doorman_boards::Board& board, const std::vector<uint8_t>& data,
                  std::string* error, const std::function<void(float)>& progress);
bool CopyUf2(const Uf2Drive& d, const fs::path& boardZip, std::string* error, const std::function<void(float)>& progress);

void Eject(const Drive& d);  // Linux: unmount; Windows: nothing (the device resets itself)

}  // namespace openhouse::installer
