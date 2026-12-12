// Shared target selection for a receiver which changes USB modes during an update.
#pragma once
#include <memory>
#include <variant>

namespace lh::platform { class OfflineFlash; }

#include "common/nordic_dfu.hpp"
#include "drives.hpp"

namespace openhouse::installer {
using ReceiverBootloader = std::variant<Uf2Drive, lh::dfu::BootloaderPort>;

bool EnterReceiverBootloader(bool nordic, const std::string& soc, const std::string& serial,
                             const std::string& location, const std::function<bool(std::string*)>& enter,
                             ReceiverBootloader* target, std::string* error,
                             std::shared_ptr<const lh::platform::OfflineFlash> permit = {});

// The standalone manager permits developer-supplied files. On return, report the firmware
// version read from the selected receiver (the input file may have no package version).
bool UpdateLegacyReceiver(const std::string& serial, int boardId, bool softDevice, const fs::path& image,
                          const std::function<void(float)>& progress, uint16_t* runningVersion, std::string* error,
                          std::shared_ptr<const lh::platform::OfflineFlash> permit = {});
}  // namespace openhouse::installer
