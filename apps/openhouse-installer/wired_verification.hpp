#pragma once

#include <chrono>
#include <cstdint>
#include "radio.hpp"

namespace openhouse::installer {

inline bool ValidRadioVersion(uint32_t v) { return v != 0 && v != UINT32_MAX; }

// Watchman can exit successfully before the radio installs. Only count consecutive
// live reads. A transient old version during re-enumeration gets the full grace period.
template <typename Scan, typename Busy, typename Wait, typename Report>
WiredReadback VerifyWiredRadio(const WiredDevice& target, uint32_t expected,
                              Scan scan, Busy busy, Wait wait, Report report) {
  using namespace std::chrono_literals;
  const WiredReadback pending{WiredOutcome::Pending, expected, 0};
  if (!ValidRadioVersion(expected) || target.bootloader || !target.model.hwid || !target.pid ||
      target.serial.empty() || target.serial.front() == '(') return pending;
  uint32_t previous = 0;
  const auto deadline = std::chrono::steady_clock::now() + 12s;
  for (int i = 0; i <= 16; ++i) {
    if (i) wait(750ms);
    if (busy()) return pending;
    uint32_t version = 0;
    bool seen = false;
    for (const auto& d : scan()) {
      if (d.serial != target.serial) continue;
      if (seen || d.bootloader || d.pid != target.pid || d.model.hwid != target.model.hwid ||
          d.model.family != target.model.family) {
        version = 0;
        break;
      }
      seen = true;
      if (ValidRadioVersion(d.radioVersion)) version = d.radioVersion;
    }
    if (busy()) return pending;
    report(i, version);
    const bool stable = version && version == previous;
    if (stable && version == expected) return {WiredOutcome::Verified, expected, version};
    if (i == 16 || std::chrono::steady_clock::now() >= deadline)
      return {stable ? WiredOutcome::Mismatch : WiredOutcome::Pending, expected, version};
    previous = version;
  }
  return pending;
}

}  // namespace openhouse::installer
