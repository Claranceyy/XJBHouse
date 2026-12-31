#include "light_mode.hpp"

#include <algorithm>
#include <cmath>

namespace lh::runtime {

namespace {
constexpr double kResend = 5.0;       // s dark before sending the mode again: it may have been lost
}  // namespace

LightModeStep ChooseLightMode(const LightModeView& v) {
  constexpr double kDark = 2.5;  // stock's
  if (v.mode < 0) {
    const bool lh2 = v.knownLh2 && !v.knownLh1;
    return {lh2 ? 1 : 0, lh2 ? "room has 2.0 bases" : "default"};
  }
  if (v.inMode < kDark) return {};
  if (v.everLh2 && Lh2LightPresent(v.sinceLh2Light)) {
    if (v.mode != 1) return {1, "2.0 stations lit"};
    return v.dark >= kDark && v.inMode >= kResend ? LightModeStep{1, "re-send"} : LightModeStep{};
  }
  if (v.dark < kDark) return {};
  // Once stations of one kind only have been seen, every device stays in that mode (one that sees nothing is
  // occluded); nothing seen yet in a room known to be one kind, the same. The command is sent again now and
  // then in case it was lost.
  int want = -1;
  const char* why = nullptr;
  if (v.seenLh1 != v.seenLh2) want = v.seenLh2 ? 1 : 0, why = "room's bases";
  else if (v.knownLh2 != v.knownLh1 && !v.seenLh1 && !v.seenLh2) {
    // SteamVR's database is a guess, not the room: it keeps the bases of an earlier setup (2.0 bases swapped
    // for 1.0 ones kept every tracker in LH2 mode, blind). Dark that long in its mode, the other is tried for
    // a while, long enough for a station to be named; light there keeps it.
    want = v.knownLh2 ? 1 : 0, why = "room's bases (known)";
    if (v.mode == want && v.inMode >= kKnownProbe) return {1 - want, "nothing in the known room's mode"};
    if (v.mode != want && v.inMode < kKnownOther) return {};
  }
  if (want >= 0) {
    if (want != v.mode) return {want, why};
    return v.inMode >= kResend ? LightModeStep{want, "re-send"} : LightModeStep{};
  }
  return {1 - v.mode, "no usable light"};
}

std::vector<bool> ForeignSweeps(const std::vector<SweepSample>& samples) {
  std::vector<bool> drop(samples.size(), false);
  auto median = [](std::vector<double> v) {
    std::nth_element(v.begin(), v.begin() + std::ptrdiff_t(v.size() / 2), v.end());
    return v[v.size() / 2];
  };
  size_t first = 0;
  while (first < samples.size()) {
    size_t end = first + 1;
    while (end < samples.size() && samples[end].time - samples[end - 1].time < kSweepGap) ++end;
    std::vector<double> residuals;
    for (size_t i = first; i < end; ++i)
      if (samples[i].judged) residuals.push_back(samples[i].residual);
    if (int(residuals.size()) >= kSweepMinSamples) {
      const double centre = median(residuals);
      std::vector<double> off;
      for (const double r : residuals) off.push_back(std::fabs(r - centre));
      if (median(off) > kSweepSpread)
        for (size_t i = first; i < end; ++i) drop[i] = true;
    }
    first = end;
  }
  return drop;
}

}  // namespace lh::runtime
