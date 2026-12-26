#pragma once

#include <algorithm>
#include <cstdint>
#include <deque>

#include "lh/session.hpp"

namespace lh::runtime {

// Per-base sweeps accepted by the filter. Handover counts well-lit sweeps
// relative to the last well-lit one; diagnostics count all sweeps relative to
// the current IMU time. Keep the same two-second retention for both queries.
class UsedLightHistory {
 public:
  void Add(double time, int sensors) {
    if (!frames_.empty() && time < frames_.back().time) ordered_ = false;
    frames_.push_back({time, sensors, sensorSum_, litSum_});
    sensorSum_ += sensors;
    if (sensors >= 4) {
      ++litSum_;
      lastLit_ = time;
    }
    while (frames_.front().time < time - 2) frames_.pop_front();
    if (!ordered_) {
      ordered_ = std::is_sorted(frames_.begin(), frames_.end(),
                                [](const Frame& a, const Frame& b) { return a.time < b.time; });
    }
  }

  double LastLit() const {
    return frames_.empty() || frames_.front().litBefore == litSum_ ? -1e9 : lastLit_;
  }

  int WellLitCount() const {
    if (frames_.empty() || frames_.front().litBefore == litSum_) return 0;
    if (!ordered_) {
      return int(std::count_if(frames_.begin(), frames_.end(), [&](const Frame& f) {
        return f.sensors >= 4 && lastLit_ - f.time < 0.5;
      }));
    }
    const auto first = WindowStart(lastLit_);
    return first == frames_.end() ? 0 : int(litSum_ - first->litBefore);
  }

  DevicePose::Coverage Coverage(uint32_t base, double now) const {
    DevicePose::Coverage result{base, 0, 0};
    if (ordered_) {
      const auto first = WindowStart(now);
      if (first == frames_.end()) return result;
      result.frames = int(frames_.end() - first);
      result.sensors = sensorSum_ - first->sensorsBefore;
    } else {
      // Delayed sweeps and device clock resets can break timestamp order.
      for (const auto& f : frames_) {
        if (now - f.time < 0.5) {
          ++result.frames;
          result.sensors += f.sensors;
        }
      }
    }
    if (result.frames) result.sensors /= result.frames;
    return result;
  }

 private:
  struct Frame {
    double time;
    int sensors;
    uint64_t sensorsBefore, litBefore;
  };
  std::deque<Frame>::const_iterator WindowStart(double now) const {
    return std::partition_point(frames_.begin(), frames_.end(),
                                [now](const Frame& f) { return now - f.time >= 0.5; });
  }

  std::deque<Frame> frames_;
  uint64_t sensorSum_ = 0, litSum_ = 0;
  double lastLit_ = -1e9;
  bool ordered_ = true;
};

}  // namespace lh::runtime
