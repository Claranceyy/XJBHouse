#pragma once

#include "lh/session.hpp"

namespace lh::openvr {

// Session::Updates and Session::Snapshot enumerate the same trackers in serial order.
// Keep initial discovery immediate (in particular during Monado's registration window)
// without rebuilding the room, base and receiver lists on every empty pose pass.
inline bool SnapshotDue(double now, double last, bool waitingForFirstDevice,
                        const std::vector<DeviceUpdate>& updates, const SessionSnapshot& previous) {
  if (now < last || now - last > 0.25) return true;
  if (!waitingForFirstDevice) return false;
  // A base station or a stock headset can appear without a corresponding tracker update.
  if (now - last >= 0.05 || updates.size() != previous.devices.size()) return true;
  for (size_t i = 0; i < updates.size(); ++i) {
    const auto& before = previous.devices[i].info;
    const auto& current = updates[i];
    if (before.serial != current.serial || before.role != current.role ||
        before.enabled != current.enabled || before.connected != current.connected) return true;
  }
  return false;
}

}  // namespace lh::openvr
