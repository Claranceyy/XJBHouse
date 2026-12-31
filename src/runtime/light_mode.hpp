// Select a single optical protocol for each device. SteamVR's station list may
// contain an earlier setup, so actual light takes precedence over saved models.
#pragma once

#include <vector>

namespace lh::runtime {

struct LightModeStep {
  int mode = -1;  // 0 = LH1, 1 = LH2, -1 = no command
  const char* why = nullptr;
};

struct LightModeView {
  int mode = -1;                 // 0 = LH1, 1 = LH2, -1 = not sent yet
  double inMode = 0;             // s since this mode was chosen
  double dark = 0;               // s without usable light
  bool knownLh1 = false;         // the room has a 1.0 station (SteamVR's database)
  bool knownLh2 = false;         // ... a 2.0 station
  bool seenLh1 = false;          // a 1.0 station seen this session
  bool seenLh2 = false;          // ... a 2.0 station
  bool everLh2 = false;          // this device has sent a beam word this session
  double sinceLh2Light = 1e300;  // s since any device last had 2.0 light
};
// s since any device's last beam word that still counts as 2.0 stations lit. Past it (they've been turned
// off), stock's choice applies again.
constexpr double kLh2Lit = 10;
// s dark in the mode SteamVR's database suggests before the other is tried, and how long that one is tried
constexpr double kKnownProbe = 15;
constexpr double kKnownOther = 10;
LightModeStep ChooseLightMode(const LightModeView& view);

// A 2.0 sweep can look like a 1.0 hit. Until the room goes quiet, keep LH1
// frames out of the map and check their sweeps against the tracked pose.
constexpr bool Lh2LightPresent(double sinceLh2Light) { return sinceLh2Light < kLh2Lit; }

// A foreign sweep crosses the sensors at a different tilt and speed. Reject
// sweeps with high residual spread only when motion is slow enough to judge.
constexpr double kSweepGap = 150e-6, kSweepSpread = 4e-3;  // s, rad
constexpr int kSweepMinSamples = 3;
constexpr double kSweepMaxTurn = 4.0;  // rad/s
struct SweepSample {
  double time = 0;      // the pulse's start
  double residual = 0;  // rad, its angle less the pose's for the frame's station and axis
  bool judged = false;  // the pose has one
};
// In time order; true for each sample to drop.
std::vector<bool> ForeignSweeps(const std::vector<SweepSample>& samples);

}  // namespace lh::runtime
