#pragma once

#include "common/driver_settings.hpp"
#include "space_calibrator.hpp"
#include "common/headset_profiles.hpp"

#include <chrono>
#include <filesystem>
#include <future>
#include <nlohmann/json.hpp>
#include <stdexcept>

namespace lh::openvr {

// Owned by Provider::Main. The worker receives only values, never a live calibrator,
// host callback or provider pointer. At most one transaction can be outstanding.
class CalibrationSettings {
  using Json = nlohmann::json;

 public:
  struct Conflict : std::runtime_error {
    Conflict() : std::runtime_error("spaceCalibration changed on disk; skipping stale write") {}
  };

  void Reset(const std::filesystem::path& path, std::string profile = {}) {
    profile_ = std::move(profile);
    Observe(Json{});
    path_ = path;
  }

  bool Pending() const { return write_.valid(); }
  bool Ready() const {
    return Pending() && write_.wait_for(std::chrono::seconds(0)) == std::future_status::ready;
  }

  // A hot reload may see the old file or the new file before Finish() has
  // consumed our own write. Defer just this section until the next reload.
  bool Changed(const Json& section) const { return !Pending() && section != observed_; }
  void Observe(const Json& section) {
    if (Pending()) throw std::logic_error("cannot reload calibration during a write");
    observed_ = section;
    retryAt_ = 0;
  }

  // Run after pose submission. While a write runs, leave new dirty flags on
  // the calibrator, so only the latest rooms and mount get saved next.
  // Return true when a write has been acknowledged.
  bool Tick(double now, SpaceCalibrator& calibration) {
    const bool completing = Pending();
    if (completing) {
      if (!Ready()) return false;
      Finish();
    }
    if (now >= retryAt_ && (calibration.TakeDirty() || retryAt_ > 0)) {
      retryAt_ = now + 5.0;  // also retry if dispatch, file lock or replacement fails
      write_ = std::async(std::launch::async, Write, path_, profile_, observed_, calibration.ToJson());
    }
    return completing;
  }

  // Manual command barrier. A rejected candidate is never queued for retry.
  void Save(const SpaceCalibrator& candidate) {
    Finish();
    observed_ = Write(path_, profile_, observed_, candidate.ToJson());
    retryAt_ = 0;
  }

  void Stop(SpaceCalibrator& calibration) {
    Finish();
    calibration.SaveLiveAlignment();
    if (calibration.TakeDirty() || retryAt_ > 0) {
      // Keep the retiring profile dirty if disk I/O fails during a switch.
      retryAt_ = 1;
      try {
        Save(calibration);
      } catch (const Conflict&) {
        retryAt_ = 0;
        throw;
      }
    }
  }

 private:
  void Finish() {
    if (!Pending()) return;
    try {
      observed_ = write_.get();
      retryAt_ = 0;
    } catch (const Conflict&) {
      retryAt_ = 0;  // the external edit takes priority over the old automatic save
      throw;
    }
  }

  static Json Write(const std::filesystem::path& path, const std::string& profile, const Json& expected, Json value) {
    lh::settings::Update(path, [&](Json& root) {
      // Check the section while holding the existing cross-process writer lock.
      // Edits to other sections survive the read-modify-replace transaction.
      if (lh::headsets::Calibration(root, profile) != expected) throw Conflict{};
      lh::headsets::WritableCalibration(root, profile) = value;
      return true;
    });
    return value;
  }
  std::filesystem::path path_;
  std::string profile_;
  Json observed_;
  std::future<Json> write_;
  double retryAt_ = 0;
};

}  // namespace lh::openvr
