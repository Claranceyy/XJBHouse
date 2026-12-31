// A change to the geometry of several well-established stations. The per-station
// bump and refinement rules in Session remain in charge of ambiguous cases.
#pragma once

#include <cmath>
#include <cstdint>
#include <numbers>
#include <string>
#include <utility>
#include <vector>

#include "room_map.hpp"
#include "room_solver.hpp"

namespace lh::runtime {

class LayoutMotion {
 public:
  void Reset() { *this = LayoutMotion{}; }

  // Call once per room solve, before LightMovedLockedBase consumes its third
  // vote. No poses in headset/SteamVR coordinates enter this calculation.
  bool Observe(const RoomMap& room, const RoomSolveOutput& out, double now) {
    const auto* active = room.Active();
    const uint32_t origin = room.Origin();
    if (!active || active->id.empty() || !origin || !std::isfinite(now)) {
      Reset();
      return false;
    }
    if (roomId_ != active->id || origin_ != origin || now < last_) {
      Reset();
      roomId_ = active->id;
      origin_ = origin;
    }
    // A solve can run every 0.1 s while locating a station, or every 4 s
    // once settled. Never join a burst, an outage or two room generations.
    if (now <= last_ || now - last_ > 8 || bumps_ != room.Bumps() || epoch_ != room.OriginEpoch())
      votes_ = 0;
    last_ = now;
    bumps_ = room.Bumps();
    epoch_ = room.OriginEpoch();

    if (!out.ok || !out.excludedDevices.empty() || room.OriginRelearning() ||
        out.keyframesUsed < kFrames || !(out.rms >= 0 && out.rms <= kFit))
      return Interrupt();
    for (const auto& [serial, base] : active->bases)
      if (room.Conflicted(serial) || base.relearn) return Interrupt();

    // SolveRoom fixes its gauge. It has no checked/supporting votes. When
    // the room origin isn't in view, leave recovery to the ordinary solver.
    const auto anchor = out.bases.find(origin);
    const RoomBase* saved = room.Base(origin);
    if (!saved || anchor == out.bases.end() || !Reliable(anchor->second)) return Interrupt();
    std::vector<Station> stations;
    int displaced = 0;
    for (const auto& [serial, fit] : out.bases) {
      const auto* base = room.Base(serial);
      if (!base || !RoomMap::Locked(*base) || !Reliable(fit) || fit.checkedDevices < 2) continue;
      Station s{serial, base->epoch, base->resetCount.value_or(-1),
                saved->worldFromBase.inverse() * base->worldFromBase,
                anchor->second.worldFromBase.inverse() * fit.worldFromBase};
      if (!s.before.matrix().allFinite() || !s.after.matrix().allFinite()) return Interrupt();
      if (Moved(s.before, s.after)) {
        // Only settled devices which independently prefer the new pose vote.
        if (fit.supportingDevices < 2 || fit.supportingDevices * 2 <= fit.checkedDevices) continue;
        ++displaced;
      } else if (!Near(s.before, s.after)) {
        continue;  // an uncertain station cannot serve as a second anchor
      }
      stations.push_back(s);
    }
    if (displaced < 2 || !ChangedBetweenStations(stations)) {
      if (displaced == 0 && stations.size() >= 2) notified_ = false;
      return Interrupt();
    }
    if (!votes_ || saved->resetCount.value_or(-1) != anchorReset_ || !SameSolution(stations)) {
      first_ = now;
      votes_ = 0;
      anchorReset_ = saved->resetCount.value_or(-1);
      reference_ = std::move(stations);
    }
    if (++votes_ < 3 || now - first_ < 1.8 || notified_ || now < cooldown_) return false;
    notified_ = true;
    cooldown_ = now + 60;
    return true;
  }

 private:
  static constexpr int kFrames = 24;
  static constexpr double kFit = 0.002;  // radians
  static constexpr double kDegree = std::numbers::pi / 180;
  struct Station {
    uint32_t serial, epoch;
    int resetCount;
    Eigen::Isometry3d before, after;  // origin from station
  };

  static bool Reliable(const SolvedBase& b) {
    return b.keyframes >= kFrames && b.fresh > 0 && b.rejected < b.keyframes && b.devices >= 2 &&
           b.rms >= 0 && b.rms <= kFit && b.worldFromBase.matrix().allFinite() &&
           b.positionVariance >= 0 && b.positionVariance <= 3 * 0.03 * 0.03 &&
           b.rotationVariance >= 0 && b.rotationVariance <= 3 * kDegree * kDegree;
  }

  static double Angle(const Eigen::Isometry3d& a, const Eigen::Isometry3d& b) {
    return Eigen::AngleAxisd(a.linear().transpose() * b.linear()).angle();
  }
  static bool Near(const Eigen::Isometry3d& a, const Eigen::Isometry3d& b) {
    return (a.translation() - b.translation()).norm() <= 0.06 && Angle(a, b) <= 2 * kDegree;
  }
  static bool Moved(const Eigen::Isometry3d& a, const Eigen::Isometry3d& b) {
    // Require a large translation in BOTH endpoint frames. A small rotation
    // at just one end can otherwise look like a large shift at long range.
    return Angle(a, b) >= 6 * kDegree ||
           ((a.translation() - b.translation()).norm() >= 0.20 &&
            (a.inverse().translation() - b.inverse().translation()).norm() >= 0.20);
  }

  // Two changed edges incident to the origin can both be explained by the
  // origin alone moving. A changed edge not touching it rules that out.
  static bool ChangedBetweenStations(const std::vector<Station>& stations) {
    for (size_t i = 0; i < stations.size(); ++i)
      for (size_t j = i + 1; j < stations.size(); ++j) {
        const auto& a = stations[i];
        const auto& b = stations[j];
        if (Moved(a.before.inverse() * b.before, a.after.inverse() * b.after)) return true;
      }
    return false;
  }
  bool SameSolution(const std::vector<Station>& stations) const {
    if (stations.size() != reference_.size()) return false;
    for (size_t i = 0; i < stations.size(); ++i) {
      const auto& a = stations[i];
      const auto& b = reference_[i];
      if (a.serial != b.serial || a.epoch != b.epoch || a.resetCount != b.resetCount ||
          !Near(a.before, b.before) || !Near(a.after, b.after)) return false;
    }
    return true;
  }
  bool Interrupt() {
    votes_ = 0;
    return false;
  }

  std::string roomId_;
  uint32_t origin_ = 0;
  uint64_t bumps_ = 0, epoch_ = 0;
  double first_ = 0, last_ = -1e300, cooldown_ = -1e300;
  int votes_ = 0, anchorReset_ = -1;
  bool notified_ = false;
  std::vector<Station> reference_;
};

}  // namespace lh::runtime
