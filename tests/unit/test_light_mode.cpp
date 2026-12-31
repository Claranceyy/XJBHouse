#include <gtest/gtest.h>

#include <algorithm>
#include <string>

#include "runtime/light_mode.hpp"

namespace {

using lh::runtime::ChooseLightMode;
using lh::runtime::LightModeView;

// A device that has encountered both generations. It can run only one protocol at a time.
LightModeView WithBothGenerationsSeen(int mode, double inMode, double dark) {
  LightModeView v;
  v.mode = mode;
  v.inMode = inMode;
  v.dark = dark;
  v.knownLh1 = v.knownLh2 = v.seenLh1 = v.seenLh2 = true;
  return v;
}

}  // namespace

TEST(LightMode, StartsAsStock) {
  LightModeView v;
  v.knownLh1 = v.knownLh2 = true;
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "a room with both kinds: LH1, the default";
  v.knownLh1 = false;
  EXPECT_EQ(ChooseLightMode(v).mode, 1) << "only 2.0 stations";
}

TEST(LightMode, TriesTheOtherModeWhenDarkWithout2Point0Light) {
  LightModeView v = WithBothGenerationsSeen(1, 3.7, 2.5);
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "never sent 2.0 light: stock's choice";
  v.everLh2 = true;
  v.sinceLh2Light = 12;
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "no 2.0 light from anyone for 12 s: they're off";
}

TEST(LightMode, StaysInLh2While2Point0StationsAreLit) {
  // Live, 2026-11-11: dark 2.5 s just after the switch went off, while the tracker beside it had 2.0 light.
  LightModeView v = WithBothGenerationsSeen(1, 3.7, 2.5);
  v.everLh2 = true;
  v.sinceLh2Light = 0.5;
  EXPECT_EQ(ChooseLightMode(v).mode, -1);
  v.inMode = v.dark = 5.0;
  const auto step = ChooseLightMode(v);
  EXPECT_EQ(step.mode, 1);
  EXPECT_EQ(std::string(step.why), "re-send");
}

TEST(LightMode, LeavesLh1While2Point0StationsAreLit) {
  LightModeView v = WithBothGenerationsSeen(0, 3.0, 0.0);  // tracking on the 1.0 light, which holds it there under stock
  v.everLh2 = true;
  v.sinceLh2Light = 0.1;
  const auto step = ChooseLightMode(v);
  EXPECT_EQ(step.mode, 1);
  EXPECT_EQ(std::string(step.why), "2.0 stations lit");
  v.inMode = 1.0;
  EXPECT_EQ(ChooseLightMode(v).mode, -1) << "not straight after a change";
  v.inMode = 3.0;
  v.everLh2 = false;
  EXPECT_EQ(ChooseLightMode(v).mode, -1) << "a device that never sent 2.0 light (a 1.0-only one) stays";
}

TEST(LightMode, OneKindSeenKeepsThatMode) {
  LightModeView v = WithBothGenerationsSeen(1, 3.0, 3.0);
  v.seenLh2 = false;
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "only 1.0 stations seen";
  v.mode = 0;
  EXPECT_EQ(ChooseLightMode(v).mode, -1);
  v.inMode = 5.0;
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "re-sent now and then";
}

TEST(LightMode, KnownRoomIsOnlyAStartingGuess) {
  // SteamVR's database lists 2.0 bases only (an earlier setup); the room really has 1.0 bases.
  LightModeView v;
  v.knownLh2 = true;
  EXPECT_EQ(ChooseLightMode(v).mode, 1) << "starts in LH2";
  v.mode = 1; v.dark = v.inMode = 5;
  EXPECT_NE(ChooseLightMode(v).mode, 0) << "dark a few seconds: still the known room's mode (or it re-sent)";
  v.dark = v.inMode = 15;
  EXPECT_EQ(ChooseLightMode(v).mode, 0) << "dark in LH2 that long: try LH1";
  v.mode = 0; v.dark = v.inMode = 5;
  EXPECT_NE(ChooseLightMode(v).mode, 1) << "LH1 gets its time to find a station";
  v.dark = v.inMode = 10;
  EXPECT_EQ(ChooseLightMode(v).mode, 1) << "nothing in LH1 either: back to the known mode";
  v.dark = 0; v.inMode = 30;
  EXPECT_NE(ChooseLightMode(v).mode, 1) << "light in LH1: it stays";
}

TEST(LightMode, ProtectsLh1MapUntilLh2LightTimesOut) {
  using lh::runtime::Lh2LightPresent;
  EXPECT_TRUE(Lh2LightPresent(0.0));
  EXPECT_TRUE(Lh2LightPresent(lh::runtime::kLh2Lit - 0.001));
  EXPECT_FALSE(Lh2LightPresent(lh::runtime::kLh2Lit));
  EXPECT_FALSE(Lh2LightPresent(1e300));
}

TEST(LightMode, NeverSchedulesVisitsToAnotherProtocolWhileTracking) {
  for (int mode : {0, 1}) {
    for (double elapsed : {45.0, 90.0, 180.0, 3600.0}) {
      auto v = WithBothGenerationsSeen(mode, elapsed, 0);
      v.everLh2 = mode == 1;
      v.sinceLh2Light = mode == 1 ? 0.1 : 1e300;
      EXPECT_EQ(ChooseLightMode(v).mode, -1);
    }
  }
}

namespace {

using lh::runtime::ForeignSweeps;
using lh::runtime::SweepSample;

// n samples 20 us apart from `from`, off the pose by `offset` plus `step` per sample.
void Sweep(std::vector<SweepSample>* v, double from, int n, double offset, double step) {
  for (int i = 0; i < n; ++i) v->push_back({from + i * 20e-6, offset + i * step, true});
}

int Dropped(const std::vector<bool>& d) { return int(std::count(d.begin(), d.end(), true)); }

}  // namespace

TEST(ForeignSweeps, ASweepOffAlikeIsTheStationsOwn) {
  std::vector<SweepSample> v;
  Sweep(&v, 1.0, 6, 0.05, 0.0002);  // 50 mrad off, all alike: the pose's error or the timing's
  EXPECT_EQ(Dropped(ForeignSweeps(v)), 0);
}

TEST(ForeignSweeps, ASweepAtAnotherTiltIsDropped) {
  std::vector<SweepSample> v;
  Sweep(&v, 1.0, 6, 0.0, 0.02);  // each sensor 20 mrad further off than the last
  EXPECT_EQ(Dropped(ForeignSweeps(v)), 6);
}

TEST(ForeignSweeps, TooFewToJudgeAreKept) {
  std::vector<SweepSample> v;
  Sweep(&v, 1.0, 2, 0.0, 0.05);
  EXPECT_EQ(Dropped(ForeignSweeps(v)), 0);
  v.push_back({1.0 + 40e-6, 0.3, false});  // a third, but the pose has nothing for it
  EXPECT_EQ(Dropped(ForeignSweeps(v)), 0);
}

TEST(ForeignSweeps, TwoSweepsInOneFrameAreJudgedApart) {
  std::vector<SweepSample> v;
  Sweep(&v, 1.0, 5, 0.001, 0.0001);   // the station's own
  Sweep(&v, 1.003, 5, 0.1, 0.03);     // 3 ms on: a 2.0 sweep
  v.push_back({1.003 + 50e-6, 0.0, false});  // in that sweep, unjudged: it goes with it
  std::sort(v.begin(), v.end(), [](const SweepSample& a, const SweepSample& b) { return a.time < b.time; });
  const auto d = ForeignSweeps(v);
  EXPECT_EQ(Dropped(d), 6);
  for (size_t i = 0; i < v.size(); ++i) EXPECT_EQ(d[i], v[i].time > 1.002) << i;
}
