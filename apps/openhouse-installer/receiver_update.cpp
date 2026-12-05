#include "receiver_update.hpp"

#include <algorithm>
#include <chrono>
#include <thread>

#include "common/slimevr_flash.hpp"
#include "platform/platform.hpp"
#include "radio.hpp"

namespace openhouse::installer {
namespace {
using namespace std::chrono_literals;
using namespace lh::slimevr_flash;

std::vector<Uf2Candidate> Identities(const std::vector<Uf2Drive>& drives) {
  std::vector<Uf2Candidate> out;
  for (const auto& d : drives) out.push_back({Utf8(d.mount), d.usbSerial, d.is52833, d.is52840});
  return out;
}

std::vector<SerialCandidate> Identities(const std::vector<lh::dfu::BootloaderPort>& ports) {
  std::vector<SerialCandidate> out;
  for (const auto& p : ports) out.push_back({p.port, p.serial, p.location});
  return out;
}

bool ReadReceiver(const std::string& serial, const lh::doorman_boards::Board& board, DoormanDongleInfo* target) {
  const auto devices = FindDoormanDongles();
  const auto same = [&](const auto& d) { return SerialMatches(d.serial, serial); };
  if (std::count_if(devices.begin(), devices.end(), same) != 1) return false;
  const auto& live = *std::find_if(devices.begin(), devices.end(), same);
  if (live.board != board.id || live.softDeviceBuild != board.softdevice || !live.firmware) return false;
  *target = live;
  return true;
}
}  // namespace

bool EnterReceiverBootloader(bool nordic, const std::string& soc, const std::string& serial,
                            const std::string& location, const std::function<bool(std::string*)>& enter,
                            ReceiverBootloader* target, std::string* error) {
  std::vector<Uf2Candidate> drivesBefore;
  std::vector<SerialCandidate> portsBefore;
  if (nordic) portsBefore = Identities(lh::dfu::FindBootloaderPortsWithIdentity());
  else drivesBefore = Identities(FindUf2Drives());
  if (!enter(error)) return false;
  const auto deadline = std::chrono::steady_clock::now() + 20s;
  while (std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(100ms);
    size_t index = 0;
    PickStatus result;
    if (nordic) {
      const auto ports = lh::dfu::FindBootloaderPortsWithIdentity();
      result = SelectNewNordicDfuPort(portsBefore, Identities(ports), serial, location, &index, error);
      if (result == PickStatus::Matched) {
        *target = ports[index];
        std::this_thread::sleep_for(500ms);
        return true;
      }
    } else {
      const auto drives = FindUf2Drives();
      result = SelectNewUf2Drive(drivesBefore, Identities(drives), serial, soc, &index, error);
      if (result == PickStatus::Matched) {
        if (!location.empty() && drives[index].usbPort != location) {
          *error = "the receiver changed USB ports";
          return false;
        }
        *target = drives[index];
        return true;
      }
    }
    if (result == PickStatus::Error) return false;
  }
  *error = "the selected receiver did not appear in bootloader mode";
  return false;
}

bool DfuPortStillConnected(const lh::dfu::BootloaderPort& selected) {
  if (selected.serial.empty() && selected.location.empty()) return false;
  const auto ports = lh::dfu::FindBootloaderPortsWithIdentity();
  return std::count_if(ports.begin(), ports.end(), [&](const auto& live) {
    return selected.port == live.port && selected.serial == live.serial && selected.location == live.location;
  }) == 1;
}

bool UpdateLegacyReceiver(const std::string& serial, int boardId, bool softDevice, const fs::path& file,
                          const std::function<void(float)>& progress, uint16_t* runningVersion, std::string* error) {
  const auto* board = lh::doorman_boards::FindExact(boardId, softDevice);
  if (!board || serial.empty() || board->indexRadio) { *error = "unknown receiver or unsupported board"; return false; }
  lh::platform::FirmwareActivity activity;
  if (!activity.Acquire()) { *error = "a desktop update is in progress"; return false; }
  const bool nordic = std::string(board->bootloader) == "nordic_dfu";
  lh::dfu::Image hex;
  std::vector<uint8_t> uf2;
  if (nordic) {
    if (!lh::dfu::LoadHex(Utf8(file), 0x1000, 0x10000, &hex, error)) return false;
    if (hex.base != 0x1000) { *error = "incorrect start address for this receiver"; return false; }
  } else {
    std::string bytes;
    std::error_code ec;
    if (fs::file_size(file, ec) > 256 * 1024 || ec || !ReadFile(file, &bytes)) {
      *error = "cannot read a complete receiver UF2 image"; return false;
    }
    uf2.assign(bytes.begin(), bytes.end());
    if (!ValidInstallUf2(uf2, *board)) { *error = "invalid UF2 for this receiver"; return false; }
  }
  const auto location = lh::dfu::DoormanUsbLocation(serial);
  ReceiverBootloader target;
  const auto enter = [&](std::string* reason) {
    DoormanDongleInfo live;
    if (!ReadReceiver(serial, *board, &live) || !RebootToBootloader(live)) {
      *reason = "couldn't identify the selected receiver or enter its bootloader"; return false;
    }
    return true;
  };
  if (!EnterReceiverBootloader(nordic, board->soc, serial, location, enter, &target, error)) return false;
  if (const auto* port = std::get_if<lh::dfu::BootloaderPort>(&target)) {
    if (!lh::dfu::Flash(port->port, hex, progress, error, nullptr, [&] { return DfuPortStillConnected(*port); }))
      return false;
  } else if (!CopyUf2Image(std::get<Uf2Drive>(target), *board, uf2, error, progress)) return false;
  const auto deadline = std::chrono::steady_clock::now() + 20s;
  while (std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(200ms);
    DoormanDongleInfo live;
    if (ReadReceiver(serial, *board, &live) && (location.empty() || lh::dfu::DoormanUsbLocation(live.serial) == location)) {
      *runningVersion = live.firmware;
      return true;
    }
  }
  *error = "firmware sent, but the selected receiver did not return with an identifiable version";
  return false;
}
}  // namespace openhouse::installer
