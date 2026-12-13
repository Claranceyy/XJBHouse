// Trackers' and controllers' radio firmware: which devices take which image, finding them
// (wired, behind a Valve/HTC Watchman dongle, behind a Doorman Dongle), and flashing them.
//
// The table comes from SteamVR's own firmware manifests (drivers/*/resources/firmware/
// manifest.vrfirmware): each device's hardware id (feature report 0x05, bytes 41-44) with the
// arguments SteamVR's lighthouse_watchman_update takes for its radio. Every 2.0-era device
// (nRF52 radio) takes the same image with --target=nrf52; the Vive Tracker 1.0 (nRF51) its own
// with -rnt, the Vive wand (nRF51 too) with -rn from its bootloader. Anything else (headsets,
// base stations) is never flashed here.
#pragma once
#include <algorithm>
#include <array>
#include <cctype>
#include <cstdio>
#include <cstring>
#include "common/doorman_boards.hpp"
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "system.hpp"

namespace openhouse::installer {

// Closing: a background scan (ScanThread set on its thread) gives up its slow device requests at
// once, so the window doesn't wait for it. Jobs (flashing) aren't scans and always finish.
inline std::atomic<bool> g_closing{false};
inline thread_local bool t_scan = false;
inline bool ScanStopping() { return t_scan && g_closing; }

// Newer: nRF52 radios (doorman-radio-wm3.fw). Tracker10: HTC's nRF51 "vrc module" radios, in the
// VIVE Tracker 1.0 and the VIVE wand (doorman-radio-neo.bin).
enum class RadioFamily { Newer, Tracker10, Unsupported };

struct RadioModel {
  uint32_t hwid = 0;
  std::string name;
  RadioFamily family = RadioFamily::Unsupported;
  bool known = false;  // false: a device openhouse has never seen (the user reports its id)
};
RadioModel ModelFor(uint32_t hwid);

// openhouse's images (the package's firmwares/ folder), and SteamVR's stock one for a device.
fs::path FirmwareFolder();
fs::path OurRadioImage(RadioFamily family);
fs::path StockRadioImage(const fs::path& steamvr, uint32_t hwid);  // "" if SteamVR has none for it
// Every device SteamVR's manifests have a radio file for that openhouse's radio replaces.
struct StockModel {
  uint32_t hwid = 0;
  std::string name;
  RadioFamily family = RadioFamily::Unsupported;
  fs::path image;
};
std::vector<StockModel> StockModels(const fs::path& steamvr);

// A radio app image ready to send: the file's image without a SteamVR .fw trailer.
struct RadioImage {
  std::string data;
  RadioFamily family = RadioFamily::Unsupported;
  uint32_t version = 0;
};
bool LoadRadioImage(const fs::path& file, RadioImage* image, std::string* error);
// Doorman radio versions are 0x6A....... (wm3) and 0x0A....... (neo); stock ones are build times.
bool IsDoormanRadio(uint32_t version);
uint32_t OurRadioVersion(RadioFamily family);  // the packaged image's, 0 if missing

using Progress = std::function<void(float, const std::string&)>;  // 0..1, and what's happening

// ---- wired (USB cable): SteamVR's lighthouse_watchman_update ----
enum class WatchmanOutcome { Ok, Failed, WrongMode, NotFound, Skipped };

// Classifies stdout/stderr lines and exit code from SteamVR's lighthouse_watchman_update.
// The tool returns exit code 0 even when a Watchman v3 device reconnects in bootloader/wrong mode,
// so callers must verify both the exit code and positive completion output.
inline WatchmanOutcome ClassifyWatchmanOutput(int rc, const std::vector<std::string>& lines,
                                              std::string* reason = nullptr) {
  auto toLower = [](const std::string& s) {
    std::string out = s;
    for (char& c : out) c = char(std::tolower(static_cast<unsigned char>(c)));
    return out;
  };
  auto trim = [](const std::string& s) {
    size_t a = 0;
    while (a < s.size() && std::isspace(static_cast<unsigned char>(s[a]))) ++a;
    size_t z = s.size();
    while (z > a && std::isspace(static_cast<unsigned char>(s[z - 1]))) --z;
    return s.substr(a, z - a);
  };
  auto containsCI = [&](const std::string& haystack, const char* needleLower) {
    return toLower(haystack).find(needleLower) != std::string::npos;
  };
  auto hasWordToken = [](const std::string& low, const char* token) {
    const size_t tlen = std::strlen(token);
    size_t pos = 0;
    while ((pos = low.find(token, pos)) != std::string::npos) {
      auto isIdent = [](char c) {
        const unsigned char u = static_cast<unsigned char>(c);
        return std::isalnum(u) || c == '_' || c == '\\' || c == '/';
      };
      const bool leftOk = (pos == 0) || !isIdent(low[pos - 1]);
      const bool rightOk = (pos + tlen >= low.size()) || !isIdent(low[pos + tlen]);
      if (leftOk && rightOk) return true;
      pos += tlen;
    }
    return false;
  };
  auto isFailureLine = [&](const std::string& line) {
    const std::string low = toLower(line);
    return low.find("error:") != std::string::npos ||
           low.find("unable to") != std::string::npos ||
           hasWordToken(low, "failed");
  };
  auto isExplicitSuccessLine = [&](const std::string& line) {
    return toLower(trim(line)).find("successfully updated firmware") != std::string::npos;
  };
  auto isDoneLine = [&](const std::string& line) {
    const std::string t = trim(line);
    if (t.empty()) return false;
    const std::string low = toLower(t);
    if (low == "done" || low == "done." || low == "done!") return true;
    if (low.find("not done") != std::string::npos) return false;
    size_t end = low.size();
    if (end > 0 && (low[end - 1] == '.' || low[end - 1] == '!')) --end;
    if (end >= 4 && low.compare(end - 4, 4, "done") == 0) {
      if (end == 4) return true;
      const char prev = low[end - 5];
      if (prev == ' ' || prev == '\t' || prev == '.' || prev == ':') return true;
    }
    return false;
  };

  std::string lastNonEmpty;
  std::string wrongModeLine, notFoundLine, skippedLine, errorLine;
  bool sawExplicitSuccess = false;
  bool sawDone = false;
  for (const auto& raw : lines) {
    const std::string line = trim(raw);
    if (line.empty()) continue;
    lastNonEmpty = line;
    if (wrongModeLine.empty() && containsCI(line, "reconnected in the wrong mode")) wrongModeLine = line;
    if (notFoundLine.empty() && containsCI(line, "found 0 matching devices")) notFoundLine = line;
    if (skippedLine.empty() && containsCI(line, "skipping")) skippedLine = line;
    if (errorLine.empty() && isFailureLine(line)) errorLine = line;
    if (isExplicitSuccessLine(line)) sawExplicitSuccess = true;
    if (isDoneLine(line)) sawDone = true;
  }

  auto setReason = [&](const std::string& r) {
    if (reason) *reason = r;
  };

  if (rc != 0) {
    if (rc < 0) {
      setReason("couldn't start SteamVR's firmware updater");
    } else if (!errorLine.empty()) {
      setReason(errorLine);
    } else if (!wrongModeLine.empty()) {
      setReason(wrongModeLine);
    } else if (!notFoundLine.empty()) {
      setReason(notFoundLine);
    } else if (!skippedLine.empty()) {
      setReason(skippedLine);
    } else if (!lastNonEmpty.empty()) {
      setReason(lastNonEmpty);
    } else {
      setReason("exit code " + std::to_string(rc));
    }
    return WatchmanOutcome::Failed;
  }

  if (!wrongModeLine.empty()) { setReason(wrongModeLine); return WatchmanOutcome::WrongMode; }
  if (!notFoundLine.empty()) { setReason(notFoundLine); return WatchmanOutcome::NotFound; }
  if (!errorLine.empty()) { setReason(errorLine); return WatchmanOutcome::Failed; }
  // When multiple Valve USB devices are connected, the updater may log "Skipping ..." for unrelated
  // devices before logging "Successfully updated firmware" for the target device.
  if (sawExplicitSuccess) { setReason({}); return WatchmanOutcome::Ok; }
  if (!skippedLine.empty()) { setReason(skippedLine); return WatchmanOutcome::Skipped; }
  if (sawDone) { setReason({}); return WatchmanOutcome::Ok; }

  setReason(lastNonEmpty.empty() ? "SteamVR's firmware updater exited without reporting completion" : lastNonEmpty);
  return WatchmanOutcome::Failed;
}

// Parses a Valve VRC 0x83 feature report TLV payload ([type:u8][u32 LE] records) and extracts
// TLV type 5 (radio firmware version) and optionally type 0 (device serial). Accepts both
// hidapi-prefixed ([0x00|0xFF, 0x83, len, ...]) and unprefixed ([0x83, len, ...]) buffers.
inline bool ParseVrcVersionReport(const uint8_t* buf, int len, uint32_t* radioVersion,
                                  uint32_t* serialOut = nullptr) {
  if (radioVersion) *radioVersion = 0;
  if (serialOut) *serialOut = 0;
  if (!buf || len < 3) return false;
  int start = -1;
  if ((buf[0] == 0x00u || buf[0] == 0xFFu) && buf[1] == 0x83u && buf[2] >= 5u) {
    start = 3;
  } else if (buf[0] == 0x83u && buf[1] >= 5u) {
    start = 2;
  } else {
    return false;
  }
  const int payloadLen = buf[start - 1];
  const int maxBytes = std::min(payloadLen, len - start);
  const int count = maxBytes / 5;
  if (count <= 0) return false;
  auto rd32 = [](const uint8_t* p) {
    return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
  };
  for (int i = 0; i < count; ++i) {
    const uint8_t* e = buf + start + 5 * i;
    if (e[0] == 0u && serialOut) *serialOut = rd32(e + 1);
    if (e[0] == 5u && radioVersion) *radioVersion = rd32(e + 1);
  }
  return true;
}

struct WiredDevice {
  std::string serial;  // LHR-...
  uint16_t pid = 0;
  RadioModel model;
  uint32_t radioVersion = 0;  // read via USB Interface 2 VRC 0x83 TLV type 5; 0 if unavailable
  bool bootloader = false;    // true for Watchman v3 Bootloader (28de:2301)
};

// SteamVR's lighthouse_watchman_update cannot target Vive Tracker 1.0, Vive Wand, or
// Watchman v3 Bootloader (28de:2301) by serial (-s); it opens the first matching USB ID.
// Refuse flashing any of those classes when more than one matching device is attached.
inline bool ValidateWiredFlashBatchUniqueness(const std::vector<WiredDevice>& liveDevices,
                                              const std::vector<WiredDevice>& chosen,
                                              std::string* error = nullptr) {
  constexpr uint32_t kWandHwidVal = 0x81010500u;
  auto isWand = [&](const WiredDevice& d) {
    return d.model.hwid == kWandHwidVal || d.pid == 0x2011u || d.pid == 0x2012u;
  };
  auto isTracker10 = [&](const WiredDevice& d) {
    return d.model.family == RadioFamily::Tracker10 && !isWand(d);
  };
  auto isV3Bootloader = [&](const WiredDevice& d) {
    return d.bootloader || d.pid == 0x2301u ||
           (d.model.family == RadioFamily::Newer && !d.serial.empty() && d.serial[0] == '(');
  };

  size_t liveWands = 0, liveTracker10s = 0, liveV3Boots = 0;
  for (const auto& d : liveDevices) {
    if (isWand(d)) ++liveWands;
    else if (isTracker10(d)) ++liveTracker10s;
    if (isV3Bootloader(d)) ++liveV3Boots;
  }

  for (const auto& d : chosen) {
    if (isWand(d) && liveWands > 1) {
      if (error) *error = "检测到同时连接了多台 VIVE 手柄（" + std::to_string(liveWands) +
                          " 台），SteamVR 工具无法按序列号区分；请先拔掉其余手柄，仅保留 1 台后再刷写";
      return false;
    }
    if (isTracker10(d) && liveTracker10s > 1) {
      if (error) *error = "检测到同时连接了多台 VIVE Tracker 1.0（" + std::to_string(liveTracker10s) +
                          " 台），SteamVR 工具无法按序列号区分；请先拔掉其余 1.0 追踪器，仅保留 1 台后再刷写";
      return false;
    }
    if (isV3Bootloader(d) && liveV3Boots > 1) {
      if (error) *error = "检测到同时连接了多个 Watchman v3 Bootloader 设备（" + std::to_string(liveV3Boots) +
                          " 台），无法按序列号区分；请先拔掉其余 Bootloader 设备，仅保留 1 台后再刷写";
      return false;
    }
  }
  return true;
}
std::vector<WiredDevice> FindWiredDevices();
// During post-update verification, open only the original device's interfaces.
std::vector<WiredDevice> FindWiredDevicesEx(bool bootloadersOnly, bool probeRadioVersion = true,
                                            const WiredDevice* target = nullptr);
fs::path WatchmanUpdateTool(const fs::path& steamvr);
enum class WiredOutcome { NotRun, Pending, Verified, Mismatch };
struct WiredReadback {
  WiredOutcome outcome = WiredOutcome::NotRun;
  uint32_t expected = 0, observed = 0;
};
bool FlashWired(const lh::platform::OfflineFlash& permit, const fs::path& steamvr, const WiredDevice& device, const fs::path& image, const Progress& progress,
                std::string* error, const std::function<void(const std::string&)>& log = nullptr,
                WiredReadback* readback = nullptr);
bool ExitWatchmanBootloader(const lh::platform::OfflineFlash& permit, const fs::path& steamvr, const Progress& progress, std::string* error,
                            const std::function<void(const std::string&)>& log = nullptr);

// ---- wireless ----
enum class Route { Watchman, Doorman };
struct WirelessDevice {
  Route route = Route::Watchman;
  std::string dongle;      // the dongle's serial
  std::string donglePath;  // its HID path
  int slot = -1;           // Doorman Dongle slot
  std::string serial;      // the device's (LHR-...), when known
  RadioModel model;
  uint32_t radioVersion = 0;
  std::array<uint8_t, 8> pairId{};
  std::string Key() const {
    std::string key = dongle + "/" + std::to_string(slot) + "/" + serial;
    if (route == Route::Doorman) {
      static constexpr char hex[] = "0123456789abcdef";
      key += '/';
      for (uint8_t b : pairId) { key += hex[b >> 4]; key += hex[b & 15]; }
    }
    return key;
  }
};
std::vector<WirelessDevice> FindWirelessDevices();
// Sends the image, has the radio check and keep it, then powers the device off: it installs the
// new radio the next time it's turned on.
bool FlashWireless(const WirelessDevice& device, const RadioImage& image, const Progress& progress, std::string* error);

// ---- Doorman Dongles ----
struct DoormanDongleInfo {
  std::string serial, path;
  uint16_t firmware = 0;
  unsigned xjbExtension = 0;
  bool softDeviceBuild = false;  // running the "_sd" build
  int board = 0;                 // 0 UF2 (Pro Micro style), 1 Holyiot 21017, 2 PCA10059, 3 Kuroshin (Nordic DFU),
                                 // 4 Valve Index HMD radio (Valve's bootloader)
  int bank = 0;                  // the bank it runs from (1 A, 2 B); 0: older firmware without banks
  int slots = 8;                 // the slots it has (it says so from firmware 0x002A; older ones have 8)
  int oldRadios = -1;            // its connected devices whose radio has an update (-1: not asked)
  const lh::doorman_boards::Board* Board() const { return lh::doorman_boards::Find(board, softDeviceBuild); }
  const lh::doorman_boards::Board* ExactBoard() const { return lh::doorman_boards::FindExact(board, softDeviceBuild); }
  bool NordicDfu() const { const auto* b = Board(); return b && std::strcmp(b->bootloader, "nordic_dfu") == 0; }
  bool Banked() const { return bank != 0; }   // updates itself over USB, no bootloader
  bool IndexRadio() const { const auto* b = Board(); return b && b->indexRadio; }
};
std::vector<DoormanDongleInfo> FindDoormanDongles();
bool RebootToBootloader(const DoormanDongleInfo& d);  // its UF2 drive appears (Nordic DFU boards: its serial port)
// One slot of a Doorman Dongle: paired or not, its device on or not, and the device (radio version,
// model) when it's on and answers.
struct DongleSlot {
  int slot = 0;
  bool paired = false, on = false, answered = false;
  WirelessDevice device;
  uint32_t storedRadio = 0;   // the radio version the dongle remembers for it, off too (fw 0x002C+; 0 unknown)
};
std::vector<DongleSlot> ScanDongleSlots(const DoormanDongleInfo& dongle);   // every slot it has
// Closes the device handles kept open between scans (the radio pages' Watchman dongles and wired
// devices), all but the Doorman Dongles' that the home page keeps checking. Going home.
void ReleaseDeviceHandles();
// Closes every pooled HID handle including Doorman Dongles (before launching doorman-dongle-manager
// so Windows doesn't stall opening handles the installer still holds).
void ReleaseAllDeviceHandles();
// Turns a device on a Doorman Dongle off (its main MCU's power-off command, as the driver sends it).
void PowerOffDevice(const WirelessDevice& device);

// Computes the inactive target bank base address from (board, runningBank) matching doorman/dongle-fw/src/banks.h,
// so the host can validate the vector table BEFORE sending CMD_BANK_BEGIN (which erases flash).
inline uint32_t ExpectedTargetBankAddress(const lh::doorman_boards::Board* board, int runningBank) {
  if (!board || !board->soc || board->indexRadio) return 0;
  if (runningBank != 1 && runningBank != 2) return 0;
  const bool is52833 = std::strcmp(board->soc, "nrf52833") == 0;
  const bool is52840 = std::strcmp(board->soc, "nrf52840") == 0;
  if (!is52833 && !is52840) return 0;
  uint32_t bankA = 0, bankB = 0;
  if (is52833) {
    bankA = board->softdevice ? 0x00032000u : 0x00010000u;
    bankB = board->softdevice ? 0x00048000u : 0x00030000u;
  } else {
    bankA = board->softdevice ? 0x00030000u : 0x00010000u;
    bankB = board->softdevice ? 0x0008E000u : 0x00070000u;
  }
  return runningBank == 1 ? bankB : bankA;
}

// Validates a bank firmware image's Cortex-M4 vector table (initial SP and Reset_Handler) against
// the target bank base returned by CMD_BANK_BEGIN and the target board's SoC SRAM bounds.
inline bool ValidateBankImageVectorTable(const std::vector<uint8_t>& image, uint32_t targetBank,
                                         const lh::doorman_boards::Board* board, std::string* error = nullptr) {
  auto setError = [&](const std::string& msg) {
    if (error) *error = msg;
  };
  if (image.size() < 8) {
    setError("firmware image is too small for vector table");
    return false;
  }
  if (targetBank == 0 || (targetBank & 0xFFFu) != 0) {
    setError("invalid target bank address returned by dongle");
    return false;
  }
  auto rd32 = [](const uint8_t* p) {
    return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
  };
  const uint32_t initialSp = rd32(image.data());
  const uint32_t resetWord = rd32(image.data() + 4);
  if ((resetWord & 1u) == 0) {
    setError("firmware image Reset_Handler missing Thumb bit");
    return false;
  }
  const uint32_t resetAddr = resetWord & ~1u;
  const uint64_t imageBase = uint64_t(targetBank) + 0x1000u;
  const uint64_t imageEnd = imageBase + image.size();
  if (resetAddr < imageBase || resetAddr >= imageEnd) {
    char buf[192];
    std::snprintf(buf, sizeof buf,
                  "Reset_Handler (0x%08X) outside target bank 0x%08X image range [0x%08X, 0x%08X)",
                  resetAddr, targetBank, uint32_t(imageBase), uint32_t(imageEnd));
    setError(buf);
    return false;
  }
  const bool is52833 = board && board->soc && std::strcmp(board->soc, "nrf52833") == 0;
  const bool is52840 = board && board->soc && std::strcmp(board->soc, "nrf52840") == 0;
  if (!is52833 && !is52840) {
    setError("unknown target board SoC for bank update");
    return false;
  }
  const uint32_t ramMin = 0x20000400u;
  const uint32_t ramMax = is52833 ? 0x20020000u : 0x20040000u;
  if (initialSp < ramMin || initialSp > ramMax || (initialSp & 3u) != 0) {
    char buf[160];
    std::snprintf(buf, sizeof buf,
                  "initial SP (0x%08X) outside %s SRAM [0x%08X, 0x%08X]",
                  initialSp, board->soc, ramMin, ramMax);
    setError(buf);
    return false;
  }
  return true;
}

// A banked dongle writes `image` (the firmware for the bank it isn't running) and restarts into it.
bool BankUpdate(const DoormanDongleInfo& d, std::vector<uint8_t> image, const std::function<void(float)>& progress,
                std::string* error);

}  // namespace openhouse::installer
